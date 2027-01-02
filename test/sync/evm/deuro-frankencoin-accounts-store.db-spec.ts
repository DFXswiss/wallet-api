import { randomUUID } from 'node:crypto';
import { Client, Pool } from 'pg';
import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import { AccountStateStore } from '../../../src/deuro-frankencoin/account-state.store';
import { stateIsKnown } from '../../../src/deuro-frankencoin/known-state';
import { CONTRACTS } from '../../../src/deuro-frankencoin/contracts';
import { ReloadStore } from '../../../src/deuro-frankencoin/reload.store';
import { EvmAddressRequests, registerEvmAddress } from '../../../src/evm/evm-address-requests';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import { LiveEventAccounts } from '../../../src/live-events/live-event-accounts';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import { ADDRESSES_PER_LOOK, LIVE_EVENTS_LIMITS } from '../../../src/live-events/live-events.hub';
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
  DeuroFrankencoinShares1799579400000,
  REORG_TABLE,
  STATE_COLUMNS,
  STATE_TRIGGERS,
  TELL_ACCOUNT_FUNCTION,
  TELL_ALL_FUNCTION,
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
  DeuroFrankencoinChangedAccountsJob,
  DeuroFrankencoinReloadsJob,
} from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import { REPLACED_HASH, recordReorg } from '../../../src/sync/evm/deuro-frankencoin-reorgs';
import { EvmBlocks } from '../../../src/sync/evm/evm-blocks';
import { EvmHeadJob } from '../../../src/sync/evm/evm-head.job';
import { lockHead } from '../../../src/sync/evm/evm-ledger-store';
import type { EvmBlock, EvmProvider } from '../../../src/sync/evm/evm-provider';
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
  fps: 5n,
  wfps: 7n,
  zchfAllowance: UNLIMITED,
  fpsAllowance: 0n,
  deuroAllowance: 0n,
  canRedeem: false,
  holdingDuration: BigInt(block.time.getTime() / 1000 - HELD_SINCE),
  savings: [NO_V2, NO_V3],
  ...changes,
});

/** How a wallet-sync of before writes a state: it does not lock the checkpoint of the block and knows no balances. */
const WRITE_WITHOUT_LOCK = `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance",
    "deuro_allowance", "can_redeem", "holding_duration", "height", "block_hash", "block_time")
  VALUES ($1, 7, 0, 0, false, 0, $2, $3, $4)
  ON CONFLICT ("address") DO UPDATE SET "zchf_allowance" = EXCLUDED."zchf_allowance", "height" = EXCLUDED."height",
    "block_hash" = EXCLUDED."block_hash", "block_time" = EXCLUDED."block_time"
  WHERE "deuro_frankencoin_account"."height" <= EXCLUDED."height"`;
