-- Caja Veterinaria: prueba de las tablas privadas del cobro con Mercado Pago.
-- Pegar en Supabase > SQL Editor > Run, después de correr cobro-mp.sql.
--
-- Solo toca objetos mp_*. Todo va en una transacción que termina en rollback:
-- no queda ningún dato.
-- Si termina sin errores, pasó. Si algo falla, aparece un error con el motivo
-- (y tampoco queda nada guardado).
-- Usa las cuentas 'i' y 'j': no tienen que tener cobros abiertos.

begin;

set local plpgsql.check_asserts = on;

-- 1. Permisos, RLS y definición de la función.
do $$
declare
  v_tabla text;
  v_rol text;
  v_permiso text;
  v_funcion constant text := 'public.mp_tomar_registro(uuid,text,boolean)';
begin
  foreach v_tabla in array array['mp_conexiones','mp_autorizaciones','mp_cobros'] loop
    foreach v_rol in array array['anon','authenticated'] loop
      foreach v_permiso in array array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER'] loop
        assert not has_table_privilege(v_rol, 'public.' || v_tabla, v_permiso),
          format('%s tiene %s sobre %s', v_rol, v_permiso, v_tabla);
      end loop;
      foreach v_permiso in array array['SELECT','INSERT','UPDATE','REFERENCES'] loop
        assert not has_any_column_privilege(v_rol, 'public.' || v_tabla, v_permiso),
          format('%s tiene %s sobre alguna columna de %s', v_rol, v_permiso, v_tabla);
      end loop;
    end loop;

    foreach v_permiso in array array['SELECT','INSERT','UPDATE','DELETE'] loop
      assert has_table_privilege('service_role', 'public.' || v_tabla, v_permiso),
        format('service_role no tiene %s sobre %s', v_permiso, v_tabla);
    end loop;

    assert (select c.relrowsecurity from pg_catalog.pg_class c
             where c.oid = ('public.' || v_tabla)::regclass),
      format('%s no tiene RLS activado', v_tabla);
    assert not exists (select 1 from pg_catalog.pg_policies p
                        where p.schemaname = 'public' and p.tablename = v_tabla),
      format('%s no tiene que tener ninguna policy', v_tabla);
  end loop;

  -- has_function_privilege también cuenta lo que se hereda de public.
  assert not has_function_privilege('anon', v_funcion, 'EXECUTE'),
    'anon puede ejecutar mp_tomar_registro';
  assert not has_function_privilege('authenticated', v_funcion, 'EXECUTE'),
    'authenticated puede ejecutar mp_tomar_registro';
  assert has_function_privilege('service_role', v_funcion, 'EXECUTE'),
    'service_role no puede ejecutar mp_tomar_registro';

  assert (select not p.prosecdef from pg_catalog.pg_proc p
           where p.oid = v_funcion::regprocedure),
    'mp_tomar_registro tiene que ser security invoker';
  -- Postgres guarda "set search_path = ''" como search_path="".
  assert (select 'search_path=""' = any (p.proconfig)
            from pg_catalog.pg_proc p
           where p.oid = v_funcion::regprocedure),
    'mp_tomar_registro tiene que tener el search_path vacío';
end $$;

-- 2. Un solo cobro abierto por cuenta y vía, y valores permitidos.
do $$
declare
  v_estado text;
  v_fallo boolean;
