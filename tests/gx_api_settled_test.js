#!/usr/bin/env node
/* ─── SETTLED DAILY SALES FROM gx-api, BEHIND A SWITCH — settledSalesRows_ (apps-script/Code.gs) ──
 *
 *   RUN:  node tests/gx_api_settled_test.js
 *
 * Crew's one reader of settled daily sales is storeTotals_, the independent check that BLOCKS PAY
 * APPROVAL when staff sales disagree with Dutchie's closing report. The switch is the Script Property
 * SALES_DATA_SOURCE: unset/'sheets' = GXCore.getSalesDaily (GX Core's Sheets cache), 'api' = gx-api.
 * The FALLBACK is the safety property: gx-api's answer is used only when EVERY store's request is a
 * 200, ok:true, with a row for EVERY day asked. Anything else sends the WHOLE call to GX Core.
 *
 *   §1 exactly one direct GXCore.getSalesDaily( call (inside coreSalesDaily_); storeTotals_ uses the helper
 *   §2 switch off: no fetch at all
 *   §3 switch on, all stores clean: gx-api rows, one fetchAll, secret in a header and never the URL
 *   §4 fallback: non-200, ok:false, short, duplicate day, one store of six failing, thrown fetch,
 *      a row for another store, a row out of range, no registry, no secret, bad range
 *   §5 the datasource route: secret-gated, reads with no `set`, refuses an unknown value,
 *      refuses api with no local secret, reports the last read's source
 *   §5b check=yes: both sources for one range, compared store by store, nothing recorded
 *   §6 storeTotals_ end to end on the api path
 *
 * Everything runs the SHIPPED code, lifted from between the gx-settled markers. Nothing is copied.
 */
'use strict';
const fs = require('fs');
const path = require('path');
let fail = 0, pass = 0;
const ok = (l, c) => c ? (pass++, console.log('  ✓ ' + l)) : (fail++, console.log('  ✗ ' + l));
const eq = (l, a, b) => { const A = JSON.stringify(a), B = JSON.stringify(b); ok(l + (A === B ? '' : ' — got ' + A + ', want ' + B), A === B); };

const REPO = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(REPO, 'apps-script', 'Code.gs'), 'utf8');
const SECRET = ['unit', 'test', 'deploy', 'value'].join('-');   // assembled: the push gate scans literals

function fnSrc(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('missing ' + name);
  let d = 0;
  for (let k = src.indexOf('{', i); k < src.length; k++) {
    if (src[k] === '{') d++;
    else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); }
  }
  throw new Error('unbalanced ' + name);
}
/** A function's text up to the next top-level function (for ones holding a '{' in a string). */
function fnTo(src, name) {
  const i = src.indexOf('\nfunction ' + name + '(');
  if (i < 0) throw new Error('missing ' + name);
  const j = src.indexOf('\nfunction ', i + 10);
  return src.slice(i, j < 0 ? src.length : j).replace(/\n\/\*[\s\S]*$/, (m) => (/\*\/\s*$/.test(m) ? '' : m));
}
/** Strip // and block comments so prose ABOUT the call is not counted as a call. */
function code(src) { return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1'); }

const b = SRC.indexOf('gx-settled:begin'), e = SRC.indexOf('/* gx-settled:end */');
if (b < 0 || e < b) { console.log('  ✗ the gx-settled markers are gone from Code.gs'); process.exit(1); }
const SETTLED = '/*' + SRC.slice(b, e);

const CORE = [
  { store_id: 'bend',        dutchie_name: 'Bend' },
  { store_id: 'center',      dutchie_name: 'Center' },
  { store_id: 'commercial',  dutchie_name: 'Commercial' },
  { store_id: 'hillsboro',   dutchie_name: 'Hillsboro' },
  { store_id: 'portland-rd', dutchie_name: 'Portland Rd' },
  { store_id: 'river-rd',    dutchie_name: 'River Rd' },
];
const IDS = CORE.map((s) => s.store_id);
const FROM = '2026-11-01', TO = '2026-11-03';
const DAYS = ['2026-11-01', '2026-11-02', '2026-11-03'];
const CORE_ROWS = [{ date: FROM, store: 'bend', net: 1, orders: 1 }];

let props, fetches, single, coreCalls, respond, stores, storesThrow, cache, cacheThrows, coreRows;

function apiRows(id, days, net) { return days.map((d) => ({ date: d, store: id, net: net, orders: 10 })); }
function resp(code, body) {
  return { getResponseCode: () => code, getContentText: () => (typeof body === 'string' ? body : JSON.stringify(body)) };
}
function storeOf(req) { return decodeURIComponent(/[?&]store=([^&]*)/.exec(req.url)[1]); }
function allClean(reqs) { return reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS, 100) })); }

