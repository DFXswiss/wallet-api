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

// CONTRIBUTING.md, hard rule on events, point 6: the interval only finds lost events, and each one it finds is logged.
describe('the safety net of the event', () => {
  const MISSED = 'change of Waystone found by the portfolio without its notification';
  const OTHER = '00000000-0000-4000-8000-0000000000a2';
  const ELSEWHERE = '00000000-0000-4000-8000-0000000000a3';

  /** The module with its listener connected and its catch-up run done; `state` and `keys` are what a run reads. */
  const connected = async () => {
    const log = new MemoryLogger();
    const listen = new FakeListenClient();
    const read = { state: { current: true, usable: true }, keys: new Map([[ACCOUNT, 'a']]), fail: false };
    const recording = new RecordingDb((sql) => {
      if (sql.includes('n."usable" FROM')) {
        return [read.state];
      }
      if (!sql.includes('"announced_key"') || sql.includes('"wallet_account_id" = $3')) {
        return [];
      }
      if (read.fail) {
        throw new Error('read failed');
      }
      const keys = [...read.keys].map(([id, key]) => ({ wallet_account_id: id, announced_key: key }));
      // With an account that has a wallet of another network only.
      return [...keys, { wallet_account_id: ELSEWHERE, announced_key: null }].map((row) => ({
        ...row,
        wallets_key: 'w',
        inputs_key: 'i',
      }));
    });
    const db = Object.assign(recording, { transaction: (work: (tx: RecordingDb) => unknown) => work(recording) });
    const planned = new Map<object, () => void>();
    let triggered = 0;
    const module = await withSwitchesAsync('dev', { walletFeatures: on, walletNetworks: { Waystone: true } }, () =>
      portfolioModuleOf(() => listen, {
        timers: {
          setTimeout: (callback, ms) => {
            expect(ms).toBe(2_000);
            const handle = {};
            planned.set(handle, callback);
            return handle;
          },
          clearTimeout: (handle) => void planned.delete(handle as object),
        },
      })({
        env: {},
        config: { environment: 'dev', databaseUrl: 'postgres://sync@db/wallet' },
        db,
        metrics: new SyncMetrics(),
        log,
        trigger: () => (triggered += 1),
      } as unknown as SyncContext),
    );
    const run = () => module.jobs[0].run();
    await module.start?.();
    await pollUntil(() => triggered === 1);
    await run();
    return {
      read,
      run,
      stop: () => module.stop?.(),
      notify: () => listen.emit('notification', { channel: WAYSTONE_PORTFOLIO_CHANNEL, payload: '' }),
      reconnect: async () => {
        const before = triggered;
        listen.emit('end');
        await pollUntil(() => triggered > before);
      },
      /** What the log says once the time for a late notification is over. */
      missed: () => {
        for (const [handle, callback] of [...planned]) {
          planned.delete(handle);
          callback();
        }
        return log.entries.filter(({ message }) => message === MISSED).map(({ level, fields }) => [level, fields]);
      },
    };
  };
  const lost = (changes: number) => ['warn', { changes }];

  it('logs a change a run of the interval finds and no event announced, once and without its account', async () => {
    const { read, run, stop, missed } = await connected();
    read.keys.set(ACCOUNT, 'b').set(OTHER, 'new');
    read.state = { current: false, usable: false };
    await run();
    expect(missed()).toEqual([lost(3)]);
    await run();
    expect(missed()).toEqual([lost(3)]);
    await stop();
  });

  it('logs nothing when the event announced the change, before the run or within two seconds after it', async () => {
    const { read, run, stop, notify, missed } = await connected();
    read.keys.set(ACCOUNT, 'b');
    notify();
    await run();
    expect(missed()).toEqual([]);
    read.keys.set(ACCOUNT, 'c');
    await run();
    notify();
    expect(missed()).toEqual([]);
    // The event counts for the next read only.
    await run();
    read.keys.set(ACCOUNT, 'd');
    await run();
    expect(missed()).toEqual([lost(1)]);
    await stop();
  });

  it('keeps an event for the next run when the run it started could not read', async () => {
    const { read, run, stop, notify, missed } = await connected();
    read.keys.set(ACCOUNT, 'b');
    notify();
    read.fail = true;
    await expect(run()).rejects.toThrow('read failed');
    read.fail = false;
    await run();
    expect(missed()).toEqual([]);
    await stop();
  });

  it('takes a state that only grew old for no lost event, and one that is current again for one', async () => {
    const { read, run, stop, missed } = await connected();
    read.state = { current: false, usable: true };
    await run();
    // An account that is gone sends no event either.
    read.keys.delete(ACCOUNT);
    await run();
    expect(missed()).toEqual([]);
    read.state = { current: true, usable: true };
    await run();
    expect(missed()).toEqual([lost(1)]);
    await stop();
  });

  it('does not judge the catch-up after a connect, and logs nothing after the stop', async () => {
    const { read, run, stop, reconnect, missed } = await connected();
    await reconnect();
    read.keys.set(ACCOUNT, 'b');
    await run();
    expect(missed()).toEqual([]);
    read.keys.set(ACCOUNT, 'c');
    await run();
    await stop();
    expect(missed()).toEqual([]);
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
