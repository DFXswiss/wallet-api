import type { SdkInstance, SdkPayment, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import {
  LOGIN_METHOD,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignStoppedError,
  SignTimeoutError,
} from '../../../src/sync/spark/sign-bridge';
import { SparkChainService, sparkFiatService, sparkLnurlClient } from '../../../src/sync/spark/spark-chain-service';
import type { SparkSyncConfig } from '../../../src/sync/spark/spark-config';
import type { SendRequest, SparkSyncStore } from '../../../src/sync/spark/spark-store';
import {
  Limiter,
  SPARK_MAX_PAYMENT_PAGES,
  SPARK_PAYMENTS_PER_PAGE,
  SPARK_FAILURE_MEMORY_MS,
  SPARK_REOPEN_AFTER_MS,
  SPARK_REOPEN_MAX_MS,
  SparkWallets,
  sparkErrorCode,
  sparkReopenDelayMs,
  toStoredPayment,
} from '../../../src/sync/spark/spark-wallets';
import { SparkSimulatorError } from '../../../src/sync/spark/simulator/simulator-error';
import type { AddressWallet, SparkAddresses } from '../../../src/sync/spark/spark-addresses';
import { MemoryLogger } from '../support/fakes';

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';
const ID_A = `02${'aa'.repeat(32)}`;
const ID_B = `03${'bb'.repeat(32)}`;
const NOW = 1_800_000_000_000;

const CONFIG: Extract<SparkSyncConfig, { enabled: true }> = {
  enabled: true,
  backend: { kind: 'sdk', apiKey: 'breez-key' },
  apiKey: 'breez-key',
  storage: { kind: 'postgres', url: 'postgres://spark@db/spark' },
  sessionLiveSeconds: 60,
  sessionIntervalMs: 5000,
  syncIntervalMs: 30000,
  requestIntervalMs: 2000,
  signTimeoutMs: 60000,
  loginSignTimeoutMs: 30000,
  packageLifetimeMs: 300000,
  requestTimeoutMs: 600000,
  maxParallelOpens: 4,
  maxOpenWallets: 200,
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

type Signers = { spark: Record<string, (...args: unknown[]) => Promise<unknown>> };
type FakeSdk = { [K in keyof SdkInstance]: jest.Mock } & { signers?: Signers };

/** An SDK whose operations ask the device to sign once, like the real one, so the label of each request shows. */
function fakeSdk(identity: string): FakeSdk {
  const sdk = {} as FakeSdk;
  const signing = <T>(value: T) =>
    jest.fn(async () => {
      await sdk.signers?.spark.signFrost('x');
      return value;
    });
  Object.assign(sdk, {
    getInfo: jest.fn(async () => ({ identityPubkey: identity.toUpperCase(), balanceSats: 2500n })),
    syncWallet: signing({}),
    listPayments: jest.fn(async () => ({ payments: [payment()] })),
    receivePayment: signing({ paymentRequest: 'lnbc1' }),
    prepareSendPayment: signing({ prepared: true }),
    buildUnsignedTransferPackage: jest.fn(async () => ({
      type: 'transfer',
      prepareTransfer: { transferId: 't1', receiverPublicKey: [2] },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'spark', address: 'spark1x' },
    })),
    publishSignedTransferPackage: jest.fn(async () => ({ type: 'paymentSent', payment: payment({ id: 'sent' }) })),
    updateUserSettings: jest.fn(async () => undefined),
    disconnect: jest.fn(async () => undefined),
  });
  return sdk;
}

function payment(overrides: Partial<SdkPayment> = {}): SdkPayment {
  return {
    id: 'p1',
    paymentType: 'receive',
    status: 'completed',
    amount: 1000n,
    fees: 0n,
    timestamp: 1_700_000_000,
    method: 'lightning',
    details: {
      type: 'lightning',
      description: 'tea',
      invoice: 'lnbc1',
      destinationPubkey: 'dd',
      htlcDetails: { paymentHash: 'hh', preimage: 'SECRET' },
    },
    ...overrides,
  };
}

type FakeStore = { [K in keyof SparkSyncStore]: jest.Mock };

function setup(
  options: {
    sessions?: { accountId: string; identityPublicKey: string }[];
    storage?: typeof CONFIG.storage;
    maxParallelOpens?: number;
    maxOpenWallets?: number;
    lightningAddress?: typeof CONFIG.lightningAddress;
    addresses?: SparkAddresses;
  } = {},
) {
  const sdks = new Map<string, FakeSdk>([
    [ID_A, fakeSdk(ID_A)],
    [ID_B, fakeSdk(ID_B)],
  ]);
  const builder = {
    signers: [] as Signers[],
    withChainService: jest.fn(),
    withFiatService: jest.fn(),
    withLnurlClient: jest.fn(),
    withStorageBackend: jest.fn(),
    withDefaultStorage: jest.fn(),
    build: jest.fn(),
  };
  const identities: string[] = [];
  for (const method of ['withChainService', 'withFiatService', 'withLnurlClient', 'withStorageBackend'] as const) {
    builder[method].mockImplementation(() => builder);
  }
  builder.withDefaultStorage.mockImplementation(async () => builder);
  builder.build.mockImplementation(async () => {
    const sdk = sdks.get(identities.shift() ?? ID_A) as FakeSdk;
    sdk.signers = builder.signers.at(-1);
    return sdk;
  });
  const configs: Record<string, unknown>[] = [];
  const module = {
    defaultServerConfig: jest.fn((network: string) => {
      const config: Record<string, unknown> = { network, useDefaultExternalInputParsers: true };
      configs.push(config);
      return config;
    }),
    defaultPostgresStorageConfig: jest.fn((url: string) => ({ connectionString: url })),
    postgresStorage: jest.fn((config: unknown) => ({ postgres: config })),
    SdkBuilder: {
      newWithSigner: jest.fn((_config: unknown, _breez: unknown, spark: Signers['spark']) => {
        builder.signers.push({ spark });
        return builder;
      }),
    },
  };
  const loader = { load: jest.fn(async () => module) };
  const store: FakeStore = {
    liveSessions: jest.fn(async () => options.sessions ?? [{ accountId: A, identityPublicKey: ID_A }]),
    setWalletState: jest.fn(async () => undefined),
    upsertPayments: jest.fn(async () => undefined),
    finalPaymentIds: jest.fn(async () => new Set<string>()),
    pendingPaymentIds: jest.fn(async () => new Set<string>()),
    openReceives: jest.fn(async () => []),
    finishReceive: jest.fn(async () => undefined),
    openSends: jest.fn(async () => []),
    prepareSend: jest.fn(async () => undefined),
    claimPublish: jest.fn(async () => true),
    publishedSend: jest.fn(async () => undefined),
    failSend: jest.fn(async () => undefined),
    unknownSend: jest.fn(async () => undefined),
    interruptedPublishes: jest.fn(async () => undefined),
    settleSends: jest.fn(async () => undefined),
    expireRequests: jest.fn(async () => undefined),
    // Every package the wallets hold may still be signed, unless a test says otherwise.
    pendingPackages: jest.fn(async (ids: string[]) => new Set(ids)),
  };
  const labels: { account: string; job: SignJob; method: string }[] = [];
  const bridge = {
    call: jest.fn(async (account: string, job: SignJob, _signer: string, method: string) => {
      labels.push({ account, job, method });
      return {};
    }),
  };
  const chain = {} as SparkChainService;
  const clock = { now: NOW };
  const log = new MemoryLogger();
  const wallets = new SparkWallets({
    config: {
      ...CONFIG,
      storage: options.storage ?? CONFIG.storage,
      maxParallelOpens: options.maxParallelOpens ?? CONFIG.maxParallelOpens,
      maxOpenWallets: options.maxOpenWallets ?? CONFIG.maxOpenWallets,
      ...(options.lightningAddress ? { lightningAddress: options.lightningAddress } : {}),
    },
    addresses: options.addresses,
    loader: loader as unknown as SparkSdkLoader,
    bridge: bridge as unknown as SignBridge,
    store: store as unknown as SparkSyncStore,
    chain,
    log,
    now: () => clock.now,
  });
  return {
    wallets,
    store,
    module,
    configs,
    builder,
    loader,
    sdks,
    clock,
    log,
    labels,
    chain,
    /** The identities the next builds answer, in order (ID_A once the list is empty). */
    identities,
  };
}

describe('sparkErrorCode and toStoredPayment', () => {
  it.each([
    [new SignRefusedError('policy'), 'signer-refused'],
    [new SignTimeoutError(), 'signer-timeout'],
    [new SignStoppedError(), 'stopped'],
    // The simulator's own codes pass unchanged (an unavailable or invalid simulator fails the open with its code).
    [new SparkSimulatorError('simulator-unavailable'), 'simulator-unavailable'],
    [new SparkSimulatorError('simulator-state-invalid'), 'simulator-state-invalid'],
    [new Error('Insufficient funds'), 'insufficient-funds'],
    [new Error('Amount is below the minimum of 330 sats'), 'below-minimum'],
    [new Error('quote expired'), 'expired'],
    [new Error('Invalid input'), 'invalid-destination'],
    ['unsupported thing', 'invalid-destination'],
    [new Error('boom at spark1qqq'), 'unknown'],
  ])('classifies %p as %s without keeping its text', (error, code) => {
    expect(sparkErrorCode(error)).toBe(code);
  });

  it('keeps what the wallet shows and never the preimage', () => {
    const stored = toStoredPayment(payment());
    expect(stored).toEqual({
      id: 'p1',
      direction: 'receive',
      method: 'lightning',
      status: 'completed',
      amountSats: 1000,
      feeSats: 0,
      paidAt: new Date(1_700_000_000_000),
      details: { type: 'lightning', description: 'tea', invoice: 'lnbc1', destinationPubkey: 'dd', paymentHash: 'hh' },
    });
    expect(JSON.stringify(stored)).not.toContain('SECRET');
  });

  it('copes with payments without details or fees', () => {
    expect(
      toStoredPayment({ ...payment(), details: undefined, fees: undefined as unknown as bigint, amount: 5 }),
    ).toMatchObject({
      amountSats: 5,
      feeSats: 0,
      details: { type: 'unknown' },
    });
    expect(
      toStoredPayment({ ...payment(), details: { type: 'withdraw', txId: 't', htlcDetails: { paymentHash: 1 } } })
        .details,
    ).toEqual({ type: 'withdraw', txId: 't' });
  });
});

describe('Limiter', () => {
  it('runs at most the given number of tasks at once, the others in order', async () => {
    const limiter = new Limiter(1);
    const first = deferred();
    const order: string[] = [];
    const a = limiter.run(async () => {
      order.push('a');
      await first.promise;
    });
    const b = limiter.run(async () => {
      order.push('b');
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(order).toEqual(['a']);
    first.resolve();
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
    await expect(limiter.run(async () => 'c')).resolves.toBe('c');
  });
});

describe('SparkWallets sessions', () => {
  it('opens the wallet in server mode with proxy signers, own chain service, no outside lookups, Postgres storage and private mode', async () => {
    const { wallets, store, module, configs, builder, sdks, chain } = setup();
    await wallets.reconcile();
    await wallets.idle();
    expect(module.defaultServerConfig).toHaveBeenCalledWith('mainnet');
    expect(configs[0]).toEqual({
      network: 'mainnet',
      apiKey: 'breez-key',
      useDefaultExternalInputParsers: false,
      externalInputParsers: [],
    });
    expect(builder.withChainService).toHaveBeenCalledWith(chain);
    expect(builder.withFiatService).toHaveBeenCalledWith(sparkFiatService);
    expect(builder.withLnurlClient).toHaveBeenCalledWith(sparkLnurlClient);
    expect(module.postgresStorage).toHaveBeenCalledWith({ connectionString: 'postgres://spark@db/spark' });
    expect(builder.withDefaultStorage).not.toHaveBeenCalled();
    expect(sdks.get(ID_A)?.updateUserSettings).toHaveBeenCalledWith({ sparkPrivateModeEnabled: true });
    expect(store.interruptedPublishes).toHaveBeenCalledWith(A);
    expect(store.setWalletState.mock.calls).toEqual([
      [A, { status: 'connecting' }],
      [A, { status: 'ready' }],
    ]);
    expect(wallets.openAccounts).toEqual([A]);
    await wallets.reconcile();
    await wallets.idle();
    expect(module.SdkBuilder.newWithSigner).toHaveBeenCalledTimes(1);
  });

  // Regression (wallet-api:spark:identity-binding-without-proof-of-possession): a second live session on an identity,
  // under another account, opened a second SDK instance on the same identity, storage and operator session.
  it("refuses a second account's session on an identity another account's wallet holds, until that wallet is gone", async () => {
    const holder = { accountId: A, identityPublicKey: ID_A };
    const second = { accountId: B, identityPublicKey: ID_A };
    const { wallets, store, module, log } = setup({ sessions: [holder, second] });
    await wallets.reconcile();
    await wallets.idle();
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([A]);
    expect(module.SdkBuilder.newWithSigner).toHaveBeenCalledTimes(1);
    // Recorded once, not at every run.
    expect(store.setWalletState.mock.calls.filter((call) => call[0] === B)).toEqual([
      [B, { status: 'failed', errorCode: 'identity-in-use' }],
    ]);
    expect(log.messages('warn')).toEqual(['spark wallet not opened: identity in use by another account']);

    // A's session ends: in that run A's wallet still closes, so B waits; once it is gone, B opens.
    store.liveSessions.mockResolvedValueOnce([second]);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([]);
    expect(module.SdkBuilder.newWithSigner).toHaveBeenCalledTimes(1);
    store.liveSessions.mockResolvedValueOnce([second]);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([B]);

    // A comes back: now A is refused, and B's earlier refusal is forgotten.
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([B]);
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'failed', errorCode: 'identity-in-use' });
  });

  it('opens only the first of two new sessions on one identity, and logs a refusal it cannot store', async () => {
    const sessions = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_A },
    ];
    const { wallets, store, log } = setup({ sessions });
    store.setWalletState.mockImplementation(async (account: string, state: { errorCode?: string }) => {
      if (account === B && state.errorCode === 'identity-in-use') {
        throw new Error('db down');
      }
    });
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([A]);
    expect(log.messages('warn')).toEqual([
      'spark wallet not opened: identity in use by another account',
      'spark wallet state not stored',
    ]);
    // A session that is no longer live is forgotten: refused again when it comes back.
    store.liveSessions.mockResolvedValueOnce([sessions[0]]);
    await wallets.reconcile();
    await wallets.reconcile();
    expect(log.messages('warn')).toHaveLength(4);
  });

  it('keeps the SDK state of each identity in its own directory when storage is a directory', async () => {
    const { wallets, builder } = setup({ storage: { kind: 'directory', path: '/var/lib/spark' } });
    await wallets.reconcile();
    await wallets.idle();
    expect(builder.withDefaultStorage).toHaveBeenCalledWith(`/var/lib/spark/${ID_A}`);
  });

  it('labels the operator login during an open as the session', async () => {
    const { wallets, builder, labels } = setup();
    builder.build.mockImplementationOnce(async () => {
      // The SDK passes the operators' challenge as bytes.
      await builder.signers[0].spark[LOGIN_METHOD](new Uint8Array([1, 2, 3]));
      await builder.signers[0].spark.signFrost('x');
      const sdk = fakeSdk(ID_A);
      sdk.signers = builder.signers[0];
      return sdk;
    });
    await wallets.reconcile();
    await wallets.idle();
    expect(labels.map((label) => label.job)).toEqual([
      { job: 'session', jobRef: null },
      { job: 'session', jobRef: null },
    ]);
  });

  it('refuses an SDK whose identity is not the session identity, and tries again only after a while', async () => {
    const { wallets, store, sdks, clock, identities, log } = setup();
    identities.push(ID_B);
    sdks.get(ID_B)?.disconnect.mockRejectedValueOnce(new Error('already closed'));
    await wallets.reconcile();
    await wallets.idle();
    expect(sdks.get(ID_B)?.disconnect).toHaveBeenCalled();
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'failed', errorCode: 'identity-mismatch' });
    expect(log.messages('warn')).toEqual(['spark wallet did not open']);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([]);
    clock.now += SPARK_REOPEN_AFTER_MS;
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([A]);
  });

  it('reports a wallet that did not open with a code, even if the SDK never started or the state cannot be stored', async () => {
    const { wallets, store, loader, log } = setup();
    loader.load.mockRejectedValueOnce(new SignTimeoutError());
    store.setWalletState.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('db down'));
    await wallets.reconcile();
    await wallets.idle();
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'failed', errorCode: 'signer-timeout' });
    expect(log.messages('warn')).toEqual(['spark wallet did not open', 'spark wallet state not stored']);
  });

  it('closes a wallet whose session ended or changed identity, once, and also when closing fails', async () => {
    const sessions = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_B },
    ];
    const { wallets, store, sdks, identities, log } = setup({ sessions });
    store.liveSessions.mockResolvedValueOnce([sessions[0]]);
    await wallets.reconcile();
    await wallets.idle();
    identities.push(ID_B);
    store.liveSessions.mockResolvedValueOnce([sessions[1]]).mockResolvedValueOnce([sessions[1]]);
    await wallets.reconcile();
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([B]);
    expect(sdks.get(ID_A)?.disconnect).toHaveBeenCalledTimes(1);
    expect(store.setWalletState.mock.calls.filter((call) => call[1].status === 'closed')).toEqual([
      [A, { status: 'closed' }],
    ]);
    sdks.get(ID_B)?.disconnect.mockRejectedValueOnce(new Error('gone'));
    store.setWalletState.mockRejectedValueOnce(new Error('db down'));
    await wallets.closeAll();
    expect(wallets.openAccounts).toEqual([]);
    expect(log.messages('warn')).toEqual(['spark wallet did not close cleanly', 'spark wallet state not stored']);
  });

  it('opens several wallets side by side, at most as many as allowed, and skips one whose session ended while it waited', async () => {
    const sessions = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_B },
    ];
    const { wallets, store, builder, loader, module } = setup({ sessions, maxParallelOpens: 1 });
    const firstLoad = deferred();
    loader.load.mockImplementationOnce(async () => {
      await firstLoad.promise;
      return module;
    });
    await wallets.reconcile();
    await new Promise((resolve) => setImmediate(resolve));
    expect(loader.load).toHaveBeenCalledTimes(1);
    store.liveSessions.mockResolvedValueOnce([sessions[0]]);
    await wallets.reconcile();
    firstLoad.resolve();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([A]);
    expect(builder.build).toHaveBeenCalledTimes(1);
    expect(store.setWalletState.mock.calls.filter((call) => call[0] === B)).toEqual([]);
  });

  it('closes a wallet whose session ended while it opened, after the open, without marking it ready', async () => {
    const { wallets, store, builder, sdks } = setup();
    const build = deferred();
    builder.build.mockImplementationOnce(async () => {
      await build.promise;
      return sdks.get(ID_A);
    });
    await wallets.reconcile();
    await new Promise((resolve) => setImmediate(resolve));
    store.liveSessions.mockResolvedValueOnce([]);
    await wallets.reconcile();
    build.resolve();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([]);
    expect(sdks.get(ID_A)?.disconnect).toHaveBeenCalled();
    expect(store.setWalletState.mock.calls).toEqual([
      [A, { status: 'connecting' }],
      [A, { status: 'closed' }],
    ]);
  });

  it('writes nothing for a wallet whose session ended while its open failed', async () => {
    const { wallets, store, loader } = setup();
    const load = deferred();
    loader.load.mockImplementationOnce(async () => {
      await load.promise;
      throw new Error('down');
    });
    await wallets.reconcile();
    await new Promise((resolve) => setImmediate(resolve));
    store.liveSessions.mockResolvedValueOnce([]);
    await wallets.reconcile();
    load.resolve();
    await wallets.idle();
    expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'connecting' }]]);
  });

  it('waits twice as long after each failed open in a row, at most SPARK_REOPEN_MAX_MS, and starts over after a success or a quiet spell', async () => {
    const { wallets, store, loader, clock, module } = setup();
    loader.load.mockRejectedValue(new Error('down'));
    /** Advances the clock, reconciles and answers how many opens were tried. */
    const attempt = async (advanceMs: number) => {
      clock.now += advanceMs;
      loader.load.mockClear();
      await wallets.reconcile();
      await wallets.idle();
      return loader.load.mock.calls.length;
    };
    expect(await attempt(0)).toBe(1);
    expect(await attempt(SPARK_REOPEN_AFTER_MS)).toBe(1);
    // Two failures: two minutes; three failures: four minutes.
    expect(await attempt(SPARK_REOPEN_AFTER_MS)).toBe(0);
    expect(await attempt(SPARK_REOPEN_AFTER_MS)).toBe(1);
    expect(await attempt(4 * SPARK_REOPEN_AFTER_MS - 1)).toBe(0);
    expect(await attempt(1)).toBe(1);
    expect([1, 2, 3, 5, 6, 60].map(sparkReopenDelayMs)).toEqual([
      60_000,
      120_000,
      240_000,
      960_000,
      SPARK_REOPEN_MAX_MS,
      SPARK_REOPEN_MAX_MS,
    ]);

    // A successful open forgets the failures: the next failure waits one minute again.
    loader.load.mockResolvedValue(module);
    expect(await attempt(8 * SPARK_REOPEN_AFTER_MS)).toBe(1);
    expect(wallets.openAccounts).toEqual([A]);
    store.liveSessions.mockResolvedValueOnce([]);
    await wallets.reconcile();
    await wallets.idle();
    loader.load.mockRejectedValue(new Error('down'));
    expect(await attempt(0)).toBe(1);
    expect(await attempt(SPARK_REOPEN_AFTER_MS)).toBe(1);
    expect(await attempt(SPARK_REOPEN_AFTER_MS)).toBe(0);

    // So does a spell of SPARK_FAILURE_MEMORY_MS without a failure (here without a session).
    store.liveSessions.mockResolvedValueOnce([]);
    clock.now += SPARK_FAILURE_MEMORY_MS;
    await wallets.reconcile();
    expect(await attempt(0)).toBe(1);
    expect(await attempt(SPARK_REOPEN_AFTER_MS)).toBe(1);
  });

  it('keeps at most maxOpenWallets instances, also while one closes, and opens the account that waited first', async () => {
    const sessions = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_B },
    ];
    const { wallets, store, loader, clock, identities, log } = setup({ sessions, maxOpenWallets: 1 });
    identities.push(ID_B, ID_A);
    const limited = () =>
      log.entries.filter((entry) => entry.message === 'spark wallet limit reached').map((entry) => entry.fields);

    // A comes first and fails; B waits for the free instance.
    loader.load.mockRejectedValueOnce(new Error('down'));
    await wallets.reconcile();
    await wallets.idle();
    expect(limited()).toEqual([{ waiting: 1 }]);
    expect(store.setWalletState.mock.calls.filter((call) => call[0] === B)).toEqual([]);

    // A waits for its retry; B opens.
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([B]);

    // B's session ends: its instance counts until it is closed, so A, due again, still waits.
    clock.now += SPARK_REOPEN_AFTER_MS;
    store.liveSessions.mockResolvedValueOnce([sessions[0]]);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([]);
    expect(limited()).toHaveLength(2);

    // Both due: A has waited since the last run, B only now, so A goes first, though it failed once.
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([A]);
    expect(limited()).toEqual([{ waiting: 1 }, { waiting: 1 }, { waiting: 1 }]);
  });

  it('gives a free instance to the account that has waited longest, not to the lowest account id', async () => {
    const C = '00000000-0000-4000-8000-0000000000c3';
    const ID_C = `02${'cc'.repeat(32)}`;
    // Three identities: one identity has at most one instance (see the identity tests above).
    const [a, b, c] = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_B },
      { accountId: C, identityPublicKey: ID_C },
    ];
    const { wallets, store, clock, sdks, identities } = setup({ maxOpenWallets: 1 });
    sdks.set(ID_C, fakeSdk(ID_C));
    identities.push(ID_A, ID_C);
    const reconcile = async (sessions: (typeof a)[]) => {
      clock.now += 1000;
      store.liveSessions.mockResolvedValueOnce(sessions);
      await wallets.reconcile();
      await wallets.idle();
    };
    // A takes the only instance; B and C start to wait.
    await reconcile([a, b, c]);
    expect(wallets.openAccounts).toEqual([A]);
    // B's session ends, so B no longer waits; once it is back, it waits afresh, after C.
    await reconcile([a, c]);
    await reconcile([b, c]);
    expect(wallets.openAccounts).toEqual([]);
    // A is back as well, and has the lowest id, but C has waited longest.
    await reconcile([a, b, c]);
    expect(wallets.openAccounts).toEqual([C]);
  });

  // #62 and #63 together: a session refused because its identity is held by another account's wallet is no failed
  // open (no backoff, no failure that would put it behind others) and takes no instance of maxOpenWallets.
  it('books no failed open for an identity refusal and lets it take no instance', async () => {
    const C = '00000000-0000-4000-8000-0000000000c3';
    const holder = { accountId: A, identityPublicKey: ID_A };
    const refused = { accountId: B, identityPublicKey: ID_A };
    const other = { accountId: C, identityPublicKey: ID_B };
    const { wallets, store, clock, identities, log } = setup({ sessions: [holder, refused, other], maxOpenWallets: 2 });
    identities.push(ID_A, ID_B, ID_A);
    await wallets.reconcile();
    await wallets.idle();
    // B is refused, and C gets the second instance: the refusal took none, so the limit was not reached.
    expect(wallets.openAccounts.sort()).toEqual([A, C].sort());
    expect(log.messages('warn')).toEqual(['spark wallet not opened: identity in use by another account']);
    expect(store.setWalletState.mock.calls.filter((call) => call[0] === B)).toEqual([
      [B, { status: 'failed', errorCode: 'identity-in-use' }],
    ]);

    // A's session ends; once its wallet is gone, B opens in the very next run, at the same time: no backoff was booked.
    store.liveSessions.mockResolvedValueOnce([refused, other]);
    await wallets.reconcile();
    await wallets.idle();
    store.liveSessions.mockResolvedValueOnce([refused, other]);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts.sort()).toEqual([B, C].sort());
    expect(clock.now).toBe(NOW);
    expect(log.messages('warn')).not.toContain('spark wallet did not open');
    expect(log.messages('warn')).not.toContain('spark wallet limit reached');
  });

  it('refuses the identity of a session that is due but waits for a free instance, without booking a failure', async () => {
    const C = '00000000-0000-4000-8000-0000000000c3';
    const busy = { accountId: C, identityPublicKey: ID_B };
    const first = { accountId: A, identityPublicKey: ID_A };
    const second = { accountId: B, identityPublicKey: ID_A };
    const { wallets, store, identities, log } = setup({ sessions: [busy], maxOpenWallets: 1 });
    identities.push(ID_B, ID_A);
    await wallets.reconcile();
    await wallets.idle();
    // C holds the only instance. A is due and waits; B, on A's identity, is refused (A took it in this run).
    store.liveSessions.mockResolvedValueOnce([busy, first, second]);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([C]);
    expect(log.entries.filter((entry) => entry.message === 'spark wallet limit reached').map((e) => e.fields)).toEqual([
      { waiting: 1 },
    ]);
    expect(store.setWalletState.mock.calls.filter((call) => call[0] === B)).toEqual([
      [B, { status: 'failed', errorCode: 'identity-in-use' }],
    ]);
    // C's session ends: A gets the instance, B stays refused while A holds the identity.
    store.liveSessions.mockResolvedValueOnce([first, second]);
    await wallets.reconcile();
    await wallets.idle();
    store.liveSessions.mockResolvedValueOnce([first, second]);
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([A]);
    expect(log.messages('warn')).not.toContain('spark wallet did not open');
  });
});

