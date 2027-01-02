// node tests/custom-training.test.mjs
// A home's own trainings: the status rules, extracted from custom-training.js
// between its markers, so what is tested is the code the page runs.
import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../custom-training.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
let fails = 0;
const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fails++; };
const a = src.indexOf('// === CUSTOM TRAINING (pure'), b = src.indexOf('// === END CUSTOM TRAINING ===');
ok(a >= 0 && b > a, 'markers present');
const { t22CtStatus: S, t22CtAddMonths, t22CtApplies, t22CtEntries, t22CtReportRecords, t22CtHistory } = new Function(src.slice(a, b) + '\nreturn{t22CtStatus,t22CtAddMonths,t22CtApplies,t22CtEntries,t22CtReportRecords,t22CtHistory};')();
const log = [{ id: 't1', staff_id: 's', topic: 'Renamed course' }, { id: 't2', staff_id: 's', topic: 'phone policy' }, { id: 't3', staff_id: 's', topic: 'Other' }, { id: 't4', staff_id: 'x', topic: 'Phone Policy' }];
ok(t22CtEntries({ id: 'i', title: 'Phone Policy' }, { id: 's' }, [{ item_id: 'i', staff_id: 's', training_id: 't1' }], log).map(t => t.id).join() === 't1,t2', "an item's entries: linked by record or named after it, this person only");
const item = { id: 'i', title: 'Phone Policy', interval_months: 12, due_days: 30, created_at: '2026-06-01T10:00:00Z', applies_all: true };
const vet = { id: 's', hire_date: '2020-01-01' }, hire = { id: 's', hire_date: '2026-08-01' };
const rec = d => [{ item_id: 'i', staff_id: 's', done_on: d }];
ok(S(item, vet, [], [], '2026-06-15').due === '2026-07-01', 'existing staff: days count from the day it was added');
ok(S(item, hire, [], [], '2026-08-02').due === '2026-08-31', 'new hire: days count from hire');
ok(S(item, vet, [], [], '2026-07-02').state === 'overdue', 'past the first due date');
ok(S(item, vet, rec('2026-06-10'), [], '2026-07-02').state === 'done', 'acknowledged is done');
ok(S(item, vet, rec('2026-06-10'), [], '2027-05-20').state === 'due_soon', 'due soon inside 30 days');
ok(S(item, vet, rec('2026-06-10'), [], '2027-06-11').state === 'overdue', 'a year later it is overdue');
ok(S(item, vet, [], [{ staff_id: 's', topic: ' phone policy ', training_date: '2026-06-05' }], '2026-07-02').last === '2026-06-05', 'a logged course with the topic name completes it');
ok(S(item, vet, [], [{ staff_id: 'other', topic: 'Phone Policy', training_date: '2026-06-05' }], '2026-07-02').state === 'overdue', "someone else's entry does not");
ok(S({ ...item, interval_months: 0 }, vet, rec('2020-01-01'), [], '2030-01-01').state === 'done', 'once only stays done');
ok(t22CtAddMonths('2026-08-31', 6) === '2027-02-28', 'month end is held');
ok(t22CtApplies({ applies_all: false, staff_ids: ['s'] }, 's') && !t22CtApplies({ applies_all: false, staff_ids: [] }, 's') && !t22CtApplies({ applies_all: true, active: false }, 's'), 'who it applies to');
ok(/<script src="\/custom-training\.js\?v=[0-9a-f]+"><\/script>/.test(html) && html.includes('html:t22CtBlocksFor(s)'), 'wired into the Training tab');
const recs = [
  { id: 'a', item_id: 'i', staff_id: 's', method: 'logged', done_on: '2026-12-01', training_id: null },
  { id: 'b', item_id: 'i', staff_id: 's', method: 'acknowledged', done_on: '2026-12-01' },
  { id: 'c', item_id: 'j', staff_id: 's', method: 'logged', done_on: '2026-12-02', training_id: null },
  { id: 'd', item_id: 'k', staff_id: 's', method: 'logged', done_on: '2026-12-03', training_id: 't1' },
  { id: 'e', item_id: 'j', staff_id: 'x', method: 'logged', done_on: '2026-12-02', training_id: null }];
ok(t22CtReportRecords(recs, 's').map(r => r.id).join() === 'b,c', 'report: completions without hours once per day; entries with hours are not repeated');
const dated = { id: 'h', title: 'HIV', interval_months: 24, due_days: 30, first_due: '2027-06-30', applies_all: true };
const at = (done, today, hire) => { const r = S(dated, { id: 's', hire_date: hire || null }, done.map(d => ({ item_id: 'h', staff_id: 's', done_on: d })), [], today); return r.state + ' ' + r.due; };
ok(at([], '2027-01-01') === 'due 2027-06-30', 'set date: to do, due on that date');
ok(at([], '2027-06-10') === 'due_soon 2027-06-30' && at([], '2027-07-01') === 'overdue 2027-06-30', 'set date: due soon, then overdue');
ok(at(['2027-03-01'], '2027-04-01') === 'done 2029-06-30', 'done early moves to the date 2 years on');
ok(at(['2027-07-10'], '2027-07-11') === 'done 2029-06-30', 'done late clears it; next date stays fixed');
ok(at(['2020-01-01'], '2027-07-01') === 'overdue 2027-06-30', 'an old completion does not count');
ok(at(['2027-03-01', '2027-04-01'], '2029-07-01') === 'overdue 2029-06-30', 'two in one cycle do not cover the next');
ok(at([], '2028-01-05', '2028-01-01') === 'due 2029-06-30', 'hired after the first date: starts at the next one');
// Jinsoo, Jan 1, 2027: the next round is a new training; earlier ones stay.
const yr = { ...dated, interval_months: 12, first_due: '2025-12-31', created_at: '2026-12-31' };
const st = (done, today) => S(yr, { id: 's' }, done.map(d => ({ item_id: 'h', staff_id: 's', done_on: d })), [], today);
ok(st(['2026-12-31'], '2026-12-31').state === 'done', 'done on its date stays done that day');
ok(st(['2026-12-31'], '2027-01-01').state === 'due' && st(['2026-12-31'], '2027-01-01').due === '2027-12-31', 'the day after, the next one is to do');
ok(st(['2026-12-31', '2027-01-02'], '2027-01-03').state === 'done', 'completing it makes it done again');
const hist = (done, today, over) => t22CtHistory({ ...yr, ...over }, { id: 's' }, done.map(d => ({ item_id: 'h', staff_id: 's', done_on: d })), [], today).map(h => h.due + ' ' + h.done).join(', ');
ok(hist(['2026-12-31', '2027-03-01'], '2027-03-02') === '2026-12-31 2026-12-31, 2027-12-31 2027-03-01', 'history keeps each round with its due date');
ok(hist([], '2028-01-05') === '2026-12-31 null, 2027-12-31 null', 'missed rounds show; one before it was added does not');
ok(hist(['2027-02-01'], '2027-03-01', { created_at: '2025-01-01' }) === '2025-12-31 null, 2026-12-31 2027-02-01', 'a late completion clears the date just missed');
ok(hist(['2026-06-10', '2027-06-01'], '2027-06-02', { first_due: null }) === 'null 2026-06-10, 2027-06-10 2027-06-01', 'no set date: each completion, with the date it met');
console.log(fails ? `\n${fails} FAILURES` : '\nall passed');
process.exit(fails ? 1 : 0);
