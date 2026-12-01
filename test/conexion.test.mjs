// Conexión con Mercado Pago: autorización, renovación y configuración.
// Correr con: node --test test/conexion.test.mjs
// No llama a Mercado Pago ni a Supabase: `fetch` y el repositorio son de mentira.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { mp } from '../supabase/functions/_shared/mp.js'
import {
  atenderConectar, atenderConfig, completarAutorizacion, destinoApp, esCuenta,
  necesitaRenovar, tokenDeCuenta,
} from '../supabase/functions/_shared/conexion.js'
import * as conexion from '../supabase/functions/_shared/conexion.js'
import { servirCallback, servirConSesion, usuarioDeSesion } from '../supabase/functions/_shared/http.js'
import { crearRepo } from '../supabase/functions/_shared/repo.js'
import { cifrar, descifrar, nuevoState } from '../supabase/functions/_shared/seguridad.js'

// Valores inventados para los tests.
const CLAVE = Buffer.alloc(32, 7).toString('base64')
const ENV = Object.freeze({
  SUPABASE_URL: 'https://proyecto.test',
  SUPABASE_ANON_KEY: 'clave-publica-de-prueba',
  SUPABASE_SERVICE_ROLE_KEY: 'clave-de-servicio-de-prueba',
  MP_CAJA_CLIENT_ID: '123456',
  MP_CAJA_CLIENT_SECRET: 'secreto-de-prueba',
  MP_CAJA_CLAVE_CIFRADO: CLAVE,
  APP_URL: 'https://app.test/caja/',
})
const AHORA = new Date('2026-11-28T12:00:00.000Z')
const DIA = 24 * 60 * 60 * 1000
const enDias = (n) => new Date(AHORA.getTime() + n * DIA).toISOString()

function conexionDe(cuenta, { dias = 100, ...resto } = {}) {
  return {
    cuenta,
    mp_user_id: '999',
    access_token_cifrado: cifrar('acceso-viejo', CLAVE),
    refresh_token_cifrado: cifrar('renovar-viejo', CLAVE),
    vence_en: enDias(dias),
    requiere_reconectar: false,
    external_pos_id: null,
    pos_nombre: null,
    qr_imagen: null,
    terminal_id: null,
    ...resto,
  }
}

// Repositorio en memoria con las mismas garantías que el real.
function repoMemoria({ conexiones = [], cobrosAbiertos = [] } = {}) {
  const filas = new Map(conexiones.map((c) => [c.cuenta, { ...c }]))
  const autorizaciones = new Map()
  const copia = (f) => (f ? { ...f } : null)
  return {
    filas,
    autorizaciones,
    escrituras: [],
    async leerConexion(cuenta) { return copia(filas.get(cuenta)) },
    async listarConexiones() { return [...filas.values()].map(copia) },
    async guardarConexion(fila) {
      this.escrituras.push(['guardar', fila.cuenta])
      filas.set(fila.cuenta, { ...filas.get(fila.cuenta), ...fila })
    },
    async actualizarConexion(cuenta, cambios, { refreshAnterior, accesoAnterior } = {}) {
      const f = filas.get(cuenta)
      if (!f) return false
      if (refreshAnterior !== undefined && f.refresh_token_cifrado !== refreshAnterior) return false
      if (accesoAnterior !== undefined && f.access_token_cifrado !== accesoAnterior) return false
      this.escrituras.push(['actualizar', cuenta, Object.keys(cambios)])
      Object.assign(f, cambios)
      return true
    },
    async borrarConexion(cuenta) { filas.delete(cuenta) },
    async crearAutorizacion(fila) { autorizaciones.set(fila.state_hash, { usado_en: null, ...fila }) },
    async consumirAutorizacion(hash, ahora) {
      const f = autorizaciones.get(hash)
      if (!f || f.usado_en || !(new Date(f.vence_en) > new Date(ahora))) return null
      f.usado_en = ahora
      return { ...f }
    },
    async hayCobroAbierto(cuenta) { return cobrosAbiertos.includes(cuenta) },
  }
}

// fetch de mentira: responde según "MÉTODO ruta" (sin host ni query) y anota todo.
function fetchFalso(rutas = {}) {
  const llamadas = []
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    const metodo = init.method || 'GET'
    const llamada = {
      url, metodo, ruta: u.pathname, query: u.searchParams,
      headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined,
      signal: init.signal,
    }
    llamadas.push(llamada)
    let r = rutas[`${metodo} ${u.pathname}`]
    if (typeof r === 'function') r = await r(llamada)
    if (!r) throw new Error(`llamada inesperada: ${metodo} ${u.pathname}`)
    const [status, data] = r
    return new Response(data === undefined ? '' : JSON.stringify(data), { status })
  }
  fetchImpl.llamadas = llamadas
  return fetchImpl
}

const caida = () => { throw new TypeError('fetch failed') }
const TOKENS_NUEVOS = {
  access_token: 'acceso-nuevo', refresh_token: 'renovar-nuevo', expires_in: 15552000, user_id: 999,
}
const deps = (repo, fetchImpl, extra = {}) => ({ repo, env: ENV, fetchImpl, ahora: AHORA, ...extra })

function sinTokens(valor) {
  const texto = JSON.stringify(valor)
  for (const prohibido of ['acceso-', 'renovar-', 'token_cifrado', ENV.MP_CAJA_CLIENT_SECRET, CLAVE]) {
    assert.ok(!texto.includes(prohibido), `la respuesta incluye ${prohibido}`)
  }
}

// ---------------------------------------------------------------------------
// mp()
// ---------------------------------------------------------------------------
test('mp: manda el token, el cuerpo, la idempotencia y un límite de tiempo', async () => {
  const f = fetchFalso({ 'POST /v1/orders': [201, { id: 'ORD1' }] })
  const r = await mp('acceso-x', 'POST', '/v1/orders', {
    body: { a: 1 }, idempotencia: 'idem-1', headers: { 'X-Extra': 'si' }, fetchImpl: f,
  })
  assert.deepEqual(r, { ok: true, status: 201, data: { id: 'ORD1' } })
  const [l] = f.llamadas
  assert.equal(l.url, 'https://api.mercadopago.com/v1/orders')
  assert.equal(l.headers.Authorization, 'Bearer acceso-x')
  assert.equal(l.headers['X-Idempotency-Key'], 'idem-1')
  assert.equal(l.headers['X-Extra'], 'si')
  assert.equal(l.headers['Content-Type'], 'application/json')
  assert.deepEqual(l.body, { a: 1 })
  assert.ok(l.signal instanceof AbortSignal)
})

test('mp: sin idempotencia ni token no manda esos encabezados', async () => {
  const f = fetchFalso({ 'GET /pos': [200, { results: [] }] })
  await mp(null, 'GET', '/pos', { fetchImpl: f })
  assert.equal('X-Idempotency-Key' in f.llamadas[0].headers, false)
  assert.equal('Authorization' in f.llamadas[0].headers, false)
  assert.equal(f.llamadas[0].body, undefined)
})

test('mp: el límite es de 8 segundos', async (t) => {
  const espia = t.mock.method(AbortSignal, 'timeout')
  await mp('x', 'GET', '/pos', { fetchImpl: fetchFalso({ 'GET /pos': [200, {}] }) })
  assert.deepEqual(espia.mock.calls[0].arguments, [8000])
})

test('mp: un error de red da status undefined y no devuelve el token', async () => {
  const r = await mp('acceso-secreto', 'GET', '/pos', {
    fetchImpl: async () => { throw new Error('falló con acceso-secreto') },
  })
  assert.equal(r.ok, false)
  assert.equal(r.status, undefined)
  assert.ok(!JSON.stringify(r).includes('acceso-secreto'))
})

