// Reglas de la app para el cobro con Mercado Pago (cobro-mp.js): tablas de
// prueba, movimientos de un cobro, importe en centavos, dispositivo, el
// envoltorio de las funciones y el motor de registro.
// Correr con: node --test test/cobro-app.test.mjs
// No llama a Supabase ni a Mercado Pago: todo lo de afuera es de mentira.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

import CobroMP from '../cobro-mp.js'
import { totalesVenta } from '../supabase/functions/_shared/base.js'
import { validarVenta } from '../supabase/functions/_shared/caja-cobros.js'
import { normalizarVenta } from '../supabase/functions/_shared/resolver.js'

const {
  nombreTabla, movimientosDeCobro, yaRegistrado, sesionDestino, registroAutomatico, totalCobro,
  ventaParaCobro, dispositivo, nuevoDispositivo, invocar, crearRegistro, ID_DISPOSITIVO,
} = CobroMP

const ID = '0f8b3c2e-5d4a-4b6c-9e1f-2a3b4c5d6e7f'
const OTRO_ID = '11111111-2222-4333-8444-555555555555'
const MIN = 60 * 1000
const tick = () => new Promise((r) => setImmediate(r))

// Generador con semilla fija: los casos al azar son siempre los mismos.
function azar(semilla) {
  let a = semilla >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function cobroDe(resto = {}) {
  return {
    id: ID, cuenta: 'b', via: 'qr', monto: 1500, estado: 'acreditado', qr_data: null,
    venta: {
      items: [
        { productId: 'p1', name: 'Pipeta', precio: 1000, cantidad: 1 },
        { productId: null, name: 'Consulta', precio: 500, cantidad: 1 },
      ],
      ajuste: 0, cliente: ' Luna ', pagos: [{ metodo: 'qr', monto: 1500, auto: true, cuenta: 'b' }],
    },
    sesion_id: 's1', dispositivo: 'disp-1', registra: null, registrado_en: null, sin_verificar: false,
    tardio: false, acreditado_en: '2026-11-28T12:05:00.000Z', expira_en: '2026-11-28T12:10:00.000Z',
    ...resto,
  }
}

test('se carga como script clásico y deja CobroMP en globalThis', () => {
  assert.equal(globalThis.CobroMP, CobroMP)
  assert.ok(Object.isFrozen(CobroMP))
})

// ---------------------------------------------------------------------------
// Tablas de prueba
// ---------------------------------------------------------------------------
test('nombreTabla: las tablas reales solo en GitHub Pages; en cualquier otro lado las prueba_*', () => {
  const tablas = ['products', 'services', 'movements', 'sessions', 'stocklog', 'settings', 'photos']
  for (const t of tablas) {
    assert.equal(nombreTabla(t, 'guido2730.github.io'), t)
    assert.equal(nombreTabla(t, 'GUIDO2730.GitHub.IO'), t)
    for (const host of ['localhost', '127.0.0.1', '192.168.0.15', '[::1]', '', undefined, null, 'github.io',
      'otrogithub.io', 'guido.github.io.otro.com', 'github.io.com', 'caja.test', 'guido.github.io.']) {
      assert.equal(nombreTabla(t, host), 'prueba_' + t, `host ${host}`)
    }
  }
})

test('nombreTabla: un nombre que no es texto no se usa', () => {
  assert.throws(() => nombreTabla(undefined, 'guido.github.io'))
  assert.throws(() => nombreTabla('', 'localhost'))
})

// ---------------------------------------------------------------------------
// Movimientos de un cobro
// ---------------------------------------------------------------------------
test('movimientosDeCobro: un pago con QR, con la misma forma que una venta de cobrar()', () => {
  const ms = movimientosDeCobro(cobroDe(), '2026-11-28T12:06:00.000Z')
  assert.deepEqual(ms, [{
    id: 'mp-' + ID + '-0', ts: '2026-11-28T12:06:00.000Z', type: 'ingreso', concept: 'Venta', amount: 1500,
    method: 'qr', account: 'b', sessionId: 's1', saleId: 'mp-' + ID, who: 'Luna',
    items: [
      { productId: 'p1', name: 'Pipeta', price: 1000, qty: 1 },
      { productId: null, name: 'Consulta', price: 500, qty: 1 },
    ],
    verified: true, verifiedAt: '2026-11-28T12:05:00.000Z', mpCobro: ID,
  }])
})

test('movimientosDeCobro: los ids no cambian entre dos llamadas', () => {
  const a = movimientosDeCobro(cobroDe(), '2026-11-28T12:06:00.000Z')
  const b = movimientosDeCobro(cobroDe(), '2026-11-28T15:00:00.000Z', 'otra')
  assert.deepEqual(a.map((m) => m.id), b.map((m) => m.id))
  assert.deepEqual(a.map((m) => m.saleId), b.map((m) => m.saleId))
})

test('movimientosDeCobro: pago dividido, items solo en el primero y verificado solo el automático', () => {
  const c = cobroDe({
    cuenta: 'c', via: 'point',
    venta: {
      items: [{ productId: 'p1', name: 'Alimento', precio: 3000, cantidad: 2 }],
      ajuste: -10, cliente: '',
      pagos: [
        { metodo: 'efectivo', monto: 1000, auto: false, cuenta: '' },
        { metodo: 'tarjeta', monto: 4000, auto: true, cuenta: 'c' },
        { metodo: 'transferencia', monto: 400, auto: false, cuenta: 'a' },
      ],
    },
  })
  const ms = movimientosDeCobro(c, 'T')
  assert.equal(ms.length, 3)
  assert.deepEqual(ms.map((m) => m.id), [0, 1, 2].map((i) => `mp-${ID}-${i}`))
  assert.ok(ms.every((m) => m.saleId === 'mp-' + ID && m.sessionId === 's1' && m.concept === 'Venta (-10%)'))
  assert.deepEqual(ms[0].items, [{ productId: 'p1', name: 'Alimento', price: 3000, qty: 2 }])
  assert.deepEqual(ms[1].items, [])
  assert.deepEqual(ms[2].items, [])
  assert.deepEqual(ms.map((m) => [m.method, m.amount, m.account]),
    [['efectivo', 1000, ''], ['tarjeta', 4000, 'c'], ['transferencia', 400, 'a']])
  assert.equal(ms[1].verified, true)
  assert.equal(ms[1].mpCobro, ID)
  for (const m of [ms[0], ms[2]]) {
    assert.equal('verified' in m, false)
    assert.equal('verifiedAt' in m, false)
    assert.equal('mpCobro' in m, false)
  }
})

test('movimientosDeCobro: la parte automática usa la cuenta del cobro', () => {
  const c = cobroDe({ cuenta: 'd' })
  c.venta.pagos[0].cuenta = ''
  assert.equal(movimientosDeCobro(c, 'T')[0].account, 'd')
})

test('movimientosDeCobro: sin verificar no queda verificado ni lleva verifiedAt', () => {
  const [m] = movimientosDeCobro(cobroDe({ sin_verificar: true, estado: 'cancelado', acreditado_en: null }), 'T')
  assert.equal(m.verified, false)
  assert.equal('verifiedAt' in m, false)
  assert.equal(m.mpCobro, ID)
})

test('movimientosDeCobro: sin fecha de acreditación, verifiedAt es la del registro', () => {
  const [m] = movimientosDeCobro(cobroDe({ acreditado_en: null }), '2026-11-28T13:00:00.000Z')
  assert.equal(m.verifiedAt, '2026-11-28T13:00:00.000Z')
})

test('movimientosDeCobro: el ajuste va en el concepto como en cobrar()', () => {
  const con = (ajuste) => movimientosDeCobro(cobroDe({ venta: { ...cobroDe().venta, ajuste } }), 'T')[0].concept
  assert.equal(con(0), 'Venta')
  assert.equal(con(10), 'Venta (+10%)')
  assert.equal(con(-5.5), 'Venta (-5.5%)')
})

test('movimientosDeCobro: la sesión destino reemplaza a la del cobro', () => {
  assert.ok(movimientosDeCobro(cobroDe(), 'T', 's9').every((m) => m.sessionId === 's9'))
})

// ---------------------------------------------------------------------------
// yaRegistrado y sesionDestino
// ---------------------------------------------------------------------------
test('yaRegistrado: por la venta, por el id o por mpCobro; también si se anuló', () => {
  const ms = movimientosDeCobro(cobroDe(), 'T')
  assert.equal(yaRegistrado(ms, ID), true)
  assert.equal(yaRegistrado(ms.map((m) => ({ ...m, voided: true })), ID), true)
  assert.equal(yaRegistrado([{ id: 'mp-' + ID + '-1' }], ID), true)
  assert.equal(yaRegistrado([{ id: 'x', saleId: 'mp-' + ID }], ID), true)
  assert.equal(yaRegistrado([{ id: 'x', mpCobro: ID }], ID), true)
  assert.equal(yaRegistrado(ms, OTRO_ID), false)
  assert.equal(yaRegistrado([{ id: 'mp-' + ID }], ID), false)
  assert.equal(yaRegistrado([], ID), false)
  assert.equal(yaRegistrado(undefined, ID), false)
  assert.equal(yaRegistrado(ms, ''), false)
})

test('sesionDestino: la del cobro si sigue abierta; si no, la abierta; si no hay, null', () => {
  const s1 = { id: 's1', openedAt: '1' }, s2 = { id: 's2', openedAt: '2' }
  assert.equal(sesionDestino([s2, s1], 's1'), s1)
  assert.equal(sesionDestino([{ ...s1, closedAt: 'x' }, s2], 's1'), s2)
  assert.equal(sesionDestino([{ ...s1, closedAt: 'x' }], 's1'), null)
  assert.equal(sesionDestino([], 's1'), null)
  assert.equal(sesionDestino(undefined, 's1'), null)
  assert.equal(sesionDestino([s2], undefined), s2)
  // con dos abiertas y la del cobro cerrada, la primera abierta (la misma que muestra la caja)
  assert.equal(sesionDestino([{ ...s1, closedAt: 'x' }, s2, { id: 's3' }], 's1'), s2)
})

// ---------------------------------------------------------------------------
// registroAutomatico
// ---------------------------------------------------------------------------
test('registroAutomatico: el que creó el cobro lo registra solo si está acreditado a tiempo', () => {
  const d = 'disp-1'
  assert.equal(registroAutomatico(cobroDe(), d), true)
  assert.equal(registroAutomatico(cobroDe(), 'otro'), false)
  assert.equal(registroAutomatico(cobroDe({ tardio: true }), d), false)
  for (const estado of ['creando', 'pendiente', 'cancelando', 'cancelado', 'vencido', 'fallido', 'descartado']) {
    assert.equal(registroAutomatico(cobroDe({ estado }), d), false, estado)
  }
  assert.equal(registroAutomatico(cobroDe({ registrado_en: '2026-11-28T12:07:00.000Z' }), d), false)
  // acreditado hasta 2 minutos después del vencimiento: sí; más tarde, no
  assert.equal(registroAutomatico(cobroDe({ acreditado_en: '2026-11-28T12:12:00.000Z' }), d), true)
  assert.equal(registroAutomatico(cobroDe({ acreditado_en: '2026-11-28T12:12:00.001Z' }), d), false)
  assert.equal(registroAutomatico(cobroDe({ acreditado_en: null }), d), false)
  assert.equal(registroAutomatico(cobroDe({ expira_en: 'nada' }), d), false)
  assert.equal(registroAutomatico(null, d), false)
  assert.equal(registroAutomatico(cobroDe(), ''), false)
})

test('registroAutomatico: sin verificar se registra aunque no esté acreditado ni importe la hora', () => {
  const d = 'disp-1'
  assert.equal(registroAutomatico(cobroDe({ estado: 'cancelado', sin_verificar: true, acreditado_en: null }), d), true)
  assert.equal(registroAutomatico(cobroDe({ sin_verificar: true, acreditado_en: '2026-11-28T15:00:00.000Z' }), d), true)
  assert.equal(registroAutomatico(cobroDe({ estado: 'cancelado', sin_verificar: true }), 'otro'), false)
  assert.equal(registroAutomatico(cobroDe({ estado: 'descartado', sin_verificar: true }), d), false)
})

test('registroAutomatico: si ya lo tomó este dispositivo, lo termina; si lo tomó otro, no', () => {
  assert.equal(registroAutomatico(cobroDe({ registra: 'disp-2', dispositivo: 'disp-1', tardio: true }), 'disp-2'), true)
  assert.equal(registroAutomatico(cobroDe({ registra: 'disp-2', acreditado_en: '2026-11-28T15:00:00.000Z' }), 'disp-2'), true)
  assert.equal(registroAutomatico(cobroDe({ registra: 'disp-2' }), 'disp-1'), false)
  // registrado o descartado: no queda nada por terminar
  assert.equal(registroAutomatico(cobroDe({ registra: 'disp-1', registrado_en: 'x' }), 'disp-1'), false)
  assert.equal(registroAutomatico(cobroDe({ registra: 'disp-1', estado: 'descartado' }), 'disp-1'), false)
})

// ---------------------------------------------------------------------------
// Importe en centavos y la venta que se manda a crear
// ---------------------------------------------------------------------------
test('totalCobro: igual a totalesVenta del servidor, también con medios centavos', () => {
  const casos = [
    [[{ precio: 0.1, cantidad: 3 }], 0],
    [[{ precio: 1.15, cantidad: 1 }], 10],
    [[{ precio: 0.5, cantidad: 1 }], 1],
    [[{ precio: 10.05, cantidad: 3 }], -7.5],
    [[{ precio: 33.33, cantidad: 3 }, { precio: 0.01, cantidad: 1 }], 15],
    [[{ precio: 1234.56, cantidad: 7 }], -33.3],
    [[{ precio: 0, cantidad: 4 }], 50],
    [[{ precio: 999.99, cantidad: 1 }], -100],
  ]
  for (const [items, ajuste] of casos) assert.equal(totalCobro(items, ajuste), totalesVenta(items, ajuste).total)
  // donde la cuenta con decimales de la app (totals()) da otro centavo
  const app = (items, ajuste) => Math.round(items.reduce((a, l) => a + l.precio * l.cantidad, 0) * (1 + ajuste / 100) * 100) / 100
  const distintos = casos.filter(([i, a]) => app(i, a) !== totalesVenta(i, a).total)
  assert.ok(distintos.length >= 1, 'hay al menos un caso donde la cuenta con decimales difiere')
})

test('totalCobro: 5000 ventas al azar dan lo mismo que totalesVenta', () => {
  const r = azar(20261128)
  for (let n = 0; n < 5000; n++) {
    const items = Array.from({ length: 1 + Math.floor(r() * 6) }, () => ({
      precio: Math.round(r() * (r() < 0.5 ? 100 : 200000) * 100) / 100,
      cantidad: 1 + Math.floor(r() * 12),
    }))
    const ajuste = r() < 0.3 ? 0 : Math.round((r() * 60 - 30) * (r() < 0.5 ? 1 : 10)) / 10
    assert.equal(totalCobro(items, ajuste), totalesVenta(items, ajuste).total, JSON.stringify({ items, ajuste }))
  }
})

const BASE_VENTA = Object.freeze({
  lineas: [{ productId: 'p1', name: 'Pipeta', price: 1000, qty: 2 }, { productId: null, name: 'Consulta', price: 500, qty: 1 }],
  ajuste: 0, cliente: ' Luna ', pagos: [{ method: 'qr', amount: 0, account: 'b' }], auto: 0, via: 'qr',
  cuentaPorDefecto: 'a', sesionId: 's1', dispositivo: 'disp-1',
})
const venta = (resto = {}) => ventaParaCobro({ ...structuredClone(BASE_VENTA), ...resto })

// Lo que haría el servidor con el pedido: normalizarVenta + validarVenta.
function servidorAcepta(datos) {
  const v = normalizarVenta(datos)
  if (v.error) return { error: v.error }
  const r = validarVenta({ via: v.via, items: v.venta.items, ajuste: v.venta.ajuste, pagos: v.venta.pagos })
  return r.error ? { error: r.error } : { monto: r.monto, venta: v.venta }
}

test('ventaParaCobro: arma el pedido de crear desde el carrito', () => {
  const r = venta()
  assert.equal(r.error, undefined)
  assert.deepEqual(r.datos, {
    cuenta: 'b', via: 'qr',
    items: [{ productId: 'p1', name: 'Pipeta', precio: 1000, cantidad: 2 }, { productId: null, name: 'Consulta', precio: 500, cantidad: 1 }],
    ajuste: 0, cliente: 'Luna',
    pagos: [{ metodo: 'qr', monto: 2500, auto: true, cuenta: 'b' }],
    sesion_id: 's1', dispositivo: 'disp-1',
  })
  assert.equal(r.total, 2500)
  assert.equal(r.monto, 2500)
  assert.deepEqual(servidorAcepta(r.datos).monto, 2500)
})

test('ventaParaCobro: pago dividido como en cobrar(): el primero es lo que falta y los otros en cero no van', () => {
  const r = venta({
    via: 'point', ajuste: 10,
    pagos: [
      { method: 'efectivo', amount: 0 },
      { method: 'tarjeta', amount: 1000, account: '' },
      { method: 'transferencia', amount: 0, account: 'c' },
      { method: 'transferencia', amount: 200.5, account: 'c' },
    ],
    auto: 1,
  })
  assert.equal(r.error, undefined)
  assert.equal(r.total, 2750)
  assert.deepEqual(r.datos.pagos, [
    { metodo: 'efectivo', monto: 1549.5, auto: false, cuenta: '' },
    { metodo: 'tarjeta', monto: 1000, auto: true, cuenta: 'a' },
    { metodo: 'transferencia', monto: 200.5, auto: false, cuenta: 'c' },
  ])
  assert.equal(r.datos.cuenta, 'a')
  assert.equal(r.monto, 1000)
  assert.equal(servidorAcepta(r.datos).monto, 1000)
})

test('ventaParaCobro: el importe es el de totalesVenta aunque la cuenta con decimales dé otro centavo', () => {
  const r = venta({ lineas: [{ productId: null, name: 'X', price: 1.15, qty: 1 }], ajuste: 10 })
  assert.equal(r.total, totalesVenta([{ precio: 1.15, cantidad: 1 }], 10).total)
  assert.equal(servidorAcepta(r.datos).monto, r.total)
})

test('ventaParaCobro: frena antes lo que el servidor va a rechazar', () => {
  const linea = (l) => ({ lineas: [{ productId: null, name: 'X', price: 100, qty: 1, ...l }] })
  const malos = {
    'forma de cobro': { via: 'transferencia' },
    'sin productos': { lineas: [] },
    'más de 200 productos': { lineas: Array.from({ length: 201 }, () => ({ productId: null, name: 'X', price: 1, qty: 1 })) },
    'tres decimales': linea({ price: 10.555 }),
    'precio negativo': linea({ price: -1 }),
    'precio enorme': linea({ price: 10000000.01 }),
    'precio no número': linea({ price: '100' }),
    'cantidad con coma': linea({ qty: 1.5 }),
    'cantidad cero': linea({ qty: 0 }),
    'cantidad enorme': linea({ qty: 10001 }),
    'nombre vacío': linea({ name: '   ' }),
    'nombre largo': linea({ name: 'x'.repeat(201) }),
    'producto con id largo': linea({ productId: 'p'.repeat(101) }),
    'producto con id vacío': linea({ productId: '  ' }),
    'ajuste chico': { ajuste: -100.5 },
    'ajuste grande': { ajuste: 1001 },
    'ajuste no número': { ajuste: NaN },
    'cliente largo': { cliente: 'y'.repeat(201) },
    'pagos de más': { pagos: [{ method: 'efectivo', amount: 400 }, { method: 'qr', amount: 3000, account: 'b' }], auto: 1 },
    'pagos iguales al total': { pagos: [{ method: 'efectivo' }, { method: 'qr', amount: 2500, account: 'b' }], auto: 1 },
    'importe de menos de un centavo': { pagos: [{ method: 'qr', account: 'b' }, { method: 'efectivo', amount: 0.001 }] },
    'medio desconocido': { pagos: [{ method: 'qr', account: 'b' }, { method: 'cheque', amount: 10 }] },
    'medio que no corresponde': { pagos: [{ method: 'tarjeta', account: 'b' }] },
    'point con qr': { via: 'point' },
    'pago automático en cero': { pagos: [{ method: 'efectivo' }, { method: 'qr', amount: 0, account: 'b' }], auto: 1 },
    'pago automático que no existe': { auto: 3 },
    'pago automático no entero': { auto: '0' },
    'cuenta inválida': { pagos: [{ method: 'qr', account: 'k' }] },
    'sin cuenta por defecto': { pagos: [{ method: 'qr' }], cuentaPorDefecto: undefined },
    'otro pago con cuenta inválida': { pagos: [{ method: 'qr', account: 'b' }, { method: 'transferencia', amount: 10, account: 'z' }] },
    'más de 10 pagos': { pagos: [{ method: 'qr', account: 'b' }, ...Array.from({ length: 10 }, () => ({ method: 'efectivo', amount: 1 }))] },
    'importe enorme': { lineas: [{ productId: null, name: 'X', price: 10000000, qty: 10000 }] },
    'sin sesión': { sesionId: '' },
    'sesión larga': { sesionId: 's'.repeat(101) },
    'dispositivo inválido': { dispositivo: 'con espacio' },
    'dispositivo largo': { dispositivo: 'd'.repeat(65) },
  }
  for (const [caso, resto] of Object.entries(malos)) {
    const r = venta(resto)
    assert.equal(typeof r.error, 'string', caso)
    assert.ok(r.error.length > 0, caso)
    assert.equal(r.datos, undefined, caso)
  }
})

test('ventaParaCobro: los rechazos coinciden con los del servidor cuando el pedido llega igual', () => {
  // Mismo pedido sin pasar por el armado: el servidor también lo rechaza.
  const datos = venta().datos
  const cambios = [
    (d) => { d.items[0].precio = 10.555 },
    (d) => { d.items[0].cantidad = 1.5 },
    (d) => { d.items[0].name = ' ' },
    (d) => { d.items[0].productId = 'p'.repeat(101) },
    (d) => { d.ajuste = 1001 },
    (d) => { d.cliente = 'y'.repeat(201) },
    (d) => { d.sesion_id = '' },
    (d) => { d.dispositivo = 'con espacio' },
    (d) => { d.pagos[0].cuenta = 'k' },
    (d) => { d.pagos[0].metodo = 'tarjeta' },
    (d) => { d.pagos[0].monto = 2499.99 },
  ]
  for (const cambio of cambios) {
    const d = structuredClone(datos)
    cambio(d)
    assert.equal(typeof servidorAcepta(d).error, 'string', String(cambio))
  }
})

test('ventaParaCobro: 2000 carritos al azar que arma, el servidor los acepta con el mismo importe', () => {
  const r = azar(42)
  const metodos = ['efectivo', 'tarjeta', 'transferencia', 'qr']
  let armados = 0
  for (let n = 0; n < 2000; n++) {
    const via = r() < 0.5 ? 'qr' : 'point'
    const lineas = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, i) => ({
      productId: r() < 0.6 ? 'p' + i : null, name: 'Línea ' + i,
      price: Math.round(r() * 50000 * 100) / 100, qty: 1 + Math.floor(r() * 5),
    }))
    const ajuste = r() < 0.5 ? 0 : Math.round((r() * 40 - 20) * 10) / 10
    const pagos = [{ method: via === 'qr' ? 'qr' : 'tarjeta', amount: 0, account: r() < 0.5 ? 'b' : '' }]
    const extras = Math.floor(r() * 3)
    for (let i = 0; i < extras; i++) {
      pagos.push({ method: metodos[Math.floor(r() * 4)], amount: Math.round(r() * 3000 * 100) / 100, account: r() < 0.5 ? 'c' : '' })
    }
    const res = ventaParaCobro({ lineas, ajuste, cliente: '', pagos, auto: 0, via, cuentaPorDefecto: 'a', sesionId: 's1', dispositivo: 'd1' })
    if (res.error) {
      // solo puede faltar plata para el pago automático
      assert.equal(res.error, 'Los pagos superan el total de la venta.', JSON.stringify({ lineas, ajuste, pagos }))
      continue
    }
    armados++
    const s = servidorAcepta(res.datos)
    assert.equal(s.error, undefined, JSON.stringify(res.datos))
    assert.equal(s.monto, res.monto)
    assert.equal(res.total, totalesVenta(res.datos.items, ajuste).total)
    // y los movimientos que se registran después suman el total del cobro
    const ms = movimientosDeCobro({ ...cobroDe(), cuenta: res.datos.cuenta, venta: s.venta }, 'T')
    assert.equal(ms.reduce((a, m) => a + Math.round(m.amount * 100), 0), Math.round(res.total * 100))
  }
  assert.ok(armados > 1500, `armados ${armados}`)
})

