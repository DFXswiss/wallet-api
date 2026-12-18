import type { SyncLogger } from '../logger';
import {
  SPARK_NETWORK,
  SdkChainService,
  SdkInstance,
  SdkPayment,
  SdkUnsignedPackage,
  SparkSdkLoader,
} from './sdk-port';
import {
  SESSION_JOB,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignStoppedError,
  SignTimeoutError,
  proxySigners,
} from './sign-bridge';
import { SparkSimulatorError } from './simulator/simulator-error';
import type { SparkAddresses } from './spark-addresses';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import { type SparkSyncConfig, lnurlDomainOf } from './spark-config';
import { buildSparkSdk } from './spark-sdk-build';
import { LiveSession, ReceiveRequest, SendRequest, SparkSyncStore, StoredPayment } from './spark-store';

type EnabledConfig = Extract<SparkSyncConfig, { enabled: true }>;

/** Payments read per page of a sync. */
export const SPARK_PAYMENTS_PER_PAGE = 50;
/** A sync reads at most this many pages (the first sync of a wallet with a long history continues in the next ones). */
export const SPARK_MAX_PAYMENT_PAGES = 20;
/** A wallet that failed to open is tried again after this long, twice as long after each further failure in a row. */
export const SPARK_REOPEN_AFTER_MS = 60_000;
/** The longest wait before a wallet that keeps failing to open is tried again. */
export const SPARK_REOPEN_MAX_MS = 30 * 60_000;
/** A failure is forgotten (the next one waits SPARK_REOPEN_AFTER_MS again) once the account has not failed this long. */
export const SPARK_FAILURE_MEMORY_MS = 2 * SPARK_REOPEN_MAX_MS;
/**
 * The idle time: while accounts wait for an instance, an open wallet is not closed as idle before this long after its
 * open or its last receive or send work. Two sync intervals if that is longer (`idleMs`), so the wallet is synced and
 * claims at least once.
 */
export const SPARK_WALLET_IDLE_MS = 2 * 60_000;
/**
 * The lease: while accounts wait for an instance, a wallet open this long is closed also with work going on. The idle
 * time if that is longer (`leaseMs`). A running prepare or a package that may still be signed or published holds a
 * wallet past its lease (see `leaseEnds`).
 */
export const SPARK_WALLET_LEASE_MS = 5 * 60_000;

/** How long a wallet waits before it is opened again after `failures` failed opens in a row. */
export function sparkReopenDelayMs(failures: number): number {
  return Math.min(SPARK_REOPEN_AFTER_MS * 2 ** (failures - 1), SPARK_REOPEN_MAX_MS);
}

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
  if (error instanceof SignStoppedError) {
    return 'stopped';
  }
  if (error instanceof SparkSimulatorError) {
    return error.code;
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

/** The transfer id of a package: the id under which the SDK lists the payment once it is sent. */
function transferId(unsigned: SdkUnsignedPackage): string | null {
  const id = (unsigned.prepareTransfer as { transferId?: unknown } | undefined)?.transferId;
  return typeof id === 'string' ? id : null;
}

/** Runs at most `max` pieces of work at the same time; the others wait in order. */
export class Limiter {
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly max: number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.active++;
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) {
        next();
      } else {
        this.active--;
      }
    }
  }
}

/**
 * One wallet: its SDK instance and its work queue. Everything the jobs do with a wallet runs through the queue, one
 * piece at a time, so a sign request always carries the job that runs (`job`), the SDK never runs two operations of
 * one wallet at once, and the wallet is closed only between two pieces of work.
 */
