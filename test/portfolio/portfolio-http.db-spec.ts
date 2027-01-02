import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeature, WalletFeatures } from '../../src/config/wallet-features';
import { EvmAddressRequests } from '../../src/evm/evm-address-requests';
import { PortfolioLimiter, PORTFOLIO_REQUESTS_PER_WINDOW } from '../../src/portfolio/portfolio-limiter';
import { PortfolioController } from '../../src/portfolio/portfolio.controller';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore } from '../../src/portfolio/portfolio.store';
import { SyncDatabase } from '../../src/sync/database';
import { fiatRateJob } from '../../src/sync/dfx/dfx-fiat-jobs';
import { bitcoinHoldings } from '../../src/sync/portfolio/bitcoin-portfolio-source';
import { portfolioJob } from '../../src/sync/portfolio/portfolio.module';
import { fixtureAccountKeySql } from '../sync/support/chain-fixtures';
import { freshSchema, syncDatabase } from '../sync/support/database';
import { MemoryLogger } from '../sync/support/fakes';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';

const A = '00000000-0000-4000-8000-0000000000e1';
const B = '00000000-0000-4000-8000-0000000000e2';
const C = '00000000-0000-4000-8000-0000000000e3';
const CHAIN = 'BitcoinRegtest';

const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

// GET /v1/wallet/portfolio and GET /v1/wallet/portfolio/history over HTTP with the real guards, service, and store on
// the database; the session is a stub that maps a token to its account. The portfolio is written by the real job.
describe('portfolio routes over HTTP', () => {
  let source: DataSource;
  let sync: SyncDatabase;
  let app: INestApplication;
  let baseUrl: string;
  let work: jest.SpyInstance;
  let clock: jest.SpyInstance;
  /** The held clock of the test, for rows that must be exactly so old against it (`$1::timestamptz - interval …`). */
  const held = (): Date => new Date(Date.now());

  async function start(portfolioHistory: boolean, switches: Partial<Record<WalletFeature, boolean>> = {}, evm = false) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [PortfolioController],
      providers: [
        { provide: WalletNetworks, useValue: allNetworksOn() },
        PortfolioService,
        PortfolioStore,
        PortfolioLimiter,
        EvmAddressRequests,
        WalletFeatureGuard,
        SessionGuard,
        { provide: DataSource, useValue: source },
        // Every other feature on, so only the switch of the portfolio decides.
        { provide: WalletFeatures, useValue: featuresWith({ portfolioHistory, ...switches }) },
        // The Spark wallet in the portfolio has its own tests (portfolio-spark.db-spec.ts); here the family is off.
        { provide: WalletFamilies, useValue: new WalletFamilies({ bitcoin: true, spark: false, evm }) },
        {
          provide: SessionAccountService,
          useValue: { requireAccountId: async (token: string) => token },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    work = jest.spyOn(app.get(PortfolioStore), 'snapshot');
  }

  async function get(path: string, account?: string) {
    const response = await fetch(`${baseUrl}/v1/wallet/portfolio${path}`, {
      headers: account ? { authorization: `Bearer ${account}` } : {},
    });
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: await response.json(),
    };
  }

  /**
   * One run of the portfolio job of the sync service, with its clock at `now` (Unix milliseconds); `fiat`: the fiat
   * balances are part of the portfolio.
   */
  async function job(now: number, fiat = false) {
    const log = new MemoryLogger();
    await portfolioJob(
      sync,
      { intervalMs: 30_000, batch: 100, blockchains: [CHAIN], fiat },
      () => undefined,
      log,
      bitcoinHoldings,
      () => now,
    ).run();
  }

  async function prices() {
    for (const currency of ['chf', 'eur', 'usd']) {
      await source.query(`INSERT INTO "price_quote" VALUES ('btc', $1, 50000, now(), now())`, [currency]);
      for (const period of ['1d', '1w', '1m', '1y', 'all']) {
        await source.query(
          `INSERT INTO "price_point" VALUES ('btc', $1, $2, now() - interval '400 days', 50000, now())`,
          [currency, period],
        );
      }
    }
  }

  async function wallet(account: string, address: string, sats: number, scanned = true) {
    const [row] = await source.query(
      `INSERT INTO "btc_wallet_descriptor" ("blockchain", "wallet_account_id", "descriptor", "account_key", "scanned_at")
       VALUES ($1, $2, $3, ${fixtureAccountKeySql('$3')}, ${scanned ? 'now()' : 'NULL'}) RETURNING "id"`,
      [CHAIN, account, `wpkh(${address})`],
    );
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "descriptor_id", "chain", "derivation_index",
         "status", "synced_at", "confirmed_balance")
       VALUES ($1, $2, $3, 0, 0, 'synced', now(), $4)`,
      [CHAIN, address, row.id, sats],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       VALUES ($1, $2, $3, $4, 0, 100, now() - interval '2 days')`,
      [CHAIN, address, `tx-${address}`, sats],
    );
  }

  beforeAll(async () => {
    source = await freshSchema();
    sync = syncDatabase();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await sync.close();
    await source.destroy();
  });

  beforeEach(async () => {
    // The clock of the app and of the job stands still in each test: no price, computation or window of the budget
    // ages while the test runs, however slowly it runs (A38: a test never fails for a time). Every row is written
    // after this moment with the database's clock, so a row written as current is never older than the held clock.
    clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    await source.query(
      'TRUNCATE "portfolio_account", "btc_address_request", "btc_address_transaction", "btc_watched_address", ' +
        '"btc_wallet_descriptor", "btc_chain_tip", "price_quote", "price_point", "wallet_account" CASCADE',
    );
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2), ($3)`, [A, B, C]);
    await source.query(
      `INSERT INTO "btc_chain_tip" ("blockchain", "height", "hash", "node_height", "synced_at")
       VALUES ($1, 200, $2, 200, now() + interval '1 hour')`,
      [CHAIN, 'ab'.repeat(32)],
    );
    await start(true);
  });

  afterEach(() => clock.mockRestore());

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session or any other work', async () => {
    await start(false);
    for (const path of ['?currency=chf', '/history?currency=chf&period=1w', '?currency=nope']) {
      expect(await get(path)).toMatchObject({ status: 403, body: error(403, 'WalletFeatureDisabled') });
      expect(await get(path, A)).toMatchObject({ status: 403, body: error(403, 'WalletFeatureDisabled') });
    }
    expect(work).not.toHaveBeenCalled();
  });

  it('needs a session, then checks currency and period', async () => {
    await prices();
    expect(await get('?currency=chf')).toMatchObject({ status: 401, body: error(401, 'SessionRequired') });
    expect(await get('?currency=gbp', A)).toMatchObject({ status: 400, body: error(400, 'CurrencyInvalid') });
    expect(await get('/history?currency=chf&period=2w', A)).toMatchObject({
      status: 400,
      body: error(400, 'PeriodInvalid'),
    });
    expect(await get('/history?period=1w', A)).toMatchObject({ status: 400, body: error(400, 'CurrencyInvalid') });
  });

  it('answers 503 PricesNotSynced while the prices are not stored', async () => {
    expect(await get('?currency=chf', A)).toMatchObject({ status: 503, body: error(503, 'PricesNotSynced') });
    expect(await get('/history?currency=chf&period=1w', A)).toMatchObject({
      status: 503,
      body: error(503, 'PricesNotSynced'),
    });
  });

  it('answers the stored portfolio and its history, computed by the sync job, without a cache', async () => {
    await prices();
    await wallet(A, 'a1', 150_000_000);
    await job(Date.now());

    const current = await get('?currency=eur', A);
    expect(current.status).toBe(200);
    expect(current.cacheControl).toBe('no-store');
    expect(current.body).toEqual({
      currency: 'eur',
      state: 'synced',
      syncedAt: expect.any(String),
      pricesSyncedAt: expect.any(String),
      pricesStale: false,
      testValue: true,
      total: 75_000,
      assets: [
        {
          assetId: 'BitcoinRegtest:BTC',
          source: 'chain',
          balance: '150000000',
          value: 75_000,
          state: 'synced',
          testValue: true,
        },
      ],
      holdings: [
        {
          asset: 'test:BTC',
          symbol: 'BTC',
          name: 'Test Bitcoin',
          decimals: 8,
          balance: '150000000',
          value: 75_000,
          state: 'synced',
          testValue: true,
          parts: current.body.assets,
        },
      ],
    });

    const history = await get('/history?currency=chf&period=1w', A);
    expect(history.status).toBe(200);
    expect(history.cacheControl).toBe('no-store');
    expect(history.body).toMatchObject({ currency: 'chf', period: '1w', state: 'synced', pricesStale: false });
    const points = history.body.points as { time: number; value: number }[];
    expect(points.length).toBeLessThanOrEqual(120);
    expect(points.length).toBeGreaterThan(80);
    expect(points[0].value).toBe(0);
    expect(points[points.length - 1].value).toBe(75_000);
    expect([...points].sort((x, y) => x.time - y.time)).toEqual(points);
  });

  it('answers the fiat balances of the DFX link as assets while fiatBalances and dfxHistory are on', async () => {
    await prices();
    await fiatRateJob(sync, 60_000).run();
    await wallet(A, 'a1', 150_000_000);
    await source.query(
      `INSERT INTO "dfx_link" ("wallet_account_id", "state", "credential", "key_id")
       VALUES ($1, 'active', decode(repeat('ab', 80), 'hex'), '0123456789abcdef')`,
      [A],
    );
    await source.query(
      `INSERT INTO "fiat_sync_state" ("wallet_account_id", "synced_at", "attempted_at") VALUES ($1, now(), now())`,
      [A],
    );
    await source.query(
      `INSERT INTO "fiat_balance" ("wallet_account_id", "currency", "available", "reserved", "pending",
         "source_updated_at", "synced_at")
       VALUES ($1, 'EUR', 80, 20, 7, now() - interval '3 days', now()), ($1, 'CHF', 0, 0, 0, now(), now())`,
      [A],
    );

    // The link is a wallet of the account: until the sync service has computed it, nothing is answered as current.
    await job(Date.now());
    expect((await get('?currency=eur', A)).body).toMatchObject({ state: 'syncing', total: null });

    await job(Date.now(), true);
    expect((await get('?currency=eur', A)).body).toMatchObject({
      state: 'synced',
      // EUR 100.00 (available and reserved; the pending 7.00 do not count). The 1.5 regtest BTC are a test value,
      // listed but never added to money (`countedHoldings`), so the total is no test value.
      total: 100,
      testValue: false,
      assets: [
        { assetId: 'BitcoinRegtest:BTC', source: 'chain', balance: '150000000', value: 75_000, state: 'synced' },
        { assetId: 'fiat:CHF', source: 'fiat', balance: '0', value: 0, state: 'synced', testValue: false },
        { assetId: 'fiat:EUR', source: 'fiat', balance: '10000', value: 100, state: 'synced', testValue: false },
      ],
      // The assets of the registry first, then each fiat balance as an asset of its own.
      holdings: [
        { asset: 'test:BTC', balance: '150000000', testValue: true },
        { asset: 'fiat:CHF', symbol: 'CHF', name: 'Swiss Franc', decimals: 2, balance: '0', value: 0 },
        { asset: 'fiat:EUR', symbol: 'EUR', name: 'Euro', decimals: 2, balance: '10000', value: 100 },
      ],
    });
    const points = (await get('/history?currency=eur&period=1w', A)).body.points as { value: number }[];
    expect(points.at(-1)?.value).toBe(100);

    // With either switch off the fiat balances are no part of the portfolio: the link is no wallet of it.
    for (const off of [{ fiatBalances: false }, { dfxHistory: false }]) {
      await start(true, off);
      expect((await get('?currency=eur', A)).body).toMatchObject({ state: 'syncing', total: null });
      await job(Date.now());
      expect((await get('?currency=eur', A)).body).toMatchObject({
        state: 'synced',
        total: 75_000,
        assets: [expect.objectContaining({ assetId: 'BitcoinRegtest:BTC' })],
      });
      await job(Date.now(), true);
    }
  });

  it('notes the request of the EVM address at most once a minute, and never while the family evm is off', async () => {
    await prices();
    const requested = async () => {
      const [row] = await source.query(
        `SELECT "last_requested_at" FROM "evm_account_address" WHERE "wallet_account_id" = $1`,
        [A],
      );
      return row.last_requested_at.getTime();
    };
    await source.query(
      `INSERT INTO "evm_account_address" ("wallet_account_id", "address", "last_requested_at")
       VALUES ($1, '0x${'11'.repeat(20)}', to_timestamp(0))`,
      [A],
    );
    expect((await get('?currency=chf', A)).status).toBe(200);
    expect(await requested()).toBe(0);
    await start(true, {}, true);
    expect((await get('?currency=chf', B)).status).toBe(200);
    expect(await requested()).toBe(0);
    expect((await get('?currency=chf', A)).status).toBe(200);
    expect(await requested()).toBeGreaterThan(0);
    // A second request in the same minute writes nothing. Both times are set, so it is that minute however slow this runs.
    await source.query(
      `UPDATE "evm_account_address" SET "last_requested_at" = now() + interval '1 hour',
         "asked_at" = now() + interval '1 hour'`,
    );
    const ahead = await requested();
    expect((await get('?currency=chf', A)).status).toBe(200);
    expect(await requested()).toBe(ahead);
    // An open stream keeps the time of the last look, and is no request of the user.
    const asked = `SELECT "asked_at" FROM "evm_account_address"`;
    await source.query(
      `UPDATE "evm_account_address" SET "last_requested_at" = to_timestamp(0), "asked_at" = to_timestamp(0)`,
    );
    await app.get(EvmAddressRequests).stillOpen([A]);
    expect(await requested()).toBeGreaterThan(0);
    expect(await source.query(asked)).toEqual([{ asked_at: new Date(0) }]);
    // A reload is one, also while the stream has just renewed that time.
    expect((await get('?currency=chf', A)).status).toBe(200);
    expect((await source.query(asked))[0].asked_at.getTime()).toBeGreaterThan(0);
  });

  it('answers an account without any wallet as an empty, synced portfolio', async () => {
    await prices();
    expect((await get('?currency=chf', C)).body).toMatchObject({
      state: 'synced',
      syncedAt: null,
      total: 0,
      assets: [],
      holdings: [],
    });
    expect((await get('/history?currency=chf&period=1d', C)).body).toMatchObject({ state: 'synced', points: [] });
  });

  it('never answers a wallet that is not synced yet as 0', async () => {
    await prices();
    // A new wallet the sync service has not computed yet.
    await wallet(A, 'a1', 100_000_000);
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'syncing',
      syncedAt: null,
      total: null,
      assets: [],
    });
    expect((await get('/history?currency=chf&period=1w', A)).body).toMatchObject({ state: 'syncing', points: [] });

    // Computed; then a second wallet is added that the stored data does not contain yet.
    await job(Date.now());
    await wallet(A, 'a2', 5);
    const current = (await get('?currency=chf', A)).body;
    // The stored balance leaves the new wallet out: no asset answers it as current.
    expect(current).toMatchObject({
      state: 'syncing',
      total: null,
      assets: [expect.objectContaining({ assetId: `${CHAIN}:BTC`, state: 'syncing', balance: null, value: null })],
      holdings: [expect.objectContaining({ asset: 'test:BTC', state: 'syncing', balance: null, value: null })],
    });
    const history = (await get('/history?currency=chf&period=1w', A)).body;
    expect(history.state).toBe('syncing');
    expect(history.points.length).toBeGreaterThan(0);
    expect(history.points.every((point: { value: number | null }) => point.value === null)).toBe(true);

    // The new wallet's descriptor is not scanned yet: the job stores the holding as syncing.
    await source.query(`UPDATE "btc_wallet_descriptor" SET "scanned_at" = NULL WHERE "descriptor" = 'wpkh(a2)'`);
    await job(Date.now());
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'syncing',
      total: null,
      assets: [expect.objectContaining({ state: 'syncing', balance: null, value: null })],
    });
  });

  it('never answers a 0 for new wallets of an account whose stored portfolio holds nothing', async () => {
    await prices();
    // Only an expired request: the job stores the account with no holding and a total of 0.
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       VALUES ($1, $2, 'old', now() - interval '400 days', now() - interval '400 days')`,
      [CHAIN, A],
    );
    await job(Date.now());
    const [stored] = await source.query(`SELECT "total_chf" FROM "portfolio_account" WHERE "wallet_account_id" = $1`, [
      A,
    ]);
    expect(stored).toEqual({ total_chf: 0 });
    expect((await get('?currency=chf', A)).body).toMatchObject({ state: 'synced', total: 0, assets: [] });

    // A wallet the job has not computed yet.
    await wallet(A, 'a1', 100_000_000);
    expect((await get('?currency=chf', A)).body).toMatchObject({ state: 'syncing', total: null, assets: [] });
    const history = (await get('/history?currency=chf&period=1w', A)).body;
    expect(history.state).toBe('syncing');
    expect(history.points.length).toBeGreaterThan(0);
    expect(history.points.every((point: { value: number | null }) => point.value === null)).toBe(true);
  });

  it('keeps an address a wallet holds in the total after its request is older than the windows', async () => {
    await prices();
    const old = `now() - interval '400 days'`;
    await source.query(
      `INSERT INTO "btc_watched_address" ("blockchain", "address", "status", "synced_at", "confirmed_balance")
       VALUES ($1, 'held', 'synced', now(), 100000000)`,
      [CHAIN],
    );
    await source.query(
      `INSERT INTO "btc_address_transaction" ("blockchain", "address", "txid", "received", "sent", "block_height",
         "block_time")
       VALUES ($1, 'held', 'tx-held', 100000000, 0, 100, now() - interval '2 days')`,
      [CHAIN],
    );
    await source.query(
      `INSERT INTO "btc_address_request" ("blockchain", "wallet_account_id", "address", "first_requested_at",
         "last_requested_at")
       VALUES ($1, $2, 'held', ${old}, ${old})`,
      [CHAIN, A],
    );
    const [held] = await source.query(
      `INSERT INTO "account_wallet" ("wallet_account_id", "kind", "blockchain") VALUES ($1, 'address', $2) RETURNING "id"`,
      [A, CHAIN],
    );
    await source.query(
      `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type")
       VALUES ($1, $2, $3, 'held', 'wpkh')`,
      [held.id, A, CHAIN],
    );
    const total = async () => {
      const [stored] = await source.query(
        `SELECT "total_chf" FROM "portfolio_account" WHERE "wallet_account_id" = $1`,
        [A],
      );
      return Number(stored.total_chf);
    };
    await job(Date.now());
    expect(await total()).toBeGreaterThan(0);
    // Once no wallet holds it, the old request has lapsed and the address leaves the total.
    await source.query(`DELETE FROM "account_wallet" WHERE "id" = $1`, [held.id]);
    await job(Date.now());
    expect(await total()).toBe(0);
  });

  it('answers stale while the sync service is behind, with the last values', async () => {
    await prices();
    await wallet(A, 'a1', 100_000_000);
    await job(Date.now());
    await source.query(`UPDATE "portfolio_account" SET "checked_at" = $1::timestamptz - interval '10 minutes'`, [
      held(),
    ]);
    // The answer and each asset: a balance not looked at in time is never answered as current.
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'stale',
      total: 50_000,
      assets: [expect.objectContaining({ state: 'stale', balance: '100000000', value: 50_000 })],
      holdings: [expect.objectContaining({ state: 'stale', balance: '100000000', value: 50_000 })],
    });
    expect((await get('/history?currency=chf&period=1d', A)).body.state).toBe('stale');

    await source.query(`UPDATE "portfolio_account" SET "checked_at" = $1`, [held()]);
    await source.query(`UPDATE "portfolio_holding" SET "state" = 'stale'`);
    expect((await get('?currency=chf', A)).body).toMatchObject({ state: 'stale', total: 50_000 });
    // Both at once: the stale asset stays stale.
    await source.query(`UPDATE "portfolio_account" SET "checked_at" = $1::timestamptz - interval '10 minutes'`, [
      held(),
    ]);
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'stale',
      assets: [expect.objectContaining({ state: 'stale', balance: '100000000' })],
    });

    // Old prices are answered with their age.
    await source.query(`UPDATE "price_quote" SET "synced_at" = $1::timestamptz - interval '1 hour'`, [held()]);
    expect((await get('?currency=chf', A)).body.pricesStale).toBe(true);
  });

  it('answers the current portfolio with prices as stale one millisecond after 120 s, whatever the series are', async () => {
    await prices();
    await wallet(A, 'a1', 100_000_000);
    await job(Date.now());
    const aged = (age: string) =>
      source.query(`UPDATE "price_quote" SET "synced_at" = $1::timestamptz - interval '${age}'`, [held()]);
    const portfolio = async () => (await get('?currency=chf', A)).body;
    // Exactly at the limit the prices are current, and the answer is good for no second longer.
    await aged('120 seconds');
    expect(await portfolio()).toMatchObject({
      pricesStale: false,
      pricesSyncedAt: new Date(held().getTime() - 120_000).toISOString(),
      total: 50_000,
    });
    // One millisecond later they are stale, with the last values.
    await aged('120001 milliseconds');
    expect(await portfolio()).toMatchObject({
      pricesStale: true,
      pricesSyncedAt: new Date(held().getTime() - 120_001).toISOString(),
      total: 50_000,
    });
    // The series do not decide it: old points make no current price stale, and current points no old price current.
    await source.query(`UPDATE "price_point" SET "synced_at" = $1::timestamptz - interval '1 hour'`, [held()]);
    await aged('120 seconds');
    expect((await portfolio()).pricesStale).toBe(false);
    await source.query(`UPDATE "price_point" SET "synced_at" = $1`, [held()]);
    await aged('120001 milliseconds');
    expect((await portfolio()).pricesStale).toBe(true);
  });

  it('takes the age of a price series from its newest point, not from the old points it keeps', async () => {
    await prices();
    await wallet(A, 'a1', 100_000_000);
    await job(Date.now());
    // The series is kept: its old point keeps the write time of its own step, the newest point is current.
    await source.query(`UPDATE "price_point" SET "synced_at" = now() - interval '400 days'`);
    await source.query(
      `INSERT INTO "price_point" VALUES ('btc', 'chf', '1w', now() - interval '1 minute', 50000,
         now() - interval '5 seconds')`,
    );
    const fresh = (await get('/history?currency=chf&period=1w', A)).body;
    expect(fresh.pricesStale).toBe(false);
    // The write time of the newest point, read from the table: no time window (A38: a test never fails for a time).
    const [newest] = await source.query(
      `SELECT max("synced_at") AS "synced_at" FROM "price_point" WHERE "currency" = 'chf' AND "resolution" = '1w'`,
    );
    expect(new Date(fresh.pricesSyncedAt).getTime()).toBe(new Date(newest.synced_at).getTime());

    // The newest point is old: the series is stale, with the age of that point. Neither a fresher write time of an
    // older point of the series nor a fresh point of another series (of the currency, or of the period in another
    // currency) makes it current.
    await source.query(
      `UPDATE "price_point" SET "synced_at" = $1::timestamptz - interval '1 hour'
       WHERE "currency" = 'chf' AND "resolution" = '1w' AND "time" > now() - interval '1 day'`,
      [held()],
    );
    await source.query(
      `UPDATE "price_point" SET "synced_at" = now()
       WHERE "currency" = 'chf' AND "resolution" = '1w' AND "time" < now() - interval '1 day'`,
    );
    await source.query(
      `INSERT INTO "price_point" VALUES ('btc', 'chf', '1d', now() - interval '30 seconds', 50000, now()),
         ('btc', 'eur', '1w', now() - interval '20 seconds', 50000, now())`,
    );
    const old = (await get('/history?currency=chf&period=1w', A)).body;
    expect(old.pricesStale).toBe(true);
    // Exactly the hour written against the held clock, read from the table (A38: no age that grows while the test runs).
    const [stale] = await source.query(
      `SELECT max("synced_at") AS "synced_at" FROM "price_point" WHERE "currency" = 'chf' AND "resolution" = '1w'
         AND "time" > now() - interval '1 day'`,
    );
    expect(new Date(old.pricesSyncedAt).getTime()).toBe(new Date(stale.synced_at).getTime());
    expect(Date.now() - new Date(old.pricesSyncedAt).getTime()).toBe(3_600_000);
  });

  it('answers the last confirmation of a chain tip that is behind as syncedAt, not the computation', async () => {
    await prices();
    await wallet(A, 'a1', 100_000_000);
    await source.query(`UPDATE "btc_chain_tip" SET "synced_at" = now() - interval '6 hours'`);
    const [tip] = await source.query(`SELECT "synced_at" FROM "btc_chain_tip"`);
    // The job computes the account now, from chain data last confirmed 6 hours ago: the asset is stale, valued all the
    // same, and current only up to the tip's last confirmation.
    await job(Date.now());
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'stale',
      syncedAt: new Date(tip.synced_at).toISOString(),
      total: 50_000,
      assets: [expect.objectContaining({ state: 'stale', balance: '100000000' })],
    });
    // A later computation at the next step with the tip still behind does not move it.
    await job(Date.now() + 15 * 60_000);
    expect((await get('/history?currency=chf&period=1d', A)).body).toMatchObject({
      state: 'stale',
      syncedAt: new Date(tip.synced_at).toISOString(),
    });
  });

  it('answers the time of the last computation as syncedAt while a wallet syncs again', async () => {
    await prices();
    await wallet(A, 'a1', 100_000_000);
    const computed = Date.now() - 60_000;
    await job(computed);
    // Synced: the time the job last looked at the account (here the computation itself).
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'synced',
      syncedAt: new Date(computed).toISOString(),
    });
    // `synced_at` keeps the time of the computation.
    const computedAt = new Date(computed).toISOString();

    // The address is read again (as after a reorg): the job only looks at the account, twice, and computes nothing.
    await source.query(`UPDATE "btc_watched_address" SET "status" = 'pending' WHERE "address" = 'a1'`);
    await job(computed + 30_000);
    await job(computed + 50_000);
    const [row] = await source.query(`SELECT "checked_at" FROM "portfolio_account"`);
    expect(new Date(row.checked_at).getTime()).toBe(computed + 50_000);
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'stale',
      syncedAt: computedAt,
      total: 50_000,
      assets: [expect.objectContaining({ state: 'stale', balance: '100000000' })],
    });
    expect((await get('/history?currency=chf&period=1d', A)).body).toMatchObject({
      state: 'stale',
      syncedAt: computedAt,
    });

    // A wallet added during the re-sync: until the job computes the new wallets, every asset syncs and syncedAt still
    // is the last computation.
    await wallet(A, 'a2', 5);
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'syncing',
      syncedAt: computedAt,
      total: null,
      assets: [expect.objectContaining({ state: 'syncing', balance: null })],
    });

    // The job computes the new wallets: an initial synchronization, so the re-syncing asset is syncing without points
    // and syncedAt is that computation; never a 0.
    await job(computed + 70_000);
    expect((await get('?currency=chf', A)).body).toMatchObject({
      state: 'syncing',
      syncedAt: new Date(computed + 70_000).toISOString(),
      total: null,
      assets: [expect.objectContaining({ state: 'syncing', balance: null, value: null })],
    });
    const [held] = await source.query(`SELECT count(*)::int AS "n" FROM "portfolio_point"`);
    expect(held.n).toBe(0);
    const history = (await get('/history?currency=chf&period=1d', A)).body;
    expect(history.points.every((point: { value: number | null }) => point.value === null)).toBe(true);

    // Synced again: computed with both wallets.
    await source.query(`UPDATE "btc_watched_address" SET "status" = 'synced', "synced_at" = now()`);
    await job(computed + 90_000);
    expect((await get('?currency=chf', A)).body).toMatchObject({ state: 'synced', total: 50_000 });
  });

  it('never reads the data of another account', async () => {
    await prices();
    await wallet(A, 'a1', 100_000_000);
    await wallet(B, 'b1', 7);
    await job(Date.now());
    const forB = (await get('?currency=chf', B)).body;
    expect(forB.assets).toEqual([expect.objectContaining({ balance: '7' })]);
    expect(forB.total).toBe(0);
    const forC = (await get('/history?currency=chf&period=1w', C)).body;
    expect(forC.points).toEqual([]);
  });

  it('refuses more than its budget of requests a minute per account with 429 PortfolioRateLimited', async () => {
    await prices();
    for (let index = 0; index < PORTFOLIO_REQUESTS_PER_WINDOW; index += 1) {
      expect((await get(index % 2 === 0 ? '?currency=chf' : '/history?currency=chf&period=1d', A)).status).toBe(200);
    }
    expect(await get('?currency=chf', A)).toMatchObject({ status: 429, body: error(429, 'PortfolioRateLimited') });
    expect(await get('/history?currency=chf&period=1d', A)).toMatchObject({ status: 429 });
    // Another account has its own budget.
    expect((await get('?currency=chf', B)).status).toBe(200);
  });

  it('keeps the points it answers to what is stored: at most 120, oldest first, for every period', async () => {
    await prices();
    await wallet(A, 'a1', 1);
    await job(Date.now());
    for (const period of ['1d', '1w', '1m', '1y', 'all']) {
      const body = (await get(`/history?currency=usd&period=${period}`, A)).body;
      expect(body.points.length).toBeGreaterThan(0);
      expect(body.points.length).toBeLessThanOrEqual(120);
    }
  });
});
