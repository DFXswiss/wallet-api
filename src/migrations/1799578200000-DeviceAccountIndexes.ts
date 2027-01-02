import { MigrationInterface, QueryRunner } from 'typeorm';
import { buildIndex } from '../database/migration-steps';
import { outsideTransaction } from '../database/outside-transaction';

/** Rows one statement of the backfill reads. */
export const KEY_ADDRESS_BATCH = 5_000;

/** The index `IDX_account_wallet_address_wallets` takes the place of. */
const EARLIER_INDEX = {
  name: 'IDX_account_wallet_address_address',
  on: `"account_wallet_address" ("blockchain", "address")`,
};

/** In the order they are built; why each one exists is said in `1799470000000-DeviceAccounts`, with its column. */
export const DEVICE_ACCOUNT_INDEXES = [
  {
    name: 'IDX_account_wallet_extend_at',
    on: `"account_wallet" ("blockchain", "extend_at") WHERE "extend_at" IS NOT NULL`,
  },
  {
    name: 'IDX_btc_watched_address_wallets_left',
    on: `"btc_watched_address" ("blockchain", "address") WHERE "wallets_left" IS NOT NULL`,
  },
  {
    name: 'IDX_btc_watched_address_gaps_left',
    on: `"btc_watched_address" ("blockchain", "address") WHERE "gaps_left" IS NOT NULL`,
  },
  {
    // Which payments others prepared from the addresses of a key (`endForeignPrepares`). The addresses are an array of
    // text and no JSON: PostgreSQL checks each payment a JSON index finds again against every address it looked for.
    // Without the pending list of a GIN index, which every look at the index would read as a whole.
    name: 'IDX_bitcoin_prepared_payment_inputs',
    on: `"bitcoin_prepared_payment" USING gin ("bitcoin_payment_addresses"("inputs")) WITH (fastupdate = off)
         WHERE "submitted_at" IS NULL`,
  },
  {
    // The order of `compareUtxos`: confirmed first, then the largest value.
    name: 'IDX_btc_utxo_key',
    on: `"btc_utxo"
         ("blockchain", "key_id", (CASE WHEN "block_height" IS NULL THEN 1 ELSE 0 END), "value" DESC, "txid", "vout")
         WHERE "key_id" IS NOT NULL AND "spent_by_txid" IS NULL`,
  },
  {
    // The order of the account view: unconfirmed first, then the highest block, then by txid.
    name: 'IDX_btc_address_transaction_key',
    on: `"btc_address_transaction"
         ("blockchain", "key_id", (CASE WHEN "block_height" IS NULL THEN 0 ELSE 1 END), "block_height" DESC, "txid")
         WHERE "key_id" IS NOT NULL`,
  },
  {
    name: 'IDX_account_wallet_address_key_missing',
    on: `"account_wallet_address" ("blockchain", "wallet_id", "address")
         WHERE "chain" IS NOT NULL AND "public_key" IS NULL`,
  },
  {
    name: 'IDX_account_wallet_address_waiting',
    on: `"account_wallet_address" ("wallet_id")
         WHERE "chain" IS NOT NULL AND ("sync_state" = 'pending' OR ("sync_state" = 'synced' AND "public_key" IS NULL))`,
  },
  {
    name: 'IDX_account_wallet_address_free',
    on: `"account_wallet_address" ("wallet_id", "chain", "derivation_index")
         WHERE "chain" IS NOT NULL AND NOT "used" AND "sync_state" <> 'refused'`,
  },
  {
    // In place of the index of the first two columns: with both, the planner reads every wallet of an address to find one.
    name: 'IDX_account_wallet_address_wallets',
    on: `"account_wallet_address" ("blockchain", "address", "wallet_id")`,
  },
] as const;

/** The checks `1799470000000-DeviceAccounts` adds without reading the rows that are there. */
const CHECKS = ['CHK_account_wallet_address_public_key', 'CHK_account_wallet_address_sync_state'];

/**
 * What `1799470000000-DeviceAccounts` needs of the rows that are there already, without a lock that stops a read or a write
 * of a table: the indexes ({@link DEVICE_ACCOUNT_INDEXES}), the key of every address derived before
 * (`account_key_address`), the validation of its checks, and one look of the job `.gaps` at every earlier `xpub` wallet.
 *
 * Why a migration of its own. The tables are live, and the work grows with their rows. In the transaction of that
 * migration its exclusive locks would stand until the last index is built. So that one changes the catalog alone, and this
 * one leaves the transaction of the runner ({@link outsideTransaction}), as `1799512100000-DfxSwapIndexes` does:
 *
 * - The backfill reads {@link KEY_ADDRESS_BATCH} rows per statement in the order of the primary key, each statement a
 *   transaction of its own. What is written meanwhile the triggers of `1799470000000-DeviceAccounts` store, which were
 *   there, with the tables locked, before the first batch read anything: so no address is missed. An address stored
 *   already keeps its key.
 * - `CREATE INDEX CONCURRENTLY` and `VALIDATE CONSTRAINT` let every session read and write.
 * - The index {@link EARLIER_INDEX} goes once the one in its place is valid.
 *
 * Nothing but wallet-api of this version reads `account_key_address` or binds a key, and it serves only after all
 * migrations, so nobody sees the time between the two migrations.
 *
 * Repeatable: one that is interrupted is not recorded, and the next start runs it again. The backfill finds its rows, a
 * valid index stays, an invalid one is built again, and one more look of the job finds nothing to do.
 *
 * `down` brings the earlier index back and drops the others, concurrently, and is repeatable as well. The `down` of
 * `1799470000000-DeviceAccounts` does the same for a schema in which this migration did a part and is not recorded.
 */
