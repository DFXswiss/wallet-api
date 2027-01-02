import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import { multisigKeyId, parseMultisigDescriptor } from '../../../src/bitcoin/chain/multisig-descriptor';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { MARK_BATCH } from '../../../src/sync/bitcoin/address-keys';
import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';
import { clearRemovedKeySets, fillKeySetAddresses, syncKeySets } from '../../../src/sync/bitcoin/key-sets';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import { cosigners, ultraAccountKey, ultraAddress, ultraDescriptor } from '../../ultra.fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const REGTEST = 'BitcoinRegtest';
const regtest = BITCOIN_NETWORKS.BitcoinRegtest;
const KEY_SET = ultraDescriptor();
const OTHER_KEY_SET = ultraDescriptor(cosigners(false, [4, 5, 6]));
const KEY_ID = multisigKeyId(parseMultisigDescriptor(KEY_SET, regtest));

// docs/sync-service.md, "Key sets".
describe('the key sets in the job of the keys (Postgres, role wallet_sync)', () => {
  let owner: DataSource;
  let sync: SyncDatabase;

  beforeAll(async () => {
    owner = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    sync = SyncDatabase.connect(url.toString(), new MemoryLogger());
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
  });

  afterAll(async () => {
    await sync?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'btc_utxo',
      'btc_address_transaction',
      'btc_transaction',
      'btc_address_request',
      'btc_watched_address',
      'btc_wallet_descriptor',
      'account_key_address',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
  });

  const register = async (descriptor = KEY_SET): Promise<string> =>
    (
      await owner.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
         VALUES ($1, $2, $3, $4) RETURNING "id"`,
        [REGTEST, ACCOUNT, descriptor, ultraAccountKey(descriptor)],
      )
    )[0].id;

  /** An address as a sync service that knows no key sets stores it: synced, without keys. */
  const watch = (
    id: string,
    index: number,
    descriptor = KEY_SET,
    address = ultraAddress(0, index, descriptor).address,
  ) =>
    owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
         "status", "synced_at") VALUES ($1, $2, $3, 0, $4, 'synced', now())`,
      [REGTEST, address, id, index],
    );

  /** `count` coins of the address, each of a transaction of its own. */
  const coins = async (index: number, count: number): Promise<void> => {
    const { address } = ultraAddress(0, index);
    await owner.query(
      `INSERT INTO "btc_transaction" ("blockchain", "txid", "raw_hex", "block_height", "vsize", "status", "synced_at")
       SELECT $1, lpad(to_hex($2::int * 10000 + n), 64, '0'), '00', 100, 1, 'confirmed', now()
       FROM generate_series(1, $3::int) AS n`,
      [REGTEST, index, count],
    );
    await owner.query(
      `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
       SELECT $1, lpad(to_hex($2::int * 10000 + n), 64, '0'), 0, $4, 1000, '00', 100, now()
       FROM generate_series(1, $3::int) AS n`,
      [REGTEST, index, count, address],
    );
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       SELECT $1, $4, lpad(to_hex($2::int * 10000 + n), 64, '0'), 1000, 0, 100 FROM generate_series(1, $3::int) AS n`,
      [REGTEST, index, count, address],
    );
  };

  const addresses = () =>
    owner.query(
      `SELECT "derivation_index" AS "index", "key_id" AS "keyId", "multisig_keys" AS "keys",
         "multisig_waiting" AS "waiting", "rows_tx_count" AS "transactions"
       FROM "btc_watched_address" ORDER BY "derivation_index"`,
    );

  const count = async (table: string, where = 'true'): Promise<number> =>
    (await owner.query(`SELECT count(*)::int AS "count" FROM "${table}" WHERE ${where}`))[0].count;

  const remove = (id: string) =>
    owner.query(`UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = NULL, "removed_at" = now() WHERE "id" = $1`, [
      id,
    ]);

  describe('missing keys', () => {
    it('gives every address its keys and its coins the id of the key set, over several batches', async () => {
      const id = await register();
      for (let index = 0; index < 5; index++) {
        await watch(id, index);
      }
      await coins(1, MARK_BATCH + 1);
      await fillKeySetAddresses(sync, regtest, 2);
      expect(await addresses()).toEqual(
        Array.from({ length: 5 }, (_value, index) => ({
          index,
          keyId: KEY_ID,
          keys: ultraAddress(0, index).publicKeys,
          waiting: false,
          transactions: index === 1 ? MARK_BATCH + 1 : 0,
        })),
      );
      for (const table of ['btc_utxo', 'btc_address_transaction']) {
        expect(await count(table, `"key_id" = '${KEY_ID}'`)).toBe(MARK_BATCH + 1);
      }
      // Which key derives an address is stored with it, so the account the key set is bound to owns it.
      expect(await count('account_key_address', `"key_id" = '${KEY_ID}'`)).toBe(5);
      // Nothing waits: the next run is one read.
      const query = jest.spyOn(sync, 'query');
      await fillKeySetAddresses(sync, regtest);
      expect(query).toHaveBeenCalledTimes(1);
      query.mockRestore();
    });

    it('waits for the first sync of an address that has its keys', async () => {
      const id = await register();
      await watch(id, 0);
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'pending', "synced_at" = NULL`);
      await fillKeySetAddresses(sync, regtest);
      expect(await addresses()).toEqual([expect.objectContaining({ keyId: KEY_ID, waiting: true })]);
      await owner.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now()`);
      await fillKeySetAddresses(sync, regtest);
      expect(await addresses()).toEqual([expect.objectContaining({ waiting: false })]);
    });

    it('fails after the others for an address its key set does not derive, which gets nothing', async () => {
      const id = await register();
      await watch(id, 0, KEY_SET, 'aaa-not-derived');
      await watch(id, 1);
      await expect(syncKeySets(sync, regtest)).rejects.toThrow(
        '1 addresses of BitcoinRegtest are not derived by their key set',
      );
      expect(await addresses()).toEqual([
        { index: 0, keyId: null, keys: null, waiting: true, transactions: null },
        expect.objectContaining({ index: 1, keyId: KEY_ID, waiting: false }),
      ]);
    });
  });

  describe('a removed key set', () => {
    it('goes with its addresses, coins and transactions, over several batches; another one stays', async () => {
      const id = await register();
      const other = await register(OTHER_KEY_SET);
      for (let index = 0; index < 5; index++) {
        await watch(id, index);
        await watch(other, index, OTHER_KEY_SET);
      }
      await coins(1, 3);
      await remove(id);
      await clearRemovedKeySets(sync, REGTEST, 2);
      expect(await count('btc_wallet_descriptor', `"id" = '${other}'`)).toBe(1);
      expect(await count('btc_wallet_descriptor')).toBe(1);
      expect(await count('btc_watched_address', `"descriptor_id" = '${other}'`)).toBe(5);
      expect(await count('btc_watched_address')).toBe(5);
      expect(await count('btc_utxo')).toBe(0);
      expect(await count('btc_address_transaction')).toBe(0);
    });

    it('without an address goes as well', async () => {
      await remove(await register());
      await syncKeySets(sync, regtest);
      expect(await count('btc_wallet_descriptor')).toBe(0);
    });

    it('leaves an address an account asked for, with its coins, as a single address', async () => {
      const id = await register();
      await watch(id, 0);
      await watch(id, 1);
      await coins(0, 1);
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
           "last_requested_at") VALUES ($1, $2, $3, now(), now())`,
        [REGTEST, ACCOUNT, ultraAddress(0, 0).address],
      );
      await remove(id);
      await syncKeySets(sync, regtest);
      expect(
        await owner.query(
          `SELECT "address", "descriptor_id", "chain", "derivation_index", "multisig_keys", "multisig_waiting"
           FROM "btc_watched_address"`,
        ),
      ).toEqual([
        {
          address: ultraAddress(0, 0).address,
          descriptor_id: null,
          chain: null,
          derivation_index: null,
          multisig_keys: null,
          multisig_waiting: null,
        },
      ]);
      expect(await count('btc_utxo')).toBe(1);
      expect(await count('btc_wallet_descriptor')).toBe(0);
    });

    // A registration of the same keys takes the row over (`removed_at` null) while the job is between two batches.
    it('that was registered again meanwhile keeps what is left of it', async () => {
      const id = await register();
      for (let index = 0; index < 4; index++) {
        await watch(id, index);
      }
      await remove(id);
      let batches = 0;
      const between: Queryable & Pick<SyncDatabase, 'transaction'> = {
        query: sync.query.bind(sync),
        transaction: async (work) => {
          batches += 1;
          if (batches === 2) {
            await owner.query(
              `UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = $2, "removed_at" = NULL WHERE "id" = $1`,
              [id, ACCOUNT],
            );
          }
          return sync.transaction(work);
        },
      };
      await clearRemovedKeySets(between, REGTEST, 2);
      expect(await count('btc_wallet_descriptor', `"id" = '${id}'`)).toBe(1);
      expect(await count('btc_watched_address', `"descriptor_id" = '${id}'`)).toBe(2);
      expect(await count('btc_watched_address')).toBe(2);
    });

    // A run of the sync read it with the next indexes [2, 0]; it is removed, then registered again, before that run writes.
    it('gets nothing of a run that read it before, and is scanned from its first address again', async () => {
      const store = new BitcoinStore(sync, REGTEST);
      const id = await register();
      const { publicKeys } = ultraAddress(0, 0);
      const derived = (index: number) => ({
        address: ultraAddress(0, index).address,
        scripthash: 'ab'.repeat(32),
        walletAccountId: null,
        descriptorId: id,
        chain: 0 as const,
        index,
        keySet: { keyId: KEY_ID, publicKeys },
      });
      const state = async () =>
        (
          await owner.query(
            `SELECT "next_receive_index" AS "next", "scanned_at" IS NOT NULL AS "scanned",
               "first_scanned_at" IS NOT NULL AS "first" FROM "btc_wallet_descriptor" WHERE "id" = $1`,
            [id],
          )
        )[0];
      await store.addDerived(id, [derived(0), derived(1)], [0, 0], [2, 0]);
      expect(await state()).toEqual({ next: 2, scanned: false, first: false });

      await remove(id);
      await store.addDerived(id, [derived(2)], [2, 0], [3, 0]);
      await store.markDescriptorScanned(id, [2, 0]);
      expect(await state()).toEqual({ next: 2, scanned: false, first: false });

      await owner.query(
        `UPDATE "btc_wallet_descriptor" SET "wallet_account_id" = $2, "removed_at" = NULL, "next_receive_index" = 0
         WHERE "id" = $1`,
        [id, ACCOUNT],
      );
      await store.addDerived(id, [derived(2)], [2, 0], [3, 0]);
      await store.markDescriptorScanned(id, [2, 0]);
      expect(await state()).toEqual({ next: 0, scanned: false, first: false });
      expect(await count('btc_watched_address')).toBe(2);

      await store.addDerived(id, [derived(0), derived(1), derived(2)], [0, 0], [3, 0]);
      await store.markDescriptorScanned(id, [3, 0]);
      expect(await state()).toEqual({ next: 3, scanned: true, first: true });
      expect(await count('btc_watched_address', `"descriptor_id" = '${id}'`)).toBe(3);
    });
  });
});
