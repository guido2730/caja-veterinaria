// POST con sesión: { accion, ... }. Crear, seguir, cancelar y registrar cobros.
import { servirCobros } from '../_shared/http.js'
import { servidor } from '../_shared/servidor.ts'

Deno.serve((req) => servirCobros(req, servidor))
