// node workers/title22-learnupon/test.mjs
// Runs the real Worker against a stubbed Supabase: no network, no secret.
// Payloads are LearnUpon's documented examples, with invented learners.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import worker, { signV1, signV2, toRow, sqssoUrl, courseToEntries, pacificDate, staffLearnerEmail, splitName, joinStaffGroup, staffGroupReady, fileCompletion, listEnrollmentsByEmail, deriveAccountPlan } from './index.js';
const T22T = createRequire(import.meta.url)('../../training-rules.js');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const SECRET = 'test-secret';
const env = { LEARNUPON_WEBHOOK_SECRET: SECRET, SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'service' };

let inserts, insertStatus = 201;
const joins = [];
const STAFF = '11111111-2222-3333-4444-555555555555';
const STAFF2 = '22222222-3333-4444-5555-666666666666';
const STAFF_GONE = '33333333-4444-5555-6666-777777777777';
const OTHER_STAFF = '99999999-2222-3333-4444-555555555555';
const STAFF_EMAIL = '22222222-2222-3333-4444-555555555555';
const db = {
  staff: { [STAFF]: 'fac-1', [STAFF2]: 'fac-1', [STAFF_GONE]: 'fac-1', [OTHER_STAFF]: 'fac-2', [STAFF_EMAIL]: 'fac-1' },
  names: { [STAFF]: 'Daniel Reyes', [STAFF2]: 'Maria de la Cruz', [STAFF_GONE]: 'Gone Person', [OTHER_STAFF]: 'Other Home' },
  active: { [STAFF]: true, [STAFF2]: true, [STAFF_GONE]: false, [OTHER_STAFF]: true },
  staffEmail: { [STAFF_EMAIL]: 'caregiver@example.com' },
  facilities: { 'fac-1': 'u-owner', 'fac-2': 'someone-else' },
  members: [{ facility_id: 'fac-2', user_id: 'u-member', role: 'administrator' }, { facility_id: 'fac-1', user_id: 'u-member', role: 'caregiver' }],
  links: [], catalog: [], trainings: [], trainingWrites: [], trainingStatus: 201, invites: [],
  // One login already made, for a staff member in another home: its username
  // is taken everywhere, and its auth user is a real row to delete.
  homes: [{ id: 'home-1', login_id: 'login-1', staff_id: OTHER_STAFF, facility_id: 'fac-2' }],
  logins: [{ id: 'login-1', staff_id: OTHER_STAFF, facility_id: 'fac-2', username: 'takenname', code_hash: 'seed-hash', login_email: 'staff-99999999-2222-3333-4444-555555555555@staff.title22.app', auth_user_id: 'u-auth-other', attempts: 0 }],
  // Profile rows by user id, for the entitlement reads (the partner-admin
  // flag still comes from the stub branch below). fac-1's owner carries a
  // package: plan lite, training stamped on.
  profiles: { 'u-owner': { title22_plan: 'lite', title22_training_included: true } },
  subscriptions: [],
};
// Sign-on stubs: token 'owner' is the partner admin, 'member' is not.
const USERS = { owner: { id: 'u-owner', email: 'Owner@Title22.example' }, member: { id: 'u-member', email: 'member@title22.example' }, stranger: { id: 'u-stranger', email: 'stranger@title22.example' } };
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url === 'https://db.example/auth/v1/user') {
    const u = USERS[(init.headers.Authorization || '').replace('Bearer ', '')];
    return u ? new Response(JSON.stringify(u), { status: 200 }) : new Response('{}', { status: 401 });
  }
  // The Auth Admin API: list, create, update, delete. The list is the only
  // way to find an account by email — GoTrue has no email filter on it.
  if (url.startsWith('https://db.example/auth/v1/admin/users')) {
    const id = url.split('/').pop().split('?')[0];
    if (init.method === 'POST') {
      const b = JSON.parse(init.body);
      const u = { id: 'u-auth-' + (authUsers.length + 1), email: b.email, password: b.password, user_metadata: b.user_metadata || {} };
      authUsers.push(u);
      return new Response(JSON.stringify(u), { status: 200 });
    }
    if (init.method === 'PUT') {
      const u = authUsers.find(x => x.id === id);
      if (!u) return new Response('{}', { status: 404 });
      const b = JSON.parse(init.body);
      if (b.password) u.password = b.password;
      return new Response(JSON.stringify(u), { status: 200 });
    }
    if (init.method === 'DELETE') {
      const i = authUsers.findIndex(x => x.id === id);
      if (i < 0) return new Response('{}', { status: 404 });
      authUsers.splice(i, 1);
      return new Response(JSON.stringify({}), { status: 200 });
    }
    return new Response(JSON.stringify({ users: authUsers }), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/profiles')) {
    const pid = (new URL(url).searchParams.get('id') || '').replace('eq.', '');
    const fixture = (db.profiles && db.profiles[pid]) || {};
    return new Response(JSON.stringify([{ title22_is_partner_admin: pid === 'u-owner', ...fixture }]), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/learnupon_events')) {
    if ((!init.method || init.method === 'GET') && url.includes('training_status=in.')) {
      const list = (new URL(url).searchParams.get('learner_email') || '').match(/"([^"]+)"/g) || [];
      const want = list.map(x => x.replace(/"/g, ''));
      return new Response(JSON.stringify((db.events || []).filter(e => want.includes(e.learner_email))), { status: 200 });
    }
    if (!init.method || init.method === 'GET') {
      const last = joins.filter(j => url.includes('webhook_type=eq.title22_staff_join')).slice(-1)
        .map(j => ({ received_at: '2026-10-07T18:00:00Z', training_status: j.training_status, training_note: j.training_note, payload: j.payload }));
      return new Response(JSON.stringify(last), { status: 200 });
    }
    const body = JSON.parse(init.body);
    if (body.webhook_type === 'title22_staff_join') { joins.push(body); return new Response('', { status: 201 }); }
    inserts.push({ url, init, rows: JSON.parse(init.body) });
    return new Response('', { status: insertStatus });
  }
  // A tiny stand-in for the four tables the hours path reads and writes.
  const q = new URL(url).searchParams;
  if (url.startsWith('https://db.example/rest/v1/staff?')) {
    if (q.get('facility_id')) {
      const fac = q.get('facility_id').replace('eq.', '');
      const onlyActive = q.get('active') === 'eq.true';
      const rows = Object.entries(db.staff).filter(([, f]) => f === fac)
        .filter(([id]) => !onlyActive || db.active[id] === true)
        .map(([id]) => ({ id, full_name: db.names[id] || 'Staff', active: db.active[id], email: db.staffEmail[id] || null }));
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (q.get('email')) {
      const want = q.get('email').replace(/^(eq|ilike)\./, '').toLowerCase();
      const hit = Object.entries(db.staffEmail).find(([, em]) => (em || '').toLowerCase() === want);
      return new Response(JSON.stringify(hit ? [{ id: hit[0], facility_id: db.staff[hit[0]] }] : []), { status: 200 });
    }
    const id = q.get('id').replace('eq.', '');
    const s = db.staff[id];
    return new Response(JSON.stringify(s ? [{ id, facility_id: s, full_name: db.names[id] || 'Staff', email: db.staffEmail[id] || null }] : []), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/facilities?')) {
    const id = q.get('id').replace('eq.', '');
    const owner = db.facilities[id];
    if (!owner) return new Response(JSON.stringify([]), { status: 200 });
    if (!q.get('user_id')) return new Response(JSON.stringify([{ id, user_id: owner }]), { status: 200 });
    return new Response(JSON.stringify(owner === q.get('user_id').replace('eq.', '') ? [{ id: 1 }] : []), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/facility_members?')) {
    if (init.method === 'DELETE') {
      db.members = db.members.filter(m => !(m.facility_id === q.get('facility_id').replace('eq.', '')
        && m.user_id === q.get('user_id').replace('eq.', '')));
      return new Response(null, { status: 204 });
    }
    const role = q.get('role');
    const hit = db.members.filter(m => m.facility_id === q.get('facility_id').replace('eq.', '')
      && m.user_id === q.get('user_id').replace('eq.', '') && (!role || m.role === role.replace('eq.', '')));
    return new Response(JSON.stringify(hit.map(() => ({ id: 1 }))), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/staff_login_homes')) {
    const hm = (h) => (!q.get('staff_id') || h.staff_id === q.get('staff_id').replace('eq.', ''))
      && (!q.get('login_id') || h.login_id === q.get('login_id').replace('eq.', ''))
      && (!q.get('id') || h.id === q.get('id').replace('eq.', ''));
    if (init.method === 'POST') {
      const b = JSON.parse(init.body);
      if (db.homeInsertFails) return new Response('boom', { status: 500 });
      if (db.homes.some(h => h.staff_id === b.staff_id)) return new Response('dup', { status: 409 });
      db.homes.push({ id: 'home-' + (db.homes.length + 1) + '-' + b.staff_id.slice(0, 4), ...b });
      return new Response('', { status: 201 });
    }
    if (init.method === 'DELETE') { db.homes = db.homes.filter(h => !hm(h)); return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify(db.homes.filter(hm)), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/staff_logins')) {
    const match = (l) => (!q.get('staff_id') || l.staff_id === q.get('staff_id').replace('eq.', ''))
      && (!q.get('auth_user_id') || l.auth_user_id === q.get('auth_user_id').replace('eq.', ''))
      && (!q.get('facility_id') || l.facility_id === q.get('facility_id').replace('eq.', ''))
      && (!q.get('id') || l.id === q.get('id').replace('eq.', ''))
      && (!q.get('username') || l.username.toLowerCase() === q.get('username').replace(/^ilike\./, '').toLowerCase());
    if (init.method === 'POST') {
      const b = JSON.parse(init.body);
      const row = { id: 'login-' + (db.logins.length + 1), created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...b };
      db.logins.push(row);
      return new Response('', { status: 201 });
    }
    const hits = db.logins.filter(match);
    if (init.method === 'PATCH') { hits.forEach(l => Object.assign(l, JSON.parse(init.body))); return new Response(null, { status: 204 }); }
    if (init.method === 'DELETE') { const gone = hits.map(l => l.id); db.logins = db.logins.filter(l => !match(l)); db.homes = db.homes.filter(h => !gone.includes(h.login_id)); return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify(hits), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/learnupon_staff_invites')) {
    if (init.method === 'POST') { db.invites.push({ use_count: 0, revoked_at: null, ...JSON.parse(init.body) }); return new Response('', { status: 201 }); }
    const patch = init.method === 'PATCH' ? JSON.parse(init.body) : null;
    const hits = db.invites.filter(i => (!q.get('token_hash') || i.token_hash === q.get('token_hash').replace('eq.', ''))
      && (!q.get('staff_id') || i.staff_id === q.get('staff_id').replace('eq.', ''))
      && (!q.get('revoked_at') || i.revoked_at === null));
    if (patch) { hits.forEach(i => Object.assign(i, patch)); return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify(hits), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/learnupon_learner_links')) {
    if (init.method === 'POST') {
      db.links.push({ ...JSON.parse(init.body), created_at: new Date().toISOString() });
      return new Response('', { status: 201 });
    }
    if (q.get('facility_id')) {
      const fac = q.get('facility_id').replace('eq.', '');
      return new Response(JSON.stringify(db.links.filter(l => l.facility_id === fac)), { status: 200 });
    }
    const email = q.get('learner_email') ? q.get('learner_email').replace('eq.', '') : null;
    const before = q.get('created_at') ? q.get('created_at').replace('lte.', '') : null;
    const hit = db.links.filter(l => (!email || l.learner_email === email) && (!before || l.created_at <= before))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
    return new Response(JSON.stringify(hit ? [hit] : []), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/title22_course_catalog')) {
    const c = db.catalog.find(c => c.external_ref === q.get('external_ref').replace('eq.', ''));
    return new Response(JSON.stringify(c ? [c] : []), { status: 200 });
  }
  if (url.startsWith('https://db.example/rest/v1/staff_trainings')) {
    if (!init.method || init.method === 'GET') {
      const ref = q.get('source_ref');
      const inRefs = ref && ref.startsWith('in.(') ? ref.slice(4, -1).split(',') : null;
      const rows = inRefs ? db.trainings.filter(t => inRefs.includes(t.source_ref))
        : ref ? db.trainings.filter(t => t.source_ref === ref.replace('eq.', '')) : db.trainings;
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (db.trainingStatus !== 201) return new Response('nope', { status: db.trainingStatus });
    db.trainingWrites.push({ url, init, rows: JSON.parse(init.body) });
    for (const r of JSON.parse(init.body)) {
      if (!db.trainings.some(t => t.source_ref === r.source_ref && t.topic_area === r.topic_area)) db.trainings.push(r);
    }
    return new Response('', { status: 201 });
  }
  if (url.startsWith('https://db.example/rest/v1/subscriptions')) {
    const uid = (q.get('user_id') || '').replace('eq.', '');
    const rows = (db.subscriptions || []).filter(s => s.user_id === uid && s.status === 'active')
      .slice().sort((a, b) => String(b.current_period_end || '').localeCompare(String(a.current_period_end || '')));
    return new Response(JSON.stringify(rows), { status: 200 });
  }
  // The partner portal's API, for the staff group step.
  if (/^https:\/\/portal2?\.example\/api\/v1\//.test(url)) {
    portal.calls.push({ url, init });
    if (portal.mode === 'down') throw new TypeError('network down');
    if (init.headers.Authorization !== 'Basic ' + Buffer.from('api-user:api-pass').toString('base64')) return new Response('{}', { status: 401 });
    const path = url.replace(/^https:\/\/portal2?\.example\/api\/v1\//, '');
    if (path.startsWith('users/search')) {
      const email = new URL(url).searchParams.get('email');
      const u = portal.users.find(x => x.email === email);
      return u ? new Response(JSON.stringify({ user: [u] }), { status: 200 }) : new Response(JSON.stringify({ message: 'not found' }), { status: 404 });
    }
    if (path === 'users' && init.method === 'POST') {
      const b = JSON.parse(init.body).User;
      const u = { id: 700 + portal.users.length, email: b.email, first_name: b.first_name, last_name: b.last_name };
      portal.users.push(u);
      return new Response(JSON.stringify({ id: u.id }), { status: 201 });
    }
    if (path === 'group_memberships' && init.method === 'POST') {
      if (portal.mode === 'group_fails') return new Response('{"message":"Group not found"}', { status: 422 });
      const m = JSON.parse(init.body).GroupMembership;
      if (portal.members.some(x => x.user_id === m.user_id && x.group_id === m.group_id)) return new Response('{"message":"User is already a member of this group"}', { status: 422 });
      portal.members.push(m);
      return new Response(JSON.stringify({ id: 1, ...m }), { status: 201 });
    }
    if (path === 'courses') {
      return new Response(JSON.stringify({ courses: [{ id: 11, name: 'Course 11', published_status: 'published', description: 'long text' }, { id: 22, name: 'Course 22', published_status: 'draft', description: 'long text' }] }), { status: 200 });
    }
    if (portal.redirect && url.startsWith('https://portal.example/') && init.method === 'POST') {
      // A portal that moves its API: fetch would replay this POST as a GET.
      return new Response('', { status: 301, headers: { location: url.replace('https://portal.example/', 'https://portal2.example/') } });
    }
    if (path.startsWith('enrollments/search')) {
      const email = new URL(url).searchParams.get('email');
      if (email === 'gone@example.com') return new Response('{}', { status: 404 });
      const rows = portal.enrollmentRows.filter(e => e.email === email);
      return new Response(JSON.stringify({ enrollments: rows }), { status: 200, headers: { 'LU-Has-Next-Page': 'false' } });
    }
    if (path === 'enrollments' && init.method === 'POST') {
      const raw = JSON.parse(init.body).Enrollment;
      // As the live portal does: the user by email, the course by course_id;
      // a numeric user id is refused with the portal's own words.
      const who = raw.email && portal.users.find(u => u.email === raw.email);
      if (!who || !Number.isInteger(raw.course_id) || raw.user_id || raw.userId) return new Response('{"message":"failed to find the enrollment specified"}', { status: 400 });
      const e = { user_id: who.id, course_id: raw.course_id };
      if (portal.mode === 'enroll_fails' && e.course_id === 22) return new Response('{"message":"Course not found"}', { status: 404 });
      if (portal.enrollments.some(x => x.user_id === e.user_id && x.course_id === e.course_id)) return new Response('{"message":"User is already enrolled on this course"}', { status: 422 });
      portal.enrollments.push(e);
      return new Response(JSON.stringify({ id: 1 }), { status: 201 });
    }
  }
  return new Response('unexpected ' + url, { status: 500 });
};
const portal = { calls: [], users: [], members: [], enrollments: [], enrollmentRows: [], mode: 'ok' };
const authUsers = [{ id: 'u-auth-other', email: 'staff-99999999-2222-3333-4444-555555555555@staff.title22.app', password: 'old-code' }];

async function call(path, { method = 'POST', body = '', headers = {}, e = env } = {}) {
  inserts = [];
  const r = await worker.fetch(new Request('https://w.example' + path, {
    method, headers: { 'Content-Type': 'application/json', ...headers },
    body: method === 'GET' ? undefined : body,
  }), e);
  return { status: r.status, data: await r.json() };
}

const v2Body = JSON.stringify({
  data: [{
    courseId: 2587200, enrollmentId: 17906600, courseReferenceCode: null,
    dateEnrolled: '2026-10-05T20:45:41.000Z', dateStarted: '2026-10-05T20:47:42.000Z',
    dateCompleted: '2026-10-05T21:00:00.000Z', enrollmentStatus: 'passed', percentage: 100,
    user: { userId: 291162, username: null, email: 'Test.Learner@Title22.example' },
    credits: [{ name: 'hours', number: '1.0' }, { name: 'dementia', number: '0.5' }],
    modules: [{ id: 1, name: 'Intro', type: 'page', status: 'completed' }],
    eventCreated: '2026-10-05T21:00:03.000Z',
  }],
});
const v2Headers = (body, secret = SECRET) => ({
  'X-Webhook-Signature': signV2(body, secret), 'X-Webhook-Type': 'course_completion', 'X-Webhook-ID': 'd-1',
});

// Health never shows a value.
{
  const r = await call('/health', { method: 'GET' });
  ok(r.status === 200 && r.data.status === 'ok', 'health ok when all three are set');
  ok(!JSON.stringify(r.data).includes(SECRET), 'health does not echo the secret');
  const m = await call('/health', { method: 'GET', e: { ...env, LEARNUPON_WEBHOOK_SECRET: '' } });
  ok(m.data.status === 'missing_config' && m.data.config.LEARNUPON_WEBHOOK_SECRET === false, 'health names the missing secret');
}

// v2: a correctly signed completion is stored, with the learner email folded.
{
  const r = await call('/api/learnupon/webhook', { body: v2Body, headers: v2Headers(v2Body) });
  ok(r.status === 200 && r.data.stored === 1, 'v2 signed completion -> 200, one row');
  const row = inserts[0] && inserts[0].rows[0];
  ok(row && row.enrollment_id === 17906600 && row.course_id === 2587200, 'v2 row carries enrollment and course');
  ok(row && row.learner_email === 'test.learner@title22.example', 'v2 learner email lower-cased');
  ok(row && row.status === 'passed' && row.percentage === 100, 'v2 status and score');
  ok(row && row.credit_hours === 1.5, 'v2 credits summed');
  ok(row && row.webhook_version === 2 && row.webhook_type === 'course_completion' && row.delivery_id === 'd-1', 'v2 delivery metadata');
  ok(inserts[0].url.includes('on_conflict=enrollment_id,completed_at,webhook_type'), 'insert dedupes on retry');
  ok(/ignore-duplicates/.test(inserts[0].init.headers.Prefer), 'duplicates ignored, not errors');
}

// Refusals write nothing.
{
  let r = await call('/api/learnupon/webhook', { body: v2Body, headers: v2Headers(v2Body, 'wrong') });
  ok(r.status === 401 && inserts.length === 0, 'v2 wrong secret -> 401, nothing written');
  const tampered = v2Body.replace('"passed"', '"failed"');
  r = await call('/api/learnupon/webhook', { body: tampered, headers: v2Headers(v2Body) });
  ok(r.status === 401 && inserts.length === 0, 'v2 body changed after signing -> 401');
  r = await call('/api/learnupon/webhook', { body: v2Body });
  ok(r.status === 401 && r.data.error === 'unsigned' && inserts.length === 0, 'unsigned -> 401');
  r = await call('/api/learnupon/webhook', { body: '{nope', headers: { 'X-Webhook-Signature': 'x' } });
  ok(r.status === 400 && inserts.length === 0, 'bad JSON -> 400');
  r = await call('/api/learnupon/webhook', { body: v2Body, headers: v2Headers(v2Body), e: { ...env, LEARNUPON_WEBHOOK_SECRET: undefined } });
  ok(r.status === 503 && inserts.length === 0, 'no secret set -> 503 so LearnUpon retries');
  r = await call('/api/learnupon/webhook', { method: 'GET' });
  ok(r.status === 405, 'GET on the webhook -> 405');
  r = await call('/elsewhere', { body: v2Body, headers: v2Headers(v2Body) });
  ok(r.status === 404, 'other paths -> 404');
}

// A failed write is a 500, so LearnUpon retries instead of losing it.
{
  insertStatus = 500;
  const r = await call('/api/learnupon/webhook', { body: v2Body, headers: v2Headers(v2Body) });
  ok(r.status === 500 && r.data.error === 'store_failed', 'store failure -> 500');
  insertStatus = 201;
}

// v1: MD5 over the body without its signature, plus ":" + secret.
{
  const v1 = {
    header: { source: 'LearnUpon', version: 1, signature: '', webhookId: 1234, attempt: 1, webHookType: 'course_completion' },
    user: { userId: 12, lastName: 'Learner', firstName: 'Test', email: 'test@title22.example', username: 'test.learner' },
    enrollmentId: 12345, courseId: 678, courseName: 'Caregiving 101', courseReferenceCode: 'XYZ123',
    credits: [{ name: 'cpd', number: '2.0' }], enrollmentStatus: 'passed', percentage: 95,
    dateCompleted: '2026-10-05T15:30:09Z',
  };
  v1.header.signature = signV1(v1, SECRET);
  const body = JSON.stringify(v1);
  let r = await call('/api/learnupon/webhook', { body });
  ok(r.status === 200 && r.data.stored === 1, 'v1 signed completion -> 200, one row');
  const row = inserts[0] && inserts[0].rows[0];
  ok(row && row.webhook_version === 1 && row.webhook_type === 'course_completion', 'v1 type read from header');
  ok(row && row.course_name === 'Caregiving 101' && row.credit_hours === 2, 'v1 course and credits');
  ok(row && !('header' in row.payload), 'v1 payload stored without the signed header');
  r = await call('/api/learnupon/webhook', { body: body.replace('"passed"', '"failed"') });
  ok(r.status === 401 && inserts.length === 0, 'v1 tampered -> 401');
}

// toRow never throws on a sparse event.
{
  const row = toRow({}, { version: 2, type: null, deliveryId: null });
  ok(row.enrollment_id === null && row.learner_email === null && row.credit_hours === null, 'sparse event -> nulls, no throw');
}

// Sign-on (SQSSO).
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example/' };
  const origin = { Origin: 'https://title22.app' };

  // The token is SHA-256 of the portal's documented message format.
  const u = new URL(sqssoUrl('https://portal.example', 'jondoe@examplelms.com', 1791308100, 'k'));
  const want = createHash('sha256').update('USER=jondoe@examplelms.com&TS=1791308100&KEY=k').digest('hex');
  ok(u.pathname === '/sqsso' && u.searchParams.get('Email') === 'jondoe@examplelms.com'
    && u.searchParams.get('TS') === '1791308100' && u.searchParams.get('SSOToken') === want, 'sqssoUrl matches the portal format');

  let r = await call('/api/learnupon/sso', { headers: { ...origin, Authorization: 'Bearer owner' }, e: SSO });
  const link = r.data.url ? new URL(r.data.url) : null;
  ok(r.status === 200 && link && link.origin === 'https://portal.example' && link.pathname === '/sqsso', 'owner gets a link on the portal');
  ok(link && link.searchParams.get('Email') === 'owner@title22.example', 'email is lowercased');
  const ts = link && Number(link.searchParams.get('TS'));
  ok(ts && Math.abs(ts - Date.now() / 1000) < 5, 'timestamp is now, in seconds');
  ok(link && link.searchParams.get('SSOToken') === createHash('sha256').update(`USER=owner@title22.example&TS=${ts}&KEY=sso-secret`).digest('hex'), 'token signs email, time and key');
  ok(!JSON.stringify(r.data).includes('sso-secret'), 'response never contains the secret');

  r = await call('/api/learnupon/sso', { headers: { ...origin, Authorization: 'Bearer member' }, e: SSO });
  ok(r.status === 403 && !r.data.url, 'non-owner refused during the test phase');
  r = await call('/api/learnupon/sso', { headers: origin, e: SSO });
  ok(r.status === 401 && !r.data.url, 'no sign-in -> 401');
  r = await call('/api/learnupon/sso', { headers: { ...origin, Authorization: 'Bearer owner' } });
  ok(r.status === 503 && !r.data.url, 'missing sign-on secret -> 503');

  const pre = await worker.fetch(new Request('https://w.example/api/learnupon/sso', { method: 'OPTIONS', headers: origin }), SSO);
  ok(pre.status === 204 && pre.headers.get('access-control-allow-origin') === 'https://title22.app', 'preflight allows the app');
  const evil = await worker.fetch(new Request('https://w.example/api/learnupon/sso', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } }), SSO);
  ok(!evil.headers.get('access-control-allow-origin'), 'preflight refuses other sites');

  const h = await call('/health', { method: 'GET' });
  ok(h.data.status === 'ok' && h.data.sso.LEARNUPON_SQSSO_SECRET === false, 'webhook health stays ok without sign-on; sso reported separately');
}

// A completion becomes training hours, only with a staff link and a catalog entry.
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example' };
  const origin = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const completion = (o = {}) => {
    const e = {
      header: { source: 'LearnUpon', version: 1, signature: '', webhookId: 9, attempt: 1, webHookType: 'course_completion' },
      user: { userId: 5, email: 'Owner@Title22.example' },
      enrollmentId: 555, courseId: 2024, courseName: 'Eval', enrollmentStatus: 'completed', percentage: 100,
      dateCompleted: new Date(Date.now() + 1000).toISOString(), ...o,
    };
    e.header.signature = signV1(e, SECRET);
    return JSON.stringify(e);
  };

  // Sign-on for a staff member of someone else's home is refused, and links no one.
  let r = await call('/api/learnupon/sso', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: OTHER_STAFF }) });
  ok(r.status === 404 && !r.data.url && db.links.length === 0, 'sign-on for another owner\'s staff -> 404, no link');
  r = await call('/api/learnupon/sso', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: 'not-a-uuid' }) });
  ok(r.status === 404 && db.links.length === 0, 'malformed staff id -> 404');

  // No link yet: logged, no hours, and the log says why.
  r = await call('/api/learnupon/webhook', { body: completion() });
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'no_staff_link' && db.trainings.length === 0, 'no sign-on link -> no hours, status no_staff_link');

  // Signed on for our own staff member: the link is written.
  r = await call('/api/learnupon/sso', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: STAFF }) });
  ok(r.status === 200 && r.data.url && db.links.length === 1 && db.links[0].staff_id === STAFF
    && db.links[0].facility_id === 'fac-1' && db.links[0].learner_email === 'owner@title22.example', 'sign-on for own staff -> link written');

  // Linked, but the course has no catalog entry: no hours invented.
  r = await call('/api/learnupon/webhook', { body: completion() });
  ok(inserts[0].rows[0].training_status === 'no_course_hours' && db.trainings.length === 0, 'no catalog entry -> no hours, status no_course_hours');

  // With a catalog entry: hours land on that staff member, in that facility.
  db.catalog.push({ id: 'c-1', external_ref: '2024', title: 'Sandbox test course: Eval', credit_hours: 1, topic_hours: {}, delivery: 'self_paced', counts_toward: 'direct_care', phase: null });
  r = await call('/api/learnupon/webhook', { body: completion() });
  const t = db.trainings[0];
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'recorded' && db.trainings.length === 1, 'linked + catalogued -> recorded');
  ok(t && t.staff_id === STAFF && t.facility_id === 'fac-1' && t.hours === 1 && t.topic_area === 'other'
    && t.course_id === 'c-1' && t.source_ref === 'learnupon:555' && t.delivery === 'self_paced', 'training row: right person, home, hours, course');
  ok(db.trainingWrites[0].url.includes('on_conflict=source_ref,topic_area') && /ignore-duplicates/.test(db.trainingWrites[0].init.headers.Prefer), 'training insert dedupes');

  // A retry of the same completion does not double the hours.
  r = await call('/api/learnupon/webhook', { body: completion() });
  ok(r.status === 200 && db.trainings.length === 1, 'retried completion -> still one training row');

  // A split course makes one row per topic.
  db.catalog.push({ id: 'c-2', external_ref: '3030', title: 'Dementia basics', credit_hours: 3, topic_hours: { dementia: 2, postural_hospice: 1 }, delivery: 'self_paced', counts_toward: 'direct_care', phase: null });
  r = await call('/api/learnupon/webhook', { body: completion({ enrollmentId: 777, courseId: 3030 }) });
  const split = db.trainings.filter(x => x.source_ref === 'learnupon:777');
  ok(split.length === 2 && split.find(x => x.topic_area === 'dementia').hours === 2 && split.find(x => x.topic_area === 'postural_hospice').hours === 1, 'topic split -> one row per topic');

  // Not finished: nothing logged as hours.
  r = await call('/api/learnupon/webhook', { body: completion({ enrollmentId: 888, enrollmentStatus: 'in_progress' }) });
  ok(inserts[0].rows[0].training_status === 'not_completed' && !db.trainings.some(x => x.source_ref === 'learnupon:888'), 'unfinished enrollment -> no hours');

  // Other event types are only logged.
  const mod = JSON.parse(completion({ enrollmentId: 999 })); mod.header.webHookType = 'module_complete'; mod.header.signature = signV1(mod, SECRET);
  r = await call('/api/learnupon/webhook', { body: JSON.stringify(mod) });
  ok(r.status === 200 && inserts[0].rows[0].training_status === null && !db.trainings.some(x => x.source_ref === 'learnupon:999'), 'module event -> logged only');

  // A failed training write is a 500 (LearnUpon retries) and writes no log row yet.
  db.trainingStatus = 500;
  r = await call('/api/learnupon/webhook', { body: completion({ enrollmentId: 1001 }) });
  ok(r.status === 500 && r.data.error === 'training_write_failed' && inserts.length === 0, 'training write failure -> 500, retried later');
  db.trainingStatus = 201;

  // A completion before the sign-on link was made is not credited to it.
  r = await call('/api/learnupon/webhook', { body: completion({ enrollmentId: 1002, dateCompleted: '2020-01-01T00:00:00Z' }) });
  ok(inserts[0].rows[0].training_status === 'no_staff_link', 'completion older than the link -> not credited');

  // An unreadable completion date is logged, not a 500 that LearnUpon retries and drops.
  inserts.length = 0;
  r = await call('/api/learnupon/webhook', { body: completion({ enrollmentId: 1003, dateCompleted: 'not a date' }) });
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'not_completed' && /unreadable/.test(inserts[0].rows[0].training_note), 'unreadable date -> logged as not_completed, 200');

  // Same arithmetic as the app's training-rules.js.
  const c = { id: 'x', title: 'T', credit_hours: 3, topic_hours: { dementia: 2, other: 1 }, delivery: 'live', counts_toward: 'admin_ce', phase: 'phase1' };
  ok(JSON.stringify(courseToEntries(c, 's', '2026-10-06')) === JSON.stringify(T22T.courseToEntries(c, 's', '2026-10-06')), 'courseToEntries matches training-rules.js (split)');
  const c0 = { ...c, topic_hours: {} };
  ok(JSON.stringify(courseToEntries(c0, 's', '2026-10-06')) === JSON.stringify(T22T.courseToEntries(c0, 's', '2026-10-06')), 'courseToEntries matches training-rules.js (no split)');

  // The training date is the California day.
  ok(pacificDate('2026-10-07T00:30:00Z') === '2026-10-06', '5:30 pm in California on the 6th -> the 6th');
  ok(pacificDate('2026-10-06T16:56:59Z') === '2026-10-06', 'morning completion -> same day');
}

