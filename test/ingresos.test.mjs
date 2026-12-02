// Búsqueda de ingresos por transferencia (mp-ingresos). Solo lee.
// Correr con: node --test test/ingresos.test.mjs
// No llama a Mercado Pago ni a Supabase: `fetch` y el repositorio son de mentira.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { atenderIngresos } from '../supabase/functions/_shared/ingresos.js'
import { cifrar } from '../supabase/functions/_shared/seguridad.js'

const CLAVE = Buffer.alloc(32, 7).toString('base64')
const ENV = Object.freeze({ MP_CAJA_CLAVE_CIFRADO: CLAVE, MP_CAJA_CLIENT_ID: '1', MP_CAJA_CLIENT_SECRET: 'x' })
const AHORA = new Date('2026-12-01T12:00:00.000Z')
const YO = '555'

function conexion(extra = {}) {
  return {
    cuenta: 'a', mp_user_id: YO, access_token_cifrado: cifrar('token-de-prueba', CLAVE),
    refresh_token_cifrado: cifrar('renovar', CLAVE), vence_en: '2027-03-01T00:00:00.000Z',
    requiere_reconectar: false, ...extra,
  }
}
function repoCon(fila, { usados = [], sinTabla = false, pagadores = [] } = {}) {
  const filas = new Map(fila ? [[fila.cuenta, { ...fila }]] : [])
  const libreta = new Map(pagadores.map((p) => [`${p.cuenta ?? 'a'}:${p.clave}`, { cuenta: 'a', ...p }]))
  const reservas = new Map(usados.map((u) => [`a:${u.ingreso_id}`, { cuenta: 'a', ...u }]))
  const tabla = () => { if (sinTabla) throw new Error('no existe la tabla') }
  return {
    escrituras: [],
    reservas,
    libreta,
    async leerPagador(c, k) { return libreta.get(`${c}:${k}`) ?? null },
    async listarPagadores(c) { return [...libreta.values()].filter((p) => p.cuenta === c) },
    async guardarPagador(f) { libreta.set(`${f.cuenta}:${f.clave}`, { ...f }) },
    async borrarPagador(c, k) { libreta.delete(`${c}:${k}`) },
    async ingresosSinAvisar(c, desde, limite) {
      return [...reservas.values()].filter((f) => f.cuenta === c && f.aviso_emisor && !f.avisado_en && f.usado_en >= desde).slice(0, limite)
    },
    async marcarAvisado(c, id, ahora) { const f = reservas.get(`${c}:${id}`); if (f && !f.avisado_en) f.avisado_en = ahora },
    async ingresosUsados(cuenta, ids) { tabla(); return [...reservas.values()].filter((u) => u.cuenta === cuenta && ids.includes(u.ingreso_id)) },
    async usarIngreso(f) { tabla(); const k = `${f.cuenta}:${f.ingreso_id}`; if (reservas.has(k)) return null; reservas.set(k, { ...f }); return { ...f } },
    async leerIngreso(cuenta, id) { tabla(); return reservas.get(`${cuenta}:${id}`) ?? null },
    async leerConexion(c) { return filas.get(c) ? { ...filas.get(c) } : null },
    async actualizarConexion(c, cambios) { this.escrituras.push([c, cambios]); Object.assign(filas.get(c), cambios); return true },
  }
}
function mpFalso(respuestas) {
  const llamadas = []
  const fetchImpl = async (url, opciones) => {
    llamadas.push({ url, metodo: opciones.method, auth: opciones.headers.Authorization })
    const r = respuestas(url)
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.cuerpo }
  }
  return { fetchImpl, llamadas }
}
const pago = (extra = {}) => ({
  id: 9001, status: 'approved', operation_type: 'money_transfer', transaction_amount: 14.63, collector_id: Number(YO),
  date_created: '2026-12-01T11:30:00.000-04:00', date_approved: '2026-12-01T11:30:01.000-04:00',
  payer: { id: 7, email: 'secreto@ejemplo.test', first_name: 'NOMBRESECRETO',
    identification: { type: 'DNI', number: '30123456' } },
  ...extra,
})
const buscar = (r) => ({ status: 200, cuerpo: { paging: { total: r.length }, results: r } })
const pedir = (cuerpo, { repo = repoCon(conexion()), mpf }) =>
  atenderIngresos(cuerpo, { env: ENV, repo, fetchImpl: mpf.fetchImpl, ahora: AHORA })

