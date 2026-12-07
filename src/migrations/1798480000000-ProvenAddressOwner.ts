import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Keeps only the owners of addresses (`btc_address_owner`) whose outbox row of a spend from the address reached the
 * network, and settles the watched addresses whose owner and descriptor name different wallet accounts.
 *
 * Until now the first account that asked for an address became its owner, without any proof; such a claim let another
 * account lock the key holder out for good. From now on only a submit with valid signatures claims the addresses of
 * its inputs. An owner row stays when a transaction of the owner's account that spends from the address has the status
 * `broadcast` or `confirmed` (`btc_outgoing_transaction`). These statuses follow the txid, not the stored witness: the
 * broadcaster counts the node's answers "already known" (the same transaction without witness in the mempool, already
 * in the chain, outputs already in the UTXO set) as broadcast, and the chain sync marks a row broadcast or confirmed
 * when a transaction with its txid is seen. So a kept row shows only that a transaction with that txid, validly signed
 * by the address key, reached the network, not that the account holds the key: a row queued before submit verified
 * signatures, with a junk witness and the txid of a transaction the key holder sent elsewhere, is kept as well (the
 * same limit as the copy case, README, `POST prepare`, "What remains"). Other rows of the outbox show not even that:
 * submit checked only the shape of the signatures before it verified them, so a `queued`, `rejected`, or `failed` row
 * may carry a junk signature. Every other owner row is deleted, and the address is nobody's until its key holder's
 * next submit.
 *
 * The sync service used to link an address to any descriptor that derived it, whoever owned it. An owner that stays is
 * backed by a transaction with the address key's signature, a descriptor by nothing, and the owner decides: such an
 * address is unlinked from a descriptor of another account, so the derived addresses of that descriptor no longer list
 * it.
 *
 * Deploy condition: every API container of an earlier image is stopped before this runs, since such a container
 * still writes owner rows of the old rule, and the new code keeps them for good (docs/sync-service.md). After an
 * overlap, the first statement below is run once more. It deletes every owner row that no `broadcast` or `confirmed`
 * transaction of its account backs, also a signature-verified claim of the new code whose payment is still queued or
 * was refused; such an address is claimed again by its holder's next submit (meanwhile a descriptor of another account
 * can take it).
 *
 * There is nothing to restore on the way down.
 */
export class ProvenAddressOwner1798480000000 implements MigrationInterface {
  name = 'ProvenAddressOwner1798480000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "btc_address_owner" o
       WHERE NOT EXISTS (
         SELECT 1 FROM "btc_outgoing_transaction" t, jsonb_array_elements(t."inputs") i
         WHERE t."blockchain" = o."blockchain" AND t."wallet_account_id" = o."wallet_account_id"
           AND t."status" IN ('broadcast', 'confirmed') AND i->>'address' = o."address")`,
    );
    await queryRunner.query(
      `UPDATE "btc_watched_address" w SET "descriptor_id" = NULL, "chain" = NULL, "derivation_index" = NULL
       FROM "btc_wallet_descriptor" d, "btc_address_owner" o
       WHERE d."id" = w."descriptor_id" AND o."blockchain" = w."blockchain" AND o."address" = w."address"
         AND o."wallet_account_id" IS DISTINCT FROM d."wallet_account_id"`,
    );
  }

  async down(): Promise<void> {
    // Nothing to restore (see above).
  }
}
