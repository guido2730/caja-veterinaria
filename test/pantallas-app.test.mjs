// Las pantallas del cobro con Mercado Pago en el index.html real, en el vm sin
// red (test/app-sandbox.mjs): nada llega a Supabase ni a Mercado Pago.
// Correr con: node --test test/pantallas-app.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { abrirApp, almacen, cobrosFalsos, locksCompartidos, scriptDeApp } from './app-sandbox.mjs'

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const UUID = (n) => `0f8b3c2e-5d4a-4b6c-9e1f-${String(n).padStart(12, '0')}`
const DISP = 'disp-mostrador'
const VIVA = 'Mercado Pago todavía permite pagar este cobro aunque acá figure cerrado. Cancelalo o revisalo en Mercado Pago antes de cobrar de otra forma.'
const NADA = { conectada: false, reconectar: false, pos: null, terminalId: null }
const LISTA_B = { conectada: true, reconectar: false, pos: { nombre: 'Mostrador', qrImagen: 'https://img.test/qr-b.png' }, terminalId: 'TERM1' }
const cuentas = (extra = {}) => Object.fromEntries([...'abcdefghij'].map((k) => [k, extra[k] || NADA]))

// mp-config y mp-cobros de mentira, con los cobros en memoria.
function servidorFalso({ estado = cuentas({ b: LISTA_B }), cobros = [] } = {}) {
  const falso = cobrosFalsos(cobros)
  const s = { falso, estado, siguiente: 1, crear: null, respuestas: {}, listarFalla: false }
  const nuevo = (d) => ({
    id: UUID(s.siguiente++), cuenta: d.cuenta, via: d.via,
    monto: d.pagos.find((p) => p.auto).monto, estado: 'pendiente', qr_data: null,
    venta: { items: d.items, ajuste: d.ajuste, cliente: d.cliente, pagos: d.pagos }, sesion_id: d.sesion_id, dispositivo: d.dispositivo,
    registra: null, registrado_en: null, sin_verificar: false, tardio: false, acreditado_en: null,
    expira_en: '2026-11-28T12:10:00.000Z',
  })
  falso.funciones = (nombre, body) => {
    if (s.estado === null) return null
    if (s.respuestas[body.accion || nombre]) return s.respuestas[body.accion || nombre](body)
    if (nombre === 'mp-config' && body.accion === 'estado') return { status: 200, cuerpo: { cuentas: s.estado } }
    return null
  }
  falso.responder = (body, filas) => {
    if (s.respuestas[body.accion]) return s.respuestas[body.accion](body, filas)
    if (body.accion === 'listar') {
      if (s.listarFalla) return 'red'
      const abierto = (c) => ['creando', 'pendiente', 'cancelando'].includes(c.estado)
      const cobros = [...filas.values()].filter((c) => abierto(c) || (!c.registrado_en && c.estado !== 'descartado' && (c.estado === 'acreditado' || c.sin_verificar)))
      // En plazo: los cobros de los tests vencen a las 12:10.
      if (!body.dispositivo) return { status: 200, cuerpo: { cobros, ahora: '2026-11-28T12:00:00.000Z' } }
      // La hora del servidor, a propósito lejos de la del dispositivo.
      return { status: 200, cuerpo: { cobros, propios: [...filas.values()].filter((c) => c.dispositivo === body.dispositivo), propios_desde: '2031-03-03T12:00:00.000Z', ahora: '2031-03-10T12:00:00.000Z' } }
    }
    if (body.accion === 'crear') {
      const c = nuevo(body)
      filas.set(c.id, c)
      return { status: 201, cuerpo: { cobro: c } }
    }
    const c = filas.get(body.id)
    if (!c) return undefined
    if (body.accion === 'verificar') return { status: 200, cuerpo: { cobro: c } }
    if (body.accion === 'cancelar') { if (c.estado === 'pendiente') c.estado = 'cancelado'; return { status: 200, cuerpo: { cobro: c } } }
    if (body.accion === 'sin_verificar') { c.estado = 'cancelado'; c.sin_verificar = true; return { status: 200, cuerpo: { cobro: c } } }
    if (body.accion === 'descartar') { c.estado = 'descartado'; return { status: 200, cuerpo: { cobro: c } } }
    return undefined
  }
  s.pagar = (id, resto = {}) => Object.assign(falso.filas.get(id), { estado: 'acreditado', acreditado_en: '2026-11-28T12:05:00.000Z' }, resto)
  return s
}
const cobroAjeno = (n, resto = {}) => ({
  id: UUID(n), cuenta: 'b', via: 'qr', monto: 3000, estado: 'acreditado', qr_data: null,
  venta: { items: [{ productId: 'uni', name: 'Pipeta · Unidad', precio: 3000, cantidad: 1 }], ajuste: 0, cliente: 'Otro', pagos: [{ metodo: 'qr', monto: 3000, auto: true, cuenta: 'b' }] },
  sesion_id: 's1', dispositivo: 'disp-otro', registra: null, registrado_en: null, sin_verificar: false, tardio: false,
  acreditado_en: '2026-11-28T12:05:00.000Z', expira_en: '2026-11-28T12:10:00.000Z', ...resto,
})

const SEMILLA = `S.sessions.push({id:'s1', openedAt:new Date().toISOString(), opening:0});
  S.products.push({id:'uni', name:'Pipeta', presentation:'Unidad', barcode:'1', price:3000, stock:5},
                  {id:'x', name:'Collar', barcode:'2', price:500, stock:1});
  persist('sessions'); persist('products');`
const CARRITO = (metodo = 'qr', cuenta = 'b') => `cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:2}];
  pay = [{method:'${metodo}', amount:0, account:'${cuenta}'}]; who = 'Luna'; adj = 0; view = 'vender'; render();`

async function asentar(app) {
  await app.run('typeof mpArranque === "undefined" ? null : mpArranque')
  await new Promise((r) => setTimeout(r, 15))
}
async function abrir({ servidor = servidorFalso(), semilla = true, ...opciones } = {}) {
  const local = opciones.local || almacen()
  local.setItem('caja_mp_dispositivo', DISP)
  const app = await abrirApp({ cobros: servidor.falso, ...opciones, local })
  await asentar(app)
  if (semilla) {
    app.run(SEMILLA)
    assert.equal(await app.run('sync(true)'), opciones.online !== false)
  }
  app.servidor = servidor
  return app
}
async function reabrir(app) {
  app.cerrar()
  const otra = await abrirApp({ disco: app.disco, local: app.local, nube: app.nube, cobros: app.cobros })
  await asentar(otra)
  otra.servidor = app.servidor
  return otra
}
const json = (app, expr) => JSON.parse(app.run(`JSON.stringify(${expr})`))
const stock = (app) => json(app, 'Object.fromEntries(S.products.map(p => [p.id, p.stock]))')
const pend = (app) => JSON.parse(app.local.getItem('caja_mp_pendiente') || 'null')
const acciones = (app) => app.cobros.llamadas.map((b) => b.accion)
const crearon = (app) => app.cobros.llamadas.filter((b) => b.accion === 'crear')
const barra = (app) => app.html('#mpbar')
const ticket = (app) => app.html('#cartBox')
const hasta = async (cond) => {
  const fin = Date.now() + 3000
  while (!cond()) {
    if (Date.now() > fin) throw new Error('No se cumplió: ' + cond)
    await new Promise((r) => setTimeout(r, 5))
  }
}
// Cobrar la venta cargada con Mercado Pago y quedar en la espera.
async function enEspera(opciones = {}, metodo = 'qr') {
  const app = await abrir(opciones)
  app.run(CARRITO(metodo))
  await app.run('mpCobrarAuto()')
  assert.ok(pend(app) && pend(app).id, 'quedó en espera: ' + JSON.stringify(app.avisos))
  return app
}

// Todo onclick/onchange que se dibuja tiene que existir en la app.
function manejadoresValidos(app, html) {
  for (const m of html.matchAll(/on(?:click|change)="([^"]*)"/g)) {
    for (const f of m[1].matchAll(/(?:^|;)\s*([A-Za-z_$][\w$]*)(\.[A-Za-z_$][\w$]*)?\(/g)) {
      if (['if', 'window', 'this'].includes(f[1])) continue
      assert.equal(app.run(`typeof ${f[1]}${f[2] || ''}`), 'function', 'no existe: ' + m[1])
    }
  }
}

// ---------------------------------------------------------------------------
// Regla principal: sin la integración, todo como hoy
// ---------------------------------------------------------------------------
const PANTALLAS = `(() => { const out = {};
  cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:2}]; pay = [{method:'qr', amount:0, account:'b'}, {method:'tarjeta', amount:100, account:'b'}];
  view = 'vender'; render(); out.ticket = $('#cartBox').innerHTML; out.vender = $('#app').innerHTML;
  view = 'caja'; render(); out.caja = $('#app').innerHTML.replace(/desde [^<]+</, '<');
  ganUnlocked = true; view = 'config'; render(); out.config = $('#app').innerHTML;
  cart = []; pay = [{method:'efectivo', amount:0}]; return out; })()`

async function pantallas(opciones) {
  const app = await abrir(opciones)
  const out = json(app, PANTALLAS)
  out.barra = barra(app)
  return { app, out }
}

