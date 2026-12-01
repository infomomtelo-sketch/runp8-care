-- A staff member signs in with a username + code made by the administrator.
-- 2026-11-30. Replaces the one-time join code (PR #220): that code joined
-- the account that signed in, so the owner testing it landed as the owner.
-- This is the Caring Data shape Eli asked for: the administrator makes the
-- login for one staff member, and the staff member signs in with it and
-- lands straight in as that staff member. No email, no account to create,
-- no invite link, no confirmation to chase.
--
--   Team -> + Make login -> username + code -> staff signs in on title22.app
--
-- Why the auth user is made by the LearnUpon Worker, not the app: this
-- project's Supabase has email confirmation switched on, so a client-side
-- signUp creates an unconfirmed user who cannot sign in until they confirm
-- — and the synthesized staff address can never receive a confirmation link.
-- The Worker holds SUPABASE_SERVICE_KEY, so it creates the auth user with
-- email_confirm: true through the Auth Admin API. The app never signs up
-- staff client-side.
--
-- Only a SHA-256 of the code is stored, the same hash-only pattern as the
-- join codes and the staff training links: a copy of this table cannot sign
-- anyone in. The code is a standing password, not a one-time ticket: it
-- stays good until the administrator resets it (a new code) or removes the
-- login. Five wrong tries lock it until an admin resets it.
--
-- The login email is synthesized and deterministic, so the app can sign the
-- person in from the username alone: staff-<staff_id>@staff.title22.app.
-- It is not a real mailbox and never receives mail.
--
-- Additive and safe to run twice. Needs the staff and facilities tables.
-- Run this in the Supabase SQL editor. The app cannot run it.
--
-- Undo (only if no staff logins are in use):
--   drop function if exists public.title22_staff_logins_list(uuid);
--   drop function if exists public.title22_staff_login_join(uuid);
--   drop function if exists public.title22_staff_login_check(text, text);
--   drop table if exists public.staff_logins;
-- The facility_join_codes table and its functions are left in place, unused
-- by the app since this change; they are not dropped here.

create extension if not exists pgcrypto;

create table if not exists public.staff_logins (
  id            uuid primary key default gen_random_uuid(),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  staff_id      uuid not null references public.staff(id) on delete cascade,
  facility_id   uuid not null references public.facilities(id) on delete cascade,
  username      text not null,
  code_hash     text not null,
  login_email   text not null,
  auth_user_id  uuid,
  attempts      integer not null default 0
);
create unique index if not exists staff_logins_username_lower
  on public.staff_logins (lower(username));
create unique index if not exists staff_logins_staff_unique
  on public.staff_logins (staff_id);
create index if not exists staff_logins_facility
  on public.staff_logins (facility_id);

-- Functions and the Worker are the only way this table is ever read or
-- written, so no client role gets any grant on it.
alter table public.staff_logins enable row level security;
revoke all on public.staff_logins from anon, authenticated;

-- Check a username + code BEFORE sign-in. The app needs the synthesized
-- login email to sign the person in, so the answer carries it — but nothing
-- else: no other staff, no other login, no hint about which part failed.
-- A wrong code counts against the login; five wrong tries lock it until an
-- administrator resets it. A right code clears the count.
-- One answer for every failure: a wrong username, a wrong code, a locked
-- login, and a deactivated staff member all read the same, except that a
-- locked login says so (reason 'locked') so the app can tell the person to
-- ask their administrator instead of retrying a code that cannot work.
create or replace function public.title22_staff_login_check(p_username text, p_code text)
returns table(ok boolean, reason text, facility_id uuid, facility_name text, staff_id uuid, first_name text, member_role text, login_email text)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_name text := lower(trim(coalesce(p_username, '')));
  v_code text := trim(coalesce(p_code, ''));
  v_hash text;
  v_login public.staff_logins;
  v_staff public.staff;
  v_facility text;
begin
  -- A username that cannot exist, or a code shorter than the shortest
  -- password, is a failure without a lookup.
  if v_name = '' or length(v_code) < 6 then
    return query select false, 'invalid'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  select * into v_login from public.staff_logins l where lower(l.username) = v_name limit 1;
  if v_login.id is null then
    return query select false, 'invalid'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  -- Locked until an administrator resets it: the answer says so, and no
  -- code — right or wrong — is tried against it.
  if v_login.attempts >= 5 then
    return query select false, 'locked'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  -- A deactivated staff member's login stops working with them.
  select * into v_staff from public.staff s where s.id = v_login.staff_id;
  if v_staff.id is null or v_staff.active = false then
    return query select false, 'invalid'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  v_hash := encode(digest(v_code, 'sha256'), 'hex');
  if v_hash <> v_login.code_hash then
    update public.staff_logins set attempts = attempts + 1, updated_at = now() where id = v_login.id;
    return query select false, 'invalid'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  update public.staff_logins set attempts = 0, updated_at = now() where id = v_login.id;
  select f.name into v_facility from public.facilities f where f.id = v_login.facility_id;
  return query select true, null::text, v_login.facility_id, v_facility, v_login.staff_id,
    split_part(coalesce(v_staff.full_name, ''), ' ', 1),
    coalesce(v_staff.role, 'caregiver'), v_login.login_email;
end $$;

grant execute on function public.title22_staff_login_check(text, text) to anon, authenticated;

-- Join the facility as the staff member, after sign-in. The caller proves
-- they ARE that staff member by signing in as the login's own account: the
-- signed-in email must be the login email for this staff id. Without that
-- bind, any signed-in member could claim any colleague's staff row.
create or replace function public.title22_staff_login_join(p_staff_id uuid)
returns table(ok boolean, facility_id uuid, member_role text)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_login public.staff_logins;
  v_staff public.staff;
begin
  if v_uid is null or p_staff_id is null then
    return query select false, null::uuid, null::text;
    return;
  end if;
  select lower(u.email) into v_email from auth.users u where u.id = v_uid;
  select * into v_login from public.staff_logins l where l.staff_id = p_staff_id limit 1;
  if v_login.id is null or lower(coalesce(v_login.login_email, '')) <> coalesce(v_email, '') then
    return query select false, null::uuid, null::text;
    return;
  end if;
  select * into v_staff from public.staff s where s.id = p_staff_id;
  if v_staff.id is null or v_staff.active = false then
    return query select false, null::uuid, null::text;
    return;
  end if;
  if not exists (select 1 from public.facility_members fm
                  where fm.facility_id = v_login.facility_id and fm.user_id = v_uid) then
    insert into public.facility_members (facility_id, user_id, role)
    values (v_login.facility_id, v_uid, coalesce(v_staff.role, 'caregiver'));
  end if;
  return query select true, v_login.facility_id, coalesce(v_staff.role, 'caregiver');
end $$;

grant execute on function public.title22_staff_login_join(uuid) to authenticated;

-- List a home's staff logins, for the Team page. The table itself is closed
-- to every client role, so the app reads through this function instead: it
-- answers only to the home's owner or an administrator, and it returns the
-- username and the attempts count — never the code hash. The attempts count
-- is what shows a locked login ("reset the code") in the list.
create or replace function public.title22_staff_logins_list(p_facility_id uuid)
returns table(staff_id uuid, staff_name text, username text, attempts integer, created_at timestamptz)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null or p_facility_id is null then
    return;
  end if;
  if not exists (select 1 from public.facilities f where f.id = p_facility_id and f.user_id = v_uid)
     and not exists (select 1 from public.facility_members fm
                      where fm.facility_id = p_facility_id and fm.user_id = v_uid and fm.role = 'administrator') then
    return;
  end if;
  return query
    select l.staff_id, coalesce(s.full_name, 'Staff member'), l.username, l.attempts, l.created_at
    from public.staff_logins l
    left join public.staff s on s.id = l.staff_id
    where l.facility_id = p_facility_id
    order by l.created_at desc;
end $$;

grant execute on function public.title22_staff_logins_list(uuid) to authenticated;
