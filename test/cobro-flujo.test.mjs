// Las decisiones de las pantallas del cobro (cobro-flujo.js), con un servidor,
// un almacenamiento y un ticket de mentira. Nada sale a la red.
// Correr con: node --test test/cobro-flujo.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const Reglas = require('../cobro-mp.js')
const Flujo = require('../cobro-flujo.js')

const UUID = (n) => `0f8b3c2e-5d4a-4b6c-9e1f-${String(n).padStart(12, '0')}`
const DISP = 'disp-mostrador'
const VIVA = 'Mercado Pago todavía permite pagar este cobro aunque acá figure cerrado. Cancelalo o revisalo en Mercado Pago antes de cobrar de otra forma.'
const PODRIA = 'El cliente todavía podría pagar ese cobro. Revisalo en Mercado Pago antes de cobrar de otra forma.'
const NO_ENCONTRADO = 'No encontramos ese cobro en Mercado Pago. Revisá la actividad de Mercado Pago antes de cobrar de otra forma.'

const venta = () => ({
  items: [{ productId: 'uni', name: 'Pipeta', precio: 1000, cantidad: 2 }],
  ajuste: 0, cliente: 'Luna', pagos: [{ metodo: 'qr', monto: 2000, auto: true, cuenta: 'b' }],
})
const datos = () => ({ cuenta: 'b', via: 'qr', ...venta(), sesion_id: 's1', dispositivo: DISP })
const cobro = (resto = {}) => ({
  id: UUID(1), cuenta: 'b', via: 'qr', monto: 2000, estado: 'pendiente', qr_data: null, venta: venta(), sesion_id: 's1',
  dispositivo: DISP, registra: null, registrado_en: null, sin_verificar: false, tardio: false,
  acreditado_en: null, expira_en: '2026-11-28T12:10:00.000Z', ...resto,
})
const pagado = (resto = {}) => cobro({ estado: 'acreditado', acreditado_en: '2026-11-28T12:05:00.000Z', ...resto })
const ok = (c, extra = {}) => ({ status: 200, cuerpo: { cobro: c, ...extra } })
const lista = (...cobros) => ({ status: 200, cuerpo: { cobros } })
// La hora del servidor, a propósito lejísimos de la del dispositivo de los tests.
const SERVIDOR_AHORA = '2031-03-10T12:00:00.000Z'
const SERVIDOR_DESDE = '2031-03-03T12:00:00.000Z'
// Hora del servidor antes de que venza el cobro de los tests (12:10).
const EN_PLAZO = '2026-11-28T12:00:00.000Z'
const propiosDelServidor = (propios, desde = SERVIDOR_DESDE) => ({ propios, propios_desde: desde, ahora: SERVIDOR_AHORA })
const listaCon = (propios, cobros = [], desde) => ({ status: 200, cuerpo: { cobros, ...propiosDelServidor(propios, desde) } })
const creado = (c, extra = {}) => ({ status: 201, cuerpo: { cobro: c, ...extra } })
const TICKET = () => ({ cart: [{ productId: 'uni', name: 'Pipeta', price: 1000, qty: 2 }], pay: [{ method: 'qr', amount: 0, account: 'b' }], adj: 0, who: 'Luna' })
const CUENTAS = {
  a: { conectada: false, reconectar: false, pos: null, terminalId: null },
  b: { conectada: true, reconectar: false, pos: { nombre: 'Mostrador', qrImagen: 'https://img.test/qr.png' }, terminalId: 'T1' },
}

// Un mundo de mentira: `servidor[accion]` es una respuesta, una lista de
// respuestas (se consumen; la última se repite) o una función.
function mundo({ servidor = {}, registrar, almacen, sesiones, movimientos = [] } = {}) {
  const m = new Map()
  const w = {
    servidor: { listar: lista(), ...servidor }, llamadas: [], registros: [], verificadas: [], cambios: 0,
    online: true, sesion: true, ahora: 1_000_000, movimientos,
    sesiones: sesiones || [{ id: 's1', openedAt: 'x' }],
    carrito: null, config: { status: 200, cuerpo: { cuentas: CUENTAS } },
    servidorViejo: false,
    almacen: almacen || { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) },
    resultado: registrar || (() => ({ resultado: 'registrado', avisado: true, guardado: true })),
  }
  w.deps = () => ({
    reglas: Reglas,
    async servidor(accion, d) {
      w.llamadas.push({ accion, ...structuredClone(d) })
      let r = w.servidor[accion]
      if (typeof r === 'function') r = await r(d)
      else if (Array.isArray(r)) r = r.length > 1 ? r.shift() : r[0]
      const salida = structuredClone(r || { red: true })
      // Como el servidor: listar trae siempre su hora y, con `dispositivo`, además
      // los cobros propios. Si el test no dice cuáles, son los suyos de `cobros`.
      if (accion === 'listar' && !w.servidorViejo && salida.status === 200 && Array.isArray(salida.cuerpo?.cobros)) {
        if (d.dispositivo && !salida.cuerpo.propios) {
          Object.assign(salida.cuerpo, propiosDelServidor(salida.cuerpo.cobros.filter((c) => c.dispositivo === d.dispositivo)))
          if (w.ahoraServidor) salida.cuerpo.ahora = w.ahoraServidor
        } else if (!d.dispositivo && !salida.cuerpo.ahora) salida.cuerpo.ahora = w.ahoraServidor || EN_PLAZO
      }
      return salida
    },
    config: async () => structuredClone(w.config),
    async registrar(c, op) {
      w.registros.push({ id: c.id, op: op || {}, cobro: structuredClone(c) })
      const r = await w.resultado(c, op || {})
      if (r.resultado === 'registrado') w.movimientos.push({ id: `mp-${c.id}-0`, saleId: `mp-${c.id}`, mpCobro: c.id, verified: !c.sin_verificar })
      return r
    },
    movimientos: () => w.movimientos,
    sesiones: () => w.sesiones,
    dispositivo: () => DISP,
    almacen: w.almacen,
    online: () => w.online,
    conSesion: () => w.sesion,
    reloj: () => w.ahora,
    ticket: {
      vaciar() { w.carrito = null },
      cargar(t) { if (w.carrito) return false; w.carrito = structuredClone(t); return true },
      igual: (t) => JSON.stringify(w.carrito) === JSON.stringify(t),
    },
    marcarVerificada: (id, fecha) => { w.verificadas.push([id, fecha]); w.movimientos.forEach((x) => { if (x.mpCobro === id) x.verified = true }); return true },
    cambio: () => { w.cambios++ },
  })
  w.f = Flujo.crearFlujo(w.deps())
  w.acciones = () => w.llamadas.map((l) => l.accion)
  w.cuantas = (a) => w.llamadas.filter((l) => l.accion === a).length
  w.cobrar = (extra = {}) => { w.carrito = TICKET(); return w.f.cobrar({ datos: datos(), total: 2000, monto: 2000, ticket: TICKET(), ...extra }) }
  w.pend = () => JSON.parse(w.almacen.getItem('caja_mp_pendiente') || 'null')
  return w
}
// Una espera ya creada.
async function esperando(opciones = {}) {
  const w = mundo({ ...opciones, servidor: { crear: creado(cobro()), ...(opciones.servidor || {}) } })
  await w.f.cargarEstado()
  assert.equal((await w.cobrar()).tipo, 'esperando')
  w.llamadas.length = 0
  return w
}
const diferido = () => { let soltar; const p = new Promise((r) => { soltar = r }); return { p, soltar } }
const vuelta = () => new Promise((r) => setImmediate(r))

// ---------------------------------------------------------------------------
// Estado de las cuentas y cuándo se ofrece el cobro automático
// ---------------------------------------------------------------------------
test('opciones: qr con caja QR, tarjeta con posnet; la primera parte siempre y las demás con importe', async () => {
  const w = mundo()
  const pagos = [{ method: 'qr', amount: 0, account: 'b' }, { method: 'tarjeta', amount: 500, account: 'b' }, { method: 'tarjeta', amount: 0, account: 'b' }, { method: 'qr', amount: 10, account: 'a' }, { method: 'efectivo', amount: 5 }]
  assert.deepEqual(w.f.opciones(pagos, 'a'), [], 'sin estado no se ofrece nada')
  await w.f.cargarEstado()
  assert.deepEqual(w.f.opciones(pagos, 'a'), [{ i: 0, via: 'qr', cuenta: 'b' }, { i: 1, via: 'point', cuenta: 'b' }])
  assert.deepEqual(w.f.opciones([{ method: 'qr', amount: 0, account: '' }], 'b'), [{ i: 0, via: 'qr', cuenta: 'b' }], 'sin cuenta vale la que se propone')
  assert.deepEqual(w.f.opciones([{ method: 'transferencia', amount: 0, account: 'b' }], 'a'), [])
  w.online = false
  assert.deepEqual(w.f.opciones(pagos, 'a'), [], 'sin internet no')
})

test('opciones: cuenta sin caja, sin posnet o que pide reconectar funciona como hoy', async () => {
  const w = mundo()
  w.config = { status: 200, cuerpo: { cuentas: { b: { conectada: true, reconectar: false, pos: null, terminalId: null }, c: { ...CUENTAS.b, reconectar: true } } } }
  await w.f.cargarEstado()
  for (const account of ['b', 'c']) {
    assert.deepEqual(w.f.opciones([{ method: 'qr', amount: 0, account }, { method: 'tarjeta', amount: 5, account }], 'a'), [])
  }
})

test('estado: si mp-config falla no hay controles ni opciones y no se consulta ningún cobro', async () => {
  for (const respuesta of [{ status: 404, cuerpo: { message: 'Requested function was not found' } }, { red: true }, { status: 500, cuerpo: null }, { status: 200, cuerpo: {} }]) {
    const w = mundo()
    w.config = respuesta
    assert.equal(await w.f.cargarEstado(), false)
    assert.equal(w.f.estado(), null)
    await w.f.tick()
    assert.deepEqual(w.llamadas, [])
    assert.equal(w.f.cierreRelevante(), false)
  }
})

test('estado: recuerda las cuentas conectadas aunque después no haya internet', async () => {
  const w = mundo()
  await w.f.cargarEstado()
  w.config = { red: true }
  await w.f.cargarEstado()
  assert.equal(w.f.conectada('b'), true)
  assert.equal(w.f.conectada('a'), false)
  assert.equal(w.f.cierreRelevante(), true)
})

test('sin cuentas conectadas: una sola lista al refrescar, nada visible y el cierre como hoy', async () => {
  const w = mundo()
  w.config = { status: 200, cuerpo: { cuentas: { a: CUENTAS.a } } }
  await w.f.cargarEstado()
  await w.f.tick()
  await w.f.tick()
  assert.deepEqual(w.acciones(), [])
  assert.equal(w.f.cierreRelevante(), false)
  assert.equal(w.f.hayAlgo(), false)
})

// ---------------------------------------------------------------------------
// Crear
// ---------------------------------------------------------------------------
test('cobrar: guarda la espera antes de pedir, vacía el ticket y crea un solo cobro aunque se toque dos veces', async () => {
  const d = diferido()
  const w = mundo({ servidor: { crear: () => d.p } })
  const una = w.cobrar()
  const otra = w.f.cobrar({ datos: datos(), total: 2000, monto: 2000, ticket: TICKET() })
  assert.equal((await otra).tipo, 'ocupado')
  while (!w.cuantas('crear')) await vuelta()
  assert.equal(w.carrito, null)
  assert.equal(w.pend().fase, 'creando')
  assert.deepEqual(w.pend().ticket, TICKET())
  assert.deepEqual(w.acciones(), ['listar', 'crear'])
  await w.f.tick()
  assert.equal(w.cuantas('listar'), 1, 'mientras se crea no se busca el cobro')
  d.soltar(creado(cobro()))
  assert.equal((await una).tipo, 'esperando')
  assert.equal(w.pend().id, UUID(1))
})

test('cobrar: sin poder guardar la espera en el dispositivo no se crea nada', async () => {
  const w = mundo({ almacen: { getItem: () => null, setItem() { throw new Error('lleno') }, removeItem() {} } })
  const r = await w.cobrar()
  assert.equal(r.tipo, 'error')
  assert.deepEqual(w.llamadas, [])
  assert.deepEqual(w.carrito, TICKET())
})

test('cobrar: si no se pueden consultar los cobros anteriores no se crea y la venta queda cargada', async () => {
  const w = mundo({ servidor: { listar: { red: true } } })
  assert.equal((await w.cobrar()).tipo, 'error')
  assert.equal(w.cuantas('crear'), 0)
  assert.deepEqual(w.carrito, TICKET())
  assert.equal(w.pend(), null)
})

test('cobrar: un cobro pagado sin registrar de la misma cuenta y vía frena hasta confirmar que es otra venta', async () => {
  const viejo = pagado({ id: UUID(9), dispositivo: 'otro', venta: { ...venta(), cliente: 'Otro' } })
  const w = mundo({ servidor: { listar: lista(viejo), crear: creado(cobro()) } })
  const r = await w.cobrar()
  assert.equal(r.tipo, 'frenado')
  assert.deepEqual(r.cobros.map((c) => c.id), [UUID(9)])
  assert.equal(w.cuantas('crear'), 0)
  assert.deepEqual(w.carrito, TICKET())
  assert.equal(r.adoptable, null)
  assert.equal((await w.cobrar({ otraVenta: [UUID(9)] })).tipo, 'esperando')
  assert.equal(w.cuantas('crear'), 1)
})

test('cobrar: no frena otra cuenta, otra vía ni uno ya registrado en este dispositivo', async () => {
  const w = mundo({
    servidor: { listar: lista(pagado({ id: UUID(7), cuenta: 'a' }), pagado({ id: UUID(8), via: 'point' }), pagado({ id: UUID(9) })), crear: creado(cobro()) },
    movimientos: [{ id: `mp-${UUID(9)}-0`, saleId: `mp-${UUID(9)}`, mpCobro: UUID(9) }],
  })
  assert.equal((await w.cobrar()).tipo, 'esperando')
})

test('cobrar: un aviso de plata de la misma cuenta y vía también frena', async () => {
  const w = await esperando({ servidor: { cancelar: ok(cobro({ estado: 'cancelado' }), { aviso: VIVA }) } })
  await w.f.cancelar()
  w.carrito = null
  const r = await w.cobrar()
  assert.equal(r.tipo, 'frenado')
  assert.equal(r.cobros[0].id, UUID(1))
})