function build() {
  fetches = []; single = []; coreCalls = []; cache = {}; cacheThrows = false;
  const GXCore = {
    getStores: function () { if (storesThrow) throw new Error('down'); return stores; },
    getSalesDaily: function (s, f, t) { coreCalls.push([s, f, t]); return coreRows; },
  };
  const PropertiesService = { getScriptProperties: () => ({
    getProperty: (k) => Object.prototype.hasOwnProperty.call(props, k) ? props[k] : null,
    setProperty: function (k, v) { props[k] = String(v); return this; },
  }) };
  const CacheService = { getScriptCache: () => ({
    get: (k) => { if (cacheThrows) throw new Error('cache down'); return Object.prototype.hasOwnProperty.call(cache, k) ? cache[k] : null; },
    put: (k, v) => { if (cacheThrows) throw new Error('cache down'); cache[k] = v; },
  }) };
  const UrlFetchApp = {
    /* Only deploySecretOk_'s ask-GX-Core path uses a single fetch (when no local secret is held). */
    fetch: (url) => { single.push(url); return resp(200, { ok: /secret=unit-test-deploy-value/.test(url) }); },
    fetchAll: (reqs) => { fetches.push(reqs); return respond(reqs); },
  };
  const Utilities = { formatDate: (d, tz, fmt) => (tz === 'America/Los_Angeles' && fmt === 'yyyy-MM-dd' ? '2026-11-15' : 'WRONG-ZONE'),
                      computeDigest: (a, s) => Array.from(Buffer.from(String(s))), base64Encode: (x) => Buffer.from(x).toString('base64'),
                      DigestAlgorithm: { SHA_256: 'sha256' } };
  return new Function('GXCore', 'PropertiesService', 'CacheService', 'UrlFetchApp', 'Utilities', 'Logger',
    'var GXCORE_URL = "https://core.example/exec";\nfunction scrubSecrets_(s) { return String(s); }\n' +
    fnTo(SRC, 'deploySecretOk_') + '\n' + SETTLED + '\n' +
    'var TOTALS_SALES_TOL_PCT = 0.5, TOTALS_TXN_TOL_PCT = 2.0, STORE_TOTALS_CACHE_S = 600;\n' +
    fnSrc(SRC, 'ppWindow_') + '\n' + fnSrc(SRC, 'ppDaysBetween_') + '\n' + fnSrc(SRC, 'storeTotals_') + '\n' +
    'return { settledSalesRows_: settledSalesRows_, datesInclusive_: datesInclusive_, dataSourceRoute_: dataSourceRoute_, ' +
    'storeTotals_: storeTotals_, lastSettledSource_: lastSettledSource_ };'
  )(GXCore, PropertiesService, CacheService, UrlFetchApp, Utilities, { log: () => {} });
}

function fresh(source) {
  props = { GX_DEPLOY_SECRET: SECRET };
  if (source !== undefined) props.SALES_DATA_SOURCE = source;
  stores = CORE.slice(); storesThrow = false; respond = allClean; coreRows = CORE_ROWS;
  return build();
}
const last = (A) => A.lastSettledSource_();