export class DeviceAccountIndexes1799578200000 implements MigrationInterface {
  name = 'DeviceAccountIndexes1799578200000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      await this.walletKeyAddresses(queryRunner);
      await this.watchedKeyAddresses(queryRunner);
      for (const index of DEVICE_ACCOUNT_INDEXES) {
        await buildIndex(queryRunner, index);
      }
      await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${EARLIER_INDEX.name}"`);
      for (const check of CHECKS) {
        await queryRunner.query(`ALTER TABLE "account_wallet_address" VALIDATE CONSTRAINT "${check}"`);
      }
      // No trigger marked what happened to the addresses of these wallets before, so the job looks at each once. It also
      // gives an address of the key that another wallet of the account holds its `key_id`.
      await queryRunner.query(
        `SELECT "wallet_view_extend"(a."wallet_account_id", a."blockchain")
         FROM (SELECT DISTINCT "wallet_account_id", "blockchain" FROM "account_wallet" WHERE "kind" = 'xpub') a`,
      );
    });
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await outsideTransaction(queryRunner, async () => {
      await buildIndex(queryRunner, EARLIER_INDEX);
      for (const { name } of [...DEVICE_ACCOUNT_INDEXES].reverse()) {
        await queryRunner.query(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`);
      }
    });
  }

  /** The addresses an `xpub` wallet derived before. */
  private async walletKeyAddresses(queryRunner: QueryRunner): Promise<void> {
    let last: { wallet: string; address: string } | undefined = {
      wallet: '00000000-0000-0000-0000-000000000000',
      address: '',
    };
    while (last) {
      const rows: { wallet: string; address: string }[] = await queryRunner.query(
        `WITH "batch" AS MATERIALIZED (
           SELECT f."wallet_id", f."address", f."blockchain", f."script_type", f."chain" FROM "account_wallet_address" f
           WHERE (f."wallet_id", f."address") > ($1::uuid, $2::text)
           ORDER BY f."wallet_id", f."address" LIMIT ${KEY_ADDRESS_BATCH}
         ), "stored" AS (
           INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
           SELECT b."blockchain", b."address", "account_key_id"(b."script_type", a."account_key")
           FROM "batch" b JOIN "account_wallet" a ON a."id" = b."wallet_id" AND a."account_key" IS NOT NULL
           WHERE b."chain" IS NOT NULL ORDER BY b."blockchain", b."address"
           ON CONFLICT ("blockchain", "address") DO NOTHING)
         SELECT "wallet_id" AS "wallet", "address" FROM "batch" ORDER BY "wallet_id" DESC, "address" DESC LIMIT 1`,
        [last.wallet, last.address],
      );
      last = rows[0];
    }
  }

  /** The addresses a registered descriptor derived before. Only `wpkh`: no other key can be bound. */
  private async watchedKeyAddresses(queryRunner: QueryRunner): Promise<void> {
    let last: { blockchain: string; address: string } | undefined = { blockchain: '', address: '' };
    while (last) {
      const rows: { blockchain: string; address: string }[] = await queryRunner.query(
        `WITH "batch" AS MATERIALIZED (
           SELECT w."blockchain", w."address", w."descriptor_id" FROM "btc_watched_address" w
           WHERE (w."blockchain", w."address") > ($1::text, $2::text)
           ORDER BY w."blockchain", w."address" LIMIT ${KEY_ADDRESS_BATCH}
         ), "stored" AS (
           INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
           SELECT b."blockchain", b."address", "account_key_id"('wpkh', d."account_key")
           FROM "batch" b JOIN "btc_wallet_descriptor" d ON d."id" = b."descriptor_id"
           WHERE d."descriptor" LIKE 'wpkh(%' ORDER BY b."blockchain", b."address"
           ON CONFLICT ("blockchain", "address") DO NOTHING)
         SELECT "blockchain", "address" FROM "batch" ORDER BY "blockchain" DESC, "address" DESC LIMIT 1`,
        [last.blockchain, last.address],
      );
      last = rows[0];
    }
  }
}