test('cobrar: 201 con aviso en creando deja la espera con Verificar', async () => {
  const w = mundo({ servidor: { crear: creado(cobro({ estado: 'creando' }), { aviso: 'Mercado Pago todavía no confirmó el cobro.' }) } })
  assert.equal((await w.cobrar()).tipo, 'esperando')
  assert.equal(w.pend().aviso, 'Mercado Pago todavía no confirmó el cobro.')
  assert.equal(w.pend().cobro.estado, 'creando')
  assert.deepEqual(w.f.avisos(), [])
})

test('cobrar: un rechazo deja la venta cargada y muestra el error tal como viene', async () => {
  const casos = [
    { status: 400, cuerpo: { cobro: null, error: 'Revisá los precios.' } },
    { status: 401, cuerpo: { error: 'Ingresá de nuevo.' } },
    { status: 404, cuerpo: { message: 'Requested function was not found' } },
    { status: 409, cuerpo: { cobro: null, error: 'El permiso venció.', codigo: 'reconectar' } },
    { status: 503, cuerpo: { cobro: null, error: 'Probá en un rato.', codigo: 'transitorio' } },
    { status: 502, cuerpo: { cobro: cobro({ estado: 'fallido' }), error: 'Mercado Pago rechazó el cobro.' } },
    { status: 409, cuerpo: { cobro: cobro({ estado: 'fallido' }), error: 'El permiso venció.', codigo: 'reconectar' } },
  ]
  for (const caso of casos) {
    const w = mundo({ servidor: { crear: caso } })
    const r = await w.cobrar()
    assert.equal(r.tipo, 'error', JSON.stringify(caso))
    if (caso.cuerpo.error) assert.equal(r.error, caso.cuerpo.error)
    assert.deepEqual(w.carrito, TICKET())
    assert.equal(w.pend(), null)
  }
})

test('cobrar: 409 con un cobro de otra venta lo muestra, deja la venta cargada y no se puede adoptar', async () => {
  const ajeno = cobro({ id: UUID(5), dispositivo: 'otro' })
  const w = mundo({ servidor: { crear: { status: 409, cuerpo: { cobro: ajeno, error: 'Ya hay un cobro pendiente.' } } } })
  const r = await w.cobrar()
  assert.equal(r.tipo, 'existente')
  assert.equal(r.cobro.id, UUID(5))
  assert.equal(r.adoptable, null)
  assert.deepEqual(w.carrito, TICKET())
  assert.deepEqual(w.f.abiertos().map((c) => c.id), [UUID(5)])
  assert.equal(w.f.adoptar(UUID(5)), false)
})

test('cobrar: 409 con un cobro pagado de otra venta queda en "por registrar"', async () => {
  const ajeno = pagado({ id: UUID(5), dispositivo: 'otro' })
  const w = mundo({ servidor: { crear: { status: 409, cuerpo: { cobro: ajeno, error: 'El cobro anterior se pagó.' } } } })
  const r = await w.cobrar()
  assert.equal(r.tipo, 'existente')
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(5)])
  assert.equal(w.registros.length, 0)
})

test('cobrar: 409 con el cobro de esta misma venta se puede adoptar (y vacía el ticket)', async () => {
  const w = mundo({ servidor: { crear: { status: 409, cuerpo: { cobro: cobro({ id: UUID(5) }), error: 'Ya hay uno.' } } } })
  const r = await w.cobrar()
  assert.equal(r.adoptable, UUID(5))
  assert.equal(w.f.adoptar(UUID(5)), true)
  assert.equal(w.carrito, null)
  assert.equal(w.pend().id, UUID(5))
  assert.deepEqual(w.pend().ticket, TICKET())
})

test('adoptar: si el ticket cambió no se adopta (no se pisa lo cargado)', async () => {
  const w = mundo({ servidor: { crear: { status: 409, cuerpo: { cobro: cobro(), error: 'Ya hay uno.' } } } })
  await w.cobrar()
  w.carrito.cart[0].qty = 9
  assert.equal(w.f.adoptar(UUID(1)), false)
  assert.equal(w.carrito.cart[0].qty, 9)
})

for (const [nombre, perdida] of [['sin red', { red: true }], ['500', { status: 500, cuerpo: null }], ['504 sin cuerpo', { status: 504, cuerpo: null }], ['200 sin cobro', { status: 200, cuerpo: null }]]) {
  test(`se pierde la respuesta de crear (${nombre}): no vuelve a crear y recupera el cobro por dispositivo y datos`, async () => {
    const distinto = cobro({ id: UUID(2), venta: { ...venta(), cliente: 'Otra' } })
    const deOtro = cobro({ id: UUID(3), dispositivo: 'otro' })
    const w = mundo({ servidor: { crear: perdida, listar: [lista(), lista(distinto, deOtro)] } })
    assert.equal((await w.cobrar()).tipo, 'buscando')
    assert.equal(w.pend().id, null)
    assert.equal(w.carrito, null)
    w.servidor.listar = lista(distinto, deOtro, cobro())
    w.servidor.verificar = ok(cobro())
    await w.f.tick()
    assert.equal(w.pend().id, UUID(1))
    assert.equal(w.pend().fase, 'esperando')
    assert.equal(w.cuantas('crear'), 1)
  })
}

test('recuperar: no toma un cobro que ya existía antes de crear', async () => {
  const anterior = pagado({ id: UUID(4) })
  const w = mundo({ servidor: { listar: lista(anterior), crear: { red: true } } })
  await w.cobrar({ otraVenta: [UUID(4)] })
  await w.f.tick()
  assert.equal(w.pend().id, null)
})

test('recuperar: si el cobro encontrado ya está pagado, se registra', async () => {
  const w = mundo({ servidor: { crear: { red: true }, listar: [lista(), lista(pagado())] } })
  await w.cobrar()
  assert.equal(w.registros.length, 1)
  assert.equal(w.pend(), null)
})

test('recuperar: sin rastro, "Volver a la venta" recién después de un minuto; el cobro que aparezca después no se registra solo', async () => {
  const w = mundo({ servidor: { crear: { red: true } } })
  await w.cobrar()
  assert.equal(await w.f.abandonar(), false)
  w.ahora += 61_000
  await w.f.tick()
  assert.equal(w.pend().sinRastro, true)
  assert.equal(await w.f.abandonar(), true)
  assert.deepEqual(w.carrito, TICKET())
  w.servidor.listar = lista(pagado())
  await w.f.refrescar()
  await w.f.tick()
  assert.equal(w.registros.length, 0)
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(1)])
})

test('después de "Volver a la venta", un cobro nuevo de la misma venta se registra solo como siempre', async () => {
  const w = mundo({ servidor: { crear: [{ red: true }, creado(cobro({ id: UUID(2) }))] } })
  await w.cobrar()
  w.ahora += 61_000
  await w.f.tick()
  assert.equal(await w.f.abandonar(), true)
  w.carrito = null
  assert.equal((await w.cobrar()).tipo, 'esperando')
  w.servidor.verificar = ok(pagado({ id: UUID(2) }))
  await w.f.verificar()
  assert.deepEqual(w.registros.map((r) => r.id), [UUID(2)])
})

test('si ya hay otro pedido de ese cobro, no queda el cartel de "Registrando…"', async () => {
  const d = diferido()
  const ajeno = cobro({ id: UUID(1) })
  const w = mundo({ servidor: { crear: { status: 409, cuerpo: { cobro: ajeno, error: 'Ya hay uno.' } } } })
  await w.cobrar()
  w.servidor.verificar = () => d.p
  const suelta = w.f.verificarCobro(UUID(1))
  await vuelta()
  assert.equal(w.f.adoptar(UUID(1)), true)
  w.servidor.verificar = ok(pagado())
  await w.f.verificar()
  assert.deepEqual(w.f.mensajes().filter((m) => /Registrando/.test(m.texto)), [])
  d.soltar({ red: true })
  await suelta
  await w.f.tick()
  assert.equal(w.registros.length, 1, 'se registra en la vuelta siguiente')
})

test('recuperar: si listar no responde no se ofrece volver a la venta', async () => {
  const w = mundo({ servidor: { crear: { red: true }, listar: [lista(), { red: true }] } })
  await w.cobrar()
  w.ahora += 120_000
  await w.f.tick()
  assert.notEqual(w.pend().sinRastro, true)
  assert.equal(await w.f.abandonar(), false)
})

// ---------------------------------------------------------------------------
// La espera
// ---------------------------------------------------------------------------
test('la espera sobrevive a recargar: otro flujo con lo guardado sigue consultando', async () => {
  const w = await esperando({ servidor: { verificar: ok(pagado()) } })
  const f2 = Flujo.crearFlujo(w.deps())
  assert.equal(f2.pendiente().id, UUID(1))
  await f2.tick()
  assert.equal(w.registros.length, 1)
  assert.equal(f2.pendiente(), null)
})

test('consulta: sin pedidos superpuestos y nada más después de resuelto', async () => {
  const d = diferido()
  const w = await esperando()
  w.servidor.verificar = () => d.p
  const t1 = w.f.tick()
  await vuelta()
  await w.f.tick()
  await w.f.tick()
  assert.equal(w.cuantas('verificar'), 1)
  d.soltar(ok(pagado()))
  await t1
  await w.f.tick()
  await w.f.tick()
  assert.equal(w.cuantas('verificar'), 1)
  assert.equal(w.registros.length, 1)
})

test('consulta: sin internet o sin sesión no se pide nada y la espera queda', async () => {
  const w = await esperando()
  w.online = false
  await w.f.tick()
  w.online = true
  w.sesion = false
  await w.f.tick()
  assert.deepEqual(w.llamadas, [])
  assert.ok(w.pend())
})

test('en creando el sondeo solo lee (listar); "Verificar" sí llama a verificar', async () => {
  const c = cobro({ estado: 'creando' })
  const w = mundo({ servidor: { crear: creado(c, { aviso: 'sin confirmar' }), verificar: ok(cobro()) } })
  await w.f.cargarEstado()
  await w.cobrar()
  w.llamadas.length = 0
  w.servidor.listar = lista(c)
  await w.f.tick()
  assert.equal(w.cuantas('verificar'), 0)
  await w.f.verificar()
  assert.equal(w.cuantas('verificar'), 1)
  assert.equal(w.pend().cobro.estado, 'pendiente')
})

test('acreditado: registra una vez, avisa y no deja la venta cargada', async () => {
  const w = await esperando({ servidor: { verificar: ok(pagado()) } })
  await w.f.tick()
  assert.equal(w.registros.length, 1)
  assert.deepEqual(w.registros[0].op, {})
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.match(w.f.mensajes()[0].texto, /✓ Acreditado\. Venta registrada\./)
})

for (const estado of ['cancelado', 'vencido', 'fallido']) {
  test(`${estado}: la venta vuelve a quedar cargada y no se registra`, async () => {
    const w = await esperando({ servidor: { verificar: ok(cobro({ estado })) } })
    await w.f.tick()
    assert.deepEqual(w.carrito, TICKET())
    assert.equal(w.pend(), null)
    assert.equal(w.registros.length, 0)
    assert.deepEqual(w.f.avisos(), [])
  })
}

test('si hay otra venta cargada no se pisa: la del cobro queda guardada aparte', async () => {
  const w = await esperando({ servidor: { verificar: [{ red: true }, ok(cobro({ estado: 'vencido' }))] } })
  await w.f.tick()
  assert.equal(w.f.apartar(), true)
  w.carrito = { cart: [{ name: 'otra' }] }
  w.ahora += 10_000
  await w.f.tick()
  assert.deepEqual(w.carrito, { cart: [{ name: 'otra' }] })
  assert.equal(w.f.guardadas().length, 1)
  assert.deepEqual(w.f.guardadas()[0].ticket, TICKET())
  assert.equal(w.f.cargarGuardada(0), false)
  w.carrito = null
  assert.equal(w.f.cargarGuardada(0), true)
  assert.deepEqual(w.carrito, TICKET())
  assert.deepEqual(w.f.guardadas(), [])
})

test('apartar la espera solo cuando no se puede consultar', async () => {
  const w = await esperando({ servidor: { verificar: ok(cobro()) } })
  await w.f.tick()
  assert.equal(w.f.apartar(), false)
  w.online = false
  assert.equal(w.f.apartar(), true)
  assert.equal(w.f.esperaVisible(), false)
  w.f.volver()
  assert.equal(w.f.esperaVisible(), true)
})

test('con un cobro apartado no se ofrece otro cobro automático', async () => {
  const w = await esperando()
  w.online = false
  w.f.apartar()
  w.online = true
  assert.deepEqual(w.f.opciones(TICKET().pay, 'b'), [])
  assert.equal((await w.cobrar()).tipo, 'ocupado')
  assert.equal(w.cuantas('crear'), 0)
})

test('errores de la consulta: se muestran tal como vienen y se sigue esperando', async () => {
  const casos = [
    { status: 409, cuerpo: { cobro: cobro(), error: 'La order de Mercado Pago no coincide con este cobro. Revisalo en Mercado Pago.' } },
    { status: 409, cuerpo: { cobro: cobro(), error: 'El permiso de Mercado Pago venció o se quitó. Volvé a conectar la cuenta.', codigo: 'reconectar' } },
    { status: 502, cuerpo: { cobro: cobro(), error: 'Mercado Pago no respondió.' } },
  ]
  for (const caso of casos) {
    const w = await esperando({ servidor: { verificar: caso } })
    await w.f.tick()
    assert.equal(w.pend().error, caso.cuerpo.error)
    assert.equal(w.carrito, null)
    assert.equal(w.registros.length, 0)
  }
})

test('el servidor ya no conoce el cobro: se puede quitar la espera', async () => {
  const w = await esperando({ servidor: { verificar: { status: 404, cuerpo: { cobro: null, error: 'No se encontró ese cobro.' } } } })
  await w.f.tick()
  assert.ok(w.pend())
  assert.equal(await w.f.abandonar(), true)
  assert.deepEqual(w.carrito, TICKET())
})