test('rechaza cuenta, importe, días y fecha que no sirven', async () => {
  const mpf = mpFalso(() => buscar([]))
  for (const malo of [
    { cuenta: 'z', monto: 5 }, { cuenta: 'a', monto: 0 }, { cuenta: 'a', monto: -1 }, { cuenta: 'a', monto: 1.005 },
    { cuenta: 'a', monto: '5' }, { cuenta: 'a', monto: Infinity }, { cuenta: 'a', monto: 99_999_999 },
    { cuenta: 'a', monto: 5, dias: 0 }, { cuenta: 'a', monto: 5, dias: 8 }, { cuenta: 'a', monto: 5, dias: 1.5 },
    { cuenta: 'a', monto: 5, desde: 'ayer' }, { cuenta: 'a', monto: 5, desde: 5 }, null,
  ]) {
    const r = await pedir(malo, { mpf })
    assert.equal(r.status, 400, JSON.stringify(malo))
  }
  assert.equal(mpf.llamadas.length, 0, 'sin pedido válido no se consulta nada')
})

test('sin conexión o con el permiso vencido pide conectar, sin consultar ingresos', async () => {
  const mpf = mpFalso(() => buscar([]))
  const a = await pedir({ cuenta: 'a', monto: 5 }, { repo: repoCon(null), mpf })
  assert.deepEqual([a.status, a.cuerpo.codigo], [409, 'sin_conexion'])
  const b = await pedir({ cuenta: 'a', monto: 5 }, { repo: repoCon(conexion({ requiere_reconectar: true })), mpf })
  assert.deepEqual([b.status, b.cuerpo.codigo], [409, 'reconectar'])
  assert.equal(mpf.llamadas.length, 0)
})

test('hace un solo GET con el token de la cuenta y pide las últimas 24 horas', async () => {
  const mpf = mpFalso(() => buscar([]))
  await pedir({ cuenta: 'a', monto: 14.63 }, { mpf })
  assert.equal(mpf.llamadas.length, 1)
  const [l] = mpf.llamadas
  assert.equal(l.metodo, 'GET')
  assert.equal(l.auth, 'Bearer token-de-prueba')
  assert.ok(l.url.startsWith('https://api.mercadopago.com/v1/payments/search?'))
  assert.ok(l.url.includes('begin_date=NOW-1DAYS') && l.url.includes('end_date=NOW') && l.url.includes('limit=100'))
  await pedir({ cuenta: 'a', monto: 14.63, dias: 3 }, { mpf })
  assert.ok(mpf.llamadas[1].url.includes('begin_date=NOW-3DAYS'))
})

