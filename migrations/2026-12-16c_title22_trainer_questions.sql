-- Title22 -- trainer sign-up asks 4 questions first, then makes the account.
--
-- A trainer who comes in on title22.app/?trainer=1 answers: where they train,
-- which city, are they teaching now, how many students, what they teach.
--   * Teaching now = Yes: the account becomes a Classroom (edu) account AND a
--     trainer code is made for it (20% commission record, 90-day trial for the
--     students who sign up through it). Logged, so it can be reviewed and undone.
--   * Teaching now = No: nothing is granted. The answers are still saved as a
--     lead (granted = false), and the account stays on the normal trial.
-- Never downgrades: an account that already pays is refused ('has_plan').
-- The answers are self-reported and are NOT verified. They are a filter and a
-- list of leads, not a check.
-- The commission is a RECORD. Payouts stay a manual step by the Title22 team.
-- Run in the Title22 app project's SQL editor. Never the nwlhs project.

alter table public.title22_trainer_self_signups
  add column if not exists school        text,
  add column if not exists city          text,
  add column if not exists teaching_now  boolean,
  add column if not exists student_range text,
  add column if not exists teaches       text,
  add column if not exists granted       boolean not null default true,
  add column if not exists trainer_code  text;

-- The old no-argument version is replaced by the one that takes the answers.
drop function if exists public.title22_become_trainer();

create or replace function public.title22_become_trainer(
  p_school   text,
  p_city     text,
  p_teaching boolean,
  p_students text,
  p_teaches  text
)
returns table(ok boolean, reason text, code text)
language plpgsql security definer set search_path = public as $$
declare
  v_uid    uuid := auth.uid();
  v_plan   text;
  v_found  boolean;
  v_email  text;
  v_school text := left(btrim(coalesce(p_school,'')), 120);
  v_city   text := left(btrim(coalesce(p_city,'')), 80);
  v_base   text;
  v_code   text;
  v_try    int := 0;
begin
  if v_uid is null then return query select false,'not_signed_in',null::text; return; end if;
  select true, p.title22_plan into v_found, v_plan from public.profiles p where p.id = v_uid;
  if v_found is null then return query select false,'no_profile',null::text; return; end if;
  if length(v_school) < 2 or length(v_city) < 2 then
    return query select false,'missing_answers',null::text; return; end if;

  -- Already a Classroom account: hand back the code it has, make none.
  if coalesce(v_plan,'') = 'edu' then
    select s.trainer_code into v_code from public.title22_trainer_self_signups s where s.user_id = v_uid;
    return query select true,'already',v_code; return; end if;

  if coalesce(v_plan,'trial') not in ('trial','free') then
    return query select false,'has_plan',null::text; return; end if;

  select u.email::text into v_email from auth.users u where u.id = v_uid;

  -- Not teaching now: keep the answers as a lead, grant nothing.
  if not coalesce(p_teaching,false) then
    insert into public.title22_trainer_self_signups
      (user_id, plan_before, school, city, teaching_now, student_range, teaches, granted)
    values (v_uid, coalesce(v_plan,'trial'), v_school, v_city, false,
            left(coalesce(p_students,''),40), left(coalesce(p_teaches,''),60), false)
    on conflict (user_id) do update
      set school=excluded.school, city=excluded.city, teaching_now=false,
          student_range=excluded.student_range, teaches=excluded.teaches
      where public.title22_trainer_self_signups.granted = false;
    return query select false,'not_teaching',null::text; return; end if;

  -- Teaching now: make the trainer code (school name + 4 random characters).
  v_base := left(lower(regexp_replace(v_school,'[^a-zA-Z0-9]','','g')), 12);
  if v_base = '' then v_base := 'trainer'; end if;
  loop
    v_code := v_base || '-' || substr(md5(random()::text || clock_timestamp()::text), 1, 4);
    exit when not exists (select 1 from public.title22_trainers t where t.code = v_code);
    v_try := v_try + 1;
    if v_try > 8 then raise exception 'could not make a unique trainer code'; end if;
  end loop;
  insert into public.title22_trainers (code, name, email, commission_rate, trial_days)
  values (v_code, v_school, v_email, 0.20, 90);

  update public.profiles set title22_plan = 'edu', title22_plan_expires_at = null where id = v_uid;

  insert into public.title22_trainer_self_signups
    (user_id, plan_before, school, city, teaching_now, student_range, teaches, granted, trainer_code)
  values (v_uid, coalesce(v_plan,'trial'), v_school, v_city, true,
          left(coalesce(p_students,''),40), left(coalesce(p_teaches,''),60), true, v_code)
  on conflict (user_id) do update
    set plan_before=excluded.plan_before, school=excluded.school, city=excluded.city,
        teaching_now=true, student_range=excluded.student_range, teaches=excluded.teaches,
        granted=true, trainer_code=excluded.trainer_code, created_at=now();
  return query select true,'granted',v_code;
end $$;
grant execute on function public.title22_become_trainer(text,text,boolean,text,text) to authenticated;

-- The trainer's own code, for the class link. Falls back to a code made by hand
-- for the same email, so trainers set up before this still carry their code.
create or replace function public.title22_my_trainer_code()
returns text
language plpgsql security definer set search_path = public as $$
declare v_uid uuid := auth.uid(); v_code text; v_email text;
begin
  if v_uid is null then return null; end if;
  select s.trainer_code into v_code from public.title22_trainer_self_signups s
   where s.user_id = v_uid and s.granted;
  if v_code is not null then return v_code; end if;
  select u.email::text into v_email from auth.users u where u.id = v_uid;
  select t.code into v_code from public.title22_trainers t
   where t.active and v_email is not null and lower(t.email) = lower(v_email)
   order by t.created_at limit 1;
  return v_code;
end $$;
grant execute on function public.title22_my_trainer_code() to authenticated;

-- Partner admin: every trainer sign-up with the answers (the leads), newest first.
drop function if exists public.title22_trainer_self_signups_list();
create or replace function public.title22_trainer_self_signups_list()
returns table(user_id uuid, email text, school text, city text, teaching_now boolean,
              student_range text, teaches text, granted boolean, trainer_code text,
              created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.profiles p where p.id = auth.uid() and p.title22_is_partner_admin) then
    raise exception 'not authorized';
  end if;
  return query
    select s.user_id, u.email::text, s.school, s.city, s.teaching_now, s.student_range,
           s.teaches, s.granted, s.trainer_code, s.created_at
      from public.title22_trainer_self_signups s
      join auth.users u on u.id = s.user_id
     order by s.created_at desc;
end $$;
grant execute on function public.title22_trainer_self_signups_list() to authenticated;

-- Check after running: one row, all three true.
-- select to_regprocedure('public.title22_become_trainer(text,text,boolean,text,text)') is not null as become_ready,
--        to_regproc('public.title22_my_trainer_code') is not null as code_ready,
--        exists (select 1 from information_schema.columns
--                 where table_name='title22_trainer_self_signups' and column_name='school') as columns_ready;
