import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import {
  WAYSTONE_PORTFOLIO_CHANNEL,
  WAYSTONE_PORTFOLIO_CHECK_CHANNEL,
  WAYSTONE_PORTFOLIO_READS,
  WAYSTONE_PORTFOLIO_TRIGGERS,
  WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS,
  WaystonePortfolio1799581500000,
} from '../../src/migrations/1799581500000-WaystonePortfolio';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore as ApiPortfolioStore } from '../../src/portfolio/portfolio.store';
import { Queryable, SyncDatabase } from '../../src/sync/database';
import { SyncMetrics } from '../../src/sync/metrics';
import { bitcoinHoldings } from '../../src/sync/portfolio/bitcoin-portfolio-source';
import { PORTFOLIO_BATCH, portfolioJob, portfolioModule } from '../../src/sync/portfolio/portfolio.module';
import { PortfolioStore } from '../../src/sync/portfolio/portfolio-store';
import type { SyncContext, SyncModule } from '../../src/sync/sync-app';
import { WAYSTONE_CHANGE_MISSED, waystonePortfolioNet } from '../../src/sync/waystone/waystone-portfolio-net';
import {
  readWaystoneCurrent,
  takeWaystoneMarks,
  waystoneHoldings,
  waystoneMark,
  waystoneTime,
} from '../../src/sync/waystone/waystone-portfolio-source';
import {
  WaystoneUtxo,
  forgetScanOf,
  forgetScannedScripts,
  recordScannedScripts,
  recordUtxoScan,
  storeNodeState,
  storeUtxos,
  tryRunLock,
} from '../../src/sync/waystone/waystone-store';
import { withSwitchesAsync } from '../environment-switches.fixtures';
import { observe, pollUntil } from '../support/poll';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

// The live address of the Waystone test network as a holding of the pre-computed portfolio (README.md, "Portfolio"): its
// balance is a part of the test coins (`test:BTC`), known only once a scan read the address, `stale` while
// `balanceStale` of `GET live/account` is true, with the changes of the balance as its history. Every change of it wakes
// the portfolio job through the database. The job and the scans run with the rights of the sync role.

