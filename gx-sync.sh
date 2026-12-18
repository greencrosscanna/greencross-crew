#!/bin/sh
# ─── gx-sync — pull shared GX spoke files from the gx-theme source of truth ───────────────────────
# Source of truth:  https://github.com/greencrosscanna/greencross-gx-theme  (served via Pages)
# One-time setup per repo:
#     echo <gxkey> > .gx_app      # this app's GX Core key, e.g.  pricecards
#     curl -fsSL https://greencrosscanna.github.io/greencross-gx-theme/gx-sync.sh > gx-sync.sh
#     chmod +x gx-sync.sh
# Then, any time the shared files change upstream:   ./gx-sync.sh
# It updates ITSELF first, so a stale copy can no longer silently skip newly-added shared files.
# It fetches each canonical file and fills __APP__ from .gx_app, so the shared files stay identical
# across every spoke and the app key lives in exactly one place per repo.
set -eu

BASE="https://greencrosscanna.github.io/greencross-gx-theme"
[ -f .gx_app ] || { echo "✗ create .gx_app first (one line = this app's GX key, e.g. pricecards)"; exit 1; }
APP="$(tr -d ' \t\r\n' < .gx_app)"
[ -n "$APP" ] || { echo "✗ .gx_app is empty"; exit 1; }

# fetch <path-under-gx-theme> <local-dest> — copy + substitute __APP__, only on a good fetch
# A spoke may legitimately need its own version of a shared file. Leaderboard's deploy.sh is a full
# pipeline -- clasp push, its own DEPLOY_ID, watch_deploy.sh -- while the shared deploy.sh is only a
# version RECORDER. Syncing it there does not update that app, it removes its ability to deploy at all,
# and it did exactly that twice on 2026-08-22 before anyone noticed.
#
# Opt out by putting this marker anywhere in the local file:
#     # gx-sync:keep-local  <why>
# The marker lives IN the file rather than in a side list, so it travels with it, is visible to whoever
# opens it, and cannot drift out of step with the thing it protects.
# fetch <path-under-gx-theme> <local-dest> [mode]
#
# THE MODE IS SET HERE, AT WRITE TIME, NOT IN A SWEEP AT THE END. mktemp lands 0600, so between the
# mv and a later chmod every file this script has written is non-executable. That window used to be
# the WHOLE REST OF THE SYNC, and anything that ended the script inside it -- a Ctrl-C, a closed
# terminal, a killed curl, or piping the output to `head` (SIGPIPE) -- left every file already
# fetched at 0600 with no error and a plausible-looking transcript.
#
# THAT IS ONE CAUSE, CONFIRMED. Reproduced 2026-09-09 by interrupting a sync: gx-preflight.sh,
# deploy.sh and serve.py come out 0600 together. It is very likely what happened on 2026-08-22, which
# this file records four comments down as "cause unconfirmed".
#
# IT IS NOT THE ONLY CAUSE, AND THE SECOND ONE IS STILL OPEN. An earlier draft of this comment said
# "it is neither -- Dropbox was blamed for a deferred chmod", and that went too far. spiff pushed back
# the same day with evidence that its own 0600 run was NOT interrupted, and the old script's own
# output proves it: the "! executable on disk but recorded 100644 in git" block prints BEFORE the
# "✗ NOT EXECUTABLE after chmod" block, and spiff saw the first and not the second. So every file
# passed [ -x ] after the sweep. Executable when the script checked; 0600 minutes later; nothing run
# in between. That is a mode reverting after a COMPLETED chmod, which the deferred-chmod story cannot
# explain. (It also did not pipe to `head` -- it used `tail`, which consumes all input and raises no
# SIGPIPE.)
#
# The candidate is what the original note guessed: this tree is Dropbox-synced, these files carry
# com.dropbox.attrs and com.dropbox.internal, and a client reconciling its own recorded permissions
# over a local chmod fits every observation -- including why it looks unreproducible on a quiet tree
# and why it hits several repos at once. UNCONFIRMED. Do not write it up as settled in either
# direction; that is the mistake this comment has now made once in each.
#
# WHY THE OVERREACH IS WORTH RECORDING. A note saying "Dropbox was innocent" hands the next reader a
# ruled-out explanation for the thing actually in front of them, which is the same failure the
# original unconfirmed note committed, in reverse. Finding A cause is not finding THE cause, and a
# reproduction that matches the symptom is not proof it matches the incident.
#
# Setting the mode as part of writing the file makes the window zero: a file this script has
# finished writing is correct, and one it never got to does not exist. The verification loop below
# stays, because it is a CHECK -- it must not go back to being the mechanism.
fetch() {
  if [ -f "$2" ] && grep -q 'gx-sync:keep-local' "$2" 2>/dev/null; then
    echo "  • $2 (kept local — marked gx-sync:keep-local)"; return 0
  fi
  tmp="$(mktemp)"
  if curl -fsSL "$BASE/$1" | sed "s/__APP__/$APP/g" > "$tmp" && [ -s "$tmp" ]; then
    mkdir -p "$(dirname "$2")"
    chmod "${3:-644}" "$tmp" 2>/dev/null || true   # BEFORE the mv, so the file is never briefly wrong
    mv "$tmp" "$2"; echo "  ✓ $2"
  else
    rm -f "$tmp"; echo "  ✗ $1 (skipped — fetch failed, left existing file untouched)"; return 1
  fi
}

