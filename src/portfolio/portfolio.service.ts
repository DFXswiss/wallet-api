import { Injectable } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import { WalletFamilies } from '../config/wallet-families';
import { WalletFeatures } from '../config/wallet-features';
import { WalletNetworks } from '../config/wallet-networks';
import { priceFreshness } from '../prices/price-freshness';
import { parseCurrency, parsePeriod } from '../prices/price-history';
import { PERIOD_FRESH_MS, QUOTE_FRESH_MS } from '../prices/price-periods';
import {
  EMPTY_WALLETS_KEY,
  PORTFOLIO_STALE_AFTER_MS,
  PortfolioCurrency,
  PortfolioPeriod,
  PortfolioState,
  countedHoldings,
  totalIsTestValue,
} from './portfolio-model';
import { PortfolioAccountRow, PortfolioHoldingRow, PortfolioStore } from './portfolio.store';

export type PortfolioAsset = {
  /** The key of the asset registry, `<network id>:<symbol>`, or `fiat:EUR` and `fiat:CHF` of the source `fiat`. */
  assetId: string;
  /**
   * Where the balance comes from: `chain` (the wallets synced from the chain) or `fiat` (the EUR and CHF balances of
   * the linked DFX account, assets `fiat:EUR` and `fiat:CHF`, while the fiat balances are part of the portfolio).
   */
  source: string;
  /** In the asset's smallest unit (satoshis for BTC, cents for fiat), a decimal string; null while not known. */
  balance: string | null;
  /** Rounded to 2 decimals; null while the balance or the price is not known. */
  value: number | null;
  state: PortfolioState;
  /** A test network: valued with the price of the main asset, as `balance-history` does. */
  testValue: boolean;
};

type Header = {
  currency: PortfolioCurrency;
  state: PortfolioState;
  /**
   * When the sync service last found the stored portfolio current (ISO): its last look at the account, or, while an
   * asset is stale, the computation of the stored values (or the last confirmation of a chain tip that was behind
   * then, or the last sync of fiat balances that were stale then, whichever is earlier); null before it first computed
   * the account.
   */
  syncedAt: string | null;
  /** When the sync service wrote the prices (ISO). */
  pricesSyncedAt: string;
  /** True once the prices are older than their limit; the values are still answered. */
  pricesStale: boolean;
  /**
   * True when the total (and the points of the history) are values of test networks: the account holds nothing but
   * assets of test networks (`totalIsTestValue`). Each asset carries its own `testValue`.
   */
  testValue: boolean;
};

export type PortfolioView = Header & {
  /**
   * The total value of the holdings it counts (`countedHoldings`: mainnet and the fiat balances, the test networks only
   * when the account holds nothing else); null while a wallet syncs or a counted value is not known.
   */
  total: number | null;
  assets: PortfolioAsset[];
};

export type PortfolioHistoryView = Header & {
  period: PortfolioPeriod;
  /** At most 120 points, oldest first; a value is null while it is not known. */
  points: { time: number; value: number | null }[];
};

/**
 * The total of the holdings still answered while a holding of a network that is not effective is left out: the sum of
 * the values `countedHoldings` counts, rounded to 2 decimals, null while one of them is not known. The stored total
 * would include the left-out holding.
 */
function visibleTotal(holdings: readonly PortfolioHoldingRow[]): number | null {
  let sum = 0;
  for (const holding of countedHoldings(holdings)) {
    if (holding.value === null) {
      return null;
    }
    sum += holding.value;
  }
  return Math.round(sum * 100) / 100;
}

type Stored = {
  state: PortfolioState;
  syncedAt: string | null;
  holdings: PortfolioHoldingRow[];
  account: PortfolioAccountRow | undefined;
  /** No wallet at all: an empty portfolio. */
  empty: boolean;
};