test('mp: una respuesta sin JSON conserva el status', async () => {
  const r = await mp('x', 'GET', '/pos', { fetchImpl: async () => new Response('<html>', { status: 502 }) })
  assert.deepEqual(r, { ok: false, status: 502, data: null })
})

test('mp: no escribe nada en los registros', async (t) => {
  const espias = ['log', 'info', 'warn', 'error', 'debug'].map((m) => t.mock.method(console, m, () => {}))
  await mp('acceso-secreto', 'GET', '/pos', { fetchImpl: caida })
  assert.equal(espias.reduce((a, e) => a + e.mock.callCount(), 0), 0)
})

test('mp: una ruta que cambiaría de servidor no sale', async () => {
  const f = fetchFalso()
  const r = await mp('acceso-x', 'GET', '@otro.test/pos', { fetchImpl: f })
  assert.equal(r.ok, false)
  assert.equal(f.llamadas.length, 0)
})

// ---------------------------------------------------------------------------
// necesitaRenovar y tokenDeCuenta
// ---------------------------------------------------------------------------
test('necesitaRenovar: a 31 días no, a 30 sí, vencido o sin fecha sí', () => {
  assert.equal(necesitaRenovar(enDias(31), AHORA), false)
  assert.equal(necesitaRenovar(enDias(30), AHORA), true)
  assert.equal(necesitaRenovar(enDias(-1), AHORA), true)
  assert.equal(necesitaRenovar(null, AHORA), true)
  assert.equal(necesitaRenovar('cualquier cosa', AHORA), true)
})

test('tokenDeCuenta: sin fila es sin_conexion; marcada es reconectar', async () => {
  const f = fetchFalso()
  assert.deepEqual(await tokenDeCuenta('a', deps(repoMemoria(), f)), { error: 'sin_conexion' })
  const repo = repoMemoria({ conexiones: [conexionDe('a', { requiere_reconectar: true })] })
  assert.deepEqual(await tokenDeCuenta('a', deps(repo, f)), { error: 'reconectar' })
  assert.equal(f.llamadas.length, 0)
})

test('tokenDeCuenta: una cuenta fuera de a..j no consulta nada', async () => {
  const repo = { leerConexion: () => assert.fail('no tenía que leer') }
  assert.deepEqual(await tokenDeCuenta('k', deps(repo, fetchFalso())), { error: 'sin_conexion' })
})

test('tokenDeCuenta: lejos del vencimiento usa el guardado y no devuelve los cifrados', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 31, external_pos_id: 'CAJA1' })] })
  const f = fetchFalso()
  const r = await tokenDeCuenta('a', deps(repo, f))
  assert.equal(r.token, 'acceso-viejo')
  assert.equal(r.conexion.external_pos_id, 'CAJA1')
  assert.equal(r.conexion.mp_user_id, '999')
  assert.ok(!JSON.stringify(r.conexion).includes('token_cifrado'))
  assert.equal(f.llamadas.length, 0)
})

test('tokenDeCuenta: al renovar guarda los dos tokens nuevos, cifrados', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 30 })] })
  const f = fetchFalso({ 'POST /oauth/token': [200, TOKENS_NUEVOS] })
  const r = await tokenDeCuenta('a', deps(repo, f))
  assert.equal(r.token, 'acceso-nuevo')
  assert.equal(r.conexion.vence_en, enDias(180))
  const fila = repo.filas.get('a')
  assert.equal(descifrar(fila.access_token_cifrado, CLAVE), 'acceso-nuevo')
  assert.equal(descifrar(fila.refresh_token_cifrado, CLAVE), 'renovar-nuevo')
  assert.ok(!JSON.stringify(fila).includes('renovar-nuevo'))
  assert.equal(fila.vence_en, enDias(180))
  assert.equal(fila.requiere_reconectar, false)
  assert.deepEqual(f.llamadas[0].body, {
    client_id: ENV.MP_CAJA_CLIENT_ID,
    client_secret: ENV.MP_CAJA_CLIENT_SECRET,
    grant_type: 'refresh_token',
    refresh_token: 'renovar-viejo',
  })
  assert.equal('Authorization' in f.llamadas[0].headers, false)
})

for (const status of [400, 401]) {
  test(`tokenDeCuenta: un ${status} al renovar marca requiere_reconectar`, async () => {
    const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 10 })] })
    const f = fetchFalso({ 'POST /oauth/token': [status, { error: 'invalid_grant' }] })
    assert.deepEqual(await tokenDeCuenta('a', deps(repo, f)), { error: 'reconectar' })
    assert.equal(repo.filas.get('a').requiere_reconectar, true)
  })
}

const FALLAS_TRANSITORIAS = {
  'error de red': caida,
  'un 500': [500, {}],
  'un 429': [429, {}],
  'una respuesta sin refresh_token': [200, { access_token: 'acceso-nuevo', expires_in: 100 }],
}
for (const [nombre, respuesta] of Object.entries(FALLAS_TRANSITORIAS)) {
  test(`tokenDeCuenta: ${nombre} no marca nada y usa el token vigente`, async () => {
    const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 10 })] })
    const r = await tokenDeCuenta('a', deps(repo, fetchFalso({ 'POST /oauth/token': respuesta })))
    assert.equal(r.token, 'acceso-viejo')
    assert.deepEqual(repo.escrituras, [])
  })

  test(`tokenDeCuenta: ${nombre} con el token vencido es transitorio`, async () => {
    const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: -1 })] })
    const r = await tokenDeCuenta('a', deps(repo, fetchFalso({ 'POST /oauth/token': respuesta })))
    assert.deepEqual(r, { error: 'transitorio' })
    assert.deepEqual(repo.escrituras, [])
  })
}

test('tokenDeCuenta: si la base no responde es transitorio', async () => {
  const repo = { leerConexion: async () => { throw new Error('sin base') } }
  assert.deepEqual(await tokenDeCuenta('a', deps(repo, fetchFalso())), { error: 'transitorio' })
})

test('tokenDeCuenta: dos renovaciones a la vez no pisan la buena', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 10 })] })
  // Mientras esta renovación espera, otra guarda sus tokens.
  const ganadora = async () => {
    Object.assign(repo.filas.get('a'), {
      access_token_cifrado: cifrar('acceso-ganador', CLAVE),
      refresh_token_cifrado: cifrar('renovar-ganador', CLAVE),
      vence_en: enDias(180),
    })
  }
  for (const respuesta of [[200, TOKENS_NUEVOS], [400, { error: 'invalid_grant' }]]) {
    Object.assign(repo.filas.get('a'), conexionDe('a', { dias: 10 }))
    const f = fetchFalso({ 'POST /oauth/token': async () => { await ganadora(); return respuesta } })
    const r = await tokenDeCuenta('a', deps(repo, f))
    assert.equal(r.token, 'acceso-ganador')
    assert.equal(descifrar(repo.filas.get('a').refresh_token_cifrado, CLAVE), 'renovar-ganador')
    assert.equal(repo.filas.get('a').requiere_reconectar, false)
  }
})

test('tokenDeCuenta: si la otra renovación falló primero, la buena limpia la marca', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 10 })] })
  const f = fetchFalso({
    'POST /oauth/token': () => {
      repo.filas.get('a').requiere_reconectar = true
      return [200, TOKENS_NUEVOS]
    },
  })
  assert.equal((await tokenDeCuenta('a', deps(repo, f))).token, 'acceso-nuevo')
  assert.equal(repo.filas.get('a').requiere_reconectar, false)
})