// ---------------------------------------------------------------------------
// Dispositivo
// ---------------------------------------------------------------------------
function almacenMemoria(inicial = {}) {
  const m = new Map(Object.entries(inicial))
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)) }, m }
}

test('dispositivo: se crea una vez, se guarda y vale la regla del servidor', () => {
  const a = almacenMemoria()
  const d = dispositivo(a, globalThis.crypto)
  assert.match(d, ID_DISPOSITIVO)
  assert.match(d, /^[A-Za-z0-9_-]{1,64}$/)
  assert.equal(a.m.get('caja_mp_dispositivo'), d)
  assert.equal(dispositivo(a, globalThis.crypto), d)
})

test('dispositivo: uno guardado inválido se reemplaza; uno válido se respeta', () => {
  assert.equal(dispositivo(almacenMemoria({ caja_mp_dispositivo: 'abc_123-X' }), globalThis.crypto), 'abc_123-X')
  for (const malo of ['', 'con espacio', 'x'.repeat(65), 'ñandú', '1.5']) {
    const a = almacenMemoria({ caja_mp_dispositivo: malo })
    const d = dispositivo(a, globalThis.crypto)
    assert.notEqual(d, malo)
    assert.match(d, ID_DISPOSITIVO)
    assert.equal(a.m.get('caja_mp_dispositivo'), d)
  }
})

