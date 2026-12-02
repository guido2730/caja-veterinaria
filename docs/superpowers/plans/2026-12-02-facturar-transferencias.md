# Facturar las transferencias de otros bancos: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** que una transferencia de otro banco cobrada en la caja se facture sola en el facturador: con CUIT si el pagador es un cliente fijo de la libreta, y a Consumidor Final (documento 0) si no.

**Architecture:** la caja, al reservar un ingreso para una venta (`mp-ingresos` acción `usar`), avisa al facturador (`POST /api/venta-confirmada`) con el id del pago, el emisor y, si el pagador está en la libreta de la caja (`mp_pagadores`), su CUIT y condición de IVA. El facturador guarda el aviso (`ventas_caja`) y, cuando su cron encuentra ese pago como "documento igual al emisor", lo factura en vez de mandarlo a "Pendientes". Sin aviso, todo sigue como hoy.

**Tech Stack:** caja: Deno edge functions (JS) + Supabase Postgres + `index.html` sin build + tests `node --test`. Facturador: Next.js 15 + Supabase + `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-02-facturar-transferencias-design.md`
**Requiere antes:** `docs/superpowers/plans/2026-12-02-facturador-multi-emisor.md` (en `facturador-arca`, ya desplegado).

**Repos:** `C:\Users\guido\repos\facturador-arca` (rama `feat/ventas-caja`) tareas 1 a 3 · `C:\Users\guido\repos\caja-veterinaria` (rama `feat/facturar-transferencias`) tareas 4 a 9 · tarea 10 es de puesta en marcha.

## Global Constraints

- La caja **no emite** ni guarda certificados: solo avisa. La emisión es del facturador, siempre con su lock `reservarPago` antes de `emitirFacturaC`.
- Solo se factura un pago que la caja avisó como venta **y** cuyo documento de pagador es el del emisor (`ambiguoAutoemisor`). Todo lo demás sigue el camino actual.
- Receptor del aviso: CUIT válido (11 dígitos, dígito verificador correcto) y distinto del CUIT del emisor, o Consumidor Final: `docTipo 99`, `docNro '0'`, condición de IVA 5.
- Condiciones de IVA válidas: 1, 4, 5, 6, 7, 8, 9, 10, 13, 15, 16 (las de `lib/condicionIva.js` del facturador).
- El teléfono nunca habla con el facturador ni recibe el nombre del pagador fuera de la pantalla de la libreta.
- Una venta de la caja nunca falla por culpa del facturador: el aviso es de mejor esfuerzo con tiempo máximo de 5 s y reintento posterior.
- Secretos: `FACTURADOR_URL`, `FACTURADOR_SECRETO`, `FACTURADOR_EMISORES` (por ejemplo `a=guido,b=nadia`) en las funciones de la caja; `CAJA_SECRETO` en Vercel. Si falta alguno, la función de aviso está apagada y no se avisa nada.
- Caja: al cambiar `index.html` subir `CACHE` en `sw.js` de `caja-v39` a `caja-v40`. La interfaz es en español. Las tablas privadas llevan RLS sin policies y permisos solo para `service_role`.
- Los nombres de pagadores son datos personales: no van a logs ni a mensajes de error.

## Review Focus

1. El mismo aviso llegando dos veces (reintento, dos dispositivos): una sola fila y una sola factura.
2. CUIT de la libreta igual al del emisor, o con dígito verificador inválido: el facturador lo trata como "sin CUIT" (Consumidor Final) y nunca factura con él.
3. Aviso de una cuenta de cobro cuyo emisor no coincide con la cuenta de Mercado Pago que ve el cron: se ignora.
4. Facturador caído o lento al registrar una venta: la venta queda registrada y reservada; el aviso se reintenta en una llamada posterior y no se repite si ya salió.
5. Transferencia sin identificador de cuenta de origen (por ejemplo `account_fund`, nunca vista en una muestra real): aparece como "sin identificar" en la libreta, no se puede asignar y sale a Consumidor Final.

---

## Parte A: facturador (`facturador-arca`)

### Task 1: Reglas puras del aviso (`lib/ventasCaja.js`)

**Files:**
- Create: `lib/ventasCaja.js`
- Test: `test/ventasCaja.test.mjs`