test('sin funciones, sin cuentas, sin internet o sin cobro-flujo.js: las pantallas son las de hoy', async () => {
  const sinModulo = await pantallas({ sinFlujo: true })
  const sinFunciones = await pantallas({ servidor: servidorFalso({ estado: null }) })
  const mudo = servidorFalso(); mudo.respuestas.estado = () => 'red'
  const sinRespuesta = await pantallas({ servidor: mudo })
  for (const { app, out } of [sinFunciones, sinRespuesta]) {
    assert.deepEqual(out, sinModulo.out)
    assert.equal(out.barra, '')
    assert.deepEqual(app.cobros.llamadas, [])
  }
  assert.doesNotMatch(sinModulo.out.ticket + sinModulo.out.config, /Mercado Pago"|mpC|Ya lo cobré/)
  assert.match(sinModulo.out.ticket, />Cobrar</)

  const sinCuentas = await pantallas({ servidor: servidorFalso({ estado: cuentas() }) })
  assert.equal(sinCuentas.out.ticket, sinModulo.out.ticket)
  assert.equal(sinCuentas.out.vender, sinModulo.out.vender)
  assert.equal(sinCuentas.out.caja, sinModulo.out.caja)
  assert.equal(sinCuentas.out.barra, '')
  assert.match(sinCuentas.out.config, /Conectar con Mercado Pago/, 'con estado ok aparecen los controles')
  for (const x of [sinModulo, sinFunciones, sinRespuesta, sinCuentas]) x.app.cerrar()
})

test('sin internet no se ofrece el cobro automático y la venta manual funciona', async () => {
  const app = await abrir()
  app.navegador.onLine = false
  app.run(CARRITO())
  assert.doesNotMatch(ticket(app), /mpCobrarAuto/)
  app.run('cobrar()')
  assert.equal(app.run('S.movements.length'), 1)
  assert.equal(app.run('S.movements[0].mpCobro'), undefined)
  app.cerrar()
})

test('si dibujar la integración falla, la caja igual dibuja el ticket y cobra a mano', async () => {
  const app = await abrir()
  app.run(`mp.opciones = () => { throw new Error('roto') }; mp.esperaVisible = () => { throw new Error('roto') }; mp.hayAlgo = () => { throw new Error('roto') };`)
  app.run(CARRITO())
  assert.match(ticket(app), /onclick="cobrar\(\)">Cobrar</)
  app.run('cobrar()')
  assert.equal(app.run('S.movements.length'), 1)
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Vender
// ---------------------------------------------------------------------------
test('vender: QR ofrece "Cobrar" y "Ya lo cobré"; tarjeta con posnet, "Mandar al posnet" y "Ya lo cobré"', async () => {
  const app = await abrir()
  app.run(CARRITO('qr'))
  assert.match(ticket(app), /onclick="mpCobrarAuto\(\)"[^>]*>Cobrar</)
  assert.match(ticket(app), /onclick="cobrar\(\)"[^>]*>Ya lo cobré</)
  manejadoresValidos(app, ticket(app))
  app.run(CARRITO('tarjeta'))
  assert.match(ticket(app), /onclick="mpCobrarAuto\(\)"[^>]*>Mandar al posnet</)
  assert.match(ticket(app), />Ya lo cobré</)
  app.run(CARRITO('qr', 'a'))
  assert.doesNotMatch(ticket(app), /mpCobrarAuto|Ya lo cobré/, 'una cuenta sin conectar funciona como hoy')
  app.run(CARRITO('efectivo'))
  assert.doesNotMatch(ticket(app), /mpCobrarAuto/)
  app.cerrar()
})

test('vender: "Ya lo cobré" registra como hoy, sin crear ningún cobro', async () => {
  const app = await abrir()
  app.run(CARRITO('tarjeta') + 'cobrar();')
  assert.equal(app.run('S.movements.length'), 1)
  assert.equal(app.run('S.movements[0].verified === undefined && S.movements[0].mpCobro === undefined'), true)
  assert.deepEqual(crearon(app), [])
  app.cerrar()
})

test('vender: con dos pagos posibles se elige cuál se cobra; solo uno es automático', async () => {
  const app = await abrir()
  app.run(`cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:2}];
    pay = [{method:'qr', amount:0, account:'b'}, {method:'tarjeta', amount:1000, account:'b'}]; view = 'vender'; render();`)
  assert.match(ticket(app), /onchange="mpElegirAuto\(this\.value\)"/)
  app.run('mpElegirAuto(1)')
  assert.match(ticket(app), />Mandar al posnet</)
  await app.run('mpCobrarAuto()')
  const [p] = crearon(app)
  assert.equal(p.via, 'point')
  assert.deepEqual(p.pagos.map((x) => [x.metodo, x.monto, x.auto]), [['qr', 5000, false], ['tarjeta', 1000, true]])
  app.cerrar()
})

test('vender: al editar una venta no se ofrece cobro automático', async () => {
  const app = await abrir()
  app.run(CARRITO('efectivo') + `cobrar(); editarVenta(S.movements[0].id); pay = [{method:'qr', amount:0, account:'b'}]; drawCart();`)
  assert.doesNotMatch(ticket(app), /mpCobrarAuto/)
  await app.run('mpCobrarAuto()')
  assert.deepEqual(crearon(app), [])
  app.cerrar()
})

test('vender: el importe que se muestra y se cobra es el de ventaParaCobro (centavos), no totals()', async () => {
  const app = await abrir()
  app.run(`cart = [{productId:null, name:'Baño', price:1.15, qty:1}]; adj = -10; pay = [{method:'qr', amount:0, account:'b'}]; view = 'vender'; render();`)
  assert.equal(app.run('totals().total'), 1.03, 'el caso difiere en un centavo')
  assert.ok(ticket(app).includes(`class="total">${app.run('fmt(1.04)')}<`), ticket(app))
  await app.run('mpCobrarAuto()')
  assert.equal(crearon(app)[0].pagos[0].monto, 1.04)
  assert.equal(pend(app).monto, 1.04)
  assert.ok(app.html('#app').includes(app.run('fmt(1.04)')))
  app.cerrar()
})

test('vender: si ventaParaCobro no deja cobrar se muestra su error y queda cobrar a mano', async () => {
  const app = await abrir()
  app.run(`cart = [{productId:null, name:'Baño', price:10.005, qty:1}]; pay = [{method:'qr', amount:0, account:'b'}]; view = 'vender'; render();`)
  assert.match(ticket(app), /Revisá los precios de la venta/)
  assert.match(ticket(app), /onclick="mpCobrarAuto\(\)" disabled/)
  assert.match(ticket(app), />Ya lo cobré</)
  await app.run('mpCobrarAuto()')
  assert.match(app.avisos.at(-1), /Revisá los precios/)
  assert.deepEqual(crearon(app), [])
  app.cerrar()
})

test('vender: la confirmación por falta de stock va antes de crear y no toca el stock', async () => {
  let si = false
  const app = await abrir({ confirmar: () => si })
  app.run(CARRITO() + 'cart[0].qty = 9; drawCart();')
  await app.run('mpCobrarAuto()')
  assert.deepEqual(app.confirms, ['Stock insuficiente en: Pipeta · Unidad. ¿Cobrar igual? (el stock quedará en 0)'])
  assert.deepEqual(crearon(app), [])
  assert.equal(app.run('cart.length'), 1)
  si = true
  await app.run('mpCobrarAuto()')
  assert.equal(crearon(app).length, 1)
  assert.deepEqual(stock(app), { uni: 5, x: 1 }, 'recién se descuenta al acreditarse')
  assert.equal(app.run('S.movements.length + S.stocklog.length'), 0)
  assert.deepEqual(app.toasts, [])
  app.servidor.pagar(UUID(1))
  await app.run('mp.tick()')
  assert.equal(app.confirms.length, 2, 'al registrar no se pregunta de nuevo')
  assert.deepEqual(stock(app), { uni: 0, x: 1 })
  app.cerrar()
})

test('la espera reemplaza al ticket: importe, QR de la caja, tres botones y anuncio', async () => {
  const app = await enEspera()
  const html = app.html('#app')
  assert.match(html, /Esperando el pago…/)
  assert.match(html, /<img[^>]+src="https:\/\/img\.test\/qr-b\.png"/)
  assert.match(html, /QR impreso/)
  for (const b of ['Verificar', 'Cancelar cobro', 'Registrar sin verificar']) assert.match(html, new RegExp('>' + b + '<'))
  assert.match(html, /role="status"/)
  assert.doesNotMatch(html, /Agregar a la venta|cartBox|Atender otra venta|Quitar la espera/)
  assert.ok(html.includes(app.run('fmt(6000)')))
  manejadoresValidos(app, html)
  assert.equal(app.run('cart.length'), 0)
  assert.deepEqual(pend(app).ticket.cart, [{ productId: 'uni', name: 'Pipeta · Unidad', price: 3000, qty: 2 }])
  app.run(`view = 'caja'; render()`)
  assert.match(barra(app), /Cobro en espera/)
  app.cerrar()
})

test('en el posnet no se muestra el QR', async () => {
  const app = await enEspera({}, 'tarjeta')
  assert.doesNotMatch(app.html('#app'), /<img/)
  assert.match(app.html('#app'), /posnet/i)
  app.cerrar()
})

test('durante la espera no se puede pisar el ticket: ni lector ni "Editar"', async () => {
  const app = await abrir()
  app.run(CARRITO('efectivo') + 'cobrar();')
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  const teclas = app.escuchas.filter(([t]) => t === 'keydown').map(([, f]) => f)
  for (const key of ['1', '2', '3', '4', 'Enter']) teclas.forEach((f) => f({ key, preventDefault() {}, target: { tagName: 'BODY' } }))
  assert.equal(app.run('cart.length'), 0)
  app.run('editarVenta(S.movements[0].id)')
  assert.equal(app.run('cart.length'), 0)
  assert.equal(app.run('editing'), null)
  assert.match(app.avisos.at(-1), /cobro en espera/i)
  app.cerrar()
})

test('acreditado: registra la venta una vez, avisa y deja el ticket vacío; no se sigue consultando', async () => {
  const app = await enEspera()
  app.servidor.pagar(UUID(1))
  await app.run('mp.tick()')
  assert.equal(app.run('S.movements.length'), 1)
  assert.equal(app.run('S.movements[0].mpCobro'), UUID(1))
  assert.deepEqual(stock(app), { uni: 3, x: 1 })
  assert.match(barra(app), /✓ Acreditado\. Venta registrada\./)
  assert.match(barra(app), /role="status"/)
  // cartel verde de pago recibido
  const cartel = app.el('#okdlg')
  assert.equal(cartel.open, true)
  assert.match(cartel.innerHTML, /Pago recibido/)
  assert.match(cartel.innerHTML, /6\.000/)
  assert.match(cartel.innerHTML, /QR ·/)
  assert.match(cartel.innerHTML, /Venta registrada y verificada/)
  app.run('mpExitoCerrar()')
  assert.equal(cartel.open, false)
  assert.equal(pend(app), null)
  assert.equal(app.run('cart.length'), 0)
  assert.match(app.html('#app'), /Agregar a la venta/)
  const antes = acciones(app).filter((a) => a === 'verificar').length
  await app.run('mp.tick()')
  await app.run('mp.tick()')
  assert.equal(acciones(app).filter((a) => a === 'verificar').length, antes)
  assert.equal(app.run('S.movements.length'), 1)
  app.cerrar()
})

test('la espera sobrevive a recargar y al cierre por inactividad', async () => {
  const app = await enEspera()
  await app.run('autoLogout()')
  assert.equal(pend(app).id, UUID(1))
  assert.equal(barra(app), '', 'sin sesión no se muestra nada')
  const n = acciones(app).length
  await app.run('mp.tick()')
  assert.equal(acciones(app).length, n, 'sin sesión no se consulta')
  const otra = await reabrir(app)
  otra.run(`view = 'vender'; render()`)
  assert.match(otra.html('#app'), /Esperando el pago…/)
  assert.match(otra.html('#app'), /qr-b\.png/)
  otra.servidor.pagar(UUID(1))
  await otra.run('mp.tick()')
  assert.equal(otra.run('S.movements.length'), 1)
  assert.deepEqual(stock(otra), { uni: 3, x: 1 })
  otra.cerrar()
})

test('cancelar: la venta vuelve a quedar cargada igual que antes', async () => {
  const app = await enEspera()
  await app.run('mp.cancelar()')
  assert.deepEqual(json(app, '[cart, pay, adj, who]'), [
    [{ productId: 'uni', name: 'Pipeta · Unidad', price: 3000, qty: 2 }], [{ method: 'qr', amount: 0, account: 'b' }], 0, 'Luna',
  ])
  assert.match(ticket(app), />Ya lo cobré</)
  assert.equal(app.run('S.movements.length'), 0)
  app.cerrar()
})

test('Registrar sin verificar: confirmación con el texto del diseño; registra sin verificar', async () => {
  let si = false
  const app = await enEspera({ confirmar: () => si })
  await app.run('mpRegistrarSinVerificar()')
  assert.equal(app.confirms.at(-1), 'La venta queda sin verificar. La Caja no puede saber si el cliente pagó de otra forma; si hay que devolver plata, se hace desde Mercado Pago.')
  assert.ok(!acciones(app).includes('sin_verificar'))
  si = true
  await app.run('mpRegistrarSinVerificar()')
  assert.equal(app.run('S.movements.length'), 1)
  assert.equal(app.run('S.movements[0].verified'), false)
  assert.equal(pend(app), null)
  app.cerrar()
})

test('sin respuesta del servidor se puede dejar la espera a un lado y vender a mano', async () => {
  const app = await enEspera()
  app.servidor.respuestas.verificar = () => 'red'
  await app.run('mp.tick()')
  assert.match(app.html('#app'), /Atender otra venta \(este cobro sigue en espera\)/)
  app.run('mpApartar()')
  const confirmacion = app.confirms.at(-1)
  assert.match(confirmacion, /NO se registra solo/)
  assert.match(confirmacion, /"Cancelar cobro" o "Registrar sin verificar"/)
  assert.match(confirmacion, /nunca cargues una venta manual nueva/)
  assert.match(app.html('#app'), /Agregar a la venta/)
  assert.match(barra(app), /Cobro en espera/)
  assert.match(barra(app), /Registrar sin verificar/)
  manejadoresValidos(app, barra(app))
  app.run(`cart = [{productId:'x', name:'Collar', price:500, qty:1}]; pay = [{method:'efectivo', amount:0}]; drawCart(); cobrar();`)
  assert.equal(app.run('S.movements.length'), 1)
  delete app.servidor.respuestas.verificar
  app.servidor.falso.filas.get(UUID(1)).estado = 'vencido'
  app.run(`cart = [{productId:'x', name:'Collar', price:500, qty:1}]`)
  await app.run('mp.tick()')
  assert.equal(app.run('cart[0].name'), 'Collar', 'no pisa la venta cargada')
  assert.match(barra(app), /Venta sin cobrar/)
  app.run('cart = []; mp.cargarGuardada(0)')
  assert.equal(app.run('cart[0].qty'), 2)
  app.cerrar()
})

test('cancelación negada: el error queda a la vista y se puede seguir vendiendo a mano', async () => {
  const servidor = servidorFalso()
  const app = await enEspera({ servidor })
  servidor.respuestas.cancelar = (b, filas) => ({ status: 409, cuerpo: { cobro: filas.get(b.id), error: 'Mercado Pago no permitió cancelar el cobro.' } })
  await app.run('mp.cancelar()')
  await app.run('mp.tick()')
  assert.match(app.html('#app'), /no permitió cancelar/)
  assert.match(app.html('#app'), /Atender otra venta \(este cobro sigue en espera\)/)
  app.cerrar()
})

test('posnet "Cancelando…", apartado y la misma venta cargada en efectivo: el pago no crea una segunda venta', async () => {
  const servidor = servidorFalso()
  const app = await enEspera({ servidor }, 'tarjeta')
  servidor.respuestas.cancelar = (b, filas) => { const c = filas.get(b.id); c.estado = 'cancelando'; return { status: 200, cuerpo: { cobro: c } } }
  await app.run('mp.cancelar()')
  app.run('mpApartar()')
  app.run(CARRITO('efectivo') + 'cobrar();')
  servidor.pagar(UUID(1))
  await app.run('mp.tick()')
  await app.run('mp.tick()')
  assert.equal(app.run('S.movements.length'), 1)
  assert.deepEqual(stock(app), { uni: 3, x: 1 })
  assert.doesNotMatch(barra(app), /✓ Acreditado/)
  assert.match(barra(app), /Cobro pagado sin registrar/)
  assert.match(barra(app), /fue esta venta y no se cobró nada más/)
  assert.match(barra(app), />Registrar acá</)
  assert.match(barra(app), />Descartar</)
  const otra = await reabrir(app)
  await otra.run('mp.tick()')
  assert.equal(otra.run('S.movements.length'), 1)
  assert.match(barra(otra), /fue esta venta y no se cobró nada más/, 'la instrucción sigue después de recargar')
  await otra.run(`mpDescartar('${UUID(1)}')`)
  assert.doesNotMatch(barra(otra), /Cobro pagado sin registrar/)
  assert.equal(otra.run('S.movements.length'), 1)
  otra.cerrar()
})

test('funciones quitadas con una espera: a los 10 minutos se puede quitar, con confirmación, y cerrar la caja', async () => {
  let si = true
  const servidor = servidorFalso()
  const app = await enEspera({ servidor, confirmar: () => si })
  const quitada = () => ({ status: 404, cuerpo: { message: 'Requested function was not found' } })
  for (const a of ['verificar', 'listar', 'estado']) servidor.respuestas[a] = quitada
  await app.run('mp.tick()')
  assert.doesNotMatch(app.html('#app'), /Quitar la espera/)
  const rec = pend(app)
  rec.falloDesde -= 11 * 60 * 1000
  app.local.setItem('caja_mp_pendiente', JSON.stringify(rec))
  await app.run('mp.tick()')
  assert.match(app.html('#app'), />Quitar la espera</)
  manejadoresValidos(app, app.html('#app'))
  si = false
  app.run('mpQuitarEspera()')
  assert.match(app.confirms.at(-1), /NO cancela el cobro/)
  assert.match(app.confirms.at(-1), /todavía podría pagarlo/)
  assert.match(app.confirms.at(-1), /revisá en Mercado Pago/i)
  assert.ok(pend(app))
  for (const parte of [/NO vuelve a Vender/, /guardada aparte/, /Ventas/, /otro dispositivo/]) assert.match(app.confirms.at(-1), parte)
  si = true
  await app.run('mpQuitarEspera()')
  assert.equal(pend(app), null)
  assert.equal(app.run('cart.length'), 0, 'sin poder comprobar, la venta no vuelve a Vender')
  assert.match(barra(app), /Venta guardada: puede estar cobrada/)
  assert.doesNotMatch(barra(app), /Venta sin cobrar/)
  assert.match(barra(app), /guardada aparte.*Ventas.*Mercado Pago/s)
  assert.doesNotMatch(barra(app), /Cobro en espera/)
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app), 'se puede cerrar la caja')
  app.cerrar()
})

test('otra pestaña dejó un cobro en espera: el botón viejo no crea otro y lo dice', async () => {
  const app = await abrir()
  app.run(CARRITO())
  app.local.setItem('caja_mp_pendiente', JSON.stringify({ token: 'otra', fase: 'creando', id: UUID(8), datos: { cuenta: 'b', via: 'qr', items: [] }, ticket: { cart: [] }, total: 1, monto: 1, ts: Date.now() }))
  await app.run('mpCobrarAuto()')
  assert.deepEqual(crearon(app), [])
  assert.match(app.avisos.at(-1), /cobro en espera/i)
  assert.equal(app.run('cart.length'), 1)
  app.cerrar()
})

test('al frenar o mostrar un cobro ajeno se advierte no dejar cargada la misma venta', async () => {
  const app = await abrir({ servidor: servidorFalso({ cobros: [cobroAjeno(9)] }) })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  assert.match(app.html('#dlg'), /Si es la venta que tenés cargada, cancelala/)
  app.cerrar()
})

test('se pierde la respuesta de crear: no se crea otro y se recupera', async () => {
  const servidor = servidorFalso()
  let creados = 0
  servidor.respuestas.crear = (d, filas) => { creados++; filas.set(UUID(1), cobroAjeno(1, { estado: 'pendiente', dispositivo: d.dispositivo, monto: 6000, venta: { items: d.items, ajuste: d.ajuste, cliente: d.cliente, pagos: d.pagos } })); return 'red' }
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  assert.equal(pend(app).id, UUID(1))
  await app.run('mp.tick()')
  assert.equal(creados, 1)
  app.cerrar()
})

test('crear perdido y la app reabierta con el cobro ya pagado: una venta y la pantalla queda resuelta', async () => {
  const servidor = servidorFalso()
  const guardado = new Map()
  servidor.respuestas.crear = (d) => {
    guardado.set(UUID(1), cobroAjeno(1, { dispositivo: d.dispositivo, monto: 6000, sesion_id: d.sesion_id, venta: { items: d.items, ajuste: d.ajuste, cliente: d.cliente, pagos: d.pagos } }))
    return 'red'
  }
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  assert.equal(pend(app).id, null)
  app.cerrar()
  for (const [id, c] of guardado) servidor.falso.filas.set(id, c) // recién ahora la lista lo trae
  const otra = await reabrir(app)
  await otra.run('mp.tick()')
  await otra.run('mp.tick()')
  assert.equal(otra.run('S.movements.length'), 1)
  assert.deepEqual(stock(otra), { uni: 3, x: 1 })
  assert.equal(pend(otra), null)
  assert.equal(otra.run('cart.length'), 0)
  otra.run(`view = 'vender'; render()`)
  assert.doesNotMatch(otra.html('#app') + barra(otra), /Volver a la venta|Buscando el cobro/)
  assert.match(barra(otra), /✓ Acreditado\. Venta registrada\./)
  otra.cerrar()
})

test('crear perdido con dos pestañas y el motor real: una venta, el stock una vez y ninguna ofrece la venta de nuevo', async () => {
  const servidor = servidorFalso()
  const guardado = []
  servidor.respuestas.crear = (d) => {
    guardado.push(cobroAjeno(1, { dispositivo: d.dispositivo, monto: 6000, sesion_id: d.sesion_id, venta: { items: d.items, ajuste: d.ajuste, cliente: d.cliente, pagos: d.pagos } }))
    return 'red'
  }
  const locks = locksCompartidos()
  const a = await abrir({ servidor, locks })
  a.run(CARRITO())
  await a.run('mpCobrarAuto()')
  assert.equal(pend(a).id, null)
  const b = await abrirApp({ disco: a.disco, local: a.local, nube: a.nube, cobros: a.cobros, locks })
  await asentar(b)
  servidor.falso.filas.set(UUID(1), guardado[0])
  await b.run('mp.refrescar()')
  assert.equal(pend(a).id, UUID(1))
  await Promise.all([a.run('mp.tick()'), b.run('mp.tick()')])
  await new Promise((r) => setTimeout(r, 40))
  await a.run('mp.tick()')
  await b.run('mp.tick()')
  await a.run('sync(true)')
  await b.run('sync(true)')
  assert.equal([...a.nube.tablas.get('prueba_movements').keys()].filter((k) => k.startsWith('mp-')).length, 1)
  assert.equal(a.nube.tablas.get('prueba_products').get('uni').data.stock, 3)
  assert.equal(pend(a), null)
  assert.equal(a.run('cart.length') + b.run('cart.length'), 0)
  assert.doesNotMatch(barra(a) + barra(b), /Volver a la venta|Venta sin cobrar/)
  a.cerrar()
  b.cerrar()
})

// Un crear cuya respuesta se pierde; la espera queda sin id y sin rastro.
async function perdidaSinRastro() {
  const servidor = servidorFalso()
  let pedido = null
  servidor.respuestas.crear = (d) => { pedido = d; return 'red' }
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  const rec = pend(app)
  rec.ts -= 61 * 1000
  app.local.setItem('caja_mp_pendiente', JSON.stringify(rec))
  await app.run('mp.tick()')
  assert.match(app.html('#app'), />Volver a la venta</)
  assert.doesNotMatch(app.html('#app'), /sin devolver la venta/)
  const cobro = (resto) => cobroAjeno(1, { dispositivo: DISP, monto: 6000, sesion_id: pedido.sesion_id, venta: { items: pedido.items, ajuste: pedido.ajuste, cliente: pedido.cliente, pagos: pedido.pagos }, ...resto })
  return { app, servidor, cobro }
}

test('"Volver a la venta": lo que registró otro dispositivo (lo dice el servidor) no vuelve al ticket', async () => {
  const { app, servidor, cobro } = await perdidaSinRastro()
  servidor.falso.filas.set(UUID(1), cobro({ registra: 'otro', registrado_en: '2031-03-10T12:01:00.000Z' }))
  await app.run('mpAbandonar()')
  assert.equal(pend(app), null)
  assert.equal(app.run('cart.length'), 0)
  assert.match(barra(app), /registrad/i)
  app.cerrar()
})

test('"Volver a la venta" no depende de la sincronización', async () => {
  const { app } = await perdidaSinRastro()
  app.run('sync = async () => false')
  await app.run('mpAbandonar()')
  assert.equal(pend(app), null)
  assert.equal(app.run('cart.length'), 1)
  app.cerrar()
})

test('sin poder comprobar: se quita la espera sin devolver la venta, con confirmación, y se puede cerrar', async () => {
  const { app, servidor } = await perdidaSinRastro()
  let si = false
  app.ctx.confirm = (t) => { app.confirms.push(t); return si }
  app.navegador.onLine = false
  app.run(`view = 'vender'; render()`)
  assert.match(app.html('#app'), />Quitar la espera sin devolver la venta</)
  manejadoresValidos(app, app.html('#app'))
  app.run('mpQuitarSinVenta()')
  assert.match(app.confirms.at(-1), /la venta NO vuelve/i)
  assert.match(app.confirms.at(-1), /Ventas/)
  assert.match(app.confirms.at(-1), /Mercado Pago/)
  assert.match(app.confirms.at(-1), /antes de volver a cobrarle/i)
  assert.ok(pend(app))
  si = true
  app.run('mpQuitarSinVenta()')
  assert.equal(pend(app), null)
  assert.equal(app.run('cart.length'), 0)
  assert.doesNotMatch(barra(app), /Venta sin cobrar|Cobro en espera/)
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app), 'se puede cerrar la caja')
  servidor.listarFalla = false
  app.cerrar()
})

