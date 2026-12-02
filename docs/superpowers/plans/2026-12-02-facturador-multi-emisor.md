# Facturador con un emisor de ARCA por cuenta: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** que `facturador-arca` emita con el CUIT, certificado y punto de venta de cada cuenta (`guido`, `nadia`) en lugar de uno solo.

**Architecture:** un módulo nuevo `lib/emisor.js` arma el emisor de una cuenta desde variables de entorno con prefijo (`ARCA_NADIA_*`); la primera cuenta sigue usando las variables sin prefijo. `lib/arca.js` recibe el emisor en vez de leer variables globales. Los flujos (cron, webhook, manual, pendientes) obtienen el emisor de su `cuentaId`.

**Tech Stack:** Next.js 15 (JS, sin TypeScript), `node-forge`, Supabase, Vercel. Tests con `node --test`.

**Repo donde se ejecuta:** `C:\Users\guido\repos\facturador-arca` (rama nueva `feat/multi-emisor` desde `main`). Este plan vive en `caja-veterinaria` porque el diseño está ahí.

**Spec:** `docs/superpowers/specs/2026-12-02-facturar-transferencias-design.md` (sección "Dos emisores").

## Global Constraints

- Producción real de ARCA: un error acá factura mal o factura dos veces. Nada de reintentos automáticos nuevos.
- El emisor actual (Guido) **no puede cambiar de comportamiento**: mismas variables `ARCA_*` sin prefijo, misma clave de caché de WSAA (`wsfe-production`), mismo número de punto de venta.
- La clave del ticket de acceso (TA) de WSAA de un emisor nuevo es `wsfe-production-<cuit>` (o `wsfe-<cuit>` fuera de producción). WSAA rechaza pedir un TA nuevo si hay uno vigente para el mismo certificado: no cambiar la clave del emisor actual.
- Un emisor que no es el actual **no emite** si no tiene `ARCA_<ID>_FACTURAR_DESDE` (fecha ISO). Evita facturar de golpe lo viejo de una cuenta nueva (mismo patrón del incidente de duplicados de 2026-06-28).
- Variables: se cargan con `echo -n "valor" | vercel env add NOMBRE production --scope guido2730` desde bash, nunca PowerShell (agrega BOM). Ya están marcadas *Sensitive*: no se pueden leer de vuelta.
- Interfaz y mensajes en español.
- Los CUIT de los emisores se limpian de BOM y de todo lo que no sea dígito.

## Review Focus

1. Cuenta sin configuración de ARCA (por ejemplo `nadia` agregada en Mercado Pago pero sin certificado): no emite y no frena a las otras cuentas del mismo cron; el mensaje nombra la variable que falta.
2. Documento del pagador igual al CUIT del **otro** emisor (Nadia le paga a la cuenta de Guido): es un pagador real, no un ambiguo.
3. Documento igual al CUIT del emisor de **esa** cuenta: sigue siendo ambiguo y no se factura solo.
4. La caché del TA de dos emisores no se pisa entre sí (claves distintas) y la del emisor actual queda con la clave vieja.
5. El corte de fecha de una cuenta nueva manda sobre el global: un cobro anterior al corte propio se saltea aunque sea posterior a `FACTURAR_DESDE`.

---

### Task 1: Módulo `lib/emisor.js` y arnés de pruebas

**Files:**
- Create: `lib/emisor.js`
- Create: `test/emisor.test.mjs`
- Modify: `package.json` (agregar `"test": "node --test test/"` en `scripts`)

**Interfaces:**
- Produces:
  - `getEmisor(cuentaId: string, env?: Record<string, string|undefined>): Emisor` donde `Emisor = { cuenta: string, cuit: string, certB64: string, keyB64: string, puntoVenta: number, concepto: number, facturarDesde: Date | null, taKey: string }`. `env` por defecto es `process.env`. Lanza `Error` cuyo mensaje nombra la variable que falta.
  - `corteDe(emisor: Emisor, global: Date): Date`: el mayor entre `global` y `emisor.facturarDesde`.

- [ ] **Step 1: Escribir las pruebas** en `test/emisor.test.mjs` (usar `node:test` y `node:assert/strict`, importar con `../lib/emisor.js`):
  - `emisor actual usa las variables sin prefijo`: `env = { MP_ACCOUNT_1_ID: 'guido', ARCA_CUIT: '\uFEFF20111111112', ARCA_CERT_B64: 'c', ARCA_PRIVATE_KEY_B64: 'k', ARCA_PUNTO_VENTA: '4', ARCA_PRODUCCION: 'true' }` → `getEmisor('guido', env)` da `cuit === '20111111112'`, `puntoVenta === 4`, `concepto === 2`, `facturarDesde === null`, `taKey === 'wsfe-production'`.
  - `emisor nuevo usa su prefijo y clave propia`: con `MP_ACCOUNT_1_ID: 'guido'` y `ARCA_NADIA_CUIT`, `ARCA_NADIA_CERT_B64`, `ARCA_NADIA_PRIVATE_KEY_B64`, `ARCA_NADIA_PUNTO_VENTA: '2'`, `ARCA_NADIA_FACTURAR_DESDE: '2026-12-10T12:00:00.000Z'`, `ARCA_PRODUCCION: 'true'` → `taKey === 'wsfe-production-<cuit de nadia>'`, `facturarDesde` es esa fecha.
  - `dos emisores no comparten clave de TA`: las `taKey` de guido y nadia son distintas.
  - `emisor nuevo sin FACTURAR_DESDE no emite`: lanza y el mensaje incluye `ARCA_NADIA_FACTURAR_DESDE`.
  - `falta una variable: el mensaje la nombra`: sin `ARCA_NADIA_CERT_B64` lanza con ese nombre.
  - `CUIT con menos de 11 dígitos se rechaza`.
  - `corteDe usa el mayor`: global `2026-08-24`, emisor `2026-12-10` → `2026-12-10`; emisor `null` → global.