test('devuelve solo transferencias aprobadas que entraron, del mismo importe', async () => {
  const mpf = mpFalso(() => buscar([
    pago(),
    pago({ id: 2, operation_type: 'account_fund', payment_type_id: 'bank_transfer' }),
    pago({ id: 3, collector_id: 999 }),                       // entró a otra cuenta
    pago({ id: 4, collector_id: undefined, collector: { id: 999 } }),
    pago({ id: 5, status: 'pending' }),
    pago({ id: 6, status: 'refunded' }),
    pago({ id: 7, transaction_amount: 14.64 }),
    pago({ id: 8, operation_type: 'regular_payment' }),        // una venta con tarjeta o QR: no es transferencia
    pago({ id: 10, collector_id: undefined, collector: { id: Number(YO) } }),
    null,
  ]))
  const r = await pedir({ cuenta: 'a', monto: 14.63 }, { mpf })
  assert.equal(r.status, 200)
  assert.deepEqual(r.cuerpo.ingresos.map((i) => i.id), ['9001', '2', '10'])
  assert.deepEqual(r.cuerpo.ingresos.map((i) => i.tipo), ['money_transfer', 'account_fund', 'money_transfer'])
  assert.equal(r.cuerpo.otros, 1)
  assert.equal(r.cuerpo.incompleto, false)
  assert.deepEqual(r.cuerpo.ingresos[0], {
    id: '9001', fecha: '2026-12-01T11:30:01.000-04:00', monto: 14.63, tipo: 'money_transfer',
    documento: { tipo: 'DNI', fin: '456' }, usado: null,
  })
})

test('nunca devuelve nombres, mails ni el documento completo', async () => {
  const mpf = mpFalso(() => buscar([pago()]))
  const r = await pedir({ cuenta: 'a', monto: 14.63 }, { mpf })
  const texto = JSON.stringify(r)
  for (const secreto of ['secreto@ejemplo.test', 'NOMBRESECRETO', '30123456', '30123']) assert.ok(!texto.includes(secreto), secreto)
})

test('un documento corto o ausente no muestra cifras', async () => {
  const mpf = mpFalso(() => buscar([pago({ payer: { identification: { type: 'DNI', number: '123' } } }), pago({ id: 2, payer: null })]))
  const r = await pedir({ cuenta: 'a', monto: 14.63 }, { mpf })
  assert.deepEqual(r.cuerpo.ingresos.map((i) => i.documento.fin), [null, null])
})

test('compara el importe en centavos, sin errores de redondeo', async () => {
  const mpf = mpFalso(() => buscar([pago({ transaction_amount: 0.3 }), pago({ id: 2, transaction_amount: 0.30000000000000004 })]))
  const r = await pedir({ cuenta: 'a', monto: 0.3 }, { mpf })
  assert.equal(r.cuerpo.ingresos.length, 2)
})

test('"desde" deja afuera lo anterior', async () => {
  const mpf = mpFalso(() => buscar([
    pago({ id: 1, date_approved: '2026-12-01T11:30:01.000-04:00' }),   // 15:30 UTC
    pago({ id: 2, date_approved: '2026-12-01T08:00:00.000-04:00' }),   // 12:00 UTC
  ]))
  const r = await pedir({ cuenta: 'a', monto: 14.63, desde: '2026-12-01T14:00:00.000Z' }, { mpf })
  assert.deepEqual(r.cuerpo.ingresos.map((i) => i.id), ['1'])
})

test('avisa si hay más movimientos que los que se pidieron', async () => {
  const mpf = mpFalso(() => ({ status: 200, cuerpo: { paging: { total: 250 }, results: [pago()] } }))
  const r = await pedir({ cuenta: 'a', monto: 14.63 }, { mpf })
  assert.equal(r.cuerpo.incompleto, true)
  const sinTotal = mpFalso(() => ({ status: 200, cuerpo: { results: [] } }))
  assert.equal((await pedir({ cuenta: 'a', monto: 14.63 }, { mpf: sinTotal })).cuerpo.incompleto, true)
})

test('un rechazo de la búsqueda dice el código y no marca la cuenta', async () => {
  const repo = repoCon(conexion())
  const mpf = mpFalso(() => ({ status: 403, cuerpo: { message: 'forbidden' } }))
  const r = await pedir({ cuenta: 'a', monto: 5 }, { repo, mpf })
  assert.equal(r.status, 502)
  assert.match(r.cuerpo.error, /403/)
  assert.equal(repo.escrituras.length, 0)
})

