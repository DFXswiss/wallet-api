import { parseX25519PublicKey, sealCredential } from '../../../src/dfx-history/credential-seal';
import { readSyncConfig } from '../../../src/sync/config';
import { CredentialBox } from '../../../src/sync/dfx/credential-box';
import { dfxFiatModule } from '../../../src/sync/dfx/dfx-fiat.module';
import { FIAT_BALANCES_JOB } from '../../../src/sync/dfx/dfx-fiat-jobs';
import type { SyncContext } from '../../../src/sync/sync-app';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { CREDENTIAL, testKeys } from './fixtures';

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

  it('reads the switch of the environment by default (set by the test)', async () => {
    const { ctx, log } = context({ SYNC_DFX_API_URL: 'https://api.example' });
    const module = await withSwitchesAsync('loc', { walletFeatures: { fiatBalances: false } }, () =>
      dfxFiatModule()(ctx),
    );
    expect(module.jobs).toEqual([]);
    expect(log.entries).toEqual([]);
  });

  it('has no jobs and warns while the feature is on without the DFX API', async () => {
    const { ctx, log } = context({});
    const module = await dfxFiatModule({ enabled: () => true })(ctx);
    expect(module.jobs).toEqual([]);
    expect(log.entries).toEqual([
      {
        level: 'warn',
        message: 'fiat balance sync not configured: SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY are unset',
        fields: {},
      },
    ]);
  });

  it('runs only the balance job while the feature is on, and triggers it on a backlog', async () => {
    const keys = testKeys();
    const { ctx, trigger } = context({
      SYNC_DFX_API_URL: 'http://dfx-api:1',
      SYNC_DFX_CREDENTIAL_KEY: keys.privateKey,
      SYNC_DFX_FIAT_BATCH: '1',
    });
    const db = ctx.db as unknown as RecordingDb;
    // Two due accounts and a batch of one: the first fails at the unreachable DFX API, the second waits for the next run.
    const module = await dfxFiatModule({ enabled: () => true, fetch: async () => Promise.reject(new Error('down')) })(
      ctx,
    );
    // `dfx.fiat-rates` is scheduled by the portfolio module (src/sync/portfolio/portfolio.module.ts), not here.
    expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[FIAT_BALANCES_JOB, 60_000]]);
    const keyId = CredentialBox.fromEncoded(keys.privateKey, 'KEY').keyId;
    const recipient = parseX25519PublicKey(keys.publicKey, 'KEY');
    const due = ['a', 'b'].map((account) => ({
      wallet_account_id: account,
      credential: sealCredential(CREDENTIAL, account, recipient),
      key_id: keyId,
    }));
    jest
      .spyOn(db, 'query')
      .mockImplementation(async (sql: string) => (sql.includes('FROM "dfx_link" l') ? due : []) as never);
    await expect(module.jobs[0].run()).rejects.toThrow('fiat balances not synced (unreachable)');
    expect(trigger).toHaveBeenCalledWith(FIAT_BALANCES_JOB);
  });
});
