// Tests for the automatic training flow (auto-training.js) and the email
// templates that go with it. No network: an in-memory stand-in for the database.
import { runOwner, endAccount, startAccount, wantedFor, validRealEmail, enrolledFromSteps, MAX_ATTEMPTS } from './auto-training.js';
import { BUNDLES } from './bundles.js';
import email from '../title22-email/index.js';
import { readFileSync } from 'node:fs';

let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const resp = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

const OWNER = '11111111-1111-1111-1111-111111111111';
function world() {
  const w = {
    accounts: [{ owner_id: OWNER, state: 'active' }],
    profile: { id: OWNER, title22_training_included: true },
    facilities: [
      { id: 'f1', user_id: OWNER, name: 'Sunny RCFE', facility_type: 'RCFE', training_bundle: null, is_demo: false },
      { id: 'f2', user_id: OWNER, name: 'Oak ARF', facility_type: 'ARF', training_bundle: null, is_demo: false },
      { id: 'fd', user_id: OWNER, name: 'Sunrise Demo Home (Sample)', facility_type: 'RCFE', is_demo: true },
    ],
    staff: [
      { id: 's1', facility_id: 'f1', full_name: 'Ana Lopez', email: 'ana@example.com', active: true },
      { id: 's2', facility_id: 'f1', full_name: 'Ben Kim', email: '', active: true },
      { id: 's3', facility_id: 'f2', full_name: 'Cy Wu', email: 'cy@example.com', active: true },
      { id: 's4', facility_id: 'fd', full_name: 'Demo Person', email: 'd@example.com', active: true },
      { id: 's5', facility_id: 'f1', full_name: 'Old Hand', email: 'old@example.com', active: false },
    ],
    assignments: [], emails: [], enrollCalls: [], invites: 0, enrollMode: 'ok',
  };
  const deps = {
    sampleIds: () => [5321842, 5321840, 5321836, 5321832],
    splitName: (n) => ({ first: n.split(' ')[0], last: n.split(' ').slice(1).join(' ') }),
    makeInvite: async (staffId, fid, uid, name, mail) => { w.invites++; return { inv: { staff_id: staffId, mail }, link: 'https://title22.app/train/tok' + w.invites }; },
    enroll: async (env, inv, ids) => {
      w.enrollCalls.push({ staff: inv.staff_id, ids });
      if (w.enrollMode === 'fail') return { status: 'failed', note: 'boom', steps: [] };
      return { status: 'ready', steps: ids.map(id => ({ step: 'enrollment ' + id, http: 200 })) };
    },
    email: async (env, p) => { if (w.emails.some(e => e.dedupe_key === p.dedupe_key)) return { ok: true, skipped: true }; w.emails.push(p); return { ok: true }; },
    rest: async (env, path, init = {}) => {
      const method = init.method || 'GET';
      const [table, q = ''] = path.split('?');
      const body = init.body ? JSON.parse(init.body) : null;
      if (table === 'title22_training_accounts') {
        if (method === 'GET') return resp(w.accounts.filter(a => q.includes(a.owner_id) || q.includes('state=eq.active')));
        if (method === 'POST') { const i = w.accounts.findIndex(a => a.owner_id === body.owner_id); if (i >= 0) w.accounts[i] = { ...w.accounts[i], ...body }; else w.accounts.push(body); return resp([], 201); }
        if (method === 'PATCH') {
          const a = w.accounts.find(x => q.includes(x.owner_id)); if (!a) return resp([]);
          if (q.includes('state=eq.active') && a.state !== 'active') return resp([]);
          Object.assign(a, body); return resp([a]);
        }
      }
      if (table === 'profiles') return resp([w.profile]);
      if (table === 'facilities') return resp(w.facilities);
      if (table === 'staff') { const m = /facility_id=in\.\(([^)]*)\)/.exec(q); const ids = m ? m[1].split(',') : []; return resp(w.staff.filter(s => s.active && ids.includes(s.facility_id))); }
      if (table === 'title22_training_assignments') {
        if (method === 'GET') return resp(w.assignments);
        const i = w.assignments.findIndex(a => a.staff_id === body.staff_id); if (i >= 0) w.assignments[i] = { ...w.assignments[i], ...body }; else w.assignments.push(body); return resp([], 201);
      }
      return resp([]);
    },
  };
  return { w, deps };
}

