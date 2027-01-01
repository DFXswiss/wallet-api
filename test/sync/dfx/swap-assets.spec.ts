import { readSyncConfig } from '../../../src/sync/config';
import { dfxSwapModule } from '../../../src/sync/dfx/dfx-swap.module';
import {
  DFX_ASSETS_MAX_BYTES,
  DfxAssetClient,
  SWAP_ASSETS_INTERVAL_MS,
  SWAP_ASSETS_JOB,
  parseDfxAssets,
  swapAssetsJob,
} from '../../../src/sync/dfx/swap-assets';
import type { SyncContext } from '../../../src/sync/sync-app';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { MemoryLogger, RecordingDb } from '../support/fakes';

// An entry of the DFX API's public asset list, with fields the job does not read.
const entry = (more: Record<string, unknown> = {}) => ({
  id: 113,
  name: 'BTC',
  description: 'Bitcoin',
  type: 'Coin',
  category: 'Public',
  buyable: true,
  sellable: true,
  blockchain: 'Bitcoin',
  ...more,
});

const STORED = {
  dfxAssetId: 113,
  blockchain: 'Bitcoin',
  name: 'BTC',
  contractAddress: null,
  buyable: true,
  sellable: true,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe('DFX asset list', () => {
  it('reads the assets of the networks a swap can use and leaves out every other one, each asset once', () => {
    expect(
      parseDfxAssets([
        entry({ sellable: false }),
        entry(),
        entry({ id: 5, name: 'USDT', blockchain: 'Ethereum', chainId: '0xdac1', buyable: false }),
        entry({ id: 6, blockchain: 'Lightning', chainId: null }),
        entry({ id: 'not read', blockchain: 'Solana' }),
      ]),
    ).toEqual([
      STORED,
      { ...STORED, dfxAssetId: 5, name: 'USDT', blockchain: 'Ethereum', contractAddress: '0xdac1', buyable: false },
      { ...STORED, dfxAssetId: 6, blockchain: 'Lightning' },
    ]);
    expect(parseDfxAssets([])).toEqual([]);
  });

  it.each([
    ['no list', {}, 'no list'],
    ['an empty entry', [null], 'entry 0'],
    ['no id', [entry({ id: undefined })], 'entry 0'],
    ['an id below one', [entry({ id: 0 })], 'entry 0'],
    ['an id the column cannot hold', [entry({ id: 2_147_483_648 })], 'entry 0'],
    ['no blockchain', [entry(), entry({ blockchain: 7 })], 'entry 1'],
    ['an empty name', [entry({ name: '' })], 'entry 0'],
    ['a name that is too long', [entry({ name: 'x'.repeat(65) })], 'entry 0'],
    ['a contract that is no text', [entry({ chainId: 1 })], 'entry 0'],
    ['no buyable', [entry({ buyable: 'yes' })], 'entry 0'],
    ['no sellable', [entry({ sellable: undefined })], 'entry 0'],
  ])('refuses the whole answer with %s', (_case, body, reason) => {
    expect(() => parseDfxAssets(body)).toThrow(`DFX asset list malformed: ${reason}`);
  });

  it('asks the DFX API without a credential and without redirects', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = new DfxAssetClient(new URL('https://dev.api.dfx.swiss'), async (url, init) => {
      calls.push({ url, init });
      return json([entry()]);
    });
    await expect(client.assets()).resolves.toEqual([STORED]);
    expect(calls.map(({ url }) => url)).toEqual([
      'https://dev.api.dfx.swiss/v1/asset?blockchains=Bitcoin%2CLightning%2CSpark%2CEthereum',
    ]);
    expect(calls[0].init).toMatchObject({ method: 'GET', redirect: 'error' });
    expect(Object.keys(calls[0].init.headers as object)).toEqual(['accept', 'user-agent']);
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([
    ['another status', () => json({}, 503), 'DFX asset list answered 503'],
    ['no JSON', () => new Response('<html>'), 'DFX asset list malformed: no JSON'],
    ['a body over the limit', () => new Response('x'.repeat(DFX_ASSETS_MAX_BYTES + 1)), 'more than'],
  ])('fails on %s', async (_case, respond, message) => {
    const client = new DfxAssetClient(new URL('https://api.example'), async () => respond());
    await expect(client.assets()).rejects.toThrow(message);
  });

  it('uses the fetch of the process by default', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(json([]));
    try {
      await expect(new DfxAssetClient(new URL('https://api.example')).assets()).resolves.toEqual([]);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('stores nothing when the read fails', async () => {
    const save = jest.fn();
    const log = new MemoryLogger();
    const job = swapAssetsJob({ assets: async () => Promise.reject(new Error('down')) }, { save }, log);
    await expect(job.run()).rejects.toThrow('down');
    expect(save).not.toHaveBeenCalled();
    expect(log.entries).toEqual([]);
  });

  // The DFX API sends no event for its asset list (docs/sync-service.md, "Swap assets"): the read is the only way in.
  it('logs each change of the list the periodic read found, and nothing for a read that changes nothing', async () => {
    const log = new MemoryLogger();
    const save = jest
      .fn()
      .mockResolvedValueOnce({ removed: 0, written: 0 })
      .mockResolvedValueOnce({ removed: 1, written: 0 })
      .mockResolvedValueOnce({ removed: 0, written: 2 });
    const job = swapAssetsJob({ assets: async () => [STORED] }, { save }, log);
    await job.run();
    expect(log.entries).toEqual([]);
    await job.run();
    await job.run();
    expect(save).toHaveBeenCalledWith([STORED]);
    const message = 'swap asset list changed, found by the periodic read: the DFX API sends no event for it';
    expect(log.entries).toEqual([
      { level: 'info', message, fields: { removed: 1, written: 0 } },
      { level: 'info', message, fields: { removed: 0, written: 2 } },
    ]);
  });
});

describe('swap module of the sync service', () => {
  function context(env: Record<string, string>) {
    const log = new MemoryLogger();
    const base = { ENVIRONMENT: 'loc', SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1/none', ...env };
    const db = new RecordingDb();
    const transaction = jest.fn((work: (tx: RecordingDb) => unknown) => work(db));
    const ctx = {
      env: base,
      config: readSyncConfig(base),
      db: Object.assign(db, { transaction }),
      log,
    } as unknown as SyncContext;
    return { ctx, log, db, transaction };
  }

  const withFeature = <T>(dfxSwap: boolean, work: () => Promise<T> | T) =>
    withSwitchesAsync('loc', { walletFeatures: { dfxSwap }, walletFamilies: { evm: false } }, work);

  it('has no job and logs nothing while the feature is off, configured or not', async () => {
    for (const env of [{}, { SYNC_DFX_API_URL: 'http://dfx-api:1' }, { SYNC_DFX_API_URL: 'not a URL' }]) {
      const { ctx, log } = context(env as Record<string, string>);
      expect((await withFeature(false, () => dfxSwapModule()(ctx))).jobs).toEqual([]);
      expect(log.entries).toEqual([]);
    }
  });

  it('warns and has no job while the feature is on without the DFX API', async () => {
    const { ctx, log } = context({ SYNC_DFX_API_URL: ' ' });
    expect((await withFeature(true, () => dfxSwapModule()(ctx))).jobs).toEqual([]);
    expect(log.entries).toEqual([
      { level: 'warn', message: 'swap asset sync not configured: SYNC_DFX_API_URL is unset', fields: {} },
    ]);
  });

  it('reads and stores the list every five minutes while the feature is on, with the evm family off', async () => {
    const { ctx, log, db, transaction } = context({ SYNC_DFX_API_URL: 'http://dfx-api:1' });
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      return json([entry()]);
    };
    const { jobs } = await withFeature(true, () => dfxSwapModule({ fetch: fetchImpl })(ctx));
    expect(jobs.map((job) => [job.name, job.intervalMs])).toEqual([[SWAP_ASSETS_JOB, SWAP_ASSETS_INTERVAL_MS]]);
    expect(SWAP_ASSETS_INTERVAL_MS).toBe(300_000);
    await jobs[0].run();
    expect(urls).toEqual(['http://dfx-api:1/v1/asset?blockchains=Bitcoin%2CLightning%2CSpark%2CEthereum']);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(db.calls.map(({ params }) => params)).toEqual([[[113]], [JSON.stringify([STORED])], []]);
    expect(log.entries).toEqual([]);
  });

  it.each(['dev', 'stg', 'loc'])('warns and reads nothing from the production DFX API in %s', (environment) => {
    for (const url of ['https://api.dfx.swiss', 'https://API.dfx.swiss./']) {
      const { ctx, log } = context({ ENVIRONMENT: environment, SYNC_DFX_API_URL: url });
      expect(dfxSwapModule({ enabled: () => true })(ctx)).toEqual({ jobs: [] });
      expect(log.entries).toEqual([
        {
          level: 'warn',
          message: 'swap asset sync refused: SYNC_DFX_API_URL is the production DFX API outside prd',
          fields: {},
        },
      ]);
    }
  });

  it.each([
    ['prd', 'https://api.dfx.swiss'],
    ['stg', 'https://stg.api.dfx.swiss'],
    ['dev', 'https://dev.api.dfx.swiss'],
    ['loc', 'https://dev.api.dfx.swiss'],
  ])('reads the DFX API of its environment in %s', async (environment, url) => {
    const { ctx, log } = context({ ENVIRONMENT: environment, SYNC_DFX_API_URL: url });
    const { jobs } = await dfxSwapModule({ enabled: () => true })(ctx);
    expect(jobs.map((job) => job.name)).toEqual([SWAP_ASSETS_JOB]);
    expect(log.entries).toEqual([]);
  });

  it('takes only an address the DFX history takes as well', () => {
    const { ctx } = context({ SYNC_DFX_API_URL: 'http://api.example' });
    expect(() => dfxSwapModule({ enabled: () => true })(ctx)).toThrow('SYNC_DFX_API_URL');
  });
});