test('tokenDeCuenta: reintenta una vez si no pudo guardar los tokens nuevos', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { dias: 10 })] })
  const guardar = repo.actualizarConexion.bind(repo)
  let intentos = 0
  repo.actualizarConexion = async (...args) => {
    if (++intentos === 1) throw new Error('sin base')
    return guardar(...args)
  }
  const f = fetchFalso({ 'POST /oauth/token': [200, TOKENS_NUEVOS] })
  assert.equal((await tokenDeCuenta('a', deps(repo, f))).token, 'acceso-nuevo')
  assert.equal(descifrar(repo.filas.get('a').refresh_token_cifrado, CLAVE), 'renovar-nuevo')
})

test('tokenDeCuenta: con otra clave de cifrado pide reconectar sin marcar nada', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const env = { ...ENV, MP_CAJA_CLAVE_CIFRADO: Buffer.alloc(32, 9).toString('base64') }
  assert.deepEqual(await tokenDeCuenta('a', deps(repo, fetchFalso(), { env })), { error: 'reconectar' })
  assert.deepEqual(repo.escrituras, [])
})

// ---------------------------------------------------------------------------
// Autorización
// ---------------------------------------------------------------------------
test('esCuenta: solo las letras de a hasta j', () => {
  assert.ok(esCuenta('a') && esCuenta('j'))
  for (const mala of ['k', 'A', 'aa', '', 'a\n', ' a', undefined, null, 1, ['a'], {}]) {
    assert.equal(esCuenta(mala), false, String(mala))
  }
})

test('conectar: una cuenta fuera de a..j se rechaza sin guardar nada', async () => {
  for (const cuenta of ['k', 'A', '', undefined, ['a']]) {
    const repo = repoMemoria()
    const r = await atenderConectar({ cuenta }, deps(repo, fetchFalso()))
    assert.equal(r.status, 400)
    assert.equal(repo.autorizaciones.size, 0)
  }
})

async function empezar(repo, cuenta = 'a') {
  const r = await atenderConectar({ cuenta }, deps(repo, fetchFalso()))
  assert.equal(r.status, 200)
  return new URL(r.cuerpo.url)
}

test('conectar: arma la dirección con state y PKCE, y guarda el state hasheado', async () => {
  const repo = repoMemoria()
  const url = await empezar(repo)
  assert.equal(url.origin + url.pathname, 'https://auth.mercadopago.com/authorization')
  const p = url.searchParams
  assert.equal(p.get('response_type'), 'code')
  assert.equal(p.get('client_id'), ENV.MP_CAJA_CLIENT_ID)
  assert.equal(p.get('redirect_uri'), 'https://proyecto.test/functions/v1/mp-callback')
  assert.equal(p.get('code_challenge_method'), 'S256')
  assert.ok(p.get('state'))
  const [fila] = repo.autorizaciones.values()
  assert.match(fila.state_hash, /^[0-9a-f]{64}$/)
  assert.notEqual(fila.state_hash, p.get('state'))
  assert.equal(fila.cuenta, 'a')
  assert.equal(fila.vence_en, new Date(AHORA.getTime() + 10 * 60 * 1000).toISOString())
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fila.verifier))
  assert.equal(p.get('code_challenge'), Buffer.from(digest).toString('base64url'))
  assert.ok(!url.href.includes(fila.verifier))
  assert.ok(!url.href.includes(ENV.MP_CAJA_CLIENT_SECRET))
})

test('callback: canjea el código y guarda los tokens cifrados; el state no se reusa', async () => {
  const repo = repoMemoria()
  const state = (await empezar(repo, 'b')).searchParams.get('state')
  const verifier = [...repo.autorizaciones.values()][0].verifier
  const f = fetchFalso({ 'POST /oauth/token': [200, TOKENS_NUEVOS] })

  assert.equal(await completarAutorizacion({ code: 'TG-1', state }, deps(repo, f)), true)
  assert.deepEqual(f.llamadas[0].body, {
    client_id: ENV.MP_CAJA_CLIENT_ID,
    client_secret: ENV.MP_CAJA_CLIENT_SECRET,
    grant_type: 'authorization_code',
    code: 'TG-1',
    redirect_uri: 'https://proyecto.test/functions/v1/mp-callback',
    code_verifier: verifier,
  })
  const fila = repo.filas.get('b')
  assert.equal(fila.mp_user_id, '999')
  assert.equal(descifrar(fila.access_token_cifrado, CLAVE), 'acceso-nuevo')
  assert.equal(descifrar(fila.refresh_token_cifrado, CLAVE), 'renovar-nuevo')
  assert.ok(!JSON.stringify(fila).includes('acceso-nuevo'))
  assert.equal(fila.vence_en, enDias(180))
  assert.equal(fila.requiere_reconectar, false)

  assert.equal(await completarAutorizacion({ code: 'TG-1', state }, deps(repo, f)), false)
  assert.equal(f.llamadas.length, 1)
})

test('callback: dos vueltas a la vez con el mismo state canjean una sola vez', async () => {
  const repo = repoMemoria()
  const state = (await empezar(repo)).searchParams.get('state')
  const f = fetchFalso({ 'POST /oauth/token': [200, TOKENS_NUEVOS] })
  const r = await Promise.all([1, 2].map(() => completarAutorizacion({ code: 'TG-1', state }, deps(repo, f))))
  assert.deepEqual(r.sort(), [false, true])
  assert.equal(f.llamadas.length, 1)
})

test('callback: state vencido, ajeno, alterado o sin código no canjea nada', async () => {
  const repo = repoMemoria()
  const state = (await empezar(repo)).searchParams.get('state')
  const f = fetchFalso()
  const tarde = { ahora: new Date(AHORA.getTime() + 10 * 60 * 1000) }
  assert.equal(await completarAutorizacion({ code: 'TG-1', state }, deps(repo, f, tarde)), false)
  const ajeno = nuevoState('otro-secreto')
  const sinGuardar = nuevoState(`mp-caja-state:${ENV.MP_CAJA_CLIENT_SECRET}`)
  for (const pedido of [
    { code: 'TG-1', state: ajeno },
    { code: 'TG-1', state: sinGuardar },
    { code: 'TG-1', state: `${state}x` },
    { code: 'TG-1', state: null },
    { code: null, state },
  ]) {
    assert.equal(await completarAutorizacion(pedido, deps(repo, f)), false)
  }
  assert.equal(f.llamadas.length, 0)
  assert.equal(repo.filas.size, 0)
})

