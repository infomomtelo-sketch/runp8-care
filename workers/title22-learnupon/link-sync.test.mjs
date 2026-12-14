// The training link opens a paid home's bundle, and finished courses reach the
// record on the cron with nobody pressing anything. No network, no database.
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import worker, { syncCompletionsRun, SYNC_LEARNERS_PER_RUN } from './index.js';
import { BUNDLES, COURSE_HOURS } from './bundles.js';

const env = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'k', LEARNUPON_SQSSO_SECRET: 's',
  LEARNUPON_PORTAL_URL: 'https://portal.example', LEARNUPON_API_USERNAME: 'u', LEARNUPON_API_PASSWORD: 'p',
  LEARNUPON_STAFF_COURSE_IDS: '5321842,5321840,5321836,5321832' };
let paid, home, held, enrolled, links, trainings, active;
const ST = '11111111-1111-1111-1111-111111111111';
const ADDR = `staff-${ST}@learners.title22.app`;
const catalog = Object.entries(COURSE_HOURS).map(([id, h]) => ({ id: 'c' + id, external_ref: id, title: 't' + id, credit_hours: h, topic_hours: {} }));
const reply = (d, status = 200) => new Response(status === 204 ? null : JSON.stringify(d), { status });
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url), q = u.searchParams, p = u.pathname.split('/').pop();
  if (u.pathname.endsWith('/auth/v1/user')) return reply({ id: 'au', email: 'staff-' + ST + '@staff.title22.app' });
  if (p === 'staff_logins') return reply([{ id: 'log-1' }]);
  if (p === 'staff_login_homes') return reply([{ login_id: 'log-1', staff_id: ST, facility_id: 'fac-1' }]);
  if (p === 'staff') return reply([{ id: ST, facility_id: 'fac-1', full_name: 'Ana Cruz', email: null, active }]);
  if (u.host === 'portal.example') {
    if (u.pathname.endsWith('/users/search')) return reply({ user: [{ id: 7 }] });
    if (u.pathname.endsWith('/enrollments/search')) return reply({ enrollments: held[q.get('email')] || [] });
    if (p === 'enrollments') { enrolled.push(JSON.parse(init.body).Enrollment.course_id); return reply({}); }
    return reply({}, 404);
  }
  if (p === 'learnupon_staff_invites') return init.method === 'PATCH' ? reply(null, 204)
    : reply([{ learner_email: 'a@x.example', facility_id: 'fac-1', expires_at: '2099-01-01', revoked_at: null, use_count: 0 }]);
  if (p === 'facilities') return reply([home]);
  if (p === 'profiles') return reply([{ title22_training_included: paid }]);
  if (p === 'learnupon_events') return reply({}, 201);
  if (p === 'learnupon_learner_links') return reply(links);
  if (p === 'title22_course_catalog') {
    if (q.get('external_ref') === 'not.is.null') return reply(catalog);
    return reply(catalog.filter(c => 'eq.' + c.external_ref === q.get('external_ref')));
  }
  if (p === 'staff_trainings') {
    if (init.method === 'POST') { trainings.push(...JSON.parse(init.body)); return reply({}, 201); }
    return reply(q.get('source_ref').startsWith('like.') ? trainings : trainings.filter(t => q.get('source_ref').includes(`"${t.source_ref}"`)));
  }
  throw new Error('unexpected ' + url);
};
const reset = () => { paid = true; home = { id: 'fac-1', user_id: 'o', name: 'Oak', facility_type: 'rcfe' }; held = {}; enrolled = []; links = []; trainings = []; active = true; };
const tap = async () => { const r = await worker.fetch(new Request('https://w.example/t/' + 'a'.repeat(32), { method: 'POST' }), env); assert.equal(r.status, 303); };
const samples = [5321842, 5321840, 5321836, 5321832];
const sorted = (a) => [...a].sort();
const check = async (name, f) => { reset(); await f(); console.log('ok  ', name); };

