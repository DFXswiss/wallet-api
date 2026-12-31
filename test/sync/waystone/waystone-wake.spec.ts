import type { SyncDatabase } from '../../../src/sync/database';
import { waystoneJob } from '../../../src/sync/waystone/waystone-job';
import { WaystoneNodeClient } from '../../../src/sync/waystone/waystone-node-client';
import { GrantReserve } from '../../../src/sync/waystone/waystone-grant-reserve';
import { GRANTS_PER_HOUR, MAX_BLOCKS_PER_RUN, waystoneSharedJob } from '../../../src/sync/waystone/waystone-shared-job';
import { SHARED_SUBMIT_BATCH } from '../../../src/sync/waystone/waystone-shared-store';
import { WaystoneSyncStore } from '../../../src/sync/waystone/waystone-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { WaystoneRun, WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { MOCK_COOKIE, WaystoneNodeMock } from '../support/waystone-node-mock';
import { MOCK_TOKEN, WaystoneQueueMock } from '../support/waystone-queue-mock';

const DEFECT = 'waystone event path failed: the interval found what no event announced';

describe('the event path into a Waystone job (docs/sync-service.md, "Events of the Waystone jobs")', () => {
  let log: MemoryLogger;
  let trigger: jest.Mock;
  let wake: WaystoneWake;
  const defects = () => log.entries.map((entry) => [entry.level, entry.message, entry.fields]);
  /** One run that finds these payments open. */
  const runWith = (ids: string[], more: (run: WaystoneRun) => boolean = () => true) =>
    wake.run(async (run) => {
      run.open('payment', ids);
      return more(run);
    });

  beforeEach(() => {
    log = new MemoryLogger();
    trigger = jest.fn();
    wake = new WaystoneWake(trigger, log);
  });

  it('starts the job on an event, and logs nothing for what a woken run finds', async () => {
    await runWith(['a']);
    wake.wake();
    expect(trigger).toHaveBeenCalledTimes(1);
    await runWith(['a', 'b']);
    await runWith(['b']);
    expect(defects()).toEqual([]);
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it('logs what the interval found and no event announced, once', async () => {
    await runWith([]);
    await runWith(['a'], (run) => {
      run.found('block');
      return true;
    });
    await runWith(['a']);
    expect(defects()).toEqual([['warn', DEFECT, { found: ['block', 'payment'] }]]);
  });

  it('takes an event that arrives during the run as the one that announced its news', async () => {
    await runWith([]);
    await runWith(['a'], () => {
      wake.wake();
      return true;
    });
    // The run the event started.
    await runWith(['a']);
    expect(defects()).toEqual([]);
  });

  it.each([
    ['did not get through', () => false],
    [
      'failed',
      () => {
        throw new Error('database gone');
      },
    ],
  ])('counts the run after one that %s as woken', async (_case, end) => {
    await runWith([]);
    await runWith(['a'], end).catch(() => undefined);
    await runWith(['a']);
    expect(defects()).toEqual([]);
    await runWith(['a', 'b']);
    expect(defects()).toHaveLength(1);
  });

  it('knows the work a run opened itself', async () => {
    await runWith([], (run) => {
      run.opened('payment', ['a']);
      return true;
    });
    await runWith(['a']);
    expect(defects()).toEqual([]);
  });

  it('starts the next run right away for work that waits for nothing, once this run is over', async () => {
    await runWith([], (run) => {
      run.again();
      expect(trigger).not.toHaveBeenCalled();
      return true;
    });
    expect(trigger).toHaveBeenCalledTimes(1);
    await runWith(['a']);
    expect(defects()).toEqual([]);
  });

  describe('a wait that ends by itself', () => {
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());
    const waiting = (...waits: number[]) =>
      runWith([], (run) => {
        waits.forEach((ms) => run.after(ms));
        return true;
      });

    it('starts one run at the end of the earliest wait', async () => {
      await waiting(5_000, 2_000);
      jest.advanceTimersByTime(1_999);
      expect(trigger).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(trigger).toHaveBeenCalledTimes(1);
      // The run it started counts as woken.
      await runWith(['a']);
      expect(defects()).toEqual([]);
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('forgets the wait once a run finds none, keeps it over a run that did not get through', async () => {
      await waiting(1_000);
      await runWith([], () => false);
      jest.advanceTimersByTime(1_000);
      expect(trigger).toHaveBeenCalledTimes(1);
      await waiting(1_000);
      await waiting();
      jest.advanceTimersByTime(1_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('starts nothing after the stop', async () => {
      await waiting(1_000);
      wake.stop();
      await waiting(1_000);
      jest.advanceTimersByTime(5_000);
      expect(trigger).not.toHaveBeenCalled();
    });
  });

  it('wakes and judges nothing for a job run by hand', async () => {
    const plain = new WaystoneWake();
    await plain.run(async () => true);
    await plain.run(async (run) => {
      run.found('block');
      run.again();
      return true;
    });
    expect([log.entries, trigger.mock.calls]).toEqual([[], []]);
  });
});

/**
 * What the jobs tell the event path, with the rows in memory; the statements themselves run in the database specs of
 * the jobs.
 */
describe('the Waystone jobs on the event path', () => {
  type Payment = { id: string; txid: string; signed_tx: string; attempt_height: null; submitted_at: Date | null };
  let node: WaystoneNodeMock;
  let queue: WaystoneQueueMock;
  let log: MemoryLogger;
  let trigger: jest.Mock;
  let wake: WaystoneWake;
  let payments: Payment[];
  let tip: { height: number; hash: string } | undefined;
  let db: SyncDatabase;
  /** The scripts of the live addresses, and every statement of the jobs. */
  let scripts: string[];
  let calls: RecordingDb['calls'];
  let client: WaystoneNodeClient;
  const defects = () => log.entries.filter((entry) => entry.message === DEFECT).map((entry) => entry.fields.found);
  const store = (n: number) => {
    const hex = `02${String(n).padStart(4, '0')}`;
    payments.push({
      id: `payment-${n}`,
      txid: WaystoneQueueMock.txid(hex),
      signed_tx: hex,
      attempt_height: null,
      submitted_at: null,
    });
  };

  beforeEach(async () => {
    node = new WaystoneNodeMock();
    queue = new WaystoneQueueMock();
    log = new MemoryLogger();
    trigger = jest.fn();
    wake = new WaystoneWake(trigger, log);
    payments = [];
    tip = undefined;
    scripts = [];
    const rows = new RecordingDb((sql, params) => {
      if (sql.includes('pg_try_advisory_xact_lock')) {
        return [{ locked: true }];
      }
      if (sql.includes('FROM "waystone_live_address"')) {
        return scripts.map((script) => ({ script_pubkey: script }));
      }
      if (sql.includes('min("attempt_height")')) {
        return [{ earliest: null }];
      }
      if (sql.startsWith('INSERT INTO "waystone_chain_block"')) {
        tip = { height: params[0] as number, hash: params[1] as string };
      } else if (sql.includes('FROM "waystone_chain_block"') && sql.startsWith('SELECT')) {
        return tip ? [tip] : [];
      } else if (sql.includes('SET "submitted_at"')) {
        payments.find((row) => row.id === params[0])!.submitted_at = new Date();
      } else if (sql.startsWith('SELECT') && sql.includes('FROM "waystone_payment"')) {
        // Copies, as a database answers them. The slots: never asked first.
        const rows = payments.map((row) => ({ ...row }));
        return sql.includes('LIMIT')
          ? rows
              .sort((a, b) => Number(!!a.submitted_at) - Number(!!b.submitted_at))
              .slice(0, (params[0] as number | null) ?? undefined)
          : rows;
      } else if (sql.includes('FROM "waystone_grant"')) {
        // One pending grant while the hourly bound is used up, for the job that signs grants.
        if (sql.includes('AS "n"')) return [{ n: GRANTS_PER_HOUR }];
        if (sql.includes('AS "ms"')) return [{ ms: 40 }];
        if (sql.includes('FOR UPDATE')) return [{ id: 'grant', script_pubkey: '5220' }];
        if (sql.includes('min(')) return [{ earliest: null }];
      }
      return [];
    });
    calls = rows.calls;
    db = Object.assign(rows, {
      transaction: (work: (tx: RecordingDb) => Promise<unknown>) => work(rows),
    }) as unknown as SyncDatabase;
    client = new WaystoneNodeClient(await node.listen(), '/c', undefined, async () => MOCK_COOKIE);
  });

  afterEach(async () => {
    wake.stop();
    await node.close();
    await queue.close();
  });

  describe('of the shared mode', () => {
    let run: () => Promise<unknown>;
    let submit: WaystoneSubmitClient;
    const triggered = async (times: number) => {
      for (let n = 0; n < 200 && trigger.mock.calls.length < times; n++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(trigger).toHaveBeenCalledTimes(times);
    };

    beforeEach(async () => {
      submit = new WaystoneSubmitClient(await queue.listen(), '/t', undefined, async () => MOCK_TOKEN);
      const job = waystoneSharedJob(db, client, submit, log, Date.now, null, false, wake);
      run = () => job.run();
      await run();
    });

    it('hands a payment on in the run its event starts, and logs one the interval found', async () => {
      store(1);
      wake.wake();
      await run();
      expect(queue.submitted()).toEqual([payments[0].signed_tx]);
      expect(defects()).toEqual([]);
      store(2);
      await run();
      expect(queue.submitted()).toHaveLength(2);
      expect(defects()).toEqual([['payment']]);
    });

    it('logs a block no event announced, and starts again while the scan is behind the node', async () => {
      node.mineTxids([]);
      await run();
      expect(defects()).toEqual([['block']]);
      expect(trigger).not.toHaveBeenCalled();
      for (let n = 0; n <= MAX_BLOCKS_PER_RUN; n++) {
        node.mineTxids([]);
      }
      wake.wake();
      await run();
      expect(trigger).toHaveBeenCalledTimes(2);
      await run();
      expect(tip?.height).toBe(node.height);
      expect(trigger).toHaveBeenCalledTimes(2);
      expect(defects()).toHaveLength(1);
    });

    it('starts again when more new payments than slots may wait, once', async () => {
      for (let n = 1; n <= SHARED_SUBMIT_BATCH + 1; n++) {
        store(n);
      }
      wake.wake();
      await run();
      expect(queue.submitted()).toHaveLength(SHARED_SUBMIT_BATCH);
      expect(trigger).toHaveBeenCalledTimes(2);
      await run();
      expect(queue.submitted()).toHaveLength(SHARED_SUBMIT_BATCH + 1);
      expect(trigger).toHaveBeenCalledTimes(2);
    });

    it('asks the queue after a block for every payment it has, else only for those of its slots', async () => {
      const all = SHARED_SUBMIT_BATCH + 2;
      for (let n = 1; n <= all; n++) {
        store(n);
      }
      wake.wake();
      await run();
      await run();
      expect(queue.entries.size).toBe(all);
      const lookups = () => queue.requests.splice(0).filter((request) => request.method === 'GET').length;
      lookups();
      node.mineTxids([]);
      wake.wake();
      await run();
      expect(lookups()).toBe(all);
      await run();
      expect(lookups()).toBe(SHARED_SUBMIT_BATCH);
      // The queue has no time at the block: the run after its wait asks for all.
      queue.answer = () => ({ status: 429, body: '{"error":"rate-limited"}', headers: { 'retry-after': '1' } });
      node.mineTxids([]);
      wake.wake();
      const before = trigger.mock.calls.length;
      await run();
      queue.answer = undefined;
      lookups();
      await triggered(before + 1);
      await run();
      expect(lookups()).toBe(all);
      expect(defects()).toEqual([]);
    });

    it('goes on after a 429 with the payments the queue did not answer for since the block', async () => {
      const all = 2 * SHARED_SUBMIT_BATCH + 5;
      for (let n = 1; n <= all; n++) {
        store(n);
      }
      wake.wake();
      for (let n = 0; n < 3; n++) {
        await run();
      }
      expect(queue.entries.size).toBe(all);
      node.mineTxids([]);
      // The queue answers for fewer payments a second than there are.
      const answered: string[] = [];
      let left = 0;
      queue.answer = (_method, path) => {
        if (left === 0) {
          return { status: 429, body: '{"error":"rate-limited"}', headers: { 'retry-after': '1' } };
        }
        left--;
        answered.push(path);
        return undefined;
      };
      wake.wake();
      for (let n = 0; n < 3; n++) {
        left = SHARED_SUBMIT_BATCH;
        const before = trigger.mock.calls.length;
        await run();
        if (n < 2) {
          await triggered(before + 1);
        }
      }
      expect(answered).toHaveLength(all);
      expect(new Set(answered).size).toBe(all);
      // All asked: the next run is one of the slots again.
      left = all;
      await run();
      expect(answered).toHaveLength(all + SHARED_SUBMIT_BATCH);
      expect(defects()).toEqual([]);
    });

    it('writes the height of the node in the transaction of its outputs, as the last statement', async () => {
      const statements: string[] = [];
      const recording = Object.assign(new RecordingDb(() => []), {
        transaction: async (work: (tx: SyncDatabase) => Promise<unknown>) => {
          const query = (sql: string, params: unknown[]) => {
            statements.push(sql);
            return db.query(sql, params);
          };
          const result = await work({ query } as unknown as SyncDatabase);
          statements.push('COMMIT');
          return result;
        },
      }) as unknown as SyncDatabase;
      await waystoneSharedJob(recording, client, submit, log).run();
      const [outputs, height, commit] = statements.slice(-3);
      expect(outputs).toContain('INSERT INTO "waystone_utxo"');
      expect(height).toContain('INSERT INTO "waystone_node_state"');
      expect(commit).toBe('COMMIT');
    });

    it('stores the height the outputs were scanned at, not the one of a longer chain the run started with', async () => {
      const stored = () => calls.filter((call) => call.sql.includes('INTO "waystone_node_state"')).at(-1)?.params;
      expect(stored()).toEqual(['ok', 100, null, 3]);
      scripts = [`5220${'aa'.repeat(32)}`];
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = (params) => {
        node.invalidate(99);
        return scan(params);
      };
      await run();
      expect(node.methods().slice(-1)).toEqual(['scantxoutset']);
      expect(stored()).toEqual(['ok', 98, null, 3]);
    });

    it('starts a run at the end of the Retry-After of the queue, not only with the interval', async () => {
      store(1);
      queue.answer = () => ({ status: 429, body: '{"error":"queue-full"}', headers: { 'retry-after': '1' } });
      wake.wake();
      await run();
      queue.answer = undefined;
      // Another event meanwhile: the run asks nothing of the queue and keeps the end of the wait.
      wake.wake();
      await run();
      expect(queue.entries.size).toBe(0);
      await triggered(3);
      await run();
      expect(queue.entries.size).toBe(1);
      expect(defects()).toEqual([]);
    });

    it('starts a run when the hourly bound of the grants has room again', async () => {
      const reserve = GrantReserve.fromHex('05'.repeat(32));
      await waystoneSharedJob(db, client, submit, log, Date.now, reserve, true, wake).run();
      expect(log.messages('warn')).toContain('waystone grant hourly budget used: grants stay pending');
      await triggered(1);
    });

    it('keeps the event of a run without a node for the run that gets through', async () => {
      node.chain = 'main';
      store(1);
      wake.wake();
      await run();
      node.chain = 'regtest';
      await run();
      expect(queue.submitted()).toHaveLength(1);
      expect(defects()).toEqual([]);
    });
  });

  it('of the isolated mode: works a payment off at its event, and takes its own blocks for no news', async () => {
    const job = waystoneJob(new WaystoneSyncStore(db), client, log, wake);
    await job.run();
    store(1);
    node.txids.set(payments[0].signed_tx, payments[0].txid);
    wake.wake();
    await job.run();
    expect(node.methods()).toContain('generateblock');
    payments = [];
    await job.run();
    expect(defects()).toEqual([]);
    store(2);
    node.txids.set(payments[0].signed_tx, payments[0].txid);
    node.mineTxids([]);
    await job.run();
    expect(defects()).toEqual([['block', 'payment']]);
    expect(trigger).toHaveBeenCalledTimes(1);
  });
});
