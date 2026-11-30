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
const { T22_JOIN_CODE_DAYS, t22JoinCodeRandom, t22Sha256Hex, t22JoinCodeContactKind } =
  new Function(src + '\nreturn { T22_JOIN_CODE_DAYS, t22JoinCodeRandom, t22Sha256Hex, t22JoinCodeContactKind };')();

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

console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
