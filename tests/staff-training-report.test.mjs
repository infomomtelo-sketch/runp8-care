// node tests/staff-training-report.test.mjs
// Staff Training Report (2026-12-13): one person, one year, as recorded in
// Title22. The pure builder is extracted from index.html between its markers,
// so what is tested is the code the page actually runs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = readFileSync(path.join(here, '..', 'index.html'), 'utf8');
let fails = 0;
const ok = (cond, msg) => { console.log((cond ? 'ok   ' : 'FAIL ') + msg); if (!cond) fails++; };

const START = '// === STAFF TRAINING REPORT (pure — extracted by tests/staff-training-report.test.mjs) ===';
const END = '// === END STAFF TRAINING REPORT ===';
const a = html.indexOf(START), b = html.indexOf(END);
ok(a >= 0 && b > a, 'report markers present in index.html');
const { t22TrainingReportHtml, t22TrainingReportRows, t22ReportYears, t22ReportHours, t22ReportDate } =
  new Function(html.slice(a, b) + '\nreturn { t22TrainingReportHtml, t22TrainingReportRows, t22ReportYears, t22ReportHours, t22ReportDate };')();

const entries = [
  { topic: 'Infection Control', hours: 1, training_date: '2026-03-02' },
  { topic: 'Dementia Basics of Care', hours: 4, training_date: '2026-02-24' },
  { topic: 'Medications <script>alert(1)</script>', hours: 1.5, training_date: '2026-03-02' },
  { topic: 'Last year course', hours: 2, training_date: '2025-12-30' },
  { topic: 'No date', hours: 9, training_date: null },
];
const rows = t22TrainingReportRows(entries, 2026);
ok(rows.length === 3, 'only the chosen year is listed (3 of 5)');
ok(rows[0].topic === 'Dementia Basics of Care', 'rows sorted by date, oldest first');
ok(JSON.stringify(t22ReportYears(entries)) === '[2026,2025]', 'years found, newest first, undated ignored');
ok(t22ReportHours(6.5) === '6.5' && t22ReportHours(1) === '1' && t22ReportHours('x') === '0', 'hours formatted');
ok(t22ReportDate('2026-03-02') === '03/02/2026', 'date formatted mm/dd/yyyy');

const out = t22TrainingReportHtml({ facilityName: 'Abcd Home', staffName: 'Jo Example', year: 2026, entries });
ok(/Staff Training Report - 2026/.test(out), 'title has the year');
ok(/Jo Example/.test(out) && /Abcd Home/.test(out), 'staff and home named');
ok(/Total Hours Recorded<\/td><td class="c">6\.5</.test(out), 'total hours = 4 + 1 + 1.5');
ok(!/Last year course/.test(out) && !/No date/.test(out), 'other years and undated entries are left out');
ok(!/<script>alert/.test(out) && /&lt;script&gt;/.test(out), 'course names are escaped');
ok(['Employee name', 'Training date', 'Employee signature', 'Facilitator/ Instructor', 'Course/Training Descriptions'].every(h => out.includes(h)), 'the five column headings');
ok(!/CAREGIVER SIGNATURE|ADMINISTRATOR SIGNATURE|DATE COMPLETED/.test(out), 'no signature block at the bottom');
ok(!/<img/.test(out), 'nobody signed: the signature cells are blank');
const signed = t22TrainingReportHtml({ facilityName: '', staffName: 'Jo', year: 2026, entries: [
  { topic: 'Phone policy', hours: null, training_date: '2026-04-01', signer_name: 'Jo <b>', signed_at: '2026-04-01T18:00:00Z', signature_image: 'data:image/png;base64,iVBOR=' },
  { topic: 'Bad', hours: null, training_date: '2026-04-02', signature_image: 'data:image/png;base64,x" onerror="alert(1)' }] });
ok((signed.match(/<img/g) || []).length === 1 && /e-signed 04\/01\/2026/.test(signed) && /Jo &lt;b&gt;/.test(signed), 'a signature shows with name and date, escaped');
ok(!/onerror/.test(signed), 'a malformed signature value is not written into the page');
ok(/As recorded in Title22/.test(out) && /does not say whether any requirement is met/.test(out), 'says "as recorded", claims no requirement is met');
ok(!/(meets?|satisf|complian|DSS)/i.test(out.replace('does not say whether any requirement is met','')), 'no compliance claim anywhere else');
const empty = t22TrainingReportHtml({ facilityName: '', staffName: 'X', year: 2024, entries });
ok(/No training entries saved for this year/.test(empty) && />0</.test(empty), 'empty year prints a clear line and 0 hours');
console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
