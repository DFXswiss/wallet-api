/**
 * BOLT11-shaped strings for the destination checks: a human-readable part and data words with a valid bech32 checksum.
 * The words carry no real invoice (the checks look at the form only; the SDK reads the content in the sync service).
 */
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    GENERATOR.forEach((generator, i) => {
      if ((top >>> i) & 1) {
        checksum ^= generator;
      }
    });
  }
  return checksum;
}

function hrpExpand(hrp: string): number[] {
  const codes = [...hrp].map((char) => char.charCodeAt(0));
  return [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31)];
}

/** `hrp` + `1` + `dataWords` words + a bech32 (constant 1) or bech32m checksum. */
export function bech32String(hrp: string, dataWords: number, constant = 1): string {
  const words = Array.from({ length: dataWords }, (_, index) => (index * 7 + 3) % 32);
  const mod = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ constant;
  const checksum = Array.from({ length: 6 }, (_, index) => (mod >> (5 * (5 - index))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => CHARSET[word]).join('')}`;
}

/** A mainnet BOLT11 invoice of the shortest valid length (timestamp and signature, no tagged fields). */
export const BOLT11_INVOICE = bech32String('lnbc10u', 7 + 104);