begin
  assert not exists (select 1 from public.mp_cobros c
                      where c.cuenta in ('i','j')
                        and c.estado in ('creando','pendiente','cancelando')),
    'Hay cobros abiertos en las cuentas i o j: la prueba necesita esas cuentas libres';

  insert into public.mp_cobros (cuenta, via, monto, estado, order_id)
  values ('i', 'qr', 100.50, 'creando', 'test-order-1');

  foreach v_estado in array array['creando','pendiente','cancelando'] loop
    v_fallo := false;
    begin
      insert into public.mp_cobros (cuenta, via, monto, estado)
      values ('i', 'qr', 200, v_estado);
    exception when unique_violation then
      v_fallo := true;
    end;
    assert v_fallo,
      format('Se permitió un segundo cobro abierto (%s) en la misma cuenta y vía', v_estado);
  end loop;

  -- Otra cuenta, u otra vía, conviven. Si el índice está mal, falla el insert.
  insert into public.mp_cobros (cuenta, via, monto, estado)
  values ('j', 'qr', 100, 'pendiente');
  insert into public.mp_cobros (cuenta, via, monto, estado)
  values ('i', 'point', 100, 'cancelando');

  -- Los cobros terminados no ocupan el lugar.
  foreach v_estado in array array['acreditado','cancelado','vencido','fallido','descartado'] loop
    insert into public.mp_cobros (cuenta, via, monto, estado)
    values ('i', 'qr', 100, v_estado);
  end loop;

  v_fallo := false;
  begin
    insert into public.mp_cobros (cuenta, via, monto, estado, order_id)
    values ('i', 'qr', 100, 'acreditado', 'test-order-1');
  exception when unique_violation then
    v_fallo := true;
  end;
  assert v_fallo, 'Se permitieron dos cobros con el mismo order_id';

  v_fallo := false;
  begin
    insert into public.mp_cobros (cuenta, via, monto, estado)
    values ('k', 'qr', 100, 'fallido');
  exception when check_violation then
    v_fallo := true;
  end;
  assert v_fallo, 'mp_cobros aceptó una cuenta fuera de a..j';

  v_fallo := false;
  begin
    insert into public.mp_cobros (cuenta, via, monto, estado)
    values ('i', 'efectivo', 100, 'fallido');
  exception when check_violation then
    v_fallo := true;
  end;
  assert v_fallo, 'mp_cobros aceptó una vía distinta de qr o point';

  v_fallo := false;
  begin
    insert into public.mp_cobros (cuenta, via, monto, estado)
    values ('i', 'qr', 100, 'otro');
  exception when check_violation then
    v_fallo := true;
  end;
  assert v_fallo, 'mp_cobros aceptó un estado desconocido';

  v_fallo := false;
  begin
    insert into public.mp_conexiones (cuenta) values ('ab');
  exception when check_violation then
    v_fallo := true;
  end;
  assert v_fallo, 'mp_conexiones aceptó una cuenta fuera de a..j';

  v_fallo := false;
  begin
    insert into public.mp_autorizaciones (state_hash, cuenta, verifier, vence_en)
    values ('test-state', 'A', 'test-verifier', now());
  exception when check_violation then
    v_fallo := true;
  end;
  assert v_fallo, 'mp_autorizaciones aceptó una cuenta fuera de a..j';
end $$;

-- 3. mp_tomar_registro: qué dispositivo registra la venta.
do $$
declare
  v_id uuid;
  v_estado text;