// Regression (wallet-api:spark-sync:open-wallet-cap-held-by-other-accounts-sessions): the live sessions of other
// accounts held every instance of maxOpenWallets for as long as their devices kept polling, so a further account's
// wallet never opened; and a waiting account with one failed open lost every freed instance to an account that
// restarted its session, for as long as its failure was remembered.
describe('SparkWallets instance leases', () => {
  /** Runs of `spark.sessions` (every 5 s) within the idle time of a wallet (2 min), plus the closing and the open run. */
  const IDLE_RUNS = 24 + 2;
  /** The same for the longest lease of a wallet that keeps working (5 min). */
  const LEASE_RUNS = 60 + 2;

  const account = (n: number) => `00000000-0000-4000-8000-0000000001${n.toString(16).padStart(2, '0')}`;
  const identity = (n: number) => `02${(0x40 + n).toString(16).repeat(32)}`;

  /** `count` accounts with live sessions and an SDK that answers the identity of the session it was built for. */
  function pool(count: number, maxOpenWallets: number) {
    const sessions = Array.from({ length: count }, (_, n) => ({
      accountId: account(n),
      identityPublicKey: identity(n),
    }));
    const context = setup({ sessions, maxOpenWallets });
    const { builder, sdks } = context;
    builder.build.mockImplementation(async () => {
      const signers = builder.signers.at(-1) as Signers;
      const { bytes } = (await signers.spark.getIdentityPublicKey()) as { bytes: Uint8Array };
      const key = Buffer.from(bytes).toString('hex');
      const sdk = fakeSdk(key);
      sdk.signers = signers;
      sdks.set(key, sdk);
      return sdk;
    });
    /** One run of every job, 5 s after the last one, with the sessions of `live` (all by default). */
    const run = async (live = sessions) => {
      context.clock.now += 5000;
      context.store.liveSessions.mockResolvedValueOnce(live);
      await context.wallets.reconcile();
      await context.wallets.syncAll();
      await context.wallets.requests();
      await context.wallets.idle();
    };
    return { ...context, sessions, run };
  }

  it('gives every account with a live session an instance within the idle time while others hold all of them', async () => {
    const { wallets, sessions, run, log } = pool(4, 3);
    const holders = sessions.slice(0, 3);
    const victim = sessions[3].accountId;
    // The holders take every instance; then the victim's session starts. Nobody asks for anything but the syncs.
    await run(holders);
    expect(wallets.openAccounts).toEqual(holders.map((session) => session.accountId));
    const waited = new Map(sessions.map((session) => [session.accountId, 0]));
    const longest = new Map(waited);
    let victimOpenedAfter: number | null = null;
    for (let index = 1; index <= 300; index++) {
      await run();
      for (const { accountId } of sessions) {
        waited.set(accountId, wallets.openAccounts.includes(accountId) ? 0 : (waited.get(accountId) as number) + 1);
        longest.set(accountId, Math.max(longest.get(accountId) as number, waited.get(accountId) as number));
      }
      if (victimOpenedAfter === null && wallets.openAccounts.includes(victim)) {
        victimOpenedAfter = index;
      }
    }
    expect(victimOpenedAfter).not.toBeNull();
    expect(victimOpenedAfter as number).toBeLessThanOrEqual(IDLE_RUNS);
    // Fair in turn: no account, the holders included, waits longer than the idle time of the others.
    expect(Math.max(...longest.values())).toBeLessThanOrEqual(IDLE_RUNS);
    expect(log.messages('info')).toContain('spark wallet lease ended');
  });

  it('ends the lease of wallets that keep working once others have waited for the longest lease', async () => {
    const { wallets, sessions, store, clock, run } = pool(4, 3);
    const holders = sessions.slice(0, 3).map((session) => session.accountId);
    const victim = sessions[3].accountId;
    // Every open holder asks for a new address in every run, so none of them is ever idle.
    store.openReceives.mockImplementation(async (accounts: string[]) =>
      accounts
        .filter((accountId) => holders.includes(accountId))
        .map((accountId) => ({
          id: `${accountId}-${clock.now}`,
          accountId,
          method: 'sparkAddress',
          amountSats: null,
          description: null,
        })),
    );
    await run(sessions.slice(0, 3));
    let runs = 0;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      await run();
      runs++;
    }
    expect(runs).toBeGreaterThan(IDLE_RUNS);
    expect(runs).toBeLessThanOrEqual(LEASE_RUNS);
  });

  /** Runs of `spark.sessions` within the package lifetime (5 min). */
  const PACKAGE_RUNS = 60;

  /** A send table for the holder: prepared and published sends leave the open sends, like in the database. */
  function sendTable(context: ReturnType<typeof pool>) {
    const open: SendRequest[] = [];
    const { store } = context;
    store.openSends.mockImplementation(async (accounts: string[]) =>
      open.filter((request) => accounts.includes(request.accountId)),
    );
    const remove = (id: string) => open.splice(0, open.length, ...open.filter((request) => request.id !== id));
    store.prepareSend.mockImplementation(async (id: string) => remove(id));
    store.publishedSend.mockImplementation(async (id: string) => remove(id));
    const request = (id: string, accountId: string): SendRequest => ({
      id,
      accountId,
      destination: 'spark1x',
      amountSats: 1000,
      status: 'requested',
      package: null,
      signature: null,
    });
    const signed = (id: string, accountId: string): SendRequest => ({
      ...request(id, accountId),
      status: 'signed',
      package: { type: 'transfer', prepareTransfer: { challenge: { $bytes: '01' } } },
      signature: { type: 'transfer' },
    });
    return { open, request, signed };
  }

  // Review of #82: the lease ended while a prepared package waited for its signature, so a send the device signed in
  // time expired unpublished.
  it('publishes a send the device signs after the lease ran out but before its package expires', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    await run();
    let runs = 0;
    let holderOpenWhenSigned = false;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      runs++;
      // After 100 s the holder prepares a send; the device signs it after 325 s, past the lease, within the lifetime.
      if (runs === 20) {
        sends.open.push(sends.request('s1', holder));
      }
      if (runs === 65) {
        holderOpenWhenSigned = wallets.openAccounts.includes(holder);
        sends.open.push(sends.signed('s1', holder));
      }
      await run();
    }
    expect(holderOpenWhenSigned).toBe(true);
    expect(store.prepareSend).toHaveBeenCalledTimes(1);
    expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
    // Once published, nothing holds the wallet past its lease: the waiting account opens in the next runs.
    expect(runs).toBeGreaterThan(65);
    expect(runs).toBeLessThanOrEqual(65 + 2);
  });

  it('holds a wallet with an unsigned package until it expires, and starts no prepare once its lease is over', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    await run();
    let runs = 0;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      runs++;
      if (runs === 20) {
        sends.open.push(sends.request('s1', holder));
      }
      // A second send arrives after the lease ran out, while the victim waits: it stays requested.
      if (runs === LEASE_RUNS + 3) {
        sends.open.push(sends.request('s2', holder));
      }
      await run();
    }
    expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s1']);
    expect(sends.open.map((request) => request.id)).toEqual(['s2']);
    expect(runs).toBeGreaterThan(20 + PACKAGE_RUNS - 2);
    expect(runs).toBeLessThanOrEqual(20 + PACKAGE_RUNS + 2);
  });

  /** Lets queued work run as far as it can without waiting for work that hangs. */
  const flush = async () => {
    for (let turn = 0; turn < 10; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  // Second review of #82: the lease ended while a prepare still ran; the prepare then stored its package for a wallet
  // that closed, so the device could sign a package no open wallet would publish.
  it('holds a wallet while its prepare runs past the lease, then publishes the package the device signs', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, sdks, clock, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    // The holder keeps working (a receive in every run), so only the lease can end it.
    store.openReceives.mockImplementation(async (accounts: string[]) =>
      accounts
        .filter((accountId) => accountId === holder)
        .map((accountId) => ({
          id: `${accountId}-${clock.now}`,
          accountId,
          method: 'sparkAddress',
          amountSats: null,
          description: null,
        })),
    );
    await run();
    for (let index = 1; index < LEASE_RUNS - 4; index++) {
      await run();
    }
    // Just before the lease runs out, a send is requested whose prepare waits for the SDK past the lease.
    const hang = deferred<unknown>();
    sdks.get(identity(0))?.prepareSendPayment.mockImplementationOnce(() => hang.promise);
    sends.open.push(sends.request('s1', holder));
    for (let index = 0; index < 4; index++) {
      clock.now += 5000;
      await wallets.reconcile();
      await wallets.requests();
      await flush();
    }
    const closingDuringPrepare = !wallets.openAccounts.includes(holder);
    hang.resolve({ prepared: true });
    await wallets.idle();
    expect(closingDuringPrepare).toBe(false);
    expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s1']);
    // The stored package holds the wallet: the device signs it, and the still open wallet publishes it.
    await run();
    expect(wallets.openAccounts).toEqual([holder]);
    sends.open.push(sends.signed('s1', holder));
    await run();
    expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
    await run();
    await run();
    expect(wallets.openAccounts).toEqual([victim]);
  });

  // Third review of #82: the lease was checked only when a prepare was queued, so prepares queued just before the end of
  // the lease ran one after another and held the wallet far past it.
  it('starts no prepare queued before the end of the lease once the lease is over', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, sdks, clock, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    store.openReceives.mockImplementation(async (accounts: string[]) =>
      accounts
        .filter((accountId) => accountId === holder)
        .map((accountId) => ({
          id: `${accountId}-${clock.now}`,
          accountId,
          method: 'sparkAddress',
          amountSats: null,
          description: null,
        })),
    );
    await run();
    for (let index = 1; index < LEASE_RUNS - 4; index++) {
      await run();
    }
    // At 295 s three sends are requested; each prepare takes 30 s, so the second would start after the lease.
    sdks.get(identity(0))?.prepareSendPayment.mockImplementation(async () => {
      clock.now += 30_000;
      return { prepared: true };
    });
    sends.open.push(sends.request('s1', holder), sends.request('s2', holder), sends.request('s3', holder));
    await run();
    expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s1']);
    expect(sends.open.map((request) => request.id)).toEqual(['s2', 's3']);
    // Only the package of s1 holds the wallet; once it expires, the waiting account gets the instance.
    let runs = 0;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      await run();
      runs++;
    }
    expect(runs).toBeLessThanOrEqual(PACKAGE_RUNS + 2);
    expect(store.prepareSend).toHaveBeenCalledTimes(1);
  });

  it('starts no prepare queued on a wallet picked to close, also when the prepare before it failed', async () => {
    const context = pool(2, 1);
    const { sessions, store, sdks, clock, run } = context;
    const holder = sessions[0].accountId;
    const sends = sendTable(context);
    store.openReceives.mockImplementation(async (accounts: string[]) =>
      accounts
        .filter((accountId) => accountId === holder)
        .map((accountId) => ({
          id: `${accountId}-${clock.now}`,
          accountId,
          method: 'sparkAddress',
          amountSats: null,
          description: null,
        })),
    );
    await run();
    for (let index = 1; index < LEASE_RUNS - 4; index++) {
      await run();
    }
    // At 295 s two sends are requested; the first prepare fails after 30 s and leaves no package behind.
    sdks.get(identity(0))?.prepareSendPayment.mockImplementationOnce(async () => {
      clock.now += 30_000;
      throw new Error('Insufficient funds');
    });
    store.failSend.mockImplementation(async (id: string) =>
      sends.open.splice(0, sends.open.length, ...sends.open.filter((request) => request.id !== id)),
    );
    sends.open.push(sends.request('s1', holder), sends.request('s2', holder));
    await run();
    expect(store.failSend).toHaveBeenCalledWith('s1', 'insufficient-funds');
    expect(sdks.get(identity(0))?.prepareSendPayment).toHaveBeenCalledTimes(1);
    expect(sends.open.map((request) => request.id)).toEqual(['s2']);
  });

  // Fourth review of #82: a prepare was skipped on every wallet past its lease while any account waited, though only
  // as many wallets close as the waiting accounts need; the others kept their instance and their sends expired.
  it('lets wallets past their lease that no waiting account needs go on preparing', async () => {
    const context = pool(4, 3);
    const { wallets, sessions, store, run } = context;
    const [first, second, third, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    await run();
    expect(wallets.openAccounts).toEqual([first, second, third]);
    // Each holder prepares a send after 50 s and never signs it: the packages hold all three wallets past their lease.
    for (let index = 1; index < 10; index++) {
      await run();
    }
    sends.open.push(sends.request('p1', first), sends.request('p2', second), sends.request('p3', third));
    await run();
    while (context.clock.now - NOW < 320_000) {
      await run();
    }
    // Past the lease, one account waits: only the wallet open longest is picked; the others still prepare.
    sends.open.push(sends.request('s1', first), sends.request('s3', third));
    await run();
    expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['p1', 'p2', 'p3', 's3']);
    expect(sends.open.map((request) => request.id)).toEqual(['s1']);
    // The packages still hold all three wallets, so the account still waits.
    expect(wallets.openAccounts).toEqual([first, second, third]);
    expect(wallets.openAccounts).not.toContain(victim);
  });

  it('stores no package when the session ended while the prepare ran; the send stays requested', async () => {
    const context = pool(1, 1);
    const { wallets, sessions, store, sdks, clock, run } = context;
    const sends = sendTable(context);
    const holder = sessions[0].accountId;
    await run();
    const hang = deferred<unknown>();
    sdks.get(identity(0))?.prepareSendPayment.mockImplementationOnce(() => hang.promise);
    sends.open.push(sends.request('s1', holder));
    await wallets.requests();
    await flush();
    clock.now += 5000;
    store.liveSessions.mockResolvedValueOnce([]);
    await wallets.reconcile();
    hang.resolve({ prepared: true });
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([]);
    expect(store.prepareSend).not.toHaveBeenCalled();
    expect(store.failSend).not.toHaveBeenCalled();
    expect(sends.open.map((request) => request.id)).toEqual(['s1']);
  });

  // Sixth review of #82: a package the device refused held its wallet until it expired.
  it('releases a wallet whose package the device refused before the package expires', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    let refused = false;
    store.pendingPackages.mockImplementation(async (ids: string[]) => new Set(refused ? [] : ids));
    await run();
    let runs = 0;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      runs++;
      // The holder prepares a send after 100 s (its package expires after 400 s); the device refuses it at 150 s.
      if (runs === 20) {
        sends.open.push(sends.request('s1', holder));
      }
      if (runs === 30) {
        refused = true;
      }
      await run();
    }
    // Released once the idle time after the prepare is over, long before the package would have expired (run 80).
    expect(runs).toBeLessThanOrEqual(20 + IDLE_RUNS);
    expect(store.prepareSend).toHaveBeenCalledTimes(1);
    expect(store.pendingPackages).toHaveBeenCalledWith(['s1']);
  });

  // Seventh review of #82: a package stored while the store answered which packages were pending was dropped at once,
  // because it was not among the answer, so it no longer held its wallet.
  it('keeps a package stored while the store answers which packages are still pending', async () => {
    const context = pool(1, 1);
    const { wallets, sessions, store, sdks, run } = context;
    const holder = sessions[0].accountId;
    const sends = sendTable(context);
    await run();
    sends.open.push(sends.request('s0', holder));
    await run();
    // The prepare of s1 waits for the SDK; meanwhile the next run asks about the packages held so far (s0 only).
    const prepare = deferred<unknown>();
    sdks.get(identity(0))?.prepareSendPayment.mockImplementationOnce(() => prepare.promise);
    sends.open.push(sends.request('s1', holder));
    await wallets.requests();
    await flush();
    const answer = deferred<Set<string>>();
    store.pendingPackages.mockImplementationOnce(() => answer.promise);
    const reading = wallets.requests();
    await flush();
    prepare.resolve({ prepared: true });
    await flush();
    answer.resolve(new Set(['s0']));
    await reading;
    await wallets.idle();
    expect(store.pendingPackages).toHaveBeenLastCalledWith(['s0']);
    expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s0', 's1']);
    // Both packages still hold the wallet: the next run asks about both.
    await wallets.requests();
    expect(store.pendingPackages).toHaveBeenLastCalledWith(['s0', 's1']);
  });

  // Review 2 of #82: a publish that threw before its claim (a database error) still dropped the package, so the wallet,
  // past its lease, was closed and the signed send was never published.
  it('keeps a signed package held when its publish throws, and publishes it on the next run', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    await run();
    let runs = 0;
    let holderOpenAtRetry = false;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      runs++;
      // Prepared at 100 s (expires at 400 s), signed at 325 s, past the lease; the first claim fails on the database.
      if (runs === 20) {
        sends.open.push(sends.request('s1', holder));
      }
      if (runs === 65) {
        store.claimPublish.mockRejectedValueOnce(new Error('connection terminated'));
        sends.open.push(sends.signed('s1', holder));
      }
      if (runs === 66) {
        holderOpenAtRetry = wallets.openAccounts.includes(holder);
      }
      await run();
    }
    expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
    expect(holderOpenAtRetry).toBe(true);
    expect(store.claimPublish).toHaveBeenCalledTimes(2);
    expect(runs).toBeLessThanOrEqual(66 + 2);
  });

  it('holds a wallet whose prepare failed only for the idle time', async () => {
    const context = pool(2, 1);
    const { wallets, sessions, store, sdks, run } = context;
    const [holder, victim] = sessions.map((session) => session.accountId);
    const sends = sendTable(context);
    await run();
    sdks.get(identity(0))?.prepareSendPayment.mockRejectedValueOnce(new Error('Insufficient funds'));
    store.failSend.mockImplementation(async () => sends.open.splice(0, sends.open.length));
    let runs = 0;
    while (!wallets.openAccounts.includes(victim) && runs < 720) {
      runs++;
      if (runs === 5) {
        sends.open.push(sends.request('s1', holder));
      }
      await run();
    }
    expect(store.failSend).toHaveBeenCalledWith('s1', 'insufficient-funds');
    expect(runs).toBeLessThanOrEqual(5 + IDLE_RUNS);
  });

  it('closes a wallet whose work does not end at the end of its lease, once the running work is done', async () => {
    const { wallets, sessions, sdks, clock, store } = pool(2, 1);
    const [holder, victim] = sessions.map((session) => session.accountId);
    await wallets.reconcile();
    await wallets.idle();
    const hang = deferred<unknown>();
    sdks.get(identity(0))?.syncWallet.mockImplementation(() => hang.promise);
    await wallets.syncAll();
    let runs = 0;
    while (wallets.openAccounts.includes(holder) && runs < 720) {
      clock.now += 5000;
      await wallets.reconcile();
      await flush();
      runs++;
    }
    expect(runs).toBeGreaterThan(IDLE_RUNS);
    expect(runs).toBeLessThanOrEqual(LEASE_RUNS);
    // Closing waits for the sync that runs; then the waiting account gets the instance.
    expect(wallets.openAccounts).toEqual([]);
    hang.resolve({});
    await wallets.idle();
    await wallets.reconcile();
    await wallets.idle();
    expect(wallets.openAccounts).toEqual([victim]);
    expect(store.setWalletState).toHaveBeenCalledWith(holder, { status: 'closed' });
  });

  it('gives a freed instance to the account that has waited longest, also when it failed once before', async () => {
    const { wallets, sessions, loader, run } = pool(2, 1);
    const [victim, restarting] = sessions;
    // The victim's first open fails; the other account takes the instance during the victim's backoff.
    loader.load.mockRejectedValueOnce(new Error('down'));
    await run([victim]);
    await run([restarting, victim]);
    expect(wallets.openAccounts).toEqual([restarting.accountId]);
    // The other account ends its session and starts a new one, over and over.
    let rounds = 0;
    while (!wallets.openAccounts.includes(victim.accountId) && rounds < 400) {
      await run([victim]);
      await run([restarting, victim]);
      rounds++;
    }
    // The backoff (1 min) gates the victim; from then on its wait counts, not its failure.
    expect(rounds).toBeLessThanOrEqual(8);
  });
});

