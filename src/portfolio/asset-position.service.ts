import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { WalletNetworks, assetNetwork, networkFamily } from '../config/wallet-networks';
import { readSnapshot } from '../database/read-snapshot';
import { AssetPriceService } from '../prices/asset-price.service';
import { parseCurrency, parsePeriod } from '../prices/price-history';
import { PriceStore } from '../prices/price.store';
import type { AssetPositionDto, AssetPositionNetworkDto } from './asset-position.dto';
import { holdingsByAsset } from './portfolio-holdings';
import { PortfolioService, StoredPortfolio } from './portfolio.service';
import { HoldingAsset, PortfolioHoldingRow, PortfolioStore } from './portfolio.store';

type Held = Pick<AssetPositionDto, 'state' | 'amount' | 'value' | 'networks' | 'syncedAt'>;

const UNAVAILABLE: Held = { state: 'unavailable', amount: null, value: null, networks: [], syncedAt: null };

/**
 * The position of the session's account in one asset (docs/asset-prices.md, "GET .../position"): its stored holdings of
 * the asset, summed as the portfolio sums them, with the share of each network, the price and its change over a period.
 * Everything is read from the database in one snapshot. What is not known is null with its state, never 0 and never a
 * partial sum.
 */
@Injectable()
export class AssetPositionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly portfolio: PortfolioService,
    private readonly features: WalletFeatures,
    private readonly networks: WalletNetworks,
  ) {}

  /** 400 `CurrencyInvalid`, then 400 `PeriodInvalid`, then 404 `AssetNotFound` for a key without a registry entry. */
  async position(
    walletAccountId: string,
    asset: string,
    rawCurrency: unknown,
    rawPeriod: unknown,
    now: number = Date.now(),
  ): Promise<AssetPositionDto> {
    const currency = parseCurrency(rawCurrency);
    const period = parsePeriod(rawPeriod);
    return readSnapshot(this.dataSource, async (db) => {
      const prices = new AssetPriceService(new PriceStore(db));
      const price = await prices.current(asset, now, currency);
      const store = new PortfolioStore(db);
      const entries = await store.entries(asset);
      if (entries.length === 0) {
        // Listed for prices, but no asset of this wallet.
        throw walletError(404, 'AssetNotFound');
      }
      const history = await prices.history(asset, currency, period, now);
      const held = entries.some(({ assetId }) => this.kept(assetId))
        ? this.held(asset, await this.portfolio.stored(store, walletAccountId, currency, now), price[currency])
        : UNAVAILABLE;
      return {
        asset,
        currency,
        state: held.state,
        decimals: Math.max(...entries.map(({ decimals }) => decimals)),
        amount: held.amount,
        value: held.value,
        networks: held.networks,
        price: {
          state: price.state,
          reason: price.reason,
          source: price.source,
          price: price[currency],
          sourceTime: price.sourceTime,
          change: history.change && { period, ...history.change },
        },
        syncedAt: held.syncedAt,
        simulated: price.simulated,
        testValue: price.testValue,
      };
    });
  }

  /**
   * Whether the balance of a registry entry is part of the portfolio and answered here: the portfolio job runs, the
   * network is effective, and the job counts its family, which it does not for `evm` (`evm_balance` is not read) and for
   * Waystone, a network without a family. Without this an asset it leaves out would be answered as an amount of 0.
   */
  private kept(assetId: string): boolean {
    const network = assetNetwork(assetId);
    const family = network && networkFamily(network);
    return (
      this.features.isEnabled('portfolioHistory') &&
      family !== undefined &&
      family !== 'evm' &&
      this.networks.answersAsset(assetId)
    );
  }

  /**
   * What the account holds of `asset`. The values are stored with the holdings, small ones computed (`positionValue`);
   * without an answered `price` they are withheld, so a simulated price never values real coins.
   */
  private held(asset: string, stored: StoredPortfolio, price: number | null): Held {
    const rows = stored.holdings
      .filter((row): row is PortfolioHoldingRow & { asset: HoldingAsset } => row.asset?.id === asset)
      .filter((row) => this.networks.answersAsset(row.assetId))
      .sort((a, b) => a.asset.networkSortOrder - b.asset.networkSortOrder);
    const { syncedAt } = stored;
    if (rows.length === 0) {
      const known = stored.notHeld !== 'syncing';
      const value = known && price !== null ? 0 : null;
      return { state: stored.notHeld, amount: known ? '0' : null, value, networks: [], syncedAt };
    }
    // All rows are of one asset, so they are one holding.
    const [sum] = holdingsByAsset(rows);
    const shares = sum.balance === null ? null : sharesOf(rows.map((row) => scaled(row, sum.decimals)));
    return {
      state: sum.state,
      amount: sum.balance,
      value: positionValue(sum.value, sum.balance, sum.decimals, price),
      networks: rows.map((row, index): AssetPositionNetworkDto => ({
        // The stored asset id is the key of a registry entry, `<network id>:<symbol>`.
        network: row.assetId.split(':', 1)[0],
        amount: row.balance,
        decimals: row.decimals,
        value: positionValue(row.value, row.balance, row.decimals, price),
        share: shares && shares[index],
        state: row.state,
      })),
      syncedAt,
    };
  }
}

/**
 * The answered value of `balance`, in its smallest unit. The stored value has 2 decimals, which are too few below 1: a
 * holding worth less than half a cent would be 0. There it is the balance at the answered price, with 12 significant
 * digits as the change of the price, so only a balance of 0 has the value 0. Null while the balance, the stored value or
 * the price is not known, whatever the reason: also while the contract of the asset has no price (`no_price`).
 */
export function positionValue(
  stored: number | null,
  balance: string | null,
  decimals: number,
  price: number | null,
): number | null {
  if (stored === null || balance === null || price === null) {
    return null;
  }
  const value = stored >= 1 ? stored : Number(((Number(balance) / 10 ** decimals) * price).toPrecision(12));
  // A value that is no finite number is not known: JSON would turn it into null beside a known price.
  return Number.isFinite(value) ? value : null;
}

/** The known balance of a holding in the unit of `decimals`, which is the most any of them has. */
const scaled = (row: PortfolioHoldingRow, decimals: number): bigint =>
  BigInt(row.balance as string) * 10n ** BigInt(decimals - row.decimals);

/**
 * The share of each amount in percent with 2 decimals, adding up to exactly 100: each is rounded down, and the
 * hundredths left go to the largest remainders, the earlier one first. Null when the amounts are all 0.
 */
export function sharesOf(amounts: readonly bigint[]): number[] | null {
  const total = amounts.reduce((sum, amount) => sum + amount, 0n);
  if (total === 0n) {
    return null;
  }
  const hundredths = amounts.map((amount) => (amount * 10_000n) / total);
  const remainder = (index: number) => (amounts[index] * 10_000n) % total;
  const left = Number(10_000n - hundredths.reduce((sum, share) => sum + share, 0n));
  const largest = amounts
    .map((_amount, index) => index)
    .sort((a, b) => Number(remainder(b) > remainder(a)) - Number(remainder(a) > remainder(b)))
    .slice(0, left);
  return hundredths.map((share, index) => (Number(share) + (largest.includes(index) ? 1 : 0)) / 100);
}
