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

That the waits of the sign requests and the LNURL lookups (section 3) find a change by polling the database is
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
the end the watch names: the time the process took the event of the change, or the deadline, never past the deadline.
The request does nothing in that time, and no statement runs for it. The request's reads and checks before and after the
wait and a timer that fired late stay in the duration. A client that goes during the wait gets an `aborted` line without the time from the hand-over to the close, at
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

- Known violation: `POST /v1/wallet/ultra/{blockchain}/submit`, maximum 500 ms, of a payment with 100 inputs, the most a
  payment of a key set has: 1 of 100 requests took 696.3 ms (2027-01-02, tr-72bae8ac6f73), the slowest of the others
  399.1 ms. In the one over the maximum the main thread computed for 77 ms and waited 596 ms for a core, while the
  test's own process computed for 615 ms; its slowest statement took 67.9 ms. `combine` waited in the same way: 2 of 100
  requests took 341.1 and 356.1 ms, 300 and 293.9 ms of it the wait for a core. What the service does in the request is
  about 50 ms in both; the median of 20 requests is below. With the PSBT decoded and encoded again for each step, as
  before, a payment of 200 inputs took 627.3 to 1,316.4 ms in 15 of 15 runs (tr-f33ca8484cfd, tr-8435ae41cb3a,
  tr-020892f3d6ef). No pull request repairs it yet.

  The routes of a key set with 1,000 addresses (`submit`: 2), 300,000 further rows per table, over HTTP on a test VM of 2
  cores shared with the test and Postgres 16 (`test/send/bitcoin-speed-up-volume.db-spec.ts`, tr-9bb1af436620), 20 requests each,
  fastest, median and slowest in ms:

  | Request                                            | Duration            | Slowest statement |
  | -------------------------------------------------- | ------------------- | ----------------- |
  | `submit`, 1 input                                  | 14.1 / 17.4 / 20.8  | 3.3               |
  | `submit`, 100 inputs                               | 52.0 / 59.8 / 399.1 | 57.8              |
  | `combine`, 100 inputs                              | 41.8 / 46.8 / 54.7  | 2.2               |
  | `prepare`, 100 inputs                              | 22.5 / 24.4 / 39.4  | 7.0               |
  | `account`, 250 outputs                             | 14.8 / 16.0 / 18.4  | 4.3               |
  | `descriptor/challenge`                             | 8.3 / 9.3 / 11.1    | 3.9               |
  | `descriptor`, three proofs                         | 18.3 / 20.4 / 22.1  | 3.3               |
  | `descriptor`, a move with two proofs               | 18.2 / 21.2 / 24.4  | 2.6               |
  | `descriptor/delete`                                | 5.4 / 11.6 / 15.8   | 6.4               |
  | `account`, 60,000 outputs, before an analyze       | 22.1 / 23.9 / 29.6  | 8.0               |
  | `account`, 60,000 outputs, after it                | 26.2 / 34.5 / 85.6  | 37.2              |
  | `prepare` of 100 inputs, 60,000 outputs, before it | 17.5 / 22.8 / 35.2  | 6.7               |
  | `prepare` of 100 inputs, 60,000 outputs, after it  | 21.6 / 23.3 / 26.0  | 3.5               |

