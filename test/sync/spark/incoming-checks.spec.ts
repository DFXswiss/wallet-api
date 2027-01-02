import { ClaimLeavesError, WaitingTransfers } from '../../../src/sync/spark/claim-leaves';
import {
  CHECK_BACKOFF_MAX_MS,
  CHECK_PAUSE_MAX_MS,
  CHECK_PAUSE_MS,
  CheckedWallet,
  IncomingChecks,
  MAX_CHECKS_PER_MINUTE,
  MAX_PARALLEL_CHECKS,
  MAX_TRIED,
  newWalletChecks,
} from '../../../src/sync/spark/incoming-checks';
import { MemoryLogger } from '../support/fakes';

/** The rules of the checks alone; how they meet a wallet's queue is in `spark-wallets.spec.ts`. */

const CHECK = 3_000;
const SYNC = 30_000;
const FULL = 60_000;
const NONE: WaitingTransfers = { ids: [], more: false };
const waits = (...ids: string[]): WaitingTransfers => ({ ids, more: false });

const flush = async () => {
  for (let turn = 0; turn < 10; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

function setup(count = 1, checkIntervalMs = CHECK) {
  const clock = { now: 1_800_000_000_000 };
  const log = new MemoryLogger();
  const open: CheckedWallet[] = Array.from({ length: count }, (_, index) => ({
    accountId: `account-${index}`,
    identityPublicKey: `identity-${index}`,
    checks: newWalletChecks(),
  }));
  const syncing = new Set<CheckedWallet>();
  const queueSync = jest.fn((wallet: CheckedWallet) => void syncing.add(wallet));
  /** The questions numbered so far, and the answers told with their numbers. */
  const numbers = { last: 0 };
  const answered = jest.fn();
  const checks = new IncomingChecks<CheckedWallet>({
    checkIntervalMs,
    syncIntervalMs: SYNC,
    fullSyncIntervalMs: FULL,
    openWallets: () => open,
    syncing: (wallet) => syncing.has(wallet),
    queueSync,
    asked: () => ++numbers.last,
    answered,
    log,
    now: () => clock.now,
  });
  /** Every request that was sent: whom it asked for, and when. */
  const sent: { identity: string; at: number }[] = [];
  const send = async (identity: string, admit: () => boolean): Promise<WaitingTransfers> => {
    if (!admit()) {
      throw new ClaimLeavesError('held-back');
    }
    sent.push({ identity, at: clock.now });
    return NONE;
  };
  const source = jest.fn((identity: string, _signal: AbortSignal, admit: () => boolean) => send(identity, admit));
  checks.source = source;
  /** The next check waits for the session of its wallet until the returned function is called; then it sends. */
  const stall = () => {
    let release!: () => void;
    const session = new Promise<void>((resolve) => (release = resolve));
    source.mockImplementationOnce((identity, _signal, admit) => session.then(() => send(identity, admit)));
    return release;
  };
  /** A sync of the wallet from its start to its end; `settled` as its store step found it. */
  const sync = (wallet: CheckedWallet = open[0], settled = true) => {
    checks.syncStarted(wallet);
    syncing.delete(wallet);
    wallet.checks.settled = settled;
  };
  const run = async (afterMs = 0) => {
    clock.now += afterMs;
    checks.run();
    await flush();
  };
  /** One run of `spark.sync` for the wallet: whether it queues a sync. */
  const tick = (wallet: CheckedWallet = open[0]) => !checks.rests(wallet);
  const fails = (code: string) => source.mockRejectedValueOnce(new ClaimLeavesError(code));
  return {
    clock,
    log,
    open,
    wallet: open[0],
    syncing,
    queueSync,
    numbers,
    answered,
    checks,
    source,
    sent,
    stall,
    sync,
    run,
    tick,
    fails,
  };
}

describe('IncomingChecks', () => {
  it('asks nobody without a source, and leaves no wallet alone', async () => {
    const { checks, source, sync, run, tick } = setup();
    checks.source = undefined;
    sync();
    await run();
    expect(source).not.toHaveBeenCalled();
    expect(tick()).toBe(true);
  });

  it('asks once per run for each open wallet, and queues nothing while nothing waits', async () => {
    const { source, sync, run, queueSync, tick } = setup(2);
    sync();
    await run();
    await run(CHECK);
    expect(source.mock.calls.map(([identity]) => identity)).toEqual([
      'identity-0',
      'identity-1',
      'identity-0',
      'identity-1',
    ]);
    expect(queueSync).not.toHaveBeenCalled();
    expect(tick()).toBe(false);
  });

  it('queues one sync for a waiting transfer, and asks nothing more while it is queued or runs', async () => {
    const { wallet, source, sync, run, queueSync } = setup();
    sync();
    source.mockResolvedValue(waits('a'));
    await run();
    expect(queueSync.mock.calls).toEqual([[wallet]]);
    await run(CHECK);
    await run(CHECK);
    expect(source).toHaveBeenCalledTimes(1);
    source.mockResolvedValue(NONE);
    sync();
    await run(CHECK);
    expect(source).toHaveBeenCalledTimes(2);
    expect(queueSync).toHaveBeenCalledTimes(1);
  });

  it('starts no second check of a wallet while one runs', async () => {
    const { source, run } = setup();
    source.mockReturnValueOnce(new Promise(() => undefined));
    await run();
    await run(CHECK);
    expect(source).toHaveBeenCalledTimes(1);
  });

  it('ignores an answer to a question asked before a sync began', async () => {
    const { source, sync, run, queueSync, tick } = setup();
    let answer!: (waiting: WaitingTransfers) => void;
    source.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await run();
    sync();
    answer(waits('a'));
    await flush();
    expect(queueSync).not.toHaveBeenCalled();
    expect(tick()).toBe(true);
  });

  it('takes the answer to a request sent after a sync that ran while the session was read', async () => {
    const { source, sync, run, queueSync } = setup();
    let read!: () => void;
    const session = new Promise<void>((resolve) => (read = resolve));
    source.mockImplementationOnce(async (_identity, _signal, admit) => {
      await session;
      expect(admit()).toBe(true);
      return waits('arrived-after-the-sync');
    });
    await run();
    sync();
    read();
    await flush();
    expect(queueSync).toHaveBeenCalledTimes(1);
  });

  // An event or another question may name a transfer while the session is read: the answer knows it then.
  it('numbers a question when its request is sent, not when its turn came', async () => {
    const { wallet, stall, run, numbers, answered } = setup();
    const release = stall();
    await run();
    const meanwhile = ++numbers.last;
    release();
    await flush();
    expect(answered.mock.calls).toEqual([[wallet, NONE, meanwhile + 1]]);
  });

  describe('a transfer whose claim fails', () => {
    it('is tried again by spark.sync at every run, never by the checks, and a new transfer starts a sync at once', async () => {
      const { source, sync, run, queueSync, tick } = setup();
      sync();
      source.mockResolvedValue(waits('stuck'));
      await run();
      expect(queueSync).toHaveBeenCalledTimes(1);
      for (let round = 0; round < 3; round++) {
        sync();
        for (let check = 0; check < 9; check++) {
          await run(CHECK);
        }
        expect(queueSync).toHaveBeenCalledTimes(1);
        expect(tick()).toBe(true);
      }
      source.mockResolvedValue(waits('stuck', 'new'));
      await run(CHECK);
      expect(queueSync).toHaveBeenCalledTimes(2);
      // Once the stuck one is gone it is forgotten: if it waits again, it is a new one.
      sync();
      source.mockResolvedValue(NONE);
      await run(CHECK);
      source.mockResolvedValue(waits('stuck'));
      await run(CHECK);
      expect(queueSync).toHaveBeenCalledTimes(3);
    });

    it('is remembered while the answer is a full page that may not name it', async () => {
      const { source, sync, run, queueSync, tick } = setup();
      sync();
      source.mockResolvedValue({ ids: ['a', 'b'], more: true });
      await run();
      sync();
      source.mockResolvedValue({ ids: ['b'], more: true });
      await run(CHECK);
      source.mockResolvedValue({ ids: ['a', 'b'], more: true });
      await run(CHECK);
      expect(queueSync).toHaveBeenCalledTimes(1);
      // A full page may hide a new transfer, so it is no quiet answer, also when it names nothing a sync would claim.
      expect(tick()).toBe(true);
      source.mockResolvedValue({ ids: [], more: true });
      await run(CHECK);
      expect(tick()).toBe(true);
    });

    it('is remembered up to a limit, which drops the oldest: new ones on full pages still start a sync', async () => {
      const { wallet, source, sync, run, queueSync, tick } = setup();
      for (let page = 1; page <= 150; page++) {
        const ids = ['stuck', ...Array.from({ length: 9 }, (_, index) => `${page}-${index}`)];
        source.mockResolvedValue({ ids, more: true });
        await run(CHECK);
        expect(queueSync).toHaveBeenCalledTimes(page);
        sync();
      }
      expect(wallet.checks.tried.size).toBe(MAX_TRIED);
      // The page is known as a whole, also the one that has been on it from the start.
      await run(CHECK);
      expect(queueSync).toHaveBeenCalledTimes(150);
      expect(tick()).toBe(true);
    });
  });

  describe('spark.sync leaves a wallet alone', () => {
    it('only while its last sync settled everything and the last answer is quiet and young', async () => {
      const { clock, wallet, checks, sync, run, tick } = setup();
      sync(wallet, false);
      await run();
      expect(tick()).toBe(true);
      sync();
      expect(tick()).toBe(true);
      await run(CHECK);
      expect(tick()).toBe(false);
      clock.now += SYNC - 1;
      expect(tick()).toBe(false);
      clock.now += 1;
      expect(tick()).toBe(true);
      await run();
      await run();
      expect(tick()).toBe(true);
      sync();
      await run();
      expect(tick()).toBe(false);
      checks.sendEnded(wallet);
      expect(tick()).toBe(true);
    });

    it('for at most the full sync interval after its last sync', async () => {
      const { sync, run, tick } = setup();
      sync();
      for (let passed = 0; passed < FULL - CHECK; passed += CHECK) {
        await run(CHECK);
        expect(tick()).toBe(false);
      }
      await run(CHECK);
      expect(tick()).toBe(true);
      sync();
      await run(CHECK);
      expect(tick()).toBe(false);
    });
  });

  describe('a check that fails', () => {
    it('is repeated less and less often, logged once per code, and forgotten with the next answer', async () => {
      const { log, wallet, source, sync, run, fails } = setup();
      sync();
      fails('unreachable');
      await run();
      await run(CHECK);
      expect(source).toHaveBeenCalledTimes(1);
      fails('unreachable');
      await run(CHECK);
      expect(source).toHaveBeenCalledTimes(2);
      await run(4 * CHECK - 1);
      expect(source).toHaveBeenCalledTimes(2);
      source.mockRejectedValueOnce(new Error('db down'));
      await run(1);
      expect(source).toHaveBeenCalledTimes(3);
      expect(log.entries.map(({ level, message, fields }) => [level, message, fields])).toEqual([
        ['warn', 'spark incoming check failed', { account: wallet.accountId, code: 'unreachable' }],
        ['warn', 'spark incoming check failed', { account: wallet.accountId, code: 'unknown' }],
      ]);
      await run(8 * CHECK);
      expect(log.messages('info')).toEqual(['spark incoming check recovered']);
      await run(CHECK);
      expect(source).toHaveBeenCalledTimes(5);
      expect(log.messages('info')).toHaveLength(1);
    });

    it('is repeated at least every five minutes', async () => {
      const { source, wallet, run, fails } = setup();
      wallet.checks.failures = 40;
      fails('grpc-14');
      await run();
      await run(CHECK_BACKOFF_MAX_MS - 1);
      expect(source).toHaveBeenCalledTimes(1);
      await run(1);
      expect(source).toHaveBeenCalledTimes(2);
    });

    it('lets spark.sync sync the wallet at every run again, and makes up at once for a run that left it alone', async () => {
      const { source, sync, run, tick, fails, queueSync } = setup();
      sync();
      // Without a run in between, the next one is early enough.
      await run();
      fails('unreachable');
      await run(CHECK);
      expect(queueSync).not.toHaveBeenCalled();
      expect(tick()).toBe(true);
      sync();
      await run(4 * CHECK);
      expect(source).toHaveBeenCalledTimes(3);
      expect(tick()).toBe(false);
      fails('unreachable');
      await run(CHECK);
      expect(queueSync).toHaveBeenCalledTimes(1);
      expect(tick()).toBe(true);
    });

    it('is not put off while the wallet has no operator session, since nobody is asked then', async () => {
      const { log, source, sync, run, tick, fails } = setup();
      sync();
      fails('no-session');
      await run();
      fails('no-session');
      await run(CHECK);
      expect(source).toHaveBeenCalledTimes(2);
      expect(log.messages('warn')).toEqual(['spark incoming check failed']);
      expect(tick()).toBe(true);
    });
  });

  it('makes up for a run that left the wallet alone when no check came round for a sync interval', async () => {
    const { source, sync, run, tick, queueSync } = setup();
    sync();
    await run();
    expect(tick()).toBe(false);
    source.mockReturnValue(new Promise(() => undefined));
    await run(CHECK);
    await run(SYNC - CHECK - 1);
    expect(queueSync).not.toHaveBeenCalled();
    await run(1);
    expect(queueSync).toHaveBeenCalledTimes(1);
  });

  describe('operators that limit the calls', () => {
    it.each(['grpc-8', 'http-429'])('are asked for no wallet for a while after %s, longer each time', async (code) => {
      const { log, source, sync, run, fails } = setup(2);
      sync();
      fails(code);
      fails(code);
      await run();
      expect(source).toHaveBeenCalledTimes(2);
      // Both answers count as one pause.
      expect(log.entries.map(({ message, fields }) => [message, fields])).toEqual([
        ['spark incoming checks paused', { code, pauseMs: CHECK_PAUSE_MS }],
      ]);
      await run(CHECK_PAUSE_MS - 1);
      expect(source).toHaveBeenCalledTimes(2);
      fails(code);
      fails(code);
      await run(1);
      expect(source).toHaveBeenCalledTimes(4);
      expect(log.entries.at(-1)?.fields).toEqual({ code, pauseMs: 2 * CHECK_PAUSE_MS });
      await run(2 * CHECK_PAUSE_MS);
      expect(source).toHaveBeenCalledTimes(6);
      expect(log.messages('info')).toEqual(['spark incoming checks resumed']);
      // The next pause is a short one again.
      fails(code);
      await run(CHECK);
      expect(log.entries.at(-1)?.fields).toEqual({ code, pauseMs: CHECK_PAUSE_MS });
    });

    it.each(['answer', 'limit'])('pause longer when a resumed run is limited in part, the %s first', async (first) => {
      const { log, source, run, fails } = setup(2);
      fails('grpc-8');
      await run();
      if (first === 'answer') {
        source.mockResolvedValueOnce(NONE);
      }
      fails('grpc-8');
      await run(CHECK_PAUSE_MS);
      expect(source).toHaveBeenCalledTimes(4);
      expect(log.messages('info')).toEqual([]);
      expect(log.entries.at(-1)?.fields).toEqual({ code: 'grpc-8', pauseMs: 2 * CHECK_PAUSE_MS });
    });

    it('get no request of a check that was still reading its session when the pause began', async () => {
      const { log, sent, stall, run, fails } = setup(2);
      const release = stall();
      fails('grpc-8');
      await run();
      release();
      await flush();
      expect(sent).toEqual([]);
      expect(log.messages('warn')).toEqual(['spark incoming checks paused']);
      await run(CHECK_PAUSE_MS);
      expect(sent.map(({ identity }) => identity)).toEqual(['identity-0', 'identity-1']);
    });

    it('are asked first for the wallets whose checks the pause kept from starting', async () => {
      const { source, run, fails } = setup(80);
      fails('grpc-8');
      await run();
      expect(source).toHaveBeenCalledTimes(MAX_PARALLEL_CHECKS);
      source.mockClear();
      await run(CHECK_PAUSE_MS);
      expect(source.mock.calls[0][0]).toBe(`identity-${MAX_PARALLEL_CHECKS}`);
    });

    it('are asked again after ten minutes at the latest', async () => {
      const { log, run, fails } = setup();
      for (let pause = 0; pause < 7; pause++) {
        fails('grpc-8');
        await run(CHECK_PAUSE_MAX_MS);
      }
      expect(log.entries.at(-1)?.fields).toEqual({ code: 'grpc-8', pauseMs: CHECK_PAUSE_MAX_MS });
    });

    it('put every wallet back to a sync at every run, and at once where a run left one alone', async () => {
      const { open, source, sync, run, tick, queueSync } = setup(3);
      open.forEach((wallet) => sync(wallet));
      await run();
      expect(tick(open[0])).toBe(false);
      expect(tick(open[1])).toBe(false);
      let answerSecond!: (waiting: WaitingTransfers) => void;
      source
        .mockRejectedValueOnce(new ClaimLeavesError('grpc-8'))
        .mockReturnValueOnce(new Promise((resolve) => (answerSecond = resolve)));
      await run(CHECK);
      expect(queueSync.mock.calls.map(([wallet]) => wallet)).toEqual([open[0], open[1]]);
      // A quiet answer that comes in during the pause ends no pause and leaves no wallet alone: no check follows it.
      answerSecond(NONE);
      await flush();
      expect(open.map((wallet) => tick(wallet))).toEqual([true, true, true]);
    });
  });

  describe('many open wallets', () => {
    const PER_RUN = (MAX_CHECKS_PER_MINUTE * CHECK) / 60_000;

    it('are asked in turns, at most 800 a minute in all', async () => {
      const { source, run } = setup(2 * PER_RUN + 1);
      expect(PER_RUN).toBe(40);
      const asked = async (afterMs: number) => {
        source.mockClear();
        await run(afterMs);
        return source.mock.calls.map(([identity]) => Number(identity.split('-')[1]));
      };
      const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => from + index);
      expect(await asked(0)).toEqual(range(0, 40));
      expect(await asked(CHECK)).toEqual(range(40, 80));
      expect(await asked(CHECK)).toEqual([80, ...range(0, 39)]);
    });

    it.each([3, 7, 8, 9])('get at most 800 requests in any 60 seconds, checked every %p seconds', async (seconds) => {
      const { log, sent, run } = setup(1000, seconds * 1000);
      for (let passed = 0; passed <= 120; passed += seconds) {
        await run(seconds * 1000);
      }
      const inMinuteFrom = (start: number) => sent.filter(({ at }) => at >= start && at < start + 60_000).length;
      const times = [...new Set(sent.map(({ at }) => at))];
      expect(Math.max(...times.map(inMinuteFrom))).toBe(MAX_CHECKS_PER_MINUTE);
      expect(log.entries).toEqual([]);
    });

    it('count when the request is sent: a check that waited too long sends none and goes first in the next run', async () => {
      const { log, sent, stall, run } = setup(1000);
      const releases = Array.from({ length: MAX_PARALLEL_CHECKS - 1 }, stall);
      await run();
      expect(sent).toHaveLength(PER_RUN - releases.length);
      for (let passed = CHECK; passed <= 60_000; passed += CHECK) {
        await run(CHECK);
      }
      const before = sent.length;
      expect(before).toBe(PER_RUN - releases.length + MAX_CHECKS_PER_MINUTE);
      releases.forEach((release) => release());
      await flush();
      expect(sent).toHaveLength(before);
      expect(log.entries).toEqual([]);
      await run(CHECK);
      expect(sent.slice(before, before + releases.length).map(({ identity }) => identity)).toEqual([
        'identity-0',
        'identity-1',
        'identity-2',
        'identity-3',
      ]);
    });

    it('are asked at most five at a time; one that is synced, closed or paused while it waits is not asked', async () => {
      const { open, source, syncing, checks, run } = setup(MAX_PARALLEL_CHECKS + 3);
      const answers: ((waiting: WaitingTransfers) => void)[] = [];
      source.mockImplementation(() => new Promise((resolve) => answers.push(resolve)));
      await run();
      expect(source).toHaveBeenCalledTimes(MAX_PARALLEL_CHECKS);
      syncing.add(open[5]);
      checks.stop(open[6]);
      answers.splice(0).forEach((answer) => answer(NONE));
      await flush();
      expect(source.mock.calls.slice(MAX_PARALLEL_CHECKS).map(([identity]) => identity)).toEqual(['identity-7']);

      const paused = setup(MAX_PARALLEL_CHECKS + 1);
      paused.fails('grpc-8');
      await paused.run();
      expect(paused.source).toHaveBeenCalledTimes(MAX_PARALLEL_CHECKS);
    });
  });

  it.each(['a sync is queued', 'the wallet closes'])(
    'sends no request when %s while the check still reads its session',
    async (event) => {
      const { log, wallet, syncing, checks, sent, stall, run } = setup();
      const release = stall();
      await run();
      if (event === 'the wallet closes') {
        checks.stop(wallet);
      } else {
        syncing.add(wallet);
      }
      release();
      await flush();
      expect(sent).toEqual([]);
      expect(log.entries).toEqual([]);
    },
  );

  it('ends the check of a wallet that closes, and neither its answer nor its failure has an effect', async () => {
    for (const outcome of ['answer', 'failure'] as const) {
      const { log, wallet, checks, source, sync, run, queueSync } = setup();
      // A wallet without a check has nothing to end.
      checks.stop(wallet);
      sync();
      let end!: () => void;
      source.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            end = () => (outcome === 'answer' ? resolve(waits('a')) : reject(new ClaimLeavesError('unreachable')));
          }),
      );
      await run();
      const signal = source.mock.calls[0][1];
      expect(signal.aborted).toBe(false);
      checks.stop(wallet);
      expect(signal.aborted).toBe(true);
      end();
      await flush();
      expect(queueSync).not.toHaveBeenCalled();
      expect(log.entries).toEqual([]);
    }
  });
});
