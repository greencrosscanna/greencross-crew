/*
 * The OLCC permit card is read-only, always (Sky, 2026-12-07).
 *
 * Mike's bug asked where the effective date goes on the no-permit form. Sky's answer: no hand
 * entry at all — a "Pull from METRC" button that runs the 5am read now (metrc_permit_sync with
 * confirm=yes) and reloads, so METRC's own match appears as the "Record this permit" question.
 * This pins that the card has no inputs and that the button calls the existing route.
 */
const fs = require('fs');
const path = require('path');

const JS = fs.readFileSync(path.join(__dirname, '..', 'crew.js'), 'utf8');

let fail = 0, pass = 0;
const ok = (label, cond) => { if (cond) { pass++; console.log('  ✓ ' + label); } else { fail++; console.log('  ✗ ' + label); } };

const start = JS.indexOf('function permitCard(');
const end = JS.indexOf('function linksCard(');
ok('permitCard and linksCard are both found', start > 0 && end > start);
const card = JS.slice(start, end);

console.log('\nNo hand entry');
ok('the card builds no input', !/el\('input'/.test(card));
ok('the card writes no field', !/postField\(/.test(card));

console.log('\nPull from METRC');
ok('the button is labeled "Pull from METRC"', card.includes("'Pull from METRC'"));
ok('it runs metrc_permit_sync with confirm=yes', /Engine\.jsonp\('metrc_permit_sync',\s*\{ token: token\(\), confirm: 'yes' \}/.test(card));
ok('it reloads the roster so the METRC question appears', /await boot\(true\)/.test(card));
ok('it tells the person whether METRC found a match', /itemsFor\(id\)\.some\(function \(it\) \{ return it\.kind === 'metrc_permit'; \}\)/.test(card));

console.log('\nIssue date');
ok('a filled-in permit shows its issue date', /'Issued ' \+ row\.permit_granted/.test(card));

console.log('\npermit pull: ' + pass + ' passed' + (fail ? ', ' + fail + ' FAILED' : ''));
process.exit(fail ? 1 : 0);