# ─── Self-update ────────────────────────────────────────────────────────────────────────────────
# This script used to be the one file that did NOT update itself, so a spoke would happily sync using
# a stale copy and silently skip newly-added shared files. It now fetches itself first.
# The new copy is RUN FROM A TEMP PATH and only then written over this file -- overwriting a shell
# script while sh is still reading it makes the shell execute whatever bytes now sit at its current
# offset, which is a genuinely nasty way to fail.
if [ "${GX_SYNC_SELFUPDATED:-}" != "1" ]; then
  _new="$(mktemp)"
  if curl -fsSL "$BASE/gx-sync.sh" > "$_new" 2>/dev/null && [ -s "$_new" ] && ! cmp -s "$_new" "$0"; then
    echo "  gx-sync.sh is out of date — updating itself and re-running"
    GX_SYNC_SELFUPDATED=1 sh "$_new" "$@"; _status=$?
    cat "$_new" > "$0" && chmod 755 "$0"
    rm -f "$_new"
    exit $_status
  fi
  rm -f "$_new"
fi

# gx-dev.js is deliberately NOT synced any more: apps load it at runtime from Pages, on localhost
# only (see gx-dev-boot.html). Nothing to commit per repo, so production never requests it and the
# 'referenced a file I never tracked' failure cannot recur.
echo "Syncing shared GX spoke files for app=$APP …"
fetch gx-brain-notes.sh    .claude/gx-brain-notes.sh 755 || true
fetch gx-posttool-tests.sh .claude/gx-posttool-tests.sh 755 || true
fetch gx-usenglish.sh    gx-usenglish.sh 755 || true
# gxclaim.sh is the one-session-per-checkout gate. It has to reach EVERY repo, not just the hub:
# the shared-tree collision happened three times in spiff on 2026-09-08/09, and the pre-existing
# mitigation ("do not edit the hub from a spoke chat") says nothing about two sessions in one spoke.
# The SessionStart hook re-installs its git hooks each session, so syncing the script is enough.
fetch gxclaim.sh         gxclaim.sh 755 || true
# ...and the SessionEnd hook that releases it when a chat ends (merged into settings.json below).
fetch gx-session-end.sh  .claude/gx-session-end.sh 755 || true
# gxdevlogin.sh mints the READ-ONLY dev session that gets past an app's sign-in screen without a
# password being typed. It carries the per-app storage key map, which is suite knowledge rather than
# app knowledge — each app keeps its session under its own key, in its own storage.
fetch gxdevlogin.sh      gxdevlogin.sh 755 || true
# gxnote.sh files a brain note from a spoke to another app. It is here because a spoke that CANNOT
# file a note is a spoke that edits the hub instead — which is the failure the note mechanism exists
# to prevent, and which cost an unreviewed GX Core library cut on 2026-09-02. Until 2026-10-03 the
# script existed in greencross-sales alone, so five spokes had no reviewed way to do the one thing
# their own CLAUDE.md tells them to do.
#
# THE SPOKE COPY IS THE WRITE-ONLY ONE, AND THAT IS THE WHOLE POINT. greencross-command-center has a
# 327-line tool under the SAME NAME that lists, shows, resolves, blocks and unblocks notes across all
# seven apps. Do not sync that one. This is 68 lines and can only file a note: the secret guard
# trusts committed repo scripts to read .gx_deploy_secret, and what makes that trust cheap here is
# that the script has exactly one verb. Giving every spoke the power to close other apps' notes is a
# different decision, and nobody has made it.
#
# Two different scripts with one name is already a documented trap in this suite (gx-sync.sh itself,
# hub automation vs per-repo pull). Check which one you are reading.
fetch gxnote.sh          gxnote.sh 755 || true
# gxportalitem.sh puts an artifact (or an email sent some other way than send_mail) on the people's
# staff portal. Every repo, because any session can publish an artifact, and the rule in
# GX Dashboards/CLAUDE.md says the session that publishes one registers it. Touches portal_items only.
fetch gxportalitem.sh    gxportalitem.sh 755 || true
fetch deploy.sh          deploy.sh 755 || true
fetch serve.py           serve.py 755 || true
# serve.js is a SECOND DOOR, not a replacement — serve.py stays and still works from a terminal, from
# CI, from anywhere started by a shell. The managed dev-server launcher is the case it does not cover:
# it spawns as a child of Claude's disclaimer helper, and in that context every APPLE-SIGNED binary is
# denied the whole TCC-protected tree. Measured 2026-09-02 at the same instant on the same launcher:
# /bin/ls BLOCKED, /bin/cat BLOCKED, /usr/bin/python3 BLOCKED, /opt/homebrew/bin/node OK. Not a Dropbox
# problem (Documents and Desktop fail identically) and NOT fixable with Full Disk Access — Sky granted
# it at three levels and restarted, with no change. Do not send anyone round that loop again.
fetch serve.js           serve.js 755 || true
fetch gx-preflight.sh    gx-preflight.sh 755 || true
fetch gxengine.sh        gxengine.sh 755 || true
fetch gx-deadcode.sh     gx-deadcode.sh 755 || true
# The exit-scrub test. SYNCED RATHER THAN HAND-COPIED, because hand-copying is what went wrong: six
# sessions each adopted it by copying, over an evening in which it was corrected three times, so two
# repos ended up running a version whose matcher missed the commonest way Apps Script wraps a reply —
# passing vacuously on files that had a real unscrubbed exit. That is the failure mode the test exists
# to end, reproduced by its own distribution. It is safe to sync now because every app has adopted it
# and cleared its exits; had it been added an evening earlier it would have turned five push gates red
# at once for work nobody had scheduled.
# 755, not 644: it carries a `#!/usr/bin/env node` shebang, and the mode gate here refuses to fetch
# an executable without one — the same rule that caught deploy.sh and serve.py landing 0600 in four
# repos after a sync, which left every push failing with Permission denied.
fetch gx-exit-scrub-test.js tests/exit_scrub_test.js 755 || true
# chmod each file individually with an explicit mode. "chmod +x a b c" is subject to umask and skips
# the whole list if it errors early, and mktemp+mv lands these at 0600 -- which silently left deploy.sh
# non-executable in some repos after a sync.
# VERIFY, do not assume. On 2026-08-22 gx-preflight.sh, deploy.sh and serve.py came out of a sync at
# 0600 across four repos. ONE cause is now known and fixed in fetch() above -- the chmod used to run in
# a sweep here at the END, so mktemp's 0600 stood for the whole rest of the sync and any interruption
# froze it there. A SECOND remains open: spiff reported 0600 on 2026-09-09 after a run that completed
# and whose own [ -x ] check passed, which no amount of write-time chmod can prevent. See fetch().
#
# THIS LOOP IS LOAD-BEARING EITHER WAY, and more so if the second cause is real -- it is the only
# thing that would notice. It stays a CHECK rather than the mechanism: a file whose mode is set at
# write time should never reach here wrong, so if one does, something new is true.
#
# WHAT IT CANNOT DO is catch a revert that happens AFTER the script exits, which is precisely what
# spiff observed. If that is confirmed, the answer is not a bigger chmod here -- it is that these
# files should not depend on a mode bit at all. Every guard already runs through `sh`; ./deploy.sh by
# hand is the one path that does not, and that is the exposure.
#
# WHAT IT ACTUALLY COSTS, corrected 2026-08-22. The hook is `exec sh ./gx-preflight.sh` -- `sh` READS
# the script, so a 0600 preflight still runs and the guard is never weakened. The earlier claim here
# ("every push fails with Permission denied") described the older `exec ./gx-preflight.sh` form and was
# left behind when that changed; it overstated the danger, which is its own hazard -- it invites you to
# believe a failing push would announce the problem. Nothing announces it.
#
# So the real cost is quiet: `./deploy.sh` refuses by hand, and whoever hits it works around it with
# `bash deploy.sh` and moves on (sales did, 2026-08-22). Every guard that matters is invoked through
# `sh` for exactly this reason -- gx-preflight, theme-preflight and run-tests alike. Keep it that way:
# a hook that depends on a mode bit is a hook this filesystem can switch off without telling you.
_notexec=""
for f in .claude/gx-brain-notes.sh .claude/gx-posttool-tests.sh .claude/gx-session-end.sh deploy.sh serve.py serve.js gx-preflight.sh gxengine.sh gx-deadcode.sh gx-usenglish.sh gxclaim.sh gxdevlogin.sh gxnote.sh gxportalitem.sh; do
  [ -f "$f" ] || continue
  chmod 755 "$f" 2>/dev/null || true
  [ -x "$f" ] || _notexec="$_notexec $f"
