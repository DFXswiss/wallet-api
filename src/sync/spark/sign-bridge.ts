import { types } from 'node:util';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../spark/spark-session';
import type { Queryable } from '../database';
import { isLightningAddressRegisterMessage } from './lightning-address-name';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import type { SdkSignerObject } from './sdk-port';

/**
 * The signers the SDK gets in the sync service (docs/spark-spike.md, sections 1 and 4). Every call becomes a row of
 * `spark_sign_request`; the device reads it through wallet-api, checks it, signs and writes the answer, which the call
 * then returns. The mnemonic and every private key stay on the device.
 *
 * Every request carries the job that caused it, so the device can bind its decision to what the user started (spike,
 * 6.2). The job is the one the wallet's work queue runs right now (see SparkWallets): an account runs one piece of
 * work at a time, so the label cannot be taken from another job of the account. The operator login is always `session`,
 * whatever job made the SDK log in again.
 */

export type SparkJob = 'session' | 'claim' | 'receive' | 'send' | 'address';
/**
 * The job of a sign request. The job `address` (docs/lightning-address.md, section 7) names in `jobRef` the id of the
 * account's `spark_lightning_address` row and carries that row's domain and name in `register`: the proxy forwards a
 * `signMessage` of this job only as the register message of exactly that name on exactly that domain.
 */
export type SignJob = { job: SparkJob; jobRef: string | null; register?: { domain: string; name: string } };

export const SESSION_JOB: SignJob = { job: 'session', jobRef: null };

/** The device refused the request; `code` is its refusal code, never free text. */
export class SignRefusedError extends Error {
  constructor(readonly code: string) {
    super(`signer request refused: ${code}`);
  }
}

/** The device did not answer in time (or the request expired). */
export class SignTimeoutError extends Error {
  constructor() {
    super('signer request timed out');
  }
}

/** The sync service is stopping; the call no longer waits for the device. */
export class SignStoppedError extends Error {
  constructor() {
    super('signer bridge stopped');
  }
}

export const SPARK_SIGNER_METHODS = [
  'getPublicKeyForLeaf',
  'getStaticDepositPublicKey',
  'signAuthenticationChallenge',
  'signMessage',
  'signLeafRefundSpend',
  'signFrost',
  'prepareTransfer',
  'prepareClaim',
  'prepareLightningReceive',
  'prepareStaticDeposit',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'signSparkInvoice',
  'prepareTokenTransaction',
  'prepareStaticDepositClaim',
] as const;

export const BREEZ_SIGNER_METHODS = [
  'derivePublicKey',
  'signEcdsa',
  'signEcdsaRecoverable',
  'encryptEcies',
  'decryptEcies',
  'signHashSchnorr',
  'hmacSha256',
] as const;

/** The operator login must be answered within the operators' one-minute challenge timeout (spike, section 4). */
export const LOGIN_METHOD = 'signAuthenticationChallenge';

type SignRow = { status: string; answer: unknown; refusal_code: string | null };

export class SignRequestStore {
  constructor(private readonly db: Queryable) {}

  async insert(
    accountId: string,
    job: SignJob,
    signer: 'spark' | 'breez',
    method: string,
    request: unknown,
    expiresAt: Date,
  ): Promise<string> {
    const [row] = await this.db.query<{ id: string }>(
      `INSERT INTO "spark_sign_request" ("wallet_account_id", "job", "job_ref", "signer", "method", "request", "expires_at")
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING "id"`,
      [accountId, job.job, job.jobRef, signer, method, JSON.stringify(request), expiresAt],
    );
    return row.id;
  }

  async read(id: string): Promise<SignRow | undefined> {
    const [row] = await this.db.query<SignRow>(
      `SELECT "status", "answer", "refusal_code" FROM "spark_sign_request" WHERE "id" = $1`,
      [id],
    );
    return row;
  }

  /** Marks the pending requests whose time is up as expired; returns how many. */
  async expireOverdue(): Promise<number> {
    const rows = await this.db.query(
      `UPDATE "spark_sign_request" SET "status" = 'expired' WHERE "status" = 'pending' AND "expires_at" <= now()
       RETURNING "id"`,
    );
    return rows.length;
  }

  /** Removes closed requests after a day; they carry no state the SDK still needs. */
  async purge(): Promise<void> {
    await this.db.query(
      `DELETE FROM "spark_sign_request" WHERE "status" <> 'pending' AND "created_at" < now() - interval '1 day'`,
    );
  }
}

