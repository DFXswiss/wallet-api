import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { DataSource, QueryRunner } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { AccountStateStore } from '../../../src/deuro-frankencoin/account-state.store';
import { SHARE_ASSETS } from '../../../src/deuro-frankencoin/shares';
import { ReloadStore } from '../../../src/deuro-frankencoin/reload.store';
import { EvmAddressRequests, registerEvmAddress } from '../../../src/evm/evm-address-requests';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  ACCOUNT_STATE_FUNCTION,
  DEURO_FRANKENCOIN_ACCOUNT_TABLES,
  DeuroFrankencoinAccount1799561200000,
} from '../../../src/migrations/1799561200000-DeuroFrankencoinAccount';
import {
  BOUND_INDEXES,
  CHECKPOINT_GUARD,
  DeuroFrankencoinBounds1799573500000,
} from '../../../src/migrations/1799573500000-DeuroFrankencoinBounds';
import { DeuroFrankencoinReloadId1799577000000 } from '../../../src/migrations/1799577000000-DeuroFrankencoinReloadId';
import {
  DeuroFrankencoinReorgEvents1799578800000,
  TELL_ALL_FUNCTION,
} from '../../../src/migrations/1799578800000-DeuroFrankencoinReorgEvents';
import {
  DeuroFrankencoinShares1799579400000,
  SHARES_FUNCTIONS,
} from '../../../src/migrations/1799579400000-DeuroFrankencoinShares';
import { Queryable, SyncDatabase } from '../../../src/sync/database';
import {
  AccountState,
  CLOSED_PAGE,
  DeuroFrankencoinAccountsStore,
  EVER,
  REQUESTED_PAGE,
  SavingsAccount,
} from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import {
  ADDRESSES_PER_READ,
  AccountStatesDependencies,
  DeuroFrankencoinAccountsJob,
  DeuroFrankencoinReloadsJob,
} from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { EvmAccountStore, type EvmSnapshot } from '../../../src/sync/evm/evm-account-store';
import { lockHead, rollBackAccounts } from '../../../src/sync/evm/evm-ledger-store';
import type { EvmBlock, EvmProvider } from '../../../src/sync/evm/evm-provider';
import { EvmStore } from '../../../src/sync/evm/evm-store';
import { SyncMetrics } from '../../../src/sync/metrics';
import { startSimulator } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { MemoryLogger } from '../support/fakes';
import {
  databaseStores,
  fillWithoutTriggers,
  insertRegistry,
  nativeAsset,
  saveReadBefore,
} from './support/accounts.fixtures';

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

/** How a wallet-sync of before the guard writes a state: it does not lock the checkpoint of the block. */
const WRITE_WITHOUT_LOCK = `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance",
    "deuro_allowance", "can_redeem", "holding_duration", "height", "block_hash", "block_time")
  VALUES ($1, 7, 0, 0, false, 0, $2, $3, $4)
  ON CONFLICT ("address") DO UPDATE SET "zchf_allowance" = EXCLUDED."zchf_allowance", "height" = EXCLUDED."height",
    "block_hash" = EXCLUDED."block_hash", "block_time" = EXCLUDED."block_time"
  WHERE "deuro_frankencoin_account"."height" <= EXCLUDED."height"`;
const written = (address: Hex, { height, hash, time }: EvmBlock) => [address, height, hash, time];

