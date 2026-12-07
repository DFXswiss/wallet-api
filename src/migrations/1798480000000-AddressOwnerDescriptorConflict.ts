import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Settles the watched addresses whose owner (`btc_address_owner`) and descriptor (`btc_wallet_descriptor`, through
 * `btc_watched_address.descriptor_id`) name different wallet accounts. Before this change the sync service linked an
 * address to any descriptor that derived it, whoever owned it, and prepare let the descriptor's account spend from it;
 * prepare now refuses both accounts such an address, and the sync service no longer links an owned address to the
 * descriptor of another account. Whichever came first keeps the address:
 *
 * - The owner came first when the owner row is older than the descriptor, or when the watch row names the owner (the
 *   account that asked for the address before the descriptor derived it; a derived row names the descriptor's
 *   account). The address is unlinked from the descriptor and stays the owner's.
 * - Otherwise the descriptor derived the address before another account asked for it, which made that account the
 *   owner under the rule of the first request; that owner row is deleted, and the address stays the descriptor's.
 *
 * There is nothing to restore on the way down: the rows are consistent under both rules.
 */
export class AddressOwnerDescriptorConflict1798480000000 implements MigrationInterface {
  name = 'AddressOwnerDescriptorConflict1798480000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "btc_watched_address" w SET "descriptor_id" = NULL, "chain" = NULL, "derivation_index" = NULL
       FROM "btc_wallet_descriptor" d, "btc_address_owner" o
       WHERE d."id" = w."descriptor_id" AND o."blockchain" = w."blockchain" AND o."address" = w."address"
         AND o."wallet_account_id" IS DISTINCT FROM d."wallet_account_id"
         AND (o."created_at" < d."created_at" OR w."wallet_account_id" = o."wallet_account_id")`,
    );
    await queryRunner.query(
      `DELETE FROM "btc_address_owner" o
       USING "btc_watched_address" w, "btc_wallet_descriptor" d
       WHERE w."blockchain" = o."blockchain" AND w."address" = o."address" AND d."id" = w."descriptor_id"
         AND o."wallet_account_id" IS DISTINCT FROM d."wallet_account_id"`,
    );
  }

  async down(): Promise<void> {
    // Nothing to undo (see above).
  }
}