test('"Volver a la venta" cuando no se puede comprobar: avisa y ofrece quitar sin devolver', async () => {
  const { app, servidor } = await perdidaSinRastro()
  servidor.listarFalla = true
  await app.run('mpAbandonar()')
  assert.ok(pend(app))
  assert.match(app.avisos.at(-1), /No se pudo comprobar/)
  assert.match(app.html('#app'), />Quitar la espera sin devolver la venta</)
  app.cerrar()
})

test('409 con un cobro: se muestra ese cobro y no se ofrece reintentar', async () => {
  const servidor = servidorFalso()
  const ajeno = cobroAjeno(7, { estado: 'pendiente' })
  servidor.respuestas.crear = (_d, filas) => { filas.set(ajeno.id, ajeno); return { status: 409, cuerpo: { cobro: ajeno, error: 'Ya hay un cobro pendiente en esa cuenta por esa vía.' } } }
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  const d = app.html('#dlg')
  assert.match(d, /Ya hay un cobro pendiente/)
  assert.match(d, /Otro/)
  assert.ok(d.includes(app.run('fmt(3000)')))
  assert.match(d, />Verificar</)
  assert.match(d, />Cancelar cobro</)
  assert.doesNotMatch(d, /Reintentar|Cobrar igual|Es esta venta/)
  manejadoresValidos(app, d)
  assert.equal(app.run('cart.length'), 1)
  app.cerrar()
})

