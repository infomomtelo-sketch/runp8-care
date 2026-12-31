-- Staff choose the date a home training was completed when they sign. 2026-12-31.
--
-- NOT RUN. The owner runs it in the Supabase SQL editor of the Title22
-- project, after 2026-12-31_title22_custom_trainings.sql. It can be run with
-- or without 2026-12-31b. Safe to run twice. Adds no policy and changes no
-- existing data. done_on is the date completed; signed_at is always the real
-- moment of signing.
--
-- Undo:
--   drop function if exists public.title22_ct_sign(uuid, uuid, text, text, text, date);

alter table public.title22_ct_records
  add column if not exists signer_name     text,
  add column if not exists signature_image text,
  add column if not exists consent_text    text,
  add column if not exists signed_at       timestamptz;

-- Only the staff member can sign: the same checks as title22_ct_ack.
-- A signature is written once and never replaced.
create or replace function public.title22_ct_sign(p_item_id uuid, p_staff_id uuid, p_name text, p_signature text, p_consent text, p_done_on date)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_item public.title22_ct_items;
begin
  if length(btrim(coalesce(p_name, ''))) not between 2 and 120 then return false; end if;
  if coalesce(p_signature, '') not like 'data:image/png;base64,%' or length(p_signature) > 300000 then return false; end if;
  if length(btrim(coalesce(p_consent, ''))) not between 20 and 1000 then return false; end if;
  if p_done_on is null or p_done_on < date '2000-01-01'
     or p_done_on > (now() at time zone 'America/Los_Angeles')::date then return false; end if;
  if not public.title22_ct_is_me(p_staff_id) then return false; end if;
  select * into v_item from public.title22_ct_items i where i.id = p_item_id and i.active;
  if v_item.id is null then return false; end if;
  if not exists (select 1 from public.staff s where s.id = p_staff_id and s.facility_id = v_item.facility_id) then return false; end if;
  if not (v_item.applies_all or p_staff_id = any(v_item.staff_ids)) then return false; end if;
  insert into public.title22_ct_records (facility_id, item_id, staff_id, method, done_on, recorded_by, item_snapshot)
  values (v_item.facility_id, v_item.id, p_staff_id, 'acknowledged', p_done_on, auth.uid(),
          jsonb_build_object('title', v_item.title, 'description', v_item.description,
                             'link_url', v_item.link_url, 'file_name', v_item.file_name, 'file_path', v_item.file_path))
  on conflict (item_id, staff_id, done_on, method) do nothing;
  update public.title22_ct_records
     set signer_name = btrim(p_name), signature_image = p_signature,
         consent_text = btrim(p_consent), signed_at = now()
   where item_id = p_item_id and staff_id = p_staff_id and method = 'acknowledged'
     and done_on = p_done_on and signature_image is null;
  return true;
end $$;

revoke all on function public.title22_ct_sign(uuid, uuid, text, text, text, date) from public, anon;
grant execute on function public.title22_ct_sign(uuid, uuid, text, text, text, date) to authenticated;
