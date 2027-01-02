// The stored portfolio series: their states, resolutions, and limits. Shared by the endpoints (which read the
// `portfolio_*` tables) and the sync service (which writes them); it imports only the price periods and the shared SQL of
// the Waystone wallet, so both sides can use it.
import { PRICE_CURRENCIES, PRICE_PERIODS, PriceCurrency, PricePeriod } from '../prices/price-periods';
import { waystoneWalletPartsSql } from '../waystone/waystone-portfolio';

/**
 * The state of a holding, of an account, and of an answer:
 * - `synced`: every wallet of the holding is synced and the sync service is current;
 * - `syncing`: the initial synchronization of at least one wallet is not finished; its balance and value are unknown;
 * - `stale`: the data is known but the sync service is behind (no recent run, the chain index behind its node or not
 *   confirmed within the last minute, a confirmed transaction without its block time, or a wallet computed before that
 *   is being synced again, whose last computed data is kept).
 */
export const PORTFOLIO_STATES = ['synced', 'syncing', 'stale'] as const;
export type PortfolioState = (typeof PORTFOLIO_STATES)[number];

/** The currencies of the values: one column each (`value_chf`, `value_eur`, `value_usd`). */
export const PORTFOLIO_CURRENCIES = PRICE_CURRENCIES;
export type PortfolioCurrency = PriceCurrency;

/** The chart periods; each is a resolution of `portfolio_point` and `portfolio_total_point`. */
export const PORTFOLIO_PERIODS = PRICE_PERIODS;
export type PortfolioPeriod = PricePeriod;

/** Most points a stored series of one period holds, the current point included. */
export const MAX_PORTFOLIO_POINTS = 120;

/**
 * Seconds between two stored points of a fixed period: 96 points a day, 84 a week, 90 a month (30 days), 91 or 92 a
 * year (365 days), each plus the current point. `all` has a step of its own per account (`periodTimes` of the sync job).
 */
export const PORTFOLIO_STEP_SECONDS: Readonly<Record<Exclude<PortfolioPeriod, 'all'>, number>> = Object.freeze({
  '1d': 15 * 60,
  '1w': 2 * 60 * 60,
  '1m': 8 * 60 * 60,
  '1y': 4 * 24 * 60 * 60,
});

/** The smallest step of `all`; it doubles until the whole history fits into the stored points. */
export const ALL_MIN_STEP_SECONDS = 24 * 60 * 60;

/**
 * An account counts as `stale` once the sync service has not looked at it for this long. The portfolio job runs every
 * 30 s by default; four missed runs are allowed for a backlog after a restart.
 */
export const PORTFOLIO_STALE_AFTER_MS = 2 * 60 * 1000;

/**
 * The holdings a total counts, so that a total never adds test coins to real money: the holdings that are no test
 * value (Bitcoin mainnet, the fiat balances) while the account has one, and the holdings of test networks
 * (`BitcoinMutinynet`, `Waystone`, and `BitcoinTestnet4` and `BitcoinRegtest` on `loc`) only while it has nothing else.
 */
export function countedHoldings<T extends { testValue: boolean }>(holdings: readonly T[]): readonly T[] {
  const real = holdings.filter((holding) => !holding.testValue);
  return real.length > 0 ? real : holdings;
}

/** Whether a total of these holdings is a test value: it counts test-network holdings only (`countedHoldings`). */
export function totalIsTestValue(holdings: readonly { testValue: boolean }[]): boolean {
  return holdings.length > 0 && holdings.every((holding) => holding.testValue);
}

/** SQL: whether the holding `h` of `portfolio_holding` counts toward the total of its account (`countedHoldings`). */
export const COUNTED_HOLDING_SQL = `(NOT h."test_value" OR NOT EXISTS (
  SELECT 1 FROM "portfolio_holding" r WHERE r."wallet_account_id" = h."wallet_account_id" AND NOT r."test_value"))`;

/** The source of the on-chain balances that the sync service keeps (descriptors and watched addresses). */
export const CHAIN_SOURCE = 'chain';

/** The source of the balance of the account's Spark wallet (Lightning), which the sync service keeps. */
export const SPARK_SOURCE = 'spark';

