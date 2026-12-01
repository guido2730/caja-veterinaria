// Cobros con Mercado Pago (QR y Point): crearlos, seguir su estado y recibir
// el aviso (webhook). Lo importan Deno y Node.
//
// Reglas que valen en todo el archivo:
// - Solo Mercado Pago dice que un cobro se pagó: la order consultada (GET), con
//   el token de la cuenta del cobro y del mismo usuario de Mercado Pago que lo
//   creó, tiene que dar 'acreditado' en estadoDesdeOrder y pasar ordenCoincide.
//   Nunca alcanza el cuerpo del aviso ni lo que diga el navegador.
// - Cada cambio de estado es compare-and-swap sobre lo leído (estado,
//   sin_verificar y order_id). Si otro lo cambió antes, se relee y se vuelve a
//   decidir con la fila nueva.
// - El servidor no registra la venta: el cobro queda en 'acreditado' (o
//   sin_verificar) y la app lo registra con tomar / registrado.
// - Una order se pide solo antes de expira_en, siempre con el mismo cuerpo y con
//   X-Idempotency-Key = id del cobro.

import { aCentavos, METODOS } from './base.js'
import { armarOrder, ESTADOS_ABIERTOS, estadoDesdeOrder, ordenCoincide, validarVenta } from './caja-cobros.js'
import { confirmarRevocacion, esCuenta, tokenDeCuenta } from './conexion.js'
import { mp } from './mp.js'
import { ID_DISPOSITIVO } from './repo.js'
import { firmaValida } from './seguridad.js'

const MIN = 60 * 1000
// Lo que dice Mercado Pago de un rechazo, para poder entenderlo: solo el código de estado y los códigos y mensajes cortos de su
// respuesta de error. Nunca el pedido, la clave ni los datos de la venta. Los caracteres raros se descartan.
export function detalleDeRechazo(status, data) {
  const partes = []
  const agregar = (v) => {
    const t = typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[^\p{L}\p{N} _.,:;()/-]/gu, '').trim().slice(0, 120) : ''
    if (t) partes.push(t)
  }
  if (data && typeof data === 'object') {
    // `details` suele nombrar la propiedad que no se aceptó (por ejemplo config.point.terminal_id): solo su nombre, nunca su valor.
    const campos = (lista) => { for (const d of Array.isArray(lista) ? lista.slice(0, 3) : []) { agregar(d && typeof d === 'object' ? (d.field ?? d.property ?? d.name) : d) } }
    for (const e of Array.isArray(data.errors) ? data.errors.slice(0, 3) : []) { agregar(e?.code); agregar(e?.message); campos(e?.details) }
    for (const c of Array.isArray(data.cause) ? data.cause.slice(0, 3) : []) { agregar(c?.code); agregar(c?.description) }
    campos(data.details)
    agregar(data.error)
    agregar(data.message)
  }
  const unicas = [...new Set(partes)].slice(0, 6)
  return ` (Mercado Pago, código ${Number.isInteger(status) ? status : '?'}${unicas.length ? ': ' + unicas.join(' · ') : ''})`
}

// El mismo vencimiento que manda armarOrder (PT10M).
const VIDA_COBRO_MS = 10 * MIN
// Un cobro que quedó en 'creando' sin order se pidió por última vez antes de
// expira_en, y esa order vive como mucho VIDA_COBRO_MS. Pasado eso y un margen,
// ninguna order suya se puede pagar ya: recién ahí se libera el lugar.
const LIBERAR_CREANDO_MS = VIDA_COBRO_MS + 5 * MIN
// Si la búsqueda por referencia no responde, se espera más antes de liberar,
// pero no para siempre: a esa altura ninguna order suya puede seguir viva, y
// si alguna se pagó la recuperan el aviso (que Mercado Pago reintenta) o
// "Verificar" sobre el cobro cerrado, que vuelve a buscar.
const LIBERAR_SIN_BUSQUEDA_MS = 60 * MIN
// La búsqueda de Mercado Pago admite como mucho 30 días entre las dos fechas.
const VENTANA_BUSQUEDA_MS = 30 * 24 * 60 * MIN - MIN
const REVISAR_EN_LISTA_MS = MIN
// `propios` de listar: con qué la app sabe qué pasó con un cobro cuya respuesta
// de crear perdió. 7 días cubre una caja que quedó cerrada un fin de semana
// largo. Mientras un dispositivo tiene un cobro en espera no crea otro, así que
// ese queda entre los más nuevos y 50 sobran. Si igual no alcanzaran (o la
// espera es más vieja), `propios_desde` lo dice y la app no saca conclusiones.
const VENTANA_PROPIOS_MS = 7 * 24 * 60 * MIN
const LIMITE_PROPIOS = 50
const INTENTOS_CAS = 5
// Mercado Pago espera 22 s la respuesta del aviso.
const LIMITE_AVISO_MS = 20 * 1000
// Lo que puede tardar un token (con renovación) más una consulta: 8 s cada uno.
const PASO_AVISO_MS = 17 * 1000
const PASO_CONFIRMAR_MS = 9 * 1000

const MAX_ITEMS = 200
const MAX_PAGOS = 10
const MAX_TEXTO = 200
const MAX_ID = 100
// Con estos topes las sumas en centavos quedan lejos de 2^53.
const MAX_PRECIO = 10_000_000
const MAX_CANTIDAD = 10_000
const MAX_MONTO = 99_999_999.99

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ID_ORDER = /^[A-Za-z0-9_-]{1,64}$/

