# Prices, charts and positions of the assets

Every asset of the wallet has one price model: the current price and a price history in CHF, EUR and USD, per asset and
never per network. The same routes answer the price, the chart with its change, and the customer's position for every
asset, Bitcoin included. This is a base feature: it has no feature switch and does not depend on `walletFamilies.evm`.

The rule of [architecture-rule.md](architecture-rule.md) holds: the routes read the database only, and only the sync
service asks a price source or a contract.

## Asset key

The key of a price is the identity of the asset, `wallet_asset_identity.id`: `BTC`, `ETH`, `test:BTC`. The registry
states by migration which entries of `wallet_asset` share an identity (README.md, "The same asset on several networks").
Nothing here compares symbols. Clients treat the key as opaque and compare it exactly, upper and lower case included.

The price tables name an asset by its stored key, the column `asset`. It is the identity itself, with one exception:
Bitcoin is stored as `btc`, the key its existing rows and `portfolio_holding.price_asset` have. The rows `eur` and
`chf` belong to the fiat balances and are no identity.

## Price sources

`price_source` has one row per stored key and says where its price comes from:

```sql
CREATE TABLE "price_source" (
  "price_asset" text PRIMARY KEY,
  "source" text NOT NULL CHECK ("source" IN ('market', 'contract')),
  "market_id" text UNIQUE,          -- market: the id of the coin at the market data provider
  "network_id" text REFERENCES "wallet_network" ("id"),
  "contract_address" text,          -- contract: where price() is read
  "contract_decimals" smallint,     -- contract: decimals of the answer
  "empty_price" numeric,            -- contract: the answer that stands for "no equity", never a price
  "quote_asset" text REFERENCES "price_source" ("price_asset"),  -- contract: the asset the answer is counted in
  "simulated_usd" double precision NOT NULL CHECK ("simulated_usd" > 0)  -- base price of the simulator
);
ALTER TABLE "wallet_asset_identity"
  ADD COLUMN "price_asset" text REFERENCES "price_source" ("price_asset");
```

A check requires exactly the columns of the row's `source`. `quote_asset` names a row of the source `market`, which a
test verifies. Only migrations write the table; `wallet_api` and `wallet_sync` may read it.

- `wallet_asset_identity.price_asset` null means that the asset has no price source. Its price is unknown.
- `test:BTC` points to `btc`: a test coin shows the price of the real coin and is marked `testValue`.
- A wrapped share points to the source of its share, because it is redeemable one to one.

### Market

One id per asset, that of the main listing, also when the provider lists a bridged form separately:

- Coins: `BTC` bitcoin, `ETH` ethereum, `BNB` binancecoin, `POL` polygon-ecosystem-token.
- Stablecoins and gold: `USDC` usd-coin, `USDC.e` bridged-usdc-polygon-pos-bridge, `USDbC` bridged-usd-coin-base,
  `USDT` tether, `EURC` euro-coin, `EURS` stasis-eurs, `ZCHF` frankencoin, `dEURO` decentralized-euro, `XAUt`
  tether-gold.
- Wrapped Bitcoin, each an asset of its own: `WBTC` wrapped-bitcoin, `BTCB` binance-bitcoin, `BBTC`
  binance-wrapped-btc, `kBTC` kraken-wrapped-btc.
- Tokens: `1INCH` 1inch, `AAVE` aave, `APE` apecoin, `ARB` arbitrum, `AXS` axie-infinity, `BAT` basic-attention-token,
  `CHZ` chiliz, `COMP` compound-governance-token, `CRV` curve-dao-token, `GMX` gmx, `GRT` the-graph, `LINK` chainlink,
  `MANA` decentraland, `MKR` maker, `ONDO` ondo-finance, `QNT` quant-network, `RPL` rocket-pool, `SAND` the-sandbox,
  `SNX` havven, `SUSHI` sushi, `UNI` uniswap.

`DGC` and `DSC` have no source: the provider lists other coins under these symbols, and none for the contracts DFX lists.

### Contract

The shares have no market listing. Their price is `price()` of the share contract on Ethereum, with 18 decimals:

- `FPS` and `WFPS`: `0x1bA26788dfDe592fec8bcB0Eaff472a42BE341B2`, counted in `ZCHF`. `WFPS` wraps `FPS` one to one.
- `nDEPS` and `DEPS`: `0xc71104001A3CCDA1BEf1177d765831Bd1bfE8eE6`, counted in `dEURO`. `DEPS` wraps `nDEPS` one to one.

The price in CHF, EUR and USD is the contract's answer times the market price of the quote asset in that currency. One
ZCHF is not taken as one franc and one dEURO not as one euro. Without a usable price of the quote asset the share has no
price in these currencies. Its price in the quote asset is still known and answered (`contractPrice`).

Without equity or shares the contracts answer a constant (`1e18` for `FPS`, `1e14` for `nDEPS`). It is stored in
`empty_price` and treated as no price.

## Tables

