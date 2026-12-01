// node tests/join-codes.test.mjs
// The team join code (Nov 30 2026): an 8-digit code, good for 7 days, one
// use, stored only as a SHA-256. The pure logic is extracted from
// index.html between its markers, so what is tested is the code the page
// actually runs — the same discipline as the cart logic tests. The hash
// check matters most: the app hashes the code with SHA-256 and the redeem
// function in migrations/2026-11-30_team_join_codes.sql hashes it the same
// way. If the two ever disagreed, no code would ever redeem.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const START = '// === JOIN CODE LOGIC (pure — extracted by tests/join-codes.test.mjs) ===';
const END = '// === END JOIN CODE LOGIC ===';
const a = html.indexOf(START), b = html.indexOf(END);
ok(a >= 0 && b > a, 'join code logic markers present in index.html');
const src = html.slice(a, b);
const { T22_JOIN_CODE_DAYS, t22JoinCodeRandom, t22Sha256Hex, t22JoinCodeContactKind,
  t22CodeFirstNormalize, t22CodeFirstValid, t22CodeFirstWhoText, t22CodeFirstPlainFail, t22JoinCodeFailMessage } =
  new Function(src + '\nreturn { T22_JOIN_CODE_DAYS, t22JoinCodeRandom, t22Sha256Hex, t22JoinCodeContactKind, t22CodeFirstNormalize, t22CodeFirstValid, t22CodeFirstWhoText, t22CodeFirstPlainFail, t22JoinCodeFailMessage };')();

// Codes are always 8 digits, including leading zeros over many draws.
const seen = new Set(); let leadZero = 0; let bad = null;
for (let i = 0; i < 10000; i++) {
  const c = t22JoinCodeRandom();
  if (!/^\d{8}$/.test(c)) { bad = c; break; }
  if (c[0] === '0') leadZero++;
  seen.add(c);
}
ok(!bad, '10000 draws are all 8 digits');
ok(seen.size > 9900, `10000 draws -> ${seen.size} distinct codes`);
ok(leadZero > 500 && leadZero < 1500, `leading zeros appear (~1 in 10): ${leadZero}/10000`);

// The app's hash matches SHA-256 hex — the same value the SQL digest()
// in the redeem function computes.
for (const code of ['12345678', '00000000', '99999999', '01234567']) {
  const appHash = await t22Sha256Hex(code);
  ok(appHash === createHash('sha256').update(code).digest('hex'), `sha256('${code}') matches node crypto`);
}

// Contact classification: email, phone, or neither.
ok(t22JoinCodeContactKind('caregiver@example.com') === 'email', 'email classified');
ok(t22JoinCodeContactKind('  Eli@Example.COM  ') === 'email', 'email with spaces/case classified');
ok(t22JoinCodeContactKind('(559) 825-3038') === 'phone', 'phone classified');
ok(t22JoinCodeContactKind('5551234') === 'phone', '7-digit phone classified');
ok(t22JoinCodeContactKind('hello') === null, 'junk rejected');
ok(t22JoinCodeContactKind('123') === null, 'too-short number rejected');
ok(t22JoinCodeContactKind('') === null, 'empty rejected');

ok(T22_JOIN_CODE_DAYS === 7, 'code lifetime is 7 days');

// Code-first entry (Nov 30 2026): the code is checked before sign-in.
ok(t22CodeFirstNormalize(' 1234-5678 ') === '12345678', 'code-first: digits only, spaces and dashes stripped');
ok(t22CodeFirstNormalize('01234567') === '01234567', 'code-first: leading zero kept');
ok(t22CodeFirstValid('12345678') && t22CodeFirstValid('01234567'), 'code-first: 8 digits valid');
ok(!t22CodeFirstValid('1234567') && !t22CodeFirstValid('123456789') && !t22CodeFirstValid('') && !t22CodeFirstValid('abcdefgh'), 'code-first: anything but 8 digits rejected');

// The who-for line carries only a first name, a facility name and a role —
// the function takes exactly those three, so no email or phone can leak
// into what the person sees before sign-in.
ok(t22CodeFirstWhoText.length === 3, 'code-first: who-for takes first name, facility, role — nothing else');
const who = t22CodeFirstWhoText('Charise', 'Diko Carehome', 'Caregiver');
ok(who.includes('Charise') && who.includes('Diko Carehome') && who.includes('Caregiver'), 'code-first: who-for names the person, the home and the role');
ok(!/@/.test(who) && !/\d{3}/.test(who), 'code-first: who-for carries no email and no phone number');
ok(t22CodeFirstWhoText('', '', '').includes('A staff member') && t22CodeFirstWhoText('', '', '').includes('your facility'), 'code-first: who-for falls back without inventing a name');

// Every pre-sign-in failure reads the same, whatever went wrong.
ok(t22CodeFirstPlainFail() === t22CodeFirstPlainFail() && /didn't work/.test(t22CodeFirstPlainFail()), 'code-first: one plain failure message');

// The signed-in redeem keeps its own reasons, shared by both redeem paths.
ok(t22JoinCodeFailMessage('code_expired').includes('expired'), 'redeem reason: expired');
ok(t22JoinCodeFailMessage('code_used').includes('already used'), 'redeem reason: used');
ok(t22JoinCodeFailMessage('code_revoked').includes('cancelled'), 'redeem reason: revoked');
ok(t22JoinCodeFailMessage('too_many_attempts').includes('Too many tries'), 'redeem reason: too many tries');
ok(t22JoinCodeFailMessage('wrong_email', 'eli@title-22.com').includes('eli@title-22.com'), 'redeem reason: wrong email names the address it was made for');
ok(t22JoinCodeFailMessage('nope').includes('could not be used'), 'redeem reason: unknown reason falls back plainly');

console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
