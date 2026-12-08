import { WALLET_ERROR_CATALOG } from '../src/common/wallet-error-catalog';

/**
 * The error body the service answers for `code`: `message` repeats the code, and a code of the payment routes' catalog
 * adds its `userMessage` and `retryable`.
 */
export function errorBody(statusCode: number, code: string): Record<string, unknown> {
  const entry = WALLET_ERROR_CATALOG[code];
  return entry
    ? { statusCode, code, message: code, userMessage: entry.userMessage, retryable: entry.retryable }
    : { statusCode, code, message: code };
}