test('dispositivo: sin almacenamiento queda uno fijo mientras dure la página', () => {
  const roto = { getItem: () => { throw new Error('bloqueado') }, setItem: () => { throw new Error('bloqueado') } }
  const d = dispositivo(roto, globalThis.crypto)
  assert.match(d, ID_DISPOSITIVO)
  assert.equal(dispositivo(roto, globalThis.crypto), d)
  assert.match(dispositivo(null, globalThis.crypto), ID_DISPOSITIVO)
})

test('nuevoDispositivo: con randomUUID, solo con getRandomValues o sin crypto', () => {
  assert.match(nuevoDispositivo(globalThis.crypto), ID_DISPOSITIVO)
  const soloBytes = { getRandomValues: (a) => globalThis.crypto.getRandomValues(a) }
  assert.match(nuevoDispositivo(soloBytes), /^[0-9a-f]{32}$/)
  assert.match(nuevoDispositivo(undefined), ID_DISPOSITIVO)
  assert.notEqual(nuevoDispositivo(undefined), nuevoDispositivo(undefined))
})

// ---------------------------------------------------------------------------
// Envoltorio de las funciones
// ---------------------------------------------------------------------------
const respuesta = (status, cuerpo, tipo = 'application/json') =>
  new Response(typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo), { status, headers: { 'Content-Type': tipo } })

