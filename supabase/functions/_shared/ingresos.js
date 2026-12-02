// Ingresos de plata por transferencia a una cuenta conectada.
//   buscar: solo lee. Usa GET con el permiso que dio la cuenta.
//   usar:   reserva un ingreso para una venta (tabla mp_ingresos), una sola vez.
// No crea ni cambia nada en Mercado Pago. Devuelve lo mínimo para reconocer la transferencia:
// nunca nombres, mails ni el documento completo de quien la hizo.
import { confirmarRevocacion, esCuenta, tokenDeCuenta } from './conexion.js'
import { avisarVenta, emisoresDeEntorno } from './facturador.js'
import { mp } from './mp.js'
import { CLAVE_PAGADOR, CONDICIONES_IVA, clavePagador, cuitValido, nombrePagador } from './pagadores.js'

const respuesta = (status, cuerpo) => ({ status, cuerpo })
const falla = (status, error, codigo) => respuesta(status, codigo ? { error, codigo } : { error })

const ERRORES_DE_TOKEN = {
  sin_conexion: [409, 'Esa cuenta no está conectada con Mercado Pago.'],
  reconectar: [409, 'El permiso de Mercado Pago venció o se quitó. Volvé a conectar la cuenta.'],
  transitorio: [503, 'No se pudo renovar el permiso de Mercado Pago. Probá de nuevo en un rato.'],
}
const SIN_LIBRETA = 'No se pudo usar la libreta de pagadores. Revisá que esté instalada la tabla mp_pagadores (pagadores-mp.sql).'
const SIN_TABLA = 'No se pudo consultar los ingresos ya usados. Revisá que esté instalada la tabla mp_ingresos (ingresos-mp.sql).'

// Lo que vimos en una cuenta real: `money_transfer` (desde otra cuenta de Mercado Pago) y
// `account_fund` (desde un banco, por CVU).
const TIPOS_DE_TRANSFERENCIA = ['money_transfer', 'account_fund']
const POR_PAGINA = 100
const MAX_DIAS = 7
const MAX_IMPORTE = 10_000_000
const ID_INGRESO = /^\d{1,20}$/
const ID_CORTO = /^[A-Za-z0-9_-]{1,64}$/
// El facturador solo mira las últimas 48 horas: más viejo que 3 días no vale la pena reintentarlo.
const DIAS_DE_REINTENTO = 3
const REINTENTOS_POR_LLAMADA = 10
const ESPERA_REINTENTO_MS = 2000

// -> { url, secreto } si la caja tiene que avisar al facturador por esta cuenta; si no, null.
const configDeAviso = (env, cuenta) => {
  const emisor = emisoresDeEntorno(env?.FACTURADOR_EMISORES).get(cuenta)
  return env?.FACTURADOR_URL && env?.FACTURADOR_SECRETO && emisor
    ? { url: env.FACTURADOR_URL, secreto: env.FACTURADOR_SECRETO, emisor }
    : null
}

// Manda un aviso y, solo si salió, lo marca. Nunca lanza: la venta no depende del facturador.
async function avisarYMarcar(deps, cuenta, f, esperaMs) {
  const cfg = configDeAviso(deps.env, cuenta)
  if (!cfg) return
  const ok = await avisarVenta({
    url: cfg.url, secreto: cfg.secreto, pagoId: String(f.ingreso_id), cuenta: f.aviso_emisor,
    cuit: f.aviso_cuit ?? null, condicionIVA: f.aviso_condicion ?? null, ...(esperaMs ? { esperaMs } : {}),
  }, deps.fetchImpl)
  if (!ok) return
  try { await deps.repo.marcarAvisado(cuenta, String(f.ingreso_id), deps.ahora.toISOString()) } catch { /* se reintenta */ }
}

// Los avisos que no salieron en su momento (facturador caído) se reintentan en la siguiente llamada.
async function reintentarAvisos(cuenta, deps) {
  if (!configDeAviso(deps.env, cuenta)) return
  try {
    const desde = new Date(deps.ahora.getTime() - DIAS_DE_REINTENTO * 24 * 60 * 60 * 1000).toISOString()
    const pendientes = await deps.repo.ingresosSinAvisar(cuenta, desde, REINTENTOS_POR_LLAMADA)
    await Promise.allSettled(pendientes.map((f) => avisarYMarcar(deps, cuenta, f, ESPERA_REINTENTO_MS)))
  } catch { /* sin tabla o sin red: no cambia la respuesta */ }
}

