#!/usr/bin/env bash
# Entirely local. No Cloudflare account, real email/provider keys, or existing databases.
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
mkdir -p data
dir=$(mktemp -d "$PWD/data/cf-smoke.XXXXXX")
export WRANGLER_SEND_METRICS=false IVAN_CF_LOCAL_STATE="$dir/state"
unset IVAN_CF_CONFIG
IVAN_TEST_PASSWORD=$(openssl rand -hex 24)
IVAN_TEST_PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
export IVAN_TEST_PASSWORD IVAN_TEST_PORT
printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -hex 32)" > "$dir/local.env"
wrangler=node_modules/.bin/wrangler
pid=
stop_dev() {
  if [[ -n "$pid" ]]; then
    kill -INT "$pid" 2>/dev/null || true
    wait "$pid" || true
    pid=
  fi
}
trap stop_dev EXIT
echo "Local log directory $dir"
pnpm --filter @ivan/web build >"$dir/web.log"
node --import tsx apps/worker/src/testing/cloud-seed.ts "$dir/source" >"$dir/fixtures"
transfer() { node --import tsx apps/worker/src/cloud/transfer.ts "$@"; }
transfer pack "$dir/source" "$dir/archive"
transfer restore "$dir/archive" "$dir/restored"
cmp "$dir/source/app.sqlite" "$dir/restored/app.sqlite"
cmp "$dir/source/market.duckdb" "$dir/restored/market.duckdb"
"$wrangler" d1 execute ivan --local --file cloudflare/schema.sql --persist-to "$IVAN_CF_LOCAL_STATE" >"$dir/d1.log"
if transfer publish "$dir/archive" wrong-binding >"$dir/mismatch.log" 2>&1; then exit 1; fi
grep -q "Check DB/STORE bindings" "$dir/mismatch.log"
transfer publish "$dir/archive" ivan
transfer publish "$dir/archive" ivan
for stage in fresh restart; do
  "$wrangler" dev --local --test-scheduled --ip 127.0.0.1 --port "$IVAN_TEST_PORT" \
    --env-file "$dir/local.env" --var "PUBLIC_URL:http://localhost:$IVAN_TEST_PORT" \
    --persist-to "$IVAN_CF_LOCAL_STATE" >"$dir/$stage.log" 2>&1 &
  pid=$!
  for ((i=0;i<300;i++)); do
    if grep -q 'Ready on' "$dir/$stage.log"; then break; fi
    if ! kill -0 "$pid" 2>/dev/null; then tail -25 "$dir/$stage.log"; exit 1; fi
    sleep 1
  done
  grep -q "Ready on http://127.0.0.1:$IVAN_TEST_PORT" "$dir/$stage.log"
  node --import tsx apps/worker/src/testing/cloud-smoke.ts "$dir/fixtures" "$stage"
  stop_dev
done
transfer pull ivan "$dir/rollback"
transfer gc-plan "$dir/rollback" "$dir/offline.sql"
"$wrangler" d1 execute ivan --local --file "$dir/offline.sql" --persist-to "$IVAN_CF_LOCAL_STATE" >"$dir/gc.log"
transfer pull ivan "$dir/after-gc"
cmp "$dir/rollback/app.sqlite" "$dir/after-gc/app.sqlite"
cmp "$dir/rollback/market.duckdb" "$dir/after-gc/market.duckdb"
