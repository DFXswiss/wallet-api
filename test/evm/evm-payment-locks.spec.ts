import { HttpException } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import { TransactionConfirmations } from '../../src/bitcoin/transaction-confirmations';
import type { WalletFeatures } from '../../src/config/wallet-features';
import { EmailConfirmations } from '../../src/email-login/email-confirmation';
import { EvmPaymentStore } from '../../src/evm/evm-payment.store';
import { CHALLENGE_LOCK_TIMEOUT_MS, PasskeyService } from '../../src/passkey/passkey.service';
import type { ConfirmationTarget } from '../../src/passkey/transaction-confirmation';

/** The maximum of an endpoint (docs/response-time-rule.md), and the lock waits one request can have at most. */
const MAXIMUM_MS = 500;
const WAITS = 4;
const ADDRESS = `0x${'a1'.repeat(20)}` as const;
const EVM: ConfirmationTarget = { kind: 'evm-payment', network: 'Base', prepareId: 'p', signingHash: '0x01' };
const BITCOIN: ConfirmationTarget = { blockchain: 'Bitcoin', prepareId: 'p', txid: 't' };

/** A database whose advisory locks somebody else holds; it notes how long each transaction was ready to wait. */
function lockedDatabase() {
  const timeouts: number[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes(`set_config('lock_timeout'`)) {
      timeouts.push(parseInt(String(params[0]), 10));
      return [];
    }
    if (sql.includes('pg_advisory_xact_lock')) {
      throw new QueryFailedError(sql, params, Object.assign(new Error('lock timeout'), { code: '55P03' }));
    }
    return [{ auth_kdf: {}, confirm_public_key: Buffer.alloc(32) }];
  };
  const source = {
    query,
    transaction: (work: (tx: { query: typeof query }) => Promise<unknown>) => work({ query }),
  } as unknown as DataSource;
  return { timeouts, source };
}

const answerOf = (work: Promise<unknown>) =>
  work.then(
    () => null,
    (error: HttpException) => [error.getStatus(), (error.getResponse() as { code: string }).code],
  );

describe('the locks of an EVM payment', () => {
  it('are waited for so shortly that a request stays within its maximum, and a busy one is refused', async () => {
    const { timeouts, source } = lockedDatabase();
    const work = jest.fn();
    expect(await answerOf(new EvmPaymentStore(source).underLock('Base', ADDRESS, work))).toEqual([
      503,
      'SpendLockBusy',
    ]);
    expect(work).not.toHaveBeenCalled();
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0] * WAITS).toBeLessThan(MAXIMUM_MS);
  });

  it.each(['passkey', 'password'])('are as short at the begin of its confirmation by %s', async (kind) => {
    const { timeouts, source } = lockedDatabase();
    const credentials = {
      findBy: async () => [{ credentialId: 'AQID', transports: '[]', revokedAt: null as Date | null }],
    };
    const passkeys = new PasskeyService(
      credentials as never,
      {} as never,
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
    const begin = (target: ConfirmationTarget) => answerOf(confirmations.begin('account', 'session', null, target));
    expect(await begin(EVM)).toEqual([503, 'ChallengeLockBusy']);
    expect(timeouts[0] * WAITS).toBeLessThan(MAXIMUM_MS);
    // Every other begin waits as before.
    expect(await begin(BITCOIN)).toEqual([503, 'ChallengeLockBusy']);
    expect(timeouts.slice(1)).toEqual([CHALLENGE_LOCK_TIMEOUT_MS]);
  });
});
