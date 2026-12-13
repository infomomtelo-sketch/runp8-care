-- One staff login can belong to several homes (CaringData shape).
-- 2026-12-12. DRAFT: NOT RUN. Eli approves first, then runs it in the
-- Supabase SQL editor of the Title22 project.
--
-- Today: one staff_logins row = one username + code = ONE staff row in ONE home
-- (unique on staff_id). A reliever, or a caregiver who moves home, would need
-- a second login with a second code.
--
-- After: the person has ONE login (username + code + one sign-in account).
-- A new table, staff_login_homes, says which staff rows (one per home) that
-- login covers. Each home keeps its own staff record, its own role and its own
-- access: facility_members already carries the role per home.
--
--   Add existing login (a home's administrator types the person's username
--   + code) -> a row here + a facility_members seat for that home.
--   A move = the old home removes its link, the new home adds one.
--
-- Safe to run twice. Nothing about a home's data changes. Existing logins keep
-- working: each one is copied into staff_login_homes as its first home.
--
-- Undo (only if no login has a second home):
--   drop function if exists public.title22_staff_login_add_existing(uuid, uuid, text, text);
--   drop table if exists public.staff_login_homes;
--   (then re-run 2026-11-30_staff_logins.sql to restore the three functions)

create extension if not exists pgcrypto;

create table if not exists public.staff_login_homes (
  id           uuid primary key default gen_random_uuid(),
  created_at   timestamptz not null default now(),
  login_id     uuid not null references public.staff_logins(id) on delete cascade,
  staff_id     uuid not null references public.staff(id) on delete cascade,
  facility_id  uuid not null references public.facilities(id) on delete cascade
);
-- One staff record is covered by one login; one login has at most one staff
-- record per home.
create unique index if not exists staff_login_homes_staff_unique on public.staff_login_homes (staff_id);
create unique index if not exists staff_login_homes_login_facility on public.staff_login_homes (login_id, facility_id);
create index if not exists staff_login_homes_facility on public.staff_login_homes (facility_id);

alter table public.staff_login_homes enable row level security;
revoke all on public.staff_login_homes from anon, authenticated;

-- The first home of every existing login.
insert into public.staff_login_homes (login_id, staff_id, facility_id)
select l.id, l.staff_id, l.facility_id from public.staff_logins l
on conflict do nothing;

-- A login must outlive its first home: the first home's staff row or the home
-- itself can go away (a move) while the person still belongs elsewhere. The
-- links table is the source of truth from here on, so these two columns
-- become "where it was first made", nothing more.
alter table public.staff_logins alter column staff_id drop not null;
alter table public.staff_logins alter column facility_id drop not null;
alter table public.staff_logins drop constraint if exists staff_logins_staff_id_fkey;
alter table public.staff_logins drop constraint if exists staff_logins_facility_id_fkey;
alter table public.staff_logins add constraint staff_logins_staff_id_fkey
  foreign key (staff_id) references public.staff(id) on delete set null;
alter table public.staff_logins add constraint staff_logins_facility_id_fkey
  foreign key (facility_id) references public.facilities(id) on delete set null;
-- The unique-per-staff index stays valid with nulls (nulls never collide).

-- Check a username + code BEFORE sign-in. Same answers as before. The only
-- change: the home returned is the person's first ACTIVE home, found through
-- the links, so a login still works after its first home let the person go.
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
  if v_name = '' or length(v_code) < 6 then
    return query select false, 'invalid'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  select * into v_login from public.staff_logins l where lower(l.username) = v_name limit 1;
  if v_login.id is null then
    return query select false, 'invalid'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  if v_login.attempts >= 5 then
    return query select false, 'locked'::text, null::uuid, null::text, null::uuid, null::text, null::text, null::text;
    return;
  end if;
  -- First active home. A person with no active home cannot sign in.
  select s.* into v_staff
    from public.staff_login_homes h
    join public.staff s on s.id = h.staff_id
   where h.login_id = v_login.id and s.active is not false
   order by h.created_at
   limit 1;
  if v_staff.id is null then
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
  select f.name into v_facility from public.facilities f where f.id = v_staff.facility_id;
  return query select true, null::text, v_staff.facility_id, v_facility, v_staff.id,
    split_part(coalesce(v_staff.full_name, ''), ' ', 1),
    coalesce(v_staff.role, 'caregiver'), v_login.login_email;
end $$;
grant execute on function public.title22_staff_login_check(text, text) to anon, authenticated;

-- Join EVERY home the login covers, after sign-in. Same bind as before: the
-- signed-in account must be this login's own account. The answer still names
-- the home of the staff row the app passed in, so the app opens that one.
create or replace function public.title22_staff_login_join(p_staff_id uuid)
returns table(ok boolean, facility_id uuid, member_role text)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_login public.staff_logins;
  v_link public.staff_login_homes;
  v_staff public.staff;
  r record;