test('antes de crear: un pagado sin registrar de la misma cuenta y vía frena hasta confirmar que es otra venta', async () => {
  const app = await abrir({ servidor: servidorFalso({ cobros: [cobroAjeno(9)] }) })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  assert.deepEqual(crearon(app), [])
  const d = app.html('#dlg')
  assert.match(d, /sin registrar/)
  assert.match(d, />Registrar acá</)
  assert.match(d, />Es otra venta: cobrar igual</)
  manejadoresValidos(app, d)
  await app.run('mpOtraVenta()')
  assert.equal(crearon(app).length, 1)
  app.cerrar()
})

test('si el cobro que frena es esta misma venta, se adopta: registra una vez y el ticket queda vacío', async () => {
  const mismo = cobroAjeno(9, {
    dispositivo: DISP, monto: 6000, tardio: true,
    venta: { items: [{ productId: 'uni', name: 'Pipeta · Unidad', precio: 3000, cantidad: 2 }], ajuste: 0, cliente: 'Luna', pagos: [{ metodo: 'qr', monto: 6000, auto: true, cuenta: 'b' }] },
  })
  const app = await abrir({ servidor: servidorFalso({ cobros: [mismo] }) })
  app.run(CARRITO())
  await app.run('mpCobrarAuto()')
  assert.match(app.html('#dlg'), /Es esta venta/)
  await app.run(`mpAdoptar('${UUID(9)}')`)
  assert.equal(app.run('cart.length'), 0)
  assert.deepEqual(crearon(app), [])
  // llegó tarde (no se registra solo), pero la persona tocó "registrarla"
  assert.equal(app.run('S.movements.length'), 1)
  assert.deepEqual(stock(app), { uni: 3, x: 1 })
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Avisos de plata y cobros por registrar
// ---------------------------------------------------------------------------
test('aviso de plata: fijo y visible en todas las pantallas, con Verificar, Cancelar y descarte confirmado', async () => {
  let si = false
  const servidor = servidorFalso()
  const app = await enEspera({ servidor, confirmar: () => si })
  servidor.respuestas.cancelar = (b, filas) => { const c = filas.get(b.id); c.estado = 'cancelado'; return { status: 200, cuerpo: { cobro: c, aviso: VIVA } } }
  await app.run('mp.cancelar()')
  for (const v of ['caja', 'vender', 'stock']) {
    app.run(`view = '${v}'; render()`)
    assert.ok(barra(app).includes(VIVA), v)
  }
  assert.match(barra(app), /monob hi/)
  assert.match(barra(app), /mp\.verificarCobro/)
  assert.match(barra(app), /mpCancelarAviso/)
  manejadoresValidos(app, barra(app))
  app.run(`mpDescartarAviso('${UUID(1)}')`)
  assert.match(app.confirms.at(-1), /todavía podría pagar/)
  assert.ok(barra(app).includes(VIVA))
  si = true
  app.run(`mpDescartarAviso('${UUID(1)}')`)
  assert.ok(!barra(app).includes(VIVA))
  app.cerrar()
})

test('por registrar: "Registrar acá" y "Descartar"; sin "Descartar" si es sin verificar; descartar se confirma', async () => {
  let si = false
  const servidor = servidorFalso({ cobros: [cobroAjeno(3), cobroAjeno(4, { estado: 'cancelado', sin_verificar: true, acreditado_en: null })] })
  const app = await abrir({ servidor, confirmar: () => si })
  const html = barra(app)
  assert.equal([...html.matchAll(/>Registrar acá</g)].length, 2)
  assert.equal([...html.matchAll(/>Descartar</g)].length, 1)
  assert.ok(html.includes(`mpDescartar('${UUID(3)}')`))
  manejadoresValidos(app, html)
  await app.run(`mpDescartar('${UUID(3)}')`)
  assert.match(app.confirms.at(-1), /devolución se hace en Mercado Pago/)
  assert.ok(!acciones(app).includes('descartar'))
  si = true
  await app.run(`mpDescartar('${UUID(3)}')`)
  assert.ok(acciones(app).includes('descartar'))
  assert.ok(!barra(app).includes(UUID(3)))
  await app.run(`mpRegistrarAca('${UUID(4)}')`)
  assert.equal(app.run('S.movements.length'), 1)
  assert.deepEqual(app.cobros.llamadas.find((b) => b.accion === 'tomar').forzar, true)
  assert.match(barra(app), /registrada sin verificar/i)
  app.cerrar()
})

test('por registrar: con un pedido en curso el botón queda deshabilitado', async () => {
  const servidor = servidorFalso({ cobros: [cobroAjeno(3)] })
  const app = await abrir({ servidor })
  app.cobros.colgar = (b) => b.accion === 'tomar'
  app.run(`mpRegistrarAca('${UUID(3)}')`)
  await hasta(() => acciones(app).includes('tomar'))
  assert.match(barra(app), new RegExp(`mpRegistrarAca\\('${UUID(3)}'\\)" disabled`))
  app.cerrar()
})

test('revisar: advierte que puede descontar dos veces y solo la nueva confirmación manda la marca revisada', async () => {
  const servidor = servidorFalso({ cobros: [cobroAjeno(3)] })
  const app = await abrir({ servidor })
  const vieja = Date.now() - 20 * 60 * 1000
  app.disco.datos.set('mp:' + UUID(3), { ts: vieja })
  await app.run(`mpRegistrarAca('${UUID(3)}')`)
  const d = app.html('#dlg')
  assert.match(d, /descontar el stock dos veces/)
  assert.match(d, /en parte/)
  assert.match(d, /otras pestañas/)
  assert.match(d, /stock y las ventas/)
  assert.match(d, /mpConfirmarRevisado\(/)
  manejadoresValidos(app, d)
  assert.equal(app.run('S.movements.length'), 0)
  // mientras la persona mira, otra pestaña registra: su confirmación ya no vale
  app.disco.datos.set('mp:' + UUID(3), { ts: vieja + 1 })
  await app.run('mpConfirmarRevisado()')
  assert.equal(app.run('S.movements.length'), 0)
  assert.match(app.html('#dlg'), /descontar el stock dos veces/, 'vuelve a pedir que se revise')
  await app.run('mp.tick()')
  assert.equal(app.run('S.movements.length'), 0, 'la marca nueva no se manda sola')
  await app.run('mpConfirmarRevisado()')
  assert.equal(app.run('S.movements.length'), 1)
  assert.deepEqual(stock(app), { uni: 4, x: 1 })
  await app.run('mpConfirmarRevisado()')
  assert.equal(app.run('S.movements.length'), 1)
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Ventas registradas
// ---------------------------------------------------------------------------
async function conVentaVerificada(opciones = {}) {
  const app = await enEspera(opciones)
  app.servidor.pagar(UUID(1))
  await app.run('mp.tick()')
  assert.equal(app.run('S.movements[0].verified'), true)
  return app
}

test('venta verificada automáticamente: sin "Editar" ni destildar, tampoco llamando a las funciones', async () => {
  const app = await conVentaVerificada()
  const html = app.run('movTable(S.movements)')
  assert.doesNotMatch(html, /editarVenta|toggleVerified/)
  assert.match(html, /✓ Verificado/)
  assert.match(html, /anular\(/)
  app.run('toggleVerified(S.movements[0].id)')
  assert.equal(app.run('S.movements[0].verified'), true)
  app.run('editarVenta(S.movements[0].id)')
  assert.equal(app.run('editing'), null)
  assert.equal(app.run('cart.length'), 0)
  app.cerrar()
})

test('si una venta se verifica sola mientras se la está editando, no se guardan los cambios', async () => {
  const app = await enEspera()
  await app.run('mpRegistrarSinVerificar()')
  app.run('editarVenta(S.movements[0].id); cart[0].qty = 1;')
  app.run('S.movements[0].verified = true; cobrar()')
  assert.equal(app.run('S.movements.filter(m => !m.voided).length'), 1)
  assert.deepEqual(stock(app), { uni: 3, x: 1 })
  assert.match(app.avisos.at(-1), /no se puede editar/i)
  app.cerrar()
})

test('venta sin verificar de un cobro: se puede verificar a mano, avisando que después no se destilda', async () => {
  let si = true
  const app = await enEspera({ confirmar: () => si })
  await app.run('mpRegistrarSinVerificar()')
  assert.match(app.run('movTable(S.movements)'), /toggleVerified/)
  assert.match(app.run('movTable(S.movements)'), /editarVenta/)
  si = false
  app.run('toggleVerified(S.movements[0].id)')
  assert.equal(app.run('S.movements[0].verified'), false)
  assert.match(app.confirms.at(-1), /no se puede destildar ni editar/)
  app.cerrar()
})

test('anular una venta con mpCobro avisa que no devuelve la plata; las demás como hoy', async () => {
  const app = await conVentaVerificada()
  app.run('anular(S.movements[0].id)')
  assert.match(app.confirms.at(-1), /Anular no devuelve la plata\. La devolución se hace desde Mercado Pago\./)
  app.run(CARRITO('efectivo') + 'cobrar(); anular(S.movements[1].id)')
  assert.equal(app.confirms.at(-1), '¿Anular esta venta completa? Se devuelve el stock.')
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Cierre
// ---------------------------------------------------------------------------
const abrioCierre = (app) => app.run('dlg.open') && /Efectivo contado/.test(app.html('#dlg'))

test('cierre sin cuentas conectadas: igual que hoy, sin esperas ni consultas', async () => {
  const app = await abrir({ servidor: servidorFalso({ estado: cuentas() }) })
  const n = acciones(app).length
  app.run('cerrarDlg()')
  assert.ok(abrioCierre(app), 'se abre en el momento')
  assert.equal(acciones(app).length, n)
  app.run('cerrarCaja()')
  assert.ok(app.run('S.sessions[0].closedAt'))
  assert.deepEqual(app.confirms, [])
  app.cerrar()
})

test('cierre: con un cobro pendiente en este dispositivo no se puede', async () => {
  const app = await enEspera()
  await app.run('cerrarDlg()')
  assert.match(app.avisos.at(-1), /pendiente en este dispositivo/)
  assert.ok(!abrioCierre(app))
  app.navegador.onLine = false
  await app.run('cerrarDlg()')
  assert.ok(!abrioCierre(app))
  app.cerrar()
})

test('cierre: un pendiente en otro dispositivo bloquea con internet, también al confirmar', async () => {
  const servidor = servidorFalso({ cobros: [cobroAjeno(5, { estado: 'pendiente' })] })
  const app = await abrir({ servidor })
  await app.run('cerrarDlg()')
  assert.match(app.avisos.at(-1), /otro dispositivo/)
  assert.ok(!abrioCierre(app))
  servidor.falso.filas.clear()
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app))
  servidor.falso.filas.set(UUID(5), cobroAjeno(5, { estado: 'pendiente' }))
  await app.run('cerrarCaja()')
  assert.match(app.avisos.at(-1), /otro dispositivo/)
  assert.equal(app.run('S.sessions[0].closedAt'), undefined)
  servidor.falso.filas.clear()
  await app.run('cerrarCaja()')
  assert.ok(app.run('S.sessions[0].closedAt'))
  app.cerrar()
})

test('"Cancelar cobro" sobre un cobro de otro dispositivo pide confirmación; el propio no', async () => {
  let si = false
  const servidor = servidorFalso({ cobros: [cobroAjeno(5, { estado: 'pendiente' }), cobroAjeno(6, { estado: 'pendiente', cuenta: 'a', dispositivo: DISP })] })
  const app = await abrir({ servidor, confirmar: () => si })
  await app.run('mp.refrescar()')
  const boton = (n) => new RegExp(`onclick="([^"]*'${UUID(n)}'[^"]*)">Cancelar cobro<`).exec(barra(app))[1]
  const ajeno = boton(5), propio = boton(6)
  manejadoresValidos(app, barra(app))
  const cancelados = () => app.cobros.llamadas.filter((b) => b.accion === 'cancelar').map((b) => b.id)

  await app.run(ajeno)
  assert.match(app.confirms.at(-1), /otro dispositivo/)
  assert.match(app.confirms.at(-1), /puede estar pagando/)
  assert.deepEqual(cancelados(), [], 'sin el sí no se cancela')

  // el mismo botón en el diálogo de "Ya hay un cobro"
  app.run(`mpDlgExistente({cobro: ${JSON.stringify(cobroAjeno(5, { estado: 'pendiente' }))}, error: 'Ya hay uno.', adoptable: null})`)
  const enDialogo = /onclick="([^"]*)">Cancelar cobro</.exec(app.html('#dlg'))[1]
  const antes = app.confirms.length
  await app.run(enDialogo)
  assert.equal(app.confirms.length, antes + 1)
  assert.deepEqual(cancelados(), [])

  const confirmaciones = app.confirms.length
  await app.run(propio)
  assert.equal(app.confirms.length, confirmaciones, 'el propio no pregunta')
  assert.deepEqual(cancelados(), [UUID(6)])
  si = true
  await app.run(ajeno)
  await hasta(() => cancelados().includes(UUID(5)))
  app.cerrar()
})

test('cierre: un cobro ajeno ya pasado de plazo según el servidor se avisa fuerte y deja cerrar', async () => {
  let si = false
  const servidor = servidorFalso()
  const app = await abrir({ servidor, confirmar: () => si })
  const viejo = cobroAjeno(5, { estado: 'pendiente' })
  servidor.respuestas.listar = () => ({ status: 200, cuerpo: { cobros: [viejo], ahora: '2026-11-28T12:16:00.000Z' } })
  await app.run('cerrarDlg()')
  assert.match(app.confirms.at(-1), /⚠.*Mercado Pago.*puede haberse pagado/s)
  assert.ok(!abrioCierre(app))
  si = true
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app))
  await app.run('cerrarCaja()')
  assert.ok(app.run('S.sessions[0].closedAt'))
  assert.match(barra(app), /Cobro pendiente en otro dispositivo/, 'sigue listado')
  app.cerrar()
})

test('cierre: sin poder consultar o sin internet se avisa y se permite', async () => {
  let si = false
  const servidor = servidorFalso()
  const app = await abrir({ servidor, confirmar: () => si })
  servidor.listarFalla = true
  await app.run('cerrarDlg()')
  assert.match(app.confirms.at(-1), /No se pudo consultar/)
  assert.ok(!abrioCierre(app))
  si = true
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app))
  app.run('closeModal()')
  app.navegador.onLine = false
  await app.run('cerrarDlg()')
  assert.match(app.confirms.at(-1), /Sin internet/)
  assert.ok(abrioCierre(app))
  await app.run('cerrarCaja()')
  assert.ok(app.run('S.sessions[0].closedAt'))
  app.cerrar()
})

