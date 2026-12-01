-- Caja Veterinaria: tabla privada para reservar los ingresos por transferencia (mp-ingresos).
-- Pegar en Supabase > SQL Editor > Run.
--
-- Solo crea public.mp_ingresos: no toca ninguna otra tabla. Se puede correr más de una vez.
-- Cada ingreso de plata (el número de operación de Mercado Pago) se puede reservar para una sola
-- venta: la clave primaria lo garantiza aunque dos dispositivos lo intenten a la vez.
--
-- Igual que las otras mp_*: RLS sin ninguna policy y sin permisos para anon ni authenticated.
-- Solo la usan las funciones, con service_role.

begin;

create table if not exists public.mp_ingresos (
  cuenta text not null check (cuenta ~ '^[a-j]$'),
  ingreso_id text not null check (ingreso_id ~ '^[0-9]{1,20}$'),
  venta_id text not null check (venta_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  dispositivo text not null check (dispositivo ~ '^[A-Za-z0-9_-]{1,64}$'),
  monto numeric(12,2) not null check (monto > 0),
  usado_en timestamptz not null default now(),
  primary key (cuenta, ingreso_id)
);

alter table public.mp_ingresos enable row level security;

revoke all on table public.mp_ingresos from public, anon, authenticated;
grant select, insert, update, delete on table public.mp_ingresos to service_role;

commit;
