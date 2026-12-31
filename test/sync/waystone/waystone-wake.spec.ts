import type { SyncDatabase } from '../../../src/sync/database';
import { waystoneJob } from '../../../src/sync/waystone/waystone-job';
import { WaystoneNodeClient } from '../../../src/sync/waystone/waystone-node-client';
import { GrantReserve } from '../../../src/sync/waystone/waystone-grant-reserve';
import { GRANTS_PER_HOUR, MAX_BLOCKS_PER_RUN, waystoneSharedJob } from '../../../src/sync/waystone/waystone-shared-job';
import { SHARED_SUBMIT_BATCH } from '../../../src/sync/waystone/waystone-shared-store';
import { WaystoneSyncStore } from '../../../src/sync/waystone/waystone-store';
import { WaystoneSubmitClient } from '../../../src/sync/waystone/waystone-submit-client';
import { WaystoneStopped } from '../../../src/sync/waystone/waystone-http';
import { RETRY_MAX_MS, RETRY_MIN_MS, WaystoneRun, WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { pollUntil } from '../../support/poll';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock } from '../support/waystone-node-mock';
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
      run.found('block', ['b1']);
      return true;
    });
    await runWith(['a']);
    expect(defects()).toEqual([['warn', DEFECT, { found: ['block', 'payment'] }]]);
  });

  it('takes a kind the run looked for in vain for no news', async () => {
    await runWith([]);
    await runWith([], (run) => {
      run.found('block', []);
      return true;
    });
    expect(defects()).toEqual([]);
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

  describe.each<[string, () => boolean]>([
    ['did not get through', () => false],
    [
      'failed',
      () => {
        throw new Error('database gone');
      },
    ],
  ])('a run that %s', (_case, end) => {
    const ended = (ids: string[], more: (run: WaystoneRun) => void = () => undefined) =>
      runWith(ids, (run) => {
        more(run);
        return end();
      }).catch(() => undefined);

    it('logs what it found and no event announced, once, also over the runs after it', async () => {
      await runWith([]);
      await ended(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
      await ended(['a']);
      await runWith(['a']);
      expect(defects()).toHaveLength(1);
      await runWith(['a', 'b']);
      expect(defects()).toHaveLength(2);
    });

    it('keeps its event for the run that gets through', async () => {
      await runWith([]);
      wake.wake();
      await ended(['a']);
      await ended(['a']);
      await runWith(['a']);
      expect(defects()).toEqual([]);
    });

    it('keeps no event for other news of a kind it looked at, over any number of runs', async () => {
      const block = (id: string) => (run: WaystoneRun) => run.found('block', [id]);
      await runWith([]);
      wake.wake();
      await ended(['a'], block('b1'));
      await ended(['a'], block('b1'));
      expect(defects()).toEqual([]);
      await ended(['a'], block('b2'));
      expect(defects()).toEqual([['warn', DEFECT, { found: ['block'] }]]);
      await runWith(['a', 'c'], (run) => {
        block('b2')(run);
        return true;
      });
      expect(defects().slice(1)).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
    });

    it('keeps its event for a kind it did not come to, until a run looks at it', async () => {
      await runWith([]);
      wake.wake();
      await ended(['a']);
      await ended(['a'], (run) => run.found('block', ['b1']));
      expect(defects()).toEqual([]);
      await ended(['a'], (run) => run.found('block', ['b2']));
      expect(defects()).toEqual([['warn', DEFECT, { found: ['block'] }]]);
    });

    it('takes an event that arrives during it as the one that announced its news', async () => {
      await runWith([]);
      await ended(['a'], () => wake.wake());
      await runWith(['a']);
      expect(defects()).toEqual([]);
    });

    it('is no event for what comes after it', async () => {
      await runWith([]);
      await ended([]);
      await runWith(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
    });
  });

  it('takes what a run left as known, and nothing it found before', async () => {
    const block = (start: string, end: string) =>
      wake.run(async (run) => {
        run.open('block', [start]);
        run.left('block', [end]);
        return true;
      });
    await block('a', 'b');
    await block('b', 'b');
    expect(defects()).toEqual([]);
    // Back to the block the run started with.
    await block('a', 'a');
    expect(defects()).toEqual([['warn', DEFECT, { found: ['block'] }]]);
  });

  it('ends a run the stop of the service ended without a failure', async () => {
    await wake.run(async () => {
      wake.stop();
      throw new WaystoneStopped();
    });
    expect(defects()).toEqual([['info', 'waystone run ended by the stop of the service', {}]]);
  });

  it('knows the work a run opened itself', async () => {
    await runWith([], (run) => {
      run.opened('payment', ['a']);
      // A kind the run did not look at before.
      run.opened('grant', ['g']);
      return true;
    });
    await runWith(['a'], (run) => {
      run.open('grant', ['g']);
      return true;
    });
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
      // The end of a wait is no event, so the run it started is judged.
      await runWith(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it('forgets the wait once a run finds none, keeps it over a run that did not get through', async () => {
      await waiting(400);
      await runWith([], () => false);
      jest.advanceTimersByTime(400);
      expect(trigger).toHaveBeenCalledTimes(1);
      await waiting(1_000);
      await waiting();
      jest.advanceTimersByTime(10_000);
      expect(trigger).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (run: WaystoneRun) => boolean]>([
      ['did not get through', () => false],
      [
        'asks for a retry',
        (run) => {
          run.retry();
          return true;
        },
      ],
    ])('tries a run that %s again, later each time, and at once again after one that got through', async (_c, end) => {
      const pauses = [500, 1_000, 2_000, 4_000, RETRY_MAX_MS, RETRY_MAX_MS];
      for (const [n, pause] of [...pauses, RETRY_MIN_MS].entries()) {
        if (n === pauses.length) {
          await runWith([]);
        }
        await runWith([], end);
        jest.advanceTimersByTime(pause - 1);
        expect(trigger).toHaveBeenCalledTimes(n);
        jest.advanceTimersByTime(1);
        expect(trigger).toHaveBeenCalledTimes(n + 1);
      }
      // The retry is no event, so a run it starts is judged.
      await runWith([]);
      await runWith([], end);
      jest.advanceTimersByTime(RETRY_MIN_MS);
      await runWith(['a']);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['payment'] }]]);
    });

    it('takes the work of a run that asks for a retry as known, and logs a rejection nobody announced', async () => {
      const retried = (rejected: string[]) =>
        runWith(['a'], (run) => {
          run.found('rejection', rejected);
          run.retry();
          return true;
        });
      await runWith([]);
      wake.wake();
      await retried([]);
      await retried([]);
      expect(defects()).toEqual([]);
      await retried(['a']);
      await retried([]);
      expect(defects()).toEqual([['warn', DEFECT, { found: ['rejection'] }]]);
    });

    it('starts nothing after the stop', async () => {
      await waiting(1_000);
      await runWith([], () => false);
      wake.stop();
      await waiting(1_000);
      await runWith([], () => false);
      jest.advanceTimersByTime(10_000);
      expect(trigger).not.toHaveBeenCalled();
    });
  });

  it('wakes and judges nothing for a job run by hand', async () => {
    const plain = new WaystoneWake();
    await plain.run(async () => true);
    await plain.run(async (run) => {
      run.found('block', ['b1']);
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
  /** The scanned blocks, lowest first. */
  let chain: { height: number; hash: string }[];
  /** The grants signed within the hour; one more is pending. */
  let grantsSigned: number;
  let db: SyncDatabase;
  /** The scripts of the live addresses, and every statement of the jobs. */
  let scripts: string[];
  let calls: RecordingDb['calls'];
  let client: WaystoneNodeClient;
  let nodePort: number;
  const defects = () => log.entries.filter((entry) => entry.message === DEFECT).map((entry) => entry.fields.found);
  /** The last state of the node a job wrote: status, height and reason. */
  const stored = () =>
    calls
      .filter((call) => call.sql.includes('INTO "waystone_node_state"'))
      .at(-1)
      ?.params.slice(0, 3);
  const SCRIPT = `5220${'aa'.repeat(32)}`;
  const OTHER = 'cd'.repeat(32);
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
    chain = [];
    grantsSigned = GRANTS_PER_HOUR;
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
        chain.push({ height: params[0] as number, hash: params[1] as string });
      } else if (sql.startsWith('DELETE FROM "waystone_chain_block"')) {
        const bound = params[0] as number;
        chain = chain.filter((block) =>
          sql.includes('"height" > $1') ? block.height <= bound : block.height >= bound,
        );
      } else if (sql.includes('FROM "waystone_chain_block"') && sql.startsWith('SELECT')) {
        return [...chain].reverse();
      } else if (sql.includes(`"waystone_payment" SET "status" = 'rejected'`)) {
        payments = payments.filter((row) => row.id !== params[0]);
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
        // One pending grant, for the job that signs grants.
        if (sql.includes('AS "n"')) return [{ n: grantsSigned }];
        if (sql.includes('AS "ms"')) return [{ ms: 40 }];
        if (sql.includes('FOR UPDATE')) return [{ id: 'grant', script_pubkey: '5220' }];
        if (sql.includes('min(')) return [{ earliest: null }];
      }
      return [];
    });
    calls = rows.calls;
    db = Object.assign(rows, {
      transaction: async (work: (tx: RecordingDb) => Promise<unknown>) => {
        const before = [...chain];
        try {
          return await work(rows);
        } catch (error) {
          chain = before;
          throw error;
        }
      },
    }) as unknown as SyncDatabase;
    nodePort = await node.listen();
    client = new WaystoneNodeClient(nodePort, '/c', undefined, async () => MOCK_COOKIE);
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
      expect(chain.at(-1)?.height).toBe(node.height);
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
      expect(stored()).toEqual(['ok', 100, null]);
      scripts = [SCRIPT];
      const scan = node.handlers.scantxoutset;
      node.handlers.scantxoutset = (params) => {
        node.invalidate(99);
        return scan(params);
      };
      await run();
      expect(node.methods().slice(-1)).toEqual(['scantxoutset']);
      expect(stored()).toEqual(['ok', 98, null]);
    });

    describe('when the tip is another block for a moment, between two calls of the watch', () => {
      /** The outputs of the run after this are read at a block the blocks of the run do not hold. */
      const otherTip = (withAddress: boolean) => {
        const { scantxoutset, getblockchaininfo } = node.handlers;
        if (withAddress) {
          node.handlers.scantxoutset = () => ({ success: true, height: 101, bestblock: OTHER, unspents: [] });
        } else {
          let asked = 0;
          node.handlers.getblockchaininfo = (params) => ({
            ...(getblockchaininfo(params) as object),
            ...(asked++ === 0 ? {} : { blocks: 101, bestblockhash: OTHER }),
          });
        }
        return () => Object.assign(node.handlers, { scantxoutset, getblockchaininfo });
      };

      it.each([
        ['with a live address', true],
        ['without one', false],
      ])('starts the next run at once, which stores the outputs again, and logs it (%s)', async (_case, address) => {
        if (address) {
          scripts = [SCRIPT];
          wake.wake();
          await run();
        }
        trigger.mockClear();
        const back = otherTip(address);
        await run();
        expect(chain.at(-1)).toEqual({ height: 100, hash: node.blockHash(100) });
        expect(stored()).toEqual(['ok', 101, null]);
        expect(defects()).toEqual([['block']]);
        expect(trigger).toHaveBeenCalledTimes(1);
        back();
        await run();
        expect(stored()).toEqual(['ok', 100, null]);
        await run();
        expect(defects()).toHaveLength(1);
        expect(trigger).toHaveBeenCalledTimes(1);
      });

      it('starts the next run at once in a run an event started too, and logs nothing', async () => {
        const back = otherTip(false);
        wake.wake();
        await run();
        expect(trigger).toHaveBeenCalledTimes(2);
        back();
        await run();
        expect(stored()).toEqual(['ok', 100, null]);
        expect(trigger).toHaveBeenCalledTimes(2);
        expect(defects()).toEqual([]);
      });

      it('signs no grant from outputs of the other block', async () => {
        grantsSigned = 0;
        const reserve = GrantReserve.fromHex('05'.repeat(32));
        const job = waystoneSharedJob(db, client, submit, log, Date.now, reserve, true, wake);
        const low = 'waystone grant reserve low: grants stay pending';
        const back = otherTip(true);
        await job.run();
        expect(node.methods()).toContain('scantxoutset');
        expect(log.messages()).toEqual([DEFECT]);
        expect(trigger).toHaveBeenCalledTimes(1);
        back();
        await job.run();
        expect(log.messages()).toEqual([DEFECT, low]);
      });

      it('finds and logs a block that left the chain unseen, also one of the same height', async () => {
        const other = node.mineTxids([]);
        wake.wake();
        await run();
        expect(chain.at(-1)).toEqual({ height: 101, hash: other });
        node.invalidate(101);
        const replaced = node.mineTxids([]);
        await run();
        expect(chain.at(-1)).toEqual({ height: 101, hash: replaced });
        node.invalidate(101);
        await run();
        expect(chain.at(-1)).toEqual({ height: 100, hash: node.blockHash(100) });
        expect(stored()).toEqual(['ok', 100, null]);
        expect(defects()).toEqual([['block'], ['block']]);
      });
    });

    it('starts the next run at once when the chain moved at the first block it reads', async () => {
      node.mineTxids([]);
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => ({ ...(getblock(params) as object), previousblockhash: OTHER });
      await run();
      expect(log.messages('warn')).toEqual(['waystone shared chain moved during the scan', DEFECT]);
      expect(defects()).toEqual([['block']]);
      expect(trigger).toHaveBeenCalledTimes(1);
      node.handlers.getblock = getblock;
      await run();
      expect(chain.at(-1)?.height).toBe(101);
      expect(trigger).toHaveBeenCalledTimes(1);
      expect(defects()).toHaveLength(1);
    });

    it('tries again soon after an error answer in the run, such as a chain that became shorter', async () => {
      node.mineTxids([]);
      const { getblockhash } = node.handlers;
      node.handlers.getblockhash = (params) => {
        if (params[0] === 101) {
          throw new MockRpcError('Block height out of range');
        }
        return getblockhash(params);
      };
      await run();
      expect(stored()).toEqual(['unavailable', null, 'Block height out of range']);
      await pollUntil(() => trigger.mock.calls.length === 1);
      node.handlers.getblockhash = getblockhash;
      await run();
      expect(stored()).toEqual(['ok', 101, null]);
      expect(defects()).toEqual([['block']]);
    });

    it('takes a block without its parent for an error answer, and pauses before the next run', async () => {
      node.mineTxids([]);
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => ({ ...(getblock(params) as object), previousblockhash: undefined });
      await run();
      expect(stored()).toEqual(['unavailable', null, 'the node answered getblock with a malformed result']);
      expect(trigger).not.toHaveBeenCalled();
      await pollUntil(() => trigger.mock.calls.length === 1);
      node.handlers.getblock = getblock;
      await run();
      expect(stored()).toEqual(['ok', 101, null]);
    });

    it.each<[string, () => unknown[]]>([
      ['another process holds the lock', () => [{ locked: false }]],
      [
        'the database fails',
        () => {
          throw new Error('database gone');
        },
      ],
    ])('tries again soon when %s, and keeps the event', async (_case, answer) => {
      store(1);
      wake.wake();
      // The first statement of a run takes the lock.
      const query = jest.spyOn(db, 'query').mockImplementationOnce(async () => answer() as never[]);
      await run().catch(() => undefined);
      expect(query.mock.calls.map(([sql]) => sql)).toEqual([expect.stringContaining('pg_try_advisory_xact_lock')]);
      expect(queue.submitted()).toEqual([]);
      await pollUntil(() => trigger.mock.calls.length === 2);
      await run();
      expect(queue.submitted()).toHaveLength(1);
      expect(defects()).toEqual([]);
    });

    it('tries again soon after an unreachable queue, and keeps the event', async () => {
      store(1);
      queue.answer = () => ({ status: 503, body: '{}' });
      wake.wake();
      await run();
      expect(log.messages('warn')).toEqual(['waystone submission queue unavailable: payments stay queued']);
      expect(stored()).toEqual(['ok', 100, null]);
      await pollUntil(() => trigger.mock.calls.length === 2);
      queue.answer = undefined;
      await run();
      expect(queue.entries.size).toBe(1);
      expect(defects()).toEqual([]);
    });

    describe('while the queue is down', () => {
      const down = () => ({ status: 503, body: '{}' });
      /** The queue answers again, and has rejected the payment. */
      const rejects = (id: string) => {
        const { txid } = payments.find((payment) => payment.id === id)!;
        queue.answer = (method, path) =>
          method === 'GET' && path.endsWith(txid)
            ? { status: 200, body: JSON.stringify({ txid, status: 'rejected' }) }
            : undefined;
      };

      it('logs a block no event announced, once', async () => {
        store(1);
        queue.answer = down;
        wake.wake();
        await run();
        expect(defects()).toEqual([]);
        node.mineTxids([]);
        await run();
        expect(defects()).toEqual([['block']]);
        await run();
        await run();
        expect(defects()).toHaveLength(1);
      });

      it('logs a rejection no event announced, once the queue answers again', async () => {
        store(1);
        wake.wake();
        await run();
        store(2);
        queue.answer = down;
        wake.wake();
        await run();
        rejects('payment-1');
        await run();
        expect(payments.map((payment) => payment.id)).toEqual(['payment-2']);
        expect(defects()).toEqual([['rejection']]);
      });

      it('takes a rejection for announced by the block the queue could not be asked about', async () => {
        store(1);
        wake.wake();
        await run();
        node.mineTxids([]);
        queue.answer = down;
        wake.wake();
        await run();
        await run();
        rejects('payment-1');
        await run();
        expect(payments).toEqual([]);
        expect(defects()).toEqual([]);
      });
    });

    it('logs a block no event announced in the run at the end of the Retry-After', async () => {
      store(1);
      queue.answer = () => ({ status: 429, body: '{"error":"queue-full"}', headers: { 'retry-after': '1' } });
      wake.wake();
      await run();
      queue.answer = undefined;
      node.mineTxids([]);
      await triggered(2);
      await run();
      expect(queue.entries.size).toBe(1);
      expect(defects()).toEqual([['block']]);
    });

    it.each([
      ['rejects', 202],
      ['refuses', 400],
    ])('logs a payment the queue forgot and %s when it is handed over again', async (_case, status) => {
      store(1);
      wake.wake();
      await run();
      const { txid } = payments[0];
      queue.answer = (method) =>
        method === 'GET' ? { status: 404, body: '{}' } : { status, body: JSON.stringify({ txid, status: 'rejected' }) };
      await run();
      expect(payments).toEqual([]);
      expect(defects()).toEqual([['rejection']]);
      // A payment refused at its first submission is announced by its own event.
      store(2);
      queue.answer = () => ({ status: 400, body: '{}' });
      wake.wake();
      await run();
      expect(payments).toEqual([]);
      expect(defects()).toHaveLength(1);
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

  describe('of the isolated mode', () => {
    let run: () => Promise<unknown>;

    beforeEach(async () => {
      const job = waystoneJob(new WaystoneSyncStore(db), client, log, wake);
      run = () => job.run();
      await run();
    });

    it('logs a block replaced by another of the same height, and the way back to a block it left', async () => {
      const first = node.handlers.getblockchaininfo;
      node.invalidate(100);
      node.mineTxids([]);
      await run();
      expect(defects()).toEqual([['block']]);
      await run();
      expect(defects()).toHaveLength(1);
      node.handlers.getblockchaininfo = (params) => ({ ...(first(params) as object), bestblockhash: OTHER });
      await run();
      node.handlers.getblockchaininfo = first;
      await run();
      expect(defects()).toEqual([['block'], ['block'], ['block']]);
    });

    it('starts the next run at once when the outputs were read at another block than the one it ends with', async () => {
      scripts = [SCRIPT];
      wake.wake();
      await run();
      const { scantxoutset } = node.handlers;
      node.handlers.scantxoutset = () => ({ success: true, height: 101, bestblock: OTHER, unspents: [] });
      trigger.mockClear();
      await run();
      expect([defects(), trigger.mock.calls.length]).toEqual([[['block']], 1]);
      node.handlers.scantxoutset = scantxoutset;
      await run();
      expect([defects(), trigger.mock.calls.length]).toEqual([[['block']], 1]);
      expect(stored()).toEqual(['ok', 100, null]);
    });

    it.each([
      ['with a live address', true, 1],
      ['without one', false, 0],
    ])('logs a block the run did not mine that comes under it, once (%s)', async (_case, address, started) => {
      if (address) {
        scripts = [SCRIPT];
        wake.wake();
        await run();
      }
      trigger.mockClear();
      const { getblockchaininfo } = node.handlers;
      let asked = 0;
      node.handlers.getblockchaininfo = (params) => {
        // The second call is the one at the end of the run.
        if (++asked === 2) {
          node.mineTxids([]);
        }
        return getblockchaininfo(params);
      };
      await run();
      expect(defects()).toEqual([['block']]);
      expect(stored()).toEqual(['ok', 101, null]);
      expect(trigger).toHaveBeenCalledTimes(started);
      await run();
      await run();
      expect(defects()).toHaveLength(1);
    });

    it.each<[string, boolean, string[][]]>([
      ['takes the block it mined itself for no news', false, []],
      ['logs a block of another miner below the one it mined itself', true, [['block']]],
    ])('in a run no event started: %s', async (_case, foreign, found) => {
      store(1);
      const { generateblock } = node.handlers;
      // The payment stays queued, so the next run knows it.
      node.handlers.generateblock = () => null;
      wake.wake();
      await run();
      node.handlers.generateblock = (params) => {
        if (foreign) {
          node.mineTxids([]);
        }
        return generateblock(params);
      };
      await run();
      expect(stored()).toEqual(['ok', foreign ? 102 : 101, null]);
      payments = [];
      await run();
      expect(defects()).toEqual(found);
    });

    it('keeps a payment queued when the node names no block for it, and tries again soon', async () => {
      store(1);
      node.handlers.generateblock = () => null;
      wake.wake();
      await run();
      expect(payments).toHaveLength(1);
      expect(log.entries.map((entry) => [entry.message, entry.fields.reason])).toEqual([
        ['waystone payment stays queued', 'the node answered generateblock with a malformed result'],
      ]);
      expect(stored()).toEqual(['ok', 100, null]);
      await pollUntil(() => trigger.mock.calls.length === 2);
    });

    it('tries a payment again soon that an error answer left queued', async () => {
      store(1);
      const { getblock } = node.handlers;
      node.handlers.getblock = () => {
        throw new MockRpcError('Block not available');
      };
      wake.wake();
      await run();
      expect(log.messages('warn')).toEqual(['waystone payment stays queued']);
      await pollUntil(() => trigger.mock.calls.length === 2);
      node.handlers.getblock = getblock;
    });
  });

  it.each(['shared', 'isolated'])(
    'a stop ends a run of the %s mode in its open call, and never takes the node for lost',
    async (mode) => {
      const stopping = new AbortController();
      const stoppable = new WaystoneNodeClient(
        nodePort,
        '/c',
        undefined,
        async () => MOCK_COOKIE,
        undefined,
        undefined,
        stopping.signal,
      );
      const submit = new WaystoneSubmitClient(await queue.listen(), '/t', undefined, async () => MOCK_TOKEN);
      const job =
        mode === 'shared'
          ? waystoneSharedJob(db, stoppable, submit, log, Date.now, null, false, wake)
          : waystoneJob(new WaystoneSyncStore(db), stoppable, log, wake);
      scripts = [SCRIPT];
      node.handlers.scantxoutset = () => new Promise(() => undefined);
      const running = job.run();
      await pollUntil(() => node.methods().includes('scantxoutset'));
      wake.stop();
      stopping.abort();
      await running;
      expect(calls.some((call) => call.params.includes('unavailable'))).toBe(false);
      expect(log.messages()).toEqual(['waystone run ended by the stop of the service']);
      expect(trigger).not.toHaveBeenCalled();
    },
  );
});
