import type { SparkSdkLoader } from '../../../src/sync/spark/sdk-port';
import { SPARK_PURGE_INTERVAL_MS, sparkModule } from '../../../src/sync/spark/spark-module';
import type { SyncContext } from '../../../src/sync/sync-app';
import { SyncMetrics } from '../../../src/sync/metrics';
import { MemoryLogger, RecordingDb } from '../support/fakes';

function context(db = new RecordingDb()): SyncContext {
  return {
    env: { SPARK_BREEZ_API_KEY: 'k', SPARK_STORAGE: '/var/lib/spark' },
    config: {
      environment: 'stg',
      databaseUrl: 'postgres://x',
      health: { host: '127.0.0.1', port: 0 },
      staleAfterMs: 120000,
    },
    db: db as unknown as SyncContext['db'],
    metrics: new SyncMetrics(),
    log: new MemoryLogger(),
    trigger: () => undefined,
  };
}

describe('Spark module of the sync service', () => {
  it('has no jobs and never loads the SDK while the spark family is off (every environment today)', async () => {
    const loader = { load: jest.fn() };
    const module = await sparkModule({ loader: loader as unknown as SparkSdkLoader })(context());
    expect(module.jobs).toEqual([]);
    expect(module.stop).toBeUndefined();
    expect(loader.load).not.toHaveBeenCalled();
    // The default module reads the real environment configuration, where spark is off.
    expect((await sparkModule()(context())).jobs).toEqual([]);
  });

  it('runs sessions, sync, requests and purge once the family is on', async () => {
    const db = new RecordingDb(() => []);
    const loader = { load: jest.fn() };
    const module = await sparkModule({ loader: loader as unknown as SparkSdkLoader, sparkEnabled: () => true })(
      context(db),
    );
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      ['spark.sessions', 5000],
      ['spark.sync', 30000],
      ['spark.requests', 2000],
      ['spark.purge', SPARK_PURGE_INTERVAL_MS],
    ]);
    for (const job of module.jobs) {
      await job.run();
    }
    const statements = db.calls.map((call) => call.sql.replace(/\s+/g, ' ').slice(0, 60));
    expect(statements).toEqual([
      expect.stringContaining('SELECT "wallet_account_id", "identity_public_key"'),
      expect.stringContaining('UPDATE "spark_sign_request" SET "status" = \'expired\''),
      expect.stringContaining('UPDATE "spark_send_request" SET "status" = \'expired\''),
      expect.stringContaining('UPDATE "spark_send_request" SET "status" = \'failed\''),
      expect.stringContaining('UPDATE "spark_receive_request" SET "status" = \'failed\''),
      expect.stringContaining('SELECT "id", "wallet_account_id", "method"'),
      expect.stringContaining('SELECT "id", "wallet_account_id", "destination"'),
      expect.stringContaining('DELETE FROM "spark_sign_request"'),
    ]);
    await module.stop?.();
    expect(loader.load).not.toHaveBeenCalled();
  });
});
