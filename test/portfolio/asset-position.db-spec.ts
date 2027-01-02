import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import { API_ROLE } from '../../src/database/database-roles';
import { AssetPositionController } from '../../src/portfolio/asset-position.controller';
import { AssetPositionService } from '../../src/portfolio/asset-position.service';
import { walletsKeySql } from '../../src/portfolio/portfolio-model';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore } from '../../src/portfolio/portfolio.store';
import { AssetPriceService } from '../../src/prices/asset-price.service';
import { QUOTE_FRESH_MS } from '../../src/prices/price-periods';
import { PriceStore } from '../../src/prices/price.store';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

const PASSKEY = '00000000-0000-4000-8000-0000000000f1';
const PASSWORD = '00000000-0000-4000-8000-0000000000f2';
const NOW = 1_800_000_000;
const DAY = 24 * 60 * 60;
const at = (seconds: number) => new Date(seconds * 1000);

const error = (statusCode: number, code: string) => ({ statusCode, code, message: code });

type Holding = {
  assetId: string;
  source?: string;
  state?: 'synced' | 'syncing' | 'stale';
  balance: string | null;
  value: number | null;
  decimals?: number;
  test?: boolean;
};
const BITCOIN: Holding = { assetId: 'Bitcoin:BTC', balance: '150000', value: 108.77 };
const SPARK: Holding = { assetId: 'Spark:BTC', source: 'spark', balance: '21000', value: 15.23 };

type Switches = {
  portfolioHistory?: boolean;
  families?: { spark?: boolean; evm?: boolean };
  networks?: Partial<Record<WalletNetwork, boolean>>;
};

