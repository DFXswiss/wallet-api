import { DataSource } from 'typeorm';
import { SwapAssetStore } from '../../src/swap/swap-asset.store';
import { DfxSwapAsset, SwapAssetWriter } from '../../src/sync/dfx/swap-assets';
import type { SyncDatabase } from '../../src/sync/database';
import { freshSchema, syncDatabase } from '../sync/support/database';

const asset = (dfxAssetId: number, blockchain: string, name: string, contractAddress: string | null = null) => ({
  dfxAssetId,
  blockchain,
  name,
  contractAddress,
  buyable: true,
  sellable: false,
});

const NETWORKS = [
  { network: 'Bitcoin', assetNetwork: 'Bitcoin' },
  { network: 'Spark', assetNetwork: 'Spark' },
  { network: 'Lightning', assetNetwork: 'Spark' },
  { network: 'Ethereum', assetNetwork: 'Ethereum' },
];

/** DFX's asset list from the writer of the sync service to the store of the endpoint, on a migrated Postgres. */
describe('stored swap assets', () => {
  let source: DataSource;
  let db: SyncDatabase;
  let store: SwapAssetStore;
  const save = (assets: DfxSwapAsset[]) => new SwapAssetWriter(db).save(assets);

  beforeAll(async () => {
    source = await freshSchema();
    db = syncDatabase();
    store = new SwapAssetStore(source);
    await source.query(
      `INSERT INTO "wallet_asset"
        ("id", "network_id", "symbol", "name", "decimals", "type", "contract_address", "send", "receive", "sort_order",
         "asset")
        VALUES ('Ethereum:TST', 'Ethereum', 'TST', 'Test token', 6, 'token', '0xaBcD', false, true, 45, 'ETH')`,
    );
  });

  afterAll(async () => {
    await db?.close();
    await source?.destroy();
  });

  it('has no read before the first list', async () => {
    await expect(store.lastRead()).resolves.toBeUndefined();
    await expect(store.assets(NETWORKS)).resolves.toEqual([]);
  });

  it('joins the list with the registry: a coin by its symbol, a token by its contract, in the registry order', async () => {
    await save([
      asset(114, 'Lightning', 'BTC'),
      asset(400, 'Spark', 'BTC'),
      asset(113, 'Bitcoin', 'BTC'),
      asset(7, 'Ethereum', 'TST', '0xAbCd'),
      // Not assets of the registry: a token of a listed coin's name, and a coin by another name.
      asset(8, 'Ethereum', 'ETH', '0x9'),
      asset(9, 'Bitcoin', 'XYZ'),
    ]);
    const found = await store.assets(NETWORKS);
    expect(found.map((row) => [row.assetId, row.networkId, row.dfxAssetId])).toEqual([
      ['Bitcoin:BTC', 'Bitcoin', 113],
      ['Ethereum:TST', 'Ethereum', 7],
      ['Spark:BTC', 'Spark', 400],
      ['Spark:BTC', 'Lightning', 114],
    ]);
    expect(found.map((row) => row.decimals)).toEqual([8, 6, 8, 8]);
    expect(found[1]).toMatchObject({ buyable: true, sellable: false, send: false, receive: true });
    expect((await store.assets([NETWORKS[0]])).map((row) => row.dfxAssetId)).toEqual([113]);
    await expect(store.assets([])).resolves.toEqual([]);
  });

  it('replaces the whole list with the next one and moves its time, by the clock of the database', async () => {
    await source.query(`UPDATE "dfx_swap_asset_state" SET "read_at" = now() - interval '2 hours'`);
    expect((await store.lastRead())?.ageMs).toBeGreaterThanOrEqual(7_200_000);
    await save([{ ...asset(113, 'Bitcoin', 'BTC'), sellable: true, buyable: false }]);
    await expect(store.assets(NETWORKS)).resolves.toEqual([
      expect.objectContaining({ dfxAssetId: 113, buyable: false, sellable: true }),
    ]);
    const read = await store.lastRead();
    expect(read?.readAt).toBeInstanceOf(Date);
    expect(read?.ageMs).toBeLessThan(60_000);
    await save([]);
    await expect(store.assets(NETWORKS)).resolves.toEqual([]);
  });
});
