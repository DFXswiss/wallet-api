import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { ReloadStore } from '../../../src/deuro-frankencoin/reload.store';
import { EvmAddressRequests } from '../../../src/evm/evm-address-requests';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  ACCOUNT_STATE_FUNCTION,
  DEURO_FRANKENCOIN_ACCOUNT_TABLES,
  DeuroFrankencoinAccount1799561200000,
} from '../../../src/migrations/1799561200000-DeuroFrankencoinAccount';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import {
  AccountState,
  CLOSED_PAGE,
  DeuroFrankencoinAccountsStore,
  SavingsAccount,
} from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import {
  DeuroFrankencoinAccountsJob,
  DeuroFrankencoinReloadsJob,
} from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { lockHead } from '../../../src/sync/evm/evm-ledger-store';
import type { EvmBlock } from '../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { startSimulator } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import { databaseStores, insertRegistry, nativeAsset } from './support/accounts.fixtures';

const UNLIMITED = 1n << 255n;
const LARGEST = 2n ** 256n - 1n;
const addressOf = (index: number): Hex => `0x${index.toString(16).padStart(40, '0')}`;
const hashOf = (value: number): Hex => `0x${value.toString(16).padStart(64, '0')}`;
const [A, B] = [addressOf(1), addressOf(2)];

/** A block of `ageMs` ago. */
const blockAt = (height: number, ageMs = 0): EvmBlock => ({
  height,
  hash: hashOf(height),
  time: new Date(Math.floor((Date.now() - ageMs) / 1000) * 1000),
});
const HELD_SINCE = Math.floor(Date.now() / 1000) - 1_000_000;

const NO_V2: SavingsAccount = {
  version: 'v2',
  saved: 0n,
  ticks: 0n,
  accruedInterest: 0n,
  claimableInterest: 0n,
  nonCompounding: false,
};
const NO_V3: SavingsAccount = { ...NO_V2, version: 'v3' };
const V2: SavingsAccount = { ...NO_V2, saved: 100n, ticks: 7n, accruedInterest: 3n };
const V3: SavingsAccount = { ...V2, version: 'v3', claimableInterest: 5n, nonCompounding: true };

/** The state of an address without a position at a block; it holds its FPS since the same moment at every block. */
const stateOf = (address: Hex, block: EvmBlock, changes: Partial<AccountState> = {}): AccountState => ({
  address,
  zchfAllowance: UNLIMITED,
  fpsAllowance: 0n,
  deuroAllowance: 0n,
  canRedeem: false,
  holdingDuration: BigInt(block.time.getTime() / 1000 - HELD_SINCE),
  savings: [NO_V2, NO_V3],
  ...changes,
});