export type SignBridgeOptions = { signTimeoutMs: number; loginSignTimeoutMs: number; pollMs?: number };

/** The fallback poll of a waiting call; the notification of an answer (`wake`) is the usual way it learns of one. */
export const SIGN_POLL_MS = 1_000;

export class SignBridge {
  private readonly pollMs: number;
  private stopped = false;
  private wakeAll!: () => void;
  private woken: Promise<void>;

  constructor(
    private readonly store: SignRequestStore,
    private readonly options: SignBridgeOptions,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.pollMs = options.pollMs ?? SIGN_POLL_MS;
    this.woken = this.nextWake();
  }

  private nextWake(): Promise<void> {
    return new Promise((resolve) => {
      this.wakeAll = resolve;
    });
  }

  /** Makes every waiting call read its request now: wallet-api notified an answer (`spark_sign_answer`). */
  wake(): void {
    const wakeAll = this.wakeAll;
    this.woken = this.nextWake();
    wakeAll();
  }

  /** Ends every waiting call with SignStoppedError and refuses new ones (the sync service is stopping). */
  stop(): void {
    this.stopped = true;
    this.wake();
  }

  /** Puts one signer call into the database as `job` and waits for the device's answer. */
  async call(
    accountId: string,
    job: SignJob,
    signer: 'spark' | 'breez',
    method: string,
    args: unknown[],
  ): Promise<unknown> {
    if (this.stopped) {
      throw new SignStoppedError();
    }
    const timeout = method === LOGIN_METHOD ? this.options.loginSignTimeoutMs : this.options.signTimeoutMs;
    const deadline = this.now() + timeout;
    const id = await this.store.insert(
      accountId,
      job,
      signer,
      method,
      { args: encodeSparkValue(args) },
      new Date(deadline),
    );
    for (;;) {
      const row = await this.store.read(id);
      if (row?.status === 'answered') {
        return decodeSparkValue(row.answer);
      }
      if (row?.status === 'refused') {
        throw new SignRefusedError(row.refusal_code ?? 'refused');
      }
      if (!row || row.status === 'expired' || this.now() >= deadline) {
        throw new SignTimeoutError();
      }
      if (this.stopped) {
        throw new SignStoppedError();
      }
      await Promise.race([this.sleep(this.pollMs), this.woken]);
    }
  }
}

function hexToBytes(hex: string): number[] {
  return [...Buffer.from(hex, 'hex')];
}

/** The refusal code of a request whose bytes carry the identity proof's title. */
export const IDENTITY_PROOF_REFUSAL = 'identity-proof';

/** The refusal code of a Breez signer request that would sign a raw digest with the identity key. */
export const IDENTITY_KEY_REFUSAL = 'identity-key';

/** The refusal code of a request whose bytes to sign are no bytes the proxy can check. */
export const NOT_BYTES_REFUSAL = 'not-bytes';

/** The refusal code of a request whose arguments are no plain data the proxy can copy (`plainSignerArgs`). */
export const NOT_PLAIN_REFUSAL = 'not-plain';

/**
 * The refusal code of a `signMessage` of the job `address` that is not exactly the register message of the job's row
 * (docs/lightning-address.md, section 4).
 */
export const LNURL_REGISTER_REFUSAL = 'lnurl-register';

/**
 * Why the proxy refuses `signMessage` with `bytes` in `job`, or `undefined` when it forwards it: in the job `address`
 * only the register message of the row the job names (`register`: its domain and name), checked as section 4 says,
 * and anything else as `lnurl-register`; in every other job every `signMessage` (`signMessageRefusal`: an LNURL server
 * message as `lnurl-message`, anything else as `sign-message`).
 */
export function lnurlSignRefusal(bytes: Buffer, job: SignJob, nowMs: number): string | undefined {
  if (job.job === 'address') {
    return job.register && isLightningAddressRegisterMessage(bytes, job.register, nowMs)
      ? undefined
      : LNURL_REGISTER_REFUSAL;
  }
  return signMessageRefusal(bytes);
}

const notPlain = () => new SignRefusedError(NOT_PLAIN_REFUSAL);

