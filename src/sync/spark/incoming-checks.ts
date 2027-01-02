import type { SyncLogger } from '../logger';
import { ClaimLeavesError, RATE_LIMIT_CODES, WaitingTransfers } from './claim-leaves';
import { Limiter } from './limiter';

/**
 * When a wallet is synced (docs/sync-service.md, "Checks for incoming transfers"). A full sync takes seconds and holds
 * the wallet's queue, so the job `spark.incoming` asks the operators every few seconds whether a transfer waits for an
 * open wallet, and queues a sync only when one does. While the answers are no, `spark.sync` leaves the wallet alone up
 * to the full sync interval; without a recent answer it syncs the wallet at every run.
 *
 * A check is one request beside the wallet's queue. It signs nothing, asks no device and holds up no send.
 */

/**
 * Asks the operators which transfers wait for the wallet `identityPublicKey`; throws `ClaimLeavesError`. It calls `admit`
 * right before it sends the request, and sends none when that says no.
 */
export type WaitingSource = (
  identityPublicKey: string,
  signal: AbortSignal,
  admit: () => boolean,
) => Promise<WaitingTransfers>;

/**
 * The most requests of all wallets together in any 60 seconds; with more open wallets each is asked less often. Counted
 * in the running process: one that restarts begins at zero.
 */
export const MAX_CHECKS_PER_MINUTE = 800;
/** The most checks that run at the same time. */
export const MAX_PARALLEL_CHECKS = 5;
/** The longest a wallet whose checks fail goes without one. */
export const CHECK_BACKOFF_MAX_MS = 5 * 60_000;
/** After an answer that calls are limited no wallet is checked for this long, twice as long after each further one. */
export const CHECK_PAUSE_MS = 30_000;
/** The longest such pause. */
export const CHECK_PAUSE_MAX_MS = 10 * 60_000;

/** The most tried transfers remembered of one wallet, those named last; more than one page, so a page always fits. */
export const MAX_TRIED = 1000;

/** What the checks know of one open wallet. */
export type WalletChecks = {
  /** The check that is queued or runs. */
  running?: AbortController;
  /** When the last check was queued: the wallet asked longest ago goes first. */
  askedAt: number;
  /** After failures, the wallet is not checked before this time. */
  nextAt: number;
  /** Failed checks in a row. */
  failures: number;
  /** The code of the failure that was logged last, until a check is answered. */
  loggedCode: string | null;
  /** When the last check began, if it found nothing waiting and no sync began since; else null. */
  quietAt: number | null;
  /** When `spark.sync` last left the wallet alone, if no sync began since; else null. */
  skippedAt: number | null;
  /** The transfers the last check found waiting. */
  waiting: string[];
  /** The waiting transfers a sync began for: they alone queue no further sync. */
  tried: Set<string>;
  /** When the last sync began, and how many did. */
  syncedAt: number;
  syncs: number;
  /** True while the last sync left nothing to do that only another sync finishes. */
  settled: boolean;
  /** How many publishes and swaps ended. */
  sends: number;
};

export const newWalletChecks = (): WalletChecks => ({
  askedAt: 0,
  nextAt: 0,
  failures: 0,
  loggedCode: null,
  quietAt: null,
  skippedAt: null,
  waiting: [],
  tried: new Set(),
  syncedAt: 0,
  syncs: 0,
  settled: false,
  sends: 0,
});

export type CheckedWallet = { accountId: string; identityPublicKey: string; checks: WalletChecks };

export type IncomingChecksDependencies<W> = {
  checkIntervalMs: number;
  syncIntervalMs: number;
  fullSyncIntervalMs: number;
  openWallets: () => W[];
  /** Whether a sync of the wallet is queued or runs. */
  syncing: (wallet: W) => boolean;
  /** Queues a sync of the wallet, unless one is queued or runs. */
  queueSync: (wallet: W) => void;
  /** Numbers the question when its request is sent, among all questions about the wallet. */
  asked: (wallet: W) => number;
  /** Told every answer that no sync outdated, with the number of its question: the transfers that wait for the wallet. */
  answered: (wallet: W, waiting: WaitingTransfers, order: number) => void;
  log: SyncLogger;
  now: () => number;
};

/** The checks one run started: how many have not ended, whether one was answered, and the pause they came after. */
type CheckRun = { open: number; answered: boolean; pausedUntil: number };

