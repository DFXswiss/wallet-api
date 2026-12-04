import { HDKey } from '@scure/bip32';
import { MigrationInterface, QueryRunner } from 'typeorm';
import { API_ROLE, requireRoleSql } from '../database/database-roles';

/** The account key of a stored descriptor `wpkh([origin]KEY/<0;1>/*)#checksum`. */
const STORED_KEY_PATTERN = /\]([1-9A-HJ-NP-Za-km-z]+)\/<0;1>\/\*\)/;

/** Version bytes of `xpub` (mainnet) and `tpub` (testnet and regtest). */
const KEY_VERSIONS = [
  { private: 0x0488ade4, public: 0x0488b21e },
  { private: 0x04358394, public: 0x043587cf },
];

/**
 * Chain code and public key of the account key of a stored descriptor, hex: the identity `descriptorAccountKey` of
 * `src/bitcoin/chain/wallet-descriptor.ts` gives. Kept here on its own, so later changes there never change what this
 * migration wrote. Throws for a descriptor whose key cannot be read.
 */
function storedDescriptorAccountKey(id: string, descriptor: string): string {
  const text = STORED_KEY_PATTERN.exec(descriptor)?.[1] as string;
  for (const versions of KEY_VERSIONS) {
    try {
      const key = HDKey.fromExtendedKey(text, versions);
      return Buffer.concat([key.chainCode as Uint8Array, key.publicKey as Uint8Array]).toString('hex');
    } catch {
      // The other network's versions.
    }
  }
  throw new Error(`btc_wallet_descriptor ${id}: the account key of the descriptor cannot be read`);
}

/**
 * Identifies a registered descriptor by the key material of its account key (chain code and public key) instead of the
 * base58 text: the same key with another parent fingerprint or child number is another text, but derives the same
 * addresses. `account_key` is filled from the stored descriptors; one account key stored twice for a blockchain stops
 * the migration with the ids of those rows, so nothing is changed until a person resolved them. Then it is required
 * and unique per blockchain. wallet-api inserts it with the other request columns.
 */
export class DescriptorAccountKey1798300000000 implements MigrationInterface {
  name = 'DescriptorAccountKey1798300000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(requireRoleSql(API_ROLE));
    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" ADD COLUMN "account_key" text NULL`);
    const rows: { id: string; descriptor: string }[] = await queryRunner.query(
      `SELECT "id", "descriptor" FROM "btc_wallet_descriptor" ORDER BY "id"`,
    );
    for (const row of rows) {
      await queryRunner.query(`UPDATE "btc_wallet_descriptor" SET "account_key" = $2 WHERE "id" = $1`, [
        row.id,
        storedDescriptorAccountKey(row.id, row.descriptor),
      ]);
    }
    const duplicates: { blockchain: string; ids: string }[] = await queryRunner.query(
      `SELECT "blockchain", string_agg("id"::text, ', ' ORDER BY "id") AS "ids" FROM "btc_wallet_descriptor"
       GROUP BY "blockchain", "account_key" HAVING count(*) > 1 ORDER BY "blockchain", "ids"`,
    );
    if (duplicates.length > 0) {
      throw new Error(
        'btc_wallet_descriptor holds one account key more than once; resolve these rows first: ' +
          duplicates.map((duplicate) => `${duplicate.blockchain} (${duplicate.ids})`).join('; '),
      );
    }
    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" ALTER COLUMN "account_key" SET NOT NULL`);
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" ADD CONSTRAINT "CHK_btc_wallet_descriptor_account_key" ` +
        `CHECK ("account_key" ~ '^[0-9a-f]{130}$')`,
    );
    await queryRunner.query(
      `ALTER TABLE "btc_wallet_descriptor" ADD CONSTRAINT "UQ_btc_wallet_descriptor_account_key" ` +
        `UNIQUE ("blockchain", "account_key")`,
    );
    await queryRunner.query(`GRANT INSERT ("account_key") ON "btc_wallet_descriptor" TO "${API_ROLE}"`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Dropping the column drops its constraints and its column grant.
    await queryRunner.query(`ALTER TABLE "btc_wallet_descriptor" DROP COLUMN "account_key"`);
  }
}
