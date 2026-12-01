// Conexión de cada cuenta de cobro con Mercado Pago: autorización (OAuth con
// PKCE), renovación de permisos, caja QR y posnet. Lo importan Deno y Node.
//
// Todas las funciones reciben sus dependencias en `deps`:
//   repo      — ver repo.js
//   env       — los secretos, con sus nombres (MP_CAJA_CLIENT_ID, ...)
//   fetchImpl — fetch
//   ahora     — Date
// Las que atienden un pedido devuelven { status, cuerpo }. Ningún cuerpo lleva
// tokens, ni cifrados.

import { mp } from './mp.js'
import { cifrar, descifrar, nuevoPkce, nuevoState, stateValido } from './seguridad.js'

export const CUENTAS = Object.freeze(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'])
export const esCuenta = (v) => typeof v === 'string' && CUENTAS.includes(v)

const DIA_MS = 24 * 60 * 60 * 1000
const MARGEN_RENOVACION_MS = 30 * DIA_MS
const VIDA_STATE_MS = 10 * 60 * 1000
const VIDA_TOKEN_SEG = 180 * 24 * 60 * 60 // lo que informa Mercado Pago por defecto
const URL_AUTORIZACION = 'https://auth.mercadopago.com/authorization'
const PAGINA_CAJAS = 30
const PAGINA_TERMINALES = 50
const MAX_PAGINAS = 20

const SIN_CAJA_NI_POSNET = Object.freeze({
  external_pos_id: null, pos_nombre: null, qr_imagen: null, terminal_id: null,
})

const esTexto = (v) => typeof v === 'string' && v.trim().length > 0
const secretoState = (env) => `mp-caja-state:${env.MP_CAJA_CLIENT_SECRET}`
const redirectUri = (env) => `${env.SUPABASE_URL.replace(/\/+$/, '')}/functions/v1/mp-callback`
const credenciales = (env) => ({
  client_id: env.MP_CAJA_CLIENT_ID,
  client_secret: env.MP_CAJA_CLIENT_SECRET,
})

async function hashDe(texto) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(texto))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function venceEn(expiresIn, ahora) {
  const segundos = Number(expiresIn) > 0 ? Number(expiresIn) : VIDA_TOKEN_SEG
  return new Date(ahora.getTime() + segundos * 1000).toISOString()
}

// La dirección de la app sale solo del secreto APP_URL.
export function destinoApp(appUrl, ok) {
  let url
  try {
    url = new URL(appUrl)
  } catch {
    throw new Error('APP_URL no es una dirección válida')
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('APP_URL no es una dirección válida')
  }
  url.searchParams.set('mp', ok ? 'ok' : 'error')
  return url.href
}

// ---------------------------------------------------------------------------
// Token de una cuenta
// ---------------------------------------------------------------------------
// Faltan 30 días o menos. Sin una fecha que se entienda, también.
export function necesitaRenovar(venceEnFecha, ahora = new Date()) {
  const vence = Date.parse(venceEnFecha)
  return !(vence - ahora.getTime() > MARGEN_RENOVACION_MS)
}

function entregar(token, fila) {
  const { access_token_cifrado: _a, refresh_token_cifrado: _r, ...conexion } = fila
  return { token, conexion }
}

function abrir(paquete, env) {
  try {
    return descifrar(paquete, env.MP_CAJA_CLAVE_CIFRADO)
  } catch {
    return null
  }
}

const vigente = (fila, ahora) => Date.parse(fila.vence_en) > ahora.getTime()

// Cuando la renovación no se pudo hacer: sirve el token actual si no venció.
function usarActual(fila, token, ahora) {
  return vigente(fila, ahora) ? entregar(token, fila) : { error: 'transitorio' }
}

// Otra renovación cambió la fila mientras tanto: vale lo que quedó guardado.
async function loGuardado(cuenta, { repo, env, ahora }) {
  const fila = await repo.leerConexion(cuenta)
  if (!fila?.access_token_cifrado) return { error: 'sin_conexion' }
  const token = fila.requiere_reconectar ? null : abrir(fila.access_token_cifrado, env)
  if (!token) return { error: 'reconectar' }
  return usarActual(fila, token, ahora)
}