test('cierre: un cobro pagado sin registrar de esa caja se avisa antes', async () => {
  let si = false
  const app = await abrir({ servidor: servidorFalso({ cobros: [cobroAjeno(3)] }), confirmar: () => si })
  await app.run('cerrarDlg()')
  assert.match(app.confirms.at(-1), /sin registrar/)
  assert.ok(!abrioCierre(app))
  si = true
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app))
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Configuración
// ---------------------------------------------------------------------------
const verConfig = (app) => { app.run(`ganUnlocked = true; view = 'config'; render()`); return app.html('#app') }

test('configuración: conectar pide la url a mp-conectar y navega solo a Mercado Pago', async () => {
  const servidor = servidorFalso()
  let url = 'https://auth.mercadopago.com/authorization?x=1'
  servidor.respuestas['mp-conectar'] = () => ({ status: 200, cuerpo: { url } })
  const app = await abrir({ servidor })
  const html = verConfig(app)
  assert.match(html, /Conectar con Mercado Pago/)
  assert.match(html, /Reconectar/)
  assert.match(html, /Desconectar/)
  assert.match(html, /Mostrador/)
  manejadoresValidos(app, html)
  await app.run(`mpConectar('a')`)
  assert.equal(app.run('location.href'), url)
  assert.deepEqual(app.cobros.otras.find((x) => x.nombre === 'mp-conectar'), { nombre: 'mp-conectar', cuenta: 'a' })
  url = 'https://otro-sitio.test/'
  app.run(`location.href = 'http://caja.test/caja/'`)
  await app.run(`mpConectar('a')`)
  assert.equal(app.run('location.href'), 'http://caja.test/caja/')
  app.cerrar()
})