function plainValue(value: unknown, ancestors: readonly object[]): unknown {
  if (value === null || ['string', 'number', 'boolean', 'bigint', 'undefined'].includes(typeof value)) {
    return value;
  }
  // A function (also a `toJSON`), a symbol, a Proxy (its traps could answer differently on every read) or a cycle.
  if (typeof value !== 'object' || types.isProxy(value) || ancestors.includes(value)) {
    throw notPlain();
  }
  if (types.isUint8Array(value)) {
    // Copies the bytes from the internal slots; nothing of the object (getters, overridden methods) is called.
    return new Uint8Array(value);
  }
  const inner = [...ancestors, value];
  // Reads every own property once, as a descriptor: no getter runs, and a getter or setter is refused.
  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>;
  const read = (descriptor: PropertyDescriptor | undefined): unknown => {
    if (descriptor === undefined) {
      return undefined;
    }
    if (descriptor.get !== undefined || descriptor.set !== undefined) {
      throw notPlain();
    }
    return plainValue(descriptor.value, inner);
  };
  if (Array.isArray(value)) {
    // An array may own its index elements and `length` only. Any other own property, also a non-enumerable or
    // symbol-keyed one (an own `map` or `toJSON`, a `__proto__` key, a getter), is refused rather than left behind.
    const length = descriptors.length.value as number;
    const isIndex = (key: string | symbol) =>
      typeof key === 'string' && /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) < length;
    if (Reflect.ownKeys(descriptors).some((key) => key !== 'length' && !isIndex(key))) {
      throw notPlain();
    }
    // A fresh plain array of the indices; methods of a subclass stay on its prototype and are not copied.
    return Array.from({ length }, (_, index) => read(descriptors[String(index)]));
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  // An own `__proto__` key (as `JSON.parse` makes one) would run the `__proto__` setter of the copy below and become its
  // prototype instead of a property; the SDK never sends one.
  if (
    (prototype !== Object.prototype && prototype !== null) ||
    Object.prototype.hasOwnProperty.call(descriptors, '__proto__')
  ) {
    throw notPlain();
  }
  const copy: Record<string, unknown> = {};
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (descriptor.enumerable) {
      copy[key] = read(descriptor);
    }
  }
  return copy;
}

/**
 * A copy of signer arguments as plain data, read once, each property as a descriptor (no getter runs):
 * - a `Uint8Array`, also a `Buffer` or another subclass: a fresh plain `Uint8Array` of its bytes;
 * - an array, also a subclass, that owns nothing but its index elements and `length`: a fresh plain array of its
 *   indices (a hole as `undefined`); the methods of a subclass stay on its prototype and are not copied;
 * - a plain object (prototype `Object.prototype` or null): a fresh object (prototype `Object.prototype`) of its own
 *   enumerable string-keyed properties; its non-enumerable and symbol-keyed members are dropped;
 * - strings, numbers, booleans, bigints, null and undefined as they are.
 * Refused as `not-plain`: a Proxy; an array with any other own property, also a non-enumerable or symbol-keyed one
 * (an own `map` or `toJSON`, a `__proto__` key, a getter); a getter or setter among the values copied (an index of an
 * array, an enumerable property of an object); a function or symbol among them (also an enumerable `toJSON` of an
 * object); an object of another class (`Date`, `Map`, a `String` object); a cycle; and an own `__proto__` key of an
 * object. The proxy checks this copy and forwards exactly this copy, so the bytes it checked are the bytes the sign
 * request carries: an argument cannot answer one read with harmless bytes and the next with a proof text. SDK 0.28.3
 * passes its signers only such plain data (`ExternalSparkSigner`, `ExternalBreezSigner`).
 */
export function plainSignerArgs(args: readonly unknown[]): unknown[] {
  return plainValue(Array.from(args), []) as unknown[];
}

/**
 * The bytes of `value` when it is a `Uint8Array` (also a `Buffer`) or an array of integers 0 to 255, the two forms in
 * which the SDK passes bytes; `undefined` for anything else (an array-like object, a string, a number array with other
 * values, nothing), which the proxy cannot check and therefore never forwards to be signed.
 */
export function signerBytes(value: unknown): Buffer | undefined {
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  if (Array.isArray(value) && value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    return Buffer.from(value as number[]);
  }
  return undefined;
}

/** True when `message` is bytes (`signerBytes`) that contain the title of wallet-api's identity proof. */
export function isIdentityProofMessage(message: unknown): boolean {
  const bytes = signerBytes(message);
  return bytes !== undefined && bytes.toString('utf8').includes(SPARK_IDENTITY_PROOF_TITLE);
}

