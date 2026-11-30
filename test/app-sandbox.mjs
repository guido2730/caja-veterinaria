// Corre el script de index.html (y cobro-mp.js) en un vm de Node con un DOM,
// IndexedDB, localStorage y Supabase de mentira. En el vm no existen fetch,
// XMLHttpRequest ni WebSocket: no hay forma de salir a la red.
// Lo usan los tests (test/caja-app.test.mjs); no es un test en sí.
import vm from 'node:vm'
import { readFileSync } from 'node:fs'

const RAIZ = new URL('../', import.meta.url)
const leer = (f) => readFileSync(new URL(f, RAIZ), 'utf8')

// El script de la app: el último <script> sin src de index.html.
export function scriptDeApp(html = leer('index.html')) {
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  return scripts.at(-1)
}

class Elemento {
  constructor() {
    this.innerHTML = ''; this.textContent = ''; this.value = ''; this.open = false; this.checked = false
    this.hidden = false; this.disabled = false; this.files = []; this.options = []; this.selectedIndex = 0
    this.style = {}; this.dataset = {}; this.title = ''; this.className = ''
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false }
  }
  addEventListener() {} removeEventListener() {} focus() {} select() {} scrollIntoView() {} insertAdjacentHTML() {}
  remove() {} setAttribute() {} removeAttribute() {} appendChild() {} click() {}
  showModal() { this.open = true } close() { this.open = false }
  querySelector() { return null } querySelectorAll() { return [] }
  get offsetWidth() { return 0 }
}

// IndexedDB mínima: un "disco" (Map) que sobrevive a cerrar la app. Cada
// transacción aplica sus puts juntos al confirmarse; con `retener` no se
// confirma nunca (la app se "cierra" antes).
export function discoIdb() {
  return { datos: new Map(), transacciones: [], retener: false, pendientes: [] }
}
function indexedDbFalsa(disco) {
  const asinc = (fn) => setImmediate(fn)
  const db = {
    createObjectStore() {},
    transaction(_store, modo = 'readonly') {
      const t = { puts: [], dels: [], oncomplete: null, onerror: null, onabort: null, error: null, modo }
      const req = (fn) => { const r = { onsuccess: null, onerror: null, result: undefined }; asinc(() => { r.result = fn(); r.onsuccess && r.onsuccess() }); return r }
      t.objectStore = () => ({
        get: (k) => req(() => (disco.datos.has(k) ? structuredClone(disco.datos.get(k)) : undefined)),
        put: (v, k) => { t.puts.push([k, structuredClone(v)]) },
        delete: (k) => { t.dels.push(k) },
        openCursor: (rango) => {
          const claves = [...disco.datos.keys()].filter((k) => typeof k === 'string' && k >= rango.lower && k <= rango.upper).sort()
          const r = { onsuccess: null, onerror: null, result: null }
          let i = 0
          const paso = () => asinc(() => {
            if (i >= claves.length) { r.result = null } else {
              const k = claves[i++]
              r.result = { key: k, value: structuredClone(disco.datos.get(k)), continue: paso }
            }
            r.onsuccess && r.onsuccess()
          })
          paso()
          return r
        },
      })
      if (modo === 'readwrite') {
        const confirmar = () => {
          disco.transacciones.push(t.puts.map(([k]) => k))
          for (const [k, v] of t.puts) disco.datos.set(k, v)
          for (const k of t.dels) disco.datos.delete(k)
          t.oncomplete && t.oncomplete()
        }
        asinc(() => asinc(() => { if (disco.retener) disco.pendientes.push(confirmar); else confirmar() }))
      }
      return t
    },
  }
  return {
    open() {
      const r = { result: db, onsuccess: null, onerror: null, onupgradeneeded: null }
      asinc(() => { r.onupgradeneeded && r.onupgradeneeded(); r.onsuccess && r.onsuccess() })
      return r
    },
  }
}
const IDBKeyRange = { bound: (lower, upper) => ({ lower, upper }) }

export function almacen(inicial) {
  const m = inicial || new Map()
  return {
    m,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)) },
    removeItem: (k) => { m.delete(k) },
  }
}