type Wallet = {
  accountId: string;
  identityPublicKey: string;
  state: 'opening' | 'open' | 'closing';
  sdk?: SdkInstance;
  job: SignJob;
  tail: Promise<void>;
  /** Keys of the work queued or running, so a job does not queue the same work twice. */
  queued: Set<string>;
  /** Where the next sync goes on reading the older payment history; null once all of it is stored. */
  backfillOffset: number | null;
  /** When the wallet was opened: its lease (`leaseMs`) runs from here. */
  openedAt: number;
  /** Until when the wallet is not closed as idle while others wait (idle time after its open or last work). */
  heldUntil: number;
  /**
   * The packages this open prepared that may still be signed or published (send id -> when the package expires);
   * removed once a publish attempt has run to its end (the send is then published, unknown, failed or no longer
   * claimable; an attempt that threw keeps it), or once the store no longer has it prepared or signed (`requests`).
   */
  packages: Map<string, number>;
  /** Prepares running now: each may still store a package, so it holds the wallet like one (`leaseEnds`). */
  preparing: number;
};

export type SparkWalletsDependencies = {
  config: EnabledConfig;
  loader: SparkSdkLoader;
  bridge: SignBridge;
  store: SparkSyncStore;
  chain: SdkChainService;
  log: SyncLogger;
  /** The job `spark.address` (docs/lightning-address.md, section 7); only while the Lightning address is on. */
  addresses?: SparkAddresses;
  now?: () => number;
};

/**
 * One SDK instance per wallet whose device holds a live session (server mode: no background work; the jobs below start
 * sync, claims, receives, sends and, while the Lightning address is on, its register). The jobs only queue work per wallet and return: a slow wallet (a device that takes
 * its time to sign) holds up only its own queue. A wallet is closed when its session ends, once its current work is
 * done; nothing is written for it after that.
 *
 * Opening is fair across accounts: only building the instance, which asks the device nothing, takes one of the
 * `maxParallelOpens` slots; the steps that wait for the device (the operator login) run on the wallet's own queue. A
 * wallet that fails to open waits longer after each failure in a row (`sparkReopenDelayMs`), at most `maxOpenWallets`
 * instances exist at once, and the accounts that have waited longest are opened first; a failure only delays when an
 * account is due, never its place among the waiting.
 *
 * An instance is a lease, not held for the life of a session: while accounts wait for one, the wallets whose lease is
 * over are closed (see `leaseEnds`), as many as the waiting accounts need, and their accounts wait again, behind those
 * that waited before them. So, while no more accounts wait than `maxOpenWallets`, live sessions of other accounts
 * cannot keep a wallet closed for longer than about one lease (`leaseMs`: SPARK_WALLET_LEASE_MS, or the idle time if
 * longer) plus two runs, or longer by the one prepare running on the wallet picked at the end of its lease and that
 * package's lifetime (`packageLifetimeMs`). With more accounts waiting, the wait grows by about one lease per
 * `maxOpenWallets` accounts ahead.
 */
export class SparkWallets {
  private readonly wallets = new Map<string, Wallet>();
  /** Failed opens in a row per account, and when the last one failed. */
  private readonly failures = new Map<string, { count: number; at: number }>();
  /** Since when each account that is due to open has been waiting for a free instance (`maxOpenWallets`). */
  private readonly waitingSince = new Map<string, number>();
  /** Accounts whose live session was refused because another account's wallet holds its identity. */
  private readonly identityRefused = new Set<string>();
  private readonly opens: Limiter;
  private readonly now: () => number;
  /** The idle time and the lease (see the constants): at least two sync intervals each. */
  private readonly idleMs: number;
  private readonly leaseMs: number;

  constructor(private readonly deps: SparkWalletsDependencies) {
    this.now = deps.now ?? Date.now;
    this.opens = new Limiter(deps.config.maxParallelOpens);
    this.idleMs = Math.max(SPARK_WALLET_IDLE_MS, 2 * deps.config.syncIntervalMs);
    this.leaseMs = Math.max(SPARK_WALLET_LEASE_MS, this.idleMs);
  }

  /** Accounts whose wallet is open (not opening, not closing). */
  get openAccounts(): string[] {
    return [...this.wallets.values()].filter((wallet) => wallet.state === 'open').map((wallet) => wallet.accountId);
  }