- `price_quote`, `price_tick` and `price_point` keep their columns and rows; other assets add rows.
- `price_source` and `wallet_asset_identity.price_asset`, above.
- `price_contract_quote` (`price_asset`, `price` numeric, `source_time`, `synced_at`, `simulated`): the newest answer of
  each contract in its quote asset. Written by the sync service, read by wallet-api.
- `price_request_day` (`day`, `count`): the history requests of each UTC day, for the budget below. Sync service only.

One migration creates all of it, after the migration of `wallet_asset_identity`. It fills `price_source` for the assets
above and `price_asset` for the identities that exist.

## Sync jobs

- `price-quotes`, every 30 s: one `simple/price` request with the ids of every market source and the three currencies.
  It extends each series as for Bitcoin. An asset that is missing from the answer keeps its row, which grows old; it
  does not stop the others.
- `price-history-<period>`, every 10 min: fills holes per asset, currency and period, Bitcoin first, then the assets by
  key. A stale end is asked for only when `price_quote` has a newer source time than the last point, so a coin without
  trades causes no requests. An empty series the source had no points for is asked for again once a day.
- `price-contracts`, every 5 min: one `eth_call` of `price()` per contract through the EVM provider interface of the
  sync service. It starts the series with its first price and adds a point at each read. The history begins there;
  nothing is filled in before it or in a gap.

`WALLET_PRICE_URL` and `WALLET_PRICE_HISTORY_URL` keep their values. The job sets the `ids` of the first; in the second
the path segment `/coins/bitcoin/` stands for the coin asked.

`price_tick` keeps every price of Bitcoin, which the receipts read, and one price per hour of every other asset: about
2,800 rows a day instead of about 160,000.

The `portfolio` job reads only the series of the price assets that a holding uses. A price of an asset nobody holds makes
no account due.

### Request budget

The number of requests depends on the list of assets, never on customers or on calls of a route.

- Current prices: 2 requests per minute to the pricing proxy. Its cache of 60 s passes on at most about one per minute:
  1,440 a day, 43,200 in 30 days. That is the same as for Bitcoin alone; one request may name up to 515 ids.
- History: at most 10 requests per minute and 1,000 per UTC day over all periods. The first fill of 38 market assets is
  38 × 3 currencies × 5 periods = 570 requests, about one hour. After that only holes are asked for.
- Upper bound: 2,440 requests a day, 73,200 in 30 days, and 12 a minute. The smallest paid plan of the provider allows
  100,000 a month and 300 a minute. Other services share the plan; the pricing proxy watches its quota.
- Contracts: 2 calls every 5 minutes, 576 a day.

## Simulator

On `dev` and `stg` without a configured source, the price simulator answers for every row of `price_source`: the waves
of Bitcoin around `simulated_usd`, shifted per asset so that the charts differ. EUR and CHF follow at the ratio of
Bitcoin's base prices. Contract prices are simulated the same way. Never on `prd`.

The rule for simulated prices is that of Bitcoin (sync-service.md, "Price simulator"). They are for display: charts and
values show them with `simulated: true`. The current price of a real asset is withheld, because an amount could be
computed with it. A test coin shows it.

## Known, stale and unknown

Every answer has a `state`, and `reason` says why a price is not known:

- `known`: synced within 60 s (market) or 15 min (contract), with a source time of at most 1 hour.
- `stale`: older than that. The price is still answered.
- `unknown`: every price is `null`, never 0. `reason` is one of:
  - `no_source`: the asset has no price source.
  - `not_synced`: no price is stored yet.
  - `outdated`: the source time is more than 24 hours old. The provider still answers the last price of a coin it no
    longer follows; that is not a current price.
  - `quote_unknown`: the contract answered, but its quote asset has no known price.
  - `simulated`: only a simulated price of a real asset is stored.

The source time of a contract price is the older one of its block and of the quote asset's price.

## Routes

`:asset` is the asset key. A key the registry does not have answers 404 `AssetNotFound`. The routes stand under
`assets/` because paths are matched without regard to case: `prices/BTC/history` is already the existing Bitcoin route.

Prices are numbers, balances decimal strings in the smallest unit. Times are ISO 8601, the times of chart points Unix
seconds.

### GET /v1/wallet/assets/:asset/price

No session. One answer carries all three currencies:

```json
{
  "asset": "FPS",
  "state": "known",
  "reason": null,
  "source": "contract",
  "chf": 1312.4,
  "eur": 1425.2,
  "usd": 1507.8,
  "contractPrice": { "price": "1311.09", "asset": "ZCHF" },
  "sourceTime": "2026-12-30T16:10:11.000Z",
  "syncedAt": "2026-12-30T16:10:14.000Z",
  "simulated": false,
  "testValue": false
}
```

`source` is `market`, `contract` or null without a source. `contractPrice` is null for a market price. A known price is
sent with `Cache-Control: public, max-age=<seconds>`, what is left of its fresh time, any other answer with `no-cache`,
an error with `no-store`.

### GET /v1/wallet/assets/:asset/price/history?currency=&period=