test('un 401 confirmado pide reconectar; si /users/me anda, es solo un error', async () => {
  const repo = repoCon(conexion())
  const revocado = mpFalso(() => ({ status: 401, cuerpo: {} }))
  const a = await pedir({ cuenta: 'a', monto: 5 }, { repo, mpf: revocado })
  assert.deepEqual([a.status, a.cuerpo.codigo], [409, 'reconectar'])
  assert.equal(repo.escrituras.length, 1)

  const repo2 = repoCon(conexion())
  const rechazoSuelto = mpFalso((url) => (url.endsWith('/users/me') ? { status: 200, cuerpo: {} } : { status: 401, cuerpo: {} }))
  const b = await pedir({ cuenta: 'a', monto: 5 }, { repo: repo2, mpf: rechazoSuelto })
  assert.equal(b.status, 502)
  assert.equal(repo2.escrituras.length, 0)
})

test('sin respuesta de Mercado Pago o con una respuesta rara no inventa ingresos', async () => {
  const caido = { fetchImpl: async () => { throw new Error('red') }, llamadas: [] }
  const a = await pedir({ cuenta: 'a', monto: 5 }, { mpf: caido })
  assert.equal(a.status, 502)
  const raro = mpFalso(() => ({ status: 200, cuerpo: { results: 'no' } }))
  const b = await pedir({ cuenta: 'a', monto: 5 }, { mpf: raro })
  assert.equal(b.status, 502)
})

// ---------------------------------------------------------------------------
// Ingresos ya usados y reserva (accion 'usar')
// ---------------------------------------------------------------------------
test('buscar marca los ingresos que ya se usaron en una venta', async () => {
  const repo = repoCon(conexion(), { usados: [{ ingreso_id: '2', venta_id: 'venta-1', dispositivo: 'caja-1' }] })
  const mpf = mpFalso(() => buscar([pago(), pago({ id: 2 })]))
  const r = await pedir({ cuenta: 'a', monto: 14.63 }, { repo, mpf })
  assert.deepEqual(r.cuerpo.ingresos.map((i) => [i.id, i.usado]), [['9001', null], ['2', { venta_id: 'venta-1', dispositivo: 'caja-1' }]])
})

test('buscar sin la tabla instalada explica qué falta y no inventa ingresos libres', async () => {
  const repo = repoCon(conexion(), { sinTabla: true })
  const mpf = mpFalso(() => buscar([pago()]))
  const r = await pedir({ cuenta: 'a', monto: 14.63 }, { repo, mpf })
  assert.equal(r.status, 503)
  assert.match(r.cuerpo.error, /mp_ingresos/)
})

test('una accion que no existe se rechaza', async () => {
  const r = await pedir({ cuenta: 'a', accion: 'borrar', monto: 5 }, { mpf: mpFalso(() => buscar([])) })
  assert.equal(r.status, 400)
  const r2 = await pedir({ cuenta: 'a', accion: 'constructor', monto: 5 }, { mpf: mpFalso(() => buscar([])) })
  assert.equal(r2.status, 400)
})

const USAR = { accion: 'usar', cuenta: 'a', ingreso_id: '9001', monto: 14.63, venta_id: 'venta-1', dispositivo: 'caja-1' }
const unPago = (extra) => mpFalso((url) => (url.endsWith('/v1/payments/9001') ? { status: 200, cuerpo: pago(extra) } : { status: 404, cuerpo: {} }))

test('usar reserva el ingreso para una venta, después de mirarlo en Mercado Pago', async () => {
  const repo = repoCon(conexion())
  const mpf = unPago()
  const r = await pedir(USAR, { repo, mpf })
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.ok, true)
  assert.equal(mpf.llamadas.length, 1)
  assert.equal(mpf.llamadas[0].metodo, 'GET')
  assert.equal(mpf.llamadas[0].url, 'https://api.mercadopago.com/v1/payments/9001')
  assert.deepEqual([...repo.reservas.values()].map((f) => [f.cuenta, f.ingreso_id, f.venta_id, f.dispositivo, f.monto, f.usado_en]),
    [['a', '9001', 'venta-1', 'caja-1', 14.63, AHORA.toISOString()]])
})