  /** Resolves once every queued piece of work has run (tests, stop). */
  async idle(): Promise<void> {
    let tails: Promise<void>[];
    do {
      tails = [...this.wallets.values()].map((wallet) => wallet.tail);
      await Promise.all(tails);
    } while ([...this.wallets.values()].some((wallet) => !tails.includes(wallet.tail)));
  }

  /**
   * Opens the wallets of new live sessions and closes those whose session has ended or changed identity. An identity
   * has at most one SDK instance (one tenant of the SDK storage, one operator session): a session on an identity that
   * the wallet of another account holds (opening, open or still closing), or that an earlier session of this run took,
   * is refused (wallet state `failed`, `identity-in-use`) until that wallet is gone. wallet-api allows one open session
   * per identity (`UQ_spark_session_open_identity`); this is the second line. A refused session books no failed open
   * (no backoff) and takes no instance; the other sessions are opened by the rules of the class comment (backoff,
   * `maxOpenWallets`, longer waits first, leases).
   */
  async reconcile(): Promise<void> {
    const sessions = await this.deps.store.liveSessions(this.deps.config.sessionLiveSeconds);
    const live = new Map(sessions.map((session) => [session.accountId, session]));
    for (const wallet of this.wallets.values()) {
      if (live.get(wallet.accountId)?.identityPublicKey !== wallet.identityPublicKey) {
        this.close(wallet);
      }
    }
    for (const accountId of this.identityRefused) {
      if (!live.has(accountId)) {
        this.identityRefused.delete(accountId);
      }
    }
    // One instance per identity, before any open is planned. A refused session is no failed open: it books no failure
    // (no backoff) and takes no instance (`maxOpenWallets`); it is tried again on every run until the holder is gone.
    // The first session of a run on an identity takes it, also when it is not opened in this run (in backoff, or no
    // free instance), so two accounts never race for one identity.
    const holders = new Map([...this.wallets.values()].map((wallet) => [wallet.identityPublicKey, wallet.accountId]));
    const candidates: LiveSession[] = [];
    for (const session of sessions) {
      const holder = holders.get(session.identityPublicKey);
      if (holder !== undefined && holder !== session.accountId) {
        await this.refuseIdentityInUse(session.accountId);
        continue;
      }
      holders.set(session.identityPublicKey, session.accountId);
      this.identityRefused.delete(session.accountId);
      candidates.push(session);
    }
    const now = this.now();
    for (const [accountId, failure] of this.failures) {
      if (now - failure.at >= SPARK_FAILURE_MEMORY_MS) {
        this.failures.delete(accountId);
      }
    }
    const due = candidates.filter((session) => {
      const failure = this.failures.get(session.accountId);
      return (
        !this.wallets.has(session.accountId) &&
        (failure === undefined || now - failure.at >= sparkReopenDelayMs(failure.count))
      );
    });
    // An account waits from the first run that found it due; one that is no longer due stops waiting.
    const dueAccounts = new Set(due.map((session) => session.accountId));
    for (const accountId of this.waitingSince.keys()) {
      if (!dueAccounts.has(accountId)) {
        this.waitingSince.delete(accountId);
      }
    }
    for (const accountId of dueAccounts) {
      if (!this.waitingSince.has(accountId)) {
        this.waitingSince.set(accountId, now);
      }
    }
    const waitedSince = (accountId: string) => this.waitingSince.get(accountId) as number;
    // Stable: the longest wait first, otherwise in the order of the sessions. Failures only decide when an account is
    // due (backoff above), so an account that restarts its session never overtakes one that waits.
    due.sort((a, b) => waitedSince(a.accountId) - waitedSince(b.accountId));
    for (const [index, session] of due.entries()) {
      if (this.wallets.size >= this.deps.config.maxOpenWallets) {
        this.deps.log.warn('spark wallet limit reached', { waiting: due.length - index });
        this.endLeases(now);
        return;
      }
      this.waitingSince.delete(session.accountId);
      this.open(session);
    }
  }

