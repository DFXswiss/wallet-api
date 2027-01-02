import {
  WAYSTONE_PORTFOLIO_CHANNEL,
  WAYSTONE_PORTFOLIO_CHECK_CHANNEL,
} from '../../../src/migrations/1799581500000-WaystonePortfolio';
import { walletsKeySql } from '../../../src/portfolio/portfolio-model';
import { SyncMetrics } from '../../../src/sync/metrics';
import {
  PORTFOLIO_JOB,
  portfolioModuleOf,
  readPortfolioSyncConfig,
} from '../../../src/sync/portfolio/portfolio.module';
import type { SyncContext } from '../../../src/sync/sync-app';
import { WAYSTONE_CHANGE_UNJUDGED } from '../../../src/sync/waystone/waystone-portfolio-net';
import { WaystoneCurrent, waystoneHoldings } from '../../../src/sync/waystone/waystone-portfolio-source';
import { filteredAccountSql } from '../../../src/waystone/waystone-portfolio';
import { withSwitches, withSwitchesAsync } from '../../environment-switches.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

// The live address of the Waystone test network as a source of the stored portfolio (docs/sync-service.md, "Portfolio"),
// without a database: when it is part of the portfolio, what wakes the job, and what the rows become. The rows
// themselves are in test/portfolio/portfolio-waystone.db-spec.ts.

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
/** A time of the database, which answers nothing by itself in these tests. */
const AT = '2027-01-02 08:00:00.123456+00';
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
      listen.emit('notification', { channel: WAYSTONE_PORTFOLIO_CHANNEL, payload: '701' });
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

  /** The module with its listener connected; `marks` are those of the writes no run has taken yet. */
  const connected = async (options: { caughtUp?: boolean; kept?: number } = {}) => {
    const log = new MemoryLogger();
    const listen = new FakeListenClient();
    const read = {
      marks: [] as { channel: string; mark: string }[],
      fail: false,
      state: undefined as WaystoneCurrent | undefined,
      /** What the reads of one due account answer; absent: there is no account. */
      account: undefined as ((sql: string) => unknown[]) | undefined,
    };
    const leave = (channel: string, marks: string[]) =>
      void read.marks.push(...marks.map((mark) => ({ channel, mark })));
    const recording = new RecordingDb((sql) => {
      if (sql.includes('AS "changesAt"')) {
        return read.state ? [read.state] : [];
      }
      if (!sql.includes('"waystone_portfolio_marks"()')) {
        // The time and the state of one snapshot, which a run reads also without any account.
        const time = sql.includes('::text AS "at"') ? [{ at: AT, current: read.state?.current ?? false }] : [];
        return read.account?.(sql) ?? time;
      }
      if (read.fail) {
        throw new Error('read failed');
      }
      return read.marks.splice(0);
    });
    const db = Object.assign(recording, { transaction: (work: (tx: RecordingDb) => unknown) => work(recording) });
    const planned = new Map<object, () => void>();
    /** The timers of the end of the current state. */
    const ends = new Map<object, () => void>();
    let triggered = 0;
    const switches = {
      walletFeatures: { ...on, fiatBalances: false },
      walletNetworks: { Waystone: true },
      walletFamilies: { spark: false },
    };
    const module = await withSwitchesAsync('dev', switches, () =>
      portfolioModuleOf(() => listen, {
        kept: options.kept,
        timers: {
          setTimeout: (callback, ms) => {
            const handle = {};
            (ms === 2_000 ? planned : ends).set(handle, callback);
            return handle;
          },
          clearTimeout: (handle) => void (planned.delete(handle as object) || ends.delete(handle as object)),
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
    const logged = (line: string) =>
      log.entries.filter(({ message }) => message === line).map(({ level, fields }) => [level, fields]);
    await module.start?.();
    await pollUntil(() => triggered === 1);
    if (options.caughtUp !== false) {
      await run();
    }
    return {
      read,
      run,
      db,
      stop: () => module.stop?.(),
      /** A change whose notification is lost: only its mark is there. */
      write: (...marks: string[]) => leave(WAYSTONE_PORTFOLIO_CHANNEL, marks),
      /** The same for a check, or a scan without news. */
      writeCheck: (...marks: string[]) => leave(WAYSTONE_PORTFOLIO_CHECK_CHANNEL, marks),
      notify: (mark: string) => listen.emit('notification', { channel: WAYSTONE_PORTFOLIO_CHANNEL, payload: mark }),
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
        return logged(MISSED);
      },
      unjudged: () => logged(WAYSTONE_CHANGE_UNJUDGED),
      check: (mark: string) =>
        listen.emit('notification', { channel: WAYSTONE_PORTFOLIO_CHECK_CHANNEL, payload: mark }),
      triggered: () => triggered,
      /** Lets the timer of the end of the current state fire, the oldest of `pending`. */
      end: (pending = 1) => {
        expect(ends.size).toBe(pending);
        const [[handle, callback]] = [...ends];
        ends.delete(handle);
        callback();
      },
      warnings: () => log.messages('warn'),
    };
  };
  const lost = (changes: number) => ['warn', { changes }];

  it('logs a write a run of the interval finds and no event announced, once and only as a number', async () => {
    const { write, run, stop, missed } = await connected();
    write('701', '702');
    await run();
    expect(missed()).toEqual([lost(2)]);
    await run();
    expect(missed()).toEqual([lost(2)]);
    await stop();
  });

  it('logs it also when another write is announced within two seconds after it was found', async () => {
    const { write, run, stop, notify, missed } = await connected();
    write('701');
    await run();
    write('702');
    notify('702');
    await run();
    expect(missed()).toEqual([lost(1)]);
    await stop();
  });

  it('logs it also when a later write was announced before the run that finds both', async () => {
    const { write, run, stop, notify, missed } = await connected();
    write('701', '702');
    notify('702');
    await run();
    expect(missed()).toEqual([lost(1)]);
    await stop();
  });

  it('logs nothing when its own notification arrives before the run or within two seconds after it', async () => {
    const { write, run, stop, notify, missed } = await connected();
    write('701');
    notify('701');
    await run();
    expect(missed()).toEqual([]);
    write('702', '703');
    await run();
    notify('703');
    notify('702');
    expect(missed()).toEqual([]);
    // Two runs that both wait: each mark by its own notification.
    write('704');
    await run();
    write('705');
    await run();
    notify('705');
    expect(missed()).toEqual([lost(1)]);
    await stop();
  });

  it('takes the marks before it reads the accounts, and keeps an event whose run could not take them', async () => {
    const { read, db, write, run, stop, notify, missed } = await connected();
    write('701');
    notify('701');
    read.fail = true;
    await expect(run()).rejects.toThrow('read failed');
    read.fail = false;
    db.calls.length = 0;
    await run();
    expect(missed()).toEqual([]);
    const at = (part: string) => db.calls.findIndex(({ sql }) => sql.includes(part));
    expect(at('"waystone_portfolio_marks"()')).toBeGreaterThanOrEqual(0);
    expect(at('"waystone_portfolio_marks"()')).toBeLessThan(at('"inputs_key"'));
    await stop();
  });

  it('does not judge the catch-up after a connect, also when its first run fails, and logs nothing after the stop', async () => {
    const { read, write, run, stop, reconnect, missed } = await connected({ caughtUp: false });
    write('700');
    await run();
    await reconnect();
    write('701');
    read.fail = true;
    await expect(run()).rejects.toThrow('read failed');
    read.fail = false;
    await run();
    expect(missed()).toEqual([]);
    write('702');
    await run();
    await stop();
    expect(missed()).toEqual([]);
  });

  it('keeps a bounded number of notifications between two runs, and judges no write after more of them', async () => {
    const { read, write, run, stop, notify, missed, unjudged } = await connected({ kept: 2 });
    for (const mark of ['701', '702', '703']) {
      notify(mark);
    }
    write('701', '702', '703');
    // Also when the first run after them cannot take the marks.
    read.fail = true;
    await expect(run()).rejects.toThrow('read failed');
    read.fail = false;
    await run();
    expect([missed(), unjudged()]).toEqual([[], [lost(1)]]);
    // The next ones are judged again; what an earlier run has settled does not count.
    for (const mark of ['704', '705']) {
      write(mark);
      notify(mark);
      await run();
    }
    write('706', '707');
    notify('707');
    await run();
    expect([missed(), unjudged()]).toEqual([[lost(1)], [lost(1)]]);
    await stop();
  });

  // One transaction that stores outputs and only moves the time the balances become old at: both notifications name the
  // same number, and only the one of the change starts a run.
  describe('a scan that changes a balance and only moves the end of the state', () => {
    type Net = Awaited<ReturnType<typeof connected>>;
    const change = (net: Net) => net.notify('701');
    const check = (net: Net) => net.check('701');

    it.each<[string, ((net: Net) => void)[], number]>([
      ['only its check arrives: the lost change is', [check], 1],
      ['only its change arrives: the lost check is', [change], 1],
      ['neither arrives: both are', [], 2],
      ['both arrive: nothing is', [change, check], 0],
      ['both arrive in the other order: nothing is', [check, change], 0],
      ['its check arrives twice: the lost change is', [check, check], 1],
    ])('%s logged, before the run that finds it and within two seconds after', async (_case, arrive, changes) => {
      for (const late of [false, true]) {
        const net = await connected();
        net.read.state = { current: true, at: 0, changesAt: 60_000 };
        await net.run();
        net.write('701');
        net.writeCheck('701');
        net.read.state = { current: true, at: 10_000, changesAt: 70_000 };
        const before = net.triggered();
        if (late) {
          await net.run();
        }
        arrive.forEach((notification) => notification(net));
        if (!late) {
          await net.run();
        }
        // The check alone starts no run: without the log the lost change would be repaired by the interval in silence.
        expect(net.triggered() - before).toBe(arrive.includes(change) ? 1 : 0);
        expect(net.missed()).toEqual(changes === 0 ? [] : [lost(changes)]);
        // What came again or too late settles no later write.
        net.write('702');
        await net.run();
        expect(net.missed()).toHaveLength(changes === 0 ? 1 : 2);
        await net.stop();
      }
    });
  });

  it('logs a notification that arrives after the two seconds as lost, once, and the run it starts settles nothing else', async () => {
    const { write, run, stop, notify, missed, triggered } = await connected();
    write('701');
    await run();
    expect(missed()).toEqual([lost(1)]);
    const before = triggered();
    notify('701');
    expect(triggered()).toBe(before + 1);
    write('702');
    await run();
    expect(missed()).toEqual([lost(1), lost(1)]);
    await stop();
  });

  it('logs what a run found before the listener was lost, also after its reconnect, and judges again after the catch-up', async () => {
    const { write, writeCheck, run, stop, reconnect, missed } = await connected();
    write('701');
    await run();
    await reconnect();
    write('702');
    writeCheck('703');
    await run();
    expect(missed()).toEqual([lost(1)]);
    writeCheck('704');
    await run();
    expect(missed()).toEqual([lost(1), lost(1)]);
    await stop();
  });

  describe('a check written before the one before had ended, and committed after', () => {
    /** The balances were current, their end came with its timer, and the check makes them current again. */
    const recovered = async () => {
      const net = await connected();
      net.read.state = { current: true, at: 0, changesAt: 60_000 };
      await net.run();
      net.read.state = { current: false, at: 60_001, changesAt: null };
      const before = net.triggered();
      net.end();
      expect(net.triggered()).toBe(before + 1);
      await net.run();
      net.writeCheck('701');
      net.read.state = { current: true, at: 60_100, changesAt: 119_900 };
      return net;
    };

    it('is logged as a defect when its notification is lost and the interval finds the balances current again', async () => {
      const { run, stop, writeCheck, check, missed, warnings } = await recovered();
      await run();
      // The next check is told, which says nothing of the one before.
      writeCheck('702');
      check('702');
      await run();
      expect(missed()).toEqual([lost(1)]);
      expect(warnings()).toHaveLength(1);
      await stop();
    });

    it('starts the job by its notification, and nothing is logged', async () => {
      const { run, stop, check, missed, warnings, triggered } = await recovered();
      const before = triggered();
      check('701');
      await pollUntil(() => triggered() === before + 1);
      await run();
      expect(missed()).toEqual([]);
      expect(warnings()).toEqual([]);
      await stop();
    });

    it('is not logged either when its notification arrives within two seconds after the run that found it', async () => {
      const { run, stop, check, missed, warnings } = await recovered();
      await run();
      check('701');
      expect(missed()).toEqual([]);
      expect(warnings()).toEqual([]);
      await stop();
    });
  });

  // A run looks at the state first and reads the accounts afterwards, each transaction in a snapshot of its own.
  describe('an account whose reads and the look of the run fall on two sides of a change', () => {
    /** The module with one account; no interval runs the job here. */
    const withAccount = async () => {
      const net = await connected();
      const { db, read } = net;
      const snapshot = {
        /** Whether the node and the scan are current in the snapshots from now on. */
        current: false,
        /** What happens between the snapshot and the clock of the transaction `at`: 1 the keys, 2 the account. */
        late: undefined as { at: number; work: () => Promise<void> } | undefined,
      };
      const written = (table: string) => db.calls.filter(({ sql }) => sql.includes(`INSERT INTO "${table}"`));
      read.account = (sql) => {
        const { current } = snapshot;
        if (sql.includes('"parts"')) {
          return [{ wallet_account_id: ACCOUNT, wallets_key: 'wallets', inputs_key: `current: ${current}` }];
        }
        if (sql.includes('::text AS "at"')) {
          return [{ at: AT, current }];
        }
        if (sql.includes('"checked_at" FROM "portfolio_account"')) {
          return written('portfolio_account')
            .slice(-1)
            .map(({ params }) => ({ wallet_account_id: ACCOUNT, inputs_key: params[2], checked_at: new Date() }));
        }
        return sql.includes('"waystone_portfolio_state"')
          ? [{ balance: '21000', complete: current, current_at: '1798876800000' }]
          : [];
      };
      const query: RecordingDb['query'] = db.query.bind(db);
      db.query = async <R>(sql: string, params?: readonly unknown[]): Promise<R[]> => {
        const { late } = snapshot;
        if (late && sql.includes('::text AS "at"') && --late.at === 0) {
          snapshot.late = undefined;
          await late.work();
        }
        return query<R>(sql, params);
      };
      const looks = () => db.calls.filter(({ sql }) => sql.includes('AS "changesAt"')).length;
      return {
        ...net,
        snapshot,
        /** A check is committed and told, and its notification has read `state`. */
        checkReads: async (mark: string, state: WaystoneCurrent) => {
          const before = looks();
          read.state = state;
          net.writeCheck(mark);
          net.check(mark);
          await pollUntil(() => looks() === before + 1);
          // What the look does with its answer comes before this.
          await new Promise((resolve) => setImmediate(resolve));
        },
        /** The state of the holding as the last run that computed it stored it. */
        holding: () => written('portfolio_holding').at(-1)?.params[3],
      };
    };

    // The snapshot is taken before the check is committed, its clock is read after the end, and the notification of the
    // check is read before the end: it finds the state of the look and replaces the timer.
    it.each([
      ['the account', 2],
      ['the keys, which leave the account as it is stored,', 1],
    ])(
      'is computed again when %s is read past the end without the check that moved it, told before the end',
      async (_case, at) => {
        const { read, snapshot, run, stop, checkReads, holding, end, missed, warnings, triggered } =
          await withAccount();
        read.state = { current: false, at: 0, changesAt: null };
        await run();
        expect(holding()).toEqual(['stale']);

        const before = triggered();
        read.state = { current: true, at: 59_999, changesAt: 60_000 };
        snapshot.current = true;
        snapshot.late = {
          at,
          work: async () => {
            await checkReads('701', { current: true, at: 59_999.5, changesAt: 119_900 });
            expect(triggered()).toBe(before);
            snapshot.current = false;
          },
        };
        await run();
        expect(snapshot.late).toBeUndefined();
        expect(holding()).toEqual(['stale']);
        expect(triggered()).toBe(before + 1);

        // The run it asked for sees the check, and asks for no other. Only the timer of the new end is left.
        snapshot.current = true;
        await run();
        expect(holding()).toEqual(['synced']);
        expect(triggered()).toBe(before + 1);
        end();
        expect(missed()).toEqual([]);
        expect(warnings()).toEqual([]);
        await stop();
      },
    );

    it('is computed again when it was read as current and the state is old again before the check is read', async () => {
      const { read, snapshot, run, stop, checkReads, holding, triggered } = await withAccount();
      const old = { current: false, at: 0, changesAt: null };
      read.state = old;
      snapshot.current = true;
      const before = triggered();
      await run();
      expect(holding()).toEqual(['synced']);
      expect(triggered()).toBe(before + 1);
      // The notification finds the state of the look, so it starts nothing.
      await checkReads('701', old);
      expect(triggered()).toBe(before + 1);
      snapshot.current = false;
      await run();
      expect(holding()).toEqual(['stale']);
      expect(triggered()).toBe(before + 1);
      await stop();
    });

    it('is computed again also by a check that replaces the passed end before its late timer fires', async () => {
      const { read, snapshot, run, stop, checkReads, holding, end, missed, warnings, triggered } = await withAccount();
      read.state = { current: true, at: 59_999, changesAt: 60_000 };
      await run();
      expect(holding()).toEqual(['stale']);
      const before = triggered();
      await checkReads('701', { current: true, at: 60_000.5, changesAt: 119_900 });
      expect(triggered()).toBe(before + 1);
      snapshot.current = true;
      await run();
      expect(holding()).toEqual(['synced']);
      // The late timer only asks once more, and nothing was lost.
      end(2);
      expect(triggered()).toBe(before + 2);
      expect(missed()).toEqual([]);
      expect(warnings()).toEqual([]);
      await stop();
    });
  });

  it('reads when the state ends after every check it is told of, and starts no run for it', async () => {
    const { db, stop, check, triggered } = await connected();
    const before = triggered();
    db.calls.length = 0;
    check('701');
    await pollUntil(() => db.calls.length === 1);
    expect(db.calls[0].sql).toContain('"waystone_portfolio_current"(3::smallint, t."at")');
    expect(triggered()).toBe(before);
    await stop();
  });
});

describe('the holding of the live address', () => {
  const holding = { assetId: 'Waystone:BTC', source: 'waystone', decimals: 8, testValue: true, priceAsset: 'btc' };
  const dbOf = (state: object[], changes: object[] = []) =>
    new RecordingDb((sql) => (sql.includes('waystone_portfolio_state') ? state : changes));

  it('is none without a live address', async () => {
    expect(await waystoneHoldings(dbOf([]), ACCOUNT, AT)).toEqual([]);
  });

  it('is not known before a scan read the address, and holds no other holding of the account back', async () => {
    const db = dbOf([{ balance: '0', complete: false, current_at: null }]);
    expect(await waystoneHoldings(db, ACCOUNT, AT)).toEqual([{ ...holding, data: null, refused: true }]);
    expect(db.calls.map(({ params }) => params)).toEqual([[ACCOUNT, AT]]);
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
    expect(await waystoneHoldings(dbOf([{ ...state, complete: true }], changes), ACCOUNT, AT)).toEqual([
      { ...holding, data: { ...data, complete: true } },
    ]);
    expect(await waystoneHoldings(dbOf([{ ...state, complete: false }], changes), ACCOUNT, AT)).toEqual([
      { ...holding, data: { ...data, complete: false, currentAt: 250_500 } },
    ]);
  });
});