/* §1 ─────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n§1 One direct GXCore.getSalesDaily call, and storeTotals_ goes through the helper');
{
  const files = ['apps-script/Code.gs', 'crew.js', 'index.html'].filter((f) => fs.existsSync(path.join(REPO, f)));
  ok('found the engine (floor, so an empty listing cannot pass)', files.indexOf('apps-script/Code.gs') === 0);
  const hits = [];
  files.forEach(function (f) {
    const src = code(fs.readFileSync(path.join(REPO, f), 'utf8'));
    const re = /GXCore\s*(?:\.\s*getSalesDaily|\[\s*['"]getSalesDaily['"]\s*\])\s*\(/g;
    let m;
    while ((m = re.exec(src))) {
      const before = src.slice(0, m.index);
      const fn = /function\s+([A-Za-z0-9_$]+)\s*\(/.exec(before.slice(before.lastIndexOf('\nfunction ')));
      hits.push(f + ':' + (fn ? fn[1] : '?'));
    }
  });
  eq('exactly one call, inside coreSalesDaily_', hits, ['apps-script/Code.gs:coreSalesDaily_']);
  ok('storeTotals_ reads through settledSalesRows_(\'\', …)', /settledSalesRows_\(''\s*,\s*w\.from\s*,\s*w\.to\)/.test(code(fnSrc(SRC, 'storeTotals_'))));
  ok('the router wires ?action=datasource to dataSourceRoute_', /case 'datasource':\s*return json_\(dataSourceRoute_\(p\)/.test(code(fnSrc(SRC, 'route_'))));
}

/* §2 ─────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n§2 Switch off: no fetch at all');
[undefined, 'sheets', '', 'nonsense', 'API '].forEach(function (v) {
  const A = fresh(v);
  const label = 'SALES_DATA_SOURCE=' + JSON.stringify(v);
  const rows = A.settledSalesRows_('', FROM, TO);
  if (v === 'API ') { eq(label + ' counts as on (case and spaces forgiven)', fetches.length, 1); return; }
  eq(label + ': no request made', fetches.length, 0);
  eq(label + ': GX Core asked once, same arguments', coreCalls, [['', FROM, TO]]);
  eq(label + ': GX Core rows returned', rows, CORE_ROWS);
  eq(label + ': recorded as gxcore, switch off', [last(A).source, last(A).why], ['gxcore', 'switch off']);
});

/* §3 ─────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n§3 Switch on, every store clean: gx-api answers');
{
  const A = fresh('api');
  const rows = A.settledSalesRows_('', FROM, TO);
  eq('one fetchAll', fetches.length, 1);
  eq('one request per active registry store, by store_id', fetches[0].map(storeOf), IDS);
  ok('secret travels in the x-gx-secret header', fetches[0].every((r) => r.headers['x-gx-secret'] === SECRET));
  ok('secret never in the URL', fetches[0].every((r) => r.url.indexOf(SECRET) === -1 && !/secret=/.test(r.url)));
  ok('muteHttpExceptions on, so a 500 is a code not a throw', fetches[0].every((r) => r.muteHttpExceptions === true));
  ok('right endpoint and range', fetches[0].every((r) => r.url.indexOf('https://gx-api.greencross.workers.dev/v1/sales/daily?store=') === 0 &&
    r.url.indexOf('from=' + FROM) > 0 && r.url.indexOf('to=' + TO) > 0));
  eq('GX Core not asked', coreCalls.length, 0);
  eq('6 stores x 3 days of rows', rows.length, 18);
  eq('recorded as gx-api, no reason, the range', [last(A).source, last(A).why, last(A).store, last(A).from, last(A).to], ['gx-api', '', '', FROM, TO]);
  ok('stamped with an instant', /^\d{4}-\d{2}-\d{2}T/.test(last(A).at));

  const B = fresh('api');
  B.settledSalesRows_('River Rd', FROM, TO);
  eq('a Dutchie name is asked by its store_id', fetches[0].map(storeOf), ['river-rd']);
  const C = fresh('api');
  C.settledSalesRows_('Somewhere Else', FROM, TO);
  eq('a store not on the registry is not asked', fetches.length, 0);
  eq('…and goes to GX Core, saying why', [coreCalls.length, last(C).why], [1, 'unknown store']);
}

/* §4 ─────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n§4 Any doubt sends the WHOLE call to GX Core');
function falls(label, setup, why) {
  const A = fresh('api');
  setup(A);
  const rows = A.settledSalesRows_('', FROM, TO);
  eq(label + ': GX Core rows', rows, CORE_ROWS);
  eq(label + ': GX Core asked once for the whole call', coreCalls, [['', FROM, TO]]);
  if (why) eq(label + ': the reason is recorded', last(A).why, why);
}
falls('every store 500', () => { respond = (reqs) => reqs.map(() => resp(500, 'oops')); }, 'bend: http_500');
falls('ok:false', () => { respond = (reqs) => reqs.map((r) => resp(200, { ok: false, rows: apiRows(storeOf(r), DAYS, 1) })); }, 'bend: not ok');
falls('2 of 3 days', () => { respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS.slice(0, 2), 1) })); }, 'bend: short: 2 of 3 days');
falls('a duplicated day', () => { respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), [DAYS[0], DAYS[0], DAYS[1], DAYS[2]], 1) })); }, 'bend: duplicate date 2026-11-01');
['http', 'okfalse', 'short', 'garbage'].forEach(function (kind) {
  falls('river ' + kind + ' (five stores fine)', () => {
    respond = (reqs) => reqs.map(function (r) {
      if (storeOf(r) !== 'river-rd') return resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS, 100) });
      if (kind === 'http') return resp(503, '');
      if (kind === 'okfalse') return resp(200, { ok: false });
      if (kind === 'short') return resp(200, { ok: true, rows: apiRows('river-rd', DAYS.slice(1), 100) });
      return resp(200, '<html>not json');
    });
  });
});
falls('a thrown fetch', () => { respond = () => { throw new Error('Address unavailable: https://gx-api.greencross.workers.dev/v1/sales/daily'); }; }, 'fetch failed');
falls('a row naming another store', () => { respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r) === 'bend' ? 'center' : storeOf(r), DAYS, 1) })); }, 'bend: row for another store');
falls('a row outside the range', () => { respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), DAYS.concat(['2026-11-04']), 1) })); }, 'bend: row outside the range');
falls('fewer responses than requests', () => { respond = (reqs) => reqs.slice(1).map(() => resp(200, { ok: true, rows: [] })); }, 'missing responses');
falls('registry threw', () => { storesThrow = true; }, 'no store list from Core');
falls('registry empty', () => { stores = []; }, 'no store list from Core');
falls('a registry row with no store_id', () => { stores = CORE.concat([{ store_id: '' }]); }, 'store list incomplete');
falls('no GX_DEPLOY_SECRET on this script', () => { delete props.GX_DEPLOY_SECRET; }, 'no GX_DEPLOY_SECRET');
{
  const A = fresh('api');
  A.settledSalesRows_('', '2025-01-01', TO);
  A.settledSalesRows_('', TO, FROM);
  eq('a range over 400 days, or an inverted one, is never asked', fetches.length, 0);
  eq('…both answered by GX Core', coreCalls.length, 2);
}
{
  const A = fresh('api');
  cacheThrows = true;
  eq('a cache failure never fails the read', A.settledSalesRows_('', FROM, TO).length, 18);
}

/* §5 ─────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n§5 ?action=datasource');
{
  const A = fresh();
  const call = (p) => A.dataSourceRoute_(Object.assign({}, p));
  eq('no secret → refused', call({}).ok, false);
  eq('wrong secret → refused', call({ secret: 'nope', set: 'api' }).ok, false);
  ok('…and nothing written', !('SALES_DATA_SOURCE' in props));
  eq('read with no set (nothing read yet: last is null)', call({ secret: SECRET }), { ok: true, app: 'crew', now: 'sheets', last: null, has_secret: true });
  eq('set=api', call({ secret: SECRET, set: 'api' }), { ok: true, app: 'crew', was: 'sheets', now: 'api', has_secret: true });
  eq('property written', props.SALES_DATA_SOURCE, 'api');
  ['constructor', '__proto__', 'toString', 'live'].forEach((bad) => eq('refuses ' + bad, call({ secret: SECRET, set: bad }).ok, false));
  eq('empty set reads', call({ secret: SECRET, set: '' }).now, 'api');
  eq('a refusal leaves it as it was', props.SALES_DATA_SOURCE, 'api');
  eq('set=sheets rolls back', call({ secret: SECRET, set: 'sheets' }).now, 'sheets');

  A.settledSalesRows_('', FROM, TO);
  const r = call({ secret: SECRET });
  eq('the read reports the last read\'s source and why', [r.last.source, r.last.why, r.last.from, r.last.to], ['gxcore', 'switch off', FROM, TO]);
  ok('the reply never carries the secret', JSON.stringify(r).indexOf(SECRET) === -1);
}
{
  /* No local secret: the gate still works by asking GX Core, but api is refused — it could only fall back. */
  const A = fresh();
  delete props.GX_DEPLOY_SECRET;
  const r = A.dataSourceRoute_({ secret: SECRET });
  eq('no local secret: the read still answers and says so', [r.ok, r.has_secret], [true, false]);
  const s = A.dataSourceRoute_({ secret: SECRET, set: 'api' });
  eq('…and set=api is refused, nothing written', [s.ok, 'SALES_DATA_SOURCE' in props], [false, false]);
  ok('…naming the missing property', /GX_DEPLOY_SECRET/.test(s.error));
}