- Known violation: `POST /v1/wallet/bitcoin/{blockchain}/prepare` and `.../account`, maximum 500 ms, with given
  `addresses`, one of which has many coins. `SpendTransaction.spendableOutputs` (`src/bitcoin/bitcoin-send.store.ts`) and
  the newest transactions of the account view (`src/bitcoin/chain/chain.store.ts`) read every coin and transaction of the
  address, and the answer names every coin, so both grow with them. Nothing bounds the coins of a registered descriptor's
  address; the sync follows 5,000 transactions of a requested one. Measured on 2026-12-30 while a sync wrote the same
  address of 20,000 coins (150,000 rows per table, the app in a process of its own on a test VM of 1 core it shares with
  the sync, the test and Postgres 16), fastest, median and slowest in ms:

  | Request, 20,000 coins | `develop` (`4219257`) | Device accounts         |
  | --------------------- | --------------------- | ----------------------- |
  | `prepare`             | 173.7 / 303.1 / 457.2 | 221.3 / 317.8 / 2,193.8 |
  | `account`             | 204.7 / 475.5 / 696.6 | 272.1 / 479.6 / 699.8   |

  In 80 further syncs `prepare` took up to 2,986.4 ms on `develop` and 2,668.3 ms with the device accounts. Another run
  recorded what the slowest requests spent their time on: 1,865.1 ms, of it 1,841.2 ms the statement of
  `spendableOutputs`; and 1,252.5 ms, of it 535.8 ms its COMMIT, while the sync stored its coins and the disk was busy for
  555 ms (issue #250). With 5,000 coins the slowest request took 241.2 ms on `develop` and 195.3 ms with the device
  accounts. With the `importId` of a device account `prepare` reads at most 1,000 coins. `account` with an `importId`
  names every output too: the most measured was 349.0 ms on `develop` and 104.1 ms with the device accounts (940
  addresses with 50 outputs each). No pull request repairs it yet.

- Known violation: a request that writes, maximum 500 ms, while the disk is busy: its COMMIT waits for the WAL flush
  (issue #250), and a request that needs a lock it holds waits as long. Measured on 2026-12-30 in the same way while a sync
  wrote 5,000 other coins: `prepare` of 5 coins took 544 ms once in 1,794 requests and `account` 565.6 ms once in 849, one
  of them 463 ms behind the lock of the address requests (`CHAIN_REQUEST_ADVISORY_LOCK`), whose holder's COMMIT took
  482 ms. On `develop` the slowest of 1,753 and 868 took 131.8 and 172.3 ms; the lock and the COMMIT are the same there.
  No pull request repairs it yet.
- Known violation: `POST /v1/wallet/bitcoin/{blockchain}/prepare`, maximum 500 ms, over unconfirmed coins.
  `withoutUnknownAncestry` (`src/bitcoin/bitcoin-send.service.ts`) walks the unconfirmed ancestors of each such coin, one
  coin after the other and under the spend lock, so the request grows with the coins and their ancestors, and every other
  payment of the blockchain waits for it. Measured on 2026-12-30, 20 requests per case: 50 coins with 24 ancestors each
  took 163.3 to 558.8 ms on `develop` (median 170.6 ms) and 160.9 to 172.6 ms with the device accounts, 1,000 coins with 1
  ancestor each 217.2 to 233.6 ms and 214.9 to 275.6 ms; two `importId` payments at once with 1,000 such coins up to
  404.2 ms, 188.1 ms of it the wait for the spend lock. No pull request repairs it yet.
- Known violation: `POST /v1/wallet/wallets/descriptor`, maximum 500 ms, of a key whose addresses the service knows from
  earlier, when many of them are used: an account that registers it again after it removed the wallet. One request derives
  and stores every address up to the end of the gap (`topUpXpubWallet` in `src/bitcoin/chain/xpub-wallet.ts`). Measured on
  2026-12-30 in the same way with 940 addresses: the slowest took 687.4 ms on `develop` (12 requests) and 412.4 ms with the
  device accounts (18). In one of 400.1 ms the main thread, which derives the addresses, took 262.1 ms, and 127 statements
  150.9 ms, the slowest 50.1 ms. A new key took at most 86.1 ms in 200 requests. No pull request repairs it yet.
- Known violation: `GET /v1/wallet/wallets`, maximum 500 ms, of an account with 20 `xpub` wallets that reached the cap of
  1,000 requested addresses (`MAX_REQUESTED_ADDRESSES_PER_ACCOUNT`). Every request tries again to add the addresses the
  wallets lack (`topUpXpubWallet`), derives them and then meets the cap, so nothing is stored and the next request does the
  same. Measured on 2026-12-30 in the same way: 324.1 to 652.8 ms on `develop` and 266.6 to 503 ms with the device
  accounts, in a second measurement 355.8 to 435.0 ms and 287.1 to 357.0 ms; about 216 ms of it is the derivation. The same
  20 wallets below the cap took 25.5 to 61.8 ms and 13.8 to 28.9 ms. No pull request repairs it yet.
- Known violation: `POST /v1/wallet/wallets/descriptor`, maximum 500 ms, when address wallets of the same account (up to
  50 addresses each) hold many receive addresses of the new `xpub` wallet, near the cap of 1,000. The request derives each
  of them once (`topUpXpubWallet`), about 0.3 ms each, and stores them (`account_wallet_held_address`), so no later
  request derives them again. Measured on 2026-12-30 with 950 such addresses over HTTP, the service without that table and
  with it in turns against one Postgres 16 (450,000 coins, `fsync` and `synchronous_commit` on) on a machine of one core;
  fastest, median and slowest in ms:

  | Request, 950 held elsewhere | Requests each | Derived by every request | Stored                |
  | --------------------------- | ------------- | ------------------------ | --------------------- |
  | `POST wallets/descriptor`   | 20            | 367.3 / 385.5 / 585.1    | 355.7 / 423.3 / 559.5 |
  | `GET wallets`               | 40            | 292.3 / 313.4 / 471.9    | 17.8 / 23.7 / 35.0    |
  | `account`                   | 40            | 322.7 / 351.1 / 455.0    | 53.4 / 61.4 / 93.8    |
  | `balance-history`           | 40            | 276.7 / 298.0 / 476.2    | 11.5 / 13.6 / 19.3    |
  | `POST wallets/{id}/device`  | 20            | 296.7 / 308.1 / 391.4    | 21.7 / 25.1 / 60.5    |

  The slowest request of `POST wallets/descriptor` is the first of a new process on both sides. No pull request repairs it
  yet. An `xpub` wallet stored before that table derives them once more, in its first request.

- Within the maximum since 2027-01-02: `POST /v1/wallet/wallets/{id}/delete` of a bound device account, maximum 500 ms.
  The removal looked for the payments of others itself, once per 250 addresses of the key, and took 512.6 ms once
  (2026-12-31, tr-d5136b39f065). Now it leaves that work to the job `.releases` of the sync service
  ([Bitcoin](sync-service.md#bitcoin)), so its cost no longer grows with the key. Measured with 3,040 addresses, 300,000
  rows per table and 1,000 live payments of others from the key, as a call of the service on a test VM of 2 cores shared
  with Postgres 16 (tr-9cb75356d4e9), 60 calls, fastest, median and slowest in ms: 9.3 / 12.4 / 15.7. The job took at most
  270.8 ms after each.
- Cause unknown, not repeated: one `POST /v1/wallet/wallets/{id}/device` took 843.0 ms on the small database of
  `scripts/response-times/measure.js` (2026-12-31, tr-61c3a6e8184e), right after a measurement had filled the same
  Postgres. Its statements were not recorded, so nobody can say that the cause is gone. The call ends no payment of
  another account (the job `.releases` does) and derives at most 100 addresses for its answer; what grows with the key
  is the list of the wallet's stored addresses in the answer. Measured on 2027-01-02 with 300,000 rows per table, as a
  call of the service on a test VM of 2 cores shared with Postgres 16 (tr-bd9f5c64151f), 40 calls each, fastest, median
  and slowest in ms: a new account 11.3 / 19.0 / 28.3, with 950 addresses held by other wallets of the account 50.5 /
  57.7 / 70.7, a key with 3,040 addresses and 1,000 live payments of others 24.6 / 28.5 / 60.0, and a move of that key
  23.3 / 29.0 / 38.0.
- Within the maximum since 2027-01-02: `POST /v1/wallet/bitcoin/{blockchain}/account`, maximum 500 ms, with the `importId`
  of an `xpub` wallet of 940 or 3,040 addresses with 5 or 20 coins each. On 2026-12-31 six of 480 calls took 532.9 to
  935.2 ms (tr-769885d18d11), all right after the rows were written; their statements were not recorded. The plans of the
  same calls (tr-2f930d29ad59, tr-b60430c06884) show two statements of `src/bitcoin/chain/chain.store.ts` whose cost came
  from this state: before the tables are analyzed the planner expected 1 and 7 rows of a key with 60,000 coins. The one of
  the coins then looked up the wallet's address once per coin (60,000 lookups, about 300,000 of its 361,000 buffers), and
  the one of the history compared each of the newest 51 transactions with every row of the key (3,059,949 comparisons, and
  a temporary file). In these runs the slowest of 720 calls took 480.2 ms, so a call over the maximum was not seen again
  before the repair; that the six had this cause follows from the plans and the state, not from a record of them. Now the
  coins are read by the key alone and matched with the addresses the request has already read, and the history ranks the
  transactions by their own height and looks up the rows of each of the newest by its id, whatever the planner expects.
  Measured with 300,000 further rows per table and a history of 100, two thirds of the calls right after the rows were
  written, the others after an analyze, on a test VM of 2 cores shared with Postgres 16 (tr-696ebc3b4989), 60 calls per
  shape, slowest request, slowest statement and slowest history statement alone in ms:

  | Addresses x coins, transactions of the key       | Request | Statement | History alone |
  | ------------------------------------------------ | ------- | --------- | ------------- |
  | 940 x 5, spread over 100,000 blocks              | 69.2    | 17.1      | 3.3           |
  | 940 x 20, spread over 100,000 blocks             | 83.6    | 31.3      | 3.1           |
  | 3,040 x 5, spread over 100,000 blocks            | 72.0    | 30.7      | 5.6           |
  | 3,040 x 20, spread over 100,000 blocks           | 245.5   | 150.3     | 28.1          |
  | 3,040 x 5, 5,000 of them unconfirmed             | 62.8    | 25.9      | 6.0           |
  | 3,040 x 5, all 15,000 unconfirmed                | 65.0    | 34.2      | 7.2           |
  | 3,040 x 5, 5,000 in a block only by themselves   | 178.9   | 85.2      | 65.6          |
  | 3,040 x 5, in the last 2,000 blocks, 1,000 moved | 307.3   | 194.3     | 53.0          |

  "In a block only by themselves" means that no address shows the height yet, "moved" that the address shows another one.

- Known violation: the same request, maximum 500 ms, of a key with 60,000 coins (3,040 addresses of 20 each) in a state
  in which the history has to look at many of its transactions or the machine is slow. Slowest request, slowest statement
  and slowest history statement alone in ms, in the same measurement (tr-696ebc3b4989) and in one on a slower machine
  (tr-39f4a1db5bbf):

  | 60,000 transactions of the key    | Faster machine        | Slower machine        |
  | --------------------------------- | --------------------- | --------------------- |
  | All in the last 2,000 blocks      | 469.0 / 319.7 / 193.4 | 662.5 / 384.7 / 292.1 |
  | All in a block only by themselves | 596.3 / 209.1 / 164.2 | not measured          |
  | All unconfirmed                   | 234.6 / 79.2 / 6.3    | 506.1 / 152.1 / 5.0   |

  In the first two states the history looks up all 60,000 transactions once: only the transaction says whether a reorg
  moved it, or which of those without a height in the row is the newest. In the third it stops at ten times the limit, and
  what is left is the answer with its 60,000 coins. The slower run had an earlier form of the statement. It did the same
  lookups in the first state and about 900 fewer in the third, but looked up each transaction of the second state twice
  (1,233.6 / 700.1 / 590.7), so that figure does not stand for the current one. No pull request repairs it yet.

- Not measured: the calls of the DFX Web Wallet behind a passkey sign-in, which needs a passkey ceremony, production's
  figures, and a volume like production's.
