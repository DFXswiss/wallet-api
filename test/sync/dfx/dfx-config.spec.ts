import { WALLET_ENVIRONMENTS } from '../../../src/config/environment';
import { parseDfxApiUrl, readDfxSyncConfig } from '../../../src/sync/dfx/dfx-config';
import { withSwitches } from '../../environment-switches.fixtures';
import { testKeys } from './fixtures';

const KEY = testKeys().privateKey;
const on = () => true;

describe('DFX history sync configuration', () => {
  it('is off while the feature is off, whatever the variables say', () => {
    expect(readDfxSyncConfig({ SYNC_DFX_API_URL: 'nope' }, 'prd', () => false)).toEqual({ enabled: false });
  });

  // By default it reads the switch dfxHistory of the environment file; the test sets it itself (CONTRIBUTING.md,
  // "Switch changes").
  it.each(WALLET_ENVIRONMENTS)('reads the switch dfxHistory of %s by default', (environment) => {
    withSwitches(environment, { walletFeatures: { dfxHistory: false } }, () => {
      expect(readDfxSyncConfig({}, environment)).toEqual({ enabled: false });
    });
    withSwitches(environment, { walletFeatures: { dfxHistory: true } }, () => {
      expect(readDfxSyncConfig({}, environment)).toEqual({ enabled: true, link: null });
    });
  });

  it('runs without the link job when neither variable is set', () => {
    expect(readDfxSyncConfig({ SYNC_DFX_API_URL: ' ', SYNC_DFX_CREDENTIAL_KEY: '' }, 'loc', on)).toEqual({
      enabled: true,
      link: null,
    });
  });

  it('reads the API origin and the key', () => {
    const config = readDfxSyncConfig(
      { SYNC_DFX_API_URL: 'https://dev.api.dfx.swiss/', SYNC_DFX_CREDENTIAL_KEY: ` ${KEY} ` },
      'dev',
      on,
    );
    expect(config.enabled && config.link?.apiUrl.origin).toBe('https://dev.api.dfx.swiss');
    expect(config.enabled && config.link?.box.keyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it.each([[{ SYNC_DFX_API_URL: 'https://api.dfx.swiss' }], [{ SYNC_DFX_CREDENTIAL_KEY: KEY }]])(
    'stops the start when one variable is set without the other',
    (env) => {
      expect(() => readDfxSyncConfig(env, 'dev', on)).toThrow(
        'SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY must be set together',
      );
    },
  );

  it('stops the start on a malformed key, naming the variable only', () => {
    expect(() =>
      readDfxSyncConfig({ SYNC_DFX_API_URL: 'https://api.dfx.swiss', SYNC_DFX_CREDENTIAL_KEY: 'secret' }, 'prd', on),
    ).toThrow('SYNC_DFX_CREDENTIAL_KEY must be a 32-byte X25519 private key in base64url');
  });

  it.each([
    ['https://api.dfx.swiss', 'prd'],
    ['http://10.0.0.5:3000', 'dev'],
    ['http://dfx-api:3000', 'loc'],
  ] as const)('accepts %s in %s', (url, environment) => {
    expect(parseDfxApiUrl(url, environment).origin).toBe(url);
  });

  it.each([
    ['not a url', 'dev'],
    ['http://api.dfx.swiss', 'dev'],
    ['http://10.0.0.5:3000', 'prd'],
    ['https://user:pw@api.dfx.swiss', 'dev'],
    ['https://api.dfx.swiss/v1', 'dev'],
    ['ftp://api.dfx.swiss', 'dev'],
    ['https://api.dfx.swiss?x=1', 'dev'],
  ] as const)('refuses %s in %s', (url, environment) => {
    expect(() => parseDfxApiUrl(url, environment)).toThrow('SYNC_DFX_API_URL must be an https origin');
  });
});
