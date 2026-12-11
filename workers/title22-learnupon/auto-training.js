// Automatic staff training after a paid training plan. 2026-12-11.
//
// Someone buys a package or a training add-on; nothing is left for a person to
// tap. For every active staff member of every real home on the account:
//
//   1. work out the courses (RCFE: "RCFE Annual Training #1"; ARF: the 8-hour or
//      12-hour "#1" the home chose; plus the free samples, as before),
//   2. enroll them on the course portal,
//   3. email them a personal link (a real address only, never the made-up
//      @learners.title22.app one),
//   4. tell the subscriber who got what, and who needs the link by hand.
//
// Staff added later are picked up by the cron in index.js (every 15 minutes),
// which also retries anything that failed. Cancel or refund stops new
// enrollments; courses already assigned stay.
//
// This file has no imports from index.js (index.js imports this one), so the
// pieces it needs arrive in `deps`: rest, makeInvite, enroll, email, sampleIds.
// That also keeps every function here testable without a network.
import { createHash } from 'node:crypto';
import { BUNDLES, COURSE_TITLES } from './bundles.js';

export const LEARNER_DOMAIN = 'learners.title22.app';
export const MAX_ATTEMPTS = 20;       // 15-minute runs: about five hours of retries, then the owner's list says so
export const MAX_STAFF_PER_RUN = 25;  // keeps one run inside the Worker's subrequest budget; the next run continues

// The free samples (agreement Exhibit B). An ARF home gets Residents' Rights for
// ARF (5321834) in place of the RCFE one (5321832).
export const SAMPLE_TITLES = {
  5321842: 'Caregiving 101',
  5321840: 'Infection Control - 1 Hour',
  5321836: 'Recognizing and Reporting Abuse - 1 Hour',
  5321832: "Residents' Rights for RCFE",
  5321834: "Residents' Rights for ARF",
};
const ARF_SAMPLE_SWAP = { 5321832: 5321834 };

export const courseTitle = (id) => COURSE_TITLES[id] || SAMPLE_TITLES[id] || null;
export const isArf = (type) => String(type || '').trim().toLowerCase() === 'arf';
export const sha8 = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 16);

export function validRealEmail(email) {
  const e = String(email || '').trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && !e.endsWith('@' + LEARNER_DOMAIN) ? e : null;
}

// Which courses a home's staff should have. Never guesses an ARF length:
// without a choice they get the samples and the subscriber is asked.
export function wantedFor(facility, sampleIds) {
  const arf = isArf(facility && facility.facility_type);
  const samples = (sampleIds || []).map(id => (arf && ARF_SAMPLE_SWAP[id]) || id);
  let bundle = 'rcfe1';
  if (arf) bundle = (facility.training_bundle === 'arf8' || facility.training_bundle === 'arf12') ? facility.training_bundle : null;
  if (!bundle) return { bundle: null, needsChoice: true, courseIds: [...new Set(samples)] };
  return { bundle, needsChoice: false, courseIds: [...new Set([...samples, ...BUNDLES[bundle].courses])] };
}

// What the portal confirmed, read off the enrollment steps joinStaffGroup
// records: a 2xx or an "already enrolled" answer counts, nothing else does.
export function enrolledFromSteps(steps) {
  const out = [];
  for (const s of steps || []) {
    const m = /^enrollment (\d+)$/.exec(s && s.step || '');
    if (!m) continue;
    if ((s.http >= 200 && s.http < 300) || /already/i.test(s.says || '')) out.push(Number(m[1]));
  }
  return [...new Set(out)];
}

const sameSet = (a, b) => {
  const x = new Set(a || []), y = new Set(b || []);
  return x.size === y.size && [...x].every(v => y.has(v));
};
const missing = (want, have) => (want || []).filter(id => !(have || []).includes(id));
const isRealHome = (f) => f && f.is_demo !== true && !/\((sample|demo)\)/i.test(String(f.name || ''));

// ---- database --------------------------------------------------------------
async function getJson(deps, env, path) {
  const r = await deps.rest(env, path);
  if (!r.ok) throw new Error(`read ${path.split('?')[0]} failed: HTTP ${r.status}`);
  return r.json();
}

export async function startAccount(env, deps, ownerId, { source, subscriptionId } = {}) {
  const row = { owner_id: ownerId, state: 'active', ended_at: null, ended_reason: null, ended_notified_at: null };
  if (source) row.source = source;
  if (subscriptionId) row.subscription_id = subscriptionId;
  const r = await deps.rest(env, 'title22_training_accounts?on_conflict=owner_id', {
    method: 'POST', headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(row),
  });
  if (!r.ok) throw new Error('could not record the training account: HTTP ' + r.status);
}

