import { bech32Residue, bech32Words } from '../addresses/spark-address';
import { SPARK_NETWORKS } from './spark-network';

/**
 * What this service reads from a BOLT11 invoice (lightning/bolts, 11-payment-encoding.md): its network, amount,
 * timestamp, expiry, payment hash and description hash. The decoder is pure and checks the form only: the bech32
 * checksum, the prefix, the amount, and that the tagged fields fill the data exactly. It verifies no signature and asks
 * for no field (payment secret, features); the SDK in the sync service does that when it prepares the payment.
 */
export type Bolt11Invoice = {
  /** The invoice in lower case, as it is stored and compared. */
  invoice: string;
  /** `ln` and the prefix of the Bitcoin network, for example `lnbc` (`SparkNetwork.invoicePrefix`). */
  prefix: string;
  /** The amount in millisatoshi, or null for an invoice without an amount. */
  amountMsat: bigint | null;
  /** When the invoice was made, Unix seconds. */
  timestamp: number;
  /** How long it is valid from then: its `x` field, 3600 seconds without one. */
  expirySeconds: number;
  /** The first `p` field of 52 words (256 bits), lower-case hex; null without one. */
  paymentHash: string | null;
  /** The first `h` field of 52 words: the SHA-256 of the description, lower-case hex (LUD-06); null without one. */
  descriptionHash: string | null;
};

/** 21 million BTC in millisatoshi: no invoice can ask for more. */
const MAX_MSAT = 2_100_000_000_000_000_000n;
/** BOLT11: an invoice without an `x` field expires after one hour. */
export const BOLT11_DEFAULT_EXPIRY_SECONDS = 3600;
/** A longer expiry is held at 100 years, so the time an invoice expires is always a date. */
export const BOLT11_MAX_EXPIRY_SECONDS = 100 * 365 * 24 * 60 * 60;

const TIMESTAMP_WORDS = 7;
/** 64 bytes r || s and the recovery id: 520 bits. */
const SIGNATURE_WORDS = 104;
const CHECKSUM_WORDS = 6;
const MIN_DATA_WORDS = TIMESTAMP_WORDS + SIGNATURE_WORDS + CHECKSUM_WORDS;
const BECH32_RESIDUE = 1;
/** The tag `x` (expiry) as a five-bit word. */
const EXPIRY_TAG = 6;
/** The tags `p` (payment hash) and `h` (description hash) as five-bit words. */
const PAYMENT_HASH_TAG = 1;
const DESCRIPTION_HASH_TAG = 23;
/** A 256-bit hash in five-bit words; BOLT11 tells readers to skip a `p` or `h` field of another length. */
const HASH_WORDS = 52;
/** Words of a tagged field before its data: the tag and the length in two words. */
const FIELD_HEADER_WORDS = 3;

/** Millisatoshi per unit of the amount: whole bitcoin without a multiplier, then milli, micro and nano. */
const MSAT_PER_UNIT: Readonly<Record<string, bigint>> = Object.freeze({
  '': 100_000_000_000n,
  m: 100_000_000n,
  u: 100_000n,
  n: 100n,
});

// The longest prefix first, so `lnbcrt` is not read as `lnbc` and `lntbs` not as `lntb`. The amount has no leading
// zero; the separator is the last `1`, so the prefix and the amount are everything before it.
const PREFIXES = SPARK_NETWORKS.map((network) => network.invoicePrefix).sort((a, b) => b.length - a.length);
const HRP = new RegExp(`^(${PREFIXES.join('|')})(?:([1-9][0-9]*)([munp]?))?$`);

/** The amount of the human-readable part in millisatoshi; undefined when it is no whole number of them or too large. */
function amountMsat(digits: string, multiplier: string): bigint | undefined {
  const amount = BigInt(digits);
  let msat: bigint;
  if (multiplier === 'p') {
    // A pico-bitcoin is a tenth of a millisatoshi: the last digit must be 0.
    if (amount % 10n !== 0n) {
      return undefined;
    }
    msat = amount / 10n;
  } else {
    msat = amount * MSAT_PER_UNIT[multiplier];
  }
  return msat <= MAX_MSAT ? msat : undefined;
}