/** The refusal code of a request whose bytes to sign are a message an LNURL server verifies (`isLnurlServerMessage`). */
export const LNURL_MESSAGE_REFUSAL = 'lnurl-message';

/** The refusal code of any other `signMessage`: no job of the sync service may have free text signed. */
export const SIGN_MESSAGE_REFUSAL = 'sign-message';

/** The namespace of the LNURL server's messages (`breez-lnurl:v2`, …); the SDK's public `signMessage` refuses it too. */
const LNURL_PREFIX = Buffer.from('breez-lnurl:', 'utf8');

/**
 * The forms from before `v2` that the LNURL server still verifies (Breez SDK 0.28.3, `breez-sdk/lnurl/src/routes.rs`):
 * `<name>-<timestamp>` (register, unregister), `unregister:<name>-<timestamp>`, `<identity>-<timestamp>` (recover,
 * metadata) and `transfer:<name>-<to identity>`, the identity as the path segment verbatim. A name has no whitespace
 * (an unquoted e-mail local part), and a timestamp is digits. Broader than the server on purpose: any text without
 * whitespace that ends in `-` and digits, and any `transfer:` text with a `-`, so no spelling of these forms passes.
 */
const LEGACY_TIMESTAMPED = /^\S+-[0-9]+$/u;
const LEGACY_TRANSFER = /^transfer:\S*-\S*$/u;

/** Strict UTF-8 that keeps a BOM, so a BOM in front is part of the text and the forms above do not match it. */
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * True when `bytes` are a message an LNURL server verifies with the identity key (docs/lightning-address.md, section
 * 4): they start with `breez-lnurl:` (every `v2` message: register, unregister, recover, transfer-from, transfer-to,
 * available, metadata, and any later one), or they are valid UTF-8 in one of the forms from before `v2`. The server
 * verifies ECDSA over SHA-256 of these bytes, the scheme of every call in `IDENTITY_ECDSA_BYTES`, so a signature of
 * such bytes on any of those calls would authorize the LNURL request.
 */
export function isLnurlServerMessage(bytes: Buffer): boolean {
  if (bytes.subarray(0, LNURL_PREFIX.length).equals(LNURL_PREFIX)) {
    return true;
  }
  let text: string;
  try {
    text = UTF8.decode(bytes);
  } catch {
    return false;
  }
  return LEGACY_TIMESTAMPED.test(text) || LEGACY_TRANSFER.test(text);
}

/**
 * Why the proxy does not forward a `signMessage` (docs/lightning-address.md, section 4). The design allows exactly
 * one: the register message of the wallet's own name as a sign request of the job `address`, checked against that
 * job's row. That job, its row and the check bound to the row come with build steps L1 and L2; until then no job of
 * the sync service is `address`, so every `signMessage` is refused: an LNURL server message (also a register outside
 * that job) as `lnurl-message`, anything else as `sign-message`. With `lnurlDomain` unset (spark-sdk-build.ts) the SDK
 * asks for none.
 */
export function signMessageRefusal(bytes: Buffer): string {
  return isLnurlServerMessage(bytes) ? LNURL_MESSAGE_REFUSAL : SIGN_MESSAGE_REFUSAL;
}

/** The `userStatement` of a request object (the first argument). */
const userStatement = (args: unknown[]) => (Object(args[0]) as { userStatement?: unknown }).userStatement;

/**
 * The Spark signer calls that sign bytes chosen by the caller with the identity key, ECDSA over SHA-256 of the bytes,
 * the scheme of wallet-api's identity proof (SDK 0.28.3, `SparkSignerAdapter`): the bytes of each, by its arguments.
 * `startStaticDepositRefund` and `startWatchtowerExitRecovery` sign their `userStatement` in `start_commit_first`.
 * `prepareTransfer` also signs with the identity key in this scheme, but over payloads no caller can make a proof text
 * of (`leaf_id || transfer_id || secret_cipher`, which ends with a cipher the device makes of a fresh random key, and a
 * tagged hash of the transfer); it is not listed.
 */
const IDENTITY_ECDSA_BYTES: Record<string, (args: unknown[]) => unknown> = {
  signMessage: (args) => args[0],
  signAuthenticationChallenge: (args) => args[0],
  prepareStaticDepositClaim: userStatement,
  startStaticDepositRefund: userStatement,
  startWatchtowerExitRecovery: userStatement,
};

/** The refusal code of a Breez signer request whose path is no child derivation path the proxy can check. */
export const NOT_PATH_REFUSAL = 'not-path';

