import type { EvmNetworkId } from '../../evm/evm-networks';
import type {
  OpenCryptoPayActivation,
  OpenCryptoPayEvmAsset,
  OpenCryptoPayFailure,
  OpenCryptoPayOffer,
} from '../../open-crypto-pay/open-crypto-pay';
import type { Queryable } from '../database';
import type { HandoverOutcome } from './open-crypto-pay-resolver';

/** A transaction taken for its hand-over; the hand-over is recorded already. */
export type DueHandover = {
  id: string;
  txid: string;
  rawHex: string;
  offer: OpenCryptoPayOffer;
  /** Hand-overs with this one. */
  attempts: number;
  /** When it was handed over before; null when no earlier request may have delivered it. */
  previousSentAt: Date | null;
};

export type SelectedPayment = { id: string; methodId: string; offer: OpenCryptoPayOffer };

/**
 * The sync side of `open_crypto_pay_payment` and of the outbox rows the provider broadcasts (migration
 * 1799552160000-OpenCryptoPay). Every result is written only while the row still waits for it.
 */
export class OpenCryptoPaySyncStore {
  constructor(private readonly db: Queryable) {}

  /** The oldest links to read. */
  pending(limit: number): Promise<{ id: string; link: string }[]> {
    return this.db.query(
      `SELECT "id", "link" FROM "open_crypto_pay_payment" WHERE "offer_status" = 'pending'
       ORDER BY "created_at", "id" LIMIT $1`,
      [limit],
    );
  }

  async offered(id: string, offer: OpenCryptoPayOffer): Promise<void> {
    await this.db.query(
      `UPDATE "open_crypto_pay_payment" SET "offer_status" = 'offered', "offer" = $2::jsonb, "resolved_at" = now(),
         "updated_at" = now()
       WHERE "id" = $1 AND "offer_status" = 'pending'`,
      [id, JSON.stringify(offer)],
    );
  }

  async notOffered(id: string, error: OpenCryptoPayFailure): Promise<void> {
    await this.db.query(
      `UPDATE "open_crypto_pay_payment" SET "offer_status" = 'failed', "offer_error" = $2, "resolved_at" = now(),
         "updated_at" = now()
       WHERE "id" = $1 AND "offer_status" = 'pending'`,
      [id, error],
    );
  }

  /**
   * The assets of the registry on these EVM networks, with the contract of a token in lower case: those the wallet sends
   * (`send`) are the ways of paying a link can offer, and the contracts of all of them are what no payment is sent to.
   */
  evmAssets(networks: readonly EvmNetworkId[]): Promise<(OpenCryptoPayEvmAsset & { send: boolean })[]> {
    return this.db.query(
      `SELECT "id", "network_id" AS "network", "symbol", "decimals"::integer AS "decimals",
         lower("contract_address") AS "contract", "send"
       FROM "wallet_asset" WHERE "network_id" = ANY($1::text[]) ORDER BY "sort_order", "id"`,
      [networks],
    );
  }

  /**
   * The payments whose chosen way is not activated yet. Every way but those of `lookupIds` is activated: those go
   * through an LNURL lookup instead.
   */
  selected(lookupIds: readonly string[], limit: number): Promise<SelectedPayment[]> {
    return this.db.query(
      `SELECT "id", "selected_method" AS "methodId", "offer" FROM "open_crypto_pay_payment"
       WHERE "selected_method" <> ALL($1::text[]) AND "activation_method" IS DISTINCT FROM "selected_method"
       ORDER BY "selected_at", "id" LIMIT $2`,
      [lookupIds, limit],
    );
  }

  /** Writes what the provider answered for the chosen way, unless the user chose another one meanwhile. */
  async activated(
    payment: SelectedPayment,
    result: { activation: OpenCryptoPayActivation } | { error: OpenCryptoPayFailure },
  ): Promise<void> {
    await this.db.query(
      `UPDATE "open_crypto_pay_payment" SET "activation_method" = $2, "activation" = $3::jsonb, "activation_error" = $4,
         "activated_at" = now(), "updated_at" = now()
       WHERE "id" = $1 AND "selected_method" = $2 AND "activation_method" IS DISTINCT FROM "selected_method"`,
      [
        payment.id,
        payment.methodId,
        'activation' in result ? JSON.stringify(result.activation) : null,
        'error' in result ? result.error : null,
      ],
    );
  }