test('usar dos veces para la misma venta responde bien; para otra venta, 409 usado', async () => {
  const repo = repoCon(conexion())
  assert.equal((await pedir(USAR, { repo, mpf: unPago() })).status, 200)
  const igual = await pedir(USAR, { repo, mpf: unPago() })
  assert.deepEqual([igual.status, igual.cuerpo.repetido], [200, true])
  const otra = await pedir({ ...USAR, venta_id: 'venta-2', dispositivo: 'caja-2' }, { repo, mpf: unPago() })
  assert.deepEqual([otra.status, otra.cuerpo.codigo], [409, 'usado'])
  assert.equal(repo.reservas.size, 1)
  assert.equal([...repo.reservas.values()][0].venta_id, 'venta-1')
})

test('usar no reserva lo que no es una transferencia aprobada que entró a esa cuenta, con ese importe', async () => {
  for (const [extra, codigo] of [
    [{ status: 'pending' }, 'no_es'], [{ status: 'refunded' }, 'no_es'], [{ operation_type: 'regular_payment' }, 'no_es'],
    [{ collector_id: 999 }, 'no_es'], [{ id: 12 }, 'no_es'], [{ transaction_amount: 14.64 }, 'importe'],
  ]) {
    const repo = repoCon(conexion())
    const r = await pedir(USAR, { repo, mpf: unPago(extra) })
    assert.deepEqual([r.status, r.cuerpo.codigo], [409, codigo], JSON.stringify(extra))
    assert.equal(repo.reservas.size, 0)
  }
})

test('usar valida lo que recibe antes de consultar nada', async () => {
  const mpf = unPago()
  for (const malo of [
    { ...USAR, ingreso_id: '9001/../x' }, { ...USAR, ingreso_id: 9001 }, { ...USAR, ingreso_id: '' },
    { ...USAR, monto: 0 }, { ...USAR, venta_id: 'con espacio' }, { ...USAR, venta_id: undefined },
    { ...USAR, dispositivo: 'a'.repeat(65) }, { ...USAR, dispositivo: undefined },
  ]) {
    assert.equal((await pedir(malo, { mpf })).status, 400, JSON.stringify(malo))
  }
  assert.equal(mpf.llamadas.length, 0)
})

test('usar: ingreso inexistente, sin respuesta, sin tabla y permiso vencido', async () => {
  const noExiste = mpFalso(() => ({ status: 404, cuerpo: {} }))
  assert.equal((await pedir(USAR, { mpf: noExiste })).status, 404)
  const caido = { fetchImpl: async () => { throw new Error('red') }, llamadas: [] }
  assert.equal((await pedir(USAR, { mpf: caido })).status, 502)
  const sinTabla = await pedir(USAR, { repo: repoCon(conexion(), { sinTabla: true }), mpf: unPago() })
  assert.equal(sinTabla.status, 503)
  const vencido = await pedir(USAR, { repo: repoCon(conexion({ requiere_reconectar: true })), mpf: unPago() })
  assert.deepEqual([vencido.status, vencido.cuerpo.codigo], [409, 'reconectar'])
})

test('usar deja una sola reserva aunque lleguen dos pedidos a la vez de dispositivos distintos', async () => {
  const repo = repoCon(conexion())
  const [a, b] = await Promise.all([
    pedir(USAR, { repo, mpf: unPago() }),
    pedir({ ...USAR, venta_id: 'venta-2', dispositivo: 'caja-2' }, { repo, mpf: unPago() }),
  ])
  assert.deepEqual([a.status, b.status].sort(), [200, 409])
  assert.equal(repo.reservas.size, 1)
})

