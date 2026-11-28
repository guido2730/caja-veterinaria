// Tablas privadas del cobro (cobro-mp.sql) sobre un cliente de supabase-js con
// la service role. Recibe el cliente ya armado, así lo importan Deno y Node.
// Ante un error de la base lanza solo la operación y el código.

import { ESTADOS_ABIERTOS } from './caja-cobros.js'

export function crearRepo(db) {
  async function ejecutar(operacion, consulta) {
    const { data, error } = await consulta
    if (error) throw new Error(`Error de base de datos en ${operacion} (${error.code || 'sin código'})`)
    return data
  }
  const conexiones = () => db.from('mp_conexiones')

  return {
    leerConexion: (cuenta) => ejecutar('leerConexion',
      conexiones().select('*').eq('cuenta', cuenta).maybeSingle()),

    // Sin las columnas de tokens: es lo que alimenta a la pantalla.
    listarConexiones: () => ejecutar('listarConexiones',
      conexiones().select('cuenta, requiere_reconectar, external_pos_id, pos_nombre, qr_imagen, terminal_id')),

    // Las columnas que no vienen en `fila` no se modifican.
    async guardarConexion(fila) {
      await ejecutar('guardarConexion', conexiones().upsert(fila, { onConflict: 'cuenta' }))
    },

    // Con `refreshAnterior`, solo si el refresh token guardado sigue siendo ese.
    // -> true si cambió la fila.
    async actualizarConexion(cuenta, cambios, { refreshAnterior } = {}) {
      let consulta = conexiones().update(cambios).eq('cuenta', cuenta)
      if (refreshAnterior !== undefined) consulta = consulta.eq('refresh_token_cifrado', refreshAnterior)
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
  }
}
