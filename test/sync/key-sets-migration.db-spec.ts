import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { KeySets1799581200000 } from '../../src/migrations/1799581200000-KeySets';
import { KeySetIndexes1799581260000 } from '../../src/migrations/1799581260000-KeySetIndexes';
import { cosigners, ultraAccountKey, ultraAddress, ultraDescriptor } from '../ultra.fixtures';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const WALLET = '00000000-0000-4000-8000-0000000000e2';
const KEY = '00000000-0000-4000-8000-0000000000e9';
const REGTEST = 'BitcoinRegtest';

const columnRight = async (source: DataSource, role: string, table: string, column: string): Promise<boolean> =>
  (await source.query(`SELECT has_column_privilege($1, $2, $3, 'UPDATE') AS "may"`, [role, table, column]))[0].may;

const mayDelete = async (source: DataSource, role: string, table: string): Promise<boolean> =>
  (await source.query(`SELECT has_table_privilege($1, $2, 'DELETE') AS "may"`, [role, table]))[0].may;

const present = async (source: DataSource) =>
  (
    await source.query(
      `SELECT (SELECT count(*)::int FROM information_schema.columns
               WHERE ("table_name", "column_name") IN (('account_wallet_binding', 'descriptor_id'),
                 ('key_proof_challenge', 'blockchain'), ('key_proof_challenge', 'descriptor'),
                 ('btc_wallet_descriptor', 'first_scanned_at'), ('btc_wallet_descriptor', 'removed_at'),
                 ('btc_watched_address', 'multisig_keys'), ('btc_watched_address', 'multisig_waiting'))) AS "columns",
         (SELECT count(*)::int FROM pg_indexes WHERE "indexname" IN ('IDX_btc_watched_address_multisig_waiting',
            'IDX_btc_watched_address_multisig_free', 'IDX_btc_utxo_key_spent')) AS "indexes",
         (SELECT count(*)::int FROM pg_trigger
          WHERE "tgname" LIKE 'multisig_address_%' OR "tgname" LIKE 'key_set_%') AS "triggers",
         (SELECT count(*)::int FROM pg_proc
          WHERE "proname" = 'multisig_address_waiting' OR "proname" LIKE 'key_set_%') AS "functions",
         (SELECT count(*)::int FROM pg_constraint
          WHERE "conrelid" = 'btc_watched_address'::regclass AND NOT "convalidated") AS "unvalidated",
         (SELECT count(*)::int FROM pg_constraint
          WHERE "conname" IN ('CHK_key_proof_challenge_subject', 'FK_key_proof_challenge_account')) AS "subjects",
         (SELECT count(*)::int FROM pg_tables WHERE "tablename" = 'account_wallet_held_address') AS "tables",
         (SELECT array_agg("conname"::text ORDER BY "conname") FROM pg_constraint
          WHERE "conrelid" = 'account_wallet_binding'::regclass) AS "constraints"`,
    )
  )[0];