test('callback: un rechazo de Mercado Pago deja el status y su código de error, y nada secreto', async (t) => {
  const registrado = []
  for (const nivel of ['log', 'info', 'warn', 'error', 'debug']) t.mock.method(console, nivel, (...a) => registrado.push(a))
  const SECRETOS = ['TG-secreto-1', 'APP_USR-token-secreto', 'renovar-secreto', 'texto-del-cuerpo', ENV.MP_CAJA_CLIENT_SECRET, ENV.MP_CAJA_CLIENT_ID, CLAVE]
  const cuerpo = (error) => ({ error, error_description: 'texto-del-cuerpo TG-secreto-1', message: 'APP_USR-token-secreto', refresh_token: 'renovar-secreto' })
  const casos = [
    { respuesta: [400, cuerpo('invalid_grant')], esperado: /400 invalid_grant$/ },
    { respuesta: [401, cuerpo('invalid_client.v2-x')], esperado: /401 invalid_client\.v2-x$/ },
    // un "código" que no tiene forma de código no se anota
    { respuesta: [400, cuerpo('invalid grant TG-secreto-1')], esperado: /400$/ },
    { respuesta: [400, cuerpo('x'.repeat(61))], esperado: /400$/ },
    { respuesta: [400, cuerpo({ detalle: 'texto-del-cuerpo' })], esperado: /400$/ },
    { respuesta: [200, { access_token: 'APP_USR-token-secreto', user_id: 999 }], esperado: /200$/ },
    { respuesta: caida, esperado: /sin respuesta$/ },
  ]
  for (const { respuesta, esperado } of casos) {
    const repo = repoMemoria()
    const state = (await empezar(repo)).searchParams.get('state')
    const verifier = [...repo.autorizaciones.values()][0].verifier
    registrado.length = 0
    assert.equal(await completarAutorizacion({ code: 'TG-secreto-1', state }, deps(repo, fetchFalso({ 'POST /oauth/token': respuesta }))), false)
    assert.equal(registrado.length, 1)
    const linea = registrado[0].map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')
    assert.match(linea, esperado)
    assert.match(linea, /autorización/)
    for (const secreto of SECRETOS.concat(state, verifier)) assert.ok(!linea.includes(secreto), `se anotó: ${secreto}`)
  }
  // si sale bien no se anota nada
  const repo = repoMemoria()
  const state = (await empezar(repo)).searchParams.get('state')
  registrado.length = 0
  assert.equal(await completarAutorizacion({ code: 'TG-1', state }, deps(repo, fetchFalso({ 'POST /oauth/token': [200, TOKENS_NUEVOS] }))), true)
  assert.deepEqual(registrado, [])
})

test('callback: si Mercado Pago rechaza o falta un token, no guarda', async () => {
  for (const respuesta of [
    [400, { error: 'invalid_grant' }],
    caida,
    [200, { access_token: 'acceso-nuevo', user_id: 999 }],
    [200, { refresh_token: 'renovar-nuevo', user_id: 999 }],
    [200, { access_token: 'acceso-nuevo', refresh_token: 'renovar-nuevo' }],
  ]) {
    const repo = repoMemoria()
    const state = (await empezar(repo)).searchParams.get('state')
    const f = fetchFalso({ 'POST /oauth/token': respuesta })
    assert.equal(await completarAutorizacion({ code: 'TG-1', state }, deps(repo, f)), false)
    assert.equal(repo.filas.size, 0)
  }
})

const CON_CAJA = { external_pos_id: 'CAJA1', pos_nombre: 'Mostrador', qr_imagen: 'https://qr.test/1.png', terminal_id: 'T1' }

async function reconectar(repo, userId) {
  const state = (await empezar(repo)).searchParams.get('state')
  const f = fetchFalso({ 'POST /oauth/token': [200, { ...TOKENS_NUEVOS, user_id: userId }] })
  return completarAutorizacion({ code: 'TG-1', state }, deps(repo, f))
}

test('reconectar la misma cuenta de Mercado Pago conserva caja y posnet', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { ...CON_CAJA, requiere_reconectar: true })] })
  assert.equal(await reconectar(repo, 999), true)
  assert.equal(repo.filas.get('a').external_pos_id, 'CAJA1')
  assert.equal(repo.filas.get('a').terminal_id, 'T1')
  assert.equal(repo.filas.get('a').requiere_reconectar, false)
})

test('conectar otra cuenta de Mercado Pago borra la caja y el posnet anteriores', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', CON_CAJA)] })
  assert.equal(await reconectar(repo, 1000), true)
  const fila = repo.filas.get('a')
  assert.equal(fila.mp_user_id, '1000')
  for (const campo of Object.keys(CON_CAJA)) assert.equal(fila[campo], null)
})

test('con un cobro abierto no se puede cambiar de cuenta de Mercado Pago', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')], cobrosAbiertos: ['a'] })
  assert.equal(await reconectar(repo, 1000), false)
  assert.equal(repo.filas.get('a').mp_user_id, '999')
  assert.equal(await reconectar(repo, 999), true)
})

test('destinoApp: sale de APP_URL y solo cambia el resultado', () => {
  assert.equal(destinoApp(ENV.APP_URL, true), 'https://app.test/caja/?mp=ok')
  assert.equal(destinoApp(ENV.APP_URL, false), 'https://app.test/caja/?mp=error')
  assert.equal(destinoApp('http://localhost:8080/?mp=viejo', true), 'http://localhost:8080/?mp=ok')
  for (const mala of ['', 'javascript:alert(1)', 'no es una dirección', undefined]) {
    assert.throws(() => destinoApp(mala, true), /APP_URL/)
  }
})

// ---------------------------------------------------------------------------
// mp-config
// ---------------------------------------------------------------------------
const config = (cuerpo, repo, f = fetchFalso()) => atenderConfig(cuerpo, deps(repo, f))

test('estado: informa las diez cuentas sin tokens y sin llamar a Mercado Pago', async () => {
  const repo = repoMemoria({
    conexiones: [conexionDe('a', CON_CAJA), conexionDe('b', { requiere_reconectar: true })],
  })
  const f = fetchFalso()
  const r = await config({ accion: 'estado' }, repo, f)
  assert.equal(r.status, 200)
  assert.deepEqual(Object.keys(r.cuerpo.cuentas), [...'abcdefghij'])
  assert.deepEqual(r.cuerpo.cuentas.a, {
    conectada: true, reconectar: false,
    pos: { nombre: 'Mostrador', qrImagen: 'https://qr.test/1.png' }, terminalId: 'T1',
  })
  assert.deepEqual(r.cuerpo.cuentas.b, { conectada: true, reconectar: true, pos: null, terminalId: null })
  assert.deepEqual(r.cuerpo.cuentas.c, { conectada: false, reconectar: false, pos: null, terminalId: null })
  sinTokens(r.cuerpo)
  assert.equal(f.llamadas.length, 0)
})

test('config: acción desconocida o cuenta fuera de a..j se rechazan', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  for (const cuerpo of [null, [], {}, { accion: 'otra', cuenta: 'a' }, { accion: 'constructor', cuenta: 'a' }]) {
    assert.equal((await config(cuerpo, repo)).status, 400)
  }
  for (const accion of ['listar_cajas', 'crear_caja', 'elegir_caja', 'listar_terminales', 'modo_terminal', 'desconectar']) {
    for (const cuenta of ['k', undefined, 'a,b']) {
      assert.equal((await config({ accion, cuenta }, repo)).status, 400, accion)
    }
  }
  assert.equal(repo.filas.size, 1)
})

test('config: sin conexión, reconectar y transitorio llegan con su código', async () => {
  const f = fetchFalso({ 'POST /oauth/token': [500, {}] })
  const casos = [
    [repoMemoria(), 409, 'sin_conexion'],
    [repoMemoria({ conexiones: [conexionDe('a', { requiere_reconectar: true })] }), 409, 'reconectar'],
    [repoMemoria({ conexiones: [conexionDe('a', { dias: -1 })] }), 503, 'transitorio'],
  ]
  for (const [repo, status, codigo] of casos) {
    const r = await config({ accion: 'listar_cajas', cuenta: 'a' }, repo, f)
    assert.equal(r.status, status)
    assert.equal(r.cuerpo.codigo, codigo)
    assert.ok(r.cuerpo.error)
  }
})

const CAJAS = [
  { id: 1, name: 'Mostrador', external_id: 'CAJA1', qr: { image: 'https://qr.test/1.png' } },
  { id: 2, name: 'Depósito', external_id: 'CAJA2', qr_response: { image: 'https://qr.test/2.png' } },
  { id: 3, name: 'Sin identificador' },
]

