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
`1799500000000-AssetPrice`):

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

- `price-quotes`, every 30 s: one `simple/price` request with the ids of every market source and the three currencies.
  Each price is stored with its own source time and extends the series of its asset. An asset that is missing from the
  answer, or malformed in it, keeps its row, which grows old, and so does a single currency without a price; it is logged
  and stops no other. The job itself fails only without a price of Bitcoin, of which a `null` in any currency counts as
  malformed.
- `price-history-<period>`, every 10 min: fills the holes of each series (sync-service.md, "Prices"), Bitcoin first,
  then the assets by key. The state of the job is that of Bitcoin; the failures of other assets are logged. When a
  series is asked for again:

| Answer of the source                                  | Bitcoin      | Another asset                                     |
| ----------------------------------------------------- | ------------ | ------------------------------------------------- |
| no points for an empty series or a stale end          | after 10 min | after a day                                       |
| a failed request                                      | after 10 min | after 1 h, then 2 h, 4 h, and every 6 h           |
| no such coin (404, also through the proxy as its 502) | after 10 min | no series of the coin before a restart, one entry |

`WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` name Bitcoin. The jobs replace the value of `ids` in the first and the
path segment `/coins/bitcoin/` in the second by the coins they ask for. When one of the two is missing, they ask for
Bitcoin alone.

The quote job always asks for the time of each price: it sets `include_last_updated_at=true`, also when
`WALLET_PRICE_URL` lacks it, and leaves a URL that has it as it is. A price without a time is malformed, that of Bitcoin
included. The time of the request never stands in for it: it would make an old price look current, and `stale` and
`outdated` below would never show.

`price_tick` keeps every price of Bitcoin, which the receipts read, and the first price of each hour of every other
asset: about 2,600 rows a day for 36 assets.

The `portfolio` job reads only the prices its holdings use (`btc`, `eur`, `chf`), so a price of another asset makes no
account due.

### Request budget

The number of requests depends on the list of assets, never on customers or on calls of a route.

- Current prices: 2 requests a minute, 2,880 a day, as for Bitcoin alone. The 60 s cache of the pricing proxy passes on
  at most about half of them.
- History of the assets other than Bitcoin: together at most 10 requests in any minute and 1,000 a UTC day
  (`history-budget.ts`), failed ones included. `price_request_day` counts both, so a restart starts neither again.
- History of Bitcoin: outside this budget, so no other asset can keep a hole of it open. Each of its 15 series is asked
  for at most once in 10 minutes and once more after a restart, and only while it has a hole: at most 2,160 requests a
  day, reached only while the source fails or lacks points all day.
- The bound of the history is therefore 3,160 requests a day. With at most 1,440 requests a day for the current prices
  behind the cache of the proxy, that is 4,600 a day and 138,000 in 30 days at the provider. While the source answers,
  the history needs only the holes of a stop or of a new asset.
- The first fill is 37 market assets × 3 currencies × 5 periods = 555 requests, 540 of them within the budget: about one
  hour.

A run that the budget stops leaves out the due series that remain. It writes one log entry with the limit and the number
of assets and series, and its result has the number of series (`leftOut`, the metric
`wallet_sync_job_left_out_series`). After the limit of the minute the job runs again a minute later; after that of the
day the series wait for the next UTC day.

## Simulator

On `dev` and `stg` without a configured source, the price simulator answers for every asset with a source, those of a
contract included: the waves of Bitcoin around `simulated_usd`, shifted per asset so that the charts differ. EUR and CHF
follow at the ratio of Bitcoin's base prices. It never runs on `prd`.

The rule for simulated prices is that of Bitcoin (sync-service.md, "Price simulator"). They are for display: a chart
shows them with `simulated: true`. The current price of a real asset is withheld, because an amount could be computed
with it. A test coin shows it.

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

