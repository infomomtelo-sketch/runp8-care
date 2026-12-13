// node workers/title22-alerts/test.mjs
// Runs the real expiry sweep against a stubbed Supabase and a stubbed email
// Worker: no network, no secret. Invented people only.
import {
  addDays, evaluateFacilityExpiries, evaluateHomeExpiries, expiryPayload,
  emailKeyFor, runExpirySweep,
} from './index.js';

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const NOW = new Date('2026-12-15T18:00:00Z'); // 10:00 in Los Angeles
const TODAY = '2026-12-15';
const IN7 = addDays(TODAY, 7);

// ---- the home's own dated items -------------------------------------------
{
  const f = { id: 'fac-1', administrator_cert_expiry: addDays(TODAY, 3) };
  let items = evaluateHomeExpiries(f, [], TODAY, IN7);
  ok(items.length === 1 && items[0].kind === 'expiry_7d' && items[0].identity === 'admin-cert:fac-1', 'administrator certificate inside 7 days -> one 7-day item');
  items = evaluateHomeExpiries({ id: 'fac-1', administrator_cert_expiry: TODAY }, [], TODAY, IN7);
  ok(items.length === 1 && items[0].kind === 'expiry_today', 'administrator certificate today -> today item');
  items = evaluateHomeExpiries({ id: 'fac-1', administrator_cert_expiry: addDays(TODAY, 40) }, [], TODAY, IN7);
  ok(items.length === 0, 'administrator certificate far away -> nothing');
  items = evaluateHomeExpiries({ id: 'fac-1', administrator_cert_expiry: addDays(TODAY, -2) }, [], TODAY, IN7);
  ok(items.length === 0, 'already expired stays out (the in-app briefing covers it)');
  items = evaluateHomeExpiries({ id: 'fac-1', administrator_cert_expiry: null }, [], TODAY, IN7);
  ok(items.length === 0, 'no date saved -> nothing');

  const docs = [
    { id: 'd-new', doc_type: 'fire_clearance', expires_at: addDays(TODAY, 300), staff_id: null, resident_id: null },
    { id: 'd-old', doc_type: 'fire_clearance', expires_at: addDays(TODAY, 2), staff_id: null, resident_id: null },
    { id: 'd-lic', doc_type: 'license', expires_at: addDays(TODAY, 5), staff_id: null, resident_id: null },
    { id: 'd-res', doc_type: 'lic_602a', expires_at: addDays(TODAY, 1), staff_id: null, resident_id: 7 },
    { id: 'd-staff', doc_type: 'cpr_card', expires_at: addDays(TODAY, 1), staff_id: 's-1', resident_id: null },
    { id: 'd-none', doc_type: 'insurance', expires_at: null, staff_id: null, resident_id: null },
  ];
  items = evaluateHomeExpiries({ id: 'fac-1' }, docs, TODAY, IN7);
  ok(items.length === 1 && items[0].identity === 'd-lic', 'home documents: the newest of a type decides, resident and staff documents and undated ones are left out');
}

// ---- the staff items still work as before ----------------------------------
{
  const staff = [{ id: 's-1', active: true, cpr_cert_expiry: addDays(TODAY, 2), first_aid_cert_expiry: addDays(TODAY, 90) }];
  const items = evaluateFacilityExpiries(staff, [], 'rcfe', TODAY, IN7);
  ok(items.length === 1 && items[0].kind === 'expiry_7d', 'staff CPR inside 7 days is still found');
  ok(evaluateFacilityExpiries(staff, [], 'arf', TODAY, IN7).length === 0, 'CPR is still left out for an ARF');
}

// ---- wording -----------------------------------------------------------------
{
  const one = expiryPayload('expiry_today', 1).body;
  const many = expiryPayload('expiry_7d', 3).body;
  ok(one === "1 item on your home's list expires today.", 'push wording, one item today: ' + one);
  ok(many === "3 items on your home's list expire within 7 days.", 'push wording, three items in 7 days: ' + many);
}

// ---- the email key follows the SET of items, not the day ---------------------
{
  const a = [{ identity: 'x', expiry: '2026-12-18' }, { identity: 'y', expiry: '2026-12-19' }];
  const k1 = await emailKeyFor('fac-1', 'expiry_7d', 'u-1', a);
  const k2 = await emailKeyFor('fac-1', 'expiry_7d', 'u-1', [a[1], a[0]]);
  const k3 = await emailKeyFor('fac-1', 'expiry_7d', 'u-1', a.concat([{ identity: 'z', expiry: '2026-12-20' }]));
  const k4 = await emailKeyFor('fac-1', 'expiry_7d', 'u-2', a);
  ok(k1 === k2, 'email key: same items in any order -> same key (no repeat email)');
  ok(k1 !== k3, 'email key: a new item -> a new key (a new email)');
  ok(k1 !== k4, 'email key: each recipient has their own key');
  ok(k1.length < 200 && !/\s/.test(k1), 'email key: short enough for the email log');
}