  /** Records once per refusal that the account's session found its identity held by another account's wallet. */
  private async refuseIdentityInUse(accountId: string): Promise<void> {
    if (this.identityRefused.has(accountId)) {
      return;
    }
    this.identityRefused.add(accountId);
    this.deps.log.warn('spark wallet not opened: identity in use by another account', { account: accountId });
    await this.deps.store
      .setWalletState(accountId, { status: 'failed', errorCode: 'identity-in-use' })
      .catch((error) => this.deps.log.warn('spark wallet state not stored', { error }));
  }

  /**
   * The open wallets whose lease ends for the accounts that wait for an instance (`waitingSince`): as many as they need
   * beyond the wallets that are closing already, those open longest first. First the wallets that can close (`close`):
   * no work queued or running since `heldUntil` (a sync does not extend `heldUntil`, but one that is queued or running
   * postpones the close), or open for the lease (`leaseMs`), then also with work going on. No lease ends while a
   * prepare runs on the wallet or a package it prepared may still be signed or published (`packages`): the device may
   * still sign it, and only the open wallet publishes it (an ended session closes the wallet all the same). If those
   * are not enough, wallets past their lease that such a prepare or package holds are picked as well (`held`): they
   * start no further prepare (`prepare`) and close once nothing holds them any more. Every other open wallet, also past
   * its lease, goes on as before.
   */
  private leaseEnds(now: number): { close: Wallet[]; held: Wallet[] } {
    const closing = [...this.wallets.values()].filter((wallet) => wallet.state === 'closing').length;
    const needed = Math.max(0, this.waitingSince.size - closing);
    const open = this.openWallets().sort((a, b) => a.openedAt - b.openedAt);
    const leaseOver = (wallet: Wallet) => now - wallet.openedAt >= this.leaseMs;
    const holds = (wallet: Wallet) =>
      wallet.preparing > 0 || [...wallet.packages.values()].some((expiresAt) => expiresAt > now);
    const close = open
      .filter(
        (wallet) => !holds(wallet) && (leaseOver(wallet) || (wallet.queued.size === 0 && now >= wallet.heldUntil)),
      )
      .slice(0, needed);
    const held = open.filter((wallet) => holds(wallet) && leaseOver(wallet)).slice(0, needed - close.length);
    return { close, held };
  }

  /**
   * Frees instances for the accounts that found none (`leaseEnds`). The close waits for the work that runs; queued work
   * does not run and stays in its table for the next open (a request fails with `no-session` once it has waited for
   * `requestTimeoutMs`). The account is due again in the next run and waits behind the accounts that waited before it.
   */
  private endLeases(now: number): void {
    for (const wallet of this.leaseEnds(now).close) {
      this.deps.log.info('spark wallet lease ended', { account: wallet.accountId });
      this.close(wallet);
    }
  }

  private open(session: LiveSession): void {
    const wallet: Wallet = {
      accountId: session.accountId,
      identityPublicKey: session.identityPublicKey,
      state: 'opening',
      job: SESSION_JOB,
      tail: Promise.resolve(),
      queued: new Set(),
      backfillOffset: 0,
      openedAt: 0,
      heldUntil: 0,
      packages: new Map(),
      preparing: 0,
    };
    this.wallets.set(wallet.accountId, wallet);
    wallet.tail = this.opens
      .run(() => this.buildWallet(wallet))
      .then((sdk) => (sdk ? this.finishOpen(wallet, sdk) : undefined));
  }