test('configuración: una cuenta que pide reconectar deja volver a probar y reconectar', async () => {
  const app = await abrir({ servidor: servidorFalso({ estado: cuentas({ b: { ...LISTA_B, reconectar: true } }) }) })
  const html = verConfig(app)
  assert.match(html, /volver a conectar/i)
  assert.match(html, />Reconectar</)
  assert.match(html, />Probar de nuevo</)
  assert.match(html, /mpCajas\('b'\)/)
  assert.match(html, /mpTerminales\('b'\)/)
  manejadoresValidos(app, html)
  app.cerrar()
})

test('configuración: desconectar avisa que el modo del posnet no cambia', async () => {
  let si = false
  const servidor = servidorFalso()
  servidor.respuestas.desconectar = () => ({ status: 200, cuerpo: { ok: true } })
  const app = await abrir({ servidor, confirmar: () => si })
  await app.run(`mpDesconectar('b')`)
  assert.match(app.confirms.at(-1), /modo del posnet no cambia/)
  assert.ok(!app.cobros.otras.some((x) => x.accion === 'desconectar'))
  si = true
  await app.run(`mpDesconectar('b')`)
  assert.ok(app.cobros.otras.some((x) => x.accion === 'desconectar' && x.cuenta === 'b'))
  app.cerrar()
})

test('configuración: una cuenta conectada no se puede quitar, ni sin internet', async () => {
  const app = await abrir()
  app.run(`saveSettings({accounts:['MP Nadia','MP Guido']})`)
  app.run('removeAccount()')
  assert.match(app.avisos.at(-1), /conectada con Mercado Pago/)
  assert.equal(app.run('getSet().accounts.length'), 2)
  app.navegador.onLine = false
  app.servidor.respuestas.estado = () => 'red'
  await app.run('mp.cargarEstado()')
  app.run('removeAccount()')
  assert.equal(app.run('getSet().accounts.length'), 2)
  app.cerrar()
})

test('caja QR: listar, advertir antes de elegir una existente, y crear', async () => {
  let si = false
  const servidor = servidorFalso()
  servidor.respuestas.listar_cajas = () => ({ status: 200, cuerpo: { cajas: [{ externalPosId: 'CAJA1', nombre: 'La del cartel', qrImagen: null, elegida: false }] } })
  servidor.respuestas.elegir_caja = () => ({ status: 200, cuerpo: { ok: true, pos: { nombre: 'La del cartel', qrImagen: null } } })
  servidor.respuestas.crear_caja = () => ({ status: 502, cuerpo: { error: 'Mercado Pago no creó la sucursal.' } })
  const app = await abrir({ servidor, confirmar: () => si })
  await app.run(`mpCajas('b')`)
  const d = app.html('#dlg')
  assert.match(d, /La del cartel/)
  assert.match(d, /QR impreso del mostrador/)
  for (const campo of ['nombre', 'calle', 'numero', 'ciudad', 'provincia', 'latitud', 'longitud']) assert.ok(d.includes(`id="mpc-${campo}"`), campo)
  manejadoresValidos(app, d)
  await app.run('mpElegirCaja(0)')
  assert.match(app.confirms.at(-1), /QR impreso del mostrador.*puede aparecerle a quien escanee ese cartel/s)
  assert.ok(!app.cobros.otras.some((x) => x.accion === 'elegir_caja'))
  si = true
  await app.run('mpElegirCaja(0)')
  assert.equal(app.cobros.otras.find((x) => x.accion === 'elegir_caja').external_pos_id, 'CAJA1')
  await app.run(`mpCajas('b')`)
  app.el('#mpc-latitud').value = '-34,6'
  app.el('#mpc-nombre').value = 'Vet'
  await app.run('mpCrearCaja()')
  const pedido = app.cobros.otras.find((x) => x.accion === 'crear_caja')
  assert.equal(pedido.crear.latitud, '-34.6')
  assert.equal(pedido.crear.nombre, 'Vet')
  assert.match(app.el('#mpmsg').textContent, /no creó la sucursal/)
  app.cerrar()
})

test('posnet: se puede pasar a PDV y volver a modo normal, con confirmación y solo entre esos dos modos', async () => {
  const servidor = servidorFalso()
  servidor.respuestas.listar_terminales = () => ({ status: 200, cuerpo: { terminales: [{ id: 'T-PDV', modo: 'PDV', elegida: false }, { id: 'T-STAND', modo: 'STANDALONE', elegida: false }, { id: 'T-OTRO', modo: 'SELF_SERVICE', elegida: false }] } })
  servidor.respuestas.modo_terminal = () => ({ status: 200, cuerpo: { ok: true, terminalId: 'T-PDV' } })
  let acepta = false
  const app = await abrir({ servidor, confirmar: (t) => (/modo PDV|modo normal/.test(t) ? acepta : true) })
  const cambios = () => app.cobros.otras.filter((x) => x.accion === 'modo_terminal')
  await app.run(`mpTerminales('b')`)
  const d = app.html('#dlg')
  assert.equal([...d.matchAll(/Pasar a modo PDV/g)].length, 1, 'solo el que está en modo normal')
  assert.equal([...d.matchAll(/Volver a modo normal/g)].length, 2, 'una en el texto y un botón, solo en el que está en PDV')
  assert.equal([...d.matchAll(/Usar este posnet/g)].length, 1)
  assert.match(d, /Modo normal: cobra por su cuenta/)
  assert.match(d, /Modo PDV: cobra solo lo que manda la caja/)
  assert.match(d, /Este modo no se cambia desde acá/)
  manejadoresValidos(app, d)
  // modos que no corresponden: no se pide nada
  acepta = true
  await app.run(`mpModoTerminal(2, 'PDV')`)           // otro modo
  await app.run(`mpModoTerminal(0, 'PDV')`)           // ya está en PDV
  await app.run(`mpModoTerminal(1, 'STANDALONE')`)    // ya está en modo normal
  await app.run(`mpModoTerminal(1, 'SELF_SERVICE')`)  // modo no permitido
  assert.equal(cambios().length, 0)
  // sin confirmar no cambia nada
  acepta = false
  await app.run(`mpModoTerminal(1, 'PDV')`)
  assert.equal(cambios().length, 0)
  assert.ok(app.confirms.some((t) => /NO cobra por su cuenta/.test(t)))
  // a PDV
  acepta = true
  await app.run(`mpModoTerminal(1, 'PDV')`)
  assert.deepEqual(cambios()[0], { nombre: 'mp-config', accion: 'modo_terminal', cuenta: 'b', terminal_id: 'T-STAND', modo: 'PDV' })
  assert.ok(app.avisos.some((a) => /quedó en modo PDV.*Reiniciá el posnet/.test(a)))
  // de vuelta a modo normal
  await app.run(`mpTerminales('b')`)
  await app.run(`mpModoTerminal(0, 'STANDALONE')`)
  assert.deepEqual(cambios()[1], { nombre: 'mp-config', accion: 'modo_terminal', cuenta: 'b', terminal_id: 'T-PDV', modo: 'STANDALONE' })
  assert.ok(app.avisos.some((a) => /volvió a modo normal.*Reiniciá el posnet/.test(a)))
  assert.ok(app.confirms.some((t) => /Volver el posnet a modo normal/.test(t)))
  // usar el que ya está en PDV sigue igual
  await app.run(`mpTerminales('b')`)
  await app.run('mpUsarTerminal(1)')
  await app.run('mpUsarTerminal(2)')
  assert.equal(cambios().length, 2)
  await app.run('mpUsarTerminal(0)')
  assert.deepEqual(cambios()[2], { nombre: 'mp-config', accion: 'modo_terminal', cuenta: 'b', terminal_id: 'T-PDV', modo: 'PDV' })
  app.cerrar()
})

