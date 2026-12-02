// Aviso de la caja al facturador. Correr con: node --test test/facturador.test.mjs
// No sale a la red: `fetch` es de mentira.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { avisarVenta, emisoresDeEntorno } from '../supabase/functions/_shared/facturador.js'

const DATOS = { url: 'https://facturador.test', secreto: 's3cr3to', pagoId: '123', cuenta: 'guido', cuit: '20111111112', condicionIVA: 6 }

test('emisoresDeEntorno arma el mapa y descarta lo inválido', () => {
  const m = emisoresDeEntorno('a=guido, b=nadia ,z=x,c=NADIA!,d=,=e,')
  assert.deepEqual([...m], [['a', 'guido'], ['b', 'nadia']])
  assert.equal(emisoresDeEntorno(undefined).size, 0)
  assert.equal(emisoresDeEntorno('').size, 0)
})

test('avisarVenta manda la cabecera y el cuerpo exactos y devuelve true con 200', async () => {
  const llamadas = []
  const fetchImpl = async (url, opciones) => { llamadas.push({ url, opciones }); return { ok: true, status: 200 } }
  assert.equal(await avisarVenta(DATOS, fetchImpl), true)
  assert.equal(llamadas.length, 1)
  assert.equal(llamadas[0].url, 'https://facturador.test/api/venta-confirmada')
  assert.equal(llamadas[0].opciones.method, 'POST')
  assert.equal(llamadas[0].opciones.headers['x-caja-secreto'], 's3cr3to')
  assert.equal(llamadas[0].opciones.headers['Content-Type'], 'application/json')
  assert.deepEqual(JSON.parse(llamadas[0].opciones.body), { pago_id: '123', cuenta: 'guido', cuit: '20111111112', condicion_iva: 6 })
})

test('avisarVenta tolera una barra final en la URL', async () => {
  let url
  await avisarVenta({ ...DATOS, url: 'https://facturador.test/' }, async (u) => { url = u; return { ok: true } })
  assert.equal(url, 'https://facturador.test/api/venta-confirmada')
})

test('avisarVenta devuelve false con respuesta de error', async () => {
  assert.equal(await avisarVenta(DATOS, async () => ({ ok: false, status: 500 })), false)
})

test('avisarVenta devuelve false si fetch lanza, sin propagar el error', async () => {
  assert.equal(await avisarVenta(DATOS, async () => { throw new Error('sin red') }), false)
})

test('avisarVenta devuelve false si el facturador no responde a tiempo', async () => {
  const colgado = (url, { signal }) => new Promise((_, rechazar) => {
    signal.addEventListener('abort', () => rechazar(new Error('abortado')))
  })
  const t0 = Date.now()
  assert.equal(await avisarVenta({ ...DATOS, esperaMs: 50 }, colgado), false)
  assert.ok(Date.now() - t0 < 2000)
})

test('avisarVenta no manda el secreto por http ni sigue redirecciones', async () => {
  let llamadas = 0
  assert.equal(await avisarVenta({ ...DATOS, url: 'http://facturador.test' }, async () => { llamadas++; return { ok: true } }), false)
  assert.equal(llamadas, 0, 'con una URL sin https no sale ninguna llamada')
  let opciones
  await avisarVenta(DATOS, async (u, o) => { opciones = o; return { ok: true } })
  assert.equal(opciones.redirect, 'error', 'una redirección no se sigue: el secreto no sale del facturador')
})