  /**
   * Builds the wallet's SDK instance and checks its identity: the part of an open that takes a slot of the shared
   * limiter. Neither step calls a signer method, so no device can hold the slot. Undefined when the open failed or the
   * wallet is closing.
   */
  private async buildWallet(wallet: Wallet): Promise<SdkInstance | undefined> {
    if (wallet.state === 'closing') {
      return undefined;
    }
    const { accountId, identityPublicKey } = wallet;
    let sdk: SdkInstance | undefined;
    try {
      await this.deps.store.setWalletState(accountId, { status: 'connecting' });
      const module = await this.deps.loader.load();
      sdk = await buildSparkSdk(module, {
        network: SPARK_NETWORK,
        apiKey: this.deps.config.apiKey,
        storage: this.deps.config.storage,
        chain: this.deps.chain,
        identityPublicKey,
        signers: proxySigners(this.deps.bridge, accountId, identityPublicKey, () => wallet.job, this.now),
        lnurlDomain: lnurlDomainOf(this.deps.config.lightningAddress),
      });
      // A consistency check only: the proxy signer answers the identity from the session. That the device holds its key
      // is proven when the session starts (wallet-api, SparkService.startSession), and the operators check every
      // signature.
      const info = await sdk.getInfo({ ensureSynced: false });
      if (info.identityPubkey.toLowerCase() !== identityPublicKey) {
        throw new Error('identity mismatch');
      }
      return sdk;
    } catch (error) {
      await this.openFailed(wallet, error, sdk);
      return undefined;
    }
  }

  /**
   * The steps of an open that may wait for the device, on the wallet's own queue and outside the shared limiter, so a
   * silent device delays only its own wallet. A wallet whose session ended meanwhile keeps its instance only to close it.
   */
  private async finishOpen(wallet: Wallet, sdk: SdkInstance): Promise<void> {
    if (wallet.state === 'closing') {
      wallet.sdk = sdk;
      return;
    }
    const { accountId } = wallet;
    try {
      // Server mode applies no setup by itself (SDK `default_server_config`); private mode is turned on here, never off.
      // It reaches the operators, so without a cached operator session it asks the device for the login.
      await sdk.updateUserSettings({ sparkPrivateModeEnabled: true });
      // A publish the sync service did not finish before it stopped is settled from the payments, never repeated.
      await this.deps.store.interruptedPublishes(accountId);
      wallet.sdk = sdk;
      this.failures.delete(accountId);
      if (wallet.state === 'opening') {
        wallet.openedAt = this.now();
        wallet.heldUntil = wallet.openedAt + this.idleMs;
        wallet.state = 'open';
        await this.deps.store.setWalletState(accountId, { status: 'ready' });
      }
    } catch (error) {
      await this.openFailed(wallet, error, sdk);
    }
  }

  private async openFailed(wallet: Wallet, error: unknown, sdk: SdkInstance | undefined): Promise<void> {
    const { accountId } = wallet;
    await sdk?.disconnect().catch(() => undefined);
    this.failures.set(accountId, { count: (this.failures.get(accountId)?.count ?? 0) + 1, at: this.now() });
    this.forget(wallet);
    const code =
      error instanceof Error && error.message === 'identity mismatch' ? 'identity-mismatch' : sparkErrorCode(error);
    this.deps.log.warn('spark wallet did not open', { account: accountId, code });
    if (wallet.state === 'opening') {
      wallet.state = 'closing';
      await this.deps.store
        .setWalletState(accountId, { status: 'failed', errorCode: code })
        .catch((stateError) => this.deps.log.warn('spark wallet state not stored', { error: stateError }));
    }
  }

  private forget(wallet: Wallet): void {
    if (this.wallets.get(wallet.accountId) === wallet) {
      this.wallets.delete(wallet.accountId);
    }
  }

  /** Closes the wallet once its queued work is done; nothing new is queued for it. */
  private close(wallet: Wallet): void {
    if (wallet.state === 'closing') {
      return;
    }
    wallet.state = 'closing';
    wallet.tail = wallet.tail.then(async () => {
      this.forget(wallet);
      if (!wallet.sdk) {
        return;
      }
      await wallet.sdk
        .disconnect()
        .catch((error) => this.deps.log.warn('spark wallet did not close cleanly', { error }));
      await this.deps.store
        .setWalletState(wallet.accountId, { status: 'closed' })
        .catch((error) => this.deps.log.warn('spark wallet state not stored', { error }));
    });
  }

