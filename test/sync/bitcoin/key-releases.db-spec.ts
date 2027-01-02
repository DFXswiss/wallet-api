import { DataSource } from 'typeorm';
import { RELEASE_BATCH } from '../../../src/bitcoin/chain/device-account';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { presentReleaseWork, releaseBoundKeys } from '../../../src/sync/bitcoin/key-releases';
import { SyncDatabase } from '../../../src/sync/database';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const OTHER = '00000000-0000-4000-8000-0000000000f2';
const THIRD = '00000000-0000-4000-8000-0000000000f3';
const KEY = '00000000-0000-4000-8000-0000000000a1';
const SECOND_KEY = '00000000-0000-4000-8000-0000000000a2';
const REGTEST = 'BitcoinRegtest';

// README, "Hardware wallets": the job `.releases` ends what others prepared from a key a proof bound, as role wallet_sync.
describe('the release of bound keys (Postgres, role wallet_sync)', () => {
  let owner: DataSource;
  let api: DataSource;
  let syncDb: SyncDatabase;

  const roleUrl = (role: string): string => {
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${role}`);
    return url.toString();
  };

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    syncDb = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
  });

  afterAll(async () => {
    await syncDb?.close();
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    for (const table of ['bitcoin_prepared_payment', 'account_key_address']) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`DELETE FROM "key_release_work"`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2), ($3)`, [ACCOUNT, OTHER, THIRD]);
  });

  /** Binds or moves the key to a new wallet of the account, as the transaction of a proof does. */
  const bind = (account: string, key = KEY, blockchain = REGTEST) =>
    api.transaction(async (tx) => {
      const [{ id }] = await tx.query(
        `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         VALUES ($1, 'xpub', $2, $3, $3) RETURNING "id"`,
        [account, blockchain, `${account}-${key}`],
      );
      await tx.query(
        `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
         VALUES ($1, $2, $3, $4) ON CONFLICT ("blockchain", "key_id") DO UPDATE
           SET "wallet_id" = EXCLUDED."wallet_id", "wallet_account_id" = EXCLUDED."wallet_account_id"`,
        [id, account, blockchain, key],
      );
    });

  const derive = (addresses: readonly string[], key = KEY) =>
    owner.query(
      `INSERT INTO "account_key_address" ("blockchain", "address", "key_id")
       SELECT $1, a, $2::uuid FROM unnest($3::text[]) a`,
      [REGTEST, key, addresses],
    );

  /** A live payment of the account from each address. */
  const pay = (account: string, ...addresses: string[]) =>
    owner.query(
      `INSERT INTO "bitcoin_prepared_payment" ("wallet_account_id", "blockchain", "txid", "psbt", "inputs", "outputs",
         "amount", "fee", "fee_rate", "expires_at")
       SELECT $1::uuid, $2, md5(a) || md5($1::uuid::text), 'x', jsonb_build_array(jsonb_build_object('address', a)), '[]', 1, 1, 1,
         now() + interval '5 minutes' FROM unnest($3::text[]) a`,
      [account, REGTEST, addresses],
    );

  /** The live payments, as `<last characters of the account>:<address>`. */
  const live = async (): Promise<string[]> =>
    (
      await owner.query(
        `SELECT right("wallet_account_id"::text, 2) || ':' || ("inputs"->0->>'address') AS "payment"
         FROM "bitcoin_prepared_payment" WHERE "expires_at" > now() ORDER BY 1`,
      )
    ).map((row: { payment: string }) => row.payment);

  /** The database of the service; `before` runs before every statement of a transaction and may throw. */
  const watching = (before: (sql: string, params?: readonly unknown[]) => unknown, transactions: number[] = []) =>
    ({
      query: syncDb.query.bind(syncDb),
      transaction: (work: (tx: unknown) => Promise<unknown>) => {
        transactions.push(0);
        return syncDb.transaction((tx) =>
          work({
            query: async (sql: string, params?: readonly unknown[]) => {
              transactions[transactions.length - 1] += 1;
              await before(sql, params);
              return tx.query(sql, params);
            },
          }),
        );
      },
    }) as unknown as SyncDatabase;

  it('ends what others prepared from any address of the key, and nothing else', async () => {
    const addresses = Array.from({ length: 2 * RELEASE_BATCH + 1 }, (_v, index) => `k${index}`);
    await derive(addresses);
    await derive(['s0'], SECOND_KEY);
    const ends = [addresses[0], addresses[RELEASE_BATCH], addresses[2 * RELEASE_BATCH]];
    await pay(OTHER, ...ends, 'elsewhere', 's0');
    await pay(THIRD, ends[0]);
    await pay(ACCOUNT, ends[1]);
    await bind(ACCOUNT);
    const transactions: number[] = [];
    expect(
      await releaseBoundKeys(
        watching(() => undefined, transactions),
        REGTEST,
      ),
    ).toBe(1);
    expect(await live()).toEqual(['f1:k250', 'f2:elsewhere', 'f2:s0']);
    // The addresses, each look at the payments, and the end of the work: none holds its locks for the whole key.
    expect(transactions).toHaveLength(5);
    expect(await presentReleaseWork(syncDb, REGTEST)).toEqual([]);
    expect(await releaseBoundKeys(syncDb, REGTEST)).toBe(0);
  });

  it('follows the keys of its blockchain alone, in as many reads as they take', async () => {
    await derive(['a']);
    await derive(['b'], SECOND_KEY);
    await pay(OTHER, 'a', 'b');
    await bind(ACCOUNT);
    await bind(ACCOUNT, SECOND_KEY);
    await bind(ACCOUNT, KEY, 'Bitcoin');
    expect(await presentReleaseWork(syncDb, REGTEST)).toHaveLength(2);
    expect(await releaseBoundKeys(syncDb, REGTEST, 1)).toBe(2);
    expect(await live()).toEqual([]);
    expect(await presentReleaseWork(syncDb, REGTEST)).toEqual([]);
    expect(await presentReleaseWork(syncDb, 'Bitcoin')).toHaveLength(1);
  });

  it('goes on with the other keys when one fails, keeps its work and tells of it', async () => {
    await derive(['a']);
    await derive(['b'], SECOND_KEY);
    await pay(OTHER, 'a', 'b');
    await bind(ACCOUNT);
    await bind(ACCOUNT, SECOND_KEY);
    const broken = watching((_sql, params) => {
      if (params?.includes(KEY)) {
        throw new Error('the database is away');
      }
    });
    await expect(releaseBoundKeys(broken, REGTEST)).rejects.toThrow(
      '1 keys of BitcoinRegtest not released: Error: the database is away',
    );
    expect(await live()).toEqual(['f2:a']);
    expect(await presentReleaseWork(syncDb, REGTEST)).toHaveLength(1);
    expect(await releaseBoundKeys(syncDb, REGTEST)).toBe(1);
    expect(await live()).toEqual([]);
    expect(await presentReleaseWork(syncDb, REGTEST)).toEqual([]);
  });

  it('spares the payments of an account the key moves to while it works, and leaves the work of the move', async () => {
    await derive(['a']);
    await pay(OTHER, 'a');
    await pay(THIRD, 'a');
    await bind(ACCOUNT);
    let moved = false;
    const moving = watching(async (sql) => {
      if (!moved && sql.includes('"bitcoin_payment_addresses"')) {
        moved = true;
        await bind(OTHER);
      }
    });
    await releaseBoundKeys(moving, REGTEST);
    // The holder is read by the statement that finds the payments.
    expect(await live()).toEqual(['f2:a']);
    expect(await presentReleaseWork(syncDb, REGTEST)).toHaveLength(1);
    expect(await releaseBoundKeys(syncDb, REGTEST)).toBe(1);
    expect(await live()).toEqual(['f2:a']);
  });

  it('ends what others had prepared until the binding was removed, and nothing they prepared after it', async () => {
    await derive(['a', 'b', 'c']);
    await derive(['s'], SECOND_KEY);
    await pay(OTHER, 'a', 's');
    await bind(ACCOUNT);
    // A payment of the holder itself is none the binding blocked.
    await pay(ACCOUNT, 'b');
    await owner.query(`DELETE FROM "account_wallet" WHERE "wallet_account_id" = $1`, [ACCOUNT]);
    await pay(OTHER, 'b');
    await pay(THIRD, 'c');
    // The work of the proof and of the removal, which a cascade left.
    expect(await presentReleaseWork(syncDb, REGTEST)).toHaveLength(2);
    expect(await releaseBoundKeys(syncDb, REGTEST)).toBe(1);
    expect(await live()).toEqual(['f1:b', 'f2:b', 'f2:s', 'f3:c']);
    expect(await presentReleaseWork(syncDb, REGTEST)).toEqual([]);
  });

  it('looks at an address the key derives while it works, before the work of the removal goes', async () => {
    await derive(['a']);
    await pay(OTHER, 'a', 'late');
    await bind(ACCOUNT);
    await owner.query(`DELETE FROM "account_wallet_binding"`);
    let derived = false;
    const deriving = watching(async (sql) => {
      if (!derived && sql.includes('"bitcoin_payment_addresses"')) {
        derived = true;
        await derive(['late']);
      }
    });
    expect(await releaseBoundKeys(deriving, REGTEST)).toBe(1);
    expect(await live()).toEqual([]);
    expect(await presentReleaseWork(syncDb, REGTEST)).toEqual([]);
  });

  it('leaves the work of a removal that comes while it works', async () => {
    await derive(['a']);
    await pay(OTHER, 'a');
    await bind(ACCOUNT);
    let removed = false;
    const removing = watching(async (sql) => {
      if (!removed && sql.includes('DELETE FROM "key_release_work"')) {
        removed = true;
        await owner.query(`DELETE FROM "account_wallet_binding"`);
      }
    });
    await releaseBoundKeys(removing, REGTEST);
    expect(await presentReleaseWork(syncDb, REGTEST)).toHaveLength(1);
    expect(await releaseBoundKeys(syncDb, REGTEST)).toBe(1);
    expect(await presentReleaseWork(syncDb, REGTEST)).toEqual([]);
  });
});
