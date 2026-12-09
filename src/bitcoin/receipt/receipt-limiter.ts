import { Injectable } from '@nestjs/common';
import { SlidingWindowLimiter } from '../../common/sliding-window-limiter';
import { walletError } from '../../common/wallet-error';

/**
 * Receipt requests per wallet account and minute, in each running instance. One request reads one transaction and a
 * few price rows and renders a PDF in the process; a person downloads a receipt at a time, so 10 per minute serves
 * that and bounds the rendering one account can cause.
 */
export const RECEIPT_REQUESTS_PER_WINDOW = 10;
export const RECEIPT_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the receipt limiter of one instance; the least recently used one is dropped beyond. */
export const RECEIPT_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * The per-account budget of the receipt routes in this instance, one for all three: `GET
 * /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt` and, through BusinessReceiptModule, `GET
 * /v1/wallet/history/:id/receipt` and `GET /v1/wallet/history/export/cointracking`.
 */
@Injectable()
export class ReceiptLimiter {
  readonly limiter = new SlidingWindowLimiter(
    RECEIPT_REQUESTS_PER_WINDOW,
    RECEIPT_WINDOW_MS,
    RECEIPT_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `ReceiptRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'ReceiptRateLimited');
    }
  }
}