test('posnet: con un cobro en espera en esa cuenta no se cambia el modo', async () => {
  const servidor = servidorFalso()
  servidor.respuestas.listar_terminales = () => ({ status: 200, cuerpo: { terminales: [{ id: 'T-STAND', modo: 'STANDALONE', elegida: false }] } })
  const app = await abrir({ servidor })
  app.run(CARRITO('qr', 'b'))
  await app.run('mpCobrarAuto()')
  assert.ok(app.run('mp.pendiente()'), 'hay una espera en la cuenta b')
  await app.run(`mpTerminales('b')`)
  await app.run(`mpModoTerminal(0, 'PDV')`)
  assert.ok(app.avisos.some((a) => /cobro en espera en esa cuenta/.test(a)))
  assert.ok(!app.cobros.otras.some((x) => x.accion === 'modo_terminal'))
  app.cerrar()
})

for (const [valor, texto] of [['ok', /quedó conectada/], ['error', /No se pudo conectar/]]) {
  test(`al volver con ?mp=${valor} se avisa y se limpia la dirección`, async () => {
    const app = await abrir({ buscar: `?mp=${valor}&x=1`, semilla: false })
    assert.equal(app.avisos.filter((a) => texto.test(a)).length, 1)
    assert.deepEqual(app.direcciones, ['/caja/?x=1'])
    app.cerrar()
  })
}