**Interfaces:**
- Produces:
  - `cuitValido(texto: string): boolean`: 11 dígitos con dígito verificador (módulo 11, pesos 5,4,3,2,7,6,5,4,3,2).
  - `normalizarAviso(cuerpo: unknown, cuentasValidas: string[]): { ok: true, aviso: { pagoId: string, cuenta: string, cuit: string | null, condicionIVA: number | null } } | { ok: false, error: string }`. `pagoId` debe cumplir `/^\d{1,20}$/` y `cuenta` estar en `cuentasValidas`. Un `cuit` presente pero inválido pasa a `null` (no rechaza el aviso). Una `condicion_iva` inválida pasa a `null`.
  - `resolverAmbiguo(venta: { cuenta: string, doc_nro: string | null, condicion_iva: number | null } | null, cuentaId: string, emisorCuit: string): { docTipo: number, docNro: string, condicionIVA: number | null } | null`. `null` si no hay venta o es de otra cuenta; con CUIT válido y distinto del emisor devuelve `{ docTipo: 80, docNro, condicionIVA }`; si no, `{ docTipo: 99, docNro: '0', condicionIVA: 5 }`.
  - `atenderAviso({ headers, cuerpo }: { headers: Headers, cuerpo: unknown }, deps: { secreto: string | undefined, cuentasValidas: string[], guardar: (aviso) => Promise<void> }): Promise<{ status: number, cuerpo: object }>`. 503 si no hay `secreto`; 401 si `x-caja-secreto` no coincide (comparación en tiempo constante); 400 si `normalizarAviso` falla; 200 `{ ok: true }` si guarda.

- [ ] **Step 1: Escribir las pruebas** (`node:test`, importar `../lib/ventasCaja.js`). CUIT de prueba válidos: `20111111112`, `27123456780` (el dígito verificador de estos valores se calcula con la fórmula; el implementador ajusta los literales a unos válidos y deja uno inválido `20111111111`):
  - `cuitValido`: acepta uno válido, rechaza uno con dígito mal, rechaza 10 dígitos, rechaza texto.
  - `normalizarAviso`: acepta `{ pago_id: '123', cuenta: 'guido' }` (cuit y condición `null`); rechaza `pago_id: '12a'`; rechaza cuenta desconocida; con `cuit` inválido devuelve `cuit: null`; con `condicion_iva: 99` devuelve `condicionIVA: null`.
  - `resolverAmbiguo`: sin venta → `null`; venta de `nadia` consultada como `guido` → `null`; con CUIT válido → `{ docTipo: 80, ... }`; con CUIT igual al emisor → `{ docTipo: 99, docNro: '0', condicionIVA: 5 }`; sin CUIT → consumidor final.
  - `atenderAviso`: 503 sin secreto configurado; 401 con secreto equivocado; 400 con cuerpo inválido; 200 y `guardar` llamado una vez con el aviso normalizado.
- [ ] **Step 2: Correr y ver que falla**: `npm test` → FAIL (módulo inexistente).
- [ ] **Step 3: Implementar las cuatro funciones** en `lib/ventasCaja.js` con las firmas de arriba. Sin imports de `@/` ni de red, para poder probarlo con `node --test`.
- [ ] **Step 4: Correr y ver que pasa**: `npm test` → PASS.
- [ ] **Step 5: Commit**: `git add lib/ventasCaja.js test/ventasCaja.test.mjs && git commit -m "feat: reglas puras del aviso de venta de la caja"`

### Task 2: Tabla, guardado y endpoint `/api/venta-confirmada`

**Files:**
- Create: `sql/ventas-caja.sql`
- Modify: `lib/supabase.js` (agregar dos funciones)
- Create: `app/api/venta-confirmada/route.js`

**Interfaces:**
- Consumes: `atenderAviso` (tarea 1), `getCuentas` de `lib/cuentas.js`.
- Produces:
  - `guardarVentaCaja(aviso: { pagoId, cuenta, cuit, condicionIVA }): Promise<void>`: inserta en `ventas_caja`; si el id ya existe (código `23505`) no hace nada y no falla.
  - `getVentaCaja(pagoId: string): Promise<{ id, cuenta, doc_nro, condicion_iva } | null>`: lanza si la base falla.