/**
 * The portfolio routes: the pre-computed total value of the session's account and its history, answered from the
 * `portfolio_*` tables in one read-only snapshot. The sync service computes them (docs/sync-service.md, "Portfolio");
 * this service reaches nothing but the database and computes no series. A value that is not known is null with its
 * state, never 0.
 */
@Injectable()
export class PortfolioService {
  constructor(
    private readonly store: PortfolioStore,
    private readonly features: WalletFeatures,
    private readonly families: WalletFamilies,
    // Required: the network policy decides which holdings are answered (README.md, "Wallet networks").
    private readonly networks: WalletNetworks,
  ) {}

  /**
   * Whether a holding is answered (`WalletNetworks.answersAsset`): not when its asset belongs to a network that is not
   * effective. The Spark wallet (`Spark:BTC`) holds one balance for Spark transfers and Lightning, so it stays while
   * either is effective.
   */
  private answered(assetId: string): boolean {
    return this.networks.answersAsset(assetId);
  }

  /**
   * Whether the account's Spark wallet (Lightning) is part of the portfolio: while the spark family is on, as the sync
   * service reads it (src/sync/portfolio/portfolio.module.ts).
   */
  private spark(): boolean {
    return this.families.isEnabled('spark');
  }

  /**
   * Whether the fiat balances of the linked DFX account are part of the portfolio: while the features `fiatBalances`
   * and `dfxHistory` are on, as the sync service reads them (src/sync/portfolio/portfolio.module.ts).
   */
  private fiat(): boolean {
    return this.features.isEnabled('fiatBalances') && this.features.isEnabled('dfxHistory');
  }

  /** 400 `CurrencyInvalid`; 503 `PricesNotSynced` while the current price of the currency is not stored. */
  async portfolio(walletAccountId: string, rawCurrency: unknown, now: number = Date.now()): Promise<PortfolioView> {
    const currency = parseCurrency(rawCurrency);
    return this.store.snapshot(async (store) => {
      const pricesSyncedAt = await store.quoteSyncedAt(currency);
      if (!pricesSyncedAt) {
        throw walletError(503, 'PricesNotSynced');
      }
      const stored = await this.stored(store, walletAccountId, currency, now);
      const prices = priceFreshness(pricesSyncedAt, QUOTE_FRESH_MS, now);
      // Only the holdings of networks that are effective (README.md, "Wallet networks"); the fiat balances are of no
      // network and stay.
      const holdings = stored.holdings.filter((holding) => this.answered(holding.assetId));
      const hidden = holdings.length !== stored.holdings.length;
      // An account without any wallet holds nothing; an account whose stored row is missing syncs.
      let total: number | null = 0;
      if (!stored.empty) {
        if (stored.state === 'syncing') {
          total = null;
        } else {
          total = hidden ? visibleTotal(holdings) : (stored.account as PortfolioAccountRow).total;
        }
      }
      return {
        currency,
        state: stored.state,
        syncedAt: stored.syncedAt,
        pricesSyncedAt: prices.syncedAt,
        pricesStale: prices.stale,
        testValue: totalIsTestValue(holdings),
        total,
        assets: holdings.map((holding) => ({
          assetId: holding.assetId,
          source: holding.source,
          balance: holding.balance,
          value: holding.value,
          state: holding.state,
          testValue: holding.testValue,
        })),
      };
    });
  }

