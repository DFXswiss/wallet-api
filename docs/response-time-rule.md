# Every API call of app.dfx.swiss within the maximum of its endpoint

This is the decision record of this repository for the rule that the A38 method defines (section 1). The section "Every
API call within the maximum of its endpoint" of [CONTRIBUTING.md](../CONTRIBUTING.md) names its facts here, and every
review checks it.

## Scope

The rule applies to app.dfx.swiss in full, and so to every call of this service that app.dfx.swiss sends. The API is
built to be fast: the noise of CI runners never excuses a call over its maximum.

DFXswiss/agent holds the same rule for its own endpoints
([its method](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times)), DFXswiss/app for its own
(`docs/response-time-rule.md` and `docs/response-time-inventory.md` there), and front-api for the routes it answers
itself (its README).

## Decision

### 1. The rule

The rule is defined in the A38 method, chapter
[Response times](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#response-times). In this repository it holds
for every call of this service that app.dfx.swiss sends (`/v1/wallet/*` through front-api):

- Every endpoint has its own maximum response time. It stands in the row of the endpoint in
  [`docs/response-times.csv`](response-times.csv), in the column `max_ms`. The default is 500 ms.
- A maximum above the default needs a reason, which stands in the column `max_reason` of the same row. A maximum below
  the default needs none. A row without a maximum, and one above the default without a reason, makes
  `node scripts/response-times/check.js` red.
- Every single request stays within the maximum of its endpoint. No average and no percentile excuses one, and no timeout
  and no error answer conceals one.
- A database statement behind a call has a maximum of 500 ms, or that of its endpoint where that is higher. One that
  alone takes longer breaks the rule, also when the call answers in time by chance.

The sync service and the other jobs are no calls, but they must not hold a connection, a lock or another resource a call
needs so long that the call waits beyond its maximum.

### 2. What is measured

The measure starts when the service has received the request line and the headers and ends when it has handed the last
byte of the answer to the transport. Everything in between counts: waiting for the event loop or a database
connection, receiving the body, the session check, every statement, every call to another system (a chain backend, a
price source, Spark) and sending the answer. Two kinds of endpoint have a measure of their own:

- The measure of an event stream (`GET /v1/wallet/events`) ends when the service has handed the first event to the
  transport. The time the stream stays open is no answer time.
- The measure of the long poll `GET /v1/wallet/spark/send/{id}` with `waitSeconds` and `knownStatus` is the request's
  own work before and after its wait: the reads, the checks and the answer. The wait for a change of the send, up to
  20 s, is no part of it. It ends early when the client goes away.

That this wait, and those of the sign requests and the LNURL lookups (section 3), find a change by polling the database is
a defect against the hard rule on events
([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)). This
document only says how they are measured while they exist.

The service logs this measure per request, when its response closes (`src/common/request-time.ts`):

```text
response-time 2026-01-31T08:58:08.537Z 3.377ms 200 GET /v1/wallet/history/{id}/receipt
```

The line holds the time of day the response closed, the duration, the status, the method and the route by its pattern,
and nothing else the client sent; `unmatched` is a request no route took, also one answered before a route could take it
(a body the JSON parser refuses, a CORS preflight). A connection that closed before the last byte ends the line with
`aborted`; when no answer had begun, its status is only the one set so far (200, or that of the route), not one the
client got. An event stream ends it with `stream`, whoever closed it. When the live account events hand their first event
to the transport, they log a line that ends with `opened`; its time is the value of their row in the list of
`docs/response-times.csv` and its [entries](response-times/README.md).

The long poll of `GET /v1/wallet/spark/send/{id}` names the time it waited for a change at the end of the line
(`waited 1000.000ms`): the time from handing its wait to the one watch of all waits of the process (`SparkSendWatch`) to
the end the watch names, a scheduled time: the deadline, or the time the poll that saw the change was due, never past the
deadline. The request does nothing in that time; the polls of the watch serve all waiting requests at once. The request's
reads and checks before and after the wait, a timer that fired late and the poll that saw the change stay in the
duration. A client that goes during the wait gets an `aborted` line without the time from the hand-over to the close, at
most up to the deadline.

The clock starts when the HTTP parser hands over the request, so a wait in the socket before that, while the event loop
is busy, is not in the figure, and a request the parser refuses leaves no line.

### 3. Rebuild, or give the reason for a higher maximum

Work that needs longer than the maximum of its endpoint is rebuilt so that the call answers within it: an index or a
better query, a figure the sync service keeps up to date in the database, a result prepared in the background and
stored, accept and return, or a call to another system moved out of the request into a job whose result the request
reads.

A maximum above the default is for a call whose nature needs it, such as one that waits on purpose or answers a whole
file. Its reason names that nature and what bounds it. That a call is slow today is no reason. A pull request sets the
maximum and its reason in the row of the endpoint, and its reviews judge the reason. No endpoint is left out of the rule.

Besides what the A38 method forbids (section 1), not allowed: measuring something narrower than section 2; dropping data
or cutting an answer below what the wallet needs.

The endpoints that wait on purpose, stay open or answer a whole file:

- `GET /v1/wallet/spark/sign-requests` waits up to `waitSeconds`, at most 25 s, for a sign request, and
  `GET /v1/wallet/lnurl/lookups/{id}` waits up to `waitSeconds`, at most 20 s, for the result of a lookup. Their measure
  counts the wait, so their maximum is the longest wait and 500 ms for their own work.
- `GET /v1/wallet/spark/send/{id}` and `GET /v1/wallet/events` have the default, by the measure of section 2.
- The PDF receipts `GET /v1/wallet/history/{id}/receipt` and
  `GET /v1/wallet/bitcoin/{blockchain}/transactions/{txid}/receipt` have the default: each holds one entry of the
  history or one transaction.
- The CoinTracking export `GET /v1/wallet/history/export/cointracking` has the default. It answers every completed entry
  of the history of an account, and nothing bounds their number.

A pull request that adds or changes a call, or a statement behind it, shows that it holds its maximum at a volume like
production's (the rows of the tables it reads, as production has them); a measurement on an empty or small database is
no proof.

### 4. A violation is a product defect

What a call over its maximum is and that it is repaired is defined in the A38 method (section 1); here the same holds for
a statement over its maximum. It is repaired in a pull request of its own, with the figures before and after, measured as
section 2 says. It is never repaired behind a feature switch, and the repair never waits for another feature. It is
never explained with the noise of a CI runner: the calls are made fast enough to stay far under their maximum on the
runners the CI uses.

### 5. What the rule requires of its enforcement

The rule is judged by the measurement of the response times alone, never by a test (A38, chapter
[Tests, result lists and coverage](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#tests-result-lists-and-coverage)):
`scripts/response-times/measure.js` measures each call as section 2 says, and its value stands in
`docs/response-times.csv` (CONTRIBUTING.md, "Affected tests and response times"). No test of this repository fails for
a time. The rule requires the following. The duration of every request is recorded (section 2), and the measurement
measures the whole request of every call on a new, small database and names each value over the maximum of its endpoint
(`node scripts/response-times/check.js`); the rest are requirements, not things that exist:

- The measurement of the response times also measures every statement behind a call and names each one over its maximum,
  and it measures at a volume like production's.
- The service records the duration of every request, per route, as section 2 measures it, and of every statement,
  without bodies, parameters or secrets; a metric of these durations and an alarm for every single request and
  statement over its maximum; a view of the routes and statements that broke it recently.
- A statement timeout and pool settings that fit the rule, a bound on every wait for a lock inside a request, and a
  bound on identical work that runs at the same time.
- The inventory below lists every known violation with its figures and the pull request that repairs it, until it lists
  none.

## Inventory

- Known violation: `POST /v1/wallet/ultra/{blockchain}/submit`, maximum 500 ms, of a payment with 200 inputs, the most a
  payment has, took 627.3 to 1,316.4 ms in 15 of 15 runs; with 1 input it took 8.2 to 19.1 ms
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
- Not measured: the calls of the DFX Web Wallet behind a passkey sign-in, which needs a passkey ceremony, production's
  figures, and a volume like production's.