// Ends the account (cancelled or refunded). Courses already assigned stay.
// Returns true only the first time, so the owner is told once.
export async function endAccount(env, deps, ownerId, reason) {
  const r = await deps.rest(env, `title22_training_accounts?owner_id=eq.${encodeURIComponent(ownerId)}&state=eq.active`, {
    method: 'PATCH', headers: { 'Prefer': 'return=representation' },
    body: JSON.stringify({ state: 'ended', ended_at: new Date().toISOString(), ended_reason: reason || 'ended' }),
  });
  if (!r.ok) throw new Error('could not end the training account: HTTP ' + r.status);
  const rows = await r.json().catch(() => []);
  if (!rows.length) return false;
  await deps.email(env, {
    template: 'training_owner_note', dedupe_key: `training_ended:${ownerId}:${rows[0].ended_at}`,
    subject: `Training stopped for an account (${reason || 'ended'})`,
    lines: [
      `Automatic training stopped for account ${ownerId} (${reason || 'ended'}).`,
      'No new staff will be enrolled. Courses already assigned stay as they are.',
      'It shows as Ended in the Paid training list.',
    ],
  }).catch(() => null);
  await deps.rest(env, `title22_training_accounts?owner_id=eq.${encodeURIComponent(ownerId)}`, {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' }, body: JSON.stringify({ ended_notified_at: new Date().toISOString() }),
  }).catch(() => null);
  return true;
}

async function saveAssignment(env, deps, row) {
  const r = await deps.rest(env, 'title22_training_assignments?on_conflict=staff_id', {
    method: 'POST', headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ ...row, updated_at: new Date().toISOString() }),
  });
  if (!r.ok) throw new Error('could not save a training assignment: HTTP ' + r.status);
}

