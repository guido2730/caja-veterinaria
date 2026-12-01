// Cobro por transferencia en el index.html real: se busca el ingreso en Mercado Pago, se elige y la venta queda
// verificada. Corre en el vm sin red (test/app-sandbox.mjs): nada llega a Supabase ni a Mercado Pago.
// Correr con: node --test test/transferencia-app.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { abrirApp, almacen, cobrosFalsos } from './app-sandbox.mjs'

const HTML = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const DISP = 'disp-mostrador'
const NADA = { conectada: false, reconectar: false, pos: null, terminalId: null }
const LISTA_B = { conectada: true, reconectar: false, pos: { nombre: 'Mostrador', qrImagen: 'https://img.test/qr-b.png' }, terminalId: null }
const cuentas = (extra = {}) => Object.fromEntries([...'abcdefghij'].map((k) => [k, extra[k] || NADA]))
const INGRESO = { id: '123', fecha: '2026-12-01T16:17:32.000-04:00', monto: 6000, tipo: 'account_fund', documento: { tipo: 'CUIT', fin: '076' }, usado: null }

// mp-config, mp-cobros y mp-ingresos de mentira.
function servidorFalso({ estado = cuentas({ b: LISTA_B }), ingresos = [INGRESO] } = {}) {
  const falso = cobrosFalsos([])
  const s = {
    falso, llamadas: [],
    buscar: () => ({ status: 200, cuerpo: { ingresos, otros: 0, incompleto: false } }),
    usar: () => ({ status: 200, cuerpo: { ok: true, fecha: INGRESO.fecha } }),
  }
  falso.funciones = (nombre, body) => {
    if (estado === null) return null
    if (nombre === 'mp-config' && body.accion === 'estado') return { status: 200, cuerpo: { cuentas: estado } }
    if (nombre === 'mp-ingresos') {
      s.llamadas.push(body)
      return body.accion === 'usar' ? s.usar(body) : s.buscar(body)
    }
    return null
  }
  falso.responder = (body) => (body.accion === 'listar'
    ? { status: 200, cuerpo: { cobros: [], propios: [], propios_desde: '2026-01-01T00:00:00.000Z', ahora: new Date().toISOString() } }
    : undefined)
  return s
}

const SEMILLA = `S.sessions.push({id:'s1', openedAt:new Date().toISOString(), opening:0});
  S.products.push({id:'uni', name:'Pipeta', presentation:'Unidad', barcode:'1', price:3000, stock:5},
                  {id:'x', name:'Collar', barcode:'2', price:500, stock:1});
  persist('sessions'); persist('products');`
const CARRITO = (metodo = 'transferencia', cuenta = 'b', qty = 2) => `cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:${qty}}];
  pay = [{method:'${metodo}', amount:0, account:'${cuenta}'}]; who = 'Luna'; adj = 0; view = 'vender'; render();`

async function abrir({ servidor = servidorFalso(), ...opciones } = {}) {
  const local = opciones.local || almacen()
  local.setItem('caja_mp_dispositivo', DISP)
  const app = await abrirApp({ cobros: servidor.falso, ...opciones, local })
  await app.run('typeof mpArranque === "undefined" ? null : mpArranque')
  await new Promise((r) => setTimeout(r, 15))
  app.run(SEMILLA)
  await app.run('sync(true)')
  app.servidor = servidor
  return app
}
const carrito = (app) => app.html('#cartBox')
const dialogo = (app) => app.el('#dlg').innerHTML
const movimientos = (app) => JSON.parse(app.run('JSON.stringify(S.movements)'))
const stock = (app, id) => app.run(`S.products.find(p => p.id === '${id}').stock`)

test('el botón de buscar aparece solo con transferencia, cuenta conectada, internet y la venta sin editar', async () => {
  const app = await abrir()
  app.run(CARRITO())
  assert.match(carrito(app), /Buscar la transferencia de[^<]*6\.000/)
  for (const otro of ['efectivo', 'qr', 'tarjeta']) {
    app.run(CARRITO(otro))
    assert.doesNotMatch(carrito(app), /Buscar la transferencia/, otro)
  }
  app.run(CARRITO('transferencia', 'c'))   // cuenta sin conectar
  assert.doesNotMatch(carrito(app), /Buscar la transferencia/)
  app.run(CARRITO())
  app.navegador.onLine = false
  app.run('drawCart()')
  assert.doesNotMatch(carrito(app), /Buscar la transferencia/)
  app.navegador.onLine = true
  app.run(`editing = {saleId:'x', ts:new Date().toISOString()}; drawCart()`)
  assert.doesNotMatch(carrito(app), /Buscar la transferencia/)
  app.cerrar()
})