describe('the migrations KeySets1799581200000 and KeySetIndexes1799581260000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    for (const table of ['btc_watched_address', 'btc_wallet_descriptor', 'wallet_account']) {
      await source.query(`DELETE FROM "${table}"`);
    }
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    await source.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, $2, 'xpub', $3, 'wpkh(key)', 'key')`,
      [WALLET, ACCOUNT, REGTEST],
    );
  });

  const keySet = async (seeds = [1, 2, 3], scannedAt: string | null = null): Promise<string> => {
    const descriptor = ultraDescriptor(cosigners(false, seeds));
    const [{ id }] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       VALUES ($1, $2, $3, $4, $5) RETURNING "id"`,
      [REGTEST, ACCOUNT, descriptor, ultraAccountKey(descriptor), scannedAt],
    );
    return id;
  };

  const single = async (): Promise<string> =>
    (
      await source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "descriptor", "account_key") VALUES ($1, 'wpkh(x)', $2)
         RETURNING "id"`,
        [REGTEST, 'ab'.repeat(65)],
      )
    )[0].id;

  const bind = (walletId: string | null, descriptorId: string | null, keyId = KEY) =>
    source.query(
      `INSERT INTO "account_wallet_binding" ("wallet_id", "descriptor_id", "wallet_account_id", "blockchain", "key_id")
       VALUES ($1, $2, $3, $4, $5)`,
      [walletId, descriptorId, ACCOUNT, REGTEST, keyId],
    );

  const watch = (address: string, descriptorId: string | null, index: number | null = 0) =>
    source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
         "derivation_index", "status") VALUES ($1, $2, $3, $4, $5, $6, 'pending')`,
      [REGTEST, address, ACCOUNT, descriptorId, index === null ? null : 0, index],
    );

  const waiting = async (address: string): Promise<{ waiting: boolean | null; keys: string[] | null }> =>
    (
      await source.query(
        `SELECT "multisig_waiting" AS "waiting", "multisig_keys" AS "keys" FROM "btc_watched_address"
         WHERE "address" = $1`,
        [address],
      )
    )[0];

  it('gives each role what a proof, a move and a removal need', async () => {
    for (const column of ['wallet_account_id', 'descriptor', 'removed_at', 'first_scanned_at', 'scanned_at']) {
      expect(await columnRight(source, API_ROLE, 'btc_wallet_descriptor', column)).toBe(true);
    }
    expect(await columnRight(source, API_ROLE, 'btc_wallet_descriptor', 'account_key')).toBe(false);
    expect(await columnRight(source, API_ROLE, 'btc_watched_address', 'multisig_waiting')).toBe(false);
    expect(await columnRight(source, SYNC_ROLE, 'btc_wallet_descriptor', 'first_scanned_at')).toBe(true);
    for (const table of ['account_wallet_binding', 'btc_address_owner']) {
      expect([table, await mayDelete(source, API_ROLE, table)]).toEqual([table, true]);
      expect([table, await mayDelete(source, SYNC_ROLE, table)]).toEqual([table, false]);
    }
    expect(await mayDelete(source, API_ROLE, 'btc_wallet_descriptor')).toBe(false);
    expect(await mayDelete(source, SYNC_ROLE, 'btc_wallet_descriptor')).toBe(true);
  });

  it('lets both roles keep the addresses another wallet holds, and drops them with their wallet', async () => {
    const may = async (role: string) =>
      (
        await source.query(
          `SELECT has_table_privilege($1, 'account_wallet_held_address', 'SELECT') AS "read",
             has_table_privilege($1, 'account_wallet_held_address', 'INSERT') AS "add"`,
          [role],
        )
      )[0];
    expect(await may(API_ROLE)).toEqual({ read: true, add: true });
    expect(await may(SYNC_ROLE)).toEqual({ read: true, add: true });
    const hold = (publicKey: string) =>
      source.query(`INSERT INTO "account_wallet_held_address" VALUES ($1, 0, 3, 'held', $2)`, [WALLET, publicKey]);
    await expect(hold('ab')).rejects.toThrow('CHK_account_wallet_held_address_public_key');
    await hold(`02${'ab'.repeat(32)}`);
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [WALLET]);
    expect(await source.query(`SELECT 1 FROM "account_wallet_held_address"`)).toEqual([]);
  });

  it('binds a key to one wallet or one key set, and ends the binding with it', async () => {
    const [first, second] = [await keySet(), await keySet([4, 5, 6])];
    await expect(bind(null, null)).rejects.toThrow('CHK_account_wallet_binding_one');
    await expect(bind(WALLET, first)).rejects.toThrow('CHK_account_wallet_binding_one');
    await bind(null, first);
    await expect(bind(WALLET, null)).rejects.toThrow('PK_account_wallet_binding');
    await expect(bind(null, second)).rejects.toThrow('PK_account_wallet_binding');
    await expect(bind(null, first, WALLET)).rejects.toThrow('UQ_account_wallet_binding_descriptor');
    await bind(WALLET, null, WALLET);
    await expect(bind(WALLET, null, ACCOUNT)).rejects.toThrow('UQ_account_wallet_binding_wallet');
    await source.query(`DELETE FROM "btc_wallet_descriptor" WHERE "id" = $1`, [first]);
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [WALLET]);
    expect(await source.query(`SELECT * FROM "account_wallet_binding"`)).toEqual([]);
  });

  it('takes a challenge for a wallet or for a key set, and removes it with the account', async () => {
    const challenge = (walletId: string | null, blockchain: string | null, descriptor: string | null) =>
      source.query(
        `INSERT INTO "key_proof_challenge" ("wallet_account_id", "wallet_id", "blockchain", "descriptor", "nonce",
           "expires_at") VALUES ($1, $2, $3, $4, $5, now())`,
        [ACCOUNT, walletId, blockchain, descriptor, '0a'.repeat(16)],
      );
    for (const subject of [
      [null, null, null],
      [WALLET, REGTEST, 'wsh(x)'],
      [WALLET, REGTEST, null],
      [null, null, 'wsh(x)'],
    ] as [string | null, string | null, string | null][]) {
      await expect(challenge(...subject)).rejects.toThrow('CHK_key_proof_challenge_subject');
    }
    await challenge(WALLET, null, null);
    await challenge(null, REGTEST, 'wsh(x)');
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [WALLET]);
    expect(await source.query(`SELECT "descriptor" FROM "key_proof_challenge"`)).toEqual([{ descriptor: 'wsh(x)' }]);
    await source.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [ACCOUNT]);
    expect(await source.query(`SELECT 1 FROM "key_proof_challenge"`)).toEqual([]);
  });

  it('keeps for the addresses of a key set, and for no other, whether they wait', async () => {
    const [id, other] = [await keySet(), await single()];
    const keys = ultraAddress(0, 0).publicKeys;
    await watch('asked', null, null);
    await watch('single', other);
    await watch('multisig', id);
    expect(await waiting('asked')).toEqual({ waiting: null, keys: null });
    expect(await waiting('single')).toEqual({ waiting: null, keys: null });
    expect(await waiting('multisig')).toEqual({ waiting: true, keys: null });
    const set = async (change: string, params: unknown[] = []) => {
      await source.query(`UPDATE "btc_watched_address" SET ${change} WHERE "address" = 'multisig'`, params);
      return (await waiting('multisig')).waiting;
    };
    expect(await set(`"multisig_keys" = $1, "key_id" = $2`, [keys, KEY])).toBe(true);
    // Synced, with no transaction, or with rows that carry the id of the key set.
    const synced = `"status" = 'synced', "synced_at" = now(), "rows_synced_at" = now()`;
    expect(await set(`${synced}, "rows_tx_count" = 0`)).toBe(false);
    expect(await set(`${synced}, "rows_tx_count" = 1`)).toBe(true);
    expect(await set(`"rows_key_id" = "key_id"`)).toBe(false);
    // Rows of a sync that did not count them, a failed read, another key.
    expect(await set(`"synced_at" = now() + interval '1 second'`)).toBe(true);
    expect(await set(synced)).toBe(false);
    expect(await set(`"status" = 'error'`)).toBe(true);
    expect(await set(synced)).toBe(false);
    expect(await set(`"key_id" = NULL`)).toBe(true);
    // Three keys or none.
    await expect(set(`"multisig_keys" = $1`, [keys.slice(1)])).rejects.toThrow('CHK_btc_watched_address_multisig_keys');
    // An address that leaves its key set is an address like any other, and one that gets a key set waits.
    await source.query(
      `UPDATE "btc_watched_address" SET "descriptor_id" = NULL, "chain" = NULL, "derivation_index" = NULL
       WHERE "address" = 'multisig'`,
    );
    expect(await waiting('multisig')).toEqual({ waiting: null, keys: null });
    await source.query(
      `UPDATE "btc_watched_address" SET "descriptor_id" = $1, "chain" = 1, "derivation_index" = 9 WHERE "address" = 'asked'`,
      [id],
    );
    expect(await waiting('asked')).toEqual({ waiting: true, keys: null });
  });

  it('goes down and up again: the key sets stay, unbound, a removed one goes', async () => {
    const stored = await keySet([1, 2, 3], '2026-12-01T00:00:00.000Z');
    const removed = await keySet([4, 5, 6]);
    await source.query(
      `UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = NULL, "removed_at" = now() WHERE "id" = $1`,
      [removed],
    );
    const other = await single();
    await watch('multisig', stored);
    await watch('single', other);
    await bind(null, stored);
    await bind(WALLET, null, WALLET);
    const before = await present(source);
    const runner = source.createQueryRunner();
    try {
      await new KeySetIndexes1799581260000().down(runner);
      expect(await present(source)).toEqual({ ...before, indexes: 0 });
      await new KeySets1799581200000().down(runner);
      expect(await present(source)).toEqual({
        columns: 0,
        indexes: 0,
        triggers: 0,
        functions: 0,
        unvalidated: 0,
        subjects: 0,
        tables: 0,
        constraints: ['FK_account_wallet_binding_wallet', 'PK_account_wallet_binding', 'UQ_account_wallet_binding_key'],
      });
      expect(await source.query(`SELECT "wallet_id", "key_id" FROM "account_wallet_binding"`)).toEqual([
        { wallet_id: WALLET, key_id: WALLET },
      ]);
      expect(await columnRight(source, API_ROLE, 'btc_wallet_descriptor', 'wallet_account_id')).toBe(false);
      for (const table of ['account_wallet_binding', 'btc_address_owner']) {
        expect(await mayDelete(source, API_ROLE, table)).toBe(false);
      }
      expect(await mayDelete(source, SYNC_ROLE, 'btc_wallet_descriptor')).toBe(false);
      await new KeySets1799581200000().up(runner);
      // The first one reads no row of the addresses.
      expect(await present(source)).toEqual({ ...before, indexes: 0, unvalidated: 1 });
      expect(await waiting('multisig')).toEqual({ waiting: null, keys: null });
      await new KeySetIndexes1799581260000().up(runner);
      // Repeatable: it finds nothing left to do.
      await new KeySetIndexes1799581260000().up(runner);
    } finally {
      await runner.release();
    }
    expect(await present(source)).toEqual(before);
    expect(before).toMatchObject({
      columns: 7,
      indexes: 3,
      triggers: 4,
      functions: 3,
      unvalidated: 0,
      subjects: 2,
      tables: 1,
    });
    // The first scan of a key set stored before ended when it was scanned; its addresses wait for their keys and belong
    // to no account that asked for them.
    expect(
      await source.query(
        `SELECT "id", "first_scanned_at" = "scanned_at" AS "scanned" FROM "btc_wallet_descriptor"
         WHERE "wallet_account_id" IS NOT NULL`,
      ),
    ).toEqual([{ id: stored, scanned: true }]);
    expect(
      await source.query(
        `SELECT "address", "multisig_waiting" AS "waiting", "wallet_account_id" AS "account" FROM "btc_watched_address"
         ORDER BY "address"`,
      ),
    ).toEqual([
      { address: 'multisig', waiting: true, account: null },
      { address: 'single', waiting: null, account: ACCOUNT },
    ]);
    expect(await source.query(`SELECT "wallet_id" FROM "account_wallet_binding"`)).toEqual([{ wallet_id: WALLET }]);
    expect(await source.query(`SELECT "id" FROM "btc_wallet_descriptor" WHERE "id" = $1`, [removed])).toEqual([]);
  });
});