console.log('\n§5b ?action=datasource&check=yes — both sources, same range, store by store');
{
  const D14 = []; for (let i = 1; i <= 14; i++) D14.push('2026-11-' + (i < 10 ? '0' : '') + i);
  const A = fresh('sheets');
  coreRows = [].concat.apply([], IDS.map((id) => apiRows(id, D14, 100)));
  respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), D14, 100) }));
  const r = A.dataSourceRoute_({ secret: SECRET, check: 'yes' });
  eq('default range: the 14 Los Angeles days ending yesterday', [r.from, r.to], ['2026-11-01', '2026-11-14']);
  eq('asks gx-api even with the switch off, and GX Core once', [fetches.length, coreCalls.length], [1, 1]);
  eq('identical sources match', [r.ok, r.match, Object.keys(r.stores).length], [true, true, 6]);
  eq('per store: net, orders and days on each side', r.stores.bend, { core: { net: 1400, orders: 140, days: 14 }, api: { net: 1400, orders: 140, days: 14 }, same: true });
  eq('a check is not recorded as the last pay read', last(A), null);
  eq('the switch is untouched', props.SALES_DATA_SOURCE, 'sheets');

  const B = fresh('api');
  coreRows = [].concat.apply([], IDS.map((id) => apiRows(id, D14, 100)));
  respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), D14, storeOf(r) === 'center' ? 100.01 : 100) }));
  const s = B.dataSourceRoute_({ secret: SECRET, check: 'yes', from: '2026-11-01', to: '2026-11-14' });
  eq('a cent apart at one store is NOT a match', [s.match, s.stores.center.same, s.stores.bend.same], [false, false, true]);

  const C = fresh('api');
  respond = (reqs) => reqs.map(() => resp(503, ''));
  const t = C.dataSourceRoute_({ secret: SECRET, check: 'yes', from: '2026-11-01', to: '2026-11-03' });
  eq('gx-api unusable: no match, and it says why', [t.match, t.api_why], [false, 'bend: http_503']);
  eq('a bad range is refused', C.dataSourceRoute_({ secret: SECRET, check: 'yes', from: '2026-11-03', to: '2026-11-01' }).ok, false);
  eq('check needs the secret too', C.dataSourceRoute_({ check: 'yes' }).ok, false);
}

