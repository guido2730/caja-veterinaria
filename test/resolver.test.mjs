// Cobros con Mercado Pago: crear, verificar, cancelar, registrar sin verificar,
// descartar, el aviso (webhook) y el repositorio real.
// Correr con: node --test test/resolver.test.mjs
// No llama a Mercado Pago ni a Supabase: Mercado Pago y la base son de mentira,
// con las mismas garantías que los reales (índice único, updates condicionados,
// idempotencia de las orders).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'

import {
  atenderCobros, atenderWebhook, crearResolver, detalleDeRechazo, formaCobro, normalizarVenta,
} from '../supabase/functions/_shared/resolver.js'
import { atenderConfig } from '../supabase/functions/_shared/conexion.js'
import { servirConSesion, servirWebhook } from '../supabase/functions/_shared/http.js'
import { crearRepo } from '../supabase/functions/_shared/repo.js'
import { armarOrder, ESTADOS_ABIERTOS } from '../supabase/functions/_shared/caja-cobros.js'
import { cifrar } from '../supabase/functions/_shared/seguridad.js'

// Valores inventados para los tests.
const CLAVE = Buffer.alloc(32, 7).toString('base64')
const SECRETO_AVISO = 'secreto-de-aviso-de-prueba'
const ENV = Object.freeze({
  SUPABASE_URL: 'https://proyecto.test',
  SUPABASE_ANON_KEY: 'clave-publica-de-prueba',
  SUPABASE_SERVICE_ROLE_KEY: 'clave-de-servicio-de-prueba',
  MP_CAJA_CLIENT_ID: '123456',
  MP_CAJA_CLIENT_SECRET: 'secreto-de-prueba',
  MP_CAJA_CLAVE_CIFRADO: CLAVE,
  MP_CAJA_WEBHOOK_SECRET: SECRETO_AVISO,
  APP_URL: 'https://app.test/caja/',
})
const AHORA = new Date('2026-11-28T12:00:00.000Z')
const MIN = 60 * 1000
const DIA = 24 * 60 * MIN
const AVISO_SIN_VERIFICAR = 'El cliente todavía podría pagar ese cobro. Revisalo en Mercado Pago antes de cobrar de otra forma.'
const CAMPOS = ['id', 'cuenta', 'via', 'monto', 'estado', 'qr_data', 'venta', 'sesion_id', 'dispositivo',
  'registra', 'registrado_en', 'sin_verificar', 'tardio', 'acreditado_en', 'expira_en']

function conexionDe(cuenta, resto = {}) {
  return {
    cuenta,
    mp_user_id: '999',
    access_token_cifrado: cifrar(`acceso-${cuenta}`, CLAVE),
    refresh_token_cifrado: cifrar(`renovar-${cuenta}`, CLAVE),
    vence_en: new Date(AHORA.getTime() + 100 * DIA).toISOString(),
    requiere_reconectar: false,
    external_pos_id: 'CAJA1',
    pos_nombre: 'Mostrador',
    qr_imagen: null,
    terminal_id: 'T1',
    ...resto,
  }
}

// ---------------------------------------------------------------------------
// Base en memoria: las restricciones de cobro-mp.sql y updates atómicos
// ---------------------------------------------------------------------------
const COBRO_VACIO = Object.freeze({
  estado: 'creando', mp_user_id: null, order_id: null, qr_data: null, venta: null, sesion_id: null,
  dispositivo: null, registra: null, registrado_en: null, sin_verificar: false, tardio: false,
  acreditado_en: null, expira_en: null, created_at: null,
})
const ESTADOS = ['creando', 'pendiente', 'cancelando', 'acreditado', 'cancelado', 'vencido', 'fallido', 'descartado']
const unico = () => Object.assign(new Error('duplicate key'), { code: '23505' })
// Cada operación espera un turno antes de actuar y después es atómica, como
// una sentencia de la base: así las operaciones simultáneas se intercalan.
const turno = () => new Promise((r) => setImmediate(r))

function repoMemoria({ conexiones = [] } = {}) {
  const filas = new Map(conexiones.map((c) => [c.cuenta, { ...c }]))
  const tabla = new Map()
  const copia = (f) => (f ? structuredClone(f) : null)
  const abierto = (c) => ESTADOS_ABIERTOS.includes(c.estado)
  const registrable = (c) => c.registrado_en === null && c.estado !== 'descartado' && (c.estado === 'acreditado' || c.sin_verificar)
  function comprobar(c) {
    assert.match(c.cuenta, /^[a-j]$/)
    assert.ok(['qr', 'point'].includes(c.via))
    assert.ok(ESTADOS.includes(c.estado), `estado ${c.estado}`)
    assert.ok(Number(c.monto) > 0)
    assert.equal(typeof c.sin_verificar, 'boolean')
    assert.equal(typeof c.tardio, 'boolean')
    for (const o of tabla.values()) {
      if (o.id === c.id) continue
      if (abierto(o) && abierto(c) && o.cuenta === c.cuenta && o.via === c.via) throw unico()
      if (c.order_id !== null && o.order_id === c.order_id) throw unico()
    }
  }
  return {
    filas,
    tabla,
    cambios: [],
    async leerConexion(cuenta) { await turno(); return copia(filas.get(cuenta)) },
    async listarConexiones() { await turno(); return [...filas.values()].map(copia) },
    async actualizarConexion(cuenta, cambios, { refreshAnterior, accesoAnterior } = {}) {
      await turno()
      const f = filas.get(cuenta)
      if (!f) return false
      if (refreshAnterior !== undefined && f.refresh_token_cifrado !== refreshAnterior) return false
      if (accesoAnterior !== undefined && f.access_token_cifrado !== accesoAnterior) return false
      Object.assign(f, cambios)
      return true
    },
    async hayCobroAbierto(cuenta) {
      await turno()
      return [...tabla.values()].some((c) => c.cuenta === cuenta && abierto(c))
    },
    async cuentasDeUsuario(mpUserId) {
      await turno()
      return [...filas.values()].filter((f) => f.mp_user_id === mpUserId).map((f) => ({ cuenta: f.cuenta }))
    },
    async crearCobro(fila) {
      await turno()
      const c = { ...COBRO_VACIO, ...structuredClone(fila) }
      try {
        comprobar(c)
      } catch (e) {
        if (e.code === '23505') return null
        throw e
      }
      tabla.set(c.id, c)
      return copia(c)
    },
    async leerCobro(id) { await turno(); return copia(tabla.get(id)) },
    async leerCobroPorOrder(orderId) {
      await turno()
      return copia([...tabla.values()].find((c) => c.order_id === orderId))
    },
    async leerCobroAbierto(cuenta, via) {
      await turno()
      return copia([...tabla.values()].find((c) => c.cuenta === cuenta && c.via === via && abierto(c)))
    },
    async cambiarCobro(id, antes, cambios) {
      await turno()
      const c = tabla.get(id)
      if (!c) return null
      for (const [k, v] of Object.entries(antes)) if (c[k] !== v) return null
      const nuevo = { ...c, ...structuredClone(cambios) }
      comprobar(nuevo)
      tabla.set(id, nuevo)
      this.cambios.push({ id, antes, cambios })
      return copia(nuevo)
    },
    async listarCobrosVisibles() {
      await turno()
      return [...tabla.values()].filter((c) => abierto(c) || registrable(c)).map(copia)
    },
    async listarCobrosDeDispositivo(dispositivo, desde, limite) {
      await turno()
      return [...tabla.values()].filter((c) => c.dispositivo === dispositivo && Date.parse(c.created_at) >= Date.parse(desde))
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)).slice(0, limite).map(copia)
    },
    // Lo mismo que mp_tomar_registro en cobro-mp.sql.
    async tomarRegistro(id, dispositivo, forzar) {
      await turno()
      const c = tabla.get(id)
      if (!dispositivo || !c || !registrable(c)) return false
      const puede = c.registra === dispositivo ||
        (c.registra === null && (forzar === true || (c.dispositivo === dispositivo && !c.tardio)))
      if (!puede) return false
      c.registra = dispositivo
      return true
    },
    async marcarRegistrado(id, ahoraIso) {
      await turno()
      const c = tabla.get(id)
      if (!c || !registrable(c) || c.registra === null) return null
      c.registrado_en = ahoraIso
      return copia(c)
    },
    async descartarCobro(id, dispositivo) {
      await turno()
      const c = tabla.get(id)
      if (!c || c.estado !== 'acreditado' || c.registrado_en !== null || c.sin_verificar) return null
      if (!(c.registra === null || (dispositivo && c.registra === dispositivo))) return null
      c.estado = 'descartado'
      return copia(c)
    },
  }
}

// ---------------------------------------------------------------------------
// Mercado Pago de mentira: orders con idempotencia, consulta y cancelación
// ---------------------------------------------------------------------------
function respuesta([status, data]) {
  return new Response(data === undefined ? '' : JSON.stringify(data), { status })
}

