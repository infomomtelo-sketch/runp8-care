-- Custom trainings: a home's own policies, notices and videos, with a repeat
-- schedule and a staff acknowledgment. 2026-12-31.
--
-- NOT RUN. The owner runs it in the Supabase SQL editor of the Title22
-- project. Until then the app hides the feature. Safe to run twice.
-- Adds two tables, five functions, one private storage bucket. Changes no
-- existing table, policy or function.
--
-- Kept apart from staff_trainings on purpose: an acknowledgment is not a
-- training hour and must not count toward a state requirement by itself.
--
-- Undo:
--   drop table if exists public.title22_ct_records, public.title22_ct_items cascade;
--   drop function if exists public.title22_ct_ack(uuid, uuid), public.title22_ct_my_training(uuid),
--     public.title22_ct_is_me(uuid), public.title22_ct_manager(uuid), public.title22_ct_member(uuid) cascade;
--   delete the 'training-materials' bucket in Storage.

create table if not exists public.title22_ct_items (
  id              uuid primary key default gen_random_uuid(),
  facility_id     uuid not null references public.facilities(id) on delete cascade,
  title           text not null check (length(btrim(title)) between 1 and 140),
  description     text,
  link_url        text check (link_url is null or link_url ~* '^https?://'),
  file_path       text,
  file_name       text,
  interval_months integer not null default 0 check (interval_months in (0,6,12,24)),
  due_days        integer not null default 30 check (due_days between 0 and 365),
  applies_all     boolean not null default true,
  staff_ids       uuid[] not null default '{}',
  active          boolean not null default true,
  created_at      timestamptz not null default now(),
  created_by      uuid default auth.uid()
);
create index if not exists title22_ct_items_facility on public.title22_ct_items (facility_id);

create table if not exists public.title22_ct_records (
  id            uuid primary key default gen_random_uuid(),
  facility_id   uuid not null references public.facilities(id) on delete cascade,
  item_id       uuid not null references public.title22_ct_items(id) on delete cascade,
  staff_id      uuid not null references public.staff(id) on delete cascade,
  method        text not null check (method in ('acknowledged','logged')),
  done_on       date not null,
  recorded_at   timestamptz not null default now(),
  recorded_by   uuid not null default auth.uid(),
  training_id   uuid references public.staff_trainings(id) on delete cascade,
  item_snapshot jsonb
);
create unique index if not exists title22_ct_records_once on public.title22_ct_records (item_id, staff_id, done_on, method);
create index if not exists title22_ct_records_facility on public.title22_ct_records (facility_id);

-- --------------------------------------------------------------- helpers --
create or replace function public.title22_ct_member(fid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from facilities f where f.id = fid and f.user_id = auth.uid())
      or exists (select 1 from facility_members m where m.facility_id = fid and m.user_id = auth.uid());
$$;

create or replace function public.title22_ct_manager(fid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from facilities f where f.id = fid and f.user_id = auth.uid())
      or exists (select 1 from facility_members m where m.facility_id = fid and m.user_id = auth.uid()
                  and m.role in ('administrator','supervisor'));
$$;

-- Is this staff record the signed-in person's own? A staff login (username and
-- code) is matched through its link to the record; an invited member by the
-- confirmed email address on the record.
create or replace function public.title22_ct_is_me(p_staff_id uuid)
returns boolean language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_confirmed timestamptz;
  v_staff public.staff;
  v_hit boolean := false;
begin
  if v_uid is null then return false; end if;
  select * into v_staff from public.staff s where s.id = p_staff_id;
  if v_staff.id is null or v_staff.active is false then return false; end if;
  if not public.title22_ct_member(v_staff.facility_id) then return false; end if;
  select lower(u.email), u.email_confirmed_at into v_email, v_confirmed from auth.users u where u.id = v_uid;
  if to_regclass('public.staff_login_homes') is not null then
    select exists (select 1 from public.staff_login_homes h
                     join public.staff_logins l on l.id = h.login_id
                    where h.staff_id = p_staff_id and lower(l.login_email) = v_email) into v_hit;
  elsif to_regclass('public.staff_logins') is not null then
    select exists (select 1 from public.staff_logins l
                    where l.staff_id = p_staff_id and lower(l.login_email) = v_email) into v_hit;
  end if;
  if v_hit then return true; end if;
  return v_confirmed is not null
     and lower(btrim(coalesce(to_jsonb(v_staff)->>'email', ''))) = v_email;
end $$;

-- ------------------------------------------------------------------- RLS --
alter table public.title22_ct_items   enable row level security;
alter table public.title22_ct_records enable row level security;

drop policy if exists title22_ct_items_read on public.title22_ct_items;
create policy title22_ct_items_read on public.title22_ct_items
  for select to authenticated using (public.title22_ct_member(facility_id));
drop policy if exists title22_ct_items_insert on public.title22_ct_items;
create policy title22_ct_items_insert on public.title22_ct_items
  for insert to authenticated with check (public.title22_ct_manager(facility_id));
drop policy if exists title22_ct_items_update on public.title22_ct_items;
create policy title22_ct_items_update on public.title22_ct_items
  for update to authenticated using (public.title22_ct_manager(facility_id))
  with check (public.title22_ct_manager(facility_id));
-- No delete policy: removing a training archives it, so past acknowledgments stay.

