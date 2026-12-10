#!/bin/bash
# Read, set or check Crew's data-source switch (Script Property SALES_DATA_SOURCE) on the LIVE app.
#   bash scripts/datasource.sh                  # read only: the switch, whether this script holds
#                                               #   GX_DEPLOY_SECRET, and which source answered the
#                                               #   last pay read (store-totals check) and why
#   bash scripts/datasource.sh api              # settled daily sales from gx-api (Cloudflare)
#   bash scripts/datasource.sh sheets           # ROLLBACK: back to GX Core's Sheets cache, no deploy
#   bash scripts/datasource.sh check [from to]  # read-only: ask BOTH sources for one range (default:
#                                               #   the 14 LA days ending yesterday) and compare each
#                                               #   store's net, orders and days. Store totals only.
# Uses the app's ?action=datasource route (apps-script/Code.gs, dataSourceRoute_), deploy-secret
# gated. Same tool as greencross-inventory/scripts/datasource.sh, plus `check`.
# The live /exec address is read from GX Core config, the same way gxengine.sh finds it.
cd "$(dirname "$0")/.." || exit 1
GXCORE="https://script.google.com/macros/s/AKfycbx9mjeCBbDpxNYaqBv2hyZaO1hpbGG6PZM9AebFdwl0UwkdtRCGSWrH-8ohEtdF1K_6/exec"
APP="crew"

case "$1" in
  ""|api|sheets|check) ;;
  *) echo "usage: bash scripts/datasource.sh [api|sheets|check [from to]]"; exit 2 ;;
esac
if [ ! -f .gx_deploy_secret ]; then echo "! no .gx_deploy_secret here"; exit 1; fi
SEC=$(tr -d '\n' < .gx_deploy_secret)

# The /exec second hop intermittently serves an HTML error page: retry until the reply is JSON.
fetch() {
  local out=""
  for _ in 1 2 3 4 5; do
    out=$(curl -sL --http1.1 --max-time 60 "$1")
    if printf '%s' "$out" | python3 -c "import json,sys; json.load(sys.stdin)" 2>/dev/null; then
      printf '%s' "$out"; return 0
    fi
    sleep 2
  done
  echo '{"ok":false,"error":"no JSON reply after 5 tries"}'; return 1
}

EXEC=""
for k in "cfg.${APP}EngineUrl" "cfg.${APP}ExecUrl"; do
  EXEC=$(fetch "$GXCORE?action=config&key=$k" | python3 -c "
import json,sys
try:
    d=json.load(sys.stdin); v=d.get('value') or ''
    print(v if d.get('ok') and str(v).startswith('https://') else '')
except Exception: print('')")
  [ -n "$EXEC" ] && break
done
if [ -z "$EXEC" ]; then echo "! could not find ${APP}'s live address in GX Core config"; exit 1; fi

if [ "$1" = "check" ]; then
  RANGE=""
  if [ -n "$2" ] && [ -n "$3" ]; then RANGE="&from=$2&to=$3"; fi
  fetch "$EXEC?action=datasource&check=yes$RANGE&secret=$SEC" | python3 -c "
import json,sys
d=json.load(sys.stdin)
if not d.get('ok'): print('check failed:', d.get('error')); sys.exit(1)
print('range:', d['from'], '..', d['to'], '  switch:', d['now'], '  has_secret:', d['has_secret'])
if d.get('core_error'): print('GX Core error:', d['core_error'])
if d.get('api_why'): print('gx-api unusable:', d['api_why'])
for sid in sorted(d.get('stores') or {}):
    s=d['stores'][sid]; c=s.get('core') or {}; a=s.get('api') or {}
    print('  %-12s %s  core \$%s / %s orders / %s days   api \$%s / %s orders / %s days' % (
        sid, 'same' if s.get('same') else 'DIFF', c.get('net'), c.get('orders'), c.get('days'),
        a.get('net'), a.get('orders'), a.get('days')))
print('MATCH' if d.get('match') else 'NO MATCH')
sys.exit(0 if d.get('match') else 1)"
  exit $?
fi

if [ -n "$1" ]; then
  echo "set:  $(fetch "$EXEC?action=datasource&set=$1&secret=$SEC")"
fi
echo "now:  $(fetch "$EXEC?action=datasource&secret=$SEC")"