- [ ] **Step 1: Escribir `sql/ventas-caja.sql`**: `ventas_caja (id text primary key check (id ~ '^[0-9]{1,20}$'), cuenta text not null, doc_nro text, condicion_iva integer, creado_en timestamptz not null default now())`, RLS activado sin policies, `revoke all ... from anon, authenticated`. Idempotente (`if not exists`). Aplicar en el SQL Editor de Supabase del facturador.
- [ ] **Step 2: Implementar `guardarVentaCaja` y `getVentaCaja`** en `lib/supabase.js` con el mismo estilo de errores que `reservarPago`. Columnas: `id` ← `aviso.pagoId`, `cuenta`, `doc_nro` ← `aviso.cuit`, `condicion_iva` ← `aviso.condicionIVA`.
- [ ] **Step 3: Crear la ruta** `POST` en `app/api/venta-confirmada/route.js`: lee `request.json()` (cuerpo inválido → 400), arma `deps = { secreto: process.env.CAJA_SECRETO, cuentasValidas: getCuentas().map((c) => c.id), guardar: guardarVentaCaja }` y devuelve `Response.json(resultado.cuerpo, { status: resultado.status })`. No loguea el cuerpo.
- [ ] **Step 4: Verificar**: `npx next build` sin errores. Prueba manual local con `curl -X POST .../api/venta-confirmada` sin secreto → 503 o 401, nunca 200.
- [ ] **Step 5: Commit**: `git add sql lib/supabase.js app/api/venta-confirmada && git commit -m "feat: endpoint para que la caja confirme ventas"`

### Task 3: Los flujos del facturador usan el aviso

**Files:**
- Modify: `app/api/cron/movimientos/route.js`, `app/api/webhook/mercadopago/route.js`, `app/actions.js` (`triggerCron`)

**Interfaces:**
- Consumes: `getVentaCaja` (tarea 2), `resolverAmbiguo` (tarea 1), `emisor` y `resolverReceptor(pago, emisor.cuit)` del plan multi-emisor.

- [ ] **Step 1: En el cron y en `triggerCron`**, dentro de la rama `ambiguoAutoemisor`: cambiar `const` por `let` en `docTipo`, `docNro`, `ambiguoAutoemisor`; obtener `venta` con `getVentaCaja(pagoId)` dentro de `try` (si lanza, loguear y seguir como pendiente); `const r = resolverAmbiguo(venta, cuentaId, emisor.cuit)`; si `r` no es `null`: asignar `docTipo`, `docNro`, guardar `condicionDeCaja = r.condicionIVA` y poner `ambiguoAutoemisor = false`, de modo que sigue el camino normal (exclusiones, reserva, emisión). Si es `null`: `registrarPendienteAmbiguo` como hoy.
- [ ] **Step 2: Condición de IVA**: donde hoy se llama `condicionParaReceptor({ docTipo, docNro }, condicionesIva)`, usar `condicionDeCaja ?? condicionParaReceptor(...)` (si `condicionDeCaja` es `null`, vale la regla de siempre; `99` sigue dando Consumidor Final).
- [ ] **Step 3: Webhook**: mismo cambio. El webhook no recibe transferencias bancarias, pero comparte la rama.
- [ ] **Step 4: Concepto y fuente**: el `fuente` de `reservarPago` en estos casos es el mismo que el flujo (`cron`, `webhook`, `manual`); no se agrega columna nueva.
- [ ] **Step 5: Verificar**: `npm test` y `npx next build` → sin errores.
- [ ] **Step 6: Commit**: `git commit -am "feat: facturar los pagos ambiguos que la caja confirmo como venta"`

---

## Parte B: caja (`caja-veterinaria`)

### Task 4: Reglas puras de la libreta (`_shared/pagadores.js`)

**Files:**
- Create: `supabase/functions/_shared/pagadores.js`
- Test: `test/pagadores.test.mjs`

