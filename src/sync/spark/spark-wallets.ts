import type { SyncLogger } from '../logger';
import { ClaimLeavesError, RecentTransfer, WaitingTransfers } from './claim-leaves';
import { IncomingChecks, WaitingSource, WalletChecks, newWalletChecks } from './incoming-checks';
import { Limiter } from './limiter';
import {
  EventStream,
  FollowEvents,
  TransferEvent,
  eventMethod,
  isClaimable,
  isSwap,
  sendStatus,
} from './operator-events';
import {
  SPARK_NETWORK,
  SdkChainService,
  SdkEvent,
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
import { LISTED_PAYMENT_METHODS } from '../../spark/spark.store';
import type { SparkAddresses } from './spark-addresses';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import { type SparkSyncConfig, lnurlDomainOf } from './spark-config';
import type { StoredLeafKeys } from './spark-leaf-key-store';
import { buildSparkSdk, sparkSdkConfig } from './spark-sdk-build';
import {
  ConfirmedSwap,
  Incoming,
  LiveSession,
  ReceiveRequest,
  SendRequest,
  SparkSyncStore,
  StoredPayment,
} from './spark-store';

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

/** How long the operators may take to answer what is stored right after an event, before the sync tells it. */
export const EVENT_ANSWER_TIMEOUT_MS = 2_000;

/**
 * The end of a claim has no event. While a transfer waits, the operators are asked this long after each answer whether
 * it still does (`followClaim`), so the claimed balance shows within a second and not when the sync ends.
 */
export const CLAIM_FOLLOW_MS = 500;
/** The most such questions after the last transfer that arrived; then the checks and the syncs tell. */
export const MAX_CLAIM_FOLLOWS = 60;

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
  /** The balance the last sync of this open stored, so a sync that changed nothing logs nothing. */
  balanceSats?: number;
  /** The signer calls of the step of a send that runs now; undefined while no such step runs. */
  timing?: SignTiming;
  /** What the checks for incoming transfers know of the wallet (`incoming-checks.ts`). */
  checks: WalletChecks;
  /** What the events of the operators and the comparisons with them know of the wallet. */
  live: LiveWallet;
};

/** The state of a wallet's events (docs/sync-service.md, "Events of the operators"); times are of the clock `now`. */
type LiveWallet = {
  /** The event stream; undefined without a source of events. */
  stream?: EventStream;
  /** The writes of the events, one after another, beside the wallet's queue. */
  writes: Promise<void>;
  /** The questions to the operators that are open: each adds its write once it is answered (`ask`). */
  asked: Promise<void>;
  /** The transfers that wait to be claimed, with their sats: named by an event or a check, not stored as a payment. */
  incoming: Map<string, number>;
  /** The next question whether they still wait, and when one last found that a transfer was claimed. */
  follow?: NodeJS.Timeout;
  claimedAt: number;
  /** The transfers the events named, with what the last event said of each (the last `MAX_ANNOUNCED`). */
  announced: Map<string, string>;
  /** Payments stored from an event that no sync has read yet: they do not say that the older ones are known. */
  unread: Set<string>;
  /** What a sync found and no event had named: a gap, unless the event still comes before the next sync ends. */
  suspects: Map<string, string>;
  /** When the running sync began, or null while none runs; its store step belongs to it. */
  syncStartedAt: number | null;
  /** Something happened after the running sync began: another one follows it. */
  syncAgain: boolean;
  /** When the sync began that the wallet's stored data comes from; null before the first one ended. */
  comparedAt: number | null;
  /** When the last event of a payment, and the last event of an outgoing one, was taken. */
  eventAt: number;
  sentAt: number;
  /** The balance of the last sync of this open, and the sats of each payment the events said left since. */
  syncedSats: number | null;
  sent: Map<string, number>;
  /** The payments that left and are not in the stored balance yet, with their sats (`storeMissed`). */
  uncounted: Map<string, number>;
  /**
   * How many questions were put to the operators (`ask`), and the number of the one whose balance an event or a quick
   * comparison stored last.
   */
  questions: number;
  balanceFrom: number;
  /** When the last quick comparison asked, and whether each of its questions was answered. */
  compared: { askedAt: number; answered: Promise<boolean> };
  /** The refresh the next sync that starts carries out, and the one the running sync does. */
  refresh: string | null;
  refreshing: string | null;
};

const newLiveWallet = (): LiveWallet => ({
  writes: Promise.resolve(),
  asked: Promise.resolve(),
  incoming: new Map(),
  claimedAt: 0,
  announced: new Map(),
  unread: new Set(),
  suspects: new Map(),
  syncStartedAt: null,
  syncAgain: false,
  comparedAt: null,
  eventAt: 0,
  sentAt: 0,
  syncedSats: null,
  sent: new Map(),
  uncounted: new Map(),
  questions: 0,
  balanceFrom: 0,
  compared: { askedAt: 0, answered: Promise.resolve(false) },
  refresh: null,
  refreshing: null,
});

/**
 * How far before the end of the last stored sync the quick comparison looks for transfers: that sync read the operators
 * before it ended, and its time is by another clock than theirs.
 */
