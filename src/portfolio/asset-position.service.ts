import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { parseEnvironment } from '../config/environment';
import { WalletFeatures } from '../config/wallet-features';
import { WalletNetworks, assetNetwork, networkFamily } from '../config/wallet-networks';
import { readSnapshot } from '../database/read-snapshot';
import { EVM_HEAD_STALE_SECONDS, isEvmSimulated } from '../evm/evm-networks';
import { AssetPriceService } from '../prices/asset-price.service';
import { parseCurrency, parsePeriod } from '../prices/price-history';
import { PriceStore } from '../prices/price.store';
import type { AssetPositionDto, AssetPositionNetworkDto } from './asset-position.dto';
import { AssetPositionStore, EvmPositionRow } from './asset-position.store';
import { holdingsByAsset } from './portfolio-holdings';
import type { PortfolioState } from './portfolio-model';
import { PortfolioService, StoredPortfolio } from './portfolio.service';
import { HoldingAsset, PortfolioHoldingRow, PortfolioStore } from './portfolio.store';

type Held = Pick<AssetPositionDto, 'state' | 'amount' | 'value' | 'networks' | 'syncedAt'>;

/** A holding that is a part of the position: it names the asset. */
type Part = PortfolioHoldingRow & { asset: HoldingAsset };

const UNAVAILABLE: Held = { state: 'unavailable', amount: null, value: null, networks: [], syncedAt: null };

/** The source of a part read from `evm_balance`; the portfolio job stores none of this source. */
const EVM_SOURCE = 'evm';

const RANK: Readonly<Record<PortfolioState, number>> = { synced: 0, stale: 1, syncing: 2 };

/** The state of a whole whose parts have these two: `syncing` before `stale` before `synced`. */
const worse = (a: PortfolioState, b: PortfolioState): PortfolioState => (RANK[a] >= RANK[b] ? a : b);

/**
 * The position of the session's account in one asset (docs/asset-prices.md, "GET .../position"): its stored holdings of
 * the asset, summed as the portfolio sums them, with the share of each network, the price and its change over a period.
 * The holdings of Bitcoin and Spark are those of the portfolio; those of the EVM networks are the stored balances of
 * the account's EVM address, which the portfolio does not count. Everything is read from the database in one snapshot.
 * What is not known is null with its state, never 0 and never a partial sum.
 */
@Injectable()
export class AssetPositionService {
  /** The EVM networks of this environment are simulated: their coins are test coins (`isEvmSimulated`). */
  private readonly simulatedEvm: boolean;