test('invocar: respuesta 2xx, error con cuerpo, cuerpo que no es JSON, falla de red y sin cliente', async () => {
  const pedidos = []
  const ok = await invocar(async (n, o) => { pedidos.push([n, o]); return { data: { ok: true }, error: null, response: respuesta(201, {}) } },
    'mp-cobros', { accion: 'tomar', id: ID })
  assert.deepEqual(ok, { status: 201, cuerpo: { ok: true } })
  assert.deepEqual(pedidos, [['mp-cobros', { body: { accion: 'tomar', id: ID } }]])

  const http = await invocar(async () => {
    const res = respuesta(409, { error: 'ya hay uno' })
    return { data: null, error: Object.assign(new Error('non-2xx'), { name: 'FunctionsHttpError', context: res }), response: res }
  }, 'mp-cobros', {})
  assert.deepEqual(http, { status: 409, cuerpo: { error: 'ya hay uno' } })

  // sin response en el resultado: se lee del contexto del error
  const soloContexto = await invocar(async () => ({ data: null, error: { name: 'FunctionsRelayError', context: respuesta(502, 'Bad gateway', 'text/plain') } }), 'mp-cobros', {})
  assert.deepEqual(soloContexto, { status: 502, cuerpo: null })

  const red = await invocar(async () => ({ data: null, error: { name: 'FunctionsFetchError', context: new TypeError('Failed to fetch') } }), 'mp-cobros', {})
  assert.equal(red.red, true)
  const tira = await invocar(async () => { throw new TypeError('Failed to fetch') }, 'mp-cobros', {})
  assert.equal(tira.red, true)
  assert.equal((await invocar(null, 'mp-cobros', {})).red, true)
  assert.equal((await invocar(async () => undefined, 'mp-cobros', {})).red, true)
})

// La copia de supabase-js que usa la app, con un fetch de mentira y una
// dirección inventada: nada sale a la red.
async function conSupabaseFalso(responder, fn) {
  const fetchReal = globalThis.fetch
  globalThis.fetch = () => { throw new Error('No se permite red en los tests') }
  const selfPrevio = globalThis.self
  globalThis.self = globalThis
  try {
    const supabase = createRequire(import.meta.url)('../vendor/supabase-js-2.58.0.js')
    const pedidos = []
    const sb = supabase.createClient('https://proyecto.test', 'clave-publica-de-prueba', {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: async (url, op) => { pedidos.push(String(url)); return responder(String(url), op) } },
    })
    return await fn(sb, pedidos)
  } finally {
    globalThis.fetch = fetchReal
    if (selfPrevio === undefined) delete globalThis.self
    else globalThis.self = selfPrevio
  }
}

test('invocar con supabase-js 2.58: 200, 409 con cuerpo, 500 en texto, relay error y falla de red', async () => {
  const casos = [
    [() => respuesta(200, { ok: true }), { status: 200, cuerpo: { ok: true } }],
    [() => respuesta(409, { cobro: null, error: 'Ese cobro no está asignado.' }), { status: 409, cuerpo: { cobro: null, error: 'Ese cobro no está asignado.' } }],
    [() => respuesta(500, 'Internal error', 'text/plain'), { status: 500, cuerpo: null }],
    [() => respuesta(404, { code: 'NOT_FOUND', message: 'Requested function was not found' }), { status: 404, cuerpo: { code: 'NOT_FOUND', message: 'Requested function was not found' } }],
    [() => new Response('{}', { status: 502, headers: { 'x-relay-error': 'true', 'Content-Type': 'application/json' } }), { status: 502, cuerpo: {} }],
  ]
  for (const [responder, esperado] of casos) {
    await conSupabaseFalso(responder, async (sb, pedidos) => {
      const r = await invocar((n, o) => sb.functions.invoke(n, o), 'mp-cobros', { accion: 'listar' })
      assert.deepEqual(r, esperado)
      assert.deepEqual(pedidos, ['https://proyecto.test/functions/v1/mp-cobros'])
    })
  }
  await conSupabaseFalso(() => { throw new TypeError('Failed to fetch') }, async (sb) => {
    const r = await invocar((n, o) => sb.functions.invoke(n, o), 'mp-cobros', { accion: 'listar' })
    assert.equal(r.red, true)
  })
})

