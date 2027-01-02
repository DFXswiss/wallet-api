import type { BalanceReloadSource } from '../balances/balance-reloads';
import type { SyncLogger } from '../logger';
import { ClaimLeavesError } from './claim-leaves';
import { IncomingChecks, WaitingSource, WalletChecks, newWalletChecks } from './incoming-checks';
import { Limiter } from './limiter';
import {
  SPARK_NETWORK,
  SdkChainService,
  SdkInstance,
  SdkPayment,
  SdkSignerObject,
  SdkUnsignedPackage,
  SparkSdkLoader,
} from './sdk-port';
import {
  ANSWER_TOO_LARGE_REFUSAL,
  LEAF_LIMIT_REFUSAL,
  LOGIN_METHOD,
  MAX_SIGN_LEAVES,
  SESSION_JOB,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignStoppedError,
  SignTimeoutError,
  proxySigners,
  signLeafCount,
} from './sign-bridge';
import {
  LeafContext,
  LeafStore,
  RenewContext,
  SIGN_CONTEXT_REFUSAL,
  SignContext,
  SignPurpose,
  claimContext,
  leafContext,
  minimalSwapLeaves,
  parentNodeId,
  renewContext,
  signLeaf,
  swapRefusal,
  transferLeafIds,
} from './sign-context';
import { sparkReceiveNetwork, storedSendNetwork } from '../../spark/spark-networks';
import type { SparkAddresses } from './spark-addresses';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import { type SparkSyncConfig, lnurlDomainOf } from './spark-config';
import type { StoredLeafKeys } from './spark-leaf-key-store';
import { buildSparkSdk, sparkSdkConfig } from './spark-sdk-build';
import { ConfirmedSwap, LiveSession, ReceiveRequest, SendRequest, SparkSyncStore, StoredPayment } from './spark-store';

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
/**
 * The longest a due sync of a wallet waits for its sends: from when it was queued (`queueSync`), a sync waits while
 * a send of the wallet is queued or runs, and while a package it prepared waits for its signature or a prepared swap
 * for its confirmation (`signWait`, at most this long after the prepare, or after the swap that stored the package).
 * Once it has waited this long it runs next, after the work that runs, whatever else waits. The queue checks this when a job runs (`schedule`), so a held sync starts at
 * most this long after it was queued, plus the piece that runs and up to one `spark.requests` interval
 * (`SPARK_REQUEST_INTERVAL_SECONDS`). A running piece of work, a claim included, is never interrupted.
 */
export const SPARK_SYNC_WAIT_MS = 30_000;
/** A sync whose balance did not change gets a log line only when it waited or took at least this long. */
export const SPARK_SYNC_LOG_MS = 1_000;

/** How long a wallet waits before it is opened again after `failures` failed opens in a row. */
export function sparkReopenDelayMs(failures: number): number {
  return Math.min(SPARK_REOPEN_AFTER_MS * 2 ** (failures - 1), SPARK_REOPEN_MAX_MS);
}

/**
 * The refusals that say a signature could not be had because of its size, each an error code of its own: `leaf-limit`
 * (the proxy signer's leaf cap, `MAX_SIGN_LEAVES`: no sign request was written) and `answer-too-large` (the device
 * refused a sign request after wallet-api answered its answer with 413 `SparkAnswerTooLarge`). Neither changes when
 * the same request is tried again, so a send ends with it (`failed`) and a sync reports it with the wallet state.
 */
export const SIZE_REFUSALS: ReadonlySet<string> = new Set([LEAF_LIMIT_REFUSAL, ANSWER_TOO_LARGE_REFUSAL]);

/** The wallet state's error code for a claim that a size refusal stopped: `claim-leaf-limit`, `claim-answer-too-large`. */
export const claimRefusalCode = (code: string): string => `claim-${code}`;

/** A send whose package covers more leaves than a device is asked to sign (`MAX_SIGN_LEAVES`); it is never stored. */
export class LeafLimitError extends Error {
  constructor() {
    super('leaf limit');
  }
}

/**
 * The refusals of a signer call that name the end of the work they stop, each an error code of its own: the size
 * refusals, and `sign-context` (the sync service has no leaf data to hand over with the request, so no sign request
 * was written; `SIGN_CONTEXT_REFUSAL`).
 */
export const NAMED_REFUSALS: ReadonlySet<string> = new Set([...SIZE_REFUSALS, SIGN_CONTEXT_REFUSAL]);

/** A prepare ended with a package the sync service does not hand to a device (`unsupported-package`). */
export class UnsupportedPackageError extends Error {
  constructor() {
    super('unsupported package');
  }
}

/** The error code of a send whose confirmed leaf swap did not run to its end, with an unknown outcome. */
export const SWAP_INTERRUPTED_CODE = 'swap-interrupted';

/**
 * The error codes of a send that ends before a device is asked to sign, besides `leaf-limit`, `unsupported-package`
 * and `sign-context`:
 * - `package-value`: the leaves of the package are not worth exactly amount plus fee, which is the only package a
 *   device signs;
 * - `swap-cap`, `swap-not-minimal`: the leaf swap the send needs is one the device refuses (`swapRefusal`), at the
 *   prepare; at the confirmation a swap built anew that the device would refuse is offered anew instead;
 * - `swap-changed`: after the confirmed swap, the package is not the payment the user confirmed (another amount or
 *   fee). Before the swap such a send is offered anew instead (`reofferSwap`): nothing is signed and it does not end;
 * - `swap-incomplete`: after its one swap the wallet's leaves still do not add up to the amount;
 * - `swap-interrupted` (`SWAP_INTERRUPTED_CODE`): the swap did not run to its end and its outcome is unknown: the
 *   publish of the signed swap failed, or (set by the store when the wallet opens) the sync service stopped between
 *   taking the confirmation and storing the package. What the swap moved comes back with a later sync.
 */
export class SendEndError extends Error {
  constructor(readonly code: string) {
    super(`send ended: ${code}`);
  }
}

/**
 * A short, stable code for an error of the SDK or the signer bridge. The SDK's message text is matched, never stored:
 * it may carry addresses or invoice data.
 */