// A completion from a learner enrolled by hand in the portal: no link
// row, so the webhook matches the learner's email to the staff record.
{
  const completionFor = (o = {}) => {
    const e = {
      header: { source: 'LearnUpon', version: 1, signature: '', webhookId: 9, attempt: 1, webHookType: 'course_completion' },
      user: { userId: 7, email: 'caregiver@example.com' },
      enrollmentId: 5001, courseId: 2024, courseName: 'Eval', enrollmentStatus: 'completed', percentage: 100,
      dateCompleted: new Date(Date.now() + 1000).toISOString(), ...o,
    };
    e.header.signature = signV1(e, SECRET);
    return JSON.stringify(e);
  };
  const linksFor = (email) => db.links.filter(l => l.learner_email === email);

  // No link row for this learner, but the staff record carries the email:
  // the completion files, and the link row is made so the next one files
  // through the webhook too.
  let r = await call('/api/learnupon/webhook', { body: completionFor() });
  const filed = db.trainings.find(x => x.source_ref === 'learnupon:5001');
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'recorded' && filed
    && filed.staff_id === STAFF_EMAIL && filed.facility_id === 'fac-1' && filed.hours === 1, 'hand-enrolled completion -> filed by staff email');
  ok(linksFor('caregiver@example.com').length === 1 && linksFor('caregiver@example.com')[0].staff_id === STAFF_EMAIL
    && linksFor('caregiver@example.com')[0].facility_id === 'fac-1'
    && linksFor('caregiver@example.com')[0].linked_by === 'u-owner', 'filing by email leaves the link row behind, for the home\'s owner');

  // A retry of the same completion does not double the hours or the link.
  r = await call('/api/learnupon/webhook', { body: completionFor() });
  ok(r.status === 200 && db.trainings.filter(x => x.source_ref === 'learnupon:5001').length === 1
    && linksFor('caregiver@example.com').length === 1, 'retried hand-enrolled completion -> still one row, one link');

  // No link row and no staff record for the email: nothing is filed.
  r = await call('/api/learnupon/webhook', { body: completionFor({ enrollmentId: 5002, user: { userId: 8, email: 'nobody@example.com' } }) });
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'no_staff_link'
    && !db.trainings.some(x => x.source_ref === 'learnupon:5002') && linksFor('nobody@example.com').length === 0, 'unknown learner email -> nothing filed, no link made');

  // The email matches, but the course has no catalog entry: nothing is
  // invented, and no link row is made for a completion that did not file.
  db.staffEmail[STAFF2] = 'maria@example.com';
  r = await call('/api/learnupon/webhook', { body: completionFor({ enrollmentId: 5003, courseId: 9999, user: { userId: 9, email: 'maria@example.com' } }) });
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'no_course_hours'
    && !db.trainings.some(x => x.source_ref === 'learnupon:5003') && linksFor('maria@example.com').length === 0, 'email match, no catalog entry -> nothing filed, no link made');

  // A link row made after the completion does not block the email match:
  // the link lookup only counts rows made before the completion.
  db.links.push({ learner_email: 'maria@example.com', staff_id: STAFF2, facility_id: 'fac-1', created_at: new Date().toISOString(), linked_by: 'u-owner' });
  r = await call('/api/learnupon/webhook', { body: completionFor({ enrollmentId: 5004, dateCompleted: '2020-01-01T00:00:00Z', user: { userId: 9, email: 'maria@example.com' } }) });
  const filed2 = db.trainings.find(x => x.source_ref === 'learnupon:5004');
  ok(r.status === 200 && inserts[0].rows[0].training_status === 'recorded' && filed2 && filed2.staff_id === STAFF2
    && linksFor('maria@example.com').length === 1, 'link made after the completion -> email match still files, no duplicate link');
  delete db.staffEmail[STAFF2];
}