function mpFalso(usuarios) {
  const orders = new Map()
  const claves = new Map()
  const revocados = new Set()
  const sobre = {}
  const llamadas = []
  const busquedas = []
  let n = 0
  const copia = (o) => structuredClone(o)

  function crearOrder(l, usuario) {
    const clave = l.headers['X-Idempotency-Key']
    if (!clave) return [400, { errors: [{ code: 'empty_required_header' }] }]
    const texto = JSON.stringify(l.body)
    const previa = claves.get(clave)
    if (previa) return previa.texto === texto ? [201, copia(orders.get(previa.id))] : [409, { errors: [{ code: 'idempotency_key_already_used' }] }]
    n += 1
    const id = `ORD0${n}ABC`
    const pago = l.body.transactions.payments[0]
    const order = {
      id,
      user_id: Number(usuario),
      type: l.body.type,
      external_reference: l.body.external_reference,
      status: 'created',
      status_detail: 'created',
      ...(l.body.total_amount ? { total_amount: l.body.total_amount } : {}),
      transactions: { payments: [{ id: `PAY0${n}`, amount: pago.amount, status: 'created', status_detail: 'ready_to_process' }] },
      ...(l.body.type === 'qr' ? { type_response: { qr_data: `00020101QR${n}` } } : {}),
    }
    orders.set(id, order)
    claves.set(clave, { texto, id })
    return [201, copia(order)]
  }

  function defecto(l) {
    const usuario = usuarios[l.token]
    if (!usuario || revocados.has(l.token)) return [401, { message: 'unauthorized' }]
    if (l.clave === 'GET /users/me') return [200, { id: Number(usuario) }]
    if (l.clave === 'POST /v1/orders') return crearOrder(l, usuario)
    // Búsqueda (GET /v1/orders): fechas obligatorias, filtra por referencia.
    if (l.clave === 'GET /v1/orders') {
      if (!l.query.get('begin_date') || !l.query.get('end_date')) return [400, { errors: [{ code: 'required_search_params' }] }]
      busquedas.push(Object.fromEntries(l.query))
      const ref = l.query.get('external_reference')
      const data = [...orders.values()]
        .filter((o) => String(o.user_id) === usuario && (!ref || o.external_reference === ref)).map(copia)
      return [200, { data, paging: { total: String(data.length), total_pages: '1', offset: '0', limit: '20' } }]
    }
    const order = orders.get(l.orderId)
    if (!order || String(order.user_id) !== usuario) return [404, { message: 'not found' }]
    if (l.clave === 'GET /v1/orders/:id') return [200, copia(order)]
    if (l.clave === 'POST /v1/orders/:id/cancel') {
      if (order.status === 'created') {
        order.status = 'canceled'
        order.status_detail = 'canceled'
        Object.assign(order.transactions.payments[0], { status: 'canceled', status_detail: 'canceled_by_api' })
        return [200, copia(order)]
      }
      if (order.status === 'at_terminal' && l.headers['x-allow-cancelable-status'] === 'at_terminal') {
        order.transactions.payments[0].status_detail = 'cancellation_requested'
        return [202, copia(order)]
      }
      return [409, { errors: [{ code: 'cannot_cancel_order' }] }]
    }
    throw new Error(`llamada inesperada: ${l.clave}`)
  }

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    assert.equal(u.origin, 'https://api.mercadopago.com')
    const metodo = init.method || 'GET'
    const headers = init.headers || {}
    const orderId = /^\/v1\/orders\/([^/]+)/.exec(u.pathname)?.[1]
    const ruta = orderId ? u.pathname.replace(orderId, ':id') : u.pathname
    const l = {
      metodo, ruta: u.pathname, clave: `${metodo} ${ruta}`, orderId, headers, query: u.searchParams,
      token: (headers.Authorization || '').replace(/^Bearer /, ''),
      body: init.body ? JSON.parse(init.body) : undefined,
    }
    llamadas.push(l)
    const propio = sobre[l.clave]
    const r = propio ? await propio(l, () => defecto(l)) : defecto(l)
    return respuesta(r)
  }

  const cambiar = (id, status, detallePago, extra = {}) => {
    const o = orders.get(id)
    o.status = status
    o.status_detail = status
    Object.assign(o.transactions.payments[0], { status, status_detail: detallePago }, extra)
  }
  return Object.assign(fetchImpl, {
    orders, llamadas, sobre, revocados, busquedas,
    pagar: (id, extra) => cambiar(id, 'processed', 'accredited', extra),
    aTerminal: (id) => cambiar(id, 'at_terminal', 'at_terminal'),
    vencer: (id) => cambiar(id, 'expired', 'expired'),
    fallar: (id) => cambiar(id, 'failed', 'rejected_by_issuer'),
    cancelarEnMp: (id) => cambiar(id, 'canceled', 'canceled_on_terminal'),
    reembolsar: (id) => cambiar(id, 'refunded', 'refunded'),
    de: (clave) => llamadas.filter((l) => l.clave === clave),
  })
}

const caida = () => { throw new TypeError('fetch failed') }

// ---------------------------------------------------------------------------
// Escenario: tres cuentas conectadas, a y b del mismo usuario de Mercado Pago
// ---------------------------------------------------------------------------
function escenario({ conexiones } = {}) {
  const repo = repoMemoria({
    conexiones: conexiones ?? [conexionDe('a'), conexionDe('b'), conexionDe('c', { mp_user_id: '777' })],
  })
  const f = mpFalso({ 'acceso-a': '999', 'acceso-b': '999', 'acceso-c': '777', 'acceso-nuevo': '555' })
  const ctx = { repo, f, ahora: AHORA, reloj: 0 }
  ctx.deps = () => ({ env: ENV, repo, fetchImpl: f, ahora: ctx.ahora, reloj: () => ctx.reloj })
  ctx.cobros = (cuerpo) => atenderCobros(cuerpo, ctx.deps())
  ctx.aviso = (a) => atenderWebhook(a, ctx.deps())
  ctx.pasar = (ms) => { ctx.ahora = new Date(ctx.ahora.getTime() + ms) }
  ctx.fila = (id) => repo.tabla.get(id)
  return ctx
}

const ITEMS = [
  { productId: 'p1', name: 'Alimento', precio: 1000, cantidad: 2 },
  { productId: null, name: 'Consulta', precio: 500.5, cantidad: 1 },
] // total 2500.50
const pedidoQr = (extra = {}) => ({
  accion: 'crear', cuenta: 'a', via: 'qr', items: ITEMS, ajuste: 0, cliente: 'Ana', sesion_id: 'S1', dispositivo: 'disp-1',
  pagos: [{ metodo: 'qr', monto: 2000.5, auto: true, cuenta: 'a' }, { metodo: 'efectivo', monto: 500, cuenta: '' }],
  ...extra,
})
const pedidoPoint = (extra = {}) => pedidoQr({
  via: 'point', pagos: [{ metodo: 'tarjeta', monto: 2500.5, auto: true, cuenta: '' }], ...extra,
})

async function crearQr(ctx, extra) {
  const r = await ctx.cobros(pedidoQr(extra))
  assert.equal(r.status, 201, JSON.stringify(r.cuerpo))
  return r.cuerpo.cobro
}
const orderDe = (ctx, cobro) => ctx.fila(cobro.id).order_id
const accion = (ctx, nombre, cobro, extra = {}) => ctx.cobros({ accion: nombre, id: cobro.id, ...extra })

function sinSecretos(valor) {
  const texto = JSON.stringify(valor)
  for (const prohibido of ['acceso-', 'renovar-', 'token', 'mp_user_id', '999', ENV.MP_CAJA_CLIENT_SECRET, CLAVE]) {
    assert.ok(!texto.includes(prohibido), `la respuesta incluye ${prohibido}`)
  }
}

// ---------------------------------------------------------------------------
// crear
// ---------------------------------------------------------------------------
test('crear: guarda el cobro, pide la order con el id como clave y devuelve la forma del navegador', async () => {
  const ctx = escenario()
  const r = await ctx.cobros(pedidoQr({ monto: 1 }))
  assert.equal(r.status, 201)
  const { cobro } = r.cuerpo
  assert.deepEqual(Object.keys(cobro).sort(), [...CAMPOS].sort())
  sinSecretos(r.cuerpo)
  assert.equal(cobro.estado, 'pendiente')
  assert.equal(cobro.monto, 2000.5) // sale de validarVenta, no del cliente
  assert.equal(cobro.qr_data, '00020101QR1')
  assert.equal(cobro.dispositivo, 'disp-1')
  assert.equal(cobro.sesion_id, 'S1')
  assert.equal(cobro.expira_en, new Date(AHORA.getTime() + 10 * MIN).toISOString())

  const [pedido] = ctx.f.de('POST /v1/orders')
  assert.equal(pedido.headers['X-Idempotency-Key'], cobro.id)
  assert.equal(pedido.token, 'acceso-a')
  assert.deepEqual(pedido.body, armarOrder({ cobroId: cobro.id, via: 'qr', monto: 2000.5, externalPosId: 'CAJA1' }))

  const fila = ctx.fila(cobro.id)
  assert.equal(fila.mp_user_id, '999')
  assert.equal(fila.order_id, 'ORD01ABC')
  assert.deepEqual(fila.venta, {
    items: [
      { productId: 'p1', name: 'Alimento', precio: 1000, cantidad: 2 },
      { productId: null, name: 'Consulta', precio: 500.5, cantidad: 1 },
    ],
    ajuste: 0,
    cliente: 'Ana',
    pagos: [
      { metodo: 'qr', monto: 2000.5, auto: true, cuenta: 'a' },
      { metodo: 'efectivo', monto: 500, auto: false, cuenta: '' },
    ],
  })
})

test('crear: Point usa el posnet de la cuenta y el pago automático queda en la cuenta del cobro', async () => {
  const ctx = escenario()
  const r = await ctx.cobros(pedidoPoint())
  assert.equal(r.status, 201)
  const [pedido] = ctx.f.de('POST /v1/orders')
  assert.deepEqual(pedido.body.config, { point: { terminal_id: 'T1' } })
  assert.equal(pedido.body.transactions.payments[0].amount, '2500.50')
  assert.equal(r.cuerpo.cobro.qr_data, null)
  assert.equal(ctx.fila(r.cuerpo.cobro.id).venta.pagos[0].cuenta, 'a')
})

test('crear: valida estricto antes de pedir plata', async () => {
  const conItem = (cambio) => ({ items: [{ ...ITEMS[0], ...cambio }, ITEMS[1]] })
  const conPago = (cambio) => ({ pagos: [{ metodo: 'qr', monto: 2000.5, auto: true, cuenta: 'a', ...cambio }, { metodo: 'efectivo', monto: 500, cuenta: '' }] })
  const malos = [
    { cuenta: 'k' }, { cuenta: undefined }, { via: 'efectivo' },
    { items: [] }, { items: 'x' }, { items: Array.from({ length: 201 }, () => ITEMS[1]) },
    conItem({ cantidad: '2' }), conItem({ cantidad: 2.5 }), conItem({ cantidad: true }), conItem({ cantidad: 0 }),
    conItem({ cantidad: -1 }), conItem({ cantidad: 2.0000001 }),
    conItem({ precio: null }), conItem({ precio: '1000' }), conItem({ precio: Number.NaN }),
    conItem({ precio: Number.POSITIVE_INFINITY }), conItem({ precio: 1000.005 }), conItem({ precio: -1 }),
    conItem({ name: '' }), conItem({ name: '   ' }), conItem({ name: 'x'.repeat(201) }), conItem({ name: 5 }),
    conItem({ productId: 7 }), conItem({ productId: '' }),
    conPago({ monto: 0 }), conPago({ monto: '2000.5' }), conPago({ monto: Number.NaN }), conPago({ monto: -5 }),
    conPago({ monto: 0.004 }), conPago({ auto: 'true' }), conPago({ metodo: 'cheque' }),
    conPago({ cuenta: 'b' }), conPago({ cuenta: 'k' }), conPago({ metodo: 'tarjeta' }),
    { pagos: [{ metodo: 'qr', monto: 2500.5, auto: true, cuenta: 'a' }, { metodo: 'qr', monto: 0.01, auto: true, cuenta: 'a' }] },
    { pagos: [{ metodo: 'qr', monto: 2000, auto: true, cuenta: 'a' }] }, // no suma el total
    { pagos: Array.from({ length: 11 }, () => ({ metodo: 'efectivo', monto: 1, cuenta: '' })) },
    { ajuste: Number.NaN }, { ajuste: '5' }, { ajuste: Number.POSITIVE_INFINITY },
    { cliente: 'x'.repeat(201) }, { cliente: 4 },
    { sesion_id: '' }, { sesion_id: undefined }, { sesion_id: 'x'.repeat(101) },
    { dispositivo: '' }, { dispositivo: 'con espacio' }, { dispositivo: 'x'.repeat(65) }, { dispositivo: 'a,b' },
  ]
  const ctx = escenario()
  for (const cambio of malos) {
    const r = await ctx.cobros(pedidoQr(cambio))
    assert.equal(r.status, 400, JSON.stringify(cambio))
    assert.ok(r.cuerpo.error)
  }
  assert.equal(ctx.repo.tabla.size, 0)
  assert.equal(ctx.f.llamadas.length, 0)
})

