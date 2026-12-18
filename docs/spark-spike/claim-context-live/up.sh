#!/bin/bash
# agent-resources: cpus=8 memory=16GiB disk=100GiB
# Brings up the local Spark network of the app harness alone (three operators, the SSP, two Lightning nodes, one
# regtest chain) and the Postgres of the SDK's storage; the steps of e2e-stack/scripts/spark.sh. Logs to stdout.
set -euo pipefail
STACK=/root/live/e2e-stack
ENVF=/root/live/.env
COMPOSE=/root/live/compose.live.yml
python3 -c 'import yaml' 2>/dev/null || apt-get install -y -qq python3-yaml >/dev/null
python3 /workspace/live/gen-compose.py "$STACK" "$COMPOSE"
dc() { docker compose --env-file "$ENVF" -f "$COMPOSE" "$@"; }
healthy() { # service timeout
  local t=0
  until [ "$(docker inspect --format '{{.State.Health.Status}}' "$(dc ps -aq "$1")" 2>/dev/null)" = healthy ]; do
    sleep 5; t=$((t + 5)); [ $t -ge "$2" ] && { echo "$1 not healthy after $2 s"; dc logs --tail=40 "$1"; exit 1; }
  done
  echo "$1 healthy after ${t}s"
}
completed() { # service
  local t=0 cid
  cid="$(dc ps -aq "$1")"
  until [ "$(docker inspect --format '{{.State.Status}}' "$cid")" = exited ]; do sleep 2; t=$((t + 2)); [ $t -ge 300 ] && exit 1; done
  [ "$(docker inspect --format '{{.State.ExitCode}}' "$cid")" = 0 ] || { dc logs --tail=40 "$1"; exit 1; }
}
if [ ! -f "$ENVF" ]; then
  keys="$(docker run --rm --entrypoint cat dfx-e2e-spark-tools:e2e /spark.env)"
  printf '%s\n' "$keys" | grep -E '^[A-Z_]+=' | grep -v '^DATA_SYNC_VERSION=' | sed 's/^/E2E_SPARK_/' > "$ENVF"
  user="$(printf '%s\n' "$keys" | sed -n 's/^BITCOIND_RPC_USER=//p')"
  password="$(printf '%s\n' "$keys" | sed -n 's/^BITCOIND_RPC_PASSWORD=//p')"
  salt="$(openssl rand -hex 16)"
  hash="$(printf '%s' "$password" | openssl dgst -sha256 -hmac "$salt" -hex | sed 's/^.*= *//')"
  printf "E2E_SPARK_BITCOIND_RPCAUTH='%s:%s\$%s'\n" "$user" "$salt" "$hash" >> "$ENVF"
fi
dc build -q spark-postgres spark-proxy spark-alice spark-ldk-ssp spark-sspd
dc up -d bitcoind
healthy bitcoind 120
cli() { dc exec -T bitcoind bitcoin-cli -regtest -rpcuser=e2e -rpcpassword=e2e-regtest "$@"; }
cli listwallets | grep -q '"default"' || cli -named createwallet wallet_name=default load_on_startup=true >/dev/null
[ "$(cli getblockcount)" -gt 0 ] || cli generatetoaddress 101 "$(cli -rpcwallet=default getnewaddress mining bech32)" >/dev/null
dc up -d --no-deps spark-postgres wallet-spark-db
healthy spark-postgres 240
healthy wallet-spark-db 240
dc up -d --no-deps spark-init spark-migrations-0 spark-migrations-1 spark-migrations-2
for s in spark-init spark-migrations-0 spark-migrations-1 spark-migrations-2; do completed "$s"; done
dc up -d --no-deps spark-miner spark-so-0 spark-so-1 spark-so-2 spark-proxy spark-ldk-ssp spark-ldk-alice
for s in spark-so-0 spark-so-1 spark-so-2; do healthy "$s" 2460; done
dc up -d --no-deps spark-sspd spark-lightning spark-funder spark-alice
healthy spark-funder 1860
healthy spark-alice 1860
grep -q spark-proxy /etc/hosts || echo "127.0.0.1 spark-proxy" >> /etc/hosts
docker run --rm -v spark-live_e2e-spark-out:/out --entrypoint cat dfx-e2e-spark-tools:e2e /out/spark-config.json > /root/live/spark-config.json
echo READY
