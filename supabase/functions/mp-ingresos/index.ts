// POST con sesión: { cuenta, monto, dias?, desde? }. Busca ingresos por transferencia (solo lee).
import { servirConSesion } from '../_shared/http.js'
import { atenderIngresos } from '../_shared/ingresos.js'
import { servidor } from '../_shared/servidor.ts'

Deno.serve((req) => servirConSesion(req, servidor, atenderIngresos))