describe('SparkWallets jobs', () => {
  async function opened(options: Parameters<typeof setup>[0] = {}) {
    const context = setup(options);
    await context.wallets.reconcile();
    await context.wallets.idle();
    context.store.setWalletState.mockClear();
    context.labels.length = 0;
    return { ...context, sdk: context.sdks.get(ID_A) as FakeSdk };
  }

  it('syncs as a claim job and stores balance, payments and the outcome of unsettled sends', async () => {
    const { wallets, store, sdk, labels } = await opened();
    await wallets.syncAll();
    await wallets.idle();
    expect(labels).toEqual([{ account: A, job: { job: 'claim', jobRef: null }, method: 'signFrost' }]);
    expect(sdk.listPayments).toHaveBeenCalledWith({ offset: 0, limit: SPARK_PAYMENTS_PER_PAGE, sortAscending: false });
    expect(store.upsertPayments).toHaveBeenCalledWith(A, [toStoredPayment(payment())]);
    expect(store.settleSends).toHaveBeenCalledWith(A);
    expect(store.setWalletState).toHaveBeenCalledWith(A, { status: 'ready', balanceSats: 2500 });
  });

  /** A payment history of the SDK (newest first) and a store that remembers what was stored, final or pending. */
  function history(context: Awaited<ReturnType<typeof opened>>, count: number) {
    const { sdk, store } = context;
    const all = Array.from({ length: count }, (_, index) => payment({ id: `h${index}` }));
    sdk.listPayments.mockImplementation(async ({ offset, limit }: { offset: number; limit: number }) => ({
      payments: all.slice(offset, offset + limit),
    }));
    const final = new Set<string>();
    const pending = new Set<string>();
    store.upsertPayments.mockImplementation(async (_account: string, rows: { id: string; status: string }[]) => {
      for (const row of rows) {
        (row.status === 'pending' ? pending : final).add(row.id);
        (row.status === 'pending' ? final : pending).delete(row.id);
      }
    });
    store.finalPaymentIds.mockImplementation(
      async (_account: string, ids: string[]) => new Set(ids.filter((id) => final.has(id))),
    );
    store.pendingPaymentIds.mockImplementation(async () => new Set(pending));
    const offsets = () => {
      const read = sdk.listPayments.mock.calls.map((call) => call[0].offset);
      sdk.listPayments.mockClear();
      return read;
    };
    return { all, final, pending, offsets };
  }

  const PAGE = SPARK_PAYMENTS_PER_PAGE;

  it('stores a long history over several syncs, then reads only the new payments', async () => {
    const context = await opened();
    const { offsets } = history(context, PAGE * (SPARK_MAX_PAYMENT_PAGES + 5));
    const sync = async () => {
      await context.wallets.syncAll();
      await context.wallets.idle();
    };
    await sync();
    expect(offsets()).toEqual(Array.from({ length: SPARK_MAX_PAYMENT_PAGES }, (_, page) => page * PAGE));
    // The newest page is known now; the older history goes on where the first sync stopped, up to its end.
    await sync();
    expect(offsets()).toEqual([0, 20, 21, 22, 23, 24, 25].map((page) => page * PAGE));
    await sync();
    expect(offsets()).toEqual([0]);
  });

  it('reads a payment stored as pending again until its status is stored, also beyond the first known page', async () => {
    const context = await opened();
    const { all, final, pending, offsets } = history(context, PAGE * 3);
    all.forEach((entry) => final.add(entry.id));
    final.delete('h120');
    pending.add('h120');
    await context.wallets.syncAll();
    await context.wallets.idle();
    // Pages 0 and 1 are known, but the pending payment is on page 2; then the history is complete (empty page 3).
    expect(offsets()).toEqual([0, PAGE, 2 * PAGE, 3 * PAGE]);
    expect(final.has('h120')).toBe(true);
    expect(pending.size).toBe(0);
  });

  it('logs failed work with a code only and goes on with the next', async () => {
    const { wallets, sdk, log, store } = await opened();
    sdk.syncWallet.mockRejectedValueOnce(new Error('connection reset at host'));
    await wallets.syncAll();
    await wallets.idle();
    expect(log.entries.at(-1)).toMatchObject({
      message: 'spark work failed',
      fields: { account: A, work: 'claim', code: 'unknown' },
    });
    await wallets.syncAll();
    await wallets.idle();
    expect(store.setWalletState).toHaveBeenCalledWith(A, { status: 'ready', balanceSats: 2500 });
  });

  it('queues the same work of a wallet only once, and runs nothing more after the wallet closed', async () => {
    const { wallets, sdk, store } = await opened();
    const sync = deferred<unknown>();
    sdk.syncWallet.mockImplementationOnce(() => sync.promise);
    await wallets.syncAll();
    await new Promise((resolve) => setImmediate(resolve));
    await wallets.syncAll();
    await wallets.syncAll();
    store.openReceives.mockResolvedValueOnce([
      { id: 'r5', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
    ]);
    await wallets.requests();
    store.liveSessions.mockResolvedValue([]);
    await wallets.reconcile();
    await wallets.reconcile();
    await wallets.syncAll();
    sync.resolve({});
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    expect(sdk.receivePayment).not.toHaveBeenCalled();
    expect(sdk.disconnect).toHaveBeenCalledTimes(1);
    expect(store.setWalletState.mock.calls.at(-1)).toEqual([A, { status: 'closed' }]);
  });

  it('does not let a slow wallet hold up another one, and waits in idle for work queued meanwhile', async () => {
    const sessions = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_B },
    ];
    const { wallets, sdks, store, identities } = setup({ sessions });
    identities.push(ID_A, ID_B);
    await wallets.reconcile();
    await wallets.idle();
    const slow = deferred<unknown>();
    sdks.get(ID_A)?.syncWallet.mockImplementationOnce(() => slow.promise);
    await wallets.syncAll();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.setWalletState).toHaveBeenCalledWith(B, { status: 'ready', balanceSats: 2500 });
    expect(store.setWalletState).not.toHaveBeenCalledWith(A, { status: 'ready', balanceSats: 2500 });
    const idle = wallets.idle();
    store.openReceives.mockResolvedValueOnce([
      { id: 'r9', accountId: B, method: 'sparkAddress', amountSats: null, description: null },
    ]);
    await wallets.requests();
    slow.resolve({});
    await idle;
    expect(store.finishReceive).toHaveBeenCalledWith('r9', { paymentRequest: 'lnbc1' });
  });

  it('reads no requests while no wallet is open', async () => {
    const { wallets, store } = setup();
    await wallets.requests();
    expect(store.openReceives).not.toHaveBeenCalled();
    expect(store.openSends).not.toHaveBeenCalled();
  });

  it('creates invoices and addresses as receive jobs of the open wallets only, and fails what the SDK refuses', async () => {
    const { wallets, store, sdk, labels } = await opened();
    store.openReceives.mockResolvedValue([
      { id: 'r1', accountId: A, method: 'bolt11', amountSats: 1000, description: 'tea' },
      { id: 'r2', accountId: A, method: 'bolt11', amountSats: null, description: null },
      { id: 'r3', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
    ]);
    sdk.receivePayment.mockImplementationOnce(async () => {
      await sdk.signers?.spark.signFrost('x');
      return { paymentRequest: 'lnbc1000' };
    });
    sdk.receivePayment.mockResolvedValueOnce({ paymentRequest: 'lnbc' });
    sdk.receivePayment.mockRejectedValueOnce(new SignRefusedError('policy'));
    await wallets.requests();
    await wallets.idle();
    expect(store.openReceives).toHaveBeenCalledWith([A]);
    expect(store.openSends).toHaveBeenCalledWith([A]);
    expect(labels.map((label) => label.job)).toEqual([{ job: 'receive', jobRef: 'r1' }]);
    expect(sdk.receivePayment.mock.calls).toEqual([
      [{ paymentMethod: { type: 'bolt11Invoice', description: 'tea', amountSats: 1000 } }],
      [{ paymentMethod: { type: 'bolt11Invoice', description: '' } }],
      [{ paymentMethod: { type: 'sparkAddress' } }],
    ]);
    expect(store.finishReceive.mock.calls).toEqual([
      ['r1', { paymentRequest: 'lnbc1000' }],
      ['r2', { paymentRequest: 'lnbc' }],
      ['r3', { errorCode: 'signer-refused' }],
    ]);
  });

  const requested = (id: string, destination: string, amountSats: number | null): SendRequest => ({
    id,
    accountId: A,
    destination,
    amountSats,
    status: 'requested',
    package: null,
    signature: null,
  });

  it('prepares a package as a send job and stores it encoded with its transfer id, with or without an amount', async () => {
    const { wallets, store, sdk, labels } = await opened();
    store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000), requested('s2', 'lnbc1', null)]);
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({
      type: 'transfer',
      prepareTransfer: { transferId: 't1', challenge: new Uint8Array([1]) },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'lightning', amount: 5n },
    });
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({ type: 'swap' });
    await wallets.requests();
    await wallets.idle();
    expect(sdk.prepareSendPayment.mock.calls).toEqual([
      [{ paymentRequest: { type: 'input', input: 'spark1x' }, amount: 1000n }],
      [{ paymentRequest: { type: 'input', input: 'lnbc1' } }],
    ]);
    expect(labels.map((label) => label.job)).toEqual([
      { job: 'send', jobRef: 's1' },
      { job: 'send', jobRef: 's2' },
    ]);
    expect(store.prepareSend.mock.calls).toEqual([
      [
        's1',
        {
          package: {
            type: 'transfer',
            prepareTransfer: { transferId: 't1', challenge: { $bytes: '01' } },
            amountSat: 1000,
            feeSat: 3,
            target: { type: 'lightning', amount: { $bigint: '5' } },
          },
          amountSat: 1000,
          feeSat: 3,
          target: { type: 'lightning', amount: { $bigint: '5' } },
          paymentId: 't1',
          expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
        },
      ],
      [
        's2',
        {
          package: { type: 'swap' },
          amountSat: null,
          feeSat: null,
          target: undefined,
          paymentId: null,
          expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
        },
      ],
    ]);
  });

  it('fails a send the SDK cannot prepare', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([requested('s1', 'nonsense', null)]);
    sdk.prepareSendPayment.mockRejectedValueOnce(new Error('Invalid input'));
    await wallets.requests();
    await wallets.idle();
    expect(store.failSend).toHaveBeenCalledWith('s1', 'invalid-destination');
  });

  const signed = (id: string, signature: unknown = { type: 'transfer', signed: { amount: { $bigint: '7' } } }) => ({
    id,
    accountId: A,
    destination: 'x',
    amountSats: null,
    status: 'signed' as const,
    package: { type: 'transfer', prepareTransfer: { challenge: { $bytes: '01' } } },
    signature,
  });

  it('claims a signed package, publishes it decoded once and stores its payment', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([signed('s1'), signed('s2'), signed('s3')]);
    sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'paymentSent', payment: payment({ id: 'sent' }) });
    sdk.publishSignedTransferPackage.mockResolvedValueOnce({
      type: 'paymentsSent',
      payments: [payment({ id: 'batch' })],
    });
    sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
    await wallets.requests();
    await wallets.idle();
    expect(store.claimPublish.mock.calls).toEqual([['s1'], ['s2'], ['s3']]);
    expect(sdk.publishSignedTransferPackage.mock.calls[0]).toEqual([
      {
        signedPackage: {
          unsigned: { type: 'transfer', prepareTransfer: { challenge: new Uint8Array([1]) } },
          signature: { type: 'transfer', signed: { amount: 7n } },
        },
      },
    ]);
    expect(store.publishedSend.mock.calls).toEqual([
      ['s1', 'sent'],
      ['s2', 'batch'],
      ['s3', null],
    ]);
    expect(store.upsertPayments).toHaveBeenCalledTimes(2);
  });

  it('never publishes a package it could not claim, and fails one that cannot be decoded', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([signed('s1'), signed('s2', { $bytes: 'zz' })]);
    store.claimPublish.mockResolvedValueOnce(false);
    await wallets.requests();
    await wallets.idle();
    expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
    expect(store.failSend).toHaveBeenCalledWith('s2', 'invalid-package');
    expect(store.claimPublish).toHaveBeenCalledTimes(1);
  });

  it('leaves the outcome of every failed publish unknown, whatever the error says, and never fails it', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([signed('s1'), signed('s2'), signed('s3'), signed('s4')]);
    sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('Insufficient funds'));
    sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('failed to parse response'));
    sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('transfer expired'));
    sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('connection reset'));
    await wallets.requests();
    await wallets.idle();
    expect(store.unknownSend.mock.calls).toEqual([
      ['s1', 'insufficient-funds'],
      ['s2', 'invalid-destination'],
      ['s3', 'expired'],
      ['s4', 'unknown'],
    ]);
    expect(store.failSend).not.toHaveBeenCalled();
    expect(store.publishedSend).not.toHaveBeenCalled();
  });
});

