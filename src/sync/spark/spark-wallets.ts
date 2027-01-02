import type { BalanceReloadSource } from '../balances/balance-reloads';
import type { SyncLogger } from '../logger';
import type { ClaimCall, FollowClaimCalls } from './claim-calls';
import { ClaimLeavesError, RECENT_PAGE, RecentTransfer, WaitingTransfers } from './claim-leaves';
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
  PendingPayment,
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

/** How often one balance is asked for again because a transfer was claimed around the question (`balanceNow`). */
export const MAX_BALANCE_ROUNDS = 4;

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
  /** What the events of the operators and the comparisons with them know of the wallet. */
  live: LiveWallet;
};

/** What the event path did not deliver: found by a question, a check or a sync instead (`reportGaps`). */
type Suspect = {
  /** A payment, a transfer that waits, or the end of a claim. */
  found: 'payment' | 'transfer' | 'claim';
  id: string;
  /** The status it was found with, in the words of `sendStatus`. */
  status: string;
  /** How many syncs had begun when it was found. */
  syncs: number;
};

/** A transfer that waits to be claimed (`LiveWallet.incoming`). */
type WaitingTransfer = {
  sats: number;
  /** The last question put before its event, or the one whose answer named it: only a later one takes it away. */
  since: number;
  /**
   * The balance of a sync may hold it already: the last question put before that balance was stored. It is not shown as
   * waiting beside that balance, and not counted in addition to it, until the answer to a later question says that nobody
   * has begun to claim it (`releaseHeld`).
   */
  held?: number;
  /** A sync listed its payment with a balance that lacked its sats, and left it to the next sync, once (`storeSync`). */
  late?: boolean;
  /** Nobody answered the question put with its event whether it still waits (`askWaiting`). */
  unanswered?: boolean;
  /** Its claim was found: a gap or none, and never another one (`suspectClaims`). */
  told?: boolean;
};

/** The state of a wallet's events (docs/sync-service.md, "Events of the operators"); times are of the clock `now`. */
type LiveWallet = {
  /** The event stream; undefined without a source of events. */
  stream?: EventStream;
  /** The writes of the events, one after another, beside the wallet's queue. */
  writes: Promise<void>;
  /** The questions to the operators that are open: each adds its write once it is answered (`ask`). */
  asked: Promise<void>;
  /**
   * The balance questions to the operators, one after another (`readBalance`): two that are open at once may be read in
   * either order, and the number of a question would not say which balance is the later one.
   */
  reading: Promise<void>;
  /** The transfers that wait to be claimed: named by an event or an answer, not stored as a payment. */
  incoming: Map<string, WaitingTransfer>;
  /** The number of the last question whose answer about the waiting transfers was taken (`takeWaiting`). */
  waitingFrom: number;
  /**
   * The last question put before a balance was stored last. The answer to it, or to one before it, may have been read
   * before that balance was: a transfer it names may have been claimed since and be in the balance (`takeWaiting`).
   */
  storedAt: number;
  /**
   * A write of what waits may have failed: the stored transfers may differ from `incoming`, so the next balance is stored
   * with what waits beside it in the same statement, whether or not that changed. Also from the open on, until a balance
   * is stored with what waits: the stored transfers are those of an earlier open, which may have ended between a claim
   * and the balance that holds it, so they belong to the stored balance and to no other.
   */
  unstored: boolean;
  /**
   * The balance a quick comparison raised before the first sync of this open ended: that sync does not store a lower
   * balance over it, which it read before the claim or after a payment that left since (`storeSync`).
   */
  raisedSats: number | null;
  /**
   * Transfers that were claimed and whose sats the stored balance holds, until a sync tells the same: with their sats, or
   * 0 where `syncedSats` holds them. None of them is waiting any more, and none is counted a second time.
   */
  counted: Map<string, number>;
  /** When a claim was last stored. */
  claimedAt: number;
  /** The transfers whose claim the device signed for this service (the last `MAX_ANNOUNCED`): their end is no gap. */
  signed: Set<string>;
  /** The transfers the events named, with what the last event said of each (the last `MAX_ANNOUNCED`). */
  announced: Map<string, { said: string; status: string }>;
  /** Payments stored from an event that no sync has read yet: they do not say that the older ones are known. */
  unread: Set<string>;
  /** What was found and no event had named: a gap, unless the event still comes before the next sync ends. */
  suspects: Map<string, Suspect>;
  /** How many syncs have begun. */
  syncs: number;
  /** When the running sync began, or null while none runs; its store step belongs to it. */
  syncStartedAt: number | null;
  /** Something happened after the running sync began: another one follows it. */
  syncAgain: boolean;
  /** When the sync began that the wallet's stored data comes from; null before the first one ended. */
  comparedAt: number | null;
  /** When the last quick comparison asked that was answered in full; `-Infinity` before the first. */
  sureAt: number;
  /** When the last event of a payment, and the last event of an outgoing one, was taken. */
  eventAt: number;
  sentAt: number;
  /**
   * The balance of the last sync, or of the last quick comparison the payments explained; and the sats of each payment
   * the events said left since. Null until there is one: the stored balance of an earlier open serves as well.
   */
  syncedSats: number | null;
  sent: Map<string, number>;
  /** The payments that left and are not in the stored balance yet, with their sats (`storeMissed`). */
  uncounted: Map<string, number>;
  /** How many questions were put to the operators, and the number of the one whose balance was stored last. */
  questions: number;
  balanceFrom: number;
  /**
   * The number a sync took when it had read the balance it stored last: a question put before may have been answered
   * before or after that read (`compareNow`).
   */
  syncFrom: number;
  /**
   * How many balances the operators answered were stored: one stored after a sync read its balance and before it
   * stores it may be the later of the two, so that sync stores none (`storeSync`).
   */
  answered: number;
  /** The refresh the next sync that starts carries out, and the one the running sync does. */
  refresh: string | null;
  refreshing: string | null;
};

const newLiveWallet = (): LiveWallet => ({
  writes: Promise.resolve(),
  asked: Promise.resolve(),
  reading: Promise.resolve(),
  incoming: new Map(),
  waitingFrom: 0,
  storedAt: 0,
  unstored: true,
  raisedSats: null,
  counted: new Map(),
  claimedAt: 0,
  signed: new Set(),
  announced: new Map(),
  unread: new Set(),
  suspects: new Map(),
  syncs: 0,
  syncStartedAt: null,
  syncAgain: false,
  comparedAt: null,
  sureAt: -Infinity,
  eventAt: 0,
  sentAt: 0,
  syncedSats: null,
  sent: new Map(),
  uncounted: new Map(),
  questions: 0,
  balanceFrom: 0,
  syncFrom: -1,
  answered: 0,
  refresh: null,
  refreshing: null,
});

/**
 * How far before the end of the last stored sync the quick comparison looks for transfers: that sync read the operators
 * before it ended, and its time is by another clock than theirs.
 */
