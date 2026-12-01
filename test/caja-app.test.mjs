// La app (index.html) con el cobro con Mercado Pago: tablas de prueba, la
// venta manual igual que antes y el registro de un cobro de punta a punta,
// incluido cerrar la app a mitad de camino.
// Correr con: node --test test/caja-app.test.mjs
// La app corre en un vm sin red (ver test/app-sandbox.mjs): nada llega a
// Supabase ni a Mercado Pago.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

import { abrirApp, almacen, cobrosFalsos, locksCompartidos, nubeFalsa, scriptDeApp } from './app-sandbox.mjs'

const leer = (f) => readFileSync(new URL('../' + f, import.meta.url), 'utf8')
const HTML = leer('index.html')
const ID = '0f8b3c2e-5d4a-4b6c-9e1f-2a3b4c5d6e7f'
const TABLAS = ['products', 'services', 'movements', 'sessions', 'stocklog', 'settings', 'photos']

// ---------------------------------------------------------------------------
// Todo acceso a la base pasa por tabla()
// ---------------------------------------------------------------------------
test('index.html: cada .from( de Supabase pasa por tabla() y no hay otra vía a la base', () => {
  const js = scriptDeApp(HTML)
  // .from( de Supabase: todo lo que no sea Array.from / Uint8Array.from
  const froms = [...js.matchAll(/([\w$\])]+)\s*\.\s*from\s*\(/g)]
  assert.ok(froms.length >= 8)
  for (const m of froms) {
    if (['Array', 'Uint8Array'].includes(m[1])) continue
    const resto = js.slice(m.index + m[0].length)
    assert.match(resto, /^tabla\(/, 'acceso sin tabla(): ' + js.slice(m.index, m.index + 60))
  }
  assert.doesNotMatch(js, /\[\s*['"`]from['"`]\s*\]/)
  // del cliente de Supabase solo se usan from (con tabla), auth y functions (en mpCobros)
  const usos = new Set([...js.matchAll(/\bsb\s*\.\s*(\w+)/g)].map((m) => m[1]))
  assert.deepEqual([...usos].sort(), ['auth', 'from', 'functions'])
  assert.equal([...js.matchAll(/\.functions\s*\.\s*invoke\s*\(/g)].length, 1)
  // la única llamada es la de mpFuncion; mp-cobros, mp-config y mp-conectar salen por ahí
  assert.match(js, /const mpFuncion = [^\n]*sb\.functions\.invoke\(/)
  assert.match(js, /const mpCobros = [^\n]*mpFuncion\('mp-cobros'/)
  assert.equal([...js.matchAll(/createClient\(/g)].length, 1)
  for (const prohibido of [/\.rpc\s*\(/, /\bsb\s*\.\s*storage\b/, /\.channel\s*\(/, /realtime/i, /XMLHttpRequest/, /WebSocket/,
    /EventSource/, /sendBeacon/, /\/rest\/v1/, /\/functions\/v1/]) {
    assert.doesNotMatch(js, prohibido)
  }
  // fetch directo solo a las cotizaciones del dólar
  for (const m of js.matchAll(/\bfetch\s*\(/g)) {
    assert.match(js.slice(m.index), /^fetch\s*\(\s*'https:\/\/(dolarapi\.com|api\.argentinadatos\.com)\//)
  }
  assert.equal([...js.matchAll(/supabase\.co/g)].length, 1, 'la dirección del proyecto aparece una sola vez (SB_URL)')
  assert.match(js, /const tabla = k => CobroMP\.nombreTabla\(k, location\.hostname\);/)
})

test('index.html y sw.js: cobro-mp.js se carga antes del script de la app y queda en caché', () => {
  const vendor = HTML.indexOf('<script src="vendor/supabase-js-2.58.0.js"></script>')
  const regla = HTML.indexOf('<script src="cobro-mp.js"></script>')
  const app = HTML.lastIndexOf('<script>')
  assert.ok(vendor > 0 && regla > vendor && app > regla)
  const sw = leer('sw.js')
  assert.match(sw, /'\.\/cobro-mp\.js'/)
  assert.match(sw, /'\.\/cobro-flujo\.js'/)
  const flujo = HTML.indexOf('<script src="cobro-flujo.js"></script>')
  assert.ok(flujo > regla && app > flujo)
  assert.match(sw, /const CACHE = 'caja-v39';/)
})

// sw.js sin red: `guardado` es lo que hay en la caché.
async function pedirSinRed(request, guardado = {}) {
  const manejadores = {}, respuestas = []
  const INDEX = { es: 'index.html' }
  const todo = { './index.html': INDEX, ...guardado }
  vm.runInNewContext(leer('sw.js'), {
    self: { addEventListener: (t, f) => { manejadores[t] = f }, location: { origin: 'http://caja.test' } },
    caches: { match: async (k) => todo[typeof k === 'string' ? k : k.url] },
    fetch: async () => { throw new TypeError('Failed to fetch') },
    URL, Response,
  })
  manejadores.fetch({ request: { method: 'GET', ...request }, respondWith: (p) => respuestas.push(p) })
  return { r: await respuestas[0], INDEX }
}

test('sw.js sin red: index.html reemplaza solo a una navegación, nunca a un script u otro archivo', async () => {
  const pagina = await pedirSinRed({ url: 'http://caja.test/caja/?mp=ok', mode: 'navigate' })
  assert.equal(pagina.r, pagina.INDEX)
  for (const mode of ['no-cors', 'cors', 'same-origin']) {
    const script = await pedirSinRed({ url: 'http://caja.test/caja/cobro-mp.js', mode })
    assert.notEqual(script.r, script.INDEX, mode)
    assert.equal(script.r.type, 'error', 'falla como falla la red')
  }
  const copia = { es: 'cobro-mp.js' }
  const url = 'http://caja.test/caja/cobro-mp.js'
  assert.equal((await pedirSinRed({ url, mode: 'no-cors' }, { [url]: copia })).r, copia)
})

test('sin cobro-mp.js se ve "recargá la app"; con él, no', async () => {
  const rota = await abrirApp({ sinReglas: true })
  assert.match(rota.html('#mpbar'), /recargá la app/i)
  assert.match(rota.html('#mpbar'), /location\.reload\(\)/)
  rota.cerrar()
  const bien = await abrirApp()
  assert.doesNotMatch(bien.html('#mpbar'), /recargá la app/i)
  bien.cerrar()
})

test('supabase/config.toml: project_id es el proyecto de la app y va antes de la primera sección', () => {
  const toml = leer('supabase/config.toml')
  const ref = /const SB_URL = 'https:\/\/([a-z]+)\.supabase\.co'/.exec(HTML)[1]
  const raiz = toml.slice(0, toml.search(/^\[/m))
  assert.match(raiz, new RegExp(`^project_id = "${ref}"\\r?$`, 'm'))
})

// ---------------------------------------------------------------------------
// Tablas de prueba en la app
// ---------------------------------------------------------------------------
async function venderAlgo(app) {
  app.run(`S.sessions.push({id:'s1', openedAt:new Date().toISOString(), opening:0}); persist('sessions');
    S.products.push({id:'p1', name:'Pipeta', barcode:'1', price:1000, stock:10, foto:1}); persist('products');
    cart = [{productId:'p1', name:'Pipeta', price:1000, qty:1}]; pay = [{method:'efectivo', amount:0}]; cobrar();`)
  app.run('fotoMeta.p1 = {ts:1, up:false}; fotos.p1 = "data:image/jpeg;base64,AA"')
  await app.run('sync(true)')
}

test('en localhost, la red local o un archivo, solo se tocan las tablas prueba_*', async () => {
  for (const host of ['localhost', '127.0.0.1', '192.168.0.15', '']) {
    const app = await abrirApp({ host })
    await venderAlgo(app)
    await app.esperar('!fsyncing')
    const tocadas = new Set(app.nube.tocadas)
    assert.ok(tocadas.size >= 7, [...tocadas].join())
    assert.ok([...tocadas].every((t) => t.startsWith('prueba_')), [...tocadas].join())
    assert.ok(tocadas.has('prueba_photos'))
    assert.equal(app.nube.tablas.get('prueba_movements').size, 1)
    app.cerrar()
  }
})

test('en GitHub Pages se usan las tablas de siempre', async () => {
  const app = await abrirApp({ host: 'guido2730.github.io' })
  await venderAlgo(app)
  await app.esperar('!fsyncing')
  const tocadas = new Set(app.nube.tocadas)
  assert.deepEqual([...tocadas].sort(), [...TABLAS].sort())
  app.cerrar()
})

test('si faltan las tablas de prueba, nunca se pasa a las reales y no se registran cobros', async () => {
  const nube = nubeFalsa({ faltan: TABLAS.map((t) => 'prueba_' + t) })
  const app = await abrirApp({ nube })
  await venderAlgo(app)
  assert.ok(app.nube.tocadas.length > 0)
  assert.ok(app.nube.tocadas.every((t) => t.startsWith('prueba_')))
  assert.equal(await app.run('sync(true)'), false)
  app.cerrar()
})

test('si cobro-mp.js no cargó, la caja abre y vende, pero no toca ninguna tabla', async () => {
  const app = await abrirApp({ sinReglas: true })
  await venderAlgo(app)
  assert.equal(app.run('S.movements.length'), 1)
  assert.equal(app.run('syncState'), 'err')
  assert.deepEqual(app.nube.tocadas, [])
  app.ctx.__cobro = { id: ID }
  assert.equal((await app.run('registrarCobro(__cobro)')).resultado, 'error')
  app.cerrar()
})

test('sin las funciones instaladas solo se pregunta el estado: ningún pedido de cobros', async () => {
  const app = await abrirApp()
  await venderAlgo(app)
  await app.run('mp.tick()')
  assert.deepEqual(app.cobros.llamadas, [])
  assert.ok(app.cobros.otras.every((x) => x.nombre === 'mp-config' && x.accion === 'estado'), JSON.stringify(app.cobros.otras))
  app.cerrar()
})

// ---------------------------------------------------------------------------
// La venta manual no cambia
// ---------------------------------------------------------------------------
const PRESENTACIONES = `S.sessions.push({id:'s1', openedAt:new Date().toISOString(), opening:0});
  S.products.push({id:'caja', name:'Pipeta', presentation:'Caja', barcode:'1', price:9000, stock:2, contains:{to:'uni', qty:3}},
                  {id:'uni', name:'Pipeta', presentation:'Unidad', barcode:'1', price:3000, stock:1},
                  {id:'x', name:'Collar', barcode:'2', price:500, stock:1});`
const stock = (app) => JSON.parse(app.run('JSON.stringify(Object.fromEntries(S.products.map(p => [p.id, p.stock])))'))

test('venta manual: abre la presentación que falta, anota la apertura y descuenta', async () => {
  const app = await abrirApp()
  app.run(PRESENTACIONES + `cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:2}]; pay = [{method:'efectivo', amount:0}]; cobrar();`)
  assert.deepEqual(stock(app), { caja: 1, uni: 2, x: 1 })
  const log = JSON.parse(app.run('JSON.stringify(S.stocklog.map(e => [e.productId, e.qty, e.reason]))'))
  assert.deepEqual(log, [['caja', -1, 'Apertura'], ['uni', 3, 'Apertura']])
  assert.deepEqual(app.toasts, ['Se abrió 1 Caja → +3 Unidad'])
  const ms = JSON.parse(app.run('JSON.stringify(S.movements)'))
  assert.equal(ms.length, 1)
  assert.equal(ms[0].amount, 6000)
  assert.deepEqual(app.confirms, [])
  app.cerrar()
})

test('venta manual: sin stock pregunta; si se cancela no cambia nada, si se acepta queda en 0', async () => {
  const no = await abrirApp({ confirmar: () => false })
  no.run(PRESENTACIONES + `cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:9}, {productId:'x', name:'Collar', price:500, qty:3}]; pay = [{method:'efectivo', amount:0}]; cobrar();`)
  assert.deepEqual(no.confirms, ['Stock insuficiente en: Pipeta · Unidad, Collar. ¿Cobrar igual? (el stock quedará en 0)'])
  assert.deepEqual(stock(no), { caja: 2, uni: 1, x: 1 })
  assert.equal(no.run('S.movements.length + S.stocklog.length'), 0)
  assert.equal(no.run('cart.length'), 2)
  no.cerrar()

  const si = await abrirApp({ confirmar: () => true })
  si.run(PRESENTACIONES + `cart = [{productId:'uni', name:'Pipeta · Unidad', price:3000, qty:9}, {productId:'x', name:'Collar', price:500, qty:3}]; pay = [{method:'efectivo', amount:0}]; cobrar();`)
  assert.deepEqual(stock(si), { caja: 0, uni: 0, x: 0 })
  assert.equal(si.run('S.movements.length'), 1)
  assert.equal(si.run('S.stocklog.length'), 2)
  si.cerrar()
})

test('venta manual: al editar devuelve primero el stock y, si se cancela el aviso, deja todo como estaba', async () => {
  const app = await abrirApp({ confirmar: () => false })
  app.run(PRESENTACIONES + `cart = [{productId:'x', name:'Collar', price:500, qty:1}]; pay = [{method:'efectivo', amount:0}]; cobrar();`)
  assert.equal(stock(app).x, 0)
  app.run(`editarVenta(S.movements[0].id); cart[0].qty = 5; cobrar();`)
  assert.equal(stock(app).x, 0)
  assert.equal(app.run('S.movements.filter(m => !m.voided).length'), 1)
  assert.equal(app.run('editing && editing.saleId === S.movements[0].saleId'), true)
  app.run(`cart[0].qty = 1; cobrar();`)
  assert.equal(stock(app).x, 0)
  const ms = JSON.parse(app.run('JSON.stringify(S.movements.map(m => [!!m.voided, !!m.voidedByEdit, !!m.edited]))'))
  assert.deepEqual(ms, [[true, true, false], [false, false, true]])
  app.cerrar()
})

// ---------------------------------------------------------------------------
// Registrar un cobro en la app
// ---------------------------------------------------------------------------
function cobroDe(dispositivo, resto = {}) {
  return {
    id: ID, cuenta: 'b', via: 'qr', monto: 2000, estado: 'acreditado', qr_data: null,
    venta: {
      items: [{ productId: 'uni', name: 'Pipeta · Unidad', precio: 1000, cantidad: 2 }],
      ajuste: 0, cliente: 'Luna', pagos: [{ metodo: 'qr', monto: 2000, auto: true, cuenta: 'b' }],
    },
    sesion_id: 's1', dispositivo, registra: null, registrado_en: null, sin_verificar: false, tardio: false,
    acreditado_en: '2026-11-28T12:05:00.000Z', expira_en: '2026-11-28T12:10:00.000Z', ...resto,
  }
}

// Una caja abierta con stock subido a la nube y un cobro acreditado de este dispositivo.
async function preparar(opciones = {}) {
  const local = almacen()
  local.setItem('caja_mp_dispositivo', 'disp-mostrador')
  const cobros = cobrosFalsos([cobroDe('disp-mostrador')])
  const app = await abrirApp({ local, cobros, ...opciones })
  app.run(PRESENTACIONES + `persist('sessions'); persist('products');`)
  assert.equal(await app.run('sync(true)'), true)
  return app
}
const registrar = (app, opciones) => {
  app.ctx.__cobro = cobroDe('disp-mostrador')
  app.ctx.__op = opciones
  return app.run('registrarCobro(__cobro, __op)')
}
const stockNube = (nube) => Object.fromEntries([...nube.tablas.get('prueba_products').values()].map((f) => [f.id, f.data.stock]))
const ventasNube = (nube) => [...nube.tablas.get('prueba_movements').values()].filter((f) => f.id.startsWith('mp-'))

test('registrarCobro: descuenta, agrega la venta, la sube y avisa; guarda todo en una transacción', async () => {
  const app = await preparar()
  const r = await registrar(app)
  assert.deepEqual({ ...r }, { resultado: 'registrado', avisado: true, guardado: true })
  // 2 unidades: había 1, se abrió una caja (+3) → 2
  assert.deepEqual(stock(app), { caja: 1, uni: 2, x: 1 })
  assert.deepEqual(stockNube(app.nube), { caja: 1, uni: 2, x: 1 })
  const ms = JSON.parse(app.run('JSON.stringify(S.movements)'))
  assert.equal(ms.length, 1)
  assert.equal(ms[0].id, 'mp-' + ID + '-0')
  assert.equal(ms[0].verified, true)
  assert.equal(ms[0].mpCobro, ID)
  assert.equal(ms[0].sessionId, 's1')
  assert.equal(ventasNube(app.nube).length, 1)
  assert.deepEqual(app.cobros.llamadas.map((b) => b.accion), ['tomar', 'registrado'])
  assert.deepEqual(app.cobros.llamadas[0], { accion: 'tomar', id: ID, dispositivo: 'disp-mostrador', forzar: false })
  assert.ok(app.cobros.filas.get(ID).registrado_en)
  // productos, stocklog, movimientos y la marca del cobro en una sola transacción de IndexedDB
  const junta = app.disco.transacciones.find((t) => t.includes('data:movements') && t.includes('data:products'))
  assert.deepEqual(junta.sort(), ['data:movements', 'data:products', 'data:stocklog', 'mp:' + ID])
  assert.ok(Number.isFinite(app.disco.datos.get('mp:' + ID).ts))
  assert.equal(app.disco.datos.get('data:movements').length, 1)
  assert.equal(app.disco.datos.get('data:stocklog').length, 2)
  // sin preguntar por stock
  assert.deepEqual(app.confirms, [])
  // otra vez: solo avisa
  assert.deepEqual({ ...(await registrar(app)) }, { resultado: 'ya_registrado', avisado: true })
  assert.deepEqual(stock(app), { caja: 1, uni: 2, x: 1 })
  app.cerrar()
})

test('registrarCobro: sin stock no pregunta y deja el stock en 0', async () => {
  const app = await preparar()
  app.run(`S.products.forEach(p => { p.stock = 0; }); persist('products');`)
  assert.equal((await registrar(app)).resultado, 'registrado')
  assert.deepEqual(stock(app), { caja: 0, uni: 0, x: 0 })
  assert.deepEqual(app.confirms, [])
  app.cerrar()
})

test('registrarCobro: si el registro local falla a mitad de camino, se deshace y se puede reintentar', async () => {
  const app = await preparar()
  // falla al mostrar el aviso de la apertura: ya abrió la caja y anotó el stocklog
  const body = app.ctx.document.body
  body.appendChild = () => { throw new Error('sin pantalla') }
  const r = await registrar(app)
  assert.equal(r.resultado, 'error')
  assert.deepEqual(stock(app), { caja: 2, uni: 1, x: 1 })
  assert.equal(app.run('S.stocklog.length + S.movements.length'), 0)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(app.disco.datos.get('data:movements').length, 0)
  assert.equal(app.disco.datos.get('data:stocklog').length, 0)
  assert.deepEqual(app.disco.datos.get('data:products').map((p) => p.stock), [2, 1, 1])
  delete body.appendChild
  assert.equal((await registrar(app)).resultado, 'registrado')
  assert.deepEqual(stock(app), { caja: 1, uni: 2, x: 1 })
  assert.equal(app.run('S.movements.length'), 1)
  app.cerrar()
})

test('registrarCobro: dos llamadas a la vez registran una sola vez', async () => {
  const app = await preparar()
  const [a, b] = await Promise.all([registrar(app), registrar(app)])
  assert.equal(a.resultado, 'registrado')
  assert.equal(b.resultado, 'registrado')
  assert.equal(app.run('S.movements.length'), 1)
  assert.deepEqual(stock(app), { caja: 1, uni: 2, x: 1 })
  assert.equal(app.cobros.llamadas.filter((x) => x.accion === 'tomar').length, 1)
  app.cerrar()
})

test('registrarCobro: con una sincronización ya en curso, espera a que termine', async () => {
  const app = await preparar()
  app.run('sync(true)')
  assert.equal(app.run('syncing'), true)
  assert.equal((await registrar(app)).resultado, 'registrado')
  assert.equal(ventasNube(app.nube).length, 1)
  app.cerrar()
})

test('registrarCobro: sin caja abierta queda pendiente y no toma el cobro', async () => {
  const app = await preparar()
  app.run(`S.sessions[0].closedAt = new Date().toISOString(); persist('sessions');`)
  assert.deepEqual({ ...(await registrar(app)) }, { resultado: 'sin_caja' })
  assert.deepEqual(app.cobros.llamadas, [])
  assert.equal(app.run('S.movements.length'), 0)
  app.cerrar()
})

test('registrarCobro: sin internet no se registra', async () => {
  const app = await preparar()
  app.navegador.onLine = false
  assert.deepEqual({ ...(await registrar(app)) }, { resultado: 'sin_conexion' })
  app.navegador.onLine = true
  app.nube.online = false
  assert.deepEqual({ ...(await registrar(app)) }, { resultado: 'sin_conexion' })
  assert.deepEqual(app.cobros.llamadas, [])
  app.cerrar()
})

test('registrarCobro: si las funciones no están instaladas, no cambia nada', async () => {
  const app = await preparar()
  app.cobros.filas.clear()
  const r = await registrar(app)
  assert.equal(r.resultado, 'error')
  assert.equal(r.status, 404)
  assert.equal(app.run('S.movements.length'), 0)
  assert.deepEqual(stock(app), { caja: 2, uni: 1, x: 1 })
  app.cerrar()
})

// Cerrar la app: se descartan sus timers y lo que no llegó al disco.
async function reabrir(app, opciones = {}) {
  app.cerrar()
  app.disco.pendientes.length = 0
  app.disco.retener = false
  return abrirApp({ disco: app.disco, local: app.local, nube: app.nube, cobros: app.cobros, ...opciones })
}

test('se cierra la app antes de guardar en el dispositivo: al reabrir registra una sola vez', async () => {
  const app = await preparar()
  app.disco.retener = true
  const pendiente = registrar(app)
  await app.esperar('S.movements.length === 1')
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(app.cobros.filas.get(ID).registra, 'disp-mostrador')
  assert.equal(ventasNube(app.nube).length, 0)
  assert.ok(pendiente)
  const otra = await reabrir(app)
  assert.equal(otra.run('S.movements.length'), 0)
  assert.deepEqual(stock(otra), { caja: 2, uni: 1, x: 1 })
  app.ctx.__cobro = null
  otra.ctx.__cobro = cobroDe('disp-mostrador')
  assert.equal((await otra.run('registrarCobro(__cobro)')).resultado, 'registrado')
  assert.deepEqual(stock(otra), { caja: 1, uni: 2, x: 1 })
  assert.deepEqual(stockNube(otra.nube), { caja: 1, uni: 2, x: 1 })
  assert.equal(ventasNube(otra.nube).length, 1)
  otra.cerrar()
})

test('se cierra la app después de guardar y antes de subir: al reabrir no se repite', async () => {
  const app = await preparar()
  app.cobros.colgar = (b) => { if (b.accion === 'tomar') app.nube.online = false; return false }
  const r = await registrar(app)
  assert.deepEqual({ ...r }, { resultado: 'registrado', avisado: false, guardado: true })
  assert.equal(ventasNube(app.nube).length, 0)
  app.cobros.colgar = null
  app.nube.online = true
  const otra = await reabrir(app)
  // al abrir subió la venta y el stock descontado
  assert.equal(ventasNube(otra.nube).length, 1)
  assert.deepEqual(stockNube(otra.nube), { caja: 1, uni: 2, x: 1 })
  otra.ctx.__cobro = cobroDe('disp-mostrador')
  assert.deepEqual({ ...(await otra.run('registrarCobro(__cobro)')) }, { resultado: 'ya_registrado', avisado: true })
  assert.deepEqual(stock(otra), { caja: 1, uni: 2, x: 1 })
  assert.equal(otra.run('S.movements.length'), 1)
  otra.cerrar()
})

test('se cierra la app después de subir y antes de avisar: al reabrir solo avisa', async () => {
  const app = await preparar()
  app.cobros.colgar = (b) => b.accion === 'registrado'
  registrar(app)
  await app.esperar('S.movements.length === 1')
  const fin = Date.now() + 2000
  while (!app.cobros.llamadas.some((b) => b.accion === 'registrado') && Date.now() < fin) await new Promise((r) => setTimeout(r, 5))
  assert.equal(ventasNube(app.nube).length, 1)
  app.cobros.colgar = null
  const otra = await reabrir(app)
  otra.ctx.__cobro = cobroDe('disp-mostrador')
  assert.deepEqual({ ...(await otra.run('registrarCobro(__cobro)')) }, { resultado: 'ya_registrado', avisado: true })
  assert.deepEqual(stockNube(otra.nube), { caja: 1, uni: 2, x: 1 })
  assert.equal(ventasNube(otra.nube).length, 1)
  otra.cerrar()
})

test('dos dispositivos con el mismo cobro: lo registra uno solo', async () => {
  const a = await preparar()
  const localB = almacen()
  localB.setItem('caja_mp_dispositivo', 'disp-otro')
  const b = await abrirApp({ local: localB, nube: a.nube, cobros: a.cobros })
  a.ctx.__cobro = cobroDe('disp-mostrador')
  b.ctx.__cobro = cobroDe('disp-mostrador')
  const [ra, rb] = await Promise.all([a.run('registrarCobro(__cobro)'), b.run('registrarCobro(__cobro, {forzar:true})')])
  assert.deepEqual([ra.resultado, rb.resultado].sort(), ['registrado', 'sin_permiso'].sort())
  await a.run('sync(true)')
  await b.run('sync(true)')
  assert.deepEqual(stockNube(a.nube), { caja: 1, uni: 2, x: 1 })
  assert.equal(ventasNube(a.nube).length, 1)
  a.cerrar()
  b.cerrar()
})

// ---------------------------------------------------------------------------
// Dos pestañas del mismo dispositivo
// ---------------------------------------------------------------------------
// A registra y no llega a subir; B (abierta antes, sin la venta en memoria)
// sincroniza: su bajada reescribe lo guardado con su memoria.
async function dosPestanas(opciones = {}) {
  const locks = locksCompartidos()
  const a = await preparar({ locks, ...opciones })
  const b = await abrirApp({ disco: a.disco, local: a.local, nube: a.nube, cobros: a.cobros, locks, ...opciones })
  a.cobros.colgar = (body) => { if (body.accion === 'tomar') a.nube.online = false; return false }
  assert.deepEqual({ ...(await registrar(a)) }, { resultado: 'registrado', avisado: false, guardado: true })
  a.cobros.colgar = null
  a.nube.online = true
  a.cerrar() // sin el reintento automático de A: la subida queda pendiente
  b.ctx.__cobro = cobroDe('disp-mostrador')
  return { a, b }
}

for (const sinIdb of [false, true]) {
  const modo = sinIdb ? ' (sin IndexedDB)' : ''
  test('dos pestañas: la segunda no vuelve a registrar lo que la primera guardó y no subió' + modo, async () => {
    const { a, b } = await dosPestanas({ sinIdb })
    assert.equal(b.run('idbOK'), !sinIdb)
    const rb = await b.run('registrarCobro(__cobro)')
    assert.equal(rb.resultado, 'en_curso')
    assert.equal(b.run('S.movements.filter(m => m.mpCobro).length'), 0)
    assert.equal(a.cobros.llamadas.filter((x) => x.accion === 'tomar').length, 1)
    // A sube: una venta y el stock bajó una sola vez
    assert.equal(await a.run('sync(true)'), true)
    await b.run('sync(true)')
    assert.deepEqual(stockNube(a.nube), { caja: 1, uni: 2, x: 1 })
    assert.equal(ventasNube(a.nube).length, 1)
    assert.deepEqual({ ...(await b.run('registrarCobro(__cobro)')) }, { resultado: 'ya_registrado', avisado: true })
    await b.run('sync(true)')
    assert.deepEqual(stockNube(a.nube), { caja: 1, uni: 2, x: 1 })
    assert.equal(ventasNube(a.nube).length, 1)
    b.cerrar()
  })
}

test('tres pestañas: una confirmación vieja no vuelve a registrar lo que otra ya registró después de revisar', async () => {
  const locks = locksCompartidos()
  const a = await preparar({ locks })
  const abrir = () => abrirApp({ disco: a.disco, local: a.local, nube: a.nube, cobros: a.cobros, locks })
  const b = await abrir()
  const c = await abrir()
  // A registra, no sube y se cierra
  a.cobros.colgar = (body) => { if (body.accion === 'tomar') a.nube.online = false; return false }
  assert.equal((await registrar(a)).resultado, 'registrado')
  a.cobros.colgar = null
  a.nube.online = true
  a.cerrar()
  // B y C piden revisar la misma marca vieja
  for (const t of [b, c]) t.ctx.__cobro = cobroDe('disp-mostrador')
  assert.equal((await b.run('registrarCobro(__cobro)')).resultado, 'en_curso')
  a.disco.datos.get('mp:' + ID).ts -= 10 * 60 * 1000
  const vieja = a.disco.datos.get('mp:' + ID).ts
  const rb = await b.run('registrarCobro(__cobro)')
  const rc = await c.run('registrarCobro(__cobro)')
  // B confirma y registra; su subida también falla
  b.ctx.__marca = vieja
  a.cobros.colgar = (body) => { if (body.accion === 'tomar') a.nube.online = false; return false }
  assert.deepEqual({ ...(await b.run('registrarCobro(__cobro, {revisado: __marca})')) }, { resultado: 'registrado', avisado: false, guardado: true })
  a.cobros.colgar = null
  a.nube.online = true
  b.cerrar()
  assert.notEqual(a.disco.datos.get('mp:' + ID).ts, vieja)
  // C confirma con la marca vieja: no registra (la marca de B es reciente)
  c.ctx.__marca = vieja
  assert.deepEqual({ ...(await c.run('registrarCobro(__cobro, {revisado: __marca})')) }, { resultado: 'en_curso' })
  assert.equal(c.run('S.movements.filter(m => m.mpCobro).length'), 0)
  // B sube: una venta, stock descontado una vez
  assert.equal(await b.run('sync(true)'), true)
  await c.run('sync(true)')
  assert.deepEqual(stockNube(a.nube), { caja: 1, uni: 2, x: 1 })
  assert.equal(ventasNube(a.nube).length, 1)
  assert.equal((await c.run('registrarCobro(__cobro, {revisado: __marca})')).resultado, 'ya_registrado')
  assert.deepEqual(stockNube(a.nube), { caja: 1, uni: 2, x: 1 })
  // 'revisar' trae la marca que se revisó, para confirmarla
  assert.deepEqual({ ...rb }, { resultado: 'revisar', marca: vieja })
  assert.deepEqual({ ...rc }, { resultado: 'revisar', marca: vieja })
  c.cerrar()
})

test('dos pestañas: si la primera se cerró sin subir, la venta se pierde de este dispositivo y se pide revisar', async () => {
  const { a, b } = await dosPestanas()
  // A se cerró. B guarda su memoria: lo que A había guardado (venta y stock) ya no está en el dispositivo.
  assert.equal((await b.run('registrarCobro(__cobro)')).resultado, 'en_curso')
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(a.disco.datos.get('data:movements').filter((m) => m.mpCobro).length, 0)
  assert.deepEqual(a.disco.datos.get('data:products').map((p) => p.stock), [2, 1, 1])
  assert.equal(ventasNube(a.nube).length, 0)
  // pasado el tiempo de espera, no se registra solo: hace falta que alguien lo revise
  const marca = a.disco.datos.get('mp:' + ID)
  assert.ok(marca && marca.ts)
  marca.ts -= 10 * 60 * 1000
  const r = await b.run('registrarCobro(__cobro)')
  assert.deepEqual({ ...r }, { resultado: 'revisar', marca: marca.ts })
  assert.deepEqual({ ...(await b.run('registrarCobro(__cobro, {forzar:true})')) }, { resultado: 'revisar', marca: marca.ts })
  assert.deepEqual({ ...(await b.run('registrarCobro(__cobro, {revisado:true})')) }, { resultado: 'revisar', marca: marca.ts })
  assert.equal(b.run('S.movements.filter(m => m.mpCobro).length'), 0)
  // alguien revisó esa marca y confirma que falta: se registra una vez
  b.ctx.__marca = r.marca
  assert.equal((await b.run('registrarCobro(__cobro, {revisado: __marca})')).resultado, 'registrado')
  assert.deepEqual(stockNube(b.nube), { caja: 1, uni: 2, x: 1 })
  assert.equal(ventasNube(b.nube).length, 1)
  assert.equal((await b.run('registrarCobro(__cobro)')).resultado, 'ya_registrado')
  b.cerrar()
})
