import { allFamiliesOn } from './wallet-families.fixtures';
import { ConfigService } from '@nestjs/config';
import * as proxyService from '../src/proxy/proxy.service';
import { ProxyService } from '../src/proxy/proxy.service';
import { isValidEsploraPath } from '../src/proxy/proxy-config';

describe('proxy guards', () => {
  it('refuses traversal and absolute URLs in Esplora paths', () => {
    expect(isValidEsploraPath('../secret')).toBe(false);
    expect(isValidEsploraPath('tx/../secret')).toBe(false);
    expect(isValidEsploraPath('https://evil.invalid/tx')).toBe(false);
    expect(isValidEsploraPath('//evil.invalid/tx')).toBe(false);
    expect(isValidEsploraPath('tx/abc')).toBe(true);
  });

  it('has no EVM JSON-RPC passthrough (step 8)', () => {
    const service = new ProxyService(new ConfigService({}), { request: jest.fn() } as any, allFamiliesOn());
    expect('evmRpc' in service).toBe(false);
    expect('ethereumEthCall' in service).toBe(false);
    expect(Object.keys(proxyService)).not.toContain('EVM_ALLOWED_METHODS');
  });

  it('does not treat inherited property names as configured endpoints', async () => {
    const transport = {
      request: jest.fn(async () => ({ status: 200, headers: {}, body: Buffer.from('{"result":"0x1"}') })),
    };
    const config = new ConfigService({ ESPLORA_BASE_URLS: '{"btc":"https://esplora.example.com"}' });
    const service = new ProxyService(config, transport as any, allFamiliesOn());
    for (const key of ['toString', 'constructor', '__proto__']) {
      await expect(service.esploraGet(key, 'tx/abc')).rejects.toMatchObject({ status: 404 });
    }
    expect(transport.request).not.toHaveBeenCalled();
  });
});
