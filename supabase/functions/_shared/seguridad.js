// Firma de los avisos, cifrado de tokens y autorización (OAuth) de Mercado Pago.
// Este archivo se copia sin cambios a las Edge Functions (Deno) de otra app:
// solo puede importar de node:crypto y node:buffer. Todo falla cerrado y
// ningún error incluye secretos ni tokens.
import { Buffer } from 'node:buffer'
import {
  createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual,
} from 'node:crypto'

const LARGO_IV = 12
const LARGO_TAG = 16

const esTexto = (v) => typeof v === 'string' && v.length > 0
const hmac = (texto, secreto) => createHmac('sha256', secreto).update(texto).digest()
const igualesEnTiempoConstante = (a, b) => a.length === b.length && timingSafeEqual(a, b)

// x-signature llega como "ts=...,v1=...". Ante claves repetidas, rechaza.
function leerFirma(header) {
  const partes = new Map()
  for (const parte of header.split(',')) {
    const [clave, ...resto] = parte.split('=')
    const nombre = clave.trim()
    if (partes.has(nombre)) return null
    partes.set(nombre, resto.join('=').trim())
  }
  const ts = partes.get('ts')
  const v1 = partes.get('v1')
  if (!/^\d+$/.test(ts ?? '') || !/^[0-9a-f]{64}$/.test(v1 ?? '')) return null
  return { ts, v1 }
}

// Comprueba solo la firma, sin ventana de tiempo sobre ts: procesar un aviso es
// idempotente y siempre se vuelve a consultar a Mercado Pago.
export function firmaValida(aviso) {
  const { xSignature, xRequestId, dataId, secreto } = aviso ?? {}
  if (![xSignature, xRequestId, dataId, secreto].every(esTexto)) return false
  // ';' separa los campos del manifiesto: un valor que lo traiga sería ambiguo.
  if (xRequestId.includes(';') || dataId.includes(';')) return false
  const firma = leerFirma(xSignature)
  if (!firma) return false
  const manifiesto = `id:${dataId.toLowerCase()};request-id:${xRequestId};ts:${firma.ts};`
  return igualesEnTiempoConstante(Buffer.from(firma.v1, 'hex'), hmac(manifiesto, secreto))
}

// La clave es de 32 bytes en base64. Se valida el formato porque Buffer.from
// ignora en silencio los caracteres que no entiende.
function leerClave(claveB64) {
  if (typeof claveB64 !== 'string' || !/^[A-Za-z0-9+/]{43}=?$/.test(claveB64)) {
    throw new Error('La clave de cifrado debe ser de 32 bytes en base64')
  }
  return Buffer.from(claveB64, 'base64')
}

// Paquete: iv.tag.datos, cada parte en base64url.
export function cifrar(texto, claveB64) {
  const clave = leerClave(claveB64)
  if (typeof texto !== 'string') throw new Error('Solo se puede cifrar texto')
  const iv = randomBytes(LARGO_IV)
  const cipher = createCipheriv('aes-256-gcm', clave, iv, { authTagLength: LARGO_TAG })
  const datos = Buffer.concat([cipher.update(texto, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), datos].map((b) => b.toString('base64url')).join('.')
}

export function descifrar(paquete, claveB64) {
  const clave = leerClave(claveB64)
  const textos = typeof paquete === 'string' ? paquete.split('.') : []
  const partes = textos.map((t) => Buffer.from(t, 'base64url'))
  const [iv, tag, datos] = partes
  if (
    partes.length !== 3 ||
    partes.some((b, i) => b.toString('base64url') !== textos[i]) ||
    iv.length !== LARGO_IV ||
    // GCM acepta tags más cortos si no se exige el largo completo.
    tag.length !== LARGO_TAG
  ) {
    throw new Error('El paquete cifrado está mal formado')
  }
  const decipher = createDecipheriv('aes-256-gcm', clave, iv, { authTagLength: LARGO_TAG })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(datos), decipher.final()]).toString('utf8')
}

// state = aleatorio.firma. Que sea de un solo uso y de una sede lo controla
// quien lo guarda.
export function nuevoState(secreto) {
  if (!esTexto(secreto)) throw new Error('Falta el secreto para firmar el state')
  const azar = randomBytes(32).toString('base64url')
  return `${azar}.${hmac(azar, secreto).toString('base64url')}`
}

export function stateValido(state, secreto) {
  if (!esTexto(state) || !esTexto(secreto)) return false
  const [azar, firma, ...sobra] = state.split('.')
  if (sobra.length || !/^[A-Za-z0-9_-]{43}$/.test(azar) || !firma) return false
  return igualesEnTiempoConstante(
    Buffer.from(firma),
    Buffer.from(hmac(azar, secreto).toString('base64url')),
  )
}

// PKCE con S256 (RFC 7636): 32 bytes dan un verifier de 43 caracteres.
export function nuevoPkce() {
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, challenge }
}
