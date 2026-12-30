import { secp256k1 } from '@noble/curves/secp256k1';
import { SPARK_LEAF_ID_MAX_LENGTH } from '../../migrations/1799450000000-SparkLeafKey';
import type { Queryable } from '../database';
import type { SyncLogger } from '../logger';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';

/**
 * The second level of the leaf key cache of the proxy signers (`proxySigners`, docs/spark-spike.md, section 4):
 * `spark_leaf_key` (migration 1799450000000-SparkLeafKey) as the sync service reads and writes it. A leaf public key the
 * device answered once is kept here, by wallet account, identity public key of the session and leaf id, so while its
 * row is stored it is not asked for again after a restart of the sync service or a reopen of the wallet; the job
 * `spark.purge` deletes a row after `SPARK_LEAF_KEY_RETENTION_DAYS`, and a leaf still held is then asked for once more.
 *
 * Why a stored key may be reused (SDK 0.28.3): the device answers `getPublicKeyForLeaf` with the SDK's own signer
 * (`defaultExternalSigners`), which reads only `id` of its argument (`ExternalTreeNodeId`) and derives the key at
 * `m/8797555'/1'/1'/<first four bytes of SHA-256 of the id, mod 2^31>'` (`signing_path`), under the account master
 * whose `0'` child is the identity key. For one identity the key is therefore a function of the leaf id alone.
 */

/** Rows older than this are deleted by the job `spark.purge`; a leaf still held is then asked for once more. */
export const SPARK_LEAF_KEY_RETENTION_DAYS = 30;

/** The length of a compressed secp256k1 public key, the only form the SDK's signer answers. */
const PUBLIC_KEY_BYTES = 33;

/** True for a leaf id that is stored: a non-empty string of at most `SPARK_LEAF_ID_MAX_LENGTH` characters. */
export function isStorableLeafId(leafId: unknown): leafId is string {
  return typeof leafId === 'string' && leafId.length > 0 && leafId.length <= SPARK_LEAF_ID_MAX_LENGTH;
}

/** The bytes of `value` when it is a `Uint8Array` or an array of integers 0 to 255; undefined otherwise. */
function keyBytes(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Uint8Array.from(value as number[]);
  }
  return undefined;
}

/**
 * True when `value` is an answer of `getPublicKeyForLeaf` as the SDK reads it (`PublicKeyBytes`): a plain object whose
 * only key is `bytes`, 33 bytes (an array of integers 0 to 255, or a `Uint8Array` when the wire form named `$bytes`)
 * that are a compressed point of secp256k1.
 */
export function isLeafPublicKey(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    return false;
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== 'bytes') {
    return false;
  }
  const bytes = keyBytes((value as { bytes: unknown }).bytes);
  if (bytes?.length !== PUBLIC_KEY_BYTES || (bytes[0] !== 2 && bytes[0] !== 3)) {
    return false;
  }
  try {
    secp256k1.ProjectivePoint.fromHex(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * The stored form of a device's answer: its wire form (`encodeSparkValue`), exactly as `spark_sign_request.answer`
 * holds a fresh answer, so `decodeLeafKey` gives the SDK the same value and type as `SignBridge.call` does. Undefined
 * for an answer that is no leaf public key (`isLeafPublicKey`): such an answer is not stored.
 */
export function encodeLeafKey(answer: unknown): unknown {
  return isLeafPublicKey(answer) ? encodeSparkValue(answer) : undefined;
}

/** The SDK value of a stored answer (`decodeSparkValue`, as for a fresh one); undefined when it is malformed. */
export function decodeLeafKey(stored: unknown): unknown {
  let value: unknown;
  try {
    value = decodeSparkValue(stored);
  } catch {
    return undefined;
  }
  return isLeafPublicKey(value) ? value : undefined;
}

export class SparkLeafKeyStore {
  constructor(private readonly db: Queryable) {}

  /** The stored answer of the leaf, as it is in the table (wire form); undefined without a row. */
  async read(accountId: string, identityPublicKey: string, leafId: string): Promise<unknown> {
    const [row] = await this.db.query<{ public_key: unknown }>(
      `SELECT "public_key" FROM "spark_leaf_key"
       WHERE "wallet_account_id" = $1 AND "identity_public_key" = $2 AND "leaf_id" = $3`,
      [accountId, identityPublicKey, leafId],
    );
    return row?.public_key;
  }

  /** Stores the answer (wire form) of the leaf; a row that is there already is replaced and its time renewed. */
  async write(accountId: string, identityPublicKey: string, leafId: string, publicKey: unknown): Promise<void> {
    await this.db.query(
      `INSERT INTO "spark_leaf_key" ("wallet_account_id", "identity_public_key", "leaf_id", "public_key")
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ("wallet_account_id", "identity_public_key", "leaf_id")
       DO UPDATE SET "public_key" = EXCLUDED."public_key", "stored_at" = now()`,
      [accountId, identityPublicKey, leafId, JSON.stringify(publicKey)],
    );
  }

  /** Deletes the rows stored more than `SPARK_LEAF_KEY_RETENTION_DAYS` ago. */
  async purge(): Promise<void> {
    await this.db.query(`DELETE FROM "spark_leaf_key" WHERE "stored_at" < now() - make_interval(days => $1)`, [
      SPARK_LEAF_KEY_RETENTION_DAYS,
    ]);
  }
}

/**
 * The stored leaf keys as the proxy signers use them: an optimization that never fails a signer call. A read that
 * fails or finds a malformed value answers undefined (the device is asked, as without a store); a write that fails is
 * logged and changes nothing. Only a key the device answered and that is a leaf public key is written.
 */
export class StoredLeafKeys {
  constructor(
    private readonly store: SparkLeafKeyStore,
    private readonly log: SyncLogger,
  ) {}

  /** The SDK value of the stored key of the leaf, or undefined (no row, a malformed row, or a failed read). */
  async read(accountId: string, identityPublicKey: string, leafId: string): Promise<unknown> {
    let stored: unknown;
    try {
      stored = await this.store.read(accountId, identityPublicKey, leafId);
    } catch (error) {
      this.log.warn('spark leaf key not read', { account: accountId, error });
      return undefined;
    }
    if (stored === undefined) {
      return undefined;
    }
    const key = decodeLeafKey(stored);
    if (key === undefined) {
      this.log.warn('spark leaf key malformed', { account: accountId });
    }
    return key;
  }

  /** Stores the device's answer for the leaf when it is a leaf public key; never throws. */
  async write(accountId: string, identityPublicKey: string, leafId: string, answer: unknown): Promise<void> {
    const stored = encodeLeafKey(answer);
    if (stored === undefined) {
      return;
    }
    try {
      await this.store.write(accountId, identityPublicKey, leafId, stored);
    } catch (error) {
      this.log.warn('spark leaf key not stored', { account: accountId, error });
    }
  }
}