test('listar_cajas: devuelve las que tienen identificador y marca la elegida', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { external_pos_id: 'CAJA2' })] })
  const f = fetchFalso({ 'GET /pos': [200, { paging: { total: 3 }, results: CAJAS }] })
  const r = await config({ accion: 'listar_cajas', cuenta: 'a' }, repo, f)
  assert.deepEqual(r, {
    status: 200,
    cuerpo: {
      cajas: [
        { externalPosId: 'CAJA1', nombre: 'Mostrador', qrImagen: 'https://qr.test/1.png', elegida: false },
        { externalPosId: 'CAJA2', nombre: 'Depósito', qrImagen: 'https://qr.test/2.png', elegida: true },
      ],
    },
  })
  assert.equal(f.llamadas[0].headers.Authorization, 'Bearer acceso-viejo')
})

test('listar_cajas: recorre todas las páginas', async () => {
  const todas = Array.from({ length: 45 }, (_, i) => ({ name: `C${i}`, external_id: `CAJA${i}` }))
  const f = fetchFalso({
    'GET /pos': (l) => {
      const desde = Number(l.query.get('offset'))
      return [200, { paging: { total: 45 }, results: todas.slice(desde, desde + 30) }]
    },
  })
  const r = await config({ accion: 'listar_cajas', cuenta: 'a' }, repoMemoria({ conexiones: [conexionDe('a')] }), f)
  assert.equal(r.cuerpo.cajas.length, 45)
  assert.equal(f.llamadas.length, 2)
})

test('listar_cajas: una falla o una respuesta rara no se toma como lista vacía', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  for (const respuesta of [[500, {}], caida, [200, { otra: 'cosa' }]]) {
    const r = await config({ accion: 'listar_cajas', cuenta: 'a' }, repo, fetchFalso({ 'GET /pos': respuesta }))
    assert.equal(r.status, 502)
    assert.ok(r.cuerpo.error)
  }
})

test('elegir_caja: guarda solo una caja de la lista de esa cuenta', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const f = fetchFalso({ 'GET /pos': [200, { results: CAJAS }] })
  for (const external_pos_id of ['AJENA', undefined, '', ['CAJA1']]) {
    const r = await config({ accion: 'elegir_caja', cuenta: 'a', external_pos_id }, repo, f)
    assert.equal(r.status, 400)
  }
  assert.equal(repo.filas.get('a').external_pos_id, null)

  const r = await config({ accion: 'elegir_caja', cuenta: 'a', external_pos_id: 'CAJA1' }, repo, f)
  assert.deepEqual(r, { status: 200, cuerpo: { ok: true, pos: { nombre: 'Mostrador', qrImagen: 'https://qr.test/1.png' } } })
  assert.equal(repo.filas.get('a').external_pos_id, 'CAJA1')
  assert.equal(repo.filas.get('a').pos_nombre, 'Mostrador')
  assert.equal(repo.filas.get('a').qr_imagen, 'https://qr.test/1.png')
})

const DATOS_CAJA = {
  nombre: 'Veterinaria: Mostrador Nº1', calle: 'San Martín', numero: '123',
  ciudad: 'Córdoba', provincia: 'Córdoba', latitud: -31.42, longitud: '-64.19',
}
const SUCURSAL = [201, { id: 555, external_id: 'x' }]
const CAJA_CREADA = (l) => [201, {
  id: 77, name: l.body.name, external_id: l.body.external_id, qr_response: { image: 'https://qr.test/n.png' },
}]

test('crear_caja: crea la sucursal y la caja, y la guarda', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('c')] })
  const f = fetchFalso({ 'POST /users/999/stores': SUCURSAL, 'POST /v2/pos': CAJA_CREADA })
  const r = await config({ accion: 'crear_caja', cuenta: 'c', crear: DATOS_CAJA }, repo, f)
  assert.equal(r.status, 200)
  const [sucursal, caja] = f.llamadas
  assert.equal(sucursal.body.name, DATOS_CAJA.nombre)
  assert.match(sucursal.body.external_id, /^[A-Za-z0-9]{1,60}$/)
  assert.deepEqual(sucursal.body.location, {
    street_name: 'San Martín', street_number: '123', city_name: 'Córdoba',
    state_name: 'Córdoba', latitude: -31.42, longitude: -64.19,
  })
  assert.equal(caja.body.store_id, '555')
  assert.equal(caja.body.name, 'Veterinaria Mostrador N 1')
  assert.match(caja.body.external_id, /^[A-Za-z0-9]{1,40}$/)
  assert.deepEqual(caja.body.config, { qr: { operating_mode: 'pdv' } })
  assert.ok(caja.headers['X-Idempotency-Key'])
  assert.equal(repo.filas.get('c').external_pos_id, caja.body.external_id)
  assert.equal(repo.filas.get('c').qr_imagen, 'https://qr.test/n.png')
  assert.deepEqual(r.cuerpo, { ok: true, pos: { nombre: caja.body.name, qrImagen: 'https://qr.test/n.png' } })
})

test('crear_caja: con datos incompletos o fuera de rango no llama a Mercado Pago', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const f = fetchFalso()
  const malos = [
    undefined, {},
    ...Object.keys(DATOS_CAJA).map((k) => ({ ...DATOS_CAJA, [k]: '  ' })),
    { ...DATOS_CAJA, nombre: '***' },
    { ...DATOS_CAJA, latitud: 91 },
    { ...DATOS_CAJA, longitud: -181 },
    { ...DATOS_CAJA, latitud: 'norte' },
    { ...DATOS_CAJA, latitud: null },
    { ...DATOS_CAJA, longitud: true },
  ]
  for (const crear of malos) {
    const r = await config({ accion: 'crear_caja', cuenta: 'a', crear }, repo, f)
    assert.equal(r.status, 400, JSON.stringify(crear))
  }
  assert.equal(f.llamadas.length, 0)
})

test('crear_caja: si falla la sucursal o la caja, no guarda nada', async () => {
  const casos = [
    { 'POST /users/999/stores': [400, { message: 'location.state_name was invalid' }] },
    { 'POST /users/999/stores': SUCURSAL, 'POST /v2/pos': [500, {}] },
    { 'POST /users/999/stores': SUCURSAL, 'POST /v2/pos': [201, { id: 1 }] },
  ]
  for (const rutas of casos) {
    const repo = repoMemoria({ conexiones: [conexionDe('a')] })
    const r = await config({ accion: 'crear_caja', cuenta: 'a', crear: DATOS_CAJA }, repo, fetchFalso(rutas))
    assert.equal(r.status, 502)
    assert.equal(repo.filas.get('a').external_pos_id, null)
  }
})

const TERMINALES = [200, { data: { terminals: [{ id: 'T1', operating_mode: 'PDV' }, { id: 'T2', operating_mode: 'STANDALONE' }] } }]
const cambiaModo = (l) => [200, { terminals: l.body.terminals }]
const rutasTerminal = (patch = cambiaModo) => ({ 'GET /terminals/v1/list': TERMINALES, 'PATCH /terminals/v1/setup': patch })

test('listar_terminales: devuelve id, modo y cuál está elegida, sin cambiar nada', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { terminal_id: 'T1' })] })
  const f = fetchFalso({ 'GET /terminals/v1/list': TERMINALES })
  const r = await config({ accion: 'listar_terminales', cuenta: 'a' }, repo, f)
  assert.deepEqual(r.cuerpo, {
    terminales: [{ id: 'T1', modo: 'PDV', elegida: true }, { id: 'T2', modo: 'STANDALONE', elegida: false }],
  })
  assert.ok(f.llamadas.every((l) => l.metodo === 'GET'))
})