test('funciones no instaladas (404 sin cobro): la espera sigue y no se ofrece quitarla, sí apartarla', async () => {
  const w = await esperando({ servidor: { verificar: { status: 404, cuerpo: { message: 'Requested function was not found' } } } })
  await w.f.tick()
  assert.equal(await w.f.abandonar(), false)
  assert.equal(w.f.apartar(), true)
})

test('cancelar: confirmado vuelve la venta; ya pagado la registra; negado sigue esperando', async () => {
  const si = await esperando({ servidor: { cancelar: ok(cobro({ estado: 'cancelado' })) } })
  await si.f.cancelar()
  assert.deepEqual(si.carrito, TICKET())

  const paga = await esperando({ servidor: { cancelar: ok(pagado()) } })
  await paga.f.cancelar()
  assert.equal(paga.registros.length, 1)
  assert.equal(paga.carrito, null)

  const no = await esperando({ servidor: { cancelar: { status: 409, cuerpo: { cobro: cobro(), error: 'Mercado Pago no permitió cancelar el cobro.' } } } })
  await no.f.cancelar()
  assert.equal(no.pend().error, 'Mercado Pago no permitió cancelar el cobro.')
  assert.equal(no.carrito, null)

  const posnet = await esperando({ servidor: { cancelar: ok(cobro({ estado: 'cancelando' })) } })
  await posnet.f.cancelar()
  assert.equal(posnet.pend().cobro.estado, 'cancelando')
})

test('cancelar mientras hay una consulta en vuelo: espera su turno y no actúa sobre algo ya resuelto', async () => {
  const d = diferido()
  const w = await esperando({ servidor: { cancelar: ok(cobro({ estado: 'cancelado' })) } })
  w.servidor.verificar = () => d.p
  const t = w.f.tick()
  await vuelta()
  const c = w.f.cancelar()
  assert.equal(w.f.ocupada(), true)
  assert.equal(w.cuantas('cancelar'), 0)
  d.soltar(ok(pagado()))
  await Promise.all([t, c])
  assert.equal(w.cuantas('cancelar'), 0)
  assert.equal(w.registros.length, 1)
  assert.equal(w.f.ocupada(), false)
})

test('Registrar sin verificar: 200 registra; la cancelación sin confirmar deja el aviso fijo', async () => {
  const w = await esperando({ servidor: { sin_verificar: ok(cobro({ estado: 'cancelado', sin_verificar: true }), { aviso: PODRIA }) } })
  await w.f.sinVerificar()
  assert.equal(w.registros.length, 1)
  assert.equal(w.pend(), null)
  assert.equal(w.f.avisos()[0].texto, PODRIA)
  assert.equal(w.carrito, null)
  assert.match(w.f.mensajes()[0].texto, /sin verificar/i)
})

test('Registrar sin verificar: 409 muestra el error y sigue esperando', async () => {
  for (const [estado, error] of [['pendiente', 'Mercado Pago no permitió cancelar el cobro.'], ['cancelando', 'Esperá a que se confirme la cancelación']]) {
    const w = await esperando({ servidor: { sin_verificar: { status: 409, cuerpo: { cobro: cobro({ estado }), error } } } })
    await w.f.sinVerificar()
    assert.equal(w.pend().error, error)
    assert.equal(w.pend().cobro.estado, estado)
    assert.equal(w.registros.length, 0)
  }
})

test('acreditado tarde: no se registra solo, queda en "por registrar" y la venta no se vuelve a cargar', async () => {
  const w = await esperando({ servidor: { verificar: ok(pagado({ tardio: true })) } })
  await w.f.tick()
  await w.f.tick()
  assert.equal(w.registros.length, 0)
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(1)])
})

test('registrado en otro dispositivo o descartado: termina la espera sin registrar', async () => {
  const otro = await esperando({ servidor: { verificar: ok(pagado({ registra: 'otro', registrado_en: 'x' })) } })
  await otro.f.tick()
  assert.equal(otro.registros.length, 0)
  assert.equal(otro.pend(), null)
  assert.equal(otro.carrito, null)

  const desc = await esperando({ servidor: { verificar: ok(cobro({ estado: 'descartado' })) } })
  await desc.f.tick()
  assert.equal(desc.pend(), null)
  assert.equal(desc.carrito, null)
  assert.equal(desc.f.guardadas().length, 1, 'la venta no se pierde')
})

// ---------------------------------------------------------------------------
// Avisos de plata
// ---------------------------------------------------------------------------
async function conAviso(extra = {}) {
  const w = await esperando({ servidor: { cancelar: ok(cobro({ estado: 'cancelado' }), { aviso: VIVA }), ...extra } })
  await w.f.cancelar()
  w.llamadas.length = 0
  return w
}

test('aviso de plata: queda fijo, sobrevive a recargar y se vuelve a verificar sin bucle apretado', async () => {
  const w = await conAviso({ verificar: ok(cobro({ estado: 'cancelado' }), { aviso: VIVA }) })
  assert.deepEqual(w.carrito, TICKET())
  assert.equal(w.f.avisos()[0].texto, VIVA)
  const f2 = Flujo.crearFlujo(w.deps())
  assert.equal(f2.avisos().length, 1)
  await f2.tick()
  await f2.tick()
  assert.equal(w.cuantas('verificar'), 1)
  w.ahora += 31_000
  await f2.tick()
  assert.equal(w.cuantas('verificar'), 2)
})

test('aviso de plata: solo se va cuando verificar responde sin aviso', async () => {
  const w = await conAviso()
  for (const r of [{ red: true }, { status: 502, cuerpo: { cobro: cobro({ estado: 'cancelado' }), error: 'Mercado Pago no respondió.' } },
    { status: 404, cuerpo: { message: 'no' } }, ok(cobro({ estado: 'cancelado' }), { aviso: NO_ENCONTRADO })]) {
    w.servidor.verificar = r
    await w.f.verificarCobro(UUID(1))
    assert.equal(w.f.avisos().length, 1, JSON.stringify(r))
  }
  assert.equal(w.f.avisos()[0].texto, NO_ENCONTRADO)
  w.servidor.verificar = ok(cobro({ estado: 'cancelado' }))
  await w.f.verificarCobro(UUID(1))
  assert.deepEqual(w.f.avisos(), [])
})

test('aviso de plata: errores reconectar y "no coincide" se muestran tal como vienen', async () => {
  const w = await conAviso()
  w.servidor.verificar = { status: 409, cuerpo: { cobro: cobro({ estado: 'cancelado' }), error: 'La order no coincide.', codigo: 'reconectar' } }
  await w.f.verificarCobro(UUID(1))
  assert.equal(w.f.avisos()[0].error, 'La order no coincide.')
  assert.equal(w.f.avisos()[0].texto, VIVA)
})

test('cancelar un cobro cerrado: primero verificar; sin la order encontrada no se llama a cancelar', async () => {
  const w = await conAviso({ verificar: ok(cobro({ estado: 'cancelado' }), { aviso: NO_ENCONTRADO }) })
  w.servidor.cancelar = ok(cobro({ estado: 'cancelado' }))
  await w.f.cancelarCobro(UUID(1))
  assert.deepEqual(w.acciones(), ['verificar'])
  assert.equal(w.f.avisos().length, 1)

  w.llamadas.length = 0
  w.servidor.verificar = { red: true }
  await w.f.cancelarCobro(UUID(1))
  assert.deepEqual(w.acciones(), ['verificar'])
  assert.equal(w.f.avisos().length, 1)

  w.llamadas.length = 0
  w.servidor.verificar = ok(cobro({ estado: 'cancelado' }), { aviso: VIVA })
  await w.f.cancelarCobro(UUID(1))
  assert.deepEqual(w.acciones(), ['verificar', 'cancelar'])
  assert.deepEqual(w.f.avisos(), [])
})

test('el aviso de "order viva" que reconoce la app es el que manda el servidor', () => {
  const server = readFileSync(new URL('../supabase/functions/_shared/resolver.js', import.meta.url), 'utf8')
  const texto = /ordenViva: '([^']+)'/.exec(server)[1]
  assert.match(texto, Flujo.ORDEN_VIVA)
  for (const otro of [NO_ENCONTRADO, PODRIA]) assert.doesNotMatch(otro, Flujo.ORDEN_VIVA)
})

test('volver a verificar un aviso no pide redibujar las pantallas si las ventas no cambiaron', async () => {
  const w = await conAviso({ verificar: ok(cobro({ estado: 'cancelado' }), { aviso: VIVA }) })
  const pedidos = []
  const f = Flujo.crearFlujo({ ...w.deps(), cambio: (q) => pedidos.push(q) })
  await f.verificarCobro(UUID(1))
  assert.ok(pedidos.length > 0)
  assert.ok(pedidos.every((q) => !q.datos), JSON.stringify(pedidos))
})

test('aviso de plata: descartarlo a mano lo saca', async () => {
  const w = await conAviso()
  w.f.descartarAviso(UUID(1))
  assert.deepEqual(w.f.avisos(), [])
})

test('registrado sin verificar y después se paga: la venta pasa a verificada y no se registra otra', async () => {
  const sv = cobro({ estado: 'cancelado', sin_verificar: true })
  const w = await esperando({ servidor: { sin_verificar: ok(sv, { aviso: PODRIA }) } })
  await w.f.sinVerificar()
  w.servidor.verificar = ok(pagado({ sin_verificar: true, registra: DISP, registrado_en: 'x' }))
  await w.f.verificarCobro(UUID(1))
  assert.deepEqual(w.verificadas, [[UUID(1), '2026-11-28T12:05:00.000Z']])
  assert.equal(w.registros.length, 1)
  assert.deepEqual(w.f.avisos(), [])
  assert.deepEqual(w.f.porRegistrar(), [])
})

test('sin verificar que ya está pagado al registrarlo: queda verificado', async () => {
  const w = await esperando({ servidor: { sin_verificar: ok(pagado({ sin_verificar: true })) } })
  await w.f.sinVerificar()
  assert.equal(w.registros.length, 1)
  assert.equal(w.verificadas.length, 1)
})

test('un cerrado con aviso que resulta pagado pasa a "por registrar"', async () => {
  const w = await conAviso({ verificar: ok(pagado({ tardio: true })) })
  await w.f.verificarCobro(UUID(1))
  assert.deepEqual(w.f.avisos(), [])
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(1)])
  assert.equal(w.registros.length, 0)
})

// ---------------------------------------------------------------------------
// Cobros por registrar
// ---------------------------------------------------------------------------
test('por registrar: solo los automáticos se registran solos', async () => {
  const mio = pagado({ id: UUID(2) }), ajeno = pagado({ id: UUID(3), dispositivo: 'otro' }), tarde = pagado({ id: UUID(4), tardio: true })
  const w = mundo({ servidor: { listar: lista(mio, ajeno, tarde) } })
  await w.f.cargarEstado()
  await w.f.refrescar()
  await w.f.tick()
  assert.deepEqual(w.registros.map((r) => r.id), [UUID(2)])
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(3), UUID(4)])
})

test('por registrar: si ya está registrado acá pero el servidor lo lista, solo se le avisa y no se ofrece', async () => {
  const w = mundo({
    servidor: { listar: lista(pagado({ dispositivo: 'otro' })) }, movimientos: [{ id: `mp-${UUID(1)}-0`, mpCobro: UUID(1) }],
    registrar: () => ({ resultado: 'ya_registrado', avisado: true }),
  })
  await w.f.cargarEstado()
  await w.f.refrescar()
  assert.deepEqual(w.f.porRegistrar(), [])
  await w.f.tick()
  assert.equal(w.registros.length, 1)
  assert.deepEqual(w.f.mensajes(), [])
})

for (const resultado of ['sin_conexion', 'en_curso', 'registrado_sin_avisar']) {
  test(`por registrar: ${resultado} se reintenta después de 30 s, no en cada vuelta`, async () => {
    const r = resultado === 'registrado_sin_avisar' ? { resultado: 'registrado', avisado: false, guardado: true } : { resultado }
    const w = mundo({ servidor: { listar: lista(pagado()) }, registrar: () => r })
    await w.f.cargarEstado()
    await w.f.refrescar()
    await w.f.tick()
    await w.f.tick()
    assert.equal(w.registros.length, 1)
    w.ahora += 31_000
    await w.f.tick()
    assert.equal(w.registros.length, 2)
  })
}

for (const resultado of ['revisar', 'sin_permiso', 'error']) {
  test(`por registrar: ${resultado} no se reintenta solo`, async () => {
    const w = mundo({ servidor: { listar: lista(pagado()) }, registrar: () => ({ resultado, marca: 5 }) })
    await w.f.cargarEstado()
    await w.f.refrescar()
    await w.f.tick()
    w.ahora += 3_600_000
    await w.f.tick()
    assert.equal(w.registros.length, 1)
    assert.equal(w.f.ultimo(UUID(1)).resultado, resultado)
    assert.equal(w.f.porRegistrar().length, 1)
  })
}

test('por registrar: sin caja abierta no se llama; al abrirla se registra', async () => {
  const w = mundo({ servidor: { listar: lista(pagado()) }, sesiones: [] })
  await w.f.cargarEstado()
  await w.f.refrescar()
  await w.f.tick()
  assert.equal(w.registros.length, 0)
  w.sesiones.push({ id: 's2' })
  await w.f.tick()
  assert.equal(w.registros.length, 1)
})

test('Registrar acá fuerza; con un pedido en curso no se manda otro ni se da por usada la confirmación', async () => {
  const d = diferido()
  const w = mundo({ servidor: { listar: lista(pagado({ dispositivo: 'otro' })) }, registrar: () => d.p })
  await w.f.refrescar()
  const una = w.f.registrarAca(UUID(1))
  await vuelta()
  assert.equal(w.f.ocupado(UUID(1)), true)
  assert.equal((await w.f.registrarAca(UUID(1))).resultado, 'ocupado')
  assert.equal((await w.f.confirmarRevisado(UUID(1), 123)).resultado, 'ocupado')
  assert.equal(w.registros.length, 1)
  assert.deepEqual(w.registros[0].op, { forzar: true })
  d.soltar({ resultado: 'sin_caja' })
  await una
  assert.equal(w.f.ocupado(UUID(1)), false)
})

