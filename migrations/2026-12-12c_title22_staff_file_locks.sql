-- Lock staff files: a caregiver sees and changes only their OWN.
-- 2026-12-12. DRAFT: NOT RUN. Eli approves first, then runs it in the
-- Supabase SQL editor of the Title22 project.
--
-- Found by reading the live policies on 2026-12-12 (pg_policies):
--   documents        SELECT: any team member reads every document of the home.
--                    UPDATE/DELETE: the caregiver role may change or delete any.
--   storage.objects  (bucket facility-documents) same: any member reads every
--                    file; the caregiver role may delete any file.
--   staff_trainings  SELECT and DELETE: any team member, every row.
-- The app hides screens, but the database is what decides, and a caregiver's
-- login is a real login now.
--
-- After this:
--   Administrator, supervisor and the home's owner: everything, as before.
--   Caregiver and read-only: only documents and training rows that belong to
--     their OWN staff record. They cannot change or delete any of it.
--   In-house caregiver: keeps the Training tab, so reads and adds training
--     rows as before; documents only their own, like a caregiver.
--   Uploading: a caregiver may add a document only to their own staff record
--     (no home documents, nothing for a colleague). Files are written into the
--     facility folder as before; one that never gets a row is unreadable to
--     everyone but a manager.
--   Deleting or changing a document, file or training row: managers only.
--     A caregiver who uploaded the wrong file asks their administrator.
--
-- "Their own staff record" = the staff row their login covers
-- (staff_login_homes), or the staff row carrying their account email.
--
-- Not changed: staff and incidents (owner-only today; see the note to Eli),
-- who can WRITE into the storage folder, and anything about residents.
-- Safe to run twice (drop policy if exists + create or replace).
--
-- Undo: put the old policies back (their text is in the 2026-12-12 policy
-- listing; documents_select = owner OR any member, documents_update/delete =
-- owner OR administrator/supervisor/caregiver, documents_insert = same roles,
-- documents_files_read = owner OR any member, documents_files_delete = owner OR
-- administrator/supervisor/caregiver, staff_trainings_select/delete = owner OR
-- any member) and drop the two functions.

-- Owner of the home, or an administrator / supervisor member of it.
create or replace function public.title22_facility_manager(p_facility_id uuid)
returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.facilities f
                  where f.id = p_facility_id and f.user_id = auth.uid())
      or exists (select 1 from public.facility_members m
                  where m.facility_id = p_facility_id and m.user_id = auth.uid()
                    and m.role in ('administrator', 'supervisor'));
$$;
revoke all on function public.title22_facility_manager(uuid) from public, anon;
grant execute on function public.title22_facility_manager(uuid) to authenticated;

-- The staff record(s) in this home that belong to the signed-in person.
create or replace function public.title22_my_staff_ids(p_facility_id uuid)
returns setof uuid
language sql stable security definer set search_path = public, pg_temp as $$
  select h.staff_id
    from public.staff_login_homes h
    join public.staff_logins l on l.id = h.login_id
   where l.auth_user_id = auth.uid() and h.facility_id = p_facility_id
  union
  select s.id
    from public.staff s
    join auth.users u on lower(u.email) = lower(s.email)
   where u.id = auth.uid() and s.facility_id = p_facility_id and s.email is not null;
$$;
revoke all on function public.title22_my_staff_ids(uuid) from public, anon;
grant execute on function public.title22_my_staff_ids(uuid) to authenticated;

-- Is the signed-in person a team member of this home, and with which role.
create or replace function public.title22_member_role(p_facility_id uuid)
returns text
language sql stable security definer set search_path = public, pg_temp as $$
  select m.role from public.facility_members m
   where m.facility_id = p_facility_id and m.user_id = auth.uid() limit 1;
$$;
revoke all on function public.title22_member_role(uuid) from public, anon;
grant execute on function public.title22_member_role(uuid) to authenticated;

-- DOCUMENTS ---------------------------------------------------------------
drop policy if exists documents_select on public.documents;
create policy documents_select on public.documents for select to authenticated using (
  public.title22_facility_manager(facility_id)
  or (public.title22_member_role(facility_id) is not null
      and staff_id is not null
      and staff_id in (select public.title22_my_staff_ids(facility_id)))
);

drop policy if exists documents_insert on public.documents;
create policy documents_insert on public.documents for insert to authenticated with check (
  public.title22_facility_manager(facility_id)
  or (public.title22_member_role(facility_id) = 'caregiver'
      and staff_id is not null
      and staff_id in (select public.title22_my_staff_ids(facility_id)))
);

drop policy if exists documents_update on public.documents;
create policy documents_update on public.documents for update to authenticated
  using (public.title22_facility_manager(facility_id))
  with check (public.title22_facility_manager(facility_id));

drop policy if exists documents_delete on public.documents;
create policy documents_delete on public.documents for delete to authenticated
  using (public.title22_facility_manager(facility_id));

-- FILES (bucket facility-documents; the folder name is the facility id) ----
drop policy if exists documents_files_read on storage.objects;
create policy documents_files_read on storage.objects for select to authenticated using (
  bucket_id = 'facility-documents'
  and (
    public.title22_facility_manager(((storage.foldername(name))[1])::uuid)
    or exists (
      select 1 from public.documents d
       where d.storage_path = objects.name
         and public.title22_member_role(d.facility_id) is not null
         and d.staff_id is not null
         and d.staff_id in (select public.title22_my_staff_ids(d.facility_id))
    )
  )
);

drop policy if exists documents_files_delete on storage.objects;
create policy documents_files_delete on storage.objects for delete to authenticated using (
  bucket_id = 'facility-documents'
  and public.title22_facility_manager(((storage.foldername(name))[1])::uuid)
);

-- STAFF TRAININGS ---------------------------------------------------------
drop policy if exists staff_trainings_select on public.staff_trainings;
create policy staff_trainings_select on public.staff_trainings for select to authenticated using (
  public.title22_facility_manager(facility_id)
  or public.title22_member_role(facility_id) = 'in_house_caregiver'
  or (public.title22_member_role(facility_id) is not null
      and staff_id is not null
      and staff_id in (select public.title22_my_staff_ids(facility_id)))
);

drop policy if exists staff_trainings_insert on public.staff_trainings;
create policy staff_trainings_insert on public.staff_trainings for insert to authenticated with check (
  public.title22_facility_manager(facility_id)
  or public.title22_member_role(facility_id) = 'in_house_caregiver'
  or (public.title22_member_role(facility_id) is not null
      and staff_id is not null
      and staff_id in (select public.title22_my_staff_ids(facility_id)))
);

drop policy if exists staff_trainings_delete on public.staff_trainings;
create policy staff_trainings_delete on public.staff_trainings for delete to authenticated
  using (public.title22_facility_manager(facility_id));