export class IncomingChecks<W extends CheckedWallet> {
  /** Without a source no wallet is checked, and `spark.sync` syncs every wallet at every run. */
  source?: WaitingSource;
  private readonly limiter = new Limiter(MAX_PARALLEL_CHECKS);
  /** Until when no wallet is checked because the operators limit the calls, and how many such pauses came in a row. */
  private pausedUntil = 0;
  private pauses = 0;
  /** When the requests of the last 60 seconds were sent. */
  private sent: number[] = [];
  private stopped = false;

  constructor(private readonly deps: IncomingChecksDependencies<W>) {}

  /**
   * Starts the checks that are due and returns without waiting for them: the job `spark.incoming`. A wallet is not
   * checked while a check or a sync of it is queued or runs.
   */
  run(): void {
    const { source } = this;
    if (!source || this.stopped) {
      return;
    }
    const now = this.deps.now();
    const open = this.deps.openWallets();
    for (const wallet of open) {
      // The checks do not come round (many wallets, slow answers): the last answer no longer counts.
      const { quietAt } = wallet.checks;
      if (quietAt !== null && now - quietAt >= this.deps.syncIntervalMs) {
        this.catchUp(wallet);
      }
    }
    if (now < this.pausedUntil) {
      return;
    }
    const due = open
      .filter((wallet) => !wallet.checks.running && !this.deps.syncing(wallet) && now >= wallet.checks.nextAt)
      .sort((a, b) => a.checks.askedAt - b.checks.askedAt)
      .slice(0, Math.floor((MAX_CHECKS_PER_MINUTE * this.deps.checkIntervalMs) / 60_000));
    const run: CheckRun = { open: due.length, answered: false, pausedUntil: this.pausedUntil };
    for (const wallet of due) {
      const controller = new AbortController();
      const { askedAt } = wallet.checks;
      wallet.checks.running = controller;
      wallet.checks.askedAt = now;
      void this.limiter.run(() => this.check(wallet, source, controller.signal, run, askedAt));
    }
  }

  /** Whether a request may be sent now; it is counted then. */
  private admit(): boolean {
    const now = this.deps.now();
    this.sent = this.sent.filter((at) => now - at < 60_000);
    if (now < this.pausedUntil || this.sent.length >= MAX_CHECKS_PER_MINUTE) {
      return false;
    }
    this.sent.push(now);
    return true;
  }

  /** Whether `spark.sync` may leave the wallet alone this time: nothing waits, and nothing else needs a sync. */
  rests({ checks }: W): boolean {
    const now = this.deps.now();
    const rests =
      checks.settled &&
      checks.quietAt !== null &&
      now - checks.quietAt < this.deps.syncIntervalMs &&
      now >= this.pausedUntil &&
      now - checks.syncedAt < this.deps.fullSyncIntervalMs;
    if (rests) {
      checks.skippedAt = now;
    }
    return rests;
  }

  /** A sync of the wallet begins: it tries to claim every transfer known to wait. */
  syncStarted({ checks }: W): void {
    // Those named now go last, so the limit drops the ones named longest ago.
    checks.waiting.forEach((id) => checks.tried.delete(id));
    checks.tried = new Set([...checks.tried, ...checks.waiting].slice(-MAX_TRIED));
    checks.quietAt = null;
    checks.skippedAt = null;
    checks.syncedAt = this.deps.now();
    checks.syncs++;
    checks.settled = false;
  }

  /** A publish or a swap of the wallet ended: the next syncs follow what became of it. */
  sendEnded({ checks }: W): void {
    checks.settled = false;
    checks.sends++;
  }

  /** The wallet closes: its check ends without an effect. */
  stop({ checks }: W): void {
    checks.running?.abort();
  }

  /** The service stops: every check ends without an effect and no other starts. */
  stopAll(): void {
    this.stopped = true;
    this.deps.openWallets().forEach((wallet) => this.stop(wallet));
  }