export const RECENT_MARGIN_MS = 300_000;

/** The first connect of an open does not repeat the quick comparison of the open while that began less than this ago. */
export const OPEN_COMPARED_MS = 2_000;

/** The code of a question to the operators that failed, for the log. */
const answerCode = (error: unknown) => (error instanceof ClaimLeavesError ? error.code : 'unknown');

/** `spark.TransferStatus` of a transfer the receiver has claimed (`COMPLETED`). */
const TRANSFER_COMPLETED = 5;

/** The most transfers remembered of one wallet's events, those named last. */
export const MAX_ANNOUNCED = 1000;

/** Asks the operators for the wallet's balance now (`OperatorClaimLeaves.balance`). */
export type BalanceSource = (identityPublicKey: string, signal: AbortSignal) => Promise<number>;

/** Where the events of the operators come from, and the quick answers that are stored around them. */
export type OperatorEventSource = {
  follow: FollowEvents;
  balance: BalanceSource;
  /** Asks which transfers wait (`OperatorClaimLeaves.waiting`), beside the limit of the checks: once per connect. */
  waiting: (identityPublicKey: string, signal: AbortSignal) => Promise<WaitingTransfers>;
  /** Asks for the newest transfers created after `sinceMs`, sent and received (`OperatorClaimLeaves.recent`). */
  recent: (identityPublicKey: string, sinceMs: number, signal: AbortSignal) => Promise<RecentTransfer[]>;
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
  /**
   * Makes, from the same configuration, the source of the operators' events (`operator-events.ts`). Without one a
   * change of a wallet is found by the checks and the syncs alone.
   */
  operatorEvents?: (sdkConfig: unknown) => OperatorEventSource | undefined;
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
   * Called once a balance or a payment of an account changed in the store, by an event or a sync: its portfolio (which
   * was syncing until the first balance) and its history can be computed anew now (the jobs `portfolio` and
   * `history.match`).
   */
  balanceOrPaymentsChanged?: () => void;
  now?: () => number;
  /** Spreads the reconnects of the event streams (`reconnectDelayMs`); absent: `Math.random`. */
  random?: () => number;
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

/** A payment the wallet lists: a token or an on-chain payment is no transfer an event names. */
const isListed = ({ method }: SdkPayment) => (LISTED_PAYMENT_METHODS as readonly string[]).includes(method);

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
  /** The source of the operators' events: undefined until the SDK is loaded, and when there is none. */
  private events?: OperatorEventSource;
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
      answered: (wallet, waiting) => this.waitingAnswered(wallet, waiting),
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
      await Promise.all([...this.wallets.values()].map(({ live }) => live.asked.then(() => live.writes)));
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
      .then(() => this.deps.store.failRefresh(accountId, 'identity-in-use'))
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
      checks: newWalletChecks(),
      live: newLiveWallet(),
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
        this.events = this.deps.operatorEvents?.(sdkConfig);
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
   * without waiting for `spark.sync`, and a refresh that is running already is taken up with it.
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
      await sdk.addEventListener({ onEvent: (event) => this.outcomeTaken(wallet, event) });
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
        // A refresh asked for while the wallet was opening, or left by a stop of the service, goes with the first sync.
        await this.refreshes(new Map([[accountId, wallet]])).catch((error) =>
          this.deps.log.warn('spark refresh not taken up', { account: accountId, error }),
        );
        // The session may have ended while the state was stored: a wallet that is closing gets no sync.
        if (this.openWallets().includes(wallet)) {
          // What happened while it was closed shows before the stream is open.
          if (wallet.live.refresh === null) {
            this.compareNow(wallet);
          }
          this.queueSync(wallet);
          this.startEvents(wallet);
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
        // A refresh cannot succeed on a wallet that did not open. One that stopped with the service goes on after it.
        .then(() => (code === 'stopped' ? undefined : this.deps.store.failRefresh(accountId, code)))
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
    wallet.live.stream?.stop();
    clearTimeout(wallet.live.follow);
    wallet.tail = wallet.tail.then(async () => {
      await wallet.live.writes;
      this.reportGaps(wallet);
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
    try {
      if (wallet.state === 'open' || work.kind === 'store') {
        wallet.job = work.job;
        wallet.refusal = null;
        await work.run(wallet.sdk as SdkInstance, this.now() - work.queuedAt);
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
        if (work.key === 'sync') {
          this.syncEnded(wallet);
        }
      }
      wallet.heldUntil = Math.max(wallet.heldUntil, this.now() + work.holdMs);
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

  /** The service stops: the running checks and the event streams end without an effect and no other starts. */
  stopChecks(): void {
    this.incoming.stopAll();
    for (const wallet of this.wallets.values()) {
      wallet.live.stream?.stop();
      clearTimeout(wallet.live.follow);
    }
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
   * Queues a sync that begins after now, because something has just happened or is asked for: one that waits already is
   * enough, and one that runs is followed by another (`syncEnded`), since it may have read before the change.
   */
  private syncFromNow(wallet: Wallet): void {
    if (wallet.live.syncStartedAt !== null) {
      wallet.live.syncAgain = true;
    } else {
      this.queueSync(wallet);
    }
  }

  /** A sync and what it stores have ended, whatever the outcome: a refresh it did not end is taken up again. */
  private syncEnded(wallet: Wallet): void {
    const { live } = wallet;
    live.syncStartedAt = null;
    if (live.refresh === live.refreshing) {
      live.refresh = null;
    }
    live.refreshing = null;
    if (live.syncAgain) {
      live.syncAgain = false;
      if (wallet.state === 'open') {
        this.queueSync(wallet);
      }
    }
  }

  /** Opens the wallet's event stream, which stays open until the wallet closes. */
  private startEvents(wallet: Wallet): void {
    if (!this.events) {
      return;
    }
    const account = wallet.accountId;
    let lost: string | null = null;
    let first = true;
    wallet.live.stream = new EventStream(
      this.events.follow,
      wallet.identityPublicKey,
      {
        // The stream does not repeat what happened while it was away, so the wallet is compared after every connect. The
        // first one of an open takes the comparison of the open, if that has just run and was answered, and asks only what
        // waits once more: what arrived between the two. What left between them shows with the sync.
        connected: () => {
          if (lost !== null) {
            this.deps.log.info('spark events connected again', { account });
          }
          lost = null;
          const { askedAt, answered } = wallet.live.compared;
          if (first && this.now() - askedAt < OPEN_COMPARED_MS) {
            void answered.then((known) => {
              if (wallet.state !== 'open') {
                return;
              }
              if (known) {
                this.arrivedNow(wallet);
              } else {
                this.compareNow(wallet);
              }
            });
          } else {
            this.compareNow(wallet);
          }
          first = false;
          this.syncFromNow(wallet);
        },
        event: (event) => this.eventTaken(wallet, event),
        lost: (code) => {
          if (lost !== code) {
            this.deps.log.warn('spark events lost', { account, code });
            // The SDK logs in again with its next call; the stream takes that session with its next attempt.
            if (code === 'no-session' || code === 'grpc-16') {
              this.queueSync(wallet);
            }
          }
          lost = code;
        },
      },
      this.now,
      this.deps.random ?? Math.random,
      () => this.openWallets().length,
    );
    wallet.live.stream.start();
  }

  /**
   * An event of the operators: what it says is stored at once, beside the wallet's queue, so the user sees it before the
   * sync that confirms it; that sync takes seconds. A transfer that arrived counts as `incoming` until it is claimed. A
   * payment that left is stored as the event names it, and the balance as the operators answer it now. A leaf swap
   * changes no balance and is left to the work that carries it out. Only an open wallet gets events: closing it stops
   * its stream.
   */
  private eventTaken(wallet: Wallet, event: TransferEvent | { kind: 'deposit' }): void {
    const { live } = wallet;
    if (event.kind === 'deposit') {
      live.eventAt = this.now();
      this.syncFromNow(wallet);
      return;
    }
    const said = event.kind === 'incoming' ? `incoming-${event.status}` : sendStatus(event);
    // The operators send an event of an outgoing transfer several times.
    if (isSwap(event) || live.announced.get(event.id) === said) {
      return;
    }
    const named = live.announced.delete(event.id);
    live.announced.set(event.id, said);
    if (live.announced.size > MAX_ANNOUNCED) {
      live.announced.delete([...live.announced.keys()][0]);
    }
    live.eventAt = this.now();
    if (event.kind === 'outgoing') {
      live.sentAt = live.eventAt;
      if (said === 'failed') {
        live.uncounted.delete(event.id);
      } else if (!named) {
        live.uncounted.set(event.id, event.sats);
      }
      this.storeSent(wallet, event);
      // A pending payment is stored in full with its event; its outcome is an event of its own.
      if (said === 'pending') {
        return;
      }
    } else if (isClaimable(event)) {
      live.incoming.set(event.id, event.sats);
      this.write(wallet, async () => {
        // A check may have found the transfer before its event came, and a sync may have claimed it since.
        if ((await this.deps.store.finalPaymentIds(wallet.accountId, [event.id])).has(event.id)) {
          live.incoming.delete(event.id);
        }
        await this.deps.store.setIncoming(wallet.accountId, this.incomingOf(wallet));
      });
      this.followClaim(wallet);
    }
    this.syncFromNow(wallet);
  }

  /**
   * An event of the SDK: a payment has its outcome. It is stored at once and not when the sync ends. The SDK alone says
   * so when a Lightning payment fails: the operators name it only once its sats come back, minutes later, and that
   * event stores the balance.
   */
  private outcomeTaken(wallet: Wallet, { type, payment }: SdkEvent): void {
    if (wallet.state !== 'open' || !payment || (type !== 'paymentSucceeded' && type !== 'paymentFailed')) {
      return;
    }
    const { live } = wallet;
    this.write(wallet, async () => {
      live.unread.add(payment.id);
      const stored = toStoredPayment(payment);
      const known = (await this.deps.store.paymentStatuses(wallet.accountId, [payment.id])).has(payment.id);
      await this.deps.store.upsertPayments(wallet.accountId, [stored]);
      this.deps.balanceOrPaymentsChanged?.();
      // A payment that left and no event named: the sync that runs may hold the balance before it.
      const left = type === 'paymentSucceeded' && payment.paymentType === 'send' && isListed(payment);
      if (left && !known && !live.announced.has(payment.id)) {
        live.sent.set(payment.id, stored.amountSats + stored.feeSats);
        live.uncounted.set(payment.id, stored.amountSats + stored.feeSats);
      }
      // A waiting transfer that is a payment now was claimed. After a payment that left, the balance may hold its sats
      // already; then the next question or the sync tells.
      const sats = live.incoming.get(payment.id);
      if (sats !== undefined && wallet.balanceSats !== undefined && live.sent.size === 0) {
        await this.storeClaimed(wallet, [payment.id], wallet.balanceSats + sats);
      }
    });
  }

  /** Stores that waiting transfers were claimed, with the balance that holds their sats. */
  private async storeClaimed(wallet: Wallet, ids: readonly string[], balanceSats: number): Promise<void> {
    const { live } = wallet;
    ids.forEach((id) => live.incoming.delete(id));
    live.claimedAt = this.now();
    wallet.balanceSats = balanceSats;
    await this.deps.store.setClaimed(wallet.accountId, this.incomingOf(wallet), balanceSats);
    this.deps.balanceOrPaymentsChanged?.();
  }

  /** Asks in a moment whether the waiting transfers still wait, `left` times at most; the last call counts. */
  private followClaim(wallet: Wallet, left = MAX_CLAIM_FOLLOWS): void {
    const { live } = wallet;
    clearTimeout(live.follow);
    if (left > 0) {
      live.follow = setTimeout(() => this.claimFollowed(wallet, left - 1), CLAIM_FOLLOW_MS);
      live.follow.unref();
    }
  }

  /**
   * Once the operators no longer name a waiting transfer, it was claimed, here or by another wallet with the same seed:
   * the balance they answer then is stored in its place. A balance without the claimed sats says that the transfer went
   * back or that leaves are away in a swap, so the transfer stays and the next question tells. Without an answer the
   * questions end; the syncs go on.
   */
  private claimFollowed(wallet: Wallet, left: number): void {
    const { identityPublicKey, live } = wallet;
    if (wallet.state !== 'open' || live.incoming.size === 0) {
      return;
    }
    // Before the first sync of this open there is no balance to compare with; it stores its own.
    if (wallet.balanceSats === undefined) {
      this.followClaim(wallet, left);
      return;
    }
    const { waiting, balance } = this.events as OperatorEventSource;
    const { comparedAt, sentAt } = live;
    const signal = AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS);
    const question = waiting(identityPublicKey, signal)
      .then(async ({ ids, more }) => {
        const gone = more ? [] : [...live.incoming.keys()].filter((id) => !ids.includes(id));
        return { gone, balanceSats: gone.length > 0 ? await balance(identityPublicKey, signal) : 0 };
      })
      .catch((error) => {
        // The operator session runs out: the sync that claims has the SDK log in, so the next question has one.
        if (error instanceof ClaimLeavesError && error.code === 'no-session') {
          return { gone: [], balanceSats: 0 };
        }
        throw error;
      });
    this.ask(wallet, question, async (answer) => {
      if (!answer) {
        return;
      }
      // What a sync claimed and stored meanwhile is no longer among the waiting ones.
      const gone = answer.gone.filter((id) => live.incoming.has(id));
      const least = (wallet.balanceSats as number) + sum(gone.map((id) => live.incoming.get(id) as number));
      if (
        gone.length > 0 &&
        live.comparedAt === comparedAt &&
        live.sentAt === sentAt &&
        wallet.job.job !== 'send' &&
        answer.balanceSats >= least
      ) {
        await this.storeClaimed(wallet, gone, answer.balanceSats);
        // A sync that runs tells at its end whether it knows the claim (`storeSync`).
        if (live.syncStartedAt === null) {
          this.queueSync(wallet);
        }
      }
      this.followClaim(wallet, left);
    });
  }

  /** Runs a write of an event after those before it; an error is logged, and the next sync stores the same again. */
  private write(wallet: Wallet, run: () => Promise<void>): void {
    wallet.live.writes = wallet.live.writes
      .then(run)
      .catch((error) => this.deps.log.warn('spark event not stored', { account: wallet.accountId, error }));
  }

  /**
   * Runs a step of a sync that stores balance and waiting transfers in the same order as the writes of the events: each
   * of them starts from what the one before stored, so an older balance is never the last one written. Its error is the
   * caller's.
   */
  private inOrder<T>(wallet: Wallet, run: () => Promise<T>): Promise<T> {
    const result = wallet.live.writes.then(run);
    wallet.live.writes = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The transfers that wait for the wallet as the state shows them. */
  private incomingOf(wallet: Wallet): Incoming | null {
    const { incoming } = wallet.live;
    return incoming.size > 0 ? { count: incoming.size, sats: sum([...incoming.values()]) } : null;
  }

  /** Stores a payment that left, and then the balance the operators answer now. */
  private storeSent(wallet: Wallet, event: TransferEvent): void {
    const { accountId, live } = wallet;
    const askedAt = this.now();
    this.write(wallet, () => this.announce(wallet, event));
    live.sent.set(event.id, event.sats);
    // The answer is of a moment after these left.
    const counted = [...live.uncounted.keys()];
    const signal = AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS);
    const question = (this.events as OperatorEventSource).balance(wallet.identityPublicKey, signal);
    this.ask(wallet, question, async (balanceSats, order) => {
      if ((live.comparedAt !== null && live.comparedAt > askedAt) || live.balanceFrom > order) {
        // A sync that began after the question, or the answer to a later question, has stored a newer balance.
        return;
      }
      // Before the first sync of this open there is nothing to compare with. A balance lower than the payments since
      // the last sync explain means that leaves are away in a swap that runs, and come back. The sync tells.
      const least = live.syncedSats === null ? null : live.syncedSats - sum([...live.sent.values()]);
      if (balanceSats === undefined || least === null || balanceSats < least) {
        this.syncFromNow(wallet);
        return;
      }
      live.balanceFrom = order;
      wallet.balanceSats = balanceSats;
      await this.deps.store.setBalance(accountId, balanceSats);
      counted.forEach((id) => live.uncounted.delete(id));
      this.deps.balanceOrPaymentsChanged?.();
    });
  }

  /**
   * Puts a question to the operators and stores its answer once it is there; `store` gets undefined when there is none.
   * The writes of later events do not wait for the answer. `order` numbers the questions: an answer may come after that to
   * a later one, and its balance is then the older of the two (`balanceFrom`).
   */
  private ask<T>(
    wallet: Wallet,
    question: Promise<T>,
    store: (answer: T | undefined, order: number) => Promise<void>,
  ): void {
    const { accountId, live } = wallet;
    const order = ++live.questions;
    const asked = question
      .catch((error) => {
        this.deps.log.warn('spark operators did not answer', { account: accountId, code: answerCode(error) });
        return undefined;
      })
      .then((answer) => this.write(wallet, async () => (wallet.state === 'open' ? store(answer, order) : undefined)));
    live.asked = Promise.all([live.asked, asked]).then(() => undefined);
  }

  /**
   * The quick comparison: stores which transfers wait, the payments that left and the balance as the operators answer
   * them now, within a fraction of a second, before the sync that takes seconds and tells everything. For what no event
   * says: what happened while the wallet was closed (`finishOpen`) or the stream was away (`connected`), what another
   * wallet with the same seed claimed, and a refresh.
   *
   * A lower balance may be the moment in which leaves are away in a swap, here or in another wallet with the same seed.
   * So it is stored only when the payments that left explain it to the sat (`storeMissed`); else the sync that follows
   * every quick comparison stores it. A higher one is stored unless a transfer waits: the answers are not of the same
   * instant, and its sats could be in both. Without an answer about the last transfers there are none to explain a lower
   * balance; what waits and a higher balance are stored all the same.
   */
  private compareNow(wallet: Wallet): void {
    if (!this.events) {
      return;
    }
    const { accountId, identityPublicKey, live } = wallet;
    const { sentAt } = live;
    const askedAt = this.now();
    const signal = AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS);
    const { waiting, balance, recent } = this.events;
    // Before the first sync of the account there is nothing to compare with.
    const transfers = this.deps.store
      .lastSync(accountId)
      .then((last) => (last ? recent(identityPublicKey, last.syncedAt - RECENT_MARGIN_MS, signal) : []));
    const moves = transfers.catch((error): RecentTransfer[] => {
      this.deps.log.warn('spark recent transfers not known', { account: accountId, code: answerCode(error) });
      return [];
    });
    const all = Promise.all([waiting(identityPublicKey, signal), balance(identityPublicKey, signal), moves]);
    live.compared = {
      askedAt,
      answered: Promise.all([all, transfers]).then(
        () => true,
        () => false,
      ),
    };
    this.ask(wallet, all, async (answer, order) => {
      // A sync that began after the question and ended meanwhile has stored what is newer.
      if (!answer || (live.comparedAt !== null && live.comparedAt >= askedAt)) {
        return;
      }
      const [waits, balanceSats, moved] = answer;
      // One that waited at the question may have been claimed since.
      const claimed =
        waits.ids.length > 0 ? await this.deps.store.finalPaymentIds(accountId, waits.ids) : new Set<string>();
      this.takeWaiting(wallet, { ...waits, ids: waits.ids.filter((id) => !claimed.has(id)) });
      await this.deps.store.setIncoming(accountId, this.incomingOf(wallet));
      const explained = await this.storeMissed(wallet, moved, balanceSats);
      // The event of a payment that left meanwhile stores the balance after it, and the answer to a later question has
      // stored a newer one.
      if (live.sentAt !== sentAt || live.balanceFrom > order) {
        return;
      }
      if (explained) {
        live.balanceFrom = order;
        await this.deps.store.setBalance(accountId, balanceSats);
        // As after a sync: what happens next is measured by this balance.
        wallet.balanceSats = balanceSats;
        live.syncedSats = balanceSats;
        live.sent.clear();
        live.uncounted.clear();
        // A sync that began before the question may hold the older balance (`storeSync`); another one follows it.
        if (live.syncStartedAt !== null && live.syncStartedAt < askedAt) {
          live.sentAt = this.now();
        }
        this.deps.balanceOrPaymentsChanged?.();
      } else if (live.incoming.size === 0 && (await this.deps.store.raiseBalance(accountId, balanceSats))) {
        live.balanceFrom = order;
        // Before the first sync of this open there is no balance to compare with; that sync stores its own.
        if (wallet.balanceSats !== undefined) {
          // A sync that runs may have read before the claim that raised the balance (`storeSync`).
          live.claimedAt = this.now();
          wallet.balanceSats = balanceSats;
        }
        this.deps.balanceOrPaymentsChanged?.();
      }
    });
  }

  /**
   * Asks only which transfers wait, and stores those not known yet. It takes none away: an event may have named one since
   * the question, and the sync that follows the connect tells which were claimed.
   */
  private arrivedNow(wallet: Wallet): void {
    const { accountId, identityPublicKey } = wallet;
    const { waiting } = this.events as OperatorEventSource;
    const question = waiting(identityPublicKey, AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS));
    this.ask(wallet, question, async (waits) => {
      if (!waits || waits.ids.length === 0) {
        return;
      }
      // One that waited at the question may have been claimed since.
      const claimed = await this.deps.store.finalPaymentIds(accountId, waits.ids);
      this.takeWaiting(wallet, { ...waits, ids: waits.ids.filter((id) => !claimed.has(id)), more: true });
      await this.deps.store.setIncoming(accountId, this.incomingOf(wallet));
    });
  }

  /**
   * Stores the payments among `transfers` that left and are not stored yet, or whose outcome is not. Says whether the
   * payments the stored balance does not contain yet explain `balanceSats`: these, and those stored before without the
   * balance after them (`uncounted`). It is then the stored balance less their sats, plus what was received and claimed
   * elsewhere since.
   */
  private async storeMissed(
    wallet: Wallet,
    transfers: readonly RecentTransfer[],
    balanceSats: number,
  ): Promise<boolean> {
    const { accountId, live } = wallet;
    if (transfers.length === 0) {
      return false;
    }
    const ids = transfers.map(({ id }) => id);
    const stored = await this.deps.store.paymentStatuses(accountId, ids);
    // There is one: without it nobody asked for the transfers (`compareNow`).
    const last = (await this.deps.store.lastSync(accountId)) as { balanceSats: number };
    let received = 0;
    for (const { sent, ...transfer } of transfers) {
      const isNew = !stored.has(transfer.id);
      if (!sent) {
        received += isNew && transfer.status === TRANSFER_COMPLETED ? transfer.sats : 0;
        continue;
      }
      const event: TransferEvent = { kind: 'outgoing', ...transfer };
      const status = sendStatus(event);
      if (isNew && status !== 'failed') {
        live.sent.set(transfer.id, transfer.sats);
        live.uncounted.set(transfer.id, transfer.sats);
      }
      if (isNew || (stored.get(transfer.id) === 'pending' && status !== 'pending')) {
        await this.announce(wallet, event);
        // The stream should have named it: a gap, unless its event still comes (`reportGaps`).
        if (this.followedSinceSync(wallet)) {
          live.suspects.set(transfer.id, status);
        }
      }
    }
    const { uncounted } = live;
    return uncounted.size > 0 && last.balanceSats - sum([...uncounted.values()]) + received === balanceSats;
  }

  /** Stores a payment that left as the operators name it, if it is one the wallet lists. */
  private async announce(wallet: Wallet, event: TransferEvent): Promise<void> {
    const method = eventMethod(event);
    if (!method) {
      return;
    }
    wallet.live.unread.add(event.id);
    await this.deps.store.announcePayment(wallet.accountId, {
      id: event.id,
      method,
      status: sendStatus(event),
      totalSats: event.sats,
      // The SDK names whole seconds, so the time does not move when a sync stores the payment again.
      paidAt: new Date(Math.floor((event.createdAt ?? this.now()) / 1000) * 1000),
    });
    this.deps.balanceOrPaymentsChanged?.();
  }

  /** The stream is open since before the last sync began: every change after that sync should have been an event. */
  private followedSinceSync({ live }: Wallet): boolean {
    const since = live.stream?.connectedSince ?? null;
    return since !== null && live.comparedAt !== null && since <= live.comparedAt;
  }

  /** Follows an answer about the transfers that wait; says whether one is new and whether one waits no longer. */
  private takeWaiting(
    wallet: Wallet,
    { ids, sats: values, more }: WaitingTransfers,
  ): { found: boolean; gone: boolean } {
    const { incoming } = wallet.live;
    const gone = more ? [] : [...incoming.keys()].filter((id) => !ids.includes(id));
    const found = ids.filter((id) => !incoming.has(id));
    gone.forEach((id) => incoming.delete(id));
    found.forEach((id) => incoming.set(id, values?.get(id) ?? 0));
    if (found.length > 0 && this.events) {
      this.followClaim(wallet);
    }
    return { found: found.length > 0, gone: gone.length > 0 };
  }

  /**
   * What a check answered about the transfers that wait: the safety net of the events. A transfer no event named counts
   * from now on, and one that no longer waits was claimed elsewhere, so the wallet is compared: what a sync of this
   * service claimed is a stored payment and no longer among the waiting ones (`storeSync`).
   */
  private waitingAnswered(wallet: Wallet, waiting: WaitingTransfers): void {
    const { found, gone } = this.takeWaiting(wallet, waiting);
    if (found || gone) {
      this.write(wallet, () => this.deps.store.setIncoming(wallet.accountId, this.incomingOf(wallet)));
    }
    if (gone) {
      this.compareNow(wallet);
      this.syncFromNow(wallet);
    }
  }

  /**
   * Remembers what a sync changed although no event had named it, while the stream was open since before the sync
   * before: from then on every change should have been an event. A payment counts once the next sync has ended and its
   * event still has not come (`reportGaps`); a balance that moved with no payment and no event counts at once.
   */
  private findGaps(wallet: Wallet, changed: ReadonlyMap<string, string>, balanceChanged: boolean): void {
    const { live } = wallet;
    this.reportGaps(wallet);
    if (!this.followedSinceSync(wallet)) {
      return;
    }
    for (const [id, status] of changed) {
      live.suspects.set(id, status);
    }
    if (balanceChanged && changed.size === 0 && live.eventAt < (live.comparedAt as number)) {
      this.deps.log.warn('spark event gap', { account: wallet.accountId, found: 'balance', count: 1 });
    }
  }

  /** Logs the gaps of the event stream that a sync found: one line to count, without ids and amounts. */
  private reportGaps(wallet: Wallet): void {
    const { suspects, announced } = wallet.live;
    // An event that says more than the payment (the operators know the outcome first) is no gap.
    const count = [...suspects].filter(([id, status]) => {
      const said = announced.get(id);
      return said === undefined || (said === 'pending' && status !== 'pending');
    }).length;
    suspects.clear();
    if (count > 0) {
      this.deps.log.warn('spark event gap', { account: wallet.accountId, found: 'payment', count });
    }
  }

  /** Has the running refreshes of the open wallets carried out by a sync that begins from now on, at most one each. */
  private async refreshes(wallets: ReadonlyMap<string, Wallet>): Promise<void> {
    for (const { id, accountId } of await this.deps.store.runningRefreshes([...wallets.keys()])) {
      const wallet = wallets.get(accountId) as Wallet;
      // The wallet may have closed while the store answered: its next open takes the refresh up.
      if (wallet.state === 'open' && wallet.live.refresh !== id) {
        wallet.live.refresh = id;
        this.compareNow(wallet);
        this.syncFromNow(wallet);
      }
    }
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
    const { live } = wallet;
    live.syncStartedAt = started;
    live.refreshing = live.refresh;
    let syncError: string | null = null;
    try {
      const result = (await sdk.syncWallet({})) as { lastSyncError?: { message?: unknown } } | undefined;
      // The SDK answers an error of its reads instead of throwing it: what it has is stored, but it is no comparison.
      if (result?.lastSyncError) {
        syncError = sparkErrorCode(new Error(String(result.lastSyncError.message)));
      }
    } catch (error) {
      // A claim that a size refusal stopped (`SIZE_REFUSALS`) leaves the wallet usable: it stays `ready` with the
      // balance it had and says why the transfer is not claimed. The transfer stays pending at the operators.
      if (wallet.refusal) {
        await this.deps.store.setWalletState(wallet.accountId, {
          status: 'ready',
          errorCode: claimRefusalCode(wallet.refusal),
        });
      }
      const code = wallet.refusal ? claimRefusalCode(wallet.refusal) : sparkErrorCode(error);
      // A sync the stop of the service ended leaves its refresh running: the next start takes it up.
      if (live.refreshing && code !== 'stopped') {
        await this.deps.store.endRefresh(live.refreshing, code);
      }
      throw error;
    }
    const { refusal, settleMark } = wallet;
    const claim = {
      startedAt: started,
      waitedMs,
      claimMs: this.now() - started,
      refusal,
      settleMark,
      sends,
      syncError,
    };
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
   * Logs the sync once it changed the balance, or waited or took `SPARK_SYNC_LOG_MS` or longer (no amounts).
   */
  private async storeSync(
    wallet: Wallet,
    sdk: SdkInstance,
    claim: {
      startedAt: number;
      waitedMs: number;
      claimMs: number;
      refusal: string | null;
      settleMark: number;
      sends: number;
      syncError: string | null;
    },
    storeWaitMs: number,
  ): Promise<void> {
    const started = this.now();
    const { live } = wallet;
    const info = await sdk.getInfo({ ensureSynced: false });
    const changed = await this.storePayments(wallet, sdk);
    await this.deps.store.settleSends(wallet.accountId);
    // Cleared only when no send ended `unknown` or `swap-interrupted` after the claim: such an outcome needs a claim
    // made after it, so the next sync still waits for no signature.
    if (wallet.settleMark === claim.settleMark) {
      wallet.settle = false;
    }
    // The same when the SDK went on after the refused claim: the balance is stored with the reason next to it. The
    // refusal is the claim's, kept from its piece of work (this step asks the device nothing).
    const { refusal } = claim;
    const syncedSats = toNumber(info.balanceSats);
    const balanceChanged = await this.inOrder(wallet, async () => {
      // What was claimed is a payment now and no longer waits; both change in one statement with the balance.
      if (live.incoming.size > 0) {
        const claimed = await this.deps.store.finalPaymentIds(wallet.accountId, [...live.incoming.keys()]);
        claimed.forEach((id) => live.incoming.delete(id));
      }
      // A payment left after this sync began, or a transfer was claimed whose leaves this sync had not read: its balance
      // is older than the one stored then, so it is not stored over it; the sync that follows stores its own.
      const missesClaim = live.claimedAt > claim.startedAt && syncedSats < (wallet.balanceSats as number);
      const outdated = (live.sentAt > claim.startedAt && wallet.balanceSats !== undefined) || missesClaim;
      if (missesClaim) {
        live.syncAgain = true;
      }
      const balanceSats = outdated ? (wallet.balanceSats as number) : syncedSats;
      if (!outdated) {
        // The SDK may know a payment before the balance after it: one that did not move does not contain it.
        if (syncedSats !== wallet.balanceSats) {
          live.uncounted.clear();
        }
        live.syncedSats = syncedSats;
        live.sent = new Map(live.uncounted);
      }
      const incoming = this.incomingOf(wallet);
      const firstBalance = await this.deps.store.setWalletState(wallet.accountId, {
        status: 'ready',
        ...(outdated ? {} : { balanceSats }),
        ...(outdated || incoming ? { incoming } : {}),
        ...(refusal ? { errorCode: claimRefusalCode(refusal) } : {}),
      });
      const moved = wallet.balanceSats !== balanceSats;
      if (firstBalance || moved || changed.size > 0) {
        this.deps.balanceOrPaymentsChanged?.();
      }
      wallet.balanceSats = balanceSats;
      this.findGaps(wallet, changed, moved);
      live.comparedAt = claim.startedAt;
      return moved;
    });
    // What only another sync finishes keeps `spark.sync` syncing the wallet at every run: a refused claim, older
    // history left to read, a send that ended after the claim, a payment still pending or a send of unknown outcome.
    if (this.incoming.source && !refusal && wallet.backfillOffset === null && wallet.checks.sends === claim.sends) {
      wallet.checks.settled = !(await this.deps.store.unsettled(wallet.accountId));
    }
    const storeMs = this.now() - started;
    // Everything is stored: the refresh this sync carried out ends now.
    if (live.refreshing) {
      const code = refusal ? claimRefusalCode(refusal) : claim.syncError;
      await this.deps.store.endRefresh(live.refreshing, code);
    }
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
   * is skipped. Answers the payments that were new or changed their status, with that status.
   */
  private async storePayments(wallet: Wallet, sdk: SdkInstance): Promise<Map<string, string>> {
    const pending = await this.deps.store.pendingPaymentIds(wallet.accountId);
    const changed = new Map<string, string>();
    let pages = 0;
    let read = 0;
    while (pages < SPARK_MAX_PAYMENT_PAGES) {
      pages++;
      const page = await this.storePage(wallet, sdk, read, changed);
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
      const page = await this.storePage(wallet, sdk, wallet.backfillOffset, changed);
      wallet.backfillOffset = page.last ? null : wallet.backfillOffset + SPARK_PAYMENTS_PER_PAGE;
    }
    return changed;
  }

  /** Reads and stores one page of payments, newest first, and adds those that were new or changed to `changed`. */
  private async storePage(
    wallet: Wallet,
    sdk: SdkInstance,
    offset: number,
    changed: Map<string, string>,
  ): Promise<{ ids: string[]; last: boolean; known: boolean }> {
    const { accountId, live } = wallet;
    const { payments } = await sdk.listPayments({ offset, limit: SPARK_PAYMENTS_PER_PAGE, sortAscending: false });
    const ids = payments.map((payment) => payment.id);
    const known = await this.deps.store.finalPaymentIds(accountId, ids);
    const stored = new Set(await this.deps.store.upsertPayments(accountId, payments.map(toStoredPayment)));
    payments
      .filter((payment) => stored.has(payment.id) && isListed(payment))
      .forEach(({ id, status }) => changed.set(id, status));
    // A payment an event stored was not read before, so it does not say that the payments before it are known.
    const knownBefore = ids.some((id) => known.has(id) && !live.unread.has(id));
    ids.forEach((id) => live.unread.delete(id));
    return { ids, last: payments.length < SPARK_PAYMENTS_PER_PAGE, known: knownBefore };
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
    await this.refreshes(wallets);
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
        // Right after the publish the SDK names no fee yet; the package the device signed does.
        const stored = toStoredPayment(payment);
        const feeSats = stored.feeSats || toNumber(signedPackage.unsigned.feeSat as number | undefined);
        await this.deps.store.upsertPayments(request.accountId, [{ ...stored, feeSats }]);
      }
      await this.deps.store.publishedSend(request.id, payment?.id ?? null);
    } finally {
      this.logSendStep(wallet, request, 'publish', times, started);
    }
  }
}