  /** Closes every wallet once its current work is done (the bridge is stopped first, so no work waits for a device). */
  async closeAll(): Promise<void> {
    const wallets = [...this.wallets.values()];
    wallets.forEach((wallet) => this.close(wallet));
    await Promise.all(wallets.map((wallet) => wallet.tail));
  }

  /**
   * Queues `work` on an open wallet as `job`, unless the same work (`key`) is queued or running already. The work runs
   * only while the wallet is still open (not once it is closing); its errors are logged, never thrown into the job.
   * Afterwards the wallet counts as busy for `holdMs` more (`heldUntil`), which keeps it from an idle close while others
   * wait; this applies only within its lease: `holdMs` never extends the lease (`leaseEnds`).
   */
  private enqueue(
    wallet: Wallet,
    key: string,
    job: SignJob,
    holdMs: number,
    work: (sdk: SdkInstance) => Promise<void>,
  ): void {
    if (wallet.queued.has(key)) {
      return;
    }
    wallet.queued.add(key);
    wallet.tail = wallet.tail.then(async () => {
      try {
        if (wallet.state === 'open') {
          wallet.job = job;
          await work(wallet.sdk as SdkInstance);
        }
      } catch (error) {
        this.deps.log.warn('spark work failed', {
          account: wallet.accountId,
          work: job.job,
          code: sparkErrorCode(error),
        });
      } finally {
        wallet.job = SESSION_JOB;
        wallet.queued.delete(key);
        wallet.heldUntil = Math.max(wallet.heldUntil, this.now() + holdMs);
      }
    });
  }

  private openWallets(): Wallet[] {
    return [...this.wallets.values()].filter((wallet) => wallet.state === 'open');
  }

  /** Queues a sync (which claims incoming transfers) of every open wallet; a sync holds no wallet longer. */
  async syncAll(): Promise<void> {
    for (const wallet of this.openWallets()) {
      this.enqueue(wallet, 'sync', { job: 'claim', jobRef: null }, 0, (sdk) => this.sync(wallet, sdk));
    }
  }

  /**
   * Queues the job `spark.address` (`SparkAddresses.run`) on every open wallet: it registers the wallet's Lightning
   * address once, right after the wallet opened for a live session, and does nothing for a wallet whose address is
   * registered or whose next attempt is not due. The register labels the wallet's sign requests `address`, bound to
   * the row, until the work ends.
   */
  async addresses(): Promise<void> {
    const addresses = this.deps.addresses;
    if (!addresses) {
      return;
    }
    for (const wallet of this.openWallets()) {
      this.enqueue(wallet, 'address', { job: 'address', jobRef: null }, 0, (sdk) =>
        addresses.run({
          accountId: wallet.accountId,
          identityPublicKey: wallet.identityPublicKey,
          sdk,
          setJob: (job) => {
            wallet.job = job;
          },
        }),
      );
    }
  }

  /** Syncs the wallet and stores its balance, its new payments and the outcome of sends that was not known. */
  private async sync(wallet: Wallet, sdk: SdkInstance): Promise<void> {
    await sdk.syncWallet({});
    const info = await sdk.getInfo({ ensureSynced: false });
    await this.storePayments(wallet, sdk);
    await this.deps.store.settleSends(wallet.accountId);
    await this.deps.store.setWalletState(wallet.accountId, {
      status: 'ready',
      balanceSats: toNumber(info.balanceSats),
    });
  }

