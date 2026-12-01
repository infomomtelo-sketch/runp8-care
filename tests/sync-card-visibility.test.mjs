// node tests/sync-card-visibility.test.mjs
// The "Sync completions" card on the Training tab (Nov 30 2026): it shows
// to the home's administrator whether or not training is on the account,
// and whether or not the partner gate is open — the sync only reads
// completions and files them, it creates no learner on the partner's
// portal. The pure visibility check is extracted from index.html between
// its markers, so what is tested is the code the page actually runs — the
// same discipline as the cart and join-code logic tests.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const START = '// === SYNC CARD VISIBILITY (pure — extracted by tests/sync-card-visibility.test.mjs) ===';
const END = '// === END SYNC CARD VISIBILITY ===';
const a = html.indexOf(START), b = html.indexOf(END);
ok(a >= 0 && b > a, 'sync card visibility markers present in index.html');
const src = html.slice(a, b);
const canSync = new Function('demoMode', 'canEdit', 'currentUserRole', src + '\nreturn canSyncCompletions();');

// The administrator of the home, able to edit, not in the demo sandbox.
ok(canSync(false, () => true, 'administrator') === true, 'admin, can edit, not demo -> shows');
ok(canSync(false, () => true, 'caregiver') === false, 'caregiver -> hidden');
ok(canSync(false, () => false, 'administrator') === false, 'read-only administrator -> hidden');
ok(canSync(true, () => true, 'administrator') === false, 'demo sandbox -> hidden');
// Training on the account is not part of the check: a home on an old
// plan, like Diko, sees the card too. The function never mentions the
// entitlement or the partner flag.
ok(!/t22TrainingIncluded|T22_STAFF_TRAINING_LINKS_OPEN|isPartnerAdmin/.test(src), 'visibility check mentions no entitlement and no partner flag');

// The wiring: the Training tab shows the sync card by this check, and
// the enroll-all card still needs training on and the link gate.
const tab = html.slice(html.indexOf('function renderTrainingTabState()'), html.indexOf('function renderTrainingTabState()') + 1200);
ok(/training-sync-card/.test(tab) && /canSyncCompletions\(\)/.test(tab), 'renderTrainingTabState shows the sync card by canSyncCompletions');
ok(/training-enroll-all-card/.test(tab) && /on&&canSendTrainingLink\(\)/.test(tab), 'enroll-all still needs training on and the link gate');
ok(html.includes("Shown to the home's administrator, whether or not"), 'sync card comment says the administrator sees it with or without training');
ok(!html.includes('Shown only when training is on and the viewer can send'), 'old sync card comment is gone');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
