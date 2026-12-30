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
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/prepare` with given `addresses` and 20,000 live prepared
  payments on the blockchain. The statement `SpendTransaction.spendableOutputs` (`src/bitcoin/bitcoin-send.store.ts`)
  reads every live prepared payment of the blockchain, whichever account made it: 36.2 to 122.1 ms, under the spend
  lock, so a second `prepare` waits for it as well. Measured on 2026-12-29 with 50 addresses (150,000 rows per table
  read, the app in a process of its own on a test VM of 1 core it shares with the test and Postgres 16): one request at
  a time 41.4 to 80.3 ms (120 requests), the first one of a new process 70.4 to 148.2 ms (1 of 20 over 100 ms, 122.1 ms
  of it this statement), two at once 43.6 to 121.3 ms (3 of 240 over, 37 to 41 ms of each the wait for the lock and 45
  to 65 ms this statement). With 300 live prepared payments the same requests took at most 44.1 ms. On 2026-12-30, one
  request at a time: 60.3 to 116.6 ms on `develop` (3 of 100 over) and 64.3 to 129.4 ms with the device accounts (6 of
  160 over). The plan of that day (`EXPLAIN (ANALYZE, BUFFERS)`, 20,000 live, the same on `develop` and with the device
  accounts): a sequential scan of `bitcoin_prepared_payment`, a sort of its 40,000 inputs on disk (33 to 35 ms), and 118
  functions compiled (JIT, 21.9 ms), because the estimated cost of 424,000 is above `jit_above_cost` (100,000). With 300
  live the cost is 6,800 and nothing is compiled. With the `importId` of a device account another statement runs
  (`walletOutputs`): it reads the coins by the key of the wallet and only the live prepared payments of the account, at
  the same cost whatever the size of the wallet. Production's number of live prepared payments was not read. No pull
  request repairs it yet.
- Known violations: a request that writes waits in its COMMIT for the WAL flush, as `account` does above (issue #250).
  Measured on 2026-12-29 in the same way with 300 live prepared payments: `POST /v1/wallet/bitcoin/:blockchain/prepare`
  took 152.1 ms once, its COMMIT 97 ms with 90 ms of iowait, and `POST /v1/wallet/wallets/:id/device` took 152.1 ms once
  in 1,659 requests, its COMMIT 132 ms. No pull request repairs it yet.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/prepare` with the `importId` of a device account took over
  100 ms in 7 of 6,140 requests on 2026-12-30 (150,000 rows per table, the app in a process of its own on a test VM of 1
  core). What was recorded of each: (1) 130.4 ms, 940 addresses with 5 coins each, 200 inputs, 20,000 live prepared
  payments: COMMIT 85.8 ms, in which the disk needed 85 ms for three writes of 92 KiB, main thread 11.3 ms. (2) 117.8 ms
  and (3) 105.1 ms, both 2,140 addresses with 150 coins each: COMMIT 98.6 and 67.3 ms, main thread 5.9 and 13.0 ms; the
  disk was not recorded, so what the COMMIT waited for is not known. (4) 112.3 ms, 940 addresses with 1 coin each, 200
  inputs, 300 live, two requests at once: the read of the coins 45.8 ms, a read of `account_wallet_address` 30.2 ms, main
  thread 17.3 ms, the disk 0 ms; why the two reads took that long is not known. (5) 112.0 ms, the same wallet, the first
  request of a new process: main thread 35.7 ms, 23 statements 49.9 ms together (the slowest 21.0 ms), the disk 32 ms for
  45 writes. (6) and (7): only that they took over 100 ms; the record of their parts was cut off, and their causes are
  not known. No pull request repairs it yet.