// ---------------------------------------------------------------------------
// Motor de registro
// ---------------------------------------------------------------------------
// Un dispositivo de mentira: datos en memoria, una "nube" compartida y un
// servidor de cobros con las reglas de mp_tomar_registro y registrado.
function servidorDeCobros(cobros) {
  const filas = new Map(cobros.map((c) => [c.id, { ...c }]))
  const llamadas = []
  let falla = null
  return {
    filas, llamadas,
    fallar(fn) { falla = fn },
    async pedir(accion, datos) {
      llamadas.push([accion, structuredClone(datos)])
      await tick()
      const f = falla && falla(accion, datos)
      if (f) return f
      const c = filas.get(datos.id)
      if (!c) return { status: 404, cuerpo: { cobro: null, error: 'No se encontró ese cobro.' } }
      const registrable = c.estado !== 'descartado' && (c.estado === 'acreditado' || c.sin_verificar === true)
      if (accion === 'tomar') {
        let ok = false
        if (registrable && c.registrado_en === null && datos.dispositivo) {
          if (c.registra === datos.dispositivo) ok = true
          else if (c.registra === null && (datos.forzar === true || (c.dispositivo === datos.dispositivo && !c.tardio))) {
            c.registra = datos.dispositivo
            ok = true
          }
        }
        return { status: 200, cuerpo: { ok } }
      }
      if (accion === 'registrado') {
        if (c.registrado_en === null && c.registra !== null && registrable) c.registrado_en = 'ya'
        else if (!(c.registrado_en && registrable)) return { status: 409, cuerpo: { cobro: c, error: 'no' } }
        return { status: 200, cuerpo: { cobro: c, ok: true } }
      }
      return { status: 400, cuerpo: { error: '?' } }
    },
  }
}

function nube() {
  return { movements: new Map(), stock: new Map([['p1', 10]]) }
}

// El "dispositivo": stock y movimientos locales; sincronizar sube lo local
// a la nube y baja lo de la nube (las ventas se unen por id, el stock por diferencia).
function dispositivoFalso({ servidor, cloud = nube(), id = 'disp-1', sesiones = [{ id: 's1' }], locks, ...resto } = {}) {
  const d = {
    id, cloud, sesiones, movements: [], stock: new Map(cloud.stock), base: new Map(cloud.stock),
    registros: 0, llamadas: [], online: true, guardado: null, marcas: resto.marcas || new Map(),
  }
  delete resto.marcas
  const envolver = resto.envolverSync || ((f) => f)
  delete resto.envolverSync
  d.motor = crearRegistro({
    sincronizar: envolver(async () => {
      d.llamadas.push('sincronizar')
      await tick()
      if (!d.online) return false
      for (const m of d.movements) cloud.movements.set(m.id, structuredClone(m))
      for (const [p, s] of d.stock) {
        const nuevo = Math.max(0, (cloud.stock.get(p) ?? 0) + (s - (d.base.get(p) ?? 0)))
        cloud.stock.set(p, nuevo)
      }
      await tick()
      const locales = new Set(d.movements.map((m) => m.id))
      for (const [mid, m] of cloud.movements) if (!locales.has(mid)) d.movements.push(structuredClone(m))
      d.stock = new Map(cloud.stock)
      d.base = new Map(cloud.stock)
      return true
    }),
    movimientos: () => d.movements,
    sesiones: () => d.sesiones,
    servidor: (accion, datos) => { d.llamadas.push(accion); return servidor.pedir(accion, datos) },
    dispositivo: () => d.id,
    ahora: () => '2026-11-28T12:30:00.000Z',
    marca: async (cid) => { await tick(); return d.marcas.get(cid) ?? null },
    registrarLocal(cobro, movs, marca) {
      d.llamadas.push('registrarLocal')
      if (d.romperLocal) throw new Error('roto')
      for (const l of movs[0].items) if (l.productId) d.stock.set(l.productId, Math.max(0, (d.stock.get(l.productId) ?? 0) - l.qty))
      d.movements.push(...movs)
      d.marcas.set(cobro.id, marca)
      d.registros++
      return d.guardado ?? Promise.resolve()
    },
    locks,
    ...resto,
  })
  return d
}

// El pedido que no contesta; `soltar` hace llegar la respuesta tarde.
function colgado(servidor, accion) {
  const pedidos = []
  const original = servidor.pedir.bind(servidor)
  let activo = true
  servidor.pedir = (a, x) => (activo && a === accion ? new Promise((soltar) => { pedidos.push(() => original(a, x).then(soltar)) }) : original(a, x))
  return { pedidos, soltar: () => Promise.all(pedidos.map((p) => p())), andar: () => { activo = false } }
}
const conLimite = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ resultado: 'COLGADO' }), 1000))])

test('registrar: un tomar que no contesta vence, no registra (ni cuando llega tarde) y el reintento registra una vez', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const c = colgado(servidor, 'tomar')
  const d = dispositivoFalso({ servidor, plazo: 20 })
  assert.deepEqual(await conLimite(d.motor.registrar(cobroDe())), { resultado: 'sin_conexion' })
  await c.soltar() // el servidor sí lo anotó: la respuesta llega cuando ya nadie la espera
  await tick()
  await tick()
  assert.equal(d.registros, 0)
  assert.equal(d.movements.length, 0)
  assert.equal(servidor.filas.get(ID).registra, 'disp-1')
  c.andar()
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'registrado', avisado: true, guardado: true })
  assert.equal(d.registros, 1)
  assert.equal(d.stock.get('p1'), 9)
})

test('registrar: un aviso de registrado que no contesta vence; el reintento solo avisa', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const c = colgado(servidor, 'registrado')
  const d = dispositivoFalso({ servidor, plazo: 20 })
  assert.deepEqual(await conLimite(d.motor.registrar(cobroDe())), { resultado: 'registrado', avisado: false, guardado: true })
  c.andar()
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'ya_registrado', avisado: true })
  await c.soltar()
  assert.equal(d.registros, 1)
  assert.equal(d.movements.length, 1)
  assert.equal(d.cloud.stock.get('p1'), 9)
})

test('registrar: el orden es sincronizar, tomar, registrar, sincronizar, avisar', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  const r = await d.motor.registrar(cobroDe())
  assert.deepEqual(r, { resultado: 'registrado', avisado: true, guardado: true })
  assert.deepEqual(d.llamadas, ['sincronizar', 'tomar', 'registrarLocal', 'sincronizar', 'registrado'])
  assert.deepEqual(servidor.llamadas.map(([a]) => a), ['tomar', 'registrado'])
  assert.deepEqual(servidor.llamadas[0][1], { id: ID, dispositivo: 'disp-1', forzar: false })
  assert.deepEqual(servidor.llamadas[1][1], { id: ID, dispositivo: 'disp-1' })
  assert.equal(d.stock.get('p1'), 9)
  assert.equal(d.cloud.stock.get('p1'), 9)
  assert.deepEqual(d.movements, movimientosDeCobro(cobroDe(), '2026-11-28T12:30:00.000Z', 's1'))
  assert.equal(servidor.filas.get(ID).registrado_en, 'ya')
})

test('registrar: si ya está registrado acá solo avisa, sin tomar ni descontar', async () => {
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-1' })])
  const d = dispositivoFalso({ servidor })
  d.movements.push(...movimientosDeCobro(cobroDe(), 'antes').map((m) => ({ ...m, voided: true })))
  const r = await d.motor.registrar(cobroDe())
  assert.deepEqual(r, { resultado: 'ya_registrado', avisado: true })
  assert.deepEqual(d.llamadas, ['sincronizar', 'registrado'])
  assert.equal(d.registros, 0)
})

test('registrar: lo registrado en otro dispositivo llega al sincronizar y no se repite', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const cloud = nube()
  const a = dispositivoFalso({ servidor, cloud, id: 'disp-1' })
  const b = dispositivoFalso({ servidor, cloud, id: 'disp-2' })
  assert.equal((await a.motor.registrar(cobroDe())).resultado, 'registrado')
  const r = await b.motor.registrar(cobroDe(), { forzar: true })
  assert.deepEqual(r, { resultado: 'ya_registrado', avisado: true })
  assert.equal(b.registros, 0)
  assert.equal(cloud.stock.get('p1'), 9)
})

