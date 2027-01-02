import { BALANCE_RELOAD_CHANNEL } from '../../src/migrations/1799561600000-BalanceReload';
import {
  ANNOUNCED_MAX,
  BALANCE_RELOAD_INTERVAL_MS,
  BalanceReloadSyncStore,
  BalanceReloads,
  PendingReload,
} from '../../src/sync/balances/balance-reloads';
import { balancesModule } from '../../src/sync/balances/balances.module';
import { SyncMetrics } from '../../src/sync/metrics';
import type { SyncContext } from '../../src/sync/sync-app';
import { pollUntil } from '../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from './support/fakes';

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';
const reloadOf = (accountId: string, at: number | string): PendingReload => ({ key: `${accountId}:${at}`, accountId });

describe('the store of the balance reloads in the sync service', () => {
  it('reads the pending reloads, the oldest request first', async () => {
    const rows = [reloadOf(A, 1), reloadOf(B, 2)];
    const db = new RecordingDb(() => rows);
    await expect(new BalanceReloadSyncStore(db).pending()).resolves.toEqual(rows);
    expect(db.calls).toHaveLength(1);
    expect(db.calls[0].sql).toMatch(/FROM "balance_reload"\s+WHERE "done_at" IS NULL ORDER BY "requested_at"$/);
  });

  it('ends only the named reloads that still wait, and answers which', async () => {
    const db = new RecordingDb(() => [{ key: `${A}:1` }]);
    const reloads = [reloadOf(A, 1), reloadOf(B, 2)];
    await expect(new BalanceReloadSyncStore(db).complete(reloads)).resolves.toEqual([`${A}:1`]);
    expect(db.calls[0].sql).toContain('UPDATE "balance_reload" SET "done_at" = clock_timestamp()');
    expect(db.calls[0].sql).toContain('WHERE "done_at" IS NULL AND');
    expect(db.calls[0].params).toEqual([
      [A, B],
      [`${A}:1`, `${B}:2`],
    ]);
  });
});

/** The coordinator with the reloads a test lets wait; `complete` ends them as the database does. */
function coordinator(...pending: PendingReload[]) {
  const waiting = [...pending];
  const store = {
    pending: jest.fn(async () => [...waiting]),
    complete: jest.fn(async (ended: readonly PendingReload[]) => {
      const keys = ended.map(({ key }) => key).filter((key) => waiting.some((reload) => reload.key === key));
      keys.forEach((key) =>
        waiting.splice(
          waiting.findIndex((reload) => reload.key === key),
          1,
        ),
      );
      return keys;
    }),
  };
  const log = new MemoryLogger();
  const triggered: string[] = [];
  const reloads = new BalanceReloads(store, log, (job) => triggered.push(job));
  return { waiting, store, log, triggered, reloads };
}

