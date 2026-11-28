// Cobro con Mercado Pago desde la Caja (QR y posnet Point): cálculos puros.
//
// Este módulo se copia tal cual a las Edge Functions de Supabase de otra
// aplicación: solo puede importar ./plata.js y ./caja.js, sin nada de Next ni
// de Node. Se prueba con `node --test` (test/caja-cobros.test.mjs).

import { aCentavos, METODOS, totalesVenta } from './base.js'

// Los demás estados (registrado, cancelado, fallido, vencido,
// pagado_sin_registrar y descartado) son cerrados.
export const ESTADOS_ABIERTOS = ['creando', 'pendiente', 'cancelando']

// Con qué medio de pago queda anotada la venta según por dónde se cobró.
export const METODO_POR_VIA = { qr: 'qr', point: 'tarjeta' }

const VENCIMIENTO = 'PT10M'

// ---------------------------------------------------------------------------
// La venta que se va a cobrar
// ---------------------------------------------------------------------------
// La venta se registra recién cuando el pago se acredita, así que todo lo que
// después no se pueda registrar se frena acá, antes de cobrar.
//   items: [{ precio, cantidad, ... }]
//   pagos: [{ metodo, monto, auto? }]  — ya repartidos, cada uno > 0
// `monto` es la parte que se le pide a Mercado Pago: la del único pago con auto.
export function validarVenta({ via, items, ajuste, pagos }) {
  const falla = (error) => ({ error, monto: 0 })

  if (via !== 'qr' && via !== 'point') return falla('No se reconoce la forma de cobro.')
  if (!Array.isArray(items) || !items.length) return falla('La venta no tiene productos.')
  const lineaValida = (l) => {
    const cantidad = Number(l?.cantidad)
    return Number.isInteger(cantidad) && cantidad > 0 && aCentavos(l.precio) >= 0
  }
  if (!items.every(lineaValida)) return falla('Revisá los precios y las cantidades de la venta.')

  if (!Array.isArray(pagos) || !pagos.length) return falla('Falta indicar cómo se paga la venta.')
  const pagoValido = (p) => METODOS.some(m => m.valor === p?.metodo) && aCentavos(p.monto) > 0
  if (!pagos.every(pagoValido)) return falla('Cada pago tiene que tener un medio válido y un importe mayor a cero.')

  const automaticos = pagos.filter(p => p.auto === true)
  if (automaticos.length !== 1) return falla('Tiene que haber un solo pago para cobrar con Mercado Pago.')
  const [auto] = automaticos
  if (auto.metodo !== METODO_POR_VIA[via]) return falla('El medio de pago no corresponde a esta forma de cobro.')

  const suma = pagos.reduce((a, p) => a + aCentavos(p.monto), 0)
  if (suma !== aCentavos(totalesVenta(items, ajuste).total)) return falla('Los pagos no suman el total de la venta.')

  return { error: null, monto: aCentavos(auto.monto) / 100 }
}

// ---------------------------------------------------------------------------
// La order de Mercado Pago
// ---------------------------------------------------------------------------
// Mercado Pago recibe los importes como texto con dos decimales.
export const montoMP = (n) => (aCentavos(n) / 100).toFixed(2)

// external_reference es el id del cobro: con eso se vuelve de la order a la
// venta. El QR híbrido se puede pagar con el impreso o con el de la pantalla.
export function armarOrder({ cobroId, via, monto, externalPosId, terminalId }) {
  if (via !== 'qr' && via !== 'point') throw new Error(`Vía de cobro desconocida: ${via}`)
  const importe = montoMP(monto)
  const base = {
    type: via,
    external_reference: cobroId,
    expiration_time: VENCIMIENTO,
    transactions: { payments: [{ amount: importe }] },
  }
  if (via === 'point') return { ...base, config: { point: { terminal_id: terminalId } } }
  return { ...base, total_amount: importe, config: { qr: { external_pos_id: externalPosId, mode: 'hybrid' } } }
}

// En qué estado está el cobro según la order que devuelve Mercado Pago. Ante la
// duda queda pendiente: nunca se da por acreditado ni por terminado algo que no
// se reconoce.
export function estadoDesdeOrder(order) {
  const detalle = order?.transactions?.payments?.[0]?.status_detail
  switch (order?.status) {
    case 'processed': return detalle === 'accredited' ? 'acreditado' : 'pendiente'
    case 'at_terminal': return detalle === 'cancellation_requested' ? 'cancelando' : 'pendiente'
    case 'canceled': return 'cancelado'
    case 'expired': return 'vencido'
    case 'failed':
    case 'refunded': return 'fallido'
    default: return 'pendiente'
  }
}

// Antes de registrar la venta: la order tiene que ser la de este cobro y por el
// mismo importe, al centavo.
export function ordenCoincide(order, cobro) {
  if (!cobro?.id || order?.external_reference !== cobro.id) return false
  const importe = order.total_amount ?? order.transactions?.payments?.[0]?.amount
  if (importe === undefined || importe === null) return false
  return aCentavos(importe) === aCentavos(cobro.monto)
}
