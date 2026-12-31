-- Set due date for a home's own trainings. 2026-12-31.
--
-- NOT RUN. The owner runs it in the Supabase SQL editor of the Title22
-- project, after 2026-12-31_title22_custom_trainings.sql. Safe to run twice.
-- Adds one nullable column. Empty means due dates work as before.
--
-- Undo: alter table public.title22_ct_items drop column if exists first_due;

alter table public.title22_ct_items add column if not exists first_due date;