test('el modo del posnet solo se cambia con modo_terminal', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a', { terminal_id: 'T1' })] })
  const f = fetchFalso({ ...rutasTerminal(), 'GET /pos': [200, { results: CAJAS }] })
  for (const accion of ['estado', 'listar_cajas', 'elegir_caja', 'listar_terminales', 'desconectar']) {
    await config({ accion, cuenta: 'a', external_pos_id: 'CAJA1', terminal_id: 'T1', modo: 'PDV' }, repo, f)
  }
  assert.equal(f.llamadas.filter((l) => l.metodo !== 'GET').length, 0)
})

test('modo_terminal: otro modo o un posnet que no es de la cuenta no cambian nada', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const f = fetchFalso(rutasTerminal())
  for (const [terminal_id, modo] of [
    ['T1', 'SELF_SERVICE'], ['T1', 'pdv'], ['T1', undefined], ['AJENA', 'PDV'], [undefined, 'PDV'],
  ]) {
    const r = await config({ accion: 'modo_terminal', cuenta: 'a', terminal_id, modo }, repo, f)
    assert.equal(r.status, 400)
  }
  assert.equal(f.llamadas.filter((l) => l.metodo === 'PATCH').length, 0)
  assert.equal(repo.filas.get('a').terminal_id, null)
})

test('modo_terminal: guarda el posnet al pasar a PDV y lo borra con STANDALONE', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const f = fetchFalso(rutasTerminal())
  const pdv = await config({ accion: 'modo_terminal', cuenta: 'a', terminal_id: 'T2', modo: 'PDV' }, repo, f)
  assert.deepEqual(pdv, { status: 200, cuerpo: { ok: true, terminalId: 'T2' } })
  assert.deepEqual(f.llamadas.at(-1).body, { terminals: [{ id: 'T2', operating_mode: 'PDV' }] })
  assert.equal(repo.filas.get('a').terminal_id, 'T2')

  // Volver otro posnet a STANDALONE no olvida el que está elegido.
  const otro = await config({ accion: 'modo_terminal', cuenta: 'a', terminal_id: 'T1', modo: 'STANDALONE' }, repo, f)
  assert.deepEqual(otro.cuerpo, { ok: true, terminalId: 'T2' })

  const solo = await config({ accion: 'modo_terminal', cuenta: 'a', terminal_id: 'T2', modo: 'STANDALONE' }, repo, f)
  assert.deepEqual(solo.cuerpo, { ok: true, terminalId: null })
  assert.equal(repo.filas.get('a').terminal_id, null)
})

test('modo_terminal: si Mercado Pago no confirma el modo, no guarda', async () => {
  const casos = [
    [[500, {}], 502],
    [[412, {}], 409],
    [[403, {}], 409],
    [caida, 502],
    [[200, {}], 502],
    [[200, { terminals: [{ id: 'T1', operating_mode: 'STANDALONE' }] }], 502],
  ]
  for (const [patch, status] of casos) {
    const repo = repoMemoria({ conexiones: [conexionDe('a')] })
    const r = await config(
      { accion: 'modo_terminal', cuenta: 'a', terminal_id: 'T1', modo: 'PDV' }, repo, fetchFalso(rutasTerminal(patch)),
    )
    assert.equal(r.status, status)
    assert.equal(repo.filas.get('a').terminal_id, null)
  }
})

test('desconectar: con un cobro abierto responde 409 y no borra', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a'), conexionDe('b')], cobrosAbiertos: ['a'] })
  const abierto = await config({ accion: 'desconectar', cuenta: 'a' }, repo)
  assert.equal(abierto.status, 409)
  assert.ok(repo.filas.has('a'))
  assert.deepEqual(await config({ accion: 'desconectar', cuenta: 'b' }, repo), { status: 200, cuerpo: { ok: true } })
  assert.equal(repo.filas.has('b'), false)
})

// ---------------------------------------------------------------------------
// Permiso revocado
// ---------------------------------------------------------------------------
const RECHAZO = [401, { message: 'invalid access token' }]
const PEDIDOS_CON_401 = {
  'listar_cajas': [{ accion: 'listar_cajas' }, { 'GET /pos': RECHAZO }],
  'elegir_caja': [{ accion: 'elegir_caja', external_pos_id: 'CAJA1' }, { 'GET /pos': RECHAZO }],
  'crear_caja (sucursal)': [{ accion: 'crear_caja', crear: DATOS_CAJA }, { 'POST /users/999/stores': RECHAZO }],
  'crear_caja (caja)': [
    { accion: 'crear_caja', crear: DATOS_CAJA },
    { 'POST /users/999/stores': SUCURSAL, 'POST /v2/pos': RECHAZO },
  ],
  'listar_terminales': [{ accion: 'listar_terminales' }, { 'GET /terminals/v1/list': RECHAZO }],
  'modo_terminal (lista)': [
    { accion: 'modo_terminal', terminal_id: 'T1', modo: 'PDV' }, { 'GET /terminals/v1/list': RECHAZO },
  ],
  'modo_terminal (cambio)': [{ accion: 'modo_terminal', terminal_id: 'T1', modo: 'PDV' }, rutasTerminal(RECHAZO)],
}

for (const [nombre, [cuerpo, rutas]] of Object.entries(PEDIDOS_CON_401)) {
  test(`permiso revocado en ${nombre}: se confirma, se marca y estado pide reconectar`, async () => {
    const repo = repoMemoria({ conexiones: [conexionDe('a')] })
    const f = fetchFalso({ ...rutas, 'GET /users/me': RECHAZO })
    const r = await config({ ...cuerpo, cuenta: 'a' }, repo, f)
    assert.equal(r.status, 409)
    assert.equal(r.cuerpo.codigo, 'reconectar')
    assert.equal(repo.filas.get('a').requiere_reconectar, true)
    assert.equal(f.llamadas.at(-1).ruta, '/users/me')
    assert.equal(f.llamadas.at(-1).headers.Authorization, 'Bearer acceso-viejo')
    assert.equal((await config({ accion: 'estado' }, repo)).cuerpo.cuentas.a.reconectar, true)
  })

  test(`401 solo en ${nombre}: si /users/me responde bien no se marca`, async () => {
    const repo = repoMemoria({ conexiones: [conexionDe('a')] })
    const f = fetchFalso({ ...rutas, 'GET /users/me': [200, { id: 999 }] })
    const r = await config({ ...cuerpo, cuenta: 'a' }, repo, f)
    assert.equal(r.status, 502)
    assert.equal(r.cuerpo.codigo, undefined)
    assert.equal(repo.filas.get('a').requiere_reconectar, false)
    assert.equal(f.llamadas.filter((l) => l.ruta === '/users/me').length, 1)
  })
}

test('permiso revocado: si la confirmación falla por algo transitorio no marca nada', async () => {
  for (const confirmacion of [caida, [500, {}], [429, {}], [403, {}]]) {
    const repo = repoMemoria({ conexiones: [conexionDe('a')] })
    const f = fetchFalso({ 'GET /pos': RECHAZO, 'GET /users/me': confirmacion })
    const r = await config({ accion: 'listar_cajas', cuenta: 'a' }, repo, f)
    assert.equal(r.status, 502)
    assert.deepEqual(repo.escrituras, [])
  }
})

test('permiso revocado: otras fallas no disparan la confirmación', async () => {
  for (const respuesta of [caida, [403, {}], [500, {}]]) {
    const f = fetchFalso({ 'GET /pos': respuesta })
    await config({ accion: 'listar_cajas', cuenta: 'a' }, repoMemoria({ conexiones: [conexionDe('a')] }), f)
    assert.deepEqual(f.llamadas.map((l) => l.ruta), ['/pos'])
  }
})

