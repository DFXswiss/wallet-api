import type { StoredFiatMovement } from '../../../src/fiat/fiat-history';
import { DfxHttpError } from '../../../src/sync/dfx/dfx-client';
import {
  IDLE_SYNC_MS,
  LINK_JOB,
  MATCH_BATCH,
  MATCH_JOB,
  OPEN_SYNC_MS,
  OPEN_WINDOW_MS,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  REVOKE_GIVE_UP_MS,
  dfxModule,
  failureCode,
  linkJob,
  matchJob,
  retryAt,
} from '../../../src/sync/dfx/dfx-module';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import type { DueLink } from '../../../src/sync/dfx/dfx-store';
import type { ChainTx, MatchedEntry } from '../../../src/sync/dfx/history-matcher';
import type { SyncContext } from '../../../src/sync/sync-app';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { MemoryLogger, RecordingDb } from '../support/fakes';
import { CREDENTIAL, DFX_ANSWER, OTHER_ADDRESS, OWN_ADDRESS, TXID, chainTx, dfxRow, testKeys } from './fixtures';

const NOW = Date.parse('2026-12-08T10:00:00.000Z');

const link = (account: string, fields: Partial<DueLink> = {}): DueLink => ({
  walletAccountId: account,
  credential: Buffer.from(account),
  keyId: 'key',
  failures: 0,
  updatedAt: new Date(NOW - 1000),
  ...fields,
});

function fakes(options: { revocations?: DueLink[]; links?: DueLink[] } = {}) {
  const calls: unknown[][] = [];
  const links = {
    dueRevocations: jest.fn(async () => options.revocations ?? []),
    dueLinks: jest.fn(async () => options.links ?? []),
    end: jest.fn(async (...args: unknown[]) => {
      calls.push(['end', ...args]);
      return true;
    }),
    defer: jest.fn(async (...args: unknown[]) => {
      calls.push(['defer', ...args]);
    }),
    saveHistory: jest.fn(async (...args: unknown[]) => {
      calls.push(['save', ...args]);
      return true;
    }),
  };
  const client = {
    history: jest.fn(async (_credential: string): Promise<{ body: unknown } | undefined> => ({ body: DFX_ANSWER })),
    revoke: jest.fn(async (_credential: string) => undefined),
  };
  const box = {
    keyId: 'key',
    open: jest.fn((sealed: Buffer, account: string) => (sealed.toString() === account ? CREDENTIAL : undefined)),
  };
  const trigger = jest.fn();
  const log = new MemoryLogger();
  const job = linkJob(links, client, box, trigger, log, () => NOW);
  return { calls, links, client, box, trigger, log, job };
}

