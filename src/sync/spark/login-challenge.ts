/**
 * The login challenge, the only bytes the proxy signer lets through `signAuthenticationChallenge`.
 *
 * `signAuthenticationChallenge` signs the bytes it is given with the identity key (ECDSA over SHA-256), so whoever
 * chooses the bytes chooses what the identity key signs. Breez SDK Spark 0.28.3 calls it in exactly two places, and
 * each hands the signer a protobuf message that names the wallet's own identity key:
 *
 * - The login at a Spark operator (`crates/spark/src/operator/rpc/auth.rs`): the SDK asks `get_challenge`, takes
 *   `protected_challenge.challenge` of the answer and signs its encoding, `spark_authn.Challenge`
 *   (`protos/spark_authn.proto` of buildonspark/spark; the operator verifies the signature over `proto.Marshal` of
 *   the same message, `so/grpc/spark_authn_server.go`).
 * - The login at the service provider (`crates/spark/src/ssp/auth.rs`): the SDK signs the bytes of
 *   `protected_challenge` as the SSP sent them, an `ssp_authn.ProtectedChallenge`
 *   (`crates/spark/protos/ssp/ssp_authn.proto` of breez/spark-sdk).
 *
 * The proxy forwards only bytes that are one of the two, byte for byte in the one encoding written out below, issued
 * to the wallet's identity key, with a timestamp of now. Everything else is refused without a sign request
 * (docs/spark-spike.md, 6.2, "The login challenge").
 */

/** The refusal code of bytes that are no login challenge in its one encoding. */
export const LOGIN_CHALLENGE_REFUSAL = 'login-challenge';

/** The refusal code of a login challenge that names another public key than the wallet's identity. */
export const LOGIN_IDENTITY_REFUSAL = 'login-identity';

/** The refusal code of a login challenge whose timestamp is not now. */
export const LOGIN_STALE_REFUSAL = 'login-stale';

/**
 * How far the timestamp of a login challenge may lie from the clock of the sync service, in seconds, either way. The
 * operators refuse a challenge older than 60 seconds; the rest is room for the clocks.
 */
export const LOGIN_CHALLENGE_MAX_SKEW_SECONDS = 120;

/** The one version of a challenge and of its protection (`currentChallengeVersion` of the operators). */
const VERSION = 1;
const NONCE_BYTES = 32;
const PUBLIC_KEY_BYTES = 33;
const HMAC_BYTES = 32;

export type LoginChallenge = {
  /** Who issued it: a Spark operator (`spark_authn.Challenge`) or the SSP (`ssp_authn.ProtectedChallenge`). */
  issuer: 'operator' | 'ssp';
  /** Unix time in seconds. */
  timestamp: number;
  nonce: Buffer;
  /** The public key the challenge was issued to: 33 bytes, compressed. */
  publicKey: Buffer;
};

/** Reads `bytes` strictly from the front; every read answers undefined once something does not fit. */
class Reader {
  private at = 0;
  private failed = false;

  constructor(private readonly bytes: Buffer) {}

  /** The next bytes must be exactly `expected`. */
  expect(...expected: number[]): this {
    for (const byte of expected) {
      if (this.bytes[this.at++] !== byte) {
        this.failed = true;
      }
    }
    return this;
  }

  /**
   * A positive whole number as a base-128 varint in its shortest form, at most 2^53 - 1 (eight bytes): no leading
   * zero groups, so a number has one encoding.
   */
  varint(): number {
    let value = 0;
    for (let index = 0; index < 8; index++) {
      const byte = this.bytes[this.at++];
      if (byte === undefined) {
        break;
      }
      value += (byte & 0x7f) * 2 ** (7 * index);
      if ((byte & 0x80) === 0) {
        // The last group of a shortest encoding is not zero (the number zero is not accepted either).
        if (byte === 0 || !Number.isSafeInteger(value)) {
          break;
        }
        return value;
      }
    }
    this.failed = true;
    return 0;
  }

  /** The next `length` bytes; fewer when the input ends before, which `done` then answers false for. */
  take(length: number): Buffer {
    const taken = this.bytes.subarray(this.at, this.at + length);
    this.at += length;
    return Buffer.from(taken);
  }

  /** True when every read fitted and nothing is left. */
  get done(): boolean {
    return !this.failed && this.at === this.bytes.length;
  }
}

const isCompressedKey = (key: Buffer): boolean => key[0] === 0x02 || key[0] === 0x03;

/** `spark_authn.Challenge`: fields 1 (version), 2 (timestamp), 3 (nonce), 4 (public key), in this order. */
function operatorChallenge(bytes: Buffer): LoginChallenge | undefined {
  const reader = new Reader(bytes);
  const timestamp = reader.expect(0x08, VERSION, 0x10).varint();
  const nonce = reader.expect(0x1a, NONCE_BYTES).take(NONCE_BYTES);
  const publicKey = reader.expect(0x22, PUBLIC_KEY_BYTES).take(PUBLIC_KEY_BYTES);
  return reader.done && isCompressedKey(publicKey) ? { issuer: 'operator', timestamp, nonce, publicKey } : undefined;
}

/**
 * `ssp_authn.ProtectedChallenge`: fields 1 (version), 10 (the challenge: fields 1 version, 10 timestamp, 20 nonce,
 * 30 public key), 20 (the SSP's HMAC), in this order.
 */
function sspChallenge(bytes: Buffer): LoginChallenge | undefined {
  const reader = new Reader(bytes);
  const length = reader.expect(0x08, VERSION, 0x52).varint();
  const inner = new Reader(reader.take(length));
  const timestamp = inner.expect(0x08, VERSION, 0x50).varint();
  const nonce = inner.expect(0xa2, 0x01, NONCE_BYTES).take(NONCE_BYTES);
  const publicKey = inner.expect(0xf2, 0x01, PUBLIC_KEY_BYTES).take(PUBLIC_KEY_BYTES);
  reader.expect(0xa2, 0x01, HMAC_BYTES).take(HMAC_BYTES);
  return reader.done && inner.done && isCompressedKey(publicKey)
    ? { issuer: 'ssp', timestamp, nonce, publicKey }
    : undefined;
}

/**
 * The login challenge `bytes` are, or undefined when they are neither form in its one encoding: another field, order,
 * length or version, a number that is not in its shortest form, a missing or an extra byte.
 */
export function parseLoginChallenge(bytes: Buffer): LoginChallenge | undefined {
  return operatorChallenge(bytes) ?? sspChallenge(bytes);
}

/**
 * Why `bytes` may not be signed as a login of the wallet with the identity `identityPublicKey` (compressed, hex) at
 * `nowMs`: `login-challenge` when they are no login challenge, `login-identity` when it names another key,
 * `login-stale` when its timestamp is more than `LOGIN_CHALLENGE_MAX_SKEW_SECONDS` from now; undefined when they may.
 */
export function loginChallengeRefusal(bytes: Buffer, identityPublicKey: string, nowMs: number): string | undefined {
  const challenge = parseLoginChallenge(bytes);
  if (challenge === undefined) {
    return LOGIN_CHALLENGE_REFUSAL;
  }
  if (challenge.publicKey.toString('hex') !== identityPublicKey) {
    return LOGIN_IDENTITY_REFUSAL;
  }
  if (Math.abs(challenge.timestamp - Math.floor(nowMs / 1000)) > LOGIN_CHALLENGE_MAX_SKEW_SECONDS) {
    return LOGIN_STALE_REFUSAL;
  }
  return undefined;
}
