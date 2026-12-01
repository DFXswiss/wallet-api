import type { SdkInstance, SdkPayment, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { SignBridge, SignRefusedError, SignTimeoutError, currentJob } from '../../../src/sync/spark/sign-bridge';
import type { SparkSyncConfig } from '../../../src/sync/spark/spark-config';
import type { SparkSyncStore } from '../../../src/sync/spark/spark-store';
import {
  SPARK_PAYMENTS_PER_SYNC,
  SPARK_REOPEN_AFTER_MS,
  SparkWallets,
  sparkErrorCode,
  toStoredPayment,
} from '../../../src/sync/spark/spark-wallets';
import { MemoryLogger } from '../support/fakes';

const A = '00000000-0000-4000-8000-0000000000a1';
const B = '00000000-0000-4000-8000-0000000000b2';
const ID_A = `02${'aa'.repeat(32)}`;
const ID_B = `03${'bb'.repeat(32)}`;
const NOW = 1_800_000_000_000;

const CONFIG: Extract<SparkSyncConfig, { enabled: true }> = {
  enabled: true,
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
};

type FakeSdk = { [K in keyof SdkInstance]: jest.Mock } & { jobs: unknown[] };

function fakeSdk(identity: string): FakeSdk {
  const jobs: unknown[] = [];
  const track = <T>(value: T) =>
    jest.fn(async () => {
      jobs.push(currentJob());
      return value;
    });
  return {
    jobs,
    getInfo: jest.fn(async () => ({ identityPubkey: identity.toUpperCase(), balanceSats: 2500n })),
    syncWallet: track({}),
    listPayments: jest.fn(async () => ({ payments: [payment()] })),
    receivePayment: track({ paymentRequest: 'lnbc1' }),
    prepareSendPayment: track({ prepared: true }),
    buildUnsignedTransferPackage: jest.fn(async () => ({
      type: 'transfer',
      prepareTransfer: { receiverPublicKey: [2] },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'spark', address: 'spark1x' },
    })),
    publishSignedTransferPackage: track({ type: 'paymentSent', payment: payment({ id: 'sent' }) }),
    updateUserSettings: jest.fn(async () => undefined),
    disconnect: jest.fn(async () => undefined),
  };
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
  options: { sessions?: { accountId: string; identityPublicKey: string }[]; storage?: typeof CONFIG.storage } = {},
) {
  const sdks = new Map<string, FakeSdk>([
    [ID_A, fakeSdk(ID_A)],
    [ID_B, fakeSdk(ID_B)],
  ]);
  const builder = {
    signers: [] as unknown[],
    withStorageBackend: jest.fn(),
    withDefaultStorage: jest.fn(),
    build: jest.fn(),
  };
  let identity = ID_A;
  builder.withStorageBackend.mockImplementation(() => builder);
  builder.withDefaultStorage.mockImplementation(async () => builder);
  builder.build.mockImplementation(async () => sdks.get(identity));
  const module = {
    defaultServerConfig: jest.fn((network: string) => ({ network, apiKey: undefined as string | undefined })),
    defaultPostgresStorageConfig: jest.fn((url: string) => ({ connectionString: url })),
    postgresStorage: jest.fn((config: unknown) => ({ postgres: config })),
    SdkBuilder: {
      newWithSigner: jest.fn((_config: unknown, breez: unknown, spark: unknown) => {
        builder.signers.push({ breez, spark });
        return builder;
      }),
    },
  };
  const loader = { load: jest.fn(async () => module) };
  const store: FakeStore = {
    liveSessions: jest.fn(async () => options.sessions ?? [{ accountId: A, identityPublicKey: ID_A }]),
    setWalletState: jest.fn(async () => undefined),
    upsertPayments: jest.fn(async () => undefined),
    openReceives: jest.fn(async () => []),
    finishReceive: jest.fn(async () => undefined),
    openSends: jest.fn(async () => []),
    prepareSend: jest.fn(async () => undefined),
    publishedSend: jest.fn(async () => undefined),
    failSend: jest.fn(async () => undefined),
    expireRequests: jest.fn(async () => undefined),
  };
  const clock = { now: NOW };
  const log = new MemoryLogger();
  const wallets = new SparkWallets({
    config: { ...CONFIG, storage: options.storage ?? CONFIG.storage },
    loader: loader as unknown as SparkSdkLoader,
    bridge: {} as SignBridge,
    store: store as unknown as SparkSyncStore,
    log,
    now: () => clock.now,
  });
  return {
    wallets,
    store,
    module,
    builder,
    loader,
    sdks,
    clock,
    log,
    useIdentity: (next: string) => {
      identity = next;
    },
  };
}

