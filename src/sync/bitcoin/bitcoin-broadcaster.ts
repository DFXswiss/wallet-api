import type { JobResult } from '../job-runner';
import type { SyncLogger } from '../logger';
import type { SyncMetrics } from '../metrics';
import type { ElectrumApi } from './bitcoin-chain-sync';
import { ElectrumError } from './electrum-client';
import { BroadcastOutcome, DueTransaction, OutgoingStore, isFirstAttempt } from './outgoing-store';

export type BroadcastSettings = {
  /** First pause after a failed attempt; it doubles per attempt up to `maxBackoffMs`. */
  minBackoffMs: number;
  maxBackoffMs: number;
  /** A broadcast transaction that the chain sync does not see is sent again after this pause. */
  rebroadcastMs: number;
  /** A transaction never accepted within this time since it was queued is `failed`. */
  giveUpAfterMs: number;
  /** Rows sent per run; more continue in the next run at once. */
  batch: number;
};

export const DEFAULT_BROADCAST_SETTINGS: BroadcastSettings = {
  minBackoffMs: 5_000,
  maxBackoffMs: 5 * 60_000,
  rebroadcastMs: 10 * 60_000,
  giveUpAfterMs: 24 * 60 * 60_000,
  batch: 20,
};

/** The node already has the transaction, in the mempool or in a block: counted as broadcast. */
export const ALREADY_KNOWN =
  /txn-already-in-mempool|txn-already-known|txn-same-nonwitness-data-in-mempool|already in (the )?block ?chain|outputs already in utxo set/i;

/**
 * Reasons of Bitcoin Core's `sendrawtransaction` for a transaction it will not take as it is: invalid, spending
 * outputs that are gone (a double spend), too low a fee, non-standard, a script or signature that fails (named
 * `mandatory-`, `non-mandatory-`, `mempool-` or `block-script-verify-flag` depending on the Core version and the
 * check), or a chain of unconfirmed parents beyond the mempool limits (`too-long-mempool-chain`: a payment that spends
 * unconfirmed outputs must not stay queued and block the account until its parents confirm). The payment has to be
 * prepared again; sending the same bytes again does not help. A full mempool is a passing state and not in the list:
 * it is tried again.
 */
export const NODE_REJECTION =
  /bad-txns|missing-?inputs|missingorspent|txn-mempool-conflict|insufficient fee|min relay fee not met|mempool min fee not met|script-verify-flag|dust|non-final|non-bip68-final|tx-size|bad-witness|scriptsig-|scriptpubkey|absurdly-high-fee|max-fee-exceeded|replacement-adds-unconfirmed|tx decode failed|unexpected-witness|too-long-mempool-chain/i;

/**
 * The refusals of {@link NODE_REJECTION} that only say what the node asks for today, not that the transaction is
 * invalid or conflicts. A transaction the node had accepted before stays `broadcast` with them: other nodes may still
 * hold it and a miner may take it, so nobody is told that nothing was sent. wallet-api reads the reason in `last_error`
 * and lets a new payment spend the coins every version of the payment spends (`BELOW_NODE_MINIMUM` of
 * src/bitcoin/fee-estimates.ts, the same words). While its fee is below the minimum, the node says so before it looks for
 * a conflict, so this transaction can stay `broadcast` until the new one is in a block; then the node refuses it for its
 * spent coins, and it ends `rejected`. It ends so earlier when the minimum fell and the node, which has the new one,
 * refuses it as a conflict.
 */
export const BELOW_MINIMUM_FEE = /min relay fee not met|mempool min fee not met/i;

/** Longest node reason kept in `last_error` (and shown to the account). */
export const MAX_REASON_LENGTH = 500;

export type BroadcastErrorKind = 'known' | 'rejected' | 'retry';

/**
 * How an error of `blockchain.transaction.broadcast` is handled. A server answer (an error with a code) that names one
 * of the node's reasons is a rejection; "already known" counts as broadcast; everything else (no connection, a
 * timeout, the node not reachable from electrs, an answer without a known reason) is tried again.
 */
export function classifyBroadcastError(error: unknown): { kind: BroadcastErrorKind; reason: string } {
  const message = error instanceof Error ? error.message : String(error);
  const reason = message.slice(0, MAX_REASON_LENGTH);
  if (ALREADY_KNOWN.test(message)) {
    return { kind: 'known', reason };
  }
  if (error instanceof ElectrumError && error.code !== undefined && NODE_REJECTION.test(message)) {
    return { kind: 'rejected', reason };
  }
  return { kind: 'retry', reason };
}

/**
 * The broadcaster of one blockchain (docs/sync-migration-plan.md, 1.5, step 4): takes the due rows of
 * `btc_outgoing_transaction` and sends them with Electrum `blockchain.transaction.broadcast` (electrs passes them on to
 * its node; the sync service has no RPC access to Bitcoin Core). Before it sends, every run lets the status follow the
 * chain sync: confirmations, reorgs, and transactions that dropped out of the mempool.
 */