test('revisar: solo se manda la marca que la persona revisó, nunca la de una respuesta sin nueva confirmación', async () => {
  const marcas = [{ resultado: 'revisar', marca: 100 }, { resultado: 'revisar', marca: 200 }]
  const w = mundo({ servidor: { listar: lista(pagado()) }, registrar: () => marcas.shift() || { resultado: 'registrado', avisado: true } })
  await w.f.cargarEstado()
  await w.f.refrescar()
  await w.f.tick()
  const r = await w.f.confirmarRevisado(UUID(1), 100)
  assert.deepEqual(r, { resultado: 'revisar', marca: 200 })
  w.ahora += 3_600_000
  await w.f.tick()
  assert.deepEqual(w.registros.map((x) => x.op), [{}, { forzar: true, revisado: 100 }])
  for (const mala of [null, undefined, true, '200']) assert.equal((await w.f.confirmarRevisado(UUID(1), mala)).resultado, 'error')
  assert.equal(w.registros.length, 2)
})

test('mensajes: uno claro para cada resultado, avisado:false y guardado:false', () => {
  const textos = new Map()
  for (const resultado of Reglas.RESULTADOS) {
    const m = Flujo.mensajeRegistro({ resultado, avisado: true, guardado: true, error: 'detalle' }, pagado())
    assert.ok(m.texto.length > 10, resultado)
    textos.set(resultado, m.texto)
  }
  assert.equal(new Set(textos.values()).size, Reglas.RESULTADOS.length)
  assert.equal(textos.get('registrado'), '✓ Acreditado. Venta registrada.')
  assert.match(textos.get('error'), /detalle/)
  assert.match(textos.get('revisar'), /stock/)
  assert.match(Flujo.mensajeRegistro({ resultado: 'registrado', avisado: false, guardado: true }, pagado()).texto, /avisar/i)
  const sinGuardar = Flujo.mensajeRegistro({ resultado: 'registrado', avisado: true, guardado: false }, pagado())
  assert.equal(sinGuardar.grave, true)
  assert.match(sinGuardar.texto, /no se pudo guardar/i)
  assert.match(Flujo.mensajeRegistro({ resultado: 'ya_registrado', avisado: false }, pagado()).texto, /avisar/i)
  assert.match(Flujo.mensajeRegistro({ resultado: 'registrado', avisado: true, guardado: true }, cobro({ estado: 'cancelado', sin_verificar: true })).texto, /sin verificar/i)
})

test('descartar: saca el cobro; si el servidor se niega se muestra su error; uno sin verificar no se puede', async () => {
  const w = mundo({ servidor: { listar: lista(pagado({ dispositivo: 'otro' })), descartar: [{ status: 409, cuerpo: { cobro: pagado(), error: 'Ese cobro no se puede descartar.' } }, ok(cobro({ estado: 'descartado' }))] } })
  await w.f.refrescar()
  assert.equal(await w.f.descartar(UUID(1)), false)
  assert.equal(w.f.nota(UUID(1)), 'Ese cobro no se puede descartar.')
  assert.equal(w.f.porRegistrar().length, 1)
  assert.equal(await w.f.descartar(UUID(1)), true)
  assert.deepEqual(w.f.porRegistrar(), [])

  const sv = mundo({ servidor: { listar: lista(cobro({ estado: 'cancelado', sin_verificar: true, dispositivo: 'otro' })) } })
  await sv.f.refrescar()
  assert.equal(await sv.f.descartar(UUID(1)), false)
  assert.equal(sv.cuantas('descartar'), 0)
})

test('por registrar: la lista se recuerda sin internet', async () => {
  const w = mundo({ servidor: { listar: lista(pagado({ dispositivo: 'otro' })) } })
  await w.f.refrescar()
  w.online = false
  assert.equal(Flujo.crearFlujo(w.deps()).porRegistrar().length, 1)
})

test('un cobro abierto de otro dispositivo se ve, y se puede verificar y cancelar', async () => {
  const ajeno = cobro({ dispositivo: 'otro' })
  const w = mundo({ servidor: { listar: lista(ajeno), cancelar: ok(cobro({ estado: 'cancelado', dispositivo: 'otro' })) } })
  await w.f.refrescar()
  assert.equal(w.f.abiertos().length, 1)
  await w.f.cancelarCobro(UUID(1))
  assert.deepEqual(w.acciones(), ['listar', 'cancelar'])
  assert.deepEqual(w.f.abiertos(), [])
  assert.equal(w.carrito, null, 'no carga la venta de otro')
})

test('un pedido que nunca contesta no deja la espera trabada', async () => {
  const w = mundo({ servidor: { verificar: () => new Promise(() => {}), crear: creado(cobro()) } })
  w.f = Flujo.crearFlujo({ ...w.deps(), plazo: 20 })
  await w.cobrar()
  await w.f.verificar()
  assert.equal(w.pend().falla, true)
  assert.equal(w.f.ocupada(), false)
})

test('un "preparando" abandonado (la app se cerró antes de pedir) devuelve la venta después de un minuto', async () => {
  const w = mundo()
  w.almacen.setItem('caja_mp_pendiente', JSON.stringify({ token: 't', fase: 'preparando', id: null, datos: datos(), ticket: TICKET(), total: 2000, monto: 2000, ts: w.ahora }))
  await w.f.tick()
  assert.equal(w.carrito, null)
  w.ahora += 61_000
  await w.f.tick()
  assert.deepEqual(w.carrito, TICKET())
  assert.equal(w.pend(), null)
  assert.equal(w.cuantas('crear'), 0)
})

test('dos pestañas: solo la que saca la espera guardada devuelve la venta', async () => {
  const w = await esperando({ servidor: { verificar: ok(cobro({ estado: 'vencido' })) } })
  const d = diferido()
  w.servidor.verificar = () => d.p
  const f2 = Flujo.crearFlujo(w.deps())
  let cargas = 0
  const base = w.deps().ticket
  const cuenta = { ...base, cargar: (t) => { cargas++; return base.cargar(t) } }
  const f3 = Flujo.crearFlujo({ ...w.deps(), ticket: cuenta })
  const f4 = Flujo.crearFlujo({ ...w.deps(), ticket: cuenta })
  const todo = [f3.tick(), f4.tick()]
  await vuelta()
  d.soltar(ok(cobro({ estado: 'vencido' })))
  await Promise.all(todo)
  assert.equal(cargas, 1)
  assert.equal(f2.pendiente(), null)
  assert.deepEqual(w.f.guardadas(), [])
})

// ---------------------------------------------------------------------------
// Negativas, cancelar un cerrado y carreras
// ---------------------------------------------------------------------------
for (const [boton, accion] of [['cancelar', 'cancelar'], ['sinVerificar', 'sin_verificar']]) {
  test(`${accion} negado: el error no lo borra la consulta siguiente y se puede dejar la espera a un lado`, async () => {
    const w = await esperando({ servidor: { [accion]: { status: 409, cuerpo: { cobro: cobro(), error: 'Mercado Pago no permitió cancelar el cobro.' } }, verificar: ok(cobro()) } })
    await w.f[boton]()
    await w.f.tick()
    await w.f.tick()
    assert.equal(w.cuantas('verificar') >= 1, true)
    assert.equal(w.pend().errorAccion, 'Mercado Pago no permitió cancelar el cobro.')
    assert.equal(w.f.puedeApartar(), true)
    await w.f.verificar()
    assert.equal(w.pend().errorAccion, null, 'el botón siguiente lo limpia')
    assert.equal(w.f.puedeApartar(), false)
  })
}

test('con la cancelación en curso o sin confirmar la order también se puede dejar la espera a un lado', async () => {
  const w = await esperando({ servidor: { cancelar: ok(cobro({ estado: 'cancelando' })) } })
  assert.equal(w.f.puedeApartar(), false)
  await w.f.cancelar()
  assert.equal(w.f.puedeApartar(), true)
  const c = mundo({ servidor: { crear: creado(cobro({ estado: 'creando' }), { aviso: 'sin confirmar' }) } })
  await c.cobrar()
  assert.equal(c.f.puedeApartar(), true)
})

test('cancelar que encuentra el cobro ya cerrado sin verificar: verifica, porque cancelar no busca la order', async () => {
  const sv = cobro({ estado: 'cancelado', sin_verificar: true })
  const w = await esperando({ servidor: { cancelar: ok(sv), verificar: ok(sv, { aviso: NO_ENCONTRADO }) } })
  await w.f.cancelar()
  assert.deepEqual(w.acciones().slice(0, 2), ['cancelar', 'verificar'])
  assert.equal(w.f.avisos()[0].texto, NO_ENCONTRADO)
  assert.equal(w.registros.length, 1)

  const ajeno = cobro({ dispositivo: 'otro', estado: 'cancelado', sin_verificar: true })
  const o = mundo({ servidor: { listar: lista(cobro({ dispositivo: 'otro' })), cancelar: ok(ajeno), verificar: ok(ajeno, { aviso: VIVA }) } })
  await o.f.refrescar()
  await o.f.cancelarCobro(UUID(1))
  assert.deepEqual(o.acciones(), ['listar', 'cancelar', 'verificar'])
  assert.equal(o.f.avisos()[0].texto, VIVA)
})

test('una lista vieja que llega durante el registro no hace desaparecer un cobro que no se pudo registrar', async () => {
  const d = diferido()
  const w = mundo({ servidor: { listar: lista(pagado()) }, registrar: () => d.p })
  await w.f.refrescar()
  const una = w.f.registrarAca(UUID(1))
  w.servidor.listar = lista(cobro())
  await w.f.refrescar()
  d.soltar({ resultado: 'sin_conexion' })
  await una
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(1)])
})

test('recuperar compara contra la venta como la guarda el servidor (normalizarVenta)', async () => {
  const { normalizarVenta } = await import('../supabase/functions/_shared/resolver.js')
  const r = Reglas.ventaParaCobro({
    lineas: [{ productId: null, name: '  Baño  ', price: 1.15, qty: 3 }, { productId: 'uni', name: 'Pipeta', price: 1000, qty: 1 }],
    ajuste: -10, cliente: '  Luna  ', pagos: [{ method: 'qr', account: '' }, { method: 'efectivo', amount: 100, account: 'c' }, { method: 'transferencia', amount: 50 }],
    auto: 0, via: 'qr', cuentaPorDefecto: 'b', sesionId: 's1', dispositivo: DISP,
  })
  const s = normalizarVenta(r.datos)
  const delServidor = cobro({ cuenta: s.cuenta, via: s.via, venta: JSON.parse(JSON.stringify(s.venta)), sesion_id: s.sesionId })
  assert.equal(Flujo.coincide(delServidor, { datos: r.datos, previos: [] }), true)
})

// ---------------------------------------------------------------------------
// Un cobro que se apartó alguna vez no se registra solo nunca
// ---------------------------------------------------------------------------
const sinSolos = async (w, f = w.f) => {
  await f.tick()
  w.ahora += 61_000
  await f.refrescar()
  await f.tick()
  assert.equal(w.registros.length, 0, 'no se registra solo')
}
const instrucciones = (texto) => {
  for (const parte of [/Registrar acá/, /fue esta venta y no se cobró nada más/, /Descartar/, /se cobró de otra forma/, /Mercado Pago/]) {
    assert.match(texto, parte)
  }
}
// Una espera apartada porque la consulta no responde.
async function apartada(servidor = {}) {
  const w = await esperando({ servidor: { verificar: { red: true }, ...servidor } })
  await w.f.tick()
  assert.equal(w.f.apartar(), true)
  return w
}

test('apartado y después pagado: no se registra, queda "por registrar" con instrucciones', async () => {
  const w = await apartada()
  w.servidor.verificar = ok(pagado())
  w.servidor.listar = lista(pagado())
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.match(w.f.mensajes()[0].texto, /no se registró solo/i)
  await sinSolos(w)
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(1)])
  instrucciones(w.f.explicacion(w.f.porRegistrar()[0]))
})

test('apartado mientras el posnet cancelaba y después pagado: tampoco se registra', async () => {
  const w = await esperando({ servidor: { cancelar: ok(cobro({ via: 'point', estado: 'cancelando' })) } })
  await w.f.cancelar()
  assert.equal(w.f.apartar(), true)
  w.servidor.verificar = ok(pagado({ via: 'point' }))
  w.servidor.listar = lista(pagado({ via: 'point' }))
  await w.f.tick()
  await sinSolos(w)
  assert.equal(w.f.porRegistrar().length, 1)
  instrucciones(w.f.explicacion(w.f.porRegistrar()[0]))
})

test('apartado y vuelto a la espera con "Volver a la espera": sigue sin registrarse solo', async () => {
  const w = await apartada()
  w.f.volver()
  w.servidor.verificar = ok(pagado())
  w.servidor.listar = lista(pagado())
  await w.f.verificar()
  await sinSolos(w)
})

test('apartado: después de recargar no se registra solo, ni por la consulta ni por la lista', async () => {
  const w = await apartada()
  w.servidor.verificar = ok(pagado())
  w.servidor.listar = lista(pagado())
  const f2 = Flujo.crearFlujo(w.deps())
  await f2.tick()
  await sinSolos(w, f2)

  const l = await apartada()
  l.almacen.removeItem('caja_mp_pendiente') // la espera ya no está: solo llega por la lista
  l.servidor.listar = lista(pagado())
  await sinSolos(l, Flujo.crearFlujo(l.deps()))
})

test('apartado en una pestaña: otra pestaña que ya estaba consultando tampoco lo registra', async () => {
  const w = await apartada()
  const d = diferido()
  const otra = Flujo.crearFlujo(w.deps())
  w.servidor.verificar = () => d.p
  const t = otra.tick()
  await vuelta()
  d.soltar(ok(pagado()))
  w.servidor.listar = lista(pagado())
  await t
  await sinSolos(w, otra)
})

test('apartado sin id (creando) que aparece más tarde ya pagado: no se registra solo', async () => {
  for (const abandonarAntes of [false, true]) {
    const w = mundo({ servidor: { crear: { red: true } } })
    await w.cobrar()
    assert.equal(w.f.apartar(), true)
    if (abandonarAntes) {
      w.ahora += 61_000
      await w.f.tick()
      assert.equal(await w.f.abandonar(), true)
    }
    w.servidor.listar = lista(pagado())
    await w.f.tick()
    await sinSolos(w)
    assert.equal(w.f.porRegistrar().length, 1)
    instrucciones(w.f.explicacion(w.f.porRegistrar()[0]))
  }
})