- Known violations: `POST /v1/wallet/bitcoin/:blockchain/prepare` over unconfirmed coins, with `addresses` as with
  `importId`. `withoutUnknownAncestry` (`src/bitcoin/bitcoin-send.service.ts`) walks the unconfirmed ancestors of each
  such coin, one coin after the other and under the spend lock, so the request grows with the coins and their ancestors,
  and every other payment of the blockchain waits for it. Measured on 2026-12-30, 20 requests per case, fastest, median
  and slowest in ms and how many took over 100 ms:

  | Unconfirmed coins x ancestors | `addresses`, `develop` (`4219257`) | `addresses`, device accounts | `importId`, device accounts |
  | ----------------------------- | ---------------------------------- | ---------------------------- | --------------------------- |
  | 25 x 24                       | not measured                       | 111.6 / 133 / 207.1 (20)     | 56.6 / 61.4 / 220.3 (5)     |
  | 50 x 10                       | 101.3 / 117.9 / 157.2 (20)         | 98.1 / 104.6 / 198.9 (17)    | 49.8 / 53.5 / 101.8 (1)     |
  | 50 x 24                       | 163.3 / 170.6 / 558.8 (20)         | 160.9 / 162.8 / 172.6 (20)   | 105.8 / 110.7 / 174 (20)    |
  | 100 x 10                      | 148 / 151.8 / 174.1 (20)           | 148 / 152 / 214.6 (20)       | 95.2 / 107.8 / 114.4 (17)   |
  | 250 x 1                       | 92.8 / 99.4 / 149.2 (9)            | 93.1 / 96.9 / 104.1 (5)      | 44.9 / 50.1 / 100.9 (1)     |
  | 500 x 1                       | 134.4 / 139.8 / 233.9 (20)         | 136.9 / 147.7 / 170.8 (20)   | 84.7 / 89.7 / 131.5 (3)     |
  | 1,000 x 1                     | 217.2 / 221.3 / 233.6 (20)         | 214.9 / 225.7 / 275.6 (20)   | 163.7 / 169.4 / 219.9 (20)  |

  Two `importId` payments at once with 1,000 such coins took up to 404.2 ms, 188.1 ms of it the wait for the spend lock.
  The function is the same on `develop` and with the device accounts. No pull request repairs it yet.

