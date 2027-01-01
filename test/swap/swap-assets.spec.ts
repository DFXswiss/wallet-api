import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletNetwork, WalletNetworks } from '../../src/config/wallet-networks';
import { SwapAssetRow, SwapAssetStore, SwapAssetsRead } from '../../src/swap/swap-asset.store';
import { SwapController } from '../../src/swap/swap.controller';
import { SwapModule } from '../../src/swap/swap.module';
import { SWAP_ASSETS_FRESH_MS, SwapService } from '../../src/swap/swap.service';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

const READ_AT = new Date('2026-12-30T10:00:00.000Z');

const row = (networkId: string, assetId: string, dfxAssetId: number, more: Partial<SwapAssetRow> = {}) => ({
  assetId,
  networkId,
  dfxAssetId,
  buyable: true,
  sellable: true,
  send: true,
  receive: true,
  decimals: assetId === 'Ethereum:ETH' ? 18 : 8,
  ...more,
});

// `Spark:BTC` as the registry stores it: without `send` and `receive`.
const ROWS: SwapAssetRow[] = [
  row('Bitcoin', 'Bitcoin:BTC', 113),
  row('Ethereum', 'Ethereum:ETH', 111),
  row('Lightning', 'Spark:BTC', 114, { send: false, receive: false }),
  row('Spark', 'Spark:BTC', 400, { send: false, receive: false, sellable: false }),
];

