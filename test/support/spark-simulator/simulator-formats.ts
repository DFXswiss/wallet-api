import { createHash } from 'node:crypto';
import { secp256k1 } from '@noble/curves/secp256k1';
import { bech32, bech32m } from '@scure/base';

/**
 * The formats the simulator hands out, exactly as on mainnet, because the device checks every one of them against the
 * mainnet rules (`@dfx.swiss/wallet`: `decodeSparkAddress`, `decodeBolt11`, `checkSparkSend`) and wallet-api accepts
 * only those (`src/spark/spark-destination.ts`): plain mainnet Spark addresses (`spark1…`), BOLT11 invoices on Bitcoin
 * mainnet (`lnbc…`), and transfers to the pinned mainnet SSP identity for Lightning. They are formats only: nothing here
 * reaches a network, and no value moves outside the simulator's ledger.
 */

/**
 * The identity public key of the Spark service provider (SSP) on mainnet, as the device pins it
 * (`SPARK_SSP_IDENTITY_PUBLIC_KEY` of `@dfx.swiss/wallet`, from the SDK's `defaultServerConfig('mainnet')`). A Lightning
 * package of the simulator transfers to this key, so the device's receiver check passes; the simulator never contacts
 * the SSP.
 */
export const MAINNET_SSP_IDENTITY_PUBLIC_KEY = '023e33e2920326f64ea31058d44777442d97d7d5cbfcf54e3060bc1695e5261c93';

export function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

/** A deterministic private key of the simulator (its Lightning node); public play-money keys. */
function simulatorKey(label: string): Uint8Array {
  return sha256(`dfx-spark-simulator:v1:${label}`);
}

/**
 * The identity public keys of the SDK's mainnet signing operators, in the order of their identifiers 1, 2, 3, as the
 * device pins them (`SDK_OPERATORS` of `@dfx.swiss/wallet`, the same set for mainnet and regtest): its sign policy
 * refuses a request whose `operatorRecipients` are any other keys, so the simulator offers exactly these.
 */
const MAINNET_OPERATOR_PUBLIC_KEYS = [
  '03dfbdff4b6332c220f8fa2ba8ed496c698ceada563fa01b67d9983bfc5c95e763',
  '03e625e9768651c9be268e287245cc33f96a68ce9141b0b4769205db027ee8ed77',
  '022eda13465a59205413086130a65dc0ed1b8f8e51937043161f8be0c369b1a410',
];

/**
 * The simulated Spark operators: the device encrypts its shares to their keys (`operatorRecipients`). Three operators
 * with threshold 2, as on mainnet, under the public keys of the real operators. The simulator holds none of their
 * private keys and never decrypts a share, and nothing it receives leaves its ledger, so no share reaches an operator.
 */
export const SIMULATED_THRESHOLD = 2;
export const SIMULATED_OPERATORS = MAINNET_OPERATOR_PUBLIC_KEYS.map((key, index) => ({
  id: index,
  identifier: { bytes: [...Buffer.alloc(31), index + 1] },
  publicKey: [...Buffer.from(key, 'hex')],
}));

/** The key the simulated Lightning node signs its invoices with. */
const NODE_KEY = simulatorKey('lightning-node');
export const SIMULATED_NODE_PUBLIC_KEY = Buffer.from(secp256k1.getPublicKey(NODE_KEY, true)).toString('hex');

const SPARK_HRP = 'spark';
// Protobuf `SparkAddress { bytes identity_public_key = 1; }` with a 33-byte key: tag 0x0a, length 0x21.
const SPARK_PAYLOAD_PREFIX = [0x0a, 0x21];
const BECH32_LIMIT = 2048;

/** The bytes of a public key in hex, or undefined when it is no compressed secp256k1 point. */
export function compressedKey(hex: string): Buffer | undefined {
  const bytes = Buffer.from(hex, 'hex');
  try {
    secp256k1.ProjectivePoint.fromHex(bytes).assertValidity();
  } catch {
    return undefined;
  }
  return bytes.length === 33 && bytes.toString('hex') === hex ? bytes : undefined;
}

/** The plain mainnet Spark address of an identity: bech32m(`spark`, 0x0a 0x21 ‖ key), no invoice fields. */
export function sparkAddressOf(identityPublicKey: string): string {
  const payload = Uint8Array.from([...SPARK_PAYLOAD_PREFIX, ...Buffer.from(identityPublicKey, 'hex')]);
  return bech32m.encode(SPARK_HRP, bech32m.toWords(payload), BECH32_LIMIT);
}

/** The identity of a plain mainnet Spark address (lower case, the rules of `decodeSparkAddress`), or undefined. */
export function sparkAddressIdentity(address: string): string | undefined {
  let payload: Uint8Array;
  try {
    const decoded = bech32m.decode(address as `${string}1${string}`, BECH32_LIMIT);
    payload = decoded.prefix === SPARK_HRP ? bech32m.fromWords(decoded.words) : new Uint8Array();
  } catch {
    return undefined;
  }
  if (payload.length !== 35 || payload[0] !== SPARK_PAYLOAD_PREFIX[0] || payload[1] !== SPARK_PAYLOAD_PREFIX[1]) {
    return undefined;
  }
  const identity = Buffer.from(payload.subarray(2)).toString('hex');
  return compressedKey(identity) ? identity : undefined;
}

