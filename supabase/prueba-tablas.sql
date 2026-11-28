-- Caja Veterinaria: tablas de prueba (prueba_*), las que usa la app en localhost.
-- Pegar en Supabase > SQL Editor > Run.
--
-- Mismas columnas, RLS y policy que schema.sql, en tablas aparte. Solo crea las
-- prueba_*: no toca las tablas de la caja ni sus policies. No borra nada.
-- Se puede correr más de una vez. Va en una transacción: si algo falla, no queda
-- nada a medias.

begin;

do $$
declare t text;
begin
  foreach t in array array['prueba_products','prueba_services','prueba_movements',
                           'prueba_sessions','prueba_stocklog','prueba_settings',
                           'prueba_photos'] loop
    execute format('create table if not exists public.%I (
      id text primary key,
      data jsonb not null,
      updated_at timestamptz not null default now()
    )', t);
    execute format('alter table public.%I enable row level security', t);

    -- Se crea solo si falta, así no hace falta borrar ninguna policy.
    if not exists (select 1 from pg_catalog.pg_policies p
                    where p.schemaname = 'public' and p.tablename = t
                      and p.policyname = 'solo usuarios autenticados') then
      execute format('create policy "solo usuarios autenticados" on public.%I
        for all to authenticated using (true) with check (true)', t);
    end if;

    -- Permisos explícitos: nada sin sesión; con sesión, leer y escribir.
    execute format('revoke all on table public.%I from public, anon, authenticated', t);
    execute format('grant select, insert, update, delete on table public.%I
      to authenticated, service_role', t);
  end loop;
end $$;

commit;
