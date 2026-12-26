import { createHash } from 'node:crypto';
import { BOLT11_TIMESTAMP, bech32Encode, bolt11Invoice, expiryField, hashField } from '../spark/bolt11.fixtures';

/** Bytes as five-bit words with zero padding (BIP-173 `convertbits(8, 5, pad)`). */
export function bytesToWords(bytes: Uint8Array): number[] {
  const words: number[] = [];
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((accumulator >> bits) & 31);
    }
  }
  if (bits > 0) {
    words.push((accumulator << (5 - bits)) & 31);
  }
  return words;
}

/** The LNURL of `url` in upper case, as DFX writes it (`LightningHelper.encodeLnurl`). */
export function encodeLnurl(url: string): string {
  return bech32Encode('lnurl', bytesToWords(new TextEncoder().encode(url))).toUpperCase();
}

export const LINK_ID = 'pl_8sJ2Kd9fQ1';
export const LINK = `https://api.dfx.swiss/v1/lnurlp/${LINK_ID}`;
export const CALLBACK = `https://api.dfx.swiss/v1/lnurlp/cb/${LINK_ID}`;
export const METADATA = '[["text/plain","Coffeeshop - CHF 4.5"]]';
export const PAYMENT_HASH = '11'.repeat(32);
export const QUOTE_ID = 'plq_Qe91Hf0Tz7';
/** Ten minutes after the invoices of the fixtures were made: they and the quote are still valid. */
export const NOW = (BOLT11_TIMESTAMP + 600) * 1000;
export const QUOTE_EXPIRATION = new Date((BOLT11_TIMESTAMP + 900) * 1000).toISOString();
/** 5742 sats: 5 742 000 msat. */
export const SATS = 5742;

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * A BOLT11 of the form DFX's callback answers: the amount in nano-bitcoin (100 msat each), the payment hash, the
 * description hash of `metadata`, and an expiry of `expiry` seconds.
 */
export function dfxInvoice(
  options: { sats?: number; metadata?: string; hrp?: string; expiry?: number; paymentHash?: string | null } = {},
): string {
  const sats = options.sats ?? SATS;
  const paymentHash = options.paymentHash === undefined ? PAYMENT_HASH : options.paymentHash;
  return bolt11Invoice({
    hrp: options.hrp ?? `lnbc${sats * 10}n`,
    fields: [
      ...(paymentHash === null ? [] : [hashField('p', paymentHash)]),
      hashField('h', sha256Hex(options.metadata ?? METADATA)),
      expiryField(options.expiry ?? 3600),
    ],
  });
}

/** The pay request of a DFX payment link (docs/payment-links.md, 6.4), with `overrides`. */
export function ocpPayRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: LINK_ID,
    externalId: 'INV-1001/4.50CHF',
    mode: 'Multiple',
    tag: 'payRequest',
    callback: CALLBACK,
    minSendable: SATS * 1000,
    maxSendable: SATS * 1000,
    metadata: METADATA,
    payerData: { refund: { mandatory: false }, wallet: { mandatory: false } },
    displayName: 'Coffeeshop',
    standard: 'OpenCryptoPay',
    possibleStandards: ['OpenCryptoPay', 'LightningBolt11', 'PayToAddress'],
    displayQr: true,
    recipient: { name: 'Coffeeshop GmbH', address: { city: 'Zug', country: 'CH' } },
    route: 'Coffeeshop',
    quote: { id: QUOTE_ID, expiration: QUOTE_EXPIRATION, payment: 'plp_3Hf72Kd0Za' },
    requestedAmount: { asset: 'CHF', amount: 4.5 },
    transferAmounts: [
      { method: 'Lightning', minFee: 0, assets: [{ asset: 'BTC', amount: '0.00005742' }], available: true },
      {
        method: 'Polygon',
        minFee: 0.01,
        assets: [
          { asset: 'ZCHF', amount: '4.50' },
          { asset: 'USDT', amount: '5.07' },
        ],
        available: true,
      },
      { method: 'Bitcoin', minFee: 2, assets: [{ asset: 'BTC', amount: '0.00005742' }], available: true },
    ],
    ...overrides,
  };
}

/** A plain LNURL-pay answer (LUD-06) with a range. */
export function plainPayRequest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tag: 'payRequest',
    callback: CALLBACK,
    minSendable: 1000,
    maxSendable: 100_000_000,
    metadata: METADATA,
    ...overrides,
  };
}
