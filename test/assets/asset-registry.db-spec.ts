import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { AssetRegistryStore } from '../../src/assets/asset-registry.store';
import { AssetsController } from '../../src/assets/assets.controller';
import { AssetsModule } from '../../src/assets/assets.module';
import { AssetsService } from '../../src/assets/assets.service';
import { HOSTED_BITCOIN_BLOCKCHAINS, bitcoinBlockchainsOf } from '../../src/bitcoin/chain/chain-networks';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WALLET_ENVIRONMENTS } from '../../src/config/environment';
import { WalletFamilies, WalletFamilySwitches } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { AssetRegistry1798741200000 } from '../../src/migrations/1798741200000-AssetRegistry';
import { BitcoinMutinynet1799283000000 } from '../../src/migrations/1799283000000-BitcoinMutinynet';
import { AssetIdentity1799490000000 } from '../../src/migrations/1799490000000-AssetIdentity';
import { EvmAssets1799520000000 } from '../../src/migrations/1799520000000-EvmAssets';
import { EvmAccounts1799541600000 } from '../../src/migrations/1799541600000-EvmAccounts';
import { EvmReceive1799548800000 } from '../../src/migrations/1799548800000-EvmReceive';
import { WaystoneAsset1799555100000 } from '../../src/migrations/1799555100000-WaystoneAsset';
import { EvmLiveHeads1799557300000 } from '../../src/migrations/1799557300000-EvmLiveHeads';
import { AssetPriceLink1799577480000 } from '../../src/migrations/1799577480000-AssetPriceLink';
import { EvmSend1799580120000 } from '../../src/migrations/1799580120000-EvmSend';
import { chainVariable, readBitcoinSyncConfig } from '../../src/sync/bitcoin/bitcoin-config';
import { ADDED_EVM_NETWORKS, ETHEREUM_ETH, EvmEntry, checksumAddress, expectEvmAssets } from '../evm-assets.fixtures';
import { freshSchema } from '../sync/support/database';
import { featuresWith } from '../wallet-features.fixtures';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import { networksWith } from '../wallet-networks.fixtures';

const BITCOIN_NETWORKS = [
  { id: 'Bitcoin', name: 'Bitcoin', family: 'bitcoin', testnet: false },
  { id: 'BitcoinMutinynet', name: 'Bitcoin Mutinynet', family: 'bitcoin', testnet: true },
  { id: 'BitcoinTestnet4', name: 'Bitcoin Testnet4', family: 'bitcoin', testnet: true },
  { id: 'BitcoinRegtest', name: 'Bitcoin Regtest', family: 'bitcoin', testnet: true },
];

const btc = (network: string, sortOrder: number) => ({
  id: `${network}:BTC`,
  network,
  asset: network === 'Bitcoin' ? 'BTC' : 'test:BTC',
  family: 'bitcoin',
  symbol: 'BTC',
  name: 'Bitcoin',
  decimals: 8,
  type: 'native',
  contractAddress: null,
  send: true,
  receive: true,
  sortOrder,
});

const BITCOIN_ASSETS = [
  btc('Bitcoin', 10),
  btc('BitcoinMutinynet', 15),
  btc('BitcoinTestnet4', 20),
  btc('BitcoinRegtest', 30),
];

const LAUNCH: WalletFamilySwitches = { bitcoin: true, spark: false, evm: false };
const ALL_ON: WalletFamilySwitches = { bitcoin: true, spark: true, evm: true };
const ALL_OFF: WalletFamilySwitches = { bitcoin: false, spark: false, evm: false };

type Setup = {
  environment?: string;
  families?: WalletFamilySwitches;
  networks?: Partial<Record<WalletNetwork, boolean>>;
  assetList?: boolean;
};

/**
 * `GET /v1/wallet/assets` over HTTP with the real controller, guard, service and store on a migrated Postgres database
 * (`npm run test:sync`), and the registry tables themselves: their seed, their constraints, and their grants.
 */