test('normalizarVenta: el importe del pago se redondea al centavo y se ignoran campos de más', () => {
  const v = normalizarVenta(pedidoQr({
    pagos: [{ metodo: 'qr', monto: 2000.504, auto: true, cuenta: '', extra: 1 }, { metodo: 'efectivo', monto: 499.996, cuenta: '' }],
    items: [{ ...ITEMS[0], precio: 1000.1 + 0.2 - 0.3, otro: 'x' }, ITEMS[1]],
    ajuste: undefined, cliente: undefined,
  }))
  assert.equal(v.error, undefined)
  assert.deepEqual(v.venta.pagos, [
    { metodo: 'qr', monto: 2000.5, auto: true, cuenta: 'a' },
    { metodo: 'efectivo', monto: 500, auto: false, cuenta: '' },
  ])
  assert.deepEqual(v.venta.items[0], { productId: 'p1', name: 'Alimento', precio: 1000, cantidad: 2 })
  assert.equal(v.venta.ajuste, 0)
  assert.equal(v.venta.cliente, '')
})

test('crear: con un cobro abierto en esa cuenta y vía responde 409 con el existente', async () => {
  const ctx = escenario()
  const primero = await crearQr(ctx)
  const otro = await ctx.cobros(pedidoQr({ dispositivo: 'disp-2' }))
  assert.equal(otro.status, 409)
  assert.equal(otro.cuerpo.cobro.id, primero.id)
  assert.ok(otro.cuerpo.error)
  assert.equal(ctx.f.de('POST /v1/orders').length, 1)
  assert.equal(ctx.repo.tabla.size, 1)

  // Otra vía u otra cuenta sí.
  assert.equal((await ctx.cobros(pedidoPoint())).status, 201)
  assert.equal((await ctx.cobros(pedidoQr({ cuenta: 'b', pagos: [{ metodo: 'qr', monto: 2000.5, auto: true, cuenta: 'b' }, { metodo: 'efectivo', monto: 500, cuenta: '' }] }))).status, 201)
})

test('crear: dos pedidos simultáneos crean un solo cobro y una sola order', async () => {
  const ctx = escenario()
  const rs = await Promise.all([ctx.cobros(pedidoQr()), ctx.cobros(pedidoQr({ dispositivo: 'disp-2' }))])
  assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409])
  assert.equal(ctx.repo.tabla.size, 1)
  assert.equal(ctx.f.orders.size, 1)
})

test('crear: si Mercado Pago lo rechaza queda fallido y libera el lugar', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = () => [404, { errors: [{ code: 'pos_not_found' }] }]
  const r = await ctx.cobros(pedidoQr())
  assert.equal(r.status, 502)
  assert.equal(r.cuerpo.cobro.estado, 'fallido')
  assert.ok(r.cuerpo.error)
  assert.match(r.cuerpo.error, /Mercado Pago, código 404: pos_not_found/, 'dice qué respondió Mercado Pago')
  delete ctx.f.sobre['POST /v1/orders']
  assert.equal((await ctx.cobros(pedidoQr())).status, 201)
})

test('detalleDeRechazo: solo código y mensajes cortos y limpios de la respuesta de error de Mercado Pago', () => {
  assert.equal(detalleDeRechazo(400, { errors: [{ code: 'invalid_terminal', message: 'Terminal not found' }] }),
    ' (Mercado Pago, código 400: invalid_terminal · Terminal not found)')
  assert.equal(detalleDeRechazo(403, { message: 'forbidden', error: 'forbidden', cause: [{ code: 123, description: 'Sin permiso' }] }),
    ' (Mercado Pago, código 403: 123 · Sin permiso · forbidden)')
  assert.equal(detalleDeRechazo(500, null), ' (Mercado Pago, código 500)')
  // el nombre de la propiedad que no se aceptó, sin su valor
  assert.equal(detalleDeRechazo(400, { errors: [{ code: 'property_value', message: 'Invalid value for property', details: ['config.point.terminal_id', { field: 'expiration_time', value: 'PT10M' }] }] }),
    ' (Mercado Pago, código 400: property_value · Invalid value for property · config.point.terminal_id · expiration_time)')
  assert.equal(detalleDeRechazo(undefined, 'texto'), ' (Mercado Pago, código ?)')
  // lo raro se descarta, el largo se corta y hay un máximo de partes
  const sucio = detalleDeRechazo(400, { errors: [{ code: '<b>x</b>"@;', message: 'a'.repeat(500) }, { code: 'c1' }, { code: 'c2' }, { code: 'c3' }] })
  assert.ok(!/[<>"@]/.test(sucio))
  assert.ok(sucio.length < 400)
  assert.ok(sucio.split(' · ').length <= 5)
  // nunca objetos anidados ni el pedido
  assert.equal(detalleDeRechazo(400, { errors: [{ code: { secreto: 'abc' }, message: ['x'] }], token: 'secreto' }), ' (Mercado Pago, código 400)')
})

test('crear: si Mercado Pago no responde queda creando, y verificar repite el mismo pedido con la misma clave', async () => {
  const ctx = escenario()
  // La order se crea, pero la respuesta se pierde.
  ctx.f.sobre['POST /v1/orders'] = (_l, seguir) => { seguir(); throw new TypeError('fetch failed') }
  const r = await ctx.cobros(pedidoQr())
  assert.equal(r.status, 201)
  assert.equal(r.cuerpo.cobro.estado, 'creando')
  assert.ok(r.cuerpo.aviso)
  delete ctx.f.sobre['POST /v1/orders']

  const v = await accion(ctx, 'verificar', r.cuerpo.cobro)
  assert.equal(v.status, 200)
  assert.equal(v.cuerpo.cobro.estado, 'pendiente')
  const [a, b] = ctx.f.de('POST /v1/orders')
  assert.deepEqual(b.body, a.body)
  assert.equal(b.headers['X-Idempotency-Key'], a.headers['X-Idempotency-Key'])
  assert.equal(ctx.f.orders.size, 1)
  assert.equal(ctx.fila(r.cuerpo.cobro.id).order_id, 'ORD01ABC')
})

test('crear: un 429, 408 o 5xx no lo dan por fallido; en el primer pedido un 409 sí', async () => {
  for (const [status, estado] of [[429, 'creando'], [408, 'creando'], [500, 'creando'], [503, 'creando'], [409, 'fallido']]) {
    const ctx = escenario()
    ctx.f.sobre['POST /v1/orders'] = () => [status, {}]
    const r = await ctx.cobros(pedidoQr())
    assert.equal(r.cuerpo.cobro.estado, estado, String(status))
  }
})

test('verificar: en el reintento, un 401 o un 409 no lo dan por fallido (la order pudo crearse antes)', async () => {
  for (const [status, estado] of [[401, 'creando'], [409, 'creando'], [403, 'creando'], [400, 'fallido'], [404, 'fallido']]) {
    const ctx = escenario()
    ctx.f.sobre['POST /v1/orders'] = caida
    const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
    ctx.f.sobre['POST /v1/orders'] = () => [status, {}]
    const r = await accion(ctx, 'verificar', cobro)
    assert.equal(r.cuerpo.cobro.estado, estado, String(status))
  }
})

test('crear: sin conexión, reconectar, sin caja o sin posnet no guarda nada', async () => {
  const casos = [
    [[], pedidoQr(), 'sin_conexion'],
    [[conexionDe('a', { requiere_reconectar: true })], pedidoQr(), 'reconectar'],
    [[conexionDe('a', { external_pos_id: null })], pedidoQr(), undefined],
    [[conexionDe('a', { terminal_id: null })], pedidoPoint(), undefined],
  ]
  for (const [conexiones, pedido, codigo] of casos) {
    const ctx = escenario({ conexiones })
    const r = await ctx.cobros(pedido)
    assert.equal(r.status, 409)
    assert.equal(r.cuerpo.codigo, codigo)
    assert.ok(r.cuerpo.error)
    assert.equal(ctx.repo.tabla.size, 0)
    assert.equal(ctx.f.de('POST /v1/orders').length, 0)
  }
})

test('crear: un 401 confirma la revocación y pide reconectar', async () => {
  const ctx = escenario()
  ctx.f.revocados.add('acceso-a')
  const r = await ctx.cobros(pedidoQr())
  assert.equal(r.status, 409)
  assert.equal(r.cuerpo.codigo, 'reconectar')
  assert.equal(r.cuerpo.cobro.estado, 'fallido')
  assert.equal(ctx.f.de('GET /users/me').length, 1)
  assert.equal(ctx.repo.filas.get('a').requiere_reconectar, true)
})

// ---------------------------------------------------------------------------
// verificar
// ---------------------------------------------------------------------------
test('verificar: solo processed/accredited con el mismo importe y referencia acredita', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'pendiente')
  ctx.f.aTerminal(orderDe(ctx, cobro))
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'pendiente')

  ctx.f.pagar(orderDe(ctx, cobro))
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(r.cuerpo.cobro.acreditado_en, AHORA.toISOString())
  assert.equal(r.cuerpo.cobro.tardio, false)
  assert.equal(r.cuerpo.cobro.registra, null)
  assert.equal(ctx.f.de('GET /v1/orders/:id').at(-1).token, 'acceso-a')
})

test('verificar: otro importe u otra referencia no acreditan', async () => {
  for (const cambio of [
    (o) => { o.total_amount = '2000.49' },
    (o) => { o.external_reference = '00000000-0000-4000-8000-000000000000' },
    (o) => { o.user_id = 555 },
  ]) {
    const ctx = escenario()
    const cobro = await crearQr(ctx)
    const id = orderDe(ctx, cobro)
    ctx.f.pagar(id)
    cambio(ctx.f.orders.get(id))
    const r = await accion(ctx, 'verificar', cobro)
    assert.equal(r.cuerpo.cobro.estado, 'pendiente')
    assert.ok(r.cuerpo.error)
    assert.equal(ctx.fila(cobro.id).acreditado_en, null)
  }
})

test('verificar: aplica cancelado, vencido y fallido a un cobro abierto', async () => {
  for (const [hacer, estado] of [['cancelarEnMp', 'cancelado'], ['vencer', 'vencido'], ['fallar', 'fallido']]) {
    const ctx = escenario()
    const cobro = await crearQr(ctx)
    ctx.f[hacer](orderDe(ctx, cobro))
    assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, estado)
    // El lugar queda libre.
    assert.equal((await ctx.cobros(pedidoQr())).status, 201, estado)
  }
})

test('verificar: cancelado, vencido o fallido que se paga después queda acreditado y tardío, sin dispositivo', async () => {
  for (const hacer of ['cancelarEnMp', 'vencer', 'fallar']) {
    const ctx = escenario()
    const cobro = await crearQr(ctx)
    const id = orderDe(ctx, cobro)
    ctx.f[hacer](id)
    await accion(ctx, 'verificar', cobro)
    ctx.f.pagar(id)
    const r = await accion(ctx, 'verificar', cobro)
    assert.equal(r.cuerpo.cobro.estado, 'acreditado', hacer)
    assert.equal(r.cuerpo.cobro.tardio, true)
    assert.equal(r.cuerpo.cobro.registra, null)
    assert.equal(r.cuerpo.cobro.registrado_en, null)
    // El que lo creó no lo toma solo: hace falta "Registrar acá".
    assert.deepEqual((await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: false })).cuerpo, { ok: false })
    assert.deepEqual((await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: true })).cuerpo, { ok: true })
  }
})

