/**
 * A BIP-21 payment URI, `bitcoin:<address>?amount=<BTC>&lightning=<invoice>`, as far as the wallet reads it. Pure: it
 * splits the text and converts the amount, and checks neither the address nor the invoice.
 */
export type Bip21Uri = {
  /** The text between the scheme and the query; empty when the URI names only a Lightning invoice. */
  address: string;
  /** `amount` in sats, or null without one (also for an amount of zero). */
  amountSats: number | null;
  /** `lightning`: what a unified QR code carries for a Lightning payment, or null. */
  lightning: string | null;
  /** True when the URI has a `req-` parameter: BIP-21 says a client that does not know it must not pay. */
  unknownRequired: boolean;
};

/** 21 million BTC in sats. */
const MAX_SATS = 2_100_000_000_000_000n;
const SCHEME = /^bitcoin:/i;
/** BIP-21: digits with an optional decimal point, in bitcoin. At least one digit; no sign, no exponent. */
const AMOUNT = /^(?=.*[0-9])([0-9]*)(?:\.([0-9]*))?$/;
const SATS_DECIMALS = 8;

/** True for a BIP-21 URI, whatever follows the scheme. */
export function isBip21(text: string): boolean {
  return SCHEME.test(text);
}

/**
 * The amount in sats, converted digit by digit (never through a float); undefined when the text is no decimal number,
 * has more than eight decimal places that count, or is more than all bitcoin.
 */
export function bip21AmountSats(text: string): number | undefined {
  const match = AMOUNT.exec(text);
  if (!match) {
    return undefined;
  }
  const fraction = match[2] ?? '';
  if (/[1-9]/.test(fraction.slice(SATS_DECIMALS))) {
    return undefined;
  }
  const sats = BigInt(`${match[1]}${fraction.slice(0, SATS_DECIMALS).padEnd(SATS_DECIMALS, '0')}`);
  return sats <= MAX_SATS ? Number(sats) : undefined;
}

/**
 * Parses a BIP-21 URI. Parameter names are compared without letter case (a QR code may be all upper case), values are
 * percent-decoded. Undefined when the text is no BIP-21 URI or is malformed: a value that cannot be decoded, an
 * `amount` or `lightning` given twice, or an `amount` that is no exact number of sats.
 */
export function parseBip21(text: string): Bip21Uri | undefined {
  if (!isBip21(text)) {
    return undefined;
  }
  const rest = text.replace(SCHEME, '');
  const mark = rest.indexOf('?');
  const uri: Bip21Uri = {
    address: mark < 0 ? rest : rest.slice(0, mark),
    amountSats: null,
    lightning: null,
    unknownRequired: false,
  };
  const seen = new Set<string>();
  for (const part of mark < 0 ? [] : rest.slice(mark + 1).split('&')) {
    const equals = part.indexOf('=');
    const key = (equals < 0 ? part : part.slice(0, equals)).toLowerCase();
    let value: string;
    try {
      value = decodeURIComponent(equals < 0 ? '' : part.slice(equals + 1));
    } catch {
      return undefined;
    }
    if (key.startsWith('req-')) {
      uri.unknownRequired = true;
    }
    if (key !== 'amount' && key !== 'lightning') {
      continue;
    }
    if (seen.has(key)) {
      return undefined;
    }
    seen.add(key);
    if (key === 'lightning') {
      uri.lightning = value;
      continue;
    }
    const sats = bip21AmountSats(value);
    if (sats === undefined) {
      return undefined;
    }
    uri.amountSats = sats > 0 ? sats : null;
  }
  return uri;
}
