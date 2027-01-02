import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { PROFILES, UNKNOWN_TOKEN } from '../../../simulators/evm/profiles';
import { decodeTransaction } from '../../../simulators/evm/transaction';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import type { Hex } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetworkId } from '../../../src/evm/evm-networks';
import { EvmReadStore } from '../../../src/evm/evm-read.store';
import { LIVE_EVENTS_CHANNEL } from '../../../src/live-events/live-events.channel';
import {
  EVM_ACCOUNT_CHAIN_TABLES,
  EVM_LIVE_FUNCTIONS,
  EVM_LIVE_TRIGGERS,
  EvmAccounts1799541600000,
} from '../../../src/migrations/1799541600000-EvmAccounts';
import { EvmLiveHeads1799557300000 } from '../../../src/migrations/1799557300000-EvmLiveHeads';
import { DeuroFrankencoinBounds1799573500000 } from '../../../src/migrations/1799573500000-DeuroFrankencoinBounds';
import { DeuroFrankencoinShares1799579400000 } from '../../../src/migrations/1799579400000-DeuroFrankencoinShares';
import type { SyncDatabase } from '../../../src/sync/database';
import { MAX_RECEIPTS } from '../../../src/sync/evm/evm-addresses.job';
import { rollBackAccounts } from '../../../src/sync/evm/evm-ledger-store';
import { EvmProvider, EvmProviderUnavailable } from '../../../src/sync/evm/evm-provider';
import { TestKey, recipientOf, startSimulator, tokenTransfer, tokenTransferFrom } from '../../evm/support/evm.fixtures';
import { pollUntil } from '../../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../support/database';
import { accountJobs, databaseStores, insertAccount, insertRegistry, nativeAsset } from './support/accounts.fixtures';

const COIN = 10n ** 18n;
const TABLES = `"evm_account_address", "evm_address", "evm_balance", "evm_transaction", "evm_transfer", "evm_chain_head",
  "evm_block"`;

type Row = { kind: string; asset_id: string; amount: string; hash: Hex | null; counterparty: Hex | null };