begin
  if v_uid is null or p_staff_id is null then
    return query select false, null::uuid, null::text;
    return;
  end if;
  select lower(u.email) into v_email from auth.users u where u.id = v_uid;
  select h.* into v_link from public.staff_login_homes h where h.staff_id = p_staff_id limit 1;
  if v_link.id is null then
    return query select false, null::uuid, null::text;
    return;
  end if;
  select * into v_login from public.staff_logins l where l.id = v_link.login_id;
  if v_login.id is null or lower(coalesce(v_login.login_email, '')) <> coalesce(v_email, '') then
    return query select false, null::uuid, null::text;
    return;
  end if;
  select * into v_staff from public.staff s where s.id = p_staff_id;
  if v_staff.id is null or v_staff.active is false then
    return query select false, null::uuid, null::text;
    return;
  end if;
  for r in
    select h.facility_id as fid, coalesce(s.role, 'caregiver') as rl
      from public.staff_login_homes h
      join public.staff s on s.id = h.staff_id
     where h.login_id = v_login.id and s.active is not false
  loop
    if not exists (select 1 from public.facility_members fm
                    where fm.facility_id = r.fid and fm.user_id = v_uid) then
      insert into public.facility_members (facility_id, user_id, role) values (r.fid, v_uid, r.rl);
    end if;
  end loop;
  return query select true, v_link.facility_id, coalesce(v_staff.role, 'caregiver');
end $$;
grant execute on function public.title22_staff_login_join(uuid) to authenticated;

-- A home's staff logins, for its Team page (administrator or owner only).
-- Never returns a code or a hash. Reads through the links now, so a person
-- added from another home shows here too.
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
    select h.staff_id, coalesce(s.full_name, 'Staff member'), l.username, l.attempts, h.created_at
      from public.staff_login_homes h
      join public.staff_logins l on l.id = h.login_id
      left join public.staff s on s.id = h.staff_id
     where h.facility_id = p_facility_id
     order by h.created_at desc;
end $$;
grant execute on function public.title22_staff_logins_list(uuid) to authenticated;

-- ADD EXISTING LOGIN. A home's administrator links a staff record in THIS home
-- to a person who already has a login, by typing that person's username + code.
-- The code is the proof that the person agreed to be added: without it nobody
-- can attach someone else's login to their home. Wrong codes count against the
-- login exactly like a wrong sign-in, so this cannot be used to guess a code.
-- Reasons: ok, not_allowed, staff_not_found, already_linked, locked, invalid.
create or replace function public.title22_staff_login_add_existing(
  p_facility_id uuid, p_staff_id uuid, p_username text, p_code text)
returns table(ok boolean, reason text)
language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_name text := lower(trim(coalesce(p_username, '')));
  v_code text := trim(coalesce(p_code, ''));
  v_login public.staff_logins;
  v_staff public.staff;
begin
  if v_uid is null or p_facility_id is null or p_staff_id is null then
    return query select false, 'not_allowed'::text; return;
  end if;
  if not exists (select 1 from public.facilities f where f.id = p_facility_id and f.user_id = v_uid)
     and not exists (select 1 from public.facility_members fm
                      where fm.facility_id = p_facility_id and fm.user_id = v_uid and fm.role = 'administrator') then
    return query select false, 'not_allowed'::text; return;
  end if;
  select * into v_staff from public.staff s where s.id = p_staff_id and s.facility_id = p_facility_id;
  if v_staff.id is null or v_staff.active is false then
    return query select false, 'staff_not_found'::text; return;
  end if;
  if exists (select 1 from public.staff_login_homes h where h.staff_id = p_staff_id) then
    return query select false, 'already_linked'::text; return;
  end if;
  if v_name = '' or length(v_code) < 6 then
    return query select false, 'invalid'::text; return;
  end if;
  select * into v_login from public.staff_logins l where lower(l.username) = v_name limit 1;
  if v_login.id is null then
    return query select false, 'invalid'::text; return;
  end if;
  if v_login.attempts >= 5 then
    return query select false, 'locked'::text; return;
  end if;
  if encode(digest(v_code, 'sha256'), 'hex') <> v_login.code_hash then
    update public.staff_logins set attempts = attempts + 1, updated_at = now() where id = v_login.id;
    return query select false, 'invalid'::text; return;
  end if;
  update public.staff_logins set attempts = 0, updated_at = now() where id = v_login.id;
  -- This home must not already hold this person under another staff record.
  if exists (select 1 from public.staff_login_homes h
              where h.login_id = v_login.id and h.facility_id = p_facility_id) then
    return query select false, 'already_linked'::text; return;
  end if;
  insert into public.staff_login_homes (login_id, staff_id, facility_id)
  values (v_login.id, p_staff_id, p_facility_id);
  -- The seat, with THIS home's role for them. The person may not have signed
  -- in yet; the join function adds it then.
  if v_login.auth_user_id is not null
     and not exists (select 1 from public.facility_members fm
                      where fm.facility_id = p_facility_id and fm.user_id = v_login.auth_user_id) then
    insert into public.facility_members (facility_id, user_id, role)
    values (p_facility_id, v_login.auth_user_id, coalesce(v_staff.role, 'caregiver'));
  end if;
  return query select true, null::text;
end $$;
grant execute on function public.title22_staff_login_add_existing(uuid, uuid, text, text) to authenticated;