describe('DFX link job', () => {
  it('revokes an unlinked credential at the DFX API, then deletes it', async () => {
    const { calls, client, trigger, job } = fakes({ revocations: [link('a')] });
    expect(job.name).toBe(LINK_JOB);
    await job.run();
    expect(client.revoke).toHaveBeenCalledWith(CREDENTIAL);
    expect(calls).toEqual([['end', link('a'), 'revoking', 'revoked', null]]);
    expect(trigger).toHaveBeenCalledWith(MATCH_JOB);
  });

  it('deletes a credential it cannot open without asking the DFX API, and says so in the link', async () => {
    const { calls, client, job } = fakes({
      revocations: [link('a', { credential: Buffer.from('x') }), link('b', { keyId: 'other' })],
    });
    await job.run();
    expect(client.revoke).not.toHaveBeenCalled();
    expect(calls).toEqual([
      ['end', expect.anything(), 'revoking', 'revoked', 'credential-unreadable'],
      ['end', expect.anything(), 'revoking', 'revoked', 'credential-unreadable'],
    ]);
  });

  it('tries a failed revocation again later, and deletes the credential after a day', async () => {
    const recent = link('a', { failures: 2 });
    const old = link('b', { updatedAt: new Date(NOW - REVOKE_GIVE_UP_MS) });
    const { calls, client, log, job } = fakes({ revocations: [recent, old] });
    client.revoke.mockRejectedValue(new DfxHttpError(502));
    await expect(job.run()).rejects.toThrow('DFX API failed every link of the run (2)');
    expect(calls).toEqual([
      ['defer', recent, 'revoking', 'http-502', new Date(NOW + 4 * RETRY_MIN_MS)],
      ['end', old, 'revoking', 'revoked', 'revoke-failed'],
    ]);
    expect(log.messages('warn')).toEqual(['DFX credential not revoked at the DFX API, deleted']);
  });

  it('stores the history of a due link; an unassigned deposit keeps the idle schedule', async () => {
    const { calls, client, log, trigger, job } = fakes({ links: [link('a')] });
    await job.run();
    expect(client.history).toHaveBeenCalledWith(CREDENTIAL);
    // DFX_ANSWER holds completed transactions and an unassigned deposit: nothing is about to change
    expect(calls).toEqual([['save', link('a'), expect.any(Array), new Date(NOW + IDLE_SYNC_MS)]]);
    expect((calls[0][2] as DfxRow[]).map((row) => row.uid)).toEqual(['T3', 'T1A2B3C4D5']);
    expect(log.messages('warn')).toEqual(['DFX history entries of unknown types left out']);
    expect(trigger).toHaveBeenCalledWith(MATCH_JOB);
  });

  it.each([
    ['a business transaction of the last day is open', 'KycRequired', NOW - 1000, OPEN_SYNC_MS],
    ['a payment is awaited since just now', 'WaitingForPayment', NOW, OPEN_SYNC_MS],
    ['the open business transaction is older than a day', 'KycRequired', NOW - OPEN_WINDOW_MS, IDLE_SYNC_MS],
    ['the recent business transaction is final', 'Failed', NOW - 1000, IDLE_SYNC_MS],
  ])('syncs the link again by its schedule when %s', async (_case, state, created, delay) => {
    const { links, client, job } = fakes({ links: [link('a')] });
    const entry = { uid: 'B1', type: 'Buy', state, date: new Date(created).toISOString() };
    client.history.mockResolvedValue({ body: { transactions: [entry], unassigned: [] } });
    await job.run();
    expect(links.saveHistory.mock.calls[0][2]).toEqual(new Date(NOW + delay));
  });

  it('syncs a link without open business transactions every few minutes', async () => {
    const { client, log, trigger, links, job } = fakes({ links: [link('a')] });
    client.history.mockResolvedValue({ body: { transactions: [], unassigned: [] } });
    links.saveHistory.mockResolvedValue(false);
    await job.run();
    expect(links.saveHistory.mock.calls).toEqual([[link('a'), [], new Date(NOW + IDLE_SYNC_MS)]]);
    expect(log.messages('warn')).toEqual([]);
    // the link changed meanwhile: nothing was stored, nothing to match
    expect(trigger).not.toHaveBeenCalled();
  });

  it('ends a link whose credential the DFX API refused or that does not open', async () => {
    const refused = link('a');
    const unreadable = link('b', { keyId: 'other' });
    const { calls, client, job } = fakes({ links: [refused, unreadable] });
    client.history.mockResolvedValue(undefined);
    await job.run();
    expect(calls).toEqual([
      ['end', refused, 'active', 'refused', 'credential-refused'],
      ['end', unreadable, 'active', 'refused', 'credential-unreadable'],
    ]);
    expect(client.history).toHaveBeenCalledTimes(1);
  });

  it('defers a link whose sync failed and fails the run only when every link failed', async () => {
    const { calls, client, job } = fakes({ links: [link('a'), link('b', { failures: 30 })] });
    client.history.mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockResolvedValueOnce({ body: { x: 1 } });
    await expect(job.run()).rejects.toThrow('DFX API failed every link of the run (2)');
    expect(calls).toEqual([
      ['defer', link('a'), 'active', 'unreachable', new Date(NOW + RETRY_MIN_MS)],
      ['defer', link('b', { failures: 30 }), 'active', 'malformed', new Date(NOW + RETRY_MAX_MS)],
    ]);

    const partly = fakes({ links: [link('a'), link('b')] });
    partly.client.history.mockRejectedValueOnce(new DfxHttpError(500));
    await expect(partly.job.run()).resolves.toBeUndefined();
  });

  it('matches nothing again when every link changed before its write', async () => {
    const old = link('b', { updatedAt: new Date(NOW - REVOKE_GIVE_UP_MS) });
    const { links, client, trigger, job } = fakes({
      revocations: [link('a'), old],
      links: [link('c'), link('d', { keyId: 'other' })],
    });
    links.end.mockResolvedValue(false);
    client.revoke.mockImplementation(async (credential: string) => {
      if (client.revoke.mock.calls.length > 1) {
        throw new Error(`refused ${credential.length}`);
      }
    });
    client.history.mockResolvedValue(undefined);
    await job.run();
    expect(links.end.mock.calls.map(([due, , , error]) => [(due as DueLink).walletAccountId, error])).toEqual([
      ['a', null],
      ['b', 'revoke-failed'],
      ['c', 'credential-refused'],
      ['d', 'credential-unreadable'],
    ]);
    expect(trigger).not.toHaveBeenCalled();
  });

  it('does nothing without due links', async () => {
    const { trigger, job } = fakes();
    await expect(job.run()).resolves.toBeUndefined();
    expect(trigger).not.toHaveBeenCalled();
  });

  it('codes failures without their text', () => {
    expect(failureCode(new DfxHttpError(429))).toBe('http-429');
    expect(failureCode(new Error('DFX history answer malformed: body'))).toBe('malformed');
    expect(failureCode(new Error('secret text'))).toBe('unreachable');
    expect(failureCode('thrown text')).toBe('unreachable');
    expect(retryAt(0, 0).getTime()).toBe(RETRY_MIN_MS);
    expect(retryAt(100, 0).getTime()).toBe(RETRY_MAX_MS);
  });

  it('uses the clock by default', () => {
    const { links, client, box, trigger, log } = fakes();
    expect(linkJob(links, client, box, trigger, log).name).toBe(LINK_JOB);
  });
});

