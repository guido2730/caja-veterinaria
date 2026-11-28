// GET sin sesión: vuelta de Mercado Pago. La protege el state de un solo uso.
import { servirCallback } from '../_shared/http.js'
import { servidor } from '../_shared/servidor.ts'

Deno.serve((req) => servirCallback(req, servidor))
