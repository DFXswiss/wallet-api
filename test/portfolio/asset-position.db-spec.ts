import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import { API_ROLE } from '../../src/database/database-roles';
import { EVM_HEAD_STALE_SECONDS } from '../../src/evm/evm-networks';
import { LIVE_EVENTS_CHANNEL } from '../../src/live-events/live-events.channel';
import { AssetPositionController } from '../../src/portfolio/asset-position.controller';
import { AssetPositionService } from '../../src/portfolio/asset-position.service';
import { walletsKeySql } from '../../src/portfolio/portfolio-model';
import { PortfolioService } from '../../src/portfolio/portfolio.service';
import { PortfolioStore } from '../../src/portfolio/portfolio.store';
import { AssetPriceService } from '../../src/prices/asset-price.service';
import { QUOTE_FRESH_MS } from '../../src/prices/price-periods';
import { PriceStore } from '../../src/prices/price.store';
import { pollUntil } from '../support/poll';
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
  /** `prd` has the real EVM chains; everywhere else they are simulated and their coins are test coins. */
  environment?: 'loc' | 'prd';
};

const ADDRESS = `0x${'a1'.repeat(20)}`;
const OTHER_ADDRESS = `0x${'b2'.repeat(20)}`;
const ETHER = 10n ** 18n;
const EVM_NETWORKS: WalletNetwork[] = ['Ethereum', 'BinanceSmartChain', 'Polygon', 'Arbitrum', 'Optimism', 'Base'];

/** The switches with no EVM network on but these. */
const onlyEvm = (...on: WalletNetwork[]): Partial<Record<WalletNetwork, boolean>> =>
  Object.fromEntries(EVM_NETWORKS.map((network) => [network, on.includes(network)]));

type EvmSync = {
  address?: string;
  /** Seconds since the address was read on the network; null before its first sync has ended. */
  synced?: number | null;
  /** Seconds since the provider confirmed the newest block; null without a stored head. */
  head?: number | null;
};

