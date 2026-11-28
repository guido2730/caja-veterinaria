// Lo único que depende de Deno: variables de entorno y cliente de Supabase.
// Las decisiones están en los .js de esta carpeta.
import { createClient } from 'npm:@supabase/supabase-js@2.58.0'
import { crearRepo } from './repo.js'

export const servidor = {
  leer: (nombre: string) => Deno.env.get(nombre),
  fetchImpl: fetch,
  crearRepo: (env: Record<string, string>) =>
    crearRepo(createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    })),
}