test('apartado mientras crear estaba en vuelo: el 201 no le devuelve el registro automático', async () => {
  const d = diferido()
  const w = mundo({ servidor: { crear: () => d.p } })
  const creando = w.cobrar()
  while (!w.cuantas('crear')) await vuelta()
  w.online = false
  assert.equal(w.f.apartar(), true)
  w.online = true
  d.soltar(creado(cobro()))
  await creando
  w.servidor.verificar = ok(pagado())
  w.servidor.listar = lista(pagado())
  await w.f.tick()
  await sinSolos(w)
})

test('apartado, soltado y adoptado por un 409: sigue sin registrarse solo', async () => {
  const w = mundo({ servidor: { crear: [{ red: true }, { status: 409, cuerpo: { cobro: cobro(), error: 'Ya hay uno.' } }] } })
  await w.cobrar()
  w.f.apartar()
  w.ahora += 61_000
  await w.f.tick()
  assert.equal(await w.f.abandonar(), true)
  assert.equal((await w.cobrar()).adoptable, UUID(1))
  assert.equal(w.f.adoptar(UUID(1)), true)
  w.servidor.verificar = ok(pagado())
  w.servidor.listar = lista(pagado())
  await w.f.verificar()
  await sinSolos(w)
})

test('apartado y "Registrar sin verificar": no se registra solo y no se puede descartar', async () => {
  const sv = cobro({ estado: 'cancelado', sin_verificar: true })
  const w = await apartada({ sin_verificar: ok(sv) })
  w.servidor.listar = lista(sv)
  await w.f.sinVerificar()
  await sinSolos(w)
  const texto = w.f.explicacion(w.f.porRegistrar()[0])
  assert.match(texto, /Registrar acá/)
  assert.match(texto, /sin verificar y no se puede descartar/)
  assert.match(texto, /Mercado Pago/)
  assert.doesNotMatch(texto, /tocá "Descartar"/i)
  assert.equal(await w.f.descartar(UUID(1)), false)
  await w.f.registrarAca(UUID(1))
  assert.equal(w.registros.length, 1, 'a mano sí se puede')
})

test('apartar: si no se puede dejar anotado, no se aparta', async () => {
  const w = await esperando({ servidor: { verificar: { red: true } } })
  await w.f.tick()
  const guardar = w.almacen.setItem
  w.almacen.setItem = (k, v) => { if (k === 'caja_mp_soltados') throw new Error('lleno'); guardar(k, v) }
  assert.equal(w.f.apartar(), false)
  assert.equal(w.f.esperaVisible(), true)
})

test('un cobro común que no se registra solo no lleva la explicación de apartado', async () => {
  const w = mundo({ servidor: { listar: lista(pagado({ dispositivo: 'otro' })) } })
  await w.f.refrescar()
  assert.equal(w.f.explicacion(w.f.porRegistrar()[0]), null)
})

// ---------------------------------------------------------------------------
// Una espera que nuestro servidor ya no atiende se puede quitar
// ---------------------------------------------------------------------------
const NO_INSTALADA = { status: 404, cuerpo: { message: 'Requested function was not found' } }
const MIN = 60_000
// Deja pasar `minutos` consultando una vez por minuto (0: una consulta ahora).
const consultarA = async (w, minutos, f = w.f) => {
  if (!minutos) await f.tick()
  for (let i = 0; i < minutos; i++) { w.ahora += MIN; await f.tick() }
}

for (const [nombre, falla] of [['404 sin cobro', NO_INSTALADA], ['500 sin cuerpo', { status: 500, cuerpo: null }],
  ['502 con el cobro', { status: 502, cuerpo: { cobro: cobro(), error: 'Mercado Pago no respondió.' } }]]) {
  test(`quitar la espera: recién tras 10 minutos seguidos de ${nombre}; después se puede cerrar y no se registra solo`, async () => {
    const w = await esperando({ servidor: { verificar: falla } })
    w.servidor.listar = falla
    await consultarA(w, 0)
    await consultarA(w, 9)
    assert.equal(w.f.puedeQuitar(), false)
    assert.equal(await w.f.quitarEspera(), false)
    await consultarA(w, 1)
    assert.equal(w.f.puedeQuitar(), true)
    assert.ok((await w.f.revisarCierre('s1')).bloqueo, 'mientras está la espera no se cierra')
    assert.equal(await w.f.quitarEspera(), true)
    assert.equal(w.pend(), null)
    assert.equal(w.carrito, null, 'sin comprobar, la venta no vuelve a Vender')
    assert.deepEqual(w.f.guardadas().map((g) => g.ticket), [TICKET()])
    assert.equal((await w.f.revisarCierre('s1')).bloqueo, null)
    w.servidor.listar = lista(pagado())
    await sinSolos(w)
    instrucciones(w.f.explicacion(w.f.porRegistrar()[0]))
  })
}

test('quitar la espera: sin internet o sin red no se ofrece nunca, y cortan la cuenta', async () => {
  const w = await esperando({ servidor: { verificar: { red: true } } })
  await consultarA(w, 0)
  await consultarA(w, 60)
  assert.equal(w.f.puedeQuitar(), false)

  w.servidor.verificar = NO_INSTALADA
  await consultarA(w, 0)
  w.online = false
  await consultarA(w, 30)
  assert.equal(w.f.puedeQuitar(), false)
  w.online = true
  await consultarA(w, 0)
  assert.equal(w.f.puedeQuitar(), false, 'la cuenta empieza de nuevo')
  await consultarA(w, 10)
  assert.equal(w.f.puedeQuitar(), true)
  w.online = false
  assert.equal(w.f.puedeQuitar(), false)
})

test('quitar la espera: cualquier respuesta buena reinicia la cuenta', async () => {
  const w = await esperando({ servidor: { verificar: NO_INSTALADA } })
  await consultarA(w, 0)
  await consultarA(w, 9)
  w.servidor.verificar = ok(cobro())
  await consultarA(w, 0)
  w.servidor.verificar = NO_INSTALADA
  await consultarA(w, 2)
  assert.equal(w.f.puedeQuitar(), false)
  await consultarA(w, 10)
  assert.equal(w.f.puedeQuitar(), true)
  w.servidor.verificar = { status: 409, cuerpo: { cobro: cobro(), error: 'Mercado Pago no permitió cancelar el cobro.' } }
  await consultarA(w, 0)
  assert.equal(w.f.puedeQuitar(), false, 'el servidor volvió a contestar')
})

test('quitar la espera: el comienzo de la falla sobrevive a recargar', async () => {
  const w = await esperando({ servidor: { verificar: NO_INSTALADA } })
  w.servidor.listar = NO_INSTALADA
  await consultarA(w, 0)
  await consultarA(w, 6)
  const f2 = Flujo.crearFlujo(w.deps())
  await consultarA(w, 4, f2)
  assert.equal(f2.puedeQuitar(), true)
})

test('quitar la espera: el tiempo sin consultar (app cerrada, sin sesión, dormido) no cuenta como falla', async () => {
  const w = await esperando({ servidor: { verificar: { status: 502, cuerpo: { cobro: cobro(), error: 'x' } } } })
  await consultarA(w, 0)
  w.ahora += 12 * 60 * MIN
  const f2 = Flujo.crearFlujo(w.deps())
  assert.equal(f2.puedeQuitar(), false, 'antes de consultar nada')
  assert.equal(await f2.quitarEspera(), false)
  await consultarA(w, 0, f2)
  assert.equal(f2.puedeQuitar(), false, 'la cuenta empieza de nuevo')
  await consultarA(w, 9, f2)
  assert.equal(f2.puedeQuitar(), false)
  await consultarA(w, 1, f2)
  assert.equal(f2.puedeQuitar(), true)
})

test('quitar la espera: un hueco de más de 2 minutos reinicia la cuenta, y hace falta una falla reciente', async () => {
  const w = await esperando({ servidor: { verificar: NO_INSTALADA } })
  await consultarA(w, 0)
  await consultarA(w, 9)
  w.sesion = false
  await consultarA(w, 3)
  w.sesion = true
  await consultarA(w, 1)
  assert.equal(w.f.puedeQuitar(), false)
  await consultarA(w, 10)
  assert.equal(w.f.puedeQuitar(), true)
  w.ahora += 2 * MIN
  assert.equal(w.f.puedeQuitar(), true)
  w.ahora += 1000
  assert.equal(w.f.puedeQuitar(), false, 'la última falla ya es vieja')
  w.ahora -= 20 * MIN
  assert.equal(w.f.puedeQuitar(), false, 'el reloj hacia atrás tampoco')
})

// ---------------------------------------------------------------------------
// Una espera sin id y su cobro son una sola cosa
// ---------------------------------------------------------------------------
// Se perdió la respuesta de crear y la lista todavía no lo traía.
async function sinId(extra = {}) {
  const w = mundo({ servidor: { crear: { red: true } }, ...extra })
  await w.f.cargarEstado()
  await w.cobrar()
  w.ahora += 61_000
  await w.f.tick()
  assert.equal(w.pend().id, null)
  assert.equal(w.pend().sinRastro, true)
  w.ahora += 3000 // la vuelta siguiente, 3 s después
  return w
}
const cargarVenta = (w, c = pagado(), ts = w.ahora) =>
  w.movimientos.push(...Reglas.movimientosDeCobro(c, new Date(ts).toISOString(), 's1'))
const aparecePagado = (w, c = pagado()) => { w.servidor.listar = lista(c); w.servidor.verificar = ok(c) }
const resuelta = (w) => {
  assert.equal(w.registros.length, 1)
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null, 'la venta vendida no vuelve a Vender')
  assert.deepEqual(w.f.guardadas(), [])
}

test('sin id, al reabrir (lista y después la vuelta): la espera adopta el cobro y se resuelve', async () => {
  const w = await sinId()
  aparecePagado(w)
  const f2 = Flujo.crearFlujo(w.deps())
  await f2.cargarEstado()
  await f2.refrescar()
  assert.equal(w.pend().id, UUID(1), 'la adoptó antes de que nadie pueda registrarlo')
  assert.deepEqual(f2.porRegistrar(), [], 'no se ofrece por separado')
  assert.equal(w.registros.length, 0)
  await f2.tick()
  resuelta(w)
  assert.equal(await f2.abandonar(), false)
  assert.equal(w.carrito, null)
})

test('sin id, en una sola vuelta (consulta, lista y registro a la vez): una venta y la espera resuelta', async () => {
  const w = await sinId()
  aparecePagado(w)
  w.ahora += 61_000
  await w.f.tick()
  await w.f.tick()
  resuelta(w)
})

test('sin id, el cobro adoptado de la lista se resuelve aunque verificar no conteste', async () => {
  const w = await sinId()
  w.servidor.listar = lista(pagado())
  w.servidor.verificar = { status: 502, cuerpo: null }
  await w.f.refrescar()
  await w.f.tick()
  resuelta(w)
})

test('sin id: un cobro abierto o sin verificar adoptado de la lista sigue el camino normal', async () => {
  const w = await sinId()
  w.servidor.listar = lista(cobro())
  w.servidor.verificar = ok(cobro())
  await w.f.refrescar()
  assert.equal(w.pend().id, UUID(1))
  assert.notEqual(w.pend().sinRastro, true)
  assert.equal(await w.f.abandonar(), false)
  assert.equal(w.carrito, null)

  const s = await sinId()
  const sv = cobro({ estado: 'cancelado', sin_verificar: true })
  s.servidor.listar = lista(sv)
  s.servidor.verificar = ok(sv, { aviso: NO_ENCONTRADO })
  await s.f.refrescar()
  await s.f.tick()
  resuelta(s)
  assert.equal(s.f.avisos()[0].texto, NO_ENCONTRADO, 'el aviso de plata no se pierde')
})

test('sin id, con crear todavía en vuelo: la lista no lo registra por fuera de la espera', async () => {
  const d = diferido()
  const w = mundo({ servidor: { crear: () => d.p } })
  await w.f.cargarEstado()
  const creando = w.cobrar()
  while (!w.cuantas('crear')) await vuelta()
  aparecePagado(w)
  w.ahora += 61_000
  await w.f.tick()
  assert.equal(w.registros.length, 0)
  assert.equal(w.pend().id, UUID(1))
  d.soltar(creado(cobro()))
  await creando
  await w.f.tick()
  resuelta(w)
})

test('sin id, dos pestañas: la que lista lo adopta en la espera compartida y queda una sola venta', async () => {
  // Entre pestañas, que no se duplique lo asegura el motor (bloqueo y marca): acá,
  // un registrar que como él carga la venta una sola vez. Con el motor real: pantallas-app.
  let w = null
  w = await sinId({
    registrar: (c) => {
      if (!w.movimientos.some((m) => m.mpCobro === c.id)) cargarVenta(w, c)
      return { resultado: 'ya_registrado', avisado: true }
    },
  })
  aparecePagado(w)
  const b = Flujo.crearFlujo(w.deps())
  await b.refrescar()
  assert.equal(w.pend().id, UUID(1), 'queda en la espera compartida')
  assert.deepEqual(w.f.porRegistrar(), [])
  assert.equal(await w.f.abandonar(), false)
  await Promise.all([b.tick(), w.f.tick()])
  await w.f.tick()
  await b.tick()
  assert.equal(w.movimientos.length, 1)
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.deepEqual(w.f.guardadas(), [])
})

test('sin id, mientras se registra no se puede apartar ni volver a la venta', async () => {
  const d = diferido()
  const w = await sinId({ registrar: () => d.p })
  aparecePagado(w)
  await w.f.refrescar()
  const t = w.f.tick()
  for (let i = 0; i < 5; i++) await vuelta()
  assert.equal(w.registros.length, 1)
  assert.equal(w.f.apartar(), false)
  assert.equal(await w.f.abandonar(), false)
  d.soltar({ resultado: 'registrado', avisado: true, guardado: true })
  await t
  assert.equal(w.carrito, null)
})

test('sin id: un cobro igual que ya existía antes de crear sigue su camino y la espera no lo toma', async () => {
  const viejo = pagado({ id: UUID(4) })
  const w = mundo({ servidor: { listar: lista(viejo), crear: { red: true } } })
  await w.cobrar({ otraVenta: [UUID(4)] })
  await w.f.refrescar()
  await w.f.tick()
  assert.equal(w.pend().id, null)
  assert.deepEqual(w.registros.map((r) => r.id), [UUID(4)])
})