test('verificar: un cobro sin verificar que se paga después no es tardío y conserva quién lo registró', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  const sv = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(sv.cuerpo.cobro.sin_verificar, true)
  await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: false })
  await ctx.cobros({ accion: 'registrado', id: cobro.id, dispositivo: 'disp-1' })
  const antes = ctx.fila(cobro.id)

  ctx.f.pagar(id)
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(r.cuerpo.cobro.tardio, false)
  assert.equal(r.cuerpo.cobro.sin_verificar, true)
  assert.equal(r.cuerpo.cobro.registra, 'disp-1')
  assert.equal(r.cuerpo.cobro.registrado_en, antes.registrado_en)
})

test('verificar: descartado sigue descartado y acreditado nunca vuelve atrás', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  ctx.f.pagar(id)
  await accion(ctx, 'verificar', cobro)
  ctx.f.reembolsar(id)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'acreditado')
  assert.equal((await accion(ctx, 'descartar', cobro)).cuerpo.cobro.estado, 'descartado')
  ctx.f.pagar(id)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'descartado')
})

test('verificar: dos a la vez acreditan una sola vez', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, cobro))
  const rs = await Promise.all([accion(ctx, 'verificar', cobro), accion(ctx, 'verificar', cobro), ctx.aviso(aviso(orderDe(ctx, cobro)))])
  assert.ok(rs.slice(0, 2).every((r) => r.cuerpo.cobro.estado === 'acreditado'))
  assert.equal(rs[2].status, 200)
  const aAcreditado = ctx.repo.cambios.filter((c) => c.id === cobro.id && c.cambios.estado === 'acreditado')
  assert.equal(aAcreditado.length, 1)
})

test('verificar: con reconectar el cobro conserva su estado y sin_verificar igual funciona', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.repo.filas.get('a').requiere_reconectar = true
  const v = await accion(ctx, 'verificar', cobro)
  assert.equal(v.status, 409)
  assert.equal(v.cuerpo.codigo, 'reconectar')
  assert.equal(v.cuerpo.cobro.estado, 'pendiente')
  assert.equal(ctx.fila(cobro.id).estado, 'pendiente')

  const sv = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(sv.status, 200)
  assert.equal(sv.cuerpo.cobro.estado, 'cancelado')
  assert.equal(sv.cuerpo.cobro.sin_verificar, true)
  assert.equal(sv.cuerpo.aviso, AVISO_SIN_VERIFICAR)
})

test('verificar: usa el token de la cuenta del cobro aunque el pedido nombre otra', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, cobro))
  const r = await ctx.cobros({ accion: 'verificar', id: cobro.id, cuenta: 'b' })
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(r.cuerpo.cobro.cuenta, 'a')
  assert.ok(ctx.f.llamadas.every((l) => l.token === 'acceso-a'))
})

test('verificar: si la cuenta se conectó con otro usuario de Mercado Pago no acepta nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, cobro))
  Object.assign(ctx.repo.filas.get('a'), { mp_user_id: '555', access_token_cifrado: cifrar('acceso-nuevo', CLAVE) })
  const antes = ctx.f.llamadas.length
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.status, 409)
  assert.ok(r.cuerpo.error)
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
  assert.equal(ctx.f.llamadas.length, antes)
})

test('verificar: un 401 confirma la revocación y no cambia el cobro', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.revocados.add('acceso-a')
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.cuerpo.codigo, 'reconectar')
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
})

test('verificar: si Mercado Pago no responde no cambia nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.sobre['GET /v1/orders/:id'] = caida
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.status, 502)
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
})

test('creando sin order: no se repite pasado el vencimiento y se libera solo cuando ninguna order puede seguir viva', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = caida
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  delete ctx.f.sobre['POST /v1/orders']
  const pedidos = () => ctx.f.de('POST /v1/orders').length

  ctx.pasar(10 * MIN + 1000) // pasó expira_en: no se pide otra order
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'creando')
  ctx.pasar(14 * MIN) // todavía podría haber una order viva
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'creando')
  assert.equal((await ctx.cobros(pedidoQr())).status, 409)
  ctx.pasar(2 * MIN)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'vencido')
  assert.equal(pedidos(), 1)
  // Un cobro nuevo ya entra.
  assert.equal((await ctx.cobros(pedidoQr())).status, 201)
})

test('creando sin order vencido hace rato: un cobro nuevo lo libera en vez de quedar bloqueado', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = caida
  const viejo = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  delete ctx.f.sobre['POST /v1/orders']
  ctx.pasar(30 * MIN)
  const r = await ctx.cobros(pedidoQr())
  assert.equal(r.status, 201)
  assert.equal(ctx.fila(viejo.id).estado, 'vencido')
})

test('creando liberado: si después llega el pago por el aviso, queda acreditado y tardío', async () => {
  const ctx = escenario()
  // La order se creó pero la respuesta nunca llegó, y la búsqueda no está disponible.
  ctx.f.sobre['POST /v1/orders'] = (_l, seguir) => { seguir(); throw new TypeError('fetch failed') }
  ctx.f.sobre['GET /v1/orders'] = () => [405, {}]
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  ctx.pasar(30 * MIN)
  await accion(ctx, 'verificar', cobro)
  assert.equal(ctx.fila(cobro.id).estado, 'vencido')

  const [orderId] = ctx.f.orders.keys()
  ctx.f.pagar(orderId)
  const r = await ctx.aviso(aviso(orderId))
  assert.equal(r.status, 200)
  const fila = ctx.fila(cobro.id)
  assert.equal(fila.order_id, orderId)
  assert.equal(fila.estado, 'acreditado')
  assert.equal(fila.tardio, true)
})

// ---------------------------------------------------------------------------
// cancelar
// ---------------------------------------------------------------------------
test('cancelar: un QR sin tomar se cancela', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal(ctx.f.de('POST /v1/orders/:id/cancel')[0].token, 'acceso-a')
})

test('cancelar: con la order en el posnet manda el encabezado, queda cancelando y después cancelado', async () => {
  const ctx = escenario()
  const cobro = (await ctx.cobros(pedidoPoint())).cuerpo.cobro
  const id = orderDe(ctx, cobro)
  ctx.f.aTerminal(id)
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'cancelando')
  assert.equal(ctx.f.de('POST /v1/orders/:id/cancel')[0].headers['x-allow-cancelable-status'], 'at_terminal')
  // Mientras tanto sigue ocupando el lugar.
  assert.equal((await ctx.cobros(pedidoPoint())).status, 409)
  ctx.f.cancelarEnMp(id)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'cancelado')
})

test('cancelar: si ya se pagó, queda acreditado', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, cobro))
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
})

test('cancelar: si Mercado Pago no responde no cambia nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.sobre['POST /v1/orders/:id/cancel'] = caida
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.status, 502)
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
})

test('cancelar: un creando sin order todavía vigente repite el pedido para conocer la order y la cancela', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = (_l, seguir) => { seguir(); throw new TypeError('fetch failed') }
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  delete ctx.f.sobre['POST /v1/orders']
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal(ctx.f.orders.size, 1)
  assert.equal([...ctx.f.orders.values()][0].status, 'canceled')
})

// ---------------------------------------------------------------------------
// sin verificar
// ---------------------------------------------------------------------------
test('sin_verificar: cancela primero y queda cancelado sin verificar, sin aviso', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const r = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal(r.cuerpo.cobro.sin_verificar, true)
  assert.equal(r.cuerpo.aviso, undefined)
  assert.equal(ctx.f.de('POST /v1/orders/:id/cancel').length, 1)
  // Lo registra el que lo creó.
  assert.deepEqual((await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: false })).cuerpo, { ok: true })
})

test('sin_verificar: si Mercado Pago no responde lo deja cancelado sin verificar con el aviso', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.sobre['POST /v1/orders/:id/cancel'] = caida
  const r = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal(r.cuerpo.cobro.sin_verificar, true)
  assert.equal(r.cuerpo.aviso, AVISO_SIN_VERIFICAR)
})

test('sin_verificar: si resultó pagado queda acreditado', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, cobro))
  const r = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(r.cuerpo.cobro.sin_verificar, false)
})

test('sin_verificar: con la cancelación en curso pide esperar', async () => {
  const ctx = escenario()
  const cobro = (await ctx.cobros(pedidoPoint())).cuerpo.cobro
  ctx.f.aTerminal(orderDe(ctx, cobro))
  const r = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(r.status, 409)
  assert.equal(r.cuerpo.error, 'Esperá a que se confirme la cancelación')
  assert.equal(r.cuerpo.cobro.estado, 'cancelando')
  assert.equal(r.cuerpo.cobro.sin_verificar, false)
})

test('sin_verificar: un creando sin order que no se puede confirmar queda cancelado sin verificar con el aviso', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = caida
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  const r = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal(r.cuerpo.cobro.sin_verificar, true)
  assert.equal(r.cuerpo.aviso, AVISO_SIN_VERIFICAR)
})

test('sin_verificar y la acreditación a la vez: si gana el aviso queda acreditado', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  let soltar
  const espera = new Promise((r) => { soltar = r })
  // La cancelación no responde; mientras tanto el cliente paga y llega el aviso.
  ctx.f.sobre['POST /v1/orders/:id/cancel'] = async () => { await espera; throw new TypeError('fetch failed') }
  const sv = accion(ctx, 'sin_verificar', cobro)
  await new Promise((r) => setTimeout(r, 5))
  ctx.f.pagar(id)
  assert.equal((await ctx.aviso(aviso(id))).status, 200)
  soltar()
  const r = await sv
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(ctx.fila(cobro.id).sin_verificar, false)
  assert.equal(ctx.fila(cobro.id).tardio, false)
})

test('sin_verificar y la acreditación a la vez: si gana sin_verificar, el pago llega como no tardío', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  ctx.f.sobre['POST /v1/orders/:id/cancel'] = caida
  // El aviso lee el cobro todavía pendiente y sin_verificar termina antes de que lo cambie.
  let soltar
  const espera = new Promise((r) => { soltar = r })
  ctx.f.sobre['GET /v1/orders/:id'] = async (_l, seguir) => { await espera; return seguir() }
  ctx.f.pagar(id)
  const avisoEnCurso = ctx.aviso(aviso(id))
  await new Promise((r) => setTimeout(r, 5))
  const sv = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(sv.cuerpo.cobro.estado, 'cancelado')
  soltar()
  assert.equal((await avisoEnCurso).status, 200)
  const fila = ctx.fila(cobro.id)
  assert.equal(fila.estado, 'acreditado')
  assert.equal(fila.sin_verificar, true)
  assert.equal(fila.tardio, false)
})