begin
  -- El que creó el cobro lo toma; otro, sin forzar, no.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo)
  values ('i', 'qr', 100, 'acreditado', 'disp-a')
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-b', false) is false,
    'Otro dispositivo tomó el registro sin forzar';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) is null,
    'Un intento rechazado igual cambió registra';
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is true,
    'El creador no pudo tomar el registro';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) = 'disp-a',
    'registra no quedó en el creador';
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is true,
    'El creador no pudo volver a pedir un registro que ya era suyo';
  assert public.mp_tomar_registro(v_id, 'disp-b', true) is false,
    'Forzando se le sacó el registro a otro dispositivo';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) = 'disp-a',
    'Forzando se cambió un registro que tenía otro';

  -- Forzando, otro dispositivo lo toma solo si está libre.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo)
  values ('i', 'qr', 100, 'acreditado', 'disp-a')
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-b', true) is true,
    'Forzando no se pudo tomar un registro libre';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) = 'disp-b',
    'registra no quedó en el dispositivo que forzó';
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'El creador tomó un registro que tenía otro';
  assert public.mp_tomar_registro(v_id, 'disp-a', true) is false,
    'El creador, forzando, tomó un registro que tenía otro';
  assert public.mp_tomar_registro(v_id, 'disp-c', true) is false,
    'Un tercer dispositivo tomó un registro ocupado';
  assert public.mp_tomar_registro(v_id, 'disp-b', true) is true,
    'El que forzó no pudo volver a pedir su registro';
  assert public.mp_tomar_registro(v_id, 'disp-b', false) is true,
    'El que ya tiene el registro no pudo volver a pedirlo sin forzar';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) = 'disp-b',
    'Al volver a pedirlo cambió registra';

  -- Ya registrado y libre: nadie lo toma.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo, registrado_en)
  values ('i', 'qr', 100, 'acreditado', 'disp-a', now())
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'El creador tomó un cobro ya registrado';
  assert public.mp_tomar_registro(v_id, 'disp-b', true) is false,
    'Forzando se tomó un cobro ya registrado';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) is null,
    'Cambió registra en un cobro ya registrado';

  -- Ya registrado: tampoco el que lo tenía.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo, registra, registrado_en)
  values ('i', 'qr', 100, 'acreditado', 'disp-a', 'disp-a', now())
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'Dio true en un cobro que ese dispositivo ya había registrado';
  assert public.mp_tomar_registro(v_id, 'disp-a', true) is false,
    'Forzando dio true en un cobro ya registrado';

  -- Ni acreditado ni sin_verificar: no se puede registrar en ningún estado.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo, sin_verificar)
  values ('j', 'point', 100, 'pendiente', 'disp-a', false)
  returning id into v_id;

  foreach v_estado in array array['creando','pendiente','cancelando','cancelado','vencido','fallido','descartado'] loop
    update public.mp_cobros set estado = v_estado where id = v_id;
    assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
      format('El creador tomó un cobro %s sin acreditar ni sin_verificar', v_estado);
    assert public.mp_tomar_registro(v_id, 'disp-a', true) is false,
      format('Forzando se tomó un cobro %s sin acreditar ni sin_verificar', v_estado);
  end loop;
  assert (select c.registra from public.mp_cobros c where c.id = v_id) is null,
    'Cambió registra en un cobro que no se puede registrar';

  -- sin_verificar habilita el registro aunque no esté acreditado.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo, sin_verificar)
  values ('i', 'qr', 100, 'vencido', 'disp-a', true)
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-a', false) is true,
    'No se pudo tomar un cobro marcado sin_verificar';

  -- descartado no se registra nunca, ni siquiera con sin_verificar.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo, sin_verificar)
  values ('i', 'qr', 100, 'descartado', 'disp-a', true)
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'El creador tomó un cobro descartado';
  assert public.mp_tomar_registro(v_id, 'disp-b', true) is false,
    'Forzando se tomó un cobro descartado';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) is null,
    'Cambió registra en un cobro descartado';

  -- Tampoco el dispositivo que ya lo tenía.
  update public.mp_cobros set registra = 'disp-a' where id = v_id;
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'Dio true en un cobro descartado al que ya tenía el registro';
  assert public.mp_tomar_registro(v_id, 'disp-a', true) is false,
    'Forzando dio true en un cobro descartado al que ya tenía el registro';

  -- Tener el registro no alcanza si el cobro dejó de ser registrable.
  update public.mp_cobros set estado = 'cancelado', sin_verificar = false where id = v_id;
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'Dio true en un cobro no registrable al que ya tenía el registro';

  -- Acreditado tarde (tardio): la app no lo registra sola, ni el creador.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo)
  values ('i', 'qr', 100, 'acreditado', 'disp-a')
  returning id into v_id;

  assert (select c.tardio from public.mp_cobros c where c.id = v_id) is false,
    'tardio tiene que ser false por defecto';
  update public.mp_cobros set tardio = true where id = v_id;

  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'El creador tomó sin forzar un cobro acreditado tarde';
  assert public.mp_tomar_registro(v_id, 'disp-b', false) is false,
    'Otro dispositivo tomó sin forzar un cobro acreditado tarde';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) is null,
    'Un intento rechazado cambió registra en un cobro acreditado tarde';
  assert public.mp_tomar_registro(v_id, 'disp-a', true) is true,
    'Forzando no se pudo tomar un cobro acreditado tarde';
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is true,
    'En un cobro tardío, el que tiene el registro no pudo volver a pedirlo sin forzar';
  assert public.mp_tomar_registro(v_id, 'disp-b', true) is false,
    'Forzando se sacó el registro de un cobro tardío a otro dispositivo';

  -- En un cobro tardío, otro dispositivo también puede tomarlo forzando.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo, tardio)
  values ('i', 'qr', 100, 'acreditado', 'disp-a', true)
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, 'disp-b', true) is true,
    'Forzando, otro dispositivo no pudo tomar un cobro tardío libre';
  assert public.mp_tomar_registro(v_id, 'disp-b', false) is true,
    'El que forzó un cobro tardío no pudo volver a pedirlo sin forzar';
  assert public.mp_tomar_registro(v_id, 'disp-a', false) is false,
    'El creador tomó un cobro tardío que tenía otro';

  -- Sin dispositivo no se asigna nada.
  insert into public.mp_cobros (cuenta, via, monto, estado, dispositivo)
  values ('i', 'qr', 100, 'acreditado', 'disp-a')
  returning id into v_id;

  assert public.mp_tomar_registro(v_id, null, true) is false,
    'Dio true con el dispositivo nulo';
  assert public.mp_tomar_registro(v_id, '', true) is false,
    'Dio true con el dispositivo vacío';
  assert (select c.registra from public.mp_cobros c where c.id = v_id) is null,
    'Cambió registra con un dispositivo nulo o vacío';
  assert public.mp_tomar_registro(v_id, 'disp-b', null) is false,
    'p_forzar nulo se tomó como forzar';

  assert public.mp_tomar_registro(gen_random_uuid(), 'disp-a', true) is false,
    'Dio true con un cobro que no existe';
end $$;

rollback;
