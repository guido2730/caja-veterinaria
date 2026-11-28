// Llamadas a la API de Mercado Pago. Lo importan Deno y Node.
//
// Nunca lanza: devuelve { ok, status, data }. Si no hubo respuesta (red caída o
// más de 8 segundos) devuelve status undefined. No escribe nada en los registros
// y el token solo viaja en el encabezado Authorization.

const BASE = 'https://api.mercadopago.com'
const LIMITE_MS = 8000

export async function mp(token, metodo, ruta, { body, idempotencia, headers, fetchImpl = fetch } = {}) {
  const sinRespuesta = { ok: false, status: undefined, data: null }
  // Sin la barra inicial, la ruta podría cambiar el servidor al que va el token.
  if (typeof ruta !== 'string' || !ruta.startsWith('/')) return sinRespuesta
  try {
    const res = await fetchImpl(BASE + ruta, {
      method: metodo,
      headers: {
        ...headers,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(idempotencia ? { 'X-Idempotency-Key': idempotencia } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(LIMITE_MS),
    })
    const data = await res.json().catch(() => null)
    return { ok: res.ok, status: res.status, data }
  } catch {
    // El error original no se devuelve: podría repetir datos del pedido.
    return sinRespuesta
  }
}
