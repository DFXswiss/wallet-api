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
import { SyncDatabase } from '../../../src/sync/database';
import {
  AccountState,
  DeuroFrankencoinAccountsStore,
  SavingsAccount,
} from '../../../src/sync/evm/deuro-frankencoin-accounts-store';
import { DeuroFrankencoinAccountsJob } from '../../../src/sync/evm/deuro-frankencoin-accounts.job';
import { DeuroFrankencoinStore } from '../../../src/sync/evm/deuro-frankencoin-store';
import type { EvmBlock } from '../../../src/sync/evm/evm-provider';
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
         "evm_chain_head"`,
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

  const save = (address: Hex, block: EvmBlock, changes?: Partial<AccountState>) =>
    store.save(block, [stateOf(address, block, changes)]);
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
      await save(A, blockAt(100), { savings: [V2, NO_V3] });
      await store.save(blockAt(99), [
        stateOf(A, blockAt(99), { fpsAllowance: 9n, savings: [NO_V2, V3] }),
        stateOf(B, blockAt(99)),
      ]);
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
    const page = { after: '', limit: 10 };

    it('of the open wallets that are not known at the head, each address once, page by page', async () => {
      const head = blockAt(100);
      const [never, older, moved, known, newer, closed] = [1, 2, 3, 4, 5, 6].map(addressOf);
      for (const address of [never, never, older, moved, known, newer]) {
        await account(address, 'password', 14);
      }
      await account(closed, 'prf', 16);
      await save(older, blockAt(99));
      await save(moved, { ...head, hash: hashOf(7) });
      await save(known, head);
      await save(newer, blockAt(101));
      expect(await store.openAddresses(head, page)).toEqual([never, older, moved]);
      expect(await store.openAddresses(head, { after: '', limit: 1 })).toEqual([never]);
      expect(await store.openAddresses(head, { after: never, limit: 1 })).toEqual([older]);
      expect(await store.openAddresses(head, { after: moved, limit: 1 })).toEqual([]);
    });

    it('of every wallet once, and again when its balances were read anew', async () => {
      const [never, same, changed] = [1, 2, 3].map(addressOf);
      for (const address of [never, same, changed]) {
        await account(address, 'prf', 1_000_000);
      }
      for (const [address, height] of [
        [same, 100],
        [changed, 101],
      ] as const) {
        await save(address, blockAt(100));
        await source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Ethereum', $1)`, [address]);
        await source.query(
          `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
           VALUES ('Ethereum', $1, $2, 1, $3)`,
          [address, nativeAsset('Ethereum'), height],
        );
      }
      // An address no account has any more is asked for no more.
      await save(addressOf(4), blockAt(1));
      expect(await store.outdatedAddresses(page)).toEqual([never, changed]);
      expect(await store.outdatedAddresses({ after: never, limit: 1 })).toEqual([changed]);
      await save(changed, blockAt(101));
      expect(await store.outdatedAddresses({ after: never, limit: 1 })).toEqual([]);
    });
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
    let states: DeuroFrankencoinAccountsStore;
    let job: DeuroFrankencoinAccountsJob;
    let log: MemoryLogger;

    beforeEach(async () => {
      started = await startSimulator();
      sync = SyncDatabase.connect(
        testDatabaseUrl(),
        new MemoryLogger(),
        (config) => new Pool({ ...config, options: `-c role=${SYNC_ROLE}` }),
      );
      states = new DeuroFrankencoinAccountsStore(sync);
      log = new MemoryLogger();
      const provider = started.provider('Ethereum');
      job = new DeuroFrankencoinAccountsJob({
        network: EVM_NETWORKS.Ethereum,
        store: databaseStores(sync).store,
        states,
        provider,
        restProvider: provider,
        headProvider: provider,
        blocks: null,
        isConfirmed: () => true,
        metrics: new SyncMetrics(),
        log,
        onMore: () => undefined,
      });
    });

    afterEach(async () => {
      await sync?.close();
      await started.simulator.close();
    });

    /** What the head job stores for the newest block of the chain. */
    async function storeHead(): Promise<number> {
      const { height, hash, time } = await started.provider('Ethereum').block('latest');
      await source.query('DELETE FROM "evm_chain_head"');
      await source.query(
        `INSERT INTO "evm_chain_head" ("network_id", "chain_id", "height", "hash", "block_time", "synced_at")
         VALUES ('Ethereum', 900000001, $1, $2, $3, now())`,
        [height, hash, time],
      );
      return height;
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
      const contracts = new DeuroFrankencoinStore(sync);
      await reloads.request(withAddress);
      await reloads.request(without);
      const keys = await contracts.pendingReloads();
      expect(keys).toHaveLength(2);
      const isDone = async (id: string) => (await reloads.newest(id)).doneAt !== null;

      // No head is stored, so nothing can be read; the account without an address has nothing to wait for.
      await contracts.completeReloads(await job.reload(keys));
      expect([await isDone(withAddress), await isDone(without)]).toEqual([false, true]);
      await storeHead();
      await contracts.completeReloads(await job.reload(keys));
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
