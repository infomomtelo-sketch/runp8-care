// node tests/staff-login.test.mjs
// The staff login (Nov 30 2026, Caring Data shape): the administrator makes
// a username + code for one staff member, and the staff member signs in
// with them and lands straight in as that staff member. The code IS the
// person's password — a standing credential, not a one-time ticket — so it
// is never displayed after saving, and only a SHA-256 of it is stored (the
// hash is computed by the Worker, which also creates the auth user
// confirmed, because email confirmation is on and a client-side signUp
// could never confirm the synthesized address).
// The pure logic is extracted from index.html between its markers, so what
// is tested is the code the page actually runs — the same discipline as the
// cart logic tests. The migration and the worker route are checked by shape:
// the check refuses every failure with one answer (except a locked login,
// which says so), the join binds the signed-in email to the staff row, and
// the Worker only lets the home's owner or administrator make a login.
// The live flow needs a browser and a database, so it is not tested here.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
const migration = readFileSync(path.join(here, '..', 'migrations', '2026-11-30_staff_logins.sql'), 'utf8');
const worker = readFileSync(path.join(here, '..', 'workers', 'title22-learnupon', 'index.js'), 'utf8');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const START = '// === STAFF LOGIN LOGIC (pure — extracted by tests/staff-login.test.mjs) ===';
const END = '// === END STAFF LOGIN LOGIC ===';
const a = html.indexOf(START), b = html.indexOf(END);
ok(a >= 0 && b > a, 'staff login logic markers present in index.html');
const src = html.slice(a, b);
const { t22StaffLoginNormalizeUsername, t22StaffLoginValidUsername, t22StaffLoginValidCode,
  t22StaffLoginSuggestUsername, t22StaffLoginRandomCode } =
  new Function(src + '\nreturn { t22StaffLoginNormalizeUsername, t22StaffLoginValidUsername, t22StaffLoginValidCode, t22StaffLoginSuggestUsername, t22StaffLoginRandomCode };')();

// Usernames: 3–30 lowercase letters or digits, no spaces, no punctuation.
ok(t22StaffLoginNormalizeUsername('  EliC ') === 'elic', 'username: trimmed and lowercased');
ok(t22StaffLoginValidUsername('elic') && t22StaffLoginValidUsername('maria2') && t22StaffLoginValidUsername('a'.repeat(30)), 'username: 3-30 letters/digits valid');
ok(!t22StaffLoginValidUsername('ab') && !t22StaffLoginValidUsername('a'.repeat(31)), 'username: too short / too long rejected');
ok(!t22StaffLoginValidUsername('has space') && !t22StaffLoginValidUsername('has-dash') && !t22StaffLoginValidUsername('has.dot') && !t22StaffLoginValidUsername(''), 'username: spaces, dashes, dots, empty rejected');

// The code is a password: at least 6 characters, at most 64, anything else
// in it is allowed — it is not 8 digits any more.
ok(t22StaffLoginValidCode('secret1') && t22StaffLoginValidCode('correct horse battery staple'), 'code: 6+ chars valid, spaces inside allowed');
ok(t22StaffLoginValidCode('a'.repeat(64)) && !t22StaffLoginValidCode('a'.repeat(65)), 'code: 64 max');
ok(!t22StaffLoginValidCode('short') && !t22StaffLoginValidCode('') && !t22StaffLoginValidCode('   '), 'code: under 6 rejected');
ok(!t22StaffLoginValidCode(null) && !t22StaffLoginValidCode(undefined), 'code: missing rejected');

// Suggested username: first name + last initial, letters and digits only.
ok(t22StaffLoginSuggestUsername('Eli Cristobal') === 'elic', 'suggest: first name + last initial');
ok(t22StaffLoginSuggestUsername('Maria de la Cruz') === 'mariac', 'suggest: multi-part name uses the last part');
ok(t22StaffLoginSuggestUsername('Cher') === 'cher', 'suggest: one name alone');
ok(t22StaffLoginSuggestUsername("O'Brien-Smith") === 'obriensmith', 'suggest: punctuation stripped');
ok(t22StaffLoginSuggestUsername('') === '' && t22StaffLoginSuggestUsername(null) === '', 'suggest: no name, no suggestion');