  /**
   * Stores the payments, at most SPARK_MAX_PAYMENT_PAGES pages per sync. First the newest, page by page, until a page
   * holds a payment already stored as final and every payment stored as pending has been read again (so its new status
   * is stored). Then, with the pages left, the older history from where the last sync stopped, until all of it is
   * stored. New payments only push older ones further back, so going on from the old offset reads some twice but none
   * is skipped.
   */
  private async storePayments(wallet: Wallet, sdk: SdkInstance): Promise<void> {
    const pending = await this.deps.store.pendingPaymentIds(wallet.accountId);
    let pages = 0;
    let read = 0;
    while (pages < SPARK_MAX_PAYMENT_PAGES) {
      pages++;
      const page = await this.storePage(wallet.accountId, sdk, read);
      read += SPARK_PAYMENTS_PER_PAGE;
      page.ids.forEach((id) => pending.delete(id));
      if (page.last) {
        wallet.backfillOffset = null;
        return;
      }
      if (page.known && pending.size === 0) {
        break;
      }
    }
    // The pages just read need not be read again by the backfill.
    if (wallet.backfillOffset !== null) {
      wallet.backfillOffset = Math.max(wallet.backfillOffset, read);
    }
    while (wallet.backfillOffset !== null && pages < SPARK_MAX_PAYMENT_PAGES) {
      pages++;
      const page = await this.storePage(wallet.accountId, sdk, wallet.backfillOffset);
      wallet.backfillOffset = page.last ? null : wallet.backfillOffset + SPARK_PAYMENTS_PER_PAGE;
    }
  }

  /** Reads and stores one page of payments, newest first. */
  private async storePage(
    accountId: string,
    sdk: SdkInstance,
    offset: number,
  ): Promise<{ ids: string[]; last: boolean; known: boolean }> {
    const { payments } = await sdk.listPayments({ offset, limit: SPARK_PAYMENTS_PER_PAGE, sortAscending: false });
    const ids = payments.map((payment) => payment.id);
    const known = await this.deps.store.finalPaymentIds(accountId, ids);
    await this.deps.store.upsertPayments(accountId, payments.map(toStoredPayment));
    return {
      ids,
      last: payments.length < SPARK_PAYMENTS_PER_PAGE,
      known: ids.some((id) => known.has(id)),
    };
  }

  /**
   * Queues the open receive and send requests of the open wallets. Each holds its wallet for the idle time; a package
   * that was prepared holds it while it may still be signed or published (`leaseEnds`), so the wallet is still open to
   * publish it once the device has signed. First the packages that can no longer be signed or published (refused by the
   * device, failed, expired, published) stop holding their wallets. A wallet whose lease ends for a waiting account
   * starts no prepare (`prepare`): the send stays requested.
   */
  async requests(): Promise<void> {
    const wallets = new Map(this.openWallets().map((wallet) => [wallet.accountId, wallet]));
    const accounts = [...wallets.keys()];
    if (accounts.length === 0) {
      return;
    }
    // Only the packages asked about are dropped: a prepare may store another one while the store answers.
    const held = [...wallets.values()].flatMap((wallet) => [...wallet.packages.keys()].map((id) => ({ wallet, id })));
    if (held.length > 0) {
      const pending = await this.deps.store.pendingPackages(held.map(({ id }) => id));
      for (const { wallet, id } of held) {
        if (!pending.has(id)) {
          wallet.packages.delete(id);
        }
      }
    }
    for (const request of await this.deps.store.openReceives(accounts)) {
      this.enqueue(
        wallets.get(request.accountId) as Wallet,
        `receive:${request.id}`,
        { job: 'receive', jobRef: request.id },
        this.idleMs,
        (sdk) => this.receive(request, sdk),
      );
    }
    for (const request of await this.deps.store.openSends(accounts)) {
      const wallet = wallets.get(request.accountId) as Wallet;
      const prepare = request.status === 'requested';
      this.enqueue(
        wallet,
        `send:${request.id}:${request.status}`,
        { job: 'send', jobRef: request.id },
        this.idleMs,
        (sdk) =>
          prepare
            ? this.prepare(wallet, request, sdk)
            : // Dropped only once the publish attempt has run to its end; one that threw before (a database error
              // while claiming) keeps the package held, so the next run tries again while the package is pending.
              this.publish(request, sdk).then(() => {
                wallet.packages.delete(request.id);
              }),
      );
    }
  }