// ---- one account -----------------------------------------------------------
// Safe to run any number of times: it only acts on what is missing.
// opts.force retries a person who has used up their automatic attempts.
export async function runOwner(env, deps, ownerId, opts = {}) {
  const out = { owner_id: ownerId, skipped: null, staff: 0, enrolled: 0, emailed: 0, failed: 0, needs_choice: 0, no_email: 0, more_to_do: false };

  const accts = await getJson(deps, env, `title22_training_accounts?owner_id=eq.${encodeURIComponent(ownerId)}&select=state&limit=1`);
  if (!accts.length || accts[0].state !== 'active') { out.skipped = 'not_active'; return out; }

  // A full refund switches the flag off; that is what "stop" means here.
  const prof = await getJson(deps, env, `profiles?id=eq.${encodeURIComponent(ownerId)}&select=title22_training_included&limit=1`);
  if (!prof.length || prof[0].title22_training_included !== true) {
    await endAccount(env, deps, ownerId, 'training_off');
    out.skipped = 'training_off';
    return out;
  }

  const facilities = (await getJson(deps, env, `facilities?user_id=eq.${encodeURIComponent(ownerId)}&select=id,name,facility_type,training_bundle,is_demo`)).filter(isRealHome);
  if (!facilities.length) { out.skipped = 'no_homes'; return out; }
  const byId = new Map(facilities.map(f => [f.id, f]));
  const ids = facilities.map(f => f.id).join(',');
  const staff = await getJson(deps, env, `staff?facility_id=in.(${ids})&active=eq.true&select=id,facility_id,full_name,email&order=created_at`);
  const existing = new Map((await getJson(deps, env, `title22_training_assignments?owner_id=eq.${encodeURIComponent(ownerId)}&select=*`)).map(a => [a.staff_id, a]));
  out.staff = staff.length;

  const sampleIds = deps.sampleIds(env);
  const summary = { assigned: [], noEmail: [], failed: [], needsChoice: new Map(), key: [] };
  let budget = MAX_STAFF_PER_RUN;

  for (const person of staff) {
    const home = byId.get(person.facility_id);
    if (!home) continue;
    const want = wantedFor(home, sampleIds);
    const a = existing.get(person.id);
    const real = validRealEmail(person.email);
    const enrolledNow = (a && a.enrolled_ids) || [];
    const lacksCourses = missing(want.courseIds, enrolledNow).length > 0;
    const emailedIds = (a && a.emailed_ids) || [];
    const wantsEmail = !!real && !want.needsChoice && missing(enrolledNow.filter(id => want.courseIds.includes(id)), emailedIds).length > 0;
    const exhausted = a && a.status === 'failed' && (a.attempts || 0) >= MAX_ATTEMPTS && !opts.force;

    if (want.needsChoice) summary.needsChoice.set(home.id, home.name || 'Your home');
    // Nothing missing and nothing unsent: leave them alone. (A home that has
    // just chosen its ARF length shows up as missing courses, so it is not
    // skipped here.)
    if (!lacksCourses && !wantsEmail) continue;
    if (exhausted) continue;
    if (budget-- <= 0) { out.more_to_do = true; break; }

    const name = deps.splitName(person.full_name || '');
    let enrolledIds = enrolledNow;
    let error = null;
    let made = null;

    if (lacksCourses || wantsEmail) {
      made = await deps.makeInvite(person.id, person.facility_id, ownerId, name, real, env);
      if (made.error) error = 'Could not make the training link.';
    }
    if (!error && lacksCourses) {
      const g = await deps.enroll(env, made.inv, want.courseIds);
      const confirmed = enrolledFromSteps(g.steps);
      enrolledIds = [...new Set([...enrolledNow, ...confirmed])];
      if (g.status === 'off') error = 'Enrollment is not set up on the course platform yet.';
      else if (g.status === 'failed') error = String(g.note || 'Enrollment was refused.').slice(0, 300);
    }

    const complete = missing(want.courseIds, enrolledIds).length === 0;
    const status = error || !complete ? 'failed' : (want.needsChoice ? 'needs_choice' : 'enrolled');
    const row = {
      staff_id: person.id, owner_id: ownerId, facility_id: person.facility_id,
      bundle: want.bundle, course_ids: want.courseIds, enrolled_ids: enrolledIds,
      status, has_email: !!real, last_error: error,
      attempts: error ? ((a && a.attempts) || 0) + 1 : 0,
    };
    if (a) { row.emailed_at = a.emailed_at; row.emailed_ids = a.emailed_ids; }

    let sent = false;
    if (!error && complete && real && !want.needsChoice && made && made.link) {
      const names = want.courseIds.map(courseTitle).filter(Boolean);
      const r = await deps.email(env, {
        template: 'staff_training_assigned', email: real, user_id: ownerId,
        dedupe_key: `staff_training:${person.id}:${sha8(enrolledIds.slice().sort().join(','))}:${sha8(made.link)}`,
        first_name: name.first || '', home_name: home.name || 'your home',
        courses: names, link: made.link, days: 30,
      }).catch(() => null);
      sent = !!(r && r.ok);
      if (sent) { row.emailed_at = new Date().toISOString(); row.emailed_ids = enrolledIds; out.emailed++; }
    }
    await saveAssignment(env, deps, row);

    if (status === 'failed') { out.failed++; summary.failed.push(person.full_name || 'Staff member'); summary.key.push(person.id + ':f'); }
    else if (status === 'needs_choice') { out.needs_choice++; }
    else {
      out.enrolled++;
      if (!real) { out.no_email++; summary.noEmail.push(person.full_name || 'Staff member'); summary.key.push(person.id + ':n'); }
      else if (sent) { summary.assigned.push({ name: person.full_name || 'Staff member', home: home.name || '', courses: want.courseIds.map(courseTitle).filter(Boolean) }); summary.key.push(person.id + ':e'); }
    }
  }

  // The subscriber hears about this run only when something changed in it.
  const changed = summary.assigned.length || summary.noEmail.length || summary.failed.length || summary.needsChoice.size;
  if (changed && !opts.quiet) {
    // A needs-choice home is repeated in every run's change set; key it by day so it nags once a day at most.
    const day = new Date().toISOString().slice(0, 10);
    const keyBits = summary.key.slice().sort().join(',') + '|' + [...summary.needsChoice.keys()].sort().join(',') + (summary.needsChoice.size ? '|' + day : '');
    await deps.email(env, {
      template: 'training_subscriber_summary', user_id: ownerId,
      dedupe_key: `training_summary:${ownerId}:${sha8(keyBits)}`,
      assigned: summary.assigned, no_email: summary.noEmail, failed: summary.failed.length,
      needs_choice: [...summary.needsChoice.values()],
    }).catch(() => null);
  }

  await deps.rest(env, `title22_training_accounts?owner_id=eq.${encodeURIComponent(ownerId)}`, {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ last_run_at: new Date().toISOString(), last_run_note: `staff ${out.staff}, enrolled ${out.enrolled}, emailed ${out.emailed}, failed ${out.failed}, no email ${out.no_email}, needs choice ${out.needs_choice}` }),
  }).catch(() => null);
  return out;
}

// The cron: every active account, oldest run first, a few per tick.
export async function runAllActive(env, deps, limit = 10) {
  const rows = await getJson(deps, env, `title22_training_accounts?state=eq.active&select=owner_id&order=last_run_at.asc.nullsfirst&limit=${limit}`);
  const results = [];
  for (const r of rows) {
    try { results.push(await runOwner(env, deps, r.owner_id)); }
    catch (e) { console.error('title22-learnupon: auto training failed for one account:', (e && e.message) || e); results.push({ owner_id: r.owner_id, error: String((e && e.message) || e).slice(0, 200) }); }
  }
  return results;
}
