import { parseDfxApiUrl, readDfxFiatSyncConfig } from '../../../src/sync/dfx/dfx-fiat-config';

const on = () => true;
const off = () => false;

describe('fiat balance sync configuration', () => {
  it('is off while the feature is off, whatever the variables say', () => {
    expect(readDfxFiatSyncConfig({ SYNC_DFX_API_URL: 'nonsense' }, 'prd', off)).toEqual({ enabled: false });
  });

  it('follows the feature switch of the environment file by default', () => {
    expect(readDfxFiatSyncConfig({}, 'prd')).toEqual({ enabled: false });
    expect(readDfxFiatSyncConfig({}, 'dev')).toEqual({ enabled: true, configured: false });
  });

  it('is on but not configured without SYNC_DFX_API_URL', () => {
    expect(readDfxFiatSyncConfig({ SYNC_DFX_API_URL: '  ' }, 'dev', on)).toEqual({ enabled: true, configured: false });
  });

  it('reads the URL, the intervals, and the batch', () => {
    expect(
      readDfxFiatSyncConfig(
        {
          SYNC_DFX_API_URL: 'https://api.example/',
          SYNC_DFX_FIAT_INTERVAL_SECONDS: '30',
          SYNC_DFX_FIAT_RATE_INTERVAL_SECONDS: '120',
          SYNC_DFX_FIAT_BATCH: '5',
        },
        'dev',
        on,
      ),
    ).toEqual({
      enabled: true,
      configured: true,
      apiUrl: new URL('https://api.example/'),
      balanceIntervalMs: 30_000,
      rateIntervalMs: 120_000,
      batch: 5,
      historyPageSize: 100,
      maxHistoryPages: 20,
    });
    const defaults = readDfxFiatSyncConfig({ SYNC_DFX_API_URL: 'https://api.example' }, 'dev', on);
    expect(defaults).toMatchObject({ balanceIntervalMs: 60_000, rateIntervalMs: 60_000, batch: 50 });
    expect(() =>
      readDfxFiatSyncConfig({ SYNC_DFX_API_URL: 'https://api.example', SYNC_DFX_FIAT_BATCH: '0' }, 'dev', on),
    ).toThrow('SYNC_DFX_FIAT_BATCH must be an integer between 1 and 1000');
  });

  it('accepts https everywhere and http only on loc, with a path prefix ending in a slash', () => {
    expect(parseDfxApiUrl('https://api.example/prefix', 'prd').toString()).toBe('https://api.example/prefix/');
    expect(parseDfxApiUrl('http://127.0.0.1:4000', 'loc').toString()).toBe('http://127.0.0.1:4000/');
    expect(() => parseDfxApiUrl('http://api.example', 'dev')).toThrow('SYNC_DFX_API_URL must be an https:// URL');
    expect(() => parseDfxApiUrl('ftp://api.example', 'loc')).toThrow('SYNC_DFX_API_URL must be an https:// URL');
  });

  it.each(['https://user:secret@api.example', 'https://api.example/?key=1', 'https://api.example/#x'])(
    'refuses %s without naming its value',
    (url) => {
      expect(() => parseDfxApiUrl(url, 'prd')).toThrow(
        'SYNC_DFX_API_URL must carry no credentials, query, or fragment',
      );
    },
  );

  it('refuses a value that is no URL', () => {
    expect(() => parseDfxApiUrl('api.example', 'prd')).toThrow('SYNC_DFX_API_URL must be a URL');
  });
});
