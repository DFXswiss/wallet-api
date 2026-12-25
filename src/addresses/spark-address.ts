import { walletError } from '../common/wallet-error';
import { SPARK_NETWORKS, SparkNetwork, sparkNetwork } from '../spark/spark-network';

/**
 * Spark addresses follow the rules of `decodeSparkAddress` in DFXswiss/packages (`@dfx.swiss/wallet`): Spark runs on
 * mainnet in every DFX environment (`sparkNetwork`), so only the lower-case bech32m prefix `spark1` is accepted. The
 * payload must be exactly the protobuf `SparkAddress { identity_public_key = 1 }` with a 33-byte compressed secp256k1
 * key and no other field: invoice fields and signatures are refused, as are the test prefixes (`sparkt`, `sparkrt`,
 * `sparks`, `sparkl`) and the legacy `sp1` form. `sparkAddressNetwork` tells an address of a test network from text
 * that is no Spark address at all.
 */
export const SPARK_MAINNET_HRP = sparkNetwork().addressHrps[0];

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
const BECH32M_CONST = 0x2bc830a3;
const CHECKSUM_WORDS = 6;

const IDENTITY_KEY_LENGTH = 33;
// Protobuf field 1 (identity_public_key), wire type 2 (length-delimited): tag 0x0a, then the length 0x21.
const PAYLOAD_TAG = 0x0a;
const PAYLOAD_HEADER_LENGTH = 2;
const PAYLOAD_LENGTH = PAYLOAD_HEADER_LENGTH + IDENTITY_KEY_LENGTH;
// 35 bytes are 280 bits, exactly 56 five-bit words, so a valid address has no padding bits at all.
const DATA_WORDS = (PAYLOAD_LENGTH * 8) / 5;

/** `spark1` + 56 data words + 6 checksum words: 68 characters. */
export const SPARK_ADDRESS_LENGTH = SPARK_MAINNET_HRP.length + 1 + DATA_WORDS + CHECKSUM_WORDS;

const SECP256K1_P = 2n ** 256n - 2n ** 32n - 977n;

export type SparkAddress = {
  /** The address as given; it is already canonical, because only lower case is accepted. */
  address: string;
  /** The compressed identity public key, hex. */
  identityPublicKey: string;
};

function polymod(values: readonly number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < GENERATOR.length; i++) {
      if ((top >>> i) & 1) {
        checksum ^= GENERATOR[i];
      }
    }
  }
  return checksum;
}

function hrpExpand(hrp: string): number[] {
  const codes = [...hrp].map((char) => char.charCodeAt(0));
  return [...codes.map((code) => code >> 5), 0, ...codes.map((code) => code & 31)];
}

/** The bech32 checksum residue of `hrp` and its data words: 1 for bech32 (BIP-173), BECH32M_CONST for bech32m. */
export function bech32Residue(hrp: string, words: readonly number[]): number {
  return polymod([...hrpExpand(hrp), ...words]);
}

/** The five-bit words of a lower-case bech32 data part, or undefined when a character is not in the charset. */
export function bech32Words(data: string): number[] | undefined {
  const words: number[] = [];
  for (const char of data) {
    const word = CHARSET.indexOf(char);
    if (word < 0) {
      return undefined;
    }
    words.push(word);
  }
  return words;
}

/** Exactly DATA_WORDS words into PAYLOAD_LENGTH bytes; the bit counts match, so nothing is left over. */
function wordsToPayload(words: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(PAYLOAD_LENGTH);
  let accumulator = 0;
  let bits = 0;
  let index = 0;
  for (const word of words) {
    accumulator = ((accumulator << 5) | word) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index++] = (accumulator >> bits) & 0xff;
    }
  }
  return bytes;
}

function modPow(base: bigint, exponent: bigint, modulus: bigint): bigint {
  let result = 1n;
  let factor = base % modulus;
  let remaining = exponent;
  while (remaining > 0n) {
    if ((remaining & 1n) === 1n) {
      result = (result * factor) % modulus;
    }
    factor = (factor * factor) % modulus;
    remaining >>= 1n;
  }
  return result;
}

/** True when x is a field element and x³ + 7 is a square mod p (Euler's criterion), i.e. a curve point has this x. */
function isSecp256k1X(xBytes: Uint8Array): boolean {
  const x = BigInt(`0x${Buffer.from(xBytes).toString('hex')}`);
  if (x >= SECP256K1_P) {
    return false;
  }
  const rhs = (modPow(x, 3n, SECP256K1_P) + 7n) % SECP256K1_P;
  return modPow(rhs, (SECP256K1_P - 1n) / 2n, SECP256K1_P) === 1n;
}

/** Decodes a Spark address with the prefix `hrp`, or returns undefined for anything else. Never throws. */
function decodeWithHrp(hrp: string, raw: unknown): SparkAddress | undefined {
  // The exact length comes first, so an oversized string never reaches the decoder. It also refuses every other
  // prefix and every payload that carries more than the identity key (invoice fields, a signature).
  if (
    typeof raw !== 'string' ||
    raw.length !== hrp.length + 1 + DATA_WORDS + CHECKSUM_WORDS ||
    !raw.startsWith(`${hrp}1`)
  ) {
    return undefined;
  }
  // The charset is lower case only and has no `1`, so upper or mixed case and a second separator fail here.
  const words = bech32Words(raw.slice(hrp.length + 1));
  // bech32m only; a bech32 (BIP-173) checksum gives 1 here and is refused.
  if (!words || bech32Residue(hrp, words) !== BECH32M_CONST) {
    return undefined;
  }
  const payload = wordsToPayload(words.slice(0, DATA_WORDS));
  if (payload[0] !== PAYLOAD_TAG || payload[1] !== IDENTITY_KEY_LENGTH) {
    return undefined;
  }
  const key = payload.subarray(PAYLOAD_HEADER_LENGTH);
  if ((key[0] !== 0x02 && key[0] !== 0x03) || !isSecp256k1X(key.subarray(1))) {
    return undefined;
  }
  return { address: raw, identityPublicKey: Buffer.from(key).toString('hex') };
}

/** Decodes a mainnet Spark address, or returns undefined for anything else. Never throws. */
export function decodeSparkAddress(raw: unknown): SparkAddress | undefined {
  return decodeWithHrp(SPARK_MAINNET_HRP, raw);
}

/**
 * The network whose Spark address `raw` is, by the same rules as `decodeSparkAddress`; undefined when it is a Spark
 * address of no network. Never throws.
 */
export function sparkAddressNetwork(raw: unknown): SparkNetwork | undefined {
  return SPARK_NETWORKS.find((network) => network.addressHrps.some((hrp) => decodeWithHrp(hrp, raw)));
}

/** Returns the address when it is a valid mainnet Spark address; throws 400 `AddressInvalid` otherwise. */
export function assertSparkAddress(raw: unknown): string {
  const decoded = decodeSparkAddress(raw);
  if (!decoded) {
    throw walletError(400, 'AddressInvalid');
  }
  return decoded.address;
}
