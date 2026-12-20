-- Title22 -- a trainer's page can be turned on only after their first student.
--
-- Eli (Dec 19 2026): trainers get the page when they have students. The save
-- function now refuses to turn a page ON ('needs_students') until at least one
-- account has signed up through the trainer's code (profiles.referred_by = the
-- code; the same count title22_my_partner_report shows as 'students').
--   * Turning a page OFF is always allowed.
--   * A page that is ALREADY ON can still be edited and saved, so no existing
--     page is switched off by this change.
--   * Nothing else changes: same checks, same reasons, same grants.
--
-- Run in the Supabase project the Title22 app connects to (the one named
-- ecrenta in your dashboard). Safe to run twice: it replaces one function.

-- Save (and turn on or off). Returns ok / reason.
create or replace function public.title22_save_trainer_page(
  p_display_name text, p_headline text, p_about text, p_city text, p_teaches text, p_enabled boolean)
returns table(ok boolean, reason text)
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_code text;
  v_name text := btrim(coalesce(p_display_name, ''));
  v_head text := btrim(coalesce(p_headline, ''));
  v_about text := btrim(coalesce(p_about, ''));
  v_city text := btrim(coalesce(p_city, ''));
  v_teach text := btrim(coalesce(p_teaches, ''));
  v_admin boolean;
  v_plan text;
  v_was boolean;
  v_students bigint;
begin
  if v_uid is null then return query select false, 'not_signed_in'; return; end if;
  select p.title22_plan into v_plan from public.profiles p where p.id = v_uid;
  if coalesce(v_plan, '') <> 'edu' then return query select false, 'not_a_trainer'; return; end if;
  v_code := public.title22_my_trainer_code();
  if v_code is null then return query select false, 'no_code'; return; end if;
  if length(v_name) < 2 or length(v_name) > 80 then return query select false, 'name_length'; return; end if;
  if length(v_head) > 100 or length(v_about) > 600 or length(v_city) > 60 or length(v_teach) > 80 then
    return query select false, 'too_long'; return; end if;
  if not (public.title22_page_text_ok(v_name) and public.title22_page_text_ok(v_head)
          and public.title22_page_text_ok(v_about) and public.title22_page_text_ok(v_city)
          and public.title22_page_text_ok(v_teach)) then
    return query select false, 'no_contact_or_links'; return; end if;
  select coalesce(disabled_by_admin, false) into v_admin from public.title22_trainer_pages where user_id = v_uid;
  if coalesce(v_admin, false) and coalesce(p_enabled, false) then
    return query select false, 'paused'; return; end if;
  -- A page is earned: it can be turned ON only once the trainer has a student
  -- (someone who signed up through their trainer code, the same count the
  -- dashboard shows). A page that is already on can still be edited, and any
  -- page can always be turned off.
  if coalesce(p_enabled, false) then
    select enabled into v_was from public.title22_trainer_pages where user_id = v_uid;
    if not coalesce(v_was, false) then
      select count(*) into v_students from public.profiles p
       where p.referred_by = v_code and p.id <> v_uid;
      if v_students < 1 then return query select false, 'needs_students'; return; end if;
    end if;
  end if;
  insert into public.title22_trainer_pages
    (user_id, code, enabled, display_name, headline, about, city, teaches, updated_at)
  values (v_uid, v_code, coalesce(p_enabled, false) and not coalesce(v_admin, false),
          v_name, v_head, v_about, v_city, v_teach, now())
  on conflict (user_id) do update
    set code = excluded.code, enabled = excluded.enabled, display_name = excluded.display_name,
        headline = excluded.headline, about = excluded.about, city = excluded.city,
        teaches = excluded.teaches, updated_at = now();
  return query select true, 'saved';
end $$;
revoke all on function public.title22_save_trainer_page(text,text,text,text,text,boolean) from public, anon;
grant execute on function public.title22_save_trainer_page(text,text,text,text,text,boolean) to authenticated;
