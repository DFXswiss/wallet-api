import { GENESIS_HASHES } from '../../../src/sync/bitcoin/bitcoin-config';
import { bitcoinJobName, bitcoinModule } from '../../../src/sync/bitcoin/bitcoin-module';
import { parseHeader } from '../../../src/sync/bitcoin/chain-data';

/** The genesis block header of Bitcoin Core's regtest. */
const REGTEST_GENESIS_HEX =
  '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4adae5494dffff7f2002000000';
import { readSyncConfig } from '../../../src/sync/config';
import { SyncDatabase } from '../../../src/sync/database';
import { SyncMetrics } from '../../../src/sync/metrics';
import { ElectrumMock } from '../support/electrum-mock';
import { MemoryLogger } from '../support/fakes';

function context(env: Record<string, string>) {
  const triggered: string[] = [];
  const db = new SyncDatabase({
    query: jest.fn(async (sql: string) => ({ rows: sql.includes('count(*)') ? [{ count: '0' }] : [] })),
    connect: jest.fn(),
    end: jest.fn(async () => undefined),
  });
  return {
    triggered,
    value: {
      env,
      config: readSyncConfig({ ENVIRONMENT: 'loc', SYNC_DATABASE_URL: 'postgres://x@y/z', ...env }),
      db,
      metrics: new SyncMetrics(),
      log: new MemoryLogger(),
      trigger: (job: string) => triggered.push(job),
    },
  };
}

describe('bitcoinModule', () => {
  it('has no jobs without a configured blockchain', async () => {
    const module = await bitcoinModule()(context({}).value);
    expect(module.jobs).toEqual([]);
    await module.start?.();
    await module.stop?.();
  });

  it('builds the jobs of each blockchain and its Electrum connection', async () => {
    const mock = new ElectrumMock();
    // The genesis header of regtest, so the connection accepts the mock as a regtest server.
    expect(parseHeader(REGTEST_GENESIS_HEX).hash).toBe(GENESIS_HASHES.BitcoinRegtest);
    mock.handlers['blockchain.block.header'] = () => REGTEST_GENESIS_HEX;
    const port = await mock.listen();
    const { value, triggered } = context({
      SYNC_BITCOIN_BLOCKCHAINS: 'BitcoinRegtest',
      SYNC_BITCOINREGTEST_ELECTRUM_URL: `tcp://127.0.0.1:${port}`,
      SYNC_BITCOIN_TIP_INTERVAL_SECONDS: '2',
    });
    const module = await bitcoinModule({
      connector: (await import('../../../src/sync/bitcoin/electrum-client')).socketConnector,
      electrumOptions: { requestTimeoutMs: 500, pingIntervalMs: 10_000, minBackoffMs: 10, maxBackoffMs: 20 },
    })(value);
    try {
      expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
        ['bitcoin.BitcoinRegtest.tip', 2000],
        ['bitcoin.BitcoinRegtest.fees', 60000],
        ['bitcoin.BitcoinRegtest.addresses', 5000],
      ]);
      await module.start?.();
      // The connection is built with the sync as its handler: a new header triggers the tip job.
      const started = Date.now();
      while (!triggered.includes('bitcoin.BitcoinRegtest.tip') && Date.now() - started < 2000) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(triggered).toContain('bitcoin.BitcoinRegtest.tip');
      mock.notify('aa', 'bb');
      // Every job reaches its part of the sync over the one connection (this mock knows neither headers nor fees).
      await expect(module.jobs[0].run()).rejects.toThrow('unknown blockchain.block.headers');
      await expect(module.jobs[1].run()).rejects.toThrow('unknown blockchain.estimatefee');
      await expect(module.jobs[2].run()).resolves.toBeUndefined();
      expect(module.checks?.()).toEqual([
        { name: 'bitcoin.BitcoinRegtest.index', status: 'degraded', reason: 'index not reached yet' },
      ]);
    } finally {
      await module.stop?.();
      await mock.close();
    }
  });

  it('refuses public endpoints on prd', async () => {
    const { value } = context({
      SYNC_BITCOIN_BLOCKCHAINS: 'Bitcoin',
      SYNC_BITCOIN_ELECTRUM_URL: 'tcp://8.8.8.8:50001',
    });
    value.config = { ...value.config, environment: 'prd' };
    await expect(bitcoinModule()(value)).rejects.toThrow("is not one of DFX's own servers");
  });

  it('names the jobs', () => {
    expect(bitcoinJobName('Bitcoin', 'fees')).toBe('bitcoin.Bitcoin.fees');
  });
});
