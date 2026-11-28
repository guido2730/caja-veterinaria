// POST con sesión: { accion, cuenta?, ... }. Estado, caja QR y posnet.
import { atenderConfig } from '../_shared/conexion.js'
import { servirConSesion } from '../_shared/http.js'
import { servidor } from '../_shared/servidor.ts'

Deno.serve((req) => servirConSesion(req, servidor, atenderConfig))