- Known violations: `POST /v1/wallet/bitcoin/:blockchain/prepare` and `.../account` with given `addresses`, one of which
  has many coins. `SpendTransaction.spendableOutputs` (`src/bitcoin/bitcoin-send.store.ts`) and the newest transactions
  of the account view (`src/bitcoin/chain/chain.store.ts`) read every coin and transaction of the address, and the
  answer names every coin, so both grow with them. Nothing bounds the coins of a registered descriptor's address; the
  sync follows 5,000 transactions of a requested one. Measured on 2026-12-30 while a sync wrote the same address (150,000
  rows per table, the app in a process of its own on a test VM of 1 core it shares with the sync, the test and Postgres
  16), fastest, median and slowest in ms and how many took over 100 ms:

  | Request, coins of the address | `develop` (`4219257`)            | Device accounts                    |
  | ----------------------------- | -------------------------------- | ---------------------------------- |
  | `prepare`, 5,000              | 49.7 / 97.2 / 241.2 (27 of 69)   | 58.6 / 97.7 / 152.3 (37 of 82)     |
  | `account`, 5,000              | 60.7 / 126.8 / 196.1 (45 of 54)  | 69 / 129.1 / 195.3 (55 of 62)      |
  | `prepare`, 20,000             | 173.7 / 303.1 / 457.2 (90 of 90) | 221.3 / 317.8 / 2,193.8 (69 of 69) |
  | `account`, 20,000             | 204.7 / 475.5 / 696.6 (58 of 58) | 272.1 / 479.6 / 699.8 (67 of 67)   |

  The requests waited for the row of the address, which the sync and other requests write, for at most 32.9 ms, and in
  80 further syncs of 20,000 coins for at most 48.0 ms (22.1 ms on `develop`), so the locks are not the cause. In
  these 80 syncs `prepare` took up to 2,986.4 ms on `develop` and 2,668.3 ms with the device accounts. Another run recorded
  what the slowest requests with the device accounts spent their time on: 1,865.1 ms, of it 1,841.2 ms
  `spendableOutputs`; and 1,252.5 ms, of it 535.8 ms its COMMIT, while the sync stored its coins and the disk was busy
  for 555 ms with 206 MiB (the WAL flush of issue #250; the request holds the row of the address as long). On
  `develop` such a COMMIT took up to 388.9 ms. A sync writes 13 to 18 % more WAL with the device accounts, because each
  coin carries its key: 96.6 instead of 85.6 MiB for 20,000 new coins, 51 instead of 43 MiB for known ones. The sync of
  an address of a wallet takes longer for it, about 33 % at 2,500 coins and 17 % at 5,000; no request waits for its end,
  only for its last statements, as above. With the `importId` of a device account `prepare` reads at most 1,000 coins.

  It begins below 5,000 coins. `develop` and the device accounts took turns round by round on the same VM, 12 rounds of 5
  syncs with `develop` first, then 14 with the device accounts first (figures as above, first / second comparison):

  | Request, coins of the address      | `develop` (`4219257`)                                                | Device accounts                                                  |
  | ---------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
  | `prepare`, 1,000, no sync          | 6.9 / 10 / 22.6 (0 of 60); 11 / 14.1 / 38.8 (0 of 70)                | 6.8 / 9.6 / 22.9 (0 of 60); 11 / 13.1 / 50.7 (0 of 70)           |
  | `prepare`, 1,000                   | 21.1 / 35.6 / 105.9 (2 of 143); 31.9 / 54.2 / 180.1 (11 of 184)      | 19.3 / 35.1 / 100.6 (1 of 167); 22.1 / 53.7 / 161.7 (11 of 206)  |
  | `account`, 1,000                   | 21.8 / 51.9 / 120.8 (4 of 99); 38.5 / 77.3 / 219.1 (30 of 129)       | 25.4 / 54 / 116.3 (3 of 109); 32.3 / 77.1 / 184.3 (27 of 141)    |
  | `prepare`, 2,500, no sync          | 30.4 / 33.8 / 61.4 (0 of 60); 47.1 / 53.6 / 163.2 (2 of 70)          | 30.3 / 34.3 / 59.2 (0 of 60); 46.6 / 50.8 / 79.8 (0 of 70)       |
  | `prepare`, 2,500                   | 61.6 / 145.1 / 230.2 (97 of 101); 119.4 / 238.5 / 359.5 (118 of 118) | 51 / 146 / 233.1 (115 of 121); 59.5 / 242.4 / 353.8 (135 of 137) |
  | `account`, 2,500                   | 35 / 65.1 / 177.2 (23 of 203); 67 / 104.5 / 207.3 (161 of 249)       | 43.2 / 69 / 144.6 (27 of 232); 57.9 / 104 / 251.4 (175 of 286)   |
  | `prepare`, 5, sync of 5,000 others | 8.5 / 19.7 / 127.1 (1 of 1,489); 14.7 / 32.8 / 131.8 (11 of 1,753)   | 6.2 / 20.4 / 544 (3 of 1,794); 10.5 / 31.9 / 179 (17 of 2,079)   |
  | `account`, 5, sync of 5,000 others | 22 / 48.6 / 122.9 (2 of 682); 27.9 / 72.9 / 172.3 (58 of 868)        | 21.7 / 49.5 / 565.6 (8 of 849); 22.1 / 71 / 193 (51 of 1,046)    |

  At 2,500 coins the plan of `spendableOutputs`, the same on both, costs more than 100,000 (`jit_above_cost`), so
  PostgreSQL compiles it, 19 to 43 ms in every round; at 1,000 coins the cost is about half and it does not. As long as the
  statistics are older than the coins, the plan costs about 3,500 and `prepare` of 2,500 coins takes 11.6 to 24.7 ms on
  both, so when autovacuum analyzes the table decides which of the two a measurement sees. The slowest request with few
  coins waited 463 ms for the lock of the address requests (`CHAIN_REQUEST_ADVISORY_LOCK`) behind another request, whose
  COMMIT took 482 ms (the WAL flush of issue #250); the others over 100 ms spread their time over short statements beside
  the sync, the longest mostly the read of the outputs reserved by prepared payments, which is the same on `develop`. No
  pull request repairs it yet.

- Known violations: `POST /v1/wallet/bitcoin/:blockchain/prepare` and `.../account` with an address that a registered
  descriptor takes over at that moment. The sync service stores the derived addresses of a pass in one transaction
  (`addDerived` in `src/sync/bitcoin/bitcoin-store.ts`) and holds their rows until it ends. Measured on 2026-12-30 in the
  same way with 200 addresses: one request took 124.6 ms with the device accounts, 106.1 ms of it the wait for the row.
  The transaction is as long on `develop`, up to 106.5 ms, so a request can wait as long there. No pull request repairs
  it yet.
- Known violations: `POST /v1/wallet/wallets/descriptor` of a key whose addresses the service knows from earlier, when
  many of them are used: an account that registers it again after it removed the wallet. One request derives and stores
  every address up to the end of the gap (`topUpXpubWallet` in `src/bitcoin/chain/xpub-wallet.ts`). Measured on 2026-12-30
  in the same way with 940 addresses: every request over 100 ms, the slowest 687.4 ms on `develop` (12 requests) and
  412.4 ms with the device accounts (18). In one of 400.1 ms the main thread, which derives the addresses, took 262.1 ms,
  and 127 statements 150.9 ms, the slowest 50.1 ms. The request holds the rows of these addresses for up to 96.2 ms on
  `develop` and 74.5 ms with the device accounts. A new key took at most 86.1 ms in 200 requests. No pull request repairs
  it yet.
- Known violations: `GET /v1/wallet/wallets` of an account with 20 `xpub` wallets that reached the cap of 1,000
  requested addresses (`MAX_REQUESTED_ADDRESSES_PER_ACCOUNT`). Every request tries again to add the addresses the
  wallets lack (`topUpXpubWallet` in `src/bitcoin/chain/xpub-wallet.ts`), derives them and then meets the cap, so
  nothing is stored and the next request does the same: 256 to 304 ms of the slowest requests are the main thread, about
  216 ms of it the derivation, and 100 to 125 ms are 204 to 239 short statements, none above 38 ms. Measured on
  2026-12-30 with 150,000 rows per table, the app in a process of its own on a test VM of 1 core: 355.8 to 435.0 ms on
  `develop` (`4219257`, 40 of 40 requests over 100 ms), 287.1 to 357.0 ms with the device accounts (20 of 20); in an
  earlier measurement 324.1 to 652.8 ms and 266.6 to 503 ms. The same 20 wallets below the cap: 25.5 to 61.8 ms and 13.8
  to 28.9 ms. No pull request repairs it yet.
- Known violations: `GET /v1/wallet/wallets`, and `POST /v1/wallet/bitcoin/:blockchain/account` and `.../balance-history`
  with the `importId` of an `xpub` wallet, when address wallets of the same account (up to 50 addresses each) hold many of
  its receive addresses. Such an address never comes to the `xpub` wallet, so its gap never counts as full and every
  request derives each of them again (`topUpXpubWallet` in `src/bitcoin/chain/xpub-wallet.ts`), about 0.3 ms each; with
  950 of them the main thread takes 287 to 312 ms of the slowest requests. Existing behaviour: `develop` does the same and
  takes longer. Measured on 2026-12-30, `develop` (`875a3a65`) and the device accounts (`cab7b9cd`) in turns, 8 rounds,
  every held address used, 150,000 rows per table, the app in a process of its own on a test VM of 1 core; fastest, median
  and slowest in ms and how many took over 100 ms (test run tr-b271f205be51):

  | Request, addresses held elsewhere | `develop` (`875a3a65`)            | Device accounts                  |
  | --------------------------------- | --------------------------------- | -------------------------------- |
  | `GET wallets`, 160                | 82.5 / 87.2 / 143.1 (21 of 160)   | 43.5 / 48.0 / 77.3 (0 of 160)    |
  | `GET wallets`, 170                | 86.5 / 91.3 / 160.2 (33 of 160)   | 45.5 / 48.1 / 77.1 (0 of 160)    |
  | `GET wallets`, 180                | 91.2 / 98.3 / 147.5 (65 of 160)   | 48.1 / 49.8 / 78.1 (0 of 160)    |
  | `GET wallets`, 190                | 94.9 / 99.0 / 136.4 (70 of 160)   | 50.4 / 53.6 / 80.2 (0 of 160)    |
  | `GET wallets`, 200                | 98.7 / 102.4 / 137.9 (133 of 160) | 52.9 / 54.5 / 81.3 (0 of 160)    |
  | `GET wallets`, 950                | 421.1 / 439.4 / 489.6 (40 of 40)  | 254.8 / 275.0 / 315.3 (40 of 40) |
  | `account`, 160                    | 81.7 / 85.9 / 117.3 (7 of 40)     | 53.7 / 56.0 / 71.3 (0 of 40)     |
  | `account`, 190                    | 94.0 / 97.0 / 117.2 (11 of 40)    | 60.4 / 64.3 / 140.4 (2 of 40)    |
  | `account`, 200                    | 97.1 / 105.4 / 126.3 (31 of 40)   | 62.3 / 65.1 / 90.1 (0 of 40)     |
  | `account`, 950                    | 419.0 / 444.0 / 482.7 (40 of 40)  | 258.6 / 277.5 / 342.9 (40 of 40) |
  | `balance-history`, 160            | 73.3 / 82.3 / 115.7 (4 of 40)     | 43.3 / 47.0 / 56.0 (0 of 40)     |
  | `balance-history`, 190            | 86.9 / 90.4 / 118.8 (6 of 40)     | 50.7 / 53.8 / 88.2 (0 of 40)     |
  | `balance-history`, 200            | 90.3 / 93.4 / 165.6 (13 of 40)    | 52.7 / 54.4 / 81.2 (0 of 40)     |
  | `balance-history`, 950            | 409.7 / 439.7 / 514.3 (40 of 40)  | 248.0 / 262.7 / 327.2 (40 of 40) |

  On a slower machine, with `develop` first (tr-7297a1448112), 1,299 of 1,320 requests were over 100 ms on `develop` and
  160 of 1,320 with the device accounts: every one of the 120 with 950 addresses, 22 of 800 `GET wallets` with 160 to 200
  (the slowest 134.4 ms), and 18 of 400 `account` and `balance-history` (the slowest 175.0 ms, 44.2 ms of it the read of
  the outputs reserved by prepared payments). `POST /v1/wallet/bitcoin/:blockchain/prepare` with the `importId` of a
  device account runs the same top-up; it was not measured in this shape. The repair is to store the derived address of
  an index another wallet holds, so that no request derives it again. No pull request repairs it yet.

- Known violations: `POST /v1/wallet/bitcoin/:blockchain/account` and `.../balance-history` of a wallet with many coins
  or transactions. `account` names every address and every unspent output of the wallet, and `balance-history` sums
  every confirmed transaction, so both grow with them; nothing bounds the outputs, nor the addresses of a registered
  descriptor. Measured on 2026-12-30 in the same way on `develop`: `account` of an `xpub` wallet of 940 addresses 64.2
  to 106.0 ms with 1 output per address, 75.6 to 130.0 ms with 5, 153.9 to 236.7 ms with 20 and 243.7 to 349.0 ms with
  50, `balance-history` up to 160.7 ms; `account` of a registered descriptor of 10,000 addresses with 5 outputs each
  254.7 to 338.5 ms, `balance-history` 134.5 to 181.7 ms. With the device accounts an `xpub` wallet is read by its key:
  the same 940 addresses take 5.8 to 22.1, 12.3 to 37.8, 31.3 to 59.7 and 70.2 to 104.1 ms, and a bound wallet of 10,000
  addresses with 5 outputs each 131.9 to 184.9 ms and 80.7 to 106.9 ms. The rest is the size of the answer, up to 75 ms
  of it the main thread. An answer in pages, or without the outputs, is a change of the contract with the app. No pull
  request repairs it yet.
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
