// node tests/code-first-join.test.mjs
// The code-first join (Nov 30 2026): the code is typed BEFORE sign-in, the
// person sees who it is for, and sign-in finishes the join — including for
// an account that already has another home. The live flow needs a browser
// and a database, so what is tested here is the shape of the code the page
// actually runs, the migration, and the worker route: the entry exists on
// both auth doors, the lookup returns only three facts, the redeem runs
// before the facility list decides, and the joined facility is the one the
// person lands in.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
const migration = readFileSync(path.join(here, '..', 'migrations', '2026-11-30_team_join_code_lookup.sql'), 'utf8');
const worker = readFileSync(path.join(here, '..', 'workers', 'title22-learnupon', 'index.js'), 'utf8');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

// Both auth doors carry the entry, with their own ids.
for (const prefix of ['login', 'signup']) {
  ok(html.includes(`id="${prefix}-code-join"`), `${prefix}: code entry box present`);
  ok(html.includes(`id="${prefix}-code-input"`), `${prefix}: code input present`);
  ok(html.includes(`lookupJoinCode('${prefix}')`), `${prefix}: check button calls the lookup`);
  ok(html.includes(`id="${prefix}-code-who"`), `${prefix}: who-for panel present`);
}

// The old doors still work: the onboarding box and the invite link.
ok(html.includes('id="ob-code-join"'), 'onboarding: code box still present');
ok(html.includes('async function redeemJoinCode()'), 'onboarding: redeemJoinCode still exists');
ok(html.includes('checkInviteToken()') && html.includes('acceptInviteForThisEmail()'), 'invite-link flow still in loadAppInner');

// The pending redeem runs inside loadAppInner, after the invite redeem and
// before the zero-facility exit — so a brand-new account joins instead of
// being shown onboarding.
const loadApp = html.slice(html.indexOf('async function loadAppInner()'), html.indexOf('async function initFacility()'));
const inviteAt = loadApp.indexOf('acceptInviteForThisEmail()');
const redeemAt = loadApp.indexOf('await redeemPendingJoinCode()');
const zeroFacAt = loadApp.indexOf('if(!allFacilities.length)');
ok(inviteAt > 0 && redeemAt > inviteAt, 'loadAppInner: pending code redeemed after the invite redeem');
ok(zeroFacAt > redeemAt, 'loadAppInner: pending code redeemed before the zero-facility exit');
ok(loadApp.includes('if(joinedFacilityId)await readFacilities();'), 'loadAppInner: facilities re-read after a code join');
ok(loadApp.includes('if(joinedFacilityId&&allFacilities.find(f=>f.id===joinedFacilityId)){currentFacility=allFacilities.find(f=>f.id===joinedFacilityId);}'),
  'loadAppInner: the joined facility is the one the person lands in, not the old home');

// Whichever auth door the person is looking at shows the pending code.
const showPage = html.slice(html.indexOf('function showPage(name){'), html.indexOf('function showPage(name){') + 600);
ok(showPage.includes("if(name==='login'||name==='signup')t22RenderPendingCode();"), 'showPage: pending code painted on the login and signup doors');

// The pending code is cleared before the redeem is attempted, so a used
// code is never retried on the next sign-in.
const pendingFn = html.slice(html.indexOf('async function redeemPendingJoinCode(){'), html.indexOf('async function redeemPendingJoinCode(){') + 1400);
ok(pendingFn.indexOf('clearPendingJoinCode();') > 0 && pendingFn.indexOf('clearPendingJoinCode();') < pendingFn.indexOf('t22RedeemJoinCodeRpc'), 'pending redeem: code cleared before the redeem RPC runs');
ok(pendingFn.includes('t22NotifyStaffJoined(row.facility_id,row.staff_id)'), 'pending redeem: LearnUpon connected after the join');

// The lookup returns only three facts, is callable without a session, and
// writes nothing.
ok(/create or replace function public\.title22_lookup_join_code\(p_code text\)\s*\nreturns table\(ok boolean, first_name text, facility_name text, member_role text\)/.test(migration),
  'migration: lookup returns only ok, first name, facility name, role');
ok(migration.includes('grant execute on function public.title22_lookup_join_code(text) to anon, authenticated;'),
  'migration: lookup callable by anon and authenticated');
const lookupBody = migration.slice(migration.indexOf('create or replace function public.title22_lookup_join_code'), migration.indexOf('grant execute on function public.title22_lookup_join_code'));
ok(!/\b(insert|update|delete)\b/i.test(lookupBody), 'migration: lookup is read-only — no writes');
ok(/if v_code\.id is null or v_code\.status <> 'live' or v_code\.expires_at <= now\(\) or v_code\.attempts >= 5 then/.test(migration),
  'migration: lookup refuses used, cancelled, expired and out-of-tries codes with one answer');
ok(migration.includes('returns table(ok boolean, reason text, facility_id uuid, facility_name text, member_role text, contact_email text, staff_id uuid)'),
  'migration: redeem now returns the staff id, so the worker can connect the joined person');

// The worker route: membership and staff-home checks, gate stated plainly.
ok(worker.includes("if (url.pathname === '/api/learnupon/staff-joined') return handleStaffJoined(request, env);"), 'worker: staff-joined route wired');
ok(worker.includes('async function handleStaffJoined(request, env)'), 'worker: staff-joined handler exists');
ok(worker.includes('await isFacilityMember(facilityId, user.id, env)'), 'worker: caller must be a member of the facility');
ok(worker.includes("String(row.facility_id) !== String(facilityId)"), 'worker: staff row must belong to that facility');
ok(worker.includes("learner: 'gated'"), 'worker: gate closed -> learner gated, join stands');
ok(worker.includes("await makeStaffInvite(staffId, facilityId, user.id, name, row.email, env)"), 'worker: learner made through the same makeStaffInvite path');
ok(worker.includes("await joinStaffGroup(env, made.inv)"), 'worker: same sample-course enrollment as enroll-all');

// A caregiver lands with only their role's tabs: no Audit log, no Billing,
// no Team, no staff files.
const roleBlock = html.slice(html.indexOf('const ROLE_ACCESS = {'), html.indexOf('const ROLE_BRIEF='));
const caregiver = roleBlock.slice(roleBlock.indexOf('caregiver:'), roleBlock.indexOf('readonly:'));
const tabs = caregiver.slice(caregiver.indexOf('tabs:['), caregiver.indexOf(']'));
for (const t of ['audit', 'billing', 'team', 'staff']) ok(!tabs.includes(`'${t}'`), `role gating: caregiver tabs exclude ${t}`);
for (const t of ['dashboard', 'forms', 'mar', 'incidents', 'daily', 'lessons', 'documents']) ok(tabs.includes(`'${t}'`), `role gating: caregiver tabs include ${t}`);

// The onboarding redeem connects LearnUpon too, through the same call.
const obRedeem = html.slice(html.indexOf('async function redeemJoinCode(){'), html.indexOf('async function redeemJoinCode(){') + 1800);
ok(obRedeem.includes('t22NotifyStaffJoined(row.facility_id,row.staff_id)'), 'onboarding redeem: LearnUpon connected after the join');
ok(obRedeem.includes('t22JoinCodeFailMessage(row.reason,row.contact_email)'), 'onboarding redeem: reasons shared with the code-first path');

console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
