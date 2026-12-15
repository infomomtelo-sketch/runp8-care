// title22-learnupon — receives LearnUpon webhooks from a training partner's sandbox portal.
//
// TEST ENDPOINT. A training partner hosts its staff courses on LearnUpon; Title22 staff will launch them by single sign-on and the
// completion comes back here. This Worker is the first half of that: it
// proves a completion can travel from the partner's sandbox portal into our database.
// Every event goes to public.learnupon_events, a log. A course completion is
// also turned into staff_trainings rows when the Worker can say who and how
// many hours without guessing (see recordTraining); otherwise the log row says
// why not, in training_status.
//
// For now this receives test data only: invented learners on the partner's
// sandbox portal. No resident information is involved, ever;
// a course completion carries a learner and a course, nothing else.
//
// Routes:
//   POST /api/learnupon/webhook   the address given to the partner for its portal
//   POST /api/learnupon/sso       signed sign-on link for the signed-in Title22 user
//   POST /api/learnupon/staff-link a link the owner texts to ONE staff member
//   POST /api/learnupon/sync-completions  pull a home's completions from
//                                 the portal into staff records: who is
//                                 learning what, on this home
//   POST /api/learnupon/my-courses  the signed-in person's own courses on
//                                 the portal, each with its status
//   POST /api/learnupon/my-launch a signed sign-on link that opens one of
//                                 the person's own courses (redirect_uri)
//   POST /api/learnupon/auto-train  automatic training after a paid plan: called by
//                                 stripe-webhook (service secret) and by the owner's
//                                 Retry button; a cron runs every active account
//   POST /api/staff/upsert-login  the administrator makes (or resets) a
//                                 username + code for one staff member; the
//                                 Worker creates the auth user confirmed
//   POST /api/staff/remove-login  remove a staff login, its seat and its
//                                 auth user
//   GET  /t/<token>               that link, opened on the staff member's phone
//                                 (title22.app/train/<token> redirects here)
//   POST /t/<token>               "Start my training": enrolls the staff
//                                 learner in their courses (when set up), then signs on
//   GET  /health                  yes/no for each secret, never a value; and
//                                 the last staff enrollment, step by step
//
// LearnUpon has two webhook formats and the portal decides which it sends:
//   v2 (current): JSON body {"data":[event, ...]}, up to 10 events per POST,
//       signed with HMAC-SHA256 of the RAW body, hex, in X-Webhook-Signature.
//       Event type in X-Webhook-Type.
//   v1 (legacy):  one event per POST with a "header" object holding
//       webHookType and an MD5 "signature" = md5(<JSON without the signature
//       element> + ":" + secret). Rebuilding that JSON byte for byte depends
//       on how LearnUpon serialises it, so v1 is best effort: if real v1
//       deliveries fail the check, ask the partner to switch the portal to v2 rather
//       than loosening the check.
// Docs: https://docs.learnupon.com/webhooks/v2/ and /webhooks/
//
// Both are verified before anything is parsed or written. A bad signature is
// 401 and writes nothing. A missing secret is 503, not 200, so LearnUpon keeps
// retrying (v2 retries for 72 hours) instead of the event being lost while the
// secret is being set.
//
// node:crypto (nodejs_compat in wrangler.toml) rather than Web Crypto because
// Web Crypto has no MD5 in Node, and the test runs the real file under Node.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { runOwner, runAllActive, startAccount, endAccount, wantedFor } from './auto-training.js';
import { enrollHome } from './enroll-home.js';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), { status, headers: { ...JSON_HEADERS, ...extra } });
}

// Only the app may ask for a sign-on link from a browser. The webhook needs no
// CORS: LearnUpon posts server to server.
const SSO_ORIGINS = ['https://title22.app', 'https://www.title22.app'];

function ssoCors(request) {
  const origin = request.headers.get('origin');
  if (!origin || !SSO_ORIGINS.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin',
  };
}

// LearnUpon SQSSO ("signed query string" sign-on). The partner portal's
// Settings -> Integrations -> SQSSO page sets the format, and these are its
// values: the link is <portal>/sqsso?Email=<email>&TS=<unix seconds>&SSOToken=<t>
// where t = hex SHA-256 of "USER=<email>&TS=<ts>&KEY=<secret>". Built here, on
// the server, because the secret must never reach a browser.
export function sqssoUrl(portal, email, ts, secret) {
  const token = createHash('sha256').update(`USER=${email}&TS=${ts}&KEY=${secret}`).digest('hex');
  const base = String(portal).replace(/\/+$/, '');
  // Email goes in RAW, not encodeURIComponent'd: LearnUpon's SQSSO endpoint reads
  // the Email parameter literally and does not URL-decode it, so an encoded address
  // arrives as "staff-...%40learners.title22.app" and matches no learner (confirmed
  // by LearnUpon via Hannah, Oct 29, 2026 — the cause of every "Resource not
  // available" sign-in failure). The token is signed over the raw email either way.
  return `${base}/sqsso?Email=${email}&TS=${ts}&SSOToken=${token}`;
}

async function signedInUser(request, env) {
  const auth = request.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!token) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + token },
  });
  if (!res.ok) return null;
  return res.json();
}