`:asset` is the asset key. A key that is neither in the registry nor listed for prices answers 404 `AssetNotFound`. The
routes stand under `assets/` because paths are matched without regard to case: `prices/BTC/history` is already the
Bitcoin route. The two price routes need no session, and their answer is the same for every caller; the position needs
the session of its account, whichever way it signed in. Prices are numbers, times are ISO 8601, the times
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
`sourceTime` and `syncedAt` are the oldest of the answered prices, or of those that are `outdated`. A known price is sent
with `Cache-Control: public, max-age=<seconds>`, what is left of its fresh time, any other answer with `no-cache`, an
error with `no-store`.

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
- `simulated` follows the stored current price.
- A known history is sent with `Cache-Control: public, max-age=<seconds>`, what is left of the shorter of the two limits,
  any other with `no-cache`. `Last-Modified` is the write time of the newest point.
- Errors: 400 `CurrencyInvalid` and 400 `PeriodInvalid`, checked before the asset, and 404 `AssetNotFound`.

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

- **Holdings.** The amounts and values are the stored holdings of the portfolio, summed as `holdings` of
  `GET /v1/wallet/portfolio` (README.md, "GET portfolio"), so both show the same; only a value below 1 is more exact
  here. `networks` has one entry per network
  that holds the asset, in the order of the registry; the Spark wallet, which Lightning is paid from, is `Spark`. A
  network that is not effective is left out, also of the sum. Test coins and real money are never one position.
- **`decimals`** is the unit of `amount`, the most decimals the asset has on any network of the registry. It is a number
  in every state. The entries keep the decimals of their network.
- **`amount`** is `"0"` with no entries when the account holds none. While a network syncs, or the account has a wallet
  that is not computed yet, `amount`, `value` and every `share` are null: never a partial sum. The other networks keep
  their own `amount` and `value`.
- **`value`** is the sum of the values of the networks. It and the value of every network are null while `price.price` is
  null, and until the portfolio job has valued the holding. The amounts and shares are answered all the same. So a
  simulated price never values real coins; test coins are valued with it. The stored values have 2 decimals. A value
  whose stored one is below 1, of a network or of the whole, is the amount at `price.price` with up to 12 significant
  digits instead. So the value is 0 only for an amount of 0: one worth 0.0004 answers `0.0004`.
- **`share`** is the percentage of the whole amount with 2 decimals. The shares add up to exactly 100: they are rounded
  down, and the hundredths left go to the largest remainders. It is null when the whole amount is 0.
- **`state`** is `syncing`, `stale` or `synced` as in the portfolio, for this asset alone, or `unavailable`: the
  portfolio counts no balance of the asset. That is so while no network of the asset is effective, while the portfolio is off
  (`portfolioHistory`), and while only networks of the family `evm` or `Waystone` are effective, whose balances the
  portfolio does not count. Then `amount`, `value` and `syncedAt` are null and `networks` is empty; the price is answered.
- **`price`** is the price of the price route in this one currency: `state`, `reason` and `sourceTime` are those of the
  currency, and `price` is null exactly while `state` is `unknown`. `sourceTime` is null while no price is stored or only
  a withheld simulated one. `change` is that of the history route, with its `period`; it is null with fewer than two
  stored points. It is the change of the price. The answer has no profit, loss or cost basis, because no purchase price
  is stored.
- **`syncedAt`** is that of the portfolio: null before the sync service first computed the account.
- **`simulated`** and **`testValue`** are those of the price route.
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
the entries of its asset and the portfolio rows of its account, in one read-only snapshot. The sync service finds
the newest point of each series by one index lookup, never by a scan of `price_point`.

## Adding an asset

A migration inserts a row into `price_source`. Jobs, simulator and routes read the table; no code names the asset. An
asset without a source gets a row with its key alone. A migration that adds an asset to the registry names the row in
`wallet_asset_identity.price_asset`; `test/sync/prices.db-spec.ts` fails when an asset with a source of its own key names
none.

Code that needs the current price of an asset does not choose one itself: it calls `AssetPriceService.current(asset)`
(`src/prices/asset-price.service.ts`), which answers the state, reason and prices of the price route. Code that computes
an amount for a real asset refuses a price that is not `known`; a simulated one is `unknown` there.