const reconexion = () => ({
  access_token_cifrado: cifrar('acceso-reconectado', CLAVE),
  refresh_token_cifrado: cifrar('renovar-reconectado', CLAVE),
})

test('confirmarRevocacion: true solo si marcó la cuenta', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const f = fetchFalso({ 'GET /users/me': RECHAZO })
  assert.equal(await conexion.confirmarRevocacion('a', 'acceso-viejo', deps(repo, f)), true)
  assert.equal(repo.filas.get('a').requiere_reconectar, true)
})

test('confirmarRevocacion: no pisa una reconexión hecha mientras se confirmaba', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const f = fetchFalso({
    'GET /users/me': () => {
      Object.assign(repo.filas.get('a'), reconexion())
      return RECHAZO
    },
  })
  assert.equal(await conexion.confirmarRevocacion('a', 'acceso-viejo', deps(repo, f)), false)
  assert.equal(repo.filas.get('a').requiere_reconectar, false)
})

test('confirmarRevocacion: la marca queda condicionada al token que se leyó', async () => {
  const repo = repoMemoria({ conexiones: [conexionDe('a')] })
  const leer = repo.leerConexion.bind(repo)
  // La reconexión entra justo entre la lectura y la escritura.
  repo.leerConexion = async (cuenta) => {
    const fila = await leer(cuenta)
    Object.assign(repo.filas.get(cuenta), reconexion())
    return fila
  }
  const f = fetchFalso({ 'GET /users/me': RECHAZO })
  assert.equal(await conexion.confirmarRevocacion('a', 'acceso-viejo', deps(repo, f)), false)
  assert.equal(repo.filas.get('a').requiere_reconectar, false)
})

test('confirmarRevocacion: nunca lanza y no marca ante cuenta inválida, sin fila o sin base', async () => {
  const f = fetchFalso({ 'GET /users/me': RECHAZO })
  assert.equal(await conexion.confirmarRevocacion('k', 'acceso-viejo', deps(repoMemoria(), f)), false)
  assert.equal(f.llamadas.length, 0)
  assert.equal(await conexion.confirmarRevocacion('a', 'acceso-viejo', deps(repoMemoria(), f)), false)
  const rota = { leerConexion: async () => { throw new Error('sin base') } }
  assert.equal(await conexion.confirmarRevocacion('a', 'acceso-viejo', deps(rota, f)), false)
})

test('estado: un permiso vencido o sin fecha pide reconectar', async () => {
  const repo = repoMemoria({
    conexiones: [
      conexionDe('a', { dias: -1 }), conexionDe('b', { vence_en: null }),
      conexionDe('c', { vence_en: AHORA.toISOString() }), conexionDe('d', { dias: 1 }),
    ],
  })
  const { cuentas } = (await config({ accion: 'estado' }, repo)).cuerpo
  assert.deepEqual([...'abcde'].map((c) => cuentas[c].reconectar), [true, true, true, false, false])
  assert.deepEqual(repo.escrituras, [])
})

// ---------------------------------------------------------------------------
// Sesión, CORS, secretos y vuelta de la autorización
// ---------------------------------------------------------------------------
const AUTH = {
  'GET /auth/v1/user': (l) => (l.headers.Authorization === 'Bearer sesion-buena'
    ? [200, { id: 'u1', role: 'authenticated' }]
    : [403, { msg: 'invalid claim: missing sub claim' }]),
}
const pedido = (token, { metodo = 'POST', cuerpo = { accion: 'estado' } } = {}) =>
  new Request('https://proyecto.test/functions/v1/mp-config', {
    method: metodo,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: metodo === 'POST' ? (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)) : undefined,
  })
const servidor = ({ env = ENV, fetchImpl = fetchFalso(AUTH), repo = repoMemoria() } = {}) => ({
  leer: (nombre) => env[nombre], fetchImpl, crearRepo: () => repo,
})
const nuncaAtiende = () => assert.fail('no tenía que atender')

test('sesión: sin token, con la clave pública o con una sesión inválida da 401', async () => {
  for (const token of [null, ENV.SUPABASE_ANON_KEY, 'sb_publishable_cualquiera', 'sesion-falsa']) {
    const r = await servirConSesion(pedido(token), servidor(), nuncaAtiende)
    assert.equal(r.status, 401, String(token))
    assert.equal(r.headers.get('Access-Control-Allow-Origin'), '*')
  }
})

test('sesión: valida contra Supabase Auth con el token recibido', async () => {
  const f = fetchFalso(AUTH)
  const r = await usuarioDeSesion(pedido('sesion-buena'), ENV, f)
  assert.equal(r.usuario.id, 'u1')
  assert.equal(f.llamadas[0].url, 'https://proyecto.test/auth/v1/user')
  assert.equal(f.llamadas[0].headers.apikey, ENV.SUPABASE_ANON_KEY)
})

test('sesión: un usuario anónimo o una respuesta sin id no pasan', async () => {
  for (const usuario of [{ id: 'u2', is_anonymous: true }, {}]) {
    const r = await usuarioDeSesion(pedido('x'), ENV, fetchFalso({ 'GET /auth/v1/user': [200, usuario] }))
    assert.equal(r.status, 401)
  }
})

test('sesión: si Supabase Auth no responde da 503 y no atiende', async () => {
  for (const respuesta of [caida, [500, {}]]) {
    const r = await servirConSesion(
      pedido('sesion-buena'), servidor({ fetchImpl: fetchFalso({ 'GET /auth/v1/user': respuesta }) }), nuncaAtiende,
    )
    assert.equal(r.status, 503)
  }
})

test('CORS: OPTIONS responde sin sesión; otros métodos se rechazan', async () => {
  const r = await servirConSesion(pedido(null, { metodo: 'OPTIONS' }), servidor(), nuncaAtiende)
  assert.equal(r.status, 204)
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), '*')
  assert.match(r.headers.get('Access-Control-Allow-Headers'), /authorization/)
  assert.match(r.headers.get('Access-Control-Allow-Headers'), /apikey/)
  assert.match(r.headers.get('Access-Control-Allow-Methods'), /POST/)
  const get = await servirConSesion(pedido('sesion-buena', { metodo: 'GET' }), servidor(), nuncaAtiende)
  assert.equal(get.status, 405)
})

test('con sesión atiende; un cuerpo inválido da 400 y un error interno no se filtra', async (t) => {
  const registro = t.mock.method(console, 'error', () => {})
  const r = await servirConSesion(pedido('sesion-buena'), servidor(), atenderConfig)
  assert.equal(r.status, 200)
  assert.equal(Object.keys((await r.json()).cuentas).length, 10)

  const mal = await servirConSesion(pedido('sesion-buena', { cuerpo: '{mal' }), servidor(), nuncaAtiende)
  assert.equal(mal.status, 400)

  const rota = await servirConSesion(pedido('sesion-buena'), servidor(), () => { throw new Error('detalle interno') })
  assert.equal(rota.status, 500)
  assert.ok(!(await rota.text()).includes('detalle interno'))
  assert.equal(registro.mock.callCount(), 1)
})

