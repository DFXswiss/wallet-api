import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import { MAX_REQUESTED_ADDRESSES_PER_ACCOUNT } from '../../../src/bitcoin/bitcoin-limits';
import { LOCK_ACCOUNT_REQUESTS } from '../../../src/bitcoin/chain/address-request';
import { ChainStore } from '../../../src/bitcoin/chain/chain.store';
import { descriptorAccountKey, parseWalletDescriptor } from '../../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT, topUpXpubWallet } from '../../../src/bitcoin/chain/xpub-wallet';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { BitcoinStore } from '../../../src/sync/bitcoin/bitcoin-store';
import { extendWalletGaps } from '../../../src/sync/bitcoin/wallet-gaps';
import { SyncDatabase } from '../../../src/sync/database';
import { testAccount } from '../support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';

const ACCOUNT = '00000000-0000-4000-8000-0000000000c1';
const OTHER = '00000000-0000-4000-8000-0000000000c2';
const REGTEST = 'BitcoinRegtest';
const network = BITCOIN_NETWORKS.BitcoinRegtest;

// docs/sync-service.md, "Gaps of wallets": what the job does with its marks, as role wallet_sync.
describe('the gaps of xpub wallets (Postgres, role wallet_sync)', () => {
  const key = testAccount(Buffer.alloc(32, 0x61));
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
    for (const table of [
      'btc_utxo',
      'btc_address_transaction',
      'btc_transaction',
      'btc_address_request',
      'btc_watched_address',
      'account_key_address',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  /**
   * An `xpub` wallet of the account with the first addresses of its key, as wallet-api adds it; `between` runs after the
   * top-up measured the gap and before it locks an address.
   */
  const wallet = async (account = ACCOUNT, between?: () => Promise<void>): Promise<string> => {
    const [{ id }] = await owner.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, 'xpub', $2, $3, $4) RETURNING "id"`,
      [account, REGTEST, key.descriptor, descriptorAccountKey(parseWalletDescriptor(key.descriptor, network))],
    );
    await api.transaction((tx) => {
      const query = async (sql: string, params?: unknown[]) => {
        if (sql === LOCK_ACCOUNT_REQUESTS) {
          await between?.();
        }
        return tx.query(sql, params);
      };
      return topUpXpubWallet({ query } as never, account, id, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
    });
    return id;
  };

  /** An address wallet of the account that holds the address, and its request. */
  const holder = async (address: string): Promise<string> => {
    const [{ id }] = await owner.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2) RETURNING "id"`,
      [ACCOUNT, REGTEST],
    );
    await owner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       VALUES ($1, $2, $3, $4, 'wpkh')`,
      [id, ACCOUNT, REGTEST, address],
    );
    await ask(address);
    return id;
  };

  /** The account asks for the address, as `POST account` does. */
  const ask = (address: string) =>
    new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);

  /** A sync of the address that finds its first transaction. */
  const pay = (address: string) => {
    const txid = Buffer.from(address).toString('hex').slice(-64).padStart(64, '0');
    const block = { blockHeight: 100, blockTime: new Date(0) };
    return new BitcoinStore(syncDb, REGTEST).saveAddressSync({
      address,
      electrumStatus: 'paid',
      tipHeight: 105,
      confirmedBalance: 1_000n,
      unconfirmedBalance: 0n,
      transactions: [{ ...block, txid, rawHex: '00', blockHash: 'h', fee: 1n, vsize: 1 }],
      addressTransactions: [{ ...block, txid, received: 1_000n, sent: 0n }],
      utxos: [{ txid, vout: 0, value: 1_000n, script: '00', blockHeight: 100, spentByTxid: null }],
    });
  };

  const marks = async (): Promise<string[]> =>
    (await owner.query(`SELECT "address" FROM "btc_watched_address" WHERE "gaps_left" IS NOT NULL ORDER BY 1`)).map(
      (row: { address: string }) => row.address,
    );

  /** The highest receive index of the wallet. */
  const last = async (id: string): Promise<number> =>
    (
      await owner.query(
        `SELECT max("derivation_index") AS "last" FROM "account_wallet_address" WHERE "wallet_id" = $1 AND "chain" = 0`,
        [id],
      )
    )[0].last;

  it('extends every wallet of an address with its first transaction, in batches, and finds nothing the next time', async () => {
    const [mine, theirs] = [await wallet(), await wallet(OTHER)];
    for (const index of [0, 5]) {
      await pay(key.address(0, index));
    }
    expect(await marks()).toEqual([key.address(0, 0), key.address(0, 5)].sort());
    expect(await extendWalletGaps(syncDb, REGTEST, 1)).toBe(2);
    expect([await last(mine), await last(theirs)]).toEqual([5 + XPUB_GAP_LIMIT, 5 + XPUB_GAP_LIMIT]);
    expect(await marks()).toEqual([]);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    // A further transaction of a used address moves no gap.
    await owner.query(`UPDATE "btc_watched_address" SET "electrum_status" = 'older'`);
    await pay(key.address(0, 0));
    expect(await marks()).toEqual([]);
  });

  it('extends the wallet of the key when an address wallet of the account holds the used address', async () => {
    const address = key.address(0, 7);
    await holder(address);
    const xpub = await wallet();
    await pay(address);
    expect(await marks()).toEqual([address]);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
    expect(await last(xpub)).toBe(7 + XPUB_GAP_LIMIT);
    expect(await marks()).toEqual([]);
  });

  it.each([
    ['asked for before', ask],
    ['held in an address wallet', holder],
  ])('goes on behind an address %s whose first transaction came while the wallet was added', async (_how, before) => {
    const address = key.address(0, 7);
    await before(address);
    const id = await wallet(ACCOUNT, () => pay(address));
    // The gap was measured before the sync, and no sync comes after it.
    expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
    expect(await last(id)).toBe(7 + XPUB_GAP_LIMIT);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
  });

  it('leaves a wallet the cap stops as it is, and extends it once requests of the account expired', async () => {
    const id = await wallet();
    const room = MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 2 * XPUB_GAP_LIMIT;
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address") SELECT $1, 'x' || i FROM generate_series(1, $2::int) i`,
      [REGTEST, room],
    );
    await owner.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
       SELECT $1, $2, 'x' || i FROM generate_series(1, $3::int) i`,
      [REGTEST, ACCOUNT, room],
    );
    await pay(key.address(0, 0));
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
    expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
    expect(await marks()).toEqual([]);
    for (const table of ['btc_watched_address', 'btc_address_request']) {
      await owner.query(
        `UPDATE "${table}" SET "first_requested_at" = now() - interval '400 days',
           "last_requested_at" = now() - interval '400 days' WHERE "address" LIKE 'x%'`,
      );
    }
    await new BitcoinStore(syncDb, REGTEST).expireRequested(30, 180);
    expect(await marks()).toHaveLength(1);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
    expect(await last(id)).toBe(XPUB_GAP_LIMIT);
  });

  it('keeps the mark of a wallet that fails and of an address marked again meanwhile, and does the others', async () => {
    const [mine, theirs] = [await wallet(), await wallet(OTHER)];
    await pay(key.address(0, 0));
    let failing = true;
    const db: Parameters<typeof extendWalletGaps>[0] = {
      query: syncDb.query.bind(syncDb) as never,
      transaction: (work) => {
        if (failing) {
          failing = false;
          return Promise.reject(new Error('no connection'));
        }
        return syncDb.transaction(work);
      },
    };
    await expect(extendWalletGaps(db, REGTEST)).rejects.toThrow(
      '1 wallets of BitcoinRegtest not extended: Error: no connection',
    );
    expect([await last(mine), await last(theirs)].sort((a, b) => a - b)).toEqual([XPUB_GAP_LIMIT - 1, XPUB_GAP_LIMIT]);
    expect(await marks()).toEqual([key.address(0, 0)]);
    const meanwhile: Parameters<typeof extendWalletGaps>[0] = {
      query: syncDb.query.bind(syncDb) as never,
      transaction: async (work) => {
        await owner.query(`UPDATE "btc_watched_address" SET "gaps_left" = gen_random_uuid() WHERE "address" = $1`, [
          key.address(0, 0),
        ]);
        return syncDb.transaction(work);
      },
    };
    expect(await extendWalletGaps(meanwhile, REGTEST)).toBe(1);
    expect([await last(mine), await last(theirs)]).toEqual([XPUB_GAP_LIMIT, XPUB_GAP_LIMIT]);
    expect(await marks()).toEqual([key.address(0, 0)]);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
    expect(await marks()).toEqual([]);
  });
});