export const RECENT_MARGIN_MS = 300_000;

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
  /** Follows the claim calls of this process: how a claim of this service ends (`claim-calls.ts`). */
  claims: FollowClaimCalls;
  /** Asks which transfers wait (`OperatorClaimLeaves.waiting`), beside the limit of the checks. */
  waiting: (identityPublicKey: string, signal: AbortSignal) => Promise<WaitingTransfers>;
  /** Asks for the newest transfers created after `sinceMs`, sent and received (`OperatorClaimLeaves.recent`). */
  recent: (identityPublicKey: string, sinceMs: number, signal: AbortSignal) => Promise<RecentTransfer[]>;
  /** Asks for the transfers `ids` of the wallet, at most `RECENT_PAGE` (`OperatorClaimLeaves.named`). */
  named: (identityPublicKey: string, ids: readonly string[], signal: AbortSignal) => Promise<RecentTransfer[]>;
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
   * Called when the total and the history of an account can be computed again (the jobs `portfolio` and
   * `history.match`): at once after an event, a comparison or a publish stored a payment or a balance, and after a sync
   * that changed the stored balance (the first one included) or a stored payment, once both are stored. A sync that finds
   * nothing changed calls it as well while something may have been stored before that was not reported (`unreported`):
   * after an open, a publish, or a sync that failed while it stored.
   */
  balanceOrPaymentsChanged?: () => void;
  /** The reloads of the balances accounts asked for (`takeReloads`). */
  balanceReloads?: BalanceReloadSource;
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
  /** Ends the following of the claim calls. */
  private stopClaims?: () => void;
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
      asked: ({ live }) => ++live.questions,
      answered: (wallet, waiting, order) => this.waitingAnswered(wallet, waiting, order),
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
    // What the wallets wait for now: a write of an answer may put the next question, and a piece of work queue another.
    const busy = () => [...this.wallets.values()].flatMap(({ tail, live }) => [tail, live.asked, live.writes]);
    let awaited: Promise<void>[];
    do {
      awaited = busy();
      await Promise.all(awaited);
    } while (busy().some((promise) => !awaited.includes(promise)));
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
      unreported: true,
      checks: newWalletChecks(),
      reloads: [],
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
        this.stopClaims = this.events?.claims((call) => this.claimCalled(call));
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
   * send runs (`wallet.timing`) it is counted and timed for the step's log line. A claim the device signed is remembered
   * (`LiveWallet.signed`). Nothing else changes: the same arguments, the same answer or error, the same order.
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
          const { transferId } = Object(args[3] === 'prepareClaim' ? args[4]?.[0] : undefined) as {
            transferId?: unknown;
          };
          // The SDK has a session again when it prepares a claim: a question about this transfer that nobody answered,
          // as in the last seconds of a session, is put again, before the device is asked.
          const unanswered = typeof transferId === 'string' && wallet.live.incoming.get(transferId)?.unanswered;
          if (unanswered && this.events && wallet.state === 'open') {
            this.askWaiting(wallet, transferId as string);
          }
          const answer = await bridge.call(...args);
          if (args[3] === 'prepareClaim') {
            const { signed } = wallet.live;
            if (typeof transferId === 'string') {
              signed.add(transferId);
            }
            if (signed.size > MAX_ANNOUNCED) {
              signed.delete([...signed][0]);
            }
          }
          return answer;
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
        if (work.key === 'sync') {
          this.syncEnded(wallet);
        }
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

  /** The service stops: the running checks and the event streams end without an effect and no other starts. */
  stopChecks(): void {
    this.incoming.stopAll();
    this.stopClaims?.();
    for (const wallet of this.wallets.values()) {
      wallet.live.stream?.stop();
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
    this.reportGaps(wallet, live.syncs);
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
    wallet.live.stream = new EventStream(
      this.events.follow,
      wallet.identityPublicKey,
      {
        // The stream does not repeat what happened while it was away, so the wallet is compared after every connect: also
        // after the first one of an open, for what arrived or left since the comparison of the open (`finishOpen`).
        connected: () => {
          if (lost !== null) {
            this.deps.log.info('spark events connected again', { account });
          }
          lost = null;
          this.compareNow(wallet);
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
    const status = sendStatus(event);
    const said = event.kind === 'incoming' ? `incoming-${event.status}` : status;
    // The operators send an event of an outgoing transfer several times.
    if (isSwap(event) || live.announced.get(event.id)?.said === said) {
      return;
    }
    const named = live.announced.delete(event.id);
    live.announced.set(event.id, { said, status });
    if (live.announced.size > MAX_ANNOUNCED) {
      live.announced.delete([...live.announced.keys()][0]);
    }
    live.eventAt = this.now();
    if (event.kind === 'outgoing') {
      live.sentAt = live.eventAt;
      if (status === 'failed') {
        live.sent.delete(event.id);
        live.uncounted.delete(event.id);
      } else {
        live.sent.set(event.id, event.sats);
        if (!named) {
          live.uncounted.set(event.id, event.sats);
        }
      }
      // The payment, and then the balance the operators answer now.
      this.write(wallet, () => this.announce(wallet, event));
      this.askBalance(wallet);
      // A pending payment is stored in full with its event; its outcome is an event of its own.
      if (status === 'pending') {
        return;
      }
    } else if (isClaimable(event) && !live.counted.has(event.id)) {
      const waited = live.incoming.has(event.id);
      // An event may come late: its transfer may be claimed and in the stored balance already, its payment not listed
      // yet. So an arrival is not shown on the word of its event, but once the operators answer a question put after it
      // that nobody has begun to claim it (`askWaiting`).
      live.incoming.set(event.id, {
        ...live.incoming.get(event.id),
        sats: event.sats,
        since: live.questions,
        ...(waited ? {} : { held: live.questions }),
      });
      this.write(wallet, async () => {
        // A check may have found the transfer before its event came, and a sync may have claimed it since. One that waits
        // still goes only with the balance that holds it, also when its payment is stored already (`outcomeTaken`).
        if (waited) {
          await this.storeWaiting(wallet);
        } else if ((await this.deps.store.finalPaymentIds(wallet.accountId, [event.id])).has(event.id)) {
          // It was not shown yet, so nothing that is shown changes.
          live.incoming.delete(event.id);
        }
      });
      if (!waited) {
        this.askWaiting(wallet, event.id);
      }
    } else if (status === 'failed') {
      // The operators say of this very transfer that it went back.
      this.write(wallet, () => this.dropReturned(wallet, [{ ...event, sent: false }]));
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
    });
    // A transfer that still counts as waiting is a payment now: it was claimed, and its claim call did not tell.
    if (type === 'paymentSucceeded' && live.incoming.has(payment.id)) {
      this.askBalance(wallet, [payment.id]);
    }
  }

  /**
   * Asks which transfers wait, after an event named the arrival of the transfer `id`: when nobody has begun to claim it,
   * it shows from this answer on (`releaseHeld`). When the answer does not name it, it was claimed before its event came,
   * or went back: the balance is asked for, and it goes with the balance that holds it. Without an answer it stays out of
   * what is shown until a check or the sync the event started tells.
   */
  private askWaiting(wallet: Wallet, id: string): void {
    const { waiting } = this.events as OperatorEventSource;
    void this.ask(
      wallet,
      () => waiting(wallet.identityPublicKey, AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS)),
      async (waits, order) => {
        const transfer = wallet.live.incoming.get(id);
        if (transfer) {
          // Asked again when the SDK prepares its claim, with the session it has then (`timedBridge`).
          transfer.unanswered = !waits;
        }
        if (!waits) {
          return;
        }
        if (this.releaseHeld(wallet, waits, order)) {
          await this.storeWaiting(wallet);
        }
        if (this.goneOf(wallet, waits, order).includes(id)) {
          void this.askBalance(wallet);
        } else if (order <= wallet.live.storedAt && transfer?.held !== undefined && waits.claimable?.has(id)) {
          // A balance was stored since the question was put, so this answer does not show the transfer (`releaseHeld`):
          // the question is put again, after that balance.
          this.askWaiting(wallet, id);
        }
      },
    );
  }

  /** A claim call of this service: once it has ended, the transfer it claimed waits no longer. */
  private claimCalled({ identityPublicKey, ended }: ClaimCall): void {
    const wallet = this.openWallets().find((open) => open.identityPublicKey === identityPublicKey);
    if (!wallet) {
      return;
    }
    void ended.then(async () => {
      if (wallet.state === 'open' && wallet.live.incoming.size > 0) {
        await this.claimEnded(wallet);
      }
    });
  }

  /**
   * Asks which transfers still wait and then, for those that do not, for the balance after them (`askBalance`): the
   * balance first and what waits after it, one after the other. A sum never tells which transfers a balance holds: a
   * second claim and a payment of the same sats that nobody named yet cancel each other. While the transfer still waits,
   * the question is put again, `left` times; after that, or without an answer, the event of the SDK or the end of the
   * sync that made the call tells. Resolves once the last of these answers is stored or failed; never rejects.
   */
  private async claimEnded(wallet: Wallet, left = 1): Promise<void> {
    const { identityPublicKey, live } = wallet;
    const { waiting } = this.events as OperatorEventSource;
    let next: Promise<void> | undefined;
    await this.ask(
      wallet,
      () => waiting(identityPublicKey, AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS)),
      async (waits, order) => {
        // Another answer may have told it meanwhile.
        if (!waits || live.incoming.size === 0) {
          return;
        }
        const gone = this.goneOf(wallet, waits, order);
        if (gone.length > 0) {
          next = this.askBalance(wallet, gone);
        } else if (left > 0) {
          next = this.claimEnded(wallet, left - 1);
        }
      },
    );
    await next;
  }

  /**
   * The balance the operators answer now, and which of the waiting transfers it holds: `gone`, those known to be claimed
   * before the question. An answer says nothing about the transfers in it, so what waits is asked for after it: what
   * waits then was not in it. What does not wait then may have been claimed before or after the answer, so it counts as
   * claimed and the balance is asked for once more. Undefined when the operators name only a part of what waits, or a
   * claim comes between again and again. `named`: transfers an answer named that are not in `incoming` yet. `waits`: the
   * last answer about what waits, to a question put after the one numbered `order`.
   */
  private async balanceNow(
    wallet: Wallet,
    signal: AbortSignal,
    claimed: readonly string[],
    named: readonly string[] = [],
  ): Promise<{ balanceSats: number; gone: string[]; order: number; waits: WaitingTransfers } | undefined> {
    const { identityPublicKey, live } = wallet;
    const { waiting } = this.events as OperatorEventSource;
    const gone = new Set(claimed);
    for (let round = 0; round < MAX_BALANCE_ROUNDS; round++) {
      const { order, balanceSats } = await this.readBalance(wallet, signal);
      const open = [...live.incoming.keys(), ...named].filter((id) => !gone.has(id));
      const waits: WaitingTransfers =
        open.length > 0 ? await waiting(identityPublicKey, signal) : { ids: [], more: false };
      if (waits.more) {
        return undefined;
      }
      const since = open.filter((id) => !waits.ids.includes(id));
      if (since.length === 0) {
        return { balanceSats, gone: [...gone], order, waits };
      }
      since.forEach((id) => gone.add(id));
    }
    return undefined;
  }

  /**
   * Asks the operators for the balance, after every balance question of the wallet put before was answered or failed,
   * and numbers the question when it is put: of two answers the one with the higher number was read later. A question
   * that waits no longer than its own time limit (`signal`), which the one before it has too.
   */
  private readBalance(wallet: Wallet, signal: AbortSignal): Promise<{ order: number; balanceSats: number }> {
    const { identityPublicKey, live } = wallet;
    const { balance } = this.events as OperatorEventSource;
    const read = live.reading.then(async () => {
      const order = ++live.questions;
      return { order, balanceSats: await balance(identityPublicKey, signal) };
    });
    live.reading = read.then(
      () => undefined,
      () => undefined,
    );
    return read;
  }

  /**
   * Asks for the balance after a payment left or the transfers `claimed` were claimed, and stores it. When the answer
   * cannot be stored, a sync tells.
   */
  private askBalance(wallet: Wallet, claimed: readonly string[] = []): Promise<void> {
    const { live } = wallet;
    const askedAt = this.now();
    // The answer is of a moment after these left.
    const left = [...live.uncounted.keys()];
    const signal = AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS);
    return this.ask(
      wallet,
      () => this.balanceNow(wallet, signal, claimed),
      async (answer) => {
        if (answer && this.releaseHeld(wallet, answer.waits, answer.order)) {
          await this.storeWaiting(wallet);
        }
        if ((live.comparedAt !== null && live.comparedAt > askedAt) || (answer && live.balanceFrom > answer.order)) {
          // A sync that began after the question, or the answer to a later question, has stored a newer balance.
          return;
        }
        if (claimed.length > 0 && !claimed.some((id) => live.incoming.has(id))) {
          // Another answer has stored the balance that holds them meanwhile.
          return;
        }
        if (answer && live.syncFrom > answer.order) {
          // A sync read its balance after this question was put, and stored it: nobody can tell which of the two was
          // read later. The sync's stays, and the balance is asked for again.
          void this.askBalance(wallet, claimed);
          return;
        }
        if (answer && (await this.storeBalance(wallet, answer))) {
          left.forEach((id) => live.uncounted.delete(id));
        } else {
          this.syncFromNow(wallet);
        }
      },
    );
  }

  /**
   * The least the wallet can hold once the waiting transfers `gone` were claimed: the last balance that was explained,
   * less what left since, plus what was claimed since. Null while there is no balance to start from.
   */
  private leastSats({ live }: Wallet, gone: readonly string[]): number | null {
    if (live.syncedSats === null) {
      return null;
    }
    const claimed = this.newSats(live, gone);
    return live.syncedSats - sum([...live.sent.values()]) + sum([...live.counted.values()]) + claimed;
  }

  /** What the claim of the waiting transfers `ids` adds to the balance of the last sync: nothing for those it may hold. */
  private newSats({ incoming }: LiveWallet, ids: readonly string[]): number {
    return sum(
      ids.map((id) => incoming.get(id)).map((transfer) => (transfer?.held === undefined ? (transfer?.sats ?? 0) : 0)),
    );
  }

  /**
   * A sync stores its balance. Each transfer that still counts as waiting may be in it, whatever its sats and whatever
   * the payments add up to: leaves may be away in a swap, and a claim and a payment nobody named may cancel each other.
   * Only those stay shown that the answer `waits` names as not yet claimed: it was asked for after the balance was read
   * (question `order`), so they are not in it. None of the others is shown beside that balance from now on; says whether
   * one was until now. Without a source of events nobody can be asked: then the payments decide (`explained`).
   */
  private holdUnsure(
    live: LiveWallet,
    waits: WaitingTransfers | undefined,
    order: number,
    explained: boolean,
    release = false,
  ): boolean {
    let hidden = false;
    for (const [id, transfer] of live.incoming) {
      if (this.events && waits?.claimable?.has(id)) {
        // One that was held shows again where the caller stores what waits in the same statement (`release`), unless a
        // balance stored after that question holds it back.
        if (release && transfer.held !== undefined && transfer.held < order) {
          transfer.held = undefined;
        }
      } else if (!this.events && explained) {
        continue;
      } else if (transfer.held === undefined || transfer.since < order) {
        // Also one that is held already: an answer still on its way was given before this balance and must not release
        // it. One an event named after the question waits for the answer to its own question, which is later still.
        hidden ||= transfer.held === undefined;
        transfer.held = live.questions;
      }
    }
    return hidden;
  }

  /**
   * The answer to the question `order` names transfers nobody had begun to claim then, so no balance stored before that
   * question holds them: they show as waiting again. Says whether there was one. An answer that does not say so
   * releases none: its transfer stays out of what is shown until it is claimed.
   */
  private releaseHeld({ live }: Wallet, { claimable }: WaitingTransfers, order: number): boolean {
    // A balance stored since the question was put may have been read after its answer, and hold what the answer names.
    if (order <= live.storedAt) {
      return false;
    }
    let released = false;
    for (const [id, transfer] of live.incoming) {
      if (transfer.held !== undefined && transfer.held < order && claimable?.has(id)) {
        transfer.held = undefined;
        released = true;
      }
    }
    return released;
  }

  /**
   * Stores a balance the operators answered (`balanceNow`), and in the same statement that the transfers in it wait no
   * longer. Never a sum of its own: an answer may hold more than is known here. An answer below what the payments since
   * the last sync explain means that leaves are away in a swap that runs, and come back, or that a transfer went back
   * and was not claimed: it is not stored. `waits` is what waited after the balance was answered: a transfer it does not
   * name as not yet claimed, such as one an older answer named meanwhile, may be in the balance, so it leaves what is
   * shown in the same statement and is asked for again (`holdUnsure`).
   */
  private async storeBalance(
    wallet: Wallet,
    answer: { balanceSats: number; gone: readonly string[]; order: number; waits: WaitingTransfers },
  ): Promise<boolean> {
    const { balanceSats, gone, order, waits } = answer;
    const { accountId, live } = wallet;
    live.syncedSats ??= (await this.deps.store.lastSync(accountId))?.balanceSats ?? null;
    const least = this.leastSats(wallet, gone);
    if (least === null || balanceSats < least) {
      return false;
    }
    live.balanceFrom = order;
    live.answered++;
    wallet.balanceSats = balanceSats;
    const claimed = this.countClaimed(wallet, gone);
    const hidden = this.holdUnsure(live, waits, order, false);
    live.storedAt = live.questions;
    await this.storeBeside(wallet, balanceSats, claimed || hidden);
    // The payment of a claim comes with a sync. One that runs tells at its end whether it knows the claim, unless it has
    // stored its balance already.
    if (claimed && (live.syncStartedAt === null || live.syncStartedAt === live.comparedAt)) {
      this.syncFromNow(wallet);
    }
    this.deps.balanceOrPaymentsChanged?.();
    if (hidden) {
      void this.askBalance(wallet);
    }
    return true;
  }

  /**
   * Stores a balance, and what waits beside it in the same statement when that changed with it (`changed`) or an earlier
   * write of it may have failed: the stored transfers never stay beside a balance that holds them.
   */
  private async storeBeside(wallet: Wallet, balanceSats: number, changed: boolean): Promise<void> {
    const { accountId, live } = wallet;
    if (changed || live.unstored) {
      // Until it is stored: a failure leaves the stored transfers as they were.
      live.unstored = true;
      await this.deps.store.setClaimed(accountId, this.incomingOf(wallet), balanceSats);
      live.unstored = false;
    } else {
      await this.deps.store.setBalance(accountId, balanceSats);
    }
  }

  /**
   * Stores what waits. After a write of it that may have failed, together with the balance it belongs to: the balance
   * kept here may not be the stored one, and a transfer it holds would be missing beside the older one. While no
   * balance is known here to store it with, nothing is stored: the stored balance may hold a transfer or lack one. The
   * quick comparison of the open or of a connect stores what waits with the balance it reads (`compareNow`), or the
   * sync that runs does.
   */
  private async storeWaiting(wallet: Wallet): Promise<void> {
    const { accountId, live } = wallet;
    if (live.unstored && wallet.balanceSats !== undefined) {
      await this.deps.store.setClaimed(accountId, this.incomingOf(wallet), wallet.balanceSats);
      live.unstored = false;
      // The balance may be stored only now: the portfolio and the history follow it.
      this.deps.balanceOrPaymentsChanged?.();
    } else if (!live.unstored) {
      await this.deps.store.setIncoming(accountId, this.incomingOf(wallet));
    }
  }

  /**
   * The transfers shown as waiting that the answer `waits`, read after a balance, does not name as not yet claimed: that
   * balance may hold them (`holdUnsure`, which takes them out of what is shown).
   */
  private unsureOf({ incoming }: LiveWallet, { claimable }: WaitingTransfers): WaitingTransfer[] {
    const free = claimable ?? new Set<string>();
    return [...incoming]
      .filter(([id, { held }]) => held === undefined && !free.has(id))
      .map(([, transfer]) => transfer);
  }

  /** The stored balance holds the transfers `gone` from now on: they wait no longer. Says whether one still did. */
  private countClaimed(wallet: Wallet, gone: readonly string[]): boolean {
    const { live } = wallet;
    const claimed = gone.filter((id) => live.incoming.has(id));
    this.suspectClaims(wallet, claimed);
    for (const id of claimed) {
      live.counted.set(id, this.newSats(live, [id]));
      live.incoming.delete(id);
      live.claimedAt = this.now();
    }
    return claimed.length > 0;
  }

  /** Runs a write of an event after those before it; an error is logged, and the next sync stores the same again. */
  private write(wallet: Wallet, run: () => Promise<void>): void {
    wallet.live.writes = wallet.live.writes.then(run).catch((error) => {
      // What waits may not be stored as it is known here: the next balance is stored with it (`storeBeside`).
      wallet.live.unstored = true;
      this.deps.log.warn('spark event not stored', { account: wallet.accountId, error });
    });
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

  /** The transfers that wait for the wallet as the state shows them: without those its balance may hold already. */
  private incomingOf(wallet: Wallet, without: readonly WaitingTransfer[] = []): Incoming | null {
    const waiting = [...wallet.live.incoming.values()].filter((transfer) => !without.includes(transfer));
    const shown = waiting.filter(({ held }) => held === undefined);
    return shown.length > 0 ? { count: shown.length, sats: sum(shown.map(({ sats }) => sats)) } : null;
  }

  /**
   * Puts a question to the operators and stores its answer once it is there; `store` gets undefined when there is none.
   * The writes of later events do not wait for the answer. `order` numbers the questions: an answer may come after that to
   * a later one, and is then the older of the two (`balanceFrom`, `waitingFrom`). Resolves once `store` has run or
   * failed; never rejects.
   */
  private ask<T>(
    wallet: Wallet,
    question: (order: number) => Promise<T>,
    store: (answer: T | undefined, order: number) => Promise<void>,
  ): Promise<void> {
    const { live } = wallet;
    const order = ++live.questions;
    const asked = question(order)
      .catch((error) => this.notAnswered(wallet, error))
      .then((answer) => this.write(wallet, async () => (wallet.state === 'open' ? store(answer, order) : undefined)));
    live.asked = Promise.all([live.asked, asked]).then(() => undefined);
    return asked.then(() => live.writes);
  }

  /** A question to the operators has no answer. */
  private notAnswered(wallet: Wallet, error: unknown): undefined {
    this.deps.log.warn('spark operators did not answer', { account: wallet.accountId, code: answerCode(error) });
    return undefined;
  }

  /**
   * The quick comparison: stores which transfers wait, the payments that left and the balance as the operators answer
   * them now, within a fraction of a second, before the sync that takes seconds and tells everything. For what no event
   * says: what happened while the wallet was closed (`finishOpen`) or the stream was away (`connected`), what another
   * wallet with the same seed claimed, and a refresh.
   *
   * A lower balance may be the moment in which leaves are away in a swap, here or in another wallet with the same seed.
   * So it is stored only when the payments that left explain it to the sat (`storeMissed`), or when it holds a transfer
   * that waited (`storeBalance`); else the sync that follows every quick comparison stores it. A higher one is stored.
   * It holds nothing that is shown as waiting (`balanceNow`). Without an answer about the last transfers there are none
   * to explain a lower balance; what waits and a higher balance are stored all the same.
   *
   * A transfer that waits no longer was claimed, or went back to its sender. It stays among the waiting ones until a
   * balance that holds it is stored in its place, or the operators say of that transfer that it went back
   * (`dropReturned`): that it is missing from an answer says neither.
   */
  private compareNow(wallet: Wallet): void {
    if (!this.events) {
      return;
    }
    const { accountId, identityPublicKey, live } = wallet;
    const { sentAt } = live;
    const askedAt = this.now();
    const left = [...live.uncounted.keys()];
    const signal = AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS);
    const { waiting, recent, named } = this.events;
    // A sync that began after the question and ended meanwhile has stored what is newer.
    const outdated = () => live.comparedAt !== null && live.comparedAt >= askedAt;
    // Before the first sync of the account there is nothing to compare with.
    const transfers = this.deps.store
      .lastSync(accountId)
      .then((last) => (last ? recent(identityPublicKey, last.syncedAt - RECENT_MARGIN_MS, signal) : []))
      .catch((error) => {
        this.deps.log.warn('spark recent transfers not known', { account: accountId, code: answerCode(error) });
        return undefined;
      });
    const question = async (order: number) => {
      // What waits shows as soon as it is answered: the balance may wait for a balance question put before
      // (`readBalance`), and the balance next to what waits takes another question.
      const shown = waiting(identityPublicKey, signal).then((answered) => {
        this.write(wallet, async () => {
          if (wallet.state === 'open' && !outdated()) {
            await this.takeWaiting(wallet, answered, order);
          }
        });
        return answered;
      });
      const [waits, read, moved] = await Promise.all([
        shown,
        // Without the balance the answer about what waits still counts: it alone names a claim made elsewhere.
        this.readBalance(wallet, signal).catch((error) => this.notAnswered(wallet, error)),
        transfers,
      ]);
      const balanceSats = read?.balanceSats;
      if (waits.ids.length === 0 && live.incoming.size === 0) {
        // Nothing waited, so the answer names nothing a balance read after it could hold.
        return { waits, moved, answer: { balanceSats, gone: [], order: read?.order, waits } };
      }
      const gone = this.goneOf(wallet, waits, order);
      // A balance that was not answered a moment ago is not asked for again: the sync that follows tells it.
      const answer =
        balanceSats === undefined
          ? undefined
          : await this.balanceNow(wallet, signal, gone, waits.ids).catch((error) => this.notAnswered(wallet, error));
      return { waits, moved, answer: answer ?? { gone } };
    };
    this.ask<{
      waits: WaitingTransfers;
      moved?: RecentTransfer[];
      answer: { balanceSats?: number; gone: string[]; order?: number; waits?: WaitingTransfers };
    }>(wallet, question, async (compared, order) => {
      if (!compared || outdated()) {
        return;
      }
      const { waits, moved = [], answer } = compared;
      const { balanceSats, order: from = order } = answer;
      await this.dropReturned(wallet, moved);
      const gone = answer.gone.filter((id) => live.incoming.has(id));
      this.suspectClaims(wallet, gone);
      const received = await this.storeMissed(wallet, moved);
      const checkedAt = this.checkedAt(wallet);
      const followed = this.followed(wallet);
      if (compared.moved && !waits.more) {
        live.sureAt = askedAt;
      }
      // The event of a payment that left meanwhile stores the balance after it, and the answer to a later question has
      // stored a newer one.
      if (live.sentAt !== sentAt || live.balanceFrom > from) {
        return;
      }
      // A sync that began before this question read its balance after the question was put, and stored it: nobody can
      // tell which of the two was read later. The sync's stays, and the balance is asked for again.
      if (live.syncFrom > from) {
        void this.askBalance(wallet);
        return;
      }
      if (balanceSats !== undefined) {
        const last = await this.deps.store.lastSync(accountId);
        // The stored balance less what left and is not in it, plus what was claimed since.
        const goneSats = this.newSats(live, gone);
        const expected = (before: number) =>
          before - sum([...live.uncounted.values()]) + sum([...received.values()]) + goneSats;
        const exact = last !== null && expected(last.balanceSats) === balanceSats;
        // What waited after the balance was answered; without transfers, what waited when it was asked for (every answer
        // with a balance names it). A transfer named since may be in the balance: it leaves what is shown with it and
        // is asked for again (`holdUnsure`).
        const after = answer.waits as WaitingTransfers;
        if (exact && live.uncounted.size > 0) {
          live.balanceFrom = from;
          live.answered++;
          const claimed = this.countClaimed(wallet, gone);
          const hidden = this.holdUnsure(live, after, from, false);
          live.storedAt = live.questions;
          // As after a sync: what happens next is measured by this balance. Kept before it is stored: what waits
          // belongs to it from here on, also when the statement fails (`storeWaiting`).
          wallet.balanceSats = balanceSats;
          await this.storeBeside(wallet, balanceSats, claimed || hidden);
          if (hidden) {
            void this.askBalance(wallet);
          }
          live.syncedSats = balanceSats;
          live.sent.clear();
          live.uncounted.clear();
          [...live.counted.keys(), ...received.keys()].forEach((id) => live.counted.set(id, 0));
          // A sync that began before the question may hold the older balance (`storeSync`); another one follows it.
          if (live.syncStartedAt !== null && live.syncStartedAt < askedAt) {
            live.sentAt = this.now();
          }
          this.deps.balanceOrPaymentsChanged?.();
          return;
        }
        if (gone.length > 0) {
          if (await this.storeBalance(wallet, { balanceSats, gone, order: from, waits: after })) {
            left.forEach((id) => live.uncounted.delete(id));
            return;
          }
        } else {
          // A higher balance may hold what it takes out of what is shown: both change in one statement, or neither. They
          // are held here only once the balance is raised: the stored one does not hold them, and a statement that
          // fails changes nothing either.
          const unsure = this.unsureOf(live, after);
          const hidden = unsure.length > 0;
          const beside = hidden || live.unstored;
          const raise = beside
            ? this.deps.store.raiseClaimed(accountId, this.incomingOf(wallet, unsure), balanceSats)
            : this.deps.store.raiseBalance(accountId, balanceSats);
          const raised = await raise.catch((error: unknown) => {
            // The statement may be stored though its answer is lost: the first sync of this open stores no lower
            // balance over it (`storeSync`).
            if (live.comparedAt === null) {
              live.raisedSats = Math.max(live.raisedSats ?? 0, balanceSats);
            }
            throw error;
          });
          if (raised) {
            this.holdUnsure(live, after, from, false);
            if (beside) {
              live.unstored = false;
            }
            live.balanceFrom = from;
            live.answered++;
            live.storedAt = live.questions;
            left.forEach((id) => live.uncounted.delete(id));
            if (exact) {
              received.forEach((_sats, id) => live.counted.set(id, 0));
            } else if (followed && live.eventAt < checkedAt) {
              this.logGap(wallet, 'balance', 1);
            }
            // A sync that runs may have read before the claim that raised the balance (`storeSync`). Before the first sync
            // of this open there is no balance to compare with: that sync stores its own, unless it is the lower one.
            if (wallet.balanceSats !== undefined) {
              live.claimedAt = this.now();
              wallet.balanceSats = balanceSats;
            }
            if (live.comparedAt === null) {
              live.raisedSats = balanceSats;
            }
            this.deps.balanceOrPaymentsChanged?.();
            if (hidden) {
              void this.askBalance(wallet);
            }
          } else if (live.unstored && wallet.balanceSats === undefined) {
            // The first answer of this open, and the stored balance is not below it: what waits now is stored beside
            // that balance, in place of what an earlier open left. The stored balance may hold what the answered one
            // may hold, so that leaves what is shown as well.
            this.holdUnsure(live, after, from, false);
            await this.deps.store.setIncoming(accountId, this.incomingOf(wallet));
            live.unstored = false;
            if (hidden) {
              void this.askBalance(wallet);
            }
          }
        }
      }
      // They stay until the balance holds them. What became of those the last transfers do not name is asked by their ids.
      const unnamed = gone.filter((id) => !moved.some((transfer) => transfer.id === id)).slice(0, RECENT_PAGE);
      if (unnamed.length > 0) {
        void this.ask(
          wallet,
          () => named(identityPublicKey, unnamed, AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS)),
          (transfers) => this.dropReturned(wallet, transfers ?? []),
        );
      }
    });
  }

  /** The waiting transfers among `transfers` that the operators say went back to their sender wait no longer. */
  private async dropReturned(wallet: Wallet, transfers: readonly RecentTransfer[]): Promise<void> {
    const { live } = wallet;
    const back = transfers.filter(
      (transfer) => live.incoming.has(transfer.id) && sendStatus({ kind: 'incoming', ...transfer }) === 'failed',
    );
    if (back.length > 0) {
      for (const { id } of back) {
        live.incoming.delete(id);
        live.suspects.delete(`claim ${id}`);
      }
      await this.storeWaiting(wallet);
    }
  }

  /**
   * Stores the payments among `transfers` that left and are not stored yet, or whose outcome is not; they are not in the
   * stored balance (`uncounted`). Answers the sats of those that were received and claimed elsewhere and are in no
   * stored balance either.
   */
  private async storeMissed(wallet: Wallet, transfers: readonly RecentTransfer[]): Promise<Map<string, number>> {
    const { accountId, live } = wallet;
    const received = new Map<string, number>();
    if (transfers.length === 0) {
      return received;
    }
    const ids = transfers.map(({ id }) => id);
    const stored = await this.deps.store.paymentStatuses(accountId, ids);
    for (const { sent, ...transfer } of transfers) {
      const isNew = !stored.has(transfer.id);
      if (!sent) {
        if (isNew && transfer.status === TRANSFER_COMPLETED && this.unknownOf(wallet, [transfer.id]).length > 0) {
          received.set(transfer.id, transfer.sats);
          this.suspect(wallet, 'transfer', transfer.id, 'completed');
        }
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
        this.suspect(wallet, 'payment', transfer.id, status);
      }
    }
    return received;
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

  /** When the last sync or full quick comparison asked. */
  private checkedAt({ live }: Wallet): number {
    return Math.max(live.comparedAt ?? -Infinity, live.sureAt);
  }

  /** The stream is open since before the last sync or full quick comparison asked: like `followedSinceSync`. */
  private followed(wallet: Wallet): boolean {
    const since = wallet.live.stream?.connectedSince ?? null;
    return since !== null && since <= this.checkedAt(wallet);
  }

  /**
   * The waiting transfers the answer to the question `order` shows to wait no longer. One that an event or the answer to
   * a later question named after it was put is not among them, and an answer that names only a part says nothing.
   */
  private goneOf({ live }: Wallet, { ids, more }: WaitingTransfers, order: number): string[] {
    const waiting = more ? [] : [...live.incoming];
    return waiting.filter(([id, { since }]) => since < order && !ids.includes(id)).map(([id]) => id);
  }

  /**
   * Stores the transfers the answer to the question `order` names and nobody knew, unless a later question was answered
   * before. One that waited at the question may have been claimed since.
   */
  private async takeWaiting(wallet: Wallet, waits: WaitingTransfers, order: number): Promise<void> {
    const { accountId, live } = wallet;
    const { ids, sats } = waits;
    if (order < live.waitingFrom) {
      return;
    }
    live.waitingFrom = order;
    this.releaseHeld(wallet, waits, order);
    const unknown = this.unknownOf(wallet, ids);
    const claimed = unknown.length > 0 ? await this.deps.store.finalPaymentIds(accountId, unknown) : new Set<string>();
    // An event may have named one while the store answered.
    const found = this.unknownOf(wallet, unknown).filter((id) => !claimed.has(id));
    // A balance stored after the question may hold one of them, claimed since: it shows with the answer to a later one.
    const stored = order <= live.storedAt;
    let asks = false;
    for (const id of found) {
      // One whose claim has begun may be in a balance already, whenever the answer was read: it shows only once it is
      // claimed, as a payment.
      const begun = waits.claimable !== undefined && !waits.claimable.has(id);
      const marker = stored ? live.storedAt : live.questions;
      const held = stored || begun ? marker : undefined;
      live.incoming.set(id, { sats: sats?.get(id) ?? 0, since: order, held });
      this.suspect(wallet, 'transfer', id, 'completed');
      asks ||= stored;
    }
    await this.storeWaiting(wallet);
    if (asks) {
      void this.askBalance(wallet);
    }
  }

  /** The transfers among `ids` that count neither as waiting nor as claimed. */
  private unknownOf({ live }: Wallet, ids: readonly string[]): string[] {
    return ids.filter((id) => !live.incoming.has(id) && !live.counted.has(id));
  }

  /**
   * What a check answered about the transfers that wait: the safety net of the events. A transfer no event named counts
   * from now on, and one that waits no longer was claimed elsewhere or went back, so the wallet is compared: what a sync
   * of this service claimed is a stored payment and no longer among the waiting ones (`storeSync`).
   */
  private waitingAnswered(wallet: Wallet, waiting: WaitingTransfers, order: number): void {
    const { incoming, signed } = wallet.live;
    // Checks run while no sync does: what waits then was claimed by no sync of this service, whatever the device signed.
    waiting.ids.forEach((id) => signed.delete(id));
    const hidden = waiting.ids.some((id) => incoming.get(id)?.held !== undefined);
    if (hidden || this.unknownOf(wallet, waiting.ids).length > 0) {
      this.write(wallet, () => this.takeWaiting(wallet, waiting, order));
    }
    if (this.goneOf(wallet, waiting, order).length > 0) {
      this.compareNow(wallet);
      this.syncFromNow(wallet);
    }
  }

  /**
   * Something was found that the event path had not delivered although the stream was open: a gap, once the next sync has
   * ended and it still has not (`reportGaps`).
   */
  private suspect(wallet: Wallet, found: Suspect['found'], id: string, status: string): void {
    const { suspects, syncs } = wallet.live;
    if (this.followed(wallet) && !suspects.has(`${found} ${id}`)) {
      suspects.set(`${found} ${id}`, { found, id, status, syncs });
    }
  }

  /**
   * An answer, a balance or a sync shows that these waiting transfers were claimed. Of one this service did not claim
   * nothing had told it: a gap, whichever of them finds it first, and only that one.
   */
  private suspectClaims(wallet: Wallet, ids: readonly string[]): void {
    const { incoming, signed } = wallet.live;
    for (const id of ids) {
      const transfer = incoming.get(id) as WaitingTransfer;
      if (!transfer.told && !signed.has(id)) {
        this.suspect(wallet, 'claim', id, 'completed');
      }
      transfer.told = true;
    }
  }

  /**
   * Remembers what a sync changed although no event had named it, while the stream was open since before the sync
   * before: from then on every change should have been an event. A balance that moved with no payment and no event counts
   * at once.
   */
  private findGaps(wallet: Wallet, changed: ReadonlyMap<string, string>, balanceChanged: boolean): void {
    const { live } = wallet;
    if (!this.followedSinceSync(wallet)) {
      return;
    }
    changed.forEach((status, id) => this.suspect(wallet, 'payment', id, status));
    if (balanceChanged && changed.size === 0 && live.eventAt < (live.comparedAt as number)) {
      this.logGap(wallet, 'balance', 1);
    }
  }

  /** Logs the gaps found before the sync number `before` began, or all of them. */
  private reportGaps(wallet: Wallet, before = Infinity): void {
    const { suspects, announced } = wallet.live;
    const counts = new Map<string, number>();
    for (const [key, { found, id, status, syncs }] of suspects) {
      if (syncs >= before) {
        continue;
      }
      suspects.delete(key);
      // An event that says more than what was found (the operators know the outcome first) is no gap. No event names the
      // end of a claim.
      const said = found === 'claim' ? undefined : announced.get(id)?.status;
      if (said === undefined || (said === 'pending' && status !== 'pending')) {
        counts.set(found, (counts.get(found) ?? 0) + 1);
      }
    }
    counts.forEach((count, found) => this.logGap(wallet, found, count));
  }

  /** One line to count the gaps of the event path, without ids and amounts. */
  private logGap(wallet: Wallet, found: string, count: number): void {
    this.deps.log.warn('spark event gap', { account: wallet.accountId, found, count });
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
    live.syncs++;
    live.refreshing = live.refresh;
    const reloads = this.reloadsOf(wallet);
    wallet.reloads = reloads;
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
        this.compareNow(wallet);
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
      reloads,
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
   * Once all of it is stored, `balanceOrPaymentsChanged` is called when the balance or a payment changed. A payment can
   * change without the balance: a pending send that becomes completed took its amount from the balance before, but only now
   * shows as completed in the history and counts in the ledger of the portfolio.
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
      reloads: readonly string[];
    },
    storeWaitMs: number,
  ): Promise<void> {
    const started = this.now();
    const { live } = wallet;
    // A balance the operators answer that is stored from here on may be the later one (`overtaken` below).
    const answered = live.answered;
    const info = await sdk.getInfo({ ensureSynced: false });
    const pending = await this.deps.store.pendingPayments(wallet.accountId);
    const { unreported } = wallet;
    wallet.unreported = true;
    const { changed, stored } = await this.storePayments(wallet, sdk, pending);
    await this.endUnlisted(wallet, pending, changed);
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
    let uncertain = false as boolean;
    // What waits is asked for after the balance was read: what nobody has begun to claim then is not in that balance.
    const order = ++live.questions;
    const waits =
      this.events && live.incoming.size > 0
        ? await this.events
            .waiting(wallet.identityPublicKey, AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS))
            .catch((error) => this.notAnswered(wallet, error))
        : undefined;
    const balanceChanged = await this.inOrder(wallet, async () => {
      // What was claimed is a payment now and no longer waits; both change in one statement with the balance.
      const named = [...live.incoming.keys(), ...live.counted.keys()];
      const paid =
        named.length > 0 ? await this.deps.store.finalPaymentIds(wallet.accountId, named) : new Set<string>();
      if (live.incoming.size > 0) {
        live.syncedSats ??= (await this.deps.store.lastSync(wallet.accountId))?.balanceSats ?? null;
      }
      const least = this.leastSats(wallet, [...paid]);
      const explained = least === syncedSats;
      const claimed = [...paid].filter((id) => live.incoming.has(id));
      this.suspectClaims(wallet, claimed);
      // The SDK may list a payment before its balance holds the sats. A transfer whose payment is listed beside a balance
      // below what the payments make of the last one stays waiting beside the stored balance, so no sats are missing, and
      // the sync that follows stores both. Once for each transfer: a balance that stays lower has another reason.
      // Also in the first sync of an open, which has the stored balance to measure by.
      const lacks =
        this.events !== undefined &&
        least !== null &&
        syncedSats < least &&
        claimed.some((id) => !live.incoming.get(id)?.late);
      if (lacks) {
        claimed.forEach((id) => ((live.incoming.get(id) as WaitingTransfer).late = true));
      }
      // Of one that is not shown, because a balance may hold it already, no sum tells whether this balance has its sats:
      // it goes with this balance, and another sync follows, once, which stores the balance that has them.
      const unsure = claimed.map((id) => live.incoming.get(id) as WaitingTransfer).filter((transfer) => !transfer.late);
      if (this.events && unsure.some(({ held }) => held !== undefined)) {
        unsure.forEach((transfer) => (transfer.late = true));
        live.syncAgain = true;
      }
      // A payment left after this sync began, or a transfer was claimed whose leaves this sync had not read: its balance
      // is older than the one stored then, so it is not stored over it; the sync that follows stores its own.
      // The same for the first sync of an open when a quick comparison raised the stored balance meanwhile and this
      // sync reads less: it read before the claim, or a payment left since.
      const raisedSats = live.comparedAt === null ? live.raisedSats : null;
      const missesRaise = raisedSats !== null && syncedSats < raisedSats;
      const missesClaim =
        missesRaise ||
        (live.claimedAt > claim.startedAt &&
          (syncedSats < (wallet.balanceSats as number) || [...live.counted.keys()].some((id) => !paid.has(id))));
      // And a balance the operators answered was stored after this sync read its own: nobody can tell which of the two
      // was read later, so the answered one stays and the sync that follows stores its own.
      const overtaken = live.answered !== answered;
      const older = (live.sentAt > claim.startedAt && wallet.balanceSats !== undefined) || missesClaim || overtaken;
      // A sync whose reads failed answers the balance the SDK had before (`syncError`): it is not stored over one that
      // is known here, which an event or an answer of the operators may have stored since. No sync follows for that
      // alone: the reads may fail again, and the next run of the job syncs the wallet.
      const unread = claim.syncError !== null && (wallet.balanceSats !== undefined || raisedSats !== null);
      const outdated = older || lacks || unread;
      // What was claimed and is in no stored balance yet goes on waiting until the balance of the next sync holds it.
      if (missesClaim || overtaken || ((older || lacks) && claimed.length > 0)) {
        live.syncAgain = true;
      }
      // Undefined while no balance is known here: the first sync of an open that stores none.
      const balanceSats = outdated ? (wallet.balanceSats ?? raisedSats ?? undefined) : syncedSats;
      if (!outdated) {
        claimed.forEach((id) => live.incoming.delete(id));
        // The SDK may know a payment before the balance after it: one that did not move does not contain it.
        if (syncedSats !== wallet.balanceSats) {
          live.uncounted.clear();
        }
        // Hidden in the statement that stores this balance (`incomingOf`).
        uncertain = this.holdUnsure(live, waits, order, explained, true) && this.events !== undefined;
        live.storedAt = live.questions;
        live.syncFrom = order;
        live.syncedSats = syncedSats;
        live.sent = new Map(live.uncounted);
        live.counted.clear();
      }
      const incoming = this.incomingOf(wallet);
      const moved = wallet.balanceSats !== balanceSats;
      // Kept before it is stored: what waits belongs to this balance from here on. When the statement fails, the stored
      // transfers stay as they were, and the next write of what waits stores this balance with it (`storeWaiting`).
      wallet.balanceSats = balanceSats;
      // A sync that stores no balance, after a write that may have failed: the stored balance may not be the one kept
      // here, so what waits is not stored beside it, but with its balance in the statement after this one.
      const recover = outdated && live.unstored;
      // A balance whose write may have failed is stored only now, though it did not move here: the jobs follow it.
      const restored = !outdated && live.unstored;
      live.unstored = true;
      await this.deps.store.setWalletState(wallet.accountId, {
        status: 'ready',
        ...(outdated ? {} : { balanceSats }),
        ...(recover ? {} : outdated || incoming ? { incoming } : {}),
        ...(refusal ? { errorCode: claimRefusalCode(refusal) } : {}),
      });
      live.unstored = recover;
      if (recover) {
        await this.storeWaiting(wallet);
      }
      wallet.unreported = false;
      // A sync whose balance is older than the stored one has compared nothing: the sync that follows stores its own,
      // answers the reloads and ends the refresh (`syncEnded` leaves a refresh that was not ended to the next sync).
      // Only what was asked for needs that sync: without a refresh or a reload the stored balance is the newer one. A
      // refresh whose sync was refused or failed ends with that code all the same; its reload stays open.
      if (outdated) {
        const carried = live.refreshing !== null && !refusal && !claim.syncError;
        // Not after reads that failed alone: they may fail again, and the next run of the job answers the reload.
        live.syncAgain ||= carried || (claim.reloads.length > 0 && (older || lacks));
        if (carried) {
          live.refreshing = null;
        }
      } else {
        // Also after a refused claim: the balance is the one the operators say, without the transfer that still waits.
        claim.reloads.forEach((key) => this.deps.balanceReloads?.answered(key));
      }
      if (unreported || stored || changed.size > 0 || moved || restored) {
        this.deps.balanceOrPaymentsChanged?.();
      }
      this.findGaps(wallet, changed, moved);
      live.comparedAt = claim.startedAt;
      return moved;
    });
    // The operators say at once whether such a transfer was claimed or still waits, and then it shows again.
    if (uncertain) {
      void this.askBalance(wallet);
    }
    // The refused transfer may be one nobody named: then only this shows it, and says that its event did not come.
    if (refusal) {
      this.compareNow(wallet);
    }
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
   * is stored); for one only an event named, until the pages are older than it, since the SDK may never list it
   * (`endUnlisted`). Then, with the pages left, the older history from where the last sync stopped, until all of it is
   * stored. New payments only push older ones further back, so going on from the old offset reads some twice but none
   * is skipped. Answers whether a stored payment is new or changed in anything (`stored`), and those that are new or
   * changed their status, with that status (`changed`); `pending` keeps those not read.
   */
  private async storePayments(
    wallet: Wallet,
    sdk: SdkInstance,
    pending: Map<string, PendingPayment>,
  ): Promise<{ changed: Map<string, string>; stored: boolean }> {
    const changed = new Map<string, string>();
    let stored = false;
    let pages = 0;
    let read = 0;
    while (pages < SPARK_MAX_PAYMENT_PAGES) {
      pages++;
      const page = await this.storePage(wallet, sdk, read, changed);
      stored ||= page.stored;
      read += SPARK_PAYMENTS_PER_PAGE;
      page.ids.forEach((id) => pending.delete(id));
      if (page.last) {
        wallet.backfillOffset = null;
        return { changed, stored };
      }
      const further = [...pending.values()].some(
        ({ announced, paidAt }) => !announced || paidAt - RECENT_MARGIN_MS <= page.oldest,
      );
      if (page.known && !further) {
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
      stored ||= page.stored;
      wallet.backfillOffset = page.last ? null : wallet.backfillOffset + SPARK_PAYMENTS_PER_PAGE;
    }
    return { changed, stored };
  }

  /**
   * Ends the payments among `pending` that only an event named, that the SDK does not list and whose last event was
   * missed: the operators are asked for them by id, `RECENT_PAGE` at most, the oldest first. One they do not know any
   * more did not leave the wallet. One that is still on its way stays pending, and the next sync asks again.
   */
  private async endUnlisted(
    wallet: Wallet,
    pending: ReadonlyMap<string, PendingPayment>,
    changed: Map<string, string>,
  ): Promise<void> {
    const { accountId, identityPublicKey, live } = wallet;
    const unlisted = [...pending].filter(([, { announced }]) => announced).slice(0, RECENT_PAGE);
    if (!this.events || unlisted.length === 0) {
      return;
    }
    const ids = unlisted.map(([id]) => id);
    const transfers = await this.events
      .named(identityPublicKey, ids, AbortSignal.timeout(EVENT_ANSWER_TIMEOUT_MS))
      .catch((error) => this.notAnswered(wallet, error));
    if (!transfers) {
      return;
    }
    const known = new Map(transfers.map((transfer) => [transfer.id, transfer]));
    for (const [id, { paidAt }] of unlisted) {
      const transfer = known.get(id);
      const lost = this.now() - paidAt > RECENT_MARGIN_MS ? 'failed' : 'pending';
      const status = transfer ? sendStatus({ kind: 'outgoing', ...transfer }) : lost;
      if (status === 'pending') {
        continue;
      }
      if (status === 'failed') {
        live.sent.delete(id);
        live.uncounted.delete(id);
      }
      if (await this.deps.store.endPayment(accountId, id, status)) {
        changed.set(id, status);
      }
    }
  }

  /**
   * Reads and stores one page of payments, newest first, and adds those that are new or changed their status to
   * `changed`. `stored` says whether one is new or changed in anything: the history shows an amount, a fee and the
   * details too.
   */
  private async storePage(
    wallet: Wallet,
    sdk: SdkInstance,
    offset: number,
    changed: Map<string, string>,
  ): Promise<{ ids: string[]; last: boolean; known: boolean; oldest: number; stored: boolean }> {
    const { accountId, live } = wallet;
    const { payments } = await sdk.listPayments({ offset, limit: SPARK_PAYMENTS_PER_PAGE, sortAscending: false });
    const ids = payments.map((payment) => payment.id);
    const known = await this.deps.store.finalPaymentIds(accountId, ids);
    const rows = payments.map(toStoredPayment);
    const stored = await this.deps.store.upsertPayments(accountId, rows);
    payments
      .filter((payment) => stored.get(payment.id) && isListed(payment))
      .forEach(({ id, status }) => changed.set(id, status));
    // A payment an event stored was not read before, so it does not say that the payments before it are known.
    const knownBefore = ids.some((id) => known.has(id) && !live.unread.has(id));
    ids.forEach((id) => live.unread.delete(id));
    const oldest = Math.min(...rows.map(({ paidAt }) => paidAt.getTime()));
    const last = payments.length < SPARK_PAYMENTS_PER_PAGE;
    return { ids, last, known: knownBefore, oldest, stored: stored.size > 0 };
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
        // Right after the publish the SDK names no fee yet; the package the device signed does.
        const stored = toStoredPayment(payment);
        const feeSats = stored.feeSats || toNumber(signedPackage.unsigned.feeSat as number | undefined);
        const changed = await this.deps.store.upsertPayments(request.accountId, [{ ...stored, feeSats }]);
        // The event of the payment may have stored it before without its fee and details, which the history shows.
        if (changed.size > 0) {
          this.deps.balanceOrPaymentsChanged?.();
        }
      }
      await this.deps.store.publishedSend(request.id, payment?.id ?? null);
    } finally {
      this.logSendStep(wallet, request, 'publish', times, started);
    }
  }
}