/** 52 five-bit words as the 32 bytes they carry (the last four bits are padding), lower-case hex. */
function hashHex(words: readonly number[]): string {
  let bits = 0n;
  for (const word of words) {
    bits = (bits << 5n) | BigInt(word);
  }
  return (bits >> 4n).toString(16).padStart(64, '0');
}

type TaggedFields = { expirySeconds: number; paymentHash: string | null; descriptionHash: string | null };

/**
 * Walks the tagged fields (`words` without timestamp, signature and checksum) and answers the first expiry (or the
 * default) and the first payment and description hash of the right length; undefined when a field runs past the end,
 * so the data is no list of tagged fields.
 */
function taggedFields(fields: readonly number[]): TaggedFields | undefined {
  let expiry: number | undefined;
  let paymentHash: string | null = null;
  let descriptionHash: string | null = null;
  let index = 0;
  while (index < fields.length) {
    if (index + FIELD_HEADER_WORDS > fields.length) {
      return undefined;
    }
    const tag = fields[index];
    const length = fields[index + 1] * 32 + fields[index + 2];
    const start = index + FIELD_HEADER_WORDS;
    index = start + length;
    if (index > fields.length) {
      return undefined;
    }
    const data = fields.slice(start, index);
    if (tag === EXPIRY_TAG && expiry === undefined) {
      expiry = 0;
      for (const word of data) {
        expiry = Math.min(expiry * 32 + word, BOLT11_MAX_EXPIRY_SECONDS);
      }
    } else if (tag === PAYMENT_HASH_TAG && paymentHash === null && length === HASH_WORDS) {
      paymentHash = hashHex(data);
    } else if (tag === DESCRIPTION_HASH_TAG && descriptionHash === null && length === HASH_WORDS) {
      descriptionHash = hashHex(data);
    }
  }
  return { expirySeconds: expiry ?? BOLT11_DEFAULT_EXPIRY_SECONDS, paymentHash, descriptionHash };
}

/**
 * Decodes a BOLT11 invoice of any known network, given in lower case without a `lightning:` prefix; undefined for
 * everything else. Never throws.
 */
export function decodeBolt11(lower: string): Bolt11Invoice | undefined {
  const separator = lower.lastIndexOf('1');
  const hrp = HRP.exec(lower.slice(0, Math.max(separator, 0)));
  const words = bech32Words(lower.slice(separator + 1));
  if (!hrp || !words || words.length < MIN_DATA_WORDS || bech32Residue(hrp[0], words) !== BECH32_RESIDUE) {
    return undefined;
  }
  const amount = hrp[2] === undefined ? null : amountMsat(hrp[2], hrp[3]);
  const tagged = taggedFields(words.slice(TIMESTAMP_WORDS, words.length - SIGNATURE_WORDS - CHECKSUM_WORDS));
  if (amount === undefined || tagged === undefined) {
    return undefined;
  }
  return {
    invoice: lower,
    prefix: hrp[1],
    amountMsat: amount,
    // 35 bits: always a safe integer.
    timestamp: words.slice(0, TIMESTAMP_WORDS).reduce((time, word) => time * 32 + word, 0),
    ...tagged,
  };
}

/**
 * The amount in whole sats, or null for an invoice without one. An amount that is no whole number of sats (BOLT11
 * counts millisatoshi) is rounded up: that many sats always cover it.
 */
export function bolt11AmountSats(invoice: Bolt11Invoice): number | null {
  return invoice.amountMsat === null ? null : Number((invoice.amountMsat + 999n) / 1000n);
}

/** When the invoice expires: from then on it can no longer be paid. */
export function bolt11ExpiresAt(invoice: Bolt11Invoice): Date {
  return new Date((invoice.timestamp + invoice.expirySeconds) * 1000);
}
