// Libreta de pagadores por transferencia: reconocer a un cliente fijo por su cuenta de origen.
// Solo reglas puras (sin red ni base). Mercado Pago no entrega el CUIT de quien transfiere desde otro
// banco; lo que sí da es un identificador de la cuenta de origen y el nombre, y con eso se recuerda
// el CUIT que Guido cargó una vez.

export const CLAVE_PAGADOR = /^(ext|cta):[A-Za-z0-9_-]{1,64}$/
const ID_ORIGEN = /^[A-Za-z0-9_-]{1,64}$/

// Las once condiciones frente al IVA que ARCA acepta para el receptor de una Factura C
// (las mismas de lib/condicionIva.js del facturador).
export const CONDICIONES_IVA = Object.freeze([
  { id: 1, nombre: 'IVA Responsable Inscripto' },
  { id: 4, nombre: 'IVA Sujeto Exento' },
  { id: 5, nombre: 'Consumidor Final' },
  { id: 6, nombre: 'Responsable Monotributo' },
  { id: 7, nombre: 'Sujeto No Categorizado' },
  { id: 8, nombre: 'Proveedor del Exterior' },
  { id: 9, nombre: 'Cliente del Exterior' },
  { id: 10, nombre: 'IVA Liberado - Ley N° 19.640' },
  { id: 13, nombre: 'Monotributista Social' },
  { id: 15, nombre: 'IVA No Alcanzado' },
  { id: 16, nombre: 'Monotributo Trabajador Independiente Promovido' },
])

const bancoPagador = (pago) => pago?.point_of_interaction?.transaction_data?.bank_info?.payer

// -> 'ext:<id>' | 'cta:<id>' | null. Un id con caracteres raros se descarta: no se arriesga una clave dudosa.
export function clavePagador(pago) {
  const p = bancoPagador(pago)
  if (!p || typeof p !== 'object') return null
  for (const [prefijo, valor] of [['ext', p.external_account_id], ['cta', p.account_id]]) {
    if (valor === undefined || valor === null) continue
    const id = String(valor)
    return ID_ORIGEN.test(id) ? `${prefijo}:${id}` : null
  }
  return null
}

export function nombrePagador(pago) {
  const nombre = bancoPagador(pago)?.long_name
  if (typeof nombre !== 'string') return null
  const limpio = nombre.trim().slice(0, 80).trim()
  return limpio || null
}

// 11 dígitos con dígito verificador (módulo 11, pesos 5,4,3,2,7,6,5,4,3,2).
export function cuitValido(texto) {
  const t = typeof texto === 'string' ? texto.replace(/\D/g, '') : ''
  if (!/^\d{11}$/.test(t)) return false
  const pesos = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2]
  const resto = pesos.reduce((acc, p, i) => acc + p * Number(t[i]), 0) % 11
  const dv = resto === 0 ? 0 : 11 - resto
  return dv !== 10 && dv === Number(t[10])
}