// La nube: tablas id + data + updated_at. Anota cada tabla que se toca.
export function nubeFalsa({ faltan = [] } = {}) {
  return { tablas: new Map(), tocadas: [], faltan: new Set(faltan), online: true }
}
function consulta(nube, nombre) {
  nube.tocadas.push(nombre)
  const q = { op: 'select', ids: null, filas: null, rango: null }
  const tabla = () => {
    if (!nube.tablas.has(nombre)) nube.tablas.set(nombre, new Map())
    return nube.tablas.get(nombre)
  }
  const correr = async () => {
    await new Promise((r) => setImmediate(r))
    if (nube.faltan.has(nombre)) return { data: null, error: { code: 'PGRST205', message: 'Could not find the table' } }
    if (!nube.online) return { data: null, error: { message: 'TypeError: Failed to fetch' } }
    const t = tabla()
    // un pedido que no contesta: `nube.colgar(nombre, op)` devuelve la promesa que lo suelta
    const espera = nube.colgar && nube.colgar(nombre, q.op)
    if (espera) await espera
    if (q.op === 'upsert') { for (const f of q.filas) t.set(f.id, structuredClone(f)); return { data: null, error: null } }
    if (q.op === 'delete') { for (const id of q.ids) t.delete(id); return { data: null, error: null } }
    let filas = [...t.values()].sort((a, b) => (a.id < b.id ? -1 : 1))
    if (q.ids) filas = filas.filter((f) => q.ids.includes(f.id))
    if (q.rango) filas = filas.slice(q.rango[0], q.rango[1] + 1)
    const cols = q.cols.split(',')
    return { data: filas.map((f) => Object.fromEntries(cols.map((c) => [c, structuredClone(f[c])]))), error: null }
  }
  const b = {
    select(cols) { q.cols = cols; return b },
    order() { return b },
    range(a, z) { q.rango = [a, z]; return b },
    in(_c, ids) { q.ids = ids; return b },
    upsert(filas) { q.op = 'upsert'; q.filas = Array.isArray(filas) ? filas : [filas]; return b },
    delete() { q.op = 'delete'; return b },
    then(ok, mal) { return correr().then(ok, mal) },
  }
  return b
}

// navigator.locks compartido entre dos pestañas: uno por vez, en orden.
export function locksCompartidos() {
  let cola = Promise.resolve()
  return {
    request(_nombre, _opciones, cb) {
      const p = cola.then(() => cb())
      cola = p.then(() => {}, () => {})
      return p
    },
  }
}

// mp-cobros de mentira con las reglas de tomar y registrado. Con
// `responder(body, filas)` un test contesta lo que quiera ({ status, cuerpo },
// 'red', o undefined para seguir con estas reglas). `funciones(nombre, body)`
// contesta las demás funciones (mp-config, mp-conectar): sin eso, 404.
export function cobrosFalsos(cobros = []) {
  const filas = new Map(cobros.map((c) => [c.id, structuredClone(c)]))
  const llamadas = [], otras = []
  return {
    filas, llamadas, otras, colgar: null, responder: null, funciones: null,
    async invoke(nombre, { body }) {
      if (nombre === 'mp-cobros') llamadas.push(structuredClone(body))
      else otras.push({ nombre, ...structuredClone(body) })
      await new Promise((r) => setImmediate(r))
      if (this.colgar && this.colgar(body)) return new Promise(() => {})
      const respuesta = (status, cuerpo) => {
        const res = new Response(JSON.stringify(cuerpo), { status, headers: { 'Content-Type': 'application/json' } })
        return status < 300 ? { data: cuerpo, error: null, response: res } : { data: null, error: { name: 'FunctionsHttpError', context: res }, response: res }
      }
      const aMano = nombre === 'mp-cobros' ? this.responder && await this.responder(structuredClone(body), filas)
        : this.funciones && await this.funciones(nombre, structuredClone(body))
      if (aMano === 'red') return { data: null, error: { name: 'FunctionsFetchError', context: new TypeError('Failed to fetch') } }
      if (aMano) return respuesta(aMano.status, aMano.cuerpo)
      if (nombre !== 'mp-cobros') return respuesta(404, { message: 'Requested function was not found' })
      const c = filas.get(body.id)
      if (!c) return respuesta(404, { error: 'No se encontró ese cobro.' })
      const registrable = c.estado !== 'descartado' && (c.estado === 'acreditado' || c.sin_verificar === true)
      if (body.accion === 'tomar') {
        let ok = false
        if (registrable && !c.registrado_en) {
          if (c.registra === body.dispositivo) ok = true
          else if (!c.registra && (body.forzar === true || (c.dispositivo === body.dispositivo && !c.tardio))) { c.registra = body.dispositivo; ok = true }
        }
        return respuesta(200, { ok })
      }
      if (body.accion === 'registrado') {
        if (!c.registrado_en && c.registra && registrable) c.registrado_en = new Date().toISOString()
        else if (!(c.registrado_en && registrable)) return respuesta(409, { cobro: c, error: 'Ese cobro no está asignado para registrarse.' })
        return respuesta(200, { cobro: c, ok: true })
      }
      return respuesta(400, { error: 'No se reconoce lo que se pidió.' })
    },
  }
}

