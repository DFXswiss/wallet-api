import { createHash } from 'node:crypto';

/**
 * The signing payload of a claim package, the one message the proxy signer lets through `signMessage`.
 *
 * Breez SDK Spark 0.28.3 ends every claim of a transfer (`prepare_claim_package`, `crates/spark/src/services/
 * transfer.rs`) with an ECDSA signature of the identity key over a payload it builds itself, outside the signer:
 * `tag || tag || values`, where `tag` is SHA-256 of the length-prefixed words `spark`, `claim`, `signing payload`, and
 * `values` are the transfer id (16 bytes) and the key tweak packages of the operators, as a map from the operator's
 * identifier (64 hex characters) to its encrypted package, sorted by key. Every part carries its length as eight
 * bytes, big-endian (`TaggedHasher` of the SDK). The operators check that signature when they take the claim, so
 * without it no transfer is claimed: no receive, and no send that swaps leaves first.
 *
 * Both inputs pass the proxy signer: the transfer id in the `prepareClaim` request, the packages in the device's
 * answer. So the proxy builds the payload itself and forwards a `signMessage` only when its bytes are exactly that
 * (`proxySigners`); the device does the same on its side.
 */
const TAG_WORDS = ['spark', 'claim', 'signing payload'];

/** A frost identifier of an operator, as the SDK serializes it. */
const IDENTIFIER_BYTES = 32;
const TRANSFER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function uint64(value: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(value));
  return out;
}

function lengthPrefixed(bytes: Buffer): Buffer[] {
  return [uint64(bytes.length), bytes];
}

function byteArray(value: unknown): Buffer | undefined {
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Buffer.from(value as number[]);
  }
  return undefined;
}

/** `tag`: SHA-256 of the length-prefixed tag words. */
export const CLAIM_PAYLOAD_TAG: Buffer = createHash('sha256')
  .update(Buffer.concat(TAG_WORDS.flatMap((word) => lengthPrefixed(Buffer.from(word, 'utf8')))))
  .digest();

/**
 * The signing payload of the claim package for `request`, the first argument of a `prepareClaim` call, and `answer`,
 * what the device answered to it (`ExternalPrepareClaimRequest`, `ExternalPreparedClaim` of SDK 0.28.3). Undefined
 * when either has another shape: no transfer id in the form of a UUID, no operator package, an identifier that is not
 * 32 bytes, two packages of one operator, or bytes that are none. Never throws: the answer is the device's data.
 */
export function claimSigningPayload(request: unknown, answer: unknown): Buffer | undefined {
  const transferId = (Object(request) as { transferId?: unknown }).transferId;
  const packages = (Object(answer) as { operatorPackages?: unknown }).operatorPackages;
  if (typeof transferId !== 'string' || !TRANSFER_ID.test(transferId)) {
    return undefined;
  }
  if (!Array.isArray(packages) || packages.length === 0) {
    return undefined;
  }
  const entries = new Map<string, Buffer>();
  for (const item of packages as unknown[]) {
    const { operatorIdentifier, encryptedPackage } = Object(item) as {
      operatorIdentifier?: unknown;
      encryptedPackage?: unknown;
    };
    const identifier = byteArray((Object(operatorIdentifier) as { bytes?: unknown }).bytes);
    const encrypted = byteArray(encryptedPackage);
    const key = identifier?.toString('hex');
    if (key === undefined || identifier?.length !== IDENTIFIER_BYTES || !encrypted || entries.has(key)) {
      return undefined;
    }
    entries.set(key, encrypted);
  }
  // Lower-case hex keys of one length: their order as text is their order as bytes.
  const keys = [...entries.keys()].sort();
  return Buffer.concat([
    CLAIM_PAYLOAD_TAG,
    CLAIM_PAYLOAD_TAG,
    ...lengthPrefixed(Buffer.from(transferId.replace(/-/g, ''), 'hex')),
    ...lengthPrefixed(uint64(keys.length)),
    ...keys.flatMap((key) => [
      ...lengthPrefixed(Buffer.from(key, 'utf8')),
      ...lengthPrefixed(entries.get(key) as Buffer),
    ]),
  ]);
}
