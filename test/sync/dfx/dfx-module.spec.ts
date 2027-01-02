import type { StoredFiatMovement } from '../../../src/fiat/fiat-history';
import { HISTORY_MATCH_CHANNEL } from '../../../src/migrations/1799512000000-DfxSwap';
import { DfxHttpError } from '../../../src/sync/dfx/dfx-client';
import { credentialKeyId, parseX25519PublicKey, sealCredential } from '../../../src/dfx-history/credential-seal';
import {
  IDLE_SYNC_MS,
  LINK_BATCH,
  LINK_JOB,
  LINK_REQUEST_LIMIT,
  LINK_REQUEST_WINDOW_MS,
  MATCH_BATCH,
  MATCH_INTERVAL_MS,
  MATCH_JOB,
  OPEN_SYNC_MS,
  OPEN_WINDOW_MS,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  REVOKE_GIVE_UP_MS,
  SWAP_WAKE_MISSED,
  SWAP_WAKE_UNJUDGED,
  SWAP_WAKE_WAIT_MS,
  SwapSafetyNetOptions,
  dfxModule,
  failureCode,
  linkBudgets,
  linkJob,
  matchJob,
  retryAt,
  swapSafetyNet,
} from '../../../src/sync/dfx/dfx-module';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import type { DueLink } from '../../../src/sync/dfx/dfx-store';
import type { ChainTx, MatchedEntry } from '../../../src/sync/dfx/history-matcher';
import { SyncMetrics } from '../../../src/sync/metrics';
import type { SyncContext } from '../../../src/sync/sync-app';
import { withSwitchesAsync } from '../../environment-switches.fixtures';
import { pollUntil } from '../../support/poll';
import { FakeListenClient, MemoryLogger, RecordingDb } from '../support/fakes';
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

