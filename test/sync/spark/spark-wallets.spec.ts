import type { BalanceReloadSource } from '../../../src/sync/balances/balance-reloads';
import type { ClaimCall } from '../../../src/sync/spark/claim-calls';
import { ClaimLeavesError, RecentTransfer, WaitingTransfers } from '../../../src/sync/spark/claim-leaves';
import { MAX_CHECKS_PER_MINUTE } from '../../../src/sync/spark/incoming-checks';
import { Limiter } from '../../../src/sync/spark/limiter';
import {
  type FollowEvents,
  type OperatorEvent,
  RECONNECT_SPREAD_MS,
  type TransferEvent,
} from '../../../src/sync/spark/operator-events';
import type { SdkInstance, SdkPayment, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import {
  LOGIN_METHOD,
  MAX_SIGN_LEAVES,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignStoppedError,
  SignTimeoutError,
} from '../../../src/sync/spark/sign-bridge';
import { SparkChainService, sparkFiatService, sparkLnurlClient } from '../../../src/sync/spark/spark-chain-service';
import { encodeSparkValue } from '../../../src/sync/spark/spark-codec';
import type { SparkSyncConfig } from '../../../src/sync/spark/spark-config';
import type { PendingPayment, SendRequest, SparkSyncStore } from '../../../src/sync/spark/spark-store';
import {
  LeafLimitError,
  MAX_ANNOUNCED,
  MAX_BALANCE_ROUNDS,
  NAMED_REFUSALS,
  OperatorEventSource,
  RECENT_MARGIN_MS,
  SIZE_REFUSALS,
  SendEndError,
  SPARK_FAILURE_MEMORY_MS,
  SPARK_MAX_PAYMENT_PAGES,
  SPARK_PAYMENTS_PER_PAGE,
  SPARK_REOPEN_AFTER_MS,
  SPARK_REOPEN_MAX_MS,
  SPARK_SYNC_WAIT_MS,
  SparkWallets,
  UnsupportedPackageError,
  claimRefusalCode,
  sparkErrorCode,
  sparkReopenDelayMs,
  toStoredPayment,
} from '../../../src/sync/spark/spark-wallets';
import type { AddressWallet, SparkAddresses } from '../../../src/sync/spark/spark-addresses';
import { MemoryLogger } from '../support/fakes';
import { operatorLoginChallenge } from '../support/login-challenge';
import { contextLeaf, fakeLeaves, rawTx, requestLeaf, storedNode, storedTx } from './sign-context.fixtures';

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';
const ID_A = `02${'aa'.repeat(32)}`;
const ID_B = `03${'bb'.repeat(32)}`;
const NOW = 1_800_000_000_000;
/** The fields of a `spark send step` line of a step that asked the device nothing, on a clock that stands still. */
const STEP_TIMES = {
  readyMs: null,
  waitMs: 0,
  firstSignMs: null,
  signs: 0,
  logins: 0,
  signWaitMs: 0,
  afterSignMs: null,
  ms: 0,
};

const CONFIG: Extract<SparkSyncConfig, { enabled: true }> = {
  enabled: true,
  apiKey: 'breez-key',
  storage: { kind: 'postgres', url: 'postgres://spark@db/spark' },
  sessionLiveSeconds: 60,
  sessionIntervalMs: 5000,
  syncIntervalMs: 30000,
  checkIntervalMs: 3000,
  fullSyncIntervalMs: 60000,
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
      // One leaf worth amount plus fee (`setup`).
      prepareTransfer: { transferId: 't1', receiverPublicKey: [2], leaves: [requestLeaf('leaf-a')] },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'spark', address: 'spark1x' },
    })),
    publishSignedTransferPackage: jest.fn(async () => ({ type: 'paymentSent', payment: payment({ id: 'sent' }) })),
    updateUserSettings: jest.fn(async () => undefined),
    addEventListener: jest.fn(async () => 'listener'),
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
    /** False: the wallets get no store of their own leaves (the SDK keeps its state in a directory). */
    leafStore?: boolean;
    /** False: the configuration names no operator to ask; `none`: the wallets are given no source at all. */
    claimSource?: false | 'none';
    /** What the operators answer when asked which transfers wait for a wallet; absent: they cannot be asked. */
    waiting?: (identity: string, signal: AbortSignal, admit: () => boolean) => Promise<WaitingTransfers>;
    /**
     * The events of the operators and the balance they answer; absent: the wallets are given no source of events.
     * Without `claims` no claim call of this service is seen; without `named` the operators know no transfer by its id.
     */
    events?: Omit<OperatorEventSource, 'claims' | 'named'> & Partial<Pick<OperatorEventSource, 'claims' | 'named'>>;
    lightningAddress?: typeof CONFIG.lightningAddress;
    addresses?: SparkAddresses;
    /** The switches of the networks Spark and Lightning; absent: both run. */
    networks?: { spark: boolean; lightning: boolean };
    balanceOrPaymentsChanged?: () => void;
    /** True: the wallets are given no clock and use their own, as in production. */
    ownClock?: boolean;
    /** True: the reconnects of the event streams are spread as in production; else they are not. */
    spread?: boolean;
    balanceReloads?: BalanceReloadSource;
  } = {},
) {
  // The wallets' own leaves and their values; `leaf-a` is the one leaf of the fake SDK's package (1000 + 3 sats).
  const leafValues = new Map<string, number>([['leaf-a', 1003]]);
  // Stored nodes and stored parents a test puts into the SDK's leaf store itself, by leaf id.
  const storedNodes = new Map<string, unknown>();
  const storedParents = new Map<string, unknown>();
  // Leaves the store holds that the wallet can no longer spend (reserved or spent since).
  const unavailableLeaves = new Set<string>();
  const leaves = fakeLeaves(leafValues, storedNodes, storedParents, unavailableLeaves);
  // The leaves of pending transfers, as the coordinator would answer them: every leaf a claim names, worth 500 sats.
  const claimLeaves = jest.fn(
    async (_identity: string, request: unknown) =>
      new Map<string, unknown>(
        (request as { leaves: { nodeId: { id: string } }[] }).leaves.map(({ nodeId }) => [
          nodeId.id,
          contextLeaf(nodeId.id, 500),
        ]),
      ),
  );
  // The source is made from the configuration the SDK instances are built with.
  const claimSourceFor = jest.fn((_sdkConfig: unknown) => (options.claimSource === false ? undefined : claimLeaves));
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
    setIncoming: jest.fn(async () => undefined),
    setBalance: jest.fn(async () => undefined),
    raiseBalance: jest.fn(async () => false),
    raiseClaimed: jest.fn(async () => false),
    lastSync: jest.fn(async () => null),
    paymentStatuses: jest.fn(async () => new Map<string, string>()),
    setClaimed: jest.fn(async () => undefined),
    announcePayment: jest.fn(async () => undefined),
    // Every payment is stored like this already, unless a test says otherwise.
    upsertPayments: jest.fn(async () => new Map<string, boolean>()),
    expireRefreshes: jest.fn(async () => null),
    runningRefreshes: jest.fn(async () => []),
    endRefresh: jest.fn(async () => undefined),
    failRefresh: jest.fn(async () => undefined),
    purgeRefreshes: jest.fn(async () => undefined),
    finalPaymentIds: jest.fn(async () => new Set<string>()),
    pendingPayments: jest.fn(async () => new Map<string, PendingPayment>()),
    endPayment: jest.fn(async () => true),
    openReceives: jest.fn(async () => []),
    finishReceive: jest.fn(async () => undefined),
    openSends: jest.fn(async () => []),
    prepareSend: jest.fn(async () => undefined),
    prepareSwap: jest.fn(async () => undefined),
    claimSwap: jest.fn(async () => undefined),
    reofferSwap: jest.fn(async () => true),
    storeSwappedPackage: jest.fn(async () => undefined),
    interruptedSwaps: jest.fn(async () => undefined),
    claimPublish: jest.fn(async () => true),
    publishedSend: jest.fn(async () => undefined),
    failSend: jest.fn(async () => undefined),
    unknownSend: jest.fn(async () => undefined),
    interruptedPublishes: jest.fn(async () => undefined),
    settleSends: jest.fn(async () => undefined),
    unsettled: jest.fn(async () => false),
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
  const events = options.events && { claims: () => () => undefined, named: async () => [], ...options.events };
  const wallets = new SparkWallets({
    config: {
      ...CONFIG,
      storage: options.storage ?? CONFIG.storage,
      maxParallelOpens: options.maxParallelOpens ?? CONFIG.maxParallelOpens,
      maxOpenWallets: options.maxOpenWallets ?? CONFIG.maxOpenWallets,
      ...(options.lightningAddress ? { lightningAddress: options.lightningAddress } : {}),
    },
    addresses: options.addresses,
    balanceOrPaymentsChanged: options.balanceOrPaymentsChanged,
    balanceReloads: options.balanceReloads,
    ...(options.networks ? { networks: options.networks } : {}),
    loader: loader as unknown as SparkSdkLoader,
    bridge: bridge as unknown as SignBridge,
    store: store as unknown as SparkSyncStore,
    chain,
    log,
    ...(options.leafStore === false ? {} : { leaves }),
    ...(options.claimSource === 'none' ? {} : { claimLeaves: claimSourceFor }),
    ...(options.waiting ? { waitingTransfers: () => options.waiting } : {}),
    ...(events ? { operatorEvents: () => events } : {}),
    ...(options.ownClock ? {} : { now: () => clock.now }),
    ...(options.spread ? {} : { random: () => 0 }),
  });
  return {
    wallets,
    leafValues,
    unavailableLeaves,
    storedNodes,
    storedParents,
    leaves,
    claimLeaves,
    claimSourceFor,
    store,
    module,
    configs,
    builder,
    loader,
    sdks,
    clock,
    log,
    labels,
    bridge,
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
    [new Error('Insufficient funds'), 'insufficient-funds'],
    [new Error('Amount is below the minimum of 330 sats'), 'below-minimum'],
    [new Error('quote expired'), 'expired'],
    [new Error('Invalid input'), 'invalid-destination'],
    ['unsupported thing', 'invalid-destination'],
    [new Error('boom at spark1qqq'), 'unknown'],
    [new UnsupportedPackageError(), 'unsupported-package'],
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
      // The sync right after the open.
      [A, { status: 'ready', balanceSats: 2500 }],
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
      // The SDK passes the operators' challenge as bytes, issued at the time of the sync service's clock.
      await builder.signers[0].spark[LOGIN_METHOD](operatorLoginChallenge(ID_A, { timestamp: Math.floor(NOW / 1000) }));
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
      // The sync right after the open.
      { job: 'claim', jobRef: null },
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

  // A publish that threw before its claim (a database error) still dropped the package, so the wallet,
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
  /** A wallet that is not opened yet, with its SDK. */
  function unopened(options: Parameters<typeof setup>[0] = {}) {
    const context = setup(options);
    return { ...context, sdk: context.sdks.get(ID_A) as FakeSdk };
  }

  /** An open wallet whose sync right after the open ran, with the calls of the SDK, the store and the device cleared. */
  async function opened(options: Parameters<typeof setup>[0] = {}) {
    const context = unopened(options);
    await context.wallets.reconcile();
    await context.wallets.idle();
    for (const sdk of context.sdks.values()) {
      Object.values(sdk).forEach((mock) => (jest.isMockFunction(mock) ? mock.mockClear() : undefined));
    }
    Object.values(context.store).forEach((mock) => mock.mockClear());
    context.bridge.call.mockClear();
    context.labels.length = 0;
    return context;
  }

  /** Lets queued work run as far as it can without waiting for work that hangs. */
  const flush = async () => {
    for (let turn = 0; turn < 10; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  describe('the reload of the balances', () => {
    const reload = { key: `${A}:1`, accountId: A };
    /** The source of the reloads with this one open, until it is answered. */
    function source(...pending: { key: string; accountId: string }[]) {
      const answered: string[] = [];
      return {
        answered,
        add: () => pending.push(reload),
        balanceReloads: {
          pending: () => pending.filter(({ key }) => !answered.includes(key)),
          answered: (key: string) => void answered.push(key),
        },
      };
    }

    it('syncs an open wallet once and answers when its balance is stored', async () => {
      const reloads = source();
      const { wallets, store, sdk } = await opened({ balanceReloads: reloads.balanceReloads });
      const stored = deferred();
      store.setWalletState.mockImplementationOnce(() => stored.promise);
      reloads.add();
      await wallets.reconcile();
      await flush();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(reloads.answered).toEqual([]);
      // The reload waits for the sync that runs for it, and orders no other one.
      await wallets.reconcile();
      stored.resolve();
      await wallets.idle();
      expect(reloads.answered).toEqual([reload.key]);
      await wallets.reconcile();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('does not count a sync that began before, and orders the next one by itself when that sync ends', async () => {
      const reloads = source();
      const { wallets, sdk } = await opened({ balanceReloads: reloads.balanceReloads });
      const claim = deferred<unknown>();
      sdk.syncWallet.mockImplementationOnce(() => claim.promise);
      await wallets.syncAll();
      await flush();
      reloads.add();
      // The sync that runs holds its key, so this run can queue none.
      await wallets.reconcile();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      claim.resolve({});
      await wallets.idle();
      // No further run of a job: the end of the first sync ordered the second one.
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      expect(reloads.answered).toEqual([reload.key]);
      // The second sync began for the reload, so no third one follows, neither by itself nor by the next run.
      await wallets.reconcile();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    it('orders that next sync also for a reload no run of the sessions job has seen yet', async () => {
      const reloads = source();
      const { wallets, sdk } = await opened({ balanceReloads: reloads.balanceReloads });
      const claim = deferred<unknown>();
      sdk.syncWallet.mockImplementationOnce(() => claim.promise);
      await wallets.syncAll();
      await flush();
      reloads.add();
      claim.resolve({});
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      expect(reloads.answered).toEqual([reload.key]);
    });

    it('orders no sync by itself after a sync that could not store what it read', async () => {
      const reloads = source();
      const { wallets, sdk } = await opened({ balanceReloads: reloads.balanceReloads });
      const claim = deferred<unknown>();
      sdk.syncWallet.mockImplementationOnce(() => claim.promise);
      await wallets.syncAll();
      await flush();
      reloads.add();
      sdk.getInfo.mockRejectedValueOnce(new Error('operators down'));
      claim.resolve({});
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(reloads.answered).toEqual([]);
    });

    it('leaves a reload that arrives while the sessions are read to the next run, which knows its session', async () => {
      const reloads = source();
      const { wallets, store, sdk } = unopened({ sessions: [], balanceReloads: reloads.balanceReloads });
      // The session starts and the reload arrives after the read of the sessions began: its answer holds no session.
      store.liveSessions.mockImplementationOnce(async () => {
        reloads.add();
        return [];
      });
      await wallets.reconcile();
      expect(reloads.answered).toEqual([]);
      store.liveSessions.mockImplementation(async () => [{ accountId: A, identityPublicKey: ID_A }]);
      await wallets.reconcile();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(reloads.answered).toEqual([reload.key]);
    });

    it('answers at once for an account without a live session: nobody can be asked', async () => {
      const reloads = source(reload);
      const { wallets, sdk } = unopened({ sessions: [], balanceReloads: reloads.balanceReloads });
      await wallets.reconcile();
      expect(reloads.answered).toEqual([reload.key]);
      expect(sdk.syncWallet).not.toHaveBeenCalled();
    });

    it('stays open while the wallet is not open yet, and is answered by the sync after the open', async () => {
      const reloads = source(reload);
      const { wallets, sdk } = unopened({ balanceReloads: reloads.balanceReloads });
      await wallets.reconcile();
      expect(reloads.answered).toEqual([]);
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(reloads.answered).toEqual([reload.key]);
    });

    it('stays open after a sync that failed, until the next run of spark.sync reads the wallet', async () => {
      const reloads = source();
      const { wallets, sdk } = await opened({ balanceReloads: reloads.balanceReloads });
      sdk.syncWallet.mockRejectedValueOnce(new Error('operators down'));
      reloads.add();
      await wallets.reconcile();
      await wallets.idle();
      await wallets.reconcile();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(reloads.answered).toEqual([]);
      await wallets.syncAll();
      await wallets.idle();
      expect(reloads.answered).toEqual([reload.key]);
    });
  });

  describe('the sync right after an open', () => {
    /** Holds the store of the state `ready` of an open until the returned promise is settled. */
    function holdReady(store: FakeStore) {
      const ready = deferred();
      store.setWalletState.mockImplementation(async (_account: string, state: Record<string, unknown>) => {
        if (state.status === 'ready' && state.balanceSats === undefined) {
          await ready.promise;
        }
      });
      return ready;
    }

    const arrived = payment({ id: 'while-closed' });

    it('stores what arrived while the wallet was closed without a run of spark.sync, as a claim job', async () => {
      const { wallets, store, sdk, labels } = unopened();
      sdk.listPayments.mockResolvedValue({ payments: [arrived] });
      await wallets.reconcile();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(labels).toEqual([{ account: A, job: { job: 'claim', jobRef: null }, method: 'signFrost' }]);
      expect(store.upsertPayments.mock.calls).toEqual([[A, [toStoredPayment(arrived)]]]);
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
    });

    it('starts only once the state ready is stored', async () => {
      const { wallets, store, sdk } = unopened();
      const ready = holdReady(store);
      await wallets.reconcile();
      await flush();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready' });
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      ready.resolve();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('runs after a send queued while the wallet opens, and waits for no signature, so interrupted sends are settled', async () => {
      const { wallets, store, sdk } = unopened();
      const ready = holdReady(store);
      await wallets.reconcile();
      await flush();
      store.openSends.mockResolvedValueOnce([requested('s0', 'spark1x', 1000)]);
      await wallets.requests();
      ready.resolve();
      await wallets.idle();
      // The package of s0 waits for its signature now; the sync ran all the same.
      expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s0']);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      const calledAt = (mock: jest.Mock) => mock.mock.invocationCallOrder[0];
      expect(calledAt(store.prepareSend)).toBeLessThan(calledAt(sdk.syncWallet));
      expect(calledAt(store.interruptedPublishes)).toBeLessThan(calledAt(store.settleSends));
      expect(calledAt(store.interruptedSwaps)).toBeLessThan(calledAt(store.settleSends));
    });

    it('gets no second sync from a run of spark.sync while it is queued or runs', async () => {
      const { wallets, store, sdk } = unopened();
      const ready = holdReady(store);
      const claim = deferred<unknown>();
      sdk.syncWallet.mockImplementationOnce(() => claim.promise);
      await wallets.reconcile();
      await flush();
      await wallets.syncAll();
      ready.resolve();
      await flush();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      await wallets.syncAll();
      claim.resolve({});
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('is not queued for a wallet whose session ended while ready was stored', async () => {
      const { wallets, store, sdk } = unopened();
      const ready = holdReady(store);
      await wallets.reconcile();
      await flush();
      store.liveSessions.mockResolvedValueOnce([]);
      await wallets.reconcile();
      ready.resolve();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      expect(sdk.disconnect).toHaveBeenCalledTimes(1);
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'closed' });
    });

    it('is not queued for an open that failed, at the operators or at the store of ready', async () => {
      const refused = unopened();
      refused.sdk.updateUserSettings.mockRejectedValueOnce(new SignTimeoutError());
      const unstored = unopened();
      // `connecting` is stored, `ready` is not.
      unstored.store.setWalletState.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('db down'));
      for (const { wallets, sdk, log } of [refused, unstored]) {
        await wallets.reconcile();
        await wallets.idle();
        expect(log.messages('warn')).toEqual(['spark wallet did not open']);
        expect(wallets.openAccounts).toEqual([]);
        expect(sdk.syncWallet).not.toHaveBeenCalled();
      }
    });

    it('leaves the wallet open when it fails, and the next run of spark.sync tries again', async () => {
      const { wallets, store, sdk, log } = unopened();
      sdk.listPayments.mockResolvedValue({ payments: [arrived] });
      sdk.syncWallet.mockRejectedValueOnce(new Error('connection reset at host'));
      await wallets.reconcile();
      await wallets.idle();
      expect(log.entries.at(-1)).toMatchObject({
        message: 'spark work failed',
        fields: { account: A, work: 'claim', code: 'unknown' },
      });
      expect(wallets.openAccounts).toEqual([A]);
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready' });
      expect(store.upsertPayments).not.toHaveBeenCalled();
      await wallets.syncAll();
      await wallets.idle();
      expect(store.upsertPayments.mock.calls).toEqual([[A, [toStoredPayment(arrived)]]]);
    });
  });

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
  function history(context: ReturnType<typeof unopened>, count: number) {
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
      return new Map();
    });
    store.finalPaymentIds.mockImplementation(
      async (_account: string, ids: string[]) => new Set(ids.filter((id) => final.has(id))),
    );
    store.pendingPayments.mockImplementation(
      async () => new Map([...pending].map((id) => [id, { paidAt: 1_700_000_000_000, announced: false }])),
    );
    const offsets = () => {
      const read = sdk.listPayments.mock.calls.map((call) => call[0].offset);
      sdk.listPayments.mockClear();
      return read;
    };
    return { all, final, pending, offsets };
  }

  const PAGE = SPARK_PAYMENTS_PER_PAGE;

  it('stores a long history over several syncs, then reads only the new payments', async () => {
    const context = unopened();
    const { offsets } = history(context, PAGE * (SPARK_MAX_PAYMENT_PAGES + 5));
    const sync = async () => {
      await context.wallets.syncAll();
      await context.wallets.idle();
    };
    // The first sync is the one right after the open.
    await context.wallets.reconcile();
    await context.wallets.idle();
    expect(offsets()).toEqual(Array.from({ length: SPARK_MAX_PAYMENT_PAGES }, (_, page) => page * PAGE));
    // The newest page is known now; the older history goes on where the first sync stopped, up to its end.
    await sync();
    expect(offsets()).toEqual([0, 20, 21, 22, 23, 24, 25].map((page) => page * PAGE));
    await sync();
    expect(offsets()).toEqual([0]);
  });

  it('reads a payment stored as pending again until its status is stored, also beyond the first known page', async () => {
    const context = unopened();
    const { all, final, pending, offsets } = history(context, PAGE * 3);
    all.forEach((entry) => final.add(entry.id));
    final.delete('h120');
    pending.add('h120');
    // Read by the sync right after the open.
    await context.wallets.reconcile();
    await context.wallets.idle();
    // Pages 0 and 1 are known, but the pending payment is on page 2; then the history is complete (empty page 3).
    expect(offsets()).toEqual([0, PAGE, 2 * PAGE, 3 * PAGE]);
    expect(final.has('h120')).toBe(true);
    expect(pending.size).toBe(0);
  });

  describe('the call once a sync changed the balance or a payment (`balanceOrPaymentsChanged`)', () => {
    /** A wallet whose sync right after the open ran and was reported; `sync` runs the next one. */
    async function reported(options: Parameters<typeof setup>[0] = {}) {
      const changed = jest.fn();
      const context = await opened({ ...options, balanceOrPaymentsChanged: changed });
      expect(changed).toHaveBeenCalledTimes(1);
      changed.mockClear();
      const sync = async () => {
        await context.wallets.syncAll();
        await context.wallets.idle();
      };
      const balance = (sats: bigint) =>
        context.sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: sats });
      return { ...context, changed, sync, balance };
    }

    it('comes once after the first sync of an open, when the payments and the balance are stored', async () => {
      const order: string[] = [];
      const { wallets, store } = unopened({ balanceOrPaymentsChanged: () => order.push('changed') });
      store.upsertPayments.mockImplementation(async () => {
        await flush();
        order.push('payments');
        return new Map([['p1', true]]);
      });
      store.setWalletState.mockImplementation(async (_account: string, state: { balanceSats?: number }) => {
        await flush();
        order.push(state.balanceSats === undefined ? 'state' : 'balance');
      });
      await wallets.reconcile();
      await wallets.idle();
      expect(order).toEqual(['state', 'state', 'payments', 'balance', 'changed']);
    });

    it('comes once after a sync that changed the balance, and not after one that changed nothing', async () => {
      const { changed, sync, balance } = await reported();
      await sync();
      expect(changed).not.toHaveBeenCalled();
      balance(2600n);
      await sync();
      expect(changed).toHaveBeenCalledTimes(1);
      await sync();
      expect(changed).toHaveBeenCalledTimes(1);
    });

    // A pending send took its amount from the balance already: once it is final, only the payment changes.
    // Regression: the history shows an amount, a fee and details too, and was not computed again when only they changed.
    it.each([
      ['the status', true],
      ['only its amount, fee or details', false],
    ])('comes once after a sync that changed %s of a payment with the same balance', async (_what, status) => {
      const { changed, sync, store } = await reported();
      store.upsertPayments.mockResolvedValueOnce(new Map([['p1', status]]));
      await sync();
      expect(changed).toHaveBeenCalledTimes(1);
      await sync();
      expect(changed).toHaveBeenCalledTimes(1);
    });

    it('comes after a sync that stored only older history', async () => {
      const changed = jest.fn();
      const context = unopened({ balanceOrPaymentsChanged: changed });
      const count = PAGE * (SPARK_MAX_PAYMENT_PAGES + 5);
      const { final } = history(context, count);
      const { wallets, store } = context;
      const remember = store.upsertPayments.getMockImplementation() as (...args: unknown[]) => Promise<void>;
      store.upsertPayments.mockImplementation(async (account: string, rows: { id: string }[]) => {
        const added = rows.filter((row) => !final.has(row.id));
        await remember(account, rows);
        return new Map(added.map((row) => [row.id, true]));
      });
      await wallets.reconcile();
      await wallets.idle();
      expect(final.size).toBe(PAGE * SPARK_MAX_PAYMENT_PAGES);
      expect(changed).toHaveBeenCalledTimes(1);
      await wallets.syncAll();
      await wallets.idle();
      expect(final.size).toBe(count);
      expect(changed).toHaveBeenCalledTimes(2);
      await wallets.syncAll();
      await wallets.idle();
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it('does not come after a sync whose claim failed', async () => {
      const { changed, sync, sdk, balance } = await reported();
      balance(2600n);
      sdk.syncWallet.mockRejectedValueOnce(new Error('operators down'));
      await sync();
      expect(changed).not.toHaveBeenCalled();
    });

    // What was stored before the failure is stored like this already at the next sync, which then changes nothing.
    it.each(['upsertPayments', 'settleSends', 'setWalletState'] as const)(
      'does not come after a sync that failed at %s, but after the next one that stores everything',
      async (step) => {
        const { changed, sync, store } = await reported();
        store[step].mockRejectedValueOnce(new Error('db down'));
        await sync();
        expect(changed).not.toHaveBeenCalled();
        await sync();
        expect(changed).toHaveBeenCalledTimes(1);
        await sync();
        expect(changed).toHaveBeenCalledTimes(1);
      },
    );

    it('comes for each change of the balance, also back to an earlier one after a sync that failed once it was stored', async () => {
      const { changed, sync, store, balance } = await reported({ waiting: async () => ({ ids: [], more: false }) });
      balance(2000n);
      store.unsettled.mockRejectedValueOnce(new Error('db down'));
      await sync();
      expect(store.unsettled).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledTimes(1);
      balance(2500n);
      await sync();
      expect(changed).toHaveBeenCalledTimes(2);
    });

    it('comes after the sync that follows a publish, which stored the payment itself', async () => {
      const { changed, sync, store, wallets } = await reported();
      store.openSends.mockResolvedValueOnce([signed('s1')]);
      await wallets.requests();
      await wallets.idle();
      expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
      expect(changed).not.toHaveBeenCalled();
      await sync();
      expect(changed).toHaveBeenCalledTimes(1);
      await sync();
      expect(changed).toHaveBeenCalledTimes(1);
    });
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
    store.setWalletState.mockClear();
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

  describe('checks whether a transfer waits (incoming-checks.ts)', () => {
    /** An open wallet synced once, whose operators answer what `waiting` is set to. */
    async function checked(options: Parameters<typeof setup>[0] = {}) {
      const waiting = jest.fn(async (_identity: string, _signal: AbortSignal): Promise<WaitingTransfers> => ({
        ids: [],
        more: false,
      }));
      const context = await opened({ ...options, waiting });
      const check = async () => {
        context.clock.now += CONFIG.checkIntervalMs;
        await context.wallets.checkIncoming();
        await flush();
        await context.wallets.idle();
      };
      const tick = async () => {
        await context.wallets.syncAll();
        await context.wallets.idle();
      };
      return { ...context, waiting, check, tick };
    }

    // That accounts with `seed_protection` `prf` and `password` are checked alike is tested in `../spark.db-spec.ts`.
    it('starts one sync when one waits and none when none does, which alone asks the device', async () => {
      const { store, waiting, check, tick, sdk, labels } = await checked();
      await check();
      await tick();
      expect(waiting.mock.calls.map(([identity]) => identity)).toEqual([ID_A]);
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      expect(labels).toEqual([]);
      // The sync claims the transfer and stores it as a payment.
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      waiting.mockResolvedValueOnce({ ids: ['t1'], more: false });
      await check();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(labels).toEqual([{ account: A, job: { job: 'claim', jobRef: null }, method: 'signFrost' }]);
      await check();
      await tick();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['pause', 1],
      ['limit of requests a minute', MAX_CHECKS_PER_MINUTE],
    ])('keeps its %s when the wall clock is set forward', async (limit, requests) => {
      let sent = 0;
      const waiting = async (_identity: string, _signal: AbortSignal, admit: () => boolean) => {
        if (!admit()) {
          throw new ClaimLeavesError('held-back');
        }
        sent++;
        if (limit === 'pause') {
          throw new ClaimLeavesError('grpc-8');
        }
        return { ids: [], more: false };
      };
      // Before the wallets are made: they may keep the function itself.
      const real = Date.now;
      let ahead = 0;
      const wallClock = jest.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
      try {
        const { wallets } = await opened({ waiting, ownClock: true });
        for (let run = 0; run < requests; run++) {
          await wallets.checkIncoming();
          await flush();
        }
        expect(sent).toBe(requests);
        ahead = 3_600_000;
        await wallets.checkIncoming();
        await flush();
      } finally {
        wallClock.mockRestore();
      }
      expect(sent).toBe(requests);
    });

    it('syncs a wallet for which nothing waits after the full sync interval', async () => {
      const { clock, check, tick, sdk } = await checked();
      clock.now += CONFIG.fullSyncIntervalMs - 2 * CONFIG.checkIntervalMs;
      await check();
      await tick();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      await check();
      await tick();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('is not checked while a sync is queued or runs, which adds no second one', async () => {
      const { wallets, waiting, sdk } = await checked();
      const claim = deferred<unknown>();
      sdk.syncWallet.mockImplementationOnce(() => claim.promise);
      waiting.mockResolvedValue({ ids: ['t1'], more: false });
      await wallets.checkIncoming();
      await flush();
      await wallets.checkIncoming();
      await wallets.syncAll();
      await flush();
      expect(waiting).toHaveBeenCalledTimes(1);
      claim.resolve({});
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('holds up no send: a send runs while a check waits for its answer, and before the sync the answer queues', async () => {
      const { wallets, store, waiting, sdk } = await checked();
      const answer = deferred<WaitingTransfers>();
      waiting.mockReturnValueOnce(answer.promise);
      await wallets.checkIncoming();
      await flush();
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSend).toHaveBeenCalledTimes(1);
      // The next send runs while the answer comes in: the sync waits for it.
      const preparing = deferred<unknown>();
      sdk.prepareSendPayment.mockImplementationOnce(() => preparing.promise);
      store.openSends.mockResolvedValueOnce([requested('s2', 'spark1x', 1000), requested('s3', 'spark1x', 1000)]);
      await wallets.requests();
      await flush();
      answer.resolve({ ids: ['t1'], more: false });
      await flush();
      preparing.resolve({ prepared: true });
      await wallets.idle();
      expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s1', 's2', 's3']);
      // It also waits for the signatures of the prepared packages, like every sync.
      expect(sdk.syncWallet).not.toHaveBeenCalled();
    });

    it.each<[string, (context: Awaited<ReturnType<typeof checked>>) => void]>([
      ['a payment is pending or a send is of unknown outcome', ({ store }) => store.unsettled.mockResolvedValue(true)],
      [
        'the store cannot say whether something is open',
        ({ store }) => store.unsettled.mockRejectedValue(new Error('x')),
      ],
      [
        'older history is left to read',
        ({ sdk, store }) => {
          sdk.listPayments.mockImplementation(async ({ offset }: { offset: number }) => ({
            payments: Array.from({ length: SPARK_PAYMENTS_PER_PAGE }, (_, index) =>
              payment({ id: `h${offset + index}` }),
            ),
          }));
          store.finalPaymentIds.mockImplementation(async (_account: string, ids: string[]) => new Set(ids));
        },
      ],
      [
        'a claim was refused for its size',
        ({ sdk, bridge }) => {
          bridge.call.mockRejectedValue(new SignRefusedError('answer-too-large'));
          sdk.syncWallet.mockImplementation(async () => {
            await sdk.signers?.spark
              .prepareClaim({ transferId: 't', leaves: [requestLeaf('leaf-c')] })
              .catch(() => undefined);
          });
        },
      ],
    ])('keeps the sync at every run of spark.sync while %s', async (_label, arrange) => {
      const context = await opened({ waiting: async () => ({ ids: [], more: false }) });
      const { wallets, sdk, clock } = context;
      // A history that is not read to its end needs an open whose first sync did not reach it.
      arrange(context as unknown as Awaited<ReturnType<typeof checked>>);
      context.store.liveSessions.mockResolvedValueOnce([]);
      await wallets.reconcile();
      await wallets.idle();
      await wallets.reconcile();
      await wallets.idle();
      const syncs = sdk.syncWallet.mock.calls.length;
      clock.now += CONFIG.checkIntervalMs;
      await wallets.checkIncoming();
      await flush();
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(syncs + 1);
    });

    it.each(['signed', 'confirmed'] as const)(
      'syncs at the next run of spark.sync after a %s send ended, also one that ended during a sync',
      async (status) => {
        const { wallets, store, waiting, check, tick, sdk } = await checked();
        const send = { ...requested('s1', 'spark1x', 1000), status, package: {}, signature: {} };
        await check();
        store.openSends.mockResolvedValueOnce([send]);
        await wallets.requests();
        await wallets.idle();
        await tick();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
        await check();
        await tick();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
        // The send runs between the claim of a sync and what that sync stores: its outcome needs one more.
        const claim = deferred<unknown>();
        sdk.syncWallet.mockImplementationOnce(() => claim.promise);
        waiting.mockResolvedValueOnce({ ids: ['t1'], more: false });
        store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
        await wallets.checkIncoming();
        await flush();
        store.openSends.mockResolvedValueOnce([{ ...send, id: 's2' }]);
        await wallets.requests();
        claim.resolve({});
        await wallets.idle();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
        await check();
        await tick();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(3);
      },
    );

    it('stops when the wallet closes and when the service stops: the running check ends and no other starts', async () => {
      for (const stop of ['session', 'service'] as const) {
        const { wallets, store, waiting, sdk } = await checked();
        const answer = deferred<WaitingTransfers>();
        waiting.mockReturnValueOnce(answer.promise);
        await wallets.checkIncoming();
        await flush();
        if (stop === 'session') {
          store.liveSessions.mockResolvedValue([]);
          await wallets.reconcile();
          await wallets.idle();
        } else {
          await wallets.closeAll();
        }
        expect(waiting.mock.calls[0][1].aborted).toBe(true);
        answer.resolve({ ids: ['t1'], more: false });
        await flush();
        await wallets.checkIncoming();
        await flush();
        expect(waiting).toHaveBeenCalledTimes(1);
        expect(sdk.syncWallet).not.toHaveBeenCalled();
        expect(sdk.disconnect).toHaveBeenCalledTimes(1);
      }
    });
  });

  // The networks Spark and Lightning (README.md, "Wallet networks"): an open request of a network that is switched off
  // is not run, the other network's are; the wallet itself (session, sync, claims) serves both.
  describe.each([
    ['nothing', { spark: true, lightning: true }, ['r1', 'r3'], ['s1', 's2']],
    ['Lightning', { spark: true, lightning: false }, ['r3'], ['s1']],
    ['Spark', { spark: false, lightning: true }, ['r1'], ['s2']],
    ['both', { spark: false, lightning: false }, [], []],
  ])('open requests while %s is switched off', (_name, networks, receives, sends) => {
    it('runs only the receives and sends of the networks that are on', async () => {
      const { wallets, store, sdk, clock } = await opened({ networks });
      store.openReceives.mockResolvedValue([
        { id: 'r1', accountId: A, method: 'bolt11', amountSats: 1000, description: null },
        { id: 'r3', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
        // A method the endpoints name no network for never runs, whatever the switches say.
        { id: 'r9', accountId: A, method: 'somethingNew', amountSats: null, description: null },
      ]);
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000), requested('s2', 'lnbc1', null)]);
      sdk.receivePayment.mockResolvedValue({ paymentRequest: 'x' });
      await wallets.requests();
      await wallets.idle();
      const asked = sdk.receivePayment.mock.calls.map(
        ([request]: [{ paymentMethod: { type: string } }]) => request.paymentMethod.type,
      );
      expect(asked).toEqual(receives.map((id) => (id === 'r1' ? 'bolt11Invoice' : 'sparkAddress')));
      const prepared = sdk.prepareSendPayment.mock.calls.map(
        ([request]: [{ paymentRequest: { input: string } }]) => request.paymentRequest.input,
      );
      expect(prepared).toEqual(sends.map((id) => (id === 's1' ? 'spark1x' : 'lnbc1')));
      // The wallet stays open and is synced whatever the networks say, once no prepared send waits for its signature.
      clock.now += SPARK_SYNC_WAIT_MS;
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenCalled();
    });
  });

  it('prepares a package as a send job and stores it encoded with its transfer id, with or without an amount', async () => {
    const { wallets, store, sdk, labels } = await opened();
    store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000), requested('s2', 'lnbc1', null)]);
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({
      type: 'transfer',
      prepareTransfer: { transferId: 't1', challenge: new Uint8Array([1]), leaves: [requestLeaf('leaf-a')] },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'lightning', amount: 5n },
    });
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
            prepareTransfer: { transferId: 't1', challenge: { $bytes: '01' }, leaves: [requestLeaf('leaf-a')] },
            amountSat: 1000,
            feeSat: 3,
            target: { type: 'lightning', amount: { $bigint: '5' } },
          },
          // The sign context of exactly the leaves of the package, from the SDK's leaf store.
          signContext: { purpose: 'send', leaves: [contextLeaf('leaf-a', 1003)] },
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
          package: {
            type: 'transfer',
            prepareTransfer: { transferId: 't1', receiverPublicKey: [2], leaves: [requestLeaf('leaf-a')] },
            amountSat: 1000,
            feeSat: 3,
            target: { type: 'spark', address: 'spark1x' },
          },
          signContext: { purpose: 'send', leaves: [contextLeaf('leaf-a', 1003)] },
          amountSat: 1000,
          feeSat: 3,
          target: { type: 'spark', address: 'spark1x' },
          paymentId: 't1',
          expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
        },
      ],
    ]);
  });

  describe('a send whose leaves do not add up to the amount', () => {
    // The SDK names the leaves of a swap in the order of its store until they reach amount plus fee: 2 + 600 + 500
    // reach 1003, and the 2 is a leaf that total does not need.
    const swap = (id = 'swap-1', leaves = ['small', 'mid', 'big']) => ({
      type: 'swap',
      prepareTransfer: { transferId: id, receiverPublicKey: [3], leaves: leaves.map(requestLeaf) },
      targetAmounts: [1003],
      amountSat: 1000,
      feeSat: 3,
    });
    /** The swap the device is asked for: without the leaf the payment does not need. */
    const trimmed = () => swap('swap-1', ['mid', 'big']);
    const transfer = {
      type: 'transfer',
      prepareTransfer: { transferId: 't9', receiverPublicKey: [2], leaves: [requestLeaf('leaf-a')] },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'lightning', bolt11: 'lnbc1' },
    };
    /** What the user confirmed, with the swap kept from the prepare: the trimmed one, worth 600 + 500. */
    const CONFIRMED = { amountSat: 1000, feeSat: 3, swapSats: 1100, swapPackage: encodeSparkValue(trimmed()) };
    const confirmedSend = (id: string): SendRequest => ({ ...requested(id, 'lnbc1', null), status: 'confirmed' });

    async function withSwapLeaves(options: Parameters<typeof setup>[0] = {}) {
      const context = await opened(options);
      context.leafValues.set('small', 2).set('mid', 600).set('big', 500);
      return context;
    }

    /** A wallet whose send `s1` the user confirmed, with the swap still to carry out. */
    async function confirmed(taken: typeof CONFIRMED | null = CONFIRMED) {
      const context = await withSwapLeaves();
      context.store.openSends.mockResolvedValue([confirmedSend('s1')]);
      context.store.claimSwap.mockResolvedValue((taken ?? undefined) as never);
      return context;
    }

    it('stores the send with amount, fee and the value to swap, and swaps nothing before the confirmation', async () => {
      const { wallets, store, sdk, labels } = await withSwapLeaves();
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSwap.mock.calls).toEqual([
        [
          's1',
          {
            amountSat: 1000,
            feeSat: 3,
            swapSats: 1100,
            // The swap shown is kept: the trimmed package, exactly the leaves worth the value to swap.
            swapPackage: encodeSparkValue(trimmed()),
            expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
          },
        ],
      ]);
      // No device is asked, nothing is published, and no package is stored.
      expect(labels.map((label) => label.method)).not.toContain('prepareTransfer');
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(sdk.buildUnsignedTransferPackage).toHaveBeenCalledTimes(1);
      expect(store.prepareSend).not.toHaveBeenCalled();
      expect(store.claimSwap).not.toHaveBeenCalled();
      expect(store.failSend).not.toHaveBeenCalled();
    });

    it('starts no sync while a prepared swap waits for its confirmation, for at most SPARK_SYNC_WAIT_MS', async () => {
      const { wallets, store, sdk, clock } = await withSwapLeaves();
      store.openSends.mockResolvedValueOnce([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSwap).toHaveBeenCalledTimes(1);
      await wallets.syncAll();
      await wallets.idle();
      clock.now += SPARK_SYNC_WAIT_MS - 1;
      await wallets.requests();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      clock.now += 1;
      await wallets.requests();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('waits for the signature of the package a swap ended with, and not after a swap that did not run to its end', async () => {
      const { wallets, store, sdk, log } = await withSwapLeaves();
      // s1: confirmed and swapped; its package now waits for the signature, so the sync waits.
      store.openSends.mockResolvedValueOnce([confirmedSend('s1')]);
      store.claimSwap.mockResolvedValueOnce(CONFIRMED as never);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap()).mockResolvedValueOnce(transfer);
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
      await wallets.requests();
      await wallets.idle();
      expect(store.storeSwappedPackage).toHaveBeenCalledTimes(1);
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      // s2: its swap is published, but the outcome is unknown: the sync runs at once to bring back what it moved.
      store.openSends.mockResolvedValueOnce([confirmedSend('s2')]);
      store.claimSwap.mockResolvedValueOnce(CONFIRMED as never);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('connection reset'));
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend).toHaveBeenCalledWith('s2', 'swap-interrupted');
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(store.settleSends).toHaveBeenCalledWith(A);
      expect(log.entries.filter((entry) => entry.message === 'spark send step').map((entry) => entry.fields)).toEqual([
        // Each: the prepare's signer call and the swap's `prepareTransfer`, on a clock that stands still.
        { ...STEP_TIMES, send: 's1', step: 'swap', firstSignMs: 0, signs: 2, afterSignMs: 0 },
        { ...STEP_TIMES, send: 's2', step: 'swap', firstSignMs: 0, signs: 2, afterSignMs: 0 },
      ]);
    });

    it('carries out the confirmed swap once, signed by the device with its sign context, and stores the package', async () => {
      const { wallets, store, sdk, bridge } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap()).mockResolvedValueOnce(transfer);
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
      await wallets.requests();
      await wallets.idle();
      expect(store.claimSwap.mock.calls).toEqual([['s1']]);
      // The device is asked through the proxy signer, labelled with the send, for the leaves the payment needs only,
      // with the data of exactly these leaves.
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'prepareTransfer')).toEqual([
        [
          A,
          { job: 'send', jobRef: 's1' },
          'spark',
          'prepareTransfer',
          [trimmed().prepareTransfer],
          { purpose: 'swap', leaves: [contextLeaf('mid', 600), contextLeaf('big', 500)] },
        ],
      ]);
      expect(sdk.publishSignedTransferPackage.mock.calls).toEqual([
        [{ signedPackage: { unsigned: trimmed(), signature: { type: 'transfer', signed: {} } } }],
      ]);
      // The package is built again from the same prepare response.
      expect(sdk.buildUnsignedTransferPackage.mock.calls).toEqual([
        [{ prepareResponse: { prepared: true } }],
        [{ prepareResponse: { prepared: true } }],
      ]);
      expect(store.storeSwappedPackage.mock.calls).toEqual([
        [
          's1',
          {
            package: transfer,
            signContext: { purpose: 'send', leaves: [contextLeaf('leaf-a', 1003)] },
            target: { type: 'lightning', bolt11: 'lnbc1' },
            paymentId: 't9',
            expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
          },
        ],
      ]);
      // The swap is no publish of the send, and no second prepare: nothing is claimed, published or failed.
      expect(store.prepareSend).not.toHaveBeenCalled();
      expect(store.prepareSwap).not.toHaveBeenCalled();
      expect(store.claimPublish).not.toHaveBeenCalled();
      expect(store.publishedSend).not.toHaveBeenCalled();
      expect(store.failSend).not.toHaveBeenCalled();
    });

    it('does nothing for a confirmation that is taken already', async () => {
      const { wallets, store, sdk, labels } = await confirmed(null);
      await wallets.requests();
      await wallets.idle();
      expect(store.claimSwap.mock.calls).toEqual([['s1']]);
      expect(sdk.prepareSendPayment).not.toHaveBeenCalled();
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(labels).toEqual([]);
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      expect(store.failSend).not.toHaveBeenCalled();
    });

    it('stores the package without a swap when the leaves add up by now', async () => {
      const { wallets, store, sdk, labels } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(transfer);
      await wallets.requests();
      await wallets.idle();
      expect(labels.map((label) => label.method)).not.toContain('prepareTransfer');
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(store.storeSwappedPackage).toHaveBeenCalledWith('s1', expect.objectContaining({ paymentId: 't9' }));
      expect(store.failSend).not.toHaveBeenCalled();
    });

    // SDK 0.28.3 picks the leaves of a swap in the order its tree store returns them, and that order is not fixed (no
    // ORDER BY; a refresh of the leaves rewrites the rows). The same wallet, unchanged, can be offered one swap at the
    // prepare and be built another at the confirmation.
    it('carries out the swap the user was shown when the SDK picks other leaves at the confirmation', async () => {
      const { wallets, store, sdk, bridge, leafValues, log } = await confirmed();
      // One leaf of 1,200 sats that the SDK took first this time: the swap built now would give away 1,200, not 1,100.
      leafValues.set('large', 1200);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap('swap-2', ['large'])).mockResolvedValueOnce(transfer);
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
      await wallets.requests();
      await wallets.idle();
      // Exactly the kept swap is signed and published: its leaves, its transfer id, its value.
      expect(
        bridge.call.mock.calls.filter((call) => call[3] === 'prepareTransfer').map((call) => call.slice(4)),
      ).toEqual([
        [[trimmed().prepareTransfer], { purpose: 'swap', leaves: [contextLeaf('mid', 600), contextLeaf('big', 500)] }],
      ]);
      expect(sdk.publishSignedTransferPackage.mock.calls).toEqual([
        [{ signedPackage: { unsigned: trimmed(), signature: { type: 'transfer', signed: {} } } }],
      ]);
      expect(store.storeSwappedPackage).toHaveBeenCalledWith('s1', expect.objectContaining({ paymentId: 't9' }));
      expect(store.failSend).not.toHaveBeenCalled();
      expect(store.reofferSwap).not.toHaveBeenCalled();
      expect(log.entries.filter((entry) => entry.message === 'spark swap carried out').map((e) => e.fields)).toEqual([
        { send: 's1', plan: 'kept' },
      ]);
    });

    it('carries out the swap built now when the kept leaves are gone but it is exactly the confirmed swap', async () => {
      const { wallets, store, sdk, bridge, leafValues, unavailableLeaves, log } = await confirmed({
        ...CONFIRMED,
        swapPackage: encodeSparkValue(swap('swap-0', ['other'])),
      });
      leafValues.set('other', 1100);
      unavailableLeaves.add('other');
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap()).mockResolvedValueOnce(transfer);
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
      await wallets.requests();
      await wallets.idle();
      const asked = bridge.call.mock.calls.filter((call) => call[3] === 'prepareTransfer');
      expect(asked.map((call) => (call as unknown[])[4])).toEqual([[trimmed().prepareTransfer]]);
      expect(store.storeSwappedPackage).toHaveBeenCalledTimes(1);
      expect(log.entries.filter((entry) => entry.message === 'spark swap carried out').map((e) => e.fields)).toEqual([
        { send: 's1', plan: 'built' },
      ]);
    });

    it.each([
      ['no kept swap (prepared before it was kept)', null],
      ['a kept package that is no swap', encodeSparkValue(transfer)],
      ['a kept swap with a leaf it cannot read', encodeSparkValue({ ...trimmed(), prepareTransfer: { leaves: [{}] } })],
      ['a kept swap without leaves', encodeSparkValue(swap('swap-0', []))],
    ])('builds the swap anew for %s, and carries it out when it is the confirmed one', async (_label, swapPackage) => {
      const { wallets, store, sdk, log } = await confirmed({ ...CONFIRMED, swapPackage });
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap()).mockResolvedValueOnce(transfer);
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
      await wallets.requests();
      await wallets.idle();
      expect(sdk.publishSignedTransferPackage.mock.calls).toEqual([
        [{ signedPackage: { unsigned: trimmed(), signature: { type: 'transfer', signed: {} } } }],
      ]);
      expect(store.storeSwappedPackage).toHaveBeenCalledTimes(1);
      expect(log.entries.find((entry) => entry.message === 'spark swap carried out')?.fields).toEqual({
        send: 's1',
        plan: 'built',
      });
    });

    it('carries out no kept swap without the store of the leaves', async () => {
      const context = await opened({ leafStore: false });
      context.store.openSends.mockResolvedValue([confirmedSend('s1')]);
      context.store.claimSwap.mockResolvedValue(CONFIRMED as never);
      context.sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await context.wallets.requests();
      await context.wallets.idle();
      // Without leaves nothing can be checked: the swap built now has no sign context either, so nothing is signed and
      // the send is offered anew (its prepare then ends it as `sign-context`, before the user is asked).
      expect(context.sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(context.store.failSend).not.toHaveBeenCalled();
      expect(context.store.reofferSwap.mock.calls).toEqual([['s1']]);
      expect(context.log.entries.find((entry) => entry.message === 'spark swap offered again')?.fields).toEqual({
        send: 's1',
        reason: 'sign-context',
        reoffered: true,
      });
    });

    it.each([
      ['another amount', { ...CONFIRMED, amountSat: 999 }, 'amount'],
      ['another fee', { ...CONFIRMED, feeSat: 2 }, 'fee'],
      // The kept leaves are worth 1,100, not 1,102, and the swap built now gives away 1,100 too.
      ['another value to swap', { ...CONFIRMED, swapSats: 1102 }, 'leaves'],
      // Worth what was confirmed, but with a leaf the payment does not need: the device would refuse it.
      [
        'a kept swap the device refuses',
        { ...CONFIRMED, swapSats: 1102, swapPackage: encodeSparkValue(swap()) },
        'leaves',
      ],
    ])('signs nothing and offers the swap anew when the user confirmed %s', async (_label, taken, reason) => {
      const { wallets, store, sdk, labels, log } = await confirmed(taken);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await wallets.requests();
      await wallets.idle();
      // The send is prepared again, and the device asks the user to confirm what it shows then: no dead end.
      expect(store.reofferSwap.mock.calls).toEqual([['s1']]);
      expect(store.failSend).not.toHaveBeenCalled();
      expect(labels.map((label) => label.method)).not.toContain('prepareTransfer');
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      expect(log.entries.filter((entry) => entry.message === 'spark swap offered again').map((e) => e.fields)).toEqual([
        { send: 's1', reason, reoffered: true },
      ]);
    });

    it('offers the swap anew when the kept leaves are no longer held and the swap built now is another one', async () => {
      const { wallets, store, sdk, leafValues, unavailableLeaves } = await confirmed();
      unavailableLeaves.add('mid');
      leafValues.set('large', 1200);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap('swap-2', ['large']));
      await wallets.requests();
      await wallets.idle();
      expect(store.reofferSwap.mock.calls).toEqual([['s1']]);
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
    });

    // README.md, "Leaf swap after the confirmation": a confirmed swap that can no longer be carried out as shown is
    // offered anew, also when the swap built now is one the device would refuse or that cannot be asked for.
    it('offers the swap anew, and ends nothing, when the kept leaves are gone and the swap built now is over the cap', async () => {
      const { wallets, store, sdk, labels, leafValues, unavailableLeaves, log } = await confirmed();
      unavailableLeaves.add('mid');
      leafValues.set('large', 1_000_001);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap('swap-2', ['large']));
      await wallets.requests();
      await wallets.idle();
      expect(store.reofferSwap.mock.calls).toEqual([['s1']]);
      expect(store.failSend).not.toHaveBeenCalled();
      expect(labels.map((label) => label.method)).not.toContain('prepareTransfer');
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(log.entries.filter((entry) => entry.message === 'spark swap offered again').map((e) => e.fields)).toEqual([
        { send: 's1', reason: 'swap-cap', reoffered: true },
      ]);
      expect(log.entries.filter((entry) => entry.message === 'spark send ended')).toEqual([]);
    });

    it('offers the swap anew when the kept leaves are gone and the swap built now covers more leaves than the cap', async () => {
      const { wallets, store, sdk, labels, leafValues, unavailableLeaves, log } = await confirmed({
        ...CONFIRMED,
        amountSat: 1020,
      });
      unavailableLeaves.add('mid');
      // 49 leaves of 21 sats: 48 of them do not reach amount plus fee (1,023), so none can be taken out.
      const many = Array.from({ length: MAX_SIGN_LEAVES + 1 }, (_, index) => `many-${index}`);
      many.forEach((id) => leafValues.set(id, 21));
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({ ...swap('swap-2', many), amountSat: 1020 });
      await wallets.requests();
      await wallets.idle();
      expect(store.reofferSwap.mock.calls).toEqual([['s1']]);
      expect(store.failSend).not.toHaveBeenCalled();
      expect(labels.map((label) => label.method)).not.toContain('prepareTransfer');
      expect(log.entries.find((entry) => entry.message === 'spark swap offered again')?.fields).toEqual({
        send: 's1',
        reason: 'leaf-limit',
        reoffered: true,
      });
    });

    it('ends the send, and offers nothing anew, when reading the leaves of the swap built now fails', async () => {
      const { wallets, store, sdk, leaves, unavailableLeaves } = await confirmed();
      unavailableLeaves.add('mid');
      jest.spyOn(leaves, 'nodes').mockRejectedValueOnce(new Error('database unavailable'));
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await wallets.requests();
      await wallets.idle();
      expect(store.reofferSwap).not.toHaveBeenCalled();
      expect(store.failSend).toHaveBeenCalledTimes(1);
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
    });

    it('offers anew, without a swap, a send whose leaves add up by now to another payment than the confirmed one', async () => {
      const { wallets, store, sdk, log } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({ ...transfer, amountSat: 999, feeSat: 4 });
      await wallets.requests();
      await wallets.idle();
      expect(store.reofferSwap.mock.calls).toEqual([['s1']]);
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      expect(store.failSend).not.toHaveBeenCalled();
      expect(log.entries.find((entry) => entry.message === 'spark swap offered again')?.fields).toEqual({
        send: 's1',
        reason: 'package',
        reoffered: true,
      });
    });

    it('logs the code and the step of every send that ends, at the prepare and at the swap', async () => {
      const { wallets, store, sdk, leafValues, log } = await withSwapLeaves();
      leafValues.set('huge', 1_000_001);
      store.openSends.mockResolvedValueOnce([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap('swap-1', ['huge']));
      await wallets.requests();
      await wallets.idle();
      store.openSends.mockResolvedValueOnce([confirmedSend('s2')]);
      store.claimSwap.mockResolvedValueOnce(CONFIRMED as never);
      sdk.buildUnsignedTransferPackage.mockImplementation(async () => swap());
      sdk.publishSignedTransferPackage.mockImplementation(async () => ({ type: 'swapCompleted' }));
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([
        ['s1', 'swap-cap'],
        ['s2', 'swap-incomplete'],
      ]);
      expect(log.entries.filter((entry) => entry.message === 'spark send ended')).toEqual([
        { level: 'warn', message: 'spark send ended', fields: { send: 's1', step: 'prepare', code: 'swap-cap' } },
        { level: 'warn', message: 'spark send ended', fields: { send: 's2', step: 'swap', code: 'swap-incomplete' } },
      ]);
    });

    it('logs a send that could no longer be offered anew', async () => {
      const { wallets, store, sdk, log } = await confirmed({ ...CONFIRMED, feeSat: 2 });
      store.reofferSwap.mockResolvedValueOnce(false);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await wallets.requests();
      await wallets.idle();
      expect(log.entries.find((entry) => entry.message === 'spark swap offered again')?.fields).toEqual({
        send: 's1',
        reason: 'fee',
        reoffered: false,
      });
      expect(store.failSend).not.toHaveBeenCalled();
    });

    it.each([
      ['another amount', { ...transfer, amountSat: 1001, feeSat: 2 }],
      ['another fee', { ...transfer, amountSat: 999, feeSat: 4 }],
    ])('stores no package with %s than the user confirmed after the swap', async (_label, changed) => {
      const { wallets, store, sdk } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap()).mockResolvedValueOnce(changed);
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'swap-changed']]);
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
    });

    // The confirmed fee binds the package after the swap too: a higher fee is never signed, and a lower one is no
    // longer the payment the user confirmed. The amount stays the confirmed one here, so only the fee differs.
    it.each([
      ['a higher fee', { ...transfer, amountSat: 1000, feeSat: 4 }],
      ['a lower fee', { ...transfer, amountSat: 1000, feeSat: 2 }],
    ])(
      'stores no package with %s than the user confirmed after the swap, at the confirmed amount',
      async (_label, changed) => {
        const { wallets, store, sdk, leafValues } = await confirmed();
        leafValues.set('leaf-a', 1000 + changed.feeSat);
        sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap()).mockResolvedValueOnce(changed);
        sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
        await wallets.requests();
        await wallets.idle();
        expect(store.failSend.mock.calls).toEqual([['s1', 'swap-changed']]);
        expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      },
    );

    it('swaps once per confirmation: a send that still needs a swap afterwards fails', async () => {
      const { wallets, store, sdk } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockImplementation(async () => swap());
      sdk.publishSignedTransferPackage.mockImplementation(async () => ({ type: 'swapCompleted' }));
      await wallets.requests();
      await wallets.idle();
      expect(sdk.publishSignedTransferPackage).toHaveBeenCalledTimes(1);
      expect(sdk.buildUnsignedTransferPackage).toHaveBeenCalledTimes(2);
      expect(store.failSend.mock.calls).toEqual([['s1', 'swap-incomplete']]);
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
    });

    it('fails the send when the swap is answered as a payment', async () => {
      const { wallets, store, sdk } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'paymentSent', payment: payment({ id: 'x' }) });
      await wallets.requests();
      await wallets.idle();
      expect(sdk.buildUnsignedTransferPackage).toHaveBeenCalledTimes(1);
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      expect(store.upsertPayments).not.toHaveBeenCalled();
      expect(store.failSend.mock.calls).toEqual([['s1', 'unsupported-package']]);
    });

    // The device signed the swap and the SDK took it; its error does not tell whether the leaves reached the service
    // provider. Whatever the error's text says, the swap's outcome is unknown: the send ends as an interrupted swap,
    // and what the swap moved comes back with a later sync.
    it.each([
      ['a connection error', new Error('transport error: connection reset')],
      ['an error that reads like the payment', new Error('insufficient funds')],
      ['an error that reads like a destination', new Error('invalid response')],
      ['no error object', 'no error object'],
    ])('ends the send as swap-interrupted when the publish of the signed swap fails with %s', async (_label, error) => {
      const { wallets, store, sdk } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      sdk.publishSignedTransferPackage.mockRejectedValueOnce(error);
      await wallets.requests();
      await wallets.idle();
      expect(sdk.publishSignedTransferPackage).toHaveBeenCalledTimes(1);
      // No second build, no package, and no second swap: the confirmation was taken once.
      expect(sdk.buildUnsignedTransferPackage).toHaveBeenCalledTimes(1);
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      expect(store.claimSwap).toHaveBeenCalledTimes(1);
      expect(store.failSend.mock.calls).toEqual([['s1', 'swap-interrupted']]);
    });

    it('names a refusal of a signer call of the swap rather than an unknown outcome', async () => {
      const { wallets, store, sdk } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      // The claim of the leaves that come back names no leaf the proxy can read: refused before a sign request.
      sdk.publishSignedTransferPackage.mockImplementationOnce(async () => {
        await sdk.signers?.spark.prepareClaim({ transferId: 'back', leaves: [{ id: 'x' }] });
        return { type: 'swapCompleted' };
      });
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'sign-context']]);
    });

    it.each([
      ['for a reason of its own', 'policy', 'signer-refused'],
      ['because its answer was too large to store', 'answer-too-large', 'answer-too-large'],
    ])('fails the send when the device refuses the swap %s, and publishes nothing', async (_label, refusal, code) => {
      const { wallets, store, sdk, bridge } = await confirmed();
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      bridge.call.mockImplementation(async (_account, _job, _signer, method) => {
        if (method === 'prepareTransfer') {
          throw new SignRefusedError(refusal);
        }
        return {};
      });
      await wallets.requests();
      await wallets.idle();
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(store.storeSwappedPackage).not.toHaveBeenCalled();
      expect(store.failSend.mock.calls).toEqual([['s1', code]]);
    });

    it('fails a confirmed send the SDK can no longer prepare', async () => {
      const { wallets, store, sdk } = await confirmed();
      sdk.prepareSendPayment.mockRejectedValueOnce(new Error('insufficient funds'));
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'insufficient-funds']]);
    });

    it('asks for no swap of a leaf worth more than the device gives away, and stores nothing to confirm', async () => {
      const { wallets, store, sdk, leafValues } = await withSwapLeaves();
      leafValues.set('huge', 1_000_001);
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap('swap-1', ['huge']));
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'swap-cap']]);
      expect(store.prepareSwap).not.toHaveBeenCalled();
    });

    it('stores a swap of exactly the most the device gives away', async () => {
      const { wallets, store, sdk, leafValues } = await withSwapLeaves();
      leafValues.set('huge', 1_000_000);
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap('swap-1', ['huge']));
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSwap).toHaveBeenCalledWith('s1', expect.objectContaining({ swapSats: 1_000_000 }));
      expect(store.failSend).not.toHaveBeenCalled();
    });

    it('fails a send whose swap needs more leaves than a device is asked to sign for', async () => {
      const { wallets, store, sdk, leafValues } = await withSwapLeaves();
      // 49 leaves of 21 sats, 1029 together: 48 of them (1008) do not reach 1020 + 3.
      const many = Array.from({ length: MAX_SIGN_LEAVES + 1 }, (_, index) => `many-${index}`);
      many.forEach((id) => leafValues.set(id, 21));
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({ ...swap('swap-1', many), amountSat: 1020 });
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'leaf-limit']]);
      expect(store.prepareSwap).not.toHaveBeenCalled();
    });

    it.each([
      ['a leaf the leaf store does not hold', swap('swap-1', ['mid', 'unknown'])],
      ['no leaf', swap('swap-1', [])],
      ['leaves in a form it cannot read', { ...swap(), prepareTransfer: { leaves: [{ id: 'mid' }] } }],
      ['no list of leaves', { ...swap(), prepareTransfer: {} }],
    ])('fails a send whose swap names %s as sign-context', async (_label, unsigned) => {
      const { wallets, store, sdk } = await withSwapLeaves();
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsigned);
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'sign-context']]);
      expect(store.prepareSwap).not.toHaveBeenCalled();
    });

    it('fails a send that needs a swap as sign-context while the SDK keeps its leaves where they cannot be read', async () => {
      const { wallets, store, sdk } = await withSwapLeaves({ leafStore: false });
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(swap());
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'sign-context']]);
    });

    it.each([
      ['a swap', { type: 'swap', prepareTransfer: swap().prepareTransfer }],
      ['a transfer', { type: 'transfer', prepareTransfer: transfer.prepareTransfer, amountSat: 1000 }],
    ])('never hands %s package without an amount and a fee to a device', async (_label, unsigned) => {
      const { wallets, store, sdk } = await withSwapLeaves();
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsigned);
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'unsupported-package']]);
      expect(store.prepareSend).not.toHaveBeenCalled();
      expect(store.prepareSwap).not.toHaveBeenCalled();
    });

    it('stores a transfer package that names no transfer id or target without a payment id', async () => {
      const { wallets, store, sdk } = await opened();
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      const unsigned = {
        type: 'transfer',
        prepareTransfer: { leaves: [requestLeaf('leaf-a')] },
        amountSat: 1003,
        feeSat: 0,
      };
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsigned);
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSend.mock.calls).toEqual([
        [
          's1',
          {
            package: unsigned,
            signContext: { purpose: 'send', leaves: [contextLeaf('leaf-a', 1003)] },
            amountSat: 1003,
            feeSat: 0,
            target: undefined,
            paymentId: null,
            expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
          },
        ],
      ]);
    });

    it('never stores a package that is no transfer for a device', async () => {
      const { wallets, store, sdk } = await opened();
      store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({ type: 'token', prepareTokenTransaction: {} });
      await wallets.requests();
      await wallets.idle();
      expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();
      expect(store.prepareSend).not.toHaveBeenCalled();
      expect(store.failSend).toHaveBeenCalledWith('s1', 'unsupported-package');
    });
  });

  describe('the renewal of a leaf', () => {
    // A leaf whose node transaction is at the initial timelock and whose refund runs low: the SDK renews it on the
    // parent's output (`refund`). The parent spends nothing real here; the device checks the bytes, not this test.
    const node = (id: string, change: Record<string, unknown> = {}) => ({
      ...storedNode(id, 4000),
      parent_node_id: `${id}-parent`,
      node_tx: storedTx(4000, 2000),
      refund_tx: storedTx(4000, 100),
      ...change,
    });
    const parent = (id: string) => ({ id: `${id}-parent`, node_tx: storedTx(4000, 0), status: 'Splitted' });
    const job = (id: string) => ({
      derivation: { type: 'signingLeaf', leafId: { id } },
      sighash: [1],
      verifyingKey: [2],
    });
    const renewal = (sdk: FakeSdk, ids: string[]) =>
      sdk.syncWallet.mockImplementationOnce(async () => {
        await (sdk.signers as Signers).spark.signFrost(ids.map(job));
        return {};
      });

    it('hands the device the renewal context of the leaves from the leaf store, with the parent where it builds on it', async () => {
      const { wallets, sdk, bridge, storedNodes, storedParents, store } = await opened();
      // A leaf that names no parent needs none for its kind (`zero`).
      storedNodes.set('r1', node('r1')).set('z1', node('z1', { node_tx: storedTx(4000, 0), parent_node_id: null }));
      storedParents.set('r1', parent('r1'));
      renewal(sdk, ['r1', 'z1']);
      await wallets.syncAll();
      await wallets.idle();
      const frost = bridge.call.mock.calls.filter((call) => call[3] === 'signFrost');
      expect(frost).toHaveLength(1);
      expect(frost[0].slice(0, 4)).toEqual([A, { job: 'claim', jobRef: null }, 'spark', 'signFrost']);
      expect((frost[0] as unknown[])[5]).toEqual({
        purpose: 'renew',
        leaves: [
          {
            ...contextLeaf('r1', 4000),
            nodeTx: rawTx(4000, 2000),
            refundSequence: 100,
            kind: 'refund',
            parentNodeTx: rawTx(4000, 0),
          },
          { ...contextLeaf('z1', 4000), nodeTx: rawTx(4000, 0), refundSequence: 100, kind: 'zero' },
        ],
      });
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
    });

    it('asks the device for no renewal of a leaf the store does not hold with its parent, and syncs on', async () => {
      const { wallets, sdk, bridge, storedNodes, store } = await opened();
      // The parent is not stored (the SDK fetches it from the operators while it renews).
      storedNodes.set('r1', node('r1'));
      sdk.syncWallet.mockImplementationOnce(async () => {
        // The SDK keeps a leaf it could not renew and goes on with the sync.
        await (sdk.signers as Signers).spark.signFrost([job('r1')]).catch(() => undefined);
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'signFrost')).toEqual([]);
      // No claim was refused: the wallet state carries no error code.
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
    });

    it('reads no parents for leaves that name none', async () => {
      const { wallets, sdk, bridge, storedNodes, leaves } = await opened();
      storedNodes.set('z1', node('z1', { node_tx: storedTx(4000, 0), parent_node_id: null }));
      renewal(sdk, ['z1']);
      await wallets.syncAll();
      await wallets.idle();
      expect(leaves.parents).not.toHaveBeenCalled();
      const frost = bridge.call.mock.calls.filter((call) => call[3] === 'signFrost');
      expect((frost[0] as unknown[])[5]).toEqual({
        purpose: 'renew',
        leaves: [{ ...contextLeaf('z1', 4000), nodeTx: rawTx(4000, 0), refundSequence: 100, kind: 'zero' }],
      });
    });

    it('hands over no renewal context while the SDK keeps its leaves where they cannot be read', async () => {
      const { wallets, sdk, bridge } = await opened({ leafStore: false });
      sdk.syncWallet.mockImplementationOnce(async () => {
        await (sdk.signers as Signers).spark.signFrost([job('r1')]).catch(() => undefined);
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'signFrost')).toEqual([]);
    });
  });

  describe('the sign context of a package and of a claim', () => {
    const signer = (sdk: FakeSdk) => (sdk.signers as Signers).spark;

    it.each([
      ['more than amount plus fee', 1004],
      ['less than amount plus fee', 1002],
    ])('stores no package whose leaves are worth %s', async (_label, value) => {
      const { wallets, store, leafValues } = await opened();
      leafValues.set('leaf-a', value);
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'package-value']]);
      expect(store.prepareSend).not.toHaveBeenCalled();
    });

    it('stores no package without the data of each of its leaves', async () => {
      const { wallets, store, leafValues, leaves } = await opened();
      leafValues.delete('leaf-a');
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      // Asked for exactly the leaves of the package, of this wallet.
      expect(leaves.nodes.mock.calls).toEqual([[ID_A, ['leaf-a']]]);
      expect(store.failSend.mock.calls).toEqual([['s1', 'sign-context']]);
      expect(store.prepareSend).not.toHaveBeenCalled();
    });

    it('stores no package while the SDK keeps its leaves where they cannot be read', async () => {
      const { wallets, store } = await opened({ leafStore: false });
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'sign-context']]);
      expect(store.prepareSend).not.toHaveBeenCalled();
    });

    it('stores no package whose leaves it cannot read', async () => {
      const { wallets, store, sdk } = await opened();
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({
        type: 'transfer',
        prepareTransfer: { transferId: 't1', leaves: [{ id: 'leaf-a' }] },
        amountSat: 1000,
        feeSat: 3,
      });
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend.mock.calls).toEqual([['s1', 'sign-context']]);
    });

    it('forwards a claim with the data of the leaves of its transfer', async () => {
      const { wallets, sdk, bridge, claimLeaves, claimSourceFor, configs } = await opened();
      const request = { transferId: 't0', leaves: [requestLeaf('in-1'), requestLeaf('in-2')] };
      sdk.syncWallet.mockImplementationOnce(async () => {
        await signer(sdk).prepareClaim(request);
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      // The source is made once, from the configuration the SDK instance is built with (it names the operators).
      expect(claimSourceFor).toHaveBeenCalledTimes(1);
      expect(claimSourceFor.mock.calls[0][0]).toEqual(configs[0]);
      expect(configs[0]).toMatchObject({ network: 'mainnet', useDefaultExternalInputParsers: false });
      expect(claimLeaves.mock.calls).toEqual([[ID_A, request]]);
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'prepareClaim')).toEqual([
        [
          A,
          { job: 'claim', jobRef: null },
          'spark',
          'prepareClaim',
          [request],
          { purpose: 'claim', leaves: [contextLeaf('in-1', 500), contextLeaf('in-2', 500)] },
          // Told when the row is written: it starts the early key requests of the two leaves.
          expect.any(Function),
        ],
      ]);
    });

    it.each<[string, Parameters<typeof setup>[0], string, unknown]>([
      [
        'the wallets are given no source of the leaves of pending transfers',
        { claimSource: 'none' },
        'in-1',
        undefined,
      ],
      ['the configuration names no operator to ask', { claimSource: false }, 'in-1', undefined],
      ['the operator does not answer a leaf of the claim', {}, 'in-unknown', new Map()],
      ['the operator answers the leaf of another id', {}, 'in-1', new Map([['in-1', contextLeaf('in-2', 500)]])],
      [
        'the entry of a leaf is not in the form the device reads',
        {},
        'in-1',
        new Map([['in-1', storedNode('in-1', 500)]]),
      ],
      [
        'the entry of a leaf carries a field the device does not know',
        {},
        'in-1',
        new Map([['in-1', { ...contextLeaf('in-1', 500), value: 500 }]]),
      ],
      [
        'the transaction of a leaf is in upper case',
        {},
        'in-1',
        new Map([['in-1', { ...contextLeaf('in-1', 500), nodeTx: 'AB' }]]),
      ],
      [
        'the direct transaction of a leaf is no hex',
        {},
        'in-1',
        new Map([['in-1', { ...contextLeaf('in-1', 500), directTx: 'x' }]]),
      ],
      [
        'the sequence of a leaf is no number',
        {},
        'in-1',
        new Map([['in-1', { ...contextLeaf('in-1', 500), refundSequence: '1' }]]),
      ],
      [
        'the verifying key of a leaf is no key',
        {},
        'in-1',
        new Map([['in-1', { ...contextLeaf('in-1', 500), verifyingKey: 'ab' }]]),
      ],
      [
        'the verifying key of a leaf is no text',
        {},
        'in-1',
        new Map([['in-1', { ...contextLeaf('in-1', 500), verifyingKey: 7 }]]),
      ],
      ['the entry of a leaf is no object', {}, 'in-1', new Map([['in-1', 'x']])],
    ])('asks no device for a claim and says why when %s', async (_label, options, leafId, answered) => {
      const { wallets, store, sdk, bridge, claimLeaves } = await opened(options);
      if (answered) {
        claimLeaves.mockResolvedValue(answered as Map<string, unknown>);
      }
      sdk.syncWallet.mockImplementationOnce(async () => {
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: [requestLeaf(leafId)] })
          .catch(() => undefined);
        throw new Error('Signer error: external signer failed');
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'prepareClaim')).toEqual([]);
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', errorCode: 'claim-sign-context' }]]);
    });

    it('forwards a claim whose leaves have a direct transaction, and none that names a leaf twice', async () => {
      const { wallets, sdk, bridge, claimLeaves } = await opened();
      const withDirect = { ...contextLeaf('in-1', 500), directTx: contextLeaf('x', 499).nodeTx };
      claimLeaves.mockResolvedValue(new Map<string, unknown>([['in-1', withDirect]]));
      const outcomes: unknown[] = [];
      sdk.syncWallet.mockImplementationOnce(async () => {
        for (const leaves of [[requestLeaf('in-1')], [requestLeaf('in-1'), requestLeaf('in-1')], []]) {
          outcomes.push(
            await signer(sdk)
              .prepareClaim({ transferId: 't0', leaves })
              .then(
                () => 'forwarded',
                (error: SignRefusedError) => error.code,
              ),
          );
        }
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(outcomes).toEqual(['forwarded', 'sign-context', 'sign-context']);
      expect(
        bridge.call.mock.calls.filter((call) => call[3] === 'prepareClaim').map((call) => (call as unknown[])[5]),
      ).toEqual([{ purpose: 'claim', leaves: [withDirect] }]);
    });

    it.each([
      ['with its code', new ClaimLeavesError('no-session'), 'no-session'],
      ['for another reason', new Error('boom with an address'), 'unknown'],
    ])('asks no device for a claim when the leaves cannot be read, and logs why %s', async (_label, error, code) => {
      const { wallets, store, sdk, bridge, claimLeaves, log } = await opened();
      claimLeaves.mockRejectedValue(error);
      sdk.syncWallet.mockImplementationOnce(async () => {
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: [requestLeaf('in-1')] })
          .catch(() => undefined);
        throw new Error('Signer error: external signer failed');
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'prepareClaim')).toEqual([]);
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', errorCode: 'claim-sign-context' }]]);
      expect(log.entries.filter((entry) => entry.message === 'spark claim leaves not read')).toEqual([
        expect.objectContaining({ fields: { code } }),
      ]);
    });

    it('asks no device for a leaf swap without the data of its leaves', async () => {
      const { wallets, sdk, bridge } = await opened();
      let refusal: unknown;
      sdk.syncWallet.mockImplementationOnce(async () => {
        refusal = await signer(sdk)
          .prepareTransfer({ transferId: 't0', leaves: [requestLeaf('gone')] })
          .catch((error: unknown) => error);
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(refusal).toBeInstanceOf(SignRefusedError);
      expect((refusal as SignRefusedError).code).toBe('sign-context');
      expect(bridge.call.mock.calls.filter((call) => call[3] === 'prepareTransfer')).toEqual([]);
    });

    it('names the ends of a send and the refusals that carry a code of their own', () => {
      expect(sparkErrorCode(new SendEndError('swap-changed'))).toBe('swap-changed');
      expect(sparkErrorCode(new SignRefusedError('sign-context'))).toBe('sign-context');
      expect([...NAMED_REFUSALS].sort()).toEqual(['answer-too-large', 'leaf-limit', 'sign-context']);
    });

    it('ends a swap the sync service did not finish when the wallet opens, before any work', async () => {
      const { wallets, store, sdk } = unopened();
      await wallets.reconcile();
      await wallets.idle();
      expect(store.interruptedSwaps.mock.calls).toEqual([[A]]);
      expect(store.interruptedSwaps.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.syncWallet.mock.invocationCallOrder[0],
      );
    });
  });

  describe('the leaf cap and answers too large to store', () => {
    const leaves = (count: number) => Array.from({ length: count }, (_, index) => requestLeaf(`leaf-${index}`));
    const unsignedWith = (count: number) => ({
      type: 'transfer',
      prepareTransfer: { transferId: 't1', receiverPublicKey: [2], leaves: leaves(count) },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'spark', address: 'spark1x' },
    });
    /** What the SDK makes of a signer's error: an error of its own with a text, never the signer's error object. */
    const sdkError = () => new Error('Signer error: external signer failed');
    const signer = (sdk: FakeSdk) => (sdk.signers as Signers).spark;

    it('fails a send whose package covers more leaves than the cap as leaf-limit, and stores no package', async () => {
      const { wallets, store, sdk } = await opened();
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsignedWith(MAX_SIGN_LEAVES + 1));
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend).toHaveBeenCalledWith('s1', 'leaf-limit');
      expect(store.prepareSend).not.toHaveBeenCalled();
    });

    it('stores the package of a send that covers exactly as many leaves as the cap', async () => {
      const { wallets, store, sdk, leafValues } = await opened();
      // 48 leaves worth 1003 sats together.
      leaves(MAX_SIGN_LEAVES).forEach((leaf, index) => leafValues.set(leaf.nodeId.id, index === 0 ? 956 : 1));
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsignedWith(MAX_SIGN_LEAVES));
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSend).toHaveBeenCalledWith('s1', expect.objectContaining({ paymentId: 't1' }));
      expect(store.failSend).not.toHaveBeenCalled();
    });

    it('fails a send whose swap is over the cap as leaf-limit, whatever the SDK makes of the refusal, without a sign request', async () => {
      const { wallets, store, sdk, labels } = await opened();
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      sdk.buildUnsignedTransferPackage.mockImplementationOnce(async () => {
        await signer(sdk)
          .prepareTransfer({ transferId: 't0', leaves: leaves(MAX_SIGN_LEAVES + 1) })
          .catch(() => undefined);
        throw sdkError();
      });
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend).toHaveBeenCalledWith('s1', 'leaf-limit');
      expect(labels.map((label) => label.method)).not.toContain('prepareTransfer');
      expect(store.prepareSend).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the device refuses a sign request because its answer was too large to store',
        'answer-too-large',
        'answer-too-large',
      ],
      ['the device refuses a sign request for another reason', 'policy', 'unknown'],
    ])('ends a send as failed when %s', async (_label, refusal, code) => {
      const { wallets, store, sdk, bridge } = await opened();
      store.openSends.mockResolvedValue([requested('s1', 'spark1x', 1000)]);
      sdk.buildUnsignedTransferPackage.mockImplementationOnce(async () => {
        bridge.call.mockRejectedValueOnce(new SignRefusedError(refusal));
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: leaves(1) })
          .catch(() => undefined);
        throw sdkError();
      });
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend).toHaveBeenCalledWith('s1', code);
      expect(store.prepareSend).not.toHaveBeenCalled();
    });

    it('names a size refusal the signer error itself carries, and no other refusal', () => {
      expect(sparkErrorCode(new LeafLimitError())).toBe('leaf-limit');
      expect(sparkErrorCode(new SignRefusedError('leaf-limit'))).toBe('leaf-limit');
      expect(sparkErrorCode(new SignRefusedError('answer-too-large'))).toBe('answer-too-large');
      expect(sparkErrorCode(new SignRefusedError('policy'))).toBe('signer-refused');
      expect([...SIZE_REFUSALS].sort()).toEqual(['answer-too-large', 'leaf-limit']);
      expect(claimRefusalCode('leaf-limit')).toBe('claim-leaf-limit');
    });

    it.each([
      ['a claim over the cap, without a sign request', MAX_SIGN_LEAVES + 1, undefined, 'claim-leaf-limit'],
      ['a claim whose answer the device could not store', 1, 'answer-too-large', 'claim-answer-too-large'],
    ])('keeps the wallet ready and says why when a sync fails on %s', async (_label, count, refusal, code) => {
      const { wallets, store, sdk, bridge, labels, log } = await opened();
      sdk.syncWallet.mockImplementationOnce(async () => {
        if (refusal) {
          bridge.call.mockRejectedValueOnce(new SignRefusedError(refusal));
        }
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: leaves(count) })
          .catch(() => undefined);
        throw sdkError();
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', errorCode: code }]]);
      // Over the cap the device is not asked at all.
      expect(bridge.call.mock.calls.filter((entry) => entry[3] === 'prepareClaim')).toHaveLength(refusal ? 1 : 0);
      expect(labels).toEqual([]);
      expect(log.entries.some((entry) => entry.message === 'spark work failed')).toBe(true);
      // Nothing of the sync is stored: the balance and the payments stay as the last sync left them.
      expect(store.upsertPayments).not.toHaveBeenCalled();
    });

    it('stores the balance with the reason when the SDK goes on after a refused claim', async () => {
      const { wallets, store, sdk } = await opened();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: leaves(MAX_SIGN_LEAVES + 1) })
          .catch(() => undefined);
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setWalletState.mock.calls).toEqual([
        [A, { status: 'ready', balanceSats: 2500, errorCode: 'claim-leaf-limit' }],
      ]);
    });

    it('clears the reason with the next sync that claims, and carries no refusal into other work', async () => {
      const { wallets, store, sdk } = await opened();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: leaves(MAX_SIGN_LEAVES + 1) })
          .catch(() => undefined);
        throw sdkError();
      });
      await wallets.syncAll();
      await wallets.idle();
      store.setWalletState.mockClear();
      // A send that fails for a reason of its own keeps that reason.
      store.openSends.mockResolvedValue([requested('s1', 'nonsense', null)]);
      sdk.prepareSendPayment.mockRejectedValueOnce(new Error('Invalid input'));
      await wallets.requests();
      await wallets.idle();
      expect(store.failSend).toHaveBeenCalledWith('s1', 'invalid-destination');
      // The store writes no error code for a state without one, which clears the stored one.
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 2500 }]]);
    });

    it('writes no state for a sync that fails without a size refusal', async () => {
      const { wallets, store, sdk, bridge } = await opened();
      sdk.syncWallet.mockImplementationOnce(async () => {
        bridge.call.mockRejectedValueOnce(new SignRefusedError('policy'));
        await signer(sdk)
          .prepareClaim({ transferId: 't0', leaves: leaves(1) })
          .catch(() => undefined);
        throw sdkError();
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setWalletState).not.toHaveBeenCalled();
    });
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
    const withFee = { ...signed('s2'), package: { ...signed('s2').package, feeSat: 3 } };
    store.openSends.mockResolvedValue([signed('s1'), withFee, signed('s3')]);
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
    // The SDK names no fee right after the publish; the package does when it carries one.
    expect(store.upsertPayments.mock.calls).toEqual([
      [A, [expect.objectContaining({ id: 'sent', feeSats: 0 })]],
      [A, [expect.objectContaining({ id: 'batch', feeSats: 3 })]],
    ]);
  });

  it('names the leaves of a signed package before it publishes it: their refunds go to the device as no renewal', async () => {
    const { wallets, store, sdk, bridge } = await opened();
    const unsigned = { type: 'transfer', prepareTransfer: { transferId: 't1', leaves: [requestLeaf('leaf-a')] } };
    store.openSends.mockResolvedValue([{ ...signed('s1'), package: unsigned }]);
    // The SDK signs the refunds of the package's leaves while it publishes it, as SDK 0.28.3 does.
    sdk.publishSignedTransferPackage.mockImplementationOnce(async () => {
      await (sdk.signers?.spark.signFrost as (...args: unknown[]) => Promise<unknown>)([
        {
          derivation: { type: 'signingLeaf', leafId: { id: 'leaf-a' } },
          sighash: [1],
          verifyingKey: [2],
          operatorCommitments: [],
          adaptorV2: false,
        },
      ]);
      return { type: 'paymentSent', payment: payment({ id: 'sent' }) };
    });
    await wallets.requests();
    await wallets.idle();
    const frost = bridge.call.mock.calls.filter((call) => call[3] === 'signFrost');
    expect(frost).toHaveLength(1);
    // Five arguments: no sign context, so the device judges the call against the package it signed.
    expect(frost[0]).toHaveLength(5);
    expect(frost[0][1]).toEqual({ job: 'send', jobRef: 's1' });
    expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
  });

  it('prepares a renewed send again and publishes only the package the device signed after the renewal', async () => {
    const { wallets, store, sdk } = await opened();
    const unsigned = (transferId: string) => ({
      type: 'transfer',
      prepareTransfer: { transferId, leaves: [requestLeaf('leaf-a')] },
      amountSat: 1000,
      feeSat: 3,
    });
    // The first package: prepared, held by the wallet, never signed.
    store.openSends.mockResolvedValue([requested('s1', 'lnbc1', null)]);
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsigned('t1'));
    await wallets.requests();
    await wallets.idle();
    // The device renewed the send: it is requested again, and its old package no longer pending.
    store.pendingPackages.mockResolvedValueOnce(new Set());
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce(unsigned('t2'));
    await wallets.requests();
    await wallets.idle();
    expect(store.pendingPackages).toHaveBeenLastCalledWith(['s1']);
    expect(store.prepareSend.mock.calls.map(([id, prepared]) => [id, prepared.paymentId])).toEqual([
      ['s1', 't1'],
      ['s1', 't2'],
    ]);
    // Nothing was published for either package so far: no signature, no claim.
    expect(store.claimPublish).not.toHaveBeenCalled();
    expect(sdk.publishSignedTransferPackage).not.toHaveBeenCalled();

    // The device signs the second package; the send carries that package and its signature.
    const signedRenewed = { ...signed('s1'), package: unsigned('t2') };
    store.openSends.mockResolvedValue([signedRenewed]);
    await wallets.requests();
    await wallets.idle();
    expect(store.claimPublish.mock.calls).toEqual([['s1']]);
    expect(sdk.publishSignedTransferPackage.mock.calls).toEqual([
      [{ signedPackage: { unsigned: unsigned('t2'), signature: { type: 'transfer', signed: { amount: 7n } } } }],
    ]);
    // A further run that still reads the send as signed cannot claim it again: published once.
    store.claimPublish.mockResolvedValue(false);
    await wallets.requests();
    await wallets.idle();
    expect(sdk.publishSignedTransferPackage).toHaveBeenCalledTimes(1);
    expect(store.publishedSend).toHaveBeenCalledTimes(1);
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

  // A send queued before a due timer sync of its wallet runs before that sync, unless the sync has waited
  // SPARK_SYNC_WAIT_MS or its claim is already running.
  describe('sends before syncs', () => {
    /** An open wallet whose first sync ran (it settles what the open marked), with an empty log. */
    async function synced(options: Parameters<typeof setup>[0] = {}) {
      const context = await opened(options);
      context.log.entries.length = 0;
      return context;
    }

    const order = (first: jest.Mock, second: jest.Mock) =>
      expect(first.mock.invocationCallOrder[0]).toBeLessThan(second.mock.invocationCallOrder[0]);

    it('runs a send that arrives before a due sync first, and the sync right after it', async () => {
      const { wallets, store, sdk } = await synced();
      const receive = deferred();
      sdk.receivePayment.mockImplementationOnce(async () => {
        await receive.promise;
        return { paymentRequest: 'lnbc1' };
      });
      store.openReceives.mockResolvedValueOnce([
        { id: 'r1', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
      ]);
      await wallets.requests();
      await flush();
      // The timer queues the sync while the receive runs; then the device's signature of s1 comes in.
      await wallets.syncAll();
      store.openSends.mockResolvedValueOnce([signed('s1')]);
      await wallets.requests();
      receive.resolve();
      await wallets.idle();
      order(sdk.publishSignedTransferPackage, sdk.syncWallet);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
      order(store.publishedSend, store.settleSends);
    });

    it('never interrupts a running claim, and lets a send queued during it go before what the sync stores', async () => {
      const { wallets, store, sdk, labels } = await synced();
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await sdk.signers?.spark.signFrost('x');
        await claim.promise;
        await sdk.signers?.spark.signFrost('y');
        return {};
      });
      await wallets.syncAll();
      await flush();
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      // A second timer run while the sync is not stored yet queues no second sync.
      await wallets.syncAll();
      await flush();
      expect(sdk.prepareSendPayment).not.toHaveBeenCalled();
      claim.resolve();
      await wallets.idle();
      // One job at a time: both sign requests of the claim carry its label, then the send's.
      expect(labels.map((label) => label.job)).toEqual([
        { job: 'claim', jobRef: null },
        { job: 'claim', jobRef: null },
        { job: 'send', jobRef: 's1' },
      ]);
      order(sdk.prepareSendPayment, sdk.getInfo);
      order(sdk.prepareSendPayment, sdk.listPayments);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      order(sdk.listPayments, store.settleSends);
      expect(store.setWalletState).toHaveBeenCalledWith(A, { status: 'ready', balanceSats: 2500 });
    });

    it('runs the store step of a sync before work that keeps arriving after its claim', async () => {
      const { wallets, store, sdk } = await synced();
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      await wallets.syncAll();
      await flush();
      // s1 arrives during the claim; while s1 is prepared, s2 and then a receive keep arriving.
      const hang = deferred<unknown>();
      sdk.prepareSendPayment.mockImplementationOnce(() => hang.promise);
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      claim.resolve();
      await flush();
      expect(sdk.prepareSendPayment).toHaveBeenCalledTimes(1);
      store.openSends.mockResolvedValueOnce([requested('s2', 'spark1x', 1000)]);
      await wallets.requests();
      store.openReceives.mockResolvedValueOnce([
        { id: 'r1', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
      ]);
      await wallets.requests();
      hang.resolve({ prepared: true });
      await wallets.idle();
      // Only s1, queued during the claim, went first; the store step ran before s2 and the receive.
      const storedAt = store.settleSends.mock.invocationCallOrder[0];
      expect(sdk.prepareSendPayment.mock.invocationCallOrder[0]).toBeLessThan(storedAt);
      expect(sdk.prepareSendPayment.mock.invocationCallOrder[1]).toBeGreaterThan(storedAt);
      expect(sdk.receivePayment.mock.invocationCallOrder[0]).toBeGreaterThan(storedAt);
      expect(store.prepareSend.mock.calls.map((call) => call[0])).toEqual(['s1', 's2']);
    });

    it('registers the Lightning address only when nothing else waits: after the store step and a held sync', async () => {
      const addresses = { run: jest.fn(async () => undefined) };
      const { wallets, store, sdk, clock } = await synced({
        lightningAddress: { domain: 'dfx.swiss', serverAddress: '10.0.3.7' },
        addresses: addresses as unknown as SparkAddresses,
      });
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      await wallets.syncAll();
      await flush();
      // Queued during the claim: the register, then a send.
      await wallets.addresses();
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      claim.resolve();
      await wallets.idle();
      order(store.prepareSend, store.settleSends);
      order(store.settleSends, addresses.run);
      // The package of s1 waits for its signature and holds the next sync: the register waits behind both.
      addresses.run.mockClear();
      sdk.syncWallet.mockClear();
      await wallets.syncAll();
      await wallets.addresses();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      expect(addresses.run).not.toHaveBeenCalled();
      clock.now += SPARK_SYNC_WAIT_MS;
      await wallets.requests();
      await wallets.idle();
      order(sdk.syncWallet, addresses.run);
      expect(addresses.run).toHaveBeenCalledTimes(1);
    });

    it('keeps the refusal of a claim for what the sync stores after a send ran in between', async () => {
      const { wallets, store, sdk } = await synced();
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        // A claim over the leaf cap is refused by the proxy signer; the SDK goes on.
        const over = Array.from({ length: MAX_SIGN_LEAVES + 1 }, (_, index) => requestLeaf(`leaf-${index}`));
        await (sdk.signers as Signers).spark.prepareClaim({ transferId: 't0', leaves: over }).catch(() => undefined);
        return {};
      });
      await wallets.syncAll();
      await flush();
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      claim.resolve();
      await wallets.idle();
      expect(store.prepareSend).toHaveBeenCalledTimes(1);
      expect(store.setWalletState).toHaveBeenCalledWith(A, {
        status: 'ready',
        balanceSats: 2500,
        errorCode: claimRefusalCode('leaf-limit'),
      });
    });

    it('starts no sync while a prepared package waits for its signature, for at most SPARK_SYNC_WAIT_MS', async () => {
      const { wallets, store, sdk, clock } = await synced();
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      expect(store.prepareSend).toHaveBeenCalledTimes(1);
      clock.now += 10_000;
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      clock.now += SPARK_SYNC_WAIT_MS - 10_000 - 1;
      await wallets.requests();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      // The wait for the signature is over: the sync held back runs in the next run of a job, once.
      clock.now += 1;
      await wallets.requests();
      await wallets.idle();
      await wallets.requests();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(store.settleSends).toHaveBeenCalledWith(A);
    });

    it('runs a held sync right after the publish of the package it waited for', async () => {
      const { wallets, store, sdk, clock, log } = await synced();
      store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      clock.now += 5000;
      store.openSends.mockResolvedValueOnce([signed('s1')]);
      await wallets.requests();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      order(sdk.publishSignedTransferPackage, sdk.syncWallet);
      expect(log.entries.filter((entry) => entry.message === 'spark send step').map((entry) => entry.fields)).toEqual([
        { ...STEP_TIMES, send: 's1', step: 'prepare', firstSignMs: 0, signs: 1, afterSignMs: 0 },
        // The fake SDK publishes without a signer call.
        { ...STEP_TIMES, send: 's1', step: 'publish' },
      ]);
    });

    it('logs in one line where the time of a publish went: before, at and after the device, and since the signature', async () => {
      const { wallets, store, sdk, clock, log, bridge } = await synced();
      // Each sign request takes the device 800 ms.
      bridge.call.mockImplementation(async () => {
        clock.now += 800;
        return {};
      });
      sdk.publishSignedTransferPackage.mockImplementationOnce(async () => {
        // Storage reads and the operators before the first signer call; the operators ask for a login first.
        clock.now += 3000;
        await sdk.signers?.spark[LOGIN_METHOD](
          operatorLoginChallenge(ID_A, { timestamp: Math.floor(clock.now / 1000) }),
        );
        clock.now += 200;
        await sdk.signers?.spark.signFrost('x');
        // The transfer goes to the operators after the last answer.
        clock.now += 500;
        return { type: 'paymentSent', payment: payment({ id: 'sent' }) };
      });
      // A receive runs when the signature of s1 comes in, stored 1.5 s before the job read it: s1 waits behind it.
      const receive = deferred();
      sdk.receivePayment.mockImplementationOnce(async () => {
        await receive.promise;
        return { paymentRequest: 'lnbc1' };
      });
      store.openReceives.mockResolvedValueOnce([
        { id: 'r1', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
      ]);
      store.openSends.mockResolvedValueOnce([{ ...signed('s1'), readyAgoMs: 1500 }]);
      await wallets.requests();
      await flush();
      clock.now += 2000;
      receive.resolve();
      await wallets.idle();
      expect(store.publishedSend).toHaveBeenCalledWith('s1', 'sent');
      expect(log.entries.filter((entry) => entry.message === 'spark send step').map((entry) => entry.fields)).toEqual([
        {
          send: 's1',
          step: 'publish',
          readyMs: 3500,
          waitMs: 2000,
          firstSignMs: 3000,
          signs: 2,
          logins: 1,
          signWaitMs: 1600,
          afterSignMs: 500,
          ms: 5300,
        },
      ]);
    });

    it('counts overlapping sign requests of a step once in its time with the device, and one still open at its end', async () => {
      const { wallets, store, sdk, clock, log, bridge } = await synced();
      const late = deferred<unknown>();
      bridge.call.mockImplementationOnce(async () => {
        clock.now += 1000;
        return {};
      });
      // The second request is still open when the third ends, and still open when the step ends.
      bridge.call.mockImplementationOnce(() => late.promise);
      bridge.call.mockImplementationOnce(async () => {
        clock.now += 400;
        return {};
      });
      sdk.publishSignedTransferPackage.mockImplementationOnce(async () => {
        await sdk.signers?.spark.signFrost('a');
        void sdk.signers?.spark.signFrost('b');
        await sdk.signers?.spark.signFrost('c');
        clock.now += 100;
        return { type: 'paymentSent', payment: payment({ id: 'sent' }) };
      });
      store.openSends.mockResolvedValueOnce([signed('s1')]);
      await wallets.requests();
      await wallets.idle();
      late.resolve({});
      await flush();
      expect(log.entries.filter((entry) => entry.message === 'spark send step').map((entry) => entry.fields)).toEqual([
        { ...STEP_TIMES, send: 's1', step: 'publish', firstSignMs: 0, signs: 3, signWaitMs: 1500, ms: 1500 },
      ]);
    });

    it('does not let sends in a row hold back a sync for longer than SPARK_SYNC_WAIT_MS', async () => {
      const { wallets, store, sdk, clock } = await synced();
      store.openSends.mockResolvedValueOnce([requested('s0', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      const due = clock.now;
      await wallets.syncAll();
      await wallets.idle();
      // Every 5 s a new send is requested and prepared: a package always waits for its signature, and work is queued.
      for (let index = 1; clock.now - due < SPARK_SYNC_WAIT_MS; index++) {
        clock.now += 5000;
        store.openSends.mockResolvedValueOnce([requested(`s${index}`, 'spark1x', 1000)]);
        await wallets.requests();
        await wallets.syncAll();
        await wallets.idle();
        if (clock.now - due < SPARK_SYNC_WAIT_MS) {
          expect(sdk.syncWallet).not.toHaveBeenCalled();
        }
      }
      // Due for SPARK_SYNC_WAIT_MS: it runs next, before the send queued in the same run.
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      expect(sdk.syncWallet.mock.invocationCallOrder[0]).toBeLessThan(
        sdk.prepareSendPayment.mock.invocationCallOrder.at(-1) as number,
      );
      expect(store.prepareSend).toHaveBeenCalledTimes(7);
    });

    it('settles a publish that ended unknown with the next sync, also while another package waits for its signature', async () => {
      const { wallets, store, sdk } = await synced();
      store.openSends.mockResolvedValueOnce([requested('s0', 'spark1x', 1000)]);
      await wallets.requests();
      await wallets.idle();
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).not.toHaveBeenCalled();
      sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('connection reset'));
      store.openSends.mockResolvedValueOnce([signed('s1')]);
      await wallets.requests();
      await wallets.idle();
      expect(store.unknownSend).toHaveBeenCalledWith('s1', 'unknown');
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      order(store.unknownSend, store.settleSends);
      // Once that sync stored the payments, the next one waits for the signature of s0 again.
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    });

    it('keeps the next sync unheld when a publish ends unknown between the claim and the store step of a sync', async () => {
      const { wallets, store, sdk } = await synced();
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      await wallets.syncAll();
      await flush();
      // During the claim, s0 is requested (its package then waits for its signature) and s1's publish ends unknown.
      sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('connection reset'));
      store.openSends.mockResolvedValueOnce([requested('s0', 'spark1x', 1000), signed('s1')]);
      await wallets.requests();
      claim.resolve();
      await wallets.idle();
      expect(store.prepareSend).toHaveBeenCalledTimes(1);
      expect(store.unknownSend).toHaveBeenCalledWith('s1', 'unknown');
      order(store.unknownSend, store.settleSends);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      // The store step read a claim made before that publish: the next sync runs at once, s0's signature or not.
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      // That one settled it: the sync after it waits for the signature of s0 again.
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    it('does not hold back the sync of another account', async () => {
      const sessions = [
        { accountId: A, identityPublicKey: ID_A },
        { accountId: B, identityPublicKey: ID_B },
      ];
      const context = setup({ sessions });
      context.identities.push(ID_A, ID_B);
      await context.wallets.reconcile();
      await context.wallets.idle();
      const [sdkA, sdkB] = [ID_A, ID_B].map((id) => context.sdks.get(id) as FakeSdk);
      sdkA.syncWallet.mockClear();
      sdkB.syncWallet.mockClear();
      context.store.openSends.mockResolvedValueOnce([requested('s1', 'spark1x', 1000)]);
      await context.wallets.requests();
      await context.wallets.idle();
      await context.wallets.syncAll();
      await context.wallets.idle();
      expect(sdkA.syncWallet).not.toHaveBeenCalled();
      expect(sdkB.syncWallet).toHaveBeenCalledTimes(1);
      expect(context.store.setWalletState).toHaveBeenLastCalledWith(B, { status: 'ready', balanceSats: 2500 });
    });

    it('logs a sync that changed the balance or was slow, with its wait and durations, and no amounts', async () => {
      const { wallets, sdk, clock, log } = await opened();
      const syncs = () => log.entries.filter((entry) => entry.message === 'spark sync').map((entry) => entry.fields);
      // The sync right after the open.
      expect(syncs()).toEqual([
        { account: A, waitMs: 0, claimMs: 0, storeWaitMs: 0, storeMs: 0, balanceChanged: true },
      ]);
      // Fast, and nothing changed: no line.
      await wallets.syncAll();
      await wallets.idle();
      expect(syncs()).toHaveLength(1);
      sdk.syncWallet.mockImplementationOnce(async () => {
        clock.now += 1200;
        return {};
      });
      sdk.listPayments.mockImplementationOnce(async () => {
        clock.now += 300;
        return { payments: [] };
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(syncs().at(-1)).toEqual({
        account: A,
        waitMs: 0,
        claimMs: 1200,
        storeWaitMs: 0,
        storeMs: 300,
        balanceChanged: false,
      });
      expect(JSON.stringify(log.entries)).not.toContain('2500');
    });

    it('counts the question what is unsettled to the store time of a sync', async () => {
      const { wallets, store, clock, log } = await opened({ waiting: async () => ({ ids: [], more: false }) });
      store.unsettled.mockImplementationOnce(async () => {
        clock.now += 1200;
        return false;
      });
      await wallets.syncAll();
      await wallets.idle();
      const last = log.entries.filter((entry) => entry.message === 'spark sync').at(-1);
      expect(last?.fields).toMatchObject({ claimMs: 0, storeMs: 1200, balanceChanged: false });
    });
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

  /** Lets queued work run as far as it can without waiting for work that hangs. */
  const flush = async () => {
    for (let turn = 0; turn < 10; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  // Regression: the register, queued while the first sync claimed, ran before that sync stored the balance. A device that
  // left meanwhile kept it waiting for SPARK_SIGN_TIMEOUT_SECONDS, and the new wallet's total stayed syncing for as long.
  it('stores the first balance of a new wallet while the device leaves the register unanswered', async () => {
    const unanswered = deferred();
    const addresses = { run: jest.fn(() => unanswered.promise) };
    const balanceOrPaymentsChanged = jest.fn();
    const { wallets, store, sdks } = setup({
      lightningAddress: LIGHTNING,
      addresses: addresses as unknown as SparkAddresses,
      balanceOrPaymentsChanged,
    });
    // The job runs as early as it can: while the open stores `ready`, before the sync of the open is queued.
    const ready = deferred();
    store.setWalletState.mockImplementation(async (_account: string, state) => {
      if (state.status === 'ready' && state.balanceSats === undefined) {
        await ready.promise;
      }
    });
    const sdk = sdks.get(ID_A) as FakeSdk;
    const claim = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await claim.promise;
      return {};
    });
    await wallets.reconcile();
    await flush();
    expect(wallets.openAccounts).toEqual([A]);
    await wallets.addresses();
    ready.resolve();
    await flush();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    expect(addresses.run).not.toHaveBeenCalled();
    claim.resolve();
    await flush();
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
    expect(balanceOrPaymentsChanged).toHaveBeenCalledTimes(1);
    // Then the register runs; it holds nothing back that a new wallet shows.
    expect(addresses.run).toHaveBeenCalledTimes(1);
    unanswered.resolve();
    await wallets.idle();
  });

  // Regression: the event of a payment stores it without its fee and details; the publish that knows them told nobody.
  it('reports a publish that changed its payment, not one that only confirms it', async () => {
    const balanceOrPaymentsChanged = jest.fn();
    const { wallets, store } = setup({ balanceOrPaymentsChanged });
    await wallets.reconcile();
    await wallets.idle();
    const publish = async (id: string, changed: Map<string, boolean>) => {
      balanceOrPaymentsChanged.mockClear();
      store.upsertPayments.mockResolvedValueOnce(changed);
      store.openSends.mockResolvedValueOnce([
        {
          id,
          accountId: A,
          destination: 'spark1x',
          amountSats: null,
          status: 'signed',
          package: { type: 'transfer', feeSat: 3 },
          signature: { type: 'transfer' },
        },
      ]);
      await wallets.requests();
      await wallets.idle();
      expect(store.publishedSend).toHaveBeenLastCalledWith(id, 'sent');
      return balanceOrPaymentsChanged.mock.calls.length;
    };
    expect(await publish('s1', new Map([['sent', false]]))).toBe(1);
    expect(await publish('s2', new Map())).toBe(0);
  });

  // Every sync of a wallet may fail in the same way: that must not leave it without its address.
  it.each([
    ['the operators are down', new Error('operators down')],
    ['the device refuses a signer call', new SignRefusedError('policy')],
    ['the device does not answer', new SignTimeoutError()],
  ])('registers the address also of a wallet whose every sync fails because %s', async (_case, error) => {
    const addresses = { run: jest.fn(async () => undefined) };
    const { wallets, store, sdks } = setup({
      lightningAddress: LIGHTNING,
      addresses: addresses as unknown as SparkAddresses,
    });
    const sdk = sdks.get(ID_A) as FakeSdk;
    sdk.syncWallet.mockRejectedValue(error);
    await wallets.reconcile();
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    expect(store.setWalletState).not.toHaveBeenCalledWith(A, expect.objectContaining({ balanceSats: 2500 }));
    await wallets.addresses();
    await wallets.idle();
    expect(addresses.run).toHaveBeenCalledTimes(1);
  });
});

describe('SparkWallets: the events of the operators and the refresh (docs/sync-service.md, "Events of the operators")', () => {
  const flush = async () => {
    for (let turn = 0; turn < 20; turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  /** `spark.TransferStatus` as the tests use it. */
  const PENDING = 1;
  const CLAIMABLE = 2;
  const COMPLETED = 5;
  const RETURNED = 7;

  const transfer = (overrides: Partial<TransferEvent> = {}): TransferEvent => ({
    kind: 'incoming',
    id: 't1',
    sats: 700,
    type: 2,
    status: CLAIMABLE,
    createdAt: NOW - 200,
    ...overrides,
  });

  /** A transfer as the operators name it in the list of the last ones: a payment of 600 sats that left. */
  const moved = (overrides: Partial<RecentTransfer> = {}): RecentTransfer => ({
    id: 't1',
    sats: 600,
    type: 2,
    status: COMPLETED,
    createdAt: NOW - 200,
    sent: true,
    ...overrides,
  });

  /** The account has a running refresh. */
  const running = (store: FakeStore, id = 'f1') => store.runningRefreshes.mockResolvedValue([{ id, accountId: A }]);

  /** One open wallet whose event stream the test speaks through; the first sync and that of the connect are done. */
  async function followed(options: Parameters<typeof setup>[0] = {}) {
    const streams: { say: (event: OperatorEvent) => void; end: (error?: unknown) => void; signal: AbortSignal }[] = [];
    // The transfers whose arrival an event named and of which nobody has asked since.
    const arrived: Record<string, number> = {};
    const follow: FollowEvents = (_identity, signal, onEvent) =>
      new Promise((resolve, reject) => {
        const say = (event: OperatorEvent) => {
          if (event.kind === 'incoming' && event.status === CLAIMABLE) {
            arrived[event.id] = event.sats;
          }
          onEvent(event);
        };
        streams.push({ say, end: (error) => (error ? reject(error) : resolve()), signal });
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    const balance = jest.fn(async (_identity: string, _signal: AbortSignal) => 2500);
    // Unless a test says otherwise, the operators answer once that a transfer waits whose arrival they just named, which
    // is what shows it (`askWaiting`), and that nothing waits after that: a test in which one goes on waiting says so.
    const waits = jest.fn(async (_identity: string, _signal: AbortSignal): Promise<WaitingTransfers> => {
      const named = { ...arrived };
      Object.keys(arrived).forEach((id) => delete arrived[id]);
      return Object.keys(named).length > 0 ? waiting(named) : { ids: [], more: false };
    });
    const recent = jest.fn(
      async (_identity: string, _sinceMs: number, _signal: AbortSignal): Promise<RecentTransfer[]> => [],
    );
    const named = jest.fn(
      async (_identity: string, _ids: readonly string[], _signal: AbortSignal): Promise<RecentTransfer[]> => [],
    );
    const told: ((call: ClaimCall) => void)[] = [];
    const unfollowed = jest.fn();
    const claims: OperatorEventSource['claims'] = (onCall) => {
      told.push(onCall);
      return unfollowed;
    };
    /** This service calls the operators to claim a transfer; the answer ends that call. */
    const claimCall = (identityPublicKey = ID_A) => {
      const call = deferred();
      told[0]({ identityPublicKey, ended: call.promise });
      return call.resolve;
    };
    const context = setup({ ...options, events: { follow, balance, waiting: waits, recent, named, claims } });
    context.identities.push(...(options.sessions ?? []).map(({ identityPublicKey }) => identityPublicKey));
    const sdk = context.sdks.get(ID_A) as FakeSdk;
    await context.wallets.reconcile();
    await context.wallets.idle();
    context.clock.now += 10;
    streams[0].say({ kind: 'connected' });
    await context.wallets.idle();
    // A later moment than the sync of the connect, so what happens now is after it.
    context.clock.now += 10;
    for (const mock of [sdk.syncWallet, ...Object.values(context.store)]) {
      mock.mockClear();
    }
    context.log.entries.length = 0;
    balance.mockClear();
    waits.mockClear();
    return { ...context, sdk, streams, balance, waits, recent, named, claimCall, unfollowed };
  }

  /** The next sync does not end before the returned function is called. */
  function holdSync(sdk: FakeSdk) {
    const claim = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await claim.promise;
      return {};
    });
    return claim.resolve;
  }

  /** The operators answer that these transfers wait, and which of them nobody has begun to claim. */
  const waiting = (transfers: Record<string, number> = {}, claimable = Object.keys(transfers)): WaitingTransfers => ({
    ids: Object.keys(transfers),
    sats: new Map(Object.entries(transfers)),
    claimable: new Set(claimable),
    more: false,
  });

  /** The device signs the claim of a transfer for this service. */
  const signClaim = (sdk: FakeSdk, id = 't1') =>
    (sdk.signers as Signers).spark.prepareClaim({ transferId: id, leaves: [requestLeaf('in-1')] });

  /** What the account showed after each write of the store, from 2500 sats with nothing waiting on. */
  function shown(store: FakeStore) {
    type Shown = { balanceSats: number; incoming: { count: number; sats: number } | null };
    type Write = Partial<Shown> & { raisedSats?: number; beside?: Shown['incoming'] };
    const writes: [number, Write][] = [];
    const add = (mock: jest.Mock, read: (args: unknown[]) => Write) =>
      mock.mock.calls.forEach((args, index) => writes.push([mock.mock.invocationCallOrder[index], read(args)]));
    add(store.setWalletState, ([, state]) => {
      const { balanceSats, incoming } = state as Partial<Shown>;
      // A balance without what waits says that nothing does (`SparkSyncStore.setWalletState`).
      return balanceSats === undefined
        ? { ...(incoming === undefined ? {} : { incoming }) }
        : { balanceSats, incoming: incoming ?? null };
    });
    add(store.setIncoming, ([, incoming]) => ({ incoming: incoming as Shown['incoming'] }));
    add(store.setClaimed, ([, incoming, balanceSats]) => ({ incoming, balanceSats }) as Shown);
    add(store.setBalance, ([, balanceSats]) => ({ balanceSats: balanceSats as number }));
    add(store.raiseBalance, ([, raisedSats]) => ({ raisedSats: raisedSats as number }));
    add(store.raiseClaimed, ([, beside, raisedSats]) => ({ raisedSats, beside }) as Write);
    let state: Shown = { balanceSats: 2500, incoming: null };
    return writes
      .sort(([a], [b]) => a - b)
      .map(([, { raisedSats, beside, ...change }]) => {
        // The store takes only a higher balance (`raiseBalance`), and what waits beside it only with it (`raiseClaimed`).
        const raised = beside !== undefined && (raisedSats as number) > state.balanceSats;
        state = {
          ...state,
          ...change,
          ...(raised ? { incoming: beside } : {}),
          balanceSats: Math.max(change.balanceSats ?? state.balanceSats, raisedSats ?? 0),
        };
        return [state.balanceSats, state.incoming?.sats ?? 0];
      });
  }

  const gaps = (log: MemoryLogger) =>
    log.entries.filter((entry) => entry.message === 'spark event gap').map((entry) => entry.fields);

  it('shows an incoming transfer at once, claims it, and shows it as a payment and no longer as waiting', async () => {
    const { wallets, store, sdk, streams } = await followed();
    const claim = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await claim.promise;
      return {};
    });
    streams[0].say(transfer());
    await flush();
    // Stored before the sync that claims it has ended.
    expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 700 }]]);
    expect(store.setWalletState).not.toHaveBeenCalled();
    store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
    sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
    claim.resolve();
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 3200 }]]);
  });

  it('keeps a transfer that a sync did not claim as waiting, and does not count one that was claimed before its event', async () => {
    const { wallets, store, streams, waits } = await followed();
    waits.mockResolvedValue(waiting({ t1: 700 }));
    streams[0].say(transfer());
    await wallets.idle();
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, {
      status: 'ready',
      balanceSats: 2500,
      incoming: { count: 1, sats: 700 },
    });
    store.finalPaymentIds.mockResolvedValue(new Set(['t2']));
    streams[0].say(transfer({ id: 't2', sats: 5 }));
    await wallets.idle();
    expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 1, sats: 700 });
  });

  // Regression: the late event of a transfer whose payment the SDK had named took it away before any balance held it.
  it('keeps a transfer a check found when its event comes after its payment, until the balance holds it', async () => {
    const { wallets, store, sdk, streams, balance, waits } = await followed();
    const synced = holdSync(sdk);
    waits.mockResolvedValue(waiting({ t1: 700 }));
    running(store);
    await wallets.requests();
    await flush();
    balance.mockRejectedValue(new ClaimLeavesError('grpc-14'));
    store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
    const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
    streams[0].say(transfer());
    await flush();
    expect(shown(store).at(-1)).toEqual([2500, 700]);
    sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
    synced();
    await wallets.idle();
    expect(shown(store)).not.toContainEqual([2500, 0]);
    expect(shown(store).at(-1)).toEqual([3200, 0]);
  });

  it('takes a waiting transfer away at once when its own event says that it went back', async () => {
    const { wallets, store, sdk, streams, log, clock } = await followed();
    const synced = holdSync(sdk);
    streams[0].say(transfer());
    streams[0].say(transfer({ id: 'other', status: RETURNED }));
    await flush();
    expect(shown(store)).toEqual([[2500, 700]]);
    streams[0].say(transfer({ status: RETURNED }));
    await flush();
    expect(shown(store)).toEqual([
      [2500, 700],
      [2500, 0],
    ]);
    synced();
    await wallets.idle();
    clock.now += 1000;
    await wallets.syncAll();
    await wallets.idle();
    // It was not claimed.
    expect(gaps(log)).toEqual([]);
  });

  it('syncs again when an event comes while a sync runs, once for all events of that time', async () => {
    const { wallets, sdk, streams, waits } = await followed();
    waits.mockResolvedValue(waiting({ t1: 700, t2: 700 }));
    const first = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await first.promise;
      return {};
    });
    await wallets.syncAll();
    await flush();
    streams[0].say(transfer());
    streams[0].say(transfer({ id: 't2' }));
    await flush();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    first.resolve();
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
  });

  it('stores a payment another wallet with the same seed made, and the balance the operators answer, before any sync', async () => {
    const { wallets, store, sdk, streams, balance } = await followed();
    balance.mockResolvedValue(1900);
    const payment = transfer({ kind: 'outgoing', sats: 600, type: 0, status: PENDING });
    streams[0].say(payment);
    // The operators repeat the event of an outgoing transfer.
    streams[0].say(payment);
    await wallets.idle();
    expect(store.announcePayment.mock.calls).toEqual([
      [A, { id: 't1', method: 'lightning', status: 'pending', totalSats: 600, paidAt: new Date(NOW - 1000) }],
    ]);
    expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
    expect(balance).toHaveBeenCalledTimes(1);
    expect(sdk.syncWallet).not.toHaveBeenCalled();

    // Its outcome is stored at once as well, and confirmed by a sync.
    streams[0].say({ ...payment, status: COMPLETED });
    await wallets.idle();
    expect(store.announcePayment).toHaveBeenLastCalledWith(A, expect.objectContaining({ status: 'completed' }));
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
  });

  it('stores a payment that came back as failed', async () => {
    const { wallets, store, streams } = await followed();
    streams[0].say(transfer({ kind: 'outgoing', type: 0, status: RETURNED, createdAt: null }));
    await wallets.idle();
    expect(store.announcePayment).toHaveBeenCalledWith(
      A,
      expect.objectContaining({ status: 'failed', paidAt: new Date(NOW) }),
    );
  });

  it('leaves the balance to a sync when leaves are away in a swap, or the operators do not answer', async () => {
    const { wallets, store, sdk, streams, balance, log } = await followed();
    // Less than the payment explains: 2500 - 600.
    balance.mockResolvedValue(1000);
    streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
    await wallets.idle();
    expect(store.setBalance).not.toHaveBeenCalled();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    for (const [error, code] of [
      [new ClaimLeavesError('grpc-14'), 'grpc-14'],
      [new Error('boom'), 'unknown'],
    ] as const) {
      balance.mockRejectedValueOnce(error);
      streams[0].say(transfer({ kind: 'outgoing', id: code, sats: 1, status: PENDING }));
      await wallets.idle();
      expect(log.entries.at(-1)).toMatchObject({
        message: 'spark operators did not answer',
        fields: { account: A, code },
      });
    }
    expect(store.setBalance).not.toHaveBeenCalled();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(3);
  });

  it('stores a payment before the first sync of the open, and leaves its balance to a sync', async () => {
    const streams: ((event: OperatorEvent) => void)[] = [];
    const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
    const waiting = async (): Promise<WaitingTransfers> => ({ ids: [], more: false });
    const { wallets, store, sdks } = setup({
      events: { follow, balance: async () => 1900, waiting, recent: async () => [] },
    });
    const sdk = sdks.get(ID_A) as FakeSdk;
    const first = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await first.promise;
      return {};
    });
    await wallets.reconcile();
    await flush();
    streams[0](transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
    await flush();
    expect(store.announcePayment).toHaveBeenCalledTimes(1);
    expect(store.setBalance).not.toHaveBeenCalled();
    first.resolve();
    await wallets.idle();
    // The one that ran and the one the payment asked for.
    expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
  });

  it('does not store the balance of a sync that began before a payment left over the one after it', async () => {
    const { wallets, store, sdk, streams, balance, clock } = await followed();
    balance.mockResolvedValue(1900);
    const claim = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await claim.promise;
      return {};
    });
    await wallets.syncAll();
    await flush();
    clock.now += 10;
    streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
    await flush();
    expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
    claim.resolve();
    await wallets.idle();
    expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', incoming: null }]]);
  });

  it('does not store the answer about the balance over that of a sync that began after the question', async () => {
    const { wallets, store, streams, balance, clock } = await followed();
    const answer = deferred<number>();
    balance.mockImplementationOnce(() => answer.promise);
    streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
    clock.now += 10;
    await wallets.syncAll();
    await flush();
    expect(store.setWalletState).toHaveBeenCalledTimes(1);
    answer.resolve(1900);
    await wallets.idle();
    expect(store.setBalance).not.toHaveBeenCalled();
  });

  it('takes a deposit as a reason to sync, and nothing from a leaf swap or a transfer that cannot be claimed yet', async () => {
    const { wallets, store, sdk, streams, balance } = await followed();
    for (const type of [30, 40, 4, 5]) {
      streams[0].say(transfer({ id: `in-${type}`, type }));
      streams[0].say(transfer({ kind: 'outgoing', id: `out-${type}`, type }));
    }
    await wallets.idle();
    expect(sdk.syncWallet).not.toHaveBeenCalled();
    expect(balance).not.toHaveBeenCalled();
    streams[0].say(transfer({ status: PENDING }));
    await wallets.idle();
    expect(store.setIncoming).not.toHaveBeenCalled();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    streams[0].say({ kind: 'deposit' });
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    // A cooperative exit is an on-chain payment, which the wallet does not list: only its balance is stored.
    streams[0].say(transfer({ kind: 'outgoing', type: 1, status: PENDING }));
    await wallets.idle();
    expect(store.announcePayment).not.toHaveBeenCalled();
    expect(balance).toHaveBeenCalledTimes(1);
  });

  it('forgets the oldest transfers of the events beyond MAX_ANNOUNCED', async () => {
    const { wallets, store, streams, balance } = await followed();
    for (let index = 0; index <= MAX_ANNOUNCED; index++) {
      streams[0].say(transfer({ kind: 'outgoing', id: `o${index}`, sats: 0, status: PENDING }));
    }
    await wallets.idle();
    expect(balance).toHaveBeenCalledTimes(MAX_ANNOUNCED + 1);
    store.announcePayment.mockClear();
    streams[0].say(transfer({ kind: 'outgoing', id: 'o1', sats: 0, status: PENDING }));
    streams[0].say(transfer({ kind: 'outgoing', id: 'o0', sats: 0, status: PENDING }));
    await wallets.idle();
    expect(store.announcePayment.mock.calls.map((call) => call[1].id)).toEqual(['o0']);
  });

  it('stores the outcome of a payment as soon as the SDK says it, and nothing from its other events', async () => {
    const { wallets, store, sdk, log } = await followed();
    const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
    onEvent({ type: 'synced' });
    onEvent({ type: 'paymentPending', payment: payment({ status: 'pending' }) });
    onEvent({ type: 'paymentSucceeded' });
    onEvent({ type: 'paymentFailed', payment: payment({ id: 'x1', paymentType: 'send', status: 'failed' }) });
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 'x2' }) });
    await wallets.idle();
    expect(store.upsertPayments.mock.calls).toEqual([
      [A, [expect.objectContaining({ id: 'x1', direction: 'send', status: 'failed' })]],
      [A, [expect.objectContaining({ id: 'x2', direction: 'receive', status: 'completed' })]],
    ]);
    expect(sdk.syncWallet).not.toHaveBeenCalled();
    expect(log.messages('warn')).toEqual([]);
    store.upsertPayments.mockClear();
    store.liveSessions.mockResolvedValue([]);
    await wallets.reconcile();
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 'x3' }) });
    await wallets.idle();
    expect(store.upsertPayments).not.toHaveBeenCalled();
  });

  // The net below the claim calls: the SDK names a claimed transfer that still counts as waiting.
  it('stores the balance the operators answer once the SDK names a claimed transfer, also after a payment left', async () => {
    const { wallets, store, sdk, streams, balance, waits } = await followed();
    const synced = holdSync(sdk);
    const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
    streams[0].say(transfer());
    streams[0].say(transfer({ id: 't2', sats: 40 }));
    await flush();
    balance.mockResolvedValue(3200);
    waits.mockResolvedValue(waiting({ t2: 40 }));
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
    await flush();
    expect(store.setClaimed.mock.calls).toEqual([[A, { count: 1, sats: 40 }, 3200]]);
    balance.mockResolvedValue(3190);
    streams[0].say(transfer({ kind: 'outgoing', id: 't3', sats: 10, status: PENDING }));
    await flush();
    expect(store.setBalance.mock.calls).toEqual([[A, 3190]]);
    balance.mockResolvedValue(3230);
    waits.mockResolvedValue(waiting());
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't2' }) });
    await flush();
    expect(store.setClaimed).toHaveBeenLastCalledWith(A, null, 3230);
    synced();
    await wallets.idle();
  });

  // Regression: the balance of the first of two claims was still on its way to the store when the sync stored the one
  // with both, so the lower one could be written last.
  it('stores the balance of a sync only after that of a claim that is being stored', async () => {
    const { wallets, store, sdk, streams, balance } = await followed();
    const synced = holdSync(sdk);
    const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
    streams[0].say(transfer());
    streams[0].say(transfer({ id: 't2', sats: 40 }));
    await flush();
    balance.mockResolvedValue(3240);
    const storing = deferred();
    store.setClaimed.mockImplementationOnce(() => storing.promise);
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
    onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't2' }) });
    sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3240 });
    store.finalPaymentIds.mockResolvedValue(new Set(['t1', 't2']));
    synced();
    await flush();
    // Both had been claimed when the balance was asked for.
    expect(store.setClaimed.mock.calls).toEqual([[A, null, 3240]]);
    expect(store.setWalletState).not.toHaveBeenCalled();
    storing.resolve();
    await wallets.idle();
    expect(store.setClaimed).toHaveBeenCalledTimes(1);
    // The answer was stored after that sync had read its balance: nobody can tell which of the two was read later, so
    // the sync stores none, and the one that follows stores its own.
    expect(store.setWalletState.mock.calls).toEqual([
      [A, { status: 'ready', incoming: null }],
      [A, { status: 'ready', balanceSats: 3240 }],
    ]);
    expect(store.setBalance).not.toHaveBeenCalled();
    expect(store.setWalletState.mock.invocationCallOrder[0]).toBeGreaterThan(
      store.setClaimed.mock.invocationCallOrder[0],
    );
  });

  it('stores the next event also when a sync could not store its balance', async () => {
    const { wallets, store, streams, log } = await followed();
    store.setWalletState.mockRejectedValueOnce(new Error('db down'));
    await wallets.syncAll();
    await wallets.idle();
    expect(log.messages('warn')).toEqual(['spark work failed']);
    streams[0].say(transfer());
    await wallets.idle();
    // With the balance that sync could not store: what waits belongs to it (`storeWaiting`).
    expect(store.setClaimed).toHaveBeenCalledWith(A, { count: 1, sats: 700 }, 2500);
    expect(store.setIncoming).not.toHaveBeenCalled();
  });

  it('compares the wallet after every connect, and logs a loss once per reason', async () => {
    const { wallets, sdk, streams, log, clock } = await followed();
    // The stream lasted, so it is opened again at once.
    clock.now += 60_000;
    streams[0].end(new ClaimLeavesError('unreachable'));
    await flush();
    expect(streams).toHaveLength(2);
    expect(sdk.syncWallet).not.toHaveBeenCalled();
    streams[1].say({ kind: 'connected' });
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    expect(log.entries.map(({ message, fields }) => [message, fields])).toEqual(
      expect.arrayContaining([
        ['spark events lost', { account: A, code: 'unreachable' }],
        ['spark events connected again', { account: A }],
      ]),
    );
  });

  it('spreads the reconnects after a break by the number of open wallets, and brings one that is alone back at once', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'Date', 'performance'] });
    const random = jest.spyOn(Math, 'random').mockReturnValue(1);
    try {
      const alone = await followed({ spread: true });
      alone.clock.now += 60_000;
      alone.streams[0].end(new ClaimLeavesError('unreachable'));
      await flush();
      expect(alone.streams).toHaveLength(2);
      alone.wallets.stopChecks();

      const sessions = [
        { accountId: A, identityPublicKey: ID_A },
        { accountId: B, identityPublicKey: ID_B },
      ];
      const { streams, clock, wallets } = await followed({ spread: true, sessions });
      expect(streams).toHaveLength(2);
      clock.now += 60_000;
      streams[0].end(new ClaimLeavesError('unreachable'));
      await flush();
      jest.advanceTimersByTime(RECONNECT_SPREAD_MS - 1);
      await flush();
      expect(streams).toHaveLength(2);
      jest.advanceTimersByTime(1);
      await flush();
      expect(streams).toHaveLength(3);
      wallets.stopChecks();
    } finally {
      random.mockRestore();
      jest.useRealTimers();
    }
  });

  // Regression: only the first balance of a wallet had the portfolio computed; everything an event stored waited for the
  // next interval of the jobs, 30 seconds for the total.
  it('has the total and the history computed as soon as an event stored a payment or a balance, before any sync', async () => {
    const balanceOrPaymentsChanged = jest.fn();
    const { wallets, sdk, streams, balance } = await followed({ balanceOrPaymentsChanged });
    const claim = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await claim.promise;
      return {};
    });
    const calls = async (act: () => void) => {
      balanceOrPaymentsChanged.mockClear();
      act();
      await flush();
      return balanceOrPaymentsChanged.mock.calls.length;
    };
    // What only waits is in neither of them.
    expect(await calls(() => streams[0].say(transfer()))).toBe(0);
    const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
    // The payment, then the balance.
    balance.mockResolvedValue(3200);
    expect(await calls(() => onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) }))).toBe(2);
    balance.mockResolvedValue(2500);
    expect(await calls(() => streams[0].say(transfer({ kind: 'outgoing', id: 't2', status: PENDING })))).toBe(2);
    claim.resolve();
    await wallets.idle();
  });

  describe('the quick comparison', () => {
    /** Reconnects a stream that lasted while the sync of the connect takes its time (`claim`). */
    async function reconnected(
      answer: { waiting: WaitingTransfers; sats: number | Promise<number>; recent?: RecentTransfer[] },
      options: Parameters<typeof setup>[0] = {},
    ) {
      const context = await followed(options);
      if (answer.recent) {
        context.store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
        context.recent.mockResolvedValueOnce(answer.recent);
      }
      const claim = deferred();
      context.sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      context.clock.now += 60_000;
      context.streams[0].end();
      await flush();
      context.waits.mockResolvedValue(answer.waiting);
      context.balance.mockImplementation(async () => answer.sats);
      context.streams[1].say({ kind: 'connected' });
      return { ...context, claim };
    }

    it('shows what waits since the stream was away before the sync of the connect ends', async () => {
      const { wallets, store, claim } = await reconnected({
        waiting: waiting({ t1: 333 }),
        // More than the last sync stored: another wallet with the same seed received and claimed 100.
        sats: 2600,
      });
      await flush();
      expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 333 }]]);
      // The transfer still waited after the balance was answered, so its sats are not in it.
      expect(store.raiseBalance.mock.calls).toEqual([[A, 2600]]);
      expect(store.setWalletState).not.toHaveBeenCalled();
      claim.resolve();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenCalledTimes(1);
    });

    // Regression: a comparison showed a transfer as waiting next to a balance that held its sats already.
    it('never shows a transfer as waiting next to a balance that holds it', async () => {
      const { wallets, store, waits, claim } = await reconnected({ waiting: waiting({ t1: 333 }), sats: 2833 });
      // It was claimed between the two answers of the first questions; from now on it waits no longer.
      waits.mockResolvedValue(waiting());
      await flush();
      expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 333 }]]);
      expect(store.raiseBalance).not.toHaveBeenCalled();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 2833]]);
      claim.resolve();
      await wallets.idle();
    });

    it('shows what waits also when the balance next to it is not answered', async () => {
      const context = await reconnected({ waiting: waiting({ t1: 333 }), sats: 2500 });
      const { wallets, store, waits, balance, claim, log } = context;
      // The first questions are put; this is the one for the balance after the answer about what waits.
      balance.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      await flush();
      expect(waits).toHaveBeenCalledTimes(1);
      expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 333 }]]);
      expect(store.raiseBalance).not.toHaveBeenCalled();
      expect(log.messages('warn')).toContain('spark operators did not answer');
      claim.resolve();
      await wallets.idle();
    });

    // What the order of the questions decides (`LiveWallet.incoming`, `since`).
    it.each<[string, WaitingTransfers, WaitingTransfers, unknown[][]]>([
      ['takes away no transfer a later answer named', waiting(), waiting({ w1: 205 }), [[A, { count: 1, sats: 205 }]]],
      ['brings back no transfer a later answer no longer named', waiting({ w1: 205 }), waiting(), [[A, null]]],
    ])('%s with the older answer of two', async (_label, older, later, stored) => {
      const { wallets, store, sdk, waits } = await followed();
      const synced = holdSync(sdk);
      const late = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => late.promise).mockResolvedValue(later);
      running(store);
      await wallets.requests();
      await flush();
      running(store, 'f2');
      await wallets.requests();
      await flush();
      expect(store.setIncoming.mock.calls).toEqual(stored);
      late.resolve(older);
      await flush();
      expect(store.setIncoming.mock.calls).toEqual(stored);
      synced();
      await wallets.idle();
    });

    it('stores nothing of an answer that comes after the wallet closed', async () => {
      const { wallets, store, sdk, waits } = await followed();
      const synced = holdSync(sdk);
      const late = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => late.promise);
      running(store);
      await wallets.requests();
      await flush();
      store.liveSessions.mockResolvedValue([]);
      await wallets.reconcile();
      late.resolve(waiting({ w1: 205 }));
      await flush();
      synced();
      await wallets.idle();
      expect(store.setIncoming).not.toHaveBeenCalled();
      expect(store.raiseBalance).not.toHaveBeenCalled();
    });

    it.each<[string, number, unknown[][]]>([
      ['removes a waiting transfer that went back to its sender', RETURNED, [[A, null]]],
      ['keeps one that was claimed until the balance holds it', COMPLETED, []],
    ])('%s', async (_label, status, stored) => {
      const { wallets, store, sdk, streams, recent } = await followed();
      const synced = holdSync(sdk);
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      streams[0].say(transfer());
      await flush();
      const before = store.setIncoming.mock.calls.length;
      recent.mockResolvedValue([moved({ sent: false, sats: 700, status })]);
      running(store);
      await wallets.requests();
      await flush();
      expect(store.setClaimed).not.toHaveBeenCalled();
      // The first of them only stores again what waits.
      expect(store.setIncoming.mock.calls.slice(before + 1)).toEqual(stored);
      synced();
      await wallets.idle();
    });

    // Regression: a transfer missing from the last ones counted as returned, also when nobody had answered. A claimed
    // one was no longer waiting before its sats were in the balance.
    it.each<[string, RecentTransfer[] | undefined, RecentTransfer[] | undefined, boolean]>([
      ['is missing from the last transfers, and unknown by its id', [], [], false],
      ['is missing from the last transfers, and nobody answers by its id', [], undefined, false],
      ['is not answered, nor by its id', undefined, undefined, false],
      ['is not answered, and claimed by its id', undefined, [moved({ sent: false, sats: 700 })], false],
      ['is missing from the last ones, and returned by its id', [], [moved({ sent: false, status: RETURNED })], true],
      ['is not answered, and returned by its id', undefined, [moved({ sent: false, status: RETURNED })], true],
    ])('takes a waiting transfer away only on its own word: it %s', async (_what, last, byId, removed) => {
      const { wallets, store, sdk, streams, recent, named, log, clock } = await followed();
      const synced = holdSync(sdk);
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      streams[0].say(transfer());
      await flush();
      const failed = () => Promise.reject(new ClaimLeavesError('grpc-14'));
      recent.mockImplementationOnce(last ? async () => last : failed);
      named.mockImplementationOnce(byId ? async () => byId : failed);
      running(store);
      await wallets.requests();
      await flush();
      expect(named.mock.calls).toEqual([[ID_A, ['t1'], expect.any(AbortSignal)]]);
      // The balance does not hold it: it is shown as waiting until the operators say of it that it went back.
      expect(store.setClaimed).not.toHaveBeenCalled();
      expect(shown(store).at(-1)).toEqual([2500, removed ? 0 : 700]);
      expect(shown(store).filter(([, incoming]) => incoming === 0)).toHaveLength(removed ? 1 : 0);
      synced();
      await wallets.idle();
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      // One that went back was not claimed.
      expect(gaps(log)).toEqual(removed ? [] : [{ account: A, found: 'claim', count: 1 }]);
    });

    it.each<[string, number, number]>([
      ['the payments explain to the sat', 2600, 2100],
      ['holds more than they explain', 2605, 2105],
    ])('stores a claim and a payment that left with one balance that %s', async (_label, sats, next) => {
      const { wallets, store, sdk, streams, balance } = await followed();
      const synced = holdSync(sdk);
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      streams[0].say(transfer());
      balance.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      streams[0].say(transfer({ kind: 'outgoing', id: 'o1', sats: 600, status: PENDING }));
      await flush();
      balance.mockResolvedValue(sats);
      running(store);
      await wallets.requests();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, sats]]);
      // Each of them counts once for what happens next.
      balance.mockResolvedValue(next);
      streams[0].say(transfer({ kind: 'outgoing', id: 'o2', sats: 500, status: PENDING }));
      await flush();
      expect(store.setBalance.mock.calls).toEqual([[A, next]]);
      synced();
      await wallets.idle();
    });

    it('shows a higher balance at once, over that of a sync that read before it', async () => {
      const balanceOrPaymentsChanged = jest.fn();
      const answer = deferred<number>();
      const { wallets, store, sdk, clock, claim } = await reconnected(
        { waiting: { ids: [], more: false }, sats: answer.promise },
        { balanceOrPaymentsChanged },
      );
      await flush();
      balanceOrPaymentsChanged.mockClear();
      store.raiseBalance.mockResolvedValueOnce(true);
      clock.now += 10;
      answer.resolve(3000);
      await flush();
      expect(store.raiseBalance.mock.calls).toEqual([[A, 3000]]);
      expect(balanceOrPaymentsChanged).toHaveBeenCalledTimes(1);
      clock.now += 10;
      claim.resolve();
      await wallets.idle();
      expect(store.setWalletState.mock.calls[0]).toEqual([A, { status: 'ready', incoming: null }]);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    // Regression: leaves are away for a moment while a swap runs, here or in another wallet with the same seed. The lower
    // balance was stored, and the wallet kept it out of its own state.
    it('leaves a lower balance, as a swap makes it for a moment, to the sync', async () => {
      const balanceOrPaymentsChanged = jest.fn();
      const { wallets, store, streams, balance, claim } = await reconnected(
        { waiting: { ids: [], more: false }, sats: 1400 },
        { balanceOrPaymentsChanged },
      );
      balanceOrPaymentsChanged.mockClear();
      await flush();
      // The store takes only a higher one (`raiseBalance`, checked in test/spark/spark-live-events.db-spec.ts).
      expect(store.raiseBalance.mock.calls).toEqual([[A, 1400]]);
      expect(store.setBalance).not.toHaveBeenCalled();
      expect(balanceOrPaymentsChanged).not.toHaveBeenCalled();
      // What an event stores next is measured by the balance before the swap.
      balance.mockResolvedValue(1300);
      streams[1].say(transfer({ kind: 'outgoing', sats: 100, status: PENDING }));
      await flush();
      expect(store.setBalance).not.toHaveBeenCalled();
      claim.resolve();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
    });

    describe('what left while the stream was away', () => {
      const nothing: WaitingTransfers = { ids: [], more: false };
      // Regression: only the sync of the connect showed such a payment, after six to eight seconds.
      it('shows the payment and the balance after it at once', async () => {
        const balanceOrPaymentsChanged = jest.fn();
        const { wallets, store, recent, streams, balance, claim } = await reconnected(
          {
            waiting: nothing,
            // 2500 - 600 for the payment, + 100 another wallet with the same seed received and claimed.
            sats: 2000,
            recent: [moved(), moved({ id: 'r1', sent: false, sats: 100 }), moved({ id: 'old', sats: 50 })],
          },
          { balanceOrPaymentsChanged },
        );
        store.paymentStatuses.mockResolvedValue(new Map([['old', 'completed']]));
        balanceOrPaymentsChanged.mockClear();
        await flush();
        expect(recent.mock.calls.map((call) => call[1])).toEqual([NOW - RECENT_MARGIN_MS]);
        expect(store.announcePayment.mock.calls).toEqual([
          [A, { id: 't1', method: 'spark', status: 'completed', totalSats: 600, paidAt: new Date(NOW - 1000) }],
        ]);
        expect(store.setBalance.mock.calls).toEqual([[A, 2000]]);
        expect(store.raiseBalance).not.toHaveBeenCalled();
        expect(store.setWalletState).not.toHaveBeenCalled();
        expect(balanceOrPaymentsChanged).toHaveBeenCalledTimes(2);
        // What happens next is measured by that balance.
        balance.mockResolvedValue(1900);
        streams[1].say(transfer({ kind: 'outgoing', id: 't2', sats: 100, status: PENDING }));
        await flush();
        expect(store.setBalance).toHaveBeenLastCalledWith(A, 1900);
        claim.resolve();
        await wallets.idle();
      });

      it('shows it also while a transfer waits, whose sats are not in that balance', async () => {
        const { wallets, store, claim } = await reconnected({
          waiting: { ids: ['w1'], sats: new Map([['w1', 205]]), more: false },
          sats: 1900,
          recent: [moved(), moved({ id: 'w1', sent: false, sats: 205, status: CLAIMABLE })],
        });
        await flush();
        expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 205 }]]);
        expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
        claim.resolve();
        await wallets.idle();
      });

      it('leaves a balance the payments do not explain to the sync, and shows the payments all the same', async () => {
        const { wallets, store, streams, balance, claim } = await reconnected({
          waiting: nothing,
          // Leaves are away in a swap besides.
          sats: 1800,
          recent: [moved()],
        });
        await flush();
        expect(store.announcePayment).toHaveBeenCalledTimes(1);
        expect(store.setBalance).not.toHaveBeenCalled();
        expect(store.raiseBalance.mock.calls).toEqual([[A, 1800]]);
        // 2500 - 600 - 100: the payment found counts for the balance after the next event.
        balance.mockResolvedValue(1800);
        streams[1].say(transfer({ kind: 'outgoing', id: 't2', sats: 100, status: PENDING }));
        await flush();
        expect(store.setBalance.mock.calls).toEqual([[A, 1800]]);
        claim.resolve();
        await wallets.idle();
      });

      // Seen in a real run: the stream named the payment as the network broke, and the question about the balance failed.
      it.each<[string, number, number, unknown[][]]>([
        ['stores the balance after a payment whose event came without one', COMPLETED, 1900, [[A, 1900]]],
        ['counts no payment that came back meanwhile', RETURNED, 2500, []],
      ])('%s', async (_label, outcome, sats, balances) => {
        const { wallets, store, sdk, streams, balance, recent, clock } = await followed();
        store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
        const claim = deferred();
        sdk.syncWallet.mockImplementationOnce(async () => {
          await claim.promise;
          return {};
        });
        balance.mockRejectedValue(new ClaimLeavesError('unreachable'));
        streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
        streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: outcome }));
        await flush();
        store.paymentStatuses.mockResolvedValue(new Map([['t1', 'completed']]));
        recent.mockResolvedValueOnce([moved({ status: outcome })]);
        balance.mockResolvedValue(sats);
        clock.now += 60_000;
        streams[0].end();
        await flush();
        streams[1].say({ kind: 'connected' });
        await flush();
        expect(store.setBalance.mock.calls).toEqual(balances);
        claim.resolve();
        await wallets.idle();
      });

      // Seen in a real run: a sync that began before the break ended after the connect. The SDK had named the payment in
      // it, but its balance was the one before.
      it('stores the balance also when an older sync that knows the payment, not its balance, ends before the answer', async () => {
        const { wallets, store, sdk, streams, balance, recent, clock } = await followed();
        store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
        const older = deferred();
        const next = deferred();
        for (const sync of [older, next]) {
          sdk.syncWallet.mockImplementationOnce(async () => {
            await sync.promise;
            return {};
          });
        }
        await wallets.syncAll();
        await flush();
        clock.now += 60_000;
        streams[0].end();
        await flush();
        const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
        onEvent({
          type: 'paymentSucceeded',
          payment: payment({ id: 't1', paymentType: 'send', method: 'spark', amount: 590n, fees: 10n }),
        });
        await flush();
        store.paymentStatuses.mockResolvedValue(new Map([['t1', 'completed']]));
        const answer = deferred<number>();
        balance.mockImplementationOnce(() => answer.promise);
        recent.mockResolvedValueOnce([moved()]);
        streams[1].say({ kind: 'connected' });
        older.resolve();
        await flush();
        expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 2500 }]]);
        // That sync read its balance after the question was put: the balance is asked for again, and that answer stored.
        balance.mockResolvedValue(1900);
        answer.resolve(1900);
        await flush();
        expect(balance).toHaveBeenCalledTimes(2);
        expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
        expect(store.announcePayment).not.toHaveBeenCalled();
        next.resolve();
        await wallets.idle();
      });

      it('counts no payment twice, and none the SDK names that was stored before or is no payment in sats', async () => {
        const { wallets, store, sdk, streams, balance, recent } = await followed();
        const claim = deferred();
        sdk.syncWallet.mockImplementationOnce(async () => {
          await claim.promise;
          return {};
        });
        balance.mockResolvedValue(1900);
        streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: COMPLETED }));
        await flush();
        const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
        const sent = { paymentType: 'send' as const, method: 'spark' as const, amount: 600n };
        onEvent({ type: 'paymentSucceeded', payment: payment({ ...sent, id: 't1' }) });
        onEvent({ type: 'paymentSucceeded', payment: payment({ ...sent, id: 'token', method: 'token' }) });
        await flush();
        store.paymentStatuses.mockResolvedValue(
          new Map([
            ['t1', 'completed'],
            ['old', 'completed'],
          ]),
        );
        onEvent({ type: 'paymentSucceeded', payment: payment({ ...sent, id: 'old' }) });
        await flush();
        // The next answer is lower by the sats of one of them: leaves are away in a swap.
        store.lastSync.mockResolvedValue({ balanceSats: 1900, syncedAt: NOW });
        recent.mockResolvedValueOnce([moved()]);
        balance.mockResolvedValue(1300);
        running(store);
        await wallets.requests();
        await flush();
        expect(store.raiseBalance.mock.calls).toEqual([[A, 1300]]);
        expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
        claim.resolve();
        await wallets.idle();
      });

      it('does not list a transfer as waiting that was claimed since the question', async () => {
        const { wallets, store, claim } = await reconnected({
          waiting: { ids: ['w1', 'w2'], sats: new Map([['w2', 40]]), claimable: new Set(['w2']), more: false },
          sats: 2500,
        });
        store.finalPaymentIds.mockResolvedValue(new Set(['w1']));
        await flush();
        expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 40 }]]);
        claim.resolve();
        await wallets.idle();
      });

      it('stores the outcome of a payment that was pending, a failed one without its sats, and lists no on-chain payment', async () => {
        const { wallets, store, claim } = await reconnected({
          waiting: nothing,
          sats: 2430,
          recent: [
            moved({ id: 'p1', type: 0 }),
            moved({ id: 'p2', type: 0, status: PENDING }),
            moved({ id: 'f1', type: 0, status: RETURNED }),
            moved({ id: 'exit', type: 1, sats: 70 }),
          ],
        });
        store.paymentStatuses.mockResolvedValue(
          new Map([
            ['p1', 'pending'],
            ['p2', 'pending'],
          ]),
        );
        await flush();
        expect(store.announcePayment.mock.calls.map(([, { id, status }]) => [id, status])).toEqual([
          ['p1', 'completed'],
          ['f1', 'failed'],
        ]);
        expect(store.setBalance.mock.calls).toEqual([[A, 2430]]);
        claim.resolve();
        await wallets.idle();
      });

      // Regression: the connect took a comparison of the open that was less than two seconds old for its own, so what
      // left in between showed only with the sync.
      it.each([
        ['at once', 1],
        ['late', 10_000],
      ])('shows what left between the open and a stream that connects %s, before the first sync', async (_when, ms) => {
        const streams: ((event: OperatorEvent) => void)[] = [];
        const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
        // It left after the comparison of the open and before the stream was there.
        const balance = jest.fn(async () => 1900).mockResolvedValueOnce(2500);
        const recent = jest.fn(async () => [moved()]).mockResolvedValueOnce([]);
        const { wallets, store, sdks, clock } = setup({
          events: { follow, balance, waiting: async () => nothing, recent },
        });
        store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
        const sdk = sdks.get(ID_A) as FakeSdk;
        const first = deferred();
        sdk.syncWallet.mockImplementationOnce(async () => {
          await first.promise;
          return {};
        });
        await wallets.reconcile();
        await flush();
        expect(recent).toHaveBeenCalledTimes(1);
        expect(store.setBalance).not.toHaveBeenCalled();
        clock.now += ms;
        streams[0]({ kind: 'connected' });
        await flush();
        expect(store.announcePayment.mock.calls.map(([, { id }]) => id)).toEqual(['t1']);
        expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
        store.setWalletState.mockClear();
        first.resolve();
        await flush();
        // The first sync began before that payment left and does not store its older balance.
        expect(store.setWalletState.mock.calls[0]).toEqual([A, { status: 'ready', incoming: null }]);
        clock.now += 1000;
        await wallets.idle();
        expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      });
    });

    it('raises the stored balance also before the first sync of the open, which then stores its own', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const waiting = async (): Promise<WaitingTransfers> => ({ ids: [], more: false });
      const { wallets, store, sdks } = setup({
        events: { follow, balance: async () => 3000, waiting, recent: async () => [] },
      });
      const first = deferred();
      (sdks.get(ID_A) as FakeSdk).syncWallet.mockImplementationOnce(async () => {
        await first.promise;
        return {};
      });
      store.raiseClaimed.mockResolvedValueOnce(true);
      await wallets.reconcile();
      await flush();
      // At once, before the stream is there; with what waits now, in place of what an earlier open left.
      expect(store.raiseClaimed.mock.calls).toEqual([[A, null, 3000]]);
      streams[0]({ kind: 'connected' });
      await flush();
      first.resolve();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
    });

    // Regression: a transfer that arrived between the comparison of the open and the first connect showed with the sync.
    it.each([true, false])('shows at the first connect what arrived since the open (answered: %s)', async (answers) => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const waiting = jest.fn(async (): Promise<WaitingTransfers> => ({ ids: [], more: false }));
      const { wallets, store, sdks, clock, log } = setup({
        events: { follow, balance: async () => 2500, waiting, recent: async () => [] },
      });
      const claim = deferred();
      (sdks.get(ID_A) as FakeSdk).syncWallet.mockImplementation(async () => {
        await claim.promise;
        return {};
      });
      await wallets.reconcile();
      await flush();
      store.setIncoming.mockClear();
      clock.now += 1000;
      const answer = deferred<WaitingTransfers>();
      waiting.mockImplementationOnce(() => answer.promise);
      streams[0]({ kind: 'connected' });
      await flush();
      // Named by the stream after the question, so the answer lacks it: it stays. Its own question says that it waits.
      const arrived = { ids: ['t1'], sats: new Map([['t1', 700]]), claimable: new Set(['t1']), more: false };
      waiting.mockResolvedValueOnce(arrived);
      streams[0](transfer());
      await flush();
      expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 700 }]]);
      // The second one was claimed since the question.
      store.finalPaymentIds.mockResolvedValue(new Set(['w2']));
      const sats = new Map([
        ['w1', 205],
        ['w2', 40],
      ]);
      waiting.mockResolvedValue({ ids: ['t1', 'w1', 'w2'], sats, claimable: new Set(['t1', 'w1']), more: false });
      if (answers) {
        answer.resolve({ ids: ['w1', 'w2'], sats, claimable: new Set(['w1', 'w2']), more: false });
      } else {
        answer.reject(new ClaimLeavesError('grpc-14'));
      }
      await flush();
      expect(store.setIncoming.mock.calls.slice(1)).toEqual(answers ? [[A, { count: 2, sats: 905 }]] : []);
      expect(log.messages('warn')).toEqual(answers ? [] : ['spark operators did not answer']);
      claim.resolve();
      await wallets.idle();
    });

    // Regression: the older answer was higher than the balance the later comparison had stored, and raised it again.
    // The balance questions of a wallet are put one after another, so the later comparison reads and stores last.
    it('stores the lower balance of a later comparison after the higher one of an older comparison', async () => {
      const { wallets, store, sdk, balance, recent } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      const late = deferred<number>();
      balance.mockImplementationOnce(() => late.promise).mockResolvedValue(1900);
      recent.mockResolvedValueOnce([]).mockResolvedValueOnce([moved()]);
      store.raiseBalance.mockResolvedValue(true);
      running(store);
      await wallets.requests();
      await flush();
      running(store, 'f2');
      await wallets.requests();
      await flush();
      // The later question waits for the answer to the older one.
      expect(balance).toHaveBeenCalledTimes(1);
      expect(store.setBalance).not.toHaveBeenCalled();
      late.resolve(2500);
      await flush();
      expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
      const raises = store.raiseBalance.mock.invocationCallOrder;
      expect(raises.every((at) => at < store.setBalance.mock.invocationCallOrder[0])).toBe(true);
      claim.resolve();
      await wallets.idle();
    });

    // Regression: without the last transfers what waits and the balance were dropped too, and showed only with the sync.
    it.each(['grpc-14', 'unknown'])('stores the rest when the last transfers are not known (%s)', async (code) => {
      const { wallets, store, sdk, balance, waits, recent, log } = await followed();
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      const fail = () => {
        if (code === 'unknown') {
          store.lastSync.mockRejectedValueOnce(new Error('db down'));
        } else {
          recent.mockRejectedValueOnce(new ClaimLeavesError(code));
        }
      };
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      waits.mockResolvedValue(waiting({ w1: 205 }));
      fail();
      running(store);
      await wallets.requests();
      await flush();
      expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 205 }]]);
      balance.mockResolvedValue(3000);
      fail();
      running(store, 'f2');
      await wallets.requests();
      await flush();
      expect(store.raiseBalance).toHaveBeenLastCalledWith(A, 3000);
      expect(store.setBalance).not.toHaveBeenCalled();
      const line = { message: 'spark recent transfers not known', fields: { account: A, code } };
      expect(log.entries.filter(({ message }) => message === line.message)).toEqual([
        expect.objectContaining(line),
        expect.objectContaining(line),
      ]);
      claim.resolve();
      await wallets.idle();
    });

    // Regression: the comparison starts the count of what left anew, so the older answer was no longer too low or too
    // high for it, and was written last.
    it.each<[string, RecentTransfer[], number, number]>([
      ['a lower balance', [moved({ status: PENDING })], 1900, 2500],
      ['a higher balance', [], 3000, 1900],
    ])('does not store an answer asked for before it over %s it stored', async (_label, transfers, sats, older) => {
      const { wallets, store, sdk, streams, balance, recent, clock } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.paymentStatuses.mockResolvedValue(new Map([['t1', 'pending']]));
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      const late = deferred<number>();
      balance.mockImplementationOnce(() => late.promise);
      streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
      clock.now += 10;
      balance.mockResolvedValue(sats);
      recent.mockResolvedValue(transfers);
      store.raiseBalance.mockResolvedValue(true);
      running(store);
      await wallets.requests();
      await flush();
      const stored = () => [...store.setBalance.mock.calls, ...store.raiseBalance.mock.calls];
      // The question of the comparison waits for the answer to the one before it, and is read and stored after it.
      expect(stored()).toEqual([]);
      late.resolve(older);
      await flush();
      const order = [...store.setBalance.mock.invocationCallOrder, ...store.raiseBalance.mock.invocationCallOrder];
      expect(stored()[order.indexOf(Math.max(...order))]).toEqual([A, sats]);
      claim.resolve();
      await wallets.idle();
    });

    // Regression: two balance questions were open at once, and the number of a question did not say which was read later.
    it('asks for the balance after the next payment only once that after the one before is answered', async () => {
      const { wallets, store, streams, balance } = await followed();
      const late = deferred<number>();
      balance.mockImplementationOnce(() => late.promise);
      streams[0].say(transfer({ kind: 'outgoing', sats: 600, status: PENDING }));
      balance.mockResolvedValue(1800);
      streams[0].say(transfer({ kind: 'outgoing', id: 't2', sats: 100, status: PENDING }));
      await flush();
      expect(balance).toHaveBeenCalledTimes(1);
      expect(store.setBalance).not.toHaveBeenCalled();
      late.resolve(1900);
      await wallets.idle();
      expect(store.setBalance.mock.calls).toEqual([
        [A, 1900],
        [A, 1800],
      ]);
    });

    it('stores no balance when a payment left meanwhile, and nothing when a sync ended meanwhile or nobody answers', async () => {
      const { wallets, store, streams, balance, waits, clock, sdk } = await followed();
      running(store);
      const answer = deferred<number>();
      balance.mockImplementationOnce(() => answer.promise);
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      await wallets.requests();
      await flush();
      clock.now += 10;
      balance.mockResolvedValueOnce(2400);
      streams[0].say(transfer({ kind: 'outgoing', sats: 100, status: PENDING }));
      await flush();
      // The balance after the payment is asked for once the open question is answered, and stored after it.
      expect(store.setBalance).not.toHaveBeenCalled();
      answer.resolve(2500);
      await flush();
      expect(store.setBalance.mock.calls).toEqual([[A, 2400]]);
      expect(store.setIncoming.mock.calls).toEqual([[A, null]]);
      expect(store.raiseBalance).not.toHaveBeenCalled();
      claim.resolve();
      await wallets.idle();

      store.setIncoming.mockClear();
      running(store, 'f2');
      const late = deferred<number>();
      balance.mockImplementationOnce(() => late.promise);
      clock.now += 10;
      await wallets.requests();
      await flush();
      expect(store.endRefresh).toHaveBeenLastCalledWith('f2', null);
      late.resolve(1);
      await wallets.idle();
      running(store, 'f3');
      waits.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      await wallets.requests();
      await wallets.idle();
      // What waits was stored as soon as it was answered, before the sync ended; nothing after it.
      expect(store.setIncoming.mock.calls).toEqual([[A, null]]);
      expect(store.raiseBalance).not.toHaveBeenCalled();
      expect(store.endRefresh).toHaveBeenLastCalledWith('f3', null);
    });
  });

  describe('the end of a claim of this service, which its own call to the operators tells (claim-calls.ts)', () => {
    /** Transfers of 700 (`t1`) and, with `both`, 40 sats (`t2`) wait, and the sync that claims them runs. */
    async function claiming(both = false) {
      const context = await followed();
      const synced = holdSync(context.sdk);
      context.streams[0].say(transfer());
      if (both) {
        context.streams[0].say(transfer({ id: 't2', sats: 40 }));
      }
      await flush();
      // The questions of their arrival are not counted below.
      context.waits.mockClear();
      return { ...context, synced };
    }

    it('stores the claimed balance once the call has ended, before the sync ends', async () => {
      const { wallets, store, balance, waits, claimCall, synced } = await claiming();
      const ended = claimCall();
      balance.mockResolvedValue(3200);
      await flush();
      expect(balance).not.toHaveBeenCalled();
      ended();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(store.setWalletState).not.toHaveBeenCalled();
      expect([waits.mock.calls.length, balance.mock.calls.length]).toEqual([1, 1]);
      synced();
      await wallets.idle();
    });

    // Regression: the second of two claims ended before the balance after the first was answered, so that balance held
    // both; the second was added on top of it once more, and the wallet showed 3280 instead of 3240 sats.
    it('counts no claim twice when the next one ends before the balance is answered', async () => {
      const { wallets, store, sdk, balance, waits, claimCall, synced } = await claiming(true);
      waits.mockResolvedValueOnce(waiting({ t2: 40 }));
      balance.mockResolvedValue(3240);
      // The second call ends while the questions of the first are open.
      claimCall()();
      claimCall()();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3240]]);
      // The SDK names both a moment later.
      const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
      onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
      onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't2' }) });
      await flush();
      expect(store.setClaimed).toHaveBeenCalledTimes(1);
      expect(store.setBalance).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
    });

    it('stores the first of two claims on its own while the second still waits', async () => {
      const { wallets, store, balance, waits, claimCall, synced } = await claiming(true);
      waits.mockResolvedValue(waiting({ t2: 40 }));
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      waits.mockResolvedValue(waiting());
      balance.mockResolvedValue(3240);
      claimCall()();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([
        [A, { count: 1, sats: 40 }, 3200],
        [A, null, 3240],
      ]);
      synced();
      await wallets.idle();
    });

    it('stores a balance that holds more than the claim explains, with what waited after it', async () => {
      const { wallets, store, balance, waits, claimCall, synced } = await claiming(true);
      // 5 sats another wallet with the same seed received; `t2` still waits when the balance was answered.
      waits.mockResolvedValue(waiting({ t2: 40 }));
      balance.mockResolvedValue(3205);
      claimCall()();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, { count: 1, sats: 40 }, 3205]]);
      // The balance first and what waits after it: one question each.
      expect([waits.mock.calls.length, balance.mock.calls.length]).toEqual([2, 1]);
      synced();
      await wallets.idle();
    });

    // Regression: what waits and the balance were asked for at once, and a balance that was to the sat what the claim
    // makes of it was stored with that claim alone. A second claim and a payment of the same sats that nobody had named
    // cancel each other: the second transfer showed as waiting beside a balance that held it.
    it('does not take a balance for the one after the claim because the sum fits', async () => {
      const { wallets, store, sdk, balance, waits, claimCall, synced } = await claiming(true);
      // `t2` waits when the call ends and is claimed elsewhere before the balance is read: 2500 + 700 + 40 - 40.
      waits.mockResolvedValueOnce(waiting({ t2: 40 }));
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      expect(shown(store).filter(([balanceSats, waitingSats]) => balanceSats === 3200 && waitingSats > 0)).toEqual([]);
      store.finalPaymentIds.mockResolvedValue(new Set(['t1', 't2']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      synced();
      await wallets.idle();
      expect(shown(store).filter(([balanceSats, waitingSats]) => balanceSats === 3200 && waitingSats > 0)).toEqual([]);
      expect(shown(store).at(-1)).toEqual([3200, 0]);
    });

    it('leaves a transfer that still waits, a balance that lacks it and an unanswered question to the next one', async () => {
      const { wallets, store, balance, waits, claimCall, synced } = await claiming();
      waits.mockResolvedValue(waiting({ t1: 700 }));
      claimCall()();
      await flush();
      expect(waits).toHaveBeenCalledTimes(2);
      waits.mockResolvedValue(waiting());
      claimCall()();
      await flush();
      waits.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      claimCall()();
      await flush();
      expect(store.setClaimed).not.toHaveBeenCalled();
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      synced();
      await wallets.idle();
    });

    it('asks nothing for a call of a wallet that is not open, was closed meanwhile, or for which nothing waits', async () => {
      const { wallets, store, balance, claimCall, unfollowed, synced } = await claiming();
      claimCall(ID_B)();
      const ended = claimCall();
      store.liveSessions.mockResolvedValue([]);
      await wallets.reconcile();
      ended();
      await flush();
      expect(balance).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
      wallets.stopChecks();
      expect(unfollowed).toHaveBeenCalledTimes(1);

      const idle = await followed();
      idle.claimCall()();
      await flush();
      expect(idle.balance).not.toHaveBeenCalled();
    });

    it('stores no balance while the operators name only a part of what waits, or claims come between again and again', async () => {
      const { wallets, store, sdk, streams, balance, waits, synced } = await claiming();
      const more = Array.from({ length: MAX_BALANCE_ROUNDS + 1 }, (_, index) => `m${index}`);
      more.forEach((id) => streams[0].say(transfer({ id, sats: 1 })));
      await flush();
      balance.mockResolvedValue(9000);
      const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
      const named = () => onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
      waits.mockResolvedValueOnce({ ids: [], more: true });
      named();
      await flush();
      expect(balance).toHaveBeenCalledTimes(1);
      // Each answer names one transfer less than the one before.
      more.forEach((_id, index) =>
        waits.mockResolvedValueOnce(waiting(Object.fromEntries(more.slice(index + 1).map((id) => [id, 1])))),
      );
      named();
      await flush();
      expect(balance).toHaveBeenCalledTimes(1 + MAX_BALANCE_ROUNDS);
      expect(store.setClaimed).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
    });

    it.each(['is never answered', 'fails'])('is told by the event of the SDK when its call %s', async (how) => {
      const { wallets, store, sdk, balance, waits, claimCall, synced } = await claiming();
      const ended = claimCall();
      if (how === 'fails') {
        waits.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
        ended();
      }
      await flush();
      expect(store.setClaimed).not.toHaveBeenCalled();
      balance.mockResolvedValue(3200);
      const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
      onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(store.setWalletState).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
    });

    it.each(['is never answered', 'fails'])(
      'is told by the end of its sync when its call %s and the SDK sends no event',
      async (how) => {
        const { wallets, store, sdk, waits, claimCall, synced } = await claiming();
        const ended = claimCall();
        if (how === 'fails') {
          waits.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
          ended();
        }
        await flush();
        store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
        sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
        synced();
        await wallets.idle();
        expect(store.setClaimed).not.toHaveBeenCalled();
        // Nothing waits any more: the balance replaces it in this one statement.
        expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 3200 }]]);
        expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      },
    );

    it('is told by another sync when the balance after it cannot be stored', async () => {
      const { wallets, store, sdk, balance, synced } = await claiming();
      balance.mockRejectedValue(new ClaimLeavesError('grpc-14'));
      const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
      onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
      await flush();
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      synced();
      await wallets.idle();
      expect(store.setClaimed).not.toHaveBeenCalled();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    // Regression: seen in a real run. Another question was answered before those of the ended call.
    it.each(['while the call runs', 'before its own questions are answered'])(
      'is no gap when another question finds it %s',
      async (when) => {
        const { wallets, store, sdk, balance, waits, claimCall, synced, log, clock } = await claiming();
        await signClaim(sdk);
        const ended = claimCall();
        const late = deferred<WaitingTransfers>();
        balance.mockResolvedValue(3200);
        if (when !== 'while the call runs') {
          waits.mockImplementationOnce(() => late.promise);
          ended();
          await flush();
        }
        running(store);
        await wallets.requests();
        await flush();
        expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
        late.resolve(waiting());
        ended();
        const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
        onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
        store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
        sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
        synced();
        await wallets.idle();
        clock.now += 1000;
        await wallets.syncAll();
        await wallets.idle();
        expect(gaps(log)).toEqual([]);
      },
    );

    // Regression: the wallet closed while the event of the SDK was still on its way, and a false gap was logged.
    it.each([
      ['is no gap when the wallet closes before the SDK tells it', true, []],
      [
        'is one at the close when no call of this service made the claim',
        false,
        [{ account: A, found: 'claim', count: 1 }],
      ],
    ])('%s', async (_label, own, logged) => {
      const { wallets, store, sdk, balance, synced, log } = await claiming();
      if (own) {
        await signClaim(sdk);
      }
      balance.mockResolvedValue(3200);
      running(store);
      await wallets.requests();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      const closed = wallets.closeAll();
      synced();
      await closed;
      expect(gaps(log)).toEqual(logged);
    });

    it.each([
      ['lower', 2500],
      // It holds something else besides.
      ['higher', 3300],
    ])(
      'does not store the %s balance of a sync that does not know the claim, and syncs once more',
      async (_how, sats) => {
        const { wallets, store, sdk, balance, clock, claimCall, synced } = await claiming();
        sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: sats });
        balance.mockResolvedValue(3200);
        clock.now += 500;
        claimCall()();
        await flush();
        synced();
        await wallets.idle();
        expect(store.setWalletState.mock.calls[0]).toEqual([A, { status: 'ready', incoming: null }]);
        expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
        expect(store.setWalletState).toHaveBeenCalledTimes(2);
      },
    );

    it('queues a sync when it ends while none runs', async () => {
      const { wallets, store, sdk, balance, waits, claimCall, synced } = await claiming();
      waits.mockResolvedValue(waiting({ t1: 700 }));
      synced();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      balance.mockResolvedValue(3200);
      waits.mockResolvedValue(waiting());
      claimCall()();
      await flush();
      await wallets.idle();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    it('does not count a claimed transfer as waiting again when its event comes late', async () => {
      const { wallets, store, sdk, streams, waits, balance, claimCall } = await followed();
      const synced = holdSync(sdk);
      waits.mockResolvedValue(waiting({ w1: 40 }));
      running(store);
      await wallets.requests();
      await flush();
      waits.mockResolvedValue(waiting());
      balance.mockResolvedValue(2540);
      claimCall()();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 2540]]);
      store.setIncoming.mockClear();
      streams[0].say(transfer({ id: 'w1', sats: 40 }));
      await flush();
      expect(store.setIncoming).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
    });

    it('keeps the transfer while the balance lacks its sats, and takes the one that also holds what left meanwhile', async () => {
      const { wallets, store, streams, balance, clock, claimCall, synced } = await claiming();
      balance.mockResolvedValue(3199);
      claimCall()();
      await flush();
      expect(store.setClaimed).not.toHaveBeenCalled();
      const answer = deferred<number>();
      balance.mockImplementationOnce(() => answer.promise);
      claimCall()();
      await flush();
      clock.now += 10;
      streams[0].say(transfer({ kind: 'outgoing', id: 't2', sats: 1, status: PENDING }));
      await flush();
      // The question after the payment waits for the answer to the one before it, which holds the transfer; its own
      // answer, read after it, holds both.
      answer.resolve(3200);
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(store.setBalance.mock.calls).toEqual([[A, 3199]]);
      synced();
      await wallets.idle();
    });

    // Regression: before the first sync of an open nobody was asked, so the claim showed only when that sync ended.
    it.each<[string, { balanceSats: number; syncedAt: number } | null, unknown[][]]>([
      [
        'by the stored balance before the first sync of the open',
        { balanceSats: 2500, syncedAt: NOW },
        [[A, null, 3200]],
      ],
      ['not at all while the account has no balance', null, []],
    ])('is measured %s', async (_label, last, stored) => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const balance = jest.fn(async () => 3200).mockResolvedValueOnce(2500);
      const told: ((call: ClaimCall) => void)[] = [];
      const claims: OperatorEventSource['claims'] = (onCall) => {
        told.push(onCall);
        return () => undefined;
      };
      const { wallets, store, sdks } = setup({
        events: { follow, balance, waiting: async () => waiting(), recent: async () => [], claims },
      });
      store.lastSync.mockResolvedValue(last);
      const synced = holdSync(sdks.get(ID_A) as FakeSdk);
      await wallets.reconcile();
      await flush();
      streams[0](transfer());
      await flush();
      told[0]({ identityPublicKey: ID_A, ended: Promise.resolve() });
      await flush();
      expect(store.setClaimed.mock.calls).toEqual(stored);
      expect(store.setWalletState).not.toHaveBeenCalledWith(A, expect.objectContaining({ balanceSats: 2500 }));
      synced();
      await wallets.idle();
    });
  });

  // An open case of the event rule (docs/sync-service.md, "End of a claim"): these tests say what finds it, and when.
  describe('the end of a claim of another wallet with the same seed, which nothing tells', () => {
    /** A transfer of 700 sats waits that the sync did not claim, and then another wallet with the same seed claims it. */
    async function claimedElsewhere() {
      let found = waiting({ t1: 700 });
      const context = await followed({ waiting: async () => found });
      context.waits.mockImplementation(async () => found);
      context.streams[0].say(transfer());
      await context.wallets.idle();
      expect(context.store.setWalletState).toHaveBeenLastCalledWith(
        A,
        expect.objectContaining({ incoming: { count: 1, sats: 700 } }),
      );
      for (const mock of [context.sdk.syncWallet, context.balance, context.waits, ...Object.values(context.store)]) {
        mock.mockClear();
      }
      found = waiting();
      context.clock.now += 3000;
      context.balance.mockResolvedValue(3200);
      context.store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      context.sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      return context;
    }

    it('is asked for by no timer of its own', async () => {
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask', 'Date', 'performance'] });
      try {
        const { wallets, store, sdk, waits, balance } = await claimedElsewhere();
        jest.advanceTimersByTime(60_000);
        await flush();
        await wallets.idle();
        expect([waits, balance, sdk.syncWallet].map((mock) => mock.mock.calls.length)).toEqual([0, 0, 0]);
        expect(store.setClaimed).not.toHaveBeenCalled();
      } finally {
        jest.useRealTimers();
      }
    });

    type Context = Awaited<ReturnType<typeof claimedElsewhere>>;
    const claim = [{ account: A, found: 'claim', count: 1 }];

    it.each<[string, (context: Context) => Promise<void>, unknown[]]>([
      ['the next periodic check, as a gap', ({ wallets }) => wallets.checkIncoming(), claim],
      [
        'a refresh, as a gap',
        async ({ wallets, store }) => {
          running(store);
          await wallets.requests();
        },
        claim,
      ],
      [
        // What happened while the stream was away is no gap.
        'the next connect of the stream',
        async ({ streams, clock }) => {
          clock.now += 60_000;
          streams[0].end();
          await flush();
          streams[1].say({ kind: 'connected' });
        },
        [],
      ],
    ])('is found by %s, before the sync that follows ends', async (_what, touch, logged) => {
      const context = await claimedElsewhere();
      const { wallets, store, sdk, log, clock } = context;
      const synced = holdSync(sdk);
      await touch(context);
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(store.setWalletState).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual(logged);
    });

    // Regression: only the checks and the comparisons logged it. A sync that found it first took the transfer away
    // without a word, and the event of its arrival, which says `completed`, kept its payment from being a gap too.
    it('is found by the sync after another event, as a gap, and only once by the check after it', async () => {
      const { wallets, store, sdk, streams, log, clock } = await claimedElsewhere();
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 't1' })] });
      store.upsertPayments.mockResolvedValueOnce(new Map([['t1', true]]));
      streams[0].say({ kind: 'deposit' });
      await wallets.idle();
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 3200 }]]);
      expect(store.setClaimed).not.toHaveBeenCalled();
      for (let round = 0; round < 2; round++) {
        // A quiet wallet is synced fully only after this time; that sync logs what the one before found.
        clock.now += 60_000;
        await wallets.checkIncoming();
        await wallets.idle();
        await wallets.syncAll();
        await wallets.idle();
      }
      expect(gaps(log)).toEqual(claim);
    });

    it('is one gap when a check finds it, no balance can be stored, and a sync tells it after that', async () => {
      const { wallets, store, sdk, balance, log, clock } = await claimedElsewhere();
      balance.mockRejectedValue(new ClaimLeavesError('grpc-14'));
      // No sync knows its payment yet.
      store.finalPaymentIds.mockResolvedValue(new Set());
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2500 });
      const round = async () => {
        clock.now += 3000;
        await wallets.checkIncoming();
        await wallets.idle();
        await wallets.syncAll();
        await wallets.idle();
      };
      await round();
      await round();
      expect(gaps(log)).toEqual(claim);
      expect(store.setClaimed).not.toHaveBeenCalled();
      // The next sync brings the payment and the balance that holds it.
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 't1' })] });
      store.upsertPayments.mockResolvedValueOnce(new Map([['t1', true]]));
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      await round();
      await round();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 3200 });
      expect(gaps(log)).toEqual(claim);
    });

    it.each([
      ['is a gap also after the device signed a claim of this service that did not take place', true, claim],
      ['is none when the claim of this service is what the sync tells', false, []],
    ])('%s', async (_what, checked, logged) => {
      let found = waiting({ t1: 700 });
      const { wallets, store, sdk, streams, waits, log, clock } = await followed({ waiting: async () => found });
      waits.mockImplementation(async () => found);
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      await signClaim(sdk);
      if (checked) {
        // The sync ends without it, and a check says that it still waits.
        synced();
        await wallets.idle();
        clock.now += 3000;
        await wallets.checkIncoming();
        await wallets.idle();
      }
      found = waiting();
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      synced();
      for (let sync = 0; sync < 2; sync++) {
        await wallets.idle();
        clock.now += 1000;
        streams[0].say({ kind: 'deposit' });
      }
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 3200 });
      expect(gaps(log)).toEqual(logged);
    });

    it('forgets the oldest claims the device signed beyond MAX_ANNOUNCED', async () => {
      const { wallets, store, sdk, streams, log, clock } = await followed();
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      streams[0].say(transfer({ id: 't2' }));
      await flush();
      await signClaim(sdk);
      await signClaim(sdk, 't2');
      for (let index = 1; index < MAX_ANNOUNCED; index++) {
        await signClaim(sdk, `c${index}`);
      }
      store.finalPaymentIds.mockResolvedValue(new Set(['t1', 't2']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3900 });
      synced();
      await wallets.idle();
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual(claim);
    });
  });

  describe('a transfer that still counts as waiting when a sync ends', () => {
    // Regression: the balance of the SDK held the transfer before its list named the payment. It was added to that balance
    // once more, so every later answer of the operators was too low and none was stored until the next sync. And the state
    // showed the transfer as waiting beside the balance that held it, until the next answer.
    it.each(['at once', 'when the SDK names it later'])(
      'is not counted beside a balance that holds it, and is told %s',
      async (when) => {
        const { wallets, store, sdk, streams, balance, waits, clock } = await followed();
        const synced = holdSync(sdk);
        streams[0].say(transfer());
        await flush();
        sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
        balance.mockResolvedValue(3200);
        // Its claim has begun, as far as the operators know.
        waits.mockResolvedValue(when === 'at once' ? waiting() : waiting({ t1: 700 }, []));
        synced();
        await wallets.idle();
        expect(store.setWalletState.mock.calls[0]).toEqual([A, { status: 'ready', balanceSats: 3200 }]);
        if (when !== 'at once') {
          expect(store.setClaimed).not.toHaveBeenCalled();
          clock.now += 10;
          waits.mockResolvedValue(waiting());
          // A second event about it changes nothing of that.
          streams[0].say(transfer({ status: PENDING }));
          streams[0].say(transfer());
          const [{ onEvent }] = sdk.addEventListener.mock.calls[0];
          const next = holdSync(sdk);
          onEvent({ type: 'paymentSucceeded', payment: payment({ id: 't1' }) });
          await flush();
          expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
          next();
          await wallets.idle();
        }
        expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
        expect(shown(store)).toContainEqual([2500, 700]);
        expect(shown(store)).not.toContainEqual([3200, 700]);
      },
    );

    it('has another sync bring its payment when it is told while the sync still ends', async () => {
      const { wallets, store, sdk, streams, balance, waits, clock } = await followed();
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer());
      await wallets.idle();
      clock.now += 10;
      sdk.syncWallet.mockClear();
      running(store);
      const synced = holdSync(sdk);
      const ending = deferred();
      store.endRefresh.mockImplementationOnce(() => ending.promise);
      await wallets.requests();
      await flush();
      // This sync knows the balance with the transfer, and its list does not name the payment.
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      balance.mockResolvedValue(3200);
      waits.mockResolvedValue(waiting());
      synced();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      ending.resolve();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    // Leaves may be away in a swap at the same time, so its sats alone do not say whether such a balance holds it.
    it.each([2505, 2200])(
      'stays shown beside a balance of %i nobody explains when the operators say after it that nobody claims it',
      async (balanceSats) => {
        const { wallets, store, sdk, streams, balance, waits, claimCall } = await followed();
        const synced = holdSync(sdk);
        streams[0].say(transfer());
        await flush();
        sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats });
        balance.mockResolvedValue(balanceSats);
        waits.mockResolvedValue(waiting({ t1: 700 }));
        synced();
        await wallets.idle();
        // Asked for after the balance was read and before it is stored: it never leaves what is shown.
        const incoming = { count: 1, sats: 700 };
        expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats, incoming }]]);
        expect(shown(store)).toEqual([
          [2500, 700],
          [balanceSats, 700],
        ]);
        balance.mockClear();
        balance.mockResolvedValue(balanceSats + 700);
        waits.mockResolvedValue(waiting());
        claimCall()();
        await flush();
        await wallets.idle();
        expect(store.setClaimed.mock.calls).toEqual([[A, null, balanceSats + 700]]);
        // Asked for after the answer that it waits no longer: one question was enough.
        expect(balance).toHaveBeenCalledTimes(1);
      },
    );

    it('is shown again by the next check that says so when nobody answered at once', async () => {
      let found = waiting({ t1: 700 }, []);
      const { wallets, store, sdk, streams, balance, clock } = await followed({ waiting: async () => found });
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2505 });
      balance.mockRejectedValue(new ClaimLeavesError('grpc-14'));
      synced();
      await wallets.idle();
      const check = async () => {
        clock.now += 3000;
        await wallets.checkIncoming();
        await wallets.idle();
        return shown(store).at(-1);
      };
      // The answer does not say that nobody has begun to claim it.
      expect(await check()).toEqual([2505, 0]);
      found = waiting({ t1: 700 });
      expect(await check()).toEqual([2505, 700]);
    });

    /** `t1` waits, and a sync stored 2505 sats, which nobody explains: it is not shown beside them. */
    async function hiddenBeside() {
      const context = await followed();
      const synced = holdSync(context.sdk);
      context.streams[0].say(transfer());
      await flush();
      context.sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2505 });
      context.balance.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      synced();
      await context.wallets.idle();
      expect(shown(context.store).at(-1)).toEqual([2505, 0]);
      context.clock.now += 10;
      return context;
    }

    /**
     * While a sync runs, a refresh asks what waits; the answer (`late`) comes after that sync stored `balanceSats`, which
     * nobody explains, and before the next one ends (`next`).
     */
    async function answeredLate(context: Awaited<ReturnType<typeof followed>>, balanceSats: number) {
      const { wallets, store, sdk, balance, waits, clock } = context;
      const synced = holdSync(sdk);
      await wallets.syncAll();
      await flush();
      clock.now += 10;
      const late = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => late.promise);
      balance.mockResolvedValue(balanceSats);
      running(store);
      await wallets.requests();
      await flush();
      const next = holdSync(sdk);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats });
      synced();
      await flush();
      expect(shown(store).at(-1)).toEqual([balanceSats, 0]);
      return { late, next };
    }

    // Regression: it stayed hidden beside the first of two such balances only. An answer from before the second one, which
    // held it, brought it back beside that balance.
    it('is not shown again by an answer from before the last such balance', async () => {
      const context = await hiddenBeside();
      const { wallets, store, waits } = context;
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      const { late, next } = await answeredLate(context, 3205);
      late.resolve(waiting({ t1: 700 }));
      await flush();
      expect(shown(store)).not.toContainEqual([3205, 700]);
      next();
      await wallets.idle();
      expect(shown(store).at(-1)).toEqual([3205, 0]);
    });

    // Regression: an answer from before such a balance named a transfer nobody knew, and it was shown beside a balance that
    // held it.
    it.each<[string, WaitingTransfers, number]>([
      ['is not shown when the balance holds it', waiting(), 0],
      ['is shown once the operators say that it still waits', waiting({ t1: 700 }), 700],
    ])('that only an answer from before such a balance names %s', async (_what, now, incoming) => {
      const context = await followed();
      const { wallets, store, waits } = context;
      waits.mockResolvedValue(now);
      const { late, next } = await answeredLate(context, 3200);
      late.resolve(waiting({ t1: 700 }));
      await flush();
      expect(shown(store).at(-1)).toEqual([3200, incoming]);
      expect(shown(store).filter(([, sats]) => sats > 0).length > 0).toBe(incoming > 0);
      expect(store.setClaimed.mock.calls).toEqual(incoming > 0 ? [] : [[A, null, 3200]]);
      next();
      await wallets.idle();
    });

    // Regression: an answer put together with the question what waits lacked the claimed sats, and was taken for the
    // balance after the claim, since the balance of the sync might have held them. The balance is asked for only after
    // the answer that the transfer waits no longer.
    it('ends with a balance asked for after its claim, not with one that may be from before it', async () => {
      const { wallets, store, sdk, balance, waits, claimCall } = await hiddenBeside();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3205 });
      const still = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => still.promise);
      balance.mockClear();
      claimCall()();
      await flush();
      expect(balance).not.toHaveBeenCalled();
      balance.mockResolvedValue(3205);
      still.resolve(waiting());
      await flush();
      await wallets.idle();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 3205]]);
    });

    it('is shown beside the first balance of an open that is the stored one', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const { wallets, store, sdks } = setup({
        events: {
          follow,
          balance: async () => 2500,
          waiting: async () => waiting({ t1: 700 }),
          recent: async () => [],
        },
      });
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const synced = holdSync(sdks.get(ID_A) as FakeSdk);
      await wallets.reconcile();
      await flush();
      synced();
      await wallets.idle();
      const incoming = { count: 1, sats: 700 };
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500, incoming });
    });

    // Regression: a transfer that is not shown counts nothing in what the payments explain, so a balance without its sats
    // was stored with its payment and no sync followed.
    it('that is not shown and whose payment a sync lists is followed by another sync, once', async () => {
      const { wallets, store, sdk, streams, waits } = await followed();
      waits.mockRejectedValue(new ClaimLeavesError('grpc-14'));
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      synced();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    // Regression: the first sync of an open had no balance of its own to measure by, so it took the transfer away beside
    // the stored balance, which lacked its sats.
    it('whose payment the first sync of an open lists beside a balance that lacks its sats stays waiting', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const { wallets, store, sdks } = setup({
        events: {
          follow,
          balance: async () => 2500,
          waiting: async () => waiting({ t1: 700 }),
          recent: async () => [],
        },
      });
      const sdk = sdks.get(ID_A) as FakeSdk;
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const synced = holdSync(sdk);
      await wallets.reconcile();
      await flush();
      expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 1, sats: 700 });
      // The SDK lists the payment; its balance is still the one from before the claim.
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      const next = holdSync(sdk);
      synced();
      await flush();
      const incoming = { count: 1, sats: 700 };
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', incoming });
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      next();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 3200 });
    });

    // Regression: before the first sync of an open ended, nothing kept the balance a quick comparison had raised, and
    // that sync, which had read before the claim, stored its lower balance over it.
    it.each<[string, number]>([
      ['read before', 2500],
      ['read after', 3200],
    ])('is not lost again when the first sync of an open %s a quick comparison raised the balance', async (_, read) => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const { wallets, store, sdks } = setup({
        events: { follow, balance: async () => 3200, waiting: async () => waiting(), recent: async () => [] },
      });
      const sdk = sdks.get(ID_A) as FakeSdk;
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.raiseClaimed.mockResolvedValue(true);
      const synced = holdSync(sdk);
      await wallets.reconcile();
      await flush();
      expect(store.raiseClaimed).toHaveBeenCalledWith(A, null, 3200);
      // A sync that reads 2500 read before the claim by another wallet with the same seed.
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: read });
      const next = holdSync(sdk);
      synced();
      await flush();
      const balances = () =>
        store.setWalletState.mock.calls.map(([, state]) => (state as { balanceSats?: number }).balanceSats);
      expect(balances()).not.toContain(2500);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      next();
      await wallets.idle();
      expect(balances()).not.toContain(2500);
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 3200 });
    });

    // Regression: a quick comparison took a transfer whose claim had begun out of what is shown in a statement of its
    // own, and then raised no balance: the stored one did not hold it, and its sats were missing.
    it('whose claim has begun stays shown beside a balance a quick comparison does not raise', async () => {
      const { wallets, store, sdk, streams, balance, waits, clock } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer());
      await wallets.idle();
      expect(shown(store).at(-1)).toEqual([2500, 700]);
      const written = store.setIncoming.mock.calls.length;
      clock.now += 1000;
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      balance.mockResolvedValue(2500);
      const synced = holdSync(sdk);
      running(store);
      await wallets.requests();
      await flush();
      // One statement for both, which changes neither: the balance is not higher.
      expect(store.raiseClaimed.mock.calls).toEqual([[A, null, 2500]]);
      expect(store.setIncoming.mock.calls.slice(written)).not.toContainEqual([A, null]);
      expect(shown(store).at(-1)).toEqual([2500, 700]);
      // It also counts as shown from here on: the next write of what waits names it.
      waits.mockResolvedValue(waiting({ t1: 700, t2: 40 }, ['t2']));
      streams[0].say(transfer({ id: 't2', sats: 40 }));
      await flush();
      expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 2, sats: 740 });
      synced();
      await wallets.idle();
    });

    // Regression: a balance answered before the first sync of an open ended, after a quick comparison had raised the
    // stored one, made that sync forget the raise, and it stored the lower balance it had read before.
    it('is not lost when a balance is answered between a raise and the end of the first sync of an open', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const balance = jest.fn(async () => 3200);
      const { wallets, store, sdks } = setup({
        events: { follow, balance, waiting: async () => waiting(), recent: async () => [] },
      });
      const sdk = sdks.get(ID_A) as FakeSdk;
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.raiseClaimed.mockResolvedValue(true);
      const synced = holdSync(sdk);
      await wallets.reconcile();
      await flush();
      expect(store.raiseClaimed).toHaveBeenCalledWith(A, null, 3200);
      balance.mockResolvedValue(3100);
      streams[0](transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      expect(store.setBalance).toHaveBeenLastCalledWith(A, 3100);
      const next = holdSync(sdk);
      synced();
      await flush();
      const balances = () =>
        store.setWalletState.mock.calls.map(([, state]) => (state as { balanceSats?: number }).balanceSats);
      expect(balances()).not.toContain(2500);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3100 });
      next();
      await wallets.idle();
      expect(balances()).not.toContain(2500);
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 3100 });
    });

    // Regression: a quick comparison put its question while a sync ran. The sync read and stored a lower balance after
    // a payment by another wallet with the same seed, and the answer of the comparison, read before, raised it again.
    it('does not raise the balance of a sync with an answer to a question put before that sync read it', async () => {
      const { wallets, store, sdk, streams, balance, clock } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.raiseBalance.mockResolvedValue(true);
      const synced = holdSync(sdk);
      streams[0].say({ kind: 'deposit' });
      await flush();
      clock.now += 1000;
      const late = deferred<number>();
      balance.mockImplementationOnce(() => late.promise);
      running(store);
      await wallets.requests();
      await flush();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2400 });
      const next = holdSync(sdk);
      synced();
      await flush();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2400 });
      balance.mockResolvedValue(2400);
      late.resolve(2500);
      await flush();
      expect(store.raiseBalance).not.toHaveBeenCalled();
      // The balance is asked for again instead.
      expect(balance).toHaveBeenCalledTimes(2);
      next();
      await wallets.idle();
    });

    // Regression: the statement that stored a claimed balance failed, and the next write of what waits stored it beside
    // the older balance: 2500 sats and 40 waiting, without the 700 that were claimed.
    it('whose claimed balance was not stored is stored with the next write of what waits', async () => {
      const changed = jest.fn();
      const context = await followed({ balanceOrPaymentsChanged: changed });
      const { wallets, store, sdk, streams, balance, claimCall } = context;
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      store.setClaimed.mockRejectedValueOnce(new Error('connection lost'));
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      changed.mockClear();
      streams[0].say(transfer({ id: 't2', sats: 40 }));
      await flush();
      expect(store.setClaimed).toHaveBeenLastCalledWith(A, { count: 1, sats: 40 }, 3200);
      // The balance is stored only now: the portfolio and the history are told.
      expect(changed).toHaveBeenCalledTimes(1);
      expect(store.setIncoming).not.toHaveBeenCalledWith(A, { count: 1, sats: 40 });
      synced();
      await wallets.idle();
    });

    // Regression: the same when a quick comparison comes next: it raised the balance alone, beside the stored transfer.
    it('whose claimed balance was not stored is stored with what waits by the next quick comparison', async () => {
      const { wallets, store, sdk, streams, balance, claimCall, clock } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      store.setClaimed.mockRejectedValueOnce(new Error('connection lost'));
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      clock.now += 1000;
      running(store);
      await wallets.requests();
      await flush();
      // Its answer about what waits stores both, before the balance is compared.
      expect(store.setClaimed.mock.calls).toEqual([
        [A, null, 3200],
        [A, null, 3200],
      ]);
      expect(store.setIncoming).not.toHaveBeenCalledWith(A, null);
      synced();
      await wallets.idle();
    });

    // A statement that raises the balance and fails changes nothing here either: the transfer it would have taken out
    // of what is shown still counts as shown, and the next write stores it with the balance.
    it('whose claim has begun stays shown when the statement that raises the balance fails', async () => {
      const { wallets, store, sdk, streams, balance, waits, clock, log } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer());
      await wallets.idle();
      clock.now += 1000;
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      balance.mockResolvedValue(3200);
      store.raiseClaimed.mockRejectedValueOnce(new Error('connection lost'));
      const synced = holdSync(sdk);
      running(store);
      await wallets.requests();
      await flush();
      expect(store.raiseClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(log.messages('warn')).toContain('spark event not stored');
      waits.mockResolvedValue(waiting({ t1: 700, t2: 40 }, ['t2']));
      streams[0].say(transfer({ id: 't2', sats: 40 }));
      await flush();
      expect(store.setClaimed).toHaveBeenLastCalledWith(A, { count: 2, sats: 740 }, 2500);
      synced();
      await wallets.idle();
    });

    // Before the first sync of an open no balance is known here: after a failed write of what waits, the statement
    // that raises the balance stores what waits with it.
    it('stores what waits with a raised balance after a failed write of it before the first sync of an open', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const { wallets, store, sdks } = setup({
        events: {
          follow,
          balance: async () => 3200,
          waiting: async () => waiting({ t1: 700 }),
          recent: async () => [],
        },
      });
      const sdk = sdks.get(ID_A) as FakeSdk;
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.setIncoming.mockRejectedValueOnce(new Error('connection lost'));
      store.raiseClaimed.mockResolvedValue(true);
      const synced = holdSync(sdk);
      await wallets.reconcile();
      await flush();
      expect(store.raiseClaimed.mock.calls[0]).toEqual([A, { count: 1, sats: 700 }, 3200]);
      expect(store.raiseBalance).not.toHaveBeenCalled();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      synced();
      await wallets.idle();
    });

    // Regression: the same when a sync that stores no balance comes next: it stored that nothing waits beside the older
    // balance, 2500 sats without the 700 that were claimed.
    it('whose claimed balance was not stored is stored by a sync that stores no balance of its own', async () => {
      const { wallets, store, sdk, streams, balance, claimCall, clock } = await followed();
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      clock.now += 10;
      store.setClaimed.mockRejectedValueOnce(new Error('connection lost'));
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      // The sync does not list the payment of the claim yet: it stores no balance.
      const next = holdSync(sdk);
      synced();
      await flush();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready' });
      expect(store.setClaimed).toHaveBeenLastCalledWith(A, null, 3200);
      expect(store.setIncoming).not.toHaveBeenCalledWith(A, null);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      next();
      await wallets.idle();
    });

    // Regression: the first sync of an open that stores no balance kept null as the balance known here, and after a
    // failed statement the next write of what waits stored that null as the balance.
    it('stores no balance with what waits while none is known, after a failed first sync of an open', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const waits = jest.fn(async () => waiting({ t1: 700 }));
      const { wallets, store, sdks } = setup({
        events: { follow, balance: async () => 2500, waiting: waits, recent: async () => [] },
      });
      const sdk = sdks.get(ID_A) as FakeSdk;
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const synced = holdSync(sdk);
      await wallets.reconcile();
      await flush();
      // The SDK lists the payment beside the balance from before the claim, and the statement of that sync fails.
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      store.setWalletState.mockRejectedValueOnce(new Error('db down'));
      const next = holdSync(sdk);
      synced();
      await flush();
      store.finalPaymentIds.mockResolvedValue(new Set());
      waits.mockResolvedValue(waiting({ t1: 700, t2: 40 }));
      streams[0](transfer({ id: 't2', sats: 40 }));
      await flush();
      // Nor is it stored alone, beside a stored balance nobody knows here: the sync that follows stores both.
      expect(store.setIncoming).not.toHaveBeenCalledWith(A, { count: 2, sats: 740 });
      expect(store.setClaimed).not.toHaveBeenCalled();
      next();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(
        A,
        expect.objectContaining({ balanceSats: 2500, incoming: { count: 2, sats: 740 } }),
      );
    });

    // Regression: an open that followed a stop between a claim and the balance after it found the claimed transfer
    // still stored as waiting, and the first answer about what waits removed it beside the balance that lacked it.
    it.each([true, false])(
      'replaces what an earlier open left waiting only with an answer about the balance (answered: %s)',
      async (answered) => {
        const follow: FollowEvents = () => new Promise(() => undefined);
        const balance = jest.fn(async () => 2500);
        if (!answered) {
          balance.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
        }
        const { wallets, store, sdks } = setup({
          events: { follow, balance, waiting: async () => waiting(), recent: async () => [] },
        });
        store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
        const synced = holdSync(sdks.get(ID_A) as FakeSdk);
        await wallets.reconcile();
        await flush();
        // One statement for a higher balance and what waits beside it; what waits alone only beside a balance that is
        // not lower than the answered one.
        expect(store.raiseClaimed.mock.calls).toEqual(answered ? [[A, null, 2500]] : []);
        expect(store.setIncoming.mock.calls).toEqual(answered ? [[A, null]] : []);
        synced();
        await wallets.idle();
        expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2500 });
      },
    );

    // Regression: the balance after a payment was stored alone before the first sync of an open, beside what an earlier
    // open had left waiting.
    it('stores the first balance of an open with what waits, in place of what an earlier open left', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const balance = jest.fn(async () => 2400).mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      const { wallets, store, sdks } = setup({
        events: { follow, balance, waiting: async () => waiting(), recent: async () => [] },
      });
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const synced = holdSync(sdks.get(ID_A) as FakeSdk);
      await wallets.reconcile();
      await flush();
      streams[0](transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 2400]]);
      expect(store.setBalance).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
    });

    it('takes a transfer whose claim has begun out of what the first answer of an open stores', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const waits = jest.fn(async () => waiting({ t1: 700 }));
      const balance = jest.fn(async () => 2500).mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      const { wallets, store, sdks, clock } = setup({
        events: { follow, balance, waiting: waits, recent: async () => [] },
      });
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      const synced = holdSync(sdks.get(ID_A) as FakeSdk);
      await wallets.reconcile();
      await flush();
      // Without an answer about the balance nothing is stored beside the one an earlier open left.
      expect(store.setIncoming).not.toHaveBeenCalled();
      clock.now += 1000;
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      const asked = balance.mock.calls.length;
      streams[0]({ kind: 'connected' });
      await flush();
      expect(store.raiseClaimed.mock.calls).toEqual([[A, null, 2500]]);
      expect(store.setIncoming.mock.calls).toEqual([[A, null]]);
      // And the balance is asked for again, beyond the question of the comparison and the one after what waits.
      expect(balance.mock.calls.length).toBeGreaterThan(asked + 2);
      synced();
      await wallets.idle();
    });

    // Regression: a raise before the first sync of an open was stored, but its answer was lost. The transfer it held
    // still counted as waiting here, and the next arrival stored it again beside the balance that held it.
    it('stores nothing that waits alone after a raise whose answer was lost before the first sync of an open', async () => {
      const streams: ((event: OperatorEvent) => void)[] = [];
      const follow: FollowEvents = (_identity, _signal, onEvent) => new Promise(() => void streams.push(onEvent));
      const waits = jest.fn(async () => waiting());
      const { wallets, store, sdks } = setup({
        events: { follow, balance: async () => 3200, waiting: waits, recent: async () => [] },
      });
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.raiseClaimed.mockRejectedValueOnce(new Error('connection lost'));
      const sdk = sdks.get(ID_A) as FakeSdk;
      const synced = holdSync(sdk);
      await wallets.reconcile();
      await flush();
      expect(store.raiseClaimed).toHaveBeenCalledTimes(1);
      waits.mockResolvedValue(waiting({ t2: 40 }));
      streams[0](transfer({ id: 't2', sats: 40 }));
      await flush();
      expect(store.setIncoming).not.toHaveBeenCalled();
      // The raise may be stored: the first sync, which read 2500 before the claim, does not store that over it.
      const next = holdSync(sdk);
      synced();
      await flush();
      const balances = () =>
        store.setWalletState.mock.calls.map(([, state]) => (state as { balanceSats?: number }).balanceSats);
      expect(balances()).not.toContain(2500);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3240 });
      next();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, expect.objectContaining({ balanceSats: 3240 }));
    });

    // Regression: the first sync of an open whose reads failed stored the balance the SDK had before over the one a
    // quick comparison had raised.
    it('does not store the balance of a first sync whose reads failed over one a quick comparison raised', async () => {
      const follow: FollowEvents = () => new Promise(() => undefined);
      const { wallets, store, sdks } = setup({
        events: { follow, balance: async () => 3200, waiting: async () => waiting(), recent: async () => [] },
      });
      const sdk = sdks.get(ID_A) as FakeSdk;
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.raiseClaimed.mockResolvedValue(true);
      const failed = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await failed.promise;
        return { lastSyncError: { message: 'read failed' } };
      });
      await wallets.reconcile();
      await flush();
      expect(store.raiseClaimed).toHaveBeenCalledWith(A, null, 3200);
      // The SDK still answers a higher balance from before a payment that left.
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3300 });
      failed.resolve();
      await wallets.idle();
      const balances = store.setWalletState.mock.calls.map(
        ([, state]) => (state as { balanceSats?: number }).balanceSats,
      );
      expect(balances).not.toContain(3300);
    });

    // Regression: a sync whose reads failed left the reload of the balances open and queued another sync at once, again
    // and again while the reads failed.
    it('queues no sync after another for a reload while the reads of the syncs fail', async () => {
      const pending: { key: string; accountId: string }[] = [];
      const answered: string[] = [];
      const { wallets, sdk, streams, balance } = await followed({
        balanceReloads: {
          pending: () => pending.filter(({ key }) => !answered.includes(key)),
          answered: (key: string) => void answered.push(key),
        },
      });
      balance.mockResolvedValue(2400);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await wallets.idle();
      const before = sdk.syncWallet.mock.calls.length;
      pending.push({ key: `${A}:1`, accountId: A });
      sdk.syncWallet.mockResolvedValue({ lastSyncError: { message: 'read failed' } });
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.syncWallet.mock.calls.length).toBe(before + 1);
      expect(answered).toEqual([]);
    });

    // Regression: a sync whose reads failed answered the balance the SDK had before, and stored it over the lower one
    // an event had stored after a payment by another wallet with the same seed.
    it('does not store the balance of a sync whose reads failed over one that is known', async () => {
      const { wallets, store, sdk, streams, balance } = await followed();
      balance.mockResolvedValue(2400);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await wallets.idle();
      expect(store.setBalance).toHaveBeenLastCalledWith(A, 2400);
      store.setWalletState.mockClear();
      sdk.syncWallet.mockResolvedValueOnce({ lastSyncError: { message: 'read failed' } });
      await wallets.syncAll();
      await wallets.idle();
      const balances = store.setWalletState.mock.calls.map(
        ([, state]) => (state as { balanceSats?: number }).balanceSats,
      );
      expect(store.setWalletState).toHaveBeenCalled();
      expect(balances).not.toContain(2500);
    });

    // Regression: after a balance whose write failed, the sync stored the same balance, found that it had not moved
    // here, and the portfolio and the history did not follow it.
    it('runs the jobs when a sync stores a balance whose earlier write failed', async () => {
      const balanceOrPaymentsChanged = jest.fn();
      const { wallets, store, sdk, streams, balance } = await followed({ balanceOrPaymentsChanged });
      balance.mockResolvedValue(2400);
      store.setBalance.mockRejectedValueOnce(new Error('db down'));
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await wallets.idle();
      balanceOrPaymentsChanged.mockClear();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2400 });
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, expect.objectContaining({ balanceSats: 2400 }));
      expect(balanceOrPaymentsChanged).toHaveBeenCalled();
    });

    // Regression: the answer about the balance after a payment left came after a sync had read and stored a newer one,
    // less what another wallet with the same seed had paid meanwhile, and was stored over it.
    it('does not store an answer about the balance over that of a sync that read after its question was put', async () => {
      const { wallets, store, sdk, streams, balance } = await followed();
      const synced = holdSync(sdk);
      const late = deferred<number>();
      balance.mockImplementationOnce(() => late.promise);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      // A sync runs meanwhile; another wallet with the same seed has paid 100 more when it reads its balance.
      await wallets.syncAll();
      await flush();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2300 });
      const next = holdSync(sdk);
      synced();
      await flush();
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2300 });
      balance.mockResolvedValue(2300);
      late.resolve(2400);
      await flush();
      expect(store.setBalance).not.toHaveBeenCalledWith(A, 2400);
      // The balance is asked for again instead.
      expect(balance).toHaveBeenCalledTimes(2);
      next();
      await wallets.idle();
    });

    // Regression: a sync had read its balance, and before it stored it the operators answered a newer one, which was
    // stored; the sync then stored its older balance over it.
    it('does not store the balance of a sync over one the operators answered after the sync read its own', async () => {
      const { wallets, store, sdk, streams, balance } = await followed();
      const pending = deferred<Map<string, PendingPayment>>();
      store.pendingPayments.mockImplementationOnce(() => pending.promise);
      await wallets.syncAll();
      await flush();
      // The sync has read 2500. Then 100 leave, and the balance after them is answered before the sync stores.
      balance.mockResolvedValue(2400);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      expect(store.setBalance).toHaveBeenLastCalledWith(A, 2400);
      const written = store.setWalletState.mock.calls.length;
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2400 });
      pending.resolve(new Map());
      await wallets.idle();
      const balances = store.setWalletState.mock.calls
        .slice(written)
        .map(([, state]) => (state as { balanceSats?: number }).balanceSats);
      expect(balances).not.toContain(2500);
      expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'ready', balanceSats: 2400 });
    });

    // Regression: a transfer arrived while a balance was asked for. That balance held it already, and the answer to the
    // question of its arrival, put before the balance was stored and delayed, showed it beside that balance.
    it('that arrives while a balance is asked for is not shown beside it by an answer from before that balance', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      const synced = holdSync(sdk);
      const asked = deferred<number>();
      balance.mockImplementationOnce(() => asked.promise);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      const late = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => late.promise);
      streams[0].say(transfer());
      await flush();
      // 2500 less the 100 that left, plus the 700 another wallet with the same seed has claimed.
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      asked.resolve(3100);
      await flush();
      const asks = waits.mock.calls.length;
      late.resolve(waiting({ t1: 700 }));
      await flush();
      const twice = () => shown(store).filter(([balanceSats, waitingSats]) => balanceSats === 3100 && waitingSats > 0);
      expect(twice()).toEqual([]);
      // The question of the arrival is put again, after that balance.
      expect(waits.mock.calls.length).toBe(asks + 1);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3100 });
      synced();
      await wallets.idle();
      expect(twice()).toEqual([]);
    });

    // Regression: the higher balance of a quick comparison may hold a transfer whose claim has begun; it stayed shown
    // beside that balance.
    it('whose claim has begun leaves what is shown in the statement in which a quick comparison raises the balance', async () => {
      const { wallets, store, sdk, streams, balance, waits, clock } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer());
      await wallets.idle();
      clock.now += 1000;
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      balance.mockResolvedValue(3200);
      store.raiseClaimed.mockResolvedValue(true);
      const synced = holdSync(sdk);
      running(store);
      await wallets.requests();
      await flush();
      expect(store.raiseClaimed.mock.calls).toEqual([[A, null, 3200]]);
      expect(store.raiseBalance).not.toHaveBeenCalled();
      expect(shown(store).at(-1)).toEqual([3200, 0]);
      synced();
      await wallets.idle();
    });

    // Regression: the balance answered after a payment left may hold a transfer whose claim has begun; it was stored
    // without what waits, and the transfer stayed shown beside it.
    it('whose claim has begun leaves what is shown with the balance stored after a payment left', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      const synced = holdSync(sdk);
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer());
      await flush();
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      balance.mockResolvedValue(2400);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 2400]]);
      // The question that follows is answered the same: the same balance again, which changes nothing.
      expect(store.setBalance.mock.calls).toEqual([[A, 2400]]);
      expect(shown(store).at(-1)).toEqual([2400, 0]);
      synced();
      await wallets.idle();
    });

    // Regression: the same for the balance of a quick comparison that the payments that left explain to the sat.
    it('whose claim has begun leaves what is shown with a balance the payments that left explain', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      const synced = holdSync(sdk);
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer());
      balance.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      streams[0].say(transfer({ kind: 'outgoing', id: 'o1', sats: 600, status: PENDING }));
      await flush();
      waits.mockResolvedValue(waiting({ t1: 700 }, []));
      balance.mockResolvedValue(1900);
      running(store);
      await wallets.requests();
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 1900]]);
      expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
      expect(shown(store).at(-1)).toEqual([1900, 0]);
      synced();
      await wallets.idle();
    });

    // Regression: the statement that stored a claimed balance failed, the transfer counted as claimed here and stayed
    // stored as waiting, and the next balance was stored without what waits: 3100 sats beside 700 that were in them.
    it('whose claimed balance was not stored leaves what is shown with the next balance that is', async () => {
      const { wallets, store, sdk, streams, balance, claimCall } = await followed();
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      store.setClaimed.mockRejectedValueOnce(new Error('connection lost'));
      balance.mockResolvedValue(3200);
      claimCall()();
      await flush();
      balance.mockResolvedValue(3100);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 100, type: 0, status: PENDING }));
      await flush();
      expect(store.setClaimed.mock.calls).toEqual([
        [A, null, 3200],
        [A, null, 3100],
      ]);
      expect(store.setBalance).not.toHaveBeenCalled();
      synced();
      await wallets.idle();
    });

    // Regression: an answer named a transfer whose claim had begun, and it was shown although a balance may hold it.
    it('that a check names after its claim has begun is not shown until it is a payment', async () => {
      const found = waiting({ t1: 700 }, []);
      const { wallets, store, waits, clock } = await followed({ waiting: async () => found });
      waits.mockImplementation(async () => found);
      clock.now += 60_000;
      await wallets.checkIncoming();
      await flush();
      await wallets.idle();
      expect(shown(store).filter(([, waitingSats]) => waitingSats > 0)).toEqual([]);
    });

    // A balance is asked for with the transfers known then, and an older answer names another one before that balance
    // is stored: it does not show beside the balance, which holds it.
    it('that an older answer names while a balance is asked for is not shown beside that balance', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      waits.mockResolvedValue(waiting({ y1: 40 }));
      streams[0].say(transfer({ id: 'y1', sats: 40 }));
      await wallets.idle();
      const synced = holdSync(sdk);
      const late = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => late.promise);
      running(store);
      await wallets.requests();
      await flush();
      // 600 leave: 2500 - 600 + the 700 of `x1`, which another wallet with the same seed has claimed meanwhile.
      balance.mockResolvedValue(2600);
      const after = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => after.promise);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 600, type: 0, status: PENDING }));
      await flush();
      late.resolve(waiting({ x1: 700, y1: 40 }));
      await flush();
      after.resolve(waiting({ y1: 40 }));
      await flush();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2600 });
      synced();
      await wallets.idle();
      expect(shown(store).filter(([balanceSats, waitingSats]) => balanceSats === 2600 && waitingSats > 40)).toEqual([]);
      expect(shown(store).at(-1)).toEqual([2600, 40]);
    });

    // Regression: it was taken away with the end of a sync that stored no balance, before any balance held it.
    it('goes on waiting after its claim when the sync stores no balance, until the next one does', async () => {
      const { wallets, store, sdk, streams, balance, waits, clock } = await followed();
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      clock.now += 10;
      balance.mockResolvedValue(1900);
      waits.mockResolvedValue(waiting({ t1: 700 }));
      streams[0].say(transfer({ kind: 'outgoing', id: 't2', sats: 600, status: PENDING }));
      await flush();
      expect(shown(store).at(-1)).toEqual([1900, 700]);
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2600 });
      clock.now += 10;
      synced();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      expect(shown(store).slice(-2)).toEqual([
        [1900, 700],
        [2600, 0],
      ]);
    });

    // Regression: a sync that stored no balance, because a payment left after it began, still ended its refresh and
    // answered the reload of the balances, before the sync that stores the balance after that payment.
    it.each([
      ['its refresh and the reloads', false],
      ['the reloads, and ends its refresh with the error, when it failed and', true],
    ])('leaves %s to the next sync when it stores no balance', async (_what, failed) => {
      const answered: string[] = [];
      const pending: { key: string; accountId: string }[] = [];
      const { wallets, store, sdk, streams, balance, clock } = await followed({
        balanceReloads: {
          pending: () => pending.filter(({ key }) => !answered.includes(key)),
          answered: (key: string) => void answered.push(key),
        },
      });
      pending.push({ key: `${A}:1`, accountId: A });
      running(store);
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return failed ? { lastSyncError: { message: 'operators away' } } : {};
      });
      const synced = claim.resolve;
      await wallets.requests();
      await flush();
      clock.now += 10;
      balance.mockResolvedValue(1900);
      streams[0].say(transfer({ kind: 'outgoing', id: 't2', sats: 600, status: PENDING }));
      await flush();
      // This sync read before the payment left.
      const next = holdSync(sdk);
      synced();
      await flush();
      expect(store.endRefresh.mock.calls).toEqual(failed ? [['f1', expect.any(String)]] : []);
      expect(answered).toEqual([]);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 1900 });
      next();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      if (!failed) {
        expect(store.endRefresh.mock.calls).toEqual([['f1', null]]);
      }
      expect(answered).toEqual([`${A}:1`]);
    });

    // Regression: a payment that had nothing to do with the balance nobody explained ended the caution about it, and the
    // late event of the transfer in that balance showed it beside the balance.
    it('whose arrival is named late, after another payment was listed, is not shown beside the balance that holds it', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      balance.mockResolvedValue(3200);
      streams[0].say({ kind: 'deposit' });
      await wallets.idle();
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 't9' })] });
      store.upsertPayments.mockResolvedValueOnce(new Map([['t9', true]]));
      streams[0].say({ kind: 'deposit' });
      await wallets.idle();
      // The operators no longer name it as waiting: it was claimed.
      waits.mockResolvedValue(waiting());
      const synced = holdSync(sdk);
      streams[0].say(transfer({ id: 't2' }));
      await flush();
      synced();
      await wallets.idle();
      expect(shown(store).filter(([, waitingSats]) => waitingSats > 0)).toEqual([]);
    });

    // Regression: a quick comparison stored the higher balance, and only a sync made the wallet careful.
    it('whose arrival is named late, after a quick comparison raised the balance, is not shown beside it', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      balance.mockResolvedValue(3200);
      store.raiseBalance.mockResolvedValue(true);
      running(store);
      const synced = holdSync(sdk);
      await wallets.requests();
      await flush();
      expect(store.raiseBalance.mock.calls).toEqual([[A, 3200]]);
      waits.mockResolvedValue(waiting());
      streams[0].say(transfer());
      await flush();
      synced();
      await wallets.idle();
      expect(shown(store)).toContainEqual([3200, 0]);
      expect(shown(store).filter(([, waitingSats]) => waitingSats > 0)).toEqual([]);
    });

    // Regression: the caution was decided when the event came. While the store was still raising the balance, the event
    // of the transfer in it showed it beside that balance.
    it('whose arrival is named while a quick comparison raises the balance is not shown beside it', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      balance.mockResolvedValue(3200);
      const raised = deferred<boolean>();
      store.raiseBalance.mockImplementationOnce(() => raised.promise);
      running(store);
      const synced = holdSync(sdk);
      await wallets.requests();
      await flush();
      expect(store.raiseBalance.mock.calls).toEqual([[A, 3200]]);
      waits.mockResolvedValue(waiting());
      streams[0].say(transfer());
      await flush();
      raised.resolve(true);
      await flush();
      synced();
      await wallets.idle();
      expect(shown(store).filter(([, waitingSats]) => waitingSats > 0)).toEqual([]);
    });

    // Regression: the answer about the balance after a payment left held more than anybody explained, was stored, and
    // the late event of the transfer in it showed it beside that balance.
    it('whose arrival is named late, after an answer stored a balance that holds it, is not shown beside it', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      // 2500 less the 600 that left, plus the 700 of a transfer claimed elsewhere that nobody named yet.
      balance.mockResolvedValue(2600);
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 600, type: 0, status: PENDING }));
      await wallets.idle();
      expect(store.setBalance.mock.calls).toEqual([[A, 2600]]);
      waits.mockResolvedValue(waiting());
      const synced = holdSync(sdk);
      streams[0].say(transfer({ id: 't2' }));
      await flush();
      synced();
      await wallets.idle();
      expect(shown(store).filter(([, waitingSats]) => waitingSats > 0)).toEqual([]);
    });

    // Regression: in the last seconds of an operator session nobody answers, and the arrival showed only with the sync.
    it('whose question nobody answered is asked for again when the SDK prepares its claim', async () => {
      const { wallets, store, sdk, streams, waits } = await followed();
      waits.mockRejectedValueOnce(new ClaimLeavesError('no-session'));
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      expect(store.setIncoming).not.toHaveBeenCalled();
      waits.mockResolvedValue(waiting({ t1: 700 }));
      await signClaim(sdk);
      await flush();
      expect(store.setIncoming.mock.calls).toEqual([[A, { count: 1, sats: 700 }]]);
      synced();
      await wallets.idle();
    });

    // Regression: only a sync made the wallet careful about an answer from before a balance. The answer of a comparison
    // that came after an event had stored a balance named a transfer in that balance, and it showed beside it.
    it('that only an answer from before a balance an event stored names is not shown beside it', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      const synced = holdSync(sdk);
      const late = deferred<WaitingTransfers>();
      waits.mockImplementationOnce(() => late.promise);
      running(store);
      await wallets.requests();
      await flush();
      // 2500 less the 600 that left, plus the 700 of `w1`, claimed by another wallet with the same seed meanwhile.
      balance.mockResolvedValue(2600);
      waits.mockResolvedValue(waiting());
      streams[0].say(transfer({ kind: 'outgoing', id: 'p1', sats: 600, type: 0, status: PENDING }));
      await flush();
      expect(store.setBalance.mock.calls).toEqual([[A, 2600]]);
      late.resolve(waiting({ w1: 700 }));
      await flush();
      synced();
      await wallets.idle();
      expect(shown(store).filter(([, waitingSats]) => waitingSats > 0)).toEqual([]);
    });

    // Regression: the SDK listed the payment of a claim before its balance held the sats. The sync took the transfer
    // away beside the old balance, and 700 sats were missing until the next balance.
    it.each<[string, number]>([
      ['and goes with the balance of the next sync that holds it', 3200],
      ['once: the next sync takes it away also when the balance stays', 2500],
    ])('whose payment a sync lists beside a balance that lacks its sats stays waiting, %s', async (_what, sats) => {
      const { wallets, store, sdk, streams } = await followed();
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      const next = holdSync(sdk);
      synced();
      await flush();
      expect(shown(store).at(-1)).toEqual([2500, 700]);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: sats });
      next();
      await wallets.idle();
      expect(shown(store).at(-1)).toEqual([sats, 0]);
      expect(shown(store).filter(([balanceSats, waitingSats]) => balanceSats === 3200 && waitingSats > 0)).toEqual([]);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
    });

    // Regression: the payments explained the balance of a sync to the sat, so what still counted as waiting stayed shown.
    // A second transfer claimed elsewhere and a payment of the same sats nobody had named cancel each other.
    it('that was claimed elsewhere is not shown beside a balance of a sync that the payments seem to explain', async () => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      streams[0].say(transfer({ id: 't2', sats: 40 }));
      await flush();
      // 2500 + 700 of `t1`, which this sync claimed, + 40 of `t2`, claimed elsewhere, - 40 that left unnamed.
      store.finalPaymentIds.mockResolvedValue(new Set(['t1']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      balance.mockResolvedValue(3200);
      waits.mockResolvedValue(waiting());
      synced();
      await wallets.idle();
      expect(shown(store)).not.toContainEqual([3200, 40]);
      expect(shown(store).at(-1)).toEqual([3200, 0]);
    });

    it('whose arrival is named is not shown while the operators do not answer whether it still waits', async () => {
      const { wallets, store, sdk, streams, waits, log } = await followed();
      waits.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      expect(store.setIncoming).not.toHaveBeenCalled();
      expect(log.entries.at(-1)).toMatchObject({
        message: 'spark operators did not answer',
        fields: { code: 'grpc-14' },
      });
      synced();
      await wallets.idle();
    });

    // Regression: the balance of a sync held a transfer whose payment the SDK did not list yet, and the event of its
    // arrival came only after that balance was stored: it showed as waiting beside the balance that held it.
    it.each<[string, WaitingTransfers, unknown]>([
      ['is not shown when it was claimed', waiting(), null],
      ['is shown once the operators say that it still waits', waiting({ t1: 700 }), { count: 1, sats: 700 }],
    ])('whose arrival is named after a balance nobody explains %s', async (_what, answer, incoming) => {
      const { wallets, store, sdk, streams, balance, waits } = await followed();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 3200 });
      balance.mockResolvedValue(3200);
      streams[0].say({ kind: 'deposit' });
      await wallets.idle();
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 3200 }]]);
      // Another sync with the same balance lists no payment either, so it explains nothing.
      streams[0].say({ kind: 'deposit' });
      await wallets.idle();
      store.setIncoming.mockClear();
      waits.mockResolvedValue(answer);
      const synced = holdSync(sdk);
      streams[0].say(transfer());
      await flush();
      // Until the answer it is not shown; then as the operators say.
      if (incoming === null) {
        expect(shown(store)).not.toContainEqual([3200, 700]);
        expect(store.setIncoming.mock.calls.every(([, stored]) => stored === null)).toBe(true);
        expect(store.setClaimed.mock.calls).toEqual([[A, null, 3200]]);
      } else {
        expect(store.setIncoming.mock.calls).toEqual([[A, incoming]]);
      }
      synced();
      await wallets.idle();
    });
  });

  describe('a payment only an event named, which the SDK does not list and whose last event was missed', () => {
    const pendingSince = (paidAt: number) => new Map([['x1', { paidAt, announced: true }]]);

    it.each<[string, RecentTransfer[], string]>([
      ['completed', [moved({ id: 'x1' })], 'completed'],
      ['back', [moved({ id: 'x1', status: RETURNED })], 'failed'],
      ['unknown to them', [], 'failed'],
    ])('ends with the next sync as the operators name it by its id: %s', async (_how, transfers, status) => {
      const { wallets, store, named, log, clock } = await followed();
      store.pendingPayments.mockResolvedValueOnce(pendingSince(NOW - RECENT_MARGIN_MS));
      named.mockResolvedValueOnce(transfers);
      await wallets.syncAll();
      await wallets.idle();
      expect(named.mock.calls).toEqual([[ID_A, ['x1'], expect.any(AbortSignal)]]);
      expect(store.endPayment.mock.calls).toEqual([[A, 'x1', status]]);
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      expect(named).toHaveBeenCalledTimes(1);
      expect(gaps(log)).toEqual([{ account: A, found: 'payment', count: 1 }]);
    });

    it.each<[string, number, RecentTransfer[] | undefined, number]>([
      ['is still on its way', RECENT_MARGIN_MS, [moved({ id: 'x1', status: PENDING })], 0],
      ['left a moment ago and is not known yet', 0, [], 0],
      ['is not answered', RECENT_MARGIN_MS, undefined, 0],
      // An event was faster.
      ['has ended meanwhile', RECENT_MARGIN_MS, [moved({ id: 'x1' })], 1],
    ])('is no gap and does not hold up the sync when it %s', async (_how, age, transfers, ends) => {
      const { wallets, store, named, log, clock } = await followed();
      store.pendingPayments.mockResolvedValueOnce(pendingSince(NOW - age));
      store.endPayment.mockResolvedValue(false);
      if (transfers) {
        named.mockResolvedValueOnce(transfers);
      } else {
        named.mockRejectedValueOnce(new ClaimLeavesError('grpc-14'));
      }
      await wallets.syncAll();
      await wallets.idle();
      expect(store.endPayment).toHaveBeenCalledTimes(ends);
      expect(store.setWalletState.mock.calls).toEqual([[A, { status: 'ready', balanceSats: 2500 }]]);
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual([]);
    });

    it('is looked for only as far back as it can be listed', async () => {
      const { wallets, store, sdk } = await followed();
      // One final payment a minute for as long as anybody asks.
      sdk.listPayments.mockClear();
      sdk.listPayments.mockImplementation(async ({ offset, limit }: { offset: number; limit: number }) => ({
        payments: Array.from({ length: limit }, (_, index) =>
          payment({ id: `h${offset + index}`, timestamp: NOW / 1000 - 60 * (offset + index) }),
        ),
      }));
      store.finalPaymentIds.mockImplementation(async (_account: string, ids: string[]) => new Set(ids));
      store.pendingPayments.mockResolvedValue(pendingSince(NOW - 60 * 60_000));
      await wallets.syncAll();
      await wallets.idle();
      expect(sdk.listPayments.mock.calls.map(([{ offset }]) => offset)).toEqual([0, SPARK_PAYMENTS_PER_PAGE]);
    });
  });

  it.each(['no-session', 'grpc-16'])('has the SDK log in again when the stream ends with %s', async (code) => {
    const { wallets, sdk, streams, clock, log } = await followed();
    clock.now += 60_000;
    streams[0].end(new ClaimLeavesError(code));
    await flush();
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    // The same reason again: neither logged nor synced once more.
    streams[1].say({ kind: 'heartbeat' });
    streams[1].end(new ClaimLeavesError(code));
    await flush();
    await wallets.idle();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
    expect(log.messages('warn').filter((message) => message === 'spark events lost')).toHaveLength(1);
  });

  it('ends the stream with the wallet and with the service, and stores nothing of an event after that', async () => {
    const { wallets, store, streams, sdk } = await followed();
    store.liveSessions.mockResolvedValue([]);
    const running = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await running.promise;
      return {};
    });
    await wallets.syncAll();
    await flush();
    await wallets.reconcile();
    expect(streams[0].signal.aborted).toBe(true);
    streams[0].say(transfer());
    running.resolve();
    await wallets.idle();
    expect(store.setIncoming).not.toHaveBeenCalled();
    expect(streams).toHaveLength(1);

    const stopped = await followed();
    stopped.wallets.stopChecks();
    expect(stopped.streams[0].signal.aborted).toBe(true);
  });

  it('stores no answer of the operators that comes after the wallet closed, and syncs it no more', async () => {
    const { wallets, store, streams, sdk, balance } = await followed();
    const running = deferred();
    sdk.syncWallet.mockImplementationOnce(async () => {
      await running.promise;
      return {};
    });
    await wallets.syncAll();
    await flush();
    const answer = deferred<number>();
    balance.mockImplementationOnce(() => answer.promise);
    streams[0].say(transfer({ kind: 'outgoing', id: 't2', sats: 600, status: PENDING }));
    // This one asks for another sync after the one that runs.
    streams[0].say(transfer());
    await flush();
    store.liveSessions.mockResolvedValue([]);
    await wallets.reconcile();
    answer.resolve(1900);
    await flush();
    running.resolve();
    await wallets.idle();
    expect(store.setBalance).not.toHaveBeenCalled();
    expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
  });

  it('logs an event it cannot store, and goes on with the next', async () => {
    const { wallets, store, streams, waits, log } = await followed();
    waits.mockResolvedValue(waiting({ t1: 700, t2: 700 }));
    store.setIncoming.mockRejectedValueOnce(new Error('db down'));
    streams[0].say(transfer());
    streams[0].say(transfer({ id: 't2' }));
    await wallets.idle();
    expect(log.messages('warn')).toEqual(['spark event not stored']);
    // After a write that failed, what waits is stored together with its balance (`storeWaiting`).
    expect(store.setClaimed).toHaveBeenLastCalledWith(A, { count: 2, sats: 1400 }, 2500);
  });

  describe('the checks as a net below the events', () => {
    it('counts a transfer no event named, and syncs when one no longer waits', async () => {
      const sats = new Map([['t9', 40]]);
      let waiting: WaitingTransfers = { ids: ['t9'], sats, claimable: new Set(['t9']), more: false };
      const { wallets, store, sdk, balance, waits, clock } = await followed({ waiting: async () => waiting });
      // The questions beside the checks get the same answer.
      waits.mockImplementation(async () => waiting);
      const check = async () => {
        clock.now += 60_000;
        await wallets.checkIncoming();
        await flush();
        await wallets.idle();
      };
      await check();
      expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 1, sats: 40 });
      const syncs = sdk.syncWallet.mock.calls.length;
      // It was claimed by another wallet with the same seed: the balance moved with no event of its own.
      waiting = { ids: [], more: false };
      balance.mockResolvedValue(2540);
      store.finalPaymentIds.mockResolvedValue(new Set(['t9']));
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2540 });
      await check();
      expect(store.setClaimed.mock.calls).toEqual([[A, null, 2540]]);
      expect(sdk.syncWallet.mock.calls.length).toBeGreaterThan(syncs);
      // An answer without values counts the transfer, and one that is not complete removes none.
      waiting = { ids: ['t10'], more: true };
      await check();
      expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 1, sats: 0 });
      waiting = { ids: [], more: true };
      const stored = store.setIncoming.mock.calls.length;
      await check();
      expect(store.setIncoming).toHaveBeenCalledTimes(stored);
    });
  });

  describe('gaps', () => {
    /** The store says that these payments are new or have another status. */
    const statusChanged = (...ids: string[]) => new Map(ids.map((id) => [id, true]));

    // Regression: a transfer whose event was lost changed neither a payment nor the balance while it waited, so nothing
    // said that the stream had missed it.
    it('logs a transfer a check found and no event named', async () => {
      const found = waiting({ t9: 40 });
      const { wallets, store, waits, log, clock } = await followed({ waiting: async () => found });
      waits.mockResolvedValue(found);
      clock.now += 60_000;
      await wallets.checkIncoming();
      await flush();
      await wallets.idle();
      expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 1, sats: 40 });
      for (let sync = 0; sync < 2; sync++) {
        clock.now += 1000;
        await wallets.syncAll();
        await wallets.idle();
      }
      expect(gaps(log)).toEqual([{ account: A, found: 'transfer', count: 1 }]);
    });

    // Regression: a refused claim leaves the balance and the payments as they were.
    it.each([
      ['ends the sync', true],
      ['is left out by the SDK', false],
    ])('logs a transfer no event named whose claim the device refuses, when the refusal %s', async (_how, throws) => {
      const { wallets, store, sdk, bridge, waits, log, clock } = await followed();
      waits.mockResolvedValue(waiting({ t9: 40 }));
      bridge.call.mockRejectedValueOnce(new SignRefusedError('answer-too-large'));
      sdk.syncWallet.mockImplementationOnce(async () => {
        clock.now += 1000;
        await sdk.signers?.spark.signFrost('x').catch((error) => {
          if (throws) {
            throw error;
          }
        });
        return {};
      });
      await wallets.syncAll();
      await wallets.idle();
      expect(store.setIncoming).toHaveBeenLastCalledWith(A, { count: 1, sats: 40 });
      for (let sync = 0; sync < 2; sync++) {
        clock.now += 1000;
        await wallets.syncAll();
        await wallets.idle();
      }
      expect(gaps(log)).toEqual([{ account: A, found: 'transfer', count: 1 }]);
    });

    it.each<[string, RecentTransfer[], number, string]>([
      ['a transfer another wallet claimed', [moved({ id: 'r1', sent: false, sats: 100 })], 2600, 'transfer'],
      ['a balance nothing explains', [], 2700, 'balance'],
    ])('logs %s that only a comparison found', async (_what, transfers, sats, found) => {
      const { wallets, store, sdk, recent, balance, log, clock } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      store.raiseBalance.mockResolvedValueOnce(true);
      recent.mockResolvedValue(transfers);
      balance.mockResolvedValue(sats);
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: sats });
      const synced = holdSync(sdk);
      running(store);
      await wallets.requests();
      await flush();
      synced();
      await wallets.idle();
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      expect(store.raiseBalance.mock.calls).toEqual([[A, sats]]);
      expect(gaps(log)).toEqual([{ account: A, found, count: 1 }]);
    });

    it('logs what was found and not reported yet when the wallet closes', async () => {
      const { wallets, store, sdk, log } = await followed();
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 'x1' })] });
      store.upsertPayments.mockResolvedValueOnce(statusChanged('x1'));
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual([]);
      await wallets.closeAll();
      expect(gaps(log)).toEqual([{ account: A, found: 'payment', count: 1 }]);
    });

    it('logs a payment a sync found and no event named, once the next sync has ended', async () => {
      const { wallets, store, sdk, log, clock } = await followed();
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 'x1' }), payment({ id: 'x2' })] });
      store.upsertPayments.mockResolvedValueOnce(statusChanged('x1', 'x2'));
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual([]);
      clock.now += 1000;
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual([{ account: A, found: 'payment', count: 2 }]);
    });

    it('logs a payment the quick comparison found although the stream should have named it', async () => {
      const { wallets, store, sdk, log, recent, balance } = await followed();
      store.lastSync.mockResolvedValue({ balanceSats: 2500, syncedAt: NOW });
      recent.mockResolvedValue([moved({ id: 'x1' })]);
      balance.mockResolvedValue(1900);
      const synced = holdSync(sdk);
      running(store);
      await wallets.requests();
      await flush();
      synced();
      await wallets.idle();
      expect(store.setBalance.mock.calls).toEqual([[A, 1900]]);
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toContainEqual({ account: A, found: 'payment', count: 1 });
    });

    it('is no gap when the event comes before the next sync ends, except for an outcome it does not name', async () => {
      const { wallets, store, sdk, log, streams, clock } = await followed();
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 'x1' }), payment({ id: 'x2' })] });
      store.upsertPayments.mockResolvedValueOnce(statusChanged('x1', 'x2'));
      await wallets.syncAll();
      await wallets.idle();
      clock.now += 1000;
      store.finalPaymentIds.mockResolvedValue(new Set(['x1']));
      streams[0].say(transfer({ id: 'x1' }));
      streams[0].say(transfer({ kind: 'outgoing', id: 'x2', sats: 0, status: PENDING }));
      await wallets.idle();
      expect(gaps(log)).toEqual([{ account: A, found: 'payment', count: 1 }]);
    });

    it('logs a balance that moved with no payment and no event', async () => {
      const { wallets, sdk, log } = await followed();
      sdk.getInfo.mockResolvedValue({ identityPubkey: ID_A, balanceSats: 2000 });
      await wallets.syncAll();
      await wallets.idle();
      expect(gaps(log)).toEqual([{ account: A, found: 'balance', count: 1 }]);
    });

    it('is none while the stream was not open since before the sync before, nor for a payment the wallet does not list', async () => {
      const { wallets, store, sdk, log, streams, clock } = await followed();
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 'token', method: 'token' })] });
      store.upsertPayments.mockResolvedValue(statusChanged('token'));
      await wallets.syncAll();
      await wallets.idle();
      clock.now += 60_000;
      streams[0].end();
      await flush();
      clock.now += 10;
      streams[1].say({ kind: 'connected' });
      sdk.listPayments.mockResolvedValue({ payments: [payment({ id: 'x1' })] });
      store.upsertPayments.mockResolvedValue(statusChanged('x1'));
      await wallets.idle();
      await wallets.closeAll();
      expect(gaps(log)).toEqual([]);
    });
  });

  describe('the refresh', () => {
    it('ends done only after balance, payments and sends of its own comparison are stored', async () => {
      const { wallets, store, sdk } = await followed();
      running(store);
      const claim = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await claim.promise;
        return {};
      });
      await wallets.requests();
      await flush();
      // Asked for again while it runs: the same comparison.
      await wallets.requests();
      expect(store.runningRefreshes).toHaveBeenCalledWith([A]);
      expect(store.endRefresh).not.toHaveBeenCalled();
      claim.resolve();
      await wallets.idle();
      expect(store.endRefresh.mock.calls).toEqual([['f1', null]]);
      expect(sdk.syncWallet).toHaveBeenCalledTimes(1);
      const ended = store.endRefresh.mock.invocationCallOrder[0];
      for (const mock of [store.setWalletState, store.upsertPayments, store.settleSends]) {
        expect(mock.mock.invocationCallOrder.at(-1)).toBeLessThan(ended);
      }
    });

    it('is carried out by a sync alone without a source of events', async () => {
      const { wallets, store, sdks } = setup();
      await wallets.reconcile();
      await wallets.idle();
      running(store);
      await wallets.requests();
      await wallets.idle();
      expect(sdks.get(ID_A)?.syncWallet).toHaveBeenCalledTimes(2);
      expect(store.setIncoming).not.toHaveBeenCalled();
      expect(store.endRefresh.mock.calls).toEqual([['f1', null]]);
    });

    // Regression: a refresh asked for while its wallet was opening, or left running by a restart, waited for the next run
    // of `spark.requests`, up to two seconds.
    it('is carried out by the first sync of the open when it was asked for before', async () => {
      const { wallets, store, sdks } = setup();
      running(store);
      await wallets.reconcile();
      await wallets.idle();
      expect(store.runningRefreshes.mock.calls).toEqual([[[A]]]);
      expect(sdks.get(ID_A)?.syncWallet).toHaveBeenCalledTimes(1);
      expect(store.endRefresh.mock.calls).toEqual([['f1', null]]);
    });

    it('does not keep a wallet from opening when it cannot be read, and is left to the next open of one that closed', async () => {
      const { wallets, store, sdks, log } = setup();
      store.runningRefreshes.mockRejectedValueOnce(new Error('db down'));
      await wallets.reconcile();
      await wallets.idle();
      expect(log.messages('warn')).toEqual(['spark refresh not taken up']);
      expect(sdks.get(ID_A)?.syncWallet).toHaveBeenCalledTimes(1);

      const closed = setup();
      closed.store.runningRefreshes.mockImplementationOnce(async () => {
        closed.store.liveSessions.mockResolvedValue([]);
        await closed.wallets.reconcile();
        return [{ id: 'f1', accountId: A }];
      });
      await closed.wallets.reconcile();
      await closed.wallets.idle();
      expect(closed.sdks.get(ID_A)?.syncWallet).not.toHaveBeenCalled();
      expect(closed.store.endRefresh).not.toHaveBeenCalled();
    });

    it('is not done by a comparison that began before it', async () => {
      const { wallets, store, sdk } = await followed();
      const before = deferred();
      sdk.syncWallet.mockImplementationOnce(async () => {
        await before.promise;
        return {};
      });
      await wallets.syncAll();
      await flush();
      running(store);
      await wallets.requests();
      before.resolve();
      await wallets.idle();
      expect(sdk.syncWallet).toHaveBeenCalledTimes(2);
      expect(store.endRefresh.mock.calls).toEqual([['f1', null]]);
    });

    it('fails with the code of its comparison: a thrown error, an answered one, and a refused claim', async () => {
      const { wallets, store, sdk, bridge } = await followed();
      sdk.syncWallet.mockRejectedValueOnce(new Error('operators down'));
      running(store);
      await wallets.requests();
      await wallets.idle();
      expect(store.endRefresh).toHaveBeenLastCalledWith('f1', 'unknown');

      sdk.syncWallet.mockResolvedValueOnce({ lastSyncError: { type: 'network', message: 'quote expired' } });
      running(store, 'f2');
      await wallets.requests();
      await wallets.idle();
      expect(store.endRefresh).toHaveBeenLastCalledWith('f2', 'expired');

      bridge.call.mockRejectedValueOnce(new SignRefusedError('answer-too-large'));
      running(store, 'f3');
      await wallets.requests();
      await wallets.idle();
      expect(store.endRefresh).toHaveBeenLastCalledWith('f3', 'claim-answer-too-large');

      // The SDK went on after the refused claim.
      bridge.call.mockRejectedValueOnce(new SignRefusedError('answer-too-large'));
      sdk.syncWallet.mockImplementationOnce(async () => {
        await sdk.signers?.spark.signFrost('x').catch(() => undefined);
        return {};
      });
      running(store, 'f4');
      await wallets.requests();
      await wallets.idle();
      expect(store.endRefresh).toHaveBeenLastCalledWith('f4', 'claim-answer-too-large');
    });

    it('goes on after a restart of the service, and is taken up again when its end could not be stored', async () => {
      const { wallets, store, sdk, log } = await followed();
      sdk.syncWallet.mockRejectedValueOnce(new SignStoppedError());
      running(store);
      await wallets.requests();
      await wallets.idle();
      expect(store.endRefresh).not.toHaveBeenCalled();
      store.endRefresh.mockRejectedValueOnce(new Error('db down'));
      await wallets.requests();
      await wallets.idle();
      expect(log.messages('warn')).toContain('spark work failed');
      await wallets.requests();
      await wallets.idle();
      expect(store.endRefresh.mock.calls).toEqual([
        ['f1', null],
        ['f1', null],
      ]);
    });

    it('fails when the wallet cannot be opened, unless the service stops', async () => {
      const { wallets, store, loader } = setup();
      loader.load.mockRejectedValueOnce(new Error('down'));
      await wallets.reconcile();
      await wallets.idle();
      expect(store.failRefresh.mock.calls).toEqual([[A, 'unknown']]);
      const stopped = setup();
      stopped.loader.load.mockRejectedValueOnce(new SignStoppedError());
      await stopped.wallets.reconcile();
      await stopped.wallets.idle();
      expect(stopped.store.failRefresh).not.toHaveBeenCalled();
    });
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
