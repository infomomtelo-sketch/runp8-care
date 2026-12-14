-- Hours for the bundle courses, so a finished one reaches the training record. 2026-12-14.
--
-- The Worker logs hours ONLY from title22_course_catalog, matched on
-- external_ref = the portal's course number. The only rows added so far were
-- practice-site courses, so a finished bundle course logged no_course_hours.
--
-- Hours: the partner's product listing (workers/title22-learnupon/bundles.js).
-- Topic: set only where the course title names it; the rest count as "other".
-- The free samples carry 0 hours and no certificate in that listing, so they
-- get no row and add no hours.
-- INACTIVE: recording works, and the app's course lists do not change.
-- Additive and safe to run twice.
insert into public.title22_course_catalog
  (provider, title, credit_hours, topic_hours, delivery, counts_toward, external_ref, active)
select 'Training partner', v.title, v.credit_hours, v.topic_hours::jsonb, 'self_paced', 'direct_care', v.external_ref, false
  from (values
    ('Activities of Daily Living - The Essentials - 3 Hours', 3, '{"personal_care": 3}', '5320040'),
    ('Behavior Issues - 1 Hour', 1, '{}', '5321286'),
    ('Common Infectious Diseases - 2 Hours', 2, '{"infection_control": 2}', '5321331'),
    ('Communication Skills - 1 Hour', 1, '{}', '5321334'),
    ('Dementia: Behavior as Communication - 3 Hours', 3, '{"dementia": 3}', '5321405'),
    ('Dementia: Getting Through the Day - 2 Hours', 2, '{"dementia": 2}', '5321407'),
    ('Dementia: This is Your Brain on Music - 1 Hour', 1, '{"dementia": 1}', '5321455'),
    ('Dementia: Understanding the Disease - 2 Hours', 2, '{"dementia": 2}', '5321457'),
    ('Developmental Disabilities - 3 Hours', 3, '{}', '5321459'),
    ('Don''t Get Burned by Fire Code! - 1 Hour', 1, '{"emergency": 1}', '5321483'),
    ('Hospice Care - 2 Hours', 2, '{"postural_hospice": 2}', '5321487'),
    ('Infection Control - 1 Hour', 1, '{"infection_control": 1}', '5321489'),
    ('LGBTQIA+ Issues in Residential Care - 1 Hour', 1, '{"lgbt_cultural": 1}', '5321495'),
    ('Managing Aggressive Behaviors - 0.5 Hour', 0.5, '{}', '5321501'),
    ('Medications: The SMART™ Approach - 4 Hours', 4, '{"medication": 4}', '5321503'),
    ('Postural Supports - 2 Hours', 2, '{"postural_hospice": 2}', '5321578'),
    ('Preparing for Disasters - 2.5 Hours', 2.5, '{"emergency": 2.5}', '5321580'),
    ('Recognizing and Reporting Abuse - 1 Hour', 1, '{"elder_abuse": 1}', '5321589'),
    ('Residents'' Rights for ARF - 1 Hour', 1, '{"residents_rights": 1}', '5321597'),
    ('Residents'' Rights for RCFE - 1 Hour', 1, '{"residents_rights": 1}', '5321599'),
    ('Restricted and Prohibited Conditions for RCFE - 1 Hour', 1, '{"postural_hospice": 1}', '5321603')
  ) as v(title, credit_hours, topic_hours, external_ref)
 where not exists (select 1 from public.title22_course_catalog c where c.external_ref = v.external_ref);

-- Check: expect 21 rows.
select external_ref, title, credit_hours, topic_hours
  from public.title22_course_catalog where provider = 'Training partner' order by external_ref;