// ---------------------------------------------------------------------------
// listar, tomar, registrado y descartar
// ---------------------------------------------------------------------------
test('listar: abiertos y los acreditados o sin verificar sin registrar; consulta solo los vencidos hace más de un minuto', async () => {
  const ctx = escenario()
  const qr = await crearQr(ctx)
  const point = (await ctx.cobros(pedidoPoint())).cuerpo.cobro
  const b = await crearQr(ctx, { cuenta: 'b', pagos: [{ metodo: 'qr', monto: 2500.5, auto: true, cuenta: 'b' }] })
  ctx.f.pagar(orderDe(ctx, b))
  await accion(ctx, 'verificar', b)
  const c = await crearQr(ctx, { cuenta: 'c', pagos: [{ metodo: 'qr', monto: 2500.5, auto: true, cuenta: 'c' }] })
  await accion(ctx, 'cancelar', c) // cancelado común: no se lista

  const consultas = () => ctx.f.de('GET /v1/orders/:id').length
  const antes = consultas()
  let r = await ctx.cobros({ accion: 'listar' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.cuerpo.cobros.map((x) => x.id).sort(), [qr.id, point.id, b.id].sort())
  assert.equal(consultas(), antes)
  sinSecretos(r.cuerpo)

  ctx.pasar(11 * MIN) // justo un minuto pasado expira_en: todavía no consulta
  await ctx.cobros({ accion: 'listar' })
  assert.equal(consultas(), antes)
  ctx.pasar(1000) // más de un minuto
  ctx.f.vencer(orderDe(ctx, point))
  r = await ctx.cobros({ accion: 'listar' })
  assert.equal(consultas(), antes + 2)
  assert.deepEqual(r.cuerpo.cobros.map((x) => x.id).sort(), [qr.id, b.id].sort())

  // Registrado o descartado ya no aparece.
  await ctx.cobros({ accion: 'tomar', id: b.id, dispositivo: 'disp-1', forzar: false })
  await ctx.cobros({ accion: 'registrado', id: b.id, dispositivo: 'disp-1' })
  r = await ctx.cobros({ accion: 'listar' })
  assert.deepEqual(r.cuerpo.cobros.map((x) => x.id), [qr.id])
})

test('listar con dispositivo: además trae los cobros propios recientes en cualquier estado, con la misma forma', async () => {
  const ctx = escenario()
  const registrado = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, registrado))
  await accion(ctx, 'verificar', registrado)
  await ctx.cobros({ accion: 'tomar', id: registrado.id, dispositivo: 'disp-1', forzar: false })
  await ctx.cobros({ accion: 'registrado', id: registrado.id, dispositivo: 'disp-1' })
  const cancelado = await crearQr(ctx)
  await accion(ctx, 'cancelar', cancelado)
  const descartado = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, descartado))
  await accion(ctx, 'verificar', descartado)
  await ctx.cobros({ accion: 'descartar', id: descartado.id, dispositivo: 'disp-1' })
  const abierto = await crearQr(ctx)
  const ajeno = (await ctx.cobros({ ...pedidoPoint(), dispositivo: 'disp-2' })).cuerpo.cobro

  const r = await ctx.cobros({ accion: 'listar', dispositivo: 'disp-1' })
  assert.equal(r.status, 200)
  assert.deepEqual(r.cuerpo.cobros.map((x) => x.id).sort(), [abierto.id, ajeno.id].sort(), '`cobros` sigue igual')
  assert.deepEqual(r.cuerpo.propios.map((x) => x.id).sort(), [registrado.id, cancelado.id, descartado.id, abierto.id].sort())
  const por = Object.fromEntries(r.cuerpo.propios.map((x) => [x.id, x]))
  assert.equal(por[descartado.id].estado, 'descartado')
  assert.ok(por[registrado.id].registrado_en)
  assert.deepEqual(Object.keys(por[abierto.id]).sort(), Object.keys(r.cuerpo.cobros[0]).sort())
  sinSecretos(r.cuerpo)
  assert.equal(Date.parse(r.cuerpo.ahora) - Date.parse(r.cuerpo.propios_desde), 7 * DIA)
})

test('listar sin dispositivo trae los cobros y la hora del servidor, sin propios; con uno inválido, 400', async () => {
  const ctx = escenario()
  await crearQr(ctx)
  for (const pedido of [{ accion: 'listar' }, { accion: 'listar', dispositivo: null }]) {
    const r = await ctx.cobros(pedido)
    assert.deepEqual(Object.keys(r.cuerpo), ['cobros', 'ahora'])
    assert.ok(Number.isFinite(Date.parse(r.cuerpo.ahora)))
    // la misma hora con la que se calculó el vencimiento
    assert.ok(Date.parse(r.cuerpo.cobros[0].expira_en) > Date.parse(r.cuerpo.ahora))
  }
  for (const dispositivo of ['', 'a b', 'x,registra.neq.y', 'x'.repeat(65), 5, true, {}]) {
    const r = await ctx.cobros({ accion: 'listar', dispositivo })
    assert.equal(r.status, 400, JSON.stringify(dispositivo))
    assert.equal(r.cuerpo.error, 'No se reconoce el dispositivo.')
  }
})

test('listar: propios cubre 7 días desde su creación, con el reloj del servidor', async () => {
  const ctx = escenario()
  const viejo = await crearQr(ctx)
  assert.equal(ctx.fila(viejo.id).created_at, new Date(ctx.ahora).toISOString())
  await accion(ctx, 'cancelar', viejo)
  ctx.pasar(7 * DIA - MIN)
  let r = await ctx.cobros({ accion: 'listar', dispositivo: 'disp-1' })
  assert.deepEqual(r.cuerpo.propios.map((x) => x.id), [viejo.id])
  ctx.pasar(2 * MIN)
  r = await ctx.cobros({ accion: 'listar', dispositivo: 'disp-1' })
  assert.deepEqual(r.cuerpo.propios, [])
})

test('listar: propios trae como mucho los 50 más nuevos y dice hasta dónde llega', async () => {
  const ctx = escenario()
  const base = await crearQr(ctx)
  await accion(ctx, 'cancelar', base)
  const molde = ctx.fila(base.id)
  const t0 = Date.parse(molde.created_at)
  for (let i = 1; i <= 60; i++) {
    const id = `22222222-2222-4222-8222-${String(i).padStart(12, '0')}`
    ctx.repo.tabla.set(id, { ...molde, id, order_id: null, created_at: new Date(t0 + i * 1000).toISOString() })
  }
  ctx.pasar(MIN * 5)
  const r = await ctx.cobros({ accion: 'listar', dispositivo: 'disp-1' })
  assert.equal(r.cuerpo.propios.length, 50)
  assert.equal(r.cuerpo.propios_desde, new Date(t0 + 11 * 1000).toISOString(), 'el más viejo de los devueltos')
})

test('listar: propios muestra el estado después de revisar los vencidos', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.pasar(12 * MIN)
  ctx.f.vencer(orderDe(ctx, cobro))
  const r = await ctx.cobros({ accion: 'listar', dispositivo: 'disp-1' })
  assert.deepEqual(r.cuerpo.cobros, [])
  assert.deepEqual(r.cuerpo.propios.map((x) => [x.id, x.estado]), [[cobro.id, 'vencido']])
})

test('repo: los cobros de un dispositivo, desde una fecha, los más nuevos primero y con tope', async () => {
  const db = clienteFalso({ data: [{ id: '1' }], error: null })
  assert.deepEqual(await crearRepo(db).listarCobrosDeDispositivo('disp-1', '2026-11-21T00:00:00.000Z', 50), [{ id: '1' }])
  assert.deepEqual(db.pasos, [
    ['from', 'mp_cobros'], ['select', '*'], ['eq', 'dispositivo', 'disp-1'], ['gte', 'created_at', '2026-11-21T00:00:00.000Z'],
    ['order', 'created_at', { ascending: false }], ['limit', 50],
  ])
  for (const malo of ['', null, undefined, 'a,b']) {
    await assert.rejects(crearRepo(clienteFalso()).listarCobrosDeDispositivo(malo, 'x', 1))
  }
  const roto = crearRepo(clienteFalso({ data: null, error: { code: '42501', message: 'detalle secreto' } }))
  await assert.rejects(roto.listarCobrosDeDispositivo('d', 'x', 1), (e) => e.message.includes('42501') && !e.message.includes('detalle secreto'))
})

test('tomar: el que lo creó sin forzar, otro solo forzando, y nunca dos', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const tomar = (dispositivo, forzar) => ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo, forzar })
  assert.deepEqual((await tomar('disp-1', false)).cuerpo, { ok: false }) // todavía pendiente
  ctx.f.pagar(orderDe(ctx, cobro))
  await accion(ctx, 'verificar', cobro)
  assert.deepEqual((await tomar('disp-2', false)).cuerpo, { ok: false })
  const [x, y] = await Promise.all([tomar('disp-1', false), tomar('disp-2', true)])
  assert.equal([x, y].filter((r) => r.cuerpo.ok).length, 1)
  for (const malo of [{ dispositivo: '' }, { dispositivo: 'a b' }, { id: 'no-es-uuid' }]) {
    assert.equal((await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'd', forzar: false, ...malo })).status, 400)
  }
})

test('registrado: lo acepta de cualquier dispositivo si el cobro está asignado, y repetirlo no cambia nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.pagar(orderDe(ctx, cobro))
  await accion(ctx, 'verificar', cobro)
  const registrado = (dispositivo) => ctx.cobros({ accion: 'registrado', id: cobro.id, dispositivo })
  assert.equal((await registrado('disp-1')).status, 409) // nadie lo tomó
  await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: false })
  const r = await registrado('disp-2')
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.ok, true)
  const cuando = ctx.fila(cobro.id).registrado_en
  assert.equal(cuando, AHORA.toISOString())
  ctx.pasar(MIN)
  assert.equal((await registrado('disp-1')).status, 200)
  assert.equal(ctx.fila(cobro.id).registrado_en, cuando)
})

test('descartar: solo un acreditado sin registrar, libre o del mismo dispositivo', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const descartar = (dispositivo) => ctx.cobros({ accion: 'descartar', id: cobro.id, ...(dispositivo ? { dispositivo } : {}) })
  assert.equal((await descartar()).status, 409) // pendiente
  ctx.f.pagar(orderDe(ctx, cobro))
  await accion(ctx, 'verificar', cobro)
  await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: false })
  assert.equal((await descartar()).status, 409) // lo tiene disp-1
  assert.equal((await descartar('disp-2')).status, 409)
  assert.equal(ctx.fila(cobro.id).estado, 'acreditado')
  const r = await descartar('disp-1')
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'descartado')
  assert.equal((await descartar('disp-1')).status, 200)
  // Descartado ya no se puede tomar.
  assert.deepEqual((await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: true })).cuerpo, { ok: false })
})

test('descartar: un sin verificar cancelado o uno ya registrado no se descartan', async () => {
  const ctx = escenario()
  const sv = await crearQr(ctx)
  await accion(ctx, 'sin_verificar', sv)
  assert.equal((await ctx.cobros({ accion: 'descartar', id: sv.id })).status, 409)

  const ctx2 = escenario()
  const reg = await crearQr(ctx2)
  ctx2.f.pagar(orderDe(ctx2, reg))
  await accion(ctx2, 'verificar', reg)
  await ctx2.cobros({ accion: 'tomar', id: reg.id, dispositivo: 'disp-1', forzar: false })
  await ctx2.cobros({ accion: 'registrado', id: reg.id, dispositivo: 'disp-1' })
  assert.equal((await ctx2.cobros({ accion: 'descartar', id: reg.id, dispositivo: 'disp-1' })).status, 409)
})

test('cobros: acción desconocida, id inválido o inexistente', async () => {
  const ctx = escenario()
  for (const cuerpo of [null, {}, { accion: 'borrar' }, { accion: 'constructor' }, { accion: 'verificar', id: 'x' }]) {
    assert.equal((await ctx.cobros(cuerpo)).status, 400)
  }
  assert.equal((await ctx.cobros({ accion: 'verificar', id: '00000000-0000-4000-8000-000000000000' })).status, 404)
})

