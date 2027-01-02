import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import {
  accountKeyId,
  descriptorAccountKey,
  parseWalletDescriptor,
} from '../../../src/bitcoin/chain/wallet-descriptor';
import { SYNC_ROLE } from '../../../src/database/database-roles';
import { MARK_BATCH, fillAddressKeys, followAddresses, syncAddressKeys } from '../../../src/sync/bitcoin/address-keys';
import { WALLETS_AT_ONCE } from '../../../src/migrations/1799470000000-DeviceAccounts';
import { BitcoinStore, ROLLBACK_BATCH } from '../../../src/sync/bitcoin/bitcoin-store';
import { SyncDatabase } from '../../../src/sync/database';
import { unjudged } from '../../../src/sync/woken-job';
import { WalletsStore } from '../../../src/wallets/wallets.store';
import { testAccount } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const FIRST = '00000000-0000-4000-8000-0000000000f2';
const SECOND = '00000000-0000-4000-8000-0000000000f3';
const REGTEST = 'BitcoinRegtest';
const regtest = BITCOIN_NETWORKS.BitcoinRegtest;

// docs/sync-service.md, "Keys of wallet addresses".
describe('the keys of wallet addresses (Postgres, role wallet_sync)', () => {
  const [one, two] = [0x51, 0x52].map((byte) => testAccount(Buffer.alloc(32, byte)));
  let owner: DataSource;
  let sync: DataSource;
  let syncDb: SyncDatabase;

  beforeAll(async () => {
    owner = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${SYNC_ROLE}`);
    sync = new DataSource({ type: 'postgres', url: url.toString() });
    await sync.initialize();
    syncDb = SyncDatabase.connect(url.toString(), new MemoryLogger());
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
  });

  afterAll(async () => {
    await syncDb?.close();
    await sync?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of [
      'account_wallet',
      'btc_utxo',
      'btc_address_transaction',
      'btc_transaction',
      'btc_block',
      'btc_address_request',
      'btc_watched_address',
      'btc_wallet_descriptor',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    for (const [id, account] of [
      [FIRST, one],
      [SECOND, two],
    ] as const) {
      await owner.query(
        `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         VALUES ($1::uuid, $2, 'xpub', $3, $4, $1::text)`,
        [id, ACCOUNT, REGTEST, account.descriptor],
      );
    }
  });

  const add = (wallet: string, address: string, descriptor: string | null, index: number | null, chain = REGTEST) =>
    owner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
         "descriptor", "chain", "derivation_index") VALUES ($1, $2, $3, $4, 'wpkh', $5, $6, $7)`,
      [wallet, ACCOUNT, chain, address, descriptor, index === null ? null : 0, index],
    );

  const keys = async (): Promise<Map<string, string | null>> => {
    const rows: { address: string; key: string | null }[] = await owner.query(
      `SELECT "address", "public_key" AS "key" FROM "account_wallet_address"`,
    );
    return new Map(rows.map((row) => [row.address, row.key]));
  };

  const hex = (account: typeof one, index: number) => Buffer.from(account.key(0, index).publicKey).toString('hex');

  it('adds the key to every address of an xpub wallet without one, over several batches', async () => {
    for (let index = 0; index < 3; index++) {
      await add(FIRST, one.address(0, index), one.descriptor, index);
      await add(SECOND, two.address(0, index), two.descriptor, index);
    }
    // No derived address, and one of another blockchain, whose own job fills it.
    await add(FIRST, 'given', null, null);
    await add(FIRST, 'elsewhere', one.descriptor, 7, 'Bitcoin');
    const queries = jest.fn((sql: string, params?: readonly unknown[]) => sync.query(sql, [...(params ?? [])]));
    const db = { query: queries as never, transaction: sync.transaction.bind(sync) as never };
    await fillAddressKeys(db, regtest, 2);
    expect(await keys()).toEqual(
      new Map([
        ...[0, 1, 2].flatMap((index): [string, string | null][] => [
          [one.address(0, index), hex(one, index)],
          [two.address(0, index), hex(two, index)],
        ]),
        ['given', null],
        ['elsewhere', null],
      ]),
    );
    // Three batches and the read that finds no more; each address is written on its own.
    const reads = () => queries.mock.calls.filter(([sql]) => sql.includes('FROM "account_wallet_address"')).length;
    expect(reads()).toBe(4);
    queries.mockClear();
    await fillAddressKeys(db, regtest);
    expect(reads()).toBe(1);
    expect(queries).toHaveBeenCalledTimes(1);
  });

  it('marks the address and its coins with the key first, and stores what the account sees of the address', async () => {
    const [address, asked] = [one.address(0, 0), one.address(0, 1)];
    for (const [index, each] of [address, asked].entries()) {
      await add(FIRST, each, one.descriptor, index);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at")
         VALUES ($1, $2, 'synced', now())`,
        [REGTEST, each],
      );
      await owner.query(
        `UPDATE "btc_watched_address" SET "confirmed_balance" = 1000, "unconfirmed_balance" = 7 WHERE "address" = $1`,
        [each],
      );
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
         VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
        [REGTEST, ACCOUNT, each, index === 0 ? -1 : 1],
      );
      await owner.query(
        `INSERT INTO "btc_utxo" ("blockchain", "txid", "vout", "address", "value", "script", "block_height", "synced_at")
         VALUES ($1, $2, 0, $3, 1000, '0014', 100, now())`,
        [REGTEST, `${index}`.repeat(64), each],
      );
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         VALUES ($1, $2, $3, 1000, 0, 100)`,
        [REGTEST, each, `${index}`.repeat(64)],
      );
    }
    await fillAddressKeys(sync, regtest);
    const descriptor = parseWalletDescriptor(one.descriptor, regtest);
    const keyId = accountKeyId('wpkh', descriptorAccountKey(descriptor));
    expect(keyId).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(accountKeyId('tr', descriptorAccountKey(descriptor))).not.toBe(keyId);
    for (const table of ['btc_watched_address', 'btc_utxo', 'btc_address_transaction']) {
      expect(await owner.query(`SELECT DISTINCT "key_id" AS "keyId" FROM "${table}"`)).toEqual([{ keyId }]);
    }
    expect(
      await owner.query(
        `SELECT "address", "sync_state" AS "state", "used", "confirmed_balance"::int AS "confirmed",
           "unconfirmed_balance"::int AS "unconfirmed", "tx_count" AS "transactions"
         FROM "account_wallet_address" ORDER BY "derivation_index"`,
      ),
    ).toEqual([
      { address, state: 'synced', used: true, confirmed: 1000, unconfirmed: 7, transactions: 1 },
      // Not synced since the account asked for it: what another account's watch brought tells it nothing.
      { address: asked, state: 'pending', used: false, confirmed: 0, unconfirmed: 0, transactions: 0 },
    ]);
  });

  const keyOf = (account: typeof one) =>
    accountKeyId('wpkh', descriptorAccountKey(parseWalletDescriptor(account.descriptor, regtest)));

  /** The address 0/0 of the first wallet, asked for by its account; `keyed` as wallet-api adds it. */
  const watchOne = async (keyed = true): Promise<string> => {
    const address = one.address(0, 0);
    await add(FIRST, address, one.descriptor, 0);
    await owner.query(`INSERT INTO "btc_watched_address" ("blockchain", "address", "key_id") VALUES ($1, $2, $3)`, [
      REGTEST,
      address,
      keyed ? keyOf(one) : null,
    ]);
    await owner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       VALUES ($1, $2, $3, now() - interval '1 hour')`,
      [REGTEST, ACCOUNT, address],
    );
    if (keyed) {
      await owner.query(`UPDATE "account_wallet_address" SET "public_key" = $1`, [hex(one, 0)]);
    }
    return address;
  };

  /** The real write of a sync of `address` with `count` coins, each of a transaction of its own. */
  const saveSync = (address: string, count: number, db: ConstructorParameters<typeof BitcoinStore>[0] = syncDb) => {
    const txids = Array.from({ length: count }, (_v, index) => index.toString(16).padStart(64, '0'));
    const block = { blockHeight: 100, blockTime: new Date(0) };
    return new BitcoinStore(db, REGTEST).saveAddressSync({
      address,
      electrumStatus: `status-${count}`,
      tipHeight: 105,
      confirmedBalance: 1_000n * BigInt(count),
      unconfirmedBalance: 0n,
      transactions: txids.map((txid) => ({ ...block, txid, rawHex: '00', blockHash: 'h', fee: 1n, vsize: 1 })),
      addressTransactions: txids.map((txid) => ({ ...block, txid, received: 1_000n, sent: 0n })),
      utxos: txids.map((txid) => ({ txid, vout: 0, value: 1_000n, script: '00', blockHeight: 100, spentByTxid: null })),
    });
  };

  const seen = async () => {
    const [row] = await owner.query(
      `SELECT "sync_state" AS "state", "used", "tx_count" AS "transactions", "public_key" AS "key"
       FROM "account_wallet_address"`,
    );
    return row;
  };

  /** How many coins and transactions carry the key of the first wallet. */
  const marked = async (): Promise<number[]> =>
    Promise.all(
      ['btc_utxo', 'btc_address_transaction'].map(
        async (table) =>
          (await owner.query(`SELECT count(*)::int AS "n" FROM "${table}" WHERE "key_id" = $1`, [keyOf(one)]))[0].n,
      ),
    );

  it('writes the key with the coins of a sync, so its last statement marks none', async () => {
    const address = await watchOne();
    await saveSync(address, 3);
    expect(await marked()).toEqual([3, 3]);
    expect(await seen()).toEqual({ state: 'synced', used: true, transactions: 3, key: hex(one, 0) });
    // The statement that wrote the coins came before the one that locked the row of the address, and none after it.
    const [{ before }] = await owner.query(
      `SELECT max(u."cmin"::text::int) < min(w."cmin"::text::int) AS "before"
       FROM "btc_utxo" u, "btc_watched_address" w`,
    );
    expect(before).toBe(true);
    await saveSync(address, 1);
    expect(await marked()).toEqual([1, 1]);
    expect(await seen()).toMatchObject({ transactions: 1, key: hex(one, 0) });
    await saveSync(address, 0);
    expect(await seen()).toMatchObject({ state: 'synced', used: false, transactions: 0, key: hex(one, 0) });
  });

  it('writes no coin and no transaction of the address again that a sync leaves as it was', async () => {
    const address = await watchOne();
    await saveSync(address, 3);
    /** Where each row stands in its table: a row that is written gets a new place. */
    const places = async (table: string): Promise<string[]> =>
      (await owner.query(`SELECT "ctid"::text AS "place" FROM "${table}" ORDER BY "txid"`)).map(
        (row: { place: string }) => row.place,
      );
    const tables = ['btc_utxo', 'btc_address_transaction'];
    const before = await Promise.all(tables.map(places));
    const written = async () =>
      (await Promise.all(tables.map(places))).map((rows, table) =>
        rows.map((place, row) => place !== before[table][row]),
      );
    await saveSync(address, 3);
    expect(await written()).toEqual([
      [false, false, false],
      [false, false, false],
    ]);
    // What differs is written, also a height that is gone and the key alone.
    await owner.query(`UPDATE "btc_utxo" SET "block_height" = NULL WHERE "txid" LIKE '%0'`);
    await owner.query(`UPDATE "btc_utxo" SET "key_id" = NULL WHERE "txid" LIKE '%1'`);
    await owner.query(`UPDATE "btc_address_transaction" SET "block_height" = NULL WHERE "txid" LIKE '%0'`);
    await owner.query(`UPDATE "btc_address_transaction" SET "key_id" = NULL WHERE "txid" LIKE '%1'`);
    await saveSync(address, 3);
    expect(await marked()).toEqual([3, 3]);
    for (const table of tables) {
      expect(await owner.query(`SELECT DISTINCT "block_height" AS "height" FROM "${table}"`)).toEqual([
        { height: 100 },
      ]);
    }
    expect(await written()).toEqual([
      [true, true, false],
      [true, true, false],
    ]);
    // The transactions are written each time: the DFX history of an account that sees them anew follows that.
    await owner.query(`UPDATE "btc_transaction" SET "synced_at" = '2020-01-01'`);
    await saveSync(address, 3);
    expect(await owner.query(`SELECT 1 FROM "btc_transaction" WHERE "synced_at" = '2020-01-01'`)).toEqual([]);
  });

  it('takes the public key away when the address got its key during a sync, and marks the coins in batches', async () => {
    const address = await watchOne(false);
    await owner.query(`UPDATE "account_wallet_address" SET "public_key" = $1`, [hex(one, 0)]);
    const count = MARK_BATCH + 1;
    // The key comes from wallet-api once the sync has read that there is none.
    const racing: ConstructorParameters<typeof BitcoinStore>[0] = {
      query: syncDb.query.bind(syncDb) as never,
      transaction: (work) =>
        syncDb.transaction((tx) => {
          let first = true;
          return work({
            query: async (sql, params) => {
              const rows = await tx.query(sql, params);
              if (first) {
                first = false;
                await owner.query(`UPDATE "btc_watched_address" SET "key_id" = $1`, [keyOf(one)]);
              }
              return rows as never;
            },
          });
        }),
    };
    await saveSync(address, count, racing);
    expect(await marked()).toEqual([0, 0]);
    expect(await seen()).toEqual({ state: 'synced', used: true, transactions: count, key: null });
    const queries = jest.fn((sql: string, params?: readonly unknown[]) => syncDb.query(sql, params));
    await fillAddressKeys({ query: queries as never, transaction: syncDb.transaction.bind(syncDb) as never }, regtest);
    expect(await marked()).toEqual([count, count]);
    expect(await seen()).toEqual({ state: 'synced', used: true, transactions: count, key: hex(one, 0) });
    const marks = queries.mock.calls.filter(([sql]) => sql.includes('SKIP LOCKED'));
    expect(marks.map(([, params]) => params?.[3])).toEqual(Array(4).fill(MARK_BATCH));
  });

  it('leaves an address to the next run while a sync writes its coins, or wrote it meanwhile', async () => {
    const address = await watchOne(false);
    await saveSync(address, 2);
    const writing = owner.createQueryRunner();
    await writing.startTransaction();
    try {
      await writing.query(`UPDATE "btc_utxo" SET "synced_at" = now() WHERE "txid" = $1`, ['0'.repeat(64)]);
      const work = { ...unjudged, done: jest.fn(), unfinished: jest.fn() };
      await fillAddressKeys(syncDb, regtest, undefined, work);
      expect(await marked()).toEqual([1, 2]);
      expect((await seen()).key).toBeNull();
      // Its work is not done: a run comes again, also when the other transaction rolls back without an event.
      expect([work.done.mock.calls.length, work.unfinished.mock.calls.length]).toEqual([0, 1]);
    } finally {
      await writing.rollbackTransaction();
      await writing.release();
    }
    // A sync service of an earlier image writes the coins again, without the key, before the note or before the public key.
    const earlier = async () => {
      await saveSync(address, 3);
      await owner.query(`UPDATE "btc_utxo" SET "key_id" = NULL`);
      await owner.query(`UPDATE "btc_watched_address" SET "synced_at" = clock_timestamp()`);
    };
    const beforeNote: Parameters<typeof fillAddressKeys>[0] = {
      query: (async (sql: string, params?: readonly unknown[]) => {
        if (sql.includes('SET "rows_synced_at"')) {
          await earlier();
        }
        return syncDb.query(sql, params);
      }) as never,
      transaction: syncDb.transaction.bind(syncDb) as never,
    };
    const beforeKey: Parameters<typeof fillAddressKeys>[0] = {
      query: syncDb.query.bind(syncDb) as never,
      transaction: async (work) => {
        await earlier();
        return syncDb.transaction(work);
      },
    };
    for (const between of [beforeNote, beforeKey]) {
      const work = { ...unjudged, done: jest.fn(), unfinished: jest.fn() };
      await fillAddressKeys(between, regtest, undefined, work);
      expect((await seen()).key).toBeNull();
      expect(await marked()).toEqual([0, 3]);
      expect([work.done.mock.calls.length, work.unfinished.mock.calls.length]).toEqual([0, 1]);
      await fillAddressKeys(syncDb, regtest, undefined, work);
      expect([work.done.mock.calls.length, work.unfinished.mock.calls.length]).toEqual([1, 1]);
      expect(await marked()).toEqual([3, 3]);
      expect(await seen()).toMatchObject({ state: 'synced', transactions: 3, key: hex(one, 0) });
      await owner.query(`UPDATE "account_wallet_address" SET "public_key" = NULL`);
    }
  });

  /** Waits until a statement of another session waits for a lock. */
  const blocked = async (): Promise<boolean> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [{ n }] = await owner.query(
        `SELECT count(*)::int AS "n" FROM pg_locks l JOIN pg_stat_activity a ON a."pid" = l."pid"
         WHERE NOT l."granted" AND a."datname" = current_database()`,
      );
      if (n > 0) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  };

  it('lets a wallet go that is removed while its address gets the public key', async () => {
    const address = await watchOne(false);
    await saveSync(address, 1);
    let removal: Promise<unknown> = Promise.resolve();
    const db: Parameters<typeof fillAddressKeys>[0] = {
      query: syncDb.query.bind(syncDb) as never,
      transaction: (work) =>
        syncDb.transaction((tx) =>
          work({
            query: async (sql, params) => {
              if (sql.startsWith('UPDATE "account_wallet_address"')) {
                // Held here, before the last statement: the removal ends, or waits for what this transaction wrote.
                let ended = false;
                removal = new WalletsStore(owner).removeWatchWallet(ACCOUNT, FIRST).finally(() => (ended = true));
                removal.catch(() => undefined);
                while (!ended && !(await blocked())) {
                  await new Promise((resolve) => setTimeout(resolve, 10));
                }
              }
              return tx.query(sql, params) as never;
            },
          }),
        ),
    };
    await expect(fillAddressKeys(db, regtest)).resolves.toBe(1);
    await expect(removal).resolves.toBe(true);
    expect(await owner.query(`SELECT "id" FROM "account_wallet"`)).toEqual([{ id: SECOND }]);
    expect(await keys()).toEqual(new Map());
  });

  it('locks the addresses of a rollback in address order, whatever their order in the table', async () => {
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "electrum_status", "synced_at")
       SELECT $1, a, 'synced', 's', now() FROM unnest(ARRAY['c', 'b', 'a']) a`,
      [REGTEST],
    );
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       SELECT $1, a, repeat('0', 64), 1, 0, 151 FROM unnest(ARRAY['a', 'b', 'c']) a`,
      [REGTEST],
    );
    const request = owner.createQueryRunner();
    await request.startTransaction();
    try {
      const lock = (address: string) =>
        request.query(`SELECT 1 FROM "btc_watched_address" WHERE "address" = $1 FOR UPDATE NOWAIT`, [address]);
      await lock('b');
      const rolling = new BitcoinStore(syncDb, REGTEST).rollback(150);
      expect(await blocked()).toBe(true);
      // A request that holds `b` goes on to `c`, which the rollback does not hold yet.
      await lock('c');
      await request.commitTransaction();
      expect(await rolling).toBe(3);
    } finally {
      if (request.isTransactionActive) {
        await request.rollbackTransaction();
      }
      await request.release();
    }
  });

  /** `count` more wallets of accounts of their own that hold the address since before its next sync. */
  const holders = async (address: string, count: number): Promise<void> => {
    await owner.query(`DELETE FROM "wallet_account" WHERE "id" <> $1`, [ACCOUNT]);
    await owner.query(
      `WITH "accounts" AS (INSERT INTO "wallet_account" ("id")
         SELECT gen_random_uuid() FROM generate_series(1, $1::int) RETURNING "id"),
       "wallets" AS (INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         SELECT "id", 'xpub', $2, $4, 'key' FROM "accounts" RETURNING "id", "wallet_account_id"),
       "requests" AS (INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
         SELECT $2, "id", $3, now() - interval '1 hour' FROM "accounts")
       INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
         "descriptor", "chain", "derivation_index", "public_key")
       SELECT "id", "wallet_account_id", $2, $3, 'wpkh', $4, 0, 0, $5 FROM "wallets"`,
      [count, REGTEST, address, one.descriptor, hex(one, 0)],
    );
  };

  /** How many wallets see the address with this many transactions. */
  const seeing = async (transactions: number): Promise<number> =>
    (
      await owner.query(
        `SELECT count(*)::int AS "n" FROM "account_wallet_address"
         WHERE "sync_state" = 'synced' AND "tx_count" = $1 AND "public_key" IS NOT NULL`,
        [transactions],
      )
    )[0].n;

  const left = async (): Promise<string | null> =>
    (await owner.query(`SELECT "wallets_left" AS "mark" FROM "btc_watched_address"`))[0].mark;

  it('writes a bounded number of wallets with a sync, always the bound one, and the others with the job', async () => {
    const address = await watchOne();
    const all = 2 * WALLETS_AT_ONCE + 1;
    await holders(address, all - 1);
    // The bound wallet is the last one in the order the trigger takes them.
    const [{ id: bound }] = await owner.query(
      `SELECT "id" FROM "account_wallet" WHERE "id" <> $1 ORDER BY "id" DESC LIMIT 1`,
      [SECOND],
    );
    await owner.query(
      `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
       SELECT "id", "wallet_account_id", "blockchain", $2 FROM "account_wallet" WHERE "id" = $1`,
      [bound, keyOf(one)],
    );
    await saveSync(address, 2);
    expect(await seeing(2)).toBe(WALLETS_AT_ONCE + 1);
    const state = await owner.query(`SELECT "tx_count" AS "n" FROM "account_wallet_address" WHERE "wallet_id" = $1`, [
      bound,
    ]);
    expect(state).toEqual([{ n: 2 }]);
    expect(await left()).not.toBeNull();
    // A sync between two batches: its mark stays for the next run.
    let calls = 0;
    const between = {
      query: async (sql: string, params?: readonly unknown[]) => {
        const rows = await syncDb.query(sql, params);
        if (sql.includes('wallet_address_next') && ++calls === 1) {
          await saveSync(address, 3);
        }
        return rows;
      },
    };
    await followAddresses(between as never, REGTEST, 1);
    expect(calls).toBe(3);
    expect(await left()).not.toBeNull();
    await syncAddressKeys(syncDb, regtest);
    expect(await seeing(3)).toBe(all);
    expect(await left()).toBeNull();
  });

  it('writes every wallet of an address with the sync while they are few', async () => {
    const address = await watchOne();
    await holders(address, WALLETS_AT_ONCE - 1);
    await saveSync(address, 1);
    expect(await seeing(1)).toBe(WALLETS_AT_ONCE);
    expect(await left()).toBeNull();
  });

  it('writes no wallet when a descriptor takes an address over, but one whose refused address is read again', async () => {
    const address = await watchOne();
    await saveSync(address, 1);
    const [{ id }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, $3, $4) RETURNING "id"`,
      [REGTEST, ACCOUNT, one.descriptor, 'ab'.repeat(65)],
    );
    const link = () =>
      new BitcoinStore(syncDb, REGTEST).addDerived(
        id,
        [{ address, scripthash: 'h', walletAccountId: ACCOUNT, descriptorId: id, chain: 0, index: 0 }],
        [0, 0],
        [1, 0],
      );
    const state = async () =>
      (
        await owner.query(`SELECT "sync_state" AS "state" FROM "account_wallet_address" WHERE "address" = $1`, [
          address,
        ])
      )[0].state;
    // A value no trigger would write, so a write shows.
    await owner.query(`UPDATE "account_wallet_address" SET "sync_state" = 'pending'`);
    await link();
    expect(await owner.query(`SELECT "descriptor_id" AS "id" FROM "btc_watched_address"`)).toEqual([{ id }]);
    expect(await state()).toBe('pending');
    await owner.query(`UPDATE "btc_watched_address" SET "descriptor_id" = NULL`);
    await owner.query(`UPDATE "btc_wallet_descriptor" SET "next_receive_index" = 0`);
    await new BitcoinStore(syncDb, REGTEST).markHistoryTooLong(address);
    expect(await state()).toBe('refused');
    await link();
    expect(await state()).toBe('pending');
  });

  it('marks the addresses of a rollback in batches, before the transaction that rolls back', async () => {
    const above = ROLLBACK_BATCH + 1;
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "electrum_status", "synced_at")
       SELECT $1, 'a' || i, CASE WHEN i = 1 THEN 'error' ELSE 'synced' END, 's', now() FROM generate_series(0, $2::int) i`,
      [REGTEST, above],
    );
    await owner.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
       SELECT $1, 'a' || i, md5(i::text) || md5(i::text), 1, 0, CASE WHEN i = 0 THEN 150 ELSE 151 END
       FROM generate_series(0, $2::int) i`,
      [REGTEST, above],
    );
    const batches: number[] = [];
    let inside: unknown;
    const states = () =>
      owner.query(
        `SELECT "status", "electrum_status" AS "electrum", count(*)::int AS "n" FROM "btc_watched_address"
         GROUP BY 1, 2 ORDER BY 3 DESC, 1`,
      );
    const db: ConstructorParameters<typeof BitcoinStore>[0] = {
      query: (sql, params) => {
        if (sql.startsWith('UPDATE')) {
          batches.push((params?.[1] as string[]).length);
        }
        return syncDb.query(sql, params);
      },
      transaction: async (work) => {
        inside = await states();
        return syncDb.transaction(work);
      },
    };
    expect(await new BitcoinStore(db, REGTEST).rollback(150)).toBe(above);
    expect(batches).toEqual([ROLLBACK_BATCH, 1]);
    expect(inside).toEqual([
      { status: 'pending', electrum: null, n: above - 1 },
      { status: 'error', electrum: null, n: 1 },
      { status: 'synced', electrum: 's', n: 1 },
    ]);
    expect(await states()).toEqual(inside);
  });

  it('fails for an address its descriptor does not derive, after it filled the others', async () => {
    await add(FIRST, one.address(0, 0), one.descriptor, 1);
    await add(FIRST, one.address(0, 2), 'wpkh(nothing)', 2);
    await add(SECOND, two.address(0, 0), two.descriptor, 0);
    await expect(fillAddressKeys(sync, regtest, 1)).rejects.toThrow(
      '2 wallet addresses of BitcoinRegtest are not derived by their descriptor',
    );
    expect(await keys()).toEqual(
      new Map([
        [one.address(0, 0), null],
        [one.address(0, 2), null],
        [two.address(0, 0), hex(two, 0)],
      ]),
    );
  });
});
