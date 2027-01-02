# Prices, charts and positions of the assets

Every asset listed for prices has one price model: the current price and a price history in CHF, EUR and USD, per asset
and never per network. The same routes answer the price and the chart with its change for every asset, Bitcoin included.
A third route answers what the signed-in account holds of an asset, summed over all networks. This is a base feature: it
has no feature switch and does not depend on `walletFamilies.evm`.

The rule of [architecture-rule.md](architecture-rule.md) holds: the routes read the database only, and only the sync
service asks a price source.

## Asset key

The key of an asset is a text such as `BTC`, `ETH` or `test:BTC`. Clients treat it as opaque and compare it exactly,
upper and lower case included. It is the key of the asset registry (`wallet_asset_identity.id`, README.md, "Assets").

An asset of the registry names its price source: `wallet_asset_identity.price_asset` (migration
`1799577480000-AssetPriceLink`) is the key of a row of `price_source`, or null for an asset without a price source. An
asset that is not in the registry is listed for prices when `price_source` has a row with its key. Two assets of the
registry can so share a row, and `price_asset` there is the asset key `price_source.asset`, not the stored key below.

The price tables name a price by its stored key, the column `asset` there and `price_source.price_asset`. It is the
asset key, except for assets that share a price:

- Bitcoin is stored as `btc`, the key its rows and `portfolio_holding.price_asset` have. `BTC` and `test:BTC` both use
  it: a test coin shows the price of the real coin and is marked `testValue`.
- `WFPS` uses the price of `FPS`, and `DEPS` that of `nDEPS`: the wrapped share is redeemable one to one.

The rows `eur` and `chf` of the price tables belong to the fiat balances and are no asset; `price_source` refuses these
two keys.

## Price sources

`price_source` has one row per listed asset and says where its price comes from (migration
`1799535000000-AssetPrice`):

| Column                                                      | Meaning                                                  |
| ----------------------------------------------------------- | -------------------------------------------------------- |
| `asset`                                                     | the asset key, the primary key                           |
| `test_value`                                                | a test coin without a market value                       |
| `price_asset`                                               | the stored key of its price                              |
| `source`                                                    | `market`, `contract`, or null for an asset without one   |
| `market_id`                                                 | market: the id of the coin at the market data provider   |
| `contract_network`, `contract_address`, `contract_decimals` | contract: where `price()` is and the decimals it answers |
| `quote_asset`                                               | contract: the asset the answer is counted in             |
| `simulated_usd`                                             | the base price of the price simulator                    |

A check requires exactly the columns of the row's `source`. Rows with the same `price_asset` have the same source, which
`test/sync/prices.db-spec.ts` verifies. Only migrations write the table; `wallet_api` and `wallet_sync` may read it.

### Market

One id per asset, that of the main listing at CoinGecko, also when the provider lists a bridged form separately. A coin
that exists only as a bridged form takes the price of one named listing on every network: `USDC.e` that of the bridged
USDC of the Polygon PoS bridge, `USDbC` that of the bridged USD Coin on Base. The ids:

- Coins: `BTC` bitcoin, `ETH` ethereum, `BNB` binancecoin, `POL` polygon-ecosystem-token.
- Stablecoins and gold: `USDC` usd-coin, `USDC.e` bridged-usdc-polygon-pos-bridge, `USDbC` bridged-usd-coin-base,
  `USDT` tether, `EURC` euro-coin, `EURS` stasis-eurs, `ZCHF` frankencoin, `XAUt` tether-gold.
- Wrapped Bitcoin, each an asset of its own: `WBTC` wrapped-bitcoin, `BTCB` binance-bitcoin, `BBTC`
  binance-wrapped-btc, `kBTC` kraken-wrapped-btc.
- Tokens: `1INCH` 1inch, `AAVE` aave, `APE` apecoin, `ARB` arbitrum, `AXS` axie-infinity, `BAT` basic-attention-token,
  `CHZ` chiliz, `COMP` compound-governance-token, `CRV` curve-dao-token, `GMX` gmx, `GRT` the-graph, `LINK` chainlink,
  `MANA` decentraland, `MKR` maker, `ONDO` ondo-finance, `QNT` quant-network, `RPL` rocket-pool, `SAND` the-sandbox,
  `SNX` havven, `SUSHI` sushi, `UNI` uniswap.

Three assets have no source. `dEURO`: the provider has no history of it, and its last price is months old. `DGC` and
`DSC`: the provider lists other coins under these symbols, and none for the contracts DFX lists.

### Contract

The shares have no market listing. Their price is `price()` of the share contract on Ethereum, with 18 decimals:

- `FPS` and `WFPS`: `0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2`, counted in `ZCHF`.
- `nDEPS` and `DEPS`: `0xc71104001A3CCDA1BEf1177d765831Bd1bfE8eE6`, counted in `dEURO`.

