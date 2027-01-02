import { HttpException } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import { LockDeadline } from '../../src/common/lock-deadline';
import type { WalletFeatures } from '../../src/config/wallet-features';
import { EmailConfirmations } from '../../src/email-login/email-confirmation';
import { EvmPaymentStore, EvmPaymentTransaction } from '../../src/evm/evm-payment.store';
import { CHALLENGE_LOCK_TIMEOUT_MS, PasskeyService } from '../../src/passkey/passkey.service';
import type { ConfirmationTarget } from '../../src/passkey/transaction-confirmation';

/** The maximum of an endpoint (docs/response-time-rule.md). */
const MAXIMUM_MS = 500;
const ADDRESS = `0x${'a1'.repeat(20)}` as const;
const EVM: ConfirmationTarget = { kind: 'evm-payment', network: 'Base', prepareId: 'p', signingHash: '0x01' };
const BITCOIN: ConfirmationTarget = { blockchain: 'Bitcoin', prepareId: 'p', txid: 't' };

/** Locks one statement takes that somebody else can hold, as docs/evm-foundation.md, section 9, "Locks", counts them. */
const LOCKS_PER_STATEMENT = 2;

/**
 * A database where every lock is held by somebody else until the very end of what is waited for it, on a clock of its
 * own: each statement takes as long as its `lock_timeout` lets it, once per lock. `isFree` false is one that is not
 * given back in time.
 */
function slowDatabase(isFree = true) {
  let now = 0;
  const clock = jest.spyOn(performance, 'now').mockImplementation(() => now);
  const timeouts: number[] = [];
  const statements: string[] = [];
  let timeout = Infinity;
  const wait = (locks: number) => void (now += locks * timeout);
  const query = async (sql: string, params: unknown[] = []): Promise<unknown[]> => {
    if (sql.includes(`set_config('lock_timeout'`)) {
      timeout = parseInt(String(params[0]), 10);
      timeouts.push(timeout);
      return [];
    }
    statements.push(sql);
    if (sql.includes('pg_advisory_xact_lock')) {
      wait(1);
      if (!isFree) {
        throw new QueryFailedError(sql, params, Object.assign(new Error('lock timeout'), { code: '55P03' }));
      }
    } else {
      wait(LOCKS_PER_STATEMENT);
    }
    // An account with a password has no passkey.
    return sql.includes('"passkey_credential"')
      ? []
      : [{ id: 'p', nonce: '1', taken: false, prepare_id: null, assets: [], open: [] }];
  };
  /** The challenges of the account: as many live ones as one session may have, so the next one replaces the oldest. */
  const challenges = {
    createQueryBuilder: (alias?: string) => {
      let clause = '';
      const builder: Record<string, unknown> = {
        getMany: async () =>
          Array.from({ length: 5 }, (_, at) => ({ id: String(at), clientKey: null, clientNetworkKey: null })),
        getCount: async () => 0,
        execute: async () => {
          statements.push(clause);
          // Each expired row somebody holds is one more wait, unless it is skipped.
          wait(/SKIP LOCKED/.test(clause) ? 0 : 6);
        },
      };
      for (const step of ['delete', 'from', 'andWhere', 'orderBy', 'addOrderBy']) {
        builder[step] = () => builder;
      }
      builder.where = (sql: string) => {
        clause = alias === undefined ? sql : clause;
        return builder;
      };
      return builder;
    },
    delete: async () => wait(LOCKS_PER_STATEMENT),
    create: (record: object) => record,
    save: async (record: object) => {
      wait(LOCKS_PER_STATEMENT);
      return record;
    },
  };
  const source = {
    // Outside a transaction only the account is read, which waits for no lock.
    query: async () => [{ auth_kdf: {}, confirm_public_key: Buffer.alloc(32) }],
    transaction: (work: (tx: object) => Promise<unknown>) => work({ query, withRepository: () => challenges }),
  } as unknown as DataSource;
  return { timeouts, statements, source, challenges, clock, waited: () => now };
}

const answerOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: unknown) => {
      if (!(error instanceof HttpException)) {
        throw error;
      }
      return [error.getStatus(), (error.getResponse() as { code: string }).code];
    },
  );

/** The begin of a confirmation by this kind on that database. */
function beginOn({ source, challenges }: ReturnType<typeof slowDatabase>, kind: string) {
  const credentials = {
    findBy: async () => [{ credentialId: 'AQID', transports: '[]', revokedAt: null as Date | null }],
  };
  const passkeys = new PasskeyService(
    credentials as never,
    challenges as never,
    { assertConfigured: () => ({ rpId: 'localhost', origin: 'http://localhost' }) } as never,
    {} as never,
    source,
    {} as never,
    {} as never,
  );
  jest.spyOn(passkeys, 'hasAnyCredential').mockResolvedValue(kind === 'passkey');
  const emails = new EmailConfirmations(source, {} as never, passkeys);
  jest.spyOn(emails, 'isPasswordAccount').mockResolvedValue(kind === 'password');
  const confirmations = new TransactionConfirmations({} as WalletFeatures, passkeys, emails);
  return (target: ConfirmationTarget) => answerOf(confirmations.begin('account', 'session', null, target));
}