test('registrar: sin conexión o si falla la sincronización no se registra y queda pendiente', async () => {
  for (const sincronizar of [async () => false, async () => { throw new Error('se cortó') }, async () => undefined]) {
    const servidor = servidorDeCobros([cobroDe()])
    const d = dispositivoFalso({ servidor, sincronizar })
    assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_conexion' })
    assert.deepEqual(servidor.llamadas, [])
    assert.equal(d.registros, 0)
  }
})

test('registrar: sin caja abierta no toma el cobro y queda pendiente', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor, sesiones: [{ id: 's1', closedAt: 'x' }] })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_caja' })
  assert.deepEqual(servidor.llamadas, [])
  d.sesiones.push({ id: 's2' })
  const r = await d.motor.registrar(cobroDe())
  assert.equal(r.resultado, 'registrado')
  assert.ok(d.movements.every((m) => m.sessionId === 's2'))
})

test('registrar: si tomar dice que no, no registra (sin_permiso)', async () => {
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-9' })])
  const d = dispositivoFalso({ servidor })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_permiso' })
  assert.deepEqual(await d.motor.registrar(cobroDe(), { forzar: true }), { resultado: 'sin_permiso' })
  assert.equal(d.registros, 0)
})

test('registrar: forzar solo cuando se pide', async () => {
  const servidor = servidorDeCobros([cobroDe({ dispositivo: 'disp-9', tardio: true })])
  const d = dispositivoFalso({ servidor })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_permiso' })
  assert.equal(servidor.llamadas[0][1].forzar, false)
  assert.equal((await d.motor.registrar(cobroDe(), { forzar: true })).resultado, 'registrado')
  assert.equal(servidor.llamadas[1][1].forzar, true)
  assert.equal(d.registros, 1)
})

test('registrar: tomar sin red da sin_conexion; con error del servidor da error con el detalle', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  servidor.fallar((accion) => (accion === 'tomar' ? { red: true } : null))
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_conexion' })
  servidor.fallar((accion) => (accion === 'tomar' ? { status: 500, cuerpo: { error: 'Algo falló en el servidor.' } } : null))
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'error', status: 500, error: 'Algo falló en el servidor.' })
  servidor.fallar((accion) => (accion === 'tomar' ? { status: 404, cuerpo: 'Not found' } : null))
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'error', status: 404, error: null })
  servidor.fallar(() => { throw new Error('se cayó') })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_conexion' })
  assert.equal(d.registros, 0)
})

test('registrar: la comprobación y el registro local van en un mismo paso, sin esperas', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  let ultima = null, registros = 0
  const movements = [], sesiones = [{ id: 's1' }]
  const marcar = () => { const m = { corrio: false }; queueMicrotask(() => { m.corrio = true }); ultima = m }
  const motor = crearRegistro({
    sincronizar: async () => true,
    movimientos: () => { marcar(); return movements },
    sesiones: () => { marcar(); return sesiones },
    servidor: (a, x) => servidor.pedir(a, x),
    dispositivo: () => 'disp-1',
    marca: async () => null,
    ahora: () => 'T',
    registrarLocal(cobro, movs) {
      // lo último que se leyó para decidir no dejó pasar ni un microtask
      assert.equal(ultima.corrio, false)
      movements.push(...movs)
      registros++
    },
  })
  assert.equal((await motor.registrar(cobroDe())).resultado, 'registrado')
  assert.equal(registros, 1)
})

test('registrar: si mientras se tomaba se cerró la caja, no registra; al reabrir termina', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  servidor.fallar((accion) => { if (accion === 'tomar') d.sesiones[0].closedAt = 'x'; return null })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_caja' })
  assert.equal(servidor.filas.get(ID).registra, 'disp-1')
  assert.equal(d.registros, 0)
  servidor.fallar(null)
  d.sesiones.push({ id: 's2' })
  assert.equal((await d.motor.registrar(cobroDe())).resultado, 'registrado')
  assert.equal(d.registros, 1)
})

test('registrar: si mientras se tomaba llegó la venta (otra pestaña), no la repite', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  servidor.fallar((accion) => {
    if (accion === 'tomar') d.movements.push(...movimientosDeCobro(cobroDe(), 'otra'))
    return null
  })
  const r = await d.motor.registrar(cobroDe())
  assert.deepEqual(r, { resultado: 'ya_registrado', avisado: true })
  assert.equal(d.registros, 0)
  assert.deepEqual(d.llamadas, ['sincronizar', 'tomar', 'sincronizar', 'registrado'])
})

test('registrar: si el registro local falla, no queda nada y se puede reintentar', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  d.romperLocal = true
  const r = await d.motor.registrar(cobroDe())
  assert.equal(r.resultado, 'error')
  assert.equal(d.movements.length, 0)
  d.romperLocal = false
  assert.equal((await d.motor.registrar(cobroDe())).resultado, 'registrado')
  assert.equal(d.registros, 1)
  assert.equal(d.stock.get('p1'), 9)
})

test('registrar: si no se pudo guardar en el dispositivo, igual sube y lo dice', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  d.guardado = Promise.reject(new Error('lleno'))
  d.guardado.catch(() => {})
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'registrado', avisado: true, guardado: false })
  assert.ok(d.cloud.movements.has('mp-' + ID + '-0'))
})

test('registrar: si falla la sincronización final o el aviso, queda registrado y el reintento solo avisa', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  let vez = 0
  // segunda sincronización sin red
  const dx = dispositivoFalso({
    servidor, cloud: nube(),
    sincronizar: async () => { vez++; return vez !== 2 },
  })
  assert.deepEqual(await dx.motor.registrar(cobroDe()), { resultado: 'registrado', avisado: false, guardado: true })
  assert.equal(servidor.filas.get(ID).registrado_en, null)
  assert.deepEqual(await dx.motor.registrar(cobroDe()), { resultado: 'ya_registrado', avisado: true })
  assert.equal(dx.registros, 1)

  // aviso sin red
  const s2 = servidorDeCobros([cobroDe()])
  const dy = dispositivoFalso({ servidor: s2 })
  s2.fallar((accion) => (accion === 'registrado' ? { red: true } : null))
  assert.deepEqual(await dy.motor.registrar(cobroDe()), { resultado: 'registrado', avisado: false, guardado: true })
  s2.fallar(null)
  assert.deepEqual(await dy.motor.registrar(cobroDe()), { resultado: 'ya_registrado', avisado: true })
  assert.equal(dy.registros, 1)
})

test('registrar: una falla en cualquier paso, y el reintento, registran una sola vez', async () => {
  const pasos = ['sincronizar1', 'marca', 'tomar', 'registrarLocal', 'sincronizar2', 'registrado']
  for (const paso of pasos) {
    for (const modo of ['falla', 'tira']) {
      const servidor = servidorDeCobros([cobroDe()])
      const d = dispositivoFalso({ servidor })
      let sincros = 0, fallo = false
      const debeFallar = (nombre) => !fallo && nombre === paso && (fallo = true)
      d.motor = crearRegistro({
        async sincronizar() {
          sincros++
          const nombre = 'sincronizar' + (sincros % 2 === 1 ? 1 : 2)
          if (debeFallar(nombre)) { if (modo === 'tira') throw new Error('x'); return false }
          for (const m of d.movements) d.cloud.movements.set(m.id, m)
          return true
        },
        movimientos: () => d.movements,
        sesiones: () => d.sesiones,
        async servidor(accion, datos) {
          if (debeFallar(accion)) { if (modo === 'tira') throw new Error('x'); return { red: true } }
          return servidor.pedir(accion, datos)
        },
        dispositivo: () => 'disp-1',
        ahora: () => 'T',
        async marca(cid) {
          if (debeFallar('marca')) throw new Error('x')
          return d.marcas.get(cid) ?? null
        },
        registrarLocal(cobro, movs, marca) {
          if (debeFallar('registrarLocal')) throw new Error('x')
          d.movements.push(...movs)
          d.marcas.set(cobro.id, marca)
          d.registros++
        },
      })
      const resultados = []
      for (let i = 0; i < 4; i++) {
        sincros = 0
        resultados.push((await d.motor.registrar(cobroDe())).resultado)
      }
      assert.equal(d.registros, 1, `${paso} ${modo}: ${resultados}`)
      assert.equal(servidor.filas.get(ID).registrado_en, 'ya', `${paso} ${modo}: ${resultados}`)
      assert.equal(resultados.at(-1), 'ya_registrado')
    }
  }
})

