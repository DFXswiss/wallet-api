import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isValidEsploraPath } from '../src/proxy/proxy-config';

describe('proxy guards', () => {
  it('refuses traversal and absolute URLs in Esplora paths', () => {
    expect(isValidEsploraPath('../secret')).toBe(false);
    expect(isValidEsploraPath('tx/../secret')).toBe(false);
    expect(isValidEsploraPath('https://evil.invalid/tx')).toBe(false);
    expect(isValidEsploraPath('//evil.invalid/tx')).toBe(false);
    expect(isValidEsploraPath('tx/abc')).toBe(true);
  });

  it('has no forwarding service: no EVM passthrough (step 8), no Esplora forwarding (step 3)', () => {
    expect(existsSync(resolve(__dirname, '../src/proxy/proxy.service.ts'))).toBe(false);
    expect(existsSync(resolve(__dirname, '../src/proxy/esplora-regtest.ts'))).toBe(false);
  });
});
