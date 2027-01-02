import type { ConfigService } from '@nestjs/config';
import { DataSource, QueryRunner } from 'typeorm';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { API_ROLE } from '../../../src/database/database-roles';
import type { Queryable } from '../../../src/database/read-snapshot';
import { EvmAccountService } from '../../../src/evm/evm-account.service';
import { EvmAddressRequests } from '../../../src/evm/evm-address-requests';
import { ADDRESS_ASKED, EVM_ADDRESS_CHANNEL } from '../../../src/evm/evm-channels';
import type { Hex } from '../../../src/evm/evm-hex';
import type { EvmNetworkId } from '../../../src/evm/evm-networks';
import type { EvmPayments } from '../../../src/evm/evm-payments';
import { EvmMovementPosition, EvmReadStore } from '../../../src/evm/evm-read.store';
import { EvmReceive1799548800000 } from '../../../src/migrations/1799548800000-EvmReceive';
import { EvmSend1799580120000 } from '../../../src/migrations/1799580120000-EvmSend';
import { rollBackAccounts } from '../../../src/sync/evm/evm-ledger-store';
import { TRANSFERS_OFF } from '../../evm-assets.fixtures';
import { pollUntil } from '../../support/poll';
import { freshSchema } from '../support/database';
import { insertAccount } from './support/accounts.fixtures';

// The statements of the EVM routes on a migrated database, with the rights of wallet-api alone.

const ADDRESS: Hex = `0x${'a1'.repeat(20)}`;
const OTHER: Hex = `0x${'b2'.repeat(20)}`;
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
const TIME = '2026-12-30T10:00:00.000Z';