// --- aviso al facturador ---------------------------------------------------------------------------
const ENV_AVISO = { ...ENV, FACTURADOR_URL: 'https://facturador.test', FACTURADOR_SECRETO: 's3cr3to', FACTURADOR_EMISORES: 'a=guido,b=nadia' }
const DE_BANCO = { point_of_interaction: { transaction_data: { bank_info: { payer: { external_account_id: 'abc-1', long_name: 'Ana Perez' } } } } }
const CLIENTE = { clave: 'ext:abc-1', nombre: 'Ana Perez', cuit: '20111111112', condicion_iva: 6 }

// Mercado Pago de mentira + facturador de mentira: anota los avisos y responde lo que se le pida.
function conFacturador(mpf, { responde = true } = {}) {
  const avisos = []
  const fetchImpl = async (url, opciones) => {
    if (String(url).startsWith('https://facturador.test')) {
      avisos.push({ url, headers: opciones.headers, cuerpo: JSON.parse(opciones.body) })
      if (!responde) throw new Error('facturador caido')
      return { ok: true, status: 200 }
    }
    return mpf.fetchImpl(url, opciones)
  }
  return { fetchImpl, avisos }
}
const pedirAviso = (cuerpo, { repo, fachada, env = ENV_AVISO }) =>
  atenderIngresos(cuerpo, { env, repo, fetchImpl: fachada.fetchImpl, ahora: AHORA })

test('usar con un pagador de la libreta avisa al facturador con su CUIT y marca el aviso', async () => {
  const repo = repoCon(conexion(), { pagadores: [CLIENTE] })
  const fachada = conFacturador(unPago(DE_BANCO))
  const r = await pedirAviso(USAR, { repo, fachada })
  assert.deepEqual([r.status, r.cuerpo.ok], [200, true])
  assert.equal(fachada.avisos.length, 1)
  assert.equal(fachada.avisos[0].url, 'https://facturador.test/api/venta-confirmada')
  assert.equal(fachada.avisos[0].headers['x-caja-secreto'], 's3cr3to')
  assert.deepEqual(fachada.avisos[0].cuerpo, { pago_id: '9001', cuenta: 'guido', cuit: '20111111112', condicion_iva: 6 })
  assert.equal(repo.reservas.get('a:9001').avisado_en, AHORA.toISOString())
})

test('usar con un pagador desconocido avisa sin CUIT', async () => {
  const repo = repoCon(conexion())
  const fachada = conFacturador(unPago(DE_BANCO))
  await pedirAviso(USAR, { repo, fachada })
  assert.deepEqual(fachada.avisos[0].cuerpo, { pago_id: '9001', cuenta: 'guido', cuit: null, condicion_iva: null })
})

test('usar sin identificador de cuenta de origen avisa sin CUIT', async () => {
  const repo = repoCon(conexion(), { pagadores: [CLIENTE] })
  const fachada = conFacturador(unPago())
  await pedirAviso(USAR, { repo, fachada })
  assert.equal(fachada.avisos[0].cuerpo.cuit, null)
})

test('con el facturador caido la venta queda reservada y el aviso pendiente', async () => {
  const repo = repoCon(conexion())
  const fachada = conFacturador(unPago(DE_BANCO), { responde: false })
  const r = await pedirAviso(USAR, { repo, fachada })
  assert.deepEqual([r.status, r.cuerpo.ok], [200, true])
  assert.equal(repo.reservas.size, 1)
  assert.equal(repo.reservas.get('a:9001').avisado_en, undefined)
  assert.equal(repo.reservas.get('a:9001').aviso_emisor, 'guido')
})

test('la siguiente llamada reintenta los avisos pendientes y no repite los ya enviados', async () => {
  const repo = repoCon(conexion())
  await pedirAviso(USAR, { repo, fachada: conFacturador(unPago(DE_BANCO), { responde: false }) })
  const fachada = conFacturador(mpFalso(() => buscar([])))
  await pedirAviso({ cuenta: 'a', monto: 5 }, { repo, fachada })
  assert.equal(fachada.avisos.length, 1)
  assert.equal(fachada.avisos[0].cuerpo.pago_id, '9001')
  assert.equal(repo.reservas.get('a:9001').avisado_en, AHORA.toISOString())
  await pedirAviso({ cuenta: 'a', monto: 5 }, { repo, fachada })
  assert.equal(fachada.avisos.length, 1, 'ya avisado: no se reenvia')
})

