import type { Hex } from '../../evm/evm-hex';
import type { EvmNetworkId } from '../../evm/evm-networks';
import { EVM_OUTGOING_CHANNEL } from '../../evm/evm-payment';
import { afterEvent } from '../../evm/evm-payment-states';
import type { SyncDatabase } from '../database';
import { changeVersions, readVersions } from '../evm/evm-payment-versions';
import type { HandoverOutcome } from './open-crypto-pay-resolver';
import type { DueHandover } from './open-crypto-pay-store';

/** A transaction of an EVM network taken for its hand-over; `txid` is its hash and `rawHex` its bytes, both with `0x`. */
export type DueEvmHandover = DueHandover & { network: EvmNetworkId; from: Hex; nonce: string };

/**
 * The sync side of the payments of an EVM network the provider of an OpenCryptoPay link broadcasts (migration
 * 1799583000000-OpenCryptoPayEvm), beside `OpenCryptoPaySyncStore` for Bitcoin. It never sends one itself, and neither
 * does the broadcaster (`EvmPaymentSyncStore.takeQueued`). What becomes of a version is decided in
 * `src/evm/evm-payment-states.ts` alone, as for every other payment: an acceptance is the event `sent`, a refusal that
 * proves that nothing went out the event `refused`. From the first hand-over on the follower looks for the transaction
 * (`next_look_at`), so the chain decides whatever the provider answers, or does not.
 */
export class OpenCryptoPayEvmStore {
  constructor(private readonly db: Pick<SyncDatabase, 'query' | 'transaction'>) {}

  /**
   * Takes the next transaction of these networks to hand over and records the hand-over in the same statement, before
   * the request: from then on the provider may have it, also when this process ends before the answer. `leaseMs` keeps
   * another instance from taking it meanwhile. None after `handover_until`, nor one the user cancels: then another
   * version of its nonce stands.
   */
  async take(networks: readonly EvmNetworkId[], leaseMs: number): Promise<DueEvmHandover | undefined> {
    const [row] = await this.db.query<DueEvmHandover>(
      `WITH due AS (
         SELECT o."id", o."handover_sent_at" AS "previous", p."offer"
         FROM "evm_outgoing_transaction" o JOIN "open_crypto_pay_payment" p ON p."id" = o."open_crypto_pay_id"
         WHERE o."status" = 'queued' AND o."handover_until" > now() AND o."handover_attempt_at" <= now()
           AND o."network_id" = ANY($2::text[])
           AND NOT EXISTS (SELECT 1 FROM "evm_outgoing_transaction" v
                           WHERE v."network_id" = o."network_id" AND v."from" = o."from" AND v."nonce" = o."nonce"
                             AND v."id" <> o."id" AND v."status" <> 'rejected')
         ORDER BY o."handover_attempt_at", o."id"
         LIMIT 1 FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE "evm_outgoing_transaction" o SET "handover_sent_at" = now(),
         "handover_attempts" = o."handover_attempts" + 1,
         "handover_attempt_at" = now() + make_interval(secs => $1::double precision / 1000),
         "next_look_at" = coalesce(o."next_look_at", now() + make_interval(secs => $1::double precision / 1000)),
         "updated_at" = greatest(o."updated_at", clock_timestamp())
       FROM due WHERE o."id" = due."id"
       RETURNING o."id"::text AS "id", o."hash" AS "txid", o."raw" AS "rawHex", o."handover_attempts" AS "attempts",
         due."offer", due."previous" AS "previousSentAt", o."network_id" AS "network", o."from",
         o."nonce"::text AS "nonce"`,
      [leaseMs, networks],
    );
    return row;
  }

  /**
   * Writes the outcome of a hand-over, unless the chain or the user's cancellation settled the row meanwhile. Without a
   * known outcome it stays `queued`, its nonce and funds reserved, and is handed over again after `retryMs` until its
   * quote ran out; then only the chain or the user's cancellation ends it.
   *
   * Only an acceptance counts whenever it arrives. Every other outcome says something about its own hand-over alone, so
   * it is written only while that is the last one (`handover_attempts`): a late one never frees a nonce a later hand-over
   * may have used.
   */
  async handedOver(row: DueEvmHandover, outcome: HandoverOutcome, retryMs: number): Promise<void> {
    const { id, attempts } = row;
    if (outcome.kind === 'accepted' || outcome.kind === 'rejected') {
      const type = outcome.kind === 'accepted' ? 'sent' : 'refused';
      const error = outcome.kind === 'rejected' ? outcome.error : null;
      await this.db.transaction(async (tx) => {
        // The lock every writer of versions takes first; the attempts are read under it.
        await readVersions(tx, row.network, [row], true);
        const last = await tx.query<{ attempts: number }>(
          `SELECT "handover_attempts" AS "attempts" FROM "evm_outgoing_transaction" WHERE "id" = $1`,
          [id],
        );
        if (type === 'refused' && last[0].attempts !== attempts) {
          return;
        }
        const changed = await changeVersions(tx, row.network, [row], (versions) => ({
          versions: afterEvent(versions, { type, id }),
          // What the provider took is looked for at once.
          due: (_version, isChanged) => (isChanged && type === 'sent' ? { lookMs: 0 } : undefined),
        }));
        if (changed > 0) {
          await tx.query(
            `UPDATE "evm_outgoing_transaction" SET "last_error" = $2, "handover_attempt_at" = NULL,
               "updated_at" = greatest("updated_at", clock_timestamp())
             WHERE "id" = $1`,
            [id, error],
          );
        }
      });
      return;
    }
    await this.db.query(
      `UPDATE "evm_outgoing_transaction" SET "last_error" = $2,
         "handover_sent_at" = CASE WHEN $3::boolean THEN $4::timestamptz ELSE "handover_sent_at" END,
         "handover_attempt_at" = now() + make_interval(secs => $5::double precision / 1000),
         "updated_at" = greatest("updated_at", clock_timestamp())
       WHERE "id" = $1 AND "status" = 'queued' AND "handover_attempts" = $6`,
      [id, outcome.error, outcome.kind === 'notSent', row.previousSentAt, retryMs, attempts],
    );
    if (outcome.kind === 'notSent') {
      // The row may be one the provider never had again, which ends when its quote runs out: the broadcaster of its
      // network is told, so its wake-up for that moment is set also when the quote ran out during the request.
      await this.db.query(`SELECT pg_notify('${EVM_OUTGOING_CHANNEL}', $1)`, [row.network]);
    }
  }
}