- [ ] **Step 2: Correr y ver que falla**: `npm test` → FAIL (`Cannot find module ../lib/emisor.js`).
- [ ] **Step 3: Implementar `getEmisor` y `corteDe` en `lib/emisor.js`.** Reglas: `prefijo = ARCA_${cuentaId.toUpperCase()}_`. Si existe `${prefijo}CUIT` se usa el grupo con prefijo (CUIT, CERT_B64, PRIVATE_KEY_B64, PUNTO_VENTA, CONCEPTO opcional con valor por defecto 2, FACTURAR_DESDE). Si no, y `cuentaId === env.MP_ACCOUNT_1_ID`, se usan las variables sin prefijo (`ARCA_CUIT`, `ARCA_CERT_B64`, `ARCA_PRIVATE_KEY_B64`, `ARCA_PUNTO_VENTA`, `ARCA_CONCEPTO`), con `facturarDesde` tomado de `${prefijo}FACTURAR_DESDE` si existe y `null` si no. En cualquier otro caso lanza. `taKey`: base `wsfe` + (`-production` si `env.ARCA_PRODUCCION === 'true'`); el emisor sin prefijo usa solo la base; el emisor con prefijo agrega `-<cuit>`. Para un emisor con prefijo, `FACTURAR_DESDE` es obligatoria y debe ser una fecha válida.
- [ ] **Step 4: Correr y ver que pasa**: `npm test` → PASS (7 pruebas).
- [ ] **Step 5: Commit**: `git add lib/emisor.js test/emisor.test.mjs package.json && git commit -m "feat: emisor de ARCA por cuenta (lib/emisor.js)"`

---

### Task 2: `lib/arca.js` usa el emisor que recibe

**Files:**
- Modify: `lib/arca.js` (todo el archivo: constantes `CUIT` y `TA_KEY` del módulo, `signCMS`, `getTA`, `wsfeCall`, `emitirFacturaC`)
- Test: `test/arca.test.mjs`

**Interfaces:**
- Consumes: `Emisor` de la tarea 1.
- Produces: `emitirFacturaC({ emisor, monto, concepto, docTipo, docNro, condicionIVAReceptor }): Promise<{ cae, vto_cae, numero_comprobante, punto_venta }>`. Lanza antes de cualquier llamada de red si falta `emisor` o si `condicionIVAReceptor` no es válida.

- [ ] **Step 1: Escribir las pruebas** en `test/arca.test.mjs`:
  - `sin emisor lanza antes de salir a la red`: `await assert.rejects(emitirFacturaC({ monto: 1, concepto: 'x', docTipo: 99, docNro: '0', condicionIVAReceptor: 5 }), /emisor/i)`.
  - `condicion de IVA invalida lanza antes de salir a la red` (con un `emisor` de mentira): mensaje `CondicionIVAReceptorId invalida`.
- [ ] **Step 2: Correr y ver que falla**: `npm test` → FAIL en `sin emisor...`.
- [ ] **Step 3: Cambiar `lib/arca.js`.** `signCMS(xml, emisor)`, `getTA(emisor)` y `wsfeCall(emisor, method, paramsXml)` usan `emisor.certB64`, `emisor.keyB64`, `emisor.cuit` y `emisor.taKey` (esta es la clave de la fila de `arca_tokens`). `emitirFacturaC` toma `ptoVta` y `conceptoNum` de `emisor.puntoVenta` y `emisor.concepto`. Se eliminan las constantes `CUIT` y `TA_KEY` de módulo; `IS_PROD` y las URL quedan. La validación de `emisor` va primero.
- [ ] **Step 4: Correr y ver que pasa**: `npm test` → PASS.
- [ ] **Step 5: Commit**: `git commit -am "feat: emitirFacturaC recibe el emisor"`

---

### Task 3: El receptor ambiguo depende del emisor de la cuenta

**Files:**
- Modify: `lib/mercadopago.js` (`resolverReceptor` y `mapDocTipo`, líneas ~112-130)
- Test: `test/receptor.test.mjs`

