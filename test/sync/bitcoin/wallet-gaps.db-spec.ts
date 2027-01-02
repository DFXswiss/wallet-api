import { DataSource } from 'typeorm';
import { BITCOIN_NETWORKS } from '../../../src/bitcoin/bitcoin-network';
import {
  MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
  WAITING_REQUESTS_WINDOW_HOURS,
} from '../../../src/bitcoin/bitcoin-limits';
import { LOCK_ACCOUNT_REQUESTS } from '../../../src/bitcoin/chain/address-request';
import {
  ChainStore,
  WAITING_REQUESTS,
  WAITING_REQUESTS_OF_ALL,
  requestWatchedAddresses,
} from '../../../src/bitcoin/chain/chain.store';
import { descriptorAccountKey, parseWalletDescriptor } from '../../../src/bitcoin/chain/wallet-descriptor';
import { XPUB_GAP_LIMIT, fillXpubGap, topUpXpubWallet } from '../../../src/bitcoin/chain/xpub-wallet';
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
      'btc_wallet_descriptor',
      'account_key_address',
      'account_gap_work',
      'address_request_work',
    ]) {
      await owner.query(`DELETE FROM "${table}"`);
    }
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  /**
   * Adds an `xpub` wallet of the account with the first addresses of its key, in one transaction as wallet-api does;
   * `between` runs after the top-up measured the gap and before it locks an address, `ending` after everything but the commit.
   */
  const add = (
    account = ACCOUNT,
    between?: () => Promise<void>,
    ending?: () => Promise<void>,
    of = key,
  ): Promise<string> =>
    api.transaction(async (tx) => {
      const [{ id }] = await tx.query(
        `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
         VALUES ($1, 'xpub', $2, $3, $4) RETURNING "id"`,
        [account, REGTEST, of.descriptor, descriptorAccountKey(parseWalletDescriptor(of.descriptor, network))],
      );
      const query = async (sql: string, params?: unknown[]) => {
        if (sql === LOCK_ACCOUNT_REQUESTS) {
          await between?.();
        }
        return tx.query(sql, params);
      };
      await topUpXpubWallet({ query } as never, account, id, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      await ending?.();
      return id;
    });

  /** A wallet of {@link add} the job has looked at once, as its insert asks for. */
  const wallet = async (account = ACCOUNT): Promise<string> => {
    const id = await add(account);
    await extendWalletGaps(syncDb, REGTEST);
    return id;
  };

  /** An address wallet of the account that holds the address, and its request. */
  const holder = async (...addresses: string[]): Promise<string> => {
    const [{ id }] = await owner.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2) RETURNING "id"`,
      [ACCOUNT, REGTEST],
    );
    await owner.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       SELECT $1, $2, $3, a, 'wpkh' FROM unnest($4::text[]) a`,
      [id, ACCOUNT, REGTEST, addresses],
    );
    await ask(...addresses);
    return id;
  };

  /** The account asks for the addresses, as `POST account` does. */
  const ask = (...addresses: string[]) =>
    new ChainStore(api).requestAddresses(REGTEST, ACCOUNT, addresses, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);

  /** A sync of the address that finds its first transaction. */
  const pay = (address: string, db = syncDb) => {
    const txid = Buffer.from(address).toString('hex').slice(-64).padStart(64, '0');
    const block = { blockHeight: 100, blockTime: new Date(0) };
    return new BitcoinStore(db, REGTEST).saveAddressSync({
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

  /** A sync of the address that finds no transaction any more. */
  const drop = (address: string) =>
    new BitcoinStore(syncDb, REGTEST).saveAddressSync({
      address,
      electrumStatus: null,
      tipHeight: 105,
      confirmedBalance: 0n,
      unconfirmedBalance: 0n,
      transactions: [],
      addressTransactions: [],
      utxos: [],
    });

  const refuse = (address: string) => new BitcoinStore(syncDb, REGTEST).markHistoryTooLong(address);

  /** A registered descriptor of the account; answers how the sync service links an address to it. */
  const descriptor = async (account = ACCOUNT, db = syncDb) => {
    const [{ id: descriptorId }] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key")
       VALUES ($1, $2, 'tr(another)', $3) RETURNING "id"`,
      [REGTEST, account, 'cd'.repeat(65)],
    );
    return (address: string, index: number) =>
      new BitcoinStore(db, REGTEST).addDerived(
        descriptorId,
        [{ address, scripthash: address, walletAccountId: account, descriptorId, chain: 0, index }],
        [index + 1, 0],
      );
  };

  /** The database of the sync service, whose next transaction runs `before` between its last statement and its commit. */
  const holding = (before: () => Promise<void>): SyncDatabase => {
    let next: typeof before | undefined = before;
    return {
      query: syncDb.query.bind(syncDb),
      transaction: (work: (tx: never) => Promise<unknown>) =>
        syncDb.transaction(async (tx) => {
          const result = await work(tx as never);
          const now = next;
          next = undefined;
          await now?.();
          return result;
        }),
    } as unknown as SyncDatabase;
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

  it('keeps the newest request of an address for every writer of a request: wallet-api, an earlier image, the job', async () => {
    /**
     * The waiting requests by their definition and as the count of wallet-api reads them, the addresses whose column is not
     * the newest request they have, and all requests.
     */
    const waiting = async () => {
      const [row] = await owner.query(
        `SELECT (SELECT count(*)::int FROM (${WAITING_REQUESTS}) d) AS "defined",
                (SELECT count(*)::int FROM (${WAITING_REQUESTS_OF_ALL}) c) AS "counted",
                (SELECT count(*)::int FROM "btc_watched_address" w
                 WHERE w."newest_request_at" IS DISTINCT FROM (
                   SELECT max(r."first_requested_at") FROM "btc_address_request" r
                   WHERE r."blockchain" = w."blockchain" AND r."address" = w."address")) AS "stale",
                (SELECT count(*)::int FROM "btc_address_request") AS "requests"
         WHERE $2::int = 0`,
        [REGTEST, 0, WAITING_REQUESTS_WINDOW_HOURS],
      );
      return row;
    };
    // wallet-api, as role wallet_api: the first addresses of a new wallet, none synced yet.
    const id = await wallet();
    const first = 2 * XPUB_GAP_LIMIT;
    expect(await waiting()).toEqual({ defined: first, counted: first, stale: 0, requests: first });
    // The sync service, as role wallet_sync: a sync ends the wait of an address, and the job records the requests of the
    // addresses behind it. They wait like those of wallet-api, and wallet-api counts them.
    await pay(key.address(0, 5));
    expect(await waiting()).toEqual({ defined: first - 1, counted: first - 1, stale: 0, requests: first });
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
    expect(await last(id)).toBe(5 + XPUB_GAP_LIMIT);
    expect(await waiting()).toEqual({ defined: first + 5, counted: first + 5, stale: 0, requests: first + 6 });
    // An earlier image of wallet-api beside the new one: its statements name no column of this count.
    await api.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "first_requested_at",
           "last_requested_at")
         SELECT $1, address, $2, now(), now() FROM unnest($3::text[]) AS address ORDER BY address
         ON CONFLICT ("blockchain", "address") DO UPDATE
           SET "last_requested_at" = GREATEST("btc_watched_address"."last_requested_at", now())`,
        [REGTEST, OTHER, ['earlier-image', key.address(0, 5)]],
      );
      await tx.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
           "last_requested_at")
         SELECT $1, $2, a."address", now(), now() FROM unnest($3::text[]) AS a("address") ORDER BY a."address"`,
        [REGTEST, OTHER, ['earlier-image', key.address(0, 5)]],
      );
    });
    expect(await waiting()).toEqual({ defined: first + 7, counted: first + 7, stale: 0, requests: first + 8 });
    // The triggers run with the rights of the writer: wallet-api still cannot write what a sync writes.
    await expect(api.query(`UPDATE "btc_watched_address" SET "synced_at" = now()`)).rejects.toThrow(
      'permission denied',
    );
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
    const id = await add(ACCOUNT, () => pay(address));
    // The gap was measured before the sync, and no sync comes after it: the sync marked the address, and the second look of
    // the top-up left work for the account. The mark of the wallet itself goes with its extension.
    expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(2);
    expect(await last(id)).toBe(7 + XPUB_GAP_LIMIT);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
  });

  describe('of a new wallet whose addresses another wallet holds and an earlier one gave their key', () => {
    const used = key.address(0, XPUB_GAP_LIMIT - 1);
    const all = [0, 1].flatMap((chain) =>
      Array.from({ length: XPUB_GAP_LIMIT }, (_v, index) => key.address(chain as 0 | 1, index)),
    );

    /** Nothing is left to ask for about these addresses, so the top-up of the new wallet locks none of their rows. */
    const keyed = async (held: string[]): Promise<void> => {
      await holder(...held);
      const theirs = await wallet(OTHER);
      await owner.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [theirs]);
      await extendWalletGaps(syncDb, REGTEST);
      const rows = await owner.query(
        `SELECT 1 FROM "btc_watched_address" WHERE "address" = ANY($1::text[]) AND "key_id" IS NOT NULL`,
        [held],
      );
      expect(rows).toHaveLength(held.length);
    };

    const cases: [string, string[]][] = [
      ['one of them', [used]],
      ['all of them', all],
    ];

    it.each(cases)('goes on when a first payment is committed before the wallet is: %s', async (_how, held) => {
      await keyed(held);
      // The job may have followed the mark of the sync by then: it finds no wallet yet.
      const id = await add(ACCOUNT, undefined, async () => {
        await pay(used);
        await extendWalletGaps(syncDb, REGTEST);
        expect(await marks()).toEqual([]);
      });
      expect(await last(id)).toBe(held.length === 1 ? XPUB_GAP_LIMIT - 2 : null);
      // No read of the wallet and no further sync.
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(2 * XPUB_GAP_LIMIT - 1);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    it.each(cases)('goes on when the wallet comes before a first payment is committed: %s', async (_how, held) => {
      await keyed(held);
      let id = '';
      // The sync has looked who sees the address; the job is done with the new wallet before it commits.
      const paying = holding(async () => {
        id = await wallet();
      });
      await pay(used, paying);
      expect(await marks()).toEqual([used]);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(2 * XPUB_GAP_LIMIT - 1);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });
  });

  it.each([
    ['its long history', refuse],
    [
      'a history lookup that timed out',
      (address: string) => new BitcoinStore(syncDb, REGTEST).refuseAfterHistoryTimeout(address),
    ],
  ])('goes on behind an address an address wallet holds that is synced again after %s', async (_why, lose) => {
    const address = key.address(0, XPUB_GAP_LIMIT - 1);
    await holder(address);
    await pay(address);
    await lose(address);
    const id = await wallet();
    expect(await last(id)).toBe(XPUB_GAP_LIMIT - 2);
    expect(await marks()).toEqual([]);
    // Another account registers a descriptor of the key, which has the address synced again.
    const link = await descriptor(OTHER);
    await link(address, XPUB_GAP_LIMIT - 1);
    await pay(address);
    expect(await marks()).toEqual([address]);
    // The mark, and the work the descriptor left for its own account, which has no wallet.
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(2);
    expect(await last(id)).toBe(2 * XPUB_GAP_LIMIT - 1);
    expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
  });

  /** The proof of the key of the wallet, as far as the count of the cap sees it. */
  const bind = (id: string) =>
    api.query(
      `INSERT INTO "account_wallet_binding" ("wallet_id", "wallet_account_id", "blockchain", "key_id")
       VALUES ($1, $2, $3, gen_random_uuid())`,
      [id, ACCOUNT, REGTEST],
    );

  it('has work for the account with every statement that can lower the count of its cap, whoever runs it', async () => {
    const id = await add();
    await bind(id);
    const strange = await holder('held');
    const link = await descriptor();
    await link('derived', 0);
    const [{ id: descriptorId }] = await owner.query(`SELECT "id" FROM "btc_wallet_descriptor"`);
    await ask('asked', 'watched');
    await owner.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id") VALUES ($1, 'derived', $2)`,
      [REGTEST, OTHER],
    );
    const worked = async (sql: string, params: unknown[]): Promise<string[]> => {
      await owner.query(`DELETE FROM "account_gap_work"`);
      await owner.query(sql, params);
      const rows = await owner.query(`SELECT "wallet_account_id" AS "account" FROM "account_gap_work"`);
      return rows.map((row: { account: string }) => row.account);
    };
    const inWallet = `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address",
      "script_type") VALUES ($1, $2, $3, $4, 'wpkh')`;
    const statements: [string, string, unknown[]][] = [
      ['a request goes', `DELETE FROM "btc_address_request" WHERE "address" = 'watched'`, []],
      ['a bound wallet takes an address', inWallet, [id, ACCOUNT, REGTEST, 'asked']],
      ['a binding is written', `UPDATE "account_wallet_binding" SET "bound_at" = now() WHERE "wallet_id" = $1`, [id]],
      [
        'a descriptor derives a new address',
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id") VALUES ($1, 'new', $2)`,
        [REGTEST, descriptorId],
      ],
      [
        'a descriptor takes an address over',
        `UPDATE "btc_watched_address" SET "descriptor_id" = $1 WHERE "address" = 'watched'`,
        [descriptorId],
      ],
      [
        'the owner of a derived address changes',
        `UPDATE "btc_address_owner" SET "wallet_account_id" = $1 WHERE "address" = 'derived'`,
        [ACCOUNT],
      ],
      ['the owner of a derived address goes', `DELETE FROM "btc_address_owner" WHERE "address" = 'derived'`, []],
      ['a wallet goes', `DELETE FROM "account_wallet" WHERE "id" = $1`, [strange]],
    ];
    for (const [change, sql, params] of statements) {
      expect([change, await worked(sql, params)]).toEqual([change, [ACCOUNT]]);
    }
    // An address of a wallet that is not bound counts as before, and so does one that a descriptor keeps.
    const other = await holder('more');
    expect(await worked(inWallet, [other, ACCOUNT, REGTEST, 'another'])).toEqual([]);
    expect(
      await worked(`UPDATE "btc_watched_address" SET "descriptor_id" = $1 WHERE "address" = 'watched'`, [descriptorId]),
    ).toEqual([]);
  });

  describe('at the cap of requested addresses', () => {
    const DAY = 24 * 60 * 60 * 1_000;
    const others = MAX_REQUESTED_ADDRESSES_PER_ACCOUNT - 2 * XPUB_GAP_LIMIT;

    /**
     * A wallet the cap stops: its account asked for as many used addresses (`x1`, `x2`, ...) as the cap leaves, and the
     * gap moves by one. With `held` an address wallet of the account, answered as well, holds them.
     */
    const stopped = async (held = false): Promise<{ id: string; address?: string; planned: number | null }> => {
      const id = await wallet();
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address") SELECT $1, 'x' || i FROM generate_series(1, $2::int) i`,
        [REGTEST, others],
      );
      await owner.query(
        `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height")
         SELECT $1, 'x' || i, repeat('0', 64), 1, 0, 100 FROM generate_series(1, $2::int) i`,
        [REGTEST, others],
      );
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'x' || i FROM generate_series(1, $3::int) i`,
        [REGTEST, ACCOUNT, others],
      );
      let address: string | undefined;
      if (held) {
        [{ id: address }] = await owner.query(
          `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2)
           RETURNING "id"`,
          [ACCOUNT, REGTEST],
        );
        await owner.query(
          `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
           SELECT $1, $2, $3, 'x' || i, 'wpkh' FROM generate_series(1, $4::int) i`,
          [address, ACCOUNT, REGTEST, others],
        );
      }
      await pay(key.address(0, 0));
      let planned: number | null = null;
      expect(await extendWalletGaps(syncDb, REGTEST, undefined, (ms) => (planned = ms))).toBe(1);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
      expect(await marks()).toEqual([]);
      // Nothing to do until then.
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      return { id, address, planned };
    };

    /** The requests of the other addresses were last made that many days ago. */
    const age = (days: number) =>
      owner.query(
        `UPDATE "btc_address_request" SET "first_requested_at" = now() - make_interval(days => $1::int),
           "last_requested_at" = now() - make_interval(days => $1::int) WHERE "address" LIKE 'x%'`,
        [days],
      );

    /** `left`: the accounts for which the extension itself leaves work, which the next run ends. */
    const goesOn = async (id: string, left = 0): Promise<void> => {
      let planned: number | null = 0;
      expect(await extendWalletGaps(syncDb, REGTEST, undefined, (ms) => (planned = ms))).toBe(1);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT);
      expect(planned).toBeNull();
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(left);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    };

    it('leaves the wallet as it is and goes on when requests leave the count, though their rows stay', async () => {
      const { id, planned } = await stopped();
      expect(planned).toBeGreaterThan(30 * DAY - 60_000);
      expect(planned).toBeLessThanOrEqual(30 * DAY);
      // 30 days later. The requests of used addresses are deleted only after 180.
      await age(30);
      await owner.query(`UPDATE "account_wallet" SET "extend_at" = "extend_at" - interval '30 days'`);
      await new BitcoinStore(syncDb, REGTEST).expireRequested(30, 180);
      expect(await owner.query(`SELECT 1 FROM "btc_address_request" WHERE "address" LIKE 'x%'`)).toHaveLength(others);
      await goesOn(id);
    });

    it('keeps the planned time when a renewal that began first gets the lock last', async () => {
      const { id } = await stopped();
      // One request is the first to leave the count: renewed by two transactions, the one that began first ends last.
      const renewed = `UPDATE "btc_address_request" SET "last_requested_at" = now() + interval '1 day' WHERE "address" LIKE 'x%'`;
      await owner.query(`${renewed} AND "address" <> 'x1'`);
      const time = async (table: string): Promise<string> =>
        (await owner.query(`SELECT "last_requested_at"::text AS "at" FROM "${table}" WHERE "address" = 'x1'`))[0].at;
      const tables = ['btc_address_request', 'btc_watched_address'];
      let later: string[] = [];
      let began = '';
      await api.transaction(async (early) => {
        // The time of the transaction: everything below happens after it.
        [{ began }] = await early.query(`SELECT now()::text AS "began"`);
        await ask('x1');
        later = await Promise.all(tables.map(time));
        // The wallet is stopped again, until this request leaves the count.
        await owner.query(`SELECT "wallet_view_extend"($1, $2)`, [ACCOUNT, REGTEST]);
        expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
        await requestWatchedAddresses(early, REGTEST, ACCOUNT, ['x1'], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      });
      expect(await Promise.all(tables.map(time))).toEqual(later);
      const [state] = await owner.query(
        `SELECT $2::timestamptz > $3::timestamptz AS "ordered", r."last_requested_at" + interval '30 days' = a."extend_at" AS "planned"
         FROM "account_wallet" a, "btc_address_request" r WHERE a."id" = $1 AND r."address" = 'x1'`,
        [id, later[0], began],
      );
      expect(state).toEqual({ ordered: true, planned: true });
      // A later renewal moves it on.
      await ask('x1');
      const [{ on }] = await owner.query(
        `SELECT "last_requested_at" > $1::timestamptz AS "on" FROM "btc_address_request" WHERE "address" = 'x1'`,
        [later[0]],
      );
      expect(on).toBe(true);
    });

    it('goes on with the removal of a wallet whose requests count no more', async () => {
      const { id, address, planned } = await stopped(true);
      // No time brings room: the addresses of a wallet count while it holds them.
      expect(planned).toBeNull();
      await age(31);
      await owner.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [address]);
      await goesOn(id);
    });

    it('goes on with the proof of the key', async () => {
      const { id } = await stopped(true);
      await bind(id);
      // The address the bound wallet took may make room for another wallet of the account.
      await goesOn(id, 1);
    });

    it('goes on when a descriptor of the account takes a requested address over', async () => {
      const { id } = await stopped();
      const link = await descriptor();
      // Neither counted nor missing in the gap: the job looks once, and nothing fits.
      await link('never asked for', 0);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      await link('x1', 1);
      await goesOn(id);
    });

    it('goes on when a descriptor of the account derives the missing address, which nobody asked for', async () => {
      const { id } = await stopped();
      const link = await descriptor();
      await link(key.address(0, XPUB_GAP_LIMIT), 0);
      await goesOn(id);
    });

    describe('that a bound wallet of the account makes room under', () => {
      const boundKey = testAccount(Buffer.alloc(32, 0x62));

      /**
       * Two wallets of the account, the second bound, and as many recent requests as the cap allows, one of them of the
       * next address of the bound wallet; the first wallet has a payment and is stopped.
       */
      const beside = async (): Promise<{ waiting: string; bound: string }> => {
        const waiting = await wallet();
        const bound = await add(ACCOUNT, undefined, undefined, boundKey);
        await bind(bound);
        await ask(boundKey.address(0, XPUB_GAP_LIMIT));
        await asked(others - 1);
        await extendWalletGaps(syncDb, REGTEST);
        await pay(key.address(0, 0));
        expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
        expect(await last(waiting)).toBe(XPUB_GAP_LIMIT - 1);
        expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
        await pay(boundKey.address(0, 0));
        return { waiting, bound };
      };

      it.each([
        ['before', true],
        ['after', false],
      ])('goes on when the job looks at it %s the bound wallet takes a requested address', async (_when, first) => {
        const { waiting, bound } = await beside();
        const ordered = {
          query: async (sql: string, params?: readonly unknown[]) => {
            const rows = await syncDb.query<{ id: string }>(sql, params);
            const both = [waiting, bound].every((id) => rows.some((row) => row.id === id));
            return both ? rows.sort((a) => ((a.id === waiting) === first ? -1 : 1)) : rows;
          },
          transaction: syncDb.transaction.bind(syncDb),
        } as unknown as Parameters<typeof extendWalletGaps>[0];
        // The mark of the payment, and the work the bound wallet left with the address, in one run.
        expect(await extendWalletGaps(ordered, REGTEST)).toBe(2);
        expect([await last(bound), await last(waiting)]).toEqual([XPUB_GAP_LIMIT, XPUB_GAP_LIMIT]);
        expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      });

      it('goes on when a request of wallet-api has the bound wallet take the requested address', async () => {
        const { waiting, bound } = await beside();
        await fillXpubGap(api, ACCOUNT, bound, MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
        expect([await last(bound), await last(waiting)]).toEqual([XPUB_GAP_LIMIT, XPUB_GAP_LIMIT - 1]);
        // No mark of the payment any more: the work of the request alone has the job go on.
        await owner.query(`UPDATE "btc_watched_address" SET "gaps_left" = NULL`);
        await goesOn(waiting);
      });
    });

    it.each([
      ['dropped', drop, false],
      ['refused for its long history', refuse, false],
      ['dropped, of an address wallet', drop, true],
      ['refused for its long history, of an address wallet', refuse, true],
    ])('goes on when the gap shrinks and fits: the last used address %s', async (_how, lose, held) => {
      const address = key.address(0, XPUB_GAP_LIMIT - 1);
      if (held) {
        await holder(address);
      }
      const id = await wallet();
      const before = await last(id);
      // One request is free under the cap.
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'x' || i FROM generate_series(1, $3::int) i`,
        [REGTEST, ACCOUNT, others - 1],
      );
      await pay(address);
      await pay(key.address(0, 0));
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(2);
      expect(await last(id)).toBe(before);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      await lose(address);
      expect(await marks()).toEqual([address]);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    const end = 2 * XPUB_GAP_LIMIT - 1;

    /** A wallet the cap stops because of the used address 0/39, which `before` makes the account see without a key. */
    const counted = async (before: (address: string) => Promise<unknown>): Promise<{ id: string; address: string }> => {
      const id = await wallet();
      const address = key.address(0, end);
      await before(address);
      // 19 or 20 requests are free: enough for the gap behind the wallet's last address, not for the one behind this one.
      await owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'x' || i FROM generate_series(1, $3::int) i`,
        [REGTEST, ACCOUNT, others - XPUB_GAP_LIMIT],
      );
      await pay(address);
      await pay(key.address(0, XPUB_GAP_LIMIT - 1));
      await extendWalletGaps(syncDb, REGTEST);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
      expect(await marks()).toEqual([]);
      const row = await owner.query(`SELECT "key_id" FROM "btc_watched_address" WHERE "address" = $1`, [address]);
      expect(row).toEqual([{ key_id: null }]);
      return { id, address };
    };

    it.each<[string, (address: string) => Promise<unknown>, number]>([
      ['held in an address wallet', holder, end - 1],
      ['only asked for', ask, end],
      [
        'of an own descriptor',
        async (address) => {
          const link = await descriptor();
          await link(address, end);
        },
        end,
      ],
    ])('goes on when a used address without a key loses its transactions: one %s', async (_how, before, lastIndex) => {
      const { id, address } = await counted(before);
      await drop(address);
      expect(await marks()).toEqual([address]);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(lastIndex);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    it.each([
      ['with its watch row', false],
      ['while another account keeps it watched', true],
    ])('goes on when the account forgets a used address it only asked for, %s', async (_how, kept) => {
      const { id, address } = await counted(ask);
      // 181 days later nobody but the other account asked for it again.
      for (const table of ['btc_address_request', 'btc_watched_address']) {
        await owner.query(
          `UPDATE "${table}" SET "first_requested_at" = now() - interval '181 days',
             "last_requested_at" = now() - interval '181 days' WHERE "address" = $1`,
          [address],
        );
      }
      if (kept) {
        await new ChainStore(api).requestAddresses(REGTEST, OTHER, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      }
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      await new BitcoinStore(syncDb, REGTEST).expireRequested(30, 180);
      const count = async (table: string): Promise<number> =>
        (await owner.query(`SELECT 1 FROM "${table}" WHERE "address" = $1`, [address])).length;
      // The request of the other account stays, and with it the watch row.
      expect([await count('btc_address_request'), await count('btc_watched_address')]).toEqual(kept ? [1, 1] : [0, 0]);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(end);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    it.each([
      ['lost its transactions, with its watch row', drop, false],
      ['lost its transactions, while another account keeps it watched', drop, true],
      ['was refused for its long history, with its watch row', refuse, false],
      ['was refused for its long history, while another account keeps it watched', refuse, true],
    ])('goes on when an address expires before the job followed that it %s', async (_how, lose, kept) => {
      const { id, address } = await counted(ask);
      for (const table of ['btc_address_request', 'btc_watched_address']) {
        await owner.query(
          `UPDATE "${table}" SET "first_requested_at" = now() - interval '31 days',
             "last_requested_at" = now() - interval '31 days' WHERE "address" = $1`,
          [address],
        );
      }
      if (kept) {
        await new ChainStore(api).requestAddresses(REGTEST, OTHER, [address], MAX_REQUESTED_ADDRESSES_PER_ACCOUNT);
      }
      await lose(address);
      expect(await marks()).toEqual([address]);
      // Without a transaction the address is due after 30 days, and the job has not run yet.
      await new BitcoinStore(syncDb, REGTEST).expireRequested(30, 180);
      const mine = await owner.query(
        `SELECT 1 FROM "btc_address_request" WHERE "wallet_account_id" = $1 AND "address" = $2`,
        [ACCOUNT, address],
      );
      expect(mine).toEqual([]);
      expect(await marks()).toEqual(kept ? [address] : []);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(kept ? 2 : 1);
      expect(await last(id)).toBe(end);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    it('goes on when an expired request of a used address starts again, also while the server cannot read it', async () => {
      const { id, address } = await counted(ask);
      // 181 days later the account asks again, before the expiry deleted its request.
      await owner.query(
        `UPDATE "btc_address_request" SET "first_requested_at" = now() - interval '181 days',
           "last_requested_at" = now() - interval '181 days' WHERE "address" = $1`,
        [address],
      );
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      await ask(address);
      // The read it asks for fails, so nothing marks the address, and the account does not see it.
      await new BitcoinStore(syncDb, REGTEST).markAddressError(address, new Error('no answer'));
      const [{ seen }] = await owner.query(
        `SELECT w."synced_at" >= r."first_requested_at" AS "seen" FROM "btc_address_request" r
         JOIN "btc_watched_address" w ON w."blockchain" = r."blockchain" AND w."address" = r."address"
         WHERE r."address" = $1`,
        [address],
      );
      expect(seen).toBe(false);
      expect(await marks()).toEqual([]);
      // The work of the request stands all the same: without this address the gap fits.
      expect(await owner.query(`SELECT "wallet_account_id" AS "account" FROM "account_gap_work"`)).toEqual([
        { account: ACCOUNT },
      ]);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(end);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    /** As many recent requests of the account for other addresses. */
    const asked = (count: number) =>
      owner.query(
        `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address")
         SELECT $1, $2, 'x' || i FROM generate_series(1, $3::int) i`,
        [REGTEST, ACCOUNT, count],
      );

    it('goes on when a descriptor takes an address over while the wallet is registered and stopped', async () => {
      await asked(others);
      let id = '';
      // The takeover has done everything but its commit: it saw no wallet, and nobody sees the room it makes.
      const db = holding(async () => {
        id = await wallet();
        await pay(key.address(0, 0));
        await extendWalletGaps(syncDb, REGTEST);
        expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
        expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      });
      const link = await descriptor(ACCOUNT, db);
      await link('x1', 0);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
      await goesOn(id);
    });

    /** Deletes the watch row, and runs `beside` before the commit. */
    type Deletion = (beside: () => Promise<void>) => Promise<unknown>;

    it.each<[string, boolean, Deletion]>([
      ['expires', false, (beside) => new BitcoinStore(holding(beside), REGTEST).expireRequested(30, 180)],
      [
        'goes with the descriptor of a deleted seed',
        true,
        (beside) =>
          owner.transaction(async (tx) => {
            await tx.query(`DELETE FROM "btc_wallet_descriptor" WHERE "wallet_account_id" = $1`, [OTHER]);
            await beside();
          }),
      ],
    ])('goes on when a used watch row %s while the wallet is registered and stopped', async (_how, seed, remove) => {
      const address = key.address(0, end);
      await ask(address);
      if (seed) {
        const link = await descriptor(OTHER);
        await link(address, end);
      }
      await pay(address);
      for (const table of ['btc_address_request', 'btc_watched_address']) {
        await owner.query(
          `UPDATE "${table}" SET "first_requested_at" = now() - interval '181 days',
             "last_requested_at" = now() - interval '181 days' WHERE "address" = $1`,
          [address],
        );
      }
      await asked(others - XPUB_GAP_LIMIT);
      await extendWalletGaps(syncDb, REGTEST);
      let id = '';
      await remove(async () => {
        id = await wallet();
        await pay(key.address(0, XPUB_GAP_LIMIT - 1));
        await extendWalletGaps(syncDb, REGTEST);
        // The address still counts as used, and the 40 behind the wallet's last one do not fit.
        expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
        expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
      });
      expect(await owner.query(`SELECT 1 FROM "btc_watched_address" WHERE "address" = $1`, [address])).toEqual([]);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await last(id)).toBe(end);
      // The request the seed left had expired, and the extension started it again: one more look, which ends there.
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(seed ? 1 : 0);
      expect(await last(id)).toBe(end);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });

    it('keeps the work of an account whose wallet fails, and what is added while the cap stops it', async () => {
      const { id } = await stopped(true);
      const mark = () => owner.query(`SELECT "wallet_view_extend"($1, $2)`, [ACCOUNT, REGTEST]);
      const work = async (): Promise<number> => (await owner.query(`SELECT 1 FROM "account_gap_work"`)).length;
      await mark();
      const failing: Parameters<typeof extendWalletGaps>[0] = {
        query: syncDb.query.bind(syncDb) as never,
        transaction: () => Promise.reject(new Error('no connection')),
      };
      await expect(extendWalletGaps(failing, REGTEST)).rejects.toThrow('1 wallets of BitcoinRegtest not extended');
      expect(await work()).toBe(1);
      const meanwhile: Parameters<typeof extendWalletGaps>[0] = {
        query: syncDb.query.bind(syncDb) as never,
        transaction: (work) =>
          syncDb.transaction((tx) =>
            work({
              query: async (sql, params) => {
                const rows = await tx.query(sql, params);
                if (sql.includes('min(r."last_requested_at")')) {
                  await mark();
                }
                return rows as never;
              },
            }),
          ),
      };
      expect(await extendWalletGaps(meanwhile, REGTEST)).toBe(1);
      // The row of the first change is gone, the one written during the run is not.
      expect(await work()).toBe(1);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(1);
      expect(await work()).toBe(0);
      expect(await last(id)).toBe(XPUB_GAP_LIMIT - 1);
      expect(await extendWalletGaps(syncDb, REGTEST)).toBe(0);
    });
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