test('formaCobro: nunca lleva tokens, mp_user_id ni order_id', () => {
  const forma = formaCobro({ id: 'x', monto: '10.50', mp_user_id: '999', order_id: 'ORD1', access_token_cifrado: 'z', estado: 'pendiente' })
  assert.deepEqual(Object.keys(forma).sort(), [...CAMPOS].sort())
  assert.equal(forma.monto, 10.5)
})

test('crearResolver: usa las dependencias que recibe', async () => {
  const ctx = escenario()
  const pedidas = []
  const r = crearResolver({
    repo: ctx.repo,
    mp: (token, metodo, ruta, op) => {
      pedidas.push([token, metodo, ruta])
      return Promise.resolve({ ok: true, status: 201, data: { id: 'ORDX', external_reference: op.idempotencia, status: 'created' } })
    },
    tokenDeCuenta: async (cuenta) => ({ token: `t-${cuenta}`, conexion: { ...conexionDe(cuenta) } }),
    confirmarRevocacion: async () => false,
    ahora: () => AHORA,
  })
  const { cobro, status } = await r.crear(pedidoQr())
  assert.equal(status, 201)
  assert.equal(cobro.estado, 'pendiente')
  assert.deepEqual(pedidas, [['t-a', 'POST', '/v1/orders']])
})

// ---------------------------------------------------------------------------
// Aviso (webhook)
// ---------------------------------------------------------------------------
function firmar(dataId, { secreto = SECRETO_AVISO, requestId = 'req-1', ts = '1700000000' } = {}) {
  const v1 = createHmac('sha256', secreto).update(`id:${dataId.toLowerCase()};request-id:${requestId};ts:${ts};`).digest('hex')
  return { 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId }
}
function aviso(dataId, { cuerpo, firma, type = 'order', userId = 999 } = {}) {
  return {
    query: new URLSearchParams({ 'data.id': dataId, type }),
    headers: new Headers(firma ?? firmar(dataId)),
    cuerpo: cuerpo ?? { action: 'order.processed', type: 'order', user_id: userId, data: { id: dataId } },
  }
}

test('aviso: sin firma, con firma inválida o sin secreto da 401 y no toca nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  ctx.f.pagar(id)
  const antes = ctx.f.llamadas.length
  for (const a of [
    aviso(id, { firma: {} }),
    aviso(id, { firma: firmar(id, { secreto: 'otro' }) }),
    aviso(id, { firma: firmar('ORD099') }),
  ]) {
    assert.equal((await ctx.aviso(a)).status, 401)
  }
  const sinSecreto = await atenderWebhook(aviso(id), { ...ctx.deps(), env: { ...ENV, MP_CAJA_WEBHOOK_SECRET: '' } })
  assert.equal(sinSecreto.status, 401)
  assert.equal(ctx.f.llamadas.length, antes)
  assert.equal(ctx.fila(cobro.id).estado, 'pendiente')
})

test('aviso: busca por order, consulta a Mercado Pago y un aviso repetido no cambia nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  // El cuerpo del aviso no alcanza: lo que vale es la consulta.
  assert.equal((await ctx.aviso(aviso(id, { cuerpo: { type: 'order', action: 'order.processed', data: { id }, status: 'processed' } }))).status, 200)
  assert.equal(ctx.fila(cobro.id).estado, 'pendiente')

  ctx.f.pagar(id)
  assert.equal((await ctx.aviso(aviso(id))).status, 200)
  assert.equal(ctx.fila(cobro.id).estado, 'acreditado')
  const cambios = ctx.repo.cambios.length
  assert.equal((await ctx.aviso(aviso(id))).status, 200)
  assert.equal(ctx.repo.cambios.length, cambios)
})

test('aviso: el id sale de la query firmada, no del cuerpo', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  ctx.f.pagar(id)
  const a = aviso(id, { cuerpo: { type: 'order', user_id: 999, data: { id: 'ORD0OTRA' } } })
  assert.equal((await ctx.aviso(a)).status, 200)
  assert.equal(ctx.f.de('GET /v1/orders/:id').at(-1).orderId, id)
  assert.equal(ctx.fila(cobro.id).estado, 'acreditado')
})

test('aviso: una falla transitoria da 500 para que Mercado Pago reintente', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.sobre['GET /v1/orders/:id'] = () => [503, {}]
  assert.equal((await ctx.aviso(aviso(orderDe(ctx, cobro)))).status, 500)
  ctx.f.sobre['GET /v1/orders/:id'] = caida
  assert.equal((await ctx.aviso(aviso(orderDe(ctx, cobro)))).status, 500)
})

test('aviso: una order desconocida se busca con las conexiones de ese usuario y la referencia', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = (_l, seguir) => { seguir(); throw new TypeError('fetch failed') }
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  const [id] = ctx.f.orders.keys()
  ctx.f.pagar(id)
  assert.equal((await ctx.aviso(aviso(id))).status, 200)
  const fila = ctx.fila(cobro.id)
  assert.equal(fila.order_id, id)
  assert.equal(fila.estado, 'acreditado')
  assert.equal(fila.tardio, false)
})

test('aviso: orders ajenas responden 200 sin tocar nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  // Una order de otra app del mismo usuario, con una referencia que no es nuestra.
  ctx.f.orders.set('ORD0AJENA', { id: 'ORD0AJENA', user_id: 999, external_reference: 'venta-123', status: 'processed', transactions: { payments: [{ amount: '1.00', status_detail: 'accredited' }] } })
  assert.equal((await ctx.aviso(aviso('ORD0AJENA'))).status, 200)
  // Una que no existe para ese usuario.
  assert.equal((await ctx.aviso(aviso('ORD0NADA'))).status, 200)
  // Un usuario sin conexiones.
  assert.equal((await ctx.aviso(aviso('ORD0NADA', { userId: 123 }))).status, 200)
  // Otro tipo de aviso.
  assert.equal((await ctx.aviso(aviso(orderDe(ctx, cobro), { type: 'payment', cuerpo: { type: 'payment' } }))).status, 200)
  // Una referencia que apunta a un cobro de otro usuario de Mercado Pago.
  const ajeno = await crearQr(ctx, { cuenta: 'c', pagos: [{ metodo: 'qr', monto: 2500.5, auto: true, cuenta: 'c' }] })
  ctx.f.orders.set('ORD0FALSA', { id: 'ORD0FALSA', user_id: 999, external_reference: ajeno.id, status: 'processed', total_amount: '2500.50', transactions: { payments: [{ amount: '2500.50', status_detail: 'accredited' }] } })
  assert.equal((await ctx.aviso(aviso('ORD0FALSA'))).status, 200)
  assert.equal(ctx.fila(ajeno.id).estado, 'pendiente')
  assert.equal(ctx.fila(cobro.id).estado, 'pendiente')
})

test('aviso: no se pasa del tiempo de Mercado Pago', async () => {
  const ctx = escenario()
  ctx.f.sobre['GET /v1/orders/:id'] = (l) => { ctx.reloj += 7000; return [503, {}] }
  const r = await ctx.aviso(aviso('ORD0NADA'))
  assert.equal(r.status, 500)
  // Con dos conexiones del usuario 999, no llega a probar la segunda si ya no hay tiempo.
  assert.equal(ctx.f.de('GET /v1/orders/:id').length, 1)
})

test('aviso HTTP: solo POST; sin secreto o firma 401; sin el resto de los secretos 500', async (t) => {
  t.mock.method(console, 'error', () => {})
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  const pedido = (metodo = 'POST', firma = firmar(id)) => new Request(
    `https://proyecto.test/functions/v1/mp-webhook?data.id=${id}&type=order`,
    { method: metodo, headers: firma, body: metodo === 'POST' ? JSON.stringify({ type: 'order', user_id: 999, data: { id } }) : undefined },
  )
  const servidor = (env = ENV) => ({ leer: (n) => env[n], fetchImpl: ctx.f, crearRepo: () => ctx.repo, ahora: () => AHORA })
  assert.equal((await servirWebhook(pedido('GET'), servidor())).status, 405)
  assert.equal((await servirWebhook(pedido('POST', {}), servidor())).status, 401)
  assert.equal((await servirWebhook(pedido(), servidor({ ...ENV, MP_CAJA_WEBHOOK_SECRET: undefined }))).status, 401)
  const faltan = await servirWebhook(pedido(), servidor({ ...ENV, SUPABASE_SERVICE_ROLE_KEY: undefined }))
  assert.equal(faltan.status, 500)
  ctx.f.pagar(id)
  const ok = await servirWebhook(pedido(), servidor({ ...ENV, APP_URL: undefined, SUPABASE_ANON_KEY: undefined }))
  assert.equal(ok.status, 200)
  assert.equal(ctx.fila(cobro.id).estado, 'acreditado')
})

test('mp-cobros HTTP: exige sesión como las demás funciones', async () => {
  const ctx = escenario()
  const servidor = { leer: (n) => ENV[n], fetchImpl: ctx.f, crearRepo: () => ctx.repo }
  const r = await servirConSesion(new Request('https://proyecto.test/functions/v1/mp-cobros', {
    method: 'POST', body: JSON.stringify({ accion: 'listar' }),
  }), servidor, atenderCobros)
  assert.equal(r.status, 401)
})

// ---------------------------------------------------------------------------
// mp-config con un cobro abierto
// ---------------------------------------------------------------------------
test('config: con un cobro abierto no se cambia la caja ni el posnet de esa cuenta', async () => {
  const ctx = escenario()
  await crearQr(ctx)
  const antes = ctx.f.llamadas.length
  for (const cuerpo of [
    { accion: 'elegir_caja', cuenta: 'a', external_pos_id: 'CAJA2' },
    { accion: 'crear_caja', cuenta: 'a', crear: { nombre: 'X', calle: 'Y', numero: '1', ciudad: 'C', provincia: 'P', latitud: 1, longitud: 1 } },
    { accion: 'modo_terminal', cuenta: 'a', terminal_id: 'T1', modo: 'STANDALONE' },
  ]) {
    const r = await atenderConfig(cuerpo, ctx.deps())
    assert.equal(r.status, 409, cuerpo.accion)
    assert.ok(r.cuerpo.error)
  }
  assert.equal(ctx.f.llamadas.length, antes)
  assert.equal(ctx.repo.filas.get('a').external_pos_id, 'CAJA1')
})

// ---------------------------------------------------------------------------
// Ronda de arreglos 1
// ---------------------------------------------------------------------------
const AVISO_NO_ENCONTRADO = /actividad de Mercado Pago/

