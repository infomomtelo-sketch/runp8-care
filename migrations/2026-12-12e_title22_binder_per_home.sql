-- Title22 MAR + ADL is per HOME, not per account (2026-12-12).
--
-- Before: home_addon_access() answered 'binder' from the OWNER's profile
-- flag. The Stripe webhook turns that flag on when ANY of the account's
-- homes has a signed agreement, so on a multi-home account one signed and
-- paid home opened MAR + ADL in every home. The app's own door card already
-- checked "signed AND subscribed" per home; the AWS door did not.
--
-- After: 'binder' is true only when the owner's flag is on AND this home
-- has a row in public.binder_agreements. Nothing else changes: same keys,
-- same roles and levels as 2026-12-12d. 'staff' (Staff Training) still
-- follows the owner flag.
--
-- Needs 2026-12-12d first (it defines the role/mar/adl keys).
--
-- RUN THIS CHECK FIRST (read-only). It lists homes that would close:
--   select f.name, u.email as owner_email
--     from public.facilities f
--     join auth.users u on u.id = f.user_id
--     join public.profiles p on p.id = f.user_id
--    where coalesce(p.title22_binder_addon, false)
--      and not exists (select 1 from public.binder_agreements a
--                       where a.facility_id = f.id)
--    order by u.email, f.name;
-- Every row is a home on a paying account with no agreement of its own.
-- Each one must sign for itself to open MAR + ADL again.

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

  -- PER HOME (Eli, 2026-12-12): MAR + ADL belongs to ONE home. The owner's
  -- flag says the account has paid for the add-on; this home opens only if
  -- THIS home has its own signed agreement. One signed home no longer opens
  -- every other home on the account. Staff Training is not changed here.
  if v_binder and not exists (
       select 1 from public.binder_agreements a
        where a.facility_id = p_facility_id) then
    v_binder := false;
  end if;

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


-- UNDO: re-run the home_addon_access function from
-- 2026-12-12d_title22_binder_levels.sql (it has no per-home check).
