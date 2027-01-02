import { SyncDatabase } from '../../../src/sync/database';
import { RunningSync, SyncModuleFactory, coreModule, independentModule, startSync } from '../../../src/sync/sync-app';
import { WAYSTONE_SHARED_JOB } from '../../../src/sync/waystone/waystone-shared-job';
import { waystoneModule } from '../../../src/sync/waystone/waystone.module';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, WaystoneNodeMock } from '../support/waystone-node-mock';

// The rest of the sync service beside a Waystone node that is away, silent or answers nonsense (docs/sync-service.md,
// "Shared mode", "Apart from the other jobs"). The node is a function or a mock of the test, the database a fake pool.

const ENV = {
  SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1:1/none',
  SYNC_HEALTH_HOST: '127.0.0.1',
  SYNC_HEALTH_PORT: '0',
  WAYSTONE_REGTEST_MODE: 'shared',
  WAYSTONE_SHARED_NODE_RPC_PORT: '28443',
  WAYSTONE_SHARED_NODE_COOKIE_PATH: '/run/waystone/rpc.login',
  WAYSTONE_SHARED_SUBMIT_PORT: '28480',
  WAYSTONE_SHARED_SUBMIT_TOKEN_PATH: '/run/waystone/submit.token',
};

type Answer = { status: number; body: string };

type Options = { port?: number; runLimitMs?: number; connect?: () => Promise<unknown> };

/**
 * The sync service of `environment` with a job of real value beside the Waystone job; `post` is the node, or without it
 * the one that listens on `port`.
 */
async function start(environment: string, post: (() => Promise<Answer>) | undefined, options: Options = {}) {
  const pool = {
    query: jest.fn(async () => ({ rows: [] })),
    connect: jest.fn(),
    end: jest.fn(async () => undefined),
  };
  // The pool of the Waystone job alone.
  const own = { query: jest.fn(), connect: jest.fn(options.connect as any), end: jest.fn(async () => undefined) };
  const other = jest.fn(async () => undefined);
  const call = jest.fn();
  const log = new MemoryLogger();
  const beside: SyncModuleFactory = () => ({ jobs: [{ name: 'beside', intervalMs: 1, run: other }] });
  const waystone = waystoneModule({
    enabled: () => true,
    grantEnabled: () => false,
    networkEnabled: () => true,
    readCookie: async () => MOCK_COOKIE,
    post,
    call,
    runLimitMs: options.runLimitMs,
    listenClient: () => new FakeListenClient(),
    connect: () => new SyncDatabase(own as any),
  });
  const nodePort = options.port === undefined ? {} : { WAYSTONE_SHARED_NODE_RPC_PORT: String(options.port) };
  const running = await startSync(
    { ...ENV, ...nodePort, ENVIRONMENT: environment },
    { connect: () => new SyncDatabase(pool as any), log, modules: [coreModule, independentModule(waystone), beside] },
  );
  return { running, other, call, pool, own, log };
}

const health = async (running: RunningSync) => {
  const response = await fetch(`http://127.0.0.1:${running.port}/health`);
  return { code: response.status, body: (await response.json()) as { status: string; jobs: { job: string }[] } };
};

