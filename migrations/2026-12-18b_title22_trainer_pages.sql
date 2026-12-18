-- Title22 -- a trainer's own public page, title22.app/t/<trainer code>.
--
-- A trainer writes a short page (name, headline, a few lines about them, city,
-- what they teach). It is OFF until they turn it on, they can preview it first,
-- and they can turn it off any time. Title22 can switch any page off (a report,
-- a wrong claim). The page has a "Join my class" button; sign-up, payment and
-- every subscription still go through Title22.
--
-- What is NOT here, on purpose:
--   * No student data of any kind. The public function returns the trainer's
--     own words, the class code and nothing else.
--   * No email, phone, web address or long number in the text: the save
--     function refuses them, so a page cannot send people off-platform or
--     collect contact details.
--   * No claim of approval. The page says Title22 does not certify trainers.
--
-- Run in the Supabase project the Title22 app connects to (the one named
-- ecrenta in your dashboard). Safe to run twice. Nothing here changes
-- existing tables.

create table if not exists public.title22_trainer_pages (
  user_id           uuid primary key references auth.users(id) on delete cascade,
  code              text not null unique,
  enabled           boolean not null default false,
  disabled_by_admin boolean not null default false,
  display_name      text not null default '',
  headline          text not null default '',
  about             text not null default '',
  city              text not null default '',
  teaches           text not null default '',
  updated_at        timestamptz not null default now()
);
alter table public.title22_trainer_pages enable row level security;
revoke all on public.title22_trainer_pages from anon, authenticated;

-- The text a page may hold: no address, no link, no phone number.
create or replace function public.title22_page_text_ok(p text)
returns boolean language sql immutable as $$
  select p !~* '(@|https?:|www\.|\.com|\.org|\.net|\.app|\.io)'
     and p !~ '[0-9][0-9 ()._-]{6,}[0-9]';
$$;

-- The trainer's own page, for the editor. Pre-filled from their sign-up
-- answers the first time. Returns the code too (null = no trainer code yet).
create or replace function public.title22_my_trainer_page()
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_code text;
  v_p public.title22_trainer_pages;
  v_s public.title22_trainer_self_signups;
begin
  if v_uid is null then return jsonb_build_object('has_code', false, 'reason', 'not_signed_in'); end if;
  v_code := public.title22_my_trainer_code();
  if v_code is null then return jsonb_build_object('has_code', false, 'reason', 'no_code'); end if;
  select * into v_p from public.title22_trainer_pages where user_id = v_uid;
  if v_p.user_id is not null then
    return jsonb_build_object('has_code', true, 'code', v_code, 'saved', true,
      'enabled', v_p.enabled, 'paused', v_p.disabled_by_admin,
      'display_name', v_p.display_name, 'headline', v_p.headline, 'about', v_p.about,
      'city', v_p.city, 'teaches', v_p.teaches);
  end if;
  select * into v_s from public.title22_trainer_self_signups where user_id = v_uid;
  return jsonb_build_object('has_code', true, 'code', v_code, 'saved', false,
    'enabled', false, 'paused', false,
    'display_name', coalesce(v_s.school, ''), 'headline', '', 'about', '',
    'city', coalesce(v_s.city, ''), 'teaches', coalesce(v_s.teaches, ''));
end $$;
revoke all on function public.title22_my_trainer_page() from public, anon;
grant execute on function public.title22_my_trainer_page() to authenticated;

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

-- The public page. Anyone, signed in or not. Returns null unless the page is
-- on, not paused, the trainer's code is active and the account is still a
-- Classroom account. Nothing about any student, and no email.
create or replace function public.title22_public_trainer_page(p_code text)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_p public.title22_trainer_pages;
  v_active boolean;
  v_plan text;
  v_class text;
begin
  select * into v_p from public.title22_trainer_pages where code = lower(btrim(coalesce(p_code, '')));
  if v_p.user_id is null or not v_p.enabled or v_p.disabled_by_admin then return null; end if;
  select t.active into v_active from public.title22_trainers t where t.code = v_p.code;
  select p.title22_plan into v_plan from public.profiles p where p.id = v_p.user_id;
  if not coalesce(v_active, false) or coalesce(v_plan, '') <> 'edu' then return null; end if;
  select c.code into v_class
    from public.title22_class_codes c
    join public.facilities f on f.id = c.facility_id
   where c.active and f.user_id = v_p.user_id and f.name = 'Sunrise Demo Home (Sample)'
   limit 1;
  return jsonb_build_object(
    'code', v_p.code, 'display_name', v_p.display_name, 'headline', v_p.headline,
    'about', v_p.about, 'city', v_p.city, 'teaches', v_p.teaches, 'class_code', v_class);
end $$;
revoke all on function public.title22_public_trainer_page(text) from public;
grant execute on function public.title22_public_trainer_page(text) to anon, authenticated;

-- Title22 team: switch one page off (or back on) after a report. Partner admin only.
create or replace function public.title22_admin_pause_trainer_page(p_code text, p_pause boolean)
returns boolean
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.profiles p where p.id = auth.uid() and p.title22_is_partner_admin) then
    raise exception 'not authorized';
  end if;
  update public.title22_trainer_pages
     set disabled_by_admin = coalesce(p_pause, true),
         enabled = case when coalesce(p_pause, true) then false else enabled end
   where code = lower(btrim(coalesce(p_code, '')));
  return found;
end $$;
revoke all on function public.title22_admin_pause_trainer_page(text,boolean) from public, anon;
grant execute on function public.title22_admin_pause_trainer_page(text,boolean) to authenticated;

-- Check after running: one row, all true.
-- select to_regproc('public.title22_my_trainer_page') is not null as my_page,
--        to_regproc('public.title22_save_trainer_page') is not null as save_page,
--        to_regproc('public.title22_public_trainer_page') is not null as public_page,
--        to_regproc('public.title22_admin_pause_trainer_page') is not null as pause_page;
