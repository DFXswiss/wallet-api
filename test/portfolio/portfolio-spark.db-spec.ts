import { DataSource } from 'typeorm';
import { API_ROLE } from '../../src/database/database-roles';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { holdingsByAsset } from '../../src/portfolio/portfolio-holdings';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore as ApiPortfolioStore } from '../../src/portfolio/portfolio.store';
import { SyncDatabase } from '../../src/sync/database';
import { bitcoinHoldings } from '../../src/sync/portfolio/bitcoin-portfolio-source';
import { PORTFOLIO_BATCH, portfolioJob, readPortfolioSyncConfig } from '../../src/sync/portfolio/portfolio.module';
import { sparkHoldings } from '../../src/sync/spark/spark-portfolio-source';
import { withSwitches } from '../environment-switches.fixtures';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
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
  }, 60_000);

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

  async function run(spark: boolean, now = NOW, blockchains: string[] = []) {
    const config = { intervalMs: 30_000, batch: PORTFOLIO_BATCH, blockchains, spark };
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

  // One asset held on several networks (README.md, "GET portfolio", `holdings`): the registry states which entries are
  // the same asset, and the route sums them.
  describe('summed by asset over the networks', () => {
    const families = new WalletFamilies({ bitcoin: true, spark: true, evm: false });
    const portfolio = () =>
      new PortfolioService(
        new ApiPortfolioStore(api),
        featuresWith({ portfolioHistory: true }) as WalletFeatures,
        families,
        allNetworksOn(families),
      ).portfolio(A, 'chf', NOW * 1000);

    /** A Bitcoin wallet of A with one address; not known to the portfolio while its descriptor is not `scanned`. */
    async function bitcoin(sats: number, scanned = true) {
      await source.query(
        `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
         VALUES ('Bitcoin', 200, $1, 200, $2)`,
        ['ab'.repeat(32), at(NOW)],
      );
      const [descriptor] = await source.query(
        `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
         VALUES ('Bitcoin', $1, $2, ${fixtureAccountKeySql('$2')}, $3) RETURNING "id"`,
        [A, 'wpkh(by-asset)', scanned ? at(NOW) : null],
      );
      await source.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
           "status", "synced_at", "confirmed_balance")
         VALUES ('Bitcoin', 'bc1qbyasset', $1, 0, 0, 'synced', $2, $3)`,
        [descriptor.id, at(NOW), sats],
      );
    }

    const part = (assetId: string, sourceName: string, balance: string | null, value: number | null) => ({
      assetId,
      source: sourceName,
      balance,
      value,
      state: balance === null ? 'syncing' : 'synced',
      testValue: false,
    });
    const btc = { asset: 'BTC', symbol: 'BTC', name: 'Bitcoin', decimals: 8, testValue: false };

    beforeEach(() =>
      source.query(
        'TRUNCATE "btc_address_transaction", "btc_watched_address", "btc_wallet_descriptor", "btc_chain_tip" CASCADE',
      ),
    );

    it('answers BTC on Bitcoin and on Spark as one holding, beside the unchanged entries and total', async () => {
      await bitcoin(150000);
      await state(A, 21000);
      await run(true, NOW, ['Bitcoin']);
      const parts = [part('Bitcoin:BTC', 'chain', '150000', 75), part('Spark:BTC', 'spark', '21000', 10.5)];
      expect(await portfolio()).toMatchObject({
        state: 'synced',
        total: 85.5,
        assets: parts,
        holdings: [{ ...btc, balance: '171000', value: 85.5, state: 'synced', parts }],
      });
    });

    it('answers no sum while one side is not known, and keeps the known side in its parts', async () => {
      await bitcoin(150000, false);
      await state(A, 21000);
      await run(true, NOW, ['Bitcoin']);
      const parts = [part('Bitcoin:BTC', 'chain', null, null), part('Spark:BTC', 'spark', '21000', 10.5)];
      expect(await portfolio()).toMatchObject({
        state: 'syncing',
        total: null,
        assets: parts,
        holdings: [{ ...btc, balance: null, value: null, state: 'syncing', parts }],
      });
    });

    it('counts a side that is empty as zero', async () => {
      await bitcoin(150000);
      await state(A, 0);
      await run(true, NOW, ['Bitcoin']);
      const { holdings: summed } = await portfolio();
      expect(summed).toEqual([
        {
          ...btc,
          balance: '150000',
          value: 75,
          state: 'synced',
          parts: [part('Bitcoin:BTC', 'chain', '150000', 75), part('Spark:BTC', 'spark', '0', 0)],
        },
      ]);
    });

    it('never adds the sats of a Spark test network to real BTC', async () => {
      await bitcoin(150000);
      await state(A, 21000);
      await run(true, NOW, ['Bitcoin']);
      // As the sync service stores it while SPARK_NETWORK is not mainnet (spark-portfolio-source.ts).
      await source.query(`UPDATE "portfolio_holding" SET "test_value" = true WHERE "asset_id" = 'Spark:BTC'`);
      const { holdings: summed } = await portfolio();
      expect(summed.map(({ asset, balance, testValue }) => [asset, balance, testValue])).toEqual([
        ['BTC', '150000', false],
        ['test:BTC', '21000', true],
      ]);
    });

    /** Stores holdings of A as the portfolio job writes them, and answers what the route shows of them. */
    async function stored(values: string) {
      await source.query(`INSERT INTO "portfolio_account" VALUES ($1, 'w', 'i', now(), now(), now(), 4, 4, 4)`, [A]);
      await source.query(`INSERT INTO "portfolio_holding" VALUES ${values}`, [A]);
      const rows = await new ApiPortfolioStore(api).holdings(A, 'chf');
      return holdingsByAsset(rows).map(({ asset, balance, testValue, parts }) => [
        asset,
        balance,
        testValue,
        parts.map(({ assetId }) => assetId),
      ]);
    }

    it('keeps a test value apart whose real asset has no test asset', async () => {
      expect(
        await stored(`($1, 'Ethereum:ETH', 'chain', 'synced', 5, true, 1, 1, 1, 18, NULL),
          ($1, 'Base:ETH', 'chain', 'synced', 7, false, 1, 1, 1, 18, NULL)`),
      ).toEqual([
        ['ETH', '7', false, ['Base:ETH']],
        ['test:Ethereum:ETH', '5', true, ['Ethereum:ETH']],
      ]);
    });

    it('keeps a real balance on an entry of a test network apart, from test coins and from real ones', async () => {
      expect(
        await stored(`($1, 'BitcoinMutinynet:BTC', 'chain', 'synced', 5, false, 1, 1, 1, 8, 'btc'),
          ($1, 'BitcoinMutinynet:BTC', 'other', 'synced', 7, true, 1, 1, 1, 8, 'btc'),
          ($1, 'Bitcoin:BTC', 'chain', 'synced', 9, false, 1, 1, 1, 8, 'btc')`),
      ).toEqual([
        ['BTC', '9', false, ['Bitcoin:BTC']],
        ['test:BTC', '7', true, ['BitcoinMutinynet:BTC']],
        ['BitcoinMutinynet:BTC', '5', false, ['BitcoinMutinynet:BTC']],
      ]);
    });

    it('adds the coin of Waystone to the other Bitcoin test coins, never to BTC', async () => {
      expect(
        await stored(`($1, 'Waystone:BTC', 'waystone', 'synced', 5, true, 1, 1, 1, 8, 'btc'),
          ($1, 'BitcoinMutinynet:BTC', 'chain', 'synced', 7, true, 1, 1, 1, 8, 'btc'),
          ($1, 'Bitcoin:BTC', 'chain', 'synced', 9, false, 1, 1, 1, 8, 'btc')`),
      ).toEqual([
        ['BTC', '9', false, ['Bitcoin:BTC']],
        ['test:BTC', '12', true, ['BitcoinMutinynet:BTC', 'Waystone:BTC']],
      ]);
    });

    it('sums an asset with other decimals per network without loss, and not one of a similar name', async () => {
      await source.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order")
        VALUES ('Testchain', 'Testchain', 'evm', false, 99)`);
      await source.query(`INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order")
        VALUES ('TUSD', 'TUSD', 'Test Dollar', false, 90), ('TUSD.e', 'TUSD.e', 'Bridged Test Dollar', false, 91)`);
      try {
        await source.query(`INSERT INTO "wallet_asset"
          ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
           "asset")
          VALUES ('Ethereum:TUSD', 'Ethereum', 'TUSD', 'Test Dollar', 6, 'token', '0xa1', false, false, 90, 'TUSD'),
            ('Testchain:TUSD', 'Testchain', 'TUSD', 'Test Dollar', 18, 'token', '0xa2', false, false, 91, 'TUSD'),
            ('Testchain:TUSD.e', 'Testchain', 'TUSD.e', 'Bridged', 6, 'token', '0xa3', false, false, 92, 'TUSD.e')`);
        await source.query(`INSERT INTO "portfolio_account" VALUES ($1, 'w', 'i', now(), now(), now(), 4, 4, 4)`, [A]);
        await source.query(
          `INSERT INTO "portfolio_holding" VALUES
             ($1, 'Ethereum:TUSD', 'chain', 'synced', 1500000, false, 1.5, 1.5, 1.5, 6, NULL),
             ($1, 'Testchain:TUSD', 'chain', 'synced', 500000000000000001, false, 0.5, 0.5, 0.5, 18, NULL),
             ($1, 'Testchain:TUSD.e', 'chain', 'synced', 2000000, false, 2, 2, 2, 6, NULL)`,
          [A],
        );
        const rows = await new ApiPortfolioStore(api).holdings(A, 'chf');
        const summed = holdingsByAsset(rows).map(({ asset, decimals, balance, value, parts }) => [
          asset,
          decimals,
          balance,
          value,
          parts.map(({ assetId }) => assetId),
        ]);
        expect(summed).toEqual([
          ['TUSD', 18, '2000000000000000001', 2, ['Ethereum:TUSD', 'Testchain:TUSD']],
          ['TUSD.e', 6, '2000000', 2, ['Testchain:TUSD.e']],
        ]);
      } finally {
        await source.query(`DELETE FROM "wallet_asset" WHERE "asset" IN ('TUSD', 'TUSD.e')`);
        await source.query(`DELETE FROM "wallet_asset_identity" WHERE "id" IN ('TUSD', 'TUSD.e')`);
        await source.query(`DELETE FROM "wallet_network" WHERE "id" = 'Testchain'`);
      }
    });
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
