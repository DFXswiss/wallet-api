/**
 * What a resolved LNURL-pay target hands the app and the device (docs/spark-scan-to-pay.md, sections 2 and 3): the
 * values the device checks before it signs. What the user is shown the device takes from the scanned text and from the
 * metadata text the invoice binds, not from the offer's `host`, `merchant`, `fiat` or `description` (section 2). The
 * sync service writes it; the endpoints only read it.
 */
export type ScanToPayOffer = {
  /** `openCryptoPay` for a DFX payment link (a pay request with a quote and transfer amounts). */
  kind: 'openCryptoPay' | 'lnurlPay' | 'lightningAddress';
  /** For a Lightning address: the address in lower case. */
  address?: string;
  /** The URL of the pay request as the scanned text names it. */
  link: string;
  /** Host (and port) of `link`. The device does not show it: it shows the host of the scanned text. */
  host: string;
  /**
   * The DFX link or payment id of the callback (`…/lnurlp/cb/<id>`). The device does not read it: it takes host and
   * link id from the scanned text and only the quote id from the offer.
   */
  linkId?: string;
  /** The callback URL of the pay request, as it answered it. */
  callback: string;
  /** The `metadata` of the pay request exactly as it came: the input of the invoice's description hash (LUD-06). */
  metadata: string;
  /** The `text/plain` entry of `metadata`: what the merchant says the payment is for. */
  description: string;
  /**
   * Names the pay request gives (DFX: `displayName`, `recipient.name`). The device does not show them: it shows payee
   * and fiat amount only from the metadata text of a DFX payment link of a host on its own list, and none otherwise.
   */
  merchant?: { displayName?: string; recipientName?: string };
  /** Smallest and largest amount, millisatoshi; equal for a fixed amount. */
  minSendableMsat: number;
  maxSendableMsat: number;
  /** OpenCryptoPay: the quote the invoice belongs to. */
  quote?: { id: string; expiresAt: string; paymentId?: string };
  /** OpenCryptoPay: the requested amount in fiat. The device does not show it (see `merchant`). */
  fiat?: { asset: string; amount: number };
  /** The invoice of the callback, checked: amount, description hash, network and expiry. */
  invoice?: {
    bolt11: string;
    amountMsat: number;
    amountSats: number;
    expiresAt: string;
    paymentHash: string;
    descriptionHash: string;
  };
  /** The earliest of the quote's and the invoice's expiry. */
  expiresAt?: string;
};

/**
 * Why a target was not resolved. `noLightning` (an OpenCryptoPay link without an available Lightning method) and
 * `notPayRequest` (LNURL-withdraw, -auth, -channel) are the wallet's "not supported" states; `amountChanged` comes
 * with the offer of the new amount.
 */
export const LNURL_FAILURES = [
  'hostNotAllowed',
  'notPayRequest',
  'malformedAnswer',
  'refused',
  'nothingToPay',
  'unreachable',
  'noLightning',
  'expired',
  'amountChanged',
  'amountOutOfRange',
  'invoiceMismatch',
] as const;

export type LnurlFailure = (typeof LNURL_FAILURES)[number];

export type LnurlResolution =
  | { status: 'invoice'; offer: ScanToPayOffer & { invoice: NonNullable<ScanToPayOffer['invoice']> } }
  | { status: 'amountRequired'; offer: ScanToPayOffer }
  | { status: 'failed'; code: LnurlFailure; offer?: ScanToPayOffer };