test('sin las funciones o sin cuentas la pantalla es la de hoy', async () => {
  for (const servidor of [servidorFalso({ estado: null }), servidorFalso({ estado: cuentas() })]) {
    const app = await abrir({ servidor })
    app.run(CARRITO())
    assert.doesNotMatch(carrito(app), /Buscar la transferencia/)
    assert.match(carrito(app), /onclick="cobrar\(\)"/)
    app.cerrar()
  }
})

test('con un pago dividido se busca el importe de la parte por transferencia', async () => {
  const app = await abrir()
  app.run(`cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:2}];
    pay = [{method:'efectivo', amount:0}, {method:'transferencia', amount:2000, account:'b'}]; adj = 0; who = ''; view = 'vender'; render();`)
  assert.match(carrito(app), /Buscar la transferencia de[^<]*2\.000/)
  assert.doesNotMatch(carrito(app), /Buscar la transferencia de[^<]*4\.000/)
  app.run(`pay = [{method:'transferencia', amount:0, account:'b'}, {method:'efectivo', amount:2000}]; drawCart()`)
  assert.match(carrito(app), /Buscar la transferencia de[^<]*4\.000/)
  app.cerrar()
})

test('buscar pide a mp-ingresos el importe y la cuenta, y muestra hora, origen y documento sin datos de más', async () => {
  const app = await abrir()
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  assert.deepEqual(app.servidor.llamadas, [{ accion: 'buscar', cuenta: 'b', monto: 6000, dias: 1 }])
  const d = dialogo(app)
  assert.match(d, /Transferencia de[^<]*6\.000/)
  assert.match(d, /Desde un banco/)
  assert.match(d, /CUIT terminado en 076/)
  assert.match(d, /Es esta: cobrar y verificar/)
  app.cerrar()
})

test('"Es esta" reserva el ingreso y registra la venta verificada, con el stock descontado una vez', async () => {
  const app = await abrir()
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  await app.run(`mpTransfElegir('123')`)
  const usar = app.servidor.llamadas.filter((l) => l.accion === 'usar')
  assert.equal(usar.length, 1)
  assert.deepEqual({ ...usar[0], venta_id: 'x' }, { accion: 'usar', cuenta: 'b', ingreso_id: '123', monto: 6000, venta_id: 'x', dispositivo: DISP })
  const ms = movimientos(app).filter((m) => !m.voided)
  assert.equal(ms.length, 1)
  const [m] = ms
  assert.deepEqual([m.method, m.account, m.amount, m.verified, m.mpIngreso, m.saleId], ['transferencia', 'b', 6000, true, '123', usar[0].venta_id])
  assert.ok(m.verifiedAt)
  assert.equal(stock(app, 'uni'), 3)
  assert.equal(app.run('cart.length'), 0)
  assert.equal(app.local.getItem('caja_mp_ingreso'), null, 'la reserva en curso se borra al guardar la venta')
  assert.equal(app.run('mpTransf'), null)
  app.cerrar()
})

test('en un pago dividido solo la parte por transferencia queda verificada', async () => {
  const servidor = servidorFalso({ ingresos: [{ ...INGRESO, monto: 2000 }] })
  const app = await abrir({ servidor })
  app.run(`cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:2}];
    pay = [{method:'efectivo', amount:0}, {method:'transferencia', amount:2000, account:'b'}]; adj = 0; who = ''; view = 'vender'; render();`)
  await app.run('mpTransfBuscar(1)')
  assert.equal(servidor.llamadas[0].monto, 2000)
  await app.run(`mpTransfElegir('123')`)
  const ms = movimientos(app).filter((m) => !m.voided)
  assert.deepEqual(ms.map((m) => [m.method, m.amount, !!m.verified, m.mpIngreso || null]),
    [['efectivo', 4000, false, null], ['transferencia', 2000, true, '123']])
  app.cerrar()
})

test('un ingreso ya usado en otra venta no se puede elegir', async () => {
  const usado = { ...INGRESO, usado: { venta_id: 'otra-venta', dispositivo: 'disp-otro' } }
  const app = await abrir({ servidor: servidorFalso({ ingresos: [usado] }) })
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  assert.match(dialogo(app), /Ya se usó en otra venta/)
  assert.doesNotMatch(dialogo(app), /Es esta: cobrar y verificar/)
  app.cerrar()
})

test('si otro dispositivo se lo quedó antes (409), no se registra nada y se explica', async () => {
  const servidor = servidorFalso()
  servidor.usar = () => ({ status: 409, cuerpo: { error: 'Ese ingreso ya se usó en otra venta.', codigo: 'usado' } })
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  await app.run(`mpTransfElegir('123')`)
  assert.equal(movimientos(app).length, 0)
  assert.equal(stock(app, 'uni'), 5)
  assert.match(dialogo(app), /ya se usó en otra venta/)
  assert.equal(app.local.getItem('caja_mp_ingreso'), null)
  assert.equal(app.run('cart.length'), 1, 'la venta sigue cargada')
  app.cerrar()
})