test('sin las variables del facturador, o con una cuenta sin emisor, no se avisa nada', async () => {
  const sin = conFacturador(unPago(DE_BANCO))
  const repo = repoCon(conexion())
  await pedirAviso(USAR, { repo, fachada: sin, env: ENV })
  assert.equal(sin.avisos.length, 0)
  assert.equal(repo.reservas.get('a:9001').aviso_emisor, undefined)

  const sinEmisor = conFacturador(unPago(DE_BANCO))
  await pedirAviso({ ...USAR, ingreso_id: '9001' }, { repo: repoCon(conexion()), fachada: sinEmisor, env: { ...ENV_AVISO, FACTURADOR_EMISORES: 'b=nadia' } })
  assert.equal(sinEmisor.avisos.length, 0)
})

test('usar repetido para la misma venta no avisa dos veces', async () => {
  const repo = repoCon(conexion())
  const fachada = conFacturador(unPago(DE_BANCO))
  await pedirAviso(USAR, { repo, fachada })
  const otra = await pedirAviso(USAR, { repo, fachada })
  assert.equal(otra.cuerpo.repetido, true)
  assert.equal(fachada.avisos.length, 1)
})

test('si la libreta no se puede leer, usar igual reserva y avisa sin CUIT', async () => {
  const repo = repoCon(conexion(), { pagadores: [CLIENTE] })
  repo.leerPagador = async () => { throw new Error('base caida') }
  const fachada = conFacturador(unPago(DE_BANCO))
  const r = await pedirAviso(USAR, { repo, fachada })
  assert.equal(r.status, 200)
  assert.equal(fachada.avisos[0].cuerpo.cuit, null)
})

// --- libreta de pagadores --------------------------------------------------------------------------
const transf = (id, clave, nombre, extra = {}) => pago({
  id, operation_type: 'money_transfer', transaction_amount: 1000 + Number(id),
  point_of_interaction: { transaction_data: { bank_info: { payer: { ...(clave ? { external_account_id: clave } : {}), long_name: nombre } } } },
  ...extra,
})
const LISTA = { accion: 'pagadores', cuenta: 'a' }

test('pagadores agrupa por cuenta de origen, deja al más nuevo y marca a los clientes fijos', async () => {
  const mpf = mpFalso(() => buscar([
    transf(3, 'x-1', 'Ana Perez', { date_approved: '2026-12-01T12:00:00.000-04:00' }),
    transf(2, 'y-2', 'Beto Gomez'),
    transf(1, 'x-1', 'Ana Perez', { date_approved: '2026-11-30T12:00:00.000-04:00' }),
  ]))
  const repo = repoCon(conexion(), { pagadores: [{ clave: 'ext:x-1', nombre: 'Ana Perez', cuit: '20111111112', condicion_iva: 6 }] })
  const r = await pedir(LISTA, { repo, mpf })
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.pagadores.length, 2)
  const ana = r.cuerpo.pagadores.find((x) => x.clave === 'ext:x-1')
  assert.equal(ana.nombre, 'Ana Perez')
  assert.equal(ana.ultimo.id, '3')
  assert.deepEqual(ana.asignado, { cuit: '20111111112', condicion_iva: 6 })
  assert.equal(r.cuerpo.pagadores.find((x) => x.clave === 'ext:y-2').asignado, null)
})

test('pagadores: una transferencia sin identificador sale como fila sin clave, una por movimiento', async () => {
  const mpf = mpFalso(() => buscar([transf(1, null, 'Sin Id'), transf(2, null, 'Sin Id')]))
  const r = await pedir(LISTA, { repo: repoCon(conexion()), mpf })
  assert.equal(r.cuerpo.pagadores.length, 2)
  assert.ok(r.cuerpo.pagadores.every((x) => x.clave === null && x.asignado === null))
})