describe('the central asset registry', () => {
  let source: DataSource;
  let app: INestApplication | undefined;
  let baseUrl: string;

  beforeAll(async () => {
    source = await freshSchema();
  });

  afterAll(async () => {
    await app?.close();
    await source.destroy();
  });

  async function start({ environment = 'loc', families = LAUNCH, networks = {}, assetList = true }: Setup = {}) {
    await app?.close();
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetsController],
      providers: [
        { provide: WalletNetworks, useValue: networksWith(networks) },
        AssetsService,
        AssetRegistryStore,
        WalletFeatureGuard,
        { provide: DataSource, useValue: source },
        { provide: WalletFamilies, useValue: new WalletFamilies(families) },
        { provide: WalletFeatures, useValue: featuresWith({ assetList }) },
        // A stub, not `new ConfigService(...)`: ConfigService prefers process.env, where CI may set ENVIRONMENT.
        {
          provide: ConfigService,
          useValue: { get: (key: string) => (key === 'ENVIRONMENT' && environment ? environment : undefined) },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  async function request(method = 'GET', path = '/v1/wallet/assets') {
    const response = await fetch(`${baseUrl}${path}`, { method });
    return { status: response.status, body: await response.json() };
  }

  async function registryUpdatedAt(): Promise<string> {
    const [row] = await source.query(`SELECT "changed_at" FROM "wallet_registry_state"`);
    return new Date(row.changed_at).toISOString();
  }

  describe('GET /v1/wallet/assets', () => {
    it('is the only controller of its module, behind the feature guard', () => {
      expect(Reflect.getMetadata('controllers', AssetsModule)).toEqual([AssetsController]);
      expect(Reflect.getMetadata('providers', AssetsModule)).toEqual([
        WalletFeatureGuard,
        AssetRegistryStore,
        AssetsService,
      ]);
    });

    it('answers the Bitcoin networks and assets of the launch configuration, in their order, on loc', async () => {
      await start();
      const { status, body } = await request();
      expect(status).toBe(200);
      expect(body).toEqual({
        networks: BITCOIN_NETWORKS,
        assets: BITCOIN_ASSETS,
        updatedAt: await registryUpdatedAt(),
      });
    });

    it.each(['prd', 'stg', 'dev', ''])(
      'answers mainnet and Mutinynet alike on %j, without testnet4 and regtest and their assets',
      async (environment) => {
        await start({ environment });
        const { body } = await request();
        expect(body.networks).toEqual(BITCOIN_NETWORKS.slice(0, 2));
        expect(body.assets).toEqual(BITCOIN_ASSETS.slice(0, 2));
      },
    );

    it('never returns the coin of Waystone, which the Bitcoin routes do not answer, although its network is on', async () => {
      expect(networksWith({}).isEffective('Waystone')).toBe(true);
      await start({ families: ALL_ON });
      expect(JSON.stringify((await request()).body)).not.toContain('Waystone');
      await expect(
        source.query(`SELECT "asset", "send", "receive" FROM "wallet_asset" WHERE "id" = 'Waystone:BTC'`),
      ).resolves.toEqual([{ asset: 'test:BTC', send: false, receive: false }]);
    });

    it('never returns an entry of a family that is off (spark and evm are stored)', async () => {
      await start();
      const { body } = await request();
      const stored: { id: string }[] = await source.query(`SELECT "id" FROM "wallet_asset" ORDER BY "id"`);
      expect(stored.map((row) => row.id)).toEqual(expect.arrayContaining(['Ethereum:ETH', 'Spark:BTC']));
      expect(JSON.stringify(body)).not.toMatch(/Ethereum|Spark|"evm"|"spark"/);
    });

    it('answers no network, asset or contract of the EVM networks while their family is off', async () => {
      await start({ families: { bitcoin: true, spark: true, evm: false } });
      const { body } = await request();
      const stored: { id: string }[] = await source.query(
        `SELECT a."id" FROM "wallet_asset" a JOIN "wallet_network" n ON n."id" = a."network_id" WHERE n."family" = 'evm'`,
      );
      expect(stored).toHaveLength(93);
      expect(body.networks.map((network: { id: string }) => network.id)).toEqual([
        ...BITCOIN_NETWORKS.map(({ id }) => id),
        'Spark',
      ]);
      expect(body.assets.map((asset: { id: string }) => asset.id)).toEqual([
        ...BITCOIN_ASSETS.map(({ id }) => id),
        'Spark:BTC',
      ]);
    });

    it('leaves out exactly the EVM network whose switch is off', async () => {
      await start({ families: ALL_ON, networks: { BinanceSmartChain: false } });
      const { body } = await request();
      expect(body.networks).toHaveLength(BITCOIN_NETWORKS.length + 6);
      expect(body.assets).toHaveLength(BITCOIN_ASSETS.length + 1 + 93 - 19);
      expect(JSON.stringify(body)).not.toContain('BinanceSmartChain');
    });

    it('returns the entries of the other families once they are switched on', async () => {
      await start({ families: ALL_ON });
      const { body } = await request();
      expect(body.networks).toEqual([
        ...BITCOIN_NETWORKS,
        { id: 'Ethereum', name: 'Ethereum', family: 'evm', testnet: false },
        { id: 'Spark', name: 'Spark', family: 'spark', testnet: false },
        ...ADDED_EVM_NETWORKS,
      ]);
      expect(body.assets.slice(4, 6)).toEqual([
        { ...ETHEREUM_ETH, family: 'evm', send: true, receive: true },
        {
          id: 'Spark:BTC',
          network: 'Spark',
          // The same asset as Bitcoin:BTC, on another network.
          asset: 'BTC',
          family: 'spark',
          symbol: 'BTC',
          name: 'Bitcoin',
          decimals: 8,
          type: 'native',
          contractAddress: null,
          send: false,
          receive: false,
          sortOrder: 50,
        },
      ]);
      const evm: EvmEntry[] = body.assets.filter((asset: { family: string }) => asset.family === 'evm');
      expect(body.assets).toHaveLength(5 + evm.length);
      expectEvmAssets(evm, true);
      const orders = evm.map(({ sortOrder }) => sortOrder);
      expect(orders).toEqual([...orders].sort((a, b) => a - b));
    });

    it('answers empty lists and the time of the last registry change while every family is off', async () => {
      await start({ families: ALL_OFF });
      await expect(request()).resolves.toEqual({
        status: 200,
        body: { networks: [], assets: [], updatedAt: await registryUpdatedAt() },
      });
    });

    it('answers 403 WalletFeatureDisabled while the asset list is off, without reading the database', async () => {
      await start({ assetList: false });
      const read = jest.spyOn(AssetRegistryStore.prototype, 'read');
      try {
        await expect(request()).resolves.toEqual({
          status: 403,
          body: { statusCode: 403, code: 'WalletFeatureDisabled', message: 'WalletFeatureDisabled' },
        });
        expect(read).not.toHaveBeenCalled();
      } finally {
        read.mockRestore();
      }
    });

    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('has no %s route: nothing adds or changes an asset', async (method) => {
      await start();
      await expect(request(method)).resolves.toMatchObject({ status: 404 });
      await expect(request(method, '/v1/wallet/assets/Bitcoin:BTC')).resolves.toMatchObject({ status: 404 });
    });

    it('returns a token only while the registry holds it, with its contract address', async () => {
      await start({ families: ALL_ON });
      const before = (await request()).body;
      expect(before.assets.some((asset: { symbol: string }) => asset.symbol === 'TST')).toBe(false);
      const contract = `0x${'11'.repeat(20)}`;
      await source.query(
        `INSERT INTO "wallet_asset"
          ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
           "asset")
          VALUES ('Ethereum:TST', 'Ethereum', 'TST', 'Test token', 6, 'token', $1, false, true, 45, 'ETH')`,
        [contract],
      );
      try {
        const { body } = await request();
        expect(body.assets).toHaveLength(before.assets.length + 1);
        expect(body.assets.slice(0, 7).map((asset: { id: string }) => asset.id)).toEqual([
          'Bitcoin:BTC',
          'BitcoinMutinynet:BTC',
          'BitcoinTestnet4:BTC',
          'BitcoinRegtest:BTC',
          'Ethereum:ETH',
          'Ethereum:TST',
          'Spark:BTC',
        ]);
        expect(body.assets[5]).toMatchObject({ type: 'token', contractAddress: contract, decimals: 6, family: 'evm' });
        // A token of a family that is off is not returned either.
        await start({ families: LAUNCH });
        expect(JSON.stringify((await request()).body)).not.toContain('TST');
      } finally {
        await source.query(`DELETE FROM "wallet_asset" WHERE "id" = 'Ethereum:TST'`);
      }
      // Gone from the registry, gone from the answer.
      await start({ families: ALL_ON });
      expect((await request()).body.assets).toEqual(before.assets);
    });

    it('moves updatedAt when an entry changes', async () => {
      await start();
      const before = (await request()).body.updatedAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await source.query(`UPDATE "wallet_asset" SET "sort_order" = 10 WHERE "id" = 'Bitcoin:BTC'`);
      const after = (await request()).body.updatedAt;
      expect(new Date(after).getTime()).toBeGreaterThan(new Date(before).getTime());
    });

    it('moves updatedAt forward when an entry is added and when it is removed, also one that is not returned', async () => {
      await start();
      const updatedAt = async () => new Date((await request()).body.updatedAt).getTime();
      const before = await updatedAt();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await source.query(`INSERT INTO "wallet_asset"
        ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
         "asset")
        VALUES ('Ethereum:GONE', 'Ethereum', 'GONE', 'Removed token', 6, 'token', '0x6', false, false, 46, 'ETH')`);
      const added = await updatedAt();
      expect(added).toBeGreaterThan(before);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await source.query(`DELETE FROM "wallet_asset" WHERE "id" = 'Ethereum:GONE'`);
      expect(await updatedAt()).toBeGreaterThan(added);
    });

    it('moves updatedAt when the asset the entries belong to changes', async () => {
      await start();
      const before = (await request()).body.updatedAt;
      await new Promise((resolve) => setTimeout(resolve, 5));
      await source.query(`UPDATE "wallet_asset_identity" SET "sort_order" = 10 WHERE "id" = 'BTC'`);
      const after = (await request()).body.updatedAt;
      expect(new Date(after).getTime()).toBeGreaterThan(new Date(before).getTime());
    });

    it('moves updatedAt of the route forward with every change, even when the clock does not', async () => {
      await start();
      await source.query(`UPDATE "wallet_registry_state" SET "changed_at" = '2999-01-01T00:00:00Z'`);
      try {
        expect((await request()).body.updatedAt).toBe('2999-01-01T00:00:00.000Z');
        await source.query(`DELETE FROM "wallet_asset" WHERE false`);
        expect((await request()).body.updatedAt).toBe('2999-01-01T00:00:00.001Z');
        await source.query(`UPDATE "wallet_network" SET "sort_order" = "sort_order" WHERE "id" = 'Spark'`);
        expect((await request()).body.updatedAt).toBe('2999-01-01T00:00:00.002Z');
      } finally {
        await source.query(`UPDATE "wallet_registry_state" SET "changed_at" = now()`);
      }
    });
  });

  describe('the registry tables', () => {
    const insertAsset = (values: string, asset: string | null = 'ETH') =>
      source.query(
        `INSERT INTO "wallet_asset"
          ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
           "asset")
         SELECT v.*, $1::text FROM (VALUES ${values}) v`,
        [asset],
      );
    const insertIdentity = (id: string, testnet: boolean) =>
      source.query(
        `INSERT INTO "wallet_asset_identity" ("id", "symbol", "name", "testnet", "sort_order")
         VALUES ($1, 'BTC', 'X', $2, 1)`,
        [id, testnet],
      );

    // Each row breaks exactly one rule, and the test names the constraint that must refuse it.
    it.each([
      [
        'an id that is not <network>:<symbol>',
        `('Bitcoin:XBT', 'Bitcoin', 'BTC2', 'X', 8, 'token', '0x1', true, true, 1)`,
        'wallet_asset_id_is_network_and_symbol',
      ],
      [
        'a token without contract address',
        `('Ethereum:TST', 'Ethereum', 'TST', 'T', 6, 'token', NULL, true, true, 1)`,
        'wallet_asset_contract_only_for_tokens',
      ],
      [
        'a second native coin',
        `('Bitcoin:SAT', 'Bitcoin', 'SAT', 'Sat', 0, 'native', NULL, true, true, 1)`,
        'wallet_asset_one_native_per_network',
      ],
      [
        'an unknown network',
        `('Litecoin:LTC', 'Litecoin', 'LTC', 'Litecoin', 8, 'native', NULL, true, true, 1)`,
        'wallet_asset_network_id_fkey',
      ],
      [
        'a symbol with a colon',
        `('Ethereum:A:B', 'Ethereum', 'A:B', 'T', 6, 'token', '0x2', true, true, 1)`,
        'wallet_asset_symbol_check',
      ],
      [
        'an unknown type',
        `('Ethereum:NFT', 'Ethereum', 'NFT', 'T', 0, 'nft', NULL, true, true, 1)`,
        'wallet_asset_type_check',
      ],
      [
        'negative decimals',
        `('Ethereum:NEG', 'Ethereum', 'NEG', 'T', -1, 'token', '0x4', true, true, 1)`,
        'wallet_asset_decimals_check',
      ],
      [
        'a contract listed twice',
        `('Ethereum:AAA', 'Ethereum', 'AAA', 'A', 6, 'token', '0x5', true, true, 1),
         ('Ethereum:BBB', 'Ethereum', 'BBB', 'B', 6, 'token', '0x5', true, true, 2)`,
        'wallet_asset_contract_unique',
      ],
      [
        'a contract listed twice in another case',
        `('Ethereum:CCC', 'Ethereum', 'CCC', 'C', 6, 'token', '0xaBcD', true, true, 1),
         ('Ethereum:DDD', 'Ethereum', 'DDD', 'D', 6, 'token', '0xAbCd', true, true, 2)`,
        'wallet_asset_contract_unique',
      ],
    ])('refuses %s', async (_case, values, constraint) => {
      await expect(insertAsset(values)).rejects.toThrow(`"${constraint}"`);
    });

    it('refuses an entry that does not state its asset, or states one that does not exist', async () => {
      const entry = `('Ethereum:TST', 'Ethereum', 'TST', 'T', 6, 'token', '0x7', true, true, 1)`;
      await expect(insertAsset(entry, null)).rejects.toThrow('null value in column "asset"');
      await expect(insertAsset(entry, 'TST')).rejects.toThrow('"wallet_asset_asset_fkey"');
    });

    it.each([
      ['a test asset without the test key', 'tBTC', true, 'wallet_asset_identity_test_key'],
      ['a real asset with a test key', 'test:XBT', false, 'wallet_asset_identity_test_key'],
      ['a key that looks like an entry', 'Bitcoin:BTC', false, 'wallet_asset_identity_id_check'],
      ['a key twice', 'BTC', false, 'wallet_asset_identity_pkey'],
    ])('refuses %s', async (_case, id, testnet, constraint) => {
      await expect(insertIdentity(id, testnet)).rejects.toThrow(`"${constraint}"`);
    });

    it('states BTC on Bitcoin and Spark as one asset and never mixes test networks with real ones', async () => {
      const entries: { id: string; asset: string; family: string; network: boolean; identity: boolean }[] =
        await source.query(
          `SELECT a."id", a."asset", n."family", n."testnet" AS "network", i."testnet" AS "identity"
           FROM "wallet_asset" a JOIN "wallet_network" n ON n."id" = a."network_id"
           JOIN "wallet_asset_identity" i ON i."id" = a."asset" ORDER BY a."sort_order"`,
        );
      const others = entries.filter(({ family }) => family !== 'evm');
      expect(Object.fromEntries(others.map(({ id, asset }) => [id, asset]))).toEqual({
        'Bitcoin:BTC': 'BTC',
        'BitcoinMutinynet:BTC': 'test:BTC',
        'BitcoinTestnet4:BTC': 'test:BTC',
        'BitcoinRegtest:BTC': 'test:BTC',
        'Waystone:BTC': 'test:BTC',
        'Spark:BTC': 'BTC',
      });
      // No token of an EVM network is Bitcoin itself, also not a wrapped one (expectEvmAssets states the rest).
      expect(entries.filter(({ family, asset }) => family === 'evm' && ['BTC', 'test:BTC'].includes(asset))).toEqual(
        [],
      );
      expect(entries.filter(({ network, identity }) => network !== identity)).toEqual([]);
    });

    it('stores every contract address in the checksummed form of EIP-55, and no asset without an entry', async () => {
      const contracts: { address: string }[] = await source.query(
        `SELECT "contract_address" AS "address" FROM "wallet_asset" WHERE "contract_address" IS NOT NULL`,
      );
      expect(contracts).toHaveLength(87);
      expect(contracts.filter(({ address }) => address !== checksumAddress(address))).toEqual([]);
      const unused = await source.query(
        `SELECT "id" FROM "wallet_asset_identity" i
         WHERE NOT EXISTS (SELECT 1 FROM "wallet_asset" a WHERE a."asset" = i."id")`,
      );
      expect(unused).toEqual([]);
    });

    it('refuses a native coin with contract address', async () => {
      // On a network without a native coin, so that only the contract rule applies.
      await source.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order")
        VALUES ('Testchain', 'Testchain', 'evm', true, 99)`);
      try {
        await expect(
          insertAsset(`('Testchain:TC', 'Testchain', 'TC', 'T', 18, 'native', '0x1', true, true, 1)`),
        ).rejects.toThrow('"wallet_asset_contract_only_for_tokens"');
        await insertAsset(`('Testchain:TC', 'Testchain', 'TC', 'T', 18, 'native', NULL, true, true, 1)`);
      } finally {
        await source.query(`DELETE FROM "wallet_asset" WHERE "network_id" = 'Testchain'`);
        await source.query(`DELETE FROM "wallet_network" WHERE "id" = 'Testchain'`);
      }
    });

    it.each([
      ['an unknown family', `('Solana', 'Solana', 'solana', false, 1)`, 'wallet_network_family_check'],
      ['an id with a colon', `('Bit:coin', 'Bitcoin', 'bitcoin', false, 1)`, 'wallet_network_id_check'],
    ])('refuses a network with %s', async (_case, values, constraint) => {
      await expect(
        source.query(`INSERT INTO "wallet_network" ("id", "name", "family", "testnet", "sort_order") VALUES ${values}`),
      ).rejects.toThrow(`"${constraint}"`);
    });

    it.each([
      ['deleted', `DELETE FROM "wallet_registry_state"`],
      ['truncated', `TRUNCATE "wallet_registry_state"`],
    ])('keeps the one row of wallet_registry_state: it cannot be %s', async (_case, sql) => {
      await expect(source.query(sql)).rejects.toThrow('wallet_registry_state keeps its one row');
      await expect(source.query(`SELECT count(*)::int AS "n" FROM "wallet_registry_state"`)).resolves.toEqual([
        { n: 1 },
      ]);
    });

    it('holds at most one row in wallet_registry_state', async () => {
      await expect(source.query(`INSERT INTO "wallet_registry_state" ("id") VALUES (false)`)).rejects.toThrow(
        '"wallet_registry_state_id_check"',
      );
      await expect(source.query(`INSERT INTO "wallet_registry_state" DEFAULT VALUES`)).rejects.toThrow(
        '"wallet_registry_state_pkey"',
      );
    });

    it('lets wallet-api only read the registry, and the sync service only its networks and entries', async () => {
      const tables = ['wallet_network', 'wallet_asset', 'wallet_asset_identity', 'wallet_registry_state'];
      // Every right on these tables that anyone but their owner holds (PUBLIC included), straight from the ACL.
      const grants = await source.query(
        `SELECT c."relname" AS "table", coalesce(r."rolname", 'PUBLIC') AS "role", a."privilege_type" AS "right"
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c."relacl") a LEFT JOIN pg_roles r ON r."oid" = a."grantee"
         WHERE c."relname" = ANY($1::text[]) AND c."relkind" = 'r' AND a."grantee" <> c."relowner"
         ORDER BY 1, 2, 3`,
        [tables],
      );
      expect(grants).toEqual(
        ['wallet_asset', 'wallet_asset_identity', 'wallet_network', 'wallet_registry_state'].flatMap((table) =>
          (table === 'wallet_asset_identity' ? [API_ROLE] : [API_ROLE, SYNC_ROLE]).map((role) => ({
            table,
            role,
            right: 'SELECT',
          })),
        ),
      );
      const [columns] = await source.query(
        `SELECT count(*)::int AS "n" FROM pg_attribute
         WHERE "attrelid" = ANY(SELECT c."oid" FROM pg_class c WHERE c."relname" = ANY($1::text[])) AND "attacl" IS NOT NULL`,
        [tables],
      );
      expect(columns.n).toBe(0);
      // Memberships count as well: the sync service writes none of the tables through any role.
      for (const table of tables) {
        const [sync] = await source.query(
          `SELECT has_table_privilege('${SYNC_ROLE}', $1, 'INSERT, UPDATE, DELETE, TRUNCATE') AS "any"`,
          [table],
        );
        expect(sync.any).toBe(false);
      }
    });

    it('has a mainnet network of the same name and family for every entry of GET /v1/wallet/chains', async () => {
      const chains: { name: string; family: string }[] = JSON.parse(
        readFileSync(join(__dirname, '../../src/wallet/data/chains.json'), 'utf8'),
      );
      const networks: { name: string; family: string }[] = await source.query(
        `SELECT "name", "family" FROM "wallet_network" WHERE NOT "testnet" ORDER BY "sort_order"`,
      );
      expect(networks).toEqual(expect.arrayContaining(chains.map(({ name, family }) => ({ name, family }))));
    });

    it.each(WALLET_ENVIRONMENTS)(
      'offers on %s exactly the Bitcoin networks the sync service may sync there',
      async (environment) => {
        const networks: { id: string; testnet: boolean }[] = await source.query(
          `SELECT "id", "testnet" FROM "wallet_network" WHERE "family" = 'bitcoin' ORDER BY "sort_order"`,
        );
        const offered = networks.filter(
          ({ id, testnet }) => !testnet || bitcoinBlockchainsOf(environment).includes(id),
        );
        expect(offered.length).toBeGreaterThan(0);
        if (environment !== 'loc') {
          expect(offered.map(({ id }) => id)).toEqual([...HOSTED_BITCOIN_BLOCKCHAINS]);
        }
        for (const { id } of networks) {
          const syncs = () =>
            readBitcoinSyncConfig(
              { SYNC_BITCOIN_BLOCKCHAINS: id, [chainVariable(id, 'ELECTRUM_URL')]: 'tcp://127.0.0.1:50001' },
              environment,
            );
          if (offered.some((network) => network.id === id)) {
            expect(syncs).not.toThrow();
          } else {
            expect(syncs).toThrow(`${id} is not synced when ENVIRONMENT is ${environment}`);
          }
        }
      },
    );

    it('has Mutinynet from its own migration, which removes and restores it', async () => {
      const runner = source.createQueryRunner();
      const ids = async () =>
        (
          await runner.query(
            `SELECT n."id" AS "network", a."id" AS "asset" FROM "wallet_network" n
             LEFT JOIN "wallet_asset" a ON a."network_id" = n."id" WHERE n."id" = 'BitcoinMutinynet'`,
          )
        ).map((row: { network: string; asset: string }) => [row.network, row.asset]);
      try {
        const migration = new BitcoinMutinynet1799283000000();
        const identity = new AssetIdentity1799490000000();
        const evmAssets = new EvmAssets1799520000000();
        const waystone = new WaystoneAsset1799555100000();
        const priceLink = new AssetPriceLink1799577480000();
        expect(await ids()).toEqual([['BitcoinMutinynet', 'BitcoinMutinynet:BTC']]);
        // Migrations go down in reverse order: the later ones, which require an asset of every entry, first.
        await priceLink.down(runner);
        await waystone.down(runner);
        await evmAssets.down(runner);
        await identity.down(runner);
        await migration.down(runner);
        expect(await ids()).toEqual([]);
        await migration.up(runner);
        await identity.up(runner);
        await evmAssets.up(runner);
        await new EvmReceive1799548800000().up(runner);
        await new EvmSend1799580120000().up(runner);
        await waystone.up(runner);
        await priceLink.up(runner);
        expect(await ids()).toEqual([['BitcoinMutinynet', 'BitcoinMutinynet:BTC']]);
      } finally {
        await runner.release();
      }
    });

    it('has the coin of Waystone from its own migration, which removes exactly what it adds and restores it', async () => {
      const runner = source.createQueryRunner();
      const ids = async () =>
        [
          ...(await runner.query(`SELECT "id" FROM "wallet_network"`)),
          ...(await runner.query(`SELECT "id" FROM "wallet_asset"`)),
          ...(await runner.query(`SELECT "id" FROM "wallet_asset_identity"`)),
        ]
          .map(({ id }: { id: string }) => id)
          .sort();
      try {
        const migration = new WaystoneAsset1799555100000();
        const before = await ids();
        await migration.down(runner);
        expect(await ids()).toEqual(before.filter((id) => !['Waystone', 'Waystone:BTC'].includes(id)));
        await migration.up(runner);
        expect(await ids()).toEqual(before);
      } finally {
        await runner.release();
      }
    });

    it('has the EVM assets from their own migration, which removes exactly what it adds and restores it', async () => {
      const runner = source.createQueryRunner();
      const ids = async (table: string): Promise<string[]> =>
        (await runner.query(`SELECT "id" FROM "${table}" ORDER BY "sort_order"`)).map((row: { id: string }) => row.id);
      const content = async () =>
        runner.query(
          `SELECT a."id", a."network_id", a."symbol", a."name", a."decimals", a."type", a."contract_address", a."send",
             a."receive", a."sort_order", a."asset", i."name" AS "asset_name", i."sort_order" AS "asset_order"
           FROM "wallet_asset" a JOIN "wallet_asset_identity" i ON i."id" = a."asset" ORDER BY a."id"`,
        );
      try {
        const migration = new EvmAssets1799520000000();
        const waystone = new WaystoneAsset1799555100000();
        const priceLink = new AssetPriceLink1799577480000();
        const before = await content();
        await priceLink.down(runner);
        await waystone.down(runner);
        await migration.down(runner);
        expect(await ids('wallet_network')).toEqual([...BITCOIN_NETWORKS.map(({ id }) => id), 'Ethereum', 'Spark']);
        expect(await ids('wallet_asset')).toEqual([...BITCOIN_ASSETS.map(({ id }) => id), 'Ethereum:ETH', 'Spark:BTC']);
        expect(await ids('wallet_asset_identity')).toEqual(['BTC', 'test:BTC', 'ETH']);
        await migration.up(runner);
        // The wallet receives and sends them, but for four, only since later migrations.
        await new EvmReceive1799548800000().up(runner);
        await new EvmSend1799580120000().up(runner);
        await waystone.up(runner);
        await priceLink.up(runner);
        expect(await content()).toEqual(before);
      } finally {
        await runner.release();
      }
    });

    it('has the assets from their own migration, which removes and restores them and fails on an unknown entry', async () => {
      const runner = source.createQueryRunner();
      const assets = () => runner.query(`SELECT "id", "asset" FROM "wallet_asset" ORDER BY "id"`);
      try {
        const migration = new AssetIdentity1799490000000();
        const evmAssets = new EvmAssets1799520000000();
        const waystone = new WaystoneAsset1799555100000();
        const priceLink = new AssetPriceLink1799577480000();
        const before = await assets();
        await priceLink.down(runner);
        await waystone.down(runner);
        await evmAssets.down(runner);
        await migration.down(runner);
        expect(await runner.query(`SELECT to_regclass('wallet_asset_identity') AS i`)).toEqual([{ i: null }]);
        await runner.query(`INSERT INTO "wallet_asset"
          ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order")
          VALUES ('Ethereum:WBTC', 'Ethereum', 'WBTC', 'Wrapped BTC', 8, 'token', '0x8', false, false, 47)`);
        // Nobody stated its asset: the migration stops instead of guessing one, and leaves nothing behind.
        await runner.startTransaction();
        await expect(migration.up(runner)).rejects.toThrow('column "asset" of relation "wallet_asset" contains null');
        await runner.rollbackTransaction();
        await runner.query(`DELETE FROM "wallet_asset" WHERE "id" = 'Ethereum:WBTC'`);
        await migration.up(runner);
        await evmAssets.up(runner);
        await new EvmReceive1799548800000().up(runner);
        await new EvmSend1799580120000().up(runner);
        await waystone.up(runner);
        await priceLink.up(runner);
        expect(await assets()).toEqual(before);
      } finally {
        await runner.release();
      }
    });

    it('is removed and restored by its migration', async () => {
      const runner = source.createQueryRunner();
      try {
        const migration = new AssetRegistry1798741200000();
        await new AssetPriceLink1799577480000().down(runner);
        await new EvmLiveHeads1799557300000().down(runner);
        await new WaystoneAsset1799555100000().down(runner);
        // Its tables refer to the entries, so the registry can go only after them.
        await new EvmAccounts1799541600000().down(runner);
        await new EvmAssets1799520000000().down(runner);
        await new AssetIdentity1799490000000().down(runner);
        await new BitcoinMutinynet1799283000000().down(runner);
        await migration.down(runner);
        expect(
          await runner.query(
            `SELECT to_regclass('wallet_asset') AS a, to_regclass('wallet_network') AS n,
                    to_regclass('wallet_registry_state') AS s,
                    (SELECT count(*)::int FROM pg_proc WHERE "proname" LIKE 'wallet_registry_%') AS f`,
          ),
        ).toEqual([{ a: null, n: null, s: null, f: 0 }]);
        await migration.up(runner);
        const [count] = await runner.query(`SELECT count(*)::int AS n FROM "wallet_asset"`);
        expect(count.n).toBe(5);
        await new BitcoinMutinynet1799283000000().up(runner);
        await new AssetIdentity1799490000000().up(runner);
        await new EvmAssets1799520000000().up(runner);
        await new EvmAccounts1799541600000().up(runner);
        await new EvmReceive1799548800000().up(runner);
        await new EvmSend1799580120000().up(runner);
        await new WaystoneAsset1799555100000().up(runner);
        await new EvmLiveHeads1799557300000().up(runner);
        await new AssetPriceLink1799577480000().up(runner);
      } finally {
        await runner.release();
      }
    });
  });
});
