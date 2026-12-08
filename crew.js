"use strict";
/* ─────────────────────────────────────────────────────────────────────────────
 *  GX Crew — HR / People app (frontend)
 *  App key: crew.  Standalone spoke that FEEDS Leaderboard (perks + celebrations).
 *
 *  This view is the ROSTER: GX Core identity (canonical, read-only here) joined to the
 *  rich HR attributes GX Crew owns — shirt size, birthday, work anniversary.
 *
 *  It is behind a login on purpose. Birthdays are PII, and per CLAUDE.md Crew is a
 *  separate deployment from the all-staff kiosk precisely so this surface stays isolated.
 *  The session comes from GX Core (one credential system for the whole suite); Crew never
 *  handles a password beyond posting it straight to Core's login action.
 * ──────────────────────────────────────────────────────────────────────────── */
(function () {
  var APP = 'crew';
  var GXCORE_URL = 'https://script.google.com/macros/s/AKfycbx9mjeCBbDpxNYaqBv2hyZaO1hpbGG6PZM9AebFdwl0UwkdtRCGSWrH-8ohEtdF1K_6/exec';

  /* Crew's own Apps Script engine (apps-script/Code.gs).
   * Fill this in after the first `clasp deploy` — or, better, set `cfg.crewEngineUrl` in GX Core's
   * kv tab and every deployment picks it up without a code change (the config read below wins). */
  /* THE KNOWN /exec, so a slow config lookup degrades to a WORKING app instead of a dead one.
   *
   * This was empty, and the comment below called the config fetch "a nicety, not a dependency".
   * With an empty fallback it is the opposite: it is the one call the app cannot start without.
   * On 2026-09-01 GX Core cold-started after a deploy, the 6-second lookup timed out, and Crew
   * showed "the engine is not deployed yet" — while the engine was healthy and its URL was sitting
   * correctly in Core config the whole time.
   *
   * Config still WINS when it answers: the deployed URL lives in one place for the suite, and a
   * redeploy that mints a new /exec is fixed there. This is only what to use while waiting. */
  var ENGINE_URL_FALLBACK = 'https://script.google.com/macros/s/AKfycbxco5dVO8mV-KpIKYpPKfjTa1bpSZFjrjVgJfbYjNNnkR3GujP8LtkgiFs0Z124gLPL/exec';

  var TOKEN_KEY = 'gx_crew_token';
  var USER_KEY  = 'gx_crew_user';
  var AVATAR_KEY = 'gx_crew_avatar';
  /* Single-sourced from the ?v=N cache-buster on this script tag -- the same value deploy.sh records,
     so the version in the user menu can never drift from the version that shipped.
     Accepts a bare integer (v26) AND the MAJOR.MINOR form (v1.27) the suite is moving to, so this
     parser is not the thing standing in the way of the switch. The optional group matters: a plain
     \d+ against "1.27" matches "1" and reports v1 -- a version that looks plausible, sorts wrong,
     and collides with a real one. Failing loudly would have been kinder, so do not narrow it back. */
  var APP_VERSION = (function () {
    var m = /[?&]v=(\d+(?:\.\d+)?)/.exec((document.currentScript && document.currentScript.src) || '');
    return m ? 'v' + m[1] : 'dev';
  })();

  var mount = document.getElementById('app');
  var GXCore = window.GXClient(GXCORE_URL);
  var Engine = null;           // built once we know the engine URL
  /* ── Workspace state ────────────────────────────────────────────────────────
   * One roster screen: a permanent people list on the left, and a right pane that is either
   * ONE person's whole record or — when nobody is selected — the queue of everything that needs
   * a decision. The Review and EoM tabs are gone; their content lives in that overview.
   *
   * There is no edit mode. Every control is live and commits on its own, which is why the state
   * below carries no `editMode`, no per-row `openId` and no dirty flag: there is nothing to arm
   * and nothing to forget to press. `dismissed` and `celebrations` are the optimistic overlays
   * that let a resolved question disappear and a checkbox move before the write comes back.
   */
  var state  = { rows: [], canEdit: false, canSeePay: true, shirtSizes: [], roleTitles: [], user: '', role: '', identity: null,
                 stores: {}, storeOrder: {}, storeFilter: {},
                 retiredTotal: 0, q: '',
                 /* 'active' | 'attention' | 'retired'. Replaces the old showRetired + onlyFlagged
                    checkbox pair, which could be combined into readings nobody meant. Entering
                    `retired` triggers the same refetch showRetired used to, once. */
                 scope: 'active', fetchedRetired: false,
                 tab: 'roster',            // 'roster' | 'incentive' — which top-nav tab is showing
                 selected: null,           // employee_id, or null for the overview
                 review: null, reviewCounts: {}, reviewErr: '',
                 eom: undefined,           // undefined = not loaded yet; null = nobody holds it
                 eomHistory: undefined, eomHistoryErr: '',
                 dismissed: {},            // review ids resolved in this session
                 avatarOpen: false, merging: false, retiring: false };


  // ─── tiny DOM helpers ────────────────────────────────────────────────────────
  function el(tag, cls, html) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  /* Also unwinds the workspace shell. Login and the status card render into this same mount, and
     a full-height flex column is the wrong frame for a centered card. */
  function clear() {
    mount.innerHTML = '';
    mount.classList.remove('is-ws');
    document.body.classList.remove('crew-ws');
    ui = null;
  }

  function card(titleHtml, bodyNodes) {
    var c = el('section', 'gx-card');
    if (titleHtml) c.appendChild(el('h1', null, titleHtml));
    (bodyNodes || []).forEach(function (n) { c.appendChild(n); });
    return c;
  }

  function banner(kind, html) {
    var b = el('p', 'crew-banner crew-banner-' + kind, html);
    return b;
  }

  // ─── session ─────────────────────────────────────────────────────────────────
  /* THE SESSION LIVES IN localStorage, SO A SIGN-IN SURVIVES CLOSING THE TAB (Sky, 2026-11-23: "my
     computers are private, 30 days is okay"). It used to live in sessionStorage and die with the
     tab, which meant signing in again every time Crew was reopened. How long a sign-in lasts is GX
     Core's decision, not this file's: there is no client-side expiry here, and a token the server
     refuses still drops to the sign-in form through setSession('', '') in boot().

     MIGRATION: anyone signed in when this shipped holds their token in sessionStorage. On the first
     read, if localStorage has no token but sessionStorage does, all three keys are copied over and
     the sessionStorage copies removed, so nobody is signed out by the change. The removal runs only
     after every copy succeeded. A token already in localStorage always wins. */
  function sessionMigrate_() {
    try {
      if (localStorage.getItem(TOKEN_KEY)) return;
      if (!sessionStorage.getItem(TOKEN_KEY)) return;
      [TOKEN_KEY, USER_KEY, AVATAR_KEY].forEach(function (k) {
        var v = sessionStorage.getItem(k);
        if (v != null) localStorage.setItem(k, v);
      });
      [TOKEN_KEY, USER_KEY, AVATAR_KEY].forEach(function (k) { sessionStorage.removeItem(k); });
    } catch (e) { /* a blocked store costs the carry-over, never the page */ }
  }
  function sessionRead_(k) {
    sessionMigrate_();
    try { return localStorage.getItem(k) || ''; } catch (e) { return ''; }
  }
  function token()      { return sessionRead_(TOKEN_KEY); }

  /* ONE ID PER PERSON-ACTION, NEVER PER ATTEMPT (2026-09-14). A pay write that stalls is not
     canceled when the browser gives up on it — it still runs, possibly minutes later, after
     somebody has acted on the retry that did land. Every attempt of one click therefore carries the
     same `request_id`, and the engine answers a second arrival with the first answer instead of
     applying it again (see payReqId_ in Code.gs).

     Minted by the CALLER, into the params object, before Engine.jsonp is called — gx-client sends
     that same object on every retry, so the id rides all of them with no change to the shared
     client. Minting it inside a retry loop, or per call to a helper that retries, would defeat it. */
  function payRequestId() {
    var c = (typeof window !== 'undefined' && window.crypto) || (typeof crypto !== 'undefined' ? crypto : null);
    if (c && typeof c.randomUUID === 'function') return c.randomUUID().replace(/-/g, '');
    if (c && typeof c.getRandomValues === 'function') {
      var a = new Uint8Array(16); c.getRandomValues(a);
      return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    }
    return (Date.now().toString(36) + Math.random().toString(36).slice(2) +
            Math.random().toString(36).slice(2)).replace(/[^a-z0-9]/g, '').slice(0, 40);
  }

  /* A REPLAYED ANSWER DESCRIBES THE PAST; `r.status` on it is read fresh by the engine. These are
     the words for where a period stands NOW, so an "already done" toast cannot claim a period is
     awaiting approval after it was sent back. */
  function payStatusWords(st) {
    return st === 'approved' ? 'approved' : st === 'pending' ? 'awaiting approval'
         : st === 'draft' ? 'back in preparation' : (st || 'unknown');
  }
  /* The toast for a late retry: what this click did, and — only if it has since moved — where the
     period is now. `expect` is the status this action leaves behind. */
  function payReplayToast(did, r, expect) {
    if (!r.status || r.status === expect) return did + ' (an earlier attempt of this click landed first)';
    return did + ' earlier — the period has since moved on and is now ' + payStatusWords(r.status) +
           '. Nothing was done twice.';
  }
  function setSession(t, u, avatarCfg) {
    try {
      if (t) {
        localStorage.setItem(TOKEN_KEY, t);
        localStorage.setItem(USER_KEY, u || '');
        localStorage.setItem(AVATAR_KEY, avatarCfg ? JSON.stringify(avatarCfg) : '');
      } else {
        /* BOTH stores, each in its own try: a leftover pre-migration copy in sessionStorage would
           otherwise be carried back in by sessionMigrate_() on the next read. */
        try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem(USER_KEY); localStorage.removeItem(AVATAR_KEY); } catch (e) {}
        try { sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(USER_KEY); sessionStorage.removeItem(AVATAR_KEY); } catch (e) {}
        /* SIGNING OUT TAKES THE SAVED ROSTER WITH IT. The token now lives in localStorage on
           purpose (Sky's call, 2026-11-23: his computers are private); signing out is what ends
           it, and the saved roster copy must end with it, or the next person to open Crew here
           would see the staff list before being asked who they are. Cleared here rather than in a
           sign-out handler because every path that drops a session comes through this one call,
           including the expired-token branch in boot(). */
        rosterForgetCopy_();
      }
    } catch (e) {}
  }
  function currentAvatar() {
    try { var raw = sessionRead_(AVATAR_KEY); return raw ? JSON.parse(raw) : null; }
    catch (e) { return null; }
  }

  // ─── engine resolution ───────────────────────────────────────────────────────
  /* Pull the engine URL from GX Core config so the deployed URL lives in one place for the whole
   * suite, falling back to the constant above.
   *
   * MORE PATIENCE THAN THE OTHER LOOKUPS, deliberately. Stores and avatars can arrive late and the
   * page still works; without this one there is no engine and nothing loads at all. Apps Script
   * cold-starts routinely exceed six seconds — measured at 30s+ on 2026-09-01 right after a deploy,
   * which is exactly when someone reloads to see whether the deploy worked. */
  var ENGINE_CACHE_KEY = 'gx_crew_engine_url';

  async function resolveEngine() {
    var url = ENGINE_URL_FALLBACK;
    /* A REMEMBERED URL BEATS A COLD LOOKUP. The engine URL changes only when the engine is
       redeployed to a NEW deployment, which is rare and which config still corrects on the next
       load. Blocking first paint on a call that can take 30-40s cold, to re-learn a value that was
       identical last time, is the wrong trade — so a previously confirmed URL is used immediately
       and config refreshes it in the BACKGROUND. */
    var remembered = '';
    try { remembered = localStorage.getItem(ENGINE_CACHE_KEY) || ''; } catch (e) {}
    if (remembered) {
      Engine = window.GXClient(remembered);
      /* Correct it for next time without making anyone wait for the answer — and WITHOUT RETRIES,
         which is the part that was wrong.

         `retries: 3, timeoutMs: 20000` on a background refresh means that when GX Core is slow —
         the case this whole remembered-URL path exists for — this fires up to four requests over a
         minute, each one queued against the SIX connections a browser will open to
         script.google.com, and each one more work for the hub that is already behind. The user's
         own data is in that same queue. Measured 2026-09-09 with GX Core's heavy routes at 36-90s:
         15 of the page's 22 requests were to GX Core and most were retries of calls that had not
         failed, only not answered yet.

         Nothing here is worth that. It refreshes a value the app ALREADY HAS and is about to use
         either way; if it does not answer, the remembered URL stays correct (it almost always is)
         and the next load asks again. A long patient timeout and no retry is the right shape for
         work nobody is waiting on: one connection, once, and it gets out of the way. */
      GXCore.jsonp('config', { key: 'cfg.crewEngineUrl' }, { retries: 0, timeoutMs: 45000 })
        .then(function (r) {
          if (r && r.ok && r.value && String(r.value) !== remembered) {
            try { localStorage.setItem(ENGINE_CACHE_KEY, String(r.value)); } catch (e) {}
          }
        })
        .catch(function () {});
      return Engine;
    }
    try {
      var r = await GXCore.jsonp('config', { key: 'cfg.crewEngineUrl' }, { retries: 3, timeoutMs: 20000 });
      if (r && r.ok && r.value) url = String(r.value);
    } catch (e) { /* fall back to the constant — see ENGINE_URL_FALLBACK above */ }
    try { if (url) localStorage.setItem(ENGINE_CACHE_KEY, url); } catch (e) {}
    if (!url) return null;
    Engine = window.GXClient(url);
    return Engine;
  }

  /* THE ENGINE, WITHOUT ASKING GX CORE FIRST — the one call that must not queue behind it.
   *
   * resolveEngine() is the right function everywhere else: it asks GX Core for cfg.crewEngineUrl so
   * a redeployed /exec corrects itself across the whole suite. But on a cold cache that lookup is a
   * GX Core call, and sign-in is precisely the call being moved OFF GX Core's shared execution
   * queue. Routing the front door through Core to find out where the front door is would keep the
   * exact wait this change exists to remove.
   *
   * So sign-in uses what is already known — the URL confirmed on a previous load, else the constant
   * — and never blocks. Correctness is not lost, only deferred: boot() runs resolveEngine() the
   * moment the sign-in succeeds, and the remembered-URL path there refreshes cfg.crewEngineUrl in
   * the background. A stale constant would therefore break sign-in and nothing else, and it is
   * checked at deploy: ENGINE_URL_FALLBACK is the versioned deployment gxengine.sh redeploys, so it
   * moves only if somebody mints a NEW deployment — which orphans cfg.crewEngineUrl too, and is the
   * thing gxengine.sh refuses to do. */
  function engineNow() {
    if (Engine) return Engine;
    var url = '';
    try { url = localStorage.getItem(ENGINE_CACHE_KEY) || ''; } catch (e) {}
    Engine = window.GXClient(url || ENGINE_URL_FALLBACK);
    return Engine;
  }

  /* Store display names come from GX Core's registry, so Crew shows "Century" and "Baseline"
     like every other app instead of inventing its own labels from the store_id slug.

     READ FROM GXStores, DO NOT FETCH AGAIN. gx-theme's GXStores.load() already pulls this exact
     registry, caches it in localStorage for six hours and refreshes in the background — and Crew
     calls it in startChrome() on every load. Crew then fetched the SAME rows a second time, with
     no cache, and AWAITED that fetch before the roster could start.

     That second fetch is what broke Mike's load on 2026-09-01. GX Core's /exec went through a bad
     spell — measured 8-32s per call, sometimes answering with Google's 404 HTML page instead of
     data — and the store registry is only labels: it decides whether a group header reads
     "Century" or "bend". Blocking a payroll screen on a cosmetic lookup against the flakiest
     endpoint in the suite is the wrong trade in every weather.

     So this is synchronous now, and it reads whatever GXStores already holds. A first-ever load on
     a cold cache shows slugs for a moment and repaints when the background refresh lands. */
  function adoptStores() {
    if (!window.GXStores) return;
    /* sort_order comes along because the filter pills below render in registry order. Falling
       back to the array index rather than 0 keeps a registry that ever stops sending the column
       in ITS OWN order instead of collapsing every store to a tie. */
    GXStores.all().forEach(function (s, i) {
      if (!s || !s.store_id) return;
      state.stores[s.store_id] = s.display_name || s.store_id;
      state.storeOrder[s.store_id] = (s.sort_order != null && s.sort_order !== '') ? Number(s.sort_order) : i;
    });
  }
  /* `corporate` is not a shop and so is deliberately absent from GX Core's store registry —
     it is where the admin team sits. Label it here rather than showing the raw slug. */
  var PSEUDO_STORES = { corporate: 'Corporate' };
  function storeName(id) {
    return id ? (state.stores[id] || PSEUDO_STORES[id] || id) : '—';
  }

  /* ── Store filter pills ──────────────────────────────────────────────────────────
   * Multi-select. With nothing chosen every store shows; each pill toggles its own store in and
   * out. "All" is the RESET, not a seventh choice — it lights up exactly when the filter is empty,
   * so the row always shows a live state instead of an ambiguous nothing-selected.
   *
   * The pill SET comes from the loaded roster, not from the store registry. Two reasons, and both
   * would be bugs the other way round: a store with nobody in it is not a filter anyone needs, and
   * `corporate` is deliberately ABSENT from the registry (it is not a shop), so a registry-driven
   * row would silently make the admin team unreachable.
   *
   * The COUNT beside each is computed after the search and flagged filters but BEFORE this one, so
   * the numbers stay truthful while you type and do not shift depending on which pill you last
   * pressed. A zero-count pill dims rather than disappearing — a row that reflows under the cursor
   * is how you click the wrong store.
   */
  function storesInRoster(rows) {
    var seen = {}, ids = [];
    (rows || []).forEach(function (r) {
      var id = String(r.store || '');
      if (!(id in seen)) { seen[id] = true; ids.push(id); }
    });
    ids.sort(function (a, b) {
      if (!a) return 1;                       // "no store" is a defect bucket — keep it last
      if (!b) return -1;
      var oa = state.storeOrder[a], ob = state.storeOrder[b];
      if (oa == null && ob == null) return storeName(a).localeCompare(storeName(b));
      if (oa == null) return 1;               // pseudo-stores (corporate) sit after the real shops
      if (ob == null) return -1;
      return oa - ob;
    });
    return ids;
  }

  /* Colors come from GXStores, which paints them from the same registry every other app reads —
     so Center is the same blue here as on the kiosk. Guarded and optional: the shared script loads
     from Pages behind a cache, and a pill row is not worth throwing over a missing swatch. */
  function storeColor(id) {
    try { return (window.GXStores && GXStores.color && GXStores.color(id)) || ''; }
    catch (e) { return ''; }
  }

  function filterByStore(rows) {
    if (!Object.keys(state.storeFilter).length) return rows;
    return rows.filter(function (r) { return !!state.storeFilter[String(r.store || '')]; });
  }

  /* Rebuilding the row drops focus, which for a keyboard user means the pill they just pressed
     stops existing mid-press. Put it back by key rather than by index — the set can reorder. */
  function refocusPill(key) {
    var list = document.querySelectorAll('.crew-pill');
    for (var i = 0; i < list.length; i++) {
      if (list[i].getAttribute('data-store') === key) { list[i].focus(); return; }
    }
  }

  function storePills(matched) {
    var ids = storesInRoster(state.rows);
    if (ids.length < 2) return null;      // one bucket: a filter with a single option is just noise
    var counts = {};
    (matched || []).forEach(function (r) {
      var id = String(r.store || '');
      counts[id] = (counts[id] || 0) + 1;
    });
    var wrap = el('div', 'crew-pills');

    /* No "All" pill any more. It was the reset for a row that had no other way back, and the
       workspace has one: a selected pill toggles itself off. Keeping it would have meant a
       control whose only job is to undo the control beside it. */
    ids.forEach(function (id) {
      var n  = counts[id] || 0;
      var on = !!state.storeFilter[id];
      var b = el('button', 'crew-pill' + (on ? ' is-on' : '') + (n ? '' : ' is-empty'),
        '<span class="crew-pill-dot"></span>' + esc(id ? storeName(id) : 'No store') +
        ' <span class="crew-pill-n">' + n + '</span>');
      b.type = 'button';
      b.setAttribute('data-store', id);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      var c = storeColor(id);
      if (c) b.style.setProperty('--crew-pill-color', c);
      b.addEventListener('click', function () {
        if (state.storeFilter[id]) delete state.storeFilter[id];
        else state.storeFilter[id] = true;
        paintSubnav(); paintRail(); refocusPill(id);
      });
      wrap.appendChild(b);
    });
    return wrap;
  }


  /* ── Avatars ────────────────────────────────────────────────────────────────
   * buildAvatarUrl and the GC hat SVG are lifted VERBATIM from Leaderboard so a face is
   * byte-identical in both apps. Do not "tidy" the parameter rules — each one encodes a
   * DiceBear quirk: `_none` means probability 0 and skip the color, `_gchat` renders
   * shortFlat underneath with our hat overlaid, and hat/winterHat1 take hatColor rather
   * than hairColor. Leaderboard keeps only these render bits; Crew owns the data.
   */
  var GC_HAT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 280.01"><g><g><path d="M86.239,62.287c48.508-3.223,59.204-3.223,107.712,0,2.156,9.668,18.16,23.768,9.425,19.336-13.835-7.019-113.784-7.302-125.645.412-6.37,4.143,6.352-10.08,8.507-19.748Z" fill="#2c302d" stroke="#000" stroke-linejoin="round" stroke-width="4"/><path d="M86.7,67.121c-6.468-46.192,32.82-57.199,53.6-57.199,23.549,0,59.586,11.007,53.119,57.199h-106.718Z" fill="#2c302d" stroke="#000" stroke-linejoin="round" stroke-width="4"/><path d="M140.3,4.3c2.679,0,4.851.598,4.851,3.268s-1.931,2.341-4.61,2.341-5.091.329-5.091-2.341,2.172-3.268,4.851-3.268Z"/></g><path d="M146.709,23.878l.003,4.438c0,1.872-1.514,3.387-3.387,3.387l-.003-6.751c0-.578-.468-1.074-1.074-1.074h-4.02c-.578,0-1.074.496-1.074,1.074l-.029,6.405c0,1.873-1.514,3.387-3.359,3.387h-6.334c-.578,0-1.074.496-1.074,1.074v4.02c0,.606.496,1.074,1.074,1.074h4.998c.579,0,1.074-.468,1.074-1.074v-.22c0-1.983,1.597-3.58,3.58-3.58v4.681c0,1.983-1.597,3.58-3.58,3.58h-7.146c-1.982,0-3.58-1.597-3.58-3.58v-5.755c0-1.982,1.597-3.607,3.58-3.607h7.418s0-.748,0-.748l-.008-6.731c0-1.982,1.625-3.58,3.607-3.58h5.755c1.983,0,3.58,1.597,3.58,3.58ZM133.769,51.891l-.003-4.438c0-1.872,1.514-3.387,3.387-3.387l.003,6.751c0,.578.468,1.074,1.074,1.074h4.02c.578,0,1.074-.496,1.074-1.074l-.008-6.751c1.873,0,3.387,1.515,3.387,3.387l.008,4.438c0,1.982-1.625,3.58-3.607,3.58h-5.755c-1.983,0-3.58-1.597-3.58-3.58ZM157.192,44.365h-10.415c-1.982,0-3.58-1.597-3.58-3.58v-5.755c0-1.982,1.597-3.607,3.58-3.607h10.446c0,1.873-1.515,3.387-3.387,3.387h-5.985c-.578,0-1.074.496-1.074,1.074v4.02c0,.606.496,1.074,1.074,1.074h5.954c1.872,0,3.387,1.515,3.387,3.387Z" fill="#93d500"/></g></svg>';

  /* Null-prototype: a lookup table is not a whitelist. HAT_TOPS[cfg.top] is a gate on stored
     data, and a plain object would answer truthy for 'constructor' or '__proto__'. See the note
     on ROLE_ALIASES in Code.gs — same class of bug, fixed on the map so no call site can reopen it. */
  var HAT_TOPS = Object.assign(Object.create(null), { hat: true, winterHat1: true });

  function buildAvatarUrl(cfg, seed) {
    var params = [];
    params.push('seed=' + encodeURIComponent(seed || 'unknown'));
    var noAccessories = cfg.accessories === '_none';
    var noFacialHair  = cfg.facialHair  === '_none';
    var isGcHat       = cfg.top === '_gchat';
    var noHair        = cfg.top === '_none';
    var isHat         = !!(cfg.top && HAT_TOPS[cfg.top]);
    Object.keys(cfg).forEach(function (k) {
      var v = cfg[k];
      if (v == null || v === '_none') return;
      if (k === 'seed') return;
      if (k === 'top' && isGcHat) { params.push('top=shortFlat'); return; }
      if (k === 'accessoriesColor' && noAccessories) return;
      if (k === 'facialHairColor'  && noFacialHair)  return;
      if (k === 'hairColor'        && (noHair || isHat)) return;
      if (k === 'hatColor'         && !isHat)         return;
      params.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
    });
    params.push('accessoriesProbability=' + (noAccessories ? '0' : '100'));
    params.push('facialHairProbability='  + (noFacialHair  ? '0' : '100'));
    params.push('topProbability='         + ((noHair && !isGcHat) ? '0' : '100'));
    return 'https://api.dicebear.com/9.x/avataaars/svg?' + params.join('&');
  }

  /* THE OPTION TABLES ARE GONE — gx-theme's GXAvatarPicker owns them now (2026-08-25). It carries
     its own OPTIONS / DEFAULT_CONFIG, and a second copy here would be a second answer to "what can
     an avatar be": add an option in one place and half the suite never offers it.

     ONE ATTRIBUTE WENT WITH THEM AND IS WORTH NAMING: `clothingGraphic`, the design printed on a
     graphic shirt. Crew pinned it because it was the LAST thing the seed still chose — everything
     else in a config is fixed, so once the seed was pinned to employee_number this was the only
     attribute that could still differ between apps, and it did. The shared picker does not offer
     it, so a config re-saved through the picker loses the key and DiceBear picks the design from
     the seed again. Stored configs that still carry it keep rendering it (buildAvatarUrl below
     emits whatever the config holds); only a re-save drops it. Requested back from core-admin —
     it belongs in the shared component, not in a local table that would diverge on day one. */

  function parseCfg(row) {
    if (!row.avatar_config) return null;
    try { return JSON.parse(row.avatar_config); } catch (e) { return null; }
  }
  function initialsOf(name) {
    return String(name || '').trim().split(/\s+/).slice(0, 2)
      .map(function (w) { return w.charAt(0); }).join('').toUpperCase() || '?';
  }
  /* ── How Crew writes a person's name, everywhere it writes one ──────────────────
   * The board, the roster and the till receipt all call employee #22 "Mike". METRC calls him
   * Michael, and METRC is right — it is the legal spelling payroll and the OLCC permit are
   * matched against. Both facts are true at once, so the roster leads with the name people use
   * and keeps the legal one visible beside it rather than choosing.
   *
   * The nickname replaces the FIRST TOKEN only, so middle names and compound surnames survive:
   * "Michael J. Kettler" + Mike -> "Mike J. Kettler", "Mary Van Der Berg" + Molly ->
   * "Molly Van Der Berg". Slicing from the first space keeps the original spacing too.
   *
   * NOTHING HERE IS EVER WRITTEN BACK. displayName is a rendering, assembled from two stored
   * fields; `full_name` and `preferred_name` are edited separately in the field grid, and the
   * header that shows this is deliberately not an input. Saving a display name would put "Mike"
   * into the legal-name column, which is the precise mistake the Dutchie->identity seed already
   * made once. */
  function displayName(row) {
    var full = String(row.name || '').trim();
    if (!full) return '';
    var nick = nickWithoutSurnameInitial(String(row.preferred_name || '').trim(), full);
    if (!nick) return full;
    var sp = full.indexOf(' ');
    return sp < 0 ? nick : nick + full.slice(sp);
  }
  /* "Zach B" + Babcock reads "Zach Babcock", not "Zach B Babcock" (Sky, 2026-09-15). The initial is
     in the nickname only so the Leaderboard kiosk, which prints the nickname alone, can tell the two
     Zachs apart — so the DATA stays, and a trailing initial is dropped only where the surname beside
     it already says the same thing. An initial that does NOT match the surname is a real part of
     what the person goes by and is kept. Same rule as displayNameOf_ in Code.gs. */
  function nickWithoutSurnameInitial(nick, full) {
    var m = /^(.+?)\s+([A-Za-z])\.?$/.exec(nick);
    if (!m) return nick;
    var parts = String(full || '').trim().split(/\s+/);
    var last = parts.length > 1 ? parts[parts.length - 1] : '';
    return last && last.charAt(0).toLowerCase() === m[2].toLowerCase() ? m[1] : nick;
  }
  /* The legal first name, and only when it is telling you something. A nickname that IS the
     first name ("Michael" preferring "Michael") would render as a green echo of the word beside
     it — visible punctuation carrying no fact. */
  function legalFirst(row) {
    var full = String(row.name || '').trim(), nick = String(row.preferred_name || '').trim();
    if (!full || !nick) return '';
    var first = full.split(/\s+/)[0];
    return first.toLowerCase() === nick.toLowerCase() ? '' : first;
  }

  /* Puck: the rendered avatar, or initials when nobody has picked one. Faces come from an
     external service, so a failed load falls back to initials rather than a broken image. */
  function avatarPuck(row, size) {
    var cfg = parseCfg(row);
    var puck = el('span', 'crew-ava' + (size ? ' is-' + size : ''));
    if (!cfg) {
      puck.classList.add('is-initials');
      puck.textContent = initialsOf(row.name);
      return puck;
    }
    var img = el('img');
    img.src = buildAvatarUrl(cfg, row.avatar_seed || row.employee_id);
    img.alt = '';
    img.addEventListener('error', function () {
      puck.classList.add('is-initials');
      puck.innerHTML = '';
      puck.textContent = initialsOf(row.name);
    });
    puck.appendChild(img);
    if (cfg.top === '_gchat') {
      var hat = el('span', 'crew-ava-hat', GC_HAT_SVG);
      puck.appendChild(hat);
    }
    return puck;
  }

  // ─── views ───────────────────────────────────────────────────────────────────
  function renderLogin(errMsg) {
    clear();
    var form = el('form', 'gx-login-form');
    form.innerHTML =
      '<label class="gx-login-field"><span>Username</span>' +
        '<input class="gx-input" name="user" autocomplete="username" required></label>' +
      '<label class="gx-login-field"><span>Password</span>' +
        '<input class="gx-input" name="pass" type="password" autocomplete="current-password" required></label>' +
      '<button type="submit" class="gx-btn gx-btn-green gx-login-submit">Sign in</button>';
    var msg = el('p', 'gx-login-err');
    if (errMsg) msg.textContent = errMsg;

    form.addEventListener('submit', async function (ev) {
      ev.preventDefault();
      var btn = form.querySelector('button');
      btn.disabled = true; btn.textContent = 'Signing in…';
      msg.textContent = '';
      try {
        /* CREW'S OWN ENGINE, NOT GX CORE (2026-09-03). Same GXCore.login() runs at the far end —
           it is called in-process by the `login` route in Code.gs — so the payload and the rules
           are unchanged. What changes is the QUEUE it waits in: Apps Script serializes per script,
           and GX Core's is shared with the Dutchie pulls, the sales sweeps and the AI digest (42s
           spikes measured the day this moved). Crew's own script has one user on it.

           getJSON, not jsonp: a bounded fetch, per-ATTEMPT AbortController, body read as text and
           parsed so the Drive HTML page reports as a bounce rather than a syntax error. Two retries
           cover the ~6% second-hop flake that Crew's /exec has too — this escapes Core's queue, not
           Apps Script.

           THE RETRIES ARE THE TRANSPORT'S ALONE. A parsed {ok:false} is the server's ANSWER — a
           wrong password — and it resolves on the first attempt. Re-sending a refusal would hammer
           GX Core's login throttle on behalf of someone who simply mistyped. */
        var r = await engineNow().getJSON('login', {
          user: form.user.value.trim(), pass: form.pass.value, app: APP
        }, { retries: 2, timeoutMs: 20000 });
        if (!r || !r.ok) throw new Error((r && r.error) || 'Sign-in failed');
        // r.user is the SLUG ('sky'); r.displayName is the person's name. The chip showed the slug
        // because only r.user was ever stored.
        setSession(r.token, r.displayName || r.user, r.avatarConfig);
        boot();
      } catch (e) {
        msg.textContent = (e && e.message) || 'Sign-in failed';
        btn.disabled = false; btn.textContent = 'Sign in';
      }
    });

    var tabs = document.getElementById('navTabs');  if (tabs) tabs.innerHTML = '';
    var slot = document.getElementById('userSlot'); if (slot) slot.innerHTML = '';
    var wrap = el('div', 'gx-login');
    var cardEl = el('div', 'gx-login-card');
    cardEl.innerHTML =
      '<div class="gx-login-head">' +
        '<img class="gx-login-mark" src="https://greencrosscanna.github.io/greencross-gx-theme/gx-logo.png" alt="Green Cross">' +
        '<div class="gx-login-sub">Crew &middot; HR &amp; People</div>' +
      '</div>';
    cardEl.appendChild(form);
    cardEl.appendChild(msg);
    wrap.appendChild(cardEl);
    mount.appendChild(wrap);
  }

  function renderStatus(html) {
    clear();
    mount.appendChild(card('GX&nbsp;Crew', [el('p', 'gx-muted', html)]));
  }

  /* A LOAD FAILURE IS RETRYABLE, and until 2026-09-01 it was a dead end. GX Core's /exec goes
     through bad spells — slow, and sometimes answering with Google's 404 HTML page — and when one
     caught Mike the screen said "could not load the roster" with nothing to press. The only way
     back was a full page reload, which throws away the session check, the theme and the store
     cache and then spends the same 135-second budget again. This retries just the roster. */
  function renderFailure(html) {
    clear();
    var body = el('p', 'gx-muted', html);
    var again = el('button', 'gx-btn gx-btn-green', 'Try again');
    again.addEventListener('click', function () { again.disabled = true; boot(); });
    var hint = el('p', 'gx-muted crew-hint',
      'GX Core is shared by every app, and it is occasionally slow to wake up. A second attempt ' +
      'usually lands.');
    mount.appendChild(card('GX&nbsp;Crew', [body, again, hint]));
  }

  /* Flags come from the engine so the roster, the UI and any future export share one
     definition of "questionable". A cell clears the moment the underlying value is fixed. */
  function has(row, flag) { return (row.flags || []).indexOf(flag) >= 0; }
  /* Names the gaps a flag stands for, so a status dot's tooltip reads "Missing: wage, OLCC
     permit" instead of repeating the engine's field keys at somebody. Same vocabulary as
     rowFlags_ in Code.gs — add a flag there and it needs a line here or it shows raw. */
  var FLAG_LABEL = { name: 'name', employee_number: 'employee number', hire_date: 'hire date',
    store: 'store', role: 'role', no_account: 'GX account', wage: 'wage', birthday: 'birthday',
    permit: 'OLCC permit', permit_expired: 'expired permit', permit_status: 'not on our METRC licenses' };

  /* RED means damage or a compliance failure — an expired permit, no permit at all, a manager
     who cannot be contacted, a blanked name. GOLD means a record that is merely incomplete.
     The distinction is the whole point of the dot: a roster where everything is red teaches
     people to ignore red. */
  function gapSeverity(row) {
    var gaps = row.flags || [];
    if (!gaps.length) return '';
    var bad = has(row, 'name') || has(row, 'no_account') || has(row, 'permit') ||
              has(row, 'permit_expired') ||
              (row.permit_days_left != null && row.permit_days_left < 0);
    return bad ? 'high' : 'warn';
  }
  function gapTitle(row) {
    return 'Missing: ' + (row.flags || []).map(function (f) { return FLAG_LABEL[f] || f; }).join(', ');
  }

  /* ── New here ─────────────────────────────────────────────────────────────────
   * The gaps that mean a record was never FINISHED, as opposed to merely imperfect. Somebody
   * turning up from a METRC or Dutchie import arrives with a name and a permit and nothing else;
   * these five are what a human still has to supply before the person is set up.
   *
   * Deliberately NOT the full flag list. A ten-year employee missing a shirt size is not a new
   * starter, and putting them in this section would bury the person who actually needs twenty
   * minutes of someone's attention today — which is the entire point of having it.
   */
  /* Which gaps mean a record was never FINISHED, as opposed to merely imperfect. Kept here only
     to NAME them on the card; whether somebody counts as new is the engine's answer, below. */
  var SETUP_FLAGS = ['hire_date', 'wage', 'store', 'role', 'employee_number'];

  /* THE ENGINE DECIDES, and this reads its answer. The rule lived here for an afternoon and had
     to move: the Monday digest renders the same list server-side, and two copies of "who is new"
     would drift the first time either was touched — the same reason `flags` has always been the
     engine's to compute. needsSetup_ in Code.gs is the definition; row.needs_setup is the result.
     Guarded so an older engine, which sends no such field, simply shows an empty section rather
     than throwing. */
  function needsSetup(row) {
    return !row.retired && !!row.needs_setup;
  }
  /* Newest first, and "newest" is the employee NUMBER: they are issued in order of appearance,
     so the highest number is the most recent arrival. Somebody with no number yet is newer
     still — they turned up since the last time numbers were assigned. */
  function byArrival(a, b) {
    var an = parseInt(a.employee_number, 10), bn = parseInt(b.employee_number, 10);
    var ab = isNaN(an), bb = isNaN(bn);
    if (ab && !bb) return -1;
    if (!ab && bb) return 1;
    if (ab && bb)  return byName(a, b);
    return bn - an;
  }

  /* ACTIVE staff with no shirt size on file, grouped by store (the pill order). Same population as
     the swag-size publish in Code.gs: not retired. A saved copy keeps shirt_size, so this is safe
     to read before the live response lands. Shirt size is not pay, so no can_see_pay gate. */
  function noShirtGroups(rows) {
    return gapGroups(rows, function (r) { return !String(r.shirt_size || '').trim(); });
  }
  /* Active staff with no badge recorded, same shape. */
  function noBadgeGroups(rows) {
    return gapGroups(rows, function (r) { return !r.badge_issued; });
  }
  /* ── Badge labels ─────────────────────────────────────────────────────────────────────────────
   * Sky prints the badge by hand: Brother P-Touch Editor reads a one-column CSV per template.
   *   FRONT  header `FRONT`, then one row per person: the friendly name, upper case (18mm tape).
   *   BACK   header `BACK`, then FOUR rows per person, in this order: legal name, permit number,
   *          issue date, expiry date (3.5mm tape, one strip each). Dates are M/D/YY.
   * Both files are UTF-8 with a BOM and CRLF line ends and no final newline — byte-for-byte the shape
   * of BadgeFront.csv / BadgeBack.csv in the badge folder, which is what his templates are linked to.
   *
   * Built in the browser from the roster the screen already holds, so a permit number never goes to
   * a server, a URL or a log on its way into a file. A person with anything missing from the BACK is
   * LEFT OUT of the back file and named — four strips with a blank among them would print a badge
   * that looks finished and is not, and the strips are positional. */
  function badgeDay(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
    return m ? (Number(m[2]) + '/' + Number(m[3]) + '/' + m[1].slice(2)) : '';
  }
  /* The friendly name: the nickname (minus a trailing surname initial) else the legal first name. */
  function badgeFrontName(row) {
    var full = String(row.name || '').trim();
    var nick = nickWithoutSurnameInitial(String(row.preferred_name || '').trim(), full);
    return (nick || full.split(/\s+/)[0] || '').toUpperCase();
  }
  /* Everything printed on one person's badge, and what is missing. The legal name is METRC's
     spelling when METRC lists them (the permit is METRC's), else Crew's. */
  function badgeFor(row) {
    var legal = String(row.metrc_legal_name || row.name || '').trim();
    var b = { front: badgeFrontName(row), name: legal.toUpperCase(),
              permit: String(row.permit_number || '').trim().toUpperCase(),
              issued: badgeDay(row.permit_granted), expires: badgeDay(row.permit_expires),
              missing: [], nameFromMetrc: !!row.metrc_legal_name };
    if (!b.front) b.missing.push('name');
    if (!b.name) b.missing.push('legal name');
    if (!b.permit) b.missing.push('permit number');
    if (!b.issued) b.missing.push('permit issue date');
    if (!b.expires) b.missing.push('permit expiry date');
    b.frontOk = !!b.front;
    b.backOk = !!(b.name && b.permit && b.issued && b.expires);
    return b;
  }
  function badgeCsvCell(v) {
    v = String(v);
    return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }
  function badgeCsv(header, values) {
    return '﻿' + [header].concat(values.map(badgeCsvCell)).join('\r\n');
  }
  /* '' when there is nobody to print — the caller says so instead of handing over an empty file. */
  function badgeFrontCsv(rows) {
    var v = [];
    (rows || []).forEach(function (r) { var b = badgeFor(r); if (b.frontOk) v.push(b.front); });
    /* P-Touch Editor will not import a database with only one record (Sky, 2026-11-13), so a
       single name gets a second row holding one space. It prints as a blank label, if at all. */
    if (v.length === 1) v.push(' ');
    return v.length ? badgeCsv('FRONT', v) : '';
  }
  function badgeBackCsv(rows) {
    var v = [];
    (rows || []).forEach(function (r) {
      var b = badgeFor(r);
      if (b.backOk) v.push(b.name, b.permit, b.issued, b.expires);
    });
    return v.length ? badgeCsv('BACK', v) : '';
  }
  function badgeLeftOut(rows) {
    return (rows || []).filter(function (r) { return !badgeFor(r).backOk; });
  }
  /* Active people with a pending badge request, oldest first. */
  function pendingBadges(rows) {
    return (rows || []).filter(function (r) { return !r.retired && r.badge_request; })
      .sort(function (a, b) { return String(a.badge_request.on).localeCompare(String(b.badge_request.on)); });
  }
  function downloadCsv(filename, text) {
    var blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 1500);
  }

  function gapGroups(rows, isGap) {
    var gap = (rows || []).filter(function (r) { return !r.retired && isGap(r); });
    return storesInRoster(gap).map(function (sid) {
      return { store: sid, rows: gap.filter(function (r) { return (r.store || '') === sid; }).sort(byName) };
    });
  }

  /* Alphabetical within a store group, on the name the list actually SHOWS. Sorting on the legal
     name instead would file Rebeka Perez under R while the row in front of you reads "Bekah
     Perez" — an alphabetical list you cannot scan alphabetically is worse than an unsorted one.
     Blanks always sink, the rule the old sortRows applied to every column: a record with no name
     is the absence of a value, not the smallest one, and letting it ride the top buries the rows
     you actually came to compare. */
  function byName(a, b) {
    var as = displayName(a), bs = displayName(b);
    if (!as && bs) return 1;
    if (as && !bs) return -1;
    return as.localeCompare(bs);
  }


  /* ── Review queue ──────────────────────────────────────────────────────────
     Cross-source disagreements, surfaced for a human. Nothing here has been applied;
     every item is a question with three honest answers — take the proposed value, keep
     what we have, or it is not a problem. All three are recorded, because "I looked and
     it is fine" has to silence an item as firmly as a correction does. */
  var KIND_LABEL = {
    duplicate:           'Possible duplicate',
    retired_with_access: 'Retired, still has access',
    missing_permit:      'No OLCC permit on file',
    permit_expired:      'Permit expired',
    permit_expiring:     'Permit expiring',
    missing_field:       'Missing data',
    name_spelling:       'Name spelling differs',
    role:                'Role differs',
    new_hire:            'In Dutchie, not on the roster',
    metrc_unknown:       'On our METRC license, not on the roster',
    metrc_permit:        'Permit number found in METRC',
    metrc_unchecked:     'METRC not checked'
  };

  /* Tabs live in the shared header (#navTabs), not in the page body, so Crew matches every other app.
     Review and EoM are no longer tabs — their content is the roster's overview pane, shown whenever
     nobody is selected, so a disagreement is answered next to the record it is about rather than on
     a screen of its own. That leaves Roster as Crew's only view today; Incentive and Payroll are
     routes the engine still has commented out, and each becomes one more entry here when it lands.
     Returns null: callers no longer insert a nav node into the main column. */
  function navBar() {
    var nav = document.getElementById('navTabs');
    if (!nav) return null;
    nav.innerHTML = '';
    /* No Incentive tab for an account the engine refuses pay to (`can_see_pay === false` on the
       roster). An older engine sends no such field, and the tab shows as it always did. */
    var payOk = state.canSeePay !== false;
    if (!payOk && state.tab === 'incentive') state.tab = 'roster';
    [['roster', 'Roster'], ['incentive', 'Incentive']].filter(function (t) {
      return payOk || t[0] !== 'incentive';
    }).forEach(function (t) {
      var b = el('button', 'gx-topnav-tab' + (state.tab === t[0] ? ' is-active' : ''), t[1]);
      b.type = 'button';
      b.addEventListener('click', function () {
        if (state.tab === t[0]) {
          /* Clicking the tab you are already on is the roster's "back to overview" gesture, and
             it stays that — the attention chip that used to do it was removed on 2026-08-25. */
          if (t[0] === 'roster') { state.selected = null; paintSubnav(); paintPane(); }
          return;
        }
        state.tab = t[0];
        navBar(); paintTab();
      });
      nav.appendChild(b);
    });
    return null;
  }

  /* User chip: avatar + name, matching Leaderboard. Settings / version / sign-out live in its menu
     rather than as separate header buttons. gx-topnav.js owns the open/close behavior. */
  function currentUser() { return sessionRead_(USER_KEY); }

  function renderUserChip() {
    var slot = document.getElementById('userSlot');
    if (!slot) return;
    var name = currentUser();
    if (!token() || !name) { slot.innerHTML = ''; return; }
    // Real avatar when the roster has one; GXAvatar owns the DiceBear rules.
    var ava = window.GXAvatar ? GXAvatar.chip(currentAvatar(), name) : null;
    // Menu built from CONFIG by the shared component, so it matches every other app and gaining an
    // item later is one entry here rather than new markup.
    // Guarded: the shared scripts come from Pages with a 10-minute cache, so there is always a
    // window where this app has shipped and the shared layer it calls has not arrived yet. An
    // unguarded call throws inside boot() and takes the WHOLE app down over a header detail.
    if (!window.GXTopNav || !GXTopNav.renderUser) { slot.innerHTML = ''; return; }
    if (window.GXChangelog) {
      GXChangelog.init({ app: 'crew', title: 'GX Crew', version: APP_VERSION });
    }
    GXTopNav.renderUser(slot, {
      name: name,
      role: 'Crew',
      avatar: ava,
      items: [
        { action: 'version', label: 'Version', value: APP_VERSION },
        { action: 'logout',  label: 'Sign out', danger: true }
      ]
    });
  }

  /* ── Bug reporter ────────────────────────────────────────────────────────────────
   * gx-theme's shared reporter owns the button, the modal and the state snapshot. Crew supplies
   * only the three things it cannot know: how this app talks to its own engine, who is signed in,
   * and what the user was looking at.
   *
   * Guarded and idempotent like renderUserChip, and for the same reason: the shared scripts come
   * from Pages behind a ~10-minute cache, so there is always a window where this app has shipped
   * and the layer it calls has not arrived. Called from both boot and render so a late arrival
   * still gets wired instead of being missed forever by a single early attempt.
   *
   * WHAT DELIBERATELY DOES NOT GO IN THE SNAPSHOT: the search box contents. `bug_reports` is a
   * SHARED table rendered in the Command Center cockpit, and Crew is the app that holds the PII —
   * a report reading "searched: Rebeka Perez" moves an employee's name into a log that exists for
   * every app. `searchActive` carries the only part that helps reproduce a bug (a filter was on)
   * and none of the part that should not leave here.
   */
  var bugWired = false;
  function initBugReport() {
    if (bugWired || !window.GXBugReport || !GXBugReport.init || !Engine) return;
    GXBugReport.init({
      app:    'crew',
      action: 'bugreport',      // must match the engine's route_ case
      version:  function () { return APP_VERSION; },
      reporter: function () { return state.user || currentUser(); },
      context:  function () {
        var picked = Object.keys(state.storeFilter);
        return {
          /* Which PANE, not which person. The selected employee_id would name an employee in a
             log every app in the suite can read, which is exactly what this snapshot exists to
             avoid — and 'person' plus the scope reproduces the bug just as well. */
          view:         state.selected ? 'person' : 'overview',
          stores:       picked.length ? picked.join(',') : 'all',
          scope:        state.scope,
          searchActive: state.q ? 'yes' : ''
        };
      },
      // Screenshot upload. Separate from `submit` because the image cannot ride the report payload
      // — several apps in the suite submit through a GET query string, which a ~273KB base64 would
      // not survive. Still no second auth path: the shared uploader is handed THIS app's token.
      uploadShot: GXBugReport.gxCoreUploader(GXCORE_URL, token),
      submit: function (payload) {
        // Crew's own authenticated path, which is the point of `submit` being a function: the shared
        // script never handles a token, so there is no second auth path to keep correct.
        var params = { token: token(), tab: state.selected ? 'person' : 'overview' };
        Object.keys(payload).forEach(function (k) { if (k !== 'action') params[k] = payload[k]; });
        return Engine.jsonp(payload.action, params, { timeoutMs: 20000, retries: 1 });
      }
    });
    // Stale-build toast. Same auth check as the reporter above: no point prompting a reload
    // behind a login overlay that covers the toast anyway.
    GXUpdateCheck.init({
      app:      'crew',
      gxcore:   GXCORE_URL,
      version:  function () { return APP_VERSION; },
      isAuthed: function () { try{return !!token();}catch(e){return false;} },
    });
    bugWired = true;
  }

  /* The queue is loaded in the BACKGROUND, never in front of the roster. It is a second slow
     read against the same two sheets, and the old Review tab made you wait for it before showing
     anything; now it fills the overview in place once it arrives. A failure is recorded rather
     than thrown — the roster is still usable without it, and the overview says so. */
  async function loadReview() {
    try {
      var r = await Engine.jsonp('review', { token: token() }, { timeoutMs: 45000, retries: 1 });
      if (!r || !r.ok) throw new Error((r && r.error) || 'Review load failed');
      state.review = r.items || [];
      state.reviewCounts = r.counts || {};
      state.reviewErr = '';
    } catch (e) {
      state.review = state.review || [];
      state.reviewErr = (e && e.message) || 'could not load the review queue';
    }
    if (mount.classList.contains('is-ws')) { paintPane(); }
  }

  /* Every open question, minus the ones resolved in this session. Optimistic removal: a resolved
     card disappears the moment the write succeeds rather than after a full reload, because the
     count going down is the feedback that says the queue is finite. */
  function openItems() {
    return (state.review || []).filter(function (it) { return !state.dismissed[it.id]; });
  }
  function itemsFor(employeeId) {
    return openItems().filter(function (it) { return String(it.employee_id) === String(employeeId); });
  }
  /* The primary action names what accepting will DO, because the three kinds do genuinely
     different things: two write to GX Core identity, one merges two records, and the rest only
     record that a human handled something this app cannot action (renewing a permit, revoking
     METRC access). "Apply" on all four would promise a write that never happens. */
  function ctaFor(kind) {
    return kind === 'duplicate'     ? 'Merge them'
         : kind === 'name_spelling' ? 'Apply METRC spelling'
         : kind === 'role'          ? 'Apply Leaderboard role'
         : kind === 'new_hire'      ? 'Add to the roster'
         : kind === 'metrc_permit'  ? 'Record this permit'
         : 'Mark handled';
  }

  /* Records one of the three honest answers. All of them are written: "I looked and it is fine"
     has to silence an item as firmly as a correction does, or the queue never empties. */
  async function resolveItem(it, choice, node, btns, until) {
    btns.forEach(function (b) { b.disabled = true; });
    try {
      var q = { token: token(), id: it.id, choice: choice };
      if (choice === 'snooze') q.until = until;
      var r = await Engine.jsonp('review_resolve', q, { timeoutMs: 45000, retries: 2 });
      if (!r || !r.ok) throw new Error((r && r.error) || 'Failed');
      state.dismissed[it.id] = true;
      state.reviewCounts[it.severity] = Math.max(0, (state.reviewCounts[it.severity] || 1) - 1);
      if (node && node.parentNode) node.parentNode.removeChild(node);
      toast(choice === 'accept' ? ('✓ ' + (r.applied || ctaFor(it.kind)))
            : choice === 'keep' ? '✓ Kept the current value'
            : choice === 'snooze' ? ('✓ Snoozed until ' + (r.until || until) + ' — it comes back on its own')
            : '✓ Recorded as not a problem');
      /* Accepting a name, a role or a merge CHANGES the roster, so the rows in hand are stale.
         Refetch quietly rather than patching a guess into them. */
      if (choice === 'accept' && ['duplicate', 'name_spelling', 'role', 'new_hire', 'metrc_permit'].indexOf(it.kind) >= 0) {
        if (it.kind === 'duplicate' && String(state.selected) === String(it.merge_from)) {
          state.selected = it.employee_id;      // the record they were reading no longer exists
        }
        boot(true);
      } else { paintSubnav(); paintPane(); }
    } catch (e) {
      btns.forEach(function (b) { b.disabled = false; });
      toast((e && e.message) || 'Failed', true);
    }
  }

  /* Snooze (Mike's request, 2026-12-07): hide a note until a day, then it comes back by itself —
     "this permit has 90 days, remind me in 30." A preset list plus "Pick a date…", which swaps in
     a date input. The engine refuses today-or-earlier and anything over a year; min/max here say
     the same up front. Pushed onto `btns` so it is disabled with the others while a choice saves. */
  function snoozeDay(n) {
    var t = laToday();
    if (!t) return '';
    var p = t.split('-');
    return new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n)).toISOString().slice(0, 10);
  }
  function snoozeControl(it, node, btns) {
    var wrap = el('span', 'crew-snooze');
    var sel = el('select', 'crew-btn crew-snooze-sel');
    sel.setAttribute('aria-label', 'Snooze this note');
    [['', 'Snooze…'], ['7', '1 week'], ['30', '30 days'], ['60', '60 days'], ['pick', 'Pick a date…']]
      .forEach(function (o) { var op = el('option', null, esc(o[1])); op.value = o[0]; sel.appendChild(op); });
    var day = el('input', 'crew-btn crew-snooze-day');
    day.type = 'date'; day.style.display = 'none';
    day.setAttribute('aria-label', 'Snooze until');
    day.min = snoozeDay(1); day.max = snoozeDay(365);
    sel.addEventListener('change', function () {
      if (sel.value === 'pick') { sel.style.display = 'none'; day.style.display = ''; day.focus(); return; }
      if (sel.value) resolveItem(it, 'snooze', node, btns, snoozeDay(Number(sel.value)));
    });
    day.addEventListener('change', function () {
      if (day.value) resolveItem(it, 'snooze', node, btns, day.value);
    });
    btns.push(sel, day);
    wrap.appendChild(sel); wrap.appendChild(day);
    return wrap;
  }

  /* ── Employee of the Month ─────────────────────────────────────────────────────────────────────
     An HR call, so it lives here rather than in Leaderboard, which only RENDERS the badge on the
     kiosk. Moved out of Leaderboard's Settings along with nicknames, avatars and job titles.

     Stored in GX Core as `cfg.eom`, keyed on employee_id — never on a name. Leaderboard used to key
     it on a name-derived string, so renaming somebody silently dropped the star off the board. Same
     flaw we already fixed for avatar seeds by pinning them to employee_number.

     Writes go to GX Core directly with the signed-in user's token; Core checks the crew grant and
     that the id belongs to a live employee. Crew deliberately holds no deploy secret. */

  async function loadEom() {
    state.eom = null;
    try {
      var r = await GXCore.jsonp('config', { key: 'cfg.eom' }, { retries: 1, timeoutMs: 8000 });
      var raw = r && r.value;
      if (raw) {
        var v = (typeof raw === 'object') ? raw : JSON.parse(raw);
        state.eom = (v && v.employee_id) ? String(v.employee_id) : null;
      }
    } catch (e) { state.eom = null; }
    if (mount.classList.contains('is-ws')) { paintRail(); paintPane(); }
    loadEomHistory();
  }

  /* The log is a SECOND request on purpose, not folded into the one above: picking somebody is
     the whole point of this tab, and it must not wait on history to render. The engine reads
     cfg.eom back itself and appends what it finds, so this call is also what records a pick —
     the browser never tells it who holds the award. */
  async function loadEomHistory() {
    try {
      var r = await Engine.jsonp('eom_history', { token: token() }, { timeoutMs: 20000, retries: 1 });
      state.eomHistory = (r && r.ok && r.history) ? r.history : [];
      state.eomHistoryErr = (r && r.ok) ? '' : ((r && r.error) || 'could not load the history');
    } catch (e) {
      state.eomHistory = [];
      state.eomHistoryErr = (e && e.message) || 'could not load the history';
    }
    if (mount.classList.contains('is-ws') && !state.selected) paintPane();
  }

  async function setEom(employeeId, label) {
    var prev = state.eom;
    state.eom = employeeId || null;            // optimistic: the star has already moved
    paintRail(); paintPane();
    try {
      var r = await GXCore.jsonp('set_eom',
        { token: token(), employee_id: employeeId || '' }, { retries: 1, timeoutMs: 12000 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'Save failed');
      toast(employeeId ? ('★ Employee of the Month · ' + label) : '★ Employee of the Month cleared');
      // Only now, once Core holds the new value — the engine logs what it READS, so asking any
      // earlier would just record the reign that is being replaced.
      state.eomHistory = undefined;
      loadEomHistory();
    } catch (e) {
      state.eom = prev;                        // put it back rather than lie about what is stored
      paintRail(); paintPane();
      toast((e && e.message) || 'Could not save', true);
    }
  }

  /* Bare month and year. A reign is a month-scale thing, so a day and a clock time would be
     false precision — and the one date we cannot know exactly is a cleared award's, which the
     engine can only stamp when it first noticed. */
  var MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  /* Read the YEAR and MONTH straight off the string. `new Date('2026-08-01')` parses as UTC
     midnight and getMonth() answers in LOCAL time, so west of Greenwich every reign that began
     on the 1st was reported a month early — the log read "Jul 2026 — present" for a pick made in
     August. Same class of bug the suite's dates-are-TEXT rule exists to prevent, and there is no
     conversion to get right here: the engine writes an ISO string and we want two fields of it. */
  function eomMonth(iso) {
    var m = /^(\d{4})-(\d{2})/.exec(String(iso || ''));
    if (!m) return '—';
    var mi = Number(m[2]) - 1;
    if (mi < 0 || mi > 11) return '—';
    return MONTHS[mi] + ' ' + m[1];
  }
  /* THE MONTH THEY WERE NAMED FOR, and nothing else (Sky, 2026-09-08: "just show the Month Year
     in roster page, not the range").

     It used to read "Aug 2026 — present" while a reign ran, and "Mar 2026 – Apr 2026" where a pick
     had not been changed promptly. Both describe how long somebody HELD the star, which is a fact
     about when the next pick happened rather than about the award — and Employee of the Month is a
     monthly award, so the month it was given for is the whole answer. A second month appearing in
     the row only ever meant "nobody got round to picking in April", which is not something the log
     of who won should be reporting as if it were part of the honor.

     `ended_at` is untouched and still recorded; it is simply not what this line is for. Renamed
     from eomSpan, because a function called span that returns one month is a name that lies. */
  function eomWhen(h) {
    return eomMonth(h.started_at);
  }

  /* The reign log. The face comes from the roster where they are still on it, but the NAME comes
     from the log: someone since renamed or retired held it under the name they held it under, and
     quietly restating the present would not be a record of the past. */
  /* The reign log writes a person the way every other surface does — nickname + surname — by
     looking them up on the roster, exactly as the holder card directly above it already did. The
     two sitting next to each other saying "Mike Kettler" and "Michael Kettler" was the giveaway.
     
     The log's OWN stored name survives as the fallback, and that half still matters: somebody who
     has left is no longer on the roster to look up, and their name at the time is then the only
     record of who held it. So a current employee reads currently, and a departed one reads as
     they were — rather than the log freezing a spelling we have since corrected. */
  function eomLogName(h) {
    var row = rowById(h.employee_id);
    return row ? displayName(row) : String(h.name || h.employee_id || '');
  }

  /* Fold consecutive entries that are the same person in the same month down to one, keeping the
     EARLIEST — the month is won when it is first given, and a re-pick does not restart it. The
     list arrives newest-first, so the earliest of a run is the LAST of it. `current` is carried
     across the run: if any of the folded rows is the live one, the row that survives is too. */
  function eomFold(rows) {
    var out = [];
    (rows || []).forEach(function (h) {
      var prev = out.length ? out[out.length - 1] : null;
      var sameone = prev &&
        String(prev.employee_id || '') === String(h.employee_id || '') &&
        !!prev.nobody === !!h.nobody &&
        eomMonth(prev.started_at) !== '—' &&
        eomMonth(prev.started_at) === eomMonth(h.started_at);
      if (!sameone) { out.push(h); return; }
      /* Newest-first, so `h` is the older one — it carries the start we want to keep. */
      var merged = {};
      for (var k in prev) if (Object.prototype.hasOwnProperty.call(prev, k)) merged[k] = prev[k];
      merged.started_at = h.started_at;
      merged.current = !!(prev.current || h.current);
      out[out.length - 1] = merged;
    });
    /* A "nobody" in a month somebody WON is not a month nobody held it (Sky, 2026-11-05: two
       "Nobody held it" rows beside real winners). Clearing the star before picking — or after —
       logs a clear stamped when Crew noticed it, which lands in the same month as the pick. The
       award was given that month, so the clear is a step in the picking, not part of the record.
       Display only: the rows stay on the sheet. A month with NO winner keeps its "nobody". */
    var won = Object.create(null);
    out.forEach(function (h) {
      var m = eomMonth(h.started_at);
      if (!h.nobody && String(h.employee_id || '') && m !== '—') won[m] = true;
    });
    return out.filter(function (h) {
      return !(h.nobody && won[eomMonth(h.started_at)]);
    });
  }

  function eomHistoryNodes() {
    if (state.eomHistory === undefined) return [el('p', 'crew-hint', 'Loading the reign log…')];
    if (state.eomHistoryErr) return [el('p', 'crew-hint', esc(state.eomHistoryErr))];
    if (!state.eomHistory.length) {
      return [el('p', 'crew-hint', 'Nobody has held it yet. Each pick is recorded here from now on.')];
    }
    var list = el('ol', 'crew-eomlog');
    /* ONE ROW PER PERSON PER MONTH. Noah Pinkerton appeared twice under Sep 2026 (Sky,
       2026-09-08): the log appends whenever cfg.eom's `since` changes, so re-picking the same
       person in the same month — the star toggled off and on, or the pick simply made again —
       wrote a second row. The engine no longer creates those, but the tab is APPEND-ONLY and the
       ones already written are still in it, so the screen has to fold them or the fix would only
       apply to months nobody has had yet.

       CONSECUTIVE ONLY, and that is the whole care in it. Noah, then Ayla, then Noah again inside
       one month really is two reigns and stays two rows; what folds is the same name repeating
       with nothing in between. */
    eomFold(state.eomHistory).forEach(function (h) {
      var li = el('li', 'crew-eomlog-row');
      /* A deliberate "nobody" is part of the record, not a gap in it — the same distinction
         Core draws by storing an empty value instead of deleting the key. */
      li.appendChild(el('span', 'crew-eomlog-name' + (h.nobody ? ' is-nobody' : ''),
        h.nobody ? 'Nobody held it' : esc(eomLogName(h))));
      li.appendChild(el('span', 'crew-eomlog-when', esc(eomWhen(h))));
      /* The "set by mike" / "recorded" column is gone (Sky, 2026-09-08). It carried real
         provenance — an observed reign is what GX Core actually held, a backfilled one is
         somebody's memory of a month predating the log — but this is a short list of who won, read
         at a glance, and who typed it is not what anybody comes here for. Both are still on
         `crew_eom_history` (set_by, source), so the record is unchanged; only the column is gone. */
      list.appendChild(li);
    });
    return [list];
  }


  /* ── Toast ────────────────────────────────────────────────────────────────────
     There is no Save button anywhere on this screen, so this is the only thing that says a
     write landed. It NAMES the field — on a pane of twenty live controls "Saved" does not tell
     you which one — and carries an undo where one is possible, because the cost of a live
     control is that a stray keystroke commits. */
  var toastNode = null, toastTimer = null;
  function toast(msg, isErr, undo) {
    if (toastNode && toastNode.parentNode) toastNode.parentNode.removeChild(toastNode);
    clearTimeout(toastTimer);
    toastNode = el('div', 'crew-toast' + (isErr ? ' is-err' : ''));
    toastNode.appendChild(el('span', null, esc(msg)));
    if (undo) {
      var u = el('button', null, 'Undo');
      u.type = 'button';
      u.addEventListener('click', function () {
        u.disabled = true;
        undo();
      });
      toastNode.appendChild(u);
    }
    document.body.appendChild(toastNode);
    // An error stays twice as long: it is the only notice you get, and 1.6s is not enough
    // time to read a validation message you were not expecting.
    toastTimer = setTimeout(function () {
      if (toastNode && toastNode.parentNode) toastNode.parentNode.removeChild(toastNode);
      toastNode = null;
    }, isErr ? 4200 : 1600);
  }


  /* ── Which rows are in play ───────────────────────────────────────────────────
     Three layers, applied in this order and never any other: SCOPE (what kind of record),
     SEARCH (what you typed), STORE (which pills are lit). The store pill counts are taken
     between the second and third, so the numbers stay truthful while you type and do not shift
     depending on which pill you last pressed. */
  function scopedRows() {
    if (state.scope === 'retired') return state.rows.filter(function (r) { return r.retired; });
    var live = state.rows.filter(function (r) { return !r.retired; });
    if (state.scope === 'attention') return live.filter(function (r) { return (r.flags || []).length; });
    return live;
  }
  /* Matches name, nickname, store label, role, employee number AND permit number. The last two
     are why this is a search box and not a name filter: "who is #22" and "whose permit is
     OLCC-151903" are both questions the roster gets asked. */
  function searchRows(rows) {
    var q = state.q.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(function (r) {
      /* displayName is in here as well as its two ingredients, because the list shows "Bekah
         Perez" and neither stored field contains that string — typing what is on the screen has
         to find the row it is printed on. */
      return (r.name + ' ' + (r.preferred_name || '') + ' ' + displayName(r) + ' ' +
              storeName(r.store) + ' ' + r.role + ' ' + r.employee_number + ' ' +
              (r.permit_number || ''))
             .toLowerCase().indexOf(q) >= 0;
    });
  }
  function rowById(id) {
    var hit = state.rows.filter(function (r) { return String(r.employee_id) === String(id); });
    return hit[0] || null;
  }


  /* ── Shell ────────────────────────────────────────────────────────────────────
     Built ONCE per load. Everything after this repaints a slot, never the whole page: the search
     box has to keep focus while you type, and the people list has to keep its scroll position
     when you select somebody halfway down it. */
  var ui = null;

  function renderWorkspace() {
    clear();
    mount.classList.add('is-ws');
    document.body.classList.add('crew-ws');
    navBar();
    renderUserChip();
    initBugReport();

    var subnav = el('div', 'crew-subnav');

    var searchWrap = el('div', 'crew-searchwrap');
    var search = el('input', 'crew-search');
    search.type = 'search';
    search.placeholder = 'Search people, permits, stores…';
    search.value = state.q;
    search.setAttribute('aria-label', 'Search people, permits, stores');
    /* Repaints the pills, the counts and the list — never itself, which is the whole reason the
       shell is built once. Rebuilding this input on every keystroke is what the old roster did,
       and it had to hunt the node down and restore the caret afterwards. */
    search.addEventListener('input', function () {
      state.q = search.value;
      paintPills(); paintRail();
    });
    searchWrap.appendChild(search);
    searchWrap.appendChild(el('span', 'crew-searchico', '⌕'));
    subnav.appendChild(searchWrap);

    var seg = el('div', 'crew-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Which records');
    subnav.appendChild(seg);
    subnav.appendChild(el('span', 'crew-div'));

    var pillsSlot = el('div', 'crew-pills-slot');
    subnav.appendChild(pillsSlot);

    /* The attention chip is gone from here — the overview already opens on its own and states
       the same count in its title and stat tiles, so the chip was a second scoreboard to keep
       agreeing with the first. What it ALSO was, though, is the way back from a person to the
       overview, and that had to survive it: Escape, clicking the open person again, and the
       Roster tab all deselect now. */

    var body = el('div', 'crew-body');
    var rail = el('div', 'crew-rail');
    var pane = el('div', 'crew-pane');
    body.appendChild(rail); body.appendChild(pane);

    mount.appendChild(subnav);
    mount.appendChild(body);

    /* Incentive is a whole-company table read across the row, so it gets the full width rather
       than living in the roster's pane — 340px of people list beside it would push Payroll off
       the screen on a laptop. Its own slot, shown and hidden by paintTab(). */
    var incSlot = el('div', 'crew-inc');
    incSlot.style.display = 'none';
    body.appendChild(incSlot);

    ui = { search: search, seg: seg, pills: pillsSlot, rail: rail, pane: pane,
           inc: incSlot, subnav: subnav };
    paintSubnav(); paintRail(); paintPane();
  }

  /* Escape returns to the overview. It is the keyboard half of "click the open person again",
     and with the chip gone one of the two needed to not be a mouse. Ignored while you are inside
     a control, where Escape means "revert this field" to the browser and to everyone's fingers. */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !state.selected || !ui) return;
    var t = e.target && e.target.tagName;
    if (t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA') return;
    /* One layer at a time. With the avatar builder open, Escape closes THAT — deselecting the
       person out from under it would throw away an unsaved face and drop you two levels in one
       keystroke, when the picker is plainly the thing on screen. Press it again to go back. */
    if (state.avatarOpen) { state.avatarOpen = false; paintPane(); return; }
    state.selected = null; paintRail(); paintPane();
  });

  /* The subnav (search, Active/Gaps/Retired, store pills) filters PEOPLE and means nothing on the
     incentive tab, so it is hidden rather than left there doing nothing to the table below it. */
  function paintTab() {
    if (!ui) return;
    if (state.tab === 'incentive' && state.canSeePay === false) state.tab = 'roster';   // an #incentive link
    var onInc = state.tab === 'incentive';
    ui.subnav.style.display = onInc ? 'none' : '';
    ui.rail.style.display = onInc ? 'none' : '';
    ui.pane.style.display = onInc ? 'none' : '';
    ui.inc.style.display = onInc ? '' : 'none';
    syncDocTitle();                 // leaving incentive puts the tab name back
    if (!onInc) {
      /* Leaving the screen takes its address with it — a reload on the roster must not reopen the
         incentive tab. */
      try {
        if (window.location && /^#incentive/i.test(window.location.hash)) {
          history.replaceState(null, '', window.location.pathname + window.location.search);
        }
      } catch (e) {}
      return;
    }
    /* Fetched once per visit rather than on every tab click: the live period asks Leaderboard for
       a fortnight of transactions, which is slow enough to notice. */
    if (!inc.data && !inc.loading) loadIncentive(inc.pp || '');
    else paintIncentive();
  }

  function paintSubnav() { paintScope(); paintPills(); }

  function paintScope() {
    if (!ui) return;
    ui.seg.innerHTML = '';
    var gaps = state.rows.filter(function (r) { return !r.retired && (r.flags || []).length; }).length;
    [['active', 'Active'],
     ['attention', 'Gaps ' + gaps],
     ['retired', 'Retired' + (state.retiredTotal ? ' ' + state.retiredTotal : '')]
    ].forEach(function (o) {
      var b = el('button', 'crew-seg-btn' + (state.scope === o[0] ? ' is-on' : ''), esc(o[1]));
      b.type = 'button';
      b.setAttribute('aria-pressed', state.scope === o[0] ? 'true' : 'false');
      b.addEventListener('click', function () {
        if (state.scope === o[0]) return;
        state.scope = o[0];
        /* Retired rows are not in hand — the roster read asks for them explicitly, exactly as the
           old "Show retired" checkbox did. Fetch once and keep them; switching back and forth
           should not cost a ten-second read each time. */
        if (o[0] === 'retired' && !state.fetchedRetired) { boot(true); return; }
        paintSubnav(); paintRail();
      });
      ui.seg.appendChild(b);
    });
  }

  function paintPills() {
    if (!ui) return;
    ui.pills.innerHTML = '';
    var row = storePills(searchRows(scopedRows()));
    if (row) ui.pills.appendChild(row);
  }


  /* ── People list (left) ───────────────────────────────────────────────────────
     Grouped by store, alphabetical inside each group, empty groups omitted entirely. The scroll
     position is captured and restored around every repaint: selecting somebody must not move the
     list under the cursor, or the next click lands on whoever slid into that spot. */
  function paintRail() {
    if (!ui) return;
    var keepScroll = ui.rail.scrollTop;
    ui.rail.innerHTML = '';

    if (!state.rows.length) {
      /* A skeleton, not an empty pane. The first roster read is ~10s cold, and an empty column
         where the staff go reads as "nobody works here" rather than "still loading". */
      for (var k = 0; k < 9; k++) ui.rail.appendChild(el('div', 'crew-skel'));
      return;
    }

    var matched = searchRows(scopedRows());
    var rows = filterByStore(matched);
    var ids = storesInRoster(state.rows);
    var shown = 0;

    ids.forEach(function (id) {
      var list = rows.filter(function (r) { return String(r.store || '') === id; }).sort(byName);
      if (!list.length) return;
      shown += list.length;
      var head = el('div', 'crew-group-head');
      var dot = el('span', 'crew-group-dot');
      var c = storeColor(id);
      if (c) dot.style.setProperty('--crew-group-color', c);
      head.appendChild(dot);
      head.appendChild(el('span', 'crew-group-label', esc(id ? storeName(id) : 'No store')));
      head.appendChild(el('span', 'crew-group-n', String(list.length)));
      ui.rail.appendChild(head);
      list.forEach(function (r) { ui.rail.appendChild(personRow(r)); });
    });

    if (!shown) {
      /* Name the filter that is hiding people. "No employees" in front of a 75-person roster
         sent somebody looking for a data problem that was a pressed pill. */
      var why = [];
      if (state.q) why.push('matching “' + esc(state.q) + '”');
      var picked = Object.keys(state.storeFilter);
      if (picked.length) {
        why.push('at ' + picked.map(function (x) {
          return esc(x ? storeName(x) : 'No store'); }).join(' or '));
      }
      if (state.scope === 'attention') why.push('with a gap');
      if (state.scope === 'retired')   why.push('retired');
      ui.rail.appendChild(el('p', 'crew-rail-empty',
        why.length ? 'Nobody ' + why.join(' ') + '.' : 'Nobody in this view.'));
    }
    ui.rail.scrollTop = keepScroll;
  }

  function personRow(r) {
    var sel = String(state.selected) === String(r.employee_id);
    var b = el('button', 'crew-person' + (sel ? ' is-sel' : '') + (r.retired ? ' is-retired' : ''));
    b.type = 'button';
    b.setAttribute('aria-pressed', sel ? 'true' : 'false');
    b.appendChild(avatarPuck(r));

    var txt = el('span', 'crew-person-txt');
    var named = !!String(r.name || '').trim();
    txt.appendChild(el('span', 'crew-person-name' + (named ? '' : ' is-blank'),
      named ? esc(displayName(r)) : '⚠ Record blanked'));
    /* Role only. The legal first name lived here briefly and earned its place on the RECORD, not
       in the list: scanning for somebody you are looking for, "Budtender · “Michael”" is one more
       thing to read past on every row to answer a question nobody is asking at that moment. It is
       still on the header the moment you open them. */
    txt.appendChild(el('span', 'crew-person-meta',
      esc(r.role) + (r.retired && r.retired_on ? ' · Retired ' + esc(r.retired_on) : '')));
    b.appendChild(txt);

    if (state.eom && String(state.eom) === String(r.employee_id)) {
      var star = el('span', 'crew-person-star', '★');
      star.title = 'Employee of the Month';
      b.appendChild(star);
    }
    var sev = gapSeverity(r);
    if (sev) {
      var d = el('span', 'crew-person-dot');
      d.style.background = sev === 'high' ? 'var(--gx-red)' : 'var(--gx-gold)';
      d.title = gapTitle(r);
      b.appendChild(d);
    }

    b.addEventListener('click', function () {
      /* Clicking whoever is already open closes them, which is now one of the two ways back to
         the overview. Toggling the thing you pressed is also what the pressed state promises. */
      state.selected = sel ? null : r.employee_id;
      paintRail(); paintPane();
    });
    return b;
  }


  /* ── Right pane ───────────────────────────────────────────────────────────── */
  var lastPainted = null;
  /* Set by personHeader while a record is on screen, so a nickname or legal-name save can redraw
     that one heading. Cleared on every repaint: a stale closure would write the previous person's
     name into the pane. */
  var repaintName = null;
  /* Same idea for the record's avatar circle: a save has to move the face without repainting the
     pane, because the pane is what the open picker is sitting in. */
  var repaintHeadPuck = null;
  function paintPane() {
    if (!ui) return;
    repaintName = null;
    repaintHeadPuck = null;
    /* The picker binds a click listener to its own root. That root is about to be thrown away with
       the rest of the pane, so let the component take its listener with it. */
    destroyAvatarPicker();
    /* Panels belong to the person you opened them on. Carrying an open avatar picker or a
       half-typed merge search across a selection change would show one person's editor over
       another person's record. */
    if (String(state.selected) !== String(lastPainted)) {
      state.avatarOpen = false; state.merging = false; state.retiring = false; lastPainted = state.selected;
      ui.pane.scrollTop = 0;
    }
    ui.pane.innerHTML = '';
    var row = state.selected ? rowById(state.selected) : null;
    /* The selection can outlive the record — a merge or a retire-then-refetch removes rows. Fall
       back to the overview rather than rendering a person-shaped hole. */
    if (state.selected && !row) state.selected = null;
    if (row) renderPerson(row, ui.pane);
    else renderOverview(ui.pane);
  }


  /* ── Overview: everything that needs a person ─────────────────────────────── */
  function renderOverview(pane) {
    var wrap = el('div', 'crew-ov');

    /* SAY SO WHILE IT IS A SAVED COPY. The roster looks complete — names, stores, roles, gap dots
       are all real — so without this the only visible difference from a live load is five blank
       columns, which is indistinguishable from missing data. Cleared the moment the live response
       lands, which is usually within a few seconds of this painting. */
    if (state.savedCopyAt) {
      var mins = Math.max(0, Math.round((Date.now() - state.savedCopyAt) / 60000));
      wrap.appendChild(banner('warn',
        'Saved copy from ' + (mins < 1 ? 'moments ago' : mins + ' min ago') +
        ' — loading the current roster. Pay and permit details are not saved and are still coming.'));
    }
    if (state.identity && state.identity.note) wrap.appendChild(banner('warn', esc(state.identity.note)));
    if (state.identity && state.identity.error)
      wrap.appendChild(banner('error', 'GX Core identity read failed: ' + esc(state.identity.error)));

    var live     = state.rows.filter(function (r) { return !r.retired; });
    var open     = openItems();
    var expiring = live.filter(function (r) { return r.permit_days_left != null && r.permit_days_left <= 90; }).length;
    var gaps     = live.filter(function (r) { return (r.flags || []).length; }).length;
    var noShirt  = noShirtGroups(live);
    var noShirtN = noShirt.reduce(function (n, g) { return n + g.rows.length; }, 0);
    var noBadge  = noBadgeGroups(live);
    var noBadgeN = noBadge.reduce(function (n, g) { return n + g.rows.length; }, 0);

    wrap.appendChild(el('h1', 'crew-ov-h1', 'Everything that needs a person'));
    wrap.appendChild(el('p', 'crew-ov-sub',
      open.length + ' open question' + (open.length === 1 ? '' : 's') + ' · ' +
      expiring + ' permit' + (expiring === 1 ? '' : 's') + ' inside 90 days · ' +
      gaps + ' record' + (gaps === 1 ? '' : 's') + ' with a gap'));

    var stats = el('div', 'crew-stats');
    [[live.length, 'active people', ''],
     [open.length, 'open questions', open.length ? 'is-warn' : 'is-ok'],
     [expiring, 'permits inside 90 days', expiring ? 'is-bad' : 'is-ok'],
     [gaps, 'records with a gap', gaps ? 'is-warn' : 'is-ok'],
     [noShirtN, 'missing a shirt size', noShirtN ? 'is-warn' : 'is-ok'],
     [noBadgeN, 'missing a badge', noBadgeN ? 'is-warn' : 'is-ok']
    ].forEach(function (t) {
      var c = el('div', 'crew-stat');
      c.appendChild(el('div', 'crew-stat-n' + (t[2] ? ' ' + t[2] : ''), String(t[0])));
      c.appendChild(el('div', 'crew-stat-l', esc(t[1])));
      stats.appendChild(c);
    });
    wrap.appendChild(stats);

    /* FIRST, above the open questions. A cross-source disagreement can wait for someone to think
       about it; a person who started this week and has no wage on file cannot. */
    var fresh = live.filter(needsSetup).sort(byArrival);
    if (fresh.length) {
      var ns = el('div', 'crew-sect');
      ns.style.marginTop = '0';
      ns.appendChild(el('h2', null, 'New here'));
      ns.appendChild(el('span', null, 'arrived, profile not finished'));
      wrap.appendChild(ns);
      fresh.forEach(function (r) { wrap.appendChild(newcomerCard(r)); });
    }

    var sect = el('div', 'crew-sect');
    sect.appendChild(el('h2', null, 'Open questions'));
    sect.appendChild(el('span', null, 'nothing here has been applied'));
    wrap.appendChild(sect);

    if (state.review === null) {
      wrap.appendChild(el('p', 'crew-hint', 'Checking the HR sheet, METRC and Leaderboard for disagreements…'));
    } else if (state.reviewErr) {
      wrap.appendChild(banner('warn', 'Could not load the review queue: ' + esc(state.reviewErr) +
        ' — the roster below is still current.'));
    } else if (!open.length) {
      wrap.appendChild(el('div', 'crew-clear', '✓ Every source agrees. Nothing to review.'));
    } else {
      open.forEach(function (it) { wrap.appendChild(queueCard(it)); });
    }

    badgeRequestsSection(wrap, live);
    gapSection(wrap, 'Missing shirt size', 'for the swag order — click a name to fill it in', noShirt);
    gapSection(wrap, 'Missing badge', 'no printed ID badge recorded — click a name to fill it in', noBadge);

    var esect = el('div', 'crew-sect');
    esect.appendChild(el('h2', null, 'Employee of the Month'));
    esect.appendChild(el('span', null, 'picked here, shown on the kiosk'));
    wrap.appendChild(esect);
    wrap.appendChild(eomCard());
    eomHistoryNodes().forEach(function (n) { wrap.appendChild(n); });

    pane.appendChild(wrap);
  }

  /* One "missing X" list on the overview: a heading, then a card per store naming each person. */
  function gapSection(wrap, title, sub, groups) {
    if (!groups.length) return;
    var sect = el('div', 'crew-sect');
    sect.appendChild(el('h2', null, title));
    sect.appendChild(el('span', null, sub));
    wrap.appendChild(sect);
    groups.forEach(function (g) {
      var box = el('div', 'crew-q crew-new crew-shirtgap');
      box.appendChild(el('span', 'crew-q-kind',
        esc(g.store ? storeName(g.store) : 'no store') + ' · ' + g.rows.length));
      var names = el('div', 'crew-q-detail');
      g.rows.forEach(function (r) {
        var b = el('button', 'crew-btn', esc(displayName(r) || r.employee_id));
        b.type = 'button';
        b.addEventListener('click', function () {
          state.selected = r.employee_id; paintRail(); paintPane();
        });
        names.appendChild(b);
        names.appendChild(document.createTextNode(' '));
      });
      box.appendChild(names);
      wrap.appendChild(box);
    });
  }

  function eomCard() {
    var card = el('div', 'crew-eomcard');
    var holder = state.eom ? rowById(state.eom) : null;
    card.appendChild(avatarPuck(holder || { name: '—' }, 'md'));
    var txt = el('div', 'crew-eomcard-txt');
    txt.appendChild(el('div', 'crew-eomcard-name',
      state.eom === undefined ? 'Loading…' : holder ? esc(displayName(holder)) : 'Nobody'));
    var since = (state.eomHistory || []).filter(function (h) { return h.current && !h.nobody; })[0];
    txt.appendChild(el('div', 'crew-eomcard-sub', holder
      ? esc(holder.role) + ' · ' + esc(storeName(holder.store)) +
        (since ? ' · since ' + esc(eomMonth(since.started_at)) : '')
      : 'Nobody holds it right now'));
    card.appendChild(txt);
    if (holder) {
      var b = el('button', 'crew-btn is-gold', 'Open record');
      b.type = 'button';
      b.addEventListener('click', function () {
        state.selected = holder.employee_id; paintRail(); paintPane();
      });
      card.appendChild(b);
    }
    return card;
  }

  /* One newcomer. Names the missing fields rather than saying "incomplete", because the whole
     value of this row is knowing whether it is two minutes of typing or a conversation. */
  function newcomerCard(r) {
    var box = el('div', 'crew-q crew-new');

    var who = el('button', 'crew-q-who');
    who.type = 'button';
    who.appendChild(avatarPuck(r));
    var txt = el('span', 'crew-q-txt');
    txt.appendChild(el('span', 'crew-q-name', esc(displayName(r) || r.employee_id)));
    txt.appendChild(el('span', 'crew-q-kind',
      esc(r.store ? storeName(r.store) : 'no store') + ' · ' +
      esc(r.role_is_default ? 'no role' : r.role)));
    who.appendChild(txt);
    who.addEventListener('click', function () {
      state.selected = r.employee_id; paintRail(); paintPane();
    });
    box.appendChild(who);

    var missing = SETUP_FLAGS.filter(function (f) { return has(r, f); })
                             .map(function (f) { return FLAG_LABEL[f] || f; });
    box.appendChild(el('span', 'crew-q-detail', 'Still needs ' + esc(missing.join(', ')) + '.'));

    var acts = el('div', 'crew-q-acts');
    var go = el('button', 'crew-btn', 'Open record');
    go.type = 'button';
    go.addEventListener('click', function () {
      state.selected = r.employee_id; paintRail(); paintPane();
    });
    acts.appendChild(go);
    box.appendChild(acts);
    return box;
  }

  /* One open question, on the overview. Severity rides the left edge only — a queue of ten
     bordered entirely in red reads as ten alarms, and then as none. */
  function queueCard(it) {
    var box = el('div', 'crew-q sev-' + (it.severity || 'info'));

    var who = el('button', 'crew-q-who');
    who.type = 'button';
    var row = rowById(it.employee_id);
    /* A new_hire has no record to open yet — that is the whole point of the item. The button
       stays a plain label rather than a control that would select nobody. */
    if (!row) { who.disabled = true; who.style.cursor = 'default'; }
    who.appendChild(avatarPuck(row || { name: it.name, employee_id: it.employee_id }));
    var txt = el('span', 'crew-q-txt');
    /* The person label follows the roster's spelling like everywhere else. Where the LEGAL name
       is the subject — a name_spelling item — the now/proposed chips on the record carry it
       verbatim, so nothing is lost by labeling the card with the name people use. */
    txt.appendChild(el('span', 'crew-q-name',
      esc(row ? displayName(row) : (it.name || it.employee_id))));
    txt.appendChild(el('span', 'crew-q-kind', esc(KIND_LABEL[it.kind] || it.kind)));
    who.appendChild(txt);
    who.addEventListener('click', function () {
      state.selected = it.employee_id; paintRail(); paintPane();
    });
    box.appendChild(who);

    box.appendChild(el('span', 'crew-q-detail', esc(it.detail || '')));

    var acts = el('div', 'crew-q-acts');
    if (state.canEdit) {
      var go = el('button', 'crew-btn is-primary', esc(ctaFor(it.kind)));
      var no = el('button', 'crew-btn', 'Not a problem');
      go.type = 'button'; no.type = 'button';
      var btns = [go, no];
      go.addEventListener('click', function () {
        if (it.kind === 'duplicate' &&
            !confirm('Merge "' + it.merge_from_name + '" into "' + it.name + '"?\n\n' +
                     'Nothing is deleted, and future imports of "' + it.merge_from_name +
                     '" will resolve to ' + it.name + '.')) return;
        resolveItem(it, 'accept', box, btns);
      });
      no.addEventListener('click', function () { resolveItem(it, 'dismiss', box, btns); });
      acts.appendChild(go); acts.appendChild(no);
      acts.appendChild(snoozeControl(it, box, btns));
    } else {
      acts.appendChild(el('span', 'crew-hint', 'read-only'));
    }
    box.appendChild(acts);
    return box;
  }


  /* ── Saving ───────────────────────────────────────────────────────────────────
   * ONE FIELD PER WRITE. The old roster posted five at once behind an Edit-mode toggle; every
   * control here is live, so each commits alone.
   *
   * That is only safe because both engine routes are PATCHES: an absent parameter means "leave
   * this alone" and an empty one means "clear it", and both read-merge-write onto the existing
   * row. Send the whole record instead and gxWrite_ blanks whatever you left out — which is
   * dutchie_employee_id (SPIFF and Leaderboard attribution) and user_id (the email link),
   * neither of which this screen even shows.
   *
   * The two routes are not interchangeable. Identity — name, nickname, store, role, hire date,
   * avatar — lives in GX Core and goes through roster_identity, which also records a rename
   * alias so the old employee_id keeps resolving. Everything else is a Crew attribute and goes
   * through roster_save.
   */
  async function postField(row, route, field, value) {
    var q = { token: token(), employee_id: row.employee_id };
    q[field] = value;
    var r = await Engine.jsonp(route === 'identity' ? 'roster_identity' : 'roster_save',
      q, { timeoutMs: 45000, retries: 2 });
    if (!r || !r.ok) throw new Error((r && r.error) || 'Save failed');
    /* saveIdentity_ answers ok:true with a WARNING when GX Core refused to clear a field, because
       Core reads an empty value as "leave alone". Reporting that as a save would repeat exactly
       the lie the warning exists to prevent. */
    if (r.warning) throw new Error(r.warning);
    return r;
  }

  /* The engine owns the definition of "questionable" (rowFlags_), and this does not second-guess
     it — it adjusts the one flag belonging to the field just written, so the gold border and the
     list's status dot stop lying the moment the value lands. The next roster read replaces
     row.flags wholesale with the engine's answer. */
  function retagFlag(row, flag, missing) {
    var f = (row.flags || []).filter(function (x) { return x !== flag; });
    if (missing) f.push(flag);
    row.flags = f;
  }

  var IDENTITY_PATCH = {
    full_name:      function (row, v) { row.name = v; retagFlag(row, 'name', !v); },
    preferred_name: function (row, v) { row.preferred_name = v; },
    home_store:     function (row, v) { row.store = v; retagFlag(row, 'store', !v); },
    role_title:     function (row, v) {
      row.role = v || 'Budtender'; row.role_is_default = !v; retagFlag(row, 'role', !v);
    },
    hire_date:      function (row, v) { row.hire_date = v; retagFlag(row, 'hire_date', !v); },
    avatar_config:  function (row, v) { row.avatar_config = v; }
  };

  function applySaved(row, route, field, value, res) {
    if (route === 'identity') {
      (IDENTITY_PATCH[field] || function () {})(row, value);
      return;
    }
    // roster_save answers with the whole stored record, so take its normalized values rather
    // than the raw text: "17.50 " comes back "17.50", and "3-7" comes back "03-07".
    var saved = (res && res.saved) || {};
    ['wage', 'shirt_size', 'birthday', 'permit_number', 'permit_expires', 'permit_status']
      .forEach(function (k) { if (saved[k] != null) row[k] = saved[k]; });
    if (saved.celebrations_opt_out != null) row.celebrations_opt_out = !!saved.celebrations_opt_out;
    if (saved.badge_issued != null) row.badge_issued = !!saved.badge_issued;
    if (state.canSeePay !== false) retagFlag(row, 'wage', !row.wage);
    retagFlag(row, 'birthday', !row.birthday);
    retagFlag(row, 'permit', !row.permit_number);
  }

  /* One save, with the undo the live-control trade demands: nothing here is armed, so a stray
     keystroke commits, and the toast is the only place to catch it. Undo re-posts the previous
     value through the same patch — it is a second write, not a rollback, which is the honest
     shape of it when the record has already changed. */
  function saveField(row, route, field, value, label, prev, after) {
    return postField(row, route, field, value)
      .then(function (r) {
        applySaved(row, route, field, value, r);
        var canUndo = prev != null && String(prev) !== String(value) &&
                      !(field === 'full_name' && !String(prev).trim());
        toast('Saved · ' + label, false, canUndo ? function () {
          saveField(row, route, field, prev, label, null, after);
        } : null);
        if (after) after(r);
        paintRail(); paintPills(); paintScope();
      })
      .catch(function (e) {
        toast((e && e.message) || 'Save failed', true);
        if (after) after(null, e);
        throw e;
      });
  }


  /* ── One field, one card ──────────────────────────────────────────────────────
     Text commits on a 600ms pause and again on blur; selects and dates commit the instant they
     change, because there is no half-typed state to wait out. The three fields a careless write
     damages worst — name, store and role — ask once before overwriting a value that is already
     there; the rest just save. */
  var fieldSeq = 0;
  /* Empty (a deliberate clear) or a date with a four-digit year from 1900 on. A date box mid-typing
     reports 0002-…, 0020-…, 0202-… as complete dates; none of those is a day anyone here worked. */
  function plausibleDate(v) {
    if (!v) return true;
    var m = /^(\d{4})-\d{2}-\d{2}$/.exec(String(v));
    return !!m && Number(m[1]) >= 1900;
  }
  function fieldCard(row, o) {
    /* A DIV wrapping a real <label for>, not a <label> wrapping everything. The wage card carries
       its own "Not on payroll" checkbox, and a <label> nested inside a <label> is invalid — the
       parser re-homes it, which broke the layout and, worse, pointed the inner label's clicks at
       the outer card's control. Explicit for/id keeps the association without the nesting. */
    var card = el('div', 'crew-field');
    var id = 'crewf' + (++fieldSeq);
    var lab = el('label', 'crew-field-label', esc(o.label));
    lab.setAttribute('for', id);
    card.appendChild(lab);

    var input;
    if (o.options) {
      input = el('select');
      input.innerHTML = o.options.map(function (op) {
        return '<option value="' + esc(op[0]) + '"' + (String(o.value || '') === String(op[0]) ? ' selected' : '') +
               '>' + esc(op[1]) + '</option>';
      }).join('');
    } else {
      input = el('input');
      input.type = o.type || 'text';
      input.value = o.value || '';
      if (o.placeholder) input.placeholder = o.placeholder;
    }
    if (o.disabled || !state.canEdit) input.disabled = true;
    if (o.title) input.title = o.title;
    input.id = id;
    card.appendChild(input);

    var note = el('span', 'crew-field-note');
    card.appendChild(note);
    if (o.extra) card.appendChild(o.extra(row, function () { paintNote(); }));

    function paintNote() {
      /* A FIELD THE SAVED COPY DELIBERATELY OMITS IS UNKNOWN, NOT EMPTY, and the two must never
         render the same. Wage, birthday, permit number, employee number and swipeclock code are
         stripped before the roster is written to disk, so for the second or two before the live
         load lands, `row.wage` is absent — and every note function below reads an absent value as
         a GAP. Left alone, opening Crew would flash "Not set" against somebody's pay. That is the
         2026-10-03 incident's exact shape: a value that is merely unknown presented as a fact
         about the person. */
      var n = (row._pending || []).indexOf(o.field) >= 0
        ? { text: 'Loading…', kind: '' }
        : o.note(row);
      card.className = 'crew-field' + (n.kind === 'gap' ? ' is-gap' : '');
      note.className = 'crew-field-note' + (n.kind === 'bad' ? ' is-bad' : '');
      note.textContent = n.text;
    }
    paintNote();
    if (o.disabled || !state.canEdit) return card;

    var last = String(o.value == null ? '' : o.value);
    var timer = null;

    function commit() {
      clearTimeout(timer);
      var v = input.value;
      if (input.type !== 'date' && !o.options) v = v.trim();
      /* A DATE BOX FIRES `change` ON EVERY KEYSTROKE THAT FORMS A VALID DATE — and typing a year
         digit by digit passes through 0002, 0020, 0202 on the way to 2024. Committing the first of
         those saved year 0002 and disabled the box, so the rest of the typing went nowhere
         (Poem's hire date landed as 0022-11-26, 2026-11-03). Wait for a real year; the blur
         handler below reverts one that never arrives. */
      if (input.type === 'date' && !plausibleDate(v)) return;
      if (v === last) return;
      var prev = last;
      if (o.confirm && String(prev).trim() &&
          !confirm('Change ' + o.label.toLowerCase() + ' from “' + prev + '” to “' +
                   (v || '— nothing —') + '”?' + (o.confirmNote ? '\n\n' + o.confirmNote : ''))) {
        input.value = prev;
        return;
      }
      last = v;
      input.disabled = true;
      saveField(row, o.route, o.field, v, o.label.toLowerCase(), prev, function (r, err) {
        input.disabled = false;
        if (err) { last = prev; input.value = prev; }
        else if (!o.options) input.value = (o.read ? o.read(row) : v);
        paintNote();
        /* Redraw the heading, never the pane: a text field commits 600ms after you stop typing,
           and repainting the pane there would take the input you are still in with it. */
        if (o.renames && repaintName) repaintName();
      }).catch(function () {});
    }

    if (o.options) input.addEventListener('change', commit);
    else if (input.type === 'date') {
      input.addEventListener('change', commit);
      input.addEventListener('blur', function () {
        if (plausibleDate(input.value)) return;
        input.value = last;
        toast(o.label + ' needs a full four-digit year — nothing was saved', true);
      });
    } else {
      input.addEventListener('input', function () {
        clearTimeout(timer);
        timer = setTimeout(commit, 600);
      });
      input.addEventListener('change', commit);       // blur / Enter beats the timer
    }
    return card;
  }


  /* ── Person record ────────────────────────────────────────────────────────────
     One person's whole record on one screen — what used to be a table row, an inline identity
     panel and two sibling tabs. */
  function renderPerson(row, pane) {
    pane.appendChild(personHeader(row));

    var body = el('div', 'crew-pbody');

    if (state.avatarOpen) body.appendChild(avatarMount(row));

    /* This person's open questions come FIRST, above their own fields: a disagreement should be
       answered where the record is being read, not on a screen you have to remember to visit. */
    itemsFor(row.employee_id).forEach(function (it) { body.appendChild(personQuestion(it, row)); });

    body.appendChild(fieldGrid(row));

    var ps = el('div', 'crew-sect');
    ps.style.marginTop = '0';
    ps.appendChild(el('h2', null, 'OLCC permit'));
    ps.appendChild(el('span', null, 'METRC owns these · read-only here'));
    body.appendChild(ps);
    body.appendChild(permitCard(row));

    var bs = el('div', 'crew-sect');
    bs.appendChild(el('h2', null, 'Staff badge'));
    bs.appendChild(el('span', null, 'request it, preview it, print it'));
    body.appendChild(bs);
    body.appendChild(badgeCard(row));

    var ls = el('div', 'crew-sect');
    ls.appendChild(el('h2', null, 'Links &amp; visibility'));
    body.appendChild(ls);
    body.appendChild(linksCard(row));

    body.appendChild(personFooter(row));
    /* Below the button that opened it, not above — the chooser is what "Merge duplicate…" does
       next, and putting it before the footer made it read as part of the record. */
    if (state.merging && state.canEdit) body.appendChild(mergeBox(row));
    if (state.retiring && state.canEdit && (!row.retired || !row.retired_on)) body.appendChild(retireBox(row));
    pane.appendChild(body);
  }

  function personHeader(row) {
    var head = el('div', 'crew-phead');
    var inner = el('div', 'crew-phead-in');

    /* THE CIRCLE IS THE CONTROL. Sky, 2026-08-25: "if in Crew, you just click on the user Avatar
       circle to pull up the LB version that'd be great." It replaces a text button that sat over
       in the actions row — two affordances for one action, and the noise he was complaining about.

       A real <button>, not a div with a click handler: this is the only way into the avatar editor
       now, so it has to be reachable by Tab and operable by Enter/Space. The title and the pointer
       cursor are load-bearing too — an avatar that silently does nothing on click is worse than no
       affordance at all, and nothing else on this header is clickable. */
    var puckBtn = el('button', 'crew-avabtn');
    puckBtn.type = 'button';
    puckBtn.disabled = !state.canEdit;
    function paintHeadPuck() {
      puckBtn.innerHTML = '';
      puckBtn.appendChild(avatarPuck(row, 'xl'));
      puckBtn.title = !state.canEdit ? 'Avatar — read-only'
        : state.avatarOpen ? 'Close the avatar builder'
        : (parseCfg(row) ? 'Change this avatar' : 'Give them an avatar');
      puckBtn.setAttribute('aria-label', puckBtn.title);
      puckBtn.setAttribute('aria-expanded', state.avatarOpen ? 'true' : 'false');
    }
    paintHeadPuck();
    /* Held for the picker's onSaved, so a new face lands in the circle without repainting the pane
       the picker is mounted in. Cleared by paintPane, like repaintName. */
    repaintHeadPuck = paintHeadPuck;
    puckBtn.addEventListener('click', function () {
      state.avatarOpen = !state.avatarOpen;
      paintPane();
    });
    inner.appendChild(puckBtn);

    var txt = el('div', 'crew-phead-txt');
    var nameRow = el('div', 'crew-pnamerow');

    /* READ-ONLY, and that is the point. This line reads "Mike Kettler" — a nickname joined to a
       legal surname — so it is a rendering of two fields, not either one of them. It used to be
       an input bound to full_name; leaving it that way now would write "Mike" into the column
       METRC and payroll match on, which is exactly how #22 reached the roster misspelled in the
       first place. Legal name and nickname are edited as their own cards in the grid below. */
    var nameEl = el('span', 'crew-pname');
    var legal = el('span', 'crew-pnick');
    function paintName() {
      var named = !!String(row.name || '').trim();
      nameEl.className = 'crew-pname' + (named ? '' : ' is-blank');
      nameEl.textContent = named ? displayName(row) : '⚠ Record blanked';
      var lf = legalFirst(row);
      legal.textContent = lf ? '“' + lf + '”' : '';
      legal.title = lf ? 'Legal first name — METRC and payroll match on this spelling' : '';
    }
    paintName();
    /* Held for the two fields that change what this line says, so saving a nickname repaints the
       heading without repainting the pane out from under the cursor that is still typing in it. */
    repaintName = paintName;
    nameRow.appendChild(nameEl);
    nameRow.appendChild(legal);
    if (row.retired) nameRow.appendChild(el('span', 'crew-tag', row.retired_on ? 'Retired ' + esc(row.retired_on) : 'retired'));
    txt.appendChild(nameRow);

    var meta = el('div', 'crew-pmeta');
    var st = el('span', 'crew-pmeta-store');
    var dot = el('span', 'crew-pmeta-dot');
    var c = storeColor(row.store);
    if (c) dot.style.setProperty('--crew-store-color', c);
    st.appendChild(dot);
    st.appendChild(el('span', null, esc(row.store ? storeName(row.store) : 'No store')));
    meta.appendChild(st);
    [esc(row.role),
     row.time_with_company && row.time_with_company !== '—'
       ? esc(row.time_with_company) + ' with the company' : 'no hire date on file'
    ].forEach(function (t) {
      meta.appendChild(el('span', 'crew-pmeta-sep', '·'));
      meta.appendChild(el('span', null, t));
    });
    meta.appendChild(el('span', 'crew-pmeta-sep', '·'));
    meta.appendChild(el('span', 'crew-pmeta-num', '#' + esc(row.employee_number || '—')));
    txt.appendChild(meta);
    inner.appendChild(txt);

    var acts = el('div', 'crew-pacts');
    var isEom = state.eom && String(state.eom) === String(row.employee_id);
    var eomBtn = el('button', 'crew-btn crew-eomtog' + (isEom ? ' is-on' : ''), '★ EoM');
    eomBtn.type = 'button';
    eomBtn.disabled = !state.canEdit;
    eomBtn.title = isEom ? 'Holds Employee of the Month — click to clear it'
                         : 'Make them Employee of the Month';
    /* Keyed on employee_id, never on a name: Leaderboard used to key this on a name-derived
       string, so renaming somebody silently dropped the star off the board. */
    eomBtn.addEventListener('click', function () {
      setEom(isEom ? '' : String(row.employee_id), row.name);
    });
    acts.appendChild(eomBtn);
    /* The "Avatar" / "Close avatar" button used to live here. It is gone — the circle at the front
       of this header opens the picker now. */
    inner.appendChild(acts);

    head.appendChild(inner);
    return head;
  }

  /* The same card as the overview's, plus the now → proposed chips. They belong here rather than
     there because this is where you can see what the proposal would replace. */
  function personQuestion(it, row) {
    var box = el('div', 'crew-pq sev-' + (it.severity || 'info'));
    var head = el('div', 'crew-pq-head');
    head.appendChild(el('span', 'crew-pq-kind', esc(KIND_LABEL[it.kind] || it.kind)));
    head.appendChild(el('span', 'crew-pq-src', esc(it.source || '')));
    box.appendChild(head);
    box.appendChild(el('p', 'crew-pq-detail', esc(it.detail || '')));

    /* Both halves or neither. A compliance item's "proposed value" is a verb — renew, revoke,
       assign next number — so pairing it against the current expiry date reads as a swap that is
       not on offer, and a lone chip beside a "—" says even less. */
    if (it.current_value && it.proposed_value) {
      var cmp = el('div', 'crew-pq-cmp');
      cmp.appendChild(el('span', 'crew-pq-chip', esc(it.current_value)));
      cmp.appendChild(el('span', 'crew-pq-arrow', '→'));
      cmp.appendChild(el('span', 'crew-pq-chip is-proposed', esc(it.proposed_value)));
      box.appendChild(cmp);
    }

    if (state.canEdit) {
      var acts = el('div', 'crew-pq-acts');
      var go = el('button', 'crew-btn is-primary', esc(ctaFor(it.kind)));
      var no = el('button', 'crew-btn', 'Keep what we have');
      go.type = 'button'; no.type = 'button';
      var btns = [go, no];
      go.addEventListener('click', function () {
        if (it.kind === 'duplicate' &&
            !confirm('Merge "' + it.merge_from_name + '" into "' + it.name + '"?\n\n' +
                     'Nothing is deleted, and future imports of "' + it.merge_from_name +
                     '" will resolve to ' + it.name + '.')) return;
        resolveItem(it, 'accept', box, btns);
      });
      /* "Keep" and "dismiss" are different recorded answers, not two words for closing a card:
         keep says the value we hold is right, dismiss says the question was never a problem. */
      no.addEventListener('click', function () { resolveItem(it, 'keep', box, btns); });
      acts.appendChild(go); acts.appendChild(no);
      acts.appendChild(snoozeControl(it, box, btns));
      box.appendChild(acts);
    }
    return box;
  }

  /* HOW this person is paid, which is what decides whether an empty wage is a gap or a fact.
     Sits ON the wage card rather than in Links & visibility, because it is a statement about this
     field and nowhere else — and because the gold border it clears is what prompts somebody to
     reach for it. A select rather than a checkbox: the first version was "not on payroll", which
     collapsed salaried managers and the owner into one claim, and the salaried ones are very much
     on payroll. */
  var PAY_TYPES = [['hourly', 'Paid hourly'], ['salary', 'Salaried'], ['none', 'Not on payroll']];
  function payTypeControl(row, repaintNote) {
    var wrap = el('div', 'crew-field-toggle');
    var sel = el('select');
    sel.innerHTML = PAY_TYPES.map(function (t) {
      return '<option value="' + t[0] + '"' +
             ((row.pay_type || 'hourly') === t[0] ? ' selected' : '') + '>' + esc(t[1]) + '</option>';
    }).join('');
    sel.disabled = !state.canEdit;
    sel.setAttribute('aria-label', 'How this person is paid');
    var last = row.pay_type || 'hourly';
    sel.addEventListener('change', function () {
      var v = sel.value, prev = last;
      last = v;
      sel.disabled = true;
      saveField(row, 'attr', 'pay_type', v, 'pay basis', prev, function (r, err) {
        sel.disabled = false;
        if (err) { last = prev; sel.value = prev; return; }
        row.pay_type = v;
        row.wage_exempt = v !== 'hourly';
        /* The gap is the engine's to declare, but it cannot re-answer without a reload, and the
           point of the control is that the gold border goes as you change it. */
        retagFlag(row, 'wage', !row.wage_exempt && !row.wage);
        repaintNote();
        paintRail();
      }).catch(function () {});
    });
    wrap.appendChild(sel);
    return wrap;
  }

  function fieldGrid(row) {
    var grid = el('div', 'crew-fields');

    var storeOpts = [['', '— none —']]
      .concat(Object.keys(state.stores).map(function (sid) { return [sid, state.stores[sid]]; }))
      .concat([['corporate', 'Corporate']]);

    /*
     * Role is a closed set of four, so it is picked and never typed. A free-text box is how
     * "Assistant Store Manager" and "Assistant Manager" both ended up in a registry Leaderboard
     * groups by, and neither one is a typo anybody would notice.
     *
     * The one subtlety: a row may already HOLD a title outside the four, put there by an older
     * import. Dropping it from the list would mean opening this pane to fix a birthday and
     * silently re-filing that person as somebody else on the next save. So an off-list value is
     * carried as its own option, selected, and labeled — visible, kept, one click from correct.
     */
    var held = row.role_is_default ? '' : String(row.role || '').trim();
    var offList = held && state.roleTitles.indexOf(held) < 0;
    var roleOpts = [['', '— none — (shows as Budtender)']]
      .concat(state.roleTitles.map(function (t) { return [t, t]; }))
      .concat(offList ? [[held, held + ' — not a standard role']] : []);

    [
      /* Legal name lives HERE rather than in the header, because the header now shows a nickname
         joined to a surname and an input over that would save the wrong string into the column
         payroll and METRC match on. Its own card, next to the nickname, is also where you would
         look to see the two together. */
      { label: 'Legal name', route: 'identity', field: 'full_name', value: row.name,
        placeholder: 'first and last', confirm: true, renames: true,
        confirmNote: 'GX Core records a rename alias, so Leaderboard and SPIFF keep resolving ' +
          'the old key — but this is the spelling payroll and the OLCC permit are matched against.',
        note: function (r) {
          return String(r.name || '').trim()
            ? { text: 'METRC owns this spelling', kind: '' }
            : { text: 'Blanked by a partial write — put it back', kind: 'bad' };
        },
        read: function (r) { return r.name || ''; } },

      /* Beside the legal name, not the nickname: this exists for payroll and METRC, and it is
         deliberately absent from every friendly-name surface — displayName() joins the NICKNAME to
         the surname, and an initial in the middle of "Nate Wydick" would be noise. */
      { label: 'Middle initial', route: 'roster_save', field: 'middle_initial',
        value: row.middle_initial, placeholder: '—', maxlength: 1,
        note: function (r) {
          return r.middle_initial ? { text: 'Used on the payroll export only', kind: '' }
                                  : { text: 'Only if payroll has one', kind: '' };
        },
        read: function (r) { return r.middle_initial || ''; } },

      { label: 'Nickname', route: 'identity', field: 'preferred_name', value: row.preferred_name,
        placeholder: 'shown on the board', renames: true,
        note: function () { return { text: 'What the kiosk and this roster call them', kind: '' }; },
        read: function (r) { return r.preferred_name || ''; } },

      { label: 'Store', route: 'identity', field: 'home_store', value: row.store,
        options: storeOpts, confirm: true,
        note: function (r) { return r.store ? { text: '', kind: '' }
                                            : { text: 'No store on file', kind: 'gap' }; } },

      { label: 'Role', route: 'identity', field: 'role_title', value: held,
        options: roleOpts, confirm: true,
        note: function (r) {
          return has(r, 'no_account')
            ? { text: 'Manager with no GX account', kind: 'bad' }
            : { text: 'One of four titles', kind: '' };
        } },

      { label: 'Hire date', route: 'identity', field: 'hire_date', value: row.hire_date, type: 'date',
        note: function (r) { return r.hire_date
          ? { text: 'Drives tenure and anniversaries', kind: '' }
          : { text: 'Missing — no tenure, no anniversary', kind: 'gap' }; } },

      { label: 'Wage', route: 'attr', field: 'wage', value: row.wage, placeholder: '0.00',
        note: function (r) {
          if (r.pay_type === 'none')   return { text: 'Owner — not on payroll', kind: '' };
          if (r.pay_type === 'salary') return { text: 'Salaried — no hourly rate', kind: '' };
          return r.wage ? { text: 'Hourly rate', kind: '' } : { text: 'Not set', kind: 'gap' };
        },
        read: function (r) { return r.wage || ''; },
        extra: payTypeControl },

      { label: 'Birthday', route: 'attr', field: 'birthday', value: row.birthday, placeholder: 'MM-DD',
        title: 'Month and day only — GX Crew does not store birth years.',
        note: function (r) { return { text: 'Month and day only', kind: r.birthday ? '' : 'gap' }; },
        read: function (r) { return r.birthday || ''; } },

      { label: 'Shirt size', route: 'attr', field: 'shirt_size', value: row.shirt_size,
        options: [['', '—']].concat(state.shirtSizes.map(function (x) { return [x, x]; })),
        note: function () { return { text: '', kind: '' }; } },

      /* Shown, never editable. The number is issued by the system and never reused — typing one
         risks handing a new person a retired employee's history. The engine refuses it outright. */
      { label: 'Employee #', value: row.employee_number || 'auto', disabled: true,
        note: function () { return { text: 'Issued, never reused', kind: '' }; } },

      /* Beside Employee #, because it is the same KIND of thing — a number another system files
         this person under — and next to the one people already know not to type over.
         DELIBERATELY NOT FLAGGED AS A GAP. Every other blank on this grid is something a complete
         record should have; this one is blank for everybody until a timecard export is imported,
         and it fills itself when one is (the import learns the code on a name match). A `gap` here
         would put a red mark on 39 finished records to report that a feature has not been used
         yet, which is the same mistake the permanent `wage` gap made on the salaried. */
      /* A statement, not an inference — see the ATTR_HEADERS comment. It changes how the incentive
         screen treats them (their store rows are merged and booked to Corporate), so it sits with
         the other things that change what a person is measured against, not in Links & visibility. */
      { label: 'Floater', route: 'attr', field: 'is_floater',
        value: row.is_floater ? 'yes' : '', options: [['', 'No'], ['yes', 'Yes']],
        note: function (r) {
          return r.is_floater
            ? { text: 'Shifts across stores — incentive rows merge to Corporate', kind: '' }
            : { text: 'Works one store', kind: '' };
        },
        read: function (r) { return r.is_floater ? 'yes' : ''; } },

      /* Has the printed staff ID badge been handed over? A statement, like Floater. Not a row flag:
         the overview lists who is missing one on its own, so "records with a gap" is unchanged. */
      { label: 'Badge issued', route: 'attr', field: 'badge_issued',
        value: row.badge_issued ? 'yes' : '', options: [['', 'Not yet'], ['yes', 'Yes']],
        note: function (r) {
          return r.badge_issued ? { text: 'Printed staff ID badge handed over', kind: '' }
                                : { text: 'No badge recorded yet', kind: '' };
        },
        read: function (r) { return r.badge_issued ? 'yes' : ''; } },

      { label: 'WorkforceHub code', route: 'attr', field: 'swipeclock_code',
        value: row.swipeclock_code, placeholder: '—',
        note: function (r) {
          return r.swipeclock_code
            ? { text: 'Matches their timecard', kind: '' }
            : { text: 'Learned on the first hours import', kind: '' };
        },
        read: function (r) { return r.swipeclock_code || ''; } }
    ].filter(function (o) {
      /* No wage card for someone the engine says may not see pay — it sent no wage to show, and
         an empty card would read as "Not set" on every person. The engine is what refuses; this
         only keeps the screen from offering a field that cannot be filled. */
      return state.canSeePay !== false || o.field !== 'wage';
    }).forEach(function (o) { grid.appendChild(fieldCard(row, o)); });

    return grid;
  }


  /* ── Badge: request, preview, label files ─────────────────────────────────────────────────────
   * Mike requests; Sky makes it by hand and marks it made (which sets "Badge issued"). The preview
   * is the real artwork with the person's own data laid over it, and anything missing is shown as
   * MISSING in red rather than as a blank that looks finished. */
  async function badgeOp(row, op, kind) {
    var q = { token: token(), employee_id: row.employee_id, op: op };
    if (kind) q.kind = kind;
    var r = await Engine.jsonp('badge_request', q, { timeoutMs: 45000, retries: 2 });
    if (!r || !r.ok) throw new Error((r && r.error) || 'Badge request failed');
    if (r.request) row.badge_request = r.request; else delete row.badge_request;
    if (op === 'done') row.badge_issued = true;
    return r;
  }

  function badgePreview(row) {
    var b = badgeFor(row);
    var wrap = el('div', 'crew-badge-prev');
    function val(txt, cls, top) {
      var s = el('span', 'crew-badge-v ' + (cls || '') + (txt ? '' : ' is-missing'), esc(txt || 'MISSING'));
      s.style.top = top + '%';
      return s;
    }
    var front = el('div', 'crew-badge-card is-front');
    front.setAttribute('role', 'img');
    front.setAttribute('aria-label', 'Badge front: ' + (b.front || 'name missing'));
    var fn = el('span', 'crew-badge-name' + (b.front.length > 9 ? ' is-long' : '') + (b.front ? '' : ' is-missing'),
      esc(b.front || 'MISSING'));
    front.appendChild(fn);
    var back = el('div', 'crew-badge-card is-back');
    back.setAttribute('role', 'img');
    back.setAttribute('aria-label', 'Badge back with permit details');
    back.appendChild(val(b.permit, '', 55.8));
    back.appendChild(val(b.issued, '', 64.9));
    back.appendChild(val(b.expires, '', 74.7));
    back.appendChild(val(b.name, 'is-holder', 83.8));
    [['Front', front], ['Back', back]].forEach(function (p) {
      var col = el('div', 'crew-badge-col');
      col.appendChild(p[1]);
      col.appendChild(el('div', 'crew-badge-cap', p[0] + (p[0] === 'Front' ? ' · 18mm tape' : ' · 3.5mm tape')));
      wrap.appendChild(col);
    });
    return wrap;
  }

  function badgeCard(row) {
    var box = el('div', 'crew-badge');
    var b = badgeFor(row);
    var req = row.badge_request;

    var status = req
      ? 'Requested ' + esc(req.on) + (req.by ? ' by ' + esc(req.by) : '') + ' · ' +
        (req.kind === 'replacement' ? 'replacement' : 'new badge')
      : row.badge_issued ? 'Badge handed over — nothing pending' : 'No badge yet';
    box.appendChild(el('div', 'crew-badge-status' + (req ? ' is-pending' : ''), status));
    box.appendChild(badgePreview(row));

    var miss = b.missing.slice();
    if (state.savedCopyAt) miss = [];     // a saved copy carries no permit details yet — do not cry wolf
    if (miss.length) {
      box.appendChild(el('div', 'crew-badge-miss',
        'Missing: ' + esc(miss.join(', ')) + '. The back label file leaves this person out until it is filled in.'));
    } else if (b.nameFromMetrc) {
      box.appendChild(el('div', 'crew-hint', 'The legal name on the back is METRC’s spelling.'));
    }

    var btns = el('div', 'crew-badge-btns');
    function btn(label, cls, fn) {
      var x = el('button', 'crew-btn' + (cls ? ' ' + cls : ''), esc(label));
      x.type = 'button';
      x.addEventListener('click', function () { fn(x); });
      btns.appendChild(x);
      return x;
    }
    function run(x, op, kind, msg) {
      x.disabled = true;
      badgeOp(row, op, kind).then(function (r) {
        toast(msg + (r && r.mail_error ? ' — ' + r.mail_error : ''));
        paintRail(); paintPane();
      }).catch(function (e) { x.disabled = false; toast((e && e.message) || 'Failed', true); });
    }
    if (state.canEdit) {
      if (!req) {
        var kind = row.badge_issued ? 'replacement' : 'new';
        btn(row.badge_issued ? 'Request replacement badge' : 'Request badge', 'is-primary',
          function (x) { run(x, 'request', kind, 'Badge requested · ' + row.name); });
      } else {
        btn('Mark badge made', 'is-primary', function (x) { run(x, 'done', '', 'Badge marked made · ' + row.name); });
        btn('Withdraw request', '', function (x) { run(x, 'cancel', '', 'Request withdrawn · ' + row.name); });
      }
    }
    var fbtn = btn('Download front CSV', '', function () {
      downloadCsv('BadgeFront.csv', badgeFrontCsv([row]));
    });
    fbtn.disabled = !b.frontOk;
    var bbtn = btn('Download back CSV', '', function () {
      downloadCsv('BadgeBack.csv', badgeBackCsv([row]));
    });
    bbtn.disabled = !b.backOk;
    box.appendChild(btns);
    box.appendChild(el('div', 'crew-hint',
      'Files are named BadgeFront.csv and BadgeBack.csv to match your P-Touch templates. ' +
      'Back = legal name, permit, issued, expires — four strips.'));
    return box;
  }

  /* Overview: everything waiting to be made, and both label files for the whole batch. */
  function badgeRequestsSection(wrap, live) {
    var pend = pendingBadges(live);
    if (!pend.length) return;
    var sect = el('div', 'crew-sect');
    sect.appendChild(el('h2', null, 'Badge requests'));
    sect.appendChild(el('span', null, pend.length + ' waiting to be made'));
    wrap.appendChild(sect);

    var box = el('div', 'crew-q crew-new');
    pend.forEach(function (r) {
      var line = el('div', 'crew-q-detail');
      var b = badgeFor(r);
      var nm = el('button', 'crew-btn', esc(displayName(r) || r.employee_id));
      nm.type = 'button';
      nm.addEventListener('click', function () { state.selected = r.employee_id; paintRail(); paintPane(); });
      line.appendChild(nm);
      line.appendChild(document.createTextNode(' ' + storeName(r.store) + ' · ' +
        (r.badge_request.kind === 'replacement' ? 'replacement' : 'new') + ' · asked ' + r.badge_request.on +
        (r.badge_request.by ? ' by ' + r.badge_request.by : '') +
        (b.backOk ? '' : ' · missing ' + b.missing.filter(function (m) { return m !== 'name'; }).join(', '))));
      box.appendChild(line);
    });
    var btns = el('div', 'crew-badge-btns');
    var out = badgeLeftOut(pend);
    var f = el('button', 'crew-btn is-primary', 'Download front CSV (' + pend.length + ')');
    f.type = 'button';
    f.addEventListener('click', function () { downloadCsv('BadgeFront.csv', badgeFrontCsv(pend)); });
    var k = el('button', 'crew-btn is-primary', 'Download back CSV (' + (pend.length - out.length) + ' of ' + pend.length + ')');
    k.type = 'button';
    k.disabled = out.length === pend.length;
    k.addEventListener('click', function () {
      downloadCsv('BadgeBack.csv', badgeBackCsv(pend));
      if (out.length) toast('Left out of the back file (missing details): ' +
        out.map(function (r) { return displayName(r); }).join(', '), true);
    });
    btns.appendChild(f); btns.appendChild(k);
    box.appendChild(btns);
    wrap.appendChild(box);
  }

  /* ── OLCC permit ──────────────────────────────────────────────────────────────
   * READ-ONLY, always. METRC owns every value in it, and nothing on this card is typed by hand.
   *
   * With no permit number on file, the card offers "Pull from METRC" instead of inputs (Sky,
   * 2026-12-07, after Mike's bug asked where the effective date goes). It runs the same read the
   * 5am job runs (metrc_permit_sync, confirm=yes — refreshes Crew's METRC copy, writes expiry
   * dates only) and reloads. If METRC lists exactly one match, the existing "Permit number found
   * in METRC" question appears below with "Record this permit" — a human still accepts it. The
   * issue date is never stored by hand: the badge reads METRC's StartDate from the copy.
   * Do not bring back the manual inputs; a typed permit is a value METRC never confirmed.
   */
  function permitCard(row) {
    var pd = row.permit_days_left;
    var expired = pd != null && pd < 0;
    /* An expiry the engine could not parse counts as damage too: nobody is watching that permit,
       because every compliance check downstream gates on permit_days_left being a number. */
    var unreadable = !!row.permit_expires && pd == null;
    var box = el('div', 'crew-permit' +
      ((expired || unreadable || !row.permit_number) ? ' is-bad' : ''));

    var top = el('div', 'crew-permit-top');
    /* The pill is METRC's answer (row.metrc_listed, from the nightly copy): on one of our licenses
       or not. null = METRC has not been checked, which is said rather than guessed. */
    var statusCls = unreadable ? 'is-bad-t'
      : row.metrc_listed === false ? 'is-bad-t'
      : row.metrc_listed !== true ? 'is-warn'
      : (pd != null && pd <= 90 ? 'is-warn' : 'is-ok');

    if (row.permit_number || !state.canEdit) {
      top.appendChild(el('span', 'crew-permit-no', esc(row.permit_number || 'No permit number on file')));
      top.appendChild(el('span', 'crew-permit-pill ' + statusCls,
        esc(row.metrc_listed === true ? 'LISTED IN METRC'
          : row.metrc_listed === false ? 'NOT ON OUR LICENSES' : 'NOT CHECKED')));
      /* THREE states, not two. The engine returns permit_days_left = null when it could not read
         the stored expiry, and the old arithmetic here ran anyway — printing the literal
         "null days left" next to a date, which is how this was noticed. A date it cannot count
         from is a defect in the record, so it says so rather than quietly showing a number. */
      var line, lineCls;
      if (!row.permit_expires) {
        line = 'METRC has no matching record under this name'; lineCls = 'is-warn';
      } else if (pd == null) {
        line = 'Expiry on file cannot be read: ' + row.permit_expires; lineCls = 'is-bad-t';
      } else if (expired) {
        line = 'Expired ' + Math.abs(pd) + ' days ago · ' + row.permit_expires; lineCls = 'is-bad-t';
      } else {
        line = pd + ' days left · expires ' + row.permit_expires;
        lineCls = pd <= 90 ? 'is-warn' : '';
      }
      if (row.permit_granted) line = 'Issued ' + row.permit_granted + ' · ' + line;
      top.appendChild(el('span', 'crew-permit-line ' + lineCls, esc(line)));
    } else {
      top.appendChild(el('span', 'crew-permit-no', 'No permit number on file'));
      var pull = el('button', 'crew-btn', 'Pull from METRC');
      pull.type = 'button';
      var hint = el('span', 'crew-permit-line is-warn',
        'Checks our METRC licenses now instead of waiting for the 5am check');
      pull.addEventListener('click', async function () {
        var id = row.employee_id;
        pull.disabled = true; pull.textContent = 'Checking METRC…';
        try {
          var r = await Engine.jsonp('metrc_permit_sync',
            { token: token(), confirm: 'yes' }, { timeoutMs: 120000, retries: 1 });
          if (!r || r.ok === false) throw new Error((r && r.error) || 'METRC could not be read');
          await boot(true);
          var found = itemsFor(id).some(function (it) { return it.kind === 'metrc_permit'; });
          toast(found ? 'METRC found a permit — review it below and press Record this permit'
                      : 'METRC lists nobody matching this person on our licenses', !found);
        } catch (e) {
          pull.disabled = false; pull.textContent = 'Pull from METRC';
          toast((e && e.message) || 'METRC could not be read', true);
        }
      });
      top.appendChild(pull);
      top.appendChild(hint);
    }
    box.appendChild(top);

    /* A two-year permit drawn as elapsed time. It is a shape, not a measurement — the point is
       that a bar nearly full is a renewal you should already be arranging. */
    var bar = el('div', 'crew-permit-bar');
    var fill = el('div', 'crew-permit-fill');
    fill.style.width = pd == null ? '0%'
      : expired ? '100%' : Math.max(4, Math.min(100, Math.round((1 - pd / 730) * 100))) + '%';
    if (unreadable) fill.style.width = '100%';
    fill.style.background = statusCls === 'is-ok' ? 'var(--gx-green)'
      : statusCls === 'is-warn' ? 'var(--gx-gold)' : 'var(--gx-red)';
    bar.appendChild(fill);
    box.appendChild(bar);
    return box;
  }


  /* ── Links & visibility ───────────────────────────────────────────────────────
     The three columns a partial write destroys, shown together and named, because nothing else
     on this pane would tell you they exist until they were gone. */
  function linksCard(row) {
    var box = el('div', 'crew-links');
    var pills = el('div', 'crew-linkrow');
    [['Dutchie', row.dutchie_employee_id || 'not linked', row.dutchie_employee_id ? '' : 'is-warn'],
     ['GX account', row.user_id || 'none',
       row.user_id ? '' : (has(row, 'no_account') ? 'is-bad' : '')],
     ['Employee', '#' + (row.employee_number || '—'), '']
    ].forEach(function (l) {
      var p = el('span', 'crew-linkpill' + (l[2] ? ' ' + l[2] : ''));
      p.appendChild(el('span', 'crew-linkpill-l', esc(l[0])));
      p.appendChild(el('span', null, esc(l[1])));
      pills.appendChild(p);
    });
    box.appendChild(pills);
    box.appendChild(el('p', 'crew-linknote',
      'Every save is read-merge-write, so these links survive it. Blank one and the join to ' +
      'SPIFF, Leaderboard or email breaks silently.'));

    /* Deliberately NOT inferred from role or store: `corporate` and `Admin` both belong to real
       staff who should be celebrated. It is off for the handful of people who are on the roster
       for access rather than for work. Stored inverted — the column is an opt-OUT. */
    var lbl = el('label', 'crew-celeb');
    var cb = el('input');
    cb.type = 'checkbox';
    cb.checked = !row.celebrations_opt_out;
    cb.disabled = !state.canEdit;
    cb.addEventListener('change', function () {
      var on = cb.checked;
      cb.disabled = true;
      /* 'no', not '' — an empty value is an explicit clear on this route, and while that happens
         to store the same thing, saying what you mean is what keeps the next reader honest. */
      saveField(row, 'attr', 'celebrations_opt_out', on ? 'no' : 'yes',
        on ? 'celebrations on' : 'celebrations off', null, function (r, err) {
          cb.disabled = false;
          if (err) cb.checked = !on;
        }).catch(function () {});
    });
    lbl.appendChild(cb);
    lbl.appendChild(el('span', null, 'Show birthday and work anniversary on the kiosk'));
    box.appendChild(lbl);

    /* The Monday recap, as this person's own preference rather than a list in the engine.
       Needs a GX account, because that is where the address comes from — so when there is no
       account the control says why instead of storing a wish that can never be honored. */
    /* user_id is the MAILBOX NAME (`sky`), not an address — the engine reassembles the rest. */
    var hasAccount = !!String(row.user_id || '').trim();
    var dl = el('label', 'crew-celeb');
    var dcb = el('input');
    dcb.type = 'checkbox';
    dcb.checked = !!row.digest_opt_in;
    dcb.disabled = !state.canEdit || !hasAccount;
    dcb.addEventListener('change', function () {
      var on = dcb.checked;
      dcb.disabled = true;
      saveField(row, 'attr', 'digest_opt_in', on ? 'yes' : 'no',
        on ? 'Monday recap on' : 'Monday recap off', null, function (r, err) {
          dcb.disabled = false;
          if (err) dcb.checked = !on;
          else row.digest_opt_in = on;
        }).catch(function () {});
    });
    dl.appendChild(dcb);
    dl.appendChild(el('span', null, hasAccount
      ? 'Email them the Monday recap — everything that needs a person'
      : 'Email them the Monday recap — needs a GX account first, so there is nowhere to send it'));
    box.appendChild(dl);
    return box;
  }


  /* ── Footer: merge and retire ─────────────────────────────────────────────── */
  function personFooter(row) {
    var foot = el('div', 'crew-pfoot');
    if (!state.canEdit) {
      foot.appendChild(el('span', 'crew-hint', 'Your role is read-only on the Crew roster.'));
      return foot;
    }

    var mg = el('button', 'crew-btn', state.merging ? 'Cancel merge' : 'Merge duplicate…');
    mg.type = 'button';
    mg.addEventListener('click', function () { state.merging = !state.merging; paintPane(); });
    foot.appendChild(mg);

    /* Nothing is deleted. Retired staff keep their record, their permit history and their
       employee number; they drop out of the default view. */
    var ret = el('button', 'crew-btn is-danger crew-pfoot-right',
      row.retired ? 'Un-retire' : (state.retiring ? 'Cancel retire' : 'Retire…'));
    ret.type = 'button';
    ret.addEventListener('click', async function () {
      /* Retiring asks for the last day worked first (retireBox); only un-retiring is one click. */
      if (!row.retired) { state.retiring = !state.retiring; paintPane(); return; }
      ret.disabled = true;
      try {
        var r = await Engine.jsonp('roster_retire',
          { token: token(), employee_id: row.employee_id, retired: row.retired ? '0' : '1' },
          { timeoutMs: 45000, retries: 2 });
        if (!r || !r.ok) throw new Error((r && r.error) || 'Failed');
        toast(row.retired ? 'Un-retired · ' + row.name : 'Retired · ' + row.name);
        boot(true);
      } catch (e) {
        ret.disabled = false;
        toast((e && e.message) || 'Failed', true);
      }
    });
    /* Someone retired before the date was recorded: the same form, saving the day only. */
    if (row.retired && !row.retired_on) {
      var add = el('button', 'crew-btn', state.retiring ? 'Cancel' : 'Add last day…');
      add.type = 'button';
      add.addEventListener('click', function () { state.retiring = !state.retiring; paintPane(); });
      foot.appendChild(add);
    }
    foot.appendChild(ret);
    return foot;
  }

  /* "Last day worked" — required to retire. Defaults to today in Los Angeles; the engine refuses a
     future day or one before the hire date, and the input's min/max say the same up front. */
  function laToday() {
    try { return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date()); }
    catch (e) { return ''; }
  }
  function retireBox(row) {
    var box = el('div', 'crew-mergebox');
    box.appendChild(el('p', 'crew-hint', row.retired
      ? '<b style="color:var(--gx-text)">' + esc(displayName(row) || row.name) + '</b> is already retired; ' +
        'this records the last day they worked.'
      : '<b style="color:var(--gx-text)">' + esc(displayName(row) || row.name) + '</b> drops out of the ' +
        'roster but keeps their record, permit history and employee number.'));
    var lab = el('label', 'crew-retire-row');
    lab.appendChild(el('span', null, 'Last day worked'));
    var day = el('input', 'crew-permit-in');
    day.type = 'date';
    day.required = true;
    day.value = laToday();
    if (day.value) day.max = day.value;
    if (row.hire_date) day.min = row.hire_date;
    lab.appendChild(day);
    var go = el('button', row.retired ? 'crew-btn' : 'crew-btn is-danger', row.retired ? 'Save last day' : 'Retire');
    go.type = 'button';
    lab.appendChild(go);
    box.appendChild(lab);
    go.addEventListener('click', async function () {
      var v = day.value.trim();
      if (!v) { toast('Pick their last day worked first', true); day.focus(); return; }
      go.disabled = true;
      try {
        var r = await Engine.jsonp('roster_retire',
          { token: token(), employee_id: row.employee_id, retired: '1', retired_on: v },
          { timeoutMs: 45000, retries: 2 });
        if (!r || !r.ok) throw new Error((r && r.error) || 'Failed');
        state.retiring = false;
        toast((row.retired ? 'Saved · ' : 'Retired · ') + row.name + ' · last day ' + v);
        boot(true);
      } catch (e) {
        go.disabled = false;
        toast((e && e.message) || 'Failed', true);
      }
    });
    return box;
  }

  /* Merging is picking the OTHER record. The old roster did it as a two-click dance across a
     table — mark a row, scroll, press "keep this one" on another — which only worked while both
     rows were on screen at once. There is no table now, so it is a search: this record is always
     the one kept, and you choose who folds into it. */
  function mergeBox(row) {
    var box = el('div', 'crew-mergebox');
    box.appendChild(el('p', 'crew-hint',
      '<b style="color:var(--gx-text)">' + esc(row.name) + '</b> is kept. Any field they are ' +
      'missing is filled from the record you pick. Nothing is deleted, and future imports of ' +
      'the other name resolve here.'));

    var find = el('input', 'crew-search');
    find.type = 'search';
    find.placeholder = 'Find the duplicate record…';
    find.style.marginTop = '10px';
    box.appendChild(find);

    var list = el('div', 'crew-mergelist');
    box.appendChild(list);

    function paint() {
      list.innerHTML = '';
      var q = find.value.trim().toLowerCase();
      var cands = state.rows.filter(function (r) {
        return String(r.employee_id) !== String(row.employee_id) &&
               (!q || (r.name + ' ' + r.employee_number + ' ' + storeName(r.store)).toLowerCase().indexOf(q) >= 0);
      }).sort(byName).slice(0, 40);
      if (!cands.length) { list.appendChild(el('p', 'crew-hint', 'Nobody matches.')); return; }
      cands.forEach(function (c) {
        var b = el('button', 'crew-mergerow');
        b.type = 'button';
        b.appendChild(avatarPuck(c));
        b.appendChild(el('span', null, esc(displayName(c) || c.employee_id) +
          (c.retired ? ' <span class="crew-tag">retired</span>' : '')));
        b.appendChild(el('em', null, esc(storeName(c.store)) + ' · #' + esc(c.employee_number || '—')));
        b.addEventListener('click', async function () {
          if (!confirm('Merge "' + c.name + '" into "' + row.name + '"?\n\n' +
                       row.name + ' is kept. Any field they are missing is filled from ' +
                       c.name + '. Nothing is deleted, and future imports of "' + c.name +
                       '" will resolve to ' + row.name + '.')) return;
          b.disabled = true;
          try {
            var r = await Engine.jsonp('roster_merge',
              { token: token(), keep: row.employee_id, merge: c.employee_id, confirm: 'yes' },
              { timeoutMs: 45000, retries: 2 });
            if (!r || !r.ok) throw new Error((r && r.error) || 'Merge failed');
            state.merging = false;
            toast('Merged · ' + c.name + ' → ' + row.name);
            boot(true);
          } catch (e) {
            b.disabled = false;
            toast((e && e.message) || 'Merge failed', true);
          }
        });
        list.appendChild(b);
      });
    }
    find.addEventListener('input', paint);
    paint();
    return box;
  }


  /* ── Avatar picker — gx-theme's, mounted here ─────────────────────────────────
   * Crew's own 105-line panel is RETIRED, not merged (2026-08-25). It lost on the merits:
   * Sky — "I like the LB picker better... the current, simplified version in Crew is efficient
   * but not intuitive and just adds noise." The one builder for the suite now lives in
   * gx-theme as GXAvatarPicker, promoted from Leaderboard; both apps mount the same component,
   * so a face is built the same way whichever screen you are standing in front of.
   *
   * FOUR THINGS THIS FUNCTION IS RESPONSIBLE FOR, and each is the reason it is not one line:
   *
   *   THE SEED. GXAvatarPicker generates its preview from `seed`, and Leaderboard cannot pass a
   *   real one — its getavatardata carries no employee_number, so it falls back to a name-derived
   *   string, which is exactly what pinning exists to stop mattering. Crew CAN: `row.avatar_seed`
   *   is the engine's read-side answer (avatarSeedFrom_ — attrs employee_number, then the Core
   *   row's, then employee_id for somebody not yet numbered) and it is the same value avatarPuck
   *   renders beside the picker, so the preview and the circle above it agree by construction.
   *   Do not pass employee_number directly: it is the attrs value only, and it is blank for the
   *   unnumbered, which would silently hand them DiceBear's 'unknown' face.
   *
   *   SAVE IS ONE PATH. save(cfg) with cfg === null means REMOVE, and both land on
   *   roster_identity -> saveAvatarOnly_ -> GXCore.setAvatar, which pins the seed, retries lock
   *   contention, NAMES avatar_config in clear= and then verifies the clear landed. postField
   *   throws on !ok AND on a warning, so a refused clear surfaces in the picker's status line
   *   rather than being reported as a save.
   *
   *   NO LEADERBOARD MOCK, NO .gxava-full. showLeaderboardPreview is off: that mock is a sales
   *   standings row and this is an HR record. .gxava-full sets min-height:100vh, which assumes
   *   the component owns the viewport; here it is a panel inside a person.
   *
   *   REPAINTING WITHOUT UNMOUNTING. A save has to move the circle in the header and the face in
   *   the rail, and repainting the pane would tear the picker out from under whoever is still
   *   choosing a hat. onSaved touches only those two, via the closure personHeader leaves behind.
   */
  var avatarHandle = null;
  function destroyAvatarPicker() {
    if (avatarHandle) { try { avatarHandle.destroy(); } catch (e) {} avatarHandle = null; }
  }

  /* THE BUILDER IS FETCHED ON DEMAND, when someone actually clicks an avatar circle.
   * Its js+css were two blocking cross-origin tags in index.html until 2026-08-26 — ~29KB and about
   * 185ms warm, over a second on a cold CDN edge — paid by every Crew page load whether or not
   * anybody opened a picker. GXAvatar.loadPicker() lives in gx-avatar.js, which this app already
   * loads for the roster pucks, so moving to on-demand added no request of its own.
   *
   * This still returns its host SYNCHRONOUSLY, because the caller appends it directly
   * (paintPane -> body.appendChild). The host is filled in when the load resolves. */
  function avatarMount(row) {
    var host = el('div', 'crew-avamount');
    host.appendChild(el('div', 'crew-avaloading', 'Loading the avatar builder…'));

    GXAvatar.loadPicker().then(function () {
      host.innerHTML = '';
      mountInto(host, row);
    }, function () {
      /* gx-theme is fetched by URL from Pages. If that request failed, say so — an empty box where
         an editor should be reads as a bug in Crew. */
      host.innerHTML = '';
      host.appendChild(banner('warn',
        'The avatar builder did not load (gx-avatar-picker.js from gx-theme). Check your connection and try again.'));
    });
    return host;
  }

  function mountInto(host, row) {
    destroyAvatarPicker();
    avatarHandle = GXAvatarPicker.mount(host, {
      name:   displayName(row) || row.name || '',
      seed:   row.avatar_seed || row.employee_id,
      config: parseCfg(row),
      showLeaderboardPreview: false,
      save: function (cfg) {
        /* '' is not "leave alone" here — postField names the field, and the engine reads a named
           empty avatar_config as a clear. That is the whole reason Remove works. */
        var payload = cfg ? JSON.stringify(cfg) : '';
        return postField(row, 'identity', 'avatar_config', payload).then(function (res) {
          row.avatar_config = payload;
          /* setAvatar stamps the seed and hands it back. Adopt it so the puck and the picker keep
             agreeing without waiting for the next roster read to re-derive it. */
          if (res && res.seed) row.avatar_seed = String(res.seed);
          return res;
        });
      },
      onSaved: function (cfg) {
        toast(cfg ? 'Saved · avatar' : 'Saved · avatar removed');
        if (repaintHeadPuck) repaintHeadPuck();
        paintRail();
      },
      close: function () { state.avatarOpen = false; paintPane(); }
    });
  }


  function render() {
    initBugReport();          // no-op once wired; here so a late gx-bugreport.js still gets picked up
    incReadHash();            // an emailed link decides which tab opens, before the shell is built
    renderWorkspace();
    /* renderWorkspace rebuilds the shell from scratch, so the visible tab has to be re-applied.
       Without this, any repaint — a roster reload, a resolved review item — drops you back onto
       the roster mid-edit, which on the incentive tab means losing the period you were reading. */
    paintTab();
  }

  /* One listener for the shared header's menu. gx-topnav.js emits the event; what each action MEANS
     is the app's business, which is why the component does not hardcode any of it. */
  document.addEventListener('gx-topnav:action', function (e) {
    var a = e.detail && e.detail.action;
    if (a === 'logout') {
      setSession('', '');
      state.rows = []; state.review = null; state.selected = null;
      state.eom = undefined; state.eomHistory = undefined; state.dismissed = {};
      ui = null;
      var slot = document.getElementById('userSlot'); if (slot) slot.innerHTML = '';
      var tabs = document.getElementById('navTabs');  if (tabs) tabs.innerHTML = '';
      renderLogin();
    }
    // No 'version' branch: GXTopNav opens the shared release-history popup by default
    // (gx-changelog.js). It used to paint the number into the status line — which replaced whatever
    // the roster was telling you, to say something already printed on the row you clicked.
  });


  /* ── Incentive: the bonus math ─────────────────────────────────────────────────
     Ported from Leaderboard (index.html `incentive` module) on 2026-08-26, which in turn
     is an exact port of the "Green Cross Incentive Program" Google Sheet. These numbers
     PAY PEOPLE, so `tests/incentive_math_test.js` runs a frozen copy of Leaderboard's
     originals against this port over every threshold boundary and asserts they agree to
     the cent. Change nothing here without re-running it.

     Leaderboard's versions read closure state (_T, _inp, _d). These take the same values as
     explicit arguments — the only intentional difference, and the reason they are testable.

     Five things that look like tidying but change what people get paid:

       • THE TIER ARRAYS ARE ORDERED, AND MATCH ON THE FIRST HIT. `salesTiers` and `admin.tiers`
         run high-to-low with a `break`, so 112% of goal must land on the 110 tier. Re-sorting
         them ascending silently pays everyone the lowest tier they clear instead of the highest.

       • A MANAGER'S DISCOUNT TIERS ARE DERIVED, NOT STORED. Only the two DOLLAR amounts come
         from `T.manager.discountTiers`; the cut-offs are computed from the budtender discount
         goal — meet it for the lower bonus, beat it by a third (≤ goal × ⅔) for the higher.
         The `maxPct` fields sitting on the stored tiers are ignored on purpose. Reading them
         instead is the single easiest way to silently mis-pay every manager.

       • SPIFF IS NOT PAYROLL. Vendors fund SPIFF; the company funds payroll, and only the
         payroll figure goes to Capstone. So a budtender's `payroll` subtracts the SPIFF back
         out (`bonus - spiff`) and a manager's `bonus` adds it on top of payroll. Same rule,
         built from opposite ends — which is exactly why both are pinned by tests.

       • QUALIFYING GATES THE PERFORMANCE BONUSES ONLY. Missing the transaction bar costs the
         AOV and discount bonuses, never the attendance one — showing up is not a volume metric.

       • DISCOUNT COMPARES `<=`, AOV COMPARES `>=`. Lower is better on one and worse on the
         other, and both sit on the boundary in real data every period.

     `discount` arrives as a DECIMAL (0.015) and every threshold is a PERCENT (1.5), hence the
     ×100 at each comparison. Keep the conversion at the comparison rather than normalizing on
     the way in — the stored thresholds are what Sky edits and reads, and they are percents. */

  /* ONE identity key through Crew: employee_id, which GX Core owns. Leaderboard's rows arrive
     keyed on its own nameKey ('chris_carney') and the registry knows him as 'christopher_carney',
     so keying the inputs on nameKey meant every attendance tick and SPIFF entry Crew saved was
     invisible to the math that spends it — the row simply computed as if nothing had been entered,
     and understated the payroll. The engine stamps employee_id onto each live row before it gets
     here; the nameKey fallback keeps Leaderboard's own rows working, which is what the
     differential test in tests/incentive_math_test.js drives. */
  function incKey(r) { return (r && (r.employee_id || r.nameKey)) || ''; }

  /* SPIFF is READ, not typed — Sky: "the goal is there is no typing needed… I'm trying to take
     human error out of the equation." The figure comes from SPIFF's progress cache, and a manual
     entry only wins when somebody deliberately made one, because Mike still overrides a miss.
     An override that a background refresh silently reverted would be worse than no automation:
     he would fix it, watch it come back, and stop trusting the column. */
  function incInput(inputs, key, row) {
    var i = inputs && inputs[key];
    var manual = i && i.spiff !== '' && i.spiff != null ? +i.spiff : null;   // null = no override
    /* An UNPARSEABLE cell is not an override of NaN. `incentive_save` refuses a non-numeric SPIFF
       now, so this only catches one written before that guard existed — but without it a single
       junk cell renders NaN in a money column and, worse, suppresses the amount SPIFF measured.
       Falling through to the measurement is what the engine's incSpiff_ does, and the two are
       driven against each other in tests/incentive_math_test.js. */
    if (manual != null && !isFinite(manual)) manual = null;
    var earned = row && row.spiff_earned != null ? Number(row.spiff_earned) : null;
    return { att: !!(i && i.att),
             spiff: manual != null ? manual : (earned || 0),
             spiffEarned: earned, spiffManual: manual,
             /* What they actually worked, when the timekeeping export has been imported for this
                period. null = nothing on file, which incHours reads as "use the flat figure". */
             hours: (i && i.hours != null && i.hours !== '') ? Number(i.hours) : null,
             /* THE PAID FIGURE OVERRULING THE COMPUTED ONE. null means nobody overrode anything; a
                deliberate 0 is a real answer and wins. Carried here rather than applied inside
                calcBud/calcMgr, because those are pinned against a frozen oracle and an override is
                not a different calculation — it is a person saying the calculation does not apply. */
             payrollOverride: (i && i.payrollOverride != null && i.payrollOverride !== '')
                              ? Number(i.payrollOverride) : null,
             overrideNote: (i && i.overrideNote) || '' };
  }

  /* The paid figure, which is not always the computed one. Mirrors the engine's incPayroll_.
     An IMPORTED row carries its own already-overridden `payroll` plus the note that explains it, so
     nothing is applied there — that period is what was paid and is never recomputed. */
  function incPaid(computed, i) {
    var ov = i && i.payrollOverride;
    return (ov == null) ? computed : ov;
  }

  /* The $/hr divisor. Mirrors the engine's incHours_ exactly — same fallback, same rejection of
     zero — because tests/incentive_math_test.js drives both and a difference here is a difference
     in a number on a payroll screen. See the engine's copy for why $/hr alone gets this. */
  function incHours(i, T) {
    var h = Number(i && i.hours);
    return (isFinite(h) && h > 0) ? h : T.hoursPerPeriod;
  }

  function calcBud(b, T, inputs) {
    var t = T.budtender, i = incInput(inputs, incKey(b), b);
    var low  = (t.lowVolStores || []).indexOf(b.storeSlug) !== -1;
    var qual = b.txn >= (low ? t.txnQualifyLowVol : t.txnQualify);
    var aovB = (qual && b.aov >= t.aovTarget) ? t.aovBonus : 0;
    var disB = (qual && b.discount * 100 <= t.discountMaxPct) ? t.discountBonus : 0;
    var attB = i.att ? t.attendanceBonus : 0;
    var bonus = aovB + disB + attB + i.spiff;
    return {
      qual: qual, aovB: aovB, disB: disB, attB: attB, spiff: i.spiff,
      /* Carried through so the cell can say where its number came from — a measured figure and a
         typed one are different claims about vendor money. The differential test compares only
         qual/bonus/payroll/hr, so these ride along without touching the arithmetic. */
      spiffEarned: i.spiffEarned, spiffManual: i.spiffManual,
      bonus: bonus, payroll: bonus - i.spiff, hr: bonus / incHours(i, T)
    };
  }

  /* Every budtender at the store with attendance ticked — including ones who missed the
     transaction bar. The manager's job is that the team showed up, not that it sold enough. */
  function incTeamAtt(budtenders, slug, inputs) {
    return (budtenders || []).filter(function (b) {
      return b.storeSlug === slug && incInput(inputs, incKey(b), b).att;
    }).length;
  }

  function calcMgr(mgr, T, inputs, budtenders) {
    var t = T.manager, i = incInput(inputs, incKey(mgr), mgr);
    var pct = mgr.target > 0 ? mgr.sales / mgr.target * 100 : 0;

    var sB = 0;
    for (var a = 0; a < t.salesTiers.length; a++) {
      if (pct >= t.salesTiers[a].pct) { sB = t.salesTiers[a].bonus; break; }
    }

    var goal = T.budtender.discountMaxPct;
    var tiers = [
      { maxPct: goal * 2 / 3, bonus: t.discountTiers[0].bonus },
      { maxPct: goal,         bonus: t.discountTiers[1].bonus }
    ];
    var dp = mgr.discount * 100, dB = 0;
    for (var c = 0; c < tiers.length; c++) {
      if (dp <= tiers[c].maxPct) { dB = tiers[c].bonus; break; }
    }

    var aB = mgr.aov >= t.aovTarget ? t.aovBonus : 0;
    var tA = incTeamAtt(budtenders, mgr.storeSlug, inputs) * t.teamAttendancePerHead;
    var payroll = sB + dB + aB + tA;
    return {
      pct: pct, salesB: sB, discB: dB, aovB: aB, teamA: tA, spiff: i.spiff,
      spiffEarned: i.spiffEarned, spiffManual: i.spiffManual,
      payroll: payroll, bonus: payroll + i.spiff, hr: (payroll + i.spiff) / incHours(i, T)
    };
  }

  function calcAdmin(admin, T) {
    var t = T.admin;
    var pct = admin.target > 0 ? admin.actual / admin.target * 100 : 0;
    var tier = 0;
    for (var x = 0; x < t.tiers.length; x++) {
      if (pct >= t.tiers[x].pct) { tier = t.tiers[x].bonus; break; }
    }
    var bonus = Math.min(tier, admin.stores * t.maxPerStore);
    return { pct: pct, tier: tier, bonus: bonus, hr: bonus / T.hoursPerPeriod };
  }

  /* ── Incentive view ───────────────────────────────────────────────────────────
     The bonus dashboard, transplanted from Leaderboard 2026-08-27. Full width, its own tab.

     A period is served from one of two places and the screen says which:
       imported  a closed period from the payout PDFs — the figures AS PAID. Read-only, and
                 nothing here recomputes them. The benchmarks behind them have already moved
                 once (the source sheet measured GROSS discount against ~2.75%, the app measures
                 DISCRETIONARY discount against 1.5%), so re-scoring one would restate history.
       live      Leaderboard's performance slice. The math runs HERE, in calcBud/calcMgr/
                 calcAdmin, so ticking attendance or typing a SPIFF re-scores the row instantly.

     Editing follows the roster's rule — no Edit mode, no Save button. A checkbox commits on
     change, a SPIFF field on a 600ms pause and on blur, and a toast names what was written. */

  var inc = { data: null, pp: '', store: '', loading: false, error: '',
              approvePp: '', approveToken: '' };

  /* The links Crew emails out and the address the screen keeps for itself:
       #incentive/<pp>            open that period to look at it (every store)
       #incentive/<pp>/<store_id> the same period, ONE store (store_id: bend, river-rd, …)
       #approve/<pp>/<token>      open it AND carry the one-time approval token
     The token is read once and the hash is cleared immediately, so it does not sit in the address
     bar to be bookmarked, shared or replayed — and a refresh after approving does not try again.

     THE ADDRESS FOLLOWS THE SCREEN (incSyncHash, from paintIncentive): picking a period or a store
     rewrites it, so a reload or a copied link returns to the same view. Before 2026-10-12 it was
     read once on load and never written, so a copied link always jumped back to the old period.
     The store is a store_id — the registry's key — never a display name, so a rename in Command
     Center cannot break a link that is already in somebody's inbox. */
  function incHashFor(pp, store) {
    return '#incentive' + (pp ? '/' + pp + (store ? '/' + store : '') : '');
  }
  function incParseHash(h) {
    var m = /^#incentive(?:\/([a-z0-9-]+)(?:\/([a-z0-9-]+))?)?$/i.exec(String(h || ''));
    return m ? { pp: m[1] || '', store: String(m[2] || '').toLowerCase() } : null;
  }
  function incSyncHash() {
    if (state.tab !== 'incentive' || !inc.data || inc.loading || inc.error) return;
    var want = incHashFor(inc.pp, inc.store);
    try {
      if (window.location && window.location.hash !== want) {
        history.replaceState(null, '', window.location.pathname + window.location.search + want);
      }
    } catch (e) { /* an address that cannot be updated is not worth failing the screen over */ }
  }
  function incReadHash() {
    var h = String((window.location && window.location.hash) || '');
    var m = /^#approve\/([0-9-]+)\/([a-z0-9]+)$/i.exec(h);
    if (m) {
      inc.approvePp = m[1]; inc.approveToken = m[2]; inc.pp = m[1];
      state.tab = 'incentive';
      try { history.replaceState(null, '', window.location.pathname + window.location.search); }
      catch (e) { window.location.hash = ''; }
      return true;
    }
    m = incParseHash(h);
    if (m) { inc.pp = m.pp; inc.store = m.store; state.tab = 'incentive'; return true; }
    return false;
  }
  /* The address edited by hand, or a link pasted into a tab that is already open. A store change is
     only a repaint; a period change is a fetch. Ignored for anything that is not an incentive
     address — in particular #approve/…, whose token must never be re-read from here. */
  function incOnHashChange() {
    var m = incParseHash(window.location && window.location.hash);
    if (!m || state.tab !== 'incentive') return;
    var storeChanged = m.store !== inc.store;
    inc.store = m.store;
    if (m.pp && m.pp !== inc.pp) { loadIncentive(m.pp); return; }
    if (storeChanged) paintIncentive();
  }
  if (window && typeof window.addEventListener === 'function') {
    window.addEventListener('hashchange', incOnHashChange);
  }
  var incTimers = Object.create(null);
  /* Which cells the approver has deliberately unlocked this sitting. Not persisted: an unlock is
     permission to make ONE edit, not a mode the screen stays in. */
  var incUnlocked = Object.create(null);
  /* View-only, and deliberately not persisted or sent anywhere: it must not survive a period
     change or reach the engine. */
  /* Grouped by store is the DEFAULT view (Sky, 2026-09-14). It is still a toggle — flat is one click
     away — and loadIncentive puts it back to grouped on every period change. */
  var incGrouped = true;

  function m0(n) { return '$' + Math.round(n || 0).toLocaleString('en-US'); }
  function m2(n) { return '$' + (Math.round((n || 0) * 100) / 100).toFixed(2); }
  /* SPIFF IS THE ONE MONEY COLUMN THAT MUST NOT ROUND. Bonuses are whole dollars by construction —
     the scheme pays $15, $25, $50 — so m0 is right for them and the column stays scannable. SPIFF
     is per UNIT at rates like $0.75, so rounding it turns $0.75 into "$1" and $2.25 into "$2": the
     figure on screen then disagrees with SPIFF's own dashboard and with the vendor's report, for
     no reason a reader can see. Sky, 2026-09-02, on Drew reading $1.
     Whole amounts still show their cents ($56.00), deliberately: a column that changes shape per
     row is harder to scan down than one that does not, and these are cents-bearing figures whether
     or not this particular fortnight landed on a round number. */
  function mSpiff(n) { return m2(n); }
  function pct1(n) { return (Math.round((n || 0) * 10) / 10).toFixed(1) + '%'; }
  /* DISCOUNT RATES GET TWO DECIMALS, AND ONLY THEY DO.
     The manager tiers cut at two-thirds of the budtender goal — 0.67% against a 1.0% goal — so at
     one decimal a store on 0.70% and a store on 0.65% both read as being comfortably under the 1%
     bar while one of them quietly took $50 less. Attainment (% of target) stays at pct1: nobody
     is scored on the second decimal of 96.6%. */
  function pct2(n) { return (Math.round((n || 0) * 100) / 100).toFixed(2) + '%'; }
  /* A live row carries `discount` as a DECIMAL (0.0185); an imported one carries discount_pct as a
     PERCENT (1.85) because that is the column the report printed. Reading one as the other is off
     by 100x and looks plausible on both ends, so the conversion happens once, here. */
  function incDiscPct(r) {
    return r.discount_pct != null ? Number(r.discount_pct) : (Number(r.discount || 0) * 100);
  }
  function incName(r) { return r.pdf_name || r.name || ''; }

  /* ZERO IS NOT A NUMBER WORTH READING. A column of "$0 / $0.00 / $0" is noise the eye has to
     wade through to find the four people who actually earned something, and on the imported
     periods that is most of the table. A muted em-dash says "nothing here" and disappears, which
     is what LB's dashboard did and what this lost in the port. `null` is different again — the
     source never recorded it — and says so on hover. */
  function incMoneyCell(v, hit) {
    if (v == null) return '<td class="crew-inc-zero" title="Not recorded in this report">—</td>';
    if (!v) return '<td class="crew-inc-zero">—</td>';
    return '<td class="' + (hit ? 'crew-inc-hit' : '') + '">' + esc(m0(v)) + '</td>';
  }
  function incDash(v, fmt) {
    if (v == null) return '<span class="crew-inc-zero" title="Not recorded in this report">—</span>';
    if (!v) return '<span class="crew-inc-zero">—</span>';
    return esc((fmt || m0)(v));
  }
  /* % OF GOAL ON A CLOSED PERIOD — A LABEL, NEVER AN INPUT. The frozen record carries what was paid;
     the store goal rides beside it from its own tab (engine: GOALS_TAB) so the closed screen can say
     how the store did. This divides two stored numbers for display and feeds NOTHING: the frozen
     bonus and payroll are returned by mgrCalc untouched, and no tier is looked up from the result.
     null — which renders as a dash — whenever either number is missing, so the 27 periods imported
     from the payout PDFs keep saying they do not know. Pinned by tests/closed_period_goals_test.js. */
  function incFrozenPct(sales, target) {
    var s = Number(sales), t = Number(target);
    if (sales == null || sales === '' || target == null || target === '') return null;
    return (isFinite(s) && isFinite(t) && t > 0) ? s / t * 100 : null;
  }
  /* Where a closed period's Target came from, said on hover only when it was NOT frozen by the
     approval itself — a goal read from GX Core afterwards is today's reading of that fortnight. */
  /* The older reports' Targets were set on a different basis than today's goals, so a % Goal before
     and after the August 2026 changeover is not comparable. Same words in the engine's email. */
  var INC_PRINTED_GOALS_NOTE = 'Targets are as printed on that period’s report, set on a different ' +
                               'basis than today’s goals. Display only — no pay figure uses them.';
  function incGoalTip() {
    var d = inc.data;
    if (d && d.source === 'imported' && d.goals_source === 'printed_report') return INC_PRINTED_GOALS_NOTE;
    if (!d || d.source !== 'imported' || d.goals_source !== 'backfill') return '';
    return 'Store goal read from GX Core on ' + String(d.goals_frozen_at || '').slice(0, 10) +
           ', after this period closed. Display only — it changes no pay figure.';
  }
  function incTargetCell(v) {
    var tip = (v != null && v) ? incGoalTip() : '';
    return tip ? '<span title="' + esc(tip) + '">' + incDash(v) + '</span>' : incDash(v);
  }
  /* The store's own color, from the same registry every app in the suite reads, so Century is the
     same blue here as on the kiosk. Imported rows print the store label the REPORT used ("Hillsboro"
     for what is now Baseline) but color the dot by the resolved store_id — so a year of history
     groups by eye against today's stores even though the names moved. */
  function incStoreId(r) { return r.store_id || r.storeSlug || ''; }

  /* Managers and budtenders in ALPHABETICAL STORE ORDER, by the name the screen prints (Sky,
     2026-09-14) — so the sort follows a rename in Command Center instead of freezing today's names.
     Corporate and anyone whose store does not resolve go LAST: neither is a shop, and a floater
     booked to corporate sitting between Commercial and Hillsboro reads as a seventh store.
     STABLE, and only between stores — within one store the rows keep the order the engine sent.
     A copy, never an in-place sort: the totals and the facts line read the arrays too.
     Display only. The Capstone export has its own fixed block order, which is Capstone's. */
  function incStoreSortName(r) {
    var id = incStoreId(r), reg = '';
    try { reg = (window.GXStores && GXStores.name && GXStores.name(id)) || ''; } catch (e) { reg = ''; }
    return String(reg || r.storeName || r.store_label || id || '');
  }
  function incByStore(rows) {
    return (rows || []).map(function (r, i) { return { r: r, i: i }; }).sort(function (a, b) {
      var ra = incStoreRank(a.r), rb = incStoreRank(b.r);
      if (ra !== rb) return ra - rb;
      var na = incStoreSortName(a.r).toLowerCase(), nb = incStoreSortName(b.r).toLowerCase();
      if (na !== nb) return na < nb ? -1 : 1;
      return a.i - b.i;
    }).map(function (x) { return x.r; });
  }
  function incStoreRank(r) {
    var id = incStoreId(r);
    if (!id) return 2;
    return id === 'corporate' ? 1 : 0;
  }

  /* NEVER the label the row arrived with. GX Core's registry is the one place store names live, and
     both sources here disagree with it: an imported row carries the name the 2025 report printed
     ("Hillsboro" for what is now Baseline, "Center St" for Center), and a live row carries
     Leaderboard's own storeName. Rendering either means Crew shows a store called something nobody
     calls it, and a rename in Command Center never reaches this screen — which is the whole reason
     the no-hardcoded-stores rule exists.
     The original label is kept in the data as provenance and surfaces on hover, because on a
     historical payout report it is genuinely what the document said. */
  function incStoreName(r) {
    var id = incStoreId(r);
    var raw = String(r.storeName || r.store_label || '');
    var reg = '';
    try { reg = (window.GXStores && GXStores.name && GXStores.name(id)) || ''; } catch (e) { reg = ''; }
    if (!reg) return esc(raw || id);
    if (raw && raw !== reg) {
      return '<span title="' + esc('Recorded as “' + raw + '” on this report') + '">' + esc(reg) + '</span>';
    }
    return esc(reg);
  }

  function incDot(r) {
    var id = incStoreId(r);
    if (!id) return '';
    var c = storeColor(id);
    return '<span class="crew-inc-dot" style="background:' +
           (c ? esc(c) : 'var(--store-' + esc(id) + ', var(--gx-text-mute))') + '"></span>';
  }

  function paintIncentive() {
    syncDocTitle();   // the data may have just arrived — name the document before anyone prints

    if (!ui || !ui.inc) return;
    var host = ui.inc;
    if (inc.loading) { host.innerHTML = '<div class="crew-inc-msg">Loading incentive data…</div>'; return; }
    if (inc.error) {
      /* A failed read must never render as an empty period: "no bonuses" and "we could not ask"
         look identical on a bonus screen, and only one of them is good news. */
      host.innerHTML = '<div class="crew-inc-msg crew-inc-err">⚠️ ' + esc(inc.error) + '</div>';
      return;
    }
    var d = inc.data;
    if (!d) { host.innerHTML = '<div class="crew-inc-msg">No incentive data.</div>'; return; }

    var isImported = d.source === 'imported';
    var editable = !!d.can_edit && !isImported;
    /* For a closed period this is the FROZEN scheme, and for the 27 imported ones it is null —
       nobody recorded what the thresholds were in 2025, and the reports measured gross discount
       against a bar that no longer exists. Marking those rows green against today's 1.5% would be
       asserting they hit a target that did not apply to them. No scheme, no marks. */
    var T = d.thresholds || null;
    var allBuds = d.budtenders || [], allMgrs = d.managers || [];
    /* ONE STORE IS A FILTER OVER WHAT IS ALREADY HERE, NOT A SECOND CALCULATION. Every figure below
       is computed by the same budCalc/mgrCalc, from the same rows, as on the all-store screen — only
       the rows SHOWN and SUMMED change. `allBuds` still goes into mgrCalc so a manager's team
       attendance is counted exactly as it is there. The payload holds EVERY store: this narrows
       what is drawn, it is not an access boundary. Pinned by tests/store_view_test.js. */
    var storeId = inc.store || '';
    var buds = storeId ? incInStore(allBuds, storeId) : allBuds;
    var mgrs = storeId ? incInStore(allMgrs, storeId) : allMgrs;

    /* Computed for a live period, read straight off the row for an imported one. Same shape either
       way so one renderer serves both — the difference is which side produced the number. */
    function budCalc(b) {
      if (isImported) return { bonus: b.bonus, payroll: b.payroll, spiff: b.spiff, hr: b.per_hour,
                               qual: null, aovB: null, disB: null, attB: null };
      return calcBud(b, T, incInputs());
    }
    function mgrCalc(m) {
      if (isImported) return { bonus: m.bonus, payroll: m.payroll, spiff: m.spiff, hr: m.per_hour,
                               pct: incFrozenPct(m.sales, m.target),
                               salesB: null, discB: null, aovB: null, teamA: m.team_attendance };
      return calcMgr(m, T, incInputs(), allBuds);
    }

    var h = [];
    /* THE TILES ADD UP THE PAID FIGURES. A total that disagrees with the column above it is how you
       lose trust in both, and "Total payroll" is the number this screen exists to produce — it has
       to be the one that leaves for Capstone. An imported row is already what was paid. */
    function paidOf(r, c) {
      var computed = c.payroll == null ? c.bonus : c.payroll;
      if (isImported) return computed;
      return incPaid(computed, incInput(incInputs(), incKey(r), r));
    }
    var budTotal = buds.reduce(function (a, b) { return a + (paidOf(b, budCalc(b)) || 0); }, 0);
    var mgrTotal = mgrs.reduce(function (a, m) { return a + (paidOf(m, mgrCalc(m)) || 0); }, 0);
    var showAdmin = d.admin && !storeId;      // Admin belongs to no store
    var adm = showAdmin ? (isImported ? { bonus: d.admin.bonus, payroll: d.admin.payroll,
                                        pct: incFrozenPct(d.admin.sales, d.admin.target) }
                                    : calcAdmin(d.admin, T)) : null;
    var admPay = adm ? (paidOf(d.admin, adm) || 0) : 0;
    var storeLabel = storeId ? incStoreLabel(storeId, allMgrs.concat(allBuds)) : '';
    var spiffTot = incSpiffTotal(buds.map(budCalc).concat(mgrs.map(mgrCalc)));

    var isPractice = incIsPractice(d);

    /* THE BANNER IS FIRST AND IT PRINTS. Every other signal on this screen — the badge, the option
       text, the button labels — is read by somebody who is already looking for it. This one has to
       reach the person who opened the wrong period and is about to approve it, so it goes above the
       title, spans the width, and is not styled as a dismissible notice. It survives print because
       a practice payout printed and filed by hand is precisely the mix-up nothing downstream could
       catch. */
    if (isPractice) {
      var prc = d.practice || {};
      h.push('<div class="crew-inc-practice"><b>PRACTICE — this is not payroll.</b> ' +
             'A rehearsal of ' + esc(incPeriodLabel(prc.source_start || '', prc.source_end || '')) +
             '. Everything here works for real — ticking attendance, sending for approval, ' +
             'approving, the PDF, the export — but every row is written to a separate practice ' +
             'tab. Nobody is paid, and the real period is untouched.</div>');
    }

    /* In the store view the approve / send / export steps are not offered: they act on the WHOLE
       period, and a button on a one-store page reads as acting on one store. Those live on the
       all-store screen, one click away. */
    var gearHtml = storeId ? '' : incGearHtml(d);
    h.push('<div class="crew-inc-band' + (gearHtml ? ' has-gear' : '') + '">' + gearHtml +
           '<div class="crew-inc-head"><div class="crew-inc-headl">');
    h.push('<div class="crew-inc-titlerow"><span class="crew-inc-title">Incentive' +
           (storeId ? ' — ' + esc(storeLabel) : '') + '</span>' +
           '<span class="crew-inc-badge ' +
             (isPractice ? 'is-practice">Practice'
            : isImported ? 'is-imported">As paid'
                         : 'is-live"><span class="crew-inc-dotlive"></span>Live') +
           '</span>' + (storeId ? '' : incToDateHtml(d.to_date)) + '</div>');   // to-date is company-wide
    h.push('<div class="crew-inc-sub">' + incPeriodSelect(d) + incStoreSelect(storeId, allMgrs.concat(allBuds)) +
           '<span class="crew-inc-facts">' + esc(incFacts(d, buds, mgrs, !storeId)) + '</span></div>');
    h.push('</div><div class="crew-inc-spacer"></div>');
    h.push(storeId ? incStoreActions(d) : incHeadActions(d, isImported));
    h.push('</div>');

    /* Totals as tiles, the grand total green-edged — it is the number the screen exists to
       produce and the only one that leaves for Capstone. */
    h.push('<dl class="crew-inc-tot">');
    h.push('<div><dd>' + esc(m0(mgrTotal)) + '</dd><dt>Manager bonuses</dt></div>');
    h.push('<div><dd>' + esc(m0(budTotal)) + '</dd><dt>Budtender bonuses</dt></div>');
    /* SPIFF sits among the payroll tiles (Sky, 2026-09-15) but is NOT part of Total payroll — it is
       vendor money, in Bonus and never in Payroll — so the label says so. A report that never
       recorded SPIFF shows a dash, not $0. */
    h.push('<div class="is-spiff" title="Vendor-funded. Not included in Total payroll.">' +
           '<dd>' + (spiffTot.any ? esc(m0(spiffTot.total)) : '—') + '</dd>' +
           '<dt>SPIFF · vendor-funded</dt></div>');
    if (storeId) {
      /* No Admin tile in a store's view (admin belongs to no store), and the total says whose it is. */
      h.push('<div class="is-total"><dd>' + esc(m0(budTotal + mgrTotal)) +
             '</dd><dt>Store payroll</dt></div>');
    } else {
      h.push('<div><dd>' + esc(m0(admPay)) + '</dd><dt>Admin</dt></div>');
      h.push('<div class="is-total"><dd>' + esc(m0(budTotal + mgrTotal + admPay)) +
             '</dd><dt>Total payroll</dt></div>');
    }
    h.push('</dl></div>');

    h.push('<div class="crew-inc-body' + (storeId ? ' crew-inc-storeview' : '') + '">');

    if (storeId && !mgrs.length && !buds.length) {
      h.push('<div class="crew-inc-msg">No one is on record for this store in this pay period. ' +
             'Pick another store or period above.</div>');
    }
    if (showAdmin) h.push(incAdminTable(d.admin, adm, isImported));
    h.push(incMgrTable(mgrs, mgrCalc, isImported, editable, T));
    h.push(incBudTable(buds, budCalc, isImported, editable, T));

    /* SPIFF is vendor money. It is in Bonus and deliberately NOT in Payroll, and the export carries
       payroll only — the single most misreadable thing on this screen, so it is written down. */
    h.push('<p class="crew-inc-note"><strong>Bonus</strong> is what the person earned in total. ' +
           '<strong>Payroll</strong> is the company’s share — it excludes SPIFF, which vendors ' +
           'fund — and it is the only figure the Capstone export carries. Hover a payroll figure to ' +
           'see what makes it up.</p>');
    if (isImported && d.goals_source === 'printed_report') {
      h.push('<p class="crew-inc-note">' + esc(INC_PRINTED_GOALS_NOTE) + '</p>');
    }
    /* A WHOLE STORE MISSING FROM THE FIGURES, said out loud on the screen the approver reads.
       This is the one failure with no positive evidence anywhere: every person shown has plausible
       numbers, no total looks short because the absent people never contributed to one, and the
       only symptom is that some names are not there. Nobody spots an absence on a payroll screen,
       so it has to be stated. The engine refuses the approval and the send outright; this is what
       explains WHY before somebody clicks and gets a refusal they cannot account for. */
    var cov = d.coverage;
    if (!isImported && cov && cov.ok === false) {
      if (cov.reason === 'registry_unreadable') {
        h.push('<p class="crew-inc-note crew-inc-warn">⚠️ The employee roster could not be read, ' +
               'so we cannot confirm every store is represented in these figures. Approving is ' +
               'blocked until it can be checked.</p>');
      } else {
        var missNames = (cov.missing || []).map(function (st) {
          /* window-qualified: crew.js is required in Node by the test harnesses, which stub
             `window` with only what the app reads at import time. A bare global here is a
             ReferenceError there, not a falsy check. */
          return (window.GXStores && window.GXStores.name) ? window.GXStores.name(st) : st;
        });
        h.push('<p class="crew-inc-note crew-inc-warn">⚠️ <strong>No sellers at all from ' +
               esc(missNames.join(', ')) + '.</strong> The roster shows staff active there for ' +
               'this period, so these figures are almost certainly missing a store rather than ' +
               'showing one that sold nothing. Everything else on this screen will look normal. ' +
               'Reload before approving — approving is blocked until it is resolved.</p>');
      }
    }
    /* THE INDEPENDENT CHECKS, WHILE THERE IS STILL TIME TO LOOK INTO THEM (2026-09-11).
       Leaderboard used to be the second opinion on these figures and is being unwound — it had in
       fact stopped agreeing long before, by design. What replaces it: each store's staff total
       against Dutchie's own closing report, which is a different Dutchie source from the
       per-transaction pull these figures are built from.

       The ENGINE refuses the approval and the send; this is what says why, a fortnight earlier than
       the refusal. A pass is stated too — "the stores reconcile" is what makes the rest of the
       screen trustworthy, and a check that is only ever visible when it fails cannot be told apart
       from one that has quietly stopped running. */
    /* An OPEN period is not a finding — the closing report has days still to come, and the screen
       already says the period is open. Saying "could not be checked" on the period everyone is
       working in every day is how a notice becomes wallpaper. */
    var st = (d.payPeriod && d.payPeriod.current) ? null : d.store_totals;
    if (!isImported && st && st.state !== 'ok') {
      if (st.state === 'mismatch') {
        h.push('<p class="crew-inc-note crew-inc-warn">⚠️ <strong>These figures do not agree with ' +
               'Dutchie\'s closing report.</strong> ' +
               esc((st.mismatches || []).map(function (m) {
                 var nm = (window.GXStores && window.GXStores.name) ? window.GXStores.name(m.store) : m.store;
                 return nm + ' is ' + m.sales_diff_pct + '% out';
               }).join(', ')) + '. The two come from different Dutchie sources, so one of them is ' +
               'wrong — approving is blocked until it reconciles.</p>');
      } else {
        h.push('<p class="crew-inc-note crew-inc-warn">⚠️ Store totals could not be checked against ' +
               'Dutchie\'s closing report — ' + esc(st.reason || 'reason unknown') + '.</p>');
      }
    } else if (!isImported && st && st.state === 'ok') {
      h.push('<p class="crew-inc-note">✓ Store totals agree with Dutchie\'s closing report' +
             ((st.stores || []).length ? ' (' + st.stores.length + ' store' +
               (st.stores.length === 1 ? '' : 's') + ', within ' +
               esc(String((st.tolerance || {}).sales_pct)) + '%)' : '') + '.</p>');
    }
    /* THE BAND COMES FROM THE ENGINE, THE TOTAL FROM THIS SCREEN. Comparing the figures actually
       rendered — rather than a second total computed engine-side — is what stops the warning and
       the tables disagreeing while a tick is being changed. A warning only: 27 periods is a small
       sample and a genuinely bigger fortnight is allowed to exist. */
    /* AND NOT ON THE OPEN PERIOD EITHER, for a plainer reason than the reconciliation above: a
       fortnight two days in has earned two days of bonuses, so "below everything on record" is
       true every time and means nothing. Seen live at $200 against a $930 floor. */
    var band = (d.payPeriod && d.payPeriod.current) ? null : d.history_band;
    if (!isImported && band && band.periods && band.payroll_min != null) {
      var _tot = Math.round((budTotal + mgrTotal + admPay) * 100) / 100;
      if (_tot < band.payroll_min || _tot > band.payroll_max) {
        /* m0, the incentive screen's own money formatter. `money()` is a different function that
           lives inside the CSV export and is not in scope here — it blanked the whole tab with
           "money is not defined" on the first render, which no source-level test would have
           caught. Rendered before shipping, which is the point. */
        h.push('<p class="crew-inc-note crew-inc-warn">⚠️ This period totals ' + esc(m0(_tot)) +
               '. All ' + band.periods + ' closed periods have landed between ' +
               esc(m0(band.payroll_min)) + ' and ' + esc(m0(band.payroll_max)) + '.</p>');
      }
    }
    var sp = d.spiff;
    if (!isImported && sp) {
      var fresh = sp.refreshed_at ? ' <button type="button" class="crew-inc-refresh" id="incSpiffRefresh">' +
                  'Re-measure now</button>' : '';
      if (sp.ok === false) {
        h.push('<p class="crew-inc-note crew-inc-warn">⚠️ SPIFF earnings could not be read (' +
               esc(sp.error) + '). The SPIFF column shows only what has been entered by hand.</p>');
      } else {
        /* WHERE IT CAME FROM AND HOW OLD IT IS. The screen reads SPIFF's figures out of GX Core
           now, and nothing on that path recomputes — if SPIFF stops publishing, the payload simply
           gets older and nothing anywhere throws. So the age is stated, and a payload past the
           engine's own threshold says so in the warning color rather than sitting there looking
           current. Approval is unaffected: it reads SPIFF live, which is loud when it fails. */
        var src = sp.source === 'gxcore' ? 'GX Core, published by SPIFF' : 'the SPIFF app';
        var age = (sp.age_minutes == null) ? ''
                : sp.age_minutes < 90 ? sp.age_minutes + ' min ago'
                : sp.age_minutes < 60 * 48 ? Math.round(sp.age_minutes / 60) + ' hours ago'
                : Math.round(sp.age_minutes / 1440) + ' days ago';
        if (sp.stale) {
          h.push('<p class="crew-inc-note crew-inc-warn">⚠️ These SPIFF earnings were published ' +
                 (age || 'at an unknown time') + ' and nothing has refreshed them since. ' +
                 'The figures are real but may be out of date — re-measure before relying on them. ' +
                 'Approving reads SPIFF directly, so the frozen record will not use this copy.</p>');
        }
        h.push('<p class="crew-inc-note">SPIFF earnings read from ' + esc(src) +
               (age ? ' ' + esc(age) : '') +
               (sp.refreshed_at ? ', last measured ' + esc(sp.refreshed_at) : '') + '. ' +
               esc(sp.matched) + ' of ' + esc(sp.people) + ' people matched.' + fresh +
               (sp.unmatched && sp.unmatched.length
                 ? ' <strong>Owed but not on this board:</strong> ' + esc(sp.unmatched.join(', ')) +
                   ' — check they are on the roster.'
                 : '') + '</p>');
      }
    }
    if (incAttUnrecorded(d, isImported)) {
      /* Said once, at period level, because it is a fact about the PERIOD. Without it a column of
         dashes on a 2025 report reads as "nobody earned attendance" — and those reports did pay
         attendance bonuses, they just did not record who. */
      h.push('<p class="crew-inc-note">Attendance was not recorded person-by-person for this ' +
             'period, so the attendance column is blank throughout. The bonuses shown already ' +
             'include whatever attendance was paid at the time.</p>');
    }
    if (isImported) {
      h.push('<p class="crew-inc-note">These are the figures from the payout report for this period, ' +
             'imported once and never recalculated. The discount column in those reports measured ' +
             '<em>gross</em> discount; the live dashboard measures budtender-controlled ' +
             '<em>discretionary</em> discount, so the two are not comparable.</p>');
    }
    h.push('</div>');
    /* THE REPAINT REPLACES EVERY NODE, INCLUDING THE ONE BEING USED. Ticking attendance now
       repaints on the click rather than on the server's answer, so the checkbox under the cursor is
       destroyed and rebuilt immediately — and a keyboard user who pressed Space would lose focus to
       the body and have to tab back from the top of the table for every person. Remembering which
       cell had it and restoring it afterwards is what makes the faster repaint safe to do. */
    var refocus = incFocusKey(host);
    host.innerHTML = h.join('');
    incWire(host, d, isImported, editable);
    incRefocus(host, refocus);
    incSyncHash();
  }

  /* Identify the focused cell by the row key it carries rather than by position: the tables are
     re-sorted and re-filtered, so an index would restore focus to whoever happens to be in that
     slot now — silently moving the cursor to a different PERSON on a payroll screen. */
  function incFocusKey(host) {
    try {
      var a = document.activeElement;
      if (!a || !host.contains(a)) return null;
      var k = a.getAttribute && a.getAttribute('data-k');
      if (!k) return null;
      /* The two controls on this screen that carry a row key. $/hr is NOT one of them — it is a
         display cell with no input, so listing it here would be a class that never matches, and
         focus restoration fails SILENTLY by nature: nothing errors, the cursor just goes missing.
         Pinned against the rendered markup by incentive_optimistic_test.js. */
      var cls = (a.className || '').split(/\s+/).filter(function (c) {
        return c === 'crew-inc-att' || c === 'crew-inc-spiff';
      })[0];
      return cls ? { cls: cls, k: k } : null;
    } catch (e) { return null; }
  }
  function incRefocus(host, want) {
    if (!want) return;
    try {
      var n = host.querySelector('.' + want.cls + '[data-k="' + want.k.replace(/"/g, '\\"') + '"]');
      if (n && n.focus) n.focus();
    } catch (e) {}
  }

  /* A closed record has nothing left to approve — it was approved when it was written — and an
     open period cannot be approved yet. Both just print, so the button says what it will actually
     do rather than offering an action the engine will refuse. */
  /* Named once. The renderer writes it and the approve handler restores it after a failed
     attempt; two literals is how the button came back from an error with the old wording. */
  var INC_APPROVE_LABEL = 'Approve';
  /* Named for the same reason INC_APPROVE_LABEL is: the renderer and the busy-state restore below
     both need this string, and two literals is exactly how a button comes back from a failed
     attempt wearing a name the row had stopped using. */
  var INC_SEND_LABEL = 'Send for approval';

  /* ── THE WAIT BEFORE THE QUESTION ────────────────────────────────────────────────────────────
   * Approve and Send both run a full server-side dry run BEFORE they show anything: it re-fetches
   * the fortnight's performance, folds in SPIFF and totals it, so the confirm can say "38 people ·
   * $475 to Capstone" instead of asking somebody to approve blind. That check is worth having and
   * is staying. What was wrong is that neither button changed while it ran.
   *
   * Sky, 2026-09-09, on the practice period: "it takes 5-10sec for the pop-up confirm window to
   * come up, the delay made me think it wasn't working." The busy state existed — it was just set
   * AFTER the confirm, so the one moment feedback was needed was the one moment there was none.
   *
   * SEND IS THE WORSE OF THE TWO and it is MIKE's button. It had no busy state before its call at
   * all: it disabled only on success, so through the whole wait the button stayed live and a second
   * click was a second send. The route refuses a period that is already `pending`, so the second
   * click's reward is an error about the work the first click was still doing.
   *
   * Restores what was there rather than a remembered default, so a caller cannot re-enable a button
   * the renderer had deliberately disabled. */
  function incBusy(btn, label) {
    if (!btn) return function () {};
    var wasText = btn.textContent, wasDisabled = btn.disabled;
    btn.disabled = true;
    btn.textContent = label;
    return function () { btn.disabled = wasDisabled; btn.textContent = wasText; };
  }

  /* THE PAYOUT SEQUENCE: approve -> print / file to Drive -> export (Sky, 2026-09-08).
     "each button is disabled until the prior has been done".

     ONE DEFINITION, TWO CONSUMERS — the renderer, to grey the button and say why, and the handler
     itself, to refuse. A disabled attribute is a hint about a DOM node; the CSV is the file payroll
     imports, so the refusal has to live somewhere a stale page cannot get past. Deciding it twice
     is how the button and the action end up disagreeing.

     APPROVAL IS THE ONLY GATE, and it is the only one with a real answer. Printing and exporting
     are browser actions that leave no trace, so "has he printed yet" is not a question this app
     can answer — gating Export on Print would mean inventing a state, and one that resets on
     reload. Approval is recorded, irreversible without break glass, and is the moment the figures
     stop moving. Both later steps hang off it.

     The Drive copy is FILED BY THE APPROVAL ITSELF (filePayoutPdf_), so by the time Print lights up
     the saved PDF already exists — Print is the paper copy, not the filing. */
  function incPayoutGate(d, isImported) {
    if (isImported) return { ok: true, why: '' };
    if (d && d.payPeriod && d.payPeriod.current) {
      return { ok: false, why: 'This pay period is still running — figures are not final until it ends.' };
    }
    var st = (d && d.workflow && d.workflow.status) || 'draft';
    if (st === 'pending') {
      return { ok: false, why: 'Waiting on the approver. Printing and exporting open up once the period is approved.' };
    }
    return { ok: false, why: 'Approve the period first — printing and exporting are the steps after it.' };
  }

  /* A button that is present but not yet its turn. Kept rendered rather than hidden: the row IS the
     sequence, and a step that vanishes until it is due teaches nobody what comes next. */
  function incStepBtn(id, label, cls, gate) {
    return '<button type="button" class="gx-btn' + (cls ? ' ' + cls : '') + '" id="' + id + '"' +
           (gate.ok ? '' : ' disabled title="' + esc(gate.why) + '"') + '>' + label + '</button>';
  }

  /* May this viewer DECIDE this period (Approve / Send back)? `can_decide` includes the backup
     approver while cover is live; an engine that predates it sends only `can_approve`. */
  function incCanDecide(d) { return d.can_decide === undefined ? !!d.can_approve : !!d.can_decide; }

  /* The approver-cover banners (2026-09-15). Gold: a person's arrangement, not an error. */
  function incCoverBanner(d) {
    var c = d.approval_cover;
    if (!c || !c.backup || !c.backup.length) return '';
    var who = c.backup.join(', ');
    if (d.can_approve && c.away && c.away.on) {
      return '<div class="crew-inc-returned crew-inc-glassnote"><strong>You are marked away.</strong> ' +
             'Periods sent for approval go straight to ' + esc(who) + ' until you switch it off. You are emailed ' +
             'whatever the backup decides. <button type="button" class="crew-inc-glasslink" id="incBack">' +
             'I’m back</button></div>';
    }
    if (c.as === 'backup' && c.can_decide) {
      return '<div class="crew-inc-returned crew-inc-glassnote"><strong>You are the backup approver</strong>' +
             (c.why === 'away' ? ' — the approver is marked away.'
              : c.why === 'waiting' ? ' — this period has waited more than 4 hours for a decision.' : '.') +
             ' The approver is emailed whatever you decide.</div>';
    }
    return '';
  }

  /* THE SETTINGS GEAR, top right of the header band (Sky, 2026-09-15: "move the settings gear to
     the top right in the sub nav section"). It had sat last in the action row since 2026-08-28,
     which put it in line with Approve, Print and Export — the steps of closing a period — and let it
     wrap into the middle of them on a narrower window. The scheme is not a step in closing a
     period; it is where the app is configured, so it goes where settings live: pinned to the
     corner, whatever the row beside it is doing. Approver-only: Mike prepares a period, he does not
     move the bar people are measured against. */
  function incGearHtml(d) {
    if (!d || !d.can_approve) return '';
    return '<button type="button" class="gx-btn crew-inc-gear" id="incGear" ' +
           'title="Incentive settings — targets, tiers, bonus amounts and approval cover" ' +
           'aria-label="Incentive settings">⚙</button>';
  }

  function incHeadActions(d, isImported) {
    var wf = d.workflow || { status: 'draft' };
    var open = !!(d.payPeriod && d.payPeriod.current);
    var closed = !isImported && !open;              // ended, not yet a record
    var gate = incPayoutGate(d, isImported);        // may Print / Export run yet?
    var said = false;                               // has the row already said why it is grey?
    var h = ['<div class="crew-inc-actions">'];

    if (closed && wf.status === 'pending') {
      /* Waiting on the approver. The preparer sees who and when, and no action — the inputs are
         locked server-side too, so there is nothing here that would half-work. */
      if (incCanDecide(d)) {
        h.push('<button type="button" class="gx-btn gx-btn-green" id="incApprove">' +
               esc(INC_APPROVE_LABEL) + '</button>');
        h.push('<button type="button" class="gx-btn" id="incReturn">Send back…</button>');
      } else {
        var cv = d.approval_cover || {};
        h.push('<span class="crew-inc-wait">Sent to the approver' +
               (wf.sent_at ? ' ' + esc(wf.sent_at.slice(0, 10)) : '') + ' — locked until they decide' +
               (cv.backup && cv.backup.length
                  ? ' (the backup, ' + esc(cv.backup.join(', ')) + ', can decide too)' : '') + '</span>');
        said = true;   // this already explains the grey buttons; a second line would only repeat it
      }
    } else if (closed) {
      /* Ready to go up. The approver gets to approve directly — making Sky email himself would be
         ceremony, not a control. The backup does too, while covering. */
      if (incCanDecide(d)) {
        h.push('<button type="button" class="gx-btn gx-btn-green" id="incApprove">' +
               esc(INC_APPROVE_LABEL) + '</button>');
      } else {
        h.push('<button type="button" class="gx-btn gx-btn-green" id="incSend">' +
               esc(INC_SEND_LABEL) + '</button>');
      }
    }
    /* THE APPROVE STEP STAYS ON SCREEN ONCE IT IS DONE — grayed, not removed (Sky, 2026-09-15:
       "after I approve it, the Approve button should be grayed out since that step is done").
       It used to vanish on approval, so the row lost its first step at exactly the moment the
       other two lit up and stopped reading as a sequence. Same rule as the dead Print button
       before approval: a step that disappears teaches nobody where they are.
       Its OWN id, never `incApprove` — that id is wired to the approve handler, which on a record
       goes straight to printing. The date comes from the record itself (`format: 'approved'` and
       `imported_at`), so this needs nothing new from the engine; the 27 periods imported from the
       payout PDFs predate approval in Crew and say so instead. */
    if (isImported) {
      var doneWhy = d.format === 'approved'
        ? 'Approved' + (d.imported_at ? ' ' + String(d.imported_at).slice(0, 10) : '') +
          ' — the figures are frozen'
        : 'Paid before approvals moved into Crew — a closed record from the payout reports';
      h.push('<button type="button" class="gx-btn" id="incApproved" disabled title="' + esc(doneWhy) +
             '">Approved ✓</button>');
    }
    /* PRINT AND EXPORT ARE THE TRAILING PAIR, IN EVERY STATE — emitted here rather than inside the
       branches, which is what makes the row read as the sequence. They used to be scattered: the
       pending branch rendered no Print at all, so the step did not read as "not yet, and here is
       why", it simply vanished and came back later. One place, one rule, and the branches above are
       left to do the only thing that differs — whose turn it is to approve. */
    h.push(incStepBtn('incPrint', 'Print PDF', gate.ok ? 'gx-btn-green' : '', gate));
    h.push(incStepBtn('incCsv', 'Export Payroll CSV (Capstone)', '', gate));
    /* Gated on d.can_edit, which is the SAME flag the attendance ticks and SPIFF cells use — false
       on an imported period and false while one is locked pending approval. Deriving the button
       from it rather than re-deciding here is what stops the import offering a write the route
       behind it would refuse. */
    if (d.can_edit) {
      h.push('<button type="button" class="gx-btn" id="incAtt" ' +
             'title="Import Mike\'s attendance bonus list for this period">Import attendance…</button>');
    }
    /* BREAK GLASS — reopen a period that has already been approved.
       Approver-only, and last in the row on purpose: it is not part of the ordinary flow, it is the
       thing you reach for when the ordinary flow has already finished and was wrong. Styled as a
       quiet link rather than a button, because everything that looks like a button on this screen
       is something you press every fortnight and this is not. */
    if (isImported && d.can_approve) {
      h.push('<button type="button" class="crew-inc-glass" id="incReopen" ' +
             'title="Reopen this period so its figures can be corrected">Reopen…</button>');
    }
    /* START THE REHEARSAL AGAIN. Without it the practice period is single-use: approving freezes
       it exactly as approving a real one does, and the second person to want a run-through would
       find a closed record and nothing to practice on.
       Editor-level, not approver-level — preparing is Mike's job and so is rehearsing it, and this
       has never touched anything that paid anybody. It renders ONLY on a practice period, so the
       one button in this app that deletes rows cannot be reached from a screen where deleting rows
       would mean something. */
    /* `can_reset_practice`, not `can_edit`: resetting is a ROLE question and the route behind it
       clears tabs rather than touching a pay period. Gated on can_edit the button disappeared the
       moment practice was approved — which is precisely when somebody wants another run-through,
       and would have left Reopen (approver-only) as the only way back for a preparer. */
    if (incIsPractice(d) && d.can_reset_practice) {
      h.push('<button type="button" class="crew-inc-glass" id="incPracticeReset" ' +
             'title="Clear the practice period and start the run-through again">' +
             'Reset practice…</button>');
    }
    /* WHY THE ROW IS GREY, once, at the end — not only in a tooltip on each dead button, which is
       invisible to anyone not hovering, and reads as a broken app. Suppressed when a branch above
       has already explained itself: the preparer waiting on the approver is told exactly that, and
       a second line repeating it in other words is noise on the screen Sky asked to be quieter. */
    if (!gate.ok && !said) h.push('<span class="crew-inc-wait">' + esc(gate.why) + '</span>');
    h.push('</div>');

    /* A returned period carries the reason it came back. It sits with the buttons rather than in a
       toast, because the person who has to act on it is not the person who was looking when it
       arrived. */
    /* A REOPENED period is not a SENT-BACK one, and the banner used to call it that. Both sit in
       `draft` with a note, but one was never approved and the other was approved, paid, and then
       deliberately un-paid — which is the more serious of the two and was reading as the milder.
       The offer to see what was voided sits inside it, because the figures somebody was already
       paid are the context for every number now on the screen. */
    /* IN TWO SECTIONS — ALLOWED, AND STILL WORTH SAYING. Sky, 2026-09-02: somebody who floats CAN
       earn on the shifts they cover, so both rows paying is the intended behavior, not a fault.
       It is surfaced anyway because it is rare and because the same shape would appear if a row
       were mis-attributed — the reader needs to see it once and recognise it, rather than find two
       bonuses for one person while checking something else. Gold, not red: a thing to notice, not
       a thing that is wrong. */
    h.push(incCoverBanner(d));
    if (d.dual_role && d.dual_role.length) {
      h.push('<div class="crew-inc-returned crew-inc-dual"><strong>Also worked the floor:</strong> ' +
             esc(d.dual_role.map(function (x) {
               return x.name + ' (' + x.sections.join(' + ') + ')';
             }).join(', ')) +
             ' — each row earns on its own merits, which is intended. Worth a look only if a row ' +
             'looks mis-attributed.</div>');
    }
    if (wf.status === 'draft' && wf.voided) {
      h.push('<div class="crew-inc-returned crew-inc-glassnote"><strong>Reopened:</strong> ' +
             esc(String(wf.note).replace(/^VOIDED:\s*/, '')) +
             (d.can_approve ? ' <button type="button" class="crew-inc-glasslink" id="incVoided">' +
                              'See what was voided</button>' : '') +
             '</div>');
    } else if (wf.status === 'draft' && wf.note) {
      h.push('<div class="crew-inc-returned"><strong>Sent back' +
             (wf.decided_by ? ' by ' + esc(wf.decided_by) : '') + ':</strong> ' + esc(wf.note) + '</div>');
    }
    return h.join('');
  }

  /* ONE COLUMN GRID ACROSS ALL THREE TABLES, so the money block lines up down the whole screen.
     Ratios rather than pixels: the handoff's widths are from a 1354px table, and expressing them
     as percentages keeps the alignment at any pane width. `rule` marks the two vertical hairlines
     — identity | performance | money. */
  var INC_COLS = [
    { w: 186, rule: false },  // 1  name
    { w: 143, rule: false },  // 2  store
    { w: 115, rule: true  },  // 3  target / txn
    { w: 115, rule: false },  // 4  sales
    { w: 88,  rule: false },  // 5  % goal
    { w: 99,  rule: false },  // 6  discount
    { w: 93,  rule: false },  // 7  aov
    { w: 99,  rule: false },  // 8  attendance
    { w: 110, rule: false },  // 9  spiff
    { w: 99,  rule: true  },  // 10 bonus
    { w: 88,  rule: false },  // 11 $/hr
    { w: 119, rule: false }   // 12 payroll
  ];
  var INC_TOTAL_W = INC_COLS.reduce(function (a, c) { return a + c.w; }, 0);
  function incColW(i) { return (INC_COLS[i].w / INC_TOTAL_W * 100).toFixed(3) + '%'; }
  /* A header cell in slot `i`. The width lives on the header, per the handoff, so table-layout
     fixed has one place to read it from. */
  function incTh(i, label, align) {
    return '<th class="' + (align || '') + (INC_COLS[i].rule ? ' rule' : '') +
           (label === 'Payroll' ? ' crew-inc-payh' : '') +
           '" style="width:' + incColW(i) + '">' + esc(label) + '</th>';
  }
  /* ATTENDANCE, ON A CLOSED PERIOD AS WELL AS A LIVE ONE.
     A closed period used to show an em dash for EVERYONE, because the frozen record has no
     attendance column — HISTORY_HEADERS never carried one — and the imported payload never
     included the inputs. So the fortnight Mike had just spent ticking read back as though nobody
     had earned it. The engine now sends `inputs` for a closed period too, and this renders the
     same ✓ the live view does.

     THE GLYPHS ARE NOT NEW. The print stylesheet has always rendered the live checkbox as ✓ when
     ticked and — when not (`.crew-inc-att::after`), so ✓/— is already what this column means on
     paper. Reusing `crew-inc-hit` for the tick gets the same green (#0a7a3d, bold) on screen and
     in the PDF, from rules that already exist and are already covered by print_css_test.js.

     WHY — IS HONEST FOR BOTH "no" AND "no record", which is the one thing worth being careful
     about here. On a CLOSED period the two have the same meaning: the bonus is frozen, and it was
     computed by incCalcBud_ reading this same tab, where an absent row and an unticked one both
     yield no attendance bonus. So — says "did not get the attendance bonus", which is true either
     way, rather than making a claim about the person.
     The case that would mislead is a period with NO attendance record at all — the 27 imported
     from the payout PDFs, which DID pay attendance bonuses but recorded no per-person answer.
     A column of dashes there reads as "nobody earned it". That is said out loud at period level
     instead (see incAttUnrecorded), because it is a fact about the period, not about a person. */
  function incAttCell(b, i, isImported, editable) {
    if (!isImported) {
      return incTd(7, '<input type="checkbox" class="crew-inc-att" data-k="' +
                      esc(incKey(b)) + '"' + (i.att ? ' checked' : '') +
                      (editable ? '' : ' disabled') + ' aria-label="100% attendance">', 'c');
    }
    return i.att
      ? incTd(7, '<span title="100% attendance — earned the attendance bonus">✓</span>',
              'c crew-inc-hit')
      : incTd(7, '<span class="crew-inc-zero" title="No attendance bonus in this period\'s ' +
                 'frozen figures">—</span>', 'c');
  }

  /* True when a closed period carries no per-person attendance answer at all — every one of the 27
     imported from the payout PDFs. Deliberately "did anybody get a row", not "did anybody tick":
     a period where the answer really was no for everyone HAS rows and must keep reading as a real
     column of dashes, not as an unrecorded one. */
  function incAttUnrecorded(d, isImported) {
    if (!isImported) return false;
    var inputs = (d && d.inputs) || {};
    for (var k in inputs) if (Object.prototype.hasOwnProperty.call(inputs, k)) return false;
    return true;
  }

  function incTd(i, inner, cls) {
    return '<td class="' + (cls || '') + (INC_COLS[i].rule ? ' rule' : '') + '">' + inner + '</td>';
  }
  /* Met or missed — the contrast IS the information, so a miss recedes rather than just not
     being green. Passing null means "no bar to clear", which reads as neither. */
  function incGoal(hit) { return hit == null ? '' : (hit ? 'crew-inc-hit' : 'crew-inc-miss'); }

  /* THE PAYROLL CELL — the only figure on this screen that a human can overrule, so the only one
     that has to say when a human did.
     AMBER, not green or red: a manually-set figure is neither good news nor an error, it is a
     decision, and the suite already uses gold for "a person did this and you should know". The
     tooltip carries what the math said, what was paid, and why — because a year from now the
     question is never "what is this number", it is "why does it disagree with the arithmetic".
     Imported rows carry their own frozen note (`override_note`) rather than a live input, since
     that period is what was paid and nothing is recomputed for it. */
  function incPayCell(row, calc, isImported, breakdown) {
    var computed = isImported ? calc.payroll
                 : (calc.payroll == null ? calc.bonus : calc.payroll);
    var i = (!isImported && row) ? incInput(incInputs(), incKey(row), row) : null;
    var paid = isImported ? computed : incPaid(computed, i);
    var note = isImported ? String(row && row.override_note || '')
                          : (i && i.payrollOverride != null ? String(i.overrideNote || '') : '');
    var was  = isImported ? (row && row.computed_payroll) : computed;
    var over = !!note && paid !== was;
    var canOver = !isImported && !!inc.data && !!inc.data.can_approve && !!inc.data.can_edit;

    if (computed == null && !over) {
      return '<td class="crew-inc-pay"><span class="crew-inc-zero" ' +
             'title="No payroll column in this report">—</span></td>';
    }
    /* THE BREAKDOWN SURVIVES. It is how anybody checks a figure — "sales $300 · discount $100 ·
       AOV $50 · team attendance $75" is the whole argument for the number — and an override is a
       reason ON TOP of that argument, not a replacement for it. Dropping it would make the one cell
       a human can change the only cell nobody can check. */
    var tip = over
      ? 'Manually set to ' + m2(paid) + ' — the math computes ' + m2(was || 0) + '. ' + note +
        (breakdown ? ' · ' + breakdown : '')
      : (breakdown || '');
    return '<td class="crew-inc-pay' + (over ? ' crew-inc-over' : '') + '"' +
           (tip ? ' title="' + esc(tip) + '"' : '') + '>' + incDash(paid) +
           (over ? '<span class="crew-inc-overdot" aria-label="manually set">◆</span>' : '') +
           (canOver ? '<button type="button" class="crew-inc-payedit" data-pay="' + esc(incKey(row)) +
                      '" data-name="' + esc(incName(row)) + '" data-computed="' +
                      esc(String(was == null ? '' : was)) + '" data-current="' +
                      esc(String(paid == null ? '' : paid)) + '" data-note="' + esc(note) +
                      '" title="Record what was actually paid" ' +
                      'aria-label="Override payroll for ' + esc(incName(row)) + '">✎</button>' : '') +
           '</td>';
  }

  /* $/hr, saying WHICH divisor it used. Two people on the same bonus now show different figures
     depending on whether their hours were imported, and a column that changes for reasons the
     screen does not state is a column people stop trusting. The hover names the number and where
     it came from; a row on the flat figure says so rather than staying silent about it. */
  function incHrCell(c, row, T) {
    var flat = (T && T.hoursPerPeriod) || 80;
    var tip = '';
    /* NO TOOLTIP ON AN IMPORTED ROW (row is null there) — that figure is what was PAID, and naming
       a divisor today would explain it with arithmetic nobody ran. Same reason the payroll cell
       drops its breakdown on those rows.
       NO TOOLTIP ON A DASH EITHER. A zero or absent $/hr renders as a muted em-dash so the eye can
       skip it, and hanging "$0.00 ÷ the flat 80-hour figure" off it puts the very money-shaped
       string back into the markup that the dash exists to keep out. */
    if (row && c.hr) {
      var i = incInput(incInputs(), incKey(row), row);
      var real = i && i.hours != null && isFinite(i.hours) && i.hours > 0;
      tip = ' title="' + esc(
        real ? m2(c.bonus) + ' ÷ ' + i.hours + ' hours worked (imported timecard)'
             : m2(c.bonus) + ' ÷ the flat ' + flat + '-hour figure — no timecard imported for this person') + '"';
    }
    return '<td class="crew-inc-zero' + (INC_COLS[10].rule ? ' rule' : '') + '"' + tip + '>' +
           incDash(c.hr, m2) + '</td>';
  }

  /* "Current period · closes in 3 days · 13 people" — all derived from what is already loaded,
     never a new fetch. On a closed or imported period the middle clause is the window instead,
     because "closes in -4 days" is nonsense and silence is worse. */
  function incFacts(d, buds, mgrs, withAdmin) {
    /* `withAdmin` is false only in the one-store view, where the admin is not in the list. Undefined
       (every older caller) keeps counting them. */
    var n = (buds || []).length + (mgrs || []).length + (d.admin && withAdmin !== false ? 1 : 0);
    var people = n + (n === 1 ? ' person' : ' people');
    var pp = d.payPeriod || {};
    /* Checked BEFORE `imported`: an approved practice period is served from a history tab and would
       otherwise read "Imported", which is the one word on this screen that means "this was paid". */
    if (incIsPractice(d)) return 'Practice · ' + people;
    if (d.source === 'imported') return 'Imported · ' + people;
    /* GX Core's pre-computed copy, not a calculation made just now (2026-09-15). Said on the screen
       so a figure that moves on the next load reads as newer sales, not as a bug. */
    var asOf = (d.perf_source === 'snapshot' && d.perf_age_minutes != null)
      ? ' · sales as of ' + (d.perf_age_minutes < 1 ? 'just now' : d.perf_age_minutes + ' min ago') : '';
    people += asOf;
    if (!pp.current) return 'Closed period · ' + people;
    var end = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(pp.end || ''));
    if (!end) return 'Current period · ' + people;
    var days = Math.ceil((Date.UTC(+end[1], +end[2] - 1, +end[3], 12) -
                          Date.UTC(new Date().getFullYear(), new Date().getMonth(),
                                   new Date().getDate(), 12)) / 86400000);
    var when = days > 1 ? 'closes in ' + days + ' days'
             : days === 1 ? 'closes tomorrow'
             : days === 0 ? 'closes today' : 'closed';
    return 'Current period · ' + when + ' · ' + people;
  }

  function incInputs() { return (inc.data && inc.data.inputs) || {}; }

  /* ── The practice pay period, from the browser's side ───────────────────────────────────────
     The engine hands back a period whose `pp_start` is a KEY ('practice-2026-08-17'), not a date,
     and rewrites payPeriod.start to it — which is what lets every save, send, approve and reopen
     path here keep posting `payPeriod.start` without knowing practice exists.

     What the browser DOES have to know is that a key is not a date. Two things read pay-period
     strings as dates: the human label in the picker, and the print/export filenames. Both go
     through incPPDate, so a practice period reads as the fortnight it rehearses instead of as
     '' — which is what an un-stripped key produced, and it fails SILENTLY in exactly the place
     this app has already been bitten twice (a payroll document named after nothing). */
  /* KEYED ON `practice`, NOT ON `source` — and that distinction is the fix of 2026-09-09.
     `source` says where the figures come from ('live' or 'imported') and nothing else; `isImported`
     is derived from it and guards every money path on this screen. Reading practice OFF it gave
     that flag a third value the guards do not know, so an approved practice period was recomputed
     by the live math over frozen rows with no target — $2,220 on screen against a record frozen at
     $970, with Approve offered on a period already approved.
     `practice` is set on BOTH shapes, so this answers "whose figures are these" without touching
     the question of how to read them. */
  function incIsPractice(d) { return !!(d && d.practice); }
  function incPPDate(pp) { return String(pp || '').replace(/^practice-/, ''); }

  var INC_MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  /* "Aug 17 – Aug 30, 2026" rather than "2026-08-17 → 2026-08-30". The ISO form is what the
     engine speaks; this is what a person reads. The print-only twin keeps the plain text. */
  function incPeriodLabel(a, b) {
    a = incPPDate(a);
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(a || '')),
        n = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b || ''));
    if (!m || !n) return (a || '') + ' → ' + (b || '');
    return INC_MONTHS[+m[2] - 1] + ' ' + (+m[3]) + ' – ' +
           INC_MONTHS[+n[2] - 1] + ' ' + (+n[3]) + ', ' + n[1];
  }

  /* This period's SPIFF across managers and budtenders, from the same calc results the tables
     render — live rows computed, imported rows as frozen. The admin row carries none.
     `any` is false only when no row states a SPIFF figure at all (the 2025-08-04 report has no
     such column), which is "not recorded" and must not print as $0. A stated 0 is a real zero. */
  function incSpiffTotal(calcs) {
    var total = 0, any = false;
    (calcs || []).forEach(function (c) {
      if (!c || c.spiff === null || c.spiff === undefined || c.spiff === '') return;
      any = true;
      total += Number(c.spiff) || 0;
    });
    return { total: Math.round(total * 100) / 100, any: any };
  }

  /* WHAT STAFF HAVE BEEN PAID, EVERY APPROVED PERIOD TO DATE (Sky, 2026-09-14). The engine sums the
     frozen history (`incentiveToDate_`) — never a recompute, never the running period, never
     practice — so these do not move when the period picker does.
     SLIM CHIPS IN THE TITLE ROW, not tiles (Sky, 2026-09-15). The "To date" label is what keeps them
     from being read as this period's figures, which sit in the tiles just below; the full span is on
     hover rather than printed.
     THE THREE ADD UP. Performance is what the company paid (the Capstone figure, overrides
     included), SPIFF is what vendors funded, and Total is the two together. SPIFF is not a slice of
     Performance, and a row of figures side by side is read as a sum anyway. */
  function incToDateHtml(t) {
    if (!t || !t.periods) return '';
    /* BOTH YEARS, unlike incPeriodLabel: a fortnight never crosses one worth naming, but this span
       does, and "Aug 4 – Aug 30, 2026" reads as one month of this year rather than thirteen. */
    function day(iso) {
      var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
      return m ? INC_MONTHS[+m[2] - 1] + ' ' + (+m[3]) + ', ' + m[1] : String(iso || '');
    }
    var span = 'All approved pay periods · ' + day(t.first_start) + ' – ' + day(t.last_end) + ' · ' +
               t.periods + ' approved pay period' + (t.periods === 1 ? '' : 's');
    function chip(v, label, cls) {
      return '<span class="crew-inc-kpi' + (cls ? ' ' + cls : '') + '"><b>' + esc(m0(v)) + '</b>' +
             esc(label) + '</span>';
    }
    return '<span class="crew-inc-todate" title="' + esc(span) + '">' +
      '<span class="crew-inc-todate-cap">To date</span>' +
      chip(t.performance, 'Performance bonus') +
      chip(t.spiff, 'SPIFF') +
      chip(t.total, 'Total incentives', 'is-total') +
      '</span>';
  }

  function incPeriodSelect(d) {
    var opts = (d.periods || []).map(function (p) {
      var lbl = incPeriodLabel(p.pp_start, p.pp_end) +
                (p.source === 'imported' ? '  · as paid'
               : p.source === 'practice' ? '  · PRACTICE — not real pay' : '');
      return '<option value="' + esc(p.pp_start) + '"' +
             (p.pp_start === (d.pp_start || (d.payPeriod && d.payPeriod.start)) ? ' selected' : '') +
             '>' + esc(lbl) + '</option>';
    }).join('');
    var cur = d.pp_start || (d.payPeriod && d.payPeriod.start) || '';
    var end = d.pp_end || (d.payPeriod && d.payPeriod.end) || '';
    var list = d.periods || [], at = 0;
    for (var i = 0; i < list.length; i++) if (list[i].pp_start === cur) { at = i; break; }
    /* Newest first, so `‹` is older and `›` is newer; both disable at the ends rather than
       wrapping, which on a period picker would be a way to lose your place. */
    return '<span class="crew-inc-per">' +
      '<button type="button" class="crew-inc-nav l" id="incPrev"' +
        (at >= list.length - 1 ? ' disabled' : '') + ' aria-label="Older period">‹</button>' +
      '<select id="incPeriod" aria-label="Pay period">' + opts + '</select>' +
      '<button type="button" class="crew-inc-nav r" id="incNext"' +
        (at <= 0 ? ' disabled' : '') + ' aria-label="Newer period">›</button></span>' +
      '<span class="crew-inc-printpp">' + (incIsPractice(d) ? 'PRACTICE — ' : '') +
        'Pay period ' + esc(incPPDate(cur)) + ' → ' + esc(end) + '</span>';
  }

  /* ── The one-store view ─────────────────────────────────────────────────────────────────────
     Rows for one store, by the registry's key. A floater is booked to corporate by the fold, so
     they appear in no store's view — the same place they sit on the all-store screen. */
  function incInStore(rows, storeId) {
    return (rows || []).filter(function (r) { return incStoreId(r) === storeId; });
  }
  /* The store's printed name: the registry first, then whatever a row of that store carried, and
     only then the bare id — so an unknown id in a hand-typed link still says something. */
  function incStoreLabel(storeId, rows) {
    var reg = '';
    try { reg = (window.GXStores && GXStores.name && GXStores.name(storeId)) || ''; } catch (e) { reg = ''; }
    if (reg) return reg;
    var hit = incInStore(rows, storeId)[0];
    return (hit && (hit.storeName || hit.store_label)) || storeId;
  }
  /* Stores to offer = the stores that have people in THIS payload (never a typed-in list), in the
     screen's own store order. The chosen store is always offered, even with nobody in it, so the
     select cannot silently show "All stores" for a link that asked for something else. */
  function incStoreOptions(rows, chosen) {
    var seen = Object.create(null), out = [];
    incByStore(rows).forEach(function (r) {
      var id = incStoreId(r);
      if (!id || id === 'corporate' || seen[id]) return;
      seen[id] = true; out.push({ id: id, name: incStoreLabel(id, rows) });
    });
    if (chosen && !seen[chosen]) out.push({ id: chosen, name: incStoreLabel(chosen, rows) });
    return out;
  }
  function incStoreSelect(chosen, rows) {
    var opts = incStoreOptions(rows, chosen).map(function (o) {
      return '<option value="' + esc(o.id) + '"' + (o.id === chosen ? ' selected' : '') + '>' +
             esc(o.name) + '</option>';
    }).join('');
    return '<span class="crew-inc-per crew-inc-storepick"><select id="incStore" aria-label="Store">' +
           '<option value=""' + (chosen ? '' : ' selected') + '>All stores</option>' + opts +
           '</select></span>';
  }
  /* What the one-store page offers instead of the period's steps: print this page, and go back.
     Print is NOT behind the payout gate — that gate orders the steps of CLOSING a period, and this
     page is a review copy; it prints on a running period too, which is when a manager review is
     most useful. The page says which period and how far along it is in its own heading. */
  function incStoreActions(d) {
    return '<div class="crew-inc-actions">' +
           '<button type="button" class="gx-btn gx-btn-green" id="incStorePrint">Print this store</button>' +
           '<button type="button" class="gx-btn" id="incAllStores">All stores</button></div>';
  }

  function incSecHead(label, n, extra) {
    return '<div class="crew-inc-sec"><b>' + esc(label) + '</b><span class="crew-inc-seccount">' +
           n + (n === 1 ? ' person' : ' people') + '</span>' + (extra || '') + '</div>';
  }

  function incAdminTable(a, calc, isImported) {
    var pay = calc.payroll == null ? calc.bonus : calc.payroll;
    var admTipText = isImported ? '' : pct1(calc.pct) + ' of target — tier ' + m0(calc.tier) +
              ', capped at ' + m0((a.stores || 0) * 50);
    /* Admin uses the SAME twelve slots and leaves its unused ones EMPTY rather than stretching to
       fill — stretching is what broke the alignment with the two tables below it. */
    return incSecHead('Admin', 1) +
      '<div class="crew-inc-wrap"><table class="crew-inc-tbl"><thead><tr>' +
        incTh(0, 'Name', 'l') + incTh(1, '', 'l') + incTh(2, 'Target') + incTh(3, 'Actual') +
        incTh(4, '% Goal') + incTh(5, '') + incTh(6, '') + incTh(7, '') + incTh(8, '') +
        incTh(9, 'Bonus') + incTh(10, '$/hr') + incTh(11, 'Payroll') +
      '</tr></thead><tbody><tr>' +
        incTd(0, esc(incName(a)), 'l crew-inc-name') + incTd(1, '', 'l') +
        incTd(2, incTargetCell(a.target), 'crew-inc-bar') + incTd(3, incDash(a.actual || a.sales)) +
        incTd(4, calc.pct == null ? '—' : esc(pct1(calc.pct)),
              calc.pct == null ? 'crew-inc-zero' : incGoal(calc.pct >= 100)) +
        '<td colspan="4"></td>' +
        incTd(9, incDash(calc.bonus)) +
        incTd(10, incDash(calc.hr == null ? (calc.bonus || 0) / 80 : calc.hr, m2), 'crew-inc-zero') +
        incPayCell(a, calc, isImported, admTipText) +
      '</tr></tbody></table></div>';
  }

  function incMgrHead() {
    return '<thead><tr>' + incTh(0, 'Manager', 'l') + incTh(1, 'Store', 'l') + incTh(2, 'Target') +
      incTh(3, 'Sales') + incTh(4, '% Goal') + incTh(5, 'Discount') + incTh(6, 'AOV') +
      incTh(7, 'Team att.') + incTh(8, 'SPIFF') + incTh(9, 'Bonus') + incTh(10, '$/hr') +
      incTh(11, 'Payroll') + '</tr></thead>';
  }

  function incMgrTable(mgrs, calcOf, isImported, editable, T) {
    var rows = incByStore(mgrs).map(function (m) {
      var c = calcOf(m);
      var dp = incDiscPct(m);
      var goal = T ? T.budtender.discountMaxPct : null;
      var mgrTipText = isImported ? '' :
        'sales ' + m0(c.salesB) + ' · discount ' + m0(c.discB) + ' · AOV ' + m0(c.aovB) +
        ' · team attendance ' + m0(c.teamA);
      return '<tr>' +
        incTd(0, esc(incName(m)), 'l crew-inc-name') +
        incTd(1, incDot(m) + incStoreName(m), 'l') +
        incTd(2, incTargetCell(m.target), 'crew-inc-bar') +
        incTd(3, incDash(m.sales)) +
        incTd(4, c.pct == null ? '—' : esc(pct1(c.pct)),
              c.pct == null ? 'crew-inc-zero' : incGoal(c.pct >= 100)) +
        incTd(5, esc(pct2(dp)), goal == null ? '' : incGoal(dp <= goal)) +
        incTd(6, esc(m2(m.aov)), T ? incGoal(m.aov >= T.manager.aovTarget) : '') +
        incTd(7, incDash(c.teamA)) +
        incSpiffCell(m, c, editable, 8) +
        incTd(9, incDash(c.bonus)) +
        incHrCell(c, isImported ? null : m, T) +
        incPayCell(m, c, isImported, mgrTipText) + '</tr>';
    }).join('');
    return incSecHead('Managers', mgrs.length) +
      '<div class="crew-inc-wrap"><table class="crew-inc-tbl">' + incMgrHead() +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  function incBudRow(b, calcOf, isImported, editable, T) {
    var c = calcOf(b);
    var dp = incDiscPct(b);
    var budTipText = isImported ? '' :
      (c.qual ? 'qualified' : 'did not qualify — ' + (b.txn || 0) + ' transactions') +
      ' · AOV ' + m0(c.aovB) + ' · discount ' + m0(c.disB) + ' · attendance ' + m0(c.attB);
    var i = incInput(incInputs(), incKey(b), b);
    return '<tr>' +
      incTd(0, esc(incName(b)) +
               /* A merged row must say so and say what it merged, or its transaction count looks
                  wrong against any per-store report somebody checks it against. */
               (b.folded_from && b.folded_from.length
                 ? '<span class="crew-inc-folded" title="' +
                   esc('Floater — ' + b.folded_from.join(' + ') + ' merged into one row') +
                   '">merged</span>' : ''),
            'l crew-inc-name') +
      incTd(1, incDot(b) + incStoreName(b), 'l') +
      incTd(2, esc(String(b.txn || 0)), isImported ? '' : incGoal(!!c.qual)) +
      incTd(3, incDash(b.sales)) +
      /* Discount spans slots 5+6: budtenders have no % Goal, and leaving a hole there would put
         every figure after it out of step with the two tables above. */
      '<td colspan="2" class="' + (T ? incGoal(dp <= T.budtender.discountMaxPct) : '') + '">' +
        esc(pct2(dp)) + '</td>' +
      incTd(6, esc(m2(b.aov)), T ? incGoal(b.aov >= T.budtender.aovTarget) : '') +
      incAttCell(b, i, isImported, editable) +
      incSpiffCell(b, c, editable, 8) +
      incTd(9, incDash(c.bonus)) +
      incHrCell(c, isImported ? null : b, T) +
      incPayCell(b, c, isImported, budTipText) + '</tr>';
  }

  function incBudTable(buds, calcOf, isImported, editable, T) {
    var head = '<thead><tr>' + incTh(0, 'Name', 'l') + incTh(1, 'Store', 'l') + incTh(2, 'Txn') +
      incTh(3, 'Sales') + '<th class="" style="width:' +
      ((INC_COLS[4].w + INC_COLS[5].w) / INC_TOTAL_W * 100).toFixed(3) + '%" colspan="2">Discount</th>' +
      incTh(6, 'AOV') + incTh(7, 'Att.', 'c') + incTh(8, 'SPIFF') + incTh(9, 'Bonus') +
      incTh(10, '$/hr') + incTh(11, 'Payroll') + '</tr></thead>';

    var rows;
    buds = incByStore(buds);
    if (incGrouped && !isImported) {
      /* Groups in alphabetical store order (incByStore); within a store the rows keep the order
         the engine sent them. */
      var order = [], by = Object.create(null);
      buds.forEach(function (b) {
        var k = incStoreId(b) || '(none)';
        if (!by[k]) { by[k] = []; order.push(k); }
        by[k].push(b);
      });
      rows = order.map(function (k) {
        var first = by[k][0];
        return '<tr class="crew-inc-grouprow"><td colspan="12">' + incDot(first) +
               '<span class="crew-inc-grouplbl">' + incStoreName(first) + '</span>' +
               '<span class="crew-inc-groupn">' + by[k].length + '</span></td></tr>' +
               by[k].map(function (b) { return incBudRow(b, calcOf, isImported, editable, T); }).join('');
      }).join('');
    } else {
      rows = buds.map(function (b) { return incBudRow(b, calcOf, isImported, editable, T); }).join('');
    }

    var toggle = isImported ? '' :
      '<button type="button" class="crew-inc-group' + (incGrouped ? ' is-on' : '') +
      '" id="incGroupBy">' + (incGrouped ? 'Grouped by store' : 'Group by store') + '</button>';
    return incSecHead('Budtenders', buds.length, toggle) +
      '<div class="crew-inc-wrap"><table class="crew-inc-tbl">' + head +
      '<tbody>' + rows + '</tbody></table></div>';
  }

  function incSpiffCell(r, c, editable, slot) {
    var key = incKey(r);
    var earned = c.spiffEarned, manual = c.spiffManual;
    var overridden = manual != null && earned != null && manual !== earned;
    var unlocked = incUnlocked[key];

    var ruleCls = INC_COLS[slot].rule ? ' rule' : '';
    if (unlocked && editable) {
      return '<td class="crew-inc-over' + ruleCls + '"><input type="number" min="0" step="5" ' +
             'class="crew-inc-spiff" data-k="' + esc(key) + '" value="' + esc(String(c.spiff || 0)) +
             '" aria-label="Override SPIFF for ' + esc(incName(r)) + '" autofocus></td>';
    }

    var edit = editable
      ? '<button type="button" class="crew-inc-edit" data-edit="' + esc(key) + '" ' +
        'data-name="' + esc(incName(r)) + '" data-measured="' + esc(String(earned == null ? '' : earned)) +
        '" title="Override this figure" aria-label="Override SPIFF for ' + esc(incName(r)) + '">✎</button>'
      : '';
    var revert = (overridden && editable)
      ? '<button type="button" class="crew-inc-revert" data-revert="' + esc(key) + '" ' +
        'title="' + esc('Put back the measured figure (' + mSpiff(earned) + ')') + '" ' +
        'aria-label="Restore the measured SPIFF">↺</button>'
      : '';

    if (overridden) {
      return '<td class="crew-inc-over' + ruleCls + '" title="' +
             esc('SPIFF measured ' + mSpiff(earned) + ' — overridden to ' + mSpiff(manual)) + '">' +
             esc(mSpiff(c.spiff)) + revert + '</td>';
    }
    if (!c.spiff) return '<td class="crew-inc-zero' + ruleCls + '">—' + edit + '</td>';
    return '<td class="crew-inc-hit' + ruleCls + '" title="Earned on the SPIFF programs running this period">' +
           esc(mSpiff(c.spiff)) + edit + '</td>';
  }

  function incWire(host, d, isImported, editable) {
    var sel = host.querySelector('#incPeriod');
    if (sel) sel.addEventListener('change', function () { loadIncentive(sel.value); });
    var ss = host.querySelector('#incStore');
    if (ss) ss.addEventListener('change', function () { inc.store = ss.value; paintIncentive(); });
    var sp0 = host.querySelector('#incStorePrint');
    if (sp0) sp0.addEventListener('click', function () { window.print(); });
    var al = host.querySelector('#incAllStores');
    if (al) al.addEventListener('click', function () { inc.store = ''; paintIncentive(); });
    /* The arrows step the same array the select holds — one source of truth for what exists. */
    function step(delta) {
      var list = (d.periods || []), cur = d.pp_start || (d.payPeriod && d.payPeriod.start);
      for (var i = 0; i < list.length; i++) {
        if (list[i].pp_start !== cur) continue;
        var next = list[i + delta];
        if (next) loadIncentive(next.pp_start);
        return;
      }
    }
    var pv = host.querySelector('#incPrev');
    if (pv) pv.addEventListener('click', function () { step(1); });     // newest first: + is older
    var nx = host.querySelector('#incNext');
    if (nx) nx.addEventListener('click', function () { step(-1); });
    var gb = host.querySelector('#incGroupBy');
    if (gb) gb.addEventListener('click', function () { incGrouped = !incGrouped; paintIncentive(); });
    var csv = host.querySelector('#incCsv');
    if (csv) csv.addEventListener('click', function () { incExportCsv(d, isImported); });
    var pr = host.querySelector('#incPrint');
    if (pr) pr.addEventListener('click', function () { incPrintWithName(d); });
    var ap = host.querySelector('#incApprove');
    if (ap) ap.addEventListener('click', function () { incApproveAndPrint(d, isImported); });
    var sd = host.querySelector('#incSend');
    if (sd) sd.addEventListener('click', function () { incSendForApproval(d); });
    var rt = host.querySelector('#incReturn');
    if (rt) rt.addEventListener('click', function () { incSendBack(d); });
    var gr = host.querySelector('#incGear');
    if (gr) gr.addEventListener('click', function () { incTray(d); });
    var ai = host.querySelector('#incAtt');
    if (ai) ai.addEventListener('click', function () { attImport(d); });
    var rp = host.querySelector('#incReopen');
    if (rp) rp.addEventListener('click', function () { incReopen(d); });
    var pr = host.querySelector('#incPracticeReset');
    if (pr) pr.addEventListener('click', function () { incPracticeReset(d); });
    var vd = host.querySelector('#incVoided');
    if (vd) vd.addEventListener('click', function () { incVoidedPanel(d); });
    var bk = host.querySelector('#incBack');
    if (bk) bk.addEventListener('click', function () { incSetAway(false, bk); });
    /* Wired BEFORE the `if (!editable) return` below, like the other approver controls: the pencil
       only renders when can_approve && can_edit, so the render decides who sees it and this just
       connects what is there. */
    Array.prototype.forEach.call(host.querySelectorAll('.crew-inc-payedit'), function (btn) {
      btn.addEventListener('click', function () { incPayOverride(btn); });
    });
    var rf = host.querySelector('#incSpiffRefresh');
    if (rf) rf.addEventListener('click', function () { incSpiffRefresh(rf); });
    if (!editable) return;
    /* Live, like the roster: the checkbox commits on change. */
    Array.prototype.forEach.call(host.querySelectorAll('.crew-inc-att'), function (cb) {
      cb.addEventListener('change', function () { incSave(cb.getAttribute('data-k'), 'att', cb.checked ? '1' : ''); });
    });
    /* SPIFF: the pencil unlocks one cell after a confirm; the field itself commits like any other. */
    Array.prototype.forEach.call(host.querySelectorAll('.crew-inc-edit'), function (btn) {
      btn.addEventListener('click', function () {
        var name = btn.getAttribute('data-name');
        var meas = btn.getAttribute('data-measured');
        if (!window.confirm(
              'Override the SPIFF figure for ' + name + '?\n\n' +
              (meas === '' ? 'SPIFF has not measured anything for this person.'
                           : 'SPIFF measured $' + meas + '.') + '\n\n' +
              'This is a payroll figure. Overriding it changes what they are paid and what the ' +
              'Capstone export carries. Only do this when the vendor number genuinely differs from ' +
              'what was measured.')) return;
        incUnlocked[btn.getAttribute('data-edit')] = true;
        paintIncentive();
      });
    });
    Array.prototype.forEach.call(host.querySelectorAll('.crew-inc-revert'), function (btn) {
      btn.addEventListener('click', function () {
        var k = btn.getAttribute('data-revert');
        delete incUnlocked[k];
        /* An empty value clears the override; the math falls back to the measurement. */
        incSave(k, 'spiff', '');
      });
    });
    Array.prototype.forEach.call(host.querySelectorAll('.crew-inc-spiff'), function (inp) {
      var k = inp.getAttribute('data-k');
      function commit() {
        delete incUnlocked[k];                       // one unlock, one edit
        incSave(k, 'spiff', inp.value === '' ? '' : String(Number(inp.value) || 0));
      }
      inp.addEventListener('blur', commit);
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); inp.blur(); }
        if (e.key === 'Escape') { delete incUnlocked[k]; paintIncentive(); }
      });
      try { inp.focus(); inp.select(); } catch (e) {}
    });
  }

  /* The cache patch for one edit, in the shape the engine sends — written in ONE place because it
     is now applied twice: forward when the click happens, and backward if the save is refused. Two
     copies of this mapping would drift, and the direction that drifts is the one nobody exercises. */
  function incPatch_(cur, employeeId, field, value, note) {
    cur[employeeId] = cur[employeeId] || {};
    /* '' CLEARS an override — it must not become 0, which is itself a valid override meaning
       "they earned nothing". Storing null lets incInput fall back to the measurement. */
    cur[employeeId][field] = field === 'att' ? !!value
                           : (value === '' ? null : Number(value));
    if (field === 'payroll_override') {
      /* incInput reads camelCase off the cached inputs, so the local copy has to speak the same
         shape the engine sends — otherwise the cell repaints from the pre-save value and the
         override looks like it did not take until the next full load. */
      cur[employeeId].payrollOverride = value === '' ? null : Number(value);
      cur[employeeId].overrideNote = value === '' ? '' : (note || '');
    }
  }

  /* Which edit is the NEWEST for a given cell. Only the newest may roll itself back: a slow refusal
     landing after a later save has already succeeded would otherwise restore a value the server no
     longer holds, and the screen would then disagree with the sheet with nothing on it to say so. */
  var incEditSeq = {};

  /* THE SCREEN CHANGES ON THE CLICK, NOT ON THE SERVER'S ANSWER.
     This used to await the round trip before touching the cache or repainting, and Crew's own
     engine answers in ~2.1-2.9s warm. So ticking attendance did nothing visible for about two and a
     half seconds — the box flipped, because the browser flips it, and every figure the tick moves
     sat at its old value. One tick is worth $40 (the budtender's own attendance bonus plus the
     $25 their manager earns for them), and Mike ticks about forty of them per period.

     The second half was worse than the wait, and is the part that reads as broken rather than slow.
     `paintIncentive` rebuilds the whole table from the cache, so when the FIRST save landed it
     repainted every checkbox — including ones clicked since, whose saves were still in flight and
     whose cache entries were therefore still false. A box Mike had ticked two seconds earlier
     visually UNTICKED ITSELF, then came back when its own save landed. Reproduced against the real
     code at 2.5s latency before this was changed.

     So the patch is applied and painted immediately and the request is sent behind it. A refusal
     rolls the cache back, repaints, and says so — which is the honest ordering, because the thing
     that can fail is the write, not the arithmetic. */
  async function incSave(employeeId, field, value, note) {
    if (!inc.data || !employeeId) return;
    var pp = inc.data.payPeriod ? inc.data.payPeriod.start : inc.data.pp_start;
    var params = { token: token(), pp_start: pp, employee_id: employeeId, request_id: payRequestId() };
    params[field] = value;
    /* The figure and its reason go in ONE call. The engine refuses an override that has no reason,
       so sending them separately would make the first of the two saves fail on its own — and the
       order that works would depend on which one you happened to send first. */
    if (field === 'payroll_override') params.override_note = note == null ? '' : note;

    var cur = incInputs();
    var cell = employeeId + '\u0000' + field;
    var seq = incEditSeq[cell] = (incEditSeq[cell] || 0) + 1;
    /* Snapshot the whole row, not the one field: payroll_override writes three keys, and putting
       back only the one that was named would leave a cleared reason beside a restored figure. */
    var before = cur[employeeId] ? JSON.parse(JSON.stringify(cur[employeeId])) : null;

    incPatch_(cur, employeeId, field, value, note);
    paintIncentive();

    try {
      var r = await Engine.jsonp('incentive_save', params, { timeoutMs: 20000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'save failed');
      /* `already_applied` is a SUCCESS: an earlier attempt of this same click landed, and the engine
         is saying so rather than saving it twice. It also sends the person's inputs AS THEY ARE NOW —
         somebody may have changed them since — so the screen shows that rather than this click's
         value, and says so when the two differ. */
      if (r.already_applied && r.now && r.now.inputs && incEditSeq[cell] === seq) {
        var live = incInputs();
        var was = JSON.stringify(live[employeeId] || null);
        live[employeeId] = r.now.inputs;
        if (JSON.stringify(r.now.inputs) !== was) {
          paintIncentive();
          toast('That change had already been saved, and has since been changed again — showing the current value');
          return;
        }
      }
      toast(field === 'att' ? 'Attendance saved'
          : field === 'hours' ? (value === '' ? 'Hours cleared — back to the flat figure' : 'Hours saved')
          : field === 'payroll_override'
              ? (value === '' ? 'Override cleared — back to the computed figure'
                              : 'Recorded as paid — ' + m2(Number(value)))
          : 'SPIFF saved');
    } catch (e) {
      /* Stale refusal: something newer has since been sent for this same cell, and IT owns the
         value now. Still said out loud — a write that did not land is never silent — but the
         screen is left alone. */
      if (incEditSeq[cell] === seq) {
        var back = incInputs();
        if (before) back[employeeId] = before; else delete back[employeeId];
        paintIncentive();
      }
      toast('Could not save: ' + ((e && e.message) || 'unknown') + ' — put back', true);
    }
  }

  /* Payroll only — SPIFF is vendor-funded and must never reach Capstone. Same four columns the
     Leaderboard export produced, so the file that lands in payroll does not change shape. */
  function incExportCsv(d, isImported) {
    /* THE SAME GATE THE BUTTON READS, enforced where the file is actually made. `disabled` is a
       property of one DOM node; this is the file payroll imports, and a page left open across an
       un-approval, or any other route to this function, must not be able to produce it. */
    var gate = incPayoutGate(d, isImported);
    if (!gate.ok) { toast(gate.why, true); return; }
    var rows = incCsvRows(d, isImported);
    var csv = rows.map(function (r) {
      return r.map(function (c) { return '"' + String(c).replace(/"/g, '""') + '"'; }).join(',');
    }).join('\n');
    var pp = d.payPeriod ? d.payPeriod.start : d.pp_start;
    var a = document.createElement('a');
    a.href = 'data:text/csv;charset=utf-8,' + encodeURIComponent(csv);
    /* THE FILENAME IS THE ONLY THING THAT TRAVELS. This file leaves the app and is opened next to
       the real one, by somebody who is importing it into Capstone — its contents are a column of
       names and dollars either way, and nothing inside it says which fortnight it is a rehearsal
       of. So practice is announced in the name, and the name still carries the real dates so it
       files itself sensibly. */
    a.download = (incIsPractice(d) ? 'PRACTICE-' : '') + 'incentive-payroll-' + incPPDate(pp) + '.csv';
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    /* WHO WAS LEFT OUT IS SAID OUT LOUD, and deliberately NOT in the file — Capstone parses it, so
       a footer row would be a row they try to import. The count belongs to the person pressing the
       button: "11 staff" on a fortnight of forty is right, and it is also exactly what a broken
       filter would look like, so the omission is stated rather than inferred from a short file. */
    var n = rows.length - 1;
    toast(n
      ? 'Exported ' + n + ' ' + (n === 1 ? 'person' : 'staff') +
        (rows.omitted ? ' · ' + rows.omitted + ' with no bonus left out' : '')
      : 'Nobody earned a bonus this period — the file has only its header', !n);
  }

  /* Split out from the download so the file that reaches payroll can be asserted in a test rather
     than eyeballed once. Everything that decides an AMOUNT lives here.

     THE ORDER IS CAPSTONE'S. It mirrors the sheet Capstone already keys off: an ADMIN block, then
     one block per store in THEIR order, each sorted by surname, so a new starter at River lands in
     the River block in the right alphabetical slot without anyone re-sorting it. That has not
     changed.

     THE LABELS ARE OURS NOW — Sky, 2026-09-09: "the CSV export shows Commercial as SOUTH, it should
     be Commercial", and all three when asked. SOUTH → Commercial, BEND → Century, HILLSBORO →
     Baseline.

     *This reverses what stood here, and the old reasoning is worth keeping because it was not
     stupid.* It argued the labels were "Capstone's own words" and must not drift when a store is
     renamed in Command Center — renaming a store is a GX decision, renaming a Capstone column is
     Capstone's. The premise was that these strings were THEIRS. They are not: they are the names
     GX used before the stores were renamed, frozen into this table and then justified after the
     fact. Nobody at Capstone chose "SOUTH"; we did, years ago, and stopped using it everywhere
     except here.

     THE HAZARD THAT SURVIVES, and it is real: this column is the string a third party's import
     matches on, so it is not ours to change casually — which is exactly why it was asked rather
     than assumed. If a Capstone import ever rejects these rows, THIS is the change to look at
     first, and reverting the three labels is the whole of the fix.

     STILL NOT READ FROM THE STORE REGISTRY, deliberately. These are now the same strings
     GXStores.name() would return, and it is tempting to derive them — don't. A payroll file that
     silently re-labels itself the next time somebody renames a store in Command Center is the
     failure the old comment was reaching for, and it stays worth preventing. A store rename should
     make this table WRONG and visible, not correct-looking and different. */
  var CAPSTONE_SECTIONS = [
    { id: '',            label: 'ADMIN' },
    { id: 'bend',        label: 'Century' },
    { id: 'hillsboro',   label: 'Baseline' },
    { id: 'river-rd',    label: 'River' },
    { id: 'center',      label: 'Center' },
    { id: 'commercial',  label: 'Commercial' },
    { id: 'portland-rd', label: 'Portland' }
  ];

  /* "Kettler Mike C" — surname, first name, middle initial. Payroll matches on the legal name, so
     this deliberately uses full_name and NOT the nickname the rest of Crew leads with: the roster
     shows "Nate Wydick", and the person Capstone pays is Wydick Robert N.
     A middle initial is only emitted when full_name actually carries a middle name. Nobody stores
     one today, so most rows are "Surname First" — which is correct rather than approximate, and an
     invented initial on a payroll file is worse than a missing one. */
  function legalSortName(row) {
    var full = String(row.full_name || row.legal_name || row.pdf_name || row.name || '').trim();
    if (!full) return '';
    var parts = full.split(/\s+/);
    var last = parts.length === 1 ? parts[0] : parts[parts.length - 1];
    var first = parts.length === 1 ? '' : parts[0];
    /* The STORED initial, not one parsed out of full_name. A middle name inside full_name is rare
       and unreliable — full_name is the column METRC and payroll match on and it holds exactly what
       those systems hold — so the initial is its own roster field. Falls back to a genuine middle
       name if one happens to be in there, and to nothing at all otherwise: an invented initial on a
       payroll file is worse than a missing one. */
    var mid = String(row.middle_initial || '').trim().toUpperCase().slice(0, 1);
    if (!mid && parts.length > 2) mid = parts[1].charAt(0).toUpperCase();
    return (last + (first ? ' ' + first : '') + (mid ? ' ' + mid : '')).trim();
  }

  function incCsvRows(d, isImported) {
    /* Header says BONUS. Capstone's column is what the company pays, which is the payroll figure —
       their sheet just calls it that, and the file has to speak their language, not ours. */
    /* NO SECTION COLUMN. It held sec.label and so did Store — the same string, twice, on every row.
       Removed 2026-09-02 (Sky: "the rest is noise"). The one place the two ever DIFFERED was an
       unresolvable store, where Section said UNASSIGNED and Store held whatever label the row
       arrived with; that flag now lives in the Store column itself, so the warning survives the
       column that used to carry it. */
    var rows = [['Name', 'Store', 'Bonus']];
    var T = d.thresholds || null, buds = d.budtenders || [];
    var omitted = 0;
    /* THE PAID FIGURE, NOT THE COMPUTED ONE. An override that the screen honours and the export
       ignores would send payroll a number nobody on this screen ever saw — the single worst way for
       this feature to fail, because both halves look right in isolation. An imported row already
       carries its overridden payroll frozen in, so nothing is re-applied there. */
    function pay(r, kind) {
      if (isImported) return r.payroll;
      var i = incInput(incInputs(), incKey(r), r);
      var computed = kind === 'bud' ? calcBud(r, T, incInputs()).payroll
                   : kind === 'mgr' ? calcMgr(r, T, incInputs(), buds).payroll
                   : calcAdmin(r, T).bonus;
      return incPaid(computed, i);
    }
    function money(v) { return v == null ? '' : v.toFixed(2); }

    var people = [];
    if (d.admin) people.push({ row: d.admin, kind: 'adm', store: '' });
    (d.managers || []).forEach(function (m) { people.push({ row: m, kind: 'mgr', store: incStoreId(m) }); });
    buds.forEach(function (b) { people.push({ row: b, kind: 'bud', store: incStoreId(b) }); });

    CAPSTONE_SECTIONS.forEach(function (sec) {
      var inSec = people.filter(function (x) { return x.store === sec.id; });
      if (!inSec.length) return;
      inSec.sort(function (a, b) {
        var an = legalSortName(a.row).toLowerCase(), bn = legalSortName(b.row).toLowerCase();
        return an < bn ? -1 : an > bn ? 1 : 0;
      });
      inSec.forEach(function (x) {
        var v = pay(x.row, x.kind);
        /* NOBODY WHO EARNED NOTHING. Most of a fortnight's roster clears no bonus, and thirty
           rows of 0.00 are thirty rows payroll has to read past to find the eleven that matter
           (Sky, 2026-09-02: "just show non zero staff, the rest is noise").
           `null` IS NOT ZERO AND IS KEPT. A row whose payroll the source never recorded exports
           EMPTY — a different claim from "earned nothing" — and it is exactly the oldest imported
           reports, which have no payroll column at all. Dropping those as if they were zeros would
           silently export an empty file for every period before that column existed. */
        if (v === 0) { omitted++; return; }
        rows.push([legalSortName(x.row), sec.label, money(v)]);
      });
    });

    /* Anyone whose store did not resolve would otherwise vanish from the file entirely — a silent
       omission on a payroll export, which is the worst way for this to fail. They go at the end,
       flagged, so the gap is visible before the file is imported. */
    var placed = {};
    CAPSTONE_SECTIONS.forEach(function (sec) { placed[sec.id] = 1; });
    people.filter(function (x) { return !placed[x.store]; }).forEach(function (x) {
      var v = pay(x.row, x.kind);
      if (v === 0) { omitted++; return; }
      /* The flag goes in the STORE cell now that there is no Section column to carry it, with the
         label they arrived with kept in brackets so whoever fixes the store knows which one was
         meant. Somebody owed money whose store did not resolve must never look like a normal row —
         a silent omission on a payroll export is the worst way for this to fail, and a silent
         MISFILING is the second worst. */
      var lbl = String(x.row.store_label || x.row.storeName || '').trim();
      rows.push([legalSortName(x.row), lbl ? 'UNASSIGNED (' + lbl + ')' : 'UNASSIGNED', money(v)]);
    });
    /* Rides along on the array rather than changing the return shape: every caller and every test
       indexes rows positionally, and the count is only ever read once, by the download. */
    rows.omitted = omitted;
    return rows;
  }


  /* MMDDYY, the convention the archived reports already use — "Incentive Dashboard -
     030226-031526.pdf". Chrome names a Save-as-PDF from document.title, so the file lands with the
     right name instead of "GX Crew.pdf" and whoever files it does not have to retype it. Restored
     afterwards, including when the print dialog is canceled. */
  function incMMDDYY(iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? m[2] + m[3] + m[1].slice(2) : '';
  }
  /* THE NAME HAS TO BE RIGHT FOR EVERY ROUTE INTO THE PRINT DIALOG, not just our own button.
     This used to rename the document inside the click handler, so Cmd+P / File > Print — which is
     how anybody prints a page they are already looking at — went straight to the dialog with the
     title untouched and saved "GX Crew.pdf". `beforeprint` is the one hook the browser fires for
     BOTH, which is why the naming lives here now and the button just prints.

     The old restore-on-a-4-second-timer is gone with it. It existed because `afterprint` is not
     universal, but a timer racing a human choosing a folder is the wrong trade on the one thing
     that decides the filename: 4 seconds into the Save dialog the document quietly renamed itself
     back, and whether the PDF was filed correctly depended on how fast somebody clicked. */
  function incDocName() {
    if (!ui || !ui.inc || ui.inc.style.display === 'none') return '';
    var d = inc.data; if (!d) return '';
    /* incMMDDYY parses a DATE; the practice period's start is a key, so it is stripped first —
       without that both halves come back '' and the document silently reverts to being called
       "GX Crew", which is the exact bug the whole of the comment above this describes.
       The engine's payoutFileName_ builds the same string with the same prefix; the two agree by
       following the same rule, and tests/pdf_name_agreement_test.js is what holds them to it. */
    var src = d.payPeriod && d.payPeriod.start;
    var a = incMMDDYY(incPPDate(d.pp_start || src));
    var b = incMMDDYY(d.pp_end   || (d.payPeriod && d.payPeriod.end));
    if (!a || !b) return '';
    /* A one-store printout names its store, so it cannot be filed over — or mistaken for — the
       all-store payout record whose name the engine's PDF follows (pdf_name_agreement_test). */
    var who = inc.store ? ' - ' + incStoreLabel(inc.store, (d.managers || []).concat(d.budtenders || [])) : '';
    return (incIsPractice(d) ? 'PRACTICE - ' : '') + 'Incentive Dashboard' + who + ' - ' + a + '-' + b;
  }
  /* THE TITLE IS SET WHEN THE VIEW PAINTS, NOT WHEN PRINTING STARTS — and that is the second
     attempt at this. Doing it on `beforeprint` was still too late in practice: Sky printed the
     incentive dashboard and macOS's save panel came up "GX Crew.pdf" anyway. The page had the right
     data and the right view; the browser had simply already decided the filename by the time the
     event ran. Chrome and Safari settle the save-panel name as the print preview is prepared, and
     `beforeprint` is not reliably early enough to beat it — on macOS's native panel it plainly is
     not.

     So there is no race left to lose: while the incentive tab is open the DOCUMENT IS ACTUALLY
     CALLED "Incentive Dashboard - 081726-083026", from the moment its data lands. Every print
     route — the button, Cmd+P, File > Print, the system dialog — reads a title that has been
     correct for however long the screen has been open.

     The tab reading the pay period rather than "GX Crew" is a side effect, and a mild one: it names
     what you are looking at, which is what a tab is for. It goes back on the way out. */
  function syncDocTitle() {
    var name = incDocName();
    if (name) { if (!_titleWas) _titleWas = document.title; document.title = name; return; }
    if (_titleWas) { document.title = _titleWas; _titleWas = ''; }
  }
  var _titleWas = '';
  /* beforeprint stays as a backstop for the one case painting cannot cover: a print fired between
     the tab opening and its data arriving. It is the same one line, so the two cannot disagree.
     Guarded because crew.js is LOADED IN NODE by seven test harnesses, which stub `window` with
     just the globals the app reads at import time. These are the file's only module-scope window
     listeners, so an unguarded pair takes every one of those suites down at require time. */
  if (window && typeof window.addEventListener === 'function') {
    window.addEventListener('beforeprint', syncDocTitle);
  }
  /* The BUTTON's print. Cmd+P is deliberately not intercepted — the browser's own print is the
     user's, not the app's, and a page you are looking at should always be printable. What is gated
     is this app OFFERING it as a step in the payout sequence. */
  function incPrintWithName(d) {
    /* Both halves read off the SAME object, so "which period" and "is it approved" cannot come
       from two different places — the approve-then-print path hands in the freshly reloaded
       record, and the button hands in what is on screen. */
    var dat = d || inc.data || {};
    var gate = incPayoutGate(dat, dat.source === 'imported');
    if (!gate.ok) { toast(gate.why, true); return; }
    window.print();
  }

  /* APPROVE & PRINT.
     An already-closed record just prints — it was approved when it was written, and there is
     nothing left to decide. A live period that has ENDED is approved first: the engine recomputes
     it from the performance slice and the saved inputs and writes it into history, after which it
     is a record like the imported ones and can never be recomputed. Then it prints.
     The confirm is not ceremony. Approving is the one irreversible action on this screen, and the
     figures it freezes are what people get paid. */
  async function incApproveAndPrint(d, isImported) {
    if (isImported) { incPrintWithName(d); return; }
    var pp = d.payPeriod ? d.payPeriod.start : d.pp_start;
    if (d.payPeriod && d.payPeriod.current) {
      /* Used to print a draft here. Draft printing went when the payout steps became ordered
         (Sky, 2026-09-08) — so this says why rather than calling a print that would now refuse
         and toast a second, different message on top of this one. */
      toast('This pay period is still running — it cannot be approved or printed until it ends.', true);
      return;
    }
    /* THE APPROVE BUTTON, NOT THE PRINT ONE. This read getElementById('incPrint'), so the busy
       state and the label restore below were applied to Print — which is a different control, and
       since the payout steps became ordered, a DISABLED one. On a failed approve the restore also
       ran `disabled = false` on it, leaving Print looking usable on a period that had not been
       approved, wearing the approve button's label. (Only looking: incPrintWithName checks the
       gate itself, which is why the two-consumer rule is worth the duplication.) */
    var btn = document.getElementById('incApprove');
    try {
      var appr = (inc.approveToken && inc.approvePp === pp) ? inc.approveToken : '';
      /* "Checking…", not "Approving…" — nothing has been approved yet and the next thing to happen
         is a question, not a write. A button that says Approving before you have said yes is worse
         than one that says nothing. */
      var undoBusy = incBusy(btn, 'Checking…');
      /* 90s, matching the incentive load: both approve calls and the send recompute the whole
         period, which is the same work that measured a 25-48s round trip on 2026-09-15. At 45s the
         screen gave up on an answer that was still coming and reported a failure. */
      var pre = await Engine.jsonp('incentive_approve',
        { token: token(), pp_start: pp }, { timeoutMs: 90000, retries: 1 });
      /* Restored BEFORE the dialog, so cancelling leaves the row exactly as it was found — the
         confirm is modal, so nothing can be clicked underneath it in the meantime. */
      undoBusy();
      if (!pre || pre.ok === false) throw new Error((pre && pre.error) || 'could not approve');
      var msg = 'Approve ' + pp + '?\n\n' + pre.rows + ' people · $' +
                Math.round(pre.payroll_total).toLocaleString('en-US') + ' to Capstone.\n\n' +
                'This freezes the period as the record of what was paid. It cannot be edited or ' +
                'recalculated afterwards.' +
                (pre.unmatched && pre.unmatched.length
                   ? '\n\nNot matched to a roster record: ' + pre.unmatched.join(', ') : '');
      if (!window.confirm(msg)) return;
      if (btn) { btn.disabled = true; btn.textContent = 'Approving…'; }
      var params = { token: token(), pp_start: pp, confirm: 'yes', request_id: payRequestId() };
      if (appr) params.approve_token = appr;
      var r = await Engine.jsonp('incentive_approve', params, { timeoutMs: 90000, retries: 1 });
      inc.approveToken = ''; inc.approvePp = '';      // single use, whatever the outcome
      if (!r || r.ok === false) throw new Error((r && r.error) || 'approve failed');
      if (r.already_applied && r.status && r.status !== 'approved') {
        /* Approved by an earlier attempt, then reopened before this answer arrived: nothing to print. */
        toast(payReplayToast('That approval went through', r, 'approved'));
        await loadIncentive(pp);
        return;
      }
      /* Who was told, and when nobody could be: a mail that failed is the one outcome the approver
         can still fix from here (tell them by hand), so it is said in the toast, not only in JSON. */
      var nt = r.notified || {};
      var told = (nt.to && nt.to.length) ? ' — emailed ' + nt.to.join(', ')
               : nt.error ? ' — but the email to the preparer failed (' + nt.error + '), let them know' : '';
      toast((r.already_applied ? 'Approved (an earlier attempt of this click landed first) — '
                               : 'Approved — ') + (r.written == null ? '' : r.written + ' rows frozen for ') + pp + told,
            !!nt.error);
      /* Reload before printing: the period is now a record, so it must print as one — badged
         `as paid`, with no live inputs on the page. */
      await loadIncentive(pp);
      setTimeout(function () { incPrintWithName(inc.data || d); }, 250);
    } catch (e) {
      toast('Could not approve: ' + ((e && e.message) || 'unknown'), true);
    } finally {
      /* Restored from ONE place with the label the renderer uses, so the two cannot drift — a
         button that comes back from a failed attempt wearing a different name is how "Approve &
         Print PDF" survived on screen after the row had stopped saying it. */
      if (btn) { btn.disabled = false; btn.textContent = INC_APPROVE_LABEL; }
    }
  }

  async function incSendForApproval(d) {
    var pp = d.payPeriod ? d.payPeriod.start : d.pp_start;
    var btn = document.getElementById('incSend');
    try {
      incBusy(btn, 'Sending…');
      var r = await Engine.jsonp('incentive_send',
        { token: token(), pp_start: pp, request_id: payRequestId() }, { timeoutMs: 90000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not send');
      if (btn) btn.disabled = true;
      /* The warning matters more than the success: "sent" with nobody emailed looks identical to
         "sent" from here, and the difference is whether anyone knows to look. */
      toast(r.warning ? ('Marked sent — ' + r.warning)
          : r.already_applied ? payReplayToast('Sent for approval', r, 'pending')
          : ('Sent for approval — emailed ' + (r.mailed || []).join(', ')), !!r.warning);
      await loadIncentive(pp);
    } catch (e) {
      toast('Could not send: ' + ((e && e.message) || 'unknown'), true);
    } finally {
      /* The LABEL comes back too, from the one constant the renderer uses. Re-enabling without it
         left the button reading "Sending…" for as long as the row stayed on screen. */
      if (btn) { btn.disabled = false; btn.textContent = INC_SEND_LABEL; }
    }
  }

  async function incSendBack(d) {
    var pp = d.payPeriod ? d.payPeriod.start : d.pp_start;
    /* A reason is required by the engine too — this prompt is the convenience, not the rule. */
    var note = window.prompt('Send ' + pp + ' back for a fix.\n\nWhat needs changing? ' +
                             '(this is emailed to whoever prepared it)');
    if (note == null) return;
    if (!note.trim()) { toast('A reason is required — it is what they have to work from', true); return; }
    try {
      var r = await Engine.jsonp('incentive_return',
        { token: token(), pp_start: pp, note: note.trim(), request_id: payRequestId() },
        { timeoutMs: 30000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not send back');
      toast(r.already_applied ? payReplayToast('Sent back to ' + (r.returned_to || 'the sender'), r, 'draft')
                              : 'Sent back to ' + (r.returned_to || 'the sender'));
      await loadIncentive(pp);
    } catch (e) {
      toast('Could not send back: ' + ((e && e.message) || 'unknown'), true);
    }
  }

  /* ── Incentive settings tray ────────────────────────────────────────────────
     Leaderboard's design, ported rather than reinvented. Sky built it and a JSON textarea was a
     worse answer to the same question: the tier lists are the fiddly part, and a labeled row per
     tier says what each number DOES, where raw JSON only says what it is called.

     Every control writes into a working copy; nothing reaches GX Core until Save. The engine still
     validates the whole object — in particular it refuses an ascending tier list, which no amount
     of form design prevents. */
  /* ── Incentive settings tray ────────────────────────────────────────────────
     LEADERBOARD'S TRAY, structure and CSS both. Sky designed it; my first attempt here was a
     worse version of the same screen, and the CSS is now copied verbatim from that app with only
     a variable-name bridge (see index.html). Keep the class names — they are what that stylesheet
     targets, and renaming one silently unstyles a section.

     Every control carries the path it writes to, so the scheme is assembled from what each input
     SAYS IT IS rather than from where it sits. The engine still validates the result. */
  function gstr_(v) { return (Math.round(v * 10) / 10).toString(); }

  /* Switch approver cover on or off. Immediate, not part of the tray's Save — it is not a threshold,
     and a switch that only takes effect after "Save & recalculate" is one somebody leaves half-set. */
  async function incSetAway(on, ctl) {
    if (ctl) ctl.disabled = true;
    try {
      var r = await Engine.jsonp('approver_away', { token: token(), on: on ? 'yes' : 'no' },
                                 { timeoutMs: 45000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not change it');
      var sent = (r.sweep && r.sweep.escalated || []).length;
      toast(on ? 'Marked away — periods sent for approval go straight to ' + (r.backup || []).join(', ') +
                 (sent ? '; sent ' + sent + ' waiting period' + (sent === 1 ? '' : 's') + ' to them now' : '')
               : 'Welcome back — the backup is on standby again');
      await loadIncentive(inc.pp);
      return true;
    } catch (e) {
      toast('Could not change it: ' + ((e && e.message) || 'unknown'), true);
      if (ctl && ctl.type === 'checkbox') ctl.checked = !on;
      return false;
    } finally {
      if (ctl) ctl.disabled = false;
    }
  }

  function incCoverTrayHtml(c) {
    if (!c) return '';
    var backup = (c.backup || []).join(', ');
    return '<section class="ist-sec">' +
        '<div class="ist-seclabel">Approval cover</div>' +
        (backup
          ? '<label class="ist-goalrow" style="cursor:pointer"><span class="ist-goallabel">I’m away — let ' +
              esc(backup) + ' approve</span><input type="checkbox" id="istAway"' +
              (c.away && c.away.on ? ' checked' : '') + '></label>' +
            '<p class="ist-sub">' + esc(backup) + ' can approve at any time. This only decides when they are ' +
              'EMAILED: while it is on, every period sent for approval goes to them straight away; while ' +
              'it is off, only a period that has waited 4 hours does. You are emailed whenever the backup ' +
              'is brought in or decides.</p>'
          : '<p class="ist-sub">No backup approver is set (cfg.crewBackupApprover in the Command Center).</p>') +
      '</section>';
  }

  function incTrayHtml(T) {
    var B = T.budtender, M = T.manager, A = T.admin;
    var goal = Number(B.discountMaxPct) || 0;
    function tin(path, val, w) {
      return '<input class="ist-inp" type="number" step="0.25" data-thr="' + esc(path) + '" value="' +
             esc(String(val)) + '"' + (w ? ' style="width:' + w + 'px"' : '') + '>';
    }
    function rin(path, val) {
      return '<input class="ist-inp ist-rin" type="number" step="1" data-thr="' + esc(path) +
             '" value="' + esc(String(val)) + '">';
    }
    var hrow = '<div class="ist-hl"></div><div class="ist-hr"></div>';
    function tierLines(list, key, cls) {
      return list.map(function (t, i) {
        return '<div class="ist-ln"><span class="ist-op">≥</span>' +
               tin(cls + '.' + i + '.pct', t.pct) + '<span class="ist-u">%</span></div>';
      }).join('');
    }
    function tierRewards(list, cls) {
      return list.map(function (t, i) {
        return '<div class="ist-ln">$' + rin(cls + '.' + i + '.bonus', t.bonus) + '</div>';
      }).join('');
    }

    return '<div class="inc-tray-head"><span>Incentive Settings</span>' +
        '<button class="inc-tray-x" id="incTrayClose" title="Close">✕</button></div>' +
      '<div class="ist-body">' +
      incCoverTrayHtml(T.__cover) +

      '<section class="ist-sec ist-sec-t">' +
        '<div class="ist-seclabel">Discount target</div>' +
        '<div class="ist-goalrow"><span class="ist-goallabel">Discretionary discount goal</span>' +
          '<div class="ist-goalfield"><input class="ist-goalinp" type="number" step="0.1" min="0.5" ' +
            'max="10" data-thr="budtender.discountMaxPct" value="' + esc(gstr_(goal)) + '">' +
            '<span class="ist-pct">%</span></div></div>' +
        '<div class="ist-chips"><div class="ist-chip g">≤ <span id="istGreen">' + esc(gstr_(goal)) + '</span>% GREEN</div>' +
          '<div class="ist-chip a">≤ <span id="istRed">' + esc(gstr_(goal * 2)) + '</span>% AMBER</div>' +
          '<div class="ist-chip r">&gt; <span id="istRed2">' + esc(gstr_(goal * 2)) + '</span>% RED</div></div>' +
        '<p class="ist-sub">Budtenders earn the discount bonus at/under this. Manager store-discount ' +
          'tiers follow this goal. Loyalty &amp; automatic promos never count.</p>' +
      '</section>' +

      '<section class="ist-sec">' +
        '<div class="ist-sechead"><div class="ist-seclabel">Bonus thresholds</div>' +
          '<div class="ist-hint">Earn it when → reward</div></div>' +

        '<div class="ist-role">' +
          '<div class="ist-rhead"><span>Budtenders</span><span class="ist-qual">Qualify: ≥ ' +
            tin('budtender.txnQualify', B.txnQualify, 52) + ' txns · low-vol ≥ ' +
            tin('budtender.txnQualifyLowVol', B.txnQualifyLowVol, 52) + '</span></div>' +
          '<div class="ist-grid">' + hrow +
            '<div class="ist-c m">AOV</div><div class="ist-c t"><span class="ist-op">≥ $</span>' +
              tin('budtender.aovTarget', B.aovTarget) + '</div><div class="ist-c r">$' +
              rin('budtender.aovBonus', B.aovBonus) + '</div>' +
            '<div class="ist-c m">Discount</div><div class="ist-c t"><span class="ist-op">≤</span>' +
              '<span class="ist-mut" id="istBudDisc">' + esc(gstr_(goal)) + '%</span>' +
              '<span class="ist-note u">goal</span></div><div class="ist-c r">$' +
              rin('budtender.discountBonus', B.discountBonus) + '</div>' +
            '<div class="ist-c m">Attendance</div><div class="ist-c t"><span class="ist-mut">100%</span></div>' +
              '<div class="ist-c r">$' + rin('budtender.attendanceBonus', B.attendanceBonus) + '</div>' +
          '</div>' +
        '</div>' +

        '<div class="ist-role">' +
          '<div class="ist-rhead"><span>Store Managers</span></div>' +
          '<div class="ist-grid">' + hrow +
            '<div class="ist-c m tall">Sales vs goal</div>' +
            '<div class="ist-c t tall">' + tierLines(M.salesTiers, 'pct', 'manager.salesTiers') + '</div>' +
            '<div class="ist-c r tall">' + tierRewards(M.salesTiers, 'manager.salesTiers') + '</div>' +
            '<div class="ist-c m tall">Store discount</div>' +
            /* Cut-offs are DERIVED from the goal above — text, not inputs. Only the dollar amounts
               are stored, so an editable field here would invite setting a value the math ignores. */
            '<div class="ist-c t tall"><div class="ist-ln"><span class="ist-note">−33%</span>' +
              '<span class="ist-op">≤</span><span class="ist-mut" id="istMgrD0">' +
              esc(gstr_(goal * 2 / 3)) + '%</span></div>' +
              '<div class="ist-ln"><span class="ist-note u">goal</span><span class="ist-op">≤</span>' +
              '<span class="ist-mut" id="istMgrD1">' + esc(gstr_(goal)) + '%</span></div></div>' +
            '<div class="ist-c r tall"><div class="ist-ln">$' +
              rin('manager.discountTiers.0.bonus', M.discountTiers[0].bonus) + '</div>' +
              '<div class="ist-ln">$' + rin('manager.discountTiers.1.bonus', M.discountTiers[1].bonus) +
              '</div></div>' +
            '<div class="ist-c m">AOV</div><div class="ist-c t"><span class="ist-op">≥ $</span>' +
              tin('manager.aovTarget', M.aovTarget) + '</div><div class="ist-c r">$' +
              rin('manager.aovBonus', M.aovBonus) + '</div>' +
            '<div class="ist-c m">Team att.</div><div class="ist-c t">' +
              '<span class="ist-mut">per member · 100%</span></div><div class="ist-c r">$' +
              rin('manager.teamAttendancePerHead', M.teamAttendancePerHead) + '</div>' +
          '</div>' +
        '</div>' +

        '<div class="ist-role">' +
          '<div class="ist-rhead"><span>Admin (Chain)</span></div>' +
          '<div class="ist-grid">' + hrow +
            '<div class="ist-c m tall">Chain sales</div>' +
            '<div class="ist-c t tall">' + tierLines(A.tiers, 'pct', 'admin.tiers') + '</div>' +
            '<div class="ist-c r tall">' + tierRewards(A.tiers, 'admin.tiers') + '</div>' +
          '</div>' +
        '</div>' +

        '<div class="ist-hoursrow"><span>Hours per period <span class="ist-mut2">(for $/hr)</span></span>' +
          tin('hoursPerPeriod', T.hoursPerPeriod, 62) + '</div>' +
      '</section>' +

      '<section class="ist-sec">' +
        '<div class="ist-sechead"><div class="ist-seclabel">Discount rules</div>' +
          '<div class="ist-hint"><b class="ist-cnt" id="istCounted">—</b> of <span id="istTotal">—</span> counted</div></div>' +
        '<p class="ist-sub">Checked rules count against staff discount rates. Loyalty &amp; automatic ' +
          'promos are always excluded.</p>' +
        '<div class="ist-role" id="istDiscList"><div class="ist-msg">Loading discount list…</div></div>' +
      '</section>' +

      '</div>' +
      '<div class="ist-footer"><button class="ist-savebtn" id="istSave">Save &amp; recalculate</button>' +
        '<span class="ist-savenote" id="istSaveNote"></span></div>';
  }

  /* Read the controls back by PATH, never by position. */
  function incTrayRead(base, inputs) {
    var out = JSON.parse(JSON.stringify(base));
    Array.prototype.forEach.call(inputs, function (n) {
      var path = n.getAttribute('data-thr');
      if (!path) return;
      var parts = path.split('.'), ref = out;
      for (var k = 0; k < parts.length - 1; k++) ref = ref[parts[k]];
      var v = Number(n.value);
      if (isNaN(v)) return;                 // a blank box leaves the stored value alone
      ref[parts[parts.length - 1]] = v;
    });
    out.manager.discountTiers[0].maxPct = Math.round(out.budtender.discountMaxPct * 2 / 3 * 100) / 100;
    out.manager.discountTiers[1].maxPct = out.budtender.discountMaxPct;
    return out;
  }

  /* `data-was` is the state the row was PAINTED with, so save can send only what changed. The
     checkbox means COUNTED and the store holds the inverse; the flip is the engine's, never
     ours — the browser posts "these now count" / "these now do not" in its own words. */
  function incDiscListHtml(d) {
    var rows = (d.discretionary || []).map(function (x) {
      return '<label class="ist-dr' + (x.excluded ? ' off' : '') + '">' +
        '<input type="checkbox" class="ist-tog" data-name="' + esc(x.name) + '"' +
        ' data-was="' + (x.excluded ? 'off' : 'on') + '"' +
        (x.excluded ? '' : ' checked') + '>' +
        '<span class="ist-dr-name">' + esc(x.name) + '</span>' +
        (x.code ? '<span class="ist-code">' + esc(x.code) + '</span>' : '') + '</label>';
    }).join('');
    var auto = d.autoExcluded || { loyalty: [], automatic: [] };
    var counts = d.counts || { loyalty: 0, automatic: 0 };
    /* An incomplete list must SAY it is incomplete: the missing names are the ones nobody has an
       opinion about yet, which look identical to "there are none". */
    var warn = d.warning ? '<div class="ist-msg">' + esc(d.warning) + '</div>' : '';
    return warn + (rows || '<div class="ist-msg">No discretionary discounts.</div>') +
      '<div class="ist-locked" title="' + esc((auto.loyalty || []).concat(auto.automatic || []).join(' · ')) + '">' +
      'Always excluded — Loyalty (' + counts.loyalty + ') · Automatic promos (' + counts.automatic + ')</div>';
  }

  function incTray(d) {
    if (document.getElementById('incTray')) return;
    var T = JSON.parse(JSON.stringify(d.thresholds || {}));
    if (!T.budtender || !T.manager || !T.admin) { toast('No thresholds to edit', true); return; }

    var back = el('div', 'inc-tray-back'); back.id = 'incTrayBack';
    var tray = el('aside', 'inc-tray ist-tray'); tray.id = 'incTray';
    /* Passed alongside, never saved: incTrayRead reads inputs by data-thr path, and the cover
       switch carries none, so it cannot leak into the thresholds that get written. */
    tray.innerHTML = incTrayHtml(Object.assign({}, T, { __cover: d.approval_cover }));
    var awayCb = tray.querySelector('#istAway');
    if (awayCb) awayCb.addEventListener('change', function () { incSetAway(awayCb.checked, awayCb); });
    document.body.appendChild(back);
    document.body.appendChild(tray);
    /* Next frame, so the transform transition actually runs rather than the tray appearing. */
    setTimeout(function () { back.classList.add('open'); tray.classList.add('open'); }, 10);

    function close() {
      back.classList.remove('open'); tray.classList.remove('open');
      document.removeEventListener('keydown', onKey);
      setTimeout(function () {
        if (back.parentNode) back.parentNode.removeChild(back);
        if (tray.parentNode) tray.parentNode.removeChild(tray);
      }, 240);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', close);
    tray.querySelector('#incTrayClose').addEventListener('click', close);

    function setText(id, txt) { var n = tray.querySelector('#' + id); if (n) n.textContent = txt; }
    function goalDerived() {
      var g = Number(tray.querySelector('[data-thr="budtender.discountMaxPct"]').value);
      if (isNaN(g)) return;
      setText('istGreen', gstr_(g)); setText('istRed', gstr_(g * 2)); setText('istRed2', gstr_(g * 2));
      setText('istBudDisc', gstr_(g) + '%');
      setText('istMgrD0', gstr_(g * 2 / 3) + '%'); setText('istMgrD1', gstr_(g) + '%');
    }
    tray.querySelector('[data-thr="budtender.discountMaxPct"]').addEventListener('input', goalDerived);

    function counted() {
      var n = 0;
      Array.prototype.forEach.call(tray.querySelectorAll('.ist-tog'), function (cb) { if (cb.checked) n++; });
      setText('istCounted', n);
    }
    /* Loaded when the tray opens, not with the dashboard. Both halves are GX Core kv reads now, but
       when Core has no published list the NAMES fall back to a Leaderboard round trip that can
       rebuild the registry from Dutchie, and nobody waits for that unless they came here to look. */
    (async function () {
      try {
        var r = await Engine.jsonp('incentive_discounts', { token: token() },
                                   { timeoutMs: 45000, retries: 1 });
        if (!r || r.ok === false) throw new Error((r && r.error) || 'could not load');
        var host = tray.querySelector('#istDiscList');
        host.innerHTML = incDiscListHtml(r);
        setText('istTotal', (r.discretionary || []).length);
        counted();
        Array.prototype.forEach.call(host.querySelectorAll('.ist-tog'), function (cb) {
          cb.addEventListener('change', function () {
            var lab = cb.parentNode;
            if (lab && lab.classList) lab.classList.toggle('off', !cb.checked);
            counted();
          });
        });
      } catch (e) {
        tray.querySelector('#istDiscList').innerHTML =
          '<div class="ist-msg">Could not load the discount list: ' + esc((e && e.message) || '') + '</div>';
      }
    })();

    tray.querySelector('#istSave').addEventListener('click', async function () {
      var note = tray.querySelector('#istSaveNote');
      note.textContent = 'Saving…';
      try {
        var out = incTrayRead(T, tray.querySelectorAll('input[data-thr]'));
        var r = await Engine.jsonp('incentive_thresholds',
          { token: token(), save: JSON.stringify(out) }, { timeoutMs: 30000, retries: 1 });
        if (!r || r.ok === false) throw new Error((r && r.error) || 'save failed');

        /* Send only what CHANGED, against the state each row was painted with. The engine
           read-merge-writes GX Core's map, so a name we do not send keeps the value the screen was
           already showing — and a rule somebody else edited while this tray sat open survives
           instead of being silently reverted by our stale copy of it. Nothing to send is not an
           error; it means the discount rules were not touched. */
        var flipOn = [], flipOff = [];
        Array.prototype.forEach.call(tray.querySelectorAll('.ist-tog'), function (cb) {
          var was = cb.getAttribute('data-was') === 'on';
          if (cb.checked === was) return;
          (cb.checked ? flipOn : flipOff).push(cb.getAttribute('data-name'));
        });
        if (flipOn.length || flipOff.length) {
          /* A REAL newline. This read `join('\\n')` until 2026-08-30 — a literal backslash-n, which
             the engine's split on '\n' never matched, so the whole list arrived as one string that
             equalled no discount name and every discretionary discount was written EXCLUDED. That
             pays the discount bonus to everybody. It is separated by newline rather than comma
             because the names contain commas ("5 for $20 Gummies, same strain only"). */
          var r2 = await Engine.jsonp('incentive_discounts',
            { token: token(), count: flipOn.join('\n'), off: flipOff.join('\n') },
            { timeoutMs: 45000, retries: 1 });
          if (!r2 || r2.ok === false) throw new Error((r2 && r2.error) || 'discount rules failed to save');
        }
        note.textContent = '';
        close();
        toast('Saved — open periods recalculated');
        await loadIncentive(inc.pp || '');
      } catch (e) {
        note.textContent = (e && e.message) || 'Could not save';
      }
    });
  }

  /* SPIFF measures on an hourly trigger; this is the "I do not want to wait an hour" button.
     The engine loops stores four at a time and reports what is LEFT, so this keeps calling until
     nothing is — otherwise a manager clicks once, sees a number move, and never learns that two
     stores were still stale. */
  async function incSpiffRefresh(btn) {
    var label = btn.textContent;
    btn.disabled = true;
    try {
      var guard = 0, r;
      do {
        btn.textContent = 'Measuring…';
        r = await Engine.jsonp('incentive_spiff_refresh', { token: token() },
                               { timeoutMs: 60000, retries: 0 });
        if (!r || r.ok === false) throw new Error((r && r.error) || 'refresh failed');
        if (r.remaining) btn.textContent = 'Measuring… ' + r.remaining + ' left';
      } while (r.remaining && ++guard < 6);
      if (r.failed && r.failed.length) {
        toast('Measured, but ' + r.failed.length + ' store(s) failed — showing the last good figures for those', true);
      } else {
        toast(r.note || ('Re-measured ' + (r.total || 0) + ' store(s)'));
      }
      await loadIncentive(inc.pp || '');
    } catch (e) {
      toast('Could not re-measure: ' + ((e && e.message) || 'unknown'), true);
    } finally { btn.disabled = false; btn.textContent = label; }
  }

  /* RECORDING WHAT WAS ACTUALLY PAID, when the math no longer agrees.
   *
   * Two prompts on purpose. The figure and the reason are separate questions and the reason is the
   * one that matters a year from now — bundling them into one box gets you a number and "fix".
   *
   * The engine refuses an override with no reason, so this asks for one rather than letting the
   * save fail; and it refuses one from anybody but the approver, so the pencil is not rendered for
   * anybody else. Clearing the figure clears the reason with it, which is why the empty case skips
   * the second prompt entirely. */
  async function incPayOverride(btn) {
    var key = btn.getAttribute('data-pay');
    var name = btn.getAttribute('data-name');
    var computed = btn.getAttribute('data-computed');
    var current = btn.getAttribute('data-current');
    var note = btn.getAttribute('data-note');
    var isOver = !!note;

    var v = window.prompt(
      'What was ' + name + ' actually paid for this period?\n\n' +
      'The math computes ' + (computed === '' ? '—' : m2(Number(computed))) + '.' +
      (isOver ? '\nCurrently overridden to ' + m2(Number(current)) + ' — ' + note : '') +
      '\n\nLeave empty to clear the override and use the computed figure.',
      isOver ? String(current) : '');
    if (v == null) return;
    v = String(v).trim().replace(/^\$/, '');

    var reason = '';
    if (v !== '') {
      if (!isFinite(Number(v)) || Number(v) < 0) {
        toast('That is not a dollar amount. Nothing was changed.', true);
        return;
      }
      reason = window.prompt(
        'Why does ' + name + '\u2019s figure differ from the math?\n\n' +
        'This is the only record of it — it shows on the cell, and it freezes into the period ' +
        'when it is approved.',
        note || '');
      if (reason == null) return;
      reason = String(reason).trim();
      if (reason.length < 5) {
        toast('An override needs a reason. Nothing was changed.', true);
        return;
      }
    }
    await incSave(key, 'payroll_override', v, reason);
  }

  /* ══ Break glass — reopen an approved period ════════════════════════════════════════════════════
   *
   * Approving is the one irreversible thing on this screen, so for a long time the only way back was
   * a deploy-secret curl — which meant the owner could not correct his own approval without someone
   * else running a shell command for him. This is that door, and it is the APPROVER'S door only:
   * Mike prepares a period and cannot un-pay one.
   *
   * IT VOIDS RATHER THAN DELETES. Every frozen row is copied to crew_incentive_voided first, so
   * "what was this before I touched it" stays answerable — which is the whole point, and is why
   * `incentive_voided` exists alongside it. Break glass, and there is glass on the floor afterwards.
   */
  async function incReopen(d) {
    var pp = d.pp_start || (d.payPeriod && d.payPeriod.start) || '';
    var label = incPeriodLabel(pp, d.pp_end || (d.payPeriod && d.payPeriod.end));
    /* A TYPED SENTENCE IS THE GUARD. There is no undo for this and no second approver to catch it,
       so what stands between a mis-click and an un-paid fortnight is having to explain yourself —
       something a mis-click cannot do. The engine refuses anything under 12 characters; asking here
       too means the refusal is instant rather than a round trip. */
    var reason = window.prompt(
      'Reopen ' + label + '?\n\n' +
      'These figures were approved and paid. Reopening voids them — they are kept in full and can ' +
      'be read back, but the period goes editable and will recompute against TODAY\'s thresholds, ' +
      'so the totals may not match what was paid.\n\n' +
      'Say what is being corrected and why. This is the only record of it afterwards:', '');
    if (reason == null) return;
    reason = String(reason).trim();
    if (reason.length < 12) {
      toast('Reopening needs a reason — a sentence, not a word. Nothing was changed.', true);
      return;
    }
    if (!window.confirm('Last check.\n\n' + label + ' will be reopened and its approved figures ' +
                        'voided.\n\nReason: ' + reason)) return;
    try {
      var r = await Engine.jsonp('incentive_unapprove',
                { token: token(), pp_start: pp, reason: reason, confirm: 'yes', request_id: payRequestId() },
                { timeoutMs: 45000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not reopen');
      toast(r.already_applied ? payReplayToast('Reopened', r, 'draft')
                              : 'Reopened — ' + r.voided + ' rows voided (' + m0(r.payroll_total) + ' kept on record)');
      await loadIncentive(pp);
    } catch (e) {
      toast('Could not reopen: ' + ((e && e.message) || 'unknown'), true);
    }
  }

  /* CLEAR THE REHEARSAL AND GO AGAIN.
   *
   * The counterpart to Reopen, and deliberately the opposite in tone. Reopening asks for a typed
   * sentence because it un-pays people; this asks for one click of confirmation because it destroys
   * a rehearsal — over-guarding it would make running through the close twice feel like an incident,
   * which is the exact friction that stops anybody rehearsing at all.
   *
   * The engine builds the tab names itself and can only ever name practice ones, so there is no
   * period id to get wrong here and nothing this can be pointed at by mistake. */
  async function incPracticeReset(d) {
    var prc = d.practice || {};
    var label = incPeriodLabel(prc.source_start || '', prc.source_end || '');
    if (!window.confirm(
        'Reset the practice period?\n\n' +
        'Everything in the run-through of ' + label + ' is deleted — the attendance ticks, the ' +
        'SPIFF figures, the approval and its frozen rows — and it reopens as a fresh draft.\n\n' +
        'No real pay period is touched. Practice PDFs already filed to Drive are left alone.')) return;
    try {
      var r = await Engine.jsonp('incentive_practice_reset',
                { token: token(), confirm: 'yes' }, { timeoutMs: 45000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not reset');
      toast(r.cleared && r.cleared.length
        ? 'Practice period reset — start the run-through again'
        : 'The practice period was already empty');
      /* Reload by the key the ENGINE just told us it cleared, not the one on screen: a reset that
         lands while the configured source fortnight has rolled over would otherwise reload a key
         that no longer exists and strand the screen on an error. */
      await loadIncentive(r.pp_start || (d.payPeriod && d.payPeriod.start) || '');
    } catch (e) {
      toast('Could not reset practice: ' + ((e && e.message) || 'unknown'), true);
    }
  }

  /* WHAT THE REOPEN TOOK, beside what the screen shows now.
   *
   * The list on its own is an audit record; the DIFF is the thing anybody actually wants. The first
   * question after the first ever reopen was "the total moved $25 — who?", and answering it meant
   * opening the spreadsheet by hand. A frozen figure next to the live one, with the movers marked,
   * answers it in the place the question gets asked. */
  async function incVoidedPanel(d) {
    if (document.getElementById('crewImpBack')) return;
    var pp = d.pp_start || (d.payPeriod && d.payPeriod.start) || '';
    var back = el('div', 'crew-imp-back'); back.id = 'crewImpBack';
    var box  = el('div', 'crew-imp');
    back.appendChild(box);
    function close() { document.removeEventListener('keydown', onKey); back.remove(); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    back.addEventListener('mousedown', function (e) { if (e.target === back) close(); });
    document.addEventListener('keydown', onKey);

    function shell(inner, foot) {
      box.innerHTML = '<div class="crew-imp-head"><span>Voided figures · ' +
        esc(incPeriodLabel(pp, d.pp_end || (d.payPeriod && d.payPeriod.end))) + '</span>' +
        '<button class="inc-tray-x" id="vdX" title="Close">✕</button></div>' +
        '<div class="crew-imp-body">' + inner + '</div>' +
        '<div class="crew-imp-foot"><span class="crew-imp-spacer"></span>' + (foot || '') +
        '<button type="button" class="gx-btn" id="vdClose">Close</button></div>';
      var x = box.querySelector('#vdX'); if (x) x.addEventListener('click', close);
      var c = box.querySelector('#vdClose'); if (c) c.addEventListener('click', close);
    }
    shell('<p class="crew-imp-lede">Reading the voided rows…</p>');
    document.body.appendChild(back);

    var r;
    try {
      r = await Engine.jsonp('incentive_voided', { token: token(), pp_start: pp },
                             { timeoutMs: 30000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not read');
    } catch (e) {
      shell('<div class="crew-imp-warn bad">Could not read the voided figures: ' +
            esc((e && e.message) || 'unknown') + '</div>');
      return;
    }
    if (!r.rows || !r.rows.length) {
      shell('<p class="crew-imp-lede">Nothing was voided for this period.</p>');
      return;
    }

    /* What each person computes to RIGHT NOW, keyed the same way the frozen rows are. */
    var T = d.thresholds || {}, buds = d.budtenders || [], inputs = incInputs();
    var now = Object.create(null);
    buds.forEach(function (b) {
      if (b.employee_id) now[b.employee_id] = calcBud(b, T, inputs).payroll;
    });
    (d.managers || []).forEach(function (m) {
      if (m.employee_id) now[m.employee_id] = calcMgr(m, T, inputs, buds).payroll;
    });
    if (d.admin && d.admin.employee_id) now[d.admin.employee_id] = calcAdmin(d.admin, T).bonus;

    var moved = 0, deltaTotal = 0, live = 0;
    var body = r.rows.map(function (row) {
      var was = Number(row.payroll) || 0;
      var isNow = now[row.employee_id];
      var known = isNow != null;
      if (known) { live += isNow; if (isNow !== was) { moved++; deltaTotal += isNow - was; } }
      var d2 = known ? isNow - was : null;
      return '<tr class="' + (d2 ? 'chg' : 'dimrow') + '">' +
        '<td>' + esc(row.pdf_name || row.employee_id) + '</td>' +
        '<td class="dim">' + esc(row.store_label || '') + '</td>' +
        '<td class="n">' + esc(m0(was)) + '</td>' +
        '<td class="n">' + (known ? esc(m0(isNow)) : '<span class="dim">not on the period now</span>') + '</td>' +
        '<td class="n">' + (d2 ? '<b class="' + (d2 > 0 ? 'up' : 'down') + '">' +
                                 (d2 > 0 ? '+' : '') + esc(m0(d2)) + '</b>' : '') + '</td></tr>';
    }).join('');

    shell(
      '<p class="crew-imp-lede">Voided <b>' + esc(String(r.voided_at || '').slice(0, 10)) +
      '</b> · <b>' + r.rows.length + '</b> rows · <b>' + esc(m0(r.payroll_total)) +
      '</b> as approved.<br>' + esc(String(r.reason || '')) + '</p>' +
      '<div class="crew-imp-sum">' +
        '<div class="crew-imp-stat"><b>' + esc(m0(r.payroll_total)) + '</b><span>as approved</span></div>' +
        '<div class="crew-imp-stat"><b>' + esc(m0(live)) + '</b><span>as it computes now</span></div>' +
        '<div class="crew-imp-stat"><b class="' + (deltaTotal < 0 ? 'down' : deltaTotal > 0 ? 'up' : '') +
          '">' + (deltaTotal > 0 ? '+' : '') + esc(m0(deltaTotal)) + '</b><span>' + moved +
          ' ' + (moved === 1 ? 'person' : 'people') + ' moved</span></div>' +
      '</div>' +
      (moved ? '' : '<div class="crew-imp-warn">Every figure still computes to what was approved. ' +
                    'Reopening changed nothing.</div>') +
      '<div class="crew-imp-tw"><table class="crew-imp-t"><thead><tr>' +
      '<th>Name</th><th>Store</th><th style="text-align:right">As approved</th>' +
      '<th style="text-align:right">Now</th><th style="text-align:right">Change</th>' +
      '</tr></thead><tbody>' + body + '</tbody></table></div>');
  }

  /* ══ Attendance import — Mike's eligibility list, read in the browser ═══════════════════════════
   *
   * Mike produces "Attendance_Bonus_List_<period>.xlsx" every pay period: one row per person, a
   * Yes/No, and a note saying why. Forty rows. Ticking those by hand on this screen is the actual
   * recurring toil, and a mis-tick is money — so this reads his file and writes the ticks.
   *
   * THIS ONE MOVES PAY, AND THAT CHANGES THE POSTURE. Hours only ever reached $/hr, which is why
   * they could be imported from a source nobody had penny-matched. `att` is different: it adds
   * `attendanceBonus` to a budtender's bonus AND `teamAttendancePerHead` to their manager's, both
   * of which reach `payroll` and therefore the Capstone export. So the preview does not just say
   * who matched — it states the dollar change, in both directions, before anything is written.
   *
   * A "No" WRITES A CLEAR, it does not skip. Mike's list is a complete determination for the
   * period, so "No" is a claim ("not eligible"), not an absence — and somebody ticked in error has
   * to be untickable by the same file that got it right. That is the money-REMOVING direction,
   * which is exactly why it is counted out loud on the confirm button.
   *
   * WHY THE BROWSER READS IT. Same reason as before: the transport to the engine is JSONP, which is
   * GET, and a spreadsheet does not fit in a URL. FileReader means the file — which names every
   * member of staff and why each one missed a bonus — never leaves the machine. Writes go through
   * `incentive_save`, one person at a time, so that route's existing refusals (imported period,
   * locked pending approval, role check) are the only guards there are.
   */

  /* ── .xlsx, without a library ───────────────────────────────────────────────────────────────────
     An xlsx is a ZIP of XML. Browsers cannot unzip, but they CAN inflate: DecompressionStream
     ('deflate-raw') is native, and every entry Excel writes is either deflated or stored. So this
     walks the ZIP's end-of-central-directory record, inflates the sheets, and hands the XML to
     DOMParser — about eighty lines against a dependency this repo does not have and a "save as CSV"
     step Mike would have to remember every fortnight. */
  async function impInflate(buf, method) {
    if (method === 0) return buf;                       // stored
    var ds = new DecompressionStream('deflate-raw');
    var stream = new Blob([buf]).stream().pipeThrough(ds);
    return await new Response(stream).arrayBuffer();
  }

  async function impUnzip(arrayBuffer) {
    var dv = new DataView(arrayBuffer), u8 = new Uint8Array(arrayBuffer);
    /* Find the End Of Central Directory record: signature 0x06054b50, scanning back from the tail
       because a zip comment may follow it. */
    var eocd = -1;
    for (var i = arrayBuffer.byteLength - 22; i >= 0 && i > arrayBuffer.byteLength - 66000; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('not a readable .xlsx (no zip directory)');
    var count = dv.getUint16(eocd + 10, true), off = dv.getUint32(eocd + 16, true);
    var out = Object.create(null);
    for (var n = 0; n < count; n++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      var method = dv.getUint16(off + 10, true);
      var csize  = dv.getUint32(off + 20, true);
      var nlen   = dv.getUint16(off + 28, true);
      var elen   = dv.getUint16(off + 30, true);
      var clen   = dv.getUint16(off + 32, true);
      var lho    = dv.getUint32(off + 42, true);
      var name   = new TextDecoder().decode(u8.subarray(off + 46, off + 46 + nlen));
      /* The local header repeats the name and extra field with its OWN lengths — the central
         directory's are not reliable for locating the data. */
      var lnlen = dv.getUint16(lho + 26, true), lelen = dv.getUint16(lho + 28, true);
      var start = lho + 30 + lnlen + lelen;
      out[name] = { method: method, bytes: u8.subarray(start, start + csize) };
      off += 46 + nlen + elen + clen;
    }
    return out;
  }

  function impColOf(ref) { var m = /^([A-Z]+)/.exec(ref || ''); return m ? m[1] : ''; }
  function impRowOf(ref) { var m = /(\d+)/.exec(ref || ''); return m ? +m[1] : 0; }
  /* AA -> 27. Needed because a sheet is addressed by letter and we want dense arrays. */
  function impColIdx(letters) {
    var n = 0;
    for (var i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n - 1;
  }

  /* Elements by LOCAL name, whatever prefix the writer chose. Excel writes `<c>`; some exporters
     (Mike's "COMPATIBLE" file, 2026-10-27) write `<x:c>` with the same namespace bound to `x`, and
     getElementsByTagName('c') matches neither `x:c` nor anything else in that file — it read as an
     empty workbook and was refused as "no Name and Yes/No columns". */
  function impTags(node, name) {
    return node.getElementsByTagNameNS ? node.getElementsByTagNameNS('*', name)
                                       : node.getElementsByTagName(name);
  }

  /* Every sheet, as rows of trimmed strings — the same shape impParseCsv returns, so everything
     downstream is blind to which kind of file it came from. */
  async function impReadXlsx(arrayBuffer) {
    var files = await impUnzip(arrayBuffer);
    var dec = new TextDecoder();
    async function xml(path) {
      if (!files[path]) return null;
      var raw = await impInflate(files[path].bytes, files[path].method);
      return new DOMParser().parseFromString(dec.decode(raw), 'application/xml');
    }
    /* Strings live in ONE of two places and Excel picks per save: inline on the cell, or pooled in
       sharedStrings with the cell holding an index. A reader that handles only the pool returns a
       sheet of blanks for the other, which looks like an empty file rather than an unread one. */
    var shared = [];
    var ss = await xml('xl/sharedStrings.xml');
    if (ss) {
      var items = impTags(ss, 'si');
      for (var s = 0; s < items.length; s++) {
        var ts = impTags(items[s], 't'), acc = '';
        for (var t = 0; t < ts.length; t++) acc += ts[t].textContent || '';
        shared.push(acc);
      }
    }
    var wb = await xml('xl/workbook.xml');
    var names = [];
    if (wb) {
      var sh = impTags(wb, 'sheet');
      for (var q = 0; q < sh.length; q++) names.push(sh[q].getAttribute('name') || ('Sheet' + (q + 1)));
    }
    var out = [];
    for (var idx = 1; files['xl/worksheets/sheet' + idx + '.xml']; idx++) {
      var doc = await xml('xl/worksheets/sheet' + idx + '.xml');
      var cells = impTags(doc, 'c'), rows = [];
      for (var c2 = 0; c2 < cells.length; c2++) {
        var cell = cells[c2], ref = cell.getAttribute('r') || '', ty = cell.getAttribute('t');
        var val = '';
        if (ty === 'inlineStr') {
          var its = impTags(cell, 't');
          for (var y = 0; y < its.length; y++) val += its[y].textContent || '';
        } else {
          var vs = impTags(cell, 'v');
          var raw2 = vs.length ? (vs[0].textContent || '') : '';
          val = (ty === 's') ? (shared[+raw2] || '') : raw2;
        }
        val = String(val).trim();
        if (val === '') continue;
        var r = impRowOf(ref) - 1, k = impColIdx(impColOf(ref));
        if (r < 0 || k < 0) continue;
        while (rows.length <= r) rows.push([]);
        while (rows[r].length <= k) rows[r].push('');
        rows[r][k] = val;
      }
      out.push({ name: names[idx - 1] || ('Sheet' + idx), rows: rows });
    }
    return out;
  }

  /* Quoted fields, escaped quotes, embedded newlines, and Excel's BOM. Hand-rolled because the
     alternative is a dependency, and this file has none. Kept alongside the xlsx reader because a
     "save as CSV" is a perfectly good way to hand this screen the same list. */
  function impParseCsv(text) {
    var rows = [], row = [], cur = '', quoted = false;
    var s = String(text == null ? '' : text).replace(/^﻿/, '');
    for (var i = 0; i < s.length; i++) {
      var c = s.charAt(i);
      if (quoted) {
        if (c !== '"') { cur += c; continue; }
        if (s.charAt(i + 1) === '"') { cur += '"'; i++; } else quoted = false;
        continue;
      }
      if (c === '"') { quoted = true; continue; }
      if (c === ',') { row.push(cur); cur = ''; continue; }
      if (c === '\n') { row.push(cur); rows.push(row); row = []; cur = ''; continue; }
      if (c === '\r') continue;
      cur += c;
    }
    if (cur !== '' || row.length) { row.push(cur); rows.push(row); }
    return rows.map(function (r) { return r.map(function (x) { return String(x).trim(); }); });
  }

  /* A workbook leads with a title and a date range, and Mike's second sheet is a summary whose
     first row is a sentence. Take the first row that both names a person-ish column and has real
     width — a title row has one cell. */
  function impHeaderRow(rows) {
    for (var i = 0; i < Math.min(rows.length, 25); i++) {
      var r = rows[i] || [], filled = r.filter(function (c) { return c !== ''; });
      if (filled.length < 2) continue;
      if (r.some(function (c) { return /name|employee/i.test(c); })) return i;
    }
    return -1;
  }

  /* "Kettler, Michael" and "Michael Kettler" are the same person; METRC alone spells the same name
     three ways. Lowercased, depunctuated, comma-flipped, and finally compared as a SORTED token set
     so word order stops mattering. Deliberately not a fuzzy score — a near-miss that silently
     hands one person another's bonus is worse than an unmatched row somebody can see. */
  function impKey(name) {
    var s = String(name || '').toLowerCase().replace(/[^a-z, ]/g, ' ');
    if (s.indexOf(',') >= 0) { var p = s.split(','); s = p[1] + ' ' + p[0]; }
    return s.replace(/\s+/g, ' ').trim();
  }
  function impTokens(name) {
    return impKey(name).split(' ').filter(function (t) { return t.length > 1; }).sort().join(' ');
  }

  /* CLOSE SPELLING, the rung after exact (Sky, 2026-09-15: "see Rose and Levy"). Mike's list types
     names by hand — "Laurel Nelson" for Laural, "Kristen Bailey" for Kristin — and exact-or-nothing
     put both in "not on this pay period", which on a Yes row silently withholds a bonus.

     Deliberately narrow: the SURNAME must match exactly, the first name must be within two letters
     of that person's legal first name or the name they go by, and exactly ONE person on the period
     may fit. Two candidates is not a match, it is a guess — reported, never picked. Every hit is
     marked `close` and shown as such in the preview, because a tick saved against the wrong person
     moves money for two people. */
  function impEditDistance(a, b) {
    if (a === b) return 0;
    var prev = [], cur, i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur = [i];
      for (j = 1; j <= b.length; j++) {
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1));
      }
      prev = cur;
    }
    return prev[b.length];
  }
  function impFirstLast(name) {
    var t = impKey(name).split(' ').filter(Boolean);
    return t.length < 2 ? null : { first: t[0], last: t[t.length - 1] };
  }
  function impCloseMatch(name, roster, used) {
    var f = impFirstLast(name);
    if (!f || f.first.length < 3) return null;
    var fits = roster.filter(function (r) {
      if (used[r.id]) return false;
      return [r.legal, r.name].some(function (n) {
        var g = impFirstLast(n);
        return g && g.last === f.last && g.first.length >= 3 && impEditDistance(g.first, f.first) <= 2;
      });
    });
    return fits.length === 1 ? fits[0] : null;
  }

  /* Everyone the current period can hold an input for, with the section they sit in — a manager's
     own tick is not what pays them, so the section decides how a row is reported. A row with no
     employee_id is skipped: incentive_save keys on it, so a tick saved against a blank goes
     nowhere. Those people are already reported by the engine as `unmatched`. */
  function impRoster(d) {
    var out = [];
    (d.budtenders || []).forEach(function (r) {
      if (r && r.employee_id) out.push({ id: r.employee_id, name: incName(r), legal: r.full_name || '',
                                         store: r.storeName || '', slug: r.storeSlug || '', section: 'budtender' });
    });
    (d.managers || []).forEach(function (r) {
      if (r && r.employee_id) out.push({ id: r.employee_id, name: incName(r), legal: r.full_name || '',
                                         store: r.storeName || '', slug: r.storeSlug || '', section: 'manager' });
    });
    if (d.admin && d.admin.employee_id) {
      out.push({ id: d.admin.employee_id, name: incName(d.admin), legal: d.admin.full_name || '',
                 store: '', slug: '', section: 'admin' });
    }
    return out;
  }

  var ATT_YES = /^(y|yes|true|1|eligible|x|✓)$/i;
  var ATT_NO  = /^(n|no|false|0|not eligible|ineligible|-|—)$/i;

  /* Which sheet, which columns. Mike's workbook has a second "Summary" sheet with no Name column,
     so the sheet is CHOSEN rather than assumed to be the first: the one whose header names a person
     and a yes/no. Everything is reported in the preview so a wrong pick is visible, not silent. */
  function attPlan(sheets) {
    var best = null;
    sheets.forEach(function (sh, si) {
      var hi = impHeaderRow(sh.rows);
      if (hi < 0) return;
      var headers = sh.rows[hi] || [];
      function find(re, avoid) {
        for (var i = 0; i < headers.length; i++) {
          if (!re.test(headers[i])) continue;
          if (avoid && avoid.test(headers[i])) continue;
          return i;
        }
        return -1;
      }
      var AVOID = /supervisor|manager\b|department|store|location|company/i;
      var nameCol = find(/employee\s*name|^name$|full\s*name/i, AVOID);
      if (nameCol < 0) nameCol = find(/name/i, AVOID);
      /* `yes or no` / `qualif`: Mike's 10/12 list headed the column "Yes or No", and his other file
         "Qualifies for Attendance Bonus". */
      var attCol  = find(/attendance|eligib|qualif|bonus\s*\(?y|yes\s*(or|\/)\s*no/i, null);
      /* No column named attendance? Fall back to the first column whose VALUES are yes/no — a
         header can be spelled anything, but the vocabulary in the cells cannot be mistaken.
         MOSTLY yes/no, not all: one "Pending" used to disqualify the whole column, which refused the
         file outright. That cell is still skipped and named by attBuild — never read as a No. */
      if (attCol < 0) {
        for (var k = 0; k < headers.length && attCol < 0; k++) {
          if (k === nameCol) continue;
          var seen = 0, yn = 0;
          for (var r = hi + 1; r < sh.rows.length; r++) {
            var v = String((sh.rows[r] || [])[k] || '').trim();
            if (!v) continue;
            seen++;
            if (ATT_YES.test(v) || ATT_NO.test(v)) yn++;
          }
          if (yn >= 3 && yn >= seen * 0.8) attCol = k;
        }
      }
      if (nameCol < 0 || attCol < 0) return;
      var cand = { sheetIndex: si, sheetName: sh.name, headerRow: hi, headers: headers,
                   nameCol: nameCol, attCol: attCol,
                   noteCol: find(/note|reason|comment|detail/i, null),
                   storeCol: find(/store|location|site/i, null),
                   body: sh.rows.slice(hi + 1).filter(function (r) {
                     return (r || []).some(function (c) { return c !== ''; });
                   }) };
      if (!best || cand.body.length > best.body.length) best = cand;
    });
    return best;
  }

  /* Match the file against the period and classify every row by what saving it would DO. The
     categories are the point: "matched" alone would put a manager whose tick changes nothing in the
     same list as a budtender about to gain $15. */
  function attBuild(plan, roster, inputs, T) {
    var used = Object.create(null);
    var change = [], same = [], noeffect = [], absent = [], unreadable = [];
    /* Everyone some row names EXACTLY, found before any close guess is made — so a misspelled row
       near the top cannot take a person a correctly spelled row further down is about. */
    var exactly = Object.create(null);
    (plan.body || []).forEach(function (r) {
      var k = impTokens(String(r[plan.nameCol] || '').trim());
      if (!k) return;
      roster.forEach(function (p) { if (impTokens(p.name) === k || impTokens(p.legal) === k) exactly[p.id] = 1; });
    });

    (plan.body || []).forEach(function (r) {
      var name = String(r[plan.nameCol] || '').trim();
      if (!name) return;
      var raw  = String(r[plan.attCol] || '').trim();
      var note = plan.noteCol >= 0 ? String(r[plan.noteCol] || '').trim() : '';
      var fileStore = plan.storeCol >= 0 ? String(r[plan.storeCol] || '').trim() : '';

      var want = ATT_YES.test(raw) ? true : ATT_NO.test(raw) ? false : null;

      var tk = impTokens(name), hit = null, close = false;
      for (var j = 0; j < roster.length && !hit; j++) {
        if (tk && (impTokens(roster[j].name) === tk || impTokens(roster[j].legal) === tk)) hit = roster[j];
      }
      if (!hit) {
        hit = impCloseMatch(name, roster.filter(function (p) { return !exactly[p.id]; }), used);
        close = !!hit;
      }

      var rec = { name: name, raw: raw, want: want, note: note, fileStore: fileStore,
                  who: hit ? hit.name : '', id: hit ? hit.id : '', store: hit ? hit.store : '',
                  section: hit ? hit.section : '', slug: hit ? hit.slug : '', close: close };

      /* An unrecognised value is REPORTED, never guessed. "Pending", "N/A" and a blank all read as
         "not yes", and treating them as No would silently strip a bonus on a typo. */
      if (want === null) { unreadable.push(rec); return; }
      if (!hit) { absent.push(rec); return; }
      if (used[hit.id]) { rec.dupe = true; unreadable.push(rec); return; }
      used[hit.id] = 1;

      /* A manager's own att is not read by incCalcMgr_ — what pays them is how many of THEIR
         budtenders are ticked. Writing it is harmless and honest to Mike's list, but calling it a
         change would overstate what the import does, so it gets its own bucket. Admin likewise. */
      if (hit.section !== 'budtender') { noeffect.push(rec); return; }

      var now = !!(inputs && inputs[hit.id] && inputs[hit.id].att);
      rec.now = now;
      (now === want ? same : change).push(rec);
    });

    var missing = roster.filter(function (r) { return !used[r.id] && r.section === 'budtender'; });

    /* The dollar figure, computed the way the math actually computes it rather than by counting
       heads: a budtender ticked adds their own attendanceBonus AND teamAttendancePerHead to their
       store's manager. Reporting only the first understates every change by two thirds. */
    var perHead = (T && T.manager && T.manager.teamAttendancePerHead) || 0;
    var each    = (T && T.budtender && T.budtender.attendanceBonus) || 0;
    var mgrSlugs = Object.create(null);
    roster.forEach(function (r) { if (r.section === 'manager') mgrSlugs[r.slug] = 1; });
    var gain = 0, lose = 0;
    change.forEach(function (c) {
      var amt = each + (mgrSlugs[c.slug] ? perHead : 0);
      if (c.want) gain += amt; else lose += amt;
    });

    return { change: change, same: same, noeffect: noeffect, absent: absent,
             unreadable: unreadable, missing: missing,
             gaining: change.filter(function (c) { return c.want; }).length,
             losing:  change.filter(function (c) { return !c.want; }).length,
             gain: gain, lose: lose, net: gain - lose };
  }

  function attImport(d) {
    if (document.getElementById('crewImpBack')) return;
    var pp = (d.payPeriod && d.payPeriod.start) || d.pp_start || '';
    var ppEnd = (d.payPeriod && d.payPeriod.end) || d.pp_end || '';
    var T = d.thresholds || {};
    var roster = impRoster(d);
    /* THE INPUTS OBJECT IS TAKEN FROM `d`, ONCE, and both the preview and the commit use that same
       reference. In the running app it IS incInputs() — `d` is inc.data — so mutating it after each
       save is what lets paintIncentive() repaint without a round trip. Reading the global here
       instead would make the modal a function of app state rather than of its argument, which is
       how a preview ends up describing a different period from the one it was opened for. */
    var inputs = d.inputs || incInputs() || {};
    var plan = null, built = null, busy = false, fileName = '';

    var back = el('div', 'crew-imp-back'); back.id = 'crewImpBack';
    var box  = el('div', 'crew-imp');
    back.appendChild(box);
    function close() { if (!busy) { document.removeEventListener('keydown', onKey); back.remove(); } }
    function onKey(e) { if (e.key === 'Escape') close(); }
    back.addEventListener('mousedown', function (e) { if (e.target === back) close(); });
    document.addEventListener('keydown', onKey);

    function rowsHtml(list, cls, label) {
      if (!list.length) return '';
      return list.map(function (m) {
        return '<tr class="' + cls + '"><td>' + esc(m.name) +
          (m.raw ? ' <span class="crew-imp-tag ' + (m.want ? 'yes' : m.want === false ? 'no' : 'huh') + '">' +
                   esc(m.raw) + '</span>' : '') + '</td>' +
          '<td>' + esc(m.who || label) +
            (m.close ? ' <span class="crew-imp-tag huh" title="Spelled differently in the file — matched ' +
                       'on surname and a first name within two letters. Check it is the right person.">' +
                       'spelling differs</span>' : '') + '</td>' +
          '<td class="dim">' + esc(m.store || m.fileStore) + '</td>' +
          '<td class="dim note">' + esc(m.note) + '</td></tr>';
      }).join('');
    }

    function paint() {
      var h = ['<div class="crew-imp-head"><span>Import attendance · ' +
               esc(incPeriodLabel(pp, ppEnd)) + '</span>' +
               '<button class="inc-tray-x" id="impX" title="Close">✕</button></div>',
               '<div class="crew-imp-body">'];

      if (!plan) {
        h.push('<p class="crew-imp-lede">Drop <b>Mike\'s attendance bonus list</b> for this period — ' +
               'the <b>.xlsx</b> as he saves it, or a CSV. It is read here in the browser; the file ' +
               'names every member of staff and why each one missed, and it never leaves this machine.</p>');
        h.push('<div class="crew-imp-drop" id="impDrop">Drop the file here<br>' +
               '<button type="button" class="gx-btn" id="impPick" style="margin-top:10px">Choose file…</button></div>');
        h.push('<p class="crew-imp-lede"><b>This one changes pay.</b> A tick adds $' +
               esc(String((T.budtender && T.budtender.attendanceBonus) || 0)) +
               ' to that person and $' + esc(String((T.manager && T.manager.teamAttendancePerHead) || 0)) +
               ' to their store manager, and both reach the Capstone export. Nothing is written ' +
               'until you have seen the totals.</p>');
      } else if (built) {
        /* Which sheet and which columns it read, before any number — a wrong pick has to be
           visible here rather than inferred from a total that looks a bit off. */
        h.push('<p class="crew-imp-lede"><b>' + esc(fileName) + '</b> · sheet <b>' +
               esc(plan.sheetName) + '</b> · <b>' + plan.body.length + '</b> rows · reading ' +
               '<b>' + esc(plan.headers[plan.nameCol]) + '</b> and <b>' +
               esc(plan.headers[plan.attCol]) + '</b>' +
               (plan.noteCol >= 0 ? ' with <b>' + esc(plan.headers[plan.noteCol]) + '</b>' : '') + '.</p>');

        /* The headline is the money, not the row count. */
        h.push('<div class="crew-imp-sum">' +
               '<div class="crew-imp-stat"><b class="up">' + built.gaining + '</b><span>gaining the bonus</span></div>' +
               '<div class="crew-imp-stat"><b class="down">' + built.losing + '</b><span>losing it</span></div>' +
               '<div class="crew-imp-stat"><b>' + esc(m0(built.net)) + '</b><span>net change to payroll</span></div>' +
               '</div>');
        if (built.lose) {
          h.push('<div class="crew-imp-warn"><b>' + esc(m0(built.lose)) + ' comes off</b> — ' +
                 built.losing + ' ' + (built.losing === 1 ? 'person is' : 'people are') +
                 ' ticked today and this file says they are not eligible. That is the file doing its ' +
                 'job, but it is the direction worth reading twice.</div>');
        }

        h.push('<div class="crew-imp-tw"><table class="crew-imp-t"><thead><tr>' +
               '<th>In the file</th><th>On this period</th><th>Store</th><th>Mike\'s note</th>' +
               '</tr></thead><tbody>');
        if (built.change.length) {
          h.push('<tr class="grp"><td colspan="4">Will change — ' + built.change.length + '</td></tr>');
          h.push(rowsHtml(built.change, 'chg', ''));
        }
        if (built.same.length) {
          h.push('<tr class="grp"><td colspan="4">Already correct — ' + built.same.length + '</td></tr>');
          h.push(rowsHtml(built.same, 'dimrow', ''));
        }
        if (built.noeffect.length) {
          h.push('<tr class="grp"><td colspan="4">Written, but changes no bonus — ' +
                 built.noeffect.length + '</td></tr>');
          h.push(rowsHtml(built.noeffect, 'dimrow', ''));
        }
        if (built.absent.length) {
          h.push('<tr class="grp"><td colspan="4">Not on this pay period — ' + built.absent.length + '</td></tr>');
          h.push(rowsHtml(built.absent, 'dimrow', 'nobody on this period'));
        }
        if (built.unreadable.length) {
          h.push('<tr class="grp bad"><td colspan="4">Could not read — ' + built.unreadable.length + '</td></tr>');
          h.push(rowsHtml(built.unreadable, 'miss', 'skipped'));
        }
        h.push('</tbody></table></div>');

        if (built.noeffect.length) {
          h.push('<div class="crew-imp-warn"><b>A manager\'s own tick does not pay them.</b> What ' +
                 'pays a store manager is how many of their budtenders are ticked, so those rows ' +
                 'are saved to match Mike\'s list and change no figure.</div>');
        }
        if (built.missing.length) {
          h.push('<div class="crew-imp-warn"><b>' + built.missing.length +
                 ' budtender(s) on this period are not in the file</b> — ' +
                 esc(built.missing.slice(0, 8).map(function (m) { return m.name; }).join(', ')) +
                 (built.missing.length > 8 ? ' and ' + (built.missing.length - 8) + ' more' : '') +
                 '. They keep whatever they are set to now; this import will not touch them.</div>');
        }
        if (built.unreadable.length) {
          h.push('<div class="crew-imp-warn bad"><b>' + built.unreadable.length +
                 ' row(s) were skipped</b> — a Yes/No that is neither, or a second row for somebody ' +
                 'already read. Guessing either one would move money on an assumption.</div>');
        }
      }

      h.push('</div><div class="crew-imp-foot">');
      if (plan && built) {
        var n = built.change.length + built.noeffect.length;
        h.push('<button type="button" class="gx-btn gx-btn-green" id="impGo"' + (n ? '' : ' disabled') +
               '>' + (built.change.length
                 ? 'Save ' + built.change.length + ' change' + (built.change.length === 1 ? '' : 's') +
                   ' · ' + esc(m0(built.net)) + ' net'
                 : 'Nothing to change') + '</button>');
        h.push('<button type="button" class="gx-btn" id="impRedo">Choose a different file</button>');
      }
      h.push('<span class="crew-imp-spacer"></span><span class="crew-imp-prog" id="impProg"></span>' +
             '<button type="button" class="gx-btn" id="impCancel">Close</button></div>');
      box.innerHTML = h.join('');
      wire();
    }

    function rebuild() { built = attBuild(plan, roster, inputs, T); }

    /* The status line: a spinner and words while something is happening, nothing when it is not. */
    function status(text) {
      var prog = box.querySelector('#impProg');
      if (!prog) return;
      prog.textContent = text || '';
      prog.classList.toggle('is-busy', !!text);
    }

    async function load(file) {
      if (!file) return;
      fileName = file.name || 'the file';
      /* Reading is local and usually quick, but a large workbook on a slow laptop is not — and until
         the preview paints, the drop zone was the only thing on screen and it did not change. */
      var dz = box.querySelector('#impDrop');
      if (dz) {
        dz.classList.add('is-busy');
        dz.innerHTML = '<span class="crew-imp-prog is-busy">Reading ' + esc(fileName) + '…</span>';
      }
      try {
        var sheets;
        if (/\.xlsx?$/i.test(fileName) || /sheet|excel/i.test(file.type || '')) {
          sheets = await impReadXlsx(await file.arrayBuffer());
        } else {
          sheets = [{ name: fileName, rows: impParseCsv(await file.text()) }];
        }
        var p = attPlan(sheets);
        if (!p) {
          toast('No name and Yes/No columns found — is this the attendance bonus list?', true);
          paint();
          return;
        }
        plan = p; rebuild(); paint();
      } catch (e) {
        toast('Could not read that file: ' + ((e && e.message) || 'unknown'), true);
        paint();
      }
    }

    function wire() {
      var x = box.querySelector('#impX'); if (x) x.addEventListener('click', close);
      var c = box.querySelector('#impCancel'); if (c) c.addEventListener('click', close);
      var redo = box.querySelector('#impRedo');
      if (redo) redo.addEventListener('click', function () { plan = null; built = null; paint(); });

      var drop = box.querySelector('#impDrop');
      if (drop) {
        var pick = box.querySelector('#impPick');
        if (pick) pick.addEventListener('click', function () {
          var inp = document.createElement('input');
          inp.type = 'file'; inp.accept = '.xlsx,.xls,.csv,text/csv';
          inp.addEventListener('change', function () { load(inp.files && inp.files[0]); });
          inp.click();
        });
        ['dragenter', 'dragover'].forEach(function (ev) {
          drop.addEventListener(ev, function (e) { e.preventDefault(); e.stopPropagation(); });
        });
        drop.addEventListener('drop', function (e) {
          e.preventDefault(); e.stopPropagation();
          load(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
        });
      }
      var go = box.querySelector('#impGo');
      if (go) go.addEventListener('click', commit);
    }

    /* ONE REQUEST FOR THE WHOLE LIST (2026-09-15). This used to call `incentive_save` once per
       person, and nineteen people took a minute or two — not because the writes are slow (they are
       milliseconds) but because each one is its own Apps Script round trip, queued behind the last.
       `incentive_att_batch` does the same writes in one execution, under one lock, from one read of
       the inputs tab.

       ONE REQUEST ID FOR THE WHOLE IMPORT, not one per person. A copy that stalls and lands after
       Mike has changed a tick by hand must not put the file's answer back, and forty separate ids
       would each have to be replayed on their own to stop that.

       STILL NOT ATOMIC, AND STILL SAYS SO. The engine writes each person's row on its own and
       returns who was written and who was not; a partial run leaves whoever was written holding
       Mike's answer and the rest holding what they had. What changed is that a REFUSAL — a closed
       period, one locked pending approval, a read-only session — now stops the whole batch at the
       door instead of failing once per person.

       The preview and its confirm are untouched: the dollar figures in both directions are what
       Sky approves, and nothing about how the rows travel changes what they say. */
    async function commit() {
      var rows = built.change.concat(built.noeffect);
      if (!rows.length) return;
      if (built.lose && !window.confirm(
            'This takes ' + m0(built.lose) + ' off ' + built.losing + ' ' +
            (built.losing === 1 ? 'person' : 'people') + ' and adds ' + m0(built.gain) + ' to ' +
            built.gaining + '.\n\nNet change to payroll for this period: ' + m0(built.net) +
            '.\n\nSave Mike\'s list?')) return;
      busy = true;
      var go = box.querySelector('#impGo');
      if (go) { go.disabled = true; go.textContent = 'Saving…'; }
      /* Close and Choose-a-different-file do nothing while this runs (close() refuses when busy), so
         they are disabled rather than left looking pressable — a button that silently ignores a click
         is the other half of why this read as frozen. */
      ['#impRedo', '#impCancel', '#impX'].forEach(function (sel) {
        var b = box.querySelector(sel); if (b) b.disabled = true;
      });
      var foot = box.querySelector('.crew-imp-foot');
      if (foot && !foot.querySelector('.crew-imp-keepopen')) {
        var keep = el('span', 'crew-imp-keepopen');
        keep.textContent = 'The whole list is saved in one go. Keep this open until it finishes.';
        foot.appendChild(keep);
      }
      status('Saving all ' + rows.length + ' — one request, a few seconds…');

      /* `<id>:<1|0>` pairs. Compact because this is a JSONP GET and the list rides in the URL —
         JSON's quotes and braces triple in length once encoded, and a forty-person file is real. */
      var att = rows.map(function (m) { return m.id + ':' + (m.want ? '1' : '0'); }).join(',');
      var wanted = Object.create(null);
      rows.forEach(function (m) { wanted[m.id] = m; });

      var done = 0, failed = [];
      try {
        /* 90s, not 20: this is one request doing what nineteen used to, and Apps Script holds a
           request 15-37s before it even starts. The retry is safe because the id rides both
           attempts — a late copy is answered from the record, never re-applied. */
        var r = await Engine.jsonp('incentive_att_batch',
                  { token: token(), pp_start: pp, att: att, request_id: payRequestId() },
                  { timeoutMs: 90000, retries: 1 });
        if (!r) throw new Error('no answer from the engine');
        if (r.ok === false && !(r.saved && r.saved.length)) throw new Error(r.error || 'save failed');

        /* A late retry reports the period's inputs as they stand NOW — somebody may have changed a
           tick since. Trust that over this file. */
        if (r.already_applied && r.now && r.now.inputs_by_id) {
          Object.keys(r.now.inputs_by_id).forEach(function (id) { inputs[id] = r.now.inputs_by_id[id]; });
          done = (r.saved || []).length;
        } else {
          (r.saved || []).forEach(function (id) {
            if (!wanted[id]) return;
            inputs[id] = inputs[id] || {};
            inputs[id].att = !!wanted[id].want;
            done++;
          });
        }
        (r.failed || []).forEach(function (f) {
          /* The engine names people by id; the reader knows them by name. */
          var m = wanted[String(f).split(':')[0]];
          failed.push((m ? (m.who || m.name) : String(f).split(':')[0]) +
                      ' (' + String(f).slice(String(f).indexOf(':') + 1).trim() + ')');
        });
      } catch (e) {
        /* The request itself did not land, so NOBODY is known to be written. Saying so beats
           guessing in either direction — the preview is still on screen and can be re-run. */
        failed = [(e && e.message) || 'the import could not be sent'];
        done = 0;
      }

      busy = false;
      status('');
      paintIncentive();
      if (failed.length) {
        toast('Saved ' + done + ' of ' + rows.length + ' — failed: ' + failed.slice(0, 3).join('; ') +
              (failed.length > 3 ? ' and ' + (failed.length - 3) + ' more' : ''), true);
        rebuild(); paint();
      } else {
        toast('Attendance saved for ' + done + ' ' + (done === 1 ? 'person' : 'people'));
        close();
      }
    }

    paint();
    document.body.appendChild(back);
  }

  async function loadIncentive(ppStart) {
    /* View-only state does not survive a period change: the view goes back to its default, which is
       grouped by store. An imported period renders flat (still in store order) whatever this says. */
    incGrouped = true;
    incUnlocked = Object.create(null);
    inc.loading = true; inc.error = ''; paintIncentive();
    try {
      var params = { token: token() };
      if (ppStart) params.pp_start = ppStart;
      if (inc.approveToken && ppStart === inc.approvePp) params.approve_token = inc.approveToken;
      /* 90s, NOT 45s (2026-09-15, Sky hit "failed after 2 tries: jsonp timeout"). Measured that
         morning: the route's own work was ~11s, but Apps Script held requests 15-37s before and
         around running it, so the whole round trip landed at 25-48s — astride a 45s budget. A
         timeout there does not detect a failure, it CAUSES one: the first attempt is abandoned just
         before it answers, and the retry queues a second full computation behind the first.
         The longer budget costs nothing on the case retries exist for: the second hop's HTML page
         fires script.onerror instantly and is retried without spending any of it (gx-client.js).
         The engine now returns `timings` (ms per stage) to tell its own time from the queue's. */
      var r = await Engine.jsonp('incentive', params, { timeoutMs: 90000, retries: 1 });
      if (!r || r.ok === false) throw new Error((r && r.error) || 'could not load');
      inc.data = r;
      inc.pp = r.pp_start || (r.payPeriod && r.payPeriod.start) || '';
    } catch (e) {
      inc.error = (e && e.message) || 'could not load incentive data';
      inc.data = null;
    }
    inc.loading = false;
    paintIncentive();
  }
  // ─── boot ────────────────────────────────────────────────────────────────────
  /* ── THE SAVED COPY: open on the last visit's roster, minus anything about money ──────────────
   *
   * Opening Crew cost 7.5s cold and 3.3s warm (measured 2026-10-02, live), and 26s when the /exec
   * hop is in one of its degraded windows. The engine is not at fault — boot is already ONE call
   * and the join is cached 10 minutes server-side. It is the hop, and nothing in this file can
   * shorten it. What this file CAN do is stop making a person watch it: paint the roster from the
   * last visit on the first frame and let the live load replace it behind them. Sales has done
   * exactly this since v2.611.
   *
   * FIVE COLUMNS ARE NEVER SAVED: wage, birthday, permit_number, employee_number, swipeclock_code.
   * They are the reason a Cloudflare cache was rejected for this app, and the same reasoning
   * applies to a laptop's disk — those two decisions should not have different answers. Everything
   * the LIST draws (name, store, role, avatar, anniversary, retired, flags) is kept, so the roster
   * paints complete; the five arrive seconds later with the live load.
   *
   * `flags` IS KEPT, AND THAT IS WHAT MAKES THE STRIP SAFE. The engine computes the gap dots, so a
   * row whose wage has been stripped still carries `flags: ['wage']` only if a wage was genuinely
   * missing when it was saved. Recomputing gaps here from the stripped values would paint a
   * "missing wage" dot on every person in the company — which is precisely the shape of the
   * 2026-10-03 incident, manufactured on purpose. The dots stay the engine's answer.
   *
   * `_pending` MARKS THE STRIPPED ROWS so the detail pane can say "loading" where it would
   * otherwise say "Not set". Blank and unknown are different claims, and on a payroll screen the
   * difference is the whole thing. */
  var ROSTER_SAVE_KEY = 'gx_crew_roster_v1';
  var ROSTER_SAVE_MAX_AGE_MS = 72 * 3600 * 1000;
  var ROSTER_UNSAVED_FIELDS = ['wage', 'birthday', 'permit_number', 'employee_number', 'swipeclock_code'];

  function rosterStrip_(rows) {
    return (rows || []).map(function (row) {
      var out = {};
      for (var k in row) if (Object.prototype.hasOwnProperty.call(row, k)) out[k] = row[k];
      ROSTER_UNSAVED_FIELDS.forEach(function (f) { delete out[f]; });
      out._pending = ROSTER_UNSAVED_FIELDS.slice();
      return out;
    });
  }

  /* Saved only when the response is WHOLE. A roster whose review queue or EoM log failed is fine to
     USE for this visit — the rows are real — but storing it would paint tomorrow's first frame from
     a half-answer with no way to tell. Leaderboard's `_isErrorPayload` rule, same reasoning. */
  function rosterSaveCopy_(r) {
    try {
      if (!r || !r.ok || !(r.rows || []).length) return;
      if (r.include_retired) return;              // the retired view is a deliberate click, not the open
      if (r.review && r.review.ok === false) return;
      if (r.eom_history && r.eom_history.ok === false) return;
      localStorage.setItem(ROSTER_SAVE_KEY, JSON.stringify({
        saved_at: Date.now(),
        rows: rosterStrip_(r.rows),
        shirt_sizes: r.shirt_sizes || [], role_titles: r.role_titles || [],
        identity_source: r.identity_source || null, retired_total: r.retired_total || 0,
      }));
    } catch (e) { /* a full or blocked disk costs the shortcut, never the load */ }
  }

  /* Returns null on ANYTHING wrong — missing, unparseable, too old, empty. A saved copy is an
     accelerator; it must never be a reason the app shows something it cannot stand behind. */
  function rosterReadCopy_() {
    try {
      var raw = localStorage.getItem(ROSTER_SAVE_KEY);
      if (!raw) return null;
      var o = JSON.parse(raw);
      if (!o || !o.saved_at || !(o.rows || []).length) return null;
      if (Date.now() - o.saved_at > ROSTER_SAVE_MAX_AGE_MS) return null;
      return o;
    } catch (e) { return null; }
  }

  function rosterForgetCopy_() {
    try { localStorage.removeItem(ROSTER_SAVE_KEY); } catch (e) {}
  }

  /* The shared burning-joint loading screen (gx-jointloader.js, loaded by URL). Shown for the first
     load after sign-in only, until the live roster has really landed; a refetch after a save
     (`quiet`) never covers the screen. Every exit from boot() ends it: done() on success,
     cancel() on anything else, so it can never be left over a failure message or the sign-in form. */
  var jointLoader = null;
  function jointShow() {
    if (jointLoader || !window.GXJointLoader) return;
    try { jointLoader = GXJointLoader.screen({ appName: 'Crew' }); } catch (e) { jointLoader = null; }
  }
  function jointEnd(finished) {
    var l = jointLoader; jointLoader = null;
    if (!l) return;
    try { if (finished) l.done(); else l.cancel(); } catch (e) {}
  }

  async function boot(quiet) {
    if (!window.GXClient) { renderStatus('⚠️ gx-client failed to load — cannot reach GX Core.'); return; }
    if (!token()) { jointEnd(false); renderLogin(''); return; }
    if (!quiet && !ui) jointShow();

    if (!quiet) renderStatus('Loading roster… <span class="crew-hint">(first load reads GX Core, ~10s)</span>');

    /* ONE blocking GX Core lookup at first paint, not two, and it is the one the app cannot start
       without. Store labels used to be awaited here alongside the engine URL; they are cosmetic and
       now come free from GXStores' six-hour cache (see adoptStores). resolveEngine short-circuits on
       a remembered URL, so the common load blocks on nothing at all before asking for the roster. */
    adoptStores();
    if (!Engine) await resolveEngine();

    {
      if (!Engine) {
        jointEnd(false);
        renderStatus('⚠️ The GX Crew engine is not deployed yet. Deploy <code>apps-script/</code> with ' +
          '<code>clasp deploy</code>, then set <code>cfg.crewEngineUrl</code> in GX Core (or fill ' +
          '<code>ENGINE_URL_FALLBACK</code> in crew.js).');
        return;
      }
    }

    try {
      /* The roster reads two Google Sheets through the GXCore library; a cold call measured
         ~12s, well past gx-client's 8s default, so every attempt timed out and the view never
         loaded. The engine caches the join for 10 minutes (2026-09-17, was 2), but the FIRST
         call still has to pay full price — so give it a real budget instead of retrying into
         the same wall. */
      /* Retired rows are asked for ONCE and then kept. The Retired scope needs them and the
         other two do not, but re-reading a ten-second join every time somebody flicks the
         segmented control back and forth is the kind of cost that teaches people not to look. */
      var wantRetired = state.scope === 'retired' || state.fetchedRetired;

      /* PAINT THE LAST VISIT FIRST. Only for the ordinary open — not a refetch after a save (`ui`
         already exists and holds the real rows), and not the retired view, which is never saved.
         Everything below still runs; this only decides what is on screen while it does. */
      if (!ui && !wantRetired) {
        var saved = rosterReadCopy_();
        if (saved) {
          state.rows         = saved.rows;
          state.shirtSizes   = saved.shirt_sizes;
          state.roleTitles   = saved.role_titles;
          state.identity     = saved.identity_source;
          state.retiredTotal = saved.retired_total;
          /* NOT state.canEdit, state.user or state.role. Those are facts about WHO IS ASKING and
             are never saved — a stale copy of them is how a cache makes an admin read-only, or
             worse, shows edit controls to somebody whose access was removed. They stay unset until
             the live response answers, so the screen opens read-only and gains its controls a
             moment later, which is the safe direction to be wrong in. */
          state.savedCopyAt = saved.saved_at;
          render();
        }
      }
      /* `parts=` asks the engine to fold the review queue and the EoM log into THIS response,
         built from the same roster join instead of two more Crew-engine executions queued
         behind it (2026-09-17). Feature-detected below, not version-gated: an engine that
         predates this ignores the unknown param and the two keys are simply absent, so boot
         falls through to the separate background loads it always made. */
      var r = await Engine.jsonp('roster',
        { token: token(), include_retired: wantRetired ? '1' : '', parts: 'review,eom_history' },
        { timeoutMs: 45000, retries: 2 });
      if (!r || !r.ok) {
        // An expired/revoked session should drop to the login form, not a dead-end error.
        if (r && /auth|session|access/i.test(String(r.error || ''))) { jointEnd(false); setSession('', ''); renderLogin(r.error); return; }
        throw new Error((r && r.error) || 'Roster load failed');
      }
      state.rows       = r.rows || [];
      state.canEdit    = !!r.can_edit;
      state.canSeePay  = r.can_see_pay !== false;   // the engine sends it only when it is false
      state.shirtSizes = r.shirt_sizes || [];
      // The role vocabulary is the engine's, not the UI's — so the dropdown can never offer a
      // title the engine would refuse, and adding a fifth role is a one-line server change.
      state.roleTitles = r.role_titles || [];
      state.user       = r.user || '';
      state.role       = r.role || '';
      state.identity   = r.identity_source || null;
      state.retiredTotal = r.retired_total || 0;
      state.fetchedRetired = wantRetired;
      /* The live answer has landed, so nothing on screen is a saved copy any more. */
      state.savedCopyAt = null;
      rosterSaveCopy_(r);

      /* Fold `review` and `eom_history` in when the engine sent them, applying exactly what
         foldRosterParts computed — a pure function so the fold logic is testable without a DOM,
         a network or boot() itself. */
      var fold = foldRosterParts(r);
      if (fold.gotReview) {
        state.review = fold.review; state.reviewCounts = fold.reviewCounts; state.reviewErr = fold.reviewErr;
      }
      if (fold.gotEom) {
        state.eomHistory = fold.eomHistory; state.eomHistoryErr = fold.eomHistoryErr; state.eom = fold.eom;
      }

      /* Rebuild the shell only when there isn't one. A refetch after a merge, a retire or an
         accepted question repaints the slots in place, so the search box keeps its text and its
         cursor and the people list keeps its scroll. */
      if (ui) { paintSubnav(); paintRail(); paintPane(); }
      else render();

      /* Whatever the engine did NOT fold in (an older deployment, or this one part failing to
         parse) falls back to its own background load — both are slow reads against the same
         sheets, so they load behind the roster rather than in front of it, and paint themselves
         in when they arrive. The roster is usable without either. */
      if (!fold.gotReview && state.review === null) loadReview();
      if (!fold.gotEom && state.eom === undefined) loadEom();
      jointEnd(true);
    } catch (e) {
      jointEnd(false);
      renderFailure('⚠️ Could not load the roster: ' + esc((e && e.message) || 'unknown error'));
    }
  }

  /* PURE: given the `roster` response, what to apply to `state` for the `review` and `eom_history`
     parts it may have folded in (2026-09-17). No DOM, no network, no state mutation of its own —
     boot() applies the result. Split out so the fold can be tested directly instead of only
     through a full boot() call, which needs a live engine and a rendered page to reach it.
     Mirrors exactly what loadReview()/loadEom() have always set on a successful or failed load,
     so a client talking to an engine that folds nothing behaves identically to one that does. */
  function foldRosterParts(r) {
    var out = { gotReview: !!(r && r.review), gotEom: !!(r && r.eom_history) };
    if (out.gotReview) {
      out.review = r.review.items || [];
      out.reviewCounts = r.review.counts || {};
      out.reviewErr = r.review.ok === false ? (r.review.error || 'could not load the review queue') : '';
    }
    if (out.gotEom) {
      out.eomHistory = (r.eom_history.ok && r.eom_history.history) ? r.eom_history.history : [];
      out.eomHistoryErr = r.eom_history.ok ? '' : (r.eom_history.error || 'could not load the history');
      // undefined = not loaded yet, null = nobody holds it — same sentinel loadEom() has always set.
      out.eom = r.eom_history.hasOwnProperty('current_holder') ? r.eom_history.current_holder : null;
    }
    return out;
  }

  /* The clock is chrome, not session state -- start it once at boot so it is never showing placeholder
     dashes on the login screen. Store colors load here too, so --store-<id> is painted before any view
     that uses them renders. */
  function startChrome() {
    if (window.GXTopNav) GXTopNav.startClock();
    /* Fire-and-forget: GXStores paints from its own cache immediately and refreshes behind us. When
       the refresh lands we adopt the labels and repaint the parts that show them, so a cold cache
       corrects itself in place instead of leaving store slugs on screen until the next reload. */
    if (window.GXStores) {
      GXStores.load(GXCORE_URL).then(function () {
        adoptStores();
        if (ui) { paintSubnav(); paintRail(); paintPane(); }
      }).catch(function () { /* colors and labels are a nicety */ });
    }
  }

  /* Opened from a staff-portal tile (#gxcode=, already wiped from the address bar by gx-handoff.js):
     trade it once for this person's normal Crew session — stored by setSession, exactly as the sign-in
     form stores it — and reload signed in. Any refusal leaves the sign-in form as it is. */
  if (window.GXHandoff && GXHandoff.code) GXHandoff.run({
    app: 'crew',
    save: function (r) { setSession(r.token, r.displayName || r.user, r.avatarConfig); },
    current: function () { return token() ? (sessionRead_(USER_KEY) || 'signed-in') : null; },
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { startChrome(); boot(); });
  } else { startChrome(); boot(); }
})();