// ---- pure helpers
ok(validRealEmail('A@B.com') === 'a@b.com', 'a real email is accepted and lowercased');
ok(validRealEmail('staff-1@learners.title22.app') === null && validRealEmail('') === null && validRealEmail('nope') === null, 'made-up learner address, blank and malformed are refused');
const rc = wantedFor({ facility_type: 'RCFE' }, [5321842, 5321832]);
ok(rc.bundle === 'rcfe1' && rc.courseIds.includes(5321832) && BUNDLES.rcfe1.courses.every(id => rc.courseIds.includes(id)), 'RCFE gets RCFE Annual Training #1 and the samples');
const ac = wantedFor({ facility_type: 'ARF' }, [5321842, 5321832]);
ok(ac.needsChoice && ac.bundle === null && ac.courseIds.includes(5321834) && !ac.courseIds.includes(5321832) && ac.courseIds.length === 2, 'ARF without a choice: samples only, Residents\' Rights for ARF in place of RCFE');
const a8 = wantedFor({ facility_type: 'ARF', training_bundle: 'arf8' }, [5321842]);
const a12 = wantedFor({ facility_type: 'ARF', training_bundle: 'arf12' }, [5321842]);
ok(!a8.needsChoice && BUNDLES.arf8.courses.every(id => a8.courseIds.includes(id)) && BUNDLES.arf12.courses.every(id => a12.courseIds.includes(id)), 'ARF with a chosen length gets that bundle');
ok(JSON.stringify(enrolledFromSteps([{ step: 'enrollment 5', http: 200 }, { step: 'enrollment 6', http: 422, says: 'already enrolled' }, { step: 'enrollment 7', http: 404 }, { step: 'user', http: 200 }])) === '[5,6]', 'only confirmed or already-enrolled courses count');

// ---- a full run
{
  const { w, deps } = world();
  const r = await runOwner({}, deps, OWNER);
  ok(r.staff === 3 && w.enrollCalls.length === 3, 'active staff of real homes only: the demo home and the inactive person are left out');
  const trainee = w.emails.filter(e => e.template === 'staff_training_assigned');
  ok(trainee.length === 1 && trainee[0].email === 'ana@example.com', 'only the RCFE person with a real address is emailed (ARF waits for a length choice; no-email person is not emailed)');
  ok(trainee[0].courses.length === 4 + BUNDLES.rcfe1.courses.length && !JSON.stringify(trainee[0]).includes('learners.title22.app'), 'the email lists exactly the courses enrolled, and never the made-up address');
  const sub = w.emails.find(e => e.template === 'training_subscriber_summary');
  ok(sub && sub.no_email.includes('Ben Kim') && sub.needs_choice.includes('Oak ARF') && sub.assigned.length === 1, 'the subscriber is told who was assigned, who has no email, and which ARF home must choose');
  const cy = w.assignments.find(a => a.staff_id === 's3');
  ok(cy && cy.status === 'needs_choice' && cy.enrolled_ids.length === 4 && cy.enrolled_ids.includes(5321834), 'the ARF person is enrolled in the samples only until the home chooses');

  // second run changes nothing
  const before = w.emails.length, enrollBefore = w.enrollCalls.length;
  await runOwner({}, deps, OWNER);
  ok(w.emails.filter(e => e.template === 'staff_training_assigned').length === 1, 'a second run sends no duplicate trainee email');
  ok(w.enrollCalls.length === enrollBefore, 'a second run enrolls nobody again');

  // ARF home chooses 8 hours
  w.facilities[1].training_bundle = 'arf8';
  const r3 = await runOwner({}, deps, OWNER);
  const cy2 = w.assignments.find(a => a.staff_id === 's3');
  ok(cy2.status === 'enrolled' && BUNDLES.arf8.courses.every(id => cy2.enrolled_ids.includes(id)), 'choosing 8 hours enrolls the ARF person in that bundle');
  ok(w.emails.some(e => e.template === 'staff_training_assigned' && e.email === 'cy@example.com'), 'and they get their email');

  // staff added later
  w.staff.push({ id: 's6', facility_id: 'f1', full_name: 'New Hire', email: 'new@example.com', active: true });
  await runOwner({}, deps, OWNER);
  ok(w.emails.some(e => e.email === 'new@example.com'), 'a staff member added later is picked up and emailed');
}

// ---- failure and retry
{
  const { w, deps } = world();
  w.enrollMode = 'fail';
  const r = await runOwner({}, deps, OWNER);
  ok(r.failed === 3 && !w.emails.some(e => e.template === 'staff_training_assigned'), 'a refused enrollment sends no trainee email');
  ok(w.assignments.every(a => a.status === 'failed' && a.attempts === 1), 'failures are recorded with an attempt count');
  w.enrollMode = 'ok';
  const r2 = await runOwner({}, deps, OWNER);
  ok(r2.failed === 0 && w.emails.some(e => e.email === 'ana@example.com'), 'the next run retries and succeeds');
  const { w: w2, deps: d2 } = world();
  w2.enrollMode = 'fail';
  for (let i = 0; i < MAX_ATTEMPTS; i++) await runOwner({}, d2, OWNER, { quiet: true });
  const calls = w2.enrollCalls.length;
  await runOwner({}, d2, OWNER, { quiet: true });
  ok(w2.enrollCalls.length === calls, 'after the attempt limit the automatic runs stop');
  w2.enrollMode = 'ok';
  await runOwner({}, d2, OWNER, { force: true });
  ok(w2.assignments.find(a => a.staff_id === 's1').status === 'enrolled', 'the owner\'s Retry (force) works after the limit');
}