// Test phase: only the app owner (profiles.title22_is_partner_admin) may sign
// on. Anyone else would be created as a learner on the partner's portal the
// moment they tapped, which nobody has agreed to yet.
async function isPartnerAdmin(userId, env) {
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(userId)}&select=title22_is_partner_admin`,
    { headers: { 'apikey': env.SUPABASE_SERVICE_KEY, 'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_KEY } }
  );
  if (!res.ok) return false;
  const rows = await res.json();
  return !!(rows[0] && rows[0].title22_is_partner_admin);
}

const REST = (env, path, init = {}) => fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
  ...init,
  headers: {
    'apikey': env.SUPABASE_SERVICE_KEY,
    'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_KEY,
    'Content-Type': 'application/json',
    ...(init.headers || {}),
  },
});

// The staff member the owner is signing on for must be in a facility the
// owner owns. Returns the facility id, or null.
async function ownedStaffFacility(staffId, userId, env) {
  if (!/^[0-9a-f-]{36}$/i.test(String(staffId))) return null;
  const r = await REST(env, `staff?id=eq.${staffId}&select=facility_id`);
  if (!r.ok) return null;
  const s = (await r.json())[0];
  if (!s || !s.facility_id) return null;
  const f = await REST(env, `facilities?id=eq.${s.facility_id}&user_id=eq.${encodeURIComponent(userId)}&select=id`);
  if (!f.ok) return null;
  return (await f.json()).length ? s.facility_id : null;
}

// As ownedStaffFacility, but an administrator on the home's team counts too:
// the person running the home day to day sends their staff's links.
async function adminStaffFacility(staffId, userId, env) {
  if (!/^[0-9a-f-]{36}$/i.test(String(staffId))) return null;
  const owned = await ownedStaffFacility(staffId, userId, env);
  if (owned) return owned;
  const r = await REST(env, `staff?id=eq.${staffId}&select=facility_id`);
  if (!r.ok) return null;
  const s = (await r.json())[0];
  if (!s || !s.facility_id) return null;
  const m = await REST(env, `facility_members?facility_id=eq.${s.facility_id}&user_id=eq.${encodeURIComponent(userId)}&role=eq.administrator&select=id`);
  if (!m.ok) return null;
  return (await m.json()).length ? s.facility_id : null;
}

async function handleSso(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_SQSSO_SECRET || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id || !user.email) return json({ error: 'not_signed_in' }, 401, cors);
  if (!(await isPartnerAdmin(user.id, env))) return json({ error: 'not_allowed' }, 403, cors);

  const email = String(user.email).trim().toLowerCase();

  // Optional: the staff member these courses are for. The completion that
  // comes back for this learner is logged as that person's training hours.
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  if (body && body.staff_id) {
    const facilityId = await ownedStaffFacility(body.staff_id, user.id, env);
    if (!facilityId) return json({ error: 'staff_not_found' }, 404, cors);
    const link = await REST(env, 'learnupon_learner_links', {
      method: 'POST', headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({ learner_email: email, staff_id: body.staff_id, facility_id: facilityId, linked_by: user.id }),
    });
    if (!link.ok) return json({ error: 'link_failed' }, 500, cors);
  }

  const ts = Math.floor(Date.now() / 1000);
  const url = sqssoUrl(env.LEARNUPON_PORTAL_URL, email, ts, env.LEARNUPON_SQSSO_SECRET);
  return json({ url, email }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- A staff member trains from their own phone -----------------------------
// The owner makes a link for one staff member and texts it; the staff member
// opens it anywhere and lands on the portal signed in as their OWN learner.
// One email per person: when the staff record carries the address the owner
// invited them with, the learner is that address. A staff record with no
// email on file still gets an address that names the staff record and no
// one. migrations/2026-10-06b_learnupon_staff_links.sql,
// migrations/2026-11-30_team_join_codes.sql.
const LEARNER_DOMAIN = 'learners.title22.app';
const LINK_DAYS = 30;
const APP_TRAIN_URL = 'https://title22.app/train/';

export function staffLearnerEmail(staffId) {
  return `staff-${String(staffId).toLowerCase()}@${LEARNER_DOMAIN}`;
}
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

// "Maria de la Cruz" -> Maria / de la Cruz. Only used to name the learner on
// the portal; an empty name is fine.
export function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] || '', last: parts.slice(1).join(' ') };
}

// Shared by the per-person link and enroll-all: revoke any live invite for
// this staff member, store a fresh one (hash only), and record the learner
// link so completions file to them. Returns { inv, link, expires_at } —
// inv is the shape joinStaffGroup needs (learner_email, first_name,
// last_name) — or { error: 'link_failed' }. The caller decides what the
// link is for.
// The address a staff member's learner signs in under. The portal's sign-on
// reads the address straight from the link, and a "+" in it did not sign the
// person in (2026-12-14), so those use the made-up address, as blank ones do.
export function staffSignOnEmail(email, staffId) {
  const e = String(email || '').trim().toLowerCase();
  return e && !e.includes('+') ? e : staffLearnerEmail(staffId);
}

async function makeStaffInvite(staffId, facilityId, userId, name, emailArg, env) {
  // One email per person: the staff record's email when it has one, the
  // made-up address only for staff with no email on file.
  const email = staffSignOnEmail(emailArg, staffId);
  // One live link per staff member: a new one switches the old one off.
  const off = await REST(env, `learnupon_staff_invites?staff_id=eq.${staffId}&revoked_at=is.null`, {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ revoked_at: new Date().toISOString() }),
  });
  if (!off.ok) return { error: 'link_failed' };

  const token = randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + LINK_DAYS * 86400e3).toISOString();
  const inv = await REST(env, 'learnupon_staff_invites', {
    method: 'POST', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({
      token_hash: hashToken(token), expires_at: expires, staff_id: staffId, facility_id: facilityId,
      learner_email: email, first_name: name.first || null, last_name: name.last || null, created_by: userId,
    }),
  });
  if (!inv.ok) return { error: 'link_failed' };

  // Completions by this learner are this staff member's hours from now on.
  const link = await REST(env, 'learnupon_learner_links', {
    method: 'POST', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ learner_email: email, staff_id: staffId, facility_id: facilityId, linked_by: userId }),
  });
  if (!link.ok) return { error: 'link_failed' };
  return { inv: { learner_email: email, first_name: name.first || null, last_name: name.last || null }, link: APP_TRAIN_URL + token, expires_at: expires };
}

async function handleStaffLink(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_SQSSO_SECRET || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  // Every link opened creates a learner on the partner's portal. Until the
  // partner agrees (STAFF_LINKS_OPEN = "true" in wrangler.toml, and the app's
  // T22_STAFF_TRAINING_LINKS_OPEN), only the app owner may make one. After
  // that, each home's owner and administrators send their own, with no one
  // to wait for.
  const open = String(env.STAFF_LINKS_OPEN || '').toLowerCase() === 'true';
  if (!open && !(await isPartnerAdmin(user.id, env))) return json({ error: 'not_allowed' }, 403, cors);

  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const staffId = body && body.staff_id;
  const facilityId = staffId ? await adminStaffFacility(staffId, user.id, env) : null;
  if (!facilityId) return json({ error: 'staff_not_found' }, 404, cors);

  const s = await REST(env, `staff?id=eq.${staffId}&select=full_name,email`);
  const row = s.ok ? ((await s.json())[0] || {}) : {};
  const name = splitName(row.full_name || '');
  // One email per person: the invited email on the staff record is the
  // learner's email. The made-up address stays only for staff with no
  // email on file.
  const made = await makeStaffInvite(staffId, facilityId, user.id, name, row.email, env);
  if (made.error) return json({ error: 'link_failed' }, 500, cors);

  return json({ link: made.link, expires_at: made.expires_at }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- Set up training for every active staff member at once -----------------
// POST /api/learnupon/staff-enroll-all — one tap on the Training tab ("Set
// up training for all staff"). Same gate as the per-person link
// (STAFF_LINKS_OPEN or partner-admin), same invite + learner link per
// person, then the same joinStaffGroup enrollment each person gets when
// they press "Start my training" on their own link. Runs one person at a
// time so a slow portal answer for one person never takes the others
// down; the response carries a per-person outcome, so partial progress
// is visible. A fresh link is made for every person on every run,
// exactly as handleStaffLink does — a new link switches the old one off.
// The courses are the same list joinStaffGroup uses
// (LEARNUPON_STAFF_COURSE_IDS — the agreement's designated free sample
// courses, wrangler.toml); the paid catalog is not in that list.

// As adminStaffFacility, but for a home directly: the caller owns it or
// administers it. The id is checked as a safe identifier (letters,
// digits, hyphens) before it goes into a query — real ids are UUIDs,
// but the check is the shape, not the format, so a lookup for anything
// else simply finds nothing.
async function adminFacility(facilityId, userId, env) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(String(facilityId))) return false;
  const f = await REST(env, `facilities?id=eq.${encodeURIComponent(facilityId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`);
  if (f.ok && (await f.json()).length) return true;
  const m = await REST(env, `facility_members?facility_id=eq.${encodeURIComponent(facilityId)}&user_id=eq.${encodeURIComponent(userId)}&role=eq.administrator&select=id`);
  if (!m.ok) return false;
  return (await m.json()).length > 0;
}

async function handleStaffEnrollAll(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_SQSSO_SECRET || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  // Same gate as the per-person link: every link opened creates a learner
  // on the partner's portal, so until the partner agrees only the app
  // owner may do it for a whole home at once.
  const open = String(env.STAFF_LINKS_OPEN || '').toLowerCase() === 'true';
  if (!open && !(await isPartnerAdmin(user.id, env))) return json({ error: 'not_allowed' }, 403, cors);

  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const facilityId = body && body.facility_id;
  if (!facilityId || !(await adminFacility(facilityId, user.id, env))) return json({ error: 'facility_not_found' }, 404, cors);

  // Active is the staff page's definition (active === true).
  const sres = await REST(env, `staff?facility_id=eq.${encodeURIComponent(facilityId)}&active=eq.true&select=id,full_name,email&order=full_name`);
  if (!sres.ok) return json({ error: 'staff_lookup_failed' }, 500, cors);
  const people = await sres.json();

  const results = [];
  for (const person of people) {
    if (!person || !person.id) continue;
    const name = splitName(person.full_name || '');
    const made = await makeStaffInvite(person.id, facilityId, user.id, name, person.email, env);
    if (made.error) {
      results.push({ staff_id: person.id, name: person.full_name || 'Staff member', status: 'failed', note: 'Could not make the training link.', link: null, expires_at: null });
      continue;
    }
    const g = await joinStaffGroup(env, made.inv);
    if (g.status === 'failed') console.warn('title22-learnupon: staff courses not all set up:', g.note);
    if (g.status !== 'off') await logStaffJoin(env, made.inv, g, 'title22_staff_enroll_all');
    // 'ready' can mean just enrolled, or enrolled long ago: the enrollment
    // steps say which — every one answered "already" means already set up.
    const enrollSteps = (g.steps || []).filter(x => /^enrollment \d+$/.test(x.step || ''));
    const allAlready = enrollSteps.length > 0 && enrollSteps.every(x => /already/i.test(x.says || ''));
    let status = 'enrolled', note = null;
    if (g.status === 'off') { status = 'not_configured'; note = 'Enrollment is not set up on the course platform yet.'; }
    else if (g.status === 'failed') { status = 'failed'; note = g.note || 'Enrollment was refused.'; }
    else if (allAlready) { status = 'already_set_up'; }
    results.push({ staff_id: person.id, name: person.full_name || 'Staff member', status, note, link: made.link, expires_at: made.expires_at });
  }
  const counts = { enrolled: 0, already_set_up: 0, failed: 0, not_configured: 0 };
  for (const r of results) if (r.status in counts) counts[r.status]++;
  return json({ results, counts }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- Connect a just-joined member to LearnUpon ---------------------------
// POST /api/learnupon/staff-joined — called by the app right after a join
// code is redeemed (the code-first entry, or the onboarding box). The join
// already happened; this only sets up the person's training: the same
// learner link + sample-course enrollment enroll-all makes, for this one
// staff member. The caller must be a member of the facility (any role —
// the caller IS the joined member) or its owner, and the staff row must
// belong to that facility. The partner gate still guards learner creation:
// while it is closed the join stands and no learner is made, said plainly
// in the result — never silently pretended.
async function isFacilityMember(facilityId, userId, env) {
  if (!/^[A-Za-z0-9-]{1,64}$/.test(String(facilityId))) return false;
  const f = await REST(env, `facilities?id=eq.${encodeURIComponent(facilityId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`);
  if (f.ok && (await f.json()).length) return true;
  const m = await REST(env, `facility_members?facility_id=eq.${encodeURIComponent(facilityId)}&user_id=eq.${encodeURIComponent(userId)}&select=id`);
  if (!m.ok) return false;
  return (await m.json()).length > 0;
}

async function handleStaffJoined(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_SQSSO_SECRET || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const facilityId = body && body.facility_id;
  const staffId = body && body.staff_id;
  // The caller proves they belong to this home, and the staff row proves it
  // belongs to the same home. Either check failing is the same answer: this
  // home is not theirs to set training up for.
  if (!facilityId || !staffId || !/^[0-9a-f-]{36}$/i.test(String(staffId)) || !(await isFacilityMember(facilityId, user.id, env))) {
    return json({ error: 'facility_not_found' }, 404, cors);
  }
  const s = await REST(env, `staff?id=eq.${staffId}&select=facility_id,full_name,email`);
  if (!s.ok) return json({ error: 'staff_lookup_failed' }, 500, cors);
  const row = (await s.json())[0] || {};
  if (!row.facility_id || String(row.facility_id) !== String(facilityId)) return json({ error: 'facility_not_found' }, 404, cors);

  // Same gate as the per-person link and enroll-all: making the learner
  // creates a learner on the partner's portal. While it is closed only the
  // app owner may do it — and the joined member still keeps their join:
  // this route answers 200 with learner 'gated', never a refusal.
  const open = String(env.STAFF_LINKS_OPEN || '').toLowerCase() === 'true';
  if (!open && !(await isPartnerAdmin(user.id, env))) {
    return json({ ok: true, joined: true, learner: 'gated', note: 'Training is not switched on for this home yet — the join is done, and training will be set up when it is.' }, 200, { ...cors, 'Cache-Control': 'no-store' });
  }

  const name = splitName(row.full_name || '');
  const made = await makeStaffInvite(staffId, facilityId, user.id, name, row.email, env);
  if (made.error) return json({ ok: true, joined: true, learner: 'failed', note: 'Could not make the training link.' }, 200, { ...cors, 'Cache-Control': 'no-store' });
  const g = await joinStaffGroup(env, made.inv);
  if (g.status === 'failed') console.warn('title22-learnupon: staff courses not all set up:', g.note);
  if (g.status !== 'off') await logStaffJoin(env, made.inv, g, 'title22_staff_joined');
  const enrollSteps = (g.steps || []).filter(x => /^enrollment \d+$/.test(x.step || ''));
  const allAlready = enrollSteps.length > 0 && enrollSteps.every(x => /already/i.test(x.says || ''));
  let learner = 'enrolled', note = null;
  if (g.status === 'off') { learner = 'not_configured'; note = 'Enrollment is not set up on the course platform yet.'; }
  else if (g.status === 'failed') { learner = 'failed'; note = g.note || 'Enrollment was refused.'; }
  else if (allAlready) { learner = 'already_set_up'; }
  return json({ ok: true, joined: true, learner, note, link: made.link, expires_at: made.expires_at }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- Staff logins (Caring Data shape) -------------------------------------
// POST /api/staff/upsert-login and /api/staff/remove-login — the
// administrator makes a username + code for one staff member, and the staff
// member signs in with it and lands straight in as that staff member.
// The code IS the person's password: it stays good until the administrator
// resets it (a new code) or removes the login.
//
// The auth user is made HERE, not in the browser: this project's Supabase
// has email confirmation switched on, so a client-side signUp would leave
// the account unconfirmed — and the synthesized staff address can never
// receive a confirmation link. The service key creates the account with
// email_confirm: true through the Auth Admin API. Only a SHA-256 of the
// code is stored in staff_logins; the plain code is never written anywhere
// except the auth user's password, which only the Admin API can set.
// The caller must own or administer the facility — not just be a member.
function staffLoginEmail(staffId) { return `staff-${staffId}@staff.title22.app`; }
function staffLoginUsernameValid(username) { return /^[a-z0-9]{3,30}$/.test(String(username || '').trim().toLowerCase()); }
function staffLoginCodeValid(code) { return typeof code === 'string' && code.length >= 6 && code.length <= 64; }

const authAdmin = (env, path, init = {}) => fetch(`${env.SUPABASE_URL}/auth/v1/admin/${path}`, {
  ...init,
  headers: {
    'apikey': env.SUPABASE_SERVICE_KEY,
    'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_KEY,
    'Content-Type': 'application/json',
    ...(init.headers || {}),
  },
});

async function adminFindUserByEmail(env, email) {
  const r = await authAdmin(env, 'users?per_page=1000');
  if (!r.ok) return null;
  const data = await r.json().catch(() => ({}));
  const users = Array.isArray(data) ? data : (data.users || []);
  return users.find(u => String(u.email || '').toLowerCase() === String(email).toLowerCase()) || null;
}

// One login can cover several homes (migration 2026-12-12b): staff_login_homes
// links a login to one staff record per home. These two reads are the only way
// the handlers below find "the login for this staff record" and "the homes of
// this login", so the rule lives in one place.
async function homeLinkForStaff(env, staffId) {
  const r = await REST(env, `staff_login_homes?staff_id=eq.${encodeURIComponent(staffId)}&select=id,login_id,staff_id,facility_id`);
  if (!r.ok) return { error: true };
  return { link: (await r.json())[0] || null };
}
async function loginHomes(env, loginId) {
  const r = await REST(env, `staff_login_homes?login_id=eq.${encodeURIComponent(loginId)}&select=id,staff_id,facility_id`);
  if (!r.ok) return null;
  return await r.json();
}
async function loginById(env, loginId) {
  const r = await REST(env, `staff_logins?id=eq.${encodeURIComponent(loginId)}&select=id,auth_user_id,staff_id,facility_id,username,login_email,attempts,code_hash`);
  if (!r.ok) return { error: true };
  return { login: (await r.json())[0] || null };
}

async function handleStaffUpsertLogin(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: 'not_configured' }, 503, cors);
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const facilityId = body && body.facility_id;
  const staffId = body && body.staff_id;
  const username = String((body && body.username) || '').trim().toLowerCase();
  const code = String((body && body.code) || '').trim();
  if (!facilityId || !staffId || !/^[0-9a-f-]{36}$/i.test(String(staffId))) return json({ error: 'invalid_request' }, 400, cors);
  if (!staffLoginUsernameValid(username)) return json({ error: 'invalid_username' }, 400, cors);
  if (!staffLoginCodeValid(code)) return json({ error: 'invalid_code' }, 400, cors);
  if (!(await adminFacility(facilityId, user.id, env))) return json({ error: 'facility_not_found' }, 404, cors);
  const s = await REST(env, `staff?id=eq.${staffId}&select=facility_id,full_name`);
  if (!s.ok) return json({ error: 'staff_lookup_failed' }, 500, cors);
  const row = (await s.json())[0] || {};
  if (!row.facility_id || String(row.facility_id) !== String(facilityId)) return json({ error: 'facility_not_found' }, 404, cors);
  // Usernames are unique across the whole project: two staff members in two
  // homes must not share one, or the sign-in check could not tell them apart.
  const taken = await REST(env, `staff_logins?username=ilike.${encodeURIComponent(username)}&select=id,staff_id`);
  if (!taken.ok) return json({ error: 'login_lookup_failed' }, 500, cors);
  const takenRows = await taken.json();
  const lk = await homeLinkForStaff(env, staffId);
  if (lk.error) return json({ error: 'login_lookup_failed' }, 500, cors);
  let existing = null;
  if (lk.link) {
    const got = await loginById(env, lk.link.login_id);
    if (got.error) return json({ error: 'login_lookup_failed' }, 500, cors);
    existing = got.login;
  }
  const clash = takenRows.find(r => !existing || String(r.id) !== String(existing.id));
  if (clash) return json({ error: 'username_taken' }, 409, cors);
  // A login that covers more than one home belongs to the PERSON. One home's
  // administrator must not reset it: they would learn the new code and could
  // sign in as the person into the other homes. The person changes their own.
  if (existing) {
    const homes = await loginHomes(env, existing.id);
    if (!homes) return json({ error: 'login_lookup_failed' }, 500, cors);
    if (homes.length > 1) return json({ error: 'shared_login' }, 409, cors);
  }
  const loginEmail = existing && existing.login_email ? existing.login_email : staffLoginEmail(staffId);
  // Create or reset the auth user. A stored auth_user_id is tried first; a
  // missing or stale one falls back to finding the account by email, then
  // to creating it. Each step is best-effort in sequence — a reset that
  // fails because the account was deleted out of band is remade, not refused.
  let authUserId = existing && existing.auth_user_id;
  if (authUserId) {
    const up = await authAdmin(env, `users/${encodeURIComponent(authUserId)}`, { method: 'PUT', body: JSON.stringify({ password: code, email_confirm: true }) });
    if (!up.ok) authUserId = null;
  }
  if (!authUserId) {
    const found = await adminFindUserByEmail(env, loginEmail);
    if (found && found.id) {
      const up = await authAdmin(env, `users/${encodeURIComponent(found.id)}`, { method: 'PUT', body: JSON.stringify({ password: code, email_confirm: true }) });
      if (up.ok) authUserId = found.id;
    }
  }
  if (!authUserId) {
    const created = await authAdmin(env, 'users', { method: 'POST', body: JSON.stringify({ email: loginEmail, password: code, email_confirm: true, user_metadata: { staff_login: true, facility_id: facilityId, staff_id: staffId } }) });
    if (!created.ok) {
      // Say WHY in the body: the app shows it, and a bare auth_user_failed hid the cause.
      const why = await created.text().catch(() => '');
      console.error('title22-learnupon: staff login auth create failed', created.status, why.slice(0, 300));
      return json({ error: 'auth_user_failed', detail: `${created.status} ${why.slice(0, 160)}` }, 500, cors);
    }
    const made = await created.json().catch(() => ({}));
    authUserId = made.id || null;
    if (!authUserId) return json({ error: 'auth_user_failed' }, 500, cors);
  }
  const codeHash = createHash('sha256').update(code).digest('hex');
  const now = new Date().toISOString();
  if (existing) {
    const w = await REST(env, `staff_logins?id=eq.${existing.id}`, { method: 'PATCH', body: JSON.stringify({ username, code_hash: codeHash, auth_user_id: authUserId, attempts: 0, updated_at: now }) });
    if (!w.ok) return json({ error: 'login_save_failed' }, 500, cors);
  } else {
    const loginId = crypto.randomUUID();
    const w = await REST(env, 'staff_logins', { method: 'POST', headers: { 'Prefer': 'return=minimal' }, body: JSON.stringify({ id: loginId, staff_id: staffId, facility_id: facilityId, username, code_hash: codeHash, login_email: loginEmail, auth_user_id: authUserId, attempts: 0 }) });
    if (!w.ok) return json({ error: 'login_save_failed' }, 500, cors);
    const hl = await REST(env, 'staff_login_homes', { method: 'POST', headers: { 'Prefer': 'return=minimal' }, body: JSON.stringify({ login_id: loginId, staff_id: staffId, facility_id: facilityId }) });
    if (!hl.ok) {
      // A login with no home can never sign in; do not leave one behind.
      await REST(env, `staff_logins?id=eq.${loginId}`, { method: 'DELETE' });
      return json({ error: 'login_save_failed' }, 500, cors);
    }
  }
  return json({ ok: true, username, login_email: loginEmail }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

async function handleStaffRemoveLogin(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: 'not_configured' }, 503, cors);
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const facilityId = body && body.facility_id;
  const staffId = body && body.staff_id;
  if (!facilityId || !staffId || !/^[0-9a-f-]{36}$/i.test(String(staffId))) return json({ error: 'invalid_request' }, 400, cors);
  if (!(await adminFacility(facilityId, user.id, env))) return json({ error: 'facility_not_found' }, 404, cors);
  const lk = await homeLinkForStaff(env, staffId);
  if (lk.error) return json({ error: 'login_lookup_failed' }, 500, cors);
  const none = () => json({ ok: true, removed: false }, 200, { ...cors, 'Cache-Control': 'no-store' });
  if (!lk.link || String(lk.link.facility_id) !== String(facilityId)) return none();
  const got = await loginById(env, lk.link.login_id);
  if (got.error) return json({ error: 'login_lookup_failed' }, 500, cors);
  const login = got.login;
  // THIS home lets the person go: their seat here and the link here. Their
  // other homes are not touched. The seat goes first, so a failure later
  // never leaves a person with access the home meant to take away.
  if (login && login.auth_user_id) {
    await REST(env, `facility_members?facility_id=eq.${encodeURIComponent(facilityId)}&user_id=eq.${encodeURIComponent(login.auth_user_id)}`, { method: 'DELETE' });
  }
  await REST(env, `staff_login_homes?id=eq.${encodeURIComponent(lk.link.id)}`, { method: 'DELETE' });
  const left = login ? await loginHomes(env, login.id) : [];
  if (login && left && left.length === 0) {
    // No home left: the login itself goes, and the account with it, so the
    // username + code stop working.
    if (login.auth_user_id) {
      const del = await authAdmin(env, `users/${encodeURIComponent(login.auth_user_id)}`, { method: 'DELETE' });
      if (!del.ok) console.warn('title22-learnupon: staff auth user not deleted:', login.auth_user_id);
    }
    await REST(env, `staff_logins?id=eq.${encodeURIComponent(login.id)}`, { method: 'DELETE' });
  } else if (login && String(login.staff_id) === String(staffId)) {
    // The person stays elsewhere; "where it was first made" no longer exists.
    await REST(env, `staff_logins?id=eq.${encodeURIComponent(login.id)}`, { method: 'PATCH', body: JSON.stringify({ staff_id: null, facility_id: null }) });
  }
  return json({ ok: true, removed: true, still_in_other_homes: !!(left && left.length) }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// A staff member changes their OWN code. The sign-in check reads a hash kept
// in staff_logins and the account's password is set through the Auth Admin
// API, so both change together here; changing the password from the app
// alone would leave the two disagreeing and lock the person out. The old
// code is asked for, so a phone left unlocked cannot change it quietly, and
// a wrong old code counts against the same five-try lock as a wrong sign-in.
async function handleStaffChangeCode(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: 'not_configured' }, 503, cors);
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const oldCode = String((body && body.old_code) || '').trim();
  const newCode = String((body && body.new_code) || '').trim();
  if (!oldCode) return json({ error: 'invalid_request' }, 400, cors);
  // The project's password rule: a capital, a small letter and a digit.
  if (!staffLoginCodeValid(newCode) || !/[a-z]/.test(newCode) || !/[A-Z]/.test(newCode) || !/[0-9]/.test(newCode)) return json({ error: 'invalid_code' }, 400, cors);
  if (newCode === oldCode) return json({ error: 'same_code' }, 400, cors);
  const r = await REST(env, `staff_logins?auth_user_id=eq.${encodeURIComponent(user.id)}&select=id,code_hash,attempts`);
  if (!r.ok) return json({ error: 'login_lookup_failed' }, 500, cors);
  const login = (await r.json())[0];
  if (!login) return json({ error: 'no_staff_login' }, 404, cors);
  if ((login.attempts || 0) >= 5) return json({ error: 'locked' }, 423, cors);
  if (createHash('sha256').update(oldCode).digest('hex') !== login.code_hash) {
    await REST(env, `staff_logins?id=eq.${encodeURIComponent(login.id)}`, { method: 'PATCH', body: JSON.stringify({ attempts: (login.attempts || 0) + 1, updated_at: new Date().toISOString() }) });
    return json({ error: 'wrong_code' }, 403, cors);
  }
  const up = await authAdmin(env, `users/${encodeURIComponent(user.id)}`, { method: 'PUT', body: JSON.stringify({ password: newCode, email_confirm: true }) });
  if (!up.ok) return json({ error: 'auth_user_failed' }, 500, cors);
  const w = await REST(env, `staff_logins?id=eq.${encodeURIComponent(login.id)}`, { method: 'PATCH', body: JSON.stringify({ code_hash: createHash('sha256').update(newCode).digest('hex'), attempts: 0, updated_at: new Date().toISOString() }) });
  if (!w.ok) {
    // Put the password back, so the hash and the account still agree.
    await authAdmin(env, `users/${encodeURIComponent(user.id)}`, { method: 'PUT', body: JSON.stringify({ password: oldCode }) });
    return json({ error: 'login_save_failed' }, 500, cors);
  }
  return json({ ok: true }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

function page(title, text, status) {
  const esc = (v) => String(v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">`
    + `<title>${esc(title)}</title><body style="font-family:system-ui,sans-serif;max-width:420px;margin:15vh auto;padding:0 20px;color:#1d2b2a">`
    + `<h1 style="font-size:20px">${esc(title)}</h1><p style="font-size:16px;line-height:1.5">${esc(text)}</p></body>`,
    { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } }
  );
}

// The staff member's first stop: a Title22 page that says what happens next,
// with one button. Opening the link signs nobody on, so a text message's link
// preview cannot create a learner on the partner's portal; only the button's
// POST does. Written for any training partner: its name comes from the
// optional TRAINING_PARTNER_NAME secret, never from this public file.
async function readInvite(token, env) {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return { dead: true };
  if (!env.LEARNUPON_SQSSO_SECRET || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return { down: true };
  const h = hashToken(token);
  const r = await REST(env, `learnupon_staff_invites?token_hash=eq.${h}&select=learner_email,first_name,last_name,staff_id,facility_id,expires_at,revoked_at,use_count`);
  if (!r.ok) return { down: true };
  const inv = (await r.json())[0];
  if (!inv || inv.revoked_at || !(new Date(inv.expires_at) > new Date())) return { dead: true };
  return { inv, h };
}

const deadPage = () => page('This link isn\'t active', 'Ask your administrator to send you a new training link.', 404);
const downPage = () => page('Training is not available right now', 'Please try again later.', 503);

// The how-to video on the welcome page is served by the app's own site
// (videos/ in this repo, deployed with title22.app), not by this Worker.
const HOWTO_VIDEO = 'https://title22.app/videos/staff-training-howto.mp4';
const HOWTO_POSTER = 'https://title22.app/videos/staff-training-howto.jpg';

export function welcomePage(token, firstName, partnerName) {
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const who = String(partnerName || '').trim();
  const site = who ? `${esc(who)}'s training site` : 'our training partner\'s site';
  const cert = who ? esc(who) : 'the training partner';
  const hi = String(firstName || '').trim() ? `Hi ${esc(String(firstName).trim())},` : 'Hi,';
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">`
    // What a text or email shows as the link's card. No name in it.
    + `<title>Your Title22 training link</title><meta property="og:title" content="Your Title22 training link"><meta property="og:description" content="Tap to start your online training. This link is just for you, so please don't share it."><meta property="og:image" content="${HOWTO_POSTER}">`
    + `<body style="margin:0;background:#f4f7f6;font-family:system-ui,-apple-system,sans-serif;color:#1d2b2a">`
    + `<main style="max-width:440px;margin:0 auto;padding:32px 20px 40px">`
    + `<p style="font-weight:700;font-size:15px;letter-spacing:.02em;color:#2f6f63;margin:0 0 24px">Title22</p>`
    + `<h1 style="font-size:24px;margin:0 0 8px">${hi}</h1>`
    + `<p style="font-size:17px;line-height:1.5;margin:0 0 20px">Your home has set up online training for you. Watch this short video first.</p>`
    + `<video controls playsinline preload="metadata" poster="${HOWTO_POSTER}" style="display:block;width:100%;max-height:70vh;border-radius:12px;background:#000;margin:0 0 24px"><source src="${HOWTO_VIDEO}" type="video/mp4"></video>`
    + `<ol style="font-size:16px;line-height:1.5;padding-left:22px;margin:0 0 28px">`
    + `<li style="margin-bottom:10px">Tap <b>Start my training</b>. You'll go to ${site}, already signed in.</li>`
    + `<li style="margin-bottom:10px">The first time, it asks you to complete your profile. Your name is filled in. Tap <b>Save</b>.</li>`
    + `<li style="margin-bottom:10px">Tap a course, then <b>Start now</b>. Stay until the timer reaches zero and you see the last page. Need a break? Tap <b>Save and exit</b> and finish later.</li>`
    + `<li>When you finish, it shows on your training record in Title22. If a course has a certificate, it comes from ${cert}.</li>`
    + `</ol>`
    + `<form method="post" action="/t/${esc(token)}"><button type="submit" style="width:100%;min-height:56px;border:0;border-radius:12px;background:#2f6f63;color:#fff;font:inherit;font-size:18px;font-weight:600;cursor:pointer">Start my training</button></form>`
    + `<p style="font-size:14px;line-height:1.5;color:#5b6b69;margin:20px 0 0">This link is just for you, so please don't share it. Questions? Ask your administrator.</p>`
    + `</main></body></html>`,
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' } }
  );
}

async function handleStaffWelcome(token, env) {
  const r = await readInvite(token, env);
  if (r.dead) return deadPage();
  if (r.down) return downPage();
  return welcomePage(token, r.inv.first_name, env.TRAINING_PARTNER_NAME);
}

// The staff learner is enrolled in their courses before signing on, so the
// courses are waiting when they arrive. Sign-on links cannot do this
// (LearnUpon's SQSSO has no group or course parameter); the portal API can.
// Two ways, either or both: LEARNUPON_STAFF_COURSE_IDS enrolls in those
// courses directly; LEARNUPON_STAFF_GROUP_ID adds the learner to a group whose
// courses they then get. Off until the API key and one of those are set, and
// never in the way: any failure still signs the person on.
const API_TIMEOUT_MS = 4000;

const staffCourseIds = (env) => String(env.LEARNUPON_STAFF_COURSE_IDS || '').split(',').map(x => x.trim()).filter(x => /^\d+$/.test(x)).map(Number);
const staffGroupId = (env) => (/^\d+$/.test(String(env.LEARNUPON_STAFF_GROUP_ID || '').trim()) ? Number(String(env.LEARNUPON_STAFF_GROUP_ID).trim()) : null);

export function staffGroupReady(env) {
  return !!(env.LEARNUPON_API_USERNAME && env.LEARNUPON_API_PASSWORD && env.LEARNUPON_PORTAL_URL
    && (staffGroupId(env) || staffCourseIds(env).length));
}

// redirect: 'manual' because fetch turns a POST that meets a 301/302 into a
// GET with no body. The live portal answered every enrollment POST with 400
// "failed to find the enrollment specified" (2026-10-07) while every GET
// worked, which is what a POST silently replayed as GET /enrollments looks
// like. So a redirect is followed here with the same method and body, and,
// when `steps` is given, logged (host and path only, never the query).
async function portalApi(env, path, init = {}, steps = null) {
  const auth = Buffer.from(`${env.LEARNUPON_API_USERNAME}:${env.LEARNUPON_API_PASSWORD}`).toString('base64');
  const opts = {
    ...init, redirect: 'manual',
    headers: { 'Authorization': 'Basic ' + auth, 'Content-Type': 'application/json', 'Accept': 'application/json' },
  };
  let url = String(env.LEARNUPON_PORTAL_URL).replace(/\/+$/, '') + '/api/v1/' + path;
  for (let hop = 0; ; hop++) {
    const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    const loc = r.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(r.status) || !loc || hop >= 2) return r;
    const next = new URL(loc, url);
    if (steps) steps.push({ step: `redirect ${init.method || 'GET'} ${path.split('?')[0]}`, http: r.status, says: next.host + next.pathname });
    url = next.toString();
  }
}