// A staff member trains from their own phone: the owner makes a link, the
// staff member opens it, and their completions land on their record.
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example' };
  const origin = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const go = (token, e = SSO) => worker.fetch(new Request('https://w.example/t/' + token, { method: 'POST' }), e);
  const look = (token, e = SSO) => worker.fetch(new Request('https://w.example/t/' + token, { method: 'GET' }), e);
  db.links.length = 0;

  ok(staffLearnerEmail(STAFF) === `staff-${STAFF}@learners.title22.app`, 'learner address names the staff record, no person');
  ok(splitName(' Maria  de la Cruz ').first === 'Maria' && splitName('Maria de la Cruz').last === 'de la Cruz' && splitName(null).first === '', 'names split for the portal');

  let r = await call('/api/learnupon/staff-link', { headers: { Origin: 'https://title22.app', Authorization: 'Bearer member' }, e: SSO, body: JSON.stringify({ staff_id: STAFF }) });
  ok(r.status === 403 && !r.data.link && db.invites.length === 0, 'non-owner cannot make a staff link');
  r = await call('/api/learnupon/staff-link', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: OTHER_STAFF }) });
  ok(r.status === 404 && db.invites.length === 0, 'link for another owner\'s staff -> 404');
  r = await call('/api/learnupon/staff-link', { headers: origin, e: SSO, body: '{}' });
  ok(r.status === 404 && db.invites.length === 0, 'no staff picked -> 404');

  r = await call('/api/learnupon/staff-link', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: STAFF }) });
  const token1 = r.data.link && r.data.link.replace('https://title22.app/train/', '');
  ok(r.status === 200 && /^https:\/\/title22\.app\/train\/[A-Za-z0-9_-]{32}$/.test(r.data.link), 'owner gets a title22.app/train link');
  ok(db.invites.length === 1 && db.invites[0].token_hash === createHash('sha256').update(token1).digest('hex')
    && !JSON.stringify(db.invites).includes(token1), 'only the token\'s hash is stored');
  ok(db.links.length === 1 && db.links[0].learner_email === staffLearnerEmail(STAFF) && db.links[0].staff_id === STAFF, 'learner linked to the staff member at once');
  const days = (new Date(r.data.expires_at) - Date.now()) / 86400e3;
  ok(days > 29.9 && days <= 30, 'link lasts 30 days');

  // One email per person: a staff record with an email on file trains as
  // that address, not as the made-up one.
  r = await call('/api/learnupon/staff-link', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: STAFF_EMAIL }) });
  const emailedInv = db.invites.find(i => i.staff_id === STAFF_EMAIL);
  const emailedLink = db.links.find(l => l.staff_id === STAFF_EMAIL);
  ok(r.status === 200 && emailedInv && emailedInv.learner_email === 'caregiver@example.com'
    && emailedLink && emailedLink.learner_email === 'caregiver@example.com', 'staff with an email trains as that email');

  // Opening the link shows the welcome page and signs nobody on (a text
  // message's link preview opens links too).
  let w = await look(token1);
  let html = await w.text();
  ok(w.status === 200 && !w.headers.get('location') && /Start my training/.test(html) && html.includes(`action="/t/${token1}"`) && /method="post"/.test(html), 'opening the link shows the welcome page with one button');
  ok(/<video[^>]+playsinline/.test(html) && html.includes('https://title22.app/videos/staff-training-howto.mp4') && !/autoplay/.test(html), 'the welcome page shows the how-to video, never autoplaying');
  ok(db.invites[0].use_count == null || db.invites[0].use_count === 0, 'the welcome page signs nobody on and counts no use');
  ok(/our training partner/.test(html) && !/portal\.example/.test(html), 'no partner named unless set, portal address never shown');
  w = await look(token1, { ...SSO, TRAINING_PARTNER_NAME: 'Acme <Training>' });
  html = await w.text();
  ok(html.includes("Acme &lt;Training&gt;'s training site") && !html.includes('<Training>'), 'partner name from the setting, escaped');

  let g = await go(token1);
  const dest = g.headers.get('location') ? new URL(g.headers.get('location')) : null;
  const ts = dest && dest.searchParams.get('TS');
  ok(g.status === 303 && dest && dest.origin === 'https://portal.example' && dest.searchParams.get('Email') === staffLearnerEmail(STAFF), 'opening the link signs on as the staff learner');
  ok(dest && dest.searchParams.get('SSOToken') === createHash('sha256').update(`USER=${staffLearnerEmail(STAFF)}&TS=${ts}&KEY=sso-secret`).digest('hex'), 'staff sign-on is signed');
  ok(g.headers.get('referrer-policy') === 'no-referrer' && db.invites[0].use_count === 1 && db.invites[0].last_used_at, 'use counted, no referrer');

  // A second link switches the first off.
  r = await call('/api/learnupon/staff-link', { headers: origin, e: SSO, body: JSON.stringify({ staff_id: STAFF }) });
  const token2 = r.data.link.replace('https://title22.app/train/', '');
  g = await go(token1);
  ok(g.status === 404 && !g.headers.get('location'), 'old link stops working when a new one is made');
  g = await go(token2);
  ok(g.status === 303, 'new link works');

  // Expired, unknown and malformed links show a plain page, never a sign-on.
  db.invites.find(i => i.token_hash === createHash('sha256').update(token2).digest('hex')).expires_at = '2020-01-01T00:00:00Z';
  g = await go(token2);
  ok(g.status === 404 && /isn't active/.test(await g.text()), 'expired link -> not active page');
  g = await go('A'.repeat(32));
  ok(g.status === 404 && !g.headers.get('location'), 'unknown link -> 404');
  g = await go('<script>');
  ok(g.status === 404 && !g.headers.get('location'), 'malformed link -> 404');
  g = await go('B'.repeat(32), env);
  ok(g.status === 503 && !g.headers.get('location'), 'sign-on not configured -> 503 page');
  w = await look(token2);
  ok(w.status === 404 && /isn't active/.test(await w.text()), 'expired link -> welcome page refuses too');
  w = await look('<script>');
  ok(w.status === 404, 'malformed link -> no welcome page');


  // Opened to customers: an administrator on a home's team sends their own
  // staff's links, and still cannot reach another home's staff.
  {
    const OPEN = { ...SSO, STAFF_LINKS_OPEN: 'true' };
    const member = { Origin: 'https://title22.app', Authorization: 'Bearer member' };
    const before = db.invites.length;
    let r2 = await call('/api/learnupon/staff-link', { headers: member, e: OPEN, body: JSON.stringify({ staff_id: OTHER_STAFF }) });
    ok(r2.status === 200 && r2.data.link && db.invites.length === before + 1, 'switch on: a home\'s administrator makes their own staff link');
    r2 = await call('/api/learnupon/staff-link', { headers: member, e: OPEN, body: JSON.stringify({ staff_id: STAFF }) });
    ok(r2.status === 404 && db.invites.length === before + 1, 'switch on: still refused for another home\'s staff');
    r2 = await call('/api/learnupon/staff-link', { headers: member, e: { ...SSO, STAFF_LINKS_OPEN: 'false' }, body: JSON.stringify({ staff_id: OTHER_STAFF }) });
    ok(r2.status === 403, 'switch off: administrator refused');
  }

  // The staff learner's completion lands on that staff member.
  const e = {
    header: { source: 'LearnUpon', version: 1, signature: '', webhookId: 9, attempt: 1, webHookType: 'course_completion' },
    user: { userId: 6, email: staffLearnerEmail(STAFF) },
    enrollmentId: 4242, courseId: 2024, courseName: 'Eval', enrollmentStatus: 'completed', percentage: 100,
    dateCompleted: new Date(Date.now() + 1000).toISOString(),
  };
  e.header.signature = signV1(e, SECRET);
  r = await call('/api/learnupon/webhook', { body: JSON.stringify(e) });
  const row = db.trainings.find(x => x.source_ref === 'learnupon:4242');
  ok(r.status === 200 && row && row.staff_id === STAFF && row.facility_id === 'fac-1', 'staff learner completion -> hours on that staff member');
}

// Staff are enrolled in their courses (and optionally a group) before signing on.
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example' };
  const KEYS = { ...SSO, LEARNUPON_API_USERNAME: 'api-user', LEARNUPON_API_PASSWORD: 'api-pass' };
  const CRS = { ...KEYS, LEARNUPON_STAFF_COURSE_IDS: ' 11, 22 ,x,' };
  const GRP = { ...KEYS, LEARNUPON_STAFF_GROUP_ID: '555' };
  const inv = { learner_email: staffLearnerEmail(STAFF), first_name: 'Daniel', last_name: 'Reyes' };

  ok(!staffGroupReady(SSO) && !staffGroupReady(KEYS) && !staffGroupReady({ ...KEYS, LEARNUPON_STAFF_GROUP_ID: 'abc', LEARNUPON_STAFF_COURSE_IDS: 'x,y' })
    && staffGroupReady(GRP) && staffGroupReady(CRS), 'needs both keys and a course list or a numeric group id');
  portal.calls.length = 0;
  ok((await joinStaffGroup(SSO, inv)).status === 'off' && (await joinStaffGroup(KEYS, inv)).status === 'off' && portal.calls.length === 0, 'not set up -> no portal call at all');

  let g = await joinStaffGroup(CRS, inv);
  const made = portal.users.find(u => u.email === inv.learner_email);
  ok(g.status === 'joined' && made && made.first_name === 'Daniel' && made.last_name === 'Reyes', 'new staff learner is made with their name');
  ok(portal.enrollments.length === 2 && portal.enrollments.every(e => e.user_id === made.id) && portal.enrollments.map(e => e.course_id).join() === '11,22', 'enrolled in each listed course, junk in the list ignored');
  ok(portal.members.length === 0, 'no group step when no group is set');
  const create = portal.calls.find(c => c.url.endsWith('/users') && c.init.method === 'POST');
  ok(create && !JSON.stringify(portal.calls).includes('sso-secret') && JSON.parse(create.init.body).User.password.length >= 24, 'random unused password, sign-on secret never sent');

  portal.calls.length = 0;
  g = await joinStaffGroup(CRS, inv);
  ok(g.status === 'ready' && portal.users.length === 1 && portal.enrollments.length === 2 && !portal.calls.some(c => c.url.endsWith('/users')), 'second time: existing learner, already enrolled counts as fine, nothing made twice');

  g = await joinStaffGroup(GRP, inv);
  ok(g.status === 'ready' && portal.members.length === 1 && portal.members[0].group_id === 555 && portal.members[0].user_id === made.id, 'group set: learner joins that group');

  portal.mode = 'enroll_fails';
  g = await joinStaffGroup(CRS, { ...inv, learner_email: 'staff-x@learners.title22.app' });
  ok(g.status === 'failed' && /enrollment 22 refused/.test(g.note) && g.steps.some(x => x.step === 'course list' && x.http === 200) && Array.isArray(g.courses) && g.courses.length === 2 && g.courses[1].id === 22 && g.courses[1].published_status === 'draft' && !JSON.stringify(g.courses).includes('long text') && portal.enrollments.some(e => e.course_id === 11 && e.user_id !== made.id), 'one course refused -> the others still enrolled, failure names it, the portal course list is kept without long text');
  portal.mode = 'group_fails';
  g = await joinStaffGroup(GRP, { ...inv, learner_email: 'staff-y@learners.title22.app' });
  ok(g.status === 'failed' && /group membership 422/.test(g.note), 'a group the portal refuses -> failed, with the reason');
  portal.mode = 'down';
  g = await joinStaffGroup(CRS, inv);
  ok(g.status === 'failed', 'portal unreachable -> failed, not thrown');
  portal.mode = 'ok';
  g = await joinStaffGroup({ ...CRS, LEARNUPON_API_PASSWORD: 'wrong' }, inv);
  ok(g.status === 'failed', 'wrong key -> failed');
  portal.redirect = true; portal.calls.length = 0;
  g = await joinStaffGroup(CRS, { ...inv, learner_email: 'staff-z@learners.title22.app' });
  const moved = portal.calls.filter(c => c.url.startsWith('https://portal2.example/'));
  ok(g.status === 'joined' && moved.length >= 2 && moved.every(c => c.init.method === 'POST' && c.init.body && c.init.redirect === 'manual')
    && g.steps.some(x => /^redirect POST enrollments$/.test(x.step) && x.http === 301 && x.says === 'portal2.example/api/v1/enrollments'),
    'a portal that redirects: the POST is re-sent as a POST with its body, and the redirect is logged');
  portal.redirect = false;

  // "Start my training" still signs on whatever the enrollment step did.
  db.invites.length = 0;
  let r = await call('/api/learnupon/staff-link', { headers: { Origin: 'https://title22.app', Authorization: 'Bearer owner' }, e: CRS, body: JSON.stringify({ staff_id: STAFF }) });
  const token = r.data.link.replace('https://title22.app/train/', '');
  const go = (e) => worker.fetch(new Request('https://w.example/t/' + token, { method: 'POST' }), e);
  portal.mode = 'down';
  let res = await go(CRS);
  ok(res.status === 303 && new URL(res.headers.get('location')).origin === 'https://portal.example', 'portal down: staff still signed on');
  portal.mode = 'ok'; portal.calls.length = 0;
  res = await go(CRS);
  ok(res.status === 303 && portal.calls.some(c => c.url.endsWith('/enrollments')), 'portal up: enrollment runs, then sign-on');
  portal.calls.length = 0;
  res = await worker.fetch(new Request('https://w.example/t/' + token, { method: 'GET' }), CRS);
  ok(res.status === 200 && portal.calls.length === 0, 'the welcome page (and a link preview) never touches the portal');

  ok(joins.length >= 1 && joins.every(j => j.webhook_version === 0 && j.learner_email === inv.learner_email) && joins.slice(-1)[0].training_status === 'ready'
    && joins.slice(-1)[0].payload.steps.some(x => x.step === 'enrollment 11' && x.http === 422 && /already/.test(x.says)), 'each Start my training is logged with every portal answer');
  portal.mode = 'enroll_fails'; portal.enrollments.length = 0;
  res = await go(CRS);
  const lastJ = joins.slice(-1)[0];
  ok(res.status === 303 && lastJ.training_status === 'failed' && lastJ.payload.steps.some(x => x.step === 'enrollment 22' && x.http === 404 && /Course not found/.test(x.says)), 'a refused enrollment is logged with the portal\'s words');
  portal.mode = 'ok';
  r = await call('/health', { method: 'GET', e: CRS });
  // 2026-12-11 privacy fix: the public /health route shows only when and whether, never learner names, ids, courses or portal text.
  ok(r.data.staff_group.last_join && r.data.staff_group.last_join.status === 'failed' && r.data.staff_group.last_join.at
    && Object.keys(r.data.staff_group.last_join).sort().join() === 'at,status'
    && !JSON.stringify(r.data).includes('@learners') && !/enrollment 22|Course not found|steps/.test(JSON.stringify(r.data)), 'health shows only when and whether the last join worked, with no learner detail');
  r = await call('/health', { method: 'GET', e: CRS });
  ok(r.data.staff_group.ready === true && r.data.staff_group.LEARNUPON_STAFF_COURSE_IDS === 2 && !JSON.stringify(r.data).includes('api-pass'), 'health says it is ready and how many courses, never a value');
}