done
# A file can be 755 on disk and still recorded 100644 in git — the tree then reports it MODIFIED
# forever, with a zero-line diff no edit can resolve, because the wrong bit is in the INDEX.
#
# THE CAUSE IS `git add -A`, NOT A ONE-OFF BAD COMMIT. gx-sync writes these files through mktemp+mv,
# which lands them 0644, then chmods to 755. Commit with `git add -A` or `commit -a` in the window
# before the chmod and a zero-line mode change rides along inside an unrelated commit. Nobody sees it:
# it adds no lines to the diff and the commit is about something else entirely.
#
# Traced through inventory's serve.py, which was created 100755 and broken TWICE by ride-alongs:
#     47a8b12  created                                    -> 100755
#     3de02f8  "Adopt gxengine.sh ..."           100755    -> 100644   (ride-along)
#     4f01457  "Restore the executable bit ..."  100644    -> 100755   (deliberate fix)
#     6d0e56d  "gx-preflight now runs tests ..." 100755    -> 100644   (ride-along, one commit later)
# So `update-index` alone does NOT make it stick — 4f01457 proves that; the very next commit undid it.
# The habit is the fix, which is why the message below leads with the habit.
_badmode=""
for f in .claude/gx-brain-notes.sh .claude/gx-posttool-tests.sh .claude/gx-session-end.sh deploy.sh serve.py serve.js gx-preflight.sh gxengine.sh gx-deadcode.sh gx-usenglish.sh gxclaim.sh gxdevlogin.sh gxnote.sh gxportalitem.sh; do
  [ -f "$f" ] || continue
  case "$(git ls-files -s "$f" 2>/dev/null | awk '{print $1}')" in
    100644) [ -x "$f" ] && _badmode="$_badmode $f" ;;
  esac
