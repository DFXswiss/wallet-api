import { WALLET_ENVIRONMENTS } from '../../../src/config/environment';
import { readDfxFiatSyncConfig } from '../../../src/sync/dfx/dfx-fiat-config';
import { withSwitches } from '../../environment-switches.fixtures';
import { testKeys } from './fixtures';

const on = () => true;
const off = () => false;
const KEY = testKeys().privateKey;

describe('fiat balance sync configuration', () => {
  it('is off while the feature is off, whatever the variables say', () => {
    expect(readDfxFiatSyncConfig({ SYNC_DFX_API_URL: 'nonsense' }, 'prd', off)).toEqual({ enabled: false });
  });

  // The test sets the switches itself (CONTRIBUTING.md, "Switch changes").
  it.each([
    [true, true, { enabled: true, configured: false }],
    [true, false, { enabled: false }],
    [false, true, { enabled: false }],
    [false, false, { enabled: false }],
  ])(
    'follows the switches of the environment file by default: fiatBalances %s, dfxHistory %s',
    (fiatBalances, dfxHistory, expected) => {
      for (const environment of WALLET_ENVIRONMENTS) {
        withSwitches(environment, { walletFeatures: { fiatBalances, dfxHistory } }, () => {
          expect(readDfxFiatSyncConfig({}, environment)).toEqual(expected);
        });
      }
    },
  );

  it('is on but not configured without SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY', () => {
    expect(readDfxFiatSyncConfig({ SYNC_DFX_API_URL: '  ' }, 'dev', on)).toEqual({ enabled: true, configured: false });
  });

  it('needs both variables of the DFX link job, with its rules', () => {
    expect(() => readDfxFiatSyncConfig({ SYNC_DFX_API_URL: 'https://api.example' }, 'dev', on)).toThrow(
      'SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY must be set together',
    );
    expect(() =>
      readDfxFiatSyncConfig({ SYNC_DFX_API_URL: 'http://api.example', SYNC_DFX_CREDENTIAL_KEY: KEY }, 'dev', on),
    ).toThrow('SYNC_DFX_API_URL must be an https origin');
  });

  it('reads the URL, the key, the interval, and the batch', () => {
    const config = readDfxFiatSyncConfig(
      {
        SYNC_DFX_API_URL: 'https://api.example',
        SYNC_DFX_CREDENTIAL_KEY: KEY,
        SYNC_DFX_FIAT_INTERVAL_SECONDS: '30',
        SYNC_DFX_FIAT_BATCH: '5',
      },
      'dev',
      on,
    );
    expect(config).toMatchObject({
      enabled: true,
      configured: true,
      apiUrl: new URL('https://api.example'),
      balanceIntervalMs: 30_000,
      batch: 5,
      historyPageSize: 100,
      maxHistoryPages: 20,
    });
    expect(config.enabled && config.configured && config.box.keyId).toMatch(/^[0-9a-f]{16}$/);
    const defaults = readDfxFiatSyncConfig(
      { SYNC_DFX_API_URL: 'https://api.example', SYNC_DFX_CREDENTIAL_KEY: KEY },
      'dev',
      on,
    );
    expect(defaults).toMatchObject({ balanceIntervalMs: 60_000, batch: 50 });
    expect(() =>
      readDfxFiatSyncConfig(
        { SYNC_DFX_API_URL: 'https://api.example', SYNC_DFX_CREDENTIAL_KEY: KEY, SYNC_DFX_FIAT_BATCH: '0' },
        'dev',
        on,
      ),
    ).toThrow('SYNC_DFX_FIAT_BATCH must be an integer between 1 and 1000');
    // The interval stays well below the age at which the route calls a balance stale (five minutes).
    expect(() =>
      readDfxFiatSyncConfig(
        {
          SYNC_DFX_API_URL: 'https://api.example',
          SYNC_DFX_CREDENTIAL_KEY: KEY,
          SYNC_DFX_FIAT_INTERVAL_SECONDS: '151',
        },
        'dev',
        on,
      ),
    ).toThrow('SYNC_DFX_FIAT_INTERVAL_SECONDS must be an integer between 10 and 150');
  });
});