describe('the balance reloads between the notification and the sources', () => {
  const missed = (reloads: number) => [
    { level: 'warn', message: 'balance reload event missed', fields: { job: 'balance-reloads', reloads } },
  ];

  it('wakes every source once and ends a reload with the last answer', async () => {
    const reload = reloadOf(A, 20);
    const { reloads, store, triggered, waiting } = coordinator(reload);
    const wakes = [jest.fn(), jest.fn()];
    const [first, second] = wakes.map((wake, index) => reloads.source(`source-${index}`, wake));
    // Nothing is taken up before the first run.
    expect(first.pending()).toEqual([]);
    await reloads.run();
    await reloads.run();
    wakes.forEach((wake) => expect(wake).toHaveBeenCalledTimes(1));
    expect(first.pending()).toEqual([reload]);
    first.answered(reload.key);
    // An answer given twice counts once, and one source does not answer for the other.
    first.answered(reload.key);
    expect(first.pending()).toEqual([]);
    expect(second.pending()).toEqual([reload]);
    expect(triggered).toEqual([]);
    await reloads.run();
    expect(store.complete).not.toHaveBeenCalled();
    second.answered(reload.key);
    expect(triggered).toEqual(['balance-reloads']);
    await reloads.run();
    expect(store.complete).toHaveBeenCalledWith([reload]);
    expect(waiting).toEqual([]);
    // An answer after the end is without effect.
    second.answered(reload.key);
    expect(triggered).toHaveLength(1);
  });

  it('asks every source again for the next request of the account, and forgets the one before', async () => {
    const { reloads, store, waiting } = coordinator(reloadOf(A, 20));
    const wake = jest.fn();
    const source = reloads.source('source', wake);
    await reloads.run();
    waiting.splice(0, 1, reloadOf(A, 30));
    await reloads.run();
    expect(wake).toHaveBeenCalledTimes(2);
    expect(source.pending()).toEqual([reloadOf(A, 30)]);
    source.answered(`${A}:20`);
    await reloads.run();
    expect(store.complete).not.toHaveBeenCalled();
  });

  it('ends the reload of one account while that of another stays open', async () => {
    const { reloads, waiting } = coordinator(reloadOf(A, 20), reloadOf(B, 30));
    const source = reloads.source('source', jest.fn());
    await reloads.run();
    source.answered(`${B}:30`);
    await reloads.run();
    expect(waiting).toEqual([reloadOf(A, 20)]);
    expect(source.pending()).toEqual([reloadOf(A, 20)]);
  });

  it('ends a reload at once in a service that reads no source', async () => {
    const { reloads, waiting } = coordinator(reloadOf(A, 20));
    await reloads.run();
    expect(waiting).toEqual([]);
  });

  it('tries the end again with its next run when the database refuses it', async () => {
    const { reloads, store, waiting } = coordinator(reloadOf(A, 20));
    const wake = jest.fn();
    const source = reloads.source('source', wake);
    await reloads.run();
    source.answered(`${A}:20`);
    store.complete.mockRejectedValueOnce(new Error('database down'));
    await expect(reloads.run()).rejects.toThrow('database down');
    expect(waiting).toHaveLength(1);
    await reloads.run();
    expect(waiting).toEqual([]);
    // What was answered is not asked for again.
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it('says that the event was missed for a reload no notification named although the listener heard', async () => {
    const { reloads, log, triggered } = coordinator(reloadOf(A, 20), reloadOf(B, 30));
    reloads.listening('10');
    reloads.requested(`${A}:20`);
    expect(triggered).toEqual(['balance-reloads']);
    await reloads.run();
    expect(log.entries).toEqual(missed(1));
  });

  it('blames no reload asked for before the listener connected, and none while it never did', async () => {
    const never = coordinator(reloadOf(A, 20));
    await never.reloads.run();
    expect(never.log.entries).toEqual([]);
    const before = coordinator(reloadOf(A, 20));
    before.reloads.listening('20');
    // A connect names nobody, and starts a run.
    before.reloads.requested(undefined);
    expect(before.triggered).toEqual(['balance-reloads']);
    await before.reloads.run();
    expect(before.log.entries).toEqual([]);
  });

  it('forgets the name of a request that is over', async () => {
    const { reloads, log, waiting } = coordinator();
    reloads.listening('10');
    reloads.requested(`${A}:20`);
    await reloads.run();
    waiting.push(reloadOf(A, 20));
    await reloads.run();
    expect(log.entries).toEqual(missed(1));
  });

  it('keeps a bounded number of names and judges nothing as old as one it forgot', async () => {
    const { reloads, log, waiting } = coordinator();
    reloads.listening('0');
    for (let at = 1; at <= ANNOUNCED_MAX + 1; at += 1) {
      reloads.requested(`${A}:${at}`);
    }
    // Named again, a request is the most recently named one.
    reloads.requested(`${A}:2`);
    reloads.requested(`${A}:${ANNOUNCED_MAX + 2}`);
    // 1 was forgotten and is not judged, 2 is known; 3 was forgotten after 1, and a request later than both is judged.
    waiting.push(reloadOf(A, 1), reloadOf(A, 2), reloadOf(A, ANNOUNCED_MAX + 3));
    await reloads.run();
    expect(waiting).toEqual([]);
    expect(log.entries).toEqual(missed(1));
  });
});

describe('the module of the balance reloads', () => {
  const context = (balanceReloads?: BalanceReloads) =>
    ({
      config: { databaseUrl: 'postgres://sync@db/wallet' },
      log: new MemoryLogger(),
      metrics: new SyncMetrics(),
      balanceReloads,
    }) as unknown as SyncContext;

  it('has no job in a service without the reloads', async () => {
    expect(await balancesModule()(context())).toEqual({ jobs: [] });
  });

  it('runs the job with every notification, from the connect of its listener to the stop', async () => {
    const { reloads, triggered, log, waiting } = coordinator();
    const listen = Object.assign(new FakeListenClient(), { time: '10' });
    const urls: string[] = [];
    const module = await balancesModule({
      listenClient: (url) => {
        urls.push(url);
        return listen;
      },
    })(context(reloads));
    expect(module.jobs).toEqual([reloads]);
    expect(reloads).toMatchObject({ name: 'balance-reloads', intervalMs: BALANCE_RELOAD_INTERVAL_MS });
    await module.start();
    try {
      await pollUntil(() => triggered.length === 1);
      expect(urls).toEqual(['postgres://sync@db/wallet']);
      expect(listen.queries).toContain(`LISTEN "${BALANCE_RELOAD_CHANNEL}"`);
      listen.emit('notification', { channel: BALANCE_RELOAD_CHANNEL, payload: `${A}:20` });
      expect(triggered).toHaveLength(2);
      waiting.push(reloadOf(A, 20), reloadOf(B, 30));
      await reloads.run();
      // The listener heard of the first one, and would have of the second.
      expect(log.messages('warn')).toEqual(['balance reload event missed']);
    } finally {
      await module.stop();
    }
    expect(listen.ended).toBe(true);
  });
});