done
if [ -n "$_badmode" ]; then
  echo "  ! executable on disk but recorded 100644 in git:$_badmode"
  echo "    Your tree shows these modified forever with an empty diff. Fix the index:"
  echo "      git update-index --chmod=+x$_badmode && git commit -m 'track the executable bit'"
  echo "    Then keep it fixed: DO NOT 'git add -A' or 'commit -a' in a repo gx-sync touches."
  echo "    That is what broke it — a zero-line mode change riding along in an unrelated commit."
  echo "    Name your files explicitly and it cannot happen."
fi

if [ -n "$_notexec" ]; then
  echo "  ✗ NOT EXECUTABLE after chmod:$_notexec"
  echo "    The pre-push hook execs gx-preflight.sh, so this breaks every push until fixed:"
  echo "      chmod 755$_notexec && git update-index --chmod=+x$_notexec"
fi

# ── WILL clasp PUSH serve.js INTO THE APPS SCRIPT PROJECT? ─────────────────────────────────
# serve.js is the FIRST ROOT-LEVEL .js FILE THIS SCRIPT HAS EVER PLACED, and that single fact is the
# whole story. clasp pushes .js/.gs/.ts/.html/.json and ignores every other extension, so deploy.sh,
# gx-preflight.sh, gxengine.sh (.sh) and serve.py (.py) were never candidates no matter what a repo's
# .claspignore said. Eight months of syncing proved nothing about this case; it just never arose.
#
# When it does arise the failure is maximally confusing: clasp ships serve.js as serve.gs, where
# `#!/usr/bin/env node` on line 1 is a parse error that fails the ENTIRE push — backend fix and all —
# pointing at a file the deployer never touched and did not know existed. Sales hit exactly that on
# 2026-09-03 on an unrelated fix. It is armed by the file LANDING, not by the change being deployed.
#
# .claspignore is deliberately NOT a synced file (it is per-project truth: rootDir, which .gs files
# are real, which are separate bound projects). So this script CANNOT fix it for a spoke. What it can
# do is speak at the only moment anyone is looking — when the file lands — rather than leaving it to
# be discovered one broken deploy at a time. This is the fourth instance of the identical mechanism:
# tests/ (2026-08-22), design_handoff_*/ (2026-08-25), then sales and inventory today.
#
# RESOLVE rootDir, DO NOT STRING-COMPARE IT. "." and "./" and an absolute path all mean the repo root;
# "apps-script" means serve.js is outside the push scope entirely and there is nothing to warn about.
# Comparing literally against "." reports apps-script repos as armed, which is a false alarm in a
# warning nobody can act on — and a false alarm here teaches people to ignore the true one.
# CHECK EVERY ROOT-LEVEL .js THIS SCRIPT PLACES, not one remembered filename. This guard used to
# test literally for "serve.js". That is the same mistake the hazard itself is made of — matching a
# spelling instead of the mechanism — and it would have stayed silent for the next such file. It
# nearly did: gx-deadcode was first written as a root-level .js in 2026-09-13 and this guard had
# nothing to say about it. (It ships as .sh now, which is why the list below is short again.)
_SYNCED_ROOT_JS="serve.js"