async function renovar(fila, token, deps) {
  const { repo, env, fetchImpl, ahora } = deps
  const refresh = abrir(fila.refresh_token_cifrado, env)
  if (!refresh) return vigente(fila, ahora) ? entregar(token, fila) : { error: 'reconectar' }

  const r = await mp(null, 'POST', '/oauth/token', {
    body: { ...credenciales(env), grant_type: 'refresh_token', refresh_token: refresh },
    fetchImpl,
  })
  // La condición evita pisar lo que haya guardado otra renovación simultánea.
  const condicion = { refreshAnterior: fila.refresh_token_cifrado }

  if (r.status === 400 || r.status === 401) {
    const marcada = await repo.actualizarConexion(fila.cuenta, { requiere_reconectar: true }, condicion)
    return marcada ? { error: 'reconectar' } : loGuardado(fila.cuenta, deps)
  }
  if (!r.ok || !esTexto(r.data?.access_token) || !esTexto(r.data?.refresh_token)) {
    return usarActual(fila, token, ahora)
  }

  const cambios = {
    access_token_cifrado: cifrar(r.data.access_token, env.MP_CAJA_CLAVE_CIFRADO),
    refresh_token_cifrado: cifrar(r.data.refresh_token, env.MP_CAJA_CLAVE_CIFRADO),
    vence_en: venceEn(r.data.expires_in, ahora),
    requiere_reconectar: false,
  }
  const guardar = () => repo.actualizarConexion(fila.cuenta, cambios, condicion)
  // El refresh token anterior ya se usó: vale la pena un segundo intento.
  const guardada = await guardar().catch(guardar)
  return guardada
    ? entregar(r.data.access_token, { ...fila, ...cambios })
    : loGuardado(fila.cuenta, deps)
}

// -> { token, conexion } | { error: 'sin_conexion' | 'reconectar' | 'transitorio' }
// `conexion` es la fila de mp_conexiones sin las dos columnas de tokens.
export async function tokenDeCuenta(cuenta, { repo, env, fetchImpl = fetch, ahora = new Date() }) {
  const deps = { repo, env, fetchImpl, ahora }
  if (!esCuenta(cuenta)) return { error: 'sin_conexion' }
  let fila
  let token
  try {
    fila = await repo.leerConexion(cuenta)
    if (!fila?.access_token_cifrado) return { error: 'sin_conexion' }
    if (fila.requiere_reconectar) return { error: 'reconectar' }
    // Si no se puede descifrar no se marca nada: puede ser la clave mal cargada.
    token = abrir(fila.access_token_cifrado, env)
    if (!token) return { error: 'reconectar' }
    if (!necesitaRenovar(fila.vence_en, ahora)) return entregar(token, fila)
    return await renovar(fila, token, deps)
  } catch {
    return token ? usarActual(fila, token, ahora) : { error: 'transitorio' }
  }
}

