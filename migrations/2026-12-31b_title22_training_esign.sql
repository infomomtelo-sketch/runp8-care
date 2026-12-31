-- Drawn e-signature on a home training acknowledgment. 2026-12-31.
--
-- NOT RUN. The owner runs it in the Supabase SQL editor of the Title22
-- project, after 2026-12-31_title22_custom_trainings.sql. Until then staff
-- acknowledge without a signature, as before. Safe to run twice.
-- Adds four columns and one function. Changes no existing data or policy.
--
-- Undo:
--   drop function if exists public.title22_ct_sign(uuid, uuid, text, text, text);
--   alter table public.title22_ct_records drop column if exists signer_name,
--     drop column if exists signature_image, drop column if exists consent_text,
--     drop column if exists signed_at;

alter table public.title22_ct_records
  add column if not exists signer_name     text,
  add column if not exists signature_image text,
  add column if not exists consent_text    text,
  add column if not exists signed_at       timestamptz;

-- Only the staff member can sign: same ownership check as title22_ct_ack.
-- A signature is written once and never replaced.
create or replace function public.title22_ct_sign(p_item_id uuid, p_staff_id uuid, p_name text, p_signature text, p_consent text)
returns boolean language plpgsql security definer set search_path = public as $$
begin
  if length(btrim(coalesce(p_name, ''))) not between 2 and 120 then return false; end if;
  if coalesce(p_signature, '') not like 'data:image/png;base64,%' or length(p_signature) > 300000 then return false; end if;
  if length(btrim(coalesce(p_consent, ''))) not between 20 and 1000 then return false; end if;
  if not public.title22_ct_ack(p_item_id, p_staff_id) then return false; end if;
  update public.title22_ct_records
     set signer_name = btrim(p_name), signature_image = p_signature,
         consent_text = btrim(p_consent), signed_at = now()
   where item_id = p_item_id and staff_id = p_staff_id and method = 'acknowledged'
     and done_on = (now() at time zone 'America/Los_Angeles')::date
     and signature_image is null;
  return true;
end $$;

revoke all on function public.title22_ct_sign(uuid, uuid, text, text, text) from public, anon;
grant execute on function public.title22_ct_sign(uuid, uuid, text, text, text) to authenticated;
