-- Automatic staff training after a paid training plan. 2026-12-11.
--
-- Someone buys a package or a training add-on and everything else happens by
-- itself: their active staff are enrolled in the bundle and each gets an email
-- with a personal link (workers/title22-learnupon, auto-training.js).
--
-- Additive and safe to run twice. Nothing existing is changed except one new
-- nullable column on facilities.
--
--   facilities.training_bundle   an ARF home picks its length once: 'arf8' (8 hours)
--                                or 'arf12' (12 hours). Null for RCFE homes (they
--                                get "RCFE Annual Training #1") and for an ARF
--                                home that has not chosen yet (it gets the free
--                                samples and an email asking it to choose).
--   title22_training_accounts    one row per account the flow looks after: active,
--                                or ended (cancelled or refunded).
--   title22_training_assignments one row per staff member: what they should have,
--                                what the portal confirmed, whether the email went.
--   title22_paid_training_list() the owner's "Paid training" list (Partners tab).
--
-- Worker only (service role) for both tables. The browser reads only through the
-- owner-checked function below.
--
-- Undo:
--   drop function if exists public.title22_paid_training_list();
--   drop table if exists public.title22_training_assignments;
--   drop table if exists public.title22_training_accounts;
--   alter table public.facilities drop column if exists training_bundle;

alter table public.facilities
  add column if not exists training_bundle text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'facilities_training_bundle_check') then
    alter table public.facilities
      add constraint facilities_training_bundle_check
      check (training_bundle is null or training_bundle in ('arf8', 'arf12'));
  end if;
end $$;

create table if not exists public.title22_training_accounts (
  owner_id        uuid primary key,
  state           text not null default 'active' check (state in ('active', 'ended')),
  source          text,                 -- 'package' | 'addon' | 'reconcile' | 'retry'
  subscription_id text,
  started_at      timestamptz not null default now(),
  ended_at        timestamptz,
  ended_reason    text,                 -- 'cancelled' | 'refunded' | text from the daily check
  last_run_at     timestamptz,
  last_run_note   text,
  ended_notified_at timestamptz
);
alter table public.title22_training_accounts enable row level security;
revoke all on public.title22_training_accounts from anon, authenticated;

create table if not exists public.title22_training_assignments (
  staff_id     uuid primary key references public.staff(id) on delete cascade,
  owner_id     uuid not null,
  facility_id  uuid not null references public.facilities(id) on delete cascade,
  bundle       text,                    -- 'rcfe1' | 'arf8' | 'arf12' | null = samples only
  course_ids   integer[] not null default '{}',   -- what they should be enrolled in
  enrolled_ids integer[] not null default '{}',   -- what the portal confirmed
  status       text not null default 'pending'
               check (status in ('pending', 'enrolled', 'needs_choice', 'failed')),
  has_email    boolean not null default false,    -- a real address, not @learners.title22.app
  emailed_at   timestamptz,
  emailed_ids  integer[] not null default '{}',   -- the courses the sent email named
  attempts     integer not null default 0,
  last_error   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists title22_training_assignments_owner
  on public.title22_training_assignments (owner_id, status);
alter table public.title22_training_assignments enable row level security;
revoke all on public.title22_training_assignments from anon, authenticated;

-- The owner's list: one row per account the flow looks after. Owner only.
-- Counts only and the account's own email; no staff names, no learner ids.
create or replace function public.title22_paid_training_list()
returns table (
  owner_id uuid, account_email text, state text, source text,
  started_at timestamptz, ended_at timestamptz, ended_reason text,
  homes integer, staff_count integer, with_courses integer,
  no_email integer, needs_choice integer, failed integer,
  last_error text, last_run_at timestamptz
)
language plpgsql security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and title22_is_partner_admin) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return query
  select a.owner_id,
         u.email::text,
         a.state, a.source, a.started_at, a.ended_at, a.ended_reason,
         (select count(*)::integer from public.facilities f where f.user_id = a.owner_id),
         (select count(*)::integer from public.staff s
            join public.facilities f on f.id = s.facility_id
           where f.user_id = a.owner_id and s.active = true),
         (select count(*)::integer from public.title22_training_assignments t
           where t.owner_id = a.owner_id and t.status = 'enrolled'),
         (select count(*)::integer from public.title22_training_assignments t
           where t.owner_id = a.owner_id and not t.has_email),
         (select count(*)::integer from public.title22_training_assignments t
           where t.owner_id = a.owner_id and t.status = 'needs_choice'),
         (select count(*)::integer from public.title22_training_assignments t
           where t.owner_id = a.owner_id and t.status in ('failed', 'pending')),
         (select t.last_error from public.title22_training_assignments t
           where t.owner_id = a.owner_id and t.last_error is not null
           order by t.updated_at desc limit 1),
         a.last_run_at
    from public.title22_training_accounts a
    left join auth.users u on u.id = a.owner_id
   order by a.started_at desc;
end $$;
revoke all on function public.title22_paid_training_list() from public, anon;
grant execute on function public.title22_paid_training_list() to authenticated;

-- Check: expect true, true, true.
select to_regclass('public.title22_training_accounts') is not null as accounts_ready,
       to_regclass('public.title22_training_assignments') is not null as assignments_ready,
       exists (select 1 from information_schema.columns
                where table_schema = 'public' and table_name = 'facilities' and column_name = 'training_bundle') as bundle_column_ready;