  private async receive(request: ReceiveRequest, sdk: SdkInstance): Promise<void> {
    try {
      const paymentMethod =
        request.method === 'bolt11'
          ? {
              type: 'bolt11Invoice',
              description: request.description ?? '',
              ...(request.amountSats !== null ? { amountSats: request.amountSats } : {}),
            }
          : { type: 'sparkAddress' };
      const { paymentRequest } = await sdk.receivePayment({ paymentMethod });
      await this.deps.store.finishReceive(request.id, { paymentRequest });
    } catch (error) {
      await this.deps.store.finishReceive(request.id, { errorCode: sparkErrorCode(error) });
    }
  }

  /**
   * Prepares a send package and stores it for the device to sign. While it runs, the wallet is held (`preparing`); a
   * wallet that is no longer open by the time the package is built (its session ended) stores nothing: no open wallet
   * would publish it, and the send stays requested. A prepare does not start on a wallet whose lease ends for a waiting
   * account (`leaseEnds`), checked when the prepare starts (not when it was queued), so prepares queued one after
   * another cannot hold such a wallet beyond a prepare that already ran when it was picked and that package: the send
   * stays requested. Other wallets past their lease, which no waiting account needs, go on preparing.
   */
  private async prepare(wallet: Wallet, request: SendRequest, sdk: SdkInstance): Promise<void> {
    const ends = this.leaseEnds(this.now());
    if (ends.close.includes(wallet) || ends.held.includes(wallet)) {
      return;
    }
    wallet.preparing++;
    try {
      const prepareResponse = await sdk.prepareSendPayment({
        paymentRequest: { type: 'input', input: request.destination },
        ...(request.amountSats !== null ? { amount: BigInt(request.amountSats) } : {}),
      });
      const unsigned = await sdk.buildUnsignedTransferPackage({ prepareResponse });
      if (wallet.state !== 'open') {
        return;
      }
      const expiresAt = this.now() + this.deps.config.packageLifetimeMs;
      await this.deps.store.prepareSend(request.id, {
        package: encodeSparkValue(unsigned),
        amountSat: unsigned.amountSat ?? null,
        feeSat: unsigned.feeSat ?? null,
        target: encodeSparkValue(unsigned.target),
        paymentId: transferId(unsigned),
        expiresAt: new Date(expiresAt),
      });
      // Only a stored package holds the wallet after its prepare (`leaseEnds`); a failed prepare holds it no longer
      // than other work.
      wallet.packages.set(request.id, expiresAt);
    } catch (error) {
      await this.deps.store.failSend(request.id, sparkErrorCode(error));
    } finally {
      wallet.preparing--;
    }
  }

  /**
   * Publishes a signed package exactly once: the send is claimed (`publishing`) first. A package that cannot even be
   * decoded fails before the claim. Once claimed, any error leaves the outcome `unknown`: the SDK's error text does not
   * tell reliably whether the package reached the operators, so the next syncs settle it from the wallet's payments. A
   * claimed send is never published again.
   */
  private async publish(request: SendRequest, sdk: SdkInstance): Promise<void> {
    let signedPackage: { unsigned: SdkUnsignedPackage; signature: unknown };
    try {
      signedPackage = {
        unsigned: decodeSparkValue(request.package) as SdkUnsignedPackage,
        signature: decodeSparkValue(request.signature),
      };
    } catch {
      await this.deps.store.failSend(request.id, 'invalid-package');
      return;
    }
    if (!(await this.deps.store.claimPublish(request.id))) {
      return;
    }
    let result: Awaited<ReturnType<SdkInstance['publishSignedTransferPackage']>>;
    try {
      result = await sdk.publishSignedTransferPackage({ signedPackage });
    } catch (error) {
      await this.deps.store.unknownSend(request.id, sparkErrorCode(error));
      return;
    }
    const payment = result.payment ?? result.payments?.[0];
    if (payment) {
      await this.deps.store.upsertPayments(request.accountId, [toStoredPayment(payment)]);
    }
    await this.deps.store.publishedSend(request.id, payment?.id ?? null);
  }
}