drop policy if exists title22_ct_records_read on public.title22_ct_records;
create policy title22_ct_records_read on public.title22_ct_records
  for select to authenticated
  using (public.title22_ct_manager(facility_id) or public.title22_ct_is_me(staff_id));
-- A manager records 'logged' only. 'acknowledged' is written by title22_ct_ack
-- alone, so nobody can acknowledge in another person's name through the table.
drop policy if exists title22_ct_records_insert on public.title22_ct_records;
create policy title22_ct_records_insert on public.title22_ct_records
  for insert to authenticated with check (
    method = 'logged' and recorded_by = auth.uid()
    and public.title22_ct_manager(facility_id)
    and exists (select 1 from public.staff s where s.id = staff_id and s.facility_id = title22_ct_records.facility_id)
    and exists (select 1 from public.title22_ct_items i where i.id = item_id and i.facility_id = title22_ct_records.facility_id)
  );
drop policy if exists title22_ct_records_delete on public.title22_ct_records;
create policy title22_ct_records_delete on public.title22_ct_records
  for delete to authenticated using (method = 'logged' and public.title22_ct_manager(facility_id));

grant select, insert, update on public.title22_ct_items to authenticated;
grant select, insert, delete on public.title22_ct_records to authenticated;
revoke all on public.title22_ct_items, public.title22_ct_records from anon;

-- ------------------------------------------------------------------ RPCs --
create or replace function public.title22_ct_ack(p_item_id uuid, p_staff_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_item public.title22_ct_items;
begin
  if not public.title22_ct_is_me(p_staff_id) then return false; end if;
  select * into v_item from public.title22_ct_items i where i.id = p_item_id and i.active;
  if v_item.id is null then return false; end if;
  if not exists (select 1 from public.staff s where s.id = p_staff_id and s.facility_id = v_item.facility_id) then return false; end if;
  if not (v_item.applies_all or p_staff_id = any(v_item.staff_ids)) then return false; end if;
  insert into public.title22_ct_records (facility_id, item_id, staff_id, method, done_on, recorded_by, item_snapshot)
  values (v_item.facility_id, v_item.id, p_staff_id, 'acknowledged',
          (now() at time zone 'America/Los_Angeles')::date, auth.uid(),
          jsonb_build_object('title', v_item.title, 'description', v_item.description,
                             'link_url', v_item.link_url, 'file_name', v_item.file_name, 'file_path', v_item.file_path))
  on conflict (item_id, staff_id, done_on, method) do nothing;
  return true;
end $$;

-- The signed-in person's own staff record and own training entries, so their
-- screen can show what they have finished and what is still due. Only the
-- fields the checks need; no administrator notes.
create or replace function public.title22_ct_my_training(p_facility_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'staff', (select jsonb_object_agg(e.key, e.value) from jsonb_each(to_jsonb(s)) e
               where e.key in ('id','facility_id','full_name','name','role','hire_date','active',
                               'assists_with_medication','initial_training_complete','initial_training_completed',
                               'first_aid_cert_date','first_aid_cert_expiry','admin_cert_expiry')),
    'trainings', coalesce((select jsonb_agg(to_jsonb(t) - 'notes') from staff_trainings t
                            where t.staff_id = s.id and t.facility_id = p_facility_id), '[]'::jsonb)
  )), '[]'::jsonb)
  from staff s
  where s.facility_id = p_facility_id and public.title22_ct_is_me(s.id);
$$;

revoke all on function public.title22_ct_member(uuid), public.title22_ct_manager(uuid), public.title22_ct_is_me(uuid),
  public.title22_ct_ack(uuid, uuid), public.title22_ct_my_training(uuid) from public, anon;
grant execute on function public.title22_ct_member(uuid), public.title22_ct_manager(uuid), public.title22_ct_is_me(uuid),
  public.title22_ct_ack(uuid, uuid), public.title22_ct_my_training(uuid) to authenticated;

-- --------------------------------------------------------------- storage --
-- Its own private bucket, so the rules on facility documents are untouched.
-- Path: <facility_id>/<random>.<ext>
insert into storage.buckets (id, name, public) values ('training-materials', 'training-materials', false)
on conflict (id) do nothing;

drop policy if exists title22_ct_files_read on storage.objects;
create policy title22_ct_files_read on storage.objects
  for select to authenticated using (
    bucket_id = 'training-materials'
    and case when split_part(name, '/', 1) ~ '^[0-9a-f-]{36}$'
             then public.title22_ct_member(split_part(name, '/', 1)::uuid) else false end);
drop policy if exists title22_ct_files_insert on storage.objects;
create policy title22_ct_files_insert on storage.objects
  for insert to authenticated with check (
    bucket_id = 'training-materials'
    and case when split_part(name, '/', 1) ~ '^[0-9a-f-]{36}$'
             then public.title22_ct_manager(split_part(name, '/', 1)::uuid) else false end);
drop policy if exists title22_ct_files_delete on storage.objects;
create policy title22_ct_files_delete on storage.objects
  for delete to authenticated using (
    bucket_id = 'training-materials'
    and case when split_part(name, '/', 1) ~ '^[0-9a-f-]{36}$'
             then public.title22_ct_manager(split_part(name, '/', 1)::uuid) else false end);
