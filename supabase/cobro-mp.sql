-- Caja Veterinaria: tablas privadas para el cobro con Mercado Pago (QR y Point).
-- Pegar en Supabase > SQL Editor > Run. Después correr test-cobro-mp.sql.
--
-- Solo crea objetos mp_*: no toca las tablas de la caja. Se puede correr más de una vez.
-- Va en una transacción: si algo falla, no queda nada a medias.
--
-- Las tres tablas tienen RLS sin ninguna policy y sin permisos para anon ni
-- authenticated: desde el navegador no se leen. Solo las usan las funciones,
-- con service_role.
--
-- "create table if not exists" no modifica una tabla que ya existe: si más
-- adelante cambian las columnas, hace falta otro script.

begin;

-- Permisos de cada cuenta conectada y su caja y posnet.
create table if not exists public.mp_conexiones (
  cuenta text primary key check (cuenta ~ '^[a-j]$'),
  mp_user_id text,
  access_token_cifrado text,
  refresh_token_cifrado text,
  vence_en timestamptz,
  requiere_reconectar boolean not null default false,
  external_pos_id text,
  pos_nombre text,
  qr_imagen text,
  terminal_id text
);

-- Autorizaciones en curso (OAuth con PKCE).
create table if not exists public.mp_autorizaciones (
  state_hash text primary key,
  cuenta text not null check (cuenta ~ '^[a-j]$'),
  verifier text not null,
  vence_en timestamptz not null,
  usado_en timestamptz
);

create table if not exists public.mp_cobros (
  id uuid primary key default gen_random_uuid(),
  cuenta text not null check (cuenta ~ '^[a-j]$'),
  via text not null check (via in ('qr','point')),
  monto numeric(12,2) not null check (monto > 0),
  estado text not null default 'creando' check (estado in
    ('creando','pendiente','cancelando','acreditado','cancelado','vencido','fallido','descartado')),
  mp_user_id text,
  order_id text unique,
  qr_data text,
  venta jsonb,
  sesion_id text,
  dispositivo text,        -- el que creó el cobro
  registra text,           -- el que tiene asignado registrar la venta
  registrado_en timestamptz,
  sin_verificar boolean not null default false,
  tardio boolean not null default false,  -- se acreditó ya cancelado, vencido o fallido
  acreditado_en timestamptz,
  expira_en timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Un solo cobro abierto por cuenta y vía.
create unique index if not exists mp_cobros_abierto_unico
  on public.mp_cobros (cuenta, via)
  where estado in ('creando','pendiente','cancelando');

alter table public.mp_conexiones enable row level security;
alter table public.mp_autorizaciones enable row level security;
alter table public.mp_cobros enable row level security;

-- Supabase puede dar permisos a anon y authenticated sobre lo nuevo: se quitan.
revoke all on table public.mp_conexiones, public.mp_autorizaciones, public.mp_cobros
  from public, anon, authenticated;
grant select, insert, update, delete
  on table public.mp_conexiones, public.mp_autorizaciones, public.mp_cobros
  to service_role;

-- Asigna a un dispositivo el registro de la venta de un cobro.
-- Es un solo update con todas las condiciones: si dos dispositivos llaman a la
-- vez, el segundo espera el bloqueo de la fila, vuelve a evaluar las condiciones
-- sobre la fila ya cambiada y recibe false.
--   * El cobro tiene que estar acreditado o marcado sin_verificar, y nunca
--     descartado.
--   * Nunca si ya se registró o si lo tiene otro dispositivo.
--   * El que ya lo tiene recibe true al volver a pedirlo, con o sin p_forzar.
--   * Si está libre, sin p_forzar solo lo toma el dispositivo que creó el cobro,
--     y ni siquiera ese si es tardio: la app no lo registra sola.
create or replace function public.mp_tomar_registro(
  p_cobro uuid, p_dispositivo text, p_forzar boolean
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_dispositivo is null or p_dispositivo = '' then
    return false;
  end if;

  update public.mp_cobros as c
     set registra = p_dispositivo,
         updated_at = now()
   where c.id = p_cobro
     and c.registrado_en is null
     and c.estado <> 'descartado'
     and (c.estado = 'acreditado' or c.sin_verificar)
     and (c.registra = p_dispositivo
          or (c.registra is null
              and (p_forzar is true
                   or (c.dispositivo = p_dispositivo and not c.tardio))));

  return found;
end $$;

revoke all on function public.mp_tomar_registro(uuid, text, boolean)
  from public, anon, authenticated;
grant execute on function public.mp_tomar_registro(uuid, text, boolean)
  to service_role;

commit;