// LearnUpon answers a user search as {"user":[...]}; accept the near shapes too.
const firstUser = (d) => [].concat((d && (d.user || d.users)) || (Array.isArray(d) ? d : []))[0] || null;

// What the portal said, short and with any email address taken out, so it can
// be logged and shown on /health without naming anyone.
export const portalSays = (t) => String(t || '').replace(/[^\s"'<>]+@[^\s"'<>]+/g, '[email]').replace(/\s+/g, ' ').trim().slice(0, 200);

// One POST that may legitimately be refused because it is already done.
async function addOnce(env, path, body, label, steps) {
  const r = await portalApi(env, path, { method: 'POST', body: JSON.stringify(body) }, steps);
  const text = await r.text().catch(() => '');
  steps.push({ step: label, http: r.status, says: portalSays(text) });
  if (r.ok) return null;
  return /already/i.test(text) ? null : `${label} ${r.status}`;
}

// Every portal answer is kept in `steps`, so a failure can be read afterwards
// (handleStaffGo logs it to learnupon_events and /health shows the latest).
// The body is the documented one (LearnUpon API guide, "Create an
// enrollment", read 2026-10-07): the user by EMAIL and the course by
// course_id. A numeric user id is not accepted there, which is why
// { user_id, course_id } and { userId, courseId } were both refused with 400
// "failed to find the enrollment specified".
async function enrollOnce(env, email, c, steps) {
  const r = await portalApi(env, 'enrollments', { method: 'POST', body: JSON.stringify({ Enrollment: { email, course_id: c } }) }, steps);
  const text = await r.text().catch(() => '');
  steps.push({ step: `enrollment ${c}`, http: r.status, says: portalSays(text) });
  if (r.ok || /already/i.test(text)) return null;
  return `enrollment ${c} refused`;
}

// Every shape was refused and `courses/<id>` answered 400 for all four ids
// (2026-10-07), which suggests the ids are not the portal's course ids. So on
// a refusal, list the courses the API does know: id, name and any
// status/publish field, nothing else. Course titles only, no people.
export function courseList(text) {
  let d; try { d = JSON.parse(text); } catch { return null; }
  const rows = [].concat((d && (d.courses || d.course)) || (Array.isArray(d) ? d : []));
  return rows.slice(0, 30).map(c => Object.fromEntries(Object.entries(c || {})
    .filter(([k, v]) => v === null || typeof v !== 'object')
    .filter(([k]) => /^(id|name|status|state|published|.*publish.*|.*version.*|course_type|type|reference_code|.*code)$/i.test(k))
    .map(([k, v]) => [k, typeof v === 'string' ? portalSays(v).slice(0, 80) : v])));
}

async function portalCourses(env, steps) {
  const r = await portalApi(env, 'courses', {}, steps);
  const text = await r.text().catch(() => '');
  const list = r.ok ? courseList(text) : null;
  steps.push({ step: 'course list', http: r.status, says: list ? `${list.length} courses` : portalSays(text) });
  return list;
}

// `courseIds` is optional: the automatic training flow names the courses for a
// paid home (its bundle plus the samples). Every older caller passes nothing and
// gets the configured sample list exactly as before.
export async function joinStaffGroup(env, inv, courseIds) {
  if (!staffGroupReady(env)) return { status: 'off', steps: [] };
  const steps = [];
  const fail = (note) => ({ status: 'failed', note, steps });
  try {
    let u = null;
    const found = await portalApi(env, 'users/search?email=' + encodeURIComponent(inv.learner_email));
    const foundText = await found.text().catch(() => '');
    steps.push({ step: 'user search', http: found.status, says: portalSays(foundText) });
    if (found.ok) { try { u = firstUser(JSON.parse(foundText)); } catch { u = null; } }
    else if (found.status !== 404) return fail(`user search ${found.status}`);
    let made = false;
    if (!u || !u.id) {
      // Made here rather than by sign-on, so the name is spelled as Title22 has it.
      const r = await portalApi(env, 'users', {
        method: 'POST',
        body: JSON.stringify({ User: {
          email: inv.learner_email, first_name: inv.first_name || 'Staff', last_name: inv.last_name || 'Member',
          // Never used: this learner only ever arrives by signed sign-on.
          password: randomBytes(18).toString('base64url') + 'Aa1!',
        } }),
      }, steps);
      const text = await r.text().catch(() => '');
      steps.push({ step: 'user create', http: r.status, says: portalSays(text) });
      let d = null; try { d = JSON.parse(text); } catch { d = null; }
      u = d && (d.id ? d : d.user || firstUser(d));
      if (!r.ok || !u || !u.id) return fail(`user create ${r.status}`);
      made = true;
    }
    const userId = Number(u.id);
    // All at once, so the person waits for one round trip, not five.
    const g = staffGroupId(env);
    const results = await Promise.all([
      g ? addOnce(env, 'group_memberships', { GroupMembership: { user_id: userId, group_id: g } }, 'group membership', steps) : null,
      ...((Array.isArray(courseIds) && courseIds.length ? courseIds : staffCourseIds(env))).map(c => enrollOnce(env, inv.learner_email, c, steps)),
    ].map(p => p && p.catch(err => String((err && err.name === 'TimeoutError') ? 'timeout' : (err && err.message) || err))));
    const problems = results.filter(Boolean);
    if (problems.length) {
      const out = fail(problems.join('; '));
      if (problems.some(p => /^enrollment /.test(p))) out.courses = await portalCourses(env, steps).catch(() => null);
      return out;
    }
    return { status: made ? 'joined' : 'ready', steps };
  } catch (err) {
    return fail(String(err && err.name === 'TimeoutError' ? 'timeout' : (err && err.message) || err));
  }
}

// One learnupon_events row per "Start my training" (or per person in an
// enroll-all run, webhook_type 'title22_staff_enroll_all'), so what the
// portal said is readable later. webhook_version 0 = written by Title22,
// not a webhook.
async function logStaffJoin(env, inv, g, webhookType = 'title22_staff_join') {
  await REST(env, 'learnupon_events', {
    method: 'POST', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({
      webhook_version: 0, webhook_type: webhookType, learner_email: inv.learner_email,
      training_status: g.status, training_note: g.note || null, payload: { steps: g.steps || [], courses: g.courses || null },
    }),
  }).catch(() => null);
}

// The latest of those rows for /health: when it happened and the outcome, and
// nothing else. It used to return each step's words and the course list, which
// carry what the portal said about a learner (names, portal ids). /health is
// public; the full detail stays in learnupon_events, which only the service
// key can read.
async function lastStaffJoin(env) {
  try {
    const r = await REST(env, 'learnupon_events?webhook_type=eq.title22_staff_join&select=received_at,training_status&order=received_at.desc&limit=1');
    if (!r.ok) return null;
    const row = (await r.json())[0];
    if (!row) return null;
    return { at: row.received_at, status: row.training_status };
  } catch { return null; }
}

// What a training link opens for a home that paid for Staff Training: its
// bundle plus the samples, the same list the automatic flow uses. Only the
// purchase flag counts (the partner agreement: no free paid courses), so a
// trial, a free home and the sample home get the samples. null = samples.
// The training the administrator chose for this person, or null. A separate
// read so a database without the column yet behaves as "nothing chosen".
async function staffPlan(env, staffId) {
  if (!staffId) return null;
  try {
    const r = await REST(env, `staff?id=eq.${encodeURIComponent(staffId)}&select=training_plan`);
    return r.ok ? (((await r.json())[0] || {}).training_plan || null) : null;
  } catch { return null; }
}

async function paidCourseIds(env, facilityId, staffId) {
  try {
    if (!facilityId) return null;
    const f = await REST(env, `facilities?id=eq.${encodeURIComponent(facilityId)}&select=user_id,name,facility_type,training_bundle,is_demo`);
    const home = f.ok ? (await f.json())[0] : null;
    if (!home || !home.user_id || home.is_demo === true || /\((sample|demo)\)/i.test(String(home.name || ''))) return null;
    const p = await REST(env, `profiles?id=eq.${encodeURIComponent(home.user_id)}&select=title22_training_included&limit=1`);
    const prof = p.ok ? (await p.json())[0] : null;
    if (!prof || prof.title22_training_included !== true) return null;
    // An ARF administrator's choice of 8 or 12 hours for this person wins over
    // the home's. RCFE initial and annual open the same courses.
    const arfHours = /^(arf8|arf12)_/.exec(await staffPlan(env, staffId) || '');
    return wantedFor(arfHours ? { ...home, training_bundle: arfHours[1] } : home, staffCourseIds(env)).courseIds;
  } catch { return null; }
}

// Enrolls the person who just tapped "Start my training". For a paid home,
// only the courses they do not already hold are asked for, so a later tap
// never re-enrolls a finished course.
async function joinFromLink(env, inv) {
  const paid = staffGroupReady(env) ? await paidCourseIds(env, inv.facility_id, inv.staff_id) : null;
  if (!paid) return joinStaffGroup(env, inv);
  const have = await listEnrollmentsByEmail(env, inv.learner_email).catch(() => ({}));
  const held = new Set((have.enrollments || []).map(e => e.course_id));
  const wanted = paid.filter(id => !held.has(id));
  if (!wanted.length) return { status: 'ready', steps: [] };
  return joinStaffGroup(env, inv, wanted);
}

async function handleStaffGo(token, env) {
  const r = await readInvite(token, env);
  if (r.dead) return deadPage();
  if (r.down) return downPage();
  const { inv, h } = r;

  await REST(env, `learnupon_staff_invites?token_hash=eq.${h}`, {
    method: 'PATCH', headers: { 'Prefer': 'return=minimal' },
    body: JSON.stringify({ last_used_at: new Date().toISOString(), use_count: (inv.use_count || 0) + 1 }),
  }).catch(() => null);

  const g = await joinFromLink(env, inv);
  if (g.status === 'failed') console.warn('title22-learnupon: staff courses not all set up:', g.note);
  if (g.status !== 'off') await logStaffJoin(env, inv, g);

  const ts = Math.floor(Date.now() / 1000);
  let url = sqssoUrl(env.LEARNUPON_PORTAL_URL, inv.learner_email, ts, env.LEARNUPON_SQSSO_SECRET);
  // Names the new learner on the portal. Not part of the signed message.
  if (inv.first_name) url += '&FirstName=' + encodeURIComponent(inv.first_name);
  if (inv.last_name) url += '&LastName=' + encodeURIComponent(inv.last_name);
  return new Response(null, { status: 303, headers: { Location: url, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a.trim().toLowerCase());
  const y = Buffer.from(b.trim().toLowerCase());
  return x.length === y.length && timingSafeEqual(x, y);
}

export function signV2(rawBody, secret) {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

// v1: the signature is computed over the body with the signature element
// removed. JSON.stringify keeps key order and is compact, which matches how
// LearnUpon's documented examples serialise.
export function signV1(parsed, secret) {
  const copy = JSON.parse(JSON.stringify(parsed));
  if (copy && copy.header) delete copy.header.signature;
  return createHash('md5').update(JSON.stringify(copy) + ':' + secret).digest('hex');
}

// Returns { version, type, events } for a verified delivery, or { error }.
export function verify(rawBody, headers, secret) {
  let parsed;
  try { parsed = JSON.parse(rawBody); } catch { return { error: 'bad_json' }; }

  const v2sig = headers.get('x-webhook-signature');
  if (v2sig) {
    if (!safeEqualHex(signV2(rawBody, secret), v2sig)) return { error: 'bad_signature' };
    const events = Array.isArray(parsed && parsed.data) ? parsed.data : [parsed];
    return { version: 2, type: headers.get('x-webhook-type') || null, events };
  }

  const v1sig = parsed && parsed.header && parsed.header.signature;
  if (v1sig) {
    if (!safeEqualHex(signV1(parsed, secret), v1sig)) return { error: 'bad_signature' };
    const { header, ...event } = parsed;
    return { version: 1, type: header.webHookType || null, events: [event] };
  }

  return { error: 'unsigned' };
}

const str = (v) => (v === undefined || v === null || v === '' ? null : String(v));
const num = (v) => (v === undefined || v === null || v === '' || isNaN(Number(v)) ? null : Number(v));

// One webhook event -> one learnupon_events row. Only the fields a completion
// record needs are lifted into columns; the event itself is kept in `payload`
// so we can see exactly what LearnUpon sends while this is a test. Credits are
// a list of {name, number}; summed into credit_hours for a first look only —
// the real mapping comes from title22_course_catalog, not from this sum.
export function toRow(event, { version, type, deliveryId }) {
  const user = (event && event.user) || {
    userId: event && event.userId, username: event && event.username,
    email: event && (event.userEmail || event.email),
  };
  const credits = Array.isArray(event && event.credits) ? event.credits : [];
  const creditSum = credits.reduce((n, c) => n + (num(c && c.number) || 0), 0);
  return {
    delivery_id: str(deliveryId),
    webhook_version: version,
    webhook_type: str(type),
    enrollment_id: num(event && event.enrollmentId),
    course_id: num(event && event.courseId),
    course_name: str(event && event.courseName),
    course_reference_code: str(event && event.courseReferenceCode),
    learner_id: num(user.userId),
    learner_username: str(user.username),
    learner_email: user.email ? String(user.email).trim().toLowerCase() : null,
    status: str(event && event.enrollmentStatus),
    percentage: num(event && event.percentage),
    credit_hours: credits.length ? creditSum : null,
    completed_at: str(event && event.dateCompleted),
    // Filled in for course completions; every row carries the keys because
    // PostgREST refuses a bulk insert whose rows have different keys.
    training_status: null,
    training_note: null,
    payload: event,
  };
}

// --- Completion -> training hours -----------------------------------------

export const isCourseCompletion = (row) => /course_?completion/i.test(row.webhook_type || '');
const DONE = new Set(['completed', 'passed']);

// The day the course was finished, in California, not UTC: a completion at
// 5 pm on the 6th is 00:00 UTC on the 7th.
export function pacificDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

// Same result as courseToEntries in training-rules.js (test.mjs checks they
// agree): one row per topic in the course's split, or one "other" row.
export function courseToEntries(course, staffId, date) {
  const split = (course && course.topic_hours) || {};
  const keys = Object.keys(split).filter(k => (parseFloat(split[k]) || 0) > 0);
  const base = { staff_id: staffId, training_date: date, course_id: course.id || null,
    delivery: course.delivery || null, counts_toward: course.counts_toward || 'direct_care', phase: course.phase || null };
  if (!keys.length) return [Object.assign({}, base, { topic: course.title, hours: course.credit_hours, topic_area: 'other', hands_on: false })];
  return keys.map(k => Object.assign({}, base, { topic: course.title, hours: parseFloat(split[k]), topic_area: k, hands_on: false }));
}

// Decides, and writes, the training rows for one completion. Returns
// { status, note } for the log row, or { error } when a write failed and
// LearnUpon should retry.
export async function recordTraining(env, row) {
  if (!DONE.has(String(row.status || '').toLowerCase())) return { status: 'not_completed', note: `status ${row.status || 'missing'}` };
  if (!row.learner_email || !row.course_id || !row.enrollment_id || !row.completed_at) {
    return { status: 'no_staff_link', note: 'completion is missing the learner, course, enrollment or date' };
  }
  // A date the Worker cannot read would throw below and turn into a 500 that
  // LearnUpon retries for 72 hours and then drops. Log it instead.
  if (isNaN(new Date(row.completed_at))) return { status: 'not_completed', note: `unreadable completion date ${String(row.completed_at).slice(0, 40)}` };

  const links = await REST(env, `learnupon_learner_links?learner_email=eq.${encodeURIComponent(row.learner_email)}`
    + `&created_at=lte.${encodeURIComponent(new Date(row.completed_at).toISOString())}`
    + '&select=staff_id,facility_id&order=created_at.desc&limit=1');
  if (!links.ok) return { error: 'link_lookup_failed' };
  const link = (await links.json())[0];
  if (link) {
    return fileCompletion(env, {
      staffId: link.staff_id, facilityId: link.facility_id, learnerEmail: row.learner_email,
      courseId: row.course_id, enrollmentId: row.enrollment_id, completedAt: row.completed_at, status: row.status,
    });
  }

  // No link row: the learner may have been enrolled by hand in the portal
  // (an owner enrolling from LearnUpon itself creates no link row), so the
  // completion would file nowhere. Match by the learner's email instead:
  // the staff record that carries this email, on the home it belongs to.
  // The completion files exactly as it would through a link — same catalog
  // lookup, same dedupe — and the link row is made when it files, so the
  // next completion files through the webhook too. If no staff record
  // carries the email either, nothing is filed, same as before.
  const email = String(row.learner_email).trim().toLowerCase();
  const staff = await REST(env, `staff?email=eq.${encodeURIComponent(email)}&select=id,facility_id&order=created_at.desc&limit=1`);
  if (!staff.ok) return { error: 'link_lookup_failed' };
  const person = (await staff.json())[0];
  if (!person || !person.facility_id) {
    return { status: 'no_staff_link', note: 'no one signed on from Title22 as this learner before the completion, and no staff record carries this email' };
  }
  const filed = await fileCompletion(env, {
    staffId: person.id, facilityId: person.facility_id, learnerEmail: row.learner_email,
    courseId: row.course_id, enrollmentId: row.enrollment_id, completedAt: row.completed_at, status: row.status,
  });
  if (filed.status === 'recorded') {
    // linked_by is not null and there is no signed-in user on a webhook,
    // so the home's owner stands for the link. Best-effort: the completion
    // is already filed.
    try {
      const owner = await REST(env, `facilities?id=eq.${encodeURIComponent(person.facility_id)}&select=user_id`);
      const ownerId = owner.ok ? ((await owner.json())[0] || {}).user_id : null;
      if (ownerId) await ensureLearnerLink(env, email, person.id, person.facility_id, ownerId);
    } catch { /* the completion is filed; the link is a bonus */ }
  }
  return filed;
}

// The filing itself, shared by the webhook (recordTraining, after the link
// lookup) and the completion sync (after the email match). Same catalog
// lookup by external_ref, same dedupe on source_ref, same rows. Never
// guesses hours: no catalog row means not filed.
export async function fileCompletion(env, { staffId, facilityId, learnerEmail, courseId, enrollmentId, completedAt, status }) {
  if (!DONE.has(String(status || '').toLowerCase())) return { status: 'not_completed', note: `status ${status || 'missing'}` };
  if (!learnerEmail || !courseId || !enrollmentId || !completedAt) {
    return { status: 'no_staff_link', note: 'completion is missing the learner, course, enrollment or date' };
  }
  if (isNaN(new Date(completedAt))) return { status: 'not_completed', note: `unreadable completion date ${String(completedAt).slice(0, 40)}` };

  const cat = await REST(env, `title22_course_catalog?external_ref=eq.${encodeURIComponent(String(courseId))}`
    + '&select=id,title,credit_hours,topic_hours,delivery,counts_toward,phase&limit=1');
  if (!cat.ok) return { error: 'catalog_lookup_failed' };
  const course = (await cat.json())[0];
  if (!course) return { status: 'no_course_hours', note: `course ${courseId} has no catalog entry, so no hours were logged` };

  const date = pacificDate(completedAt);
  const entries = courseToEntries(course, staffId, date).map(e => ({
    ...e,
    facility_id: facilityId,
    hours: Number(e.hours),
    notes: 'Completed on the training partner\'s course portal.',
    source_ref: `learnupon:${enrollmentId}`,
  }));
  const ins = await REST(env, 'staff_trainings?on_conflict=source_ref,topic_area', {
    method: 'POST', headers: { 'Prefer': 'resolution=ignore-duplicates,return=minimal' },
    body: JSON.stringify(entries),
  });
  if (!ins.ok) {
    console.error('staff_trainings insert failed', ins.status, await ins.text().catch(() => ''));
    return { error: 'training_write_failed' };
  }
  const hours = entries.reduce((n, e) => n + e.hours, 0);
  return { status: 'recorded', note: `${hours} h on ${date}` };
}

// One learner's enrollments, from the portal's own list (LearnUpon API
// guide, "Search for enrollments": GET /enrollments/search?email=).
// The answer is near {"enrollments":[...]}; accept the near shapes too.
// 500 per page; follow LU-Has-Next-Page, up to 5 pages. A 404 for an
// unknown address is an empty list, not a failure.
export async function listEnrollmentsByEmail(env, email) {
  const out = [];
  for (let page = 1; page <= 5; page++) {
    const r = await portalApi(env, 'enrollments/search?email=' + encodeURIComponent(email) + (page > 1 ? '&page=' + page : ''));
    const text = await r.text().catch(() => '');
    if (r.status === 404) return { enrollments: out };
    if (!r.ok) return { error: `enrollments search ${r.status}` };
    let d = null; try { d = JSON.parse(text); } catch { d = null; }
    const rows = [].concat((d && (d.enrollments || d.enrollment)) || (Array.isArray(d) ? d : []));
    for (const e of rows) {
      if (!e || typeof e !== 'object') continue;
      out.push({
        id: num(e.id), course_id: num(e.course_id), course_name: str(e.course_name),
        status: str(e.status), date_completed: str(e.date_completed), email: str(e.email),
      });
    }
    if (String(r.headers.get('lu-has-next-page') || '').toLowerCase() !== 'true') break;
  }
  return { enrollments: out };
}

// One learner-link row for an email the sync proved belongs to this staff
// member on this home, so later completions file through the webhook
// without another sync. Only when no row exists for the email yet.
async function ensureLearnerLink(env, email, staffId, facilityId, userId) {
  try {
    const r = await REST(env, `learnupon_learner_links?learner_email=eq.${encodeURIComponent(email)}&select=id&limit=1`);
    if (!r.ok) return;
    if ((await r.json()).length) return;
    await REST(env, 'learnupon_learner_links', {
      method: 'POST', headers: { 'Prefer': 'return=minimal' },
      body: JSON.stringify({ learner_email: email, staff_id: staffId, facility_id: facilityId, linked_by: userId }),
    }).catch(() => null);
  } catch { /* the sync already filed the completion; the link is a bonus */ }
}

// ---- Pull finished courses onto the record, with nobody pressing anything --
// The webhook is one way in; this is the other, so a completion still reaches
// the training record if the portal never sends it, or sent it before the
// course had hours. Each cron run reads a few linked learners' enrollments,
// taking turns, and files what is finished and not yet on the record.
export const SYNC_LEARNERS_PER_RUN = 5;
const SYNC_FILES_PER_RUN = 8;   // the rest wait for the next turn
export async function syncCompletionsRun(env, now = Date.now()) {
  const out = { learners: 0, filed: 0 };
  const [lk, cat] = await Promise.all([
    REST(env, 'learnupon_learner_links?select=learner_email,staff_id,facility_id,created_at&order=created_at.desc&limit=1000'),
    REST(env, 'title22_course_catalog?external_ref=not.is.null&select=external_ref'),
  ]);
  if (!lk.ok || !cat.ok) return { ...out, error: 'lookup_failed' };
  const hasHours = new Set((await cat.json()).map(c => String(c.external_ref)));
  const byEmail = new Map();   // newest link first
  for (const l of await lk.json()) {
    if (!l || !l.learner_email) continue;
    if (!byEmail.has(l.learner_email)) byEmail.set(l.learner_email, []);
    byEmail.get(l.learner_email).push(l);
  }
  const emails = [...byEmail.keys()].sort();
  if (!emails.length || !hasHours.size) return out;
  const turns = Math.ceil(emails.length / SYNC_LEARNERS_PER_RUN);
  const start = (Math.floor(now / 900000) % turns) * SYNC_LEARNERS_PER_RUN;

  for (const email of emails.slice(start, start + SYNC_LEARNERS_PER_RUN)) {
    out.learners++;
    const listed = await listEnrollmentsByEmail(env, email).catch(() => ({ error: 'unreachable' }));
    if (listed.error) continue;
    const done = listed.enrollments.filter(e => DONE.has(String(e.status || '').toLowerCase())
      && e.id != null && hasHours.has(String(e.course_id)) && e.date_completed && !isNaN(new Date(e.date_completed)));
    if (!done.length) continue;
    const refs = encodeURIComponent('(' + done.map(e => `"learnupon:${e.id}"`).join(',') + ')');
    const prior = await REST(env, `staff_trainings?source_ref=in.${refs}&select=source_ref`);
    if (!prior.ok) continue;
    const filed = new Set((await prior.json()).map(r => r.source_ref));
    for (const e of done) {
      if (filed.has(`learnupon:${e.id}`) || out.filed >= SYNC_FILES_PER_RUN) continue;
      // The same rule as the webhook: the link in place when the course was
      // finished; if every link is newer, the first one.
      const links = byEmail.get(email);
      const link = links.find(l => new Date(l.created_at) <= new Date(e.date_completed)) || links[links.length - 1];
      const r = await fileCompletion(env, {
        staffId: link.staff_id, facilityId: link.facility_id, learnerEmail: email,
        courseId: e.course_id, enrollmentId: e.id, completedAt: e.date_completed, status: e.status,
      });
      if (r.status === 'recorded') out.filed++;
    }
  }
  return out;
}

async function handleStaffSyncCompletions(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_API_USERNAME || !env.LEARNUPON_API_PASSWORD || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const facilityId = body && body.facility_id;
  // Not the per-person link's gate: the sync only reads a home's
  // enrollments from the portal and files the finished ones — it creates
  // no learner on the partner's portal, which is what the partner gate
  // guards. So the owner (or an administrator) of this home may run it
  // for their own home even while the gate is closed; anyone else still
  // needs the gate open or partner-admin. Fail closed: no home, no sync.
  const open = String(env.STAFF_LINKS_OPEN || '').toLowerCase() === 'true';
  const ownHome = facilityId ? await adminFacility(facilityId, user.id, env) : false;
  if (!open && !(await isPartnerAdmin(user.id, env)) && !ownHome) return json({ error: 'not_allowed' }, 403, cors);
  if (!facilityId || !ownHome) return json({ error: 'facility_not_found' }, 404, cors);

  // Active is the staff page's definition (active === true).
  const sres = await REST(env, `staff?facility_id=eq.${encodeURIComponent(facilityId)}&active=eq.true&select=id,full_name,email&order=full_name`);
  if (!sres.ok) return json({ error: 'staff_lookup_failed' }, 500, cors);
  const people = await sres.json();

  const results = [];
  for (const person of people) {
    if (!person || !person.id) continue;
    const name = person.full_name || 'Staff member';
    const email = (person.email || '').trim().toLowerCase();
    const base = { staff_id: person.id, name, synced: 0, already_filed: 0, completed: [], in_progress: [], not_filed: [], learner_email: email || null, matched_via: null };
    if (!email) {
      results.push({ ...base, status: 'no_email', note: 'No email on file — add one to sync their completions.' });
      continue;
    }
    // One person at a time, so a slow portal answer for one never takes
    // the others down.
    let found = [];
    try {
      const primary = await listEnrollmentsByEmail(env, email);
      if (primary.error) throw new Error(primary.error);
      found = primary.enrollments;
      let via = found.length ? 'email' : null;
      // Enrolled before emails existed? The learner may also live under
      // the made-up address; read both lists and merge by enrollment id.
      const synthetic = staffLearnerEmail(person.id);
      if (synthetic !== email) {
        const alt = await listEnrollmentsByEmail(env, synthetic);
        if (alt.error) throw new Error(alt.error);
        const seen = new Set(found.map(e => e.id));
        for (const e of alt.enrollments) if (e.id != null && !seen.has(e.id)) { seen.add(e.id); found.push(e); }
        if (alt.enrollments.length) via = via ? 'both' : 'synthetic';
      }
      base.matched_via = via;
    } catch (err) {
      results.push({ ...base, status: 'failed', note: 'Could not read their courses from the course platform. Try again.' });
      continue;
    }
    for (const e of found) {
      const title = e.course_name || 'A course';
      if (!DONE.has(String(e.status || '').toLowerCase())) {
        base.in_progress.push({ course_title: title, status: e.status || 'in_progress' });
        continue;
      }
      if (e.id == null || e.course_id == null) {
        base.not_filed.push({ course_title: title, reason: 'The course platform did not return an enrollment or course number — not filed.' });
        continue;
      }
      if (!e.date_completed || isNaN(new Date(e.date_completed))) {
        base.not_filed.push({ course_title: title, reason: 'Finished but no completion date came back — not filed.' });
        continue;
      }
      // Already on the record? Never file the same completion twice.
      const prior = await REST(env, `staff_trainings?source_ref=eq.${encodeURIComponent('learnupon:' + e.id)}&select=id&limit=1`);
      const already = prior.ok && (await prior.json()).length > 0;
      if (already) {
        base.already_filed++;
        base.completed.push({ course_title: title, completed_at: e.date_completed, completed_date: pacificDate(e.date_completed), filed: 'already' });
        continue;
      }
      const filed = await fileCompletion(env, {
        staffId: person.id, facilityId, learnerEmail: email,
        courseId: e.course_id, enrollmentId: e.id, completedAt: e.date_completed, status: e.status,
      });
      if (filed.status === 'recorded') {
        base.synced++;
        base.completed.push({ course_title: title, completed_at: e.date_completed, completed_date: pacificDate(e.date_completed), filed: 'new' });
        // So the next completion by this learner files through the
        // webhook too: the portal enrollment never made a link row.
        await ensureLearnerLink(env, email, person.id, facilityId, user.id);
      } else if (filed.status === 'no_course_hours') {
        base.not_filed.push({ course_title: title, reason: 'Not in the course catalog — not filed.' });
      } else if (filed.error) {
        base.not_filed.push({ course_title: title, reason: 'Could not save it. Try again.' });
      } else {
        base.not_filed.push({ course_title: title, reason: filed.note || 'Not filed.' });
      }
    }
    results.push({ ...base, status: 'synced', note: null });
  }
  const counts = { synced: 0, no_email: 0, failed: 0 };
  for (const r of results) if (r.status in counts) counts[r.status]++;
  return json({ results, counts }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- Finished courses that did not reach the record ----------------------
// POST /api/learnupon/unrecorded {facility_id} — the owner or an
// administrator of the home. Answers with COUNTS and course titles only,
// never a staff name: how many finished courses in the last 90 days could
// not be put on a training record, and why in plain words. Before this the
// reason lived only in learnupon_events (service role), so a finished course
// with no catalog row, or one that matched no staff record, vanished
// without anyone being told. A completion that was filed later (by the
// Sync completions button) leaves the list. It never writes anything.
const UNRECORDED_REASON = {
  no_course_hours: 'This course is not set up in Title22 yet, so no hours were added.',
  no_staff_link: 'It could not be matched to a staff record in this home.',
};
async function handleUnrecorded(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: 'not_configured' }, 503, cors);
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const facilityId = body && body.facility_id;
  if (!facilityId || !(await adminFacility(facilityId, user.id, env))) return json({ error: 'not_allowed' }, 403, cors);
  const fid = encodeURIComponent(facilityId);

  // The learner addresses that belong to this home: its staff records' own
  // emails, and the learners that were linked to its staff.
  const [st, lk] = await Promise.all([
    REST(env, `staff?facility_id=eq.${fid}&select=email`),
    REST(env, `learnupon_learner_links?facility_id=eq.${fid}&select=learner_email`),
  ]);
  if (!st.ok || !lk.ok) return json({ error: 'lookup_failed' }, 502, cors);
  const emails = new Set();
  for (const r of await st.json()) if (r && r.email) emails.add(String(r.email).trim().toLowerCase());
  for (const r of await lk.json()) if (r && r.learner_email) emails.add(String(r.learner_email).trim().toLowerCase());
  const list = [...emails].filter(e => e && !/["(),]/.test(e));
  const none = { count: 0, courses: [] };
  if (!list.length) return json(none, 200, { ...cors, 'Cache-Control': 'no-store' });

  const since = new Date(Date.now() - 90 * 86400000).toISOString();
  const inList = encodeURIComponent('(' + list.map(e => `"${e}"`).join(',') + ')');
  const ev = await REST(env, `learnupon_events?learner_email=in.${inList}`
    + '&training_status=in.(no_course_hours,no_staff_link)&webhook_type=ilike.*completion*'
    + `&received_at=gte.${encodeURIComponent(since)}&select=enrollment_id,course_name,training_status&limit=500`);
  if (!ev.ok) return json({ error: 'lookup_failed' }, 502, cors);
  const rows = (await ev.json()).filter(r => r && r.enrollment_id != null);
  if (!rows.length) return json(none, 200, { ...cors, 'Cache-Control': 'no-store' });

  // Leave out any that were filed since (the sync files them).
  const refs = [...new Set(rows.map(r => 'learnupon:' + r.enrollment_id))];
  const done = await REST(env, `staff_trainings?facility_id=eq.${fid}`
    + `&source_ref=in.${encodeURIComponent('(' + refs.join(',') + ')')}&select=source_ref`);
  if (!done.ok) return json({ error: 'lookup_failed' }, 502, cors);
  const filed = new Set((await done.json()).map(r => r.source_ref));
  const open = rows.filter(r => !filed.has('learnupon:' + r.enrollment_id));
  const enrollments = new Set(open.map(r => r.enrollment_id));
  const seen = new Set(); const courses = [];
  for (const r of open) {
    const title = String(r.course_name || 'A course').slice(0, 120);
    const key = title + '|' + r.training_status;
    if (seen.has(key)) continue;
    seen.add(key);
    courses.push({ course_title: title, reason: UNRECORDED_REASON[r.training_status] || 'It was not filed.' });
    if (courses.length >= 10) break;
  }
  return json({ count: enrollments.size, courses }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- Pull completions from the portal ------------------------------------
// POST /api/learnupon/sync-completions — one tap on the Training tab
// ("Sync completions"). Reads every active staff member's enrollments
// from the portal and files the finished ones onto their training
// record, the same way the webhook files them. The webhook can only
// file a completion when a learner-link row already exists for that
// learner; a portal-side enrollment (an owner enrolling by hand) creates
// no link row, so the completion files nowhere until this sync.
// The gate is not the per-person link's: the owner (or an administrator)
// of the home may run it for their own home even while STAFF_LINKS_OPEN
// is closed, because the sync creates no learner on the portal. Anyone
// else still needs the gate open or partner-admin.

// ---- Training entitlement: may this home's paid courses open? ------------
// The creation doors (staff links, enroll-all, the SSO door) have always
// refused accounts without training. The consumption side — My courses —
// never checked, so enrollments outlived the entitlement that created
// them: a trial ended or a package was refunded, and the paid courses
// already on the portal for that staff email still listed and launched
// (audit-step0/FREE-FLOW-CHECK.md §2). This resolver is the consumption
// gate, read live on every My courses / My launch call — nothing is
// cached, so the moment entitlement returns (resubscribe, refund
// reversal, a new trial) the same enrollments open again, untouched.
//
// WHOSE entitlement: the account that owns the home (facilities.user_id).
// A staff member signs in as themselves, but the subscription was never
// theirs — the app says the same thing in resolveMemberEntitlement's
// note: someone invited onto a team is covered by that facility's plan.
//
// THE RESOLUTION mirrors the app's, piece for piece (index.html
// readSubscription + readEntitlement + readTrainingIncluded, and the
// Training tab's flag-keyed state), because the flag alone does not
// carry the whole truth:
//   - profiles.title22_training_included === true -> entitled. The
//     stripe-webhook stamps it on a package purchase (package prices
//     carry training in the price) and on a training add-on purchase —
//     the add-on is how a free account buys training (Tina's carve-out:
//     plan 'free', flag true).
//   - plan 'edu' -> entitled (the permanent classroom tier).
//   - plan 'trial', unexpired -> entitled (the 90-day trainer trials
//     practice in Title22; the flag is never stamped for a trial).
//   - a paid plan (lite/multi/legacy tiers) -> entitled UNLESS the flag
//     was explicitly written false. Legacy paid accounts predate the
//     flag (it was never stamped for them — null, not false) and their
//     doors have always opened on the plan alone. An explicit false is
//     written by exactly three paths in the webhook, all of them
//     "training is off": a package refund, an add-on refund, and the
//     $9 records-only continuation of a refunded subscription — and in
//     all three the tracking plan deliberately stays on the profile, so
//     the plan alone would read these accounts as entitled forever.
//   - a cancellation never un-stamps the flag (the webhook's documented
//     stance), so a cancelled-but-in-period account stays entitled
//     until its plan derivation lapses, exactly as the app reads it.
// Read failure anywhere -> NOT entitled for paid courses (the app's
// readTrainingIncluded fails false the same way). Samples and completed
// courses are never behind this gate, so a failed read cannot hide a
// certificate or the free promise — only pause an unfinished paid
// course until the next read succeeds.
const T22_PAID_PLANS = ['lite', 'multi', 'starter', 'pro', 'specialist', 'agency'];
const T22_PLAN_ALIASES = { 'multi-home': 'multi', 'multi_home': 'multi', 'multihome': 'multi', 'multi home': 'multi', 'multi-facility': 'specialist' };
function normalisePlanKey(plan) {
  if (!plan) return plan;
  const k = String(plan).trim().toLowerCase();
  return T22_PLAN_ALIASES[k] || k;
}

// The app's readSubscription, mirrored: active rows only, a dated row
// whose period end is still ahead wins; an undated row naming a real
// paid plan is reported separately (dated:false), never simply believed.
async function readAccountSubscription(env, ownerId) {
  const r = await REST(env, `subscriptions?user_id=eq.${encodeURIComponent(ownerId)}&status=eq.active&select=plan,current_period_end&order=current_period_end.desc.nullslast&limit=10`);
  if (!r.ok) return null;
  const data = await r.json().catch(() => null);
  if (!Array.isArray(data) || !data.length) return null;
  const live = data.filter(row => {
    if (!row.current_period_end) return false;
    const ends = new Date(row.current_period_end).getTime();
    return Number.isFinite(ends) && Date.now() < ends;
  });
  if (live.length && live[0].plan) return { plan: normalisePlanKey(live[0].plan), dated: true };
  const undated = data.filter(row => !row.current_period_end && T22_PAID_PLANS.includes(normalisePlanKey(row.plan)));
  if (undated.length) return { plan: normalisePlanKey(undated[0].plan), dated: false };
  return null;
}

// The app's readEntitlement plan derivation, mirrored branch for branch
// (dated subscription first; then edu / free / paid-with-expiry off the
// profile; an undated paid subscription speaks only in place of a
// trial; a trial with no end stamp or a past end derives to 'free').
export function deriveAccountPlan(profile, sub) {
  if (sub && sub.dated) return sub.plan;
  const paidUndated = (sub && !sub.dated) ? sub.plan : null;
  if (!profile) return paidUndated;
  const plan = normalisePlanKey(profile.title22_plan) || 'trial';
  if (plan === 'edu') return 'edu';
  if (plan === 'free') return 'free';
  if (T22_PAID_PLANS.includes(plan)) {
    const exp = profile.title22_plan_expires_at ? new Date(profile.title22_plan_expires_at).getTime() : null;
    if (exp !== null && (!Number.isFinite(exp) || Date.now() >= exp)) return 'free';
    return plan;
  }
  if (paidUndated) return paidUndated;
  const ends = profile.title22_trial_ends_at ? new Date(profile.title22_trial_ends_at).getTime() : NaN;
  if (!Number.isFinite(ends)) return 'free';
  if (Date.now() >= ends) return 'free';
  return 'trial';
}

export async function accountTrainingEntitled(env, facilityId) {
  try {
    const f = await REST(env, `facilities?id=eq.${encodeURIComponent(String(facilityId))}&select=user_id`);
    if (!f.ok) return false;
    const frow = (await f.json())[0];
    if (!frow || !frow.user_id) return false;
    const ownerId = frow.user_id;
    const [sub, profRes] = await Promise.all([
      readAccountSubscription(env, ownerId),
      REST(env, `profiles?id=eq.${encodeURIComponent(ownerId)}&select=title22_plan,title22_trial_ends_at,title22_plan_expires_at,title22_training_included&limit=1`),
    ]);
    const profile = profRes.ok ? ((await profRes.json())[0] || null) : null;
    const flag = profile ? profile.title22_training_included : undefined;
    if (flag === true) return true;
    const plan = deriveAccountPlan(profile, sub);
    if (plan === 'edu' || plan === 'trial') return true;
    if (plan && T22_PAID_PLANS.includes(plan)) return flag !== false;
    return false;
  } catch { return false; }
}

// ---- My courses: the signed-in person's own training -----------------------
// POST /api/learnupon/my-courses and /api/learnupon/my-launch — the
// one-sign-in flow (training-flow/SPEC.md, 2026-12-01): a staff member
// signs in to Title22, opens Training, sees THEIR courses with their
// status, and taps one to be carried straight into it on the portal.
// No link, no second account, no portal password.
//
// Identity is the whole design. The learner is the staff member's email
// on file — found first, and (on launch) created only when truly absent,
// with that same real email. The made-up address the older paths fall
// back to (staffLearnerEmail) is NEVER used here: a learner minted under
// it is a second person the portal-side record can never be matched to,
// which is exactly how one person became two learners. A staff record
// with no email on file gets a plain answer, not a made-up learner.
//
// Neither route sits behind STAFF_LINKS_OPEN: that gate guards making
// links and learners FOR other people. These routes only ever read or
// launch the caller's OWN enrollments, matched to the caller's own staff
// record — there is nothing here for the gate to protect.
//
// They DO sit behind the account's training entitlement (above) — for
// paid courses only. The four designated SAMPLE courses (Exhibit B of
// the training agreement; no certificate) are the free promise and are
// never gated, and a course already completed is a record, not a
// subscription perk: it stays listed and openable in both states, so an
// earned certificate can never be hidden by a lapsed plan. An unpaid,
// unfinished paid course stays VISIBLE while entitlement is off —
// listed as paused, never deleted, never hidden — and opens again the
// moment the entitlement returns.

// The portal's enrollment statuses, in the three words the app shows.
export function enrollmentState(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'completed' || s === 'passed') return { state: 'done', label: 'Done' };
  if (s === 'not_started') return { state: 'not_started', label: 'Not started' };
  return { state: 'in_progress', label: 'In progress' };
}

// Whose staff record is the signed-in user's? Two proofs, either enough:
// the staff login an administrator made for them (staff_logins names the
// auth user), or the staff record that carries their account email — the
// owner reading their own record, or a member invited by email. Scoped
// to the open home when the app names one; the caller must belong to
// that home (owner, team member, or staff login there) before any
// record in it is read as theirs.
export async function resolveOwnStaff(user, env, facilityId) {
  const fac = facilityId ? String(facilityId) : null;
  if (fac && !/^[A-Za-z0-9-]{1,64}$/.test(fac)) return { error: 'facility_not_found' };
  const logins = await REST(env, `staff_logins?auth_user_id=eq.${encodeURIComponent(user.id)}&select=id`);
  if (!logins.ok) return { error: 'staff_lookup_failed' };
  // One login covers one staff record per home; read every home it covers.
  let allHomes = [];
  for (const l of await logins.json()) {
    const h = await loginHomes(env, l.id);
    if (!h) return { error: 'staff_lookup_failed' };
    allHomes = allHomes.concat(h);
  }
  const loginRows = allHomes.filter(r => !fac || String(r.facility_id) === fac);
  if (fac && !loginRows.length && !(await isFacilityMember(fac, user.id, env))) return { error: 'facility_not_found' };
  const byId = async (staffId) => {
    const r = await REST(env, `staff?id=eq.${encodeURIComponent(staffId)}&select=id,facility_id,full_name,email,active`);
    if (!r.ok) return null;
    return (await r.json())[0] || null;
  };
  for (const row of loginRows) {
    const person = await byId(row.staff_id);
    if (person) return { staff: person };
  }
  const email = String(user.email || '').trim().toLowerCase();
  if (!email) return { state: 'no_staff_record' };
  const found = await REST(env, `staff?email=ilike.${encodeURIComponent(email)}&select=id,facility_id`);
  if (!found.ok) return { error: 'staff_lookup_failed' };
  const matches = await found.json();
  const scoped = fac ? matches.filter(m => String(m.facility_id) === fac) : matches;
  if (scoped.length !== 1) return { state: 'no_staff_record' };
  const person = await byId(scoped[0].id);
  // ilike treats _ and % as wildcards; the record only counts when the
  // address on it is exactly the caller's, folded the same way.
  if (!person || String(person.email || '').trim().toLowerCase() !== email) return { state: 'no_staff_record' };
  return { staff: person };
}

// Find the learner by email; make them — with that same email — only
// when the portal has never heard of them. The find-or-create half of
// joinStaffGroup, without the enrollments: a launch must never sign a
// person up for courses nobody assigned them.
export async function ensureLearnerByEmail(env, email, name) {
  const found = await portalApi(env, 'users/search?email=' + encodeURIComponent(email));
  const foundText = await found.text().catch(() => '');
  if (found.ok) {
    let u = null;
    try { u = firstUser(JSON.parse(foundText)); } catch { u = null; }
    if (u && u.id) return { user: u, created: false };
  } else if (found.status !== 404) {
    return { error: `user search ${found.status}` };
  }
  const r = await portalApi(env, 'users', {
    method: 'POST',
    body: JSON.stringify({ User: {
      email, first_name: (name && name.first) || 'Staff', last_name: (name && name.last) || 'Member',
      // Never used: this learner only ever arrives by signed sign-on.
      password: randomBytes(18).toString('base64url') + 'Aa1!',
    } }),
  });
  const text = await r.text().catch(() => '');
  let d = null; try { d = JSON.parse(text); } catch { d = null; }
  const u = d && (d.id ? d : d.user || firstUser(d));
  if (!r.ok || !u || !u.id) return { error: `user create ${r.status}` };
  return { user: u, created: true };
}

const ownLearnerEmail = (staff) => staffSignOnEmail(staff.email, staff.id);

// Enrolls an active staff member of a paid home in whatever their bundle still
// lacks. True when something was asked for. A failure only logs: the list of
// what they already hold still shows.
async function addMissingPaidCourses(env, staff, email, userId, enrollments) {
  if (staff.active !== true || !staffGroupReady(env)) return false;
  const paid = await paidCourseIds(env, staff.facility_id, staff.id);
  if (!paid) return false;
  const held = new Set(enrollments.map(e => e.course_id));
  const wanted = paid.filter(id => !held.has(id));
  if (!wanted.length) return false;
  const name = splitName(staff.full_name || '');
  const inv = { learner_email: email, first_name: name.first || null, last_name: name.last || null };
  // Linked first, so a course finished today files to this person.
  await ensureLearnerLink(env, email, staff.id, staff.facility_id, userId);
  const g = await joinStaffGroup(env, inv, wanted);
  if (g.status === 'failed') console.warn('title22-learnupon: sign-in enroll failed:', g.note);
  await logStaffJoin(env, inv, g, 'title22_signin_enroll');
  return true;
}

// Hours already on this person's training record from portal courses.
async function recordedHours(env, staffId) {
  const out = new Map();
  try {
    const r = await REST(env, `staff_trainings?staff_id=eq.${encodeURIComponent(staffId)}&source_ref=like.learnupon:*&select=source_ref,hours`);
    if (r.ok) for (const t of await r.json()) out.set(t.source_ref, (out.get(t.source_ref) || 0) + Number(t.hours || 0));
  } catch { /* the list still shows without hours */ }
  return out;
}

async function handleMyCourses(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_API_USERNAME || !env.LEARNUPON_API_PASSWORD || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const own = await resolveOwnStaff(user, env, body && body.facility_id);
  if (own.error === 'facility_not_found') return json({ error: 'facility_not_found' }, 404, cors);
  if (own.error) return json({ error: 'staff_lookup_failed' }, 500, cors);
  if (!own.staff) return json({ state: 'no_staff_record', courses: [] }, 200, { ...cors, 'Cache-Control': 'no-store' });
  const base = { staff_id: own.staff.id, facility_id: own.staff.facility_id, name: own.staff.full_name || 'Staff member' };
  // Same address the training link uses: the record's email, else the
  // made-up one, so a staff login with no email still has courses.
  const email = ownLearnerEmail(own.staff);
  let listed = await listEnrollmentsByEmail(env, email);
  if (listed.error) return json({ error: 'courses_unavailable' }, 502, cors);
  // A paid home's staff get any missing bundle course just by opening this.
  if (await addMissingPaidCourses(env, own.staff, email, user.id, listed.enrollments)) {
    const again = await listEnrollmentsByEmail(env, email);
    if (!again.error) listed = again;
  }
  const hours = await recordedHours(env, own.staff.id);
  const order = { in_progress: 0, not_started: 1, done: 2 };
  const sampleIds = staffCourseIds(env);
  const entitled = await accountTrainingEntitled(env, own.staff.facility_id);
  const courses = listed.enrollments.map(e => {
    const st = enrollmentState(e.status);
    const sample = sampleIds.includes(e.course_id);
    // Paused = a paid course, unfinished, on an account whose training
    // is off. Samples never pause; a finished course never pauses.
    const locked = !sample && st.state !== 'done' && !entitled;
    return {
      enrollment_id: e.id, course_id: e.course_id, course_name: e.course_name || 'A course',
      status: e.status, state: st.state, label: st.label, date_completed: e.date_completed,
      sample, locked, hours: hours.get('learnupon:' + e.id) || 0,
    };
  }).sort((a, b) => (order[a.state] - order[b.state]) || String(a.course_name).localeCompare(String(b.course_name)));
  return json({ ...base, state: 'ok', plan: await staffPlan(env, own.staff.id), learner_email: email, training_on: entitled, samples_open: sampleIds.length > 0, courses }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

async function handleMyLaunch(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_SQSSO_SECRET || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY
    || !env.LEARNUPON_API_USERNAME || !env.LEARNUPON_API_PASSWORD) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const enrollmentId = num(body && body.enrollment_id);
  const courseId = num(body && body.course_id);
  if (enrollmentId == null && courseId == null) return json({ error: 'invalid_request' }, 400, cors);
  const own = await resolveOwnStaff(user, env, body && body.facility_id);
  if (own.error === 'facility_not_found') return json({ error: 'facility_not_found' }, 404, cors);
  if (own.error) return json({ error: 'staff_lookup_failed' }, 500, cors);
  if (!own.staff) return json({ error: 'no_staff_record' }, 404, cors);
  const email = ownLearnerEmail(own.staff);
  // The enrollment must be this learner's own: the launch signs the
  // caller in as themselves and nowhere else, and this check is what
  // proves the course they tapped is one of theirs.
  const listed = await listEnrollmentsByEmail(env, email);
  if (listed.error) return json({ error: 'courses_unavailable' }, 502, cors);
  const enrollment = listed.enrollments.find(e => (enrollmentId != null ? e.id === enrollmentId : e.course_id === courseId));
  if (!enrollment) return json({ error: 'course_not_found' }, 404, cors);
  // The consumption gate, enforced here — the server side is the real
  // one; the app only renders what my-courses already told it. A sample
  // course, and any course already completed, launch in both states.
  // Anything else needs the home's training entitlement, read live.
  const launchState = enrollmentState(enrollment.status);
  if (!staffCourseIds(env).includes(enrollment.course_id) && launchState.state !== 'done'
    && !(await accountTrainingEntitled(env, own.staff.facility_id))) {
    return json({ error: 'training_not_on' }, 403, cors);
  }
  // Find-or-create by that same email, so the sign-on lands on the one
  // learner who holds the enrollment — never a second person. A failure
  // here does not block the launch: the enrollment list above already
  // proved the learner exists under this email.
  const ensured = await ensureLearnerByEmail(env, email, splitName(own.staff.full_name || '')).catch(() => ({ error: 'unreachable' }));
  if (ensured.error) console.warn('title22-learnupon: my-launch learner check failed:', ensured.error);
  // Linked before they leave, so what they finish files to this person.
  await ensureLearnerLink(env, email, own.staff.id, own.staff.facility_id, user.id);
  const ts = Math.floor(Date.now() / 1000);
  // redirect_uri is the portal's documented way to open one course for
  // the signed-in learner: /enrollments/<id> launches that enrollment.
  const url = sqssoUrl(env.LEARNUPON_PORTAL_URL, email, ts, env.LEARNUPON_SQSSO_SECRET)
    + '&redirect_uri=' + encodeURIComponent('/enrollments/' + enrollment.id);
  return json({ url, email }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

// ---- My samples: the free courses, self-served -----------------------------
// POST /api/learnupon/my-samples — the homepage and the signup page
// promise the four designated sample courses by name ("open a free
// account, take the course there"), but until now the only doors that
// create those enrollments were the partner-gated ones (STAFF_LINKS_OPEN
// / partner-admin), which exist to stop anyone making learners FOR other
// people. A plain free account could not reach the promise. This route
// is the self-serve door: the caller enrolls THEMSELVES — their own
// staff record, resolved exactly as My courses resolves it — and the
// enroll machinery it calls (joinStaffGroup) only ever enrolls in
// LEARNUPON_STAFF_COURSE_IDS, the agreement's designated samples. It
// cannot widen to a paid course: there is no course input, and the list
// is the Worker's own configuration. The learner link is made the same
// way the gated doors make it, so a sample completion files onto the
// staff record like any other — samples carry no certificate, and the
// app labels them so.
async function handleMySamples(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.LEARNUPON_API_USERNAME || !env.LEARNUPON_API_PASSWORD || !env.LEARNUPON_PORTAL_URL || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
    return json({ error: 'not_configured' }, 503, cors);
  }
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const own = await resolveOwnStaff(user, env, body && body.facility_id);
  if (own.error === 'facility_not_found') return json({ error: 'facility_not_found' }, 404, cors);
  if (own.error) return json({ error: 'staff_lookup_failed' }, 500, cors);
  if (!own.staff) return json({ state: 'no_staff_record' }, 200, { ...cors, 'Cache-Control': 'no-store' });
  const base = { staff_id: own.staff.id, facility_id: own.staff.facility_id };
  const email = ownLearnerEmail(own.staff);
  if (!staffCourseIds(env).length) return json({ ...base, state: 'not_configured' }, 200, { ...cors, 'Cache-Control': 'no-store' });
  const name = splitName(own.staff.full_name || '');
  const made = await makeStaffInvite(own.staff.id, own.staff.facility_id, user.id, name, email, env);
  if (made.error) return json({ error: 'samples_failed' }, 502, cors);
  const g = await joinStaffGroup(env, made.inv);
  if (g.status === 'off') return json({ ...base, state: 'not_configured' }, 200, { ...cors, 'Cache-Control': 'no-store' });
  if (g.status === 'failed') {
    console.warn('title22-learnupon: my-samples join failed:', g.note);
    return json({ error: 'samples_failed' }, 502, cors);
  }
  await logStaffJoin(env, made.inv, g, 'title22_my_samples');
  return json({ ...base, state: 'ok', learner: g.status === 'joined' ? 'enrolled' : 'already_set_up' }, 200, { ...cors, 'Cache-Control': 'no-store' });
}

async function insertRows(env, rows) {
  // Dedupe on (enrollment_id, completed_at, webhook_type): LearnUpon retries a
  // delivery it thinks failed, and a retry must not log a second completion.
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/learnupon_events?on_conflict=enrollment_id,completed_at,webhook_type`,
    {
      method: 'POST',
      headers: {
        'apikey': env.SUPABASE_SERVICE_KEY,
        'Authorization': 'Bearer ' + env.SUPABASE_SERVICE_KEY,
        'Content-Type': 'application/json',
        'Prefer': 'resolution=ignore-duplicates,return=minimal',
      },
      body: JSON.stringify(rows),
    }
  );
  if (!res.ok) {
    console.error('learnupon_events insert failed', res.status, await res.text().catch(() => ''));
  }
  return res.ok;
}

// ---- Automatic training (auto-training.js) ----------------------------------
// POST /api/learnupon/auto-train
//   Called two ways:
//   1. By stripe-webhook, with X-Title22-Service-Secret (the same EMAIL_SERVICE_SECRET
//      the email Worker uses), when a training package or add-on activates:
//        { user_id, source, subscription_id }          register the account and run it now
//        { user_id, mode: 'end', reason }              cancelled or refunded: stop new enrollments
//   2. By the app owner's Retry button (a signed-in partner admin):
//        { owner_id }                                  run that account again, retrying failures
// A cron (every 15 minutes, see wrangler.toml) runs every active account, which is
// what picks up staff added later and retries anything that failed.
function secretMatches(given, expected) {
  const a = Buffer.from(String(given || '')), b = Buffer.from(String(expected || ''));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

// title22-email /notify-training. Resolves { ok } so the flow can tell a sent
// (or already-sent) email from a failed one; a failed one is retried next run.
async function postTraining(env, payload) {
  if (!env.EMAIL_SERVICE_SECRET || ((!env.EMAIL_WORKER || typeof env.EMAIL_WORKER.fetch !== 'function') && !env.EMAIL_WORKER_URL)) {
    return { ok: false, status: 0, error: 'email worker not configured' };
  }
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Title22-Service-Secret': env.EMAIL_SERVICE_SECRET },
    body: JSON.stringify(payload),
  };
  const res = (env.EMAIL_WORKER && typeof env.EMAIL_WORKER.fetch === 'function')
    ? await env.EMAIL_WORKER.fetch('https://title22-email/notify-training', init)
    : await fetch(String(env.EMAIL_WORKER_URL).replace(/\/$/, '') + '/notify-training', init);
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, skipped: data.skipped || null };
}

export const autoDeps = {
  rest: REST, makeInvite: makeStaffInvite, enroll: joinStaffGroup, email: postTraining,
  sampleIds: staffCourseIds, splitName,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function handleAutoTrain(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: 'not_configured' }, 503, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  const noStore = { ...cors, 'Cache-Control': 'no-store' };

  try {
    if (secretMatches(request.headers.get('X-Title22-Service-Secret'), env.EMAIL_SERVICE_SECRET)) {
      const uid = body && body.user_id;
      if (!UUID.test(String(uid || ''))) return json({ error: 'bad_user_id' }, 400, cors);
      if (body.mode === 'end') {
        const ended = await endAccount(env, autoDeps, uid, String(body.reason || 'ended').slice(0, 60));
        return json({ ok: true, ended }, 200, noStore);
      }
      // Registered even when enrollment is not set up yet, so the cron picks the
      // account up the moment it is.
      await startAccount(env, autoDeps, uid, { source: String(body.source || 'package').slice(0, 30), subscriptionId: body.subscription_id ? String(body.subscription_id).slice(0, 80) : null });
      if (!staffGroupReady(env)) return json({ ok: true, registered: true, run: null, note: 'enrollment not configured' }, 200, noStore);
      return json({ ok: true, run: await runOwner(env, autoDeps, uid) }, 200, noStore);
    }

    const user = await signedInUser(request, env);
    if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
    if (!(await isPartnerAdmin(user.id, env))) return json({ error: 'not_allowed' }, 403, cors);
    const owner = body && body.owner_id;
    if (!UUID.test(String(owner || ''))) return json({ error: 'bad_owner_id' }, 400, cors);
    if (!staffGroupReady(env)) return json({ error: 'not_configured' }, 503, cors);
    return json({ ok: true, run: await runOwner(env, autoDeps, owner, { force: true }) }, 200, noStore);
  } catch (e) {
    console.error('title22-learnupon: auto-train failed:', (e && e.message) || e);
    return json({ error: 'auto_train_failed' }, 500, cors);
  }
}

// POST /api/learnupon/enroll-home  { facility_id, resend? }
// The Title22 owner (a signed-in partner admin) enrolls a paid home for Staff
// Training. Records the home and emails its owner and administrators. It
// enrolls no staff and makes no link: see enroll-home.js.
async function handleEnrollHome(request, env) {
  const cors = ssoCors(request);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) return json({ error: 'not_configured' }, 503, cors);
  const user = await signedInUser(request, env);
  if (!user || !user.id) return json({ error: 'not_signed_in' }, 401, cors);
  if (!(await isPartnerAdmin(user.id, env))) return json({ error: 'not_allowed' }, 403, cors);
  let body = {};
  try { body = await request.json(); } catch { body = {}; }
  try {
    const out = await enrollHome(env, autoDeps, { facilityId: body && body.facility_id, actorId: user.id, resend: !!(body && body.resend) });
    if (!out.ok) return json({ error: out.error }, out.error === 'could_not_record' ? 502 : 400, cors);
    return json(out, 200, { ...cors, 'Cache-Control': 'no-store' });
  } catch (e) {
    console.error('title22-learnupon: enroll-home failed:', (e && e.message) || e);
    return json({ error: 'enroll_home_failed' }, 500, cors);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({
        status: env.LEARNUPON_WEBHOOK_SECRET && env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY ? 'ok' : 'missing_config',
        config: {
          LEARNUPON_WEBHOOK_SECRET: !!env.LEARNUPON_WEBHOOK_SECRET,
          SUPABASE_URL: !!env.SUPABASE_URL,
          SUPABASE_SERVICE_KEY: !!env.SUPABASE_SERVICE_KEY,
        },
        accepts: ['v1', 'v2'],
        // Sign-on is separate: the webhook works without it.
        sso: {
          LEARNUPON_SQSSO_SECRET: !!env.LEARNUPON_SQSSO_SECRET,
          LEARNUPON_PORTAL_URL: !!env.LEARNUPON_PORTAL_URL,
        },
        // Staff are enrolled in their courses before signing on.
        staff_group: {
          LEARNUPON_API_USERNAME: !!env.LEARNUPON_API_USERNAME,
          LEARNUPON_API_PASSWORD: !!env.LEARNUPON_API_PASSWORD,
          LEARNUPON_STAFF_GROUP_ID: !!staffGroupId(env),
          LEARNUPON_STAFF_COURSE_IDS: staffCourseIds(env).length,
          ready: staffGroupReady(env),
          last_join: env.SUPABASE_URL && env.SUPABASE_SERVICE_KEY ? await lastStaffJoin(env) : null,
        },
      });
    }

    if (url.pathname === '/api/learnupon/sso') return handleSso(request, env);
    if (url.pathname === '/api/learnupon/staff-link') return handleStaffLink(request, env);
    if (url.pathname === '/api/learnupon/staff-enroll-all') return handleStaffEnrollAll(request, env);
    if (url.pathname === '/api/learnupon/staff-joined') return handleStaffJoined(request, env);
    if (url.pathname === '/api/learnupon/auto-train') return handleAutoTrain(request, env);
    if (url.pathname === '/api/staff/upsert-login') return handleStaffUpsertLogin(request, env);
    if (url.pathname === '/api/staff/remove-login') return handleStaffRemoveLogin(request, env);
    if (url.pathname === '/api/staff/change-code') return handleStaffChangeCode(request, env);
    if (url.pathname === '/api/learnupon/sync-completions') return handleStaffSyncCompletions(request, env);
    if (url.pathname === '/api/learnupon/unrecorded') return handleUnrecorded(request, env);
    if (url.pathname === '/api/learnupon/enroll-home') return handleEnrollHome(request, env);
    if (url.pathname === '/api/learnupon/my-courses') return handleMyCourses(request, env);
    if (url.pathname === '/api/learnupon/my-launch') return handleMyLaunch(request, env);
    if (url.pathname === '/api/learnupon/my-samples') return handleMySamples(request, env);
    if (url.pathname.startsWith('/t/')) {
      const token = url.pathname.slice(3);
      if (request.method === 'GET') return handleStaffWelcome(token, env);
      if (request.method === 'POST') return handleStaffGo(token, env);
      return json({ error: 'method_not_allowed' }, 405);
    }

    if (url.pathname !== '/api/learnupon/webhook') return json({ error: 'not_found' }, 404);
    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    if (!env.LEARNUPON_WEBHOOK_SECRET || !env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY) {
      console.error('title22-learnupon: a secret is missing; answering 503 so LearnUpon retries');
      return json({ error: 'not_configured' }, 503);
    }

    const raw = await request.text();
    const v = verify(raw, request.headers, env.LEARNUPON_WEBHOOK_SECRET);
    if (v.error) {
      console.warn('title22-learnupon: refused delivery:', v.error);
      return json({ error: v.error }, v.error === 'bad_json' ? 400 : 401);
    }

    const deliveryId = request.headers.get('x-webhook-id');
    const rows = v.events.filter(Boolean).map((e) => toRow(e, { version: v.version, type: v.type, deliveryId }));
    if (!rows.length) return json({ ok: true, stored: 0 });

    // Completions first, so the log row can say what happened. A failed
    // training write is 500 and LearnUpon retries; source_ref makes the retry
    // safe, and the log row is not written until the outcome is known.
    for (const row of rows) {
      if (!isCourseCompletion(row)) continue;
      const t = await recordTraining(env, row);
      if (t.error) return json({ error: t.error }, 500);
      row.training_status = t.status;
      row.training_note = t.note;
    }

    // 500 on a failed write, so LearnUpon retries rather than the completion
    // vanishing; the dedupe key makes the retry safe.
    if (!(await insertRows(env, rows))) return json({ error: 'store_failed' }, 500);
    return json({ ok: true, stored: rows.length, training: rows.filter(isCourseCompletion).map(r => r.training_status) });
  },

  // Every 15 minutes: every account the automatic training flow looks after.
  // Enrolls staff added since the last run and retries failed enrollments and
  // unsent emails. Does nothing until enrollment is configured.
  async scheduled(event, env, ctx) {
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_KEY || !staffGroupReady(env)) return;
    ctx.waitUntil(runAllActive(env, autoDeps, 10)
      .then(r => console.log('title22-learnupon: auto training ran for', r.length, 'account(s)'))
      .catch(e => console.error('title22-learnupon: auto training failed:', (e && e.message) || e))
      .then(() => syncCompletionsRun(env))
      .then(r => console.log('title22-learnupon: completion sync read', r.learners, 'learner(s), filed', r.filed, r.error || ''))
      .catch(e => console.error('title22-learnupon: completion sync failed:', (e && e.message) || e)));
  },
};