describe('GET /v1/wallet/swap/assets', () => {
  let app: INestApplication | undefined;
  let baseUrl: string;
  const store = { lastRead: jest.fn(), assets: jest.fn() };

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(
    options: {
      on?: boolean;
      evm?: boolean;
      networks?: Partial<Record<WalletNetwork, boolean>>;
      read?: SwapAssetsRead;
      rows?: SwapAssetRow[];
    } = {},
  ) {
    store.lastRead.mockResolvedValue('read' in options ? options.read : { readAt: READ_AT, ageMs: 1_000 });
    store.assets.mockImplementation(async (networks: { network: string }[]) =>
      (options.rows ?? ROWS).filter((asset) => networks.some(({ network }) => network === asset.networkId)),
    );
    const features = featuresWith({ dfxSwap: options.on ?? true });
    const families = new WalletFamilies({ bitcoin: true, spark: true, evm: options.evm ?? false });
    const moduleRef = await Test.createTestingModule({
      controllers: [SwapController],
      providers: [
        SwapService,
        WalletFeatureGuard,
        { provide: SwapAssetStore, useValue: store },
        { provide: WalletFeatures, useValue: features },
        { provide: WalletNetworks, useValue: networksWith(options.networks, { families, features }) },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }

  async function get() {
    const response = await fetch(`${baseUrl}/v1/wallet/swap/assets`);
    return { status: response.status, body: await response.json() };
  }

  it('is the only controller of its module, behind the feature guard', () => {
    expect(Reflect.getMetadata('controllers', SwapModule)).toEqual([SwapController]);
    expect(Reflect.getMetadata('providers', SwapModule)).toEqual([WalletFeatureGuard, SwapAssetStore, SwapService]);
    // The payments ask it whether the target of a swap is offered.
    expect(Reflect.getMetadata('exports', SwapModule)).toEqual([SwapService]);
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, without reading the database', async () => {
    await start({ on: false });
    await expect(get()).resolves.toEqual({
      status: 403,
      body: { statusCode: 403, code: 'WalletFeatureDisabled', message: 'WalletFeatureDisabled' },
    });
    expect(store.lastRead).not.toHaveBeenCalled();
    expect(store.assets).not.toHaveBeenCalled();
  });

  it('answers the sources and targets of the effective networks while the feature is on, with the evm family off', async () => {
    await start();
    await expect(get()).resolves.toEqual({
      status: 200,
      body: {
        updated: READ_AT.toISOString(),
        sources: [
          { assetId: 'Bitcoin:BTC', networkId: 'Bitcoin', dfxAssetId: 113, payment: 'bitcoin' },
          { assetId: 'Spark:BTC', networkId: 'Lightning', dfxAssetId: 114, payment: 'lightning' },
        ],
        targets: [
          { assetId: 'Bitcoin:BTC', networkId: 'Bitcoin', dfxAssetId: 113, login: 'bitcoin' },
          { assetId: 'Spark:BTC', networkId: 'Spark', dfxAssetId: 400, login: 'spark' },
        ],
      },
    });
    expect(store.assets).toHaveBeenCalledWith([
      { network: 'Bitcoin', assetNetwork: 'Bitcoin' },
      { network: 'Spark', assetNetwork: 'Spark' },
      { network: 'Lightning', assetNetwork: 'Spark' },
    ]);
  });

  it('answers an EVM asset once its family is on, as far as the registry lets the wallet send and receive it', async () => {
    await start({ evm: true, networks: { Bitcoin: false, Lightning: false, Spark: false } });
    expect((await get()).body).toMatchObject({
      sources: [{ assetId: 'Ethereum:ETH', networkId: 'Ethereum', dfxAssetId: 111, payment: 'evm' }],
      targets: [{ assetId: 'Ethereum:ETH', networkId: 'Ethereum', dfxAssetId: 111, login: 'evm' }],
    });
    await app?.close();
    await start({
      evm: true,
      rows: [
        row('Ethereum', 'Ethereum:ETH', 111, { send: false }),
        row('Ethereum', 'Ethereum:T', 5, { receive: false }),
      ],
    });
    const { body } = await get();
    expect(body.sources.map((asset: { assetId: string }) => asset.assetId)).toEqual(['Ethereum:T']);
    expect(body.targets.map((asset: { assetId: string }) => asset.assetId)).toEqual(['Ethereum:ETH']);
  });

  it('answers no source DFX does not take and no target DFX does not pay out', async () => {
    await start({ rows: [row('Bitcoin', 'Bitcoin:BTC', 113, { buyable: false, sellable: false })] });
    expect((await get()).body).toEqual({ updated: READ_AT.toISOString(), sources: [], targets: [] });
  });

  it('answers empty lists before the first read and once the last read is older than 60 minutes', async () => {
    await start({ read: undefined });
    expect((await get()).body).toEqual({ updated: null, sources: [], targets: [] });
    await app?.close();
    await start({ read: { readAt: READ_AT, ageMs: SWAP_ASSETS_FRESH_MS + 1 } });
    expect((await get()).body).toEqual({ updated: READ_AT.toISOString(), sources: [], targets: [] });
    expect(store.assets).not.toHaveBeenCalled();
    await app?.close();
    await start({ read: { readAt: READ_AT, ageMs: SWAP_ASSETS_FRESH_MS } });
    expect((await get()).body.sources).toHaveLength(2);
  });

  it('knows the decimals of exactly the targets it answers, for the swap a payment names', async () => {
    const decimals = async (...assetIds: string[]) => {
      const service = (app as INestApplication).get(SwapService);
      const targets = (await service.assets()).targets.map((asset) => asset.assetId);
      const known = await Promise.all(assetIds.map((assetId) => service.targetDecimals(assetId)));
      expect(assetIds.map((assetId) => targets.includes(assetId))).toEqual(known.map((one) => one !== undefined));
      return known;
    };
    // The evm family is off, so its asset is no target, although DFX lists it.
    await start();
    expect(await decimals('Bitcoin:BTC', 'Spark:BTC', 'Ethereum:ETH')).toEqual([8, 8, undefined]);
    await app?.close();
    await start({ evm: true, networks: { Spark: false } });
    expect(await decimals('Bitcoin:BTC', 'Spark:BTC', 'Ethereum:ETH')).toEqual([8, undefined, 18]);
    await app?.close();
    await start({ rows: [row('Bitcoin', 'Bitcoin:BTC', 113, { buyable: false })] });
    expect(await decimals('Bitcoin:BTC')).toEqual([undefined]);
    await app?.close();
    await start({ read: { readAt: READ_AT, ageMs: SWAP_ASSETS_FRESH_MS + 1 } });
    expect(await decimals('Bitcoin:BTC')).toEqual([undefined]);
  });
});
