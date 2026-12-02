-- Caja Veterinaria: libreta de pagadores por transferencia y aviso al facturador.
-- Pegar en Supabase > SQL Editor > Run (proyecto de la caja). Se puede correr más de una vez.
--
-- 1) public.mp_pagadores: clientes fijos que transfieren desde otro banco. La clave es el identificador de la
--    cuenta de origen que da Mercado Pago ('ext:<id>' o 'cta:<id>'); con eso la caja recuerda el CUIT y la
--    condición frente al IVA que se cargó una vez y los manda al facturador.
-- 2) Cuatro columnas nuevas en public.mp_ingresos para recordar a quién avisar y si el aviso ya salió.
--    ("create table if not exists" no modifica una tabla que ya existe: por eso las columnas van con alter.)
--
-- Igual que las otras mp_*: RLS sin ninguna policy y sin permisos para anon ni authenticated.
-- Solo las usan las funciones, con service_role. Los CUIT y nombres son datos de terceros.

begin;

create table if not exists public.mp_pagadores (
  cuenta text not null check (cuenta ~ '^[a-j]$'),
  clave text not null check (clave ~ '^(ext|cta):[A-Za-z0-9_-]{1,64}$'),
  nombre text check (nombre is null or char_length(nombre) <= 80),
  cuit text not null check (cuit ~ '^[0-9]{11}$'),
  condicion_iva integer not null check (condicion_iva in (1,4,5,6,7,8,9,10,13,15,16)),
  creado_en timestamptz not null default now(),
  primary key (cuenta, clave)
);

alter table public.mp_pagadores enable row level security;

revoke all on table public.mp_pagadores from public, anon, authenticated;
grant select, insert, update, delete on table public.mp_pagadores to service_role;

alter table public.mp_ingresos
  add column if not exists aviso_emisor text,
  add column if not exists aviso_cuit text,
  add column if not exists aviso_condicion integer,
  add column if not exists avisado_en timestamptz;

commit;
