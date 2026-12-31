import { operatorLoginChallenge } from '../support/login-challenge';
import { type SdkInstance, type SdkSignerObject, SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { LOGIN_METHOD, SignBridge, SignJob, SignRequestStore } from '../../../src/sync/spark/sign-bridge';
import type { SparkChainService } from '../../../src/sync/spark/spark-chain-service';
import type { SparkSyncConfig } from '../../../src/sync/spark/spark-config';
import type { SparkSyncStore } from '../../../src/sync/spark/spark-store';
import { SparkWallets } from '../../../src/sync/spark/spark-wallets';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';

const ATTACKERS = ['a1', 'a2', 'a3'].map((suffix) => `00000000-0000-4000-8000-0000000000${suffix}`);
const VICTIM = '00000000-0000-4000-8000-0000000000f1';
/**
 * The devices' login waits this long: so long that no silent device fails on its own while the test runs, however slow
 * the machine. `bridge.stop()` ends the silent logins at the end, so the length costs no time.
 */
const LOGIN_TIMEOUT_MS = 3_600_000;
/** Only ends a hang, such as a victim that waits behind a silent device; no assertion compares a time. */
const HANG_TIMEOUT_MS = 60_000;

type SignRow = { accountId: string; method: string; status: string; answer: unknown; refusal_code: string | null };

/** `spark_sign_request` in memory: only the victim's device answers (at once); the other devices stay silent. */
class SignRows {
  readonly rows = new Map<string, SignRow>();

  async insert(accountId: string, _job: SignJob, _signer: string, method: string): Promise<string> {
    const id = `r${this.rows.size + 1}`;
    const answered = accountId === VICTIM;
    this.rows.set(id, {
      accountId,
      method,
      status: answered ? 'answered' : 'pending',
      answer: answered ? { $bytes: '3045' } : null,
      refusal_code: null,
    });
    return id;
  }

  async read(id: string): Promise<SignRow | undefined> {
    return this.rows.get(id);
  }

  pendingLogins(): string[] {
    return [...this.rows.values()]
      .filter((row) => row.status === 'pending' && row.method === LOGIN_METHOD)
      .map((row) => row.accountId);
  }
}

/**
 * The SDK as a fresh instance with directory storage behaves: building it and reading its info ask the signer nothing,
 * but `updateUserSettings` reaches the operators and, without a cached operator session, asks the device for the login.
 */
function fakeSdkModule() {
  return {
    defaultServerConfig: (network: string) => ({ network }),
    defaultPostgresStorageConfig: (url: string) => ({ url }),
    postgresStorage: (config: unknown) => config,
    SdkBuilder: {
      newWithSigner: (_config: unknown, _breez: SdkSignerObject, spark: SdkSignerObject) => {
        const builder = {
          withChainService: () => builder,
          withFiatService: () => builder,
          withLnurlClient: () => builder,
          withStorageBackend: () => builder,
          withDefaultStorage: async () => builder,
          build: async (): Promise<SdkInstance> => {
            const identity = (await (spark.getIdentityPublicKey as () => Promise<{ bytes: number[] }>)()).bytes;
            return {
              getInfo: async () => ({ identityPubkey: Buffer.from(identity).toString('hex'), balanceSats: 0 }),
              updateUserSettings: async () => {
                await (spark[LOGIN_METHOD] as (challenge: Uint8Array) => Promise<unknown>)(
                  operatorLoginChallenge(Buffer.from(identity).toString('hex')),
                );
              },
              addEventListener: async () => 'listener',
              disconnect: async () => undefined,
            } as unknown as SdkInstance;
          },
        };
        return builder;
      },
    },
  };
}

const CONFIG: Extract<SparkSyncConfig, { enabled: true }> = {
  enabled: true,
  apiKey: 'breez-key',
  storage: { kind: 'directory', path: '/var/lib/spark' },
  sessionLiveSeconds: 60,
  sessionIntervalMs: 5000,
  syncIntervalMs: 30000,
  checkIntervalMs: 3000,
  fullSyncIntervalMs: 60000,
  requestIntervalMs: 2000,
  signTimeoutMs: LOGIN_TIMEOUT_MS,
  loginSignTimeoutMs: LOGIN_TIMEOUT_MS,
  packageLifetimeMs: 300000,
  requestTimeoutMs: 600000,
  maxParallelOpens: 1,
  maxOpenWallets: 200,
};

describe('SparkWallets: a silent device does not hold the shared open limiter', () => {
  jest.setTimeout(HANG_TIMEOUT_MS);

  it('opens the wallet of an answering device while silent devices still wait for their login', async () => {
    const sessions = [...ATTACKERS, VICTIM].map((accountId, index) => ({
      accountId,
      identityPublicKey: `02${(index + 1).toString(16).padStart(2, '0').repeat(32)}`,
    }));
    const signRows = new SignRows();
    const bridge = new SignBridge(signRows as unknown as SignRequestStore, {
      signTimeoutMs: LOGIN_TIMEOUT_MS,
      loginSignTimeoutMs: LOGIN_TIMEOUT_MS,
      pollMs: 10,
    });
    const store = {
      liveSessions: jest.fn(async () => sessions),
      setWalletState: jest.fn(async () => undefined),
      interruptedPublishes: jest.fn(async () => undefined),
      interruptedSwaps: jest.fn(async () => undefined),
      runningRefreshes: jest.fn(async () => []),
    };
    const wallets = new SparkWallets({
      config: CONFIG,
      loader: new SparkSdkLoader(async () => fakeSdkModule()),
      bridge,
      store: store as unknown as SparkSyncStore,
      chain: {} as SparkChainService,
      log: new MemoryLogger(),
    });

    await wallets.reconcile();
    // The sessions come in account order, so all three silent devices are ahead of the victim with one open slot. The
    // victim's wallet opens while no silent device has failed: a victim that waited behind a silent device would never
    // open before the test's hang timeout. A silent device that failed is counted, not timed.
    const failedSilent = () =>
      (store.setWalletState.mock.calls as unknown as [string, { status: string }][]).filter(
        ([account, state]) => account !== VICTIM && state.status === 'failed',
      );
    try {
      // Inside the try: a wait that ends with the test still stops the bridge and the wallets.
      await pollUntil(() => wallets.openAccounts.includes(VICTIM) || failedSilent().length > 0, 10);
      expect(wallets.openAccounts).toEqual([VICTIM]);
      expect(failedSilent()).toEqual([]);
      // Every silent device's login is still waiting, each on its own wallet.
      expect(signRows.pendingLogins()).toEqual(ATTACKERS);
    } finally {
      bridge.stop();
      await wallets.idle();
    }
    expect(store.setWalletState.mock.calls.filter((call) => (call as unknown[])[0] !== VICTIM)).toEqual(
      expect.arrayContaining(
        ATTACKERS.map((account) => [account, { status: 'failed', errorCode: 'stopped' }] as unknown[]),
      ),
    );
    expect(wallets.openAccounts).toEqual([VICTIM]);
  });
});