describe('the state per address of dEUROFrankencoin', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let store: DeuroFrankencoinAccountsStore;

  beforeAll(async () => {
    source = await freshSchema();
    await insertRegistry(source, 'Ethereum');
    db = syncDatabase();
    store = new DeuroFrankencoinAccountsStore(db);
  });

  beforeEach(async () => {
    await source.query(
      `TRUNCATE "deuro_savings_account", "deuro_frankencoin_account", "evm_balance", "evm_transfer", "evm_address",
         "evm_chain_head", "evm_block"`,
    );
    await source.query('DELETE FROM "wallet_account"');
  });

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  /** An account of this kind with the address, whose wallet was open so many minutes ago. */
  async function account(address: Hex | null, protection: 'prf' | 'password' = 'prf', minutes = 0): Promise<string> {
    const id = randomUUID();
    await source.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, $2)`, [id, protection]);
    if (address !== null) {
      await source.query(
        `INSERT INTO "evm_account_address" ("wallet_account_id", "address", "last_requested_at")
         VALUES ($1, $2, now() - make_interval(mins => $3))`,
        [id, address, minutes],
      );
    }
    return id;
  }

  /** Makes the block one of the chain the head job knows. */
  const checkpoint = ({ height, hash }: EvmBlock) =>
    source.query(
      `INSERT INTO "evm_block" ("network_id", "height", "hash") VALUES ('Ethereum', $1, $2)
       ON CONFLICT ("network_id", "height") DO UPDATE SET "hash" = EXCLUDED."hash"`,
      [height, hash],
    );

  async function save(address: Hex, block: EvmBlock, changes?: Partial<AccountState>): Promise<Hex[] | null> {
    await checkpoint(block);
    return store.save(block, [stateOf(address, block, changes)]);
  }

  /** The balances of the address were read at this height. */
  async function balanceAt(address: Hex, height: number): Promise<void> {
    await source.query(
      `INSERT INTO "evm_address" ("network_id", "address") VALUES ('Ethereum', $1) ON CONFLICT DO NOTHING`,
      [address],
    );
    await source.query(
      `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
       VALUES ('Ethereum', $1, $2, 1, $3)
       ON CONFLICT ("network_id", "address", "asset_id") DO UPDATE SET "height" = EXCLUDED."height"`,
      [address, nativeAsset('Ethereum'), height],
    );
  }
  const accounts = () => source.query(`SELECT * FROM "deuro_frankencoin_account" ORDER BY "address"`);
  const savings = () => source.query(`SELECT * FROM "deuro_savings_account" ORDER BY "address", "version"`);

  async function asRole(role: string, sql: string): Promise<string> {
    const runner = source.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL ROLE "${role}"`);
      await runner.query(sql);
      return 'ok';
    } catch (error) {
      return (error as Error).message;
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
  }

  describe('is stored', () => {
    it('with one row for an address without any position, and none of its savings', async () => {
      const block = blockAt(100);
      await save(A, block);
      expect(await accounts()).toEqual([
        {
          address: A,
          zchf_allowance: UNLIMITED.toString(),
          fps_allowance: '0',
          deuro_allowance: '0',
          can_redeem: false,
          holding_duration: String(block.time.getTime() / 1000 - HELD_SINCE),
          height: '100',
          block_hash: block.hash,
          block_time: block.time,
        },
      ]);
      expect(await savings()).toEqual([]);
    });

    it('with a row for each savings contract that holds something, amounts of any size included', async () => {
      const block = blockAt(100);
      const both = { zchfAllowance: LARGEST, savings: [{ ...V2, saved: 2n ** 192n - 1n }, V3] };
      await checkpoint(block);
      await store.save(block, [stateOf(B, block, { savings: [V2, NO_V3] }), stateOf(A, block, both)]);
      expect((await accounts()).map((row: { zchf_allowance: string }) => row.zchf_allowance)).toEqual([
        LARGEST.toString(),
        UNLIMITED.toString(),
      ]);
      const v2 = { ticks: '7', accrued_interest: '3', claimable_interest: '0', non_compounding: false };
      expect(await savings()).toEqual([
        { address: A, version: 'v2', saved: (2n ** 192n - 1n).toString(), ...v2 },
        { address: A, version: 'v3', saved: '100', ...v2, claimable_interest: '5', non_compounding: true },
        { address: B, version: 'v2', saved: '100', ...v2 },
      ]);
    });

    it.each<[string, Partial<SavingsAccount>]>([
      ['interest that is not settled', { accruedInterest: 1n }],
      ['interest set aside', { claimableInterest: 1n }],
      ['the choice to set interest aside', { nonCompounding: true }],
    ])('also when all that is left of a position is %s, and gone with it', async (_case, rest) => {
      await save(A, blockAt(100), { savings: [NO_V2, { ...NO_V3, ...rest }] });
      expect(await savings()).toHaveLength(1);
      await save(A, blockAt(101));
      expect(await savings()).toEqual([]);
      expect(await accounts()).toHaveLength(1);
    });

    it('as a whole for a newer block or the same height, and not at all for an older one', async () => {
      expect(await save(A, blockAt(100), { savings: [V2, NO_V3] })).toEqual([A]);
      await checkpoint(blockAt(99));
      const older = [stateOf(A, blockAt(99), { fpsAllowance: 9n, savings: [NO_V2, V3] }), stateOf(B, blockAt(99))];
      // It answers what it wrote, which is not all that was read.
      expect(await store.save(blockAt(99), older)).toEqual([B]);
      expect(await accounts()).toMatchObject([
        { address: A, height: '100', fps_allowance: '0' },
        { address: B, height: '99' },
      ]);
      expect(await savings()).toMatchObject([{ address: A, version: 'v2' }]);
      // Another block of the same height, after a reorg.
      const other = { ...blockAt(100), hash: hashOf(7) };
      await save(A, other, { fpsAllowance: 9n, savings: [NO_V2, V3] });
      expect((await accounts())[0]).toMatchObject({ height: '100', block_hash: hashOf(7), fps_allowance: '9' });
      expect(await savings()).toMatchObject([{ address: A, version: 'v3' }]);
    });

    it('not at all when a part of it is refused', async () => {
      await save(A, blockAt(100));
      const broken = { fpsAllowance: 9n, savings: [{ ...V2, claimableInterest: 1n }, NO_V3] };
      await expect(save(A, blockAt(101), broken)).rejects.toThrow('CHK_deuro_savings_account_v2');
      expect(await accounts()).toMatchObject([{ height: '100', fps_allowance: '0' }]);
      expect(await savings()).toEqual([]);
    });

    it('only at a block the head job knows, not at one a reorg replaced', async () => {
      const state = (block: EvmBlock) => [stateOf(A, block)];
      expect(await store.save(blockAt(100), state(blockAt(100)))).toBeNull();
      await checkpoint({ ...blockAt(100), hash: hashOf(7) });
      expect(await store.save(blockAt(100), state(blockAt(100)))).toBeNull();
      expect(await accounts()).toEqual([]);
    });

    it('either before a reorg takes it back or not at all, whichever comes first', async () => {
      const chain = new EvmStore(db);
      const orphan = blockAt(102);
      await chain.saveHead('Ethereum', 1n, blockAt(100), { forkHeight: null, anchor: null });
      await chain.saveHead('Ethereum', 1n, orphan, { forkHeight: null, anchor: null });
      const reorg = () =>
        chain.saveHead('Ethereum', 1n, { ...blockAt(101), hash: hashOf(7) }, { forkHeight: 100, anchor: null });
      // The write holds the checkpoint: the reorg waits for its end and then finds the row.
      const writer = source.createQueryRunner();
      await writer.startTransaction();
      let over = false;
      let reorganised: Promise<void>;
      try {
        expect(await lockHead(writer as unknown as Queryable, 'Ethereum', orphan)).toBe(true);
        reorganised = reorg().then(() => void (over = true));
        await pollUntil(async () => {
          const [{ waiting }] = await source.query(
            `SELECT count(*)::integer AS "waiting" FROM pg_locks WHERE NOT "granted"`,
          );
          return waiting > 0;
        });
        expect(over).toBe(false);
        // What a save writes at the orphaned block under this lock.
        await writer.query(
          `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
             "can_redeem", "holding_duration", "height", "block_hash", "block_time")
           VALUES ($1, 0, 0, 0, false, 0, $2, $3, $4)`,
          [A, orphan.height, orphan.hash, orphan.time],
        );
        await writer.commitTransaction();
      } finally {
        await writer.release();
      }
      await reorganised;
      expect(await accounts()).toMatchObject([{ address: A, height: '0' }]);
      // After the reorg the orphaned block is stored no more.
      expect(await store.save(orphan, [stateOf(B, orphan)])).toBeNull();
      expect(await accounts()).toHaveLength(1);
    });

    it('by the sync service, and only read by wallet-api', async () => {
      for (const table of DEURO_FRANKENCOIN_ACCOUNT_TABLES) {
        for (const [role, sql, answer] of [
          [SYNC_ROLE, `SELECT * FROM "${table}"`, 'ok'],
          [SYNC_ROLE, `DELETE FROM "${table}"`, 'ok'],
          [API_ROLE, `SELECT * FROM "${table}"`, 'ok'],
          [API_ROLE, `INSERT INTO "${table}" DEFAULT VALUES`, 'permission denied'],
          [API_ROLE, `UPDATE "${table}" SET "address" = ''`, 'permission denied'],
          [API_ROLE, `DELETE FROM "${table}"`, 'permission denied'],
        ]) {
          expect([sql, await asRole(role, sql)]).toEqual([sql, expect.stringContaining(answer)]);
        }
      }
      for (const role of [API_ROLE, SYNC_ROLE]) {
        expect(await asRole(role, `SELECT "${ACCOUNT_STATE_FUNCTION}"()`)).toContain('permission denied');
      }
    });
  });

  describe('is to be read', () => {
    it('of the open wallets that are not known at the head, each once, the longest unread first', async () => {
      const head = blockAt(100);
      const [recent, oldest, moved, known, newer, never, closed] = [1, 2, 3, 4, 5, 6, 7].map(addressOf);
      for (const address of [recent, oldest, moved, known, newer, never, never]) {
        await account(address, 'password', 14);
      }
      await account(closed, 'prf', 16);
      await save(recent, blockAt(99));
      await save(oldest, blockAt(90));
      await save(moved, { ...head, hash: hashOf(7) });
      await save(known, head);
      await save(newer, blockAt(101));
      const due = [never, oldest, recent, moved];
      expect(await store.openAddresses(head, { except: [], limit: 10 })).toEqual(due);
      expect(await store.openAddresses(head, { except: [], limit: 2 })).toEqual([never, oldest]);
      // Those of a set, as the job keeps them, are left out.
      expect(await store.openAddresses(head, { except: new Set([never, recent]), limit: 10 })).toEqual([oldest, moved]);
      expect(await store.openAddresses(head, { except: due, limit: 10 })).toEqual([]);
    });

    it('of every closed wallet once, and again when its balances were read anew', async () => {
      const [never, same, changed, open] = [1, 2, 3, 4].map(addressOf);
      for (const address of [never, same, changed]) {
        await account(address, 'prf', 1_000_000);
      }
      // One account with the address has its wallet open, so it is read with each head.
      await account(open, 'prf', 1_000_000);
      await account(open, 'password', 1);
      for (const [address, height] of [
        [same, 100],
        [changed, 101],
      ] as const) {
        await save(address, blockAt(100));
        await balanceAt(address, height);
      }
      // An address no account has any more is asked for no more.
      await save(addressOf(5), blockAt(1));
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [never, changed], next: '' });
      // A full batch goes on after its last address.
      expect(await store.closedAddresses('', 1)).toEqual({ addresses: [never], next: never });
      expect(await store.closedAddresses(never, 1)).toEqual({ addresses: [changed], next: changed });
      await save(changed, blockAt(101));
      expect(await store.closedAddresses(never, 1)).toEqual({ addresses: [], next: '' });
      expect(await store.closedAddresses(addressOf(9), 1)).toEqual({ addresses: [], next: '' });
    });

    it('of a closed wallet again whose state a reorg took back, also when the new chain is shorter', async () => {
      const chain = new EvmStore(db);
      const [below, above] = [addressOf(1), addressOf(2)];
      for (const address of [below, above]) {
        await account(address, 'prf', 1_000_000);
      }
      for (const height of [100, 105]) {
        await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
      }
      await save(below, blockAt(100), { savings: [V2, V3] });
      await save(above, blockAt(105), { fpsAllowance: 9n });
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });
      // A reorg of another network changes nothing here.
      await chain.saveHead('Base', 1n, blockAt(1), { forkHeight: 0, anchor: null });
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });

      const head = { ...blockAt(103), hash: hashOf(7) };
      await chain.saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
      expect(await accounts()).toMatchObject([
        { address: below, height: '100' },
        { address: above, height: '0', fps_allowance: '9' },
      ]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [above], next: '' });
      expect(await store.save(head, [stateOf(above, head)])).toEqual([above]);
      expect(await accounts()).toMatchObject([{ height: '100' }, { height: '103', fps_allowance: '0' }]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });
    });

    it('page by page however many accounts there are, and prints how long the statements take', async () => {
      const count = 20 * CLOSED_PAGE;
      const hex = (value: string) => `'0x' || lpad(to_hex(${value}), 40, '0')`;
      await source.query(
        `WITH accounts AS (
           INSERT INTO "wallet_account" ("id") SELECT gen_random_uuid() FROM generate_series(1, $1::integer) RETURNING "id"
         )
         INSERT INTO "evm_account_address" ("wallet_account_id", "address", "last_requested_at")
         SELECT "id", ${hex('row_number() OVER ()')},
           CASE WHEN row_number() OVER () % 5 = 0 THEN now() ELSE to_timestamp(0) END FROM accounts`,
        [count],
      );
      await source.query(
        `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
           "can_redeem", "holding_duration", "height", "block_hash", "block_time")
         SELECT ${hex('n')}, 0, 0, 0, false, 0, 100, $2, now() FROM generate_series(1, $1::integer) n`,
        [count, hashOf(100)],
      );
      await source.query(
        `INSERT INTO "evm_address" ("network_id", "address")
         SELECT 'Ethereum', ${hex('n')} FROM generate_series(1, $1::integer) n`,
        [count],
      );
      await source.query(
        `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
         SELECT 'Ethereum', ${hex('n')}, $2, 1, 100 FROM generate_series(1, $1::integer) n`,
        [count, nativeAsset('Ethereum')],
      );
      // Two closed wallets to read, one of them in the last page.
      const due = [addressOf(1), addressOf(count - 1)];
      await source.query(`UPDATE "evm_balance" SET "height" = 101 WHERE "address" = ANY($1)`, [due]);
      await source.query('ANALYZE');
      // A measurement and no check: a test never fails for a time (REVIEW.md).
      const times: Record<string, number> = {};
      const timed = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
        const start = performance.now();
        const result = await work();
        times[name] = Math.round(Math.max(times[name] ?? 0, performance.now() - start) * 10) / 10;
        return result;
      };
      const found: Hex[] = [];
      let pages = 0;
      let after = '';
      do {
        const page = await timed('closedAddresses', () => store.closedAddresses(after, 40));
        found.push(...page.addresses);
        after = page.next;
        pages += 1;
      } while (after !== '');
      expect(found).toEqual(due);
      // A page of its own ends the round, because the last full one cannot know that it is the last.
      expect(pages).toBe(21);
      const head = { ...blockAt(101), hash: hashOf(7) };
      expect(await timed('openAddresses', () => store.openAddresses(head, { except: [], limit: 160 }))).toHaveLength(
        160,
      );
      await timed('reorg', () =>
        new EvmStore(db).saveHead('Ethereum', 1n, blockAt(50), { forkHeight: 50, anchor: null }),
      );
      const [{ back }] = await source.query(
        `SELECT count(*)::integer AS "back" FROM "deuro_frankencoin_account" WHERE "height" = 0`,
      );
      expect(back).toBe(count);
      console.log(`state per address, longest time in ms of ${count} addresses ${JSON.stringify(times)}`);
    }, 60_000);
  });

  describe('tells the accounts', () => {
    let listen: Client;
    let received: string[];
    let markers = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ payload }) => received.push(payload));
      await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
    });

    afterAll(() => listen?.end());

    async function settle(): Promise<void> {
      const marker = `marker-${(markers += 1)}`;
      await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, marker]);
      await pollUntil(() => received.includes(marker));
    }

    /** What the work sent. */
    async function during(work: () => Promise<unknown>): Promise<string[]> {
      received = [];
      await settle();
      received = [];
      await work();
      await settle();
      return received.slice(0, -1).sort();
    }
    const eventsOf = (...ids: string[]) => ids.map((id) => `${id}:deuroFrankencoin`).sort();

    it('that have the address, a PRF and a password account alike, and no other', async () => {
      const both = [await account(A, 'prf'), await account(A, 'password')];
      const other = await account(B);
      await account(null);
      expect(await during(() => save(A, blockAt(1), { savings: [V2, V3] }))).toEqual(eventsOf(...both));
      expect(await during(() => save(B, blockAt(1)))).toEqual(eventsOf(other));
    });

    it('nothing of a new block with the same values, nor of ticks', async () => {
      await account(A);
      await save(A, blockAt(1), { savings: [V2, V3] });
      const later = { ...blockAt(2), time: new Date(blockAt(2).time.getTime() + 12_000) };
      const ticks = [
        { ...V2, ticks: 8n },
        { ...V3, ticks: 9n },
      ];
      expect(await during(() => save(A, later, { savings: ticks }))).toEqual([]);
      // An older block with other values.
      expect(await during(() => save(A, blockAt(1), { fpsAllowance: 1n }))).toEqual([]);
    });

    it.each<[string, Partial<AccountState>]>([
      ['the allowance of ZCHF', { zchfAllowance: 1n }],
      ['the allowance of FPS', { fpsAllowance: 1n }],
      ['the allowance of dEURO', { deuroAllowance: 1n }],
      ['whether FPS can be redeemed', { canRedeem: true }],
      ['the start of the holding time', { holdingDuration: 1n }],
      ['the saved amount', { savings: [{ ...V2, saved: 1n }, V3] }],
      ['the interest', { savings: [V2, { ...V3, accruedInterest: 4n }] }],
      ['the interest set aside', { savings: [V2, { ...V3, claimableInterest: 4n }] }],
      ['what happens to interest', { savings: [V2, { ...V3, nonCompounding: false }] }],
      ['the savings, which are gone', { savings: [NO_V2, V3] }],
      ['everything', { zchfAllowance: 1n, canRedeem: true, savings: [NO_V2, NO_V3] }],
    ])('once of a change of %s', async (_case, change) => {
      const id = await account(A);
      const before = { savings: [V2, V3] };
      await save(A, blockAt(1), before);
      expect(await during(() => save(A, blockAt(2), { ...before, ...change }))).toEqual(eventsOf(id));
    });

    it('of the same values once they are fresh again', async () => {
      const id = await account(A);
      await save(A, blockAt(1, 90_000));
      expect(await during(() => save(A, blockAt(2, 80_000)))).toEqual([]);
      expect(await during(() => save(A, blockAt(3)))).toEqual(eventsOf(id));
      expect(await during(() => save(A, blockAt(4)))).toEqual([]);
    });

    it('nothing of a write that is rolled back', async () => {
      await account(A);
      const broken = { savings: [{ ...V2, nonCompounding: true }, NO_V3] };
      const refused = () => expect(save(A, blockAt(1), broken)).rejects.toThrow('check constraint');
      expect(await during(refused)).toEqual([]);
    });
  });

  describe('is read by the job with the rights of its role', () => {
    let started: Awaited<ReturnType<typeof startSimulator>>;
    let sync: SyncDatabase;
    let job: DeuroFrankencoinAccountsJob;
    let contracts: DeuroFrankencoinStore;
    let reloadsJob: DeuroFrankencoinReloadsJob;
    let log: MemoryLogger;

    beforeEach(async () => {
      started = await startSimulator();
      sync = SyncDatabase.connect(
        testDatabaseUrl(),
        new MemoryLogger(),
        (config) => new Pool({ ...config, options: `-c role=${SYNC_ROLE}` }),
      );
      log = new MemoryLogger();
      contracts = new DeuroFrankencoinStore(sync);
      const provider = started.provider('Ethereum');
      const deps = {
        network: EVM_NETWORKS.Ethereum,
        store: databaseStores(sync).store,
        states: new DeuroFrankencoinAccountsStore(sync),
        provider,
        headProvider: provider,
        blocks: null,
        isConfirmed: () => true,
        metrics: new SyncMetrics(),
        log,
        takeRead: () => undefined,
      };
      job = new DeuroFrankencoinAccountsJob(deps);
      const endReloads = async (keys: readonly string[]) => void (await contracts.completeReloads(keys));
      reloadsJob = new DeuroFrankencoinReloadsJob({ ...deps, endReloads });
    });

    afterEach(async () => {
      await sync?.close();
      await started.simulator.close();
    });

    /** What the head job stores for the newest block of the chain. */
    async function storeHead(): Promise<number> {
      const block = await started.provider('Ethereum').block('latest');
      await databaseStores(sync).chainStore.saveHead('Ethereum', 900_000_001n, block, {
        forkHeight: null,
        anchor: null,
      });
      return block.height;
    }

    it('with each head while the wallet is open, and as soon as it opens again', async () => {
      const id = await account(A, 'password');
      const first = await storeHead();
      job.eventRaised();
      await job.run();
      expect(await accounts()).toMatchObject([{ address: A, zchf_allowance: UNLIMITED.toString(), can_redeem: true }]);
      expect(Number((await accounts())[0].height)).toBe(first);
      expect(await savings()).toEqual([]);

      await source.query(`UPDATE "evm_account_address" SET "last_requested_at" = now() - interval '1 hour'`);
      started.simulator.chain('Ethereum').mine();
      const second = await storeHead();
      job.eventRaised();
      await job.run();
      expect(Number((await accounts())[0].height)).toBe(first);

      await new EvmAddressRequests(source, allFamiliesOn()).requested(id);
      job.eventRaised();
      await job.run();
      expect(Number((await accounts())[0].height)).toBe(second);
      expect(log.entries).toEqual([]);
    });

    it('with the reload of the account that asked, which ends only then', async () => {
      const [withAddress, without] = [await account(A, 'prf', 60), await account(null, 'password')];
      const reloads = new ReloadStore(source);
      await reloads.request(withAddress);
      await reloads.request(without);
      const keys = await contracts.pendingReloads();
      expect(keys).toHaveLength(2);
      const isDone = async (id: string) => (await reloads.newest(id)).doneAt !== null;

      // No head is stored, so nothing can be read; the account without an address has nothing to wait for.
      reloadsJob.compared(keys);
      await reloadsJob.run();
      expect([await isDone(withAddress), await isDone(without)]).toEqual([false, true]);
      await storeHead();
      reloadsJob.compared(keys);
      await reloadsJob.run();
      expect(await isDone(withAddress)).toBe(true);
      expect(await accounts()).toHaveLength(1);
    });
  });

  it('goes with its migration and comes back', async () => {
    const migration = new DeuroFrankencoinAccount1799561200000();
    const runner = source.createQueryRunner();
    try {
      await migration.down(runner);
      for (const table of DEURO_FRANKENCOIN_ACCOUNT_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      expect(await runner.query('SELECT to_regproc($1) AS "fn"', [ACCOUNT_STATE_FUNCTION])).toEqual([{ fn: null }]);
      await migration.up(runner);
      await save(A, blockAt(1), { savings: [V2, V3] });
      expect(await savings()).toHaveLength(2);
    } finally {
      await runner.release();
    }
  });
});