No session. `currency` is `chf`, `eur` or `usd`; `period` is `1d`, `1w`, `1m`, `1y` or `all`:

```json
{
  "asset": "ETH",
  "currency": "chf",
  "period": "1w",
  "state": "known",
  "reason": null,
  "source": "market",
  "points": [
    { "time": 1798042800, "price": 1310.2 },
    { "time": 1798647331, "price": 1363.7 }
  ],
  "change": { "absolute": 53.5, "percent": 4.08, "from": 1798042800, "to": 1798647331, "wholePeriod": true },
  "simulated": false,
  "testValue": false
}
```

- `points` has at most 120 points, oldest first. It is empty when no history is stored.
- `change` runs from the first to the last stored point of the period; `percent` has 2 decimals. `wholePeriod` is false
  when the history starts later than the period, as for a contract price in its first year. `change` is null with fewer
  than two points.
- `state` and `reason` are those of the history: `stale` by the limits of the periods (`PERIOD_FRESH_MS`), `unknown`
  with `no_source` or `not_synced` without points. A simulated history is answered with `simulated: true`.
- Caching follows `GET /v1/wallet/prices/btc/history`.
- Errors: 400 `CurrencyInvalid`, 400 `PeriodInvalid`, checked before the asset.

### GET /v1/wallet/assets/:asset/position?currency=&period=

Needs a session. The balance of the asset over all wallets and networks of the account:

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
    "sourceTime": "2026-12-30T16:10:00.000Z",
    "change": {
      "period": "1w",
      "absolute": 812.1,
      "percent": 1.13,
      "from": 1798042800,
      "to": 1798647331,
      "wholePeriod": true
    }
  },
  "syncedAt": "2026-12-30T16:10:20.000Z",
  "simulated": false,
  "testValue": false
}
```

- The amounts and values are the stored holdings of the portfolio (`portfolio_holding`), summed as in `holdings` of
  `GET /v1/wallet/portfolio`, so both screens show the same figures. `value` is the sum of the values of the networks.
- `state` is `synced`, `stale` or `syncing`. While one network syncs, `amount`, `value` and every `share` are null, never
  a partial sum; the known networks keep their own figures. `value` is null while the price is not known.
- `share` is the percentage of the amount on that network, rounded to 2 decimals so that the shares add up to 100. It is
  null when the amount is 0.
- Bitcoin has the networks `Bitcoin` and `Spark`. Lightning is paid from the Spark wallet and has no balance of its own.
- An account that holds none of the asset has `amount` `"0"` and no networks. When no network of the asset is available
  in the environment, `amount` is null and `state` is `unavailable`.
- Real money and test coins are different assets and never add up.
- `change` is the change of the price, not a profit or loss of the customer: the wallet does not know the purchase
  prices of what was received.
- Errors: 401 without a session, 400 `CurrencyInvalid`, 400 `PeriodInvalid`. `Cache-Control: no-store`.

The route needs no key of the wallet, so accounts with a passkey and accounts with a password get the same answer.

The position is computed by the `portfolio` job, which runs while `portfolioHistory` is on. While it is off, `amount` is
null and `state` is `unavailable`.

### Existing Bitcoin routes

`GET /v1/wallet/prices`, `GET /v1/wallet/prices/btc/history` and `GET /v1/wallet/prices/btc/value` keep their paths,
answers, errors and caching. They read the same rows as the routes above.

### Response times

Each route has the default maximum of 500 ms for the request and for every statement, and a row in
[response-times.csv](response-times.csv). Statements are bounded by the primary keys: a price reads 3 rows, a chart one
series, a position the holdings of one account. The newest point per series is read by one index lookup each, never by a
scan of `price_point`.

## Adding an asset

A migration that lists an asset does three things, in this order:

1. It inserts a row into `price_source`, unless the asset has none or shares one that exists. The assets above have one.
2. It inserts the identity into `wallet_asset_identity` with its `price_asset`, or null without a source.
3. It inserts the entries of `wallet_asset`.

Jobs, simulator and routes read the tables; no code names the asset.

Code that values a balance does not choose a price itself:

- A portfolio source writes its holdings with `priceAsset` from `wallet_asset_identity.price_asset`. The portfolio job
  values them, and null stays an unknown value.
- A route reads a current price through `AssetPriceService.current(asset)` (`src/prices/`), which answers the state,
  reason and prices of the price route. Code that computes an amount for a real asset refuses a price that is not
  `known`; a simulated one is `unknown` there.

## Dependencies on other changes

- `wallet_asset_identity` and the summing of holdings come from pull request #417.
- The job `price-contracts` needs the EVM provider interface of the sync service with `eth_call`, pull request #419.
  Without it `FPS`, `WFPS`, `nDEPS` and `DEPS` are `unknown` with `not_synced`; everything else works.
- The entries of the EVM assets come from the pull requests that follow #419, and their balances exist only with
  `walletFamilies.evm`. An asset without a registry entry answers 404, though its prices are already collected.