const written = (address: Hex, { height, hash, time }: EvmBlock) => [address, height, hash, time];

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
         "evm_chain_head", "evm_block", "deuro_frankencoin_reorg", "frankencoin_state", "deuro_savings_state"`,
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

  /** Stores the state of the contracts at this block, as the run that hands the reloads over does; null for none. */
  async function compareAt(block: EvmBlock): Promise<EvmBlock | null> {
    const savings = { currentRatePpm: 1n, nextRatePpm: 1n, nextChange: 1n, applyChangeFails: false };
    const stored = await new DeuroFrankencoinStore(db).save({
      block,
      frankencoin: { equity: 1n, totalSupply: 1n, price: 1n },
      savings: (['v2', 'v3'] as const).map((version) => ({ version, ...savings, currentTicks: 1n, deuroEquity: 1n })),
    });
    return stored && block;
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

  /** The head job of Ethereum with a provider whose newest block is of this height and whose blocks have these hashes. */
  const headJob = (newest: number, hash: (height: number) => Hex) =>
    new EvmHeadJob({
      network: EVM_NETWORKS.Ethereum,
      chainId: 1n,
      provider: {
        block: async (at: 'latest' | number) => {
          const height = at === 'latest' ? newest : at;
          return { ...blockAt(height), hash: hash(height), parentHash: hash(height - 1) };
        },
        header: async (height: number) => ({ hash: hash(height), parentHash: hash(height - 1) }),
        fees: async () => ({ baseFee: 1n, slow: 1n, normal: 1n, fast: 1n, height: newest }),
        l1DataFee: async () => 0n,
      } as unknown as EvmProvider,
      store: new EvmStore(db),
      confirmChain: async () => undefined,
      metrics: new SyncMetrics(),
      log: new MemoryLogger(),
    });

  /** The database of a process that ends after this many more transactions. */
  const endingAfter = (count: number): SyncDatabase => {
    let left = count;
    return Object.assign(Object.create(db), {
      transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
        (left -= 1) >= 0 ? db.transaction(work) : Promise.reject(new Error('the process ended')),
    });
  };

  /** Waits until a statement waits for a lock another transaction holds. */
  const waits = () =>
    pollUntil(async () => {
      const [{ waiting }] = await source.query(
        `SELECT count(*)::integer AS "waiting" FROM pg_locks WHERE NOT "granted"`,
      );
      return waiting > 0;
    });
  const accounts = () => source.query(`SELECT * FROM "deuro_frankencoin_account" ORDER BY "address"`);
  /** The addresses whose state is answered. */
  const known = async (): Promise<Hex[]> =>
    (
      await source.query(
        `SELECT "address" FROM "deuro_frankencoin_account" s WHERE ${stateIsKnown('s')} ORDER BY "address"`,
      )
    ).map(({ address }: { address: Hex }) => address);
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
          fps_balance: '5',
          wfps_balance: '7',
          balances_hash: block.hash,
          reorgs: '0',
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

    it('with the balances of the same block, null for one whose contract did not answer', async () => {
      await save(A, blockAt(100), { fps: LARGEST, wfps: 0n });
      expect(await accounts()).toMatchObject([
        { fps_balance: LARGEST.toString(), wfps_balance: '0', balances_hash: hashOf(100) },
      ]);
      await save(A, blockAt(101), { fps: null, wfps: 3n });
      expect(await accounts()).toMatchObject([
        { fps_balance: null, wfps_balance: '3', balances_hash: hashOf(101), block_hash: hashOf(101) },
      ]);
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
             "can_redeem", "holding_duration", "height", "block_hash", "block_time", "balances_hash")
           VALUES ($1, 0, 0, 0, false, 0, $2, $3, $4, $3)`,
          [A, orphan.height, orphan.hash, orphan.time],
        );
        await writer.commitTransaction();
      } finally {
        await writer.release();
      }
      await reorganised;
      expect(await accounts()).toMatchObject([{ address: A, height: '102', reorgs: '0' }]);
      expect(await known()).toEqual([]);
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
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
      // The one of before keeps what it takes for a later block; the new one stores the state of the shorter chain.
      const head = { ...blockAt(103), hash: hashOf(7) };
      await source.query(WRITE_WITHOUT_LOCK, written(A, head));
      expect(await accounts()).toMatchObject([{ address: A, height: '105' }]);
      expect(await store.save(head, [stateOf(A, head)])).toEqual([A]);
      expect(await accounts()).toMatchObject([{ address: A, height: '103', reorgs: '1' }]);
      expect(await known()).toEqual([A]);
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
      expect(await known()).toEqual([]);
      await account(A, 'prf', 1_000_000);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
    });

    it('at a block below the reorg while that is recorded, whichever ends first, and is known', async () => {
      const block = blockAt(100);
      await checkpoint(block);
      await checkpoint(blockAt(101));
      await db.transaction(async (tx) => {
        expect(await lockHead(tx, 'Ethereum', block)).toBe(true);
        await recordReorg(db, 100);
        const inside = { query: tx.query, transaction: <T>(work: (own: Queryable) => Promise<T>) => work(tx) };
        expect(await new DeuroFrankencoinAccountsStore(inside).save(block, [stateOf(A, block)])).toEqual([A]);
      });
      expect(await known()).toEqual([A]);
    });

    it('with the rest of a reorg done by the next head when the process ended after its record', async () => {
      const chain = new EvmStore(db);
      for (const height of [100, 105]) {
        await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
      }
      await save(A, blockAt(105));
      await source.query(
        `INSERT INTO "evm_address" ("network_id", "address", "synced_height") VALUES ('Ethereum', $1, 105)`,
        [A],
      );
      const head = { ...blockAt(103), hash: hashOf(7) };
      const reorg = new EvmStore(endingAfter(1)).saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
      await expect(reorg).rejects.toThrow('the process ended');
      const rest = async () => [
        (await source.query(`SELECT "synced_height" AS "at" FROM "evm_address"`))[0].at,
        await source.query(`SELECT "number", "height", "is_done" FROM "${REORG_TABLE}" ORDER BY "number"`),
      ];
      expect(await known()).toEqual([]);
      expect(await rest()).toEqual(['105', [{ number: '1', height: '100', is_done: false }]]);
      // No block has the hash of the checkpoint above the fork, so the head job finds the reorg again.
      expect(await chain.newestCheckpoint('Ethereum')).toEqual({ height: 101, hash: REPLACED_HASH });
      // A head of another process that had looked before is enough for the rest as well.
      await chain.saveHead('Ethereum', 1n, head, { forkHeight: null, anchor: null });
      expect(await rest()).toEqual(['100', [{ number: '1', height: '100', is_done: true }]]);
      expect(await chain.checkpoints('Ethereum')).toEqual([
        { height: 103, hash: head.hash },
        { height: 100, hash: hashOf(100) },
      ]);
      expect(await store.save(head, [stateOf(A, head)])).toEqual([A]);
      expect(await known()).toEqual([A]);
    });

    it('and is not known after a stop too long to prove the chain below the new head, whatever a node answers', async () => {
      const chain = new EvmStore(db);
      await account(A, 'prf', 1_000_000);
      for (const height of [90, 105]) {
        await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
      }
      await save(A, blockAt(105));
      expect(await known()).toEqual([A]);
      // The blocks above 90 were replaced meanwhile, and the node asked for 105 is still on the replaced chain.
      const now = (height: number) => (height > 90 && height !== 105 ? hashOf(1_000_000 + height) : hashOf(height));
      await headJob(506, now).run();
      expect(await chain.checkpoints('Ethereum')).toEqual([
        { height: 506, hash: now(506) },
        { height: 90, hash: hashOf(90) },
      ]);
      expect(await known()).toEqual([]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
    });

    /**
     * More than 400 blocks are between the stored head and the new one, and every block above 20 was replaced. The node
     * that is asked for the heights of the checkpoints is still on the replaced chain, so 30 is kept without a proof.
     */
    it('and is not known at a checkpoint kept after such a stop without a proof, nor below it', async () => {
      const chain = new EvmStore(db);
      await account(A, 'prf', 1_000_000);
      for (const height of [10, 30, 105]) {
        await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
      }
      await save(A, blockAt(30));
      await save(B, blockAt(10));
      expect(await compareAt(blockAt(30))).not.toBeNull();
      await source.query(
        `INSERT INTO "evm_address" ("network_id", "address", "synced_height") VALUES ('Ethereum', $1, 105)`,
        [A],
      );
      const isNamed = (height: number) => height <= 20 || height === 30 || height === 105;
      const now = (height: number) => hashOf(isNamed(height) ? height : 1_000_000 + height);
      await headJob(506, now).run();
      // The account data of the network goes back to that checkpoint and no further.
      expect((await chain.checkpoints('Ethereum')).map(({ height }) => height)).toEqual([506, 30, 10]);
      expect(await source.query(`SELECT "synced_height" AS "at" FROM "evm_address"`)).toEqual([{ at: '30' }]);
      expect(await known()).toEqual([]);
      for (const table of ['frankencoin_state', 'deuro_savings_state']) {
        expect(await source.query(`SELECT "height" FROM "${table}"`)).toEqual([]);
      }
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
      // What was read at that checkpoint and ends only now is not stored either.
      expect(await store.save(blockAt(30), [stateOf(A, blockAt(30))])).toBeNull();
      expect(await compareAt(blockAt(30))).toBeNull();
      const head = { ...blockAt(506), hash: now(506) };
      expect(await store.save(head, [stateOf(A, head)])).toEqual([A]);
      expect(await compareAt(head)).toEqual(head);
      expect(await known()).toEqual([A]);
    });

    it('at such a checkpoint by a write that is open while the stop is recorded, which waits and takes it back', async () => {
      const block = blockAt(30);
      await checkpoint(block);
      await checkpoint(blockAt(105));
      let recorded: Promise<void>;
      await db.transaction(async (tx) => {
        expect(await lockHead(tx, 'Ethereum', block)).toBe(true);
        recorded = recordReorg(db, 30, false);
        await waits();
        const inside = { query: tx.query, transaction: <T>(work: (own: Queryable) => Promise<T>) => work(tx) };
        expect(await new DeuroFrankencoinAccountsStore(inside).save(block, [stateOf(A, block)])).toEqual([A]);
      });
      await recorded;
      expect(await known()).toEqual([]);
      const records = () =>
        source.query(
          `SELECT "height"::integer AS "known", "fork_height"::integer AS "fork" FROM "${REORG_TABLE}" ORDER BY "number"`,
        );
      expect(await records()).toEqual([{ known: 0, fork: 30 }]);
      // A later reorg that goes deeper, with its end proven: what is read at a shorter chain is stored again.
      await recordReorg(db, 20);
      expect(await records()).toEqual([
        { known: 0, fork: 20 },
        { known: 20, fork: 20 },
      ]);
      expect(await save(A, { ...blockAt(25), hash: hashOf(7) })).toEqual([A]);
      expect(await known()).toEqual([A]);
    });

    it('by the sync service, and only read by wallet-api', async () => {
      const record = `INSERT INTO "${REORG_TABLE}" ("number", "height", "fork_height") VALUES (1, 1, 1)`;
      for (const sql of [record, `UPDATE "${REORG_TABLE}" SET "height" = 0`]) {
        expect(await asRole(SYNC_ROLE, sql)).toBe('ok');
        expect(await asRole(API_ROLE, sql)).toContain('permission denied');
      }
      expect(await asRole(API_ROLE, `SELECT * FROM "${REORG_TABLE}"`)).toBe('ok');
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
        for (const name of [ACCOUNT_STATE_FUNCTION, CHECKPOINT_GUARD, TELL_ACCOUNT_FUNCTION, TELL_ALL_FUNCTION]) {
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
        { address: above, height: '105', fps_allowance: '9' },
      ]);
      expect(await known()).toEqual([below]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [above], next: '' });
      expect(await store.save(head, [stateOf(above, head)])).toEqual([above]);
      expect(await accounts()).toMatchObject([{ height: '100' }, { height: '103', fps_allowance: '0' }]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });
    });

    it('of an open and of a closed wallet again when a wallet-sync of before wrote over the balances', async () => {
      const head = blockAt(100);
      await account(A, 'prf');
      await account(B, 'password', 1_000_000);
      for (const address of [A, B]) {
        await save(address, blockAt(99));
      }
      await checkpoint(head);
      for (const address of [A, B]) {
        await source.query(WRITE_WITHOUT_LOCK, written(address, head));
      }
      // The row has the head, and the balances are of the block before.
      expect(await accounts()).toMatchObject(Array(2).fill({ height: '100', balances_hash: hashOf(99) }));
      expect(await store.openDue(head, [A])).toEqual({ closed: [], due: [A] });
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [B], next: '' });
      await store.save(head, [stateOf(A, head), stateOf(B, head)]);
      expect(await store.openDue(head, [A])).toEqual({ closed: [], due: [] });
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });
    });

    it('page by page however many accounts there are, and prints how long the statements take', async () => {
      const count = 100 * CLOSED_PAGE;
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
      await checkpoint(blockAt(100));
      await source.query(
        `INSERT INTO "deuro_frankencoin_account" ("address", "zchf_allowance", "fps_allowance", "deuro_allowance",
           "can_redeem", "holding_duration", "height", "block_hash", "block_time", "fps_balance", "wfps_balance",
           "balances_hash")
         SELECT ${hex('n')}, 0, 0, 0, false, 0, 100, $2, now(), 5, 7, $2 FROM generate_series(1, $1::integer) n`,
        [count, hashOf(100)],
      );
      await source.query(
        `INSERT INTO "evm_address" ("network_id", "address", "synced_height")
         SELECT 'Ethereum', ${hex('n')}, 100 FROM generate_series(1, $1::integer) n`,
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
      expect(pages).toBe(101);
      const head = { ...blockAt(101), hash: hashOf(7) };
      // All accounts were asked for at one moment, over several pages.
      const { addresses: open } = await timed('requestedSince', () => store.requestedSince(EVER));
      expect([open.length, new Set(open).size]).toEqual([20 * REQUESTED_PAGE, 20 * REQUESTED_PAGE]);
      expect((await timed('openDue', () => store.openDue(head, open.slice(0, 160)))).due).toHaveLength(160);
      const next = blockAt(102);
      await checkpoint(next);
      const batch = Array.from({ length: ADDRESSES_PER_READ }, (_, index) => stateOf(addressOf(index + 1), next));
      await timed('save', () => store.save(next, batch));
      const rates = (['v2', 'v3'] as const).map((version) => ({
        version,
        currentRatePpm: 1n,
        nextRatePpm: 1n,
        nextChange: 1n,
        applyChangeFails: false,
        currentTicks: 1n,
        deuroEquity: 1n,
      }));
      const contracts = { block: next, frankencoin: { equity: 1n, totalSupply: 1n, price: 1n }, savings: rates };
      expect(await timed('save of the contracts', () => new DeuroFrankencoinStore(db).save(contracts))).not.toBeNull();
      await timed('registration', () => account(addressOf(count)));
      const first = (await source.query('SELECT "wallet_account_id" AS "id" FROM "evm_account_address" LIMIT 1'))[0].id;
      await timed('GET account', () => new AccountStateStore(source).account(first));
      // Each transaction of the reorg and each of their statements, as the head job sends them, with every trigger.
      const parts = ['reorg recorded', 'account data of the reorg'];
      const reorganise: SyncDatabase = Object.assign(Object.create(db), {
        transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
          timed(parts.shift(), () =>
            db.transaction((tx) =>
              work({ query: (sql, params) => timed('statement of the reorg', () => tx.query(sql, params)) }),
            ),
          ),
      });
      await timed('reorg', () =>
        new EvmStore(reorganise).saveHead('Ethereum', 1n, blockAt(50), { forkHeight: 50, anchor: null }),
      );
      expect([parts, await known()]).toEqual([[], []]);
      // The same with thousands of reorgs behind it, which is years of them.
      await source.query(
        `INSERT INTO "${REORG_TABLE}" ("number", "height", "fork_height", "is_done")
         SELECT n, 50, 50, true FROM generate_series(2, 5000) n`,
      );
      // And with as many checkpoints as a day leaves, all of them kept without a proof.
      await source.query(
        `INSERT INTO "evm_block" ("network_id", "height", "hash")
         SELECT 'Ethereum', 1000 + n, '0x' || lpad(to_hex(1000 + n), 64, '0') FROM generate_series(1, 7000) n`,
      );
      await timed('reorg recorded without a proof', () => recordReorg(db, 7_900, false));
      await timed('reorg recorded after 5,000', () => recordReorg(db, 49));
      await timed('closedAddresses after 5,000', () => store.closedAddresses('', 40));
      const migration = new DeuroFrankencoinShares1799579400000();
      const runner = source.createQueryRunner();
      // The next head ends the reorg that was only recorded.
      await new EvmStore(db).saveHead('Ethereum', 1n, blockAt(50), { forkHeight: null, anchor: null });
      try {
        await runner.startTransaction();
        await timed('migration back', () => migration.down(runner));
        await runner.commitTransaction();
        await runner.startTransaction();
        await timed('migration', () => migration.up(runner));
        await runner.commitTransaction();
      } finally {
        await runner.release();
      }
      // As many streams as a process has, half of them of accounts that share one address with as many others again.
      const shared = addressOf(count + 1);
      await source.query(
        `WITH accounts AS (
           INSERT INTO "wallet_account" ("id") SELECT gen_random_uuid() FROM generate_series(1, $1::integer) RETURNING "id"
         )
         INSERT INTO "evm_account_address" ("wallet_account_id", "address") SELECT "id", $2 FROM accounts`,
        [count, shared],
      );
      const half = LIVE_EVENTS_LIMITS.perProcess / 2;
      const streams: { id: string }[] = await source.query(
        `(SELECT "wallet_account_id" AS "id" FROM "evm_account_address" WHERE "address" <= $1)
         UNION ALL (SELECT "wallet_account_id" FROM "evm_account_address" WHERE "address" = $2 LIMIT $3)`,
        [addressOf(half), shared, half],
      );
      const ids = streams.map(({ id }) => id);
      expect(ids).toHaveLength(LIVE_EVENTS_LIMITS.perProcess);
      const live = new LiveEventAccounts(source);
      const page = Array.from({ length: ADDRESSES_PER_LOOK }, (_, index) => addressOf(index + 1));
      const lookFor = (addresses: Hex[]) => timed('accounts of changed addresses', () => live.having(addresses, ids));
      expect((await lookFor(page)).sort()).toEqual(ids.slice(0, half).sort());
      expect((await lookFor([shared])).sort()).toEqual(ids.slice(half).sort());
      expect(await lookFor([...page.slice(1), shared])).toHaveLength(2 * half - 1);
      console.log(`state per address, longest time in ms of ${count} addresses ${JSON.stringify(times)}`);
      // The hook of the next test would delete them row by row, longer than a hook may take.
      await source.query('TRUNCATE "wallet_account" CASCADE');
    }, 120_000);
  });

  describe('tells the accounts', () => {
    let listen: Client;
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
    const eventsOf = (...subjects: string[]) => subjects.map((subject) => `${subject}:deuroFrankencoin`).sort();

    it('that have the address when the event arrives, a PRF and a password account alike, and no other', async () => {
      const both = [await account(A, 'prf'), await account(A, 'password')];
      const other = await account(B);
      const none = await account(null);
      expect(await during(() => save(A, blockAt(1), { savings: [V2, V3] }))).toEqual(eventsOf(A));
      expect(await during(() => save(B, blockAt(1)))).toEqual(eventsOf(B));
      const streams = [...both, other, none];
      const live = new LiveEventAccounts(source);
      expect((await live.having([A], streams)).sort()).toEqual(both.sort());
      expect((await live.having([A, B], [both[0], other])).sort()).toEqual([both[0], other].sort());
    });

    it('of the address of an account itself, once, and not when it is stored again', async () => {
      const id = await account(null);
      expect(await during(() => registerEvmAddress(source, id, A))).toEqual(eventsOf(id));
      expect(await during(() => registerEvmAddress(source, id, A))).toEqual([]);
    });

    it('all at once of a reorg that takes states back, and once of each next one with the same values', async () => {
      await save(A, blockAt(1));
      for (const address of [A, B]) {
        await save(address, blockAt(2), { savings: [V2, V3] });
      }
      expect(await during(() => recordReorg(db, 1))).toEqual(eventsOf('*'));
      // The rest of the reorg tells nobody again.
      const rest = { forkHeight: null as null, anchor: null as null };
      expect(await during(() => new EvmStore(db).saveHead('Ethereum', 1n, blockAt(1), rest))).toEqual(['*:evmHead']);
      const other = { ...blockAt(2), hash: hashOf(7) };
      expect(await during(() => save(A, other, { savings: [V2, V3] }))).toEqual(eventsOf(A));
      // Another block alone is no change of the answer.
      expect(await during(() => save(A, blockAt(3), { savings: [V2, V3] }))).toEqual([]);
    });

    it('once of a state a wallet-sync of before wrote over, which is not known then, and of the next one', async () => {
      await save(A, blockAt(1), { zchfAllowance: 7n, holdingDuration: 0n });
      await checkpoint(blockAt(2));
      const before = (block: EvmBlock) => during(() => source.query(WRITE_WITHOUT_LOCK, written(A, block)));
      expect(await before(blockAt(2))).toEqual(eventsOf(A));
      const fresh = { zchfAllowance: 7n, holdingDuration: 0n };
      expect(await during(() => save(A, blockAt(2), fresh))).toEqual(eventsOf(A));
      // Its reorg and its next state, without any help of its own.
      const reorg = () => source.query(`UPDATE "deuro_frankencoin_account" SET "height" = 0`);
      expect(await during(reorg)).toEqual(eventsOf('*'));
      expect(await during(() => save(A, blockAt(2), fresh))).toEqual(eventsOf(A));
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
      ['the balance of FPS', { fps: 6n }],
      ['the balance of FPS, which is gone', { fps: 0n }],
      ['the balance of FPS, whose contract did not answer', { fps: null }],
      ['the balance of WFPS', { wfps: 6n }],
      ['the balance of WFPS, whose contract did not answer', { wfps: null }],
      ['the start of the holding time', { holdingDuration: 1n }],
      ['the saved amount', { savings: [{ ...V2, saved: 1n }, V3] }],
      ['the interest', { savings: [V2, { ...V3, accruedInterest: 4n }] }],
      ['the interest set aside', { savings: [V2, { ...V3, claimableInterest: 4n }] }],
      ['what happens to interest', { savings: [V2, { ...V3, nonCompounding: false }] }],
      ['the savings, which are gone', { savings: [NO_V2, V3] }],
      ['everything', { zchfAllowance: 1n, canRedeem: true, savings: [NO_V2, NO_V3] }],
    ])('once of a change of %s, and of the way back', async (_case, change) => {
      const before = { savings: [V2, V3] };
      await save(A, blockAt(1), before);
      expect(await during(() => save(A, blockAt(2), { ...before, ...change }))).toEqual(eventsOf(A));
      expect(await during(() => save(A, blockAt(3), before))).toEqual(eventsOf(A));
    });

    it('of the same values once they are fresh again', async () => {
      await save(A, blockAt(1, 90_000));
      expect(await during(() => save(A, blockAt(2, 80_000)))).toEqual([]);
      expect(await during(() => save(A, blockAt(3)))).toEqual(eventsOf(A));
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

    const endReloads = async (keys: readonly string[], block: EvmBlock) =>
      void (await states.completeReloads(keys, block));
    /** What a good run of the contract state hands over: all that is pending, and the head it stored the state at. */
    const handOver = async (to: DeuroFrankencoinReloadsJob): Promise<EvmBlock> => {
      const block = await compareAt(await contracts.head());
      to.compared(await contracts.pendingReloads(), block);
      return block;
    };
    const replaceHead = async (forkHeight: number): Promise<void> => {
      started.simulator.chain('Ethereum').reorg(1);
      const head = await started.provider('Ethereum').block('latest');
      const change = { forkHeight, anchor: null as null };
      await databaseStores(sync).chainStore.saveHead('Ethereum', 900_000_001n, head, change);
    };
    const reloadsJobOf = (own: AccountStatesDependencies) => new DeuroFrankencoinReloadsJob({ ...own, endReloads });
    const endReorgs = () => source.query(`UPDATE "deuro_frankencoin_reorg" SET "is_done" = true`);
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

    it('with the block that changed it, before the round of all open wallets comes to it', async () => {
      await account(A, 'password');
      await account(B, 'prf', 60);
      const blocks = new EvmBlocks(deps.provider);
      const changed = new DeuroFrankencoinChangedAccountsJob({ ...deps, blocks });
      const chain = started.simulator.chain('Ethereum');
      await storeHead();
      await changed.run();
      expect(await accounts()).toEqual([]);
      for (const address of [A, B]) {
        chain.deposit(address, CONTRACTS.fps.address.toLowerCase() as Hex, 9n);
      }
      chain.mine();
      const height = await storeHead();
      await changed.run();
      expect(await accounts()).toMatchObject([{ address: A, height: String(height), fps_balance: '9' }]);
      expect(log.entries).toEqual([]);
    });

    async function reloadsEndWithTheirState(): Promise<void> {
      const [withAddress, without] = [await account(A, 'prf', 60), await account(null, 'password')];
      const reloads = new ReloadStore(source);
      await reloads.request(withAddress);
      await reloads.request(without);
      expect(await contracts.pendingReloads()).toHaveLength(2);
      const isDone = async (id: string) => (await reloads.newest(id)).doneAt !== null;
      await storeHead();

      // The address cannot be read; the account without one has nothing more to wait for.
      const failing = Object.assign(Object.create(deps.provider), {
        read: () => Promise.reject(new Error('no answer')),
      });
      const failed = reloadsJobOf({ ...deps, provider: failing });
      await handOver(failed);
      await expect(failed.run()).rejects.toThrow('no answer');
      expect([await isDone(withAddress), await isDone(without)]).toEqual([false, true]);
      await handOver(reloadsJob);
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
      const provider = started.provider('Ethereum');
      let parts = 0;
      // The second part answers only once the first one is stored and a reorg has taken its block back.
      const read: EvmProvider['read'] = async (...call) => {
        const isSecond = (parts += 1) === 2;
        const answer = await provider.read(...call);
        if (isSecond) {
          await pollUntil(async () => (await accounts()).length === ADDRESSES_PER_READ);
          await replaceHead(height - 1);
        }
        return answer;
      };
      const job = reloadsJobOf({ ...deps, provider: Object.create(provider, { read: { value: read } }) });
      await handOver(job);
      await job.run();
      expect(parts).toBe(2);
      expect([(await accounts()).length, await known()]).toEqual([ADDRESSES_PER_READ, []]);
      expect(await done(ids)).toEqual([]);
      // Still pending: the next run reads them at the new head and ends them.
      await handOver(job);
      await job.run();
      expect(await done(ids)).toEqual(ids);
    });

    /** A reorg takes the compared state back before the address is read, and no node answers the next comparison. */
    it.each(['prf', 'password'] as const)(
      'with no reload of a %s account ended on a new chain whose contracts were not read, with an address or without',
      async (protection) => {
        const ids = [await account(A, protection, 60), await account(null, protection)];
        for (const id of ids) {
          await new ReloadStore(source).request(id);
        }
        const height = await storeHead();
        const replaced = await handOver(reloadsJob);
        await replaceHead(height - 1);
        await reloadsJob.run();
        // The address is read at the new head and known there, and the contracts have no state.
        expect([await known(), (await accounts())[0].block_hash]).toEqual([[A], (await contracts.head()).hash]);
        expect(await source.query(`SELECT 1 FROM "frankencoin_state"`)).toEqual([]);
        expect(await done(ids)).toEqual([]);
        // Nor does the state of the new chain end what was compared on the replaced one: another run does.
        const keys = await contracts.pendingReloads();
        const head = await compareAt(await contracts.head());
        expect(await states.completeReloads(keys, replaced)).toEqual([]);
        expect(await done(ids)).toEqual([]);
        reloadsJob.compared(keys, head);
        await reloadsJob.run();
        expect(await done(ids)).toEqual(ids);
      },
    );

    it.each(['prf', 'password'] as const)(
      'with no reload of a %s account ended while the state of the contracts is gone, no answer or too old',
      async (protection) => {
        const ids = [await account(A, protection), await account(null, protection)];
        for (const id of ids) {
          await new ReloadStore(source).request(id);
        }
        const keys = await contracts.pendingReloads();
        const [compared, later] = [blockAt(100), blockAt(101)];
        await save(A, compared);
        // The compared block stays on the chain in each of these.
        expect(await states.completeReloads(keys, compared)).toEqual([]);
        await compareAt({ ...compared, time: new Date(Date.now() - 62_000) });
        expect(await states.completeReloads(keys, compared)).toEqual([]);
        // A wallet-sync of before writes a fresh one, at the compared height or above it, whether a reorg is unfinished,
        // finished or none came.
        for (const reorg of [async () => undefined, () => recordReorg(db, 100), () => endReorgs()]) {
          await reorg();
          for (const height of [100, 101]) {
            await compareAt(compared);
            await source.query(`UPDATE "frankencoin_state" SET "height" = $1, "block_time" = now()`, [height]);
            expect(await states.completeReloads(keys, compared)).toEqual([]);
          }
        }
        // The state of a later block of the same chain is as good.
        await checkpoint(later);
        await compareAt(later);
        expect(await states.completeReloads(keys, compared)).toHaveLength(2);
        expect(await done(ids)).toEqual(ids);
      },
    );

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
      const compared = await compareAt(blockAt(102));
      // Another transaction holds the rows when the end begins, until the state of B is too old.
      const holder = source.createQueryRunner();
      await holder.startTransaction();
      let ended: Promise<string[]>;
      try {
        await holder.query(`SELECT 1 FROM "deuro_frankencoin_reload" FOR UPDATE`);
        ended = states.completeReloads(keys, compared);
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
      // One without the balances of its block, as a wallet-sync of before writes it, ends none.
      await checkpoint(blockAt(103));
      await source.query(WRITE_WITHOUT_LOCK, written(B, blockAt(103)));
      expect(await states.completeReloads(keys, compared)).toEqual([]);
      // A new state of both ends them. What is done already, or was asked for again, stays as it is.
      await save(B, blockAt(103));
      await save(addressOf(3), blockAt(103));
      await new ReloadStore(source).request(fresh);
      expect(await states.completeReloads(keys, compared)).toHaveLength(2);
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

  describe('beside the migration of the balances', () => {
    const migration = new DeuroFrankencoinShares1799579400000();

    /** Runs this while the migration has not run yet, then runs it. */
    async function before(work: () => Promise<unknown>): Promise<void> {
      const runner = source.createQueryRunner();
      try {
        await runner.startTransaction();
        await migration.down(runner);
        await runner.commitTransaction();
        await work();
      } finally {
        await runner.startTransaction();
        await migration.up(runner);
        await runner.commitTransaction();
        await runner.release();
      }
    }

    it('is stored and read before it has run, and read again after it, each wallet once', async () => {
      const head = blockAt(100);
      const ids = [await account(A, 'prf'), await account(B, 'password', 1_000_000)];
      // The same sync service runs on when the migration is taken back, and when it runs again.
      const own = new DeuroFrankencoinAccountsStore(db);
      await checkpoint(blockAt(99));
      expect(await own.save(blockAt(99), [stateOf(A, blockAt(99)), stateOf(B, blockAt(99))])).toEqual([A, B]);
      expect(await accounts()).toMatchObject(Array(2).fill({ fps_balance: '5', balances_hash: hashOf(99) }));
      await before(async () => {
        await checkpoint(head);
        expect(await own.save(head, [stateOf(A, head), stateOf(B, head)])).toEqual([A, B]);
        expect(Object.keys((await accounts())[0])).not.toEqual(expect.arrayContaining([...STATE_COLUMNS]));
        // Nothing is asked for again and again, and a reload ends.
        expect(await own.openDue(head, [A])).toEqual({ closed: [], due: [] });
        expect(await own.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });
        await new ReloadStore(source).request(ids[0]);
        const keys = await new DeuroFrankencoinStore(db).pendingReloads();
        expect(await own.completeReloads(keys, await compareAt(head))).toHaveLength(1);
      });
      expect(await accounts()).toMatchObject(Array(2).fill({ height: '100', fps_balance: null, balances_hash: null }));
      expect(await own.openDue(head, [A])).toEqual({ closed: [], due: [A] });
      expect(await own.closedAddresses('', 10)).toEqual({ addresses: [B], next: '' });
      expect(await own.save(head, [stateOf(A, head), stateOf(B, head)])).toEqual([A, B]);
      expect(await accounts()).toMatchObject(Array(2).fill({ fps_balance: '5', balances_hash: head.hash }));
      expect(await own.openDue(head, [A])).toEqual({ closed: [], due: [] });
      expect(await own.closedAddresses('', 10)).toEqual({ addresses: [], next: '' });
    });

    it('has a reorg before it, in the transaction of the new head, and its states are read again after it', async () => {
      const chain = new EvmStore(db);
      const head = { ...blockAt(103), hash: hashOf(7) };
      await account(A, 'prf', 1_000_000);
      await before(async () => {
        await chain.saveHead('Ethereum', 1n, blockAt(100), { forkHeight: null, anchor: null });
        await chain.saveHead('Ethereum', 1n, blockAt(105), { forkHeight: null, anchor: null });
        await store.save(blockAt(105), [stateOf(A, blockAt(105))]);
        await chain.saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
        expect(await chain.checkpoints('Ethereum')).toMatchObject([{ height: 103 }, { height: 100 }]);
        expect(await store.save(blockAt(105), [stateOf(A, blockAt(105))])).toBeNull();
      });
      expect(await known()).toEqual([]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
      expect(await store.save(head, [stateOf(A, head)])).toEqual([A]);
      expect(await known()).toEqual([A]);
    });

    /**
     * A reorg begins before the migration and waits for a write that holds the replaced block. Meanwhile the migration
     * commits, and that write stores a state with balances: the record of the reorg has to take it back.
     */
    it('takes a state back that is stored with balances while a reorg of before it waits', async () => {
      const chain = new EvmStore(db);
      await account(A, 'prf', 1_000_000);
      const [orphan, head] = [blockAt(105), { ...blockAt(103), hash: hashOf(7) }];
      let reorganised: Promise<void>;
      let commit: () => void;
      let writing: Promise<void>;
      await before(async () => {
        for (const block of [blockAt(100), orphan]) {
          await chain.saveHead('Ethereum', 1n, block, { forkHeight: null, anchor: null });
        }
        const mayWrite = new Promise<void>((resolve) => (commit = resolve));
        await new Promise<void>((resolve) => {
          writing = db.transaction(async (tx) => {
            expect(await lockHead(tx, 'Ethereum', orphan)).toBe(true);
            resolve();
            await mayWrite;
            const inside = { query: tx.query, transaction: <T>(work: (own: Queryable) => Promise<T>) => work(tx) };
            expect(await new DeuroFrankencoinAccountsStore(inside).save(orphan, [stateOf(A, orphan)])).toEqual([A]);
          });
        });
        reorganised = chain.saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
        await waits();
      });
      // The migration has committed, and the reorg still waits.
      commit();
      await Promise.all([writing, reorganised]);
      expect(await accounts()).toMatchObject([{ address: A, height: '105', balances_hash: orphan.hash }]);
      expect(await source.query(`SELECT "height", "is_done" FROM "${REORG_TABLE}"`)).toEqual([
        { height: '100', is_done: true },
      ]);
      expect(await known()).toEqual([]);
      expect(await store.closedAddresses('', 10)).toEqual({ addresses: [A], next: '' });
    });

    it.each([
      ['never ran', false],
      ['commits right after the look for it', true],
    ])(
      'leaves a reorg to the next head when the process ended after its first part and the migration %s',
      async (_case, runs) => {
        const chain = new EvmStore(db);
        await account(A, 'prf', 1_000_000);
        for (const height of [80, 100, 105]) {
          await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
        }
        await source.query(
          `INSERT INTO "evm_address" ("network_id", "address", "synced_height") VALUES ('Ethereum', $1, 105)`,
          [A],
        );
        const migration = new DeuroFrankencoinShares1799579400000();
        const runner = source.createQueryRunner();
        const inTransaction = async (work: () => Promise<void>) => {
          await runner.startTransaction();
          await work();
          await runner.commitTransaction();
        };
        const other = (height: number) => (height > 100 ? hashOf(1_000_000 + height) : hashOf(height));
        let hasRun = true;
        try {
          await inTransaction(() => migration.down(runner));
          hasRun = false;
          const ending = endingAfter(1);
          const own: SyncDatabase = Object.assign(Object.create(db), {
            transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
              ending.transaction((tx) =>
                work({
                  query: async <R>(sql: string, params?: readonly unknown[]) => {
                    const rows = await tx.query<R>(sql, params);
                    if (runs && !hasRun && sql.includes('pg_class')) {
                      await inTransaction(() => migration.up(runner));
                      hasRun = true;
                    }
                    return rows;
                  },
                }),
              ),
          });
          const head = { ...blockAt(106), hash: other(106) };
          const reorg = new EvmStore(own).saveHead('Ethereum', 1n, head, { forkHeight: 100, anchor: null });
          await expect(reorg).rejects.toThrow('the process ended');
          expect(hasRun).toBe(runs);
          // No write at the replaced block comes after it, and nothing but the checkpoint tells of the reorg.
          expect(await store.save(blockAt(105), [stateOf(A, blockAt(105))])).toBeNull();
          await headJob(107, other).run();
          expect(await chain.checkpoints('Ethereum')).toEqual([
            { height: 107, hash: other(107) },
            { height: 100, hash: hashOf(100) },
            { height: 80, hash: hashOf(80) },
          ]);
          expect(await source.query(`SELECT "synced_height" AS "at" FROM "evm_address"`)).toEqual([{ at: '100' }]);
        } finally {
          if (!hasRun) {
            await inTransaction(() => migration.up(runner));
          }
          await runner.release();
        }
      },
    );

    it('stays while a reorg is unfinished or is being recorded, and goes once the next head has ended it', async () => {
      const chain = new EvmStore(db);
      const migration = new DeuroFrankencoinShares1799579400000();
      for (const height of [100, 105]) {
        await chain.saveHead('Ethereum', 1n, blockAt(height), { forkHeight: null, anchor: null });
      }
      await source.query(
        `INSERT INTO "evm_address" ("network_id", "address", "synced_height") VALUES ('Ethereum', $1, 105)`,
        [A],
      );
      const runner = source.createQueryRunner();
      const back = async () => {
        await runner.startTransaction();
        try {
          await migration.down(runner);
          await runner.commitTransaction();
        } catch (error) {
          await runner.rollbackTransaction();
          throw error;
        }
      };
      try {
        // It begins while the record is not committed, and waits for it.
        let refused: Promise<void>;
        await db.transaction(async (tx) => {
          await recordReorg({ transaction: (work) => work(tx) }, 100);
          refused = expect(back()).rejects.toThrow('A reorg of Ethereum is unfinished');
          await waits();
        });
        await refused;
        await expect(back()).rejects.toThrow('A reorg of Ethereum is unfinished');
        // Nothing of it is gone, and the next head does what the record asks for.
        const head = { ...blockAt(103), hash: hashOf(7) };
        await chain.saveHead('Ethereum', 1n, head, { forkHeight: null, anchor: null });
        expect(await source.query(`SELECT "synced_height" AS "at" FROM "evm_address"`)).toEqual([{ at: '100' }]);
        await back();
        expect(await source.query(`SELECT to_regclass('${REORG_TABLE}') AS "table"`)).toEqual([{ table: null }]);
        await runner.startTransaction();
        await migration.up(runner);
        await runner.commitTransaction();
      } finally {
        await runner.release();
      }
    });

    it('waits for the write of a state and the registration that are open, and for nothing else', async () => {
      const id = await account(null);
      const block = blockAt(100);
      await checkpoint(block);
      let commits: (() => Promise<void>)[] = [];
      const runners = [source.createQueryRunner(), source.createQueryRunner()];
      try {
        await before(async () => {
          for (const runner of runners) {
            await runner.startTransaction();
          }
          await runners[0].query(WRITE_WITHOUT_LOCK, written(A, block));
          await registerEvmAddress(runners[1], id, A);
          commits = runners.map((runner) => () => runner.commitTransaction());
          // The migration begins behind this work, and then waits for both, one after the other.
          void waits().then(commits[0]).then(waits).then(commits[1]);
        });
      } finally {
        for (const runner of runners) {
          await runner.release();
        }
      }
      expect(await accounts()).toMatchObject([{ address: A, balances_hash: null }]);
      expect(await save(A, block)).toEqual([A]);
    });

    it('goes with it and comes back', async () => {
      const names = STATE_TRIGGERS.map(({ name }) => name).sort();
      const found = async () =>
        (
          await source.query(`SELECT "tgname" AS "name" FROM pg_trigger WHERE "tgname" = ANY($1) ORDER BY 1`, [names])
        ).map(({ name }: { name: string }) => name);
      expect(await found()).toEqual(names);
      await before(async () => {
        expect(await found()).toEqual([]);
        for (const name of [TELL_ALL_FUNCTION, TELL_ACCOUNT_FUNCTION]) {
          expect(await source.query('SELECT to_regproc($1) AS "fn"', [name])).toEqual([{ fn: null }]);
        }
      });
      expect(await found()).toEqual(names);
    });
  });

  it('goes with its migration and comes back', async () => {
    const migration = new DeuroFrankencoinAccount1799561200000();
    // The runner takes the later one back first.
    const bounds = new DeuroFrankencoinBounds1799573500000();
    const shares = new DeuroFrankencoinShares1799579400000();
    const runner = source.createQueryRunner();
    /** The columns of the state, and every trigger and function that tells of it. */
    const schema = async () => [
      await runner.query(
        `SELECT attname, format_type(atttypid, atttypmod) AS "type", attnotnull FROM pg_attribute
         WHERE attrelid = '"deuro_frankencoin_account"'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attname`,
      ),
      await runner.query(
        `SELECT pg_get_triggerdef("oid") AS "trigger" FROM pg_trigger
         WHERE NOT tgisinternal AND tgrelid::regclass::text = ANY($1) ORDER BY 1`,
        [[...DEURO_FRANKENCOIN_ACCOUNT_TABLES, 'evm_account_address']],
      ),
      await runner.query(
        `SELECT proname, regexp_replace(prosrc, '\\s+', ' ', 'g') AS "body", proacl::text FROM pg_proc
         WHERE proname LIKE 'deuro_frankencoin_%' ORDER BY proname`,
      ),
    ];
    try {
      await shares.down(runner);
      const after = await schema();
      await bounds.down(runner);
      await migration.down(runner);
      for (const table of DEURO_FRANKENCOIN_ACCOUNT_TABLES) {
        expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
      }
      expect(await runner.query('SELECT to_regproc($1) AS "fn"', [ACCOUNT_STATE_FUNCTION])).toEqual([{ fn: null }]);
      await migration.up(runner);
      await bounds.up(runner);
      // Taken back, the migration of the balances leaves nothing behind and nothing changed.
      expect(after).toEqual(await schema());
      await shares.up(runner);
      await save(A, blockAt(1), { savings: [V2, V3] });
      expect(await savings()).toHaveLength(2);
    } finally {
      await runner.release();
    }
  });
});