describe('SparkWallets: the job spark.address (docs/lightning-address.md, section 7)', () => {
  const LIGHTNING = { domain: 'dfx.swiss', serverAddress: '10.0.3.7' };

  it('gives the SDK the address domain as its LNURL domain while the Lightning address is on', async () => {
    const { wallets, configs } = setup({ lightningAddress: LIGHTNING });
    await wallets.reconcile();
    await wallets.idle();
    expect(configs[0]).toMatchObject({ lnurlDomain: 'http://dfx.swiss' });
  });

  it('queues nothing while the Lightning address is off', async () => {
    const { wallets, labels } = setup();
    await wallets.reconcile();
    await wallets.idle();
    labels.length = 0;
    await wallets.addresses();
    await wallets.idle();
    expect(labels).toEqual([]);
  });

  it("runs the job once per open wallet on its queue, and labels the wallet's sign requests as the job says", async () => {
    const runs: AddressWallet[] = [];
    const gate = deferred();
    const addresses = {
      run: jest.fn(async (wallet: AddressWallet) => {
        runs.push(wallet);
        await gate.promise;
        wallet.setJob({ job: 'address', jobRef: 'row-1', register: { domain: 'dfx.swiss', name: 'f37ee27f7d3264c7' } });
        await (wallet.sdk as unknown as FakeSdk).signers?.spark.signFrost('x');
      }),
    };
    const { wallets, labels, sdks } = setup({
      lightningAddress: LIGHTNING,
      addresses: addresses as unknown as SparkAddresses,
    });
    await wallets.reconcile();
    await wallets.idle();
    labels.length = 0;
    await wallets.addresses();
    // Queued once, also when the job runs again while the first run waits.
    await wallets.addresses();
    await new Promise((resolve) => setImmediate(resolve));
    expect(addresses.run).toHaveBeenCalledTimes(1);
    expect(runs[0]).toMatchObject({ accountId: A, identityPublicKey: ID_A, sdk: sdks.get(ID_A) });
    gate.resolve();
    await wallets.idle();
    expect(labels).toEqual([
      {
        account: A,
        job: { job: 'address', jobRef: 'row-1', register: { domain: 'dfx.swiss', name: 'f37ee27f7d3264c7' } },
        method: 'signFrost',
      },
    ]);
    // After the work the wallet's label is the session again.
    labels.length = 0;
    await wallets.syncAll();
    await wallets.idle();
    expect(labels.map((label) => label.job.job)).toEqual(['claim']);
  });
});

describe('SparkWallets defaults', () => {
  it('uses the real clock when none is given', async () => {
    const context = setup();
    const wallets = new SparkWallets({
      config: CONFIG,
      loader: context.loader as unknown as SparkSdkLoader,
      bridge: {} as SignBridge,
      store: context.store as unknown as SparkSyncStore,
      chain: context.chain,
      log: context.log,
    });
    context.loader.load.mockRejectedValueOnce(new Error('down'));
    await wallets.reconcile();
    await wallets.idle();
    await wallets.reconcile();
    await wallets.idle();
    expect(context.loader.load).toHaveBeenCalledTimes(1);
  });
});