const MENSAJES = Object.freeze({
  sinRespuesta: 'Mercado Pago no respondió. Probá "Verificar" en un momento.',
  noCoincide: 'La order de Mercado Pago no coincide con este cobro. Revisalo en Mercado Pago.',
  otroUsuario: 'La cuenta quedó conectada con otro usuario de Mercado Pago, no con el que creó este cobro. Revisalo en Mercado Pago.',
  rechazado: 'Mercado Pago rechazó el cobro. Revisá la caja QR o el posnet de esa cuenta.',
  // (se le suma el detalle de detalleDeRechazo)
  sinConfirmar: 'Mercado Pago todavía no confirmó el cobro. Tocá "Verificar" en un momento.',
  sinSaber: 'Todavía no se sabe si Mercado Pago tomó el cobro. Probá de nuevo en unos minutos.',
  noCancelo: 'Mercado Pago no permitió cancelar el cobro.',
  esperarCancelacion: 'Esperá a que se confirme la cancelación',
  avisoSinVerificar: 'El cliente todavía podría pagar ese cobro. Revisalo en Mercado Pago antes de cobrar de otra forma.',
  yaAbierto: 'Ya hay un cobro pendiente en esa cuenta por esa vía. Terminalo o cancelalo antes de crear otro.',
  descartado: 'Ese cobro ya se descartó.',
  noDescartable: 'Ese cobro no se puede descartar.',
  noDescartableSinVerificar: 'Ese cobro se registró sin verificar y la mercadería ya salió: no se puede descartar. Registralo con "Registrar acá".',
  ordenViva: 'Mercado Pago todavía permite pagar este cobro aunque acá figure cerrado. Cancelalo o revisalo en Mercado Pago antes de cobrar de otra forma.',
  previoPagado: 'El cobro anterior de esta cuenta se pagó en Mercado Pago. Revisalo antes de volver a cobrar.',
  noEncontradaEnMp: 'No encontramos ese cobro en Mercado Pago. Revisá la actividad de Mercado Pago antes de cobrar de otra forma.',
  noRegistrable: 'Ese cobro no está asignado para registrarse.',
  sinCaja: 'Esa cuenta no tiene una caja QR elegida.',
  sinPosnet: 'Esa cuenta no tiene un posnet elegido.',
  noEncontrado: 'No se encontró ese cobro.',
  montoGrande: 'El importe a cobrar es demasiado grande.',
})

const ERRORES_DE_TOKEN = Object.freeze({
  sin_conexion: [409, 'Esa cuenta no está conectada con Mercado Pago.'],
  reconectar: [409, 'El permiso de Mercado Pago venció o se quitó. Volvé a conectar la cuenta.'],
  transitorio: [503, 'No se pudo renovar el permiso de Mercado Pago. Probá de nuevo en un rato.'],
})

