// Aviso de la caja al facturador (facturador-arca): "este pago de Mercado Pago fue una venta".
// Nunca lanza ni escribe en logs la URL, el secreto ni el cuerpo (lleva el CUIT de un cliente):
// la venta de la caja no puede depender del facturador.

const CUENTA_CAJA = /^[a-j]$/
const EMISOR = /^[a-z0-9_-]{1,32}$/
const ESPERA_MS = 5000

// 'a=guido,b=nadia' -> Map { 'a' => 'guido', 'b' => 'nadia' }. Lo que no cumple se ignora.
export function emisoresDeEntorno(texto) {
  const mapa = new Map()
  if (typeof texto !== 'string') return mapa
  for (const par of texto.split(',')) {
    const [cuenta, emisor, ...resto] = par.split('=').map((x) => x.trim())
    if (resto.length || !CUENTA_CAJA.test(cuenta ?? '') || !EMISOR.test(emisor ?? '')) continue
    mapa.set(cuenta, emisor)
  }
  return mapa
}

// -> true solo con respuesta 2xx. `esperaMs` existe para poder probar el tiempo máximo.
export async function avisarVenta({ url, secreto, pagoId, cuenta, cuit, condicionIVA, esperaMs = ESPERA_MS }, fetchImpl = fetch) {
  // El secreto viaja en un header: solo por https y sin seguir redirecciones.
  if (!/^https:\/\//i.test(String(url))) return false
  try {
    const res = await fetchImpl(`${String(url).replace(/\/+$/, '')}/api/venta-confirmada`, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-caja-secreto': secreto },
      body: JSON.stringify({ pago_id: pagoId, cuenta, cuit: cuit ?? null, condicion_iva: condicionIVA ?? null }),
      signal: AbortSignal.timeout(esperaMs),
    })
    return res?.ok === true
  } catch {
    return false
  }
}
