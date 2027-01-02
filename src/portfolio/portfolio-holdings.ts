import { PortfolioState } from './portfolio-model';
import type { HoldingAsset, PortfolioHoldingRow } from './portfolio.store';

/** One stored holding as answered: the balance of one asset on one network, or of one fiat currency. */
export type PortfolioAsset = {
  /** The key of the asset registry, `<network id>:<symbol>`, or `fiat:EUR` and `fiat:CHF` of the source `fiat`. */
  assetId: string;
  /**
   * Where the balance comes from: `chain` (the wallets synced from the chain), `spark` (the account's Spark wallet),
   * `waystone` (the account's live address on the Waystone test network) or `fiat` (the EUR and CHF balances of the
   * linked DFX account, assets `fiat:EUR` and `fiat:CHF`, while the fiat balances are part of the portfolio).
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

/** One asset of the account, summed over all of its networks (README.md, "GET portfolio"). */
export type PortfolioHolding = {
  /**
   * Opaque key of the holding: an asset of the registry, `fiat:EUR` or `fiat:CHF`, or the key of `ownAsset`. It can
   * differ from the `asset` the registry states for a part; only `parts` names the entries.
   */
  asset: string;
  symbol: string;
  name: string;
  /** The unit of `balance`: the most decimals the asset has on any of its networks. */
  decimals: number;
  /** The sum of the parts in the unit of `decimals`, a decimal string; null while a part syncs. */
  balance: string | null;
  /** The sum of the values of the parts, rounded to 2 decimals; null while a part syncs or its value is not known. */
  value: number | null;
  state: PortfolioState;
  testValue: boolean;
  /** The entries of `assets` that are summed here. */
  parts: PortfolioAsset[];
};

const FIAT_NAMES: Readonly<Record<string, string>> = { 'fiat:EUR': 'Euro', 'fiat:CHF': 'Swiss Franc' };

/** The sum of the values, rounded to 2 decimals; null while one of them is not known. */
export function sumValues(values: readonly (number | null)[]): number | null {
  let sum = 0;
  for (const value of values) {
    if (value === null) {
      return null;
    }
    sum += value;
  }
  return Math.round(sum * 100) / 100;
}

/** The answered fields of a stored holding. */
export function portfolioAsset(row: PortfolioHoldingRow): PortfolioAsset {
  return {
    assetId: row.assetId,
    source: row.source,
    balance: row.balance,
    value: row.value,
    state: row.state,
    testValue: row.testValue,
  };
}

/**
 * The asset of a holding the registry states none for: itself, after every asset of the registry. That is each fiat
 * balance, which is no entry of the registry. A coin without an asset would be shown on its own as well, never added to
 * another one because of its symbol. Its key names a test value as the registry does (`test:`), so the same id is never
 * one holding of test coins and real money.
 */
function ownAsset(row: PortfolioHoldingRow): HoldingAsset {
  const symbol = row.assetId.slice(row.assetId.indexOf(':') + 1);
  return {
    id: row.testValue ? `test:${row.assetId}` : row.assetId,
    symbol,
    name: FIAT_NAMES[row.assetId] ?? symbol,
    decimals: row.decimals,
    sortOrder: Number.MAX_SAFE_INTEGER,
    networkSortOrder: 0,
  };
}

/** The sum of the balances in the unit of `decimals`, in whole numbers; null while one of them is not known. */
function sumBalances(rows: readonly PortfolioHoldingRow[], decimals: number): string | null {
  let sum = 0n;
  for (const row of rows) {
    if (row.balance === null) {
      return null;
    }
    // Only ever scaled up (`decimals` is the most any part has), so no digit is lost.
    sum += BigInt(row.balance) * 10n ** BigInt(decimals - row.decimals);
  }
  return sum.toString();
}

function sumState(rows: readonly PortfolioHoldingRow[]): PortfolioState {
  if (rows.some((row) => row.state === 'syncing')) {
    return 'syncing';
  }
  return rows.some((row) => row.state === 'stale') ? 'stale' : 'synced';
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The stored holdings summed by asset, in display order: the order of the registry, then what the registry states no
 * asset for, such as the fiat balances. The registry may give two assets the same place (`sort_order` is not unique), so
 * the key of the asset decides between them, and the entry and its source between two parts: the same rows always give
 * the same order.
 *
 * Every row is a part of exactly one holding. A holding with a part that is not known has no balance or value, never a
 * partial sum; while a part syncs it has neither, whatever the parts carry. The rows carry their asset
 * (`PortfolioStore.holdings`), so nothing here compares symbols; neither the store nor `ownAsset` gives a test value and
 * real money the same asset.
 */
export function holdingsByAsset(rows: readonly PortfolioHoldingRow[]): PortfolioHolding[] {
  const groups = new Map<string, { asset: HoldingAsset; rows: { row: PortfolioHoldingRow; order: number }[] }>();
  for (const row of rows) {
    const asset = row.asset ?? ownAsset(row);
    const group = groups.get(asset.id) ?? { asset, rows: [] };
    group.rows.push({ row, order: asset.networkSortOrder });
    groups.set(asset.id, group);
  }
  return [...groups.values()]
    .sort((a, b) => a.asset.sortOrder - b.asset.sortOrder || compare(a.asset.id, b.asset.id))
    .map(({ asset, rows: members }) => {
      const parts = members
        .sort(
          (a, b) => a.order - b.order || compare(a.row.assetId, b.row.assetId) || compare(a.row.source, b.row.source),
        )
        .map(({ row }) => row);
      const decimals = Math.max(asset.decimals, ...parts.map((part) => part.decimals));
      const state = sumState(parts);
      const known = state !== 'syncing';
      return {
        asset: asset.id,
        symbol: asset.symbol,
        name: asset.name,
        decimals,
        balance: known ? sumBalances(parts, decimals) : null,
        value: known ? sumValues(parts.map((part) => part.value)) : null,
        state,
        testValue: parts[0].testValue,
        parts: parts.map(portfolioAsset),
      };
    });
}