test('sin id y apartado: al adoptarlo se respeta la marca y no se registra solo', async () => {
  const w = await sinId()
  w.online = false
  assert.equal(w.f.apartar(), true)
  w.online = true
  aparecePagado(w)
  await w.f.refrescar()
  await w.f.tick()
  await w.f.tick()
  assert.equal(w.registros.length, 0)
  assert.equal(w.pend(), null)
  instrucciones(w.f.explicacion(w.f.porRegistrar()[0]))
})

// ---------------------------------------------------------------------------
// El servidor dice cuál es el cobro de una espera sin id (`propios`), no el parecido
// ---------------------------------------------------------------------------
const registradoPorOtro = (extra = {}) => pagado({ registra: 'otro', registrado_en: '2031-03-10T12:01:00.000Z', ...extra })
const noVuelve = (w, mensaje) => {
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null, 'la venta no vuelve a Vender')
  assert.deepEqual(w.f.guardadas(), [])
  assert.match(w.f.mensajes()[0].texto, mensaje)
}

const conDispositivo = (w) => w.llamadas.filter((l) => l.accion === 'listar').map((l) => l.dispositivo || null)

test('el sondeo sin nada propio por resolver no pide los cobros propios (dispositivo)', async () => {
  // quieto, con un cobro abierto de otro dispositivo y con uno pagado esperando a alguien
  for (const cobros of [[], [cobro({ dispositivo: 'otro' })], [pagado({ dispositivo: 'otro' })]]) {
    const w = mundo({ servidor: { listar: lista(...cobros) } })
    await w.f.cargarEstado()
    await w.f.refrescar()
    for (let i = 0; i < 5; i++) { w.ahora += 61_000; await w.f.tick() }
    await w.f.revisarCierre('s1')
    assert.ok(w.cuantas('listar') >= 6)
    assert.deepEqual([...new Set(conDispositivo(w))], [null], JSON.stringify(cobros.map((c) => c.estado)))
  }
  // con la espera ya identificada, también en 'creando' (que se sigue solo con listar)
  for (const c of [cobro(), cobro({ estado: 'creando' })]) {
    const w = mundo({ servidor: { crear: creado(c), verificar: ok(c), listar: [lista(), lista(c)] } })
    await w.f.cargarEstado()
    await w.cobrar()
    w.llamadas.length = 0
    for (let i = 0; i < 3; i++) { w.ahora += 61_000; await w.f.tick() }
    assert.ok(w.cuantas('listar') >= 3)
    assert.deepEqual([...new Set(conDispositivo(w))], [null], c.estado)
  }
})

test('lo que decide con los cobros propios los sigue pidiendo (dispositivo)', async () => {
  // antes de crear
  const w = mundo({ servidor: { crear: creado(cobro()) } })
  await w.cobrar()
  assert.deepEqual(conDispositivo(w), [DISP])
  // al buscar una espera sin id, también desde el sondeo de la lista
  const s = await sinId()
  s.llamadas.length = 0
  s.ahora += 61_000
  await s.f.tick()
  await s.f.refrescar()
  assert.deepEqual([...new Set(conDispositivo(s))], [DISP])
  // "Volver a la venta"
  s.llamadas.length = 0
  assert.equal(await s.f.abandonar(), true)
  assert.deepEqual(conDispositivo(s), [DISP])
  // un cobro que el servidor dice no conocer
  const n = await esperando({ servidor: { verificar: { status: 404, cuerpo: { cobro: null, error: 'No se encontró ese cobro.' } } } })
  await n.f.tick()
  n.llamadas.length = 0
  assert.equal(await n.f.abandonar(), true)
  assert.deepEqual(conDispositivo(n), [DISP])
})

test('sin id: otro dispositivo lo registró (solo figura en propios): la espera termina sin devolver la venta', async () => {
  const w = await sinId()
  w.servidor.listar = listaCon([registradoPorOtro()])
  await w.f.tick()
  noVuelve(w, /ya está registrada|registrado desde otro dispositivo/i)
  assert.equal(w.registros.length, 0)
})

test('sin id: registrado en este dispositivo pero sin avisar al servidor: termina sin devolver la venta', async () => {
  const w = await sinId({ registrar: () => ({ resultado: 'ya_registrado', avisado: true }) })
  cargarVenta(w)
  w.servidor.listar = listaCon([pagado()], [pagado()])
  await w.f.refrescar()
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.equal(w.movimientos.length, 1)
})

test('sin id: descartado en otro lado: lo dice y no vuelve a Vender sola', async () => {
  const w = await sinId()
  const d = cobro({ estado: 'descartado' })
  w.servidor.listar = listaCon([d])
  w.servidor.verificar = ok(d)
  await w.f.tick()
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.equal(w.f.guardadas().length, 1, 'queda guardada aparte, a la vista')
  assert.match(w.f.mensajes()[0].texto, /se descartó/)
})

test('sin id: propios lo trae fallido: se verifica y recién ahí vuelve la venta', async () => {
  const w = await sinId()
  const c = cobro({ estado: 'fallido' })
  w.servidor.listar = listaCon([c])
  w.servidor.verificar = ok(c)
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.deepEqual(w.carrito, TICKET())
})

test('una venta igual sincronizada de otro cobro no termina la espera: ni con la lista bien ni caída', async () => {
  for (const listar of [lista(), { red: true }, { status: 500, cuerpo: null }]) {
    const w = await sinId()
    w.servidor.listar = listar
    w.ahora += 3 * 60 * MIN
    cargarVenta(w, pagado({ id: UUID(8), dispositivo: 'otro' }))
    await w.f.tick()
    await w.f.tick()
    assert.ok(w.pend(), JSON.stringify(listar))
    assert.deepEqual(w.f.mensajes().filter((m) => /ya está registrada/i.test(m.texto)), [])
  }
  const w = await sinId()
  cargarVenta(w, pagado({ id: UUID(8), dispositivo: 'otro' }))
  assert.equal(await w.f.abandonar(), true, 'el cobro nunca llegó al servidor: la venta vuelve')
  assert.deepEqual(w.carrito, TICKET())
})

test('un cobro propio igual de antes (ya registrado) queda excluido por la lista previa a crear', async () => {
  const anterior = registradoPorOtro({ id: UUID(6), registra: DISP })
  const w = mundo({ servidor: { crear: { red: true }, listar: listaCon([anterior]) } })
  await w.cobrar()
  w.ahora += 61_000
  await w.f.tick()
  assert.equal(w.pend().id, null)
  assert.equal(w.pend().sinRastro, true)
  assert.equal(await w.f.abandonar(), true)
  assert.deepEqual(w.carrito, TICKET())
})

test('un servidor que no manda propios es "no se puede comprobar": no se adopta, no se registra, no se vuelve', async () => {
  const w = mundo({ servidor: { crear: { red: true } } })
  w.servidorViejo = true
  await w.f.cargarEstado()
  await w.cobrar()
  w.ahora += 61_000
  await w.f.tick()
  assert.notEqual(w.pend().sinRastro, true)
  assert.equal(w.pend().sinComprobar, true)
  w.servidor.listar = lista(pagado())
  w.ahora += 61_000
  await w.f.refrescar()
  await w.f.tick()
  assert.equal(w.pend().id, null, 'sin propios no se adopta')
  assert.equal(w.registros.length, 0, 'ni se registra por fuera de la espera')
  assert.deepEqual(w.f.porRegistrar(), [])
  assert.equal(await w.f.abandonar(), false)
  assert.equal(w.carrito, null)
  assert.equal(w.f.puedeQuitarSinVenta(), true)

  // el servidor se actualiza: sin la marca de antes de crear, sigue sin poder comprobarse
  w.servidorViejo = false
  w.servidor.listar = lista()
  await w.f.tick()
  assert.equal(await w.f.abandonar(), false)
  assert.ok(w.pend())
})

test('propios que no alcanza (cortado o espera vieja) es "no se puede comprobar"; lo que sí aparece vale', async () => {
  for (const desde of [SERVIDOR_AHORA, '2031-03-10T12:30:00.000Z', '2031-03-10T11:59:30.000Z', 'no es una fecha']) {
    const w = await sinId()
    w.servidor.listar = listaCon([], [], desde)
    await w.f.tick()
    assert.equal(w.pend().sinComprobar, true, desde)
    assert.notEqual(w.pend().sinRastro, true, desde)
    assert.equal(await w.f.abandonar(), false, desde)
    assert.equal(w.carrito, null)
  }
  const w = await sinId()
  w.servidor.listar = listaCon([registradoPorOtro()], [], '2031-03-10T12:30:00.000Z')
  await w.f.tick()
  noVuelve(w, /registrad/i)
})

test('una espera más vieja que la ventana: su cobro en `cobros` no se registra por fuera', async () => {
  const w = await sinId()
  w.servidor.listar = listaCon([], [pagado()], '2031-03-12T12:00:00.000Z')
  await w.f.refrescar()
  await w.f.tick()
  await w.f.tick()
  assert.equal(w.registros.length, 0)
  assert.deepEqual(w.f.porRegistrar(), [])
  assert.ok(w.pend())
})

test('"Volver a la venta" pide una respuesta nueva: lo que otro registró recién no vuelve a Vender', async () => {
  const w = await sinId()
  w.servidor.listar = listaCon([registradoPorOtro()])
  const antes = w.cuantas('listar')
  assert.equal(await w.f.abandonar(), false)
  assert.ok(w.cuantas('listar') > antes)
  noVuelve(w, /registrad/i)
})

test('"Volver a la venta": si propios trae el cobro sin registrar, la espera lo toma', async () => {
  const w = await sinId()
  aparecePagado(w)
  assert.equal(await w.f.abandonar(), false)
  resuelta(w)
})

test('"Volver a la venta": sin internet o con errores no vuelve, y se ofrece quitar sin devolver la venta', async () => {
  for (const romper of [(w) => { w.servidor.listar = { red: true } }, (w) => { w.servidor.listar = { status: 500, cuerpo: null } }, (w) => { w.online = false }]) {
    const w = await sinId()
    romper(w)
    assert.equal(await w.f.abandonar(), false)
    assert.ok(w.pend())
    assert.equal(w.carrito, null)
    assert.equal(w.f.puedeQuitarSinVenta(), true)
  }
})

test('quitar sin devolver la venta: no la devuelve, deja la marca y permite cerrar', async () => {
  const w = await sinId()
  w.online = false
  assert.equal(w.f.puedeQuitarSinVenta(), true)
  assert.equal(w.f.quitarSinVenta(), true)
  noVuelve(w, /Ventas.*Mercado Pago/s)
  assert.equal((await w.f.revisarCierre('s1')).bloqueo, null)
  w.online = true
  w.servidor.listar = lista(pagado())
  await sinSolos(w)
  instrucciones(w.f.explicacion(w.f.porRegistrar()[0]))
})

test('quitar sin devolver la venta: solo cuando no se puede comprobar', async () => {
  const bien = await sinId()
  assert.equal(bien.f.puedeQuitarSinVenta(), false, 'la comprobación anda')
  assert.equal(bien.f.quitarSinVenta(), false)
  const conId = await esperando({ servidor: { verificar: { red: true } } })
  await conId.f.tick()
  assert.equal(conId.f.puedeQuitarSinVenta(), false)
  conId.online = false
  assert.equal(conId.f.puedeQuitarSinVenta(), false, 'una espera con id no se tira así')

  const w = await sinId()
  w.servidor.listar = { red: true }
  await w.f.tick()
  assert.equal(w.f.puedeQuitarSinVenta(), true)
  w.servidor.listar = lista()
  w.ahora += 3000
  await w.f.tick()
  assert.equal(w.f.puedeQuitarSinVenta(), false, 'volvió a poder comprobarse')

  const sinGuardar = await sinId()
  sinGuardar.online = false
  const guardar = sinGuardar.almacen.setItem
  sinGuardar.almacen.setItem = (k, v) => { if (k === 'caja_mp_soltados') throw new Error('lleno'); guardar(k, v) }
  assert.equal(sinGuardar.f.quitarSinVenta(), false)
  assert.ok(sinGuardar.pend())
})

test('"no se encontró ese cobro" sin internet: se puede quitar sin devolver la venta', async () => {
  const w = await esperando({ servidor: { verificar: { status: 404, cuerpo: { cobro: null, error: 'No se encontró ese cobro.' } } } })
  await w.f.tick()
  w.online = false
  assert.equal(await w.f.abandonar(), false)
  assert.equal(w.f.puedeQuitarSinVenta(), true)
  assert.equal(w.f.quitarSinVenta(), true)
  assert.equal(w.carrito, null)
})

test('"no se encontró ese cobro" pero propios sí lo tiene: no se vuelve a la venta', async () => {
  const w = await esperando({ servidor: { verificar: { status: 404, cuerpo: { cobro: null, error: 'No se encontró ese cobro.' } } } })
  await w.f.tick()
  w.servidor.listar = listaCon([cobro()], [cobro()])
  assert.equal(await w.f.abandonar(), false)
  assert.equal(w.carrito, null)
  assert.ok(w.pend())
})

// ---------------------------------------------------------------------------
// Con la venta ya cargada, igual quedan el aviso de plata y la verificación
// ---------------------------------------------------------------------------
test('venta ya cargada y sin verificar: el aviso "todavía podría pagar" queda fijo', async () => {
  const w = await esperando()
  const sv = cobro({ estado: 'cancelado', sin_verificar: true })
  cargarVenta(w, sv)
  w.servidor.verificar = ok(sv, { aviso: VIVA })
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.equal(w.f.avisos()[0].texto, VIVA)
})

test('venta ya cargada y sin verificar que resultó pagada: queda verificada', async () => {
  const w = await esperando()
  cargarVenta(w, cobro({ sin_verificar: true }))
  w.servidor.verificar = ok(pagado({ sin_verificar: true }))
  await w.f.tick()
  assert.equal(w.verificadas.length, 1)
  assert.equal(w.pend(), null)
})

test('una espera con id y la venta cargada no termina sin haberla verificado', async () => {
  const w = await esperando({ servidor: { verificar: { red: true } } })
  cargarVenta(w)
  await w.f.tick()
  assert.ok(w.pend())
  w.servidor.verificar = ok(pagado())
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
})

