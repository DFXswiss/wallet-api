import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { EMPTY_WALLETS_KEY } from '../../src/portfolio/portfolio-model';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore } from '../../src/portfolio/portfolio.store';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

// The assets of the EVM networks (README.md, "Assets") in the portfolio routes: with the family on, the entries of one
// asset are one holding, whatever their decimals; with the family off, nothing of them is answered. The test sets both
// positions itself.

const A = '00000000-0000-4000-8000-0000000000e1';
const NOW = 1_800_000_123;

describe('the assets of the EVM networks in the portfolio', () => {
  let source: DataSource;
  let api: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${API_ROLE}`);
    api = new DataSource({ type: 'postgres', url: url.toString() });
    await api.initialize();

    const now = new Date(NOW * 1000);
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [A]);
    await source.query(`INSERT INTO "price_quote" VALUES ('btc', 'chf', 50000, $1, $1)`, [now]);
    await source.query(`INSERT INTO "price_point" VALUES ('btc', 'chf', '1m', $1, 50000, $1)`, [now]);
    await source.query(`INSERT INTO "portfolio_account" VALUES ($1, $2, 'i', $3, $3, $3, 17, 17, 17)`, [
      A,
      EMPTY_WALLETS_KEY,
      now,
    ]);
    await source.query(
      `INSERT INTO "portfolio_holding" VALUES
         ($1, 'Bitcoin:BTC', 'chain', 'synced', 20000, false, 10, 10, 10, 8, NULL),
         ($1, 'Ethereum:USDC', 'chain', 'synced', 1500000, false, 1.5, 1.5, 1.5, 6, NULL),
         ($1, 'BinanceSmartChain:USDC', 'chain', 'synced', 500000000000000001, false, 0.5, 0.5, 0.5, 18, NULL),
         ($1, 'Polygon:USDC.e', 'chain', 'synced', 2000000, false, 2, 2, 2, 6, NULL),
         ($1, 'Ethereum:WBTC', 'chain', 'synced', 6000, false, 3, 3, 3, 8, NULL)`,
      [A],
    );
    await source.query(`INSERT INTO "portfolio_total_point" VALUES ($1, '1m', $2, 17, 17, 17)`, [A, now]);
  }, 60_000);

  afterAll(async () => {
    await api?.destroy();
    await source?.destroy();
  });

  const service = (evm: boolean) => {
    const families = new WalletFamilies({ bitcoin: true, spark: false, evm });
    return new PortfolioService(
      new PortfolioStore(api),
      featuresWith({ portfolioHistory: true }) as WalletFeatures,
      families,
      allNetworksOn(families),
    );
  };

  it('sums the entries of one asset without loss, and keeps bridged and wrapped coins on their own', async () => {
    const { total, assets, holdings } = await service(true).portfolio(A, 'chf', NOW * 1000);
    expect(total).toBe(17);
    expect(assets).toHaveLength(5);
    expect(
      holdings.map(({ asset, name, decimals, balance, value, parts }) => [
        asset,
        name,
        decimals,
        balance,
        value,
        parts.map(({ assetId }) => assetId),
      ]),
    ).toEqual([
      ['BTC', 'Bitcoin', 8, '20000', 10, ['Bitcoin:BTC']],
      ['USDC', 'USD Coin', 18, '2000000000000000001', 2, ['Ethereum:USDC', 'BinanceSmartChain:USDC']],
      ['USDC.e', 'Bridged USDC', 6, '2000000', 2, ['Polygon:USDC.e']],
      ['WBTC', 'Wrapped BTC', 8, '6000', 3, ['Ethereum:WBTC']],
    ]);
  });

  it('answers nothing of them while the family is off, not even within the total', async () => {
    const { total, assets, holdings } = await service(false).portfolio(A, 'chf', NOW * 1000);
    expect(total).toBe(10);
    expect(assets.map(({ assetId }) => assetId)).toEqual(['Bitcoin:BTC']);
    expect(holdings.map(({ asset }) => asset)).toEqual(['BTC']);
  });

  it('answers the values of the history only while the family is on', async () => {
    const points = async (evm: boolean) => (await service(evm).history(A, 'chf', '1m', NOW * 1000)).points;
    expect(await points(true)).toEqual([{ time: NOW, value: 17 }]);
    expect(await points(false)).toEqual([{ time: NOW, value: null }]);
  });
});
