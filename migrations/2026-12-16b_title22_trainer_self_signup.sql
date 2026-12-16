-- Title22 -- trainer self sign-up. A trainer who signs up from the trainer link
-- (title22.app/?trainer=1) is given a Classroom (edu) account automatically.
-- Also: students who join a class by its link now join as Supervisor, so the
-- starter lessons' Staff and Compliance practice steps work for them.
--
-- Never downgrades: only an account on the free trial (or Free) is converted.
-- An account that already pays is refused with 'has_plan'.
-- Does NOT create a trainer code (that carries a commission, which is agreed
-- by hand). Every auto-grant is logged below so it can be reviewed and undone.
-- Run in the Title22 app project's SQL editor. Never the nwlhs project.

create table if not exists public.title22_trainer_self_signups (
  user_id     uuid primary key references auth.users(id) on delete cascade,
  plan_before text,
  created_at  timestamptz not null default now()
);
alter table public.title22_trainer_self_signups enable row level security;
revoke all on public.title22_trainer_self_signups from anon, authenticated;

create or replace function public.title22_become_trainer()
returns table(ok boolean, reason text)
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_plan text;
  v_found boolean;
begin
  if v_uid is null then return query select false,'not_signed_in'; return; end if;
  select true, p.title22_plan into v_found, v_plan from public.profiles p where p.id = v_uid;
  if v_found is null then return query select false,'no_profile'; return; end if;
  if coalesce(v_plan,'') = 'edu' then return query select true,'already'; return; end if;
  if coalesce(v_plan,'trial') not in ('trial','free') then
    return query select false,'has_plan'; return; end if;
  update public.profiles set title22_plan = 'edu', title22_plan_expires_at = null where id = v_uid;
  insert into public.title22_trainer_self_signups(user_id, plan_before)
  values (v_uid, coalesce(v_plan,'trial')) on conflict (user_id) do nothing;
  return query select true,'granted';
end $$;
grant execute on function public.title22_become_trainer() to authenticated;

-- Partner admin: who became a trainer by themselves, newest first.
create or replace function public.title22_trainer_self_signups_list()
returns table(user_id uuid, email text, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from public.profiles p where p.id = auth.uid() and p.title22_is_partner_admin) then
    raise exception 'not authorized';
  end if;
  return query
    select s.user_id, u.email::text, s.created_at
      from public.title22_trainer_self_signups s
      join auth.users u on u.id = s.user_id
     order by s.created_at desc;
end $$;
grant execute on function public.title22_trainer_self_signups_list() to authenticated;

-- Students join a class as Supervisor (was Caregiver).
create or replace function public.title22_join_class(p_code text)
returns table(ok boolean, reason text, facility_id uuid, facility_name text)
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_code public.title22_class_codes;
  v_fac public.facilities;
  v_plan text;
begin
  if v_uid is null then return query select false,'not_signed_in',null::uuid,null::text; return; end if;
  select * into v_code from public.title22_class_codes c
   where c.code = lower(coalesce(p_code,'')) and c.active;
  if v_code.code is null then return query select false,'code_not_found',null::uuid,null::text; return; end if;
  select * into v_fac from public.facilities f where f.id = v_code.facility_id;
  select p.title22_plan into v_plan from public.profiles p where p.id = v_fac.user_id;
  if v_fac.id is null or v_fac.name <> 'Sunrise Demo Home (Sample)' or coalesce(v_plan,'') <> 'edu' then
    return query select false,'code_not_found',null::uuid,null::text; return; end if;
  if v_fac.user_id = v_uid then
    return query select true,'owner',v_fac.id,v_fac.name; return; end if;
  if not exists (select 1 from public.facility_members m where m.facility_id=v_fac.id and m.user_id=v_uid) then
    insert into public.facility_members(facility_id,user_id,role) values (v_fac.id,v_uid,'supervisor');
  end if;
  return query select true,'joined',v_fac.id,v_fac.name;
end $$;
grant execute on function public.title22_join_class(text) to authenticated;

-- Check after running: one row, all three true.
-- select to_regproc('public.title22_become_trainer') is not null as become_ready,
--        to_regproc('public.title22_trainer_self_signups_list') is not null as list_ready,
--        pg_get_functiondef('public.title22_join_class(text)'::regprocedure) like '%''supervisor''%' as join_supervisor;