test('registrado sin verificar según la lista: la espera termina y el cobro igual se vuelve a verificar', async () => {
  const sv = registradoPorOtro({ estado: 'cancelado', sin_verificar: true, acreditado_en: null })
  const w = await sinId()
  w.servidor.listar = listaCon([sv])
  w.servidor.verificar = { red: true }
  await w.f.tick()
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.equal(w.f.avisos().length, 1)
  w.servidor.verificar = ok(sv, { aviso: VIVA })
  await w.f.verificarCobro(UUID(1))
  assert.equal(w.f.avisos()[0].texto, VIVA)
  w.servidor.verificar = ok(sv)
  await w.f.verificarCobro(UUID(1))
  assert.deepEqual(w.f.avisos(), [])
})

test('en creando, si la lista lo trae cerrado sin verificar se verifica antes: el aviso no se pierde', async () => {
  const c = cobro({ estado: 'creando' })
  const sv = cobro({ estado: 'cancelado', sin_verificar: true })
  const w = mundo({ servidor: { crear: creado(c), verificar: ok(sv, { aviso: NO_ENCONTRADO }) } })
  await w.cobrar()
  w.servidor.listar = lista(sv)
  await w.f.tick()
  assert.equal(w.f.avisos()[0].texto, NO_ENCONTRADO)
})

test('quitar la espera: si esa venta ya está registrada no se devuelve a Vender y el cobro se sigue mirando', async () => {
  const w = await esperando({ servidor: { verificar: NO_INSTALADA } })
  w.servidor.listar = NO_INSTALADA
  await consultarA(w, 0)
  await consultarA(w, 10)
  cargarVenta(w, cobro({ sin_verificar: true }))
  assert.equal(await w.f.quitarEspera(), false)
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null)
  assert.deepEqual(w.f.guardadas(), [])
  assert.equal(w.f.avisos().length, 1)
  w.servidor.verificar = ok(pagado({ sin_verificar: true, registrado_en: 'x' }))
  await w.f.verificarCobro(UUID(1))
  assert.equal(w.verificadas.length, 1)
  assert.deepEqual(w.f.avisos(), [])
})

test('quitar la espera es solo para una con id: sin id se ofrece quitar sin devolver la venta', async () => {
  const w = mundo({ servidor: { crear: { red: true }, listar: [lista(), NO_INSTALADA] } })
  await w.cobrar()
  await consultarA(w, 0)
  await consultarA(w, 10)
  assert.equal(w.f.puedeQuitar(), false)
  assert.equal(w.f.puedeQuitarSinVenta(), true)
  assert.equal(w.f.quitarSinVenta(), true)
  assert.equal(w.carrito, null)
  w.servidor.listar = lista(pagado())
  await sinSolos(w)
})

test('quitar la espera: en creando, que la lista ande no tapa un verificar que falla siempre', async () => {
  const c = cobro({ estado: 'creando' })
  const w = mundo({ servidor: { crear: creado(c), verificar: { status: 500, cuerpo: null } } })
  await w.cobrar()
  await consultarA(w, 0)
  await consultarA(w, 5)
  await consultarA(w, 5)
  assert.equal(w.f.puedeQuitar(), true)
})

// ---------------------------------------------------------------------------
// Cierre de caja
// ---------------------------------------------------------------------------
async function paraCerrar(servidor = {}) {
  const w = mundo({ servidor })
  await w.f.cargarEstado()
  return w
}

test('cierre: con un cobro pendiente en este dispositivo no se puede, ni sin internet', async () => {
  const w = await esperando()
  assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
  w.online = false
  assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
})

test('cierre: con internet, un cobro pendiente en otro dispositivo bloquea', async () => {
  const w = await paraCerrar({ listar: lista(cobro({ dispositivo: 'otro' })) })
  assert.match((await w.f.revisarCierre('s1')).bloqueo, /otro dispositivo/)
})

test('cierre: sin internet o sin respuesta se avisa y se permite', async () => {
  const w = await paraCerrar({ listar: { red: true } })
  const r = await w.f.revisarCierre('s1')
  assert.equal(r.bloqueo, null)
  assert.match(r.avisos.join(' '), /No se pudo consultar/)
  w.online = false
  const r2 = await w.f.revisarCierre('s1')
  assert.equal(r2.bloqueo, null)
  assert.match(r2.avisos.join(' '), /Sin internet/)
})

test('cierre: un cobro pagado sin registrar de esa caja se avisa antes; el de otra caja no', async () => {
  const w = await paraCerrar({ listar: lista(pagado({ dispositivo: 'otro' })) })
  const r = await w.f.revisarCierre('s1')
  assert.equal(r.bloqueo, null)
  assert.match(r.avisos.join(' '), /sin registrar/)
  assert.deepEqual((await w.f.revisarCierre('s9')).avisos, [])
  w.online = false
  assert.match((await w.f.revisarCierre('s1')).avisos.join(' '), /sin registrar/)
})

test('cierre: sin nada pendiente no hay avisos', async () => {
  const w = await paraCerrar()
  assert.deepEqual(await w.f.revisarCierre('s1'), { bloqueo: null, avisos: [], claves: [] })
})

// ---------------------------------------------------------------------------
// Cierre: un cobro que el servidor no puede comprobar no traba para siempre
// ---------------------------------------------------------------------------
// El cobro de los tests vence 12:10: hasta las 12:15 del servidor bloquea.
const CASI = '2026-11-28T12:14:59.999Z'
const PASADO = '2026-11-28T12:15:00.000Z'
const avisaFuerte = (r) => {
  assert.equal(r.bloqueo, null)
  const texto = r.avisos.join(' ')
  for (const parte of [/⚠/, /Mercado Pago/, /puede haberse pagado/, /sigue a la vista/]) assert.match(texto, parte)
}

test('cierre: un cobro abierto bloquea hasta 5 minutos después de vencer (hora del servidor); después avisa fuerte', async () => {
  for (const estado of ['pendiente', 'cancelando', 'creando']) {
    const w = await paraCerrar({ listar: lista(cobro({ dispositivo: 'otro', estado })) })
    // el reloj del dispositivo no cuenta: está años adelantado y sigue bloqueando
    w.ahora = Date.parse('2040-01-01T00:00:00Z')
    w.ahoraServidor = CASI
    assert.match((await w.f.revisarCierre('s1')).bloqueo, /otro dispositivo/, estado)
    w.ahora = 0
    w.ahoraServidor = PASADO
    avisaFuerte(await w.f.revisarCierre('s1'))
    assert.deepEqual(w.f.abiertos().map((c) => c.id), [UUID(1)], 'el cobro sigue listado')
  }
})

test('cierre: sin la hora del servidor o sin el vencimiento, o ilegibles, se sigue bloqueando', async () => {
  const casos = [
    { viejo: true },
    { ahora: 'no es una fecha' },
    { ahora: PASADO, expira_en: null },
    { ahora: PASADO, expira_en: 'mañana' },
  ]
  for (const caso of casos) {
    const w = await paraCerrar({ listar: lista(cobro({ dispositivo: 'otro', ...('expira_en' in caso ? { expira_en: caso.expira_en } : {}) })) })
    w.servidorViejo = !!caso.viejo
    w.ahoraServidor = caso.ahora
    assert.match((await w.f.revisarCierre('s1')).bloqueo, /otro dispositivo/, JSON.stringify(caso))
  }
})

test('cierre: con un cobro pasado de plazo y otro vigente, el vigente sigue bloqueando', async () => {
  const w = await paraCerrar({ listar: lista(cobro({ dispositivo: 'otro' }), cobro({ id: UUID(2), cuenta: 'a', dispositivo: 'otro', expira_en: '2026-11-28T12:30:00.000Z' })) })
  w.ahoraServidor = PASADO
  assert.match((await w.f.revisarCierre('s1')).bloqueo, /otro dispositivo/)
})

test('cierre: la espera de este dispositivo, apartada o no, se puede pasar solo con una respuesta nueva del servidor', async () => {
  for (const apartar of [false, true]) {
    const w = await esperando({ servidor: { verificar: { status: 409, cuerpo: { cobro: cobro(), error: 'Volvé a conectar.', codigo: 'reconectar' } } } })
    await w.f.tick()
    if (apartar) assert.equal(w.f.apartar(), true)
    w.servidor.listar = lista(cobro())
    w.ahoraServidor = CASI
    assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
    w.ahoraServidor = PASADO
    avisaFuerte(await w.f.revisarCierre('s1'))
    assert.ok(w.pend(), 'la espera no se toca')
    assert.equal(w.carrito, null)
    // ya no figura en la lista: vale el vencimiento que había mandado el servidor
    w.servidor.listar = lista()
    avisaFuerte(await w.f.revisarCierre('s1'))
    // sin respuesta, sin hora o sin internet: como antes, bloquea
    w.servidor.listar = { red: true }
    assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
    w.servidor.listar = lista(cobro())
    w.servidorViejo = true
    assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
    w.servidorViejo = false
    w.online = false
    assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
  }
})

test('cierre: la espera que la lista muestra pagada no se pasa por alto, y una sin id sigue bloqueando', async () => {
  const w = await esperando()
  w.servidor.listar = lista(pagado())
  w.ahoraServidor = PASADO
  assert.match((await w.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
  const s = await sinId()
  s.ahoraServidor = PASADO
  assert.match((await s.f.revisarCierre('s1')).bloqueo, /este dispositivo/)
})

for (const codigo of ['reconectar', 'transitorio']) {
  test(`quitar la espera con ${codigo}: recién pasado el plazo según el servidor`, async () => {
    const status = codigo === 'reconectar' ? 409 : 503
    const w = await esperando({ servidor: { verificar: { status, cuerpo: { cobro: cobro(), error: 'x', codigo } }, listar: lista(cobro()) } })
    w.ahoraServidor = CASI
    w.ahora = Date.parse('2040-01-01T00:00:00Z')
    await consultarA(w, 0)
    await consultarA(w, 2)
    assert.equal(w.f.puedeQuitar(), false, 'el reloj del dispositivo no cuenta')
    w.ahoraServidor = PASADO
    await consultarA(w, 2)
    assert.equal(w.f.puedeQuitar(), true)
    w.online = false
    assert.equal(w.f.puedeQuitar(), false)
    w.online = true
    // la respuesta siguiente ya no trae el código: no alcanza
    w.servidor.verificar = ok(cobro())
    await consultarA(w, 0)
    assert.equal(w.f.puedeQuitar(), false)
  })
}

test('quitar la espera: pasado el plazo, un error sin reconectar ni transitorio no la habilita', async () => {
  const w = await esperando({ servidor: { verificar: { status: 409, cuerpo: { cobro: cobro(), error: 'La order no coincide.' } }, listar: lista(cobro()) } })
  w.ahoraServidor = PASADO
  await consultarA(w, 0)
  await consultarA(w, 3)
  assert.equal(w.f.puedeQuitar(), false)
})

// ---------------------------------------------------------------------------
// "Quitar la espera" consulta una vez más antes de soltar la venta
// ---------------------------------------------------------------------------
async function quitable() {
  const w = await esperando({ servidor: { verificar: NO_INSTALADA } })
  w.servidor.listar = NO_INSTALADA
  await consultarA(w, 0)
  await consultarA(w, 10)
  assert.equal(w.f.puedeQuitar(), true)
  w.llamadas.length = 0
  return w
}
const aparte = (w) => {
  assert.equal(w.pend(), null)
  assert.equal(w.carrito, null, 'no vuelve a Vender')
  assert.deepEqual(w.f.guardadas().map((g) => g.ticket), [TICKET()])
  const texto = w.f.mensajes()[0].texto
  for (const parte of [/guardada aparte/, /Ventas/, /otro dispositivo/, /Mercado Pago/]) assert.match(texto, parte)
}

test('quitar la espera: hace una consulta nueva con dispositivo; si ya está registrada termina sin devolver la venta', async () => {
  for (const respuesta of [listaCon([registradoPorOtro()]), listaCon([registradoPorOtro({ estado: 'cancelado', sin_verificar: true })])]) {
    const w = await quitable()
    w.servidor.listar = respuesta
    w.servidor.verificar = { red: true }
    assert.equal(await w.f.quitarEspera(), false)
    assert.equal(w.llamadas[0].accion, 'listar')
    assert.equal(w.llamadas[0].dispositivo, DISP)
    noVuelve(w, /registrad/i)
    assert.equal(w.registros.length, 0)
  }
})

test('quitar la espera: si la consulta nueva la muestra pagada o para registrar, queda por registrar y nunca sola', async () => {
  for (const c of [pagado(), cobro({ estado: 'cancelado', sin_verificar: true })]) {
    const w = await quitable()
    w.servidor.listar = lista(c)
    assert.equal(await w.f.quitarEspera(), false)
    assert.equal(w.pend(), null)
    assert.equal(w.carrito, null)
    assert.deepEqual(w.f.guardadas(), [])
    await sinSolos(w)
    assert.deepEqual(w.f.porRegistrar().map((x) => x.id), [UUID(1)])
    assert.match(w.f.explicacion(w.f.porRegistrar()[0]), /Registrar acá/)
  }
})

test('quitar la espera: sin pagar según el servidor, o sin poder saberlo, la venta queda guardada aparte', async () => {
  const casos = [
    ['sigue abierto', (w) => { w.servidor.listar = lista(cobro()) }, true],
    ['vencido', (w) => { w.servidor.listar = listaCon([cobro({ estado: 'vencido' })]) }, false],
    ['no está', (w) => { w.servidor.listar = lista() }, false],
    ['sin red', (w) => { w.servidor.listar = { red: true } }, true],
    ['500', (w) => { w.servidor.listar = { status: 500, cuerpo: null } }, true],
    ['sin propios', (w) => { w.servidorViejo = true; w.servidor.listar = lista() }, false],
  ]
  for (const [nombre, preparar, listado] of casos) {
    const w = await quitable()
    preparar(w)
    assert.equal(await w.f.quitarEspera(), true, nombre)
    aparte(w)
    assert.deepEqual(w.f.abiertos().map((c) => c.id), listado ? [UUID(1)] : [], nombre)
    // el pago que llega después no se registra solo
    w.servidorViejo = false
    w.servidor.listar = lista(pagado())
    await sinSolos(w)
    assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(1)], nombre)
  }
})

