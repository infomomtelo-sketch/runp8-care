-- Title22 -- a "why" on each classroom lesson question.
--
-- Shown to the student right after they answer, and again in the list of what
-- they missed. Optional: a question with no text here behaves as it always has.
-- Additive and safe to run twice. Nothing is changed or removed.
-- The app works without it: until it runs, questions save and load as before
-- and the trainer is told the "why" text could not be kept.
-- Run in the Title22 app project's SQL editor. Never the nwlhs project.

alter table public.title22_lesson_questions
  add column if not exists explanation text;

-- Check (optional): returns one row, 'explanation', when it is in place.
-- select column_name from information_schema.columns
--  where table_schema='public' and table_name='title22_lesson_questions'
--    and column_name='explanation';
