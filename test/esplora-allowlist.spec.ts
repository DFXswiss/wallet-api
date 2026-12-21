import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { ChainStore } from '../src/bitcoin/chain/chain.store';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { PUBLIC_ESPLORA_PATHS, isPublicEsploraPath } from '../src/proxy/proxy-config';
import { ProxyController } from '../src/proxy/proxy.controller';
import { isolatedConfig, walletCodeAsync } from './bitcoin-fixtures';
import { allFamiliesOff, allFamiliesOn } from './wallet-families.fixtures';
import { WalletNetworks } from '../src/config/wallet-networks';
import { allNetworksOn } from './wallet-networks.fixtures';

const TIP_SYNCED_AT = new Date('2026-12-02T10:00:05Z');
const FEES_SYNCED_AT = new Date('2026-12-02T09:59:30Z');

// The public Esplora paths are answered from the database (step 3 of docs/sync-migration-plan.md); this store stands
// in for it. Nothing is forwarded any more.
function chain(families: WalletFamilies = allFamiliesOn()) {
  const store = {
    tip: jest.fn(async () => ({ height: 105, hash: 'ab'.repeat(32), nodeHeight: 105, syncedAt: TIP_SYNCED_AT })),
    fees: jest.fn(async () => ({ estimates: { '1': 4.5, '6': 2 }, syncedAt: FEES_SYNCED_AT })),
  };
  const config = isolatedConfig({ ENVIRONMENT: 'stg' });
  return { service: new ChainService(config, store as unknown as ChainStore, families), store };
}

describe('public Esplora allowlist', () => {
  it('lists exactly the wallet-independent paths', () => {
    expect([...PUBLIC_ESPLORA_PATHS].sort()).toEqual(['blocks/tip/hash', 'blocks/tip/height', 'fee-estimates']);
  });

  it('answers the three paths from the database', async () => {
    const { service } = chain();
    await expect(service.esplora('Bitcoin', 'blocks/tip/height')).resolves.toEqual({
      contentType: 'text/plain',
      body: '105',
      syncedAt: TIP_SYNCED_AT,
    });
    await expect(service.esplora('Bitcoin', 'blocks/tip/hash')).resolves.toEqual({
      contentType: 'text/plain',
      body: 'ab'.repeat(32),
      syncedAt: TIP_SYNCED_AT,
    });
    await expect(service.esplora('Bitcoin', 'fee-estimates')).resolves.toEqual({
      contentType: 'application/json',
      body: '{"1":4.5,"6":2}',
      syncedAt: FEES_SYNCED_AT,
    });
  });

  it.each([
    'address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4',
    'address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4/txs',
    `tx/${'a'.repeat(64)}`,
    `tx/${'a'.repeat(64)}/hex`,
    'blocks/tip',
    'blocks/tip/height/extra',
    'Fee-estimates',
    'fee-estimates/',
    'mempool/recent',
    'v1/fees/recommended',
    'blocks/tip/%68eight',
  ])('refuses %s with 403 before reading anything', async (path) => {
    const { service, store } = chain();
    expect(isPublicEsploraPath(path)).toBe(false);
    expect(await walletCodeAsync(() => service.esplora('Bitcoin', path))).toEqual({
      status: 403,
      code: 'EsploraPathNotAllowed',
    });
    expect(store.tip).not.toHaveBeenCalled();
  });

  it('refuses a query on an allowlisted path and a malformed path with 400', async () => {
    const { service, store } = chain();
    for (const [path, query] of [
      ['fee-estimates', '?x=1'],
      ['blocks/tip/height', '?'],
      ['../secret', ''],
      ['//evil.invalid/tx', ''],
      ['fee-estimates', '?a=..'],
    ]) {
      expect(await walletCodeAsync(() => service.esplora('Bitcoin', path, query))).toEqual({
        status: 400,
        code: 'EsploraPathInvalid',
      });
    }
    expect(store.fees).not.toHaveBeenCalled();
  });

  it('answers the family and blockchain checks first', async () => {
    const off = chain(allFamiliesOff());
    expect(await walletCodeAsync(() => off.service.esplora('Bitcoin', 'address/x'))).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
    const { service } = chain();
    expect(await walletCodeAsync(() => service.esplora('Litecoin', 'address/x'))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
  });
});

describe('GET /v1/wallet/esplora/:blockchain/*', () => {
  let app: INestApplication;
  const context = chain();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProxyController],
      providers: [
        { provide: ChainService, useValue: context.service },
        { provide: WalletFamilies, useValue: allFamiliesOn() },
        { provide: WalletNetworks, useValue: allNetworksOn() },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new WalletExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app?.close();
  });

  async function get(path: string) {
    const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    const response = await fetch(`${baseUrl}/v1/wallet/esplora/${path}`);
    return {
      status: response.status,
      type: response.headers.get('content-type'),
      cache: response.headers.get('cache-control'),
      modified: response.headers.get('last-modified'),
      text: await response.text(),
    };
  }

  it('answers an allowlisted path without a session, in Esplora format, with the age of the row', async () => {
    await expect(get('Bitcoin/blocks/tip/height')).resolves.toMatchObject({
      status: 200,
      text: '105',
      cache: 'no-cache',
      modified: 'Wed, 02 Dec 2026 10:00:05 GMT',
    });
    const fees = await get('Bitcoin/fee-estimates/');
    expect(fees).toMatchObject({ status: 200, text: '{"1":4.5,"6":2}', modified: 'Wed, 02 Dec 2026 09:59:30 GMT' });
    expect(fees.type).toContain('application/json');
  });

  it('answers 403 EsploraPathNotAllowed in the wallet error format for any other path', async () => {
    const response = await get('Bitcoin/address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4/utxo');
    expect(response.status).toBe(403);
    expect(JSON.parse(response.text)).toEqual({
      statusCode: 403,
      code: 'EsploraPathNotAllowed',
      message: 'EsploraPathNotAllowed',
    });
    await expect(get('Bitcoin/blocks/tip/height?cachebust=1')).resolves.toMatchObject({ status: 400 });
  });
});
