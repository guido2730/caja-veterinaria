// Entrada de los pedidos a las funciones: CORS, secretos y sesión. Usa solo
// Request y Response estándar, así lo importan Deno y Node.
//
// `servidor` es lo que arma cada index.ts:
//   leer(nombre)    — una variable de entorno
//   fetchImpl       — fetch
//   crearRepo(env)  — ver repo.js
//   ahora()         — opcional, para los tests

import { atenderConectar, completarAutorizacion, destinoApp } from './conexion.js'
import { cifrar } from './seguridad.js'

const CORS = Object.freeze({
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
})

const SECRETOS = [
  'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY',
  'MP_CAJA_CLIENT_ID', 'MP_CAJA_CLIENT_SECRET', 'MP_CAJA_CLAVE_CIFRADO', 'APP_URL',
]
const SECRETOS_CON_SESION = [...SECRETOS, 'SUPABASE_ANON_KEY']

export function json(cuerpo, status = 200) {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

const preflight = () => new Response(null, { status: 204, headers: CORS })

const esValido = (comprobar) => {
  try {
    comprobar()
    return true
  } catch {
    return false
  }
}

// -> { env } | { error }. El error nombra los secretos, nunca sus valores.
function leerSecretos(leer, nombres) {
  const env = Object.fromEntries(nombres.map((n) => [n, leer(n)]))
  const faltan = nombres.filter((n) => !env[n])
  if (faltan.length) return { error: `Falta configurar el servidor: ${faltan.join(', ')}.` }

  const mal = []
  if (!esValido(() => cifrar('prueba', env.MP_CAJA_CLAVE_CIFRADO))) mal.push('MP_CAJA_CLAVE_CIFRADO')
  if (!esValido(() => destinoApp(env.APP_URL, true))) mal.push('APP_URL')
  if (mal.length) return { error: `Está mal configurado el servidor: ${mal.join(', ')}.` }
  return { env }
}

// El token tiene que ser el de un usuario que inició sesión: la clave pública
// también viaja como token, así que se le pregunta a Supabase Auth.
// -> { usuario } | { error, status }
export async function usuarioDeSesion(req, env, fetchImpl = fetch) {
  const sinSesion = { status: 401, error: 'Iniciá sesión para continuar.' }
  const noSePudo = { status: 503, error: 'No se pudo comprobar la sesión. Probá de nuevo.' }

  const [, token] = /^Bearer\s+(\S+)$/i.exec(req.headers.get('Authorization') ?? '') ?? []
  if (!token || token === env.SUPABASE_ANON_KEY || token.startsWith('sb_')) return sinSesion

  try {
    const res = await fetchImpl(`${env.SUPABASE_URL.replace(/\/+$/, '')}/auth/v1/user`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    })
    if (res.status >= 500 || res.status === 429) return noSePudo
    if (!res.ok) return sinSesion
    const usuario = await res.json()
    return usuario?.id && usuario.is_anonymous !== true ? { usuario } : sinSesion
  } catch {
    return noSePudo
  }
}

// Solo el mensaje: nunca el pedido, la respuesta ni los secretos.
const anotar = (e) => console.error('mp-caja:', e?.message)

// Funciones que usa la pantalla: POST con JSON y sesión.
// atender(cuerpo, deps) -> { status, cuerpo }
export async function servirConSesion(req, servidor, atender) {
  if (req.method === 'OPTIONS') return preflight()
  if (req.method !== 'POST') return json({ error: 'Método no permitido.' }, 405)
  try {
    const { env, error } = leerSecretos(servidor.leer, SECRETOS_CON_SESION)
    if (error) return json({ error }, 500)

    const sesion = await usuarioDeSesion(req, env, servidor.fetchImpl)
    if (sesion.error) return json({ error: sesion.error }, sesion.status)

    let cuerpo
    try {
      cuerpo = await req.json()
    } catch {
      return json({ error: 'El pedido no se entiende.' }, 400)
    }

    const r = await atender(cuerpo, {
      env,
      repo: servidor.crearRepo(env),
      fetchImpl: servidor.fetchImpl,
      ahora: servidor.ahora?.() ?? new Date(),
      usuario: sesion.usuario,
    })
    return json(r.cuerpo, r.status)
  } catch (e) {
    anotar(e)
    return json({ error: 'Algo falló en el servidor. Probá de nuevo.' }, 500)
  }
}

export const servirConectar = (req, servidor) => servirConSesion(req, servidor, atenderConectar)

// Vuelta de la autorización: la abre el navegador, sin sesión. Siempre termina
// en la app (APP_URL), con ?mp=ok o ?mp=error.
export async function servirCallback(req, servidor) {
  if (req.method === 'OPTIONS') return preflight()
  if (req.method !== 'GET') return json({ error: 'Método no permitido.' }, 405)

  const { env, error } = leerSecretos(servidor.leer, SECRETOS)
  if (error) return json({ error }, 500)

  let ok = false
  try {
    const parametros = new URL(req.url).searchParams
    ok = await completarAutorizacion(
      { code: parametros.get('code'), state: parametros.get('state') },
      {
        env,
        repo: servidor.crearRepo(env),
        fetchImpl: servidor.fetchImpl,
        ahora: servidor.ahora?.() ?? new Date(),
      },
    )
  } catch (e) {
    anotar(e)
  }
  return new Response(null, {
    status: 302,
    headers: { Location: destinoApp(env.APP_URL, ok), 'Cache-Control': 'no-store' },
  })
}
