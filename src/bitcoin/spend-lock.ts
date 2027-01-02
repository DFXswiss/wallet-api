import { DataSource, EntityManager, QueryFailedError } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { SPEND_LOCK_TIMEOUT_MS } from './bitcoin-limits';

/** SQLSTATE of a lock wait that ran past `lock_timeout`. */
const LOCK_NOT_AVAILABLE = '55P03';

/** `Retry-After` of 503 `SpendLockBusy`, on every route that takes the lock. */
const RETRY_AFTER_SECONDS = 5;

/** Advisory lock of the prepared payments of one wallet account (the cap of live prepares). */
export const BITCOIN_PREPARE_ADVISORY_LOCK = 481201003;

/** Advisory lock of the spendable outputs of one blockchain: prepare reserves and submit queues under it. */
export const BITCOIN_SPEND_ADVISORY_LOCK = 481201006;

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
    return await dataSource.transaction(async (manager) => {
      await manager.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockTimeoutMs}ms`]);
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
  } catch (error) {
    if (error instanceof QueryFailedError && (error.driverError as { code?: string }).code === LOCK_NOT_AVAILABLE) {
      throw walletError(503, 'SpendLockBusy', { retryAfter: RETRY_AFTER_SECONDS });
    }
    throw error;
  }
}
