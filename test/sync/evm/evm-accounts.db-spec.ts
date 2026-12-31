import { DataSource } from 'typeorm';
import { PROFILES, UNKNOWN_TOKEN } from '../../../simulators/evm/profiles';
import { decodeTransaction } from '../../../simulators/evm/transaction';
import { API_ROLE, SYNC_ROLE } from '../../../src/database/database-roles';
import type { Hex } from '../../../src/evm/evm-hex';
import type { EvmNetworkId } from '../../../src/evm/evm-networks';
import { EVM_ACCOUNT_CHAIN_TABLES, EvmAccounts1799541600000 } from '../../../src/migrations/1799541600000-EvmAccounts';
import type { SyncDatabase } from '../../../src/sync/database';
import type { EvmProvider } from '../../../src/sync/evm/evm-provider';
import { TestKey, recipientOf, startSimulator, tokenTransfer, tokenTransferFrom } from '../../evm/support/evm.fixtures';
import { freshSchema, syncDatabase } from '../support/database';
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
        await jobs.addresses.run();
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
         "synced_height" = "synced_height" - 40, "native_height" = 0, "due_at" = now() - interval '1 second'`,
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

  it('turns what the index never shows into one adjustment after ten minutes, and takes a late transfer for it', async () => {
    const { address } = new TestKey(5);
    await insertAccount(source, address);
    const net = network('Arbitrum');
    await net.settle();
    // Arbitrum has no index of internal transfers: 0.01 of the start balance is unexplained.
    const open = `SELECT "unexplained"::text AS "amount" FROM "evm_balance" WHERE "unexplained" IS NOT NULL`;
    expect(await source.query(open)).toEqual([{ amount: (COIN / 100n).toString() }]);
    expect((await net.state(address)).due_at).not.toBeNull();
    net.chain.mine(9 * 60 * 4);
    await setDue(address);
    await net.round();
    expect((await net.ledger(address)).some(({ kind }) => kind === 'adjustment')).toBe(false);
    net.chain.mine(2 * 60 * 4);
    await setDue(address);
    await net.round();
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
    await net.jobs.addresses.run();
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
    await net.jobs.addresses.run();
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

  it('finds the fee of a reverted payment again after a reorg, which no index names', async () => {
    const key = new TestKey(8);
    await insertAccount(source, key.address);
    const net = network('Ethereum');
    await net.settle();
    const raw = key.sign('Ethereum', { to: net.first.contract, data: tokenTransfer(recipientOf('c0de04'), 5n) });
    net.chain.submit(raw);
    await net.settle();
    // The index shows no reverted transaction, so its fee is a difference at first.
    expect(await source.query('SELECT 1 FROM "evm_balance" WHERE "unexplained" < 0')).toHaveLength(1);
    const receipt = await started.provider('Ethereum').receipt(decodeTransaction(raw).hash);
    const { hash, height, from, to, success, fee, l1Fee } = receipt;
    const { store } = databaseStores(db);
    const head = await store.head('Ethereum');
    const time = new Date(net.chain.block(height).time * 1000);
    await store.saveHistory('Ethereum', key.address, head, {
      transactions: [{ hash, height, time, from, to, success, fee, l1Fee }],
      movements: [],
    });
    net.chain.reorg(net.chain.height() - height + 1);
    await net.jobs.head.run();
    net.chain.mine(1);
    await setDue(key.address);
    await net.round();
    expect((await net.ledger(key.address)).at(-1)).toMatchObject({ kind: 'fee', hash, amount: `-${fee}` });
    await net.expectExact(key.address);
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
    await net.jobs.addresses.run();
    expect(moved).toBe(true);
    expect(await net.state(address)).toMatchObject({ synced_height: null });
    expect(await net.balances(address)).toEqual({});
    await net.settle();
    await net.expectExact(address);
  });

  it('reads the gap after a stop from the index', async () => {
    const { address } = new TestKey(10);
    await insertAccount(source, address);
    const net = network('Ethereum');
    await net.settle();
    net.chain.deposit(address, net.first.contract, 11n);
    net.chain.deposit(address, null, 12n);
    net.chain.mine(2_500);
    await net.settle();
    await net.expectExact(address);
    expect((await net.ledger(address)).slice(4).map(({ amount }) => amount)).toEqual(['12', '11']);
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
    expect((await net.state(light)).history_done_at).not.toBeNull();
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
    await net.jobs.addresses.run();
    await net.jobs.history.run();
    expect(started.simulator.requests).toHaveLength(asked);
  });

  it('backs off for an address that fails', async () => {
    const { address } = new TestKey(15);
    await insertAccount(source, address);
    const { store } = databaseStores(db);
    await store.register('Ethereum');
    const databaseTime = async (): Promise<number> =>
      (await source.query('SELECT clock_timestamp() AS "time"'))[0].time.getTime();
    for (const minutes of [1, 2, 4, 8, 16, 32, 60, 60]) {
      const before = await databaseTime();
      await store.fail('Ethereum', address, 'x'.repeat(600));
      const after = await databaseTime();
      const { due_at, last_error } = await network('Ethereum').state(address);
      expect(last_error).toHaveLength(500);
      // The pause counts from the write, which lies between the two times.
      const failedAt = due_at.getTime() - minutes * 60_000;
      expect(failedAt).toBeGreaterThanOrEqual(before);
      expect(failedAt).toBeLessThanOrEqual(after);
    }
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
      const requested = `UPDATE "evm_account_address" SET "last_requested_at" = now()`;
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
      const runner = source.createQueryRunner();
      try {
        await migration.down(runner);
        for (const table of ['evm_account_address', ...EVM_ACCOUNT_CHAIN_TABLES]) {
          expect(await runner.query('SELECT to_regclass($1) AS "table"', [table])).toEqual([{ table: null }]);
        }
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      expect(await source.query('SELECT "wallet_account_id", "address" FROM "evm_account_address"')).toEqual([
        { wallet_account_id: accounts[0], address: checksummed.toLowerCase() },
      ]);
    });
  });
});
