import { WAYSTONE_PORTFOLIO_CHANNEL } from '../../../src/migrations/1799581500000-WaystonePortfolio';
import { walletsKeySql } from '../../../src/portfolio/portfolio-model';
import { SyncMetrics } from '../../../src/sync/metrics';
import {
  PORTFOLIO_JOB,
  portfolioModuleOf,
  readPortfolioSyncConfig,
} from '../../../src/sync/portfolio/portfolio.module';
import type { SyncContext } from '../../../src/sync/sync-app';
import { waystoneHoldings } from '../../../src/sync/waystone/waystone-portfolio-source';
import { filteredAccountSql } from '../../../src/waystone/waystone-portfolio';
import { withSwitches, withSwitchesAsync } from '../../environment-switches.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

// The live address of the Waystone test network as a source of the stored portfolio (docs/sync-service.md, "Portfolio"),
// without a database: when it is part of the portfolio, what wakes the job, and what the rows become. The rows
// themselves are in test/portfolio/portfolio-waystone.db-spec.ts.

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const on = { portfolioHistory: true, waystoneRegtest: true };

describe('when Waystone is part of the portfolio', () => {
  it.each([
    [true, true, true],
    [true, false, false],
    [false, true, false],
  ])('with the network %s and the feature %s: %s, as wallet-api decides it', (network, feature, expected) => {
    withSwitches(
      'dev',
      { walletFeatures: { ...on, waystoneRegtest: feature }, walletNetworks: { Waystone: network } },
      () => expect(readPortfolioSyncConfig({}, 'dev')).toMatchObject({ enabled: true, waystone: expected }),
    );
  });

  it('counts the live address among the wallets only then', () => {
    const wallets = { fiat: false, spark: false };
    expect(walletsKeySql({ ...wallets, waystone: true })).toContain(
      '"waystone_portfolio_wallets"($1::uuid, 3::smallint)',
    );
    expect(walletsKeySql({ ...wallets, waystone: false })).not.toContain('waystone');
    expect(filteredAccountSql('IS NOT NULL')).toBe('NULL::uuid');
  });
});

describe('the event of a Waystone balance', () => {
  const build = async (waystone: boolean, listen: FakeListenClient) => {
    const triggered: string[] = [];
    const urls: string[] = [];
    const module = await withSwitchesAsync(
      'dev',
      { walletFeatures: { ...on, waystoneRegtest: waystone }, walletNetworks: { Waystone: true } },
      () =>
        portfolioModuleOf((url) => {
          urls.push(url);
          return listen;
        })({
          env: {},
          config: { environment: 'dev', databaseUrl: 'postgres://sync@db/wallet' },
          db: new RecordingDb(),
          metrics: new SyncMetrics(),
          log: new MemoryLogger(),
          trigger: (job: string) => triggered.push(job),
        } as unknown as SyncContext),
    );
    return { module, triggered, urls };
  };

  it('runs the portfolio job at once, from the connect of the listener to the stop', async () => {
    const listen = new FakeListenClient();
    const { module, triggered, urls } = await build(true, listen);
    expect(module.jobs.map(({ name }) => name)).toContain(PORTFOLIO_JOB);
    expect(urls).toEqual([]);
    await module.start?.();
    try {
      // Once after the connect: a change committed before it was told to nobody.
      await pollUntil(() => triggered.length === 1);
      expect(urls).toEqual(['postgres://sync@db/wallet']);
      expect(listen.queries).toContain(`LISTEN "${WAYSTONE_PORTFOLIO_CHANNEL}"`);
      listen.emit('notification', { channel: WAYSTONE_PORTFOLIO_CHANNEL, payload: '' });
      expect(triggered).toEqual([PORTFOLIO_JOB, PORTFOLIO_JOB]);
    } finally {
      await module.stop?.();
    }
    expect(listen.ended).toBe(true);
  });

  it('opens no connection while Waystone is no part of the portfolio', async () => {
    const { module } = await build(false, new FakeListenClient());
    expect(module.jobs.map(({ name }) => name)).toContain(PORTFOLIO_JOB);
    expect(module.start).toBeUndefined();
    expect(module.stop).toBeUndefined();
  });
});

describe('the holding of the live address', () => {
  const holding = { assetId: 'Waystone:BTC', source: 'waystone', decimals: 8, testValue: true, priceAsset: 'btc' };
  const dbOf = (state: object[], changes: object[] = []) =>
    new RecordingDb((sql) => (sql.includes('waystone_portfolio_state') ? state : changes));

  it('is none without a live address', async () => {
    expect(await waystoneHoldings(dbOf([]), ACCOUNT)).toEqual([]);
  });

  it('is not known before a scan read the address, and holds no other holding of the account back', async () => {
    const db = dbOf([{ balance: '0', complete: false, current_at: null }]);
    expect(await waystoneHoldings(db, ACCOUNT)).toEqual([{ ...holding, data: null, refused: true }]);
    expect(db.calls).toHaveLength(1);
  });

  it('has the balance and its changes, and says since when they may be old', async () => {
    const changes = [
      { time: '100', amount: '50000' },
      { time: '200', amount: '-20000' },
    ];
    const data = {
      balance: 30000n,
      ledger: [
        { time: 100, amount: 50000n },
        { time: 200, amount: -20000n },
      ],
    };
    const state = { balance: '30000', current_at: '250500' };
    expect(await waystoneHoldings(dbOf([{ ...state, complete: true }], changes), ACCOUNT)).toEqual([
      { ...holding, data: { ...data, complete: true } },
    ]);
    expect(await waystoneHoldings(dbOf([{ ...state, complete: false }], changes), ACCOUNT)).toEqual([
      { ...holding, data: { ...data, complete: false, currentAt: 250_500 } },
    ]);
  });
});