test('sin respuesta del servidor al reservar: no se registra y la venta sigue cargada', async () => {
  const servidor = servidorFalso()
  servidor.usar = () => 'red'
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  await app.run(`mpTransfElegir('123')`)
  assert.equal(movimientos(app).length, 0)
  assert.equal(app.run('cart.length'), 1)
  assert.match(dialogo(app), /conexión/)
  app.cerrar()
})

test('si la venta no se guarda (stock insuficiente rechazado), la reserva se retoma con la misma venta', async () => {
  let aceptar = false
  const app = await abrir({ confirmar: (t) => (/Stock insuficiente/.test(t) ? aceptar : true) })
  app.run(`S.products.find(p => p.id === 'uni').stock = 1; ${CARRITO()}`)
  await app.run('mpTransfBuscar(0)')
  await app.run(`mpTransfElegir('123')`)
  assert.equal(movimientos(app).length, 0)
  const guardada = JSON.parse(app.local.getItem('caja_mp_ingreso'))
  assert.deepEqual([guardada.ingresoId, guardada.cuenta], ['123', 'b'])
  // la búsqueda siguiente lo muestra como usado por esta misma venta: se puede volver a elegir
  app.servidor.buscar = () => ({ status: 200, cuerpo: { ingresos: [{ ...INGRESO, usado: { venta_id: guardada.saleId, dispositivo: DISP } }], otros: 0, incompleto: false } })
  aceptar = true
  await app.run('mpTransfBuscar(0)')
  assert.match(dialogo(app), /Es esta: cobrar y verificar/)
  await app.run(`mpTransfElegir('123')`)
  const usar = app.servidor.llamadas.filter((l) => l.accion === 'usar')
  assert.equal(usar.length, 2)
  assert.equal(usar[1].venta_id, guardada.saleId, 'se repite con la misma venta')
  const ms = movimientos(app).filter((m) => !m.voided)
  assert.deepEqual([ms.length, ms[0].saleId, ms[0].mpIngreso, ms[0].verified], [1, guardada.saleId, '123', true])
  assert.equal(app.local.getItem('caja_mp_ingreso'), null)
  app.cerrar()
})

test('si la venta cambia mientras se busca, no se reserva nada', async () => {
  const app = await abrir()
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  app.run(`cart[0].qty = 3; drawCart()`)
  await app.run(`mpTransfElegir('123')`)
  assert.equal(app.servidor.llamadas.filter((l) => l.accion === 'usar').length, 0)
  assert.ok(app.avisos.some((a) => /La venta cambió/.test(a)))
  assert.equal(movimientos(app).length, 0)
  app.cerrar()
})

test('la búsqueda muestra los errores del servidor y se puede repetir', async () => {
  const servidor = servidorFalso()
  servidor.buscar = () => ({ status: 409, cuerpo: { error: 'El permiso de Mercado Pago venció o se quitó. Volvé a conectar la cuenta.', codigo: 'reconectar' } })
  const app = await abrir({ servidor })
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  assert.match(dialogo(app), /Volvé a conectar la cuenta/)
  assert.match(dialogo(app), /Buscar de nuevo/)
  servidor.buscar = () => ({ status: 200, cuerpo: { ingresos: [], otros: 2, incompleto: true } })
  await app.run(`mpTransfConsultar(mpTransf.n)`)
  assert.match(dialogo(app), /Todavía no aparece una transferencia de[^<]*6\.000/)
  assert.match(dialogo(app), /2 ingresos del mismo importe que no son transferencias/)
  assert.match(dialogo(app), /puede faltar alguno/)
  app.cerrar()
})

test('una venta con transferencia verificada no se edita ni se destilda, y al anular avisa que no devuelve la plata', async () => {
  const app = await abrir()
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  await app.run(`mpTransfElegir('123')`)
  const id = movimientos(app)[0].id
  app.run(`toggleVerified('${id}')`)
  assert.equal(movimientos(app)[0].verified, true)
  app.run(`editarVenta('${id}')`)
  assert.equal(app.run('editing'), null)
  app.run(`anular('${id}')`)
  assert.ok(app.confirms.some((t) => /Anular no devuelve la plata/.test(t)))
  app.cerrar()
})

test('la búsqueda con una ventana ajena abierta no pisa esa ventana', async () => {
  const app = await abrir()
  app.run(CARRITO())
  await app.run('mpTransfBuscar(0)')
  app.run(`modal('<h2>Otra ventana</h2>')`)
  app.servidor.buscar = () => ({ status: 200, cuerpo: { ingresos: [], otros: 0, incompleto: false } })
  await app.run(`mpTransfConsultar(mpTransf.n)`)
  assert.match(dialogo(app), /Otra ventana/)
  app.cerrar()
})
