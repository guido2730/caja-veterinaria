// Tablas privadas del cobro (cobro-mp.sql) sobre un cliente de supabase-js con
// la service role. Recibe el cliente ya armado, así lo importan Deno y Node.
// Ante un error de la base lanza solo la operación y el código.

import { ESTADOS_ABIERTOS } from './caja-cobros.js'

const CLAVE_REPETIDA = '23505'
const REGISTRABLE = 'estado.eq.acreditado,sin_verificar.is.true'
const LIMITE_LISTA = 200
// Lo mismo que valida resolver.js: letras, números, guion y guion bajo.
export const ID_DISPOSITIVO = /^[A-Za-z0-9_-]{1,64}$/

export function crearRepo(db) {
  async function ejecutar(operacion, consulta) {
    const { data, error } = await consulta
    if (error) throw new Error(`Error de base de datos en ${operacion} (${error.code || 'sin código'})`)
    return data
  }
  const conexiones = () => db.from('mp_conexiones')
  const cobros = () => db.from('mp_cobros')

  return {
    leerConexion: (cuenta) => ejecutar('leerConexion',
      conexiones().select('*').eq('cuenta', cuenta).maybeSingle()),

    // Sin las columnas de tokens: es lo que alimenta a la pantalla.
    listarConexiones: () => ejecutar('listarConexiones',
      conexiones().select(
        'cuenta, vence_en, requiere_reconectar, external_pos_id, pos_nombre, qr_imagen, terminal_id')),

    // Las columnas que no vienen en `fila` no se modifican.
    async guardarConexion(fila) {
      await ejecutar('guardarConexion', conexiones().upsert(fila, { onConflict: 'cuenta' }))
    },

    // Con `refreshAnterior` o `accesoAnterior` (los valores cifrados), solo si ese
    // token guardado sigue siendo el mismo. -> true si cambió la fila.
    async actualizarConexion(cuenta, cambios, { refreshAnterior, accesoAnterior } = {}) {
      let consulta = conexiones().update(cambios).eq('cuenta', cuenta)
      if (refreshAnterior !== undefined) consulta = consulta.eq('refresh_token_cifrado', refreshAnterior)
      if (accesoAnterior !== undefined) consulta = consulta.eq('access_token_cifrado', accesoAnterior)
      const filas = await ejecutar('actualizarConexion', consulta.select('cuenta'))
      return filas.length > 0
    },

    async borrarConexion(cuenta) {
      await ejecutar('borrarConexion', conexiones().delete().eq('cuenta', cuenta))
    },

    async crearAutorizacion(fila) {
      await ejecutar('crearAutorizacion', db.from('mp_autorizaciones').insert(fila))
    },

    // Un solo update: si dos pedidos llegan a la vez, solo uno recibe la fila.
    consumirAutorizacion: (stateHash, ahora) => ejecutar('consumirAutorizacion',
      db.from('mp_autorizaciones')
        .update({ usado_en: ahora })
        .eq('state_hash', stateHash)
        .is('usado_en', null)
        .gt('vence_en', ahora)
        .select('cuenta, verifier')
        .maybeSingle()),

    async hayCobroAbierto(cuenta) {
      const filas = await ejecutar('hayCobroAbierto',
        db.from('mp_cobros').select('id').eq('cuenta', cuenta).in('estado', ESTADOS_ABIERTOS).limit(1))
      return filas.length > 0
    },

    // Las cuentas conectadas con ese usuario de Mercado Pago (para el aviso).
    cuentasDeUsuario: (mpUserId) => ejecutar('cuentasDeUsuario',
      conexiones().select('cuenta').eq('mp_user_id', mpUserId)),

    // ---------------------------------------------------------------------
    // Cobros
    // ---------------------------------------------------------------------
    // -> la fila creada, o null si ya hay un cobro abierto en esa cuenta y vía
    // (índice mp_cobros_abierto_unico).
    async crearCobro(fila) {
      const { data, error } = await cobros().insert(fila).select('*').single()
      if (error?.code === CLAVE_REPETIDA) return null
      if (error) throw new Error(`Error de base de datos en crearCobro (${error.code || 'sin código'})`)
      return data
    },

    leerCobro: (id) => ejecutar('leerCobro', cobros().select('*').eq('id', id).maybeSingle()),

    leerCobroPorOrder: (orderId) => ejecutar('leerCobroPorOrder',
      cobros().select('*').eq('order_id', orderId).maybeSingle()),

    leerCobroAbierto: (cuenta, via) => ejecutar('leerCobroAbierto',
      cobros().select('*').eq('cuenta', cuenta).eq('via', via).in('estado', ESTADOS_ABIERTOS).maybeSingle()),

    // Compare-and-swap: cambia la fila solo si cada columna de `antes` sigue
    // con ese valor. -> la fila nueva, o null si otro la cambió antes.
    cambiarCobro(id, antes, cambios) {
      let consulta = cobros().update({ ...cambios, updated_at: new Date().toISOString() }).eq('id', id)
      for (const [columna, valor] of Object.entries(antes)) {
        consulta = valor === null || typeof valor === 'boolean'
          ? consulta.is(columna, valor)
          : consulta.eq(columna, valor)
      }
      return ejecutar('cambiarCobro', consulta.select('*').maybeSingle())
    },

    // Abiertos, más los acreditados o sin verificar que falta registrar.
    async listarCobrosVisibles() {
      const [abiertos, sinRegistrar] = await Promise.all([
        ejecutar('listarCobrosVisibles', cobros().select('*')
          .in('estado', ESTADOS_ABIERTOS).order('created_at').limit(LIMITE_LISTA)),
        ejecutar('listarCobrosVisibles', cobros().select('*')
          .is('registrado_en', null).neq('estado', 'descartado').or(REGISTRABLE)
          .order('created_at').limit(LIMITE_LISTA)),
      ])
      const porId = new Map([...abiertos, ...sinRegistrar].map((c) => [c.id, c]))
      return [...porId.values()]
    },

    // Los que creó un dispositivo desde `desdeIso`, en cualquier estado: los más
    // nuevos primero y como mucho `limite`.
    async listarCobrosDeDispositivo(dispositivo, desdeIso, limite) {
      if (!ID_DISPOSITIVO.test(dispositivo ?? '')) throw new Error('Dispositivo inválido en listarCobrosDeDispositivo')
      return ejecutar('listarCobrosDeDispositivo', cobros().select('*')
        .eq('dispositivo', dispositivo).gte('created_at', desdeIso)
        .order('created_at', { ascending: false }).limit(limite))
    },

    // ---------------------------------------------------------------------
    // Ingresos por transferencia (ingresos-mp.sql)
    // ---------------------------------------------------------------------
    // Los ya reservados entre esos ids de ingreso.
    ingresosUsados: (cuenta, ids) => ejecutar('ingresosUsados',
      db.from('mp_ingresos').select('ingreso_id, venta_id, dispositivo').eq('cuenta', cuenta).in('ingreso_id', ids)),

    // -> la fila reservada, o null si ese ingreso ya estaba reservado (clave primaria).
    async usarIngreso(fila) {
      const { data, error } = await db.from('mp_ingresos').insert(fila).select('*').single()
      if (error?.code === CLAVE_REPETIDA) return null
      if (error) throw new Error(`Error de base de datos en usarIngreso (${error.code || 'sin código'})`)
      return data
    },

    leerIngreso: (cuenta, ingresoId) => ejecutar('leerIngreso',
      db.from('mp_ingresos').select('*').eq('cuenta', cuenta).eq('ingreso_id', ingresoId).maybeSingle()),

    // ---------------------------------------------------------------------
    // Libreta de pagadores y aviso al facturador (pagadores-mp.sql)
    // ---------------------------------------------------------------------
    listarPagadores: (cuenta) => ejecutar('listarPagadores',
      db.from('mp_pagadores').select('clave, nombre, cuit, condicion_iva').eq('cuenta', cuenta)),

    leerPagador: (cuenta, clave) => ejecutar('leerPagador',
      db.from('mp_pagadores').select('nombre, cuit, condicion_iva').eq('cuenta', cuenta).eq('clave', clave).maybeSingle()),

    async guardarPagador(fila) {
      await ejecutar('guardarPagador', db.from('mp_pagadores').upsert(fila, { onConflict: 'cuenta,clave' }))
    },

    async borrarPagador(cuenta, clave) {
      await ejecutar('borrarPagador', db.from('mp_pagadores').delete().eq('cuenta', cuenta).eq('clave', clave))
    },

    // Los ingresos reservados para una venta cuyo aviso al facturador todavía no salió, los más viejos primero.
    ingresosSinAvisar: (cuenta, desdeIso, limite) => ejecutar('ingresosSinAvisar',
      db.from('mp_ingresos').select('ingreso_id, aviso_emisor, aviso_cuit, aviso_condicion')
        .eq('cuenta', cuenta).not('aviso_emisor', 'is', null).is('avisado_en', null)
        .gte('usado_en', desdeIso).order('usado_en', { ascending: true }).limit(limite)),

    // Solo si todavía no estaba avisado: un doble marcado no cambia la fecha.
    async marcarAvisado(cuenta, ingresoId, ahoraIso) {
      await ejecutar('marcarAvisado', db.from('mp_ingresos').update({ avisado_en: ahoraIso })
        .eq('cuenta', cuenta).eq('ingreso_id', ingresoId).is('avisado_en', null))
    },

    // mp_tomar_registro (cobro-mp.sql) decide todo en un solo update.
    async tomarRegistro(id, dispositivo, forzar) {
      const ok = await ejecutar('tomarRegistro',
        db.rpc('mp_tomar_registro', { p_cobro: id, p_dispositivo: dispositivo, p_forzar: forzar }))
      return ok === true
    },

    // Solo si alguien lo tiene asignado y sigue pudiendo registrarse.
    marcarRegistrado: (id, ahoraIso) => ejecutar('marcarRegistrado',
      cobros().update({ registrado_en: ahoraIso, updated_at: new Date().toISOString() })
        .eq('id', id)
        .is('registrado_en', null)
        .not('registra', 'is', null)
        .neq('estado', 'descartado')
        .or(REGISTRABLE)
        .select('*')
        .maybeSingle()),

    // Un acreditado sin registrar, libre o asignado a ese mismo dispositivo.
    // Nunca uno sin verificar: la mercadería ya salió y la venta se registra.
    async descartarCobro(id, dispositivo) {
      if (dispositivo !== null && !ID_DISPOSITIVO.test(dispositivo ?? '')) {
        throw new Error('Dispositivo inválido en descartarCobro')
      }
      let consulta = cobros().update({ estado: 'descartado', updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('estado', 'acreditado')
        .is('registrado_en', null)
        .is('sin_verificar', false)
      // ID_DISPOSITIVO no deja pasar caracteres con significado en el filtro.
      consulta = dispositivo === null
        ? consulta.is('registra', null)
        : consulta.or(`registra.is.null,registra.eq.${dispositivo}`)
      return ejecutar('descartarCobro', consulta.select('*').maybeSingle())
    },
  }
}
