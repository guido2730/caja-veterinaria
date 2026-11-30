// Cobro con Mercado Pago desde la caja: reglas de la app, sin pantallas.
//
// Se carga con un <script> clásico antes del script de la app y queda en
// globalThis.CobroMP. No toca el DOM, la base ni la red: todo lo de afuera
// llega como dependencia, así se prueba con node --test
// (test/cobro-app.test.mjs). Va dentro de una función para no declarar nada
// global que choque con el script de la app.
;(function (raiz) {
  'use strict'

  const MIN = 60 * 1000
  // Los mismos límites que valida el servidor (supabase/functions/_shared/resolver.js).
  const MAX_ITEMS = 200
  const MAX_PAGOS = 10
  const MAX_TEXTO = 200
  const MAX_ID = 100
  const MAX_PRECIO = 10000000
  const MAX_CANTIDAD = 10000
  const MAX_MONTO = 99999999.99
  const METODOS = ['efectivo', 'tarjeta', 'transferencia', 'qr']
  const METODO_POR_VIA = Object.freeze({ qr: 'qr', point: 'tarjeta' })
  const CUENTAS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j']
  const ID_DISPOSITIVO = /^[A-Za-z0-9_-]{1,64}$/
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const CLAVE_DISPOSITIVO = 'caja_mp_dispositivo'
  // Un cobro acreditado hasta 2 minutos después de vencer todavía se registra solo.
  const TOLERANCIA_VENCIDO_MS = 2 * MIN
  // Lo que se espera la respuesta de nuestro servidor mientras se registra.
  const PLAZO_SERVIDOR_MS = 30 * 1000
  // Lo que se espera cada sincronización mientras se registra. La app puede gastar
  // hasta 30 s esperando una que ya venía en curso; el resto es para la propia.
  const PLAZO_SYNC_MS = 90 * 1000
  const BLOQUEO = 'caja-mp-registro'
  const ESPERA_BLOQUEO_MS = 2 * MIN

  const esNumero = (v) => typeof v === 'number' && Number.isFinite(v)
  const esTexto = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max
  const esCuenta = (v) => typeof v === 'string' && CUENTAS.includes(v)
  const centavosExactos = (n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6
  // Igual que aCentavos de supabase/functions/_shared/base.js.
  const aCentavos = (n) => Math.round(Number(n) * 100)

  // -------------------------------------------------------------------------
  // Tablas
  // -------------------------------------------------------------------------
  // La caja publicada (GitHub Pages) usa las tablas de siempre. En cualquier
  // otro lado (localhost, la red local, un archivo) solo las prueba_*.
  function nombreTabla(nombre, host) {
    if (typeof nombre !== 'string' || !nombre) throw new Error('Tabla sin nombre')
    const real = typeof host === 'string' && host.toLowerCase().endsWith('.github.io')
    return real ? nombre : 'prueba_' + nombre
  }

  // -------------------------------------------------------------------------
  // Importe: en centavos, igual que totalesVenta del servidor
  // -------------------------------------------------------------------------
  // items: [{ precio, cantidad }]. Devuelve el total en pesos.
  function totalCobro(items, ajuste) {
    const sub = (items || []).reduce((a, l) => a + aCentavos(l.precio) * (l.cantidad || 0), 0)
    return Math.round(sub * (1 + (Number(ajuste) || 0) / 100)) / 100
  }

  // El pedido de 'crear' armado desde el carrito, con las mismas cuentas que
  // cobrar(): el primer pago es lo que falta y los demás en cero no van.
  //   lineas: el carrito [{ productId, name, price, qty }]
  //   pagos: [{ method, amount, account }] (el amount del primero no se usa)
  //   auto: índice en pagos del que se cobra con Mercado Pago
  // -> { datos, total, monto } | { error }
  function ventaParaCobro({ lineas, ajuste = 0, cliente = '', pagos, auto = 0, via, cuentaPorDefecto, sesionId, dispositivo }) {
    const falla = (error) => ({ error })
    if (via !== 'qr' && via !== 'point') return falla('No se reconoce la forma de cobro.')
    if (!Array.isArray(lineas) || lineas.length < 1 || lineas.length > MAX_ITEMS) {
      return falla('La venta tiene que tener entre 1 y 200 productos.')
    }
    const items = []
    for (const l of lineas) {
      const productId = l && l.productId != null ? l.productId : null
      if (productId !== null && !esTexto(productId, MAX_ID)) return falla('Hay un producto con un identificador inválido.')
      const name = l && typeof l.name === 'string' ? l.name.trim() : ''
      if (!name || name.length > MAX_TEXTO) return falla('Cada producto tiene que tener un nombre de hasta 200 caracteres.')
      if (!esNumero(l.price) || l.price < 0 || l.price > MAX_PRECIO || !centavosExactos(l.price)) {
        return falla('Revisá los precios de la venta: van con hasta 2 decimales.')
      }
      if (!Number.isInteger(l.qty) || l.qty < 1 || l.qty > MAX_CANTIDAD) return falla('Revisá las cantidades de la venta.')
      items.push({ productId, name, precio: aCentavos(l.price) / 100, cantidad: l.qty })
    }
    if (!esNumero(ajuste) || ajuste < -100 || ajuste > 1000) return falla('Revisá el ajuste de la venta.')
    const nombre = String(cliente == null ? '' : cliente).trim()
    if (nombre.length > MAX_TEXTO) return falla('Revisá el nombre del cliente.')

    if (!Array.isArray(pagos) || !pagos.length) return falla('Falta indicar cómo se paga la venta.')
    const totalC = Math.round(totalCobro(items, ajuste) * 100)
    const partes = [{ i: 0, p: pagos[0] }]
    for (let i = 1; i < pagos.length; i++) {
      const p = pagos[i]
      if (!(p && p.amount > 0)) continue
      if (!esNumero(p.amount) || aCentavos(p.amount) <= 0) return falla('Cada pago tiene que tener un importe mayor a cero.')
      partes.push({ i, p, c: aCentavos(p.amount) })
    }
    if (partes.length > MAX_PAGOS) return falla('El pago se puede dividir en hasta 10 partes.')
    partes[0].c = totalC - partes.slice(1).reduce((a, x) => a + x.c, 0)
    if (partes[0].c <= 0) return falla('Los pagos superan el total de la venta.')

    const elegido = Number.isInteger(auto) ? partes.find((x) => x.i === auto) : null
    if (!elegido) return falla('Elegí qué pago se cobra con Mercado Pago.')
    if (!partes.every((x) => x.p && METODOS.includes(x.p.method))) return falla('Cada pago tiene que tener un medio válido.')
    if (elegido.p.method !== METODO_POR_VIA[via]) return falla('El medio de pago no corresponde a esta forma de cobro.')
    const cuenta = elegido.p.account || cuentaPorDefecto
    if (!esCuenta(cuenta)) return falla('La cuenta de cobro no es válida.')

    const salida = []
    for (const x of partes) {
      if (x.c / 100 > MAX_MONTO) return falla('El importe a cobrar es demasiado grande.')
      const esAuto = x === elegido
      const cuentaPago = esAuto ? cuenta : x.p.method === 'efectivo' ? '' : (x.p.account || cuentaPorDefecto)
      if (cuentaPago !== '' && !esCuenta(cuentaPago)) return falla('Hay un pago con una cuenta inválida.')
      salida.push({ metodo: x.p.method, monto: x.c / 100, auto: esAuto, cuenta: cuentaPago })
    }
    if (!esTexto(sesionId, MAX_ID)) return falla('Falta la sesión de caja de la venta.')
    if (typeof dispositivo !== 'string' || !ID_DISPOSITIVO.test(dispositivo)) return falla('No se reconoce el dispositivo.')
    return {
      datos: { cuenta, via, items, ajuste, cliente: nombre, pagos: salida, sesion_id: sesionId, dispositivo },
      total: totalC / 100,
      monto: elegido.c / 100,
    }
  }

  // -------------------------------------------------------------------------
  // La venta que se registra
  // -------------------------------------------------------------------------
  // Con la misma forma que los movimientos de cobrar(). Los ids salen del
  // cobro: registrar dos veces no duplica.
  function movimientosDeCobro(cobro, ts, sesionId) {
    const v = cobro.venta
    const ajuste = Number(v.ajuste) || 0
    const concept = 'Venta' + (ajuste ? ` (${ajuste > 0 ? '+' : ''}${ajuste}%)` : '')
    const items = v.items.map((l) => ({ productId: l.productId == null ? null : l.productId, name: l.name, price: l.precio, qty: l.cantidad }))
    const sessionId = sesionId == null ? cobro.sesion_id : sesionId
    const who = String(v.cliente == null ? '' : v.cliente).trim()
    return v.pagos.map((p, i) => {
      const m = {
        id: `mp-${cobro.id}-${i}`, ts, type: 'ingreso', concept, amount: Number(p.monto), method: p.metodo,
        account: p.auto ? cobro.cuenta : p.metodo === 'efectivo' ? '' : (p.cuenta || ''),
        sessionId, saleId: `mp-${cobro.id}`, who, items: i === 0 ? items : [],
      }
      if (p.auto) {
        m.verified = !cobro.sin_verificar
        if (m.verified) m.verifiedAt = cobro.acreditado_en || ts
        m.mpCobro = cobro.id
      }
      return m
    })
  }

  // También cuenta una venta anulada: no se vuelve a registrar.
  function yaRegistrado(movements, cobroId) {
    if (!Array.isArray(movements) || typeof cobroId !== 'string' || !cobroId) return false
    const venta = 'mp-' + cobroId, prefijo = venta + '-'
    return movements.some((m) => !!m && (m.saleId === venta || m.mpCobro === cobroId ||
      (typeof m.id === 'string' && m.id.startsWith(prefijo))))
  }

  // La caja del cobro si sigue abierta; si no, la abierta (la misma que muestra la app); si no hay, null.
  function sesionDestino(sessions, sesionId) {
    const abiertas = (Array.isArray(sessions) ? sessions : []).filter((s) => s && !s.closedAt)
    return abiertas.find((s) => s.id === sesionId) || abiertas[0] || null
  }

  // Si este dispositivo registra el cobro sin que nadie toque nada.
  function registroAutomatico(cobro, dispositivo) {
    if (!cobro || typeof dispositivo !== 'string' || !dispositivo) return false
    // Descartado o ya registrado: no queda nada por hacer.
    if (cobro.estado === 'descartado' || cobro.registrado_en) return false
    // Si ya lo tomó, tiene que terminar lo que empezó; si lo tomó otro, no.
    if (cobro.registra) return cobro.registra === dispositivo
    if (cobro.dispositivo !== dispositivo || cobro.tardio === true) return false
    if (cobro.sin_verificar === true) return true
    if (cobro.estado !== 'acreditado') return false
    const acreditado = Date.parse(cobro.acreditado_en), vence = Date.parse(cobro.expira_en)
    return Number.isFinite(acreditado) && Number.isFinite(vence) && acreditado <= vence + TOLERANCIA_VENCIDO_MS
  }

  // -------------------------------------------------------------------------
  // Dispositivo
  // -------------------------------------------------------------------------
  function nuevoDispositivo(c) {
    if (c && typeof c.randomUUID === 'function') return c.randomUUID()
    if (c && typeof c.getRandomValues === 'function') {
      return Array.from(c.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
    }
    return 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12)
  }

  // Identificador estable de este dispositivo (lo comparten sus pestañas).
  // Sin almacenamiento queda uno fijo mientras dure la página.
  let enMemoria = null
  function dispositivo(almacen, c) {
    let v = null
    try { v = almacen.getItem(CLAVE_DISPOSITIVO) } catch (e) { v = null }
    if (typeof v === 'string' && ID_DISPOSITIVO.test(v)) return v
    const nuevo = enMemoria || nuevoDispositivo(c)
    try { almacen.setItem(CLAVE_DISPOSITIVO, nuevo) } catch (e) { /* queda en memoria */ }
    enMemoria = nuevo
    return nuevo
  }

  // -------------------------------------------------------------------------
  // Llamada a una función de Supabase
  // -------------------------------------------------------------------------
  // Con 4xx/5xx supabase-js devuelve `error` sin leer el cuerpo: acá se lee.
  // -> { status, cuerpo } | { red: true, error }
  const esRespuesta = (x) => !!x && typeof x.status === 'number' && typeof x.json === 'function'
  async function invocar(invoke, nombre, cuerpo) {
    if (typeof invoke !== 'function') return { red: true, error: 'Sin acceso a la nube.' }
    let r
    try { r = await invoke(nombre, { body: cuerpo }) } catch (e) { return { red: true, error: e } }
    if (!r) return { red: true, error: 'Sin respuesta.' }
    if (!r.error) return { status: esRespuesta(r.response) ? r.response.status : 200, cuerpo: r.data == null ? null : r.data }
    const res = esRespuesta(r.response) ? r.response : esRespuesta(r.error.context) ? r.error.context : null
    if (!res) return { red: true, error: r.error }
    let datos = null
    try { datos = await res.json() } catch (e) { datos = null }
    return { status: res.status, cuerpo: datos }
  }

  // -------------------------------------------------------------------------
  // Motor de registro
  // -------------------------------------------------------------------------
  // Un cobro se registra una sola vez y en este orden:
  //   1. sincronizar (subir y bajar) y esperar a que termine;
  //   2. si ya está registrado acá, solo avisar 'registrado';
  //   3. 'tomar' en el servidor (que se lo da a un solo dispositivo);
  //   4. en un mismo paso, sin esperas: volver a comprobar, descontar stock,
  //      agregar los movimientos y empezar a guardar;
  //   5. sincronizar; 6. avisar 'registrado'.
  // deps:
  //   sincronizar() -> Promise<boolean | 'trabada'>   (true solo si subió y bajó todo; 'trabada' si
  //     una anterior no termina)
  //   movimientos() / sesiones()          (los de la app, en memoria)
  //   marca(id) -> Promise<{ ts } | null>  (la marca guardada junto con la venta; ver abajo)
  //   servidor(accion, datos) -> Promise<{ status, cuerpo } | { red }>
  //   dispositivo() -> string
  //   registrarLocal(cobro, movimientos, marca) -> Promise (sincrónico hasta devolver la promesa del
  //     guardado; guarda la marca en la misma transacción que la venta y el stock)
  //   ahora?() -> ISO   reloj?() -> ms   locks? (navigator.locks)   esperaBloqueo? (ms)   vidaMarca? (ms)
  //   plazo? (ms)   lo que se espera cada respuesta del servidor; vencido cuenta como sin respuesta
  //   plazoSync? (ms)   lo que se espera cada sincronización; vencida cuenta como fallida
  // Ningún paso de red espera para siempre: la cola y el bloqueo quedan libres. Lo que contesta
  // después del plazo no lo usa nadie. El resultado trae trabado: true si la sincronización no
  // respondió (sync() puede seguir tomada hasta recargar).
  // Marca: cada registro guarda "este cobro ya se registró en este dispositivo"
  // en una clave propia que nada más escribe. Las pestañas comparten lo
  // guardado pero no la memoria, y la bajada de una pestaña reescribe las
  // ventas guardadas con lo que ella tiene en memoria: la marca es lo único
  // que sobrevive a eso. Con marca y sin la venta en memoria no se registra
  // nunca solo: 'en_curso' mientras la marca es reciente (otra pestaña la
  // está subiendo) y después 'revisar' (hace falta que alguien mire el stock y
  // las ventas; el resultado trae `marca`, el ts de la marca revisada). Solo
  // { revisado: <esa marca> } la saltea, y solo si la guardada sigue siendo esa
  // y sigue vieja: si otra pestaña registró después, su marca es otra.
  // Resultado: { resultado } con resultado en RESULTADOS; 'registrado' y
  // 'ya_registrado' traen avisado (el servidor lo anotó), 'registrado' también
  // guardado (quedó guardado en el dispositivo), 'error' trae status y error.
  const RESULTADOS = Object.freeze(['registrado', 'ya_registrado', 'sin_caja', 'sin_permiso', 'sin_conexion', 'en_curso', 'revisar', 'error'])
  // Lo que se espera a que otra pestaña suba una venta marcada antes de pedir que alguien la revise.
  const VIDA_MARCA_MS = 5 * MIN

  // Con marca y sin la venta: 'en_curso' si es reciente; si no, 'revisar'.
  function estadoMarca(marca, ahoraMs, vida = VIDA_MARCA_MS) {
    const ts = marca && Number(marca.ts)
    return Number.isFinite(ts) && ahoraMs - ts < vida ? 'en_curso' : 'revisar'
  }

  function cobroInvalido(cobro) {
    if (!cobro || typeof cobro.id !== 'string' || !UUID.test(cobro.id)) return 'El cobro no es válido.'
    const v = cobro.venta
    if (!v || !Array.isArray(v.items) || !v.items.length || !Array.isArray(v.pagos) || !v.pagos.length) {
      return 'El cobro no trae la venta.'
    }
    return null
  }

  // Corre fn con el bloqueo entre pestañas, si el navegador lo tiene.
  async function conBloqueo(locks, fn, ms) {
    if (!locks || typeof locks.request !== 'function') return fn()
    let empezo = false, reloj = null
    const ctl = typeof AbortController === 'function' ? new AbortController() : null
    if (ctl) reloj = setTimeout(() => ctl.abort(), ms)
    try {
      return await locks.request(BLOQUEO, ctl ? { signal: ctl.signal } : {}, () => {
        empezo = true
        if (reloj) clearTimeout(reloj)
        return fn()
      })
    } catch (e) {
      if (empezo) throw e
      if (e && e.name === 'AbortError') return { resultado: 'en_curso' }
      return fn() // la API de bloqueos no anda: se sigue con la cola de esta pestaña
    } finally {
      if (reloj) clearTimeout(reloj)
    }
  }

  function crearRegistro(deps) {
    const ahora = deps.ahora || (() => new Date().toISOString())
    const reloj = deps.reloj || (() => Date.now())
    const enCurso = new Map()
    let cola = Promise.resolve()

    // -> { ok, falla }: ok solo si subió y bajó todo; falla trae trabado si no respondió.
    async function sincronizar() {
      let limite = null
      try {
        const r = await Promise.race([
          deps.sincronizar(),
          new Promise((res) => { limite = setTimeout(() => res('trabada'), deps.plazoSync || PLAZO_SYNC_MS) }),
        ])
        return { ok: r === true, falla: r === 'trabada' ? { trabado: true } : {} }
      } catch (e) {
        return { ok: false, falla: {} }
      } finally {
        if (limite) clearTimeout(limite)
      }
    }
    // Un pedido que no contesta no puede trabar la cola ni el bloqueo entre
    // pestañas. Si llega tarde nadie lo usa: repetir 'tomar' y 'registrado' desde
    // el mismo dispositivo da lo mismo.
    async function pedir(accion, datos) {
      let limite = null
      try {
        const r = await Promise.race([
          deps.servidor(accion, datos),
          new Promise((res) => { limite = setTimeout(() => res({ red: true, error: 'Sin respuesta.' }), deps.plazo || PLAZO_SERVIDOR_MS) }),
        ])
        return r && (r.red || typeof r.status === 'number') ? r : { red: true }
      } catch (e) {
        return { red: true, error: e }
      } finally {
        if (limite) clearTimeout(limite)
      }
    }
    async function avisar(id, disp) {
      const r = await pedir('registrado', { id, dispositivo: disp })
      return r.status === 200 && !!r.cuerpo && r.cuerpo.ok === true
    }

    // Paso 4: todo sincrónico desde la comprobación hasta empezar a guardar.
    function registrarAhora(cobro) {
      if (yaRegistrado(deps.movimientos(), cobro.id)) return { ya: true }
      const sesion = sesionDestino(deps.sesiones(), cobro.sesion_id)
      if (!sesion) return { sinCaja: true }
      const movs = movimientosDeCobro(cobro, ahora(), sesion.id)
      try {
        return { guardado: Promise.resolve(deps.registrarLocal(cobro, movs, { ts: reloj() })) }
      } catch (e) {
        return { error: e }
      }
    }

    // Si hay marca de este cobro y la venta no está en memoria, por qué no se registra; si no, null.
    // `revisado` (el ts de la marca que una persona revisó) la deja pasar solo si la guardada sigue
    // siendo esa misma y sigue vieja: si otra pestaña registró después, hay otra marca y no pasa.
    async function frenoPorMarca(id, revisado) {
      if (yaRegistrado(deps.movimientos(), id)) return null
      let m
      try {
        m = await deps.marca(id)
      } catch (e) {
        return { resultado: 'error', error: 'No se pudo leer lo guardado en este dispositivo. Probá de nuevo.' }
      }
      if (!m || yaRegistrado(deps.movimientos(), id)) return null
      const estado = estadoMarca(m, reloj(), deps.vidaMarca || VIDA_MARCA_MS)
      const ts = Number(m.ts)
      if (estado === 'revisar' && Number.isFinite(ts) && revisado === ts) return null
      return estado === 'revisar' ? { resultado: 'revisar', marca: Number.isFinite(ts) ? ts : null } : { resultado: estado }
    }

    async function correr(cobro, forzar, revisado) {
      const id = cobro.id, disp = deps.dispositivo()
      if (typeof disp !== 'string' || !ID_DISPOSITIVO.test(disp)) return { resultado: 'error', error: 'No se reconoce el dispositivo.' }
      // 1
      const antes = await sincronizar()
      if (!antes.ok) return { resultado: 'sin_conexion', ...antes.falla }
      // 2
      { const f = await frenoPorMarca(id, revisado); if (f) return f }
      if (yaRegistrado(deps.movimientos(), id)) return { resultado: 'ya_registrado', avisado: await avisar(id, disp) }
      if (!sesionDestino(deps.sesiones(), cobro.sesion_id)) return { resultado: 'sin_caja' }
      // 3
      const t = await pedir('tomar', { id, dispositivo: disp, forzar: forzar === true })
      if (t.red) return { resultado: 'sin_conexion' }
      if (t.status !== 200) {
        return { resultado: 'error', status: t.status, error: t.cuerpo && typeof t.cuerpo.error === 'string' ? t.cuerpo.error : null }
      }
      if (!t.cuerpo || t.cuerpo.ok !== true) return { resultado: 'sin_permiso' }
      // La marca otra vez, justo antes del paso 4 (sin bloqueo entre pestañas, otra pudo registrar mientras se tomaba).
      { const f = await frenoPorMarca(id, revisado); if (f) return f }
      // 4
      const paso = registrarAhora(cobro)
      if (paso.ya) {
        const subida = await sincronizar()
        if (!subida.ok) return { resultado: 'ya_registrado', avisado: false, ...subida.falla }
        return { resultado: 'ya_registrado', avisado: await avisar(id, disp) }
      }
      if (paso.sinCaja) return { resultado: 'sin_caja' }
      if (paso.error) return { resultado: 'error', error: String((paso.error && paso.error.message) || paso.error) }
      let guardado = true
      try { await paso.guardado } catch (e) { guardado = false }
      // 5
      const subida = await sincronizar()
      if (!subida.ok) return { resultado: 'registrado', avisado: false, guardado, ...subida.falla }
      // 6
      return { resultado: 'registrado', avisado: await avisar(id, disp), guardado }
    }

    // Una llamada repetida para el mismo cobro mientras corre devuelve la misma
    // promesa; los registros de esta pestaña van de a uno, y entre pestañas
    // con navigator.locks.
    // { revisado: <marca> } solo cuando una persona revisó que la venta falta: el número `marca` que
    // trajo 'revisar'. Cualquier otro valor (true incluido) no saltea nada.
    function registrar(cobro, { forzar = false, revisado = null } = {}) {
      const problema = cobroInvalido(cobro)
      if (problema) return Promise.resolve({ resultado: 'error', error: problema })
      if (typeof deps.marca !== 'function') return Promise.resolve({ resultado: 'error', error: 'Falta la marca de registro.' })
      if (enCurso.has(cobro.id)) return enCurso.get(cobro.id)
      const p = cola
        .then(() => conBloqueo(deps.locks, () => correr(cobro, forzar, typeof revisado === 'number' ? revisado : null), deps.esperaBloqueo || ESPERA_BLOQUEO_MS))
        .catch((e) => ({ resultado: 'error', error: String((e && e.message) || e) }))
      cola = p
      enCurso.set(cobro.id, p)
      p.then(() => { if (enCurso.get(cobro.id) === p) enCurso.delete(cobro.id) })
      return p
    }

    return { registrar }
  }

  const api = Object.freeze({
    nombreTabla, totalCobro, ventaParaCobro, movimientosDeCobro, yaRegistrado, sesionDestino,
    registroAutomatico, dispositivo, nuevoDispositivo, invocar, crearRegistro, estadoMarca,
    RESULTADOS, VIDA_MARCA_MS, METODO_POR_VIA, ID_DISPOSITIVO, CLAVE_DISPOSITIVO,
  })
  raiz.CobroMP = api
  if (typeof module === 'object' && module && module.exports) module.exports = api
})(typeof globalThis !== 'undefined' ? globalThis : this)
