/**
 * ============================================================================
 *  GX Crew — HR / People backend  (Apps Script)
 *  App key: crew.  doGet/doPost router in the GX Core spoke style.
 *  Binds GXCore (the shared brain) for identity, sales metrics, SPIFF payouts.
 *  See ../CLAUDE.md for the architecture + build order.
 *
 *  BOUNDARY (do not blur this):
 *    • GX Core owns canonical employee IDENTITY — employee_id, full_name, home_store,
 *      role_title, status, hire_date. One writer, many readers. We READ it, never fork it.
 *    • GX Crew owns the RICH ATTRIBUTES — shirt size, birthday, work anniversary (and later
 *      OLCC/METRC permits, badges, SwipeClock). Those live in OUR sheet, keyed to Core's
 *      employee_id. This file is the system of record for them.
 *
 *  PII POSTURE (birthdays are PII — read before changing):
 *    • We store birthday as MM-DD ONLY. No birth year, ever. A year would give us age, which
 *      we have no business need for and no right to hold; MM-DD supports every celebration
 *      feature we actually want. `normBirthday_` strips a year if one is submitted.
 *    • Roster read/write require a GX Core session with a `crew` grant (GXCore.requireAuth).
 *      The web app itself is ANYONE_ANONYMOUS (Apps Script needs that for JSONP), so the
 *      auth gate in code is the ONLY thing standing between the open internet and staff PII.
 *      Every handler that touches attributes must go through requireCrew_().
 *    • `celebrations` is the ONE endpoint Leaderboard consumes and it is deliberately
 *      PII-free: derived flags (today/upcoming, days away, years of service) and never a
 *      raw date. That asymmetry is the whole point of the split — see CLAUDE.md.
 * ============================================================================
 */
var GXCORE_URL = 'https://script.google.com/macros/s/AKfycbx9mjeCBbDpxNYaqBv2hyZaO1hpbGG6PZM9AebFdwl0UwkdtRCGSWrH-8ohEtdF1K_6/exec';
var STORE_TZ   = 'America/Los_Angeles';

/** Crew's own spreadsheet (created on first use; id cached in ScriptProperties). */
var CREW_SHEET_ID_PROP = 'CREW_SHEET_ID';
var ATTR_TAB           = 'crew_attributes';
var ATTR_HEADERS       = ['employee_id', 'name_key', 'full_name', 'shirt_size',
                          'birthday', 'work_anniversary', 'employee_number', 'wage',
                          'permit_number', 'permit_granted', 'permit_expires', 'permit_status',
                          'celebrations_opt_out', 'not_on_payroll', 'pay_type', 'digest_opt_in',
                          'updated_at', 'updated_by',
                          /* APPENDED 2026-08-27, after ATTR_HEADERS' own rule: only ever append.
                             Payroll matches on the legal name and Capstone's sheet writes it
                             "Kettler Michael C", so the initial is a real field, not something to
                             parse out of full_name — most people simply do not have a middle name
                             recorded, and guessing one onto a payroll file is worse than leaving it
                             out. Crew owns it because it is an HR attribute; GX Core's identity
                             slice stays exactly as it is. */
                          'middle_initial',
                          /* APPENDED 2026-08-30. WorkforceHub's own employee code, which is how a
                             timecard export names a person — the file carries a code and a name and
                             nothing else we hold. Matching on the name alone works until somebody
                             marries, and then a fortnight of hours silently attaches to nobody.
                             CREW'S, NOT GX CORE'S: Phase 0 sketched a swipeclock_id column on the
                             registry, but nothing outside Crew consumes hours, and putting it in
                             Core would need a library cut and a re-pin in five spokes to deliver a
                             field one app reads. Crew owns the rich attributes; this is one. */
                          'swipeclock_code',
                          /* APPENDED 2026-09-02. A FLOATER picks up shifts across stores rather
                             than working one, so Leaderboard sends them as SEVERAL rows — Drew
                             Phillips arrived as Portland (37 txn) and River (24) on the same
                             period, and a person split in two qualifies for nothing on either half.
                             DELIBERATELY NOT INFERRED FROM home_store = 'corporate'. That is where
                             Drew sits, and it is also where Mike (admin) and other corporate staff
                             sit who are not floaters at all — the same trap `pay_type` was written
                             to escape when `Admin` and `corporate` turned out to belong to hourly
                             staff too. Somebody has to say it, so this is a flag. */
                          'is_floater',
                          /* APPENDED 2026-11-02. The last day a retired person worked, YYYY-MM-DD,
                             a Los Angeles calendar day. Retiring used to record only THAT someone
                             left, and reports (the monthly staff loyalty report) need WHEN. Written
                             only by setRetired_; un-retiring clears it. CREW'S, NOT GX CORE'S: status
                             is identity, but a leaving date is an HR attribute and nothing outside
                             Crew needs it badly enough to cost a library cut. */
                          'retired_on',
                          /* APPENDED 2026-11-05. Has this person been handed their printed staff ID
                             badge (the label-maker one)? 'yes' or blank. A statement a human makes,
                             never inferred. Carried by every writer via attrFields_. */
                          'badge_issued',
                          /* APPENDED 2026-11-13. A PENDING badge request: the day it was asked for
                             (YYYY-MM-DD, Los Angeles), who asked (a GX user id) and whether it is a
                             `new` badge or a `replacement`. All three blank = nothing pending. Written
                             only by badgeRequest_, which clears them when the badge is made or the
                             request is withdrawn. No permit data lives here: the badge is printed
                             from the roster's own fields at the moment of printing. */
                          'badge_requested_on', 'badge_requested_by', 'badge_request_kind'];

/* The ATTRIBUTE columns — every ATTR_HEADER that is not an identity key or an audit stamp.
 *
 * DERIVED, NOT LISTED, and that is the whole point. writeAttrs_ writes the FULL row: it maps over the
 * sheet's headers and writes '' for anything the record omits. So any writer that rebuilds a record
 * from a hand-written field list silently BLANKS every column missing from that list.
 *
 * That already happened. `celebrations_opt_out` was added to ATTR_HEADERS but not to the four
 * hand-written lists, so assigning or setting an employee number cleared it — and the person
 * reappeared in the all-staff kiosk celebrations feed. The flag's own comment names the victim: Sky
 * holds employee_number 00 and rings nothing, so `assign_numbers` re-exposed exactly the person it
 * was written to protect.
 *
 * Deriving it means the next column added to ATTR_HEADERS is carried by every writer automatically,
 * instead of being dropped by whichever one nobody remembered to update.
 */
var ATTR_IDENTITY_COLS = ['employee_id', 'name_key', 'full_name'];
var ATTR_AUDIT_COLS    = ['updated_at', 'updated_by'];
function attrFields_() {
  return ATTR_HEADERS.filter(function (h) {
    return ATTR_IDENTITY_COLS.indexOf(h) === -1 && ATTR_AUDIT_COLS.indexOf(h) === -1;
  });
}

/* celebrations_opt_out: 'yes' keeps someone out of the kiosk celebrations feed.
 *
 * WHY A FLAG AND NOT A RULE. Some people are on the roster for ACCESS rather than for work —
 * Sky is the owner, holds employee_number 00, and rings nothing — and the all-staff kiosk
 * announcing his work anniversary is wrong. Every property that could be used to infer this
 * belongs to real staff too: `corporate` is Mike's and Tawny's home_store, and `Admin` is a
 * role people actually hold. So it cannot be derived; somebody has to say it.
 *
 * OPT-OUT, NOT OPT-IN, so an empty column means celebrate — every existing row keeps working
 * and a new hire is never silently left out by a field nobody knew to set.
 *
 * SCOPE: celebrations ONLY. It deliberately does not touch EoM eligibility, perks, or payroll,
 * because "don't announce my birthday on the kiosk" and "cannot be Employee of the Month" are
 * different claims and one should not quietly imply the other. If those need it, read it there
 * on purpose. */

/* Review queue. Conflicts are DETECTED live, never stored — the roster is the truth and a
 * stale conflict list would be worse than none. What IS stored is the DECISION, so a resolved
 * item stops resurfacing while a genuinely changed one comes back. */
var REVIEW_TAB      = 'crew_reviews';      // items reported by an import (HR/METRC, not engine-reachable)
var REVIEW_HEADERS  = ['review_id', 'kind', 'employee_id', 'name', 'field',
                       'current_value', 'proposed_value', 'source', 'detail', 'reported_at'];
var DECISION_TAB     = 'crew_decisions';   // what a human already ruled on
/* People Dutchie says work here that the registry has never heard of. Its OWN tab, deliberately
   not crew_reviews: reportConflicts_ replaces that one wholesale, so a nightly writer sharing it
   would delete every hand-filed item each time it ran. */
var PENDING_TAB      = 'crew_pending_hires';
var PENDING_HEADERS  = ['name_key', 'full_name', 'home_store', 'role_title',
                        'dutchie_employee_id', 'first_seen', 'last_seen'];
/* APPEND-ONLY. snooze_until (2026-12-07, Mike's request) is a Los Angeles day: a `snooze` decision
   hides the item until that day and then lets it back in on its own. */
var DECISION_HEADERS = ['decision_key', 'kind', 'employee_id', 'field', 'chose',
                        'value', 'decided_by', 'decided_at', 'note', 'snooze_until'];
var SNOOZE_MAX_DAYS = 365;

/** Alias tab: names that have been merged away, so an import never re-splits a person. */
var ALIAS_TAB     = 'crew_aliases';
var ALIAS_HEADERS = ['alias_key', 'alias_name', 'employee_id', 'merged_at', 'merged_by'];

/* Employee of the Month, one row per reign. APPEND-ONLY: a reign is never edited to record its
 * end, because the end is simply the moment the next row begins. A row with a blank employee_id
 * is the "deliberately nobody" marker — the same distinction cfg.eom draws by holding an empty
 * value rather than being deleted — and it closes the reign before it. */
var EOM_TAB     = 'crew_eom_history';
var EOM_HEADERS = ['employee_id', 'name', 'started_at', 'set_by', 'recorded_at', 'source'];

/** Attributes a manager may edit from the roster UI. Everything else is import-owned. */
var EDITABLE_ATTRS = ['shirt_size', 'birthday', 'work_anniversary', 'employee_number', 'wage'];

/* pay_type: how this person is paid, and therefore whether an empty `wage` is a GAP or a FACT.
 *
 *   ''  / 'hourly'  the default. `wage` is their hourly rate and its absence is a real gap.
 *   'salary'        salaried. There is no hourly rate to hold, so an empty wage is correct.
 *   'none'          not on payroll at all — the owner.
 *
 * A CLOSED SET, checked server-side like role_title, for the same reason: a free-text pay basis
 * is how you end up with 'Salary', 'salaried' and 'SAL' in a column that payroll will one day
 * group by. Empty means hourly rather than "unknown", because hourly is what almost everyone is
 * and an unknown third state would just be a gap wearing a different hat.
 *
 * This REPLACES the not_on_payroll boolean shipped hours earlier, which was too blunt: it made
 * "no hourly wage" and "not on payroll" the same statement, and they are not. Mike, Tawny and
 * Shawn are salaried — very much ON payroll — while Sky the owner takes nothing (Sky, 2026-08-25).
 * The old column is still read as a fallback meaning 'none' so the one row that used it keeps
 * working; ATTR_HEADERS only ever appends, so it stays in the sheet either way. */
var PAY_TYPES = ['hourly', 'salary', 'none'];
function normPayType_(v) {
  var t = String(v == null ? '' : v).trim().toLowerCase();
  if (!t) return '';
  return PAY_TYPES.indexOf(t) >= 0 ? t : '';
}
/** True when an empty wage is CORRECT for this person rather than missing. */
function wageExempt_(payType, legacyNotOnPayroll) {
  var t = normPayType_(payType);
  if (t) return t !== 'hourly';
  return isTruthyFlag_(legacyNotOnPayroll);
}

/* not_on_payroll (LEGACY, superseded by pay_type above): 'yes' meant an empty `wage` is correct.
 *
 * Same shape of problem as celebrations_opt_out above, same answer, and for the same person. Sky
 * is the owner and takes no hourly wage; Mike is the other. rowFlags_ raised a `wage` gap on both
 * of them forever — a permanent red mark on a record that is complete, counted in "records with a
 * gap", and (until this flag) enough to put the two longest-serving people in the company at the
 * top of a list headed "New here".
 *
 * WHY A FLAG AND NOT A RULE, again. Every property that could be used to infer it belongs to real
 * waged staff too: `Admin` is a role people hold and `corporate` is a home_store people work at.
 * A rule keyed on either would silently stop flagging a missing wage for staff who should have
 * one, which is a worse failure than the one it fixes — it hides a real gap instead of showing a
 * false one. Somebody has to say it, per person, once. */

/*
 * THE STAFF SPREADSHEET IS OBSOLETE (Sky, 2026-10-19). GX Crew, backed by the GX Core registry, has
 * been the record since 2026-08-18, and METRC is now read directly for permits and legal names. The
 * `hr_import` route that loaded the sheet (and the METRC exports) is gone and must not come back:
 * an import from a superseded source is how four role corrections were once silently reverted.
 * Roster changes are made in the app, one person at a time.
 */

/** Allowed shirt sizes. Kept server-side so the UI can't write junk into payroll-adjacent data. */
var SHIRT_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL', '4XL'];

/*
 * THE ROLE VOCABULARY. Four titles, and role_title is a closed set — the roster offers these
 * as a dropdown and the engine refuses anything else, so a role can never arrive misspelled or
 * in a variant nobody else recognizes.
 *
 * It has to be enforced here and not only in the UI. role_title is GX Core identity, read by
 * Leaderboard and SPIFF, and Crew is its only writer — but not through one door: the roster
 * panel, hr_import, the Dutchie seed and the review queue all reach role_title. A dropdown
 * closes exactly one of those.
 *
 * Ranked most senior first; the roster orders the dropdown this way rather than alphabetically.
 */
var ROLE_TITLES = ['Admin', 'Store Manager', 'Assistant Manager', 'Budtender'];

/*
 * Who "manager" means for the account rule. Copied deliberately from GX Core's identity_health
 * rather than rebuilt from ROLE_TITLES, so the two stay one definition: a regex over the title
 * matches 'Store Manager' and 'Assistant Manager', and keeps matching a non-canonical variant
 * like 'Assistant Store Manager' that reached Core without passing through normRole_.
 */
var MANAGER_ROLE_RE = /manager/i;

/*
 * Names other systems use for the same four jobs. Dutchie's permission groups and the old HR
 * sheet each spell them their own way, and "Assistant Store Manager" is not a fifth role — it
 * is this one, typed differently. Mapping is how an import stays useful without being allowed
 * to widen the vocabulary. Keys are lower-cased and space-collapsed.
 */
/*
 * PROTOTYPE-LESS ON PURPOSE (pricecards' finding, suite-wide fix in GXCore v170).
 * A LOOKUP TABLE IS NOT A WHITELIST. Every plain object inherits constructor, __proto__, toString,
 * valueOf, hasOwnProperty and isPrototypeOf, so those names pass ANY map lookup as truthy.
 * Measured here before fixing: normRole_('constructor') returned Object's constructor FUNCTION and
 * normRole_('__proto__') returned an object — both truthy, so both sailed through the guard whose
 * whole job is to refuse a title that is not one of the four, and would have been written into
 * role_title, the field Leaderboard renders and SPIFF groups by. 'toString' and 'valueOf' missed
 * only because the lookup lowercases first, which is luck, not a defense.
 *
 * Fixed on the MAP rather than at each call site: a null-prototype object inherits nothing, so
 * every present and future lookup is safe by construction. Patching lookups one by one leaves the
 * next call site to get it wrong.
 */
var ROLE_ALIASES = Object.assign(Object.create(null), {
  'administrator':            'Admin',
  'admin manager':            'Admin',
  'store mgr':                'Store Manager',
  'general manager':          'Store Manager',
  'assistant store manager':  'Assistant Manager',
  'asst store manager':       'Assistant Manager',
  'asst. store manager':      'Assistant Manager',
  'assistant mgr':            'Assistant Manager',
  'asst manager':             'Assistant Manager',
  'assistant general manager':'Assistant Manager',
  'inventory coordinator':    'Assistant Manager',   // Sky's ruling, 2026-08-20
  'bud tender':               'Budtender',
  'budtenders':               'Budtender',
  'sales associate':          'Budtender'
});

/**
 * Canonicalize a role title, or return '' if it is not one of the four.
 *
 * '' is the honest answer for an unknown title and callers must treat it as a refusal, not as
 * "no role" — silently writing '' would erase a title someone deliberately set.
 */
function normRole_(v) {
  var s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  for (var i = 0; i < ROLE_TITLES.length; i++) {
    if (ROLE_TITLES[i].toLowerCase() === s.toLowerCase()) return ROLE_TITLES[i];
  }
  return ROLE_ALIASES[s.toLowerCase()] || '';
}

/** How far ahead `celebrations` looks. Kiosk wants "today + coming up this week or so". */
var CELEBRATION_HORIZON_DAYS = 14;

/* The Monday digest's own window, deliberately SHORTER than the kiosk's 14.
 *
 * The kiosk is looked at all day and wants a bit of runway. The digest arrives once a week, so a
 * 14-day window prints every birthday in TWO consecutive Mondays — and a reader who learns that
 * half the list is a repeat starts skimming the whole email, which is the one thing this digest
 * cannot afford. Seven days is Monday through Sunday: each celebration appears exactly once, in
 * the week it happens.
 *
 * SEVEN DAYS MEANS TODAY PLUS THE NEXT SIX, so the comparison below is `< days`, not `<= days`.
 * Inclusive-of-seven reaches next Monday from this Monday — an eight-day window that reintroduces
 * the duplicate on the one day it matters most, the day the next digest sends. */
var DIGEST_CELEBRATION_DAYS = 7;

function doGet(e)  { return route_(e); }
function doPost(e) { return route_(e); }

function route_(e) {
  _crewSheetMemo_ = null;   // per request — see crewSheet_
  _perfScreenArmed_ = false; // per request — only getIncentive_ arms it; see perfFromSnapshot_
  var p = (e && e.parameter) || {};
  var action = p.action || 'health';
  reqBegin_(action);        // request timing — see the REQUEST TIMING block below route_
  var body = null;
  if (e && e.postData && e.postData.contents) {
    try { body = JSON.parse(e.postData.contents); } catch (err) { body = null; }
  }
  try {
    switch (action) {
      // Bulk HR import. POST only — the payload is the whole roster and cannot fit in a query
      // string, and this writes both the shared registry and Crew's attributes.

      // One-time-ish migration of Leaderboard's nickname + avatar maps into Core display fields.
      case 'migrate_leaderboard': return json_(migrateLeaderboard_(p, body), p.callback);

      /* SIGN-IN RUNS HERE, IN-PROCESS, AND IS DELIBERATELY UNGATED (2026-09-03).
       *
       * It used to go straight from the browser to GX Core by JSONP. That worked, and it is not
       * what was wrong with it: Apps Script serializes execution PER SCRIPT, so a Crew sign-in
       * queued behind whatever GX Core happened to be doing — the Dutchie pulls, the sales sweeps,
       * the AI digest. GX Core was measured spiking to 42s on 2026-09-03, with one call never
       * answering inside 90s. Crew's front door was in that queue for no reason: the library call
       * itself is ~1.3s of work. Calling GXCore.login() from THIS script puts the sign-in in
       * CREW's execution queue instead, which has one user on it. SPIFF moved the same night and
       * measured 2.1-2.9s warm.
       *
       * WHAT THIS DOES NOT FIX: Crew's own /exec has the same ~6% second-hop flake every Apps
       * Script web app has. The frontend still retries the transport. The escape is from the
       * SHARED queue, not from Apps Script.
       *
       * NOT SECRET-GATED, ON PURPOSE. This route runs BEFORE anyone is authenticated — the
       * credentials in the request ARE the credential, and there is nothing to check a token
       * against yet. Do not "harden" it by adding the deploy secret: it would have to travel in
       * the URL of an unauthenticated request, and UrlFetchApp puts a whole URL into its own
       * exception messages, which is exactly how the live secret reached an on-screen error
       * banner on 2026-09-02.
       *
       * RETURN GXCore.login's PAYLOAD WHOLE. It carries token, expiresAt, user (the SLUG), role,
       * displayName and avatarConfig, and setSession() reads three of those. Keeping only r.user
       * is what once put the slug — "sky" — in the header chip where the person's name belongs.
       *
       * A LIBRARY THAT CANNOT ANSWER IS NOT A BAD PASSWORD, and saying so plainly is the whole
       * point of the three checks below: a broken pin reported as "invalid username or password"
       * is a thing people retype their password at, forever. */
      case 'login':
        return json_(login_(p), p.callback);

      // `lib` is the GXCore version this DEPLOYMENT actually runs, not the one appsscript.json
      // reads today — a library call executes the snapshot the live deployment pinned, so the
      // manifest in git can say 155 while the deployed engine still runs 152. This is the only
      // way to tell from outside. Guarded because libVersion() itself only exists from v139.
      case 'health':
        var lib_ = null;
        try { lib_ = GXCore.libVersion(); } catch (e) { lib_ = 'pre-139'; }
        return json_({ ok: true, app: 'crew', lib: lib_, ts: new Date().toISOString() }, p.callback);

      // The SUITE-STANDARD spelling of the question `health` already answers (inventory, 2026-08-20).
      // Kept as a separate route rather than folding into health because the point is that ONE curl
      // works across every spoke: a fleet check that has to special-case Crew's response shape is
      // the thing this route exists to avoid. Pre-auth on purpose — needing a session to ask "what
      // version am I running" is the kind of friction that means nobody asks.
      //
      // An old pin IDENTIFIES ITSELF instead of throwing. A pre-v153 library has no libVersion(),
      // and letting that blow up would break the diagnostic exactly when it is most needed: a 500
      // says nothing about WHICH version you are on. Reported as data, so the route always answers.
      case 'libversion':
        return json_(libVersion_(), p.callback);

      // ── Roster (auth-gated — holds PII) ─────────────────────────────────────
      case 'roster':       return json_(getRoster_(p), p.callback);
      case 'roster_save':  return json_(saveRosterAttrs_(p), p.callback);
      case 'badge_request':return json_(badgeRequest_(p), p.callback);
      case 'roster_retire':return json_(setRetired_(p), p.callback);
      case 'roster_identity': return json_(saveIdentity_(p), p.callback);
      case 'roster_merge': return json_(mergeEmployees_(p), p.callback);
      case 'assign_numbers': return json_(assignNumbers_(p), p.callback);
      case 'set_number':     return json_(setNumber_(p), p.callback);
      case 'email_proposals': return json_(emailProposals_(p), p.callback);

      // ── METRC connector (worker permits) ───────────────────────────────────
      case 'metrc_health': return json_(metrcHealth_(p), p.callback);
      case 'permit_publish': return json_(permitPublish_(p), p.callback);
    case 'swag_sizes_publish': return json_(swagSizesPublish_(p), p.callback);
      /* REMOVED 2026-10-12: `metrc_setup` and `metrc_probe`. They were sandbox bootstrap tools
         for Metrc's evaluation, which is finished, and they held the only POSTs in the connector.
         Every route left here reads. Do not add one that sends Metrc anything but a GET. */
      case 'metrc_access': return json_(metrcAccessAudit_(p), p.callback);
      case 'metrc_licenses': return json_(metrcLicenses_(p), p.callback);
      // Permit expiration dates, Metrc -> Crew's own sheet. A preview unless confirm=yes.
      case 'metrc_permit_sync': return json_(metrcPermitSync_(p), p.callback);

      /* REMOVED 2026-08-25: `avatars` and `avatar_save`. They were Crew's half of a
         Leaderboard hand-off that was never wired — nothing outside this repo ever called
         either one, verified across the whole tree. The write they offered now lives in
         GX Core as GXCore.setAvatar (v225), built from this app's logic, so BOTH apps write
         avatars through one function instead of two hand-rolled merges. Dead code that reads
         like a live contract is what the spiff_payouts cleanup was about; deleted, not parked. */
      case 'create_accounts': return json_(createAccounts_(p, body), p.callback);

      // ── Review queue: catch cross-source disagreements, ask a human ─────────
      // Employee of the Month history. The PICK itself is written straight to GX Core by the
      // browser (GXCore set_eom); this reads that value back and keeps Crew's own log of it.
      case 'eom_history':    return json_(getEomHistory_(p), p.callback);

      // Enter the months that predate the log. Deploy-secret, and confirm=yes to write, because
      // it is the only way anything reaches this record that Crew did not observe for itself.
      case 'eom_backfill':   return json_(eomBackfill_(p, body), p.callback);

      // ── Bug reporter (gx-theme's shared button/modal posts here) ───────────
      // 'bugreport' is inventory's and leaderboard's spelling. Sales says 'reportbug' and Price Cards
      // 'reportBug'; picking the majority spelling keeps Crew from adding a fourth to the zoo.
      case 'bugreport':      return json_(reportBug_(p), p.callback);

      case 'review':         return json_(getReview_(p), p.callback);
      case 'review_resolve': return json_(resolveReview_(p), p.callback);
      case 'review_report':  return json_(reportConflicts_(p, body), p.callback);

      // ── Derived, PII-free feed for Leaderboard (deploy-secret gated) ────────
      case 'celebrations': return json_(getCelebrations_(p), p.callback);

      // Read-only seed dry-run, so the Dutchie field mapping can be checked before committing.
      case 'seed_preview':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(seedIdentityPreview(), p.callback);

      // Commit the seed. Writes the canonical identity registry every other app reads, so it
      // takes the deploy secret AND an explicit confirm=yes — the secret alone is carried by
      // routine tooling, and this is not something that should ever fire as a side effect.
      // seedIdentityCommit() is also runnable straight from the editor.
      case 'seed_commit':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        if (String(p.confirm || '') !== 'yes') {
          return json_({ ok: false, error: 'refusing to write identity without confirm=yes — run action=seed_preview first' }, p.callback);
        }
        return json_(seedIdentityCommit(), p.callback);

      // Reads BACK from GX Core so a seed can be confirmed independently of the writer's own
      // return value. Counts and store distribution only — no names, so it stays safe to call.
      case 'identity_health':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(identityHealth_(), p.callback);

      // Stored name_keys vs what nameToKey_ would produce now. Read-only; see nameKeyHealth_.
      case 'namekey_health':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(nameKeyHealth_(), p.callback);

      // Puts a blanked identity row back together. Preview by default; writing takes confirm=yes.
      // See identityRepair_ for what a "blanked row" is and why one appears.
      case 'identity_repair':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(identityRepair_(p), p.callback);

      // Script-property KEYS only (never values) — the Apps Script UI caps its property list at
      // 50, so a big Leaderboard hand-off like GC_NICKNAMES_JSON becomes invisible there. This
      // says what actually landed. Values stay hidden: some properties are secrets.
      case 'props':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(propsInspect_(), p.callback);

      // Who does Dutchie say works here that the registry has never heard of? Read-only against
      // the registry — it writes nothing but its own pending tab. Safe to call any time.
      case 'new_hires':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(dutchieNewHireScan_(p && p.secret), p.callback);

      // Install or remove the nightly schedule. confirm=yes because a trigger is a standing
      // arrangement that keeps running long after whoever set it up has forgotten.
      case 'install_triggers':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        if (String(p.confirm || '') !== 'yes') {
          return json_({ ok: false, error: 'refusing to change a schedule without confirm=yes' }, p.callback);
        }
        return json_(installNightlyScan_(p), p.callback);

      // Settled daily sales: GX Core's Sheets cache or gx-api. No `set` reads the switch and the
      // last read's source; set=api|sheets flips it with no deploy. See settledSalesRows_.
      case 'datasource':
        return json_(dataSourceRoute_(p), p.callback);

      // Who is this deployment running as, and can it send? Diagnostic for the mail-scope dance.
      case 'mail_check':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(mailCheck_(), p.callback);

      // Which Google permissions this deployment actually HOLDS — read off its own token, not
      // inferred from the manifest. The check to run before touching `oauthScopes`.
      case 'scopes_check':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(scopesCheck_(), p.callback);

      // The Monday recap. Previews by default; send=yes actually mails it, to= overrides who.
      case 'digest':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(sendDigest_(p), p.callback);

      /* The store incentive email (Mondays and Thursdays 05:00). Previews by default; send=yes mails
         it; pp_start= / today= choose the period for a test; show=html returns the body in a
         preview. store_email_to reads or sets WHO gets it. Both are deploy-secret: the body carries
         every store's pay. */
      case 'store_email':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(sendStoreEmail_(p), p.callback);
      // Who may see pay besides the approvers. Deploy-secret; see canSeePay_.
      case 'pay_viewers':       return json_(payViewersRoute_(p), p.callback);
      case 'store_email_to':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(storeEmailSetTo_(p), p.callback);

      // Is Dutchie's existing permit data good enough to skip the Metrc integrator application?
      case 'permit_coverage':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(permitCoverage_(p), p.callback);

      // Incentive history: imported once from the payout PDFs, then read-only. POST for the
      // import (a year of rows will not fit in a query string); both are deploy-secret.
      case 'incentive_import':  return json_(incentiveImport_(p, body), p.callback);
      case 'incentive_history': return json_(incentiveHistory_(p), p.callback);
      // Attach history to a person after a merge or rename. Writes employee_id ONLY — never a figure.
      case 'incentive_relink':  return json_(incentiveRelink_(p), p.callback);
      /* Store goals for a period approved before approval kept them. Writes the goals tab ONLY. */
      case 'incentive_goals_backfill': return json_(incentiveGoalsBackfill_(p), p.callback);
      case 'incentive_goals_printed': return json_(incentiveGoalsPrinted_(p, body), p.callback);

      // The dashboard itself: an imported period, or the live one from Leaderboard's slice.
      case 'incentive':      return json_(getIncentive_(p), p.callback);
      case 'incentive_save': return json_(saveIncentiveInput_(p), p.callback);
      /* Mike's whole attendance list in ONE request. Attendance only — an override is the
         approver's single decision and still goes one at a time through incentive_save. */
      case 'incentive_att_batch': return json_(saveAttendanceBatch_(p), p.callback);
      // Is the Crew -> Leaderboard hop alive? Shape only, never figures. Secret, not a session,
      // so it can be checked from a shell instead of by a signed-in user hitting an error.
      case 'incentive_probe': return json_(incentiveProbe_(p), p.callback);
      case 'perf_probe': return json_(perfProbe_(p), p.callback);
      // Comp thresholds: GX Core holds them, Crew edits them, Leaderboard reads them.
      case 'incentive_thresholds': return json_(incentiveThresholdsRoute_(p), p.callback);
      // Discount rules: same — GX Core holds the state. Leaderboard is still asked for the
      // discount NAMES, which are derived from its Dutchie registry and exist nowhere else.
      case 'incentive_discounts':  return json_(incentiveDiscountsRoute_(p), p.callback);
      case 'incentive_spiff_refresh': return json_(incentiveSpiffRefresh_(p), p.callback);
      // Approve a CLOSED period: compute it here and write it into history, after which it is a
      // record like the imported ones and can never be recomputed.
      case 'incentive_approve': return json_(incentiveApprove_(p), p.callback);
      case 'incentive_practice_reset': return json_(incentivePracticeReset_(p), p.callback);
      /* Is Drive actually authorized? The route to reach for when a period is approved
         and no PDF appears in the folder. Writes a real file and removes it. */
      case 'pdf_check':         return json_(pdfCheck_(p), p.callback);
      /* Backfill: file the PDF for an ALREADY-APPROVED period from its frozen rows.
         Refuses anything not in history, so it can only ever file a real record. */
      case 'pdf_file':          return json_(pdfFile_(p), p.callback);
      /* Backups of Crew's whole spreadsheet to the shared drive. Check is read-only; backup_now
         makes one copy on demand. See the header on backupCrewSheet_. */
      case 'backup_check':      return json_(backupCheck_(p), p.callback);
      case 'backup_now':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        if (String(p.confirm || '') !== 'yes') {
          return json_({ ok: false, error: 'makes a real copy in the backup folder — repeat with confirm=yes' }, p.callback);
        }
        return json_(backupCrewSheet_('manual'), p.callback);
      // The approval loop: prepare -> send -> approve, or send back with a reason.
      case 'incentive_send':    return json_(incentiveSend_(p), p.callback);
      case 'incentive_return':  return json_(incentiveReturn_(p), p.callback);
      // The approver marks themselves away (or back). Session, primary approver only.
      case 'approver_away':     return json_(approverAwayRoute_(p), p.callback);
      // Run the backup-approver escalation now. Deploy-secret. `force_pp` escalates one PRACTICE
      // period regardless of how long it has waited — the only way to rehearse it without waiting.
      case 'approval_escalate':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(escalateApprovals_({ force_pp: p.force_pp || '', dry: isTruthyFlag_(p.dry || '') }), p.callback);
      // Break glass: reopen an approved period. The APPROVER (or the deploy secret) — not any
      // editor — and it voids rather than deletes. See the header on incentiveUnapprove_.
      case 'incentive_unapprove': return json_(incentiveUnapprove_(p), p.callback);
      // ...and what a reopen took away. Approver-only, because these are frozen pay figures.
      case 'incentive_voided':    return json_(incentiveVoided_(p), p.callback);
      // Did two copies of a pay write ever both land? Read-only, deploy-secret. See payAudit_.
      case 'pay_audit':           return json_(payAudit_(p), p.callback);
      // Remove ONE exact-duplicate inputs row that pay_audit found. Dry by default. See inputsDedupe_.
      case 'inputs_dedupe':       return json_(inputsDedupe_(p), p.callback);
      /* How long each route takes, and where approve/send spend it. Durations and counts only.
         Deploy-secret and nothing else — never a session, so no signed-in viewer can read it. */
      case 'request_stats':
        if (!deploySecretOk_(p)) return json_({ ok: false, error: 'bad deploy secret' }, p.callback);
        return json_(reqStats_(p), p.callback);

      // ── To build (see /gxwhatsnext) ─────────────────────────────────────────
      // case 'export':       return json_(buildCapstoneExport_(p), p.callback);// payroll export (CSV/PDF)
      // case 'snapshot':     return json_(monthlySnapshot_(p), p.callback);    // monthly review snapshot

      default:
        reqUnknown_();      // the caller's own text must never become a stored name
        return json_({ ok: false, error: 'unknown action: ' + action }, p.callback);
    }
  } catch (err) {
    reqThrew_();
    return json_({ ok: false, error: String((err && err.message) || err) }, p.callback);
  } finally {
    reqEnd_();              // swallows everything; a throw above still propagates unchanged
  }
}

/* ─── REQUEST TIMING — which route was slow, and where approve/send spent it ─────────────────────
 *
 * WHY. On 2026-10-12 the Executions log showed 29 web requests with one at 37.5s, and could not say
 * which ROUTE any of them was. The diagnosis had to infer it. This records, for every request that
 * passes through route_: the action, the total milliseconds and ok/failed — and, inside the pay
 * routes, how long each stage took. `?action=request_stats` (deploy-secret) reads it back.
 *
 * WHAT IS STORED: route names, stage names, counts and milliseconds. NOTHING ELSE, and that is the
 * rule to keep: no user, no token, no parameter, no payload, no name, no figure. A name is stored
 * only when it is a literal from the code —
 *   - the action, only if the switch in route_ MATCHED it. An unmatched action is the caller's own
 *     text (it can be a pasted token or a person's name) and is recorded as '(unknown)';
 *   - stage and variant names, which are string literals at their call sites.
 * reqEnd_ and reqStats_ both re-check the shape, so a hand-edited tab cannot put prose in a reply.
 *
 * WHAT IT COSTS A REQUEST: one CacheService get and one put, once, at the end. The stage marks are
 * in-memory arithmetic. No lock, no sheet, no script property, no fetch on the request path — a
 * sheet append per request would be a new slow step and a new way to fail inside the thing being
 * measured (GX Core's gxReqCount_ carries the same warning, and this follows its shape).
 *
 * IT CAN NEVER FAIL A REQUEST. Every function here swallows everything. A cache that is down, full
 * or throwing costs that request's sample and nothing else. A cache READ that throws skips the write
 * too, so an outage cannot overwrite an hour's bucket with a fresh empty one.
 *
 * COUNTS ARE APPROXIMATE. CacheService has no atomic increment; two requests finishing in the same
 * instant can lose one sample. Crew serves tens of requests an hour. Do not build anything that
 * needs these to balance.
 *
 * ONE WRITE, AT THE END — unlike GX Core, which also counts at the start so an execution that never
 * returns is still counted. Here that second round trip is not worth it: a Crew request that dies
 * at Google's execution limit is missing from these numbers, and the Executions log still shows it.
 *
 * WHERE IT LIVES. Hourly buckets in CacheService (6h, the maximum). The 15-minute
 * approvalEscalationSweep trigger copies each CLOSED hour into the `crew_request_stats` tab — never
 * the request — and trims the tab to REQT_KEEP_ROWS. The flush is self-recovering by construction:
 * it writes every closed hour still in cache that the TAB does not hold, so an hour whose write
 * failed is retried on every tick for six hours (GX Core lost two hours of telemetry on 2026-09-03
 * to a swallowed one-shot flush; see its reqstats_flush_recovery test). The last flush outcome is
 * kept and request_stats reports it. `request_stats&flush=yes` runs a flush by hand.
 *
 * THE TAB IS REACHED BY THE STORED ID, NEVER THROUGH crewSheet_() — that path can CREATE a workbook.
 * No stored id means no flush, not a new spreadsheet.
 *
 * PERCENTILES ARE BUCKETED. Each name keeps a histogram over REQT_EDGES, so typical and p90 are the
 * upper edge of the bucket they fall in (capped at the true max). count, average and max are exact.
 * ─────────────────────────────────────────────────────────────────────────────────────────────── */
/* ONE SPACE BEFORE EACH `=`, on purpose: the test harnesses lift a declaration by the literal text
   `var NAME =`, and a column-aligned one is silently not found. */
var REQT_PREFIX = 'crewreq:';
var REQT_TTL_S = 21600;                      // 6h, the CacheService maximum
var REQT_TAB = 'crew_request_stats';
var REQT_HEADERS = ['hour', 'name', 'stats', 'flushed_at'];
var REQT_KEEP_ROWS = 3000;                   // roughly two to three weeks at Crew's volume
var REQT_MAX_NAMES = 120;                    // names in one hour's bucket
var REQT_MAX_STAGES = 40;                    // stages under one name
var REQT_MAX_BODY = 90000;                   // CacheService refuses a value past 100KB
var REQT_MAX_HOURS = 336;                    // the most request_stats will read back (14 days)
var REQT_EDGES = [250, 500, 1000, 2000, 3000, 5000, 7500, 10000, 15000, 20000, 30000, 45000,
                  60000, 90000, 120000, 180000, 360000];
var REQT_NAME_RE = new RegExp('^(?:\\(unknown\\)|[a-z_]{1,40})(?:\\.[a-z]{1,12})?$');
var REQT_STAGE_RE = new RegExp('^[a-z0-9_]{1,32}$');

/* The collector for THIS request. Module-global, so reqBegin_ replaces it and reqEnd_ clears it: a
   warm instance outlives the request, and a trigger running on one must not add to a dead request. */
var _reqT_ = null;

function reqHour_(ms) {
  return Utilities.formatDate(new Date(ms == null ? Date.now() : ms), 'America/Los_Angeles', 'yyyy-MM-dd HH');
}

function reqBegin_(action) {
  try {
    var n = Date.now();
    _reqT_ = { action: String(action || ''), t0: n, last: n, variant: '', known: true,
               failed: false, threw: false, replied: false, stages: {} };
  } catch (e) { _reqT_ = null; }
}
function reqUnknown_() { try { if (_reqT_) _reqT_.known = false; } catch (e) {} }
function reqThrew_()   { try { if (_reqT_) _reqT_.threw = true; } catch (e) {} }
/* Called by json_ once the reply is built. Reads `ok` and nothing else off the reply. */
function reqReplied_(obj) {
  try {
    if (!_reqT_) return;
    _reqT_.replied = true;
    _reqT_.failed = !!(obj && obj.ok === false);
  } catch (e) {}
}
/* Which KIND of this action: dry / confirm for approve, send / preview for send. FIRST CALL WINS,
   so incentive_send — which runs incentiveApprove_ as its dry run — stays a send. */
function reqVariant_(v) { try { if (_reqT_ && !_reqT_.variant) _reqT_.variant = String(v || ''); } catch (e) {} }
/* Everything since the previous mark is charged to `stage`. Marks are disjoint, so a request's
   stages add up to at most its total and what is left over is reported as unattributed. A no-op
   outside a web request (a trigger, the editor, a test that calls a handler directly). */
function reqMark_(stage) {
  try {
    if (!_reqT_) return;
    var n = Date.now();
    _reqT_.stages[stage] = (_reqT_.stages[stage] || 0) + Math.max(0, n - _reqT_.last);
    _reqT_.last = n;
  } catch (e) {}
}

function reqBucketOf_(ms) {
  for (var i = 0; i < REQT_EDGES.length; i++) if (ms <= REQT_EDGES[i]) return i;
  return REQT_EDGES.length;
}

/* Add one sample to an hour's bucket, in place. Bounded: past REQT_MAX_NAMES / REQT_MAX_STAGES a
   NEW name is dropped rather than growing the bucket; an existing one still counts. */
function reqFold_(b, name, ms, failed, threw, stages) {
  var e = b[name];
  if (!e) {
    if (Object.keys(b).length >= REQT_MAX_NAMES) return;
    e = b[name] = { n: 0, f: 0, x: 0, ms: 0, hi: 0, h: {}, st: {} };
  }
  e.n++; if (failed) e.f++; if (threw) e.x++;
  e.ms += ms; if (ms > e.hi) e.hi = ms;
  var k = reqBucketOf_(ms);
  e.h[k] = (e.h[k] || 0) + 1;
  Object.keys(stages || {}).forEach(function (sn) {
    if (!REQT_STAGE_RE.test(sn)) return;
    var s = e.st[sn];
    if (!s) {
      if (Object.keys(e.st).length >= REQT_MAX_STAGES) return;
      s = e.st[sn] = { n: 0, ms: 0, hi: 0 };
    }
    var d = Math.max(0, Math.round(Number(stages[sn]) || 0));
    s.n++; s.ms += d; if (d > s.hi) s.hi = d;
  });
}

function reqEnd_() {
  var t = _reqT_;
  _reqT_ = null;
  try {
    if (!t) return;
    var ms = Math.max(0, Date.now() - t.t0);
    var name = (t.known && /^[a-z_]{1,40}$/.test(t.action)) ? t.action : '(unknown)';
    if (t.variant && /^[a-z]{1,12}$/.test(t.variant)) name += '.' + t.variant;
    var threw = !!t.threw || !t.replied;
    var cache = CacheService.getScriptCache();
    var key = REQT_PREFIX + reqHour_();
    var raw = cache.get(key);                 // a THROW here skips the write — see the header
    var b = {};
    if (raw) { try { b = JSON.parse(raw) || {}; } catch (e) { b = {}; } }
    reqFold_(b, name, ms, !!t.failed || threw, threw, t.stages);
    var body = JSON.stringify(b);
    if (body.length < REQT_MAX_BODY) cache.put(key, body, REQT_TTL_S);
  } catch (e) { /* telemetry must never break, or be the slow part of, a request */ }
}

/* The stats tab, by the STORED id only. null when there is no id — never a new workbook. */
function reqStatsSheet_(create) {
  var id = String(PropertiesService.getScriptProperties().getProperty(CREW_SHEET_ID_PROP) || '');
  if (!id) return null;
  var ss = SpreadsheetApp.openById(id);
  var sh = ss.getSheetByName(REQT_TAB);
  if (!sh && create) {
    sh = ss.insertSheet(REQT_TAB);
    sh.getRange(1, 1, 1, REQT_HEADERS.length).setValues([REQT_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh || null;
}

function reqHourText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'America/Los_Angeles', 'yyyy-MM-dd HH');
  return String(v == null ? '' : v).trim();
}

/* Copy every CLOSED hour still in cache, and not yet in the tab, into the tab. Called by the
   15-minute trigger and by request_stats&flush=yes — NEVER by reqEnd_. Returns its outcome and
   never throws; the outcome is also kept so a broken writer is visible instead of merely quiet. */
function reqStatsFlush_() {
  var out = { ok: true, flushed: [], already: [], rows: 0, at: new Date().toISOString() };
  var cache = null;
  try {
    cache = CacheService.getScriptCache();
    var nowMs = Date.now(), open = reqHour_(nowMs), pending = [], seen = {};
    for (var h = 1; h <= 6; h++) {
      var hour = reqHour_(nowMs - h * 3600000);
      if (hour === open || seen[hour]) continue;
      seen[hour] = 1;
      if (cache.get(REQT_PREFIX + 'done:' + hour)) continue;   // a hint only; the tab is the record
      var raw = cache.get(REQT_PREFIX + hour);
      if (raw) pending.push({ hour: hour, raw: raw });
    }
    if (pending.length) {
      var sh = reqStatsSheet_(true);
      if (!sh) throw new Error('no ' + CREW_SHEET_ID_PROP + ' is stored, so there is no workbook to flush to');
      var have = {}, last = sh.getLastRow();
      if (last >= 2) {
        sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) { have[reqHourText_(r[0])] = 1; });
      }
      var rows = [], wrote = [];
      pending.forEach(function (pd) {
        if (have[pd.hour]) { out.already.push(pd.hour); return; }
        var b = {};
        try { b = JSON.parse(pd.raw) || {}; } catch (e) { b = {}; }
        Object.keys(b).forEach(function (name) {
          if (!REQT_NAME_RE.test(name)) return;
          rows.push([pd.hour, name, JSON.stringify(b[name]), out.at]);
        });
        wrote.push(pd.hour);
      });
      if (rows.length) {
        var rng = sh.getRange(last + 1, 1, rows.length, REQT_HEADERS.length);
        rng.setNumberFormat('@');             // the hour is TEXT; Sheets would read it as a date
        rng.setValues(rows);
        out.rows = rows.length;
      }
      out.flushed = wrote;
      wrote.concat(out.already).forEach(function (hr) {
        try { cache.put(REQT_PREFIX + 'done:' + hr, '1', REQT_TTL_S); } catch (e) {}
      });
      /* The ring. Oldest rows go first; the tab cannot grow past REQT_KEEP_ROWS. */
      var n = sh.getLastRow() - 1;
      if (n > REQT_KEEP_ROWS) { sh.deleteRows(2, n - REQT_KEEP_ROWS); out.pruned = n - REQT_KEEP_ROWS; }
    }
  } catch (e) {
    out.ok = false;
    out.error = scrubSecrets_(String((e && e.message) || e)).slice(0, 200);
  }
  try { if (cache) cache.put(REQT_PREFIX + 'lastflush', JSON.stringify(out), REQT_TTL_S); } catch (e) {}
  return out;
}

function reqMergeEntry_(into, e) {
  if (!e || typeof e !== 'object') return;
  into.n += Number(e.n) || 0; into.f += Number(e.f) || 0; into.x += Number(e.x) || 0;
  into.ms += Number(e.ms) || 0;
  if ((Number(e.hi) || 0) > into.hi) into.hi = Number(e.hi) || 0;
  Object.keys(e.h || {}).forEach(function (k) {
    if (!/^\d{1,2}$/.test(k)) return;
    into.h[k] = (into.h[k] || 0) + (Number(e.h[k]) || 0);
  });
  Object.keys(e.st || {}).forEach(function (sn) {
    if (!REQT_STAGE_RE.test(sn)) return;
    var s = e.st[sn] || {}, t = into.st[sn] || (into.st[sn] = { n: 0, ms: 0, hi: 0 });
    t.n += Number(s.n) || 0; t.ms += Number(s.ms) || 0;
    if ((Number(s.hi) || 0) > t.hi) t.hi = Number(s.hi) || 0;
  });
}

/* The upper edge of the bucket holding the q-th sample, capped at the true max. */
function reqPercentile_(e, q) {
  if (!e.n) return null;
  var want = Math.max(1, Math.ceil(q * e.n)), run = 0;
  for (var i = 0; i <= REQT_EDGES.length; i++) {
    run += Number(e.h[i]) || 0;
    if (run >= want) return i < REQT_EDGES.length ? Math.min(REQT_EDGES[i], e.hi) : e.hi;
  }
  return e.hi;
}

/* ?action=request_stats&secret=…[&hours=24][&flush=yes] — deploy-secret, checked in route_.
   Per action: count, failed, typical, p90, max, and the stage breakdown. Durations and counts only. */
function reqStats_(p) {
  var hours = Math.max(1, Math.min(REQT_MAX_HOURS, Math.floor(Number((p && p.hours) || 24)) || 24));
  var out = { ok: true, hours: hours, actions: [] };
  if (String((p && p.flush) || '') === 'yes') out.flush_now = reqStatsFlush_();
  var nowMs = Date.now();
  var cutoff = reqHour_(nowMs - hours * 3600000);
  out.from_hour = cutoff; out.to_hour = reqHour_(nowMs); out.timezone = 'America/Los_Angeles';

  var byName = {}, sheetHours = {}, cacheHours = {};
  function add(name, e) {
    if (!REQT_NAME_RE.test(name)) return;
    var t = byName[name] || (byName[name] = { n: 0, f: 0, x: 0, ms: 0, hi: 0, h: {}, st: {} });
    reqMergeEntry_(t, e);
  }
  try {
    var sh = reqStatsSheet_(false);
    var last = sh ? sh.getLastRow() : 0;
    if (last >= 2) {
      sh.getRange(2, 1, last - 1, 3).getValues().forEach(function (r) {
        var hour = reqHourText_(r[0]);
        if (!/^\d{4}-\d{2}-\d{2} \d{2}$/.test(hour) || hour < cutoff) return;
        var e = null;
        try { e = JSON.parse(String(r[2] || '')); } catch (err) { e = null; }
        if (!e) return;
        sheetHours[hour] = 1;
        add(String(r[1] || ''), e);
      });
    }
  } catch (e) { out.sheet_error = String((e && e.message) || e).slice(0, 200); }
  try {
    var cache = CacheService.getScriptCache();
    for (var h = 0; h <= Math.min(hours, 6); h++) {
      var hour = reqHour_(nowMs - h * 3600000);
      if (hour < cutoff || sheetHours[hour] || cacheHours[hour]) continue;
      var raw = cache.get(REQT_PREFIX + hour);
      if (!raw) continue;
      var b = null;
      try { b = JSON.parse(raw); } catch (err) { b = null; }
      if (!b) continue;
      cacheHours[hour] = 1;
      Object.keys(b).forEach(function (name) { add(name, b[name]); });
    }
    try { out.last_flush = JSON.parse(cache.get(REQT_PREFIX + 'lastflush') || 'null'); } catch (err) { out.last_flush = null; }
  } catch (e) { out.cache_error = String((e && e.message) || e).slice(0, 200); }

  out.actions = Object.keys(byName).map(function (name) {
    var e = byName[name], staged = 0;
    var stages = Object.keys(e.st).map(function (sn) {
      var s = e.st[sn];
      staged += s.ms;
      return { stage: sn, count: s.n, avg_ms: s.n ? Math.round(s.ms / s.n) : null, max_ms: s.hi,
               total_ms: s.ms };
    }).sort(function (a, b) { return b.total_ms - a.total_ms; });
    var row = { name: name, count: e.n, failed: e.f, threw: e.x,
                avg_ms: e.n ? Math.round(e.ms / e.n) : null,
                typical_ms: reqPercentile_(e, 0.5), p90_ms: reqPercentile_(e, 0.9), max_ms: e.hi };
    if (stages.length) {
      row.stages = stages;
      row.unattributed_avg_ms = e.n ? Math.max(0, Math.round((e.ms - staged) / e.n)) : null;
    }
    return row;
  }).sort(function (a, b) { return (b.p90_ms || 0) - (a.p90_ms || 0) || (b.max_ms || 0) - (a.max_ms || 0); });
  out.sources = { sheet_hours: Object.keys(sheetHours).length, cache_hours: Object.keys(cacheHours).length };
  out.notes = ['typical_ms and p90_ms are the upper edge of a fixed bucket, capped at max_ms; '
             + 'count, avg_ms and max_ms are exact.',
               'Times are the engine\'s own execution, not what the browser waited.',
               'Counts are approximate under concurrency, and a request killed at Google\'s '
             + 'execution limit is not recorded.',
               'The cache holds 6 hours; older hours come from the tab, which only the 15-minute '
             + 'trigger (or flush=yes) fills.'];
  return out;
}

/** JSON response, or JSONP when a ?callback= is supplied (gx-client uses JSONP for cross-origin GETs). */
/* Sign-in. See the `login` case in route_ for why this lives here rather than in GX Core.
 *
 * The password is in this frame and must not leave it: it is never logged, never echoed back, and
 * never travels onward except as the argument to GXCore.login. loginScrub_ exists for the return
 * path — an exception message from a library call can carry a URL, and a URL can carry a secret. */
function login_(p) {
  var user = String((p && p.user) || '').trim();
  var pass = String((p && p.pass) || '');
  if (!user || !pass) return { ok: false, error: 'Enter your username and password.' };
  try {
    if (typeof GXCore === 'undefined' || !GXCore) {
      return { ok: false, error: 'Sign-in unavailable: GXCore is not bound to this engine.' };
    }
    if (typeof GXCore.login !== 'function') {
      return { ok: false, error: 'Sign-in unavailable: the pinned GXCore has no login().' };
    }
    var r = GXCore.login(user, pass, 'crew');
    /* Nothing back is not a refusal. A refusal is {ok:false} WITH a reason; undefined means the
       call itself did not complete, and reporting that as bad credentials sends someone to reset a
       password that was always correct. */
    if (!r) return { ok: false, error: 'Sign-in unavailable: GXCore.login returned nothing.' };
    return r;
  } catch (e) {
    return { ok: false, error: 'Sign-in failed: ' + loginScrub_((e && e.message) || e) };
  }
}

/* ─── Credential-bearing parameters: ONE list, and the scrub is BUILT from it ──────────────────
 *
 * Apps Script puts the WHOLE URL into an exception message — "Address unavailable:
 * https://…/exec?action=x&session=<live token>" — so a query string is the realistic carrier of a
 * live credential into an on-screen error. That is the 2026-09-02 banner leak this helper was
 * written for, and on 2026-09-16 the suite measured the same class of leak again across all four
 * scrubs that had shipped: three still leaked `session=` and two also leaked `auth=`. Crew was one
 * of them. What leaks there is a live SESSION token — enough to act as that person until it
 * expires — and in this app that person is an admin looking at pay.
 *
 * The cause was never a forgotten word: the names an app ACCEPTS and the names it REDACTS were two
 * hand-maintained lists that drifted. So there is ONE list. `requireCrew_` takes the presented
 * credential from it (through `authParamValue_`), and `SECRET_PARAM_RE_` is built from it — a name
 * Crew starts accepting is redacted the moment it is accepted, with no second edit to remember.
 * Adding the word "session" to the old regex would have closed one gap and left the mechanism.
 *
 * The three names are GX Core's `GX_AUTH_PARAMS_` (gx_core.gs) — Crew's gate delegates to
 * `GXCore.requireAuth`, so this list must not be SHORTER than Core's or a credential Core would
 * accept arrives here un-redacted. Longer is harmless; over-redaction is the safe direction.
 *
 * NOT ANCHORED ON THE NAME AT EITHER END, which was the second, separate bug in the old regex:
 * /([?&](?:secret|token|key|pass|password)=)/ walks straight past `connector_secret=`, because
 * there `secret=` is preceded by an underscore. Crew carries no _secret= parameter today, so that
 * half was never live exposure here — it was cited suite-wide as the shape not to copy, and copies
 * are how it spread. `approve_token=` — a real Crew parameter and a real single-use credential —
 * now redacts because of the leading wildcard.
 *
 * THE TRAILING WILDCARD IS THE 2026-09-16 FOLLOW-UP, and it closes the mirror image of the same
 * hole: with a wildcard only in FRONT of the word, the name had to END exactly where the list entry
 * ends, so `session` matched `connector_session=` but NOT `sessionid=`, and `token` missed
 * `tokenValue=`. GX Core measured both leaking through a scrub that had passed 29 assertions. A
 * name-character run on BOTH sides is what makes the list a list of WORDS rather than of whole
 * parameter names — there is deliberately no second list of prefixes or suffixes to keep in step.
 *
 * THE ACCEPTED COST, stated so nobody "fixes" it later: a parameter whose name merely CONTAINS a
 * credential word is redacted too — `?keyword=` loses its value because it contains `key`. Sales
 * accepted that trade and so did Sky. A redacted diagnostic is an inconvenience; a printed
 * credential is an incident. */
var AUTH_PARAM_NAMES_ = ['token', 'session', 'auth'];

/* The ONLY sanctioned way to read the presented credential. Reading `p.token` at a call site is
   what puts a name outside the list's reach, and two sites did exactly that: accepting a duplicate
   in the review queue and the approval dry run both forwarded `p.token` only, so a caller signed in
   with `?session=` was refused by those two routes and accepted by every other one. */
function authParamValue_(p) {
  var params = p || {};
  for (var i = 0; i < AUTH_PARAM_NAMES_.length; i++) {
    if (params[AUTH_PARAM_NAMES_[i]]) return String(params[AUTH_PARAM_NAMES_[i]]);
  }
  return '';
}

/* Credential-bearing parameters that are NOT session tokens; the auth names are appended, so the
   one list above feeds both halves. `pass` is here because Crew's own ungated login route takes the
   password in `pass=`. */
var SECRET_PARAM_NAMES_ = ['secret', 'key', 'pass', 'password'].concat(AUTH_PARAM_NAMES_);

/* Built once. A name-character run on BOTH sides of the word (matching Sales and Price Cards), so
   connector_session=, sessionid=, gx_token= and tokenValue= all redact without any of them being
   listed. The value run stops at & or whitespace or a quote or a backslash, so a redaction inside a
   serialized JSON body eats one value and never the rest of the reply. The leading [?&] is what
   keeps a JSON FIELD named token alone — sign-in returns the session the browser needs. */
var SECRET_PARAM_RE_ = new RegExp(
  '([?&][A-Za-z0-9_.\\-]*(?:' + SECRET_PARAM_NAMES_.join('|') + ')[A-Za-z0-9_.\\-]*=)' +
  '[^&\\s"\'<>\\\\]*', 'gi');

/* Redact anything credential-shaped before it reaches a screen, an email or a log. */
function scrubSecrets_(s) {
  return String(s == null ? '' : s)
    .replace(SECRET_PARAM_RE_, '$1[redacted]')
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._\-]{8,}/gi, '$1 [redacted]');
}

/* The sign-in path's name for it. Same function — kept because `login_` is the one route that
   answers before anybody is authenticated, and the one this has already leaked through. */
function loginScrub_(msg) { return scrubSecrets_(msg); }

/* THE SCRUB GOES ON THE SERIALIZED BODY, not on one catch. Crew has 83 places that hand an object
   to json_ and 143 catch blocks, and the router's single catch is only one of them — Leaderboard
   found nine reply sites that never pass through its router catch, Price Cards two that leak on an
   ok:true reply. This is Crew's ONE reply builder (the only ContentService call in the file), so
   scrubbing here makes the rule "no reply field may carry a raw credential", which a future route
   cannot reintroduce by returning an exception from somewhere new. */
function json_(obj, callback) {
  var body = scrubSecrets_(JSON.stringify(obj));
  reqReplied_(obj);         // request timing: reads `ok` only, swallows everything
  if (callback) {
    return ContentService.createTextOutput(callback + '(' + body + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(body).setMimeType(ContentService.MimeType.JSON);
}

/* THE SAME ARGUMENT AS json_, APPLIED TO THE OTHER EXIT (2026-09-17).
 *
 * `json_` made the rule "no reply field may carry a raw credential" true by construction. Mail was
 * still seven hand-written `MailApp.sendEmail` calls, and exactly ONE of them scrubbed — the
 * unfiled-bug notice, which is the only one anybody had gone looking at. The other six are built
 * from caught exceptions and stored diagnostics in the ordinary way, and an unreachable GX Core or
 * SPIFF is precisely when those carry `Address unavailable: <the whole url>`.
 *
 * An email is the WORSE exit of the two. A screen flashes an error at one person and is gone; a
 * message sits in a mailbox, gets forwarded, and is searchable years later — and Crew's mail goes to
 * the two people who administer payroll.
 *
 * So this is the only MailApp call in the engine, pinned by the test the same way json_'s
 * ContentService count is. A route that starts sending mail cannot reintroduce the hole by writing
 * its own send, because there is nothing to copy that skips this.
 *
 * `bugNotify_` still scrubs its own subject and body. Scrubbing is idempotent, and that one is the
 * send this whole class of bug was first found in — leaving it stated there costs nothing and
 * survives somebody refactoring this wrapper. */
function sendMail_(o) {
  var m = o || {};
  var out = {};
  for (var k in m) if (Object.prototype.hasOwnProperty.call(m, k)) out[k] = m[k];
  if (out.subject != null)  out.subject  = scrubSecrets_(out.subject);
  if (out.body != null)     out.body     = scrubSecrets_(out.body);
  if (out.htmlBody != null) out.htmlBody = scrubSecrets_(out.htmlBody);
  return MailApp.sendEmail(out);
}

// ─── Auth ───────────────────────────────────────────────────────────────────────

/**
 * Gate for anything touching staff PII. Delegates to GX Core so there is exactly one
 * password/session/grant system across the suite — Crew never mints or checks credentials itself.
 * Returns { ok, user, role } or { ok:false, error }.
 */
function libVersion_() {
  try {
    if (typeof GXCore === 'undefined' || !GXCore) return { ok: false, error: 'GXCore not bound' };
    if (typeof GXCore.libVersion !== 'function') {
      return { ok: false, error: 'pinned GXCore has no libVersion() - pre-v153' };
    }
    return { ok: true, gxcore: GXCore.libVersion() };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

/* Crew mints and checks no credential of its own — GX Core's requireAuth is the gate. What Crew
   owns is WHICH parameter the credential is read out of, and that is AUTH_PARAM_NAMES_, so the
   names this app accepts and the names its scrub redacts cannot drift apart again. The request is
   forwarded with the resolved credential under the canonical `token` name and nothing else
   dropped: Core reads `token` first, so ?session= and ?auth= authenticate exactly as before. */
function requireCrew_(p) {
  var params = p || {};
  var auth = requireCrewSession_(params);
  /* THE PAY GATE (see canSeePay_). Here, and not in each incentive handler, so a pay route added
     later is covered the day it is written: every session-reachable pay route goes through this
     function, and isPayAction_ matches the whole `incentive*` family by prefix. */
  if (auth && auth.ok === true && isPayAction_(params.action) && !canSeePay_(auth)) {
    return { ok: false, error: NO_PAY_ERROR_, code: 'no_pay' };
  }
  return auth;
}
function requireCrewSession_(params) {
  var tok = authParamValue_(params);
  // Nothing presented: hand the request straight over so Core phrases the refusal, as it always has.
  if (!tok) return GXCore.requireAuth(params, 'crew');
  var q = {};
  for (var k in params) if (Object.prototype.hasOwnProperty.call(params, k)) q[k] = params[k];
  q.token = tok;
  return GXCore.requireAuth(q, 'crew');
}

/* ══ WHO MAY SEE PAY (Sky, 2026-11-05: "can we make it so tawny doesn't see pay info?") ══════════
 *
 * A Crew grant opens the ROSTER. Pay is a second question, answered here: the people named in the
 * Script Property CREW_PAY_VIEWERS (comma-separated GX user ids, set with
 * ?action=pay_viewers&to=mike,shawn — deploy-secret), plus the approver and the backup approver,
 * who cannot do their job without the figures. Everyone else with a Crew grant gets the roster with
 * no wage and no pay basis, and is refused every incentive route.
 *
 * AN ALLOWLIST, so it fails CLOSED: an empty property, an unknown user, or an unreadable approver
 * setting all mean "no pay". Never a check on a person's name in code, and never a role: GX Core's
 * roles answer "may this person edit", which is a different question (Tawny may well need to edit
 * the roster and still not see wages).
 *
 * WHAT "PAY" IS: wage, pay_type (and the derived wage_exempt and the `wage` gap flag) on the
 * roster, and every `incentive*` route plus approver_away. The deploy-secret pay routes
 * (incentive_history, pdf_file, pay_audit, backups, the store email) never accept a session and
 * are unchanged. Pinned by tests/pay_access_test.js. */
var PAY_VIEWERS_PROP = 'CREW_PAY_VIEWERS';
var NO_PAY_ERROR_ = 'Pay figures are not shown to this account. Ask Sky if that is wrong.';
var PAY_ACTIONS_EXTRA_ = ['approver_away'];
function isPayAction_(action) {
  var a = String(action || '').trim().toLowerCase();
  return a.indexOf('incentive') === 0 || PAY_ACTIONS_EXTRA_.indexOf(a) >= 0;
}
function payViewerIds_() {
  var raw = '';
  try { raw = String(PropertiesService.getScriptProperties().getProperty(PAY_VIEWERS_PROP) || ''); }
  catch (e) { raw = ''; }
  return raw.split(/[,;\s]+/).map(function (x) { return x.trim().toLowerCase(); })
            .filter(function (x) { return !!x; });
}
function canSeePay_(auth) {
  if (!auth || auth.ok !== true) return false;
  var me = String(auth.user || '').trim().toLowerCase();
  if (!me) return false;
  if (payViewerIds_().indexOf(me) >= 0) return true;    // cheap first: no GX Core read
  try { if (approverIds_().indexOf(me) >= 0) return true; } catch (e) {}
  try { if (backupApproverIds_().indexOf(me) >= 0) return true; } catch (e) {}
  return false;
}
/* A roster row with the pay fields taken OUT, not blanked — an empty wage would read as "not set"
   and paint a gap on every person. A COPY: the joined rows are shared with the review payload. */
var PAY_ROW_FIELDS_ = ['wage', 'pay_type', 'wage_exempt', 'not_on_payroll'];
function stripPayFromRow_(r, today) {
  var o = {};
  for (var k in r) {
    if (Object.prototype.hasOwnProperty.call(r, k) && PAY_ROW_FIELDS_.indexOf(k) < 0) o[k] = r[k];
  }
  o.flags = (r.flags || []).filter(function (f) { return f !== 'wage'; });
  o.needs_setup = needsSetup_(o, today || new Date());
  return o;
}
/* Deploy-secret route: ?action=pay_viewers[&to=mike,shawn]. No `to` reads; an empty one clears
   (approver and backup still see pay). Ids only, lowercased; anything else is refused whole. */
function payViewersRoute_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  if (p.to == null) return { ok: true, pay_viewers: payViewerIds_() };
  var ids = String(p.to).split(/[,;\s]+/).map(function (x) { return x.trim().toLowerCase(); })
                .filter(function (x) { return !!x; });
  for (var i = 0; i < ids.length; i++) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(ids[i])) {
      return { ok: false, error: 'not a GX user id: ' + ids[i] + ' — nothing was changed' };
    }
  }
  var props = PropertiesService.getScriptProperties();
  if (!ids.length) props.deleteProperty(PAY_VIEWERS_PROP);
  else props.setProperty(PAY_VIEWERS_PROP, ids.join(','));
  return { ok: true, pay_viewers: ids };
}

/**
 * Writes need an edit-grade grant; `viewer` can read the roster but not change it.
 *
 * GX Core's actual role vocabulary is viewer / editor / admin / director — `editor` is the
 * plain "can edit this app" grant and MUST be here, or granting someone crew/editor would hand
 * them a read-only roster while the role name says otherwise. `manager` is not in Core's
 * vocabulary today; it is allowed for the HR-manager grants CLAUDE.md anticipates.
 *
 * Deliberately an allowlist, not `role !== 'viewer'` — an unrecognized or empty role should fall
 * through to read-only rather than silently earning write access to staff PII.
 */
var EDIT_ROLES = ['admin', 'editor', 'director', 'manager'];
function canEdit_(auth) {
  var role = String((auth && auth.role) || '').toLowerCase();
  // Prefer GX Core's canonical helper (v126+) so every spoke agrees on what "can edit" means —
  // Crew's own list was missing `editor` until it was caught here. Falls back to the local
  // allowlist if the library predates it, so a version skew can never fail OPEN.
  try {
    if (typeof GXCore.roleCanEdit === 'function') return !!GXCore.roleCanEdit(role);
  } catch (e) { /* fall through */ }
  return EDIT_ROLES.indexOf(role) >= 0;
}

/**
 * The deploy secret gates machine-to-machine calls (celebrations feed, seed preview) where there
 * is no user session.
 *
 * The suite's deploy secret lives in GX Core, which only exposes it through a private validator,
 * so a spoke cannot read it via the library. Rather than copy the secret into every spoke (one
 * more place to leak it, one more place to rotate), we ASK Core whether a given secret is good,
 * using a cheap already-secret-gated route.
 *
 * The property name is `GX_DEPLOY_SECRET` suite-wide (decided 2026-08-20 — every other constant
 * is GX_, and GC_ was the lone outlier, which is exactly how two names drifted apart unnoticed).
 * Core still tolerates GC_ as a migration fallback; do NOT write new code against that name.
 *
 * A local GX_DEPLOY_SECRET script property short-circuits this if anyone sets one later. Both
 * halves have to agree — this is the name the CODE reads, and the name SET in Script Properties
 * cannot be read from outside the project, so a mismatch fails silently and looks like success.
 * Positive results are cached briefly, keyed by digest — never by the secret itself.
 */
function deploySecretOk_(p) {
  var given = String((p && p.secret) || '');
  if (!given) return false;

  var local = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (local) return given === local;

  var digest = Utilities.base64Encode(
    Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, given)).slice(0, 24);
  var cache = CacheService.getScriptCache();
  var ckey  = 'gxsecret:' + digest;
  var hit   = cache.get(ckey);
  if (hit) return hit === '1';

  var ok = false;
  try {
    var url = GXCORE_URL + '?action=notes&app=crew&status=resolved&secret=' + encodeURIComponent(given);
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    var body = res.getContentText();
    // Core replies { ok:false, error:'bad deploy secret' } for a wrong one. Anything that isn't
    // clean JSON (Drive's intermittent HTML page) must NOT be read as a pass.
    if (body && body.charAt(0) === '{') ok = !!(JSON.parse(body) || {}).ok;
  } catch (e) {
    ok = false;
  }
  // Only cache a definite yes. Caching a no would make a transient Drive HTML blip lock a valid
  // caller out for the whole TTL.
  if (ok) cache.put(ckey, '1', 300);
  return ok;
}

// ─── Crew's attribute store ─────────────────────────────────────────────────────

/**
 * Crew's own spreadsheet. Created on first call and remembered in ScriptProperties, so the
 * script stays standalone (no container binding to lose) and nobody has to hand-wire an ID.
 */
/* ?action=perf_probe (deploy-secret, READ-ONLY) — times the primitives the incentive screen is built
   from, each on its own, so a slow load can be pinned to a cause instead of guessed at. Every call is
   a read; nothing here writes except what crewSheet_ itself already does on every call. */
function perfProbe_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var out = {}, t;
  function time(label, fn) {
    t = Date.now();
    try { fn(); out[label] = Date.now() - t; }
    catch (e) { out[label] = 'error after ' + (Date.now() - t) + 'ms: ' + String((e && e.message) || e); }
  }
  var id = PropertiesService.getScriptProperties().getProperty(CREW_SHEET_ID_PROP);
  time('openById', function () { SpreadsheetApp.openById(id); });
  time('openById_again', function () { SpreadsheetApp.openById(id); });
  time('crewSheet_1', function () { crewSheet_(); });
  time('crewSheet_2', function () { crewSheet_(); });
  time('readTab_history', function () { readTab_(HISTORY_TAB, HISTORY_HEADERS); });
  time('readTab_history_again', function () { readTab_(HISTORY_TAB, HISTORY_HEADERS); });
  time('readTab_inputs', function () { readTab_(INPUTS_TAB, INPUTS_HEADERS); });
  time('readTab_workflow', function () { readTab_(WF_TAB, WF_HEADERS); });
  time('readAttrs_', function () { readAttrs_(); });
  time('getKv_anchor', function () { GXCore.getKv('cfg.payPeriodAnchor'); });
  time('getKv_anchor_again', function () { GXCore.getKv('cfg.payPeriodAnchor'); });
  time('getKv_thresholds', function () { GXCore.getKv('incentiveThresholds'); });
  time('computedPeriods_', function () { computedPeriods_(); });
  time('getEmployees', function () { GXCore.getEmployees(); });
  time('getEmployees_again', function () { GXCore.getEmployees(); });
  time('getStores', function () { GXCore.getStores(); });
  time('getSalesDaily_14d', function () { coreSalesDaily_('', '2026-08-31', '2026-09-13'); });
  time('historyPeriods_', function () { historyPeriods_(); });
  time('historyBand_', function () { historyBand_(''); });
  /* What GX Core's snapshot door answers, per period — the screen's fast path depends on it. */
  ['', String(p.pp_start || '')].forEach(function (pp, i) {
    if (i && !pp) return;
    var label = 'incentivePerf' + (pp ? '_' + pp : '_current');
    var d = null;
    time(label, function () { d = GXCore.incentivePerf({ pp_start: pp }); });
    out[label + '_meta'] = d ? { ok: d.ok, snapshot: d.snapshot, error: d.error, pp_start: d.pp_start,
                                 current: d.payPeriod && d.payPeriod.current, computed_at: d.computed_at,
                                 age_minutes: d.age_minutes, max_age_minutes: d.max_age_minutes,
                                 stale: d.stale, cache_policy: d.cache_policy } : null;
  });
  out.ok = true;
  return out;
}

/* ONE PREPARED ATTRS SHEET PER REQUEST (2026-09-15). crewSheet_ is how every tab is reached —
   sheetOf_ asks it for the spreadsheet — and each call re-read the header row and re-applied the
   plain-text format to three columns. perf_probe measured that at 300-600ms a call, even with
   SpreadsheetApp.openById itself answering in 2-9ms, and one incentive load made five or six of
   them. The work is the same every time within a request, so it is done once.
   CLEARED AT THE TOP OF route_ — Apps Script can reuse a warm instance, and a module global
   outlives the request that filled it. Per request, not per instance, is the whole rule. */
var _crewSheetMemo_ = null;
function crewSheet_() {
  if (_crewSheetMemo_) return _crewSheetMemo_;
  _crewSheetMemo_ = crewSheetPrepare_();
  return _crewSheetMemo_;
}

/* AUTO-CREATE IS FOR AN EMPTY INSTALL ONLY. IT MUST NEVER REPLACE A SHEET WE ALREADY KNOW ABOUT.
 *
 * THIS FIRED IN PRODUCTION ON 2026-10-03. The shipped version opened the workbook by its stored id
 * and, on ANY throw, built a new spreadsheet and overwrote CREW_SHEET_ID with the empty one. One
 * transient Drive error was enough: at 17:45 UTC Crew read the real sheet normally, at 18:00 UTC it
 * created a replacement, and from then on every wage, birthday, permit number and employee number
 * read blank for everybody. Recovery was putting the old id back by hand.
 *
 * THE FAILURE IS SO QUIET BECAUSE OF WHAT SURVIVES. Identity — name, store, role, hire date — comes
 * from GX Core, so the roster still looked populated and correct. Only the columns this workbook
 * owns went blank, which reads as "nobody has filled these in" rather than as an outage. The same
 * degrade-into-a-smaller-number shape this suite keeps recording.
 *
 * AND THE NEW FILE HAS THE SAME NAME, so Drive shows two identical titles and the only way to tell
 * them apart is size. Nothing was deleted — the original was intact the whole time — but nothing
 * pointed at it any more, and a stored id is the only record of which one is real.
 *
 * SO: a stored id that will not open is an ERROR, and it names both the id and the property to put
 * back. A missing id still auto-creates, because a fresh install genuinely has nowhere to look and
 * there is nothing there to lose. "No sheet yet" and "the sheet I was told about is unreachable"
 * are different questions, and only the first one has a safe automatic answer.
 */
/* THE PLAIN-TEXT PIN IS A WRITER'S JOB, NOT A READER'S (2026-10-13).
 *
 * Sheets turns "00" into the number 0 — and "05-19" into a date — the moment either lands in a cell
 * that is not plain text. The owner's employee number is 00. So `employee_number`, `birthday` and
 * `permit_number` are pinned to `@`.
 *
 * That pin used to be re-applied by EVERY request, on the first touch of the workbook: three
 * whole-column format WRITES on requests that only read. Measured live at 0.36-0.70s per request.
 * And it bought a reader nothing: formatting a cell that already holds the number 0 makes it the
 * text "0", never "00" again. What it protects is the NEXT WRITE — so it is applied where a write is:
 *
 *   forWrite === true   writeAttrs_, the one function that writes a row to this tab, asks for the
 *                       tab this way immediately before every write. The pin is applied then,
 *                       every time, by header NAME (a column somebody moved or inserted is found
 *                       where it now is), with no flag or memo saying "already done" — a restored
 *                       backup, a new workbook or a hand-cleared format invalidates any such flag
 *                       silently, and re-applying is the only check that cannot be stale.
 *   a NEW tab           is pinned as it is created, before any row exists. It was not, before: the
 *                       branch below returned a brand-new tab unformatted. That never bit, because
 *                       every writer reads the tab first and the read is what created it — but a
 *                       writer that did not would have stored its first "00" as 0.
 *   everything else     (reads) gets the tab as it is. Nothing is written to it.
 *
 * READS DO NOT NEED THE PIN. Numbers are compared numerically (assignNumbers_, setNumber_), permits
 * through metrcPermitKey_, and normBirthday_ reads a date-coerced cell as the day it holds.
 *
 * `forWrite` is a FUNCTION ARGUMENT compared with `=== true`. crewSheet_() passes nothing.
 * tests/attr_text_pin_test.js fails if anything but writeAttrs_ writes to this tab, if a write lands
 * before its pin, or if a read-only request writes anything here at all. */
function crewSheetPrepare_(forWrite) {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty(CREW_SHEET_ID_PROP);
  var ss;
  if (id) {
    try {
      ss = SpreadsheetApp.openById(id);
    } catch (e) {
      /* THROWS. Refusing the request is the point: a Crew that cannot reach payroll data must stop,
         not carry on against an empty substitute. A transient Drive error costs one failed load and
         the next request succeeds; building a replacement cost a day of blank wages. */
      throw new Error(
        'GX Crew HR workbook ' + id + ' could not be opened (' + ((e && e.message) || e) + '). ' +
        'NOT auto-creating a replacement — the data is almost certainly intact and only this id ' +
        'reaches it. If this persists, check the file in Drive and restore ' + CREW_SHEET_ID_PROP +
        ' in Script Properties; do not let anything write until it is back.');
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create('GX Crew — HR data (PII: do not share)');
    props.setProperty(CREW_SHEET_ID_PROP, ss.getId());
  }
  var sh = ss.getSheetByName(ATTR_TAB);
  /* Sheets turns "00" into the number 0 unless the column is explicitly plain text. Reserved
     numbers like the owner's 00 have to survive the round trip. By header name, whole column. */
  var pinText = function (headers) {
    ['employee_number', 'birthday', 'permit_number'].forEach(function (h) {
      var c = headers.indexOf(h);
      if (c >= 0) sh.getRange(2, c + 1, Math.max(sh.getMaxRows() - 1, 1), 1).setNumberFormat('@');
    });
  };
  if (!sh) {
    sh = ss.insertSheet(ATTR_TAB);
    sh.getRange(1, 1, 1, ATTR_HEADERS.length).setValues([ATTR_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
    pinText(ATTR_HEADERS);     // a new tab is pinned before it can hold a row, whoever asked for it
    return sh;
  }
  // Migrate in place when ATTR_HEADERS grows. Appending only — existing columns keep their
  // position so no stored value shifts under a different header.
  var width = Math.max(sh.getLastColumn(), 1);
  var have  = sh.getRange(1, 1, 1, width).getValues()[0].map(function (h) { return String(h || '').trim(); });
  var missing = ATTR_HEADERS.filter(function (h) { return have.indexOf(h) < 0; });
  if (missing.length) {
    sh.getRange(1, have.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    have = have.concat(missing);
  }
  // Only a caller about to WRITE pays for the pin — see the note above this function.
  if (forWrite === true) pinText(have);
  return sh;
}

/** All stored attributes, as { employee_id → row object }. */
function attrHeaders_(sh) {
  return sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0]
           .map(function (h) { return String(h || '').trim(); });
}

/* employee_id -> sheet row number for the attrs tab, built for free while readAttrs_ already scans
   every row. writeAttrs_ reads this to skip its own id-column scan on a per-field save — the save
   path this repo already timed at nineteen people taking a minute or two through the JOINED read
   (rosterJoin_'s ~9.8s GXCore.getEmployees() + this tab), so the write side gets the same treatment.
   Same TTL and the same bust as the roster cache: it is only ever trustworthy for as long as the
   attrs tab hasn't changed underneath it, which is exactly the roster cache's own lifetime. */
var ATTR_INDEX_CACHE_KEY = 'crew:attrIndex:v1';

function readAttrs_() {
  var sh = crewSheet_();
  var last = sh.getLastRow();
  if (last < 2) return Object.create(null);
  var hdr = attrHeaders_(sh);
  var values = sh.getRange(2, 1, last - 1, hdr.length).getValues();
  var out = Object.create(null);
  var idRow = Object.create(null);
  for (var i = 0; i < values.length; i++) {
    var row = {};
    for (var c = 0; c < hdr.length; c++) row[hdr[c]] = String(values[i][c] == null ? '' : values[i][c]).trim();
    if (row.employee_id) { out[row.employee_id] = row; idRow[row.employee_id] = i + 2; }
  }
  try { CacheService.getScriptCache().put(ATTR_INDEX_CACHE_KEY, JSON.stringify(idRow), ROSTER_CACHE_TTL); }
  catch (e) { /* the index is only an optimization; writeAttrs_ falls back to scanning without it */ }
  return out;
}

/**
 * Upsert one employee's attributes. Locked, because two managers editing the roster at once
 * would otherwise race on the same row and one edit would silently vanish.
 */
function writeAttrs_(rec) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    /* A WRITE PREPARES THE SHEET FRESH, not from the per-request memo. Preparing re-applies the
       plain-text format down to the sheet's current last row — the thing that keeps employee number
       "00" from becoming 0 — and a bulk import appends person after person in one request, so each
       write must see the rows the previous one added. Reads are what the memo is for.
       `true` IS WHAT ASKS FOR THE PIN, and this is the only place it is passed: every row written to
       this tab comes through here, so every write is preceded by it. Do not drop the argument, and
       do not write to this tab from anywhere else. */
    var sh = _crewSheetMemo_ = crewSheetPrepare_(true);
    var last = sh.getLastRow();
    var targetRow = 0;
    if (last >= 2) {
      /* THE CACHED INDEX IS NEVER TRUSTED BLINDLY. A stale or wrong entry pointing at the wrong
         row would silently overwrite somebody else's record — worse than the full scan it exists
         to replace — so a hit is verified against the live cell before use, one read instead of
         the whole column. A miss, a cold cache or a verification failure all fall back to the
         same linear scan writeAttrs_ has always done; this only ever makes the common case fast. */
      var targetGuess = null;
      try {
        var hit = CacheService.getScriptCache().get(ATTR_INDEX_CACHE_KEY);
        if (hit) targetGuess = (JSON.parse(hit) || {})[rec.employee_id];
      } catch (e) { /* fall through to the scan */ }
      if (targetGuess && targetGuess >= 2 && targetGuess <= last &&
          String(sh.getRange(targetGuess, 1).getValue()).trim() === rec.employee_id) {
        targetRow = targetGuess;
      } else {
        var ids = sh.getRange(2, 1, last - 1, 1).getValues();
        for (var i = 0; i < ids.length; i++) {
          if (String(ids[i][0]).trim() === rec.employee_id) { targetRow = i + 2; break; }
        }
      }
    }
    var hdr = attrHeaders_(sh);
    var row = hdr.map(function (h) { return rec[h] == null ? '' : rec[h]; });
    if (targetRow) sh.getRange(targetRow, 1, 1, hdr.length).setValues([row]);
    else           sh.appendRow(row);
  } finally {
    lock.releaseLock();
  }
}

// ─── Normalization ──────────────────────────────────────────────────────────────

/**
 * A stored yes/no. Sheets hands back a checkbox as the BOOLEAN true, a typed cell as the string
 * 'TRUE', and our own writes as 'yes' — readAttrs_ stringifies all three, so compare on text and
 * accept every spelling rather than betting on which one a human used.
 */
function isTruthyFlag_(v) {
  var s = String(v == null ? '' : v).trim().toLowerCase();
  return s === 'yes' || s === 'true' || s === 'y' || s === '1';
}

/* ─── "Does this person still work here?", in ONE place ──────────────────────────────────────────
 *
 * Every caller that asks this question was answering it inline, and by 2026-08-29 there were five
 * spellings of the answer across the file. Four of them missed `'false'`; one — getCelebrations_,
 * the ONE endpoint whose output leaves Crew for the all-staff kiosk — missed `'retired'` and
 * `'merged'`, so the kiosk announced birthdays and work anniversaries for people who had left and
 * for merged tombstone records. It went unnoticed because it only shows itself on the one day a
 * year each affected person has a date, on a screen nobody audits, and a retired person's card
 * looks exactly like everyone else's.
 *
 * The values, and why each is here:
 *   retired    — left the company. Still in the sheet, because they worked the periods they worked.
 *   merged     — a TOMBSTONE. getEmployees() still returns it and it still matches on name, so a
 *                caller that keeps it either double-counts a live person or renders a ghost.
 *   inactive / terminated — other spellings the registry has carried.
 *   false      — the boolean-as-text case. Booleans are TEXT throughout the suite, so an `active`
 *                column that says "false" arrives here as the status string 'false'.
 *
 * NOT every status check should call this. Three deliberately ask a different question and keep
 * their own logic: rosterJoin_ needs retired and merged told APART (it renders both, differently);
 * identity_health COUNTS them separately; identity_repair excludes only merged, because a retired
 * person with a damaged full_name still wants repairing. Those are marked where they sit. */
function statusIsLive_(status) {
  var st = String(status == null ? '' : status).trim().toLowerCase() || 'active';
  return st !== 'retired' && st !== 'merged' && st !== 'inactive' &&
         st !== 'terminated' && st !== 'false';
}

/**
 * Leaderboard's join key. MUST stay byte-identical to `nameToKey_` in the Leaderboard repo
 * (endpoints.gs) — it is how the celebrations feed lines up with the kiosk's roster, and a
 * drift here shows up as staff silently missing from the board rather than as an error.
 */
function nameToKey_(name) {
  // trim() must come BEFORE whitespace becomes underscores. It used to run last, so a padded cell
  // produced a DIFFERENT key: "  Sky Pinnick " -> "_sky_pinnick_" rather than "sky_pinnick", and
  // trim() then had no whitespace left to remove. Trailing spaces in spreadsheet cells are routine,
  // and this is the key the whole suite joins a person on — the failure is not an error, it is a
  // person silently detached from their own record.
  return String(name || '').toLowerCase().replace(/["'`]/g, '').replace(/\./g, '').trim().replace(/\s+/g, '_');
}

/**
 * Birthday → 'MM-DD'. Accepts 'MM-DD', 'YYYY-MM-DD', or 'M/D' and DELIBERATELY discards any
 * year: see the PII note at the top. Returns '' for anything unparseable rather than guessing.
 */
function normBirthday_(v) {
  var s = String(v == null ? '' : v).trim();
  if (!s) return '';
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)      // YYYY-MM-DD → drop the year
       || s.match(/^()(\d{1,2})-(\d{1,2})$/)            // MM-DD
       || s.match(/^()(\d{1,2})\/(\d{1,2})$/);          // M/D
  if (!m) {
    /* A CELL SHEETS TURNED INTO A DATE. "05-19" typed into a birthday cell that is not plain text
       is stored as a date, and readAttrs_ hands it back as "Tue May 19 2026 00:00:00 GMT-0700
       (Pacific Daylight Time)" — which none of the three shapes above matches, so the birthday read
       as blank. The month and day are right there in that text. Read off the TEXT, never through
       getMonth(): the text is already in the script's zone, and a Date rebuilt from it and asked
       again in another zone is how a birthday moves a day. The year is discarded, as always. */
    var dm = s.match(/^[A-Z][a-z]{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}) \d{4} \d{2}:\d{2}:\d{2} GMT/);
    if (!dm) return '';
    m = ['', '', String(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].indexOf(dm[1]) + 1), dm[2]];
  }
  var mo = Number(m[2]), da = Number(m[3]);
  if (mo < 1 || mo > 12 || da < 1 || da > 31) return '';
  return pad2_(mo) + '-' + pad2_(da);
}

/** Work anniversary → 'YYYY-MM-DD'. Here the year IS the point (years of service). */
function normDate_(v) {
  var s = String(v == null ? '' : v).trim();
  if (!s) return '';
  var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) {
    var mo = Number(m[2]), da = Number(m[3]);
    if (mo < 1 || mo > 12 || da < 1 || da > 31) return '';
    return m[1] + '-' + pad2_(mo) + '-' + pad2_(da);
  }
  // Tolerate a real Date (Sheets hands these back when a cell was formatted as a date).
  var d = new Date(s);
  if (!isNaN(d.getTime())) return Utilities.formatDate(d, STORE_TZ, 'yyyy-MM-dd');
  return '';
}

function normShirt_(v) {
  var s = String(v == null ? '' : v).trim().toUpperCase();
  return SHIRT_SIZES.indexOf(s) >= 0 ? s : '';
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

// ─── Roster ─────────────────────────────────────────────────────────────────────

/**
 * The joined roster: GX Core identity (canonical) LEFT JOIN Crew attributes (ours).
 *
 * Note on the empty state: GX Core's `employees` tab currently has no writer anywhere in the
 * suite, so it is expected to come back empty until core-admin ships `gxUpsertEmployee` and a
 * seed. We surface that as an explicit `identity_source` diagnostic instead of rendering a
 * blank table, because "no employees" and "identity not seeded yet" are very different bugs.
 */





// ─── Employee numbers: system-assigned, never typed ─────────────────────────────
/*
 * employee_number is the canonical stable key the whole suite joins on, so it is issued by the
 * system rather than typed. Two properties matter more than convenience:
 *
 *   • NEVER REUSE. The next number is max(every number ever seen) + 1, counting retired and
 *     merged rows. Reissuing a retired person's number would silently attach their history to
 *     somebody new — 93 and 94 belong to Hinkle and Urenda, which is exactly why the first
 *     backfill had to start at 95 rather than the 93 that looked free.
 *   • DETERMINISTIC ORDER. Hire date first, so the sequence reflects who arrived when. People
 *     with no hire date on file cannot be placed in that order, so they sort last by name and
 *     are REPORTED as such — the number is still correct, but its position carries no meaning
 *     and nobody should read tenure into it.
 */
function assignNumbers_(p) {
  var auth = deploySecretOk_(p) ? { ok: true, user: 'tooling', role: 'admin' } : requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };
  return assignNumbersRun_(auth, String(p.confirm || '') === 'yes');
}

/* The allocator itself, after auth. Also called by resolveReview_ right after a new hire is added,
   so a person never arrives without a number (Sky, 2026-11-13: Logan Turney sat with a "run the
   auto-assign" warning that no button on the screen could act on). */
function assignNumbersRun_(auth, confirm) {
  var p = { confirm: confirm ? 'yes' : '' };
  var identity = GXCore.getEmployees() || [];
  var attrs = readAttrs_();

  // Every number ever issued, from BOTH stores and regardless of status.
  var used = {}, maxN = 0;
  function note(v) {
    var n = parseInt(String(v || '').trim(), 10);
    if (!isNaN(n) && n > 0) { used[n] = true; if (n > maxN) maxN = n; }
  }
  identity.forEach(function (r) { note(r.employee_number); });
  Object.keys(attrs).forEach(function (k) { note(attrs[k].employee_number); });

  var need = identity.filter(function (r) {
    if (!statusIsLive_(r.status)) return false;
    var id = String(r.employee_id || '').trim();
    return !String((attrs[id] || {}).employee_number || r.employee_number || '').trim();
  });

  need.sort(function (a, b) {
    var ah = normDate_(a.hire_date), bh = normDate_(b.hire_date);
    if (ah && !bh) return -1;
    if (!ah && bh) return 1;
    if (ah && bh && ah !== bh) return ah < bh ? -1 : 1;
    return String(a.full_name).localeCompare(String(b.full_name));
  });

  var next = maxN + 1, plan = [];
  need.forEach(function (r) {
    while (used[next]) next++;            // belt and braces against a gap-filling mistake
    plan.push({ employee_id: String(r.employee_id).trim(), name: String(r.full_name || ''),
                hire_date: normDate_(r.hire_date) || '', number: next,
                ordered_by_hire_date: !!normDate_(r.hire_date) });
    used[next] = true; next++;
  });

  var noDate = plan.filter(function (x) { return !x.ordered_by_hire_date; })
                   .map(function (x) { return x.name; });
  var out = { ok: true, mode: String(p.confirm || '') === 'yes' ? 'assigned' : 'preview',
              highest_in_use: maxN, starting_at: maxN + 1, count: plan.length, plan: plan,
              no_hire_date: noDate };
  if (noDate.length) {
    out.warning = noDate.length + ' of these have no hire date, so their position in the sequence ' +
                  'is alphabetical, not chronological: ' + noDate.join(', ');
  }
  if (String(p.confirm || '') !== 'yes') {
    out.note = 'DRY RUN — nothing written. Repeat with confirm=yes.';
    return out;
  }

  var idRows = [];
  plan.forEach(function (a) {
    var prior = null;
    for (var i = 0; i < identity.length; i++) {
      if (String(identity[i].employee_id || '').trim() === a.employee_id) { prior = identity[i]; break; }
    }
    if (!prior) return;
    var merged = {};
    Object.keys(prior).forEach(function (k) { merged[k] = prior[k]; });   // read-merge-write
    merged.employee_id = a.employee_id;
    merged.employee_number = String(a.number);
    idRows.push(merged);

    var was = attrs[a.employee_id] || {};
    var rec = { employee_id: a.employee_id, name_key: nameToKey_(prior.full_name),
                full_name: String(prior.full_name || ''), employee_number: String(a.number),
                updated_at: new Date().toISOString(), updated_by: auth.user + ' (auto-number)' };
    // Carry EVERY stored attribute forward first, then apply the one field this call changes.
    // writeAttrs_ replaces the whole row, so anything not carried here is erased.
    attrFields_().forEach(function (k) { rec[k] = was[k] || ''; });
    rec.employee_number = String(a.number);
    writeAttrs_(rec);
  });
  if (idRows.length) GXCore.gxUpsertEmployees(idRows);
  bustRosterCache_();
  out.written = idRows.length;
  return out;
}


/**
 * Explicit override for a single employee number. Deliberately NOT exposed in the UI — numbers
 * are issued by assignNumbers_ — but reserved values exist (00 for the owner), and they have to
 * be settable by someone. Deploy-secret gated, and it refuses a number another person holds:
 * a collision here would graft one person's history onto another across every app that joins on it.
 *
 * A reserved number like 00 sits OUTSIDE the auto sequence on purpose: parseInt gives 0, which
 * the allocator ignores when computing the next number, so it can never collide with the series.
 */
function setNumber_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var id  = String(p.employee_id || '').trim();
  var num = String(p.number == null ? '' : p.number).trim();
  if (!id) return { ok: false, error: 'employee_id required' };
  if (!/^\d{1,5}$/.test(num)) return { ok: false, error: 'number must be 1-5 digits (leading zeros allowed)' };

  var identity = GXCore.getEmployees() || [];
  var attrs = readAttrs_();
  var prior = null, clash = null;
  identity.forEach(function (r) {
    var rid = String(r.employee_id || '').trim();
    if (rid === id) prior = r;
    var held = String((attrs[rid] || {}).employee_number || r.employee_number || '').trim();
    // Compare NUMERICALLY. Sheets coerces "00" to the number 0 on write, so a string compare
    // reads the stored "0" as different from the incoming "00" and waves a collision straight
    // through — which is exactly how a second person was handed 00.
    if (rid !== id && held !== '' && parseInt(held, 10) === parseInt(num, 10)) clash = r.full_name;
  });
  if (!prior) return { ok: false, error: 'unknown employee_id: ' + id };
  if (clash)  return { ok: false, error: 'number ' + num + ' is already held by ' + clash };

  var was = String((attrs[id] || {}).employee_number || prior.employee_number || '').trim();
  var merged = {};
  Object.keys(prior).forEach(function (k) { merged[k] = prior[k]; });
  merged.employee_id = id;
  merged.employee_number = num;
  GXCore.gxUpsertEmployee(merged);

  var a = attrs[id] || {};
  var rec = { employee_id: id, name_key: nameToKey_(prior.full_name),
              full_name: String(prior.full_name || ''), employee_number: num,
              updated_at: new Date().toISOString(), updated_by: 'tooling (reserved number)' };
  attrFields_().forEach(function (k) { rec[k] = a[k] || ''; });
  rec.employee_number = num;
  writeAttrs_(rec);
  bustRosterCache_();
  return { ok: true, employee_id: id, name: prior.full_name, was: was || '(none)', now: num };
}


// ─── Email proposals (firstname@greencrosscanna.com) ────────────────────────────
/*
 * The house convention is firstname@greencrosscanna.com, and gxSeedTeamEmails() already
 * establishes it as GX Core policy. That makes the convention a fine PROPOSAL GENERATOR — but
 * core-admin is right that deriving is not the same as knowing, and this roster proves why:
 *
 *   • First names collide. Two active Zacharys is why Leaderboard carries the nicknames
 *     "Zach B" and "Zach R" at all — the convention cannot name them both.
 *   • People go by something other than their legal first name. Andrew Phillips is "Drew";
 *     Robert Wydick goes by Nathan. Whether the mailbox is andrew@ or drew@ is a fact about
 *     Workspace, not something a rule can derive.
 *   • A derived address is not a mailbox. Deriving it does not create it, and a wrong address
 *     for a SPIFF payout fails silently.
 *
 * So this PROPOSES and reports every reason to doubt each one. Nothing is written; confirmed
 * addresses go in through the normal review/confirm path once a human has checked Workspace.
 */
function emailProposals_(p) {
  if (!deploySecretOk_(p)) {
    var auth = requireCrew_(p);
    if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  }
  var roleFilter = String(p.role || '').trim().toLowerCase();
  var rows = GXCore.getEmployees() || [];

  var firstOf = function (r) {
    return String(r.full_name || '').trim().split(/\s+/)[0] || '';
  };
  var slug = function (n) { return String(n || '').toLowerCase().replace(/[^a-z]/g, ''); };

  // Count first-name usage across EVERY active person, not just the filtered set — a collision
  // with someone outside the filter is still a collision.
  var firstCount = Object.create(null);
  rows.forEach(function (r) {
    if (!statusIsLive_(r.status)) return;
    var f = slug(firstOf(r));
    if (f) firstCount[f] = (firstCount[f] || 0) + 1;
  });

  var out = [];
  rows.forEach(function (r) {
    if (!statusIsLive_(r.status)) return;
    if (roleFilter && String(r.role_title || '').toLowerCase().indexOf(roleFilter) < 0) return;

    var first = firstOf(r), f = slug(first);
    var nick = String(r.preferred_name || '').trim();
    var doubts = [];
    if (firstCount[f] > 1) doubts.push('FIRST NAME COLLIDES with ' + (firstCount[f] - 1) + ' other active staff');
    if (nick && slug(nick) !== f) doubts.push('goes by "' + nick + '", so the mailbox may be ' + slug(nick) + '@');
    /*
     * employee_id was seeded from what DUTCHIE and LEADERBOARD call people — i.e. what they
     * actually go by day to day — while full_name now carries the legal form from HR/METRC.
     * Where those two disagree on the first name, the convention is ambiguous even though
     * nothing looks wrong: "Samuel Keck" with id sam_keck is a sam@, not a samuel@.
     */
    var idFirst = slug(String(r.employee_id || '').split('_')[0]);
    if (idFirst && f && idFirst !== f) {
      doubts.push('known elsewhere as "' + idFirst + '" (employee_id ' + r.employee_id +
                  '), so the mailbox may be ' + idFirst + '@');
    }
    if (!f) doubts.push('no usable first name');
    out.push({
      employee_id: String(r.employee_id || ''), name: String(r.full_name || ''),
      role: String(r.role_title || ''), preferred_name: nick,
      has_account: !!String(r.user_id || '').trim(),
      existing_user_id: String(r.user_id || ''),
      proposed: f ? f + '@greencrosscanna.com' : '',
      confident: doubts.length === 0,
      doubts: doubts
    });
  });

  out.sort(function (a, b) { return a.name.localeCompare(b.name); });
  return { ok: true, policy: 'firstname@greencrosscanna.com (GX Core, gxSeedTeamEmails)',
           counted: out.length,
           needing_account: out.filter(function (x) { return !x.has_account; }).length,
           confident: out.filter(function (x) { return !x.has_account && x.confident; }).length,
           needs_a_human: out.filter(function (x) { return !x.has_account && !x.confident; }).length,
           note: 'PROPOSALS ONLY — nothing written. A derived address is not a mailbox; confirm in Workspace before use.',
           proposals: out };
}


// ─── Account creation (verified addresses only) ─────────────────────────────────
/*
 * Creates the users row and links employees.user_id to it. Addresses come in from the payload
 * because they must be VERIFIED, never derived — this roster produced three cases no rule would
 * have got right: Sam Keck is samuel@, Pam Johnson is pamela@, but Zach Babcock is zach@.
 *
 * Note gxUpsertUser does NOT read-merge — it replaces the row. We therefore send the FULL users
 * schema rather than a partial record. That is safe here because passwords live in the separate
 * user_auth tab, so a rewrite cannot cost anyone their login; but it is the reason nothing
 * partial should ever be sent to it.
 *
 * A users row is identity + address only. It grants NO app access on its own (that is app_access,
 * superadmin-gated) and carries no password, so creating one cannot let anybody in.
 */
function createAccounts_(p, body) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var list = (body && body.accounts) || [];
  if (!list.length) return { ok: false, error: 'no accounts in payload' };
  var dry = String(p.confirm || '') !== 'yes';

  var identity = GXCore.getEmployees() || [];
  var byId = Object.create(null);
  identity.forEach(function (r) { byId[String(r.employee_id || '').trim()] = r; });

  var plan = [], problems = [];
  list.forEach(function (a) {
    var eid   = String(a.employee_id || '').trim();
    var email = String(a.email || '').trim().toLowerCase();
    var emp   = byId[eid];
    if (!emp)   { problems.push('unknown employee_id: ' + eid); return; }
    if (!/^[a-z0-9._-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) {
      problems.push(emp.full_name + ': not a valid address: ' + email); return;
    }
    // user_id follows the existing convention: the mailbox name, not a name slug.
    var uid = String(a.user_id || email.split('@')[0]).toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!uid) { problems.push(emp.full_name + ': could not derive a user_id'); return; }
    if (String(emp.user_id || '').trim() && String(emp.user_id).trim() !== uid) {
      problems.push(emp.full_name + ': already linked to account "' + emp.user_id +
                    '" — refusing to relink to "' + uid + '"');
      return;
    }
    var store = String(emp.home_store || '').trim();
    plan.push({ employee_id: eid, name: String(emp.full_name || ''), user_id: uid, email: email,
                // corporate is not a kiosk store, so it is not a default_store
                default_store: store === 'corporate' ? '' : store,
                already_linked: String(emp.user_id || '').trim() === uid });
  });

  var out = { ok: true, mode: dry ? 'preview' : 'commit',
              would_create: plan.filter(function (x) { return !x.already_linked; }).length,
              already_linked: plan.filter(function (x) { return x.already_linked; }).length,
              plan: plan, problems: problems };
  if (dry) { out.note = 'DRY RUN — nothing written. Repeat with confirm=yes.'; return out; }

  var linked = [];
  plan.forEach(function (a) {
    GXCore.gxUpsertUser({
      user_id: a.user_id, display_name: a.name, email: a.email, status: 'active',
      employee_id: a.employee_id, default_store: a.default_store, is_superadmin: 'FALSE',
      notes: 'created by GX Crew from a verified address'
    });
    var prior = byId[a.employee_id];
    var merged = {};
    Object.keys(prior).forEach(function (k) { merged[k] = prior[k]; });   // read-merge-write
    merged.employee_id = a.employee_id;
    merged.user_id = a.user_id;
    GXCore.gxUpsertEmployee(merged);
    linked.push(a.name + ' → ' + a.user_id + ' <' + a.email + '>');
  });
  bustRosterCache_();
  out.linked = linked;
  out.note = 'users rows carry no password and grant no app access — app_access is separate.';
  return out;
}


// ─── Avatar seed + clear-verification helpers ───────────────────────────────────
/*
 * WHERE THE AVATAR WRITE WENT (2026-08-25): to GX Core. `GXCore.setAvatar(ref, config, by)`
 * (v225) is the ONE place avatar_config is written, and it was built from THIS app's version of
 * the logic — seed pinned to employee_number, lock contention retried, a clear NAMED in clear=
 * and then verified to have landed. Leaderboard's own writer did none of that, so which
 * behavior a staff member got depended on which app they were standing in front of.
 *
 * Deleted with it: `avatarsForKiosk_` (route `avatars`), `avatarSave_` (route `avatar_save`) and
 * `resolveEmployee_`, which only avatarSave_ used. They were Crew's half of a Leaderboard
 * hand-off that never got wired — no caller anywhere in the suite, verified across the tree.
 * setAvatar does its own resolution (employee_id, employee_number, dutchie id, name).
 *
 * What stays here is what the READ paths need. `rosterJoin_` and `migrateLeaderboard_` re-derive
 * the seed at read time (that is why the stored seed could drift for a release without a single
 * face rendering wrong), and `saveIdentity_` still stamps it on the one path that does NOT
 * delegate — an avatar arriving alongside other identity fields, which stays a single atomic
 * row write rather than being split in two just to route the avatar separately.
 */

/**
 * THE avatar seed for one person — the single definition, because there is more than one door.
 *
 * A face is generated from this seed, so it must never move: it is pinned to employee_number,
 * which is issued once and never reused, precisely so a rename or a merge cannot hand someone a
 * different face. employee_id is only a fallback for someone not yet numbered; they get a stable
 * face the moment a number is assigned.
 *
 * It lives in a function because avatar_config used to be written through TWO doors in this app
 * — the old avatar_save route and roster_identity — and for a while only one of them stamped.
 * Nothing broke, because every reader re-derives the seed at READ time, so a config stored
 * without one still rendered correctly. That is exactly what made it hard to notice: the stored
 * record quietly drifted from the invariant while every rendered face stayed right. The write
 * itself is GXCore.setAvatar's job now (it pins the same way); this remains the READ-side
 * definition, and the one write path that stays local uses it so both agree.
 *
 * ONE DIFFERENCE FROM setAvatar, deliberate: this prefers Crew's attribute sheet over the Core
 * row, because a number can be recorded here first. In practice the two agree — assignNumbers_,
 * setNumber_ and hrImport_ all write employee_number to BOTH — and readers re-derive anyway, so
 * a stored seed can only ever be advisory. Do not "fix" it by dropping the attrs lookup: it is
 * the reader's answer, and the reader is what a face is actually generated from.
 */
function avatarSeedFrom_(attrRow, coreRow, employeeId) {
  var num = String((attrRow && attrRow.employee_number) ||
                   (coreRow && coreRow.employee_number) || '').trim();
  return num || String(employeeId || '').trim();
}

/*
 * Convenience for the single-record path that still stamps locally (saveIdentity_'s mixed
 * write), which holds no attrs map. The bulk paths (migrateLeaderboard_, rosterJoin_) have
 * already read attrs for their whole loop and call avatarSeedFrom_ directly rather than
 * re-reading the sheet per person.
 */
function avatarSeed_(employeeId, priorRow) {
  return avatarSeedFrom_(readAttrs_()[employeeId], priorRow, employeeId);
}

/**
 * Which fields did the caller ask to BLANK that are still set afterwards?
 *
 * GX Core's gxUpsertEmployee is a PATCH: `if (p[k] === '') return;  // absent means "leave alone"`.
 * That guard is deliberate and good — it is what stops a partial write blanking a live record, the
 * failure that reduced a real employee to an id and a status in August. But it has a consequence
 * nobody had written down: THERE IS NO WAY TO CLEAR A FIELD. A requested blank is not refused, it
 * is ignored, and the write reports success.
 *
 * Crew was reporting its own INTENT as the outcome — `cleared: !cfg`, computed from what Crew meant
 * to do rather than from what happened — while Core was returning the truth in `cleared` and Crew
 * discarded the return value. So "Remove avatar" reported success and changed nothing.
 *
 * This compares the request against Core's own answer. Callers must surface the result: a silent
 * no-op that claims success is the exact failure mode this app keeps finding elsewhere.
 */
function unclearedFields_(prior, changes, res) {
  var actuallyCleared = {};
  ((res && res.cleared) || []).forEach(function (k) { actuallyCleared[k] = 1; });
  return Object.keys(changes || {}).filter(function (k) {
    return String(changes[k] == null ? '' : changes[k]) === '' &&   // caller asked to blank it
           String((prior && prior[k]) || '').trim() &&              // there was something there
           !actuallyCleared[k];                                     // and Core did not remove it
  });
}



// ─── METRC connector (Oregon) ───────────────────────────────────────────────────
/*
 * Worker-permit truth, straight from the state system, replacing the per-store spreadsheet
 * exports we had been importing by hand.
 *
 * CREDENTIALS LIVE IN SCRIPT PROPERTIES, never in this file and never in the frontend:
 *   METRC_VENDOR_KEY   the integrator/software key Metrc issues
 *   METRC_USER_KEY     the user key generated inside Metrc by the license owner
 *   METRC_LICENSES     comma-separated license numbers (e.g. 050-12997,050-13000,…)
 * Metrc authenticates as Basic base64(vendorKey:userKey) — BOTH halves are required; the
 * vendor key is the username. A user key alone cannot authenticate at all.
 *
 * WHY THIS MATTERS BEYOND CONVENIENCE: the review queue currently asks whether retired staff
 * still hold live access, and the honest answer needed a human to open Metrc. With this, Crew
 * can check it directly — which is the difference between a flag someone must chase and a fact.
 */
/*
 * Base URL is a PROPERTY, not a constant, because sandbox and production are different hosts
 * holding different data:
 *   production  https://api-or.metrc.com          — real Green Cross staff and permits
 *   sandbox     https://sandbox-api-or.metrc.com  — Metrc's generic test data, periodically reset
 * Sandbox is for passing Metrc's evaluation. It cannot answer a question about OUR staff, so any
 * audit run against it must be labeled as such rather than mistaken for the real thing.
 */
var METRC_BASE_DEFAULT = 'https://api-or.metrc.com';

function metrcCreds_() {
  var props = PropertiesService.getScriptProperties();
  return {
    base: String(props.getProperty('METRC_BASE') || METRC_BASE_DEFAULT).replace(/\/+$/, ''),
    vendor: String(props.getProperty('METRC_VENDOR_KEY') || '').trim(),
    user:   String(props.getProperty('METRC_USER_KEY') || '').trim(),
    licenses: String(props.getProperty('METRC_LICENSES') || '').split(',')
                .map(function (x) { return x.trim(); }).filter(Boolean)
  };
}

/*
 * PRODUCTION METRC IS READ-ONLY, AND metrcGet_ IS THE ONLY CALL THAT REACHES IT.
 *
 * Dutchie already reports Green Cross sales to Metrc. A second system writing there would create
 * duplicate records and an OLCC traceability problem, so Sky's standing rule is that production
 * receives GET and nothing else. It is held by construction, and pinned by
 * tests/metrc_v2_test.js:
 *   • metrcGet_ is the ONLY fetch in this connector. It hardcodes method 'get', sends no payload,
 *     and takes no method argument, so there is nothing to pass.
 *   • the two sandbox bootstrap tools that used to POST (metrc_setup, metrc_probe) were removed on
 *     2026-10-12, once the evaluation they served was finished. Nothing here sends a body.
 * Do not add a method parameter here, and do not add a second fetch to any Metrc host.
 *
 * THE API IS v2. Metrc, in writing, 2026-10-12: "v2 keys can not use v1 calls." Green Cross's
 * production keys are v2 keys, so every path here is /…/v2/. v2 wraps a list as
 * { Data: […], Total, TotalRecords, PageSize, RecordsOnPage, Page, CurrentPage, TotalPages } where
 * v1 returned a bare array — read lists through metrcGetAll_, which unwraps and follows the pages.
 */
var METRC_MAX_PAGES = 50;

/**
 * Every row of a v2 list, across every page.
 *
 * AN UNEXPECTED SHAPE THROWS, IT DOES NOT READ AS "NOBODY". A caller that got [] from a response it
 * could not parse would report that no retired staff hold access, or that nobody's permit needs
 * updating — both of which look exactly like good news. Same for a short read: when Metrc states
 * how many records exist and a different number arrived, the read is incomplete and says so.
 *
 * pageSize is deliberately not sent. Metrc's maximum is not something this code knows, and the
 * default plus TotalPages reads everything without guessing at it.
 */
function metrcGetAll_(path, params) {
  var all = [], page = 1, totalPages = 1, expected = null;
  do {
    var q = {};
    Object.keys(params || {}).forEach(function (k) { q[k] = params[k]; });
    q.pageNumber = page;
    var res = metrcGet_(path, q);
    if (!res || Array.isArray(res) || !Array.isArray(res.Data)) {
      throw new Error('METRC answered ' + path + ' in an unexpected shape (no Data list) — nothing ' +
                      'read. The v2 API wraps every list as {Data: […], TotalPages: n}.');
    }
    all = all.concat(res.Data);
    totalPages = Number(res.TotalPages) || 1;
    if (res.TotalRecords != null && isFinite(Number(res.TotalRecords))) expected = Number(res.TotalRecords);
    page++;
  } while (page <= totalPages && page <= METRC_MAX_PAGES);
  if (totalPages > METRC_MAX_PAGES) {
    throw new Error('METRC reports ' + totalPages + ' pages for ' + path + ', more than the ' +
                    METRC_MAX_PAGES + ' this reads — refusing a partial list.');
  }
  if (expected != null && all.length !== expected) {
    throw new Error('METRC said ' + expected + ' records for ' + path + ' and ' + all.length +
                    ' arrived — incomplete read, nothing used.');
  }
  return all;
}

/* 'YYYY-MM-DD' out of whatever Metrc sent, or ''. v2 sends a bare day; a time suffix
   ("2029-05-19T00:00:00") is tolerated by taking the day as WRITTEN, never through a Date — a
   Date would shift it across midnight on a timezone mismatch, and this is an expiry date. */
function metrcDay_(v) {
  var m = String(v == null ? '' : v).trim().match(/^(\d{4}-\d{2}-\d{2})(?:$|[T ])/);
  return m ? normDate_(m[1]) : '';
}

function metrcGet_(path, params) {
  var c = metrcCreds_();
  if (!c.vendor || !c.user) {
    throw new Error('METRC keys are not set. Add METRC_VENDOR_KEY and METRC_USER_KEY to this ' +
                    'script\'s properties. Both are required — Metrc authenticates as ' +
                    'Basic base64(vendorKey:userKey), so a user key alone cannot connect.');
  }
  var qs = Object.keys(params || {}).map(function (k) {
    return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
  }).join('&');
  var url = c.base + path + (qs ? '?' + qs : '');
  var res = UrlFetchApp.fetch(url, {
    method: 'get', muteHttpExceptions: true,
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(c.vendor + ':' + c.user) }
  });
  var code = res.getResponseCode();
  var body = res.getContentText();
  if (code === 401) throw new Error('METRC rejected the credentials (401). Check both keys, and ' +
                                    'that the user key belongs to an account with API access.');
  if (code === 403) throw new Error('METRC returned 403 — the keys are valid but not authorized ' +
                                    'for this license or endpoint.');
  if (code >= 300) throw new Error('METRC HTTP ' + code + ': ' + body.slice(0, 300));
  try { return JSON.parse(body); }
  catch (e) { throw new Error('METRC returned non-JSON: ' + body.slice(0, 200)); }
}

/** Connectivity + shape probe. Reports FIELD NAMES only — permit numbers are government IDs. */
function metrcHealth_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var c = metrcCreds_();
  var isSandbox = /sandbox/i.test(c.base);
  var out = { ok: true, base: c.base, environment: isSandbox ? 'SANDBOX (generic test data)' : 'production',
              has_vendor_key: !!c.vendor, has_user_key: !!c.user, licenses: c.licenses.length };
  if (isSandbox) {
    out.warning = 'Sandbox holds Metrc test data, NOT Green Cross staff. Nothing read here can ' +
                  'answer whether our own retired employees are deactivated.';
  }
  if (!c.vendor || !c.user) {
    out.ok = false;
    out.error = 'Missing keys. Set METRC_VENDOR_KEY and METRC_USER_KEY in this script\'s properties.';
    return out;
  }
  if (!c.licenses.length) {
    out.ok = false;
    out.error = 'Set METRC_LICENSES to a comma-separated list of license numbers.';
    return out;
  }
  try {
    /* ONE page of ONE license — this is a probe, not a read. It reports the envelope as Metrc
       sent it, so a shape change shows up here before it shows up as a wrong answer elsewhere. */
    var res = metrcGet_('/employees/v2/', { licenseNumber: c.licenses[0], pageNumber: 1 });
    out.probe_license = c.licenses[0];
    out.api = 'v2';
    if (!res || Array.isArray(res) || !Array.isArray(res.Data)) {
      out.ok = false;
      out.error = 'METRC answered, but not in the v2 shape (no Data list). Top-level: ' +
                  (Array.isArray(res) ? 'a bare array (the v1 shape)'
                                      : Object.keys(res || {}).sort().join(', ') || 'nothing');
      return out;
    }
    var rows = res.Data;
    out.records = rows.length;
    out.total_records = res.TotalRecords == null ? null : Number(res.TotalRecords);
    out.total_pages = res.TotalPages == null ? null : Number(res.TotalPages);
    // Shape, not content — the API's field names differ from the UI export's headers.
    out.fields = rows.length ? Object.keys(rows[0]).sort() : [];
    if (rows.length && rows[0].License && typeof rows[0].License === 'object') {
      out.license_fields = Object.keys(rows[0].License).sort();
    }
  } catch (e) {
    out.ok = false;
    out.error = String((e && e.message) || e);
  }
  /* What the 5am run last did — counts only, written by nightlyMetrcPermitSync_. A trigger's log
     is visible to nobody, so this is the one place a failing nightly sync can be seen. */
  try {
    var last = PropertiesService.getScriptProperties().getProperty(METRC_LAST_SYNC_PROP);
    out.last_nightly_permit_sync = last ? JSON.parse(last) : null;
  } catch (e2) { out.last_nightly_permit_sync = null; }
  return out;
}

/* One comparable form of a permit number. Metrc's are short letter-and-digit codes; a sheet cell can
   hold the same one in another case or with a stray space. An all-digit one is compared without
   its leading zeros, because that is what Sheets strips if the column ever loses its plain-text
   format — the failure that already defeated the employee-number uniqueness guard once. */
function metrcPermitKey_(v) {
  var s = String(v == null ? '' : v).toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^\d+$/.test(s) ? s.replace(/^0+(?=\d)/, '') : s;
}

/**
 * Everyone listed on any of our licenses, deduped across licenses, keyed by permit number.
 *
 * "IN METRC" MEANS LISTED ON A LICENSE, AND THAT IS THE ONLY SIGNAL v2 GIVES. A v2 employee row is
 * exactly FullName, License {Number, EmployeeLicenseNumber, StartDate, EndDate, LicenseType},
 * IsOwner, IsManager, IsIndustryAdmin. There is no IsActive and no Status. The v1-era code here
 * read both and treated a missing flag as active, so against v2 it would have gone on looking like
 * a check while answering "active" for everybody. It is gone rather than left in: a person in this
 * map is on at least one Green Cross license and so still holds access; a person absent from it is
 * on none. Nothing in the response says more than that, and nothing here pretends to.
 *
 * A license that could not be read is named in `errors`, and a caller must treat the map as
 * INCOMPLETE when that list is not empty — "absent" then means "not seen", not "removed".
 */
function metrcAllEmployees_() {
  var c = metrcCreds_();
  var byPermit = {}, errors = [], seen = 0;
  c.licenses.forEach(function (lic) {
    var rows;
    try { rows = metrcGetAll_('/employees/v2/', { licenseNumber: lic }); }
    catch (e) { errors.push(lic + ': ' + String((e && e.message) || e)); return; }
    rows.forEach(function (r) {
      seen++;
      var L = (r && r.License) || {};
      var permit = String(L.Number || L.EmployeeLicenseNumber || '').trim();
      var name = String((r && r.FullName) || '').trim();
      if (!name) return;
      var key = metrcPermitKey_(permit) || ('name:' + nameToKey_(name));
      var end = metrcDay_(L.EndDate);
      var rec = byPermit[key] || (byPermit[key] = {
        permit: permit, name: name, licenses: [], start: metrcDay_(L.StartDate),
        end: end, end_dates_differ: false
      });
      if (rec.licenses.indexOf(lic) < 0) rec.licenses.push(lic);
      /* One permit, one expiry — the same person is listed once per license. If two licenses ever
         disagree the later date is used (a renewal reaches one list before another) and the fact
         is carried, so the sync can say it happened instead of quietly picking. */
      if (end && rec.end && end !== rec.end) rec.end_dates_differ = true;
      if (end && (!rec.end || end > rec.end)) rec.end = end;
    });
  });
  return { people: byPermit, errors: errors, rows_seen: seen };
}

/**
 * PURE: which retired roster rows are still LISTED on one of our METRC licenses.
 *
 * TWO OUTCOMES, NOT THREE. v2 has no per-person active flag (see metrcAllEmployees_), so a
 * retired person is either still listed on one of our licenses — which is live access — or
 * absent from all of them. Absent IS the removed state. Matched on permit number first, the name
 * only where Crew holds no number. `people` is metrcAllEmployees_().people.
 */
function metrcRetiredListed_(rows, people) {
  var metrcPeople = Object.keys(people || {}).map(function (k) { return people[k]; });
  var out = [];
  (rows || []).forEach(function (r) {
    if (!r.retired) return;
    var hit = null;
    var pk = metrcPermitKey_(r.permit_number);
    if (pk) hit = people[pk] || null;
    for (var i = 0; !hit && i < metrcPeople.length; i++) {
      if (samePerson_(r.name, metrcPeople[i].name)) hit = metrcPeople[i];
    }
    if (hit) out.push({ employee_id: r.employee_id, name: r.name, licenses: hit.licenses.length });
  });
  return out;
}

/*
 * WHAT THE REVIEW QUEUE (AND SO THE MONDAY EMAIL) SAYS ABOUT FORMER STAFF AND METRC.
 *
 * Mike, 2026-10-19: the email listed former staff as still having METRC access when METRC showed
 * none. The flag was reading `permit_status` from the old staff import — whether the person's
 * OLCC worker permit is valid, which is THEIR state permit and stays valid after they leave us.
 * It never said anything about access to OUR licenses. The live check (Michael Reynolds among
 * them) found all 31 retired staff absent from every license.
 *
 * THE SNAPSHOT (2026-10-19, Sky: "the Sheet should be obsolete"). Every complete METRC read — the
 * 5am run, or metrc_permit_sync with confirm=yes — copies EVERYONE listed on our licenses into
 * Crew's own HR workbook (`crew_metrc_people`, replaced wholesale). Everything Crew says about
 * METRC on screen, in the queue and in the Monday email is then derived from that copy and the
 * LIVE roster, at read time, so it cannot drift from either:
 *   • a former employee still listed                  → retired_with_access
 *   • somebody listed who is not on our roster at all → metrc_unknown
 *   • an active person with no permit number, whom exactly one listed person answers to
 *                                                     → metrc_permit (accept writes the number)
 *   • a legal-name spelling METRC disagrees with      → name_spelling (METRC wins on spelling)
 *   • the roster's permit status                      → "Listed" / "Not on our licenses"
 * The old `permit_status` column (from the spreadsheet import) is no longer read by anything.
 *
 * A script property holds only the time and a count — ids are name slugs and the tab holds names,
 * and a property is not a place for either. Only a COMPLETE, non-empty read is recorded. If the
 * copy is older than METRC_SNAPSHOT_FRESH_MS while METRC is connected, the queue raises ONE item
 * saying the checks are paused, rather than going quiet or falling back to stale data.
 */
var METRC_SNAPSHOT_TAB = 'crew_metrc_people';
var METRC_SNAPSHOT_HEADERS = ['key', 'permit', 'name', 'licenses', 'start', 'end'];
var METRC_SNAPSHOT_PROP = 'CREW_METRC_SNAPSHOT_AT';
var METRC_SNAPSHOT_FRESH_MS = 3 * 24 * 3600 * 1000;

/* Which store each of our METRC licenses belongs to. Exports never named a store and the registry
   has no license column, so this is a literal table — a store that moves license should make it
   WRONG AND VISIBLE (?action=metrc_licenses shows who is on each), not silently different. A
   license missing here is labeled by its number. */
/* Read off ?action=metrc_licenses on 2026-10-19: each license had six active staff listed on it
   alone, every one of them from a single store. */
var METRC_LICENSE_STORE = {
  '050-12997': 'commercial', '050-13000': 'river-rd', '050-13003': 'bend',
  '050-13006': 'hillsboro', '050-13009': 'center', '050-16892': 'portland-rd'
};

/* Write the copy. Tab first, then the timestamp, so a failed tab write leaves the old time and the
   copy ages out rather than looking fresh over a half-written tab. A copy identical to the one on
   file is not rewritten (most nights), and only a changed one busts the roster cache. Returns how
   many were copied. */
function recordMetrcSnapshot_(people) {
  var keys = Object.keys(people || {}).sort();
  if (!keys.length) throw new Error('refusing to record an empty METRC read');
  var rows = keys.map(function (k) {
    var p = people[k];
    return [k, p.permit || '', p.name || '', (p.licenses || []).join(' '), p.start || '', p.end || ''];
  });
  var asText = function (rs) { return JSON.stringify(rs.map(function (r) { return r.map(String); })); };
  var held = readTab_(METRC_SNAPSHOT_TAB, METRC_SNAPSHOT_HEADERS)
    .filter(function (r) { return r.key; })
    .map(function (r) { return METRC_SNAPSHOT_HEADERS.map(function (h) { return r[h]; }); });
  if (asText(held) !== asText(rows)) {
    var sh = sheetOf_(METRC_SNAPSHOT_TAB, METRC_SNAPSHOT_HEADERS);
    var last = sh.getLastRow();
    if (last > 1) sh.getRange(2, 1, last - 1, METRC_SNAPSHOT_HEADERS.length).clearContent();
    var rng = sh.getRange(2, 1, rows.length, METRC_SNAPSHOT_HEADERS.length);
    rng.setNumberFormat('@');                  // permit numbers and days are TEXT
    rng.setValues(rows);
    bustRosterCache_();
  }
  PropertiesService.getScriptProperties()
    .setProperty(METRC_SNAPSHOT_PROP, JSON.stringify({ at: new Date().toISOString(), people: keys.length }));
  return keys.length;
}

/* { state: 'fresh', at, people } | { state: 'stale', at } | { state: 'off' }. Never throws.
   'off' means METRC is not connected (no keys), which is not news; 'stale' while connected is. */
function metrcSnapshot_() {
  try {
    var c = metrcCreds_();
    if (!c.vendor || !c.user || !c.licenses.length) return { state: 'off' };
    var raw = PropertiesService.getScriptProperties().getProperty(METRC_SNAPSHOT_PROP);
    var meta = raw ? JSON.parse(raw) : null;
    var t = Date.parse(meta && meta.at);
    if (!isFinite(t) || Date.now() - t > METRC_SNAPSHOT_FRESH_MS) {
      return { state: 'stale', at: isFinite(t) ? meta.at : '' };
    }
    var people = Object.create(null);
    readTab_(METRC_SNAPSHOT_TAB, METRC_SNAPSHOT_HEADERS).forEach(function (r) {
      if (!r.key || !r.name) return;
      people[r.key] = { permit: r.permit, name: r.name,
                        licenses: r.licenses ? r.licenses.split(/\s+/) : [],
                        start: r.start, end: r.end };
    });
    if (!Object.keys(people).length) return { state: 'stale', at: meta.at };
    return { state: 'fresh', at: meta.at, people: people };
  } catch (e) {
    return { state: 'stale', at: '' };
  }
}

/**
 * ?action=metrc_licenses (deploy-secret, read-only) — which store each license looks like, from the
 * METRC copy. Per license: how many are listed, and the home stores of ACTIVE roster people listed
 * on that license ONLY (people on several — the company-wide six — say nothing about which store a
 * license is). Counts only; no name or permit number leaves this. It is the evidence for
 * METRC_LICENSE_STORE, never a substitute for it.
 */
function metrcLicenses_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var snap = metrcSnapshot_();
  if (snap.state !== 'fresh') return { ok: false, error: 'no fresh METRC copy (' + snap.state + ') — run metrc_permit_sync with confirm=yes first' };
  var byPermit = Object.create(null);
  rosterJoin_().rows.forEach(function (r) {
    var pk = metrcPermitKey_(r.permit_number);
    if (pk && !r.retired) byPermit[pk] = r;
  });
  var out = {};
  metrcCreds_().licenses.forEach(function (l) {
    out[l] = { mapped_to: METRC_LICENSE_STORE[l] || null, listed: 0, only_here_by_store: {} };
  });
  Object.keys(snap.people).forEach(function (k) {
    var m = snap.people[k];
    m.licenses.forEach(function (l) { if (out[l]) out[l].listed++; });
    if (m.licenses.length !== 1 || !out[m.licenses[0]]) return;
    var r = byPermit[metrcPermitKey_(m.permit)];
    var s = r ? (r.store || '(no store)') : '(not on the active roster)';
    var o = out[m.licenses[0]].only_here_by_store;
    o[s] = (o[s] || 0) + 1;
  });
  return { ok: true, checked_at: snap.at, licenses: out };
}

/* Store labels for a set of licenses, for a person a human has to go and find. */
function metrcLicenseLabel_(licenses) {
  return (licenses || []).map(function (l) {
    var s = METRC_LICENSE_STORE[l];
    return s ? l + ' (' + s + ')' : l;
  }).join(', ');
}

/**
 * PURE: everything the snapshot says about the roster. `rows` is rosterJoin_().rows, `people` the
 * snapshot's people. Returns
 *   listed       { employee_id: true|false } for every row holding a permit number, or matched
 *                by name — true = on at least one of our licenses
 *   retired      metrcRetiredListed_'s answer
 *   unknown      listed people no roster row (active or retired) answers to, by permit or name
 *   permit       { employee_id: metrcPerson } — an ACTIVE row with no number, exactly one free
 *                listed person answering to the name, and nobody else on the roster answering
 *                to that person
 *   spelling     [{ row, metrc, proposed }] — active rows matched on permit whose legal name
 *                METRC spells differently
 */
function metrcRosterView_(rows, people) {
  rows = rows || []; people = people || {};
  var list = Object.keys(people).map(function (k) { return { key: k, p: people[k] }; });
  var held = Object.create(null);
  rows.forEach(function (r) { var pk = metrcPermitKey_(r.permit_number); if (pk) held[pk] = true; });

  var out = { listed: {}, retired: metrcRetiredListed_(rows, people), unknown: [], permit: {}, spelling: [] };

  rows.forEach(function (r) {
    var pk = metrcPermitKey_(r.permit_number);
    if (pk) out.listed[r.employee_id] = !!people[pk];
  });

  // Permit proposals: active, no number, one free listed person by name, and unshared.
  var tent = [];
  rows.forEach(function (r) {
    if (r.retired || metrcPermitKey_(r.permit_number)) return;
    var c = list.filter(function (x) {
      return !held[x.key] && metrcPermitKey_(x.p.permit) && samePerson_(r.name, x.p.name);
    });
    if (c.length === 1) tent.push({ r: r, x: c[0] });
  });
  tent.forEach(function (t) {
    var rivals = rows.filter(function (o) { return o !== t.r && samePerson_(o.name, t.x.p.name); });
    if (rivals.length) return;
    out.permit[t.r.employee_id] = t.x.p;
    out.listed[t.r.employee_id] = true;
  });

  // Nobody on the roster answers to them — not by permit, not by name.
  list.forEach(function (x) {
    if (held[x.key]) return;
    for (var i = 0; i < rows.length; i++) if (samePerson_(rows[i].name, x.p.name)) return;
    out.unknown.push(x.p);
  });

  // Legal spelling. METRC wins on spelling, never on capitalization. A name METRC carries MORE of
  // — a middle name, or a second surname ("Rene Villanueva Lopez" for the roster's "Rene
  // Villanueva", live on 2026-10-19) — is not a disagreement: every word the roster has is there,
  // in order. Only a word that is missing or spelled differently raises the question, and the
  // proposal is METRC's whole name, never a guess at which words to drop.
  rows.forEach(function (r) {
    if (r.retired) return;
    var pk = metrcPermitKey_(r.permit_number);
    var m = pk && people[pk];
    if (!m) return;
    if (metrcNameCovers_(m.name, r.name)) return;
    var proposed = metrcSpelling_(m.name);
    if (proposed) out.spelling.push({ row: r, metrc: m, proposed: proposed });
  });
  return out;
}

/* Does METRC's name contain every word of the roster's, in order, ignoring case and punctuation? */
function metrcNameCovers_(metrcName, crewName) {
  var words = function (s) { return normSpace_(String(s || '').toLowerCase().replace(/[.,]/g, ' ')).split(' ').filter(Boolean); };
  var m = words(metrcName), c = words(crewName);
  if (!c.length) return false;
  var j = 0;
  for (var i = 0; i < m.length && j < c.length; i++) if (m[i] === c[j]) j++;
  return j === c.length;
}

/* METRC's spelling with the capitalization fixed word by word: a word typed ALL CAPS or all
   lowercase is title-cased; a word with its own mixed case ("McDonald") is left alone. */
function metrcSpelling_(metrcName) {
  return normSpace_(metrcName).split(' ').filter(Boolean).map(function (w) {
    if (w.length < 2 || (w !== w.toUpperCase() && w !== w.toLowerCase())) return w;
    return w.toLowerCase().replace(/(^|[\-'])([a-z])/g, function (_, a, b) { return a + b.toUpperCase(); });
  }).join(' ');
}

/**
 * The question the review queue could not answer without a human: are the people we have marked
 * retired actually deactivated in METRC? Names only — no permit numbers leave this.
 */
function metrcAccessAudit_(p) {
  if (!deploySecretOk_(p)) {
    var auth = requireCrew_(p);
    if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  }
  var creds = metrcCreds_();
  if (/sandbox/i.test(creds.base)) {
    return { ok: false, error: 'Refusing to audit against SANDBOX. It holds Metrc test data, not ' +
             'Green Cross staff, so a clean result here would be meaningless and a dirty one ' +
             'alarming. Point METRC_BASE at production once credentials are issued.' };
  }
  var m = metrcAllEmployees_();
  var joined = rosterJoin_();
  var retiredCount = joined.rows.filter(function (r) { return r.retired; }).length;
  var stillListed = metrcRetiredListed_(joined.rows, m.people).map(function (h) {
    return { name: h.name, licenses: h.licenses };
  });
  var absent = retiredCount - stillListed.length;

  /* A license that failed to read makes "absent" unprovable — the person may be on the one list
     that did not arrive. Say so rather than report a clean result off a partial read. */
  var partial = m.errors.length > 0;
  return {
    ok: true, metrc_rows_seen: m.rows_seen, metrc_people: Object.keys(m.people).length,
    retired_in_crew: retiredCount,
    still_active_in_metrc: stillListed,
    retired_and_absent_from_metrc: absent,
    partial_read: partial,
    errors: m.errors,
    note: (stillListed.length
      ? stillListed.length + ' retired staff are still listed on a METRC license, which is live access — revoke in METRC, this only reports.'
      : 'No retired staff are listed on a METRC license.') +
      (partial ? ' INCOMPLETE: ' + m.errors.length + ' license(s) could not be read, so an absence here is not proof.' : '')
  };
}

// ─── METRC → Crew: worker-permit expiration dates ────────────────────────────────
/*
 * Sky, 2026-10-12: "part of the reason we built the metrc API pipe was to get the real data on
 * license expirations." Until now a permit's expiry reached Crew by somebody typing it, so a
 * renewal showed as an expiring or expired permit until a person noticed. This makes Metrc the
 * source of `permit_expires` for ACTIVE staff.
 *
 * WHAT IT WRITES: `permit_expires` in Crew's own crew_attributes sheet, plus the row's updated_at /
 * updated_by. Nothing else — not the permit number, not the status, not the granted date, not
 * hire_date (Metrc's StartDate is when the permit was issued, not when the person was hired), and
 * NOT THE NAME. Name disagreements stay in the review queue, where Sky's ruling (Metrc wins on
 * spelling) sets what is proposed and a human applies it. It writes nothing to GX Core and nothing,
 * ever, to Metrc.
 *
 * WHY NOT THROUGH hrImport_. That route matches on NAME, rewrites the identity row in GX Core for
 * every person it is handed, and stamps the incoming name into the attribute row — three things
 * this must not do. The write itself is the shared one: the live attribute row is read, one field
 * is changed on a copy of it, and it goes back through writeAttrs_, the single writer hrImport_
 * and saveRosterAttrs_ both use. No column is ever blanked, because every column is carried.
 *
 * MATCHING. Permit number first — it is the state's own key and it does not drift the way a name
 * does. The name (samePerson_, the same matcher hrImport_ uses) is tried ONLY for an active person
 * with no permit number on file, only against Metrc people no permit number already claimed, and
 * only when exactly one candidate answers and nobody else on the roster answers to the same one.
 * Anything else is reported by name and left alone.
 *
 * SAFE TO RUN EVERY NIGHT. It compares before it writes, so a second run changes nothing. A Metrc
 * read that failed on ANY license, or returned nobody, changes nothing either — same rule as the
 * Dutchie scan: an unreadable source must not look like news. An empty or unreadable Metrc date
 * never replaces a date Crew holds.
 */
var METRC_LAST_SYNC_PROP = 'CREW_LAST_METRC_SYNC';

/**
 * PURE: what a sync would do, given the three things it reads. No I/O, so the whole decision is
 * testable without a sheet. `identity` is GX Core's employee rows, `attrs` is readAttrs_()'s map,
 * `people` is metrcAllEmployees_().people.
 */
function metrcPermitPlan_(identity, attrs, people) {
  var metrc = Object.keys(people || {}).map(function (k) { return people[k]; });
  var byPermit = Object.create(null);
  metrc.forEach(function (m) { var k = metrcPermitKey_(m.permit); if (k) byPermit[k] = m; });

  var matched = [], claimed = [], unpermitted = [];
  var out = { changes: [], agree: 0, active_people: 0,
              not_in_metrc: [], no_permit_no_match: [], ambiguous: [], metrc_no_date: [],
              matched_by_name: [], end_dates_differ: [], in_metrc_not_on_active_roster: [] };

  (identity || []).forEach(function (r) {
    var id = String((r && r.employee_id) || '').trim();
    if (!id || !statusIsLive_(r.status)) return;
    out.active_people++;
    var a = (attrs && attrs[id]) || {};
    var who = { employee_id: id, name: String(r.full_name || ''), attrs: a };
    var pk = metrcPermitKey_(a.permit_number);
    if (!pk) { unpermitted.push(who); return; }
    var hit = byPermit[pk];
    if (!hit) { out.not_in_metrc.push(who.name); return; }
    claimed.push(hit);
    matched.push({ who: who, m: hit, by: 'permit', permit_key: pk });
  });

  // The name fallback — only for people with no number, only against unclaimed Metrc people.
  var free = metrc.filter(function (m) { return claimed.indexOf(m) < 0; });
  var tentative = [];
  unpermitted.forEach(function (who) {
    var cands = free.filter(function (m) { return samePerson_(who.name, m.name); });
    if (!cands.length) { out.no_permit_no_match.push(who.name); return; }
    if (cands.length > 1) { out.ambiguous.push(who.name); return; }
    tentative.push({ who: who, m: cands[0], by: 'name', permit_key: '' });
  });
  tentative.forEach(function (t) {
    var rivals = tentative.filter(function (x) { return x.m === t.m; });
    if (rivals.length > 1) { out.ambiguous.push(t.who.name); return; }
    claimed.push(t.m);
    matched.push(t);
    out.matched_by_name.push(t.who.name);
  });

  matched.forEach(function (x) {
    if (x.m.end_dates_differ) out.end_dates_differ.push(x.who.name);
    var to = metrcDay_(x.m.end);
    if (!to) { out.metrc_no_date.push(x.who.name); return; }
    var raw = String(x.who.attrs.permit_expires || '').trim();
    var from = normDate_(raw);
    if (from === to) { out.agree++; return; }
    out.changes.push({ employee_id: x.who.employee_id, name: x.who.name,
                       from: from || raw, to: to, matched_by: x.by, permit_key: x.permit_key,
                       /* `earlier` is worth a second look and is named for that reason: Metrc is
                          still the source, so it is applied, but a date moving BACK is unusual. */
                       direction: !from ? 'filled' : (to > from ? 'later' : 'earlier') });
  });

  out.in_metrc_not_on_active_roster = metrc.filter(function (m) { return claimed.indexOf(m) < 0; })
                                           .map(function (m) { return m.name; });
  return out;
}

/* The run. `write` false is a preview. Returns names — callers decide who may see them; the
   nightly wrapper below keeps counts only. `keep`, when passed, receives `people` — only after a
   COMPLETE, non-empty read — so the nightly run can record retired access without reading every
   license a second time. */
function metrcPermitSyncRun_(write, by, keep) {
  var c = metrcCreds_();
  if (/sandbox/i.test(c.base)) {
    return { ok: false, skipped: 'sandbox', error: 'METRC_BASE points at the sandbox, which holds ' +
             'Metrc test data and not Green Cross staff. Nothing read, nothing changed.' };
  }
  if (!c.vendor || !c.user) {
    return { ok: false, skipped: 'no_keys', error: 'METRC keys are not set (METRC_VENDOR_KEY and ' +
             'METRC_USER_KEY in this script\'s properties). Nothing read, nothing changed.' };
  }
  if (!c.licenses.length) {
    return { ok: false, skipped: 'no_licenses', error: 'METRC_LICENSES is not set. Nothing read, nothing changed.' };
  }

  var m = metrcAllEmployees_();
  if (m.errors.length) {
    return { ok: false, error: m.errors.length + ' of ' + c.licenses.length + ' METRC license(s) ' +
             'could not be read, so nothing was changed. A partial read is not acted on.',
             license_errors: m.errors };
  }
  if (!Object.keys(m.people).length) {
    return { ok: false, error: 'METRC returned nobody on any license — nothing changed.' };
  }
  if (keep) keep.people = m.people;

  var identity;
  try { identity = GXCore.getEmployees() || []; }
  catch (e) { return { ok: false, error: 'could not read GX Core identity: ' + String((e && e.message) || e) }; }
  if (!identity.length) return { ok: false, error: 'GX Core returned no employees — nothing changed.' };

  var plan = metrcPermitPlan_(identity, readAttrs_(), m.people);
  var out = {
    ok: true, mode: write ? 'commit' : 'preview',
    metrc_people: Object.keys(m.people).length, metrc_rows_seen: m.rows_seen,
    active_in_crew: plan.active_people,
    already_agree: plan.agree,
    to_change: plan.changes.length,
    changes: plan.changes.map(function (ch) {
      return { name: ch.name, from: ch.from, to: ch.to, matched_by: ch.matched_by, direction: ch.direction };
    }),
    moved_earlier: plan.changes.filter(function (ch) { return ch.direction === 'earlier'; })
                               .map(function (ch) { return ch.name; }),
    matched_by_name: plan.matched_by_name,
    has_permit_but_not_in_metrc: plan.not_in_metrc,
    no_permit_and_no_metrc_match: plan.no_permit_no_match,
    ambiguous_left_alone: plan.ambiguous,
    metrc_has_no_date: plan.metrc_no_date,
    metrc_dates_differ_between_licenses: plan.end_dates_differ,
    in_metrc_not_on_active_roster: plan.in_metrc_not_on_active_roster,
    written: 0, failed: [], skipped_changed_underneath: []
  };
  if (!write) {
    out.note = 'PREVIEW — nothing written. Repeat with confirm=yes to apply.';
    return out;
  }
  if (!plan.changes.length) {
    out.note = 'Crew already agrees with METRC — nothing written.';
    return out;
  }

  /* RE-READ BEFORE WRITING. writeAttrs_ replaces the whole row, so the copy it is handed must be
     the row as it is NOW, not as it was before six Metrc calls. Anything a person edited in
     between is carried; and if they changed the very fields this decision rested on, the row is
     left alone and named. */
  var fresh = readAttrs_();
  var byId = Object.create(null);
  identity.forEach(function (r) { byId[String(r.employee_id || '').trim()] = r; });
  plan.changes.forEach(function (ch) {
    var was = fresh[ch.employee_id] || null;
    if (ch.matched_by === 'permit' && metrcPermitKey_(was && was.permit_number) !== ch.permit_key) {
      out.skipped_changed_underneath.push(ch.name); return;
    }
    if (ch.matched_by === 'name' && was && metrcPermitKey_(was.permit_number)) {
      out.skipped_changed_underneath.push(ch.name); return;
    }
    if (was && normDate_(was.permit_expires) === ch.to) return;   // somebody got there first
    var rec = {};
    if (was) Object.keys(was).forEach(function (k) { rec[k] = was[k]; });
    else {
      var core = byId[ch.employee_id] || {};
      rec.name_key = nameToKey_(core.full_name);
      rec.full_name = String(core.full_name || '');
    }
    rec.employee_id = ch.employee_id;
    rec.permit_expires = ch.to;
    rec.updated_at = new Date().toISOString();
    rec.updated_by = String(by || 'metrc-sync');
    try { writeAttrs_(rec); out.written++; }
    catch (e) { out.failed.push(ch.name); }
  });
  if (out.written) bustRosterCache_();
  if (out.failed.length) out.ok = false;
  out.note = out.written + ' permit expiration date(s) updated from METRC.' +
             (out.failed.length ? ' ' + out.failed.length + ' could not be written.' : '');
  return out;
}

/**
 * ?action=metrc_permit_sync[&confirm=yes]
 * A preview unless confirm=yes. The deploy secret, or a signed-in Crew user — and a write needs an
 * edit-grade role, same as any other roster change.
 */
function metrcPermitSync_(p) {
  var write = String((p && p.confirm) || '') === 'yes';
  var by = 'metrc-sync';
  if (!deploySecretOk_(p)) {
    var auth = requireCrew_(p);
    if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
    if (write && !canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };
    by = 'metrc-sync (' + String(auth.user || '') + ')';
  }
  /* A confirmed run refreshes the METRC copy too, so the queue can be brought up to date by hand
     instead of waiting for 5am. A preview writes nothing, the copy included. */
  var keep = write ? {} : null;
  var out = metrcPermitSyncRun_(write, by, keep);
  if (keep && keep.people) {
    try { out.snapshot_people = recordMetrcSnapshot_(keep.people); }
    catch (e) { out.snapshot_error = String((e && e.message) || e); }
  }
  return out;
}

/* The 5am run, called from nightlyDutchieScan. IT NEVER THROWS and it returns and records COUNTS
   ONLY: a trigger's log and a script property are not places for staff names. Not being connected
   yet (no keys, no licenses, sandbox) is recorded as skipped, not as a failure. */
function nightlyMetrcPermitSync_() {
  var note;
  try {
    var keep = {};
    var r = metrcPermitSyncRun_(true, 'metrc-sync (nightly)', keep) || {};
    note = { ok: !!r.ok };
    if (keep.people) {
      try { note.snapshot_people = recordMetrcSnapshot_(keep.people); }
      catch (eA) { note.snapshot_error = String((eA && eA.message) || eA); }
    }
    if (r.skipped) note.skipped = r.skipped;
    if (r.error) note.error = r.error;
    if (r.license_errors) note.license_errors = r.license_errors.length;
    ['metrc_people', 'active_in_crew', 'already_agree', 'to_change', 'written'].forEach(function (k) {
      if (r[k] != null) note[k] = r[k];
    });
    ['failed', 'moved_earlier', 'matched_by_name', 'has_permit_but_not_in_metrc',
     'no_permit_and_no_metrc_match', 'ambiguous_left_alone', 'metrc_has_no_date',
     'skipped_changed_underneath'].forEach(function (k) {
      if (r[k] && r[k].length) note[k] = r[k].length;      // how many, never who
    });
  } catch (e) {
    note = { ok: false, error: String((e && e.message) || e) };
  }
  note.at = new Date().toISOString();
  try {
    PropertiesService.getScriptProperties().setProperty(METRC_LAST_SYNC_PROP, scrubSecrets_(JSON.stringify(note)));
  } catch (e2) { /* the record is a convenience; failing to keep it must not fail the night */ }
  try { Logger.log('metrc permit sync: ' + scrubSecrets_(JSON.stringify(note))); } catch (e3) {}
  return note;
}

// ─── Swag sizes: shirt-size COUNTS to GX Core ───────────────────────────────────
/* SPIFF's Staff swag card shows what shirts to order ("6 M, 10 L"). Crew owns `shirt_size`; the counts
   go to GX Core through `GXCore.publishCrewSwagSizes(secret, payload, { by: 'crew' })` and SPIFF reads
   them back from Core. Never app to app.
   • COUNTS ONLY: no name, id or per-person size is in the payload, the record, a log or a reply.
   • ACTIVE staff only (statusIsLive_), grouped by Core's `home_store`. Someone with no store is in the
     chain `total` but in no store. `not_set` = active with no size; `active` = active headcount.
   • No hat field: Sky decided hats are one size (2026-11-05); SPIFF counts one per active person.
   • FEATURE-DETECTED: before the library is re-pinned this records `library_too_old` and sends nothing.
   • Hourly off the 15-minute sweep, and queued by every roster write (bustRosterCache_ sets
     CREW_SWAG_DIRTY, as a literal, like the permit flag). Never inline in a request. */
var SWAG_PUBLISH_PROP = 'CREW_LAST_SWAG_PUBLISH';
var SWAG_DIRTY_PROP = 'CREW_SWAG_DIRTY';
var SWAG_EVERY_MS = 55 * 60 * 1000;

/* PURE — tests run it on fixtures. `day` is the Los Angeles calendar day (TEXT). */
function swagSizesPayload_(identity, attrs, day) {
  function blank() {
    var shirt = {};
    SHIRT_SIZES.forEach(function (s) { shirt[s] = 0; });
    return { shirt: shirt, not_set: 0, active: 0 };
  }
  var total = blank(), by = {};
  (identity || []).forEach(function (r) {
    if (!r || !statusIsLive_(r.status)) return;
    var id = String(r.employee_id || '').trim();
    var size = normShirt_(((attrs && id && attrs[id]) || {}).shirt_size);
    var store = String(r.home_store || '').trim();
    var bins = [total];
    if (store) { if (!by[store]) by[store] = blank(); bins.push(by[store]); }
    bins.forEach(function (b) {
      b.active++;
      if (size && b.shirt.hasOwnProperty(size)) b.shirt[size]++; else b.not_set++;
    });
  });
  return { as_of: String(day), sizes: SHIRT_SIZES.slice(), by_store: by, total: total };
}

/* Publishes now. NEVER THROWS. Records counts only. */
function publishSwagSizesNow_(why, dryRun) {
  var note = { why: why, at: new Date().toISOString(), ok: false };
  var swagCounts = null;
  try {
    var props = PropertiesService.getScriptProperties();
    var secret = props.getProperty('GX_DEPLOY_SECRET');
    if (!secret) {
      note.code = 'no_secret'; note.error = 'GX_DEPLOY_SECRET is not set on the Crew script';
    } else if (!dryRun && (typeof GXCore === 'undefined' || !GXCore || typeof GXCore.publishCrewSwagSizes !== 'function')) {
      note.code = 'library_too_old'; note.error = 'the pinned GXCore has no publishCrewSwagSizes';
    } else {
      var emps = GXCore.getEmployees() || [];
      if (!emps.length) {
        note.code = 'empty_roster'; note.error = 'GX Core returned no employees, so nothing was sent';
      } else {
        var day = Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd');
        swagCounts = swagSizesPayload_(emps, readAttrs_(), day);
        note.active = swagCounts.total.active; note.not_set = swagCounts.total.not_set;
        note.stores = Object.keys(swagCounts.by_store).length;
        if (dryRun) {
          note.code = 'dry_run'; note.ok = true;
        } else {
          var out = GXCore.publishCrewSwagSizes(secret, swagCounts, { by: 'crew' }) || { ok: false, code: 'error', error: 'no answer' };
          note.ok = out.ok === true;
          if (!note.ok) { note.code = String(out.code || 'error'); note.error = String(out.error || ''); }
          else props.deleteProperty(SWAG_DIRTY_PROP);
        }
      }
    }
  } catch (e) {
    note.code = 'threw'; note.error = String((e && e.message) || e);
  }
  if (note.error) note.error = scrubSecrets_(note.error).slice(0, 300);
  if (!dryRun) {
    try { PropertiesService.getScriptProperties().setProperty(SWAG_PUBLISH_PROP, scrubSecrets_(JSON.stringify(note))); } catch (e3) {}
    try { Logger.log('swag publish: ' + scrubSecrets_(JSON.stringify(note))); } catch (e4) {}
  }
  return { ok: note.ok, note: note, counts: dryRun ? swagCounts : undefined };
}

/* Run by the 15-minute sweep: publish when a roster write queued one, or the last run is over ~an hour old. */
function publishSwagSizesIfDue_() {
  var props, dirty = '', last = null;
  try {
    props = PropertiesService.getScriptProperties();
    dirty = props.getProperty(SWAG_DIRTY_PROP) || '';
    last = JSON.parse(props.getProperty(SWAG_PUBLISH_PROP) || 'null');
  } catch (e) {}
  var age = last && last.at ? (Date.now() - new Date(last.at).getTime()) : Infinity;
  if (!dirty && !(age >= SWAG_EVERY_MS)) return null;
  return publishSwagSizesNow_(dirty ? 'after a roster change' : 'hourly');
}

/* Deploy-secret route. A preview (counts and the payload, calling nothing) unless confirm=yes. The
   payload is counts only, so returning it is safe. */
function swagSizesPublish_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var out = { ok: true, last_run: null };
  try { out.last_run = JSON.parse(PropertiesService.getScriptProperties().getProperty(SWAG_PUBLISH_PROP) || 'null'); } catch (e) {}
  var r = publishSwagSizesNow_('manual', String(p.confirm || '') !== 'yes');
  out.ok = r.ok; out.note = r.note;
  if (r.counts) out.would_send = r.counts; else out.ran = true;
  return out;
}

// ─── Permit publish to GX Core ──────────────────────────────────────────────────
/* Changing a face on the Leaderboard kiosk takes that person's own OLCC permit number (Sky,
   2026-10-30). Crew owns `permit_number`; GX Core keeps only a keyed hash of it, in its own tab, and
   the kiosk asks Core. Until this runs, every employee answers `no_permit`.

   ONE LIST PER RUN, through the library (`GXCore.publishPermits`, v352+), which POSTs the rows in the
   body. The rows hold government IDs, so: they are never logged, never put in a URL, never stored in
   a property, and never returned by a route. What is recorded is COUNTS.
   • The number goes as the sheet holds it. Core normalizes (metrcPermitKey_ plus a leading OLCC), so
     Crew must not hash or reshape it first, and metrcPermitKey_ must not change for this: the hub's
     tests/permit_contract_test.js runs the real one.
   • EVERY person on Core's roster is listed. A BLANK permit goes for anyone retired or merged and for
     anyone whose permit is gone, because Core leaves an unlisted person alone and the old number
     would go on opening their face. Core drops an id it does not know and reports it back.
   • A short or failed read lists nobody (publishing an empty list is refused by Core and by us),
     so a bad read can never clear anyone.
   • Republishing the same number changes nothing and does not clear a lockout, so a full publish
     every night is safe. */
var PERMIT_PUBLISH_PROP = 'CREW_LAST_PERMIT_PUBLISH';
var PERMIT_DIRTY_PROP = 'CREW_PERMITS_DIRTY';

/* The list, from Core's roster and Crew's attributes. PURE — tests/permit_publish_test.js runs it
   against fixtures, so it must touch no service. */
function permitPublishRows_(identity, attrs) {
  var rows = [];
  (identity || []).forEach(function (r) {
    var id = String((r && r.employee_id) || '').trim();
    if (!id) return;
    var held = statusIsLive_(r.status) ? String(((attrs && attrs[id]) || {}).permit_number || '') : '';
    rows.push({ employee_id: id, permit_number: held });
  });
  return rows;
}

/* The flag is SET inside bustRosterCache_ (as the literal 'CREW_PERMITS_DIRTY', because that function
   is lifted on its own by tests), so every roster writer (a permit typed or accepted, a retire, a
   merge) queues a publish without a call site to remember. The 15-minute sweep sends it. Publishing
   inline would put a /exec round trip, sometimes 30s, inside someone's save. */

/* Publishes now. NEVER THROWS, and returns the Core answer (ids included, for the deploy-secret
   route) while recording counts only. */
function publishPermitsNow_(why) {
  var note = { why: why, at: new Date().toISOString(), ok: false };
  var out = { ok: false };
  try {
    var props = PropertiesService.getScriptProperties();
    var secret = props.getProperty('GX_DEPLOY_SECRET');
    if (!secret) {
      note.code = 'no_secret';
      note.error = 'GX_DEPLOY_SECRET is not set on the Crew script';
    } else if (typeof GXCore === 'undefined' || !GXCore || typeof GXCore.publishPermits !== 'function') {
      note.code = 'library_too_old';
      note.error = 'the pinned GXCore has no publishPermits (needs v352)';
    } else {
      var rows = permitPublishRows_(GXCore.getEmployees() || [], readAttrs_());
      note.listed = rows.length;
      note.blank = rows.filter(function (r) { return !r.permit_number; }).length;
      if (!rows.length) {
        note.code = 'empty_roster';
        note.error = 'GX Core returned no employees, so nothing was sent';
      } else {
        out = GXCore.publishPermits(secret, rows, { by: 'crew' }) || { ok: false, code: 'error', error: 'no answer' };
        note.ok = out.ok === true;
        if (!note.ok) { note.code = String(out.code || 'error'); note.error = String(out.error || ''); }
        ['received', 'stored', 'unchanged', 'cleared', 'invalid'].forEach(function (k) {
          if (out[k] != null) note[k] = out[k];
        });
        var unk = (out.unknown_employee_ids && out.unknown_employee_ids.length) || 0;
        if (unk) note.unknown = unk;                      // how many, never who
        if (note.ok) props.deleteProperty(PERMIT_DIRTY_PROP);
      }
    }
  } catch (e) {
    note.code = 'threw';
    note.error = String((e && e.message) || e);
  }
  note.attention = !note.ok || !!note.unknown;
  if (note.error) note.error = scrubSecrets_(note.error).slice(0, 300);
  try { permitPublishNotify_(note); } catch (e2) {}
  try { PropertiesService.getScriptProperties().setProperty(PERMIT_PUBLISH_PROP, scrubSecrets_(JSON.stringify(note))); } catch (e3) {}
  try { Logger.log('permit publish: ' + scrubSecrets_(JSON.stringify(note))); } catch (e4) {}
  var result = { ok: note.ok, note: note };
  if (out && out.unknown_employee_ids) result.unknown_employee_ids = out.unknown_employee_ids;
  return result;
}

/* A failed publish or an unknown id is mailed to the approver, once per distinct problem, with counts
   and no names: a kiosk that quietly says "no permit" to everyone is the failure this exists for. */
function permitPublishNotify_(note) {
  if (!note.attention) return;
  var sig = [note.code || '', note.unknown || 0].join('|');
  var last = null;
  try { last = JSON.parse(PropertiesService.getScriptProperties().getProperty(PERMIT_PUBLISH_PROP) || 'null'); } catch (e) {}
  if (last && last.attention && [last.code || '', last.unknown || 0].join('|') === sig) return;
  var to = wfApproverEmails_();
  if (!to.length) return;
  sendMail_({ to: to.join(','), name: 'GX Crew',
    subject: 'Permit publish to GX Core needs a look',
    body: 'Crew could not publish permit numbers to GX Core cleanly (' + (note.why || 'run') + ').\n\n' +
          (note.ok ? '' : 'Result: ' + (note.code || 'error') + (note.error ? ' - ' + note.error : '') + '\n') +
          (note.unknown ? note.unknown + ' employee id(s) are not on GX Core\'s roster and were not stored.\n' : '') +
          '\nUntil it succeeds, anyone whose permit is not yet published cannot unlock their own face on the kiosk.\n' +
          'Details (counts only): ?action=permit_publish with the deploy secret.' });
}

/* Run by the 15-minute sweep: publish only when a roster write has queued one. */
function publishPermitsIfDirty_() {
  var dirty = '';
  try { dirty = PropertiesService.getScriptProperties().getProperty(PERMIT_DIRTY_PROP) || ''; } catch (e) {}
  if (!dirty) return null;
  return publishPermitsNow_('after a roster change');
}

/* Deploy-secret route. A preview unless confirm=yes: the preview reads Core's roster and Crew's
   sheet and reports COUNTS, calling nothing. The answer carries the last run, and Core's own
   `permitStatus` counts when the library has it. Never a permit number. */
function permitPublish_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var out = { ok: true, last_run: null };
  try { out.last_run = JSON.parse(PropertiesService.getScriptProperties().getProperty(PERMIT_PUBLISH_PROP) || 'null'); } catch (e) {}
  if (String(p.confirm || '') === 'yes') {
    var r = publishPermitsNow_('manual');
    out.ok = r.ok; out.ran = true; out.note = r.note;
    if (r.unknown_employee_ids) out.unknown_employee_ids = r.unknown_employee_ids;
    out.last_run = r.note;
  } else {
    try {
      var rows = permitPublishRows_(GXCore.getEmployees() || [], readAttrs_());
      out.would_list = rows.length;
      out.would_send_blank = rows.filter(function (x) { return !x.permit_number; }).length;
    } catch (e2) { out.preview_error = scrubSecrets_(String((e2 && e2.message) || e2)); }
  }
  try {
    var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
    if (secret && typeof GXCore !== 'undefined' && GXCore && typeof GXCore.permitStatus === 'function') {
      out.core = GXCore.permitStatus(secret);
    }
  } catch (e3) { out.core = { ok: false, error: scrubSecrets_(String((e3 && e3.message) || e3)).slice(0, 200) }; }
  return out;
}

// ─── Review queue ───────────────────────────────────────────────────────────────
/*
 * The point of holding three sources is catching where they disagree — and then asking a human,
 * never silently picking. So:
 *
 *   • Conflicts are DETECTED on read from live data. Nothing is cached as a "conflict list",
 *     because one that drifts out of date is worse than not having one.
 *   • DECISIONS are persisted. Resolving an item records what was chosen, keyed on the item's
 *     values — so it stays gone, but if the underlying values CHANGE it surfaces again as a new
 *     question. Silence and "already answered" must not be the same state.
 *   • Defaults follow Sky's ruling: METRC wins on spelling (OLCC-validated, not hand-typed),
 *     Leaderboard wins on role. Those set which side is offered as `proposed`; they never apply
 *     themselves.
 */
function sheetOf_(tab, headers) {
  var ss = crewSheet_().getParent();
  var sh = ss.getSheetByName(tab);
  if (!sh) {
    sh = ss.insertSheet(tab);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}
function readTab_(tab, headers) {
  var sh = sheetOf_(tab, headers);
  var last = sh.getLastRow();
  if (last < 2) return [];
  return sh.getRange(2, 1, last - 1, headers.length).getValues().map(function (r) {
    var o = {};
    headers.forEach(function (h, i) { o[h] = String(r[i] == null ? '' : r[i]).trim(); });
    return o;
  });
}

/** Stable identity for a conflict: same question + same values = same decision. */
function decisionKey_(kind, employeeId, field, proposed) {
  return [kind, employeeId, field, String(proposed || '').toLowerCase()].join('|');
}

var PERMIT_DECISION_KINDS_ = { permit_expiring: true, permit_expired: true };

/* Does a recorded decision still hide this item? `today` is a Los Angeles day (YYYY-MM-DD).
 *
 *  • A SNOOZE hides it only while today is before snooze_until; on that day it is back.
 *  • A PERMIT decision is about ONE expiry date. Its key ends in the constant 'renew', so before
 *    2026-12-07 handling a person's expiring permit silenced every later renewal of theirs too.
 *    A decision now counts only for the expiry it was made about: the recorded `value` when it is
 *    a date, else (older rows, where accept stored 'renew') only when it was made inside this
 *    expiry's warning window — no earlier than 90 days before it. A decision from before the
 *    window cannot have been about this date.
 *  • Anything else: decided is decided, as before. */
function decisionHides_(d, kind, current, today) {
  if (!d) return false;
  /* Every date here goes through normDate_: Sheets turns a typed 2026-12-07 into a date cell,
     which reads back as "Mon Dec 07 2026 …" and would compare wrongly as text. */
  if (d.chose === 'snooze') {
    var wake = normDate_(d.snooze_until);
    return !!wake && today < wake;
  }
  if (PERMIT_DECISION_KINDS_[kind]) {
    var exp = normDate_(current);
    if (!exp) return true;
    var said = normDate_(d.value);
    if (said) return said === exp;
    var day = normDate_(String(d.decided_at || '').slice(0, 10)) || normDate_(d.decided_at);
    if (!day) return true;
    var p = exp.split('-');
    var open = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]) - 90)).toISOString().slice(0, 10);
    return day >= open;
  }
  return true;
}

/* Whitespace-normalized comparison, matching what saveIdentity_ does on the way IN — it collapses
   runs of whitespace before writing, so "Michael  Kettler" and "Michael Kettler" are the same value
   and an item must not stay open over the difference. Deliberately CASE-SENSITIVE: "michael" vs
   "Michael" is a real spelling disagreement and is exactly what this queue exists to surface. */
function normSpace_(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

/* The live value of the field a reported item is talking about, or null for "cannot tell".
   The joined roster row renames Core's columns (full_name -> name, role_title -> role), so this is
   the one place that mapping is stated; adding a new reportable field means adding it here too. */
function liveValueFor_(row, field) {
  if (!row) return null;
  if (field === 'full_name')  return String(row.name || '');
  if (field === 'role_title') return String(row.role || '');
  return null;
}

/* Has the record already caught up with what the report proposed?
   null (unknown field, or a person no longer on the roster) is NOT satisfied — an item we cannot
   judge stays visible for a human, rather than disappearing on a guess. */
function reportedItemSatisfied_(liveValue, proposedValue) {
  if (liveValue == null) return false;
  return normSpace_(liveValue) === normSpace_(proposedValue);
}

/* `joined`, when passed, is a roster already fetched by the caller this same execution — getRoster_
   folds the review queue into the boot response and must not pay for a second rosterJoin_ call
   (cache hit or not, that is a second JSON parse of a payload that can run into six figures of
   characters). Omit it and this fetches its own, exactly as it always did — resolveReview_ and the
   standalone `review` route both still call it with no argument. */
function reviewItems_(joined) {
  joined = joined || rosterJoin_();
  var rows = joined.rows;
  var byId = Object.create(null);
  rows.forEach(function (r) { byId[r.employee_id] = r; });

  var decided = Object.create(null);
  readTab_(DECISION_TAB, DECISION_HEADERS).forEach(function (d) { decided[d.decision_key] = d; });
  var today = Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd');

  var items = [];
  function add(kind, row, field, current, proposed, source, detail, severity) {
    var key = decisionKey_(kind, row.employee_id, field, proposed);
    if (decisionHides_(decided[key], kind, current, today)) return;
    items.push({
      id: key, kind: kind, employee_id: row.employee_id, name: row.name,
      field: field, current_value: String(current == null ? '' : current),
      proposed_value: String(proposed == null ? '' : proposed),
      source: source, detail: detail || '', severity: severity || 'info'
    });
  }

  // ── 1. Duplicates. This is what catches "TJ Peterson" without anyone noticing him first.
  for (var i = 0; i < rows.length; i++) {
    for (var j = i + 1; j < rows.length; j++) {
      var a = rows[i], b = rows[j];
      if (a.retired && b.retired) continue;
      if (!samePerson_(a.name, b.name)) continue;
      // Richer record wins by default — more populated fields means more to lose.
      // A dutchie_employee_id outweighs everything else: SPIFF and Leaderboard attribution
      // resolve through it, so keeping the other row would move payout math. Same for user_id,
      // which links to the account that owns email. Field count only breaks the tie.
      var score = function (r) {
        return (r.dutchie_employee_id ? 100 : 0) + (r.user_id ? 50 : 0) +
               (r.employee_number ? 1 : 0) + (r.hire_date ? 1 : 0) + (r.permit_number ? 1 : 0) +
               (r.wage ? 1 : 0) + (r.birthday ? 1 : 0) + (r.store ? 1 : 0);
      };
      var keep = score(a) >= score(b) ? a : b, drop = keep === a ? b : a;
      add('duplicate', keep, 'identity', drop.name, keep.name, 'GX Core',
          'Two records look like the same person. Keeping "' + keep.name + '" merges "' +
          drop.name + '" into it — nothing is deleted.', 'high');
      items[items.length - 1].merge_from = drop.employee_id;
      items[items.length - 1].merge_from_name = drop.name;
    }
  }

  // ── 2. METRC — everything it says, from the nightly copy (see recordMetrcSnapshot_).
  var snap = metrcSnapshot_();
  var mv = snap.state === 'fresh' ? metrcRosterView_(rows, snap.people) : null;
  if (mv) {
    var checked = ' (METRC, checked ' + String(snap.at).slice(0, 10) + ')';
    mv.retired.forEach(function (h) {
      var n = h.licenses;
      add('retired_with_access', byId[h.employee_id] || h, 'metrc_license',
          'listed on ' + n + ' METRC license' + (n === 1 ? '' : 's'), 'revoke', 'METRC',
          'Retired on the roster, but METRC still lists them on ' + n + ' of our license' +
          (n === 1 ? '' : 's') + checked + '. Remove them in METRC.', 'high');
    });
    mv.unknown.forEach(function (m) {
      var k = metrcPermitKey_(m.permit) || nameToKey_(m.name);
      add('metrc_unknown', { employee_id: 'metrc:' + k, name: m.name }, 'metrc_license',
          'listed on ' + metrcLicenseLabel_(m.licenses), 'remove or add to the roster', 'METRC',
          'Listed on our METRC license ' + metrcLicenseLabel_(m.licenses) + checked + ', but nobody on ' +
          'the roster, current or former, has that permit or that name. If they do not work here, ' +
          'remove them in METRC; if they do, add them to the roster.', 'high');
    });
    mv.spelling.forEach(function (s) {
      add('name_spelling', s.row, 'full_name', s.row.name, s.proposed, 'METRC',
          'METRC spells this legal name "' + s.proposed + '"' + checked + '. METRC is the authority ' +
          'on legal spelling; payroll and METRC match on this name.', 'warn');
    });
  } else if (snap.state === 'stale') {
    add('metrc_unchecked', { employee_id: 'metrc', name: 'METRC' }, 'checked_at', snap.at || 'never',
        'check METRC', 'METRC',
        'METRC has not been read successfully ' + (snap.at ? 'since ' + String(snap.at).slice(0, 10) : 'yet') +
        ', so former staff still on our licenses, people on our licenses who are not on the roster, ' +
        'and permit numbers are NOT being checked. ?action=metrc_health says why.', 'high');
  }

  // ── 2b. Permits — the compliance half.
  rows.forEach(function (r) {
    if (r.retired) return;
    if (!r.permit_number) {
      var found = mv && mv.permit[r.employee_id];
      if (found) {
        add('metrc_permit', r, 'permit_number', '', found.permit, 'METRC',
            'No permit number on file. METRC lists exactly one "' + found.name + '" on our license ' +
            metrcLicenseLabel_(found.licenses) + ', permit ' + found.permit +
            (found.end ? ', expiring ' + found.end : '') + '. Accepting records that number' +
            (found.end ? ' and date' : '') + '.', 'high');
        return;
      }
      add('missing_permit', r, 'permit_number', '', 'needs a permit on file', 'METRC',
          'Active staff with no OLCC worker permit recorded' +
          (mv ? ', and nobody on our METRC licenses answers to this name.' : '.'), 'high');
    } else if (r.permit_days_left != null && r.permit_days_left < 0) {
      add('permit_expired', r, 'permit_expires', r.permit_expires, 'renew', 'METRC',
          'Permit expired ' + (-r.permit_days_left) + ' days ago.', 'high');
    } else if (r.permit_days_left != null && r.permit_days_left <= 90) {
      add('permit_expiring', r, 'permit_expires', r.permit_expires, 'renew', 'METRC',
          'Permit expires in ' + r.permit_days_left + ' days.', 'warn');
    }
  });

  // ── 3. Gaps that need a person, not a default.
  rows.forEach(function (r) {
    if (r.retired) return;
    if (!r.employee_number) {
      add('missing_field', r, 'employee_number', '', 'assign next number', 'GX Crew',
          'No employee number — the canonical stable key. Run the auto-assign to issue the next one.', 'warn');
    }
    if (!r.hire_date) {
      add('missing_field', r, 'hire_date', '', 'needs a hire date', 'GX Crew',
          'No hire date, so tenure and work anniversary cannot be derived. Set it in the identity panel.', 'warn');
    }
  });

  // ── 3b. In Dutchie, not on the roster. Parked by the nightly scan; only a human adds them.
  readTab_(PENDING_TAB, PENDING_HEADERS).forEach(function (h) {
    var key = String(h.name_key || '').trim();
    if (!key) return;
    if (byId[key]) return;          // added since the scan ran — the item has answered itself
    var id = decisionKey_('new_hire', key, 'identity', h.full_name);
    if (decisionHides_(decided[id], 'new_hire', '', today)) return;
    items.push({
      id: id, kind: 'new_hire', employee_id: key, name: h.full_name,
      field: 'identity', current_value: '', proposed_value: h.full_name,
      source: 'Dutchie',
      detail: 'Active in Dutchie' + (h.home_store ? ' at ' + h.home_store : '') +
              ' since ' + String(h.first_seen || '').slice(0, 10) +
              ', with no record in Crew. Adding them creates the identity row every app reads.',
      severity: 'warn'
    });
  });

  // ── 4. Anything an import reported that the engine cannot see for itself (HR sheet, METRC
  //       exports — neither is reachable from Apps Script, so imports post their findings here).
  //
  // READ THE LIVE RECORD, DO NOT ECHO THE REPORT. A reported row is a snapshot of what some other
  // system saw at the moment it was filed, and the roster keeps moving afterwards. Two things
  // follow, and both were bugs here (filed as bug_mt67on71_calt, 2026-08-23):
  //
  //   • An item whose proposal has ALREADY BEEN APPLIED must drop out. resolveReview_ records a
  //     decision, so accepting one clears it — but the identity panel is the other, equally valid
  //     way to fix a name, and it writes no decision. Fix Michael Kettler there and the item
  //     survived forever, still proposing a change that had already been made. Accepting it would
  //     have been a no-op write, which is how a queue teaches people to ignore it.
  //
  //   • current_value must come from the RECORD, not from the report. Echoing rep.current_value
  //     showed "Mike Kettler" as the current name minutes after it became Michael Kettler — a
  //     stale fact rendered as a measured one, next to a proposal to change it.
  //
  // Unknown field -> liveValueFor_ returns null -> the item is KEPT. Failing safe means a stale
  // item somebody can dismiss, never a real disagreement silently swallowed.
  readTab_(REVIEW_TAB, REVIEW_HEADERS).forEach(function (rep) {
    var live = byId[rep.employee_id] || null;
    var row  = live || { employee_id: rep.employee_id, name: rep.name, retired: false };
    var key  = decisionKey_(rep.kind, rep.employee_id, rep.field, rep.proposed_value);
    if (decisionHides_(decided[key], rep.kind, rep.current_value, today)) return;
    for (var q = 0; q < items.length; q++) if (items[q].id === key) return;   // METRC raised it already
    var current = liveValueFor_(live, rep.field);
    if (reportedItemSatisfied_(current, rep.proposed_value)) return;
    items.push({
      id: key, kind: rep.kind, employee_id: rep.employee_id, name: row.name || rep.name,
      field: rep.field,
      current_value: current == null ? rep.current_value : current,
      proposed_value: rep.proposed_value,
      source: rep.source, detail: rep.detail, severity: 'warn', reported: true
    });
  });

  var rank = { high: 0, warn: 1, info: 2 };
  items.sort(function (x, y) {
    return (rank[x.severity] - rank[y.severity]) || x.name.localeCompare(y.name);
  });
  return items;
}

/**
 * File a bug into GX Core's shared bug_reports log. The shared reporter (gx-theme/gx-bugreport.js)
 * owns the button, the modal and the state snapshot; this is only the transport and the auth.
 *
 * SIGNED IN, BUT NOT EDIT-GATED. A viewer who cannot change a wage is still the person most likely
 * to notice the roster is wrong, and a reporter they are refused is a reporter that produces
 * silence — which reads as "no problems" rather than "no reporter".
 *
 * DO NOT SWALLOW A FAILURE HERE. A swallowed failure returns ok:true and the user reads
 * "✓ Reported — thank you!" over a report that does not exist. That exact silent-success is what
 * gx-bugreport.js checks res.ok to avoid. Let the error travel.
 *
 * *Corrected 2026-09-09.* This used to justify the rule with "Inventory wraps its call in a bare
 * catch because it has an email fallback to fall back TO; Crew has none" — and Crew now has one,
 * which is exactly how a reason outlives the thing it was reasoning about. The rule did not change
 * with it, and the two are independent: the fallback tells SKY, and telling Sky is not a substitute
 * for telling the person standing in front of the screen, who is the only one who can re-type what
 * they just lost. Crew therefore does both, which is where it parts company with Leaderboard —
 * Leaderboard answers ok either way and lets the email carry the whole load.
 *
 * READ THE RETURN, NOT JUST THE EXCEPTION. gxIngestBug does not throw when it REFUSES a report; it
 * answers {ok:false, error}. The v310/v312 re-pin notes said to fall back "only when it THROWS",
 * corrected by core-admin on 2026-09-09. Crew has always read the return here, so the correction
 * cost nothing — but the fallback below had to be built watching the same door, not the exception.
 *
 * THREE THINGS CAN GO WRONG AND ONLY TWO ARE VISIBLE. The report is refused (this returns the
 * reason, and mails it); the report files and Core's own email dies (Core swallows that on purpose,
 * so nothing anywhere records it — see bugNotify_); or it files and mails, which is the normal day.
 * The middle one is the reason these helpers exist: before them, a filed-but-unannounced bug was
 * indistinguishable from a filed-and-announced one from every angle in this app.
 *
 * NOTE THE PIN. `context` only reaches the sheet from GXCore v211, where gxIngestBug began
 * self-installing the bug_reports.context header — gxWrite_ maps onto the sheet's REAL header row,
 * so on an older pin the snapshot is dropped silently and the report still returns ok. The mail
 * fields below need **v312**, and reading them is part of why this app pins v315.
 */
function reportBug_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };

  var title = String(p.title || '').trim();
  var desc  = String(p.desc  || '').trim();
  if (!title && !desc) return { ok: false, error: 'Say what went wrong.' };

  var b = {
    reporter: auth.user,
    title:    title,
    desc:     desc,
    priority: String(p.priority || 'normal'),
    tab:      String(p.tab || ''),
    appVer:   String(p.appVer || ''),
    context:  String(p.context || '')
  };

  var res = null, why = '';
  try {
    res = GXCore.gxIngestBug('crew', auth.user, {
      title:    b.title,
      desc:     b.desc,
      priority: b.priority,
      tab:      b.tab,
      appVer:   b.appVer,
      context:  b.context,
      /* FORWARD THE PICTURE TOO, not just the words. This literal listed six fields and the url was
         not one of them, so a screenshot died HERE — one line short of the board, silently, because
         omitting a key throws nothing. Everything either side of this line already worked: the shared
         form uploads the image to Core's bug_shot sink and sets payload.screenshot_url, crew.js
         forwards the whole payload to this engine, and gxIngestBug reads screenshot_url and writes
         the bug_reports column. Measured 2026-09-15 from live data by core-admin: 140 reports across
         all seven apps, not one with an image; 6 of Crew's 7 filed after the feature shipped
         2026-08-26. greencross-leaderboard/dutchie_proxy.gs:1732 is the reference shape — it also
         forwards the raw image because it POSTs one to its own doPost; Crew uploads through Core, so
         the url is the whole of it. Gated by the hub's tests/bug_screenshot_forwarding_test.js. */
      screenshot_url: b.screenshot_url || ''
    }) || {};
    /* A REFUSAL IS NOT A THROW. gxIngestBug returns {ok:false, error} without throwing when it will
       not take a report — an empty one, a missing app key (gx_core.gs: `app required`, `title or
       detail required`). The v310 and v312 re-pin notes told every spoke to fall back "only when
       gxIngestBug THROWS", which misses exactly that case; core-admin corrected the wording on
       2026-09-09. Crew never had the bug — the check below has always read the RETURN, not just the
       exception — but the fallback has to watch the same door. */
    if (res.ok === false) why = 'GX Core refused the report: ' + (res.error || 'no reason given');
  } catch (e) {
    why = 'Could not reach the central bug log: ' + String((e && e.message) || e);
  }

  /* NOTHING ON THE BOARD. Crew still tells the reporter — that is the whole point of the doc block
     above and it does not change — but being told is not the same as being recorded. The
     description they just typed exists nowhere else the moment this returns, and somebody told
     "that failed" mid-shift mostly shrugs and carries on. So the email carries the report itself,
     and its wording says the reporter WAS told: Leaderboard's equivalent says the opposite ("the
     reporter believes it went through") because Leaderboard answers ok either way, and copying that
     sentence into Crew would send Sky chasing a person who already knows. */
  if (why) {
    if (bugMailOnce_(b, 'unfiled')) {
      bugNotify_({
        subject: 'UNFILED GX Crew bug [' + b.priority + ']: ' + (b.title || '(no title)'),
        lead: [
          'THIS REPORT IS NOT ON THE BUG BOARD. ' + why + ',',
          'so nothing was recorded and this email is the only copy of it.',
          '',
          'The reporter WAS shown the failure, so they may re-file it themselves — but the text',
          'below is all that survives if they do not. Re-file it from the Command Center cockpit.'
        ],
        b: b
      });
    }
    return { ok: false, error: why };
  }

  /* THE ROW IS DOWN AND NOBODY WAS TOLD. Core swallows its own mail failure on purpose — a filed
     report has succeeded, and mail must never be what stops it — so nothing else anywhere will
     mention this. Unlike the case above the report is safe and the reporter saw a receipt, so this
     notice has to correct the opposite instinct: do not re-file it, go and look at it.
     `mail_skipped` is the half that reads as fine and is not — no watch address and no email on
     file for the reporter means nothing failed and nobody was mailed.
     IT IS UNREACHABLE TODAY, AND THE BRANCH STAYS ANYWAY. Checked live 2026-09-09: Core's watch
     address defaults to sky@ (GX_BUG_WATCH_DEFAULT) and `cfg.bugWatchEmail` is unset — and UNSET IS
     NOT OFF, only the literal string 'off' empties it. Core sends to `rcptTo || watchTo`, so there
     is always a recipient and `mail_skipped` cannot fire. Setting that one key to 'off' makes it
     live overnight, from a config change nobody would connect to bug mail; `mail_check` reports the
     key's state for exactly that reason. A branch deleted as dead is the one nobody re-adds.
     (Framing from the SPIFF session, via Leaderboard, 2026-09-09.)
     A DEDUPED REPEAT CANNOT REACH HERE, and that is a property of Core rather than of this code:
     gxIngestBug returns at `priorBug` ABOVE its send, so a re-executed request carries no mail
     field at all and `mailWhy` is undefined. Without that early return the /exec redirect chain —
     measured re-running one request up to three times — would read as three separate mail failures,
     which is the three-emails bug rebuilt through its own fix. Pinned by the test rather than
     re-checked here: a second guard against Core's behavior is a second copy to keep in step. */
  var mailWhy = res.mail_error || res.mail_skipped;
  if (mailWhy && bugMailOnce_(b, 'unannounced')) {
    bugNotify_({
      subject: 'UNANNOUNCED GX Crew bug [' + b.priority + ']: ' + (b.title || '(no title)'),
      lead: [
        'THIS REPORT IS ON THE BUG BOARD — do NOT re-file it — but GX Core could not email anyone',
        'about it, so this notice is standing in. The reporter got no receipt either.',
        '',
        'Bug id   : ' + String(res.id || '(none returned)'),
        'Mail    ' + (res.mail_error ? ' failed  : ' : ' skipped : ') + mailWhy
      ],
      b: b
    });
  }

  return { ok: true, id: res.id };
}

/* The body both notices share. Same fields, same order, in one place — the two differ only in the
 * paragraph at the top saying which failure this was and what to do about it.
 *
 * SKY BY NAME, not through a GX Core lookup. This fires when GX Core is the thing that failed, so a
 * notice that has to ask Core who to write to is a notice that goes nowhere on precisely the run it
 * exists for. Derived from ACCOUNT_DOMAIN rather than typed, so it moves with the rest of the file
 * if the domain ever does.
 *
 * NO NEW SCOPE, and that matters more than it looks: the Monday digest already uses MailApp. Apps
 * Script does not re-prompt for a scope added to an already-authorized project, so a first MailApp
 * call here would have needed the revoke-and-reauthorize dance — with the engine down between the
 * two steps — that this file already has a section about.
 *
 * WHETHER THIS CAN SUCCEED WHERE CORE'S SEND FAILED is not guaranteed, and the honest answer shapes
 * what it is for. gxIngestBug's own MailApp send already drew on the same allowance this one does,
 * so an exhausted quota refuses this too. What it does cover is everything else: a missing or bad
 * recipient (all of `mail_skipped`), a transient failure, a Core-side config problem, and every
 * case where Core was never reached at all.
 *
 * *Corrected 2026-09-09, hours after shipping.* This said the library call "spent CREW's quota",
 * which reads as a per-project allowance and is wrong in a way that matters. MailApp meters per
 * GOOGLE ACCOUNT, and every engine in the suite is `executeAs: USER_DEPLOYING` under the same one
 * — so there is ONE daily allowance shared across all seven apps, and Crew, with more MailApp call
 * sites than any other spoke, is plausibly its largest single draw. Verified rather than inherited:
 * `?action=mail_check` on Crew's deployment read 1313 remaining at the same moment Leaderboard's
 * own diagnostic read 1313 from a DIFFERENT project, and Crew's effective user is
 * sky@greencrosscanna.com. Two projects, one counter.
 * The consequence for reading a failure here: an exhausted quota is not evidence Crew sent
 * anything. The Monday digest, a payout-approval mail, or another app entirely can be what spent
 * it, and the notice that then goes missing is this one.
 *
 * Wrapped and non-fatal, for the reason every send in this file is: mail is the enhancement, the
 * report is the thing.
 */
/* SCRUBBED, because this is the one email that carries an EXCEPTION MESSAGE out of the app. `why`
 * is built from a caught error (`Could not reach the central bug log: …`), and an unreachable GX
 * Core is precisely the case where Apps Script hands back the whole URL it failed on. Price Cards
 * found the same shape on 2026-09-16: a leaking exit that never touches a router catch and also
 * goes into an email, which outlives the screen it would otherwise have flashed on. The reply half
 * is covered by json_; this is the half that leaves the building. */
function bugNotify_(o) {
  try {
    sendMail_({
      to:      'sky@' + ACCOUNT_DOMAIN,
      name:    'GX Crew',
      subject: scrubSecrets_(o.subject),
      body: scrubSecrets_(o.lead.concat([
        '',
        'Reporter : ' + (o.b.reporter || ''),
        'Priority : ' + (o.b.priority || 'normal'),
        'Screen   : ' + (o.b.tab || ''),
        'Version  : ' + (o.b.appVer || ''),
        'Context  : ' + (o.b.context || ''),
        'Time     : ' + Utilities.formatDate(new Date(), STORE_TZ, 'M/d/yy h:mm a'),
        '',
        o.b.desc || '(no details provided)'
      ]).join('\n'))
    });
  } catch (mailErr) { /* non-fatal */ }
}

/* True the FIRST time a given report asks to be emailed AS `kind`, false for a repeat inside three
 * minutes — the same window gxIngestBug dedupes a bug on, so the email and the board agree about
 * what "the same report" means. A fourth minute is somebody filing again because nothing happened,
 * which should mail.
 *
 * `kind` NAMESPACES THE MARK, because the two notices carry contradictory instructions ("re-file
 * this" vs "do NOT re-file this"). One report can legitimately raise both — a submit that never
 * reaches Core, then a retry that files and cannot mail — and a shared key would silently drop
 * whichever came second, leaving the earlier, now-wrong instruction standing as the only word on it.
 *
 * FAILS OPEN on purpose: a cache or a lock that is unavailable must never be the reason a bug
 * report goes unread. Better a duplicate email than a silent one. The lock makes check-and-set
 * atomic, because a redirect chain can re-enter fast enough for three executions to read an empty
 * cache at once — three simultaneous misses being the exact shape of the bug this guards.
 */
function bugMailOnce_(b, kind) {
  var lock = null;
  try {
    var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5,
      String(b.reporter || '') + '|' + String(b.title || '') + '|' + String(b.desc || ''),
      Utilities.Charset.UTF_8);
    var key = 'bugmail:' + (kind || 'unfiled') + ':' + Utilities.base64EncodeWebSafe(digest);
    lock = LockService.getScriptLock();
    try { lock.waitLock(5000); } catch (e) { lock = null; }   // busy, so fall through and send
    var cache = CacheService.getScriptCache();
    if (cache.get(key)) return false;
    cache.put(key, '1', 180);   // seconds; 3 min, the same window as gxIngestBug's dedupe
    return true;
  } catch (e) {
    return true;
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (e2) {} }
  }
}

/* Shared by the standalone `review` route and the `parts=review` fold in getRoster_, so the two
   can never answer in different shapes. `joined` lets a caller that already paid for rosterJoin_
   this execution hand it over instead of triggering a second cache read. */
function reviewPayload_(joined, canEdit) {
  var items = reviewItems_(joined);
  var counts = { high: 0, warn: 0, info: 0 };
  items.forEach(function (i) { counts[i.severity] = (counts[i.severity] || 0) + 1; });
  return { ok: true, can_edit: canEdit, total: items.length, counts: counts, items: items };
}

/* Create a pending hire in GX Core's registry. Returns { ok } or { ok:false, error }.
 *
 * `create: 1` IS REQUIRED. gxUpsertEmployee refuses an unknown employee_id without it (the guard
 * against typo phantoms) and answers {ok:false} WITHOUT THROWING. Until 2026-11-13 this call sent
 * no `create` and ignored the answer, so accepting Logan Turney on 2026-11-11 recorded "added to the
 * roster", silenced the item for good, and added nobody. A refusal is not a throw: read the return,
 * and never let the caller record a decision unless this says ok. */
function addPendingHire_(pend) {
  var res;
  try {
    res = GXCore.gxUpsertEmployee({
      employee_id: pend.name_key, full_name: pend.full_name,
      home_store: pend.home_store || '', role_title: normRole_(pend.role_title) || '',
      dutchie_employee_id: pend.dutchie_employee_id || '', status: 'active',
      create: 1, actor: 'crew:new_hire'
    });
  } catch (e) {
    return { ok: false, error: 'GX Core could not add ' + pend.full_name + ' — nothing recorded: ' +
                               String((e && e.message) || e) };
  }
  if (!res || res.ok !== true) {
    return { ok: false, error: 'GX Core refused to add ' + pend.full_name + ' — nothing recorded: ' +
                               String((res && res.error) || 'no answer') };
  }
  bustRosterCache_();
  return { ok: true, created: !!res.created };
}

function getReview_(p) {
  // Deploy secret is accepted alongside a user session so the queue can be inspected from
  // tooling, same as seed_preview. Resolving still requires a real signed-in editor.
  var auth = deploySecretOk_(p) ? { ok: true, user: 'tooling', role: 'admin' } : requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  return reviewPayload_(rosterJoin_(), canEdit_(auth));
}

/**
 * Resolve one item. `choice` is 'accept' (take the proposed value), 'keep' (the current value is
 * correct) or 'dismiss' (not a problem). All three record a decision — "I looked and it's fine"
 * is an answer, and must silence the item just as firmly as a correction does.
 */
function resolveReview_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };

  var id = String(p.id || '').trim();
  var choice = String(p.choice || '').trim();
  if (!id) return { ok: false, error: 'id required' };
  if (['accept', 'keep', 'dismiss', 'snooze'].indexOf(choice) < 0) {
    return { ok: false, error: 'choice must be accept, keep, dismiss or snooze' };
  }
  /* A snooze hides the item until a Los Angeles day, then it comes back by itself. Checked
     before anything is read or written: a day that is not a real date, today or earlier, or more
     than SNOOZE_MAX_DAYS out is refused. */
  var until = '';
  if (choice === 'snooze') {
    var raw = String(p.until || '').trim();
    until = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? normDate_(raw) : '';
    var chk = until ? new Date(until + 'T12:00:00Z') : null;
    if (!until || !chk || isNaN(chk.getTime()) || chk.toISOString().slice(0, 10) !== until) {
      return { ok: false, error: 'snooze needs a date to wake up on (YYYY-MM-DD)' };
    }
    var todayS = Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd');
    if (until <= todayS) return { ok: false, error: 'pick a day after today to snooze until' };
    var tp = todayS.split('-');
    var maxDay = new Date(Date.UTC(Number(tp[0]), Number(tp[1]) - 1, Number(tp[2]) + SNOOZE_MAX_DAYS)).toISOString().slice(0, 10);
    if (until > maxDay) return { ok: false, error: 'a snooze can be at most ' + SNOOZE_MAX_DAYS + ' days' };
  }
  var items = reviewItems_();
  var item = null;
  for (var i = 0; i < items.length; i++) if (items[i].id === id) { item = items[i]; break; }
  if (!item) return { ok: false, error: 'no open review item with that id (already resolved?)' };

  var applied = '';
  if (choice === 'accept') {
    if (item.kind === 'duplicate') {
      var m = mergeEmployees_({ token: authParamValue_(p), keep: item.employee_id,
                                merge: item.merge_from, confirm: 'yes' });
      if (!m.ok) return m;
      applied = 'merged ' + item.merge_from_name + ' into ' + item.name;
    } else if (item.kind === 'name_spelling' || item.kind === 'role') {
      var field = item.kind === 'role' ? 'role_title' : 'full_name';
      var value = item.proposed_value;
      /* A role proposal comes from outside (an import posts it via review_report), so it can
         name a title we do not carry. Accepting is a WRITE to Core identity and gets the same
         closed set as the roster dropdown — "keep" and "dismiss" are still open, so the item
         can be cleared without widening the vocabulary through the back door. */
      if (field === 'role_title') {
        value = normRole_(value);
        if (!value) {
          return { ok: false, error: 'cannot accept role "' + item.proposed_value + '" — not one of ' +
                                     ROLE_TITLES.join(', ') + '. Keep or dismiss instead.' };
        }
      }
      var identity = GXCore.getEmployees() || [];
      var prior = null;
      for (var z = 0; z < identity.length; z++) {
        if (String(identity[z].employee_id || '').trim() === item.employee_id) { prior = identity[z]; break; }
      }
      if (!prior) return { ok: false, error: 'unknown employee_id: ' + item.employee_id };
      var merged = {};
      Object.keys(prior).forEach(function (k) { merged[k] = prior[k]; });
      merged[field] = value;
      var upd = GXCore.gxUpsertEmployee(merged);
      if (upd && upd.ok === false) {
        return { ok: false, error: 'GX Core refused the change — nothing recorded: ' + String(upd.error || 'no reason given') };
      }
      applied = field + ' → ' + value;
    } else if (item.kind === 'new_hire') {
      /* THE ONE PLACE THE NIGHTLY SCAN'S FINDING BECOMES A WRITE, and it takes a human pressing
         a button to get here. Read the pending row rather than trusting the item: the item was
         built from a scan that may be hours old, and this creates a row every app in the suite
         reads. */
      var pend = null;
      readTab_(PENDING_TAB, PENDING_HEADERS).forEach(function (x) {
        if (String(x.name_key || '').trim() === item.employee_id) pend = x;
      });
      if (!pend) return { ok: false, error: 'no pending hire with that key — already added, or the scan has moved on' };
      var added = addPendingHire_(pend);
      if (!added.ok) return { ok: false, error: added.error };
      applied = 'added ' + pend.full_name + ' to the roster';
      /* Issue their employee number now. The person IS added at this point, so a numbering
         failure must not undo or hide that — it is reported in the decision note, and the
         missing-number item raises itself as before. */
      try {
        var num = assignNumbersRun_(auth, true);
        var mine = (num.plan || []).filter(function (x) { return x.employee_id === pend.name_key; })[0];
        applied += mine ? ', employee #' + mine.number : ' (no employee number issued)';
      } catch (e) {
        applied += ' (employee number not issued: ' + String((e && e.message) || e) + ')';
      }
    } else if (item.kind === 'metrc_permit') {
      /* The permit number METRC lists for this person, into Crew's own attribute row. Read the
         live row and merge onto it (writeAttrs_ replaces the whole row); refuse if somebody filled
         a number in the meantime rather than overwrite it. The expiry goes in only where empty —
         the nightly sync owns it from here. */
      var snapNow = metrcSnapshot_();
      var who = snapNow.state === 'fresh' ? metrcRosterView_(rosterJoin_().rows, snapNow.people).permit[item.employee_id] : null;
      if (!who || who.permit !== item.proposed_value) {
        return { ok: false, error: 'METRC no longer lists exactly one match for this person — nothing written.' };
      }
      var cur = readAttrs_()[item.employee_id] || {};
      if (String(cur.permit_number || '').trim()) {
        return { ok: false, error: 'a permit number is already on file — nothing written.' };
      }
      var recP = {};
      Object.keys(cur).forEach(function (k) { recP[k] = cur[k]; });
      if (!cur.employee_id) {
        var idRow = null;
        (GXCore.getEmployees() || []).forEach(function (e) {
          if (String(e.employee_id || '').trim() === item.employee_id) idRow = e;
        });
        if (!idRow) return { ok: false, error: 'unknown employee_id: ' + item.employee_id };
        recP.name_key = nameToKey_(idRow.full_name);
        recP.full_name = String(idRow.full_name || '');
      }
      recP.employee_id = item.employee_id;
      recP.permit_number = who.permit;
      if (!normDate_(cur.permit_expires) && who.end) recP.permit_expires = who.end;
      recP.updated_at = new Date().toISOString();
      recP.updated_by = 'metrc (' + String(auth.user || '') + ')';
      writeAttrs_(recP);
      applied = 'permit ' + who.permit + ' recorded from METRC';
    } else {
      // Compliance items (renew a permit, revoke access, fill a gap) are actioned OUTSIDE this
      // app. Accepting records that it was handled; it does not pretend to have done it.
      applied = 'acknowledged as handled';
    }
  }

  if (choice === 'snooze') applied = 'snoozed until ' + until;

  var dsh = sheetOf_(DECISION_TAB, DECISION_HEADERS);
  /* The tab predates snooze_until; label the appended column the first time it is used. */
  var hcol = DECISION_HEADERS.length;
  if (until && String(dsh.getRange(1, hcol).getValue() || '') !== 'snooze_until') {
    dsh.getRange(1, hcol).setValue('snooze_until').setFontWeight('bold');
  }
  dsh.appendRow([
    id, item.kind, item.employee_id, item.field, choice,
    /* A permit decision records the EXPIRY it was about, whatever the choice, so it stops
       counting once the permit is renewed (decisionHides_). */
    (choice === 'accept' && !PERMIT_DECISION_KINDS_[item.kind]) ? item.proposed_value : item.current_value,
    auth.user, new Date().toISOString(), applied, until
  ]);
  bustRosterCache_();
  var out = { ok: true, id: id, choice: choice, applied: applied };
  if (until) out.until = until;
  return out;
}

/** Imports post what the engine cannot see (HR sheet / METRC disagreements) into the queue. */
function reportConflicts_(p, body) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var list = (body && body.conflicts) || [];
  if (!list.length) return { ok: false, error: 'no conflicts in payload' };
  var sh = sheetOf_(REVIEW_TAB, REVIEW_HEADERS);
  // Replace wholesale: these are re-derived by whoever runs the reconciliation, and stale rows
  // would linger forever. Decisions live in the other tab and are unaffected.
  if (sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1);
  var now = new Date().toISOString();
  var rows = list.map(function (c) {
    return REVIEW_HEADERS.map(function (h) {
      if (h === 'reported_at') return now;
      if (h === 'review_id') return decisionKey_(c.kind, c.employee_id, c.field, c.proposed_value);
      return String(c[h] == null ? '' : c[h]);
    });
  });
  if (rows.length) sh.getRange(2, 1, rows.length, REVIEW_HEADERS.length).setValues(rows);
  bustRosterCache_();
  return { ok: true, reported: rows.length };
}

// ─── Leaderboard hand-off: nicknames + avatars → Core display fields ────────────
/*
 * Per core-admin (v127) nickname and avatar are CORE display fields, not Crew attributes:
 * Leaderboard reads them from the registry, Crew is the sole writer. This migrates the two
 * ScriptProperty blobs Leaderboard has carried since before the split.
 *
 * THE SEED. A DiceBear avatar is generated from a seed. Leaderboard seeded from the nameKey,
 * which is derived from the person's NAME — so a legal-name change, a nickname change or one of
 * our merges silently regenerates a different face. We therefore stamp `seed` INTO avatar_config,
 * pinned to employee_number (the stable key), so the face survives every rename from here on.
 *
 * Leaderboard's own keying is already inconsistent — it carries avatars under both `zach_r`
 * (a nickname) and `zachary_rodriguez` for the same person. Fuzzy matching resolves those, and
 * anything it cannot resolve is REPORTED rather than guessed.
 */
function migrateLeaderboard_(p, body) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var nicknames = (body && body.nicknames) || {};
  var avatars   = (body && body.avatarConfigs) || {};
  if (!Object.keys(nicknames).length && !Object.keys(avatars).length) {
    return { ok: false, error: 'payload carried neither nicknames nor avatarConfigs' };
  }
  var dry = String(p.confirm || '') !== 'yes';

  var existing = GXCore.getEmployees() || [];
  var attrs = readAttrs_();
  var byId = Object.create(null);
  existing.forEach(function (r) { byId[String(r.employee_id || '').trim()] = r; });

  function resolve(k) {
    if (byId[k]) return byId[k];
    // exact nameKey miss — try the same person-matcher the importer uses
    var want = String(k).replace(/_/g, ' ');
    for (var i = 0; i < existing.length; i++) {
      if (samePerson_(want, existing[i].full_name)) return existing[i];
    }
    return null;
  }

  var writes = Object.create(null), resolved = [], unmatched = [], collisions = [];

  Object.keys(nicknames).forEach(function (k) {
    var e = resolve(k);
    if (!e) { unmatched.push('nickname ' + k + ' → ' + nicknames[k]); return; }
    var id = String(e.employee_id).trim();
    writes[id] = writes[id] || { employee_id: id };
    writes[id].preferred_name = String(nicknames[k]).trim();
    if (k !== id) resolved.push('nickname ' + k + ' → ' + e.full_name);
  });

  Object.keys(avatars).forEach(function (k) {
    var e = resolve(k);
    if (!e) { unmatched.push('avatar ' + k); return; }
    var id = String(e.employee_id).trim();
    var cfg = avatars[k] || {};
    writes[id] = writes[id] || { employee_id: id };
    if (writes[id].avatar_config) { collisions.push(e.full_name + ' (keys ' + k + ' and another)'); }
    // Pin the seed to employee_number so no future rename can scramble the face. Fall back to
    // employee_id only when a number is genuinely absent.
    cfg.seed = avatarSeedFrom_(attrs[id], e, id);
    writes[id].avatar_config = JSON.stringify(cfg);
    if (k !== id) resolved.push('avatar ' + k + ' → ' + e.full_name);
  });

  // Merge onto the live row — gxWrite_ replaces whole rows, so a partial write would blank
  // everything else we have spent this whole session populating.
  var rows = Object.keys(writes).map(function (id) {
    var merged = {};
    Object.keys(byId[id] || {}).forEach(function (kk) { merged[kk] = byId[id][kk]; });
    merged.employee_id = id;
    if (writes[id].preferred_name) merged.preferred_name = writes[id].preferred_name;
    if (writes[id].avatar_config)  merged.avatar_config  = writes[id].avatar_config;
    return merged;
  });

  var out = { ok: true, mode: dry ? 'preview' : 'commit',
              nicknames_in: Object.keys(nicknames).length, avatars_in: Object.keys(avatars).length,
              people_to_write: rows.length, matched_by_fuzzy: resolved,
              unmatched: unmatched, avatar_key_collisions: collisions };
  if (dry) { out.note = 'DRY RUN — nothing written. Repeat with confirm=yes.'; return out; }
  GXCore.gxUpsertEmployees(rows);
  bustRosterCache_();
  out.written = rows.length;
  return out;
}

// ─── Merge (TJ Peterson → Thomas Peterson) ──────────────────────────────────────
/*
 * Duplicates are structural here, not accidental: three systems (Dutchie, METRC, the HR
 * workbook) each spell people their own way, and new hires keep arriving. A one-off cleanup
 * fixes today and gets undone by the next import.
 *
 * So a merge does three things, and the third is the one that makes it stick:
 *   1. moves Crew attributes from the loser onto the winner, FILLING GAPS ONLY — a populated
 *      value on the winner is never overwritten by the duplicate;
 *   2. marks the loser 'merged' in Core so it leaves the roster (nothing is deleted — the row
 *      stays auditable, and un-merging is possible);
 *   3. records the loser's name as an ALIAS, so the next import resolves "TJ Peterson" onto
 *      Thomas Peterson's employee_id instead of creating the duplicate all over again.
 */
function aliasSheet_() {
  var ss = crewSheet_().getParent();
  var sh = ss.getSheetByName(ALIAS_TAB);
  if (!sh) {
    sh = ss.insertSheet(ALIAS_TAB);
    sh.getRange(1, 1, 1, ALIAS_HEADERS.length).setValues([ALIAS_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** { aliasKey → employee_id } for every name that has been merged away. */
function readAliases_() {
  var sh = aliasSheet_();
  var last = sh.getLastRow();
  if (last < 2) return Object.create(null);
  var v = sh.getRange(2, 1, last - 1, ALIAS_HEADERS.length).getValues();
  var out = Object.create(null);
  v.forEach(function (r) {
    var k = String(r[0] || '').trim();
    if (k) out[k] = String(r[2] || '').trim();
  });
  return out;
}

function mergeEmployees_(p) {
  // Deploy secret is accepted alongside a user session, so a coordinated cross-app merge can be
  // run from tooling. It still needs confirm=yes — merging identity rows moves payout math.
  var auth = deploySecretOk_(p) ? { ok: true, user: 'tooling', role: 'admin' } : requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };

  var winner = String(p.keep || '').trim();
  var loser  = String(p.merge || '').trim();
  if (!winner || !loser) return { ok: false, error: 'keep and merge employee_ids are both required' };
  if (winner === loser)  return { ok: false, error: 'cannot merge someone into themselves' };

  var identity = GXCore.getEmployees() || [];
  var W = null, L = null;
  identity.forEach(function (r) {
    var id = String(r.employee_id || '').trim();
    if (id === winner) W = r;
    if (id === loser)  L = r;
  });
  if (!W) return { ok: false, error: 'unknown employee_id to keep: ' + winner };
  if (!L) return { ok: false, error: 'unknown employee_id to merge: ' + loser };

  var attrs = readAttrs_();
  var wa = attrs[winner] || {}, la = attrs[loser] || {};
  var merged = { employee_id: winner, name_key: nameToKey_(W.full_name), full_name: String(W.full_name || '') };
  var filled = [];
  attrFields_().forEach(function (k) {
    var mine = String(wa[k] || '').trim(), theirs = String(la[k] || '').trim();
    merged[k] = mine || theirs;
    if (!mine && theirs) filled.push(k);
  });
  merged.updated_at = new Date().toISOString();
  merged.updated_by = auth.user + ' (merge)';

  // Identity: take the loser's hire_date / dutchie id only where the winner has none.
  var wid = {};
  Object.keys(W).forEach(function (k) { wid[k] = W[k]; });
  var idFilled = [];
  ['hire_date', 'dutchie_employee_id', 'home_store', 'role_title', 'user_id',
   'employee_number', 'preferred_name', 'avatar_config'].forEach(function (k) {
    if (!String(wid[k] || '').trim() && String(L[k] || '').trim()) {
      wid[k] = L[k];
      idFilled.push(k + '=' + L[k]);
    }
  });
  wid.employee_id = winner;

  if (String(p.confirm || '') !== 'yes') {
    return { ok: true, mode: 'preview', keep: winner, keep_name: W.full_name,
             merge: loser, merge_name: L.full_name,
             // Both halves matter: attribute gaps AND the identity columns folded across.
             // Reporting only the first made a merge that DOES move data look like a no-op.
             would_fill_attributes: filled, would_fill_identity: idFilled,
             keeps_dutchie_id: String(wid.dutchie_employee_id || '') || '(none)',
             keeps_user_id: String(wid.user_id || '') || '(none)',
             note: 'DRY RUN — nothing written. Repeat with confirm=yes.' };
  }

  var lid = {};
  Object.keys(L).forEach(function (k) { lid[k] = L[k]; });
  lid.employee_id = loser;
  lid.status = 'merged';

  GXCore.gxUpsertEmployees([wid, lid]);
  writeAttrs_(merged);

  var sh = aliasSheet_();
  sh.appendRow([nameToKey_(L.full_name), String(L.full_name || ''), winner,
                new Date().toISOString(), auth.user]);
  bustRosterCache_();
  return { ok: true, mode: 'merged', keep: winner, keep_name: W.full_name,
           merged_away: L.full_name, filled_attributes: filled, filled_identity: idFilled,
           kept_dutchie_id: String(wid.dutchie_employee_id || '') || '(none)',
           kept_user_id: String(wid.user_id || '') || '(none)' };
}


/*
 * Which cells look wrong or unfinished. Computed server-side so the roster, any future export
 * and the UI all agree on what "questionable" means — and so fixing a value in the UI clears
 * the flag on the next read with no second definition to keep in sync.
 *
 * Only ever flags MISSING or MALFORMED data. It never flags a value merely because it is
 * unusual: a genuinely low wage or an odd shirt size is not an error, and crying wolf on those
 * teaches people to ignore the red.
 */
/* ── "New here": arrived, but the record was never finished ──────────────────────
 * ONE definition, computed here, exactly like rowFlags_ and for the same reason: the roster, the
 * Monday digest and anything later must not each carry their own idea of who is new. The client
 * reads `needs_setup` off the row; it does not re-derive it.
 *
 * Both halves are load-bearing. A setup gap ALONE put Sky and Mike at the top of a list headed
 * "New here" — neither takes an hourly wage, so both carried a permanent `wage` gap, and nobody
 * has been here longer. So it also takes signs of a recent arrival: no hire date at all (we
 * cannot tell how long they have been here, which is itself an unfinished record), no employee
 * number yet (they turned up since the last assignment run), or a start date inside 90 days.
 */
var SETUP_FLAGS = ['hire_date', 'wage', 'store', 'role', 'employee_number'];
function needsSetup_(r, today) {
  if (r.retired) return false;
  var gap = false;
  for (var i = 0; i < SETUP_FLAGS.length; i++) {
    if ((r.flags || []).indexOf(SETUP_FLAGS[i]) >= 0) { gap = true; break; }
  }
  if (!gap) return false;
  if (!String(r.employee_number || '').trim()) return true;
  if (!r.hire_date) return true;
  var d = dateFromIso_(r.hire_date);
  return !!d && daysBetween_(d, today) <= 90;
}

function rowFlags_(r) {
  var f = [];
  // Checked BEFORE the retired escape hatch: an incomplete retired record is expected, but a
  // record with no NAME is not incomplete, it is damaged — a GX Core row that a partial write
  // blanked. identityRepair_ explains the mechanism and puts it back.
  if (!String(r.name || '').trim()) f.push('name');
  if (r.retired) return f;                       // retired records are allowed to be incomplete
  if (!r.employee_number)          f.push('employee_number');
  if (!r.hire_date)                f.push('hire_date');
  if (!r.store)                    f.push('store');
  if (r.role_is_default)           f.push('role');
  /* A manager with no GX account is a DEFECT, not a preference (Sky, 2026-08-20: every manager
     having an account is deliberate policy, not something that merely accumulated).

     It matters because it fails SILENTLY. Send-to-Managers and every notification target the
     employees.user_id -> users.email join, so an unlinked manager is not refused — they are
     simply never contacted, and the send reports success. That is how sam_keck sat unreachable
     with a perfectly good account already sitting in `users`; only the LINK was missing.

     Deliberately the same test GX Core's identity_health uses -- /manager/i on the role title,
     active rows only -- so the roster and the suite-wide detector can never disagree about who
     counts. Two detectors that answer differently are worse than one. Admin is excluded there
     and so here: notifications target managers. Retired rows never reach this line. */
  if (MANAGER_ROLE_RE.test(r.role) && !String(r.user_id || '').trim()) f.push('no_account');
  /* Not "has no wage" — "has no wage AND is supposed to have one". A salaried manager and the
     owner both hold an empty wage correctly; see pay_type above. */
  if (!r.wage && !r.wage_exempt) f.push('wage');
  if (!r.birthday)                 f.push('birthday');
  if (!r.permit_number)            f.push('permit');
  else if (r.permit_days_left != null && r.permit_days_left < 0) f.push('permit_expired');
  // A permit number METRC does not list on any of our licenses (null = not checked: no flag).
  if (r.metrc_listed === false) f.push('permit_status');
  return f;
}

// ─── Roster cache ───────────────────────────────────────────────────────────────
/*
 * GXCore.getEmployees() measured ~9.8s on its own, and the roster also reads Crew's attribute
 * sheet — together comfortably past the 8s JSONP budget in gx-client, so every attempt timed
 * out and the roster never loaded at all. Most of that is fixed overhead (library load +
 * SpreadsheetApp open), not row count, so it does not shrink as we optimize the join.
 *
 * We cache the expensive part — the identity x attributes join — and keep the per-user bits
 * (role, can_edit) outside it, so the cache can never hand one user another user's permissions.
 * Every writer busts it, so an edit is visible immediately rather than at the end of the TTL.
 *
 * RAISED 120s -> 600s (2026-09-17). Every write path that touches identity or Crew's attribute
 * sheet was checked for a bustRosterCache_() call before this moved — a stale roster in a payroll
 * app is worse than a slow one, and 600s makes any writer that was missed 5x more visible than
 * 120s ever did. One gap was found and closed: `seedIdentityCommit()` (the `seed_commit` route)
 * wrote straight to GX Core identity and never busted the cache at all, at any TTL — invisible at
 * 120s because it is a one-time onboarding call, but the same gap under a page open for hours.
 * NOT covered by this cache, and not fixable from here: a write to GX Core's `employees` table
 * from a DIFFERENT app (Command Center, say) still will not bust Crew's copy of it — that has
 * always been true and this change makes the window longer. Crew has no way to hear about a write
 * it did not make; ask core-admin if that needs a smaller ceiling than this one.
 */
var ROSTER_CACHE_KEY = 'crew:roster:v1';
var ROSTER_CACHE_TTL = 600;   // seconds

/* GX Core's raw employees tab, cached for READ SCREENS ONLY.
 *
 * MEASURED 2026-09-30, six live `?action=incentive` loads: `stamp` cost 1.3-2.0s every time, and
 * all of it is one `GXCore.getEmployees()` call for a list `rosterJoin_` has usually just cached
 * ten feet away. The incentive screen reads the whole roster twice per load and pays full price
 * for the second one.
 *
 * WHY A SECOND KEY RATHER THAN REUSING rosterJoin_. That cache holds the JOINED row — identity
 * folded together with Crew's own attrs, retired flags, computed anniversaries. `stampEmployeeIds_`
 * needs the RAW tab, including the `merged` tombstones the join filters out, because a merged id
 * must still resolve for a Leaderboard join. Handing it the joined rows would silently stop
 * stamping exactly the people whose records were merged.
 *
 * WHY WRITES DO NOT GET IT. Every write path calls perfForWrite_ bare; only the screen passes
 * `{snapshot:true}`. A bonus computed against a ten-minute-old roster is the kind of wrong that
 * balances, reconciles and pays somebody the wrong amount. The screen can be a few minutes stale;
 * a payroll write cannot. Same split perfFromSnapshot_ already draws, for the same reason.
 *
 * It rides the ROSTER bust, so every writer that already invalidates the roster invalidates this
 * too and no new call sites have to be remembered — the property
 * tests/roster_cache_bust_coverage_test.js already enforces. */
var CORE_EMP_CACHE_KEY = 'crew:core_employees:v1';

function bustRosterCache_() {
  var c;
  try { c = CacheService.getScriptCache(); } catch (e) { return; }
  try { c.remove(ROSTER_CACHE_KEY); } catch (e) {}
  try { c.remove(CORE_EMP_CACHE_KEY); } catch (e) {}
  /* The incentive screen's five-minute copy of GX Core's performance answer goes too: a roster
     write can change what GX Core computes next, and the next load should ask rather than assume. */
  try { bustPerfScreenCache_(); } catch (e) {}
  /* ...and a permit publish is queued: a permit typed or accepted, a retire and a merge all reach
     GX Core's kiosk check through here, and the 15-minute sweep sends it. */
  try { PropertiesService.getScriptProperties().setProperty('CREW_PERMITS_DIRTY', '1'); } catch (e) {}
  /* ...and so are shirt-size counts for SPIFF's swag card (a size saved, a retire, a merge). */
  try { PropertiesService.getScriptProperties().setProperty('CREW_SWAG_DIRTY', '1'); } catch (e) {}
}

/* Returns null on ANY failure — a miss, a parse error, a cache outage — so the caller falls through
 * to the live read. A cache must never be the reason a roster comes back empty: stampEmployeeIds_
 * treats an empty roster as "nobody matched", which stamps no one and fails silently. */
function coreEmployeesCached_() {
  try {
    var hit = CacheService.getScriptCache().get(CORE_EMP_CACHE_KEY);
    if (!hit) return null;
    var rows = JSON.parse(hit);
    return (rows && rows.length) ? rows : null;
  } catch (e) { return null; }
}

function coreEmployeesCachePut_(rows) {
  if (!rows || !rows.length) return;   // never cache an empty read; see above
  try {
    CacheService.getScriptCache().put(CORE_EMP_CACHE_KEY, JSON.stringify(rows), ROSTER_CACHE_TTL);
  } catch (e) { /* over 100KB, or cache unavailable — costs a re-read, never an answer */ }
}

function rosterJoin_() {
  var cache = CacheService.getScriptCache();
  try {
    var hit = cache.get(ROSTER_CACHE_KEY);
    if (hit) { var o = JSON.parse(hit); o.cached = true; return o; }
  } catch (e) { /* fall through and rebuild */ }

  var identity = [], identityError = '';
  try { identity = GXCore.getEmployees() || []; }
  catch (e) { identityError = String((e && e.message) || e); }

  var attrs = readAttrs_();
  var today = todayInStoreTz_();

  var rows = identity.map(function (r) {
    var id = String(r.employee_id || '').trim();
    var a  = attrs[id] || {};
    /* NOT statusIsLive_, deliberately: this screen RENDERS both states and has to tell them
       apart — retired is a person who left, merged is a tombstone. The helper collapses them
       into one boolean, which is right for every caller that only asks "still here?". */
    var st = String(r.status || 'active').toLowerCase();
    var isRetired = st === 'retired' || st === 'inactive' || st === 'terminated' || st === 'false';
    var isMerged  = st === 'merged';
    var anniv = normDate_(a.work_anniversary) || normDate_(r.hire_date);
    return {
      employee_id: id, name_key: nameToKey_(r.full_name), name: String(r.full_name || ''),
      store: String(r.home_store || ''),
      preferred_name: String(r.preferred_name || ''),
      middle_initial: String(a.middle_initial || '').trim().toUpperCase().slice(0, 1),
      swipeclock_code: String(a.swipeclock_code || '').trim(),
      is_floater: isTruthyFlag_(a.is_floater),
      badge_issued: isTruthyFlag_(a.badge_issued),
      /* Only for someone retired — a stale date left on an un-retired row would read as a leaving
         date for a person who is still here. */
      retired_on: isRetired ? normDate_(a.retired_on) : '',
      avatar_config: String(r.avatar_config || ''),
      /* THE AVATAR SEED. DiceBear generates a face from a seed, and Leaderboard historically
         seeded on nameKey — which derives from the NAME, so a rename or one of our merges
         silently produced a different person's face. Pinned to employee_number, which is
         issued once and never reused. employee_id is only a fallback for someone not yet
         numbered; they get a stable face the moment a number is assigned. */
      avatar_seed: avatarSeedFrom_(a, r, id),
      dutchie_employee_id: String(r.dutchie_employee_id || ''),
      user_id: String(r.user_id || ''),
      role: String(r.role_title || '').trim() || 'Budtender',
      role_is_default: !String(r.role_title || '').trim(),
      retired: isRetired, merged: isMerged,
      hire_date: normDate_(r.hire_date),
      time_with_company: timeWithCompany_(normDate_(r.hire_date), today),
      employee_number: a.employee_number || '', wage: a.wage || '',
      shirt_size: normShirt_(a.shirt_size), birthday: normBirthday_(a.birthday),
      work_anniversary: anniv, anniversary_is_override: !!normDate_(a.work_anniversary),
      celebrations_opt_out: isTruthyFlag_(a.celebrations_opt_out),
      digest_opt_in: isTruthyFlag_(a.digest_opt_in),
      pay_type: normPayType_(a.pay_type) || (isTruthyFlag_(a.not_on_payroll) ? 'none' : 'hourly'),
      /* Derived once here so the UI and rowFlags_ cannot disagree about it. */
      wage_exempt: wageExempt_(a.pay_type, a.not_on_payroll),
      permit_number: a.permit_number || '',
      /* NORMALIZED, like hire_date two lines up — this was the one date on the row that was not,
         and the omission was silent in the worst way. readAttrs_ does String() over the cell, so
         a permit_expires that Sheets stored as a real Date comes back as
         "Sat May 19 2029 00:00:00 GMT-0700 (Pacific Daylight Time)". dateFromIso_ cannot read
         that, so permit_days_left was null -- and EVERY compliance check downstream gates on it
         being a number: rowFlags_ skips permit_expired, and reviewItems_ raises neither
         permit_expired nor permit_expiring. The roster showed a permit with an unreadable date
         and no warning attached, and the queue reported all clear. normDate_ has tolerated a
         real Date since it was written; it just was not being called here. */
      permit_expires: normDate_(a.permit_expires),
      permit_status: '',                  // METRC's answer, filled in below
      permit_days_left: normDate_(a.permit_expires)
        ? daysBetween_(today, dateFromIso_(normDate_(a.permit_expires))) : null,
      permit_active: '',                  // likewise
      updated_at: a.updated_at || '', updated_by: a.updated_by || ''
    };
  }).filter(function (r) { return !r.merged; });

  /* PERMIT STATUS IS METRC'S ANSWER, from the nightly copy: listed on at least one of our licenses,
     or not. The `permit_status` attribute column came from the old spreadsheet import, was never
     refreshed, and is no longer read. Three states: true / false / null (no fresh METRC copy, or
     no permit to look up) — and null renders as nothing rather than as a guess. */
  var permitSnap = metrcSnapshot_();
  var permitView = permitSnap.state === 'fresh' ? metrcRosterView_(rows, permitSnap.people) : null;
  rows.forEach(function (r) {
    var l = permitView && (r.employee_id in permitView.listed) ? permitView.listed[r.employee_id] : null;
    r.metrc_listed = l;
    r.permit_status = l === true ? 'Listed' : l === false ? 'Not on our licenses' : '';
    r.permit_active = l === true ? 'Yes' : l === false ? 'No' : '';
    /* BADGE DATA, sent only when there is something to send so every other row is byte-identical.
       The issue date is the stored one, else METRC's StartDate for their permit; the back of the
       badge carries METRC's spelling of the legal name, so that rides along when METRC lists them.
       A pending request is shown only for someone still here. */
    var pk = metrcPermitKey_(r.permit_number);
    var mp = pk && permitSnap.state === 'fresh' ? permitSnap.people[pk] : null;
    var granted = normDate_(attrs[r.employee_id] && attrs[r.employee_id].permit_granted) ||
                  (mp ? normDate_(mp.start) : '');
    if (granted) r.permit_granted = granted;
    if (mp && mp.name) r.metrc_legal_name = String(mp.name);
    var br = badgeRequestOf_(attrs[r.employee_id]);
    if (br && !r.retired) r.badge_request = br;
    r.flags = rowFlags_(r); r.needs_setup = needsSetup_(r, today);
  });
  rows.sort(function (x, y) { return x.name.localeCompare(y.name); });

  /* employee_id -> full_name for EVERY identity row, including retired and merged — unlike `rows`
     above, which drops merged tombstones. getEomHistory_ needs this to label a reign held by
     somebody since merged away, and building it here means it never has to call
     GXCore.getEmployees() a second time just for names. */
  var names = {};
  identity.forEach(function (r) { names[String(r.employee_id || '').trim()] = String(r.full_name || ''); });

  var out = { rows: rows, identityCount: identity.length, identityError: identityError, cached: false,
              names: names };
  // Only cache a good read. Caching an empty result behind a transient GX Core error would
  // serve "you have no staff" for the whole TTL.
  if (!identityError && rows.length) {
    try { cache.put(ROSTER_CACHE_KEY, JSON.stringify(out), ROSTER_CACHE_TTL); } catch (e) {}
  }
  return out;
}

function getRoster_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };

  var joined = rosterJoin_();
  var includeRetired = String(p.include_retired || '') === '1';
  var retiredCount = 0;
  joined.rows.forEach(function (r) { if (r.retired) retiredCount++; });

  var seePay = canSeePay_(auth), today = new Date();
  var out = {
    ok: true, user: auth.user, role: auth.role, can_edit: canEdit_(auth),
    shirt_sizes: SHIRT_SIZES, role_titles: ROLE_TITLES,
    include_retired: includeRetired, retired_total: retiredCount, cached: joined.cached,
    rows: joined.rows.filter(function (r) { return includeRetired || !r.retired; })
                     .map(function (r) { return seePay ? r : stripPayFromRow_(r, today); }),
    identity_source: {
      count: joined.identityCount, error: joined.identityError,
      note: joined.identityCount ? '' :
        'GX Core `employees` is empty — identity has no writer yet (needs core-admin: gxUpsertEmployee + seed). ' +
        'Crew attributes are stored and will join automatically once identity lands.'
    }
  };

  /* Optional parts, folded into THIS execution and built from the SAME `joined` roster above —
     not a second rosterJoin_() call, cached or not. Boot used to pay for three queued Crew-engine
     executions (roster, then review and eom_history fired behind it); `parts=review,eom_history`
     collapses the two background ones into the roster call itself.
     Additive and feature-detected, never version-gated: an engine deployed before this shipped
     ignores an unknown query param and these keys are simply absent from its response, so an
     older client (or a client talking to an older engine) falls through to the two separate
     `review` / `eom_history` calls it always made. Each part is its OWN try/catch — a broken
     review queue or EoM log must not cost the roster, which is the one thing boot cannot run
     without. */
  /* Said only when it is FALSE: a reply to someone who sees pay is byte-for-byte what it was, and
     crew.js reads `can_see_pay === false`, so an older engine (no field) shows pay as it always did. */
  if (!seePay) out.can_see_pay = false;

  var wantParts = String(p.parts || '').split(',')
    .map(function (s) { return s.trim(); }).filter(Boolean);
  if (wantParts.indexOf('review') >= 0) {
    try { out.review = reviewPayload_(joined, out.can_edit); }
    catch (e) { out.review = { ok: false, error: String((e && e.message) || e) }; }
  }
  if (wantParts.indexOf('eom_history') >= 0) {
    try { out.eom_history = eomHistoryPayload_(joined.names || {}); }
    catch (e) { out.eom_history = { ok: false, error: String((e && e.message) || e) }; }
  }

  return out;
}

function dateFromIso_(iso) {
  var m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
}

/**
 * "10yr 7mo", matching how the HR sheet already phrases it — managers read this column next to
 * a printout, so the format should not need translating.
 */
function timeWithCompany_(hireIso, today) {
  var d = dateFromIso_(hireIso);
  if (!d) return '';
  var months = (today.getFullYear() - d.getFullYear()) * 12 + (today.getMonth() - d.getMonth());
  if (today.getDate() < d.getDate()) months--;
  if (months < 0) return '';
  return Math.floor(months / 12) + 'yr ' + (months % 12) + 'mo';
}


/**
 * Edit the GX Core identity slice from the roster. Crew is the sole writer up to Core, so this
 * is the only path Mike has for fixing a name, nickname, store, role or hire date.
 *
 * READ-MERGE-WRITE, non-negotiable. gxWrite_ rebuilds the entire row from the record and writes
 * '' for anything absent, so a partial update silently destroys columns this app never shows —
 * dutchie_employee_id (SPIFF and Leaderboard attribution resolve through it) and user_id (the
 * link to the users tab that owns email). core-admin lost these once already and caught it only
 * by diffing all 75 rows. We read the live row, lay changes on top, and write the whole thing back.
 */
var IDENTITY_FIELDS = ['full_name', 'preferred_name', 'home_store', 'role_title', 'hire_date',
                       'avatar_config'];

function saveIdentity_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };

  var id = String(p.employee_id || '').trim();
  if (!id) return { ok: false, error: 'employee_id required' };

  var identity = GXCore.getEmployees() || [];
  var prior = null;
  for (var i = 0; i < identity.length; i++) {
    if (String(identity[i].employee_id || '').trim() === id) { prior = identity[i]; break; }
  }
  if (!prior) return { ok: false, error: 'unknown employee_id: ' + id };

  // Validate before touching anything — a half-applied identity edit is worse than a refusal.
  var changes = {}, touched = [];
  if (p.full_name != null) {
    var nm = String(p.full_name).replace(/\s+/g, ' ').trim();
    if (!nm) return { ok: false, error: 'name cannot be empty' };
    if (nm.indexOf(' ') < 0) return { ok: false, error: 'name should be first and last: "' + nm + '"' };
    changes.full_name = nm;
  }
  if (p.preferred_name != null) changes.preferred_name = String(p.preferred_name).trim();
  if (p.home_store != null) {
    var st = String(p.home_store).trim();
    if (st) {
      var known = (GXCore.getStores() || []).some(function (x) { return String(x.store_id).trim() === st; });
      if (!known && st !== 'corporate') return { ok: false, error: 'unknown store: ' + st };
    }
    changes.home_store = st;
  }
  if (p.role_title != null) {
    var rt = String(p.role_title).replace(/\s+/g, ' ').trim();
    /* The roster sends one of ROLE_TITLES or ''. Anything else reached us around the dropdown,
       so refuse rather than store it — this is the field Leaderboard renders and SPIFF groups by,
       and a one-off variant here becomes an unmatchable role everywhere else.
       The exception is a title this row ALREADY holds: rows predating the vocabulary carry one,
       the panel offers it back unchanged, and refusing it would make every other field on that
       person uneditable until somebody re-filed them. Keeping a value is not introducing one. */
    if (rt && !normRole_(rt) && rt !== String(prior.role_title || '').replace(/\s+/g, ' ').trim()) {
      return { ok: false, error: 'invalid role: ' + rt + ' (expected one of ' + ROLE_TITLES.join(', ') + ')' };
    }
    changes.role_title = rt ? (normRole_(rt) || rt) : '';
  }
  /* Parsed here, written further down — an avatar-only edit does not go through the merge at
     all. Validate before touching anything either way: a half-applied identity edit is worse
     than a refusal, and this is the one field that can arrive as malformed JSON. */
  var avatarCfg;                                  // undefined = untouched, null = clear
  if (p.avatar_config != null) {
    var av = String(p.avatar_config).trim();
    avatarCfg = null;
    if (av) {
      // Store the config, never a rendered image — Core keeps DiceBear params only.
      try {
        avatarCfg = JSON.parse(av);
        if (!avatarCfg || typeof avatarCfg !== 'object' || Array.isArray(avatarCfg)) throw new Error('not an object');
      } catch (e) {
        return { ok: false, error: 'avatar_config must be a JSON object of DiceBear params' };
      }
    }
    changes.avatar_config = av;
  }
  if (p.hire_date != null) {
    var hd = String(p.hire_date).trim();
    if (hd && !normDate_(hd)) return { ok: false, error: 'invalid hire date: ' + hd + ' (expected YYYY-MM-DD)' };
    /* A browser date box mid-typing hands over year 0002 / 0020 / 0202 as a complete date, and
       normDate_ accepts any four digits — that is how a hire date became 0022-11-26 (2026-11-03).
       Refuse it here too, so an old open tab without the browser fix cannot store one. */
    if (hd && Number(normDate_(hd).slice(0, 4)) < 1900) {
      return { ok: false, error: 'hire date needs a full four-digit year: ' + hd };
    }
    changes.hire_date = hd ? normDate_(hd) : '';
  }
  if (!Object.keys(changes).length) return { ok: false, error: 'nothing to change' };

  /* AN AVATAR-ONLY EDIT IS NOT AN IDENTITY WRITE — it is THE avatar write, and GX Core owns that
     now. GXCore.setAvatar (v225) pins the seed, retries lock contention, NAMES avatar_config in
     clear= and then verifies the clear actually landed. It is this app's own logic, promoted, so
     that Leaderboard's copy could be deleted rather than left disagreeing with ours. Every write
     the picker makes lands here: it saves one field at a time.

     The MIXED case deliberately does not delegate. An avatar arriving with a name or a store
     change is one atomic row write, and splitting it into two calls to route the avatar
     separately would give a half-applied identity edit a way to exist — the exact failure the
     validation above is arranged to prevent. It stamps the seed locally instead (same
     definition, avatarSeed_), which is why that helper is still here. */
  var avatarOnly = Object.keys(changes).length === 1 && changes.avatar_config != null;
  if (avatarOnly) return saveAvatarOnly_(id, prior, avatarCfg, changes.avatar_config, auth.user);

  if (avatarCfg) {
    /* The picker builds a config from DEFAULT_AVATAR, which carries no seed, so a brand-new
       avatar created in Crew used to be stored without one — and it RENDERED fine, because the
       seed is re-derived at read time. The invariant regressed silently while every face stayed
       correct. Unconditional: it also repairs a config that arrives carrying a stale seed. */
    avatarCfg.seed = avatarSeed_(id, prior);
    changes.avatar_config = JSON.stringify(avatarCfg);
  }

  var merged = {};
  Object.keys(prior).forEach(function (k) { merged[k] = prior[k]; });   // <- every column survives
  Object.keys(changes).forEach(function (k) {
    if (String(prior[k] || '') !== String(changes[k])) touched.push(k);
    merged[k] = changes[k];
  });
  merged.employee_id = id;
  /* Every field the caller deliberately emptied that currently holds a value. Core will not blank
     on an empty value alone, so these must be NAMED — and naming them is what keeps an ordinary
     partial write from ever blanking anything by accident. */
  var wantClear = Object.keys(changes).filter(function (k) {
    return String(changes[k] == null ? '' : changes[k]) === '' && String(prior[k] || '').trim();
  });
  if (wantClear.length) merged.clear = wantClear.join(',');
  var res = GXCore.gxUpsertEmployee(merged);
  /* Kept as a safety net even though clear= now works: it compares Core's OWN answer against the
     request, so if a field ever stops being clearable this reports it instead of quietly claiming
     a change that did not happen. That silent-success is the bug this pair exists to prevent. */
  var uncleared = unclearedFields_(prior, changes, res);
  if (uncleared.length) {
    touched = touched.filter(function (k) { return uncleared.indexOf(k) < 0; });
  }

  // employee_id is derived from the name, so a rename leaves the old key stranded in every
  // other app. Record an alias so imports and lookups keep resolving to this row.
  if (changes.full_name && nameToKey_(prior.full_name) !== nameToKey_(changes.full_name)) {
    sheetOf_(ALIAS_TAB, ALIAS_HEADERS).appendRow([
      nameToKey_(prior.full_name), String(prior.full_name || ''), id,
      new Date().toISOString(), auth.user + ' (rename)'
    ]);
  }

  bustRosterCache_();
  return { ok: true, employee_id: id, changed: touched, not_cleared: uncleared,
           warning: uncleared.length
             ? 'Could not clear ' + uncleared.join(', ') + ' — GX Core treats an empty value as ' +
               '"leave alone", so these keep their previous value. Everything else saved.'
             : '',
           preserved: ['dutchie_employee_id', 'user_id', 'employee_number', 'avatar_config']
             .filter(function (k) { return String(prior[k] || '').trim(); }) };
}

/**
 * The avatar-only branch of saveIdentity_: hand the write to GX Core and translate its answer
 * back into the shape roster_identity's caller already reads.
 *
 * There is no read-merge-write here and that is the point — GXCore.setAvatar sends a PATCH of
 * { employee_id, avatar_config } (plus clear= when removing), and Core's own upsert merges it
 * onto the live row. Crew is not omitting columns; it is not sending a row at all, so there is
 * nothing for gxWrite_ to blank. dutchie_employee_id and user_id are untouched by construction
 * rather than by remembering to carry them, which is the whole reason the primitive exists.
 */
function saveAvatarOnly_(id, prior, cfg, requested, by) {
  var res;
  try {
    res = GXCore.setAvatar(id, cfg || '', String(by || 'crew') + ' (crew roster)');
  } catch (e) {
    /* No setAvatar means the LIVE DEPLOYMENT binds a library below v225 — the manifest at HEAD
       says nothing about what the deployed snapshot runs, so name the fix (re-pin AND redeploy)
       instead of surfacing "setAvatar is not a function" to somebody picking a hat. */
    return { ok: false, employee_id: id,
             error: 'GX Core could not save the avatar: ' + String((e && e.message) || e) +
                    ' — setAvatar needs GXCore v225; check ?action=health for the live pin' };
  }
  if (!res || res.ok === false) {
    return { ok: false, employee_id: id, retryable: !!(res && res.retryable),
             error: (res && res.error) || 'GX Core returned nothing for setAvatar' };
  }
  bustRosterCache_();
  /* setAvatar VERIFIES a clear actually landed and fails loud if it did not, so not_cleared is
     empty by construction on this path. It stays in the response because the caller treats a
     warning as a failed save, and the two branches of roster_identity must not answer in
     different shapes. */
  return { ok: true, employee_id: id,
           changed: avatarCfgSame_(prior.avatar_config, requested) ? [] : ['avatar_config'],
           not_cleared: [], warning: '', seed: res.seed, cleared: !!res.cleared,
           preserved: ['dutchie_employee_id', 'user_id', 'employee_number', 'full_name']
             .filter(function (k) { return String(prior[k] || '').trim(); }) };
}

/*
 * Same avatar, ignoring the seed. `changed` reports what a HUMAN altered, and the seed is
 * stamped by the writer, not chosen by the caller — the picker posts a config with no seed at
 * all, so a raw string compare against the stored value would call every re-save a change.
 */
function avatarCfgSame_(a, b) {
  function norm(v) {
    var raw = String(v == null ? '' : v).trim();
    if (!raw) return '';
    var o = null;
    try { o = JSON.parse(raw); } catch (e) { return raw; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) return raw;
    delete o.seed;
    return Object.keys(o).sort().map(function (k) { return k + '=' + o[k]; }).join('&');
  }
  return norm(a) === norm(b);
}

/**
 * Retire (or un-retire) someone. Status is GX Core identity, not a Crew attribute, so this
 * writes UP to Core — and read-merge-writes for the same reason hrImport_ does: gxWrite_
 * replaces the whole row, and a partial write would blank dutchie_employee_id.
 *
 * Nothing is deleted. Retired staff keep their attributes, their permit history and their
 * employee number; they simply drop out of the default roster view.
 *
 * RETIRING NEEDS THE LAST DAY WORKED (`retired_on`, YYYY-MM-DD, a Los Angeles day). It is Crew's
 * attribute, read-merge-written to crew_attributes after the status goes up to Core. Un-retiring
 * clears it. Validated before anything is written, so a refused date changes nothing.
 */
function setRetired_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };

  var id = String(p.employee_id || '').trim();
  if (!id) return { ok: false, error: 'employee_id required' };
  var retire = String(p.retired || '') !== '0';

  var identity = GXCore.getEmployees() || [];
  var prior = null;
  for (var i = 0; i < identity.length; i++) {
    if (String(identity[i].employee_id || '').trim() === id) { prior = identity[i]; break; }
  }
  if (!prior) return { ok: false, error: 'unknown employee_id: ' + id };

  var retiredOn = '';
  if (retire) {
    retiredOn = String(p.retired_on == null ? '' : p.retired_on).trim();
    var bad = retiredOnProblem_(retiredOn, Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd'),
                                normDate_(prior.hire_date));
    if (bad) return { ok: false, error: bad };
  }

  var merged = {};
  Object.keys(prior).forEach(function (k) { merged[k] = prior[k]; });
  merged.employee_id = id;
  merged.status = retire ? 'retired' : 'active';
  GXCore.gxUpsertEmployee(merged);

  var was = readAttrs_()[id];
  if (retire || (was && was.retired_on)) {
    var rec = {};
    if (was) Object.keys(was).forEach(function (k) { rec[k] = was[k]; });
    else { rec.name_key = nameToKey_(prior.full_name); rec.full_name = String(prior.full_name || ''); }
    rec.employee_id = id;
    rec.retired_on = retiredOn;
    rec.updated_at = new Date().toISOString();
    rec.updated_by = String(auth.user || '');
    writeAttrs_(rec);
  }
  bustRosterCache_();
  return { ok: true, employee_id: id, status: merged.status, retired_on: retiredOn, by: auth.user };
}

/* PURE: why a last-day-worked is refused, or '' when it is fine. `today` and `hire` are YYYY-MM-DD
   text (hire may be ''); comparing them as text is comparing them as days. A real calendar day only —
   normDate_ would let 2026-02-31 through. */
function retiredOnProblem_(v, today, hire) {
  var s = String(v == null ? '' : v).trim();
  if (!s) return 'Last day worked is required to retire someone';
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  var d = m && new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (!d || d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    return 'invalid last day worked: ' + s + ' (expected YYYY-MM-DD)';
  }
  if (s > today) return 'Last day worked cannot be in the future (' + s + ')';
  if (hire && s < hire) return 'Last day worked (' + s + ') is before their hire date (' + hire + ')';
  return '';
}

/**
 * Save one employee's Crew-owned attributes. Identity fields are NOT writable here by design —
 * name/store/role belong to GX Core, and letting Crew edit them would fork the registry.
 */
function saveRosterAttrs_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };
  /* Writing a wage is handling pay. Refused before anything is read, and the reply below is
     stripped too, because it echoes the whole stored record — wage included. */
  var seePay = canSeePay_(auth);
  if (!seePay && (p.wage != null || p.pay_type != null || p.not_on_payroll != null)) {
    return { ok: false, error: NO_PAY_ERROR_, code: 'no_pay' };
  }

  var id = String(p.employee_id || '').trim();
  if (!id) return { ok: false, error: 'employee_id required' };

  // Only accept an employee_id GX Core actually knows — otherwise a typo silently creates an
  // orphan attribute row that never joins to anyone and never shows up again.
  var identity = GXCore.getEmployees() || [];
  var match = null;
  for (var i = 0; i < identity.length; i++) {
    if (String(identity[i].employee_id || '').trim() === id) { match = identity[i]; break; }
  }
  if (!match) return { ok: false, error: 'unknown employee_id: ' + id };

  // Reject bad input loudly rather than storing '' — a silently-dropped birthday looks like a
  // save that worked, and nobody notices until the celebration never fires.
  var wage = String(p.wage == null ? '' : p.wage).trim();
  if (wage && !/^\$?\s*\d{1,3}(\.\d{1,2})?$/.test(wage)) {
    return { ok: false, error: 'invalid wage: ' + wage + ' (expected an hourly rate like 17.50)' };
  }
  // employee_number is issued by assignNumbers_, never typed: it is the key the whole suite
  // joins on, and a hand-entered collision would attach one person's history to another.
  if (p.employee_number != null) {
    return { ok: false, error: 'employee_number is assigned automatically and cannot be edited' };
  }
  var payType = String(p.pay_type == null ? '' : p.pay_type).trim();
  if (payType && !normPayType_(payType)) {
    return { ok: false, error: 'invalid pay_type: ' + payType + ' (expected one of ' + PAY_TYPES.join(', ') + ')' };
  }
  var shirt = String(p.shirt_size == null ? '' : p.shirt_size).trim();
  if (shirt && !normShirt_(shirt)) return { ok: false, error: 'invalid shirt_size: ' + shirt + ' (expected one of ' + SHIRT_SIZES.join(', ') + ')' };
  var bday = String(p.birthday == null ? '' : p.birthday).trim();
  if (bday && !normBirthday_(bday)) return { ok: false, error: 'invalid birthday: ' + bday + ' (expected MM-DD)' };
  var anniv = String(p.work_anniversary == null ? '' : p.work_anniversary).trim();
  if (anniv && !normDate_(anniv)) return { ok: false, error: 'invalid work_anniversary: ' + anniv + ' (expected YYYY-MM-DD)' };
  var pexp = String(p.permit_expires == null ? '' : p.permit_expires).trim();
  if (pexp && !normDate_(pexp)) return { ok: false, error: 'invalid permit expiry: ' + pexp + ' (expected YYYY-MM-DD)' };

  var existing = readAttrs_()[id] || {};
  var rec = {
    employee_id:      id,
    name_key:         nameToKey_(match.full_name),
    full_name:        String(match.full_name || ''),
    // Absent field = leave alone; empty string = explicit clear. Lets the UI PATCH one cell.
    shirt_size:       p.shirt_size       == null ? (existing.shirt_size       || '') : normShirt_(shirt),
    birthday:         p.birthday         == null ? (existing.birthday         || '') : normBirthday_(bday),
    work_anniversary: p.work_anniversary == null ? (existing.work_anniversary || '') : normDate_(anniv),
    employee_number:  existing.employee_number || '',
    wage:             p.wage             == null ? (existing.wage             || '') : wage.replace(/^\$\s*/, ''),
    // METRC stays the source of truth — an import overwrites these whenever it carries a value.
    // But 7 active staff have no permit on file at all, and a human who can read the permit
    // should be able to type it in rather than wait for the next export.
    permit_number:    p.permit_number  == null ? (existing.permit_number  || '') : String(p.permit_number).trim(),
    permit_granted:   existing.permit_granted || '',
    permit_expires:   p.permit_expires == null ? (existing.permit_expires || '') : (normDate_(String(p.permit_expires).trim()) || ''),
    // Carried, never set: status is METRC's answer now (rosterJoin_), not a stored column.
    permit_status:    existing.permit_status || '',
    celebrations_opt_out: p.celebrations_opt_out == null
                        ? (existing.celebrations_opt_out || '')
                        : (isTruthyFlag_(p.celebrations_opt_out) ? 'yes' : ''),
    not_on_payroll:     p.not_on_payroll == null
                        ? (existing.not_on_payroll || '')
                        : (isTruthyFlag_(p.not_on_payroll) ? 'yes' : ''),
    pay_type:           p.pay_type == null ? (existing.pay_type || '') : normPayType_(p.pay_type),
    digest_opt_in:      p.digest_opt_in == null
                        ? (existing.digest_opt_in || '')
                        : (isTruthyFlag_(p.digest_opt_in) ? 'yes' : ''),
    /* One letter, upper case. Normalized on the way in rather than trusted: the payroll export
       reads this straight into a name and "j." or "James" would land in the file as typed. */
    middle_initial:     p.middle_initial == null
                        ? (existing.middle_initial || '')
                        : String(p.middle_initial).replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 1),
    /* WorkforceHub's employee code. THIS LIST IS HAND-WRITTEN and writeAttrs_ replaces the whole
       row, so a column added to ATTR_HEADERS but not to this record is blanked by the next roster
       edit — which is exactly how celebrations_opt_out was lost once already. */
    swipeclock_code:    p.swipeclock_code == null
                        ? (existing.swipeclock_code || '')
                        : String(p.swipeclock_code).trim(),
    is_floater:         p.is_floater == null
                        ? (existing.is_floater || '')
                        : (isTruthyFlag_(p.is_floater) ? 'yes' : ''),
    badge_issued:       p.badge_issued == null
                        ? (existing.badge_issued || '')
                        : (isTruthyFlag_(p.badge_issued) ? 'yes' : ''),
    // Carried, never set here: badgeRequest_ is the only writer of the three request columns.
    badge_requested_on: existing.badge_requested_on || '',
    badge_requested_by: existing.badge_requested_by || '',
    badge_request_kind: existing.badge_request_kind || '',
    // Carried, never set here: roster_retire is its only writer.
    retired_on:         existing.retired_on || '',
    updated_at:       new Date().toISOString(),
    updated_by:       String(auth.user || '')
  };
  writeAttrs_(rec);
  bustRosterCache_();
  if (!seePay) {
    var shown = {};
    for (var sk in rec) if (PAY_ROW_FIELDS_.indexOf(sk) < 0) shown[sk] = rec[sk];
    return { ok: true, employee_id: id, saved: shown };
  }
  return { ok: true, employee_id: id, saved: rec };
}


// ─── Badge requests ─────────────────────────────────────────────────────────────
/*
 * Mike asks for a printed staff ID badge from a person's record; Sky makes it by hand and marks it
 * done, which sets the existing `badge_issued` yes. Three attribute columns hold a PENDING request
 * (badge_requested_on / _by / _kind); blank means nothing pending.
 *
 * ONE ROUTE, `badge_request`, with op = request | cancel | done. Every op is a read-merge-write of
 * this person's attribute row (writeAttrs_ replaces the whole row) and busts the roster cache.
 *
 * WHAT NEVER GOES HERE: a permit number or a date. The notice email names the person, their store,
 * the kind and who asked, and says which badge details are MISSING (as words). The numbers are
 * printed from the roster the moment someone downloads the label files, in the browser.
 *
 * The email is best-effort: a request that reached the sheet has succeeded, and mail must never be
 * what stops it. It goes through sendMail_ (the only MailApp call) to the approver(s).
 */
var BADGE_KINDS_ = ['new', 'replacement'];

/* PURE: a pending request from one attribute row, or null. */
function badgeRequestOf_(a) {
  var on = a ? String(a.badge_requested_on == null ? '' : a.badge_requested_on).trim() : '';
  if (!on) return null;
  return { on: normDate_(on) || on, by: String(a.badge_requested_by || ''),
           kind: String(a.badge_request_kind || 'new') };
}

/* PURE: the words the notice email may say about missing badge data — never a value. */
function badgeMissingWords_(row) {
  var m = [];
  if (!String(row.permit_number || '').trim()) m.push('no permit number');
  if (!String(row.permit_expires || '').trim()) m.push('no permit expiry date');
  if (!String(row.permit_granted || '').trim()) m.push('no permit issue date');
  return m;
}

function badgeRequest_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'Your role is read-only on the Crew roster' };

  var id = String(p.employee_id || '').trim();
  if (!id) return { ok: false, error: 'employee_id required' };
  var op = String(p.op == null ? 'request' : p.op).trim();
  if (['request', 'cancel', 'done'].indexOf(op) < 0) {
    return { ok: false, error: 'invalid op: ' + op + ' (expected request, cancel or done)' };
  }
  var kind = String(p.kind == null ? 'new' : p.kind).trim();
  if (op === 'request' && BADGE_KINDS_.indexOf(kind) < 0) {
    return { ok: false, error: 'invalid kind: ' + kind + ' (expected new or replacement)' };
  }

  var identity = GXCore.getEmployees() || [];
  var match = null;
  for (var i = 0; i < identity.length; i++) {
    if (String(identity[i].employee_id || '').trim() === id) { match = identity[i]; break; }
  }
  if (!match) return { ok: false, error: 'unknown employee_id: ' + id };

  var was = readAttrs_()[id] || {};
  var pending = badgeRequestOf_(was);
  var rec = { employee_id: id, name_key: nameToKey_(match.full_name),
              full_name: String(match.full_name || '') };
  // Carry EVERY stored attribute first; writeAttrs_ replaces the whole row.
  attrFields_().forEach(function (k) { rec[k] = was[k] || ''; });

  if (op === 'request') {
    var st = String(match.status || 'active').toLowerCase();
    if (st !== 'active') return { ok: false, error: 'cannot request a badge for someone who is not active' };
    if (pending) return { ok: true, employee_id: id, already: true, request: pending };
    rec.badge_requested_on = Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd');
    rec.badge_requested_by = String(auth.user || '');
    rec.badge_request_kind = kind;
  } else {
    /* A retried "done" that already landed is a success, not an error: the first copy cleared the
       request and set the badge. Anything else with nothing pending is a real refusal. */
    if (op === 'done' && !pending) {
      if (isTruthyFlag_(was.badge_issued)) return { ok: true, employee_id: id, op: op, already: true, request: null, badge_issued: true };
      return { ok: false, error: 'no pending badge request to mark done' };
    }
    if (op === 'cancel' && !pending) return { ok: true, employee_id: id, request: null };
    rec.badge_requested_on = ''; rec.badge_requested_by = ''; rec.badge_request_kind = '';
    if (op === 'done') rec.badge_issued = 'yes';
  }
  rec.updated_at = new Date().toISOString();
  rec.updated_by = String(auth.user || '');
  writeAttrs_(rec);
  bustRosterCache_();

  var out = { ok: true, employee_id: id, op: op, request: badgeRequestOf_(rec),
              badge_issued: isTruthyFlag_(rec.badge_issued) };
  if (op === 'request') {
    var note = badgeNotify_(match, rec, was, auth);
    if (note.mail_error) out.mail_error = note.mail_error;
    if (note.mail_skipped) out.mail_skipped = note.mail_skipped;
  }
  return out;
}

/* Tell the approver(s). Never throws, never carries a number or a date. */
function badgeNotify_(identity, rec, was, auth) {
  try {
    var to = approverIds_().map(function (u) { return accountEmail_({ user_id: u }); })
                           .filter(function (e) { return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e); });
    if (!to.length) return { mail_skipped: 'no approver is configured' };
    var missing = badgeMissingWords_({
      permit_number: was.permit_number, permit_expires: was.permit_expires,
      permit_granted: was.permit_granted });
    var who = String(identity.full_name || '');
    var kind = rec.badge_request_kind === 'replacement' ? 'replacement' : 'new';
    sendMail_({
      to: to.join(','), name: 'GX Crew',
      subject: 'Badge request: ' + who + ' (' + kind + ')',
      body: [
        String(auth.user || 'Someone') + ' asked for a ' + kind + ' staff badge for ' + who +
          (identity.home_store ? ' (' + identity.home_store + ')' : '') + '.',
        '',
        missing.length ? 'Heads up: ' + missing.join(', ') + ' on their record yet.'
                       : 'Their permit details are on file.',
        '',
        'Open their record in GX Crew to preview the badge and download the label files.'
      ].join('\n')
    });
    return {};
  } catch (e) {
    return { mail_error: 'The request was saved, but the notice email could not be sent.' };
  }
}


// ─── Monday digest: "Everything that needs a person", by email ──────────────────
/*
 * The same recap the roster's overview shows.
 *
 * IT USED TO EXCLUDE EMPLOYEE OF THE MONTH, on the grounds that a nice thing to look at mixed
 * into a list of things to do teaches people to skim. That reasoning stands and the distinction
 * it draws is the one that let EoM back in (Sky, 2026-08-29): the roster's EoM PANEL — who holds
 * it, the reign log — is decoration and is still not here. The first-Monday REMINDER is not; it
 * is an ask with a deadline, and the only line in this email that expires. Same test applied to
 * celebrations: a birthday on Thursday needs a person to say it, so it belongs — but below the
 * queue, not inside it.
 *
 * WHY EMAIL AT ALL, given the app already says this. Because the app only says it to somebody
 * who opens the app. A permit expiring in 36 days is not urgent enough to make anyone open Crew
 * on a Tuesday, and it stays not-urgent right up until it is expired.
 *
 * It reads. It writes nothing, and it is deliberately not the place any of this gets actioned —
 * every line links back to the roster, because that is where the decisions are recorded.
 */
/* WHO GETS IT IS A PER-PERSON SETTING, not a list in this file (Sky, 2026-08-25).
 *
 * `digest_opt_in` on the employee record, ticked from their own record in the app. Two conditions,
 * and the second is not a formality: they must have opted in, AND have a `user_id` — the GX
 * account, which is where the address comes from. Somebody with no account has nowhere to receive
 * it, so the control says so rather than storing a preference that can never be honored.
 *
 * NO FALLBACK LIST. An "if nobody opted in, send to these people" default would mail somebody who
 * had just turned it off, which is the one thing a preference must never do. Nobody opted in means
 * nobody gets it, and the send records that it sent to nobody. */
/* `user_id` is the MAILBOX NAME, not an address — createAccounts_ derives it as
   email.split('@')[0], so Sky's account is `sky`, not `sky@greencrosscanna.com`. The first cut of
   this filtered on user_id containing an '@', so it matched nobody and silently unsubscribed
   everyone: the write succeeded, the setting read back true, and the recipient list came out
   empty. GX Core holds the real address in its `users` tab, but the library exposes no reader for
   it, so the address is reassembled from the convention that produced the id. */
var ACCOUNT_DOMAIN = 'greencrosscanna.com';
function accountEmail_(r) {
  var uid = String((r && r.user_id) || '').trim().toLowerCase();
  if (!uid) return '';
  return uid.indexOf('@') > 0 ? uid : uid + '@' + ACCOUNT_DOMAIN;
}
function digestRecipients_(rows) {
  return (rows || []).filter(function (r) { return !r.retired && r.digest_opt_in && r.user_id; })
                     .map(accountEmail_)
                     .filter(function (e) { return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e); });
}
var LAST_DIGEST_PROP = 'CREW_LAST_DIGEST';
var CREW_URL  = 'https://greencrosscanna.github.io/greencross-crew/';

/* ─── Celebrations in the digest, and the opt-out that still applies ─────────────────────────────
 *
 * Birthdays and work anniversaries for the week ahead, computed off the join digestData_ already
 * did rather than by calling getCelebrations_ — that route re-reads GXCore.getEmployees() and
 * readAttrs_() to rebuild a roster this function is holding.
 *
 * `celebrations_opt_out` IS HONORED HERE. The flag's declaration scopes it to "the kiosk
 * celebrations feed", and one could argue a private managers' email is the opposite of the
 * all-staff screen it was written against — it is how Mike knows to buy a card. It is honored
 * anyway, for two reasons. The flag is named for celebrations and this is a celebrations
 * section; and the person who ticked it is Sky, who is also the person the digest is mailed to,
 * so ignoring it would show him his own anniversary in an email he asked for — exactly the
 * awkwardness the flag exists to prevent. If managers should see suppressed people, that is a
 * deliberate second decision and a second flag, not an inference from this one.
 *
 * Dates never leave: same derived shape the kiosk gets — name, store, type, days away, and years
 * of service for an anniversary. No DOB, no birth year, nothing to reconstruct one from. An
 * email forwards more easily than a kiosk does, so this matters more here, not less. */
var DOW_ = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/* "Today" / "Tomorrow" / the weekday name. Resolved HERE rather than in the template because
   `today` is the only thing that can name the day an offset lands on, and the template has no
   business recomputing a date it was handed a count for. */
function celebrationWhen_(daysAway, today) {
  if (daysAway === 0) return 'Today';
  if (daysAway === 1) return 'Tomorrow';
  var on = new Date(today.getFullYear(), today.getMonth(), today.getDate() + daysAway);
  return DOW_[on.getDay()];
}

function digestCelebrations_(rows, today, horizon) {
  var days = horizon == null ? DIGEST_CELEBRATION_DAYS : horizon;
  var out = [];
  (rows || []).forEach(function (r) {
    if (r.retired || r.merged) return;
    if (r.celebrations_opt_out) return;
    var who = displayNameOf_(r) || r.employee_id;

    var bday = normBirthday_(r.birthday);
    if (bday) {
      var bd = daysUntilMonthDay_(bday, today);
      if (bd >= 0 && bd < days) {
        out.push({ name: who, store: r.store || '', type: 'birthday',
                   days_away: bd, when: celebrationWhen_(bd, today) });
      }
    }

    /* rosterJoin_ already folded work_anniversary down to hire_date where no override is set, so
       this reads one field and not two. A year-zero anniversary is not one — somebody hired six
       days ago has an anniversary "in 359 days", not a first anniversary this week. */
    var anniv = normDate_(r.work_anniversary);
    if (anniv) {
      var parts = anniv.split('-');
      var ad = daysUntilMonthDay_(parts[1] + '-' + parts[2], today);
      if (ad >= 0 && ad < days) {
        var on = new Date(today.getFullYear(), today.getMonth(), today.getDate() + ad);
        var years = on.getFullYear() - Number(parts[0]);
        if (years > 0) {
          out.push({ name: who, store: r.store || '', type: 'anniversary',
                     days_away: ad, years: years, when: celebrationWhen_(ad, today) });
        }
      }
    }
  });
  out.sort(function (x, y) {
    return x.days_away - y.days_away || x.name.localeCompare(y.name);
  });
  return out;
}

/* First Monday of the month — when the EoM reminder fires.
 *
 * Both halves are checked, and the day-of-month one is not redundant: the digest also runs from
 * `?action=digest` on any day somebody asks for it, and "the 3rd is a Monday" must not make a
 * Wednesday preview print a reminder that the real send would not have carried. A preview should
 * show what Monday's email says, and on a Wednesday the honest answer is "not this one". */
function isFirstMondayOfMonth_(today) {
  return today.getDay() === 1 && today.getDate() <= 7;
}

var MONTH_NAMES_ = ['January', 'February', 'March', 'April', 'May', 'June',
                    'July', 'August', 'September', 'October', 'November', 'December'];

/* The EoM reminder: pick this month's, and who is still holding last month's.
 *
 * The holder is context, not the point — the ASK is the pick. cfg.eom holding nothing is a
 * perfectly good state to be reminded from, so an unset or deliberately-nobody value still
 * produces a reminder rather than suppressing it.
 *
 * A cfg.eom that cannot be read degrades to the bare reminder. The alternative — dropping the
 * block, or printing the error into an email — turns a GX Core hiccup into a missed month. */
/* WHICH MONTH A REIGN STARTED IN, in store time — 'yyyy-MM', or '' if there is no usable date.
   STORE TIME, not UTC, and that is the whole reason this is a function. cfg.eom stores an instant;
   a pick made at 2026-10-01T02:00:00Z is September 30th, 7pm, in Salem — so comparing the raw ISO
   string's month would file it under October and ask Sky to pick a month he had just picked. Same
   rule as everywhere else here: a calendar day is Los Angeles, an instant is UTC. */
function eomMonthOf_(iso) {
  var t = String(iso || '').trim();
  if (!t) return '';
  var d = new Date(t);
  if (isNaN(d.getTime())) return '';
  return Utilities.formatDate(d, STORE_TZ, 'yyyy-MM');
}

/* The EoM block: either "pick this month's" or "this month's is already picked".
 *
 * IT USED TO ASK EVERY TIME, and it had the answer in hand the whole while. Sky picked Noah on
 * 1 September and the first-Monday recap on the 7th still said "Pick September's Employee of the
 * Month" — under a line reading "Noah Pinkerton has held it since last month", which was false
 * twice over: the reign began that same month, and it was the CURRENT pick being described as the
 * old one. cfg.eom carries `since`; nothing compared it to the month being asked about.
 *
 * IT STILL SHOWS THE BLOCK WHEN THE PICK IS IN, rather than going quiet. `since` records when the
 * value was SET, not which month it is FOR, so a pick made late — on the 3rd, for the month before
 * — is indistinguishable from a prompt one. Suppressing the block on that reading would replace
 * "asks when it should not" with "silent when it should ask", which is the worse of the two: the
 * month would simply go by. So the card states the fact and shows its evidence — who, and the date
 * it was set — and a wrong one is visible at a glance instead of being decided here.
 *
 * A cfg.eom that cannot be read still degrades to the bare ask. A GX Core hiccup must not become a
 * missed month. */
function digestEom_(byId, today) {
  var cur = {};
  try { cur = eomCurrent_() || {}; } catch (e) { cur = { error: String((e && e.message) || e) }; }
  var holder = '';
  if (cur.state === 'held') {
    var row = byId[String(cur.employee_id)];
    holder = (row && displayNameOf_(row)) || String(cur.employee_id || '');
  }
  var sinceMonth = cur.state === 'held' ? eomMonthOf_(cur.since) : '';
  var thisMonth = Utilities.formatDate(today, STORE_TZ, 'yyyy-MM');
  /* An unparseable or absent `since` reads as NOT picked. The reign is real but undatable, so the
     honest answer is to ask — the cost of asking twice is an email line, the cost of not asking is
     a month with no Employee of the Month. */
  var picked = !!(cur.state === 'held' && sinceMonth && sinceMonth === thisMonth);
  return { month: MONTH_NAMES_[today.getMonth()], holder: holder,
           state: cur.error ? 'unknown' : (cur.state || 'unset'),
           since: cur.since || '', picked: picked,
           /* Named rather than "last month": a holder from July is not last month's in September,
              and the reminder said so every time. '' when there is no usable date. */
           since_month: sinceMonth ? MONTH_NAMES_[Number(sinceMonth.slice(5, 7)) - 1] : '',
           /* GUARDED ON sinceMonth, NOT ON cur.since BEING TRUTHY. Utilities.formatDate THROWS on
              an Invalid Date, and digestEom_ runs inside digestData_ with nothing between it and
              the send — so a junk `since` would have taken the whole Monday recap down rather than
              printing an odd line. Worse than the bug this function was opened to fix, and found
              only because the test fed it 'not a date'. sinceMonth is already the answer to "is
              this parseable", so reusing it keeps one definition of usable. */
           since_on: sinceMonth ? Utilities.formatDate(new Date(cur.since), STORE_TZ, 'MMM d') : '',
           set_by: String(cur.set_by || '') };
}

function digestData_() {
  var joined = rosterJoin_();
  var live = joined.rows.filter(function (r) { return !r.retired; });
  var items = reviewItems_();
  var expiring = live.filter(function (r) { return r.permit_days_left != null && r.permit_days_left <= 90; })
                     .sort(function (a, b) { return a.permit_days_left - b.permit_days_left; });
  var byId = {};
  joined.rows.forEach(function (r) { byId[String(r.employee_id)] = r; });
  var stores = {};
  try {
    (GXCore.getStores() || []).forEach(function (x) { stores[x.store_id] = x.display_name || x.store_id; });
  } catch (e) { /* labels are a nicety; the slug still reads */ }
  stores.corporate = stores.corporate || 'Corporate';
  var today = todayInStoreTz_();
  /* THE RECAP CARRIES WHAT NEEDS ADDRESSING, AND NOTHING ELSE (Sky, 2026-09-08). A pick already
     made is not an item, so it does not appear — no card, no subject line, nothing to scroll past.
     `eom` is therefore the ASK or nothing, and one decision makes the card and the subject agree
     by construction rather than by two matching conditions.

     `eomFacts` keeps the full answer for ?action=digest's JSON, which is a diagnostic rather than
     the email — it is how "settled" is told apart from "not the first Monday" without waiting a
     month to look. */
  var eomFacts = isFirstMondayOfMonth_(today) ? digestEom_(byId, today) : null;
  return {
    day: digestDayLabel_(today),
    active: live.length,
    questions: items,
    expiring: expiring,
    gaps: live.filter(function (r) { return (r.flags || []).length; }).length,
    fresh: live.filter(function (r) { return r.needs_setup; }),
    celebrations: digestCelebrations_(live, today),
    /* null on every other Monday of the month, so the template has one thing to test. */
    eom: (eomFacts && eomFacts.picked) ? null : eomFacts,
    eom_facts: eomFacts,
    /* Only ever shown when something is WRONG with it. A healthy backup is not an item. */
    backup: (function () { try { return backupHealth_(); }
                           catch (e) { return { ok: false, reason: 'Could not check the backup: ' + String((e && e.message) || e) }; } })(),
    byId: byId, stores: stores, all: joined.rows
  };
}

/* THE DAY, IN WORDS, NEVER AS AN ISO DATE — the email must carry no YYYY-MM-DD (identity_test).
   Takes the local-midnight Date todayInStoreTz_() builds, so the getters already read the store's
   calendar day. */
function digestDayLabel_(dt) {
  var DAYS = ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'];
  var MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  if (!dt || typeof dt.getDay !== 'function' || isNaN(dt.getTime())) return null;
  var md = MON[dt.getMonth()] + ' ' + dt.getDate();
  return { short: DAYS[dt.getDay()].slice(0, 3) + ' ' + md, long: DAYS[dt.getDay()] + ', ' + md };
}

/* THE DAILY SALES RECAP'S LOOK (Sky, 2026-12-07: "this email should match our other emails").
   The recap is the reference for every Green Cross report email: black header and hero, Gotham
   headings in capitals, square black-bordered tiles, ruled lists, gray asks block, black footer.
   Its markup is copied from a real recap, not reinvented — if the recap changes, re-copy.

   Hex literals, not --gx-* tokens: an email client has no stylesheet to read them from. Tables and
   inline styles for the same reason — Outlook still does not do flexbox. RED is the one color the
   recap does not use; it marks only what is urgent (a high-severity question, a broken backup). */
function digestHtml_(d) {
  var INK = '#090d11', GREEN = '#95c93d', DKGREEN = '#3f6a12', GRAY = '#e8e8e8';
  var WHITE = '#ffffff', RED = '#b3261e';
  var HEAD = 'font-family:Gotham, \'Arial Black\', Arial, sans-serif; font-weight:900;';
  var BODY = 'font-family:\'Work Sans\', Helvetica, Arial, sans-serif;';
  var LOGO = 'https://raw.githubusercontent.com/greencrosscanna/greencross-sales/main/' +
             'GreenCross_Logo_Secondary_Simple_Green.png';
  var esc = function (x) { return String(x == null ? '' : x).replace(/[&<>]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); };
  var plural = function (n, one, many) { return n + ' ' + (n === 1 ? one : (many || one + 's')); };
  var TBL = '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

  function logo(w, h) {
    return '<img src="' + LOGO + '" width="' + w + '" height="' + h + '" alt="GREEN CROSS" ' +
      'style="display:block; border:0; outline:none; text-decoration:none; width:' + w + 'px; height:' +
      h + 'px; color:' + GREEN + '; ' + HEAD + ' font-size:' + (h - 4) + 'px;">';
  }
  function rule() {
    return '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td width="32" ' +
      'height="3" bgcolor="' + INK + '" style="background:' + INK + '; width:32px; height:3px; ' +
      'font-size:0; line-height:0;">&nbsp;</td></tr></table>';
  }
  function panel(bg, pad, inner) {
    return '<tr><td class="px" bgcolor="' + bg + '" style="background:' + bg + '; padding:' + pad + ';">' +
      inner + '</td></tr>';
  }
  function tile(n, label, note, color, left) {
    return '<td class="kpi" width="50%" valign="top" style="padding:' + (left ? '0 4px 8px 0' : '0 0 8px 4px') +
      ';">' + TBL + '><tr><td style="border:2px solid ' + INK + '; padding:14px 10px;">' +
      '<div style="' + HEAD + ' font-size:10px; letter-spacing:1.2px;">' + esc(label) + '</div>' +
      '<div style="' + HEAD + ' font-size:24px; line-height:1.1; padding:6px 0 4px; color:' + color + ';">' +
      n + '</div><div style="font-size:12px; font-weight:500;">' + esc(note) + '</div></td></tr></table></td>';
  }
  function heading(title, note) {
    return rule() +
      '<div style="' + HEAD + ' font-size:22px; line-height:0.95; padding-top:16px;">' + esc(title) + '</div>' +
      (note ? '<div style="font-size:13px; padding:4px 0 14px;">' + esc(note) + '</div>'
            : '<div style="height:14px; font-size:0; line-height:0;">&nbsp;</div>');
  }
  /* One row of a ruled list: a small capitals kicker, the PERSON in bold, then what is wrong.
     Four arguments, each a different slot. The old card() once took four of its five, slid the
     name into the color slot and printed a list of cards that named nobody — identity_test renders
     this and checks every name and every color, so keep the slots distinct. */
  function row(kicker, kickerColor, name, detail, first) {
    return '<tr><td valign="top" style="padding:12px 0;' + (first ? '' : ' border-top:1px solid ' + GRAY + ';') +
      '"><div style="' + HEAD + ' font-size:10px; letter-spacing:1.2px; text-transform:uppercase; color:' + kickerColor + ';">' +
      esc(kicker) + '</div>' +
      '<div style="font-size:15px; font-weight:700; line-height:1.4; padding-top:4px;">' + esc(name) + '</div>' +
      '<div style="font-size:14px; font-weight:500; line-height:1.45;">' + esc(detail) + '</div></td></tr>';
  }
  function list(rows) {
    return TBL + ' style="border-top:2px solid ' + INK + '; border-bottom:2px solid ' + INK + ';">' +
      rows.join('') + '</table>';
  }

  var open = d.questions.length, expiring = d.expiring.length, fresh = d.fresh.length;
  var day = d.day || null;

  /* ── header bar + hero ──
     A WHOLE DOCUMENT, with the recap's <head>. "light only" is what stops a dark-mode mail app
     (Apple Mail, Sky, 2026-12-07) repainting it: without it the black hero came out light gray
     with dark text, the white panels dark, and "CROSS" vanished from the logo. */
  var h = '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="color-scheme" content="light only">' +
    '<meta name="supported-color-schemes" content="light only">' +
    '<title>GX Crew recap</title>' +
    '<style>:root{color-scheme:light only;supported-color-schemes:light only;}' +
    '@media only screen and (max-width:480px){' +
    '.px{padding-left:18px !important;padding-right:18px !important;}' +
    '.kpi{display:inline-block !important;width:50% !important;box-sizing:border-box;}' +
    '.h1{font-size:40px !important;}}</style></head>' +
    '<body style="margin:0; padding:0; background:' + GRAY + ';">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="' + GRAY +
    '" style="background:' + GRAY + ';"><tr><td align="center" style="padding:0;">' +
    '<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%; ' +
    'max-width:640px; ' + BODY + ' color:' + INK + ';">';

  h += panel(INK, '22px 24px', TBL + '><tr>' +
    '<td align="left" valign="middle" width="40%">' + logo(164, 20) + '</td>' +
    '<td align="right" valign="middle" style="white-space:nowrap;">' +
    '<div style="' + BODY + ' font-size:11px; font-weight:600; letter-spacing:1.6px; text-transform:uppercase; ' +
    'color:' + WHITE + ';">GX Crew recap</div>' +
    (day ? '<div style="' + HEAD + ' font-size:13px; letter-spacing:1px; color:' + WHITE + '; padding-top:4px;">' +
           day.short + '</div>' : '') +
    '</td></tr></table>');

  var line1 = open ? plural(open, 'open question') + '.' : 'All clear.';
  var line2 = expiring ? plural(expiring, 'permit') + ' expiring.' : '';
  var summary = plural(d.active, 'active person', 'active people') + ' on the roster. ' +
    (d.gaps ? plural(d.gaps, 'record') + (d.gaps === 1 ? ' is' : ' are') + ' missing something'
            : 'Every record is complete') +
    (fresh ? ', and ' + plural(fresh, 'new person', 'new people') + ' still ' +
             (fresh === 1 ? 'needs' : 'need') + ' setting up.' : '.');
  h += panel(INK, '40px 24px 36px',
    '<div style="' + HEAD + ' font-size:12px; letter-spacing:1.8px; color:' + GREEN + ';">' +
      (day ? day.long + ' &middot; ' : '') + 'EVERYTHING THAT NEEDS A PERSON</div>' +
    '<div class="h1" style="' + HEAD + ' font-size:52px; line-height:0.95; color:' + WHITE +
      '; padding-top:16px; text-transform:uppercase;">' + esc(line1) + (line2 ? '<br>' + esc(line2) : '') + '</div>' +
    '<div style="font-size:17px; font-weight:600; line-height:1.4; color:' + WHITE + '; padding-top:16px;">' +
      esc(summary) + '</div>');

  /* ── the four numbers ── */
  h += panel(WHITE, '24px 24px 8px', TBL + '><tr>' +
    tile(d.active, 'ACTIVE PEOPLE', 'on the roster', INK, true) +
    tile(open, 'OPEN QUESTIONS', open ? 'nothing applied yet' : 'every source agrees', open ? INK : DKGREEN, false) +
    '</tr><tr>' +
    tile(expiring, 'PERMITS INSIDE 90 DAYS', expiring ? 'renew before they lapse' : 'none due', expiring ? RED : DKGREEN, true) +
    tile(d.gaps, 'RECORDS WITH A GAP', d.gaps ? 'missing a field' : 'all complete', d.gaps ? INK : DKGREEN, false) +
    '</tr></table>');

  /* ── asks: the payroll backup and the Employee of the Month ──
     THE PAYROLL BACKUP, and only when it is broken. A weekly copy that fails in front of nobody is
     indistinguishable from one that works until the day somebody needs it — this is the one place
     that failure reliably reaches a person. First, because it is the one item here that gets worse
     silently.

     EoM sits ABOVE the questions, not below, and only on the one Monday it fires. It is a
     once-a-month ask with a deadline attached; under a long questions list it is the line somebody
     scrolls past, and then the month has no Employee of the Month. Only ever the ASK — a settled
     pick never reaches here (digestData_ drops it). */
  var asks = [];
  if (d.backup && !d.backup.ok) {
    asks.push(row('Payroll backup', RED, 'The payroll record is not being backed up', d.backup.reason, !asks.length));
  }
  if (d.eom) {
    var eomLine;
    if (d.eom.state === 'held') {
      /* NAMED, never "last month". A holder from July is not last month's in September. */
      eomLine = d.eom.holder + ' has held it since ' + (d.eom.since_month || 'an earlier month') + '.';
    } else {
      eomLine = d.eom.state === 'unknown'
        ? 'Could not read the current holder just now.'
        : 'Nobody holds it at the moment.';
    }
    asks.push(row('First Monday', DKGREEN, 'Pick ' + d.eom.month + '’s Employee of the Month',
                  eomLine, !asks.length));
  }
  if (asks.length) {
    h += panel(GRAY, '32px 24px', heading('THIS WEEK', 'Do these first') + list(asks));
  }

  /* ── open questions ── */
  var q;
  if (!open) {
    q = '<div style="border-top:2px solid ' + INK + '; border-bottom:2px solid ' + INK + '; padding:16px 0; ' +
        'font-size:15px; font-weight:700; color:' + DKGREEN + ';">&#10003; Every source agrees. Nothing to review.</div>';
  } else {
    q = list(d.questions.map(function (it, i) {
      var r = d.byId[String(it.employee_id)];
      return row(KIND_LABEL_[it.kind] || it.kind, it.severity === 'high' ? RED : INK,
                 (r && displayNameOf_(r)) || it.name, it.detail, i === 0);
    }));
  }
  h += panel(WHITE, '24px 24px 28px', heading('OPEN QUESTIONS', 'Nothing here has been applied') + q);

  /* ── new here ── */
  if (fresh) {
    h += panel(WHITE, '8px 24px 28px', heading('NEW HERE', 'Arrived, profile not finished') +
      list(d.fresh.map(function (r, i) {
        var missing = SETUP_FLAGS.filter(function (f) { return (r.flags || []).indexOf(f) >= 0; })
                                 .map(function (f) { return FLAG_LABEL_[f] || f; });
        return row((r.store ? (d.stores[r.store] || r.store) : 'no store') + ' · ' +
                     (r.role_is_default ? 'no role' : r.role),
                   INK, displayNameOf_(r) || r.employee_id, 'Still needs ' + missing.join(', ') + '.', i === 0);
      })));
  }

  /* Celebrations LAST, below the questions. A birthday on Thursday genuinely needs a person —
     somebody has to say it — but it is not a record that needs fixing, so it goes after the queue
     rather than into it. */
  if (d.celebrations.length) {
    h += panel(WHITE, '8px 24px 28px', heading('BIRTHDAYS AND ANNIVERSARIES', 'This week') +
      list(d.celebrations.map(function (c, i) {
        var what = c.type === 'birthday'
          ? 'Birthday'
          : c.years + ' year' + (c.years === 1 ? '' : 's') + ' with the company';
        return row(c.when + ' · ' + (c.store ? (d.stores[c.store] || c.store) : 'no store'),
                   DKGREEN, c.name, what, i === 0);
      })));
  }

  /* ── button + footer ── */
  h += panel(WHITE, '8px 24px 36px',
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="' + INK +
    '" style="background:' + INK + ';"><a href="' + CREW_URL + '" style="display:inline-block; padding:14px 22px; ' +
    HEAD + ' font-size:12px; letter-spacing:1.6px; color:' + WHITE + '; text-decoration:none;">OPEN GX CREW</a>' +
    '</td></tr></table>');
  h += panel(INK, '28px 24px 32px', logo(131, 16) +
    '<div style="font-size:11px; line-height:1.7; letter-spacing:0.6px; text-transform:uppercase; color:' + WHITE +
    '; padding-top:14px;">GX Crew &middot; Sent Monday mornings<br>' +
    'Nothing in this email has been applied &mdash; every decision is recorded in the app<br>' +
    'Confidential: Green Cross admin team only</div>');
  h += '</table></td></tr></table></body></html>';
  return h;
}

/* Labels shared with the frontend's copies. Duplicated deliberately rather than imported: the
   email is rendered server-side and has no access to crew.js, and a kind with no label here shows
   its raw key rather than nothing. */
var KIND_LABEL_ = { duplicate: 'Possible duplicate', retired_with_access: 'Retired, still has access',
  missing_permit: 'No OLCC permit on file', permit_expired: 'Permit expired',
  permit_expiring: 'Permit expiring', missing_field: 'Missing data',
  name_spelling: 'Name spelling differs', role: 'Role differs',
  new_hire: 'In Dutchie, not on the roster',
  metrc_unknown: 'On our METRC license, not on the roster',
  metrc_permit: 'Permit number found in METRC', metrc_unchecked: 'METRC not checked' };
var FLAG_LABEL_ = { name: 'name', employee_number: 'employee number', hire_date: 'hire date',
  store: 'store', role: 'role', no_account: 'GX account', wage: 'wage', birthday: 'birthday',
  permit: 'OLCC permit', permit_expired: 'expired permit', permit_status: 'not on our METRC licenses' };

/** Nickname + surname, the way every surface writes a person. Mirrors displayName() in crew.js. */
function displayNameOf_(r) {
  var full = String(r.name || r.full_name || '').trim();
  if (!full) return '';
  var nick = nickWithoutSurnameInitial_(String(r.preferred_name || '').trim(), full);
  if (!nick) return full;
  var sp = full.indexOf(' ');
  return sp < 0 ? nick : nick + full.slice(sp);
}
/* "Zach B" + Babcock reads "Zach Babcock" (Sky, 2026-09-15). The initial lives in the nickname so the
   Leaderboard kiosk, which prints the nickname alone, can tell two Zachs apart; it is dropped only
   where the surname beside it already carries it. Same rule as nickWithoutSurnameInitial in crew.js. */
function nickWithoutSurnameInitial_(nick, full) {
  var m = /^(.+?)\s+([A-Za-z])\.?$/.exec(nick);
  if (!m) return nick;
  var parts = String(full || '').trim().split(/\s+/);
  var last = parts.length > 1 ? parts[parts.length - 1] : '';
  return last && last.charAt(0).toLowerCase() === m[2].toLowerCase() ? m[1] : nick;
}

/* WHICH ACCOUNT is the web app actually running as, and can it send mail?
 *
 * The deployment runs executeAs USER_DEPLOYING, so the mail scope has to be granted by the user
 * the DEPLOYMENT belongs to — which is not necessarily the account sitting in the editor. Running
 * a function in the IDE authorizes the editor session; it does not re-authorize a deployment that
 * a different account created. Guessing between those two costs a round trip each time, so ask. */
function mailCheck_() {
  var who = '(unknown — userinfo.email not granted)';
  try { who = Session.getEffectiveUser().getEmail() || who; } catch (e) {}
  var quota = null, mailErr = '';
  try { quota = MailApp.getRemainingDailyQuota(); }
  catch (e) { mailErr = String((e && e.message) || e); }
  var subscribers = [];
  try { subscribers = digestRecipients_(rosterJoin_().rows); }
  catch (e) { subscribers = ['(could not read the roster: ' + String((e && e.message) || e) + ')']; }
  var last = null;
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(LAST_DIGEST_PROP);
    if (raw) last = JSON.parse(raw);
  } catch (e) {}
  /* What is actually SCHEDULED. Every previous answer to "is the digest set up?" was inferred
     from the return value of the call that set it up, which says what was attempted rather than
     what survives — and the two came apart once, when the mail guard skipped creating the digest
     trigger and nothing said so afterwards. */
  var triggers = [];
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) {
      triggers.push(t.getHandlerFunction() + ' (' + String(t.getEventType()) + ')');
    });
  } catch (e) { triggers = ['(unreadable: ' + String((e && e.message) || e) + ')']; }
  /* THE ONE SETTING THAT DECIDES WHETHER A BUG'S `mail_skipped` CAN HAPPEN. Core mails to
     `rcptTo || watchTo`; watchTo defaults to sky@ and is emptied ONLY by the literal 'off', so
     while this reads unset or an address, `mail_skipped` is unreachable and the fallback in
     reportBug_ can only ever fire on `mail_error`. Flip it to 'off' and that changes overnight,
     with nothing else on screen to connect the two — which is the whole reason it is reported here
     rather than left to be re-derived. Read through GX Core because Core is the one that acts on
     it; unreadable is its own answer, and must not read as 'off'. */
  var watch = '(unreadable)';
  try { watch = String(GXCore.getKv('cfg.bugWatchEmail') || '').trim() || '(unset - defaults to sky@)'; }
  catch (e) { watch = '(unreadable: ' + String((e && e.message) || e) + ')'; }
  return { ok: true, effective_user: who, can_send_mail: quota !== null,
           remaining_daily_quota: quota, mail_error: mailErr, triggers: triggers,
           bug_watch_email: watch,
           bug_mail_skipped_reachable: watch.toLowerCase() === 'off',
           /* What the LAST attempt did, from wherever it was run. This is the only window into an
              editor execution from out here. */
           last_attempt: last, configured_recipients: subscribers,
           note: quota === null
             ? 'The account above is the one that must grant the mail scope — open the script ' +
               'signed in AS THAT ACCOUNT, run sendDigestNow(), accept the prompt.'
             : 'Mail is authorized for this deployment.' };
}

/* WHAT THIS DEPLOYMENT IS ACTUALLY ALLOWED TO DO, asked of Google rather than guessed from code.
 *
 * Apps Script never re-prompts for a scope added to an authorized project, so the manifest and the
 * grant can disagree and nothing says so until a call is refused. Declaring `oauthScopes` is only
 * free if the list equals what is already granted — this is how to know that set. It asks Google's
 * tokeninfo about the deployment's own token and returns the scope list and NOTHING else.
 *
 * The token goes in a POST body, never the URL, and no exception message is echoed: UrlFetchApp
 * puts whole URLs into its errors, which is how the deploy secret once reached a banner. */
function scopesCheck_() {
  try {
    var r = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo', {
      method: 'post', payload: { access_token: ScriptApp.getOAuthToken() }, muteHttpExceptions: true });
    if (r.getResponseCode() !== 200) {
      return { ok: false, error: 'tokeninfo answered HTTP ' + r.getResponseCode() };
    }
    var scopes = String(JSON.parse(r.getContentText() || '{}').scope || '')
      .split(/\s+/).filter(String).sort();
    return { ok: true, granted: scopes, count: scopes.length };
  } catch (e) {
    return { ok: false, error: 'could not read this deployment\'s grant' };
  }
}

function sendDigest_(p) {
  var to = String(p.to || '').trim();
  /* WHERE it ran, recorded because the two contexts fail identically and are fixed differently:
     an editor run is authorized by the signed-in owner, a web-app run by the deployment. Passed
     in rather than sniffed — there is no scope-free way to ask, and the caller always knows.
     Declared HERE, above the preview return that reads it: `var` hoists but the assignment did
     not, so every preview reported `source: undefined`. */
  var source = String(p.source || 'webapp');
  var d = digestData_();
  var recipients = to ? to.split(/[,;\s]+/).filter(function (x) { return x; })
                      : digestRecipients_(d.all);
  var html = digestHtml_(d);
  var open = d.questions.length;
  /* The EoM ask leads the subject on the one Monday it fires. Everything else in this email is a
     standing queue that keeps until next week; picking the month's Employee is the only line with
     a deadline, and a subject that buries it behind "3 open questions" is how a month goes by
     without one. Celebrations deliberately stay OUT of the subject — a birthday is not why
     somebody should open their email, and it would push the queue count out on most weeks. */
  var subject = 'GX Crew — ' +
                /* d.eom IS the outstanding ask — a settled pick was dropped upstream — so this
                   needs no second condition to stay in step with the card. */
                (d.eom ? 'pick ' + d.eom.month + '\u2019s Employee of the Month \u00b7 ' : '') +
                (open ? open + ' open question' + (open === 1 ? '' : 's') : 'all clear') +
                (d.expiring.length ? ', ' + d.expiring.length + ' permit' +
                 (d.expiring.length === 1 ? '' : 's') + ' inside 90 days' : '');
  if (!recipients.length) {
    return { ok: false, error: 'nobody has the Monday recap switched on', mode: 'no recipients',
             fix: 'Tick "Email me the Monday recap" on a person who has a GX account.' };
  }
  if (String(p.send || '') !== 'yes') {
    return { ok: true, mode: 'preview', source: source, would_send_to: recipients, subject: subject,
             active: d.active, open_questions: open, expiring: d.expiring.length,
             gaps: d.gaps, new_here: d.fresh.length,
             celebrations: d.celebrations.length,
                /* d.eom is the ask; eom_facts still knows a settled pick, which is how the
                   preview distinguishes "already chosen" from "not the first Monday". */
                eom_reminder: !!d.eom, eom_picked: !!(d.eom_facts && d.eom_facts.picked),
             backup_ok: !!(d.backup && d.backup.ok),
             backup_problem: (d.backup && !d.backup.ok) ? d.backup.reason : '',
             /* WHO, not just how many. A preview that says "celebrations: 1" cannot be checked
                against anything — the first cross-check against ?action=celebrations found a
                count that disagreed, and the payload gave nothing to find the missing person
                with. Names and offsets only, the same shape that route already returns to this
                same secret-gated caller; still no dates. Preview only. */
             celebration_list: d.celebrations.map(function (c) {
               return c.when + ' · ' + c.name + ' · ' + c.type + (c.years ? ' ' + c.years + 'y' : '');
             }),
             note: 'Nothing sent. Repeat with send=yes.' };
  }
  /* EVERY attempt is recorded, successful or not. An editor run returns its result to a window
     nobody is looking at and leaves no trace anywhere reachable, which is exactly why "I ran it
     and never got the email" was undiagnosable: no way to tell a refused scope from a delivered
     message that landed in spam, or from a wrong address. Now there is. */
  function note(res) {
    try {
      /* SCRUBBED ON THE WAY IN, not only on the way out. `mail_check` replays this through json_,
         so the REPLY was already safe — what was not is the value at rest: a Script Property is
         readable by anyone with editor access to the project, it outlives the failure by months,
         and it is the last place anybody thinks to look for a credential. Same reason bugNotify_
         scrubs: a stored diagnostic outlives the screen it would otherwise have flashed on. */
      PropertiesService.getScriptProperties().setProperty(LAST_DIGEST_PROP, scrubSecrets_(JSON.stringify(res)));
    } catch (e) { /* the record is a nicety; never fail the send over it */ }
    return res;
  }
  var at = new Date().toISOString();
  try {
    sendMail_({ to: recipients.join(','), subject: subject, htmlBody: html,
                        name: 'GX Crew' });
  } catch (e) {
    return note({ ok: false, at: at, source: source, to: recipients, needs_authorization: true,
                  error: String((e && e.message) || e),
                  fix: 'MailApp needs the script.send_mail scope, granted by whoever this context ' +
                       'runs as. From the editor that is you; from the web app it is the deployment.' });
  }
  var quota = null;
  try { quota = MailApp.getRemainingDailyQuota(); } catch (e) {}
  return note({ ok: true, at: at, source: source, mode: 'sent', to: recipients, subject: subject,
                remaining_daily_quota: quota,
                open_questions: open, expiring: d.expiring.length, new_here: d.fresh.length,
                celebrations: d.celebrations.length,
                   eom_reminder: !!d.eom,
                   eom_picked: !!(d.eom_facts && d.eom_facts.picked) });
}

/* Trigger entry point, and the editor-runnable twin for the one-time mail authorization. */
function weeklyDigest() { return sendDigest_({ send: 'yes', source: 'trigger' }); }

/* RUN THIS ONE FROM THE EDITOR to send a digest by hand.
 *
 * It THROWS on a failed send, and that is deliberate. sendDigest_ catches the authorization error
 * so the web app can answer with a useful object rather than a 500 — but from the editor that
 * turned a refused send into an execution logged as **Completed**, which is a lie told in the one
 * place somebody goes to check. A run that did not send should read Failed. */
function sendDigestNow() {
  var r = sendDigest_({ send: 'yes', source: 'editor' });
  if (!r.ok) throw new Error((r.error || 'digest failed') + (r.fix ? ' — ' + r.fix : ''));
  return r;
}

/* ══ The store incentive email ═══════════════════════════════════════════════════════════════════
 *
 * Mondays and Thursdays at 05:00 store time, one table per store — the same figures the incentive
 * screen shows, laid out so the recipient can copy a store's table and paste it to that manager.
 * Asked for by Mike (Director of Retail), 2026-10-12; decided with Sky the same day.
 *
 * WHICH PERIOD (Sky, 2026-10-12): on the first day of a pay period — the Monday after one ends —
 * the PREVIOUS period, which is the one being closed that week. Every other send, the CURRENT one.
 *
 * SAME FIGURES AS THE SCREEN, BY CONSTRUCTION. The rows come from getIncentive_ itself (called with
 * a fixed read-only identity), and live rows are scored by the engine's incCalcBud_/incCalcMgr_ —
 * the copies pinned against the frozen oracle — with the recorded payroll override applied after,
 * as everywhere else. A closed period is read as stored and never recomputed. Nothing here is a
 * third implementation of the bonus math.
 *
 * WHO GETS IT: the Script Property STORE_EMAIL_TO — mailbox names on ACCOUNT_DOMAIN, set through
 * ?action=store_email_to. No fallback list, and anything off the company domain is refused: this
 * email carries every person's pay.
 *
 * REAL NAMES AND PAY ARE IN THE BODY. That is the product, and the reason the recipient list is a
 * deliberate setting rather than an opt-in checkbox. A failed build mails the recipients a notice
 * with NO figures in it, because a 5am trigger nobody watches that fails silently is a report that
 * simply stops arriving. */
var STORE_EMAIL_TO_PROP = 'STORE_EMAIL_TO';
var LAST_STORE_EMAIL_PROP = 'CREW_LAST_STORE_EMAIL';
/* Read-only, and `__system` is what getIncentive_ checks. A request cannot produce this object. */
var STORE_EMAIL_AUTH_ = { ok: true, user: 'store-email', role: 'viewer', __system: true };

function storeEmailPeriod_(todayIso) {
  var ps = computedPeriods_(1);
  if (!ps.length) return { ok: false, error: 'no pay-period anchor is set (cfg.payPeriodAnchor in GX Core)' };
  var cur = ps[0], prev = ps[1];
  if (todayIso === cur.start) {
    if (!prev) return { ok: false, error: 'it is the first day of the first pay period and there is no previous one' };
    return { ok: true, pp_start: prev.start, pp_end: prev.end, which: 'previous' };
  }
  return { ok: true, pp_start: cur.start, pp_end: cur.end, which: 'current' };
}

function storeEmailAddress_(raw) {
  var x = String(raw || '').trim().toLowerCase();
  if (!x) return '';
  var a = x.indexOf('@') > 0 ? x : x + '@' + ACCOUNT_DOMAIN;
  var ok = /^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(a) &&
           a.slice(a.lastIndexOf('@') + 1) === ACCOUNT_DOMAIN;
  return ok ? a : '';
}
function storeEmailList_(raw) {
  var seen = Object.create(null), out = [];
  String(raw || '').split(/[,;\s]+/).forEach(function (t) {
    var a = storeEmailAddress_(t);
    if (a && !seen[a]) { seen[a] = 1; out.push(a); }
  });
  return out;
}
function storeEmailRecipients_() {
  var raw = '';
  try { raw = PropertiesService.getScriptProperties().getProperty(STORE_EMAIL_TO_PROP) || ''; } catch (e) {}
  return storeEmailList_(raw);
}

/* Deploy-secret route: ?action=store_email_to[&to=mike]. No `to` reads; an empty one clears. A value
   with ANY entry that is not on the company domain is refused whole, never trimmed to what passes. */
function storeEmailSetTo_(p) {
  if (p.to == null) return { ok: true, recipients: storeEmailRecipients_() };
  var tokens = String(p.to).split(/[,;\s]+/).filter(function (t) { return t; });
  var good = storeEmailList_(p.to);
  if (good.length !== tokens.length) {
    return { ok: false, error: 'every recipient must be a mailbox on ' + ACCOUNT_DOMAIN +
             ' — nothing was changed' };
  }
  var props = PropertiesService.getScriptProperties();
  if (!good.length) props.deleteProperty(STORE_EMAIL_TO_PROP);
  else props.setProperty(STORE_EMAIL_TO_PROP, good.join(','));
  return { ok: true, recipients: good };
}

/* A person's SPIFF progress, from the programs the incentive screen already matched to them
   (applySpiffEarnings_ → spiff_programs) — the same SPIFF publication, joined to the right person by
   the screen's own identity ladder, so the email does not match names a second way. Units and goal
   are SPIFF's; nothing is recomputed. A closed (imported) period carries none. NULL means the join
   never ran for this row, which storeEmailZeroProgs_ must not read as "sold nothing"; [] means it
   ran and SPIFF has no row for this person. */
function storeEmailProgs_(r) {
  if (!r || !Array.isArray(r.spiff_programs)) return null;
  return r.spiff_programs.map(function (x) {
    return { program_id: x.program_id, units: Number(x.units) || 0, target: Number(x.target) || 0,
             hit: x.hit === true || x.hit === 'true' };
  });
}

/* SPIFF only lists people who sold the product, so "sold none yet" arrives as no row at all, and a
   blank cell reads as missing data. Print 0 / goal instead, but only where a zero is known to be
   true: the program has a goal here, SPIFF measured this store, this person's join ran, and at least
   one person at this store's table landed on the program. That last one keeps a program the fold
   excluded (straddling, malformed dates) from turning everyone at the store into a false zero. */
function storeEmailZeroProgs_(s) {
  var people = s.mgrs.concat(s.buds);
  function has(r, pid) { return (r.progs || []).some(function (x) { return x.program_id === pid; }); }
  ((s.spiff && s.spiff.programs) || []).forEach(function (pr) {
    var goal = Number(pr.goal) || 0;
    if (pr.unavailable || goal <= 0) return;
    if (!people.some(function (r) { return has(r, pr.program_id); })) return;
    people.forEach(function (r) {
      if (r.progs && !has(r, pr.program_id)) r.progs.push({ program_id: pr.program_id, units: 0, target: goal, hit: false });
    });
  });
}

/* The rows the email prints, per store. Corporate is not a store (floaters and the owner are booked
   there) and the admin belongs to none, so neither has a table — the same rule as the store view. */
function storeEmailModel_(d, labelOf) {
  var imported = d.source === 'imported', T = d.thresholds, inputs = d.inputs || {};
  var by = Object.create(null), order = [];
  function slot(id) {
    if (!by[id]) { by[id] = { id: id, label: labelOf(id), mgrs: [], buds: [] }; order.push(id); }
    return by[id];
  }
  function idOf(r) { return String(r.store_id || r.storeSlug || ''); }
  function nameOf(r) { return String(r.pdf_name || r.name || ''); }
  function pctOf(sales, target) {
    var s = Number(sales), t = Number(target);
    if (sales == null || sales === '' || target == null || target === '') return null;
    return (isFinite(s) && isFinite(t) && t > 0) ? s / t * 100 : null;
  }
  (d.managers || []).forEach(function (m) {
    var id = idOf(m); if (!id || id === 'corporate') return;
    var row;
    if (imported) {
      row = { name: nameOf(m), target: m.target, sales: m.sales, pct: pctOf(m.sales, m.target),
              disc: m.discount_pct, aov: m.aov, team: m.team_attendance, spiff: m.spiff,
              bonus: m.bonus, payroll: m.payroll, progs: storeEmailProgs_(m) };
    } else {
      var c = incCalcMgr_(m, T, inputs, d.budtenders || []);
      var i = inputs[m.employee_id || m.nameKey] || {};
      row = { name: nameOf(m), target: m.target, sales: m.sales, pct: c.pct, disc: m.discount * 100,
              aov: m.aov, team: c.teamA, spiff: c.spiff, bonus: c.bonus,
              payroll: incPayroll_(c.payroll, i), progs: storeEmailProgs_(m) };
    }
    slot(id).mgrs.push(row);
  });
  (d.budtenders || []).forEach(function (b) {
    var id = idOf(b); if (!id || id === 'corporate') return;
    var row;
    if (imported) {
      row = { name: nameOf(b), sales: b.sales, disc: b.discount_pct, aov: b.aov, spiff: b.spiff,
              bonus: b.bonus, payroll: b.payroll, progs: storeEmailProgs_(b) };
    } else {
      var c = incCalcBud_(b, T, inputs);
      var i = inputs[b.employee_id || b.nameKey] || {};
      row = { name: nameOf(b), sales: b.sales, disc: b.discount * 100, aov: b.aov, spiff: c.spiff,
              bonus: c.bonus, payroll: incPayroll_(c.payroll, i), progs: storeEmailProgs_(b) };
    }
    slot(id).buds.push(row);
  });
  order.sort(function (a, b) {
    var x = by[a].label.toLowerCase(), y = by[b].label.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return order.map(function (id) {
    var s = by[id];
    s.total = s.mgrs.concat(s.buds).reduce(function (a, r) { return a + (Number(r.payroll) || 0); }, 0);
    return s;
  });
}

/* SPIFF PROGRESS FOR THE EMAIL — read from GX Core's publication, never recomputed here.
   SPIFF owns the numbers; this only reshapes what it published (the same source the incentive
   screen reads, spiffProgressFromCore_). Read fresh, with no cache: it runs twice a week. Anything
   that goes wrong is returned as { ok:false, error }, never thrown — SPIFF being unreachable must
   not stop the pay figures from being emailed. */
function storeEmailSpiffRead_(ppStart) {
  var sp;
  try { sp = spiffProgressFromCore_(ppStart, null); }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  if (!sp || sp.ok === false) return { ok: false, error: (sp && sp.error) || 'no published SPIFF' };
  var age = spiffPublishedAgeMin_(sp.published_at);
  return { ok: true, rows: sp.rows || [], programs: sp.programs || [], published_at: sp.published_at || '',
           age_minutes: age, stale: age === null || age > SPIFF_PUBLISHED_STALE_MIN };
}

/* Per store: each program running there, and each person's units against their goal. A program
   counts as "at" a store when SPIFF set that store a goal or measured someone there. A store a
   program covers with NO measured rows is `unavailable` — SPIFF could not measure it, which is not
   the same as nobody selling. Draft programs are not shown (not payable). */
function storeEmailSpiffModel_(sp, storeIds) {
  var out = Object.create(null);
  storeIds.forEach(function (id) { out[id] = { programs: [] }; });
  if (!sp || sp.ok === false) return out;
  var rowsBy = Object.create(null);
  (sp.rows || []).forEach(function (r) {
    if (!r) return;
    var k = String(r.program_id) + '|' + String(r.store_id);
    (rowsBy[k] || (rowsBy[k] = [])).push(r);
  });
  (sp.programs || []).forEach(function (pr) {
    var st = String(pr.status || '').toLowerCase();
    if (st !== 'active' && st !== 'closed') return;
    storeIds.forEach(function (id) {
      var rows = rowsBy[String(pr.program_id) + '|' + id] || [];
      var covered = rows.length > 0 || (pr.store_goals && pr.store_goals[id] != null) ||
                    (pr.bt_goals && pr.bt_goals[id] != null);
      if (!covered) return;
      out[id].programs.push({ program_id: pr.program_id, vendor: String(pr.vendor || ''),
        name: String(pr.program_name || ''), product: String(pr.product || ''), status: st,
        start: pr.start_date, end: pr.end_date, goal: pr.bt_goals ? pr.bt_goals[id] : null,
        unavailable: rows.length === 0 });
    });
  });
  return out;
}

/* STORES WHOSE SALES DID NOT COME THROUGH (2026-12-03: River went out as its manager alone at $0,
   with no warning, after GX Core's slice dropped River's sellers for one read). A store that failed
   to load still arrives with its manager's row — the target is Crew's, so the row exists — which is
   why counting people, as rosterCoverage_ does, cannot see it. The email asks the plainer question:
   did anybody at this store sell anything? A live fortnight's store at $0 is a missing read, not a
   quiet store. Also named: a store the roster staffs that has no table at all. Report only — the
   email is not a gate; approval keeps its own checks (storeTotals_ against Dutchie's closing report).
   A closed period is as paid and is never checked here. */
function storeEmailMissingSales_(d, model) {
  if (!d || d.source === 'imported') return [];
  var out = [], has = Object.create(null);
  model.forEach(function (s) {
    has[s.id] = true;
    var sold = s.mgrs.concat(s.buds).some(function (r) { return (Number(r.sales) || 0) > 0; });
    s.no_sales = !sold;
    if (!sold) out.push(s.id);
  });
  var staffed = d.roster_stores;
  if (staffed && typeof staffed === 'object') {
    Object.keys(staffed).sort().forEach(function (id) {
      if (Number(staffed[id]) > 0 && !has[id]) out.push(id);
    });
  }
  return out;
}

function storeEmailDates_(start, end) {
  var M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function part(iso) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso)); return m ? { y: m[1], m: M[+m[2] - 1], d: +m[3] } : null; }
  var a = part(start), b = part(end);
  return (a && b) ? a.m + ' ' + a.d + ' – ' + b.m + ' ' + b.d + ', ' + b.y : start + ' – ' + end;
}

/* One store's SPIFF progress block, under its table. Units sold against each person's goal, from the
   publication as published. A store SPIFF could not measure says so — it is never shown as zeros. */
function storeEmailSpiffHtml_(s, meta, esc) {
  return '<!--spiff-->' + storeEmailSpiffInner_(s, meta, esc) + '<!--/spiff-->';
}

function storeEmailSpiffInner_(s, meta, esc) {
  var asof = meta.spiff_asof ? ' · as of ' + esc(meta.spiff_asof) : '';
  var line = function (t, color) { return '<div style="margin:4px 0 0;font-size:12px;color:' + (color || '#777') + '">' + t + '</div>'; };
  if (!meta.spiff_ok) return line('SPIFF progress is unavailable right now — SPIFF could not be read.', '#a15c00');
  var progs = (s.spiff && s.spiff.programs) || [];
  if (!progs.length) return line('No SPIFF program is running at this store' + asof + '.');
  var html = '';
  progs.forEach(function (pr) {
    var title = (pr.vendor ? pr.vendor + ' — ' : '') + pr.name + (pr.status === 'closed' ? ' (ended)' : '');
    html += pr.unavailable
      ? line('⚠️ <b>' + esc(title) + '</b>: unavailable — SPIFF has no measurement for this store yet. This is not zero.', '#a15c00')
      : line('SPIFF: <b>' + esc(title) + '</b> — units sold / goal in the SPIFF column' + asof);
  });
  return html;
}

function storeEmailHtml_(model, meta) {
  var esc = function (x) { return String(x == null ? '' : x).replace(/[&<>"]/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };
  function m0(n) { return '$' + Math.round(Number(n) || 0).toLocaleString('en-US'); }
  function m2(n) { return '$' + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2); }
  function dash(v, f) { return (v == null || v === '' || !Number(v)) ? '—' : (f || m0)(v); }
  function pct1(n) { return (Math.round(n * 10) / 10).toFixed(1) + '%'; }
  var R = function (v) { return '<td align="right">' + v + '</td>'; };
  /* Dollars earned (once earned), then units / goal per program: "14 / 20" or "14 / 20 ✅". */
  function spiffCell(r) {
    var out = dash(r.spiff, m2);
    (r.progs || []).forEach(function (x) {
      out += '<div style="font-size:11px;color:#555;white-space:nowrap">' + x.units + ' / ' + x.target +
        (x.hit ? ' ✅' : '') + '</div>';
    });
    return out;
  }
  var html = '<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">' +
    '<h2 style="margin:0 0 4px">Store incentive reports</h2>' +
    '<p style="margin:0;color:#555">Pay period <b>' + esc(meta.dates) + '</b> · ' + esc(meta.status) + '</p>' +
    '<p style="margin:6px 0 0;color:#777;font-size:12px">Copy any store\'s table and paste it to that manager.</p>';
  if (meta.goals_note) html += '<p style="margin:6px 0 0;color:#777;font-size:12px">' + esc(meta.goals_note) + '</p>';
  (meta.warnings || []).forEach(function (w) {
    html += '<p style="background:#fff3cd;padding:8px 12px;border-radius:6px;margin:10px 0">⚠️ ' + esc(w) + '</p>';
  });
  model.forEach(function (s) {
    html += '<h3 style="margin:22px 0 4px;font-size:15px">' + esc(s.label) + '</h3>' +
      '<div style="margin:0 0 6px;font-size:12px;color:#666">Store payroll ' + m0(s.total) + ' · ' +
      '<a href="' + esc(CREW_URL + '#incentive/' + meta.pp_start + '/' + s.id) + '">open live page</a></div>' +
      (s.no_sales ? '<p style="background:#fff3cd;padding:8px 12px;border-radius:6px;margin:6px 0">⚠️ ' +
        esc(s.label) + '\'s sales did not come through for this report. The figures below are missing, not zero — do not send this table.</p>' : '') +
      '<table border="1" cellpadding="5" cellspacing="0" style="border-collapse:collapse;font-size:12px;border-color:#ccc">' +
      '<thead><tr><th align="left">Name</th><th>Target</th><th>Sales</th><th>% Goal</th><th>Discount</th>' +
      '<th>AOV</th><th>Team att.</th><th>SPIFF</th><th>Bonus</th><th>Payroll</th></tr></thead><tbody>';
    s.mgrs.forEach(function (r) {
      html += '<tr><td>' + esc(r.name) + ' <i>(manager)</i></td>' + R(dash(r.target)) + R(dash(r.sales)) +
        R(r.pct == null ? '—' : pct1(r.pct)) + R((Number(r.disc) || 0).toFixed(2) + '%') + R(m2(r.aov)) +
        R(dash(r.team)) + R(spiffCell(r)) + R(dash(r.bonus)) + R(dash(r.payroll)) + '</tr>';
    });
    s.buds.forEach(function (r) {
      html += '<tr><td>' + esc(r.name) + '</td>' + R('—') + R(dash(r.sales)) + R('—') +
        R((Number(r.disc) || 0).toFixed(2) + '%') + R(m2(r.aov)) + R('—') + R(spiffCell(r)) +
        R(dash(r.bonus)) + R(dash(r.payroll)) + '</tr>';
    });
    html += '</tbody></table>';
    html += storeEmailSpiffHtml_(s, meta, esc);
  });
  return html + '</div>';
}

/* Which period, its rows, and the words around them. Returns the whole answer or an error — never a
   half-built email. */
function storeEmailBuild_(p) {
  var today = String(p.today || '') || Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd');
  var per = p.pp_start ? { ok: true, pp_start: String(p.pp_start), which: 'asked for' } : storeEmailPeriod_(today);
  if (!per.ok) return per;
  var d = getIncentive_({ pp_start: per.pp_start }, STORE_EMAIL_AUTH_);
  if (!d || d.ok === false) return { ok: false, error: 'could not read the period: ' + ((d && d.error) || 'unknown') };
  var names = {};
  try { (GXCore.getStores() || []).forEach(function (x) { names[x.store_id] = x.display_name || x.store_id; }); }
  catch (e) { /* a label is a nicety; the id still reads */ }
  var model = storeEmailModel_(d, function (id) { return names[id] || id; });
  if (!model.length) return { ok: false, error: 'the period has no store rows — nothing to send' };

  var end = d.pp_end || (d.payPeriod && d.payPeriod.end) || per.pp_end || '';
  var status = d.source === 'imported' ? 'as paid'
             : (d.payPeriod && d.payPeriod.current) ? 'still running — figures will change'
             : 'closed, not yet approved — figures may still change';
  var warnings = [];
  if (d.source !== 'imported') {
    var miss = storeEmailMissingSales_(d, model);
    if (miss.length) {
      warnings.push('Sales for ' + miss.map(function (id) { return names[id] || id; }).join(', ') +
        ' did not come through for this report. Those figures are missing, not zero — do not send ' +
        (miss.length > 1 ? 'those tables' : 'that table') + ' to a manager; check the live page or the next email.');
    }
    var st = (d.payPeriod && d.payPeriod.current) ? null : d.store_totals;
    if (st && st.state === 'mismatch') {
      warnings.push('These figures do not agree with Dutchie\'s closing report for at least one store.');
    }
  }
  var meta = { pp_start: per.pp_start, dates: storeEmailDates_(per.pp_start, end), status: status, warnings: warnings };
  /* SPIFF progress, as SPIFF published it. Never allowed to fail the email. */
  var spiff = storeEmailSpiffRead_(per.pp_start);
  meta.spiff_ok = spiff.ok === true;
  var byStore = storeEmailSpiffModel_(spiff, model.map(function (s) { return s.id; }));
  model.forEach(function (s) { s.spiff = byStore[s.id]; storeEmailZeroProgs_(s); });
  if (!spiff.ok) {
    warnings.push('SPIFF progress could not be read (' + spiff.error + ') — the SPIFF sections below are unavailable, not zero.');
  } else {
    var asof = '';
    try {
      var ts = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(Utilities.formatDate(new Date(spiff.published_at), STORE_TZ, 'yyyy-MM-dd HH:mm'));
      if (ts) {
        var hh = +ts[4];
        asof = storeEmailDates_(ts[1] + '-' + ts[2] + '-' + ts[3], ts[1] + '-' + ts[2] + '-' + ts[3]).split(' – ')[0] + ', ' +
               ((hh % 12) || 12) + ':' + ts[5] + (hh < 12 ? ' AM' : ' PM') + ' PT';
      }
    } catch (e) {}
    meta.spiff_asof = asof || 'an unknown time';
    if (spiff.stale) {
      warnings.push('SPIFF progress is out of date — last published ' + meta.spiff_asof + '. Treat the SPIFF numbers as old.');
    }
  }
  /* Same words as the screen's note (crew.js INC_PRINTED_GOALS_NOTE). */
  if (d.source === 'imported' && d.goals_source === GOALS_SOURCE_PRINTED) {
    meta.goals_note = 'Targets are as printed on that period’s report, set on a different basis than today’s goals.';
  }
  return { ok: true, which: per.which, pp_start: per.pp_start, pp_end: end, source: d.source, meta: meta,
           model: model, html: storeEmailHtml_(model, meta),
           subject: 'Store incentive reports — ' + meta.dates + ' (' + status.split(' —')[0] + ')' };
}

function sendStoreEmail_(p) {
  var source = String(p.source || 'webapp');
  var override = p.to ? storeEmailList_(p.to) : null;
  var recipients = override || storeEmailRecipients_();
  if (!recipients.length) {
    return { ok: false, error: 'nobody is set to receive the store email',
             fix: 'Set STORE_EMAIL_TO with ?action=store_email_to&to=<mailbox name>.' };
  }
  var b = storeEmailBuild_(p);
  var at = new Date().toISOString();
  function note(res) {
    try { PropertiesService.getScriptProperties().setProperty(LAST_STORE_EMAIL_PROP, scrubSecrets_(JSON.stringify(res))); }
    catch (e) { /* a nicety; never fail the send over it */ }
    return res;
  }
  if (!b.ok) {
    /* A report that silently stops arriving is worse than one that says it could not be built — and
       this notice carries no figures, only the reason. Trigger runs only; a hand-run sees the error. */
    if (source === 'trigger') {
      try { sendMail_({ to: recipients.join(','), subject: 'Store incentive reports — could not be built today',
                        body: 'Today\'s store incentive email could not be built: ' + b.error +
                              '\n\nNothing was sent. Tell Sky; the incentive screen in GX Crew still works.',
                        name: 'GX Crew' }); } catch (e) {}
    }
    return note({ ok: false, at: at, source: source, error: b.error });
  }
  var facts = { period: b.pp_start + ' → ' + b.pp_end, which: b.which, status: b.meta.status,
                stores: b.model.map(function (s) { return s.label + ' ' + (s.mgrs.length + s.buds.length); }),
                warnings: b.meta.warnings };
  if (String(p.send || '') !== 'yes') {
    var out = { ok: true, mode: 'preview', source: source, would_send_to: recipients, subject: b.subject,
                facts: facts, note: 'Nothing sent. Repeat with send=yes.' };
    if (String(p.show || '') === 'html') out.html = b.html;
    return out;
  }
  try {
    sendMail_({ to: recipients.join(','), subject: b.subject, htmlBody: b.html, name: 'GX Crew' });
  } catch (e) {
    return note({ ok: false, at: at, source: source, to: recipients, needs_authorization: true,
                  error: String((e && e.message) || e) });
  }
  return note({ ok: true, at: at, source: source, mode: 'sent', to: recipients, subject: b.subject, facts: facts });
}

/* Trigger entry points. Two triggers, one handler: the email's content decides which period it is. */
function storeIncentiveEmail() { return sendStoreEmail_({ send: 'yes', source: 'trigger' }); }

/* Editor-runnable twin, for authorizing once and for sending by hand. THROWS on a failed send, for
   the same reason sendDigestNow does: a run that did not send must read Failed, not Completed. */
function sendStoreEmailNow() {
  var r = sendStoreEmail_({ send: 'yes', source: 'editor' });
  if (!r.ok) throw new Error((r.error || 'store email failed') + (r.fix ? ' — ' + r.fix : ''));
  return r;
}

// ─── Nightly: who does Dutchie say works here that Crew has never heard of? ─────
/*
 * THE GAP THIS CLOSES. Nothing polled anything. A new hire appeared in Crew only when a human
 * remembered to run a seed or an import — Andrew Roberts sat in METRC for three days and surfaced
 * only because somebody exported a spreadsheet by hand (2026-08-25).
 *
 * IT REPORTS, IT DOES NOT WRITE. seed_commit already says this in its own comment: writing the
 * canonical registry every other app reads "is not something that should ever fire as a side
 * effect". A cron that created people would be exactly that side effect, and it would do it at
 * 5am with nobody watching. So the scan finds candidates, parks them, and a human accepts each
 * one from the review queue — which is the same shape every other cross-source disagreement in
 * this app already has.
 *
 * MATCHING IS hrImport_'S LADDER, not a second opinion: exact employee_id, then a merge alias,
 * then samePerson_ fuzzy. Two detectors that disagree about whether somebody is already on the
 * roster would either hide a real hire or propose a duplicate of an existing one.
 */
function dutchieNewHireScan_(secret) {
  var b = buildIdentityRows_(secret);
  /* A failed Dutchie read must not empty the tab. Same rule as the roster cache: writing "no new
     hires" because the source was unreachable is a worse answer than saying nothing, because it
     looks exactly like good news. */
  if (!b.rows.length) {
    return { ok: false, error: 'Dutchie returned no usable rows — nothing scanned, nothing changed',
             store_errors: b.errors, dutchie_rows_seen: b.seen };
  }

  var existing = [];
  try { existing = GXCore.getEmployees() || []; }
  catch (e) { return { ok: false, error: 'could not read GX Core identity: ' + String((e && e.message) || e) }; }

  var byId = Object.create(null);
  existing.forEach(function (r) { byId[String(r.employee_id || '').trim()] = r; });
  var aliases = readAliases_();

  var unknown = [];
  b.rows.forEach(function (r) {
    var key = String(r.employee_id || '').trim();
    if (!key) return;
    if (aliases[key] && byId[aliases[key]]) return;      // merged away — resolves to a real person
    if (byId[key]) return;                               // already on the roster
    for (var i = 0; i < existing.length; i++) {
      if (samePerson_(r.full_name, existing[i].full_name)) return;   // spelled differently, same human
    }
    unknown.push(r);
  });

  /* first_seen survives a re-scan so "in Dutchie since the 4th, still not on the roster" is
     answerable; last_seen is what proves the finding is still true rather than stale. */
  var now = new Date().toISOString();
  var was = {};
  readTab_(PENDING_TAB, PENDING_HEADERS).forEach(function (x) { was[x.name_key] = x; });

  var rows = unknown.map(function (r) {
    var prior = was[r.employee_id];
    return PENDING_HEADERS.map(function (h) {
      if (h === 'name_key')   return r.employee_id;
      if (h === 'first_seen') return (prior && prior.first_seen) || now;
      if (h === 'last_seen')  return now;
      return String(r[h] == null ? '' : r[h]);
    });
  });

  /* Replace only THIS tab's rows. Anyone who has since been added to the roster simply is not in
     `unknown` any more, so they drop out without needing a delete path of their own. */
  var sh = sheetOf_(PENDING_TAB, PENDING_HEADERS);
  if (sh.getLastRow() > 1) sh.deleteRows(2, sh.getLastRow() - 1);
  if (rows.length) sh.getRange(2, 1, rows.length, PENDING_HEADERS.length).setValues(rows);

  var fresh = unknown.filter(function (r) { return !was[r.employee_id]; })
                     .map(function (r) { return r.full_name; });
  return { ok: true, scanned_at: now, dutchie_active_people: b.rows.length,
           on_the_roster: b.rows.length - unknown.length,
           pending: unknown.length, new_since_last_scan: fresh,
           names: unknown.map(function (r) {
             return r.full_name + (r.home_store ? ' (' + r.home_store + ')' : ' (no store)');
           }),
           store_errors: b.errors };
}

/* The trigger's entry point. A plain global name because that is what ScriptApp binds to, and it
   does nothing but call the scan so the schedule and the work stay separable. */
function nightlyDutchieScan() {
  var out = dutchieNewHireScan_();
  Logger.log(JSON.stringify(out));
  /* THE SAME 5AM TRIGGER ALSO REFRESHES PERMIT EXPIRATION DATES FROM METRC (added 2026-10-12).
     It rides this handler rather than getting a trigger of its own, so there is no new schedule to
     install, authorize or forget. It runs AFTER the scan and cannot change what the scan returns:
     nightlyMetrcPermitSync_ never throws, and `out` below is the scan's answer alone — which is
     what install_triggers reads for its cron-path check. Unlike the scan, this one WRITES (one
     field, in Crew's own sheet); see the block above metrcPermitPlan_ for exactly what and why
     that is safe unattended. What it did is readable at ?action=metrc_health. */
  nightlyMetrcPermitSync_();
  /* AND THE PLAIN-TEXT PIN, ONCE A NIGHT, FOR HANDS IN THE SHEET (2026-10-13). Every write Crew makes
     pins the three columns first, so Crew's own writes never need this. It is here for the one case
     that used to be covered by accident, when every page load re-applied the pin: somebody clears a
     column's format in the workbook by hand and then TYPES into it before Crew next writes. This
     puts the format back within a day instead of within a page load. It cannot throw into the scan
     and cannot change what the scan returns; the workbook is reached the guarded way, as always. */
  try { crewSheetPrepare_(true); } catch (e) {}
  /* AND THE FULL PERMIT PUBLISH TO GX CORE (2026-10-30), every night whether or not anything changed:
     a no-change republish is free and it repairs a missed after-change run. Never throws. */
  try { publishPermitsNow_('nightly'); } catch (e2) {}
  return out;
}

/* Installs (or removes) the nightly schedule. Idempotent by construction — it clears its own
   handler first, so running it twice leaves ONE trigger rather than two firing an hour apart. */
function installNightlyScan_(p) {
  /* ScriptApp.newTrigger needs the script.scriptapp OAuth scope, which this project did not
     previously use. Apps Script detects scopes from the code, so the requirement appears the
     moment this ships — and a web app deployed as USER_DEPLOYING cannot grant itself a scope the
     owner has not consented to. Caught and NAMED rather than thrown, so the answer is "the owner
     has to authorize this once" instead of a stack trace from a 5am cron nobody is watching. */
  try {
    return installNightlyScanUnsafe_(p);
  } catch (e) {
    return { ok: false, needs_authorization: true,
             error: String((e && e.message) || e),
             fix: 'Open the Apps Script project and run installNightlyScan() once from the editor, ' +
                  'granting the trigger permission when prompted. Everything else keeps working.' };
  }
}

/** Editor-runnable wrapper, for the one-time authorization described above. */
function installNightlyScan() { return installNightlyScanUnsafe_({ enabled: 'yes' }); }

function installNightlyScanUnsafe_(p) {
  var on = String(p.enabled || 'yes') !== 'no';

  /* CAN THIS CONTEXT SEND MAIL? A trigger runs under the authority of whoever created it, so one
     created from the web app inherits the deployment's authorization and one created from the
     editor inherits the signed-in user's. Those differ here: the deployment has never been
     granted script.send_mail, the owner's account has.
     
     Which makes this route a footgun without the check below. Re-running it from the web app
     would delete a working, editor-created digest trigger and replace it with one that cannot
     send — silently, and not discovered until the following Monday. So when mail is unavailable
     the digest trigger is LEFT ALONE rather than reinstalled badly. */
  var canMail = true;
  try { MailApp.getRemainingDailyQuota(); } catch (e) { canMail = false; }

  var handlers = canMail ? ['nightlyDutchieScan', 'weeklyDigest', 'weeklyBackup', 'approvalEscalationSweep',
                            'storeIncentiveEmail']
                         : ['nightlyDutchieScan', 'weeklyBackup'];
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (handlers.indexOf(t.getHandlerFunction()) >= 0) { ScriptApp.deleteTrigger(t); removed++; }
  });
  if (!on) return { ok: true, enabled: false, removed: removed, touched: handlers };
  /* 5am store time: after the last shift's Dutchie writes have settled and before anyone opens
     Crew, so the queue is already right the first time somebody looks at it. */
  ScriptApp.newTrigger('nightlyDutchieScan').timeBased().atHour(5).everyDays(1)
    .inTimezone(STORE_TZ).create();
  /* Monday 07:00, an hour after the nightly scan has already filed anything new — so the digest
     reports the week including whoever turned up over the weekend, rather than racing it. */
  if (canMail) {
    ScriptApp.newTrigger('weeklyDigest').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY)
      .atHour(7).inTimezone(STORE_TZ).create();
  }
  /* Sunday 03:00 — the quietest hour of the week, and a day before the recap reports on it, so a
     failed Sunday copy is in Monday's email rather than discovered when somebody needs it. */
  ScriptApp.newTrigger('weeklyBackup').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY)
    .atHour(3).inTimezone(STORE_TZ).create();
  /* Every 15 minutes: a period waiting on the approver reaches the backup within 15 minutes of
     crossing BACKUP_AFTER_MS. Only mails, so only installed where mail works — same rule as the
     digest above. The sweep reads one small tab and is a no-op on almost every run. */
  if (canMail) {
    ScriptApp.newTrigger('approvalEscalationSweep').timeBased().everyMinutes(15).create();
    /* The store incentive email: Monday and Thursday 05:00. Which period it carries is decided by
       the email itself (storeEmailPeriod_), not by the schedule. Mails nobody until STORE_EMAIL_TO
       is set, and says so in its last-attempt record. */
    ScriptApp.newTrigger('storeIncentiveEmail').timeBased().onWeekDay(ScriptApp.WeekDay.MONDAY)
      .atHour(5).inTimezone(STORE_TZ).create();
    ScriptApp.newTrigger('storeIncentiveEmail').timeBased().onWeekDay(ScriptApp.WeekDay.THURSDAY)
      .atHour(5).inTimezone(STORE_TZ).create();
  }
  /* PROVE THE CRON PATH, NOW, WHILE SOMEBODY IS WATCHING.
   *
   * Installing a trigger and verifying the scan are two different claims, and the request that
   * installs proves only the second. A REQUEST carries its own secret; the 5am trigger carries
   * none and falls back to the GX_DEPLOY_SECRET script property. So "?action=new_hires works"
   * and "the nightly run works" are not the same sentence, and the difference surfaces at 5am
   * in front of nobody.
   *
   * This calls the trigger's exact entry point with no argument -- the same call the scheduler
   * will make -- so the answer arrives at install time instead of a week later. The scan writes
   * only its own pending tab and is safe to run on demand. A failure here does NOT unwind the
   * install: the trigger is correctly scheduled either way, and the fix is a property, not a
   * schedule. It is reported instead, named. */
  var dry = null;
  try {
    var r = nightlyDutchieScan();
    dry = (r && r.ok)
      ? 'OK — ran the real 5am call just now: ' + (r.dutchie_active_people || 0) + ' active in '
        + 'Dutchie, ' + (r.on_the_roster || 0) + ' already on the roster, '
        + ((r.new_since_last_scan || []).length) + ' new'
      : 'FAILING — the schedule is set, but the 5am call itself returns: '
        + ((r && r.error) || 'unknown') + '. Most likely GX_DEPLOY_SECRET is missing on this '
        + 'project; a request-driven scan can still pass its own secret and will look fine.';
  } catch (e) {
    dry = 'FAILING — the 5am call threw: ' + String((e && e.message) || e);
  }

  return { ok: true, enabled: true, replaced: removed,
           nightly_scan_hour: 5, timezone: STORE_TZ, cron_path_check: dry,
           backup_trigger: 'installed, SUNDAY 03:00',
           store_email_trigger: canMail ? 'installed, MONDAY and THURSDAY 05:00' : 'LEFT UNTOUCHED (no mail here)',
           digest_trigger: canMail ? 'installed, MONDAY 07:00' :
             'LEFT UNTOUCHED — this context cannot send mail, so reinstalling it here would ' +
             'replace a working trigger with one that fails silently. Run installNightlyScan() ' +
             'from the Apps Script editor instead.' };
}

// ─── Name matching (Dutchie / METRC / the roster) ───────────────────────────────
/*
 * Names drift between sources. The registry was seeded from Dutchie ("Skyler Poteet"); METRC or
 * the old HR sheet says "Poteet, Skylar". Keying purely on nameKey would append a SECOND row for
 * the same person, so every matcher here (the nightly Dutchie scan, the METRC checks) tries the
 * existing registry first — exact key, then a merge alias, then samePerson_ — and reuses whatever
 * employee_id is already there. The spreadsheet import that this section was written for is gone
 * (2026-10-19); the matching it established is what the rest still uses.
 */

/** Nicknames seen across Dutchie / METRC / the HR sheet. Explicit and reviewable, not guessed. */
var NICKNAMES = Object.assign(Object.create(null), { mike: 'michael', zach: 'zachary', chris: 'christopher', sam: 'samuel',
                  jon: 'jonathan', nick: 'nicholas', dan: 'daniel', matt: 'matthew',
                  jen: 'jennifer', tanner: 'taner', sky: 'skyler', skylar: 'skyler',
                  bob: 'robert', rob: 'robert', tom: 'thomas', tj: 'thomas',
                  drew: 'andrew' });
/* `drew` added 2026-09-02, for the same reason and by the same measure as `tj` below.
   ratio_('drew','andrew') is under the 0.8 first-name bar and neither is a prefix of the other, so
   samePerson_('Andrew Phillips', 'Drew Phillips') was FALSE — and Drew is the one person on the
   roster whose sources disagree most, because Dutchie prints the legal name while the board leads
   with the nickname. The visible cost was $2.25 of his SPIFF sitting in `unmatched` as "owed but
   not on this board" while he was on it the whole time. */
/* `tj` added 2026-08-27. ratio_('tj','thomas') is 0.25, far under the 0.8 first-name bar, so
   samePerson_('TJ Peterson', 'Thomas Peterson') was false and any source that prints the nickname
   -- which the incentive payout reports do, for all 27 of them -- could not reach the registry
   record by legal name alone.

   CORRECTION, same day: this comment first claimed the gap had CREATED a duplicate record for him.
   It had not. `thomas_peterson` and `tj_peterson` are a completed roster_merge -- a tombstone plus
   its survivor -- which is the arrangement that keeps an old employee_id resolving for Leaderboard
   and SPIFF joins. The reviewer who spotted it had merged them himself. An invented cause is worse
   than none: it is the spiff_payouts mistake in miniature, and someone would eventually have
   "fixed" a merge that was working correctly. The real fix for name-vs-nickname is matching
   display_name, which stampEmployeeIds_ and the importer now both do; this entry is still correct
   on its own terms and stays. */

function canonFirst_(f) {
  var x = String(f || '').toLowerCase().replace(/[^a-z]/g, '');
  return NICKNAMES[x] || x;
}
function ratio_(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  var m = 0, used = {};
  for (var i = 0; i < a.length; i++) {
    for (var j = 0; j < b.length; j++) {
      if (!used[j] && a[i] === b[j]) { used[j] = 1; m++; break; }
    }
  }
  return (2 * m) / (a.length + b.length);
}
function nameParts_(full) {
  var t = String(full || '').trim().split(/\s+/);
  return { first: t[0] || '', last: t.length > 1 ? t[t.length - 1] : '' };
}

/** Same human seen from two systems that disagree on spelling or nickname? */
function samePerson_(fullA, fullB) {
  var a = nameParts_(fullA), b = nameParts_(fullB);
  var af = canonFirst_(a.first), bf = canonFirst_(b.first);
  var al = String(a.last).toLowerCase().replace(/[^a-z]/g, '');
  var bl = String(b.last).toLowerCase().replace(/[^a-z]/g, '');
  if (!al || !bl) return false;
  var firstOk = af === bf || af.indexOf(bf.slice(0, 3)) === 0 || bf.indexOf(af.slice(0, 3)) === 0
                || ratio_(af, bf) >= 0.8;
  if (!firstOk) return false;
  return al === bl || al.indexOf(bl) >= 0 || bl.indexOf(al) >= 0 || ratio_(al, bl) >= 0.85;
}

/* ══ Incentive history — imported once, then never changed ═══════════════════════════════════════
 *
 * 27 pay periods of payout reports (2025-08-04 .. 2026-08-16) exported from the "Green Cross
 * Incentive Program" spreadsheet, which is what Leaderboard's dashboard was ported from. Sky,
 * 2026-08-26: "the SPIFFs change, and in the future the other benchmarks can change. historical
 * needs to be imported but not changed."
 *
 * That sentence is the whole design. A closed period is a RECORD OF WHAT WAS PAID, not an input to
 * a formula, so nothing here recomputes anything. It matters because the benchmarks have already
 * moved once and will again: the spreadsheet measured GROSS discount against a ~2.75% bar, the app
 * measures budtender-controlled DISCRETIONARY discount against 1.5%, and re-scoring a 2025 period
 * with 2026 thresholds would quietly restate what people took home. Leaderboard has this bug today
 * in miniature — its performance figures freeze but its thresholds do not, so editing the discount
 * goal re-scores every period already paid.
 *
 * WHAT AN IMPORTED ROW IS ALLOWED TO CARRY. Only what the document actually said. The oldest report
 * has no PAYROLL column, so payroll is EMPTY for that period rather than derived — the company /
 * vendor-funded split simply was not recorded, and a plausible guess is indistinguishable from a
 * fact once it is in a sheet.
 *
 * A PERSON WHO HAS LEFT STILL HAS HISTORY. employee_id is blank for the three people in these
 * reports who predate the roster, and pdf_name then carries the only record of who was paid. Same
 * arrangement as the EoM reign log, and for the same reason: a name that can no longer be looked
 * up is not a reason to drop the row. */
/* ══ THE PRACTICE PAY PERIOD ═════════════════════════════════════════════════════════════════════
 *
 * A pay period that behaves exactly like a real one — pick it, tick attendance, type a SPIFF
 * figure, send it for approval, approve it, file the PDF, export the CSV — and touches no real
 * pay at any point.
 *
 * WHY IT EXISTS. Two things needed it and neither could be had safely before. Changes to the
 * payroll path could only be verified against a real period, and the last step of that path is an
 * immutable write; and "rehearse the whole close with Mike, start to finish" is on the build order
 * directly below this, with no way to rehearse the ONE step that matters most. Approving a real
 * fortnight to see whether the button works pays people.
 *
 * THE ISOLATION IS THE TAB, NOT A FLAG. Every piece of incentive state — inputs, history, the
 * workflow row, the frozen scheme, the void log — is keyed on `pp_start`, so the temptation is to
 * give practice its own key and leave the rows where they are. That is one deleted filter away
 * from practice money in a real total, and `crew_incentive_history` is the tab somebody sums when
 * they want to know what the company paid. So a practice period writes to a PARALLEL TAB in every
 * case: `crew_incentive_history_practice`, `crew_incentive_inputs_practice`, and so on. A reader
 * that does not know practice exists cannot see it — which is every reader that matters, including
 * `historyPeriods_()`, the Capstone export, the digest and the payout backfill.
 *
 * ONE FUNCTION DECIDES. `incTab_(BASE, pp)` is the only place the suffix is written, so a caller
 * cannot forget it in one branch and remember it in another. Pass the STORAGE key, always.
 *
 * THE STORAGE KEY AND THE PERFORMANCE WINDOW ARE DIFFERENT THINGS, and confusing them is the one
 * bug this feature can have that moves real money. `practice-2026-08-17` is where the rows go;
 * `2026-08-17` is the fortnight Leaderboard/GX Core is asked about, because a practice period is a
 * real window's numbers wearing a different key — that is what makes it a rehearsal rather than a
 * toy. So: fetch and score against `practiceSource_(pp)`, store against `pp`. Every call that has
 * to tell them apart is commented at the call site, and `tests/practice_period_test.js` pins the
 * separation both ways.
 *
 * WHY A REAL WINDOW'S REAL PEOPLE. Fake staff and invented figures would rehearse nothing: the
 * close is a judgement about whether the numbers look right, and nobody can make that judgement
 * about names they do not recognize. The practice period mirrors the last COMPLETED fortnight by
 * default (`cfg.crewPracticePeriod` pins a different one) — precisely the period Mike would be
 * closing — so the rehearsal and the real thing differ in exactly one respect: where the rows land.
 */
var PRACTICE_PREFIX = 'practice-';

/* STRICT, and strict on purpose. Anything that merely STARTS with the word would let a real
   pp_start be talked into the practice tabs by a crafted parameter — and, far likelier, would send
   a typo somewhere silent instead of failing. A practice key is the prefix plus a real date, or it
   is not one. */
function isPracticePeriod_(pp) { return /^practice-\d{4}-\d{2}-\d{2}$/.test(String(pp || '')); }

/* The real fortnight whose performance this rehearses. '' for anything that is not a practice key,
   so a caller that forgets the guard gets an empty window and an obvious failure rather than a
   quiet fetch of the wrong period. */
function practiceSource_(pp) {
  return isPracticePeriod_(pp) ? String(pp).slice(PRACTICE_PREFIX.length) : '';
}
function practiceKeyFor_(srcStart) { return PRACTICE_PREFIX + String(srcStart || ''); }

/* THE ONLY PLACE THE SUFFIX IS WRITTEN. Give it the storage key. */
function incTab_(base, pp) { return isPracticePeriod_(pp) ? base + '_practice' : base; }

/* What the SCREEN needs to say so nobody can mistake this for payroll. The dates are the real
   fortnight's, because the whole rehearsal is about those numbers; `label` is what the period
   picker and the print filename read, and it carries the word rather than relying on a color a
   grayscale printout will not have. */
function practiceInfo_(pp, srcEnd) {
  var src = practiceSource_(pp);
  return { source_start: src, source_end: String(srcEnd || ''),
           label: 'PRACTICE',
           note: 'A rehearsal of ' + src + '. Nothing here reaches payroll, the payout archive or '
               + 'any real record — every row is written to a separate practice tab.' };
}

/* Which real fortnight the practice period mirrors: the most recent COMPLETED one, unless Sky has
   pinned another in GX Core kv. Deliberately not the running period — a period still collecting
   sales moves under you mid-rehearsal, and the close is a thing you do to a fortnight that has
   ENDED. A failed kv read is not an error here; it just means the default. */
/* `cal`, when the SCREEN passes it, is the calendar it already worked out this request
   (computedPeriods_() with no limit). It is only ever read for its first completed fortnight, and a
   longer list has the same first entries as a shorter one, so the answer is the one
   computedPeriods_(2) gives — without asking GX Core for the anchor and the length again. Every
   other caller passes nothing and reads them itself, as before. */
function practiceSourceStart_(cal) {
  var pinned = '';
  try { pinned = String(GXCore.getKv('cfg.crewPracticePeriod') || ''); } catch (e) {}
  if (/^\d{4}-\d{2}-\d{2}$/.test(pinned)) return pinned;
  var computed = Array.isArray(cal) ? cal : computedPeriods_(2);
  for (var i = 0; i < computed.length; i++) if (!computed[i].current) return computed[i].start;
  return '';
}

var HISTORY_TAB = 'crew_incentive_history';
var HISTORY_HEADERS = ['pp_start', 'pp_end', 'section', 'employee_id', 'pdf_name', 'store_label',
                       'store_id', 'txn', 'sales', 'discount_pct', 'aov', 'spiff', 'bonus',
                       'per_hour', 'payroll', 'source_file', 'format', 'imported_at',
                       /* APPENDED 2026-09-02, and appended for a positional reason as much as the
                          usual one: incentiveUnapprove_ reads payroll as all[i][14], so anything
                          inserted rather than appended silently re-points it at another column.
                          `payroll` stays what was PAID. computed_payroll is what the math said at
                          the moment of approval, and override_note is why they differ — so a
                          frozen period carries its own explanation instead of needing one. Blank on
                          every row written before today, which reads correctly as "not overridden".
                          The lesson is Levy's: this record has to survive being read a year later
                          by somebody who does not know what moved. */
                       'computed_payroll', 'override_note'];

/* Store labels in the reports are a year old and several no longer exist under those names —
 * "Hillsboro" is Baseline now, "Portland Road" is portland-rd. GXCore.resolveStore() already knows
 * the aliases and the Rd/Road fold (v201+), so this asks it rather than carrying a local table that
 * would diverge the first time a store is renamed. CLAUDE.md: never hardcode stores.
 * An unresolvable label is left blank and REPORTED, never guessed. */
function historyStoreId_(label) {
  if (!label) return '';
  try {
    var row = GXCore.resolveStore(String(label));
    return (row && (row.store_id || row.id)) || '';
  } catch (e) { return ''; }
}

/* sheetOf_ writes headers only when it CREATES the tab, so a column added to HISTORY_HEADERS later
   would never reach a sheet that already exists — reads would then map by index onto a short row.
   This appends what is missing, and only ever appends: readTab_ pairs headers to columns by
   POSITION, so reordering HISTORY_HEADERS would silently re-attribute every figure in the tab. */
/* `pp` selects the tab, nothing else — omit it and you get the real one, which is what the import
   path wants and what every caller written before practice existed already passes (nothing). */
function historySheet_(pp) {
  var sh = sheetOf_(incTab_(HISTORY_TAB, pp), HISTORY_HEADERS);
  var width = Math.max(1, sh.getLastColumn());
  var have = sh.getRange(1, 1, 1, width).getValues()[0].map(function (h) { return String(h).trim(); });
  var missing = HISTORY_HEADERS.filter(function (h) { return have.indexOf(h) < 0; });
  if (missing.length) {
    sh.getRange(1, have.length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
  }
  return sh;
}

/** Which pay periods are already imported. Read once; the import checks against it. */
/* `pp` selects the tab. Called with nothing — which is every caller that enumerates what the
   company has actually closed — it reads the REAL history and practice is invisible to it. Called
   with a key, it answers "is THIS period already a frozen record", which is the question the
   approve/send/save guards ask and the only one that has to know about practice. */
function historyPeriods_(pp, rows) {
  var seen = Object.create(null);
  /* `rows` lets a caller that already holds the REAL history tab hand it in (getIncentive_, which
     needs the same rows for historyBand_). Only ever the real tab: a practice key reads its own. */
  (rows && !pp ? rows : readTab_(incTab_(HISTORY_TAB, pp), HISTORY_HEADERS)).forEach(function (r) {
    if (!r.pp_start) return;
    var e = seen[r.pp_start] || (seen[r.pp_start] = { pp_start: r.pp_start, pp_end: r.pp_end,
                                                      rows: 0, bonus: 0, imported_at: r.imported_at,
                                                      format: r.format, performance: 0, spiff: 0,
                                                      spiff_recorded: false });
    e.rows++;
    e.bonus += Number(r.bonus || 0) || 0;
    /* PERFORMANCE = what the company paid, SPIFF = what vendors funded; the two add up to what the
       person took home. `payroll` is the recorded figure — an override included, so Levy's $25 on
       2026-08-17 counts as $25 and not the $0 her `bonus` column still carries.
       A BLANK payroll is "not recorded", not $0: the oldest report (2025-08-04) has no payroll
       column at all, and reading it as zero would erase a whole fortnight of real bonuses. There
       the bonus is what was recorded, minus any SPIFF the row does state (none, on that report). */
    var spiff = r.spiff === '' ? 0 : (Number(r.spiff) || 0);
    if (r.spiff !== '') e.spiff_recorded = true;
    e.spiff += spiff;
    e.performance += r.payroll !== '' ? (Number(r.payroll) || 0)
                                      : (Number(r.bonus || 0) || 0) - spiff;
  });
  return Object.keys(seen).sort().map(function (k) {
    seen[k].bonus = Math.round(seen[k].bonus * 100) / 100;
    seen[k].performance = Math.round(seen[k].performance * 100) / 100;
    seen[k].spiff = Math.round(seen[k].spiff * 100) / 100;
    return seen[k];
  });
}

/* Running totals across every APPROVED pay period — the Incentive tab's to-date tiles (Sky,
   2026-09-14: "break out performance bonus, spiff and total incentives").
   Takes `historyPeriods_()`'s answer rather than reading again: the caller already holds it, and it
   is the REAL history tab, so a practice rehearsal can never inflate what the company paid.
   Frozen rows only — a closed period is never recomputed, and the running one is not in here until
   somebody approves it. `spiff_unrecorded` names the periods whose report had no SPIFF column, so
   the tile can say its figure starts later instead of implying those fortnights paid none. */
function incentiveToDate_(imported) {
  var out = { periods: 0, first_start: '', last_end: '', performance: 0, spiff: 0, total: 0,
              spiff_unrecorded: [] };
  (imported || []).forEach(function (h) {
    out.periods++;
    if (!out.first_start || h.pp_start < out.first_start) out.first_start = h.pp_start;
    if (!out.last_end || h.pp_end > out.last_end) out.last_end = h.pp_end;
    out.performance += Number(h.performance) || 0;
    out.spiff += Number(h.spiff) || 0;
    if (!h.spiff_recorded) out.spiff_unrecorded.push(h.pp_start);
  });
  out.performance = Math.round(out.performance * 100) / 100;
  out.spiff = Math.round(out.spiff * 100) / 100;
  out.total = Math.round((out.performance + out.spiff) * 100) / 100;
  return out;
}

/**
 * Import parsed payout periods. Deploy-secret only, POST — the payload is a year of rows and does
 * not fit in a query string.
 *
 * body: { periods: [ { pp_start, pp_end, format, admin, managers[], budtenders[] } ],
 *         names:   { "<pdf name>": "<employee_id>" } }   // from tools/match_incentive_names.py
 *
 * REFUSES TO TOUCH A PERIOD IT HAS ALREADY IMPORTED. Not a convenience — it is the guarantee. A
 * re-run with a re-parsed file, or a second operator running the same command, must not be able to
 * restate a paid figure. The only way past it is mode=replace WITH confirm=yes, which exists for
 * one case: a parse was wrong and the row is worse than nothing. That combination is deliberately
 * awkward to type by accident and says what it deleted.
 *
 * Dry by default, like hr_import — confirm=yes writes.
 */
function incentiveImport_(p, body) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var periods = (body && body.periods) || [];
  if (!periods.length) return { ok: false, error: 'no periods in payload' };
  var names = (body && body.names) || {};
  var dry = String(p.confirm || '') !== 'yes';
  var replace = String(p.mode || '') === 'replace';

  var already = Object.create(null);
  historyPeriods_().forEach(function (h) { already[h.pp_start] = h; });

  var rows = [], skipped = [], replaced = [], unresolvedNames = {}, unresolvedStores = {};
  var now = new Date().toISOString();

  periods.forEach(function (per) {
    var start = String(per.pp_start || '');
    if (!start) return;
    if (already[start]) {
      if (!replace) { skipped.push(start); return; }        // the default, and the point
      replaced.push(start);
    }
    var fmt = String(per.format || '');
    function add(section, r) {
      if (!r || !r.name) return;
      var pdfName = String(r.name).trim();
      var empId = names[pdfName] || '';
      if (!empId) unresolvedNames[pdfName] = (unresolvedNames[pdfName] || 0) + 1;
      var label = String(r.store_label || '');
      var storeId = historyStoreId_(label);
      if (label && !storeId) unresolvedStores[label] = (unresolvedStores[label] || 0) + 1;
      /* Dates are TEXT and every figure is written as a NUMBER except the ones the document did
         not state, which stay EMPTY — '' and 0 are different claims about a pay period, and only
         one of them is true for the report with no payroll column. */
      rows.push([start, String(per.pp_end || ''), section, empId, pdfName, label, storeId,
                 r.txn == null ? '' : r.txn, r.sales == null ? '' : r.sales,
                 r.discount_pct == null ? '' : r.discount_pct, r.aov == null ? '' : r.aov,
                 r.spiff == null ? '' : r.spiff, r.bonus == null ? '' : r.bonus,
                 r.per_hour == null ? '' : r.per_hour, r.payroll == null ? '' : r.payroll,
                 String(per.file || ''), fmt, now]);
    }
    (per.budtenders || []).forEach(function (r) { add('budtender', r); });
    (per.managers || []).forEach(function (r) { add('manager', r); });
    if (per.admin) add('admin', per.admin);
  });

  var summary = {
    ok: true, dry_run: dry, periods_in_payload: periods.length,
    periods_to_write: periods.length - skipped.length,
    rows: rows.length, skipped_already_imported: skipped, replaced: replaced,
    unresolved_names: unresolvedNames, unresolved_stores: unresolvedStores,
    bonus_total: Math.round(rows.reduce(function (a, r) { return a + (Number(r[12]) || 0); }, 0) * 100) / 100
  };
  if (dry) { summary.note = 'dry run — nothing written. Re-send with confirm=yes.'; return summary; }
  if (!rows.length) { summary.note = 'nothing new to import'; return summary; }

  var sh = historySheet_();
  if (replaced.length) {
    /* Delete bottom-up: deleting a row shifts every row beneath it, so top-down deletion walks off
       its own indices and removes the wrong rows — on payout history. */
    var all = sh.getDataRange().getValues();
    for (var i = all.length - 1; i >= 1; i--) {
      if (replaced.indexOf(String(all[i][0])) >= 0) sh.deleteRow(i + 1);
    }
  }
  sh.getRange(sh.getLastRow() + 1, 1, rows.length, HISTORY_HEADERS.length).setValues(rows);
  /* employee_number-style leading zeros are not in play here, but pp_start/pp_end are DATES AS TEXT
     and Sheets will happily coerce them into Date objects on the next edit, shifting them a day on
     a timezone mismatch. Pin the two date columns to plain text. */
  sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 2).setNumberFormat('@');
  summary.written = rows.length;
  return summary;
}

/**
 * Attach imported history to a person, WITHOUT touching a single figure.
 *   ?action=incentive_relink&pdf_name=TJ%20Peterson&employee_id=thomas_peterson&confirm=yes
 *
 * WHY THIS EXISTS SEPARATELY FROM mode=replace
 * Immutability here is about the MONEY, not about who the money is attached to. Those come apart
 * constantly: Thomas Peterson currently holds two GX Core records (tj_peterson and
 * thomas_peterson) and once they are merged his 27 periods need to point at the survivor. People
 * also get renamed, and three people in these reports predate the roster entirely — if any of them
 * is ever added back, their history should find them.
 *
 * Doing that through mode=replace would mean deleting a year of paid figures and rewriting them
 * from a re-parse, which is exactly the operation this whole design exists to prevent, for a change
 * that is not about the figures at all. So this writes ONE column and cannot write any other: it
 * reads each matching row, sets employee_id, and puts the row back with every money cell byte-for-
 * byte as it found it. A relink that silently altered a payout would be worse than the duplicate
 * it was fixing.
 *
 * Matches on pdf_name — the name as the report printed it — because that is the only handle these
 * rows have when employee_id is blank, which is the case this is for.
 */
function incentiveRelink_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var pdfName = String(p.pdf_name || '').trim();
  var empId   = String(p.employee_id || '').trim();
  if (!pdfName) return { ok: false, error: 'pdf_name required' };
  var dry = String(p.confirm || '') !== 'yes';

  var sh = historySheet_();
  var last = sh.getLastRow();
  if (last < 2) return { ok: false, error: 'no imported history' };
  var NAME_COL = HISTORY_HEADERS.indexOf('pdf_name') + 1;
  var ID_COL   = HISTORY_HEADERS.indexOf('employee_id') + 1;

  var names = sh.getRange(2, NAME_COL, last - 1, 1).getValues();
  var ids   = sh.getRange(2, ID_COL,   last - 1, 1).getValues();
  var hits = [], was = Object.create(null);
  for (var i = 0; i < names.length; i++) {
    if (String(names[i][0]).trim() !== pdfName) continue;
    hits.push(i + 2);
    var cur = String(ids[i][0] || '(blank)');
    was[cur] = (was[cur] || 0) + 1;
  }
  if (!hits.length) return { ok: false, error: 'no history rows for pdf_name ' + pdfName };

  var out = { ok: true, dry_run: dry, pdf_name: pdfName, employee_id: empId,
              rows: hits.length, currently: was };
  if (dry) { out.note = 'dry run — nothing written. Re-send with confirm=yes.'; return out; }

  /* One column, one cell at a time. Writing the whole row back — even "unchanged" — is how a
     rounded or re-serialized figure gets in, and these are numbers that paid people. */
  hits.forEach(function (rowNum) { sh.getRange(rowNum, ID_COL).setValue(empId); });
  out.written = hits.length;
  return out;
}

/** Read imported history back: ?action=incentive_history[&pp_start=YYYY-MM-DD]. */
/* `have` IS A FUNCTION ARGUMENT, NEVER A REQUEST PARAMETER — the same guard as getIncentive_'s
   `preAuth`. The router calls incentiveHistory_(p) with one argument, so no URL can supply it; the
   one caller that does is getIncentive_, painting the closed-period SCREEN, and it hands over two
   things it already paid for (2026-10-13):

     have.rows   the history tab it read a moment ago, in this same execution — so the closed screen
                 reads that tab once instead of twice. Same rows, same instant; nothing is cached.
     the registry list, from the screen's existing 10-minute cache (CORE_EMP_CACHE_KEY) rather than
                 a second GXCore.getEmployees() — the list the live screen has used since 2026-09-30.

   It is honored only when it carries `__screen === true` AND an array of rows. Anything else — the
   deploy-secret route, tooling, a future caller that forgets — reads the tab and the registry
   itself, fresh, exactly as before. THE WRITE PATHS NEVER COME THROUGH HERE WITH IT: approve, send,
   reopen and the PDF backfill read their own rows and must keep doing so.

   WHAT THE CACHED LIST CAN GET WRONG, stated so nobody is surprised by it: `full_name` on a closed
   period (the legal name the Capstone export prints) can be up to ROSTER_CACHE_TTL old when a name
   is changed OUTSIDE Crew, in the Command Center. Every Crew write busts the cache. No figure comes
   from this list — only that name. */
function incentiveHistory_(p, have) {
  /* getIncentive_ calls this after its own requireCrew_ gate, so an internal call skips the
     secret check rather than the engine having to hold its own secret to talk to itself.

     STRICTLY `=== true`, AND THAT IS THE WHOLE GUARD. `p` is `e.parameter`, so every key here can
     be set by whoever builds the URL — `?action=incentive_history&__internal=1` reached this as a
     truthy STRING and walked straight past the secret, returning every name, sales figure and
     payout amount in a closed period to anyone holding the /exec link. Verified live and fixed
     2026-08-31. A query parameter is always a string, so comparing against the boolean the one
     real caller passes closes it exactly; `!p.__internal` did not. Any future internal-call flag
     needs the same treatment — truthiness is not an authentication check. */
  if (p.__internal !== true && !deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var want = String(p.pp_start || '');
  if (!want) return { ok: true, periods: historyPeriods_() };
  var fromScreen = !!(have && have.__screen === true && Array.isArray(have.rows));
  var rows = (fromScreen ? have.rows : readTab_(incTab_(HISTORY_TAB, want), HISTORY_HEADERS))
    .filter(function (r) { return r.pp_start === want; });
  if (!rows.length) return { ok: false, error: 'no imported history for ' + want };
  /* Imported rows store the name the REPORT printed, which is what the document said and what the
     screen shows. The export needs the legal name, so the registry is joined in here rather than
     the history tab carrying a copy that would go stale the next time somebody is renamed. */
  var legalById = Object.create(null), midById = Object.create(null);
  try {
    /* The SCREEN may read the cached registry list; every other caller reads it live. A miss, an
       empty or unreadable cache all fall through to the live read (coreEmployeesCached_ returns
       null), and only a non-empty live read is cached — the rule stampEmployeeIds_ already follows. */
    var emps = fromScreen ? coreEmployeesCached_() : null;
    if (!emps) {
      emps = GXCore.getEmployees() || [];
      if (fromScreen) coreEmployeesCachePut_(emps);
    }
    emps.forEach(function (e) {
      if (e.employee_id) legalById[String(e.employee_id)] = String(e.full_name || '');
    });
  } catch (e) {}
  /* middle_initial is a CREW attribute, not part of GX Core's identity slice, so it comes from
     this app's own attribute tab rather than the registry read above. */
  try {
    var attrs = readAttrs_();
    Object.keys(attrs).forEach(function (id) {
      midById[id] = String(attrs[id].middle_initial || '');
    });
  } catch (e) {}

  function group(section) {
    return rows.filter(function (r) { return r.section === section; }).map(function (r) {
      var o = {};
      HISTORY_HEADERS.forEach(function (h) {
        o[h] = (h === 'txn' || h === 'sales' || h === 'discount_pct' || h === 'aov' ||
                h === 'spiff' || h === 'bonus' || h === 'per_hour' || h === 'payroll' ||
                h === 'computed_payroll')
               ? (r[h] === '' ? null : Number(r[h])) : r[h];
      });
      o.full_name = legalById[String(r.employee_id || '')] || '';
      o.middle_initial = midById[String(r.employee_id || '')] || '';
      return o;
    });
  }
  /* null for the 27 imported periods — nobody recorded their thresholds, and inventing them would
     be a fabrication dressed as history. The screen marks no targets when it is absent. */
  var out = { ok: true, pp_start: want, pp_end: rows[0].pp_end, format: rows[0].format,
           imported_at: rows[0].imported_at, source: 'imported',
           thresholds: schemeFor_(want),
           admin: group('admin')[0] || null, managers: group('manager'), budtenders: group('budtender') };
  /* The store goals, from their own tab — display only, and a failed read costs the two columns
     rather than the period. See the header on GOALS_TAB. */
  try { attachGoals_(out, goalsFor_(want)); } catch (eGoals) {}
  return out;
}

/* ══ Incentive, live side ════════════════════════════════════════════════════════════════════════
 *
 * A pay period is served from one of two places and the answer says which:
 *
 *   imported  a closed period from the payout PDFs (2025-08-04 .. 2026-08-16). Figures as paid.
 *             Nothing is computed and nothing is editable — see the header on crew_incentive_history.
 *   live      GX Core's incentive_perf slice plus Crew's own inputs. The bonus MATH runs in the
 *             browser (crew.js calcBud/calcMgr/calcAdmin) so an attendance or SPIFF edit re-scores
 *             immediately, which is the behavior the Leaderboard dashboard had and staff expect.
 *
 * THE SPLIT THAT SURVIVES THE MOVE. Leaderboard stays the PERFORMANCE engine — Dutchie ingest,
 * aggregateTransactions_, the discretionary-discount classification, and the frozen closed-period
 * snapshots. GX Crew is the PAYOUT app — the math, the inputs, the thresholds and the Capstone
 * export. Sky's own sentence: SPIFF sets the goals, LB tracks the performance, Crew reads it.
 *
 * The hop to Leaderboard was app-to-app and temporary. GX Core took the per-employee slice over
 * (flag flipped 2026-09-01) and the Leaderboard path was deleted 2026-09-14 — see fetchLivePerf_.
 * Leaderboard's ingest still exists; Crew simply no longer reads it for pay. */
var INPUTS_TAB = 'crew_incentive_inputs';
var INPUTS_HEADERS = ['pp_start', 'employee_id', 'att', 'spiff', 'hours', 'updated_at', 'updated_by',
                      /* APPENDED 2026-09-02. THE ONE FIELD ON THIS TAB THAT IS NOT AN INPUT TO THE
                         MATH — it is an answer that OVERRULES the math.
                         Everything else here feeds a calculation: attendance earns a bonus, spiff is
                         vendor money, hours divide $/hr. This says "the computed figure is wrong for
                         this person and the company paid THIS instead", which is a different kind of
                         claim and needs a different kind of evidence — hence the note beside it,
                         required and never optional.
                         WHY IT HAD TO EXIST: reopening a paid period recomputes it against today's
                         thresholds, so a person who cleared a bar by a hundredth of a percent in
                         August can stop having cleared it in September. Levy Nelson was paid $25 on
                         a 1.00% discount; the same fortnight now reads 1.04% and computes $0. Break
                         glass could reopen her period and still could not record what she was
                         actually paid — the reopen was half a tool without this. */
                      'payroll_override', 'override_note'];

/* `hours` is here BEFORE anything fills it, on purpose. The dashboard's $/hr column divides by a
 * flat thresholds.hoursPerPeriod (80) for everybody — fine as a uniform yardstick, which is what
 * Sky confirmed it is, but wrong for anyone who did not work a full fortnight. "connect to
 * SwipeClock" is already on the build order, and when it lands it fills THIS column: a blank means
 * "use the flat figure", so $/hr becomes true per-person the day the clock connects, with no
 * schema migration and no recompute of any period already closed. */
function inputsFor_(ppStart) {
  var out = Object.create(null);
  readTab_(incTab_(INPUTS_TAB, ppStart), INPUTS_HEADERS).forEach(function (r) {
    if (r.pp_start !== ppStart || !r.employee_id) return;
    /* A BLANK SPIFF CELL IS NOT A ZERO. `null` means "nobody typed anything", which is what lets
       the measured figure from SPIFF's progress cache stand; a real 0 is Mike deliberately zeroing
       a miss and must beat it. Collapsing the two here is what broke both halves of this column:
       ticking ATTENDANCE creates the row with spiff still empty, so every person with a tick was
       sent `spiff: 0`, the browser read that as a deliberate override, and the measured amount
       never showed. Same shape as `hours` directly below, for the same reason. */
    out[r.employee_id] = { att: isTruthyFlag_(r.att),
                           spiff: (r.spiff === '' || r.spiff == null) ? null : (Number(r.spiff) || 0),
                           hours: r.hours === '' ? null : (Number(r.hours) || null),
                           /* Same null-is-not-zero rule as spiff and hours, and it matters most
                              here: an override of $0 is somebody saying "this person was paid
                              nothing", which is a real and different answer from "nobody has
                              overridden this". */
                           payrollOverride: (r.payroll_override === '' || r.payroll_override == null)
                                            ? null : (Number(r.payroll_override) || 0),
                           overrideNote: String(r.override_note || '') };
  });
  return out;
}

/* ─── LIVE PERFORMANCE COMES FROM GX CORE, AND ONLY FROM GX CORE (2026-09-14) ──────────────────────
 *
 * This used to read Leaderboard's ?action=incentiveperf, app-to-app, behind a kv flag
 * (`cfg.incentiveEngine`) that was flipped to `gxcore` on 2026-09-01. Leaderboard is retiring that
 * engine, so the flag, the Leaderboard branch and the side-by-side `incentive_compare` tool are gone
 * (Sky, 2026-09-14). The flag is no longer read; leaving it set in kv does nothing.
 *
 * THE FALLBACK WAS THE DANGEROUS PART, not the dead code. `incentiveEngine_` answered `leaderboard`
 * whenever the flag was blank OR its read threw — so a GX Core kv hiccup would have silently scored a
 * live period on a DIFFERENT engine (voids, returns and store keys all differ) rather than failing.
 * There is now one source: if GX Core cannot answer, the screen and both write paths say so.
 *
 * What the independent check is now: Dutchie's closing report per store (`storeTotals_`), the
 * scheme ceilings and the history band — see "What independently checks these figures". The
 * compare tool had already stopped being one; it answered "do two engines agree", a known no.
 * ------------------------------------------------------------------------------------------------ */
/* GX Core's incentive_perf, mapped into the shape this engine already consumes. The mapping is the
   whole risk surface, so it is explicit rather than a spread: a renamed field that silently arrives
   as undefined reads downstream as a zero, and a zero here is somebody's bonus. */
/* THE SCREEN MAY READ GX Core's SNAPSHOT (Sky, 2026-09-15). `GXCore.incentivePerf` is GX Core's
   in-process door: the same payload the route returns, pre-computed by its warmer (the running and
   just-ended periods, every 5 minutes from 06:00 to 20:00 Pacific), read in well under a second
   instead of 2-19s over HTTP.
   Only the SCREEN passes { snapshot: true }. Approval and the send preview never do — they freeze and
   email figures, and GX Core's own note on that door says both must compute live from ONE source.

   HOW OLD IS ACCEPTABLE:
   - the RUNNING period: up to SNAPSHOT_OPEN_MAX_MIN, which is Sky's number — "up to 15 min old is
     fine" for a fortnight nobody can approve yet, set at 20 for slack. GX Core's warmer rebuilds
     every 5 minutes, 06:00-20:00 Pacific, and calls a snapshot fresh for 7, so in those hours an
     answer is normally well inside the limit. The limit is not tightened to match the warmer: a
     rebuild that runs late or fails should cost a slower screen (the HTTP route), not a refusal
     the moment one refresh is missed. Outside those hours the snapshot ages past 20 and the screen
     takes the HTTP route.
   - an ENDED period: only what GX Core itself calls fresh (`stale === false`) — its own cache
     policy, the same one the HTTP route answers from. No looser than before.
   Anything else — no door on this pin, a refusal, missing/incomplete/corrupt, too old — falls through
   to the HTTP route exactly as before, and `snapshot_skip` says why. A slow screen is recoverable; a
   screen quietly showing an hour-old fortnight is not. */
var SNAPSHOT_OPEN_MAX_MIN = 20;

function perfScreenArmedTake_() {
  /* May THIS call use the screen's short copy of the door's answer? Read once and cleared, so the
     answer is good for exactly one call to perfFromSnapshot_. See the block below. */
  var armed = (_perfScreenArmed_ === true);
  _perfScreenArmed_ = false;
  return armed;
}

/* (Corrected in place: the block above SNAPSHOT_OPEN_MAX_MIN said the warmer ran every 15 minutes;
   it is 5. The two suites that compare that stretch now compare code only, so comments can be fixed.)

   ─── THE SCREEN KEEPS THE DOOR'S ANSWER FOR FIVE MINUTES (2026-10-13) ───────────────────────────

   WHY. `perf_fetch` was the largest stage left on the incentive screen: 0.9-2.5s on every one of
   eleven live loads, all `perf_source=snapshot`. Nothing was being recomputed. The time is the door
   itself — GX Core's library, running inside Crew, opening GX Core's workbook and reading its whole
   `incentive_snapshots` tab. GX Core's warmer fills GX Core's script cache, and a script cache is
   per script, so a library call made from Crew never sees it. Crew has to keep its own.

   WHAT IS KEPT. The door's answer exactly as it arrived, and the moment it arrived. Nothing Crew
   derives from it: the mapping, the registry stamp, the floater fold, the scheme, SPIFF, the inputs
   and the payroll overrides all still run fresh on every load, on top of it.

   THE AGE IS NEVER RESET. A copy read back is as old as the door said it was PLUS the time it has
   sat here, rounded UP to the minute, and the freshness rule is run again on that figure — the same
   rule, in perfSnapshotRefusal_, that judged it when it arrived. A copy that no longer passes is
   not used and the door is asked. The screen's "sales as of N min ago" shows that same figure.

   WHAT IS NEVER KEPT. A refusal, an error, a door that threw, a stale answer, an answer with no
   age, an answer for a different period than was asked for, an in-process answer (it carries no
   age, so its age could not be re-judged), an ended period with no `max_age_minutes` (same reason),
   an answer to "the current period" that is not a running period containing today, and anything
   too large for one cache entry. Each of those asks the door next time, as before.

   KEYED ON THE PERIOD ASKED FOR, and nothing else, because that is the door's only argument. A
   practice period asks for the real fortnight it mirrors, so the two share one entry — they are
   the same question.

   A LOAD THAT NAMES NO PERIOD IS KEPT TOO, UNDER TODAY'S DATE (v1.420). That is the first open
   of the tab once the last fortnight is approved — the commonest load there is — and the first cut
   of this left it out, because "the current period" is a different question after midnight on the
   last day. Measured live on v1.419: `perf_cache=skip` on every such load, 987-1928ms each. So:
     - THE DOOR IS STILL ASKED WITH NO PERIOD, exactly as before. Crew does not work out which
       fortnight is running and ask for it by date; that would be a different question, answered
       from Crew's calendar instead of GX Core's.
     - THE KEY IS `current@` + TODAY'S LOS ANGELES DAY (perfScreenToday_), so after midnight it is
       a different key and the door is asked. A dated load and a no-period load never share an
       entry, even when they turn out to name the same fortnight.
     - ONLY A RUNNING PERIOD THAT CONTAINS TODAY is kept or served there (perfScreenPeriodOk_):
       `payPeriod.current` exactly true, a plain-date start not after today, and an end — when the
       answer states one — not before today. Anything else asks the door, every time.

   A DAY IS LOS ANGELES, NEVER toISOString() — that returns tomorrow from 17:00 Pacific.

   WHO MAY READ IT: getIncentive_ called by the ROUTER, and nobody else. Two locks, not one.
     1. perfFromSnapshot_ is reached only when a caller passes { snapshot: true }, and only the
        screen does. Approve and send call perfForWrite_ bare and never get here.
     2. `_perfScreenArmed_` — set true by getIncentive_ on the line before its fetch, read once and
        cleared here, cleared again after the fetch and at the top of every request. A future edit
        that hands { snapshot: true } to a write path would reach the door, and STILL not this copy.
   The scheduled store email calls getIncentive_ too, and is deliberately NOT armed: it is a copy of
   people's pay that leaves the app, nobody is waiting on it, and it asks the door every time.

   THE BUST. bustPerfScreenCache_ runs on every Crew write that could change what GX Core computes
   next: the two comp settings (gxSetKvViaWeb_) and every roster/identity write (it rides
   bustRosterCache_). After one of those the next load asks the door, exactly as it did before this
   existed. It is a timestamp, not a delete, because the entries are per period and a bust cannot
   know which exist. A bust the cache refuses is lost; the copy then lives out its five minutes.

   A CACHE THAT IS DOWN COSTS SPEED AND NOTHING ELSE. Every read and write here is swallowed.
   Pinned by tests/perf_screen_cache_test.js; scripts/prove-perf-screen-cache-red.js is its proof. */
var PERF_SCREEN_CACHE_S = 300;                 // 5 min. Worst case on screen: the door's 7 + these 5.
var PERF_SCREEN_CACHE_PREFIX = 'crew:perf_screen:v1:';
var PERF_SCREEN_BUST_KEY = 'crew:perf_screen:busted_at';
var PERF_SCREEN_BUST_S = 21600;                // far longer than any entry it has to outlive
var PERF_SCREEN_MAX_BODY = 95000;              // CacheService refuses a value past 100KB
var _perfScreenArmed_ = false;

/* Today as a Los Angeles calendar day, as text — or '' if it cannot be had, which keeps nothing. */
function perfScreenToday_() {
  try {
    var day = String(Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd'));
    return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : '';
  } catch (e) { return ''; }
}

/* The cache key for one question to the door. A plain calendar day is that pay period's entry; no
   period at all is "the current one, as asked today"; anything else is '' — "do not keep this". */
function perfScreenKey_(ppStart) {
  var pp = String(ppStart == null ? '' : ppStart), tail = '';
  if (pp === '') { var today = perfScreenToday_(); tail = today ? 'current@' + today : ''; }
  else if (/^\d{4}-\d{2}-\d{2}$/.test(pp)) tail = pp;
  return tail ? PERF_SCREEN_CACHE_PREFIX + tail : '';
}

/* IS THIS ANSWER THE ANSWER TO THAT QUESTION? Asked on the way in and on the way out.
   A named period: the answer must be for that period. No period named: the answer must be for a
   period that is running and contains `today` — see "A LOAD THAT NAMES NO PERIOD" above. */
function perfScreenPeriodOk_(d, ppStart, today) {
  var pp = String(ppStart == null ? '' : ppStart);
  if (pp !== '') return String((d.payPeriod && d.payPeriod.start) || d.pp_start || '') === pp;
  var per = d.payPeriod, day = /^\d{4}-\d{2}-\d{2}$/;
  if (!per || per.current !== true) return false;
  var start = String(per.start == null ? '' : per.start);
  if (!day.test(start) || !day.test(String(today || '')) || start > today) return false;
  if (per.end !== null && per.end !== undefined && per.end !== '') {
    if (!day.test(String(per.end)) || today > String(per.end)) return false;
  }
  return true;
}

/* A number, or null. '' and null are "not stated", never zero. */
function perfSnapshotNum_(v) {
  if (v === null || v === undefined || v === '') return null;
  var n = Number(v);
  return isFinite(n) ? n : null;
}

/* THE FRESHNESS RULE, ONCE. '' means usable; anything else is why not. `kept` is true when the
   answer has been sitting in Crew's cache: an ended period is then also held to GX Core's own
   `max_age_minutes`, because `stale` was GX Core's judgment at the moment it answered and the
   answer has aged since. */
function perfSnapshotRefusal_(d, age, kept) {
  var open = !!(d.payPeriod && d.payPeriod.current);
  if (open) return age > SNAPSHOT_OPEN_MAX_MIN ? 'running period, limit ' + SNAPSHOT_OPEN_MAX_MIN : '';
  if (d.stale !== false) return 'ended period, GX Core calls it stale';
  if (kept) {
    var max = perfSnapshotNum_(d.max_age_minutes);
    if (max === null || age > max) return 'ended period, past GX Core\'s own limit';
  }
  return '';
}

/* The kept answer and its age NOW, or null. Null on a miss, on anything unreadable, and on a copy
   that is expired, busted, for another period, or no longer fresh enough — the caller asks the door. */
function perfScreenCacheGet_(key, ppStart) {
  try {
    var got = CacheService.getScriptCache().getAll([PERF_SCREEN_BUST_KEY, key]) || {};
    var raw = got[key];
    if (!raw) return null;
    var env = JSON.parse(raw);
    var at = perfSnapshotNum_(env && env.at), now = Date.now();
    /* The lifetime is checked HERE as well as given to the cache: a cache that hands back an entry
       past its time must not make it usable. */
    if (at === null || now < at || now - at > PERF_SCREEN_CACHE_S * 1000) return null;
    var busted = perfSnapshotNum_(got[PERF_SCREEN_BUST_KEY]);
    if (busted !== null && busted >= at) return null;
    var d = env.d;
    if (!d || d.ok === false || d.snapshot !== true) return null;
    if (!perfScreenPeriodOk_(d, ppStart, perfScreenToday_())) return null;
    var age0 = perfSnapshotNum_(d.age_minutes);
    if (age0 === null || age0 < 0) return null;
    var age = age0 + Math.ceil((now - at) / 60000);
    if (perfSnapshotRefusal_(d, age, true)) return null;
    return { d: d, age: age };
  } catch (e) { return null; }
}

/* Keep an answer the freshness rule has just accepted. True when it was stored. */
function perfScreenCachePut_(key, ppStart, d, age) {
  try {
    if (!d || d.ok === false || d.snapshot !== true) return false;
    if (age === null || !isFinite(age) || perfSnapshotRefusal_(d, age, true)) return false;
    if (!perfScreenPeriodOk_(d, ppStart, perfScreenToday_())) return false;
    var body = JSON.stringify({ at: Date.now(), d: d });
    // Past the cache's ceiling, skip rather than truncate: half an answer is worse than none.
    if (body.length >= PERF_SCREEN_MAX_BODY) return false;
    CacheService.getScriptCache().put(key, body, PERF_SCREEN_CACHE_S);
    return true;
  } catch (e) { return false; }
}

/* Every kept answer older than this moment is void. Never throws. */
function bustPerfScreenCache_() {
  try { CacheService.getScriptCache().put(PERF_SCREEN_BUST_KEY, String(Date.now()), PERF_SCREEN_BUST_S); }
  catch (e) { /* a cache that is down has nothing to serve either */ }
}

function perfFromSnapshot_(ppStart) {
  /* The screen's five-minute copy, when this call is the screen's — see the block above.
     TWO MARKS FOR THE REQUEST-TIMING TOOL, and between them they say which happened: a load
     answered from the copy records `perf_cache_hit`, a load that asked the door records
     `perf_door` (the look in the cache that missed is inside it). `perf_fetch`, marked by
     perfForWrite_ straight after, is then only what is left — the mapping, and keeping the answer —
     on these loads, and still the whole HTTP read on approve, send and a door that refused. */
  var armed = perfScreenArmedTake_();
  var key = armed ? perfScreenKey_(ppStart) : '';
  if (key) {
    var hit = perfScreenCacheGet_(key, ppStart);
    if (hit) {
      reqMark_('perf_cache_hit');
      hit.d.crew_perf_cache = 'hit';
      return { use: true, d: hit.d, age: hit.age, kept: true };
    }
  }
  if (typeof GXCore.incentivePerf !== 'function') return { use: false, why: 'this GXCore pin has no incentivePerf' };
  var d = null;
  try { d = GXCore.incentivePerf({ pp_start: ppStart || '' }); }
  catch (e) { return { use: false, why: 'incentivePerf threw: ' + String((e && e.message) || e) }; }
  reqMark_('perf_door');
  if (!d || d.ok === false) return { use: false, why: String((d && (d.snapshot || d.error)) || 'no answer') };
  if (!d.pp_start && !(d.payPeriod && d.payPeriod.start)) return { use: false, why: 'snapshot names no period' };
  /* AN ANSWER COMPUTED IN-PROCESS, WHICH THE LIVE DOOR NO LONGER GIVES. Measured 2026-09-15 on pin
     v325: the door ran gxIncentivePerfCached_ inside Crew — the same computation and cache policy
     the HTTP route answers from — and returned `cache_policy` with none of the snapshot's age
     fields. Such an answer is exactly as fresh as the route, so it is used as-is.
     CORRECTED 2026-10-13: at GXCore v351 the door hands back its SNAPSHOT (`snapshot: true`, with
     `age_minutes`), on eleven live loads out of eleven, so the age rules below are what runs. This
     branch stays for a pin that still answers the old way, and such an answer is never kept. */
  if (d.snapshot !== true && d.cache_policy) return { use: true, d: d, age: null, inProcess: true };
  var age = (d.age_minutes === null || d.age_minutes === undefined || d.age_minutes === '')
          ? null : Number(d.age_minutes);
  if (age === null || !isFinite(age)) return { use: false, why: 'snapshot age unknown' };
  var refusal = perfSnapshotRefusal_(d, age, false);
  if (refusal) return { use: false, why: 'snapshot is ' + age + ' min old (' + refusal + ')' };
  if (armed) {
    /* Kept BEFORE the marker goes on, so what is stored is the door's answer and nothing of Crew's. */
    var kept = key ? perfScreenCachePut_(key, ppStart, d, age) : false;
    d.crew_perf_cache = kept ? 'miss' : 'skip';
  }
  return { use: true, d: d, age: age };
}

function fetchLivePerfFromCore_(ppStart, opts) {
  var snap = (opts && opts.snapshot) ? perfFromSnapshot_(ppStart) : null;
  if (snap && snap.use && snap.inProcess) return mapCorePerf_(snap.d, { perf_source: 'in-process',
                                                                      perf_computed_at: String(snap.d.cache_policy || '') });
  if (snap && snap.use) return mapCorePerf_(snap.d, { perf_source: 'snapshot', perf_age_minutes: snap.age,
                                                       perf_computed_at: String(snap.d.computed_at || '') });
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) {
    return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script, so Crew cannot '
           + 'authenticate to GX Core for live performance data.', needs: 'GX_DEPLOY_SECRET script property' };
  }
  var url = GXCORE_URL + '?action=incentive_perf&secret=' + encodeURIComponent(secret)
          + (ppStart ? '&pp_start=' + encodeURIComponent(ppStart) : '');
  var d = null, lastErr = '';
  for (var i = 0; i < 5; i++) {
    try {
      var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
      var body = res.getContentText();
      if (body && body.charAt(0) === '{') { d = JSON.parse(body); break; }
      lastErr = 'HTTP ' + res.getResponseCode();
    } catch (e) { lastErr = String((e && e.message) || e); }
    Utilities.sleep(400);   // the /exec second hop 404s on ~6% of rapid calls
  }
  if (!d) return { ok: false, error: 'GX Core incentive_perf unreachable — ' + lastErr };
  if (d.ok === false) return { ok: false, error: 'GX Core incentive_perf: ' + (d.error || 'refused') };
  return mapCorePerf_(d, { perf_source: 'live', snapshot_skip: snap ? snap.why : '' });
}

/* One mapping for both doors — the snapshot is the route's payload plus five additive fields, so
   the two cannot be allowed to drift into two readings of the same shape. */
function mapCorePerf_(d, extra) {

  var row = function (r) {
    return {
      name:      String(r.name || ''),
      nameKey:   nameToKey_(String(r.name || '')),
      /* The LEGAL name rides along: the screen shows the friendly one, the Capstone export needs
         this one. Leaderboard never sent it and stampEmployeeIds_ filled it in from the registry;
         GX Core already knows it, so it arrives rather than being re-derived. */
      full_name: String(r.full_name || ''),
      storeSlug: String(r.store || ''),
      storeName: String(r.store_name || ''),
      txn:       Number(r.transactions) || 0,
      sales:     Number(r.sales) || 0,
      discount:  Number(r.discount_rate) || 0,   // a RATE, as Leaderboard sent it — not a dollar amount
      aov:       Number(r.aov) || 0,
      /* THE TARGET. Dropped by the first cut of this mapping, so every manager row rendered "—"
         under TARGET and 0.0% under % GOAL while the engine was returning real figures. A field
         that arrives as undefined reads downstream as nothing at all, which is exactly why the
         mapping is written out one line at a time rather than spread. */
      target:    (r.target == null ? null : Number(r.target))
    };
  };
  var out = {
    ok: true,
    source: 'gxcore',
    /* payPeriod.current gates editability across the whole incentive view — omitting it reads as
       false and silently locks the screen for the period people are working in. GX Core computes
       it; this carries it rather than re-deriving a second opinion about which period is open. */
    payPeriod: (d.payPeriod && d.payPeriod.start)
      ? d.payPeriod
      : { start: String(d.pp_start || ''), end: String(d.pp_end || ''), current: false },
    /* THE ADMIN ROW. Its absence is what forced the 2026-09-01 rollback: the browser renders,
       scores, counts and exports this row, and without it a person simply left the pay screen. */
    admin: d.admin || null,
    budtenders: (d.budtenders || []).map(row),
    managers:   (d.managers || []).map(row),
    adminActual: Number(d.admin_actual) || 0,
    adminTarget: Number(d.admin_target) || 0,
    stores: d.stores || {},
    // Carried through so the screen can show what the engine chose to ignore rather than the
    // difference appearing as an unexplained few dollars.
    returns_not_counted: d.returns_not_counted || [],
    return_grace_days: d.return_grace_days,
    unresolved: d.unresolved || [],
    /* Where the figures came from: 'snapshot' (with its age) or 'live'. The screen says so when it
       is the snapshot, so a number that moved after a sale is not mistaken for a bug. */
    perf_source: (extra && extra.perf_source) || 'live',
    perf_age_minutes: (extra && extra.perf_age_minutes != null) ? extra.perf_age_minutes : null,
    perf_computed_at: (extra && extra.perf_computed_at) || '',
    snapshot_skip: (extra && extra.snapshot_skip) || ''
  };
  /* Whether the SCREEN's five-minute copy answered: 'hit' (it did), 'miss' (the door was asked and
     its answer kept), 'skip' (the door was asked and its answer could not be kept). Present only
     on a load that was allowed to use the copy — absent on every write path, on the store email and
     on any answer that is not the snapshot. `perf_source` is unchanged by it: a hit is still the
     snapshot, only older, and `perf_age_minutes` says by how much. */
  if (d && typeof d.crew_perf_cache === 'string' && out.perf_source === 'snapshot') out.perf_cache = d.crew_perf_cache;
  return out;
}

/* A failed read RETURNS AN ERROR rather than an empty period: a dashboard that renders "no bonuses"
 * because a fetch failed looks exactly like a fortnight in which nobody earned anything, and this
 * one is about pay. Same rule as the nightly Dutchie scan. Kept as its own name because every
 * caller already uses it. */
function fetchLivePerf_(ppStart, opts) {
  return fetchLivePerfFromCore_(ppStart, opts);
}

/* Leaderboard identifies people by its own nameKey ('chris_carney'); GX Core — and therefore every
 * input Crew saves, every joined roster row, and the imported history — uses employee_id
 * ('christopher_carney'). They are different strings for the same person often enough that treating
 * them as interchangeable does not fail, it just quietly stops finding things: an attendance tick
 * saved against employee_id would never be found by a row keyed on nameKey, so the bonus computed
 * as though nothing had been entered and the payroll came out short. Nothing errors.
 *
 * So every live row gets an employee_id stamped on it before it leaves the engine, resolved through
 * the SAME ladder the rest of Crew uses (exact key, then samePerson_) rather than a second opinion.
 * A row that cannot be resolved keeps a blank employee_id and is reported in `unmatched` — it will
 * render, and it simply cannot hold an input until somebody is matched to it. */
function stampEmployeeIds_(live, opts) {
  var emps = [];
  /* A FAILED READ IS NOT AN EMPTY ROSTER, and the difference is invisible three lines later. The
     stamping below is happy either way — nobody matches, and `unmatched` says so. `rosterCoverage_`
     is not: an empty roster means "no store expected anybody", which reads as full coverage and is
     the exact silent-pass this guard exists to prevent. So the failure is carried, not swallowed. */
  var _rosterRead = true;
  /* The SCREEN may read a cached copy; every write path computes live. See coreEmployeesCached_. */
  var _cached = (opts && opts.snapshot) ? coreEmployeesCached_() : null;
  if (_cached) {
    emps = _cached;
  } else {
    try {
      emps = GXCore.getEmployees() || [];
      if (opts && opts.snapshot) coreEmployeesCachePut_(emps);
    } catch (e) { emps = []; _rosterRead = false; }
  }
  /* A MERGED record is a tombstone GX Core keeps so the old employee_id still resolves for
     Leaderboard and SPIFF joins. It is still returned here and still matches on name, so without
     this filter a live row can be stamped with an id nothing renders — and an input saved against
     it would vanish. RETIRED is deliberately kept: a retired person really did work that period. */
  /* NAMED `roster`, not `live`. It was `var live = …` and that SHADOWED THE PARAMETER: from that
     line on, `live` was the employee array, so `live.budtenders` was undefined, forEach ran zero
     times, and not one row was stamped. Nothing threw — the route returned a complete-looking
     payload in which every employee_id was blank, so every input saved from the screen would have
     been looked up under a key nothing wrote. Caught by incentive_probe reporting the impossible
     pair `stamped: 0, unmatched: []`. */
  var roster = emps.filter(function (e) { return String(e.status || '').toLowerCase() !== 'merged'; });
  var midById = Object.create(null), swcById = Object.create(null), floatById = Object.create(null);
  try {
    var _attrs = readAttrs_();
    Object.keys(_attrs).forEach(function (id) {
      midById[id] = String(_attrs[id].middle_initial || '');
      swcById[id] = String(_attrs[id].swipeclock_code || '').trim();
      floatById[id] = isTruthyFlag_(_attrs[id].is_floater);
    });
  } catch (e) {}
  var byKey = Object.create(null), legalById = Object.create(null);
  roster.forEach(function (e) {
    if (e.employee_id) legalById[String(e.employee_id)] = String(e.full_name || '');
    /* The name people are CALLED by, as well as the legal one: the registry's Robert Wydick is
       "Nate Wydick" on the board and "Nathan Wydick" in the payout reports, and Thomas Peterson is
       "TJ Peterson". Matching only full_name reaches neither.

       DERIVED through displayNameOf_, which this file already had. GXCore.getEmployees() returns
       the raw `employees` tab,
       which has no display_name column — that field is added by GX Core's HTTP ?action=employees
       route via gxDisplayName_(), and is simply undefined on the library call this engine makes.
       Reading e.display_name therefore matched nothing and failed silently: the probe reported 37
       of 38 stamped, and the one holdout was exactly the person whose legal name nobody uses. */
    /* …and the nickname joined AS STORED ("Zach B Babcock"), because displayNameOf_ now drops an
       initial the surname repeats (2026-09-15) and a source still sending the older form must keep
       matching. Indexing a name costs nothing; losing a match stamps nobody. */
    var rawNick = String(e.preferred_name || '').trim();
    var rawDisplay = rawNick ? rawNick + String(e.full_name || '').trim().replace(/^\S+/, '') : '';
    [e.full_name, displayNameOf_(e), rawDisplay].forEach(function (n) {
      var k = nameToKey_(n);
      if (k && !byKey[k]) byKey[k] = e.employee_id;
    });
    if (e.employee_id && !byKey[String(e.employee_id)]) byKey[String(e.employee_id)] = e.employee_id;
  });
  var unmatched = [];
  function stamp(r) {
    if (!r) return;
    var hit = byKey[String(r.nameKey || '')] || byKey[nameToKey_(r.name)] || '';
    if (!hit) {
      for (var i = 0; i < roster.length; i++) {
        if (samePerson_(r.name, roster[i].full_name) ||
            samePerson_(r.name, displayNameOf_(roster[i]))) {
          hit = roster[i].employee_id; break;
        }
      }
    }
    r.employee_id = hit || '';
    /* The LEGAL name, which only the registry holds. Leaderboard sends whatever Dutchie calls the
       person and the payout reports print the nickname; Capstone pays "Wydick Robert N". The
       screen keeps leading with the name people use — this rides alongside for the export. */
    r.full_name = hit ? (legalById[hit] || '') : '';
    r.middle_initial = hit ? (midById[hit] || '') : '';
    /* Rides along so the hours import can match on a CODE rather than on a name. It is the only
       field on the row that comes from the timekeeping system, and it is the difference between
       an import that survives a legal-name change and one that quietly drops that person. */
    r.swipeclock_code = hit ? (swcById[hit] || '') : '';
    r.is_floater = hit ? !!floatById[hit] : false;
    if (!hit) unmatched.push(r.name);
  }
  /* LEADERBOARD'S STORE SLUGS ARE NOT GX CORE'S. LB says baseline / century / portland / river;
     the registry says hillsboro / bend / portland-rd / river-rd. Only `center` and `commercial`
     coincide — which is why exactly those two rows had a colored dot and the other four were gray.
     Resolved through GXCore.resolveStore on the DISPLAY NAME, whose aliases already cover every one
     of these ('Baseline' → hillsboro, 'Century' → bend), rather than a local translation table that
     would need editing every time a store is renamed.

     `storeSlug` is deliberately LEFT ALONE. The thresholds express lowVolStores in LEADERBOARD's
     slugs (['center','portland']), and the bonus math matches against it — rewriting the slug to
     the registry's id would silently move two stores off the low-volume transaction bar and change
     what their staff are paid. store_id rides alongside for display and for the export. */
  function stampStore(r) {
    if (!r) return;
    var id = '';
    try {
      var row = GXCore.resolveStore(String(r.storeName || r.storeSlug || ''));
      id = (row && (row.store_id || row.id)) || '';
    } catch (e) { id = ''; }
    r.store_id = id;
  }
  (live.budtenders || []).forEach(function (r) { stamp(r); stampStore(r); });
  (live.managers || []).forEach(function (r) { stamp(r); stampStore(r); });
  if (live.admin) stamp(live.admin);
  live.unmatched = unmatched;

  /* WHICH STORES HAD SOMEBODY TO SELL, published here because this function has already paid for
     the registry read and the incentive screen was taking 20-30s before anyone started adding
     round trips to it. `rosterCoverage_` consumes it AFTER the floater fold, which is the reason
     this is the expected side only and not the whole answer: folding moves a floater to corporate,
     so a `seen` set computed here would credit a store with a seller it is about to lose.

     ACTIVE ONLY, and that is what keeps a CLOSED store from crying wolf every fortnight: its people
     are retired, so it is never expected. Retired staff are still stamped above — they really did
     work past periods — they simply do not make their old store mandatory today.

     HIRE DATE AGAINST THE PERIOD, NOT AGAINST TODAY. A store that opened after the fortnight being
     approved has active staff now and sold nothing then, which is a fact about the calendar and not
     a failed fetch. Dates are TEXT here, so the comparison is a string compare and stays correct. */
  live.roster_stores = null;
  if (_rosterRead) {
    var end = normDate_((live.payPeriod || {}).end || '');
    var byStore = Object.create(null);
    roster.forEach(function (e) {
      if (String(e.status || '').toLowerCase() === 'retired') return;
      /* Corporate is not a selling floor — Sky, Mike and the floaters live there. A store with no
         sellers is a signal; corporate with no sellers is Tuesday. */
      var slug = String(e.home_store || '').trim().toLowerCase();
      if (!slug || slug === 'corporate') return;
      var hired = normDate_(e.hire_date || '');
      if (hired && end && hired > end) return;
      byStore[slug] = (byStore[slug] || 0) + 1;
    });
    live.roster_stores = byStore;
  }
}

/* ══ Floaters — one person, one row ══════════════════════════════════════════════════════════════
 *
 * A floater picks up shifts wherever they are needed, so Leaderboard sends them once PER STORE:
 * Drew Phillips arrived on the 2026-08-17 period as Portland (37 txn, $901) and River (24, $557).
 * Two rows for one person is wrong in three separate ways, and only the first is cosmetic:
 *
 *   1. He is listed twice on a payroll screen.
 *   2. He QUALIFIES FOR NOTHING. The transaction bar is 200; 37 and 24 each miss it, while his
 *      actual 61 would be judged on its merits. Splitting a person is how they silently earn zero.
 *   3. He would be counted toward TWO stores' team-attendance headcount, paying two managers
 *      $25 each for one person showing up.
 *
 * Sky's rule (2026-09-02): aggregate his performance so he can earn on the whole of it, book him to
 * CORPORATE rather than to a store, and let his sales still count toward each store's own
 * performance — but not toward their AOV, discount or attendance.
 *
 * The last part needs no code here, and that is worth stating so nobody "finishes" it later:
 *   • Store sales/AOV/discount reach Crew on LEADERBOARD's manager row, already aggregated there.
 *     Folding his budtender rows does not remove his sales from that, so they still contribute.
 *   • AOV and discount are read off that same manager row — Crew never derives them from budtenders,
 *     so there is nothing here to exclude him from.
 *   • ATTENDANCE is the one Crew does compute from budtender rows (incTeamAtt / the teamA term),
 *     and booking him to `corporate` takes him out of every store's headcount by construction —
 *     no store matches his slug. That is the exclusion, and it falls out of the move.
 *
 * WEIGHTED, NOT AVERAGED. Discount is a rate, so the fold weights it by sales; AOV is recomputed
 * from the totals rather than averaged, because the mean of two AOVs is not the AOV of the whole.
 * Averaging either would hand a floater a number nobody could reproduce from the transactions. */
function foldFloaters_(live) {
  var buds = live.budtenders || [];
  if (!buds.some(function (r) { return r && r.is_floater; })) return;

  var kept = [], byId = Object.create(null), folded = [];
  buds.forEach(function (r) {
    /* Only ever folds rows that resolved to the SAME registry person. A floater whose row could not
       be stamped keeps its own line rather than being merged on a name — attaching one person's
       transactions to another is the failure this whole file keeps guarding against. */
    var id = String((r && r.employee_id) || '');
    if (!r || !r.is_floater || !id) { kept.push(r); return; }
    var e = byId[id];
    if (!e) { byId[id] = r; kept.push(r); return; }
    /* Second and later rows fold into the first. Sums first, then the two derived figures, so the
       rates are computed from the totals rather than from each other. */
    var salesA = Number(e.sales) || 0, salesB = Number(r.sales) || 0;
    var discA  = Number(e.discount) || 0, discB = Number(r.discount) || 0;
    e.txn   = (Number(e.txn) || 0) + (Number(r.txn) || 0);
    e.sales = salesA + salesB;
    e.discount = (salesA + salesB) > 0 ? ((discA * salesA) + (discB * salesB)) / (salesA + salesB)
                                       : 0;
    e.aov = (Number(e.txn) || 0) > 0 ? e.sales / e.txn : 0;
    e.folded_from = (e.folded_from || [String(e.storeName || e.storeSlug || '?')])
                      .concat([String(r.storeName || r.storeSlug || '?')]);
    if (folded.indexOf(id) < 0) folded.push(id);
  });

  /* Booked to CORPORATE once the fold is done, not before — the per-store labels are what the fold
     records in `folded_from`, and the screen shows them so a merged row can still be traced back.
     storeSlug drives the low-volume transaction bar and the team-attendance match, so this is the
     line that actually performs the exclusion. */
  folded.forEach(function (id) {
    var e = byId[id];
    e.storeSlug = 'corporate';
    e.storeName = 'Corporate';
    e.store_id  = 'corporate';
  });
  live.budtenders = kept;
  live.floaters = folded.map(function (id) {
    var e = byId[id];
    return { employee_id: id, name: e.name, stores: e.folded_from || [],
             txn: e.txn, sales: Math.round((Number(e.sales) || 0) * 100) / 100 };
  });
}

/* ══ One person, one section ═════════════════════════════════════════════════════════════════════
 *
 * A floater who is ALSO an admin or a manager can arrive in two sections at once: their own row,
 * plus a budtender row for the shifts they covered. Mike and Tawny both float occasionally (Sky,
 * 2026-09-02), and Mike is the admin row.
 *
 * BOTH ROWS PAY, AND THAT IS INTENDED — Sky, 2026-09-02: a floater CAN earn on the shifts they
 * cover. In practice they rarely will, because the transaction bar is 200 and a few covered shifts
 * do not reach it; SPIFF is the likelier earner, and it is per-unit rather than gated on volume.
 *
 * SO WHY REPORT IT AT ALL. Because two bonuses for one person is exactly what a MIS-ATTRIBUTED row
 * looks like too, and the difference is invisible in the totals — every individual figure is
 * defensible either way. Naming it means the reader sees it deliberately and recognises it, instead
 * of discovering it while checking something else and having to work out which case it is.
 *
 * DETECTED, NEVER RESOLVED HERE. Dropping a row would quietly withhold money that is owed; the
 * decision about who earns what is compensation policy, and it is already made — this just makes
 * the shape visible. */
function dualRoleRows_(live) {
  var where = Object.create(null);
  function mark(section, r) {
    if (!r) return;
    var id = String(r.employee_id || '');
    if (!id) return;                       // unstamped rows are already reported as `unmatched`
    var e = where[id] || (where[id] = { employee_id: id, name: r.name, sections: [] });
    if (e.sections.indexOf(section) < 0) e.sections.push(section);
  }
  if (live.admin) mark('admin', live.admin);
  (live.managers || []).forEach(function (r) { mark('manager', r); });
  (live.budtenders || []).forEach(function (r) { mark('budtender', r); });

  var dual = Object.keys(where).map(function (k) { return where[k]; })
                   .filter(function (e) { return e.sections.length > 1; });
  if (dual.length) live.dual_role = dual;
}

/**
 * ?action=incentive_probe — is the Crew → GX Core performance hop alive? Deploy-secret gated.
 *
 * *It probed Leaderboard until 2026-09-14, and its note said to delete it with that route. It is kept
 * instead: the hop it checks is GX Core's incentive_perf now, which fails the same silent ways.*
 *
 * The live half of this dashboard depends on ANOTHER DEPLOYMENT, a secret held in this
 * script's properties, and an OAuth scope that Apps Script grants silently or not at all. Each can
 * break without anything here changing, and the symptom is identical every time: a signed-in user
 * sees an error on one tab while the engine's own health route says ok. That is a bad way to find
 * out, and it needs a session to reproduce, so it cannot be checked from a shell.
 *
 * This answers it with a secret instead of a session, and returns SHAPE, never figures — row counts
 * and the period it got, so it can be called from a deploy script or a cron without putting anyone's
 * pay into a log.
 */
function incentiveProbe_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var hasSecret = !!PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  var t0 = new Date().getTime();
  var live = fetchLivePerf_(String(p.pp_start || ''));
  var ms = new Date().getTime() - t0;
  if (live.ok === false) {
    return { ok: false, stage: 'fetch', secret_property_set: hasSecret, ms: ms, error: live.error };
  }
  stampEmployeeIds_(live);
  /* The SPIFF fold, reported here for the same reason the stamp is: it is the other join that can
     silently match nobody, and a payroll column reading $0 for everyone looks exactly like a quiet
     fortnight. Names only, never amounts — this route is safe to log. */
  applySpiffEarnings_(live, (live.payPeriod || {}).start || '');
  var withSpiff = (live.budtenders || []).concat(live.managers || [])
                    .filter(function (r) { return (Number(r.spiff_earned) || 0) > 0; });
  return {
    ok: true, secret_property_set: hasSecret, ms: ms,
    spiff: live.spiff ? { ok: live.spiff.ok, error: live.spiff.error || '',
                          refreshed_at: live.spiff.refreshed_at || '',
                          matched: live.spiff.matched, people: live.spiff.people,
                          rows_in_cache: live.spiff.rows_in_cache,
                          rows_in_window: live.spiff.rows_in_window,
                          unmatched: live.spiff.unmatched,
                          earning: withSpiff.map(function (r) { return r.name; }) } : null,
    source: live.source || 'gxcore',
    pay_period: live.payPeriod,
    managers: (live.managers || []).length,
    budtenders: (live.budtenders || []).length,
    admin: !!live.admin,
    thresholds: !!live.thresholds,
    /* Names only, and only the ones that FAILED to match — the whole point is to surface people the
       stamp could not resolve, since an input saved against a blank id goes nowhere. */
    unmatched: live.unmatched || [],
    stamped: (live.budtenders || []).filter(function (b) { return b.employee_id; }).length +
             (live.managers || []).filter(function (m) { return m.employee_id; }).length
  };
}

/* ══ SPIFF — vendor money, read not typed ═══════════════════════════════════════════════════════
 *
 * Sky, 2026-08-27: "the goal is there is no typing needed… I'm trying to take human error out of
 * the equation." So the SPIFF column is populated from what SPIFF actually measured, and Mike
 * overrides only when something is a miss.
 *
 * Read from SPIFF's progress cache, never computed here. SPIFF owns the sell-through, the targets
 * and the payout rule; Crew reads a finished figure. Computing it a second time would be a second
 * answer to "what does this person get", and the vendor is being sent SPIFF's number.
 *
 * App-to-app again, and temporary for the same reason as the Leaderboard hop: it goes when GX Core
 * carries the slice. `spiffProgress` in GX Core kv holds the URL so a redeploy is a config change.
 */
/* ── The screen's copy of SPIFF's answer ────────────────────────────────────────────────────────
 *
 * This read is a whole extra Apps Script web-app round trip — ~4 seconds, measured — on top of the
 * one to GX Core, and it ran on EVERY load of the incentive screen. SPIFF is itself serving from a
 * cache it only refills when somebody runs a sweep, so we were paying four seconds to re-fetch
 * numbers that had not moved.
 *
 * CACHING IS OPT-IN, AND THAT DIRECTION IS THE WHOLE DESIGN. Only the screen asks for it. Approval
 * (incentiveApprove_) and the send preview (incentiveSend_) read FRESH, because they freeze vendor
 * money into crew_incentive_history where it can never be recomputed, and a figure that is five
 * minutes stale is not a figure worth freezing. A call site added later gets correctness by
 * default and has to ask for speed — the opposite default would make the next reader's omission a
 * pay bug rather than a slow page.
 *
 * `refreshed_at` rides through untouched, so the screen still shows when SPIFF last measured —
 * which is the staleness that actually matters, and is usually hours or days old either way. */
var SPIFF_PROGRESS_CACHE_S = 300;      // 5 min
/* No pay period in the key ON PURPOSE: the fetch below sends no period filter (see the note in
   it), so one payload answers for every period and a per-period key would just miss six ways. */
var SPIFF_PROGRESS_CACHE_KEY = 'crew_spiff_progress_v1';

/* Called after a refresh actually changes SPIFF's numbers. Without this, a manager clicks
   "refresh SPIFF", watches it re-measure, and the screen shows the OLD figures for five minutes —
   which reads as the refresh having done nothing. */
function spiffProgressCacheClear_() {
  try { CacheService.getScriptCache().remove(SPIFF_PROGRESS_CACHE_KEY); } catch (e) {}
}

/* How old a published SPIFF payload may be before the screen says so. Nothing recomputes on the
   Core path — if SPIFF goes quiet the payload simply gets older and NOTHING throws anywhere, which
   is the one new failure mode this source introduces (SPIFF's own words). A day is deliberately
   loose: SPIFF publishes about hourly, so a tighter bar would cry wolf across any quiet night,
   while the failure actually worth catching is the fortnight-old figure nobody noticed. */
var SPIFF_PUBLISHED_STALE_MIN = 24 * 60;

/* THE SCREEN READS GX CORE; THE MONEY PATHS READ SPIFF ITSELF.
 *
 * SPIFF publishes its finished per-employee sell-through to Core after every refresh (step 2 of the
 * consolidation, live 2026-09-08), so painting the incentive screen no longer needs a whole extra
 * Apps Script web-app round trip to another app. Verified against the live publications before this
 * was switched: 2026-08-17 → 38 people / $181.50 and 2026-08-31 → 34 / $125.00, both reconciling
 * with the programs' own stored actuals.
 *
 * incentiveApprove_ and incentiveSend_ deliberately DO NOT come here for it — they keep reading
 * SPIFF live. That is not an oversight to be tidied away later: those two freeze vendor money into
 * crew_incentive_history where it can never be recomputed, and a stale figure frozen there is
 * silent and permanent, where a live read that fails is loud and recoverable in front of the person
 * who just clicked Approve.
 *
 * CREW STILL DOES ITS OWN PERIOD MATCHING on whatever comes back, and that is worth keeping rather
 * than trusting the scope. Core returns the rows SPIFF attributed to this fortnight; if SPIFF ever
 * mis-scopes one, its window will not match the period it arrived under and applySpiffEarnings_
 * reports it exactly as it always did. Filtering upstream did not remove the audit.
 */
function spiffProgressFromCore_(ppStart, cache) {
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script' };
  var env;
  try {
    env = GXCore.publishedSpiffProgress(secret, String(ppStart || ''));
  } catch (e) {
    /* An unbound library, or a pin below v306 where this function does not exist, says so in its
       own words. Otherwise it reads as "SPIFF earned nothing", which is the one thing a vendor
       money column must never say when it does not know. */
    return { ok: false, error: 'could not read published SPIFF from GX Core: ' +
                               String((e && e.message) || e) };
  }
  if (!env || env.ok === false) {
    return { ok: false, error: (env && env.error) || 'GX Core has no published SPIFF for this period' };
  }
  var d = env.payload;
  if (!d || !d.rows) {
    return { ok: false, error: 'GX Core returned a published SPIFF record with no rows' };
  }
  /* AGE IS RECOMPUTED FROM published_at, NEVER TAKEN FROM THE ENVELOPE, because this gets cached.
     A cached age_minutes is frozen at the moment it was stored and would keep reporting "16 minutes"
     for as long as the cache lives — a staleness check that itself goes stale is worse than none,
     since it actively reassures. */
  d.published_at = env.published_at || d.published_at || '';
  d.published_by = env.published_by || d.published_by || '';
  d.scope = env.scope || String(ppStart || '');
  d.source = 'gxcore';
  if (cache) {
    try {
      var body = JSON.stringify(d);
      if (body.length < 95000) cache.put(SPIFF_PROGRESS_CACHE_KEY, body, SPIFF_PROGRESS_CACHE_S);
    } catch (e) {}
  }
  d.from_cache = false;
  return d;
}

/* Minutes since a publication, from its own timestamp. Returns null rather than 0 when there is
   nothing usable — 0 would read as "just published", which is the reassuring answer and the wrong
   one. */
function spiffPublishedAgeMin_(publishedAt) {
  var t = String(publishedAt || '').trim();
  if (!t) return null;
  /* SPIFF writes "2026-09-08 18:58:15" and Core's envelope writes ISO; accept both by giving the
     space-separated form the T and Z it is missing rather than guessing a timezone per format. */
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(t)) t = t.replace(' ', 'T') + 'Z';
  var d = new Date(t);
  if (isNaN(d.getTime())) return null;
  var mins = Math.round((new Date().getTime() - d.getTime()) / 60000);
  return mins < 0 ? 0 : mins;          // clock skew is not the future
}

function spiffProgressFor_(ppStart, forScreen) {
  var cache = null;
  if (forScreen) {
    try {
      cache = CacheService.getScriptCache();
      var hit = cache.get(SPIFF_PROGRESS_CACHE_KEY);
      /* An unreadable cache entry is not an answer — fall through and fetch, the same rule GX
         Core's own incentive cache follows. */
      if (hit) { var c = JSON.parse(hit); c.from_cache = true; return c; }
    } catch (e) { cache = null; }
    /* The screen's source. Everything below this line is the LIVE read, which approval, the send
       preview and the probe still use. */
    return spiffProgressFromCore_(ppStart, cache);
  }
  var base = '';
  try { base = String(GXCore.getKv('spiffProgress') || ''); } catch (e) {}
  if (!base) return { ok: false, error: 'no SPIFF engine URL in GX Core kv (key spiffProgress)' };
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script' };
  /* NO pay_period FILTER. SPIFF stores it as a human-readable RANGE — "2026-08-17 - 2026-08-30" —
     not a start date, so asking for "2026-08-17" matched nothing and the column read $0 for
     everyone: indistinguishable from a fortnight where nobody earned. Crew filters on the WINDOW
     instead, which is the fact rather than its formatting, and survives whatever string SPIFF
     chooses next. */
  var url = base + '?action=progress&secret=' + encodeURIComponent(secret);
  try {
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) return { ok: false, error: 'SPIFF returned HTTP ' + res.getResponseCode() };
    var d = JSON.parse(res.getContentText());
    if (!d || d.ok === false) return { ok: false, error: (d && d.error) || 'SPIFF refused' };
    /* ONLY A GOOD ANSWER IS KEPT. Caching a failure would turn one unreachable moment into five
       minutes of "$0 vendor money" for everybody who loaded the screen after it — and a cached $0
       is indistinguishable from a fortnight in which nobody earned. Same rule as the refusal in
       applySpiffEarnings_, applied to the store rather than the read. */
    if (cache) {
      try {
        var body = JSON.stringify(d);
        // Past the CacheService ceiling, skip rather than truncate: half a payload is worse than none.
        if (body.length < 95000) cache.put(SPIFF_PROGRESS_CACHE_KEY, body, SPIFF_PROGRESS_CACHE_S);
      } catch (e) {}
    }
    d.from_cache = false;
    return d;
  } catch (e) {
    return { ok: false, error: 'could not reach SPIFF: ' + String((e && e.message) || e) };
  }
}

/**
 * ?action=incentive_spiff_refresh — ask SPIFF to re-measure, store by store.
 *
 * SPIFF's own sweep is ~9s per store and /exec dies at 60, so it hands back a PLAN and the caller
 * loops. Crew does that looping HERE rather than in the browser: the tab would have to stay open
 * for the whole run, and a manager who navigated away mid-loop would leave half the stores stale
 * with nothing saying so.
 *
 * Bounded by `max` because this route has the same 60s ceiling. It reports what it did and what is
 * LEFT, so the caller can call again and finish the job rather than believing it is done.
 */
function incentiveSpiffRefresh_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'read-only' };

  var base = '';
  try { base = String(GXCore.getKv('spiffProgress') || ''); } catch (e) {}
  if (!base) return { ok: false, error: 'no SPIFF engine URL in GX Core kv (key spiffProgress)' };
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script' };

  function call(qs) {
    var res = UrlFetchApp.fetch(base + '?secret=' + encodeURIComponent(secret) + qs,
                                { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) return { ok: false, error: 'SPIFF HTTP ' + res.getResponseCode() };
    try { return JSON.parse(res.getContentText()); }
    catch (e) { return { ok: false, error: 'SPIFF returned something that is not JSON' }; }
  }

  var plan = call('&action=refreshProgress');
  if (!plan || plan.ok === false) return plan || { ok: false, error: 'no plan from SPIFF' };
  var todo = plan.plan || [];
  if (!todo.length) {
    return { ok: true, refreshed: 0, remaining: 0, programs: plan.programs || 0,
             by_status: plan.all_programs_by_status || {},
             note: 'no active programs to measure' };
  }

  /* Four stores a call keeps this comfortably under the ceiling even on a slow day; the caller
     repeats until `remaining` is 0. Deliberately not "as many as fit" — a run that sometimes
     finishes and sometimes times out is worse than one that always needs two clicks. */
  var max = Math.max(1, Math.min(6, Number(p.max) || 4));
  var done = [], failed = [];
  for (var i = 0; i < todo.length && i < max; i++) {
    var r = call('&action=refreshProgress&program=' + encodeURIComponent(todo[i].program) +
                 '&store=' + encodeURIComponent(todo[i].store));
    if (!r || r.ok === false) failed.push({ store: todo[i].store, error: (r && r.error) || 'failed' });
    else done.push(todo[i].store + ' (' + (r.rows || 0) + ')');
  }
  /* SPIFF's numbers just moved, so the screen's copy is wrong. Clearing unconditionally — even
     when every store failed — because a partial run still changed some of them, and the cost of a
     needless clear is one 4s fetch while the cost of skipping it is a manager watching a refresh
     do visibly nothing. */
  spiffProgressCacheClear_();
  return { ok: true, refreshed: done.length, stores: done, failed: failed,
           remaining: Math.max(0, todo.length - max), total: todo.length };
}

/* Fold SPIFF's earnings onto the live rows. Matched on employee_id, with a displayed-name fallback
 * for anyone SPIFF could not resolve — SPIFF attributes from Dutchie's completedByUser and its own
 * source comment anticipates the roster being seeded, which it now is.
 *
 * The computed figure does NOT overwrite a manual entry. Mike can override a miss, and an override
 * that a background refresh silently reverted would be worse than no automation at all: he would
 * fix it, watch it come back, and stop trusting the column. Both are returned; the screen shows the
 * computed one, marks a row where they disagree, and the export uses whichever is in force. */
/* WHICH PAY PERIOD A SPIFF PROGRAM'S MONEY BELONGS TO.
 *
 * SPIFF measures a program over ITS OWN WINDOW — `sellthrough_` runs from `prog.start_date` to
 * `prog.end_date`, never per fortnight — so `earned` is one figure for the whole program. This used
 * to be attributed to every pay period the window OVERLAPPED, which means a program spanning two
 * fortnights paid its full total into BOTH: the same vendor dollars counted twice, and the earlier
 * period showing money earned after it had already closed.
 *
 * Sky's rule stands and is why this is not simple containment: "SPIFFs run concurrent to the pay
 * period, and a historical date that does not line up is a typo." A program two days out of line
 * must still land in the fortnight it plainly belongs to. So the test is MAJORITY, not overlap and
 * not containment — a program counts for the period holding more than half its window:
 *
 *   exact match ............. 1.00  → counts here
 *   off by a day or two ..... 0.86  → counts here (Sky's tolerance, intact)
 *   split evenly across two . 0.50  → counts NOWHERE, and is reported
 *   a 90-day vendor program . 0.16  → counts NOWHERE, and is reported
 *
 * Only one period can hold more than half of anything, so double-counting is impossible by
 * construction rather than by nobody having noticed. The excluded cases are REPORTED with their
 * amounts, not dropped — vendor money nobody can see is the exact failure this column exists to
 * prevent, and the override field is the answer until SPIFF can measure per period.
 *
 * Dates are TEXT and the arithmetic runs at NOON UTC, the same brace `computedPeriods_` uses: a day
 * count computed at midnight lands on the wrong side of a DST change twice a year. */
/* IS THIS PROGRAM'S MONEY OWED AT ALL? Crew had no such check until 2026-08-31 — it took every row
 * in the cache whose dates lined up, which is how a deleted program (BeGoat, Sky 2026-08-31) still
 * reached the payout screen.
 *
 * SPIFF's vocabulary is exactly three (`spiff.js`, the status picker): draft — not started ·
 * active — running now · closed — PAID OUT. Status is not stored on a cached row; SPIFF resolves it
 * at read time by joining to its `programs` tab, so what arrives here is current, and `''` means
 * that tab has no row with this program_id at all.
 *
 *   active  → pay. Running now, this is the ordinary case.
 *   closed  → PAY. "Closed" is SPIFF's word for paid out, not for canceled, and a pay period is
 *             approved AFTER it ends — by which time its programs have closed. Excluding these
 *             would zero the vendor column on every period anybody ever approves, which is the
 *             opposite of the bug being fixed and would look exactly like a quiet fortnight.
 *   draft   → no. Never started; nothing is owed.
 *   ''      → no. SPIFF has no record of the program. Reported by name, never dropped quietly:
 *             SPIFF keeps orphans distinct from "no rows" on purpose, and a filter is where that
 *             distinction disappears.
 *   other   → PAY, and report it. A status this file has not heard of is far more likely to be a
 *             new flavor of active/closed than a reason to withhold money — and paying wrongly is
 *             a number on screen somebody can question, while withholding wrongly is a $0 that
 *             looks exactly like a budtender who sold nothing.
 */
function spiffPayable_(status) {
  var st = String(status == null ? '' : status).trim().toLowerCase();
  if (st === 'active' || st === 'closed') return { pay: true, why: '' };
  if (st === 'draft') return { pay: false, why: 'draft — never started' };
  if (st === '') return { pay: false, why: 'SPIFF has no record of this program' };
  return { pay: true, why: 'unrecognized status "' + st + '" — counted, please check' };
}

/* The pay-period START out of whatever shape SPIFF stored. The column has held a bare date, a
 * human-readable range ("2026-08-17 - 2026-08-30"), and — before `forceProgressTextDates_` pinned it
 * to plain text — a Date object that serialized to an ISO timestamp. The first YYYY-MM-DD in the
 * string is the period start in every one of those shapes. */
function spiffPeriodOf_(v) {
  var m = String(v == null ? '' : v).match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : '';
}

/* THE SAME COLUMN MEANS TWO DIFFERENT THINGS, and only one of them is a pay period.
 *
 * Programs saved through the record editor carry a RANGE — "2026-08-17 - 2026-08-30" — which is the
 * period, written by the picker. The 22 programs seeded from the .docx files on 2026-08-30 carry a
 * SINGLE date that is consistently four or five days AFTER the program ends: the day the spiff was
 * PAID OUT, not the fortnight it was earned in.
 *
 *   green-cross-test-202608   pp "2026-08-17 - 2026-08-30"   dates 08-17..08-30   period
 *   freshy-2026-02-02…        pp "2026-02-20"                dates 02-02..02-15   payout date
 *   kaprikorn-2025-11-24…     pp "2025-12-12"                dates 11-24..12-07   payout date
 *
 * Not one of the 11 seeded values that is populated lands on a pay-period start — while their DATES
 * are exact periods (02-02..02-15 IS the 2026-02-02 fortnight). So reading every value as a period
 * start and letting it win excluded those programs from EVERY period at once: not mis-attributed by
 * a fortnight, gone, at $0, with nothing raised — the programs are payable and their dates are fine,
 * so no other report catches them. Latent only because the progress cache holds two programs today;
 * the seeded ones are `closed`, and closed pays, so the first refresh that included them would have
 * zeroed 22 legacy vendor programs across the whole history.
 *
 * Hence: only a RANGE is treated as a pay period. A bare date is the legacy payout-date shape and
 * gets no vote — the window decides, which for those records is exactly right. */
function spiffPeriodRangeStart_(v) {
  var m = String(v == null ? '' : v).match(/\d{4}-\d{2}-\d{2}/g);
  return (m && m.length >= 2) ? m[0] : '';
}

/* WHICH PAY PERIOD A PROGRAM BELONGS TO — exact first, heuristic only as a fallback.
 *
 * Sky, 2026-08-31: "let's use the pay period as the match. It is the thing that doesn't change and
 * they are always linked… the program dates are selected by pay period ranges, so they should
 * always match." That is right, and it is a better rule than a share of a window. It just cannot be
 * read off the field of that name:
 *
 *   `pay_period` IS POPULATED ON SOME PROGRAMS AND BLANK ON OTHERS, and it holds a human-readable
 *   RANGE, not a start date. Live cache, 2026-08-31: 38 rows carry "2026-08-17 - 2026-08-30" and 25
 *   carry "". So it cannot be the only rung — a blank one would pay nobody — and it cannot be
 *   compared raw: `stored === '2026-08-17'` is false against that range, which is the trap already
 *   recorded against the `?action=progress` filter, where it made the whole column read $0.
 *   `spiffPeriodOf_` takes the FIRST date out of whatever shape is stored; that is the period start
 *   in all of them. Never compare the raw string.
 *
 *   (Corrected 2026-08-31, same day: this comment claimed the column was empty on EVERY program,
 *   reasoned from the source — the record editor's period picker has its save key stripped, and the
 *   calculator import writes ''. Live data disproved it within the hour. Some writer or a hand edit
 *   populates it; reading the code did not find which, and the honest version of that is this
 *   sentence rather than a mechanism nobody verified.)
 *
 * The picker also FILLS THE DATES FROM THE PERIOD, so a program tied to one carries that period's
 * exact start and end — which is the link for every program whose `pay_period` is blank. Three
 * rungs, most authoritative first:
 *
 *   pay_period    the stored period, if SPIFF ever starts writing it. Authoritative when present.
 *   exact_window  start and end equal the period's. The normal case for anything picked from the
 *                 dropdown, and it separates a program that ENDED on the 30th from one that
 *                 STARTED on the 31st without caring whether either is still marked active.
 *   majority      the old share-of-window rule, for historical records whose dates never lined up.
 *                 Counted, but REPORTED — this is the typo list Sky said he would fix, and it
 *                 disappears on its own as those records are corrected.
 */
/* Is this window a pay period in its own right — the right length AND on the cadence? Used to tell
 * a program whose dates were EDITED away from its period (legitimate; SPIFF's own picker says "they
 * stay editable — not every program lines up with payroll") from one whose dates are exactly some
 * OTHER period, which is a contradiction worth a human. Arithmetic rather than a list, so it answers
 * for 2025 dates the period picker no longer reaches back to. Noon UTC, same DST brace as
 * `computedPeriods_`. */
function spiffIsPeriodWindow_(a, b, anchor, days) {
  var ISO = /^\d{4}-\d{2}-\d{2}$/;
  if (!ISO.test(a) || !ISO.test(b) || !ISO.test(anchor) || !(days > 0)) return false;
  var noon = function (d) { return Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), 12); };
  if (Math.round((noon(b) - noon(a)) / 86400000) + 1 !== days) return false;
  var off = Math.round((noon(a) - noon(anchor)) / 86400000);
  return off % days === 0;
}

function spiffPeriodMatch_(progStart, progEnd, ppStart, ppEnd, payPeriod) {
  var v = spiffShare_(progStart, progEnd, ppStart, ppEnd);
  if (v.bad) return { bad: true, how: '', match: false, share: 0 };
  var exact = (progStart === ppStart && progEnd === ppEnd);
  var stored = spiffPeriodRangeStart_(payPeriod);
  if (stored) {
    if (stored === ppStart) return { bad: false, how: 'pay_period', match: true, share: 1 };
    /* A range that names one period while the dates are exactly another. Counted in NEITHER and
       reported: guessing would either double-pay (letting both rungs win in their own period) or
       silently zero it (letting the range exclude). The one thing that must not happen is a
       decision nobody can see. */
    if (exact) return { bad: false, how: 'conflict', match: false, share: 1, conflict: true };
    return { bad: false, how: 'pay_period', match: false, share: v.share };
  }
  /* A bare date was present and deliberately ignored — the legacy payout-date shape. Reported on
     BOTH remaining rungs: the seeded records match on `exact_window`, so attaching it only to
     `majority` would report the ignored value for nobody it actually applies to. */
  var ignored = spiffPeriodOf_(payPeriod) || '';
  if (exact) return { bad: false, how: 'exact_window', match: true, share: 1, ignored_pay_period: ignored };
  return { bad: false, how: 'majority', match: v.share > 0.5, share: v.share, ignored_pay_period: ignored };
}

function spiffShare_(progStart, progEnd, ppStart, ppEnd) {
  var ISO = /^\d{4}-\d{2}-\d{2}$/;
  if (!ISO.test(progStart) || !ISO.test(progEnd) || progStart > progEnd) return { bad: true, share: 0 };
  if (!ISO.test(ppStart) || !ISO.test(ppEnd) || ppStart > ppEnd) return { bad: true, share: 0 };
  var noon = function (d) { return Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10), 12); };
  var days = function (a, b) { return Math.round((noon(b) - noon(a)) / 86400000) + 1; };   // inclusive
  var from = progStart > ppStart ? progStart : ppStart;
  var to   = progEnd   < ppEnd   ? progEnd   : ppEnd;
  if (from > to) return { bad: false, share: 0 };                    // no overlap at all
  return { bad: false, share: days(from, to) / days(progStart, progEnd) };
}

/* `useCache` is passed ONLY by the screen. See spiffProgressFor_ for why the default is fresh. */
function applySpiffEarnings_(live, ppStart, useCache) {
  var sp = spiffProgressFor_(ppStart, useCache);
  if (sp.ok === false) { live.spiff = { ok: false, error: sp.error }; return; }

  var d10 = function (v) { return String(v || '').slice(0, 10); };
  var ppEnd = d10((live.payPeriod || {}).end);
  var ppFrom = d10(ppStart);
  /* Does this SPIFF deployment resolve status at all? If NOT A SINGLE row carries the key, it
     predates the read-time join, and applying the payability filter would read every row as an
     orphan and zero the whole column. Degrade to the old date-only behavior and SAY SO, rather
     than silently withholding every vendor dollar because the other app is behind. */
  var hasStatus = (sp.rows || []).some(function (r) { return r && r.status !== undefined; });

  /* The cadence, for the "are these dates exactly ANOTHER period" cross-check below. Read once, and
     an unreadable config just disables that one warning rather than failing the fold. */
  var ppAnchor = '', ppDays = 0;
  try { ppAnchor = String(GXCore.getKv('cfg.payPeriodAnchor') || '').slice(0, 10); } catch (e) {}
  try { ppDays = Number(GXCore.getKv('cfg.payPeriodDays')) || 14; } catch (e) { ppDays = 14; }

  var rows = [], straddle = Object.create(null), malformed = Object.create(null);
  var notPayable = Object.create(null), oddStatus = Object.create(null);
  var looseDates = Object.create(null), matchedBy = Object.create(null);
  var conflicts = Object.create(null), payoutDates = Object.create(null);
  function note(bag, r, a, b, why) {
    var k = String(r.program_id);
    var e = bag[k] || (bag[k] = { program_id: r.program_id, vendor: r.vendor, name: r.program_name,
                                  window: (a || '?') + ' → ' + (b || '?'), status: r.status,
                                  reason: why, earned: 0 });
    e.earned = Math.round((e.earned + (Number(r.earned) || 0)) * 100) / 100;
  }
  (sp.rows || []).forEach(function (r) {
    var a = d10(r.start_date), b = d10(r.end_date);
    /* PAYABILITY IS CHECKED FIRST, before the window is even looked at. A dead program that also
       straddles two fortnights would otherwise be reported as "$350 of vendor money nobody can
       see, use the override" — which is precisely the wrong prompt for money that is not owed. */
    if (hasStatus) {
      var pay = spiffPayable_(r.status);
      if (!pay.pay) { note(notPayable, r, a, b, pay.why); return; }
      if (pay.why) note(oddStatus, r, a, b, pay.why);
    }
    var v = spiffPeriodMatch_(a, b, ppFrom, ppEnd, r.pay_period);
    if (v.bad) { malformed[String(r.program_id)] = (r.program_name || r.program_id) +
                 ' (' + (a || '?') + ' → ' + (b || '?') + ')'; return; }
    if (v.conflict) { note(conflicts, r, a, b, 'pay_period says ' +
                        spiffPeriodRangeStart_(r.pay_period) + ' but the dates are this period'); return; }
    if (v.match) {
      rows.push(r);
      matchedBy[v.how] = (matchedBy[v.how] || 0) + 1;
      /* THE CONFLICT MUST BE VISIBLE ON THE SIDE THAT PAYS. Raising it only where the DATES point
         put the warning on the one period that pays nothing: approve the period the range names and
         the money arrives with an empty conflicts list and nothing on the dry run to look at. A
         disagreement invisible in the run where money moves is the decision nobody can see that
         this whole bag exists to prevent. Only when the dates are exactly ANOTHER pay period —
         merely custom dates are legitimate and must not become noise. */
      if (v.how === 'pay_period' && !(a === ppFrom && b === ppEnd) &&
          spiffIsPeriodWindow_(a, b, ppAnchor, ppDays)) {
        note(conflicts, r, a, b, 'paid into ' + ppFrom + ' because pay_period says so, but its dates are the ' + a + ' period');
      }
      /* A legacy payout-date value that was ignored so the dates could decide. Worth listing once:
         cleaning them up in SPIFF is what eventually makes rung 1 trustworthy for everything. */
      /* Wording matters more than usual here: this row's money IS counted, on its dates, correctly.
         The entry is a DATA-CLEANUP item, not a discrepancy — read as a warning it would send
         somebody hunting a figure that is already right. Deliberately not filtered down to programs
         that could still move a number: that would hide exactly the records the cleanup is for. */
      if (v.ignored_pay_period) note(payoutDates, r, a, b,
                                     'counted correctly on its dates; its pay_period column holds the payout date "' +
                                     v.ignored_pay_period + '" rather than a period — cleanup, not a discrepancy');
      /* Counted, but its dates do not line up with any pay period — the record Sky is going to
         fix. Named while it still pays, so the list empties itself as the typos are corrected
         rather than becoming a permanent warning nobody reads. */
      if (v.how === 'majority') note(looseDates, r, a, b, 'dates do not match a pay period exactly');
      return;
    }
    if (v.how === 'majority' && v.share > 0) {
      var k = String(r.program_id);
      var e = straddle[k] || (straddle[k] = { program_id: r.program_id, vendor: r.vendor,
                                             name: r.program_name, window: a + ' → ' + b,
                                             in_period_pct: Math.round(v.share * 100), earned: 0 });
      e.earned = Math.round((e.earned + (Number(r.earned) || 0)) * 100) / 100;
    }
  });
  var bagList = function (bag) { return Object.keys(bag).map(function (k) { return bag[k]; }); };

  /* SPIFF's employee_id is DUTCHIE'S numeric id (42790), not GX Core's slug (tyler_goldsmith) —
     it attributes from Dutchie's own export. The registry already carries dutchie_employee_id for
     exactly this join; CLAUDE.md calls it out as the column SPIFF and Leaderboard resolve through,
     and it is why a partial write blanking it is treated as a bug. Matching on the raw value would
     have found nobody, then quietly fallen through to names. */
  var dutchieToId = Object.create(null);
  try {
    (GXCore.getEmployees() || []).forEach(function (e) {
      var d = String(e.dutchie_employee_id || '').trim();
      if (d && e.employee_id) dutchieToId[d] = String(e.employee_id);
    });
  } catch (e) {}

  var byId = Object.create(null), byName = Object.create(null);
  var agg = Object.create(null);
  rows.forEach(function (r) {
    var gxId = dutchieToId[String(r.employee_id || '').trim()] || '';
    var key = gxId || ('name:' + nameToKey_(r.name));
    var e = agg[key] || (agg[key] = { employee_id: gxId, name: r.name, earned: 0, programs: [] });
    e.earned += Number(r.earned) || 0;
    e.programs.push({ program_id: r.program_id, vendor: r.vendor, name: r.program_name,
                      units: r.units, target: r.target, hit: r.hit, earned: r.earned });
  });
  Object.keys(agg).forEach(function (k) {
    var e = agg[k];
    if (e.employee_id) byId[String(e.employee_id)] = e;
    if (e.name) byName[nameToKey_(e.name)] = e;
  });
  sp.by_employee = Object.keys(agg).map(function (k) { return agg[k]; });
  var matched = 0, unmatched = [];
  /* THE SAME IDENTITY LADDER THE REST OF CREW USES, and this path was not using it.
     SPIFF attributes from Dutchie, which prints the LEGAL name; the board leads with the nickname.
     Matching only on exact keys of `r.name` and the display name meant Drew Phillips never met
     SPIFF's "Andrew Phillips" — his $2.25 sat in `unmatched` as "owed but not on this board" while
     he was on it the whole time. `full_name` is already stamped on every live row for exactly this
     reason, and samePerson_ is the fuzzy rung the roster, the imports and stampEmployeeIds_ all
     share. A second opinion about who somebody is, is how the two halves of this app disagree. */
  /* ENTRY → ROW, not row → entry. One person can hold SEVERAL SPIFF entries (see below), so a
     lookup that answers "which entry is this row's" can only ever return one of them and silently
     drops the rest. Asking "whose row is this entry" is the question that scales. */
  function boardRowFor_(e, board) {
    var eid = String(e.employee_id || '');
    var ekey = nameToKey_(e.name);
    for (var i = 0; i < board.length; i++) {
      var r = board[i];
      if (!r) continue;
      if (eid && String(r.employee_id || '') === eid) return r;
    }
    for (var j = 0; j < board.length; j++) {
      var r2 = board[j];
      if (!r2) continue;
      if (nameToKey_(r2.name) === ekey || nameToKey_(displayNameOf_(r2)) === ekey ||
          nameToKey_(r2.full_name) === ekey) return r2;
    }
    /* The fuzzy rung last, and only after every exact one has failed for every row — otherwise a
       near-match on an early row beats an exact match on a later one. */
    for (var k = 0; k < board.length; k++) {
      var r3 = board[k];
      if (!r3) continue;
      if (samePerson_(r3.name, e.name) || samePerson_(r3.full_name, e.name)) return r3;
    }
    return null;
  }
  /* SUMMED ONTO THE ROW, NOT ASSIGNED TO IT — and this is the SPIFF side of the floater problem.
     SPIFF aggregates by Dutchie's employee id, and somebody who works several stores can hold more
     than one Dutchie profile: Drew Phillips came back as TWO entries, Portland $2.25 and River
     $0.75. Assigning `r.spiff_earned = e.earned` meant whichever entry was visited last won, so he
     read $0.75 and $2.25 of vendor money simply evaporated — the board total came to $179.25
     against SPIFF's own $181.50, and nothing was reported because both entries had found a home.
     Accumulating is also why `matched` counts ENTRIES rather than rows: two entries landing on one
     person is a match twice, and calling it once would under-report the join. */
  var board = (live.budtenders || []).concat(live.managers || []);
  board.forEach(function (r) { if (r) { r.spiff_earned = 0; r.spiff_programs = []; } });
  var placed = Object.create(null);
  (sp.by_employee || []).forEach(function (e, idx) {
    var r = boardRowFor_(e, board);
    if (!r) return;
    r.spiff_earned = Math.round((Number(r.spiff_earned || 0) + (Number(e.earned) || 0)) * 100) / 100;
    r.spiff_programs = (r.spiff_programs || []).concat(e.programs || []);
    placed[idx] = 1;
    matched++;
  });
  (sp.by_employee || []).forEach(function (e) {
    /* THE SAME FUNCTION, not a second opinion. Asking a narrower question here than the fold asked
       would report somebody as unpaid whose money had in fact just been added to their row, and a
       wider one would stay silent about money that really did go nowhere. */
    var onBoard = !!boardRowFor_(e, board);
    /* Somebody SPIFF is paying who is not on this period's performance slice — a leaver, or a
       name the connector could not resolve. Reported rather than dropped: unpaid vendor money is
       the thing this whole column exists to stop being missed. */
    if (!onBoard && (Number(e.earned) || 0) > 0) unmatched.push(e.name + ' ($' + e.earned + ')');
  });
  /* AGE, ON EVERY READ. Nothing recomputes on the Core path — if SPIFF stops publishing the payload
     just gets older and nothing throws, so an unchecked consumer renders a fortnight-old figure
     with no error at all. Reported rather than refused: the figures are real, they are simply of a
     date, and the screen can say so. Approval does not come through here — it reads SPIFF live. */
  var ageMin = sp.source === 'gxcore' ? spiffPublishedAgeMin_(sp.published_at) : null;
  live.spiff = { ok: true, refreshed_at: sp.refreshed_at || '', from_cache: !!sp.from_cache,
                 source: sp.source || 'spiff',
                 published_at: sp.published_at || '', published_by: sp.published_by || '',
                 age_minutes: ageMin,
                 /* null age = no usable published_at, which is itself worth saying rather than
                    letting it read as fresh. */
                 stale: ageMin === null || ageMin > SPIFF_PUBLISHED_STALE_MIN,
                 stale_after_min: SPIFF_PUBLISHED_STALE_MIN,
                 matched: matched,
                 unmatched: unmatched, people: (sp.by_employee || []).length,
                 rows_in_window: rows.length, rows_in_cache: (sp.rows || []).length,
                 /* Programs whose window no single pay period holds a majority of. Their money is
                    NOT in the figures above — it is listed here so it can be entered by hand
                    rather than silently double-counted or silently lost. */
                 straddling: bagList(straddle),
                 malformed: Object.keys(malformed).map(function (k) { return malformed[k]; }),
                 /* Programs whose money is NOT owed — draft, or deleted from SPIFF's programs tab.
                    Named rather than dropped, so "SPIFF lost a row" stays distinguishable from
                    "nothing was earned", which is the distinction SPIFF itself keeps. */
                 not_payable: bagList(notPayable),
                 /* HOW each counted program was tied to this period. `majority` above zero means
                    somebody's dates need correcting; it should fall to zero and stay there. */
                 matched_by: matchedBy,
                 loose_dates: bagList(looseDates),
                 /* Counted in no period because its two claims disagree — needs a human, not a guess. */
                 period_conflicts: bagList(conflicts),
                 /* Counted on their dates; their pay_period column holds a payout date. */
                 payout_date_pay_periods: bagList(payoutDates),
                 /* Counted, but with a status this file does not recognize. */
                 odd_status: bagList(oddStatus),
                 /* False = the SPIFF deployment predates the read-time status join, so nothing was
                    filtered on payability and a dead program could still be in the figures. */
                 status_checked: hasStatus };
}

/**
 * ?action=incentive[&pp_start=YYYY-MM-DD]
 * Admin-gated through GX Core's own permissions (requireCrew_ + canEdit_) — Crew is admin-only and
 * Sky gates it from Command Center, so there is deliberately no second allowlist here. Leaderboard
 * gates its copy on a hardcoded sky/mike username list, a workaround for both being 'director';
 * that list does not come along.
 */
/* The last completed fortnight when it is not yet in the real history tab, else '' (= the running
   one). See the note where getIncentive_ calls it. */
function defaultIncentivePeriod_(importedBy, cal) {
  var prev = (Array.isArray(cal) ? cal : computedPeriods_(1)).filter(function (x) { return !x.current; })[0];
  return (prev && !importedBy[prev.start]) ? prev.start : '';
}

/* `preAuth` IS A FUNCTION ARGUMENT, NOT A REQUEST PARAMETER, and that is the whole guard. The router
   calls getIncentive_(p) with one argument, so no URL can supply it; the one in-process caller is the
   scheduled store email (storeEmailData_), which reads exactly the rows the screen does by the same
   code instead of a second reader that could disagree with it, and passes a fixed read-only identity.
   Never read it off `p` — `p` is `e.parameter`, and a truthy string there is how incentive_history
   once leaked a whole closed period. Pinned by tests/store_email_test.js. */
function getIncentive_(p, preAuth) {
  /* STAGE TIMINGS, returned on the live payload as `timings` (ms). The live load runs close to the
     browser's 45s JSONP timeout (2026-09-15: 42s measured, and Sky hit the timeout), and a number
     per stage is the only way to tell GX Core being slow from Crew being slow without guessing. */
  var T0 = Date.now(), tLast = T0, timings = {};
  var mark = function (k) { var n = Date.now(); timings[k] = n - tLast; tLast = n; reqMark_(k); };
  var auth = (preAuth && preAuth.ok === true && preAuth.__system === true) ? preAuth : requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  mark('auth');

  /* The real history tab, read ONCE for the screen: the period list, the to-date totals and the
     history band all come from these rows. The write paths still read their own, fresh. */
  /* Opening the workbook is timed on its own. crewSheet_() is what every tab read goes through and
     it is memoized for the request, so calling it here does no extra work — it only moves the cost
     of the first open (the id lookup, the attributes header and its three column formats) out of
     `history`, which then measures the history tab and nothing else. */
  crewSheet_();
  mark('sheet_open');
  var historyRows = readTab_(HISTORY_TAB, HISTORY_HEADERS);
  var imported = historyPeriods_('', historyRows);
  var importedBy = Object.create(null);
  imported.forEach(function (h) { importedBy[h.pp_start] = h; });
  mark('history');

  /* THE PAY-PERIOD CALENDAR, WORKED OUT AT MOST ONCE PER REQUEST and only when something asks.
     Request-scoped: it is a local, gone when this function returns, and nothing else can see it. */
  var _cal = null;
  var cal = function () { return _cal || (_cal = computedPeriods_()); };

  var want = String(p.pp_start || '');

  /* THE PERIOD THE TAB OPENS ON (Sky, 2026-09-14). With no period asked for, the screen used to
     open on the RUNNING fortnight — so on the Monday after a period ends, the week the close
     actually happens, it opened on two days of a period nobody is working on and the one waiting
     to be closed was a click away in the picker. Now: the last COMPLETED fortnight until it is
     approved, then the running one.
     "Approved" is read as "in the real history tab" (`importedBy`) and nothing else. Sent for
     approval is not approved, and a period REOPENED by break glass is back out of history — both
     keep opening on the old period, which is the one somebody still has to finish.
     Only the default moves. An explicit pp_start — the picker, the approval-email link, a reload
     after a save — is honored exactly as before. No anchor configured returns no periods, and
     that falls through to the running one, which is the old behavior rather than a guess. */
  var defaulted = '';
  if (!want) {
    want = defaultIncentivePeriod_(importedBy, cal());
    if (want) defaulted = 'unapproved_previous';
  }

  /* A practice period that has been APPROVED is a frozen record too — of a rehearsal. It is served
     the same way a closed period is, from its own history tab, so the read-only "as paid" screen
     and the break-glass reopen are both part of what gets rehearsed. `importedBy` is the REAL
     history and deliberately does not contain it; asking the practice tab directly is what keeps
     practice out of every enumeration of what the company actually closed. */
  /* The practice history tab, read ONCE: the same rows answer "is it approved" and then paint it.
     `historyPeriods_(want)` groups exactly these rows by pp_start, so asking it "is there a period
     called `want`" and asking the rows "does any of you carry `want`" are one question. */
  reqMark_('period_pick');
  var practiceRows = isPracticePeriod_(want) ? readTab_(incTab_(HISTORY_TAB, want), HISTORY_HEADERS) : null;
  if (practiceRows && practiceRows.some(function (r) { return r.pp_start === want; })) {
    var ph = incentiveHistory_({ secret: 'internal', pp_start: want, __internal: true },
                               { __screen: true, rows: practiceRows });
    reqMark_('closed_record');
    ph.periods = periodList_(imported, null, cal());
    ph.to_date = incentiveToDate_(imported);
    reqMark_('periods');
    ph.can_edit = false;
    ph.can_approve = canApprove_(auth);
    reqMark_('approver');
    ph.approval_cover = approvalCover_(auth, want);
    reqMark_('approval_cover');
    ph.inputs = inputsFor_(want);
    /* `source` STAYS 'imported', and this is the whole correction of 2026-09-09.
       It answers ONE question — where do these figures come from, a live computation or a frozen
       record — and the browser's every money guard hangs off it: `isImported` decides whether
       budCalc/mgrCalc recompute a row or return the stored one, whether paidOf reads the frozen
       payroll, whether the attendance cell is live, and whether Approve renders at all.
       Labelling this payload `practice` gave that flag a third value it does not know, so an
       APPROVED practice period was recomputed by the live math over history rows that carry no
       `target` (HISTORY_HEADERS has never had one) — every manager scored against a missing goal,
       hit the top tier, and the screen read $2,220 against a record frozen at $970. It also
       offered Approve on a period already approved.
       WHOSE figures they are is a different question, and `practice` below is where it is
       answered. Two facts, two fields; collapsing them is what broke it. */
    ph.practice = practiceInfo_(want, ph.pp_end || '');
    /* Resetting is a ROLE question, not a period-state one — the route checks canEdit_ and clears
       tabs, never a pay period. Without this the button vanishes the moment practice is approved,
       which is exactly when somebody wants to run through it again. */
    ph.can_reset_practice = canEdit_(auth);
    ph.why_read_only = 'Practice period, already approved — the figures as they were frozen. '
                     + 'Reopen it or reset practice to run through the close again.';
    reqMark_('closed_extras');   // what is left: the inputs tab
    return ph;
  }

  if (want && importedBy[want]) {
    /* `historyRows` IS the tab this period lives in, read at the top of this function. Handing it
       over is what makes the closed screen one history read instead of two. */
    var h = incentiveHistory_({ secret: 'internal', pp_start: want, __internal: true },
                              { __screen: true, rows: historyRows });
    reqMark_('closed_record');
    h.periods = periodList_(imported, null, cal());
    h.to_date = incentiveToDate_(imported);
    reqMark_('periods');
    h.can_edit = false;
    /* The APPROVER is told who they are even on a read-only period, because the one action still
       available here is the break glass — reopening it. Without this the button can never render on
       the very screen it exists for. */
    h.can_approve = canApprove_(auth);
    reqMark_('approver');
    h.approval_cover = approvalCover_(auth, want);
    reqMark_('approval_cover');
    /* ATTENDANCE IS NOT IN HISTORY_HEADERS, and the inputs tab is the only record of it. Nothing
       anywhere deletes from that tab — checked every deleteRow/deleteRows in this file — so the
       ticks for a period Crew approved are still there, and the closed screen can show WHO earned
       the attendance bonus instead of a dash for everybody.

       SAFE TO ATTACH BECAUSE EVERY MONEY PATH IN THE BROWSER IS ALREADY GUARDED ON isImported:
       budCalc/mgrCalc return the frozen row, paidOf returns the frozen payroll, incHrCell is
       handed a null row, and the CSV export returns r.payroll. The one unguarded reader is the
       attendance cell, which is exactly the cell this is for. Pinned by
       tests/closed_attendance_test.js so a future reader of inputs on an imported period cannot
       quietly start moving a frozen figure.

       The 27 periods imported from the payout PDFs have no rows here at all, so this is {} for
       them and the screen keeps saying it does not know — which is the truth. */
    h.inputs = inputsFor_(want);
    h.why_read_only = 'Imported from the payout report for this period — the figures as paid.';
    reqMark_('closed_extras');   // what is left: the inputs tab
    return h;
  }

  /* Shared with both write paths — the fetch (with the practice window split), the stamp and the
     floater fold. See `perfForWrite_`. The screen is not a write path, but it is the thing the
     approver LOOKS at, so it must be shaped by the same code that shapes what gets frozen. */
  reqMark_('practice_check');  // the practice tab read above, when the period is a practice one
  /* ARMED FOR THE ROUTER'S CALL ONLY, for this one fetch: the screen may be answered from its own
     five-minute copy of GX Core's snapshot (see perfFromSnapshot_). The scheduled store email comes
     through here with `preAuth` and is not armed, so it asks GX Core every time. Cleared straight
     after — however the fetch ends — and at the top of every request, so nothing later in this
     instance inherits it. */
  _perfScreenArmed_ = (preAuth === undefined);
  try {
    var live = perfForWrite_(want, timings, { snapshot: true });
  } finally { _perfScreenArmed_ = false; }
  tLast = Date.now();
  if (live.ok === false) return live;
  live.source = 'live';
  /* GX Core is the source of truth for the scheme. Leaderboard sends its own read of the same kv
     key, so these agree today — but if LB ever falls back to its local copy, Crew must not compute
     against a number GX Core does not hold. */
  /* NO SCHEME, NO SCREEN. Falling through with whatever the engine happened to send would compute
     bonuses against a scheme GX Core does not hold — and once the engine is GX Core, against no
     scheme at all, which renders as a page of zeros indistinguishable from a quiet fortnight. */
  var coreT = incentiveThresholds_();
  if (!coreT.ok) {
    return { ok: false, stage: 'thresholds', error: coreT.error,
             hint: 'Set incentiveThresholds in GX Core kv. Crew owns compensation; the scheme is '
                 + 'read from there and no longer travels in the performance payload.' };
  }
  live.thresholds = coreT.thresholds;
  mark('thresholds');
  /* The stamp and the floater fold already ran inside `perfForWrite_`, in that order and for the
     reasons recorded there: an input is keyed on employee_id and SPIFF folds onto whichever rows
     exist, so merging afterwards would mean deciding which of two rows kept the attendance tick
     and which kept the vendor money. */
  /* AFTER the fold, so a floater's own two budtender rows are already one and the only thing left
     to report is a genuine cross-section clash rather than the split this just repaired. */
  dualRoleRows_(live);
  /* REPORTED HERE, NOT ENFORCED — this route paints a screen and writes nothing, and a period that
     is missing a store is still worth preparing as long as it SAYS it is missing a store. The
     refusal lives on the two paths that write. Also runs after the fold: a floater is booked to
     corporate there, so a store's coverage has to be judged on the rows as they will be frozen. */
  rosterCoverage_(live);
  mark('coverage');
  /* THE ONLY CACHED SPIFF READ IN THE ENGINE. This route paints a screen; it writes nothing, and
     the round trip it saves is ~4s of a load that was taking 20-30. Approval and the send preview
     deliberately do NOT pass this.
     RUNS BEFORE THE PRACTICE REMAP, on the real window: a vendor program is attributed by its dates
     against the fortnight it was actually sold in, and `practice-2026-08-17` matches no program's
     dates at all — it would silently score every SPIFF at zero, which is the exact shape of failure
     this file spends a section warning about. */
  applySpiffEarnings_(live, live.payPeriod.start, true);
  mark('spiff');

  /* FROM HERE DOWN THE PERIOD IS THE PRACTICE ONE. Everything above needed the real window;
     everything below is STORAGE — inputs, workflow, the key the browser posts back on every save —
     and must not touch the real fortnight's rows. Rewriting payPeriod.start once, here, is what
     lets the browser stay entirely ignorant of practice keys: it already posts payPeriod.start. */
  if (isPracticePeriod_(want)) {
    /* `source` stays 'live' — these figures ARE a live computation, and that is all `source`
       claims. See the note on the frozen branch above for what happened when it said 'practice'. */
    live.practice = practiceInfo_(want, live.payPeriod.end);
    live.payPeriod = { start: want, end: live.payPeriod.end, current: false };
    live.can_reset_practice = canEdit_(auth);
  }

  live.inputs = inputsFor_(live.payPeriod.start);
  mark('inputs');
  var wfRow = wfGet_(live.payPeriod.start);       // the row as read, or null — kept for the cover below
  var wf = wfRow || { status: 'draft' };
  live.workflow = { status: wf.status || 'draft', sent_by: wf.sent_by || '', sent_at: wf.sent_at || '',
                    decided_by: wf.decided_by || '', decided_at: wf.decided_at || '',
                    note: wf.note || '',
                    /* A period that is live BECAUSE it was reopened is not the same as one that was
                       never approved, and the screen has to be able to tell them apart — the first
                       has figures somebody was already paid. wfSet_ writes this prefix on every
                       void; the flag is derived here so the browser is not parsing prose. */
                    voided: /^VOIDED:/.test(String(wf.note || '')) };
  mark('workflow');
  live.can_approve = canApprove_(auth);
  mark('approver');               // GX Core: who the approver is (a cold read is a whole kv tab)
  /* `can_approve` stays the PRIMARY approver only — it gates the settings tray, reopening, voided
     figures and payroll overrides, none of which the backup covers. `can_decide` is the narrower
     question the Approve and Send back buttons ask: may this person decide THIS period, now. */
  /* The workflow row read a few lines up is handed over, so "is the backup's window open" does not
     read the workflow tab a second time for the same row. Screen only; see approvalCover_. */
  live.approval_cover = approvalCover_(auth, live.payPeriod.start, { __screen: true, wf: wfRow });
  live.can_decide = live.approval_cover.can_decide;
  mark('approval_cover');         // GX Core: who the backup is, and the away switch
  /* Locked while pending — for everyone, including the approver. Sky editing a figure he is about
     to approve is the same problem as Mike editing one he already sent. */
  live.can_edit = canEdit_(auth) && wf.status !== 'pending';
  live.periods = periodList_(imported, live.periods, cal());
  mark('periods');                // the list itself: GX Core's practice pin, and the calendar if not yet built
  live.to_date = incentiveToDate_(imported);
  /* THE INDEPENDENT CHECKS, ON THE SCREEN AND NOT ONLY AT THE GATE. A refusal at the moment
     somebody presses Approve is a bad first sighting of a figure that has been wrong all fortnight;
     the reconciliation is what the preparer should see while there is still time to look into it.
     The screen REPORTS; only the write paths refuse. */
  live.store_totals = storeTotals_(live, true);
  mark('store_totals');
  /* The band, not a verdict: the browser holds the period's own totals (it computes every row on
     each keystroke) and compares them itself. Sending the band rather than the answer keeps one
     source for what history says and avoids a second total computed engine-side that could
     disagree with the one on screen. */
  live.history_band = historyBand_(live.payPeriod.start, historyRows);
  mark('history_band');
  /* Why this period and not the running one, when nobody asked for a period. '' = asked for, or the
     running one. */
  live.defaulted = defaulted;
  timings.total = Date.now() - T0;
  live.timings = timings;
  return live;
}

/* One period list across both eras, newest first, each saying where it comes from — so the picker
   cannot offer a period that neither side can serve. Leaderboard's own list overlaps the imported
   range (it offers the last 8 regardless), and where they overlap the IMPORT wins: it is what was
   actually paid, and the live path would re-derive it against today's thresholds. */
/* Every pay period from the anchor to the one running today, newest first. Dates are TEXT and the
 * arithmetic runs at NOON UTC on purpose: a period boundary computed at midnight lands on the wrong
 * side of a DST change twice a year, which would shift a whole fortnight's worth of sales into the
 * neighboring period. `back` limits how far the picker reaches; imported periods are added
 * separately and are not bounded by it. */
function computedPeriods_(back) {
  var anchorStr = '', days = 14;
  try { anchorStr = String(GXCore.getKv('cfg.payPeriodAnchor') || ''); } catch (e) {}
  try { days = Number(GXCore.getKv('cfg.payPeriodDays')) || 14; } catch (e) {}
  if (!/^\d{4}-\d{2}-\d{2}$/.test(anchorStr)) return [];

  function noonUTC(iso) {
    return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10), 12);
  }
  function iso(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) +
           '-' + ('0' + d.getUTCDate()).slice(-2);
  }
  var DAY = 86400000, span = days * DAY;
  var a = noonUTC(anchorStr), now = noonUTC(Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd'));
  /* Math.floor, so a date BEFORE the anchor still lands on a real period rather than rounding
     toward zero into the one after it. */
  var n = Math.floor((now - a) / span);
  var out = [];
  var limit = back == null ? 12 : back;
  for (var i = 0; i <= limit; i++) {
    var startMs = a + (n - i) * span;
    if (startMs < a) break;
    out.push({ start: iso(startMs), end: iso(startMs + span - DAY), current: i === 0 });
  }
  return out;
}

function periodList_(imported, livePeriods, cal) {
  var seen = Object.create(null), out = [];
  /* ONE CALENDAR PER REQUEST (2026-10-13). The screen used to work the pay-period calendar out up
     to three times in one load — to pick the default period, to build this list, and again inside
     practiceSourceStart_ — and each time asked GX Core for the anchor and the length. The three
     differ only in how far back they reach, and a shorter list is the front of a longer one, so
     getIncentive_ now builds it once and passes it to all three. */
  var calendar = Array.isArray(cal) ? cal : computedPeriods_();
  /* THE CALENDAR IS COMPUTED, NOT BORROWED FROM THE FETCH. Viewing an imported period served no
     live payload, so livePeriods was null and the picker lost every period Leaderboard would have
     offered — including the CURRENT one. Selecting a 2025 period therefore stranded you there with
     no way back, which is exactly the sort of dead end a payroll screen must not have.
     Pay periods are a fixed 14-day cadence from a known anchor (GX Core cfg.payPeriodAnchor /
     cfg.payPeriodDays — the same two values Leaderboard derives its own list from), so Crew can
     work them out for itself in a millisecond instead of paying for a cross-app round trip just to
     populate a dropdown. */
  calendar.forEach(function (x) {
    if (imported.some(function (h) { return h.pp_start === x.start; })) return;
    seen[x.start] = 1;
    out.push({ pp_start: x.start, pp_end: x.end, current: !!x.current, source: 'live' });
  });
  (livePeriods || []).forEach(function (x) {
    if (seen[x.start] || imported.some(function (h) { return h.pp_start === x.start; })) return;
    seen[x.start] = 1;
    out.push({ pp_start: x.start, pp_end: x.end, current: !!x.current, source: 'live' });
  });
  imported.forEach(function (h) {
    if (seen[h.pp_start]) return;
    out.push({ pp_start: h.pp_start, pp_end: h.pp_end, current: false, source: 'imported' });
  });
  out.sort(function (a, b) { return a.pp_start < b.pp_start ? 1 : a.pp_start > b.pp_start ? -1 : 0; });

  /* THE PRACTICE PERIOD SITS AT THE BOTTOM, ALWAYS OFFERED AND NEVER FIRST.
     Always, because the value of a rehearsal surface is that it is there the moment you want it —
     one behind a setting is one nobody turns on, and the two things asking for this (verifying a
     payroll change, walking Mike through a close) both start with somebody opening the screen.
     Last, because the list is sorted newest-first and a practice entry at the top is the one a
     hurried click lands on. It is appended AFTER the sort so its position cannot drift into the
     real periods as dates move.
     It is dropped rather than shown broken when there is no completed fortnight to mirror — a
     brand-new deployment, or an anchor that has not been set. */
  var practiceSrc = practiceSourceStart_(calendar);
  if (practiceSrc) {
    var srcEnd = '';
    for (var pi = 0; pi < out.length; pi++) if (out[pi].pp_start === practiceSrc) { srcEnd = out[pi].pp_end; break; }
    out.push({ pp_start: practiceKeyFor_(practiceSrc), pp_end: srcEnd, current: false,
               source: 'practice', practice_of: practiceSrc });
  }
  return out;
}

/**
 * ?action=incentive_save — one field at a time, same as the roster.
 * pp_start, employee_id, and any of att / spiff / hours. An ABSENT parameter means "leave alone";
 * an empty one means "clear". Read-merge-write, for the reason stated all over this file: posting a
 * whole record blanks whatever it omits.
 *
 * REFUSES TO WRITE INTO AN IMPORTED PERIOD. Those are closed and paid; an attendance tick against
 * one would imply a recalculation that is never going to happen, and the row it wrote would sit
 * there looking authoritative.
 */
function saveIncentiveInput_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'read-only' };

  var pp  = String(p.pp_start || '').trim();
  var eid = String(p.employee_id || '').trim();
  if (!pp || !eid) return { ok: false, error: 'pp_start and employee_id required' };
  /* A LATE RETRY OF A SAVE THAT ALREADY LANDED is answered before the guards below — otherwise a
     tick that succeeded, followed by a send for approval, would come back from its own retry as
     "locked", and the screen would put back a tick that is really there. See payReqId_. */
  var rq = payReqId_(p);
  if (rq.error) return { ok: false, error: rq.error };
  var _seen = payReqCached_(rq, 'incentive_save');
  if (_seen) return _seen;
  if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) {
    return { ok: false, error: pp + ' is an imported (closed) period — its figures are what was paid and cannot be edited' };
  }
  /* LOCKED WHILE AWAITING APPROVAL. Otherwise the numbers being approved are not the ones that
     were sent: a tick between the email and the click changes what gets frozen, and nothing
     anywhere would say so. */
  var _wf = wfGet_(pp);
  if (_wf && _wf.status === 'pending') {
    return { ok: false, error: pp + ' was sent for approval on ' + _wf.sent_at +
             ' and is locked until it is approved or sent back' };
  }

  /* HOURS ARE REFUSED LOUDLY, never coerced. `inputsFor_` reads this back through
     `Number(r.hours) || null`, so anything unparseable would land in the sheet, read back as null,
     and silently restore the flat 80 — a save that reported ok and did nothing. The ceiling is a
     typo guard, not a policy: a fortnight is 336 hours end to end, so 400 is past anything a real
     timecard can hold and "8000" (a stray zero on 800, itself already impossible) is a mistake
     worth stopping rather than storing. Empty still clears, which is how a row goes back to flat. */
  if (p.hours !== undefined && String(p.hours).trim() !== '') {
    var hv = Number(String(p.hours).trim());
    if (!isFinite(hv) || hv <= 0) {
      return { ok: false, error: 'invalid hours: ' + p.hours + ' (expected a positive number, or empty to use the flat figure)' };
    }
    if (hv > 400) {
      return { ok: false, error: 'implausible hours: ' + p.hours + ' — a 14-day period holds 336 hours end to end' };
    }
  }

  /* SPIFF IS REFUSED LOUDLY TOO, and for a sharper reason than hours. `inputsFor_` now reads a
     blank as "no override" and anything else as a deliberate amount — so an unparseable cell would
     read back as an override of $0 and SUPPRESS the figure SPIFF measured, which is the one
     outcome this column exists to prevent. Empty still clears, which is how a row goes back to
     the measured value. Negatives are allowed: a clawback is a real correction. */
  if (p.spiff !== undefined && String(p.spiff).trim() !== '') {
    var sv = Number(String(p.spiff).trim());
    if (!isFinite(sv)) {
      return { ok: false, error: 'invalid SPIFF: ' + p.spiff +
               ' (expected a number, or empty to use the amount SPIFF measured)' };
    }
  }

  /* THE OVERRIDE IS APPROVER-ONLY, and it is the only field on this route that is.
     att, spiff and hours all feed a calculation any editor is trusted to prepare. This one REPLACES
     the calculation's answer with a typed number that goes straight to the Capstone export, which
     makes it the same kind of act as approving — and the same person's. Mike prepares a period; he
     does not decide what somebody was paid. Same reasoning as the thresholds tray. */
  var wantsOverride = (p.payroll_override !== undefined) || (p.override_note !== undefined);
  if (wantsOverride && !canApprove_(auth)) {
    return { ok: false, error: 'Only the approver can override a payroll figure. ' +
             'Preparing a period and deciding what somebody was paid are different jobs.' };
  }
  var ovRaw = String(p.payroll_override == null ? '' : p.payroll_override).trim();
  if (p.payroll_override !== undefined && ovRaw !== '') {
    var ovNum = Number(ovRaw);
    if (!isFinite(ovNum) || ovNum < 0) {
      return { ok: false, error: 'invalid override: ' + ovRaw + ' (expected a dollar amount, or empty to clear it)' };
    }
  }

  /* THE UPSERT RUNS UNDER THE PAY LOCK. Unlocked, a retried save for somebody with no row yet let
     both copies find no row and APPEND one each. That is a pay bug, not clutter: later saves update
     the FIRST matching row and `inputsFor_` reads the LAST, so an untick or an override made
     afterwards silently stops reaching the math. The same lock also stops two different fields
     saved at once for one person from overwriting each other's half of the row. Ten seconds, not
     thirty — the browser gives this route 20. */
  /* …and the request id is checked and recorded under the same lock, so a stalled copy of a tick
     that lands after an UNtick is answered from the record instead of re-ticking. */
  return withPayLock_(function () {
    var seen = payReqSeen_(rq, 'incentive_save');
    if (seen) return seen;
    var res = upsertIncentiveInput_(p, pp, eid, auth);
    payReqRecord_(rq, 'incentive_save', pp, auth.user, res);
    return res;
  }, 10000);
}

/* The body of saveIncentiveInput_, run only while holding withPayLock_. Never call it directly. */
function upsertIncentiveInput_(p, pp, eid, auth) {
  var sh = sheetOf_(incTab_(INPUTS_TAB, pp), INPUTS_HEADERS);
  var rows = readTab_(incTab_(INPUTS_TAB, pp), INPUTS_HEADERS);
  var idx = -1;
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].pp_start === pp && rows[i].employee_id === eid) { idx = i; break; }
  }
  var cur = idx >= 0 ? rows[idx] : { pp_start: pp, employee_id: eid, att: '', spiff: '', hours: '',
                                     payroll_override: '', override_note: '' };
  ['att', 'spiff', 'hours', 'payroll_override', 'override_note'].forEach(function (f) {
    if (p[f] === undefined) return;                       // absent = leave alone
    cur[f] = String(p[f]);                                // empty = clear
  });
  /* Clearing the figure clears its reason with it — a note explaining an override that no longer
     exists is a sentence about nothing, and it would still render as provenance. */
  if (p.payroll_override !== undefined && String(p.payroll_override).trim() === '') cur.override_note = '';

  /* A NOTE IS THE POINT, NOT A COURTESY — checked here rather than above because a note already on
     the row counts: setting the figure and writing the reason are two saves from the same screen,
     and the second must not be refused for repeating what the first already said.
     The whole reason to RECORD an override rather than quietly edit a threshold is so somebody
     reading this period next year can see why the figure disagrees with the math. An override with
     no reason is a number with no provenance, which is worse than no override at all — it reads as
     a bug in the calculation. */
  if (String(cur.payroll_override || '').trim() !== '' &&
      String(cur.override_note || '').trim().length < 5) {
    return { ok: false, error: 'an override needs a reason — it is the only record of why this ' +
             'figure disagrees with the math' };
  }
  cur.updated_at = new Date().toISOString();
  cur.updated_by = auth.user || '';

  var line = INPUTS_HEADERS.map(function (h) { return cur[h] == null ? '' : cur[h]; });
  if (idx >= 0) sh.getRange(idx + 2, 1, 1, INPUTS_HEADERS.length).setValues([line]);
  else          sh.getRange(sh.getLastRow() + 1, 1, 1, INPUTS_HEADERS.length).setValues([line]);
  sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 1).setNumberFormat('@');   // pp_start stays TEXT
  return { ok: true, pp_start: pp, employee_id: eid, saved: { att: cur.att, spiff: cur.spiff, hours: cur.hours } };
}

/* ?action=incentive_att_batch — MIKE'S WHOLE ATTENDANCE LIST IN ONE REQUEST (2026-09-15)
 *
 * The import used to call `incentive_save` once per person. Each call is its own Apps Script round
 * trip — the engine's own work is milliseconds, but the queue in front of it is seconds — so
 * nineteen people took a minute or two of watching a spinner. This does the same nineteen writes in
 * one execution, under ONE lock, from ONE read of the tab.
 *
 * ATTENDANCE ONLY, AND THAT IS A DECISION, NOT AN OVERSIGHT. `incentive_save` also carries spiff,
 * hours and `payroll_override`. The override is the approver's single decision about what one
 * person was paid, and it needs a typed reason; a route that could set forty of them from one list
 * is the opposite of what that field is for. So this route refuses anything but `att`, by not
 * reading anything else.
 *
 * THE REFUSALS ARE THE WHOLE BATCH'S, and they are checked before a single row is written: an
 * imported (closed) period, a period locked pending approval, and the role check. A list that is
 * half-written into a period that should not have been touched at all is worse than one that was
 * refused — there is nothing to tell you which half.
 *
 * ONE REQUEST ID FOR THE WHOLE IMPORT, not one per person. A copy that stalls and lands after Mike
 * has changed a tick by hand must not put his file's answer back, and forty ids would each have to
 * be replayed separately to stop that. Checked and recorded under the same `withPayLock_` as the
 * writes, exactly as every other pay write does it.
 *
 * IT IS NOT ATOMIC AND DOES NOT PRETEND TO BE. Every person is one read-merge-write against their
 * own row; a row that cannot be written is named in `failed` and the rest still go through. That is
 * the same guarantee the per-person loop gave — whoever was written has Mike's answer, the rest
 * keep what they had — and the screen reports exactly who missed rather than claiming all or
 * nothing. What HAS changed is that a refusal now stops the batch instead of failing forty times.
 */
var ATT_BATCH_MAX = 200;

/* `att` is `<employee_id>:<1|0>` pairs, comma separated. Compact on purpose: this arrives as a
   JSONP GET, so the list travels in a URL, and JSON's quotes and braces triple in length once
   encoded. Anything it cannot read refuses the WHOLE batch by name — a person quietly dropped from
   an attendance list is a bonus quietly withheld, which nothing downstream would ever query. */
function parseAttBatch_(raw) {
  var s = String(raw == null ? '' : raw).trim();
  if (!s) return { error: 'no attendance list arrived with that request, so nothing was saved' };
  var parts = s.split(','), list = [], seen = Object.create(null);
  for (var i = 0; i < parts.length; i++) {
    var t = String(parts[i]).trim();
    if (!t) continue;
    var c = t.indexOf(':');
    if (c < 1) return { error: 'could not read "' + t + '" as a person and a yes/no, so nothing was saved' };
    var id = t.slice(0, c).trim(), v = t.slice(c + 1).trim();
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id)) {
      return { error: 'could not read "' + id + '" as an employee id, so nothing was saved' };
    }
    if (v !== '0' && v !== '1') {
      return { error: 'attendance for ' + id + ' arrived as "' + v + '", which is neither yes nor no — nothing was saved' };
    }
    if (seen[id]) return { error: id + ' is named twice in that import, so nothing was saved' };
    seen[id] = 1;
    list.push({ employee_id: id, att: v === '1' });
    if (list.length > ATT_BATCH_MAX) {
      return { error: 'that import names more than ' + ATT_BATCH_MAX + ' people, which is past anything a pay period holds — nothing was saved' };
    }
  }
  if (!list.length) return { error: 'that import names nobody, so nothing was saved' };
  return { list: list };
}

function saveAttendanceBatch_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'read-only' };

  var pp = String(p.pp_start || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };

  /* A LATE RETRY OF A BATCH THAT ALREADY LANDED is answered before the guards below, for the same
     reason the per-person save is: an import that succeeded and was then sent for approval would
     otherwise come back from its own retry as "locked", and the screen would report a list that is
     really written as a list that failed. */
  var rq = payReqId_(p);
  if (rq.error) return { ok: false, error: rq.error };
  var cached = payReqCached_(rq, 'incentive_att_batch');
  if (cached) return cached;

  var parsed = parseAttBatch_(p.att);
  if (parsed.error) return { ok: false, error: parsed.error };

  if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) {
    return { ok: false, error: pp + ' is an imported (closed) period — its figures are what was paid and cannot be edited' };
  }
  var _wf = wfGet_(pp);
  if (_wf && _wf.status === 'pending') {
    return { ok: false, error: pp + ' was sent for approval on ' + _wf.sent_at +
             ' and is locked until it is approved or sent back' };
  }

  /* Twenty seconds, not ten: this holds the lock for a whole list rather than one field, and it is
     the same script lock every roster edit waits on. The browser gives the route 90. */
  return withPayLock_(function () {
    var seen = payReqSeen_(rq, 'incentive_att_batch');
    if (seen) return seen;
    var res = upsertAttendanceBatch_(parsed.list, pp, auth);
    payReqRecord_(rq, 'incentive_att_batch', pp, auth.user, res);
    return res;
  }, 20000);
}

/* The body of saveAttendanceBatch_, run only while holding withPayLock_. Never call it directly.
 *
 * ONE READ OF THE TAB for the whole list, and the index built from it is the only thing that
 * decides update-vs-append. A second row for one person is a pay bug rather than clutter — later
 * saves update the FIRST matching row and `inputsFor_` reads the LAST, so an untick made afterwards
 * silently stops reaching the math — and it is exactly what a per-person loop could produce when
 * two copies raced (amirah_montaner, 2026-09-01). Here it cannot: an id is queued at most once, and
 * every new row goes into ONE appended block written after the loop. */
function upsertAttendanceBatch_(list, pp, auth) {
  var tab = incTab_(INPUTS_TAB, pp);
  var sh = sheetOf_(tab, INPUTS_HEADERS);
  var rows = readTab_(tab, INPUTS_HEADERS);
  var N = INPUTS_HEADERS.length;

  var at = Object.create(null);
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].pp_start !== pp || !rows[i].employee_id) continue;
    /* The FIRST matching row, which is the one saveIncentiveInput_ updates. Where a pre-lock race
       already left two, both routes have to agree about which of them is the live one. */
    if (at[rows[i].employee_id] === undefined) at[rows[i].employee_id] = i;
  }

  var stamp = new Date().toISOString(), by = auth.user || '';
  var saved = [], failed = [], appends = [], appendIds = [], queued = Object.create(null);
  var appendAt = sh.getLastRow() + 1;
  var updated = 0;

  list.forEach(function (m) {
    if (queued[m.employee_id]) {
      failed.push(m.employee_id + ': named twice in one import, so only the first was saved');
      return;
    }
    queued[m.employee_id] = 1;
    var idx = at[m.employee_id];
    /* READ-MERGE-WRITE, one field. Everything else on the row — spiff, hours, the override and its
       reason — is carried through untouched, because posting a whole record blanks what it omits. */
    var cur = (idx === undefined)
      ? { pp_start: pp, employee_id: m.employee_id, att: '', spiff: '', hours: '',
          payroll_override: '', override_note: '' }
      : rows[idx];
    cur.att = m.att ? '1' : '';
    cur.updated_at = stamp;
    cur.updated_by = by;
    var line = INPUTS_HEADERS.map(function (h) { return cur[h] == null ? '' : cur[h]; });
    if (idx === undefined) {
      appends.push(line);
      appendIds.push(m.employee_id);
      return;
    }
    try {
      sh.getRange(idx + 2, 1, 1, N).setValues([line]);
      saved.push(m.employee_id);
      updated++;
    } catch (e) {
      failed.push(m.employee_id + ': ' + ((e && e.message) || 'could not be written'));
    }
  });

  if (appends.length) {
    try {
      sh.getRange(appendAt, 1, appends.length, N).setValues(appends);   // every new row in ONE write
      saved = saved.concat(appendIds);
    } catch (e) {
      appendIds.forEach(function (id) {
        failed.push(id + ': ' + ((e && e.message) || 'could not be written'));
      });
    }
  }
  try { sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 1).setNumberFormat('@'); } catch (e) {}

  /* ok is false when NOBODY was written, so a caller reading only `ok` cannot mistake a batch that
     wrote nothing for one that worked. A partial run is ok, with `failed` naming who missed. */
  return { ok: saved.length > 0, pp_start: pp,
           count: saved.length, updated: updated, appended: appends.length ? appendIds.length : 0,
           saved: saved, failed: failed,
           error: saved.length ? undefined : ('nothing was saved — ' + (failed[0] || 'no rows were written')) };
}

/* ══ Approving a period — the moment live numbers become a record ════════════════════════════════
 *
 * Leaderboard's dashboard has "Approve & Print PDF", and the 27 PDFs in Drive are what it produced.
 * If Crew replaces it without this, the historical record stops being produced at exactly the moment
 * Crew becomes the system of record.
 *
 * Approving writes the period into crew_incentive_history, which is the same store the imported PDFs
 * went into and carries the same guarantee: written once, never recomputed. From then on the period
 * renders `as paid` and cannot be edited. That is what makes Crew self-sufficient — after the first
 * approval there is nothing left to import.
 *
 * THE FIGURES ARE COMPUTED HERE, NOT POSTED FROM THE BROWSER. Everywhere else in this screen the
 * math runs client-side, because an attendance tick has to re-score instantly and a wrong number on
 * screen is fixed by unticking it. This is different: it is the permanent record of what somebody
 * was paid, and a route that writes whatever amount the page hands it is a route where a stale tab,
 * a half-loaded threshold set, or an edited request decides payroll. So approve re-reads the
 * performance slice and the inputs and does the arithmetic itself.
 *
 * That means a SECOND implementation of the bonus math, which is the thing this project has been
 * carefully avoiding all along. It is only acceptable because both implementations are driven
 * against the same frozen Leaderboard oracle by tests/incentive_math_test.js — if the engine and
 * the browser ever disagree, that test fails before either can pay anybody. Do not edit these
 * without running it. */

/* THE DIVISOR FOR $/hr, and the only thing per-person hours change.
 *
 * `hours` is what somebody actually worked this fortnight, from the timekeeping system;
 * T.hoursPerPeriod is the flat 80 the dashboard has always used for everybody. A blank means "use
 * the flat figure" — the same claim `inputsFor_` already encodes by returning null — so a period
 * nobody imported hours for scores EXACTLY as it did before, which is what lets this land without
 * touching a single closed period.
 *
 * ZERO AND NEGATIVE FALL BACK TOO, on purpose. A parse that produced 0 would otherwise divide into
 * Infinity and render as a $/hr of ∞ next to a real bonus; falling back shows the flat yardstick,
 * which is wrong in the same direction it has always been wrong rather than newly nonsensical.
 *
 * SCOPE: $/hr ONLY. It does not touch bonus or payroll, and $/hr is not one of the four columns the
 * Capstone export carries — so nothing here can change what anybody is paid. That is deliberate:
 * it is why hours can be imported from a source we have not yet automated without a penny-match. */
/* THE PAID FIGURE, which is not always the computed one.
 *
 * Applied AFTER the calc, never inside it: incCalcBud_/incCalcMgr_ are pinned byte-for-byte against
 * a frozen Leaderboard oracle by tests/incentive_math_test.js, and an override reaching inside them
 * would make that comparison meaningless — the whole guarantee is that the arithmetic still agrees
 * with the arithmetic that paid people. An override is not a different calculation; it is a human
 * saying the calculation does not apply to this row.
 *
 * null (not 0) means nobody overrode anything. A deliberate 0 is a real answer and must win. */
function incPayroll_(computed, i) {
  var ov = i && i.payrollOverride;
  return (ov == null) ? computed : ov;
}

function incHours_(i, T) {
  var h = Number(i && i.hours);
  return (isFinite(h) && h > 0) ? h : T.hoursPerPeriod;
}

/* SPIFF: measured unless somebody overrode it. Mirrors the browser's `incInput` EXACTLY — the two
 * implementations exist on purpose (see the header) and this is the rule they have to agree on.
 *
 * The engine read only `inputs` until 2026-08-31, so `spiff_earned` — the figure SPIFF actually
 * measured, which is the whole point of the column and the only one most people have — never
 * reached the engine's arithmetic. The screen showed it, `incentiveApprove_` froze 0. Payroll was
 * never affected (SPIFF cancels out of it on both sides, and the Capstone export carries payroll),
 * so nobody was paid the wrong amount; the permanent record's `spiff`, `bonus` and `$/hr` columns
 * were simply wrong, and history is immutable.
 *
 * ORDER MATTERS AND IS NOT SYMMETRIC: a manual entry wins even when it is 0, because zeroing a miss
 * is a decision. Only an ABSENT one falls through to what SPIFF measured. */
function incSpiff_(i, row) {
  var manual = (i && i.spiff != null && i.spiff !== '') ? Number(i.spiff) : null;
  if (manual != null && isFinite(manual)) return manual;
  var earned = (row && row.spiff_earned != null) ? Number(row.spiff_earned) : 0;
  return isFinite(earned) ? earned : 0;
}

function incCalcBud_(b, T, inputs) {
  var t = T.budtender, i = inputs[b.employee_id || b.nameKey] || {};
  var spiff = incSpiff_(i, b), att = !!i.att;
  var low  = (t.lowVolStores || []).indexOf(b.storeSlug) !== -1;
  var qual = b.txn >= (low ? t.txnQualifyLowVol : t.txnQualify);
  var aovB = (qual && b.aov >= t.aovTarget) ? t.aovBonus : 0;
  var disB = (qual && b.discount * 100 <= t.discountMaxPct) ? t.discountBonus : 0;
  var attB = att ? t.attendanceBonus : 0;
  var bonus = aovB + disB + attB + spiff;
  return { qual: qual, aovB: aovB, disB: disB, attB: attB, spiff: spiff,
           bonus: bonus, payroll: bonus - spiff, hr: bonus / incHours_(i, T) };
}

function incCalcMgr_(mgr, T, inputs, budtenders) {
  var t = T.manager, i = inputs[mgr.employee_id || mgr.nameKey] || {};
  var spiff = incSpiff_(i, mgr);
  var pct = mgr.target > 0 ? mgr.sales / mgr.target * 100 : 0;
  var sB = 0;
  for (var a = 0; a < t.salesTiers.length; a++) {
    if (pct >= t.salesTiers[a].pct) { sB = t.salesTiers[a].bonus; break; }
  }
  var goal = T.budtender.discountMaxPct;
  var tiers = [{ maxPct: goal * 2 / 3, bonus: t.discountTiers[0].bonus },
               { maxPct: goal,         bonus: t.discountTiers[1].bonus }];
  var dp = mgr.discount * 100, dB = 0;
  for (var c = 0; c < tiers.length; c++) { if (dp <= tiers[c].maxPct) { dB = tiers[c].bonus; break; } }
  var aB = mgr.aov >= t.aovTarget ? t.aovBonus : 0;
  var tA = (budtenders || []).filter(function (b) {
    var bi = inputs[b.employee_id || b.nameKey] || {};
    return b.storeSlug === mgr.storeSlug && !!bi.att;
  }).length * t.teamAttendancePerHead;
  var payroll = sB + dB + aB + tA;
  return { pct: pct, salesB: sB, discB: dB, aovB: aB, teamA: tA, spiff: spiff,
           payroll: payroll, bonus: payroll + spiff, hr: (payroll + spiff) / incHours_(i, T) };
}

/* NO `inputs` PARAMETER, and so no per-person hours — deliberately unchanged by the SwipeClock
   work. Admin is the owner's row: he takes nothing hourly, does not clock in, and has no timecard
   for the export to carry. Reaching hours in here would mean inventing a divisor for the one
   person the clock will never have an opinion about. */
function incCalcAdmin_(admin, T) {
  var t = T.admin;
  var pct = admin.target > 0 ? admin.actual / admin.target * 100 : 0;
  var tier = 0;
  for (var x = 0; x < t.tiers.length; x++) { if (pct >= t.tiers[x].pct) { tier = t.tiers[x].bonus; break; } }
  var bonus = Math.min(tier, admin.stores * t.maxPerStore);
  return { pct: pct, tier: tier, bonus: bonus, hr: bonus / T.hoursPerPeriod };
}

/**
 * ?action=incentive_approve&pp_start=YYYY-MM-DD&confirm=yes
 *
 * Refuses a period that has not ENDED. Leaderboard's own dashboard says it out loud — "live
 * mid-cycle, sales bonuses lock at period end" — and freezing a fortnight that is still selling
 * records a number that was never final.
 *
 * Refuses a period already in history, imported or approved, for the reason the whole tab exists.
 */
function incentiveApprove_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'read-only' };
  /* APPROVING IS THE OWNER'S CALL. Preparing is any editor's — that separation is the entire
     point of the workflow, and without this check Mike approves his own work. Deliberately a
     ROLE from GX Core's app_access rather than a username: Leaderboard gated its copy on a
     hardcoded sky/mike list and that is what this replaced. */
  /* THE APPROVER GATE BELONGS ON THE WRITE, NOT ON THE DRY RUN — and having it here is what cost
     Mike the ability to send a period at all.

     `incentiveSend_` ("Send for approval", which is MIKE's button) runs this function as its dry
     run to validate the period and total it. With the gate above the confirm split, that dry run
     was refused for anybody who is not the named approver, so Mike's click came back with
     "only the named approver can approve — use “Send for approval” instead": an error telling him
     to press the button he had just pressed, and no email was ever sent to anyone.

     Broken since v1.330, which added this gate and the dry-run call in the SAME commit — so the
     hand-off has never once worked for the person it was built for, and it reads as an email
     problem because the failure is silent everywhere except that one toast.

     Nothing above the confirm split writes anything, and the figures a dry run returns are the
     same ones already on the preparer's screen, so there is nothing here to withhold from him.
     Approving — the immutable write — is still approver-only, one line down. */
  var pp = String(p.pp_start || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };
  /* PER PERIOD since the backup approver (2026-09-15): whether the backup may decide depends on
     THIS period — how long it has waited — so the gate needs `pp` and sits below it. */
  /* REQUEST TIMING (here and at every reqMark_ below): additive lines that record how long the code
     above them took. They read the clock and nothing else, and never change a value or the order. */
  reqVariant_(String(p.confirm || '') === 'yes' ? 'confirm' : 'dry');
  var decider = String(p.confirm || '') === 'yes' ? canDecide_(auth, pp) : null;
  if (decider && !decider.ok) {
    return { ok: false, error: decider.error || (approverIds_().length
      ? 'only the named approver can approve — use “Send for approval” instead'
      : noApproverError_()) };
  }
  /* The request id matters only on the WRITE. A dry run changes nothing, so it is neither checked
     nor recorded — and incentiveSend_ calls this as its dry run with no id at all. */
  var rq = String(p.confirm || '') === 'yes' ? payReqId_(p) : { id: '' };
  if (rq.error) return { ok: false, error: rq.error };
  var _seen = payReqCached_(rq, 'incentive_approve');
  if (_seen) return _seen;
  if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) {
    return { ok: false, error: pp + ' is already a closed record and cannot be approved again' };
  }
  reqMark_('precheck');     // sign-in check, approver gate, request-id hint, the history tab read

  /* THE SOURCE WINDOW, NOT THE KEY — `pp` is where the rows go; `practiceSource_(pp)` is the
     fortnight whose numbers they are. That split, the stamp and the floater fold are all inside
     `perfForWrite_` now, which the send preview calls too: the two paths used to keep hand-copies
     of these four steps and have disagreed three times. */
  var live = perfForWrite_(pp);
  if (live.ok === false) return live;
  /* Read once, used by both blocker calls below. A store missing from the figures is worth
     refusing for the same reason unreadable SPIFF is, and it is acknowledged the same way — the
     acknowledgement is recorded on every row written, so the record says the figures were known to
     be short rather than quietly claiming a store sold nothing. */
  var coverageAck = String(p.coverage_ok || '') === 'yes';
  /* A SEPARATE ACK, because it answers a separate question: `coverage_ok` says a store really did
     sell nothing, `totals_ok` says the figures that ARE here are right despite not reconciling.
     Neither clears the other, and both are written onto every row. */
  var totalsAck = String(p.totals_ok || '') === 'yes';
  var _open = incentiveBlockers_(live, false, false, coverageAck, totalsAck);
  if (_open.length) return { ok: false, error: _open[0].message };
  reqMark_('checks_first'); // the floater fold and the first blocker pass (coverage, store totals)

  /* FOLD SPIFF IN BEFORE COMPUTING. This was missing until 2026-08-31: approval computed from
     `inputs` alone, so every person whose SPIFF was MEASURED rather than typed — which is the
     normal case, and the entire point of reading it from SPIFF — was frozen at 0. Nobody was paid
     wrongly (SPIFF cancels out of payroll, and the export carries payroll), but `crew_incentive_
     history` is what every later view reads and it is immutable. Ordered after the open-period
     refusal so a period that cannot be approved does not pay for a cross-app round trip. */
  applySpiffEarnings_(live, live.payPeriod.start);
  reqMark_('spiff_read');   // SPIFF's own /exec, read live, plus the fold

  /* AFTER the SPIFF fold, exactly as getIncentive_ does it and for the same reason: vendor money is
     attributed on the real dates, and everything from here on is the record being written. Both
     paths remap in the same place so a practice approval and the practice screen cannot disagree
     about which fortnight was scored. */
  if (isPracticePeriod_(pp)) {
    live.payPeriod = { start: pp, end: live.payPeriod.end, current: false };
  }

  /* A FAILED SPIFF READ IS NOT AN EMPTY ONE, and approval is the one write that cannot be taken
     back. Same rule as the nightly Dutchie scan and the Core read behind the discount rules:
     freezing $0 for everybody because SPIFF was unreachable looks exactly like a fortnight in
     which no vendor money was earned, and there is no way to tell the two apart afterwards.
     `spiff_unavailable=yes` is the acknowledgement, not a bypass — it is recorded on every row it
     writes, so the record says the column is incomplete instead of quietly claiming zero. A
     successful read with no programs is NOT a failure and needs no acknowledgement. */
  var spiffFailed = !!(live.spiff && live.spiff.ok === false);
  var spiffAck = String(p.spiff_unavailable || '') === 'yes';
  var _blocked = incentiveBlockers_(live, spiffFailed, spiffAck, coverageAck, totalsAck);
  if (_blocked.length) {
    /* The remedy names the flag for the blocker that actually fired. It used to say
       `spiff_unavailable=yes` whatever had gone wrong, so a coverage refusal would send whoever
       read it to set a flag that does not clear it. */
    var _b = _blocked[0];
    var _fix = _b.code === 'spiff_unreadable'
      ? ' Fix the SPIFF connection and approve again, or re-send with spiff_unavailable=yes to '
        + 'approve without them and say so on the record.'
      : (_b.code === 'store_missing' || _b.code === 'coverage_unknown')
        ? ' Reload the period and approve again once the figures are complete, or re-send with '
          + 'coverage_ok=yes if you have confirmed the store really did sell nothing — that '
          + 'confirmation is written onto every row.'
      : (_b.code === 'store_totals_mismatch' || _b.code === 'store_totals_unknown')
        ? ' Reload the period and approve again once the figures reconcile, or re-send with '
          + 'totals_ok=yes if you have confirmed these are the right figures anyway — that '
          + 'confirmation is written onto every row. It does NOT clear a coverage refusal.'
        : '';
    return { ok: false, error: _b.message + _fix };
  }

  var scheme = approvalThresholds_(live);
  if (!scheme.ok) return { ok: false, error: scheme.error };
  live.thresholds = scheme.T;                 // so freezeScheme_ records the one that was USED
  reqMark_('checks_second');// the second blocker pass and the scheme read from GX Core

  var T = scheme.T, inputs = inputsFor_(pp), rows = [];
  var now = new Date().toISOString();
  var by  = String(auth.user || '');
  var _cov = rosterCoverage_(live);
  /* The reconciliation is recorded whichever way it went — an acknowledged mismatch is exactly the
     kind of thing a record has to carry, and by the time anyone asks, the closing report it
     disagreed with will have been re-cached. */
  var _tot = storeTotals_(live);
  reqMark_('sheet_reads');  // the inputs tab, store coverage and Dutchie's closing-report totals
  var noteTxt = 'approved by ' + by + (spiffFailed ? ' — SPIFF unreadable, vendor amounts not included' : '')
    + (_cov.ok ? '' : (_cov.reason === 'registry_unreadable'
        ? ' — store coverage unverified, approved anyway'
        : ' — no sellers from ' + _cov.missing.join(', ') + ', approved anyway'))
    + (_tot.state === 'ok' ? '' : (_tot.state === 'mismatch'
        ? ' — store totals disagree with Dutchie (' + _tot.mismatches.map(function (m) {
            return m.store + ' ' + m.sales_diff_pct + '%'; }).join(', ') + '), approved anyway'
        : ' — store totals unverified, approved anyway'));
  function push(section, r, c, extra) {
    var computed = c.payroll == null ? c.bonus : c.payroll;
    var i = inputs[r.employee_id] || {};
    /* THE OVERRIDE IS APPLIED HERE, at the one place that writes the permanent record — and BOTH
       numbers are kept. Freezing only the paid figure would leave a period that disagrees with its
       own arithmetic and nothing on the row to say a human decided it, which is exactly the state
       that made Levy's $25 take an afternoon to explain. */
    var paid = incPayroll_(computed, i);
    rows.push([pp, String(live.payPeriod.end || ''), section, r.employee_id || '', r.name || '',
               r.storeName || '', r.storeSlug || '',
               extra.txn == null ? '' : extra.txn, extra.sales == null ? '' : extra.sales,
               extra.disc == null ? '' : extra.disc, extra.aov == null ? '' : extra.aov,
               c.spiff == null ? '' : c.spiff, c.bonus, c.hr,
               paid,
               noteTxt, 'approved', now,
               computed, paid === computed ? '' : String(i.overrideNote || '')]);
  }
  (live.budtenders || []).forEach(function (b) {
    push('budtender', b, incCalcBud_(b, T, inputs),
         { txn: b.txn, sales: b.sales, disc: b.discount * 100, aov: b.aov });
  });
  (live.managers || []).forEach(function (m) {
    push('manager', m, incCalcMgr_(m, T, inputs, live.budtenders || []),
         { txn: null, sales: m.sales, disc: m.discount * 100, aov: m.aov });
  });
  if (live.admin) {
    var ac = incCalcAdmin_(live.admin, T);
    push('admin', { employee_id: live.admin.employee_id, name: live.admin.name },
         { spiff: null, bonus: ac.bonus, hr: ac.hr, payroll: ac.bonus },
         { txn: null, sales: live.admin.actual, disc: null, aov: null });
  }

  var total = rows.reduce(function (a, r) { return a + (Number(r[14]) || 0); }, 0);
  /* Split the same three ways the screen's header does, so the approval email and the portal
     cannot disagree about where the money went — column 2 is the section, 14 the payroll. */
  function sectionTotal(name) {
    return Math.round(rows.reduce(function (a, r) {
      return a + (r[2] === name ? (Number(r[14]) || 0) : 0);
    }, 0) * 100) / 100;
  }
  var split = { manager: sectionTotal('manager'), budtender: sectionTotal('budtender'),
                admin: sectionTotal('admin') };
  /* MANUAL ADJUSTMENTS, READ BACK OFF THE ROWS THAT WILL BE WRITTEN — not recomputed from the
     inputs. These are the columns the record itself will carry (14 payroll, 18 computed_payroll,
     19 override_note — positional, and HISTORY_HEADERS only ever APPENDS for exactly this reason), so
     what the approver is told is by construction what gets frozen.

     Why it belongs in the email at all (Sky, 2026-09-02): every other figure here is arithmetic the
     approver could re-derive. An override is the one number a PERSON decided, and approving is the
     act that makes it permanent — so it is precisely the line that should not be discoverable only
     by opening the app and noticing a gold diamond. */
  var overrides = { rows: [], net: 0 };
  rows.forEach(function (r) {
    var paid = Number(r[14]) || 0, computed = Number(r[18]) || 0;
    if (String(r[19] || '') !== '' || paid !== computed) {
      overrides.rows.push({ name: r[4] || '', paid: paid, computed: computed, note: String(r[19] || '') });
      overrides.net += (paid - computed);
    }
  });
  overrides.net = Math.round(overrides.net * 100) / 100;
  /* The SPIFF column, stated in the dry run rather than only in the rows it writes. This is what
     `incentive_send` puts in front of the approver, and a vendor total of $0 is the symptom of
     every failure mode this fold has — an unreachable SPIFF, a join that matched nobody, a stale
     cache. Reporting it here is what makes it noticeable BEFORE the immutable write. */
  var spiffTotal = Math.round(rows.reduce(function (a, r) { return a + (Number(r[11]) || 0); }, 0) * 100) / 100;
  var spiffInfo = incentiveSpiffReport_(live, spiffFailed, spiffAck, spiffTotal);
  /* `lb_agrees: false` is not an error and does not block: the figures here are GX Core's, which is
     the authority. It means LEADERBOARD is grading the board against a different scheme from the one
     people are paid on — worth knowing, and invisible from either app on its own. */
  var schemeInfo = { source: scheme.source, leaderboard_agrees: scheme.lb_agrees,
                     leaderboard_check: scheme.lb_check };
  /* NOBODY IS PAID MORE THAN THE SCHEME CAN PRODUCE — run ABOVE the dry-run return, so "Send for
     approval" refuses too. A send that mails figures approval will then reject burns the token and
     reads to Mike as a link problem; the two paths must agree about what is approvable.
     A COMPUTED figure over the ceiling is not a judgement call — it means the scheme or the calc is
     broken, and there is no acknowledgement for it because no version of it is correct. An OVERRIDE
     over the ceiling is a person deciding, so it rides along as a warning: the email names it. */
  var _ceil = ceilingProblems_(rows, live, T);
  if (_ceil.over_computed.length) {
    var _c = _ceil.over_computed[0];
    return { ok: false, error: 'refusing these figures: ' + _c.name + ' computes ' +
      wfMoney_(_c.computed) + ', more than the ' + _c.section + ' scheme can pay (' +
      wfMoney_(_c.ceiling) + ' with every lever maxed)' +
      (_ceil.over_computed.length > 1 ? ', and ' + (_ceil.over_computed.length - 1) + ' other' +
        (_ceil.over_computed.length === 2 ? '' : 's') : '') +
      '. That is the bonus settings or the calculation being wrong, not a big fortnight — there is ' +
      'nothing to acknowledge past. Check the thresholds tray.' };
  }
  var _warnings = bandWarnings_(Math.round(total * 100) / 100,
                                rows.filter(function (r) { return (Number(r[14]) || 0) > 0; }).length,
                                historyBand_(pp))
    .concat(_ceil.over_override.map(function (o) {
      return { code: 'override_above_ceiling',
               message: o.name + ' was paid ' + wfMoney_(o.paid) + ' by hand, above the ' +
                 o.section + ' maximum of ' + wfMoney_(o.ceiling) + '.' };
    }));
  reqMark_('calc_and_band');// the bonus math, the ceilings and the history band (a history tab read)
  if (String(p.confirm || '') !== 'yes') {
    return { ok: true, dry_run: true, pp_start: pp, rows: rows.length, pp_end: live.payPeriod.end,
             overrides: overrides,
             payroll_total: Math.round(total * 100) / 100, split: split, spiff: spiffInfo,
             thresholds: schemeInfo,
             /* The checks RAN, and the dry run is where that has to be visible — this is what the
                approval email is built from. An empty `warnings` and a check that never happened
                are the same array without `store_totals` beside it. */
             store_totals: _tot, warnings: _warnings,
             unmatched: live.unmatched || [], note: 'nothing written — re-send with confirm=yes' };
  }

  /* An approve link from the email carries a single-use token. It is checked against the period
     AND against the total that was sent: if anything moved between the email and the click, the
     link refuses and Sky goes and looks instead of approving a number he never saw. */
  /* THE RE-CHECK AND THE WRITE, UNDER ONE LOCK. The closed-record check at the top ran before the
     performance fetch, which takes seconds — long enough for a retried copy of this same request to
     pass the same check and append the same rows. So it is asked again here, where no other
     execution can be between the answer and the write. Found present at this point it can only
     have landed while this one was computing. The token is checked in here too: it is cleared by
     the write, so a copy that read it first would otherwise still find it valid. */
  var wfAtApprove = null;             // who SENT it — the person the "approved" email goes to
  var approveLocked = function () {
    if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) {
      return { ok: false, error: pp + ' was approved by another request while this one was being checked ' +
               '(a retry, or a second click) — nothing was written twice. Reload the period to see the record.' };
    }
    var wf = wfGet_(pp);
    wfAtApprove = wf;
    var tok = String(p.approve_token || '').trim();
    if (tok) {
      if (!wf || wf.status !== 'pending') return { ok: false, error: 'this period is no longer awaiting approval' };
      if (tok !== String(wf.token || '')) return { ok: false, error: 'that approval link is not valid any more' };
      if (wf.token_expires && new Date(wf.token_expires).getTime() < new Date().getTime()) {
        return { ok: false, error: 'that approval link has expired — open the period in Crew to approve it' };
      }
      if (Math.abs(Number(wf.sent_total || 0) - total) > 0.005) {
        return { ok: false, error: 'the figures have changed since that email was sent (was ' +
                 wfMoney_(wf.sent_total) + ', now ' + wfMoney_(total) + ') — open it in Crew and review' };
      }
    }

    var sh = historySheet_(pp);
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, HISTORY_HEADERS.length).setValues(rows);
    sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 2).setNumberFormat('@');   // dates stay TEXT
    freezeScheme_(pp, T, by);      // the rules these figures were produced by, kept with them
    wfSet_(pp, { status: 'approved', decided_by: by, decided_at: now, token: '', token_expires: '' });
    /* The store goals these figures were scored against, kept beside them — AFTER wfSet_ and unable
       to fail the approval: it is what the closed screen prints under Target, never a pay figure,
       and incentive_goals_backfill can repair a miss. See the header on GOALS_TAB. */
    try { freezeGoals_(pp, goalsOfPerf_(live), by, 'approval'); } catch (eGoals) {}
    return { ok: true, pp_start: pp, written: rows.length, approved_by: by, approved_at: now,
             payroll_total: Math.round(total * 100) / 100 };
  };
  var rqRow = 0, replay = null;
  var written = withPayLock_(function () {
    /* A STALLED COPY OF AN APPROVAL THAT ALREADY HAPPENED. If the period has since been reopened,
       every guard below would now let it through and freeze the figures a second time; the record
       of this request id is the only thing that still knows it was answered. */
    replay = payReqSeen_(rq, 'incentive_approve');
    if (replay) return replay;
    var res = approveLocked();
    rqRow = payReqRecord_(rq, 'incentive_approve', pp, by, res);
    return res;
  });
  /* COARSER THAN "the write": the whole locked block — waiting for the lock, the re-check reads, the
     history rows, the scheme, the workflow row, the goals, the request-id record and the flush. */
  reqMark_('history_write');
  if (replay) return replay;
  if (!written.ok) return written;
  /* THE PAYOUT PDF, filed from the rows just written — LAST, and unable to fail the approval.
     Everything above is the permanent record; this is a copy of it for the Drive archive Sky has
     kept by hand for 28 fortnights. Ordered after wfSet_ so a Drive outage cannot leave a period
     written to history but still reading `pending`. */
  var pdf = filePayoutPdf_(pp, String(live.payPeriod.end || ''), rows, split,
                           Math.round(total * 100) / 100, by, now, overrides, spiffInfo);
  reqMark_('pdf');
  /* …and a copy of the whole spreadsheet, the moment the record stops moving. Never rotated, never
     able to fail the approval. A rehearsal is not a record, so it gets none. */
  var backup = isPracticePeriod_(pp) ? { ok: true, skipped: 'practice period' }
                                     : backupCrewSheet_('approved ' + pp);
  reqMark_('backup');
  /* TELL THE PREPARER. Last, after the PDF, so the email can say whether it filed — and like the
     PDF it cannot fail the approval: the record is written whatever the mail does. */
  var notified = notifyApproved_(pp, String(live.payPeriod.end || ''), wfAtApprove, by,
                                 rows.filter(function (r) { return (Number(r[14]) || 0) > 0; }).length,
                                 Math.round(total * 100) / 100, overrides, pdf);
  /* A BACKUP DECIDED, SO THE APPROVER HEARS ABOUT IT — nothing is approved behind Sky's back. */
  if (decider && decider.as === 'backup') {
    notified.primary = notifyPrimaryOfBackup_(pp, by, 'approved', decider.why,
                                              wfMoney_(Math.round(total * 100) / 100) + ' to ' +
                                              rows.filter(function (r) { return (Number(r[14]) || 0) > 0; }).length + ' people');
  }
  reqMark_('email');        // the preparer's notice, and the approver's when a backup decided
  var approved = { ok: true, pp_start: pp, written: rows.length, approved_by: by, approved_at: now,
           payroll_total: Math.round(total * 100) / 100, split: split, spiff: spiffInfo,
           thresholds: schemeInfo, unmatched: live.unmatched || [], pdf: pdf, backup: backup,
           notified: notified,
           /* What the checks SAID, not just that nothing stopped the write — the same reason
              `coverage` rides on the send preview. A silent pass and a check that never ran look
              identical in an empty array. */
           store_totals: _tot, warnings: _warnings };
  payReqUpdate_(rq, rqRow, 'incentive_approve', approved);
  return approved;
}

/* ══ "Approved — carry on": the email back to whoever sent the period (2026-09-15) ══════════════
 *
 * Sky, testing the hand-off with Mike: "when I hit approve, Mike should get an email saying it has
 * been approved and that he can carry on, nothing is happening." Nothing was ever built to happen.
 * Sending mailed the approver and sending BACK mailed the preparer, but approving — the step Mike
 * is actually waiting on, because Print and Export stay locked until it lands — told nobody. He
 * could only find out by reloading the screen.
 *
 * WHO: `sent_by` on the workflow row, the person who pressed "Send for approval". Nobody else.
 * When the approver approved directly with no send (Sky's own path, and a practice run), nobody is
 * waiting on an email and none goes; `skipped` says so rather than the field reading like a failure.
 * Never to the approver themselves — they know, they just pressed it.
 *
 * NEVER THROWS. Called after the history rows are written: an exception here would report an error
 * for an approval that succeeded, and the obvious retry answers "already a closed record". */
function notifyApproved_(pp, ppEnd, wf, by, paidCount, total, overrides, pdf) {
  try {
    var sender = String((wf && wf.sent_by) || '').trim().toLowerCase();
    if (!sender) return { to: [], skipped: 'nobody sent this period for approval, so nobody is waiting on an email' };
    if (sender === String(by || '').trim().toLowerCase()) {
      return { to: [], skipped: 'the person who sent it is the person who approved it' };
    }
    var to = '';
    (rosterJoin_().rows || []).forEach(function (r) {
      if (!to && String(r.user_id || '').trim().toLowerCase() === sender) to = accountEmail_(r);
    });
    /* Same rule as wfApproverEmails_: a GX account with no roster row still gets the mail, built
       the way createAccounts_ built the address. */
    if (!to) to = sender.indexOf('@') > 0 ? sender : sender + '@' + ACCOUNT_DOMAIN;
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(to)) return { to: [], error: 'no usable address for ' + sender };
    var isPrac = isPracticePeriod_(pp);
    var label = (isPrac ? practiceSource_(pp) : pp) + (ppEnd ? ' → ' + ppEnd : '');
    sendMail_({ to: to, name: 'GX Crew',
      subject: (isPrac ? '[PRACTICE] ' : '') + 'Approved — incentive ' + (isPrac ? practiceSource_(pp) : pp),
      htmlBody: wfApprovedEmail_(pp, label, by, paidCount, total, overrides, pdf) });
    return { to: [to] };
  } catch (e) {
    return { to: [], error: String((e && e.message) || e) };
  }
}

function wfApprovedEmail_(pp, label, by, paidCount, total, overrides, pdf) {
  var esc = function (x) { return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  var n = (overrides && overrides.rows && overrides.rows.length) || 0;
  return '<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px">' +
    (isPracticePeriod_(pp)
      ? '<div style="margin:0 0 14px;padding:10px 14px;border:2px solid #000;font-weight:700">' +
        'PRACTICE PAY PERIOD — a rehearsal. Nobody is paid from this.</div>' : '') +
    '<h2 style="margin:0 0 4px">Approved — carry on</h2>' +
    '<p style="margin:0 0 12px;color:#555">Pay period <strong>' + esc(label) + '</strong> was approved by ' +
      '<strong>' + esc(by || 'the approver') + '</strong>.</p>' +
    '<p style="margin:0 0 12px"><strong>' + wfMoney_(total) + '</strong> to ' + paidCount + ' ' +
      (paidCount === 1 ? 'person' : 'people') + '. The figures are now the record and cannot change.</p>' +
    (n ? '<p style="margin:0 0 12px;color:#8a6d00">Includes ' + n + ' hand-set ' +
      (n === 1 ? 'figure' : 'figures') + ' (◆ in Crew).</p>' : '') +
    '<p style="margin:0 0 6px"><strong>Next:</strong></p>' +
    '<ol style="margin:0 0 14px;padding-left:20px">' +
      '<li>Print PDF — ' + (pdf && pdf.ok ? 'a copy has already been filed to Drive' +
        (pdf.url ? ' (<a href="' + esc(pdf.url) + '">open it</a>)' : '')
        : 'the automatic Drive copy did not file, so save this one') + '</li>' +
      '<li>Export Payroll CSV (Capstone)</li>' +
    '</ol>' +
    '<p><a href="' + CREW_URL + '#incentive/' + encodeURIComponent(pp) + '">Open in GX Crew</a></p>' +
    '</div>';
}

/* ══ The payout PDF — filed to Drive the moment a period is approved ═════════════════════════════
 *
 * Sky, 2026-09-02, pointing at the folder these have always lived in:
 * "Incentive Program Payout Reports". Twenty-eight of them, one per fortnight, saved by hand.
 *
 * WHY IT FIRES ON APPROVAL RATHER THAN FROM A BUTTON. Approval is the moment the numbers stop
 * moving: `rows` here is the exact array being written to `crew_incentive_history`, so the PDF, the
 * record and the Capstone export cannot disagree — they are one source. A button files whatever is
 * on screen at the time somebody remembers to press it, which is how the existing folder ended up
 * with `8.3.26-8.16.26.pdf`, `07.06.26-07.19.26.pdf` and one saved as `...6.7.26pdf` with the dot
 * missing. Naming it from the frozen period ends that.
 *
 * A DRIVE FAILURE MUST NOT FAIL THE APPROVAL, and this is the important one. By the time this runs
 * the history rows are already written and a period cannot be approved twice — so throwing here
 * would show an error for work that actually succeeded, and the obvious retry would come back
 * "already a closed record". The PDF is a BYPRODUCT of the record, never a condition of it. Every
 * failure is caught and reported alongside the success.
 *
 * SCOPE WARNING for whoever touches this next: DriveApp is the only Drive call in the engine, and
 * adding it required revoking the project's authorization and re-consenting, because Apps Script
 * does not re-prompt for a scope added to an already-authorized project. If this silently stops
 * filing, that is the first thing to check — `?action=pdf_check` answers it directly. */

/* The archive Sky named. A CONSTANT with a config override, the same shape as ENGINE_URL_FALLBACK:
   the folder moves about once a decade, and a GX Core read on the approval path that fails would
   otherwise cost the filing at exactly the moment the record is being made. */
var PAYOUT_FOLDER_ID = '1rQAQsRDwzh0VvUWEqytdSuNtoHAz-fYW';
function payoutFolderId_() {
  var v = '';
  try { v = String(GXCore.getKv('cfg.crewPayoutFolder') || ''); } catch (e) {}
  return v || PAYOUT_FOLDER_ID;
}

/* MMDDYY-MMDDYY, matching the file Sky pointed at ("Incentive Dashboard - 033026-041226.pdf") and
   the browser-print name in crew.js. Both derive it; neither invents it. */
function payoutMMDDYY_(iso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? m[2] + m[3] + m[1].slice(2) : '';
}
function payoutFileName_(ppStart, ppEnd) {
  /* A practice key is not a date, so payoutMMDDYY_ returns '' for it and the whole name collapses
     to '' — which used to be the "could not build a filename" refusal and would have failed the
     filing silently-ish on every rehearsal. The rehearsed fortnight is the name; the prefix is what
     stops the file being mistaken for the record, INCLUDING on paper and in a folder listing sorted
     by name, where a color or a banner is no help at all. */
  var prac = isPracticePeriod_(ppStart);
  var a = payoutMMDDYY_(prac ? practiceSource_(ppStart) : ppStart), b = payoutMMDDYY_(ppEnd);
  return (a && b) ? (prac ? 'PRACTICE - ' : '') + 'Incentive Dashboard - ' + a + '-' + b : '';
}

/* WHERE A PRACTICE PAYOUT PDF GOES: a `Practice` subfolder of the archive, created the first time
   one is filed. Not the archive itself — Sky has 28 fortnights of payout reports in there and a
   rehearsal must not land beside them, whatever it is called. Not a separate top-level folder
   either: the point of filing it at all is to prove the Drive write works, and proving it against
   a different parent proves less. A failure to make the subfolder is a failure to file, reported
   like any other; it must never fall back to the real folder. */
function practiceFolder_(parent) {
  var it = parent.getFoldersByName('Practice');
  return it.hasNext() ? it.next() : parent.createFolder('Practice');
}

/* The report itself, built from the frozen rows. Deliberately plain and light: this is a document
   that gets printed, filed and read on paper, not the dashboard. Column order follows the screen so
   the two read the same way. */
function payoutHtml_(pp, ppEnd, rows, split, total, by, at, overrides, spiffInfo) {
  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function money(v) { return wfMoney_(v); }
  /* Same rule as the payroll cell, applied to every money column: a BLANK is "the source did not
     record this", and $0.00 is "this was zero". The gen1 reports carry neither sales nor SPIFF, so
     rendering them through wfMoney_ filled the table with $0.00 figures nobody ever measured. */
  function cash(v) {
    return String(v == null ? '' : v) === '' ? '<span style="color:#999">&mdash;</span>' : wfMoney_(v);
  }
  function num(v, d) {
    if (v === '' || v == null) return '';
    var n = Number(v); return isNaN(n) ? String(v) : n.toFixed(d == null ? 0 : d);
  }
  var TH = 'style="text-align:left;padding:5px 8px;border-bottom:1.5px solid #666;' +
           'font-size:9.5px;text-transform:uppercase;letter-spacing:.05em;color:#333"';
  var TD = 'style="padding:4px 8px;border-bottom:1px solid #e4e4e4;font-size:10.5px"';
  var TDR = 'style="padding:4px 8px;border-bottom:1px solid #e4e4e4;font-size:10.5px;text-align:right"';

  function section(label, want, cols) {
    var mine = rows.filter(function (r) { return r[2] === want; });
    if (!mine.length) return '';
    mine.sort(function (a, b) { return String(a[4] || '').localeCompare(String(b[4] || '')); });
    return '<h3 style="margin:16px 0 5px;font-size:12px;text-transform:uppercase;' +
      'letter-spacing:.06em;color:#222">' + esc(label) + '</h3>' +
      '<table style="border-collapse:collapse;width:100%">' +
      '<tr>' + cols.map(function (c) { return '<th ' + TH + '>' + esc(c.h) + '</th>'; }).join('') + '</tr>' +
      mine.map(function (r) {
        return '<tr>' + cols.map(function (c) {
          return '<td ' + (c.r ? TDR : TD) + '>' + c.v(r) + '</td>';
        }).join('') + '</tr>';
      }).join('') + '</table>';
  }
  /* The paid figure is column 14 and carries any override; 18 is what the math produced. A row where
     they differ is marked, so the paper says which numbers a person decided — the same claim the
     approval email makes, and the reason a payroll printout in grayscale still has to show it. */
  /* '' AND 0 ARE DIFFERENT CLAIMS, and on a payroll document the difference is the whole point.
     The oldest imported report (`gen1`, 2025-08-04) has NO payroll column at all — all 37 rows carry
     an empty payroll with real bonus figures beside them. Rendering that through `Number(x) || 0`
     prints "$0.00" against every name and a $0.00 total, which does not say "this report predates
     the column"; it says nobody was paid. */
  var anyPayroll = rows.some(function (r) { return String(r[14] == null ? '' : r[14]) !== ''; });
  var paidCell = function (r) {
    var raw = String(r[14] == null ? '' : r[14]);
    if (raw === '') return '<span style="color:#999">&mdash;</span>';
    var paid = Number(r[14]) || 0, computed = Number(r[18]) || 0;
    var mark = (String(r[19] || '') !== '' || (String(r[18] || '') !== '' && paid !== computed))
      ? ' <span style="color:#8a6d10">&#9670;</span>' : '';
    return '<strong>' + money(paid) + '</strong>' + mark;
  };
  var budCols = [
    { h: 'Name',     v: function (r) { return esc(r[4]); } },
    { h: 'Store',    v: function (r) { return esc(r[5]); } },
    { h: 'Txn',      v: function (r) { return num(r[7]); },   r: 1 },
    { h: 'Sales',    v: function (r) { return cash(r[8]); },  r: 1 },
    { h: 'Disc %',   v: function (r) { return num(r[9], 2); },r: 1 },
    { h: 'AOV',      v: function (r) { return cash(r[10]); }, r: 1 },
    { h: 'SPIFF',    v: function (r) { return cash(r[11]); }, r: 1 },
    { h: 'Bonus',    v: function (r) { return cash(r[12]); }, r: 1 },
    { h: 'Payroll',  v: paidCell, r: 1 }
  ];
  var mgrCols = budCols.filter(function (c) { return c.h !== 'Txn'; });
  var admCols = [
    { h: 'Name',    v: function (r) { return esc(r[4]); } },
    { h: 'Sales',   v: function (r) { return cash(r[8]); }, r: 1 },
    { h: 'Bonus',   v: function (r) { return cash(r[12]); }, r: 1 },
    { h: 'Payroll', v: paidCell, r: 1 }
  ];

  /* ON THE PAGE ITSELF, not only in the filename. A PDF gets detached from its folder the moment
     somebody emails it or prints it, and this document's whole job is to look like the authoritative
     record of what was paid. The band survives grayscale because it is a word, not a color — the
     same argument the override diamond is here for. */
  var isPrac = isPracticePeriod_(pp);
  var ppLabel = isPrac ? practiceSource_(pp) : pp;
  return '<html><body style="font-family:Arial,Helvetica,sans-serif;color:#111;margin:0">' +
    (isPrac ? '<p style="margin:0 0 8px;padding:7px 10px;background:#7f1d1d;color:#fff;' +
       'font-size:12px;font-weight:bold;letter-spacing:.04em">PRACTICE &mdash; NOT A PAYROLL ' +
       'RECORD. A rehearsal of the ' + esc(ppLabel) + ' pay period. Nobody was paid from this ' +
       'document.</p>' : '') +
    '<h1 style="margin:0 0 2px;font-size:19px">Incentive Dashboard' +
      (isPrac ? ' <span style="font-size:13px;color:#7f1d1d">(practice)</span>' : '') + '</h1>' +
    '<p style="margin:0 0 2px;font-size:12px;color:#444">Pay period <strong>' + esc(ppLabel) +
      '</strong> &rarr; <strong>' + esc(ppEnd) + '</strong></p>' +
    '<p style="margin:0 0 14px;font-size:11px;color:#666">Approved by ' + esc(by) +
      ' on ' + esc(String(at).slice(0, 10)) + ' &middot; ' + rows.length + ' people</p>' +
    /* With no payroll column anywhere, the totals block would read $0.00 three times over. Show the
       BONUS total instead — which this report does carry — and say plainly why payroll is absent, so
       the document is honest about what its source recorded rather than quietly asserting zero. */
    (anyPayroll
      ? '<table style="border-collapse:collapse;margin-bottom:6px">' +
        [['Manager bonuses', split.manager], ['Budtender bonuses', split.budtender],
         ['Admin', split.admin]].map(function (x) {
          return '<tr><td style="padding:3px 26px 3px 0;font-size:12px;color:#444">' + x[0] + '</td>' +
            '<td style="text-align:right;font-size:12px;font-weight:700">' + money(x[1] || 0) + '</td></tr>';
        }).join('') +
        '<tr><td style="padding:6px 26px 0 0;font-size:13px;border-top:1px solid #999">Total</td>' +
        '<td style="text-align:right;font-size:15px;font-weight:700;border-top:1px solid #999">' +
          money(total) + '</td></tr>' +
        '</table>'
      : '<table style="border-collapse:collapse;margin-bottom:6px">' +
        '<tr><td style="padding:3px 26px 3px 0;font-size:12px;color:#444">Total bonus</td>' +
        '<td style="text-align:right;font-size:15px;font-weight:700">' +
          money(rows.reduce(function (a, r) { return a + (Number(r[12]) || 0); }, 0)) + '</td></tr>' +
        '</table>' +
        '<p style="border-left:3px solid #999;background:#f4f4f4;padding:7px 11px;margin:0 0 12px;' +
          'font-size:10.5px;color:#444">This report predates the payroll column. The source recorded ' +
          'a <strong>bonus</strong> for each person but not a separate payroll figure, so payroll is ' +
          'shown as &mdash; rather than as $0.00 &mdash; which would claim they were paid nothing.</p>') +
    (spiffInfo && spiffInfo.total != null
      ? '<p style="margin:0 0 10px;font-size:10.5px;color:#666">Vendor SPIFF included in bonus: ' +
        money(spiffInfo.total) + ' (vendor money — not payroll)</p>' : '') +
    /* Same claim as the email, in the medium that outlives it. */
    (overrides && overrides.rows && overrides.rows.length
      ? '<div style="border-left:3px solid #b8912a;background:#fdf6e3;padding:7px 11px;margin:0 0 12px">' +
        '<p style="margin:0 0 4px;font-size:11px;font-weight:700;color:#6b5210">&#9670; ' +
          overrides.rows.length + (overrides.rows.length === 1 ? ' figure was' : ' figures were') +
          ' set by hand</p>' +
        overrides.rows.map(function (o) {
          return '<p style="margin:0;font-size:10.5px;color:#4a3d18">' + esc(o.name) + ' &mdash; ' +
            money(o.paid) + ', was ' + money(o.computed) +
            (o.note ? ' &middot; ' + esc(o.note) : '') + '</p>';
        }).join('') + '</div>' : '') +
    section('Admin', 'admin', admCols) +
    section('Managers', 'manager', mgrCols) +
    section('Budtenders', 'budtender', budCols) +
    '<p style="margin:18px 0 0;font-size:9.5px;color:#888">Filed automatically by GX Crew when this ' +
      'pay period was approved. These figures are the frozen record of what was paid.</p>' +
    '</body></html>';
}

/* Writes the PDF and returns what happened — never throws. See the header: the record is already
   written by the time this runs, so a Drive problem is news, not a failure of the approval. */
function filePayoutPdf_(pp, ppEnd, rows, split, total, by, at, overrides, spiffInfo) {
  var name = payoutFileName_(pp, ppEnd);
  if (!name) return { ok: false, error: 'could not build a filename from ' + pp + '/' + ppEnd };
  try {
    var folder = DriveApp.getFolderById(payoutFolderId_());
    if (isPracticePeriod_(pp)) folder = practiceFolder_(folder);
    var html = payoutHtml_(pp, ppEnd, rows, split, total, by, at, overrides, spiffInfo);
    var blob = Utilities.newBlob(html, 'text/html', name + '.html').getAs('application/pdf');
    /* A RE-APPROVAL DOES NOT OVERWRITE THE ORIGINAL. Reopening a period and approving it again
       produces different figures on purpose (that is what the void trail records), and the file
       that was filed at the time is part of the paper record. Two files with the same name in one
       Drive folder is legal and unreadable, so the later one says what it is. */
    var final = name;
    if (folder.getFilesByName(name + '.pdf').hasNext()) {
      final = name + ' (reapproved ' + String(at).slice(0, 10) + ')';
    }
    blob.setName(final + '.pdf');
    var f = folder.createFile(blob);
    return { ok: true, name: final + '.pdf', id: f.getId(), url: f.getUrl() };
  } catch (e) {
    var msg = String((e && e.message) || e);
    return { ok: false, error: msg,
             fix: /permission|authoriz|scope/i.test(msg)
               ? 'Drive access is not granted to this deployment. Apps Script does not re-prompt ' +
                 'for a scope added to an already-authorized project: revoke GX Crew at ' +
                 'myaccount.google.com/permissions, then run pdfSelfTest() from the editor and ' +
                 'accept the consent screen. The engine is down between those two steps.'
               : '' };
  }
}

/* Answers "is Drive actually working" without approving anything — the route to reach for when a
   period is approved and no file appears. Writes a real file, because a permission that looks fine
   until the write is the failure this exists to catch, then removes it. */
function pdfCheck_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var out = { folder_id: payoutFolderId_(), effective_user: '' };
  try { out.effective_user = Session.getEffectiveUser().getEmail(); } catch (e) {}
  try {
    var folder = DriveApp.getFolderById(out.folder_id);
    out.folder_name = folder.getName();
    var blob = Utilities.newBlob('<html><body><h1>GX Crew Drive check</h1></body></html>',
                                 'text/html', 'gx-crew-drive-check.html').getAs('application/pdf');
    blob.setName('gx-crew-drive-check.pdf');
    var f = folder.createFile(blob);
    out.wrote = f.getName(); out.id = f.getId();
    f.setTrashed(true);
    out.cleaned_up = true;
    out.ok = true;
    out.note = 'Drive is authorized and the folder is writable.';
  } catch (e) {
    out.ok = false;
    out.error = String((e && e.message) || e);
    out.fix = 'Revoke GX Crew at myaccount.google.com/permissions, then run pdfSelfTest() from the ' +
              'Apps Script editor and accept the consent screen. Apps Script does not re-prompt for ' +
              'a scope added to an already-authorized project. The engine is down between those two steps.';
  }
  return out;
}

/* FILE THE PDF FOR A PERIOD THAT IS ALREADY APPROVED — the backfill, and the only honest way to
 * test the filing without approving something.
 *
 * Approval is the normal trigger, and approving is immutable, so there is no "run it again to see"
 * on the real path. This reads the FROZEN rows straight out of crew_incentive_history and renders
 * the same report from them — which is the same source approval uses, one moment later.
 *
 * IT REFUSES A PERIOD THAT IS NOT IN HISTORY. That is what keeps it a backfill rather than a second
 * way to produce payout documents: it can only ever file a record that already exists, so nothing
 * it writes can disagree with what was paid. It is also why it needs no approver check — it decides
 * nothing.
 *
 * `dry=1` reports what it WOULD file, including whether that name is already in the folder, and
 * writes nothing. Twenty-seven historical periods predate this feature and have no filed PDF; this
 * is how they get one. */
function pdfFile_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var pp = String(p.pp_start || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };

  var all = readTab_(incTab_(HISTORY_TAB, pp), HISTORY_HEADERS).filter(function (r) { return r.pp_start === pp; });
  if (!all.length) {
    return { ok: false, error: pp + ' is not an approved period — there is no frozen record to file. ' +
                                'This route only ever files a record that already exists.' };
  }
  var ppEnd = all[0].pp_end || '';
  /* Back into HISTORY_HEADERS order, because payoutHtml_ reads the row BY INDEX — the same
     positional contract incentiveApprove_ writes and incentiveUnapprove_ reads. */
  var rows = all.map(function (o) {
    return HISTORY_HEADERS.map(function (h) { return o[h] == null ? '' : o[h]; });
  });
  function sectionTotal(name) {
    return Math.round(rows.reduce(function (a, r) {
      return a + (r[2] === name ? (Number(r[14]) || 0) : 0);
    }, 0) * 100) / 100;
  }
  var split = { manager: sectionTotal('manager'), budtender: sectionTotal('budtender'),
                admin: sectionTotal('admin') };
  var total = Math.round((split.manager + split.budtender + split.admin) * 100) / 100;
  var overrides = { rows: [], net: 0 };
  rows.forEach(function (r) {
    var paid = Number(r[14]) || 0, computed = Number(r[18]) || 0;
    if (String(r[19] || '') !== '' || (String(r[18] || '') !== '' && paid !== computed)) {
      overrides.rows.push({ name: r[4] || '', paid: paid, computed: computed, note: String(r[19] || '') });
      overrides.net += (paid - computed);
    }
  });
  overrides.net = Math.round(overrides.net * 100) / 100;
  var spiffTotal = Math.round(rows.reduce(function (a, r) { return a + (Number(r[11]) || 0); }, 0) * 100) / 100;
  /* Whoever approved it, off the record itself — not whoever is running the backfill. */
  var wf = wfGet_(pp) || {};
  var by = wf.decided_by || String(all[0].source_file || '').replace(/^approved by /, '') || 'GX Crew';
  var at = wf.decided_at || all[0].imported_at || '';

  var name = payoutFileName_(pp, ppEnd);
  if (String(p.dry || '') === '1') {
    var exists = false, fid = payoutFolderId_(), fname = '';
    try {
      var fo = DriveApp.getFolderById(fid);
      fname = fo.getName();
      exists = fo.getFilesByName(name + '.pdf').hasNext();
    } catch (e) { return { ok: false, error: String((e && e.message) || e), folder_id: fid }; }
    return { ok: true, dry_run: true, pp_start: pp, pp_end: ppEnd, rows: rows.length,
             payroll_total: total, split: split, spiff_total: spiffTotal,
             overrides: overrides, approved_by: by, approved_at: at,
             folder_id: fid, folder_name: fname,
             would_file: name + '.pdf', already_there: exists,
             note: 'nothing written — drop dry=1 to file it' };
  }
  var r = filePayoutPdf_(pp, ppEnd, rows, split, total, by, at, overrides, { total: spiffTotal });
  return { ok: !!r.ok, pp_start: pp, pp_end: ppEnd, rows: rows.length, payroll_total: total,
           split: split, overrides: overrides, pdf: r };
}

/* Run THIS from the editor after revoking, to force the consent screen for the Drive scope.
   It throws on failure on purpose — pdfCheck_ catches and reports, which is right for a route and
   wrong for the one function whose entire job is to surface an authorization error. */
function pdfSelfTest() {
  var r = pdfCheck_({ secret: PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET') });
  if (!r.ok) throw new Error('Drive check failed: ' + r.error);
  Logger.log('Drive OK — folder "%s" (%s)', r.folder_name, r.folder_id);
  return r;
}

/* ══ Backups — a dated copy of Crew's whole spreadsheet, weekly and on every approval ═════════════
 *
 * WHY THIS EXISTS (Sky, 2026-09-11, "find out where the payroll record is actually backed up"). The
 * answer was NOTHING. Every approved pay period lives in one spreadsheet in Sky's My Drive, shared with
 * nobody, copied nowhere. Sheets' version history can roll a bad write back — the whole file at once,
 * by hand, a procedure written down nowhere — and the payout PDFs are a paper trail nothing can read
 * back into rows. Nothing at all survived losing the account.
 *
 * WHERE THE COPIES GO: a SHARED DRIVE, Sky's call. A shared drive belongs to the company, not to a
 * person, so it survives anything that happens to any one account — which was the only failure nothing
 * covered. The folder is `cfg.crewBackupFolder` in GX Core kv, remembered locally the moment it has
 * been read once, so a GX Core blip at 3am does not cost the week's copy.
 *
 * THERE IS NO DEFAULT FOLDER, deliberately — unlike the payout PDFs. A fallback into My Drive would
 * look exactly like a working backup while protecting against half of what it was built for. Unset,
 * it refuses, records that it refused, and the Monday recap says so.
 *
 * TWO KINDS OF COPY, and only one of them rotates:
 *   · weekly   — Sunday 03:00 store time, the newest BACKUP_KEEP_WEEKLY kept, older ones TRASHED
 *                (never deleted outright — the shared drive's trash holds them another 30 days).
 *   · approved — taken the moment a real period is approved, when the record stops moving. NEVER
 *                rotated: a bug that sat unnoticed for three months would otherwise rotate out every
 *                good weekly copy, and these are what is left when it does.
 *
 * IT READS THE SHEET BY ITS STORED ID AND NEVER THROUGH crewSheet_(). That helper CREATES a fresh,
 * empty spreadsheet when it cannot open the real one — which is right for the roster and exactly
 * wrong here: a backup of a brand-new empty file, rotating the good copies out one Sunday at a time.
 * And if the source has no approved pay rows at all, the copy is still made but NOTHING is rotated.
 *
 * NEVER THROWS, and never fails an approval — same rule as filePayoutPdf_: by the time it runs the
 * record is written. Every attempt records its outcome (BACKUP_LAST_PROP), because a weekly job that
 * fails in front of nobody is indistinguishable from one that worked. `?action=backup_check` reads it.
 *
 * Needs no new permission: DriveApp (the payout PDFs) and ScriptApp (the nightly scan) are both
 * already in the grant — see tests/oauth_scopes_test.js. */
var BACKUP_FOLDER_KEY  = 'cfg.crewBackupFolder';
var BACKUP_FOLDER_PROP = 'CREW_BACKUP_FOLDER';   // last folder id GX Core confirmed
var BACKUP_LAST_PROP   = 'CREW_LAST_BACKUP';
var BACKUP_KEEP_WEEKLY = 12;
var BACKUP_PREFIX      = 'GX Crew backup · ';
var BACKUP_STALE_DAYS  = 8;                      // a weekly job is late after a week and a day

/* The folder id, or '' when nobody has set one. A live read wins and is remembered; the remembered
   one covers a failed read. Never a constant. */
function backupFolderId_() {
  var props = PropertiesService.getScriptProperties();
  var v = '', readOk = false;
  try { v = String(GXCore.getKv(BACKUP_FOLDER_KEY) || '').trim(); readOk = true; } catch (e) {}
  if (readOk) {
    try {
      if (v) props.setProperty(BACKUP_FOLDER_PROP, v); else props.deleteProperty(BACKUP_FOLDER_PROP);
    } catch (e) {}
    return v;
  }
  return String(props.getProperty(BACKUP_FOLDER_PROP) || '');
}

/* 'weekly' or 'approved <pp>' → the file name. Stamped to the minute in store time so a hand run and
   the Sunday run on the same day are two names, not one ambiguous pair. */
function backupName_(kind, when) {
  return BACKUP_PREFIX + Utilities.formatDate(when || new Date(), 'America/Los_Angeles', 'yyyy-MM-dd HHmm') +
         ' · ' + kind;
}

/* WHICH files a weekly run may trash: weekly copies only, beyond the newest `keep`. Pure, so the
   rule is pinned by a test — an approval copy or a stranger's file in the folder must never match. */
function backupPrunePlan_(files, keep) {
  var weekly = files.filter(function (f) {
    return f.name.indexOf(BACKUP_PREFIX) === 0 && / · weekly$/.test(f.name);
  }).sort(function (a, b) { return b.created - a.created; });
  return weekly.slice(keep).map(function (f) { return f.id; });
}

/* Anything in a shared drive has no owner. Used to REPORT where the copies are, never to refuse —
   a copy in My Drive still covers a bad write, just not a lost account. */
function backupInSharedDrive_(folder) {
  try { return folder.getOwner() === null; } catch (e) { return null; }
}

function backupCrewSheet_(kind) {
  var at = new Date();
  var out = { ok: false, at: at.toISOString(), kind: kind };
  function note(res) {
    /* Scrubbed at the write — and this log has a SECOND reader that is not a reply. `backupHealth_`
       folds `last.error` into its reason, and the Monday recap renders that reason into an EMAIL
       (the red backup card). A scrub applied only at `backup_check` would have left that one open. */
    try { PropertiesService.getScriptProperties().setProperty(BACKUP_LAST_PROP, scrubSecrets_(JSON.stringify(res))); }
    catch (e) { /* the record is a nicety; never fail the backup over it */ }
    return res;
  }
  var folderId = backupFolderId_();
  if (!folderId) {
    out.error = 'no backup folder is set';
    out.fix = 'Create a shared drive (or a folder in one), then set ' + BACKUP_FOLDER_KEY +
              ' to its folder id in GX Core.';
    return note(out);
  }
  out.folder_id = folderId;
  var ssId = String(PropertiesService.getScriptProperties().getProperty(CREW_SHEET_ID_PROP) || '');
  if (!ssId) { out.error = 'Crew has no spreadsheet id on record — nothing to back up'; return note(out); }
  try {
    var src = DriveApp.getFileById(ssId);
    var folder = DriveApp.getFolderById(folderId);
    out.folder_name = folder.getName();
    out.in_shared_drive = backupInSharedDrive_(folder);
    /* Is there a real record in the source? A copy is taken either way; rotation is not. */
    var hist = 0;
    try {
      var hs = SpreadsheetApp.openById(ssId).getSheetByName(HISTORY_TAB);
      hist = hs ? Math.max(0, hs.getLastRow() - 1) : 0;
    } catch (e) {}
    out.history_rows = hist;
    var copy = src.makeCopy(backupName_(kind, at), folder);
    out.ok = true;
    out.name = copy.getName(); out.id = copy.getId(); out.url = copy.getUrl();
  } catch (e) {
    var msg = String((e && e.message) || e);
    out.error = msg;
    if (/permission|access|not found|authoriz/i.test(msg)) {
      out.fix = 'Check that the account GX Crew runs as is a Content manager (or Manager) on that ' +
                'shared drive, and that ' + BACKUP_FOLDER_KEY + ' is the right folder id.';
    }
    return note(out);
  }
  /* Rotation — weekly runs only, and never on a source that looks empty. */
  out.pruned = 0;
  if (kind === 'weekly') {
    if (!out.history_rows) {
      out.prune_skipped = 'the source has no approved pay rows — kept every older copy';
    } else {
      try {
        var files = [], it = folder.getFiles();
        while (it.hasNext()) {
          var f = it.next();
          files.push({ id: f.getId(), name: f.getName(), created: f.getDateCreated().getTime() });
        }
        backupPrunePlan_(files, BACKUP_KEEP_WEEKLY).forEach(function (id) {
          DriveApp.getFileById(id).setTrashed(true);
          out.pruned++;
        });
      } catch (e) {
        /* The copy landed; rotation is housekeeping. Say so, keep ok. */
        out.prune_error = String((e && e.message) || e);
      }
    }
  }
  return note(out);
}

/* Trigger entry point (Sunday 03:00). */
function weeklyBackup() { return backupCrewSheet_('weekly'); }

/* Editor-runnable. THROWS on failure so the execution log reads Failed — see sendDigestNow. */
function backupNow() {
  var r = backupCrewSheet_('manual');
  if (!r.ok) throw new Error('Backup failed: ' + r.error + (r.fix ? ' — ' + r.fix : ''));
  Logger.log('Backed up to "%s" in "%s"', r.name, r.folder_name);
  return r;
}

/* Is the backup healthy? The one answer the recap and backup_check both read, so they cannot
   disagree. `ok:false` with a reason for: no folder, last attempt failed, never run, or late. */
function backupHealth_() {
  var last = null;
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(BACKUP_LAST_PROP);
    if (raw) last = JSON.parse(raw);
  } catch (e) {}
  var folder = '';
  try { folder = backupFolderId_(); } catch (e) {}
  if (!folder) return { ok: false, reason: 'No backup folder is set, so the payroll record is not being copied anywhere.', last: last };
  if (!last) return { ok: false, reason: 'A backup folder is set but no backup has run yet.', last: null };
  if (!last.ok) return { ok: false, reason: 'The last backup failed: ' + (last.error || 'unknown error') + '.', last: last };
  var ageDays = (Date.now() - new Date(last.at).getTime()) / 86400000;
  if (ageDays > BACKUP_STALE_DAYS) {
    return { ok: false, reason: 'The last backup was ' + Math.floor(ageDays) + ' days ago — the weekly run has stopped.', last: last };
  }
  return { ok: true, last: last };
}

/* ?action=backup_check — read-only. What is set, where it is, what the last attempt did, and what
   copies exist. `backup_now` (confirm=yes) runs one on demand. Both deploy-secret. */
function backupCheck_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var h = backupHealth_();
  var out = { ok: true, healthy: h.ok, problem: h.ok ? '' : h.reason, last_attempt: h.last,
              folder_id: backupFolderId_(), keep_weekly: BACKUP_KEEP_WEEKLY };
  if (out.folder_id) {
    try {
      var folder = DriveApp.getFolderById(out.folder_id);
      out.folder_name = folder.getName();
      out.in_shared_drive = backupInSharedDrive_(folder);
      var copies = [], it = folder.getFiles();
      while (it.hasNext()) {
        var f = it.next();
        if (f.getName().indexOf(BACKUP_PREFIX) === 0) copies.push(f.getName());
      }
      out.copies = copies.sort().reverse();
    } catch (e) { out.folder_error = String((e && e.message) || e); }
  }
  var triggers = [];
  try {
    ScriptApp.getProjectTriggers().forEach(function (t) { triggers.push(t.getHandlerFunction()); });
  } catch (e) {}
  out.weekly_trigger_installed = triggers.indexOf('weeklyBackup') >= 0;
  return out;
}

/* ══ Approval — who prepares, who decides, and how a mistake gets undone ══════════════════════════
 *
 * Mike prepares a closed period; Sky approves it. Before this, anyone with edit rights approved
 * their own work and nobody was told, which is not an approval process — it is a button.
 *
 *     draft ──Mike sends──► pending ──Sky approves──► approved   (immutable, in history)
 *       ▲                      │
 *       └──Sky sends back──────┘  with a reason
 *
 * SENDING LOCKS THE INPUTS. Otherwise the numbers Sky approves are not necessarily the ones Mike
 * sent — an attendance tick between the email and the click would change what gets frozen, and
 * nothing would say so.
 *
 * SENDING BACK IS A FIRST-CLASS ACTION, not an escape hatch. Nothing has been written to history at
 * that point, so there is nothing to undo — which is the whole reason approval is the only thing
 * that writes. The reason and both timestamps stay on the period, so one that bounced twice shows
 * that it did.
 *
 * APPROVAL IS THE IRREVERSIBLE ONE, and `incentive_unapprove` is the break-glass. It VOIDS rather
 * than deletes: every row it removes is copied to crew_incentive_voided first, with who did it and
 * why. Break glass, and there is glass on the floor afterwards.
 *
 * IT IS A BUTTON NOW, AND IT WAS NOT — this comment used to say "DEPLOY-SECRET ONLY, not a button
 * anywhere, because a screen that can un-pay people is a screen where that happens by accident."
 * That reasoning was sound about the RISK and wrong about who carries it. The only person who could
 * reopen a period was whoever had the deploy secret and a shell, which is not Sky — so correcting
 * his own approval required someone else to run a curl for him (Sky, 2026-09-02:
 * "need a way to break glass and edit past pp's, only me").
 *
 * What actually keeps it safe is not the absence of a button, it is WHO the button is for and what
 * it costs to press: APPROVER-ONLY (the same cfg.crewApprover gate as Approve — Mike prepares, he
 * cannot un-pay), a typed reason that is refused if empty, an explicit confirm, and every voided
 * row kept and readable through `incentive_voided`. The deploy-secret path still works for tooling.
 *
 * The accident this guards against is a mis-click, and a mis-click cannot produce a sentence
 * explaining why the period is being reopened. */

/**
 * ?action=incentive_practice_reset&confirm=yes — wipe the rehearsal and start again.
 *
 * WITHOUT THIS THE PRACTICE PERIOD IS SINGLE-USE. Approving it freezes it, exactly as approving a
 * real period does, and from then on it is a read-only record — so the second time anybody wanted
 * to rehearse a close there would be nothing to rehearse it on. Reopening (break glass) is part of
 * what is being rehearsed and deliberately does NOT clear it: a voided period is a real state with
 * its own screen, and collapsing "reopen" into "reset" would remove the one thing break glass has
 * to be practiced on.
 *
 * IT CANNOT REACH A REAL TAB, and that is structural rather than careful. The names it clears are
 * built by `incTab_` from this file's own constants with a key it constructs itself; nothing the
 * caller sends chooses a sheet. A request naming a real period does not clear that period — it
 * clears the practice tabs, because that is the only thing this function can name.
 *
 * DELETES THE SHEETS RATHER THAN THE ROWS. `sheetOf_` recreates them with correct headers on next
 * use, so a reset also repairs a practice tab whose headers drifted — and there is no partial state
 * where some rows survive a half-finished delete. Gone is gone; nothing here is a record.
 *
 * Editor-level, not approver-level, on purpose: preparing is Mike's job and so is rehearsing it,
 * and nothing this touches has ever paid anybody. It is still confirm-gated so it cannot happen on
 * a stray page load.
 */
function incentivePracticeReset_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canEdit_(auth)) return { ok: false, error: 'read-only' };

  /* The key is built here, from the configured source window — never taken from the request. */
  var src = practiceSourceStart_();
  if (!src) return { ok: false, error: 'there is no completed pay period to practice on yet' };
  var key = practiceKeyFor_(src);

  var ss = crewSheet_().getParent();
  var names = [HISTORY_TAB, INPUTS_TAB, WF_TAB, VOID_TAB, SCHEME_TAB, GOALS_TAB].map(function (t) {
    return incTab_(t, key);
  });
  /* BELT AND BRACES, and cheap: every name must carry the suffix. incTab_ already guarantees it —
     this is what makes the guarantee survive somebody later adding a sixth tab to the list above
     and passing the wrong key by accident. A refusal here is a bug, not a user error, so it says so. */
  var wrong = names.filter(function (n) { return !/_practice$/.test(n); });
  if (wrong.length) {
    return { ok: false, error: 'refusing to clear ' + wrong.join(', ') + ' — not a practice tab. '
           + 'This is a bug in incentive_practice_reset, not something you did.' };
  }

  var found = names.filter(function (n) { return !!ss.getSheetByName(n); });
  if (String(p.confirm || '') !== 'yes') {
    return { ok: true, dry_run: true, pp_start: key, practice_of: src, tabs: found,
             note: found.length ? 'nothing cleared — re-send with confirm=yes'
                                : 'nothing to clear; the practice period has never been used' };
  }

  var cleared = [];
  found.forEach(function (n) {
    var sh = ss.getSheetByName(n);
    if (sh) { ss.deleteSheet(sh); cleared.push(n); }
  });
  return { ok: true, pp_start: key, practice_of: src, cleared: cleared,
           note: cleared.length ? 'the practice period is empty again — it reopens as a fresh draft'
                                : 'it was already empty' };
}

var WF_TAB = 'crew_incentive_workflow';
var WF_HEADERS = ['pp_start', 'status', 'sent_by', 'sent_at', 'decided_by', 'decided_at',
                  'note', 'token', 'token_expires', 'sent_total'];
var VOID_TAB = 'crew_incentive_voided';

function wfSheet_(pp) { return sheetOf_(incTab_(WF_TAB, pp), WF_HEADERS); }

function wfGet_(pp) {
  var rows = readTab_(incTab_(WF_TAB, pp), WF_HEADERS);
  for (var i = 0; i < rows.length; i++) if (rows[i].pp_start === pp) return rows[i];
  return null;
}

function wfSet_(pp, patch) {
  var sh = wfSheet_(pp);
  var rows = readTab_(incTab_(WF_TAB, pp), WF_HEADERS);
  var idx = -1;
  for (var i = 0; i < rows.length; i++) if (rows[i].pp_start === pp) { idx = i; break; }
  var cur = idx >= 0 ? rows[idx] : { pp_start: pp, status: 'draft' };
  Object.keys(patch).forEach(function (k) { cur[k] = patch[k] == null ? '' : String(patch[k]); });
  var line = WF_HEADERS.map(function (h) { return cur[h] == null ? '' : cur[h]; });
  if (idx >= 0) sh.getRange(idx + 2, 1, 1, WF_HEADERS.length).setValues([line]);
  else          sh.getRange(sh.getLastRow() + 1, 1, 1, WF_HEADERS.length).setValues([line]);
  sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 1).setNumberFormat('@');
  return cur;
}

/* PUT A PERIOD BACK WHERE IT WAS after a send that mailed nobody.
 *
 * Restores the status and CLEARS THE TOKEN. Clearing matters as much as the status: the token is
 * single-use and bound to the total that was sent, so leaving a live one behind after a failed
 * send means a later, legitimate send mints a second token while the first is still valid — two
 * standing keys to the same payroll, which is the thing the 72-hour expiry exists to limit.
 *
 * `prev` is whatever wfGet_ returned BEFORE the send; a period that had no row at all goes back to
 * `draft`, which is what wfSet_ would have created it as. Deliberately not a delete — a period that
 * has been sent back carries a note somebody wrote, and a failed send must not destroy it. */
function wfUnsend_(pp, prev) {
  try {
    wfSet_(pp, { status: (prev && prev.status) || 'draft',
                 sent_by: (prev && prev.sent_by) || '',
                 sent_at: (prev && prev.sent_at) || '',
                 token: '', token_expires: '', sent_total: '' });
  } catch (e) { /* the send already failed; do not mask that with a rollback error */ }
}

/* ONE LOCK AROUND EVERY CHECK-THEN-WRITE ON A PAY PERIOD (2026-09-14).
 *
 * Every pay route guarded a SEQUENTIAL replay — "already a closed record", "already sent for
 * approval" — and none took a lock, so two executions that both read the state before either wrote
 * both passed the guard. That is not hypothetical here: crew.js sends these writes with `retries`,
 * an Apps Script /exec call can stall 18-34s on its first hop and still run afterwards, and
 * abandoning a JSONP attempt cancels nothing. Eight parallel `health` calls to this engine finished
 * within 10ms of each other the same day, so two executions of this script really do overlap.
 * Unlocked, the pair appended every approved row twice (a Capstone file that pays everyone double),
 * sent two approval emails with two tokens, and — the worst of them — let a second reopen delete by
 * row numbers the first had already shifted, which deletes a LATER period's paid rows.
 *
 * SHORT ON PURPOSE. Callers take it around the re-check and the sheet writes only — never around
 * the performance fetch, the Drive filing, the backup or an email — because it is the SCRIPT lock
 * and `writeAttrs_` waits on the same one for every roster edit.
 *
 * FLUSHED BEFORE RELEASE. Sheets batches writes; without the flush the execution that was waiting
 * can take the lock and re-read the state from before this one wrote, which is the race again.
 *
 * A lock it cannot get is a REFUSAL, not a throw: nothing was written, and the person at the screen
 * is told so in words rather than seeing "Lock timeout". */
function withPayLock_(fn, waitMs) {
  var lock = LockService.getScriptLock();
  var got = false;
  try { got = lock.tryLock(waitMs || 30000); } catch (e) { got = false; }
  if (!got) {
    return { ok: false, busy: true,
             error: 'another change to this pay period was still being written, so nothing was saved — ' +
                    'reload the period, check it, and try again' };
  }
  try {
    var out = fn();
    SpreadsheetApp.flush();
    return out;
  } finally {
    lock.releaseLock();
  }
}

/* ONE-TIME REQUEST IDS FOR PAY WRITES (2026-09-14).
 *
 * withPayLock_ stops two copies of one write running AT THE SAME TIME. It cannot stop a copy that
 * stalled for minutes and lands AFTER somebody has acted on its twin, because by then the guard it
 * re-checks has a different answer:
 *
 *   Approve (attempt 1 stalls) → attempt 2 approves → Sky reopens → attempt 1 lands: approves AGAIN
 *   tick (attempt 1 stalls)    → attempt 2 ticks    → Mike unticks → attempt 1 lands: RE-TICKS
 *
 * Every attempt of one user action carries the same `request_id` — crew.js mints it once per click
 * and gx-client sends the same params object on every retry — and the engine remembers each id it
 * has DECIDED. A second arrival gets the first decision back, marked `already_applied`, and changes
 * nothing. That covers refusals as well as successes: an action the person was told was refused must
 * not quietly succeed later when its stalled twin finally runs.
 *
 * WHERE THE MEMORY LIVES. A tab in Crew's own spreadsheet, not ScriptProperties or CacheService:
 * CacheService may evict, and this is a payroll guard. The authoritative check is the sheet, read
 * INSIDE withPayLock_ and written before the lock is released and flushed, so it has exactly the
 * consistency the pay writes themselves have. CacheService is only a fast hint at the top of a
 * route, so a replay is answered before the ordinary guards ("already a closed record", "locked
 * pending approval") can call a request that already succeeded an error.
 *
 * KEPT 7 DAYS. An Apps Script execution cannot outlive six minutes and the longest retry chain in
 * crew.js is two 45-second attempts, so a week is not a tuning choice — it is "longer than anything
 * that could still be in flight" by a margin nobody has to think about. Rows are pruned from the top
 * once the tab passes 3,000.
 *
 * OPTIONAL. A request with no id behaves exactly as before, so deploy-secret tooling and a tab still
 * running an older crew.js keep working. A MALFORMED id is refused before anything runs. */
var PAYREQ_TAB = 'crew_pay_requests';
var PAYREQ_HEADERS = ['request_id', 'action', 'pp_start', 'decided_at', 'by', 'ok', 'result_json'];
var PAYREQ_KEEP_MS = 7 * 24 * 3600 * 1000;
var PAYREQ_PRUNE_AT = 3000;

/* { id } for a usable id, { id: '' } for none, { error } for one that cannot be trusted. */
function payReqId_(p) {
  var raw = p && p.request_id;
  if (raw == null || String(raw).trim() === '') return { id: '' };
  var id = String(raw).trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    return { id: '', error: 'this request carried a malformed request id, so nothing was saved — reload the page and try again' };
  }
  return { id: id };
}

/* Only the small, scalar parts of a response are kept for replay — enough for the screen to say
   what happened (rows written, total, who it went back to), never an email body or a PDF result. */
function payReqCompact_(res) {
  var out = {};
  Object.keys(res || {}).forEach(function (k) {
    var v = res[k];
    if (v == null || typeof v === 'number' || typeof v === 'boolean' ||
        (typeof v === 'string' && v.length <= 600)) { out[k] = v; return; }
    /* `saved` and `failed` are the attendance batch's answer about WHO — a replay that lost
       `failed` would tell the screen everybody was written. Both are lists of short strings. */
    if (k === 'split' || k === 'mailed' || k === 'saved' || k === 'failed') out[k] = v;
  });
  var s = JSON.stringify(out);
  return s.length <= 4000 ? out : { ok: !!(res && res.ok), error: res && res.error ? String(res.error).slice(0, 600) : undefined };
}

function payReqReplay_(hit, id, action) {
  if (hit.action !== action) {
    return { ok: false, error: 'this request id was already used for ' + hit.action + ', so nothing was saved — reload the page and try again' };
  }
  var out = {};
  Object.keys(hit.result || {}).forEach(function (k) { out[k] = hit.result[k]; });
  /* THE FIRST ANSWER DESCRIBES THE PAST. A late retry of a send that worked used to come back saying
     `status: pending` about a period that had since been sent back — true when the send ran, false
     by the time anybody read it, and the screen said "Already sent for approval" beside a period
     that was not. So the old status is kept as `status_then`, and `status` / `now` are read fresh:
     what the request did is history, where the period stands is not. */
  if (out.status !== undefined) { out.status_then = out.status; delete out.status; }
  var now = payReqNow_(action, hit.pp || out.pp_start || '', out.employee_id || '');
  if (now) {
    if (now.status) out.status = now.status;
    out.now = now;
  }
  out.ok = hit.ok;
  out.already_applied = true;
  out.request_id = id;
  out.applied_at = hit.decided_at;
  out.replay_note = 'this exact request was already handled at ' + hit.decided_at +
    ' (a retry arriving late) — nothing was changed again' +
    (now && now.status ? '; the period is ' + now.status + ' now' : '');
  return out;
}

/* Where things stand NOW, for a replay. A save reports the person's current inputs (which may have
   been changed since by another click); everything else reports the period's current status —
   `approved` if it is a closed record, else the workflow row's, else `draft`. Null if it cannot be
   read: a replay without it is still correct, just less informative. */
function payReqNow_(action, pp, eid) {
  if (!pp) return null;
  try {
    if (action === 'incentive_save') {
      if (!eid) return null;
      var i = inputsFor_(pp)[eid];
      return { inputs: i || { att: false, spiff: null, hours: null, payrollOverride: null, overrideNote: '' } };
    }
    /* A batch has no one person to report, so it reports the whole period's inputs as they stand
       — which is what the screen needs to adopt after a replay that landed late. */
    if (action === 'incentive_att_batch') return { inputs_by_id: inputsFor_(pp) };
    if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) return { status: 'approved' };
    var wf = wfGet_(pp);
    return { status: (wf && wf.status) || 'draft' };
  } catch (e) { return null; }
}

/* The fast hint. Never the reason a write goes ahead — a miss here just means "ask the sheet". */
function payReqCached_(rq, action) {
  if (!rq || !rq.id) return null;
  try {
    var v = CacheService.getScriptCache().get('payreq:' + rq.id);
    return v ? payReqReplay_(JSON.parse(v), rq.id, action) : null;
  } catch (e) { return null; }
}

/* The authoritative check. Call it ONLY inside withPayLock_. */
function payReqSeen_(rq, action) {
  if (!rq || !rq.id) return null;
  var sh = sheetOf_(PAYREQ_TAB, PAYREQ_HEADERS);
  var last = sh.getLastRow();
  if (last < 2) return null;
  var ids = sh.getRange(2, 1, last - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0]) !== rq.id) continue;
    var row = sh.getRange(i + 2, 1, 1, PAYREQ_HEADERS.length).getValues()[0];
    var result = {};
    try { result = JSON.parse(String(row[6] || '{}')); } catch (e) {}
    return payReqReplay_({ action: String(row[1]), pp: String(row[2]), decided_at: String(row[3]),
                           ok: String(row[5]) === 'yes', result: result }, rq.id, action);
  }
  return null;
}

/* Record a decision. Call it inside the same withPayLock_ as the payReqSeen_ that preceded it.
   Returns the sheet row, for payReqUpdate_. A failure to record is LOGGED, never thrown: the pay
   write it describes has already happened, and reporting it as an error invites the retry this
   exists to stop. */
function payReqRecord_(rq, action, pp, by, res) {
  if (!rq || !rq.id) return 0;
  try {
    var sh = sheetOf_(PAYREQ_TAB, PAYREQ_HEADERS);
    var now = new Date().toISOString();
    var compact = payReqCompact_(res);
    var row = sh.getLastRow() + 1;
    sh.getRange(row, 1, 1, PAYREQ_HEADERS.length).setValues([[
      rq.id, action, String(pp || ''), now, String(by || ''), res && res.ok ? 'yes' : 'no', JSON.stringify(compact)
    ]]);
    sh.getRange(row, 3, 1, 2).setNumberFormat('@');
    payReqCache_(rq.id, action, pp, now, !!(res && res.ok), compact);
    if (row - 1 > PAYREQ_PRUNE_AT) {
      var stamps = sh.getRange(2, 4, row - 1, 1).getValues();
      var cutoff = new Date().getTime() - PAYREQ_KEEP_MS, n = 0;
      while (n < stamps.length && new Date(String(stamps[n][0])).getTime() < cutoff) n++;
      if (n > 0) { sh.deleteRows(2, n); row -= n; }
    }
    return row;
  } catch (e) {
    Logger.log('pay request ' + rq.id + ' (' + action + ') was applied but could not be recorded: ' + e);
    return 0;
  }
}

/* Replace the recorded answer with the route's FINAL one — for approve and send, whose full answer
   (the PDF, the email) is only known after the lock is released. The id itself was recorded under
   the lock; this only improves what a replay says. Checks the row still holds the id, because a
   prune between the two calls moves rows up. */
function payReqUpdate_(rq, row, action, res) {
  if (!rq || !rq.id || !row) return;
  try {
    var sh = sheetOf_(PAYREQ_TAB, PAYREQ_HEADERS);
    if (String(sh.getRange(row, 1).getValue()) !== rq.id) return;
    var compact = payReqCompact_(res);
    sh.getRange(row, 6, 1, 2).setValues([[res && res.ok ? 'yes' : 'no', JSON.stringify(compact)]]);
    payReqCache_(rq.id, action, String(sh.getRange(row, 3).getValue()), String(sh.getRange(row, 4).getValue()),
                 !!(res && res.ok), compact);
  } catch (e) {
    Logger.log('pay request ' + rq.id + ': final answer not recorded: ' + e);
  }
}

function payReqCache_(id, action, pp, at, ok, result) {
  try {
    CacheService.getScriptCache().put('payreq:' + id,
      JSON.stringify({ action: action, pp: String(pp || ''), decided_at: at, ok: ok, result: result }), 21600);
  } catch (e) {}
}

/* WHO APPROVES — and why this is not a role check.
 *
 * The obvious answer was `role === 'owner'`, and it is wrong twice over. GX Core's role vocabulary
 * is viewer / editor / admin / director; there is no `owner`, so that check would have been false
 * for everybody and nothing could ever have been approved. And Crew is admin-only by design — Sky
 * and Mike hold the SAME grant — so no role can tell the approver from the preparer. That is the
 * exact situation Leaderboard solved with a hardcoded sky/mike allowlist in its source.
 *
 * So the approver is named in GX Core kv (`cfg.crewApprover`, a user_id or a comma-separated few).
 * That is a list, like Leaderboard's — but it is DATA Sky edits in the Command Center cockpit
 * rather than a constant that needs a deploy, which is the part that actually mattered.
 *
 * Unset, NOBODY can approve, and the screen says so. Failing closed is right here: the alternative
 * is a default that quietly lets the preparer approve their own work, which is the one outcome this
 * whole workflow exists to prevent. */
/* AN UNREADABLE SETTING IS NOT AN UNSET ONE. The catch here returns [], which every caller then
   reports as "no approver is configured — set cfg.crewApprover in the Command Center". When the
   setting IS set (it reads `sky`) and GX Core merely failed to answer, that message sends whoever
   read it to go and fix a value that was never wrong, while the real cause — a flaky read — is
   never named. Same rule this file already applies to the SPIFF read and the threshold read: a
   source that could not be read must not be frozen as an empty one.

   Reset at the top of every call rather than trusted from the last one: Apps Script reuses warm
   instances, so a module-level flag outlives the request that set it. */
var _approverReadFailed_ = false;
function approverIds_() {
  var raw = '';
  _approverReadFailed_ = false;
  try { raw = String(GXCore.getKv('cfg.crewApprover') || ''); }
  catch (e) { _approverReadFailed_ = true; }
  return raw.split(',').map(function (x) { return x.trim().toLowerCase(); })
            .filter(function (x) { return !!x; });
}
/* Only meaningful immediately after an approverIds_() call — it describes THAT read. */
function approverUnreadable_() { return _approverReadFailed_; }
function noApproverError_() {
  return approverUnreadable_()
    ? 'could not read the approver setting from GX Core — this is a connection problem, not a ' +
      'missing setting; try again in a moment'
    : 'no approver is configured — set cfg.crewApprover in the Command Center to a GX user_id';
}
function canApprove_(auth) {
  var me = String((auth && auth.user) || '').trim().toLowerCase();
  if (!me) return false;
  return approverIds_().indexOf(me) >= 0;
}

/* ══ The backup approver (Sky, 2026-09-15) ══════════════════════════════════════════════════════
 *
 * "Shawn as backup, but I don't want him getting the email unless he's needed." And then, the same
 * day: "Shawn is not locked out on the approval … if I forget to change the setting that I'm away,
 * and Mike does payroll, he can ping Shawn and ask him to approve rather than having to wait 4
 * hours. Shawn is authorized to approve this and I don't want to be the bottleneck."
 *
 * So the backup may ALWAYS approve or send back. What is on standby is his INBOX — he is emailed
 * only while one of two things is true:
 *
 *   away     the approver switched "I'm away" on (script property, set from the settings tray).
 *   waiting  the period has been PENDING longer than BACKUP_AFTER_MS since it was sent — the case a
 *            switch cannot cover, because nobody flips a switch on the day they are unreachable.
 *
 * The first cut also refused his Approve outside that window. Sky reversed it: a lock that makes
 * Mike wait four hours for somebody who is standing right there is the bottleneck, not a control.
 * The control that remains is that the approver hears about every decision the backup makes.
 *
 * `canApprove_` is deliberately untouched: it still means the PRIMARY, and it still gates the
 * settings, reopening, voided figures and payroll overrides. The backup covers the decision on a
 * period, not the approver's whole job.
 *
 * WHO: GX Core kv `cfg.crewBackupApprover` (user_ids, comma-separated), beside `cfg.crewApprover`.
 * Somebody named in both is the primary. Unset means no backup, and nothing here does anything.
 *
 * The approver is ALWAYS told when the backup is brought in by the clock, and whenever the backup
 * decides anything — notifyPrimaryOfBackup_. */
var BACKUP_AFTER_MS = 4 * 60 * 60 * 1000;          // Sky: "4 hours is fine"
var APPROVER_AWAY_PROP = 'CREW_APPROVER_AWAY';
var ESCALATED_PROP = 'CREW_APPROVAL_ESCALATED';

function backupApproverIds_() {
  var raw = '';
  try { raw = String(GXCore.getKv('cfg.crewBackupApprover') || ''); } catch (e) { return []; }
  var primary = approverIds_();
  return raw.split(',').map(function (x) { return x.trim().toLowerCase(); })
            .filter(function (x) { return !!x && primary.indexOf(x) < 0; });
}

function approverAway_() {
  try {
    var v = PropertiesService.getScriptProperties().getProperty(APPROVER_AWAY_PROP);
    var o = v ? JSON.parse(v) : null;
    if (o && o.on) return { on: true, by: String(o.by || ''), since: String(o.since || '') };
  } catch (e) {}
  return { on: false, by: '', since: '' };
}

/* Is the backup live for this period, and why. Reads the away switch, then the period's own
   workflow row. A period that is not pending has nobody waiting on a decision. */
function backupWindow_(pp, wf) {
  var away = approverAway_();
  if (away.on) return { active: true, why: 'away', since: away.since };
  if (!pp) return { active: false, why: '' };
  if (wf === undefined) { try { wf = wfGet_(pp); } catch (e) { wf = null; } }
  if (!wf || wf.status !== 'pending' || !wf.sent_at) return { active: false, why: '' };
  var t = new Date(wf.sent_at).getTime();
  if (!isFinite(t)) return { active: false, why: '' };
  var due = t + BACKUP_AFTER_MS;
  if (Date.now() >= due) return { active: true, why: 'waiting', since: new Date(due).toISOString() };
  return { active: false, why: '', backup_at: new Date(due).toISOString() };
}

/* May this person decide (approve / send back) THIS period? The primary and the backup, always.
   `why` records whether cover was on at the time — away, waiting, or '' (asked directly) — so the
   approver's notice can say which. */
function canDecide_(auth, pp) {
  if (canApprove_(auth)) return { ok: true, as: 'primary' };
  var me = String((auth && auth.user) || '').trim().toLowerCase();
  if (!me || backupApproverIds_().indexOf(me) < 0) return { ok: false };
  var w = backupWindow_(pp);
  return { ok: true, as: 'backup', why: w.active ? w.why : '' };
}

/* What the screen needs: whether this viewer may decide the period, who the backup is, and whether
   cover is on. Names are user_ids, which `cfg.crewApprover` already publishes. */
/* `have` IS A FUNCTION ARGUMENT, NEVER A REQUEST PARAMETER (2026-10-13), and only the live SCREEN
   passes it: `{ __screen: true, wf: <the workflow row it just read, or null> }`. With it, the
   backup's window is judged on that row instead of reading the workflow tab again — same row, same
   request. Without the exact marker this reads the tab itself, as it always has.
   canDecide_ is NOT handed the row and still reads for itself: it is what approve and send-back call,
   and a write path reads its own fresh data. */
function approvalCover_(auth, pp, have) {
  var d = { can_decide: false, as: '', backup: [], away: approverAway_(), backup_active: false, why: '' };
  var inHand = !!(have && have.__screen === true && Object.prototype.hasOwnProperty.call(have, 'wf') &&
                  (have.wf === null || (typeof have.wf === 'object' && String(have.wf.pp_start || '') === String(pp || ''))));
  try {
    d.backup = backupApproverIds_();
    var c = canDecide_(auth, pp);
    d.can_decide = !!c.ok; d.as = c.as || '';
    if (d.backup.length) { var w = inHand ? backupWindow_(pp, have.wf) : backupWindow_(pp); d.backup_active = w.active; d.why = w.why || ''; d.backup_at = w.backup_at || ''; }
  } catch (e) { d.error = String((e && e.message) || e); }
  return d;
}

function wfBackupEmails_() {
  var want = backupApproverIds_();
  if (!want.length) return [];
  var out = [];
  var rows = [];
  try { rows = rosterJoin_().rows || []; } catch (e) {}
  want.forEach(function (uid) {
    var addr = '';
    rows.forEach(function (r) { if (!addr && String(r.user_id || '').trim().toLowerCase() === uid) addr = accountEmail_(r); });
    out.push(addr || (uid.indexOf('@') > 0 ? uid : uid + '@' + ACCOUNT_DOMAIN));
  });
  return out.filter(function (e) { return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e); });
}

/* ?action=approver_away&on=yes|no — the approver only. Turning it ON runs the sweep at once, so a
   period that is already waiting reaches the backup now rather than at the next 15-minute tick. */
function approverAwayRoute_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canApprove_(auth)) return { ok: false, error: 'only the approver can mark themselves away' };
  if (p.on === undefined || p.on === null || String(p.on) === '') {
    return { ok: true, away: approverAway_(), backup: backupApproverIds_() };
  }
  var on = isTruthyFlag_(p.on);
  var props = PropertiesService.getScriptProperties();
  if (on) {
    if (!backupApproverIds_().length) {
      return { ok: false, error: 'no backup approver is set — add cfg.crewBackupApprover in the Command Center first' };
    }
    props.setProperty(APPROVER_AWAY_PROP, JSON.stringify({ on: true, by: auth.user || '', since: new Date().toISOString() }));
  } else {
    props.deleteProperty(APPROVER_AWAY_PROP);
  }
  var out = { ok: true, away: approverAway_(), backup: backupApproverIds_() };
  if (on) out.sweep = escalateApprovals_({});
  return out;
}

/* Has the backup already been sent THIS send of THIS period? Keyed on `sent_at`, so a period that
   is sent back and sent again is a new request and escalates again. Pruned to 60 entries. */
function escalationSeen_(pp, sentAt) {
  try {
    var m = JSON.parse(PropertiesService.getScriptProperties().getProperty(ESCALATED_PROP) || '{}');
    return m[pp + '|' + sentAt] || null;
  } catch (e) { return null; }
}
function escalationMark_(pp, sentAt, why) {
  try {
    var props = PropertiesService.getScriptProperties();
    var m = JSON.parse(props.getProperty(ESCALATED_PROP) || '{}');
    m[pp + '|' + sentAt] = { why: why, at: new Date().toISOString() };
    var keys = Object.keys(m);
    if (keys.length > 60) keys.sort(function (a, b) { return String(m[a].at).localeCompare(String(m[b].at)); })
                              .slice(0, keys.length - 60).forEach(function (k) { delete m[k]; });
    props.setProperty(ESCALATED_PROP, JSON.stringify(m));
  } catch (e) {}
}

/** Time trigger entry point (every 15 minutes). */
function approvalEscalationSweep() {
  var out = escalateApprovals_({});
  Logger.log(JSON.stringify(out));
  /* Request timing rides this trigger: closed hours go from cache to their tab here, never on a
     request. reqStatsFlush_ does not throw; the try is so that stays true whatever it becomes. */
  try { reqStatsFlush_(); } catch (e) {}
  /* A roster write queues a permit publish (bustRosterCache_); it goes out here, off the request. */
  try { publishPermitsIfDirty_(); } catch (e2) {}
  /* Shirt-size counts for SPIFF's swag card: hourly, or sooner after a roster write. */
  try { publishSwagSizesIfDue_(); } catch (e3) {}
  return out;
}

/* THE SWEEP. Every pending REAL period whose backup window is open, and whose current send has not
   already reached the backup, gets the backup email. Practice periods are swept only when named in
   `force_pp` — a rehearsal left pending over a weekend must not page Shawn. Mail failures are
   reported, not thrown, and an unmailed period is not marked, so the next tick tries again. */
function escalateApprovals_(o) {
  o = o || {};
  var out = { ok: true, backup: [], escalated: [], skipped: [], errors: [] };
  out.backup = backupApproverIds_();
  if (!out.backup.length) { out.note = 'no backup approver set'; return out; }
  var force = String(o.force_pp || '').trim();
  if (force && !isPracticePeriod_(force)) {
    return { ok: false, error: 'force_pp only takes a practice period — a real period escalates on its own clock' };
  }
  var rows;
  try {
    rows = readTab_(incTab_(WF_TAB, ''), WF_HEADERS);
    if (force) rows = rows.concat(readTab_(incTab_(WF_TAB, force), WF_HEADERS).filter(function (r) { return r.pp_start === force; }));
  } catch (e) { return { ok: false, error: 'could not read the workflow tab: ' + String((e && e.message) || e) }; }
  var to = null;
  rows.forEach(function (wf) {
    if (wf.status !== 'pending' || !wf.sent_at) return;
    var forced = force && wf.pp_start === force;
    var w = forced ? { active: true, why: 'waiting' } : backupWindow_(wf.pp_start, wf);
    if (!w.active) { out.skipped.push({ pp_start: wf.pp_start, why: 'not yet', backup_at: w.backup_at || '' }); return; }
    if (escalationSeen_(wf.pp_start, wf.sent_at)) { out.skipped.push({ pp_start: wf.pp_start, why: 'already sent to the backup' }); return; }
    if (o.dry) { out.escalated.push({ pp_start: wf.pp_start, why: w.why, dry_run: true }); return; }
    if (to === null) to = wfBackupEmails_();
    if (!to.length) { out.errors.push({ pp_start: wf.pp_start, error: 'no usable address for the backup' }); return; }
    try {
      var isPrac = isPracticePeriod_(wf.pp_start);
      sendMail_({ to: to.join(','), name: 'GX Crew',
        subject: (isPrac ? '[PRACTICE] ' : '') + 'Backup approval needed — incentive ' +
                 (isPrac ? practiceSource_(wf.pp_start) : wf.pp_start),
        htmlBody: wfBackupEmail_(wf, w.why) });
      escalationMark_(wf.pp_start, wf.sent_at, w.why);
      var tell = w.why === 'waiting'
        ? notifyPrimaryOfBackup_(wf.pp_start, out.backup.join(', '), 'was brought in', 'waiting', '')
        : { skipped: 'the approver turned cover on' };
      out.escalated.push({ pp_start: wf.pp_start, why: w.why, to: to, primary: tell });
    } catch (e) {
      out.errors.push({ pp_start: wf.pp_start, error: String((e && e.message) || e) });
    }
  });
  if (out.errors.length) out.ok = false;
  return out;
}

function wfBackupEmail_(wf, why) {
  var pp = wf.pp_start, isPrac = isPracticePeriod_(pp);
  var esc = function (x) { return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
  var reason = why === 'away'
    ? 'The approver has marked themselves away, so you are covering.'
    : 'It has waited more than ' + (BACKUP_AFTER_MS / 3600000) + ' hours without a decision, so it has come to you as backup.';
  var link = CREW_URL + '#' + (wf.token ? 'approve/' + encodeURIComponent(pp) + '/' + wf.token
                                        : 'incentive/' + encodeURIComponent(pp));
  return '<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:520px">' +
    (isPrac ? '<div style="margin:0 0 14px;padding:10px 14px;border:2px solid #000;font-weight:700">' +
      'PRACTICE PAY PERIOD — a rehearsal. Nobody is paid from this.</div>' : '') +
    '<h2 style="margin:0 0 4px">Backup approval needed</h2>' +
    '<p style="margin:0 0 12px;color:#555">Pay period <strong>' + esc(isPrac ? practiceSource_(pp) : pp) +
      '</strong>, sent by ' + esc(wf.sent_by || 'the preparer') + (wf.sent_total ? ' — ' + wfMoney_(wf.sent_total) : '') + '.</p>' +
    '<p style="margin:0 0 12px">' + esc(reason) + '</p>' +
    '<p style="margin:0 0 16px">Review the figures in Crew, then Approve or Send back. The approver is told either way.</p>' +
    '<p><a href="' + link + '" style="display:inline-block;padding:10px 16px;background:#3a7d44;color:#fff;' +
      'text-decoration:none;border-radius:6px">Open it in GX Crew</a></p></div>';
}

/* The approver hears whenever the backup is involved — brought in by the clock, or deciding. Never
   throws; a failed mail is returned so the caller can show it. */
function notifyPrimaryOfBackup_(pp, who, what, why, detail) {
  try {
    var to = wfApproverEmails_();
    if (!to.length) return { to: [], skipped: 'no approver address' };
    var isPrac = isPracticePeriod_(pp);
    var label = isPrac ? practiceSource_(pp) : pp;
    var esc = function (x) { return String(x == null ? '' : x).replace(/&/g, '&amp;').replace(/</g, '&lt;'); };
    var line = what === 'was brought in'
      ? 'It had waited ' + (BACKUP_AFTER_MS / 3600000) + ' hours for your decision, so it was sent to the backup approver (' + esc(who) + ').'
      : esc(who) + ' ' + esc(what) + ' it as backup approver' +
        (why === 'away' ? ' while you were marked away.'
         : why === 'waiting' ? ' after it waited ' + (BACKUP_AFTER_MS / 3600000) + ' hours.' : '.');
    sendMail_({ to: to.join(','), name: 'GX Crew',
      subject: (isPrac ? '[PRACTICE] ' : '') + 'Backup ' + (what === 'was brought in' ? 'called in' : what) + ' — incentive ' + label,
      htmlBody: '<div style="font-family:system-ui,sans-serif;max-width:520px">' +
        '<p style="margin:0 0 12px">Pay period <strong>' + esc(label) + '</strong>: ' + line + '</p>' +
        (detail ? '<blockquote style="margin:0 0 16px;padding:10px 14px;background:#f5f5f5;border-left:3px solid #999">' + esc(detail) + '</blockquote>' : '') +
        '<p><a href="' + CREW_URL + '#incentive/' + encodeURIComponent(pp) + '">Open in GX Crew</a></p></div>' });
    return { to: to };
  } catch (e) {
    return { to: [], error: String((e && e.message) || e) };
  }
}

/** Addresses for the approvers, from the same one source of truth. */
function wfApproverEmails_() {
  var want = approverIds_();
  if (!want.length) return [];
  var rows = rosterJoin_().rows || [];
  var out = [];
  rows.forEach(function (r) {
    var uid = String(r.user_id || '').trim().toLowerCase();
    if (!uid || want.indexOf(uid) < 0) return;
    out.push(accountEmail_(r));
  });
  /* A named approver with no roster row still gets mail — the convention that builds the address
     is the same one createAccounts_ used, and refusing to send because HR has not caught up is a
     worse failure than sending to an address that might bounce. */
  want.forEach(function (uid) {
    var addr = uid.indexOf('@') > 0 ? uid : uid + '@' + ACCOUNT_DOMAIN;
    if (out.indexOf(addr) < 0) out.push(addr);
  });
  return out.filter(function (e) { return /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(e); });
}

function wfMoney_(n) { return '$' + Math.round(Number(n) || 0).toLocaleString('en-US'); }

/* THE SPIFF REPORT THAT SITS IN FRONT OF AN APPROVER, built in exactly one place.
 *
 * Extracted 2026-08-31. The `preview=1` branch of incentive_send computed its own totals and never
 * called applySpiffEarnings_ at all, so the route whose entire job is "show me what approving this
 * would do" folded no vendor money and reported not one of these checks — no unmatched people, no
 * unpayable programs, no date conflicts. Its payroll figure was right, because SPIFF cancels out
 * of payroll on both sides, which is precisely why the gap was invisible: the number you check
 * agrees while everything you would check it AGAINST is missing.
 *
 * Two builders for "what would approval write" is the same shape of bug as the two bonus-math
 * implementations, minus the differential test that makes those safe. So there is one builder, and
 * both callers pass through it. */
function incentiveSpiffReport_(live, failed, ack, total) {
  var s = live.spiff || {};
  return { ok: !failed, error: s.error || '', acknowledged: !!(failed && ack),
           refreshed_at: s.refreshed_at || '',
           matched: s.matched || 0, unmatched: s.unmatched || [],
           /* Money deliberately NOT included — a program no single period owns. Listed
              here because this is the last screen before an immutable write. */
           straddling: s.straddling || [], not_payable: s.not_payable || [],
           matched_by: s.matched_by || {}, loose_dates: s.loose_dates || [],
           period_conflicts: s.period_conflicts || [], odd_status: s.odd_status || [],
           payout_date_pay_periods: s.payout_date_pay_periods || [],
           status_checked: !!s.status_checked, total: total };
}

/* WHAT WOULD STOP THIS PERIOD BEING APPROVED, as data rather than as an early return.
 *
 * incentiveApprove_ refuses on these and says why. The preview must not refuse — it writes nothing,
 * and it is deliberately allowed on an OPEN period so the email can be dry-run before the first
 * real fortnight closes — but it must SAY the same things, or "the preview looked fine" means
 * nothing. Same predicates, one list, two dispositions. */
/**
 * THE ROWS THAT GET WRITTEN, SHAPED ONCE.
 *
 * `incentiveApprove_` freezes `crew_incentive_history`; the send preview computes the total that
 * goes in the approval email, and `sent_total` binds the approval token to it. So the two must
 * produce identical rows, and until now they produced them from two hand-kept copies of the same
 * four steps.
 *
 * THEY HAVE DISAGREED THREE TIMES, BY THREE DIFFERENT MECHANISMS: the floater fold was missing on
 * approval (2026-09-02), then missing on the preview (2026-09-09), and the preview summed the
 * COMPUTED payroll where approval sums the figure a human recorded (2026-09-02). Three breaks by
 * three routes is not bad luck; it is two call sites that agree only as long as somebody remembers
 * to edit both. This converts "they agree" into "they cannot disagree".
 *
 * THE WINDOW IS NOT THE KEY — a practice period rehearses a real fortnight, so the fetch asks for
 * that fortnight while the rows are stored under the practice key. That split lives here now, in
 * one place, rather than being re-derived correctly at each call site.
 *
 * WHAT IS DELIBERATELY *NOT* IN HERE: the SPIFF fold, the threshold read and the practice remap.
 * All three are ordered differently on purpose — approval refuses an open period BEFORE paying for
 * a SPIFF round trip, and the preview is allowed on an open period at all. Folding them in would
 * have to reproduce those differences behind a flag, which is the same two-copies problem wearing
 * a parameter. This is the row SHAPE, which is the thing that broke.
 */
/* `opts.snapshot` is the SCREEN's alone (getIncentive_). The two write paths call this bare and so
   always compute live — see perfFromSnapshot_. */
function perfForWrite_(pp, timings, opts) {
  var t = Date.now();
  var live = fetchLivePerf_(isPracticePeriod_(pp) ? practiceSource_(pp) : pp, opts);
  if (timings) { timings.perf_fetch = Date.now() - t; t = Date.now(); }
  reqMark_('perf_fetch');   // request timing: GX Core's performance slice, on every path
  if (live.ok === false) return live;
  /* opts threaded through, NOT re-derived: the cached-roster decision and the snapshot decision are
     the same decision (screen vs write path) and must not become two. */
  stampEmployeeIds_(live, opts);
  if (timings) { timings.stamp = Date.now() - t; t = Date.now(); }
  reqMark_('stamp');        // the registry read + the attributes sheet read
  foldFloaters_(live);
  if (timings) timings.fold = Date.now() - t;
  return live;
}

/**
 * DID A WHOLE STORE GO MISSING FROM THESE FIGURES?
 *
 * A blip in the sales feed does not throw. GX Core catches a per-store failure, carries on, and
 * answers ok:true with that store's sellers simply absent — and Crew's mapping is field-by-field,
 * so it maps a short list as faithfully as a complete one. Nothing anywhere says a store is gone.
 *
 * THE DANGEROUS CASE IS ONE STORE, NOT ALL OF THEM. Every store failing gives $0 for everybody,
 * which is conspicuous — somebody queries it and nobody approves it. ONE store failing gives a
 * screen where every person shown has entirely plausible figures and one store's staff are just not
 * there. There is no short total to notice, because the absent people never contributed one. The
 * only evidence is an absence, which is why this has to be caught at the source: there is nothing
 * downstream for a human to spot.
 *
 * WHY THIS IS NOT MADE REDUNDANT BY GX Core's `stores_failed`, and PLEASE DO NOT DELETE IT WHEN
 * THAT ARRIVES. Three reasons, ORDERED BY HOW OFTEN THEY BITE — which is not the order they were
 * found in, and the first one is the whole argument:
 *
 *   1. A CACHE HIT IS THE ORDINARY CASE. GX Core caches a closed period for six hours, so most
 *      calls all day are served from a stored payload — and a stored payload can be OLDER THAN THE
 *      FIELD. It carries no version stamp, so a consumer cannot tell whether it is reading today's
 *      answer or one written before `stores_failed` existed. Measured live on 2026-09-09: the same
 *      period, minutes apart, answered with the field on a fresh compute and without it from a
 *      pre-v313 cache entry. That window reopens for six hours after EVERY future GX Core cut,
 *      which is to say right after a release — the worst possible moment for a payroll guard to
 *      quietly stop running. A check that only works on a cache MISS is a check that mostly does
 *      not run, and it would look fine in every test and every dry run.
 *   2. `cfg.incentiveEngine` can select Leaderboard, which sends no `stores_failed` at all. A guard
 *      covering one of two engines is one somebody will trust in the wrong configuration.
 *   3. `stores_failed` reports a store that ERRORED. This reports a store that returned nobody for
 *      ANY reason — a credential that authenticates fine and hands back an empty set, a 200 with
 *      nothing in it — which raises nothing anywhere and is the failure neither app can see.
 *
 * This check reads the roster itself and counts who arrived. It does not depend on the producer
 * telling the truth, on the producer having been asked recently, or on the answer being newer than
 * the field. That is the property to protect.
 *
 * AND WHEN `stores_failed` IS WIRED IN BESIDE THIS: read it as THREE states, never for truthiness.
 * `undefined` = not reported (or the payload predates the field), `0` = checked and clean, `>0` =
 * refuse. Crew has already paid for this exact mistake once — `lb_agrees` coerced `null` to
 * `false`, so "no scheme arrived" and "Leaderboard disagrees" became one claim, and every dry run
 * for two days reported a disagreement with an app Crew no longer asks.
 *
 * RUN IT AFTER `foldFloaters_`. A floater is booked to corporate by the fold, so a `seen` set built
 * before it credits a store with a seller it is about to lose.
 */
function rosterCoverage_(live) {
  if (live && live.coverage) return live.coverage;
  var out = { ok: true, checked: false, reason: '', expected: [], seen: [], missing: [], staff: {} };

  var expected = live && live.roster_stores;
  if (!expected) {
    /* UNREADABLE IS NOT CLEAN. Same rule as the SPIFF read and the nightly Dutchie scan: a source
       that could not be consulted must not report as a source that found nothing wrong. */
    out.ok = false;
    out.reason = 'registry_unreadable';
    if (live) live.coverage = out;
    return out;
  }

  var seen = Object.create(null);
  (live.budtenders || []).concat(live.managers || []).forEach(function (r) {
    /* store_id, NOT storeSlug. `storeSlug` is LEADERBOARD's vocabulary (baseline / century /
       portland / river) and `home_store` is the REGISTRY's (hillsboro / bend / portland-rd /
       river-rd) — only `center` and `commercial` coincide. Comparing the wrong one reports four of
       six stores missing on a perfectly good period, every single time. */
    var slug = String((r && r.store_id) || '').trim().toLowerCase();
    if (slug) seen[slug] = (seen[slug] || 0) + 1;
  });

  out.checked  = true;
  out.staff    = expected;
  out.expected = Object.keys(expected).sort();
  out.seen     = Object.keys(seen).sort();
  out.missing  = out.expected.filter(function (st) { return !seen[st]; });
  if (out.missing.length) { out.ok = false; out.reason = 'store_missing'; }
  if (live) live.coverage = out;
  return out;
}

/** The store's own name where GX Core knows it, so a refusal names a place rather than a slug. */
function coverageStoreNames_(slugs) {
  var names = {};
  try {
    (GXCore.getStores() || []).forEach(function (x) {
      names[String(x.store_id || '').toLowerCase()] = x.display_name || x.store_id;
    });
  } catch (e) {}
  return (slugs || []).map(function (st) { return names[st] || st; });
}

/* ══ THE INDEPENDENT CHECKS — what reconciles against what (Sky's decision, 2026-09-11) ═══════════
 *
 * The original safety net for these figures was a penny-match against Leaderboard. Leaderboard is
 * being unwound, and — measured the day this was written — it had ALREADY stopped being a check: on
 * the paid 2026-08-17 period the two engines differ by $459 company-wide on $311,695 (0.15%), and
 * `incentive_compare` keys people on their names, so ten nicknamed staff ("Levy" vs "Laural") read
 * as present on one side only. A comparison nobody can act on is not a control. So it is replaced
 * rather than mourned:
 *
 * *That $459 was first reported here as $1,382, and Sky refused it as too large — correctly.*
 * `incentive_compare` summed three OVERLAPPING views of the same fortnight (budtender rows, manager
 * rows which carry their store's whole total, and the admin row which is the company total again),
 * so one $459 gap was counted three times. (The tool was fixed to report the three separately, then
 * deleted with Leaderboard's incentive engine on 2026-09-14.) Against DUTCHIE'S OWN closing report the same period reads: GX Core -$55 company-wide,
 * Leaderboard +$404 — so the figures people are paid on are the closer pair, which is the fact that
 * matters and the one the summed number obscured. The returns difference explains only part of the
 * residual (Baseline matches its set-aside returns exactly at $75; the other five stores do not),
 * so "it is all returns timing" is NOT established and is not claimed here.
 *
 *   THE FORMULAS      tests/incentive_math_test.js — a frozen copy of Leaderboard's own three
 *                     functions, driven alongside Crew's over 12,040 boundary combinations on every
 *                     push. Independent of Leaderboard still existing; nothing to do here.
 *   THE SALES FIGURES storeTotals_ — each store's staff total against Dutchie's CLOSING REPORT for
 *                     the same fortnight. A different Dutchie endpoint from the per-transaction pull
 *                     the figures are built from, which is what makes it a second opinion rather
 *                     than a restatement. Blocks approval.
 *   THE PAYOUTS       ceilingProblems_ — nobody paid more than the scheme itself can produce, and
 *                     historyBand_ — a total or a headcount outside everything 27 closed periods
 *                     have ever done. The first blocks; the second warns.
 *
 * WHY THE STORE CHECK IS WORTH ANYTHING, with the numbers it was calibrated on. Summed per store,
 * the staff figures and the closing report agreed to 0.09% or better at all six stores across both
 * of the last two closed periods, and transaction counts to 0.9%. One missing budtender moves their
 * store by 5-15%. So the tolerances below sit far outside the noise and far inside the failure.
 *
 * SUM THE `stores` MAP, NEVER THE PEOPLE. A manager's row carries their STORE's total, not their
 * own selling — managers summed alone equal the six store totals exactly (311,640.24 on 2026-08-17)
 * — so adding budtenders to managers double-counts every store. GX Core already publishes the
 * per-store aggregate it built from the same rows; that is what is compared.
 *
 * AND IT RUNS BEFORE THE FLOATER FOLD, which is why it lives on `live.stores` rather than on rows:
 * folding books a floater's sales to `corporate`, so a post-fold sum would report every store they
 * covered as short by exactly that person — a false alarm indistinguishable from the real one.
 *
 * THREE STATES, NEVER TRUTHINESS. `ok` / `mismatch` / `unchecked` — the lesson `lb_agrees` already
 * cost this repo, where `null` coercing to `false` made "nothing arrived" and "they disagree" one
 * claim for two days. `unchecked` BLOCKS as well, acknowledgeable with `totals_ok=yes`: a check that
 * cannot report it ran is indistinguishable from one that passed, and this one guards the figures
 * that decide payroll. Neither ack clears the other — `coverage_ok` answers a different question
 * (is a whole store absent) from `totals_ok` (do the present figures add up).
 *
 * STORE VOCABULARY: `sales_daily.store` and the slice's `stores` keys are both GX Core store_ids
 * (`portland-rd`, `river-rd`). Leaderboard's display slugs (`portland`, `river`) are a DIFFERENT
 * vocabulary and comparing the wrong one reports four of six stores missing on a perfectly good
 * period — the same trap rosterCoverage_ carries a warning about. */
/* ─── SETTLED DAILY SALES: GX Core's Sheets cache, or gx-api behind a switch (2026-12-09) ──────────
 * gx-settled:begin   (tests/gx_api_settled_test.js lifts everything between the begin/end markers)
 *
 * Every read of settled per-store daily sales goes through settledSalesRows_. Never call
 * GXCore.getSalesDaily anywhere else; tests/gx_api_settled_test.js fails if one appears.
 *
 *   SALES_DATA_SOURCE unset or 'sheets'   GXCore.getSalesDaily (GX Core's Sheets cache), as always
 *   SALES_DATA_SOURCE = 'api'             gx-api (hub api/, Cloudflare), falling back on ANY doubt
 *
 * Same switch name, rules and route as Sales', Leaderboard's and Inventory's settledSalesRows_, but
 * this script's own property. Flip with ?action=datasource&set=api|sheets&secret=… — no deploy, so
 * the rollback is one call. Ships unset = OFF.
 *
 * THE FALLBACK IS THE SAFETY PROPERTY, AND HERE IT GUARDS PAY. The one reader is storeTotals_, the
 * independent check that blocks approval when staff sales and Dutchie's closing report disagree.
 * gx-api's answer is used only when EVERY store's request is a 200, says ok, and has a row for EVERY
 * day asked, every row naming the store asked about and a date inside the range. A short answer, a
 * duplicated day, a row for another store, a failed or thrown fetch, no deploy secret on this
 * script, a store registry that did not answer, or a store we cannot pin to a GX Core store_id →
 * the WHOLE call goes to GXCore.getSalesDaily. Never five stores of one and one of the other.
 *
 * '' (all stores) fans out one request per active store in GX Core's registry (GXCore.getStores),
 * in ONE UrlFetchApp.fetchAll. gx-api rows carry `store` = GX Core store_id, the same key
 * GXCore.getSalesDaily rows carry and the one storeTotals_ matches on. */
var GX_API_ = 'https://gx-api.greencross.workers.dev';
var SALES_DATA_SOURCE_PROP_ = 'SALES_DATA_SOURCE';
var SALES_DATA_SOURCES_ = ['sheets', 'api'];
var GX_API_MAX_RANGE_DAYS_ = 400;   // gx-api refuses longer ranges with a 400; don't spend the fetch

function salesDataSource_() {
  var v = '';
  try { v = String(PropertiesService.getScriptProperties().getProperty(SALES_DATA_SOURCE_PROP_) || '').trim().toLowerCase(); }
  catch (e) { v = ''; }   // an unreadable switch is the safe default, never a failed read
  return v === 'api' ? 'api' : 'sheets';   // anything unrecognized is the safe default
}

/** Every YYYY-MM-DD from `from` to `to` inclusive (calendar arithmetic, no time zone involved). */
function datesInclusive_(from, to) {
  var re = /^\d{4}-\d{2}-\d{2}$/;
  if (!re.test(String(from)) || !re.test(String(to)) || from > to) return [];
  var a = from.split('-').map(Number), b = to.split('-').map(Number);
  var start = Date.UTC(a[0], a[1] - 1, a[2]), end = Date.UTC(b[0], b[1] - 1, b[2]);
  var out = [];
  var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
  for (var t = start; t <= end; t += 86400000) {
    var d = new Date(t);   // a UTC midnight built from the date's own parts: read it back in UTC, no zone
    out.push(d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate()));
  }
  return out;
}

/** The Sheets path. The ONLY GXCore.getSalesDaily call in this app. */
function coreSalesDaily_(store, from, to) {
  return GXCore.getSalesDaily(store, from, to) || [];
}

/** GX Core store_ids to ask gx-api about: [one] for a named store, every active store for '',
 *  or null when the answer cannot be trusted as complete (reason in _settledApiWhy_). */
function settledStoreIds_(store) {
  var rows;
  try { rows = GXCore.getStores() || []; } catch (e) { _settledApiWhy_ = 'no store list from Core'; return null; }
  var ids = [], byName = Object.create(null);
  for (var i = 0; i < rows.length; i++) {
    var id = String((rows[i] && rows[i].store_id) || '').trim().toLowerCase();
    if (!id) { _settledApiWhy_ = 'store list incomplete'; return null; }
    if (ids.indexOf(id) === -1) ids.push(id);
    byName[id] = id;
    var dn = String(rows[i].dutchie_name || '').trim();
    if (dn) byName[dn] = id;
  }
  if (!ids.length) { _settledApiWhy_ = 'no store list from Core'; return null; }
  if (!store) return ids;
  var hit = byName[String(store).trim()] || byName[String(store).trim().toLowerCase()];
  if (!hit) { _settledApiWhy_ = 'unknown store'; return null; }   // cannot pin it to one store_id
  return [hit];
}

/** Why the most recent apiSalesDaily_ call returned null ('' when it answered). */
var _settledApiWhy_ = '';

/** gx-api's rows for `store` ('' = every active store), or null on ANY doubt (reason in _settledApiWhy_). */
function apiSalesDaily_(store, from, to) {
  _settledApiWhy_ = '';
  var days = datesInclusive_(from, to);
  if (!days.length || days.length > GX_API_MAX_RANGE_DAYS_) { _settledApiWhy_ = 'bad range'; return null; }
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) { _settledApiWhy_ = 'no GX_DEPLOY_SECRET'; return null; }
  var ids = settledStoreIds_(store);
  if (!ids) return null;

  var reqs = ids.map(function (id) {
    return {
      url: GX_API_ + '/v1/sales/daily?store=' + encodeURIComponent(id)
         + '&from=' + encodeURIComponent(from) + '&to=' + encodeURIComponent(to),
      headers: { 'x-gx-secret': secret },        // never in the URL
      muteHttpExceptions: true,
    };
  });
  var resps;
  try { resps = UrlFetchApp.fetchAll(reqs); }
  catch (e) {
    Logger.log('[settled] gx-api fetch failed, using GX Core: ' + scrubSecrets_(String((e && e.message) || e)));
    _settledApiWhy_ = 'fetch failed'; return null;
  }
  if (!resps || resps.length !== ids.length) { _settledApiWhy_ = 'missing responses'; return null; }

  var out = [];
  for (var i = 0; i < ids.length; i++) {
    var why = apiStoreRowsProblem_(resps[i], ids[i], days);
    if (why) {
      Logger.log('[settled] gx-api ' + ids[i] + ' ' + from + '..' + to + ': ' + why + ' — using GX Core');
      _settledApiWhy_ = ids[i] + ': ' + why; return null;
    }
    out = out.concat(JSON.parse(resps[i].getContentText()).rows);
  }
  return out;
}

/** '' when one store's gx-api answer is complete and usable; otherwise why not. */
function apiStoreRowsProblem_(resp, id, days) {
  var code;
  try { code = resp.getResponseCode(); } catch (e) { return 'no response'; }
  if (code !== 200) return 'http_' + code;
  var body;
  try { body = JSON.parse(resp.getContentText() || 'null'); } catch (e) { return 'unparseable'; }
  if (!body || body.ok !== true || !Array.isArray(body.rows)) return 'not ok';
  var want = Object.create(null);
  days.forEach(function (d) { want[d] = true; });
  var seen = Object.create(null), n = 0;
  for (var j = 0; j < body.rows.length; j++) {
    var r = body.rows[j];
    if (!r || String(r.store) !== id) return 'row for another store';
    var d = String(r.date);
    if (!want[d]) return 'row outside the range';
    if (seen[d]) return 'duplicate date ' + d;   // two rows for one day would double a day's sales
    seen[d] = true; n++;
  }
  if (n < days.length) return 'short: ' + n + ' of ' + days.length + ' days';
  return '';
}

/** Which source answered the most recent settled read, kept 6 h so the datasource route can say
 *  whether the switch is actually biting. gx-api and the Sheets cache are penny-identical, so the
 *  NUMBERS cannot show a fallback that has become permanent; this can. Best effort: a cache
 *  failure must never fail the read it describes. Holds no figure and no name. */
var SETTLED_LAST_KEY_ = 'gx_settled_last_v1';
function recordSettledSource_(source, store, from, to, why) {
  try {
    CacheService.getScriptCache().put(SETTLED_LAST_KEY_, JSON.stringify({
      source: source, store: String(store || ''), from: from, to: to, why: why || '',
      at: new Date().toISOString(),   // an instant, not a calendar day: UTC is right here
    }), 21600);
  } catch (e) { /* best effort */ }
}
function lastSettledSource_() {
  try { return JSON.parse(CacheService.getScriptCache().get(SETTLED_LAST_KEY_) || 'null'); }
  catch (e) { return null; }
}

/** Settled daily sales rows, GXCore.getSalesDaily's shape. `store` '' = all stores. */
function settledSalesRows_(store, from, to) {
  var why = 'switch off';
  if (salesDataSource_() === 'api') {
    var rows = null;
    try { rows = apiSalesDaily_(store, from, to); why = _settledApiWhy_; }
    catch (e) { rows = null; why = 'threw'; }
    if (rows) { recordSettledSource_('gx-api', store, from, to, ''); return rows; }
  }
  var core = coreSalesDaily_(store, from, to);
  recordSettledSource_('gxcore', store, from, to, why);
  return core;
}

/** ?action=datasource — DEPLOY-SECRET gated. No `set` reads it; set=api|sheets flips it, no deploy.
 *  Validated against a list with indexOf, so `constructor`, `__proto__` and friends fail.
 *  `has_secret` says whether THIS script holds GX_DEPLOY_SECRET, which the api path needs to ask
 *  gx-api (the gate itself can pass without it, by asking GX Core). set=api is refused without it:
 *  every read would quietly fall back, which looks like success. */
function dataSourceRoute_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var props = PropertiesService.getScriptProperties();
  var hasSecret = !!props.getProperty('GX_DEPLOY_SECRET');
  var was = salesDataSource_();
  if (String(p.check || '') === 'yes') return dataSourceCheck_(p, was, hasSecret);
  if (p.set) {
    var want = String(p.set).trim().toLowerCase();
    if (SALES_DATA_SOURCES_.indexOf(want) === -1) {
      return { ok: false, error: 'set must be one of ' + SALES_DATA_SOURCES_.join(', '), got: want };
    }
    if (want === 'api' && !hasSecret) {
      return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script, so gx-api cannot be asked; left at ' + was };
    }
    props.setProperty(SALES_DATA_SOURCE_PROP_, want);
    return { ok: true, app: 'crew', was: was, now: salesDataSource_(), has_secret: hasSecret };
  }
  return { ok: true, app: 'crew', now: was, last: lastSettledSource_(), has_secret: hasSecret };
}

/** ?action=datasource&check=yes[&from=&to=] — read-only. Asks BOTH sources for the same range,
 *  whatever the switch says, and compares them store by store: net sales to the cent, orders and
 *  days exactly. Default range: the 14 Los Angeles days ending yesterday. Records nothing as the
 *  "last read" (it is not a pay read) and returns store totals only — no person, no row. */
function dataSourceCheck_(p, was, hasSecret) {
  var to = String(p.to || ''), from = String(p.from || '');
  if (!to) {
    var today = Utilities.formatDate(new Date(), 'America/Los_Angeles', 'yyyy-MM-dd');
    to = settledDayShift_(today, -1);
  }
  if (!from) from = settledDayShift_(to, -13);
  if (!datesInclusive_(from, to).length) return { ok: false, error: 'bad range', from: from, to: to };
  var sum = function (rows) {
    var m = Object.create(null);
    (rows || []).forEach(function (r) {
      var id = String(r.store || '').trim().toLowerCase();
      if (!m[id]) m[id] = { net: 0, orders: 0, days: 0 };
      m[id].net += Number(r.net) || 0; m[id].orders += Number(r.orders) || 0; m[id].days++;
    });
    Object.keys(m).forEach(function (k) { m[k].net = Math.round(m[k].net * 100) / 100; });
    return m;
  };
  var core, coreErr = '';
  try { core = sum(coreSalesDaily_('', from, to)); } catch (e) { core = null; coreErr = scrubSecrets_(String((e && e.message) || e)); }
  var api = null, apiWhy = '';
  try { var ar = apiSalesDaily_('', from, to); apiWhy = _settledApiWhy_; api = ar ? sum(ar) : null; }
  catch (e2) { apiWhy = 'threw'; }
  var stores = Object.create(null), match = !!(core && api);
  Object.keys(core || {}).concat(Object.keys(api || {})).forEach(function (id) {
    var c = (core || {})[id] || null, a = (api || {})[id] || null;
    var same = !!(c && a && c.net === a.net && c.orders === a.orders && c.days === a.days);
    if (!same) match = false;
    stores[id] = { core: c, api: a, same: same };
  });
  return { ok: true, app: 'crew', now: was, has_secret: hasSecret, from: from, to: to,
           core_error: coreErr, api_why: api ? '' : apiWhy, match: match, stores: stores };
}

/** A YYYY-MM-DD moved by `n` calendar days (noon UTC, so no zone or DST can move it). */
function settledDayShift_(day, n) {
  var a = String(day).split('-').map(Number);
  var d = new Date(Date.UTC(a[0], a[1] - 1, a[2], 12) + n * 86400000);
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}
/* gx-settled:end */

var STORE_TOTALS_CACHE_S = 600;     // screen only — see storeTotals_
var TOTALS_SALES_TOL_PCT = 0.5;    // measured worst case 0.09%; one absent seller moves 5-15%
var TOTALS_TXN_TOL_PCT   = 2.0;    // measured worst case 0.9% — orders vs transactions differ slightly

/* The real calendar window, whatever the payload's `start` says. On a practice period
   payPeriod.start has been rewritten to the storage key (`practice-2026-08-17`), which is not a
   date and would ask the sales cache for nothing — so the window is derived from the END date,
   which is always the real fortnight's. */
function ppWindow_(live) {
  var pp = (live && live.payPeriod) || {};
  var end = String(pp.end || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end)) return null;
  var start = String(pp.start || '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return { from: start, to: end };
  /* Noon UTC, for the reason computedPeriods_ states: midnight arithmetic lands on the wrong side
     of a DST change twice a year and would shift a day of sales out of the window. */
  var ms = Date.UTC(+end.slice(0, 4), +end.slice(5, 7) - 1, +end.slice(8, 10), 12) - 13 * 86400000;
  var d = new Date(ms);
  return { from: d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' +
                 ('0' + d.getUTCDate()).slice(-2), to: end };
}

/* NOT `daysBetween_` — that name is taken, by a function 2,400 lines down that takes DATE OBJECTS
   and is what the permit-expiry warnings run on. A second definition of it silently WON (the last
   one loaded does, with no error anywhere) and broke every permit reading with "a.getFullYear is
   not a function". Caught live on the first preview after deploy, 2026-09-11. Dates in TEXT are
   this file's convention, so a text-shaped helper needs its own name. */
function ppDaysBetween_(from, to) {
  var a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10), 12);
  var b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10), 12);
  return Math.round((b - a) / 86400000) + 1;
}

/* `useCache` is passed ONLY by the screen, same rule as SPIFF: approval and the send preview read
   GX Core's sales cache fresh, because they refuse on the answer. The screen only reports, and a
   closed period's daily sales are re-read 1.2s at a time on every load for figures that do not move. */
function storeTotals_(live, useCache) {
  var out = { state: 'unchecked', reason: '', stores: [], mismatches: [],
              tolerance: { sales_pct: TOTALS_SALES_TOL_PCT, txns_pct: TOTALS_TXN_TOL_PCT } };
  var slice = (live && live.stores) || null;
  if (!slice || !Object.keys(slice).length) {
    out.reason = 'these figures came from an engine that sends no per-store totals, so there is ' +
                 'nothing to reconcile against Dutchie\'s closing report';
    return out;
  }
  if (live.payPeriod && live.payPeriod.current) {
    /* An open period cannot reconcile and it is not a finding: the closing report has days still
       to come. Short-circuited before the cache read so the screen does not pay for an answer that
       could only ever be "unchecked", and because `period_open` already blocks approval anyway. */
    out.reason = 'this pay period is still open — the closing report has days still to come';
    return out;
  }
  var w = ppWindow_(live);
  if (!w) { out.reason = 'the pay period has no usable end date'; return out; }
  out.window = w;
  var rows = null;
  var salesCache = null, salesKey = 'crew_sales_daily_' + w.from + '_' + w.to;
  if (useCache) {
    try { salesCache = CacheService.getScriptCache(); var hit = salesCache.get(salesKey);
          if (hit) rows = JSON.parse(hit); } catch (e) { rows = null; }
  }
  if (!rows) try {
    rows = settledSalesRows_('', w.from, w.to);
    /* Cached only when it answered with days — an empty read must not be remembered as the answer. */
    if (salesCache && rows && rows.length) {
      var body = JSON.stringify(rows);
      if (body.length < 95000) salesCache.put(salesKey, body, STORE_TOTALS_CACHE_S);
    }
  } catch (e) {
    out.reason = 'GX Core\'s daily sales cache could not be read (' +
                 String((e && e.message) || e) + '), so nothing independent confirms these figures';
    return out;
  }
  if (!rows || !rows.length) {
    out.reason = 'GX Core\'s daily sales cache holds no days between ' + w.from + ' and ' + w.to;
    return out;
  }
  var expected = ppDaysBetween_(w.from, w.to);
  var report = Object.create(null);
  rows.forEach(function (r) {
    var sid = String(r.store || '').trim().toLowerCase();
    if (!sid) return;
    if (!report[sid]) report[sid] = { sales: 0, txns: 0, days: {} };
    report[sid].sales += Number(r.net) || 0;
    report[sid].txns  += Number(r.orders) || 0;
    report[sid].days[String(r.date)] = 1;
  });
  var unchecked = 0;
  Object.keys(slice).forEach(function (sid) {
    var a = slice[sid] || {}, b = report[String(sid).toLowerCase()];
    var staffSales = Number(a.sales) || 0, staffTxns = Number(a.txns) || 0;
    var row = { store: sid, staff_sales: Math.round(staffSales * 100) / 100, staff_txns: staffTxns };
    if (!b) {
      row.state = 'unchecked';
      row.reason = 'the closing report has no days for this store in the period';
      unchecked++; out.stores.push(row); return;
    }
    var days = Object.keys(b.days).length;
    row.report_sales = Math.round(b.sales * 100) / 100;
    row.report_txns = b.txns; row.days = days; row.days_expected = expected;
    if (days < expected) {
      /* A SHORT CACHE IS NOT A SMALL STORE. Missing days make the report total lower than the
         staff total for a reason that has nothing to do with the figures being checked, so this
         must never be read as a mismatch — nor as a pass. */
      row.state = 'unchecked';
      row.reason = 'the closing report holds only ' + days + ' of ' + expected + ' days';
      unchecked++; out.stores.push(row); return;
    }
    row.sales_diff_pct = b.sales ? Math.round((staffSales - b.sales) / b.sales * 10000) / 100 : null;
    row.txns_diff_pct  = b.txns ? Math.round((staffTxns - b.txns) / b.txns * 10000) / 100 : null;
    var bad = (row.sales_diff_pct === null) ||
              Math.abs(row.sales_diff_pct) > TOTALS_SALES_TOL_PCT ||
              (row.txns_diff_pct !== null && Math.abs(row.txns_diff_pct) > TOTALS_TXN_TOL_PCT);
    row.state = bad ? 'mismatch' : 'ok';
    if (bad) out.mismatches.push(row);
    out.stores.push(row);
  });
  out.state = out.mismatches.length ? 'mismatch' : (unchecked ? 'unchecked' : 'ok');
  if (out.state === 'unchecked' && !out.reason) {
    out.reason = unchecked + ' store' + (unchecked === 1 ? '' : 's') + ' could not be reconciled';
  }
  return out;
}

/* THE MOST ANYONE CAN EARN, produced by the SHIPPED math rather than by a second formula that
   would have to be kept in step with it: the real calc, run on a best-possible row. Every lever
   maxed — qualified, at target AOV, zero discount, attendance ticked, and for a manager every one
   of their own budtenders ticked too. SPIFF is deliberately outside it: vendor money is not the
   scheme's to cap, and it cancels out of payroll on both sides anyway. */
function payoutCeilings_(live, T) {
  var out = { budtender: 0, manager: Object.create(null), admin: 0 };
  var bt = T.budtender, mt = T.manager;
  out.budtender = incCalcBud_({ employee_id: '__ceiling__', storeSlug: '__none__',
      txn: Math.max(Number(bt.txnQualify) || 0, Number(bt.txnQualifyLowVol) || 0) + 1,
      aov: Number(bt.aovTarget) || 0, discount: 0 },
    T, { __ceiling__: { att: true } }).payroll;

  var stores = Object.create(null);
  (live.managers || []).forEach(function (m) { stores[String(m.storeSlug || '')] = 1; });
  Object.keys(stores).forEach(function (slug) {
    var inp = { __ceiling__: { att: true } };
    (live.budtenders || []).forEach(function (b) {
      if (String(b.storeSlug || '') === slug) inp[b.employee_id || b.nameKey] = { att: true };
    });
    /* BOTH discount tiers are tried and the better taken. Which of the two pays more is the
       scheme's business, not this function's — hardcoding "the tighter tier wins" would silently
       under-state the ceiling the day somebody sets them the other way round. */
    var best = 0;
    [0, (Number(bt.discountMaxPct) || 0) / 100].forEach(function (d) {
      var c = incCalcMgr_({ employee_id: '__ceiling__', storeSlug: slug, target: 1, sales: 1e9,
                            discount: d, aov: Number(mt.aovTarget) || 0 },
                          T, inp, live.budtenders || []);
      if (c.payroll > best) best = c.payroll;
    });
    out.manager[slug] = best;
  });
  out.admin = incCalcAdmin_({ target: 1, actual: 1e9,
    stores: (live.admin && Number(live.admin.stores)) || 0 }, T).bonus;
  return out;
}

/* A figure above the ceiling, and the two cases are NOT the same thing:
     computed  — the math produced more than the scheme can pay. That is a broken scheme or a
                 broken calc, nothing else, and it BLOCKS.
     override  — a person typed it. Sky can legitimately decide to pay somebody more, and the
                 approval email already names every override, so this WARNS rather than refusing.
   `paid` and `computed` are read from the rows about to be frozen, so what is checked is what
   gets written — positional indices, which is safe because HISTORY_HEADERS only ever appends. */
function ceilingProblems_(rows, live, T) {
  var out = { over_computed: [], over_override: [], ceilings: null };
  var ceil;
  try { ceil = payoutCeilings_(live, T); } catch (e) {
    out.error = 'could not work out the scheme\'s maximum: ' + String((e && e.message) || e);
    return out;
  }
  out.ceilings = { budtender: ceil.budtender, admin: ceil.admin, manager: ceil.manager };
  var slugById = Object.create(null);
  (live.managers || []).forEach(function (m) {
    slugById[String(m.employee_id || m.nameKey || '')] = String(m.storeSlug || '');
  });
  (rows || []).forEach(function (r) {
    var section = String(r[2] || ''), id = String(r[3] || ''), name = String(r[4] || '');
    var paid = Number(r[14]) || 0;
    var computed = (r[18] === '' || r[18] == null) ? paid : (Number(r[18]) || 0);
    var cap = section === 'budtender' ? ceil.budtender
            : section === 'manager'   ? ceil.manager[slugById[id]]
            : section === 'admin'     ? ceil.admin : null;
    if (cap == null) return;                       // a section with no ceiling is not a finding
    if (computed > cap + 0.005) {
      out.over_computed.push({ name: name, section: section, computed: computed, ceiling: cap });
    } else if (paid > cap + 0.005) {
      out.over_override.push({ name: name, section: section, paid: paid, ceiling: cap });
    }
  });
  return out;
}

/* WHAT EVERY CLOSED PERIOD HAS EVER DONE — the band a new one is sanity-checked against. Read from
   the real history tab only, so a practice rehearsal can never widen it.
   PERIODS WITH NO PAYROLL COLUMN AT ALL ARE SKIPPED, not counted as zero: the oldest imported
   report predates that column and every row of it is blank. Counting it would drop the floor to $0
   and make the band meaningless — the same '' -vs- 0 distinction the export and the payout PDF
   already turn on. */
function historyBand_(excludePp, historyRows) {
  var out = { periods: 0, payroll_min: null, payroll_max: null, paid_min: null, paid_max: null };
  var rows = historyRows || null;
  if (!rows) {
    try { rows = readTab_(HISTORY_TAB, HISTORY_HEADERS); } catch (e) { out.error = String((e && e.message) || e); return out; }
  }
  var by = Object.create(null);
  (rows || []).forEach(function (r) {
    var pp = String(r.pp_start || '');
    if (!pp || pp === String(excludePp || '')) return;
    if (!by[pp]) by[pp] = { total: 0, paid: 0, any: false };
    var v = r.payroll;
    if (v === '' || v == null) return;             // blank is "not stated", not zero
    by[pp].any = true;
    var n = Number(v) || 0;
    by[pp].total += n;
    if (n > 0) by[pp].paid++;
  });
  Object.keys(by).forEach(function (pp) {
    var b = by[pp];
    if (!b.any) return;
    out.periods++;
    var t = Math.round(b.total * 100) / 100;
    if (out.payroll_min === null || t < out.payroll_min) out.payroll_min = t;
    if (out.payroll_max === null || t > out.payroll_max) out.payroll_max = t;
    if (out.paid_min === null || b.paid < out.paid_min) out.paid_min = b.paid;
    if (out.paid_max === null || b.paid > out.paid_max) out.paid_max = b.paid;
  });
  return out;
}

/* Outside everything that has ever happened. A WARNING, never a refusal — 27 periods is a small
   sample and a genuinely bigger fortnight is allowed to exist; what is not allowed is for it to go
   unremarked on the one screen where somebody is deciding to pay it. */
function bandWarnings_(total, peoplePaid, band) {
  var out = [];
  if (!band || !band.periods) return out;
  if (band.payroll_min !== null && (total < band.payroll_min || total > band.payroll_max)) {
    out.push({ code: 'total_outside_history',
      message: 'the payroll total for this period is ' + wfMoney_(total) + ' — every one of the ' +
        band.periods + ' closed periods has landed between ' + wfMoney_(band.payroll_min) +
        ' and ' + wfMoney_(band.payroll_max) + '. Worth a look before approving.' });
  }
  if (band.paid_min !== null && (peoplePaid < band.paid_min || peoplePaid > band.paid_max)) {
    out.push({ code: 'headcount_outside_history',
      message: peoplePaid + ' people earned something this period — closed periods have ranged ' +
        'from ' + band.paid_min + ' to ' + band.paid_max + '.' });
  }
  return out;
}

function incentiveBlockers_(live, spiffFailed, spiffAck, coverageAck, totalsAck) {
  var out = [];
  if (live.payPeriod && live.payPeriod.current) {
    out.push({ code: 'period_open', message: 'this pay period is still open (' +
      live.payPeriod.start + ' → ' + live.payPeriod.end +
      '). Sales bonuses are not final until it ends.' });
  }
  if (spiffFailed && !spiffAck) {
    out.push({ code: 'spiff_unreadable', message: 'SPIFF could not be read (' +
      ((live.spiff && live.spiff.error) || 'unknown') + '), so vendor amounts would freeze at $0 ' +
      'for everyone and this record cannot be edited afterwards.' });
  }
  /* THE SAME ARGUMENT AS `spiff_unreadable` ONE LINE UP, APPLIED TO THE LARGER NUMBER. That blocker
     exists because unreadable vendor money would freeze at $0 for everyone with no way to tell
     afterwards. But SPIFF cancels out of `payroll` entirely and the Capstone export carries payroll
     ONLY — while the seller list DECIDES payroll. Crew guarded the figure that never reaches the
     payroll file and left the one that IS the payroll file unguarded. */
  var cov = rosterCoverage_(live);
  if (!cov.ok && !coverageAck) {
    if (cov.reason === 'registry_unreadable') {
      out.push({ code: 'coverage_unknown', message: 'the employee registry could not be read, so ' +
        'Crew cannot tell whether a whole store is missing from these figures — and that check ' +
        'is the only thing standing between a feed blip and a frozen record that pays a store ' +
        'nothing.' });
    } else {
      var _named = coverageStoreNames_(cov.missing);
      var _heads = cov.missing.map(function (st) { return cov.staff[st]; });
      out.push({ code: 'store_missing', message: 'these figures contain no sellers at all from ' +
        _named.join(', ') + ' — the roster shows ' + _heads.join(' and ') +
        ' active there for this period. A store whose sales failed to load looks exactly like a ' +
        'store that sold nothing: every other figure on the screen stays plausible and no total ' +
        'looks short, because the missing people never contributed to one. This record cannot be ' +
        'edited afterwards.' });
    }
  }
  /* THE FIGURES THAT ARE PRESENT, against Dutchie's own closing report. rosterCoverage_ one block
     up asks whether a whole store is ABSENT; this asks whether what did arrive adds up. Different
     questions, different acknowledgements — see the header on storeTotals_. */
  var tot = storeTotals_(live);
  if (tot.state !== 'ok' && !totalsAck) {
    if (tot.state === 'mismatch') {
      out.push({ code: 'store_totals_mismatch', message: 'these figures do not agree with ' +
        'Dutchie\'s own closing report: ' + tot.mismatches.map(function (m) {
          return coverageStoreNames_([m.store])[0] + ' is ' +
                 (m.sales_diff_pct === null ? 'unreconcilable' : m.sales_diff_pct + '% out on sales') +
                 (m.txns_diff_pct !== null && Math.abs(m.txns_diff_pct) > TOTALS_TXN_TOL_PCT
                   ? ' and ' + m.txns_diff_pct + '% out on transactions' : '') +
                 ' (' + wfMoney_(m.staff_sales) + ' from the staff, ' + wfMoney_(m.report_sales) +
                 ' on the report)';
        }).join('; ') + '. The staff figures and the store report come from different Dutchie ' +
        'sources, so they disagreeing by more than ' + TOTALS_SALES_TOL_PCT + '% means one of them ' +
        'is wrong — and this record cannot be edited afterwards.' });
    } else {
      out.push({ code: 'store_totals_unknown', message: 'Crew could not check these figures ' +
        'against Dutchie\'s closing report — ' + (tot.reason || 'reason unknown') + '. A check ' +
        'that cannot report it ran is indistinguishable from one that passed, and this is the ' +
        'check on the numbers that decide payroll.' });
    }
  }
  return out;
}

/**
 * ?action=incentive_send&pp_start=…  — Mike hands a closed period to Sky.
 * Computes it exactly as approval will, so the email says what approval would write.
 */
function incentiveSend_(p) {
  /* PREVIEW is deploy-secret so the email can be dry-run from a shell before the first real pay
     period closes — otherwise the first time anyone sees this email is the day it matters. It
     changes NO state, mints no token, and is allowed on an OPEN period, which the real send
     refuses. Everything else runs identically: the body comes from the same builder, because a
     preview that renders different HTML tests nothing. */
  var preview = isTruthyFlag_(p.preview || '');
  /* REQUEST TIMING, as in incentiveApprove_: additive, clock-only. Set BEFORE the dry run below, so
     a send is recorded as a send and not as the approve dry run it contains (first call wins). */
  reqVariant_(preview ? 'preview' : 'send');
  var auth;
  if (preview && deploySecretOk_(p)) auth = { ok: true, user: String(p.as || 'preview'), role: 'admin' };
  else {
    auth = requireCrew_(p);
    if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
    if (!canEdit_(auth)) return { ok: false, error: 'read-only' };
  }
  var pp = String(p.pp_start || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };
  /* Checked before "already pending", which is exactly what a late retry of a send that worked
     would otherwise be told. A preview writes nothing and is never recorded. */
  var rq = preview ? { id: '' } : payReqId_(p);
  if (rq.error) return { ok: false, error: rq.error };
  var _seen = payReqCached_(rq, 'incentive_send');
  if (_seen) return _seen;
  if (!preview) {
    if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) {
      return { ok: false, error: pp + ' is already a closed record' };
    }
    var wfPrev = wfGet_(pp);
    if (wfPrev && wfPrev.status === 'pending') {
      return { ok: false, error: 'already sent for approval on ' + wfPrev.sent_at + ' by ' + wfPrev.sent_by };
    }
  }

  reqMark_('precheck');     // sign-in check, request-id hint, the history and workflow tab reads
  var pre, _over = { rows: [], net: 0 };
  if (preview) {
    /* incentiveApprove_ refuses an open period, which is correct for approving and useless for
       previewing. Compute the same figures directly instead of loosening that guard. */
    /* THE SAME SHAPE APPROVAL WILL FREEZE — fetch (with the practice window split), stamp, fold —
       from the one function that does it, because this branch keeping its own copy is how the
       floater fold went missing here for a week after it was fixed on the approval path. */
    var live = perfForWrite_(pp);
    if (live.ok === false) return live;
    /* THE FLOATER FOLD, AND IT WAS MISSING HERE — the third time this exact omission has been
       found, on the third of the three paths that shape these rows.

       `incentiveApprove_` already carries the note: "Anything that shapes the ROWS has to run on
       both paths or the two answers drift." There were never two paths. `getIncentive_` folds and
       approval folds; this branch computed its own figures from the unfolded rows, so a floater
       stayed split across the stores they covered — listed twice, counted toward two stores'
       team-attendance headcounts, and paying two managers $25 each for one person showing up.

       Caught 2026-09-09 on the practice period: this preview reported 39 people and $1,035 where
       the record it is previewing froze 38 and $970. Drew Phillips, split Portland/River.

       WHY IT MATTERS MORE THAN IT LOOKS, given this branch writes nothing. It is the ONLY way to
       see the approval email before the fortnight it decides — that is the whole reason the route
       is deploy-secret and allowed on an open period. This file's own argument for the shared body
       builder is that "a preview that renders different HTML tests nothing"; a preview that renders
       different NUMBERS is worse, because it looks like it worked. Same failure as the override
       under-count on 2026-09-02, one line further up.

       Ordered stamp → fold → SPIFF, matching both other paths exactly: an input is keyed on
       employee_id and SPIFF folds onto whichever rows exist, so folding afterwards would mean
       deciding which of two rows kept the vendor money. The first two of those three now come from
       `perfForWrite_` above rather than from a copy kept here. */
    /* GX Core's scheme, the same one incentiveApprove_ will use. A preview computed against
       Leaderboard's copy would show a total the approval then does not produce. */
    var _sch = approvalThresholds_(live);
    if (!_sch.ok) return { ok: false, error: _sch.error };
    /* FOLD SPIFF, exactly as approval does. Omitting this was the whole bug: the preview reported
       no vendor money and none of the checks, while its payroll total agreed with approval's —
       because SPIFF cancels out of payroll. A dry run that is only right about the number nobody
       doubted is worse than none, because it is trusted. */
    var _spiffFailed = false, _spiffTotal = 0;
    var _ack = String(p.spiff_unavailable || '') === 'yes';
    var _covAck = String(p.coverage_ok || '') === 'yes';
    var _totalsAck = String(p.totals_ok || '') === 'yes';
    var _paidCount = 0;
    reqMark_('checks_second');   // the floater fold and the scheme read from GX Core
    applySpiffEarnings_(live, (live.payPeriod || {}).start || pp);
    reqMark_('spiff_read');
    _spiffFailed = !!(live.spiff && live.spiff.ok === false);

    var T = _sch.T, inputs = inputsFor_(pp), n = 0;
    var sp = { budtender: 0, manager: 0, admin: 0 };
    /* THE OVERRIDE IS APPLIED HERE TOO, and it was not until 2026-09-02. This branch summed
       `c.payroll` — the COMPUTED figure — while `incentiveApprove_` sums `incPayroll_(computed, i)`,
       the figure a human actually recorded. So the preview under-stated the total by every override
       on the period: Laural Nelson's $25 (paid at 1.00%, now computing $0 at 1.04%) made a $940
       fortnight render as $915 in the email.

       That is the one thing a preview must never do. This file's own argument for the shared
       builder is that "a preview that renders different HTML tests nothing" — and a preview that
       renders different NUMBERS is worse, because it looks like it worked. `incPayroll_` is the
       single applier; calling it here is what keeps the two paths honest, not a second copy of the
       rule. */
    _over = { rows: [], net: 0 };
    function _paid(r, c) {
      var i = inputs[r.employee_id] || {};
      var computed = c.payroll == null ? c.bonus : c.payroll;
      var paid = incPayroll_(computed, i);
      if (paid !== computed) {
        _over.rows.push({ name: displayNameOf_(r) || r.name || '', paid: paid, computed: computed,
                          note: String(i.overrideNote || '') });
        _over.net += (paid - computed);
      }
      if (paid > 0) _paidCount++;
      return paid;
    }
    (live.budtenders || []).forEach(function (b) {
      var c = incCalcBud_(b, T, inputs); sp.budtender += _paid(b, c) || 0;
      _spiffTotal += Number(c.spiff) || 0; n++;
    });
    (live.managers || []).forEach(function (m) {
      var c = incCalcMgr_(m, T, inputs, live.budtenders || []);
      sp.manager += _paid(m, c) || 0; _spiffTotal += Number(c.spiff) || 0; n++;
    });
    if (live.admin) { sp.admin += incCalcAdmin_(live.admin, T).bonus || 0; n++; }
    _over.net = Math.round(_over.net * 100) / 100;
    Object.keys(sp).forEach(function (k) { sp[k] = Math.round(sp[k] * 100) / 100; });
    _spiffTotal = Math.round(_spiffTotal * 100) / 100;
    /* The blockers are REPORTED, not enforced: the preview writes nothing, and it is deliberately
       allowed on an open period. `would_block` is empty for a period approval would accept. */
    pre = { ok: true, rows: n, overrides: _over,
            payroll_total: Math.round((sp.budtender + sp.manager + sp.admin) * 100) / 100,
            split: sp, pp_end: (live.payPeriod || {}).end || '', unmatched: live.unmatched || [],
            still_open: !!(live.payPeriod || {}).current,
            spiff: incentiveSpiffReport_(live, _spiffFailed, _ack, _spiffTotal),
            thresholds: { source: _sch.source, leaderboard_agrees: _sch.lb_agrees,
                          leaderboard_check: _sch.lb_check },
            coverage: rosterCoverage_(live),
            /* SAME RULE AS `coverage` ONE LINE UP: the dry run has to be able to show the check
               RAN, not merely that it found nothing. `would_block` empty and `store_totals`
               absent are the same array. */
            store_totals: storeTotals_(live),
            warnings: bandWarnings_(Math.round((sp.budtender + sp.manager + sp.admin) * 100) / 100,
                                    _paidCount, historyBand_(pp)),
            would_block: incentiveBlockers_(live, _spiffFailed, _ack, _covAck, _totalsAck) };
    /* COARSER on the preview than on approve: inputs, the math, coverage, store totals, the band
       and the blockers are one object literal here and are timed as one block. */
    reqMark_('calc_and_band');
  } else {
    pre = incentiveApprove_({ token: authParamValue_(p), pp_start: pp });   // dry — validates + totals
    if (pre.ok === false) return pre;
  }

  /* Single-use, 72 hours, and bound to the TOTAL that was sent. If anything about the period
     changes after the email goes out, the link refuses and sends Sky into the app to look —
     a standing key to payroll in an inbox is the thing to avoid, not the click. */
  var token = preview ? 'PREVIEW' : Utilities.getUuid().replace(/-/g, '');
  var expires = new Date(new Date().getTime() + 72 * 3600 * 1000).toISOString();
  if (!preview) {
    /* CLAIM THE SEND UNDER THE LOCK, THEN MAIL OUTSIDE IT. The "already pending" check at the top
       ran before the dry run, which takes seconds — so a retried copy of this request could pass it
       too, and each copy then mailed its own email with its own token, the first one's Approve link
       already dead. Asked again here; whoever sets `pending` first is the one that mails. `wfPrev`
       is re-read in here as well, because it is what a failed send rolls back to. */
    var claimLocked = function () {
      if (historyPeriods_(pp).some(function (h) { return h.pp_start === pp; })) {
        return { ok: false, error: pp + ' is already a closed record' };
      }
      var cur = wfGet_(pp);
      if (cur && cur.status === 'pending') {
        return { ok: false, error: 'already sent for approval on ' + cur.sent_at + ' by ' + cur.sent_by +
                 ', moments ago, while this request was preparing (a retry, or a second click) — ' +
                 'only one email went out' };
      }
      wfPrev = cur;
      wfSet_(pp, { status: 'pending', sent_by: auth.user || '', sent_at: new Date().toISOString(),
                   decided_by: '', decided_at: '', note: '', token: token, token_expires: expires,
                   sent_total: String(pre.payroll_total) });
      return { ok: true, pp_start: pp, status: 'pending', rows: pre.rows, payroll_total: pre.payroll_total };
    };
    var rqRow = 0, replay = null;
    var claimed = withPayLock_(function () {
      /* A stalled copy of a send that already went out, landing after the period was sent BACK:
         every guard below says "draft, go ahead", and it would mail a second approval request for
         figures the approver has just returned. */
      replay = payReqSeen_(rq, 'incentive_send');
      if (replay) return replay;
      var res = claimLocked();
      rqRow = payReqRecord_(rq, 'incentive_send', pp, auth.user, res);
      return res;
    });
    reqMark_('claim_write');     // the whole locked block: lock wait, re-check reads, the workflow row
    if (replay) return replay;
    if (!claimed.ok) return claimed;
  }

  /* "prepared by preview." is what the sender line read on a dry run, because the preview branch
     borrows `auth.user` and defaults it to the literal string 'preview'. Pass `as=mike` to rehearse
     it as a person; with nothing given it now reads as a sentence instead of a variable. */
  var _sender = preview ? (p.as ? String(p.as) : 'a preview run') : (auth.user || 'a manager');
  var html = wfApprovalEmail_(pp, pre, _sender, token, preview);
  var to = preview
    ? String(p.to || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean)
    : wfApproverEmails_();
  /* SKY IS AWAY: the backup is told now, not four hours from now. Recorded against this send's
     `sent_at` so the escalation sweep does not mail him the same period a second time. */
  var _awayCover = !preview && approverAway_().on;
  if (_awayCover) {
    wfBackupEmails_().forEach(function (e) { if (to.indexOf(e) < 0) to.push(e); });
  }
  /* The preview echoes the SAME blocks the approval dry run returns. Returning only totals is what
     made this route quietly useless: it could not have told anyone that vendor money was missing,
     that a program was unpayable, or that the period was still open. */
  if (preview && !to.length) return { ok: true, preview: true, pp_start: pp, rows: pre.rows,
                                      payroll_total: pre.payroll_total, split: pre.split,
                                      still_open: !!pre.still_open,
                                      spiff: pre.spiff, thresholds: pre.thresholds,
                                      /* The JSON must say what the EMAIL says. Without this the
                                         dry run reported `overrides: 0` while the rendered body
                                         named Levy Nelson's $25 — the two halves of the same
                                         preview disagreeing is exactly the confusion a preview
                                         exists to remove. */
                                      overrides: pre.overrides || { rows: [], net: 0 },
                                      /* Same rule as `overrides` above: the JSON has to say what
                                         the email says. `would_block` alone reports that coverage
                                         PASSED and cannot show that it RAN — and "no store is
                                         missing" and "the check never happened" are the same empty
                                         array. This is how a dry run proves the guard is live. */
                                      coverage: pre.coverage || null,
                                      /* Same rule again: the email body carries the reconciliation
                                         block, so the JSON has to carry the same facts or the two
                                         halves of one preview disagree. */
                                      store_totals: pre.store_totals || null,
                                      warnings: pre.warnings || [],
                                      would_block: pre.would_block || [],
                                      unmatched: pre.unmatched || [],
                                      to: wfApproverEmails_(), html: html,
                                      note: 'nothing sent — add &to=someone@… to actually mail it' };

  reqMark_('email_build');       // rendering the email and resolving who it goes to
  var mailed = [];
  if (to.length) {
    try {
      /* THE PRACTICE MARKER GOES IN THE SUBJECT, not only in the body. This email exists to be
         acted on from an inbox, sometimes on a phone, and the one thing its reader must never do is
         approve a rehearsal believing it is payroll — or ignore a real one believing it is a drill.
         A body banner is read after the decision to open; a subject prefix is read before it.
         Practice is announced FIRST because it is the stronger claim: a practice preview is still,
         above all, not real. */
      sendMail_({ to: to.join(','), name: 'GX Crew', htmlBody: html,
        subject: (isPracticePeriod_(pp) ? '[PRACTICE] ' : '') + (preview ? '[PREVIEW] ' : '') +
                 'Approve incentive — ' + (isPracticePeriod_(pp) ? practiceSource_(pp) : pp) });
      mailed = to;
      if (_awayCover) { var _w = wfGet_(pp); if (_w) escalationMark_(pp, _w.sent_at, 'away'); }
    } catch (e) {
      /* A SEND THAT REACHED NOBODY IS NOT A SEND, so it must not leave the period `pending`.
         This used to argue the opposite — "the state is already pending, which is correct — it WAS
         sent for approval". It was not: nobody was told, and there is no approver sitting on an
         email. Worse, this route REFUSES a period that is already `pending`, so the failed send
         locked the period out of being re-sent by anyone; the only way back was break glass. */
      if (!preview) wfUnsend_(pp, wfPrev);
      var failedSend = { ok: true, pp_start: pp, status: preview ? 'preview' : (wfPrev && wfPrev.status) || 'draft',
               rows: pre.rows, payroll_total: pre.payroll_total, mailed: [],
               warning: 'the email failed, so the period was left where it was — try again: ' +
                        String((e && e.message) || e) };
      if (!preview) payReqUpdate_(rq, rqRow, 'incentive_send', failedSend);
      return failedSend;
    }
  }
  reqMark_('email');             // the send itself (a FAILED send returns above and is unattributed)
  /* Same rule for the quieter failure: no approver RESOLVED, so nothing was mailed and nobody is
     waiting. Rolling back is what keeps the button pressable once cfg.crewApprover is readable
     again — a stuck `pending` with no email out is the state nobody can clear from the screen. */
  if (!preview && !mailed.length) wfUnsend_(pp, wfPrev);
  /* The split is echoed back, not just put in the email: a send that reports only a total cannot
     be checked against the screen without opening the mail, and the whole reason it is in the
     email is that the two must agree. */
  /* Overrides here too — this is the return for a preview that DID mail, and for every real send.
     Fixing only the no-recipient branch left the more common path still reporting `overrides: 0`
     beside an email that named Levy Nelson's $25 correctly. Two returns, one rule. */
  var sent = { ok: true, preview: preview || undefined, pp_start: pp,
           overrides: pre.overrides || { rows: [], net: 0 },
           status: preview ? 'preview'
                 : (mailed.length ? 'pending' : ((wfPrev && wfPrev.status) || 'draft')), rows: pre.rows,
           payroll_total: pre.payroll_total, split: pre.split, mailed: mailed,
           still_open: !!pre.still_open,
           warning: mailed.length ? '' : (noApproverError_() + ' — nobody was emailed, so ' + pp +
                                          ' was left where it was') };
  if (!preview) payReqUpdate_(rq, rqRow, 'incentive_send', sent);
  return sent;
}

/* ONE builder for the real email and the preview. Two would drift, and the drift would only show
 * up on the day it mattered. */
function wfApprovalEmail_(pp, pre, sender, token, preview) {
  var link = CREW_URL + '#incentive/' + encodeURIComponent(pp);
  var approveLink = CREW_URL + '#approve/' + encodeURIComponent(pp) + '/' + token;
  var isPrac = isPracticePeriod_(pp);
  /* The period as a HUMAN reads it. `practice-2026-08-17` is a storage key and means nothing to
     the approver; the fortnight it rehearses means everything, because that is the shape of the
     numbers below. The banner says which it is; the dates say which fortnight. */
  var ppLabel = isPrac ? practiceSource_(pp) : pp;
  return '<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:560px">' +
    /* RED, AND FIRST. Everything else in this email is designed to be trusted at a glance, which is
       exactly why a rehearsal has to interrupt before the figures are read rather than explain
       itself after them. It is louder than the preview banner below it on purpose: a preview is a
       real period not yet sent, a practice is not a real period at all. */
    (isPrac ? '<p style="background:#7f1d1d;color:#fff;padding:10px 12px;border-radius:6px;' +
       'margin:0 0 16px;font-size:13px"><strong>PRACTICE — this is not payroll.</strong> ' +
       'A rehearsal of the ' + ppLabel + ' pay period. Approving it pays nobody, files nothing to ' +
       'the payout archive and changes no record. The real ' + ppLabel + ' period is untouched.' +
       '</p>' : '') +
    (preview ? '<p style="background:#fde68a;color:#4a3208;padding:8px 12px;border-radius:6px;' +
       'margin:0 0 16px;font-size:13px"><strong>Preview.</strong> Nothing was sent for approval and ' +
       'the button below will not approve anything' +
       (pre.still_open ? ' — this pay period is still open, so these figures are not final.' : '.') +
       '</p>' : '') +
    '<h2 style="margin:0 0 4px">Incentive ready for approval</h2>' +
    '<p style="margin:0 0 16px;color:#555">Pay period <strong>' + ppLabel + ' → ' +
      (pre.pp_end || '') + '</strong>' + (isPrac ? ' <em>(practice)</em>' : '') +
      ', prepared by ' + sender + '.</p>' +
    /* The same breakdown, in the same order, as the header of the screen this links to. Reading
       one figure in the email and four on the page invites a decision made on a number that was
       never compared — and the split is where a wrong SPIFF or a missed attendance shows up. */
    (function () {
      var sp = pre.split || {};
      function row(label, v, strong) {
        return '<tr><td style="padding:5px 22px 5px 0;color:#555' +
          (strong ? ';border-top:1px solid #ddd;padding-top:9px' : '') + '">' + label + '</td>' +
          '<td style="text-align:right;font-weight:700;font-size:' + (strong ? '17px' : '15px') +
          (strong ? ';border-top:1px solid #ddd;padding-top:9px' : '') + '">' + wfMoney_(v) + '</td></tr>';
      }
      return '<table style="border-collapse:collapse;margin-bottom:18px">' +
        row('Manager bonuses', sp.manager || 0) +
        row('Budtender bonuses', sp.budtender || 0) +
        row('Admin', sp.admin || 0) +
        row('Total', pre.payroll_total, true) +
        '<tr><td style="padding:9px 22px 0 0;color:#555">People</td>' +
          '<td style="text-align:right;padding-top:9px">' + pre.rows + '</td></tr>' +
        (pre.unmatched && pre.unmatched.length
          ? '<tr><td style="padding:5px 22px 0 0;color:#a33">Not on the roster</td>' +
            '<td style="text-align:right;color:#a33">' + pre.unmatched.join(', ') + '</td></tr>' : '') +
        '</table>';
    })() +
    /* MANUAL ADJUSTMENTS — asked for by Sky, 2026-09-02, and the reasoning is worth keeping.
       Every other number in this email is arithmetic the approver could re-derive from the period.
       An override is the one figure a PERSON decided, and clicking Approve is what makes it
       permanent. Leaving it discoverable only as a gold diamond inside the app means the approval
       email — the thing actually being acted on — is silent about the only human judgement in it.

       Amber, and the same diamond the screen uses, because an overruled figure is neither good news
       nor an error: it is a decision. Named individually rather than counted, since "2 manual
       adjustments" invites approving without knowing whose pay was set by hand — and the reason is
       carried through for the same purpose it is required at entry, so somebody reading this next
       year can see WHY the figure disagrees with the arithmetic. */
    (function () {
      var ov = pre.overrides || {};
      var list = ov.rows || [];
      if (!list.length) return '';
      var net = Number(ov.net) || 0;
      return '<div style="border-left:3px solid #d4a847;background:#fdf6e3;padding:10px 14px;' +
        'margin:0 0 18px;border-radius:0 6px 6px 0">' +
        '<p style="margin:0 0 6px;font-weight:700;color:#7a5c10;font-size:13px">&#9670; ' +
        list.length + (list.length === 1 ? ' figure was' : ' figures were') + ' set by hand' +
        (net ? ' (' + (net > 0 ? '+' : '\u2212') + wfMoney_(Math.abs(net)).replace('$', '$') +
               ' against what the math computes)' : '') + '</p>' +
        '<table style="border-collapse:collapse;font-size:13px">' +
        list.map(function (o) {
          return '<tr><td style="padding:2px 14px 2px 0;color:#4a3208">' + (o.name || '') + '</td>' +
            '<td style="padding:2px 14px 2px 0;text-align:right;font-weight:700;color:#7a5c10">' +
            wfMoney_(o.paid) + '</td>' +
            '<td style="padding:2px 0;color:#8a7550">was ' + wfMoney_(o.computed) +
            (o.note ? ' &middot; ' + o.note : '') + '</td></tr>';
        }).join('') +
        '</table></div>';
    })() +
    /* THE INDEPENDENT CHECKS — what agrees with these figures, said out loud (2026-09-11).
       Everything above is Crew describing its own arithmetic. This is the one block in the email
       that comes from somewhere else: Dutchie's closing report, and 27 closed periods. It says so
       even when it passes, because "the stores reconcile" is the sentence that makes the rest
       trustworthy — and an email that only ever mentions the check when it fails cannot be told
       apart from one where the check quietly stopped running. */
    (function () {
      var t = pre.store_totals || null, warns = pre.warnings || [];
      if (!t && !warns.length) return '';
      var ok = t && t.state === 'ok';
      var head = !t ? '' : ok
        ? '&#10003; Store totals agree with Dutchie\'s closing report' +
          (t.stores && t.stores.length ? ' (' + t.stores.length + ' store' +
            (t.stores.length === 1 ? '' : 's') + ', within ' + TOTALS_SALES_TOL_PCT + '%)' : '')
        : t.state === 'mismatch'
          ? '&#9888; Store totals do NOT agree with Dutchie\'s closing report: ' +
            t.mismatches.map(function (m) { return m.store + ' ' + m.sales_diff_pct + '% out'; }).join(', ')
          : '&#9888; Store totals could not be checked — ' + (t.reason || 'reason unknown');
      var edge = ok && !warns.length ? '#22c55e' : '#d4a847';
      var bg   = ok && !warns.length ? '#f0fdf4' : '#fdf6e3';
      var fg   = ok && !warns.length ? '#14532d' : '#7a5c10';
      return '<div style="border-left:3px solid ' + edge + ';background:' + bg + ';padding:10px 14px;' +
        'margin:0 0 18px;border-radius:0 6px 6px 0">' +
        (head ? '<p style="margin:0;font-size:13px;color:' + fg + '">' + head + '</p>' : '') +
        warns.map(function (w) {
          return '<p style="margin:6px 0 0;font-size:13px;color:#7a5c10">&#9888; ' + w.message + '</p>';
        }).join('') + '</div>';
    })() +
    '<p style="margin:0 0 8px"><a href="' + approveLink + '" style="background:#22c55e;color:#04210f;' +
      'padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:700">Approve</a>' +
      '&nbsp;&nbsp;<a href="' + link + '" style="color:#0a7a3d">Open in GX Crew to review</a></p>' +
    '<p style="color:#777;font-size:12px;margin:14px 0 0">Approving freezes these figures as the ' +
      'record of what was paid. If something needs fixing, open it in Crew and send it back to ' +
      sender + ' with a note. This link works once and expires in 72 hours.</p>' +
    '</div>';
}

/** ?action=incentive_return&pp_start=…&note=…  — Sky sends it back for a fix. */
function incentiveReturn_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  var pp = String(p.pp_start || '').trim();
  var note = String(p.note || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };
  var decider = canDecide_(auth, pp);
  if (!decider.ok) return { ok: false, error: decider.error || 'only the named approver can send a period back' };
  /* A reason is required. "Sent back" with no note is a period that bounces again for the same
     thing, and the person fixing it has to guess what was wrong. */
  if (!note) return { ok: false, error: 'a reason is required — it is what the sender has to work from' };
  var rq = payReqId_(p);
  if (rq.error) return { ok: false, error: rq.error };
  var _seen = payReqCached_(rq, 'incentive_return');
  if (_seen) return _seen;
  /* Under the pay lock so a retried copy cannot also find it pending and mail the preparer twice —
     and with its request id, so a copy that stalls until the period has been sent AGAIN cannot send
     that second send back as well. */
  var wf = null, rqRow = 0, replay = null;
  var moved = withPayLock_(function () {
    replay = payReqSeen_(rq, 'incentive_return');
    if (replay) return replay;
    wf = wfGet_(pp);
    var res;
    if (!wf || wf.status !== 'pending') {
      res = { ok: false, error: pp + ' is not awaiting approval' };
    } else {
      wfSet_(pp, { status: 'draft', decided_by: auth.user || '', decided_at: new Date().toISOString(),
                   note: note, token: '', token_expires: '' });
      res = { ok: true, pp_start: pp, status: 'draft', returned_to: wf.sent_by, note: note };
    }
    rqRow = payReqRecord_(rq, 'incentive_return', pp, auth.user, res);
    return res;
  });
  if (replay) return replay;
  if (!moved.ok) return moved;

  var rows = rosterJoin_().rows || [];
  var sender = null;
  rows.forEach(function (r) { if (String(r.user_id || '') === wf.sent_by) sender = r; });
  var to = sender ? accountEmail_(sender) : '';
  if (to) {
    try {
      sendMail_({ to: to, subject: 'Incentive ' + pp + ' sent back', name: 'GX Crew',
        htmlBody: '<div style="font-family:system-ui,sans-serif;max-width:520px">' +
          '<h2 style="margin:0 0 4px">Sent back for a fix</h2>' +
          '<p style="margin:0 0 12px;color:#555">Pay period <strong>' + pp + '</strong>, returned by ' +
            (auth.user || 'the owner') + '.</p>' +
          '<blockquote style="margin:0 0 16px;padding:10px 14px;background:#f5f5f5;' +
            'border-left:3px solid #999">' + note.replace(/</g, '&lt;') + '</blockquote>' +
          '<p><a href="' + CREW_URL + '#incentive/' + encodeURIComponent(pp) + '">Open in GX Crew</a>' +
          '</p><p style="color:#777;font-size:12px">It is editable again. Nothing was written to the ' +
          'payroll record.</p></div>' });
    } catch (e) { /* the state change is what matters; a failed nudge is not a failed return */ }
  }
  var returned = { ok: true, pp_start: pp, status: 'draft', returned_to: wf.sent_by, note: note, mailed: to };
  if (decider.as === 'backup') {
    returned.primary = notifyPrimaryOfBackup_(pp, auth.user, 'sent back', decider.why, note);
  }
  payReqUpdate_(rq, rqRow, 'incentive_return', returned);
  return returned;
}

/**
 * ?action=incentive_unapprove&pp_start=…&reason=…&secret=…&confirm=yes
 *
 * THE BREAK GLASS. Deploy-secret only and deliberately not wired to any button: a screen that can
 * un-pay people is a screen where that eventually happens by accident.
 *
 * VOIDS, never deletes. Every row is copied to crew_incentive_voided with who did it and why,
 * before it leaves history — so the period can be rebuilt, and so an approved figure that somebody
 * removed leaves a trace rather than a gap. A `reason` is required for the same purpose.
 */
function incentiveUnapprove_(p) {
  /* TWO DOORS, ONE LOCK. Tooling still presents the deploy secret; a person presents a session and
     has to be the APPROVER — the same gate as Approve, so the person who can un-pay is exactly the
     person who could pay in the first place. Mike prepares a period and cannot reopen one.
     Checked in this order because deploySecretOk_ needs no session, and a cron has none. */
  var by = 'tooling';
  if (!deploySecretOk_(p)) {
    var auth = requireCrew_(p);
    if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
    if (!canApprove_(auth)) {
      return { ok: false, error: 'Only the approver can reopen a closed period. ' +
               'Preparing a period and un-paying one are different jobs.' };
    }
    by = String(auth.user || '');
  }
  var pp = String(p.pp_start || '').trim();
  var reason = String(p.reason || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };
  if (!reason) return { ok: false, error: 'reason required — voiding a paid period must say why' };
  /* A mis-click cannot write a sentence. This is the actual guard now that there is a button, so it
     asks for enough to be a sentence rather than enough to be non-empty. */
  if (reason.length < 12) {
    return { ok: false, error: 'reason is too short — say what is being corrected and why, ' +
             'it is the only record of this afterwards' };
  }

  /* THE WHOLE READ-COPY-DELETE RUNS UNDER THE PAY LOCK, and this is the route where going without
     it did the most damage. Rows are deleted by the row numbers read at the top; a retried copy
     reading the same numbers deletes them again AFTER the first copy has shifted every row beneath
     up — so it deletes a LATER period's paid rows, and voids this one twice. Held for the dry run
     too, which is only a read and keeps the body in one piece. */
  /* A reopen is the one write whose stalled twin does the most damage AFTER the fact: approve →
     reopen (stalls) → reopen (retry) lands → re-approve → the stalled copy lands and voids the NEW
     approval. Only the confirmed write carries an id; the dry run changes nothing. */
  var rq = String(p.confirm || '') === 'yes' ? payReqId_(p) : { id: '' };
  if (rq.error) return { ok: false, error: rq.error };
  var _seen = payReqCached_(rq, 'incentive_unapprove');
  if (_seen) return _seen;
  return withPayLock_(function () {
    var seen = payReqSeen_(rq, 'incentive_unapprove');
    if (seen) return seen;
    var res = incentiveUnapproveLocked_(p, pp, reason, by);
    payReqRecord_(rq, 'incentive_unapprove', pp, by, res);
    return res;
  });
}

/* The body of incentiveUnapprove_, run only while holding withPayLock_. Never call it directly. */
function incentiveUnapproveLocked_(p, pp, reason, by) {
  var sh = historySheet_(pp);
  var all = sh.getDataRange().getValues();
  var hit = [];
  for (var i = 1; i < all.length; i++) if (String(all[i][0]) === pp) hit.push(i);
  if (!hit.length) return { ok: false, error: 'no approved or imported history for ' + pp };

  var total = hit.reduce(function (a, i) { return a + (Number(all[i][14]) || 0); }, 0);
  if (String(p.confirm || '') !== 'yes') {
    return { ok: true, dry_run: true, pp_start: pp, rows: hit.length,
             payroll_total: Math.round(total * 100) / 100,
             note: 'nothing voided — re-send with confirm=yes' };
  }

  var now = new Date().toISOString();
  var vh = VOID_HEADERS();
  var vsh = sheetOf_(incTab_(VOID_TAB, pp), vh);
  /* WHO is folded into the stored reason rather than added as a column: VOID_HEADERS is
     HISTORY_HEADERS + two, and widening it would silently shift every existing voided row one
     column left the next time sheetOf_ reconciles the header. The rows already carry the approver
     in `source_file` ("approved by sky"); this records who UNDID it. */
  var stamped = reason + ' — reopened by ' + (by || 'tooling');
  /* DATES BACK TO TEXT BEFORE THEY LAND. The rows come out of the history sheet as whatever Sheets
     hands back, and writing them into a fresh tab with no '@' on the date columns lets Sheets parse
     them into Date objects — after which pp_start reads back as
     "Mon Aug 17 2026 00:00:00 GMT-0700" and never again equals '2026-08-17'. That is not cosmetic:
     it made the first 39 voided rows invisible to the route written to read them, so the audit
     trail existed and could not be queried. Same rule as everywhere else in this file — a calendar
     day is TEXT. */
  var ppsCol = vh.indexOf('pp_start'), ppeCol = vh.indexOf('pp_end');
  var copies = hit.map(function (i) {
    var row = all[i].concat([now, stamped]);
    if (ppsCol >= 0) row[ppsCol] = normDate_(row[ppsCol]) || String(row[ppsCol] || '');
    if (ppeCol >= 0) row[ppeCol] = normDate_(row[ppeCol]) || String(row[ppeCol] || '');
    return row;
  });
  var firstRow = vsh.getLastRow() + 1;
  vsh.getRange(firstRow, 1, copies.length, vh.length).setValues(copies);
  /* Pin the columns too, so the NEXT write cannot re-introduce it. */
  if (ppsCol >= 0) vsh.getRange(2, ppsCol + 1, Math.max(1, vsh.getLastRow() - 1), 1).setNumberFormat('@');
  if (ppeCol >= 0) vsh.getRange(2, ppeCol + 1, Math.max(1, vsh.getLastRow() - 1), 1).setNumberFormat('@');
  /* Bottom-up: deleting top-down shifts every row beneath and walks off its own indices. */
  for (var j = hit.length - 1; j >= 0; j--) sh.deleteRow(hit[j] + 1);

  wfSet_(pp, { status: 'draft', decided_by: '', decided_at: '', note: 'VOIDED: ' + stamped,
               token: '', token_expires: '' });
  return { ok: true, pp_start: pp, voided: copies.length, by: by,
           payroll_total: Math.round(total * 100) / 100, reason: stamped,
           note: 'copied to ' + VOID_TAB + ' — the period is editable again' };
}
function VOID_HEADERS() { return HISTORY_HEADERS.concat(['voided_at', 'void_reason']); }

/* A void row, read on the shape it was WRITTEN in. Rows voided before 2026-09-02 were copied when
   HISTORY_HEADERS had 18 columns, so they are 20 wide — read 22 wide by position, their voided_at
   sits in computed_payroll and void_reason in override_note, with the real two columns blank. An
   ISO stamp in a money column with nothing where voided_at belongs can only be that shape.

   READ-SIDE ONLY, and deliberately: those rows are the audit trail, and rewriting them to fit the
   newer header would be editing the record of what was un-paid. Every reader of the void log goes
   through this — incentive_voided grouped the 2026-08-17 reopen under an empty timestamp with no
   reason until it did. Mutates and returns the row. */
function voidRowShape_(r) {
  if (String(r.voided_at == null ? '' : r.voided_at).trim() === '' &&
      /^\d{4}-\d{2}-\d{2}T/.test(String(r.computed_payroll == null ? '' : r.computed_payroll))) {
    r.voided_at = r.computed_payroll; r.void_reason = r.override_note;
    r.computed_payroll = ''; r.override_note = ''; r._shape = 'pre-2026-09-02';
  }
  return r;
}

/**
 * ?action=incentive_voided[&pp_start=YYYY-MM-DD]  — what a reopen took away.
 *
 * WRITTEN SINCE THE BREAK-GLASS EXISTED, READABLE BY NOTHING UNTIL NOW. Every void copied its rows
 * to crew_incentive_voided for audit and no route ever read them back, so the record of what was
 * actually paid existed and could not be looked at through the app. That is not an audit trail, it
 * is a drawer nobody has the key to — and it cost a real question: after the first reopen, "which
 * person accounts for the $25 the total moved by?" could only be answered by opening the
 * spreadsheet by hand.
 *
 * APPROVER-ONLY, like the reopen it documents. These are frozen pay figures for named people, and
 * the same person who can void them is the one who needs to see what they voided.
 *
 * With no pp_start it lists the periods that have ever been reopened, newest first, so the screen
 * can say "this period was reopened" without fetching every row it took.
 */
function incentiveVoided_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  if (!canApprove_(auth)) return { ok: false, error: 'Only the approver can read voided figures' };

  var vh = VOID_HEADERS();
  var rows;
  /* The void log follows the period it belongs to: reopening a practice period is part of the
     rehearsal, and its trail must not appear in the audit of what the company actually un-paid. */
  try { rows = readTab_(incTab_(VOID_TAB, String(p.pp_start || '').trim()), vh).map(voidRowShape_); }
  catch (e) { return { ok: true, periods: [], rows: [], note: 'nothing has ever been voided' }; }

  /* COMPARED THROUGH normDate_, not as raw strings. Rows written before the fix above hold a real
     Date in pp_start, so an exact match finds nothing and the period reads as never reopened —
     which is the worst possible answer from an audit route, because it is indistinguishable from
     the truth. normDate_ has always tolerated a Date; this just asks it to. */
  function ppKey(v) { return normDate_(v) || String(v == null ? '' : v).trim(); }
  var want = ppKey(p.pp_start);
  if (!want) {
    /* One entry per (period, void) — a period reopened twice has two, and collapsing them would
       hide the second. Keyed on the timestamp, which is identical across every row of one void. */
    var seen = Object.create(null), out = [];
    rows.forEach(function (r) {
      var k = ppKey(r.pp_start) + '|' + r.voided_at;
      if (!seen[k]) {
        seen[k] = { pp_start: ppKey(r.pp_start), pp_end: ppKey(r.pp_end), voided_at: r.voided_at,
                    reason: r.void_reason, rows: 0, payroll_total: 0 };
        out.push(seen[k]);
      }
      seen[k].rows++;
      seen[k].payroll_total += Number(r.payroll) || 0;
    });
    out.forEach(function (o) { o.payroll_total = Math.round(o.payroll_total * 100) / 100; });
    out.sort(function (a, b) { return a.voided_at < b.voided_at ? 1 : a.voided_at > b.voided_at ? -1 : 0; });
    return { ok: true, periods: out };
  }

  var mine = rows.filter(function (r) { return ppKey(r.pp_start) === want; });
  if (!mine.length) return { ok: true, pp_start: want, rows: [], periods: [], note: 'never reopened' };
  /* Newest void first, so a period reopened more than once leads with what it looked like most
     recently rather than with the oldest version of it. */
  mine.sort(function (a, b) { return a.voided_at < b.voided_at ? 1 : a.voided_at > b.voided_at ? -1 : 0; });
  var total = mine.reduce(function (a, r) { return a + (Number(r.payroll) || 0); }, 0);
  return { ok: true, pp_start: want, rows: mine, voided_at: mine[0].voided_at,
           reason: mine[0].void_reason, payroll_total: Math.round(total * 100) / 100 };
}

/**
 * ?action=pay_audit&secret=…  — did a retried pay write ever land twice? (2026-09-14)
 *
 * withPayLock_ went live on 2026-09-14. Before it, two overlapping copies of one pay write could
 * both pass their guard, and each route leaves a DIFFERENT fingerprint in the sheet:
 *
 *   approve    two append batches for one period — same people, two `imported_at` stamps
 *   save       two inputs rows for one person + period (the math reads the last, saves hit the first)
 *   send       two workflow rows for one period on a first-ever send (the emails leave no trace)
 *   unapprove  two void batches for one period with the same people, moments apart — and the
 *              second copy's deletes landed on whatever had shifted into those row numbers
 *
 * STRICTLY READ-ONLY, and not by convention: it opens the spreadsheet by id and asks for tabs by
 * name, never through crewSheet_() or sheetOf_(), both of which CREATE what they cannot find. A tab
 * that does not exist is reported absent. Row references are 1-based sheet rows, header = row 1.
 *
 * The analysis is payAuditRows_, a pure function over raw values, so it is tested without a sheet.
 */
function payAudit_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var id = String(PropertiesService.getScriptProperties().getProperty(CREW_SHEET_ID_PROP) || '');
  if (!id) return { ok: false, error: 'Crew has no spreadsheet id on record' };
  var ss;
  try { ss = SpreadsheetApp.openById(id); }
  catch (e) { return { ok: false, error: 'could not open Crew\'s spreadsheet: ' + String((e && e.message) || e) }; }
  function raw(name) {
    var sh = ss.getSheetByName(name);
    if (!sh || sh.getLastRow() < 1) return null;
    return sh.getDataRange().getValues();
  }
  var out = { ok: true, at: new Date().toISOString() };
  [['real', ''], ['practice', '_practice']].forEach(function (k) {
    out[k[0]] = payAuditRows_({
      history: raw(HISTORY_TAB + k[1]), inputs: raw(INPUTS_TAB + k[1]), workflow: raw(WF_TAB + k[1]),
      voided: raw(VOID_TAB + k[1]), schemes: raw(SCHEME_TAB + k[1])
    }, { history: HISTORY_HEADERS, inputs: INPUTS_HEADERS, workflow: WF_HEADERS, voided: VOID_HEADERS(),
         schemes: SCHEME_HEADERS });
  });
  return out;
}

/**
 * ?action=inputs_dedupe&pp_start=…&employee_id=…&row=N&secret=…[&confirm=yes]
 *
 * THE CLEANUP FOR ONE THING pay_audit REPORTS: a person with two crew_incentive_inputs rows for one
 * pay period, left by a retried save before withPayLock_ existed (2026-09-14). Harmless while the
 * rows agree, a trap the moment they don't: saves update the FIRST row, `inputsFor_` reads the LAST,
 * so an edit after a reopen would never reach the math.
 *
 * It deletes exactly one row, and only when deleting it CANNOT change a figure: the row must be one
 * of at least two for that person and period, and every field the math reads (att, spiff, hours,
 * payroll_override, override_note) must equal a row that stays. Anything else is refused — two rows
 * that DISAGREE are a pay question for a person, not a cleanup. Deploy-secret, dry unless
 * confirm=yes, under the pay lock, and the sheet row is re-found by content inside the lock rather
 * than trusted from the request. Decided by Sky, 2026-09-14, for amirah_montaner on 2026-08-17.
 */
function inputsDedupe_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var pp = String(p.pp_start || '').trim(), eid = String(p.employee_id || '').trim();
  var row = Number(p.row);
  if (!pp || !eid || !(row >= 2)) return { ok: false, error: 'pp_start, employee_id and row (a sheet row, 2 or more) required' };
  var dry = String(p.confirm || '') !== 'yes';
  var FIELDS = ['att', 'spiff', 'hours', 'payroll_override', 'override_note'];
  return withPayLock_(function () {
    var sh = sheetOf_(incTab_(INPUTS_TAB, pp), INPUTS_HEADERS);
    var last = sh.getLastRow();
    if (last < 2) return { ok: false, error: 'the inputs tab is empty' };
    var vals = sh.getRange(2, 1, last - 1, INPUTS_HEADERS.length).getValues();
    function obj(r) {
      var o = {}; INPUTS_HEADERS.forEach(function (h, j) { o[h] = String(r[j] == null ? '' : r[j]).trim(); });
      return o;
    }
    var mine = [];
    vals.forEach(function (r, i) {
      var o = obj(r);
      if ((normDate_(r[0]) || o.pp_start) === pp && o.employee_id === eid) { o._row = i + 2; mine.push(o); }
    });
    if (mine.length < 2) {
      return { ok: false, error: eid + ' has ' + mine.length + ' inputs row(s) for ' + pp + ' — nothing to de-duplicate' };
    }
    var target = mine.filter(function (o) { return o._row === row; })[0];
    if (!target) {
      return { ok: false, error: 'sheet row ' + row + ' is not one of ' + eid + '\'s rows for ' + pp +
               ' (those are ' + mine.map(function (o) { return o._row; }).join(', ') + ') — nothing deleted' };
    }
    var keep = mine.filter(function (o) { return o._row !== row; });
    var twin = keep.filter(function (o) {
      return FIELDS.every(function (f) { return o[f] === target[f]; });
    })[0];
    if (!twin) {
      return { ok: false, error: 'row ' + row + ' disagrees with every other row for ' + eid + ' on ' + pp +
               ' — deleting it could change pay, so this is a decision for a person, not a cleanup. Nothing deleted.',
               rows: mine.map(function (o) { var c = {}; FIELDS.concat(['_row', 'updated_at', 'updated_by']).forEach(function (f) { c[f] = o[f]; }); return c; }) };
    }
    var summary = { ok: true, dry_run: dry, pp_start: pp, employee_id: eid, delete_row: row,
                    identical_to_row: twin._row, rows_before: mine.length, rows_after: mine.length - 1,
                    values: FIELDS.reduce(function (a, f) { a[f] = target[f]; return a; }, {}),
                    deleted_row_written: { updated_at: target.updated_at, updated_by: target.updated_by } };
    if (dry) { summary.note = 'nothing deleted — re-send with confirm=yes'; return summary; }
    sh.deleteRow(row);
    Logger.log('inputs_dedupe: deleted ' + INPUTS_TAB + ' row ' + row + ' (' + eid + ', ' + pp + '), identical to row ' + twin._row);
    summary.note = 'deleted — ' + eid + ' now has one inputs row for ' + pp + ', with the same values';
    return summary;
  });
}

/* The analysis behind pay_audit. `t` holds each tab's raw getValues() (header row first), or null
   for a tab that does not exist; `hdr` the headers the ENGINE reads each tab with.

   COLUMNS BY POSITION, THE WAY THE ENGINE READS THEM — not by the sheet's own header row. sheetOf_
   writes a header only when it creates a tab, so a tab created before a column was appended keeps
   the old, shorter header forever while every later write is wider. crew_incentive_voided is exactly
   that: created when HISTORY_HEADERS had 18 columns, so its header says `voided_at` over the column
   where newer rows hold computed_payroll. Read by header name, every void after 2026-09-02 grouped
   on a dollar amount. The drift itself is reported, because it is a fact about the sheet worth
   knowing — it just must not decide how the rows are read. */
function payAuditRows_(t, hdr) {
  hdr = hdr || {};
  function day(v) {
    if (v instanceof Date) return normDate_(v) || String(v);
    return String(v == null ? '' : v).trim();
  }
  function table(vals, want) {
    if (!vals || !vals.length) return { present: !!vals, rows: [], header_drift: null };
    var sheetHead = vals[0].map(function (h) { return String(h == null ? '' : h).trim(); });
    var head = want || sheetHead;
    var drift = want ? want.filter(function (h, j) { return sheetHead[j] !== h; }) : [];
    var rows = [];
    for (var i = 1; i < vals.length; i++) {
      if (vals[i].every(function (c) { return c === '' || c == null; })) continue;
      var o = { _row: i + 1 };
      head.forEach(function (h, j) { if (h) o[h] = vals[i][j]; });
      rows.push(o);
    }
    return { present: true, rows: rows,
             header_drift: drift.length ? { sheet_says: sheetHead.filter(Boolean), engine_reads: want } : null };
  }
  function money(n) { return Math.round(n * 100) / 100; }
  function groupBy(rows, keyFn) {
    var g = Object.create(null), order = [];
    rows.forEach(function (r) {
      var k = keyFn(r);
      if (!g[k]) { g[k] = []; order.push(k); }
      g[k].push(r);
    });
    return { g: g, keys: order };
  }
  function dups(rows, keyFn) {
    var by = groupBy(rows, keyFn), out = [];
    by.keys.forEach(function (k) {
      if (by.g[k].length > 1) out.push({ key: k, rows: by.g[k].map(function (r) { return r._row; }) });
    });
    return out;
  }

  var H = table(t.history, hdr.history), I = table(t.inputs, hdr.inputs), W = table(t.workflow, hdr.workflow),
      V = table(t.voided, hdr.voided), S = table(t.schemes, hdr.schemes);
  var findings = [];

  /* ── Closed records ─────────────────────────────────────────────────────────────────────────── */
  var hp = groupBy(H.rows, function (r) { return day(r.pp_start); });
  var periods = hp.keys.map(function (pp) {
    var rows = hp.g[pp];
    var batches = groupBy(rows, function (r) { return String(r.format || '') + '|' + String(r.imported_at || ''); });
    var people = dups(rows, function (r) {
      return String(r.section || '') + ':' + (String(r.employee_id || '') || 'name:' + String(r.pdf_name || ''));
    });
    var rowNums = rows.map(function (r) { return r._row; });
    var e = {
      pp_start: pp, rows: rows.length, first_row: Math.min.apply(null, rowNums),
      last_row: Math.max.apply(null, rowNums),
      contiguous: Math.max.apply(null, rowNums) - Math.min.apply(null, rowNums) + 1 === rows.length,
      payroll_total: money(rows.reduce(function (a, r) { return a + (Number(r.payroll) || 0); }, 0)),
      batches: batches.keys.map(function (k) {
        return { format: k.split('|')[0], imported_at: k.split('|').slice(1).join('|'), rows: batches.g[k].length };
      }),
      duplicate_people: people
    };
    if (people.length) {
      findings.push({ kind: 'history_duplicate_person', pp_start: pp, count: people.length, detail: people });
    }
    if (batches.keys.length > 1) {
      findings.push({ kind: 'history_multiple_batches', pp_start: pp, detail: e.batches });
    }
    return e;
  });

  /* ── Inputs: one row per person per period, or later edits stop reaching the math ────────────── */
  var FIELDS = ['att', 'spiff', 'hours', 'payroll_override', 'override_note'];
  var inputDups = dups(I.rows, function (r) { return day(r.pp_start) + '|' + String(r.employee_id || ''); })
    .map(function (d) {
      var rows = I.rows.filter(function (r) { return d.rows.indexOf(r._row) >= 0; });
      var first = rows[0], last = rows[rows.length - 1];
      return { pp_start: d.key.split('|')[0], employee_id: d.key.split('|')[1], rows: d.rows,
               /* When each copy was last written, and by whom — a race leaves two stamps moments
                  apart; two different sessions days apart is a different story. */
               written: rows.map(function (r) {
                 return { row: r._row, updated_at: String(r.updated_at || ''), updated_by: String(r.updated_by || '') };
               }),
               /* Which fields the math would read differently from what the screen last saved. */
               differing_fields: FIELDS.filter(function (f) {
                 return String(first[f] == null ? '' : first[f]) !== String(last[f] == null ? '' : last[f]);
               }) };
    });
  if (inputDups.length) findings.push({ kind: 'inputs_duplicate_row', count: inputDups.length, detail: inputDups });
  var inputPeriods = groupBy(I.rows, function (r) { return day(r.pp_start); });

  /* ── Workflow: one row per period ─────────────────────────────────────────────────────────────── */
  var wfDups = dups(W.rows, function (r) { return day(r.pp_start); });
  if (wfDups.length) findings.push({ kind: 'workflow_duplicate_row', detail: wfDups });

  /* ── Schemes: frozen once per approval ────────────────────────────────────────────────────────── */
  var schemeDups = dups(S.rows, function (r) { return day(r.pp_start); });
  if (schemeDups.length) findings.push({ kind: 'scheme_duplicate_row', detail: schemeDups });

  /* ── Void log: a reopen that ran twice ────────────────────────────────────────────────────────── */
  /* …and the OLDEST void rows are the opposite case: written 20 wide, before history gained
     computed_payroll and override_note, so read 22 wide their voided_at sits in computed_payroll.
     voidRowShape_ is the one place that knows it; incentive_voided reads through it too. */
  V.rows.forEach(voidRowShape_);
  var vb = groupBy(V.rows, function (r) { return day(r.pp_start) + '|' + String(r.voided_at || ''); });
  var voids = vb.keys.map(function (k) {
    var rows = vb.g[k];
    var ids = rows.map(function (r) {
      return String(r.section || '') + ':' + (String(r.employee_id || '') || 'name:' + String(r.pdf_name || ''));
    }).sort();
    var pp = k.split('|')[0];
    /* Was the period approved AGAIN after this void? Stamps are ISO strings, so they compare. */
    var at = k.split('|').slice(1).join('|');
    /* Which approval(s) the voided rows came from. A batch carrying TWO stamps with every person
       twice is a double approval that a later reopen swept out of history — the one place that
       race could still be seen after the fact. */
    var fromApprovals = groupBy(rows, function (r) { return String(r.imported_at || ''); });
    var reapproved = (hp.g[pp] || []).some(function (r) {
      return String(r.format || '') === 'approved' && String(r.imported_at || '') > at;
    });
    return { pp_start: pp, voided_at: at, rows: rows.length,
             sheet_rows: [rows[0]._row, rows[rows.length - 1]._row],
             payroll_total: money(rows.reduce(function (a, r) { return a + (Number(r.payroll) || 0); }, 0)),
             from_approvals: fromApprovals.keys.map(function (s) { return { imported_at: s, rows: fromApprovals.g[s].length }; }),
             duplicate_people_in_batch: dups(rows, function (r) {
               return String(r.section || '') + ':' + (String(r.employee_id || '') || 'name:' + String(r.pdf_name || ''));
             }),
             reason: String(rows[0].void_reason || ''), reapproved_after: reapproved, _ids: ids.join(','),
             /* The approval these rows came from — the voided copy keeps its own imported_at. */
             _approved: rows.map(function (r) { return String(r.imported_at || ''); }) };
  });
  /* Two batches for one period holding the SAME people within 15 minutes is the race; a genuine
     second reopen is a human finding something else wrong, which takes longer than that and — the
     tell that matters — cannot find the rows the first reopen already removed unless the period
     was approved again in between. */
  var doubleVoids = [];
  for (var a = 0; a < voids.length; a++) {
    for (var b = a + 1; b < voids.length; b++) {
      var x = voids[a], y = voids[b];
      if (x.pp_start !== y.pp_start || x._ids !== y._ids) continue;
      var gapMs = Math.abs(new Date(y.voided_at).getTime() - new Date(x.voided_at).getTime());
      var lo = x.voided_at < y.voided_at ? x.voided_at : y.voided_at;
      var hi = x.voided_at < y.voided_at ? y.voided_at : x.voided_at;
      var later = x.voided_at < y.voided_at ? y : x;
      /* An approval between the two voids shows up in either place: still in history, or — when
         the second reopen removed it — on the rows that second reopen copied into the log. */
      var approvedBetween = (hp.g[x.pp_start] || []).some(function (r) {
        var s = String(r.imported_at || '');
        return String(r.format || '') === 'approved' && s > lo && s < hi;
      }) || later._approved.some(function (s) { return s > lo && s < hi; });
      if (!approvedBetween || (isFinite(gapMs) && gapMs < 15 * 60 * 1000)) {
        doubleVoids.push({ pp_start: x.pp_start, voided_at: [x.voided_at, y.voided_at],
                           gap_seconds: isFinite(gapMs) ? Math.round(gapMs / 1000) : null,
                           approved_between: approvedBetween });
      }
    }
  }
  if (doubleVoids.length) findings.push({ kind: 'void_same_rows_twice', detail: doubleVoids });
  voids.forEach(function (v) {
    if (v.duplicate_people_in_batch.length) {
      findings.push({ kind: 'void_batch_duplicate_person', pp_start: v.pp_start, voided_at: v.voided_at,
                      detail: v.duplicate_people_in_batch, from_approvals: v.from_approvals });
    }
    delete v._ids; delete v._approved;
  });

  return {
    tabs: { history: H.present, inputs: I.present, workflow: W.present, voided: V.present, schemes: S.present },
    header_drift: { history: H.header_drift, inputs: I.header_drift, workflow: W.header_drift,
                    voided: V.header_drift, schemes: S.header_drift },
    clean: findings.length === 0,
    findings: findings,
    history: periods,
    inputs: inputPeriods.keys.map(function (pp) { return { pp_start: pp, rows: inputPeriods.g[pp].length }; }),
    workflow: W.rows.map(function (r) {
      return { row: r._row, pp_start: day(r.pp_start), status: String(r.status || ''),
               sent_at: String(r.sent_at || ''), decided_at: String(r.decided_at || ''),
               sent_total: String(r.sent_total || ''),
               note_head: String(r.note || '').slice(0, 80) };
    }),
    schemes: S.rows.map(function (r) { return { row: r._row, pp_start: day(r.pp_start), frozen_at: String(r.frozen_at || '') }; }),
    voids: voids
  };
}

/* ══ Thresholds — GX Core holds them, Crew edits them ════════════════════════════════════════════
 *
 * They were a Leaderboard ScriptProperty, which was wrong twice: compensation policy is not the
 * kiosk's, and LEADERBOARD'S OWN DISCOUNT COLORING reads budtender.discountMaxPct to decide what
 * counts as a good discount rate on the board every staff member sees. Two copies of that number
 * means the board grades people against a goal nobody set on it.
 *
 * So they live in GX Core kv (`incentiveThresholds`) — deliberately NOT a `cfg.` key, because that
 * prefix is public on ?action=config and comp policy should not be readable by anyone with the URL.
 * Crew writes; Leaderboard and Crew both read.
 */
/* Structural equality without JSON.stringify, whose key ORDER is significant — Leaderboard's payload
 * and Core's parsed value hold the same numbers in whatever order each JSON happened to serialize,
 * and a false "these disagree" sends somebody hunting a difference that is not there. */
function deepSame_(a, b) {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return Object.is(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  var ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (var i = 0; i < ka.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(b, ka[i]) || !deepSame_(a[ka[i]], b[ka[i]])) return false;
  }
  return true;
}

/* THE SCHEME AN APPROVAL IS COMPUTED AGAINST, and it is GX Core's — never the copy Leaderboard sent.
 *
 * `getIncentive_` has always overridden `live.thresholds` with this; `incentiveApprove_` and the
 * send preview did not, until 2026-08-31. So the screen scored against GX Core and the immutable
 * record scored against whatever Leaderboard happened to hand over. They agree while LB's own read
 * of Core succeeds — but LB falls back to its local ScriptProperty and then to its DEFAULTS when
 * Core is unreachable, which is exactly the moment the two silently diverge. Unlike SPIFF, this
 * moves PAYROLL: a threshold that differs by a tenth of a point flips whole bonuses.
 *
 * NO FALLBACK AND NO OVERRIDE HERE, deliberately. Displaying LB's copy is a reasonable degradation
 * — the board keeps scoring as it did. Freezing payroll against a scheme GX Core cannot confirm is
 * not, and it cannot be edited afterwards. Refusing costs a minute in the settings tray; the other
 * way costs a fortnight of wrong bonuses nobody can tell from right ones. */
function approvalThresholds_(live) {
  var coreRes = incentiveThresholds_();
  if (!coreRes.ok) {
    /* Carries the SPECIFIC reason now — not set, unreadable, malformed, or missing a tier — rather
       than one message for four different problems, each with a different fix. */
    return { ok: false, error: 'GX Core holds no usable incentive thresholds: ' + coreRes.error +
             '. Approving would freeze payroll against a scheme Core cannot confirm. Open the ' +
             'Incentive settings tray, save the thresholds, and approve again.' };
  }
  var core = coreRes.thresholds;

  /* `lb_agrees` IS ALWAYS NULL NOW, and it is kept rather than deleted so nothing reading it
   * breaks. It compared the scheme Leaderboard sent with the live slice against Core's, and nothing
   * sends one any more: GX Core computes no scheme, and Crew no longer asks Leaderboard for
   * performance (2026-09-14). NULL MEANS NOT CHECKED — never read it for truthiness, which turns it
   * into "disagrees" (the 2026-09-03 false alarm this field was once three-state to prevent).
   * Leaderboard's kiosk does still hold its own discount target for coloring the board; that is a
   * display copy, compared nowhere, and not what anybody is paid on. */
  return { ok: true, T: core, source: 'gx_core', lb_agrees: null,
           lb_check: 'not applicable — performance comes from GX Core, which sends no scheme to compare' };
}

/* GX CORE HOLDS THE THRESHOLDS, AND THERE IS NOTHING BEHIND THEM.
 *
 * This returned null on any failure and the caller fell back to "whatever Leaderboard sent" — which
 * worked only while Leaderboard was also sending them. GX Core's engine does not, deliberately:
 * Crew owns compensation and reads the scheme from kv, so a second copy traveling in the payload
 * is exactly the drift the move was meant to end.
 *
 * So the fallback is gone, and the failure is loud. Silently computing a bonus against a MISSING
 * scheme is the worst available outcome: calcBud would read undefined tiers, every bonus would come
 * out zero, and a payroll of zeros looks exactly like a fortnight in which nobody earned anything.
 * The screen showing an error instead is strictly better — it is wrong in a way somebody notices.
 *
 * Returns { ok, thresholds, error } rather than a bare value, so the caller cannot mistake a
 * failure for an empty scheme. */
function incentiveThresholds_() {
  var complete = function (t) { return !!(t && t.budtender && t.manager && t.admin); };
  var raw = null;
  try { raw = GXCore.getKv('incentiveThresholds'); }
  catch (e) {
    return { ok: false, thresholds: null,
             error: 'could not read incentiveThresholds from GX Core: ' + String((e && e.message) || e) };
  }
  if (!raw) return { ok: false, thresholds: null, error: 'GX Core kv incentiveThresholds is not set' };
  var t = null;
  try { t = JSON.parse(raw); }
  catch (e) { return { ok: false, thresholds: null, error: 'incentiveThresholds is not valid JSON' }; }
  if (!complete(t)) {
    return { ok: false, thresholds: null,
             error: 'incentiveThresholds is incomplete — needs budtender, manager and admin; has: '
                  + Object.keys(t || {}).sort().join(', ') };
  }
  return { ok: true, thresholds: t, error: '' };
}

/* ══ Discount rules — GX Core holds the STATE, Leaderboard still supplies the NAMES ═════════════
 *
 * *Updated 2026-09-14:* the NAMES now reach Crew through GX Core too — Leaderboard publishes its
 * registry to kv `discountRegistry` and `discountRegistry_` reads that first. Leaderboard is still
 * the only thing that can BUILD the list; what moved is where Crew reads it. The paragraphs below
 * describe why the list is Leaderboard's, which is still true.
 *
 * Which discretionary discounts count against a budtender is a pay-affecting setting, so it lives
 * in GX Core kv (`discountRules`) beside `incentiveThresholds` — same reason, same shape of
 * ownership: comp policy is not the kiosk's ScriptProperty. Deliberately NOT a `cfg.` key, because
 * that prefix is public on ?action=config.
 *
 *   { "overrides": { "<discount name>": true } }        true = EXCLUDED, i.e. does NOT count
 *
 * Byte-identical to the shape Leaderboard's GC_DISCOUNT_EXCL_JSON has always used, so the value is
 * portable between them and neither side has to translate.
 *
 * THE NAME LIST DID NOT MOVE AND CANNOT. `discretionary` is derived from Leaderboard's discount
 * REGISTRY — a union of Dutchie's /reporting/discounts across every store, classified into
 * automatic / loyalty / discretionary. GX Core has no discount data of any kind and no Dutchie
 * credentials, and the registry is downstream of the transaction ingest that is staying in
 * Leaderboard. So Core knows the three names somebody has an OPINION about; it does not know the
 * forty that exist. Rendering the tray from Core alone would show three unchecked boxes and no way
 * to switch a fourth discount off.
 *
 * Hence the split, and it is the honest description of this route: the WRITE hop to Leaderboard is
 * gone, the READ hop for names is not. What each side is authoritative for:
 *
 *   Leaderboard  →  which discretionary discounts EXIST (name, code, method) + the locked
 *                   loyalty/automatic groups.  Read-only, best effort.
 *   GX Core      →  whether each one counts.  Authoritative. If Leaderboard's payload disagrees
 *                   with Core about `excluded`, Core wins — we never read LB's flags.
 *
 * When Leaderboard is unreachable the tray degrades to the names Core already holds an override
 * for, flagged `partial`, rather than showing nothing. That list is short and incomplete, which is
 * why it says so.
 */
var DISCOUNT_RULES_KV = 'discountRules';

/**
 * The authoritative overrides, from GX Core.
 *
 * The distinction between ABSENT and UNREADABLE is load-bearing, which is why this returns a
 * result rather than a map. Absent legitimately means "nothing is excluded". Unreadable means we
 * do not know — and the save path is a read-merge-write, so merging onto a `{}` that was really a
 * failed read would silently switch three discount rules back on and pay people differently.
 * Unreadable therefore refuses rather than defaults.
 */
function discountRules_() {
  var raw;
  try { raw = GXCore.getKv(DISCOUNT_RULES_KV); }
  catch (e) {
    return { ok: false, error: 'could not read discountRules from GX Core: ' + String((e && e.message) || e) };
  }
  var s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: true, overrides: {}, present: false };
  var d;
  try { d = JSON.parse(s); }
  catch (e) { return { ok: false, error: 'discountRules in GX Core kv is not valid JSON' }; }
  if (!d || typeof d !== 'object' || Array.isArray(d) ||
      (d.overrides != null && (typeof d.overrides !== 'object' || Array.isArray(d.overrides)))) {
    return { ok: false, error: 'discountRules in GX Core kv is not { overrides: { name: bool } }' };
  }
  return { ok: true, overrides: d.overrides || {}, present: true };
}

/* ── The NAMES, from GX Core first (2026-09-14) ──────────────────────────────────────────────────
 *
 * Leaderboard now publishes its registry to GX Core kv `discountRegistry` on every rebuild (LB
 * v1.810, roughly twice a day). So the order is: Core's published copy → Leaderboard's /exec →
 * the names Core holds an override for. The direct Leaderboard call survives only as the second
 * rung, and only until Leaderboard is deleted outright. (`incentive_compare` went first, with
 * Leaderboard's incentive engine, on 2026-09-14; the `discountrules` route is staying until then.)
 *
 * `excluded` is not in the published shape at all; it lives only in `discountRules`. The mapping
 * below drops it anyway, so a future publisher that adds one still cannot become a second source
 * for a pay-affecting decision.
 *
 * STALE IS STILL USED, AND SAID. Past DISCOUNT_REGISTRY_STALE_DAYS the list is served with a
 * warning rather than thrown away: a discount Dutchie added last week is missing from it, but every
 * name on it is still real, and the tray is useless empty. Stale here means Leaderboard's publish
 * has been failing for two weeks, which is somebody's problem to go and look at, not a reason to
 * quietly fall back to the very call this replaced.
 */
var DISCOUNT_REGISTRY_KV = 'discountRegistry';
var DISCOUNT_REGISTRY_STALE_DAYS = 14;

/** The published `{discretionary, autoExcluded, counts, builtAt}`, normalized. Pure but for the read. */
function discountRegistryFromCore_() {
  var raw;
  try { raw = GXCore.getKv(DISCOUNT_REGISTRY_KV); }
  catch (e) { return { ok: false, error: 'could not read discountRegistry from GX Core: ' + String((e && e.message) || e) }; }
  var s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: false, error: 'GX Core has no discountRegistry yet' };
  var d;
  try { d = JSON.parse(s); } catch (e) { return { ok: false, error: 'discountRegistry in GX Core kv is not valid JSON' }; }
  if (!d || typeof d !== 'object' || !Array.isArray(d.discretionary)) {
    return { ok: false, error: 'discountRegistry in GX Core kv has no discretionary list' };
  }
  var names = d.discretionary.map(function (x) {
    return { name: String((x && x.name) || ''), code: (x && x.code) || '', method: (x && x.method) || '' };
  }).filter(function (x) { return !!x.name; });
  /* An empty list is not a registry — Dutchie always has discretionary discounts, and rendering
     none would read as "nothing to set" rather than "the publish went wrong". */
  if (!names.length) return { ok: false, error: 'discountRegistry in GX Core kv lists no discretionary discounts' };
  var auto = d.autoExcluded || {};
  var builtAt = d.builtAt || null;
  var ageMs = builtAt ? (new Date().getTime() - new Date(builtAt).getTime()) : NaN;
  return {
    ok: true,
    from: 'gx-core',
    names: names,
    autoExcluded: {
      automatic: Array.isArray(auto.automatic) ? auto.automatic : [],
      loyalty: Array.isArray(auto.loyalty) ? auto.loyalty : []
    },
    counts: d.counts || { automatic: 0, loyalty: 0, discretionary: names.length },
    builtAt: builtAt,
    /* No builtAt, or one that does not parse, is treated as stale: an age nobody can state is not
       a fresh one. */
    stale: !(ageMs >= 0) || ageMs > DISCOUNT_REGISTRY_STALE_DAYS * 86400000
  };
}

/** Core's published copy, else Leaderboard's live one. Says which, and why it had to fall back. */
function discountRegistry_() {
  var core = discountRegistryFromCore_();
  if (core.ok) return core;
  var lb = discountRegistryFromLeaderboard_();
  if (lb.ok) {
    lb.from = 'leaderboard';
    lb.core_error = core.error;
    Logger.log('incentive_discounts: fell back to Leaderboard for discount names — ' + core.error);
    return lb;
  }
  return { ok: false, error: core.error + '; and Leaderboard: ' + lb.error };
}

/**
 * The discount NAMES, from Leaderboard's registry — the FALLBACK now. Read-only, and its `excluded`
 * flags are deliberately DISCARDED — that is Core's answer, and reading LB's copy is how the two
 * would drift back apart without anybody noticing. Delete with Leaderboard.
 */
function discountRegistryFromLeaderboard_() {
  var base = '';
  try { base = String(GXCore.getKv('lbGoals') || ''); } catch (e) {}
  if (!base) return { ok: false, error: 'no Leaderboard engine URL in GX Core kv (key lbGoals)' };
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script' };
  var url = base + '?action=discountrules&secret=' + encodeURIComponent(secret);
  try {
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    if (res.getResponseCode() !== 200) {
      return { ok: false, error: 'Leaderboard returned HTTP ' + res.getResponseCode() };
    }
    var d = JSON.parse(res.getContentText());
    if (!d || d.ok === false) return { ok: false, error: (d && d.error) || 'Leaderboard refused' };
    return {
      ok: true,
      names: (d.discretionary || []).map(function (x) {
        return { name: String(x.name || ''), code: x.code || '', method: x.method || '' };
      }).filter(function (x) { return !!x.name; }),
      autoExcluded: d.autoExcluded || { automatic: [], loyalty: [] },
      counts: d.counts || { automatic: 0, loyalty: 0, discretionary: 0 },
      builtAt: d.builtAt || null
    };
  } catch (e) {
    return { ok: false, error: 'could not reach Leaderboard: ' + String((e && e.message) || e) };
  }
}

/**
 * ?action=incentive_discounts                    read
 * ?action=incentive_discounts&count=…&off=…      write (approver only)
 *
 * `count` and `off` are NEWLINE-separated name lists — newline because the names themselves
 * contain commas ("5 for $20 Gummies, same strain only"). They carry only what CHANGED, and they
 * are stated in the browser's own vocabulary: `count` means these now count, `off` means these
 * now do not. The inversion to the stored `excluded` boolean happens here and only here — a UI
 * that posted "excluded" while its checkboxes read "counted" is one flipped boolean away from
 * grading every budtender against the opposite rule, and nothing about the result would look wrong.
 *
 * Changed-only, rather than the old "send every name": the write is a read-merge-write over Core's
 * current map, so an unsent name keeps its value — which is exactly what the screen was showing,
 * because the screen was rendered from that same map. It also means a rule somebody else changed
 * while this tray sat open survives instead of being silently reverted, and it keeps the URL short
 * enough that a forty-name registry cannot overflow a JSONP GET.
 */
function incentiveDiscountsRoute_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };

  /* The old wire format was `save=<every counted name>`, with absence meaning excluded. Under the
     new merge that would set the checked ones and never set anything back to excluded — unticking
     a box would appear to work and change nothing. So a stale page is refused, loudly, instead of
     being half-honored. */
  if (p.save != null) {
    return { ok: false, error: 'this page is out of date — hard-reload GX Crew and set the discount rules again' };
  }

  var writing = (p.count != null || p.off != null);
  if (!writing) return incentiveDiscountsPayload_(auth);

  /* Editing the scheme is the approver's call, not any editor's. Mike prepares a period; he does
     not move the bar people are measured against. */
  if (!canApprove_(auth)) return { ok: false, error: 'only the approver can change the discount rules' };

  /* Splits on a real newline OR the two-character sequence \n. The second alternative is not
     tidiness: the browser sent `join('\\n')` for its entire life, so nothing ever split, the whole
     list arrived as one string, and the old inversion wrote EXCLUDED for every discretionary
     discount — which pays the discount bonus to everybody. The client is fixed; this makes the
     same typo inert rather than pay-affecting if it is ever reintroduced. */
  var lines = function (v) {
    return String(v == null ? '' : v).split(/\r?\n|\\n/)
      .map(function (x) { return x.trim(); })
      .filter(function (x) { return !!x; });
  };
  var count = lines(p.count), off = lines(p.off);
  if (!count.length && !off.length) {
    return { ok: false, error: 'nothing to save — no discount names were sent' };
  }
  var clash = count.filter(function (n) { return off.indexOf(n) >= 0; });
  if (clash.length) {
    return { ok: false, error: 'the same discount was sent as both counted and not counted: ' + clash.join(', ') };
  }

  var cur = discountRules_();
  if (!cur.ok) return cur;                       // never merge onto a state we could not read

  var before = {}, overrides = {};
  Object.keys(cur.overrides).forEach(function (k) {
    before[k] = !!cur.overrides[k]; overrides[k] = !!cur.overrides[k];
  });
  count.forEach(function (n) { overrides[n] = false; });   // counts against the budtender
  off.forEach(function (n) { overrides[n] = true; });      // excluded from the basis

  var changed = [];
  Object.keys(overrides).forEach(function (k) {
    if (!!before[k] !== !!overrides[k]) {
      changed.push(k + ': ' + (before[k] ? 'not counted' : 'counted') +
                   ' → ' + (overrides[k] ? 'not counted' : 'counted'));
    }
  });

  var w = gxSetKvViaWeb_(DISCOUNT_RULES_KV, JSON.stringify({ overrides: overrides }),
    'Incentive: discretionary discounts that do NOT count against a budtender (true = excluded). Written by GX Crew.');
  if (w && w.ok === false) return w;

  /* Same audit line the thresholds get, for the same reason: this decides what everybody earns and
     the kv tab keeps no history. Non-fatal — the money number is already stored by this point and a
     failed note must not block a legitimate comp change — but never DISCARDED. The thresholds' note
     called a function name no library version has ever had and wrote nothing for its entire life,
     and what hid that was the silence, not the typo. So the reason is logged and echoed back. */
  var auditErr = '';
  try {
    var note = GXCore.gxAddNote('crew', 'core-admin',
      'Incentive discount rules changed by ' + (auth.user || '?'),
      (changed.length ? changed.join('\n') : '(no effective change)') +
      '\n\nfull map after: ' + JSON.stringify(overrides), '', 'fyi');
    if (note && note.ok === false) auditErr = String(note.error || 'GX Core refused the note');
  } catch (e) {
    auditErr = String((e && e.message) || e);
  }
  if (auditErr) {
    Logger.log('incentive_discounts: the audit note FAILED and the rules were saved anyway — ' + auditErr);
  }

  var out = incentiveDiscountsPayload_(auth);
  out.saved_by = auth.user || '';
  out.changed = changed;
  if (auditErr) out.audit_error = auditErr;
  return out;
}

/** State from GX Core, names from GX Core (else Leaderboard), and it says which parts it actually got. */
function incentiveDiscountsPayload_(auth) {
  var rules = discountRules_();
  if (!rules.ok) return rules;
  var reg = discountRegistry_();

  var discretionary, partial = false, warning = '';
  if (reg.ok) {
    discretionary = reg.names.map(function (x) {
      return { name: x.name, code: x.code, method: x.method, excluded: !!rules.overrides[x.name] };
    });
    if (reg.stale) {
      warning = 'The discount list was last refreshed ' + (reg.builtAt ? String(reg.builtAt).slice(0, 10) : 'at an unknown date') +
                ', so a discount added since then is missing. Leaderboard is supposed to refresh it twice a day.';
    }
  } else {
    /* No registry: show what Core knows an opinion about rather than nothing. Short and incomplete
       — a discount nobody has ever toggled is missing entirely — so the tray says so. Saving still
       works and is still safe, because the merge only touches the names that were on screen. */
    partial = true;
    warning = 'The full discount list could not be read, so this is only the discounts a rule has ' +
              'already been set for — not the full list. ' + reg.error;
    discretionary = Object.keys(rules.overrides).sort().map(function (n) {
      return { name: n, code: '', method: '', excluded: !!rules.overrides[n] };
    });
  }

  if (!rules.present && !warning) {
    warning = 'GX Core has no discountRules key yet, so every discretionary discount is shown as ' +
              'counted. Save once to write the rules.';
  }

  return {
    ok: true,
    source: 'gx-core',
    discretionary: discretionary,
    autoExcluded: reg.ok ? reg.autoExcluded : { automatic: [], loyalty: [] },
    counts: reg.ok ? reg.counts : { automatic: 0, loyalty: 0, discretionary: discretionary.length },
    builtAt: reg.ok ? reg.builtAt : null,
    /* Where the NAMES came from: 'gx-core' | 'leaderboard' | 'overrides-only'. `source` above is
       where the RULES came from, which is always Core. */
    names_from: reg.ok ? reg.from : 'overrides-only',
    stale: !!(reg.ok && reg.stale),
    partial: partial,
    warning: warning,
    can_edit: canApprove_(auth)
  };
}

/**
 * ?action=incentive_thresholds            read
 * ?action=incentive_thresholds&save=…     write (approver only)
 *
 * WRITES THE WHOLE OBJECT, and validates it first. A partial write here is not a blanked column,
 * it is a bonus scheme with a missing tier — and the failure would land on the next payroll rather
 * than on the person who typed it.
 */
function incentiveThresholdsRoute_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };

  var raw = p.save == null ? '' : String(p.save);
  if (!raw) {
    var cur = incentiveThresholds_();
    return { ok: cur.ok, thresholds: cur.thresholds, error: cur.error,
             can_edit: canApprove_(auth), source: 'gx-core' };
  }
  /* Editing the scheme is the approver's call, not any editor's. Mike prepares a period; he does
     not move the bar people are measured against. */
  if (!canApprove_(auth)) return { ok: false, error: 'only the approver can change the thresholds' };

  var t;
  try { t = JSON.parse(raw); } catch (e) { return { ok: false, error: 'thresholds are not valid JSON' }; }
  var bad = thresholdProblems_(t);
  if (bad.length) return { ok: false, error: 'rejected: ' + bad.join('; ') };

  var beforeRes = incentiveThresholds_();
  var before = beforeRes.ok ? beforeRes.thresholds : null;   // unreadable != empty; the audit says which
  /* THE `GXCore.setKv` BRANCH HAS NEVER RUN. The library exposes `getKv` but no kv WRITER to bound
     callers — not at the v225 pin, not at HEAD — so the guard is always false and the secret-gated
     web route below is the only path this write has ever taken. The guard is correct and stays:
     it is the right shape for the day Core does expose one. It is noted because a reader otherwise
     assumes the two branches share the traffic, and debugs the one that does nothing. */
  var r = GXCore.setKv ? GXCore.setKv('incentiveThresholds', JSON.stringify(t))
                       : gxSetThresholdsViaWeb_(JSON.stringify(t));
  if (r && r.ok === false) return r;

  /* An audit line, because this changes what everybody earns and the kv tab keeps no history.
   *
   * THE FUNCTION IS `gxAddNote`. This said `GXCore.addNote` from the day it was written, and no
   * library version has ever had that name — so every save threw a TypeError straight into the
   * bare `catch (e) {}` below, the threshold write itself succeeded through the web route, the
   * screen reported saved, and the audit line this comment promises was never once written. For
   * the setting that decides what every employee earns.
   *
   * The catch stays NON-FATAL — a failed note must not block a legitimate comp change, the money
   * number is already stored by this point — but it no longer DISCARDS. What hid this for its
   * entire life was the silence, not the typo, and the next failure here would hide identically.
   * So the reason is logged and echoed back as `audit_error`; a refusal (gxAddNote answers
   * `{ok:false}` for an address nobody reads) counts as a failure too, since it writes no note
   * and throws nothing. */
  var auditErr = '';
  try {
    var note = GXCore.gxAddNote('crew', 'core-admin',
      'Incentive thresholds changed by ' + (auth.user || '?'),
      'before: ' + JSON.stringify(before) + '\nafter: ' + JSON.stringify(t), '', 'fyi');
    if (note && note.ok === false) auditErr = String(note.error || 'GX Core refused the note');
  } catch (e) {
    auditErr = String((e && e.message) || e);
  }
  if (auditErr) {
    Logger.log('incentive_thresholds: the audit note FAILED and the thresholds were saved anyway — ' +
               auditErr);
  }
  return { ok: true, thresholds: t, saved_by: auth.user || '', audit_error: auditErr };
}

/* GXCore exposes no kv WRITER to bound libraries; the secret-gated web route is the only path.
 *
 * ONE writer for both comp settings. `set_config` replaces the whole kv row, `notes` included, so
 * an omitted note blanks the cell — pass a describing one rather than nothing. */
function gxSetKvViaWeb_(key, json, notes) {
  var secret = PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET');
  if (!secret) return { ok: false, error: 'GX_DEPLOY_SECRET is not set on the Crew script' };
  var url = GXCORE_URL + '?action=set_config&key=' + encodeURIComponent(key) +
            '&secret=' + encodeURIComponent(secret) + '&value=' + encodeURIComponent(json) +
            (notes ? '&notes=' + encodeURIComponent(notes) : '');
  try {
    var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
    var d = JSON.parse(res.getContentText());
    if (!d || d.ok === false) return { ok: false, error: (d && d.error) || 'GX Core refused the write' };
    /* A comp setting just changed in GX Core. The incentive screen must not go on answering from a
       copy of the performance figures it took before that. */
    bustPerfScreenCache_();
    return { ok: true };
  } catch (e) {
    return { ok: false, error: 'could not write to GX Core: ' + String((e && e.message) || e) };
  }
}
function gxSetThresholdsViaWeb_(json) { return gxSetKvViaWeb_('incentiveThresholds', json, ''); }

/* Every rule here is one whose absence pays somebody the wrong amount rather than erroring. */
function thresholdProblems_(t) {
  var bad = [];
  function num(v) { return typeof v === 'number' && isFinite(v); }
  if (!t || typeof t !== 'object') return ['not an object'];
  if (!num(t.hoursPerPeriod) || t.hoursPerPeriod <= 0) bad.push('hoursPerPeriod must be a positive number');
  var b = t.budtender || {}, m = t.manager || {}, a = t.admin || {};
  ['txnQualify', 'txnQualifyLowVol', 'aovTarget', 'aovBonus', 'discountMaxPct', 'discountBonus',
   'attendanceBonus'].forEach(function (k) { if (!num(b[k])) bad.push('budtender.' + k + ' must be a number'); });
  if (!Array.isArray(b.lowVolStores)) bad.push('budtender.lowVolStores must be a list');
  ['aovTarget', 'aovBonus', 'teamAttendancePerHead'].forEach(function (k) {
    if (!num(m[k])) bad.push('manager.' + k + ' must be a number');
  });
  if (!num(a.maxPerStore)) bad.push('admin.maxPerStore must be a number');
  /* Tiers are matched HIGH TO LOW with a break on the first hit, so an ascending list silently pays
     everyone the lowest tier they clear instead of the highest. Nothing else would catch it. */
  function tiers(list, label, key) {
    if (!Array.isArray(list) || !list.length) { bad.push(label + ' must be a non-empty list'); return; }
    for (var i = 0; i < list.length; i++) {
      if (!num(list[i][key]) || !num(list[i].bonus)) { bad.push(label + '[' + i + '] needs ' + key + ' and bonus'); return; }
      if (i && list[i][key] > list[i - 1][key]) bad.push(label + ' must run highest-first — ' +
        list[i][key] + ' comes after ' + list[i - 1][key] + ', so everyone would be paid the lowest tier they clear');
    }
  }
  tiers(m.salesTiers, 'manager.salesTiers', 'pct');
  tiers(a.tiers, 'admin.tiers', 'pct');
  if (!Array.isArray(m.discountTiers) || m.discountTiers.length < 2) {
    bad.push('manager.discountTiers needs two entries (only their bonus amounts are used)');
  }
  return bad;
}

/* ══ The scheme a period was scored under ════════════════════════════════════════════════════════
 *
 * Performance froze, the goal froze, the inputs were per-period — and the THRESHOLDS floated. So
 * editing the discount goal re-scored every period that had not yet been written to history, and
 * every imported period was being marked against today's bar rather than the one that applied.
 *
 * Approval now records the scheme alongside the figures. Its own tab rather than a column on every
 * row: it is one object per period, and repeating 600 bytes across 40 rows to say the same thing
 * once is how a sheet becomes unreadable.
 *
 * The 27 IMPORTED periods have no scheme and never will — nobody recorded what the thresholds were
 * in 2025, and the reports measured gross discount against a bar that no longer exists. That is
 * left NULL rather than back-filled with today's numbers, which would be a fabrication dressed as
 * history. The screen shows their figures and simply does not mark targets on them.
 */
var SCHEME_TAB = 'crew_incentive_schemes';
var SCHEME_HEADERS = ['pp_start', 'thresholds_json', 'frozen_at', 'frozen_by'];

function schemeFor_(pp) {
  var rows = readTab_(incTab_(SCHEME_TAB, pp), SCHEME_HEADERS);
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].pp_start !== pp) continue;
    try { return JSON.parse(rows[i].thresholds_json || 'null'); } catch (e) { return null; }
  }
  return null;
}

function freezeScheme_(pp, thresholds, by) {
  if (!thresholds) return;
  if (schemeFor_(pp)) return;            // written once, like everything else about a closed period
  var sh = sheetOf_(incTab_(SCHEME_TAB, pp), SCHEME_HEADERS);
  sh.getRange(sh.getLastRow() + 1, 1, 1, SCHEME_HEADERS.length).setValues([[
    pp, JSON.stringify(thresholds), new Date().toISOString(), String(by || '')
  ]]);
  sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 1).setNumberFormat('@');
}

/* ══ The store goals a period was scored against ═════════════════════════════════════════════════
 *
 * A manager's sales bonus is tiered on sales / target, and the admin's on the company total against
 * the company target — and approval froze the sales and the bonus but NOT the target. So every
 * closed period printed a dash under Target and % Goal for all six managers and the admin, on the
 * screen and on the printout (Mike, 2026-10-12, asking for a per-store report with exactly those
 * two columns).
 *
 * ITS OWN TAB, NOT A COLUMN ON crew_incentive_history, and that is the safety property rather than
 * a preference. History rows are read BY POSITION by the approval email, the payout PDF, the void
 * log (VOID_HEADERS is HISTORY_HEADERS + two) and incentiveUnapprove_; widening them to carry a
 * display figure would put every one of those a column away from a pay figure. Nothing here reads
 * or writes that tab, so nothing here can move a dollar. Same shape as the frozen scheme above:
 * one object per period.
 *
 *   goals_json   { admin: <number|null>, stores: { <store_id>: <number> } }
 *   source       'approval'  frozen by the approval itself, from the rows it scored
 *                'backfill'  read from GX Core AFTER the period closed (incentive_goals_backfill),
 *                            for the periods approved before this existed. The screen says so.
 *
 * Keyed on store_id — the same slug approval writes into the history row's store_id column — so
 * the join needs no name matching and two managers at one store both show the store's goal.
 *
 *                'printed_report'  the Target PRINTED on a payout PDF, for the 27 imported periods
 *                            (incentive_goals_printed). A different basis from today's goals.
 *
 * The 27 imported periods are NEVER backfilled from GX Core (its answer for 2025 has not been checked
 * against a single paid figure) — incentive_goals_backfill still refuses them. Their targets come
 * only from the printed reports, below; a row the report did not print keeps its dash.
 */
var GOALS_TAB = 'crew_incentive_goals';
var GOALS_HEADERS = ['pp_start', 'goals_json', 'frozen_at', 'frozen_by', 'source'];

/* The goals carried by a performance payload, in the stored shape. A target that is missing, zero
   or not a number is LEFT OUT rather than stored as 0 — the screen reads an absent goal as "not
   recorded" and a 0 as a goal of nothing, and only the first is true. */
function goalsOfPerf_(live) {
  var out = { admin: null, stores: {} };
  ((live && live.managers) || []).forEach(function (m) {
    var slug = String((m && m.storeSlug) || ''), t = Number(m && m.target);
    if (slug && isFinite(t) && t > 0) out.stores[slug] = t;
  });
  var a = Number(live && live.admin && live.admin.target);
  if (isFinite(a) && a > 0) out.admin = a;
  return out;
}

/* null when nothing is on file for the period — the caller must tell that apart from an empty set. */
function goalsFor_(pp) {
  var rows = readTab_(incTab_(GOALS_TAB, pp), GOALS_HEADERS), hit = null;
  /* The LAST row for the period wins: a re-approval after a reopen appends, it does not edit. */
  for (var i = 0; i < rows.length; i++) if (rows[i].pp_start === pp) hit = rows[i];
  if (!hit) return null;
  var g = null;
  try { g = JSON.parse(hit.goals_json || 'null'); } catch (e) { g = null; }
  if (!g || typeof g !== 'object') return null;
  return { admin: (g.admin == null ? null : Number(g.admin)), stores: g.stores || {},
           source: String(hit.source || ''), frozen_at: String(hit.frozen_at || '') };
}

function freezeGoals_(pp, goals, by, source) {
  if (!pp || !goals) return false;
  if (goals.admin == null && !Object.keys(goals.stores || {}).length) return false;   // nothing to keep
  var sh = sheetOf_(incTab_(GOALS_TAB, pp), GOALS_HEADERS);
  sh.getRange(sh.getLastRow() + 1, 1, 1, GOALS_HEADERS.length).setValues([[
    pp, JSON.stringify({ admin: goals.admin == null ? null : goals.admin, stores: goals.stores || {} }),
    new Date().toISOString(), String(by || ''), String(source || '')
  ]]);
  sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 1).setNumberFormat('@');   // dates stay TEXT
  return true;
}

/* Attach the goals to a closed-period payload. ADDS `target` to the manager and admin rows and
   NOTHING ELSE — no figure the record holds is read, rounded or replaced here, and the percent is
   left to the screen to divide. A row whose store has no goal on file keeps no `target` at all. */
function attachGoals_(payload, goals) {
  if (!payload || !goals) return payload;
  (payload.managers || []).forEach(function (m) {
    var t = Number((goals.stores || {})[String(m.store_id || '')]);
    if (isFinite(t) && t > 0) m.target = t;
  });
  if (payload.admin && goals.admin != null && isFinite(goals.admin) && goals.admin > 0) {
    payload.admin.target = goals.admin;
  }
  payload.goals_source = goals.source || '';
  payload.goals_frozen_at = goals.frozen_at || '';
  return payload;
}

/**
 * ?action=incentive_goals_backfill&pp_start=YYYY-MM-DD[&confirm=yes]   (deploy-secret)
 *
 * For a period Crew approved BEFORE approval started keeping the goals: read them from GX Core's
 * incentive_perf for that fortnight and store them, marked `backfill`. Dry run unless confirm=yes.
 *
 * WRITES ONE ROW TO crew_incentive_goals AND TOUCHES NOTHING ELSE — not history, not inputs, not
 * the workflow. It refuses a period that is not a frozen record, one that came from a payout PDF,
 * and one that already has goals on file.
 *
 * The dry run prints each store's goal beside the FROZEN sales so the percentages can be read
 * before anything is kept. GX Core's goals are today's reading of that fortnight, which is why the
 * row says `backfill` and the screen says so on hover.
 */
function incentiveGoalsBackfill_(p) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var pp = String(p.pp_start || '').trim();
  if (!pp) return { ok: false, error: 'pp_start required' };
  var rows = readTab_(incTab_(HISTORY_TAB, pp), HISTORY_HEADERS).filter(function (r) { return r.pp_start === pp; });
  if (!rows.length) return { ok: false, error: pp + ' is not a closed period — there is no frozen record to attach goals to.' };
  if (String(rows[0].format || '') !== 'approved') {
    return { ok: false, error: pp + ' was imported from a payout PDF, not approved in Crew. This route reads '
           + 'today\'s goals from GX Core and does not write them onto a report period — use '
           + 'incentive_goals_printed for the targets the report itself printed.' };
  }
  var have = goalsFor_(pp);
  if (have) return { ok: false, error: pp + ' already has goals on file (' + (have.source || 'unknown source') + ', '
                   + have.frozen_at + ') — nothing written.', goals: have };

  var live = fetchLivePerfFromCore_(isPracticePeriod_(pp) ? practiceSource_(pp) : pp);
  if (!live || live.ok === false) return { ok: false, error: (live && live.error) || 'GX Core did not answer' };
  var goals = goalsOfPerf_(live);
  var preview = rows.filter(function (r) { return r.section === 'manager' || r.section === 'admin'; })
    .map(function (r) {
      var t = r.section === 'admin' ? goals.admin : goals.stores[String(r.store_id || '')];
      var s = r.sales === '' ? null : Number(r.sales);
      return { section: r.section, store_id: r.store_id || '', frozen_sales: s,
               target: t == null ? null : t,
               pct_of_goal: (t > 0 && s != null) ? Math.round(s / t * 1000) / 10 : null };
    });
  var missing = preview.filter(function (x) { return x.target == null; });
  if (String(p.confirm || '') !== 'yes') {
    return { ok: true, dry_run: true, pp_start: pp, goals: goals, rows: preview, missing: missing.length,
             note: 'nothing written — re-send with confirm=yes' };
  }
  if (missing.length) {
    return { ok: false, error: 'GX Core has no goal for ' + missing.length + ' of the ' + preview.length
           + ' rows in ' + pp + ' — nothing written. A partly filled period reads as complete.', rows: preview };
  }
  var wrote = withPayLock_(function () {
    if (goalsFor_(pp)) return false;                 // a retried copy of this same request
    return freezeGoals_(pp, goals, 'tooling', 'backfill');
  });
  return { ok: true, pp_start: pp, written: wrote ? 1 : 0, goals: goals, rows: preview };
}

/* ══ Targets PRINTED on the payout reports ═══════════════════════════════════════════════════════
 *
 * The 27 periods imported from the payout PDFs printed a Target for every manager and, from
 * 2025-10-13, for the admin row. The import never kept it (HISTORY_HEADERS has no target column and
 * must not get one), and an earlier note here claimed nobody had recorded them — wrong about the
 * source: the reports themselves carry them, and tools/parse_incentive_pdfs.py already reads them.
 *
 * This keeps them in the same goals tab as everything else, marked `printed_report` so the screen and
 * the email can say what they are. THAT BASIS IS NOT TODAY'S: the printed targets were a six-month
 * sales average, replaced by the August 2026 goals, so a percent of goal before and after the
 * changeover is not comparable. Said on screen and in the email.
 *
 * WHAT MAKES A PRINTED TARGET TRUSTWORTHY ENOUGH TO KEEP — two checks, both against figures already on
 * file, and a row that fails either is NOT written and is listed with the reason:
 *   1. the sales the report printed beside the target must equal the sales stored for that person's
 *      imported row (so the target was read from the row it belongs to, not one over);
 *   2. where the report prints its own percent to goal (the admin row), dividing the stored sales by
 *      the target must give that percent.
 * The store comes from the STORED row's store_id — the import's own label mapping, already applied —
 * so there is no store table here.
 *
 * Writes the goals tab only. Not history, not inputs, not the workflow, not the scheme. A period that
 * already has goals on file is skipped, so a re-run is a no-op (and cannot overwrite an approval's or
 * a backfill's goals with these).
 */
var GOALS_SOURCE_PRINTED = 'printed_report';

function printedGoalsPlan_(per, histRows) {
  var rows = [], goals = { admin: null, stores: {} }, kept = {};
  function num(x) { var n = Number(x); return (x === '' || x == null || !isFinite(n)) ? null : n; }
  function r2(x) { return Math.round(x * 100) / 100; }
  function find(section, name, label) {
    var hits = (histRows || []).filter(function (h) {
      return String(h.section) === section && String(h.pdf_name || '').trim() === String(name || '').trim() &&
             (section === 'admin' || String(h.store_label || '').trim() === String(label || '').trim());
    });
    return hits.length === 1 ? hits[0] : null;
  }
  ((per && per.managers) || []).forEach(function (m) {
    var t = num(m && m.target), line = { section: 'manager', name: String(m && m.name || ''),
      store_label: String(m && m.store_label || ''), store_id: '', printed_target: t,
      printed_sales: num(m && m.sales), stored_sales: null, pct: null, status: 'ok', reason: '' };
    rows.push(line);
    if (!(t > 0)) { line.status = 'none'; line.reason = 'no target printed'; return; }
    var h = find('manager', m.name, m.store_label);
    if (!h) { line.status = 'refused'; line.reason = 'no single stored row for this name and store'; return; }
    line.store_id = String(h.store_id || '').trim();
    line.stored_sales = num(h.sales);
    if (!line.store_id) { line.status = 'refused'; line.reason = 'the stored row has no store_id'; return; }
    if (line.stored_sales == null) { line.status = 'refused'; line.reason = 'no sales stored for this row'; return; }
    if (line.printed_sales == null || Math.abs(line.printed_sales - line.stored_sales) > 0.005) {
      line.status = 'refused'; line.reason = 'printed sales ' + line.printed_sales + ' do not equal stored sales ' + line.stored_sales;
      return;
    }
    line.pct = Math.round(line.stored_sales / t * 1000) / 10;
  });
  /* One goal per store: two managers printing different targets for one store cannot both be the
     store's goal, so neither is kept. The same target twice is one goal. */
  var byStore = {};
  rows.forEach(function (l) {
    if (l.section !== 'manager' || l.status !== 'ok') return;
    (byStore[l.store_id] = byStore[l.store_id] || []).push(l);
  });
  Object.keys(byStore).forEach(function (id) {
    var ts = {}; byStore[id].forEach(function (l) { ts[l.printed_target] = true; });
    if (Object.keys(ts).length > 1) {
      byStore[id].forEach(function (l) { l.status = 'refused'; l.reason = 'two different printed targets for ' + id; });
    } else { goals.stores[id] = byStore[id][0].printed_target; }
  });
  var a = per && per.admin;
  if (a) {
    var at = num(a.target), al = { section: 'admin', name: String(a.name || ''), store_label: '', store_id: '',
      printed_target: at, printed_sales: num(a.sales), stored_sales: null, pct: null,
      printed_pct: num(a.pct_to_goal), status: 'ok', reason: '' };
    rows.push(al);
    if (!(at > 0)) { al.status = 'none'; al.reason = 'no target printed'; }
    else {
      var ah = find('admin', a.name, '');
      if (!ah) { al.status = 'refused'; al.reason = 'no single stored admin row for this name'; }
      else {
        al.stored_sales = num(ah.sales);
        if (al.stored_sales == null) { al.status = 'refused'; al.reason = 'no sales stored for this row'; }
        else if (al.printed_sales == null || Math.abs(al.printed_sales - al.stored_sales) > 0.005) {
          al.status = 'refused'; al.reason = 'printed sales ' + al.printed_sales + ' do not equal stored sales ' + al.stored_sales;
        } else {
          al.pct = Math.round(al.stored_sales / at * 1000) / 10;
          if (al.printed_pct == null) { al.status = 'refused'; al.reason = 'the report prints no percent to check against'; }
          else if (Math.abs(r2(al.stored_sales / at * 100) - al.printed_pct) > 0.02) {
            al.status = 'refused'; al.reason = 'computed ' + r2(al.stored_sales / at * 100) + '% but the report prints ' + al.printed_pct + '%';
          } else { goals.admin = at; }
        }
      }
    }
  }
  return { pp_start: String(per && per.pp_start || ''), rows: rows, goals: goals,
           keep: Object.keys(goals.stores).length + (goals.admin == null ? 0 : 1) };
}

/**
 * ?action=incentive_goals_printed[&confirm=yes]   (deploy-secret, POST body { periods: [...] })
 *
 * `periods` is the parser's JSON (tools/parse_incentive_pdfs.py --out), whose managers and admin carry
 * the printed target and sales. Dry run unless confirm=yes. Refuses a period that is not an imported
 * PDF period, and skips one that already has goals on file.
 */
function incentiveGoalsPrinted_(p, body) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var periods = (body && body.periods) || [];
  if (!periods.length) return { ok: false, error: 'no periods in payload' };
  var confirm = String(p.confirm || '') === 'yes';
  var out = [], wrote = 0;
  periods.forEach(function (per) {
    var pp = String(per.pp_start || '').trim();
    var res = { pp_start: pp, status: '', rows: [], keep: 0 };
    out.push(res);
    var hist = pp ? readTab_(incTab_(HISTORY_TAB, pp), HISTORY_HEADERS).filter(function (r) { return r.pp_start === pp; }) : [];
    if (!hist.length) { res.status = 'refused: not a closed period'; return; }
    if (String(hist[0].format || '') === 'approved') { res.status = 'refused: approved in Crew, not imported from a report'; return; }
    if (goalsFor_(pp)) { res.status = 'skipped: goals already on file'; return; }
    var plan = printedGoalsPlan_(per, hist);
    res.rows = plan.rows; res.keep = plan.keep; res.goals = plan.goals;
    if (!plan.keep) { res.status = 'nothing to keep'; return; }
    if (!confirm) { res.status = 'would write'; return; }
    var did = withPayLock_(function () {
      if (goalsFor_(pp)) return false;                   // a retried copy of this same request
      return freezeGoals_(pp, plan.goals, 'tooling', GOALS_SOURCE_PRINTED);
    });
    res.status = did ? 'written' : 'skipped: goals already on file';
    if (did) wrote++;
  });
  var s = { ok: true, dry_run: !confirm, periods: out, written: wrote };
  if (!confirm) s.note = 'nothing written — re-send with confirm=yes';
  return s;
}

// ─── Identity seeding (Crew → GX Core) ──────────────────────────────────────────
/*
 * Per CLAUDE.md, Crew writes the shared identity slice UP to GX Core. Dutchie is the real
 * source of truth for who works here, so we seed from it: getStores() → dutchieEmployees(store)
 * → gxUpsertEmployees(rows).
 *
 * These are EDITOR-RUN, deliberately not routed through doGet. Seeding writes to the canonical
 * registry every other app reads; that is not something the open internet should be able to poke,
 * even behind a secret.
 *
 *   Run `seedIdentityPreview()` first  — reads Dutchie, writes NOTHING, returns what it would do
 *                                        plus a raw sample record so the field mapping can be checked.
 *   Then `seedIdentityCommit()`        — same thing, but actually upserts.
 *
 * KEY CHOICE — employee_id is the nameKey (`ana_reyes`), not Dutchie's numeric id.
 * Everything in the suite joins on nameKey today (Leaderboard's roster, incentive inputs, SPIFF
 * attribution; GX Core's own comment at gx_dutchie.gs notes name is the only reliable join until
 * this registry exists). Seeding with nameKey makes the registry immediately joinable with all of
 * it. dutchie_employee_id rides along so we can migrate to a numeric join later without a rename.
 * The tradeoff is real: nameKey breaks on a legal-name change, which then needs a manual merge.
 */

/** Pull one field out of a Dutchie record, tolerating the several names it ships under. */
function pick_(obj, names) {
  for (var i = 0; i < names.length; i++) {
    var v = obj[names[i]];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}

/** Non-PII fields whose distinct values we surface to drive the mapping. Allowlist, not a filter. */
var FACET_FIELDS = ['status', 'groups', 'defaultLocation', 'permissionsLocation'];

/**
 * Dutchie permission groups → a job title, most senior first. An employee carries several
 * ("Assistant Store Managers, Bud Tenders"), and the senior one is the real title.
 * "[Individual Permissions]" is a permissions bucket, not a job — it is ignored.
 */
var GROUP_RANK = [
  ['Admin',                    'Admin'],
  ['Store Managers',           'Store Manager'],
  ['Assistant Store Managers', 'Assistant Manager'],
  ['Inventory Coordinators',   'Assistant Manager'],
  ['Accounting',               'Accounting'],
  ['Inventory',                'Inventory'],
  ['Bud Tenders',              'Budtender']
];

/**
 * Dutchie logins that are not people. These ring transactions and hold permissions like staff,
 * so nothing in the payload distinguishes them — an explicit, reviewable list is honest, and
 * anything new shows up in the preview's roster for a human to catch.
 */
var NON_PERSON_LOGINS = ['authorize override pin', 'test user', 'training', 'admin'];

/**
 * Fold Dutchie's `status` string to a comparable token: "Active" → active, "In-Active" → in active.
 *
 * This was the local store matcher — and the byte-for-byte original of Core's gxStoreToken_, which
 * was lifted from it. Store matching moved to GXCore.resolveStore(), which left this function named
 * after a job it no longer does: a trap for the next person who greps for the store matcher and
 * finds a live function with the right name and the wrong purpose. Renamed for that reason alone.
 *
 * The BODY is deliberately untouched, including the Rd/Road and trailing-suffix folding that is
 * vestigial here. It is a no-op on the only two values that reach it, and simplifying it would be
 * an unforced change to the check that decides whether a person is on the roster at all — a
 * cleanup with nothing to gain and a live roster to lose.
 *
 * Do not reach for this to match a store name. That answer lives in Core now, and a second copy
 * here is exactly what was just removed.
 */
function statusToken_(s) {
  return String(s || '').toLowerCase()
    .replace(/\broad\b/g, 'rd').replace(/\bstreet\b/g, 'st')
    .replace(/[^a-z0-9]+/g, ' ').trim()
    .replace(/\s+(rd|st)$/, '');
}

/**
 * "TLC Cannabis Emporium - River Rd - Green Cross…" → the GX store_id, or '' if unmatched.
 *
 * The LABEL SPLIT is Crew's, because the three-part sandwich is a Dutchie-payload shape and
 * nothing outside this import has to know about it. The MATCH is GX Core's, because "what store
 * is this name" is a suite-wide question and Crew was answering it with a private copy that had
 * drifted from the registry in two ways:
 *
 *   • it compared dutchie_name / store_id / display_name and skipped the `aliases` column, so
 *     "South", "Baseline" and "Century Dr" — names Core resolves and staff actually use — landed
 *     as unmatched here. A new alias added to the stores sheet reached every caller except this one.
 *   • it returned the FIRST match. resolveStore refuses an ambiguous fold and returns null, which
 *     is the right answer when folding has genuinely collapsed two stores together: home_store goes
 *     out through writeAttrs_/gxWrite_, and a confident wrong store is worse than a blank one.
 *
 * `stores` is still taken (callers pass it, and it is what dutchieEmployeeList_ needs) but the
 * match no longer reads it — Core memoizes the registry per execution (gxStoresCached_, added in
 * v201 for exactly this caller), so resolving one store per (employee × permission location)
 * across the roster is still a single sheet read.
 *
 * Verified against the live roster before the switch, 2026-08-22: all 6 distinct labels resolve
 * identically, nothing lost, nothing moved to a different store.
 */
function mapPermissionLocation_(label, stores) {
  var parts = String(label || '').split(' - ');
  var mid = parts.length >= 2 ? parts[1] : label;
  var row = GXCore.resolveStore(mid);
  return String((row && row.store_id) || '').trim();
}

/**
 * Read Dutchie and map to GX Core's employees schema. No writes.
 *
 * Dutchie's /employees returns the SAME company-wide list from every store, with one row per
 * (employee × permission location) — so a naive per-store loop reads the roster 6× over and sees
 * every person up to 6 times. We fetch once and dedupe on userId (stable), rather than per store
 * and dedupe on name (which would also merge two real people who share a name).
 */
function buildIdentityRows_(secret) {
  var stores = GXCore.getStores() || [];
  var errors = [], sample = null, facets = {};
  FACET_FIELDS.forEach(function (f) { facets[f] = {}; });

  function noteFacet_(r) {
    FACET_FIELDS.forEach(function (f) {
      var v = r[f];
      if (v == null) return;
      var vals = Object.prototype.toString.call(v) === '[object Array]'
        ? v.map(function (x) { return typeof x === 'object' && x ? (x.name || x.groupName || JSON.stringify(x)) : String(x); })
        : [String(v)];
      vals.forEach(function (s) {
        s = s.trim(); if (!s) return;
        facets[f][s] = (facets[f][s] || 0) + 1;
      });
    });
  }

  var list = dutchieEmployeeList_(stores, errors, secret);
  if (!list) return { rows: [], errors: errors, sample: null, seen: 0, skipped_inactive: 0,
                      skipped_non_person: 0, excluded: [], multi_store: [], facets: {} };

  var byUser = {}, seen = 0, skippedNonPerson = 0, excluded = [];

  list.forEach(function (r) {
    seen++;
    if (!sample) sample = r;
    noteFacet_(r);

    var full = pick_(r, ['fullName', 'full_name', 'name', 'displayName']);
    if (!full) return;
    full = full.replace(/\s+/g, ' ').trim();   // Dutchie ships some double-spaced names

    if (NON_PERSON_LOGINS.indexOf(full.toLowerCase()) >= 0) {
      skippedNonPerson++;
      if (excluded.indexOf(full) < 0) excluded.push(full);
      return;
    }

    // userId is Dutchie's stable person id; fall back to the name key only if it is missing.
    var uid = pick_(r, ['userId', 'globalUserId']) || ('name:' + nameToKey_(full));
    var rec = byUser[uid];
    if (!rec) {
      rec = byUser[uid] = { full_name: full, uid: uid, active: false, groups: {}, locations: {} };
    }

    // Active at ANY location counts as active — a transfer leaves an In-Active row behind at
    // the old store, and dropping the person on that basis would delete a current employee.
    if (statusToken_(pick_(r, ['status'])) === 'active') rec.active = true;

    String(pick_(r, ['groups']) || '').split(',').forEach(function (g) {
      g = g.trim(); if (g && g !== '[Individual Permissions]') rec.groups[g] = 1;
    });

    var loc = mapPermissionLocation_(pick_(r, ['permissionsLocation']), stores);
    if (loc) rec.locations[loc] = 1;
  });

  var skippedInactive = 0, multiStore = [], rows = [];
  Object.keys(byUser).forEach(function (uid) {
    var rec = byUser[uid];
    if (!rec.active) { skippedInactive++; return; }

    var title = '';
    for (var i = 0; i < GROUP_RANK.length && !title; i++) {
      if (rec.groups[GROUP_RANK[i][0]]) title = GROUP_RANK[i][1];
    }

    // One permission location = that's their store. Several (managers, admins) is genuinely
    // ambiguous, so leave home_store blank for HR rather than guessing them onto a wrong store.
    var locs = Object.keys(rec.locations);
    var home = locs.length === 1 ? locs[0] : '';
    if (locs.length > 1) multiStore.push(rec.full_name + ' (' + locs.sort().join(', ') + ')');

    rows.push({
      employee_id:         nameToKey_(rec.full_name),
      full_name:           rec.full_name,
      home_store:          home,
      dutchie_employee_id: rec.uid.indexOf('name:') === 0 ? '' : rec.uid,
      role_title:          title,
      status:              'active'
      // hire_date is deliberately absent: Dutchie's /employees carries no hire or start date, and
      // writing '' would blank a good value on re-seed. Work anniversaries need another source.
    });
  });

  rows.sort(function (a, b) { return a.full_name.localeCompare(b.full_name); });

  var facetOut = {};
  FACET_FIELDS.forEach(function (f) {
    facetOut[f] = Object.keys(facets[f])
      .map(function (k) { return { value: k, n: facets[f][k] }; })
      .sort(function (a, b) { return b.n - a.n; })
      .slice(0, 40);
  });

  return { rows: rows, errors: errors, sample: sample, seen: seen,
           skipped_inactive: skippedInactive, skipped_non_person: skippedNonPerson,
           excluded: excluded, multi_store: multiStore.sort(), facets: facetOut };
}

/** DRY RUN. Reads Dutchie, writes nothing. Check `sample` against `rows[0]` before committing. */
function seedIdentityPreview() {
  var b = buildIdentityRows_();
  var noStore = b.rows.filter(function (r) { return !r.home_store; }).length;
  var noTitle = b.rows.filter(function (r) { return !r.role_title; }).length;
  /*
   * Dutchie has permission groups that are not one of the four roles — Inventory Coordinator,
   * Accounting, Inventory — and GROUP_RANK still maps them, because deciding which of the four
   * an Inventory Coordinator IS is an HR call, not a mapping one.
   *
   * So the seed is not allowed to make it quietly. The dry run is a mandatory step before
   * commit, and it names every person a re-seed would file under a title the roster dropdown
   * cannot offer. Nothing to fix here if the list is empty; if it is not, decide first.
   */
  var offVocab = b.rows.filter(function (r) { return r.role_title && !normRole_(r.role_title); })
    .map(function (r) { return r.full_name + ': ' + r.role_title; });
  var out = {
    ok: true, mode: 'preview', would_upsert: b.rows.length,
    dutchie_rows_seen: b.seen,
    skipped_inactive: b.skipped_inactive, skipped_non_person: b.skipped_non_person,
    excluded_logins: b.excluded,
    without_home_store: noStore, without_role_title: noTitle,
    roles_outside_vocabulary: offVocab,
    multi_store_people: b.multi_store, store_errors: b.errors,
    first_5: b.rows.slice(0, 5),
    // FIELD NAMES ONLY. Dutchie's /employees payload carries loginId, stateId (OLCC permit) and
    // mmjExpiration; the mapped `first_5` above already proves whether the mapping worked, so
    // there is no reason to ship identifying detail over the wire just to inspect a schema.
    raw_dutchie_fields: b.sample ? Object.keys(b.sample).sort() : [],
    // Distinct values for the low-cardinality CLASSIFICATION fields only — these drive the
    // mapping (which status counts as active, what `groups` looks like, how defaultLocation
    // spells a store) and none of them identify a person. Explicit allowlist, never a loop
    // over every key, so a new PII field in Dutchie's payload can't leak in by default.
    raw_dutchie_facets: b.facets,
    hire_date_note: 'Dutchie /employees carries no hire date — work anniversaries need another source.'
  };
  Logger.log(JSON.stringify(out, null, 2));
  return out;
}

/** COMMITS to GX Core's employees registry. Run seedIdentityPreview() first. */
function seedIdentityCommit() {
  var b = buildIdentityRows_();
  if (!b.rows.length) {
    var empty = { ok: false, error: 'nothing to seed', store_errors: b.errors, dutchie_rows_seen: b.seen };
    Logger.log(JSON.stringify(empty, null, 2));
    return empty;
  }
  var res = GXCore.gxUpsertEmployees(b.rows);
  // This writes the identity registry the roster join reads and had never busted its cache —
  // invisible at a 120s TTL (a one-time onboarding call), a real staleness window at 600s.
  // Found 2026-09-17 auditing every writer before raising the TTL.
  bustRosterCache_();
  var out = {
    ok: true, mode: 'commit', upserted: (res && res.upserted) || 0,
    skipped_inactive: b.skipped_inactive, skipped_non_person: b.skipped_non_person,
    multi_store_people: b.multi_store, store_errors: b.errors
  };
  Logger.log(JSON.stringify(out, null, 2));
  return out;
}

/**
 * Dutchie's employee list, fetched ONCE. The endpoint returns the same company-wide list from
 * every store, so we try each store only until one answers — a second success would just be the
 * same rows again.
 */
function dutchieEmployeeList_(stores, errors, secret) {
  /* WAS GXCore.dutchieEmployees(dn), WHICH COULD NEVER HAVE WORKED (fixed 2026-08-31).
   * PropertiesService.getScriptProperties() scopes to the CALLING project, so the library looked
   * for DUTCHIE_STORE_KEYS_JSON in THIS project, which has never held one. Every store threw, the
   * throws went into `errors`, and callers treated a null list as "Dutchie had nothing" -- so this
   * has returned nothing since the day it was written. GX Core's own gx_core.gs:187 documents the
   * same constraint; GX_DUTCHIE_CACHE_SCOPE.md asserted the opposite and was wrong.
   *
   * The web route executes AS GX Core and reads Core's properties, which is the thing a library
   * call cannot do. It takes a store_id, so the Dutchie label never leaves Core.
   *
   * THE SECRET, AND WHY THIS IS FIDDLY: this app deliberately holds no deploy secret -- it asks
   * Core to validate an incoming one instead (see deploySecretOk_), precisely to avoid one more
   * copy to leak and rotate. So a REQUEST can pass its own secret straight through, and a
   * request-driven path works with no new configuration. The nightly 5am trigger has no request
   * and therefore no secret; it works only if GX_DEPLOY_SECRET is set locally, which
   * deploySecretOk_ already anticipates. Until then it fails LOUDLY here rather than silently
   * returning nothing, which is what it did for months.
   */
  var sec = String(secret || '').trim()
         || PropertiesService.getScriptProperties().getProperty('GX_DEPLOY_SECRET') || '';
  if (!sec) {
    if (errors) errors.push('no deploy secret available — a request must pass secret=, or set '
                          + 'GX_DEPLOY_SECRET on this project for the nightly trigger to work');
    return null;
  }

  var list = null;
  for (var i = 0; i < stores.length && !list; i++) {
    var id = String(stores[i].store_id || '').trim();
    if (!id) continue;
    try {
      /* RAW ROWS, via dutchie_get — NOT ?action=dutchie_employees.
       *
       * That route returns a REDUCED shape: { id, name, active }. It was built to resolve one
       * person's dutchie_employee_id, and for that it is exactly right. This scan needs the whole
       * record: buildIdentityRows_ filters on `status`, derives the role from PERMISSION GROUPS and
       * the store from the permission LOCATION, and none of those survive the reduction.
       *
       * Measured 2026-09-01: 131 rows came back, zero store errors, and every single row was
       * dropped as inactive — because `status` was not in the payload at all, so no row could ever
       * be active. The scan reported "Dutchie returned no usable rows", which reads as a Dutchie
       * problem and is not one.
       *
       * My own regression, from this morning: the library call this replaced returned raw Dutchie
       * rows, and I swapped it for a route with a different shape without checking what the
       * consumer reads. dutchie_get forwards the query verbatim and hands back what Dutchie sent,
       * which is what this needs. */
      var url = GXCORE_URL + '?action=dutchie_get&store=' + encodeURIComponent(id)
              + '&path=' + encodeURIComponent('/employees')
              + '&Skip=0&Take=500'
              + '&secret=' + encodeURIComponent(sec);
      var res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true });
      var d = JSON.parse(res.getContentText() || 'null');
      if (d && d.ok === true && d.rows && d.rows.length) { list = d.rows; break; }
      if (errors && d && d.ok === false) errors.push(id + ': ' + (d.error || 'refused'));
    } catch (e) {
      if (errors) errors.push(id + ': ' + String((e && e.message) || e));
    }
  }
  return list;
}

/**
 * Does Dutchie already carry usable OLCC permit data? Its employee payload has `stateId` and
 * `mmjExpiration`, which LOOK like permit number + expiry. Before pursuing Metrc API access
 * (which needs an integrator key Metrc only issues after an application), it is worth measuring
 * whether the data we already have is populated and current enough to do the job.
 *
 * COVERAGE ONLY — counts and expiry buckets. A worker permit number is a government ID; this
 * never returns one, and never returns a name alongside a date.
 */
function permitCoverage_(p) {
  var errors = [];
  var stores = GXCore.getStores() || [];
  var list = dutchieEmployeeList_(stores, errors, p && p.secret);
  if (!list) return { ok: false, error: 'could not read Dutchie employees', store_errors: errors };

  var today = todayInStoreTz_();
  var seen = 0, active = 0, withId = 0, withExp = 0, unparseableExp = 0;
  var buckets = { expired: 0, within_30d: 0, within_90d: 0, beyond_90d: 0 };

  list.forEach(function (r) {
    seen++;
    if (statusToken_(pick_(r, ['status'])) !== 'active') return;
    active++;

    if (pick_(r, ['stateId'])) withId++;

    var raw = pick_(r, ['mmjExpiration']);
    if (!raw) return;
    withExp++;
    var d = new Date(raw);
    if (isNaN(d.getTime())) { unparseableExp++; return; }
    var days = daysBetween_(today, new Date(d.getFullYear(), d.getMonth(), d.getDate()));
    if (days < 0)        buckets.expired++;
    else if (days <= 30) buckets.within_30d++;
    else if (days <= 90) buckets.within_90d++;
    else                 buckets.beyond_90d++;
  });

  return {
    ok: true, rows_seen: seen, active_people: active,
    with_state_id: withId, with_expiration: withExp,
    unparseable_expiration: unparseableExp,
    expiry_buckets: buckets,
    coverage_pct: active ? Math.round(withId / active * 100) : 0,
    note: 'stateId/mmjExpiration are Dutchie-entered fields, NOT synced from Metrc. Treat coverage ' +
          'as a measure of how well staff keep Dutchie current, not as authoritative OLCC data.'
  };
}

/** Which script properties exist, how big they are, and (for JSON blobs) how many entries. */
function propsInspect_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  var out = Object.keys(props).sort().map(function (k) {
    var v = String(props[k] == null ? '' : props[k]);
    var row = { key: k, length: v.length };
    // Report SHAPE, never content — several of these are secrets.
    if (v.charAt(0) === '{' || v.charAt(0) === '[') {
      try {
        var parsed = JSON.parse(v);
        row.json = true;
        row.entries = Array.isArray(parsed) ? parsed.length : Object.keys(parsed).length;
        var keys = Array.isArray(parsed) ? [] : Object.keys(parsed).slice(0, 3);
        if (keys.length) row.sample_keys = keys;
      } catch (e) { row.json = false; }
    }
    return row;
  });
  return { ok: true, count: out.length, properties: out };
}

/** What GX Core actually holds now — aggregate only, so this never leaks a roster. */
/**
 * Which stored name_keys disagree with what nameToKey_ would produce from the full_name on record?
 *
 * WHY THIS EXISTS: nameToKey_ used to replace whitespace with underscores BEFORE trimming, so a
 * padded cell ("  Sky Pinnick ") produced "_sky_pinnick_" instead of "sky_pinnick". Trailing spaces
 * in spreadsheet cells are routine, and name_key is what the suite joins a person on — the failure
 * is not an error, it is a person detached from their own record. The function is fixed; any key
 * WRITTEN by the old path is still wrong and will not match the corrected one.
 *
 * READ-ONLY, deliberately. It reports; repairing is a separate, deliberate act (see identity_repair
 * for the same split). Secret-gated like identity_health.
 *
 * Output is minimal: employee_id plus the stored and expected keys. That is what you need to fix a
 * row. It does not dump the roster.
 */
function nameKeyHealth_() {
  var attrs = readAttrs_();
  var ids = Object.keys(attrs);
  var mismatched = [], padded = [], blank = [], byKey = {}, dupes = [], superseded = [];

  var identityById = {};
  try { (GXCore.getEmployees() || []).forEach(function (r) {
    identityById[String(r.employee_id || '').trim()] = r;
  }); } catch (e) {}

  ids.forEach(function (id) {
    var r = attrs[id] || {};
    var stored = String(r.name_key || '');
    var full   = String(r.full_name || '');
    var expect = full ? nameToKey_(full) : '';

    if (!stored) { blank.push({ employee_id: id }); return; }
    // The specific fingerprint of the old bug: a leading or trailing underscore, which nameToKey_
    // can no longer produce from any input.
    if (/^_|_$/.test(stored)) padded.push({ employee_id: id, stored: stored, expected: expect });
    else if (expect && stored !== expect) mismatched.push({ employee_id: id, stored: stored, expected: expect });

    if (!byKey[stored]) byKey[stored] = [];
    byKey[stored].push(id);
  });

  // For a duplicate, report enough to DECIDE which row is canonical without dumping the roster.
  // A shared join key is not automatically a merge: one row may be a retired predecessor, and
  // merging a live person into a retired shell is not recoverable by re-running anything.
  // A MERGED or RETIRED predecessor keeps the same name_key on purpose — that is what makes the
  // merge traceable afterwards. Flagging it as a duplicate is a false positive, and a check that
  // cries wolf on a correct state is one people learn to ignore. Only a collision between rows that
  // are still LIVE is a real join hazard.
  function liveRow_(id) {
    return statusIsLive_((identityById[id] || {}).status);
  }

  Object.keys(byKey).forEach(function (k) {
    if (byKey[k].length < 2) return;
    var live = byKey[k].filter(liveRow_);
    if (live.length < 2) {
      superseded.push({ name_key: k, live: live, superseded_by_status: byKey[k].filter(function (id) { return !liveRow_(id); }) });
      return;
    }
    dupes.push({
      name_key: k,
      rows: byKey[k].map(function (id) {
        var a = attrs[id] || {}, i = identityById[id] || {};
        return {
          employee_id: id,
          full_name: String(a.full_name || i.full_name || ''),
          preferred_name: String(i.preferred_name || ''),
          employee_number: String(a.employee_number || i.employee_number || ''),
          status: String(i.status || '(not in GX Core)'),
          home_store: String(i.home_store || ''),
          dutchie_employee_id: String(i.dutchie_employee_id || ''),
          user_id: String(i.user_id || ''),
          attrs_updated_at: String(a.updated_at || ''),
        };
      }),
    });
  });

  return {
    ok: true,
    checked: ids.length,
    padded_underscore: padded,      // written by the pre-fix nameToKey_
    mismatched: mismatched,         // disagree with the name on record for some other reason
    blank_name_key: blank,
    duplicate_name_key: dupes,      // two LIVE rows sharing a join key — a real attribution hazard
    superseded_name_key: superseded, // a merged/retired predecessor keeping its key — EXPECTED, informational
    clean: padded.length === 0 && mismatched.length === 0 && blank.length === 0 && dupes.length === 0,
  };
}

function identityHealth_() {
  var rows = [];
  try { rows = GXCore.getEmployees() || []; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }

  var byStore = {}, byRole = {}, missingStore = 0, missingDutchieId = 0, merged = 0, retired = 0;
  rows.forEach(function (r) {
    // Merged and retired rows stay in the sheet for audit, but counting them in the live role
    // spread reads as "7 store managers for 6 stores" and sends you looking for a bug.
    /* NOT statusIsLive_: this COUNTS the two separately, which is the whole output. */
    var st = String(r.status || '').toLowerCase();
    if (st === 'merged')  { merged++;  return; }
    if (st === 'retired') { retired++; return; }
    var st = String(r.home_store || '').trim() || '(none)';
    if (st === '(none)') missingStore++;
    byStore[st] = (byStore[st] || 0) + 1;
    var ro = String(r.role_title || '').trim() || '(none)';
    byRole[ro] = (byRole[ro] || 0) + 1;
    if (!String(r.dutchie_employee_id || '').trim()) missingDutchieId++;
  });

  var probe = rows[0] || {};
  var lib = {
    roleCanEdit:          typeof GXCore.roleCanEdit === 'function',
    getEmployeeByNumber:  typeof GXCore.getEmployeeByNumber === 'function',
    getEmployeeByDutchieId: typeof GXCore.getEmployeeByDutchieId === 'function',
    getEmployeeByName:    typeof GXCore.getEmployeeByName === 'function',
    // EoM history reads cfg.eom back through this; without it the log cannot record a pick.
    getKv:                typeof GXCore.getKv === 'function',
    columns: Object.keys(probe).sort()
  };
  return {
    ok: true, total: rows.length, merged: merged, retired: retired,
    active: rows.length - merged - retired, library: lib,
    with_employee_number: rows.filter(function (r) { return String(r.employee_number || '').trim(); }).length,
    with_preferred_name:  rows.filter(function (r) { return String(r.preferred_name || '').trim(); }).length,
    with_avatar:          rows.filter(function (r) { return String(r.avatar_config || '').trim(); }).length,
    by_store: byStore, by_role: byRole,
    missing_home_store: missingStore, missing_dutchie_id: missingDutchieId,
    with_hire_date: rows.filter(function (r) { return String(r.hire_date || '').trim(); }).length
  };
}

/*
 * Puts a BLANKED identity row back together.
 *
 * The damage signature is a GX Core employee row that still has its employee_id and is still
 * "active", but holds nothing else — no name, no store, no role, no dutchie id. In the roster
 * that renders as a person with a face and no details, which is exactly how it was found.
 *
 * The mechanism is the one hr_import already guards against, arriving from another app:
 * gxWrite_ REPLACES the whole row, rebuilding every column from the record it is handed, so an
 * upsert of { employee_id, avatar_config } writes '' over everything it did not mention. Crew's
 * own writers (saveIdentity_, hrImport_) all read-merge-write and cannot do this;
 * a partial upsert from outside Crew can, and did.
 *
 * Two sources still hold the truth, neither of which the wipe touched:
 *   • Crew's attribute sheet — full_name and employee_number, kept independently of Core
 *   • Dutchie — home_store, role_title and dutchie_employee_id, re-derived exactly as the seed
 *     derives them, so a repaired row is identical to a freshly seeded one
 *
 * FILL ONLY, for the same reason hr_import is: a field is written only where Core currently
 * holds nothing, so a repair can complete a row but never contradict a curated value. hire_date
 * has no machine source at all (Dutchie carries none) and is reported as still empty for a human
 * to fill rather than guessed at.
 *
 * SUPPLYING WHAT NO MACHINE SOURCE HAS. Some fields cannot be re-derived by anyone: hire_date
 * exists in no system Crew can read, and home_store is genuinely ambiguous for the managers who
 * hold permissions at several stores — the seed refuses to guess between them, correctly. Pass
 * those as parameters alongside employee_id and they are treated as the highest-priority source,
 * still FILL-ONLY, so this stays a repair and never becomes a back door for editing a live value.
 * Ordinary identity edits belong in the UI, where they are attributable to a signed-in person.
 *
 * Preview by default. Pass confirm=yes to write, employee_id=<id> to look at one row.
 */
function identityRepair_(p) {
  var only   = String(p.employee_id || '').trim();
  var commit = String(p.confirm || '') === 'yes';

  // Values a human supplies for this one row. Validated up front: a repair that half-applies,
  // or that writes an unknown store into the registry six apps read, is worse than a refusal.
  var GIVEN_FIELDS = ['full_name', 'home_store', 'role_title', 'preferred_name', 'hire_date'];
  var given = {};
  GIVEN_FIELDS.forEach(function (k) { if (p[k] != null) given[k] = String(p[k]).trim(); });
  if (Object.keys(given).length && !only) {
    return { ok: false, error: 'supplying a value needs an employee_id — a repair fills one named row' };
  }
  if (given.home_store) {
    var known = (GXCore.getStores() || []).some(function (x) {
      return String(x.store_id).trim() === given.home_store;
    });
    if (!known && given.home_store !== 'corporate') {
      return { ok: false, error: 'unknown store: ' + given.home_store };
    }
  }
  if (given.hire_date) {
    var hd = normDate_(given.hire_date);
    if (!hd) return { ok: false, error: 'invalid hire date: ' + given.hire_date + ' (expected YYYY-MM-DD)' };
    given.hire_date = hd;
  }

  var live = [];
  try { live = GXCore.getEmployees() || []; }
  catch (e) { return { ok: false, error: String((e && e.message) || e) }; }

  var damaged = live.filter(function (r) {
    /* NOT statusIsLive_: merged only, on purpose. A RETIRED person with a damaged full_name
       still wants repairing — they worked the periods they worked and history joins on it. */
    if (String(r.status || '').toLowerCase() === 'merged') return false;
    if (only) return String(r.employee_id || '').trim() === only;
    return !String(r.full_name || '').trim();
  });
  if (!damaged.length) {
    return { ok: true, mode: 'preview', damaged: 0, repaired: [],
             note: only ? 'no live row with employee_id ' + only
                        : 'every identity row still has its name' };
  }

  var attrs = readAttrs_();
  var seed = {}, seedError = '';
  try {
    buildIdentityRows_().rows.forEach(function (r) { seed[r.employee_id] = r; });
  } catch (e) { seedError = String((e && e.message) || e); }

  var REFILL = ['full_name', 'home_store', 'role_title', 'preferred_name', 'hire_date',
                'dutchie_employee_id', 'employee_number', 'status'];
  var report = [];

  damaged.forEach(function (row) {
    var id = String(row.employee_id || '').trim();
    var a  = attrs[id] || {};
    var d  = seed[id]  || {};
    var source = {
      full_name:           given.full_name  || a.full_name || d.full_name || '',
      home_store:          given.home_store || d.home_store || '',
      role_title:          given.role_title || d.role_title || '',
      preferred_name:      given.preferred_name || '',
      // No machine anywhere holds a hire date: Dutchie carries none, and Crew's attribute sheet
      // stores work_anniversary rather than the date itself. A human is the only source.
      hire_date:           given.hire_date  || '',
      dutchie_employee_id: d.dutchie_employee_id || '',
      // Crew's attribute sheet is where a number is ISSUED, so it is authoritative here and the
      // Core column is only a mirror of it — but SPIFF and Leaderboard read that mirror.
      employee_number:     a.employee_number || '',
      status:              d.status || 'active'
    };

    var merged = {}, filled = [], stillEmpty = [];
    Object.keys(row).forEach(function (k) { merged[k] = row[k]; });   // <- every column survives
    merged.employee_id = id;
    REFILL.forEach(function (k) {
      if (String(merged[k] || '').trim()) return;      // fill only
      var v = String(source[k] || '').trim();
      if (!v) { stillEmpty.push(k); return; }
      merged[k] = v;
      filled.push(k + ' = ' + v);
    });

    if (commit && filled.length) GXCore.gxUpsertEmployee(merged);

    report.push({
      employee_id: id,
      employee_number: a.employee_number || '',
      name_source: a.full_name ? 'crew attributes' : (d.full_name ? 'dutchie' : '(none — cannot name this row)'),
      filled: filled,
      still_empty: stillEmpty,
      /* Crew's attribute sheet is a SEPARATE store and a wipe of the Core row cannot touch it.
         Saying which of those fields are on file — presence only, never the values, because
         wage and birthday are exactly the PII this channel should not be shipping — is what
         distinguishes "the wipe took this" from "nobody ever filled it in". */
      attributes_on_file: ['employee_number', 'wage', 'shirt_size', 'birthday',
                           'work_anniversary', 'permit_number'].reduce(function (o, k) {
        o[k] = !!String(a[k] || '').trim(); return o;
      }, {}),
      // The seed is stamped into avatar_config and pinned to employee_number, so a repaired
      // person keeps the same face they had before the wipe.
      keeps_avatar: !!String(row.avatar_config || '').trim()
    });
  });

  if (commit) bustRosterCache_();
  return { ok: true, mode: commit ? 'commit' : 'preview',
           damaged: damaged.length, dutchie_error: seedError, repaired: report,
           note: commit ? 'written to GX Core' : 're-run with confirm=yes to write' };
}

// ─── Employee of the Month history ──────────────────────────────────────────────
/*
 * Crew keeps the record of who has held EoM. GX Core's cfg.eom holds only the CURRENT holder —
 * one object, overwritten on every pick — so by the time you want to know who had it in March,
 * March is gone. That is fine for Core and for the kiosk, which only ever ask "who is it now",
 * and wrong for HR, which is the one party that needs the series.
 *
 * WHERE THE LOG COMES FROM, and why it is not written where the pick is made. The pick goes
 * straight from the browser to GX Core (GXCore set_eom), deliberately — it needed no engine
 * change and no library re-pin. So the Crew engine never sees the write. Rather than add a
 * second client-side write that could fail on its own and silently lose a reign, the engine
 * READS cfg.eom back with GXCore.getKv and appends whenever the live value differs from the
 * newest row it already has. The browser never supplies the values, so it cannot falsify them.
 *
 * That reconciliation runs on every read of this tab, which has a useful consequence: a change
 * made outside Crew entirely still lands in the history the next time somebody opens the tab.
 * Its one blind spot is honest and worth stating — two changes between two reads leave the
 * middle holder unrecorded. For a monthly award picked by a handful of managers that is a trade
 * worth making against a write path that can half-succeed.
 *
 * APPEND-ONLY. A reign's end is the next reign's start, so nothing is ever edited; a blank
 * employee_id is the "deliberately nobody" row, carrying the same meaning as the empty value
 * Core stores when the award is cleared.
 */

/*
 * The log's own sheet. started_at and recorded_at are pinned to PLAIN TEXT for the reason the
 * roster's employee_number and birthday are: Sheets coerces anything date-shaped, and a coerced
 * cell reads back as "Sun Mar 01 2026 …" rather than the ISO string this file compares and sorts
 * on. Every ordering decision here is a string compare, so the format is load-bearing.
 */
function eomSheet_() {
  var sh = sheetOf_(EOM_TAB, EOM_HEADERS);
  try {
    sh.getRange('C:C').setNumberFormat('@');
    sh.getRange('E:E').setNumberFormat('@');
  } catch (e) { /* formatting is a nicety; never fail a write over it */ }
  return sh;
}

/** cfg.eom, normalized. undefined = never set, null = deliberately nobody, else the holder. */
function eomCurrent_() {
  var raw;
  try { raw = GXCore.getKv('cfg.eom'); }
  catch (e) { return { error: String((e && e.message) || e) }; }
  if (raw === null || raw === undefined) return { state: 'unset' };
  if (String(raw).trim() === '') return { state: 'nobody' };
  var v;
  try { v = (typeof raw === 'object') ? raw : JSON.parse(raw); }
  catch (e) { return { error: 'cfg.eom is not JSON: ' + String(raw).slice(0, 80) }; }
  var id = String((v && v.employee_id) || '').trim();
  if (!id) return { state: 'nobody' };
  return { state: 'held', employee_id: id,
           since: String((v && v.since) || ''), set_by: String((v && v.set_by) || '') };
}

/**
 * Bring the log level with cfg.eom, appending at most one row. Returns the rows, oldest first.
 *
 * Identity of a reign is (employee_id, started_at): the same person picked again after somebody
 * else held it is a NEW reign and gets its own row, while re-reading an unchanged value appends
 * nothing however many times the tab is opened.
 */
/* 'yyyy-MM' off the string, or '' when there is nothing usable. Two unparseable values are NOT
   the same month — returning '' for both and comparing equal would silently merge reigns whose
   dates are broken, which is the one case a human needs to see. */
function eomMonthKey_(iso) {
  var m = /^(\d{4})-(\d{2})/.exec(String(iso || ''));
  return m ? m[1] + '-' + m[2] : '';
}
function eomSameMonth_(a, b) {
  var x = eomMonthKey_(a), y = eomMonthKey_(b);
  return !!x && x === y;
}

/** The current holder's employee_id, or null — for "unset", "nobody" and an unreadable cfg.eom
    alike. Mirrors what the browser's `state.eom` sentinel has always meant: only a real id counts
    as held, and anything else means the star has nobody under it right now. */
function eomCurrentHolderId_(cur) {
  return (cur && cur.state === 'held' && cur.employee_id) ? cur.employee_id : null;
}

function eomSync_(names) {
  var rows = readTab_(EOM_TAB, EOM_HEADERS);
  var cur  = eomCurrent_();
  if (cur.error || cur.state === 'unset') return { rows: rows, error: cur.error || '', cur: cur };

  var last = rows.length ? rows[rows.length - 1] : null;
  var wantId = cur.state === 'nobody' ? '' : cur.employee_id;
  /* A cleared award has no timestamp of its own — Core stores an empty VALUE, which cannot carry
     one — so a clear is deduped on "the log already ends in a clear" rather than on its time,
     and its recorded_at is when Crew first saw it rather than when it happened. */
  /* ONE ROW PER PERSON PER MONTH, not per `since` value.
     This compared started_at to cur.since exactly, so re-picking the SAME person in the same month
     — the star toggled off and on, or the pick simply made again — wrote a SECOND row: Noah
     Pinkerton twice under Sep 2026 (Sky, 2026-09-08). Employee of the Month is a monthly award, so
     a second row for the same person in the same month is not a second reign, it is the same one
     recorded twice. Month is compared off the STRING, never through `new Date` — a `since` on the
     1st is UTC midnight and getMonth() answers local, which is the same trap that had the log
     reporting August as July. */
  var same = last && String(last.employee_id) === wantId &&
             (wantId === '' || eomSameMonth_(last.started_at, cur.since));
  if (same) return { rows: rows, error: '', cur: cur };

  var now = new Date().toISOString();
  var startedAt = wantId ? String(cur.since || now) : now;
  /* The log is a timeline, so it must not be able to step backwards. cfg.eom's `since` is
     stamped by GX Core and a clear is stamped here, so clock skew between the two — or a
     hand-edited cfg.eom — could otherwise seat a reign before the one it replaces, and the tab
     would show somebody's month ending before it began. ISO-8601 in UTC sorts lexicographically,
     which is why a plain string compare is the right one. */
  if (last && last.started_at && startedAt < String(last.started_at)) {
    startedAt = String(last.started_at);
  }
  var name = wantId ? String((names || {})[wantId] || '') : '';
  var setBy = wantId ? String(cur.set_by || '') : '';
  eomSheet_().appendRow([wantId, name, startedAt, setBy, now, 'observed']);
  rows.push({ employee_id: wantId, name: name, started_at: startedAt,
              set_by: setBy, recorded_at: now, source: 'observed' });
  return { rows: rows, error: '', cur: cur };
}

/**
 * The history, newest first, each reign carrying the moment it ended.
 *
 * Names are stored WITH the row and only refreshed from the registry where the row has none.
 * Someone who has since been renamed, retired or merged away still held it under the name they
 * held it under, and a log that quietly restates the present is not a record of the past.
 */
/* Shared by the standalone `eom_history` route and the `parts=eom_history` fold in getRoster_.
   `names` is employee_id -> full_name; the standalone route builds its own fresh copy (below),
   the fold reuses rosterJoin_'s, so this never has to know or care where it came from. Also
   carries `current_holder` — the id cfg.eom currently names, or null — so the browser can learn
   who holds the star from THIS response instead of a separate JSONP call straight to GX Core. */
function eomHistoryPayload_(names) {
  var synced = eomSync_(names);
  var rows = synced.rows;

  var out = [];
  for (var i = rows.length - 1; i >= 0; i--) {
    var r = rows[i];
    out.push({
      employee_id: r.employee_id,
      name: r.name || names[r.employee_id] || '',
      started_at: r.started_at,
      // The reign ended when the next one began; the newest row is still running.
      ended_at: i < rows.length - 1 ? rows[i + 1].started_at : '',
      set_by: r.set_by,
      current: i === rows.length - 1,
      nobody: !r.employee_id,
      // Observed from cfg.eom, or entered by hand for a month that predates the log.
      backfilled: r.source === 'backfill'
    });
  }
  return { ok: true, history: out, sync_error: synced.error || '',
           current_holder: eomCurrentHolderId_(synced.cur) };
}

/**
 * The history, newest first, each reign carrying the moment it ended.
 *
 * Names are stored WITH the row and only refreshed from the registry where the row has none.
 * Someone who has since been renamed, retired or merged away still held it under the name they
 * held it under, and a log that quietly restates the present is not a record of the past.
 */
function getEomHistory_(p) {
  var auth = requireCrew_(p);
  if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };

  var names = Object.create(null);
  try {
    (GXCore.getEmployees() || []).forEach(function (r) {
      names[String(r.employee_id || '').trim()] = String(r.full_name || '');
    });
  } catch (e) { /* a name lookup failure must not cost us the log */ }

  return eomHistoryPayload_(names);
}

/*
 * Enter reigns that predate the log.
 *
 * The engine can only observe what cfg.eom holds, and cfg.eom holds one value — so every month
 * before Crew started watching is gone from the machine and survives only in somebody's memory.
 * That is not a reason to leave the record starting in August; it is a reason to let a human put
 * the earlier months in, and to mark them as what they are.
 *
 * Rows land with source='backfill', which the tab renders as "recorded" rather than passing them
 * off as observed. A month is the granularity the record actually has — nobody remembers which
 * Tuesday — so a backfilled reign starts on the 1st, the day is nominal, and the tab shows month
 * and year only, which is the truth about how precise this is.
 *
 * DEDUPED ON (employee_id, month), not on the exact timestamp, for the same reason: re-running
 * this must not seat a second August beside the one already observed, even though the observed
 * one starts on the 20th.
 *
 * The tab is re-sorted by started_at afterwards. eomSync_ compares against the LAST row to decide
 * whether cfg.eom has moved on, so a history appended out of order would make it think the award
 * had changed hands every time anybody opened the tab.
 */
function eomBackfill_(p, body) {
  if (!deploySecretOk_(p)) return { ok: false, error: 'bad deploy secret' };
  var want = (body && body.rows) || null;
  if (!want && p.rows) { try { want = JSON.parse(p.rows); } catch (e) { want = null; } }
  if (!Array.isArray(want) || !want.length) {
    return { ok: false, error: 'rows required: [{ employee_id, started_at }, …]' };
  }

  var known = {};
  try {
    (GXCore.getEmployees() || []).forEach(function (r) {
      known[String(r.employee_id || '').trim()] = String(r.full_name || '');
    });
  } catch (e) { return { ok: false, error: 'could not read the registry: ' + String((e && e.message) || e) }; }

  // Validate the WHOLE batch before writing any of it — a half-entered history is worse than a
  // refusal, because the gap looks like a month nobody held it.
  var plan = [];
  for (var i = 0; i < want.length; i++) {
    var id = String((want[i] && want[i].employee_id) || '').trim();
    var at = String((want[i] && want[i].started_at) || '').trim();
    if (!id) return { ok: false, error: 'row ' + (i + 1) + ': employee_id required' };
    // Someone who held it and has since retired or been merged away still held it, so any status
    // is acceptable — but the id must be a real person, not a typo that logs a reign to nobody.
    if (!(id in known)) return { ok: false, error: 'row ' + (i + 1) + ': unknown employee_id ' + id };
    if (!/^\d{4}-\d{2}-\d{2}T/.test(at)) {
      return { ok: false, error: 'row ' + (i + 1) + ': started_at must be a full ISO timestamp, got "' + at + '"' };
    }
    plan.push({ employee_id: id, name: known[id], started_at: at, month: at.slice(0, 7) });
  }

  /*
   * REFUSE TO BACKFILL THE MONTH THAT IS CURRENTLY RUNNING. cfg.eom is live and eomSync_ will
   * record it with its real timestamp the next time anybody opens the tab; entering it by hand
   * first seats a second row for the same person in the same month, because the two disagree on
   * the day and observation is deliberately exact where memory is not. Backfill is for months
   * the log could never have seen, and the running one is not that.
   */
  var cur = eomCurrent_();
  if (cur.state === 'held' && cur.since) {
    var liveMonth = String(cur.since).slice(0, 7);
    for (var j = 0; j < plan.length; j++) {
      if (plan[j].month === liveMonth) {
        return { ok: false, error: plan[j].month + ' is the month currently held by ' +
          (known[cur.employee_id] || cur.employee_id) + ' — it will record itself. ' +
          'Backfill only months that ended before the log started.' };
      }
    }
  }

  var have = Object.create(null);
  readTab_(EOM_TAB, EOM_HEADERS).forEach(function (r) {
    have[r.employee_id + '|' + String(r.started_at).slice(0, 7)] = true;
  });

  if (String(p.confirm || '') !== 'yes') {
    return { ok: true, mode: 'preview', would_add: plan.filter(function (x) {
      return !have[x.employee_id + '|' + x.month]; }),
      already_logged: plan.filter(function (x) { return have[x.employee_id + '|' + x.month]; })
        .map(function (x) { return x.month + ' ' + x.name; }),
      note: 're-run with confirm=yes to write' };
  }

  var sh = eomSheet_();
  var now = new Date().toISOString();
  var added = [], skipped = [];
  plan.forEach(function (x) {
    var key = x.employee_id + '|' + x.month;
    if (have[key]) { skipped.push(x.month + ' ' + x.name); return; }
    have[key] = true;
    sh.appendRow([x.employee_id, x.name, x.started_at, '', now, 'backfill']);
    added.push(x.month + ' ' + x.name);
  });

  var last = sh.getLastRow();
  if (last > 2) sh.getRange(2, 1, last - 1, EOM_HEADERS.length).sort({ column: 3, ascending: true });

  return { ok: true, mode: 'commit', added: added, skipped_already_logged: skipped };
}

// ─── Celebrations (the PII-free feed Leaderboard consumes) ──────────────────────

/** Days from today (store TZ) until the next occurrence of MM-DD. Today = 0. */
function daysUntilMonthDay_(mmdd, today) {
  var m = String(mmdd || '').match(/^(\d{2})-(\d{2})$/);
  if (!m) return -1;
  var mo = Number(m[1]), da = Number(m[2]);
  var y = today.getFullYear();
  var next = new Date(y, mo - 1, da);
  // Feb 29 in a common year: celebrate Mar 1 so the person isn't skipped three years in four.
  if (next.getMonth() !== mo - 1) next = new Date(y, mo, 1);
  if (daysBetween_(today, next) < 0) {
    next = new Date(y + 1, mo - 1, da);
    if (next.getMonth() !== mo - 1) next = new Date(y + 1, mo, 1);
  }
  return daysBetween_(today, next);
}

function daysBetween_(a, b) {
  var MS = 86400000;
  var da = new Date(a.getFullYear(), a.getMonth(), a.getDate());
  var db = new Date(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((db - da) / MS);
}

/** "Today" in store time, as a plain local Date — avoids UTC rolling the date over at 5pm PT. */
function todayInStoreTz_() {
  var s = Utilities.formatDate(new Date(), STORE_TZ, 'yyyy-MM-dd').split('-');
  return new Date(Number(s[0]), Number(s[1]) - 1, Number(s[2]));
}

/**
 * Today's + upcoming birthdays and work anniversaries, as DERIVED FLAGS ONLY.
 *
 * This is the payload that leaves Crew for the all-staff kiosk, so it carries no raw dates:
 * name, store, type, days_away, and years-of-service for anniversaries. Someone reading the
 * Leaderboard response can tell that Ana has a birthday Thursday; they cannot tell her DOB,
 * and they cannot reconstruct it by watching the feed. Keep it that way.
 */
function getCelebrations_(p) {
  // Machine-to-machine (Leaderboard/GX Core), so: deploy secret OR a signed-in crew user.
  if (!deploySecretOk_(p)) {
    var auth = requireCrew_(p);
    if (!auth.ok) return { ok: false, error: auth.error || 'Auth required' };
  }

  var horizon = Math.max(0, Math.min(60, Number(p.days || CELEBRATION_HORIZON_DAYS) || CELEBRATION_HORIZON_DAYS));
  var today = todayInStoreTz_();

  var identity = [];
  try { identity = GXCore.getEmployees() || []; } catch (e) { identity = []; }
  var byId = Object.create(null);
  identity.forEach(function (r) {
    /* THE BUG THIS LINE USED TO BE (fixed 2026-08-29). It read
         if (st === 'inactive' || st === 'terminated' || st === 'false') return;
       — no 'retired', no 'merged'. This is the one endpoint whose output leaves Crew for the
       all-staff kiosk, so the most public surface in the app was announcing birthdays and work
       anniversaries for people who had left, and for merged tombstones that would announce a live
       person a second time. Caught by cross-checking against the Monday digest, which derives its
       list from rosterJoin_ and returned 1 for a week this route claimed 4 for. */
    if (!statusIsLive_(r.status)) return;
    byId[String(r.employee_id || '').trim()] = r;
  });

  var attrs = readAttrs_();
  var out = [];
  /* Who is being SUPPRESSED, not just who is being celebrated. An opt-out only shows its effect
     on one day a year, so without this the only way to confirm the flag is set is to open the
     roster and look — or to wait for the date it is meant to prevent. Names, no dates: the
     caller is already trusted with the celebration names below. */
  var suppressed = [];

  Object.keys(attrs).forEach(function (id) {
    var a = attrs[id];
    var person = byId[id];
    if (!person) return;   // inactive or unknown — don't celebrate someone who left
    if (isTruthyFlag_(a.celebrations_opt_out)) {        // on the roster for access, not for work
      suppressed.push(String(person.full_name || id));
      return;
    }
    var base = {
      name_key: nameToKey_(person.full_name),
      name:     String(person.full_name || ''),
      store:    String(person.home_store || '')
    };

    var bday = normBirthday_(a.birthday);
    if (bday) {
      var bd = daysUntilMonthDay_(bday, today);
      if (bd >= 0 && bd <= horizon) {
        out.push({ name_key: base.name_key, name: base.name, store: base.store,
                   type: 'birthday', when: bd === 0 ? 'today' : 'upcoming', days_away: bd });
      }
    }

    var anniv = normDate_(a.work_anniversary) || normDate_(person.hire_date);
    if (anniv) {
      var parts = anniv.split('-');
      var ad = daysUntilMonthDay_(parts[1] + '-' + parts[2], today);
      if (ad >= 0 && ad <= horizon) {
        // Years being completed on that upcoming date, not years completed today.
        var years = new Date(today.getFullYear(), today.getMonth(), today.getDate() + ad).getFullYear() - Number(parts[0]);
        if (years > 0) {
          out.push({ name_key: base.name_key, name: base.name, store: base.store,
                     type: 'anniversary', when: ad === 0 ? 'today' : 'upcoming', days_away: ad, years: years });
        }
      }
    }
  });

  out.sort(function (x, y) { return x.days_away - y.days_away || x.name.localeCompare(y.name); });
  suppressed.sort();
  return { ok: true, app: 'crew', horizon_days: horizon, today: Utilities.formatDate(today, STORE_TZ, 'yyyy-MM-dd'),
           celebrations: out, opted_out: suppressed };
}