  /**
   * 400 `CurrencyInvalid`, then 400 `PeriodInvalid`; 503 `PricesNotSynced` while the price series of the currency and
   * period is not stored.
   */
  async history(
    walletAccountId: string,
    rawCurrency: unknown,
    rawPeriod: unknown,
    now: number = Date.now(),
  ): Promise<PortfolioHistoryView> {
    const currency = parseCurrency(rawCurrency);
    const period = parsePeriod(rawPeriod);
    return this.store.snapshot(async (store) => {
      const pricesSyncedAt = await store.seriesSyncedAt(currency, period);
      if (!pricesSyncedAt) {
        throw walletError(503, 'PricesNotSynced');
      }
      const stored = await this.stored(store, walletAccountId, currency, now);
      const prices = priceFreshness(pricesSyncedAt, PERIOD_FRESH_MS[period], now);
      const points = stored.account ? await store.totalPoints(walletAccountId, currency, period) : [];
      const holdings = stored.holdings.filter((holding) => this.answered(holding.assetId));
      // The sync service stores one total per point over every held asset; while the account holds an asset of a
      // network that is not effective, no point can be told apart from that asset's value here, so every value is
      // withheld (null), never answered with it. The times stay, so the chart keeps its axis.
      const withheld = holdings.length !== stored.holdings.length;
      return {
        currency,
        period,
        state: stored.state,
        syncedAt: stored.syncedAt,
        pricesSyncedAt: prices.syncedAt,
        pricesStale: prices.stale,
        testValue: totalIsTestValue(holdings),
        // While a wallet syncs, no point is a confirmed value: the stored ones leave that wallet out.
        points:
          stored.state === 'syncing' || withheld ? points.map((point) => ({ time: point.time, value: null })) : points,
      };
    });
  }

  /**
   * The stored portfolio of the account and its state: `syncing` while the account's wallets differ from those the
   * sync service computed from (then every holding is answered `syncing` with balance and value null) or a holding
   * syncs; `stale` while the sync service has not looked at the account within `PORTFOLIO_STALE_AFTER_MS` (then
   * every `synced` holding is answered `stale` as well) or a holding is stale; `synced` otherwise, also for an account
   * without any wallet.
   */
  private async stored(
    store: PortfolioStore,
    walletAccountId: string,
    currency: PortfolioCurrency,
    now: number,
  ): Promise<Stored> {
    const walletsKey = await store.walletsKey(walletAccountId, this.fiat(), this.spark());
    const account = await store.account(walletAccountId, currency);
    if (!account) {
      const empty = walletsKey === EMPTY_WALLETS_KEY;
      return { state: empty ? 'synced' : 'syncing', syncedAt: null, holdings: [], account, empty };
    }
    let holdings = await store.holdings(walletAccountId, currency);
    // While a stored asset is stale (a wallet synced again, or data not complete), looking at the account confirms
    // nothing: the stored values are those of the last computation, current up to its time, or up to the last
    // confirmation of a chain tip that was behind then, or the last sync of fiat balances that were stale then. Taken
    // from the stored states, so a wallet added or removed meanwhile does not move it.
    const staleHolding = holdings.some((holding) => holding.state === 'stale');
    const syncedAt = staleHolding ? account.syncedAt : account.checkedAt;
    const walletsChanged = account.walletsKey !== walletsKey;
    if (walletsChanged) {
      // A wallet was added or removed since the stored data was computed: no stored balance is known to be the
      // balance of the account's wallets now, so every asset syncs until the sync service has computed it again.
      holdings = holdings.map((holding): PortfolioHoldingRow => ({
        ...holding,
        state: 'syncing',
        balance: null,
        value: null,
      }));
    }
    if (now - account.checkedAt.getTime() > PORTFOLIO_STALE_AFTER_MS) {
      // The sync service has not looked at the account in time: no asset is known to be current.
      holdings = holdings.map((holding): PortfolioHoldingRow =>
        holding.state === 'synced' ? { ...holding, state: 'stale' } : holding,
      );
    }
    let state: PortfolioState = 'synced';
    // Changed wallets sync also when the stored portfolio has no holding at all (its stored total of 0 leaves them out).
    if (walletsChanged || holdings.some((holding) => holding.state === 'syncing')) {
      state = 'syncing';
    } else if (now - account.checkedAt.getTime() > PORTFOLIO_STALE_AFTER_MS || staleHolding) {
      state = 'stale';
    }
    return { state, syncedAt: syncedAt.toISOString(), holdings, account, empty: false };
  }
}