  constructor(
    private readonly dataSource: DataSource,
    private readonly portfolio: PortfolioService,
    private readonly features: WalletFeatures,
    private readonly networks: WalletNetworks,
    config: ConfigService,
  ) {
    this.simulatedEvm = isEvmSimulated(parseEnvironment(config.get('ENVIRONMENT')));
  }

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
      const store = new PortfolioStore(db);
      const entries = await store.entries(asset);
      if (entries.length === 0) {
        // Listed for prices, but no asset of this wallet; or no asset at all.
        throw walletError(404, 'AssetNotFound');
      }
      const decimals = Math.max(...entries.map((entry) => entry.decimals));
      const counted = entries.some(({ assetId }) => this.kept(assetId));
      const onEvm = entries.map(({ assetId }) => assetId).filter((assetId) => this.onEvm(assetId));
      // On a simulated chain the coins are test coins. They are a position of their own, valued as test coins, and
      // never one with real money: beside a holding the portfolio counts they are left out.
      const testCoins = this.simulatedEvm && onEvm.length > 0 && !counted;
      const evm = !this.simulatedEvm || testCoins ? onEvm : [];
      const prices = new AssetPriceService(new PriceStore(db));
      const price = await prices.current(asset, now, currency, testCoins);
      const history = await prices.history(asset, currency, period, now);
      let held = UNAVAILABLE;
      if (counted || evm.length > 0) {
        const stored = counted ? await this.portfolio.stored(store, walletAccountId, currency, now) : null;
        const balances = await new AssetPositionStore(db).evmBalances(walletAccountId, evm);
        held = this.held({ asset, decimals, stored, balances, price: price[currency], now });
      }
      return {
        asset,
        currency,
        state: held.state,
        decimals,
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
   * Whether the balance of a registry entry is part of the portfolio and answered from it: the portfolio job runs, the
   * network is effective, and the job counts its family, which it does not for `evm` (read here, `onEvm`) and for
   * Waystone, a network without a family and without a stored balance. Without this an asset it leaves out would be
   * answered as an amount of 0.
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
   * Whether the balance of a registry entry is read from `evm_balance`: its network is one of the family `evm` and
   * effective, so the family is on and the sync service reads its addresses. The portfolio job is not needed for it.
   */
  private onEvm(assetId: string): boolean {
    const network = assetNetwork(assetId);
    return network !== undefined && networkFamily(network) === 'evm' && this.networks.isEffective(network);
  }

  /**
   * The balance of one EVM entry as a part of the position. Before the address was first read on the network it is not
   * known (`syncing`). It is the last known one (`stale`) while the newest block of the network was not confirmed for
   * `EVM_HEAD_STALE_SECONDS`, as for a payment, or the balances of the address are not those of its last read
   * (`EvmPositionRow.unread`). Nothing stores a value of it: it is the balance at the answered `price`.
   */
  private evmPart(asset: string, decimals: number, row: EvmPositionRow, price: number | null, now: number): Part {
    let state: PortfolioState = 'synced';
    if (row.amount === null) {
      state = 'syncing';
    } else if (row.unread || row.headMs === null || now - row.headMs > EVM_HEAD_STALE_SECONDS * 1000) {
      state = 'stale';
    }
    return {
      assetId: row.assetId,
      source: EVM_SOURCE,
      state,
      balance: row.amount,
      decimals: row.decimals,
      testValue: this.simulatedEvm,
      value: balanceValue(row.amount, row.decimals, price),
      // Only what the sum reads: the key, the unit and the place of the network.
      asset: { id: asset, symbol: '', name: '', decimals, sortOrder: 0, networkSortOrder: row.sortOrder },
    };
  }

  /**
   * What the account holds of `asset`: the holdings of the portfolio (`stored`, null when the portfolio counts no entry
   * of the asset) and the balances of the EVM networks. The values of the portfolio are stored with the holdings, small
   * ones computed (`positionValue`); without an answered `price` every value is withheld, so a simulated price never
   * values real coins.
   */
  private held(input: {
    asset: string;
    decimals: number;
    stored: StoredPortfolio | null;
    balances: readonly EvmPositionRow[];
    price: number | null;
    now: number;
  }): Held {
    const { asset, stored, balances, price } = input;
    const counted = (stored?.holdings ?? [])
      .filter((row): row is Part => row.asset?.id === asset)
      .filter((row) => this.networks.answersAsset(row.assetId));
    const onEvm = balances.map((row) => this.evmPart(asset, input.decimals, row, price, input.now));
    const rows = [...counted, ...onEvm].sort((a, b) => a.asset.networkSortOrder - b.asset.networkSortOrder);
    // Up to when all of it is known: the earliest of the portfolio and of the address on each EVM network.
    const times = [
      ...(stored?.syncedAt ? [Date.parse(stored.syncedAt)] : []),
      ...balances.flatMap((row) => (row.syncedMs === null ? [] : [row.syncedMs])),
    ];
    const syncedAt = times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
    // What the portfolio says of an asset it has no holding of: a wallet it has not computed yet may hold it.
    const notHeld = stored !== null && counted.length === 0 ? stored.notHeld : 'synced';
    if (rows.length === 0) {
      const known = notHeld !== 'syncing';
      const value = known && price !== null ? 0 : null;
      return { state: notHeld, amount: known ? '0' : null, value, networks: [], syncedAt };
    }
    // All rows are of one asset, so they are one holding.
    const [sum] = holdingsByAsset(rows);
    const state = worse(sum.state, notHeld);
    const amount = state === 'syncing' ? null : sum.balance;
    const shares = amount === null ? null : sharesOf(rows.map((row) => scaled(row, sum.decimals)));
    return {
      state,
      amount,
      value: amount === null ? null : positionValue(sum.value, amount, sum.decimals, price),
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

/**
 * The value of a balance nothing stores a value of, in the form of a stored one: the balance, in its smallest unit, at
 * `price`, rounded to 2 decimals. `positionValue` answers it from 1 on and computes a smaller one more exactly. The
 * amount itself is never a floating point number; only its value is, which a price makes one anyway. Null while the
 * balance or the price is not known, and for a value that is no finite number.
 */
export function balanceValue(balance: string | null, decimals: number, price: number | null): number | null {
  if (balance === null || price === null) {
    return null;
  }
  const value = Math.round((Number(balance) / 10 ** decimals) * price * 100) / 100;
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
