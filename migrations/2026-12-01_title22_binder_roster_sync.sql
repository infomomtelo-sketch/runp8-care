-- Title22 roster sync: the audit row for every per-resident quantity
-- change the stripe-webhook /roster-sync route makes.
--
-- Supabase SQL editor, project nwlhsshvqmbhemhxcran. Additive and
-- idempotent. Safe to re-run. Nothing is dropped or rewritten.
--
-- Why (SYNC-SPEC guard, Dec 1, 2026): the $5/mo per-resident binder
-- line's quantity tracks the roster after purchase — a resident who
-- leaves stops billing, a resident who arrives starts. Every time the
-- /roster-sync route actually changes a quantity it writes one row
-- here: the account, the home whose roster moved, the subscription
-- and item, old qty -> new qty, the active-resident count behind the
-- change, and the source (trigger = a front-end roster change;
-- reconcile = the nightly backstop, when it exists). The row is a
-- trace, never an entitlement: nothing reads this table to grant or
-- price anything — Stripe's subscription is the billing truth, the
-- corner is the roster truth, this is the paper trail between them.
--
-- ORDER OF OPERATIONS: run this BEFORE deploying the roster-sync
-- stripe-webhook build if you want the trail complete from the first
-- change. The route works without the table (its insert is
-- best-effort and logs instead of failing — the same rule as
-- checkout_sessions), so running it late breaks nothing: the rows
-- simply start when the table does.

create table if not exists public.binder_roster_sync_log (
  id                     uuid primary key default gen_random_uuid(),
  account_id             uuid not null,        -- the Title22 account (auth user id) whose subscription moved
  facility_id            uuid not null,        -- the home whose roster change triggered the sync
  stripe_subscription_id text not null,        -- the subscription carrying the per-resident line
  stripe_item_id         text,                 -- the per-resident subscription item
  old_quantity           integer,              -- quantity before the change (null if Stripe named none)
  new_quantity           integer not null,     -- quantity after — what the next invoice bills
  active_residents       integer not null,     -- total active binders across the account's binder homes at sync time
  homes                  integer not null default 1,  -- the account's binder homes counted (the floor is one per home)
  source                 text not null default 'trigger',  -- trigger | reconcile
  created_at             timestamptz not null default now()
);

create index if not exists binder_roster_sync_log_account_created_idx
  on public.binder_roster_sync_log (account_id, created_at desc);

create index if not exists binder_roster_sync_log_facility_created_idx
  on public.binder_roster_sync_log (facility_id, created_at desc);

alter table public.binder_roster_sync_log enable row level security;

-- Read: the account the row belongs to, and nobody else. Writes are
-- the webhook's alone, through the service key, which bypasses RLS —
-- there is deliberately no insert/update policy for users: a sync
-- record is written by the billing flow, never by a browser.
drop policy if exists binder_roster_sync_log_read on public.binder_roster_sync_log;
create policy binder_roster_sync_log_read on public.binder_roster_sync_log
  for select to authenticated
  using (account_id = auth.uid());

revoke all on public.binder_roster_sync_log from anon;
grant select on public.binder_roster_sync_log to authenticated;

comment on table public.binder_roster_sync_log is
  'One row per per-resident quantity CHANGE made by the stripe-webhook /roster-sync route (SYNC-SPEC, Dec 1 2026). A trace of roster -> billing — never an entitlement or pricing source.';
