// POST con sesión: { cuenta } -> { url } para autorizar en Mercado Pago.
import { servirConectar } from '../_shared/http.js'
import { servidor } from '../_shared/servidor.ts'

Deno.serve((req) => servirConectar(req, servidor))
