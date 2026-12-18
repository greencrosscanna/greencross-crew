#!/bin/sh
# gxportalitem.sh — put an artifact or a scheduled email on people's staff portal.
#
# WHY THIS EXISTS. The portal (apps.greencrosscanna.com) shows each person two lists: "Scheduled
# emails" they are on and "Shared with you" — the Claude artifacts shared with them. Emails sent
# through GX Core's send_mail route show up on their own. Artifacts never can: claude.ai does not
# say who an artifact is shared with. So the session that publishes one REGISTERS it here, with the
# people it is for (Sky's rule, 2026-12-10 — "The staff portal's lists" in GX Dashboards/CLAUDE.md).
#
# Registering is a claim, not a share. Sky still clicks Share on claude.ai; tell him to.
#
# It only ever touches the portal_items list. It cannot read secrets, deploy, or touch any other tab.
# Synced from gx-theme to every repo; edit it THERE.
#
# USAGE (run from a repo root — it reads .gx_deploy_secret and .gx_app)
#   sh ./gxportalitem.sh artifact "<title>" "<claude.ai link>" "<user_ids>" ["<one-line note>"]
#   sh ./gxportalitem.sh email    "<title>" "<schedule>"       "<user_ids>" ["<subject words>"]
#   sh ./gxportalitem.sh remove   <item_id>
#   sh ./gxportalitem.sh list
#
#   <user_ids>       e.g. "tawny|shawn" (| or comma), or "*" for everyone with the portal.
#                    An unknown or inactive user_id is REFUSED and nothing is written.
#   <schedule>       plain words: "Daily 7 AM", "Mondays".
#   <subject words>  part of the email's subject line, so the portal can show when it last went out.
#
# The same artifact registered twice updates one row (its id comes from the link), so re-running is safe.
#
# EXAMPLE
#   sh ./gxportalitem.sh artifact "GX Ops Board" "https://claude.ai/artifact/THXT7vSXA7gnLd4x7P1oab" "tawny|shawn" "Every project and its next step"

set -e

GX_CORE="https://script.google.com/macros/s/AKfycbx9mjeCBbDpxNYaqBv2hyZaO1hpbGG6PZM9AebFdwl0UwkdtRCGSWrH-8ohEtdF1K_6/exec"
VERB="$1"

test -f .gx_deploy_secret || { echo "gxportalitem: no .gx_deploy_secret here — run from a repo root." >&2; exit 2; }
BY="unknown"
test -f .gx_app && BY=$(cat .gx_app)

case "$VERB" in
  artifact|email)
    test -n "$2" || { echo "gxportalitem: missing <title>." >&2; exit 2; }
    test -n "$4" || { echo "gxportalitem: missing <user_ids>." >&2; exit 2; }
    if [ "$VERB" = "artifact" ]; then
      test -n "$3" || { echo "gxportalitem: missing the claude.ai link." >&2; exit 2; }
      curl -sL --max-time 45 -G "$GX_CORE" \
        --data-urlencode action=portal_item \
        --data-urlencode "secret=$(cat .gx_deploy_secret)" \
        --data-urlencode kind=artifact \
        --data-urlencode "title=$2" \
        --data-urlencode "url=$3" \
        --data-urlencode "users=$4" \
        --data-urlencode "notes=$5" \
        --data-urlencode "by=$BY"
    else
      curl -sL --max-time 45 -G "$GX_CORE" \
        --data-urlencode action=portal_item \
        --data-urlencode "secret=$(cat .gx_deploy_secret)" \
        --data-urlencode kind=email \
        --data-urlencode "title=$2" \
        --data-urlencode "schedule=$3" \
        --data-urlencode "users=$4" \
        --data-urlencode "match=$5" \
        --data-urlencode "by=$BY"
    fi
    ;;
  remove)
    test -n "$2" || { echo "gxportalitem: missing <item_id> (see: sh ./gxportalitem.sh list)." >&2; exit 2; }
    curl -sL --max-time 45 -G "$GX_CORE" \
      --data-urlencode action=portal_item \
      --data-urlencode "secret=$(cat .gx_deploy_secret)" \
      --data-urlencode "item_id=$2" \
      --data-urlencode status=removed
    ;;
  list)
    curl -sL --max-time 45 -G "$GX_CORE" \
      --data-urlencode action=portal_items \
      --data-urlencode "secret=$(cat .gx_deploy_secret)"
    ;;
  *)
    echo "gxportalitem: first word must be artifact, email, remove or list. See the header of this file." >&2
    exit 2
    ;;
esac
echo