const PRF = '00000000-0000-4000-8000-0000000000f1';
const PASSWORD = '00000000-0000-4000-8000-0000000000f2';
const DAY = 24 * 60 * 60;
const MUTINYNET = 'BitcoinMutinynet';
const scriptOf = (byte: string) => `5220${byte.repeat(32)}`;
const SCRIPT = scriptOf('a1');
const SCRIPT_2 = scriptOf('a2');

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('the Waystone test network in the portfolio', () => {
  let owner: DataSource;
  let api: DataSource;
  let db: SyncDatabase;

  beforeAll(async () => {
    owner = await freshSchema();
    db = SyncDatabase.connect(roleUrl(SYNC_ROLE), new MemoryLogger());
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
  }, 60_000);

  afterAll(async () => {
    await api?.destroy();
    await db?.close();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "portfolio_account", "waystone_utxo", "waystone_balance_change", "waystone_address_scan",
         "waystone_address_read", "waystone_portfolio_mark", "waystone_node_state", "sync_job_state", "price_quote", "price_point", "btc_chain_tip",
         "btc_watched_address", "btc_wallet_descriptor" CASCADE`,
    );
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      PRF,
      PASSWORD,
    ]);
    for (const currency of ['chf', 'eur', 'usd']) {
      await owner.query(`INSERT INTO "price_quote" VALUES ('btc', $1, 50000, now(), now())`, [currency]);
      for (const period of ['1d', '1w', '1m', '1y', 'all']) {
        await owner.query(
          `INSERT INTO "price_point" VALUES ('btc', $1, $2, now() - interval '400 days', 50000, now())`,
          [currency, period],
        );
      }
    }
    await node('ok');
  });

  const node = (status: 'ok' | 'unavailable') => storeNodeState(db, status, 300, null);

  /** What `POST live/address` stores: another script replaces the address of the account. */
  const register = (account: string, script = SCRIPT) =>
    owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
       VALUES ($1, 'secp256k1+secp521r1+shrincs', 'aa', 'bcrt1z', $2, 'bb', 'cc', 67, 3)
       ON CONFLICT ("wallet_account_id") DO UPDATE SET "script_pubkey" = EXCLUDED."script_pubkey", "updated_at" = now()`,
      [account, script],
    );

  const output = (txid: string, amountSats: number, scriptPubKey = SCRIPT): WaystoneUtxo => ({
    txid: txid.repeat(32),
    vout: 0,
    scriptPubKey,
    amountSats,
    height: 300,
    coinbase: false,
  });

  /** A scan that read `scripts` and found `utxos`, in the order and the one transaction of the job. */
  const scan = (utxos: WaystoneUtxo[], scripts = [SCRIPT]) =>
    db.transaction(async (tx) => {
      await recordScannedScripts(tx, scripts);
      await recordUtxoScan(tx, null);
      await storeUtxos(tx, utxos);
    });

  const run = (waystone = true, blockchains: string[] = []) =>
    portfolioJob(
      db,
      { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains, waystone },
      () => undefined,
      new MemoryLogger(),
      bitcoinHoldings,
    ).run();

  const holdings = async (account: string) =>
    (
      await owner.query(
        `SELECT "asset_id", "source", "state", "balance"::text AS "balance", "value_chf", "test_value"
         FROM "portfolio_holding" WHERE "wallet_account_id" = $1 ORDER BY "asset_id"`,
        [account],
      )
    ).map((row: Record<string, unknown>) => [
      row.asset_id,
      row.source,
      row.state,
      row.balance,
      row.value_chf,
      row.test_value,
    ]);
  const waystone = (state: string, balance: string | null, value: number | null) => [
    ['Waystone:BTC', 'waystone', state, balance, value, true],
  ];
  const stored = async (account: string) =>
    (await owner.query(`SELECT * FROM "portfolio_account" WHERE "wallet_account_id" = $1`, [account]))[0];

  const families = new WalletFamilies({ bitcoin: true, spark: false, evm: false });
  const service = (effective = true) =>
    new PortfolioService(
      new ApiPortfolioStore(api),
      featuresWith({ portfolioHistory: true }) as WalletFeatures,
      families,
      networksWith({ Waystone: effective }, { families }),
    );

  describe.each([
    ['prf', PRF],
    ['password', PASSWORD],
  ])('for an account with seed protection %s', (_protection, account) => {
    it('has a balance only once a scan read the address, never 0 before, then the one of its outputs', async () => {
      await register(account);
      await run();
      expect(await holdings(account)).toEqual(waystone('syncing', null, null));
      await expect(service().portfolio(account, 'chf')).resolves.toMatchObject({ state: 'syncing', total: null });
      await scan([]);
      await run();
      expect(await holdings(account)).toEqual(waystone('synced', '0', 0));
      // 21'000 sats at 50'000 per bitcoin: 10.50.
      await scan([output('11', 20_000), output('12', 1_000)]);
      await run();
      expect(await holdings(account)).toEqual(waystone('synced', '21000', 10.5));
      await expect(service().portfolio(account, 'chf')).resolves.toMatchObject({
        state: 'synced',
        total: 10.5,
        testValue: true,
      });
    });
  });

  it('is part of the one holding of the Bitcoin test coins, and is left out while the network is off', async () => {
    await owner.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, 200, $2, 200, now())`,
      [MUTINYNET, 'ab'.repeat(32)],
    );
    const [descriptor] = await owner.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}, now()) RETURNING "id"`,
      [MUTINYNET, PRF, 'wpkh(waystone)'],
    );
    await owner.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
         "status", "synced_at", "confirmed_balance") VALUES ($1, 'tb1qwaystone', $2, 0, 0, 'synced', now(), 150000)`,
      [MUTINYNET, descriptor.id],
    );
    await register(PRF);
    await scan([output('11', 21_000)]);
    await run(true, [MUTINYNET]);
    const answer = await service().portfolio(PRF, 'chf');
    expect(answer.holdings).toEqual([
      expect.objectContaining({ asset: 'test:BTC', balance: '171000', value: 85.5, state: 'synced', testValue: true }),
    ]);
    expect(answer.holdings[0].parts.map(({ assetId, balance }) => [assetId, balance])).toEqual([
      ['BitcoinMutinynet:BTC', '150000'],
      ['Waystone:BTC', '21000'],
    ]);

    // Off in both services: the address is no wallet, and nothing of it is read or answered.
    await run(false, [MUTINYNET]);
    const off = await service(false).portfolio(PRF, 'chf');
    expect(off).toMatchObject({ state: 'synced', total: 75 });
    expect(off.assets.map(({ assetId }) => assetId)).toEqual(['BitcoinMutinynet:BTC']);
    // An account without a live address has no holding while it is on.
    await run();
    expect(await holdings(PASSWORD)).toEqual([]);
  });

  it('keeps the last balance as stale while the node or the last scan of the address is not current', async () => {
    await register(PRF);
    await scan([output('11', 21_000)]);
    const state = async () => {
      await run();
      const [[, , answered, balance]] = await holdings(PRF);
      return [answered, balance];
    };
    expect(await state()).toEqual(['synced', '21000']);

    await node('unavailable');
    expect(await state()).toEqual(['stale', '21000']);
    await node('ok');
    expect(await state()).toEqual(['synced', '21000']);

    await recordUtxoScan(db, 'busy');
    expect(await state()).toEqual(['stale', '21000']);
    await scan([output('11', 21_000)]);
    expect(await state()).toEqual(['synced', '21000']);

    // A check or a scan in the future of the clock, which was set back, says nothing of now.
    for (const [table, columns] of [
      ['waystone_node_state', ['checked_at', 'rules_checked_at']],
      ['sync_job_state', ['last_success_at']],
    ] as const) {
      const set = (time: string) =>
        owner.query(`UPDATE "${table}" SET ${columns.map((column) => `"${column}" = ${time}`).join(', ')}`);
      await set(`now() + interval '1 hour'`);
      expect(await state()).toEqual(['stale', '21000']);
      await set('now()');
      expect(await state()).toEqual(['synced', '21000']);
    }

    // No scan for more than a minute: current up to the last one.
    await owner.query(
      `UPDATE "sync_job_state" SET "last_success_at" = now() - interval '61 seconds' WHERE "job" = 'waystone.utxos'`,
    );
    await owner.query(`UPDATE "waystone_address_scan" SET "scanned_at" = now() - interval '2 hours'`);
    expect(await state()).toEqual(['stale', '21000']);
    const [{ last }] = await owner.query(
      `SELECT "last_success_at" AS "last" FROM "sync_job_state" WHERE "job" = 'waystone.utxos'`,
    );
    expect((await stored(PRF)).synced_at).toEqual(last);
    await scan([output('11', 21_000)]);
    expect(await state()).toEqual(['synced', '21000']);

    // Its own outputs are too many for an answer: the scan left the address out, the others count.
    await forgetScanOf(db, [SCRIPT]);
    expect(await state()).toEqual(['stale', '21000']);
    // Known since the later of its last change (the start of that scan) and the first scan that read it (the time of the read).
    const [{ known }] = await owner.query(
      `SELECT greatest((SELECT max("changed_at") FROM "waystone_balance_change"),
         (SELECT max("scanned_at") FROM "waystone_address_read")) AS "known"`,
    );
    expect((await stored(PRF)).synced_at).toEqual(known);
  });

  it('keeps a balance of 0 as stale when a later scan leaves the address out, and syncs only one never read', async () => {
    await register(PRF);
    await scan([]);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('synced', '0', 0));
    await forgetScanOf(db, [SCRIPT]);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('stale', '0', 0));
    await expect(service().portfolio(PRF, 'chf')).resolves.toMatchObject({ state: 'stale', total: 0 });
    await scan([]);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('synced', '0', 0));
    // The same script, registered again after another one: no scan has read this registration.
    await register(PRF, SCRIPT_2);
    await register(PRF);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('syncing', null, null));
  });

  it('syncs a second account with an address whose outputs are stored, until a scan read its own registration', async () => {
    await register(PRF);
    await scan([output('11', 21_000)]);
    await register(PASSWORD);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('synced', '21000', 10.5));
    expect(await holdings(PASSWORD)).toEqual(waystone('syncing', null, null));
    await expect(service().portfolio(PASSWORD, 'chf')).resolves.toMatchObject({ state: 'syncing', total: null });
    await scan([output('11', 21_000)]);
    await run();
    expect(await holdings(PASSWORD)).toEqual(waystone('synced', '21000', 10.5));
    // Read once, its balance stays known when a later scan leaves the address out.
    await forgetScanOf(db, [SCRIPT]);
    await run();
    expect(await holdings(PASSWORD)).toEqual(waystone('stale', '21000', 10.5));
  });

  it('leaves out the address and the outputs of another rules generation', async () => {
    await register(PRF);
    await scan([output('11', 21_000)]);
    await owner.query(
      `INSERT INTO "waystone_live_address" ("wallet_account_id", "key_type", "public_key", "address", "script_pubkey",
         "leaf_script", "control_block", "key_version", "rules_version")
       VALUES ($1, 'secp521r1', 'aa', 'bcrt1z', $2, 'bb', 'cc', 66, 2)`,
      [PASSWORD, SCRIPT],
    );
    await owner.query(
      `INSERT INTO "waystone_utxo" ("rules_version", "txid", "vout", "script_pubkey", "amount_sats", "height", "coinbase")
       VALUES (2, $1, 0, $2, 700, 5, false)`,
      ['77'.repeat(32), SCRIPT],
    );
    const read = async (name: string, column: string, rules: number) =>
      (
        await db.query<{ account: string; value: string }>(
          `SELECT "account", ${column}::text AS "value" FROM "waystone_portfolio_${name}"(NULL, $1::smallint)`,
          [rules],
        )
      ).map(({ account, value }) => [account, value]);
    for (const [rules, account, sats] of [
      [3, PRF, '21000'],
      [2, PASSWORD, '700'],
    ] as const) {
      expect((await read('wallets', '"registration"', rules)).map(([of]) => of)).toEqual([account]);
      expect(await read('state', '"balance_sats"', rules)).toEqual([[account, sats]]);
      expect(await read('changes', '"amount_sats"', rules)).toEqual([[account, sats]]);
    }
    const current = (rules: number) =>
      db.query(`SELECT "current" FROM "waystone_portfolio_current"(${rules}::smallint, clock_timestamp())`);
    expect(await current(3)).toEqual([{ current: true }]);
    expect(await current(2)).toEqual([{ current: false }]);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('synced', '21000', 10.5));
    expect(await holdings(PASSWORD)).toEqual([]);
  });

  /** Puts the end of the last scan back, so that it stops counting in `left` seconds. */
  const scanEndsIn = (left: number) =>
    owner.query(
      `UPDATE "sync_job_state" SET "last_success_at" = clock_timestamp() - make_interval(secs => 60 - $1::float8)
        WHERE "job" = 'waystone.utxos'`,
      [left],
    );

  it('is current from the later to 60 s after the earlier of the last check and the last scan, and says when that changes', async () => {
    const at = (seconds: string) =>
      db
        .query<{ current: boolean; changes: string | null }>(
          `SELECT c."current", extract(epoch FROM c."changes_at" - '2027-01-02 08:00:00+00')::float8::text AS "changes"
             FROM "waystone_portfolio_current"(3::smallint, '2027-01-02 08:00:00+00'::timestamptz + $1::interval) c`,
          [`${seconds} seconds`],
        )
        .then(([{ current, changes }]) => [current, changes]);
    expect(await at('0')).toEqual([false, null]);
    await recordUtxoScan(db, null);
    await owner.query(
      `UPDATE "waystone_node_state" SET "checked_at" = '2027-01-02 08:00:10+00', "rules_checked_at" = '2027-01-02 08:00:10+00'`,
    );
    await owner.query(`UPDATE "sync_job_state" SET "last_success_at" = '2027-01-02 08:00:00+00'`);
    expect(await at('9.999999')).toEqual([false, '10']);
    expect(await at('10')).toEqual([true, '60']);
    expect(await at('59.999999')).toEqual([true, '60']);
    expect(await at('60')).toEqual([false, null]);
    await owner.query(`UPDATE "sync_job_state" SET "last_error" = 'busy'`);
    expect(await at('10')).toEqual([false, null]);
    await owner.query(`UPDATE "sync_job_state" SET "last_error" = NULL`);
    await owner.query(`DELETE FROM "waystone_node_state"`);
    expect(await at('10')).toEqual([false, null]);
  });

  it('computes an account for one time, also when the last scan stops counting between its key and its holding', async () => {
    await register(PRF);
    await scan([output('11', 21_000)]);
    await scanEndsIn(2);
    let crossed = false;
    const slow = {
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      transaction: <T>(work: (tx: Queryable) => Promise<T>) =>
        db.transaction((tx) =>
          work({
            query: async (sql: string, params?: readonly unknown[]) => {
              const rows = await tx.query(sql, params);
              // Right after the key of the account was read, not after those of all accounts.
              if (sql.includes('AS "inputs_key"') && params?.[2] === PRF) {
                await pollUntil(async () => !(await readWaystoneCurrent(db))?.current);
                crossed = true;
              }
              return rows;
            },
          } as Queryable),
        ),
    } as unknown as SyncDatabase;
    const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: [], waystone: true };
    await portfolioJob(slow, config, () => undefined, new MemoryLogger(), bitcoinHoldings).run();
    expect(crossed).toBe(true);
    expect(await holdings(PRF)).toEqual(waystone('synced', '21000', 10.5));
    // So the key of the stored holding is the one of a current balance: the next run stores the old one, and the run after
    // the next scan the current one again.
    await run();
    expect(await holdings(PRF)).toEqual(waystone('stale', '21000', 10.5));
    await recordUtxoScan(db, null);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('synced', '21000', 10.5));
  });

  it('removes the changes of an address once it is gone and holds nothing, and keeps those of a live one', async () => {
    const kept = async () => {
      const scripts = (table: string) =>
        owner
          .query(`SELECT DISTINCT "script_pubkey" AS "script" FROM "${table}" ORDER BY 1`)
          .then((rows: { script: string }[]) => rows.map(({ script }) => script));
      return [await scripts('waystone_balance_change'), await scripts('waystone_address_read')];
    };
    /** The full scan of the job: what is gone is forgotten before the outputs are stored. */
    const fullScan = (utxos: WaystoneUtxo[], scripts: string[]) =>
      db.transaction(async (tx) => {
        await forgetScannedScripts(tx);
        await recordScannedScripts(tx, scripts);
        await recordUtxoScan(tx, null);
        await storeUtxos(tx, utxos);
      });
    await register(PRF);
    await register(PASSWORD);
    await fullScan([output('11', 21_000)], [SCRIPT]);
    // Another account still has the address.
    await register(PRF, SCRIPT_2);
    await fullScan([output('11', 21_000), output('22', 500, SCRIPT_2)], [SCRIPT, SCRIPT_2]);
    expect(await kept()).toEqual([
      [SCRIPT, SCRIPT_2],
      [SCRIPT, SCRIPT_2],
    ]);
    // Gone with its last output, in the scan that finds no address for it.
    await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [PASSWORD]);
    await fullScan([output('22', 500, SCRIPT_2)], [SCRIPT_2]);
    expect(await kept()).toEqual([[SCRIPT_2], [SCRIPT_2]]);
    // Spent before it was replaced: the live address keeps its history, the replaced one goes with the next scan.
    await fullScan([], [SCRIPT_2]);
    expect(await kept()).toEqual([[SCRIPT_2], [SCRIPT_2]]);
    await register(PRF);
    await fullScan([], [SCRIPT]);
    expect(await kept()).toEqual([[], [SCRIPT]]);
  });

  it('makes no account due by a scan without news, and syncs again with another address', async () => {
    await register(PRF);
    await scan([output('11', 21_000)]);
    await run();
    const store = new PortfolioStore(db, { fiat: false, spark: false, waystone: true });
    const keys = async () => (await store.accountKeys(db, Date.now(), (await waystoneTime(db)).at)).get(PRF);
    const before = await keys();
    expect(before?.walletsKey).toBe((await stored(PRF)).wallets_key);
    await scan([output('11', 21_000)]);
    await register(PRF);
    expect(await keys()).toEqual(before);

    await register(PRF, SCRIPT_2);
    await expect(service().portfolio(PRF, 'chf')).resolves.toMatchObject({ state: 'syncing', total: null });
    await run();
    expect(await holdings(PRF)).toEqual(waystone('syncing', null, null));
    await scan([output('11', 21_000), output('22', 500, SCRIPT_2)], [SCRIPT_2]);
    await run();
    expect(await holdings(PRF)).toEqual(waystone('synced', '500', 0.25));
  });

  it('reads the keys without compiling their statement, which takes far longer than running it', async () => {
    const plans: string[] = [];
    const explaining = {
      query: async (sql: string, params?: unknown[]) => {
        plans.push(JSON.stringify(await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params)));
        return [];
      },
    } as unknown as SyncDatabase;
    const store = new PortfolioStore(explaining, { fiat: true, spark: true, waystone: true });
    const { at } = await waystoneTime(db);
    await store.accountKeys(explaining, Date.now(), at);
    await store.accountKeysOf(explaining, PRF, Date.now(), at);
    expect(plans.map((plan) => [plan.includes('"Plan"'), plan.includes('"JIT"')])).toEqual([
      [true, false],
      [true, false],
    ]);
  });

  it('logs each written change a run finds without its own event, and no state that only grew old', async () => {
    const log = new MemoryLogger();
    const late: (() => void)[] = [];
    const net = waystonePortfolioNet(log, {
      timers: { setTimeout: (callback) => late.push(callback), clearTimeout: () => undefined },
    });
    const listener = new Client({ connectionString: testDatabaseUrl() });
    const payloads: string[] = [];
    /** The notifications of the check channel. */
    const checks: string[] = [];
    listener.on('notification', ({ channel, payload }) =>
      (channel === WAYSTONE_PORTFOLIO_CHECK_CHANNEL ? checks : payloads).push(payload ?? ''),
    );
    const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: [], waystone: true };
    const job = portfolioJob(db, config, () => undefined, log, bitcoinHoldings, undefined, net);
    /** The changes the next run logs. */
    const missed = async () => {
      log.entries.length = 0;
      await job.run();
      late.splice(0).forEach((callback) => callback());
      return log.entries.map(({ message, fields }) => [message, fields]);
    };
    const lost = (changes: number) => [[WAYSTONE_CHANGE_MISSED, { changes }]];
    await scan([]);
    expect(await missed()).toEqual([]);
    await register(PRF);
    expect(await missed()).toEqual(lost(1));
    // It changes the balance and moves the time it becomes old at: two notifications of one transaction, both lost.
    await scan([output('11', 21_000)]);
    expect(await missed()).toEqual(lost(2));
    // A scan without news: it only moved the time the balance becomes old at, and was not told either.
    await scan([output('11', 21_000)]);
    expect(await missed()).toEqual(lost(1));
    await owner.query(`UPDATE "sync_job_state" SET "last_success_at" = now() - interval '61 seconds'`);
    // The time that passes is no write: the one that stands for it here leaves no mark.
    await db.query(`SELECT "waystone_portfolio_marks"()`);
    expect(await missed()).toEqual([]);
    expect(await holdings(PRF)).toEqual(waystone('stale', '21000', 10.5));
    await recordUtxoScan(db, null);
    expect(await missed()).toEqual(lost(1));
    // A scan written while the one before still counts and committed after that: for the triggers no change.
    await scanEndsIn(2);
    await db.transaction(async (tx) => {
      await recordUtxoScan(tx, null);
      await pollUntil(async () => !(await readWaystoneCurrent(db))?.current);
      await missed();
      expect(await holdings(PRF)).toEqual(waystone('stale', '21000', 10.5));
    });
    expect(await missed()).toEqual(lost(1));
    expect(await holdings(PRF)).toEqual(waystone('synced', '21000', 10.5));
    await node('unavailable');
    expect(await missed()).toEqual(lost(1));

    // Two writes, of which only the later one is told: in the time the earlier one waits, and before the run.
    await listener.connect();
    try {
      await listener.query(`LISTEN "${WAYSTONE_PORTFOLIO_CHANNEL}"`);
      const told = async (write: () => Promise<unknown>) => {
        payloads.length = 0;
        await write();
        await pollUntil(() => payloads.length === 1);
        return payloads[0];
      };
      await told(() => node('ok'));
      log.entries.length = 0;
      await job.run();
      net.notified(WAYSTONE_PORTFOLIO_CHANNEL, await told(() => register(PRF, SCRIPT_2)));
      expect(await missed()).toEqual(lost(1));
      await told(() => node('unavailable'));
      net.notified(WAYSTONE_PORTFOLIO_CHANNEL, await told(() => register(PRF)));
      expect(await missed()).toEqual(lost(1));
      net.notified(WAYSTONE_PORTFOLIO_CHANNEL, await told(() => node('ok')));
      expect(await missed()).toEqual([]);

      // Scans that each change the balance and only move the time it becomes old at: both notifications of one name the
      // same number, and neither stands for the other.
      await told(() => scan([]));
      await missed();
      await listener.query(`LISTEN "${WAYSTONE_PORTFOLIO_CHECK_CHANNEL}"`);
      for (const [sats, arrives, expected] of [
        [1_000, [WAYSTONE_PORTFOLIO_CHECK_CHANNEL], lost(1)],
        [2_000, [WAYSTONE_PORTFOLIO_CHANNEL], lost(1)],
        [3_000, [WAYSTONE_PORTFOLIO_CHECK_CHANNEL, WAYSTONE_PORTFOLIO_CHANNEL], []],
      ] as const) {
        checks.length = 0;
        const number = await told(() => scan([output('44', sats)]));
        await pollUntil(() => checks.length === 1);
        expect(checks).toEqual([number]);
        arrives.forEach((channel) => net.notified(channel, number));
        expect(await missed()).toEqual(expected);
      }
    } finally {
      await listener.end();
    }
  });

  it('removes the marks no run took within an hour with the next scan, and keeps the newer ones', async () => {
    await register(PRF);
    await owner.query(`UPDATE "waystone_portfolio_mark" SET "created_at" = now() - interval '61 minutes'`);
    await register(PASSWORD, SCRIPT_2);
    const marks = async () =>
      (await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_portfolio_mark"`))[0].n as number;
    expect(await marks()).toBeGreaterThan(1);
    await db.transaction((tx) => forgetScannedScripts(tx));
    expect(await marks()).toBe(1);
    await run();
    expect(await marks()).toBe(1);
    expect(await db.query(`SELECT "mark" FROM "waystone_portfolio_marks"()`)).toHaveLength(1);
    expect(await marks()).toBe(0);
  });

  it('gives the history each change of the balance, a payment with its change as one', async () => {
    await register(PRF);
    await register(PASSWORD, SCRIPT_2);
    await scan([output('11', 50_000), output('22', 700, SCRIPT_2)], [SCRIPT, SCRIPT_2]);
    // 19'800 sats and a fee of 200: the output goes and its change comes back in one transaction.
    await scan([output('33', 30_000), output('22', 700, SCRIPT_2)], [SCRIPT, SCRIPT_2]);
    const ledger = async (account: string) =>
      (await waystoneHoldings(db, account, (await waystoneTime(db)).at))[0].data?.ledger.map(({ amount }) =>
        String(amount),
      );
    expect(await ledger(PRF)).toEqual(['50000', '-20000']);
    expect(await ledger(PASSWORD)).toEqual(['700']);
    // A block that left the chain and came back with the same payment at another height moved nothing.
    await scan([{ ...output('33', 30_000), height: 301 }, output('22', 700, SCRIPT_2)], [SCRIPT, SCRIPT_2]);
    expect(await ledger(PRF)).toEqual(['50000', '-20000']);

    // The chart: nothing before the first change, then the balance at each time.
    await owner.query(
      `UPDATE "waystone_balance_change" SET "changed_at" = "changed_at" - CASE WHEN "amount_sats" = 50000
         THEN interval '20 days' ELSE interval '10 days' END WHERE "script_pubkey" = $1`,
      [SCRIPT],
    );
    await run();
    const points = await owner.query(
      `SELECT extract(epoch FROM now() - "time") / $2 AS "age", "balance"::int AS "balance" FROM "portfolio_point"
        WHERE "wallet_account_id" = $1 AND "resolution" = '1m' ORDER BY "time"`,
      [PRF, DAY],
    );
    const at = (from: number, to: number) => [
      ...new Set(
        points
          .filter(({ age }: { age: number }) => Number(age) < from && Number(age) > to)
          .map(({ balance }: { balance: number }) => balance),
      ),
    ];
    expect([at(30, 20.5), at(19.5, 10.5), at(9.5, -1)]).toEqual([[0], [50_000], [30_000]]);
  });

  describe('the events', () => {
    let listener: Client;
    let heard: string[] = [];
    let marks = 0;

    beforeAll(async () => {
      listener = new Client({ connectionString: testDatabaseUrl() });
      await listener.connect();
      listener.on('notification', ({ channel, payload }) =>
        channel === 'portfolio_test_mark' ? marks++ : heard.push(`${channel} ${payload}`.trim()),
      );
      await listener.query(`LISTEN "${WAYSTONE_PORTFOLIO_CHANNEL}"`);
      await listener.query(`LISTEN "${WAYSTONE_PORTFOLIO_CHECK_CHANNEL}"`);
      await listener.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
      await listener.query(`LISTEN "portfolio_test_mark"`);
    });

    afterAll(() => listener?.end());

    /** Waits until everything committed until now was heard: notifications come in the order of the commits. */
    const settle = async () => {
      const mark = marks + 1;
      await listener.query(`SELECT pg_notify('portfolio_test_mark', '')`);
      await pollUntil(() => marks >= mark);
    };

    /** The marks that were heard on a channel. */
    const heardOn = (channel: string) =>
      heard.filter((event) => event.startsWith(`${channel} `)).map((event) => event.slice(channel.length + 1));

    /** How often `write` told the portfolio of a change; a moved end is told on the other channel. */
    async function told(write: () => Promise<unknown>): Promise<number> {
      await settle();
      await db.query(`SELECT "waystone_portfolio_marks"()`);
      heard = [];
      await write();
      await settle();
      // Each names the mark its transaction left for its channel, and no mark is left without a notification there.
      const left = await takeWaystoneMarks(db);
      const named = [WAYSTONE_PORTFOLIO_CHANNEL, WAYSTONE_PORTFOLIO_CHECK_CHANNEL].flatMap((channel) =>
        heardOn(channel).map((number) => waystoneMark(channel, number)),
      );
      expect(named.sort()).toEqual(left.sort());
      return heardOn(WAYSTONE_PORTFOLIO_CHANNEL).length;
    }

    /** The one transaction of a full run of the job, in the order it writes; `missed`: why its scan was left out. */
    const fullRun = (
      utxos: WaystoneUtxo[],
      { scripts = [SCRIPT], left = [], missed }: { scripts?: string[]; left?: string[]; missed?: string } = {},
    ) =>
      db.transaction(async (tx) => {
        if (missed === undefined) {
          await forgetScannedScripts(tx);
          await recordScannedScripts(tx, scripts);
          await forgetScanOf(tx, left);
          await recordUtxoScan(tx, null);
          await storeUtxos(tx, utxos);
        } else {
          await recordUtxoScan(tx, missed);
        }
        await storeNodeState(tx, 'ok', 300, null);
      });

    it('tells what each kind of transaction does, on each channel for itself (the table of docs/sync-service.md)', async () => {
      /** How often `write` told of a change and of a check. */
      const channels = async (write: () => Promise<unknown>) => [
        await told(write),
        heardOn(WAYSTONE_PORTFOLIO_CHECK_CHANNEL).length,
      ];
      expect(await channels(() => register(PRF))).toEqual([1, 0]);
      await fullRun([]);
      expect(await channels(() => fullRun([]))).toEqual([0, 1]);
      // A payment or a grant found, a reorg that only moves it to another block, and its spending.
      expect(await channels(() => fullRun([output('11', 50_000)]))).toEqual([1, 1]);
      expect(await channels(() => fullRun([{ ...output('11', 50_000), height: 301 }]))).toEqual([1, 1]);
      expect(await channels(() => fullRun([output('33', 30_000)]))).toEqual([1, 1]);
      // The first read of a new address, one the scan leaves out, and one it reads again.
      await register(PASSWORD, SCRIPT_2);
      const both = { scripts: [SCRIPT, SCRIPT_2] };
      expect(await channels(() => fullRun([output('33', 30_000)], both))).toEqual([1, 1]);
      expect(await channels(() => fullRun([output('33', 30_000)], { left: [SCRIPT_2] }))).toEqual([1, 1]);
      expect(await channels(() => fullRun([output('33', 30_000)], both))).toEqual([1, 1]);
      // A short run for one new address: no state of a scan, only the check of the node.
      await register(PASSWORD, scriptOf('a3'));
      const shortRun = () =>
        db.transaction(async (tx) => {
          await recordScannedScripts(tx, [scriptOf('a3')]);
          await storeUtxos(tx, [output('55', 700, scriptOf('a3'))], [scriptOf('a3')]);
          await storeNodeState(tx, 'ok', null, null);
        });
      expect(await channels(shortRun)).toEqual([1, 1]);
      // A scan left out: the first changes the state, the next one only checks the node.
      expect(await channels(() => fullRun([], { missed: 'busy' }))).toEqual([1, 1]);
      expect(await channels(() => fullRun([], { missed: 'busy' }))).toEqual([0, 1]);
      expect(await channels(() => node('unavailable'))).toEqual([1, 0]);
      expect(await channels(() => node('unavailable'))).toEqual([0, 1]);
      // The account goes with its stored portfolio; the next scan removes what is left of its address.
      await run();
      expect(await stored(PASSWORD)).toBeDefined();
      const removed = () => owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [PASSWORD]);
      expect(await channels(removed)).toEqual([0, 0]);
      expect(await stored(PASSWORD)).toBeUndefined();
      expect(await channels(() => db.transaction((tx) => forgetScannedScripts(tx)))).toEqual([1, 0]);
      expect(await channels(() => db.transaction((tx) => forgetScannedScripts(tx)))).toEqual([0, 0]);
    });

    it('tells every change of a balance or of its state once, and nothing else', async () => {
      expect(await told(() => register(PRF))).toBe(1);
      expect(await told(() => register(PRF))).toBe(0);
      expect(await told(() => scan([]))).toBe(1);
      expect(await told(() => scan([]))).toBe(0);
      expect(await told(() => scan([output('11', 50_000)]))).toBe(1);
      expect(await told(() => scan([output('11', 50_000)]))).toBe(0);
      expect(await told(() => scan([output('33', 30_000)]))).toBe(1);
      expect(await told(() => node('ok'))).toBe(0);
      expect(await told(() => node('unavailable'))).toBe(1);
      expect(await told(() => node('unavailable'))).toBe(0);
      expect(await told(() => node('ok'))).toBe(1);
      expect(await told(() => recordUtxoScan(db, 'busy'))).toBe(1);
      expect(await told(() => recordUtxoScan(db, 'busy'))).toBe(0);
      expect(await told(() => scan([output('33', 30_000)]))).toBe(1);
      expect(await told(() => forgetScanOf(db, [SCRIPT]))).toBe(1);
      expect(await told(() => scan([output('33', 30_000)]))).toBe(1);
      expect(await told(() => register(PRF, SCRIPT_2))).toBe(1);
      // A check and a scan after more than a minute without one.
      await owner.query(
        `UPDATE "waystone_node_state" SET "checked_at" = now() - interval '61 seconds',
           "rules_checked_at" = now() - interval '61 seconds'`,
      );
      expect(await told(() => node('ok'))).toBe(1);
      await owner.query(`UPDATE "sync_job_state" SET "last_success_at" = now() - interval '61 seconds'`);
      expect(await told(() => recordUtxoScan(db, null))).toBe(1);
      // The same after the clock was set back.
      await owner.query(
        `UPDATE "waystone_node_state" SET "checked_at" = now() + interval '1 hour',
           "rules_checked_at" = now() + interval '1 hour'`,
      );
      expect(await told(() => node('ok'))).toBe(1);
      await owner.query(`UPDATE "sync_job_state" SET "last_success_at" = now() + interval '1 hour'`);
      expect(await told(() => recordUtxoScan(db, null))).toBe(1);
      // Another job of the sync service, and a transaction that rolls back.
      expect(
        await told(() => owner.query(`INSERT INTO "sync_job_state" ("job", "last_run_at") VALUES ('other', now())`)),
      ).toBe(0);
      const aborted = () =>
        db
          .transaction(async (tx) => {
            await storeUtxos(tx, []);
            throw new Error('abort');
          })
          .catch(() => undefined);
      expect(await told(aborted)).toBe(0);
    });

    it('tells of every other check and scan that the time the balances become old at has moved, with its mark', async () => {
      await register(PRF);
      await scan([output('11', 50_000)]);
      const checks = () => heardOn(WAYSTONE_PORTFOLIO_CHECK_CHANNEL).length;
      expect(await told(() => node('ok'))).toBe(0);
      expect(checks()).toBe(1);
      expect(await told(() => scan([output('11', 50_000)]))).toBe(0);
      expect(checks()).toBe(1);
      // A change of the state is told on its own channel, and another write of the same rows on none.
      expect(await told(() => node('unavailable'))).toBe(1);
      expect(checks()).toBe(0);
      expect(await told(() => owner.query(`UPDATE "waystone_node_state" SET "linked_height" = 7`))).toBe(0);
      expect(checks()).toBe(0);
    });

    /** What the open wallet hears of a changed portfolio. */
    const event = `${LIVE_EVENTS_CHANNEL} ${PASSWORD}:portfolio`;

    /** The module without the interval of its job: nothing runs the job but an event. */
    async function withModule(
      test: (running: () => Promise<unknown>, log: MemoryLogger) => Promise<void>,
    ): Promise<void> {
      let running: Promise<unknown> = Promise.resolve();
      const log = new MemoryLogger();
      const module: SyncModule = await withSwitchesAsync(
        'dev',
        {
          walletFeatures: { portfolioHistory: true, waystoneRegtest: true, fiatBalances: false },
          walletNetworks: { Waystone: true },
          walletFamilies: { spark: false },
        },
        () =>
          portfolioModule({
            env: {},
            config: { environment: 'dev', databaseUrl: roleUrl(SYNC_ROLE) },
            db,
            metrics: new SyncMetrics(),
            log,
            trigger: () => {
              running = running.then(() => module.jobs[0].run());
            },
          } as unknown as SyncContext),
      );
      heard = [];
      await module.start?.();
      try {
        // The run after the connect of the listener, and what it told the open wallet.
        await pollUntil(() => heard.includes(event));
        await running;
        await settle();
        heard = [];
        await test(() => running, log);
      } finally {
        await module.stop?.();
        await running;
      }
    }

    it('brings a new balance from the scan to the open wallet without the interval of the job', async () => {
      await register(PASSWORD);
      await withModule(async () => {
        await scan([output('11', 21_000)]);
        await pollUntil(() => heard.includes(event));
        expect(await holdings(PASSWORD)).toEqual(waystone('synced', '21000', 10.5));
      });
    });

    // That the timer fires at the end and not later: waystone-portfolio-deadline.spec.ts, with a fake time.
    it('brings the end of a current balance to the open wallet when nobody scans any more, without the interval', async () => {
      await register(PASSWORD);
      await scan([output('11', 21_000)]);
      await withModule(async (running, log) => {
        expect(await holdings(PASSWORD)).toEqual(waystone('synced', '21000', 10.5));
        // A scan without news moves the end: the balance stays current beyond the earlier one, and nobody is told.
        await scanEndsIn(1);
        await recordUtxoScan(db, null);
        await observe(1_500);
        await running();
        await settle();
        expect(heard.filter((heardEvent) => heardEvent === event)).toEqual([]);

        await scanEndsIn(1.5);
        await pollUntil(() => heard.includes(event));
        const [{ late }] = await owner.query(
          `SELECT extract(epoch FROM clock_timestamp() - "last_success_at")::float8 - 60 AS "late" FROM "sync_job_state"
            WHERE "job" = 'waystone.utxos'`,
        );
        // Information for a pull request; it judges nothing (CONTRIBUTING.md, maximum of the endpoints).
        console.log(`end of a current balance heard by the open wallet at most ${Math.round(late * 1000)} ms after it`);
        expect(await holdings(PASSWORD)).toEqual(waystone('stale', '21000', 10.5));
        expect(log.messages('warn')).toEqual([]);
      });
    });

    it('brings back a balance by a scan that was written before the one before had ended, and committed after', async () => {
      await register(PASSWORD);
      await scan([output('11', 21_000)]);
      await withModule(async () => {
        await scanEndsIn(2);
        await db.transaction(async (tx) => {
          await recordUtxoScan(tx, null);
          await pollUntil(() => heard.includes(event));
          expect(await holdings(PASSWORD)).toEqual(waystone('stale', '21000', 10.5));
          heard = [];
        });
        await pollUntil(() => heard.includes(event));
        expect(await holdings(PASSWORD)).toEqual(waystone('synced', '21000', 10.5));
      });
    });
  });

  describe('the migration 1799581500000-WaystonePortfolio', () => {
    const reads = WAYSTONE_PORTFOLIO_READS.map(([signature]) => signature);

    it('lets each role call only what it reads, and none the triggers or the table', async () => {
      const mayCall = async (role: string, signatures: readonly string[]) => {
        const allowed: string[] = [];
        for (const signature of signatures) {
          const [{ may }] = await owner.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS "may"`, [
            role,
            signature,
          ]);
          if (may) {
            allowed.push(signature);
          }
        }
        return allowed;
      };
      const all = [...reads, ...WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS];
      expect(await mayCall('public', all)).toEqual([]);
      expect(await mayCall(API_ROLE, all)).toEqual(['waystone_portfolio_wallets(uuid, smallint)']);
      expect(await mayCall(SYNC_ROLE, all)).toEqual(reads);
      for (const connection of [api, db] as { query: (sql: string) => Promise<unknown> }[]) {
        for (const sql of [
          `SELECT 1 FROM "waystone_balance_change"`,
          `INSERT INTO "waystone_balance_change" VALUES (3, 's', now(), 1)`,
          `SELECT 1 FROM "waystone_address_read"`,
          `SELECT 1 FROM "waystone_portfolio_mark"`,
        ]) {
          await expect(connection.query(sql)).rejects.toThrow('permission denied');
        }
      }
      // No temporary object of a session stands in for one a function with the rights of the owner names.
      const definers = await owner.query(
        `SELECT "proname" AS "name", 'search_path=pg_catalog, public, pg_temp' = ANY("proconfig") AS "fixed"
           FROM pg_proc WHERE "proname" LIKE 'waystone\\_portfolio\\_%' AND "prosecdef" ORDER BY 1`,
      );
      expect(definers).toEqual(
        ['address', 'changes', 'marks', 'node', 'outputs', 'proof', 'scan', 'state', 'wallets'].map((name) => ({
          name: `waystone_portfolio_${name}`,
          fixed: true,
        })),
      );
    });

    it('leaves the rights on the function of the scan it extends as they are, down and up', async () => {
      const rights = async () =>
        (
          await owner.query(
            `SELECT coalesce(r."rolname"::text, 'PUBLIC') AS "role", a."privilege_type" AS "right"
               FROM pg_proc p CROSS JOIN LATERAL aclexplode(p."proacl") a LEFT JOIN pg_roles r ON r."oid" = a."grantee"
              WHERE p."oid" = 'waystone_scan_forget()'::regprocedure AND a."grantee" <> p."proowner" ORDER BY 1`,
          )
        ).map(({ role, right }: { role: string; right: string }) => [role, right]);
      // By name for the sync service alone: `1799578260000-WaystoneScanRights`.
      const named = [[SYNC_ROLE, 'EXECUTE']];
      expect(await rights()).toEqual(named);
      const migration = new WaystonePortfolio1799581500000();
      const runner = owner.createQueryRunner();
      try {
        for (const direction of ['down', 'up'] as const) {
          await runner.startTransaction();
          await migration[direction](runner);
          await runner.commitTransaction();
          expect(await rights()).toEqual(named);
        }
      } finally {
        await runner.release();
      }
    });

    it('goes down and up again, and starts the history with the stored balances, also those of a scan under way', async () => {
      await register(PRF);
      await scan([output('11', 20_000)]);
      const objects = async () => {
        const [row] = await owner.query(
          `SELECT to_regclass('waystone_balance_change')::text AS "table",
             (SELECT count(*)::int FROM pg_trigger WHERE "tgname" LIKE 'waystone\\_portfolio\\_%') AS "triggers",
             (SELECT count(*)::int FROM pg_proc WHERE "proname" LIKE 'waystone\\_portfolio\\_%') AS "functions"`,
        );
        return row;
      };
      const there = {
        table: 'waystone_balance_change',
        triggers: WAYSTONE_PORTFOLIO_TRIGGERS.length,
        functions: reads.length + WAYSTONE_PORTFOLIO_TRIGGER_FUNCTIONS.length,
      };
      expect(await objects()).toEqual(there);
      const migration = new WaystonePortfolio1799581500000();
      const runner = owner.createQueryRunner();
      const scanning = owner.createQueryRunner();
      try {
        // A run of the job under way: it took its lock and read the live addresses, and writes only at its end.
        await scanning.startTransaction();
        expect(await tryRunLock(scanning)).toBe(true);
        await scanning.query(`SELECT "script_pubkey" FROM "waystone_live_address"`);
        await runner.startTransaction();
        const down = migration.down(runner);
        await pollUntil(async () => {
          const [{ waits }] = await owner.query(
            `SELECT count(*)::int AS "waits" FROM pg_locks WHERE NOT "granted" AND "locktype" = 'advisory'`,
          );
          return waits === 1;
        });
        await recordScannedScripts(scanning, [SCRIPT]);
        await storeUtxos(scanning, [output('11', 20_000), output('13', 5)]);
        await scanning.commitTransaction();
        await down;
        await runner.commitTransaction();
        expect(await objects()).toEqual({ table: null, triggers: 0, functions: 0 });
        // A scan has stored an output and not committed yet: `up` waits for it, before it reads what is stored.
        await scanning.startTransaction();
        await storeUtxos(scanning, [output('11', 20_000), output('12', 1_000)]);
        await runner.startTransaction();
        const up = migration.up(runner);
        await pollUntil(async () => {
          const [{ waits }] = await owner.query(
            `SELECT count(*)::int AS "waits" FROM pg_locks
              WHERE NOT "granted" AND "relation" = '"waystone_utxo"'::regclass AND "mode" = 'ShareRowExclusiveLock'`,
          );
          return waits === 1;
        });
        await scanning.commitTransaction();
        await up;
        await runner.commitTransaction();
      } finally {
        await scanning.release();
        await runner.release();
      }
      expect(await objects()).toEqual(there);
      const [{ data }] = await waystoneHoldings(db, PRF, (await waystoneTime(db)).at);
      expect(data).toMatchObject({ balance: 21_000n, complete: true });
      expect(data?.ledger.map(({ amount }) => amount)).toEqual([21_000n]);
    });
  });
});