/**
 * The Breez signer calls that sign a digest or hash given by the caller with the key at `path` (their second argument).
 * The root of the Breez signer is the Spark identity key (SDK 0.28.3, `identity_master_key`), so on the root they would
 * sign any digest with it, also the digest of an identity proof. The signer reads the path with `DerivationPath` of
 * `bitcoin` 0.32, which takes `""`, `m` and `m/` as the root and accepts a path with or without `m/`, and a device's
 * own signer may read a path that is no string (an empty array or bytes) as the root as well.
 */
const DIGEST_SIGNERS = new Set<string>(['signEcdsa', 'signEcdsaRecoverable', 'signHashSchnorr']);

/** One child number: digits without sign or leading zero, hardened with `'` or `h` or not. */
const CHILD_NUMBER = `(?:0|[1-9][0-9]{0,9})['h]?`;

/** An optional `m/`, then one or more child numbers separated by `/`; no space, no empty segment. */
const CHILD_KEY_PATH = new RegExp(`^(?:m/)?${CHILD_NUMBER}(?:/${CHILD_NUMBER})*$`);

/** The highest index of a child number in either form (BIP 32: `2^31 - 1`, hardened by the marker). */
const MAX_CHILD_INDEX = 0x7fffffff;

/**
 * True only for a primitive string that is a child derivation path: an optional `m/`, then one or more child numbers
 * separated by `/`, each digits without sign or leading zero, at most `2^31 - 1`, with an optional `'` or `h`.
 * SDK 0.28.3 gives the JavaScript signer the text of a `DerivationPath` (`derivation_path_to_string`,
 * `path.to_string()`), which `bitcoin` 0.32.8 writes without `m/` (`1220588449'/0'/0'/0/0`; the root as `""`); the
 * form with `m/` is what `DerivationPath` parses too. Everything else is false: the root in any spelling (`""`, `m`,
 * `m/`), whitespace, a BOM, an empty segment, a sign or leading zero, an index above `2^31 - 1`, a `String` object, an
 * array, bytes and any other value.
 */