/** Five-bit words of `bytes`, the last one padded with zero bits. */
function toWords(bytes: Uint8Array): number[] {
  return bech32.toWords(bytes);
}

/** Bytes of five-bit words, padded with zero bits to a whole byte (BOLT #11, the signed data). */
function wordsToBytes(words: readonly number[]): Buffer {
  let accumulator = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const word of words) {
    accumulator = ((accumulator << 5) | word) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((accumulator >> bits) & 0xff);
    }
  }
  if (bits > 0) {
    bytes.push((accumulator << (8 - bits)) & 0xff);
  }
  return Buffer.from(bytes);
}

/** A non-negative integer as big-endian five-bit words, at least `minWords` long. */
function intWords(value: number, minWords = 1): number[] {
  const words: number[] = [];
  let rest = value;
  while (rest > 0 || words.length < minWords) {
    words.unshift(rest % 32);
    rest = Math.floor(rest / 32);
  }
  return words;
}

function taggedField(tag: number, data: readonly number[]): number[] {
  return [tag, ...intWords(data.length, 2), ...data];
}

/** BOLT #11 field tags. */
const TAG = { paymentHash: 1, features: 5, expiry: 6, description: 13, paymentSecret: 16, minFinalCltv: 24 };
/** var_onion_optin (bit 8) and payment_secret (bit 14), both required: the features every invoice of today carries. */
const FEATURES = (1 << 14) | (1 << 8);
const MIN_FINAL_CLTV = 18;

export type SimulatedInvoice = {
  paymentHash: string;
  amountSats: number | null;
  description: string;
  /** Seconds since the epoch. */
  timestamp: number;
  expirySeconds: number;
};

/**
 * A BOLT11 invoice on Bitcoin mainnet (`lnbc`), signed by the simulated Lightning node: the amount in whole sats (in
 * nano-bitcoin, `n`; `10n` is one sat) or none, the payment hash, a payment secret, the description, the expiry and the
 * minimum final CLTV delta.
 */
export function encodeInvoice(invoice: SimulatedInvoice, paymentSecret: Uint8Array): string {
  const hrp = `lnbc${invoice.amountSats === null ? '' : `${invoice.amountSats * 10}n`}`;
  const words = [
    ...intWords(invoice.timestamp, 7),
    ...taggedField(TAG.paymentHash, toWords(Buffer.from(invoice.paymentHash, 'hex'))),
    ...taggedField(TAG.paymentSecret, toWords(paymentSecret)),
    ...taggedField(TAG.description, toWords(Buffer.from(invoice.description, 'utf8'))),
    ...taggedField(TAG.expiry, intWords(invoice.expirySeconds)),
    ...taggedField(TAG.minFinalCltv, intWords(MIN_FINAL_CLTV)),
    ...taggedField(TAG.features, intWords(FEATURES)),
  ];
  const digest = sha256(Buffer.concat([Buffer.from(hrp, 'utf8'), wordsToBytes(words)]));
  const signature = secp256k1.sign(digest, NODE_KEY);
  const signed = Uint8Array.from([...signature.toCompactRawBytes(), signature.recovery]);
  return bech32.encode(hrp, [...words, ...toWords(signed)], BECH32_LIMIT);
}

const BOLT11_HRP = /^lnbc(?:(0|[1-9][0-9]*)([munp]?))?$/;
/** Timestamp (7 words) and signature with recovery id (104 words) at least, without the checksum. */
const BOLT11_MIN_WORDS = 7 + 104;
const MSAT_PER_UNIT: Record<string, bigint> = { '': 100_000_000_000n, m: 100_000_000n, u: 100_000n, n: 100n };

/**
 * The amount in sats (a fraction rounded up, as the device does) of a mainnet BOLT11 invoice in lower case, null for an
 * invoice without amount, undefined for anything that is no such invoice. The rules of `decodeBolt11` of the device.
 */
export function invoiceAmountSats(invoice: string): number | null | undefined {
  let prefix: string;
  let words: number[];
  try {
    ({ prefix, words } = bech32.decode(invoice as `${string}1${string}`, BECH32_LIMIT));
  } catch {
    return undefined;
  }
  const match = BOLT11_HRP.exec(prefix);
  if (!match || words.length < BOLT11_MIN_WORDS) {
    return undefined;
  }
  const [, digits, multiplier] = match;
  if (digits === undefined) {
    return null;
  }
  const amount = BigInt(digits);
  const amountMsat =
    multiplier === 'p' ? (amount % 10n === 0n ? amount / 10n : 0n) : amount * MSAT_PER_UNIT[multiplier];
  return amountMsat === 0n ? undefined : Number((amountMsat + 999n) / 1000n);
}

/** True when `signature` (64 bytes, r ‖ s) is an ECDSA signature of SHA-256 of `message` by `publicKey`. */
export function verifyCompact(signature: Uint8Array, message: Uint8Array, publicKey: string): boolean {
  try {
    return (
      signature.length === 64 &&
      secp256k1.verify(signature, sha256(message), Buffer.from(publicKey, 'hex'), { format: 'compact' })
    );
  } catch {
    return false;
  }
}

/** Bytes from the SDK's byte forms: a `Uint8Array`, or an array of integers 0 to 255; undefined otherwise. */
export function bytesOf(value: unknown): Buffer | undefined {
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Buffer.from(value as number[]);
  }
  return undefined;
}