/* §6 ─────────────────────────────────────────────────────────────────────────────────────────── */
console.log('\n§6 storeTotals_ on the api path');
{
  const live = { payPeriod: { start: '2026-11-01', end: '2026-11-14', current: false },
                 stores: {} };
  const D14 = []; for (let i = 1; i <= 14; i++) D14.push('2026-11-' + (i < 10 ? '0' : '') + i);
  IDS.forEach((id) => { live.stores[id] = { sales: 1400, txns: 140 }; });
  const A = fresh('api');
  respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), D14, 100) }));
  const t = A.storeTotals_(live, false);
  eq('gx-api rows reconcile exactly: ok, six stores', [t.state, t.stores.length], ['ok', 6]);
  eq('…and GX Core was not asked', coreCalls.length, 0);

  const B = fresh('api');
  coreRows = [];
  respond = (reqs) => reqs.map((r) => resp(200, { ok: true, rows: apiRows(storeOf(r), D14.slice(1), 100) }));
  const u = B.storeTotals_(live, false);
  eq('a short gx-api answer is NOT read as a mismatch: GX Core is asked instead', coreCalls, [['', '2026-11-01', '2026-11-14']]);
  eq('…and an empty GX Core answer is unchecked, which blocks — never ok', u.state, 'unchecked');
}

console.log('\n§7 Calendar arithmetic');
{
  const A = fresh();
  eq('a DST change does not drop or double a day', A.datesInclusive_('2026-11-01', '2026-11-02'), ['2026-11-01', '2026-11-02']);
  eq('month end', A.datesInclusive_('2026-02-27', '2026-03-01'), ['2026-02-27', '2026-02-28', '2026-03-01']);
  eq('a fortnight', A.datesInclusive_('2026-11-01', '2026-11-14').length, 14);
}

console.log('\ngx_api_settled: ' + (fail ? fail + ' FAILED (of ' + (fail + pass) + ')' : 'all ' + pass + ' passed'));
process.exit(fail ? 1 : 0);
