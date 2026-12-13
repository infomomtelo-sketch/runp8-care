-- Enrolled training homes (2026-12-13).
--
-- WHAT: one table, public.title22_training_homes: a row means "the owner of
-- Title22 enrolled this home for Staff Training", and one read-only function,
-- public.title22_paid_account_homes(owner), that lists an account's homes for
-- the Partners tab with whether each is enrolled.
--
-- WHO WRITES: nobody from the browser. Rows are made by the title22-learnupon
-- Worker (service key) when the owner presses "Enroll home" on the Partners tab.
-- WHO READS: the home's owner and its members (so the app can later show that
-- the home is enrolled).
--
-- SAFE: adds one table and one function; changes no existing row. Run it in the
-- SQL editor of the TITLE22 APP project. Re-running is harmless.
-- UNDO: drop function if exists public.title22_paid_account_homes(uuid);
--       drop table if exists public.title22_training_homes;

create table if not exists public.title22_training_homes (
  facility_id uuid primary key references public.facilities(id) on delete cascade,
  owner_id    uuid not null,
  enrolled_at timestamptz not null default now(),
  enrolled_by uuid
);
alter table public.title22_training_homes enable row level security;
revoke all on public.title22_training_homes from anon, authenticated;
grant select on public.title22_training_homes to authenticated;

drop policy if exists title22_training_homes_read on public.title22_training_homes;
create policy title22_training_homes_read on public.title22_training_homes
  for select to authenticated
  using (
    exists (select 1 from public.facilities f where f.id = title22_training_homes.facility_id and f.user_id = auth.uid())
    or exists (select 1 from public.facility_members m where m.facility_id = title22_training_homes.facility_id and m.user_id = auth.uid())
  );

-- The homes of one account, for the owner's Partners tab. Partner admin only.
-- Names of homes and bed counts; no staff or resident data.
drop function if exists public.title22_paid_account_homes(uuid);
create function public.title22_paid_account_homes(p_owner uuid)
returns table (facility_id uuid, name text, capacity integer, enrolled_at timestamptz)
language plpgsql security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and title22_is_partner_admin) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
  select f.id, f.name::text, f.capacity::integer, h.enrolled_at
    from public.facilities f
    left join public.title22_training_homes h on h.facility_id = f.id
   where f.user_id = p_owner
     and coalesce(f.is_demo, false) is not true
     and coalesce((to_jsonb(f) ->> 'is_practice')::boolean, false) is not true
   order by f.name;
end $$;
revoke all on function public.title22_paid_account_homes(uuid) from public, anon;
grant execute on function public.title22_paid_account_homes(uuid) to authenticated;

-- Check: expect table_ready = true, function_ready = true.
select to_regclass('public.title22_training_homes') is not null as table_ready,
       to_regprocedure('public.title22_paid_account_homes(uuid)') is not null as function_ready;