const centavos = (v) => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_IMPORTE) return null
  const c = Math.round(v * 100)
  return Math.abs(v * 100 - c) < 1e-6 ? c : null
}

// Del documento solo se devuelven el tipo y las últimas tres cifras.
function documentoCorto(pagador) {
  const doc = pagador?.identification
  const numero = typeof doc?.number === 'string' ? doc.number.replace(/\D/g, '') : ''
  return {
    tipo: typeof doc?.type === 'string' ? doc.type.slice(0, 10) : null,
    fin: numero.length >= 6 ? numero.slice(-3) : null,
  }
}

const esDeEstaCuenta = (p, conexion) => {
  const yo = String(conexion.mp_user_id ?? '')
  return !!yo && String(p.collector_id ?? p.collector?.id ?? '') === yo
}
const esTransferenciaAprobada = (p) => p.status === 'approved' && TIPOS_DE_TRANSFERENCIA.includes(p.operation_type)

// Una falla de una llamada hecha con el token: pide reconectar solo si la revocación se confirma.
async function fallaDeMp(r, cuenta, sesionMp, deps, mensaje) {
  if (r.status === 401 && await confirmarRevocacion(cuenta, sesionMp.token, deps)) {
    return falla(...ERRORES_DE_TOKEN.reconectar, 'reconectar')
  }
  return falla(502, r.status ? `${mensaje} (código ${r.status}).` : 'Mercado Pago no respondió. Probá de nuevo.')
}

// { cuenta, monto (en pesos), dias? (1 a 7, por defecto 1), desde? (fecha ISO) }
// -> { ingresos: [{ id, fecha, monto, tipo, documento: { tipo, fin }, usado: null | { venta_id, dispositivo } }],
//      otros, incompleto }
async function buscar(cuerpo, deps) {
  const cuenta = cuerpo.cuenta
  const monto = centavos(cuerpo.monto)
  if (monto === null) return falla(400, 'El importe no es válido.')
  const dias = cuerpo.dias === undefined ? 1 : cuerpo.dias
  if (!Number.isInteger(dias) || dias < 1 || dias > MAX_DIAS) return falla(400, 'Los días tienen que ser de 1 a 7.')
  let desde = null
  if (cuerpo.desde !== undefined) {
    desde = typeof cuerpo.desde === 'string' ? Date.parse(cuerpo.desde) : NaN
    if (!Number.isFinite(desde)) return falla(400, 'La fecha de inicio no es válida.')
  }

  const sesionMp = await tokenDeCuenta(cuenta, deps)
  if (sesionMp.error) return falla(...ERRORES_DE_TOKEN[sesionMp.error], sesionMp.error)
  await reintentarAvisos(cuenta, deps)

  const ruta = '/v1/payments/search?sort=date_created&criteria=desc&range=date_created'
    + `&begin_date=NOW-${dias}DAYS&end_date=NOW&limit=${POR_PAGINA}`
  const r = await mp(sesionMp.token, 'GET', ruta, { fetchImpl: deps.fetchImpl })
  if (!r.ok || !Array.isArray(r.data?.results)) {
    return fallaDeMp(r, cuenta, sesionMp, deps, 'Mercado Pago no dejó consultar los ingresos')
  }

  const hallados = []
  let otros = 0
  for (const p of r.data.results) {
    if (!p || typeof p !== 'object') continue
    if (!esDeEstaCuenta(p, sesionMp.conexion) || p.status !== 'approved') continue
    if (centavos(Number(p.transaction_amount)) !== monto) continue
    const fecha = p.date_approved || p.date_created
    if (desde !== null && !(Date.parse(fecha) >= desde)) continue
    if (!TIPOS_DE_TRANSFERENCIA.includes(p.operation_type)) { otros++; continue }
    hallados.push({
      id: String(p.id),
      fecha,
      monto: Number(p.transaction_amount),
      tipo: p.operation_type,
      documento: documentoCorto(p.payer),
    })
  }

  let usados = []
  try {
    usados = hallados.length ? await deps.repo.ingresosUsados(cuenta, hallados.map((i) => i.id)) : []
  } catch {
    return falla(503, SIN_TABLA)
  }
  const usadoPor = new Map(usados.map((u) => [String(u.ingreso_id), { venta_id: u.venta_id, dispositivo: u.dispositivo }]))
  const ingresos = hallados.map((i) => ({ ...i, usado: usadoPor.get(i.id) ?? null }))
  const total = Number(r.data.paging?.total)
  return respuesta(200, { ingresos, otros, incompleto: !(total <= POR_PAGINA) })
}