**Interfaces:**
- Produces:
  - `clavePagador(pago: object): string | null`: `ext:<id>` con `point_of_interaction.transaction_data.bank_info.payer.external_account_id` si existe; si no, `cta:<id>` con `...bank_info.payer.account_id`; si no, `null`. El id solo puede tener `[A-Za-z0-9_-]`, máximo 64; si no cumple, `null`.
  - `nombrePagador(pago: object): string | null`: `...bank_info.payer.long_name` sin espacios de más, máximo 80 caracteres.
  - `cuitValido(texto: string): boolean`: igual regla que el facturador (módulo 11).
  - `CONDICIONES_IVA: ReadonlyArray<{ id: number, nombre: string }>` con las once condiciones válidas.
  - `CLAVE_PAGADOR: RegExp` = `/^(ext|cta):[A-Za-z0-9_-]{1,64}$/`.

- [ ] **Step 1: Escribir las pruebas** con pagos de mentira que tienen la forma vista en producción (solo la ruta `point_of_interaction.transaction_data.bank_info.payer`): clave `ext:` con id externo; clave `cta:` cuando solo hay `account_id` numérico; `null` si no hay ninguno; `null` si el id tiene un carácter no permitido; nombre recortado a 80; `cuitValido` (los mismos casos que el facturador); `CONDICIONES_IVA.map((c) => c.id)` es `[1, 4, 5, 6, 7, 8, 9, 10, 13, 15, 16]`.
- [ ] **Step 2: Correr y ver que falla**: `node --test test/pagadores.test.mjs` → FAIL.
- [ ] **Step 3: Implementar** el módulo con las firmas de arriba (nombres y textos de las condiciones: los de `lib/condicionIva.js` del facturador).
- [ ] **Step 4: Correr y ver que pasa**: `node --test test/pagadores.test.mjs` → PASS.
- [ ] **Step 5: Commit**: `git add supabase/functions/_shared/pagadores.js test/pagadores.test.mjs && git commit -m "feat: reglas de la libreta de pagadores"`

### Task 5: Cliente del facturador (`_shared/facturador.js`)

**Files:**
- Create: `supabase/functions/_shared/facturador.js`
- Test: `test/facturador.test.mjs`

**Interfaces:**
- Produces:
  - `emisoresDeEntorno(texto: string | undefined): Map<string, string>`: de `'a=guido,b=nadia'` a `Map { 'a' → 'guido', 'b' → 'nadia' }`. Las claves son una letra `a` a `j`; los valores cumplen `/^[a-z0-9_-]{1,32}$/`. Entradas inválidas se ignoran; texto vacío o `undefined` da un mapa vacío.
  - `avisarVenta({ url, secreto, pagoId, cuenta, cuit, condicionIVA }: { url: string, secreto: string, pagoId: string, cuenta: string, cuit: string | null, condicionIVA: number | null }, fetchImpl?: typeof fetch): Promise<boolean>`: `POST {url}/api/venta-confirmada` con cabecera `x-caja-secreto` y cuerpo `{ pago_id, cuenta, cuit, condicion_iva }`, tiempo máximo 5 s. `true` solo con respuesta 2xx. **Nunca lanza**: ante cualquier falla devuelve `false` y no escribe el cuerpo ni la URL en ningún log.

- [ ] **Step 1: Escribir las pruebas** con `fetch` de mentira: el mapa se arma bien y descarta `z=x`, `a=GUIDO!` y vacíos; `avisarVenta` manda la cabecera y el cuerpo exactos y devuelve `true` con 200; devuelve `false` con 500; devuelve `false` si `fetch` lanza; devuelve `false` si `fetch` no responde en 5 s (usar un `fetch` que respeta `signal`).
- [ ] **Step 2: Correr y ver que falla**: `node --test test/facturador.test.mjs` → FAIL.
- [ ] **Step 3: Implementar** con `AbortSignal.timeout(5000)`.
- [ ] **Step 4: Correr y ver que pasa** → PASS.
- [ ] **Step 5: Commit**: `git commit -am "feat: cliente del aviso al facturador"`

### Task 6: Tablas, repositorio y variables opcionales

**Files:**
- Create: `supabase/pagadores-mp.sql`
- Modify: `supabase/functions/_shared/repo.js` (sección de ingresos), `supabase/functions/_shared/http.js` (`leerSecretos`)

