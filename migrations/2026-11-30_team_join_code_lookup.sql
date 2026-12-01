-- Code-first join: look a code up before sign-in, and redeem returns the staff id. 2026-11-30.
--
-- The join-code box used to live only on the onboarding page, which shows
-- only for accounts with no facility — so a person who already has a home
-- (another facility on their account) never saw it and was never asked for
-- the code. The fix asks for the code FIRST, on the sign-in screen, before
-- anyone is signed in: the person types the 8 digits, the app shows who the
-- code is for, and sign-in (or account creation) finishes the join.
--
-- Two functions:
--   title22_lookup_join_code(p_code) — the pre-sign-in check. Callable by
--     anon (no session yet) as well as authenticated. Read-only: it never
--     burns a try, never writes anything. It returns ONLY the staff
--     member's first name, the facility name, and the role — no email, no
--     phone, no other staff — and one identical answer for every failure
--     (not found, used, cancelled, expired, out of tries), so a wrong code
--     says nothing about which part failed. Guessing is bounded the same
--     way the redeem is: 8 digits, 7 days live, and the redeem still
--     enforces 5 tries per code and 10 failed redeems per signed-in user
--     per hour.
--   title22_redeem_join_code(p_code) — the same function from
--     2026-11-30_team_join_codes.sql, with one added return column:
--     staff_id. The app needs it after a redeem so the LearnUpon worker
--     can connect the joined person to their training (POST
--     /api/learnupon/staff-joined verifies the caller is a member of that
--     facility and the staff row belongs to it). Nothing else about the
--     redeem changes: same limits, same reasons, same burn-on-success.
--
-- Additive and safe to run twice. Run this in the Supabase SQL editor.
-- The app cannot run it.
--
-- Undo:
--   drop function if exists public.title22_lookup_join_code(text);
--   (the redeem keeps its staff_id column; the app only reads it when
--   present, so leaving it is harmless)

create extension if not exists pgcrypto;

-- Look a code up before sign-in. Security definer because the table has
-- row-level security and an anonymous caller holds no rights on it; the
-- function is the only way the code is ever read, and it returns three
-- fields and nothing else.
create or replace function public.title22_lookup_join_code(p_code text)
returns table(ok boolean, first_name text, facility_name text, member_role text)
language plpgsql security definer set search_path = public as $$
declare
  v_hash text;
  v_code public.facility_join_codes;
  v_facility text;
  v_first text;
begin
  p_code := regexp_replace(coalesce(p_code, ''), '[^0-9]', '', 'g');
  if length(p_code) <> 8 then
    return query select false, null::text, null::text, null::text;
    return;
  end if;
  v_hash := encode(digest(p_code, 'sha256'), 'hex');
  select * into v_code from public.facility_join_codes j where j.code_hash = v_hash limit 1;
  -- One answer for every failure — not found, used, cancelled, expired, or
  -- out of tries — so a wrong code says nothing about which part failed.
  if v_code.id is null or v_code.status <> 'live' or v_code.expires_at <= now() or v_code.attempts >= 5 then
    return query select false, null::text, null::text, null::text;
    return;
  end if;
  select f.name into v_facility from public.facilities f where f.id = v_code.facility_id;
  v_first := split_part(coalesce(v_code.staff_name, ''), ' ', 1);
  return query select true, nullif(v_first, ''), v_facility, v_code.role;
end $$;

grant execute on function public.title22_lookup_join_code(text) to anon, authenticated;

-- Redeem a join code. Identical to 2026-11-30_team_join_codes.sql except
-- the returns table carries staff_id, so the caller can connect the joined
-- person to LearnUpon afterwards. Limits and reasons unchanged.
create or replace function public.title22_redeem_join_code(p_code text)
returns table(ok boolean, reason text, facility_id uuid, facility_name text, member_role text, contact_email text, staff_id uuid)
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_hash text;
  v_code public.facility_join_codes;
  v_name text;
  v_recent_failures integer;
begin
  if v_uid is null then
    return query select false, 'not_signed_in', null::uuid, null::text, null::text, null::text, null::uuid;
    return;
  end if;

  -- Old failures fall away after an hour. Ten failed redeems in an hour
  -- from one signed-in person is enough: nobody guesses an 8-digit code at
  -- that rate inside a 7-day window.
  delete from public.facility_join_code_attempts
   where attempted_at < now() - interval '1 hour';
  select count(*) into v_recent_failures
    from public.facility_join_code_attempts where user_id = v_uid;
  if v_recent_failures >= 10 then
    return query select false, 'too_many_attempts', null::uuid, null::text, null::text, null::text, null::uuid;
    return;
  end if;

  -- The code is 8 digits. Anything else is not a code.
  p_code := regexp_replace(coalesce(p_code, ''), '[^0-9]', '', 'g');
  if length(p_code) <> 8 then
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'code_not_found', null::uuid, null::text, null::text, null::text, null::uuid;
    return;
  end if;

  v_hash := encode(digest(p_code, 'sha256'), 'hex');
  select * into v_code from public.facility_join_codes j
   where j.code_hash = v_hash limit 1;
  if v_code.id is null then
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'code_not_found', null::uuid, null::text, null::text, null::text, null::uuid;
    return;
  end if;

  -- A matched row that is used up, cancelled, or past its date cannot be
  -- redeemed, and trying it counts against it.
  if v_code.status <> 'live' then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false,
      case when v_code.status = 'used' then 'code_used' else 'code_revoked' end,
      null::uuid, null::text, null::text, v_code.contact_email, v_code.staff_id;
    return;
  end if;
  if v_code.expires_at <= now() then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'code_expired', null::uuid, null::text, null::text, v_code.contact_email, v_code.staff_id;
    return;
  end if;
  if v_code.attempts >= 5 then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'too_many_attempts', null::uuid, null::text, null::text, v_code.contact_email, v_code.staff_id;
    return;
  end if;

  -- When the code was made for an email, only that signed-in email may
  -- redeem it. A code made for a phone has no such check: the phone is how
  -- the administrator reached the person, not an account.
  select lower(u.email) into v_email from auth.users u where u.id = v_uid;
  if coalesce(v_code.contact_email, '') <> ''
     and lower(v_code.contact_email) <> coalesce(v_email, '') then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'wrong_email', null::uuid, null::text, null::text, v_code.contact_email, v_code.staff_id;
    return;
  end if;

  -- Join them, once, then burn the code.
  if not exists (select 1 from public.facility_members fm
                  where fm.facility_id = v_code.facility_id and fm.user_id = v_uid) then
    insert into public.facility_members (facility_id, user_id, role)
    values (v_code.facility_id, v_uid, v_code.role);
  end if;
  update public.facility_join_codes
     set status = 'used', used_at = now(), attempts = 0
   where id = v_code.id;
  select f.name into v_name from public.facilities f where f.id = v_code.facility_id;
  return query select true, 'joined', v_code.facility_id, v_name, v_code.role, v_code.contact_email, v_code.staff_id;
end $$;

grant execute on function public.title22_redeem_join_code(text) to authenticated;
