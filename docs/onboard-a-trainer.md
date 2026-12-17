# Onboarding a trainer partner

The runbook for the path a partner actually walks. Written because the $29
path was debugged for a week by guessing, and this path has never been run
end to end by anybody — the first time it runs, someone is watching.

Companion to `docs/test-the-29-path.md`. Same rule: check what each hop
actually did before assuming the next one worked.

## Two separate things, and neither implies the other

People confuse these because they happen in the same tab, minutes apart.

| | What it is | What it does NOT do |
|---|---|---|
| **Classroom account** | Their own access to Title22. Plan `edu`, never expires, sample facility with a practice MAR. | Does not create a referral code. Does not pay them anything. |
| **Trainer code** | A `?ref=` link. Longer trial for their students, commission if a student subscribes. | Does not give THEM an account. Does not grant Classroom. |

A trainer who teaches with the app needs both. A pure affiliate needs only
the second. Decide which before you start.

## Order matters

**They sign up first. You grant second.**

`title22_grant_classroom_account` looks up an existing auth user by email. If
they have not signed up yet it returns `found: false` and the page says so —
nothing is queued, nothing retries. Run it again after they sign up.

1. They create an account at <https://title22.app> themselves.
2. Confirm the email address they actually used. Not the one they gave you in
   a DM — the one they typed into the signup form. A typo here reads exactly
   like "they haven't signed up yet."
3. **Partners tab → Grant classroom access →** their email.
4. Tell them to click **Load sample facility** on their own dashboard. You
   cannot do this for them, and nothing seeds until they do.

## Creating the code

**Partners tab → Create code.**

| Field | Note |
|---|---|
| Code | Becomes `?ref=<code>`. Lowercased, and anything that is not a letter, number or hyphen is stripped. `Raya G.` becomes `rayag`. |
| Trainer name | Used in the ready-to-send message. First name is taken from it. |
| Email | Optional. Not the same as the Classroom grant email and not linked to it. |
| **Commission rate %** | **Defaults to 20.** Type the rate you actually agreed. Nobody is going to catch this later — it is written into `title22_trainers` and read at payout. |
| Trial days | Defaults to 90. Their students get this instead of the standard 30 — and never less than 30. |

The code must be unique. A duplicate surfaces the raw Postgres unique-violation
message in the error line — ugly, but it did not create anything.

You get a copy-ready message back. Send that, not a bare link: it explains the
longer trial, which is the part that makes the link worth sharing.

## What the link actually does

1. Visitor lands on `https://title22.app/?ref=<code>`.
2. The code goes into `sessionStorage.title22_ref`, and
   `title22_check_trainer_code` is called to fetch the trial length. **If that
   call fails the signup still works** — they just get the default 30 days
   instead of 90. Silent by design.
3. On signup the code rides in `user_metadata.referred_by`, which survives the
   Google OAuth redirect.
4. `ensureProfile` writes `profiles.referred_by` on first login.
5. `title22_trainer_signups()` joins on it. Classroom (`edu`) accounts are
   excluded from the paid count on purpose — see
   `migrations/2026-08-19_title22_trainer_paid_count_excludes_edu.sql`.

**The link is reusable and permanent.** One code per trainer, not per class.

## Failure modes, and what each one means

| Symptom | Cause |
|---|---|
| "No account found for \<email\>" | They have not signed up, or the email differs from the one they signed up with. Not a bug. |
| "not authorized" on Create code | Your profile lacks `title22_is_partner_admin`. Set it in the database; the Partners tab is Owner-only and reads the same flag. |
| "Partner report unavailable" | `migrations/2026-08-03_title22_trainers.sql` has not been run. |
| Referred signup got 30 days, not 90 | `title22_check_trainer_code` failed or the code does not exist. Check the code was created BEFORE the link was shared. |
| Signup does not appear under their code | `profiles.referred_by` was not written. Most likely they already had a profile — the upsert uses `ignoreDuplicates`, so an existing row is never re-stamped. Referral capture only works for a genuinely new account. |
| They see no MAR in the sample facility | The MAR is on only for plan `edu` **standing in the sample facility**. Their own real facility correctly has no MAR. That is not a bug — see the `showMAR` section in CLAUDE.md. |

