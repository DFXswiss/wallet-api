import { readSyncConfig } from '../../../src/sync/config';
import { dfxFiatModule } from '../../../src/sync/dfx/dfx-fiat.module';
import { FIAT_BALANCES_JOB, FIAT_RATES_JOB } from '../../../src/sync/dfx/dfx-fiat-jobs';
import type { SyncContext } from '../../../src/sync/sync-app';
import { MemoryLogger, RecordingDb } from '../support/fakes';

function context(env: Record<string, string>) {
  const log = new MemoryLogger();
  const trigger = jest.fn();
  const base = { ENVIRONMENT: 'loc', SYNC_DATABASE_URL: 'postgres://sync@127.0.0.1/none', ...env };
  const ctx = {
    env: base,
    config: readSyncConfig(base),
    db: Object.assign(new RecordingDb(), { transaction: jest.fn() }),
    metrics: {},
    log,
    trigger,
  } as unknown as SyncContext;
  return { ctx, log, trigger };
}

describe('fiat balance module of the sync service', () => {
  it('has no jobs and logs nothing while the feature is off', async () => {
    const { ctx, log } = context({ SYNC_DFX_API_URL: 'https://api.example' });
    const module = await dfxFiatModule({ enabled: () => false })(ctx);
    expect(module.jobs).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it('reads the switch of the environment by default: off in loc, which follows Production', async () => {
    const { ctx, log } = context({ SYNC_DFX_API_URL: 'https://api.example' });
    const module = await dfxFiatModule()(ctx);
    expect(module.jobs).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it('has no jobs and warns while the feature is on without the DFX API', async () => {
    const { ctx, log } = context({});
    const module = await dfxFiatModule({ enabled: () => true })(ctx);
    expect(module.jobs).toEqual([]);
    expect(log.entries).toEqual([
      { level: 'warn', message: 'fiat balance sync not configured: SYNC_DFX_API_URL is unset', fields: {} },
    ]);
  });

  it('runs the balance and the rate job while the feature is on, and triggers the balance job on a backlog', async () => {
    const { ctx, trigger } = context({ SYNC_DFX_API_URL: 'http://127.0.0.1:1', SYNC_DFX_FIAT_BATCH: '1' });
    const db = ctx.db as unknown as RecordingDb;
    // Two due accounts and a batch of one: the first fails at the unreachable DFX API, the second waits for the next run.
    const module = await dfxFiatModule({ enabled: () => true, fetch: async () => Promise.reject(new Error('down')) })(
      ctx,
    );
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([
      [FIAT_BALANCES_JOB, 60_000],
      [FIAT_RATES_JOB, 60_000],
    ]);
    const due = [
      { wallet_account_id: 'a', credential: 'x' },
      { wallet_account_id: 'b', credential: 'y' },
    ];
    jest
      .spyOn(db, 'query')
      .mockImplementation(async (sql: string) => (sql.includes('FROM "dfx_link" l') ? due : []) as never);
    await expect(module.jobs[0].run()).rejects.toThrow('fiat balances not synced (unreachable)');
    expect(trigger).toHaveBeenCalledWith(FIAT_BALANCES_JOB);
  });
});
