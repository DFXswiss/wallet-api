import { channel } from 'node:diagnostics_channel';
import { CLAIM_TRANSFER_PATH } from '../../../src/sync/spark/claim-calls';
import type { SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { PostgresLeafStore } from '../../../src/sync/spark/sign-context';
import {
  SPARK_JOBS,
  SPARK_PURGE_INTERVAL_MS,
  claimLeafSources,
  eventSources,
  leafSources,
  readSparkNetworks,
  sparkModule,
  waitingSources,
  walletsConfig,
} from '../../../src/sync/spark/spark-module';
import { lnurlDomainOf } from '../../../src/sync/spark/spark-config';
import { MATCH_JOB } from '../../../src/sync/dfx/dfx-module';
import { PORTFOLIO_JOB } from '../../../src/sync/portfolio/portfolio.module';
import { JobRunner } from '../../../src/sync/job-runner';
import { JobStateStore } from '../../../src/sync/job-state.store';
import { type SyncContext, runFromProcess, startSync } from '../../../src/sync/sync-app';
import { SyncMetrics } from '../../../src/sync/metrics';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';

function context(
  db = new RecordingDb(),
  triggered: string[] = [],
  environment: SyncContext['config']['environment'] = 'stg',
  env: SyncContext['env'] = { SPARK_BREEZ_API_KEY: 'k', SPARK_STORAGE: '/var/lib/spark' },
): SyncContext {
  return {
    env,
    config: {
      environment,
      databaseUrl: 'postgres://x',
      health: { host: '127.0.0.1', port: 0 },
      staleAfterMs: 120000,
    },
    db: db as unknown as SyncContext['db'],
    metrics: new SyncMetrics(),
    log: new MemoryLogger(),
    trigger: (job) => triggered.push(job),
  };
}

describe('Spark module of the sync service', () => {
  it('has no jobs and never loads the SDK while the spark family is off', async () => {
    // The module reads the switch spark of the environment file; the test sets it itself (CONTRIBUTING.md, "Switch
    // changes").
    await withSwitchesAsync('stg', { walletFamilies: { spark: false } }, async () => {
      const loader = { load: jest.fn() };
      const module = await sparkModule({ loader: loader as unknown as SparkSdkLoader })(context());
      expect(module.jobs).toEqual([]);
      expect(module.stop).toBeUndefined();
      expect(loader.load).not.toHaveBeenCalled();
      expect((await sparkModule()(context())).jobs).toEqual([]);
    });
  });

  it('runs sessions, sync, requests and purge once the family is on', async () => {
    const db = new RecordingDb(() => []);
    const loader = { load: jest.fn() };
    // The Lightning address stays off here whatever the environment file says (REVIEW.md, "Switch changes").
    const module = await sparkModule({
      loader: loader as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => false,
    })(context(db));
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      ['spark.sessions', 5000],
      ['spark.sync', 30000],
      ['spark.requests', 2000],
      ['spark.purge', SPARK_PURGE_INTERVAL_MS],
    ]);
    for (const job of module.jobs) {
      await job.run();
    }
    const statements = db.calls.map((call) => call.sql.replace(/\s+/g, ' ').slice(0, 60));
    // No wallet is open, so the requests job reads no requests.
    expect(statements).toEqual([
      expect.stringContaining('SELECT "wallet_account_id", "identity_public_key"'),
      expect.stringContaining('UPDATE "spark_sign_request" SET "status" = \'expired\''),
      expect.stringContaining('UPDATE "spark_send_request" SET "status" = \'expired\''),
      expect.stringContaining('UPDATE "spark_send_request" SET "status" = \'failed\''),
      expect.stringContaining('UPDATE "spark_receive_request" SET "status" = \'failed\''),
      // The refreshes past their time, then those whose device session is gone.
      expect.stringContaining('UPDATE "spark_refresh" SET "status" = \'failed\''),
      expect.stringContaining('WITH "locked" AS MATERIALIZED ( SELECT r."id" FROM "spark_re'),
      // When the time of the next running one is over.
      expect.stringContaining('SELECT ceil(extract(epoch FROM min("requested_at")'),
      expect.stringContaining('DELETE FROM "spark_sign_request"'),
      // The leaf keys past their retention (`SPARK_LEAF_KEY_RETENTION_DAYS`).
      expect.stringContaining('DELETE FROM "spark_leaf_key"'),
      expect.stringContaining('DELETE FROM "spark_refresh"'),
    ]);
    await module.stop?.();
    expect(loader.load).not.toHaveBeenCalled();
  });

  it('runs the requests job the moment the time of a running refresh is over', async () => {
    jest.useFakeTimers();
    const triggered: string[] = [];
    let inMs: string | null = '1500';
    const db = new RecordingDb((sql) => (sql.includes('min("requested_at")') ? [{ in_ms: inMs }] : []));
    const module = await sparkModule({
      loader: { load: jest.fn() } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => false,
    })(context(db, triggered));
    const requests = module.jobs.find((job) => job.name === SPARK_JOBS.requests);
    try {
      await requests?.run();
      await requests?.run();
      jest.advanceTimersByTime(1499);
      expect(triggered).toEqual([]);
      jest.advanceTimersByTime(1);
      expect(triggered).toEqual([SPARK_JOBS.requests]);
      inMs = null;
      await requests?.run();
      expect(jest.getTimerCount()).toBe(0);
      inMs = '1500';
      await requests?.run();
      expect(jest.getTimerCount()).toBe(1);
    } finally {
      await module.stop?.();
      expect(jest.getTimerCount()).toBe(0);
      jest.useRealTimers();
    }
  });

  it('reads the balances for a reload with the job of the sessions, and only while the family is on', async () => {
    const triggered: string[] = [];
    const source = jest.fn((_source: string, _wake: () => void) => ({ pending: () => [], answered: () => undefined }));
    const balanceReloads = { source } as unknown as SyncContext['balanceReloads'];
    for (const isOn of [false, true]) {
      await sparkModule({
        loader: { load: jest.fn() } as unknown as SparkSdkLoader,
        sparkEnabled: () => isOn,
        lightningAddressEnabled: () => false,
      })({ ...context(new RecordingDb(), triggered), balanceReloads });
      expect(source).toHaveBeenCalledTimes(isOn ? 1 : 0);
    }
    const [name, wake] = source.mock.calls[0];
    expect(name).toBe('spark');
    wake();
    expect(triggered).toEqual([SPARK_JOBS.sessions]);
  });

  it('opens connections of its own to the Postgres storage of the SDK, for the leaf data and for the checks, and closes them when it stops', async () => {
    const opened: string[] = [];
    const close = jest.fn(async () => undefined);
    const storage = { ...context(), env: { SPARK_BREEZ_API_KEY: 'k', SPARK_STORAGE: 'postgres://spark@db/spark' } };
    const module = await sparkModule({
      loader: { load: jest.fn() } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      connectStorage: (url) => {
        opened.push(url);
        return { query: jest.fn(async () => []), close };
      },
    })(storage);
    expect(opened).toEqual(['postgres://spark@db/spark', 'postgres://spark@db/spark']);
    expect(close).not.toHaveBeenCalled();
    await module.stop?.();
    expect(close).toHaveBeenCalledTimes(2);
    // By default a pool of the sync service's own kind reads the leaf data, and `CheckStorage` the sessions of the
    // checks; each connects only with its first query.
    const byDefault = await sparkModule({
      loader: { load: jest.fn() } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
    })(storage);
    await expect(byDefault.stop?.()).resolves.toBeUndefined();
  });

  it('ends the running checks before the service waits for a job when it stops, so a late answer starts no sync', async () => {
    const identity = `02${'ab'.repeat(32)}`;
    const operator = {
      identifier: '01',
      address: 'http://spark-proxy:8535',
      identityPublicKey: `03${'c0'.repeat(32)}`,
    };
    const sdk = {
      updateUserSettings: async () => undefined,
      addEventListener: async () => 'listener',
      getInfo: async () => ({ identityPubkey: identity, balanceSats: 0n }),
      syncWallet: jest.fn(async () => ({})),
      listPayments: async () => ({ payments: [] }),
      disconnect: async () => undefined,
    };
    const builder: Record<string, unknown> = { build: async () => sdk };
    for (const step of ['withChainService', 'withFiatService', 'withLnurlClient', 'withStorageBackend']) {
      builder[step] = () => builder;
    }
    const sdkModule = {
      defaultServerConfig: () => ({
        network: 'mainnet',
        sparkConfig: { coordinatorIdentifier: '01', signingOperators: [operator] },
      }),
      defaultPostgresStorageConfig: () => ({}),
      postgresStorage: () => ({}),
      SdkBuilder: { newWithSigner: () => builder },
    };
    const sessions = new RecordingDb((sql) =>
      sql.includes('FROM "spark_session"') ? [{ wallet_account_id: 'account', identity_public_key: identity }] : [],
    );
    const asked: { signal: AbortSignal; answer: (response: Response) => void }[] = [];
    const streams: AbortSignal[] = [];
    const compared: string[] = [];
    const spark = sparkModule({
      loader: { load: async () => sdkModule } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => false,
      listenClient: () => new FakeListenClient(),
      connectStorage: () => ({
        query: (async () => [{ token: 't', expiration: Date.now() / 1000 + 60 }]) as SyncContext['db']['query'],
        close: async () => undefined,
      }),
      claimFetch: (url, init) =>
        new Promise((answer, fail) => {
          const signal = init.signal as AbortSignal;
          if (url.endsWith('/subscribe_to_events')) {
            streams.push(signal);
            signal.addEventListener('abort', () => fail(new Error('aborted')));
          } else if (compared.push(url) <= 2) {
            // The quick comparison of the open: which transfers wait, and the balance.
            fail(new Error('offline'));
          } else {
            asked.push({ signal, answer });
          }
        }),
    });
    // A job of another part that does not end holds up the stop of the service.
    let jobEnds: (() => void) | undefined;
    const slow = () => ({
      jobs: [{ name: 'slow', intervalMs: 60_000, run: () => new Promise<void>((resolve) => (jobEnds = resolve)) }],
    });
    const running = await startSync(
      {
        ENVIRONMENT: 'loc',
        SYNC_DATABASE_URL: 'postgres://x',
        SYNC_HEALTH_HOST: '127.0.0.1',
        SYNC_HEALTH_PORT: '0',
        SPARK_BREEZ_API_KEY: 'k',
        SPARK_STORAGE: 'postgres://spark@db/spark',
      },
      {
        connect: () => Object.assign(sessions, { close: async () => undefined }) as unknown as SyncContext['db'],
        log: new MemoryLogger(),
        modules: [spark, slow],
      },
    );
    try {
      // The first check follows the sync right after the open.
      await pollUntil(() => {
        running.runner.trigger(SPARK_JOBS.incoming);
        return asked.length > 0 && jobEnds !== undefined;
      });
      const syncs = sdk.syncWallet.mock.calls.length;
      expect(syncs).toBeGreaterThan(0);
      const stopped = running.stop();
      expect(asked[0].signal.aborted).toBe(true);
      // The event stream of the wallet ends with the checks.
      expect(streams.map((signal) => signal.aborted)).toEqual([true]);
      const transfer = `\x0a\x26\x0a\x24019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50`;
      const body = Buffer.from(`\0\0\0\0${String.fromCharCode(transfer.length)}${transfer}`, 'latin1');
      asked[0].answer(new Response(new Uint8Array(body), { headers: { 'grpc-status': '0' } }));
      for (let turn = 0; turn < 10; turn++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(sdk.syncWallet).toHaveBeenCalledTimes(syncs);
      jobEnds?.();
      await stopped;
      expect(sdk.syncWallet).toHaveBeenCalledTimes(syncs);
      expect(asked).toHaveLength(1);
    } finally {
      jobEnds?.();
      await running.stop();
    }
  });

  it('makes the source of claim leaves from the storage and the coordinator of the SDK configuration', async () => {
    const frame = (message: Buffer) => {
      const head = Buffer.alloc(5);
      head.writeUInt32BE(message.length, 1);
      return Buffer.concat([head, message]);
    };
    const coordinator = `03${'c0'.repeat(32)}`;
    const identity = `02${'ab'.repeat(32)}`;
    const sdkConfig = {
      network: 'regtest',
      sparkConfig: {
        coordinatorIdentifier: '01',
        signingOperators: [{ identifier: '01', address: 'http://spark-proxy:8535', identityPublicKey: coordinator }],
      },
    };
    const storage = new RecordingDb(() => [{ token: 'session-token', expiration: Date.now() / 1000 + 60 }]);
    const urls: string[] = [];
    const source = claimLeafSources(storage, async (url) => {
      urls.push(url);
      return new Response(new Uint8Array(frame(Buffer.alloc(0))), { status: 200 });
    })(sdkConfig);
    await expect(source?.(identity, { transferId: '019c5a1e-3d2b-7a90-8f4e-6b1c2d3e4f50' })).resolves.toEqual(
      new Map(),
    );
    expect(urls).toEqual(['http://spark-proxy:8535/spark.SparkService/query_all_transfers']);
    expect(storage.calls[0].params).toEqual([Buffer.from(identity, 'hex'), Buffer.from(coordinator, 'hex')]);
    // A configuration that names no coordinator gives no source: nobody is asked.
    expect(claimLeafSources(storage)({ network: 'regtest' })).toBeUndefined();
    // The source of the checks asks the same coordinator with the same session.
    urls.length = 0;
    const waiting = waitingSources(storage, async (url) => {
      urls.push(url);
      return new Response(new Uint8Array(frame(Buffer.alloc(0))), { status: 200, headers: { 'grpc-status': '0' } });
    })(sdkConfig);
    await expect(waiting?.(identity, new AbortController().signal, () => true)).resolves.toEqual({
      ids: [],
      sats: new Map(),
      claimable: new Set(),
      more: false,
    });
    expect(urls).toEqual(['http://spark-proxy:8535/spark.SparkService/query_pending_transfers']);
    expect(storage.calls[1].params).toEqual(storage.calls[0].params);
    expect(waitingSources(storage)({ network: 'regtest' })).toBeUndefined();
    // And so do the source of the events and of the balance that is stored after one.
    urls.length = 0;
    const events = eventSources(storage, async (url) => {
      urls.push(url);
      return new Response(new Uint8Array(frame(Buffer.alloc(0))), { status: 200, headers: { 'grpc-status': '0' } });
    })(sdkConfig);
    const signal = new AbortController().signal;
    const query = jest.spyOn(storage, 'query');
    await expect(events?.follow(identity, signal, () => undefined)).resolves.toBeUndefined();
    // The read of the session ends with the time of the connect.
    expect((query.mock.calls[0] as unknown[])[2]).toBeInstanceOf(AbortSignal);
    query.mockRestore();
    await expect(events?.balance(identity, signal)).resolves.toBe(0);
    await expect(events?.waiting(identity, signal)).resolves.toMatchObject({ ids: [], more: false });
    await expect(events?.recent(identity, 0, signal)).resolves.toEqual([]);
    await expect(events?.named(identity, [], signal)).resolves.toEqual([]);
    expect(urls).toEqual([
      'http://spark-proxy:8535/spark.SparkService/subscribe_to_events',
      'http://spark-proxy:8535/spark.SparkService/query_balance',
      'http://spark-proxy:8535/spark.SparkService/query_pending_transfers',
      'http://spark-proxy:8535/spark.SparkService/query_all_transfers',
      'http://spark-proxy:8535/spark.SparkService/query_all_transfers',
    ]);
    expect(storage.calls[2].params).toEqual(storage.calls[0].params);
    // The claim calls of the process, each by the wallet whose operator session it carries.
    const read = storage.calls.length;
    const stop = events?.claims(() => undefined);
    channel('undici:request:create').publish({
      request: {
        origin: 'http://spark-proxy:8535',
        path: CLAIM_TRANSFER_PATH,
        headers: ['authorization', 'session-token'],
      },
    });
    expect(storage.calls.slice(read).map((call) => call.params)).toEqual([
      ['session-token', Buffer.from(coordinator, 'hex')],
    ]);
    stop?.();
    expect(eventSources(storage)({ network: 'regtest' })).toBeUndefined();
  });

  it('has the job spark.incoming only with the Postgres storage of the SDK, which holds the operator sessions', async () => {
    const deps = {
      loader: { load: jest.fn() } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => false,
      connectStorage: () => ({ query: jest.fn(async () => []), close: jest.fn(async () => undefined) }),
    };
    const env = { SPARK_BREEZ_API_KEY: 'k', SPARK_STORAGE: 'postgres://spark@db/spark' };
    const module = await sparkModule(deps)({ ...context(), env });
    const job = module.jobs.find((candidate) => candidate.name === SPARK_JOBS.incoming);
    expect(job?.intervalMs).toBe(3000);
    // No wallet is open, so nobody is asked.
    await expect(job?.run()).resolves.toBeUndefined();
    await module.stop?.();
    const directory = await sparkModule(deps)(context());
    expect(directory.jobs.map((candidate) => candidate.name)).not.toContain(SPARK_JOBS.incoming);
    await directory.stop?.();
  });

  it('reads leaves from the given sources, else from the storage of the SDK, else from nowhere', () => {
    const leafStore = { nodes: jest.fn(), held: jest.fn(), parents: jest.fn() };
    const claimLeaves = jest.fn();
    const storage = new RecordingDb();
    const given = leafSources({ leafStore, claimLeaves }, storage);
    expect(given.leaves).toBe(leafStore);
    // The given source answers for every SDK configuration, also one that names no coordinator.
    expect(given.claimLeaves?.({ network: 'regtest' })).toBe(claimLeaves);
    expect(storage.calls).toEqual([]);
    const fromStorage = leafSources({}, storage);
    expect(fromStorage.leaves).toBeInstanceOf(PostgresLeafStore);
    expect(fromStorage.claimLeaves?.({ network: 'regtest' })).toBeUndefined();
    expect(leafSources({}, undefined)).toEqual({ leaves: undefined, claimLeaves: undefined });
  });

  it('opens no storage connection when both sources of leaves are given, and its two when only one is', async () => {
    const connectStorage = jest.fn(() => ({ query: jest.fn(async () => []), close: jest.fn(async () => undefined) }));
    const storage = { ...context(), env: { SPARK_BREEZ_API_KEY: 'k', SPARK_STORAGE: 'postgres://spark@db/spark' } };
    const leafStore = { nodes: jest.fn(), held: jest.fn(), parents: jest.fn() };
    const deps = { loader: { load: jest.fn() } as unknown as SparkSdkLoader, sparkEnabled: () => true, connectStorage };
    await (await sparkModule({ ...deps, leafStore, claimLeaves: jest.fn() })(storage)).stop?.();
    expect(connectStorage).not.toHaveBeenCalled();
    await (await sparkModule({ ...deps, leafStore })(storage)).stop?.();
    expect(connectStorage).toHaveBeenCalledTimes(2);
  });

  it('opens no storage connection while the SDK keeps its state in a directory', async () => {
    const connectStorage = jest.fn();
    const module = await sparkModule({
      loader: { load: jest.fn() } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      connectStorage,
    })(context());
    await module.stop?.();
    expect(connectStorage).not.toHaveBeenCalled();
  });

  // Every deployed server (Develop, Staging, Production) runs the Breez SDK on mainnet while the spark family is on: the
  // same path everywhere, no other backend and no switch. Without the Breez API key the Spark part refuses to start.
  it.each(['dev', 'stg', 'prd'] as const)(
    'refuses to start without SPARK_BREEZ_API_KEY in %s and never loads the SDK',
    async (environment) => {
      const loader = { load: jest.fn() };
      const factory = sparkModule({
        loader: loader as unknown as SparkSdkLoader,
        sparkEnabled: () => true,
        lightningAddressEnabled: () => false,
      });
      for (const env of [
        { SPARK_STORAGE: '/var/lib/spark' },
        { SPARK_BREEZ_API_KEY: '  ', SPARK_STORAGE: '/var/lib/spark' },
        // A variable of the removed simulator switch changes nothing: the key is still required.
        { SPARK_BACKEND: 'simulator', SPARK_STORAGE: '/var/lib/spark' },
      ]) {
        expect(() => factory(context(new RecordingDb(), [], environment, env))).toThrow(
          'SPARK_BREEZ_API_KEY is required',
        );
      }
      expect(loader.load).not.toHaveBeenCalled();
    },
  );

  it.each(['dev', 'stg', 'prd'] as const)(
    'builds the wallets on the SDK loader in %s, with the key, whatever SPARK_BACKEND says',
    async (environment) => {
      const loader = { load: jest.fn() };
      const module = await sparkModule({
        loader: loader as unknown as SparkSdkLoader,
        sparkEnabled: () => true,
        lightningAddressEnabled: () => false,
      })(
        context(new RecordingDb(() => []), [], environment, {
          SPARK_BREEZ_API_KEY: 'k',
          SPARK_STORAGE: '/var/lib/spark',
          SPARK_BACKEND: 'simulator',
        }),
      );
      expect(module.jobs.map((job) => job.name)).toEqual([
        SPARK_JOBS.sessions,
        SPARK_JOBS.sync,
        SPARK_JOBS.requests,
        SPARK_JOBS.purge,
      ]);
      await module.stop?.();
    },
  );

  it('stops the sync service at boot when the Spark part refuses to start', async () => {
    const log = new MemoryLogger();
    const proc = {
      env: { ENVIRONMENT: 'dev', SYNC_DATABASE_URL: 'postgres://x', SPARK_STORAGE: '/var/lib/spark' },
      once: jest.fn(),
    };
    const closed = jest.fn(async () => undefined);
    const running = await runFromProcess(proc as never, {
      connect: () => ({ close: closed }) as unknown as SyncContext['db'],
      log,
      modules: [
        sparkModule({
          loader: { load: jest.fn() } as unknown as SparkSdkLoader,
          sparkEnabled: () => true,
          lightningAddressEnabled: () => false,
        }),
      ],
    });
    expect(running).toBeUndefined();
    expect((proc as { exitCode?: number }).exitCode).toBe(1);
    expect(closed).toHaveBeenCalled();
  });

  it('has the job spark.address only while the Lightning address is on (docs/lightning-address.md, section 7)', async () => {
    const loader = { load: jest.fn() } as unknown as SparkSdkLoader;
    // Off by the environment file (set by the test) and by the injected switch: no job, no variable read.
    await withSwitchesAsync('stg', { walletFeatures: { lightningAddress: false } }, async () => {
      const module = await sparkModule({ loader, sparkEnabled: () => true })(context());
      expect(module.jobs.map((job) => job.name)).not.toContain(SPARK_JOBS.address);
    });
    const off = await sparkModule({ loader, sparkEnabled: () => true, lightningAddressEnabled: () => false })(
      context(),
    );
    expect(off.jobs.map((job) => job.name)).not.toContain(SPARK_JOBS.address);

    const on = context();
    on.env = { ...on.env, SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.swiss', SPARK_LNURL_SERVER_ADDRESS: '10.0.3.7' };
    const module = await sparkModule({ loader, sparkEnabled: () => true, lightningAddressEnabled: () => true })(on);
    const job = module.jobs.find((candidate) => candidate.name === SPARK_JOBS.address);
    expect(job?.intervalMs).toBe(5000);
    // No wallet is open, so it reads nothing.
    await job?.run();
    expect((on.db as unknown as RecordingDb).calls).toEqual([]);
    await module.stop?.();
  });

  // The network Lightning (README.md, "Wallet networks"): no Lightning address is registered while it is off; the
  // shared jobs of the one Spark wallet stay while either network is on.
  it.each([
    ['both on', { spark: true, lightning: true }, true],
    ['Lightning off', { spark: true, lightning: false }, false],
    ['Spark off', { spark: false, lightning: true }, true],
    ['both off', { spark: false, lightning: false }, false],
  ])('has the job spark.address with %s only while Lightning is on', async (_name, networks, address) => {
    const loader = { load: jest.fn() } as unknown as SparkSdkLoader;
    const on = context();
    on.env = { ...on.env, SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.swiss', SPARK_LNURL_SERVER_ADDRESS: '10.0.3.7' };
    const module = await sparkModule({
      loader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => true,
      networks: () => networks,
    })(on);
    const names = module.jobs.map((job) => job.name);
    expect(names.includes(SPARK_JOBS.address)).toBe(address);
    expect(names).toEqual(expect.arrayContaining([SPARK_JOBS.sessions, SPARK_JOBS.sync, SPARK_JOBS.requests]));
    const warnings = (on.log as MemoryLogger).messages('warn');
    expect(warnings.includes('spark lightning address not registered: the network Lightning is switched off')).toBe(
      !address,
    );
    await module.stop?.();
  });

  // Lightning off: the wallets are built without the Lightning address, so no SDK instance gets its domain (step L0).
  it.each([
    ['both on', { spark: true, lightning: true }, 'http://dfx.swiss'],
    ['Lightning off', { spark: true, lightning: false }, undefined],
    ['Spark off', { spark: false, lightning: true }, 'http://dfx.swiss'],
    ['both off', { spark: false, lightning: false }, undefined],
  ])(
    'builds the wallets with the Lightning-address domain with %s only while Lightning is on',
    (_name, networks, domain) => {
      const lightningAddress = { domain: 'dfx.swiss', serverAddress: '10.0.3.7' };
      const config = walletsConfig({ enabled: true, lightningAddress }, networks);
      expect(lnurlDomainOf(config.lightningAddress as never)).toBe(domain);
      expect(config.enabled).toBe(true);
    },
  );

  // The production wiring without an injected `networks`: the switches of the environment file (set by the test).
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('reads Spark %p and Lightning %p from the environment file by default', async (Spark, Lightning) => {
    await withSwitchesAsync('stg', { walletNetworks: { Spark, Lightning } }, async () => {
      expect(readSparkNetworks('stg')).toEqual({ spark: Spark, lightning: Lightning });
      const on = context();
      on.env = { ...on.env, SPARK_LIGHTNING_ADDRESS_DOMAIN: 'dfx.swiss', SPARK_LNURL_SERVER_ADDRESS: '10.0.3.7' };
      const module = await sparkModule({
        loader: { load: jest.fn() } as unknown as SparkSdkLoader,
        sparkEnabled: () => true,
        lightningAddressEnabled: () => true,
      })(on);
      const names = module.jobs.map((job) => job.name);
      expect(names.includes(SPARK_JOBS.address)).toBe(Lightning);
      expect(names).toEqual(expect.arrayContaining([SPARK_JOBS.sessions, SPARK_JOBS.sync, SPARK_JOBS.requests]));
      await module.stop?.();
    });
  });

  /**
   * A sync service with one live session of a new, empty wallet; `stored` tells whether its balance is stored, `sync`
   * runs `spark.sync` to its end, with the balance `sats` and, when `paymentChanged`, with a payment that changed.
   */
  async function newWallet(trigger: (job: string) => void) {
    const identity = `02${'aa'.repeat(32)}`;
    let stored = false;
    let balanceSats = 0n;
    let paymentChanged = false;
    const db = new RecordingDb((sql, params) => {
      if (sql.includes('FROM "spark_session"')) {
        return [{ wallet_account_id: '00000000-0000-4000-8000-0000000000a1', identity_public_key: identity }];
      }
      if (sql.includes('INSERT INTO "spark_payment"')) {
        return paymentChanged ? [{ id: 'p1', moved: true }] : [];
      }
      // $5: the statement stores a balance.
      stored ||= sql.includes('INSERT INTO "spark_wallet_state"') && params[4] === true;
      return [];
    });
    const sent = {
      id: 'p1',
      paymentType: 'send',
      status: 'completed',
      amount: 1n,
      fees: 0n,
      timestamp: 1,
      method: 'spark',
    };
    const sdk = {
      getInfo: async () => ({ identityPubkey: identity, balanceSats }),
      updateUserSettings: async () => undefined,
      addEventListener: async () => 'listener',
      syncWallet: async () => ({}),
      listPayments: async () => ({ payments: [sent] }),
      disconnect: async () => undefined,
    };
    const builder: Record<string, () => unknown> = { build: async () => sdk, withDefaultStorage: async () => builder };
    for (const method of ['withChainService', 'withFiatService', 'withLnurlClient']) {
      builder[method] = () => builder;
    }
    const sdkModule = {
      defaultServerConfig: (network: string) => ({ network }),
      SdkBuilder: { newWithSigner: () => builder },
    };
    const module = await sparkModule({
      loader: { load: async () => sdkModule } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => false,
    })({ ...context(db), trigger });
    return {
      openSessions: async () => module.jobs.find((job) => job.name === SPARK_JOBS.sessions)?.run(),
      sync: async (sats: bigint, changed = false) => {
        balanceSats = sats;
        paymentChanged = changed;
        await module.jobs.find((job) => job.name === SPARK_JOBS.sync)?.run();
        // Every step of the sync answers at once, so it ends within these turns.
        for (let turn = 0; turn < 10; turn++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      },
      stop: async () => module.stop?.(),
      stored: () => stored,
    };
  }

  it('starts the portfolio and the history job once after the first balance and after every sync that changed something', async () => {
    const triggered: string[] = [];
    const wallet = await newWallet((job) => triggered.push(job));
    const both = [PORTFOLIO_JOB, MATCH_JOB];
    try {
      await wallet.openSessions();
      await pollUntil(() => triggered.length > 0);
      expect(triggered).toEqual(both);
      // Nothing changed.
      await wallet.sync(0n);
      expect(triggered).toEqual(both);
      // The balance changed.
      await wallet.sync(500n);
      expect(triggered).toEqual([...both, ...both]);
      // Only a payment changed, for example a pending one that became final.
      await wallet.sync(500n, true);
      expect(triggered).toEqual([...both, ...both, ...both]);
      await wallet.sync(500n);
      expect(triggered).toEqual([...both, ...both, ...both]);
    } finally {
      await wallet.stop();
    }
  });

  // Regression, the live check on dev of 2026-12-30, 08:31: the first balance was stored at 08:31:07.8, and the page read
  // the portfolio for the last time within the test 24.1 s later (08:31:31.9), still `syncing`. The run of the job
  // `portfolio` just before the store is inferred from its pause of 30 s after a run, not read from a log.
  it('has computed the portfolio of a new wallet at every read of the page after the first balance', async () => {
    jest.useFakeTimers();
    const computed: boolean[] = [];
    const runner = new JobRunner(
      [{ name: PORTFOLIO_JOB, intervalMs: 30_000, run: async () => void computed.push(wallet.stored()) }],
      new JobStateStore(new RecordingDb()),
      new SyncMetrics(),
      new MemoryLogger(),
      120_000,
    );
    const wallet = await newWallet((job) => runner.trigger(job));
    try {
      runner.start();
      await jest.advanceTimersByTimeAsync(1_000);
      expect(computed).toEqual([false]);
      await wallet.openSessions();
      await jest.advanceTimersByTimeAsync(0);
      expect(wallet.stored()).toBe(true);
      // The reads of the page after the store, in milliseconds since the store.
      const reads = [5_600, 8_100, 11_900, 17_100, 24_100];
      const answers: boolean[] = [];
      let at = 0;
      for (const read of reads) {
        await jest.advanceTimersByTimeAsync(read - at);
        at = read;
        answers.push(computed.includes(true));
      }
      expect(answers).toEqual(reads.map(() => true));
    } finally {
      jest.useRealTimers();
      await runner.stop();
      await wallet.stop();
    }
  });

  it('wakes the jobs and the waiting signer calls on the notifications of wallet-api', async () => {
    const listen = new FakeListenClient();
    const urls: string[] = [];
    const triggered: string[] = [];
    const db = new RecordingDb();
    const module = await sparkModule({
      loader: { load: jest.fn() } as unknown as SparkSdkLoader,
      sparkEnabled: () => true,
      lightningAddressEnabled: () => false,
      listenClient: (url) => {
        urls.push(url);
        return listen;
      },
      listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
    })(context(db, triggered));
    await module.start?.();
    try {
      // No deadline of its own, and it ends with the test (test/support/poll.ts).
      await pollUntil(() => listen.queries.length >= 5);
      expect(urls).toEqual(['postgres://x']);
      expect(listen.queries).toEqual([
        'LISTEN "spark_session"',
        'LISTEN "spark_receive"',
        'LISTEN "spark_send"',
        'LISTEN "spark_refresh"',
        'LISTEN "spark_sign_answer"',
      ]);
      triggered.length = 0;
      listen.emit('notification', { channel: 'spark_session', payload: 'a' });
      listen.emit('notification', { channel: 'spark_receive', payload: 'r' });
      listen.emit('notification', { channel: 'spark_send', payload: 's' });
      // An answer wakes the signer bridge, not a job (the bridge itself is covered in sign-bridge.spec.ts).
      listen.emit('notification', { channel: 'spark_sign_answer', payload: 'q1' });
      listen.emit('notification', { channel: 'spark_refresh', payload: 'f' });
      expect(triggered).toEqual([SPARK_JOBS.sessions, ...Array(3).fill(SPARK_JOBS.requests)]);
    } finally {
      // A wait that ends with the test still stops the module and its listener.
      await module.stop?.();
    }
    expect(listen.ended).toBe(true);
  });
});