// One tap sets up every active staff member on a home.
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example' };
  const KEYS = { ...SSO, LEARNUPON_API_USERNAME: 'api-user', LEARNUPON_API_PASSWORD: 'api-pass' };
  const CRS = { ...KEYS, LEARNUPON_STAFF_COURSE_IDS: ' 11, 22 ,x,' };
  const OPEN = { ...CRS, STAFF_LINKS_OPEN: 'true' };
  const OFF = { ...CRS, STAFF_LINKS_OPEN: 'false' };
  const owner = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const member = { Origin: 'https://title22.app', Authorization: 'Bearer member' };
  const enrollAll = (facilityId, headers, e, body) => call('/api/learnupon/staff-enroll-all', {
    headers, e, body: body !== undefined ? body : JSON.stringify({ facility_id: facilityId }),
  });
  portal.users.length = 0; portal.enrollments.length = 0; portal.members.length = 0; portal.calls.length = 0; portal.mode = 'ok';
  db.invites.length = 0; db.links.length = 0;

  // First run: both active staff on the home, the inactive one left out.
  let r = await enrollAll('fac-1', owner, OFF);
  ok(r.status === 200 && r.data.results.length === 2, 'enroll-all: both active staff, inactive left out');
  ok(r.data.results.every(x => x.status === 'enrolled' && /^https:\/\/title22\.app\/train\/[A-Za-z0-9_-]{32}$/.test(x.link)), 'enroll-all: each person enrolled with their own link');
  ok(r.data.counts.enrolled === 2 && r.data.counts.already_set_up === 0 && r.data.counts.failed === 0 && r.data.counts.not_configured === 0, 'enroll-all: counts say two enrolled');
  ok(db.invites.length === 2 && db.links.length === 2 && portal.enrollments.length === 4, 'enroll-all: invite + learner link + two course enrollments per person');
  ok(portal.users.find(u => u.email === staffLearnerEmail(STAFF)).first_name === 'Daniel', 'enroll-all: portal learner named as Title22 has them');
  // logStaffJoin posts one row object; the webhook posts an array of rows.
  const logged = inserts.flatMap(i => Array.isArray(i.rows) ? i.rows : [i.rows])
    .filter(row => row.webhook_type === 'title22_staff_enroll_all');
  ok(logged.length === 2 && logged.every(row => row.training_status === 'joined' && Array.isArray(row.payload.steps)), 'enroll-all: one learnupon_events row per person, with the portal steps');

  // Second run: everyone already enrolled, and the old links are switched off.
  r = await enrollAll('fac-1', owner, OFF);
  ok(r.status === 200 && r.data.results.every(x => x.status === 'already_set_up'), 'enroll-all again: already set up, not enrolled twice');
  ok(r.data.counts.already_set_up === 2 && portal.enrollments.length === 4, 'enroll-all again: counts say two already set up, no duplicate enrollments');
  ok(db.invites.length === 4 && db.invites.filter(i => !i.revoked_at).length === 2, 'enroll-all again: fresh links, old ones revoked');

  // The gate is the same as the per-person link.
  r = await enrollAll('fac-1', member, OFF);
  ok(r.status === 403 && db.invites.length === 4, 'enroll-all: switch off, non-owner refused, nothing made');
  r = await enrollAll('fac-2', member, OPEN);
  ok(r.status === 200 && r.data.results.length === 1 && r.data.results[0].status === 'enrolled' && r.data.results[0].name === 'Other Home', 'enroll-all: switch on, a home\'s administrator sets up their own staff');
  r = await enrollAll('fac-1', member, OPEN);
  ok(r.status === 404, 'enroll-all: switch on, still refused for another home\'s staff');
  r = await enrollAll('not-a-uuid', owner, OPEN);
  ok(r.status === 404, 'enroll-all: malformed home -> 404');
  r = await enrollAll(null, owner, OPEN, '{}');
  ok(r.status === 404, 'enroll-all: no home picked -> 404');
  r = await call('/api/learnupon/staff-enroll-all', { method: 'GET', headers: owner, e: OPEN });
  ok(r.status === 405, 'enroll-all: GET -> 405');
  r = await enrollAll('fac-1', { Origin: 'https://title22.app' }, OPEN);
  ok(r.status === 401, 'enroll-all: no sign-in -> 401');

  // Portal down: the link is still made, the failure is per person.
  portal.mode = 'down';
  r = await enrollAll('fac-1', owner, OPEN);
  ok(r.status === 200 && r.data.results.every(x => x.status === 'failed' && x.link && /enrollment|network|timeout/i.test(x.note || '')), 'enroll-all: portal down -> failed per person, link still made');
  ok(r.data.counts.failed === 2, 'enroll-all: portal down counts say two failed');
  portal.mode = 'ok';

  // Enrollment not set up on the portal: link made, status says so.
  const before = portal.calls.length;
  r = await enrollAll('fac-1', owner, SSO);
  ok(r.status === 200 && r.data.results.every(x => x.status === 'not_configured' && x.link && x.note), 'enroll-all: no portal keys -> not configured, link still made');
  ok(portal.calls.length === before, 'enroll-all: not configured -> no portal call at all');
}