// Generated codes: 8 readable characters (no 0/O, no 1/l/I) with a capital, a small letter and a digit.
const seen = new Set(); let bad = null;
for (let i = 0; i < 1000; i++) {
  const c = t22StaffLoginRandomCode();
  if (!/^[abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/.test(c) || !/[a-z]/.test(c) || !/[A-Z]/.test(c) || !/[0-9]/.test(c)) { bad = c; break; }
  seen.add(c);
}
ok(!bad, '1000 generated codes are all 8 readable characters');
ok(seen.size > 900, `1000 generated codes -> ${seen.size} distinct`);

// The login screen carries staff sign-in, not the old join-code box.
ok(html.includes('id="login-staff"'), 'login: staff sign-in box present');
ok(html.includes('id="staff-login-username"') && html.includes('id="staff-login-code"'), 'login: username + code fields present');
ok(html.includes(`onclick="handleStaffLogin()"`), 'login: staff sign-in button calls the handler');
for (const dead of ['login-code-join', 'signup-code-join', 'ob-code-join', 'login-code-input', 'signup-code-input', 'ob-code-input']) {
  ok(!html.includes(`id="${dead}"`), `removed: ${dead} is gone`);
}
for (const dead of ['lookupJoinCode', 'redeemJoinCode', 'redeemPendingJoinCode', 't22CodeFirstNormalize', 't22RenderPendingCode', 'showJoinCodeModal', 'sendJoinCode', 'revokeJoinCode', 'copyJoinCode', 't22JoinCodeRandom', 't22Sha256Hex']) {
  ok(!html.includes(dead), `removed: ${dead} has no callers left`);
}

// The staff sign-in flow: check, then sign in as the login's own account,
// then join by the login email, then connect training, then load the app.
const signin = html.slice(html.indexOf('async function handleStaffLogin(){'), html.indexOf('async function handleStaffLogin(){') + 3200);
ok(signin.includes("sb.rpc('title22_staff_login_check',{p_username:username,p_code:code})"), 'sign-in: check runs before sign-in');
ok(signin.includes("sb.auth.signInWithPassword({email:row.login_email,password:code})"), 'sign-in: signs in as the login email with the code');
ok(signin.includes('t22StaffLoginJoinRpc(row.staff_id)'), 'sign-in: join runs after sign-in');
ok(signin.includes('t22NotifyStaffJoined(joined.facility_id,row.staff_id)'), 'sign-in: LearnUpon connected after the join');
ok(signin.includes('await loadApp();'), 'sign-in: app loads after the join');
ok(signin.includes("row.reason==='locked'") && signin.includes('This login is locked'), 'sign-in: a locked login says so');
ok(signin.includes("That username or code didn't work"), 'sign-in: wrong username/code reads the same');
ok(signin.includes("Couldn't sign you in"), 'sign-in: a good check that cannot sign in says so');
ok(signin.includes('2026-11-30_staff_logins.sql'), 'sign-in: the not-set-up message names the staff logins migration');
ok(signin.includes("if(demoMode){fail('Staff sign-in does not work in the practice home.');return;}"), 'sign-in: refused in the practice home');

// The join-by-email bind: the join RPC takes only the staff id, and the
// sign-in failure signs the person straight back out — no half session.
ok(/async function t22StaffLoginJoinRpc\(staffId\)\{[\s\S]{0,400}sb\.rpc\('title22_staff_login_join',\{p_staff_id:staffId\}\)/.test(html), 'join RPC: called with the staff id only');
ok(signin.includes("await sb.auth.signOut({scope:'local'});") && signin.includes("Couldn't finish signing you in"), 'sign-in: a failed join signs out again');

// Team: the maker is now "Make login", the list is staff logins, and the
// code is never displayed after saving.
ok(html.includes(`onclick="showStaffLoginModal()">+ Make login`), 'team: Make login button present');
ok(html.includes('id="staff-logins-list"') && !html.includes('id="join-codes-list"'), 'team: staff logins list replaces the join codes list');
ok(html.includes('id="staff-login-modal"') && html.includes('id="staff-login-username-input"') && html.includes('id="staff-login-code-input"'), 'team: login modal has staff, username and code');
ok(html.includes(`onclick="generateStaffLoginCode()"`), 'team: Generate button present');
ok(html.includes(`onclick="saveStaffLogin()"`), 'team: Save calls the worker upsert');
ok(html.includes('Reset code') && html.includes('Remove login'), 'team: each login shows Reset code and Remove login');
ok(!html.includes('id="code-made"') && !html.includes('code-made-note'), 'team: the code is never displayed after saving');
const modal = html.slice(html.indexOf('async function showStaffLoginModal('), html.indexOf('async function showStaffLoginModal(') + 1800);
ok(modal.includes('title22_staff_logins_list'), 'team: reset fills the username from the logins list');
ok(modal.includes('t22StaffLoginSuggestUsername'), 'team: username suggested from the staff name');
const loadTeam = html.slice(html.indexOf('title22_staff_logins_list'), html.indexOf('title22_staff_logins_list') + 1200);
ok(loadTeam.includes("(l.attempts||0)>=5") && loadTeam.includes('locked'), 'team: a locked login is visible in the list');

// The invite flow is untouched: staff logins are an addition to it, not a
// replacement for emailed invitations.
ok(html.includes('async function sendInvite()') && html.includes('checkInviteToken()') && html.includes('acceptInviteForThisEmail()'), 'invite flow still in place');
// loadAppInner no longer redeems a pending code.
const loadApp = html.slice(html.indexOf('async function loadAppInner()'), html.indexOf('async function initFacility()'));
ok(!loadApp.includes('redeemPendingJoinCode') && !loadApp.includes('joinedFacilityId'), 'loadAppInner: no pending-code redeem');

// The migration: the table, the three functions, and the search_path fix
// that the Nov 30 lookup bug taught us (digest lives in extensions).
ok(migration.includes('create table if not exists public.staff_logins'), 'migration: staff_logins table');
ok(migration.includes('login_email   text not null'), 'migration: deterministic login email stored');
ok(migration.includes('create unique index if not exists staff_logins_username_lower'), 'migration: usernames unique, case-insensitively');
ok(migration.includes('create unique index if not exists staff_logins_staff_unique'), 'migration: one login per staff member');
ok(migration.includes('revoke all on public.staff_logins from anon, authenticated;'), 'migration: the table is closed to every client role');
ok(/create or replace function public\.title22_staff_login_check\(p_username text, p_code text\)\s*\nreturns table\(ok boolean, reason text, facility_id uuid, facility_name text, staff_id uuid, first_name text, member_role text, login_email text\)/.test(migration),
  'migration: check returns ok, reason, facility, staff, role and the login email');
ok(/set search_path = public, extensions/.test(migration) && (migration.match(/set search_path = public, extensions/g) || []).length === 3,
  'migration: all three functions see extensions (digest) — the Nov 30 bug, not repeated');
ok(migration.includes("grant execute on function public.title22_staff_login_check(text, text) to anon, authenticated;"), 'migration: check callable before sign-in');
ok(migration.includes("if v_login.attempts >= 5 then") && migration.includes("return query select false, 'locked'::text"), 'migration: five wrong tries lock the login, and say so');
ok(migration.includes("update public.staff_logins set attempts = attempts + 1") && migration.includes("update public.staff_logins set attempts = 0"), 'migration: a wrong code counts, a right code clears the count');
ok(migration.includes('v_staff.active = false'), 'migration: a deactivated staff member cannot sign in');
ok(/create or replace function public\.title22_staff_login_join\(p_staff_id uuid\)\s*\nreturns table\(ok boolean, facility_id uuid, member_role text\)/.test(migration),
  'migration: join returns ok, facility, role');
ok(migration.includes("lower(coalesce(v_login.login_email, '')) <> coalesce(v_email, '')"), 'migration: join binds the signed-in email to the login email');
ok(migration.includes('grant execute on function public.title22_staff_login_join(uuid) to authenticated;'), 'migration: join is authenticated-only');
ok(/create or replace function public\.title22_staff_logins_list\(p_facility_id uuid\)/.test(migration), 'migration: list function for the Team page');
ok(migration.includes("fm.role = 'administrator'"), 'migration: list answers only to the owner or an administrator');
ok(!/code_hash[^,]*,[^,]*\bselect\b[^;]*username/i.test(migration.slice(migration.indexOf('title22_staff_logins_list'), migration.indexOf('grant execute on function public.title22_staff_logins_list'))), 'migration: the list never returns a code hash');

// The Worker: both routes wired, admin-only, username-taken, and the auth
// user made confirmed through the Admin API — never a client-side signUp.
ok(worker.includes("if (url.pathname === '/api/staff/upsert-login') return handleStaffUpsertLogin(request, env);"), 'worker: upsert-login route wired');
ok(worker.includes("if (url.pathname === '/api/staff/remove-login') return handleStaffRemoveLogin(request, env);"), 'worker: remove-login route wired');
ok(worker.includes('async function handleStaffUpsertLogin(request, env)'), 'worker: upsert handler exists');
ok(worker.includes('async function handleStaffRemoveLogin(request, env)'), 'worker: remove handler exists');
ok(worker.includes("await adminFacility(facilityId, user.id, env)"), 'worker: caller must own or administer the facility');
ok(worker.includes("error: 'username_taken'"), 'worker: a taken username is refused');
ok(worker.includes("error: 'invalid_username'") && worker.includes("error: 'invalid_code'"), 'worker: bad username / short code refused');
ok(worker.includes("POST', body: JSON.stringify({ email: loginEmail, password: code, email_confirm: true"), 'worker: auth user created confirmed');
ok(worker.includes("method: 'PUT', body: JSON.stringify({ password: code, email_confirm: true })"), 'worker: a reset updates the same auth user');
ok(worker.includes("method: 'DELETE' })") && worker.includes("authAdmin(env, `users/${encodeURIComponent(login.auth_user_id)}`"), 'worker: remove deletes the auth user (only when no home is left)');
ok(worker.includes("createHash('sha256').update(code).digest('hex')"), 'worker: only the hash is stored');
ok(worker.includes("error: 'shared_login'"), 'worker: a home cannot reset a login that covers other homes');
ok(worker.includes("async function handleStaffChangeCode") && worker.includes("/api/staff/change-code"), 'worker: a person can change their own code');
ok(html.includes('title22_staff_login_add_existing') && html.includes('Add existing login'), 'app: Add existing login on the Team page');
ok(html.includes('changeStaffCode()') && html.includes('LEARNUPON_STAFF_CHANGE_CODE_WORKER'), 'app: a staff login changes its own code in Account settings');
ok(!worker.includes('signUp') || !/auth\/v1\/signup/.test(worker), 'worker: no client-side sign-up path for staff');

console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
