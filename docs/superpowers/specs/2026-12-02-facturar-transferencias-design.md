# Facturar las transferencias de otros bancos

Fecha: 2026-12-02. Estado: aprobado por Guido (con los dos emisores de abajo). Toca dos repos: `caja-veterinaria` y `facturador-arca`.

## Dos emisores (agregado después de aprobar)

La caja factura para **dos emisores de ARCA, cada uno con su propio CUIT, certificado y punto de venta**: Guido y Nadia.
Hoy el facturador tiene un solo emisor (variables `ARCA_CUIT`, `ARCA_CERT_B64`, `ARCA_PRIVATE_KEY_B64`, `ARCA_PUNTO_VENTA`).
Por eso el trabajo se divide en **dos planes, en este orden**:

1. `docs/superpowers/plans/2026-12-02-facturador-multi-emisor.md`: el facturador pasa a tener un emisor por cuenta de
   Mercado Pago (`guido`, `nadia`). Mantiene intacto al emisor actual y no emite para ninguna cuenta nueva sin un corte de fecha propio.
2. `docs/superpowers/plans/2026-12-02-facturar-transferencias.md`: lo de este documento. El aviso de la caja dice a qué emisor
   corresponde cada cuenta de cobro (`a`, `b`... de la caja → `guido` o `nadia`), con un mapa de configuración, no escrito en el código.

## Por qué

Guido factura todo con Factura C. Las ventas por QR, tarjeta, Point y transferencia desde una cuenta de Mercado Pago
ya salen solas por `facturador-arca`. Lo único manual son las **transferencias desde otros bancos**:
Mercado Pago informa en `payer.identification` el CUIT del propio emisor, el facturador no puede distinguir una venta de plata
propia y la deja en "Pendientes de revisión manual". Guido mira el CUIT en la app de Mercado Pago y lo carga a mano.

Está verificado (RESUMEN.md del facturador, y las pruebas de esta sesión) que **el CUIT de quien transfiere no está
en ninguna API de Mercado Pago**: ni en Pagos, ni en el detalle, ni en el reporte de liberaciones.
Tampoco se resuelve en las apps comerciales (Facturitas, YoFacturo): guardan los CUIT de los clientes frecuentes y el resto
lo piden o lo facturan a Consumidor Final.

## Objetivo

Que una transferencia de otro banco cobrada en la caja se facture sola, sin que Guido ni el cliente hagan nada extra:

- con **CUIT** si el pagador es un cliente fijo conocido;
- a **Consumidor Final, documento 0**, si no se conoce el CUIT.

## Qué no se hace (no objetivos)

- La caja **no emite** facturas ni guarda el certificado de ARCA. Emite solo el facturador.
- No se pide nada en el mostrador: ni CUIT, ni QR, ni link para el cliente.
- No se consulta el padrón de ARCA.
- No se toca nada de QR, tarjeta, Point ni transferencias desde billeteras de Mercado Pago: ya funcionan.
- No se facturan hacia atrás los pagos viejos (rige `FACTURAR_DESDE`).

## Anti-objetivos (sería un fracaso aunque "ande")

- Facturar plata propia, una compra o un movimiento que no fue una venta.
- Facturar dos veces el mismo pago.
- Facturar con el CUIT del emisor como receptor.

## Cómo funciona

1. En la caja, al registrar una venta por transferencia, `mp-ingresos` ya reserva el ingreso (`usar`, tabla `mp_ingresos`).
   Eso prueba que ese pago de Mercado Pago **es una venta**. Es la señal que hoy le falta al facturador.
2. Después de reservar, la función de la caja avisa al facturador: `POST /api/venta-confirmada` con el id del pago y,
   si el pagador es un cliente fijo de la libreta de la caja (punto 4), su CUIT y su condición de IVA.
   El pedido lleva un secreto compartido. El facturador lo guarda en una tabla nueva `ventas_caja` (clave: `pago_id`).
3. En el cron del facturador, solo en el caso `ambiguoAutoemisor` (hoy va a "Pendientes"):
   - si el pago **está** en `ventas_caja`: se factura. El receptor es el CUIT que mandó la caja y, si no mandó ninguno,
     Consumidor Final (`docTipo 99`, `docNro 0`, condición IVA 5);
   - si **no** está: sigue yendo a "Pendientes" como hoy. Plata propia y compras nunca se facturan.
   Se usa el mismo camino de siempre: `reservarPago` (lock) → `emitirFacturaC` → `confirmarFactura`.
4. **Libreta de pagadores, dentro de la caja** (tabla privada nueva `mp_pagadores`, igual que `mp_ingresos`: solo la leen las
   funciones). Clave = identificador de la cuenta de origen que da Mercado Pago
   (`bank_info.payer.external_account_id`, o `account_id` en los `regular_payment`), con nombre, CUIT y condición de IVA.
   - `mp-ingresos` empieza a devolver ese identificador y el nombre del pagador (hoy recorta todo menos el tipo de
     documento y 3 cifras; el nombre queda solo para mostrarlo en la libreta).
   - En la caja, en Configuración (detrás de la clave que ya protege esa pantalla), una lista "Pagadores por transferencia"
     con las últimas transferencias y un botón "Es un cliente fijo: asignar CUIT". Las transferencias siguientes de esa
     cuenta se avisan al facturador con ese CUIT. Las facturas ya emitidas no se cambian.
   - El facturador no guarda ninguna libreta: recibe el CUIT ya resuelto.

## Enfoques considerados

| Enfoque | Por qué sí / no |
|---|---|
| Función `arca-facturar` nueva en la caja | No. Duplica el certificado y el lock, y riesgo real de factura doble (ya pasó en junio). |
| Libreta + campo de CUIT en la venta | No. Pide algo en el mostrador y Guido no quiere molestar al cliente. |
| Link/QR para que el cliente cargue su CUIT | No. Idem: molesta al cliente. |
| **Caja confirma la venta, facturador emite, libreta para fijos, Consumidor Final por defecto (elegido)** | Elimina el trabajo manual, reutiliza todo lo que ya funciona en producción. |

## Restricciones y riesgos

- Si el facturador no responde al aviso, la caja no debe perder la venta: el aviso se reintenta y el pago, mientras tanto,
  sigue como pendiente (ya existe). La venta de la caja nunca depende del facturador.
- Anular una venta en la caja no anula la factura. Si hubo que anularla, la nota de crédito sigue siendo manual.
  Un cliente que después pida factura con CUIT también requiere nota de crédito y reemisión.
- El endpoint es público: exige el secreto, valida que `pago_id` sea numérico y es idempotente.
- Un pago facturado con un CUIT equivocado de la libreta solo se arregla con nota de crédito: la pantalla de alta valida el
  largo del CUIT y no admite el CUIT del emisor.

## Decisiones mías (a revisar)

- El facturador emite en la siguiente corrida del cron (hasta 10 min) y no al instante: usa un solo camino de emisión.
- El aviso lo hace la función de la caja del lado del servidor; el teléfono no habla con el facturador.
- La libreta vive en la caja (decisión de Guido), en una tabla del servidor y no en el teléfono, porque son CUIT de terceros.
- Los nombres de las tablas y el formato exacto del aviso quedan para quien lo construya.

## Qué queda para el que lo construya

Esquema SQL de `ventas_caja` (facturador) y `mp_pagadores` (caja), la pantalla de la libreta, reintentos del aviso en la caja, pruebas en ambos repos, el orden de despliegue (primero el facturador) y
subir `CACHE` en `sw.js` si se toca la app.