## What they see, so you can say it accurately

A Classroom account gets the sample facility only: **eight invented residents
and a practice MAR**. The roster is fixed — add, edit and delete are refused at
the function, not just hidden, so there is no field to type a real name into.
Written up in `docs/classroom-practice-mar.md`.

Say that plainly to a trainer. "You can practise charting on it, and you cannot
put a real resident in it" is the honest sentence, and it is also the selling
point for a classroom.

## Class link (2026-12-16)

A Classroom trainer's Lessons tab has a **Class link** button (only in their own
sample class). It gives `title22.app/?class=<code>`, one reusable code per class.

A student who opens it, signs up or signs in, and is joined to the trainer's
sample class as a **Caregiver**, then lands on Lessons. Server side:
`title22_join_class` (migrations/2026-12-16_title22_class_link.sql). It joins
ONLY a facility named `Sunrise Demo Home (Sample)` owned by an `edu` account, so
a real home can never be reached with a class code. The trainer can turn the
link off and on.

The class link does NOT carry the trainer's `?ref=` code: no longer trial, no
commission. That stays with the `?ref=` link. A student with their own trial
plan sees the lessons in the class but not the practice MAR, because the MAR
gate reads the student's own plan (`edu` only). Not changed.

## Trainer self sign-up (2026-12-16, questions added same day)

`title22.app/?trainer=1#signup`. A trainer signs up from that link. On first
sign-in the app asks 4 short questions: where they train (school or company),
city, are they teaching now, how many students, what they teach. Then, if
"teaching now" is Yes, it does the setup by itself: Classroom (edu) account,
a trainer code, the sample class, the starter lessons, a short welcome guide,
and Lessons opens with the **Class link** showing. Nothing for Eli to grant.

- Server: `title22_become_trainer(school, city, teaching, students, teaches)`
  (migrations/2026-12-16c_title22_trainer_questions.sql). Only a Free Trial or
  Free account is converted. An account that already pays is never asked and
  never changed (`has_plan`).
- **Teaching now = No:** nothing is granted, the account stays on the normal
  trial, and the answers are saved as a lead (`granted = false`). Coming back to
  the link later and answering Yes grants it.
- **Trainer code:** made automatically, `<school letters>-<4 random>`, 20%
  commission record, 90-day trial. The class link carries it (`&ref=`), so a
  student who signs up through the link gets 90 days and is counted on the
  trainer. The commission is a RECORD: payouts are still a manual step by the
  Title22 team, and no screen says otherwise.
- The answers are self-reported and NOT verified. They filter casual sign-ups
  and give a list of leads (school and city). They do not stop someone who lies.
- Every sign-up is logged in `title22_trainer_self_signups`. To review the leads:
  `select * from title22_trainer_self_signups_list();` as a partner admin.
  To undo one: set that profile's `title22_plan` back to `trial` and set the
  code inactive in `title22_trainers`.
- Risk to know: `edu` never expires and allows one real home, so anyone who
  finds the `?trainer=1` link and answers Yes gets a free account.
- Students who join by class link are Supervisors, so the starter lessons'
  Staff and Compliance steps work. They get a short welcome guide once. It says
  "your first home stays free" (the terms say so) and never ties that to
  certification.

## Class view: a short menu inside the practice class (2026-12-16)

Inside a Classroom account's sample home (`Sunrise Demo Home (Sample)`), the menu is short.
`t22ClassViewKind()` decides: the owner on the `edu` plan = trainer; any other member = student.
`t22ApplyClassView()` (called from `applyRoleUI`) adds `t22-cv-hide` to every menu and sidebar entry
not in `T22_CV_KEEP`, and removes it again outside the class.