// Abre la app. Devuelve { ctx, run, esperar, ... }. Mismos disco/almacen/nube
// en otra llamada = la misma app vuelta a abrir.
export async function abrirApp({
  host = 'localhost', html, disco = discoIdb(), local = almacen(), nube = nubeFalsa(), cobros = cobrosFalsos(),
  confirmar = () => true, conSesion = true, locks, online = true, crypto: cripto = globalThis.crypto, sinReglas = false,
  sinIdb = false, sinFlujo = false, buscar = '',
} = {}) {
  const escuchas = [], escuchasDoc = [], direcciones = []
  const avisos = [], toasts = [], confirms = [], errores = []
  const elementos = new Map()
  const el = (k) => { if (!elementos.has(k)) elementos.set(k, new Elemento()); return elementos.get(k) }
  const documento = {
    querySelector: (s) => el(s), querySelectorAll: () => [], getElementById: (id) => el('#' + id),
    createElement: () => {
      const e = new Elemento()
      Object.defineProperty(e, 'textContent', { set(v) { toasts.push(v) }, get() { return '' } })
      return e
    },
    body: new Elemento(), documentElement: { dataset: {}, removeAttribute() {} },
    addEventListener: (tipo, f) => { escuchasDoc.push([tipo, f]) }, hidden: false,
  }
  const navegador = { onLine: online, locks }
  const supabase = {
    createClient: () => ({
      from: (n) => consulta(nube, n),
      auth: {
        getSession: async () => ({ data: { session: conSesion ? { user: { email: 'prueba@caja.test' } } : null } }),
        onAuthStateChange() {}, signOut: async () => ({}),
      },
      functions: { invoke: (n, o) => cobros.invoke(n, o) },
    }),
  }
  const timers = new Set()
  const ctx = vm.createContext({
    document: documento, navigator: navegador, localStorage: local,
    location: { hostname: host, pathname: '/caja/', search: buscar, hash: '', href: 'http://caja.test/caja/' + buscar },
    history: { replaceState: (_a, _b, url) => { direcciones.push(url) } }, URL, URLSearchParams,
    indexedDB: sinIdb ? undefined : indexedDbFalsa(disco), IDBKeyRange, crypto: cripto, supabase,
    console: { log() {}, info() {}, warn() {}, error: (...a) => errores.push(a) },
    alert: (t) => avisos.push(t), confirm: (t) => { confirms.push(t); return confirmar(t) },
    setTimeout: (f, ms) => { const t = setTimeout(f, ms); t.unref(); timers.add(t); return t },
    clearTimeout: (t) => clearTimeout(t), setInterval: () => 0, clearInterval() {},
    AbortController, Response, structuredClone, TextEncoder, TextDecoder, Intl,
    addEventListener: (tipo, f) => { escuchas.push([tipo, f]) }, removeEventListener() {}, scrollTo() {}, scrollY: 0,
  })
  vm.runInContext('globalThis.window = globalThis; globalThis.self = globalThis', ctx)
  if (!sinReglas) vm.runInContext(leer('cobro-mp.js'), ctx, { filename: 'cobro-mp.js' })
  if (!sinReglas && !sinFlujo) vm.runInContext(leer('cobro-flujo.js'), ctx, { filename: 'cobro-flujo.js' })
  vm.runInContext(scriptDeApp(html), ctx, { filename: 'index.html' })
  const run = (codigo) => vm.runInContext(codigo, ctx)
  const esperar = async (cond, ms = 3000) => {
    const fin = Date.now() + ms
    while (!run(cond)) {
      if (Date.now() > fin) throw new Error('No se cumplió: ' + cond)
      await new Promise((r) => setTimeout(r, 5))
    }
  }
  await esperar(conSesion && online ? 'syncedOnce && !syncing' : 'true')
  return {
    ctx, run, esperar, avisos, toasts, confirms, errores, disco, local, nube, cobros, navegador, escuchas, escuchasDoc, direcciones,
    el, html: (selector) => el(selector).innerHTML,
    cerrar() { for (const t of timers) clearTimeout(t) },
  }
}
