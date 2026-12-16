-- Title22 -- class link: a trainer's students join the trainer's sample class
-- with one reusable link (title22.app/?class=<code>).
--
-- What it does: one code per classroom sample facility, and a function a
-- signed-in student calls to join that facility as a Caregiver.
-- What it does NOT do: touch a real home, a trainer code, a referral, a trial
-- length or commission. The join works ONLY for the sample facility
-- ('Sunrise Demo Home (Sample)') owned by a Classroom (edu) account.
-- Run in the Title22 app project's SQL editor. Never the nwlhs project.

create table if not exists public.title22_class_codes (
  code        text primary key,
  facility_id uuid not null unique references public.facilities(id) on delete cascade,
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);
alter table public.title22_class_codes enable row level security;
-- No policies on purpose: closed to every client role, read through the two
-- functions below only.
revoke all on public.title22_class_codes from anon, authenticated;

-- Trainer: get (or make) the class code for their own sample facility.
-- p_action: 'get' (default), 'off' (stop new joins), 'on'.
create or replace function public.title22_class_code(p_facility_id uuid, p_action text default 'get')
returns table(ok boolean, reason text, code text, active boolean)
language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  v_fac public.facilities;
  v_plan text;
  v_row public.title22_class_codes;
begin
  if v_uid is null then return query select false,'not_signed_in',null::text,null::boolean; return; end if;
  select * into v_fac from public.facilities f where f.id = p_facility_id;
  if v_fac.id is null or v_fac.user_id <> v_uid then
    return query select false,'not_your_facility',null::text,null::boolean; return; end if;
  if v_fac.name <> 'Sunrise Demo Home (Sample)' then
    return query select false,'not_sample_class',null::text,null::boolean; return; end if;
  select p.title22_plan into v_plan from public.profiles p where p.id = v_uid;
  if coalesce(v_plan,'') <> 'edu' then
    return query select false,'not_classroom_account',null::text,null::boolean; return; end if;

  select * into v_row from public.title22_class_codes c where c.facility_id = p_facility_id;
  if v_row.code is null then
    insert into public.title22_class_codes(code, facility_id)
    values (substr(replace(gen_random_uuid()::text,'-',''),1,10), p_facility_id)
    returning * into v_row;
  end if;
  if p_action = 'off' then update public.title22_class_codes c set active=false where c.code=v_row.code returning * into v_row;
  elsif p_action = 'on' then update public.title22_class_codes c set active=true where c.code=v_row.code returning * into v_row;
  end if;
  return query select true,'ok',v_row.code,v_row.active;
end $$;
grant execute on function public.title22_class_code(uuid,text) to authenticated;

-- Student: join the class behind a code, as a Caregiver.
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
  -- The one safety rule: only a classroom's sample facility can be joined.
  if v_fac.id is null or v_fac.name <> 'Sunrise Demo Home (Sample)' or coalesce(v_plan,'') <> 'edu' then
    return query select false,'code_not_found',null::uuid,null::text; return; end if;
  if v_fac.user_id = v_uid then
    return query select true,'owner',v_fac.id,v_fac.name; return; end if;
  if not exists (select 1 from public.facility_members m where m.facility_id=v_fac.id and m.user_id=v_uid) then
    insert into public.facility_members(facility_id,user_id,role) values (v_fac.id,v_uid,'caregiver');
  end if;
  return query select true,'joined',v_fac.id,v_fac.name;
end $$;
grant execute on function public.title22_join_class(text) to authenticated;

-- Check after running: one row, both true.
-- select to_regproc('public.title22_class_code') is not null as code_fn_ready,
--        to_regproc('public.title22_join_class') is not null as join_fn_ready;