  /**
   * One check of `run`; never throws. `signal` is aborted when the wallet closes. A check whose request may not be sent
   * (`admit`), or that finds so before, has no effect, and the wallet keeps its place in the order (`askedBefore`).
   */
  private async check(
    wallet: W,
    source: WaitingSource,
    signal: AbortSignal,
    run: CheckRun,
    askedBefore: number,
  ): Promise<void> {
    const { checks } = wallet;
    // The question is asked when the request is sent (`admit`): a sync that began before does not outdate the answer.
    let started = this.deps.now();
    let { syncs } = checks;
    let heldBack = false;
    let order = this.deps.asked(wallet);
    const admit = () => {
      // The session was read meanwhile: the wallet may have closed or a sync may have been queued.
      heldBack = signal.aborted || this.deps.syncing(wallet) || !this.admit();
      started = this.deps.now();
      syncs = checks.syncs;
      order = this.deps.asked(wallet);
      return !heldBack;
    };
    try {
      // It may have waited for its turn: the wallet closed, a sync was queued, or the operators limit the calls.
      if (signal.aborted || this.deps.syncing(wallet) || started < this.pausedUntil) {
        checks.askedAt = askedBefore;
        return;
      }
      const waiting = await source(wallet.identityPublicKey, signal, admit);
      if (!signal.aborted) {
        run.answered = true;
        this.answered(wallet, waiting, { started, syncs, order });
      }
    } catch (error) {
      if (heldBack) {
        checks.askedAt = askedBefore;
      } else if (!signal.aborted) {
        this.failed(wallet, error instanceof ClaimLeavesError ? error.code : 'unknown');
      }
    } finally {
      checks.running = undefined;
      run.open--;
      this.resumed(run);
    }
  }

  /** The pauses are over once every check of a run after the last one has ended, one with an answer, none with a limit. */
  private resumed(run: CheckRun): void {
    if (this.pauses > 0 && run.open === 0 && run.answered && run.pausedUntil === this.pausedUntil) {
      this.pauses = 0;
      this.deps.log.info('spark incoming checks resumed');
    }
  }

  /** An answer: when its request was sent, how many syncs had begun by then, and the number of the question. */
  private answered(
    wallet: W,
    waiting: WaitingTransfers,
    { started, syncs, order }: { started: number; syncs: number; order: number },
  ): void {
    const { ids, more } = waiting;
    const { checks } = wallet;
    if (checks.loggedCode !== null) {
      this.deps.log.info('spark incoming check recovered', { account: wallet.accountId });
    }
    checks.loggedCode = null;
    checks.failures = 0;
    checks.nextAt = 0;
    if (checks.syncs !== syncs) {
      // A sync began after the question, so the answer may name what that sync claims. The next check tells.
      return;
    }
    checks.waiting = ids;
    this.deps.answered(wallet, waiting, order);
    if (!more) {
      checks.tried = new Set(ids.filter((id) => checks.tried.has(id)));
      if (ids.length === 0) {
        checks.quietAt = started;
        return;
      }
    }
    if (ids.some((id) => !checks.tried.has(id))) {
      checks.quietAt = null;
      this.deps.queueSync(wallet);
    } else {
      // Only transfers whose claim failed before: tried again by `spark.sync` at every run, not at every check.
      this.catchUp(wallet);
    }
  }

  private failed(wallet: W, code: string): void {
    const { checks } = wallet;
    if (RATE_LIMIT_CODES.has(code)) {
      this.limited(code);
      return;
    }
    // Without an operator session nobody was asked; the SDK logs in again with the next sync.
    if (code !== 'no-session') {
      checks.failures++;
      const backoffMs = Math.min(this.deps.checkIntervalMs * 2 ** checks.failures, CHECK_BACKOFF_MAX_MS);
      checks.nextAt = this.deps.now() + backoffMs;
    }
    if (checks.loggedCode !== code) {
      checks.loggedCode = code;
      this.deps.log.warn('spark incoming check failed', { account: wallet.accountId, code });
    }
    this.catchUp(wallet);
  }

  /** The operators limit the calls: no wallet is checked for a while. Checks that ran at the same time count once. */
  private limited(code: string): void {
    const now = this.deps.now();
    if (now < this.pausedUntil) {
      return;
    }
    const pauseMs = Math.min(CHECK_PAUSE_MS * 2 ** this.pauses, CHECK_PAUSE_MAX_MS);
    this.pauses++;
    this.pausedUntil = now + pauseMs;
    this.deps.log.warn('spark incoming checks paused', { code, pauseMs });
    this.deps.openWallets().forEach((wallet) => this.catchUp(wallet));
  }

  /**
   * The last quiet answer no longer counts, so `spark.sync` syncs the wallet at its next run. If a run left the wallet
   * alone on that answer, its sync is made up for now: a transfer that arrived in between is claimed no later than by
   * that run and the check that followed it.
   */
  private catchUp(wallet: W): void {
    const { quietAt, skippedAt } = wallet.checks;
    wallet.checks.quietAt = null;
    if (quietAt !== null && skippedAt !== null && skippedAt >= quietAt) {
      this.deps.queueSync(wallet);
    }
  }
}
