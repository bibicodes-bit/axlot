#!/usr/bin/env bash
# Deploys Axlot to a Sprites 2 Sprite with flyctl (v0.5.39 or later).
# Usage: FLY_ORG=my-org scripts/sprite.sh <create|deploy|schedule|run-now|status|checkpoint|fork-test|public|limits|verify>
set -euo pipefail
export MSYS_NO_PATHCONV=1   # stops Git Bash on Windows rewriting Sprite paths
: "${FLY_ORG:?Set FLY_ORG to your Fly.io organization slug}"
SPRITE="${SPRITE:-axlot}"
FLY="$(command -v fly || command -v flyctl || true)"; [ -n "$FLY" ] || { echo "flyctl is not installed"; exit 1; }
cd "$(dirname "$0")/.."
APP=/home/sprite/axlot; DATA=/home/sprite/axlot-data   # data sits outside the code, so upgrades never touch it
inside() { "$FLY" sprites exec -o "$FLY_ORG" -s "$SPRITE" -- bash -lc "$1"; }
service() { # name port surface
  "$FLY" sprites services register -o "$FLY_ORG" -s "$SPRITE" "$1" --port "$2" --protocol http --restart always -- \
    bash -lc "cd $APP && AXLOT_DATA_DIR=$DATA AXLOT_PORT=$2 AXLOT_SURFACE=$3 exec node src/server.ts"
}
case "${1:-}" in
  create) "$FLY" sprites create -o "$FLY_ORG" "$SPRITE" --skip-console ;;
  deploy)
    tar -czf axlot.tgz --exclude=node_modules --exclude=data package.json package-lock.json src public
    trap 'rm -f axlot.tgz' EXIT
    "$FLY" sprites file push -o "$FLY_ORG" -s "$SPRITE" ./axlot.tgz /tmp/axlot.tgz
    inside "set -e; node -e 'const [a,b]=process.versions.node.split(\".\").map(Number); if (a<22||(a===22&&b<18)) { console.error(\"Axlot needs Node 22.18 or later, found \"+process.version); process.exit(1) }'
      mkdir -p $DATA $APP.new; tar -xzf /tmp/axlot.tgz -C $APP.new; cd $APP.new; npm ci --omit=dev --no-audit --no-fund
      if [ -f $DATA/live.db ]; then AXLOT_DATA_DIR=$DATA node src/worker.ts backup; fi
      rm -rf $APP.old; if [ -d $APP ]; then mv $APP $APP.old; fi; mv $APP.new $APP
      cd $APP; AXLOT_DATA_DIR=$DATA node src/worker.ts demo-reset"
    service http 8080 public
    service app 3000 private
    # Registering an unchanged service leaves the old process running.
    for n in http app; do "$FLY" sprites services restart -o "$FLY_ORG" -s "$SPRITE" "$n"; done ;;
  schedule)
    "$FLY" sprites automations create -o "$FLY_ORG" "$SPRITE" monitor --cron '*/30 * * * *' --timezone UTC --exec --after sleep_if_woken --timeout 10m -- \
      bash -lc "cd $APP && AXLOT_DATA_DIR=$DATA node src/worker.ts scan --automation >> $DATA/monitor.log 2>&1" ;;
  run-now) "$FLY" sprites automations run -o "$FLY_ORG" "$SPRITE" monitor ;;
  status)
    "$FLY" sprites info -o "$FLY_ORG" "$SPRITE"; "$FLY" sprites automations get -o "$FLY_ORG" "$SPRITE" monitor || true
    "$FLY" sprites connectors list -o "$FLY_ORG" -s "$SPRITE" || true
    inside "tail -n 5 $DATA/monitor.log 2>/dev/null || true; curl -s localhost:3000/healthz" ;;
  checkpoint) "$FLY" sprites checkpoint create -o "$FLY_ORG" -s "$SPRITE" --comment "${2:-known good}" ;;
  fork-test) # fork-test <checkpoint>: try a change on a copy
    "$FLY" sprites fork -o "$FLY_ORG" "$SPRITE" --checkpoint "${2:?Give a checkpoint, such as v1}" --name "$SPRITE-test"
    "$FLY" sprites automations pause -o "$FLY_ORG" "$SPRITE-test" monitor ;;
  limits) # block every site Axlot doesn't need, and cap the monthly cost in USD
    "$FLY" sprites network-policy set -o "$FLY_ORG" -s "$SPRITE" --file scripts/network-policy.json --yes
    "$FLY" sprites spend-limit set -o "$FLY_ORG" "$SPRITE" "${2:-5}" ;;
  public) "$FLY" sprites config update -o "$FLY_ORG" "$SPRITE" --url-auth public; "$FLY" sprites url -o "$FLY_ORG" "$SPRITE" ;;
  verify) # real connector request, then proof of what the network policy blocks
    inside "cd $APP && AXLOT_DATA_DIR=$DATA node src/worker.ts connector-check
      for u in https://api.dexscreener.com/ https://api.exchange.coinbase.com/time https://api.mainnet-beta.solana.com/health https://example.org/; do printf '%s ' \$u; curl -s -o /dev/null -m 10 -w '%{http_code}\n' \$u || echo blocked; done" ;;
  *) sed -n '2,3p' "$0"; exit 2 ;;
esac
