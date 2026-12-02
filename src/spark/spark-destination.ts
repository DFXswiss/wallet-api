import { bech32Residue, bech32Words, decodeSparkAddress } from '../addresses/spark-address';

/**
 * What a Spark send may go to: a mainnet Spark address or a mainnet BOLT11 invoice. Both carry everything the SDK needs
 * to pay them, so preparing the send reaches only the Spark operators and the SSP. A Lightning address, an LNURL or a
 * BIP-21 URI would make the SDK fetch data from a third-party server first, which the architecture rule leaves to the
 * sync service's own lookups (docs/architecture-rule.md); they are refused before a request is stored.
 */
export type SparkDestination = { kind: 'sparkAddress' | 'bolt11'; destination: string };

// `ln` + `bc` (mainnet) + an optional amount with its multiplier; the separator is the last `1`.
const BOLT11_HRP = /^lnbc(?:[0-9]+[munp]?)?$/;
// Timestamp (7 words), signature with recovery id (104 words) and checksum (6 words) at least.
const BOLT11_MIN_DATA_WORDS = 7 + 104 + 6;
const BECH32_RESIDUE = 1;

function bolt11(lower: string): boolean {
  const separator = lower.lastIndexOf('1');
  const hrp = lower.slice(0, separator);
  const words = bech32Words(lower.slice(separator + 1));
  return (
    separator > 0 &&
    BOLT11_HRP.test(hrp) &&
    words !== undefined &&
    words.length >= BOLT11_MIN_DATA_WORDS &&
    bech32Residue(hrp, words) === BECH32_RESIDUE
  );
}

/**
 * Classifies what the user pasted or scanned (surrounding white space and a `lightning:` prefix are dropped; an invoice
 * may be all upper case, as in QR codes). Undefined for everything else.
 */
export function classifySparkDestination(raw: string): SparkDestination | undefined {
  const text = raw.trim().replace(/^lightning:/i, '');
  if (decodeSparkAddress(text)) {
    return { kind: 'sparkAddress', destination: text };
  }
  const lower = text.toLowerCase();
  // bech32 is either all lower or all upper case; mixed case is refused.
  if ((text === lower || text === text.toUpperCase()) && bolt11(lower)) {
    return { kind: 'bolt11', destination: lower };
  }
  return undefined;
}