// ---------------------------------------------------------------------------
// Permiso revocado
// ---------------------------------------------------------------------------
// Para llamar cuando una llamada hecha con el token de una cuenta devuelve 401.
// Puede ser un rechazo de ese solo endpoint, así que se confirma con /users/me.
// Si también da 401, marca requiere_reconectar, salvo que mientras tanto la
// cuenta se haya reconectado o renovado. Nunca lanza.
// -> true solo si la cuenta quedó marcada.
export async function confirmarRevocacion(cuenta, token, { repo, env, fetchImpl = fetch }) {
  if (!esCuenta(cuenta)) return false
  try {
    const r = await mp(token, 'GET', '/users/me', { fetchImpl })
    if (r.status !== 401) return false
    const fila = await repo.leerConexion(cuenta)
    if (!fila || abrir(fila.access_token_cifrado, env) !== token) return false
    return await repo.actualizarConexion(cuenta, { requiere_reconectar: true },
      { accesoAnterior: fila.access_token_cifrado })
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Autorización
// ---------------------------------------------------------------------------
const respuesta = (status, cuerpo) => ({ status, cuerpo })
const falla = (status, error, codigo) => respuesta(status, codigo ? { error, codigo } : { error })
const cuentaInvalida = () => falla(400, 'La cuenta de cobro no es válida.')

// { cuenta } -> { url }
export async function atenderConectar(cuerpo, { repo, env, ahora = new Date() }) {
  const cuenta = cuerpo?.cuenta
  if (!esCuenta(cuenta)) return cuentaInvalida()

  const state = nuevoState(secretoState(env))
  const { verifier, challenge } = nuevoPkce()
  await repo.crearAutorizacion({
    state_hash: await hashDe(state),
    cuenta,
    verifier,
    vence_en: new Date(ahora.getTime() + VIDA_STATE_MS).toISOString(),
  })

  const url = new URL(URL_AUTORIZACION)
  url.search = new URLSearchParams({
    client_id: env.MP_CAJA_CLIENT_ID,
    response_type: 'code',
    platform_id: 'mp',
    state,
    redirect_uri: redirectUri(env),
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()
  return respuesta(200, { url: url.href })
}

// El código corto de error de Mercado Pago ('invalid_grant'); nada que no tenga
// esa forma.
const CODIGO_DE_ERROR = /^[A-Za-z0-9_.-]{1,60}$/

// Para saber por qué no se pudo conectar. Solo el status y ese código: nunca el
// cuerpo, el código de autorización, el state ni los tokens.
function anotarRechazo({ status, data }) {
  const codigo = typeof data?.error === 'string' && CODIGO_DE_ERROR.test(data.error) ? ` ${data.error}` : ''
  console.error(`mp-caja: Mercado Pago rechazó la autorización: ${status ?? 'sin respuesta'}${codigo}`)
}

// Vuelta de Mercado Pago, sin sesión: vale solo con un state propio, vigente y
// sin usar. -> true si la cuenta quedó conectada.
export async function completarAutorizacion({ code, state }, { repo, env, fetchImpl = fetch, ahora = new Date() }) {
  if (!esTexto(code) || !stateValido(state, secretoState(env))) return false

  // Se consume antes de canjear el código: sirve una sola vez, salga como salga.
  const autorizacion = await repo.consumirAutorizacion(await hashDe(state), ahora.toISOString())
  if (!autorizacion || !esCuenta(autorizacion.cuenta)) return false

  const r = await mp(null, 'POST', '/oauth/token', {
    body: {
      ...credenciales(env),
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(env),
      code_verifier: autorizacion.verifier,
    },
    fetchImpl,
  })
  const { access_token: acceso, refresh_token: refresh, user_id: usuario, expires_in: vida } = r.data ?? {}
  // Sin refresh token no se podría renovar: se rechaza ahora y no a los 180 días.
  if (!r.ok || !esTexto(acceso) || !esTexto(refresh) || !/^\d+$/.test(String(usuario ?? ''))) {
    anotarRechazo(r)
    return false
  }

  const { cuenta } = autorizacion
  const anterior = await repo.leerConexion(cuenta)
  const cambiaDeUsuario = !!anterior && anterior.mp_user_id !== String(usuario)
  // Un cobro abierto se consulta con la cuenta de Mercado Pago que lo creó.
  if (cambiaDeUsuario && await repo.hayCobroAbierto(cuenta)) return false

  await repo.guardarConexion({
    cuenta,
    mp_user_id: String(usuario),
    access_token_cifrado: cifrar(acceso, env.MP_CAJA_CLAVE_CIFRADO),
    refresh_token_cifrado: cifrar(refresh, env.MP_CAJA_CLAVE_CIFRADO),
    vence_en: venceEn(vida, ahora),
    requiere_reconectar: false,
    // La caja y el posnet son de la cuenta de Mercado Pago anterior.
    ...(cambiaDeUsuario ? SIN_CAJA_NI_POSNET : {}),
  })
  return true
}

// ---------------------------------------------------------------------------
// Configuración (mp-config)
// ---------------------------------------------------------------------------
const ERRORES_DE_TOKEN = {
  sin_conexion: [409, 'Esa cuenta no está conectada con Mercado Pago.'],
  reconectar: [409, 'El permiso de Mercado Pago venció o se quitó. Volvé a conectar la cuenta.'],
  transitorio: [503, 'No se pudo renovar el permiso de Mercado Pago. Probá de nuevo en un rato.'],
}
const fallaDeToken = (codigo) => falla(...ERRORES_DE_TOKEN[codigo], codigo)

// Falla de una llamada hecha con el token de la cuenta (`sesionMp` es lo que
// devuelve tokenDeCuenta). Pide reconectar solo si la revocación se confirma.
async function fallaDeMp(r, mensaje, { token, conexion }, deps) {
  const revocado = r.status === 401 && await confirmarRevocacion(conexion.cuenta, token, deps)
  return revocado ? fallaDeToken('reconectar') : falla(502, mensaje)
}

// Junta todas las páginas. `leer` saca la lista de la respuesta; si no la
// encuentra es una falla, nunca una lista vacía.
async function listarTodo({ token, ruta, porPagina, leer, fetchImpl }) {
  const todo = []
  for (let pagina = 0; pagina < MAX_PAGINAS; pagina++) {
    const r = await mp(token, 'GET', `${ruta}?limit=${porPagina}&offset=${todo.length}`, { fetchImpl })
    const lista = r.ok ? leer(r.data) : null
    if (!Array.isArray(lista)) return { r }
    todo.push(...lista)
    const total = r.data.paging?.total
    const fin = Number.isInteger(total) ? todo.length >= total : lista.length < porPagina
    if (fin || !lista.length) break
  }
  return { lista: todo }
}

const imagenQr = (caja) => caja?.qr?.image ?? caja?.qr_response?.image ?? null

async function cajasDe(sesionMp, deps) {
  const { lista, r } = await listarTodo({
    token: sesionMp.token, fetchImpl: deps.fetchImpl, ruta: '/pos', porPagina: PAGINA_CAJAS,
    // La cuenta real responde con results[]; la referencia de /v2/pos, con data[].
    leer: (data) => data?.results ?? data?.data,
  })
  if (!lista) {
    return { error: await fallaDeMp(r, 'Mercado Pago no devolvió las cajas. Probá de nuevo.', sesionMp, deps) }
  }
  return {
    // Sin external_id no se le pueden crear orders.
    cajas: lista.filter((c) => esTexto(c?.external_id)).map((c) => ({
      externalPosId: c.external_id,
      nombre: c.name || c.external_id,
      qrImagen: imagenQr(c),
    })),
  }
}

async function terminalesDe(sesionMp, deps) {
  const { lista, r } = await listarTodo({
    token: sesionMp.token, fetchImpl: deps.fetchImpl, ruta: '/terminals/v1/list', porPagina: PAGINA_TERMINALES,
    leer: (data) => data?.data?.terminals,
  })
  if (!lista) {
    return { error: await fallaDeMp(r, 'Mercado Pago no devolvió los posnet. Probá de nuevo.', sesionMp, deps) }
  }
  return {
    terminales: lista.filter((t) => esTexto(t?.id))
      .map((t) => ({ id: t.id, modo: t.operating_mode ?? null })),
  }
}

async function guardarEnConexion(cuenta, cambios, repo, cuerpo) {
  const guardado = await repo.actualizarConexion(cuenta, cambios)
  return guardado ? respuesta(200, cuerpo) : fallaDeToken('sin_conexion')
}

function guardarCaja(cuenta, caja, repo) {
  return guardarEnConexion(cuenta, {
    external_pos_id: caja.externalPosId,
    pos_nombre: caja.nombre,
    qr_imagen: caja.qrImagen,
  }, repo, { ok: true, pos: { nombre: caja.nombre, qrImagen: caja.qrImagen } })
}

// Mercado Pago solo acepta letras sin acentos, números, guiones y espacios.
const nombreDeCaja = (nombre) => nombre.normalize('NFD').replace(/\p{Diacritic}/gu, '')
  .replace(/[^A-Za-z0-9_-]+/g, ' ').trim().slice(0, 45).trim()

function coordenada(valor, limite) {
  if (typeof valor !== 'number' && !esTexto(valor)) return null
  const n = Number(valor)
  return Number.isFinite(n) && Math.abs(n) <= limite ? n : null
}

function leerDatosDeCaja(crear) {
  const textos = ['nombre', 'calle', 'numero', 'ciudad', 'provincia']
  if (!textos.every((campo) => esTexto(crear?.[campo]))) {
    return { error: 'Completá el nombre, la calle, el número, la ciudad y la provincia.' }
  }
  const latitud = coordenada(crear.latitud, 90)
  const longitud = coordenada(crear.longitud, 180)
  if (latitud === null || longitud === null) {
    return { error: 'Revisá la latitud y la longitud.' }
  }
  const nombreCaja = nombreDeCaja(crear.nombre)
  if (!nombreCaja) return { error: 'El nombre tiene que tener letras o números.' }
  return {
    nombre: crear.nombre.trim(),
    nombreCaja,
    ubicacion: {
      street_name: crear.calle.trim(),
      street_number: crear.numero.trim(),
      city_name: crear.ciudad.trim(),
      state_name: crear.provincia.trim(),
      latitude: latitud,
      longitude: longitud,
    },
  }
}

// Identificadores propios: solo letras y números (máximo 40 en las cajas).
const identificador = (prefijo) => prefijo + crypto.randomUUID().replaceAll('-', '').slice(0, 20)

async function estado({ repo, ahora = new Date() }) {
  const filas = new Map((await repo.listarConexiones()).map((f) => [f.cuenta, f]))
  return respuesta(200, {
    cuentas: Object.fromEntries(CUENTAS.map((cuenta) => {
      const f = filas.get(cuenta)
      return [cuenta, {
        conectada: !!f,
        // Con el permiso vencido también, aunque todavía no se haya marcado.
        reconectar: !!f && (!!f.requiere_reconectar || !vigente(f, ahora)),
        pos: f?.external_pos_id ? { nombre: f.pos_nombre, qrImagen: f.qr_imagen } : null,
        terminalId: f?.terminal_id ?? null,
      }]
    })),
  })
}

async function desconectar(cuenta, { repo }) {
  if (await repo.hayCobroAbierto(cuenta)) {
    return falla(409, 'Hay un cobro pendiente en esa cuenta. Terminalo o cancelalo antes de desconectar.')
  }
  await repo.borrarConexion(cuenta)
  return respuesta(200, { ok: true })
}

// Acciones que hablan con Mercado Pago: (cuerpo, token y conexión, deps).
const CON_TOKEN = {
  async listar_cajas(_cuerpo, sesionMp, deps) {
    const { conexion } = sesionMp
    const { cajas, error } = await cajasDe(sesionMp, deps)
    if (error) return error
    return respuesta(200, {
      cajas: cajas.map((c) => ({ ...c, elegida: c.externalPosId === conexion.external_pos_id })),
    })
  },

  async elegir_caja(cuerpo, sesionMp, deps) {
    const { conexion } = sesionMp
    const { repo } = deps
    const { cajas, error } = await cajasDe(sesionMp, deps)
    if (error) return error
    const caja = cajas.find((c) => c.externalPosId === cuerpo.external_pos_id)
    if (!caja) return falla(400, 'Esa caja no está en la cuenta de Mercado Pago.')
    return guardarCaja(conexion.cuenta, caja, repo)
  },

  async crear_caja(cuerpo, sesionMp, deps) {
    const { token, conexion } = sesionMp
    const { repo, fetchImpl } = deps
    const datos = leerDatosDeCaja(cuerpo.crear)
    if (datos.error) return falla(400, datos.error)

    const sucursal = await mp(token, 'POST', `/users/${encodeURIComponent(conexion.mp_user_id)}/stores`, {
      body: { name: datos.nombre, external_id: identificador('VCSUC'), location: datos.ubicacion },
      fetchImpl,
    })
    if (!sucursal.ok || !sucursal.data?.id) {
      return fallaDeMp(sucursal,
        'Mercado Pago no creó la sucursal. Revisá la dirección, la ciudad, la provincia y la ubicación.',
        sesionMp, deps)
    }

    const externalId = identificador('VCCAJA')
    const caja = await mp(token, 'POST', '/v2/pos', {
      body: {
        name: datos.nombreCaja,
        store_id: String(sucursal.data.id),
        external_id: externalId,
        config: { qr: { operating_mode: 'pdv' } },
      },
      idempotencia: externalId,
      fetchImpl,
    })
    if (!caja.ok || caja.data?.external_id !== externalId) {
      return fallaDeMp(caja,
        'Mercado Pago no confirmó la caja. Mirá la lista de cajas antes de crear otra.',
        sesionMp, deps)
    }
    return guardarCaja(conexion.cuenta, {
      externalPosId: externalId,
      nombre: caja.data.name || datos.nombreCaja,
      qrImagen: imagenQr(caja.data),
    }, repo)
  },

  async listar_terminales(_cuerpo, sesionMp, deps) {
    const { conexion } = sesionMp
    const { terminales, error } = await terminalesDe(sesionMp, deps)
    if (error) return error
    return respuesta(200, {
      terminales: terminales.map((t) => ({ ...t, elegida: t.id === conexion.terminal_id })),
    })
  },

  // El único lugar que cambia el modo de un posnet, y solo cuando se pide.
  async modo_terminal(cuerpo, sesionMp, deps) {
    const { token, conexion } = sesionMp
    const { repo, fetchImpl } = deps
    const { modo, terminal_id: id } = cuerpo
    if (modo !== 'PDV' && modo !== 'STANDALONE') return falla(400, 'Ese modo de posnet no es válido.')
    const { terminales, error } = await terminalesDe(sesionMp, deps)
    if (error) return error
    if (!terminales.some((t) => t.id === id)) {
      return falla(400, 'Ese posnet no está en la cuenta de Mercado Pago.')
    }

    const r = await mp(token, 'PATCH', '/terminals/v1/setup', {
      body: { terminals: [{ id, operating_mode: modo }] },
      fetchImpl,
    })
    if (r.status === 412) {
      return falla(409, 'Mercado Pago no permite el cambio: esa caja ya tiene otro posnet en modo PDV.')
    }
    if (r.status === 403) {
      return falla(409, 'Mercado Pago no dejó cambiar el modo (403): el posnet puede no tener sucursal y caja asociadas, o la aplicación no tener habilitado Point. Revisalo en el panel de Mercado Pago.')
    }
    const confirmado = r.ok && Array.isArray(r.data?.terminals)
      && r.data.terminals.some((t) => t?.id === id && t.operating_mode === modo)
    if (!confirmado) {
      return fallaDeMp(r,
        'Mercado Pago no confirmó el cambio de modo. Revisá en el posnet en qué modo quedó.',
        sesionMp, deps)
    }

    // Se guarda el que quedó en PDV. Con STANDALONE se olvida, si era el elegido.
    let terminalId = id
    if (modo === 'STANDALONE') terminalId = conexion.terminal_id === id ? null : conexion.terminal_id ?? null
    return guardarEnConexion(conexion.cuenta, { terminal_id: terminalId }, repo, { ok: true, terminalId })
  },
}

const CAMBIAN_CAJA_O_POSNET = ['elegir_caja', 'crear_caja', 'modo_terminal']

// { accion, cuenta?, ... }. Todas menos 'estado' necesitan `cuenta`.
export async function atenderConfig(cuerpo, deps) {
  const accion = cuerpo?.accion
  if (accion === 'estado') return estado(deps)

  const conToken = typeof accion === 'string' && Object.hasOwn(CON_TOKEN, accion)
  if (!conToken && accion !== 'desconectar') return falla(400, 'No se reconoce lo que se pidió.')
  if (!esCuenta(cuerpo.cuenta)) return cuentaInvalida()
  if (accion === 'desconectar') return desconectar(cuerpo.cuenta, deps)
  // Un cobro abierto repite su pedido a Mercado Pago con la caja y el posnet
  // de la cuenta: no pueden cambiar mientras tanto.
  if (CAMBIAN_CAJA_O_POSNET.includes(accion) && await deps.repo.hayCobroAbierto(cuerpo.cuenta)) {
    return falla(409, 'Hay un cobro pendiente en esa cuenta. Esperá a que termine o cancelalo antes de cambiar la caja o el posnet.')
  }

  const sesionMp = await tokenDeCuenta(cuerpo.cuenta, deps)
  if (sesionMp.error) return fallaDeToken(sesionMp.error)
  return CON_TOKEN[accion](cuerpo, sesionMp, deps)
}