describe('the account data of an EVM network', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let started: Awaited<ReturnType<typeof startSimulator>>;

  beforeAll(async () => {
    source = await freshSchema();
    for (const network of ['Ethereum', 'Arbitrum', 'Base'] as const) {
      await insertRegistry(source, network);
    }
    db = syncDatabase();
  });

  beforeEach(async () => {
    await source.query(`TRUNCATE ${TABLES}`);
    started = await startSimulator();
  });

  afterEach(() => started.simulator.close());

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  function network(id: EvmNetworkId, options: Parameters<typeof accountJobs>[3] = {}) {
    const chain = started.simulator.chain(id);
    const jobs = accountJobs(id, started, databaseStores(db), options);
    const [first, second] = PROFILES[id].tokens;
    return {
      id,
      chain,
      jobs,
      first,
      second,
      /** One round as the service runs it: a head, then the jobs it wakes. */
      async round() {
        await jobs.head.run();
        await jobs.changes.run();
        await jobs.compare();
      },
      async settle() {
        for (let round = 0; round < 3; round += 1) {
          chain.mine(2);
          await this.round();
          await jobs.history.run();
        }
      },
      ledger: (address: Hex): Promise<Row[]> =>
        source.query(
          `SELECT "kind", "asset_id", "amount"::text AS "amount", "hash", "counterparty" FROM "evm_transfer"
           WHERE "network_id" = $1 AND "address" = $2 ORDER BY "height", "kind", "asset_id"`,
          [id, address],
        ),
      state: async (address: Hex) =>
        (
          await source.query(`SELECT * FROM "evm_address" WHERE "network_id" = $1 AND "address" = $2`, [id, address])
        )[0],
      balances: async (address: Hex): Promise<Record<string, string>> =>
        Object.fromEntries(
          (
            await source.query(
              `SELECT "asset_id", "amount"::text AS "amount" FROM "evm_balance"
               WHERE "network_id" = $1 AND "address" = $2 ORDER BY "asset_id"`,
              [id, address],
            )
          ).map((row: { asset_id: string; amount: string }) => [row.asset_id, row.amount]),
        ),
      /** Balances and ledger say the same as the chain, for every asset. */
      async expectExact(address: Hex) {
        const sums: { asset_id: string; amount: string }[] = await source.query(
          `SELECT "asset_id", sum("amount")::text AS "amount" FROM "evm_transfer"
           WHERE "network_id" = $1 AND "address" = $2 GROUP BY "asset_id" HAVING sum("amount") <> 0`,
          [id, address],
        );
        const onChain = {
          [nativeAsset(id)]: chain.balance(address, null).toString(),
          [`${id}:${first.symbol}`]: chain.balance(address, first.contract).toString(),
          [`${id}:${second.symbol}`]: chain.balance(address, second.contract).toString(),
        };
        const held = Object.fromEntries(Object.entries(onChain).filter(([, amount]) => amount !== '0'));
        expect(Object.fromEntries(sums.map((row) => [row.asset_id, row.amount]))).toEqual(held);
        expect(await this.balances(address)).toEqual({ [nativeAsset(id)]: onChain[nativeAsset(id)], ...held });
      },
    };
  }

  const setDue = (address: Hex) =>
    source.query(`UPDATE "evm_address" SET "due_at" = now() - interval '1 second' WHERE "address" = $1`, [address]);
  /**
   * The user reloads the wallet, as `EvmAddressRequests` notes it, long after the last time, and the head job asks the
   * provider, which has the same newest block as before.
   */
  const ask = async (address: Hex) => {
    // Long after: the look at the index of the last time holds none of this one back.
    await source.query(
      `UPDATE "evm_address" SET "asked_at" = now() - interval '61 seconds',
         "index_asked_at" = "index_asked_at" - interval '61 seconds' WHERE "address" = $1`,
      [address],
    );
    await source.query(`UPDATE "evm_account_address" SET "asked_at" = now() WHERE "address" = $1`, [address]);
    await source.query(`UPDATE "evm_chain_head" SET "checked_at" = clock_timestamp()`);
  };
  /**
   * The pause an answered look at the index left, in seconds. Its transaction writes both times from one clock value, so
   * this is exact; `synced_at` is of the comparison before it.
   */
  const pauseOf = ({ due_at, index_asked_at }: { due_at: Date; index_asked_at: Date }) =>
    (due_at.getTime() - index_asked_at.getTime()) / 1_000;
  /** How often the provider's transfer index was asked. */
  const indexed = () =>
    started.simulator.requests.filter(({ method }) => method === 'alchemy_getAssetTransfers').length;

  it.each(['Ethereum', 'Base'] as const)('reads balances and the whole history of a new address on %s', async (id) => {
    const { address } = new TestKey(1);
    await insertAccount(source, address);
    const net = network(id);
    await net.settle();
    expect((await net.ledger(address)).map(({ kind, asset_id, amount }) => [kind, asset_id, amount])).toEqual([
      ['native', nativeAsset(id), (2n * COIN).toString()],
      ['internal', nativeAsset(id), (COIN / 100n).toString()],
      ['token', `${id}:${net.first.symbol}`, (250n * 10n ** BigInt(net.first.decimals)).toString()],
      ['token', `${id}:${net.second.symbol}`, (40n * 10n ** BigInt(net.second.decimals)).toString()],
    ]);
    await net.expectExact(address);
    expect(await net.state(address)).toMatchObject({ nonce: '0', history_height: '0', due_at: null, last_error: null });
    expect((await net.state(address)).history_done_at).not.toBeNull();
    // The unknown token came along twice and is nowhere.
    expect(started.simulator.chain(id).balance(address, UNKNOWN_TOKEN)).toBeGreaterThan(0n);
  });

  it('follows a payment out and one in, with the fee, and stores each once', async () => {
    const key = new TestKey(2);
    const other = new TestKey(3);
    await insertAccount(source, key.address);
    await insertAccount(source, other.address);
    const net = network('Base');
    await net.settle();
    const native = key.sign('Base', { to: other.address, value: COIN / 2n, nonce: 0 });
    const token = key.sign('Base', { to: net.first.contract, data: tokenTransfer(other.address, 7n), nonce: 1 });
    net.chain.submit(native);
    net.chain.submit(token);
    await net.settle();
    const rows = (await net.ledger(key.address)).slice(4);
    const hashes = [native, token].map((raw) => decodeTransaction(raw).hash);
    const [first, second] = await Promise.all(hashes.map((hash) => started.provider('Base').receipt(hash)));
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(
      expect.arrayContaining([
        { kind: 'native', asset_id: 'Base:ETH', amount: `-${COIN / 2n}`, hash: hashes[0], counterparty: other.address },
        { kind: 'fee', asset_id: 'Base:ETH', amount: `-${first.fee}`, hash: hashes[0], counterparty: null },
        { kind: 'token', asset_id: 'Base:USDC', amount: '-7', hash: hashes[1], counterparty: other.address },
        { kind: 'fee', asset_id: 'Base:ETH', amount: `-${second.fee}`, hash: hashes[1], counterparty: null },
      ]),
    );
    expect((await net.ledger(other.address)).slice(4)).toHaveLength(2);
    await net.expectExact(key.address);
    await net.expectExact(other.address);
    expect((await net.state(key.address)).nonce).toBe('2');
    // Read all of it once more: nothing is counted twice.
    await source.query(
      `UPDATE "evm_address" SET "history_done_at" = NULL, "history_registry_at" = NULL, "history_height" = NULL,
         "synced_height" = "synced_height" - 40, "explained_height" = 0, "due_at" = now() - interval '1 second'`,
    );
    await net.settle();
    expect(await net.ledger(key.address)).toHaveLength(8);
    await net.expectExact(key.address);
  });

  it('counts a mined token payment without a Transfer event for its fee alone', async () => {
    const key = new TestKey(4);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const raw = key.sign('Ethereum', { to: net.first.contract, data: tokenTransfer(recipientOf('c0de06'), 5n) });
    net.chain.submit(raw);
    await net.settle();
    expect((await net.ledger(key.address)).slice(4)).toEqual([
      expect.objectContaining({ kind: 'fee', hash: decodeTransaction(raw).hash }),
    ]);
    await net.expectExact(key.address);
  });

  it('shows the balance of an internal transfer at once, and its row by itself once the index has it', async () => {
    const { address } = new TestKey(27);
    await insertAccount(source, address);
    let isBehind = false;
    let now = 0;
    const net = network('Ethereum', {
      now: () => now,
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          indexedTransfers: (query: Parameters<EvmProvider['indexedTransfers']>[0]) =>
            isBehind ? Promise.resolve({ transfers: [], next: null }) : provider.indexedTransfers(query),
        }),
    });
    await net.settle();
    const open = async () =>
      (
        await source.query(`SELECT "unexplained"::text AS "amount" FROM "evm_balance" WHERE "unexplained" IS NOT NULL`)
      ).map(({ amount }: { amount: string }) => amount);
    expect(await open()).toEqual([]);
    isBehind = true;
    net.chain.deposit(address, null, 12n, { internal: true });
    net.chain.mine(1);
    await net.round();
    expect((await net.balances(address))['Ethereum:ETH']).toBe(net.chain.balance(address, null).toString());
    expect(await net.ledger(address)).toHaveLength(4);
    expect(await open()).toEqual(['12']);
    expect((await net.state(address)).due_at).not.toBeNull();
    // The index catches up, and nobody asks for the address.
    isBehind = false;
    now += 2_000;
    await setDue(address);
    net.chain.mine(1);
    await net.round();
    expect((await net.ledger(address)).at(-1)).toMatchObject({ kind: 'internal', amount: '12' });
    expect(await open()).toEqual([]);
    expect((await net.state(address)).due_at).toBeNull();
    await net.expectExact(address);
  });

  it('stores the balance while the index has not answered, and its late answer also after newer blocks', async () => {
    const { address } = new TestKey(50);
    await insertAccount(source, address);
    let now = 0;
    let answered = Promise.resolve();
    const net = network('Ethereum', {
      now: () => now,
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          indexedTransfers: async (query: Parameters<EvmProvider['indexedTransfers']>[0]) => {
            await answered;
            return provider.indexedTransfers(query);
          },
        }),
    });
    await net.settle();
    /** A block and what it wakes, without the looks. */
    const block = async () => {
      net.chain.mine(1);
      await net.jobs.head.run();
      await net.jobs.changes.run();
      await net.jobs.addresses.run();
      expect((await net.balances(address))['Ethereum:ETH']).toBe(net.chain.balance(address, null).toString());
    };
    const internals = async () => (await net.ledger(address)).filter(({ kind }) => kind === 'internal').length;
    // The block after it has nothing for the address, or a payment.
    for (const [count, isPaid] of [false, true].entries()) {
      now += 120_000;
      let answer: () => void;
      answered = new Promise((resolve) => {
        answer = resolve;
      });
      net.chain.deposit(address, null, 12n, { internal: true });
      await block();
      const looks = net.jobs.index.run();
      if (isPaid) {
        net.chain.deposit(address, null, 5n);
      }
      await block();
      expect(await internals()).toBe(1 + count);
      answer();
      await looks;
      expect(await internals()).toBe(2 + count);
      await net.expectExact(address);
      expect(await net.state(address)).toMatchObject({
        synced_height: String(net.chain.height()),
        due_at: null,
        index_due: false,
      });
      expect(await source.query('SELECT 1 FROM "evm_balance" WHERE "unexplained" IS NOT NULL')).toEqual([]);
    }
  });

  it('leaves a request that comes during a look to the next comparison', async () => {
    const { address } = new TestKey(51);
    await insertAccount(source, address);
    // Arbitrum has no index of internal transfers, so the difference stays open.
    const net = network('Arbitrum');
    await net.settle();
    net.chain.mine(1);
    await net.jobs.head.run();
    await ask(address);
    await net.jobs.addresses.run();
    expect(await net.state(address)).toMatchObject({ index_due: true });
    await ask(address);
    expect(await databaseStores(db).store.takeRequests('Arbitrum')).toEqual([address]);
    // The request made it due. The look that ends after it leaves that time, and sets no pause of its own.
    const { asked_at, due_at, index_asked_at } = await net.state(address);
    expect(due_at.getTime()).toBeGreaterThanOrEqual(asked_at.getTime());
    await net.jobs.index.run();
    expect(await net.state(address)).toMatchObject({ index_due: true, asked_at, due_at, index_asked_at });
    const before = indexed();
    await net.jobs.compare();
    expect(indexed()).toBe(before + 2);
    expect((await net.state(address)).index_due).toBe(false);
  });

  it('looks at a young difference again after 2 s, at an older one after 2 min, whatever else it is read for', async () => {
    const { address } = new TestKey(20);
    await insertAccount(source, address);
    let now = 0;
    let isSilent = false;
    const net = network('Ethereum', {
      now: () => now,
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          indexedTransfers: async (query: Parameters<EvmProvider['indexedTransfers']>[0]) => {
            const answer = await provider.indexedTransfers(query);
            return isSilent ? { transfers: [], next: null } : answer;
          },
        }),
    });
    await net.settle();
    // The index never names this one, so the difference stays open.
    isSilent = true;
    net.chain.deposit(address, null, 12n, { internal: true });
    /** A read after so many blocks and milliseconds: how often it asked the index, and the seconds to the next one. */
    const read = async (blocks: number, ms: number) => {
      now += ms;
      const before = indexed();
      net.chain.mine(blocks);
      await setDue(address);
      await net.round();
      const requests = indexed() - before;
      const state = await net.state(address);
      // Without a look the comparison itself has set the pause, in the transaction of its `synced_at`.
      const seconds = pauseOf(requests > 0 ? state : { ...state, index_asked_at: state.synced_at });
      return { requests, seconds };
    };
    expect(await read(1, 2_000)).toEqual({ requests: 2, seconds: 2 });
    expect(await read(1, 500)).toEqual({ requests: 0, seconds: 2 });
    // More than a minute later: a block every 12 s.
    expect(await read(6, 120_000)).toEqual({ requests: 2, seconds: 120 });
    // Read for another reason meanwhile: the look stays where it was.
    expect(await read(1, 30_000)).toEqual({ requests: 0, seconds: 90 });
    expect(await read(1, 90_000)).toEqual({ requests: 2, seconds: 120 });
  });

  it('reads an address with an open difference once per head, and once more when its user asks', async () => {
    const { address } = new TestKey(39);
    await insertAccount(source, address);
    const net = network('Arbitrum');
    await net.settle();
    net.chain.mine(1);
    await setDue(address);
    await net.round();
    const before = indexed();
    await setDue(address);
    await net.jobs.compare();
    expect(indexed()).toBe(before);
    // At the same head, so no new block is needed for it, and without the pause.
    await ask(address);
    await net.jobs.compare();
    expect(indexed()).toBe(before + 2);
    expect((await net.state(address)).index_due).toBe(false);
    // One request is served once.
    await net.jobs.compare();
    expect(indexed()).toBe(before + 2);
  });

  it('answers a request of the user with nothing to read, and asks no index', async () => {
    const { address } = new TestKey(28);
    await insertAccount(source, address);
    const net = network('Ethereum');
    await net.settle();
    await net.round();
    const before = indexed();
    await ask(address);
    // It is compared at the same block for real, and that ends what the request allows: nothing of it is left over.
    const requests = started.simulator.requests.length;
    await net.jobs.compare();
    expect(started.simulator.requests.length).toBeGreaterThan(requests);
    expect(await net.state(address)).toMatchObject({ index_due: false, due_at: null, comparing: false });
    net.chain.mine(1);
    await net.round();
    expect((await net.state(address)).index_due).toBe(false);
    expect(indexed()).toBe(before);
  });

  it('turns what the index does not show into one adjustment after ten minutes, and takes a late transfer for it', async () => {
    const { address } = new TestKey(5);
    await insertAccount(source, address);
    let now = 0;
    const net = network('Arbitrum', { now: () => now });
    await net.settle();
    // Arbitrum has no index of internal transfers: 0.01 of the start balance is unexplained.
    const open = `SELECT "unexplained"::text AS "amount" FROM "evm_balance" WHERE "unexplained" IS NOT NULL`;
    expect(await source.query(open)).toEqual([{ amount: (COIN / 100n).toString() }]);
    expect((await net.state(address)).due_at).not.toBeNull();
    const hasAdjustment = async () => (await net.ledger(address)).some(({ kind }) => kind === 'adjustment');
    // Less than 2,000 blocks at a time, and a difference that was there before: nothing is loaded again. Until it is old
    // enough for an adjustment the index is not asked, because it can name no internal transfer here.
    const before = indexed();
    for (let minutes = 0; minutes < 9; minutes += 3) {
      net.chain.mine(3 * 60 * 4);
      now += 3 * 60_000;
      await setDue(address);
      await net.round();
    }
    expect([indexed() - before, await hasAdjustment()]).toEqual([0, false]);
    net.chain.mine(2 * 60 * 4);
    now += 2 * 60_000;
    await setDue(address);
    await net.round();
    expect(indexed() - before).toBe(2);
    expect((await net.ledger(address)).filter(({ kind }) => kind === 'adjustment')).toEqual([
      {
        kind: 'adjustment',
        asset_id: 'Arbitrum:ETH',
        amount: (COIN / 100n).toString(),
        hash: null,
        counterparty: null,
      },
    ]);
    expect(await source.query(open)).toEqual([]);
    expect((await net.state(address)).due_at).toBeNull();
    // The transfer shows after all.
    const { store } = databaseStores(db);
    const head = await store.head('Arbitrum');
    const late = {
      id: 'late',
      hash: `0x${'1a'.repeat(32)}` as Hex,
      assetId: 'Arbitrum:ETH',
      kind: 'internal' as const,
      counterparty: null as Hex | null,
      height: 5,
      time: new Date(0),
    };
    const part = (id: string, amount: bigint) => ({ transactions: [], movements: [{ ...late, id, amount }] });
    await store.saveHistory('Arbitrum', address, head, part('late', COIN / 200n));
    await store.saveHistory('Arbitrum', address, head, part('late', COIN / 200n));
    const adjusted = async () => (await net.ledger(address)).filter(({ kind }) => kind === 'adjustment');
    expect(await adjusted()).toMatchObject([{ amount: (COIN / 200n).toString() }]);
    await store.saveHistory('Arbitrum', address, head, part('later', COIN / 200n));
    expect(await adjusted()).toEqual([]);
  });

  it('takes a reorg back, and finds the payment again in its new block', async () => {
    const key = new TestKey(6);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const raw = key.sign('Ethereum', { to: recipientOf('000001'), value: 5n });
    const { hash } = decodeTransaction(raw);
    net.chain.submit(raw);
    net.chain.mine(1);
    await net.round();
    expect((await net.ledger(key.address)).slice(4)).toHaveLength(2);
    net.chain.reorg(1);
    await net.jobs.head.run();
    expect((await net.ledger(key.address)).slice(4)).toEqual([]);
    const transaction = `SELECT "height", "block_time" FROM "evm_transaction" WHERE "hash" = '${hash}'`;
    expect(await source.query(transaction)).toEqual([{ height: null, block_time: null }]);
    expect((await net.state(key.address)).due_at).not.toBeNull();
    await net.jobs.compare();
    await net.settle();
    await setDue(key.address);
    await net.settle();
    expect((await net.ledger(key.address)).slice(4)).toHaveLength(2);
    expect((await source.query(transaction))[0].height).not.toBeNull();
    await net.expectExact(key.address);
  });

  it('drops a payment that a reorg removed for good', async () => {
    const key = new TestKey(7);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    net.chain.submit(key.sign('Ethereum', { to: recipientOf('000001'), value: 5n }));
    net.chain.mine(1);
    await net.round();
    net.chain.reorg(1, { drop: true });
    await net.settle();
    expect(await net.ledger(key.address)).toHaveLength(4);
    expect(await source.query('SELECT 1 FROM "evm_transaction"')).toEqual([]);
    await net.expectExact(key.address);
  });

  it('asks again for a transfer somebody else paid: it waits, is in a block again, and is gone', async () => {
    const [owner, receiver, spender] = [17, 18, 19].map((seed) => new TestKey(seed));
    const customers = [owner.address, receiver.address];
    for (const address of customers) {
      await insertAccount(source, address);
    }
    const net = network('Ethereum');
    await net.settle();
    net.chain.allow(owner.address, spender.address);
    const data = tokenTransferFrom(owner.address, receiver.address, 5n);
    const raw = spender.sign('Ethereum', { to: net.first.contract, data });
    const { hash } = decodeTransaction(raw);
    const stored = (): Promise<object[]> =>
      source.query(`SELECT "from", "height" IS NULL AS "lost", "moved" FROM "evm_transaction" WHERE "hash" = $1`, [
        hash,
      ]);
    const amounts = () =>
      Promise.all(customers.map(async (address) => (await net.ledger(address)).slice(4).map(({ amount }) => amount)));
    net.chain.submit(raw);
    net.chain.mine(1);
    await net.round();
    expect(await stored()).toEqual([{ from: spender.address, lost: false, moved: null }]);
    expect(await amounts()).toEqual([['-5'], ['5']]);

    net.chain.reorg(1);
    await net.jobs.head.run();
    const lost = { from: spender.address, lost: true, moved: [...customers].sort() };
    expect(await stored()).toEqual([lost]);
    expect(await amounts()).toEqual([[], []]);
    await net.jobs.compare();
    expect(await stored()).toEqual([lost]);
    for (const address of customers) {
      await net.expectExact(address);
      // Still waiting: it is asked for again soon.
      expect((await net.state(address)).due_at).not.toBeNull();
      await setDue(address);
    }

    net.chain.mine(1);
    await net.round();
    expect(await stored()).toEqual([{ from: spender.address, lost: false, moved: null }]);
    expect(await amounts()).toEqual([['-5'], ['5']]);

    net.chain.reorg(1, { drop: true });
    await net.settle();
    expect(await stored()).toEqual([]);
    expect(await amounts()).toEqual([[], []]);
    for (const address of customers) {
      await net.expectExact(address);
    }
  });

  it('stores native and token transfers with their block while the index names nothing', async () => {
    const key = new TestKey(26);
    await insertAccount(source, key.address);
    let isSilent = false;
    const net = network('Ethereum', {
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          indexedTransfers: (query: Parameters<EvmProvider['indexedTransfers']>[0]) =>
            isSilent ? Promise.resolve({ transfers: [], next: null }) : provider.indexedTransfers(query),
        }),
    });
    await net.settle();
    isSilent = true;
    net.chain.deposit(key.address, null, 11n);
    net.chain.deposit(key.address, net.first.contract, 12n);
    net.chain.submit(key.sign('Ethereum', { to: recipientOf('000001'), value: 5n }));
    net.chain.mine(1);
    await net.round();
    const added = async () => (await net.ledger(key.address)).slice(4);
    expect((await added()).map(({ kind }) => kind).sort()).toEqual(['fee', 'native', 'native', 'token']);
    await net.expectExact(key.address);
    // The index catches up, and is read once more: every transfer is there once.
    isSilent = false;
    await source.query(
      `UPDATE "evm_address" SET "history_done_at" = NULL, "history_registry_at" = NULL, "history_height" = NULL`,
    );
    await net.settle();
    expect(await added()).toHaveLength(4);
    await net.expectExact(key.address);
  });

  it('finds the fee of a reverted payment in its block, and again after a reorg, which no index names', async () => {
    const key = new TestKey(8);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const raw = key.sign('Ethereum', { to: net.first.contract, data: tokenTransfer(recipientOf('c0de04'), 5n) });
    net.chain.submit(raw);
    await net.settle();
    expect(await source.query('SELECT 1 FROM "evm_balance" WHERE "unexplained" IS NOT NULL')).toEqual([]);
    const receipt = () => started.provider('Ethereum').receipt(decodeTransaction(raw).hash);
    const { hash, height, fee } = await receipt();
    expect((await net.ledger(key.address)).at(-1)).toMatchObject({ kind: 'fee', hash, amount: `-${fee}` });
    net.chain.reorg(net.chain.height() - height + 1);
    await net.jobs.head.run();
    net.chain.mine(1);
    await setDue(key.address);
    await net.round();
    // It is in a later block now, whose base fee can be another one.
    const again = await receipt();
    expect(again.height).toBeGreaterThan(height);
    expect((await net.ledger(key.address)).at(-1)).toMatchObject({ kind: 'fee', hash, amount: `-${again.fee}` });
    await net.expectExact(key.address);
  });

  it('reads a token again with the next head when its contract did not answer, without any later activity', async () => {
    const { address } = new TestKey(31);
    await insertAccount(source, address);
    let isSilent = false;
    const net = network('Ethereum', {
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          balances: async (...args: Parameters<EvmProvider['balances']>) => {
            const read = await provider.balances(...args);
            const without = [...read].map(([owner, { native, tokens }]) => {
              const left = [...tokens].map(([token, amount]) => [token, isSilent ? null : amount] as const);
              return [owner, { native, tokens: new Map(left) }] as const;
            });
            return new Map(without);
          },
        }),
    });
    await net.settle();
    const token = `Ethereum:${net.first.symbol}`;
    const before = (await net.balances(address))[token];
    const explained = (await net.state(address)).explained_height;
    net.chain.deposit(address, net.first.contract, 12n);
    net.chain.mine(1);
    isSilent = true;
    await net.round();
    // The transfer is there, its balance is not: the address is not finished.
    expect(await net.ledger(address)).toHaveLength(5);
    expect((await net.balances(address))[token]).toBe(before);
    const open = await net.state(address);
    expect(open).toMatchObject({ incomplete_reads: 1, failed_attempts: 0, explained_height: explained });
    expect(open.due_at).not.toBeNull();
    net.chain.mine(1);
    await net.round();
    const second = await net.state(address);
    expect(second.incomplete_reads).toBe(2);
    // From the second one on it pauses, unless the user asks.
    expect(second.due_at.getTime() - second.synced_at.getTime()).toBe(1_000);
    isSilent = false;
    await ask(address);
    net.chain.mine(1);
    await net.round();
    await net.expectExact(address);
    expect(await net.state(address)).toMatchObject({ incomplete_reads: 0, due_at: null });
  });

  it('knows every token of the migrated registry in the simulator, on each network', async () => {
    const { store } = databaseStores(db);
    for (const id of EVM_NETWORK_IDS) {
      const { tokens } = await store.registry(id);
      expect(started.simulator.chain(id).tokenContracts().sort()).toEqual([...tokens.keys()].sort());
    }
  });

  it('counts a registry token without a contract behind it as not read, and stores the rest', async () => {
    const { address } = new TestKey(39);
    const contract = `0x${'99'.repeat(20)}`;
    await source.query(
      `INSERT INTO "wallet_asset" ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send",
         "receive", "sort_order", "asset")
       VALUES ('Base:GONE', 'Base', 'GONE', 'Gone', 18, 'token', $1, false, false, 901, 'USDC')`,
      [contract],
    );
    try {
      await insertAccount(source, address);
      const net = network('Base');
      net.chain.mine(1);
      await net.round();
      // The provider's own answer for an address without code, not one a test put in its place.
      const { due_at, incomplete_reads } = await net.state(address);
      expect([incomplete_reads, due_at === null]).toEqual([1, false]);
      expect(await net.balances(address)).toEqual({
        'Base:ETH': net.chain.balance(address, null).toString(),
        'Base:USDC': net.chain.balance(address, net.first.contract).toString(),
      });
    } finally {
      await source.query(`DELETE FROM "wallet_asset" WHERE "id" = 'Base:GONE'`);
    }
  });

  it('finds a payment that left the balance as it was, whether its blocks are read or were passed', async () => {
    const key = new TestKey(32);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const payAndRefill = (nonce: number) => {
      const before = net.chain.balance(key.address, null);
      net.chain.submit(key.sign('Ethereum', { to: recipientOf('000001'), value: 5n, nonce }));
      net.chain.mine(1);
      net.chain.deposit(key.address, null, before - net.chain.balance(key.address, null));
      net.chain.mine(1);
      expect(net.chain.balance(key.address, null)).toBe(before);
    };
    const kinds = async () => (await net.ledger(key.address)).slice(4).map(({ kind }) => kind);
    payAndRefill(0);
    await ask(key.address);
    await net.jobs.head.run();
    await net.jobs.compare();
    await net.jobs.changes.run();
    await net.jobs.compare();
    expect((await net.state(key.address)).nonce).toBe('1');
    expect(await kinds()).toEqual(['fee', 'native', 'native']);
    await net.expectExact(key.address);
    // An earlier comparison passed the blocks without looking at the nonce.
    payAndRefill(1);
    await net.jobs.head.run();
    await source.query(
      `UPDATE "evm_address" SET "synced_height" = (SELECT "height" FROM "evm_chain_head" WHERE "network_id" = 'Ethereum')`,
    );
    net.chain.mine(1);
    await ask(key.address);
    await net.settle();
    expect(await kinds()).toEqual(['fee', 'native', 'native', 'fee', 'native', 'native']);
    await net.expectExact(key.address);
  });

  /**
   * A network whose index names nothing of Ethereum while `isSilent` says so, and whose nodes have no state of a block
   * below the newest, so no search by the nonce finds what the index lacks.
   */
  const laggingNetwork = (isSilent: () => boolean) =>
    network('Ethereum', {
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          nonce: async (address: Hex, blockHash: Hex) => {
            const chain = started.simulator.chain('Ethereum');
            if (blockHash !== chain.block(chain.height()).hash) {
              throw new EvmProviderUnavailable('Ethereum eth_getTransactionCount: error -32000');
            }
            return provider.nonce(address, blockHash);
          },
          indexedTransfers: async (query: Parameters<EvmProvider['indexedTransfers']>[0]) => {
            const answer = await provider.indexedTransfers(query);
            return isSilent() ? { transfers: [], next: null } : answer;
          },
        }),
    });
  /** A payment out in blocks an earlier comparison passed without looking at the nonce; `after` follows it. */
  const passPayment = async (net: ReturnType<typeof network>, raw: Hex, after: () => void) => {
    net.chain.submit(raw);
    net.chain.mine(1);
    after();
    net.chain.mine(1);
    await net.jobs.head.run();
    await source.query(
      `UPDATE "evm_address" SET "synced_height" = (SELECT "height" FROM "evm_chain_head" WHERE "network_id" = 'Ethereum')`,
    );
    net.chain.mine(1);
    await net.jobs.head.run();
  };

  it.each([
    ['its user asked', true],
    ['the history job read the blocks', false],
  ])('keeps a passed payment open while the index lacks it, after %s', async (_name, isAsked) => {
    const key = new TestKey(45);
    await insertAccount(source, key.address);
    let isSilent = false;
    const net = laggingNetwork(() => isSilent);
    await net.settle();
    isSilent = true;
    const before = net.chain.balance(key.address, null);
    const raw = key.sign('Ethereum', { to: recipientOf('000001'), value: 5n, nonce: 0 });
    await passPayment(net, raw, () =>
      net.chain.deposit(key.address, null, before - net.chain.balance(key.address, null)),
    );
    expect(net.chain.balance(key.address, null)).toBe(before);
    const { explained_height: explained, nonce_height: compared } = await net.state(key.address);
    if (isAsked) {
      await ask(key.address);
    }
    await setDue(key.address);
    await net.jobs.compare();
    if (!isAsked) {
      expect(await net.state(key.address)).toMatchObject({ history_done_at: null, nonce: '0' });
      await net.jobs.history.run();
      await net.jobs.compare();
    }
    // The index answered, but without the payment: nothing of it is called known, and the history is not complete.
    const open = await net.state(key.address);
    expect(open).toMatchObject({
      nonce: '0',
      nonce_height: compared,
      index_due: true,
      history_done_at: null,
      incomplete_reads: 1,
    });
    if (isAsked) {
      expect(open.explained_height).toBe(explained);
    }
    expect(pauseOf(open)).toBe(1);
    expect(net.jobs.log.messages('warn')).toEqual(['evm nonce not searched', 'evm transfer index lacks a payment']);
    // During the pause neither a head nor the nonce asks the index again, and the request stays.
    await source.query(`UPDATE "evm_address" SET "due_at" = now() + interval '1 hour'`);
    const asked = indexed();
    net.chain.mine(1);
    await net.round();
    expect(indexed()).toBe(asked);
    expect(await net.state(key.address)).toMatchObject({ nonce: '0', nonce_height: compared, index_due: true });
    // After it the next head does, and pauses longer.
    await setDue(key.address);
    net.chain.mine(1);
    await net.round();
    expect(indexed()).toBeGreaterThan(asked);
    expect((await net.state(key.address)).incomplete_reads).toBe(2);
    expect(await net.ledger(key.address)).toHaveLength(4);
    isSilent = false;
    await setDue(key.address);
    net.chain.mine(1);
    await net.round();
    expect((await net.ledger(key.address)).slice(4).map(({ kind }) => kind)).toEqual(['fee', 'native', 'native']);
    const done = await net.state(key.address);
    expect(done).toMatchObject({
      nonce: '1',
      nonce_height: done.synced_height,
      explained_height: done.synced_height,
      index_due: false,
      incomplete_reads: 0,
      due_at: null,
    });
    expect(done.history_done_at).not.toBeNull();
    await net.expectExact(key.address);
  });

  it('takes the fee of a passed payment that reverted, which no index names, for the open payment after ten minutes', async () => {
    const key = new TestKey(46);
    await insertAccount(source, key.address);
    const net = laggingNetwork(() => false);
    await net.settle();
    const raw = key.sign('Ethereum', { to: net.first.contract, data: tokenTransfer(recipientOf('c0de04'), 5n) });
    await passPayment(net, raw, () => undefined);
    await ask(key.address);
    await setDue(key.address);
    await net.jobs.compare();
    expect(await net.state(key.address)).toMatchObject({ nonce: '0', history_done_at: null, incomplete_reads: 1 });
    // Its fee is an open native difference too, but the pause that grows sets the pace, not the look after 2 s.
    const pause = async () => pauseOf(await net.state(key.address));
    const pauses = [await pause()];
    for (let count = 0; count < 2; count += 1) {
      net.chain.mine(1);
      await setDue(key.address);
      await net.round();
      pauses.push(await pause());
    }
    expect(pauses).toEqual([1, 1, 3]);
    const { fee } = await started.provider('Ethereum').receipt(decodeTransaction(raw).hash);
    net.chain.mine(50);
    await setDue(key.address);
    await net.round();
    expect((await net.ledger(key.address)).slice(4)).toMatchObject([{ kind: 'adjustment', amount: `-${fee}` }]);
    const state = await net.state(key.address);
    expect(state).toMatchObject({ nonce: '1', index_due: false, incomplete_reads: 0, due_at: null });
    expect(state.history_done_at).not.toBeNull();
    await net.expectExact(key.address);
  });

  it('takes one adjustment for one open payment, and keeps the other one open until it is found', async () => {
    const key = new TestKey(53);
    await insertAccount(source, key.address);
    let isSilent = false;
    const net = laggingNetwork(() => isSilent);
    await net.settle();
    isSilent = true;
    const before = net.chain.balance(key.address, null);
    // One payment left the balance as it was, and the next one reverted: only its fee is a difference.
    const reverted = key.sign('Ethereum', {
      to: net.first.contract,
      data: tokenTransfer(recipientOf('c0de04'), 5n),
      nonce: 1,
    });
    await passPayment(net, key.sign('Ethereum', { to: recipientOf('000001'), value: 5n, nonce: 0 }), () => {
      net.chain.deposit(key.address, null, before - net.chain.balance(key.address, null));
      net.chain.submit(reverted);
    });
    await ask(key.address);
    await setDue(key.address);
    await net.jobs.compare();
    net.chain.mine(50);
    await setDue(key.address);
    await net.round();
    const { fee } = await started.provider('Ethereum').receipt(decodeTransaction(reverted).hash);
    const adjustment = { kind: 'adjustment', amount: `-${fee}` };
    expect((await net.ledger(key.address)).slice(4)).toMatchObject([adjustment]);
    expect(await net.state(key.address)).toMatchObject({ nonce: '0', index_due: true, history_done_at: null });
    // The index names the other one: with the adjustment of before, every nonce is accounted for.
    isSilent = false;
    await setDue(key.address);
    net.chain.mine(1);
    await net.round();
    const rows = (await net.ledger(key.address)).slice(4);
    expect(rows.map(({ kind }) => kind).sort()).toEqual(['adjustment', 'fee', 'native', 'native']);
    const state = await net.state(key.address);
    expect(state).toMatchObject({ nonce: '2', nonce_height: state.synced_height, index_due: false });
    expect(state.history_done_at).not.toBeNull();
    await net.expectExact(key.address);
  });

  it('comes to an end with more payments that reverted in one block than a run has receipts for', async () => {
    const key = new TestKey(54);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const data = tokenTransfer(recipientOf('c0de04'), 5n);
    const [first, ...others] = Array.from({ length: MAX_RECEIPTS + 1 }, (_value, nonce) =>
      key.sign('Ethereum', { to: net.first.contract, data, nonce }),
    );
    others.forEach((raw) => net.chain.submit(raw));
    await passPayment(net, first, () => undefined);
    await ask(key.address);
    await setDue(key.address);
    await net.jobs.compare();
    // What the receipts of the run were enough for is stored, and the nonce waits for the last one.
    expect((await net.ledger(key.address)).slice(4)).toHaveLength(MAX_RECEIPTS);
    expect(await net.state(key.address)).toMatchObject({ nonce: '0', index_due: true, history_done_at: null });
    await setDue(key.address);
    await net.jobs.compare();
    const rows = (await net.ledger(key.address)).slice(4);
    expect(rows.map(({ kind }) => kind)).toEqual(Array(MAX_RECEIPTS + 1).fill('fee'));
    const state = await net.state(key.address);
    expect(state).toMatchObject({ nonce: String(MAX_RECEIPTS + 1), nonce_height: state.synced_height, due_at: null });
    expect(state.history_done_at).not.toBeNull();
    await net.expectExact(key.address);
  });

  it('finds the fee of a passed payment that reverted by the nonce, where the node has the state of its block', async () => {
    const key = new TestKey(50);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const raw = key.sign('Ethereum', { to: net.first.contract, data: tokenTransfer(recipientOf('c0de04'), 5n) });
    await passPayment(net, raw, () => undefined);
    await ask(key.address);
    await setDue(key.address);
    await net.jobs.compare();
    const { hash, fee } = await started.provider('Ethereum').receipt(decodeTransaction(raw).hash);
    expect((await net.ledger(key.address)).slice(4)).toMatchObject([{ kind: 'fee', hash, amount: `-${fee}` }]);
    const state = await net.state(key.address);
    expect(state).toMatchObject({ nonce: '1', nonce_height: state.synced_height, incomplete_reads: 0, due_at: null });
    expect(state.history_done_at).not.toBeNull();
    await net.expectExact(key.address);
  });

  it('keeps up to where every payment is known, and begins the load of a gap there, apart from the old histories', async () => {
    const [known, fresh] = [new TestKey(51).address, new TestKey(52).address];
    await insertAccount(source, known);
    const net = network('Ethereum');
    await net.settle();
    const { store } = databaseStores(db);
    const registry = await store.registry('Ethereum');
    const head = await store.head('Ethereum');
    await source.query(`UPDATE "evm_address" SET "explained_height" = $1`, [head.height]);
    const [{ at: historyAt }]: { at: string }[] = await source.query(
      `SELECT "history_registry_at"::text AS "at" FROM "evm_address" WHERE "network_id" = 'Ethereum' AND "address" = $1`,
      [known],
    );
    const snapshot = {
      address: known,
      historyAt,
      nonce: 5,
      balances: new Map<string, bigint | null>(),
      transactions: [],
      movements: [],
      gone: [],
      waiting: false,
      hasMoreLost: false,
      index: 'asked' as const,
      lacksSent: 2,
      sentUpTo: { nonce: 3, height: head.height - 100 },
      toHistory: false,
    };
    // One of these adjustments stands for a payment: below the last known one, what came in and a token say nothing.
    for (const [asset, amount, below] of [
      ['Ethereum:ETH', -1, 99],
      ['Ethereum:ETH', -1, 100],
      ['Ethereum:ETH', 1, 98],
      ['Ethereum:USDC', -1, 97],
    ] as const) {
      await source.query(
        `INSERT INTO "evm_transfer" ("network_id", "address", "id", "asset_id", "kind", "amount", "height", "block_time")
         VALUES ('Ethereum', $1, $2, $3, 'adjustment', $4, $5, now())`,
        [known, `adjustment:${asset}:${head.height - below}`, asset, amount, head.height - below],
      );
    }
    expect(await store.saveSnapshots('Ethereum', head, registry, [snapshot])).toBe(true);
    const upTo = { nonce: '3', nonce_height: String(head.height - 100) };
    expect(await net.state(known)).toMatchObject({ ...upTo, history_done_at: null });
    const explained = { ...snapshot, lacksSent: 1, sentUpTo: { nonce: 4, height: head.height - 100 } };
    expect(await store.saveSnapshots('Ethereum', head, registry, [explained])).toBe(true);
    expect(await net.state(known)).toMatchObject({ nonce: '5', nonce_height: String(head.height) });
    expect((await net.state(known)).history_done_at).not.toBeNull();
    await source.query(
      `UPDATE "evm_address" SET "nonce" = $2, "nonce_height" = $3 WHERE "network_id" = 'Ethereum' AND "address" = $1`,
      [known, upTo.nonce, upTo.nonce_height],
    );
    const next = { ...snapshot, sentUpTo: undefined as undefined, toHistory: true };
    expect(await store.saveSnapshots('Ethereum', head, registry, [next])).toBe(true);
    expect(await net.state(known)).toMatchObject({ ...upTo, history_from: String(head.height - 150) });
    await insertAccount(source, fresh);
    // As the notification does: the job has looked for new addresses less than a minute ago.
    net.jobs.addresses.addressAdded(fresh);
    await net.jobs.addresses.run();
    expect((await net.state(fresh)).synced_height).not.toBeNull();
    expect(await store.nextHistory('Ethereum', '', 'gap')).toBe(known);
    expect(await store.nextHistory('Ethereum', known, 'gap')).toBeNull();
    expect(await store.nextHistory('Ethereum', '', 'old')).toBe(fresh);
  });

  it('notices a new payment at once while an older one is still open', async () => {
    const key = new TestKey(47);
    await insertAccount(source, key.address);
    let isSilent = false;
    const net = laggingNetwork(() => isSilent);
    await net.settle();
    isSilent = true;
    const refill = () => {
      const missing = 2n * COIN + COIN / 100n - net.chain.balance(key.address, null);
      net.chain.deposit(key.address, null, missing);
    };
    const pay = (nonce: number) => key.sign('Ethereum', { to: recipientOf('000001'), value: 5n, nonce });
    await passPayment(net, pay(0), refill);
    await ask(key.address);
    await setDue(key.address);
    await net.jobs.compare();
    await source.query(`UPDATE "evm_address" SET "due_at" = now() + interval '1 hour'`);
    net.chain.submit(pay(1));
    net.chain.mine(1);
    refill();
    net.chain.mine(1);
    await net.round();
    // The new one is there from its block; the old one is still counted as missing.
    expect((await net.ledger(key.address)).slice(4).map(({ kind }) => kind)).toEqual(['fee', 'native', 'native']);
    expect(await net.state(key.address)).toMatchObject({ nonce: '0', history_done_at: null });
    isSilent = false;
    await setDue(key.address);
    net.chain.mine(1);
    await net.round();
    expect(await net.ledger(key.address)).toHaveLength(10);
    expect((await net.state(key.address)).nonce).toBe('2');
    await net.expectExact(key.address);
  });

  it('calls a history complete only with the comparison that stores what it lacks, at the same head', async () => {
    const { address } = new TestKey(48);
    await insertAccount(source, address);
    // No index of internal transfers: 0.01 of the start balance stays unexplained.
    const net = network('Arbitrum');
    net.chain.mine(2);
    await net.round();
    const history = async () => (await net.state(address)).history_done_at;
    const open = () =>
      source.query(`SELECT "unexplained"::text AS "amount" FROM "evm_balance" WHERE "unexplained" IS NOT NULL`);
    await net.jobs.history.run();
    expect(net.jobs.state.read).toBe(1);
    expect([await history(), await open()]).toEqual([null, []]);
    // Read already: another run has nothing to do for it.
    const asked = indexed();
    await net.jobs.history.run();
    expect([indexed(), net.jobs.state.read]).toEqual([asked, 1]);
    // The run its end wakes needs no new head.
    await net.jobs.compare();
    expect(await history()).not.toBeNull();
    expect(await open()).toEqual([{ amount: (COIN / 100n).toString() }]);
  });

  it('changes nothing of a history that began anew while a turn was reading the one before', async () => {
    const { address } = new TestKey(49);
    await insertAccount(source, address);
    const net = network('Ethereum');
    await net.settle();
    const { store } = databaseStores(db);
    const registry = await store.registry('Ethereum');
    const head = await store.head('Ethereum');
    const restart = async () => {
      const snapshot = {
        address,
        historyAt: null as string | null,
        nonce: 0,
        balances: new Map<string, bigint | null>(),
        transactions: [],
        movements: [],
        gone: [],
        waiting: false,
        hasMoreLost: false,
        index: 'notAsked' as const,
        lacksSent: 0,
        toHistory: true,
      };
      expect(await store.saveSnapshots('Ethereum', head, registry, [snapshot])).toBe(true);
    };
    const scanned = async () => {
      const { history_height, history_from, history_scan_at, history_registry_at } = await net.state(address);
      return { history_height, history_from, history_scan_at, history_registry_at };
    };
    await restart();
    const scan = await store.openHistory('Ethereum', address, registry);
    expect(await store.historyReached('Ethereum', address, scan, scan.to - 1)).toBe(true);
    const old = { ...scan, to: scan.to - 1 };
    await restart();
    for (const isOpened of [false, true]) {
      if (isOpened) {
        // Another process has begun with the new one.
        await store.openHistory('Ethereum', address, registry);
      }
      const before = await scanned();
      expect(await store.historyReached('Ethereum', address, old, 5)).toBe(false);
      expect(await store.finishHistory('Ethereum', address, old)).toBe(false);
      expect(await scanned()).toEqual(before);
    }
    const again = await store.openHistory('Ethereum', address, registry);
    expect(again.to).toBe(head.height);
    expect(await store.finishHistory('Ethereum', address, again)).toBe(true);
    await net.settle();
    await net.expectExact(address);
  });

  it('finds a payment that left the balance as it was with its block, by the sender, for closed wallets too', async () => {
    const [open, closed] = [new TestKey(35), new TestKey(36)];
    const net = network('Ethereum');
    for (const { address } of [open, closed]) {
      await insertAccount(source, address);
    }
    await net.settle();
    await source.query(
      `UPDATE "evm_account_address" SET "last_requested_at" = now() - interval '16 minutes' WHERE "address" = $1`,
      [closed.address],
    );
    const before = [open, closed].map(({ address }) => net.chain.balance(address, null));
    for (const key of [open, closed]) {
      net.chain.submit(key.sign('Ethereum', { to: recipientOf('000001'), value: 5n, nonce: 0 }));
    }
    net.chain.mine(1);
    [open, closed].forEach(({ address }, at) =>
      net.chain.deposit(address, null, before[at] - net.chain.balance(address, null)),
    );
    net.chain.mine(1);
    // The nonces were compared less than five minutes ago, and nobody asks.
    await net.round();
    for (const { address } of [open, closed]) {
      expect((await net.ledger(address)).slice(4).map(({ kind }) => kind)).toEqual(['fee', 'native', 'native']);
      const { nonce, nonce_height, synced_height } = await net.state(address);
      expect([nonce, nonce_height]).toEqual(['1', synced_height]);
      await net.expectExact(address);
    }
    expect(net.jobs.log.messages('warn')).toEqual([]);
  });

  it('makes a sender due once, unless it is known up to its block or pauses after a failure', async () => {
    const { store } = databaseStores(db);
    const addresses = [41, 42, 43, 44].map((seed) => new TestKey(seed).address);
    const [behind, known, failed] = addresses;
    for (const [address, height, attempts] of [
      [behind, 9, 0],
      [known, 10, 0],
      [failed, 9, 3],
    ] as const) {
      await source.query(
        `INSERT INTO "evm_address" ("network_id", "address", "synced_height", "synced_at", "nonce", "nonce_height",
           "failed_attempts") VALUES ('Base', $1, 9, now(), 0, $2, $3)`,
        [address, height, attempts],
      );
    }
    expect(new Set(await store.watched('Base', addresses))).toEqual(new Set([behind, known, failed]));
    expect(await store.watched('Ethereum', addresses)).toEqual([]);
    const sent = new Map(addresses.map((address) => [address, 10]));
    expect(await store.markSent('Base', sent)).toBe(true);
    expect(await store.markSent('Base', sent)).toBe(false);
    expect(await source.query(`SELECT "address" FROM "evm_address" WHERE "due_at" IS NOT NULL`)).toEqual([
      { address: behind },
    ]);
    // A reorg below it: what the address sent above the fork is not known anymore.
    await rollBackAccounts(db, 'Base', 7);
    expect(await source.query(`SELECT DISTINCT "nonce_height"::int AS "height" FROM "evm_address"`)).toEqual([
      { height: 7 },
    ]);
  });

  it('compares the address of an account that reloads its balances, and answers once every token is stored', async () => {
    const { address } = new TestKey(41);
    const other = new TestKey(42);
    const accountId = await insertAccount(source, address);
    await insertAccount(source, other.address);
    const pending = [{ key: `${accountId}:1`, accountId }];
    const answered: string[] = [];
    let isOpen = false;
    let isSilent = false;
    const net = network('Ethereum', {
      balanceReloads: {
        pending: () => (isOpen ? pending.filter(({ key }) => !answered.includes(key)) : []),
        answered: (key) => void answered.push(key),
      },
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          balances: async (...args: Parameters<EvmProvider['balances']>) =>
            new Map(
              [...(await provider.balances(...args))].map(([owner, { native, tokens }]) => [
                owner,
                { native, tokens: new Map([...tokens].map(([token, amount]) => [token, isSilent ? null : amount])) },
              ]),
            ),
        }),
    });
    await net.settle();
    net.chain.mine(1);
    await net.jobs.head.run();
    // The stored balance is wrong, and nothing on the chain tells of it.
    await source.query(`UPDATE "evm_balance" SET "amount" = "amount" + 1 WHERE "asset_id" = $1`, [nativeAsset(net.id)]);
    const wrong = (await net.balances(other.address))[nativeAsset(net.id)];
    const index = indexed();
    const { looks } = net.jobs.state;
    isSilent = true;
    isOpen = true;
    await net.jobs.addresses.run();
    // A token did not answer: the reload stays open.
    expect(answered).toEqual([]);
    expect(await net.state(address)).toMatchObject({ incomplete_reads: 1 });
    isSilent = false;
    await setDue(address);
    net.chain.mine(1);
    await net.jobs.head.run();
    await net.jobs.addresses.run();
    expect(answered).toEqual([`${accountId}:1`]);
    await net.expectExact(address);
    // Only the account that asked is read.
    expect((await net.balances(other.address))[nativeAsset(net.id)]).toBe(wrong);
    // The reload asks for no look at the transfer index: the chain and the ledger agree, so its reads opened none, and
    // the index job, which alone asks the index, has nothing to ask.
    expect([net.jobs.state.looks, net.jobs.index.isOpen()]).toEqual([looks, false]);
    await net.jobs.index.run();
    expect(indexed()).toBe(index);
  });

  it('reads a token that does not answer by itself only for an open wallet', async () => {
    const { address } = new TestKey(37);
    await insertAccount(source, address);
    let isSilent = false;
    const net = network('Ethereum', {
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          balances: async (...args: Parameters<EvmProvider['balances']>) =>
            new Map(
              [...(await provider.balances(...args))].map(([owner, { native, tokens }]) => [
                owner,
                { native, tokens: new Map([...tokens].map(([token, amount]) => [token, isSilent ? null : amount])) },
              ]),
            ),
        }),
    });
    await net.settle();
    await source.query(`UPDATE "evm_account_address" SET "last_requested_at" = now() - interval '16 minutes'`);
    isSilent = true;
    await setDue(address);
    net.chain.mine(1);
    await net.round();
    expect(await net.state(address)).toMatchObject({ incomplete_reads: 1, due_at: null });
    // Its user comes back.
    await ask(address);
    isSilent = false;
    net.chain.mine(1);
    await net.round();
    expect(await net.state(address)).toMatchObject({ incomplete_reads: 0, due_at: null });
    await net.expectExact(address);
  });

  it('goes on with the next head while more transactions are lost than one run asks for', async () => {
    const { address } = new TestKey(38);
    await insertAccount(source, address);
    const net = network('Ethereum');
    await net.settle();
    await source.query(
      `INSERT INTO "evm_transaction" ("network_id", "hash", "from", "success", "fee", "l1_fee", "fee_known")
       SELECT 'Ethereum', '0x' || lpad(n::text, 64, '0'), $1, true, 1, 0, true FROM generate_series(1, $2::int) n`,
      [address, MAX_RECEIPTS + 1],
    );
    const left = async () => (await source.query(`SELECT 1 FROM "evm_transaction"`)).length;
    await setDue(address);
    net.chain.mine(1);
    await net.round();
    const { due_at, synced_at } = await net.state(address);
    expect(await left()).toBe(1);
    expect(due_at).toEqual(synced_at);
    net.chain.mine(1);
    await net.round();
    expect(await left()).toBe(0);
    expect((await net.state(address)).due_at).toBeNull();
  });

  it('stores a fee without the operator part when no node says it anymore, and marks it', async () => {
    const key = new TestKey(33);
    await insertAccount(source, key.address);
    const net = network('Base', {
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          receipt: async (hash: Hex) => {
            const receipt = await provider.receipt(hash);
            return receipt && { ...receipt, fee: receipt.fee - 1n, l1Fee: receipt.l1Fee - 1n, feeKnown: false };
          },
        }),
    });
    await net.settle();
    net.chain.submit(key.sign('Base', { to: recipientOf('000001'), value: 5n }));
    net.chain.mine(1);
    await net.round();
    expect(await source.query(`SELECT "fee_known" FROM "evm_transaction"`)).toEqual([{ fee_known: false }]);
    // The balance shows what is missing.
    expect(
      await source.query(`SELECT "unexplained"::text AS "open" FROM "evm_balance" WHERE "unexplained" IS NOT NULL`),
    ).toEqual([{ open: '-1' }]);
  });

  it('takes up more new addresses than one statement holds, and asks for lost transactions in parts', async () => {
    await source.query(
      `WITH accounts AS (INSERT INTO "wallet_account" ("id") SELECT gen_random_uuid() FROM generate_series(1, 1001)
         RETURNING "id")
       INSERT INTO "evm_account_address" ("wallet_account_id", "address")
       SELECT "id", '0x' || left(md5("id"::text) || md5("id"::text || 'x'), 40) FROM accounts`,
    );
    const { store } = databaseStores(db);
    const found = [await store.register('Ethereum'), await store.register('Ethereum')];
    expect(found.map(({ length }) => length)).toEqual([1_000, 1]);
    expect(new Set(found.flat())).toEqual(
      new Set(
        (await source.query('SELECT "address" FROM "evm_account_address"')).map((row: { address: Hex }) => row.address),
      ),
    );
    expect(await store.register('Ethereum')).toEqual([]);
    const { address } = new TestKey(34);
    await source.query(
      `INSERT INTO "evm_transaction" ("network_id", "hash", "from", "success", "fee", "l1_fee", "fee_known")
       SELECT 'Ethereum', '0x' || lpad(n::text, 64, '0'), $1, true, 1, 0, true FROM generate_series(1, 5) n`,
      [address],
    );
    const { hashes, more } = await store.withoutBlock('Ethereum', address, 4);
    expect([new Set(hashes).size, more]).toEqual([4, true]);
    expect((await store.withoutBlock('Ethereum', address, 5)).more).toBe(false);
  });

  it('stores nothing of a block that is not on the chain anymore', async () => {
    const { address } = new TestKey(9);
    await insertAccount(source, address);
    let moved = false;
    const net = network('Ethereum', {
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          nonce: async (...args: Parameters<EvmProvider['nonce']>) => {
            if (!moved) {
              moved = true;
              started.simulator.chain('Ethereum').reorg(1);
            }
            return provider.nonce(...args);
          },
        }),
    });
    await net.jobs.head.run();
    await net.jobs.compare();
    expect(moved).toBe(true);
    expect(await net.state(address)).toMatchObject({ synced_height: null });
    expect(await net.balances(address)).toEqual({});
    await net.settle();
    await net.expectExact(address);
  });

  it('stores the balances after a long stop at once, and the history job reads the blocks in between alone', async () => {
    const { address } = new TestKey(10);
    await insertAccount(source, address);
    const net = network('Ethereum');
    await net.settle();
    net.chain.deposit(address, net.first.contract, 11n);
    net.chain.deposit(address, null, 12n);
    const explained = Number((await net.state(address)).explained_height);
    net.chain.mine(2_500);
    await net.round();
    expect((await net.balances(address))['Ethereum:ETH']).toBe(net.chain.balance(address, null).toString());
    // After so many blocks nothing proves the last checkpoint, so it goes on from the newest one of confirmed depth.
    const [{ height }] = await source.query(
      `SELECT max("height") AS "height" FROM "evm_block" WHERE "network_id" = 'Ethereum' AND "height" <= $1`,
      [explained],
    );
    const valid = Number(height);
    expect(valid).toBeLessThanOrEqual(explained - EVM_NETWORKS.Ethereum.confirmations);
    expect(await net.state(address)).toMatchObject({ history_done_at: null, history_from: String(valid - 50) });
    const asked = started.simulator.requests.length;
    await net.settle();
    await net.expectExact(address);
    expect((await net.ledger(address)).slice(4).map(({ amount }) => amount)).toEqual(['12', '11']);
    expect((await net.state(address)).history_from).toBeNull();
    const from = started.simulator.requests
      .slice(asked)
      .filter(({ method }) => method === 'alchemy_getAssetTransfers')
      .map(({ params }) => Number((params[0] as { fromBlock: string }).fromBlock));
    expect(from.every((first) => first === valid - 50)).toBe(true);
    expect(from.length).toBeGreaterThan(0);
  });

  it.each([41, 2_000])(
    'catches up by itself after a restart with the native transfers of %i blocks',
    async (blocks) => {
      const key = new TestKey(29);
      await insertAccount(source, key.address);
      const before = network('Ethereum');
      await before.settle();
      const { chain } = before;
      chain.deposit(key.address, null, 12n);
      chain.submit(key.sign('Ethereum', { to: recipientOf('000001'), value: 5n }));
      chain.mine(blocks);
      // The service starts anew, and nobody asks for the address.
      const net = network('Ethereum');
      await net.round();
      expect((await net.balances(key.address))['Ethereum:ETH']).toBe(chain.balance(key.address, null).toString());
      // Beyond 400 blocks nothing proves the last checkpoint: the newest of the four is taken back and read again below.
      expect(await net.ledger(key.address)).toHaveLength(blocks > 400 ? 3 : 4);
      expect((await net.state(key.address)).history_done_at).toBeNull();
      expect(net.jobs.state.histories).toBe(1);
      await net.jobs.history.run();
      expect((await net.ledger(key.address)).slice(4).map(({ kind }) => kind)).toEqual(['fee', 'native', 'native']);
      await net.expectExact(key.address);

      // An internal transfer among blocks nobody read, on a proven chain, that the index does not name: one load, one
      // last look, then it stays open.
      const gap = Math.min(blocks, 400);
      const silent = network('Ethereum', {
        wrap: (provider): EvmProvider =>
          Object.assign(Object.create(provider), {
            indexedTransfers: async (query: Parameters<EvmProvider['indexedTransfers']>[0]) => {
              await provider.indexedTransfers(query);
              return { transfers: [], next: null };
            },
          }),
      });
      await silent.settle();
      chain.deposit(key.address, null, 13n, { internal: true });
      const asked = indexed();
      for (let count = 0; count < 5; count += 1) {
        chain.mine(gap);
        await setDue(key.address);
        await silent.round();
        await silent.jobs.history.run();
      }
      expect(silent.jobs.state.histories).toBe(1);
      expect(indexed() - asked).toBe(4 + 2);
      expect(
        await source.query(`SELECT "unexplained"::text AS "open" FROM "evm_balance" WHERE "unexplained" IS NOT NULL`),
      ).toEqual([{ open: '13' }]);
    },
  );

  it('takes every request of an address up at once, however many accounts ask for it and how soon, each once', async () => {
    const { address } = new TestKey(30);
    const accounts = [await insertAccount(source, address), await insertAccount(source, address)];
    const { store, chainStore } = databaseStores(db);
    await store.register('Ethereum');
    const head = { height: 5, hash: `0x${'5'.repeat(64)}` as Hex, time: new Date() };
    // The provider is asked after every request of this test.
    await chainStore.saveHead('Ethereum', 1n, head, { forkHeight: null, anchor: null, checkedAt: 'infinity' });
    const refreshing = () =>
      Promise.all(
        accounts.map(async (account) => (await new EvmReadStore(source).account(account, 'Ethereum')).refreshing),
      );
    // Times in the order of the requests, whatever the clock does during this test.
    const askAs = (account: string, hours: number) =>
      source.query(
        `UPDATE "evm_account_address" SET "asked_at" = now() + make_interval(hours => $2) WHERE "wallet_account_id" = $1`,
        [account, hours],
      );
    await askAs(accounts[0], 1);
    expect(await store.takeRequests('Ethereum')).toEqual([address]);
    // The comparison ends, and the other account asks right after it.
    await source.query(`UPDATE "evm_address" SET "synced_height" = 5, "index_due" = false, "due_at" = NULL`);
    expect(await refreshing()).toEqual([false, false]);
    await askAs(accounts[1], 2);
    // Not taken up yet, and its user is told so.
    expect(await refreshing()).toEqual([false, true]);
    // No ten seconds lie between the two: the second one is compared with the chain like the first, at the same block
    // again, and both accounts are told that their address is being compared.
    expect(await store.takeRequests('Ethereum')).toEqual([address]);
    expect(await network('Ethereum').state(address)).toMatchObject({ index_due: true, comparing: true });
    expect((await store.due('Ethereum', 5, 10, [])).map((row) => row.address)).toEqual([address]);
    expect(await refreshing()).toEqual([true, true]);
    expect(await store.takeRequests('Ethereum')).toEqual([]);
  });

  it('reads a token that joins the registry later, and that token alone', async () => {
    const { address } = new TestKey(11);
    const net = network('Base');
    await source.query(`DELETE FROM "wallet_asset" WHERE "id" = 'Base:ZCHF'`);
    try {
      await insertAccount(source, address);
      await net.settle();
      expect(Object.keys(await net.balances(address))).toEqual(['Base:ETH', 'Base:USDC']);
    } finally {
      await insertRegistry(source, 'Base');
    }
    const asked = started.simulator.requests.length;
    await net.settle();
    await net.expectExact(address);
    const contracts = started.simulator.requests
      .slice(asked)
      .filter(({ method }) => method === 'alchemy_getAssetTransfers')
      .map(({ params }) => (params[0] as { contractAddresses?: Hex[] }).contractAddresses);
    expect(contracts.filter(Boolean)).toEqual([[net.second.contract], [net.second.contract]]);
  });

  it('gives every customer the same turn of the old history, and goes on where it stopped', async () => {
    const heavy = new TestKey(12).address;
    const light = new TestKey(13).address;
    for (const address of [heavy, light]) {
      await insertAccount(source, address);
    }
    const net = network('Ethereum', {
      // Pages of three entries, so 40 requests are not enough for the heavy address.
      wrap: (provider): EvmProvider =>
        Object.assign(Object.create(provider), {
          indexedTransfers: async (query: Parameters<EvmProvider['indexedTransfers']>[0]) => {
            const { transfers } = await provider.indexedTransfers({ ...query, page: null });
            const at = Number(query.page ?? 0);
            return { transfers: transfers.slice(at, at + 3), next: at + 3 < transfers.length ? String(at + 3) : null };
          },
        }),
    });
    for (let count = 0; count < 200; count += 1) {
      net.chain.deposit(heavy, null, BigInt(count + 1), { ago: (count + 40) * 60_000 });
    }
    await net.round();
    await net.jobs.history.run();
    expect((await net.state(light)).history_height).toBe('0');
    const first = await net.state(heavy);
    expect(first.history_done_at).toBeNull();
    expect(Number(first.history_height)).toBeGreaterThan(0);
    await net.settle();
    await net.settle();
    expect((await net.state(heavy)).history_done_at).not.toBeNull();
    await net.expectExact(heavy);
  });

  it('asks for a deleted account no more', async () => {
    const { address } = new TestKey(14);
    const account = await insertAccount(source, address);
    const net = network('Ethereum');
    await net.settle();
    await source.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [account]);
    expect(await source.query('SELECT 1 FROM "evm_account_address"')).toEqual([]);
    await setDue(address);
    net.chain.mine(1);
    const asked = started.simulator.requests.length;
    await net.jobs.changes.run();
    await net.jobs.compare();
    await net.jobs.history.run();
    expect(started.simulator.requests).toHaveLength(asked);
  });

  it('lets the next head read an address again after its first failure, and then after a pause that grows', async () => {
    const { address } = new TestKey(15);
    await insertAccount(source, address);
    const { store, chainStore } = databaseStores(db);
    const head = { height: 5, hash: `0x${'5'.repeat(64)}` as Hex, time: new Date() };
    await chainStore.saveHead('Ethereum', 1n, head, { forkHeight: null, anchor: null });
    await store.register('Ethereum');
    const databaseTime = async (): Promise<number> =>
      (await source.query('SELECT clock_timestamp() AS "time"'))[0].time.getTime();
    for (const seconds of [0, 1, 3, 7, 15, 31, 63, 127, 255, 300, 300]) {
      const before = await databaseTime();
      await store.fail('Ethereum', address, 'x'.repeat(600));
      const after = await databaseTime();
      const { due_at, last_error } = await network('Ethereum').state(address);
      expect(last_error).toHaveLength(500);
      // The pause counts from the write, which lies between the two times.
      const failedAt = due_at.getTime() - seconds * 1_000;
      expect(failedAt).toBeGreaterThanOrEqual(before);
      expect(failedAt).toBeLessThanOrEqual(after);
      if (seconds === 0) {
        // Due already: only the head it failed at leaves it out.
        const due = async (except: Hex[]) => (await store.due('Ethereum', 5, 10, except)).map((row) => row.address);
        expect([await due([address]), await due([])]).toEqual([[], [address]]);
      }
    }
    // The user asks: the pause is over, each request once.
    const dueNow = async () => (await store.due('Ethereum', 5, 10, [])).map((row) => row.address);
    expect(await dueNow()).toEqual([]);
    await ask(address);
    expect(await store.takeRequests('Ethereum')).toEqual([address]);
    expect(await dueNow()).toEqual([address]);
    expect((await network('Ethereum').state(address)).failed_attempts).toBe(1);
    expect(await store.takeRequests('Ethereum')).toEqual([]);
    // One nobody waits for anymore is taken up no more.
    await source.query(`UPDATE "evm_address" SET "asked_at" = NULL`);
    await source.query(`UPDATE "evm_account_address" SET "asked_at" = now() - interval '16 minutes'`);
    expect(await store.takeRequests('Ethereum')).toEqual([]);
  });

  describe('the live account events', () => {
    /** The channel of the test's own markers. */
    const MARKERS = 'evm_live_events_test_marker';
    let listen: Client;
    let received: string[] = [];
    let markersSent = 0;
    let lastMarker = 0;

    beforeAll(async () => {
      listen = new Client({ connectionString: testDatabaseUrl() });
      await listen.connect();
      listen.on('notification', ({ channel, payload }) => {
        if (channel === MARKERS) {
          lastMarker = Number(payload);
        } else {
          received.push(payload ?? '');
        }
      });
      await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
      await listen.query(`LISTEN "${MARKERS}"`);
    });

    afterAll(() => listen?.end());

    /** Notifications come in the order of the commits, so all of them are there once a later marker is. */
    async function settled(): Promise<void> {
      const marker = ++markersSent;
      await listen.query('SELECT pg_notify($1, $2)', [MARKERS, String(marker)]);
      await pollUntil(() => lastMarker >= marker);
    }

    /** The different notifications `write` caused. */
    async function notified(write: () => Promise<unknown>): Promise<string[]> {
      await settled();
      received = [];
      await write();
      await settled();
      return [...new Set(received)].sort();
    }

    const chainOf = (...accounts: string[]) => accounts.map((id) => `${id}:chain`).sort();

    it('tell every account of an address of each change the sync stores, and nobody else', async () => {
      const key = new TestKey(21);
      const [first, second, bystander] = [
        await insertAccount(source, key.address),
        await insertAccount(source, key.address),
        await insertAccount(source, new TestKey(22).address),
      ];
      const net = network('Ethereum');
      net.chain.mine(2);
      // The first sync, then the old history.
      await net.jobs.head.run();
      expect(await notified(() => net.jobs.compare())).toEqual(chainOf(first, second, bystander));
      expect(await notified(() => net.jobs.history.run())).toEqual(chainOf(first, second, bystander));
      await net.settle();

      // The head itself tells every account (evm-live-heads.db-spec.ts); this is what the jobs after it find.
      const afterHead = async () => {
        await net.jobs.head.run();
        return notified(async () => {
          await net.jobs.changes.run();
          await net.jobs.compare();
        });
      };
      // A block without anything for them, and the same data read once more.
      net.chain.mine(1);
      expect(await afterHead()).toEqual([]);
      await setDue(key.address);
      net.chain.mine(1);
      expect(await afterHead()).toEqual([]);

      net.chain.deposit(key.address, net.first.contract, 3n);
      net.chain.mine(1);
      expect(await afterHead()).toEqual(chainOf(first, second));

      net.chain.submit(key.sign('Ethereum', { to: recipientOf('000001'), value: 5n }));
      net.chain.mine(1);
      expect(await afterHead()).toEqual(chainOf(first, second));
      net.chain.reorg(1);
      const reorg = await notified(() => net.jobs.head.run());
      // Every open app hears that what the contracts hold of an address is taken back.
      const others = reorg.filter((payload) => payload !== '*:evmHead');
      expect(others).toEqual(['*:deuroFrankencoin', ...chainOf(first, second)]);
      net.chain.mine(1);
      await setDue(key.address);
      expect(await afterHead()).toEqual(chainOf(first, second));
    });

    it('come with the write, once per transaction, and never for one that rolls back', async () => {
      const { address } = new TestKey(23);
      const account = await insertAccount(source, address);
      const nobody = new TestKey(24).address;
      const spender = new TestKey(25).address;
      const hash = `0x${'2b'.repeat(32)}`;
      for (const owner of [address, nobody]) {
        await source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Base', $1)`, [owner]);
      }
      const write = async (...statements: [string, unknown[]][]) => {
        await settled();
        received = [];
        await source.transaction(async (tx) => {
          for (const [sql, params] of statements) {
            await tx.query(sql, params);
          }
        });
        await settled();
        return [...received];
      };
      const balance = (owner: string): [string, unknown[]] => [
        `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
         VALUES ('Base', $1, 'Base:ETH', 7, 1)`,
        [owner],
      ];
      const transfer = (owner: string, id: string): [string, unknown[]] => [
        `INSERT INTO "evm_transfer" ("network_id", "address", "id", "hash", "asset_id", "kind", "amount", "height",
           "block_time") VALUES ('Base', $1, $2, $3, 'Base:ETH', 'native', 7, 1, now())`,
        [owner, id, hash],
      ];
      const ofAddress = (sql: string): [string, unknown[]] => [`${sql} WHERE "address" = $1`, [address]];
      const ofTransaction = (set: string): [string, unknown[]] => [
        `UPDATE "evm_transaction" SET ${set} WHERE "hash" = $1`,
        [hash],
      ];
      const once = [`${account}:chain`];

      expect(await write(balance(nobody), transfer(nobody, 'a'))).toEqual([]);
      expect(await write(balance(address), transfer(address, 'a'), transfer(address, 'b'))).toEqual(once);
      // Only the height the balance was read at, and the bookkeeping of the sync.
      expect(await write(ofAddress('UPDATE "evm_balance" SET "height" = 2'))).toEqual([]);
      expect(await write(ofAddress('UPDATE "evm_balance" SET "amount" = 8'))).toEqual(once);
      const difference = `"unexplained" = 1, "unexplained_height" = 2, "unexplained_since" = now()`;
      expect(await write(ofAddress(`UPDATE "evm_balance" SET ${difference}`))).toEqual(once);
      expect(await write(ofAddress(`UPDATE "evm_balance" SET ${difference}`))).toEqual([]);
      expect(await write(ofAddress('UPDATE "evm_address" SET "synced_height" = 1'))).toEqual(once);
      expect(
        await write(ofAddress('UPDATE "evm_address" SET "synced_height" = 2, "synced_at" = now(), "due_at" = now()')),
      ).toEqual([]);
      expect(await write(ofAddress('UPDATE "evm_address" SET "history_done_at" = now()'))).toEqual(once);
      // A token that cannot be read, still cannot, and can again: `complete` follows the first and the last.
      for (const [reads, expected] of [
        [1, once],
        [2, []],
        [0, once],
      ] as const) {
        expect(await write(ofAddress(`UPDATE "evm_address" SET "incomplete_reads" = ${reads}`))).toEqual(expected);
      }
      expect(await write(ofAddress('UPDATE "evm_transfer" SET "amount" = 6'))).toEqual(once);
      expect(await write(ofAddress('DELETE FROM "evm_transfer"'))).toEqual(once);
      expect(await write(ofAddress('DELETE FROM "evm_balance"'))).toEqual(once);

      // Somebody else paid the transaction: `moved` names the address of the account.
      await source.query(
        `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "success", "fee", "l1_fee")
         VALUES ('Base', $1, 1, now(), $2, true, 1, 0)`,
        [hash, spender],
      );
      const lost = `"height" = NULL, "block_time" = NULL, "moved" = ARRAY['${address}']`;
      expect(await write(ofTransaction(lost))).toEqual(once);
      expect(await write(ofTransaction(`"height" = 2, "block_time" = now(), "moved" = NULL`))).toEqual(once);
      expect(await write(ofTransaction('"fee" = 2'))).toEqual([]);
      // Gone for good: from a block with its transfers, which tell it, or after a reorg alone.
      const gone: [string, unknown[]] = ['DELETE FROM "evm_transaction" WHERE "hash" = $1', [hash]];
      expect(await write(ofTransaction(lost))).toEqual(once);
      expect(await write(gone)).toEqual(once);
      const again = (from: string, height: number | null): [string, unknown[]] => [
        `INSERT INTO "evm_transaction" ("network_id", "hash", "height", "block_time", "from", "success", "fee", "l1_fee")
         VALUES ('Base', $1, $3, CASE WHEN $3::bigint IS NULL THEN NULL ELSE now() END, $2, true, 1, 0)`,
        [hash, from, height],
      ];
      // Whether the fee is whole is told to who paid it.
      expect(await write(again(address, 3), ofTransaction('"fee_known" = false'))).toEqual(once);
      expect(await write(ofTransaction('"fee_known" = false'), gone)).toEqual([]);
      expect(await write(again(address, 3), gone)).toEqual([]);
      expect(await write(again(address, null), gone)).toEqual(once);
      expect(await write(again(nobody, null), gone)).toEqual([]);

      const failing = () =>
        source.transaction(async (tx) => {
          await tx.query(...balance(address));
          throw new Error('rolled back');
        });
      expect(await notified(() => expect(failing()).rejects.toThrow('rolled back'))).toEqual([]);
    });
  });

  describe('the schema', () => {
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

    it('lets wallet-api read the chain data and write only the addresses of its accounts', async () => {
      for (const table of EVM_ACCOUNT_CHAIN_TABLES) {
        expect(await asRole(API_ROLE, `SELECT * FROM "${table}"`)).toBe('ok');
        expect(await asRole(API_ROLE, `DELETE FROM "${table}"`)).toContain('permission denied');
        expect(await asRole(SYNC_ROLE, `DELETE FROM "${table}"`)).toBe('ok');
      }
      const requested = `UPDATE "evm_account_address" SET "last_requested_at" = now(), "asked_at" = now()`;
      expect(await asRole(API_ROLE, requested)).toBe('ok');
      expect(await asRole(API_ROLE, `UPDATE "evm_account_address" SET "address" = ''`)).toContain('permission denied');
      expect(await asRole(SYNC_ROLE, requested)).toContain('permission denied');
      expect(await asRole(SYNC_ROLE, 'SELECT * FROM "evm_account_address"')).toBe('ok');
    });

    it('refuses an asset that is not in the registry and an address that is none', async () => {
      const { address } = new TestKey(16);
      await source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Base', $1)`, [address]);
      const balance = (asset: string) =>
        source.query(
          `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height")
           VALUES ('Base', $1, $2, 1, 1)`,
          [address, asset],
        );
      await expect(balance('Base:SCAM')).rejects.toThrow('foreign key');
      await balance('Base:ETH');
      await expect(
        source.query(`INSERT INTO "evm_address" ("network_id", "address") VALUES ('Base', $1)`, [
          `0x${address.slice(2).toUpperCase()}`,
        ]),
      ).rejects.toThrow('check constraint');
    });

    it('lets nobody call the functions of the live events directly', async () => {
      for (const role of [API_ROLE, SYNC_ROLE]) {
        for (const name of EVM_LIVE_FUNCTIONS) {
          const [{ allowed }] = await source.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS "allowed"`, [
            role,
            `${name}()`,
          ]);
          expect(allowed).toBe(false);
        }
      }
    });

    it('goes back and forward again, and takes over the addresses that are one', async () => {
      const accounts = [];
      const checksummed = '0x52908400098527886E0F7030069857D2E4169EE7';
      for (const address of [checksummed, 'any text']) {
        const [{ id }] = await source.query(`INSERT INTO "wallet_account" DEFAULT VALUES RETURNING "id"`);
        await source.query(
          `INSERT INTO "passkey_address" ("wallet_account_id", "chain", "address") VALUES ($1, 'ethereum', $2)`,
          [id, address],
        );
        accounts.push(id);
      }
      const migration = new EvmAccounts1799541600000();
      // They add columns, indexes and triggers to these tables: they go before them and come back after them.
      const later = [
        new EvmLiveHeads1799557300000(),
        new DeuroFrankencoinBounds1799573500000(),
        new DeuroFrankencoinShares1799579400000(),
      ];
      /** What belongs to the addresses of the accounts: every trigger and every index. */
      const parts = () =>
        source.query(
          `SELECT pg_get_triggerdef("oid") AS "part" FROM pg_trigger
           WHERE NOT tgisinternal AND tgrelid = '"evm_account_address"'::regclass
           UNION ALL SELECT "indexdef" FROM pg_indexes WHERE "tablename" = 'evm_account_address' ORDER BY 1`,
        );
      const before = await parts();
      expect(JSON.stringify(before)).toContain('evm_account_address_registered');
      const runner = source.createQueryRunner();
      const named = async (catalog: string, column: string) =>
        (
          await runner.query(
            `SELECT "${column}" AS "name" FROM "${catalog}" WHERE "${column}" LIKE 'evm\\_live\\_%' ORDER BY 1`,
          )
        ).map((row: { name: string }) => row.name);
      try {
        for (const each of [...later].reverse()) {
          await each.down(runner);
        }
        await migration.down(runner);
        for (const table of ['evm_account_address', ...EVM_ACCOUNT_CHAIN_TABLES]) {
          expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
        }
        expect(await named('pg_proc', 'proname')).toEqual([]);
        await migration.up(runner);
        expect(await named('pg_proc', 'proname')).toEqual([...EVM_LIVE_FUNCTIONS].sort());
        expect(await named('pg_trigger', 'tgname')).toEqual(EVM_LIVE_TRIGGERS.map(({ name }) => name).sort());
        for (const each of later) {
          await each.up(runner);
        }
      } finally {
        await runner.release();
      }
      expect(await parts()).toEqual(before);
      expect(await source.query('SELECT "wallet_account_id", "address" FROM "evm_account_address"')).toEqual([
        { wallet_account_id: accounts[0], address: checksummed.toLowerCase() },
      ]);
    });
  });
});