**Interfaces:**
- Produces: `resolverReceptor(pago, emisorCuit: string)` y `mapDocTipo(identification, emisorCuit: string)`. Dejan de leer `process.env.ARCA_CUIT`.

- [ ] **Step 1: Escribir las pruebas** en `test/receptor.test.mjs` (importar de `../lib/mercadopago.js`):
  - `documento igual al emisor es ambiguo`: `resolverReceptor({ payer: { identification: { type: 'CUIT', number: '20111111112' } } }, '20111111112')` → `ambiguoAutoemisor === true`, `docTipo === 99`.
  - `documento de OTRO emisor no es ambiguo`: mismo pago con `emisorCuit` de Nadia (`'27123456780'`) → `{ docTipo: 80, docNro: '20111111112' }` y sin `ambiguoAutoemisor`.
  - `Point sigue siendo consumidor final`: `{ operation_type: 'pos_payment' }` → `{ docTipo: 99, docNro: '0' }`.
  - `sin documento es consumidor final`, `DNI mapea a 96`.
- [ ] **Step 2: Correr y ver que falla**: `npm test` → FAIL (los pagos de otro emisor salen ambiguos o la firma no coincide).
- [ ] **Step 3: Pasar `emisorCuit` como segundo parámetro** de ambas funciones y compararlo (solo dígitos) con el documento del pagador. Quitar la lectura de `process.env.ARCA_CUIT`.
- [ ] **Step 4: Correr y ver que pasa**: `npm test` → PASS.
- [ ] **Step 5: Commit**: `git commit -am "feat: receptor ambiguo segun el CUIT del emisor de la cuenta"`

---

### Task 4: Conectar los cuatro flujos al emisor de su cuenta

**Files:**
- Modify: `app/api/cron/movimientos/route.js`, `app/api/webhook/mercadopago/route.js`, `app/actions.js` (`triggerCron` y `facturarPendienteAction`)
- Modify: `lib/pausado.js` (sin cambios de valor; solo se importa `FACTURAR_DESDE` con `corteDe`)

**Interfaces:**
- Consumes: `getEmisor`, `corteDe` (tarea 1), `emitirFacturaC({ emisor, ... })` (tarea 2), `resolverReceptor(pago, emisor.cuit)` (tarea 3).

- [ ] **Step 1: Cron y "Procesar ahora" (loop por cuenta).** Al entrar a cada cuenta: `let emisor; try { emisor = getEmisor(cuentaId) } catch (err) { console.error(...); resultados.push({ cuenta: cuentaId, error: err.message }); continue }`. Reemplazar `FACTURAR_DESDE` por `corteDe(emisor, FACTURAR_DESDE)`, pasar `emisor.cuit` a `resolverReceptor` y `emisor` a `emitirFacturaC`.
- [ ] **Step 2: Webhook.** Mismo cambio, sin `continue`: si `getEmisor` lanza, loguear con `console.error` y responder 200 (el reintento de Mercado Pago no arregla una variable faltante).
- [ ] **Step 3: `facturarPendienteAction`.** `getEmisor(pendiente.cuenta)` dentro de `try`; si lanza, loguear y retornar sin emitir. Pasar `emisor` a `emitirFacturaC`. Corregir de paso `replace(/D/g, '')` por `replace(/\D/g, '')` en la limpieza de `docNro` (hoy quita la letra D y no los no-dígitos).
- [ ] **Step 4: Verificar**: `npm test` → PASS y `npx next build` → termina sin errores.
- [ ] **Step 5: Commit**: `git commit -am "feat: los flujos de facturacion usan el emisor de cada cuenta"`

---

### Task 5: Documentación y puesta en marcha

**Files:**
- Modify: `RESUMEN.md` (sección nueva "Dos emisores")

- [ ] **Step 1: Documentar** en `RESUMEN.md`: la tabla de variables por emisor, la regla de la clave de TA, el corte obligatorio por cuenta nueva y el orden de abajo.
- [ ] **Step 2: Puesta en marcha** (la ejecuta Guido; el agente no toca Vercel ni ARCA):
  1. Desplegar este cambio **sin tocar variables**. Verificar que el cron de Guido sigue funcionando: una corrida de `/api/cron/movimientos` sin errores nuevos y el dashboard sigue mostrando las facturas. El emisor actual no cambia, así que no hace falta pausar.
  2. Cargar las variables de Nadia: `ARCA_NADIA_CUIT`, `ARCA_NADIA_CERT_B64`, `ARCA_NADIA_PRIVATE_KEY_B64`, `ARCA_NADIA_PUNTO_VENTA` y `ARCA_NADIA_FACTURAR_DESDE` (la fecha de ese día), más `MP_ACCOUNT_2_ID=nadia`, `MP_ACCOUNT_2_TOKEN`, `MP_ACCOUNT_2_SECRET`. Redeploy.
  3. Verificar a mano con un cobro real chico de Nadia, usando el botón de pendientes, que la factura sale con su CUIT y su punto de venta.
- [ ] **Step 3: Commit**: `git commit -am "docs: dos emisores de ARCA"`
