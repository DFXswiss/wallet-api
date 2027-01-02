import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { SPEND_LOCK_TIMEOUT_MS } from './bitcoin-limits';

/** SQLSTATE of a lock wait that ran past `lock_timeout`. */
const LOCK_NOT_AVAILABLE = '55P03';

/** `Retry-After` of 503 `SpendLockBusy`, on every route that takes the lock. */
const RETRY_AFTER_SECONDS = 5;

/** Advisory lock of the prepared payments of one wallet account (what ends them, and the cap of live prepares). */
export const BITCOIN_PREPARE_ADVISORY_LOCK = 481201003;

/** Advisory lock of the spendable outputs of one blockchain: prepare reserves and submit queues under it. */
export const BITCOIN_SPEND_ADVISORY_LOCK = 481201006;

/** Whether a statement failed because a lock was not free within the time of {@link setLockTimeout}. */
export const isLockTimeout = (error: unknown): boolean =>
  error instanceof QueryFailedError && (error.driverError as { code?: string }).code === LOCK_NOT_AVAILABLE;

/** Lets every later statement of the transaction of `manager` wait at most `waitMs` for each lock. */
export async function setLockTimeout(manager: EntityManager, waitMs: number): Promise<void> {
  await manager.query(`SELECT set_config('lock_timeout', $1, true)`, [`${waitMs}ms`]);
}

/**
 * {@link spendLockedTransaction} for work no request waits for: a lock that is not free in time fails with the error of
 * the database ({@link isLockTimeout}).
 */
export function underLocks<T>(
  dataSource: DataSource,
  blockchain: string,
  walletAccountId: string | null,
  work: (manager: EntityManager) => Promise<T>,
  lockTimeoutMs: number,
): Promise<T> {
  return dataSource.transaction(async (manager) => {
    await setLockTimeout(manager, lockTimeoutMs);
    if (walletAccountId !== null) {
      await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
        BITCOIN_PREPARE_ADVISORY_LOCK,
        walletAccountId,
      ]);
    }
    await manager.query('SELECT pg_advisory_xact_lock($1::integer, hashtext($2))', [
      BITCOIN_SPEND_ADVISORY_LOCK,
      blockchain,
    ]);
    return work(manager);
  });
}

/**
 * Runs `work` in one database transaction under the spend lock of the blockchain, and first under the lock of the
 * account when one is named. A lock that is not free within `lockTimeoutMs` answers 503 `SpendLockBusy`, and nothing is
 * written. The lock of an account's wallets (`lockWallets`) is taken after these two, never before.
 */
export async function spendLockedTransaction<T>(
  dataSource: DataSource,
  blockchain: string,
  walletAccountId: string | null,
  work: (manager: EntityManager) => Promise<T>,
  lockTimeoutMs = SPEND_LOCK_TIMEOUT_MS,
): Promise<T> {
  try {
    return await underLocks(dataSource, blockchain, walletAccountId, work, lockTimeoutMs);
  } catch (error) {
    if (isLockTimeout(error)) {
      throw walletError(503, 'SpendLockBusy', { retryAfter: RETRY_AFTER_SECONDS });
    }
    throw error;
  }
}
