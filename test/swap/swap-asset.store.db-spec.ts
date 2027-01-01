import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { LIVE_EVENTS_CHANNEL, parseLiveNotification } from '../../src/live-events/live-events.channel';
import { SWAP_ASSETS_EVENT } from '../../src/migrations/1799512000000-DfxSwap';
import { SwapAssetStore } from '../../src/swap/swap-asset.store';
import { DfxSwapAsset, SwapAssetWriter } from '../../src/sync/dfx/swap-assets';
import type { SyncDatabase } from '../../src/sync/database';
import { pollUntil } from '../support/poll';
import { freshSchema, syncDatabase, testDatabaseUrl } from '../sync/support/database';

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

  it('says what a save changed of the list: nothing for the same list again', async () => {
    const list = [asset(113, 'Bitcoin', 'BTC'), asset(7, 'Ethereum', 'TST', '0xAbCd')];
    await save([]);
    await expect(save(list)).resolves.toEqual({ removed: 0, written: 2 });
    await expect(save(list)).resolves.toEqual({ removed: 0, written: 0 });
    await expect(save([list[0], { ...list[1], contractAddress: null }])).resolves.toEqual({ removed: 0, written: 1 });
    await expect(save([{ ...list[0], sellable: true }])).resolves.toEqual({ removed: 1, written: 1 });
    await expect(save([])).resolves.toEqual({ removed: 1, written: 0 });
  });

  // README.md "Live events", kind `swapAssets`: the triggers of the migration `1799512000000-DfxSwap`.
  describe('tells every open app', () => {
    let listen: Client;
    let received: string[];
    let markers = 0;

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
      received = [];
      await settle();
      received = [];
      await work();
      await settle();
      return received.slice(0, -1);
    }

    const BTC = asset(113, 'Bitcoin', 'BTC');
    const TST = asset(7, 'Ethereum', 'TST', '0xAbCd');
    const age = (interval: string) =>
      source.query(`UPDATE "dfx_swap_asset_state" SET "read_at" = now() - interval '${interval}'`);

    it('once of the first read, also of an empty list, as a change of every account', async () => {
      expect(SWAP_ASSETS_EVENT).toBe('*:swapAssets');
      expect(parseLiveNotification(SWAP_ASSETS_EVENT)).toEqual({ accountId: '*', kinds: ['swapAssets'] });
      await source.query('TRUNCATE "dfx_swap_asset", "dfx_swap_asset_state"');
      expect(await during(() => save([]))).toEqual([SWAP_ASSETS_EVENT]);
      await source.query('TRUNCATE "dfx_swap_asset_state"');
      // The assets and the time of one read are one transaction: one notification.
      expect(await during(() => save([BTC, TST]))).toEqual([SWAP_ASSETS_EVENT]);
    });

    it('not of a read that changes nothing', async () => {
      await save([BTC, TST]);
      expect(await during(() => save([BTC, TST]))).toEqual([]);
      expect(await during(() => save([TST, BTC]))).toEqual([]);
    });

    it.each<[string, DfxSwapAsset[]]>([
      ['a new asset', [BTC, TST, asset(400, 'Spark', 'BTC')]],
      ['a removed asset', [BTC]],
      ['an asset DFX no longer sells', [BTC, { ...TST, buyable: false }]],
      ['an asset DFX takes now', [{ ...BTC, sellable: true }, TST]],
      ['another name', [{ ...BTC, name: 'XBT' }, TST]],
      ['another network', [BTC, { ...TST, blockchain: 'Spark' }]],
      ['another contract', [BTC, { ...TST, contractAddress: '0x01' }]],
      ['a contract that is gone', [BTC, { ...TST, contractAddress: null }]],
    ])('once of %s', async (_case, next) => {
      await save([BTC, TST]);
      expect(await during(() => save(next))).toEqual([SWAP_ASSETS_EVENT]);
      expect(await during(() => save(next))).toEqual([]);
    });

    it('of a read after the list was too old to be offered, also with the same list', async () => {
      await save([BTC]);
      // Still offered: 59 minutes.
      expect(await during(() => age('59 minutes'))).toEqual([]);
      expect(await during(() => save([BTC]))).toEqual([]);
      // No longer offered: the write that only ages the row sends nothing, the next read does.
      expect(await during(() => age('61 minutes'))).toEqual([]);
      expect(await during(() => save([BTC]))).toEqual([SWAP_ASSETS_EVENT]);
    });

    it('not of a write that is rolled back', async () => {
      await save([BTC]);
      const failing = () =>
        db.transaction(async (tx) => {
          await tx.query('DELETE FROM "dfx_swap_asset"');
          throw new Error('rolled back');
        });
      expect(await during(() => failing().catch(() => undefined))).toEqual([]);
      await expect(store.assets(NETWORKS)).resolves.toHaveLength(1);
    });
  });
});