describe.each(['stg', 'prd'])('the sync service of %s beside a broken Waystone node', (environment) => {
  it('starts and runs every other job while the node never answers', async () => {
    const waiting: ((error: Error) => void)[] = [];
    let ended = false;
    const post = jest.fn(
      () =>
        new Promise<Answer>((_resolve, reject) => {
          if (ended) {
            reject(new Error('ended'));
          } else {
            waiting.push(reject);
          }
        }),
    );
    // The start is through before the node answered anything.
    const { running, other, call, pool, own } = await start(environment, post);
    try {
      await pollUntil(() => post.mock.calls.length > 0);
      const before = other.mock.calls.length;
      await pollUntil(() => other.mock.calls.length >= before + 5);
      expect(waiting.length).toBeGreaterThan(0);
      expect((await health(running)).code).toBe(200);
      // The silent node holds no connection, and nothing goes to the submission queue.
      expect(pool.connect).not.toHaveBeenCalled();
      expect(own.connect).not.toHaveBeenCalled();
      expect(call).not.toHaveBeenCalled();
    } finally {
      ended = true;
      waiting.forEach((reject) => reject(new Error('ended')));
      await running.stop();
    }
    expect(own.end).toHaveBeenCalledTimes(1);
  });

  it('gives its one connection back when the node answers slowly forever, with every other job running', async () => {
    const node = new WaystoneNodeMock();
    const port = await node.listen();
    // Read in the transaction of the run: the block of the tip.
    node.dripping.add('getblock');
    let held = 0;
    let most = 0;
    // The runs of the other job at the begin and at the end of the time the connection was held.
    const otherRuns: number[] = [];
    let countOther = () => 0;
    /** The states of the node the job recorded. */
    const states: unknown[] = [];
    const client = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('INSERT INTO "waystone_node_state"')) {
          states.push(params[0]);
        }
        return { rows: sql.includes('pg_try_advisory_xact_lock') ? [{ locked: true }] : [] };
      },
      release: () => {
        held -= 1;
        otherRuns.push(countOther());
      },
    };
    const { running, other, call, pool, log } = await start(environment, undefined, {
      port,
      runLimitMs: 1000,
      connect: async () => {
        held += 1;
        most = Math.max(most, held);
        otherRuns.push(countOther());
        return client;
      },
    });
    countOther = () => other.mock.calls.length;
    try {
      // The run ends by its time limit although the node still sends.
      await pollUntil(() => otherRuns.length >= 2 && held === 0);
      expect(most).toBe(1);
      // It is the job's own connection, never one of the pool the other jobs share.
      expect(pool.connect).not.toHaveBeenCalled();
      expect(otherRuns[1]).toBeGreaterThan(otherRuns[0]);
      // The run failed, which the state of the job shows; the node answered in it, so the routes stay open.
      await pollUntil(() => log.messages('error').includes('sync job failed'));
      expect(new Set(states)).toEqual(new Set(['ok']));
      expect(log.messages('warn')).not.toContain('waystone shared node unavailable');
      expect((await health(running)).code).toBe(200);
      expect(call).not.toHaveBeenCalled();
    } finally {
      await running.stop();
      await node.close();
    }
  });

  it('records an unreachable node and answers /health ok with every other job running', async () => {
    const statements: string[] = [];
    let held = 0;
    const client = {
      query: async (sql: string) => {
        statements.push(sql);
        return { rows: [] };
      },
      release: () => {
        held -= 1;
      },
    };
    const connect = async () => {
      held += 1;
      return client;
    };
    const away = async (): Promise<Answer> => {
      throw new Error('ECONNREFUSED');
    };
    const { running, other, call, log } = await start(environment, away, { connect });
    try {
      await pollUntil(() => log.messages('warn').includes('waystone shared node unavailable'));
      const before = other.mock.calls.length;
      await pollUntil(() => other.mock.calls.length >= before + 5);
      const { code, body } = await health(running);
      expect(code).toBe(200);
      expect(body.jobs.map((job) => job.job)).toEqual(['database', WAYSTONE_SHARED_JOB, 'beside']);
      // The run opened no transaction but the short one that writes the state of the node, with a bound on it.
      expect(held).toBe(0);
      // The lost node and the retry start further runs, each with the same one.
      const runs = Array.from({ length: Math.ceil(statements.length / 4) }, (_, n) =>
        statements.slice(4 * n, 4 * n + 4),
      );
      expect(runs.length).toBeGreaterThan(0);
      for (const written of runs) {
        expect(written).toEqual([
          'BEGIN',
          expect.stringContaining('statement_timeout'),
          expect.stringContaining('waystone_node_state'),
          'COMMIT',
        ]);
      }
      expect(call).not.toHaveBeenCalled();
    } finally {
      await running.stop();
    }
  });
});