**FPS and WFPS.** The job `evm.Ethereum.deuro-frankencoin` of the sync service reads `price()` of FPS, checks it against
the reserve and stores it with the time of its block in `frankencoin_state` ([sync-service.md](sync-service.md), "EVM
networks"). The job `price-contracts` derives the price from that row, without a request of its own:

- `price_contract_quote` gets the exact answer in ZCHF, which the price route gives as `contractPrice`.
- The prices in francs, euros and dollars are **derived**: the answer in ZCHF times the stored market price of one ZCHF in
  that currency. An answer with the source `contract` has only derived prices, and `contractPrice.asset` names the asset
  they were converted from. A currency ZCHF has no current, real market price in stays `null`; without any, the answer is
  `unknown` with the reason `quote_unknown`. One ZCHF is never taken as one franc.
- **A contract without a price.** Without equity or without shares `price()` answers a constant (`1e18` for FPS), which
  is no price; so a price of exactly one ZCHF with equity and shares is a price as any other. With both, the equity
  divided by the shares can still round down to zero, which `frankencoin_state` stores: a stored price that is not a
  positive finite number is no price either. One place decides all of it, the read of the stored state
  (`ContractPriceStore.read`), before anything is written. The run that finds the contract without a price stores
  that in `price_contract_quote` (`price` is null: the contract was read and has none) and deletes the derived rows of
  `price_quote`, in the one transaction under the lock. The price route then answers `unknown` with the reason `no_price`,
  every currency and `contractPrice` null, never zero and never the last price until it grows old; the triggers tell the
  open apps. The points of the chart stay. The next state with equity and shares stores the prices again.
- **A product that is no price.** A derived price that is not a positive finite number, because its two finite factors
  multiply to infinity or to zero, is not stored, and then no derived price of the asset is: the stored ones are deleted
  in the same transaction, and the answer is `unknown` with `quote_unknown` beside the exact answer in ZCHF.
- Its source time is the older of the block and the source time of the market price. Its `syncedAt` is the older of the
  block and the last sync of the market prices it is converted with. The block stands for the contract because that is
  when its answer was true, which is the age a reader wants to know. The time of the read is not stored, and would make
  the answer of a node that hangs behind look fresh. So the price goes `stale` after 15 minutes and `outdated` after 24
  hours when either is no longer read.
- The answer in ZCHF and the prices derived from it are stored in one transaction, under one database lock
  (`ContractPriceStore.accept`), and only while the contract state and the market prices are still the ones the
  derivation read. Two derivations can run at once, the job and a reload or two instances of the sync service, and the
  one that read earlier may end last. Its prices are of a state that is stored no more, and they can have the same source
  time as the newer ones, that of the market price, so the source time alone would not keep them out. It stores nothing;
  the event of what replaced its inputs starts the run that derives from them. Nor is anything stored once the stored
  state is of an earlier block than the answer in `price_contract_quote`.
- The two are accepted or refused together. `frankencoin_state` holds the state of the current block, so an answer with
  the block time of the stored one and another price is a block that took the place of another: it replaces the stored
  answer, and the derived prices with it, in either direction. `price_contract_quote` has no block number; the stored
  state decides which block counts. The same answer again changes nothing there and only renews the derived prices.
- A state is told from another by its block time and its **mark**: its price, its equity and its shares
  (`contractStateMark`). The event of a stored state carries both, and the derivation compares both, so a block that took
  the place of another with the same timestamp is another state also where the timestamp alone would hide it ("Missed
  events").
- The price route reads the listing, the prices and the answer of the contract in one statement
  (`PriceStore.current`), the history its points and the current price in one read snapshot, and the watch of the live
  events its three statements in one as well. So no answer shows the prices of one answer of the contract beside
  another one, whenever the sync service commits.
- The history begins with the first derived price, in every period: no source has an earlier one. After a stop it goes on
  with the next price, and the gap stays.
- WFPS wraps FPS one to one, which its contract guarantees in both directions (README.md, "Exchange of ZCHF, FPS and
  WFPS"), so it has the price of FPS.

`frankencoin_state` is filled only while the family `evm`, the network `Ethereum` and the feature `dEUROFrankencoin` are
on. The price routes do not look at these switches, but without the row there is nothing to answer: where one of them is
off and never was on, FPS and WFPS are `unknown` with the reason `not_synced`. Today `evm` is off on every environment, so
that is their answer wherever a price source is configured.

**nDEPS and DEPS** stay `unknown` with the reason `not_synced`. Two things are missing: of dEURO the sync service stores
the savings rates and `equity()` (`deuro_savings_state`), but neither `price()` of nDEPS nor the number of its shares; and
dEURO has no market price to convert with (above). One dEURO is never taken as one euro.

## Sync jobs

Bitcoin and the other assets have jobs of their own (`src/sync/prices/prices.module.ts`):

| Job                      | Runs                                 | For              | On `/health` |
| ------------------------ | ------------------------------------ | ---------------- | ------------ |
| `price-quotes`           | every 30 s                           | Bitcoin          | yes          |
| `price-history-<period>` | every 10 min                         | Bitcoin          | yes          |
| `price-quotes-assets`    | after each answer for `price-quotes` | the other assets | no           |
| `price-history-assets`   | every 10 min                         | the other assets | no           |
| `price-contracts`        | after each input is stored           | FPS and WFPS     | no           |
| `price-reload`           | after each request of a user         | every asset      | no           |

- `price-quotes` sends one `simple/price` request with the ids of every market source and the three currencies, and
  stores the price of Bitcoin. It fails without a price of Bitcoin, of which a `null` in any currency counts as
  malformed.
- `price-quotes-assets` sends no request. It gets the answer of `price-quotes`, also one without a price of Bitcoin, and
  stores the prices of the other assets: together, and one by one when the database refuses them, so a row that cannot be
  stored stops no other asset. A run in which every write was refused has failed. While it is busy only the newest answer waits. An asset that is missing from the answer, or
  malformed in it, keeps its row, which grows old, and so does a single currency without a price; it is logged and stops
  no other.
- `price-history-<period>` fills the holes of the series of Bitcoin (sync-service.md, "Prices").
- `price-history-assets` does the same for the series of the other assets, one after the other, period by period, within
  the request budget below.
- `price-contracts` derives the price of FPS ("Contract") as soon as a new contract state or new market prices are
  stored. Every 10 minutes it also runs as the safety net. It exists where the market prices have a real source.
- `price-reload` compares what a user asked to reload with the source ("Reload"). Every 60 s it also runs as the safety
  net, which reads the database and asks the source only for a request it finds.
- **Missed events.** Each start of a job by another one names the input it is for: the time of the block with the mark
  of its state, the sync time of the market prices, or the number of the answer. A run that finds a new input without
  the start of exactly that one stores it and logs the defect, whatever started the run: `contract price event missed`
  with the event, `state` or `prices`, also when it then fails to write, and `price answer event missed` for
  `price-quotes-assets`. A contract state of the same block time with another mark is a new input: the safety net logs
  the state of a replacement block it repairs when no event named that state. An event without a mark, which a run sends
  for a stored state of a later block it did not read itself, stands for whatever is stored for its time. An input that a
  newer one replaced before any run found it left nothing behind and is not logged. What the first run after a start finds
  is caught up and not logged. While two instances of the sync service overlap in a rollout, one also logs what the other
  one stored. `price-reload` logs `price reload event missed` for a request it ends although no notification named it; a
  request from before the listener connected is caught up and not logged.

**Before the migrations.** The sync service runs no migration and can start before wallet-api has run
`1799535000000-AssetPrice` and `1799561500000-AssetReload`. It asks the catalog for a column of each (`PriceSchema`:
`price_point.simulated`, `asset_reload.request_id`), with every run until they are there and never after that. Until
then:

- `price-quotes` and `price-history-<period>` keep the prices of Bitcoin as the build before did: the request names
  Bitcoin alone, and no statement names a table or column the migrations add (a point is written without its mark).
- `price-quotes-assets`, `price-history-assets`, `price-contracts`, `price-reload` and `price-simulated-marks` read and
  write nothing. Each logs once `price job waits for the migration of the asset prices` and ends its runs as `partial`,
  which is no success in `sync_job_state`. None of them is part of `/health`.
- The first run after the migrations does its work: no restart is needed.

Each price is stored with its own source time and extends the series of its asset. When a series is asked for again:

| Answer of the source                                  | Bitcoin      | Another asset                                     |
| ----------------------------------------------------- | ------------ | ------------------------------------------------- |
| no points for an empty series or a stale end          | after 10 min | after a day                                       |
| a failed request                                      | after 10 min | after 1 h, then 2 h, 4 h, and every 6 h           |
| no such coin (404, also through the proxy as its 502) | after 10 min | no series of the coin before a restart, one entry |

A job of Bitcoin waits for nothing of another asset but the list of their ids for the common request: neither their
requests, nor their writes, nor their budget. It waits for the list at most a second (`SOURCES_TIMEOUT_MS`). When the read
fails or takes longer, it asks for Bitcoin alone, and the other assets are left out of that run, with a log entry. So
whatever the other assets do, its requests, its state and its health are those of Bitcoin alone. The jobs of the other assets are not part of `/health` (`SyncJob.inHealth`): one coin the
provider has trouble with must not make the sync service unhealthy. A failure of another asset is logged and shows in
the `state` of its routes; the runs of its jobs are in `sync_job_state` and in the metrics like those of every job.

`WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` name Bitcoin. The jobs replace the value of `ids` in the first and the
path segment `/coins/bitcoin/` in the second by the coins they ask for. When one of the two is missing, they ask for
Bitcoin alone.

The quote job always asks for the time of each price: it sets `include_last_updated_at=true`, also when
`WALLET_PRICE_URL` lacks it or sets another value, its name percent-encoded or not. A price without a time is malformed,
that of Bitcoin included. So is one whose time lies before the first block of Bitcoin (3 January 2009) or more than one
hour ahead of the clock; a time less far ahead is taken as now. The time of the request never stands in for a missing
one: it would make an old price look current, and `stale` and `outdated` below would never show.

"Now" is the time the answer was read at: the time of the database's clock at the moment the source answered, read once
with the answer (`SourceRequests.answered`, the statement that notes the answer in `price_source_request`) and handed to
the writer with every price of that answer (`AssetQuotes.readAt`): `price-quotes` for Bitcoin, the same time for the
other assets that `price-quotes-assets` stores later, and `price-reload` for every asset of the one answer its run
shares. A source time ahead of the read time is stored as the read time. So the time a price is stored for follows from
the answer and its read alone: it is the same whenever and however often the answer is written, and in whatever order
two answers are written the one with the newer time is the current price. An asset that waited for its turn does not
replace a price read after it whose source time is newer than that read, and an answer written again leaves no second
tick in `price_tick`. The read time is also the `synced_at` of the rows, and a later write of an earlier read does not
move it back.

- The writer takes the read time as it is and compares it with no clock again. A second cap by the clock of a later
  write would give the prices of one answer different times, and the later of them would count as newer than a real price
  stored in between.
- The clock of the sync service plays no part in it, ahead or behind: every read time is one of the one clock of the
  database, which all instances share.
- Two reads of the same answer that is still ahead of the clock have two read times, so the later one is the newer
  price, with the same value. That is one more tick per read while the source names such a time.

**A price is a positive finite number.** Every place that computes or stores one refuses anything else (`isPrice`): the
parsers of the source, the writer (a whole write or fill with such a value is refused before any statement), the
derivation of a contract ("Contract") and the checks of the tables (`price_quote`, `price_point`, `price_tick` and
`price_contract_quote` refuse zero, a negative number, `Infinity` and `NaN`). The price route treats a stored value that
is none as not stored, and a change whose amount or percent is not finite is answered as `null`, as one of fewer than two
points. An asset with such a result has no known price: never zero, and never `null` beside `known`.

**One point per step.** Every transaction that adds points to a series holds the lock of the series of its asset
(`PRICE_SERIES_ADVISORY_LOCK` with the key of the asset) from before it looks at the series until it commits: the write
of the current price and the fills of the history job and of a reload (`PriceWriter.addPoints`). The lock is a statement
of its own, so the statement after it sees what the holder before committed. Two fills at once, in one instance or two,
leave one point in a step.

**One order for the current price and the newest point.** The current price is ordered by the full time its answer is
stored for; a point has whole seconds. Two answers stored for times within one second meet in one point. That point
takes the price that is written exactly when that price is the current one after the write of `price_quote` in the same
transaction, so the later stored time wins there as well, in whatever order the two are written: the newest point of a
series carries the price of the current quote.

A point of a history is malformed without a positive finite price, or with a time out of the same range, for example one
in seconds instead of milliseconds. Its place would be 1970, and `all` would keep it for good.

- Another asset: malformed points are left out and logged, as long as they are at most a tenth of the answer and the rest
  is in order of time. Otherwise the answer is malformed: nothing of it is stored, and it counts as a failed request.
- Bitcoin: one malformed point makes the whole answer malformed, as for any other malformed entry of it. Only a point
  ahead of the clock is ignored instead; the history never takes one of the current step or a later one.

The range has one lower bound for all assets. When an asset began to trade is not stored; an earlier point within the
range is taken as the source gives it.

`price_tick` keeps every price of Bitcoin, which the receipts read, and the first price of each hour of every other
asset: about 2,600 rows a day for 36 assets. It has no mark for a simulated price and nothing is ever deleted there, so
it takes no simulated price of another asset than Bitcoin.

The `portfolio` job reads only the prices its holdings use (`btc`, `eur`, `chf`), so a price of another asset makes no
account due.

### Request budget

The number of requests depends on the list of assets, never on customers or on calls of a route, except for the reloads,
which have a fixed limit of their own for all customers together.

- Current prices: 2 requests a minute, 2,880 a day, as for Bitcoin alone. While the provider answers, the 60 s cache of
  the pricing proxy passes on at most half of them, 1,440.
- History of the assets other than Bitcoin, failed requests included (`history-budget.ts`): together at most 10 in any
  minute and 360 in a UTC day, whatever they are for. `price_request_day` counts them under one database lock, so a
  restart starts neither limit again, and two instances of the sync service share them.
- The current prices extend every series, so a day without a stop needs almost none. A hole needs more than 10 minutes
  without a new source time; in ten samples over 11 minutes on 2026-12-31 the provider had a new one of all 36 coins in
  every sample, at most 142 s after the one before.
- The 360 are the need of a stop of the sync service for up to two days, which leaves a hole in `1d`, `1w` and `1m`: 36
  assets × 3 currencies × 3 periods = 324, and a tenth of the limit as the margin. A stop of 10 minutes to 2 hours needs
  the 108 of `1d`.
- The first fill of these assets is 36 × 3 currencies × 5 periods = 540 requests. It has no larger limit, so it ends on
  the second UTC day: `1d`, `1w` and `1m` of every asset come first, `1y` and `all` last. Until then the missing series
  are `unknown` with the reason `not_synced`.
- History of Bitcoin: outside this budget, so no other asset can keep a hole of it open. Its jobs run every 10 minutes
  and at a start, and ask for each of its 15 series at most once per run, only while it has a hole: at most 2,160 requests
  a day, reached only while the source fails or lacks points all day.
- The bound of the history is therefore 2,520 requests on any day, the first ones included.
- Reloads of all accounts together, failed requests included: at most 240 in a UTC day on top, of which at most 120 for
  the current prices. They are counted in `price_request_day` under the same lock (`count` has all, `reloads` theirs) and
  take nothing of the 360. They do not wait for the limit of a minute, but count for it, so a history request of the job
  waits instead. One reload costs at most two requests, and none for a URL that any job or instance got an answer of
  within 60 s, the cache of the proxy: a reload within that pause ends as `failed` with `limit` ("Reload").
- `price_source_request` is the record of the requests, one row per URL, named by the SHA-256 of the URL so that the
  table holds no address of the source: when a request to it was last begun and has not ended (`asked_at`), and when one
  was last answered (`answered_at`). Every request of every job notes itself there before it is sent and when it ends:
  `price-quotes`, the history jobs and the reloads, of every instance. A failed request takes its note back, because it
  filled no cache. Only an answer of the source itself is noted as answered; one out of the cache of the proxy is not.
  The table costs two short statements per request and grows by one row per URL: one for the current prices of each
  list of coins, and one per series, 555 with today's list.
- **Cache status of an answer.** The pricing proxy says with the header `X-Cache-Status` where an answer with HTTP 200
  comes from (DFXswiss/pricing-proxy, "Cache TTL"), and `HttpJsonClient` hands it on with every answer:
  - `MISS`, or no header (the source asked directly, the simulator): the source answered this request. Only such an
    answer is read at the time it came.
  - `STALE`: the source failed, and the proxy answered with a copy that may be 15 minutes old. That is no answer of the
    source. It is the failure of the request: nothing is stored, no sync time is renewed, the run of `price-quotes` or
    the fill of the series fails as it does for an error of the source, and a reload ends as `failed` with
    `source_failed`.
  - `HIT`, and any other value: the answer of an earlier request, at most 60 s old. Its prices are stored for the time
    that answer was read at: the time the record holds for the last answer of the source to that URL. So a hit never
    makes a price look newer than the read it comes from, and a price that only hits follow goes `stale` 120 s after
    that read ("Known, stale and unknown"). A reload ends the part it asked for as `failed` with `limit`. The points
    of a history are stored for their own times whenever they are read, so the history jobs take a hit as it is.
  - A `HIT` whose read the record does not hold within the last 60 s: another service filled the cache, or the read
    was never noted. Nobody here knows when that answer was read, and no time is made up for it: a time counted back
    from the clock of each read would differ from read to read, and one price of the source would stay in `price_tick`
    at as many times as it was read, each before the time the source names, where the value of a receipt reads it. Such
    an answer is stored for the time the source itself names (`last_updated_at`), for the current price, the tick and
    the point alike. That time is the same at every read of the answer, by every job and instance and after every
    restart, so one answer of the source leaves at most one tick, and the answer of the source that follows it with
    the same time leaves none beside it. While the time the source names is still ahead of the clock of the database,
    nothing of that asset is stored; the first read after it has come stores it.

    The sync time of such a price is another column, names no price and may differ from read to read. It is a time at
    which the source certainly still named the price: the clock of the database when the request was begun, less the
    60 s of the cache. The proxy answers from its cache for no longer than that and answered after the request was
    begun, so the source gave the cached answer after that time. Where the source names a later time in what is
    written together (the prices of Bitcoin, or those of the other assets of one answer), the newest of those times is
    taken: the source named all of them when it gave the answer. So all prices of one write have one sync time, the
    one the event of that write tells, and a stored sync time never moves back. A price that such hits keep
    confirming therefore stays current, 60 to 90 s old as with a hit of a read this service noted, however long ago
    the source updated it, and it goes `stale` once no read confirms it any more: a stale copy fails the read, so
    120 s after the time the last hit was synced at.

Behind the pricing proxy one sync service that is not restarted sends the provider at most:

| Case                                         | Current prices | History | Reloads | A day | In 30 days |
| -------------------------------------------- | -------------- | ------- | ------- | ----- | ---------- |
| the provider answers, the cache is filled    | 1,440          | 2,520   | 240     | 4,200 | 126,000    |
| the provider fails, the cache stays unfilled | 2,880          | 2,520   | 240     | 5,640 | 169,200    |

`test/sync/prices.spec.ts` computes these bounds from the constants of the code, and runs the history job for days with a
source that always fails: no day has more than 360 requests.

Each request costs one credit of the provider, whatever the number of coins it names. The key of DFX is on the Analyst
plan with 500,000 credits a month for the whole account, which this service shares with the DFX API. On 2026-12-31 the
account had used 506,457 of them, about 20,900 a day, of which this service caused about 1,430: the plan has no room to
spare. The reloads add at most 30 × 240 = 7,200 in 30 days. The assets other than Bitcoin add to that only their history,
as the request for the current prices was there before them:

|                   | Expected                                    | At most           |
| ----------------- | ------------------------------------------- | ----------------- |
| The first 30 days | 540 for the first fill, and holes of a stop | 30 × 360 = 10,800 |
| Any 30 days after | the holes of a stop, 108 to 324 for each    | 30 × 360 = 10,800 |

The proxy fills its fresh cache only with a valid answer. During a failure it answers with an older one or with an error,
and passes on every request. Without the proxy the second row always holds. Each restart adds at most one request for the
current prices and 15 for the history of Bitcoin.

A run of `price-history-assets` that the budget stops leaves out the due series that remain. It writes one log entry with
the limit and the number of assets and series, and its result has the number of series (`leftOut`, the metric
`wallet_sync_job_left_out_series`). After the limit of the minute this job runs again a minute later (`BUDGET_RETRY_MS`);
after that of the day the series wait for the next UTC day, holes and empty series alike.

## Simulator

On `dev` and `stg` without a configured source, the price simulator answers for every asset with a source, those of a
contract included: the waves of Bitcoin around `simulated_usd`, shifted per asset so that the charts differ. EUR and CHF
follow at the ratio of Bitcoin's base prices. It never runs on `prd`.

The rule for simulated prices is that of Bitcoin (sync-service.md, "Price simulator"). They are for display: a chart
shows them with `simulated: true`. The current price of a real asset is withheld, because an amount could be computed
with it. A test coin shows it.

`price_point.simulated` says of every point whether the simulator wrote it. Once an environment changes its source:

- The series of an asset other than Bitcoin is dropped by the next price or the next history job of the new source, and
  the history job fills it anew. Until then it is empty, or still answered as simulated.
- The contract state on `dev` and `stg` comes from the EVM simulator, never from the real chain. So the price of FPS
  derived from it is simulated there too, also with a real market price of ZCHF, and only `prd` has a real one.
- The points of Bitcoin stay, as its own routes have always read them. Such a series holds both kinds: it is answered
  with `simulated: true` and without a change until the simulated points leave its period, in `all` for good.

The build before `price_point.simulated` knows no mark for a point, and may still write points of Bitcoin after the
migration, also a whole series that was empty. No order of the rollout is needed for a right answer:

- The migration marked the points of Bitcoin stored before it where its current price was simulated then.
- That build does mark its current prices. The history route therefore answers `simulated: true` also when the current
  price in the currency is simulated, and without a change unless every point has the mark.
- On the simulator the job `price-simulated-marks` (at the start and every 10 min, not on `/health`) marks the points of
  Bitcoin without a mark whose price is, to the cent, the one the simulator has for their time. The formula of the
  simulator is the same in both builds, so it finds the points of that build and leaves real ones, of a time with a
  source, as they are. Then the change is answered again. `prd` never runs the simulator, so it has no such job, and with
  a real current price and points without a mark its answers are real.

## Live event

A changed answer of the two routes reaches the open app over the live stream `GET /v1/wallet/events` (README.md, "Live
events"), as the event `assets`:

```text
event: assets
data: {"price":["BTC","ETH","test:BTC"],"history":["ETH"]}
```

`price` lists the asset keys whose answer of the price route changed, `history` those whose history changed, in at least
one currency and period. Each key is once in a list, and a list may be empty. The event has no price. The app reads the
routes of the assets it shows, and ignores the other keys. After `ready`, also after a reconnect, it reads all it shows:
that brings everything missed in between.

- **When.** The triggers `asset_event_*` of the migration `1799535000000-AssetPrice` on `price_quote`,
  `price_point` and `price_contract_quote` send
  `NOTIFY wallet_account_changed, 'asset:<price|history>:<asset key>'` in the transaction that stores the change. A price
  with a newer source time also moves the newest point of its series, so both lists name the asset then. A price that is
  only written again, with the next answer of the source, names no asset: `state` stays `known`, and `syncedAt` alone
  moves.
- **When a price is known again.** A write of the same price that is committed only after the price turned `stale` does
  change the answer. The one who writes cannot know that, because the commit may come at any time later. So every write
  that moves the time of the sync also sends `asset:synced:<asset key>[,<asset key>]`, which Postgres hands out after the
  commit. One notification has at most 100 keys, and a write of more assets sends several, so none reaches the 8,000 bytes
  from which Postgres would refuse it together with the write. It goes to no app: each process then reads the stored times and compares every answer with the state it last told the
  apps, and sends the event for those that differ. No delay of a commit can lose the event.
- **When time alone changes an answer.** A price turns `stale` or `unknown`, a currency is left out or a history turns
  `stale` because nothing newer was stored. No write announces that, but the stored times and the limits below say when it
  happens. Each process of wallet-api with an open stream waits for the next such instant (`AssetStateWatch`), reads the
  stored times again and sends the event for exactly the assets whose answer has another state than the one last told. A
  price renewed meanwhile is none of them. It is one timer per process, set to a known instant and not to an interval. A
  read is three statements for all assets, none per account or stream: at an instant, and once after each `asset:synced`,
  so about six times a minute, and about ten more while the state of FPS is read.
  - It runs in wallet-api and not in the sync service: a price grows old exactly when the sync service has stopped or its
    writes fail, and it could not tell then.
  - Nothing is kept, so a restart loses nothing: the instants come from the database, and a client reads all it shows after
    `ready`. While the database does not answer, the read is repeated after 250 ms, then less often up to every 30 s, and
    compares with the state told before. When the first read after the start fails, or prices are stored during it, the
    process cannot know what the apps have read, and names every asset once.
  - The stream sends `ready` without waiting for the first read of the watch, so an app may read an answer before the
    watch knows any. The first read therefore compares with the start of the watch, not with itself: an answer that
    time alone changed between the start and that read, for example a price an app read as `known` that crossed its
    limit meanwhile, is named in an event then.
  - Its reads would also repair a notification that was lost. Every read, whatever started it, compares the rows of each
    asset with the read before. When those of an asset differ and no notification named that asset, nor does within a
    second, it logs `asset price event missed` with the assets, at most ten by name. Neither a notification of another
    asset nor the event that the read itself caused stops that.
  - The limit of this: a notification names the asset, not the write. When a further write of the same asset is announced
    before the read, or within that second, the lost one before it is not logged.
  - While the connection of the listener is lost, the notifications are lost too, so what a read finds in that time is
    logged after its second. It is not logged when the connection is back within that second, nor when only a read after
    that finds it: every app then reads all it shows again.
  - The answer is judged by the function and the clock of the route itself.
  - It holds for the price simulator too.
- **Whom.** Prices are the same for every account, so the event goes to every open stream. The stream has no
  subscription to single assets. Both lists are at most the listed assets: about 700 bytes with all 45, about once a
  minute, for 2,000 open streams (the limit of a process) about 25 kB a second.
- **Cost in the database.** One notification per asset and change of a transaction, whatever the number of accounts and
  streams, and no statement per account or stream. Each process merges those within 100 ms into one event.
- **Session.** The stream needs a session, the two routes do not. A client without a session gets no event.
- **Cache.** Every answer of the two routes is sent with `no-cache`, so the read after an event never gets the former
  price from a cache.
- **Contracts.** The answer of a contract and the prices derived from it are stored by the same job, and both name `FPS` and
  `WFPS`. They follow each new contract state and each new market price of ZCHF without a wait of their own.

### The source and the hard rule

The way from the database to the app is event-based; the way from the provider to the database is a timer. This section is
what point 7 of the hard rule asks for
([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)).

**The source has events.** The market prices come from CoinGecko. Its WebSocket API has a push, the channel
`CGSimplePrice` at `wss://stream.coingecko.com/v1`, and the plan of DFX includes it. Read on 2026-12-31 in its
documentation ([overview](https://docs.coingecko.com/websocket),
[channel](https://docs.coingecko.com/websocket/cgsimpleprice)) and [price list](https://www.coingecko.com/en/api/pricing):

- Basic and higher plans have it; DFX has the Analyst plan (500,000 credits a month), with 10 sockets and 100
  subscriptions per channel and socket.
- A message costs 0.1 credit of the same monthly credits.
- A price comes at best about every 10 s, for actively traded coins, and none while it does not change.
- It takes the ids of the coins and, since 2026-03-25, the currencies.
- It is a beta without a service level agreement.
- It covers neither `FPS`, for which CoinGecko has no price, nor `nDEPS`, whose last price there is about 437 days old.

**The fastest way that remains within the present plan** is the one built: `price-quotes` asks for all coins in one
request every 30 s behind the 60 s cache of the pricing proxy, so a new price takes up to about one and a half minutes to
be stored. From there on the notification and the event `assets` take less than a second. Every 20 s with a cache of 20 s
it would take up to about 40 s, at 4,320 instead of 1,440 requests a day to the provider, and it would still be polling.

**What the push would need:**

- A way for the stream through the pricing proxy, which only answers single requests today: a change in
  DFXswiss/pricing-proxy and in the production copy of its configuration in DFXServer/server.
- A stream client under `src/sync/prices`, with the poll as the safety net of point 6.
- Credits. At one update of every pair every 10 s, the ceiling, it takes:

| Subscribed                                    | Pairs | Credits a day | In 30 days |
| --------------------------------------------- | ----- | ------------- | ---------- |
| 37 assets in three currencies                 | 111   | 95,904        | 2,877,120  |
| 37 assets in USD, Bitcoin also in CHF and EUR | 39    | 33,696        | 1,010,880  |
| Bitcoin in three currencies                   | 3     | 2,592         | 77,760     |

The account is over its monthly credits already ("Request budget"), so the push costs money beyond the plan. It is
not built here. Point 7 applies to this path: before a merge it asks for the source, the evidence and the fastest way that
remains, as this section states them, and for a decision on the gap. The regular poll of the market prices, every 30 s
behind the 60 s cache, is therefore an open point under the rule on events: the paid live access of the provider is the
alternative, and no exception for the timer path is recorded.

## Known, stale and unknown

Every answer has a `state`, and `reason` says why a price is not known:

- `known`: synced within 120 s (market) or 15 min (contract), with a source time of at most 1 hour. The 120 s are
  derived, in one place (`QUOTE_FRESH_MS` in `src/prices/price-periods.ts`), from what the source can deliver: the
  pricing proxy gives an answer of the source at most once in the 60 s of its cache, the read that gets it starts up to
  30 s later (the interval of `price-quotes`), and 30 s are left for that run and its write. A read in between gets the
  cached answer and renews no sync time, so the stored sync time is always the time the source answered at, and a price
  stays `known` from one answer of the source to the next. The Bitcoin routes, the fiat values, the portfolio and the
  conversion of a fiat amount for a send use the same limit, and so does a source without a cache (the simulator).
- `stale`: older than that. The price is still answered.
- `unknown`: every price is `null`, never 0. `reason` is one of:
  - `no_source`: the asset has no price source.
  - `not_synced`: no price is stored yet.
  - `outdated`: the source time is more than 24 hours old. The provider still answers the last price of a coin it no
    longer follows; that is not a current price.
  - `quote_unknown`: the price of a contract is stored, but its quote asset has no current market price to convert it,
    or the converted price is no positive finite number.
  - `no_price`: the contract was read and has no price now: no equity, no shares or a price of zero ("Contract").
  - `simulated`: only a simulated price of a real asset is stored.

## Routes

`:asset` is the asset key. A key that is neither in the registry nor listed for prices answers 404 `AssetNotFound`. The
routes stand under `assets/` because paths are matched without regard to case: `prices/BTC/history` is already the
Bitcoin route. The price and the history need no session, and their answer is the same for every caller; the position
and the reload need the session of their account, whichever way it signed in. Prices are numbers, times are ISO 8601,
the times
of chart points Unix seconds.

### GET /v1/wallet/assets/:asset/price

One answer carries all three currencies:

```json
{
  "asset": "ETH",
  "state": "known",
  "reason": null,
  "source": "market",
  "chf": 2380.4,
  "eur": 2550.9,
  "usd": 2990.1,
  "contractPrice": null,
  "sourceTime": "2026-12-30T16:10:11.000Z",
  "syncedAt": "2026-12-30T16:10:14.000Z",
  "simulated": false,
  "testValue": false
}
```

`source` is `market`, `contract`, or null without a source. `contractPrice` is the stored answer of a contract,
`{ "price": "1311.09", "asset": "ZCHF" }` with an exact decimal string, else null; the prices beside it are derived from
it ("Contract"). A currency without a price is null.
`sourceTime` and `syncedAt` are the oldest of the answered prices, or of those that are `outdated`. Every answer is sent
with `Cache-Control: no-cache`, an error with `no-store`.

### GET /v1/wallet/assets/:asset/price/history?currency=&period=

`currency` is `chf`, `eur` or `usd`; `period` is `1d`, `1w`, `1m`, `1y` or `all`:

```json
{
  "asset": "ETH",
  "currency": "chf",
  "period": "1w",
  "source": "market",
  "testValue": false,
  "state": "known",
  "reason": null,
  "points": [
    { "time": 1798042800, "price": 2310.2 },
    { "time": 1798647331, "price": 2380.4 }
  ],
  "change": { "absolute": 70.2, "percent": 3.04, "from": 1798042800, "to": 1798647331, "wholePeriod": true },
  "simulated": false
}
```

- `points` has at most 120 points, oldest first. It is empty when no history is stored.
- `change` runs from the first to the last stored point of the period; `percent` has 2 decimals. `wholePeriod` is false
  when the history starts later than the period, by more than a fiftieth of it. `change` is null with fewer than two
  points. It is the change of the price, not a profit or loss of the customer.
- `state` and `reason` are those of the history: `unknown` with `no_source` or `not_synced` without points, else `stale`
  or `known`. It is `stale` once its newest point was written longer ago than the limit of the period
  (`PERIOD_FRESH_MS`), or once the source time of the current price is more than 1 hour old, the limit of the price
  route: the history of an asset whose price is `stale` by its source time or `outdated` is never `known`.
- The `1d` chart of an asset with little trade can stay `stale` for up to 24 hours. The current price extends a series
  only up to three steps after its newest point, which is 15 minutes for `1d` (`headWrite`). After a longer pause without
  a new source time the history job asks the source; when the source has no newer point either, it asks for that series
  again a day later (`UNFILLED_RETRY_MS`). The stored points are answered all the while. Asking every 10 minutes, as for
  Bitcoin, would take 432 requests a day for one such asset, more than all have. The longer periods allow a pause of 3 hours
  (`1w`, `1m`) or 3 days (`1y`, `all`).
- `simulated` is true as soon as one stored point of the series, or the current price in `currency`, is simulated.
  `change` is then null unless every point has the mark: the series may hold simulated and real points.
- Every history is sent with `Cache-Control: no-cache`, an error with `no-store`. There is no `Last-Modified`:
  `state` changes with time, without a new point. The `ETag` is that of the whole answer, `state` included, so a 304
  never confirms an answer whose state has changed.
- Errors: 400 `CurrencyInvalid` and 400 `PeriodInvalid`, checked before the asset, and 404 `AssetNotFound`.

### Reload

`POST /v1/wallet/assets/:asset/price/reload?currency=&period=` asks for a fresh comparison of the current price and of
the history of that currency and period with their source, and answers 202 at once. It has no body.
`GET /v1/wallet/assets/:asset/price/reload` answers 200 with the progress of the newest reload of this asset by the
account. Unlike the prices, both need a session, because the request, its progress and its limit belong to the account.
Both give the same answer, with `Cache-Control: no-store`:

```json
{
  "asset": "ETH",
  "currency": "chf",
  "period": "1w",
  "state": "running",
  "reason": null,
  "requestedAt": "2027-01-01T06:10:00.000Z",
  "doneAt": null
}
```

`state` is one of:

- `none`: the account never asked for it. Everything else but `asset` is null.
- `running`: the comparison has not ended.
- `unchanged`: it ended, and the source had nothing new.
- `changed`: it ended, and a current price or a point of the history is new. The event `assets` names the asset as for
  every other new price.
- `failed`: it ended without a whole comparison. Prices stored before stay. `reason` is then one of:
  - `no_source`: nobody can be asked for a price of the asset: it has no source, or the environment has none.
  - `not_synced`: the price comes from a contract whose state was never stored.
  - `source_failed`: the source did not answer, or not with a valid answer, or the stored state of the contract is older
    than 15 minutes.
  - `no_price`: the source has no price of the asset in this currency, or no history of it, or the contract of the
    asset has no price now.
  - `limit`: the price, the history or both were not compared, because the source had no new answer for that part.
    Either the source answered the same thing less than 60 s ago, to any job or instance, which is the time the proxy
    answers from its cache, or the proxy answered from its cache all the same ("What is compared"), or the requests to the
    source for reloads are used up until 00:00 UTC ("Request budget"). The two parts are tried each for itself: the
    other one may have been compared, and what it found new is stored although the reload ends as `failed`. A reload
    never ends as `unchanged` or `changed` from an answer that was read before.
  - `not_stored`: the answer could not be stored.

Errors: 401 `SessionRequired` and `SessionInvalid`, 400 `CurrencyInvalid` and `PeriodInvalid`, 404 `AssetNotFound`, 429
`AssetReloadRateLimited`, and for the `POST` 503 `AssetReloadBusy` with `Retry-After: 1` (also `retryAfter` in the body).

**Password accounts.** Both routes need a session and no key, so a password account (e-mail login) asks for a reload and
follows it exactly as a PRF account does.

**Live event.** With every accepted request and with its end the streams of the account, and of no other, get
`changed` with the kind `assetReload` (README.md, "Live events"). It names no asset and no state: the app reads the
progress again. After `ready` it reads it too, so a lost connection loses nothing.

**Limits.** An account may ask 10 times in 60 seconds and 100 times in 24 hours, over all its assets. A request for the
currency and period its running reload was asked for joins it: it changes nothing and counts for no limit. Another currency
or period takes its place, and the end of the former is not told. The trigger of the table decides all this under an
advisory lock of the account, for every instance of wallet-api together.

**Name of a request.** The trigger gives every accepted request a random ID (`request_id`) that no other request ever
has, and the job finds and ends a request by it. The time alone cannot name one: the time a row had before its account
asked again is free, and where the clock of the database stands or repeats another request gets it. A run that read the
first one would then end the other with its result.

**Locks.** No request waits for another account. The trigger also gives each request a time of its own, by which the
job orders them and judges a missed notification: it reserves a microsecond with a lock it only tries and takes the next
one when that is not free, as the reload of the contract state does. The lock of the account can be held only by another request of the same account, for the
moment of its statement, and its row only by the end of its reload. The request waits at most 200 ms for each
(`lock_timeout`); then it answers 503 `AssetReloadBusy`, and nothing is written. Two such waits stay within the 500 ms of
the endpoint (docs/response-time-rule.md). One request of an account is with the database at a time per instance: a
further one answers the same 503 at once, so an account whose row is locked holds one connection of the pool and not all
of them.

**What is compared.** The route writes a row of `asset_reload` and nothing else (migration
`1799561500000-AssetReload`). Its trigger sends `NOTIFY asset_reload, 'price:<request_id>:<time of the request>'`, which
starts the job `price-reload`:

- A market price: one request for the current prices, the same `price-quotes` sends, and one for the history of the
  series. The reloads of one run share the request for the current prices.
- The pause: a reload sends a request only for a URL of which no answer can be in the cache of the proxy, which would
  answer from it whatever the source says now. That is decided by the record of the requests in the database
  (`price_source_request`, "Request budget"), which every job and every instance of the sync service writes: the reload
  is refused while any of them got an answer of that URL within 60 s, `price-quotes` and the history jobs included, or
  while a request to it is under way. A request that neither ended nor failed holds its URL for 80 s: the 20 s a request
  can take and the 60 s of the cache it may have filled before its process stopped. A regular job never takes the note
  of a request that is under way. The decision and the note are one statement, so of two instances that ask at once one
  sends the request. A reload that falls into the pause is not compared for that part: that part stores nothing, and the
  reload ends as `failed` with the reason `limit`, as one does that the budget of the day has no request left for. The
  other part (the price beside the history, or the history beside the price) is tried all the same, and what it finds
  new is stored. After a failed request the next reload asks again at once.
- The answer decides, not the record. The record only says when a request is worth sending; it cannot prove that an
  answer is new, because a regular job may ask while the reload waits for its budget, a process may stop after the proxy
  filled its cache, and other services use the same proxy. The proxy says where each answer comes from (`X-Cache-Status`,
  "Cache status of an answer"). A reload compares only an answer the source gave to its own request. One out of the
  cache ends that part as `failed` with `limit`, and a stale copy as `failed` with `source_failed`. No answer read before
  stands in for the request, neither that of an earlier reload nor that of `price-quotes`. So `unchanged` always says
  that the source was asked for this reload and had nothing new, and a reload never renews the time by which a route
  judges a price as fresh without an answer of the source.
- What follows for the current prices: `price-quotes` asks for them every 30 s, with the same URL, and behind the 60 s
  cache of the proxy only every second of its reads is answered by the source; the read between them is a hit, which
  notes no answer. So the record holds the time of the last answer of the source, not that of the last read. Within
  60 s of it a reload of a market asset ends as `failed` with `limit`; the price the job stored is then the newest one
  the proxy gives. From 60 s after it the cache is empty, and until the job asks next, a moment later, a reload asks
  itself, gets the answer of the source and is compared; the read of the job that follows is then the hit. The history
  of its series is compared unless a job or a reload got an answer of the source for it within 60 s.
- FPS and WFPS: the market price of ZCHF is compared like that, and their price derived anew from the stored contract
  state, which the EVM jobs keep with every block ("Contract": a derivation stores only while what it read is still
  stored; the reload then reads and derives again, up to three times, and else ends as `not_stored`). A contract
  without a price ends the reload as `failed` with `no_price`, and so does a derivation that stored no price because the
  product in one currency is none, whichever currency the reload asked for. No source has a history of them.
- On the simulator the same runs without a limit of the day and without the pause: it answers in the process and has no
  cache, so nothing is recorded there.

Reloads of the same series share one comparison, and three series are compared at a time. A request ends only when its
comparison is stored. One that a restart or a database error cuts off stays pending and is compared again, by the next
start, connect or run of the safety net.

**Rollout.** The migration adds a table and a column with a default, and changes nothing the former builds write or read.
The former sync service does not know the table: a request made during the overlap waits until the new one connects. The
former wallet-api ignores the kind `assetReload`, whose notification names no other.

**Another part of an asset.** The column `part` of `asset_reload` says what is compared. Today it is `price` alone. The
balances behind the position of an asset can use the same table, limits, channel and live event: a migration allows
another value in the check `asset_reload_part`, a route beside the position writes it, and a job takes the notifications
with its prefix. The job `price-reload` ignores other parts.

### GET /v1/wallet/assets/:asset/position?currency=&period=

What the account of the session holds of one asset over all of its wallets and networks, the price, and the change of
the price over `period`. `currency` and `period` are those of the history:

```json
{
  "asset": "BTC",
  "currency": "chf",
  "state": "synced",
  "decimals": 8,
  "amount": "171000",
  "value": 124,
  "networks": [
    { "network": "Bitcoin", "amount": "150000", "decimals": 8, "value": 108.77, "share": 87.72, "state": "synced" },
    { "network": "Spark", "amount": "21000", "decimals": 8, "value": 15.23, "share": 12.28, "state": "synced" }
  ],
  "price": {
    "state": "known",
    "reason": null,
    "source": "market",
    "price": 72514.31,
    "sourceTime": "2026-12-30T16:10:11.000Z",
    "change": {
      "period": "1w",
      "absolute": 812.1,
      "percent": 1.13,
      "from": 1798042800,
      "to": 1798647331,
      "wholePeriod": true
    }
  },
  "syncedAt": "2026-12-30T16:10:14.000Z",
  "simulated": false,
  "testValue": false
}
```

- **Holdings.** On Bitcoin and Spark the amounts and values are the stored holdings of the portfolio, summed as
  `holdings` of `GET /v1/wallet/portfolio` (README.md, "GET portfolio"), so both show the same; only a value below 1 is
  more exact here. On the six EVM networks they are the stored balances of the account's EVM address ("EVM networks"
  below). `networks` has one entry per network
  that holds the asset, in the order of the registry; the Spark wallet, which Lightning is paid from, is `Spark`. A
  network that is not effective is left out, also of the sum. Test coins and real money are never one position.
- **EVM networks.** The portfolio job counts no balance of an EVM network, so the position reads them itself, from the
  database alone: `evm_balance` of the one address of the account (`evm_account_address`), as the sync service stores
  it for `GET /v1/wallet/evm/:network/account` (docs/evm-foundation.md, section 8). That is every asset that only EVM
  networks hold, among them FPS, WFPS, nDEPS and DEPS. `GET /v1/wallet/portfolio`, its total and its history stay as
  they are and do not count these balances.
  - **Entries.** Each effective EVM network of the asset is one entry as soon as the account has an EVM address, also
    with the amount `"0"`: the state is said per network, and a token without a balance has no stored row. An account
    without an EVM address holds nothing there and has no such entry. The feature `portfolioHistory` is not needed.
  - **`syncing`.** Until the sync service has read the address on a network for the first time, the entry has the
    `amount` null, and so has the whole position. It is never answered as 0.
  - **`stale`.** The stored amount is answered as the last known one while it is not known to be the newest: the
    newest block of the network was not confirmed for 60 s (`EVM_HEAD_STALE_SECONDS`, the limit of a payment) or none
    is stored, a token of the address could not be read (`incomplete_reads`), or a reorg has set the address back below
    the block the balance was read at. These are the marks `complete` of the account route rests on, without the two
    that speak of the history alone: a history that is still loaded and a difference the ledger does not explain yet
    leave a balance current, because a balance is read from the chain and never added up.
  - **Value.** Nothing stores a value of these balances. It is the amount at `price.price`: with 2 decimals from 1
    on, and with up to 12 significant digits below, as the other values. The amounts are whole numbers of up to 78
    digits and are summed digit by digit; a value that is no finite number is null.
  - **Simulated chains.** On every environment but `prd` the EVM networks are simulated and their coins are test
    coins (docs/evm-foundation.md, section 11). The position of such an asset is one of test coins: `testValue` is
    true, and a simulated price is answered and values it. On `prd` the coins are real, `testValue` is false and a
    simulated price values nothing. Where the portfolio counts real money of the same asset, the test coins are left
    out of the position; no asset of the registry is on both today.
- **Waystone** has no stored balance of an account that the position could read, and the portfolio counts none. An
  asset that only Waystone holds stays `unavailable`, and beside another network its coins are not part of the sum.
- **`decimals`** is the unit of `amount`, the most decimals the asset has on any network of the registry. It is a number
  in every state. The entries keep the decimals of their network.
- **`amount`** is `"0"` with no entries when the account holds none. While a network syncs, or the account has a wallet
  that is not computed yet, `amount`, `value` and every `share` are null: never a partial sum. The other networks keep
  their own `amount` and `value`.
- **`value`** is the sum of the values of the networks. It and the value of every network are null while `price.price` is
  null, and until the portfolio job has valued a holding of Bitcoin or Spark. The amounts and shares are answered all
  the same. So a
  simulated price never values real coins; test coins are valued with it. The stored values have 2 decimals. A value
  whose stored one is below 1, of a network or of the whole, is the amount at `price.price` with up to 12 significant
  digits instead. So the value is 0 only for an amount of 0: one worth 0.0004 answers `0.0004`.
- **`share`** is the percentage of the whole amount with 2 decimals. The shares add up to exactly 100: they are rounded
  down, and the hundredths left go to the largest remainders. It is null when the whole amount is 0.
- **`state`** is `syncing`, `stale` or `synced` as in the portfolio, for this asset alone: `syncing` while one of its
  networks is, else `stale` while one is, and also while the portfolio says so of an asset it has no holding of. Or it
  is `unavailable`: no stored balance of the asset is counted. That is so while no network of the asset is effective,
  for an asset of Bitcoin or Spark while the portfolio is off (`portfolioHistory`), for an asset of the EVM networks
  while the family `evm` is off, and while only `Waystone` is effective. Then `amount`, `value` and `syncedAt` are null
  and `networks` is empty; the price is answered.
- **`price`** is the price of the price route in this one currency: `state`, `reason` and `sourceTime` are those of the
  currency, and `price` is null exactly while `state` is `unknown`. `sourceTime` is null while no price is stored or only
  a withheld simulated one. The position has no limit of freshness of its own: a market price is `known` up to the
  120 s of `QUOTE_FRESH_MS` and `stale` beyond them ("Known, stale and unknown"), and a `stale` price still values the
  holdings. While the contract of the asset has no price, the `reason` is `no_price` and `price` and every
  `value` are null, whatever is still stored.
  `change` is that of the history route, with its `period`; it is null with fewer than two
  stored points. It is the change of the price. The answer has no profit, loss or cost basis, because no purchase price
  is stored.
- **`syncedAt`** is up to when all of it is known: that of the portfolio, the time the address was last read on each
  EVM network of the answer, and the earliest of them where the asset has both. It is null before the sync service
  first computed the account or read the address, and for an account without an EVM address in an asset of the EVM
  networks alone.
- **`simulated`** and **`testValue`** are those of the price route, except on a simulated chain ("EVM networks"), where
  the asset is answered as the test coin it is there.
- **When to read it again.** The answer changes with three things, and the live stream (README.md, "Live events") has
  an event for each. No poll is needed.
  - The price: the event `assets` names the asset ("Live event").
  - A balance of an EVM network: `changed` with the kind `chain`. The triggers on `evm_balance` and `evm_address` send
    it to every account that has the address, for a balance that came, changed or went, for the end of the first
    sync, and for a token that cannot be read or can again (docs/evm-foundation.md, section 12).
  - A holding of Bitcoin or Spark: `changed` with the kind `portfolio`.
  - **What has no event of the account.** Two things turn a balance of an EVM network `stale` without changing its
    amount, and neither is told to the account: the newest block of the network is not confirmed for 60 s, because
    then nothing is written; and a reorg sets the address back without taking a transfer of it. The app learns both
    with its next read. Back to `synced`, a block that comes again sends the kind `evmHead` to every stream, a balance
    read again with another amount sends `chain`, and one read again with the same amount sends `chain` only once the
    history of the address is complete. A block that is only confirmed again sends nothing.
- Errors: 401 without a session, then 400 `CurrencyInvalid`, 400 `PeriodInvalid`, and 404 `AssetNotFound` for a key that
  has no entry in the registry. That includes an asset that is only listed for prices: its price and
  history are answered, its position is not. The answer is sent with `Cache-Control: no-store`.
- Nothing of the answer needs a key of the wallet, so a passkey and a password account get the same.

### Bitcoin routes

`GET /v1/wallet/prices`, `GET /v1/wallet/prices/btc/history` and `GET /v1/wallet/prices/btc/value` read the same rows as
the routes above, with limits of their own that do not look at the source time; README.md describes them.

### Response times

Each route has the default maximum of 500 ms for the request and for every statement, and a row in
[response-times.csv](response-times.csv). Statements are bounded by the primary keys: a price reads its source, at most 3
prices and at most one contract answer, a chart its source, one series and the 3 current prices. A position reads both,
the entries of its asset, the portfolio rows of its account where the portfolio counts the asset, and in one statement
the balances of its address on the EVM networks of the asset, at most six rows found by primary keys, all in one
read-only snapshot. A reload reads the source
and the few rows of its account; its lock is held only for the one statement that writes the request. The sync service finds
the newest point of each series by one index lookup, never by a scan of `price_point`.

## Adding an asset

A migration inserts a row into `price_source`. Jobs, simulator and routes read the table; no code names the asset. An
asset without a source gets a row with its key alone. A migration that adds an asset to the registry names the row in
`wallet_asset_identity.price_asset`; `test/sync/prices.db-spec.ts` fails when an asset with a source of its own key names
none.

Code that needs the current price of an asset does not choose one itself: it calls `AssetPriceService.current(asset)`
(`src/prices/asset-price.service.ts`), which answers the state, reason and prices of the price route. Code that computes
an amount for a real asset refuses a price that is not `known`; a simulated one is `unknown` there.