test('sin ?mp no se toca la dirección', async () => {
  const app = await abrir({ semilla: false })
  assert.deepEqual(app.direcciones, [])
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Volver a la app con una espera sin id
// ---------------------------------------------------------------------------
test('volver a la app reinicia el espaciado aunque se haya bajado hace instantes', async () => {
  const app = await abrir()
  app.run('globalThis.__reanudadas = 0; const original = mp.reanudar; mp = { ...mp, reanudar(){ __reanudadas++; return original && original() } }')
  const visibilidad = app.escuchasDoc.find(([t]) => t === 'visibilitychange')[1]
  app.run('lastPull = Date.now()')
  visibilidad()
  assert.equal(app.run('__reanudadas'), 1)
  await app.run('mpArrancar()')
  assert.equal(app.run('__reanudadas'), 2, 'también al arrancar o recuperar internet')
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Venta guardada que puede estar cobrada
// ---------------------------------------------------------------------------
const guardadaEn = (app, sinCobrar) => app.local.setItem('caja_mp_ventas_guardadas', JSON.stringify([
  { ticket: { cart: [{ productId: 'uni', name: 'Pipeta · Unidad', price: 3000, qty: 2 }], pay: [{ method: 'qr', amount: 0, account: 'b' }], adj: 0, who: 'Luna' }, total: 6000, ts: 1, ...(sinCobrar === undefined ? {} : { sinCobrar }) },
]))

for (const [nombre, marca] of [['sin la marca (guardado viejo)', undefined], ['marcada como dudosa', false]]) {
  test(`venta guardada ${nombre}: dice que puede estar cobrada y cargarla pide confirmación`, async () => {
    let si = false
    const app = await abrir({ confirmar: () => si })
    guardadaEn(app, marca)
    app.run('mpPintar()')
    assert.match(barra(app), /Venta guardada: puede estar cobrada/)
    assert.doesNotMatch(barra(app), /sin cobrar/i)
    assert.match(barra(app), /Antes de cargarla o cobrarla, revisá Ventas \(Historial\) y la actividad de Mercado Pago/)
    app.run('mpCargarGuardada(0)')
    assert.equal(app.confirms.length, 1)
    assert.match(app.confirms[0], /Ventas.*Mercado Pago/s)
    assert.equal(app.run('cart.length'), 0, 'sin el sí no se carga')
    app.run('mpQuitarGuardada(0)')
    assert.match(app.confirms.at(-1), /puede estar cobrada/i)
    assert.doesNotMatch(app.confirms.at(-1), /No está cobrada/)
    si = true
    app.run('mpCargarGuardada(0)')
    assert.equal(app.run('cart[0].qty'), 2)
    app.cerrar()
  })
}

test('venta guardada probada sin cobrar: se carga sin preguntar, como antes', async () => {
  const app = await abrir()
  guardadaEn(app, true)
  app.run('mpPintar()')
  assert.match(barra(app), /Venta sin cobrar guardada/)
  assert.doesNotMatch(barra(app), /puede estar cobrada/)
  app.run('mpCargarGuardada(0)')
  assert.deepEqual(app.confirms, [])
  assert.equal(app.run('cart[0].qty'), 2)
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Confirmaciones al cancelar
// ---------------------------------------------------------------------------
const botonDe = (html, texto) => new RegExp(`onclick="([^"]*)"[^>]*>${texto}<`).exec(html)[1]
const cancelaciones = (app) => app.cobros.llamadas.filter((b) => b.accion === 'cancelar').length

for (const [nombre, dispositivo] of [['propio', DISP], ['de otro dispositivo', 'disp-otro']]) {
  test(`el "Cancelar" de "Ojo: revisá este cobro" pide confirmación (cobro ${nombre})`, async () => {
    let si = false
    const app = await abrir({ confirmar: () => si })
    const c = cobroAjeno(5, { estado: 'pendiente', dispositivo })
    app.cobros.filas.set(c.id, c)
    app.local.setItem('caja_mp_avisos', JSON.stringify({ [c.id]: { id: c.id, cobro: c, texto: VIVA, error: null } }))
    app.run('mpPintar()')
    const boton = botonDe(barra(app), 'Cancelar')
    manejadoresValidos(app, barra(app))
    await app.run(boton)
    assert.equal(app.confirms.length, 1)
    assert.match(app.confirms[0], /Cancelar/)
    if (dispositivo === DISP) assert.doesNotMatch(app.confirms[0], /otro dispositivo/)
    else assert.match(app.confirms[0], /otro dispositivo.*puede estar pagando ahora/s)
    assert.equal(cancelaciones(app), 0, 'sin el sí no se cancela')
    si = true
    await app.run(boton)
    assert.equal(cancelaciones(app), 1)
    app.cerrar()
  })
}

test('"Cancelar cobro" de la espera: la propia no pregunta; la de un cobro de otro dispositivo sí', async () => {
  let si = false
  const app = await enEspera({ confirmar: () => si })
  const boton = () => botonDe(app.html('#app'), 'Cancelar cobro')
  const rec = pend(app)
  app.local.setItem('caja_mp_pendiente', JSON.stringify({ ...rec, cobro: { ...rec.cobro, dispositivo: 'disp-otro' } }))
  await app.run(boton())
  assert.equal(app.confirms.length, 1)
  assert.match(app.confirms[0], /otro dispositivo.*puede estar pagando ahora/s)
  assert.equal(cancelaciones(app), 0)
  app.local.setItem('caja_mp_pendiente', JSON.stringify(rec))
  await app.run(boton())
  assert.equal(app.confirms.length, 1, 'la propia no pregunta')
  assert.equal(cancelaciones(app), 1)
  app.cerrar()
})

// ---------------------------------------------------------------------------
// El cierre no se saltea un aviso que apareció después
// ---------------------------------------------------------------------------
const cerrada = (app) => !!app.run('S.sessions[0].closedAt')
// Abre el diálogo de cierre diciendo que sí a lo que muestre.
async function conCierreAbierto(cobros = []) {
  const r = { si: true }
  const servidor = servidorFalso({ cobros })
  const app = await abrir({ servidor, confirmar: () => r.si })
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app))
  return { app, servidor, r, filas: servidor.falso.filas, vistos: app.confirms.length }
}

test('cierre: un cobro pagado que aparece con el diálogo abierto frena una vez y vuelve a preguntar', async () => {
  const { app, filas, r, vistos } = await conCierreAbierto()
  assert.equal(vistos, 0)
  filas.set(UUID(3), cobroAjeno(3))
  r.si = false
  await app.run('cerrarCaja()')
  assert.equal(app.confirms.length, 1)
  assert.match(app.confirms[0], /información nueva[\s\S]*sin registrar[\s\S]*¿Cerrar la caja igual\?/)
  assert.ok(!cerrada(app))
  assert.ok(abrioCierre(app), 'el diálogo sigue abierto con lo cargado')
  r.si = true
  await app.run('cerrarCaja()')
  assert.ok(cerrada(app))
  assert.equal(app.confirms.length, 2, 'una sola pregunta más')
  app.cerrar()
})

test('cierre: con los mismos avisos que se vieron alcanza una sola confirmación', async () => {
  const { app, vistos } = await conCierreAbierto([cobroAjeno(3)])
  assert.equal(vistos, 1)
  await app.run('cerrarCaja()')
  assert.ok(cerrada(app))
  assert.equal(app.confirms.length, 1)
  app.cerrar()
})

test('cierre: otro cobro con el mismo texto, o el mismo con un aviso más grave, vuelve a preguntar', async () => {
  const otro = await conCierreAbierto([cobroAjeno(3)])
  otro.filas.delete(UUID(3))
  otro.filas.set(UUID(4), cobroAjeno(4))
  otro.r.si = false
  await otro.app.run('cerrarCaja()')
  assert.equal(otro.app.confirms.length, 2)
  assert.ok(!cerrada(otro.app))
  otro.app.cerrar()

  const servidor = servidorFalso()
  const viejo = cobroAjeno(5, { estado: 'pendiente' })
  let cobros = [viejo]
  servidor.respuestas.listar = () => ({ status: 200, cuerpo: { cobros, ahora: '2026-11-28T12:16:00.000Z' } })
  let si = true
  const app = await abrir({ servidor, confirmar: () => si })
  await app.run('cerrarDlg()')
  assert.ok(abrioCierre(app))
  cobros = [cobroAjeno(5)]
  si = false
  await app.run('cerrarCaja()')
  assert.equal(app.confirms.length, 2)
  assert.match(app.confirms[1], /sin registrar/)
  assert.ok(!cerrada(app))
  app.cerrar()
})

test('cierre: si no se puede consultar o se corta internet recién al confirmar, se avisa antes de cerrar', async () => {
  for (const [cortar, texto] of [[({ servidor }) => { servidor.listarFalla = true }, /No se pudo consultar/], [({ app }) => { app.navegador.onLine = false }, /Sin internet/]]) {
    const caso = await conCierreAbierto()
    cortar(caso)
    caso.r.si = false
    await caso.app.run('cerrarCaja()')
    assert.match(caso.app.confirms.at(-1), texto)
    assert.ok(!cerrada(caso.app))
    caso.r.si = true
    await caso.app.run('cerrarCaja()')
    assert.ok(cerrada(caso.app))
    caso.app.cerrar()
  }
})

test('cierre: menos avisos no vuelve a preguntar', async () => {
  const { app, filas } = await conCierreAbierto([cobroAjeno(3), cobroAjeno(4, { cuenta: 'a' })])
  filas.delete(UUID(4))
  await app.run('cerrarCaja()')
  assert.ok(cerrada(app))
  assert.equal(app.confirms.length, 1)
  app.cerrar()
})

test('cierre: si falta la nota de la diferencia, al reintentar no se repite la pregunta ya aceptada', async () => {
  const { app, filas } = await conCierreAbierto()
  filas.set(UUID(3), cobroAjeno(3))
  app.el('#cnt').value = '10'
  await app.run('cerrarCaja()')
  assert.equal(app.confirms.length, 1)
  assert.match(app.avisos.at(-1), /Escribí una nota/)
  assert.ok(!cerrada(app))
  app.el('#cnote').value = 'sobra'
  await app.run('cerrarCaja()')
  assert.ok(cerrada(app))
  assert.equal(app.confirms.length, 1)
  app.cerrar()
})

test('cierre: lo visto en un diálogo anterior no vale para el siguiente', async () => {
  const { app, filas, r } = await conCierreAbierto([cobroAjeno(3)])
  app.run('closeModal()')
  filas.delete(UUID(3))
  await app.run('cerrarDlg()')
  filas.set(UUID(3), cobroAjeno(3))
  r.si = false
  await app.run('cerrarCaja()')
  assert.equal(app.confirms.length, 2)
  assert.ok(!cerrada(app))
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Con la app real: una subida colgada no traba la cola de registro
// ---------------------------------------------------------------------------
test('registro con una subida que no responde: falla limpio, no sincroniza en paralelo y al soltarse registra una sola vez', async () => {
  const servidor = servidorFalso({ cobros: [cobroAjeno(3)] })
  const app = await abrir({ servidor })
  await app.run('mp.refrescar()')
  // los plazos largos, 100 veces más cortos; las esperas de 100 ms de syncEspera, casi nada
  const normal = app.ctx.setTimeout
  app.ctx.setTimeout = (f, ms) => normal(f, ms >= 1000 ? ms / 100 : 0)
  let soltar, colgadas = 0
  const traba = new Promise((r) => { soltar = r })
  app.nube.colgar = (tabla, op) => (op === 'upsert' && /movements$/.test(tabla) ? (colgadas++, traba) : null)
  const cobro = JSON.stringify(cobroAjeno(3))
  const motor = () => app.run(`registrarCobro(${cobro}, {forzar:true})`).then((r) => ({ ...r }))
  const limite = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r({ resultado: 'COLGADO' }), 4000))])

  assert.deepEqual(await limite(motor()), { resultado: 'registrado', avisado: false, guardado: true, trabado: true })
  assert.equal(app.run('syncing'), true, 'sync() sigue tomada: no se toca')
  assert.deepEqual(await limite(motor()), { resultado: 'sin_conexion', trabado: true })
  assert.equal(colgadas, 1, 'no se abrió una segunda sincronización en paralelo')
  assert.ok(!acciones(app).includes('registrado'))

  app.nube.colgar = null
  soltar()
  await app.esperar('!syncing')
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(!acciones(app).includes('registrado'), 'terminar tarde no avisa por su cuenta')
  assert.deepEqual(await limite(motor()), { resultado: 'ya_registrado', avisado: true })
  assert.equal(app.run('S.movements.length'), 1)
  assert.deepEqual(stock(app), { uni: 4, x: 1 })
  const nube = (t) => [...app.nube.tablas.get('prueba_' + t).values()]
  assert.equal(nube('movements').length, 1)
  assert.equal(nube('products').find((f) => f.id === 'uni').data.stock, 4)
  app.cerrar()
})

// --- libreta de pagadores por transferencia (Configuración) -----------------------------------------
const FILAS_PAGADORES = [
  { clave: 'ext:x-1', nombre: 'Ana Perez', ultimo: { id: '3', fecha: '2026-12-01T12:00:00.000-04:00', monto: 6000 }, asignado: { cuit: '20111111112', condicion_iva: 6 } },
  { clave: 'ext:y-2', nombre: '<b>Beto</b> Gomez', ultimo: { id: '2', fecha: '2026-11-30T12:00:00.000-04:00', monto: 14000 }, asignado: null },
  { clave: null, nombre: 'Sin Id', ultimo: { id: '1', fecha: '2026-11-29T12:00:00.000-04:00', monto: 500 }, asignado: null },
]

test('pagadores: cada cuenta conectada tiene su botón y las que piden reconectar no', async () => {
  const app = await abrir({ servidor: servidorFalso({ estado: cuentas({ a: { ...LISTA_B, reconectar: true }, b: LISTA_B }) }) })
  const html = verConfig(app)
  assert.match(html, /mpPagadores\('b'\)/)
  assert.doesNotMatch(html, /mpPagadores\('a'\)/)
  assert.doesNotMatch(html, /mpPagadores\('c'\)/)
  manejadoresValidos(app, html)
  app.cerrar()
})

test('pagadores: la lista muestra clientes fijos, escapa el nombre y no deja asignar a quien no se identifica', async () => {
  const servidor = servidorFalso()
  servidor.respuestas.pagadores = () => ({ status: 200, cuerpo: { pagadores: FILAS_PAGADORES, incompleto: false } })
  const app = await abrir({ servidor })
  await app.run(`mpPagadores('b')`)
  assert.deepEqual(app.cobros.otras.find((x) => x.accion === 'pagadores'), { nombre: 'mp-ingresos', accion: 'pagadores', cuenta: 'b' })
  const d = app.html('#dlg')
  assert.match(d, /Ana Perez/)
  assert.match(d, /Cliente fijo/)
  assert.match(d, /20111111112/)
  assert.doesNotMatch(d, /<b>Beto<\/b>/, 'el nombre del servidor va escapado')
  assert.match(d, /&lt;b&gt;Beto/)
  assert.match(d, /Sin identificar/)
  assert.equal([...d.matchAll(/mpPagadorAsignar\(\d+\)/g)].length, 2, 'asignar o cambiar solo para los que tienen identificador')
  manejadoresValidos(app, d)
  app.cerrar()
})

test('pagadores: asignar valida el CUIT y la condición antes de llamar al servidor', async () => {
  const servidor = servidorFalso()
  servidor.respuestas.pagadores = () => ({ status: 200, cuerpo: { pagadores: FILAS_PAGADORES, incompleto: false } })
  const app = await abrir({ servidor })
  await app.run(`mpPagadores('b')`)
  app.run('mpPagadorAsignar(1)')
  const form = app.html('#dlg')
  assert.ok(form.includes('id="mpp-cuit"') && form.includes('id="mpp-iva"'))
  assert.match(form, /Monotributo/)
  manejadoresValidos(app, form)

  app.el('#mpp-cuit').value = '20111111111'; app.el('#mpp-iva').value = '6'
  await app.run('mpPagadorGuardar(1)')
  assert.match(app.el('#mppmsg').textContent, /CUIT/)
  app.el('#mpp-cuit').value = '20-11111111-2'; app.el('#mpp-iva').value = ''
  await app.run('mpPagadorGuardar(1)')
  assert.match(app.el('#mppmsg').textContent, /condición/i)
  assert.ok(!app.cobros.otras.some((x) => x.accion === 'asignar_pagador'), 'nada llegó al servidor')
  app.cerrar()
})

test('pagadores: asignar manda el pedido exacto, y un error del servidor se muestra sin cerrar', async () => {
  let falla = true
  const servidor = servidorFalso()
  servidor.respuestas.pagadores = () => ({ status: 200, cuerpo: { pagadores: FILAS_PAGADORES, incompleto: false } })
  servidor.respuestas.asignar_pagador = () => (falla
    ? { status: 503, cuerpo: { error: 'No se pudo usar la libreta de pagadores.' } }
    : { status: 200, cuerpo: { ok: true } })
  const app = await abrir({ servidor })
  await app.run(`mpPagadores('b')`)
  app.run('mpPagadorAsignar(1)')
  app.el('#mpp-cuit').value = '20-11111111-2'; app.el('#mpp-iva').value = '6'
  await app.run('mpPagadorGuardar(1)')
  assert.match(app.el('#mppmsg').textContent, /No se pudo usar la libreta/)
  assert.ok(app.el('#dlg').open, 'el diálogo sigue abierto')
  falla = false
  await app.run('mpPagadorGuardar(1)')
  const pedido = app.cobros.otras.filter((x) => x.accion === 'asignar_pagador').at(-1)
  assert.deepEqual([pedido.cuenta, pedido.clave, pedido.cuit, pedido.condicion_iva], ['b', 'ext:y-2', '20111111112', 6])
  assert.equal(typeof pedido.condicion_iva, 'number')
  app.cerrar()
})

test('pagadores: quitar pide confirmación y recién entonces llama al servidor', async () => {
  let si = false
  const servidor = servidorFalso()
  servidor.respuestas.pagadores = () => ({ status: 200, cuerpo: { pagadores: FILAS_PAGADORES, incompleto: false } })
  servidor.respuestas.quitar_pagador = () => ({ status: 200, cuerpo: { ok: true } })
  const app = await abrir({ servidor, confirmar: () => si })
  await app.run(`mpPagadores('b')`)
  await app.run('mpPagadorQuitar(0)')
  assert.match(app.confirms.at(-1), /Ana Perez/)
  assert.ok(!app.cobros.otras.some((x) => x.accion === 'quitar_pagador'))
  si = true
  await app.run('mpPagadorQuitar(0)')
  assert.equal(app.cobros.otras.find((x) => x.accion === 'quitar_pagador').clave, 'ext:x-1')
  app.cerrar()
})