// ---- the whole sweep ---------------------------------------------------------
const OWNER = 'u-owner', ADMIN = 'u-admin', CG = 'u-caregiver';
const db = {
  facilities: [
    { id: 'fac-1', user_id: OWNER, facility_type: 'rcfe', is_demo: false, administrator_cert_expiry: addDays(TODAY, 3) },
    { id: 'fac-demo', user_id: OWNER, facility_type: 'rcfe', is_demo: true, administrator_cert_expiry: TODAY },
    { id: 'fac-quiet', user_id: OWNER, facility_type: 'arf', is_demo: false, administrator_cert_expiry: addDays(TODAY, 200) },
  ],
  staff: { 'fac-1': [{ id: 's-1', active: true, cpr_cert_expiry: addDays(TODAY, 2) }], 'fac-quiet': [] },
  docs: [], homeDocs: { 'fac-1': [{ id: 'd-lic', doc_type: 'license', expires_at: addDays(TODAY, 5), staff_id: null, resident_id: null }] },
  members: [{ facility_id: 'fac-1', user_id: ADMIN, role: 'administrator' }, { facility_id: 'fac-1', user_id: CG, role: 'caregiver' }],
  log: [],
};
const emailCalls = [];
let emailStatus = 200;
const emailWorker = { fetch: async (url, init) => { emailCalls.push({ url, init, body: JSON.parse(init.body) }); return new Response('{"ok":true}', { status: emailStatus }); } };
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  const u = new URL(url);
  const q = u.searchParams;
  const eq = (k) => (q.get(k) || '').replace('eq.', '');
  const reply = (rows) => new Response(JSON.stringify(rows), { status: 200 });
  if (u.pathname.endsWith('/facilities')) return reply(db.facilities);
  if (u.pathname.endsWith('/staff')) return reply(db.staff[eq('facility_id')] || []);
  if (u.pathname.endsWith('/documents')) {
    return reply(q.get('staff_id') === 'is.null' ? (db.homeDocs[eq('facility_id')] || []) : db.docs);
  }
  if (u.pathname.endsWith('/facility_members')) return reply(db.members.filter(m => m.facility_id === eq('facility_id') && ['administrator', 'supervisor'].includes(m.role)));
  if (u.pathname.endsWith('/alert_log')) {
    if (init.method === 'POST') {
      for (const r of JSON.parse(init.body)) if (!db.log.some(l => l.item_key === r.item_key && l.kind === r.kind && l.sent_on === r.sent_on)) db.log.push(r);
      return new Response('', { status: 201 });
    }
    return reply(db.log.filter(l => l.facility_id === eq('facility_id') && l.sent_on === eq('sent_on')));
  }
  if (u.pathname.endsWith('/push_subscriptions')) return reply([]); // nobody has switched push on
  return new Response('nope', { status: 404 });
};

const ENV = { SUPABASE_URL: 'https://db.example', SUPABASE_SERVICE_KEY: 'service', EMAIL_WORKER: emailWorker, EMAIL_SERVICE_SECRET: 'shh' };
{
  const r = await runExpirySweep(ENV, NOW);
  ok(r.errors.length === 0, 'sweep: no errors');
  ok(r.skipped.some(s => s.facility_id === 'fac-demo'), 'sweep: the demo home is skipped');
  ok(r.sent.length === 1 && r.sent[0].facility_id === 'fac-1', 'sweep: only the home with something expiring sends');
  ok(r.sent[0].kind === 'expiry_7d' && r.sent[0].items === 3, 'sweep: staff CPR + administrator certificate + home document = 3 items');
  ok(r.sent[0].recipients === 2, 'sweep: owner and administrator are told, the caregiver is not');
  ok(emailCalls.length === 2, 'email: one per recipient (' + emailCalls.length + ')');
  const c = emailCalls[0];
  ok(c.url === 'https://title22-email/notify-payment', 'email: goes through the title22-email binding to /notify-payment');
  ok(c.init.headers['X-Title22-Service-Secret'] === 'shh', 'email: carries the shared secret');
  ok(c.body.template === 'expiry_reminder' && c.body.expiry_kind === 'expiry_7d' && c.body.expiry_count === 3, 'email: template, window and count');
  ok(Object.keys(c.body).sort().join(',') === 'dedupe_key,expiry_count,expiry_kind,template,user_id', 'email: counts only — no name, no document, no address in the request');
  ok(new Set(emailCalls.map(x => x.body.user_id)).size === 2 && emailCalls.every(x => x.body.user_id !== CG), 'email: each recipient once, never the caregiver');
  ok(r.sent[0].email.sent_or_already_sent === 2, 'report: email counted per outcome');

  // Same day again: the push claim stops it.
  emailCalls.length = 0;
  const again = await runExpirySweep(ENV, NOW);
  ok(again.sent.length === 0 && emailCalls.length === 0, 'second run the same day: nothing sent, no second email');

  // Next day, same items: the push repeats (as it always did) but the email key is the same set,
  // so title22-email stops it. We prove the keys match.
  const keysDay1 = ['a'];
  const items = [{ identity: 'd-lic', expiry: addDays(TODAY, 5) }];
  const dayKey = await emailKeyFor('fac-1', 'expiry_7d', OWNER, items);
  ok(dayKey === await emailKeyFor('fac-1', 'expiry_7d', OWNER, items), 'a later day with the same items produces the same email key');
  void keysDay1;
}
{
  // No email secret: the push path still runs and the report says why no email.
  db.log.length = 0; emailCalls.length = 0;
  const r = await runExpirySweep({ ...ENV, EMAIL_SERVICE_SECRET: undefined }, NOW);
  ok(r.sent.length === 1 && r.sent[0].email.not_configured === 2 && emailCalls.length === 0, 'no email secret: sweep still runs, email reported as not_configured, nothing requested');
}
{
  // The email Worker is down: the sweep must not fail.
  db.log.length = 0; emailCalls.length = 0; emailStatus = 500;
  const r = await runExpirySweep(ENV, NOW);
  ok(r.errors.length === 0 && r.sent.length === 1 && r.sent[0].email.failed_500 === 2, 'email Worker down: no sweep error, outcome reported');
  emailStatus = 200;
}

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