// ---- cancel and refund
{
  const { w, deps } = world();
  w.profile.title22_training_included = false;
  const r = await runOwner({}, deps, OWNER);
  ok(r.skipped === 'training_off' && w.enrollCalls.length === 0 && w.accounts[0].state === 'ended', 'a refunded account (flag off) enrolls nobody and is marked ended');
  ok(w.emails.filter(e => e.template === 'training_owner_note').length === 1, 'the owner is told once');
  const again = await endAccount({}, deps, OWNER, 'cancelled');
  ok(again === false && w.emails.filter(e => e.template === 'training_owner_note').length === 1, 'ending twice does not email twice');
  const w3 = world();
  await runOwner({}, w3.deps, OWNER);
  const n = w3.w.enrollCalls.length;
  await endAccount({}, w3.deps, OWNER, 'cancelled');
  w3.w.staff.push({ id: 's9', facility_id: 'f1', full_name: 'Late', email: 'late@example.com', active: true });
  const r4 = await runOwner({}, w3.deps, OWNER);
  ok(r4.skipped === 'not_active' && w3.w.enrollCalls.length === n, 'after cancel, staff added later are not enrolled; assigned courses are untouched');
  await startAccount({}, w3.deps, OWNER, { source: 'package' });
  ok(w3.w.accounts[0].state === 'active', 'a new payment restarts the account');
}

// ---- email templates render, escape, and refuse made-up addresses
{
  const env = { RESEND_API_KEY: 'k', EMAIL_FROM: 'a@b.c', EMAIL_SERVICE_SECRET: 's', SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_KEY: 'k', SIGNUP_NOTIFY_TO: 'owner@example.com' };
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('api.resend.com')) { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ id: 'r1' }), { status: 200 }); }
    if (u.includes('/rest/v1/title22_email_log')) return new Response(JSON.stringify([{ id: 1 }]), { status: 201 });
    if (u.includes('/auth/v1/admin/users/')) return new Response(JSON.stringify({ id: OWNER, email: 'sub@example.com' }), { status: 200 });
    return new Response('[]', { status: 200 });
  };
  const call = (body) => email.fetch(new Request('https://e/notify-training', { method: 'POST', headers: { 'X-Title22-Service-Secret': 's' }, body: JSON.stringify(body) }), env);
  let res = await call({ template: 'staff_training_assigned', email: 'x@learners.title22.app', dedupe_key: 'k1', home_name: 'H', courses: ['A'], link: 'https://title22.app/train/t' });
  ok(res.status === 422, 'the email route refuses a made-up learner address');
  res = await call({ template: 'staff_training_assigned', email: 'x@example.com', dedupe_key: 'k2', first_name: '<b>Eve</b>', home_name: '<script>x</script>', courses: ['Course <i>1</i>'], link: 'https://title22.app/train/t' });
  const html = (sent.slice(-1)[0] || {}).html || '';
  ok(res.status === 200 && html.includes('https://title22.app/train/t') && !html.includes('<script>') && !html.includes('<b>Eve') && html.includes('Course &lt;i&gt;1'), 'trainee email shows the link and escapes names, home and courses');
  res = await fetch2();
  async function fetch2() { return email.fetch(new Request('https://e/notify-training', { method: 'POST', headers: { 'X-Title22-Service-Secret': 'wrong' }, body: '{}' }), env); }
  ok(res.status === 401, 'wrong service secret is refused');
  await call({ template: 'training_owner_note', dedupe_key: 'k3', subject: 'Sold', lines: ['a <b>'] });
  ok(sent.slice(-1)[0].to[0] === 'owner@example.com' && sent.slice(-1)[0].html.includes('a &lt;b&gt;'), 'owner note goes to the owner address and escapes');
  await call({ template: 'training_subscriber_summary', user_id: OWNER, dedupe_key: 'k4', assigned: [{ name: 'Ana', home: 'H', courses: ['C'] }], no_email: ['Ben'], failed: 1, needs_choice: ['Oak ARF'] });
  const s = sent.slice(-1)[0];
  ok(s.to[0] === 'sub@example.com' && /Ben/.test(s.html) && /Oak ARF/.test(s.html) && /Training/.test(s.html), 'subscriber summary names who has no email and which home must choose');
  globalThis.fetch = realFetch;
}

// ---- the public /health route no longer leaks learner detail
{
  const src = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const m = /function lastStaffJoin[\s\S]*?\n}\n/.exec(src);
  ok(m && !/steps|courses|learner|notes/.test(m[0].replace(/\/\/.*$/gm, '')), 'lastStaffJoin returns no steps, courses or learner fields');
}

console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