test('registrar: dos llamadas a la vez en la misma pestaña registran una sola vez', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  const p1 = d.motor.registrar(cobroDe())
  const p2 = d.motor.registrar(cobroDe())
  assert.equal(p1, p2)
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.resultado, 'registrado')
  assert.equal(r2, r1)
  assert.equal(d.registros, 1)
  assert.deepEqual(servidor.llamadas.map(([a]) => a), ['tomar', 'registrado'])
  // terminada la primera, otra llamada solo avisa
  assert.equal((await d.motor.registrar(cobroDe())).resultado, 'ya_registrado')
  assert.equal(d.registros, 1)
})

test('registrar: cobros distintos en la misma pestaña van de a uno', async () => {
  const otro = cobroDe({ id: OTRO_ID })
  const servidor = servidorDeCobros([cobroDe(), otro])
  let adentro = 0, max = 0
  const d = dispositivoFalso({
    servidor,
    async sincronizar() { adentro++; max = Math.max(max, adentro); await tick(); await tick(); adentro--; return true },
  })
  const [a, b] = await Promise.all([d.motor.registrar(cobroDe()), d.motor.registrar(otro)])
  assert.equal(a.resultado, 'registrado')
  assert.equal(b.resultado, 'registrado')
  assert.equal(max, 1)
  assert.equal(d.registros, 2)
})

// Bloqueo entre pestañas como navigator.locks: uno por vez, en orden.
function locksFalsos({ nunca = false } = {}) {
  let cola = Promise.resolve()
  const pedidos = []
  return {
    pedidos,
    request(nombre, opciones, cb) {
      pedidos.push(nombre)
      if (nunca) {
        return new Promise((_, rej) => {
          opciones.signal?.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' })))
        })
      }
      const p = cola.then(() => cb())
      cola = p.then(() => {}, () => {})
      return p
    },
  }
}

test('registrar: dos pestañas del mismo dispositivo a la vez registran una sola vez', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const cloud = nube(), locks = locksFalsos()
  const a = dispositivoFalso({ servidor, cloud, locks })
  const b = dispositivoFalso({ servidor, cloud, locks })
  const [ra, rb] = await Promise.all([a.motor.registrar(cobroDe()), b.motor.registrar(cobroDe())])
  assert.deepEqual([ra.resultado, rb.resultado].sort(), ['registrado', 'ya_registrado'])
  assert.equal(a.registros + b.registros, 1)
  assert.equal(cloud.stock.get('p1'), 9)
  assert.deepEqual(locks.pedidos, ['caja-mp-registro', 'caja-mp-registro'])
})

test('registrar: guarda una marca con la venta, con la hora del registro', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor, reloj: () => 1234 })
  assert.equal((await d.motor.registrar(cobroDe())).resultado, 'registrado')
  assert.deepEqual(d.marcas.get(ID), { ts: 1234 })
})

test('registrar: con marca de otra pestaña y sin la venta en memoria no registra: en_curso y después revisar', async () => {
  const marcas = new Map([[ID, { ts: 1000 }]])
  let ahora = 1000 + 60 * 1000
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-1' })])
  const d = dispositivoFalso({ servidor, marcas, reloj: () => ahora })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'en_curso' })
  assert.deepEqual(await d.motor.registrar(cobroDe(), { forzar: true }), { resultado: 'en_curso' })
  ahora = 1000 + 5 * MIN
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'revisar', marca: 1000 })
  assert.deepEqual(await d.motor.registrar(cobroDe(), { forzar: true }), { resultado: 'revisar', marca: 1000 })
  // true, otro número o texto no saltean la marca
  for (const revisado of [true, 999, '1000', 1001]) {
    assert.deepEqual(await d.motor.registrar(cobroDe(), { revisado }), { resultado: 'revisar', marca: 1000 })
  }
  assert.deepEqual(servidor.llamadas, [])
  assert.equal(d.registros, 0)
  // una persona revisó esa marca y confirma que la venta falta: se registra una vez
  assert.equal((await d.motor.registrar(cobroDe(), { revisado: 1000 })).resultado, 'registrado')
  assert.equal((await d.motor.registrar(cobroDe(), { revisado: 1000 })).resultado, 'ya_registrado')
  assert.equal(d.registros, 1)
  assert.equal(d.marcas.get(ID).ts, ahora)
})

test('registrar: la confirmación vale solo para la marca revisada y si sigue vieja', async () => {
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-1' })])
  let ahora = 1000 + 10 * MIN
  const marcas = new Map([[ID, { ts: 1000 }]])
  const d = dispositivoFalso({ servidor, marcas, reloj: () => ahora })
  // otra pestaña registró después de la revisión: su marca es otra (y reciente)
  marcas.set(ID, { ts: ahora - MIN })
  assert.deepEqual(await d.motor.registrar(cobroDe(), { revisado: 1000 }), { resultado: 'en_curso' })
  // con el tiempo esa también pide revisar, con su propia marca
  ahora += 10 * MIN
  assert.deepEqual(await d.motor.registrar(cobroDe(), { revisado: 1000 }), { resultado: 'revisar', marca: ahora - 11 * MIN })
  // la misma marca, pero de nuevo reciente (reloj atrasado): no pasa
  marcas.set(ID, { ts: 5000 })
  ahora = 5000 + MIN
  assert.deepEqual(await d.motor.registrar(cobroDe(), { revisado: 5000 }), { resultado: 'en_curso' })
  assert.equal(d.registros, 0)
  assert.deepEqual(servidor.llamadas, [])
})

test('registrar: si la marca revisada cambia mientras se tomaba, no registra', async () => {
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-1' })])
  const ahora = 1000 + 10 * MIN
  const marcas = new Map([[ID, { ts: 1000 }]])
  const d = dispositivoFalso({ servidor, marcas, reloj: () => ahora })
  servidor.fallar((accion) => { if (accion === 'tomar') marcas.set(ID, { ts: ahora }); return null })
  assert.deepEqual(await d.motor.registrar(cobroDe(), { revisado: 1000 }), { resultado: 'en_curso' })
  assert.equal(d.registros, 0)
})

test('registrar: dos confirmaciones de la misma marca a la vez registran una sola vez', async () => {
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-1' })])
  const marcas = new Map([[ID, { ts: 1000 }]]), cloud = nube(), locks = locksFalsos()
  const reloj = () => 1000 + 10 * MIN
  const b = dispositivoFalso({ servidor, cloud, marcas, locks, reloj })
  const c = dispositivoFalso({ servidor, cloud, marcas, locks, reloj })
  const [rb, rc] = await Promise.all([b.motor.registrar(cobroDe(), { revisado: 1000 }), c.motor.registrar(cobroDe(), { revisado: 1000 })])
  assert.deepEqual([rb.resultado, rc.resultado].sort(), ['registrado', 'ya_registrado'])
  assert.equal(b.registros + c.registros, 1)
  assert.equal(cloud.stock.get('p1'), 9)
})

test('registrar: si la venta marcada llega con la sincronización, solo avisa', async () => {
  const servidor = servidorDeCobros([cobroDe({ registra: 'disp-1' })])
  const cloud = nube()
  for (const m of movimientosDeCobro(cobroDe(), 'otra')) cloud.movements.set(m.id, m)
  const d = dispositivoFalso({ servidor, cloud, marcas: new Map([[ID, { ts: 0 }]]) })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'ya_registrado', avisado: true })
  assert.equal(d.registros, 0)
})

