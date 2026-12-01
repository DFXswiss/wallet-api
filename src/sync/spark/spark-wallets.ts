import { join } from 'node:path';
import type { SyncLogger } from '../logger';
import { SPARK_NETWORK, SdkInstance, SdkPayment, SdkUnsignedPackage, SparkSdkLoader } from './sdk-port';
import { SignBridge, SignRefusedError, SignTimeoutError, proxySigners, runInJob } from './sign-bridge';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import type { SparkSyncConfig } from './spark-config';
import { LiveSession, ReceiveRequest, SendRequest, SparkSyncStore, StoredPayment } from './spark-store';

type EnabledConfig = Extract<SparkSyncConfig, { enabled: true }>;

/** Payments read per sync; older ones are already stored. */
export const SPARK_PAYMENTS_PER_SYNC = 50;
/** A wallet that failed to open is tried again after this long. */
export const SPARK_REOPEN_AFTER_MS = 60_000;

/**
 * A short, stable code for an error of the SDK or the signer bridge. The SDK's message text is matched, never stored:
 * it may carry addresses or invoice data.
 */
export function sparkErrorCode(error: unknown): string {
  if (error instanceof SignRefusedError) {
    return 'signer-refused';
  }
  if (error instanceof SignTimeoutError) {
    return 'signer-timeout';
  }
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  if (message.includes('insufficient')) {
    return 'insufficient-funds';
  }
  if (message.includes('below the minimum')) {
    return 'below-minimum';
  }
  if (message.includes('expired')) {
    return 'expired';
  }
  if (/invalid|unsupported|parse/.test(message)) {
    return 'invalid-destination';
  }
  return 'unknown';
}

function toNumber(value: bigint | number | undefined): number {
  return value === undefined ? 0 : Number(value);
}

/** The stored form of an SDK payment: what the wallet shows, never a preimage. */
export function toStoredPayment(payment: SdkPayment): StoredPayment {
  const details = payment.details ?? {};
  const htlc = details.htlcDetails as { paymentHash?: unknown } | undefined;
  const keep: Record<string, unknown> = { type: details.type ?? 'unknown' };
  for (const key of ['description', 'invoice', 'destinationPubkey', 'txId', 'vout']) {
    if (details[key] !== undefined) {
      keep[key] = details[key];
    }
  }
  if (typeof htlc?.paymentHash === 'string') {
    keep.paymentHash = htlc.paymentHash;
  }
  return {
    id: payment.id,
    direction: payment.paymentType,
    method: payment.method,
    status: payment.status,
    amountSats: toNumber(payment.amount),
    feeSats: toNumber(payment.fees),
    paidAt: new Date(payment.timestamp * 1000),
    details: keep,
  };
}

type OpenWallet = { sdk: SdkInstance; identityPublicKey: string };

export type SparkWalletsDependencies = {
  config: EnabledConfig;
  loader: SparkSdkLoader;
  bridge: SignBridge;
  store: SparkSyncStore;
  log: SyncLogger;
  now?: () => number;
};

/**
 * One SDK instance per wallet whose device holds a live session (server mode: no background work; the jobs below start
 * sync, claims, receives and sends). An instance is closed as soon as its session ends, so the SDK never waits for a
 * signer that is not there.
 */