function fakes(options: { revocations?: DueLink[]; links?: DueLink[]; now?: () => number } = {}) {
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
  const job = linkJob(links, client, box, trigger, log, options.now ?? (() => NOW));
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

  it('sends at most the request limit per route and window, whatever the number of due links', async () => {
    let now = NOW;
    const many = (prefix: string) => Array.from({ length: LINK_BATCH }, (_, i) => link(`${prefix}${i}`));
    const { links, client, calls, job } = fakes({ revocations: many('r'), links: many('l'), now: () => now });
    // three runs of the 10-second loop within one minute: 20 + 20 + 10 requests per route, then none
    for (let run = 0; run < 4; run += 1) {
      await job.run();
    }
    expect(LINK_REQUEST_LIMIT).toBe(50);
    expect(client.revoke).toHaveBeenCalledTimes(LINK_REQUEST_LIMIT);
    expect(client.history).toHaveBeenCalledTimes(LINK_REQUEST_LIMIT);
    // the links left over are neither ended nor deferred: they stay due for a later run
    expect(calls.filter(([kind]) => kind === 'defer')).toEqual([]);

    // a credential that does not open takes no request, so it ends also while the budget is used up
    links.dueRevocations.mockResolvedValueOnce([link('x', { keyId: 'other' })]);
    links.dueLinks.mockResolvedValueOnce([link('y', { keyId: 'other' }), link('z')]);
    await job.run();
    expect(calls.slice(-2)).toEqual([
      ['end', link('x', { keyId: 'other' }), 'revoking', 'revoked', 'credential-unreadable'],
      ['end', link('y', { keyId: 'other' }), 'active', 'refused', 'credential-unreadable'],
    ]);
    expect(client.history).toHaveBeenCalledTimes(LINK_REQUEST_LIMIT);

    now += LINK_REQUEST_WINDOW_MS;
    await job.run();
    expect(client.revoke).toHaveBeenCalledTimes(LINK_REQUEST_LIMIT + LINK_BATCH);
    expect(client.history).toHaveBeenCalledTimes(LINK_REQUEST_LIMIT + LINK_BATCH);
  });

  it('asks a route nothing more for a window after the DFX API answered it 429', async () => {
    let now = NOW;
    const { calls, client, job } = fakes({ links: [link('a'), link('b'), link('c')], now: () => now });
    client.history.mockRejectedValueOnce(new DfxHttpError(429));
    await expect(job.run()).rejects.toThrow('DFX API failed every link of the run (1)');
    expect(client.history).toHaveBeenCalledTimes(1);
    // the link is delayed like after any failure, nothing ends
    expect(calls).toEqual([['defer', link('a'), 'active', 'http-429', new Date(NOW + RETRY_MIN_MS)]]);

    await expect(job.run()).resolves.toBeUndefined();
    expect(client.history).toHaveBeenCalledTimes(1);

    now += LINK_REQUEST_WINDOW_MS;
    await job.run();
    expect(client.history).toHaveBeenCalledTimes(4);
  });

  it('holds back the revocations after a 429 and goes on reading the histories', async () => {
    const { calls, client, job } = fakes({ revocations: [link('a'), link('b')], links: [link('c')] });
    client.revoke.mockRejectedValueOnce(new DfxHttpError(429));
    await expect(job.run()).resolves.toBeUndefined();
    expect(client.revoke).toHaveBeenCalledTimes(1);
    expect(client.history).toHaveBeenCalledTimes(1);
    expect(calls[0]).toEqual(['defer', link('a'), 'revoking', 'http-429', new Date(NOW + RETRY_MIN_MS)]);
    // any other failure leaves the budget as it is
    const other = fakes({ revocations: [link('a'), link('b')] });
    other.client.revoke.mockRejectedValueOnce(new DfxHttpError(503));
    await other.job.run();
    expect(other.client.revoke).toHaveBeenCalledTimes(2);
  });

  it('gives the routes budgets of their own, used up at the start only when asked', () => {
    const fresh = linkBudgets(() => NOW);
    expect([fresh.revoke.available(), fresh.history.available()]).toEqual([LINK_REQUEST_LIMIT, LINK_REQUEST_LIMIT]);
    fresh.history.take();
    expect(fresh.revoke.available()).toBe(LINK_REQUEST_LIMIT);
    const started = linkBudgets(() => NOW, true);
    expect([started.revoke.available(), started.history.available()]).toEqual([0, 0]);
    expect(linkBudgets().history.available()).toBe(LINK_REQUEST_LIMIT);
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

  it.each([
    ['on', true],
    ['off', false],
  ])('reads the payments of the Spark wallet in a match only while the spark family is %s', async (_position, on) => {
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
      () => false,
      () => on,
    )({ ...ctx, db: db as never });
    await module.jobs[0].run();
    expect(sql.some((text) => text.includes('FROM "spark_payment"'))).toBe(on);
    expect(sql.some((text) => text.includes('INSERT INTO "wallet_history_state"'))).toBe(true);
  });

  // The test sets the switch of the environment file itself (CONTRIBUTING.md, "Switch changes").
  it.each([
    ['on', true],
    ['off', false],
  ])('reads the swaps the payments named in a match only while the feature dfxSwap is %s', async (_position, on) => {
    const sql: string[] = [];
    const db = {
      query: async (text: string) => {
        sql.push(text);
        return text.includes('WITH "accounts"') ? [{ id: 'a' }] : [];
      },
      transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
    };
    const { context: ctx } = context({});
    const module = await withSwitchesAsync('dev', { walletFeatures: { dfxSwap: on } }, () =>
      dfxModule(
        () => true,
        () => false,
        () => true,
      )({ ...ctx, db: db as never }),
    );
    await module.jobs[0].run();
    expect(sql.some((text) => text.includes('"swap"'))).toBe(on);
    expect(sql.some((text) => text.includes('"spark_session"'))).toBe(on);
    expect(sql.some((text) => text.includes('INSERT INTO "wallet_history_state"'))).toBe(true);
  });

  // The test sets the switch of the environment file itself (CONTRIBUTING.md, "Switch changes").
  it('takes the spark family of the environment file by default', async () => {
    const run = async (spark: boolean) => {
      const sql: string[] = [];
      const db = {
        query: async (text: string) => {
          sql.push(text);
          return text.includes('WITH "accounts"') ? [{ id: 'a' }] : [];
        },
        transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
      };
      const { context: ctx } = context({});
      const module = await withSwitchesAsync('dev', { walletFamilies: { spark } }, () =>
        dfxModule(() => true)({ ...ctx, db: db as never }),
      );
      await module.jobs[0].run();
      return sql.some((text) => text.includes('FROM "spark_payment"'));
    };
    expect(await run(true)).toBe(true);
    expect(await run(false)).toBe(false);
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

  it('sends the DFX API nothing in the first window after the start', async () => {
    const keys = testKeys();
    const recipient = parseX25519PublicKey(keys.publicKey, 'key');
    const row = {
      wallet_account_id: 'a',
      credential: sealCredential(CREDENTIAL, 'a', recipient),
      key_id: credentialKeyId(recipient),
      failures: 0,
      updated_at: new Date(NOW - 1000),
    };
    const db = new RecordingDb((sql, params) =>
      sql.includes('FROM "dfx_link"') && params[0] === 'active' ? [row] : [],
    );
    const { context: ctx } = context({
      SYNC_DFX_API_URL: 'http://dfx-api:3000',
      SYNC_DFX_CREDENTIAL_KEY: keys.privateKey,
    });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    const fetch = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(null, { status: 503 }));
    try {
      const module = await dfxModule(() => true)({ ...ctx, db: db as never });
      const linkSync = module.jobs[1];
      expect(linkSync.name).toBe(LINK_JOB);
      await expect(linkSync.run()).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();

      clock.mockReturnValue(NOW + LINK_REQUEST_WINDOW_MS);
      await expect(linkSync.run()).rejects.toThrow('DFX API failed every link of the run (1)');
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
      fetch.mockRestore();
    }
  });

  // CONTRIBUTING.md, hard rule on events: a payment of a swap wakes the matching, the interval is the safety net.
  describe('the wake of the swap matching', () => {
    /**
     * A database in which the account `a` is due, with the writes of a swap of the transactions `marks()` no match
     * has taken yet, `more()` writes beyond them, and nothing else.
     */
    const database = (marks: () => string[], more: () => number = () => 0) => {
      const sql: string[] = [];
      const db = {
        sql,
        query: async (text: string) => {
          sql.push(text);
          if (text.includes('"candidates"')) {
            return [{ id: 'a' }];
          }
          return text.includes('AS "marks"') ? [{ fingerprint: 'f', marks: marks(), more: more() }] : [];
        },
        transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
      };
      return db;
    };
    const swapModule = (
      ctx: SyncContext,
      on: boolean,
      listen: FakeListenClient | (() => FakeListenClient) = new FakeListenClient(),
      safetyNet?: SwapSafetyNetOptions,
    ) =>
      dfxModule(
        () => true,
        () => false,
        () => false,
        () => on,
        {
          listenClient: () => (typeof listen === 'function' ? listen() : listen),
          listenOptions: { minBackoffMs: 10, maxBackoffMs: 20 },
          safetyNet,
        },
      )({ ...ctx, metrics: new SyncMetrics() });

    it('listens for nothing while the feature dfxSwap is off', async () => {
      const { context: ctx } = context({});
      const module = await swapModule(ctx, false);
      expect(module.start).toBeUndefined();
      expect(module.stop).toBeUndefined();
    });

    // The test sets the switch of the environment file itself (CONTRIBUTING.md, "Switch changes"), so the listener the
    // module makes by default (the `pg` client, the default backoff) is made whatever that file says.
    it.each([
      ['on', true],
      ['off', false],
    ])('listens by default, with its own connection, only while the switch dfxSwap is %s', async (_position, on) => {
      const { context: ctx } = context({});
      const module = await withSwitchesAsync('dev', { walletFeatures: { dfxSwap: on } }, () =>
        dfxModule(() => true)({ ...ctx, metrics: new SyncMetrics() }),
      );
      expect(module.jobs.map((job) => job.name)).toEqual([MATCH_JOB]);
      expect(typeof module.start).toBe(on ? 'function' : 'undefined');
      expect(typeof module.stop).toBe(on ? 'function' : 'undefined');
      // Never started here: a listener that was not started has nothing to end.
      await module.stop?.();
    });

    it('starts the matching at once on the notification of a payment of a swap, and after every connect', async () => {
      const listen = new FakeListenClient();
      const { context: ctx } = context({});
      const trigger = ctx.trigger as jest.Mock;
      const module = await swapModule(ctx, true, listen);
      expect(module.jobs.map((job) => [job.name, job.intervalMs])).toEqual([[MATCH_JOB, MATCH_INTERVAL_MS]]);
      await module.start?.();
      try {
        // No deadline of its own, and it ends with the test (test/support/poll.ts).
        await pollUntil(() => trigger.mock.calls.length >= 1);
        expect(listen.queries).toEqual([`LISTEN "${HISTORY_MATCH_CHANNEL}"`]);
        expect(HISTORY_MATCH_CHANNEL).toBe('history_match');
        // The connect: a notification sent before it was lost.
        expect(trigger.mock.calls).toEqual([[MATCH_JOB]]);
        listen.emit('notification', { channel: HISTORY_MATCH_CHANNEL, payload: 'a' });
        expect(trigger.mock.calls).toEqual([[MATCH_JOB], [MATCH_JOB]]);
      } finally {
        await module.stop?.();
      }
      expect(listen.ended).toBe(true);
    });

    it('logs a write of a swap whose notification the listener never received, and none it received', async () => {
      // A lost connection is never used again: the listener makes a new client for the next one.
      const clients: FakeListenClient[] = [];
      const connect = () => {
        clients.push(new FakeListenClient());
        return clients[clients.length - 1];
      };
      const notify = (payload?: string) =>
        clients[clients.length - 1].emit('notification', { channel: HISTORY_MATCH_CHANNEL, payload });
      let marks: string[] = [];
      let more = 0;
      const db = database(
        () => marks,
        () => more,
      );
      const { context: ctx, log } = context({});
      // The wait of a few milliseconds is the only thing changed: the clock and the timers are the real ones.
      const module = await swapModule({ ...ctx, db: db as never }, true, connect, { waitMs: 5 });
      const [match] = module.jobs;
      const triggers = () => (ctx.trigger as jest.Mock).mock.calls.length;
      /** A run whose match of the account takes the writes of these transactions. */
      const take = async (...xids: string[]) => {
        marks = xids;
        await match.run();
      };
      // The module also warns that the link sync is not configured, which is not of this test.
      const defects = () => log.entries.filter((entry) => entry.message === SWAP_WAKE_MISSED);
      const defect = { level: 'warn', message: SWAP_WAKE_MISSED, fields: { writes: 1 } };
      const unjudged = () => log.entries.filter((entry) => entry.message === SWAP_WAKE_UNJUDGED);
      await module.start?.();
      try {
        await pollUntil(() => (ctx.trigger as jest.Mock).mock.calls.length >= 1);
        // The run after the connect catches up with what was sent while nothing listened: it is not judged. A run
        // that takes no write judges nothing either.
        await take('7');
        await take();
        // The next run takes a write and no notification follows: a defect of the event path.
        await take('8');
        await pollUntil(() => defects().length === 1);
        // A write whose notification arrives while the run that took it is on its way is none, and neither is one
        // whose notification arrived before. The write after them is lost and logged after the same wait, so the
        // others would have been logged by then.
        await take('9');
        notify('a:9');
        notify('a:10');
        await take('10');
        await take('11');
        await pollUntil(() => defects().length === 2);
        // A notification that names nothing, empty or without a payload, is no new connection: the next run is judged.
        notify('');
        notify();
        expect(triggers()).toBe(5);
        await take('12');
        await pollUntil(() => defects().length === 3);
        // The connection is lost and the listener opens another one: the next run is the catch-up again, and the one
        // after it is judged.
        clients[0].emit('end');
        await pollUntil(() => triggers() === 6);
        expect(clients.map((client) => client.queries)).toEqual(Array(2).fill([`LISTEN "${HISTORY_MATCH_CHANNEL}"`]));
        expect(clients[0].ended).toBe(true);
        await take('12a');
        await take('13');
        await pollUntil(() => defects().length === 4);
        expect(defects()).toEqual(Array(4).fill(defect));
        // One match takes the writes of three transactions of its account: the notification of the second arrived
        // before it, the one of the third arrives after it, and the one of the first is lost. A later write of the
        // account replaced no mark, so the first is logged.
        notify('a:15');
        await take('14', '15', '16');
        notify('a:16');
        await pollUntil(() => defects().length === 5);
        // Writes beyond the marks the account kept cannot be judged: their number is logged, in a judged run.
        expect(unjudged()).toEqual([]);
        more = 3;
        await take();
        expect(unjudged()).toEqual([{ level: 'warn', message: SWAP_WAKE_UNJUDGED, fields: { writes: 3 } }]);
        more = 0;
        expect(defects()).toEqual(Array(5).fill(defect));
        expect(triggers()).toBe(8);
        // The marks are read by the match itself, on its snapshot: no run reads them in a statement of its own.
        const naming = db.sql.filter((text) => text.includes('"swap_written_xids"'));
        expect(naming.length).toBeGreaterThan(0);
        expect(naming.every((text) => /AS "marks"|SET/.test(text))).toBe(true);
      } finally {
        await module.stop?.();
      }
      expect(defects()).toHaveLength(5);
    });

    // The rollout: the sync service runs no migrations, so one with `dfxSwap` off can meet the schema before the
    // migration `1799512000000-DfxSwap`. Its match names nothing of that migration, and its link job the order of a
    // transaction only where the catalog has the column.
    it('names nothing of the migration of the swap in a match and a link sync while dfxSwap is off', async () => {
      const keys = testKeys();
      const recipient = parseX25519PublicKey(keys.publicKey, 'key');
      const row = {
        wallet_account_id: 'a',
        credential: sealCredential(CREDENTIAL, 'a', recipient),
        key_id: credentialKeyId(recipient),
        failures: 0,
        updated_at: new Date(NOW - 1000),
      };
      const run = async (on: boolean, column: boolean) => {
        const sql: string[] = [];
        const db = {
          query: async (text: string, params: unknown[] = []) => {
            sql.push(text);
            if (text.includes('"candidates"')) {
              return [{ id: 'a' }];
            }
            if (text.includes('FROM "dfx_link"')) {
              return params[0] === 'revoking' ? [] : [row];
            }
            return text.includes('pg_attribute') && column ? [{}] : [];
          },
          transaction: async <T>(work: (tx: unknown) => Promise<T>) => work(db),
        };
        const { context: ctx } = context({
          SYNC_DFX_API_URL: 'http://dfx-api:3000',
          SYNC_DFX_CREDENTIAL_KEY: keys.privateKey,
        });
        const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
        const fetch = jest
          .spyOn(global, 'fetch')
          .mockImplementation(async () => new Response(JSON.stringify(DFX_ANSWER), { status: 200 }));
        try {
          const module = await swapModule({ ...ctx, db: db as never }, on);
          const [match, links] = module.jobs;
          await match.run();
          // The first window after the start sends the DFX API nothing.
          clock.mockReturnValue(NOW + LINK_REQUEST_WINDOW_MS);
          await links.run();
          expect(fetch).toHaveBeenCalledTimes(1);
          await module.stop?.();
        } finally {
          clock.mockRestore();
          fetch.mockRestore();
        }
        expect(sql.some((text) => text.includes('INSERT INTO "wallet_history_state"'))).toBe(true);
        expect(sql.some((text) => text.includes('INSERT INTO "dfx_transaction"'))).toBe(true);
        // A look into the catalog touches no table; what it asks for is not named by a statement that does.
        const catalog = (text: string) => /pg_attribute|to_regclass/.test(text);
        const names = sql
          .filter((text) => !catalog(text))
          .flatMap((text) => text.match(/swap_written_\w+|order_uid|wallet_history_swap_entry|"swap"/g) ?? []);
        return { looks: sql.filter(catalog).length, named: [...new Set(names)].sort() };
      };
      // Off, before the migration: the catalog is asked (the listing, the changed match, the link sync), and no
      // statement names anything of the migration.
      expect(await run(false, false)).toEqual({ looks: 3, named: [] });
      // Off, after it: the order is stored, and nothing else is named.
      expect(await run(false, true)).toEqual({ looks: 3, named: ['order_uid'] });
      // On: the feature needs its migration, so everything is named and the catalog is not asked.
      expect(await run(true, false)).toEqual({
        looks: 0,
        named: [
          '"swap"',
          'order_uid',
          'swap_written_at',
          'swap_written_more',
          'swap_written_xids',
          'wallet_history_swap_entry',
        ],
      });
    });

    describe('the safety net', () => {
      /** A clock and timers the test moves: nothing here waits for real time. */
      const moved = () => {
        let at = 1_000;
        const planned: { callback: () => void; at: number }[] = [];
        return {
          now: () => at,
          timers: {
            setTimeout: (callback: () => void, ms: number): unknown => {
              const handle = { callback, at: at + ms };
              planned.push(handle);
              return handle;
            },
            clearTimeout: (handle: unknown): void => {
              planned.splice(0, planned.length, ...planned.filter((other) => other !== handle));
            },
          },
          advance: (ms: number): void => {
            at += ms;
            for (const handle of planned.filter((other) => other.at <= at)) {
              planned.splice(planned.indexOf(handle), 1);
              handle.callback();
            }
          },
        };
      };
      const netWith = (options: { kept?: number } = {}) => {
        const clock = moved();
        const log = new MemoryLogger();
        const net = swapSafetyNet(log, { ...options, now: clock.now, timers: clock.timers });
        let taken: string[] = [];
        let beyond = 0;
        // One match of the run takes all the marks, as the match of one account does with the marks of its state.
        const inner = jest.fn(async () => net.taken(taken, beyond));
        const job = net.guard({ name: 'x', intervalMs: 1, run: inner });
        /** A run whose match takes these marks, each `'<account>:<transaction>'`. */
        const run = async (...marks: string[]) => {
          taken = marks;
          await job.run();
        };
        /** A run whose match also takes this number of writes beyond the marks its account kept. */
        const runBeyond = async (more: number, ...marks: string[]) => {
          beyond = more;
          await run(...marks);
          beyond = 0;
        };
        const missed = () => log.entries.map((entry) => [entry.message, entry.fields]);
        return { clock, net, job, inner, run, runBeyond, missed };
      };
      const lost = (writes: number) => [SWAP_WAKE_MISSED, { writes }];

      it('judges every write of one match by its own notification, whatever was written after it', async () => {
        const { clock, net, run, missed } = netWith();
        await run();
        // Three writes of one account before its match: the notification of the first is lost, the second arrived
        // before the match and the third arrives after it.
        net.notified('a:2');
        await run('a:1', 'a:2', 'a:3');
        net.notified('a:3');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1)]);
        // All of them lost: one line with their number.
        await run('a:4', 'a:5', 'a:6');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1), lost(3)]);
      });

      it('logs the writes beyond the marks an account keeps as not judged, at once and only in a judged run', async () => {
        const { clock, net, runBeyond, missed } = netWith();
        // The catch-up after the start judges nothing, the marks and the writes beyond them alike.
        await runBeyond(5, 'a:1');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([]);
        // A judged run: the writes without a mark are logged as not judged, the marks are judged as ever.
        net.notified('a:2');
        await runBeyond(2, 'a:2', 'a:3');
        expect(missed()).toEqual([[SWAP_WAKE_UNJUDGED, { writes: 2 }]]);
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([[SWAP_WAKE_UNJUDGED, { writes: 2 }], lost(1)]);
      });

      it('logs a lost notification whose write a run of the interval takes, once', async () => {
        const { clock, job, inner, run, missed } = netWith();
        expect([job.name, job.intervalMs]).toEqual(['x', 1]);
        // The first run after the start is the catch-up.
        await run('a:1');
        // The interval takes a write, within two seconds of it or whenever, and no notification follows.
        await run('a:2');
        await run();
        clock.advance(SWAP_WAKE_WAIT_MS - 1);
        expect(missed()).toEqual([]);
        clock.advance(1);
        expect(missed()).toEqual([lost(1)]);
        clock.advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1)]);
        expect(inner).toHaveBeenCalledTimes(3);
      });

      it('does not log a notification that arrives just after the run of the interval took its write', async () => {
        const { clock, net, run, missed } = netWith();
        await run();
        await run('a:1');
        clock.advance(5);
        net.notified('a:1');
        clock.advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([]);
      });

      it('takes a write as brought by its own notification only, not by one of another write of the account', async () => {
        const { clock, net, run, missed } = netWith();
        await run();
        net.notified('a:1');
        await run('a:1');
        clock.advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([]);
        // The notification of the first write is lost and the one of a later write of the account arrives, before
        // the match and within the wait: neither stands for the first.
        net.notified('a:3');
        await run('a:2');
        net.notified('a:4');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1)]);
        // A notification counts once: the same mark taken again has none.
        await run('a:3');
        await run('a:3');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1), lost(1)]);
      });

      it('gives every write its own wait', async () => {
        const { clock, run, missed } = netWith();
        await run();
        await run('a:1');
        clock.advance(SWAP_WAKE_WAIT_MS / 2);
        await run('b:1');
        clock.advance(SWAP_WAKE_WAIT_MS / 2);
        expect(missed()).toEqual([lost(1)]);
        clock.advance(SWAP_WAKE_WAIT_MS / 2);
        expect(missed()).toEqual([lost(1), lost(1)]);
      });

      it('does not judge the run that follows a connect of the listener, and judges the runs while it is down', async () => {
        const { clock, net, run, missed } = netWith();
        await run();
        // The connection is down: nothing arrives, and the interval takes a write.
        await run('a:1');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1)]);
        // Connected again: the run that follows is the catch-up.
        net.connected();
        await run('a:2');
        clock.advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1)]);
        // The run of the interval after it is judged again.
        await run('b:1');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1), lost(1)]);
      });

      it('keeps a bounded number of marks', async () => {
        const { clock, net, run, missed } = netWith({ kept: 2 });
        await run();
        // The oldest notification goes first: `a:1` is no longer known, `b:1` and `c:1` are.
        net.notified('a:1');
        net.notified('b:1');
        net.notified('b:1');
        net.notified('c:1');
        await run('a:1', 'b:1', 'c:1');
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1)]);
        // More marks than can wait: the one beyond is logged at once.
        await run('x:1', 'y:1', 'z:1');
        expect(missed()).toEqual([lost(1), lost(1)]);
        clock.advance(SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([lost(1), lost(1), lost(2)]);
      });

      it('judges nothing after it was stopped', async () => {
        const { clock, net, run, missed } = netWith();
        await run();
        await run('a:1');
        net.stop();
        clock.advance(10 * SWAP_WAKE_WAIT_MS);
        expect(missed()).toEqual([]);
      });
    });
  });
});