- Student: Lessons, My own home, Account, Log out.
- Trainer: Lessons, Staff, Checklist, Training, Team, My own home, Account, Log out.
- The facility switcher is hidden inside the class. **My own home** opens the person's own real
  home, or starts one (`addFacilityGuard`, so the plan's home limit still applies).
- Display only. `allowedTabs()` is unchanged, so no access rule moved, and a lesson step can
  still open any screen the role may open. The class always opens on Lessons.
- Not for staff logins (they have their own menu) or the public sandbox.
- Part 2 (not built): lesson step buttons that open a screen with a "Back to the lesson" bar,
  and Title22's own videos inside lessons (each checked first; never CTC's without written OK).

## Class start card (2026-12-16)

In the practice class (`t22ClassViewKind()` true), Lessons opens with `t22ClassStartCard()`: a short
video (`videos/title22-whats-new.mp4`, 1:18, invented people, plays only when tapped) and buttons that
open Staff, Compliance and Training, only those the role may already open. `t22OpenFromLesson` sets
`t22LessonReturn`, and `t22SyncLessonBar` shows a "Back to the lesson" button on every other screen until
the person returns to Lessons. The card states no requirement. No SQL, no access rule changed.
The clip shows no partner name or logo. Its text says MAR + ADL is an optional add-on: recheck that
line if the add-on changes. The trainer video (TikTok watermark) is NOT in the app yet.

## One-tap share to students (2026-12-16)

The trainer's welcome guide and the Lessons class-link panel carry a **Share class link** / **Share to students**
button (`t22ShareClassLink`). It opens the phone's share sheet with one ready message (`t22ClassMessage`), or
copies it where there is no share sheet. The message names no student and sends nothing from Title22: the trainer
sends it from their own phone to their own roster. When the trainer's code rides in the link, the message says the
trainer may earn a commission (keep that line). It refuses if the link is turned off. The class setup (practice
home, starter lessons, link) already ran on sign-up; this only adds the button. No SQL.

## Trainer auto-invite (2026-12-16)

The class link is never something a trainer hunts for (the owner: users leave).
Modelled on Google Classroom / Duolingo for Schools (one link, shown on the main
screen) and Dropbox-style in-product prompts.

- Until the first student joins: an "Invite students" card on top of Lessons,
  the same card in Tello's dock (which opens by itself once per class,
  `maybeOpenTrainerInvite`), and a bubble "Your class link is ready. Tap to
  share" beside Tello. Buttons: Share class link, Copy.
- The count is `facility_members` rows in the practice class that are not the
  trainer (`t22RefreshJoined`, re-read when the tab comes back into view).
- First student joined: Tello says so once (`title22_tello_setup_first_student_<facility>`),
  the card turns into "N students in your class" and only then offers
  "Invite another trainer".
- "Invite a trainer" also sits beside "Share your link" in the Partners tab. The
  message carries `title22.app/?trainer=1#signup` only: no referral code, so it
  makes no commission claim. Do not add one without a decision on trainer-to-trainer rewards.
- Written in the page: no AI call, nothing sent. Not tested in a live browser.

## Trainer sign-up beats an old class link (2026-12-16)

Found in the owner's live test: a phone that still held an old `?class=` link
joined the NEW trainer account to that class as a Supervisor before the trainer
setup ran. The account was Classroom but only a member, so it saw the student
view and no class of its own was built (`facility_members` showed one
`supervisor` row and nothing owned).

- `t22JoinClassFromLink` now does nothing while a trainer sign-up is pending
  (`title22_trainer` flag, or `user_metadata.trainer` not yet done) and drops the
  stored class link. A granted trainer also drops it.
- Repair at sign-in: a Classroom account that owns no home and is only a member
  of sample classes gets its own practice class built (`t22TrainerSetup`).
  It stays a member of the other class.
- Not tested in a live browser; syntax check only.

## Always a way back to Lessons (2026-12-16)

Owner's live test: after tapping a menu item in the class view there was no way
back to the class. The "Back to the lesson" pill only showed after the start
card's buttons. Now, in the class view (trainer and student):

- the pill "‹ Back to Lessons" shows on every screen except Lessons;
- the account menu has a **Lessons** button in its footer (`menu-class-lessons`).