/** Runs a migration that locks tables in a transaction, as the runner of the service does. */
async function inTransaction(runner: QueryRunner, work: () => Promise<void>): Promise<void> {
  await runner.startTransaction();
  try {
    await work();
    await runner.commitTransaction();
  } catch (error) {
    await runner.rollbackTransaction();
    throw error;
  }
}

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
  const registry = { native: nativeAsset('Ethereum'), tokens: new Map<Hex, string>(), version: '' };
  /** A read of the balances at this block, as the address job stores it. */
  const snapshotOf = (address: Hex, tokens: [string, bigint | null][] = []): EvmSnapshot => ({
    address,
    historyAt: null,
    nonce: 0,
    balances: new Map([[registry.native, 1n], ...tokens]),
    transactions: [],
    movements: [],
    gone: [],
    waiting: false,
    hasMoreLost: false,
    index: 'notAsked',
    lacksSent: 0,
    toHistory: false,
  });
  const readBalances = (
    on: Pick<SyncDatabase, 'query' | 'transaction'>,
    address: Hex,
    block: EvmBlock,
    tokens?: [string, bigint | null][],
  ) => new EvmAccountStore(on).saveSnapshots('Ethereum', block, registry, [snapshotOf(address, tokens)]);
  /** Waits until a statement waits for a lock another transaction holds. */
  const waits = () =>
    pollUntil(async () => {
      const [{ waiting }] = await source.query(
        `SELECT count(*)::integer AS "waiting" FROM pg_locks WHERE NOT "granted"`,
      );
      return waiting > 0;
    });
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
        await waits();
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

    // The rollout: a wallet-sync of before `lockHead` runs beside the new one, whose head job takes the states back.
    it('not by a wallet-sync of before after a reorg took its block back, so a closed wallet is read again', async () => {
      const chain = new EvmStore(db);
      await account(A, 'prf', 1_000_000);
      for (const height of [100, 105]) {
        await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
      }
      const orphan = blockAt(105);
      await source.query(WRITE_WITHOUT_LOCK, written(A, orphan));
      expect(await accounts()).toMatchObject([{ height: '105', zchf_allowance: '7' }]);
      // It read at the block, and the reorg comes before it writes.
      await chain.saveHead('Ethereum', 1n, { ...blockAt(103), hash: hashOf(7) }, { forkHeight: 100, anchor: null });
      await expect(source.query(WRITE_WITHOUT_LOCK, written(A, orphan))).rejects.toThrow('no longer on the chain');
      await expect(source.query(WRITE_WITHOUT_LOCK, written(B, orphan))).rejects.toThrow('no longer on the chain');
      expect(await accounts()).toMatchObject([{ address: A, height: '0' }]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
      // At a block of the chain it writes as before.
      await source.query(WRITE_WITHOUT_LOCK, written(A, { ...blockAt(103), hash: hashOf(7) }));
      expect(await accounts()).toMatchObject([{ address: A, height: '103' }]);
    });

    it('by such a wallet-sync before the reorg, which waits for its end and takes the state back', async () => {
      const chain = new EvmStore(db);
      await chain.saveHead('Ethereum', 1n, blockAt(100), { forkHeight: null, anchor: null });
      await chain.saveHead('Ethereum', 1n, blockAt(102), { forkHeight: null, anchor: null });
      const writer = source.createQueryRunner();
      await writer.startTransaction();
      let reorganised: Promise<void>;
      try {
        await writer.query(WRITE_WITHOUT_LOCK, written(A, blockAt(102)));
        reorganised = chain.saveHead(
          'Ethereum',
          1n,
          { ...blockAt(101), hash: hashOf(7) },
          { forkHeight: 100, anchor: null },
        );
        await waits();
        await writer.commitTransaction();
      } finally {
        await writer.release();
      }
      await reorganised;
      expect(await accounts()).toMatchObject([{ address: A, height: '0' }]);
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
        for (const name of [ACCOUNT_STATE_FUNCTION, CHECKPOINT_GUARD]) {
          expect(await asRole(role, `SELECT "${name}"()`)).toContain('permission denied');
        }
      }
    });
  });

  describe('is to be read', () => {
    it('of the wallets that were open since the last look, the longest ago first, and of the last moments again', async () => {
      const [early, late, now, closed] = [1, 2, 3, 4].map(addressOf);
      await account(late, 'password', 5);
      await account(early, 'prf', 14);
      await account(closed, 'prf', 16);
      const first = await store.requestedSince(EVER);
      expect(first.addresses).toEqual([early, late]);
      // A request is told by its commit, which comes after its time: the last moments are looked at again.
      expect((await store.requestedSince(first.until)).addresses).toEqual([late]);
      await account(now, 'password');
      const second = await store.requestedSince(first.until);
      expect(second.addresses).toEqual([late, now]);
      expect((await store.requestedSince(second.until)).addresses).toEqual([now]);
      // Nothing was asked for since: the time to go on from stays.
      await source.query(`UPDATE "evm_account_address" SET "last_requested_at" = now() - interval '1 hour'`);
      expect(await store.requestedSince(second.until)).toEqual({ addresses: [], until: second.until });
      expect(await store.requestedSince(EVER)).toEqual({ addresses: [], until: EVER });
    });

    it('of those that are open and not known at the head', async () => {
      const head = blockAt(100);
      const [older, moved, known, newer, never, closed] = [1, 2, 3, 4, 5, 6].map(addressOf);
      for (const address of [older, moved, known, newer, never, never]) {
        await account(address, 'password', 14);
      }
      await account(closed, 'prf', 16);
      // One account with the address has its wallet open.
      await account(older, 'prf', 1_000_000);
      await save(older, blockAt(99));
      await save(moved, { ...head, hash: hashOf(7) });
      await save(known, head);
      await save(newer, blockAt(101));
      const nobody = addressOf(9);
      expect(await store.openDue(head, [never, closed, newer, known, moved, older, nobody])).toEqual({
        closed: [closed, nobody],
        due: [never, moved, older],
      });
      expect(await store.openDue(head, [])).toEqual({ closed: [], due: [] });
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
      await checkpoint(blockAt(100));
      await fillWithoutTriggers(source, async (tx) => {
        await tx.query(
          `WITH accounts AS (
             INSERT INTO "wallet_account" ("id") SELECT gen_random_uuid() FROM generate_series(1, $1::integer)
             RETURNING "id"
           )
           INSERT INTO "evm_account_address" ("wallet_account_id", "address", "last_requested_at")
           SELECT "id", ${hex('row_number() OVER ()')},
             CASE WHEN row_number() OVER () % 5 = 0 THEN now() ELSE to_timestamp(0) END FROM accounts`,
          [count],
        );
        await tx.query(
          `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
             "can_redeem", "holding_duration", "height", "block_hash", "block_time")
           SELECT ${hex('n')}, 0, 0, 0, false, 0, 100, $2, now() FROM generate_series(1, $1::integer) n`,
          [count, hashOf(100)],
        );
        await tx.query(
          `INSERT INTO "evm_address" ("network_id", "address", "synced_height", "synced_at")
           SELECT 'Ethereum', ${hex('n')}, 101, now() FROM generate_series(1, $1::integer) n`,
          [count],
        );
        // ETH, FPS and WFPS of each, as a read writes them.
        await tx.query(
          `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height", "read_at")
           SELECT 'Ethereum', ${hex('n')}, asset, 1, 100, now()
           FROM generate_series(1, $1::integer) n, unnest($2::text[]) asset`,
          [count, Object.values(SHARE_ASSETS)],
        );
      });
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
      // All accounts were asked for at one moment, over several pages.
      const { addresses: open } = await timed('requestedSince', () => store.requestedSince(EVER));
      expect([open.length, new Set(open).size]).toEqual([4 * REQUESTED_PAGE, 4 * REQUESTED_PAGE]);
      expect((await timed('openDue', () => store.openDue(head, open.slice(0, 160)))).due).toHaveLength(160);
      const timedDb = {
        query: db.query.bind(db) as SyncDatabase['query'],
        transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
          db.transaction((tx) =>
            work({ query: (sql, params) => timed('longest statement of the reorg', () => tx.query(sql, params)) }),
          ),
      };
      await timed('reorg', () =>
        new EvmStore(timedDb).saveHead('Ethereum', 1n, blockAt(50), { forkHeight: 50, anchor: null }),
      );
      const [{ known }] = await source.query(
        `SELECT count("read_at")::integer AS "known" FROM "evm_balance" WHERE "network_id" = 'Ethereum'`,
      );
      expect(known).toBe(0);
      const [{ back }] = await source.query(
        `SELECT count(*)::integer AS "back" FROM "deuro_frankencoin_account" WHERE "height" = 0`,
      );
      expect(back).toBe(count);
      console.log(`state per address, longest time in ms of ${count} addresses ${JSON.stringify(times)}`);
    }, 60_000);
  });

  describe('tells the accounts', () => {
    let listen: Client;
    // The registration of an address sends one too, as soon as the channel is listened on.
    let received: string[] = [];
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
    /** What a reorg sends: every open app reads again. */
    const EVERYBODY = ['*:deuroFrankencoin'];
    const changesOf = (events: string[]) => events.filter((event) => event.endsWith(':deuroFrankencoin'));
    /** A database whose transactions have written everything once `begun` is over, and commit only after `end`. */
    function holding() {
      let end: () => void;
      let begin: () => void;
      const ended = new Promise<void>((resolve) => (end = resolve));
      const begun = new Promise<void>((resolve) => (begin = resolve));
      const held: Pick<SyncDatabase, 'query' | 'transaction'> = {
        query: (sql, params) => db.query(sql, params),
        transaction: (work) =>
          db.transaction(async (tx) => {
            const result = await work(tx);
            begin();
            await ended;
            return result;
          }),
      };
      return { begun, end, held };
    }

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

    it('once when a reorg takes their state back, and once of the next one, also with the same values', async () => {
      const ids = [await account(A, 'prf'), await account(A, 'password')];
      await account(B);
      const chain = new EvmStore(db);
      await chain.saveHead('Ethereum', 1n, blockAt(100), { forkHeight: null, anchor: null });
      await chain.saveHead('Ethereum', 1n, blockAt(105), { forkHeight: null, anchor: null });
      await save(B, blockAt(100));
      await save(A, blockAt(105));
      const head = { ...blockAt(103), hash: hashOf(7) };
      const reorg = () => chain.saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
      expect(changesOf(await during(reorg))).toEqual(EVERYBODY);
      const both = [stateOf(A, head), stateOf(B, head)];
      expect(await during(() => store.save(head, both))).toEqual(eventsOf(...ids));
      expect(await during(() => save(A, blockAt(106)))).toEqual([]);
      // The trigger tells of a changed value as well: that is still one event.
      await source.query(`UPDATE "deuro_frankencoin_account" SET "height" = 0 WHERE "address" = $1`, [A]);
      expect(await during(() => save(A, blockAt(107), { canRedeem: true }))).toEqual(eventsOf(...ids));
    });

    it('of both also for a wallet-sync of before, and not without the migration of these events', async () => {
      const id = await account(A, 'password');
      const block = blockAt(1);
      await checkpoint(block);
      const back = () => source.query(`UPDATE "deuro_frankencoin_account" SET "height" = 0`);
      const read = () => source.query(WRITE_WITHOUT_LOCK, written(A, block));
      await read();
      const migration = new DeuroFrankencoinReorgEvents1799578800000();
      const runner = source.createQueryRunner();
      try {
        expect(await during(back)).toEqual(EVERYBODY);
        expect(await during(read)).toEqual(eventsOf(id));
        expect(await during(read)).toEqual([]);
        await migration.down(runner);
        for (const write of [back, read]) {
          expect(await during(write)).toEqual([]);
        }
      } finally {
        await inTransaction(runner, () => migration.up(runner));
        await runner.release();
      }
      expect(await during(back)).toEqual(EVERYBODY);
    });

    it('once of the states the migration finds whose block is not confirmed, which are read again', async () => {
      const ids = [await account(A), await account(B)];
      const migration = new DeuroFrankencoinReorgEvents1799578800000();
      const runner = source.createQueryRunner();
      const head = { ...blockAt(2), hash: hashOf(7) };
      const up = async () => {
        try {
          await migration.down(runner);
          await save(A, blockAt(1));
          await save(B, blockAt(2));
          // Another block has taken the place of the second one, and nothing took the state back.
          await checkpoint(head);
        } finally {
          await inTransaction(runner, () => migration.up(runner));
          await runner.release();
        }
      };
      expect(changesOf(await during(up)).filter((event) => event.startsWith('*'))).toEqual(EVERYBODY);
      const heights = async () => (await accounts()).map(({ height }: { height: string }) => height);
      expect(await heights()).toEqual(['1', '0']);
      const answers = new AccountStateStore(source);
      expect((await answers.account(ids[0])).state.isOnChain).toBe(true);
      expect((await answers.account(ids[1])).state.isOnChain).toBe(false);
      expect((await store.openDue(head, [B])).due).toEqual([B]);
      expect(await during(() => store.save(head, [stateOf(B, head)]))).toEqual(eventsOf(ids[1]));
      expect(await heights()).toEqual(['1', '2']);
    });

    it('once of a read of the same balances, and once of the state that follows it with the same values', async () => {
      const ids = [await account(A, 'prf'), await account(A, 'password')];
      const other = await account(B);
      await save(A, blockAt(1));
      for (const address of [A, B]) {
        await balanceAt(address, 1);
      }
      await checkpoint(blockAt(2));
      const read = (address: Hex) => () => readBalances(db, address, blockAt(2));
      expect(changesOf(await during(read(A)))).toEqual(eventsOf(...ids));
      // An address without a state too: its first one can be in a transaction that has not ended.
      expect(changesOf(await during(read(B)))).toEqual(eventsOf(other));
      expect(await during(() => save(A, blockAt(2)))).toEqual(eventsOf(...ids));
      expect(await during(() => save(A, blockAt(3)))).toEqual([]);
    });

    type Held = ReturnType<typeof holding>['held'];
    /** What both sent, of which the first one commits only once the second one waits for it, and so sees what it wrote. */
    const overlapping = (one: (on: Held) => Promise<unknown>, two: () => Promise<unknown>) =>
      during(async () => {
        const { begun, end, held } = holding();
        const earlier = one(held);
        await begun;
        const later = two();
        await waits();
        end();
        await Promise.all([earlier, later]);
      });
    /** Something to wait for until it is opened. */
    function hold() {
      let open: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    }
    /** How each version of wallet-sync writes the two; the one of before sends nothing and locks nothing for it. */
    const WRITERS = {
      'of now': {
        balances: (on: Held, block: EvmBlock): Promise<unknown> => readBalances(on, A, block),
        state: (on: Held, block: EvmBlock): Promise<unknown> =>
          new DeuroFrankencoinAccountsStore(on).save(block, [stateOf(A, block)]),
      },
      'of before': {
        balances: (on: Held, block: EvmBlock): Promise<unknown> =>
          saveReadBefore(on, A, block, { [registry.native]: 1n }),
        state: (on: Held, block: EvmBlock): Promise<unknown> =>
          on.transaction((tx) => tx.query(WRITE_WITHOUT_LOCK, written(A, block))),
      },
    };

    it('the same of a wallet-sync of before, which sends nothing itself', async () => {
      const ids = [await account(A, 'prf'), await account(A, 'password')];
      const { balances, state } = WRITERS['of before'];
      const { time } = blockAt(1);
      const blocks = [1, 2, 3].map((height) => ({ ...blockAt(height), time }));
      await Promise.all(blocks.map(checkpoint));
      await state(db, blocks[0]);
      await balanceAt(A, 1);
      expect(changesOf(await during(() => balances(db, blocks[1])))).toEqual(eventsOf(...ids));
      expect(await during(() => state(db, blocks[1]))).toEqual(eventsOf(...ids));
      expect(await during(() => state(db, blocks[2]))).toEqual([]);
    });

    it.each([
      ['the balances', 'of now'],
      ['the state', 'of now'],
      ['the balances', 'of before'],
      ['the state', 'of before'],
    ] as const)(
      'after the later commit when %s and the other of the two are written at the same time by a wallet-sync %s',
      async (first, version) => {
        const ids = [await account(A, 'prf'), await account(A, 'password')];
        const { time } = blockAt(1);
        const block = { ...blockAt(2), time };
        await checkpoint(blockAt(1));
        await checkpoint(block);
        await WRITERS[version].state(db, { ...blockAt(1), time });
        await balanceAt(A, 1);
        const { balances, state } = WRITERS[version];
        const [one, two] = first === 'the balances' ? [balances, state] : [state, balances];
        const events = await overlapping(
          (on) => one(on, block),
          () => two(db, block),
        );
        // The read of the balances always tells. Before it, a state at a new block with the same values changes nothing.
        expect(changesOf(events)).toEqual(
          first === 'the balances' ? [...eventsOf(...ids), ...eventsOf(...ids)].sort() : eventsOf(...ids),
        );
      },
    );

    describe.each(['of now', 'of before'] as const)('by a wallet-sync %s', (version) => {
      it.each(['the balances', 'the state'] as const)(
        'of the first state as well when %s and the other of the two are written at the same time',
        async (first) => {
          const id = await account(A);
          await source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Ethereum', $1)`, [A]);
          const block = blockAt(2);
          await checkpoint(block);
          const { balances, state } = WRITERS[version];
          const [one, two] = first === 'the balances' ? [balances, state] : [state, balances];
          const events = await overlapping(
            (on) => one(on, block),
            () => two(db, block),
          );
          expect(changesOf(events)).toEqual([...eventsOf(id), ...eventsOf(id)]);
        },
      );

      it.each([
        ['balances', 'the write'],
        ['balances', 'the registration'],
        ['state', 'the write'],
        ['state', 'the registration'],
      ] as const)(
        'of the %s also an account that registers the address at the same time, when %s comes first',
        async (kind, first) => {
          const known = await account(A);
          const added = await account(null, 'password');
          await source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Ethereum', $1)`, [A]);
          const block = blockAt(2);
          await checkpoint(block);
          const write = (on: Held) => WRITERS[version][kind](on, block);
          const register = (on: Held) => on.transaction((tx) => registerEvmAddress(tx, added, A));
          // Written first, its account reads the new balance with the event of its registration. Registered first, it is
          // told of the balance as well.
          const [one, two, told] =
            first === 'the write' ? [write, register, [known]] : [register, write, [known, added]];
          const events = await overlapping(one, () => two(db));
          expect(changesOf(events)).toEqual([...eventsOf(...told), ...eventsOf(added)].sort());
        },
      );
    });

    /** A database that stops after the first statement of this kind, with what it has locked, until `go` is opened. */
    function pausing(isAt: (sql: string) => boolean) {
      const locked = hold();
      const go = hold();
      const paused: Held = {
        query: db.query.bind(db) as SyncDatabase['query'],
        transaction: (work) =>
          db.transaction((tx) =>
            work({
              query: async <T>(sql: string, params?: unknown[]) => {
                const rows = await tx.query<T>(sql, params);
                if (isAt(sql)) {
                  locked.open();
                  await go.opened;
                }
                return rows;
              },
            }),
          ),
      };
      return { paused, locked, go };
    }

    describe('of two writes of an address that overlap', () => {
      const { native, fps, wfps } = SHARE_ASSETS;
      const { time } = blockAt(1);
      const [first, second] = [1, 2].map((height) => ({ ...blockAt(height), time }));
      const tokens = (amount: bigint): [string, bigint][] => [
        [fps, amount],
        [wfps, 5n],
      ];
      /** Each stores what it has at the second block, and answers nothing when that is gone; the reorg removes it. */
      const WRITES = {
        'the balances of now': (on: Held): Promise<unknown> => readBalances(on, A, second, tokens(60n)),
        'the balances of before': (on: Held): Promise<unknown> =>
          saveReadBefore(on, A, second, { [native]: 1n, ...Object.fromEntries(tokens(60n)) }),
        'a look at the index': (on: Held): Promise<unknown> =>
          new EvmAccountStore(on).saveLook(
            'Ethereum',
            second,
            registry,
            { address: A, mark: '-' },
            snapshotOf(A, tokens(60n)),
            false,
          ),
        'the state of now': (on: Held): Promise<unknown> => WRITERS['of now'].state(on, second),
        'the state of before': (on: Held): Promise<unknown> => WRITERS['of before'].state(on, second),
        'the registration': (on: Held, id: string): Promise<unknown> =>
          on.transaction(async (tx) => {
            await registerEvmAddress(tx, id, A);
            return true;
          }),
        'a reorg': (on: Held): Promise<unknown> =>
          new EvmStore(on)
            .saveHead('Ethereum', 1n, { ...second, hash: hashOf(7) }, { forkHeight: 1, anchor: null })
            .then(() => true),
      };
      type Write = keyof typeof WRITES;
      const ALL = Object.keys(WRITES) as Write[];
      const isBalance = (write: Write) => write.startsWith('the balances');
      const isState = (write: Write) => write.startsWith('the state');

      /** The address with both at the first block, and with a look also with the balances of the second one. */
      async function prepare(writes: readonly Write[]): Promise<string[]> {
        await checkpoint(first);
        await checkpoint(second);
        await source.query(
          `INSERT INTO "evm_address" ("network_id", "address", "history_done_at") VALUES ('Ethereum', $1, now())`,
          [A],
        );
        const ids = [await account(A), await account(null, 'password'), await account(null)];
        await WRITERS[writes.includes('the state of before') ? 'of before' : 'of now'].state(db, first);
        await readBalances(db, A, first, tokens(100n));
        if (writes.includes('a look at the index')) {
          await readBalances(db, A, second, tokens(60n));
        }
        return ids;
      }
      /** What wallet-api answers of an account, but for the block of the state, whose change alone is told to nobody. */
      async function answerOf(id: string) {
        const stored = await new AccountStateStore(source).account(id);
        return stored && { shares: stored.shares, state: { ...stored.state, block: null, holdingDuration: null } };
      }
      function start(write: Write, id: string) {
        const { begun, end, held } = holding();
        const at = { isBegun: false, isOver: false };
        void begun.then(() => (at.isBegun = true));
        const result = WRITES[write](held, id)
          .then(Boolean, () => false)
          .finally(() => (at.isOver = true));
        return { at, end, result };
      }

      it.each(
        ALL.flatMap((one) => ALL.map((two) => [one, two] as const)).filter(
          ([one, two]) => one !== 'a reorg' || two !== 'a reorg',
        ),
      )('so that no app keeps an old answer: %s, then %s', async (one, two) => {
        const ids = await prepare([one, two]);
        const shown = new Map<string, unknown>();
        for (const id of ids) {
          shown.set(id, await answerOf(id));
        }
        await settle();
        received = [];
        /** What every open app does with what it heard so far. */
        const read = async () => {
          await settle();
          const heard = received;
          received = [];
          const isTold = (id: string) => heard.some((event) => [...eventsOf(id), ...EVERYBODY].includes(event));
          for (const id of ids.filter(isTold)) {
            shown.set(id, await answerOf(id));
          }
        };
        const isReorg = [one, two].includes('a reorg');
        const earlier = start(one, ids[1]);
        await pollUntil(() => earlier.at.isBegun);
        const later = start(two, ids[2]);
        // Only a reorg and a registration have nothing to do with each other.
        if (isReorg && [one, two].includes('the registration')) {
          await pollUntil(() => later.at.isBegun);
        } else {
          await waits();
          expect(later.at.isBegun).toBe(false);
        }
        earlier.end();
        expect(await earlier.result).toBe(true);
        await read();
        await pollUntil(() => later.at.isBegun || later.at.isOver);
        later.end();
        // Nothing is stored at a block that is gone.
        expect(await later.result).toBe(one !== 'a reorg' || two === 'the registration');
        await read();

        for (const id of ids) {
          expect(await answerOf(id)).toEqual(shown.get(id));
        }
        const { shares, state } = await new AccountStateStore(source).account(ids[0]);
        const hasLook = [one, two].includes('a look at the index');
        const isRead = hasLook || isBalance(one) || (isBalance(two) && !isReorg);
        expect(shares.fps).toBe(isRead ? (isReorg ? null : 60n) : 100n);
        const isAsked = isState(one) || (isState(two) && !isReorg);
        expect(state.block.height).toBe(isAsked ? (isReorg ? 0 : 2) : 1);
      });

      const OF_ROWS = ['the balances of now', 'the balances of before', 'a look at the index'] as const;
      it.each(OF_ROWS.flatMap((one) => OF_ROWS.map((two) => [one, two] as const)))(
        'without a circle: %s has only the row of the address when %s begins',
        async (one, two) => {
          const ids = await prepare([one, two]);
          const { paused, locked, go } = pausing((sql) => sql.includes('FOR UPDATE'));
          const earlier = WRITES[one](paused);
          await locked.opened;
          const later = WRITES[two](db);
          await waits();
          go.open();
          expect(await Promise.all([earlier, later])).toEqual([true, true]);
          expect((await new AccountStateStore(source).account(ids[0])).shares.fps).toBe(60n);
        },
      );
    });

    it.each(['a look at the index', 'the state'] as const)(
      'of a reorg that meets %s of a block below it, and neither waits for the other in a circle',
      async (kind) => {
        await account(A);
        await source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Ethereum', $1)`, [A]);
        for (const height of [1, 2]) {
          await checkpoint(blockAt(height));
        }
        await save(A, blockAt(2));
        await readBalances(db, A, blockAt(2));
        // Has the lock of the address, and the look its row too.
        const { paused, locked, go } = pausing((sql) => sql.includes('pg_advisory_xact_lock'));
        const snapshot = snapshotOf(A);
        const writing =
          kind === 'the state'
            ? new DeuroFrankencoinAccountsStore(paused).save(blockAt(1), [stateOf(A, blockAt(1))])
            : new EvmAccountStore(paused).saveLook(
                'Ethereum',
                blockAt(1),
                registry,
                { address: A, mark: '' },
                snapshot,
                false,
              );
        await locked.opened;
        const head = { ...blockAt(2), hash: hashOf(7) };
        const reorg = async () => {
          const back = new EvmStore(db).saveHead('Ethereum', 1n, head, { forkHeight: 1, anchor: null });
          if (kind === 'a look at the index') {
            await waits();
            go.open();
          }
          await back;
        };
        expect(changesOf(await during(reorg))).toEqual(EVERYBODY);
        go.open();
        expect(await writing).toEqual(kind === 'the state' ? [A] : true);
        const [{ known }] = await source.query(`SELECT count("read_at")::integer AS "known" FROM "evm_balance"`);
        expect(known).toBe(0);
      },
    );

    it('of a reorg that took the block of a balance back, and not of one that left all of them', async () => {
      await account(A, 'password');
      await account(B);
      await checkpoint(blockAt(5));
      for (const address of [A, B]) {
        await balanceAt(address, 4);
        await readBalances(db, address, blockAt(5));
      }
      await source.query(`UPDATE "evm_address" SET "synced_height" = 9`);
      expect(changesOf(await during(() => rollBackAccounts(db, 'Ethereum', 7)))).toEqual([]);
      const back = () => source.query(`UPDATE "evm_address" SET "synced_height" = 4 WHERE "address" = $1`, [A]);
      expect(changesOf(await during(back))).toEqual(EVERYBODY);
      const marks = async () =>
        (await source.query(`SELECT "read_at" IS NULL AS "gone" FROM "evm_balance" ORDER BY "address"`)).map(
          ({ gone }: { gone: boolean }) => gone,
        );
      expect(await marks()).toEqual([true, false]);
      // Nobody is told twice, and no height but that of a read of its own ends it.
      const upAndBack = async () => {
        await source.query(`UPDATE "evm_address" SET "synced_height" = 6 WHERE "address" = $1`, [A]);
        await back();
      };
      expect(changesOf(await during(upAndBack))).toEqual([]);
      expect(await marks()).toEqual([true, false]);
      await readBalances(db, A, blockAt(5));
      expect(await marks()).toEqual([false, false]);
    });

    it('of the address of the account itself, once', async () => {
      const id = await account(null);
      const register = () => registerEvmAddress(source, id, A);
      expect(await during(register)).toEqual(eventsOf(id));
      expect(await during(register)).toEqual([]);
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
    let states: DeuroFrankencoinAccountsStore;
    let deps: AccountStatesDependencies;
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
      states = new DeuroFrankencoinAccountsStore(sync);
      deps = {
        network: EVM_NETWORKS.Ethereum,
        store: databaseStores(sync).store,
        states,
        provider,
        headProvider: provider,
        blocks: null,
        isConfirmed: () => true,
        metrics: new SyncMetrics(),
        log,
      };
      job = new DeuroFrankencoinAccountsJob(deps);
      reloadsJob = reloadsJobOf(deps);
    });

    const endReloads = async (keys: readonly string[]) => void (await states.completeReloads(keys));
    const reloadsJobOf = (own: AccountStatesDependencies) => new DeuroFrankencoinReloadsJob({ ...own, endReloads });
    /** Of these accounts, those whose reload is done. */
    const done = async (ids: readonly string[]) => {
      const rows: { id: string }[] = await source.query(
        `SELECT "wallet_account_id" AS "id" FROM "deuro_frankencoin_reload" WHERE "done_at" IS NOT NULL`,
      );
      return ids.filter((wanted) => rows.some(({ id }) => id === wanted));
    };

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

    async function reloadsEndWithTheirState(): Promise<void> {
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
    }

    it('with the reload of the account that asked, which ends only then', reloadsEndWithTheirState);

    it('with such a reload also before the migration of its ID', async () => {
      const id = new DeuroFrankencoinReloadId1799577000000();
      const runner = source.createQueryRunner();
      try {
        await id.down(runner);
        await reloadsEndWithTheirState();
      } finally {
        await id.up(runner);
        await runner.release();
      }
    });

    it('with no reload ended whose state a reorg took back while another read was in flight', async () => {
      const count = ADDRESSES_PER_READ + 1;
      const ids: string[] = [];
      for (let index = 1; index <= count; index += 1) {
        ids.push(await account(addressOf(index), index % 2 === 0 ? 'prf' : 'password', 60));
        await new ReloadStore(source).request(ids.at(-1));
      }
      const height = await storeHead();
      const chain = started.simulator.chain('Ethereum');
      const provider = started.provider('Ethereum');
      let parts = 0;
      // The second part answers only once the first one is stored and a reorg has taken its block back.
      const read: EvmProvider['read'] = async (...call) => {
        const isSecond = (parts += 1) === 2;
        const answer = await provider.read(...call);
        if (isSecond) {
          await pollUntil(async () => (await accounts()).length === ADDRESSES_PER_READ);
          chain.reorg(1);
          const head = await provider.block('latest');
          await databaseStores(sync).chainStore.saveHead('Ethereum', 900_000_001n, head, {
            forkHeight: height - 1,
            anchor: null,
          });
        }
        return answer;
      };
      const job = reloadsJobOf({ ...deps, provider: Object.create(provider, { read: { value: read } }) });
      job.compared(await contracts.pendingReloads());
      await job.run();
      expect(parts).toBe(2);
      expect((await accounts()).every((row: { height: string }) => row.height === '0')).toBe(true);
      expect(await done(ids)).toEqual([]);
      // Still pending: the next run reads them at the new head and ends them.
      job.compared(await contracts.pendingReloads());
      await job.run();
      expect(await done(ids)).toEqual(ids);
    });

    it('with a reload ended only while the state is fresh at the moment the end is written', async () => {
      const [fresh, aging, old] = [await account(A), await account(B, 'password'), await account(addressOf(3))];
      const ids = [fresh, aging, old];
      for (const id of ids) {
        await new ReloadStore(source).request(id);
      }
      await save(A, blockAt(102));
      await save(B, blockAt(101, 57_000));
      await save(addressOf(3), blockAt(100, 62_000));
      const keys = await contracts.pendingReloads();
      // Another transaction holds the rows when the end begins, until the state of B is too old.
      const holder = source.createQueryRunner();
      await holder.startTransaction();
      let ended: Promise<string[]>;
      try {
        await holder.query(`SELECT 1 FROM "deuro_frankencoin_reload" FOR UPDATE`);
        ended = states.completeReloads(keys);
        await waits();
        await pollUntil(async () => {
          const [{ over }] = await source.query(
            `SELECT clock_timestamp() - "block_time" > interval '60 seconds' AS "over" FROM "deuro_frankencoin_account"
             WHERE "address" = $1`,
            [B],
          );
          return over;
        });
        await holder.rollbackTransaction();
      } finally {
        await holder.release();
      }
      expect(await ended).toHaveLength(1);
      expect(await done(ids)).toEqual([fresh]);
      const [{ age }] = await source.query(
        `SELECT extract(epoch FROM r."done_at" - s."block_time")::float AS "age" FROM "deuro_frankencoin_reload" r,
           "deuro_frankencoin_account" s WHERE r."wallet_account_id" = $1 AND s."address" = $2`,
        [fresh, A],
      );
      expect(age).toBeLessThanOrEqual(60);
      // A new state of both ends them. What is done already, or was asked for again, stays as it is.
      await save(B, blockAt(103));
      await save(addressOf(3), blockAt(103));
      await new ReloadStore(source).request(fresh);
      expect(await states.completeReloads(keys)).toHaveLength(2);
      expect(await done(ids)).toEqual([aging, old]);
    });
  });

  describe('its bounds', () => {
    const migration = new DeuroFrankencoinBounds1799573500000();
    const NAMES = BOUND_INDEXES.map(({ name }) => name).sort();
    const valid = async (): Promise<string[]> => {
      const rows: { name: string }[] = await source.query(
        `SELECT c."relname" AS "name" FROM pg_index i JOIN pg_class c ON c."oid" = i."indexrelid"
         WHERE c."relname" = ANY($1::text[]) AND i."indisvalid" AND i."indisready" ORDER BY 1`,
        [NAMES],
      );
      return rows.map(({ name }) => name);
    };
    const hasGuard = async () =>
      (await source.query(`SELECT 1 FROM pg_trigger WHERE "tgname" = $1`, [CHECKPOINT_GUARD])).length === 1;

    it('come and go outside the transaction of the run, which goes on behind them', async () => {
      expect([await valid(), await hasGuard()]).toEqual([NAMES, true]);
      const runner = source.createQueryRunner();
      try {
        await runner.startTransaction();
        await migration.down(runner);
        expect([await valid(), await hasGuard(), runner.isTransactionActive]).toEqual([[], false, true]);
        // Down and up again over what is there already: every step can be repeated.
        await migration.down(runner);
        await migration.up(runner);
        await migration.up(runner);
        expect([await valid(), await hasGuard(), runner.isTransactionActive]).toEqual([NAMES, true, true]);
        await runner.rollbackTransaction();
        expect([await valid(), await hasGuard()]).toEqual([NAMES, true]);
      } finally {
        await runner.release();
      }
    });

    it('build an index again that an interrupted build left invalid', async () => {
      const [, { name }] = BOUND_INDEXES;
      await save(A, blockAt(100));
      await save(B, blockAt(100));
      await source.query(`DROP INDEX "${name}"`);
      await expect(
        source.query(`CREATE UNIQUE INDEX CONCURRENTLY "${name}" ON "deuro_frankencoin_account" ("height")`),
      ).rejects.toThrow('could not create unique index');
      expect(await valid()).toEqual(NAMES.filter((other) => other !== name));
      const runner = source.createQueryRunner();
      try {
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      expect(await valid()).toEqual(NAMES);
      const [{ definition }] = await source.query(
        `SELECT "indexdef" AS "definition" FROM pg_indexes WHERE "indexname" = $1`,
        [name],
      );
      expect(definition).not.toContain('UNIQUE');
    });
  });

  it('calls no balance known that was stored before the migration of the shares, until it is read again', async () => {
    await account(A);
    const { native, fps, wfps } = SHARE_ASSETS;
    const migration = new DeuroFrankencoinShares1799579400000();
    const runner = source.createQueryRunner();
    const balances = async () =>
      source.query(
        `SELECT "asset_id" AS "id", "amount"::integer, "height"::integer, "read_at" IS NOT NULL AS "known"
         FROM "evm_balance" ORDER BY "asset_id"`,
      );
    const head = (block: EvmBlock, forkHeight: number | null) =>
      new EvmStore(db).saveHead('Ethereum', 1n, block, { forkHeight, anchor: null, checkedAt: 'infinity' });
    const accountStore = new EvmAccountStore(db);
    const ask = () => source.query(`UPDATE "evm_account_address" SET "asked_at" = clock_timestamp()`);
    try {
      await migration.down(runner);
      // A wallet-sync that starts before the migration works with the schema it finds.
      await head(blockAt(4), null);
      await accountStore.register('Ethereum');
      expect(
        await readBalances(db, A, blockAt(4), [
          [fps, 100n],
          [wfps, 0n],
        ]),
      ).toBe(true);
      await head(blockAt(5), null);
      expect(
        await readBalances(db, A, blockAt(5), [
          [fps, 100n],
          [wfps, 0n],
        ]),
      ).toBe(true);
      expect(await save(A, blockAt(5))).toEqual([A]);
      await ask();
      expect(await accountStore.takeRequests('Ethereum')).toEqual([A]);
      // A reorg, and FPS does not answer at the other block of that height: its row stays as it was.
      const other = { ...blockAt(5), hash: hashOf(7) };
      await head(other, 4);
      expect(
        await readBalances(db, A, other, [
          [fps, null],
          [wfps, 0n],
        ]),
      ).toBe(true);
      await migration.up(runner);
    } finally {
      await runner.release();
    }
    const at = (height: number, known: boolean) => ({ height, known });
    expect(await balances()).toEqual([
      { id: native, amount: 1, ...at(5, false) },
      { id: fps, amount: 100, ...at(5, false) },
      { id: wfps, amount: 0, ...at(5, false) },
    ]);

    // Nothing new on the chain: the next request of the user has them read all the same, and no later one does.
    await source.query(
      `UPDATE "evm_address" SET "due_at" = NULL, "incomplete_reads" = 0, "synced_height" = 5 WHERE "address" = $1`,
      [A],
    );
    const isDue = async () => (await source.query(`SELECT "due_at" IS NOT NULL AS "due" FROM "evm_address"`))[0].due;
    await head(blockAt(6), null);
    await ask();
    expect(await accountStore.takeRequests('Ethereum')).toEqual([A]);
    expect(await isDue()).toBe(true);
    await readBalances(db, A, blockAt(6), [
      [fps, null],
      [wfps, 0n],
    ]);
    expect(await balances()).toEqual([
      { id: native, amount: 1, ...at(6, true) },
      { id: fps, amount: 100, ...at(5, false) },
      { id: wfps, amount: 0, ...at(6, true) },
    ]);
    await readBalances(db, A, blockAt(6), [
      [fps, 60n],
      [wfps, 0n],
    ]);
    expect((await balances())[1]).toEqual({ id: fps, amount: 60, ...at(6, true) });
    await head(blockAt(7), null);
    await source.query(`UPDATE "evm_address" SET "due_at" = NULL`);
    await ask();
    expect(await accountStore.takeRequests('Ethereum')).toEqual([A]);
    expect(await isDue()).toBe(false);
  });

  it('lets nobody call the functions of the migration of the shares', async () => {
    for (const role of [API_ROLE, SYNC_ROLE]) {
      for (const name of [TELL_ALL_FUNCTION, ...SHARES_FUNCTIONS.map((one) => one.name)]) {
        const [{ allowed }] = await source.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS "allowed"`, [
          role,
          `${name}()`,
        ]);
        expect(allowed).toBe(false);
      }
    }
  });

  it('goes with its migration and comes back', async () => {
    const migration = new DeuroFrankencoinAccount1799561200000();
    // The runner takes the later ones back first.
    const bounds = new DeuroFrankencoinBounds1799573500000();
    const reorgEvents = new DeuroFrankencoinReorgEvents1799578800000();
    const shares = new DeuroFrankencoinShares1799579400000();
    const runner = source.createQueryRunner();
    try {
      await shares.down(runner);
      await reorgEvents.down(runner);
      await bounds.down(runner);
      await migration.down(runner);
      for (const table of DEURO_FRANKENCOIN_ACCOUNT_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      expect(await runner.query('SELECT to_regproc($1) AS "fn"', [ACCOUNT_STATE_FUNCTION])).toEqual([{ fn: null }]);
      await migration.up(runner);
      await bounds.up(runner);
      await inTransaction(runner, () => reorgEvents.up(runner));
      await shares.up(runner);
      await save(A, blockAt(1), { savings: [V2, V3] });
      expect(await savings()).toHaveLength(2);
    } finally {
      await runner.release();
    }
  });
});
