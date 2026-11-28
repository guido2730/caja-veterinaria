// POST sin sesión: aviso de Mercado Pago. Lo protege la firma (MP_CAJA_WEBHOOK_SECRET).
import { servirWebhook } from '../_shared/http.js'
import { servidor } from '../_shared/servidor.ts'

Deno.serve((req) => servirWebhook(req, servidor))
