// Repositorio de la libreta y del aviso (repo.js) y variables opcionales del facturador (http.js).
// Correr con: node --test test/pagadores-repo.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { crearRepo } from '../supabase/functions/_shared/repo.js'
import { servirConSesion } from '../supabase/functions/_shared/http.js'

// Un constructor de consultas de mentira: anota cada paso y se resuelve con lo que se le pida.
function dbFalsa(respuestas = {}) {
  const llamadas = []
  const from = (tabla) => {
    const pasos = []
    const consulta = new Proxy({}, {
      get(_, paso) {
        if (paso === 'then') return (ok) => ok({ data: respuestas[tabla] ?? null, error: respuestas.error ?? null })
        return (...args) => { pasos.push([paso, ...args]); return consulta }
      },
    })
    llamadas.push({ tabla, pasos })
    return consulta
  }
  return { from, llamadas }
}
const pasosDe = (db, i = 0) => db.llamadas[i].pasos.map(([p, ...a]) => `${p}(${a.map((x) => JSON.stringify(x)).join(',')})`)

test('listarPagadores lee mp_pagadores de esa cuenta', async () => {
  const db = dbFalsa({ mp_pagadores: [{ clave: 'ext:a' }] })
  assert.deepEqual(await crearRepo(db).listarPagadores('b'), [{ clave: 'ext:a' }])
  assert.equal(db.llamadas[0].tabla, 'mp_pagadores')
  assert.ok(pasosDe(db).includes('eq("cuenta","b")'))
})

test('leerPagador busca por cuenta y clave', async () => {
  const db = dbFalsa({ mp_pagadores: { cuit: '20111111112' } })
  assert.deepEqual(await crearRepo(db).leerPagador('a', 'ext:x'), { cuit: '20111111112' })
  const pasos = pasosDe(db)
  assert.ok(pasos.includes('eq("cuenta","a")') && pasos.includes('eq("clave","ext:x")') && pasos.includes('maybeSingle()'))
})

test('guardarPagador hace upsert por cuenta y clave', async () => {
  const db = dbFalsa()
  const fila = { cuenta: 'a', clave: 'ext:x', nombre: 'Ana', cuit: '20111111112', condicion_iva: 6 }
  await crearRepo(db).guardarPagador(fila)
  assert.equal(db.llamadas[0].tabla, 'mp_pagadores')
  assert.deepEqual(db.llamadas[0].pasos[0], ['upsert', fila, { onConflict: 'cuenta,clave' }])
})

test('borrarPagador borra solo esa cuenta y clave', async () => {
  const db = dbFalsa()
  await crearRepo(db).borrarPagador('a', 'ext:x')
  const pasos = pasosDe(db)
  assert.equal(pasos[0], 'delete()')
  assert.ok(pasos.includes('eq("cuenta","a")') && pasos.includes('eq("clave","ext:x")'))
})

test('ingresosSinAvisar pide los pendientes de aviso, recientes y los más viejos primero', async () => {
  const db = dbFalsa({ mp_ingresos: [{ ingreso_id: '1' }] })
  const r = await crearRepo(db).ingresosSinAvisar('a', '2026-12-01T00:00:00.000Z', 10)
  assert.deepEqual(r, [{ ingreso_id: '1' }])
  const pasos = pasosDe(db)
  assert.equal(db.llamadas[0].tabla, 'mp_ingresos')
  for (const p of ['eq("cuenta","a")', 'not("aviso_emisor","is",null)', 'is("avisado_en",null)',
    'gte("usado_en","2026-12-01T00:00:00.000Z")', 'limit(10)']) assert.ok(pasos.includes(p), p)
  assert.ok(pasos.some((p) => p.startsWith('order("usado_en"')))
})

test('marcarAvisado solo marca un ingreso que todavía no estaba avisado', async () => {
  const db = dbFalsa()
  await crearRepo(db).marcarAvisado('a', '77', '2026-12-02T10:00:00.000Z')
  const pasos = pasosDe(db)
  assert.equal(pasos[0], 'update({"avisado_en":"2026-12-02T10:00:00.000Z"})')
  for (const p of ['eq("cuenta","a")', 'eq("ingreso_id","77")', 'is("avisado_en",null)']) assert.ok(pasos.includes(p), p)
})

test('un error de la base lanza la operación y el código, sin datos', async () => {
  const db = dbFalsa({ error: { code: '42P01', message: 'relation "mp_pagadores" with CUIT 20111111112' } })
  await assert.rejects(crearRepo(db).listarPagadores('a'), (e) => /listarPagadores/.test(e.message) && /42P01/.test(e.message) && !/2011/.test(e.message))
})

// --- variables opcionales del facturador -------------------------------------------------------
const CLAVE = Buffer.alloc(32, 7).toString('base64')
const BASE = {
  SUPABASE_URL: 'https://proyecto.test', SUPABASE_ANON_KEY: 'publica', SUPABASE_SERVICE_ROLE_KEY: 'servicio',
  MP_CAJA_CLIENT_ID: '1', MP_CAJA_CLIENT_SECRET: 'x', MP_CAJA_CLAVE_CIFRADO: CLAVE, APP_URL: 'https://app.test/caja/',
}
async function envDeAtender(extra) {
  let visto
  const servidor = {
    leer: (n) => ({ ...BASE, ...extra })[n],
    fetchImpl: async () => new Response(JSON.stringify({ id: 'u1' }), { status: 200 }),
    crearRepo: () => ({}),
  }
  const req = new Request('https://proyecto.test/f', { method: 'POST', headers: { Authorization: 'Bearer sesion' }, body: '{}' })
  await servirConSesion(req, servidor, async (_c, deps) => { visto = deps.env; return { status: 200, cuerpo: {} } })
  return visto
}

test('las variables del facturador llegan a las funciones cuando existen', async () => {
  const env = await envDeAtender({ FACTURADOR_URL: 'https://f.test', FACTURADOR_SECRETO: 's', FACTURADOR_EMISORES: 'a=guido' })
  assert.equal(env.FACTURADOR_URL, 'https://f.test')
  assert.equal(env.FACTURADOR_SECRETO, 's')
  assert.equal(env.FACTURADOR_EMISORES, 'a=guido')
})

test('sin las variables del facturador la función sigue andando', async () => {
  const env = await envDeAtender({})
  assert.ok(env)
  assert.equal(env.FACTURADOR_URL, undefined)
})