// GET /v1/wallet/assets/:asset/position over HTTP with the real guard, services and stores, reading as the database role
// of wallet-api; the session is a stub that maps a token to its account. The rows are those the sync service writes.
describe('the position of an account in an asset', () => {
  let source: DataSource;
  let api: DataSource;
  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start({ portfolioHistory = true, families = {}, networks = {} }: Switches = {}) {
    await app?.close();
    const walletFamilies = new WalletFamilies({ bitcoin: true, spark: true, evm: false, ...families });
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetPositionController],
      providers: [
        AssetPositionService,
        PortfolioService,
        PortfolioStore,
        SessionGuard,
        { provide: DataSource, useValue: api },
        { provide: WalletFeatures, useValue: featuresWith({ portfolioHistory }) },
        { provide: WalletFamilies, useValue: walletFamilies },
        { provide: WalletNetworks, useValue: networksWith(networks, { families: walletFamilies }) },
        { provide: SessionAccountService, useValue: { requireAccountId: async (token: string) => token } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  async function get(asset = 'BTC', query = 'currency=chf&period=1w', account: string | null = PASSKEY) {
    const response = await fetch(`${baseUrl}/v1/wallet/assets/${asset}/position?${query}`, {
      headers: account ? { authorization: `Bearer ${account}` } : {},
    });
    return {
      status: response.status,
      cacheControl: response.headers.get('cache-control'),
      body: await response.json(),
    };
  }

  /** The stored portfolio of the account, computed from the wallets it has now and looked at `age` seconds ago. */
  async function portfolio(holdings: Holding[], { account = PASSKEY, age = 10 } = {}) {
    const [{ key }] = await source.query(walletsKeySql(true, true), [account]);
    await source.query(`DELETE FROM "portfolio_account" WHERE "wallet_account_id" = $1`, [account]);
    await source.query(`INSERT INTO "portfolio_account" VALUES ($1, $2, 'inputs', $3, $3, $3, NULL, NULL, NULL)`, [
      account,
      key,
      at(NOW - age),
    ]);
    for (const holding of holdings) {
      await source.query(
        `INSERT INTO "portfolio_holding" VALUES ($1, $2, $3, $4, $5, $6, $7::float8, $7::float8, $7::float8, $8, 'btc')`,
        [
          account,
          holding.assetId,
          holding.source ?? 'chain',
          holding.state ?? 'synced',
          holding.balance,
          holding.test ?? false,
          holding.value,
          holding.decimals ?? 8,
        ],
      );
    }
  }

  /** A wallet the stored portfolio was not computed from. */
  const newWallet = (account = PASSKEY) =>
    source.query(
      `INSERT INTO "spark_wallet_state" ("wallet_account_id", "status", "balance_sats", "synced_at")
       VALUES ($1, 'ready', 1, now())`,
      [account],
    );

  beforeAll(async () => {
    source = await freshSchema();
    const url = new URL(testDatabaseUrl());
    url.searchParams.set('options', `-c role=${API_ROLE}`);
    api = new DataSource({ type: 'postgres', url: url.toString() });
    await api.initialize();
  });

  afterAll(async () => {
    await app?.close();
    await api.destroy();
    await source.destroy();
  });

  beforeEach(async () => {
    // The clock the service reads stands still, so no price and no stored row ages while the test runs (A38).
    jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
    await source.query('TRUNCATE "price_quote", "price_point", "wallet_account" CASCADE');
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [PASSKEY, PASSWORD]);
    for (const [currency, price] of Object.entries({ chf: 72_514.31, eur: 77_000, usd: 90_000 })) {
      await source.query(`INSERT INTO "price_quote" VALUES ('btc', $1, $2, $3, $4)`, [
        currency,
        price,
        at(NOW - 20),
        at(NOW - 10),
      ]);
    }
    await source.query(
      `INSERT INTO "price_point" VALUES ('btc', 'chf', '1w', $1, 71702.21, $2), ('btc', 'chf', '1w', $2, 72514.31, $2)`,
      [at(NOW - 7 * DAY), at(NOW - 20)],
    );
    await start();
  });

  afterEach(() => jest.restoreAllMocks());

  it('sums the asset over its networks, with the share of each, the price and its change', async () => {
    await portfolio([SPARK, BITCOIN, { assetId: 'fiat:EUR', source: 'fiat', balance: '9900', value: 99, decimals: 2 }]);
    expect(await get()).toEqual({
      status: 200,
      cacheControl: 'no-store',
      body: {
        asset: 'BTC',
        currency: 'chf',
        state: 'synced',
        decimals: 8,
        amount: '171000',
        value: 124,
        networks: [
          { network: 'Bitcoin', amount: '150000', decimals: 8, value: 108.77, share: 87.72, state: 'synced' },
          { network: 'Spark', amount: '21000', decimals: 8, value: 15.23, share: 12.28, state: 'synced' },
        ],
        price: {
          state: 'known',
          reason: null,
          source: 'market',
          price: 72_514.31,
          sourceTime: at(NOW - 20).toISOString(),
          change: {
            period: '1w',
            absolute: 812.1,
            percent: 1.13,
            from: NOW - 7 * DAY,
            to: NOW - 20,
            wholePeriod: true,
          },
        },
        syncedAt: at(NOW - 10).toISOString(),
        simulated: false,
        testValue: false,
      },
    });
    // A period without a stored history has no change; the position stays.
    expect((await get('BTC', 'currency=eur&period=1d')).body).toMatchObject({
      currency: 'eur',
      amount: '171000',
      price: { state: 'known', price: 77_000, change: null },
    });
  });

  it('answers a password account exactly as a passkey account', async () => {
    await source.query(
      `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
       VALUES ($1, 'Y3JlZGVudGlhbA', 'pk', 'handle')`,
      [PASSKEY],
    );
    await source.query(`INSERT INTO "email_login" VALUES ($1, $2, '{}', $3, $4)`, [
      PASSWORD,
      Buffer.alloc(32, 1),
      Buffer.alloc(32),
      Buffer.alloc(32),
    ]);
    await portfolio([BITCOIN, SPARK]);
    await portfolio([BITCOIN, SPARK], { account: PASSWORD });
    const answer = await get('BTC', 'currency=chf&period=1w', PASSWORD);
    expect(answer.body.amount).toBe('171000');
    expect(answer).toEqual(await get());
  });

  it('answers only what the account of the session holds', async () => {
    await portfolio([BITCOIN]);
    const { body } = await get('BTC', 'currency=chf&period=1w', PASSWORD);
    expect(body).toMatchObject({ state: 'synced', amount: '0', value: 0, networks: [], syncedAt: null });
  });

  it('answers no sum and no share while a network syncs, and keeps what is known of the others', async () => {
    await portfolio([{ ...BITCOIN, state: 'syncing', balance: null, value: null }, SPARK]);
    expect((await get()).body).toMatchObject({
      state: 'syncing',
      amount: null,
      value: null,
      networks: [
        { network: 'Bitcoin', amount: null, value: null, share: null, state: 'syncing' },
        { network: 'Spark', amount: '21000', value: 15.23, share: null, state: 'synced' },
      ],
    });
  });

  it('answers no amount while the account has a wallet that is not computed yet', async () => {
    // Never computed: nothing is known, not even since when.
    await newWallet();
    expect((await get()).body).toMatchObject({
      state: 'syncing',
      amount: null,
      value: null,
      networks: [],
      syncedAt: null,
    });
    // Computed before the wallet came: neither a stored amount nor a missing one is the amount now.
    await source.query(`DELETE FROM "spark_wallet_state"`);
    await portfolio([BITCOIN]);
    await newWallet();
    expect((await get()).body).toMatchObject({
      state: 'syncing',
      amount: null,
      networks: [{ network: 'Bitcoin', amount: null, value: null, share: null, state: 'syncing' }],
      syncedAt: at(NOW - 10).toISOString(),
    });
    expect((await get('test:BTC')).body).toMatchObject({ state: 'syncing', amount: null, value: null, networks: [] });
  });

  it('answers the last amounts as stale while the sync service is behind', async () => {
    await portfolio([BITCOIN], { age: 600 });
    expect((await get()).body).toMatchObject({
      state: 'stale',
      amount: '150000',
      value: 108.77,
      networks: [{ share: 100, state: 'stale' }],
      syncedAt: at(NOW - 600).toISOString(),
    });
    expect((await get('test:BTC')).body).toMatchObject({ state: 'stale', amount: '0', networks: [] });
  });

  it('takes the price as known up to the limit of a market price, and as stale beyond it', async () => {
    await portfolio([BITCOIN]);
    const syncedBefore = (ms: number) =>
      source.query(`UPDATE "price_quote" SET "synced_at" = $1`, [new Date(NOW * 1000 - ms)]);
    // The limit is the one constant every reader of a market price has, not a number of the position.
    expect(QUOTE_FRESH_MS).toBe(120_000);
    await syncedBefore(QUOTE_FRESH_MS);
    expect((await get()).body).toMatchObject({
      amount: '150000',
      value: 108.77,
      price: { state: 'known', reason: null, price: 72_514.31 },
    });
    // One millisecond older: the price is still answered and still values the holding, as `stale`.
    await syncedBefore(QUOTE_FRESH_MS + 1);
    expect((await get()).body).toMatchObject({
      state: 'synced',
      amount: '150000',
      value: 108.77,
      price: { state: 'stale', reason: null, price: 72_514.31 },
    });
  });

  it('answers a balance of 0 without a share', async () => {
    await portfolio([{ ...BITCOIN, balance: '0', value: 0 }]);
    expect((await get()).body).toMatchObject({
      state: 'synced',
      amount: '0',
      value: 0,
      networks: [{ network: 'Bitcoin', amount: '0', value: 0, share: null }],
    });
  });

  it('answers a value below half a cent as it is, never as 0', async () => {
    await source.query(`UPDATE "price_quote" SET "price" = 40000 WHERE "currency" = 'chf'`);
    // The portfolio job stores values with 2 decimals.
    await portfolio([
      { ...BITCOIN, balance: '1', value: 0 },
      { ...SPARK, balance: '3', value: 0 },
    ]);
    expect((await get()).body).toMatchObject({
      amount: '4',
      value: 0.0016,
      networks: [
        { network: 'Bitcoin', amount: '1', value: 0.0004, share: 25 },
        { network: 'Spark', amount: '3', value: 0.0012, share: 75 },
      ],
    });
  });

  it('never adds test coins to real ones', async () => {
    await portfolio([
      BITCOIN,
      { assetId: 'BitcoinMutinynet:BTC', balance: '7000', value: 5.08, test: true },
      { ...SPARK, test: true },
    ]);
    expect((await get()).body).toMatchObject({
      amount: '150000',
      testValue: false,
      networks: [{ network: 'Bitcoin', share: 100 }],
    });
    expect((await get('test:BTC')).body).toMatchObject({
      asset: 'test:BTC',
      amount: '28000',
      value: 20.31,
      testValue: true,
      networks: [
        { network: 'BitcoinMutinynet', amount: '7000', share: 25 },
        { network: 'Spark', amount: '21000', share: 75 },
      ],
    });
  });

  describe('without a price', () => {
    beforeEach(() => portfolio([BITCOIN, SPARK]));

    const withoutValue = {
      state: 'synced',
      amount: '171000',
      value: null,
      networks: [
        { amount: '150000', value: null, share: 87.72 },
        { amount: '21000', value: null, share: 12.28 },
      ],
    };

    it.each<[string, string, number | null]>([
      ['not_synced', `DELETE FROM "price_quote" WHERE "currency" = 'chf'`, null],
      ['outdated', `UPDATE "price_quote" SET "source_time" = to_timestamp(${NOW - 2 * DAY})`, NOW - 2 * DAY],
      ['simulated', `UPDATE "price_quote" SET "simulated" = true`, null],
    ])('keeps the amounts and answers no value: %s', async (reason, change, time) => {
      await source.query(change);
      expect((await get()).body).toMatchObject({
        ...withoutValue,
        price: { state: 'unknown', reason, price: null, sourceTime: time && at(time).toISOString() },
        simulated: reason === 'simulated',
      });
    });

    it('keeps the amounts of an asset without a price source', async () => {
      await source.query(`UPDATE "wallet_asset_identity" SET "price_asset" = NULL WHERE "id" = 'BTC'`);
      try {
        expect((await get()).body).toMatchObject({
          ...withoutValue,
          price: { state: 'unknown', reason: 'no_source', source: null, price: null, sourceTime: null, change: null },
        });
      } finally {
        await source.query(`UPDATE "wallet_asset_identity" SET "price_asset" = 'BTC' WHERE "id" = 'BTC'`);
      }
    });

    // The contract was read and has no price: the row of its answer has the price NULL. A price derived from an
    // earlier answer that is still stored is not answered beside it, and values nothing.
    it('keeps the amounts and answers no value while the contract of the price has none: no_price', async () => {
      await source.query(`UPDATE "wallet_asset_identity" SET "price_asset" = 'FPS' WHERE "id" = 'BTC'`);
      try {
        await source.query(`INSERT INTO "price_contract_quote" VALUES ('FPS', NULL, $1, $2)`, [
          at(NOW - 20),
          at(NOW - 10),
        ]);
        await source.query(`INSERT INTO "price_quote" VALUES ('FPS', 'chf', 1311.09, $1, $2)`, [
          at(NOW - 20),
          at(NOW - 10),
        ]);
        const { body } = await get();
        expect(body).toMatchObject({
          ...withoutValue,
          price: { state: 'unknown', reason: 'no_price', source: 'contract', price: null, change: null },
        });
        expect(JSON.stringify(body)).not.toContain('1311.09');
      } finally {
        await source.query(`DELETE FROM "price_contract_quote" WHERE "price_asset" = 'FPS'`);
        await source.query(`UPDATE "wallet_asset_identity" SET "price_asset" = 'BTC' WHERE "id" = 'BTC'`);
      }
    });

    it('answers no value of nothing either', async () => {
      await source.query(`DELETE FROM "price_quote"`);
      await portfolio([]);
      expect((await get()).body).toMatchObject({ state: 'synced', amount: '0', value: null, networks: [] });
    });
  });

  it('values test coins at a simulated price and says so', async () => {
    await source.query(`UPDATE "price_quote" SET "simulated" = true`);
    await portfolio([{ assetId: 'BitcoinMutinynet:BTC', balance: '7000', value: 5.08, test: true }]);
    expect((await get('test:BTC')).body).toMatchObject({ value: 5.08, simulated: true, testValue: true });
  });

  it('leaves out a network that is switched off', async () => {
    await portfolio([BITCOIN, SPARK]);
    await start({ networks: { Bitcoin: false } });
    expect((await get()).body).toMatchObject({
      state: 'synced',
      amount: '21000',
      networks: [{ network: 'Spark', share: 100 }],
    });
  });

  it.each<[string, string, Switches]>([
    ['the portfolio is off', 'BTC', { portfolioHistory: false }],
    ['no network of the asset is on', 'BTC', { networks: { Bitcoin: false, Spark: false, Lightning: false } }],
    ['the family evm is off', 'ETH', {}],
    ['the family evm is on, whose balances the portfolio does not count', 'ETH', { families: { evm: true } }],
    [
      'only Waystone is on, whose balances the portfolio does not count',
      'test:BTC',
      { networks: { BitcoinMutinynet: false, BitcoinTestnet4: false, BitcoinRegtest: false } },
    ],
  ])('answers the price without an amount while %s', async (_case, asset, switches) => {
    await portfolio([BITCOIN]);
    await start(switches);
    const { status, body } = await get(asset);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      state: 'unavailable',
      decimals: asset === 'ETH' ? 18 : 8,
      amount: null,
      value: null,
      networks: [],
      syncedAt: null,
      price: asset === 'ETH' ? { reason: 'not_synced', source: 'market' } : { state: 'known', price: 72_514.31 },
    });
  });

  it('sums networks with other decimals in the unit of the most, each with its own', async () => {
    await source.query(`INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order")
      VALUES ('TKN', 'TKN', 'Token', false, 90)`);
    await source.query(`INSERT INTO "wallet_asset"
      ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
       "asset")
      VALUES ('Bitcoin:TKN', 'Bitcoin', 'TKN', 'Token', 6, 'token', '0xa1', false, false, 91, 'TKN'),
        ('Spark:TKN', 'Spark', 'TKN', 'Token', 18, 'token', '0xa2', false, false, 92, 'TKN')`);
    try {
      await portfolio([
        { assetId: 'Bitcoin:TKN', balance: '1500000', value: null, decimals: 6 },
        { assetId: 'Spark:TKN', balance: '500000000000000001', value: null, decimals: 18 },
      ]);
      expect((await get('TKN')).body).toMatchObject({
        decimals: 18,
        amount: '2000000000000000001',
        value: null,
        networks: [
          { network: 'Bitcoin', amount: '1500000', decimals: 6, share: 75 },
          { network: 'Spark', amount: '500000000000000001', decimals: 18, share: 25 },
        ],
        price: { reason: 'no_source' },
      });
    } finally {
      await source.query(`DELETE FROM "wallet_asset" WHERE "asset" = 'TKN'`);
      await source.query(`DELETE FROM "wallet_asset_identity" WHERE "id" = 'TKN'`);
    }
  });

  it('needs a session, then checks the currency, the period and the asset', async () => {
    const refused = (statusCode: number, code: string) => ({
      status: statusCode,
      cacheControl: 'no-store',
      body: error(statusCode, code),
    });
    expect(await get('XYZ', '', null)).toEqual(refused(401, 'SessionRequired'));
    expect(await get('XYZ', 'currency=gbp&period=2w')).toEqual(refused(400, 'CurrencyInvalid'));
    expect(await get('XYZ', 'currency=chf&period=2w')).toEqual(refused(400, 'PeriodInvalid'));
    expect(await get('XYZ')).toEqual(refused(404, 'AssetNotFound'));
  });

  it('knows no position in an asset that is only listed for prices, whose price is answered', async () => {
    await source.query(`INSERT INTO "price_source" ("asset", "price_asset", "source", "market_id", "simulated_usd")
      VALUES ('XTEST', 'XTEST', 'market', 'x-test', 15)`);
    try {
      expect(await get('XTEST')).toMatchObject({ status: 404, body: error(404, 'AssetNotFound') });
      await source.query(`INSERT INTO "price_quote" VALUES ('XTEST', 'chf', 12.5, $1, $2)`, [
        at(NOW - 20),
        at(NOW - 10),
      ]);
      const price = await new AssetPriceService(new PriceStore(api)).current('XTEST');
      expect(price).toMatchObject({ asset: 'XTEST', state: 'known', source: 'market', chf: 12.5 });
    } finally {
      await source.query(`DELETE FROM "price_source" WHERE "asset" = 'XTEST'`);
    }
  });
});
