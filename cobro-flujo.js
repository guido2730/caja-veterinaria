// Cobro con Mercado Pago desde la caja: qué hace cada pantalla.
//
// Acá están las decisiones (cuándo se ofrece cobrar, la espera, los avisos de
// plata, los cobros por registrar y el cierre); index.html dibuja y conecta.
// Se carga con un <script> clásico después de cobro-mp.js y queda en
// globalThis.CobroFlujo. No toca el DOM, la base ni la red: todo lo de afuera
// llega como dependencia (test/cobro-flujo.test.mjs).
;(function (raiz) {
  'use strict'

  const CLAVES = Object.freeze({
    pendiente: 'caja_mp_pendiente', // el cobro en espera de este dispositivo (uno)
    avisos: 'caja_mp_avisos', // cobros que todavía se podrían pagar, por id
    sinRegistrar: 'caja_mp_sin_registrar', // última lista de pagados sin registrar
    guardadas: 'caja_mp_ventas_guardadas', // ventas que volvieron con otra cargada
    cuentas: 'caja_mp_cuentas', // cuentas conectadas la última vez que se supo
    soltados: 'caja_mp_soltados', // esperas apartadas o quitadas: no se registran solas
  })
  const ABIERTOS = ['creando', 'pendiente', 'cancelando']
  const PLAZO_MS = 30 * 1000
  const REINTENTO_MS = 30 * 1000
  const REVISAR_AVISO_MS = 30 * 1000
  const LISTA_ACTIVA_MS = 3 * 1000
  const LISTA_PENDIENTE_MS = 15 * 1000
  const LISTA_QUIETA_MS = 60 * 1000
  // Buscar el cobro de una espera sin id baja los propios (pesan): cada 3 s al
  // principio y después cada vez menos seguido, hasta este máximo.
  const PROPIOS_RAPIDO_MS = 30 * 1000
  const PROPIOS_MAXIMO_MS = 30 * 1000
  // El reloj de la pantalla no es exacto: una vuelta apenas adelantada cuenta.
  const HOLGURA_VUELTA_MS = 500
  // Antes de esto no se da por perdido un pedido de crear (ni un "preparando").
  const GRACIA_MS = 60 * 1000
  // Alto: que un cobro apartado no vuelva a ser automático por antigüedad.
  const MAX_SOLTADOS = 500
  // Con internet y nuestro servidor fallando sin parar por una espera este tiempo, se puede quitar.
  const FALLA_SERVIDOR_MS = 10 * 60 * 1000
  // "Sin parar": un hueco más largo que esto entre dos fallas (app cerrada, sin
  // sesión, equipo dormido) empieza la cuenta de nuevo.
  const HUECO_FALLA_MS = 2 * 60 * 1000
  // Holgura entre dos horas del servidor (nunca se comparan con la del dispositivo).
  const MARGEN_SERVIDOR_MS = 60 * 1000
  // Un cobro abierto frena el cierre hasta este rato después de vencer, en hora del servidor.
  const GRACIA_CIERRE_MS = 5 * 60 * 1000
  // Respuestas que dicen que el servidor no puede preguntarle a Mercado Pago.
  const SIN_PERMISO = ['reconectar', 'transitorio']
  // El único aviso del servidor que asegura que la order existe y sigue viva
  // (resolver.js, MENSAJES.ordenViva). Solo ahí "Cancelar" sirve sobre un cerrado.
  const ORDEN_VIVA = /todavía permite pagar este cobro/i

  const TEXTOS = Object.freeze({
    sinInternet: 'Sin internet no se puede cobrar con Mercado Pago.',
    yaHayEspera: 'Ya hay un cobro en espera en este dispositivo. Terminalo antes de crear otro.',
    sinGuardar: 'No se puede guardar el cobro en este dispositivo, así que no se crea.',
    sinLista: 'No se pudieron consultar los cobros anteriores, así que no se creó ninguno. Probá de nuevo o cobrá a mano.',
    noSeCreo: 'No se pudo crear el cobro.',
    sePerdio: 'Se perdió la respuesta al crear el cobro. No vuelvas a cobrar: se está buscando.',
    sinRastro: 'El cobro no aparece. Revisá la actividad de Mercado Pago antes de cobrar de otra forma.',
    noSeComprueba: 'No se puede comprobar qué pasó con el cobro. No vuelvas a cobrar sin revisar la actividad de Mercado Pago.',
    faltaVerificar: 'La venta de este cobro ya está cargada. Falta verificar que no quede nada por pagar o por confirmar en Mercado Pago.',
    sinRespuesta: 'No se pudo consultar el cobro. Se vuelve a intentar.',
    noDescartar: 'No se pudo descartar el cobro. Probá de nuevo.',
    registrando: 'Pago acreditado. Registrando la venta…',
    porRegistrar: 'Pago acreditado. No se registra solo: quedó en "cobros por registrar".',
    apartadoResuelto: 'El cobro que estaba apartado no se registró solo. Mirá qué hacer en la tarjeta de ese cobro, arriba.',
    apartado: 'Este cobro estuvo apartado: no se registra solo. Tocá "Registrar acá" si fue esta venta y no se cobró nada más. Si se cobró de otra forma, tocá "Descartar" y devolvé la plata desde Mercado Pago.',
    apartadoSinVerificar: 'Este cobro estuvo apartado: no se registra solo. Se pidió registrarlo sin verificar y no se puede descartar. Tocá "Registrar acá" para registrar esta venta. Si ya la cargaste de otra forma, registrala igual y anulá la que cargaste de más; si el cliente pagó dos veces, la devolución se hace desde Mercado Pago.',
    enOtro: 'Ese cobro ya figura registrado desde otro dispositivo. La venta aparece cuando sincronice: no la cargues de nuevo.',
    yaEstaba: 'Esa venta ya está registrada. No la cargues de nuevo.',
    descartado: 'El cobro se descartó. La venta quedó guardada aparte: antes de cargarla, fijate que no se haya cobrado.',
    cancelado: 'El cobro se canceló. La venta volvió a quedar sin cobrar.',
    vencido: 'El cobro venció sin pagarse. La venta volvió a quedar sin cobrar.',
    fallido: 'El cobro falló. La venta volvió a quedar sin cobrar.',
    cerrado: 'Ese cobro quedó cerrado sin pago.',
    llegoElPago: 'Llegó el pago de un cobro registrado sin verificar: la venta quedó verificada. Si además se cobró de otra forma, la devolución se hace desde Mercado Pago.',
    esperaSync: 'El pago llegó. Falta que la venta sincronice en este dispositivo para marcarla verificada.',
    cierreSinInternet: 'Sin internet no se puede saber si hay un cobro pendiente en otro dispositivo.',
    cierreSinLista: 'No se pudo consultar si hay un cobro pendiente en otro dispositivo.',
    quitada: 'Se quitó la espera y la venta no volvió a Vender: quedó guardada aparte. El cobro no se canceló y, si se paga, no se registra solo. Antes de cargarla o cobrarla, revisá Ventas (otro dispositivo puede haberla registrado) y la actividad de Mercado Pago.',
  })

  const abierto = (c) => !!c && ABIERTOS.includes(c.estado)
  const registrableEnServidor = (c) => !!c && c.estado !== 'descartado' && !c.registrado_en &&
    (c.estado === 'acreditado' || c.sin_verificar === true)
  // Las dos horas son del servidor. Sin alguna que se entienda, no se da por pasado.
  const pasoElPlazo = (c, ahora) => {
    const vence = Date.parse(c && c.expira_en), hora = Date.parse(ahora)
    return Number.isFinite(vence) && Number.isFinite(hora) && hora >= vence + GRACIA_CIERRE_MS
  }

  // ---------------------------------------------------------------------------
  // Reglas sueltas
  // ---------------------------------------------------------------------------
  // Qué partes del pago se pueden cobrar con Mercado Pago. `cuentas` es el de
  // mp-config 'estado'. La primera parte es "lo que falta"; las demás en cero no van.
  function opcionesAuto(pagos, cuentas, cuentaPorDefecto) {
    if (!cuentas || !Array.isArray(pagos)) return []
    return pagos.flatMap((p, i) => {
      if (!p || (i > 0 && !(p.amount > 0))) return []
      const via = p.method === 'qr' ? 'qr' : p.method === 'tarjeta' ? 'point' : null
      const cuenta = p.account || cuentaPorDefecto
      const c = via && cuentas[cuenta]
      if (!c || !c.conectada || c.reconectar) return []
      if (via === 'qr' ? !c.pos : !c.terminalId) return []
      return [{ i, via, cuenta }]
    })
  }

  const ventaCanonica = (v) => JSON.stringify(v ? [
    (v.items || []).map((l) => [l.productId == null ? null : l.productId, l.name, Number(l.precio), Number(l.cantidad)]),
    Number(v.ajuste) || 0, String(v.cliente || ''),
    (v.pagos || []).map((p) => [p.metodo, Number(p.monto), !!p.auto, p.cuenta || '']),
  ] : null)

  // Si `c` es el cobro de ese pedido de crear: mismo dispositivo, cuenta, vía,
  // caja y venta, y que no existiera antes de pedirlo.
  function coincide(c, pedido) {
    const d = pedido && pedido.datos
    return !!c && !!d && c.dispositivo === d.dispositivo && c.cuenta === d.cuenta && c.via === d.via &&
      c.sesion_id === d.sesion_id && !(pedido.previos || []).includes(c.id) &&
      ventaCanonica(c.venta) === ventaCanonica({ items: d.items, ajuste: d.ajuste, cliente: d.cliente, pagos: d.pagos })
  }

  // El cobro de un pedido entre los propios del dispositivo. Los que ya existían
  // quedan afuera (previos). Si hubiera más de uno: el abierto, el que falta
  // registrar, el ya registrado, el descartado y recién después uno sin pago.
  function buscarCreado(cobros, pedido, yaEsta) {
    const posibles = (cobros || []).filter((c) => coincide(c, pedido))
    return posibles.find(abierto) ||
      posibles.find((c) => registrableEnServidor(c) && !yaEsta(c.id)) ||
      posibles.find((c) => c.registrado_en || yaEsta(c.id)) ||
      posibles.find((c) => c.estado === 'descartado') ||
      posibles[0] || null
  }

  // Los cobros propios que trae 'listar' con dispositivo. Sin ellos (un servidor
  // anterior) es null: "no se puede comprobar", nunca "no hay ninguno".
  function propiosDe(r) {
    const c = r && r.status === 200 ? r.cuerpo : null
    if (!c || !Array.isArray(c.propios) || !Number.isFinite(Date.parse(c.ahora))) return null
    return { cobros: c.propios, desde: Date.parse(c.propios_desde), ahora: c.ahora }
  }

  // Lo que hay que hacer cuando la sincronización no contesta (sync() puede quedar tomada hasta recargar).
  const RECARGAR = 'si sigue igual, recargá la app (cerrala y volvé a abrirla)'

  // Qué decirle a la persona después de registrarCobro. -> { texto, grave }
  function mensajeRegistro(r, cobro) {
    const sinVerificar = !!cobro && cobro.sin_verificar === true && cobro.estado !== 'acreditado'
    // Sin guardar en el dispositivo no se pide recargar: se perdería la venta.
    const sinAvisar = r.avisado !== false ? ''
      : r.trabado && r.guardado !== false ? ` La sincronización con la nube no responde: ${RECARGAR}. No la cargues de nuevo.`
        : ' Falta avisar al servidor: se vuelve a avisar sola. No la cargues de nuevo.'
    const m = (texto, grave = false) => ({ texto, grave })
    if (r.resultado === 'sin_conexion' && r.trabado) {
      return m(`La sincronización con la nube no responde y el registro del cobro no terminó. Se vuelve a intentar; ${RECARGAR}. No cargues esa venta a mano.`, true)
    }
    switch (r.resultado) {
      case 'registrado':
        if (r.guardado === false) {
          return m('⚠ La venta se registró pero no se pudo guardar en este dispositivo. No cierres la app hasta ver "sincronizado" y no la cargues de nuevo.' + sinAvisar, true)
        }
        return m((sinVerificar ? 'Venta registrada sin verificar.' : '✓ Acreditado. Venta registrada.') + sinAvisar, r.avisado === false)
      case 'ya_registrado': return m('Esa venta ya estaba registrada: no se volvió a cargar.' + sinAvisar, !!r.trabado)
      case 'sin_caja': return m('Cobro sin registrar: no hay una caja abierta. Abrí la caja y tocá "Registrar acá".', true)
      case 'sin_permiso': return m('Este dispositivo no puede registrar ese cobro: lo tiene otro dispositivo o ya no se puede registrar. Mirá las ventas antes de cargarlo a mano.', true)
      case 'sin_conexion': return m('Cobro sin registrar: no hay conexión con la nube. Se vuelve a intentar; no lo cargues a mano.', true)
      case 'en_curso': return m('Ese cobro se está registrando en otra pestaña de este dispositivo. Dejala abierta y esperá unos minutos.', true)
      case 'revisar': return m('Hay que revisar el stock y las ventas antes de registrar este cobro. Tocá "Revisar".', true)
      default: return m('No se pudo registrar el cobro' + (r.error ? ': ' + r.error : '.') + ' Probá con "Registrar acá".', true)
    }
  }

  // ---------------------------------------------------------------------------
  // El controlador
  // ---------------------------------------------------------------------------
  // deps:
  //   reglas              CobroMP
  //   servidor(accion, datos)   mp-cobros -> { status, cuerpo } | { red }
  //   config(datos)             mp-config -> lo mismo
  //   registrar(cobro, opts)    registrarCobro
  //   movimientos() / sesiones() / dispositivo()
  //   almacen             localStorage
  //   online() / conSesion() / reloj?() / plazo? (ms)
  //   ticket: { vaciar(), cargar(t) -> false si hay otra venta cargada, igual(t) }
  //   marcarVerificada(cobroId, fecha) -> si cambió algo
  //   cambio({ datos })   algo cambió: volver a dibujar
  function crearFlujo(deps) {
    const reglas = deps.reglas
    const reloj = deps.reloj || (() => Date.now())
    const plazo = deps.plazo || PLAZO_MS
    let estado = null
    let abiertosLista = []
    let ultimaLista = null, pedidoLista = 0, listaAplicada = 0, listando = null
    let cola = Promise.resolve(), enCola = 0, acciones = 0, creando = false, procesando = false
    let intento = null // el último cobrar() frenado o rechazado, para poder adoptar un cobro
    const ocupados = new Set()
    const ultimos = new Map() // id -> último resultado de registrar
    const revisados = new Map() // id -> cuándo se volvió a verificar un aviso
    const mensajes = new Map() // id -> { id, texto, grave }
    const notas = new Map() // id -> error de la última consulta
    const sueltos = {} // lo que no se pudo escribir queda en memoria

    // --- almacenamiento ------------------------------------------------------
    function leer(clave, porDefecto) {
      if (clave in sueltos) return JSON.parse(sueltos[clave])
      try {
        const v = JSON.parse(deps.almacen.getItem(clave))
        return v == null ? porDefecto : v
      } catch (e) {
        return porDefecto
      }
    }
    function escribir(clave, valor) {
      try {
        if (valor === null) deps.almacen.removeItem(clave)
        else deps.almacen.setItem(clave, JSON.stringify(valor))
        delete sueltos[clave]
        return true
      } catch (e) {
        sueltos[clave] = JSON.stringify(valor)
        return false
      }
    }

    const cambio = (que) => { try { deps.cambio(que || {}) } catch (e) { /* dibujar nunca frena un cobro */ } }
    const puede = () => deps.online() && deps.conSesion()
    const yaEsta = (id) => reglas.yaRegistrado(deps.movimientos(), id)
    const decir = (id, texto, grave = false) => { mensajes.delete(id); mensajes.set(id, { id, texto, grave }) }

    async function conPlazo(hacer) {
      let t = null
      try {
        const r = await Promise.race([
          Promise.resolve().then(hacer),
          new Promise((res) => { t = setTimeout(() => res({ red: true, error: 'Sin respuesta.' }), plazo) }),
        ])
        return r && (r.red || typeof r.status === 'number') ? r : { red: true }
      } catch (e) {
        return { red: true, error: e }
      } finally {
        if (t) clearTimeout(t)
      }
    }
    const pedir = (accion, datos) => conPlazo(() => deps.servidor(accion, datos || {}))
    const cobroDe = (r, id) => {
      const c = r && !r.red && r.cuerpo ? r.cuerpo.cobro : null
      return c && (!id || c.id === id) ? c : null
    }
    const textoDe = (r, porDefecto) => (r && r.cuerpo && typeof r.cuerpo.error === 'string' ? r.cuerpo.error : porDefecto)

    // --- la espera guardada --------------------------------------------------
    // Siempre se lee de nuevo: las pestañas de un dispositivo la comparten.
    const pendiente = () => leer(CLAVES.pendiente, null)
    function cambiarPendiente(token, cambios) {
      const rec = pendiente()
      if (!rec || rec.token !== token) return null
      Object.assign(rec, cambios)
      escribir(CLAVES.pendiente, rec)
      return rec
    }
    // Solo quien la saca decide qué pasa con la venta.
    function quitarPendiente(token) {
      const rec = pendiente()
      if (!rec || rec.token !== token) return null
      escribir(CLAVES.pendiente, null)
      return rec
    }

    // --- ventas guardadas ----------------------------------------------------
    const guardadas = () => leer(CLAVES.guardadas, [])
    // `sinCobrar` va solo cuando está probado que no se cobró. Sin la marca
    // (también en lo guardado por una versión anterior) puede estar cobrada.
    function guardarAparte(ticket, total, { sinCobrar = false } = {}) {
      const g = { ticket, total, ts: reloj() }
      if (sinCobrar === true) g.sinCobrar = true
      escribir(CLAVES.guardadas, guardadas().concat([g]))
    }
    // La venta vuelve a Vender; si ahí hay otra, queda guardada sin pisarla.
    function devolverVenta(rec, comoQuedo) {
      if (rec.ticket && !deps.ticket.cargar(rec.ticket)) guardarAparte(rec.ticket, rec.total, comoQuedo)
    }
    function devolver(token, comoQuedo) {
      const rec = quitarPendiente(token)
      if (rec) devolverVenta(rec, comoQuedo)
      return !!rec
    }
    // Estados de un cobro cerrado sin pago.
    const CERRADOS_SIN_PAGO = ['cancelado', 'vencido', 'fallido']
    function cargarGuardada(i) {
      const g = guardadas()
      if (!g[i] || !deps.ticket.cargar(g[i].ticket)) return false
      g.splice(i, 1)
      escribir(CLAVES.guardadas, g)
      cambio({ ticket: true })
      return true
    }
    function quitarGuardada(i) {
      const g = guardadas()
      g.splice(i, 1)
      escribir(CLAVES.guardadas, g)
      cambio()
    }

    // --- avisos de plata -----------------------------------------------------
    const mapaAvisos = () => leer(CLAVES.avisos, {})
    const avisos = () => Object.values(mapaAvisos())
    function ponerAviso(cobro, texto, error) {
      const m = mapaAvisos()
      m[cobro.id] = { id: cobro.id, cobro, texto, error: error && error !== texto ? error : null }
      escribir(CLAVES.avisos, m)
      revisados.set(cobro.id, reloj())
    }
    function errorDeAviso(id, error) {
      const m = mapaAvisos()
      if (!m[id]) return false
      m[id].error = error
      escribir(CLAVES.avisos, m)
      return true
    }
    function quitarAviso(id) {
      const m = mapaAvisos()
      if (!m[id]) return
      delete m[id]
      escribir(CLAVES.avisos, m)
    }
    function descartarAviso(id) {
      quitarAviso(id)
      notas.delete(id)
      cambio()
    }

    // --- pagados sin registrar -----------------------------------------------
    const listaSinRegistrar = () => leer(CLAVES.sinRegistrar, [])
    function guardarSinRegistrar(c) {
      escribir(CLAVES.sinRegistrar, listaSinRegistrar().filter((x) => x.id !== c.id).concat([c]))
    }
    function quitarSinRegistrar(id) {
      const l = listaSinRegistrar()
      if (l.some((x) => x.id === id)) escribir(CLAVES.sinRegistrar, l.filter((x) => x.id !== id))
    }
    // Los que se le ofrecen a la persona: nunca uno que ya está en este dispositivo.
    function porRegistrar() {
      const rec = pendiente()
      return listaSinRegistrar().filter((c) => registrableEnServidor(c) && !yaEsta(c.id) &&
        !(rec && rec.id === c.id) && !quizasDeLaEspera(c, rec))
    }
    function abiertos() {
      const rec = pendiente()
      return abiertosLista.filter((c) => !(rec && (rec.id === c.id || (!rec.id && coincide(c, rec)))))
    }
    function ponerAbierto(c) {
      abiertosLista = abiertosLista.filter((x) => x.id !== c.id).concat([c])
    }
    const quitarAbierto = (id) => { abiertosLista = abiertosLista.filter((x) => x.id !== id) }

    // --- esperas apartadas o quitadas ------------------------------------------
    // Sin id todavía (se perdió la respuesta de crear) se reconocen por la venta.
    // `fijo`: apartada o quitada porque no se podía resolver; adoptarla no la borra.
    const soltados = () => leer(CLAVES.soltados, [])
    const esEse = (s, c) => (s.id ? s.id === c.id : coincide(c, s))
    // -> si quedó guardado en el dispositivo
    function soltar(rec, { fijo = false } = {}) {
      const l = soltados()
      if (rec.id && !(CLAVES.soltados in sueltos) && l.some((s) => s.id === rec.id && (s.fijo || !fijo))) return true
      const nuevo = rec.id ? { id: rec.id } : { id: null, datos: rec.datos, previos: rec.previos || [] }
      if (fijo) nuevo.fijo = true
      return escribir(CLAVES.soltados, l.concat([nuevo]).slice(-MAX_SOLTADOS))
    }
    // Para apartar o quitar: sin poder anotarlo no se hace (al recargar se registraría solo).
    function soltarFijo(rec) {
      if (soltar(rec, { fijo: true })) return true
      delete sueltos[CLAVES.soltados]
      return false
    }
    const fueSoltado = (c) => soltados().some((s) => esEse(s, c))
    const fueApartado = (c) => soltados().some((s) => s.fijo && esEse(s, c))
    // Una espera que estuvo apartada y recién ahora tiene id.
    function anotarApartado(rec) {
      if (rec && rec.huboApartado && rec.id) soltar({ id: rec.id }, { fijo: true })
    }
    // Qué hacer con un cobro por registrar que estuvo apartado; null si es otro.
    const explicacion = (c) => (!fueApartado(c) ? null : c.sin_verificar ? TEXTOS.apartadoSinVerificar : TEXTOS.apartado)
    // Un cobro que se creó después, con la misma venta, no es el que se soltó.
    function noEsElSoltado(id) {
      const l = soltados()
      if (!l.some((s) => !s.id)) return
      escribir(CLAVES.soltados, l.map((s) => (s.id ? s : { ...s, previos: (s.previos || []).concat([id]) })))
    }
    const esAutomatico = (c) => reglas.registroAutomatico(c, deps.dispositivo()) && !fueSoltado(c)

    // --- estado de las cuentas -----------------------------------------------
    const recordadas = () => leer(CLAVES.cuentas, [])
    const conectadasAhora = () => (estado ? Object.keys(estado).filter((k) => estado[k] && estado[k].conectada) : [])
    async function cargarEstado() {
      let nuevo = null
      if (puede()) {
        const r = await conPlazo(() => deps.config({ accion: 'estado' }))
        const cuentas = r.status === 200 && r.cuerpo ? r.cuerpo.cuentas : null
        if (cuentas && typeof cuentas === 'object') nuevo = cuentas
      }
      estado = nuevo
      if (estado) escribir(CLAVES.cuentas, conectadasAhora())
      cambio({ estado: true })
      return !!estado
    }
    const conectada = (k) => (estado ? !!(estado[k] && estado[k].conectada) : recordadas().includes(k))
    const opciones = (pagos, cuentaPorDefecto) => (estado && deps.online() && !pendiente()
      ? opcionesAuto(pagos, estado, cuentaPorDefecto) : [])

    // --- la espera sin id ------------------------------------------------------
    // La espera toma su cobro: desde acá son una sola cosa. -> la espera
    function enlazar(token, c) {
      const rec = cambiarPendiente(token, { id: c.id, cobro: c, fase: 'esperando', falla: false, error: null, sinRastro: false, sinComprobar: false, noEncontrado: false })
      anotarApartado(rec)
      return rec
    }
    // Cuál es el cobro de una espera sin id lo dicen solo los propios del servidor,
    // y solo si antes de crear también los trajo (si no, no se sabe cuáles ya
    // existían). -> la espera ya enlazada, o null
    function enlazarSiEsta(rec, propios) {
      if (!rec || rec.id || rec.fase !== 'creando' || !rec.marca || !propios) return null
      const c = buscarCreado(propios, rec, yaEsta)
      return c ? enlazar(rec.token, c) : null
    }
    // Mientras la espera no sepa cuál es su cobro, uno que podría serlo no se
    // ofrece ni se registra por fuera de ella.
    const quizasDeLaEspera = (c, rec) => !!rec && !rec.id && rec.fase === 'creando' && coincide(c, rec)
    // Si lo que dice una respuesta alcanza para asegurar que el cobro no está:
    // tiene que llegar hasta antes de que se pidiera (todo en hora del servidor).
    const alcanza = (rec, p) => !!p && !!rec.marca && rec.datos.dispositivo === deps.dispositivo() &&
      p.desde + MARGEN_SERVIDOR_MS < Date.parse(rec.marca)

    // La venta de una espera con id ya está vendida: nunca vuelve a Vender.
    const vendida = (rec) => !!rec.id && (yaEsta(rec.id) || !!(rec.cobro && rec.cobro.registrado_en))
    // El cobro queda a la vista hasta que verificar conteste limpio.
    function vigilar(c) {
      if (mapaAvisos()[c.id]) return
      ponerAviso(c, TEXTOS.faltaVerificar, null)
      revisados.delete(c.id)
    }
    function terminarYaCargada(token) {
      const rec = quitarPendiente(token)
      if (!rec) return false
      if (rec.cobro) vigilar(rec.cobro)
      decir(rec.id || rec.token, TEXTOS.yaEstaba, true)
      cambio({ ticket: true, datos: true })
      return true
    }

    // --- lista del servidor --------------------------------------------------
    function aplicarLista(cobros, propios) {
      // En el mismo paso en que se guarda la lista, antes de que nadie la use.
      enlazarSiEsta(pendiente(), propios)
      abiertosLista = cobros.filter(abierto)
      escribir(CLAVES.sinRegistrar, cobros.filter((c) => !abierto(c) && registrableEnServidor(c)))
      for (const c of cobros) {
        if (c.estado === 'acreditado' && !yaEsta(c.id)) quitarAviso(c.id)
      }
    }
    // Queda anotado cuando el servidor muestra que la espera ya pasó su plazo (no
    // vuelve atrás: su hora solo avanza).
    function anotarPlazo(cobros, ahora) {
      const rec = pendiente()
      if (!rec || !rec.id || rec.pasoElPlazo) return
      if (!pasoElPlazo(cobros.find((c) => c.id === rec.id) || rec.cobro, ahora)) return
      cambiarPendiente(rec.token, { pasoElPlazo: true })
      cambio()
    }
    // El espaciado de los pedidos automáticos de una espera sin id. Vive en la
    // página: una espera nueva, o volver a empezar, arranca en 3 s.
    let ritmo = null // { token, desde, ultimo, cada }
    function reanudar() { ritmo = null }
    const ritmoDe = (rec) => {
      if (!ritmo || ritmo.token !== rec.token) ritmo = { token: rec.token, desde: reloj(), ultimo: null, cada: LISTA_ACTIVA_MS }
      return ritmo
    }
    // Sale un pedido con propios.
    function anotarPropios(rec) {
      const r = ritmoDe(rec), ahora = reloj()
      r.ultimo = ahora
      // Con los propios llega la lista entera: no se pide otra en la misma vuelta.
      ultimaLista = ahora
    }
    // Si ahora toca un pedido automático con propios; si toca, queda tomado.
    function tocaPropios(rec) {
      const r = ritmoDe(rec), ahora = reloj()
      const pasado = r.ultimo === null ? Infinity : ahora - r.ultimo
      // Un reloj que va para atrás no puede dejar la búsqueda frenada.
      if (pasado >= 0 && pasado < r.cada - HOLGURA_VUELTA_MS) return false
      if (ahora - r.desde >= PROPIOS_RAPIDO_MS) r.cada = Math.min(r.cada * 2, PROPIOS_MAXIMO_MS)
      anotarPropios(rec)
      return true
    }
    const buscaSuCobro = (rec) => !!rec && !rec.id && rec.fase === 'creando'

    // Una consulta nueva (para decidir algo ahora). -> cobros | null
    // `oir` recibe la respuesta entera.
    // Los cobros propios pesan y el sondeo es constante: se piden solo con
    // `propios` (se va a decidir con ellos) o mientras la espera no tiene id; en
    // ese caso las listas automáticas los traen recién cuando les toca.
    async function listarAhora(oir, { propios = false, automatica = false } = {}) {
      const n = ++pedidoLista
      ultimaLista = reloj()
      const rec = pendiente()
      let conPropios = propios
      if (buscaSuCobro(rec) && !propios) {
        conPropios = !automatica || tocaPropios(rec)
        if (!automatica) anotarPropios(rec)
      }
      const r = await pedir('listar', conPropios ? { dispositivo: deps.dispositivo() } : {})
      if (oir) oir(r)
      const cobros = r.status === 200 && r.cuerpo && Array.isArray(r.cuerpo.cobros) ? r.cuerpo.cobros : null
      // Una respuesta vieja que llega tarde no pisa a una más nueva.
      if (cobros && n > listaAplicada) {
        listaAplicada = n
        const p = propiosDe(r)
        aplicarLista(cobros, p && p.cobros)
        cambio()
      }
      if (cobros) anotarPlazo(cobros, r.cuerpo.ahora)
      return cobros
    }
    // `automatica`: la pide el reloj de la pantalla. Sin eso (al abrir o volver
    // a la app) se consulta todo en el momento.
    function refrescar({ automatica = false } = {}) {
      if (!puede()) return Promise.resolve(null)
      if (!listando) listando = listarAhora(null, { automatica }).finally(() => { listando = null })
      return listando
    }

    // --- registrar -----------------------------------------------------------
    function marcarVerificada(c) {
      if (c.estado !== 'acreditado' || c.sin_verificar !== true) return false
      if (!deps.marcarVerificada(c.id, c.acreditado_en)) return false
      cambio({ datos: true })
      return true
    }
    async function registrar(cobro, op, { silencioso = false } = {}) {
      const id = cobro.id
      // Dos pedidos del mismo cobro se unifican y el segundo pierde sus opciones:
      // con uno en curso no se manda otro.
      if (ocupados.has(id)) return { resultado: 'ocupado' }
      ocupados.add(id)
      guardarSinRegistrar(cobro)
      cambio()
      let r
      try {
        r = await deps.registrar(cobro, op || {})
      } catch (e) {
        r = { resultado: 'error', error: String((e && e.message) || e) }
      }
      ultimos.set(id, { ...r, ts: reloj() })
      notas.delete(id)
      const hecho = r.resultado === 'registrado' || r.resultado === 'ya_registrado'
      if (hecho) marcarVerificada(cobro)
      if (hecho && r.avisado !== false) quitarSinRegistrar(id)
      // Una lista vieja que llegó mientras tanto no puede hacerlo desaparecer.
      else guardarSinRegistrar(cobro)
      if (silencioso && r.resultado === 'ya_registrado' && r.avisado !== false) mensajes.delete(id)
      else decir(id, mensajeRegistro(r, cobro).texto, mensajeRegistro(r, cobro).grave)
      // Pago acreditado y venta registrada en este dispositivo: cartel de pago recibido.
      if (r.resultado === 'registrado' && r.guardado !== false && cobro.estado === 'acreditado' && deps.exito) {
        try { deps.exito(cobro, r) } catch (e) { /* el cartel no puede frenar el registro */ }
      }
      ocupados.delete(id)
      cambio({ datos: true })
      return r
    }
    const buscar = (id) => listaSinRegistrar().find((c) => c.id === id) || null
    function registrarAca(id) {
      const c = buscar(id)
      return c ? registrar(c, { forzar: true }) : Promise.resolve({ resultado: 'error', error: 'Ese cobro ya no está.' })
    }
    // Solo con la marca que la persona tenía delante cuando confirmó.
    function confirmarRevisado(id, marca) {
      if (ocupados.has(id)) return Promise.resolve({ resultado: 'ocupado' })
      const c = buscar(id)
      if (!c || typeof marca !== 'number' || !Number.isFinite(marca)) {
        return Promise.resolve({ resultado: 'error', error: 'No hay nada para confirmar.' })
      }
      return registrar(c, { forzar: true, revisado: marca })
    }
    function puedeReintentar(id) {
      const u = ultimos.get(id)
      if (!u) return true
      const reintentable = ['sin_conexion', 'en_curso', 'sin_caja'].includes(u.resultado) ||
        (['registrado', 'ya_registrado'].includes(u.resultado) && u.avisado === false)
      return reintentable && reloj() - u.ts >= REINTENTO_MS
    }
    // Los que se registran solos, y los que ya están acá y falta avisar.
    async function procesar() {
      if (procesando || !puede()) return
      procesando = true
      try {
        for (const c of listaSinRegistrar()) {
          const rec = pendiente()
          if ((rec && rec.id === c.id) || quizasDeLaEspera(c, rec) || !registrableEnServidor(c) || ocupados.has(c.id)) continue
          const ya = yaEsta(c.id)
          if (!ya && (!esAutomatico(c) || !reglas.sesionDestino(deps.sesiones(), c.sesion_id))) continue
          if (puedeReintentar(c.id)) await registrar(c, {}, { silencioso: true })
        }
      } finally {
        procesando = false
      }
    }
    async function descartar(id) {
      const c = buscar(id)
      if (!c || c.sin_verificar || yaEsta(id) || ocupados.has(id)) return false
      ocupados.add(id)
      cambio()
      const r = await pedir('descartar', { id, dispositivo: deps.dispositivo() })
      const hecho = r.status === 200
      if (hecho) {
        quitarSinRegistrar(id)
        quitarAviso(id)
        mensajes.delete(id)
        notas.delete(id)
      } else notas.set(id, textoDe(r, TEXTOS.noDescartar))
      ocupados.delete(id)
      cambio()
      return hecho
    }

    // --- la espera -----------------------------------------------------------
    // Todo lo que toca la espera va en fila: nunca dos pedidos a la vez.
    function enSerie(fn, { deUsuario = false } = {}) {
      enCola++
      if (deUsuario) { acciones++; cambio() }
      const p = cola.then(fn)
      cola = p.then(() => {}, () => {})
      return p.finally(() => {
        enCola--
        if (deUsuario) { acciones--; cambio() }
      })
    }

    // El pago entró: la venta deja la espera y se registra (o queda por registrar).
    async function resolverPagado(token, c) {
      guardarSinRegistrar(c)
      const sacada = quitarPendiente(token)
      if (!sacada) return
      // Apartada alguna vez: la venta quizás ya se cobró de otra forma. La decide una persona.
      anotarApartado({ ...sacada, id: c.id })
      if (!esAutomatico(c)) {
        decir(c.id, fueApartado(c) ? TEXTOS.apartadoResuelto : TEXTOS.porRegistrar, true)
        cambio()
        return
      }
      decir(c.id, TEXTOS.registrando)
      // Con otro pedido de ese cobro en curso, se registra en la vuelta siguiente.
      if ((await registrar(c, {})).resultado === 'ocupado') { mensajes.delete(c.id); cambio() }
    }

    // Desde cuándo nuestro servidor viene fallando con esta espera (queda guardado).
    // Fallar es contestar 404 sin cobro o 5xx. Una respuesta buena, o quedarse sin
    // red (se corta la continuidad), empieza la cuenta de nuevo.
    function anotarServidor(token, r) {
      const rec = pendiente()
      if (!rec || rec.token !== token) return
      const c = r.red ? null : cobroDe(r, rec.id)
      const falla = !r.red && (r.status >= 500 || (r.status === 404 && !c))
      if (falla) {
        const ahora = reloj()
        const seguida = rec.falloDesde != null && falloReciente(rec, ahora)
        cambiarPendiente(token, { falloDesde: seguida ? rec.falloDesde : ahora, ultimoFallo: ahora })
      } else if ((r.red || r.status < 300 || c) && rec.falloDesde != null) olvidarFallas(token)
    }
    const falloReciente = (rec, ahora) => rec.ultimoFallo != null && ahora >= rec.ultimoFallo &&
      ahora - rec.ultimoFallo <= HUECO_FALLA_MS
    const olvidarFallas = (token) => cambiarPendiente(token, { falloDesde: null, ultimoFallo: null })

    async function aplicarEnEspera(token, r) {
      const rec = pendiente()
      if (!rec || rec.token !== token) return
      anotarServidor(token, r)
      const c = cobroDe(r, rec.id)
      if (!c) {
        const deLaFuncion = !!(r.cuerpo && typeof r.cuerpo.error === 'string')
        cambiarPendiente(token, {
          falla: true, aviso: null, error: textoDe(r, TEXTOS.sinRespuesta),
          noEncontrado: r.status === 404 && deLaFuncion, codigo: (r.cuerpo && r.cuerpo.codigo) || null,
        })
        cambio()
        return
      }
      const aviso = r.cuerpo.aviso || null
      const error = r.cuerpo.error || null
      if (c.estado !== 'descartado' && (c.registrado_en || yaEsta(c.id))) {
        if (!quitarPendiente(token)) return
        // Ya cargada y sin avisar al servidor: procesar() le avisa.
        if (registrableEnServidor(c)) guardarSinRegistrar(c)
        else quitarSinRegistrar(c.id)
        if (yaEsta(c.id)) marcarVerificada(c)
        // Que la venta ya esté no quita el aviso de que el cobro quizás se pueda pagar.
        if (c.estado !== 'acreditado' && !abierto(c) && (aviso || error)) ponerAviso(c, aviso || error, error)
        decir(c.id, yaEsta(c.id) ? TEXTOS.yaEstaba : TEXTOS.enOtro, true)
        cambio({ datos: true })
        return
      }
      if (registrableEnServidor(c)) {
        if (c.estado !== 'acreditado' && (aviso || error)) ponerAviso(c, aviso || error, error)
        await resolverPagado(token, c)
        return
      }
      if (c.estado === 'descartado') {
        const sacada = quitarPendiente(token)
        if (!sacada) return
        guardarAparte(sacada.ticket, sacada.total)
        decir(c.id, TEXTOS.descartado, true)
        cambio({ ticket: true })
        return
      }
      if (!abierto(c)) {
        const sacada = quitarPendiente(token)
        if (!sacada) return
        // Cerrado pero quizás se pueda pagar todavía: queda a la vista.
        if (aviso || error) ponerAviso(c, aviso || error, error)
        quitarAbierto(c.id)
        decir(c.id, TEXTOS[c.estado] || TEXTOS.cerrado, !!(aviso || error))
        // Probado solo si el servidor lo confirma sin reparos.
        devolverVenta(sacada, { sinCobrar: r.status < 300 && !aviso && !error && CERRADOS_SIN_PAGO.includes(c.estado) })
        cambio({ ticket: true })
        return
      }
      cambiarPendiente(token, {
        fase: 'esperando', id: c.id, cobro: c, aviso: aviso || (c.estado === 'creando' ? rec.aviso || null : null), error,
        noEncontrado: false, sinRastro: false, sinComprobar: false, falla: r.status >= 500 || !!r.cuerpo.codigo,
        codigo: r.cuerpo.codigo || null,
      })
      cambio()
    }

    // La espera recién enlazada con lo que trajo la lista. Un cerrado sin verificar
    // se verifica: la lista no trae el aviso de que quizás se pueda pagar.
    // Ya registrado según el servidor o ya cargado acá: la venta está vendida.
    const dadoPorRegistrado = (c) => c.estado !== 'descartado' && (!!c.registrado_en || yaEsta(c.id))
    async function resolverEnlazado(token, c) {
      const hecho = dadoPorRegistrado(c)
      // Vendida: la espera termina ya, y si quedó sin verificar el cobro se sigue mirando.
      if (hecho && c.estado !== 'acreditado' && c.sin_verificar) vigilar(c)
      if (hecho || abierto(c) || c.estado === 'acreditado') await aplicarEnEspera(token, { status: 200, cuerpo: { cobro: c } })
      else await consultarEspera(token, 'verificar')
    }
    const esEsta = (token) => { const r = pendiente(); return r && r.token === token ? r : null }
    // Pide la lista para la espera. -> { cobros | null, p: sus propios | null }
    async function listarParaEspera(token) {
      let respuesta = null
      const cobros = await listarAhora((r) => { respuesta = r; anotarServidor(token, r) }, { propios: true })
      return { cobros, p: cobros ? propiosDe(respuesta) : null }
    }
    // Busca el cobro de una espera sin id y, si está, lo resuelve.
    // -> { cobros, p, rec } con la espera como quedó antes de resolver
    async function buscarElDeLaEspera(token) {
      const { cobros, p } = await listarParaEspera(token)
      let rec = esEsta(token)
      if (rec && !rec.id && p) rec = enlazarSiEsta(rec, p.cobros) || rec // por si esa lista llegó tarde
      if (rec && rec.id) {
        const delServidor = (p && p.cobros.find((x) => x.id === rec.id)) || (cobros && cobros.find((x) => x.id === rec.id))
        await resolverEnlazado(token, delServidor || rec.cobro)
      }
      return { cobros, p, rec }
    }

    // Sin id: se perdió la respuesta de crear. No se vuelve a crear.
    async function recuperar(token) {
      const { cobros, p, rec } = await buscarElDeLaEspera(token)
      if (!rec || rec.id) return
      const comprobado = alcanza(rec, p)
      const sinRastro = comprobado && reloj() - rec.ts >= GRACIA_MS
      const error = sinRastro ? TEXTOS.sinRastro : cobros && !comprobado ? TEXTOS.noSeComprueba : TEXTOS.sePerdio
      cambiarPendiente(token, { falla: true, sinRastro, sinComprobar: !comprobado, error })
      cambio()
    }

    // Cancelar un cobro que ya estaba cerrado no busca su order y contesta como si
    // estuviera todo bien: si volvió cerrado sin verificar y sin aviso, se verifica.
    async function pedirCancelar(id) {
      const r = await pedir('cancelar', { id })
      const c = cobroDe(r, id)
      if (!c || r.status !== 200 || r.cuerpo.aviso || abierto(c) || c.estado === 'acreditado' || c.sin_verificar !== true) return r
      const v = await pedir('verificar', { id })
      return cobroDe(v, id) ? v : { status: 502, cuerpo: { cobro: c, error: textoDe(v, TEXTOS.sinRespuesta) } }
    }
    async function consultarEspera(token, accion) {
      const id = pendiente().id
      const r = accion === 'cancelar' ? await pedirCancelar(id) : await pedir(accion, { id })
      await aplicarEnEspera(token, r)
      // La negativa a un botón queda a la vista: la consulta siguiente no la borra.
      if (accion !== 'verificar' && r.cuerpo && r.cuerpo.error && cambiarPendiente(token, { errorAccion: r.cuerpo.error })) cambio()
    }
    // Un botón de la espera.
    function accionEspera(accion) {
      return enSerie(async () => {
        const rec = pendiente()
        if (!rec || rec.fase === 'preparando') return
        if (rec.errorAccion) cambiarPendiente(rec.token, { errorAccion: null })
        if (!rec.id) {
          if (accion === 'verificar') await recuperar(rec.token)
          return
        }
        await consultarEspera(rec.token, accion)
      }, { deUsuario: true })
    }
    function sondear() {
      if (enCola) return Promise.resolve()
      const rec = pendiente()
      if (!rec) return Promise.resolve()
      if (rec.fase === 'preparando') {
        // La app se cerró antes de pedir el cobro: nunca se pidió.
        if (!creando && reloj() - rec.ts >= GRACIA_MS && devolver(rec.token, { sinCobrar: true })) cambio({ ticket: true })
        return Promise.resolve()
      }
      if (!deps.online() && rec.falloDesde != null) { olvidarFallas(rec.token); cambio() }
      if (!puede()) { reanudar(); return Promise.resolve() }
      if (!rec.id && !tocaPropios(rec)) return Promise.resolve()
      return enSerie(async () => {
        const r = pendiente()
        if (!r || r.token !== rec.token) return
        if (!r.id) { await recuperar(r.token); return }
        // Pagado o registrado según la lista de la que se tomó: no hace falta preguntar de nuevo.
        if (r.cobro && (r.cobro.estado === 'acreditado' || (r.cobro.registrado_en && r.cobro.estado !== 'descartado'))) {
          await resolverEnlazado(r.token, r.cobro)
          return
        }
        if (r.cobro && r.cobro.estado === 'creando') {
          // Verificar un 'creando' repite el pedido de la order: solo, se lee.
          let respuesta = null
          const cobros = await listarAhora((x) => { respuesta = x })
          if (!cobros) { anotarServidor(r.token, respuesta); cambiarPendiente(r.token, { falla: true, error: TEXTOS.sinRespuesta }); cambio(); return }
          const c = cobros.find((x) => x.id === r.id)
          // Solo cuenta como buena si trae el cobro: si no, decide el verificar de abajo.
          if (c && c.estado === 'creando') { anotarServidor(r.token, respuesta); cambiarPendiente(r.token, { falla: false, cobro: c }); cambio(); return }
          if (c) { await resolverEnlazado(r.token, c); return }
        }
        if (pendiente() && pendiente().token === r.token) await consultarEspera(r.token, 'verificar')
      })
    }

    // Dejar la espera a un lado para atender otras ventas: solo cuando algo no anda
    // (no se puede consultar, Mercado Pago se negó o no confirmó). Así la
    // integración nunca deja al mostrador sin poder cobrar a mano. Un cobro que se
    // apartó alguna vez no se registra solo nunca más.
    function puedeApartar() {
      const rec = pendiente()
      if (!rec || rec.apartado || rec.fase === 'preparando') return false
      const estadoCobro = rec.cobro && rec.cobro.estado
      return !!(rec.falla || rec.error || rec.errorAccion || estadoCobro === 'creando' || estadoCobro === 'cancelando') || !deps.online()
    }
    function apartar() {
      const rec = pendiente()
      if (!puedeApartar() || !soltarFijo(rec)) return false
      cambiarPendiente(rec.token, { apartado: true, huboApartado: true })
      cambio()
      return true
    }
    function volver() {
      const rec = pendiente()
      if (!rec) return
      cambiarPendiente(rec.token, { apartado: false })
      cambio()
    }
    const esperaVisible = () => { const r = pendiente(); return !!r && !r.apartado }
    // "Volver a la venta": quitar una espera cuyo cobro no existe. Solo con una
    // respuesta nueva del servidor que lo asegure (propios que alcanza y sin ese
    // cobro) y sin esa venta cargada. Si después igual aparece pagado, no se
    // registra solo. -> Promise<boolean> (true solo si la venta volvió)
    function noSePudoComprobar(token) {
      if (cambiarPendiente(token, { sinComprobar: true })) cambio()
      return false
    }
    // Para una espera con id que el servidor dijo no conocer.
    async function confirmarQueNoEsta(token) {
      const { cobros, p } = await listarParaEspera(token)
      const rec = esEsta(token)
      if (!rec) return false
      if (!cobros || !p || rec.datos.dispositivo !== deps.dispositivo()) return noSePudoComprobar(token)
      const suyo = p.cobros.find((c) => c.id === rec.id)
      if (!suyo) return true
      await resolverEnlazado(token, suyo)
      return false
    }
    function abandonar() {
      const inicial = pendiente()
      if (!inicial || !(inicial.sinRastro || inicial.noEncontrado)) return Promise.resolve(false)
      const { token } = inicial
      return enSerie(async () => {
        let rec = esEsta(token)
        if (!rec) return false
        if (!puede()) return noSePudoComprobar(token)
        if (!rec.id) {
          const b = await buscarElDeLaEspera(token)
          if (!b.rec || b.rec.id) return false // lo tomó: se resuelve como cualquier cobro
          if (!alcanza(b.rec, b.p)) return noSePudoComprobar(token)
        } else if (!(await confirmarQueNoEsta(token))) return false
        rec = esEsta(token)
        if (!rec) return false
        if (vendida(rec)) { terminarYaCargada(token); return false }
        soltar(rec)
        if (!devolver(token)) return false
        cambio({ ticket: true })
        return true
      }, { deUsuario: true })
    }

    // Cuando no se puede comprobar, la espera se quita SIN devolver la venta: nadie
    // puede asegurar que no esté vendida. El cobro no se registra solo nunca.
    function puedeQuitarSinVenta() {
      const rec = pendiente()
      if (!rec || rec.fase === 'preparando') return false
      return ((!rec.id && rec.fase === 'creando') || !!rec.noEncontrado) && (!deps.online() || rec.sinComprobar === true)
    }
    function quitarSinVenta() {
      const rec = pendiente()
      if (!puedeQuitarSinVenta()) return false
      if (vendida(rec)) { terminarYaCargada(rec.token); return false }
      if (!soltarFijo(rec) || !quitarPendiente(rec.token)) return false
      const d = rec.datos
      const cual = [d.cliente, (d.items || []).map((i) => `${i.cantidad}× ${i.name}`).join(', '), `$${rec.monto}`].filter(Boolean).join(' · ')
      decir(rec.id || rec.token, `Se quitó la espera sin devolver la venta (${cual}). Antes de volver a cobrarle a ese cliente, revisá Ventas y la actividad de Mercado Pago.`, true)
      cambio({ ticket: true })
      return true
    }

    // Nuestro servidor dejó de atender esta espera (las funciones no están, fallan
    // siempre, o ya pasó el plazo y no puede preguntarle a Mercado Pago): se puede
    // quitar para no trabar la caja ni su cierre.
    function puedeQuitar() {
      const rec = pendiente()
      // Solo con id: una sin id no se puede comprobar (ver quitarSinVenta).
      if (!rec || !rec.id || !deps.online()) return false
      if (rec.pasoElPlazo && SIN_PERMISO.includes(rec.codigo)) return true
      // 10 minutos entre la primera y la última falla seguida, y la última reciente.
      return rec.falloDesde != null && falloReciente(rec, reloj()) &&
        rec.ultimoFallo - rec.falloDesde >= FALLA_SERVIDOR_MS
    }
    // Antes de soltarla se pregunta una vez más. La venta nunca vuelve sola a
    // Vender: otro dispositivo puede haberla registrado o el cliente pagarla.
    // -> Promise<boolean> (true solo si la venta quedó guardada aparte)
    function quitarEspera() {
      if (!puedeQuitar()) return Promise.resolve(false)
      const { token } = pendiente()
      return enSerie(async () => {
        if (!esEsta(token)) return false
        const { cobros, p } = puede() ? await listarParaEspera(token) : { cobros: null, p: null }
        const rec = esEsta(token)
        if (!rec) return false
        const suyo = (p && p.cobros.find((c) => c.id === rec.id)) || (cobros && cobros.find((c) => c.id === rec.id)) || null
        if (suyo && dadoPorRegistrado(suyo)) { await resolverEnlazado(token, suyo); return false }
        if (vendida(rec)) { terminarYaCargada(token); return false }
        if (!soltarFijo(rec)) return false
        // Pagado o para registrar: queda "por registrar", como cualquier apartado.
        if (suyo && registrableEnServidor(suyo)) {
          cambiarPendiente(token, { huboApartado: true })
          if (suyo.estado !== 'acreditado') vigilar(suyo)
          await aplicarEnEspera(token, { status: 200, cuerpo: { cobro: suyo } })
          return false
        }
        const sacada = quitarPendiente(token)
        if (!sacada) return false
        guardarAparte(sacada.ticket, sacada.total)
        // Sin respuesta, lo último que se sabía: el cobro sigue a la vista.
        const visto = suyo || (cobros ? null : sacada.cobro)
        if (abierto(visto)) ponerAbierto(visto)
        decir(sacada.id, TEXTOS.quitada, true)
        cambio({ ticket: true })
        return true
      }, { deUsuario: true })
    }

    // --- crear ---------------------------------------------------------------
    function frenosPara(datos, cobros, otraVenta) {
      const mismos = (c) => c.cuenta === datos.cuenta && c.via === datos.via && !otraVenta.includes(c.id)
      const pagados = cobros.filter((c) => !abierto(c) && registrableEnServidor(c) && !yaEsta(c.id) && mismos(c))
      const conAviso = avisos().map((a) => a.cobro).filter((c) => mismos(c) && !pagados.some((p) => p.id === c.id))
      return pagados.concat(conAviso)
    }
    function recordarIntento(rec, candidatos) {
      const c = candidatos.find((x) => (abierto(x) || registrableEnServidor(x)) && !yaEsta(x.id) && coincide(x, { datos: rec.datos }))
      intento = c ? { cobro: c, datos: rec.datos, total: rec.total, monto: rec.monto, ticket: rec.ticket, qrImagen: rec.qrImagen } : null
      return c ? c.id : null
    }
    // "Es esta venta": el cobro que ya existe pasa a ser la espera del ticket cargado.
    function adoptar(id) {
      if (!intento || intento.cobro.id !== id || pendiente() || !deps.ticket.igual(intento.ticket)) return false
      const { cobro, ...resto } = intento
      const rec = { ...resto, token: nuevoToken(), fase: 'esperando', id, cobro, ts: reloj(), previos: [] }
      if (!escribir(CLAVES.pendiente, rec)) { delete sueltos[CLAVES.pendiente]; return false }
      escribir(CLAVES.soltados, soltados().filter((s) => s.fijo || !esEse(s, cobro)))
      intento = null
      deps.ticket.vaciar()
      cambio({ ticket: true })
      return true
    }

    const nuevoToken = () => reloj().toString(36) + Math.random().toString(36).slice(2, 10)

    // -> { tipo: 'esperando' | 'resuelto' | 'buscando' }
    //  | { tipo: 'frenado', cobros, adoptable } | { tipo: 'existente', cobro, error, adoptable }
    //  | { tipo: 'error', error, codigo? } | { tipo: 'ocupado', error }
    async function cobrar({ datos, total, monto, ticket, qrImagen = null, otraVenta = [] }) {
      if (creando || pendiente()) return { tipo: 'ocupado', error: TEXTOS.yaHayEspera }
      if (!puede()) return { tipo: 'error', error: TEXTOS.sinInternet }
      const rec = { token: nuevoToken(), fase: 'preparando', id: null, cobro: null, datos, total, monto, ticket, qrImagen, ts: reloj(), previos: [] }
      if (!escribir(CLAVES.pendiente, rec)) {
        delete sueltos[CLAVES.pendiente]
        return { tipo: 'error', error: TEXTOS.sinGuardar }
      }
      creando = true
      intento = null
      for (const [id, m] of mensajes) if (!m.grave) mensajes.delete(id)
      // La venta queda en la espera: nada la puede cambiar mientras tanto.
      deps.ticket.vaciar()
      try {
        return await enSerie(() => pedirCobro(rec, otraVenta))
      } finally {
        creando = false
        cambio({ ticket: true })
      }
    }
    async function pedirCobro(rec, otraVenta) {
      cambio({ ticket: true })
      const { token, datos } = rec
      let previa = null
      const cobros = await listarAhora((r) => { previa = r }, { propios: true })
      if (!cobros) { devolver(token, { sinCobrar: true }); return { tipo: 'error', error: TEXTOS.sinLista } }
      const frenos = frenosPara(datos, cobros, otraVenta)
      if (frenos.length) {
        const adoptable = recordarIntento(rec, frenos)
        devolver(token)
        return { tipo: 'frenado', cobros: frenos, adoptable }
      }
      // Lo que ya existía antes de pedirlo, y la hora del servidor en ese momento.
      // Sin sus propios, `marca` queda vacía y una respuesta perdida no se puede comprobar.
      const p = propiosDe(previa)
      const previos = [...new Set(cobros.concat(p ? p.cobros : []).map((c) => c.id))]
      const listo = cambiarPendiente(token, { fase: 'creando', previos, marca: p ? p.ahora : null, ts: reloj() })
      if (!listo) return { tipo: 'ocupado', error: TEXTOS.yaHayEspera }
      cambio()
      const r = await pedir('crear', datos)
      const c = cobroDe(r)
      if ((r.status === 200 || r.status === 201) && c && c.id) {
        const actual = cambiarPendiente(token, { id: c.id, cobro: c, fase: 'esperando' })
        // Apartada mientras se creaba: este mismo cobro es el apartado.
        if (actual && actual.huboApartado) anotarApartado(actual)
        else if (actual) noEsElSoltado(c.id)
        await aplicarEnEspera(token, r)
        return { tipo: pendiente() ? 'esperando' : 'resuelto' }
      }
      // Rechazos que aseguran que no quedó ningún cobro nuevo.
      const noSeCreo = !r.red && ((r.status >= 400 && r.status < 500 && r.status !== 408) ||
        (r.status === 503 && !!(r.cuerpo && r.cuerpo.codigo)) || (r.status === 502 && !!c && c.estado === 'fallido'))
      if (noSeCreo) {
        const error = textoDe(r, TEXTOS.noSeCreo)
        const codigo = (r.cuerpo && r.cuerpo.codigo) || undefined
        if (c && (abierto(c) || registrableEnServidor(c))) {
          if (abierto(c)) ponerAbierto(c)
          else guardarSinRegistrar(c)
          const adoptable = recordarIntento(rec, [c])
          devolver(token)
          return { tipo: 'existente', cobro: c, error, adoptable }
        }
        // Un rechazo que trae un cobro ya registrado o descartado no prueba nada.
        devolver(token, { sinCobrar: !c || (CERRADOS_SIN_PAGO.includes(c.estado) && !c.registrado_en) })
        return { tipo: 'error', error, codigo }
      }
      cambiarPendiente(token, { falla: true, error: TEXTOS.sePerdio })
      reanudar() // el espaciado se cuenta desde que se perdió la respuesta
      await recuperar(token)
      const queda = pendiente()
      return { tipo: !queda ? 'resuelto' : queda.id ? 'esperando' : 'buscando' }
    }

    // --- cobros que no son la espera ------------------------------------------
    function aplicarSuelto(id, r) {
      const c = cobroDe(r, id)
      if (!c) {
        const texto = textoDe(r, TEXTOS.sinRespuesta)
        if (!errorDeAviso(id, texto)) notas.set(id, texto)
        return
      }
      const aviso = r.cuerpo.aviso || null
      const error = r.cuerpo.error || null
      notas.delete(id)
      if (c.estado === 'acreditado') {
        quitarAbierto(id)
        if (yaEsta(id)) {
          if (marcarVerificada(c)) decir(id, TEXTOS.llegoElPago, true)
          quitarAviso(id)
          if (!c.registrado_en) guardarSinRegistrar(c)
          else quitarSinRegistrar(id)
        } else if (!c.registrado_en) {
          quitarAviso(id)
          guardarSinRegistrar(c)
        } else if (c.sin_verificar && mapaAvisos()[id]) {
          // Se registró en otro dispositivo y todavía no llegó acá.
          ponerAviso(c, TEXTOS.esperaSync, null)
        } else {
          quitarAviso(id)
          decir(id, TEXTOS.enOtro, true)
        }
        return
      }
      if (abierto(c)) {
        ponerAbierto(c)
        if (error || aviso) notas.set(id, error || aviso)
        return
      }
      quitarAbierto(id)
      if (aviso) ponerAviso(c, aviso, error)
      else if (r.status !== 200 || error) {
        if (!errorDeAviso(id, error || TEXTOS.sinRespuesta)) ponerAviso(c, error || TEXTOS.sinRespuesta, null)
      } else {
        // Una respuesta limpia: ya no se puede pagar.
        if (mapaAvisos()[id]) quitarAviso(id)
        else decir(id, TEXTOS.cerrado)
        if (registrableEnServidor(c) && !yaEsta(id)) guardarSinRegistrar(c)
        if (c.estado === 'descartado') quitarSinRegistrar(id)
      }
    }
    async function conCobro(id, fn) {
      if (ocupados.has(id)) return
      ocupados.add(id)
      cambio()
      try {
        await fn()
      } finally {
        ocupados.delete(id)
        cambio()
      }
    }
    const verificarCobro = (id) => conCobro(id, async () => {
      revisados.set(id, reloj())
      aplicarSuelto(id, await pedir('verificar', { id }))
    })
    const cancelarCobro = (id) => conCobro(id, async () => {
      const a = mapaAvisos()[id]
      if (a && !abierto(a.cobro)) {
        // Cancelar un cerrado sin order no busca nada y contesta como si estuviera
        // todo bien: primero verificar, y cancelar solo si la order sigue viva.
        const v = await pedir('verificar', { id })
        revisados.set(id, reloj())
        aplicarSuelto(id, v)
        const c = cobroDe(v, id)
        if (!c || !(abierto(c) || (c.estado !== 'acreditado' && ORDEN_VIVA.test(v.cuerpo.aviso || '')))) return
      }
      // Sobre un aviso ya se verificó antes; si no, lo hace pedirCancelar cuando hace falta.
      aplicarSuelto(id, a ? await pedir('cancelar', { id }) : await pedirCancelar(id))
    })

    // --- el reloj de la pantalla ----------------------------------------------
    const hayLocal = () => !!pendiente() || avisos().length > 0 || listaSinRegistrar().length > 0
    async function refrescarSiToca() {
      if (!puede() || !(hayLocal() || abiertosLista.length || conectadasAhora().length)) return
      // Con un cobro abierto se mira seguido; con pagados esperando a alguien, más tranquilo.
      const cada = abiertos().length ? LISTA_ACTIVA_MS : listaSinRegistrar().length ? LISTA_PENDIENTE_MS : LISTA_QUIETA_MS
      if (ultimaLista === null || reloj() - ultimaLista >= cada) await refrescar({ automatica: true })
    }
    // Los avisos de plata se vuelven a verificar cada tanto (listar no los mira).
    async function revisarAvisos() {
      if (!puede()) return
      for (const a of avisos()) {
        const antes = revisados.get(a.id)
        if (antes === undefined || reloj() - antes >= REVISAR_AVISO_MS) await verificarCobro(a.id)
      }
    }
    // Cada 3 segundos. Cada parte se saltea sola si ya tiene un pedido en curso.
    function tick() {
      return Promise.all([sondear(), refrescarSiToca().then(procesar), revisarAvisos()]).then(() => {})
    }

    // --- cierre de caja --------------------------------------------------------
    const cierreRelevante = () => hayLocal() || recordadas().length > 0 || conectadasAhora().length > 0

    function describirPendiente(donde) {
      return `No se puede cerrar la caja: hay un cobro pendiente en ${donde}. Terminalo o cancelalo y volvé a intentar.`
    }
    // Para un cobro que sigue abierto pasado el plazo: no frena, pero se advierte.
    function avisarPasado(donde) {
      return `⚠ OJO: hay un cobro sin resolver en ${donde}, ya vencido, que no se pudo confirmar. Antes de cerrar, revisá la actividad de Mercado Pago: puede haberse pagado. El cobro sigue a la vista hasta que se resuelva.`
    }
    const dondeEsta = (c) => (c.dispositivo === deps.dispositivo() ? 'este dispositivo' : 'otro dispositivo')
    // -> { bloqueo: texto | null, avisos: [texto], claves: [texto] }
    // `claves` identifica cada aviso (por cobro y por gravedad): con eso se sabe
    // si al confirmar apareció uno que la persona no vio, aunque el texto sea igual.
    async function revisarCierre(sesionId) {
      const bloqueo = (donde) => ({ bloqueo: describirPendiente(donde), avisos: [], claves: [] })
      const salida = [], claves = []
      const avisar = (clave, texto) => { claves.push(clave); if (!salida.includes(texto)) salida.push(texto) }
      let cobros = null, ahora = null
      if (!puede()) {
        if (pendiente()) return bloqueo('este dispositivo')
        if (recordadas().length || conectadasAhora().length) avisar('sin_internet', TEXTOS.cierreSinInternet)
      } else {
        cobros = await listarAhora((r) => { ahora = r.cuerpo && r.cuerpo.ahora })
        if (!cobros) avisar('sin_lista', TEXTOS.cierreSinLista)
      }
      // La espera propia solo se pasa por alto con esta respuesta, que la muestre fuera de plazo.
      const rec = pendiente()
      if (rec) {
        const c = rec.id && cobros ? cobros.find((x) => x.id === rec.id) || rec.cobro : null
        if (!abierto(c) || !pasoElPlazo(c, ahora)) return bloqueo('este dispositivo')
        avisar('vencido:' + c.id, avisarPasado('este dispositivo'))
      }
      const otros = (cobros || []).filter((c) => abierto(c) && !(rec && rec.id === c.id))
      const vigente = otros.find((c) => !pasoElPlazo(c, ahora))
      if (vigente) return bloqueo(dondeEsta(vigente))
      for (const c of otros) avisar('vencido:' + c.id, avisarPasado(dondeEsta(c)))
      const pagados = (cobros || listaSinRegistrar()).filter((c) => !abierto(c) && registrableEnServidor(c) && !yaEsta(c.id) && c.sesion_id === sesionId)
      if (pagados.length) {
        claves.push(...pagados.map((c) => 'pagado:' + c.id))
        salida.push(`Hay ${pagados.length === 1 ? 'un cobro pagado' : pagados.length + ' cobros pagados'} de esta caja sin registrar. Conviene registrarlo antes de cerrar.`)
      }
      return { bloqueo: null, avisos: salida, claves }
    }

    return {
      cargarEstado, estado: () => estado, conectada, opciones, refrescar, reanudar, tick,
      cobrar, adoptar, pendiente, esperaVisible, puedeApartar, apartar, volver, abandonar,
      puedeQuitar, quitarEspera, puedeQuitarSinVenta, quitarSinVenta, explicacion,
      verificar: () => accionEspera('verificar'),
      cancelar: () => accionEspera('cancelar'),
      sinVerificar: () => accionEspera('sin_verificar'),
      ocupada: () => acciones > 0,
      porRegistrar, abiertos, avisos, guardadas, cargarGuardada, quitarGuardada,
      registrarAca, confirmarRevisado, descartar, verificarCobro, cancelarCobro, descartarAviso,
      ocupado: (id) => ocupados.has(id),
      ultimo: (id) => { const u = ultimos.get(id); if (!u) return null; const { ts, ...r } = u; return r },
      nota: (id) => notas.get(id) || null,
      mensajes: () => [...mensajes.values()].reverse(),
      cerrarMensaje: (id) => { mensajes.delete(id); cambio() },
      hayAlgo: () => !!(pendiente() || avisos().length || porRegistrar().length || abiertos().length || guardadas().length || mensajes.size),
      cierreRelevante, revisarCierre,
    }
  }

  const api = Object.freeze({ crearFlujo, opcionesAuto, buscarCreado, coincide, mensajeRegistro, ORDEN_VIVA, TEXTOS, CLAVES })
  raiz.CobroFlujo = api
  if (typeof module === 'object' && module && module.exports) module.exports = api
})(typeof globalThis !== 'undefined' ? globalThis : this)
