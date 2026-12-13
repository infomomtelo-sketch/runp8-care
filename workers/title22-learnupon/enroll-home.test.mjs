// node workers/title22-learnupon/enroll-home.test.mjs
// Enrolling a paid home for Staff Training (2026-12-13). No network: an
// in-memory stand-in for the database and for the email Worker.
import { enrollHome } from './enroll-home.js';
import { emailTemplate } from '../title22-email/index.js';

let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const resp = (body, status = 200) => ({ ok: status < 300, status, json: async () => body });

const OWNER = '11111111-1111-1111-1111-111111111111';
const ADMIN = '22222222-2222-2222-2222-222222222222';
const ADMIN2 = '33333333-3333-3333-3333-333333333333';
function world() {
  const w = {
    facilities: [
      { id: 'f1', name: 'Sunny RCFE', user_id: OWNER, is_demo: false },
      { id: 'fd', name: 'Sunrise Demo Home (Sample)', user_id: OWNER, is_demo: true },
      { id: 'fs', name: 'Oak (Sample)', user_id: OWNER, is_demo: false },
    ],
    members: [{ facility_id: 'f1', user_id: ADMIN, role: 'administrator' }, { facility_id: 'f1', user_id: ADMIN2, role: 'administrator' },
              { facility_id: 'f1', user_id: 'ignored', role: 'caregiver' }],
    homes: [], sent: [], emailMode: 'ok', writeStatus: 201,
  };
  w.deps = {
    rest: async (env, path, init = {}) => {
      const method = init.method || 'GET';
      if (path.startsWith('facilities?')) { const id = /id=eq\.([^&]+)/.exec(path)[1]; return resp(w.facilities.filter(f => f.id === decodeURIComponent(id))); }
      if (path.startsWith('title22_training_homes?facility_id=eq.')) { const id = /facility_id=eq\.([^&]+)/.exec(path)[1]; return resp(w.homes.filter(h => h.facility_id === id)); }
      if (path.startsWith('title22_training_homes') && method === 'POST') { if (w.writeStatus >= 300) return resp({}, w.writeStatus); w.homes.push(JSON.parse(init.body)); return resp({}, 201); }
      if (path.startsWith('facility_members?')) return resp(w.members.filter(m => m.role === 'administrator' && path.includes('facility_id=eq.' + m.facility_id)).map(m => ({ user_id: m.user_id })));
      return resp([], 404);
    },
    email: async (env, payload) => { w.sent.push(payload); return w.emailMode === 'ok' ? { ok: true } : { ok: false, status: 502 }; },
  };
  return w;
}
const env = {};

{ // first enrollment
  const w = world();
  const r = await enrollHome(env, w.deps, { facilityId: 'f1', actorId: 'actor-1' });
  ok(r.ok && !r.already && r.recipients === 3 && r.emailed === 3 && r.failed === 0, 'first enroll: owner + 2 administrators told (caregiver not)');
  ok(w.homes.length === 1 && w.homes[0].facility_id === 'f1' && w.homes[0].owner_id === OWNER && w.homes[0].enrolled_by === 'actor-1', 'the home is recorded with its owner and who enrolled it');
  ok(w.sent.every(p => p.template === 'training_home_ready' && p.home_name === 'Sunny RCFE' && p.user_id), 'every email names the home and a recipient by user id');
  ok(new Set(w.sent.map(p => p.dedupe_key)).size === 3, 'one dedupe key per recipient');
  ok(!JSON.stringify(w.sent).includes('@'), 'no email address or staff name is passed around');
}
{ // second press: nothing happens twice
  const w = world();
  await enrollHome(env, w.deps, { facilityId: 'f1', actorId: 'a' });
  const sentBefore = w.sent.length;
  const r = await enrollHome(env, w.deps, { facilityId: 'f1', actorId: 'a' });
  ok(r.ok && r.already && r.emailed === 0 && w.sent.length === sentBefore && w.homes.length === 1, 'a second press changes and sends nothing');
  const r2 = await enrollHome(env, w.deps, { facilityId: 'f1', actorId: 'a', resend: true });
  ok(r2.ok && r2.already && r2.emailed === 3 && w.homes.length === 1, 'resend emails again without a second row');
  ok(w.sent.slice(0, 3).map(p => p.dedupe_key).join() === w.sent.slice(3).map(p => p.dedupe_key).join(), 'resend reuses the keys, so the email Worker will not send the same mail twice');
}
{ // refusals
  const w = world();
  ok((await enrollHome(env, w.deps, { facilityId: 'nope', actorId: 'a' })).error === 'no_home', 'unknown home is refused');
  ok((await enrollHome(env, w.deps, { facilityId: 'fd', actorId: 'a' })).error === 'sample_home', 'a demo home is refused');
  ok((await enrollHome(env, w.deps, { facilityId: 'fs', actorId: 'a' })).error === 'sample_home', 'a home named (Sample) is refused');
  ok((await enrollHome(env, w.deps, { facilityId: "f1'; drop", actorId: 'a' })).error === 'bad_facility', 'an unsafe id is refused before any query');
  ok(w.homes.length === 0 && w.sent.length === 0, 'refusals write and send nothing');
}
{ // failures
  const w = world(); w.writeStatus = 500;
  const r = await enrollHome(env, w.deps, { facilityId: 'f1', actorId: 'a' });
  ok(!r.ok && r.error === 'could_not_record' && w.sent.length === 0, 'a failed write sends no email');
  const w2 = world(); w2.emailMode = 'down';
  const r2 = await enrollHome(env, w2.deps, { facilityId: 'f1', actorId: 'a' });
  ok(r2.ok && r2.emailed === 0 && r2.failed === 3 && w2.homes.length === 1, 'emails down: the home is still enrolled and the failures are counted');
}
{ // the email text
  const e = emailTemplate('training_home_ready', { home_name: 'Sunny <b>RCFE</b>' });
  ok(e && /Staff training is ready for Sunny/.test(e.subject), 'subject names the home');
  ok(e && !/<b>RCFE/.test(e.html) && /&lt;b&gt;RCFE/.test(e.html), 'the home name is escaped');
  ok(e && /send each person their training link/.test(e.html), 'says where to send the links');
  ok(e && /does not decide whether any requirement is met/.test(e.html) && !/(complian|DSS|inspect)/i.test(e.html.replace('does not decide whether any requirement is met','')), 'states no requirement');
}
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
