/**
 * The JSON form of SDK values in sign requests, answers, packages and signatures (docs/spark-spike.md, step S2; the
 * device side is `@dfx.swiss/wallet`, step S3). A `Uint8Array` is `{ "$bytes": "<lower-case hex>" }`, a `bigint` is
 * `{ "$bigint": "<decimal>" }`; everything else is plain JSON (the SDK's `number[]` byte fields stay arrays).
 */

const HEX = /^(?:[0-9a-f]{2})*$/;
const DECIMAL = /^-?[0-9]+$/;

export function encodeSparkValue(value: unknown): unknown {
  if (typeof value === 'bigint') {
    return { $bigint: value.toString() };
  }
  if (value instanceof Uint8Array) {
    return { $bytes: Buffer.from(value).toString('hex') };
  }
  if (Array.isArray(value)) {
    return value.map(encodeSparkValue);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .map(([key, entry]) => [key, encodeSparkValue(entry)]),
    );
  }
  return value;
}

/** The inverse of {@link encodeSparkValue}; throws on a malformed `$bytes` or `$bigint`. */
export function decodeSparkValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeSparkValue);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === '$bytes') {
    if (typeof record.$bytes !== 'string' || !HEX.test(record.$bytes)) {
      throw new Error('malformed $bytes');
    }
    return new Uint8Array(Buffer.from(record.$bytes, 'hex'));
  }
  if (keys.length === 1 && keys[0] === '$bigint') {
    if (typeof record.$bigint !== 'string' || !DECIMAL.test(record.$bigint)) {
      throw new Error('malformed $bigint');
    }
    return BigInt(record.$bigint);
  }
  return Object.fromEntries(keys.map((key) => [key, decodeSparkValue(record[key])]));
}
