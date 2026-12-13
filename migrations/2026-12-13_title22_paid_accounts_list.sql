-- Paid accounts list for the owner's Partners tab (2026-12-13).
--
-- WHAT: one read-only function, public.title22_paid_accounts_list(). One row per
-- account that has a paid plan, package or add-on, as RECORDED in Title22
-- (profiles flags), not as Stripe says. Counts and the account's own email only:
-- no staff names, no resident data, no learner ids.
--
-- WHO: only a partner admin (profiles.title22_is_partner_admin), checked inside
-- the function, like title22_paid_training_list().
-- beds / size_needed: the licensed beds of the account's homes added together
-- (sample and practice homes left out) and the Staff Training size those beds
-- need. The size PAID for is not saved in Title22; this is what the beds need.
--
-- WHY: a paid account whose training was never started has no row in the
-- "Paid training" list, so nothing showed that it was waiting. This list shows
-- every paid account, and flags "paid, not started".
--
-- SAFE: creates one function and changes no table or row. Run it in the SQL
-- editor of the TITLE22 APP project. Re-running is harmless (drops and recreates the one function).
-- UNDO: drop function if exists public.title22_paid_accounts_list();
-- Reads title22_training_accounts, so run 2026-12-11_title22_auto_training.sql first.

drop function if exists public.title22_paid_accounts_list();
create function public.title22_paid_accounts_list()
returns table (
  owner_id uuid, account_email text, plan text, package text,
  training_state text, staff_addon boolean, binder_addon boolean,
  homes integer, binder_signed_homes integer, active_staff integer,
  beds integer, size_needed text
)
language plpgsql security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and title22_is_partner_admin) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
  select p.id,
         u.email::text,
         p.title22_plan::text,
         nullif(to_jsonb(p) ->> 'title22_package', ''),
         case
           when coalesce(p.title22_training_included, false) is not true then 'not_paid'
           when ta.state = 'active' then 'started'
           when ta.state = 'ended' then 'ended'
           else 'not_started'
         end,
         coalesce(p.title22_staff_addon, false),
         coalesce(p.title22_binder_addon, false),
         (select count(*)::integer from public.facilities f
           where f.user_id = p.id and coalesce(f.is_demo, false) is not true),
         (select count(*)::integer from public.facilities f
           where f.user_id = p.id and coalesce(f.is_demo, false) is not true
             and exists (select 1 from public.binder_agreements a where a.facility_id = f.id)),
         (select count(*)::integer from public.staff s
            join public.facilities f on f.id = s.facility_id
           where f.user_id = p.id and s.active = true and coalesce(f.is_demo, false) is not true),
         b.beds,
         case when b.beds = 0 then null
              when b.beds <= 6 then 'Small $20 (1-6 beds)'
              when b.beds <= 15 then 'Medium $35 (7-15 beds)'
              when b.beds <= 49 then 'Large $60 (16-49 beds)'
              else 'XL $100 (50+ beds)' end
    from public.profiles p
    cross join lateral (
      select coalesce(sum(f.capacity), 0)::integer as beds
        from public.facilities f
       where f.user_id = p.id and coalesce(f.is_demo, false) is not true
         and coalesce((to_jsonb(f) ->> 'is_practice')::boolean, false) is not true) b
    left join auth.users u on u.id = p.id
    left join public.title22_training_accounts ta on ta.owner_id = p.id
   where p.title22_plan in ('starter', 'pro', 'specialist', 'agency', 'lite', 'multi')
      or nullif(to_jsonb(p) ->> 'title22_package', '') is not null
      or coalesce(p.title22_training_included, false)
      or coalesce(p.title22_staff_addon, false)
      or coalesce(p.title22_binder_addon, false)
   order by (case when coalesce(p.title22_training_included, false) and ta.state is null then 0 else 1 end),
            u.email;
end $$;
revoke all on function public.title22_paid_accounts_list() from public, anon;
grant execute on function public.title22_paid_accounts_list() to authenticated;

-- Check: expect function_ready = true.
select to_regprocedure('public.title22_paid_accounts_list()') is not null as function_ready;
