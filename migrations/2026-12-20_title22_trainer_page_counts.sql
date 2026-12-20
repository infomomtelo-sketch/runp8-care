-- Title22 -- page-visit and Join-tap counts for a trainer's page (step 1 of 4).
--
-- Counts ONLY. One row per trainer code, per day, per kind ('visit' or
-- 'join'), holding a number. There is no IP address, no cookie, no device id,
-- no user id and no user agent anywhere in this table or function, so there is
-- nothing about any person to protect or to leak.
--
-- Honest limits:
--   * Anyone can reload a page and raise the number. These are rough counts,
--     not proof of anything. Nothing about commission or payouts reads them.
--   * A code that is not a real trainer code is ignored (no row is written),
--     so junk codes cannot fill the table.
--
-- This step only creates the table and the write function. The page, the Join
-- button and the reports do not use it until steps 2 and 3.
--
-- Run in the Supabase project the Title22 app connects to (the one named
-- ecrenta in your dashboard), never the nwlhs project. Safe to run twice.

create table if not exists public.title22_trainer_hits (
  code text not null,
  day  date not null default current_date,
  kind text not null check (kind in ('visit','join')),
  n    integer not null default 0,
  primary key (code, day, kind)
);
alter table public.title22_trainer_hits enable row level security;
revoke all on public.title22_trainer_hits from anon, authenticated;

-- Anyone (signed in or not) may add one to a count. Returns true if counted.
create or replace function public.title22_trainer_hit(p_code text, p_kind text)
returns boolean
language plpgsql security definer set search_path = public as $$
declare
  v_code text := lower(btrim(coalesce(p_code, '')));
  v_real text;
begin
  if p_kind not in ('visit','join') or v_code = '' or length(v_code) > 60 then
    return false;
  end if;
  select t.code into v_real from public.title22_trainers t
   where lower(t.code) = v_code limit 1;
  if v_real is null then return false; end if;
  insert into public.title22_trainer_hits (code, day, kind, n)
  values (v_real, current_date, p_kind, 1)
  on conflict (code, day, kind) do update set n = public.title22_trainer_hits.n + 1;
  return true;
end $$;
revoke all on function public.title22_trainer_hit(text, text) from public;
grant execute on function public.title22_trainer_hit(text, text) to anon, authenticated;

-- Check after running (should return one row, true, then one row with n = 1):
--   select public.title22_trainer_hit('<a real trainer code>', 'visit');
--   select * from public.title22_trainer_hits;
-- and this must return false and add no row:
--   select public.title22_trainer_hit('not-a-code', 'visit');