**Interfaces:**
- Produces (en `crearRepo(db)`):
  - `listarPagadores(cuenta: string): Promise<Array<{ clave, nombre, cuit, condicion_iva }>>`
  - `leerPagador(cuenta: string, clave: string): Promise<{ nombre, cuit, condicion_iva } | null>`
  - `guardarPagador(fila: { cuenta, clave, nombre, cuit, condicion_iva }): Promise<void>` (upsert por `cuenta, clave`)
  - `borrarPagador(cuenta: string, clave: string): Promise<void>`
  - `ingresosSinAvisar(cuenta: string, desdeIso: string, limite: number): Promise<Array<{ ingreso_id, aviso_emisor, aviso_cuit, aviso_condicion }>>`: filas con `aviso_emisor` no nulo y `avisado_en` nulo, con `usado_en >= desdeIso`, las más viejas primero.
  - `marcarAvisado(cuenta: string, ingresoId: string, ahoraIso: string): Promise<void>`
- `usarIngreso(fila)` ya existente acepta además `aviso_emisor`, `aviso_cuit`, `aviso_condicion`.
- `leerSecretos` agrega a `env` las variables opcionales `FACTURADOR_URL`, `FACTURADOR_SECRETO`, `FACTURADOR_EMISORES` cuando existen, sin exigirlas.

- [ ] **Step 1: Escribir `supabase/pagadores-mp.sql`** (idempotente, mismo estilo y comentarios que `ingresos-mp.sql`): crea `public.mp_pagadores (cuenta text check (cuenta ~ '^[a-j]$'), clave text check (clave ~ '^(ext|cta):[A-Za-z0-9_-]{1,64}$'), nombre text, cuit text not null check (cuit ~ '^[0-9]{11}$'), condicion_iva integer not null check (condicion_iva in (1,4,5,6,7,8,9,10,13,15,16)), creado_en timestamptz default now(), primary key (cuenta, clave))` con RLS y permisos como `mp_ingresos`; y `alter table public.mp_ingresos add column if not exists aviso_emisor text, add column if not exists aviso_cuit text, add column if not exists aviso_condicion integer, add column if not exists avisado_en timestamptz`.
- [ ] **Step 2: Agregar los métodos** al repo con el mismo estilo (`ejecutar(...)`). Cubiertos por las pruebas de las tareas 7 y 8 con un repo de mentira; acá se prueba solo que `crearRepo` los expone: en `test/pagadores.test.mjs` agregar `crearRepo` de mentira que verifica los nombres.
- [ ] **Step 3: Cambiar `leerSecretos`** para copiar al `env` las tres variables opcionales.
- [ ] **Step 4: Correr** `node --test test/` → PASS.
- [ ] **Step 5: Commit**: `git add supabase && git commit -m "feat: tablas y repositorio de la libreta y del aviso"`

### Task 7: `mp-ingresos` avisa al facturador al reservar un ingreso

**Files:**
- Modify: `supabase/functions/_shared/ingresos.js` (`usar`, `buscar`)
- Modify: `test/ingresos.test.mjs` (el `repoCon` de mentira gana los métodos de la tarea 6)

**Interfaces:**
- Consumes: `clavePagador` (tarea 4), `avisarVenta` y `emisoresDeEntorno` (tarea 5), métodos del repo (tarea 6).
- `usar` responde igual que hoy (`{ ok: true, fecha }`); el aviso no cambia su respuesta ni su código.

- [ ] **Step 1: Escribir las pruebas** (en `test/ingresos.test.mjs`, con `env` que incluye `FACTURADOR_URL`, `FACTURADOR_SECRETO`, `FACTURADOR_EMISORES: 'a=guido'`):
  - `usar con pagador en la libreta avisa con su CUIT`: el pago de mentira trae `bank_info.payer.external_account_id: 'abc'`; el repo tiene `mp_pagadores` con `ext:abc` → `{ cuit, condicion_iva: 6 }`; se verifica que `fetch` recibió `POST` a `.../api/venta-confirmada` con `cuenta: 'guido'`, ese `cuit` y `condicion_iva: 6`, y que `avisado_en` quedó marcado.
  - `usar sin pagador conocido avisa sin CUIT` (`cuit: null`).
  - `usar con el facturador caído reserva igual y deja el aviso pendiente`: `fetch` falla → respuesta 200 `{ ok: true }`, el ingreso queda reservado, `avisado_en` nulo.
  - `la siguiente llamada reintenta los avisos pendientes de esa cuenta` (`buscar` o `usar`) y marca los enviados; un ingreso ya avisado no se reenvía.
  - `sin FACTURADOR_URL no se avisa nada` y `cuenta sin emisor en FACTURADOR_EMISORES no se avisa` (no hay llamadas a `fetch` al facturador).
  - `usar repetido (misma venta) no avisa dos veces`.