test('registrar: si la marca aparece mientras se tomaba (sin bloqueo entre pestañas), no registra', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor, reloj: () => 5000 })
  servidor.fallar((accion) => { if (accion === 'tomar') d.marcas.set(ID, { ts: 4000 }); return null })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'en_curso' })
  assert.equal(d.registros, 0)
})

test('registrar: si no se puede leer la marca, no registra', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor, marca: async () => { throw new Error('idb') } })
  const r = await d.motor.registrar(cobroDe())
  assert.equal(r.resultado, 'error')
  assert.deepEqual(servidor.llamadas, [])
  assert.equal(d.registros, 0)
})

test('estadoMarca: reciente en_curso; vieja o sin hora, revisar', () => {
  assert.equal(CobroMP.estadoMarca({ ts: 1000 }, 1000 + 5 * MIN - 1), 'en_curso')
  assert.equal(CobroMP.estadoMarca({ ts: 1000 }, 1000 + 5 * MIN), 'revisar')
  assert.equal(CobroMP.estadoMarca({}, 1000), 'revisar')
  assert.equal(CobroMP.estadoMarca({ ts: 1000 }, 1500, 100), 'revisar')
})

test('registrar: si la otra pestaña no suelta el bloqueo, se avisa en_curso', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor, locks: locksFalsos({ nunca: true }), esperaBloqueo: 30 })
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'en_curso' })
  assert.deepEqual(servidor.llamadas, [])
})

test('registrar: si la API de bloqueos falla, sigue sin ella', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const locks = { request: () => Promise.reject(new Error('SecurityError')) }
  const d = dispositivoFalso({ servidor, locks })
  assert.equal((await d.motor.registrar(cobroDe())).resultado, 'registrado')
})

test('registrar: un cobro mal formado o un dispositivo inválido no llama a nadie', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  for (const malo of [null, {}, cobroDe({ id: 'no-es-uuid' }), cobroDe({ venta: null }),
    cobroDe({ venta: { items: [], pagos: [{ metodo: 'qr', monto: 1, auto: true }] } }),
    cobroDe({ venta: { items: [{ productId: null, name: 'x', precio: 1, cantidad: 1 }], pagos: [] } })]) {
    const r = await d.motor.registrar(malo)
    assert.equal(r.resultado, 'error')
  }
  const e = dispositivoFalso({ servidor, dispositivo: () => 'con espacio' })
  assert.equal((await e.motor.registrar(cobroDe())).resultado, 'error')
  assert.deepEqual(d.llamadas, [])
  assert.deepEqual(e.llamadas, [])
  assert.deepEqual(servidor.llamadas, [])
})

test('registrar: "registrado" que el servidor rechaza deja avisado en false', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor })
  servidor.fallar((accion) => (accion === 'registrado' ? { status: 409, cuerpo: { error: 'no' } } : null))
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'registrado', avisado: false, guardado: true })
})

test('registrar: sin ventas de Mercado Pago no se toca nada (no hay llamadas automáticas)', () => {
  const llamadas = []
  crearRegistro({
    sincronizar: async () => { llamadas.push('s'); return true },
    movimientos: () => [], sesiones: () => [], servidor: async () => { llamadas.push('x') },
    dispositivo: () => 'd', registrarLocal: () => {}, marca: async () => { llamadas.push('m') },
  })
  assert.deepEqual(llamadas, [])
})

test('registrar: sin la dependencia de la marca no registra nada', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const d = dispositivoFalso({ servidor, marca: undefined })
  assert.equal((await d.motor.registrar(cobroDe())).resultado, 'error')
  assert.deepEqual(d.llamadas, [])
})

test('registrar: el cobro de 10 minutos atrás acreditado tarde lo puede registrar con forzar', async () => {
  const c = cobroDe({ acreditado_en: new Date(Date.parse('2026-11-28T12:10:00.000Z') + 3 * MIN).toISOString(), tardio: true })
  assert.equal(registroAutomatico(c, 'disp-1'), false)
  const servidor = servidorDeCobros([c])
  const d = dispositivoFalso({ servidor })
  assert.equal((await d.motor.registrar(c, { forzar: true })).resultado, 'registrado')
})

// ---------------------------------------------------------------------------
// Una sincronización que no responde no traba los registros siguientes
// ---------------------------------------------------------------------------
// dispositivoFalso con la sincronización reemplazable.
function conSincro(servidor) {
  const gancho = {}
  const envolverSync = (f) => { gancho.sincronizar = f; return () => gancho.sincronizar() }
  return { d: dispositivoFalso({ servidor, plazoSync: 20, envolverSync }), gancho }
}
// La sincronización número `cual` no contesta; `soltar` la hace terminar tarde.
function sincroColgada(gancho, cual, { hacer = true } = {}) {
  let n = 0, soltarla = null
  const original = gancho.sincronizar
  gancho.sincronizar = () => {
    if (++n !== cual) return original()
    return new Promise((r) => { soltarla = async () => { r(hacer ? await original() : true) } })
  }
  return { soltar: () => soltarla() }
}

test('registrar: la primera sincronización colgada vence, no registra ni cuando llega tarde, y la cola queda libre', async () => {
  const otro = cobroDe({ id: OTRO_ID })
  const servidor = servidorDeCobros([cobroDe(), otro])
  const { d, gancho } = conSincro(servidor)
  const c = sincroColgada(gancho, 1)
  const primero = d.motor.registrar(cobroDe())
  const segundo = d.motor.registrar(otro)
  assert.deepEqual(await conLimite(primero), { resultado: 'sin_conexion', trabado: true })
  assert.deepEqual(await conLimite(segundo), { resultado: 'registrado', avisado: true, guardado: true })
  const antes = d.llamadas.length
  await c.soltar() // termina tarde y con éxito: nadie la usa
  await tick(); await tick()
  assert.deepEqual(d.llamadas.slice(antes).filter((x) => x !== 'sincronizar'), [], 'no registra ni avisa por su cuenta')
  assert.equal(d.registros, 1)
  assert.ok(!servidor.llamadas.some(([, x]) => x.id === ID), 'del colgado no se pidió nada al servidor')
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'registrado', avisado: true, guardado: true })
  assert.equal(d.registros, 2)
  assert.equal(d.cloud.stock.get('p1'), 8)
})

test('registrar: la subida colgada no avisa "registrado", ni cuando termina tarde; el reintento no duplica', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const { d, gancho } = conSincro(servidor)
  const c = sincroColgada(gancho, 2)
  assert.deepEqual(await conLimite(d.motor.registrar(cobroDe())), { resultado: 'registrado', avisado: false, guardado: true, trabado: true })
  await c.soltar()
  await tick(); await tick()
  assert.ok(!d.llamadas.includes('registrado'), 'la respuesta tardía no avisa')
  assert.equal(servidor.filas.get(ID).registrado_en, null)
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'ya_registrado', avisado: true })
  assert.equal(d.registros, 1)
  assert.equal(d.cloud.movements.size, 1)
  assert.equal(d.cloud.stock.get('p1'), 9)
})

test('registrar: una sincronización que contesta que sigue trabada falla limpio, sin tocar nada', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const { d, gancho } = conSincro(servidor)
  gancho.sincronizar = async () => 'trabada'
  assert.deepEqual(await d.motor.registrar(cobroDe()), { resultado: 'sin_conexion', trabado: true })
  assert.equal(d.registros, 0)
  assert.deepEqual(servidor.llamadas, [])
})

test('registrar: ya cargada mientras se tomaba y la sincronización colgada: no avisa', async () => {
  const servidor = servidorDeCobros([cobroDe()])
  const { d, gancho } = conSincro(servidor)
  const original = servidor.pedir.bind(servidor)
  servidor.pedir = async (a, x) => {
    if (a === 'tomar') d.movements.push(...movimientosDeCobro(cobroDe(), '2026-11-28T12:20:00.000Z', 's1'))
    return original(a, x)
  }
  sincroColgada(gancho, 2, { hacer: false })
  assert.deepEqual(await conLimite(d.motor.registrar(cobroDe())), { resultado: 'ya_registrado', avisado: false, trabado: true })
  assert.ok(!d.llamadas.includes('registrado'))
})
