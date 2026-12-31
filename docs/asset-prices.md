# Prices and charts of the assets

Every asset listed for prices has one price model: the current price and a price history in CHF, EUR and USD, per asset
and never per network. The same routes answer the price and the chart with its change for every asset, Bitcoin included.
This is a base feature: it has no feature switch and does not depend on `walletFamilies.evm`.

The rule of [architecture-rule.md](architecture-rule.md) holds: the routes read the database only, and only the sync
service asks a price source.

## Asset key

The key of an asset is a text such as `BTC`, `ETH` or `test:BTC`. Clients treat it as opaque and compare it exactly,
upper and lower case included. An asset is listed for prices when `price_source` has a row with its key.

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
| `empty_price`                                               | contract: the answer without equity, never a price       |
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

The sync service reads no contract: `price_contract_quote`, the newest answer of each contract in its quote asset, is
empty, and these assets answer `unknown` with the reason `not_synced` and the source `contract`. One ZCHF is never taken
as one franc and one dEURO never as one euro. Without equity or shares the contracts answer a constant, `empty_price`
(`1e18` for `FPS`, `1e14` for `nDEPS`), which is no price.

## Sync jobs

Bitcoin and the other assets have jobs of their own (`src/sync/prices/prices.module.ts`):

| Job                      | Runs                                 | For              | On `/health` |
| ------------------------ | ------------------------------------ | ---------------- | ------------ |
| `price-quotes`           | every 30 s                           | Bitcoin          | yes          |
| `price-history-<period>` | every 10 min                         | Bitcoin          | yes          |
| `price-quotes-assets`    | after each answer for `price-quotes` | the other assets | no           |
| `price-history-assets`   | every 10 min                         | the other assets | no           |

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

Each price is stored with its own source time and extends the series of its asset. When a series is asked for again:

| Answer of the source                                  | Bitcoin      | Another asset                                     |
| ----------------------------------------------------- | ------------ | ------------------------------------------------- |
| no points for an empty series or a stale end          | after 10 min | after a day                                       |
| a failed request                                      | after 10 min | after 1 h, then 2 h, 4 h, and every 6 h           |
| no such coin (404, also through the proxy as its 502) | after 10 min | no series of the coin before a restart, one entry |

A job of Bitcoin waits for nothing of another asset but the list of their ids for the common request: neither their
requests, nor their writes, nor their budget. It waits for the list at most a second (`SOURCES_TIMEOUT_MS`). When the read
fails or takes longer, it asks for Bitcoin alone, and the other assets are left out of that run, with a log entry. So whatever the other assets do, its requests, its state and its health are
those of Bitcoin alone. The jobs of the other assets are not part of `/health` (`SyncJob.inHealth`): one coin the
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

The number of requests depends on the list of assets, never on customers or on calls of a route.

- Current prices: 2 requests a minute, 2,880 a day, as for Bitcoin alone. While the provider answers, the 60 s cache of
  the pricing proxy passes on at most half of them, 1,440.
- History of the assets other than Bitcoin: together at most 10 requests in any minute and 1,000 a UTC day
  (`history-budget.ts`), failed ones included. `price_request_day` counts both under one database lock, so a restart
  starts neither again, and two instances of the sync service share them.
- History of Bitcoin: outside this budget, so no other asset can keep a hole of it open. Its jobs run every 10 minutes
  and at a start, and ask for each of its 15 series at most once per run, only while it has a hole: at most 2,160 requests
  a day, reached only while the source fails or lacks points all day.
- The bound of the history is therefore 3,160 requests a day. While the source answers, the history needs only the holes
  of a stop or of a new asset.
- The first fill is 37 market assets × 3 currencies × 5 periods = 555 requests, 540 of them within the budget: about one
  hour.

Behind the pricing proxy one sync service that is not restarted sends the provider at most:

| Case                                         | Current prices | History | A day | In 30 days |
| -------------------------------------------- | -------------- | ------- | ----- | ---------- |
| the provider answers, the cache is filled    | 1,440          | 3,160   | 4,600 | 138,000    |
| the provider fails, the cache stays unfilled | 2,880          | 3,160   | 6,040 | 181,200    |

The proxy fills its fresh cache only with a valid answer. During a failure it answers with an older one or with an error,
and passes on every request. Without the proxy the second row always holds. Each restart adds at most one request for the
current prices and 15 for the history of Bitcoin.

A run of `price-history-assets` that the budget stops leaves out the due series that remain. It writes one log entry with
the limit and the number of assets and series, and its result has the number of series (`leftOut`, the metric
`wallet_sync_job_left_out_series`). After the limit of the minute this job runs again a minute later (`BUDGET_RETRY_MS`);
after that of the day the series wait for the next UTC day.

## Simulator

On `dev` and `stg` without a configured source, the price simulator answers for every asset with a source, those of a
contract included: the waves of Bitcoin around `simulated_usd`, shifted per asset so that the charts differ. EUR and CHF
follow at the ratio of Bitcoin's base prices. It never runs on `prd`.

The rule for simulated prices is that of Bitcoin (sync-service.md, "Price simulator"). They are for display: a chart
shows them with `simulated: true`. The current price of a real asset is withheld, because an amount could be computed
with it. A test coin shows it.

`price_point.simulated` says of every point whether the simulator wrote it. Once an environment changes its source:

- The series of an asset other than Bitcoin is dropped by the next price or the next history job of the new source, and
  the history job fills it anew. Until then it is empty, or still answered as simulated. An asset with a contract as its
  source has no real reader yet, so its simulated points stay, marked.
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

A stored price reaches the open app over the live stream `GET /v1/wallet/events` (README.md, "Live events"), as the event
`assets`:

```text
event: assets
data: {"price":["BTC","ETH","test:BTC"],"history":["ETH"]}
```

`price` lists the asset keys whose answer of the price route changed, `history` those whose history changed, in at least
one currency and period. Each key is once in a list, and a list may be empty. The event has no price. The app reads the
routes of the assets it shows, and ignores the other keys. After `ready`, also after a reconnect, it reads all it shows:
that brings everything missed in between.

- **When.** The triggers `asset_event_*` of the migration `1799535000000-AssetPrice` on `price_quote` and `price_point` send
  `NOTIFY wallet_account_changed, 'asset:<price|history>:<asset key>'` in the transaction that stores the change. A price
  with a newer source time also moves the newest point of its series, so both lists name the asset then. A price that is
  only written again sends nothing, unless the former write is more than a minute old: then its `state` may change. When
  time alone makes a price `stale`, nothing is stored and nothing is sent; the answer has the times to tell it.
- **Whom.** Prices are the same for every account, so the event goes to every open stream. The stream has no
  subscription to single assets. Both lists are at most the listed assets: about 700 bytes with all 45, about once a
  minute, for 2,000 open streams (the limit of a process) about 25 kB a second.
- **Cost in the database.** One notification per asset and change of a transaction, whatever the number of accounts and
  streams, and no statement per account or stream. Each process merges those within 100 ms into one event.
- **Session.** The stream needs a session, the two routes do not. A client without a session gets no event.
- **Cache.** Every answer of the two routes is sent with `no-cache`, so the read after an event never gets the former
  price from a cache.
- **Contracts.** Nothing writes `price_contract_quote` yet, so it has no trigger. The change that fills it brings one, also
  for the assets whose price in francs, euros or dollars follows from it.

### The source

The way from the database to the app is event-based; the way from the provider to the database is not. The current prices
come from the REST API of CoinGecko, which `price-quotes` asks every 30 s through the pricing proxy with its cache of
60 s. A new price of the provider can therefore take about one and a half minutes to be stored.

CoinGecko has a push: the channel `CGSimplePrice` of its WebSocket API
([overview](https://docs.coingecko.com/websocket), [channel](https://docs.coingecko.com/websocket/cgsimpleprice), read on
2026-12-31). It sends the prices of coins by the same ids, in chosen currencies, with the time of each price. By that
documentation:

- It needs a paid plan, Basic or higher, and takes 0.1 credit per message.
- One socket carries 100 subscriptions per channel; a Basic plan has 5 sockets, a higher one 10.
- An update comes at best about every 10 seconds, for large and actively traded coins.
- It is a beta and excluded from the service level agreement.

This service does not use it. That is a gap under point 7 of the hard rule in
[CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based).

## Known, stale and unknown

Every answer has a `state`, and `reason` says why a price is not known:

- `known`: synced within 60 s (market) or 15 min (contract), with a source time of at most 1 hour.
- `stale`: older than that. The price is still answered.
- `unknown`: every price is `null`, never 0. `reason` is one of:
  - `no_source`: the asset has no price source.
  - `not_synced`: no price is stored yet.
  - `outdated`: the source time is more than 24 hours old. The provider still answers the last price of a coin it no
    longer follows; that is not a current price.
  - `quote_unknown`: the price of a contract is stored, but none of it in CHF, EUR or USD.
  - `simulated`: only a simulated price of a real asset is stored.

## Routes

`:asset` is the asset key. A key that is not listed answers 404 `AssetNotFound`. The routes stand under `assets/` because
paths are matched without regard to case: `prices/BTC/history` is already the Bitcoin route. They need no session; the
answer is the same for every caller, whichever way an account signs in. Prices are numbers, times are ISO 8601, the times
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
`{ "price": "1311.09", "asset": "ZCHF" }` with an exact decimal string, else null. A currency without a price is null.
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
  Bitcoin, would take 432 of the 1,000 requests a day for one such asset. The longer periods allow a pause of 3 hours
  (`1w`, `1m`) or 3 days (`1y`, `all`).
- `simulated` is true as soon as one stored point of the series, or the current price in `currency`, is simulated.
  `change` is then null unless every point has the mark: the series may hold simulated and real points.
- Every history is sent with `Cache-Control: no-cache`, an error with `no-store`. There is no `Last-Modified`:
  `state` changes with time, without a new point. The `ETag` is that of the whole answer, `state` included, so a 304
  never confirms an answer whose state has changed.
- Errors: 400 `CurrencyInvalid` and 400 `PeriodInvalid`, checked before the asset, and 404 `AssetNotFound`.

### Bitcoin routes

`GET /v1/wallet/prices`, `GET /v1/wallet/prices/btc/history` and `GET /v1/wallet/prices/btc/value` read the same rows as
the routes above, with limits of their own that do not look at the source time; README.md describes them.

### Response times

Each route has the default maximum of 500 ms for the request and for every statement, and a row in
[response-times.csv](response-times.csv). Statements are bounded by the primary keys: a price reads its source, at most 3
prices and at most one contract answer, a chart its source, one series and the 3 current prices. The sync service finds
the newest point of each series by one index lookup, never by a scan of `price_point`.

## Adding an asset

A migration inserts a row into `price_source`. Jobs, simulator and routes read the table; no code names the asset. An
asset without a source gets a row with its key alone.

Code that needs the current price of an asset does not choose one itself: it calls `AssetPriceService.current(asset)`
(`src/prices/asset-price.service.ts`), which answers the state, reason and prices of the price route. Code that computes
an amount for a real asset refuses a price that is not `known`; a simulated one is `unknown` there.
