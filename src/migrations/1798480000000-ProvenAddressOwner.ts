import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Keeps only the owners of addresses (`btc_address_owner`) that proved control of the address key, and settles the
 * watched addresses whose owner and descriptor name different wallet accounts.
 *
 * Until now the first account that asked for an address became its owner, without any proof; such a claim let another
 * account lock the key holder out for good. From now on only a submit with valid signatures claims the addresses of
 * its inputs. An owner row stays when the owner's account queued a signed transaction that spends from the address
 * (`btc_outgoing_transaction`: submit verified its signatures); every other owner row is deleted, and the address is
 * nobody's until its key holder's next submit.
 *
 * The sync service used to link an address to any descriptor that derived it, whoever owned it. An owner that stays
 * has proved control of the key, a descriptor has not: such an address is unlinked from a descriptor of another
 * account and stays the owner's.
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
           AND i->>'address' = o."address")`,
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