  /**
   * Ends the links not read and the ways not activated for longer than `timeoutMs` as `unreachable`; the ways of
   * `lookupIds` are not activated at all ({@link selected}).
   */
  async expire(lookupIds: readonly string[], timeoutMs: number): Promise<void> {
    await this.db.query(
      `UPDATE "open_crypto_pay_payment" SET "offer_status" = 'failed', "offer_error" = 'unreachable',
         "resolved_at" = now(), "updated_at" = now()
       WHERE "offer_status" = 'pending' AND "created_at" < now() - make_interval(secs => $1::double precision / 1000)`,
      [timeoutMs],
    );
    await this.db.query(
      `UPDATE "open_crypto_pay_payment" SET "activation_method" = "selected_method", "activation" = NULL,
         "activation_error" = 'unreachable', "activated_at" = now(), "updated_at" = now()
       WHERE "selected_method" <> ALL($1::text[]) AND "activation_method" IS DISTINCT FROM "selected_method"
         AND "selected_at" < now() - make_interval(secs => $2::double precision / 1000)`,
      [lookupIds, timeoutMs],
    );
  }

  /** Removes the payments opened more than `keepMs` ago; one with a transaction in the outbox stays. */
  async purge(keepMs: number): Promise<void> {
    await this.db.query(
      `DELETE FROM "open_crypto_pay_payment" p
       WHERE p."created_at" < now() - make_interval(secs => $1::double precision / 1000)
         AND NOT EXISTS (SELECT 1 FROM "btc_outgoing_transaction" o WHERE o."open_crypto_pay_id" = p."id")
         AND NOT EXISTS (SELECT 1 FROM "evm_outgoing_transaction" e WHERE e."open_crypto_pay_id" = p."id")`,
      [keepMs],
    );
  }

  /**
   * Takes the next transaction to hand over and records the hand-over in the same statement, before the request: from
   * then on the provider may have it, also when this process ends before the answer. `leaseMs` keeps another instance
   * from taking it meanwhile. None after `handover_until`, nor once the mempool or a block has it.
   */
  async takeHandover(leaseMs: number): Promise<DueHandover | undefined> {
    const [row] = await this.db.query<DueHandover>(
      `WITH due AS (
         SELECT o."id", o."handover_sent_at" AS "previous", p."offer"
         FROM "btc_outgoing_transaction" o JOIN "open_crypto_pay_payment" p ON p."id" = o."open_crypto_pay_id"
         WHERE o."status" = 'queued' AND o."handover_until" > now() AND o."next_attempt_at" <= now()
           AND NOT EXISTS (SELECT 1 FROM "btc_transaction" t
                           WHERE t."blockchain" = o."blockchain" AND t."txid" = o."txid"
                             AND t."status" IN ('mempool', 'confirmed'))
         ORDER BY o."next_attempt_at", o."created_at"
         LIMIT 1 FOR UPDATE OF o SKIP LOCKED
       )
       UPDATE "btc_outgoing_transaction" o SET "handover_sent_at" = now(), "attempts" = o."attempts" + 1,
         "next_attempt_at" = now() + make_interval(secs => $1::double precision / 1000), "updated_at" = now()
       FROM due WHERE o."id" = due."id"
       RETURNING o."id", o."txid", o."raw_hex" AS "rawHex", o."attempts", due."offer",
         due."previous" AS "previousSentAt"`,
      [leaseMs],
    );
    return row;
  }

  /**
   * Writes the outcome of a hand-over, unless the chain sync settled the row meanwhile. Without a known outcome it stays
   * `queued`, its coins reserved, and is handed over again after `retryMs` until its quote ran out; then only the chain
   * or the user's recovery ends it.
   *
   * Only an acceptance counts whenever it arrives. Every other outcome says something about its own hand-over alone, so
   * it is written only while that is the last one (`attempts`): a late one never frees coins a later hand-over may have
   * spent.
   */
  async handedOver(row: DueHandover, outcome: HandoverOutcome, retryMs: number): Promise<void> {
    switch (outcome.kind) {
      case 'accepted':
        await this.db.query(
          `UPDATE "btc_outgoing_transaction" SET "status" = 'broadcast', "broadcast_at" = COALESCE("broadcast_at", now()),
             "last_error" = NULL, "updated_at" = now()
           WHERE "id" = $1 AND "status" = 'queued'`,
          [row.id],
        );
        return;
      case 'rejected':
        await this.db.query(
          `UPDATE "btc_outgoing_transaction" SET "status" = 'rejected', "last_error" = $2, "updated_at" = now()
           WHERE "id" = $1 AND "status" = 'queued' AND "attempts" = $3`,
          [row.id, outcome.error, row.attempts],
        );
        return;
      default:
        await this.db.query(
          `UPDATE "btc_outgoing_transaction" SET "last_error" = $2,
             "handover_sent_at" = CASE WHEN $3::boolean THEN $4::timestamptz ELSE "handover_sent_at" END,
             "next_attempt_at" = now() + make_interval(secs => $5::double precision / 1000), "updated_at" = now()
           WHERE "id" = $1 AND "status" = 'queued' AND "attempts" = $6`,
          [row.id, outcome.error, outcome.kind === 'notSent', row.previousSentAt, retryMs, row.attempts],
        );
    }
  }
}