// A just-joined member connects to LearnUpon: the join already happened,
// this only sets up their training.
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example' };
  const KEYS = { ...SSO, LEARNUPON_API_USERNAME: 'api-user', LEARNUPON_API_PASSWORD: 'api-pass' };
  const CRS = { ...KEYS, LEARNUPON_STAFF_COURSE_IDS: ' 11, 22 ,x,' };
  const OPEN = { ...CRS, STAFF_LINKS_OPEN: 'true' };
  const OFF = { ...CRS, STAFF_LINKS_OPEN: 'false' };
  const owner = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const member = { Origin: 'https://title22.app', Authorization: 'Bearer member' };
  const stranger = { Origin: 'https://title22.app', Authorization: 'Bearer stranger' };
  const joined = (facilityId, staffId, headers, e, body) => call('/api/learnupon/staff-joined', {
    headers, e, body: body !== undefined ? body : JSON.stringify({ facility_id: facilityId, staff_id: staffId }),
  });
  portal.users.length = 0; portal.enrollments.length = 0; portal.members.length = 0; portal.calls.length = 0; portal.mode = 'ok';
  db.invites.length = 0; db.links.length = 0;

  // Gate closed: the join stands, no learner is made, and it says so.
  let before = { invites: db.invites.length, links: db.links.length, calls: portal.calls.length };
  let r = await joined('fac-1', STAFF_EMAIL, member, OFF);
  ok(r.status === 200 && r.data.ok === true && r.data.joined === true && r.data.learner === 'gated', 'staff-joined: gate closed -> join stands, learner gated');
  ok(db.invites.length === before.invites && db.links.length === before.links && portal.calls.length === before.calls, 'staff-joined: gate closed -> nothing made, no portal call');

  // Gate open: a member of the home connects their own training.
  r = await joined('fac-1', STAFF_EMAIL, member, OPEN);
  ok(r.status === 200 && r.data.learner === 'enrolled' && /^https:\/\/title22\.app\/train\/[A-Za-z0-9_-]{32}$/.test(r.data.link), 'staff-joined: gate open -> enrolled with their own link');
  ok(db.links.length === 1 && db.links[0].learner_email === 'caregiver@example.com' && db.links[0].staff_id === STAFF_EMAIL, 'staff-joined: learner link uses the staff record email');
  ok(portal.enrollments.length === 2, 'staff-joined: enrolled in the sample courses');

  // Second run: already set up, not enrolled twice.
  r = await joined('fac-1', STAFF_EMAIL, member, OPEN);
  ok(r.status === 200 && r.data.learner === 'already_set_up', 'staff-joined again: already set up');
  ok(portal.enrollments.length === 2, 'staff-joined again: no duplicate enrollments');

  // No email on the staff record: the synthetic address is the learner.
  r = await joined('fac-1', STAFF, member, OPEN);
  ok(r.status === 200 && r.data.learner === 'enrolled', 'staff-joined: staff with no email -> enrolled');
  ok(db.links.some(l => l.staff_id === STAFF && l.learner_email === staffLearnerEmail(STAFF)), 'staff-joined: no email -> synthetic learner address');

  // Partner admin may do it with the gate closed, for a home they own.
  r = await joined('fac-1', STAFF2, owner, OFF);
  ok(r.status === 200 && r.data.learner === 'enrolled', 'staff-joined: gate closed, partner admin still connects');

  // Not a member of the home: refused, nothing made.
  before = { invites: db.invites.length, links: db.links.length };
  r = await joined('fac-1', STAFF, stranger, OPEN);
  ok(r.status === 404 && db.invites.length === before.invites && db.links.length === before.links, 'staff-joined: stranger refused, nothing made');

  // Staff from another home: refused.
  r = await joined('fac-1', OTHER_STAFF, member, OPEN);
  ok(r.status === 404, 'staff-joined: staff from another home refused');
  r = await joined('fac-2', STAFF, member, OPEN);
  ok(r.status === 404, 'staff-joined: home does not match the staff record refused');

  // Malformed ids and missing sign-in.
  r = await joined('fac-1', 'not-a-uuid', member, OPEN);
  ok(r.status === 404, 'staff-joined: malformed staff id -> 404');
  r = await joined(null, STAFF, member, OPEN, '{}');
  ok(r.status === 404, 'staff-joined: no home picked -> 404');
  r = await joined('fac-1', STAFF, { Origin: 'https://title22.app' }, OPEN);
  ok(r.status === 401, 'staff-joined: no sign-in -> 401');
  r = await call('/api/learnupon/staff-joined', { method: 'GET', headers: member, e: OPEN });
  ok(r.status === 405, 'staff-joined: GET -> 405');

  // Portal down: join stands, learner failed, link still made.
  portal.mode = 'down';
  before = db.links.length;
  r = await joined('fac-1', STAFF2, member, OPEN);
  ok(r.status === 200 && r.data.joined === true && r.data.learner === 'failed' && r.data.link, 'staff-joined: portal down -> join stands, learner failed, link made');
  ok(db.links.length === before + 1, 'staff-joined: portal down -> link still made');
  portal.mode = 'ok';

  // Enrollment not set up on the portal: learner says so.
  r = await joined('fac-1', STAFF2, member, { ...SSO, STAFF_LINKS_OPEN: 'true' });
  ok(r.status === 200 && r.data.learner === 'not_configured', 'staff-joined: no portal keys -> not configured');
}