export class SparkWallets {
  private readonly open = new Map<string, OpenWallet>();
  private readonly failedAt = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly deps: SparkWalletsDependencies) {
    this.now = deps.now ?? Date.now;
  }

  get openAccounts(): string[] {
    return [...this.open.keys()];
  }

  /** Opens the wallets of new live sessions and closes those whose session has ended or changed identity. */
  async reconcile(): Promise<void> {
    const sessions = await this.deps.store.liveSessions(this.deps.config.sessionLiveSeconds);
    const live = new Map(sessions.map((session) => [session.accountId, session]));
    for (const [accountId, wallet] of [...this.open]) {
      if (live.get(accountId)?.identityPublicKey !== wallet.identityPublicKey) {
        await this.close(accountId);
      }
    }
    for (const session of sessions) {
      const failedAt = this.failedAt.get(session.accountId);
      if (
        this.open.has(session.accountId) ||
        (failedAt !== undefined && this.now() - failedAt < SPARK_REOPEN_AFTER_MS)
      ) {
        continue;
      }
      await this.openWallet(session);
    }
  }

  private async openWallet(session: LiveSession): Promise<void> {
    const { accountId, identityPublicKey } = session;
    await this.deps.store.setWalletState(accountId, { status: 'connecting' });
    let sdk: SdkInstance | undefined;
    try {
      const module = await this.deps.loader.load();
      const config = module.defaultServerConfig(SPARK_NETWORK);
      config.apiKey = this.deps.config.apiKey;
      const signers = proxySigners(this.deps.bridge, accountId, identityPublicKey);
      let builder = module.SdkBuilder.newWithSigner(config, signers.breez, signers.spark);
      const storage = this.deps.config.storage;
      builder =
        storage.kind === 'postgres'
          ? builder.withStorageBackend(module.postgresStorage(module.defaultPostgresStorageConfig(storage.url)))
          : await builder.withDefaultStorage(join(storage.path, identityPublicKey));
      const built = builder;
      sdk = await runInJob({ job: 'session', jobRef: null }, () => built.build());
      const info = await sdk.getInfo({ ensureSynced: false });
      if (info.identityPubkey.toLowerCase() !== identityPublicKey) {
        throw new Error('identity mismatch');
      }
      // Server mode applies no setup by itself (SDK `default_server_config`); private mode is turned on here, never off.
      await sdk.updateUserSettings({ sparkPrivateModeEnabled: true });
      this.open.set(accountId, { sdk, identityPublicKey });
      this.failedAt.delete(accountId);
      await this.deps.store.setWalletState(accountId, { status: 'ready' });
    } catch (error) {
      await sdk?.disconnect().catch(() => undefined);
      this.failedAt.set(accountId, this.now());
      const code =
        error instanceof Error && error.message === 'identity mismatch' ? 'identity-mismatch' : sparkErrorCode(error);
      this.deps.log.warn('spark wallet did not open', { account: accountId, code });
      await this.deps.store.setWalletState(accountId, { status: 'failed', errorCode: code });
    }
  }

  private async close(accountId: string): Promise<void> {
    const wallet = this.open.get(accountId) as OpenWallet;
    this.open.delete(accountId);
    await wallet.sdk.disconnect().catch((error) => this.deps.log.warn('spark wallet did not close cleanly', { error }));
    await this.deps.store.setWalletState(accountId, { status: 'closed' });
  }

  async closeAll(): Promise<void> {
    for (const accountId of [...this.open.keys()]) {
      await this.close(accountId);
    }
  }

  /** Syncs every open wallet (which claims incoming transfers) and stores balance and newest payments. */
  async syncAll(): Promise<void> {
    await Promise.all(
      [...this.open].map(async ([accountId, { sdk }]) => {
        try {
          await runInJob({ job: 'claim', jobRef: null }, async () => {
            await sdk.syncWallet({});
            const info = await sdk.getInfo({ ensureSynced: false });
            const { payments } = await sdk.listPayments({
              offset: 0,
              limit: SPARK_PAYMENTS_PER_SYNC,
              sortAscending: false,
            });
            await this.deps.store.upsertPayments(accountId, payments.map(toStoredPayment));
            await this.deps.store.setWalletState(accountId, {
              status: 'ready',
              balanceSats: toNumber(info.balanceSats),
            });
          });
        } catch (error) {
          this.deps.log.warn('spark wallet did not sync', { account: accountId, code: sparkErrorCode(error) });
        }
      }),
    );
  }

  /** Creates the invoices and addresses of open receive requests of open wallets. */
  async receives(): Promise<void> {
    const requests = (await this.deps.store.openReceives()).filter((request) => this.open.has(request.accountId));
    await this.perAccount(requests, (request) => this.receive(request));
  }

  private async receive(request: ReceiveRequest): Promise<void> {
    const { sdk } = this.open.get(request.accountId) as OpenWallet;
    try {
      const paymentMethod =
        request.method === 'bolt11'
          ? {
              type: 'bolt11Invoice',
              description: request.description ?? '',
              ...(request.amountSats !== null ? { amountSats: request.amountSats } : {}),
            }
          : { type: 'sparkAddress' };
      const { paymentRequest } = await runInJob({ job: 'receive', jobRef: request.id }, () =>
        sdk.receivePayment({ paymentMethod }),
      );
      await this.deps.store.finishReceive(request.id, { paymentRequest });
    } catch (error) {
      await this.deps.store.finishReceive(request.id, { errorCode: sparkErrorCode(error) });
    }
  }

  /** Prepares the packages of requested sends and publishes the signed ones, for open wallets. */
  async sends(): Promise<void> {
    const requests = (await this.deps.store.openSends()).filter((request) => this.open.has(request.accountId));
    await this.perAccount(requests, (request) =>
      request.status === 'requested' ? this.prepare(request) : this.publish(request),
    );
  }

  private async prepare(request: SendRequest): Promise<void> {
    const { sdk } = this.open.get(request.accountId) as OpenWallet;
    try {
      const unsigned = await runInJob({ job: 'send', jobRef: request.id }, async () => {
        const prepareResponse = await sdk.prepareSendPayment({
          paymentRequest: { type: 'input', input: request.destination },
          ...(request.amountSats !== null ? { amount: BigInt(request.amountSats) } : {}),
        });
        return sdk.buildUnsignedTransferPackage({ prepareResponse });
      });
      await this.deps.store.prepareSend(request.id, {
        package: encodeSparkValue(unsigned),
        amountSat: unsigned.amountSat ?? null,
        feeSat: unsigned.feeSat ?? null,
        target: encodeSparkValue(unsigned.target),
        expiresAt: new Date(this.now() + this.deps.config.packageLifetimeMs),
      });
    } catch (error) {
      await this.deps.store.failSend(request.id, sparkErrorCode(error));
    }
  }

  private async publish(request: SendRequest): Promise<void> {
    const { sdk } = this.open.get(request.accountId) as OpenWallet;
    try {
      const unsigned = decodeSparkValue(request.package) as SdkUnsignedPackage;
      const signature = decodeSparkValue(request.signature);
      const result = await runInJob({ job: 'send', jobRef: request.id }, () =>
        sdk.publishSignedTransferPackage({ signedPackage: { unsigned, signature } }),
      );
      const payment = result.payment ?? result.payments?.[0];
      if (payment) {
        await this.deps.store.upsertPayments(request.accountId, [toStoredPayment(payment)]);
      }
      await this.deps.store.publishedSend(request.id, payment?.id ?? null);
    } catch (error) {
      await this.deps.store.failSend(request.id, sparkErrorCode(error));
    }
  }

  /** Runs the requests of one account one after the other, and the accounts side by side. */
  private async perAccount<T extends { accountId: string }>(
    requests: T[],
    work: (request: T) => Promise<void>,
  ): Promise<void> {
    const byAccount = new Map<string, T[]>();
    for (const request of requests) {
      byAccount.set(request.accountId, [...(byAccount.get(request.accountId) ?? []), request]);
    }
    await Promise.all(
      [...byAccount.values()].map(async (list) => {
        for (const request of list) {
          await work(request);
        }
      }),
    );
  }
}