- [ ] **Step 2: Correr y ver que falla**: `node --test test/ingresos.test.mjs` → FAIL en los casos nuevos.
- [ ] **Step 3: Implementar en `usar`**, después de validar el pago (`p`) y antes de `usarIngreso`: calcular `clave = clavePagador(p)`; si hay `FACTURADOR_URL`, `FACTURADOR_SECRETO` y emisor para `cuenta`, leer `leerPagador(cuenta, clave)` si `clave` no es `null` (si lanza, tratar como sin libreta) y completar `aviso_emisor`, `aviso_cuit`, `aviso_condicion` en la fila. Si `usarIngreso` reserva (no si ya estaba), llamar `avisarVenta`; con `true`, `marcarAvisado`. El fallo de aviso o de `marcarAvisado` nunca cambia la respuesta. Al inicio de `buscar` y de `usar`, reintentar hasta 10 pendientes de `ingresosSinAvisar(cuenta, hace 3 días, 10)` con `Promise.allSettled`.
- [ ] **Step 4: Correr y ver que pasa** → PASS (todo `test/`).
- [ ] **Step 5: Commit**: `git commit -am "feat: avisar al facturador cuando una transferencia queda como venta"`

### Task 8: Acciones de la libreta en `mp-ingresos`

**Files:**
- Modify: `supabase/functions/_shared/ingresos.js` (`ACCIONES`)
- Test: `test/ingresos.test.mjs`

**Interfaces:**
- Produces, como nuevas acciones de `atenderIngresos` (todas exigen `cuenta` válida y sesión, igual que hoy):
  - `pagadores`: `{ cuenta, dias? }` → `{ pagadores: Array<{ clave: string | null, nombre: string | null, ultimo: { id, fecha, monto }, asignado: { cuit, condicion_iva } | null }>, incompleto: boolean }`. Busca como `buscar` (transferencias aprobadas de esa cuenta, 7 días por defecto), agrupa por `clave` (los sin clave van cada uno como fila con `clave: null`), ordena del más nuevo al más viejo, máximo 30 filas.
  - `asignar_pagador`: `{ cuenta, clave, nombre?, cuit, condicion_iva }` → `{ ok: true }`. 400 si `clave` no cumple `CLAVE_PAGADOR`, si `cuit` no es válido o si la condición no está en `CONDICIONES_IVA`.
  - `quitar_pagador`: `{ cuenta, clave }` → `{ ok: true }`.

- [ ] **Step 1: Escribir las pruebas**: `pagadores` agrupa dos transferencias de la misma `clave` en una fila con la más nueva en `ultimo`; una transferencia sin clave sale con `clave: null` y no se puede asignar; marca `asignado` si la clave está en la libreta; `asignar_pagador` guarda con CUIT válido; rechaza CUIT inválido, clave mal formada y condición fuera de lista; `quitar_pagador` borra.
- [ ] **Step 2: Correr y ver que falla** → FAIL.
- [ ] **Step 3: Implementar** las tres acciones reutilizando la consulta y los filtros de `buscar` (`esDeEstaCuenta`, `esTransferenciaAprobada`). Los mensajes de error no incluyen el CUIT ni el nombre.
- [ ] **Step 4: Correr y ver que pasa** → PASS.
- [ ] **Step 5: Commit**: `git commit -am "feat: acciones de la libreta de pagadores en mp-ingresos"`

### Task 9: Pantalla "Pagadores por transferencia" en Configuración

**Files:**
- Modify: `index.html` (función `vConfig`, junto a `mpCuentasHtml` en la sección "Cuentas de cobro", línea ~786; nuevas funciones `mpPagadoresHtml`, `mpPagadoresCargar`, `mpPagadorAsignar`, `mpPagadorQuitar`)
- Modify: `sw.js` (`CACHE = 'caja-v40'`)
- Test: `test/pantallas-app.test.mjs`