// Pull a home's completions from the portal: who is learning what.
{
  const SSO = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret', LEARNUPON_PORTAL_URL: 'https://portal.example' };
  const KEYS = { ...SSO, LEARNUPON_API_USERNAME: 'api-user', LEARNUPON_API_PASSWORD: 'api-pass' };
  const OPEN = { ...KEYS, STAFF_LINKS_OPEN: 'true' };
  const OFF = { ...KEYS, STAFF_LINKS_OPEN: 'false' };
  const owner = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const member = { Origin: 'https://title22.app', Authorization: 'Bearer member' };
  const sync = (facilityId, headers, e, body) => call('/api/learnupon/sync-completions', {
    headers, e, body: body !== undefined ? body : JSON.stringify({ facility_id: facilityId }),
  });
  const STAFF_SYNTH = '44444444-5555-6666-7777-888888888888';
  db.active[STAFF_EMAIL] = true; db.names[STAFF_EMAIL] = 'Carol Example';
  db.staff[STAFF_SYNTH] = 'fac-1'; db.names[STAFF_SYNTH] = 'Synth Only';
  db.active[STAFF_SYNTH] = true; db.staffEmail[STAFF_SYNTH] = 'synth@example.com';
  db.links.length = 0; db.trainings.length = 0; db.trainingWrites.length = 0; db.trainingStatus = 201;
  db.catalog.length = 0;
  db.catalog.push({ id: 'c-sync-1', external_ref: '5321597', title: "Residents' Rights for ARF", credit_hours: 1, topic_hours: {}, delivery: 'self_paced', counts_toward: 'direct_care', phase: null });
  portal.enrollmentRows.length = 0; portal.users.length = 0; portal.enrollments.length = 0; portal.mode = 'ok';
  portal.enrollmentRows.push(
    { id: 9001, user_id: 601, course_id: 5321597, course_name: "Residents' Rights for ARF", email: 'caregiver@example.com', status: 'completed', date_completed: '2026-11-30T10:00:00Z', percentage_complete: 100 },
    { id: 9002, user_id: 601, course_id: 9999, course_name: 'A course with no catalog row', email: 'caregiver@example.com', status: 'completed', date_completed: '2026-11-30T11:00:00Z', percentage_complete: 100 },
    { id: 9003, user_id: 601, course_id: 5321597, course_name: "Residents' Rights for ARF", email: 'caregiver@example.com', status: 'in_progress', date_completed: null, percentage_complete: 40 },
    { id: 9005, user_id: 602, course_id: 5321597, course_name: "Residents' Rights for ARF", email: staffLearnerEmail(STAFF_EMAIL), status: 'completed', date_completed: '2026-11-29T10:00:00Z', percentage_complete: 100 },
    { id: 9006, user_id: 603, course_id: 5321597, course_name: "Residents' Rights for ARF", email: staffLearnerEmail(STAFF_SYNTH), status: 'completed', date_completed: '2026-11-28T10:00:00Z', percentage_complete: 100 },
  );
  const byId = (results, id) => results.find(x => x.staff_id === id);

  // The portal list itself: email search, near shapes, unknown address.
  let listed = await listEnrollmentsByEmail(KEYS, 'caregiver@example.com');
  ok(!listed.error && listed.enrollments.length === 3 && listed.enrollments.map(e => e.id).join() === '9001,9002,9003', 'enrollments/search by email returns that learner\'s enrollments');
  ok(listed.enrollments[0].course_id === 5321597 && listed.enrollments[0].status === 'completed' && listed.enrollments[0].date_completed === '2026-11-30T10:00:00Z', 'enrollment row carries course, status and completion date');
  listed = await listEnrollmentsByEmail(KEYS, 'gone@example.com');
  ok(!listed.error && listed.enrollments.length === 0, 'unknown address -> empty list, not a failure');

  // First run: finished courses file, in-progress is shown not filed, the
  // uncatalogued course is named not filed, and no link row was needed.
  let r = await sync('fac-1', owner, OFF);
  ok(r.status === 200 && r.data.results.length === 4, 'sync: four active staff on the home');
  const carol = byId(r.data.results, STAFF_EMAIL);
  ok(carol && carol.status === 'synced' && carol.synced === 2 && carol.already_filed === 0, 'sync: two completions filed for the emailed staff member');
  ok(carol && carol.completed.length === 2 && carol.completed.every(x => x.completed_date) && carol.matched_via === 'both', 'sync: both addresses read, dates on the filed completions');
  ok(carol && carol.in_progress.length === 1 && carol.in_progress[0].status === 'in_progress', 'sync: in-progress shown, not filed');
  ok(carol && carol.not_filed.length === 1 && /catalog/.test(carol.not_filed[0].reason), 'sync: uncatalogued completion named, not filed');
  const synth = byId(r.data.results, STAFF_SYNTH);
  ok(synth && synth.status === 'synced' && synth.synced === 1 && synth.matched_via === 'synthetic', 'sync: learner under the old made-up address still found');
  ok(byId(r.data.results, STAFF).status === 'no_email' && byId(r.data.results, STAFF2).status === 'no_email', 'sync: staff with no email skipped with a plain note');
  ok(r.data.counts.synced === 2 && r.data.counts.no_email === 2 && r.data.counts.failed === 0, 'sync: counts say two synced, two without an email');
  const filed = db.trainings.filter(t => ['learnupon:9001', 'learnupon:9005', 'learnupon:9006'].includes(t.source_ref));
  ok(filed.length === 3 && filed.every(t => t.hours === 1 && t.facility_id === 'fac-1') && filed.find(t => t.source_ref === 'learnupon:9001').staff_id === STAFF_EMAIL
    && filed.find(t => t.source_ref === 'learnupon:9006').staff_id === STAFF_SYNTH, 'sync: training rows on the right person and home, no link row needed');
  ok(!db.trainings.some(t => t.source_ref === 'learnupon:9002' || t.source_ref === 'learnupon:9003'), 'sync: uncatalogued and unfinished enrollments wrote no rows');
  ok(db.links.filter(l => l.learner_email === 'caregiver@example.com').length === 1
    && db.links.filter(l => l.learner_email === 'synth@example.com').length === 1, 'sync: a learner-link row is left behind, so the next completion files through the webhook too');

  // Second run: nothing filed twice, nothing doubled.
  const before = db.trainings.length;
  r = await sync('fac-1', owner, OFF);
  const carol2 = byId(r.data.results, STAFF_EMAIL);
  ok(r.status === 200 && carol2.synced === 0 && carol2.already_filed === 2 && byId(r.data.results, STAFF_SYNTH).already_filed === 1, 'sync again: already on record, not filed twice');
  ok(db.trainings.length === before && db.links.length === 2, 'sync again: no duplicate training rows, no duplicate link rows');

  // The gate is not the per-person link's: a home's owner may sync it
  // with the gate closed, but a non-owner still may not.
  r = await sync('fac-1', member, OFF);
  ok(r.status === 403 && db.trainings.length === before, 'sync: switch off, non-owner refused, nothing written');
  r = await sync('fac-2', member, OFF);
  ok(r.status === 200 && r.data.results.length === 1 && r.data.results[0].status === 'no_email', 'sync: switch off, a home\'s administrator still syncs their own home');
  r = await sync('fac-2', member, OPEN);
  ok(r.status === 200 && r.data.results.length === 1 && r.data.results[0].status === 'no_email', 'sync: switch on, a home\'s administrator syncs their own staff');
  r = await sync('fac-1', member, OPEN);
  ok(r.status === 404, 'sync: switch on, still refused for another home\'s staff');
  r = await sync('not-a-uuid', owner, OPEN);
  ok(r.status === 404, 'sync: malformed home -> 404');
  r = await sync(null, owner, OPEN, '{}');
  ok(r.status === 404, 'sync: no home picked -> 404');
  r = await call('/api/learnupon/sync-completions', { method: 'GET', headers: owner, e: OPEN });
  ok(r.status === 405, 'sync: GET -> 405');
  r = await sync('fac-1', { Origin: 'https://title22.app' }, OPEN);
  ok(r.status === 401, 'sync: no sign-in -> 401');

  // Portal down: the failure is per person, the rest still sync.
  portal.mode = 'down';
  r = await sync('fac-1', owner, OPEN);
  ok(r.status === 200 && byId(r.data.results, STAFF_EMAIL).status === 'failed' && byId(r.data.results, STAFF_SYNTH).status === 'failed'
    && byId(r.data.results, STAFF).status === 'no_email' && r.data.counts.failed === 2, 'sync: portal down -> failed per person, the others still reported');
  portal.mode = 'ok';

  // fileCompletion files without a link row at all — the point of the sync.
  db.links.length = 0;
  const direct = await fileCompletion({ SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'service' },
    { staffId: STAFF, facilityId: 'fac-1', learnerEmail: 'direct@example.com', courseId: 5321597, enrollmentId: 9100, completedAt: '2026-11-30T12:00:00Z', status: 'completed' });
  ok(direct.status === 'recorded' && db.trainings.some(t => t.source_ref === 'learnupon:9100' && t.staff_id === STAFF), 'fileCompletion: no link row, completion still files');
  const nocat = await fileCompletion({ SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'service' },
    { staffId: STAFF, facilityId: 'fac-1', learnerEmail: 'direct@example.com', courseId: 9999, enrollmentId: 9101, completedAt: '2026-11-30T12:00:00Z', status: 'completed' });
  ok(nocat.status === 'no_course_hours' && !db.trainings.some(t => t.source_ref === 'learnupon:9101'), 'fileCompletion: no catalog row, nothing invented');
}

// The course numbers in wrangler.toml are exactly the four the partner gave.
{
  const toml = (await import('node:fs')).readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  const m = toml.match(/^LEARNUPON_STAFF_COURSE_IDS = "([^"]*)"/m);
  // Real course IDs since Oct 28, 2026 (the practice-site IDs 3768123,3768117,
  // 3768111,3768109 were replaced when the switch to the real portal was made
  // permanent in this file); this check keeps a deploy from restoring them.
  ok(m && m[1] === '5321842,5321840,5321836,5321832', 'wrangler.toml lists the four designated sample courses');
}

// Staff logins (Caring Data shape): the administrator makes a username +
// code for one staff member; the Worker creates the auth user confirmed,
// because email confirmation is on and a client-side signUp could never
// confirm the synthesized address.
{
  const owner = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const member = { Origin: 'https://title22.app', Authorization: 'Bearer member' };
  const stranger = { Origin: 'https://title22.app', Authorization: 'Bearer stranger' };
  const upsert = (body, headers) => call('/api/staff/upsert-login', { headers: headers || owner, body: JSON.stringify(body) });
  const remove = (body, headers) => call('/api/staff/remove-login', { headers: headers || owner, body: JSON.stringify(body) });
  const loginEmail = (id) => `staff-${id}@staff.title22.app`;

  // Validation: bad username, short code, bad ids, wrong method.
  let r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'ab', code: 'secret1' });
  ok(r.status === 400 && r.data.error === 'invalid_username', 'upsert-login: 2-char username -> 400');
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'has space', code: 'secret1' });
  ok(r.status === 400 && r.data.error === 'invalid_username', 'upsert-login: username with a space -> 400');
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'daniel', code: 'short' });
  ok(r.status === 400 && r.data.error === 'invalid_code', 'upsert-login: 5-char code -> 400');
  r = await upsert({ facility_id: 'fac-1', staff_id: 'not-a-uuid', username: 'daniel', code: 'secret1' });
  ok(r.status === 400, 'upsert-login: malformed staff id -> 400');
  r = await call('/api/staff/upsert-login', { method: 'GET', headers: owner });
  ok(r.status === 405, 'upsert-login: GET -> 405');
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'daniel', code: 'secret1' }, {});
  ok(r.status === 401, 'upsert-login: no sign-in -> 401');

  // Admin-only: a caregiver member of the home, and a stranger, are refused.
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'daniel', code: 'secret1' }, member);
  ok(r.status === 404, 'upsert-login: caregiver member refused');
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'daniel', code: 'secret1' }, stranger);
  ok(r.status === 404, 'upsert-login: stranger refused');
  r = await upsert({ facility_id: 'fac-2', staff_id: OTHER_STAFF, username: 'otherone', code: 'secret1' });
  ok(r.status === 404, 'upsert-login: a home the caller does not own -> 404');
  r = await upsert({ facility_id: 'fac-1', staff_id: OTHER_STAFF, username: 'otherone', code: 'secret1' });
  ok(r.status === 404, 'upsert-login: staff from another home -> 404');

  // A username taken by another staff member — in any home — is refused.
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'takenname', code: 'secret1' });
  ok(r.status === 409 && r.data.error === 'username_taken', 'upsert-login: username taken elsewhere -> 409');

  // Create: a new login makes the auth user confirmed and stores only a hash.
  const beforeLogins = db.logins.length;
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'daniel', code: 'secret1' });
  ok(r.status === 200 && r.data.ok === true && r.data.username === 'daniel' && r.data.login_email === loginEmail(STAFF), 'upsert-login: created, deterministic login email');
  const made = db.logins.find(l => l.staff_id === STAFF);
  ok(db.logins.length === beforeLogins + 1 && made && made.facility_id === 'fac-1', 'upsert-login: login row stored for the home');
  ok(made && made.code_hash === createHash('sha256').update('secret1').digest('hex') && !JSON.stringify(made).includes('secret1'), 'upsert-login: only the hash is stored, never the code');
  const authUser = authUsers.find(u => u.email === loginEmail(STAFF));
  ok(authUser && authUser.password === 'secret1', 'upsert-login: auth user created with the code as password');
  ok(authUser && made && made.auth_user_id === authUser.id, 'upsert-login: login row points at the auth user');
  ok(db.homes.some(h => h.staff_id === STAFF && h.facility_id === 'fac-1' && h.login_id === made.id), 'upsert-login: the home is linked to the login');

  // Reset: the same staff member, a new code — the username may change, the
  // auth user is updated in place, and the attempts count clears.
  made.attempts = 3;
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'danielr', code: 'brand-new-code' });
  ok(r.status === 200 && r.data.username === 'danielr', 'upsert-login: reset returns the new username');
  ok(db.logins.filter(l => l.staff_id === STAFF).length === 1, 'upsert-login: reset does not make a second row');
  ok(authUsers.filter(u => u.email === loginEmail(STAFF)).length === 1 && authUser.password === 'brand-new-code', 'upsert-login: reset updates the same auth user');
  ok(made.attempts === 0 && made.username === 'danielr', 'upsert-login: reset clears attempts and renames');
  // A reset to a username another staff member holds is still refused.
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'takenname', code: 'brand-new-code' });
  ok(r.status === 409, 'upsert-login: reset onto a taken username -> 409');

  // Remove: the login row, the seat, and the auth user all go. Again is a
  // no-op, and a non-admin cannot remove.
  db.members.push({ facility_id: 'fac-1', user_id: authUser.id, role: 'caregiver' });
  r = await remove({ facility_id: 'fac-1', staff_id: STAFF }, member);
  ok(r.status === 404, 'remove-login: caregiver member refused');
  r = await remove({ facility_id: 'fac-1', staff_id: STAFF });
  ok(r.status === 200 && r.data.removed === true, 'remove-login: removed');
  ok(!db.logins.some(l => l.staff_id === STAFF), 'remove-login: login row gone');
  ok(!db.members.some(m => m.user_id === authUser.id), 'remove-login: seat gone');
  ok(!authUsers.some(u => u.email === loginEmail(STAFF)), 'remove-login: auth user gone');
  r = await remove({ facility_id: 'fac-1', staff_id: STAFF });
  ok(r.status === 200 && r.data.removed === false, 'remove-login: removing again is a no-op');
  r = await remove({ facility_id: 'fac-1', staff_id: STAFF2 });
  ok(r.status === 200 && r.data.removed === false, 'remove-login: staff with no login is a no-op');

  // ---- One login, several homes (migration 2026-12-12b) ----
  // login-1 (takenname) is OTHER_STAFF's login in fac-2. Link STAFF in fac-1
  // to it, as "Add existing login" does, and seat the account in both homes.
  const sharedHash = createHash('sha256').update('Secret1x').digest('hex');
  const sharedLogin = db.logins.find(l => l.id === 'login-1');
  sharedLogin.code_hash = sharedHash; sharedLogin.attempts = 0;
  authUsers.find(u => u.id === 'u-auth-other').password = 'Secret1x';
  USERS.shared = { id: 'u-auth-other', email: sharedLogin.login_email };
  const sharedTok = { Origin: 'https://title22.app', Authorization: 'Bearer shared' };
  db.homes.push({ id: 'home-added', login_id: 'login-1', staff_id: STAFF, facility_id: 'fac-1' });
  db.members.push({ facility_id: 'fac-1', user_id: 'u-auth-other', role: 'caregiver' }, { facility_id: 'fac-2', user_id: 'u-auth-other', role: 'caregiver' });

  // A home's administrator cannot reset a login that covers other homes.
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF, username: 'takenname', code: 'Another1x' });
  ok(r.status === 409 && r.data.error === 'shared_login', 'multi-home: home 1 admin cannot reset a shared login');
  r = await upsert({ facility_id: 'fac-2', staff_id: OTHER_STAFF, username: 'takenname', code: 'Another1x' }, member);
  ok(r.status === 409 && r.data.error === 'shared_login', 'multi-home: home 2 admin cannot reset it either');
  ok(authUsers.find(u => u.id === 'u-auth-other').password === 'Secret1x' && sharedLogin.code_hash === sharedHash, 'multi-home: the refused reset changed nothing');

  // The person changes their own code.
  const change = (b, h) => call('/api/staff/change-code', { headers: h || sharedTok, body: JSON.stringify(b) });
  r = await change({ old_code: 'Secret1x', new_code: 'alllowercase1' });
  ok(r.status === 400 && r.data.error === 'invalid_code', 'change-code: new code without a capital -> 400');
  r = await change({ old_code: 'Secret1x', new_code: 'Short1' });
  ok(r.status === 200, 'change-code: a 6-character code with all three kinds is allowed');
  r = await change({ old_code: 'Short1', new_code: 'Short1' });
  ok(r.status === 400 && r.data.error === 'same_code', 'change-code: same code -> 400');
  r = await change({ old_code: 'Short1', new_code: 'Brand9New' }, {});
  ok(r.status === 401, 'change-code: no sign-in -> 401');
  r = await change({ old_code: 'Short1', new_code: 'Brand9New' }, member);
  ok(r.status === 404 && r.data.error === 'no_staff_login', 'change-code: someone with no staff login -> 404');
  r = await change({ old_code: 'Wrong1xx', new_code: 'Brand9New' });
  ok(r.status === 403 && r.data.error === 'wrong_code' && sharedLogin.attempts === 1, 'change-code: wrong old code -> 403 and counts a try');
  r = await change({ old_code: 'Short1', new_code: 'Brand9New' });
  ok(r.status === 200 && r.data.ok === true, 'change-code: right old code -> 200');
  ok(authUsers.find(u => u.id === 'u-auth-other').password === 'Brand9New', 'change-code: the account password changed');
  ok(sharedLogin.code_hash === createHash('sha256').update('Brand9New').digest('hex') && sharedLogin.attempts === 0 && !JSON.stringify(sharedLogin).includes('Brand9New'), 'change-code: only the new hash is stored, tries cleared');
  sharedLogin.attempts = 5;
  r = await change({ old_code: 'Brand9New', new_code: 'Other7Code' });
  ok(r.status === 423 && r.data.error === 'locked', 'change-code: a locked login cannot change its code');
  sharedLogin.attempts = 0;

  // Home 1 lets the person go: only home 1 is affected.
  r = await remove({ facility_id: 'fac-1', staff_id: STAFF });
  ok(r.status === 200 && r.data.removed === true && r.data.still_in_other_homes === true, 'multi-home: removing from home 1 says they remain elsewhere');
  ok(db.logins.some(l => l.id === 'login-1') && authUsers.some(u => u.id === 'u-auth-other'), 'multi-home: the login and the account survive');
  ok(!db.members.some(m => m.facility_id === 'fac-1' && m.user_id === 'u-auth-other'), 'multi-home: home 1 seat gone');
  ok(db.members.some(m => m.facility_id === 'fac-2' && m.user_id === 'u-auth-other'), 'multi-home: home 2 seat kept');
  ok(db.homes.filter(h => h.login_id === 'login-1').length === 1, 'multi-home: one home left');
  // Home 2 is the last: now the login and the account go.
  r = await remove({ facility_id: 'fac-2', staff_id: OTHER_STAFF }, member);
  ok(r.status === 200 && r.data.removed === true && r.data.still_in_other_homes === false, 'multi-home: removing the last home says nobody is left');
  ok(!db.logins.some(l => l.id === 'login-1') && !authUsers.some(u => u.id === 'u-auth-other'), 'multi-home: last home gone, login and account gone');

  // A login that cannot be linked to its home is not left behind.
  db.homeInsertFails = true;
  const logsBefore = db.logins.length;
  r = await upsert({ facility_id: 'fac-1', staff_id: STAFF2, username: 'maria2', code: 'Secret1x' });
  ok(r.status === 500 && db.logins.length === logsBefore, 'upsert-login: home link failure leaves no orphan login');
  db.homeInsertFails = false;
}