// { cuenta, ingreso_id, monto, venta_id, dispositivo } -> { ok: true, fecha, repetido? }
// Vuelve a mirar el ingreso en Mercado Pago y lo reserva para esa venta. Repetir el mismo pedido
// (misma venta) responde bien; otra venta recibe 409 con codigo 'usado'.
async function usar(cuerpo, deps) {
  const cuenta = cuerpo.cuenta
  if (typeof cuerpo.ingreso_id !== 'string' || !ID_INGRESO.test(cuerpo.ingreso_id)) return falla(400, 'El ingreso no es válido.')
  const monto = centavos(cuerpo.monto)
  if (monto === null) return falla(400, 'El importe no es válido.')
  if (typeof cuerpo.venta_id !== 'string' || !ID_CORTO.test(cuerpo.venta_id)) return falla(400, 'La venta no es válida.')
  if (typeof cuerpo.dispositivo !== 'string' || !ID_CORTO.test(cuerpo.dispositivo)) return falla(400, 'El dispositivo no es válido.')

  const sesionMp = await tokenDeCuenta(cuenta, deps)
  if (sesionMp.error) return falla(...ERRORES_DE_TOKEN[sesionMp.error], sesionMp.error)
  await reintentarAvisos(cuenta, deps)

  const r = await mp(sesionMp.token, 'GET', `/v1/payments/${cuerpo.ingreso_id}`, { fetchImpl: deps.fetchImpl })
  if (r.status === 404) return falla(404, 'Mercado Pago no encuentra ese ingreso.')
  const p = r.data
  if (!r.ok || !p || typeof p !== 'object') return fallaDeMp(r, cuenta, sesionMp, deps, 'Mercado Pago no dejó consultar el ingreso')
  if (String(p.id) !== cuerpo.ingreso_id || !esDeEstaCuenta(p, sesionMp.conexion) || !esTransferenciaAprobada(p)) {
    return falla(409, 'Ese ingreso no es una transferencia aprobada de esta cuenta.', 'no_es')
  }
  if (centavos(Number(p.transaction_amount)) !== monto) return falla(409, 'El importe del ingreso no coincide con el de la venta.', 'importe')

  const fila = {
    cuenta, ingreso_id: cuerpo.ingreso_id, venta_id: cuerpo.venta_id, dispositivo: cuerpo.dispositivo,
    monto: Number(p.transaction_amount), usado_en: deps.ahora.toISOString(),
  }
  // Quedan anotados en la reserva a quién avisar y con qué CUIT (si el pagador es un cliente fijo de la libreta).
  const aviso = configDeAviso(deps.env, cuenta)
  if (aviso) {
    let cliente = null
    const clave = clavePagador(p)
    if (clave) {
      try { cliente = await deps.repo.leerPagador(cuenta, clave) } catch { cliente = null }
    }
    Object.assign(fila, { aviso_emisor: aviso.emisor, aviso_cuit: cliente?.cuit ?? null, aviso_condicion: cliente?.condicion_iva ?? null })
  }
  const fecha = p.date_approved || p.date_created
  try {
    if (await deps.repo.usarIngreso(fila)) {
      if (aviso) await avisarYMarcar(deps, cuenta, fila)
      return respuesta(200, { ok: true, fecha })
    }
    const antes = await deps.repo.leerIngreso(cuenta, cuerpo.ingreso_id)
    if (!antes) return falla(503, 'No se pudo reservar el ingreso. Probá de nuevo.')
    if (antes.venta_id === cuerpo.venta_id) return respuesta(200, { ok: true, fecha, repetido: true })
    return falla(409, 'Ese ingreso ya se usó en otra venta.', 'usado')
  } catch {
    return falla(503, SIN_TABLA)
  }
}

// -----------------------------------------------------------------------------------------------
// Libreta de pagadores: clientes fijos que transfieren desde otro banco. Mercado Pago no da su CUIT;
// se carga una vez y la caja lo manda al facturador en cada venta de esa cuenta de origen.
// -----------------------------------------------------------------------------------------------
const MAX_PAGADORES = 30
const CONDICIONES_VALIDAS = CONDICIONES_IVA.map((c) => c.id)