describe('the locks of an EVM payment', () => {
  afterEach(() => jest.restoreAllMocks());

  it('are given up together, and a busy one is refused', async () => {
    const { source, waited, timeouts } = slowDatabase(false);
    const work = jest.fn();
    expect(await answerOf(new EvmPaymentStore(source).underLock('Base', ADDRESS, work))).toEqual([
      503,
      'SpendLockBusy',
    ]);
    expect(work).not.toHaveBeenCalled();
    expect(timeouts).toEqual([waited()]);
    expect(waited()).toBeLessThan(MAXIMUM_MS);
  });

  const prepared = { id: 'p', kind: 'cancel', nonce: '1', version: 1 } as never;
  const fresh = { kind: 'payment', replacesId: null, nonce: '1', version: 0, price: { maxFee: 1n } } as never;

  it.each<[string, (payments: EvmPaymentTransaction) => Promise<unknown>]>([
    [
      'a prepare',
      async (payments) => {
        await payments.funds();
        await payments.unresolved('account');
        await payments.release('account');
        await payments.freeNonce();
        await payments.prepare('account', fresh);
      },
    ],
    [
      'a speed-up or a cancellation',
      async (payments) => {
        await payments.payment('account', 'p');
        await payments.release('account');
        await payments.prepare('account', fresh);
      },
    ],
    [
      'a release, and the question for an outcome',
      async (payments) => {
        await payments.payment('account', 'p');
        await payments.end('p');
      },
    ],
    [
      'a submit',
      async (payments) => {
        await payments.payment('account', 'p');
        await payments.unresolved('account');
        await payments.isNonceTaken(prepared);
        await payments.funds('1');
        const confirmation = { kind: 'password', walletAccountId: 'account', use: () => payments.release('account') };
        await payments.queue('account', prepared, { hash: '0x01', raw: '0x02', feeCeiling: 1n }, confirmation as never);
      },
    ],
  ])('of %s have one deadline together, however many of them are held', async (_name, work) => {
    const database = slowDatabase();
    await new EvmPaymentStore(database.source).underLock('Base', ADDRESS, work);
    expect(database.statements.length).toBeGreaterThan(2);
    // No statement without what is left of the deadline.
    expect(database.timeouts).toHaveLength(database.statements.length);
    expect(database.waited()).toBeLessThan(MAXIMUM_MS);
  });

  it('are held for a nonce from above everything the chain counts, whether it is explained or not', async () => {
    const { source, statements } = slowDatabase();
    await new EvmPaymentStore(source).underLock('Base', ADDRESS, async (payments) => {
      statements.length = 0;
      await payments.freeNonce();
      await payments.isNonceTaken(prepared);
    });
    expect(statements.map((sql) => /greatest\("nonce", "chain_nonce"\)/.test(sql))).toEqual([true, true]);
  });

  it.each(['passkey', 'password'])('of the begin of its confirmation by %s have one too', async (kind) => {
    const database = slowDatabase();
    expect(await beginOn(database, kind)(EVM)).toBeNull();
    expect(database.statements.some((sql) => /SKIP LOCKED/.test(sql))).toBe(true);
    expect(database.waited()).toBeLessThan(MAXIMUM_MS);
  });

  it.each(['passkey', 'password'])(
    'are refused at that begin by %s, and every other begin waits as before',
    async (kind) => {
      const database = slowDatabase(false);
      const begin = beginOn(database, kind);
      expect(await begin(EVM)).toEqual([503, 'ChallengeLockBusy']);
      expect(database.waited()).toBeLessThan(MAXIMUM_MS);
      const before = database.timeouts.length;
      expect(await begin(BITCOIN)).toEqual([503, 'ChallengeLockBusy']);
      expect(database.timeouts.slice(before)).toEqual([CHALLENGE_LOCK_TIMEOUT_MS]);
    },
  );

  it('always have a millisecond left: without a bound a statement would wait for ever', async () => {
    const { source, clock } = slowDatabase();
    const query = jest.spyOn(source, 'query');
    const deadline = new LockDeadline(source, 100);
    clock.mockReturnValue(1_000);
    await deadline.next();
    expect(query).toHaveBeenCalledWith(expect.any(String), ['1ms']);
  });
});