export function isChildKeyPath(path: unknown): path is string {
  if (typeof path !== 'string' || !CHILD_KEY_PATH.test(path)) {
    return false;
  }
  return path
    .replace(/^m\//, '')
    .split('/')
    .every((segment) => Number(segment.replace(/['h]$/, '')) <= MAX_CHILD_INDEX);
}

/**
 * Why a digest signer may not sign on `path`: `identity-key` for a text `bitcoin` 0.32 reads as the root (`""`, `m`,
 * `m/`), `not-path` for anything else that is no child path (`isChildKeyPath`); `undefined` for a child path.
 */
export function digestPathRefusal(path: unknown): string | undefined {
  if (isChildKeyPath(path)) {
    return undefined;
  }
  return path === '' || path === 'm' || path === 'm/' ? IDENTITY_KEY_REFUSAL : NOT_PATH_REFUSAL;
}

/**
 * The two signer objects for one wallet. The identity public key is answered from the device's session (public data,
 * no round trip); leaf public keys are cached once the device has answered them; everything else goes to the device,
 * labelled with `job()`, the wallet's current job, except the operator login, which is always `session`.
 */
export function proxySigners(
  bridge: SignBridge,
  accountId: string,
  identityPublicKey: string,
  job: () => SignJob,
  now: () => number = Date.now,
): { breez: SdkSignerObject; spark: SdkSignerObject } {
  const leafKeys = new Map<unknown, unknown>();
  const jobOf = (method: string) => (method === LOGIN_METHOD ? SESSION_JOB : job());
  const spark: SdkSignerObject = {
    isRemote: () => true,
    // Asked synchronously by SDK 0.28: the FROST jobs the device gets keep the adaptor form of SDK 0.27 (`adaptorV2`
    // false), the only one the device signer of `@dfx.swiss/wallet` (SDK 0.27.2) knows.
    supportsAdaptorV2: () => false,
    getIdentityPublicKey: async () => ({ bytes: hexToBytes(identityPublicKey) }),
  };
  // Domain separation: the identity proof of wallet-api (docs/spark-spike.md, section 9) is an ECDSA signature by the
  // identity key over SHA-256 of a text that contains its title. It is signed only in the device's own flow. No
  // request that could yield one becomes a sign request. A call that signs caller-chosen bytes with the identity key
  // in that scheme (`signMessage`, `signAuthenticationChallenge`, and the `userStatement` of
  // `prepareStaticDepositClaim`, `startStaticDepositRefund` and `startWatchtowerExitRecovery`) is forwarded only when
  // those bytes are a `Uint8Array` or an array of integers 0 to 255 without the title: bytes in any other form are
  // refused (`not-bytes`, fail closed), bytes with the title anywhere are refused (`identity-proof`). Every check runs
  // on the plain-data copy of the arguments that is then forwarded (`plainSignerArgs`); arguments it does not copy as
  // plain data are refused first (`not-plain`), before any other check: a Proxy, an array that owns anything but its
  // index elements and `length`, a getter or setter, function or symbol among the copied values, an object of another
  // class, a cycle, an own `__proto__` key of an object (non-enumerable and symbol-keyed members of a plain object are
  // dropped, not refused). A Breez signer call that signs a caller-chosen digest is
  // forwarded only on a strict child path (`isChildKeyPath`): the root is refused (`identity-key`), any other plain
  // value (`not-path`, fail closed). Of the other calls (SDK 0.28.3),
  // `prepareTransfer` signs with the identity key in that scheme only over payloads that cannot equal a proof text
  // (`IDENTITY_ECDSA_BYTES`); `signSparkInvoice` and `prepareTokenTransaction` sign with it only in Schnorr form, which
  // no ECDSA proof accepts; all others sign with leaf, deposit or FROST keys. So no sign request the proxy writes asks
  // the device, signing what the request carries, for a signature that verifies as an identity proof; the device
  // applies the same refusals itself (docs/spark-spike.md, section 9).
  // Every call is checked and forwarded as one plain-data copy of its arguments (`plainSignerArgs`), never as the
  // caller's objects, which could answer the encoding of the sign request differently than the check.
  // The same five calls sign in the scheme the LNURL server verifies (docs/lightning-address.md, section 4). After the
  // checks above, `signMessage` is forwarded only in the job `address`, and there only as the register message of the
  // job's row (`lnurlSignRefusal`: any other bytes in that job as `lnurl-register`; in every other job whatever it
  // carries, as `lnurl-message` or `sign-message`). The other four are refused in every job when their bytes are an
  // LNURL server message (`lnurl-message`, `isLnurlServerMessage`), so no operator challenge or user statement can
  // carry a register, transfer or any other such message to the device. None of the refusals writes a sign request.
  for (const method of SPARK_SIGNER_METHODS) {
    const proofBytes = IDENTITY_ECDSA_BYTES[method];
    spark[method] = async (...callerArgs: unknown[]) => {
      const args = plainSignerArgs(callerArgs);
      const current = jobOf(method);
      if (proofBytes) {
        const bytes = signerBytes(proofBytes(args));
        if (bytes === undefined) {
          throw new SignRefusedError(NOT_BYTES_REFUSAL);
        }
        if (isIdentityProofMessage(bytes)) {
          throw new SignRefusedError(IDENTITY_PROOF_REFUSAL);
        }
        const lnurlRefusal =
          method === 'signMessage'
            ? lnurlSignRefusal(bytes, current, now())
            : isLnurlServerMessage(bytes)
              ? LNURL_MESSAGE_REFUSAL
              : undefined;
        if (lnurlRefusal) {
          throw new SignRefusedError(lnurlRefusal);
        }
      }
      return bridge.call(accountId, current, 'spark', method, args);
    };
  }
  spark.getPublicKeyForLeaf = async (...callerArgs: unknown[]) => {
    const args = plainSignerArgs(callerArgs);
    const leafId = (Object(args[0]) as { id?: unknown }).id;
    const cached = leafKeys.get(leafId);
    if (cached !== undefined) {
      return cached;
    }
    const key = await bridge.call(accountId, job(), 'spark', 'getPublicKeyForLeaf', args);
    leafKeys.set(leafId, key);
    return key;
  };
  const breez: SdkSignerObject = {};
  for (const method of BREEZ_SIGNER_METHODS) {
    const signsDigest = DIGEST_SIGNERS.has(method);
    breez[method] = async (...callerArgs: unknown[]) => {
      const args = plainSignerArgs(callerArgs);
      const refusal = signsDigest ? digestPathRefusal(args[1]) : undefined;
      if (refusal) {
        throw new SignRefusedError(refusal);
      }
      return bridge.call(accountId, job(), 'breez', method, args);
    };
  }
  return { breez, spark };
}
