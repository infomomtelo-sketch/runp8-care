// node tests/sync-print-share.test.mjs
// Print + Share on the "Who's learning" list (Nov 30 2026): the Print
// button prints just the list (plain header + rows) via a print
// stylesheet, and Share copies a plain-text summary to the clipboard.
// No public link is made. The pure logic is extracted from index.html
// between its markers, so what is tested is the code the page actually
// runs — the same discipline as the cart and join-code logic tests.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');

let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const START = '// === SYNC SUMMARY (pure — extracted by tests/sync-print-share.test.mjs) ===';
const END = '// === END SYNC SUMMARY ===';
const a = html.indexOf(START), b = html.indexOf(END);
ok(a >= 0 && b > a, 'sync summary markers present in index.html');
const src = html.slice(a, b);

// The chunk talks to navigator.clipboard; stub it before evaluating.
// (Node ships a read-only global navigator, so define the property.)
let copied = null;
Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (t) => { copied = t; } } }, configurable: true });
const { t22SyncSummaryText, shareStaffSync, setLastSync } =
  new Function(src + '\nreturn { t22SyncSummaryText, shareStaffSync, setLastSync: (v) => { t22LastSync = v; } };')();

const sample = [
  { name: 'Carol Example', status: 'synced',
    completed: [{ course_title: "Residents' Rights for ARF", completed_date: '2026-11-30', filed: 'new' }],
    in_progress: [{ course_title: 'Infection Control', status: 'in_progress' }],
    not_filed: [{ course_title: 'A course with no catalog row', reason: 'Not in the course catalog — not filed.' }] },
  { name: 'Daniel Reyes', status: 'no_email', completed: [], in_progress: [], not_filed: [], note: 'No email on file — add one to sync their completions.' },
  { name: 'Synth Only', status: 'synced',
    completed: [{ course_title: "Residents' Rights for ARF", completed_date: '2026-11-29', filed: 'already' }],
    in_progress: [], not_filed: [] },
];

// The summary is one line per staff member and course, under the home.
const text = t22SyncSummaryText('Diko Carehome', '2026-11-30', sample);
ok(text === [
  'Who\u2019s learning — Diko Carehome — 2026-11-30',
  'Carol Example — Residents\' Rights for ARF — Done 2026-11-30',
  'Carol Example — Infection Control — In progress',
  'Carol Example — A course with no catalog row — Not filed: Not in the course catalog — not filed.',
  'Daniel Reyes — No email on file',
  'Synth Only — Residents\' Rights for ARF — Done 2026-11-29',
].join('\n'), 'summary text: home header, one line per course, skipped staff named');
ok(!/http/.test(text) && !/title22\.app\/train/.test(text), 'summary carries no link and no address');
ok(t22SyncSummaryText('Diko Carehome', '2026-11-30', []) === 'Who\u2019s learning — Diko Carehome — 2026-11-30',
  'empty list -> header only, no fake rows');
ok(t22SyncSummaryText('Diko Carehome', '2026-11-30', [{ name: 'Nobody Here', status: 'synced', completed: [], in_progress: [], not_filed: [] }])
  === 'Who\u2019s learning — Diko Carehome — 2026-11-30\nNobody Here — Nothing to show',
  'a person with nothing at all is named, not dropped');

// Share copies that exact text, and says Copied; with nothing synced it
// does nothing.
{
  const btn = { textContent: 'Share' };
  setLastSync({ home: 'Diko Carehome', date: '2026-11-30', results: sample });
  ok(shareStaffSync(btn) === true, 'share with a sync behind it -> true');
  await new Promise(r => setTimeout(r, 20));
  ok(copied === text && btn.textContent === 'Copied', 'share copies the summary and says Copied');
  setLastSync(null);
  copied = 'untouched';
  ok(shareStaffSync(btn) === false && copied === 'untouched', 'share with nothing synced -> false, clipboard untouched');
}

// Print: the stylesheet hides the rest of the app and shows only the
// list, with a plain header; the buttons hide themselves on paper.
const printCss = html.slice(html.indexOf('@media print{', html.indexOf('.t22-print-only')), html.indexOf('</style>'));
ok(/\.t22-print-only\{display:none\}/.test(html), 'print-only header hidden on screen');
ok(/@media print\{/.test(html) && /#training-sync-out/.test(printCss) && /\.t22-print-only\{display:block!important\}/.test(printCss)
  && /\.t22-no-print\{display:none!important\}/.test(printCss), 'print stylesheet: only the list shows, header appears, buttons hide');
ok(html.includes("onclick=\"t22PrintMode(\\'t22-print-sync\\')\""), 'Print button asks for the list-only layout');
ok(!/^\s*body \*\{visibility:hidden\}/m.test(html), 'printing any other page is not blanked');
ok(html.includes('onclick="shareStaffSync(this)"'), 'Share button calls shareStaffSync');
ok(html.includes('class="t22-print-only"') && html.includes('Who\\u2019s learning — '), 'printed header carries home name and date');
ok(html.includes('id="training-sync-btn"') && html.includes('id="training-sync-out"'), 'sync card and list container exist');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
