/*
 * Snooze a note (Mike's request, 2026-12-07): hide it until a day, then it comes back on its own.
 * And the bug found building it: a permit note's decision key ends in the constant 'renew', so
 * handling one person's expiring permit silenced every later renewal of theirs too.
 *
 * Part 1 drives decisionHides_ directly — the rule that decides whether a recorded decision still
 * hides an item. Part 2 runs the real review_resolve route through tests/whole_engine_harness.js
 * (today there is 2026-10-13, Pacific).
 */
const fs = require('fs');
const path = require('path');
const { world } = require('./whole_engine_harness.js');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(process.env.CODE_GS || path.join(ROOT, 'apps-script', 'Code.gs'), 'utf8');
const JS = fs.readFileSync(path.join(ROOT, 'crew.js'), 'utf8');

let fail = 0, pass = 0;
const ok = (label, cond) => { if (cond) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label); } };
process.on('uncaughtException', (e) => {
  console.log('  ✗ the suite crashed: ' + String((e && e.stack) || e).split('\n').slice(0, 3).join(' | ').slice(0, 400));
  process.exit(1);
});

const W0 = world(SRC);
const hides = W0.g('decisionHides_');
const T = '2026-12-07';

console.log('\nSnooze');
ok('hidden before the wake day', hides({ chose: 'snooze', snooze_until: '2027-01-06' }, 'missing_field', '', T) === true);
ok('back ON the wake day', hides({ chose: 'snooze', snooze_until: T }, 'missing_field', '', T) === false);
ok('back after it', hides({ chose: 'snooze', snooze_until: '2026-12-01' }, 'missing_field', '', T) === false);
ok('a snooze with no day hides nothing', hides({ chose: 'snooze', snooze_until: '' }, 'missing_field', '', T) === false);
ok('a wake day Sheets turned into a date cell still reads right',
   hides({ chose: 'snooze', snooze_until: 'Wed Jan 06 2027 00:00:00 GMT-0800 (Pacific Standard Time)' }, 'missing_field', '', T) === true);
ok('a permit note can be snoozed too', hides({ chose: 'snooze', snooze_until: '2027-01-06', value: '2027-02-01' }, 'permit_expiring', '2027-02-01', T) === true);
ok('no decision hides nothing', hides(undefined, 'missing_field', '', T) === false);
ok('an ordinary keep/dismiss still hides for good', hides({ chose: 'dismiss', value: 'x' }, 'missing_field', '', T) === true);

console.log('\nPermit decisions count for ONE expiry date');
ok('handled for this expiry: hidden', hides({ chose: 'keep', value: '2027-02-01' }, 'permit_expiring', '2027-02-01', T) === true);
ok('renewed since (new expiry): back', hides({ chose: 'keep', value: '2025-02-01' }, 'permit_expiring', '2027-02-01', T) === false);
ok('expired note: same rule', hides({ chose: 'dismiss', value: '2025-02-01' }, 'permit_expired', '2026-11-01', T) === false);
ok('older accept (value "renew") made inside this expiry\'s 90-day window: still hidden',
   hides({ chose: 'accept', value: 'renew', decided_at: '2026-12-01T18:00:00.000Z' }, 'permit_expiring', '2027-02-01', T) === true);
ok('older accept made BEFORE this window opened (an earlier renewal): back',
   hides({ chose: 'accept', value: 'renew', decided_at: '2024-12-01T18:00:00.000Z' }, 'permit_expiring', '2027-02-01', T) === false);
ok('an unreadable current expiry keeps the old behavior (hidden)', hides({ chose: 'keep', value: '2025-02-01' }, 'permit_expiring', '', T) === true);

console.log('\nThe route');
const items = (W) => (W.get({ action: 'review', token: 'T-mike' }).items || []);
{
  const W = world(SRC);
  const list = items(W);
  ok('the fixture has at least one open note', list.length > 0);
  const it = list[0];
  const before = W.book();
  const bad = [
    ['no day', {}, /date to wake/],
    ['not a date', { until: 'next month' }, /date to wake/],
    ['a day that does not exist', { until: '2026-11-31' }, /date to wake/],
    ['today', { until: '2026-10-13' }, /after today/],
    ['the past', { until: '2026-10-01' }, /after today/],
    ['more than a year', { until: '2027-10-14' }, /at most 365/],
  ];
  bad.forEach(([label, extra]) => {
    const r = W.get(Object.assign({ action: 'review_resolve', token: 'T-mike', id: it.id, choice: 'snooze' }, extra));
    ok('refused: ' + label + ' — "' + (r && r.error) + '"', r && r.ok === false && bad.find((b) => b[0] === label)[2].test(String(r.error)));
  });
  ok('…and nothing was written', W.book() === before);

  const v = W.get({ action: 'review_resolve', token: 'T-view', id: it.id, choice: 'snooze', until: '2026-11-12' });
  ok('a read-only session cannot snooze', v && v.ok === false);

  const r = W.get({ action: 'review_resolve', token: 'T-mike', id: it.id, choice: 'snooze', until: '2026-11-12' });
  ok('a good snooze saves and says until when', r && r.ok === true && r.until === '2026-11-12' && /snoozed until 2026-11-12/.test(r.applied));
  ok('the note is gone from the list', !items(W).some((x) => x.id === it.id));
  const d = W.sheets.crew_decisions.data;
  ok('the decision row carries the wake day in the appended column',
     d[0][9] === 'snooze_until' && String(d[d.length - 1][9]) === '2026-11-12' && d[d.length - 1][4] === 'snooze');
  const other = items(W)[0];
  ok('(a second open note exists for the next check)', !!other && other.id !== it.id);
  const last = W.get({ action: 'review_resolve', token: 'T-mike', id: other.id, choice: 'snooze', until: '2027-10-13' });
  ok('exactly 365 days is allowed', last && last.ok === true && last.until === '2027-10-13');
}

console.log('\nThe screen');
{
  ok('both note lists offer a Snooze control', (JS.match(/acts\.appendChild\(snoozeControl\(it, box, btns\)\)/g) || []).length === 2);
  ok('presets are 1 week, 30 and 60 days, plus Pick a date', /\['7', '1 week'\], \['30', '30 days'\], \['60', '60 days'\], \['pick', 'Pick a date…'\]/.test(JS));
  ok('the wake day is counted from today in Los Angeles', /function snoozeDay\(n\) \{\s*var t = laToday\(\);/.test(JS));
  ok('it posts choice=snooze with the day', /if \(choice === 'snooze'\) q\.until = until;/.test(JS));
}

console.log('\nnote snooze: ' + pass + ' passed' + (fail ? ', ' + fail + ' FAILED' : ''));
process.exit(fail ? 1 : 0);