describe('history matching job', () => {
  it('rematches every due account with the matcher', async () => {
    const results: { entries: MatchedEntry[]; fingerprint: string }[] = [];
    const matches = {
      dueAccounts: jest.fn(async () => ['a', 'b']),
      rematch: jest.fn(
        async (
          _account: string,
          match: (
            chain: ChainTx[],
            dfx: DfxRow[],
            fiat: StoredFiatMovement[],
            addresses: string[],
          ) => { entries: MatchedEntry[]; fingerprint: string },
        ) => {
          // the account's addresses decide which DFX rows are its own: only the buy paid out to OWN_ADDRESS
          const rows = [
            dfxRow({ uid: 'MINE', kind: 'buy', state: 'Completed', inputAddress: null, outputAddress: OWN_ADDRESS }),
            dfxRow({ uid: 'OTHER', kind: 'buy', state: 'Completed', inputAddress: null, outputAddress: OTHER_ADDRESS }),
          ];
          results.push(match([chainTx({ txId: TXID(1), received: 1n })], rows, [], [OWN_ADDRESS]));
          return true;
        },
      ),
    };
    const trigger = jest.fn();
    const job = matchJob(matches, new MemoryLogger(), trigger);
    expect(job.name).toBe(MATCH_JOB);
    await job.run();
    // one more than a batch is asked for, to see a backlog
    expect(matches.dueAccounts).toHaveBeenCalledWith(MATCH_BATCH + 1);
    expect(matches.rematch.mock.calls.map(([account]) => account)).toEqual(['a', 'b']);
    expect(results[0].entries.map((entry) => [entry.id, entry.kind])).toEqual([
      [`c-Bitcoin-${TXID(1)}`, 'receive'],
      ['d-MINE', 'buy'],
    ]);
    expect(results[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // no backlog: the job waits for its interval
    expect(trigger).not.toHaveBeenCalled();
  });

  it('passes the movements of the fiat balances to the matcher', async () => {
    const results: MatchedEntry[][] = [];
    const matches = {
      dueAccounts: jest.fn(async () => ['a']),
      rematch: jest.fn(
        async (
          _account: string,
          match: (
            chain: ChainTx[],
            dfx: DfxRow[],
            fiat: StoredFiatMovement[],
            addresses: string[],
          ) => { entries: MatchedEntry[]; fingerprint: string },
        ) => {
          const payout: StoredFiatMovement = {
            id: 'q1',
            type: 'PayoutReserved',
            currency: 'CHF',
            amount: 1_000n,
            orderId: 'o1',
            transactionUid: null,
            created: new Date(NOW),
          };
          results.push(match([], [], [payout], []).entries);
          return true;
        },
      ),
    };
    await matchJob(matches, new MemoryLogger(), jest.fn()).run();
    expect(results[0].map((entry) => [entry.kind, entry.state])).toEqual([['payout', 'processing']]);
  });

  it('matches at most a batch per run and runs again right after a run that left accounts due', async () => {
    const log = new MemoryLogger();
    const matches = {
      dueAccounts: jest.fn(async (limit: number) => ['a', 'b', 'c'].slice(0, limit)),
      rematch: jest.fn(async (_account: string) => true),
    };
    const trigger = jest.fn();
    await matchJob(matches, log, trigger, 2).run();
    expect(matches.dueAccounts).toHaveBeenCalledWith(3);
    expect(matches.rematch.mock.calls.map(([account]) => account)).toEqual(['a', 'b']);
    expect(trigger).toHaveBeenCalledWith(MATCH_JOB);
    expect(log.messages('info')).toEqual(['history match backlog']);
  });

  it('waits its interval after a run with a backlog in which no account was matched', async () => {
    const log = new MemoryLogger();
    const matches = {
      dueAccounts: jest.fn(async (limit: number) => ['a', 'b', 'c'].slice(0, limit)),
      rematch: jest.fn(async (account: string): Promise<boolean> => {
        throw Object.assign(new Error('read-only'), { code: account === 'a' ? '25006' : '40001' });
      }),
    };
    const trigger = jest.fn();
    await expect(matchJob(matches, log, trigger, 2).run()).rejects.toThrow('History match failed for 1 account(s)');
    expect(matches.rematch).toHaveBeenCalledTimes(2);
    expect(trigger).not.toHaveBeenCalled();
    expect(log.messages('info')).toEqual([]);
  });

  it('leaves an account whose link changed during its match for the next run', async () => {
    const log = new MemoryLogger();
    const matches = {
      dueAccounts: jest.fn(async () => ['a', 'b']),
      rematch: jest.fn(async (account: string) => {
        if (account === 'a') {
          throw Object.assign(new Error('could not serialize access due to concurrent update'), { code: '40001' });
        }
        return true;
      }),
    };
    await expect(matchJob(matches, log, jest.fn()).run()).resolves.toBeUndefined();
    expect(matches.rematch).toHaveBeenCalledTimes(2);
    expect(log.messages('warn')).toEqual([]);
  });

  it('matches the other accounts when one fails, and fails the run after them', async () => {
    const log = new MemoryLogger();
    const matches = {
      dueAccounts: jest.fn(async () => ['a', 'b', 'c']),
      rematch: jest.fn(async (_account: string) => true),
    };
    matches.rematch
      .mockRejectedValueOnce(Object.assign(new Error('secret text'), { code: '23505' }))
      .mockRejectedValueOnce('thrown text');
    await expect(matchJob(matches, log, jest.fn()).run()).rejects.toThrow('History match failed for 2 account(s)');
    expect(matches.rematch.mock.calls.map(([account]) => account)).toEqual(['a', 'b', 'c']);
    expect(log.messages('warn')).toEqual(['History match of an account failed', 'History match of an account failed']);
    expect(log.entries.map((entry) => entry.fields)).toEqual([{ code: '23505' }, { code: 'unknown' }]);
  });
});

describe('DFX history module', () => {
  const context = (env: Record<string, string>) => {
    const log = new MemoryLogger();
    return {
      log,
      context: {
        env,
        config: { environment: 'dev', databaseUrl: 'postgres://x', health: { host: '', port: 0 }, staleAfterMs: 1 },
        db: new RecordingDb() as never,
        metrics: {} as never,
        log,
        trigger: jest.fn(),
      } as SyncContext,
    };
  };

  it('has no jobs while the feature is off', async () => {
    expect(await dfxModule(() => false)(context({}).context)).toEqual({ jobs: [] });
  });

  it('matches without the link job, and warns, while the DFX API is not configured', async () => {
    const { log, context: ctx } = context({});
    const module = await dfxModule(() => true)(ctx);
    expect(module.jobs.map((job) => job.name)).toEqual([MATCH_JOB]);
    expect(log.messages('warn')).toEqual([
      'DFX link sync not configured: SYNC_DFX_API_URL and SYNC_DFX_CREDENTIAL_KEY are unset',
    ]);
  });

  it.each([
    ['on', true],
    ['off', false],
  ])('reads the movements of the fiat balances in a match only while they are %s', async (_position, on) => {
    const sql: string[] = [];
    const db = {
      query: async (text: string) => {
        sql.push(text);
        return text.includes('WITH "accounts"') ? [{ id: 'a' }] : [];
      },
      transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
    };
    const { context: ctx } = context({});
    const module = await dfxModule(
      () => true,
      () => on,
    )({ ...ctx, db: db as never });
    await module.jobs[0].run();
    expect(sql.some((text) => text.includes('"fiat_balance_movement"'))).toBe(on);
    expect(sql.some((text) => text.includes('INSERT INTO "wallet_history_state"'))).toBe(true);
  });

  // The test sets the switch of the environment file itself (CONTRIBUTING.md, "Switch changes").
  it('runs both jobs when configured, by the switch of the environment file', async () => {
    const { context: ctx } = context({
      SYNC_DFX_API_URL: 'http://dfx-api:3000',
      SYNC_DFX_CREDENTIAL_KEY: testKeys().privateKey,
    });
    const module = await withSwitchesAsync('dev', { walletFeatures: { dfxHistory: true } }, () => dfxModule()(ctx));
    expect(module.jobs.map((job) => job.name)).toEqual([MATCH_JOB, LINK_JOB]);
    const off = await withSwitchesAsync('dev', { walletFeatures: { dfxHistory: false } }, () => dfxModule()(ctx));
    expect(off.jobs).toEqual([]);
  });
});