test('secretos: si falta uno o la clave está mal, falla cerrado sin mostrar valores', async () => {
  const nombres = Object.keys(ENV)
  const entornos = [
    ...nombres.map((n) => [n, { ...ENV, [n]: undefined }]),
    ['MP_CAJA_CLAVE_CIFRADO', { ...ENV, MP_CAJA_CLAVE_CIFRADO: 'corta' }],
    ['APP_URL', { ...ENV, APP_URL: 'no-es-una-url' }],
  ]
  for (const [nombre, env] of entornos) {
    const f = fetchFalso(AUTH)
    const r = await servirConSesion(pedido('sesion-buena'), servidor({ env, fetchImpl: f }), nuncaAtiende)
    assert.equal(r.status, 500, nombre)
    const texto = await r.text()
    assert.ok(texto.includes(nombre), `${nombre}: ${texto}`)
    for (const valor of Object.values(env).filter(Boolean)) assert.ok(!texto.includes(valor), nombre)
    assert.equal(f.llamadas.length, 0)
  }
})

const vuelta = (query, metodo = 'GET') =>
  new Request(`https://proyecto.test/functions/v1/mp-callback${query}`, { method: metodo })

test('callback HTTP: redirige a APP_URL y el destino no depende del pedido', async () => {
  const repo = repoMemoria()
  const state = (await empezar(repo)).searchParams.get('state')
  const f = fetchFalso({ 'POST /oauth/token': [200, TOKENS_NUEVOS] })
  const extra = '&redirect_uri=https://malo.test&app_url=https://malo.test&next=//malo.test&mp=ok'
  const sirve = servidor({ repo, fetchImpl: f })
  sirve.ahora = () => AHORA

  const ok = await servirCallback(vuelta(`?code=TG-1&state=${encodeURIComponent(state)}${extra}`), sirve)
  assert.equal(ok.status, 302)
  assert.equal(ok.headers.get('Location'), 'https://app.test/caja/?mp=ok')
  assert.equal(f.llamadas[0].body.redirect_uri, 'https://proyecto.test/functions/v1/mp-callback')

  for (const query of [`?code=TG-1&state=${encodeURIComponent(state)}${extra}`, `?error=access_denied${extra}`, '']) {
    const r = await servirCallback(vuelta(query), sirve)
    assert.equal(r.status, 302)
    assert.equal(r.headers.get('Location'), 'https://app.test/caja/?mp=error')
  }
})

test('callback HTTP: una falla interna vuelve con mp=error; solo acepta GET', async (t) => {
  t.mock.method(console, 'error', () => {})
  const repo = repoMemoria()
  const state = (await empezar(repo)).searchParams.get('state')
  repo.consumirAutorizacion = async () => { throw new Error('sin base') }
  const sirve = { ...servidor({ repo }), ahora: () => AHORA }
  const r = await servirCallback(vuelta(`?code=TG-1&state=${encodeURIComponent(state)}`), sirve)
  assert.equal(r.headers.get('Location'), 'https://app.test/caja/?mp=error')
  assert.equal((await servirCallback(vuelta('', 'HEAD'), sirve)).status, 405)
  assert.equal((await servirCallback(vuelta('', 'OPTIONS'), sirve)).status, 204)
})

test('callback HTTP: sin los secretos no redirige y avisa cuál falta', async () => {
  for (const nombre of ['APP_URL', 'MP_CAJA_CLIENT_SECRET', 'MP_CAJA_CLAVE_CIFRADO', 'SUPABASE_SERVICE_ROLE_KEY']) {
    const r = await servirCallback(vuelta('?code=1&state=2'), servidor({ env: { ...ENV, [nombre]: '' } }))
    assert.equal(r.status, 500)
    assert.equal(r.headers.get('Location'), null)
    assert.ok((await r.text()).includes(nombre))
  }
})

// ---------------------------------------------------------------------------
// Repositorio real: comprueba las condiciones que arma sobre supabase-js
// ---------------------------------------------------------------------------
function clienteFalso(respuesta = { data: [], error: null }) {
  const pasos = []
  const consulta = new Proxy({}, {
    get(_, nombre) {
      if (nombre === 'then') return (ok, mal) => Promise.resolve(respuesta).then(ok, mal)
      return (...args) => { pasos.push([nombre, ...args]); return consulta }
    },
  })
  return { pasos, from: (tabla) => { pasos.push(['from', tabla]); return consulta } }
}

test('repo: el state se consume con un solo update condicionado que devuelve la fila', async () => {
  const db = clienteFalso({ data: { cuenta: 'a', verifier: 'v' }, error: null })
  const r = await crearRepo(db).consumirAutorizacion('hash', '2026-11-28T12:00:00.000Z')
  assert.deepEqual(r, { cuenta: 'a', verifier: 'v' })
  assert.deepEqual(db.pasos, [
    ['from', 'mp_autorizaciones'],
    ['update', { usado_en: '2026-11-28T12:00:00.000Z' }],
    ['eq', 'state_hash', 'hash'],
    ['is', 'usado_en', null],
    ['gt', 'vence_en', '2026-11-28T12:00:00.000Z'],
    ['select', 'cuenta, verifier'],
    ['maybeSingle'],
  ])
})

test('repo: la renovación actualiza solo si el refresh token sigue siendo el anterior', async () => {
  const db = clienteFalso({ data: [], error: null })
  assert.equal(await crearRepo(db).actualizarConexion('a', { x: 1 }, { refreshAnterior: 'viejo' }), false)
  assert.deepEqual(db.pasos, [
    ['from', 'mp_conexiones'], ['update', { x: 1 }], ['eq', 'cuenta', 'a'],
    ['eq', 'refresh_token_cifrado', 'viejo'], ['select', 'cuenta'],
  ])
  const sinCondicion = clienteFalso({ data: [{ cuenta: 'a' }], error: null })
  assert.equal(await crearRepo(sinCondicion).actualizarConexion('a', { x: 1 }), true)
  assert.ok(!sinCondicion.pasos.some((p) => p[1] === 'refresh_token_cifrado'))
})

test('repo: la marca de revocado se condiciona al token de acceso', async () => {
  const db = clienteFalso({ data: [], error: null })
  await crearRepo(db).actualizarConexion('a', { x: 1 }, { accesoAnterior: 'cifrado' })
  assert.deepEqual(db.pasos, [
    ['from', 'mp_conexiones'], ['update', { x: 1 }], ['eq', 'cuenta', 'a'],
    ['eq', 'access_token_cifrado', 'cifrado'], ['select', 'cuenta'],
  ])
})

test('repo: el estado no pide los tokens y el cobro abierto mira los tres estados', async () => {
  const db = clienteFalso()
  await crearRepo(db).listarConexiones()
  assert.ok(!JSON.stringify(db.pasos).includes('token'))
  assert.match(db.pasos.find((p) => p[0] === 'select')[1], /vence_en/)
  const otra = clienteFalso({ data: [{ id: '1' }], error: null })
  assert.equal(await crearRepo(otra).hayCobroAbierto('a'), true)
  assert.deepEqual(otra.pasos.find((p) => p[0] === 'in'), ['in', 'estado', ['creando', 'pendiente', 'cancelando']])
})

test('repo: un error de la base se convierte en excepción sin los datos', async () => {
  const db = clienteFalso({ data: null, error: { code: '42501', message: 'detalle con acceso-viejo' } })
  const repo = crearRepo(db)
  for (const llamada of [
    () => repo.leerConexion('a'), () => repo.listarConexiones(), () => repo.guardarConexion({}),
    () => repo.actualizarConexion('a', {}), () => repo.borrarConexion('a'), () => repo.crearAutorizacion({}),
    () => repo.consumirAutorizacion('h', 'x'), () => repo.hayCobroAbierto('a'),
  ]) {
    await assert.rejects(llamada, (e) => e.message.includes('42501') && !e.message.includes('acceso-viejo'))
  }
})