// ---------------------------------------------------------------------------
// La venta que llega del navegador
// ---------------------------------------------------------------------------
// validarVenta es permisiva con los tipos ("2.0", true, null...): acá se exige
// todo estricto y se arma la copia que se guarda en mp_cobros.venta.
const esNumero = (v) => typeof v === 'number' && Number.isFinite(v)
const centavosExactos = (n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6
const alCentavo = (n) => aCentavos(n) / 100
const esTexto = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max

function normalizarItem(l) {
  if (!l || typeof l !== 'object') return { error: 'Revisá los productos de la venta.' }
  const productId = l.productId ?? null
  if (productId !== null && !esTexto(productId, MAX_ID)) return { error: 'Hay un producto con un identificador inválido.' }
  if (!esTexto(l.name, MAX_TEXTO)) return { error: 'Cada producto tiene que tener un nombre de hasta 200 caracteres.' }
  if (!esNumero(l.precio) || l.precio < 0 || l.precio > MAX_PRECIO || !centavosExactos(l.precio)) {
    return { error: 'Revisá los precios de la venta.' }
  }
  if (!Number.isInteger(l.cantidad) || l.cantidad < 1 || l.cantidad > MAX_CANTIDAD) {
    return { error: 'Revisá las cantidades de la venta.' }
  }
  return { item: { productId, name: l.name.trim(), precio: alCentavo(l.precio), cantidad: l.cantidad } }
}

function normalizarPago(p, cuenta) {
  if (!p || typeof p !== 'object' || !METODOS.some((m) => m.valor === p.metodo)) {
    return { error: 'Cada pago tiene que tener un medio válido.' }
  }
  if (!esNumero(p.monto) || p.monto <= 0 || p.monto > MAX_MONTO || alCentavo(p.monto) <= 0) {
    return { error: 'Cada pago tiene que tener un importe mayor a cero.' }
  }
  if (p.auto !== undefined && typeof p.auto !== 'boolean') return { error: 'Revisá los pagos de la venta.' }
  const auto = p.auto === true
  const cuentaPago = p.cuenta ?? ''
  if (cuentaPago !== '' && !esCuenta(cuentaPago)) return { error: 'Hay un pago con una cuenta inválida.' }
  // El pago que se cobra con Mercado Pago queda en la cuenta del cobro.
  if (auto && cuentaPago !== '' && cuentaPago !== cuenta) {
    return { error: 'El pago con Mercado Pago no corresponde a esa cuenta.' }
  }
  return { pago: { metodo: p.metodo, monto: alCentavo(p.monto), auto, cuenta: auto ? cuenta : cuentaPago } }
}

// -> { cuenta, via, sesionId, dispositivo, venta: { items, ajuste, cliente, pagos } } | { error }
export function normalizarVenta(datos) {
  if (!datos || typeof datos !== 'object') return { error: 'El pedido no se entiende.' }
  const { cuenta, via } = datos
  if (!esCuenta(cuenta)) return { error: 'La cuenta de cobro no es válida.' }
  if (via !== 'qr' && via !== 'point') return { error: 'No se reconoce la forma de cobro.' }

  if (!Array.isArray(datos.items) || datos.items.length < 1 || datos.items.length > MAX_ITEMS) {
    return { error: 'La venta tiene que tener entre 1 y 200 productos.' }
  }
  const items = []
  for (const l of datos.items) {
    const { item, error } = normalizarItem(l)
    if (error) return { error }
    items.push(item)
  }

  const ajuste = datos.ajuste ?? 0
  if (!esNumero(ajuste) || ajuste < -100 || ajuste > 1000) return { error: 'Revisá el ajuste de la venta.' }
  const cliente = datos.cliente ?? ''
  if (typeof cliente !== 'string' || cliente.length > MAX_TEXTO) return { error: 'Revisá el nombre del cliente.' }

  if (!Array.isArray(datos.pagos) || datos.pagos.length < 1 || datos.pagos.length > MAX_PAGOS) {
    return { error: 'Falta indicar cómo se paga la venta.' }
  }
  const pagos = []
  for (const p of datos.pagos) {
    const { pago, error } = normalizarPago(p, cuenta)
    if (error) return { error }
    pagos.push(pago)
  }

  if (!esTexto(datos.sesion_id, MAX_ID)) return { error: 'Falta la sesión de caja de la venta.' }
  if (typeof datos.dispositivo !== 'string' || !ID_DISPOSITIVO.test(datos.dispositivo)) {
    return { error: 'No se reconoce el dispositivo.' }
  }
  return {
    cuenta, via, sesionId: datos.sesion_id, dispositivo: datos.dispositivo,
    venta: { items, ajuste, cliente: cliente.trim(), pagos },
  }
}

// ---------------------------------------------------------------------------
// Lo que ve el navegador: nunca tokens, mp_user_id ni order_id.
// ---------------------------------------------------------------------------
const CAMPOS_COBRO = Object.freeze([
  'id', 'cuenta', 'via', 'monto', 'estado', 'qr_data', 'venta', 'sesion_id', 'dispositivo',
  'registra', 'registrado_en', 'sin_verificar', 'tardio', 'acreditado_en', 'expira_en',
])

export function formaCobro(c) {
  if (!c) return null
  const forma = Object.fromEntries(CAMPOS_COBRO.map((k) => [k, c[k] ?? null]))
  forma.monto = Number(c.monto)
  forma.sin_verificar = c.sin_verificar === true
  forma.tardio = c.tardio === true
  return forma
}

// ---------------------------------------------------------------------------
// Resolvedor
// ---------------------------------------------------------------------------
// deps:
//   repo                 — ver repo.js
//   mp(token, metodo, ruta, { body, idempotencia, headers }) -> { ok, status, data }
//   tokenDeCuenta(cuenta) -> { token, conexion } | { error }
//   confirmarRevocacion(cuenta, token) -> boolean
//   ahora()              — Date
// Cada acción devuelve { status, cobro, aviso?, error?, codigo?, ok? }.
export function crearResolver({
  repo, mp: llamarMp, tokenDeCuenta: tokenDe, confirmarRevocacion: confirmar = async () => false,
  ahora = () => new Date(),
}) {
  const ms = () => ahora().getTime()
  const iso = () => ahora().toISOString()
  const abierto = (c) => ESTADOS_ABIERTOS.includes(c.estado)
  const sinOrder = (c) => c.estado === 'creando' && c.order_id == null
  const cerradoSinPagar = (c) => ['cancelado', 'vencido', 'fallido'].includes(c.estado)
  const vence = (c) => Date.parse(c.expira_en)
  const resultado = (status, cobro, extra = {}) => ({ status, cobro, ...extra })
  const noEncontrado = () => resultado(404, null, { error: MENSAJES.noEncontrado })
  const rutaOrder = (c, resto = '') => `/v1/orders/${encodeURIComponent(c.order_id)}${resto}`

  // decidir(fila) -> cambios | null. Con null no se escribe nada.
  async function cambiar(cobro, decidir) {
    let actual = cobro
    for (let i = 0; i < INTENTOS_CAS; i++) {
      const cambios = decidir(actual)
      if (!cambios) return actual
      const antes = { estado: actual.estado, sin_verificar: actual.sin_verificar, order_id: actual.order_id ?? null }
      const nuevo = await repo.cambiarCobro(actual.id, antes, cambios)
      if (nuevo) return nuevo
      actual = await repo.leerCobro(actual.id)
      if (!actual) throw new Error('El cobro ya no existe')
    }
    throw new Error('El cobro cambió demasiadas veces seguidas')
  }

  // El token es siempre el de la cuenta del cobro, y del mismo usuario de
  // Mercado Pago que lo creó.
  async function sesionDe(c) {
    const s = await tokenDe(c.cuenta)
    // Sin token propio no se le puede preguntar nada: cuenta como que Mercado
    // Pago no respondió.
    if (s.error) {
      const [status, error] = ERRORES_DE_TOKEN[s.error] ?? ERRORES_DE_TOKEN.transitorio
      return { falla: resultado(status, c, { error, codigo: s.error, sinRespuesta: true }) }
    }
    if (!c.mp_user_id || String(s.conexion?.mp_user_id ?? '') !== String(c.mp_user_id)) {
      return { falla: resultado(409, c, { error: MENSAJES.otroUsuario, sinRespuesta: true }) }
    }
    return { s }
  }

  async function pedir(s, c, metodo, ruta, op) {
    const r = await llamarMp(s.token, metodo, ruta, op)
    const revocado = r.status === 401 && await confirmar(c.cuenta, s.token)
    return { r, revocado }
  }

  // `sinRespuesta` (interno, no llega al navegador): Mercado Pago no respondió
  // o no se le pudo preguntar. Es lo único que deja forzar un sin_verificar.
  const fallaMp = (c, revocado) => (revocado
    ? resultado(409, c, { error: ERRORES_DE_TOKEN.reconectar[1], codigo: 'reconectar', sinRespuesta: true })
    : resultado(502, c, { error: MENSAJES.sinRespuesta, sinRespuesta: true }))

  const esDelCobro = (order, c) => !!order && typeof order === 'object' &&
    order.external_reference === c.id &&
    (c.order_id == null || String(order.id) === c.order_id) &&
    (order.user_id == null || String(order.user_id) === String(c.mp_user_id))

  function cambiosPorOrder(c, order) {
    if (c.estado === 'acreditado' || c.estado === 'descartado') return null
    const nuevo = estadoDesdeOrder(order)
    if (nuevo === 'acreditado') {
      if (!ordenCoincide(order, c)) return null
      const base = { estado: 'acreditado', acreditado_en: iso() }
      // Uno registrado sin verificar conserva quién lo registró.
      if (abierto(c) || c.sin_verificar) return { ...base, tardio: false }
      // Ya se había dado por cancelado, vencido o fallido: nadie lo registra solo.
      return { ...base, tardio: true, registra: null, registrado_en: null }
    }
    // Los estados cerrados no cambian entre sí, y 'creando' no tiene order.
    if (!abierto(c) || c.estado === 'creando' || nuevo === c.estado) return null
    return { estado: nuevo }
  }

  async function aplicar(c, order) {
    if (!esDelCobro(order, c)) return resultado(409, c, { error: MENSAJES.noCoincide })
    const final = await cambiar(c, (a) => cambiosPorOrder(a, order))
    const sinAcreditar = final.estado !== 'acreditado' && final.estado !== 'descartado'
    if (estadoDesdeOrder(order) === 'acreditado' && sinAcreditar && !ordenCoincide(order, final)) {
      return resultado(409, final, { error: MENSAJES.noCoincide })
    }
    // Acá figura cerrado pero la order se puede pagar todavía.
    if (cerradoSinPagar(final) && ESTADOS_ABIERTOS.includes(estadoDesdeOrder(order))) {
      return resultado(200, final, { aviso: MENSAJES.ordenViva })
    }
    return resultado(200, final)
  }

  // Anota la order en el cobro (una sola vez). Un 'creando' pasa a 'pendiente'.
  // `renovar`: la order se acaba de crear, así que vence en VIDA_COBRO_MS desde
  // ahora. Una encontrada después (aviso, búsqueda) conserva el vencimiento
  // original y la lista la vuelve a consultar enseguida.
  function vincular(c, order, { renovar = false } = {}) {
    const orderId = String(order.id)
    const qr = typeof order.type_response?.qr_data === 'string' ? order.type_response.qr_data : null
    return cambiar(c, (a) => {
      if (a.order_id != null) return null
      const cambios = { order_id: orderId, qr_data: qr ?? a.qr_data ?? null }
      if (a.estado === 'creando') {
        cambios.estado = 'pendiente'
        if (renovar) cambios.expira_en = new Date(ms() + VIDA_COBRO_MS).toISOString()
      }
      return cambios
    })
  }

  async function consultar(c, s) {
    const { r, revocado } = await pedir(s, c, 'GET', rutaOrder(c))
    if (r.ok && r.data && typeof r.data === 'object') return { order: r.data }
    return { falla: fallaMp(c, revocado) }
  }

  async function consultarYAplicar(c, s) {
    const { order, falla } = await consultar(c, s)
    return falla ?? aplicar(c, order)
  }

  // Pide la order con el mismo cuerpo y la misma clave cada vez.
  // `primero`: el pedido de crear; nada pudo haberse creado antes con esa clave.
  async function pedirOrder(c, s, primero) {
    const body = armarOrder({
      cobroId: c.id, via: c.via, monto: c.monto,
      externalPosId: s.conexion.external_pos_id, terminalId: s.conexion.terminal_id,
    })
    const { r, revocado } = await pedir(s, c, 'POST', '/v1/orders', { body, idempotencia: c.id })
    const order = r.data
    if (r.ok && order && ID_ORDER.test(String(order.id ?? '')) && order.external_reference === c.id) {
      const vinculado = await vincular(c, order, { renovar: true })
      if (vinculado.order_id !== String(order.id)) return resultado(409, vinculado, { error: MENSAJES.noCoincide })
      return aplicar(vinculado, order)
    }
    // Rechazo definitivo: la order no existe. En el primer pedido la clave es
    // nueva, así que ningún 4xx (salvo 408 y 429, que son demoras) pudo crearla.
    // En un reintento solo cuentan los rechazos del pedido en sí: un 401 o un
    // 409 pueden llegar después de que el primer pedido sí la creó.
    const rechazo = r.status >= 400 && r.status < 500 && (primero
      ? ![408, 429].includes(r.status)
      : [400, 404, 422].includes(r.status))
    if (rechazo) {
      const final = await cambiar(c, (a) => (sinOrder(a) ? { estado: 'fallido' } : null))
      return revocado ? fallaMp(final, true) : resultado(502, final, { error: MENSAJES.rechazado + detalleDeRechazo(r.status, r.data) })
    }
    if (revocado) return fallaMp(c, true)
    return primero ? resultado(201, c, { aviso: MENSAJES.sinConfirmar }) : fallaMp(c, false)
  }

  // Busca en Mercado Pago, solo leyendo, la order de un cobro que no la tiene
  // anotada: GET /v1/orders?external_reference=<id>&begin_date&end_date.
  // -> { s, order } | { s, vacia } | { s, noSoportada } | { falla } (no respondió)
  async function buscarOrder(c) {
    const { s, falla } = await sesionDe(c)
    if (falla) return { falla }
    const sinMs = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
    // Desde un poco antes de crearlo (expira_en es la creación más VIDA_COBRO_MS).
    const desde = vence(c) - VIDA_COBRO_MS - 5 * MIN
    const hasta = Math.min(ms(), desde + VENTANA_BUSQUEDA_MS)
    const query = new URLSearchParams({ external_reference: c.id, begin_date: sinMs(desde), end_date: sinMs(hasta) })
    const { r, revocado } = await pedir(s, c, 'GET', `/v1/orders?${query}`)
    if (r.ok) {
      const lista = r.data?.data
      if (!Array.isArray(lista)) return { s, noSoportada: true }
      const propias = lista.filter((o) => o && typeof o === 'object' && ID_ORDER.test(String(o.id ?? '')) &&
        esDelCobro(o, { ...c, order_id: null }))
      if (propias.length) {
        // La referencia es única por order; ante la duda, la que se pagó o la que sigue viva.
        const order = propias.find((o) => estadoDesdeOrder(o) === 'acreditado') ??
          propias.find((o) => ESTADOS_ABIERTOS.includes(estadoDesdeOrder(o))) ?? propias[0]
        return { s, order }
      }
      // Vacía es la respuesta definitiva. Con orders que no son de este cobro,
      // el filtro no se aplicó: no se sabe nada, como antes de buscar.
      return lista.length ? { s, noSoportada: true } : { s, vacia: true }
    }
    const sinRespuesta = revocado || r.status === undefined || r.status >= 500 || [401, 408, 429].includes(r.status)
    return sinRespuesta ? { falla: fallaMp(c, revocado) } : { s, noSoportada: true }
  }

  // Lo encontrado se anota y se acredita solo por la consulta de esa order.
  async function recuperar(c, s, order) {
    const vinculado = await vincular(c, order)
    if (vinculado.order_id !== String(order.id)) return resultado(409, vinculado, { error: MENSAJES.noCoincide })
    return consultarYAplicar(vinculado, s)
  }

  // Un 'creando' sin order pasado expira_en: no se vuelve a pedir (podría
  // aparecer una order nueva en la caja). Primero se busca por la referencia:
  // si aparece se vincula y sigue el camino normal (una order viva no se libera).
  // Si no aparece, o la búsqueda no existe, se libera cuando ya ninguna order
  // suya puede pagarse. Si la búsqueda no responde, se espera hasta el tope.
  async function creandoVencido(c) {
    const b = await buscarOrder(c)
    if (b.order) return recuperar(c, b.s, b.order)
    const espera = b.falla ? LIBERAR_SIN_BUSQUEDA_MS : LIBERAR_CREANDO_MS
    if (ms() > vence(c) + espera) {
      return resultado(200, await cambiar(c, (a) => (sinOrder(a) ? { estado: 'vencido' } : null)))
    }
    return resultado(200, c, { aviso: MENSAJES.sinSaber })
  }

  // Cerrado sin order (rechazado, liberado o forzado sin verificar): solo se
  // puede buscar por la referencia.
  async function cerradoSinOrder(c) {
    const b = await buscarOrder(c)
    if (b.order) return recuperar(c, b.s, b.order)
    if (b.falla) return b.falla
    return resultado(200, c, { aviso: MENSAJES.noEncontradaEnMp })
  }

  async function verificarFila(c) {
    if (c.estado === 'acreditado' || c.estado === 'descartado') return resultado(200, c)
    if (sinOrder(c) && !(ms() < vence(c))) return creandoVencido(c)
    if (c.order_id == null && !sinOrder(c)) return cerradoSinOrder(c)
    const { s, falla } = await sesionDe(c)
    if (falla) return falla
    return sinOrder(c) ? pedirOrder(c, s, false) : consultarYAplicar(c, s)
  }

  async function verificar({ id }) {
    const c = await repo.leerCobro(id)
    return c ? verificarFila(c) : noEncontrado()
  }

  async function cancelarOrder(c, s) {
    // En el posnet, la cancelación con la order ya tomada se pide con este
    // encabezado y se confirma después (202).
    const headers = c.via === 'point' ? { 'x-allow-cancelable-status': 'at_terminal' } : undefined
    const { r, revocado } = await pedir(s, c, 'POST', rutaOrder(c, '/cancel'), {
      idempotencia: crypto.randomUUID(), headers,
    })
    if (r.status === 202) {
      const final = await cambiar(c, (a) => (a.estado === 'pendiente' ? { estado: 'cancelando' } : null))
      return resultado(200, final, { cancelacionPedida: true })
    }
    if (r.ok && esDelCobro(r.data, c)) return aplicar(c, r.data)
    if (revocado) return fallaMp(c, true)
    const respondio = r.ok || (r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 429)
    if (!respondio) return fallaMp(c, false)
    // Se negó (por ejemplo, ya estaba pagada): vale lo que diga la order. Es una
    // negativa explícita: aunque la consulta falle, no cuenta como sin respuesta.
    const final = await consultarYAplicar(c, s)
    if (final.sinRespuesta) return resultado(409, c, { error: MENSAJES.noCancelo })
    if (final.status === 200 && abierto(final.cobro) && final.cobro.estado !== 'cancelando') {
      return resultado(409, final.cobro, { error: MENSAJES.noCancelo })
    }
    return final
  }

  // Un cobro cerrado (cancelado, vencido o fallido) cuya order sigue viva en
  // Mercado Pago: se le pide la cancelación a la order. El cobro no cambia de
  // estado salvo que la order resulte pagada (camino normal, con sus reglas de
  // tardío). Mientras no se confirme que ya no se puede pagar, queda el aviso.
  async function cancelarCerrado(c) {
    const { s, falla } = await sesionDe(c)
    if (falla) return { ...falla, aviso: MENSAJES.ordenViva }
    const { order, falla: sinOrderLeida } = await consultar(c, s)
    if (sinOrderLeida) return { ...sinOrderLeida, aviso: MENSAJES.ordenViva }
    if (!ESTADOS_ABIERTOS.includes(estadoDesdeOrder(order))) return aplicar(c, order)
    const r = await cancelarOrder(c, s)
    const sigueSinPagar = r.cobro && cerradoSinPagar(r.cobro)
    if (sigueSinPagar && !r.aviso && (r.status !== 200 || r.cancelacionPedida)) {
      return { ...r, aviso: MENSAJES.ordenViva }
    }
    return r
  }

  async function cancelar({ id }) {
    const c = await repo.leerCobro(id)
    if (!c) return noEncontrado()
    if (cerradoSinPagar(c) && c.order_id != null) return cancelarCerrado(c)
    if (!abierto(c)) return resultado(200, c)
    if (sinOrder(c) && !(ms() < vence(c))) {
      const r = await creandoVencido(c)
      if (r.cobro?.estado === 'creando') {
        return resultado(409, r.cobro, { error: MENSAJES.sinSaber, sinRespuesta: true })
      }
      // La búsqueda encontró la order y sigue viva: se cancela como cualquier otra.
      if (r.cobro?.order_id == null || !abierto(r.cobro)) return r
      const { s, falla } = await sesionDe(r.cobro)
      return falla ?? cancelarOrder(r.cobro, s)
    }
    const { s, falla } = await sesionDe(c)
    if (falla) return falla
    if (!sinOrder(c)) return cancelarOrder(c, s)
    // Todavía vigente y sin order conocida: repetir el pedido idéntico la
    // devuelve si ya existía; después se cancela.
    const r = await pedirOrder(c, s, false)
    if (!r.cobro || r.cobro.order_id == null || !abierto(r.cobro)) return r
    return cancelarOrder(r.cobro, s)
  }

  // Primero cancela. Si se pagó, queda acreditado; con la cancelación en curso,
  // hay que esperar; si no, queda marcado para que la app lo registre.
  async function sinVerificar({ id }) {
    const c = await repo.leerCobro(id)
    if (!c) return noEncontrado()
    if (c.estado === 'descartado') return resultado(409, c, { error: MENSAJES.descartado })
    if (c.estado === 'acreditado' || c.sin_verificar) return resultado(200, c)
    // Solo se da por cancelado sin confirmación si Mercado Pago no respondió (o
    // no se le pudo preguntar). Si respondió que no, no se cambia nada.
    const cancelacion = abierto(c) ? await cancelar(c) : null
    const puedeForzar = cancelacion?.sinRespuesta === true

    const leido = await repo.leerCobro(id)
    let forzado = false
    const final = await cambiar(leido, (a) => {
      forzado = false
      if (['acreditado', 'descartado', 'cancelando'].includes(a.estado) || a.sin_verificar) return null
      if (abierto(a)) {
        if (!puedeForzar) return null
        forzado = true
        return { estado: 'cancelado', sin_verificar: true }
      }
      return { sin_verificar: true }
    })
    if (final.estado === 'cancelando') return resultado(409, final, { error: MENSAJES.esperarCancelacion })
    if (final.estado === 'descartado') return resultado(409, final, { error: MENSAJES.descartado })
    if (abierto(final)) {
      return resultado(409, final, { error: cancelacion?.error ?? MENSAJES.noCancelo })
    }
    return resultado(200, final, forzado ? { aviso: MENSAJES.avisoSinVerificar } : {})
  }

  async function descartar({ id, dispositivo = null }) {
    const hecho = await repo.descartarCobro(id, dispositivo)
    if (hecho) return resultado(200, hecho)
    const c = await repo.leerCobro(id)
    if (!c) return noEncontrado()
    if (c.estado === 'descartado') return resultado(200, c)
    return resultado(409, c, { error: c.sin_verificar ? MENSAJES.noDescartableSinVerificar : MENSAJES.noDescartable })
  }

  async function tomar({ id, dispositivo, forzar }) {
    return { status: 200, ok: await repo.tomarRegistro(id, dispositivo, forzar === true) }
  }

  const registrable = (c) => c.estado !== 'descartado' && (c.estado === 'acreditado' || c.sin_verificar === true)

  async function registrado({ id }) {
    const hecho = await repo.marcarRegistrado(id, iso())
    if (hecho) return resultado(200, hecho, { ok: true })
    const c = await repo.leerCobro(id)
    if (!c) return noEncontrado()
    // Repetir el aviso de una venta ya registrada no cambia nada.
    if (c.registrado_en && registrable(c)) return resultado(200, c, { ok: true })
    return resultado(409, c, { error: MENSAJES.noRegistrable })
  }

  const visible = (c) => abierto(c) || (c.registrado_en == null && registrable(c))

  async function listar() {
    const cobros = await repo.listarCobrosVisibles()
    const t = ms()
    const revisados = await Promise.all(cobros.map(async (c) => {
      if (!abierto(c) || !(t - vence(c) > REVISAR_EN_LISTA_MS)) return c
      try {
        return (await verificarFila(c)).cobro ?? c
      } catch {
        return c
      }
    }))
    return revisados.filter(visible)
  }

  // Los cobros recientes de un dispositivo en cualquier estado (también
  // registrados y descartados). -> { cobros, desde, ahora }: `desde` es hasta
  // dónde llega la respuesta; de lo creado antes no dice nada.
  async function propios(dispositivo) {
    const ahoraIso = iso()
    const ventana = new Date(ms() - VENTANA_PROPIOS_MS).toISOString()
    const cobros = await repo.listarCobrosDeDispositivo(dispositivo, ventana, LIMITE_PROPIOS)
    const cortada = cobros.length >= LIMITE_PROPIOS
    const desde = cortada ? new Date(cobros[cobros.length - 1].created_at).toISOString() : ventana
    return { cobros, desde, ahora: ahoraIso }
  }

  async function crear(datos) {
    const v = normalizarVenta(datos)
    if (v.error) return resultado(400, null, { error: v.error })
    const { venta } = v
    const { error, monto } = validarVenta({ via: v.via, items: venta.items, ajuste: venta.ajuste, pagos: venta.pagos })
    if (error) return resultado(400, null, { error })
    if (!(monto > 0) || monto > MAX_MONTO) return resultado(400, null, { error: MENSAJES.montoGrande })

    const s = await tokenDe(v.cuenta)
    if (s.error || !s.conexion?.mp_user_id) {
      const codigo = s.error ?? 'sin_conexion'
      const [status, mensaje] = ERRORES_DE_TOKEN[codigo] ?? ERRORES_DE_TOKEN.transitorio
      return resultado(status, null, { error: mensaje, codigo })
    }
    if (v.via === 'qr' && !s.conexion.external_pos_id) return resultado(409, null, { error: MENSAJES.sinCaja })
    if (v.via === 'point' && !s.conexion.terminal_id) return resultado(409, null, { error: MENSAJES.sinPosnet })

    const fila = {
      id: crypto.randomUUID(),
      cuenta: v.cuenta,
      via: v.via,
      monto,
      estado: 'creando',
      mp_user_id: String(s.conexion.mp_user_id),
      venta,
      sesion_id: v.sesionId,
      dispositivo: v.dispositivo,
      expira_en: new Date(ms() + VIDA_COBRO_MS).toISOString(),
      // Del mismo reloj que `propios_desde` y `ahora` de listar.
      created_at: iso(),
    }
    let c = await repo.crearCobro(fila)
    if (!c) {
      // El índice único dice que ya hay uno abierto. Si es un 'creando' viejo
      // que ya se puede liberar, se libera y se prueba una vez más.
      const existente = await repo.leerCobroAbierto(v.cuenta, v.via)
      const liberable = existente && sinOrder(existente) && ms() > vence(existente) + LIBERAR_CREANDO_MS
      if (liberable) {
        const previo = await creandoVencido(existente)
        // Al revisarlo apareció su order: si se pagó, no se cobra de nuevo sin
        // revisarlo; si sigue viva, sigue ocupando el lugar.
        if (previo.cobro?.estado === 'acreditado') {
          return resultado(409, previo.cobro, { error: MENSAJES.previoPagado })
        }
        if (previo.cobro && abierto(previo.cobro)) {
          return resultado(409, previo.cobro, { error: MENSAJES.yaAbierto })
        }
      }
      if (liberable || !existente) c = await repo.crearCobro(fila)
      if (!c) {
        const actual = (await repo.leerCobroAbierto(v.cuenta, v.via)) ?? existente
        return resultado(409, actual, { error: MENSAJES.yaAbierto })
      }
    }
    const r = await pedirOrder(c, s, true)
    return r.status === 200 ? { ...r, status: 201 } : r
  }

  return {
    crear, verificar, cancelar, sinVerificar, descartar, listar, propios, tomar, registrado,
    // Para el aviso.
    verificarFila, vincular, aplicar,
  }
}

// Arma el resolvedor real sobre las dependencias de una función.
function resolverDe(deps, { puedeConfirmar = () => true } = {}) {
  return crearResolver({
    repo: deps.repo,
    mp: (token, metodo, ruta, op = {}) => mp(token, metodo, ruta, { ...op, fetchImpl: deps.fetchImpl ?? fetch }),
    tokenDeCuenta: (cuenta) => tokenDeCuenta(cuenta, deps),
    confirmarRevocacion: async (cuenta, token) => puedeConfirmar() && confirmarRevocacion(cuenta, token, deps),
    ahora: () => deps.ahora ?? new Date(),
  })
}

// ---------------------------------------------------------------------------
// mp-cobros (con sesión)
// ---------------------------------------------------------------------------
const ACCIONES_CON_ID = ['verificar', 'cancelar', 'sin_verificar', 'descartar', 'tomar', 'registrado']
const pedidoInvalido = (error) => ({ status: 400, cuerpo: { error } })

function salida(r) {
  const cuerpo = { cobro: formaCobro(r.cobro) }
  if (r.ok !== undefined) cuerpo.ok = r.ok
  for (const campo of ['aviso', 'error', 'codigo']) if (r[campo]) cuerpo[campo] = r[campo]
  return { status: r.status, cuerpo }
}

// { accion, ... } -> { status, cuerpo }
export async function atenderCobros(cuerpo, deps) {
  const accion = cuerpo?.accion
  const r = resolverDe(deps)
  if (accion === 'listar') {
    const de = cuerpo.dispositivo
    const sin = de === undefined || de === null
    if (!sin && !(typeof de === 'string' && ID_DISPOSITIVO.test(de))) return pedidoInvalido('No se reconoce el dispositivo.')
    // Antes de revisar: si la revisión tarda, la hora informada no se adelanta.
    const hora = (deps.ahora ?? new Date()).toISOString()
    const cobros = (await r.listar()).map(formaCobro)
    // `ahora` va siempre: con eso la app decide si un cobro ya pasó su plazo.
    if (sin) return { status: 200, cuerpo: { cobros, ahora: hora } }
    // Después de revisar los vencidos, así los estados salen al día.
    const p = await r.propios(de)
    return { status: 200, cuerpo: { cobros, propios: p.cobros.map(formaCobro), propios_desde: p.desde, ahora: p.ahora } }
  }
  if (accion === 'crear') return salida(await r.crear(cuerpo))
  if (typeof accion !== 'string' || !ACCIONES_CON_ID.includes(accion)) {
    return pedidoInvalido('No se reconoce lo que se pidió.')
  }

  const { id, dispositivo, forzar } = cuerpo
  if (typeof id !== 'string' || !UUID.test(id)) return pedidoInvalido('El cobro no es válido.')
  const conDispositivo = typeof dispositivo === 'string' && ID_DISPOSITIVO.test(dispositivo)
  const sinDispositivo = dispositivo === undefined || dispositivo === null

  switch (accion) {
    case 'verificar': return salida(await r.verificar({ id }))
    case 'cancelar': return salida(await r.cancelar({ id }))
    case 'sin_verificar': return salida(await r.sinVerificar({ id }))
    case 'descartar':
      if (!conDispositivo && !sinDispositivo) return pedidoInvalido('No se reconoce el dispositivo.')
      return salida(await r.descartar({ id, dispositivo: conDispositivo ? dispositivo : null }))
    case 'tomar': {
      if (!conDispositivo) return pedidoInvalido('No se reconoce el dispositivo.')
      if (forzar !== undefined && typeof forzar !== 'boolean') return pedidoInvalido('El pedido no se entiende.')
      const { ok } = await r.tomar({ id, dispositivo, forzar })
      return { status: 200, cuerpo: { ok } }
    }
    default: // registrado
      if (!conDispositivo) return pedidoInvalido('No se reconoce el dispositivo.')
      return salida(await r.registrado({ id }))
  }
}

// ---------------------------------------------------------------------------
// mp-webhook (sin sesión: vale la firma)
// ---------------------------------------------------------------------------
// data.id es el de la query: es el valor que Mercado Pago firma.
export function avisoFirmado(query, headers, secreto) {
  if (typeof secreto !== 'string' || !secreto) return false
  return firmaValida({
    xSignature: headers.get('x-signature') ?? '',
    xRequestId: headers.get('x-request-id') ?? '',
    dataId: query.get('data.id') ?? '',
    secreto,
  })
}

const AVISO_OK = Object.freeze({ status: 200, cuerpo: { ok: true } })
const AVISO_REINTENTAR = Object.freeze({
  status: 500, cuerpo: { error: 'No se pudo procesar el aviso todavía.' },
})
// Lo que se puede resolver más tarde (Mercado Pago o la base no respondieron, o
// falta reconectar la cuenta) pide el reintento; lo demás se da por recibido.
const respuestaAviso = (r) => (r.status >= 500 || r.codigo === 'transitorio' || r.codigo === 'reconectar'
  ? AVISO_REINTENTAR
  : AVISO_OK)

// { query: URLSearchParams, headers: Headers, cuerpo } -> { status, cuerpo }
// deps: { env, repo, fetchImpl, ahora, reloj? }
export async function atenderWebhook({ query, headers, cuerpo }, deps) {
  if (!avisoFirmado(query, headers, deps.env?.MP_CAJA_WEBHOOK_SECRET)) {
    return { status: 401, cuerpo: { error: 'El aviso no tiene una firma válida.' } }
  }
  const orderId = query.get('data.id')
  const tipo = query.get('type') ?? cuerpo?.type
  if (tipo !== 'order' || !ID_ORDER.test(orderId)) return AVISO_OK

  const reloj = deps.reloj ?? Date.now
  const inicio = reloj()
  const restante = () => LIMITE_AVISO_MS - (reloj() - inicio)
  const r = resolverDe(deps, { puedeConfirmar: () => restante() > PASO_CONFIRMAR_MS })

  const conocido = await deps.repo.leerCobroPorOrder(orderId)
  if (conocido) return respuestaAviso(await r.verificar(conocido))

  // Una order que el cobro todavía no tiene anotada (se perdió la respuesta al
  // crearla). user_id del cuerpo solo elige con qué conexiones preguntar: la
  // order se consulta igual y tiene que ser de un cobro de ese mismo usuario.
  const usuario = String(cuerpo?.user_id ?? '')
  if (!/^\d+$/.test(usuario)) return AVISO_OK
  let reintentar = false
  for (const { cuenta } of await deps.repo.cuentasDeUsuario(usuario)) {
    if (restante() < PASO_AVISO_MS) return AVISO_REINTENTAR
    const s = await tokenDeCuenta(cuenta, deps)
    if (s.error || String(s.conexion.mp_user_id) !== usuario) {
      reintentar ||= s.error === 'transitorio' || s.error === 'reconectar'
      continue
    }
    const g = await mp(s.token, 'GET', `/v1/orders/${encodeURIComponent(orderId)}`, { fetchImpl: deps.fetchImpl ?? fetch })
    if (g.status === 404) continue
    if (!g.ok || !g.data || typeof g.data !== 'object') {
      reintentar = true
      continue
    }
    const order = g.data
    const ref = order.external_reference
    if (typeof ref !== 'string' || !UUID.test(ref) || String(order.id) !== orderId) return AVISO_OK
    const cobro = await deps.repo.leerCobro(ref)
    if (!cobro || String(cobro.mp_user_id) !== usuario) return AVISO_OK
    if (cobro.order_id != null && cobro.order_id !== orderId) return AVISO_OK

    const vinculado = await r.vincular(cobro, order)
    if (vinculado.order_id !== orderId) return AVISO_OK
    // Consultada con el token de la cuenta del cobro: sirve como prueba.
    if (cobro.cuenta === cuenta) return respuestaAviso(await r.aplicar(vinculado, order))
    // Si no, se vuelve a consultar con esa cuenta; sin tiempo, el reintento ya
    // la encuentra por order_id.
    if (restante() < PASO_AVISO_MS) return AVISO_REINTENTAR
    return respuestaAviso(await r.verificar(vinculado))
  }
  return reintentar ? AVISO_REINTENTAR : AVISO_OK
}