if [ -f .clasp.json ]; then
  _rootdir=$(sed -n 's/.*"rootDir"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' .clasp.json | head -1)
  [ -n "$_rootdir" ] || _rootdir="."
  _rootabs=$(cd "$_rootdir" 2>/dev/null && pwd -P) || _rootabs=""
  if [ -n "$_rootabs" ] && [ "$_rootabs" = "$(pwd -P)" ]; then
    _ci=""
    [ -f .claspignore ] && _ci=$(sed 's/#.*//' .claspignore | sed 's/^[[:space:]]*//;s/[[:space:]]*$//' | grep -v '^$')
    # An allowlist (`**` then !include) excludes every un-named file at once, so one test covers all.
    _allowlist=""
    printf '%s\n' "$_ci" | grep -qx '\*\*' && _allowlist=1

    for _js in $_SYNCED_ROOT_JS; do
      [ -f "$_js" ] || continue
      _safe=""
      _esc=$(printf '%s' "$_js" | sed 's/\./\\./g')
      printf '%s\n' "$_ci" | grep -qx "$_esc" && _safe="named"
      if [ -z "$_safe" ] && [ -n "$_allowlist" ] \
         && ! printf '%s\n' "$_ci" | grep -qx "!$_esc"; then _safe="allowlist"; fi
      [ -n "$_safe" ] && continue
      echo "  ! $_js is inside clasp's push scope here and .claspignore does not exclude it."
      echo "    Your NEXT backend deploy will fail with a parse error naming ${_js%.js}.gs —"
      echo "    whatever that deploy is carrying. One line fixes it, before you forget this warning:"
      echo "      printf '\n# Node-side dev file synced from gx-theme. rootDir is the repo root and\n# nothing here excludes JS by extension, so clasp would push this as ${_js%.js}.gs,\n# where the node shebang is a parse error that fails the WHOLE push.\n$_js\n' >> .claspignore"
    done
  fi
