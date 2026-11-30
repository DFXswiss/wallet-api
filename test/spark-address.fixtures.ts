// A test-side bech32/bech32m encoder, written independently of src/addresses/spark-address.ts. It is anchored to the
// published vectors of BIP-173 and BIP-350 in test/spark-address.spec.ts before it builds any Spark address.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

export const BECH32_CONST = 1;
export const BECH32M_CONST = 0x2bc830a3;

function polymod(values: number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    GENERATOR.forEach((generator, i) => {
      if ((top >>> i) & 1) {
        chk ^= generator;
      }
    });
  }
  return chk;
}

function hrpExpand(hrp: string): number[] {
  const high = [...hrp].map((char) => char.charCodeAt(0) >> 5);
  const low = [...hrp].map((char) => char.charCodeAt(0) & 31);
  return [...high, 0, ...low];
}

/** 8-bit bytes into 5-bit words, padding the last word with zero bits. */
export function toWords(bytes: ArrayLike<number>): number[] {
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < bytes.length; i++) {
    acc = (acc << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >> bits) & 31);
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) {
    words.push((acc << (5 - bits)) & 31);
  }
  return words;
}

export function encodeWords(hrp: string, words: number[], constant = BECH32M_CONST): string {
  const mod = polymod([...hrpExpand(hrp), ...words, 0, 0, 0, 0, 0, 0]) ^ constant;
  const checksum = [0, 1, 2, 3, 4, 5].map((i) => (mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => CHARSET[word]).join('')}`;
}

export function hex(value: string): number[] {
  return [...Buffer.from(value, 'hex')];
}

/** The protobuf `SparkAddress { identity_public_key = 1 }`: tag 0x0a, length, key bytes. */
export function sparkPayload(keyHex: string): number[] {
  const key = hex(keyHex);
  return [0x0a, key.length, ...key];
}

export function encodeSpark(payload: number[], hrp = 'spark', constant = BECH32M_CONST): string {
  return encodeWords(hrp, toWords(payload), constant);
}

export function sparkAddress(keyHex: string): string {
  return encodeSpark(sparkPayload(keyHex));
}

/** secp256k1 generator G, compressed. */
export const KEY_G = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
/** -G: the same x with odd y. */
export const KEY_MINUS_G = '0379be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
/** 2G, compressed. */
export const KEY_2G = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
/** 3G, compressed. */
export const KEY_3G = '02f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9';

export const VALID_SPARK_ADDRESS = sparkAddress(KEY_G);
