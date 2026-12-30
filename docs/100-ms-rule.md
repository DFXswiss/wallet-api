# Every API call of app.dfx.swiss within 100 ms

This is the decision record of this repository for the rule that the A38 method defines (section 1). The section "Every
API call within 100 ms" of [CONTRIBUTING.md](../CONTRIBUTING.md) names its facts here, and every review checks it.

## Scope

The 100 ms rule applies to app.dfx.swiss in full, and so to every call of this service that app.dfx.swiss sends. The
API is built to be fast: the noise of CI runners never excuses a call over the bound.

The history of the rule is rule E-87 and ADR-1191 of DFXswiss/agent. DFXswiss/app holds the same rule for its pages
(`docs/100-ms-rule.md` there), and front-api holds it for the routes it answers itself (its README).

## Decision

### 1. The rule

The rule is defined in the A38 method, chapter
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). In this repository it holds
for every call of this service that app.dfx.swiss sends (`/v1/wallet/*` through front-api). A database statement behind
such a call that alone takes longer than 100 ms breaks the rule, also when the call answers in time by chance. The sync
service and the other jobs are no calls, but they must not hold a connection, a lock or another resource a call needs so
long that the call waits beyond the bound.

### 2. What is measured

The measure starts when the service has received the request line and the headers and ends when it has handed the last
byte of the answer to the transport. Everything in between counts: waiting for the event loop or a database
connection, receiving the body, the session check, every statement, every call to another system (a chain backend, a
price source, Spark) and sending the answer.

The service logs this measure per request, when its response closes (`src/common/request-time.ts`):

```text
response-time 2026-01-31T08:58:08.537Z 3.377ms 200 GET /v1/wallet/history/{id}/receipt
```

The line holds the time of day the response closed, the duration, the status, the method and the route by its pattern,
and nothing else the client sent; `unmatched` is a request no route took, also one answered before a route could take it
(a body the JSON parser refuses, a CORS preflight). A connection that closed before the last byte ends the line with
`aborted`; when no answer had begun, its status is only the one set so far (200, or that of the route), not one the
client got. An event stream ends it with `stream`, whoever closed it: the time it stayed open is no answer time. When
the live account events hand their first event to the transport, they log a line that ends with `opened`; its time is the
value of their row in the list of `docs/response-times.csv` and its [entries](response-times/README.md), and it grants no exemption (section 3). The long poll of
`GET /v1/wallet/spark/send/:id` leaves the time it waited for a change, the wait the owner exempted (section 3), out of
its duration and names it at the end of the line (`waited 1000.000ms`): the time from handing its wait to the one watch
of all waits of the process (`SparkSendWatch`) to the end the watch names, a scheduled time: the deadline, or the time
the poll that saw the change was due, never past the deadline. The request does nothing in that time; the polls of
the watch serve all waiting requests at once. The request's reads and checks before and after the wait, a timer that
fired late and the poll that saw the change stay in the duration. A client that goes during the wait gets an `aborted`
line without the time from the hand-over to the close, at most up to the deadline. The clock starts when the HTTP parser hands over the request, so a wait in the socket before that, while the event loop is
busy, is not in the figure, and a request the parser refuses leaves no line.

### 3. Rebuild, never exempt

Work that needs longer is rebuilt so that the call answers within the bound: an index or a better query, a figure the
sync service keeps up to date in the database, a result prepared in the background and stored, accept and return, or a
call to another system moved out of the request into a job whose result the request reads.

Besides what the A38 method forbids (section 1), not allowed: a list of exemptions that anyone other than the owner
fills; measuring something narrower than section 2; dropping data or cutting an answer below what the wallet needs.