describe('what the EVM routes read', () => {
  let source: DataSource;
  let runner: QueryRunner;
  let store: EvmReadStore;
  let accountId: string;

  beforeAll(async () => {
    source = await freshSchema();
    runner = source.createQueryRunner();
    await runner.connect();
    await runner.query(`SET ROLE "${API_ROLE}"`);
    store = new EvmReadStore({ query: (sql: string, params?: unknown[]) => runner.query(sql, params) } as DataSource);
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE "wallet_account", "evm_address", "evm_balance", "evm_transaction", "evm_transfer",
      "evm_chain_head" CASCADE`);
    accountId = await insertAccount(source, ADDRESS);
  });

  afterAll(async () => {
    await runner?.release();
    await source?.destroy();
  });

  const synced = (network: EvmNetworkId, address: Hex = ADDRESS, historyDone: string | null = TIME) =>
    source.query(
      `INSERT INTO "evm_address" ("network_id", "address", "synced_at", "history_done_at") VALUES ($1, $2, $3, $4)`,
      [network, address, TIME, historyDone],
    );
  const balance = (assetId: string, amount: string, unexplained: string | null = null, address: Hex = ADDRESS) =>
    source.query(
      `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height", "unexplained",
         "unexplained_height", "unexplained_since")
       VALUES (split_part($1, ':', 1), $2, $1, $3, 5, $4::numeric,
         CASE WHEN $4::numeric IS NOT NULL THEN 5 END, CASE WHEN $4::numeric IS NOT NULL THEN now() END)`,
      [assetId, address, amount, unexplained],
    );
  const movement = (id: string, rest: { hash?: Hex | null; assetId?: string; height?: number; time?: string } = {}) => {
    const { hash: tx = hash(1), assetId = 'Base:USDC', height = 10, time = TIME } = rest;
    return source.query(
      `INSERT INTO "evm_transfer" ("network_id", "address", "id", "hash", "asset_id", "kind", "amount", "counterparty",
         "height", "block_time")
       VALUES (split_part($3, ':', 1), $1, $2, $4, $3, $5, -5, $6, $7, $8)`,
      [ADDRESS, id, assetId, tx, tx === null ? 'adjustment' : 'token', tx === null ? null : OTHER, height, time],
    );
  };
  const transaction = (n: number, from: Hex, success = true, feeKnown = true) =>
    source.query(
      `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "to", "success", "fee",
         "l1_fee", "fee_known")
       VALUES ('Base', $1, 10, $2, $3, NULL, $4, 21000, 0, $5)`,
      [hash(n), TIME, from, success, feeKnown],
    );
  const head = (height: number) =>
    source.query(
      `INSERT INTO "evm_chain_head" ("network_id", "chain_id", "height", "hash", "block_time", "synced_at")
       VALUES ('Base', 900008453, $1, $2, now(), now())`,
      [height, hash(99)],
    );
  const page = async (after: EvmMovementPosition | null = null, limit = 100, assetId: string | null = null) =>
    (await store.history(accountId, 'Base', { after, assetId, limit })).movements;
  /** The state as the history answers it, for an address without a movement. */
  const state = async (network: EvmNetworkId) => {
    const answer = await store.history(accountId, network, { after: null, assetId: null, limit: 1 });
    if (answer === null) {
      return null;
    }
    const { movements, ...rest } = answer;
    expect(movements).toEqual([]);
    return rest;
  };

  it('knows no address of an account that registered none', async () => {
    await source.query(`DELETE FROM "evm_account_address"`);
    expect(await store.account(accountId, 'Base')).toBeNull();
    expect(await state('Base')).toBeNull();
  });

  it('is not complete before the first sync, while the history is open, and with a difference', async () => {
    const nothing = { address: ADDRESS, syncedAt: null, complete: false, refreshing: false };
    expect(await store.account(accountId, 'Base')).toEqual({ ...nothing, balances: [] });
    expect(await state('Base')).toEqual(nothing);

    await synced('Base', ADDRESS, null);
    expect(await state('Base')).toEqual({ ...nothing, syncedAt: new Date(TIME) });

    await source.query(`UPDATE "evm_address" SET "history_done_at" = now()`);
    expect(await state('Base')).toMatchObject({ complete: true });
    // A token contract does not answer: its balance can be an old one.
    await source.query(`UPDATE "evm_address" SET "incomplete_reads" = 1`);
    expect(await state('Base')).toMatchObject({ complete: false });
    expect(await store.account(accountId, 'Base')).toMatchObject({ complete: false });
    await source.query(`UPDATE "evm_address" SET "incomplete_reads" = 0`);
    expect(await state('Base')).toMatchObject({ complete: true });
    // Another network of the same address says nothing about this one.
    expect(await state('Polygon')).toEqual(nothing);

    await balance('Base:USDC', '0', '-3');
    expect(await state('Base')).toMatchObject({ complete: false });
    expect(await store.account(accountId, 'Base')).toMatchObject({ complete: false, balances: [] });
  });

  it('is not complete while a balance is of a block a reorg took, until it is read again', async () => {
    await synced('Base');
    await source.query(`UPDATE "evm_address" SET "synced_height" = 5`);
    await balance('Base:ETH', '7');
    await balance('Base:USDC', '8');
    const complete = async () => [
      (await store.account(accountId, 'Base')).complete,
      (await store.history(accountId, 'Base', { after: null, assetId: null, limit: 1 })).complete,
    ];
    expect(await complete()).toEqual([true, true]);
    await rollBackAccounts(source, 'Base', 4);
    expect(await complete()).toEqual([false, false]);
    // One that was not read since is of an older block, and says nothing of the reorg.
    await source.query(`UPDATE "evm_address" SET "synced_height" = 9`);
    expect(await complete()).toEqual([true, true]);
  });

  it('reads the state and the movements of a page in one statement, so no write comes between them', async () => {
    await synced('Base');
    await movement('a');
    const query = jest.fn((sql: string, params?: unknown[]) => runner.query(sql, params));
    const answer = await new EvmReadStore({ query } as unknown as DataSource).history(accountId, 'Base', {
      after: null,
      assetId: null,
      limit: 1,
    });
    expect(answer).toMatchObject({ address: ADDRESS, complete: true, movements: [{ id: 'a' }] });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('answers the balances of the one address and network, the coin also with 0, as exact numbers', async () => {
    await synced('Base');
    await synced('Polygon');
    await synced('Base', OTHER);
    const huge = '9'.repeat(78);
    await balance('Base:USDC', huge);
    await balance('Base:ETH', '0');
    await balance('Base:DEPS', '7');
    await balance('Polygon:USDC', '1');
    await balance('Base:ZCHF', '2', null, OTHER);
    expect(await store.account(accountId, 'Base')).toEqual({
      address: ADDRESS,
      syncedAt: new Date(TIME),
      complete: true,
      refreshing: false,
      // In the order of the registry.
      balances: [
        { assetId: 'Base:ETH', amount: '0' },
        { assetId: 'Base:DEPS', amount: '7' },
        { assetId: 'Base:USDC', amount: huge },
      ],
    });
  });

  it('answers balances and payments of one moment, whatever is stored between the two reads', async () => {
    await synced('Base');
    await balance('Base:ETH', '9');
    const amounts: string[] = [];
    const payments = {
      outgoing: async (_account: string, _network: string, db: Queryable) => {
        // A block that is stored now, between the two reads.
        await source.query(`UPDATE "evm_balance" SET "amount" = 1`);
        amounts.push((await db.query(`SELECT "amount"::text AS "amount" FROM "evm_balance"`))[0].amount);
        return [];
      },
      unresolved: async () => false,
    } as unknown as EvmPayments;
    const config = { get: () => 'dev' } as unknown as ConfigService;
    const service = new EvmAccountService(store, null, payments, source, config);
    const { balances } = await service.account(accountId, 'Base', false);
    expect([balances, amounts]).toEqual([[{ assetId: 'Base:ETH', amount: '9' }], ['9']]);
    expect((await service.account(accountId, 'Base', false)).balances).toEqual([{ assetId: 'Base:ETH', amount: '1' }]);
  });

  it('makes a read of the account a request of its address, told to the sync service each time', async () => {
    const db = { query: (sql: string, params?: unknown[]) => runner.query(sql, params) } as DataSource;
    const service = new EvmAccountService(
      store,
      new EvmAddressRequests(db, new WalletFamilies({ bitcoin: true, spark: false, evm: true })),
      { outgoing: async () => [], unresolved: async () => false } as unknown as EvmPayments,
      source,
      { get: () => 'dev' } as unknown as ConfigService,
    );
    const listener = source.createQueryRunner();
    const client = await listener.connect();
    const told: unknown[] = [];
    const onNotification = ({ payload }: { payload?: string }) => void told.push(payload);
    client.on('notification', onNotification);
    try {
      await listener.query(`LISTEN "${EVM_ADDRESS_CHANNEL}"`);
      const asked = async () =>
        (await source.query(`SELECT "asked_at"::text AS "at" FROM "evm_account_address"`))[0].at as string;
      const times: string[] = [];
      for (let reads = 0; reads < 2; reads += 1) {
        expect(await service.account(accountId, 'Base', true)).toMatchObject({ syncedAt: null, refreshing: true });
        times.push(await asked());
      }
      // The second reload is a request of its own, though the first one is not a minute old.
      expect(times[1]).not.toBe(times[0]);
      // A read after a live event asks for nothing, and still says that the comparison runs.
      await source.query(`UPDATE "evm_account_address" SET "asked_at" = now() - interval '2 minutes'`);
      expect(await service.account(accountId, 'Base', false)).toMatchObject({ refreshing: true });
      const [row] = await source.query(
        `SELECT "asked_at" < now() - interval '1 minute' AS "untouched" FROM "evm_account_address"`,
      );
      expect(row).toEqual({ untouched: true });
      // Notifications come in the order they were sent, so nothing else was before the last one.
      await source.query(`SELECT pg_notify('${EVM_ADDRESS_CHANNEL}', 'last')`);
      await pollUntil(() => told.includes('last'));
      expect(told).toEqual([ADDRESS_ASKED, ADDRESS_ASKED, 'last']);
    } finally {
      client.off('notification', onNotification);
      await listener.query(`UNLISTEN "${EVM_ADDRESS_CHANNEL}"`);
      await listener.release();
    }
  });

  it('never moves the time of a request back, whichever of two writers finishes last', async () => {
    const families = new WalletFamilies({ bitcoin: true, spark: false, evm: true });
    const requestsOf = (of: QueryRunner) =>
      new EvmAddressRequests(
        { query: (sql: string, params?: unknown[]) => of.query(sql, params) } as DataSource,
        families,
      );
    const early = source.createQueryRunner();
    await early.connect();
    try {
      // The first writer begins, and with that its `now()` stands.
      await early.startTransaction();
      await early.query('SELECT now()');
      // After that the head job asks the provider for its newest block, and then the second writer comes and finishes.
      const [{ checked }] = await source.query(`SELECT clock_timestamp()::text AS "checked"`);
      await requestsOf(runner).reloaded(accountId);
      const [second] = await source.query(
        `SELECT "asked_at"::text AS "asked", "last_requested_at"::text AS "open" FROM "evm_account_address"`,
      );
      // The first one writes last.
      await requestsOf(early).reloaded(accountId);
      await early.commitTransaction();
      const [kept] = await source.query(
        `SELECT "asked_at" >= $1::timestamptz AS "asked", "last_requested_at" >= $2::timestamptz AS "open",
           "asked_at" > $3::timestamptz AS "after" FROM "evm_account_address"`,
        [second.asked, second.open, checked],
      );
      // So the head from before the second reload does not answer it (`takeRequests` takes what is not after it).
      expect(kept).toEqual({ asked: true, open: true, after: true });
    } finally {
      if (early.isTransactionActive) {
        await early.rollbackTransaction();
      }
      await early.release();
    }
  });

  it('answers the fee only to the address that paid it, the outcome, and the confirmations', async () => {
    await synced('Base');
    await head(12);
    await transaction(1, ADDRESS, false);
    await transaction(2, OTHER);
    await movement('a', { hash: hash(1) });
    await movement('b', { hash: hash(2) });
    await movement('c', { hash: hash(3), height: 12 });
    // The stored head can be an older block than the one the transfer was found in.
    await movement('d', { hash: null, height: 20 });
    const facts = (await page()).map(({ id, fee, success, confirmations }) => [id, fee, success, confirmations]);
    expect(facts).toEqual([
      ['a', '21000', false, 3],
      ['b', null, true, 3],
      ['c', null, true, 1],
      ['d', null, true, 1],
    ]);
    expect((await page())[3]).toEqual({
      id: 'd',
      hash: null,
      kind: 'adjustment',
      assetId: 'Base:USDC',
      amount: '-5',
      counterparty: null,
      fee: null,
      feeKnown: true,
      time: new Date(TIME),
      confirmations: 1,
      success: true,
    });
  });

  it('answers no fee that lacks a part, and says so only to the address that paid it', async () => {
    await synced('Base');
    await transaction(1, ADDRESS, true, false);
    await transaction(2, OTHER, true, false);
    await transaction(3, ADDRESS);
    for (const n of [1, 2, 3, 4]) {
      await movement(`m${n}`, { hash: hash(n) });
    }
    expect((await page()).map(({ id, fee, feeKnown }) => [id, fee, feeKnown])).toEqual([
      ['m1', null, false],
      ['m2', null, true],
      ['m3', '21000', true],
      ['m4', null, true],
    ]);
  });

  it('pages newest first without a gap or a repetition, also within one block time', async () => {
    await synced('Base');
    for (let n = 0; n < 20; n += 1) {
      // Seven movements of each time, of two assets.
      const time = new Date(Date.parse(TIME) - Math.floor(n / 7) * 1_000).toISOString();
      await movement(`m${String(n).padStart(2, '0')}`, { time, assetId: n % 3 === 0 ? 'Base:ETH' : 'Base:USDC' });
    }
    const walk = async (limit: number, assetId: string | null) => {
      const ids: string[] = [];
      let after: EvmMovementPosition | null = null;
      for (;;) {
        const rows = await page(after, limit, assetId);
        ids.push(...rows.map(({ id }) => id));
        if (rows.length < limit) {
          return ids;
        }
        const last = rows[rows.length - 1];
        after = { time: last.time.toISOString(), id: last.id };
      }
    };
    const every = Array.from({ length: 20 }, (_, n) => `m${String(n).padStart(2, '0')}`);
    for (const limit of [1, 3, 7, 50]) {
      expect(await walk(limit, null)).toEqual(every);
      expect(await walk(limit, 'Base:ETH')).toEqual(every.filter((_, n) => n % 3 === 0));
    }
    expect(await page(null, 100, 'Base:ZCHF')).toEqual([]);
  });

  it('finds a token of the registry by its contract on its own network only', async () => {
    const usdc: Hex = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    expect(await store.tokenOf('Base', usdc)).toBe('Base:USDC');
    expect(await store.tokenOf('Ethereum', usdc)).toBeNull();
    expect(await store.tokenOf('Base', OTHER)).toBeNull();
  });

  it('answers balance, movements and contract of an asset the wallet does not receive', async () => {
    const [asset] = await source.query(`SELECT "receive" FROM "wallet_asset" WHERE "id" = 'Base:ZCHF'`);
    expect(asset).toEqual({ receive: false });
    await synced('Base');
    await balance('Base:ZCHF', '7');
    await movement('a', { assetId: 'Base:ZCHF' });
    expect(await store.account(accountId, 'Base')).toMatchObject({
      complete: true,
      balances: [{ assetId: 'Base:ZCHF', amount: '7' }],
    });
    expect((await page(null, 100, 'Base:ZCHF')).map(({ id }) => id)).toEqual(['a']);
    expect(await store.tokenOf('Base', '0x20d1c515e38ae9c345836853e2af98455f919637')).toBe('Base:ZCHF');
  });

  it('receives and sends every EVM asset but four ZCHF entries, and the migrations take that back', async () => {
    const flags = () =>
      source.query(`SELECT a."send", a."receive", count(*)::int AS "n" FROM "wallet_asset" a
        JOIN "wallet_network" n ON n."id" = a."network_id" WHERE n."family" = 'evm' GROUP BY 1, 2 ORDER BY 1, 2`);
    // The entries of the other families as they are, whatever they are: the migrations leave them alone.
    const others = () =>
      source.query(`SELECT a.* FROM "wallet_asset" a JOIN "wallet_network" n ON n."id" = a."network_id"
        WHERE n."family" <> 'evm' ORDER BY a."id"`);
    const migrated = [
      { send: false, receive: false, n: 4 },
      { send: true, receive: true, n: 89 },
    ];
    const untouched = await others();
    expect(await flags()).toEqual(migrated);
    const off = await source.query(`SELECT a."id" FROM "wallet_asset" a JOIN "wallet_network" n
      ON n."id" = a."network_id" WHERE n."family" = 'evm' AND NOT a."receive" ORDER BY a."sort_order"`);
    expect(off.map(({ id }: { id: string }) => id)).toEqual(TRANSFERS_OFF);
    const receive = new EvmReceive1799548800000();
    const send = new EvmSend1799580120000();
    const owner = source.createQueryRunner();
    try {
      await send.down(owner);
      expect(await flags()).toEqual([
        { send: false, receive: false, n: 4 },
        { send: false, receive: true, n: 89 },
      ]);
      await receive.down(owner);
      expect(await flags()).toEqual([{ send: false, receive: false, n: 93 }]);
      expect(await others()).toEqual(untouched);
      await receive.up(owner);
      await send.up(owner);
      expect(await flags()).toEqual(migrated);
      expect(await others()).toEqual(untouched);
    } finally {
      await owner.release();
    }
  });
});