test('descartar: un sin verificar que después se pagó no se descarta, ni libre ni del que lo tomó', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  const id = orderDe(ctx, cobro)
  await accion(ctx, 'sin_verificar', cobro) // la mercadería ya salió
  ctx.f.pagar(id)
  await accion(ctx, 'verificar', cobro)
  assert.equal(ctx.fila(cobro.id).estado, 'acreditado')
  assert.equal(ctx.fila(cobro.id).sin_verificar, true)

  for (const dispositivo of [undefined, 'disp-2']) {
    const r = await ctx.cobros({ accion: 'descartar', id: cobro.id, ...(dispositivo ? { dispositivo } : {}) })
    assert.equal(r.status, 409)
    assert.match(r.cuerpo.error, /sin verificar/)
  }
  // El que lo creó todavía puede tomarlo y registrarlo.
  assert.deepEqual((await ctx.cobros({ accion: 'tomar', id: cobro.id, dispositivo: 'disp-1', forzar: false })).cuerpo, { ok: true })
  // Ni siquiera el que lo tiene asignado (pudo registrarlo y cerrarse antes de avisar).
  assert.equal((await ctx.cobros({ accion: 'descartar', id: cobro.id, dispositivo: 'disp-1' })).status, 409)
  assert.equal(ctx.fila(cobro.id).estado, 'acreditado')
})

test('sin_verificar: si Mercado Pago se niega a cancelar y la order sigue viva, no cambia nada', async () => {
  for (const pedido of [pedidoPoint(), pedidoQr()]) {
    const ctx = escenario()
    const cobro = (await ctx.cobros(pedido)).cuerpo.cobro
    const id = orderDe(ctx, cobro)
    if (pedido.via === 'point') ctx.f.aTerminal(id)
    ctx.f.sobre['POST /v1/orders/:id/cancel'] = () => [409, { errors: [{ code: 'cannot_cancel_order' }] }]
    const r = await accion(ctx, 'sin_verificar', cobro)
    assert.equal(r.status, 409, pedido.via)
    assert.ok(r.cuerpo.error)
    assert.equal(r.cuerpo.aviso, undefined)
    assert.equal(ctx.fila(cobro.id).estado, 'pendiente')
    assert.equal(ctx.fila(cobro.id).sin_verificar, false)
  }
})

test('sin_verificar: si se niega a cancelar y después no responde la consulta, tampoco fuerza nada', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.sobre['POST /v1/orders/:id/cancel'] = () => [409, {}]
  ctx.f.sobre['GET /v1/orders/:id'] = caida
  const r = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(r.status, 409)
  assert.equal(ctx.fila(cobro.id).estado, 'pendiente')
})

// Un cobro que quedó en 'creando': la order se creó pero la respuesta se perdió.
async function creandoPerdido(ctx, { crearOrder = true } = {}) {
  ctx.f.sobre['POST /v1/orders'] = crearOrder
    ? (_l, seguir) => { seguir(); throw new TypeError('fetch failed') }
    : caida
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  delete ctx.f.sobre['POST /v1/orders']
  return cobro
}

test('creando vencido: busca la order por la referencia, sin volver a pedirla, y la vincula', async () => {
  const ctx = escenario()
  const cobro = await creandoPerdido(ctx)
  const [orderId] = ctx.f.orders.keys()
  ctx.pasar(30 * MIN)
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(ctx.f.de('POST /v1/orders').length, 1)
  const [busqueda] = ctx.f.busquedas
  assert.equal(busqueda.external_reference, cobro.id)
  assert.match(busqueda.begin_date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  assert.match(busqueda.end_date, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
  assert.ok(Date.parse(busqueda.begin_date) <= AHORA.getTime())
  assert.ok(Date.parse(busqueda.end_date) <= ctx.ahora.getTime())
  assert.equal(ctx.f.de('GET /v1/orders').length, 1)
  assert.equal(ctx.f.de('GET /v1/orders').at(-1).token, 'acceso-a')
  // Sigue viva: no se libera en silencio.
  assert.equal(ctx.fila(cobro.id).order_id, orderId)
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
  assert.equal((await ctx.cobros(pedidoQr())).status, 409)

  ctx.f.pagar(orderId)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'acreditado')
})

test('creando vencido: lo encontrado se acredita solo con la consulta de esa order', async () => {
  const ctx = escenario()
  const cobro = await creandoPerdido(ctx)
  const [orderId] = ctx.f.orders.keys()
  ctx.f.pagar(orderId)
  // La búsqueda dice pagada, la consulta de la order no.
  ctx.f.sobre['GET /v1/orders/:id'] = (_l, seguir) => {
    const [status, order] = seguir()
    return [status, { ...order, status: 'created', transactions: { payments: [{ ...order.transactions.payments[0], status_detail: 'ready_to_process' }] } }]
  }
  ctx.pasar(30 * MIN)
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(ctx.f.de('GET /v1/orders/:id').length, 1)
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
})

test('creando vencido: una order de otro usuario o con otra referencia no se acepta', async () => {
  for (const cambio of [{ user_id: 555 }, { external_reference: '00000000-0000-4000-8000-000000000000' }]) {
    const ctx = escenario()
    const cobro = await creandoPerdido(ctx, { crearOrder: false })
    ctx.f.sobre['GET /v1/orders'] = () => [200, {
      data: [{ id: 'ORD0X', external_reference: cobro.id, user_id: 999, status: 'processed', ...cambio }],
      paging: { total: '1' },
    }]
    ctx.pasar(30 * MIN)
    await accion(ctx, 'verificar', cobro)
    assert.equal(ctx.fila(cobro.id).order_id, null, JSON.stringify(cambio))
    assert.equal(ctx.fila(cobro.id).estado, 'vencido')
  }
})

test('creando vencido: sin resultados se libera como antes', async () => {
  const ctx = escenario()
  const cobro = await creandoPerdido(ctx, { crearOrder: false })
  ctx.pasar(30 * MIN)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'vencido')
  assert.equal(ctx.f.busquedas.length, 1)
})

test('creando vencido: si la búsqueda no responde no se libera, salvo pasado el tope', async () => {
  for (const respuestaBusqueda of [caida, () => [503, {}], () => [429, {}], () => [500, {}]]) {
    const ctx = escenario()
    const cobro = await creandoPerdido(ctx, { crearOrder: false })
    ctx.f.sobre['GET /v1/orders'] = respuestaBusqueda
    ctx.pasar(30 * MIN)
    assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'creando')
    assert.equal((await ctx.cobros(pedidoQr())).status, 409)
    ctx.pasar(30 * MIN) // 50 minutos pasado expira_en: todavía no
    assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'creando')
    ctx.pasar(11 * MIN) // 61 minutos pasado expira_en: pasó el tope
    assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'vencido')
  }
})

test('creando vencido: si la búsqueda no existe o responde algo raro, se libera como antes', async () => {
  for (const respuestaBusqueda of [() => [400, {}], () => [404, {}], () => [405, {}], () => [200, {}], () => [200, { results: [] }]]) {
    const ctx = escenario()
    const cobro = await creandoPerdido(ctx)
    ctx.f.sobre['GET /v1/orders'] = respuestaBusqueda
    ctx.pasar(30 * MIN)
    assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'vencido')
  }
})

test('verificar un cerrado sin order: la búsqueda lo recupera y un pago tardío queda tardío', async () => {
  const ctx = escenario()
  const cobro = await creandoPerdido(ctx)
  const [orderId] = ctx.f.orders.keys()
  ctx.f.sobre['GET /v1/orders'] = () => [503, {}]
  ctx.pasar(80 * MIN) // pasado el tope: se libera sin saber
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.cobro.estado, 'vencido')
  delete ctx.f.sobre['GET /v1/orders']

  ctx.f.pagar(orderId)
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(r.cuerpo.cobro.tardio, true)
  assert.equal(ctx.fila(cobro.id).order_id, orderId)
})

test('verificar un cerrado sin order: si no aparece lo dice y pide revisar la actividad', async () => {
  const ctx = escenario()
  const cobro = await creandoPerdido(ctx, { crearOrder: false })
  ctx.pasar(30 * MIN)
  await accion(ctx, 'verificar', cobro) // vencido
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'vencido')
  assert.match(r.cuerpo.aviso, AVISO_NO_ENCONTRADO)

  ctx.f.sobre['GET /v1/orders'] = caida
  const sinRespuesta = await accion(ctx, 'verificar', cobro)
  assert.equal(sinRespuesta.status, 502)
  assert.equal(sinRespuesta.cuerpo.cobro.estado, 'vencido')

  ctx.f.sobre['GET /v1/orders'] = () => [404, {}]
  assert.match((await accion(ctx, 'verificar', cobro)).cuerpo.aviso, AVISO_NO_ENCONTRADO)
})

test('verificar un fallido sin order también busca, y un descartado no', async () => {
  const ctx = escenario()
  ctx.f.sobre['POST /v1/orders'] = () => [400, {}]
  const cobro = (await ctx.cobros(pedidoQr())).cuerpo.cobro
  assert.equal(cobro.estado, 'fallido')
  const r = await accion(ctx, 'verificar', cobro)
  assert.match(r.cuerpo.aviso, AVISO_NO_ENCONTRADO)
  assert.equal(ctx.f.busquedas.length, 1)
})

test('cancelar un creando vencido cuya order aparece la cancela', async () => {
  const ctx = escenario()
  const cobro = await creandoPerdido(ctx)
  ctx.pasar(12 * MIN)
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal([...ctx.f.orders.values()][0].status, 'canceled')
})

// ---------------------------------------------------------------------------
// Ronda de arreglos 2
// ---------------------------------------------------------------------------
const AVISO_ORDEN_VIVA = /todavía permite pagar/

// Cerrado a la fuerza con sin_verificar mientras la order (perdida) sigue viva.
async function cerradoConOrderViva(ctx) {
  const cobro = await creandoPerdido(ctx)
  ctx.f.sobre['POST /v1/orders'] = caida
  const sv = await accion(ctx, 'sin_verificar', cobro)
  assert.equal(sv.cuerpo.cobro.estado, 'cancelado')
  delete ctx.f.sobre['POST /v1/orders']
  return cobro
}

test('verificar un cerrado cuya order sigue viva avisa que el cliente todavía puede pagar, también después', async () => {
  const ctx = escenario()
  const cobro = await cerradoConOrderViva(ctx)
  const [orderId] = ctx.f.orders.keys()
  const r = await accion(ctx, 'verificar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'cancelado')
  assert.equal(ctx.fila(cobro.id).order_id, orderId)
  assert.match(r.cuerpo.aviso, AVISO_ORDEN_VIVA)
  // La segunda vez va por order_id y avisa igual.
  const otra = await accion(ctx, 'verificar', cobro)
  assert.match(otra.cuerpo.aviso, AVISO_ORDEN_VIVA)
  assert.equal(ctx.f.busquedas.length, 1)
})

test('cancelar un cerrado con la order viva la cancela en Mercado Pago sin cambiar sus marcas', async () => {
  const ctx = escenario()
  const cobro = await cerradoConOrderViva(ctx)
  await accion(ctx, 'verificar', cobro)
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.aviso, undefined)
  assert.equal([...ctx.f.orders.values()][0].status, 'canceled')
  const fila = ctx.fila(cobro.id)
  assert.equal(fila.estado, 'cancelado')
  assert.equal(fila.sin_verificar, true)
  assert.equal(fila.tardio, false)
  assert.equal((await accion(ctx, 'verificar', cobro)).cuerpo.aviso, undefined)
})

