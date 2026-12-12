-- A team member can read the home they belong to. 2026-12-12.
--
-- RUN on the live database on 2026-12-12 by the owner (reported "success").
-- This file records it so a rebuilt database gets the same rule.
--
-- Why: public.facilities only had owner-read (user_id = auth.uid()) and the
-- demo-read policy. A person who joined a home as a member (staff login or
-- invite) had a facility_members row but could not read the facilities row,
-- so the app's member lookup came back empty and showed onboarding ("Come in
-- and have a look") instead of the home.
--
-- Read-only for members: SELECT only, their own homes only, no write access.
-- Uses title22_current_facility_role (SECURITY DEFINER, installed by
-- 2026-09-09_title22_launch_checklist.sql) so the policy does not loop back
-- through the facility_members policies.
--
-- Undo: drop policy "title22_members_read_facility" on public.facilities;

create policy "title22_members_read_facility"
  on public.facilities
  for select
  to authenticated
  using (public.title22_current_facility_role(id) is not null);