/** The asset of the Spark wallet in the registry: BTC on the network `Spark`. */
export const SPARK_PORTFOLIO_ASSET = 'Spark:BTC';

/** The source of the balance of the account's live address on the Waystone test network, which the sync service scans. */
export const WAYSTONE_SOURCE = 'waystone';

/** The coin of Waystone in the registry, a form of the asset `test:BTC`. */
export const WAYSTONE_PORTFOLIO_ASSET = 'Waystone:BTC';

/** The wallets a portfolio takes in besides those of the Bitcoin chain, the same for wallet-api and the sync service. */
export type PortfolioWallets = {
  /** The fiat balances of the linked DFX account: while the features `fiatBalances` and `dfxHistory` are on. */
  fiat: boolean;
  /** The account's Spark wallet: while the spark family is on. */
  spark: boolean;
  /** The account's live address of Waystone: while the network `Waystone` is effective. */
  waystone: boolean;
};

/** `md5('')`: the key of an account without any wallet. */
export const EMPTY_WALLETS_KEY = 'd41d8cd98f00b204e9800998ecf8427e';

/**
 * SQL: the wallets of the accounts `filter` selects (`= $1`, or `IS NOT NULL` for all), one text part per wallet: a
 * registered descriptor, or a requested address with the time of its first request (an expired request that starts
 * again is a new wallet). With `fiat` (the fiat balances are part of the portfolio: the features `fiatBalances` and
 * `dfxHistory` are on), the `active` DFX link of the account is a wallet as well, with the time it was linked (a new
 * link is a new wallet). The sync service stores the md5 of an account's parts (`wallets_key`) with the series it
 * computed; an endpoint that finds other parts knows that a wallet is not in the stored data yet. With `spark` (the
 * spark family is on, `walletFamilies.spark`), the account's Spark wallet is a wallet as well once the sync service
 * keeps its state (`spark_wallet_state`). With `waystone` (the network `Waystone` is effective), the live address of the
 * account on that test network is a wallet as well; another address of the account is a new wallet.
 */
export const walletPartsSql = (filter: string, { fiat, spark, waystone }: PortfolioWallets): string => `
  SELECT d."wallet_account_id" AS "account", concat_ws(',', 'd', d."blockchain", d."id") AS "part"
  FROM "btc_wallet_descriptor" d WHERE d."wallet_account_id" ${filter}
  UNION ALL
  SELECT r."wallet_account_id" AS "account",
    concat_ws(',', 'r', r."blockchain", r."address", extract(epoch FROM r."first_requested_at")) AS "part"
  FROM "btc_address_request" r WHERE r."wallet_account_id" ${filter}${
    fiat
      ? `
  UNION ALL
  SELECT l."wallet_account_id" AS "account", concat_ws(',', 'f', extract(epoch FROM l."linked_at")) AS "part"
  FROM "dfx_link" l WHERE l."state" = 'active' AND l."wallet_account_id" ${filter}`
      : ''
  }${
    spark
      ? `
  UNION ALL
  SELECT k."wallet_account_id" AS "account", 'k' AS "part"
  FROM "spark_wallet_state" k WHERE k."wallet_account_id" ${filter}`
      : ''
  }${
    waystone
      ? `
  UNION ALL${waystoneWalletPartsSql(filter)}`
      : ''
  }`;

/**
 * SQL: the md5 of the wallet parts of the account `$1`, in one order; `EMPTY_WALLETS_KEY` without a wallet. `wallets` as
 * in {@link walletPartsSql}.
 */
export const walletsKeySql = (wallets: PortfolioWallets): string =>
  `SELECT md5(coalesce(string_agg(p."part", '|' ORDER BY p."part"), '')) AS "key"
  FROM (${walletPartsSql('= $1', wallets)}) p`;

export function isPortfolioPeriod(value: unknown): value is PortfolioPeriod {
  return typeof value === 'string' && (PORTFOLIO_PERIODS as readonly string[]).includes(value);
}

/** The stored value column of a currency. */
export const valueColumn = (currency: PortfolioCurrency): string => `value_${currency}`;