test('cancelar un cerrado con la order ya cerrada no pide nada a Mercado Pago', async () => {
  const ctx = escenario()
  const cobro = await crearQr(ctx)
  ctx.f.vencer(orderDe(ctx, cobro))
  await accion(ctx, 'verificar', cobro)
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.status, 200)
  assert.equal(r.cuerpo.cobro.estado, 'vencido')
  assert.equal(r.cuerpo.aviso, undefined)
  assert.equal(ctx.f.de('POST /v1/orders/:id/cancel').length, 0)
})

test('cancelar un cerrado con la order viva: si ya se pagó sigue el camino normal y queda tardío', async () => {
  const ctx = escenario()
  // Un vencido común (no sin verificar) con la order perdida y viva.
  const cobro = await creandoPerdido(ctx)
  const [orderId] = ctx.f.orders.keys()
  ctx.f.sobre['GET /v1/orders'] = () => [405, {}]
  ctx.pasar(30 * MIN)
  await accion(ctx, 'verificar', cobro)
  assert.equal(ctx.fila(cobro.id).estado, 'vencido')
  delete ctx.f.sobre['GET /v1/orders']
  assert.match((await accion(ctx, 'verificar', cobro)).cuerpo.aviso, AVISO_ORDEN_VIVA)

  ctx.f.pagar(orderId)
  const r = await accion(ctx, 'cancelar', cobro)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.equal(r.cuerpo.cobro.tardio, true)
  assert.equal(r.cuerpo.cobro.registra, null)
})

test('cancelar un cerrado con la order viva: si se niega, no responde o queda pedida, sigue el aviso', async () => {
  const casos = [
    ['niega', () => [409, { errors: [{ code: 'cannot_cancel_order' }] }]],
    ['no responde', caida],
    ['pedida (202)', () => [202, {}]],
  ]
  for (const [nombre, respuestaCancelar] of casos) {
    const ctx = escenario()
    const cobro = await cerradoConOrderViva(ctx)
    await accion(ctx, 'verificar', cobro)
    ctx.f.sobre['POST /v1/orders/:id/cancel'] = respuestaCancelar
    const r = await accion(ctx, 'cancelar', cobro)
    assert.match(r.cuerpo.aviso ?? '', AVISO_ORDEN_VIVA, nombre)
    assert.equal(ctx.fila(cobro.id).estado, 'cancelado', nombre)
    assert.equal(ctx.fila(cobro.id).sin_verificar, true, nombre)
  }
})

test('crear: si al liberar un creando viejo resulta que se pagó, no abre otro cobro', async () => {
  const ctx = escenario()
  const viejo = await creandoPerdido(ctx)
  const [orderId] = ctx.f.orders.keys()
  ctx.f.pagar(orderId)
  ctx.pasar(30 * MIN)
  const r = await ctx.cobros(pedidoQr())
  assert.equal(r.status, 409)
  assert.equal(r.cuerpo.cobro.id, viejo.id)
  assert.equal(r.cuerpo.cobro.estado, 'acreditado')
  assert.match(r.cuerpo.error, /se pagó/)
  assert.equal(ctx.f.orders.size, 1)
  assert.equal(ctx.repo.tabla.size, 1)
})

test('crear: si al liberar un creando viejo aparece su order viva, no abre otro cobro', async () => {
  const ctx = escenario()
  const viejo = await creandoPerdido(ctx)
  ctx.pasar(30 * MIN)
  const r = await ctx.cobros(pedidoQr())
  assert.equal(r.status, 409)
  assert.equal(r.cuerpo.cobro.id, viejo.id)
  assert.equal(r.cuerpo.cobro.estado, 'pendiente')
  assert.equal(ctx.f.orders.size, 1)
  assert.equal(ctx.repo.tabla.size, 1)
})

test('repo: descartar exige que no sea sin verificar', async () => {
  const db = clienteFalso({ data: null, error: null })
  await crearRepo(db).descartarCobro(ID, null)
  assert.ok(db.pasos.some((p) => p[0] === 'is' && p[1] === 'sin_verificar' && p[2] === false))
})

// ---------------------------------------------------------------------------
// Repositorio real: las condiciones que arma sobre supabase-js
// ---------------------------------------------------------------------------
function clienteFalso(respuestaDb = { data: [], error: null }) {
  const pasos = []
  const consulta = new Proxy({}, {
    get(_, nombre) {
      if (nombre === 'then') return (ok, mal) => Promise.resolve(respuestaDb).then(ok, mal)
      return (...args) => { pasos.push([nombre, ...args]); return consulta }
    },
  })
  return {
    pasos,
    from: (tabla) => { pasos.push(['from', tabla]); return consulta },
    rpc: (nombre, args) => { pasos.push(['rpc', nombre, args]); return consulta },
  }
}
const ID = '11111111-1111-4111-8111-111111111111'

test('repo: cambiarCobro es un update condicionado al estado leído que devuelve la fila', async () => {
  const db = clienteFalso({ data: { id: ID }, error: null })
  const r = await crearRepo(db).cambiarCobro(ID, { estado: 'pendiente', sin_verificar: false, order_id: null }, { estado: 'acreditado' })
  assert.deepEqual(r, { id: ID })
  const update = db.pasos.find((p) => p[0] === 'update')
  assert.equal(update[1].estado, 'acreditado')
  assert.ok(update[1].updated_at)
  assert.deepEqual(db.pasos.filter((p) => ['eq', 'is'].includes(p[0])), [
    ['eq', 'id', ID], ['eq', 'estado', 'pendiente'], ['is', 'sin_verificar', false], ['is', 'order_id', null],
  ])
  assert.deepEqual(db.pasos.slice(-2), [['select', '*'], ['maybeSingle']])
  assert.equal(await crearRepo(clienteFalso({ data: null, error: null })).cambiarCobro(ID, { estado: 'x' }, {}), null)
})

test('repo: crearCobro devuelve null ante el índice único y lanza ante otros errores', async () => {
  const db = clienteFalso({ data: { id: ID }, error: null })
  assert.deepEqual(await crearRepo(db).crearCobro({ id: ID }), { id: ID })
  assert.deepEqual(db.pasos, [['from', 'mp_cobros'], ['insert', { id: ID }], ['select', '*'], ['single']])
  assert.equal(await crearRepo(clienteFalso({ data: null, error: { code: '23505' } })).crearCobro({}), null)
  await assert.rejects(crearRepo(clienteFalso({ data: null, error: { code: '23514', message: 'monto' } })).crearCobro({}), /23514/)
})

test('repo: lecturas de cobros y conexiones por usuario', async () => {
  const db = clienteFalso({ data: null, error: null })
  const repo = crearRepo(db)
  await repo.leerCobro(ID)
  await repo.leerCobroPorOrder('ORD1')
  await repo.leerCobroAbierto('a', 'qr')
  await repo.cuentasDeUsuario('999')
  assert.deepEqual(db.pasos.filter((p) => ['eq', 'in', 'from'].includes(p[0])), [
    ['from', 'mp_cobros'], ['eq', 'id', ID],
    ['from', 'mp_cobros'], ['eq', 'order_id', 'ORD1'],
    ['from', 'mp_cobros'], ['eq', 'cuenta', 'a'], ['eq', 'via', 'qr'], ['in', 'estado', ['creando', 'pendiente', 'cancelando']],
    ['from', 'mp_conexiones'], ['eq', 'mp_user_id', '999'],
  ])
  assert.ok(!JSON.stringify(db.pasos.filter((p) => p[0] === 'select').at(-1)).includes('token'))
})

test('repo: listarCobrosVisibles junta abiertos y registrables sin repetir', async () => {
  const db = clienteFalso({ data: [{ id: '1' }, { id: '2' }], error: null })
  const r = await crearRepo(db).listarCobrosVisibles()
  assert.deepEqual(r.map((c) => c.id), ['1', '2'])
  const pasos = JSON.stringify(db.pasos)
  assert.ok(pasos.includes(JSON.stringify(['in', 'estado', ['creando', 'pendiente', 'cancelando']])))
  assert.ok(pasos.includes(JSON.stringify(['is', 'registrado_en', null])))
  assert.ok(pasos.includes(JSON.stringify(['neq', 'estado', 'descartado'])))
  assert.ok(pasos.includes(JSON.stringify(['or', 'estado.eq.acreditado,sin_verificar.is.true'])))
})

test('repo: tomar llama a mp_tomar_registro; registrado y descartar son updates condicionados', async () => {
  const db = clienteFalso({ data: true, error: null })
  assert.equal(await crearRepo(db).tomarRegistro(ID, 'disp-1', true), true)
  assert.deepEqual(db.pasos, [['rpc', 'mp_tomar_registro', { p_cobro: ID, p_dispositivo: 'disp-1', p_forzar: true }]])
  assert.equal(await crearRepo(clienteFalso({ data: false, error: null })).tomarRegistro(ID, 'd', false), false)

  const reg = clienteFalso({ data: null, error: null })
  assert.equal(await crearRepo(reg).marcarRegistrado(ID, '2026-11-28T12:00:00.000Z'), null)
  const condReg = reg.pasos.filter((p) => !['from', 'update', 'select', 'maybeSingle'].includes(p[0]))
  assert.deepEqual(condReg, [
    ['eq', 'id', ID], ['is', 'registrado_en', null], ['not', 'registra', 'is', null], ['neq', 'estado', 'descartado'],
    ['or', 'estado.eq.acreditado,sin_verificar.is.true'],
  ])
  assert.equal(reg.pasos.find((p) => p[0] === 'update')[1].registrado_en, '2026-11-28T12:00:00.000Z')

  const desc = clienteFalso({ data: null, error: null })
  await crearRepo(desc).descartarCobro(ID, 'disp-1')
  assert.deepEqual(desc.pasos.filter((p) => !['from', 'update', 'select', 'maybeSingle'].includes(p[0])), [
    ['eq', 'id', ID], ['eq', 'estado', 'acreditado'], ['is', 'registrado_en', null], ['is', 'sin_verificar', false],
    ['or', 'registra.is.null,registra.eq.disp-1'],
  ])
  assert.equal(desc.pasos.find((p) => p[0] === 'update')[1].estado, 'descartado')
  const libre = clienteFalso({ data: null, error: null })
  await crearRepo(libre).descartarCobro(ID, null)
  assert.ok(libre.pasos.some((p) => p[0] === 'is' && p[1] === 'registra' && p[2] === null))
  // Un dispositivo con caracteres del filtro nunca llega a la consulta.
  await assert.rejects(crearRepo(clienteFalso()).descartarCobro(ID, 'x,registra.neq.y'))
})

test('repo: los errores de cobros se convierten en excepción sin los datos', async () => {
  const db = clienteFalso({ data: null, error: { code: '42501', message: 'detalle secreto' } })
  const repo = crearRepo(db)
  for (const llamada of [
    () => repo.leerCobro(ID), () => repo.leerCobroPorOrder('x'), () => repo.leerCobroAbierto('a', 'qr'),
    () => repo.cambiarCobro(ID, {}, {}), () => repo.listarCobrosVisibles(), () => repo.tomarRegistro(ID, 'd', false),
    () => repo.marcarRegistrado(ID, 'x'), () => repo.descartarCobro(ID, null), () => repo.cuentasDeUsuario('1'),
    () => repo.crearCobro({}),
  ]) {
    await assert.rejects(llamada, (e) => e.message.includes('42501') && !e.message.includes('detalle secreto'))
  }
})
