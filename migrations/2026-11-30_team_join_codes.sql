-- A team member joins with a code. 2026-11-30.
--
-- The invite-link flow can strand a person: they open the link, the app
-- thinks they have no facility, and the menu still lists admin items they
-- cannot open. A join code does not depend on that flow at all. The
-- administrator makes a code for one staff member and hands it over in
-- person, by text, or by call. The staff member opens title22.app, enters
-- the code, and lands straight inside that facility as that staff member.
--
--   Team -> + Join code -> an 8-digit code, good for 7 days, one use
--   title22.app -> "Have a join code?" -> the code -> Dashboard
--
-- Only a SHA-256 of the code is stored, the same hash-only pattern as the
-- staff training links (learnupon_staff_invites): a copy of this table
-- cannot be used to join anyone in. The code itself carries the facility
-- and the role, so joining does not depend on the invite redeem/accept
-- functions, on the invite link, or on the email being confirmed. When the
-- code was made for an email, only that signed-in email may redeem it.
--
-- Limits, in one place:
--   a code is good for 7 days (the app sets expires_at when it makes one),
--   a code may be tried 5 times, and a signed-in person may fail 10 times
--   in an hour. 8 digits is short enough to read out over the phone and,
--   with those limits, far too large to guess inside the 7 days a code is
--   live.
--
-- The app runs the table writes itself (the administrator makes and revokes
-- codes), so the table has row-level policies for the facility owner and the
-- facility administrators. Redeeming runs inside one function, which is the
-- only way a code is ever used, so the attempt log is function-only.
--
-- Additive and safe to run twice. Needs the staff table.
-- Run this in the Supabase SQL editor. The app cannot run it.
--
-- Undo for the sandbox test:
--   drop function if exists public.title22_redeem_join_code(text);
--   drop table if exists public.facility_join_code_attempts;
--   drop table if exists public.facility_join_codes;
--   (the staff email column stays: it is the staff record's own field)

create extension if not exists pgcrypto;

-- One email per person: the address the administrator invites a staff
-- member with is the same address the staff record — and later the learner
-- — carries. (phone already exists on staff; email is the new field.)
alter table public.staff add column if not exists email text;

create table if not exists public.facility_join_codes (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  created_by    uuid not null,
  facility_id   uuid not null references public.facilities(id) on delete cascade,
  staff_id      uuid not null references public.staff(id) on delete cascade,
  staff_name    text,
  contact       text not null,
  contact_email text,
  role          text not null default 'caregiver',
  code_hash     text not null,
  status        text not null default 'live',
  expires_at    timestamptz not null,
  used_at       timestamptz,
  attempts      integer not null default 0
);
create unique index if not exists facility_join_codes_code_hash
  on public.facility_join_codes (code_hash);
create index if not exists facility_join_codes_staff
  on public.facility_join_codes (staff_id, created_at desc);
create index if not exists facility_join_codes_facility
  on public.facility_join_codes (facility_id, status, created_at desc);

alter table public.facility_join_codes enable row level security;
revoke all on public.facility_join_codes from anon, authenticated;

-- The facility owner, or an administrator of that facility, may see the
-- live codes and make and revoke them.
drop policy if exists "facility_join_codes_read" on public.facility_join_codes;
create policy "facility_join_codes_read" on public.facility_join_codes
  for select to authenticated using (
    facility_id in (select f.id from public.facilities f where f.user_id = auth.uid())
    or facility_id in (select m.facility_id from public.facility_members m
      where m.user_id = auth.uid() and m.role = 'administrator')
  );
drop policy if exists "facility_join_codes_write" on public.facility_join_codes;
create policy "facility_join_codes_write" on public.facility_join_codes
  for insert to authenticated with check (
    facility_id in (select f.id from public.facilities f where f.user_id = auth.uid())
    or facility_id in (select m.facility_id from public.facility_members m
      where m.user_id = auth.uid() and m.role = 'administrator')
  );
drop policy if exists "facility_join_codes_update" on public.facility_join_codes;
create policy "facility_join_codes_update" on public.facility_join_codes
  for update to authenticated using (
    facility_id in (select f.id from public.facilities f where f.user_id = auth.uid())
    or facility_id in (select m.facility_id from public.facility_members m
      where m.user_id = auth.uid() and m.role = 'administrator')
  ) with check (
    facility_id in (select f.id from public.facilities f where f.user_id = auth.uid())
    or facility_id in (select m.facility_id from public.facility_members m
      where m.user_id = auth.uid() and m.role = 'administrator')
  );

-- Failed redeems, for the per-person throttle below. No policies: nobody
-- reads or writes this table through the API. Only the redeem function
-- touches it.
create table if not exists public.facility_join_code_attempts (
  user_id      uuid not null,
  attempted_at timestamptz not null default now()
);
create index if not exists facility_join_code_attempts_user
  on public.facility_join_code_attempts (user_id, attempted_at desc);
alter table public.facility_join_code_attempts enable row level security;
revoke all on public.facility_join_code_attempts from anon, authenticated;

-- Redeem a join code. The code is the credential: no invite link and no
-- email confirmation stand between this person and the facility. Joins them
-- once, then burns the code. Returns one row: ok, reason, and, on success,
-- the facility and the role they joined with.
create or replace function public.title22_redeem_join_code(p_code text)
returns table(ok boolean, reason text, facility_id uuid, facility_name text, member_role text, contact_email text)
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
    return query select false, 'not_signed_in', null::uuid, null::text, null::text, null::text;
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
    return query select false, 'too_many_attempts', null::uuid, null::text, null::text, null::text;
    return;
  end if;

  -- The code is 8 digits. Anything else is not a code.
  p_code := regexp_replace(coalesce(p_code, ''), '[^0-9]', '', 'g');
  if length(p_code) <> 8 then
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'code_not_found', null::uuid, null::text, null::text, null::text;
    return;
  end if;

  v_hash := encode(digest(p_code, 'sha256'), 'hex');
  select * into v_code from public.facility_join_codes j
   where j.code_hash = v_hash limit 1;
  if v_code.id is null then
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'code_not_found', null::uuid, null::text, null::text, null::text;
    return;
  end if;

  -- A matched row that is used up, cancelled, or past its date cannot be
  -- redeemed, and trying it counts against it.
  if v_code.status <> 'live' then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false,
      case when v_code.status = 'used' then 'code_used' else 'code_revoked' end,
      null::uuid, null::text, null::text, v_code.contact_email;
    return;
  end if;
  if v_code.expires_at <= now() then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'code_expired', null::uuid, null::text, null::text, v_code.contact_email;
    return;
  end if;
  if v_code.attempts >= 5 then
    update public.facility_join_codes set attempts = attempts + 1 where id = v_code.id;
    insert into public.facility_join_code_attempts (user_id) values (v_uid);
    return query select false, 'too_many_attempts', null::uuid, null::text, null::text, v_code.contact_email;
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
    return query select false, 'wrong_email', null::uuid, null::text, null::text, v_code.contact_email;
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
  return query select true, 'joined', v_code.facility_id, v_name, v_code.role, v_code.contact_email;
end $$;

grant execute on function public.title22_redeem_join_code(text) to authenticated;

-- Check: expect true, true, true.
select to_regclass('public.facility_join_codes') is not null as join_codes_ready,
       to_regclass('public.facility_join_code_attempts') is not null as join_code_attempts_ready,
       exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'staff' and column_name = 'email') as staff_email_ready;
