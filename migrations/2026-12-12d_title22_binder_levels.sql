-- MAR + ADL levels per person (step 1 of 3: the database).
-- 2026-12-12. DRAFT: NOT RUN. Eli runs it in the Supabase SQL editor of the
-- Title22 project (address starts with nwlhsshvqmbhemhxcran).
--
-- WHAT IT DOES
--   * Two switches on every team seat: binder_mar and binder_adl. Both are
--     OFF by default, so a new caregiver sees no resident pages until the
--     administrator turns a level on.
--   * home_addon_access now ALSO tells the binder server who the caller is:
--     role, manager, lead, read_only, mar, adl. Every key it returned before
--     (member, owner, binder, staff) is unchanged, so nothing that reads it
--     today breaks.
--   * title22_set_binder_levels(facility, person, mar, adl): the one way to
--     change a level. Owner or administrator only.
--   * A trigger: a team member cannot switch a level on for themselves, by
--     any route. Only that function (or the service key) can.
--
-- WHAT IT DOES NOT DO (yet)
--   * It changes nothing a person can do today. The binder server and the
--     app do not read the new keys until steps 2 and 3. Running this alone is
--     safe.
--
-- WHO GETS WHAT (computed, not stored)
--   owner                      manager, MAR and ADL
--   administrator, supervisor  manager, MAR and ADL
--   in_house_caregiver (lead)  lead, MAR and ADL
--   caregiver                  MAR / ADL only as switched on for them
--   readonly                   the same switches, and read_only = true
-- Safe to run twice.

alter table public.facility_members
  add column if not exists binder_mar boolean not null default false,
  add column if not exists binder_adl boolean not null default false;

-- Nobody switches a level on for themselves. INSERT: forced off unless the
-- service key or title22_set_binder_levels is doing it. UPDATE: refused.
create or replace function public.title22_binder_levels_guard()
returns trigger
language plpgsql set search_path = public, pg_temp as $$
declare
  v_ok boolean := auth.uid() is null
               or coalesce(current_setting('t22.binder_levels', true), '') = '1';
begin
  if tg_op = 'INSERT' then
    if not v_ok then
      new.binder_mar := false;
      new.binder_adl := false;
    end if;
    return new;
  end if;
  if (new.binder_mar is distinct from old.binder_mar
      or new.binder_adl is distinct from old.binder_adl) and not v_ok then
    raise exception 'binder levels can only be changed by the administrator'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists title22_binder_levels_guard on public.facility_members;
create trigger title22_binder_levels_guard
  before insert or update on public.facility_members
  for each row execute function public.title22_binder_levels_guard();

-- The same function the app and the binder server already call; the same
-- four keys; plus who the caller is.
create or replace function public.home_addon_access(p_facility_id uuid)
returns jsonb
language plpgsql stable security definer set search_path to 'public' as $function$
declare
  v_uid    uuid := auth.uid();
  v_owner  uuid;
  v_binder boolean := false;
  v_staff  boolean := false;
  v_role   text;
  v_mar    boolean := false;
  v_adl    boolean := false;
begin
  if v_uid is null or p_facility_id is null then
    return jsonb_build_object('member', false);
  end if;

  select f.user_id into v_owner
    from public.facilities f
   where f.id = p_facility_id;
  if v_owner is null then
    return jsonb_build_object('member', false);
  end if;

  if v_owner = v_uid then
    v_role := 'owner';
    v_mar := true;
    v_adl := true;
  else
    select m.role, m.binder_mar, m.binder_adl
      into v_role, v_mar, v_adl
      from public.facility_members m
     where m.facility_id = p_facility_id and m.user_id = v_uid
     limit 1;
    if not found then
      return jsonb_build_object('member', false);
    end if;
    if v_role in ('administrator', 'supervisor', 'in_house_caregiver') then
      v_mar := true;
      v_adl := true;
    end if;
  end if;

  select coalesce(p.title22_binder_addon, false),
         coalesce(p.title22_staff_addon, false)
    into v_binder, v_staff
    from public.profiles p
   where p.id = v_owner;

  return jsonb_build_object(
    'member', true,
    'owner',  v_owner = v_uid,
    'binder', coalesce(v_binder, false),
    'staff',  coalesce(v_staff, false),
    'role',      v_role,
    'manager',   v_role in ('owner', 'administrator', 'supervisor'),
    'lead',      v_role = 'in_house_caregiver',
    'read_only', v_role = 'readonly',
    'mar',       coalesce(v_mar, false),
    'adl',       coalesce(v_adl, false)
  );
end;
$function$;

-- The one way to change a level. Owner or an administrator of the home.
create or replace function public.title22_set_binder_levels(
  p_facility_id uuid, p_user_id uuid, p_mar boolean, p_adl boolean)
returns text
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then return 'not_allowed'; end if;
  if not (exists (select 1 from public.facilities f
                   where f.id = p_facility_id and f.user_id = v_uid)
          or exists (select 1 from public.facility_members m
                      where m.facility_id = p_facility_id and m.user_id = v_uid
                        and m.role = 'administrator')) then
    return 'not_allowed';
  end if;
  if not exists (select 1 from public.facility_members m
                  where m.facility_id = p_facility_id and m.user_id = p_user_id) then
    return 'not_a_member';
  end if;
  perform set_config('t22.binder_levels', '1', true);
  update public.facility_members
     set binder_mar = coalesce(p_mar, false), binder_adl = coalesce(p_adl, false)
   where facility_id = p_facility_id and user_id = p_user_id;
  return 'ok';
end;
$$;
revoke all on function public.title22_set_binder_levels(uuid, uuid, boolean, boolean) from public, anon;
grant execute on function public.title22_set_binder_levels(uuid, uuid, boolean, boolean) to authenticated;

-- CHECK AFTER RUNNING (read-only): the new columns exist and are all off.
--   select role, binder_mar, binder_adl, count(*) from public.facility_members
--    group by 1, 2, 3 order by 1;
--
-- UNDO: drop trigger title22_binder_levels_guard on public.facility_members;
-- re-create home_addon_access from the text in the 2026-12-12 listing (the
-- four keys member / owner / binder / staff); drop function
-- public.title22_set_binder_levels(uuid, uuid, boolean, boolean).