This decision grants no exemption. Three kinds of call of this service do not end with an answer within 100 ms by
their nature: the live account events (`text/event-stream`), a channel that stays open; a route that waits on purpose
for another actor (the long poll `GET /v1/wallet/spark/sign-requests` with `waitSeconds`, up to 25 s); and a route that
answers a whole file, whose size the file sets (the CoinTracking export `GET /v1/wallet/history/export/cointracking`,
the PDF receipt `GET /v1/wallet/history/:id/receipt` and the Bitcoin receipt
`GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt`). Only the owner
decides an exemption for them; until then each is open. The proposal is that the opening, the preparation of every
event and the answer once the awaited event is there hold the bound, while the time the channel stays open or the
route waits does not count; and that a file is small enough to hold the bound, or gets a bound in bytes for the owner
to decide.

Exemption decided by the owner
([owner decision](https://github.com/DFXswiss/wallet-api/pull/323#issuecomment-8189562199)): the wait of the long
poll `GET /v1/wallet/spark/send/:id` with `waitSeconds` and `knownStatus`, up to 20 s, does not count. Exempt is only
the time the route waits for a change of the send: its own
work before the wait and after it (the reads, the checks and the answer) stays under the rule and is measured as
section 2 says, and the wait ends early when the client goes away.

A pull request that adds or changes a call, or a statement behind it, shows that it holds the bound at a volume like
production's (the rows of the tables it reads, as production has them); a measurement on an empty or small database is
no proof.

### 4. A violation is a product defect

What a call over the bound is and that it is repaired is defined in the A38 method (section 1); here the same holds for
a statement over the bound. It is repaired in a pull request of its own, with the figures before and after, measured as
section 2 says. It is never repaired behind a feature switch, and the repair never waits for another feature. It is
never explained with the noise of a CI runner: the calls are made fast enough to stay far under 100 ms on the runners
the CI uses.

### 5. What the rule requires of its enforcement

The rule is judged by the measurement of the response times alone, never by a test (A38, chapter
[Tests, result lists and coverage](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#tests-result-lists-and-coverage)):
`scripts/response-times/measure.js` measures each call as section 2 says, and its value stands in
`docs/response-times.csv` (CONTRIBUTING.md, "Affected tests and response times"). No test of this repository fails for
a time. The rule requires the following. The duration of every request is recorded (section 2), and the measurement
measures the whole request of every call on a new, small database and names each value over 100 ms
(`node scripts/response-times/check.js`); the rest are requirements, not things that exist:

- The measurement of the response times also measures every statement behind a call and names each one over 100 ms,
  and it measures at a volume like production's.
- The service records the duration of every request, per route, as section 2 measures it, and of every statement,
  without bodies, parameters or secrets; a metric of these durations and an alarm for every single request and
  statement over the bound; a view of the routes and statements that broke it recently.
- A statement timeout and pool settings that fit the rule, a bound on every wait for a lock inside a request, and a
  bound on identical work that runs at the same time.
- The inventory below lists every call with its measured figures, every known violation with the pull request that
  repairs it, and the open calls, until it lists none.

## Inventory

Measured 2026-12-17 on `develop` (b1b46a3) in the full-stack harness of DFXswiss/app, while a signed-in customer and a
staff member opened every page of the app: the app called only `GET /v1/wallet/config`, which answered in 6.1 to
6.7 ms in the browser through front-api.

- Known violations: `POST /v1/wallet/bitcoin/:blockchain/account` writes on every request (`requestWatchedAddresses`
  in `src/bitcoin/chain/chain.store.ts` sets `last_requested_at`), so its COMMIT waits for the WAL flush; with
  `bitcoinSpeedUp` off one request took 137.1 ms, its COMMIT 123.1 ms with 12 ticks of iowait, once in 70 baseline
  runs (`test/send/bitcoin-speed-up-volume.db-spec.ts` with `SPEED_UP_BASELINE=1` on `1b24cc7`, 300,000 rows per
  table, a work VM of 1 core). No pull request repairs it yet: issue #250.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/account` with `bitcoinSpeedUp` on took 110.5 ms once, in run
  15 of 15 (`test/send/bitcoin-speed-up-volume.db-spec.ts` on `952a801`, 300,000 rows per table, a work VM of 1 core and
  2 GiB shared by the app, the test and Postgres 16); its recorded split: the main thread ran 15.3 ms and waited 89.0 ms
  for the core, the app's other threads ran 41.2 ms, one major garbage collection of 17.0 ms, the Postgres backend
  8.0 ms, the test process 0 ms, 4 ticks at nice <= 0, iowait 0, steal 0. On `9381643` the same request with 100 rows
  x 1 parent of 9,353 bytes took 163.4 ms once, without a split. On the CI's runners (heavy run 51421961995 of
  `.github/workflows/wallet-api-heavy.yml` on `8011f76`, GitHub-hosted runner, the volume test in the in-band run of
  the whole sync suite, its first execution there) the same request with 100 rows x 200 confirmed inputs (beyond 1,500
  lookups) took 113.7 ms once, its split: wall 113.7 ms, the app's process 11.6 ms of CPU, its main thread 11.0 ms.
  The cause is not established. Missing: repeated runs of the volume test on the CI's runners (at least 15) and a trace
  of where the wall time beyond the CPU time goes. No pull request repairs it yet: issue #251.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/incoming/:txid/speed-up` of a child of a parent with 24
  ancestors of 15,987 bytes took 180.7 ms once, in the same heavy run 51421961995 on `8011f76` (GitHub-hosted runner,
  `test/send/bitcoin-speed-up-volume.db-spec.ts` in the in-band run of the whole sync suite), without a split recorded
  in figures; the test's output named garbage collection events in it. The cause is not established. Missing:
  repeated runs of the volume test on the CI's runners (at least 15) with the split of each slow request, and a trace.
  No pull request repairs it yet: issue #258.
- Known violations: `POST /v1/wallet/ultra/:blockchain/submit` of a payment with 200 inputs, the most a payment has, took
  627.3 to 1,316.4 ms in 15 of 15 runs; with 1 input it took 8.2 to 19.1 ms
  (`test/send/bitcoin-speed-up-volume.db-spec.ts`, test runs tr-f33ca8484cfd, tr-8435ae41cb3a and tr-020892f3d6ef,
  300,000 rows per table, a test VM of 1 core shared by the app, the test and Postgres). The cause is the PSBT library
  validating public keys: in a CPU profile of one more request (tr-020892f3d6ef) the main thread was busy for 941.5 ms,
  664.4 ms of it (71 %) in `validatePubkey` of `@scure/btc-signer`, which it calls for the keys of every input each time
  it decodes, updates or encodes the PSBT; the check of the two signatures per input took 66.8 ms (7 %).
  `combineMultisigPsbts` took 711.3 ms, `finalizeMultisigPayment` 182.6 ms (`src/bitcoin/ultra/ultra-psbt.ts`). In the
  slowest run of tr-020892f3d6ef (1,277.2 ms) the main thread ran for 795.7 ms and waited 478.1 ms for the one core,
  on which the test's process ran for 420.6 ms. The slowest statement of all runs took 14.4 ms. The repair has to
  validate each key of a payment once, or to combine and finalize without decoding and encoding the PSBT again for each
  step; faster signature checks alone would not do. Missing: a measurement of `combine`, which goes through the same
  `combineMultisigPsbts`. No pull request repairs it yet.
- Measured: `POST /v1/wallet/bitcoin/:blockchain/submit` of a payment with 200 inputs, the most a payment has, took 69.9
  to 84.5 ms in 10 runs, and 8.2 to 17.0 ms with 1 input (same test, runs tr-8435ae41cb3a and tr-020892f3d6ef, the
  switch `transactionPasskeyConfirmation` off, so without the check of a confirmation). In a CPU profile of one more
  request with 200 inputs the check of the signatures took 45.9 ms of 65.1 ms.
- Known violations: `GET /v1/wallet/spark/send/:id` of a prepared send with a package of 256 KiB (half the largest a
  signature may cover) took up to 268.1 ms without a query (p95 63.0 ms, p99 160.7 ms, 200 requests) and up to 289.5 ms
  when it answers at once with `waitSeconds` and `knownStatus` (p99 261.4 ms), timed in the app from `request` to
  `finish` with the real session check; `SparkStore.send` of that send alone took up to 165.9 ms (p99 106.0 ms, 500
  reads), while a send with 2 KiB answered at once in at most 4.1 ms with the values of the wait and the answer after a
  wait (after a change or after `waitSeconds`, from the version read that ended it) took at most 12.8 ms with 256 KiB
  (`test/spark/spark-send-volume.db-spec.ts`, run `tr-59ee826f7022`, 300,002 sends over 30,000 accounts with one live
  session each, Postgres 16, a test VM of 2 cores shared by the app, the test and Postgres). With the switch and session
  checks after the read of the changed send as well, run `tr-2e510f4df2fc` measured the answer after a change at most
  16.59 ms with 256 KiB (10.54 ms with 2 KiB) and after `waitSeconds` at most 26.29 ms, from the version read that ended
  the wait to `finish`. The cost is reading, parsing and serializing the package, the same on `develop`'s code path. No
  pull request repairs it yet.
- Measured: the time the request-time line logs for `GET /v1/wallet/spark/send/:id` with `waitSeconds` and
  `knownStatus` (request to `finish` without the time waited for a change, section 2) is the request's own work before
  and after its wait. Run `tr-9369d4f0a03c` (same volume) measured it at most 6.36 ms for a wait that ends on a change
  (256 KiB; 4.93 ms with 2 KiB), at most 26.38 ms after `waitSeconds=1` (13.33 ms with 2 KiB), and 11.34 ms (256 KiB)
  and 4.87 ms (2 KiB) for a wait that runs its whole 20 s, during which the watch of all waits polled 78 times. One
  poll of the watch, both statements, took at most 2.44 ms and 0.58 ms for 1 wait, 4.55 ms and 3.48 ms for 100 waits,
  and 4.12 ms and 6.18 ms for 1,000 waits (`SparkStore.sendVersions`, `SessionAccountService.liveSessionIds`). Run
  `tr-22a7ceb39732` (same volume, after the watch ends each wait by its own timer) measured a whole 20 s wait at
  8.40 ms (256 KiB) and 5.16 ms (2 KiB), a wait that ends on a change at most 17.56 ms (10.08 ms), after
  `waitSeconds=1` at most 17.02 ms with 2 KiB and 165.15 ms once with 256 KiB (p95 26.21 ms), in a run whose
  `SparkStore.send` of that package took up to 179.70 ms (the known violation above). One poll took at most 10.68 ms
  and 7.49 ms for 1,000 waits, and `liveSessionIds` with all 1,000 sessions idle, each with a reload secret to erase
  and a reload to mark ended, at most 16.03 ms (p99 9.89 ms; 1.13 ms for 100, 1.01 ms for 1). Run `tr-2ff3db96dd4c`
  (same volume, the watch at a fixed beat, the session statement skipping locked rows) prints the split of every
  sample over 50 ms into reads of the whole send, version reads and the rest: no logged time of a wait went over
  50 ms (a whole 20 s wait 10.43 ms / 8.72 ms, after a change at most 12.86 ms / 11.88 ms, after `waitSeconds=1` at
  most 21.52 ms / 19.41 ms, 256 KiB / 2 KiB), while the plain `GET` without a query, `develop`'s path, had samples of
  57.29 ms (256 KiB) and 89.13 ms (2 KiB) whose time lay outside the reads (rest 56.59 ms and 88.70 ms). The session
  statement with all 1,000 sessions idle took at most 12.34 ms. Run `tr-f27689337801` (same volume, a slow sample split
  further into session checks, reads, the delay of the deadline timer, the answer after the service returned and the
  rest) logged a wait at most 15.44 ms / 12.64 ms after `waitSeconds=1`, 20.83 ms / 17.25 ms after a change and
  7.20 ms / 5.89 ms for a whole 20 s wait (256 KiB / 2 KiB). One answer at once (the status already differed, so no
  wait) of the 256 KiB send took 192.57 ms: its read of the whole send 120.27 ms (the known violation above), version
  read 7.09 ms, answer 17.17 ms, rest 47.75 ms; the other samples over 50 ms lay in one session check (53.40 ms,
  55.99 ms) or in the answer of the 256 KiB package (49.64 ms, 50.21 ms).
- Known violations: `GET /v1/wallet/spark/send/:id` without a query of a prepared send with a package of 2 KiB took
  101.67 ms once (p50 1.03 ms, p95 4.66 ms, p99 66.36 ms, 200 requests) in the same run `tr-59ee826f7022`, timed in the
  app from `request` to `finish`; the repeat run `tr-f77484ee8c90` measured it at most 6.39 ms. `SparkStore.send` of
  that send took at most 2.74 ms in the same run, so the package is not the cause; the cause is not established and no
  split was recorded. Missing: repeated runs with the split of each slow request. No pull request repairs it yet.
- Known violations: the count of the waiting requests in `requestWatchedAddresses` (`src/bitcoin/chain/chain.store.ts`),
  a statement behind every route that asks for new Bitcoin addresses, grows with the requests of the last 24 hours:
  while one of the account's own requests waits, it reads them until it has found the 1,000th waiting one. The count
  alone took 60.0 to 67.0 ms at 25,000 requests in 24 hours, 92.3 to 105.2 ms at 50,000 and 145.9 to 157.2 ms at
  100,000; its first run on a new connection took 120.5 ms, 150.2 ms and 204.2 ms (`EXPLAIN ANALYZE`, six runs each,
  none of the requests waiting, test run tr-c930f65d722f, 300,000 rows per table, Postgres 16, a test VM of 1 core).
  With all 100,000 waiting it took 3.8 to 7.2 ms, and with nothing of the account waiting it does not run. The number of
  requests a day in production is not known. No pull request repairs it yet.
- Known violations: the first `POST /v1/wallet/wallets/xpub/candidates` request of a process took 101.7, 104.0 and
  120.7 ms in three of four processes (98.9 ms in the fourth; test run tr-f7603f5c58a4, a new key and a new account per
  request, 300,000 rows per table, a test VM of 1 core shared by the service and Postgres). It needed 66 to 70 ms of CPU
  on the main thread, later requests mostly 23 to 31 ms; the count above took 0.3, 0.3 and 14.8 ms of the three. No
  pull request repairs it yet.
- Known violations: one later `POST /v1/wallet/wallets/xpub/candidates` request, the fifth of its process, took 121.5 ms,
  once in the 80 requests of the same run tr-f7603f5c58a4. All its statements were slow together (80.4 ms, of which the
  count above 34.4 ms), garbage collection took 20.3 ms and the threads beside the main thread 37.0 ms of CPU. The
  cause is not established. Missing: repeated runs with a trace of what those threads do. No pull request repairs it
  yet.
- Known violations: the first answered `POST /v1/wallet/wallets/descriptor` request of a process took 112.8 ms, the next
  one 14.1 ms (`scripts/response-times/measure.js`, test run tr-c930f65d722f, a new and nearly empty database, a test VM
  of 1 core). The row of the endpoint holds the newest record, 14.1 ms, and does not show it. The cause is not
  established; no split was recorded. In the same run the first `POST /v1/wallet/wallets/xpub` took 91.0 ms, the next
  one 13.2 ms, which is no violation. No pull request repairs it yet.
- Open calls: the live account events, `GET /v1/wallet/spark/sign-requests` with `waitSeconds`,
  `GET /v1/wallet/history/export/cointracking`, `GET /v1/wallet/history/:id/receipt` and
  `GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt` (section 3).
- Exempt by owner decision: the wait of `GET /v1/wallet/spark/send/:id` with `waitSeconds` and `knownStatus` (section
  3), the time from handing its wait to the watch to the end the watch names; its work before and after the wait stays
  under the rule (the known violation of a 256 KiB package above, and the figures of the logged time).
- Not measured: the calls of the DFX Web Wallet behind a passkey sign-in, which needs a passkey ceremony, production's
  figures, and a volume like production's.
