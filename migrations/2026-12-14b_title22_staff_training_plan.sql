-- The training an administrator chooses for one staff member (2026-12-14).
-- Empty means the home's usual package. Additive; safe to run twice.
alter table public.staff add column if not exists training_plan text
  check (training_plan in ('rcfe_initial','rcfe_annual','arf8_annual','arf12_annual'));

select count(*) as staff_rows, count(training_plan) as with_a_choice from public.staff;
