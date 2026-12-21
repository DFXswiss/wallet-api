import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore as ApiPortfolioStore } from '../../src/portfolio/portfolio.store';
import { SyncDatabase } from '../../src/sync/database';
import { bitcoinHoldings } from '../../src/sync/portfolio/bitcoin-portfolio-source';
import { PORTFOLIO_BATCH, portfolioJob, readPortfolioSyncConfig } from '../../src/sync/portfolio/portfolio.module';
import { sparkHoldings } from '../../src/sync/spark/spark-portfolio-source';
import { withSwitches } from '../environment-switches.fixtures';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { featuresWith } from '../wallet-features.fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

// The Spark wallet (Lightning) as a holding of the pre-computed portfolio (README.md, "Portfolio"): while the spark
// family is on, the account's Spark wallet is one of its wallets, its stored balance is the holding `Spark:BTC` of the
// source `spark`, valued like BTC, and its completed payments are the ledger of its history. While the family is off
// nothing of it is read.

const A = '00000000-0000-4000-8000-0000000000c1';
const B = '00000000-0000-4000-8000-0000000000c2';
const DAY = 24 * 60 * 60;
const NOW = 1_800_000_123;
const at = (seconds: number) => new Date(seconds * 1000);

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

describe('the Spark wallet in the portfolio', () => {
  let source: DataSource;
  let api: DataSource;
  let db: SyncDatabase;

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
  });

  afterAll(async () => {
    await api.destroy();
    await db.close();
    await source.destroy();
  });

  beforeEach(async () => {
    await source.query(
      'TRUNCATE "portfolio_account", "spark_wallet_state", "spark_payment", "price_quote", "price_point", ' +
        '"wallet_account" CASCADE',
    );
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [A, B]);
    for (const currency of ['chf', 'eur', 'usd']) {
      await source.query(`INSERT INTO "price_quote" VALUES ('btc', $1, 50000, now(), now())`, [currency]);
      for (const period of ['1d', '1w', '1m', '1y', 'all']) {
        await source.query(
          `INSERT INTO "price_point" VALUES ('btc', $1, $2, to_timestamp($3), 50000, now()),
             ('btc', $1, $2, to_timestamp($4), 50000, now())`,
          [currency, period, NOW - 400 * DAY, NOW - 400 * DAY + 1],
        );
      }
    }
  });

  const state = (account: string, balance: number | null, syncedAt: number | null = NOW - 60) =>
    source.query(
      `INSERT INTO "spark_wallet_state" ("wallet_account_id", "status", "balance_sats", "synced_at")
       VALUES ($1, 'ready', $2, $3)`,
      [account, balance, syncedAt === null ? null : at(syncedAt)],
    );

  const payment = (
    account: string,
    id: string,
    direction: 'send' | 'receive',
    amount: number,
    fee: number,
    time: number,
    status = 'completed',
    method = 'lightning',
  ) =>
    source.query(
      `INSERT INTO "spark_payment" ("wallet_account_id", "id", "direction", "method", "status", "amount_sats",
         "fee_sats", "paid_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [account, id, direction, method, status, amount, fee, at(time)],
    );

  async function run(spark: boolean, now = NOW) {
    const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains: [], spark };
    await portfolioJob(
      db,
      config,
      () => undefined,
      new MemoryLogger(),
      bitcoinHoldings,
      () => now * 1000,
    ).run();
  }

  const holdings = async (account: string) =>
    (
      await source.query(
        `SELECT "asset_id", "source", "state", "balance"::text AS "balance", "value_chf", "test_value"
         FROM "portfolio_holding" WHERE "wallet_account_id" = $1 ORDER BY "asset_id"`,
        [account],
      )
    ).map((row: Record<string, unknown>) => [row.asset_id, row.source, row.state, row.balance, row.value_chf]);

  const total = async (account: string) =>
    (await source.query(`SELECT "total_chf" FROM "portfolio_account" WHERE "wallet_account_id" = $1`, [account]))[0]
      ?.total_chf ?? null;

  it('values the stored balance of the Spark wallet as BTC on Spark and counts it in the total', async () => {
    await state(A, 21000);
    await payment(A, 'in', 'receive', 30000, 0, NOW - 2 * DAY);
    await payment(A, 'out', 'send', 8000, 1000, NOW - DAY);
    await run(true);
    // 21'000 sats at 50'000 per bitcoin: 10.50.
    expect(await holdings(A)).toEqual([['Spark:BTC', 'spark', 'synced', '21000', 10.5]]);
    expect(await total(A)).toBe(10.5);
    // An account without a Spark wallet has none.
    expect(await holdings(B)).toEqual([]);
  });

  it('reads nothing of the Spark wallet while the spark family is off', async () => {
    await state(A, 21000);
    await run(false);
    expect(await holdings(A)).toEqual([]);
    expect(await total(A)).toBeNull();
    // Also for an account that has a portfolio of another wallet (an address it asked for, not synced yet).
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at")
       VALUES ('Bitcoin', $1, 'bc1qrequested', now())`,
      [A],
    );
    await run(false, NOW + 1);
    expect((await holdings(A)).map(([asset]) => asset)).not.toContain('Spark:BTC');
    expect(await source.query(`SELECT 1 FROM "portfolio_account" WHERE "wallet_account_id" = $1`, [A])).toHaveLength(1);
  });

  it('answers the holding as syncing until the sync service stored a balance, never as 0', async () => {
    await state(A, null, null);
    await run(true);
    expect(await holdings(A)).toEqual([['Spark:BTC', 'spark', 'syncing', null, null]]);
  });

  it('computes again once the balance or a payment changes', async () => {
    await state(A, 21000);
    await run(true);
    await source.query(`UPDATE "spark_wallet_state" SET "balance_sats" = 42000 WHERE "wallet_account_id" = $1`, [A]);
    await run(true, NOW + 1);
    expect(await total(A)).toBe(21);
    const key = async () =>
      (await source.query(`SELECT "inputs_key" FROM "portfolio_account" WHERE "wallet_account_id" = $1`, [A]))[0]
        .inputs_key;
    const before = await key();
    // A payment the sync service stored or changed is an input: the account is computed again.
    await payment(A, 'late', 'receive', 1, 0, NOW - 10);
    await run(true, NOW + 2);
    const withPayment = await key();
    expect(withPayment).not.toBe(before);
    await source.query(`UPDATE "spark_payment" SET "status" = 'failed' WHERE "id" = 'late'`);
    await run(true, NOW + 3);
    expect(await key()).not.toBe(withPayment);
    // A sync that changes nothing (only its time) makes the account not due.
    const unchanged = await key();
    await source.query(`UPDATE "spark_wallet_state" SET "synced_at" = now() WHERE "wallet_account_id" = $1`, [A]);
    await run(true, NOW + 4);
    expect(await key()).toBe(unchanged);
  });

  it('gives the history its completed payments, with an opening entry for what they do not explain', async () => {
    await state(A, 25000, NOW - 60);
    await payment(A, 'in', 'receive', 30000, 0, NOW - 2 * DAY);
    await payment(A, 'out', 'send', 8000, 1000, NOW - DAY);
    await payment(A, 'pending', 'receive', 5000, 0, NOW - 100, 'pending');
    await payment(A, 'failed', 'send', 7000, 10, NOW - 90, 'failed');
    await payment(A, 'deposit', 'receive', 4000, 0, NOW - 80, 'completed', 'deposit');
    // Another account's payment is never in A's ledger.
    await payment(B, 'b-1', 'receive', 99, 0, NOW - 3 * DAY);
    // Bigints as text, so a difference is reported as one.
    const ledgerOf = async (account: string) =>
      ((await sparkHoldings(db, account))[0].data?.ledger ?? []).map(({ time, amount }) => [time, String(amount)]);
    const [holding] = await sparkHoldings(db, A);
    expect(holding).toMatchObject({
      assetId: 'Spark:BTC',
      source: 'spark',
      decimals: 8,
      testValue: false,
      priceAsset: 'btc',
    });
    expect([String(holding.data?.balance), holding.data?.complete]).toEqual(['25000', true]);
    // 25'000 - (30'000 - 9'000 + 4'000) = 0: nothing unexplained, no opening entry; nothing pending or failed.
    expect(await ledgerOf(A)).toEqual([
      [NOW - 2 * DAY, '30000'],
      [NOW - DAY, '-9000'],
      [NOW - 80, '4000'],
    ]);

    // 1'000 sats the payments do not explain open at the oldest payment.
    await source.query(`UPDATE "spark_wallet_state" SET "balance_sats" = 26000 WHERE "wallet_account_id" = $1`, [A]);
    expect((await ledgerOf(A))[0]).toEqual([NOW - 2 * DAY, '1000']);

    // Without payments, the balance opens at the last sync.
    await source.query(`DELETE FROM "spark_payment" WHERE "wallet_account_id" = $1`, [A]);
    await source.query(`UPDATE "spark_wallet_state" SET "synced_at" = $2 WHERE "wallet_account_id" = $1`, [
      A,
      at(NOW - 30),
    ]);
    expect(await ledgerOf(A)).toEqual([[NOW - 30, '26000']]);
    await source.query(`DELETE FROM "spark_wallet_state" WHERE "wallet_account_id" = $1`, [A]);
    expect(await sparkHoldings(db, A)).toEqual([]);
  });

  it('lets the portfolio route count the Spark wallet among the wallets only while the family is on', async () => {
    await state(A, 21000);
    await run(true);
    const service = (spark: boolean) =>
      new PortfolioService(
        new ApiPortfolioStore(api),
        featuresWith({ portfolioHistory: true }) as WalletFeatures,
        new WalletFamilies({ bitcoin: true, spark, evm: false }),
        allNetworksOn(new WalletFamilies({ bitcoin: true, spark, evm: false })),
      );
    await expect(service(true).portfolio(A, 'chf', NOW * 1000)).resolves.toMatchObject({
      state: 'synced',
      total: 10.5,
    });
    // Without the family the stored wallets are not the account's wallets as the route counts them.
    await expect(service(false).portfolio(A, 'chf', NOW * 1000)).resolves.toMatchObject({ state: 'syncing' });
  });

  // The test sets the switch of the environment file itself (CONTRIBUTING.md, "Switch changes").
  it('takes the spark family of the environment file', () => {
    const read = (spark: boolean) =>
      withSwitches('dev', { walletFeatures: { portfolioHistory: true }, walletFamilies: { spark } }, () =>
        readPortfolioSyncConfig({}, 'dev'),
      );
    expect(read(true)).toMatchObject({ enabled: true, spark: true });
    expect(read(false)).toMatchObject({ enabled: true, spark: false });
  });
});