// My courses + my launch: the one-sign-in flow. The learner is the staff
// record's real email — found first, created once with that same email,
// and the made-up address is never minted on this path.
{
  const KEYS = { ...env, LEARNUPON_SQSSO_SECRET: 'sso-secret',
    LEARNUPON_PORTAL_URL: 'https://portal.example', LEARNUPON_API_USERNAME: 'api-user', LEARNUPON_API_PASSWORD: 'api-pass',
    STAFF_LINKS_OPEN: 'false' };
  const STAFF_ME = '55555555-6666-7777-8888-999999999999';
  const STAFF_NEW = '66666666-7777-8888-9999-000000000000';
  USERS.me = { id: 'u-me', email: 'Me@Title22.example' };
  USERS.me2 = { id: 'u-me2', email: 'staff-22222222-3333-4444-5555-666666666666@staff.title22.app' };
  USERS.newp = { id: 'u-newp', email: 'new@example.com' };
  db.staff[STAFF_ME] = 'fac-1'; db.names[STAFF_ME] = 'Me Myself'; db.active[STAFF_ME] = true; db.staffEmail[STAFF_ME] = 'me@title22.example';
  db.staff[STAFF_NEW] = 'fac-1'; db.names[STAFF_NEW] = 'New Person'; db.active[STAFF_NEW] = true; db.staffEmail[STAFF_NEW] = 'new@example.com';
  db.members.push({ facility_id: 'fac-1', user_id: 'u-me', role: 'caregiver' });
  db.members.push({ facility_id: 'fac-1', user_id: 'u-newp', role: 'caregiver' });
  db.logins.push({ id: 'login-me2', staff_id: STAFF2, facility_id: 'fac-1', username: 'maria', code_hash: 'x', login_email: 'staff-22222222-3333-4444-5555-666666666666@staff.title22.app', auth_user_id: 'u-me2', attempts: 0 });
  db.homes.push({ id: 'home-me2', login_id: 'login-me2', staff_id: STAFF2, facility_id: 'fac-1' });
  portal.users.length = 0; portal.enrollments.length = 0; portal.enrollmentRows.length = 0; portal.mode = 'ok';
  portal.users.push({ id: 601, email: 'me@title22.example', first_name: 'Me', last_name: 'Myself' });
  portal.enrollmentRows.push(
    { id: 9201, user_id: 601, course_id: 5321832, course_name: "Residents' Rights for RCFE", email: 'me@title22.example', status: 'completed', date_completed: '2026-11-30T10:00:00Z' },
    { id: 9202, user_id: 601, course_id: 5321834, course_name: "Residents' Rights for ARF", email: 'me@title22.example', status: 'in_progress', date_completed: null },
    { id: 9203, user_id: 601, course_id: 5321840, course_name: 'Infection Control', email: 'me@title22.example', status: 'not_started', date_completed: null },
    { id: 9301, user_id: 602, course_id: 5321832, course_name: "Residents' Rights for RCFE", email: 'other@example.com', status: 'completed', date_completed: '2026-11-30T10:00:00Z' },
    { id: 9401, user_id: 603, course_id: 5321842, course_name: 'Caregiving 101', email: 'new@example.com', status: 'not_started', date_completed: null },
  );
  const me = { Origin: 'https://title22.app', Authorization: 'Bearer me' };
  const me2 = { Origin: 'https://title22.app', Authorization: 'Bearer me2' };
  const newp = { Origin: 'https://title22.app', Authorization: 'Bearer newp' };
  const stranger = { Origin: 'https://title22.app', Authorization: 'Bearer stranger' };
  const mine = (headers, e, body) => call('/api/learnupon/my-courses', { headers, e, body: JSON.stringify(body || {}) });
  const launch = (headers, e, body) => call('/api/learnupon/my-launch', { headers, e, body: JSON.stringify(body || {}) });

  // The list: the caller's own courses, in the three words, gate closed.
  let r = await mine(me, KEYS, { facility_id: 'fac-1' });
  ok(r.status === 200 && r.data.state === 'ok' && r.data.learner_email === 'me@title22.example', 'my-courses: resolved by the staff record email, gate closed');
  ok(r.data.courses.length === 3, 'my-courses: only the caller\'s three courses');
  const byCourse = Object.fromEntries(r.data.courses.map(c => [c.course_id, c]));
  ok(byCourse[5321832].label === 'Done' && byCourse[5321834].label === 'In progress' && byCourse[5321840].label === 'Not started', 'my-courses: statuses in the three words');
  ok(r.data.courses[0].state === 'in_progress' && r.data.courses[r.data.courses.length - 1].state === 'done', 'my-courses: unfinished first, done last');

  // No sign-in, not a member of the home, no record anywhere.
  r = await call('/api/learnupon/my-courses', { headers: { Origin: 'https://title22.app' }, e: KEYS, body: '{}' });
  ok(r.status === 401, 'my-courses: no sign-in -> 401');
  r = await mine(stranger, KEYS, { facility_id: 'fac-1' });
  ok(r.status === 404 && r.data.error === 'facility_not_found', 'my-courses: not a member of the home -> 404');
  r = await mine(stranger, KEYS, {});
  ok(r.status === 200 && r.data.state === 'no_staff_record' && r.data.courses.length === 0, 'my-courses: no staff record anywhere -> plain empty state');
  r = await call('/api/learnupon/my-courses', { method: 'GET', headers: me, e: KEYS });
  ok(r.status === 405, 'my-courses: GET -> 405');

  // Resolved by staff login, but the record carries no email: the made-up
  // address the training link uses, and nothing minted just by looking.
  r = await mine(me2, KEYS, { facility_id: 'fac-1' });
  ok(r.status === 200 && r.data.state === 'ok' && r.data.staff_id === STAFF2 && r.data.learner_email === `staff-${STAFF2}@learners.title22.app`.toLowerCase() && r.data.courses.length === 0, 'my-courses: staff login with no email uses the training-link address');
  ok(!portal.users.some(u => /learners\.title22\.app/.test(u.email)), 'my-courses: no made-up learner minted');

  // The launch: signed on as the same learner, straight into the course.
  r = await launch(me, KEYS, { facility_id: 'fac-1', enrollment_id: 9201 });
  ok(r.status === 200 && r.data.email === 'me@title22.example', 'my-launch: signs on as the caller\'s own learner');
  ok(r.data.url.startsWith('https://portal.example/sqsso?Email=me@title22.example&'), 'my-launch: SQSSO carries the raw real email');
  ok(r.data.url.includes('&redirect_uri=' + encodeURIComponent('/enrollments/9201')), 'my-launch: opens the tapped enrollment\'s course');
  ok(portal.users.filter(u => u.email === 'me@title22.example').length === 1, 'my-launch: the existing learner was found, not remade');
  r = await launch(me, KEYS, { facility_id: 'fac-1', enrollment_id: 9201 });
  ok(r.status === 200 && portal.users.filter(u => u.email === 'me@title22.example').length === 1, 'my-launch: launching again makes no second learner');
  r = await launch(me, KEYS, { facility_id: 'fac-1', course_id: 5321834 });
  ok(r.status === 200 && r.data.url.includes(encodeURIComponent('/enrollments/9202')), 'my-launch: by course number, lands on that enrollment');

  // Someone else's enrollment is not launchable; an absent learner is
  // created once — with the real email, and only that email.
  r = await launch(me, KEYS, { facility_id: 'fac-1', enrollment_id: 9301 });
  ok(r.status === 404 && r.data.error === 'course_not_found', 'my-launch: another learner\'s enrollment refused');
  r = await launch(newp, KEYS, { facility_id: 'fac-1', enrollment_id: 9401 });
  ok(r.status === 200 && r.data.email === 'new@example.com', 'my-launch: new learner signs on with their real email');
  const made = portal.users.filter(u => u.email === 'new@example.com');
  ok(made.length === 1 && made[0].first_name === 'New', 'my-launch: absent learner created once, named from the staff record');
  ok(!portal.users.some(u => /learners\.title22\.app/.test(u.email)), 'my-launch: no made-up learner minted, ever');
  r = await launch(me2, KEYS, { facility_id: 'fac-1', enrollment_id: 9201 });
  ok(r.status === 404 && r.data.error === 'course_not_found', 'my-launch: no email on file -> someone else\'s enrollment still refused, nothing minted');
  ok(!portal.users.some(u => /learners\.title22\.app/.test(u.email)), 'my-launch: still no made-up learner');
}