export class BitcoinBroadcaster {
  constructor(
    readonly blockchain: string,
    private readonly store: OutgoingStore,
    private readonly electrumOf: () => ElectrumApi,
    private readonly metrics: SyncMetrics,
    private readonly log: SyncLogger,
    private readonly trigger: () => void,
    private readonly settings: BroadcastSettings = DEFAULT_BROADCAST_SETTINGS,
  ) {}

  private get labels() {
    return { blockchain: this.blockchain };
  }

  /**
   * `first` gets the id of every row whose wait for its first attempt this run ended, also when the run fails after it: by
   * that attempt, or because its status followed the chain before.
   */
  async run(first: (id: string) => void = () => undefined): Promise<JobResult> {
    const follow = await this.store.followChain(this.settings.rebroadcastMs, (ids) => ids.forEach(first));
    for (const [change, list] of Object.entries(follow)) {
      if (list.length > 0) {
        this.metrics.inc(
          'wallet_sync_bitcoin_outgoing_changes_total',
          'Outgoing transactions whose status followed the chain sync.',
          { ...this.labels, change },
          list.length,
        );
        this.log.info('outgoing transactions followed the chain', { blockchain: this.blockchain, change, txids: list });
      }
    }
    const electrum = this.electrumOf();
    if (!electrum.connected) {
      await this.report();
      throw new Error(`${this.blockchain} Electrum not connected`);
    }
    let sent = 0;
    while (sent < this.settings.batch) {
      const row = await this.store.sendNext((due) => this.send(electrum, due));
      if (!row) {
        break;
      }
      if (isFirstAttempt(row)) {
        first(row.id);
      }
      sent++;
    }
    if (sent === this.settings.batch) {
      this.trigger();
    }
    return { lagSeconds: await this.report() };
  }

  /** One attempt; never throws. */
  private async send(electrum: ElectrumApi, row: DueTransaction): Promise<BroadcastOutcome> {
    if (row.status === 'queued' && row.ageMs > this.settings.giveUpAfterMs) {
      return this.outcome(row, { kind: 'failed', error: 'not accepted by the node within 24 hours' }, 'failed');
    }
    let answer: unknown;
    try {
      answer = await electrum.request<unknown>('blockchain.transaction.broadcast', [row.rawHex]);
    } catch (error) {
      const { kind, reason } = classifyBroadcastError(error);
      if (kind === 'known') {
        return this.outcome(row, { kind: 'broadcast', nextAttemptMs: this.settings.rebroadcastMs }, 'known');
      }
      if (kind === 'rejected' && row.status === 'broadcast' && BELOW_MINIMUM_FEE.test(reason)) {
        return this.outcome(row, { kind: 'retry', error: reason, nextAttemptMs: this.settings.rebroadcastMs }, 'retry');
      }
      if (kind === 'rejected') {
        return this.outcome(row, { kind: 'rejected', error: reason }, 'rejected');
      }
      return this.outcome(row, { kind: 'retry', error: reason, nextAttemptMs: this.backoff(row.attempts) }, 'retry');
    }
    if (answer !== row.txid) {
      return this.outcome(
        row,
        { kind: 'retry', error: 'unexpected answer to the broadcast', nextAttemptMs: this.backoff(row.attempts) },
        'retry',
      );
    }
    return this.outcome(row, { kind: 'broadcast', nextAttemptMs: this.settings.rebroadcastMs }, 'broadcast');
  }

  private backoff(attempts: number): number {
    return Math.min(this.settings.minBackoffMs * 2 ** Math.min(attempts, 30), this.settings.maxBackoffMs);
  }

  private outcome(row: DueTransaction, outcome: BroadcastOutcome, result: string): BroadcastOutcome {
    this.metrics.inc('wallet_sync_bitcoin_broadcasts_total', 'Broadcast attempts by result.', {
      ...this.labels,
      result,
    });
    const fields = { blockchain: this.blockchain, txid: row.txid, attempts: row.attempts + 1, result };
    if (outcome.kind === 'broadcast') {
      this.log.info('transaction broadcast', fields);
    } else {
      this.log.warn('transaction not broadcast', { ...fields, reason: outcome.error });
    }
    return outcome;
  }

  /** Sets the gauges and answers the age of the oldest queued row in seconds. */
  private async report(): Promise<number> {
    const counts = await this.store.counts();
    for (const status of ['queued', 'broadcast'] as const) {
      this.metrics.set(
        'wallet_sync_bitcoin_outgoing',
        'Outgoing transactions waiting for the node (queued) or for a block (broadcast).',
        { ...this.labels, status },
        counts[status],
      );
    }
    return counts.oldestQueuedSeconds;
  }
}
