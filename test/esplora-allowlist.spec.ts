import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { WalletExceptionFilter } from '../src/common/wallet-exception.filter';
import { WalletFamilies } from '../src/config/wallet-families';
import { PUBLIC_ESPLORA_PATHS, isPublicEsploraPath } from '../src/proxy/proxy-config';
import { ProxyController } from '../src/proxy/proxy.controller';
import { ProxyService } from '../src/proxy/proxy.service';
import { isolatedConfig, walletCodeAsync } from './bitcoin-fixtures';
import { allFamiliesOff, allFamiliesOn } from './wallet-families.fixtures';

const BASE = 'https://esplora.example.com';

function proxy(families: WalletFamilies = allFamiliesOn()) {
  const transport = {
    request: jest.fn(async () => ({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      body: Buffer.from('105'),
    })),
  };
  const config = isolatedConfig({ ENVIRONMENT: 'stg', ESPLORA_BASE_URLS: JSON.stringify({ Bitcoin: BASE }) });
  return { service: new ProxyService(config, transport as any, families), transport };
}

describe('public Esplora allowlist', () => {
  it('lists exactly the wallet-independent paths', () => {
    expect([...PUBLIC_ESPLORA_PATHS].sort()).toEqual(['blocks/tip/hash', 'blocks/tip/height', 'fee-estimates']);
  });

  it.each([...PUBLIC_ESPLORA_PATHS])('forwards %s once, without a query', async (path) => {
    const { service, transport } = proxy();
    await expect(service.esploraPublicGet('Bitcoin', path)).resolves.toMatchObject({ status: 200 });
    expect(transport.request).toHaveBeenCalledTimes(1);
    expect(transport.request).toHaveBeenCalledWith(expect.objectContaining({ url: `${BASE}/${path}`, method: 'GET' }));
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
  ])('refuses %s with 403 before any request', async (path) => {
    const { service, transport } = proxy();
    expect(isPublicEsploraPath(path)).toBe(false);
    expect(await walletCodeAsync(() => service.esploraPublicGet('Bitcoin', path))).toEqual({
      status: 403,
      code: 'EsploraPathNotAllowed',
    });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('refuses a query on an allowlisted path and a malformed path with 400', async () => {
    const { service, transport } = proxy();
    for (const [path, query] of [
      ['fee-estimates', '?x=1'],
      ['blocks/tip/height', '?'],
      ['../secret', ''],
      ['//evil.invalid/tx', ''],
      ['fee-estimates', '?a=..'],
    ]) {
      expect(await walletCodeAsync(() => service.esploraPublicGet('Bitcoin', path, query))).toEqual({
        status: 400,
        code: 'EsploraPathInvalid',
      });
    }
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('answers the family and upstream checks first', async () => {
    const off = proxy(allFamiliesOff());
    expect(await walletCodeAsync(() => off.service.esploraPublicGet('Bitcoin', 'address/x'))).toEqual({
      status: 403,
      code: 'WalletFamilyDisabled',
    });
    const { service, transport } = proxy();
    expect(await walletCodeAsync(() => service.esploraPublicGet('Litecoin', 'address/x'))).toEqual({
      status: 404,
      code: 'EsploraNotConfigured',
    });
    expect(transport.request).not.toHaveBeenCalled();
  });

  it('leaves the wallet routes their own Esplora reads', async () => {
    const { service, transport } = proxy();
    await expect(service.esploraGet('Bitcoin', 'address/x/utxo')).resolves.toMatchObject({ status: 200 });
    expect(transport.request).toHaveBeenCalledTimes(1);
  });
});

describe('GET /v1/wallet/esplora/:blockchain/*', () => {
  let app: INestApplication;
  const context = proxy();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProxyController],
      providers: [{ provide: ProxyService, useValue: context.service }],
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
    return { status: response.status, text: await response.text() };
  }

  it('answers an allowlisted path without a session', async () => {
    await expect(get('Bitcoin/blocks/tip/height')).resolves.toEqual({ status: 200, text: '105' });
    await expect(get('Bitcoin/fee-estimates/')).resolves.toEqual({ status: 200, text: '105' });
  });

  it('answers 403 EsploraPathNotAllowed in the wallet error format for any other path', async () => {
    const calls = context.transport.request.mock.calls.length;
    const response = await get('Bitcoin/address/bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4/utxo');
    expect(response.status).toBe(403);
    expect(JSON.parse(response.text)).toEqual({
      statusCode: 403,
      code: 'EsploraPathNotAllowed',
      message: 'EsploraPathNotAllowed',
    });
    await expect(get('Bitcoin/blocks/tip/height?cachebust=1')).resolves.toMatchObject({ status: 400 });
    expect(context.transport.request.mock.calls.length).toBe(calls);
  });
});