// My courses gate + my samples: paid courses pause when the home's
// training entitlement ends and return when it comes back; samples and
// finished courses never pause. The entitlement belongs to the home's
// OWNER (facilities.user_id), resolved live on every call.
{
const KEYS = { ...env, LEARNUPON_SQSSO_SECRET: 'sqsso-secret',
    LEARNUPON_PORTAL_URL: 'https://portal.example', LEARNUPON_API_USERNAME: 'api-user', LEARNUPON_API_PASSWORD: 'api-pass',
    STAFF_LINKS_OPEN: 'false', LEARNUPON_STAFF_COURSE_IDS: '5321842,5321840,5321836,5321832' };
  const DAY = 86400e3;
  const future = new Date(Date.now() + 30 * DAY).toISOString();
  const past = new Date(Date.now() - 30 * DAY).toISOString();
  Object.assign(db.facilities, { 'fac-3': 'u-o-lapsed', 'fac-4': 'u-o-refund', 'fac-5': 'u-o-tina', 'fac-6': 'u-o-trial', 'fac-7': 'u-o-free' });
  Object.assign(db.profiles, {
    // Trial ran out: plan derives to free, flag off.
    'u-o-lapsed': { title22_plan: 'trial', title22_trial_ends_at: past, title22_plan_expires_at: null, title22_training_included: false },
    // Package refunded: the tracking plan stays 'lite' and the $9
    // records-only row is dated and active — only the explicit false
    // on the flag says training is off.
    'u-o-refund': { title22_plan: 'lite', title22_trial_ends_at: null, title22_plan_expires_at: null, title22_training_included: false, title22_package: null },
    // Tina's shape: free plan, the $20 add-on stamped the flag on.
    'u-o-tina': { title22_plan: 'free', title22_trial_ends_at: null, title22_plan_expires_at: null, title22_training_included: true },
    // A live 90-day trial: the flag is never stamped for a trial.
    'u-o-trial': { title22_plan: 'trial', title22_trial_ends_at: future, title22_plan_expires_at: null, title22_training_included: false },
    'u-o-free': { title22_plan: 'free', title22_trial_ends_at: null, title22_plan_expires_at: null, title22_training_included: false },
  });
  db.subscriptions.push({ user_id: 'u-o-refund', plan: 'lite', status: 'active', current_period_end: future });
  const G = [
    ['lapsed', 'fac-3', 'aaaaaaa1-1111-2222-3333-444444444444'],
    ['refund', 'fac-4', 'aaaaaaa2-1111-2222-3333-444444444444'],
    ['tina', 'fac-5', 'aaaaaaa3-1111-2222-3333-444444444444'],
    ['trial', 'fac-6', 'aaaaaaa4-1111-2222-3333-444444444444'],
    ['free', 'fac-7', 'aaaaaaa5-1111-2222-3333-444444444444'],
  ];
  for (const [tag, fac, sid] of G) {
    const email = tag + '@gate.example';
    USERS['g-' + tag] = { id: 'u-g-' + tag, email };
    db.staff[sid] = fac; db.names[sid] = 'Gate ' + tag; db.active[sid] = true; db.staffEmail[sid] = email;
    db.members.push({ facility_id: fac, user_id: 'u-g-' + tag, role: 'caregiver' });
    portal.users.push({ id: 810 + portal.users.length, email, first_name: 'Gate', last_name: tag });
  }
  const uidOf = (email) => portal.users.find(u => u.email === email).id;
  portal.enrollmentRows.push(
    { id: 9501, user_id: uidOf('lapsed@gate.example'), course_id: 777001, course_name: 'Paid Course A', email: 'lapsed@gate.example', status: 'in_progress', date_completed: null },
    { id: 9502, user_id: uidOf('lapsed@gate.example'), course_id: 777002, course_name: 'Paid Course B', email: 'lapsed@gate.example', status: 'completed', date_completed: '2026-11-01T10:00:00Z' },
    { id: 9503, user_id: uidOf('lapsed@gate.example'), course_id: 5321840, course_name: 'Infection Control', email: 'lapsed@gate.example', status: 'not_started', date_completed: null },
    { id: 9504, user_id: uidOf('refund@gate.example'), course_id: 777001, course_name: 'Paid Course A', email: 'refund@gate.example', status: 'in_progress', date_completed: null },
    { id: 9505, user_id: uidOf('tina@gate.example'), course_id: 777001, course_name: 'Paid Course A', email: 'tina@gate.example', status: 'in_progress', date_completed: null },
    { id: 9506, user_id: uidOf('trial@gate.example'), course_id: 777001, course_name: 'Paid Course A', email: 'trial@gate.example', status: 'in_progress', date_completed: null },
  );
  const hdr = (tag) => ({ Origin: 'https://title22.app', Authorization: 'Bearer g-' + tag });
  const mine = (h, body) => call('/api/learnupon/my-courses', { headers: h, e: KEYS, body: JSON.stringify(body || {}) });
  const launch = (h, body) => call('/api/learnupon/my-launch', { headers: h, e: KEYS, body: JSON.stringify(body || {}) });
  const samples = (h, body) => call('/api/learnupon/my-samples', { headers: h, e: KEYS, body: JSON.stringify(body || {}) });

  ok(deriveAccountPlan({ title22_plan: 'multi-home' }, null) === 'multi', 'gate: plan aliases fold like the app');
  ok(deriveAccountPlan({ title22_plan: 'lite', title22_plan_expires_at: past }, null) === 'free', 'gate: a paid plan past its expiry derives to free');

  let r = await mine(hdr('lapsed'), { facility_id: 'fac-3' });
  ok(r.status === 200 && r.data.training_on === false, 'gate: lapsed trial -> training_on false');
  const lc = Object.fromEntries(r.data.courses.map(c => [c.course_id, c]));
  ok(lc[777001].locked === true && lc[777001].sample === false, 'gate: unfinished paid course listed but locked — paused, not hidden, not deleted');
  ok(lc[777002].locked === false && lc[777002].state === 'done', 'gate: completed paid course stays open — a certificate is a record');
  ok(lc[5321840].sample === true && lc[5321840].locked === false, 'gate: a sample course never locks');
  r = await launch(hdr('lapsed'), { facility_id: 'fac-3', enrollment_id: 9501 });
  ok(r.status === 403 && r.data.error === 'training_not_on', 'gate: launch of a paused paid course refused, with the reason');
  r = await launch(hdr('lapsed'), { facility_id: 'fac-3', enrollment_id: 9502 });
  ok(r.status === 200 && !!r.data.url, 'gate: launch of the completed course opens while unentitled');
  r = await launch(hdr('lapsed'), { facility_id: 'fac-3', enrollment_id: 9503 });
  ok(r.status === 200 && !!r.data.url, 'gate: launch of a sample opens while unentitled');

  r = await mine(hdr('refund'), { facility_id: 'fac-4' });
  ok(r.data.training_on === false && r.data.courses[0].locked === true, 'gate: refunded package (flag written false, plan still lite) -> paused');
  r = await launch(hdr('refund'), { facility_id: 'fac-4', enrollment_id: 9504 });
  ok(r.status === 403 && r.data.error === 'training_not_on', 'gate: refunded launch refused');

  r = await launch(hdr('tina'), { facility_id: 'fac-5', enrollment_id: 9505 });
  ok(r.status === 200, 'gate: free plan + add-on flag -> paid course opens (the add-on carve-out)');
  r = await launch(hdr('trial'), { facility_id: 'fac-6', enrollment_id: 9506 });
  ok(r.status === 200, 'gate: live trial, flag never stamped -> paid course opens');

  // Restore is a live read, not a cached denial: stamp the flag and the
  // very same enrollment opens, with no re-enrollment anywhere.
  db.profiles['u-o-lapsed'].title22_training_included = true;
  r = await launch(hdr('lapsed'), { facility_id: 'fac-3', enrollment_id: 9501 });
  ok(r.status === 200 && !!r.data.url, 'gate: entitlement back on -> the same enrollment launches again');
  db.profiles['u-o-lapsed'].title22_training_included = false;

  // Samples, self-served: a plain free account reaches the promise.
  r = await samples(hdr('free'), { facility_id: 'fac-7' });
  ok(r.status === 200 && r.data.state === 'ok', 'my-samples: free account self-enrolls');
  const freeUid = uidOf('free@gate.example');
  const joined = portal.enrollments.filter(e => e.user_id === freeUid).map(e => e.course_id).sort((a, b) => a - b);
  ok(JSON.stringify(joined) === JSON.stringify([5321832, 5321836, 5321840, 5321842]), 'my-samples: exactly the four designated samples — the door cannot widen');
  ok(db.links.some(l => l.learner_email === 'free@gate.example' && l.facility_id === 'fac-7'), 'my-samples: learner link made, so a sample completion files to the staff record');
  // The portal now reports them (its own rows); they list as samples.
  [5321842, 5321840, 5321836, 5321832].forEach((cid, i) => portal.enrollmentRows.push(
    { id: 9701 + i, user_id: freeUid, course_id: cid, course_name: 'Sample ' + cid, email: 'free@gate.example', status: 'not_started', date_completed: null }));
  r = await mine(hdr('free'), { facility_id: 'fac-7' });
  ok(r.data.courses.length === 4 && r.data.courses.every(c => c.sample && !c.locked), 'my-samples: samples list as samples, unlocked, on a free account');
  r = await samples(hdr('free'), { facility_id: 'fac-7' });
  ok(r.status === 200 && r.data.state === 'ok', 'my-samples: tapping again is a no-op success (already enrolled)');
  r = await call('/api/learnupon/my-samples', { headers: { Origin: 'https://title22.app' }, e: KEYS, body: '{}' });
  ok(r.status === 401, 'my-samples: no sign-in -> 401');
  r = await samples(hdr('free'), { facility_id: 'fac-1' });
  ok(r.status === 404 && r.data.error === 'facility_not_found', 'my-samples: a home that is not theirs -> 404');
}


// ---- unrecorded: finished courses that did not reach the record ----------
{
  const owner = { Origin: 'https://title22.app', Authorization: 'Bearer owner' };
  const member = { Origin: 'https://title22.app', Authorization: 'Bearer member' };
  const unrec = (headers, body, method) => call('/api/learnupon/unrecorded', { headers, e: env, body: JSON.stringify(body), method });
  db.trainings.length = 0; db.links.length = 0;
  db.staffEmail[STAFF_EMAIL] = 'caregiver@example.com';
  db.events = [
    { enrollment_id: 7001, learner_email: 'caregiver@example.com', course_name: 'Brand New Course', training_status: 'no_course_hours' },
    { enrollment_id: 7002, learner_email: 'caregiver@example.com', course_name: 'Brand New Course', training_status: 'no_course_hours' },
    { enrollment_id: 7003, learner_email: 'caregiver@example.com', course_name: 'Filed Later', training_status: 'no_course_hours' },
    { enrollment_id: 7004, learner_email: 'somebody@else.example', course_name: 'Other Home Course', training_status: 'no_course_hours' },
    { enrollment_id: 7005, learner_email: 'caregiver@example.com', course_name: 'Unmatched One', training_status: 'no_staff_link' },
  ];
  db.trainings.push({ source_ref: 'learnupon:7003', topic_area: 'other' });
  let r = await unrec(owner, { facility_id: 'fac-1' });
  ok(r.status === 200 && r.data.count === 3, 'unrecorded: counts the finished courses that did not reach the record (filed-later and other-home ones left out)');
  ok(r.data.courses.length === 2 && r.data.courses.some(c => c.course_title === 'Brand New Course') && r.data.courses.some(c => c.course_title === 'Unmatched One'), 'unrecorded: one line per course and reason, not per person');
  ok(!JSON.stringify(r.data).includes('Carol Example') && !JSON.stringify(r.data).includes('caregiver@example.com'), 'unrecorded: no staff name or email in the answer');
  ok(r.data.courses.every(c => typeof c.reason === 'string' && c.reason.length > 10), 'unrecorded: each line says why in plain words');
  r = await unrec(member, { facility_id: 'fac-1' });
  ok(r.status === 403, 'unrecorded: a caregiver of the home is refused');
  r = await unrec({ Origin: 'https://title22.app' }, { facility_id: 'fac-1' });
  ok(r.status === 401, 'unrecorded: no sign-in -> 401');
  r = await unrec(owner, {});
  ok(r.status === 403, 'unrecorded: no home -> refused');
  r = await call('/api/learnupon/unrecorded', { headers: owner, e: env, method: 'GET' });
  ok(r.status === 405, 'unrecorded: GET -> 405');
  db.events = [];
  r = await unrec(owner, { facility_id: 'fac-1' });
  ok(r.status === 200 && r.data.count === 0 && r.data.courses.length === 0, 'unrecorded: nothing to report -> count 0');
}


insertStatus = 201;
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
