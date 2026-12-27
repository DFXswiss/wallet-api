#!/bin/bash
# Measures one endpoint for the nightly measuring run (.agent/measuring.json) and prints the record its row was renewed
# from. measure.js prints the records of refused requests as well, which are no value of the endpoint, so only the
# record with the time of the renewed row counts. An endpoint that was not measured prints nothing here.
set -euo pipefail
export ENVIRONMENT=loc WALLET_SESSION_SECRET=measuring-run-test-secret-of-32-characters
export ARCHITECTURE_TEST_DATABASE_URL=postgres://postgres:wallet@127.0.0.1:55432/postgres

output=$(mktemp)
trap 'rm -f "$output"' EXIT
node scripts/response-times/measure.js "$1" | tee "$output" >&2
measured_at=$(awk -F, -v endpoint="$1" '$1 == endpoint { print $3 }' docs/response-times.csv)
grep "^response-time $measured_at " "$output" | sort -t ' ' -k 3 -g | tail -1