// { cuenta, dias? (1 a 7, por defecto 7) }
// -> { pagadores: [{ clave | null, nombre | null, ultimo: { id, fecha, monto }, asignado: { cuit, condicion_iva } | null }], incompleto }
async function pagadores(cuerpo, deps) {
  const cuenta = cuerpo.cuenta
  const dias = cuerpo.dias === undefined ? MAX_DIAS : cuerpo.dias
  if (!Number.isInteger(dias) || dias < 1 || dias > MAX_DIAS) return falla(400, 'Los días tienen que ser de 1 a 7.')

  const sesionMp = await tokenDeCuenta(cuenta, deps)
  if (sesionMp.error) return falla(...ERRORES_DE_TOKEN[sesionMp.error], sesionMp.error)

  const ruta = '/v1/payments/search?sort=date_created&criteria=desc&range=date_created'
    + `&begin_date=NOW-${dias}DAYS&end_date=NOW&limit=${POR_PAGINA}`
  const r = await mp(sesionMp.token, 'GET', ruta, { fetchImpl: deps.fetchImpl })
  if (!r.ok || !Array.isArray(r.data?.results)) {
    return fallaDeMp(r, cuenta, sesionMp, deps, 'Mercado Pago no dejó consultar los ingresos')
  }

  let libreta
  try {
    libreta = new Map((await deps.repo.listarPagadores(cuenta)).map((f) => [f.clave, { cuit: f.cuit, condicion_iva: f.condicion_iva }]))
  } catch {
    return falla(503, SIN_LIBRETA)
  }

  const fechaDe = (p) => p.date_approved || p.date_created
  const recientes = r.data.results
    .filter((p) => p && typeof p === 'object' && esDeEstaCuenta(p, sesionMp.conexion) && esTransferenciaAprobada(p))
    .sort((a, b) => Date.parse(fechaDe(b)) - Date.parse(fechaDe(a)))

  const vistas = new Set()
  const filas = []
  for (const p of recientes) {
    const clave = clavePagador(p)
    if (clave) {
      if (vistas.has(clave)) continue
      vistas.add(clave)
    }
    filas.push({
      clave,
      nombre: nombrePagador(p),
      ultimo: { id: String(p.id), fecha: fechaDe(p), monto: Number(p.transaction_amount) },
      asignado: clave ? (libreta.get(clave) ?? null) : null,
    })
    if (filas.length >= MAX_PAGADORES) break
  }
  const total = Number(r.data.paging?.total)
  return respuesta(200, { pagadores: filas, incompleto: !(total <= POR_PAGINA) })
}

// { cuenta, clave, nombre?, cuit, condicion_iva } -> { ok: true }. Los mensajes no repiten el CUIT ni el nombre.
async function asignarPagador(cuerpo, deps) {
  if (typeof cuerpo.clave !== 'string' || !CLAVE_PAGADOR.test(cuerpo.clave)) return falla(400, 'El pagador no es válido.')
  if (typeof cuerpo.cuit !== 'string' || !cuitValido(cuerpo.cuit)) return falla(400, 'El CUIT no es válido.')
  if (!CONDICIONES_VALIDAS.includes(cuerpo.condicion_iva)) return falla(400, 'La condición frente al IVA no es válida.')
  if (cuerpo.nombre !== undefined && cuerpo.nombre !== null && (typeof cuerpo.nombre !== 'string' || cuerpo.nombre.trim().length > 80)) {
    return falla(400, 'El nombre no es válido.')
  }
  try {
    await deps.repo.guardarPagador({
      cuenta: cuerpo.cuenta, clave: cuerpo.clave, nombre: cuerpo.nombre?.trim() || null,
      cuit: cuerpo.cuit.replace(/\D/g, ''), condicion_iva: cuerpo.condicion_iva,
    })
  } catch {
    return falla(503, SIN_LIBRETA)
  }
  return respuesta(200, { ok: true })
}

// { cuenta, clave } -> { ok: true }
async function quitarPagador(cuerpo, deps) {
  if (typeof cuerpo.clave !== 'string' || !CLAVE_PAGADOR.test(cuerpo.clave)) return falla(400, 'El pagador no es válido.')
  try {
    await deps.repo.borrarPagador(cuerpo.cuenta, cuerpo.clave)
  } catch {
    return falla(503, SIN_LIBRETA)
  }
  return respuesta(200, { ok: true })
}

const ACCIONES = { buscar, usar, pagadores, asignar_pagador: asignarPagador, quitar_pagador: quitarPagador }

export async function atenderIngresos(cuerpo, deps) {
  const accion = cuerpo?.accion ?? 'buscar'
  if (typeof accion !== 'string' || !Object.hasOwn(ACCIONES, accion)) return falla(400, 'No se reconoce lo que se pidió.')
  if (!esCuenta(cuerpo?.cuenta)) return falla(400, 'La cuenta de cobro no es válida.')
  return ACCIONES[accion](cuerpo, deps)
}
