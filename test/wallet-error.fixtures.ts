import { WALLET_ERROR_CATALOG } from '../src/common/wallet-error-catalog';

/**
 * The error body the service answers for `code`: a code of the payment routes' catalog carries its user sentence and
 * `retryable`, any other code repeats itself in `message`.
 */
export function errorBody(statusCode: number, code: string): Record<string, unknown> {
  const entry = WALLET_ERROR_CATALOG[code];
  return entry
    ? { statusCode, code, message: entry.message, retryable: entry.retryable }
    : { statusCode, code, message: code };
}