await check('paid RCFE: the link opens the bundle and the samples', async () => {
  await tap(); assert.deepEqual(sorted(enrolled), sorted([...samples, ...BUNDLES.rcfe1.courses]));
});
await check('not paid: samples only', async () => { paid = false; await tap(); assert.deepEqual(sorted(enrolled), sorted(samples)); });
await check('sample home: samples only', async () => { home.name = 'Oak (Sample)'; await tap(); assert.deepEqual(sorted(enrolled), sorted(samples)); });
await check('ARF with 8 hours chosen', async () => {
  home.facility_type = 'arf'; home.training_bundle = 'arf8'; await tap();
  assert.deepEqual(sorted(enrolled), sorted([5321842, 5321840, 5321836, 5321834, ...BUNDLES.arf8.courses]));
});
await check('courses already held are not asked for again', async () => {
  held['a@x.example'] = [...samples, ...BUNDLES.rcfe1.courses.slice(1)].map((c, i) => ({ id: i + 1, course_id: c }));
  await tap(); assert.deepEqual(enrolled, [BUNDLES.rcfe1.courses[0]]);
  enrolled = []; held['a@x.example'].push({ id: 99, course_id: BUNDLES.rcfe1.courses[0] });
  await tap(); assert.deepEqual(enrolled, []);
});
const open = async () => { const r = await worker.fetch(new Request('https://w.example/api/learnupon/my-courses', { method: 'POST', headers: { Authorization: 'Bearer t', Origin: 'https://title22.app' }, body: JSON.stringify({ facility_id: 'fac-1' }) }), env); assert.equal(r.status, 200); return r.json(); };
await check('staff sign-in, paid home, no email: the bundle is added', async () => {
  const d = await open(); assert.equal(d.state, 'ok'); assert.equal(d.learner_email, ADDR);
  assert.deepEqual(sorted(enrolled), sorted([...samples, ...BUNDLES.rcfe1.courses]));
});
await check('staff sign-in: nothing added for an unpaid home or an inactive person', async () => {
  paid = false; await open(); paid = true; active = false; await open(); assert.deepEqual(enrolled, []);
});
await check('staff sign-in shows the recorded hours', async () => {
  held[ADDR] = [...samples, ...BUNDLES.rcfe1.courses].map((c, i) => ({ id: i + 1, course_id: c, status: 'completed' }));
  trainings = [{ source_ref: 'learnupon:5', hours: 1 }, { source_ref: 'learnupon:5', hours: 2 }];
  const d = await open(); assert.deepEqual(enrolled, []); assert.equal(d.courses.find(c => c.enrollment_id === 5).hours, 3);
});
await check('a finished course is filed once; unfinished and sample courses are not', async () => {
  links = [{ learner_email: 'a@x.example', staff_id: 'st', facility_id: 'fac-1', created_at: '2026-12-01T00:00:00Z' }];
  const done = (id, course_id, status = 'completed') => ({ id, course_id, status, date_completed: '2026-12-10T20:00:00Z' });
  held['a@x.example'] = [done(1, 5321501), done(2, 5321840), done(3, 5321489, 'in_progress')];
  assert.equal((await syncCompletionsRun(env)).filed, 1);
  assert.equal(trainings[0].hours, 0.5); assert.equal(trainings[0].staff_id, 'st'); assert.equal(trainings[0].source_ref, 'learnupon:1');
  assert.equal((await syncCompletionsRun(env)).filed, 0);
});
await check('learners take turns', async () => {
  links = Array.from({ length: SYNC_LEARNERS_PER_RUN + 2 }, (_, i) => ({ learner_email: `l${i}@x.example`, staff_id: 's' + i, facility_id: 'f', created_at: '2026-12-01' }));
  assert.equal((await syncCompletionsRun(env, 0)).learners, SYNC_LEARNERS_PER_RUN);
  assert.equal((await syncCompletionsRun(env, 900000)).learners, 2);
});
await check('the hours file matches the bundle list', async () => {
  const sql = readFileSync(new URL('../../migrations/2026-12-14_title22_bundle_course_hours.sql', import.meta.url), 'utf8');
  const rows = [...sql.matchAll(/^    \('.*', ([\d.]+), '.*', '(\d+)'\)/gm)];
  assert.equal(rows.length, Object.keys(COURSE_HOURS).length);
  for (const [, h, id] of rows) assert.equal(Number(h), COURSE_HOURS[id], id);
});
console.log('\nall passed');
