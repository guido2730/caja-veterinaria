// Cálculos de plata y de la venta que usa el cobro (copiados de Vetturno sin
// cambiar su comportamiento). Sin dependencias: lo importan Deno y Node.
//
// Regla: la plata se suma en CENTAVOS ENTEROS y se divide una sola vez al final.

// Pesos (con decimales) a centavos enteros.
export function aCentavos(n) {
  return Math.round(Number(n) * 100)
}

export const METODOS = [
  { valor: 'efectivo', etiqueta: 'Efectivo' },
  { valor: 'tarjeta', etiqueta: 'Tarjeta' },
  { valor: 'transferencia', etiqueta: 'Transferencia' },
  { valor: 'qr', etiqueta: 'QR / Mercado Pago' },
]

// Una línea es { precio, cantidad, ... }. El ajuste es un porcentaje.
export function totalesVenta(lineas, ajustePct = 0) {
  const sub = (lineas || []).reduce((a, l) => a + aCentavos(l.precio) * (l.cantidad || 0), 0)
  const total = Math.round(sub * (1 + (Number(ajustePct) || 0) / 100))
  return { subtotal: sub / 100, total: total / 100 }
}
