import { walletError } from '../common/wallet-error';
import { DEFAULT_RECEIPT_LANGUAGE, RECEIPT_LANGUAGES, ReceiptLanguage } from './receipt-document';

/**
 * The `language` of a receipt request: absent is English; otherwise exactly `de`, `en`, `fr`, or `it`. Throws 400
 * `LanguageInvalid` for anything else (also a repeated parameter, which Express gives as an array).
 */
export function parseReceiptLanguage(raw: unknown): ReceiptLanguage {
  if (raw === undefined) {
    return DEFAULT_RECEIPT_LANGUAGE;
  }
  if (typeof raw !== 'string' || !(RECEIPT_LANGUAGES as readonly string[]).includes(raw)) {
    throw walletError(400, 'LanguageInvalid');
  }
  return raw as ReceiptLanguage;
}