// GET /v1/wallet/assets/:asset/position over HTTP with the real guard, services and stores, reading as the database role
// of wallet-api; the session is a stub that maps a token to its account. The rows are those the sync service writes.
describe('the position of an account in an asset', () => {
  let source: DataSource;
  let api: DataSource;
  let app: INestApplication | undefined;
  let baseUrl: string;

  async function start({ portfolioHistory = true, families = {}, networks = {}, environment = 'loc' }: Switches = {}) {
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
        { provide: WalletNetworks, useValue: networksWith(networks, { families: walletFamilies, environment }) },
        { provide: ConfigService, useValue: { get: () => environment } },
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

  /** The one EVM address of an account. */
  const evmAddress = (account = PASSKEY, address = ADDRESS) =>
    source.query(`INSERT INTO "evm_account_address" ("wallet_account_id", "address") VALUES ($1, $2)`, [
      account,
      address,
    ]);

  /** A network as the sync service stores it: its newest block, and how far the address is read on it (block 100). */
  async function evmNetwork(network: WalletNetwork, { address = ADDRESS, synced = 5, head = 5 }: EvmSync = {}) {
    if (head !== null) {
      await source.query(
        `INSERT INTO "evm_chain_head" ("network_id", "chain_id", "height", "hash", "block_time", "synced_at")
         VALUES ($1, 1, 100, $2, $3, $3) ON CONFLICT ("network_id") DO NOTHING`,
        [network, `0x${'0'.repeat(64)}`, at(NOW - head)],
      );
    }
    await source.query(
      `INSERT INTO "evm_address" ("network_id", "address", "synced_height", "synced_at") VALUES ($1, $2, $3, $4)`,
      [network, address, synced === null ? null : 100, synced === null ? null : at(NOW - synced)],
    );
  }

  /** A stored balance of an entry of the registry, read at block `height`. */
  const evmBalance = (assetId: string, amount: bigint | string, { address = ADDRESS, height = 100 } = {}) =>
    source.query(
      `INSERT INTO "evm_balance" ("network_id", "address", "asset_id", "amount", "height") VALUES ($1, $2, $3, $4, $5)`,
      [assetId.split(':', 1)[0], address, assetId, amount.toString(), height],
    );

  /** The current prices of an asset, as the sync service stores them. */
  async function quote(priceAsset: string, prices: Partial<Record<'chf' | 'eur' | 'usd', number>>, simulated = false) {
    for (const [currency, price] of Object.entries(prices)) {
      await source.query(`INSERT INTO "price_quote" VALUES ($1, $2, $3, $4, $5, $6)`, [
        priceAsset,
        currency,
        price,
        at(NOW - 20),
        at(NOW - 10),
        simulated,
      ]);
    }
  }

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
    await source.query(
      'TRUNCATE "price_quote", "price_point", "price_contract_quote", "wallet_account", "evm_address", "evm_chain_head" CASCADE',
    );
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
    ['no EVM network of the asset is on', 'ETH', { families: { evm: true }, networks: onlyEvm() }],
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

  // The balances of the EVM networks are those the sync service stores per address (`evm_balance`); the portfolio job
  // counts none of them, and none of these tests has a portfolio row unless it says so.
  describe('on the EVM networks', () => {
    const real = (switches: Switches = {}) =>
      start({ families: { evm: true }, environment: 'prd', networks: onlyEvm('Ethereum', 'Arbitrum'), ...switches });

    beforeEach(async () => {
      await evmAddress();
      await quote('ETH', { chf: 2500, eur: 2700, usd: 3000 });
      await real();
    });

    it('sums a coin over its networks, with the value and the share of each', async () => {
      await evmNetwork('Ethereum');
      await evmNetwork('Arbitrum', { synced: 30 });
      // Switched off: left out, whatever is stored.
      await evmNetwork('Base');
      await evmBalance('Ethereum:ETH', 3n * ETHER);
      await evmBalance('Arbitrum:ETH', ETHER);
      await evmBalance('Base:ETH', 5n * ETHER);
      expect(await get('ETH')).toEqual({
        status: 200,
        cacheControl: 'no-store',
        body: {
          asset: 'ETH',
          currency: 'chf',
          state: 'synced',
          decimals: 18,
          amount: '4000000000000000000',
          value: 10_000,
          networks: [
            {
              network: 'Ethereum',
              amount: '3000000000000000000',
              decimals: 18,
              value: 7500,
              share: 75,
              state: 'synced',
            },
            {
              network: 'Arbitrum',
              amount: '1000000000000000000',
              decimals: 18,
              value: 2500,
              share: 25,
              state: 'synced',
            },
          ],
          price: {
            state: 'known',
            reason: null,
            source: 'market',
            price: 2500,
            sourceTime: at(NOW - 20).toISOString(),
            change: null,
          },
          // The network that was read longest ago.
          syncedAt: at(NOW - 30).toISOString(),
          simulated: false,
          testValue: false,
        },
      });
      expect((await get('ETH', 'currency=usd&period=1d')).body).toMatchObject({ currency: 'usd', value: 12_000 });
    });

    it('sums a token whose networks have other decimals, and answers a network without any as 0', async () => {
      await real({ networks: onlyEvm('Ethereum', 'BinanceSmartChain', 'Polygon') });
      await quote('USDC', { chf: 0.8 });
      for (const network of ['Ethereum', 'BinanceSmartChain', 'Polygon'] as const) {
        await evmNetwork(network);
      }
      await evmBalance('Ethereum:USDC', '1500000');
      await evmBalance('BinanceSmartChain:USDC', ETHER / 2n);
      // A token without a balance has no row; the coin of the network has one.
      await evmBalance('Polygon:POL', ETHER);
      expect((await get('USDC')).body).toMatchObject({
        state: 'synced',
        decimals: 18,
        amount: '2000000000000000000',
        value: 1.6,
        networks: [
          { network: 'Ethereum', amount: '1500000', decimals: 6, value: 1.2, share: 75, state: 'synced' },
          { network: 'BinanceSmartChain', amount: '500000000000000000', decimals: 18, value: 0.4, share: 25 },
          { network: 'Polygon', amount: '0', decimals: 6, value: 0, share: 0, state: 'synced' },
        ],
        price: { state: 'known', price: 0.8 },
      });
    });

    it('values FPS at the price of its contract, and at nothing while the contract has none', async () => {
      await evmNetwork('Ethereum');
      await evmBalance('Ethereum:FPS', 2n * ETHER);
      const held = { state: 'synced', amount: '2000000000000000000' };
      // Not read yet.
      expect((await get('FPS')).body).toMatchObject({
        ...held,
        value: null,
        networks: [{ network: 'Ethereum', amount: '2000000000000000000', value: null, share: 100 }],
        price: { state: 'unknown', reason: 'not_synced', source: 'contract', price: null },
      });
      await source.query(`INSERT INTO "price_contract_quote" VALUES ('FPS', 1048.87, $1, $2)`, [
        at(NOW - 20),
        at(NOW - 10),
      ]);
      await quote('FPS', { chf: 1311.09 });
      expect((await get('FPS')).body).toMatchObject({
        ...held,
        value: 2622.18,
        networks: [{ network: 'Ethereum', value: 2622.18, share: 100 }],
        price: { state: 'known', reason: null, source: 'contract', price: 1311.09 },
        testValue: false,
      });
      // The contract was read and has no price: the one derived before values nothing.
      await source.query(`UPDATE "price_contract_quote" SET "price" = NULL`);
      const { body } = await get('FPS');
      expect(body).toMatchObject({
        ...held,
        value: null,
        networks: [{ network: 'Ethereum', amount: '2000000000000000000', value: null, share: 100 }],
        price: { state: 'unknown', reason: 'no_price', price: null },
      });
      expect(JSON.stringify(body)).not.toContain('1311.09');
    });

    it('answers no sum while the address is not read through on a network, never 0', async () => {
      await evmNetwork('Ethereum', { synced: null });
      await evmNetwork('Arbitrum');
      await evmBalance('Arbitrum:ETH', ETHER);
      const syncing = {
        state: 'syncing',
        amount: null,
        value: null,
        networks: [
          { network: 'Ethereum', amount: null, value: null, share: null, state: 'syncing' },
          { network: 'Arbitrum', amount: '1000000000000000000', value: 2500, share: null, state: 'synced' },
        ],
        syncedAt: at(NOW - 5).toISOString(),
      };
      expect((await get('ETH')).body).toMatchObject(syncing);
      // The sync service has not seen the address on the network at all.
      await source.query(`DELETE FROM "evm_address" WHERE "network_id" = 'Ethereum'`);
      expect((await get('ETH')).body).toMatchObject(syncing);
    });

    describe('with a balance that is not known to be the newest', () => {
      const stale = {
        state: 'stale',
        amount: '1000000000000000000',
        value: 2500,
        networks: [{ network: 'Ethereum', amount: '1000000000000000000', value: 2500, share: 100, state: 'stale' }],
      };
      const headConfirmedBefore = (ms: number) =>
        source.query(`UPDATE "evm_chain_head" SET "synced_at" = $1`, [new Date(NOW * 1000 - ms)]);

      beforeEach(async () => {
        await real({ networks: onlyEvm('Ethereum') });
        await evmNetwork('Ethereum');
        await evmBalance('Ethereum:ETH', ETHER);
      });

      it('answers the last one as stale once the newest block is older than a payment accepts', async () => {
        // The limit is the one of the payments, not a number of the position.
        expect(EVM_HEAD_STALE_SECONDS).toBe(60);
        await headConfirmedBefore(EVM_HEAD_STALE_SECONDS * 1000);
        expect((await get('ETH')).body).toMatchObject({ ...stale, state: 'synced', networks: [{ state: 'synced' }] });
        await headConfirmedBefore(EVM_HEAD_STALE_SECONDS * 1000 + 1);
        expect((await get('ETH')).body).toMatchObject(stale);
      });

      it('answers it as stale without a stored block of the network', async () => {
        await source.query(`DELETE FROM "evm_chain_head"`);
        expect((await get('ETH')).body).toMatchObject(stale);
      });

      it('answers it as stale while a token of the address could not be read', async () => {
        await source.query(`UPDATE "evm_address" SET "incomplete_reads" = 1`);
        expect((await get('ETH')).body).toMatchObject(stale);
      });

      it('answers it as stale while a reorg has taken the block it was read at', async () => {
        await source.query(`UPDATE "evm_address" SET "synced_height" = 99`);
        expect((await get('ETH')).body).toMatchObject(stale);
      });

      it('keeps it current while only the history of the address is not complete', async () => {
        // `history_done_at` is null and the ledger explains nothing yet: the balance is read, not added up.
        await source.query(
          `UPDATE "evm_balance" SET "unexplained" = 5, "unexplained_height" = 100, "unexplained_since" = now()`,
        );
        expect((await get('ETH')).body).toMatchObject({ ...stale, state: 'synced', networks: [{ state: 'synced' }] });
      });
    });

    it('holds nothing on the EVM networks without an EVM address', async () => {
      await source.query(`DELETE FROM "evm_account_address"`);
      expect((await get('ETH')).body).toMatchObject({
        state: 'synced',
        amount: '0',
        value: 0,
        networks: [],
        syncedAt: null,
        price: { state: 'known', price: 2500 },
      });
    });

    it('reads the balances of the address of the session alone', async () => {
      await evmAddress(PASSWORD, OTHER_ADDRESS);
      await evmNetwork('Ethereum');
      await evmNetwork('Ethereum', { address: OTHER_ADDRESS });
      await evmNetwork('Arbitrum', { address: OTHER_ADDRESS });
      await evmBalance('Ethereum:ETH', ETHER);
      await evmBalance('Ethereum:ETH', 7n * ETHER, { address: OTHER_ADDRESS });
      await evmBalance('Arbitrum:ETH', 2n * ETHER, { address: OTHER_ADDRESS });
      // Its own address is not read on Arbitrum yet; the other account's balance there is not its amount.
      expect((await get('ETH')).body).toMatchObject({
        state: 'syncing',
        amount: null,
        networks: [
          { network: 'Ethereum', amount: '1000000000000000000' },
          { network: 'Arbitrum', amount: null, state: 'syncing' },
        ],
      });
      expect((await get('ETH', 'currency=chf&period=1w', PASSWORD)).body).toMatchObject({
        state: 'synced',
        amount: '9000000000000000000',
        networks: [
          { network: 'Ethereum', amount: '7000000000000000000', share: 77.78 },
          { network: 'Arbitrum', amount: '2000000000000000000', share: 22.22 },
        ],
      });
    });

    it('sums amounts at the limit of what a balance can be, digit by digit', async () => {
      const most = 10n ** 78n - 1n;
      await evmNetwork('Ethereum');
      await evmNetwork('Arbitrum');
      await evmBalance('Ethereum:ETH', most);
      await evmBalance('Arbitrum:ETH', most - 1n);
      const { body } = await get('ETH');
      expect(body).toMatchObject({
        state: 'synced',
        amount: (2n * most - 1n).toString(),
        networks: [
          { network: 'Ethereum', amount: most.toString(), share: 50 },
          { network: 'Arbitrum', amount: (most - 1n).toString(), share: 50 },
        ],
      });
      // A value of such an amount is a number, or not known: never a text and never `Infinity`.
      expect(Number.isFinite(body.value)).toBe(true);
      expect(body.value / 5e63).toBeCloseTo(1, 10);
    });

    it('is answered while the portfolio is off, which counts none of it', async () => {
      await real({ portfolioHistory: false });
      await evmNetwork('Ethereum');
      await evmNetwork('Arbitrum');
      await evmBalance('Ethereum:ETH', ETHER);
      expect((await get('ETH')).body).toMatchObject({ state: 'synced', amount: '1000000000000000000', value: 2500 });
    });

    it('never values real coins at a simulated price', async () => {
      await source.query(`UPDATE "price_quote" SET "simulated" = true`);
      await evmNetwork('Ethereum');
      await evmNetwork('Arbitrum');
      await evmBalance('Ethereum:ETH', ETHER);
      expect((await get('ETH')).body).toMatchObject({
        amount: '1000000000000000000',
        value: null,
        networks: [
          { value: null, share: 100 },
          { value: null, share: 0 },
        ],
        price: { state: 'unknown', reason: 'simulated', price: null },
        simulated: true,
        testValue: false,
      });
    });

    it('answers the coins of a simulated chain as test coins, valued at a simulated price as well', async () => {
      await start({ families: { evm: true }, networks: onlyEvm('Ethereum') });
      await source.query(`UPDATE "price_quote" SET "simulated" = true`);
      await evmNetwork('Ethereum');
      await evmBalance('Ethereum:ETH', ETHER);
      expect((await get('ETH')).body).toMatchObject({
        state: 'synced',
        amount: '1000000000000000000',
        value: 2500,
        networks: [{ network: 'Ethereum', value: 2500, share: 100 }],
        price: { state: 'known', reason: null, price: 2500 },
        simulated: true,
        testValue: true,
      });
    });

    // docs/asset-prices.md, "GET .../position", "When to read it again": the notifications the live stream turns into
    // the events `assets` and `changed`. The database sends them in the transaction of the write.
    describe('tells the open app when to read it again', () => {
      let listen: Client;
      let received: string[] = [];
      let markers = 0;
      const chain = `${PASSKEY}:chain`;

      beforeAll(async () => {
        listen = new Client({ connectionString: testDatabaseUrl() });
        await listen.connect();
        listen.on('notification', ({ payload }) => received.push(payload as string));
        await listen.query(`LISTEN "${LIVE_EVENTS_CHANNEL}"`);
      });

      afterAll(() => listen?.end());

      /** Notifications arrive in the order of the commits: they are all there once a marker sent after them is. */
      async function settle(): Promise<void> {
        const marker = `marker-${(markers += 1)}`;
        await listen.query('SELECT pg_notify($1, $2)', [LIVE_EVENTS_CHANNEL, marker]);
        await pollUntil(() => received.includes(marker));
      }

      /** What the work sent. */
      async function during(work: () => Promise<unknown>): Promise<string[]> {
        await settle();
        received = [];
        await work();
        await settle();
        return received.slice(0, -1);
      }

      it('with `assets` for another price', async () => {
        const sent = await during(() =>
          source.query(`UPDATE "price_quote" SET "price" = 2600 WHERE "asset" = 'ETH' AND "currency" = 'chf'`),
        );
        expect(sent).toContain('asset:price:ETH');
      });

      it('with `chain` for a balance of an EVM network that came, changed or went', async () => {
        await evmNetwork('Ethereum');
        expect(await during(() => evmBalance('Ethereum:ETH', ETHER))).toContain(chain);
        expect(await during(() => source.query(`UPDATE "evm_balance" SET "amount" = 5`))).toContain(chain);
        expect(await during(() => source.query(`DELETE FROM "evm_balance"`))).toContain(chain);
      });

      it('with `chain` once the address is read through, and for a token that cannot be read or can again', async () => {
        await evmNetwork('Ethereum', { synced: null });
        const read = `UPDATE "evm_address" SET "synced_height" = 100, "synced_at" = now()`;
        expect(await during(() => source.query(read))).toContain(chain);
        for (const reads of [1, 0]) {
          const sent = await during(() => source.query(`UPDATE "evm_address" SET "incomplete_reads" = $1`, [reads]));
          expect(sent).toContain(chain);
        }
      });

      it('with `portfolio` for a holding the portfolio counts', async () => {
        expect(await during(() => portfolio([BITCOIN]))).toContain(`${PASSKEY}:portfolio`);
      });

      it('with `evmHead` for another block, and with nothing for what only turns a balance stale', async () => {
        await evmNetwork('Ethereum');
        await evmBalance('Ethereum:ETH', ETHER);
        const head = (change: string) => during(() => source.query(`UPDATE "evm_chain_head" SET ${change}`));
        expect(await head(`"height" = 101, "hash" = '0x${'1'.repeat(64)}', "synced_at" = now()`)).toEqual([
          '*:evmHead',
        ]);
        // The same block confirmed again, and a block that is no longer confirmed: no write, or one that tells nobody.
        expect(await head(`"synced_at" = now()`)).toEqual([]);
        // A reorg that sets the address back below the block of its balance.
        expect(await during(() => source.query(`UPDATE "evm_address" SET "synced_height" = 99`))).toEqual([]);
        // A balance that is only read again at a newer block.
        expect(await during(() => source.query(`UPDATE "evm_balance" SET "height" = 99`))).toEqual([]);
      });

      it('tells no account that has another address', async () => {
        await evmAddress(PASSWORD, OTHER_ADDRESS);
        await evmNetwork('Ethereum');
        const sent = await during(() => evmBalance('Ethereum:ETH', ETHER));
        expect(sent).toContain(chain);
        expect(sent.filter((payload) => payload.startsWith(PASSWORD))).toEqual([]);
      });
    });

    describe('with an asset that Bitcoin holds as well', () => {
      const TOKEN: Holding = { assetId: 'Bitcoin:TKN', balance: '150000000', value: 15 };

      beforeEach(async () => {
        await source.query(`INSERT INTO "price_source" ("asset", "price_asset", "source", "market_id", "simulated_usd")
          VALUES ('TKN', 'TKN', 'market', 'tkn-test', 10)`);
        await source.query(`INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order", "price_asset")
          VALUES ('TKN', 'TKN', 'Token', false, 90, 'TKN')`);
        await source.query(`INSERT INTO "wallet_asset"
          ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
           "asset")
          VALUES ('Bitcoin:TKN', 'Bitcoin', 'TKN', 'Token', 8, 'token', '0xa1', false, false, 91, 'TKN'),
            ('Ethereum:TKN', 'Ethereum', 'TKN', 'Token', 18, 'token', '0x${'0'.repeat(38)}42', false, false, 92, 'TKN')`);
        await quote('TKN', { chf: 10 });
        await evmNetwork('Ethereum', { synced: 30 });
        await evmBalance('Ethereum:TKN', ETHER / 2n);
      });

      afterEach(async () => {
        await source.query(`DELETE FROM "evm_balance" WHERE "asset_id" = 'Ethereum:TKN'`);
        await source.query(`DELETE FROM "wallet_asset" WHERE "asset" = 'TKN'`);
        await source.query(`DELETE FROM "wallet_asset_identity" WHERE "id" = 'TKN'`);
        await source.query(`DELETE FROM "price_source" WHERE "asset" = 'TKN'`);
      });

      it('sums the holding of the portfolio and the balance of the EVM network', async () => {
        await portfolio([TOKEN]);
        expect((await get('TKN')).body).toMatchObject({
          state: 'synced',
          decimals: 18,
          amount: '2000000000000000000',
          value: 20,
          networks: [
            { network: 'Bitcoin', amount: '150000000', decimals: 8, value: 15, share: 75, state: 'synced' },
            { network: 'Ethereum', amount: '500000000000000000', decimals: 18, value: 5, share: 25, state: 'synced' },
          ],
          // The earlier of the portfolio and the address.
          syncedAt: at(NOW - 30).toISOString(),
          testValue: false,
        });
      });

      it('answers no sum while a wallet the portfolio has not computed may hold it', async () => {
        await portfolio([]);
        await newWallet();
        expect((await get('TKN')).body).toMatchObject({
          state: 'syncing',
          amount: null,
          value: null,
          networks: [{ network: 'Ethereum', amount: '500000000000000000', value: 5, share: null, state: 'synced' }],
        });
      });

      it('answers the sum as stale while the portfolio is behind', async () => {
        await portfolio([], { age: 600 });
        expect((await get('TKN')).body).toMatchObject({
          state: 'stale',
          amount: '500000000000000000',
          value: 5,
          networks: [{ network: 'Ethereum', share: 100, state: 'synced' }],
        });
      });

      it('leaves the test coins of a simulated chain out of a position of real money', async () => {
        await start({ families: { evm: true } });
        await portfolio([TOKEN]);
        expect((await get('TKN')).body).toMatchObject({
          state: 'synced',
          decimals: 18,
          amount: '1500000000000000000',
          value: 15,
          networks: [{ network: 'Bitcoin', amount: '150000000', decimals: 8, share: 100 }],
          testValue: false,
        });
      });
    });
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