export function sparkErrorCode(error: unknown): string {
  if (error instanceof UnsupportedPackageError) {
    return 'unsupported-package';
  }
  if (error instanceof LeafLimitError) {
    return LEAF_LIMIT_REFUSAL;
  }
  if (error instanceof SendEndError) {
    return error.code;
  }
  if (error instanceof SignRefusedError) {
    return NAMED_REFUSALS.has(error.code) ? error.code : 'signer-refused';
  }
  if (error instanceof SignTimeoutError) {
    return 'signer-timeout';
  }
  if (error instanceof SignStoppedError) {
    return 'stopped';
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

/**
 * A piece of work waiting in a wallet's queue. `work` is the user's work (receive, send) and runs in the order it was
 * queued; `sync` is a sync (`queueSync`), which waits for it (`SPARK_SYNC_WAIT_MS`); `store` is what a sync stores after
 * its claim (`storeSync`), which runs after the work that waits and before any new sync, also on a wallet that is
 * closing; `address` is the register of the Lightning address, which runs only when nothing else waits: it may wait for
 * the device for `SPARK_SIGN_TIMEOUT_SECONDS`, and nobody waits for it.
 */
type QueuedWork = {
  key: string;
  kind: 'work' | 'sync' | 'store' | 'address';
  job: SignJob;
  holdMs: number;
  /** When the work was queued (`now`): how long it waited, and when a sync has waited long enough. */
  queuedAt: number;
  run: (sdk: SdkInstance, waitedMs: number) => Promise<void>;
};

/** The label of a sync's sign requests: a sync claims incoming transfers. */
const SYNC_JOB: SignJob = { job: 'claim', jobRef: null };

/**
 * The signer calls a step of a send hands to the device while it runs, for its log line (`logSendStep`). A call counts
 * from when the proxy signer hands it to the bridge, which writes its sign request, until it returns or throws; calls
 * the proxy signer refuses itself never reach the bridge and do not count.
 */
type SignTiming = {
  /** When the first call began; undefined while there was none. */
  firstAt?: number;
  /** When the last call that left none open ended; undefined while there was none. */
  lastEndAt?: number;
  calls: number;
  /** Calls that were operator or service provider logins (`signAuthenticationChallenge`, labelled `session`). */
  logins: number;
  /** Calls open now, and since when at least one is open. */
  open: number;
  openSince: number;
  /** The time with at least one call open, closed spans only (calls may overlap: the early leaf keys of a claim). */
  waitMs: number;
};

/** When a step of a send was queued and when it became due, for its log line (`logSendStep`). */
type StepTimes = {
  /** How long the step waited in the wallet's queue. */
  waitedMs: number;
  /**
   * When the send became due for this step, on this service's clock: the request (prepare), the user's confirmation of
   * its swap (swap), the device's signature (publish). Null when the store did not say.
   */
  readyAt: number | null;
};

/**
 * One wallet: its SDK instance and its work queue. Everything the jobs do with a wallet runs through the queue, one
 * piece at a time, so a sign request always carries the job that runs (`job`), the SDK never runs two operations of
 * one wallet at once, and the wallet is closed only between two pieces of work. Which piece runs next is `nextWork`.
 */
type Wallet = {
  accountId: string;
  identityPublicKey: string;
  state: 'opening' | 'open' | 'closing';
  sdk?: SdkInstance;
  /**
   * The proxy signers of the wallet's SDK instance; the sync service asks them itself only for a leaf swap, and names
   * the leaves of a package it publishes (`namePackage`).
   */
  signers?: { spark: SdkSignerObject; namePackage?: (leafIds: readonly string[]) => void };
  job: SignJob;
  /**
   * The named refusal (`NAMED_REFUSALS`) of a signer call during the work that runs now, or null: the SDK passes a
   * signer's error on as text of its own, so the work reads the code here. Cleared when a piece of work starts.
   */
  refusal: string | null;
  tail: Promise<void>;
  /** The work that waits, in the order it was queued. */
  waiting: QueuedWork[];
  /** True while a run of the queue (`drain`) is on the tail: it takes up work queued meanwhile. */
  draining: boolean;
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
  /**
   * The sends of `packages` whose package waits for its signature or whose swap waits for its confirmation, each until
   * when a sync waits for it (`SPARK_SYNC_WAIT_MS` after its prepare, counted again from the swap that stored its
   * package); dropped with its package.
   */
  signWait: Map<string, number>;
  /**
   * True while the outcome of a send waits for a sync (`settleSends`): from the open (which marks interrupted publishes
   * and swaps) and after a publish that ended `unknown` or a swap that ended `swap-interrupted`, until a sync stored
   * the payments. Such a sync does not wait for a signature (`signWait`); it still runs after queued sends.
   */
  settle: boolean;
  /** Raised each time `settle` is set, so a store step clears only what was set before its claim (`markSettle`). */
  settleMark: number;
  /** Prepares running now: each may still store a package, so it holds the wallet like one (`leaseEnds`). */
  preparing: number;
  /**
   * The balance the last sync of this open stored, to tell whether the next one changed it; unknown until the first
   * sync of this open.
   */
  balanceSats?: number;
  /**
   * True while something may be stored that `balanceOrPaymentsChanged` was not called for yet: from the open (what an
   * earlier open stored last is not known), from a publish, which may store a payment outside a sync, and from right
   * before a sync stores its payments, so one that fails from there on is made up for by the next. False once a sync has
   * stored its payments and the balance.
   */
  unreported: boolean;
  /** The signer calls of the step of a send that runs now; undefined while no such step runs. */
  timing?: SignTiming;
  /** What the checks for incoming transfers know of the wallet (`incoming-checks.ts`). */
  checks: WalletChecks;
  /** The reloads of the balances the last sync of this open began for. */
  reloads: readonly string[];
};

/**
 * Answers the context entries of the leaves a `prepareClaim` request brings to the wallet `identityPublicKey`, by
 * leaf id. They are the leaves of a pending transfer, which the wallet does not hold yet, so they are not in the
 * SDK's leaf store; the sync service asks the operators for them (`claim-leaves.ts`, docs/spark-spike.md, 6.3).
 */
export type ClaimLeafSource = (identityPublicKey: string, request: unknown) => Promise<Map<string, unknown>>;

export type SparkWalletsDependencies = {
  config: EnabledConfig;
  loader: SparkSdkLoader;
  bridge: SignBridge;
  store: SparkSyncStore;
  chain: SdkChainService;
  log: SyncLogger;
  /**
   * The SDK's store of the wallets' own leaves, for the sign context of sends and leaf swaps. Without it (the SDK
   * keeps its state in a directory) no context can be handed over, and a send ends `sign-context`.
   */
  leaves?: LeafStore;
  /**
   * Makes the source of the leaves of pending transfers, for the sign context of claims, from the configuration the
   * SDK instances are built with (it names the operators). Without a source a claim ends `sign-context`.
   */
  claimLeaves?: (sdkConfig: unknown) => ClaimLeafSource | undefined;
  /**
   * Makes, from the same configuration, the source that says which transfers wait for a wallet (`checkIncoming`).
   * Without one every run of `spark.sync` syncs every wallet.
   */
  waitingTransfers?: (sdkConfig: unknown) => WaitingSource | undefined;
  /** The job `spark.address` (docs/lightning-address.md, section 7); only while the Lightning address is on. */
  addresses?: SparkAddresses;
  /**
   * The switches of the networks Spark and Lightning of the environment (README.md, "Wallet networks"): an open receive
   * or send of a network that is off is not run. It is then treated like any request no wallet takes up: the requests
   * job fails it with `no-session` after `SPARK_REQUEST_TIMEOUT_SECONDS`, and a prepared or signed package expires at
   * its `expires_at` (`SparkSyncStore.expireRequests`). The session, the sync and the claims of a wallet serve both
   * networks and run while the spark family is on. Absent: both networks run.
   */
  networks?: { spark: boolean; lightning: boolean };
  /**
   * The stored leaf public keys (`spark_leaf_key`), the second level of the proxy signers' leaf key cache. Without it a
   * leaf key lives only as long as the wallet's instance and is asked for again after a reopen.
   */
  leafKeys?: StoredLeafKeys;
  /**
   * Called after a sync that changed the stored balance (the first one included) or a stored payment, once the payments
   * and the balance are stored: the total and the history of the account can be computed again (the jobs `portfolio`
   * and `history.match`). A sync that finds nothing changed calls it as well while something may have been stored
   * before that was not reported (`unreported`): after an open, a publish, or a sync that failed while it stored.
   */
  balanceOrPaymentsChanged?: () => void;
  /** The reloads of the balances accounts asked for (`takeReloads`). */
  balanceReloads?: BalanceReloadSource;
  now?: () => number;
};

/** The amount and the fee of a package, when it names both as numbers. */
function packageAmounts(unsigned: SdkUnsignedPackage): { amountSat: number; feeSat: number } {
  const { amountSat, feeSat } = unsigned;
  if (typeof amountSat !== 'number' || typeof feeSat !== 'number') {
    throw new UnsupportedPackageError();
  }
  return { amountSat, feeSat };
}

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/** The SDK's prepare of a send: its destination, and its amount when the request names one. */
function prepareSendPayment(sdk: SdkInstance, request: SendRequest): Promise<unknown> {
  return sdk.prepareSendPayment({
    paymentRequest: { type: 'input', input: request.destination },
    ...(request.amountSats !== null ? { amount: BigInt(request.amountSats) } : {}),
  });
}

/** The leaf swap of a send: the SDK's `swap` package over the leaves to give away, and what the user confirms. */
type SwapPlan = { unsigned: SdkUnsignedPackage; amountSat: number; feeSat: number; swapSats: number };

/**
 * One SDK instance per wallet whose device holds a live session (server mode: no background work; the jobs below start
 * sync, claims, receives, sends and, while the Lightning address is on, its register). The jobs only queue work per wallet and return: a slow wallet (a device that takes
 * its time to sign) holds up only its own queue. A wallet is closed when its session ends, once its current work is
 * done; nothing is written for it after that.
 *
 * The order of a wallet's queue (`nextWork`): one piece at a time, never interrupted. The user's work (receives, the
 * prepare, swap and publish of sends) runs in the order it was queued, before a due sync; the address register runs
 * last, only when nothing else waits, so after the sync the open queues;
 * a sync also waits while a package of the wallet waits for its signature or a swap for its confirmation. A sync waits
 * at most `SPARK_SYNC_WAIT_MS` from when it was queued (`queueSync`), then it runs
 * next, so sends in a row or a send left open hold back the claims of incoming payments by at most that long, plus the
 * piece that runs and up to one `spark.requests` interval, the job run that finds the wait over. What a sync stores
 * after its claim is a piece of its own, which a send queued during the claim goes before.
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
  /** The source of claim leaves: undefined until the SDK is loaded, null when there is none. */
  private claimSource?: ClaimLeafSource | null;
  private readonly opens: Limiter;
  private readonly incoming: IncomingChecks<Wallet>;
  private readonly now: () => number;
  /** The idle time and the lease (see the constants): at least two sync intervals each. */
  private readonly idleMs: number;
  private readonly leaseMs: number;

  constructor(private readonly deps: SparkWalletsDependencies) {
    this.now = deps.now ?? Date.now;
    this.opens = new Limiter(deps.config.maxParallelOpens);
    this.incoming = new IncomingChecks<Wallet>({
      checkIntervalMs: deps.config.checkIntervalMs,
      syncIntervalMs: deps.config.syncIntervalMs,
      fullSyncIntervalMs: deps.config.fullSyncIntervalMs,
      openWallets: () => this.openWallets(),
      syncing: (wallet) => wallet.queued.has('sync'),
      queueSync: (wallet) => this.queueSync(wallet),
      log: deps.log,
      // Only durations are measured there, so a step of the wall clock must not move them.
      now: deps.now ?? (() => performance.now()),
    });
    this.idleMs = Math.max(SPARK_WALLET_IDLE_MS, 2 * deps.config.syncIntervalMs);
    this.leaseMs = Math.max(SPARK_WALLET_LEASE_MS, this.idleMs);
  }

  /** Accounts whose wallet is open (not opening, not closing). */
  get openAccounts(): string[] {
    return [...this.wallets.values()].filter((wallet) => wallet.state === 'open').map((wallet) => wallet.accountId);
  }

  /**
   * Resolves once no run of a wallet's queue is on its tail (tests, stop). A sync still waiting (held by `signWait`, or
   * able to run because its wait ended) runs only when a later job run calls `schedule`.
   */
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
    // Taken before the sessions are read: a reload that arrives during that read may belong to a session that started
    // during it too, which this list of the sessions does not hold. It waits for the next run, which reads both anew.
    const reloads = this.deps.balanceReloads?.pending() ?? [];
    const sessions = await this.deps.store.liveSessions(this.deps.config.sessionLiveSeconds);
    const live = new Map(sessions.map((session) => [session.accountId, session]));
    for (const wallet of this.wallets.values()) {
      if (live.get(wallet.accountId)?.identityPublicKey !== wallet.identityPublicKey) {
        this.close(wallet);
      }
    }
    this.takeReloads(live, reloads);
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

  /**
   * The reloads of the balances accounts asked for. Only an open wallet can be compared with the operators, and only the
   * device of a live session opens one: an account without such a session has nothing to compare here, which answers its
   * reload. An open wallet is synced at once, or right after the sync that runs (`syncForLaterReloads`). One that is not
   * open yet is synced when it opens, and one whose sync failed by the next runs of `spark.sync`; until then its reload
   * stays open. `reloads` are the pending ones as they were before `live` was read.
   */
  private takeReloads(
    live: ReadonlyMap<string, LiveSession>,
    reloads: readonly { key: string; accountId: string }[],
  ): void {
    for (const { key, accountId } of reloads) {
      const wallet = this.wallets.get(accountId);
      if (!live.has(accountId)) {
        this.deps.balanceReloads?.answered(key);
      } else if (wallet?.state === 'open' && !wallet.reloads.includes(key)) {
        this.queueSync(wallet);
      }
    }
  }

  /** The reloads the account of the wallet waits for. */
  private reloadsOf({ accountId }: Wallet): string[] {
    const pending = this.deps.balanceReloads?.pending() ?? [];
    return pending.filter((reload) => reload.accountId === accountId).map(({ key }) => key);
  }

  /**
   * A sync has stored what it read: queues the next one at once when the account asked for a reload that this sync did
   * not begin for (`wallet.reloads`). Such a reload arrived while the sync was queued or ran, when `takeReloads` could
   * queue none (the key of the sync was taken), and the read of that sync may be older than it. The next sync begins for
   * it, so no further one follows. A wallet that is closing is synced no more.
   */
  private syncForLaterReloads(wallet: Wallet): void {
    if (wallet.state === 'open' && this.reloadsOf(wallet).some((key) => !wallet.reloads.includes(key))) {
      this.queueSync(wallet);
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
      refusal: null,
      tail: Promise.resolve(),
      waiting: [],
      draining: false,
      queued: new Set(),
      backfillOffset: 0,
      openedAt: 0,
      heldUntil: 0,
      packages: new Map(),
      signWait: new Map(),
      settle: true,
      settleMark: 0,
      preparing: 0,
      unreported: true,
      checks: newWalletChecks(),
      reloads: [],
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
      // The sources that ask the operators are made once, from the configuration every instance is built with.
      const lnurlDomain = lnurlDomainOf(this.deps.config.lightningAddress);
      if (this.claimSource === undefined) {
        const sdkConfig = sparkSdkConfig(module, {
          network: SPARK_NETWORK,
          apiKey: this.deps.config.apiKey,
          lnurlDomain,
        });
        this.claimSource = this.deps.claimLeaves?.(sdkConfig) ?? null;
        this.incoming.source = this.deps.waitingTransfers?.(sdkConfig);
      }
      const signers = proxySigners(
        this.timedBridge(wallet),
        accountId,
        identityPublicKey,
        () => wallet.job,
        ({ code }) => {
          if (NAMED_REFUSALS.has(code)) {
            wallet.refusal = code;
          }
        },
        (purpose, leafIds, request) => this.requestContext(identityPublicKey, purpose, leafIds, request),
        this.now,
        this.deps.leafKeys,
      );
      sdk = await buildSparkSdk(module, {
        network: SPARK_NETWORK,
        apiKey: this.deps.config.apiKey,
        storage: this.deps.config.storage,
        chain: this.deps.chain,
        identityPublicKey,
        signers,
        lnurlDomain,
      });
      wallet.signers = signers;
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
   * The bridge as the proxy signers of `wallet` use it: each call goes to the bridge unchanged, and while a step of a
   * send runs (`wallet.timing`) it is counted and timed for the step's log line. Nothing else changes: the same
   * arguments, the same answer or error, the same order.
   */
  private timedBridge(wallet: Wallet): SignBridge {
    const bridge = this.deps.bridge;
    const timed: Pick<SignBridge, 'call'> = {
      call: async (...args: Parameters<SignBridge['call']>) => {
        const timing = wallet.timing;
        if (timing) {
          const now = this.now();
          timing.firstAt ??= now;
          timing.calls++;
          if (args[3] === LOGIN_METHOD) {
            timing.logins++;
          }
          if (timing.open++ === 0) {
            timing.openSince = now;
          }
        }
        try {
          return await bridge.call(...args);
        } finally {
          if (timing && --timing.open === 0) {
            timing.lastEndAt = this.now();
            timing.waitMs += timing.lastEndAt - timing.openSince;
          }
        }
      },
    };
    return timed as SignBridge;
  }

  /**
   * The steps of an open that may wait for the device, on the wallet's own queue and outside the shared limiter, so a
   * silent device delays only its own wallet. A wallet whose session ended meanwhile keeps its instance only to close it.
   * Once `ready` is stored, a sync of the wallet is queued (`queueSync`), so what arrived while it was closed is stored
   * without waiting for `spark.sync`.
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
      // A leaf swap the sync service did not finish before it stopped is not carried out a second time.
      await this.deps.store.interruptedSwaps(accountId);
      wallet.sdk = sdk;
      this.failures.delete(accountId);
      if (wallet.state === 'opening') {
        wallet.openedAt = this.now();
        wallet.heldUntil = wallet.openedAt + this.idleMs;
        wallet.state = 'open';
        await this.deps.store.setWalletState(accountId, { status: 'ready' });
        // The session may have ended while the state was stored: a wallet that is closing gets no sync.
        if (this.openWallets().includes(wallet)) {
          this.queueSync(wallet);
        }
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

  /**
   * Closes the wallet once the piece that runs (and the store step of a sync whose claim ran) is done; other queued
   * work, a held sync included, is dropped (`nextWork`), nothing new is queued for it, and its check ends at once.
   */
  private close(wallet: Wallet): void {
    if (wallet.state === 'closing') {
      return;
    }
    wallet.state = 'closing';
    this.incoming.stop(wallet);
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
    run: (sdk: SdkInstance, waitedMs: number) => Promise<void>,
    kind: 'work' | 'sync' | 'address' = 'work',
  ): void {
    if (!wallet.queued.has(key)) {
      wallet.queued.add(key);
      wallet.waiting.push({ key, kind, job, holdMs, queuedAt: this.now(), run });
    }
    this.schedule(wallet);
  }

  /**
   * Puts a run of the wallet's queue on its tail, unless one is there already (it takes up what is queued meanwhile).
   * Also called by the jobs for work that waits, so a sync that waited for a prepared send starts once its wait is over.
   */
  private schedule(wallet: Wallet): void {
    if (wallet.draining || wallet.waiting.length === 0) {
      return;
    }
    wallet.draining = true;
    wallet.tail = wallet.tail.then(() => this.drain(wallet));
  }

  /** Runs the wallet's queued work, one piece at a time, as long as a piece may run now (`nextWork`). */
  private async drain(wallet: Wallet): Promise<void> {
    try {
      for (let next = this.nextWork(wallet); next; next = this.nextWork(wallet)) {
        await this.runWork(wallet, next);
      }
    } finally {
      // No await between the last `nextWork` and here: work queued after it finds no run on the tail and adds one.
      wallet.draining = false;
    }
  }

  /**
   * The piece of work to run next, or none for now. On a wallet that is closing, only the rest of a sync that ran is
   * stored (`store`); other work is dropped, as before, and stays in its table for the next open. On an open wallet:
   * 1. a sync that has waited `SPARK_SYNC_WAIT_MS` since it was queued, so that sends in a row cannot hold it back
   *    for longer;
   * 2. otherwise the work of the user (receives, sends) and what a sync stores after its
   *    claim, in the order they were queued: the store step waits for the work queued before it (work queued during
   *    its claim, and work an overdue sync went ahead of), and work queued after the claim ended waits behind it;
   * 3. then a due sync, unless a package of the wallet waits for its signature or a swap for its confirmation
   *    (`signWait`); the jobs ask again in their next runs (`schedule`), so the sync starts once that wait is over. A
   *    sync that the outcome of a send waits for (`settle`) does not wait for a signature;
   * 4. the register of the Lightning address, only when nothing else waits, a held sync included: a device that leaves
   *    its request open must hold back neither a balance nor a payment that waits already.
   */
  private nextWork(wallet: Wallet): QueuedWork | undefined {
    if (wallet.state !== 'open') {
      for (const dropped of wallet.waiting.filter((work) => work.kind !== 'store')) {
        wallet.queued.delete(dropped.key);
      }
      wallet.waiting = wallet.waiting.filter((work) => work.kind === 'store');
      return wallet.waiting[0];
    }
    const now = this.now();
    const sync = wallet.waiting.find((work) => work.kind === 'sync');
    if (sync && now - sync.queuedAt >= SPARK_SYNC_WAIT_MS) {
      return sync;
    }
    // Work and the store step in the order they were queued: work queued after the store step waits behind it, so
    // work that keeps arriving cannot starve it.
    const next = wallet.waiting.find((work) => work.kind === 'work' || work.kind === 'store');
    if (next) {
      return next;
    }
    if (sync) {
      const waitsForDevice = !wallet.settle && [...wallet.signWait.values()].some((until) => until > now);
      return waitsForDevice ? undefined : sync;
    }
    // Only the register of the address is left, or nothing.
    return wallet.waiting[0];
  }

  /**
   * Runs one piece of work as its job. Its errors are logged, never thrown into the job. Afterwards the wallet counts as
   * busy for its `holdMs` more (`heldUntil`).
   */
  private async runWork(wallet: Wallet, work: QueuedWork): Promise<void> {
    wallet.waiting.splice(wallet.waiting.indexOf(work), 1);
    let synced = false;
    try {
      if (wallet.state === 'open' || work.kind === 'store') {
        wallet.job = work.job;
        wallet.refusal = null;
        await work.run(wallet.sdk as SdkInstance, this.now() - work.queuedAt);
        // The store step is the end of a sync; one whose claim or store failed does not get here.
        synced = work.kind === 'store';
      }
    } catch (error) {
      this.deps.log.warn('spark work failed', {
        account: wallet.accountId,
        work: work.job.job,
        code: sparkErrorCode(error),
      });
    } finally {
      wallet.job = SESSION_JOB;
      // A sync keeps its key until what it stores after its claim has run, so no second sync is queued meanwhile.
      if (!wallet.waiting.some((other) => other.key === work.key)) {
        wallet.queued.delete(work.key);
      }
      wallet.heldUntil = Math.max(wallet.heldUntil, this.now() + work.holdMs);
      // After the key is free: only now can the next sync be queued.
      if (synced) {
        this.syncForLaterReloads(wallet);
      }
    }
  }

  /** The outcome of a send waits for a sync: the next one waits for no signature (`settle`). */
  private markSettle(wallet: Wallet): void {
    wallet.settle = true;
    wallet.settleMark++;
  }

  /** A package that can no longer be signed or published no longer holds its wallet, nor a sync. */
  private dropPackage(wallet: Wallet, id: string): void {
    wallet.packages.delete(id);
    wallet.signWait.delete(id);
  }

  private openWallets(): Wallet[] {
    return [...this.wallets.values()].filter((wallet) => wallet.state === 'open');
  }

  /**
   * Queues a sync (`queueSync`) of every open wallet that needs one: the job `spark.sync`. A wallet is left alone while
   * the checks say that nothing waits for it, at most for the full sync interval (`IncomingChecks.rests`).
   */
  async syncAll(): Promise<void> {
    for (const wallet of this.openWallets()) {
      if (!this.incoming.rests(wallet)) {
        this.queueSync(wallet);
      }
    }
  }

  /**
   * Starts the due checks whether a transfer waits for an open wallet: the job `spark.incoming`. A check runs beside
   * the wallet's queue and queues a sync when a transfer waits (`IncomingChecks`); this does not wait for the checks.
   */
  async checkIncoming(): Promise<void> {
    this.incoming.run();
  }

  /** The service stops: the running checks end without an effect and no other starts. */
  stopChecks(): void {
    this.incoming.stopAll();
  }

  /**
   * Queues a sync (which claims incoming transfers) of an open wallet, unless one is queued or running already; a sync
   * holds no wallet longer. A sync waits for the sends of its wallet, at most `SPARK_SYNC_WAIT_MS` plus the piece that
   * runs and up to one `spark.requests` interval (`nextWork`). Called when the wallet has opened, by `spark.sync`, and
   * when a check found a transfer waiting.
   */
  private queueSync(wallet: Wallet): void {
    this.enqueue(wallet, 'sync', SYNC_JOB, 0, (sdk, waitedMs) => this.sync(wallet, sdk, waitedMs), 'sync');
  }

  /**
   * Queues the job `spark.address` (`SparkAddresses.run`) on every open wallet: it registers the wallet's Lightning
   * address once, soon after the wallet opened for a live session, and does nothing for a wallet whose address is
   * registered or whose next attempt is not due. The register labels the wallet's sign requests `address`, bound to
   * the row, until the work ends. It waits for a signature of the device, up to `SPARK_SIGN_TIMEOUT_SECONDS` when the
   * device leaves (a reload, a sign-out), so it runs last (`nextWork`): the open queues its sync before the register can
   * run, so the balance of that sync never waits for it. It does not depend on how that sync ends: a wallet whose syncs
   * fail gets its address all the same. A sync that becomes due while the register runs waits until it ends.
   */
  async addresses(): Promise<void> {
    const addresses = this.deps.addresses;
    if (!addresses) {
      return;
    }
    for (const wallet of this.openWallets()) {
      this.enqueue(
        wallet,
        'address',
        { job: 'address', jobRef: null },
        0,
        (sdk) =>
          addresses.run({
            accountId: wallet.accountId,
            identityPublicKey: wallet.identityPublicKey,
            sdk,
            setJob: (job) => {
              wallet.job = job;
            },
          }),
        'address',
      );
    }
  }

  /**
   * Syncs the wallet (`syncWallet`, which claims incoming transfers), then queues what it stores after the claim
   * (`storeSync`) as a piece of its own: a send queued while the claim ran goes first (`nextWork`), and no other sync
   * runs before it (the sync keeps its key until then).
   */
  private async sync(wallet: Wallet, sdk: SdkInstance, waitedMs: number): Promise<void> {
    const started = this.now();
    this.incoming.syncStarted(wallet);
    const { sends } = wallet.checks;
    const reloads = this.reloadsOf(wallet);
    wallet.reloads = reloads;
    try {
      await sdk.syncWallet({});
    } catch (error) {
      // A claim that a size refusal stopped (`SIZE_REFUSALS`) leaves the wallet usable: it stays `ready` with the
      // balance it had and says why the transfer is not claimed. The transfer stays pending at the operators.
      if (wallet.refusal) {
        await this.deps.store.setWalletState(wallet.accountId, {
          status: 'ready',
          errorCode: claimRefusalCode(wallet.refusal),
        });
      }
      throw error;
    }
    const { refusal, settleMark } = wallet;
    const claim = { waitedMs, claimMs: this.now() - started, refusal, settleMark, sends, reloads };
    wallet.waiting.push({
      key: 'sync',
      kind: 'store',
      job: SYNC_JOB,
      holdMs: 0,
      queuedAt: this.now(),
      run: (storeSdk, storeWaitMs) => this.storeSync(wallet, storeSdk, claim, storeWaitMs),
    });
    this.schedule(wallet);
  }

  /**
   * Stores the balance, the new payments and the outcome of sends that was not known, after the claim of a sync. A send
   * that ran between the claim and this step is safe: everything here is read from the SDK now, so the payments of that
   * send are among those stored, `settleSends` runs after them as before, and the balance is the one after the send.
   * Once all of it is stored, `balanceOrPaymentsChanged` is called when the balance or a payment changed. A payment can
   * change without the balance: a pending send that becomes completed took its amount from the balance before, but only now
   * shows as completed in the history and counts in the ledger of the portfolio.
   * Logs the sync once it changed the balance, or waited or took `SPARK_SYNC_LOG_MS` or longer (no amounts).
   */
  private async storeSync(
    wallet: Wallet,
    sdk: SdkInstance,
    claim: {
      waitedMs: number;
      claimMs: number;
      refusal: string | null;
      settleMark: number;
      sends: number;
      reloads: readonly string[];
    },
    storeWaitMs: number,
  ): Promise<void> {
    const started = this.now();
    const info = await sdk.getInfo({ ensureSynced: false });
    const { unreported } = wallet;
    wallet.unreported = true;
    const paymentsChanged = await this.storePayments(wallet, sdk);
    await this.deps.store.settleSends(wallet.accountId);
    // Cleared only when no send ended `unknown` or `swap-interrupted` after the claim: such an outcome needs a claim
    // made after it, so the next sync still waits for no signature.
    if (wallet.settleMark === claim.settleMark) {
      wallet.settle = false;
    }
    // The same when the SDK went on after the refused claim: the balance is stored with the reason next to it. The
    // refusal is the claim's, kept from its piece of work (this step asks the device nothing).
    const { refusal } = claim;
    const balanceSats = toNumber(info.balanceSats);
    await this.deps.store.setWalletState(wallet.accountId, {
      status: 'ready',
      balanceSats,
      ...(refusal ? { errorCode: claimRefusalCode(refusal) } : {}),
    });
    const balanceChanged = wallet.balanceSats !== balanceSats;
    // Kept as soon as it is stored: a failure below must not leave an older balance to compare the next one with.
    wallet.balanceSats = balanceSats;
    wallet.unreported = false;
    // Also after a refused claim: the balance is the one the operators say, without the transfer that still waits.
    claim.reloads.forEach((key) => this.deps.balanceReloads.answered(key));
    if (unreported || paymentsChanged || balanceChanged) {
      this.deps.balanceOrPaymentsChanged?.();
    }
    // What only another sync finishes keeps `spark.sync` syncing the wallet at every run: a refused claim, older
    // history left to read, a send that ended after the claim, a payment still pending or a send of unknown outcome.
    if (this.incoming.source && !refusal && wallet.backfillOffset === null && wallet.checks.sends === claim.sends) {
      wallet.checks.settled = !(await this.deps.store.unsettled(wallet.accountId));
    }
    const storeMs = this.now() - started;
    const slowest = Math.max(claim.waitedMs, storeWaitMs, claim.claimMs + storeMs);
    if (balanceChanged || slowest >= SPARK_SYNC_LOG_MS) {
      this.deps.log.info('spark sync', {
        account: wallet.accountId,
        waitMs: claim.waitedMs,
        claimMs: claim.claimMs,
        storeWaitMs,
        storeMs,
        balanceChanged,
      });
    }
  }

  /**
   * Stores the payments, at most SPARK_MAX_PAYMENT_PAGES pages per sync. First the newest, page by page, until a page
   * holds a payment already stored as final and every payment stored as pending has been read again (so its new status
   * is stored). Then, with the pages left, the older history from where the last sync stopped, until all of it is
   * stored. New payments only push older ones further back, so going on from the old offset reads some twice but none
   * is skipped. Answers whether a stored payment is new or changed.
   */
  private async storePayments(wallet: Wallet, sdk: SdkInstance): Promise<boolean> {
    const pending = await this.deps.store.pendingPaymentIds(wallet.accountId);
    let changed = false;
    let pages = 0;
    let read = 0;
    while (pages < SPARK_MAX_PAYMENT_PAGES) {
      pages++;
      const page = await this.storePage(wallet.accountId, sdk, read);
      changed ||= page.changed;
      read += SPARK_PAYMENTS_PER_PAGE;
      page.ids.forEach((id) => pending.delete(id));
      if (page.last) {
        wallet.backfillOffset = null;
        return changed;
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
      changed ||= page.changed;
      wallet.backfillOffset = page.last ? null : wallet.backfillOffset + SPARK_PAYMENTS_PER_PAGE;
    }
    return changed;
  }

  /** Reads and stores one page of payments, newest first. */
  private async storePage(
    accountId: string,
    sdk: SdkInstance,
    offset: number,
  ): Promise<{ ids: string[]; last: boolean; known: boolean; changed: boolean }> {
    const { payments } = await sdk.listPayments({ offset, limit: SPARK_PAYMENTS_PER_PAGE, sortAscending: false });
    const ids = payments.map((payment) => payment.id);
    const known = await this.deps.store.finalPaymentIds(accountId, ids);
    const changed = await this.deps.store.upsertPayments(accountId, payments.map(toStoredPayment));
    return {
      ids,
      changed,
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
          this.dropPackage(wallet, id);
        }
      }
    }
    const networks = this.deps.networks ?? { spark: true, lightning: true };
    // The network of a request by the endpoints' own classification; one it names no network for never runs.
    const switchedOn = (network: 'Spark' | 'Lightning' | undefined): boolean =>
      network === 'Lightning' ? networks.lightning : network === 'Spark' ? networks.spark : false;
    for (const request of await this.deps.store.openReceives(accounts)) {
      // A receive of a network that is switched off asks the provider for nothing (it fails after the request timeout).
      if (!switchedOn(sparkReceiveNetwork(request.method) as 'Spark' | 'Lightning' | undefined)) {
        continue;
      }
      this.enqueue(
        wallets.get(request.accountId) as Wallet,
        `receive:${request.id}`,
        { job: 'receive', jobRef: request.id },
        this.idleMs,
        (sdk) => this.receive(request, sdk),
      );
    }
    const sends = await this.deps.store.openSends(accounts);
    // The store says how long ago each send became due, by the database's clock at `now()` inside `openSends` (the
    // start of that statement); on this service's clock that is placed this long before the result came back, so the
    // rest of that statement and its return are left out of `readyMs`.
    const readAt = this.now();
    for (const request of sends) {
      // A send of a network that is switched off is neither prepared, swapped nor published (it fails or expires).
      if (!switchedOn(storedSendNetwork(request.destination) as 'Spark' | 'Lightning' | undefined)) {
        continue;
      }
      const wallet = wallets.get(request.accountId) as Wallet;
      const readyAt = request.readyAgoMs === undefined ? null : readAt - request.readyAgoMs;
      this.enqueue(
        wallet,
        `send:${request.id}:${request.status}`,
        { job: 'send', jobRef: request.id },
        this.idleMs,
        (sdk, waitedMs) => {
          const times: StepTimes = { waitedMs, readyAt };
          if (request.status === 'requested') {
            return this.prepare(wallet, request, sdk, times);
          }
          if (request.status === 'confirmed') {
            return this.swap(wallet, request, sdk, times).finally(() => this.incoming.sendEnded(wallet));
          }
          // Dropped only once the publish attempt has run to its end; one that threw before (a database error
          // while claiming) keeps the package held, so the next run tries again while the package is pending.
          return this.publish(wallet, request, sdk, times)
            .then(() => this.dropPackage(wallet, request.id))
            .finally(() => this.incoming.sendEnded(wallet));
        },
      );
    }
    // A sync that waits for a prepared send starts in the first run after its wait is over.
    for (const wallet of wallets.values()) {
      this.schedule(wallet);
    }
  }

  /**
   * From now on the wallet's signer calls are counted for the step of a send that runs (`timedBridge`), until its log
   * line (`logSendStep`). Called once the step is sure to log, before its first signer call.
   */
  private timeSigning(wallet: Wallet): void {
    wallet.timing = { calls: 0, logins: 0, open: 0, openSince: 0, waitMs: 0 };
  }

  /**
   * Logs where the time of a step of a send went, in one line (no amounts, no destinations, no keys), all in
   * milliseconds:
   * - `readyMs`: from when the send became due (`StepTimes.readyAt`) to the start of the step: the wake-up of
   *   `spark.requests`, its reads before `openSends` and `waitMs` (the rest of `openSends` after its `now()` is left
   *   out); null when the store did not say;
   * - `waitMs`: the wait in the wallet's queue;
   * - `firstSignMs`: from the start to the first signer call that went to the device; null without one;
   * - `signs`, `logins`: the signer calls that went to the device, and how many of them were logins;
   * - `signWaitMs`: the time at least one of them was open, waiting for the device;
   * - `afterSignMs`: from the end of the last of them to the end of the step; null without one, or with one still open;
   * - `ms`: the whole step.
   * The time before the first call is then `firstSignMs`, and the time between calls that waited for no device is
   * `ms - firstSignMs - signWaitMs - afterSignMs`.
   */
  private logSendStep(
    wallet: Wallet,
    request: SendRequest,
    step: 'prepare' | 'swap' | 'publish',
    times: StepTimes,
    started: number,
  ) {
    const ended = this.now();
    const timing = wallet.timing as SignTiming;
    wallet.timing = undefined;
    this.deps.log.info('spark send step', {
      send: request.id,
      step,
      readyMs: times.readyAt === null ? null : started - times.readyAt,
      waitMs: times.waitedMs,
      firstSignMs: timing.firstAt === undefined ? null : timing.firstAt - started,
      signs: timing.calls,
      logins: timing.logins,
      signWaitMs: timing.waitMs + (timing.open > 0 ? ended - timing.openSince : 0),
      afterSignMs: timing.lastEndAt === undefined || timing.open > 0 ? null : ended - timing.lastEndAt,
      ms: ended - started,
    });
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
  private async prepare(wallet: Wallet, request: SendRequest, sdk: SdkInstance, times: StepTimes): Promise<void> {
    const started = this.now();
    const ends = this.leaseEnds(started);
    if (ends.close.includes(wallet) || ends.held.includes(wallet)) {
      return;
    }
    this.timeSigning(wallet);
    wallet.preparing++;
    try {
      const prepareResponse = await prepareSendPayment(sdk, request);
      const unsigned = await sdk.buildUnsignedTransferPackage({ prepareResponse });
      // When the wallet's leaves do not add up to the amount, SDK 0.28.3 answers with a `swap` package first: a
      // transfer of leaves to the service provider, which sends leaves of the same value in the needed denominations
      // back. Nothing is swapped here: the send is stored with the amount, the fee and the value to swap, the user
      // confirms all three, and only then the swap is carried out (`swap`).
      const plan = unsigned.type === 'swap' ? await this.swapPlan(wallet, unsigned) : undefined;
      const ready = plan ? undefined : await this.packageContext(wallet, unsigned);
      if (wallet.state !== 'open') {
        return;
      }
      const expiresAt = this.now() + this.deps.config.packageLifetimeMs;
      if (ready) {
        await this.deps.store.prepareSend(request.id, {
          package: encodeSparkValue(unsigned),
          signContext: ready.signContext,
          amountSat: ready.amountSat,
          feeSat: ready.feeSat,
          target: encodeSparkValue(unsigned.target),
          paymentId: transferId(unsigned),
          expiresAt: new Date(expiresAt),
        });
      } else {
        // The swap shown to the user is kept with the send: at the confirmation exactly this one is carried out.
        const { amountSat, feeSat, swapSats } = plan as SwapPlan;
        await this.deps.store.prepareSwap(request.id, {
          amountSat,
          feeSat,
          swapSats,
          swapPackage: encodeSparkValue((plan as SwapPlan).unsigned),
          expiresAt: new Date(expiresAt),
        });
      }
      // Only a stored package, or a stored send that waits for the confirmation of its swap, holds the wallet after
      // its prepare (`leaseEnds`); a failed prepare holds it no longer than other work. The device is asked for the
      // signature or the confirmation now: a due sync waits for it a short while (`SPARK_SYNC_WAIT_MS`).
      wallet.packages.set(request.id, expiresAt);
      wallet.signWait.set(request.id, this.now() + SPARK_SYNC_WAIT_MS);
    } catch (error) {
      // A named refusal of a signer call of this prepare names the end of the send, whatever the SDK made of the
      // signer's error.
      await this.endSend(request, 'prepare', wallet.refusal ?? sparkErrorCode(error));
    } finally {
      wallet.preparing--;
      this.logSendStep(wallet, request, 'prepare', times, started);
    }
  }

  /**
   * The sign context of leaves the wallet holds, with their values, read from the SDK's leaf store; undefined when
   * there is no store or a leaf has no readable node in it.
   */
  private async ownContext(
    identityPublicKey: string,
    purpose: SignPurpose,
    leafIds: readonly string[],
  ): Promise<LeafContext | undefined> {
    const nodes = await this.deps.leaves?.nodes(identityPublicKey, leafIds);
    return nodes && leafContext(purpose, leafIds, nodes);
  }

  /**
   * The renewal context of leaves the wallet holds, from the SDK's leaf store: each leaf's stored node and, for the
   * kinds that build on it, its stored parent (`renewContext`). Undefined when there is no store, or a leaf or a parent
   * it needs is not stored: a leaf the SDK renews before it stores it (right after a claim or a swap) is refused, kept
   * by the SDK and renewed with a later sync, once it is stored.
   */
  private async renewalContext(
    identityPublicKey: string,
    leafIds: readonly string[],
  ): Promise<RenewContext | undefined> {
    const store = this.deps.leaves;
    if (!store) {
      return undefined;
    }
    const nodes = await store.nodes(identityPublicKey, leafIds);
    // The parent of every leaf that names one; `renewContext` takes it only for the kinds that build on it.
    const needParents = leafIds.flatMap((leafId) => {
      const parentId = parentNodeId(nodes.get(leafId));
      return parentId ? [{ leafId, parentId }] : [];
    });
    const parents = needParents.length > 0 ? await store.parents(identityPublicKey, needParents) : new Map();
    return renewContext(leafIds, nodes, parents);
  }

  /**
   * The sign context of a signer call the proxy forwards: for a leaf swap from the wallet's own leaves, for a claim
   * from the leaves of the pending transfer (`claimLeaves`), for a renewal from the wallet's own leaves and parents.
   */
  private async requestContext(
    identityPublicKey: string,
    purpose: 'swap' | 'claim' | 'renew',
    leafIds: readonly string[],
    request: unknown,
  ): Promise<SignContext | RenewContext | undefined> {
    if (purpose === 'swap') {
      return (await this.ownContext(identityPublicKey, purpose, leafIds))?.context;
    }
    if (purpose === 'renew') {
      return this.renewalContext(identityPublicKey, leafIds);
    }
    if (!this.claimSource) {
      return undefined;
    }
    try {
      return claimContext(leafIds, await this.claimSource(identityPublicKey, request));
    } catch (error) {
      // Without the leaves there is no context, and the claim is refused before a device is asked; the transfer
      // stays pending and the next sync tries again.
      this.deps.log.warn('spark claim leaves not read', {
        code: error instanceof ClaimLeavesError ? error.code : 'unknown',
      });
      return undefined;
    }
  }

  /**
   * The sign context (purpose `send`) of the package the device checks and signs. Only the SDK's `transfer` package
   * is handed to a device (`unsupported-package` otherwise), over at most `MAX_SIGN_LEAVES` leaves (`leaf-limit`: the
   * device would answer with a signature too large to store), with the data of exactly its leaves (`sign-context`
   * otherwise), which are worth exactly amount plus fee (`package-value` otherwise: the device signs no other).
   */
  private async packageContext(
    wallet: Wallet,
    unsigned: SdkUnsignedPackage,
  ): Promise<{ signContext: SignContext; amountSat: number; feeSat: number }> {
    if (unsigned.type !== 'transfer') {
      throw new UnsupportedPackageError();
    }
    const { amountSat, feeSat } = packageAmounts(unsigned);
    if (signLeafCount(unsigned.prepareTransfer) > MAX_SIGN_LEAVES) {
      throw new LeafLimitError();
    }
    const leafIds = transferLeafIds(unsigned.prepareTransfer);
    const leaves = leafIds && (await this.ownContext(wallet.identityPublicKey, 'send', leafIds));
    if (!leaves) {
      throw new SendEndError(SIGN_CONTEXT_REFUSAL);
    }
    if (sum(leaves.values) !== amountSat + feeSat) {
      throw new SendEndError('package-value');
    }
    return { signContext: leaves.context, amountSat, feeSat };
  }

  /**
   * The leaf swap a send needs, from the SDK's `swap` package: the package to sign and publish, the amount and the
   * fee of the send, and the value the swap gives away. The SDK names the leaves in the order of its store until they
   * reach amount plus fee; leaves that total does not need are taken out of the package (`minimalSwapLeaves`), since
   * the device answers no swap that gives away more than the payment needs. The SDK publishes a swap package by the
   * leaves it names. Throws the end of the send when the swap cannot be asked for: no data of its leaves
   * (`sign-context`), more than `MAX_SIGN_LEAVES` (`leaf-limit`), or a swap the device refuses (`swap-cap`).
   */
  private async swapPlan(wallet: Wallet, unsigned: SdkUnsignedPackage): Promise<SwapPlan> {
    const { amountSat, feeSat } = packageAmounts(unsigned);
    const transfer = unsigned.prepareTransfer as { leaves: unknown[] };
    const leafIds = transferLeafIds(transfer);
    const nodes = leafIds && (await this.deps.leaves?.nodes(wallet.identityPublicKey, leafIds));
    const values = nodes && leafIds.map((id) => signLeaf(id, nodes.get(id))?.value);
    if (!values || values.length === 0 || values.includes(undefined)) {
      throw new SendEndError(SIGN_CONTEXT_REFUSAL);
    }
    const keep = minimalSwapLeaves(values as number[], amountSat + feeSat);
    if (keep.length > MAX_SIGN_LEAVES) {
      throw new LeafLimitError();
    }
    const kept = keep.map((index) => values[index] as number);
    const refusal = swapRefusal(kept, amountSat + feeSat);
    if (refusal) {
      throw new SendEndError(refusal);
    }
    return {
      unsigned: { ...unsigned, prepareTransfer: { ...transfer, leaves: keep.map((index) => transfer.leaves[index]) } },
      amountSat,
      feeSat,
      swapSats: sum(kept),
    };
  }

  /** Ends a send `failed` with its code, and logs the code with the step it ended in (every attempt is logged). */
  private async endSend(request: SendRequest, step: 'prepare' | 'swap', code: string): Promise<void> {
    this.deps.log.warn('spark send ended', { send: request.id, step, code });
    await this.deps.store.failSend(request.id, code);
  }

  /**
   * The swap to carry out for what the user confirmed, or undefined when it cannot be carried out as it was shown.
   * The swap kept from the prepare comes first: it is carried out as long as amount and fee are still the confirmed
   * ones and its leaves are still held, worth exactly the confirmed value to swap, and still a swap the device takes.
   * Without a kept swap (a send prepared before it was kept) or with a kept one that no longer holds, the swap built
   * now (with the leaves the total does not need taken out) is carried out when it gives away exactly the confirmed
   * value. A swap built now that is worth another value (`leaves`), or that cannot be asked for (`sign-context`,
   * `leaf-limit`, or a swap the device refuses such as `swap-cap`), is no plan: the reason is that code. SDK 0.28.3 picks the leaves of a swap in the order its
   * tree store returns them (`SLIM_LEAF_CANDIDATES_SQL` has no ORDER BY), which a refresh of the leaves changes: the
   * swap built at the confirmation can name other leaves of another value with nothing changed by the user.
   */
  private async confirmedPlan(
    wallet: Wallet,
    unsigned: SdkUnsignedPackage,
    confirmed: ConfirmedSwap,
  ): Promise<{ plan?: SwapPlan; reason: string }> {
    const { amountSat, feeSat } = packageAmounts(unsigned);
    if (amountSat !== confirmed.amountSat || feeSat !== confirmed.feeSat) {
      return { reason: amountSat !== confirmed.amountSat ? 'amount' : 'fee' };
    }
    const kept = await this.keptPlan(wallet, confirmed);
    if (kept) {
      return { plan: kept, reason: 'kept' };
    }
    let built: SwapPlan;
    try {
      built = await this.swapPlan(wallet, unsigned);
    } catch (error) {
      // A swap built now that cannot be asked for (no leaf data, over the leaf limit, one the device refuses) is no
      // swap to carry out for this confirmation: nothing is signed, and the send is offered anew with that reason.
      if (error instanceof SendEndError || error instanceof LeafLimitError) {
        return { reason: sparkErrorCode(error) };
      }
      throw error;
    }
    return built.swapSats === confirmed.swapSats ? { plan: built, reason: 'built' } : { reason: 'leaves' };
  }

  /** The swap kept from the prepare, when its leaves are still held and it is still exactly the confirmed swap. */
  private async keptPlan(wallet: Wallet, confirmed: ConfirmedSwap): Promise<SwapPlan | undefined> {
    if (confirmed.swapPackage === null || confirmed.swapPackage === undefined) {
      return undefined;
    }
    const kept = decodeSparkValue(confirmed.swapPackage) as SdkUnsignedPackage;
    const leafIds = kept.type === 'swap' ? transferLeafIds(kept.prepareTransfer) : undefined;
    const nodes = leafIds && (await this.deps.leaves?.held(wallet.identityPublicKey, leafIds));
    const values = nodes && leafIds.map((id) => signLeaf(id, nodes.get(id))?.value);
    if (!values || values.length === 0 || values.includes(undefined)) {
      return undefined;
    }
    const total = confirmed.amountSat + confirmed.feeSat;
    if (sum(values as number[]) !== confirmed.swapSats || swapRefusal(values as number[], total)) {
      return undefined;
    }
    return { unsigned: kept, amountSat: confirmed.amountSat, feeSat: confirmed.feeSat, swapSats: confirmed.swapSats };
  }

  /**
   * Carries out the leaf swap of a send the user confirmed, once, and stores the package the device then signs. The
   * confirmation is taken first (`claimSwap`): whatever happens after that, this confirmation is never swapped again.
   * The swap is the one kept from the prepare, or one built now that gives away exactly the confirmed value
   * (`confirmedPlan`). When neither is (amount or fee changed, the kept swap no longer holds and the one built now is
   * worth another value, or the one built now is one the device would refuse or that cannot be asked for: `swap-cap`,
   * `leaf-limit`, `sign-context`), nothing is signed and the swap is offered anew (`reofferSwap`): the send is
   * prepared again and the user confirms what it shows then. The device
   * signs the swap as a sign request of this send (`prepareTransfer`, with its sign context), the SDK publishes it and
   * claims the leaves that come back, and the package is built again: it must be the `transfer` package now, with the
   * confirmed amount and fee (`swap-incomplete`, `swap-changed`). Any failure ends the send `failed` with its code; a
   * size or context refusal of a signer call names the end, whatever the SDK made of the signer's error.
   */
  private async swap(wallet: Wallet, request: SendRequest, sdk: SdkInstance, times: StepTimes): Promise<void> {
    const started = this.now();
    const confirmed = await this.deps.store.claimSwap(request.id);
    if (!confirmed) {
      return;
    }
    this.timeSigning(wallet);
    // The confirmation is taken: the swap runs now, and the signature of the package it ends with is waited for anew.
    wallet.signWait.delete(request.id);
    wallet.preparing++;
    try {
      const prepareResponse = await prepareSendPayment(sdk, request);
      let unsigned = await sdk.buildUnsignedTransferPackage({ prepareResponse });
      let swapped = false;
      if (unsigned.type === 'swap') {
        const { plan, reason } = await this.confirmedPlan(wallet, unsigned, confirmed);
        if (!plan) {
          // Nothing was signed: the user is shown the swap that can be carried out now and confirms it again.
          const reoffered = await this.deps.store.reofferSwap(request.id);
          this.deps.log.warn('spark swap offered again', { send: request.id, reason, reoffered });
          return;
        }
        this.deps.log.info('spark swap carried out', { send: request.id, plan: reason });
        const sign = (wallet.signers as { spark: SdkSignerObject }).spark.prepareTransfer as (
          request: unknown,
        ) => Promise<unknown>;
        const signed = await sign(plan.unsigned.prepareTransfer);
        let outcome: Awaited<ReturnType<SdkInstance['publishSignedTransferPackage']>>;
        try {
          outcome = await sdk.publishSignedTransferPackage({
            signedPackage: { unsigned: plan.unsigned, signature: { type: 'transfer', signed } },
          });
        } catch {
          // The signed swap went to the SDK, and its error does not tell whether the leaves reached the service
          // provider: the outcome is unknown. The send ends as a swap that did not run to its end (what it moved comes
          // back with a later sync); a named refusal of a signer call of the swap (its claim) still names the end
          // (`wallet.refusal`, below).
          throw new SendEndError(SWAP_INTERRUPTED_CODE);
        }
        if (outcome.type !== 'swapCompleted') {
          throw new UnsupportedPackageError();
        }
        swapped = true;
        unsigned = await sdk.buildUnsignedTransferPackage({ prepareResponse });
        if (unsigned.type === 'swap') {
          throw new SendEndError('swap-incomplete');
        }
      }
      const ready = await this.packageContext(wallet, unsigned);
      if (ready.amountSat !== confirmed.amountSat || ready.feeSat !== confirmed.feeSat) {
        if (!swapped) {
          // The leaves add up by now, but to another payment than the confirmed one; nothing was swapped or signed.
          const reoffered = await this.deps.store.reofferSwap(request.id);
          this.deps.log.warn('spark swap offered again', { send: request.id, reason: 'package', reoffered });
          return;
        }
        throw new SendEndError('swap-changed');
      }
      const expiresAt = this.now() + this.deps.config.packageLifetimeMs;
      await this.deps.store.storeSwappedPackage(request.id, {
        package: encodeSparkValue(unsigned),
        signContext: ready.signContext,
        target: encodeSparkValue(unsigned.target),
        paymentId: transferId(unsigned),
        expiresAt: new Date(expiresAt),
      });
      wallet.packages.set(request.id, expiresAt);
      wallet.signWait.set(request.id, this.now() + SPARK_SYNC_WAIT_MS);
    } catch (error) {
      // What a swap that did not run to its end moved comes back with a sync: the next one waits for no signature.
      if (error instanceof SendEndError && error.code === SWAP_INTERRUPTED_CODE) {
        this.markSettle(wallet);
      }
      await this.endSend(request, 'swap', wallet.refusal ?? sparkErrorCode(error));
    } finally {
      wallet.preparing--;
      this.logSendStep(wallet, request, 'swap', times, started);
    }
  }

  /**
   * Publishes a signed package exactly once: the send is claimed (`publishing`) first. A package that cannot even be
   * decoded fails before the claim. Once claimed, any error leaves the outcome `unknown`: the SDK's error text does not
   * tell reliably whether the package reached the operators, so the next syncs settle it from the wallet's payments. A
   * claimed send is never published again. The leaves of the package are named to the proxy signers first: the SDK
   * signs their refunds when it publishes, and that `signFrost` is the package the device signed, no renewal.
   */
  private async publish(wallet: Wallet, request: SendRequest, sdk: SdkInstance, times: StepTimes): Promise<void> {
    const started = this.now();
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
    // The signature is in: a sync no longer waits for it, only for this publish (which runs before it).
    wallet.signWait.delete(request.id);
    // A payment may be stored below that a later sync finds unchanged; the first sync that stores its payments and the
    // balance reports in either case.
    wallet.unreported = true;
    this.timeSigning(wallet);
    try {
      const packageLeaves = transferLeafIds(signedPackage.unsigned.prepareTransfer);
      if (packageLeaves) {
        wallet.signers?.namePackage?.(packageLeaves);
      }
      let result: Awaited<ReturnType<SdkInstance['publishSignedTransferPackage']>>;
      try {
        result = await sdk.publishSignedTransferPackage({ signedPackage });
      } catch (error) {
        // Settled from the payments by the next sync, which waits for no signature (`settle`).
        this.markSettle(wallet);
        await this.deps.store.unknownSend(request.id, sparkErrorCode(error));
        return;
      }
      const payment = result.payment ?? result.payments?.[0];
      if (payment) {
        await this.deps.store.upsertPayments(request.accountId, [toStoredPayment(payment)]);
      }
      await this.deps.store.publishedSend(request.id, payment?.id ?? null);
    } finally {
      this.logSendStep(wallet, request, 'publish', times, started);
    }
  }
}
