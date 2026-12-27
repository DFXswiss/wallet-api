#!/bin/bash
# Prepares a fresh VM of the nightly measuring run of agent.dfx.swiss, as root in the root of the checkout.
# .agent/measuring.json names this script and the commands that follow it; the run is defined in ADR-2852 of
# DFXswiss/agent. KIND is `test` (heavy test runs), `time` (response times) or `enter` (writes the results into the
# lists).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl
major=$(sed -n 's/.*"node": ">=\([0-9]*\).*/\1/p' package.json)
curl -fsSL "https://deb.nodesource.com/setup_$major.x" | bash - >/dev/null
apt-get install -y -qq nodejs
# The VM may bring another version in /usr/local/bin, which comes first on PATH.
ln -sf /usr/bin/node /usr/bin/npm /usr/bin/npx /usr/local/bin/
hash -r
node --version | grep "^v$major\."
npm ci --no-audit --no-fund
if [ "$KIND" = enter ]; then
  # The run takes over the lines that change in the CSV files, so each row an entry alone has gets its line first.
  node scripts/heavy-runs/enter.js --new
  node scripts/response-times/update.js --new
  exit 0
fi

if ! command -v docker >/dev/null; then apt-get install -y -qq docker.io docker-compose-v2; fi
if [ "$KIND" = time ]; then
  # The server of ARCHITECTURE_TEST_DATABASE_URL in scripts/measuring-time.js.
  docker run -d --name measuring -e POSTGRES_PASSWORD=wallet -p 127.0.0.1:55432:5432 postgres:16 >/dev/null
  for _ in $(seq 60); do
    if docker exec measuring pg_isready -q -h 127.0.0.1 -U postgres; then exit 0; fi
    sleep 1
  done
  echo 'the database server did not start' >&2
  exit 1
fi
# What the run `waystone acceptance` builds its node with (scripts/heavy-runs/waystone-inputs.sh).
apt-get install -y -qq git build-essential cmake pkgconf python3 libevent-dev libboost-dev libssl-dev
