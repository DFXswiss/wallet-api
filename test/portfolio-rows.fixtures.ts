import type { HoldingAsset, PortfolioHoldingRow } from '../src/portfolio/portfolio.store';

const BTC = { id: 'BTC', symbol: 'BTC', name: 'Bitcoin', decimals: 8, sortOrder: 10 };
const TEST_BTC = { id: 'test:BTC', symbol: 'BTC', name: 'Test Bitcoin', decimals: 8, sortOrder: 20 };

/** The asset of each registry entry, as `PortfolioStore.holdings` reads it (migration `1799490000000-AssetIdentity`). */
const REGISTERED: Readonly<Record<string, HoldingAsset>> = {
  'Bitcoin:BTC': { ...BTC, networkSortOrder: 10 },
  'Spark:BTC': { ...BTC, networkSortOrder: 50 },
  'BitcoinMutinynet:BTC': { ...TEST_BTC, networkSortOrder: 15 },
};

/** A stored holding as the store reads it: synced, with the asset the registry states for its id. */
export function holdingRow(assetId: string, row: Partial<PortfolioHoldingRow> = {}): PortfolioHoldingRow {
  const fiat = assetId.startsWith('fiat:');
  return {
    assetId,
    source: fiat ? 'fiat' : 'chain',
    state: 'synced',
    balance: '0',
    decimals: fiat ? 2 : 8,
    testValue: assetId === 'BitcoinMutinynet:BTC',
    value: 0,
    asset: REGISTERED[assetId] ?? null,
    ...row,
  };
}