**Interfaces:**
- Consumes: las acciones de la tarea 8 vía `mpFuncion('mp-ingresos', { accion, cuenta, ... })`.

- [ ] **Step 1: Escribir las pruebas** (con el `servidorFalso` de `test/transferencia-app.test.mjs`, que ya simula `mp-ingresos`): Configuración muestra la tarjeta "Pagadores por transferencia" solo si hay una cuenta de cobro conectada; al abrirla lista `nombre`, monto y fecha del último movimiento y "Cliente fijo" cuando está asignado (con el CUIT de la libreta); una fila con `clave: null` muestra "Sin identificar" y no ofrece asignar; asignar pide CUIT y condición de IVA (lista de las once), valida el CUIT antes de llamar al servidor y, si el servidor responde error, muestra el mensaje sin cerrar el diálogo; quitar pide confirmación.
- [ ] **Step 2: Correr y ver que falla**: `node --test test/pantallas-app.test.mjs` → FAIL.
- [ ] **Step 3: Implementar** las funciones con el estilo de `mpCuentasHtml` (tarjeta `.card`, `esc()` en todo texto del servidor, `modal(...)` para el formulario). La lista se carga al tocar un botón "Ver pagadores" por cuenta (no al abrir Configuración, para no pegarle a Mercado Pago en cada visita).
- [ ] **Step 4: Subir `CACHE`** en `sw.js` a `caja-v40` y correr `node --test test/` → PASS completo.
- [ ] **Step 5: Commit**: `git add index.html sw.js test && git commit -m "feat: pantalla de pagadores por transferencia"`

---

## Parte C: puesta en marcha

### Task 10: Activación sin duplicar (la hace Guido; el agente no toca producción)

**Files:**
- Modify: `CLAUDE.md` (caja: sección de datos, un párrafo sobre `mp_pagadores` y el aviso), `RESUMEN.md` (facturador: sección "Ventas confirmadas por la caja")

- [ ] **Step 1: Desplegar sin activar.** Aplicar `sql/ventas-caja.sql` (Supabase del facturador) y `supabase/pagadores-mp.sql` (Supabase de la caja). Desplegar el facturador y las funciones de la caja con `supabase functions deploy mp-ingresos --no-verify-jwt`. Sin las variables `FACTURADOR_*`, la caja no avisa: nada cambia.
- [ ] **Step 2: Verificar la libreta con una transferencia real por CVU.** En Configuración → Pagadores, la fila de esa transferencia debe aparecer con nombre. Si sale "Sin identificar", Mercado Pago no da identificador para ese tipo (`account_fund`): avisar antes de seguir, porque entonces la libreta no sirve y todo sale a Consumidor Final.
- [ ] **Step 3: 🛑 PAUSA recomendada.** Poner `SISTEMA_PAUSADO = true` en `lib/pausado.js` y desplegar el facturador. Sin la pausa no hay riesgo de duplicado por el lock, pero el corte nuevo tiene que quedar fijo antes de que llegue el primer aviso.
- [ ] **Step 4: Fijar el corte de cada emisor.** Cargar `ARCA_GUIDO_FACTURAR_DESDE` y `ARCA_NADIA_FACTURAR_DESDE` con la fecha y hora de la activación, y `CAJA_SECRETO` (un valor largo aleatorio). Redeploy. Todo pago aprobado antes de esa hora se saltea, así que lo facturado a mano hasta entonces no se vuelve a emitir.
- [ ] **Step 5: Encender la caja.** Cargar en las funciones de la caja `FACTURADOR_URL` (la URL del facturador), `FACTURADOR_SECRETO` (el mismo valor que `CAJA_SECRETO`) y `FACTURADOR_EMISORES` (por ejemplo `a=guido,b=nadia`, según las cuentas de cobro). Sacar la pausa y desplegar.
- [ ] **Step 6: Primera transferencia de prueba** chica: debe salir una Factura C a Consumidor Final en el dashboard y un `avisado_en` cargado en `mp_ingresos`. **A partir de este paso no se facturan a mano las transferencias que pasan por la caja.**
- [ ] **Step 7: Documentar y commitear** `CLAUDE.md` y `RESUMEN.md`.