describe('sparkErrorCode and toStoredPayment', () => {
  it.each([
    [new SignRefusedError('policy'), 'signer-refused'],
    [new SignTimeoutError(), 'signer-timeout'],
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

describe('SparkWallets sessions', () => {
  it('opens the wallet of a live session in server mode with proxy signers, Postgres storage and private mode', async () => {
    const { wallets, store, module, builder, sdks } = setup();
    await wallets.reconcile();
    expect(module.defaultServerConfig).toHaveBeenCalledWith('mainnet');
    expect(module.SdkBuilder.newWithSigner).toHaveBeenCalledWith(
      { network: 'mainnet', apiKey: 'breez-key' },
      expect.any(Object),
      expect.any(Object),
    );
    expect(module.postgresStorage).toHaveBeenCalledWith({ connectionString: 'postgres://spark@db/spark' });
    expect(builder.withDefaultStorage).not.toHaveBeenCalled();
    expect(sdks.get(ID_A)?.updateUserSettings).toHaveBeenCalledWith({ sparkPrivateModeEnabled: true });
    expect(store.setWalletState.mock.calls).toEqual([
      [A, { status: 'connecting' }],
      [A, { status: 'ready' }],
    ]);
    expect(wallets.openAccounts).toEqual([A]);
    await wallets.reconcile();
    expect(module.SdkBuilder.newWithSigner).toHaveBeenCalledTimes(1);
  });

  it('keeps the SDK state of each identity in its own directory when storage is a directory', async () => {
    const { wallets, builder } = setup({ storage: { kind: 'directory', path: '/var/lib/spark' } });
    await wallets.reconcile();
    expect(builder.withDefaultStorage).toHaveBeenCalledWith(`/var/lib/spark/${ID_A}`);
  });

  it('refuses an SDK whose identity is not the session identity, and tries again only after a while', async () => {
    const { wallets, store, sdks, clock, useIdentity, log } = setup();
    useIdentity(ID_B);
    sdks.get(ID_B)?.disconnect.mockRejectedValueOnce(new Error('already closed'));
    await wallets.reconcile();
    expect(sdks.get(ID_B)?.disconnect).toHaveBeenCalled();
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'failed', errorCode: 'identity-mismatch' });
    expect(log.messages('warn')).toEqual(['spark wallet did not open']);
    useIdentity(ID_A);
    await wallets.reconcile();
    expect(wallets.openAccounts).toEqual([]);
    clock.now += SPARK_REOPEN_AFTER_MS;
    await wallets.reconcile();
    expect(wallets.openAccounts).toEqual([A]);
  });

  it('reports a wallet that did not open with a code, even if the SDK never started', async () => {
    const { wallets, store, loader } = setup();
    loader.load.mockRejectedValueOnce(new SignTimeoutError());
    await wallets.reconcile();
    expect(store.setWalletState).toHaveBeenLastCalledWith(A, { status: 'failed', errorCode: 'signer-timeout' });
  });

  it('closes a wallet whose session ended or changed identity, also when closing fails', async () => {
    const sessions = [
      { accountId: A, identityPublicKey: ID_A },
      { accountId: B, identityPublicKey: ID_B },
    ];
    const { wallets, store, sdks, useIdentity, log } = setup({ sessions });
    store.liveSessions.mockResolvedValueOnce([sessions[0]]);
    await wallets.reconcile();
    useIdentity(ID_B);
    store.liveSessions.mockResolvedValueOnce([sessions[1]]);
    await wallets.reconcile();
    expect(wallets.openAccounts).toEqual([B]);
    expect(store.setWalletState).toHaveBeenCalledWith(A, { status: 'closed' });
    sdks.get(ID_B)?.disconnect.mockRejectedValueOnce(new Error('gone'));
    await wallets.closeAll();
    expect(wallets.openAccounts).toEqual([]);
    expect(log.messages('warn')).toEqual(['spark wallet did not close cleanly']);
  });
});

describe('SparkWallets jobs', () => {
  async function opened() {
    const context = setup();
    await context.wallets.reconcile();
    context.store.setWalletState.mockClear();
    return { ...context, sdk: context.sdks.get(ID_A) as FakeSdk };
  }

  it('syncs as a claim job and stores balance and payments', async () => {
    const { wallets, store, sdk } = await opened();
    await wallets.syncAll();
    expect(sdk.jobs).toEqual([{ job: 'claim', jobRef: null }]);
    expect(sdk.listPayments).toHaveBeenCalledWith({ offset: 0, limit: SPARK_PAYMENTS_PER_SYNC, sortAscending: false });
    expect(store.upsertPayments).toHaveBeenCalledWith(A, [toStoredPayment(payment())]);
    expect(store.setWalletState).toHaveBeenCalledWith(A, { status: 'ready', balanceSats: 2500 });
  });

  it('logs a failed sync with a code only', async () => {
    const { wallets, sdk, log } = await opened();
    sdk.syncWallet.mockRejectedValueOnce(new Error('connection reset at host'));
    await wallets.syncAll();
    expect(log.entries.at(-1)).toMatchObject({ message: 'spark wallet did not sync', fields: { code: 'unknown' } });
  });

  it('creates invoices and addresses as receive jobs, and fails what the SDK refuses', async () => {
    const { wallets, store, sdk } = await opened();
    store.openReceives.mockResolvedValue([
      { id: 'r1', accountId: A, method: 'bolt11', amountSats: 1000, description: 'tea' },
      { id: 'r2', accountId: A, method: 'bolt11', amountSats: null, description: null },
      { id: 'r3', accountId: A, method: 'sparkAddress', amountSats: null, description: null },
      { id: 'r4', accountId: B, method: 'sparkAddress', amountSats: null, description: null },
    ]);
    sdk.receivePayment.mockResolvedValueOnce({ paymentRequest: 'lnbc1000' });
    sdk.receivePayment.mockResolvedValueOnce({ paymentRequest: 'lnbc' });
    sdk.receivePayment.mockRejectedValueOnce(new SignRefusedError('policy'));
    await wallets.receives();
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

  it('prepares a package as a send job and stores it encoded, with or without an amount', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([
      {
        id: 's1',
        accountId: A,
        destination: 'alice@x',
        amountSats: 1000,
        status: 'requested',
        package: null,
        signature: null,
      },
      {
        id: 's2',
        accountId: A,
        destination: 'lnbc1',
        amountSats: null,
        status: 'requested',
        package: null,
        signature: null,
      },
    ]);
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({
      type: 'transfer',
      prepareTransfer: { challenge: new Uint8Array([1]) },
      amountSat: 1000,
      feeSat: 3,
      target: { type: 'lightning', amount: 5n },
    });
    sdk.buildUnsignedTransferPackage.mockResolvedValueOnce({ type: 'swap' });
    await wallets.sends();
    expect(sdk.prepareSendPayment.mock.calls).toEqual([
      [{ paymentRequest: { type: 'input', input: 'alice@x' }, amount: 1000n }],
      [{ paymentRequest: { type: 'input', input: 'lnbc1' } }],
    ]);
    expect(sdk.jobs).toEqual([
      { job: 'send', jobRef: 's1' },
      { job: 'send', jobRef: 's2' },
    ]);
    expect(store.prepareSend.mock.calls).toEqual([
      [
        's1',
        {
          package: {
            type: 'transfer',
            prepareTransfer: { challenge: { $bytes: '01' } },
            amountSat: 1000,
            feeSat: 3,
            target: { type: 'lightning', amount: { $bigint: '5' } },
          },
          amountSat: 1000,
          feeSat: 3,
          target: { type: 'lightning', amount: { $bigint: '5' } },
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
          expiresAt: new Date(NOW + CONFIG.packageLifetimeMs),
        },
      ],
    ]);
  });

  it('fails a send the SDK cannot prepare', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([
      {
        id: 's1',
        accountId: A,
        destination: 'nonsense',
        amountSats: null,
        status: 'requested',
        package: null,
        signature: null,
      },
    ]);
    sdk.prepareSendPayment.mockRejectedValueOnce(new Error('Invalid input'));
    await wallets.sends();
    expect(store.failSend).toHaveBeenCalledWith('s1', 'invalid-destination');
  });

  it('publishes a signed package decoded, stores its payment, and fails one the SDK refuses', async () => {
    const { wallets, store, sdk } = await opened();
    const signed = (id: string) => ({
      id,
      accountId: A,
      destination: 'x',
      amountSats: null,
      status: 'signed' as const,
      package: { type: 'transfer', prepareTransfer: { challenge: { $bytes: '01' } } },
      signature: { type: 'transfer', signed: { amount: { $bigint: '7' } } },
    });
    store.openSends.mockResolvedValue([signed('s1'), signed('s2'), signed('s3'), signed('s4')]);
    sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'paymentSent', payment: payment({ id: 'sent' }) });
    sdk.publishSignedTransferPackage.mockResolvedValueOnce({
      type: 'paymentsSent',
      payments: [payment({ id: 'batch' })],
    });
    sdk.publishSignedTransferPackage.mockResolvedValueOnce({ type: 'swapCompleted' });
    sdk.publishSignedTransferPackage.mockRejectedValueOnce(new Error('transfer expired'));
    await wallets.sends();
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
    expect(store.failSend).toHaveBeenCalledWith('s4', 'expired');
  });

  it('leaves requests of accounts without an open wallet alone', async () => {
    const { wallets, store, sdk } = await opened();
    store.openSends.mockResolvedValue([
      {
        id: 's1',
        accountId: B,
        destination: 'x',
        amountSats: null,
        status: 'requested',
        package: null,
        signature: null,
      },
    ]);
    await wallets.sends();
    expect(sdk.prepareSendPayment).not.toHaveBeenCalled();
    expect(store.failSend).not.toHaveBeenCalled();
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
      log: context.log,
    });
    context.loader.load.mockRejectedValueOnce(new Error('down'));
    await wallets.reconcile();
    await wallets.reconcile();
    expect(context.loader.load).toHaveBeenCalledTimes(1);
  });
});