fi

# Install preflight as a pre-push hook so dev leftovers (fixtures on, writes armed, @devonly blocks,
# localhost URLs) can't reach Pages. Never clobber a hook that already does something else.
if [ -d .git ]; then
  if [ ! -f .git/hooks/pre-push ] || grep -q gx-preflight .git/hooks/pre-push 2>/dev/null; then
    # `exec sh ./gx-preflight.sh`, NOT `exec ./gx-preflight.sh`. Invoking it directly requires the
    # executable bit, and that bit does not survive reliably here: these repos live in Dropbox
    # CloudStorage, which reverts modes asynchronously AFTER a sync finishes — so chmod appears to
    # work, an immediate -x check passes, and the file is 0600 again a moment later. On 2026-08-22
    # that took the bit off gx-preflight.sh in four repos and every push died with
    # "Permission denied": the guard did not weaken, it stopped running.
    # Running it through sh makes the guard independent of a mode we cannot keep.
    # gxclaim FIRST, and this line was missing until 2026-09-14. The suite CLAUDE.md says gxclaim
    # "refuses the second at commit, at push, and at branch change" — and at PUSH that was false in
    # all six spokes, because this hook was a bare exec of the preflight. gxclaim was armed at
    # pre-commit and reference-transaction only, so a second session that committed with
    # --no-verify, or that simply pushed commits already sitting in the shared tree, walked through.
    # Found by gxwatchdogs.sh on its first run, which is the argument for having written it: nothing
    # in the suite could previously answer "is the gate people believe in the gate that is installed".
    #
    # Guarded on the file EXISTING so a repo without gxclaim.sh (or a CI checkout, where there is no
    # claim to hold and never a second session) pushes exactly as before. A gate that fails because
    # someone cloned one repo alone is a gate people learn to bypass — the same rule the cross-app
    # suites follow when a sibling is absent.
    printf '#!/bin/sh\n[ -f ./gxclaim.sh ] && { sh ./gxclaim.sh check "this push" || exit 1; }\nexec sh ./gx-preflight.sh\n' > .git/hooks/pre-push
    chmod +x .git/hooks/pre-push
    echo "  + .git/hooks/pre-push -> gxclaim check, then gx-preflight.sh"
  else
    echo "  . .git/hooks/pre-push is custom - add './gx-preflight.sh' to it yourself"
  fi
fi

# Ensure the shared hooks are wired: SessionStart (brain notes + claim), PostToolUse (tests) and
# SessionEnd (release the claim). settings.json is PER REPO and is never replaced — gx-settings-hooks.js
# ADDS whichever shared hooks are missing and leaves every other hook, matcher and key as it was.
# Until 2026-11-24 this block only created a missing file and otherwise printed advice, so a new shared
# hook (SessionEnd) could not reach a single existing repo. Fetched to a temp path, run, deleted.
_merge="$(mktemp)"
if curl -fsSL "$BASE/gx-settings-hooks.js" > "$_merge" 2>/dev/null && [ -s "$_merge" ] && command -v node >/dev/null 2>&1; then
  mkdir -p .claude
  [ -f .claude/settings.json ] || _created=1
  if _added="$(node "$_merge" .claude/settings.json)"; then
    if [ -n "${_created:-}" ]; then echo "  ✓ .claude/settings.json (created)"
    elif [ -n "$_added" ]; then echo "  ✓ .claude/settings.json — $(printf '%s' "$_added" | tr '\n' ',' | sed 's/,$//; s/,/, /g') (commit it)"
    else echo "  ✓ .claude/settings.json (shared hooks already wired)"; fi
  else
    echo "  ✗ .claude/settings.json could not be merged — left untouched (see the message above)"
  fi
else
  echo "  ✗ .claude/settings.json not checked (could not fetch gx-settings-hooks.js, or no node). Make sure"
  echo "    SessionStart runs 'sh .claude/gx-brain-notes.sh', PostToolUse (Edit|Write) runs"
  echo "    'sh .claude/gx-posttool-tests.sh', and SessionEnd runs 'sh .claude/gx-session-end.sh'."
fi
rm -f "$_merge"
echo "Done. (gx-sync.sh keeps itself up to date from here on.)"