// ---------------------------------------------------------------------------
// Sin id, los pedidos automáticos con `propios` se espacian
// ---------------------------------------------------------------------------
// Una espera sin id recién perdida.
async function perdida(servidor = {}) {
  const w = mundo({ servidor: { crear: { red: true }, ...servidor } })
  await w.f.cargarEstado()
  assert.equal((await w.cobrar()).tipo, 'buscando')
  w.llamadas.length = 0
  return w
}
// La app dando una vuelta cada 3 s durante `ms`. -> segundos (desde que empezó) de cada pedido con propios
async function correrReloj(w, ms, f = w.f) {
  const desde = w.ahora, horas = []
  for (let t = 0; t < ms; t += 3000) {
    w.ahora += 3000
    const antes = conDispositivo(w).filter(Boolean).length
    await f.tick()
    const nuevos = conDispositivo(w).filter(Boolean).length - antes
    assert.ok(nuevos <= 1, 'nunca dos pedidos con propios en la misma vuelta')
    if (nuevos) horas.push((w.ahora - desde) / 1000)
  }
  return horas
}
const huecos = (horas) => horas.slice(1).map((h, i) => h - horas[i])

test('espaciado: sin id, cada 3 s los primeros 30 s y después cada vez menos seguido, hasta 30 s', async () => {
  const w = await perdida()
  const horas = await correrReloj(w, 600_000)
  const h = huecos(horas)
  assert.equal(horas[0], 3)
  assert.deepEqual([...new Set(huecos(horas.filter((x) => x <= 30)))], [3], 'al principio cada 3 s')
  h.forEach((x, i) => assert.ok(i === 0 || x >= h[i - 1], 'nunca vuelve a apurarse sola: ' + h.join()))
  assert.equal(Math.max(...h), 30)
  assert.equal(h.at(-1), 30)
  assert.ok(horas.length <= 35, 'en 10 minutos: ' + horas.length)
  assert.ok(w.cuantas('listar') <= 35, 'tampoco se piden listas livianas de más: ' + w.cuantas('listar'))
  assert.equal(w.pend().sinRastro, true)
})

test('espaciado: lo que pide la persona consulta en el momento', async () => {
  const w = await perdida()
  await correrReloj(w, 300_000)
  w.llamadas.length = 0
  await w.f.verificar()
  await w.f.verificar()
  assert.deepEqual(conDispositivo(w), [DISP, DISP])
  w.llamadas.length = 0
  assert.equal(await w.f.abandonar(), true)
  assert.deepEqual(conDispositivo(w), [DISP])
})

test('espaciado: al recuperar internet o volver a la app se consulta enseguida y empieza de nuevo', async () => {
  for (const volver of [
    async (w) => { w.online = false; await correrReloj(w, 6000); w.online = true },
    async (w) => { w.sesion = false; await correrReloj(w, 6000); w.sesion = true },
    async (w) => { w.f.reanudar() },
  ]) {
    const w = await perdida()
    await correrReloj(w, 300_000)
    await volver(w)
    w.llamadas.length = 0
    await w.f.tick()
    assert.deepEqual(conDispositivo(w), [DISP], 'enseguida, sin esperar')
    assert.deepEqual((await correrReloj(w, 12_000)), [3, 6, 9, 12])
  }
})

test('espaciado: al volver a la app, la lista de arranque ya trae los propios y no se piden dos veces', async () => {
  const w = await perdida()
  await correrReloj(w, 300_000)
  w.llamadas.length = 0
  w.f.reanudar()
  await w.f.refrescar()
  await w.f.tick()
  assert.deepEqual(conDispositivo(w).filter(Boolean), [DISP])
})

test('espaciado: una espera nueva empieza en 3 s, aunque la anterior ya estuviera espaciada', async () => {
  const w = await perdida()
  await correrReloj(w, 300_000)
  assert.equal(await w.f.abandonar(), true)
  assert.equal((await w.cobrar()).tipo, 'buscando')
  w.llamadas.length = 0
  assert.deepEqual(await correrReloj(w, 12_000), [3, 6, 9, 12])
})

test('espaciado: una respuesta de crear que tarda en perderse no gasta el comienzo rápido', async () => {
  const d = diferido()
  const w = mundo({ servidor: { crear: () => d.p } })
  await w.f.cargarEstado()
  const creando = w.cobrar()
  while (!w.cuantas('crear')) await vuelta()
  for (let i = 0; i < 30; i++) { w.ahora += 3000; await w.f.refrescar() }
  d.soltar({ red: true })
  await creando
  w.llamadas.length = 0
  assert.deepEqual(await correrReloj(w, 12_000), [3, 6, 9, 12])
})

test('espaciado: apenas la espera tiene id vuelve al ritmo normal y el pago se registra una vez', async () => {
  const w = await perdida({ verificar: ok(cobro()) })
  await correrReloj(w, 300_000)
  w.servidor.listar = lista(cobro())
  await correrReloj(w, 30_000)
  assert.equal(w.pend().id, UUID(1), 'la encontró en 30 s como mucho')
  w.llamadas.length = 0
  await correrReloj(w, 30_000)
  assert.equal(w.cuantas('verificar'), 10, 'con id, cada 3 s')
  w.servidor.verificar = ok(pagado())
  await correrReloj(w, 6000)
  resuelta(w)
})

test('espaciado: entre pedidos con propios, lo de los demás sigue a su ritmo con la lista liviana', async () => {
  // un cobro abierto de otro dispositivo: la lista se sigue mirando cada 3 s
  const ajeno = cobro({ id: UUID(7), cuenta: 'a', dispositivo: 'otro' })
  const w = await perdida({ listar: lista(ajeno) })
  const horas = await correrReloj(w, 300_000)
  assert.equal(w.cuantas('listar'), 100, 'una por vuelta')
  assert.ok(horas.length <= 25, 'con propios: ' + horas.length)
  // y el cobro de esta espera, visto en una lista liviana, no se registra ni se ofrece por fuera
  w.servidor.listar = (d) => (d.dispositivo ? lista(ajeno) : lista(ajeno, pagado(), pagado({ id: UUID(8), cuenta: 'a', dispositivo: 'otro', venta: { ...venta(), cliente: 'Otro' } })))
  await correrReloj(w, 6000)
  assert.equal(w.registros.length, 0)
  assert.deepEqual(w.f.porRegistrar().map((c) => c.id), [UUID(8)], 'el de otro dispositivo sí aparece')
})

test('espaciado: no corta la cuenta de fallas seguidas', async () => {
  const w = await perdida()
  w.servidor.listar = NO_INSTALADA
  await correrReloj(w, 3000)
  const desde = w.pend().falloDesde
  await correrReloj(w, 11 * MIN)
  assert.equal(w.pend().falloDesde, desde)
  assert.ok(w.pend().ultimoFallo - desde >= 10 * MIN)
})

// ---------------------------------------------------------------------------
// Una venta guardada solo dice "sin cobrar" si está probado
// ---------------------------------------------------------------------------
const OTRA = () => ({ cart: [{ productId: 'x', name: 'Collar', price: 500, qty: 1 }], pay: [{ method: 'efectivo', amount: 0 }], adj: 0, who: '' })
const unaGuardada = (w, sinCobrar, nombre) => {
  assert.equal(w.f.guardadas().length, 1, nombre)
  assert.deepEqual(w.f.guardadas()[0].ticket, TICKET(), nombre)
  assert.equal(w.f.guardadas()[0].sinCobrar === true, sinCobrar, nombre)
  // la marca va en lo guardado: sobrevive a recargar
  assert.equal(Flujo.crearFlujo(w.deps()).guardadas()[0].sinCobrar === true, sinCobrar, nombre)
}

test('guardada: cancelado, vencido o fallido confirmado por el servidor, con otra venta cargada, es "sin cobrar"', async () => {
  for (const estado of ['cancelado', 'vencido', 'fallido']) {
    const w = await esperando({ servidor: { verificar: ok(cobro({ estado })) } })
    w.carrito = OTRA()
    await w.f.verificar()
    unaGuardada(w, true, estado)
  }
})

test('guardada: un cerrado con aviso, con error o con un estado que no se reconoce puede estar cobrado', async () => {
  const casos = [
    ['con aviso', ok(cobro({ estado: 'cancelado' }), { aviso: PODRIA })],
    ['con error', { status: 502, cuerpo: { cobro: cobro({ estado: 'vencido' }), error: 'No se pudo confirmar.' } }],
    ['sin texto pero con 502', { status: 502, cuerpo: { cobro: cobro({ estado: 'fallido' }) } }],
    ['estado desconocido', ok(cobro({ estado: 'otro_estado' }))],
    ['descartado', ok(cobro({ estado: 'descartado' }))],
  ]
  for (const [nombre, respuesta] of casos) {
    const w = await esperando({ servidor: { verificar: respuesta } })
    w.carrito = OTRA()
    await w.f.verificar()
    unaGuardada(w, false, nombre)
  }
})

test('guardada: al quitar una espera puede estar cobrada', async () => {
  const w = await quitable()
  assert.equal(await w.f.quitarEspera(), true)
  unaGuardada(w, false, 'quitada')
})

test('guardada: "Volver a la venta" con otra venta cargada puede estar cobrada (no hubo cancelación confirmada)', async () => {
  const w = await sinId()
  w.carrito = OTRA()
  assert.equal(await w.f.abandonar(), true)
  unaGuardada(w, false, 'abandonar')
})

// Mientras se pide el cobro se carga otra venta: la del cobro queda guardada.
async function cortado(servidor) {
  let w = null
  const meter = (r) => () => { w.carrito = OTRA(); return r }
  w = mundo({ servidor: Object.fromEntries(Object.entries(servidor).map(([k, r]) => [k, meter(r)])) })
  await w.f.cargarEstado()
  await w.cobrar()
  return w
}

test('guardada: si no se llegó a pedir el cobro, o el servidor lo rechazó sin crear ninguno, es "sin cobrar"', async () => {
  unaGuardada(await cortado({ listar: { red: true } }), true, 'sin la lista previa')
  unaGuardada(await cortado({ crear: { status: 400, cuerpo: { error: 'Revisá la venta.' } } }), true, 'rechazo')
  unaGuardada(await cortado({ crear: { status: 502, cuerpo: { cobro: cobro({ estado: 'fallido' }), error: 'MP lo rechazó.' } } }), true, 'fallido')
})

test('guardada: frenado por un cobro anterior, o rechazado por uno que existe, puede estar cobrada', async () => {
  unaGuardada(await cortado({ listar: lista(pagado({ dispositivo: 'otro' })) }), false, 'frenado')
  unaGuardada(await cortado({ crear: { status: 409, cuerpo: { cobro: cobro({ id: UUID(2) }), error: 'Ya hay uno.' } } }), false, 'abierto')
  unaGuardada(await cortado({ crear: { status: 409, cuerpo: { cobro: pagado({ id: UUID(2) }), error: 'Ya se pagó.' } } }), false, 'pagado')
  unaGuardada(await cortado({ crear: { status: 409, cuerpo: { cobro: registradoPorOtro({ id: UUID(2) }), error: 'x' } } }), false, 'registrado')
})

test('guardada: un "preparando" abandonado nunca se pidió: es "sin cobrar"', async () => {
  const w = mundo()
  w.almacen.setItem('caja_mp_pendiente', JSON.stringify({ token: 't', fase: 'preparando', id: null, ticket: TICKET(), total: 2000, ts: w.ahora }))
  w.carrito = OTRA()
  w.ahora += 61_000
  await w.f.tick()
  unaGuardada(w, true, 'preparando')
})

// ---------------------------------------------------------------------------
// Cierre: cada aviso se identifica, para saber si apareció uno nuevo
// ---------------------------------------------------------------------------
test('cierre: cada aviso tiene una clave propia (por cobro y por gravedad)', async () => {
  const w = await paraCerrar({ listar: lista(pagado({ dispositivo: 'otro' })) })
  assert.deepEqual((await w.f.revisarCierre('s1')).claves, [`pagado:${UUID(1)}`])
  w.servidor.listar = lista(pagado({ id: UUID(2), dispositivo: 'otro' }), cobro({ dispositivo: 'otro' }))
  w.ahoraServidor = PASADO
  assert.deepEqual((await w.f.revisarCierre('s1')).claves.sort(), [`pagado:${UUID(2)}`, `vencido:${UUID(1)}`].sort())
  w.servidor.listar = { red: true }
  assert.ok((await w.f.revisarCierre('s1')).claves.includes('sin_lista'))
  w.online = false
  assert.ok((await w.f.revisarCierre('s1')).claves.includes('sin_internet'))
  const e = await esperando({ servidor: { listar: lista(cobro()) } })
  e.ahoraServidor = PASADO
  assert.deepEqual((await e.f.revisarCierre('s1')).claves, [`vencido:${UUID(1)}`])
})

// ---------------------------------------------------------------------------
// Una sincronización que no responde se dice
// ---------------------------------------------------------------------------
test('mensajes: si la sincronización no responde se pide recargar, sin invitar a cargar la venta a mano', () => {
  for (const r of [{ resultado: 'sin_conexion', trabado: true }, { resultado: 'registrado', avisado: false, guardado: true, trabado: true },
    { resultado: 'ya_registrado', avisado: false, trabado: true }]) {
    const m = Flujo.mensajeRegistro(r, pagado())
    assert.match(m.texto, /sincronización con la nube no responde/i, r.resultado)
    assert.match(m.texto, /recargá la app/i, r.resultado)
    assert.match(m.texto, /no (la |lo )?cargues/i, r.resultado)
    assert.equal(m.grave, true, r.resultado)
  }
  // si no se guardó en el dispositivo, recargar perdería la venta: no se pide
  const sinGuardar = Flujo.mensajeRegistro({ resultado: 'registrado', avisado: false, guardado: false, trabado: true }, pagado())
  assert.doesNotMatch(sinGuardar.texto, /recargá la app/i)
  assert.match(sinGuardar.texto, /No cierres la app/)
  assert.doesNotMatch(Flujo.mensajeRegistro({ resultado: 'sin_conexion' }, pagado()).texto, /recargá/i)
})