test('pagadores ignora lo que no es una transferencia aprobada que entró a esa cuenta', async () => {
  const mpf = mpFalso(() => buscar([
    transf(1, 'a-1', 'Ok'),
    transf(2, 'b-2', 'Ajena', { collector_id: 777 }),
    transf(3, 'c-3', 'Rechazada', { status: 'rejected' }),
    transf(4, 'd-4', 'Otra operacion', { operation_type: 'regular_payment' }),
  ]))
  const r = await pedir(LISTA, { repo: repoCon(conexion()), mpf })
  assert.deepEqual(r.cuerpo.pagadores.map((x) => x.clave), ['ext:a-1'])
})

test('pagadores: sin conexión o con el permiso vencido pide conectar', async () => {
  const mpf = mpFalso(() => buscar([]))
  const r = await pedir(LISTA, { repo: repoCon(null), mpf })
  assert.deepEqual([r.status, r.cuerpo.codigo], [409, 'sin_conexion'])
})

const ASIGNAR = { accion: 'asignar_pagador', cuenta: 'a', clave: 'ext:x-1', nombre: 'Ana Perez', cuit: '20-11111111-2', condicion_iva: 6 }

test('asignar_pagador guarda a un cliente fijo con el CUIT solo en dígitos', async () => {
  const repo = repoCon(conexion())
  const r = await pedir(ASIGNAR, { repo, mpf: mpFalso(() => buscar([])) })
  assert.deepEqual([r.status, r.cuerpo.ok], [200, true])
  assert.deepEqual(repo.libreta.get('a:ext:x-1'), { cuenta: 'a', clave: 'ext:x-1', nombre: 'Ana Perez', cuit: '20111111112', condicion_iva: 6 })
})

test('asignar_pagador rechaza CUIT inválido, clave mal formada y condición fuera de lista', async () => {
  const repo = repoCon(conexion())
  const mpf = mpFalso(() => buscar([]))
  for (const malo of [
    { cuit: '20111111111' }, { cuit: 20111111112 }, { clave: 'ext:con espacio' }, { clave: 'otra:x' }, { clave: null },
    { condicion_iva: 2 }, { condicion_iva: '6' }, { nombre: 'n'.repeat(81) },
  ]) {
    const r = await pedir({ ...ASIGNAR, ...malo }, { repo, mpf })
    assert.equal(r.status, 400, JSON.stringify(malo))
    assert.ok(!JSON.stringify(r.cuerpo).includes('2011'), 'el error no repite el CUIT')
  }
  assert.equal(repo.libreta.size, 0)
})

test('quitar_pagador borra al cliente fijo de esa cuenta', async () => {
  const repo = repoCon(conexion(), { pagadores: [{ clave: 'ext:x-1', cuit: '20111111112', condicion_iva: 6 }] })
  const r = await pedir({ accion: 'quitar_pagador', cuenta: 'a', clave: 'ext:x-1' }, { repo, mpf: mpFalso(() => buscar([])) })
  assert.deepEqual([r.status, r.cuerpo.ok], [200, true])
  assert.equal(repo.libreta.size, 0)
  const mala = await pedir({ accion: 'quitar_pagador', cuenta: 'a', clave: 'x' }, { repo, mpf: mpFalso(() => buscar([])) })
  assert.equal(mala.status, 400)
})

test('la libreta sin la tabla instalada explica qué falta', async () => {
  const repo = repoCon(conexion())
  repo.guardarPagador = async () => { throw new Error('no existe la tabla') }
  const r = await pedir(ASIGNAR, { repo, mpf: mpFalso(() => buscar([])) })
  assert.equal(r.status, 503)
  assert.match(r.cuerpo.error, /pagadores-mp\.sql/)
})
