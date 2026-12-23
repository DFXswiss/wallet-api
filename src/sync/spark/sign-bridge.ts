import { types } from 'node:util';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../spark/spark-session';
import { SPARK_LIMITS } from '../../spark/spark.service';
import { SPARK_ANSWER_TOO_LARGE_CODE } from '../../spark/spark.store';
import type { Queryable } from '../database';
import { claimSigningPayload } from './claim-payload';
import { isLightningAddressRegisterMessage } from './lightning-address-name';
import { loginChallengeRefusal } from './login-challenge';
import {
  RenewContext,
  SIGN_CONTEXT_REFUSAL,
  SignContext,
  claimLeafIds,
  frostLeafIds,
  transferLeafIds,
} from './sign-context';
import { decodeSparkValue, encodeSparkValue } from './spark-codec';
import { type StoredLeafKeys, isStorableLeafId } from './spark-leaf-key-store';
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

  /**
   * Puts one signer call into the database as `job` and waits for the device's answer. `context` is the sign context
   * of the leaves the call names (`sign-context.ts`); it travels next to the arguments, as `request.context`.
   * `written` is told once the row is written, before the call waits: what it writes then is newer than this row, so
   * the device's poll (oldest first) hands this row out before it.
   */
  async call(
    accountId: string,
    job: SignJob,
    signer: 'spark' | 'breez',
    method: string,
    args: unknown[],
    context?: SignContext | RenewContext,
    written?: () => void,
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
      { args: encodeSparkValue(args), ...(context ? { context } : {}) },
      new Date(deadline),
    );
    written?.();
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

/**
 * What one leaf adds to the device's answer to `prepareClaim`, as wallet-api serializes it: the answer for a swap of
 * 14 leaves was 74,664 bytes, 5,333 per leaf, rounded up here. The answer to `prepareTransfer` grows the same way
 * (per leaf an encrypted package for every operator, and a new leaf key).
 */
export const SIGN_ANSWER_BYTES_PER_LEAF = 5_400;

/**
 * The most leaves a `prepareClaim` or a `prepareTransfer` may cover: as many as fit into half of the largest answer
 * wallet-api stores (`SPARK_LIMITS.maxAnswerBytes`, 512 KiB), 48. The other half is the margin for answers that grow
 * faster than the one measured (more operators, larger packages). A request over it is never put to a device: its
 * answer could not be stored (413 `SparkAnswerTooLarge`), and the device would have signed for nothing.
 */
export const MAX_SIGN_LEAVES = Math.floor(SPARK_LIMITS.maxAnswerBytes / 2 / SIGN_ANSWER_BYTES_PER_LEAF);

/** The refusal code of a `prepareClaim` or `prepareTransfer` over more leaves than `MAX_SIGN_LEAVES`. */
export const LEAF_LIMIT_REFUSAL = 'leaf-limit';

/**
 * The refusal code of a device whose answer wallet-api did not store because it was too large (413
 * `SparkAnswerTooLarge`): the device refuses the sign request with it instead of sending the answer again.
 */
export const ANSWER_TOO_LARGE_REFUSAL = SPARK_ANSWER_TOO_LARGE_CODE;

/**
 * How many transfers of one wallet whose claim answer was too large (413) are remembered; the oldest is dropped first.
 * A claim of such a transfer is refused by the proxy itself (`answer-too-large`) for as long as it is remembered, so
 * the device does not sign the same claim again at every sync only to have its answer refused again.
 */
export const MAX_TOO_LARGE_CLAIMS = 64;

/** The signer calls whose request names the leaves it covers (`leaves` of the first argument). */
const LEAF_METHODS = new Set<string>(['prepareClaim', 'prepareTransfer']);

/** How many leaves the request of a `prepareClaim` or `prepareTransfer` covers; 0 when it names none as a list. */
export function signLeafCount(request: unknown): number {
  const leaves = (Object(request) as { leaves?: unknown }).leaves;
  return Array.isArray(leaves) ? leaves.length : 0;
}

/** A refusal of a Spark signer call, by the proxy itself or by the device: the method and the refusal code. */
export type SignRefusal = { method: string; code: string };

/**
 * Answers the sign context of the leaves a signer call names, or undefined when there is none to hand over: for
 * `swap` the leaves a `prepareTransfer` gives to the service provider, for `claim` the leaves a `prepareClaim` brings
 * to the wallet, for `renew` the wallet's own leaves a `signFrost` renews. `request` is the first argument of the call.
 */
export type SignContextSource = (
  purpose: 'swap' | 'claim' | 'renew',
  leafIds: readonly string[],
  request: unknown,
) => Promise<SignContext | RenewContext | undefined>;

/** The refusal code of a renewal whose leaves have no renewal context to hand over (`renewContext`). */
export const RENEW_CONTEXT_REFUSAL = 'renew-context';

/** The refusal code of a renewal in a job the device signs none in (`RENEW_JOBS`). */
export const RENEW_JOB_REFUSAL = 'renew-job';

/** The jobs in which the device signs a renewal (`SPARK_CLAIM_JOBS` of `@dfx.swiss/wallet`): a sync, and a send. */
export const RENEW_JOBS: ReadonlySet<SparkJob> = new Set<SparkJob>(['claim', 'send']);

/**
 * The Spark signer calls the device never signs, in any job (`NEVER` of the sign policy of `@dfx.swiss/wallet`): the
 * static deposit and watchtower calls and `prepareTokenTransaction`, which no flow of this service starts;
 * `signSparkInvoice`, a BIP340 signature of the identity key over a hash the request brings, which the device cannot
 * tell from the authorization of a token transaction; and `signLeafRefundSpend`, a plain signature of a leaf key over
 * 32 bytes of the request, which SDK 0.28.3 asks for only for the optional fee ladder of a refund. The proxy refuses
 * them itself (`NEVER_SIGNED_REFUSAL`), without a sign request: the device would refuse each of them anyway.
 */
export const NEVER_SIGNED_METHODS: ReadonlySet<string> = new Set([
  'getStaticDepositPublicKey',
  'prepareStaticDeposit',
  'prepareStaticDepositClaim',
  'startStaticDepositRefund',
  'signStaticDepositRefund',
  'startWatchtowerExitRecovery',
  'signWatchtowerExitRecovery',
  'prepareTokenTransaction',
  'signSparkInvoice',
  'signLeafRefundSpend',
]);

/** The refusal code of a call of `NEVER_SIGNED_METHODS`. */
export const NEVER_SIGNED_REFUSAL = 'never-signed';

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

/**
 * How many claim signing payloads of one wallet wait for their `signMessage`; the oldest is dropped first. The device
 * keeps the same number of open claims (`@dfx.swiss/wallet`), so neither side holds a message the other has dropped
 * for longer than one claim.
 */
export const MAX_OPEN_CLAIM_PAYLOADS = 16;

/**
 * The longest claim signing payload that is opened, in bytes: the largest answer wallet-api stores
 * (`SPARK_LIMITS.maxAnswerBytes`). The payload is built from the packages of a stored answer, so it is shorter than
 * that answer as JSON; a longer one cannot come from an answer the endpoints accepted, and no `signMessage` is
 * forwarded for it. The device bounds the message it signs the same way.
 */
export const MAX_CLAIM_MESSAGE_BYTES = SPARK_LIMITS.maxAnswerBytes;

/**
 * The jobs in which the sync service claims a transfer: a sync (`claim`) and a send, whose leaf swap ends with the
 * claim of the leaves that come back. Only a `prepareClaim` of one of them opens a claim signing payload.
 */
export const CLAIM_JOBS: ReadonlySet<SparkJob> = new Set<SparkJob>(['claim', 'send']);

/**
 * The most leaf key requests one claim has on their way early (`proxySigners`, "Early leaf keys"): one less than the
 * sign requests a device gets per poll (`SPARK_LIMITS.signRequestBatch`), so a `prepareClaim` and its first key
 * requests fit into one poll when the device sees them together (its poll may also return the claim alone, as soon as
 * that row is visible). The leaves after them are asked for in the next round, once the claim and these are answered.
 */
export const MAX_EARLY_KEY_REQUESTS = SPARK_LIMITS.signRequestBatch - 1;

/**
 * The one message a wallet may still have signed for a claim: its bytes (hex), the job that prepared the claim, and
 * the leaves the claim brings.
 */
type OpenClaim = { payload: string; job: SignJob; leafIds: readonly string[] };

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
 * Why the proxy does not forward a `signMessage` in a job other than `address` (docs/lightning-address.md, section 4):
 * there every `signMessage` but the signing payload of an open claim (`proxySigners`) is refused, an LNURL server
 * message (also the register of a row) as `lnurl-message`, anything else as `sign-message`. The job `address` is
 * decided by `lnurlSignRefusal`, which forwards only the
 * register message of the job's row. While `lightningAddress` is off, `lnurlDomain` is unset (spark-sdk-build.ts) and
 * the SDK asks for no LNURL signature at all.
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
 * labelled with `job()`, the wallet's current job, except the operator login, which is always `session`, and except
 * what the proxy refuses itself, without a sign request (below).
 *
 * The leaf key cache has two levels: a map that lives as long as this wallet's instance, and, with `storedLeafKeys`,
 * the table `spark_leaf_key` (`spark-leaf-key-store.ts`), by account, identity public key of the session and leaf id,
 * which outlives a restart of the sync service and a reopen of the wallet. A leaf found in neither goes to the device
 * exactly as before; its answer is kept in both, in the table only when it is a leaf public key. A refusal or a
 * timeout throws as before and is kept nowhere. A failed or malformed read of the table asks the device, and a failed
 * write is logged, so the table never fails a call (`StoredLeafKeys`). For one identity the SDK's signer derives the
 * key from the leaf id alone (docs/spark-spike.md, section 4), so a stored key is the device's answer.
 *
 * Early leaf keys: SDK 0.28.3 asks for the public key of each leaf a claim brings one after the other, each waiting for
 * the device (`sign_claim_refunds`), also in the claim that ends a leaf swap inside a send. Its `prepareClaim` names
 * those leaves already, so when the proxy forwards a `prepareClaim` in a claim job (`CLAIM_JOBS`), it looks up the keys
 * of the leaves not in memory as soon as the `prepareClaim` row is written, in the same order as a key call (the
 * table, then the device): as the job and job reference of that `prepareClaim`, taken when it was called, in rounds of
 * at most `MAX_EARLY_KEY_REQUESTS`, the next once the `prepareClaim` and every lookup of the round before are answered.
 * A key call for a leaf whose key is on its way waits for that lookup, so no leaf is asked for twice at once. An early
 * request that fails is not remembered and fails nothing, and no further early request of that claim is started.
 * After a refusal or a timeout the SDK's own call then asks the device as without it; after a stop of the bridge it
 * fails at once with `SignStoppedError`, as it would without early requests. A `prepareClaim` the
 * proxy refuses itself makes no early request; only public keys are asked for early.
 */
export function proxySigners(
  bridge: SignBridge,
  accountId: string,
  identityPublicKey: string,
  job: () => SignJob,
  // Told of every refusal of a Spark signer call, before the call throws: the SDK passes a signer's error on as text
  // of its own, so the wallet learns the code here (SparkWallets).
  onRefused: (refusal: SignRefusal) => void = () => undefined,
  // The sign context of a `prepareTransfer` (a leaf swap) and of a `prepareClaim`: the device rebuilds the refunds of
  // their leaves from it and signs for none without it (docs/spark-spike.md, 6.3). With a source, such a call becomes
  // a sign request only together with its context; one whose leaves have none to hand over is refused here
  // (`sign-context`), before a sign request is written. The same source answers the renewal context of a `signFrost`
  // that renews leaves (docs/spark-spike.md, 6.6; `renew-context` without one). Without a source the calls go out as
  // they are.
  contextOf?: SignContextSource,
  // The clock of the time checks: the timestamp of a login challenge (`loginChallengeRefusal`) and of the register
  // message of the job `address` (`lnurlSignRefusal`).
  now: () => number = Date.now,
  // The second level of the leaf key cache (see above); without it the keys live only as long as this instance.
  storedLeafKeys?: StoredLeafKeys,
): { breez: SdkSignerObject; spark: SdkSignerObject; namePackage: (leafIds: readonly string[]) => void } {
  const leafKeys = new Map<unknown, unknown>();
  // The key requests of leaves that are on their way to the device, by leaf id. An early one (`early`) never rejects:
  // a call that finds it waits for it and then looks again. Any other is a key call of the SDK, whose answer and error
  // every call for the same leaf shares. A request is put in only for a leaf that has none, and leaves the map when it
  // has ended, so a leaf has at most one request on its way.
  const keyRequests = new Map<unknown, { early: boolean; done: Promise<unknown> }>();
  const sameJob = (a: SignJob, b: SignJob) => a.job === b.job && a.jobRef === b.jobRef;
  // The key of one leaf that is not in memory: the stored key (the second level, above), else the device, asked as
  // `labelled`. Either is kept in memory, and a fresh answer is stored as well. A refusal or a timeout throws, and
  // nothing is kept.
  const deviceKey = async (leafId: unknown, args: unknown[], labelled: SignJob): Promise<unknown> => {
    const persisted = storedLeafKeys && isStorableLeafId(leafId) ? storedLeafKeys : undefined;
    const stored = await persisted?.read(accountId, identityPublicKey, leafId as string);
    if (stored !== undefined) {
      leafKeys.set(leafId, stored);
      return stored;
    }
    const key = await bridge.call(accountId, labelled, 'spark', 'getPublicKeyForLeaf', args);
    leafKeys.set(leafId, key);
    await persisted?.write(accountId, identityPublicKey, leafId as string, key);
    return key;
  };
  const track = (leafId: unknown, early: boolean, request: Promise<unknown>): Promise<unknown> => {
    const done = request.finally(() => keyRequests.delete(leafId));
    keyRequests.set(leafId, { early, done });
    return done;
  };
  // The early key requests of one `prepareClaim` (see above): the leaves of `leafIds` neither in memory nor on their
  // way when their turn comes, as `claimJob`, in rounds of at most `MAX_EARLY_KEY_REQUESTS`. `start` is called once the
  // `prepareClaim` row is written and starts the first round; `answered` once the device answered that call, `stop`
  // when it failed. A later round starts only when the `prepareClaim` is answered and every request of the round before
  // has ended, none of them failed: a failed early request, a failed `prepareClaim` and a job other than `claimJob`
  // close it, whatever order the outcomes are read in, so no early request starts after any of them was seen.
  const earlyKeys = (leafIds: readonly string[], claimJob: SignJob) => {
    const queue = [...new Set(leafIds)];
    let open = true;
    let written = false;
    let answered = false;
    let running = 0;
    const round = (): void => {
      // Never before the `prepareClaim` row is written, so no early row is older than its claim.
      if (!written || !open || running > 0) {
        return;
      }
      if (!sameJob(job(), claimJob)) {
        open = false;
        return;
      }
      while (running < MAX_EARLY_KEY_REQUESTS && queue.length > 0) {
        const leafId = queue.shift() as string;
        if (leafKeys.get(leafId) !== undefined || keyRequests.has(leafId)) {
          continue;
        }
        running++;
        const request = deviceKey(leafId, [{ id: leafId }], claimJob).then(
          () => undefined,
          () => {
            open = false;
          },
        );
        void track(leafId, true, request).then(() => {
          running--;
          if (answered) {
            round();
          }
        });
      }
    };
    return {
      start: () => {
        written = true;
        round();
      },
      answered: () => {
        answered = true;
        round();
      },
      stop: () => {
        open = false;
      },
    };
  };
  // The claim signing payload each of this wallet's transfers may still have signed, by transfer id: the message the
  // proxy built itself from the newest `prepareClaim` request of that transfer and the device's answer to it, with the
  // job that prepared it. A transfer has at most one; it is forwarded once (`takeClaim`).
  const openClaims = new Map<string, OpenClaim>();
  // The transfers whose claim the device refused because wallet-api did not take its answer (413), oldest first
  // (`MAX_TOO_LARGE_CLAIMS`): for the life of this wallet's instance none of them is put to the device again.
  const tooLargeClaims = new Set<string>();
  // True, and the message is used up, only when `message` is byte for byte the open payload of a transfer and `current`
  // is the job that prepared that claim. Anything else changes nothing: no other message uses a payload up.
  const takeClaim = (message: Buffer, current: SignJob): boolean => {
    const hex = message.toString('hex');
    for (const [transferId, open] of openClaims) {
      if (open.payload === hex) {
        if (open.job.job !== current.job || open.job.jobRef !== current.jobRef) {
          return false;
        }
        openClaims.delete(transferId);
        // The claim is complete on the device's side: a `signFrost` for its leaves from now on is no refund of it.
        open.leafIds.forEach((id) => named.ids.delete(id));
        return true;
      }
    }
    return false;
  };
  // The leaves the `prepareTransfer` and `prepareClaim` calls of the current job named, whose refunds the SDK signs
  // with `signFrost` next (a claim's until its `signMessage`). A `signFrost` for none of them is a renewal of leaves
  // the wallet holds (docs/spark-spike.md, 6.6); one for any of them is the refunds of that call and carries no
  // context. Another job starts with no leaves named.
  const named = { job: SESSION_JOB as SignJob, ids: new Set<string>() };
  const namedIn = (current: SignJob): Set<string> => {
    if (named.job.job !== current.job || named.job.jobRef !== current.jobRef) {
      named.job = current;
      named.ids = new Set();
    }
    return named.ids;
  };
  const jobOf = (method: string) => (method === LOGIN_METHOD ? SESSION_JOB : job());
  const spark: SdkSignerObject = {
    isRemote: () => true,
    // Asked synchronously by SDK 0.28.3, which sets `adaptorV2` on a FROST job only for a signer that answers true.
    // The device signer of `@dfx.swiss/wallet` (SDK 0.28.3) refuses every job with that flag (deny by default), so
    // the answer is false and no job carries it.
    supportsAdaptorV2: () => false,
    getIdentityPublicKey: async () => ({ bytes: hexToBytes(identityPublicKey) }),
  };
  // Domain separation: the identity proof of wallet-api (docs/spark-spike.md, section 9) is an ECDSA signature by the
  // identity key over SHA-256 of a text that contains its title. It is signed only in the device's own flow. No
  // request that could yield one becomes a sign request. A call that signs caller-chosen bytes with the identity key
  // in that scheme (`signMessage`, `signAuthenticationChallenge`, and the `userStatement` of
  // `prepareStaticDepositClaim`, `startStaticDepositRefund` and `startWatchtowerExitRecovery`) is checked, and all but
  // `signMessage` (forwarded only as the signing payload of a claim package, see below) are forwarded only when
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
  // no ECDSA proof accepts; all others sign with leaf, deposit or FROST keys. The calls the device never signs
  // (`NEVER_SIGNED_METHODS`, among them `signSparkInvoice`) become no sign request at all. So no sign request the proxy writes asks
  // the device, signing what the request carries, for a signature that verifies as an identity proof; the device
  // applies the same refusals itself (docs/spark-spike.md, section 9).
  // The same five calls would also sign a message of an LNURL server (the scheme Breez's LNURL server verifies), which
  // can register, hand over or remove a Lightning address of the identity. Only the job `address` registers one, and
  // only the name of its row on that row's domain: `signMessage` is forwarded in that job only as exactly that register
  // message (`lnurlSignRefusal`, any other bytes there as `lnurl-register`), and in every other job only as the signing
  // payload of a claim package the device just prepared (`claim-payload.ts`), which SDK 0.28.3 signs at the end of every
  // claim (any other bytes as `lnurl-message` or `sign-message`, `signMessageRefusal`). The other four are refused in
  // every job when their bytes are an LNURL server message (`lnurl-message`, `isLnurlServerMessage`), so no operator
  // challenge or user statement can carry a register, transfer or any other such message to the device. None of the
  // refusals writes a sign request. While the Lightning address is off the SDK is built without an LNURL server
  // (`buildSparkSdk`), so it asks for no LNURL signature at all.
  // Every call is checked and forwarded as one plain-data copy of its arguments (`plainSignerArgs`), never as the
  // caller's objects, which could answer the encoding of the sign request differently than the check.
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
        // A `signMessage` of the job `address` is forwarded only as the register message of the job's row; anything
        // else there is `lnurl-register`. In every other job, and on the other four calls, an LNURL server message is
        // refused as `lnurl-message`.
        const lnurlRefusal =
          method === 'signMessage' && current.job === 'address'
            ? lnurlSignRefusal(bytes, current, now())
            : isLnurlServerMessage(bytes)
              ? LNURL_MESSAGE_REFUSAL
              : undefined;
        if (lnurlRefusal) {
          throw new SignRefusedError(lnurlRefusal);
        }
      }
      // After the checks above, so a proof text or an LNURL message keeps its own code on every call.
      if (NEVER_SIGNED_METHODS.has(method)) {
        throw new SignRefusedError(NEVER_SIGNED_REFUSAL);
      }
      // The operator login signs the bytes it is given with the identity key, so only a login challenge is forwarded:
      // one of the two messages SDK 0.28.3 signs there, in its one encoding, issued to this wallet's identity, with a
      // timestamp of now (`login-challenge.ts`, docs/spark-spike.md, 6.2). Checked above: the bytes are bytes.
      if (method === LOGIN_METHOD) {
        const refusal = loginChallengeRefusal(signerBytes(args[0]) as Buffer, identityPublicKey, now());
        if (refusal) {
          throw new SignRefusedError(refusal);
        }
      }
      // Checked above: the bytes of a `signMessage` are bytes. In the job `address` it passed above only as the register
      // message of the job's row. In every other job exactly one message is forwarded, once per claim: the signing
      // payload the proxy built itself from the `prepareClaim` request of a transfer and the device's answer to it,
      // whole and unchanged, in the job that prepared that claim (`openClaims`, docs/spark-spike.md, 6.2). Every other
      // `signMessage` is refused as `signMessageRefusal` names it (an LNURL server message was refused above as
      // `lnurl-message`, so here `sign-message`).
      if (
        method === 'signMessage' &&
        current.job !== 'address' &&
        !takeClaim(signerBytes(args[0]) as Buffer, current)
      ) {
        throw new SignRefusedError(signMessageRefusal(signerBytes(args[0]) as Buffer));
      }
      const claimed = method === 'prepareClaim' ? (Object(args[0]) as { transferId?: unknown }).transferId : undefined;
      if (typeof claimed === 'string') {
        // A claim that is prepared again starts over: the message of its earlier attempt is no longer signed.
        openClaims.delete(claimed);
        // The device's answer to a claim of this transfer was too large to store (413): the same leaves give the same
        // answer, so it is not signed again. The transfer stays pending at the operators.
        if (tooLargeClaims.has(claimed)) {
          onRefused({ method, code: ANSWER_TOO_LARGE_REFUSAL });
          throw new SignRefusedError(ANSWER_TOO_LARGE_REFUSAL);
        }
      }
      // The leaf cap: a claim or a transfer over more leaves than fit into an answer wallet-api stores is refused
      // here, before any sign request is written, so no device signs for an answer that cannot be stored.
      if (LEAF_METHODS.has(method) && signLeafCount(args[0]) > MAX_SIGN_LEAVES) {
        onRefused({ method, code: LEAF_LIMIT_REFUSAL });
        throw new SignRefusedError(LEAF_LIMIT_REFUSAL);
      }
      let context: SignContext | RenewContext | undefined;
      let early: ReturnType<typeof earlyKeys> | undefined;
      if (LEAF_METHODS.has(method)) {
        const claim = method === 'prepareClaim';
        const leafIds = claim ? claimLeafIds(args[0]) : transferLeafIds(args[0]);
        // Named before the device is asked: the SDK signs their refunds next, also when this call is refused.
        leafIds?.forEach((id) => namedIn(current).add(id));
        if (contextOf) {
          context = leafIds && (await contextOf(claim ? 'claim' : 'swap', leafIds, args[0]));
          if (!context) {
            onRefused({ method, code: SIGN_CONTEXT_REFUSAL });
            throw new SignRefusedError(SIGN_CONTEXT_REFUSAL);
          }
        }
        // Early leaf keys (see above): every check of the proxy passed, so this claim goes to the device.
        const unknownKeys =
          claim && CLAIM_JOBS.has(current.job)
            ? leafIds?.filter((id) => leafKeys.get(id) === undefined && !keyRequests.has(id))
            : undefined;
        if (unknownKeys?.length) {
          early = earlyKeys(unknownKeys, current);
        }
      }
      // A renewal (docs/spark-spike.md, 6.6): a `signFrost` whose jobs all name leaves, none of them named by a
      // `prepareTransfer` or `prepareClaim` of this job. It travels with the renewal context of exactly its leaves,
      // in the order the jobs name them, or not at all: the device signs a `signFrost` with a context only as a
      // renewal it built itself, and one without as the refunds of a call of its job. Neither code names the end of a
      // job: the SDK keeps a leaf it could not renew and tries again with a later sync.
      const renewed = contextOf && method === 'signFrost' ? frostLeafIds(args[0]) : undefined;
      if (renewed && !renewed.some((id) => namedIn(current).has(id))) {
        if (!RENEW_JOBS.has(current.job)) {
          onRefused({ method, code: RENEW_JOB_REFUSAL });
          throw new SignRefusedError(RENEW_JOB_REFUSAL);
        }
        context = await (contextOf as SignContextSource)('renew', renewed, args[0]);
        if (!context) {
          onRefused({ method, code: RENEW_CONTEXT_REFUSAL });
          throw new SignRefusedError(RENEW_CONTEXT_REFUSAL);
        }
      }
      let answer: unknown;
      try {
        answer = early
          ? await bridge.call(accountId, current, 'spark', method, args, context, early.start)
          : context
            ? await bridge.call(accountId, current, 'spark', method, args, context)
            : await bridge.call(accountId, current, 'spark', method, args);
      } catch (error) {
        // The SDK asks for no key of a claim that failed: no further early request of it is started.
        early?.stop();
        if (error instanceof SignRefusedError) {
          if (typeof claimed === 'string' && error.code === ANSWER_TOO_LARGE_REFUSAL) {
            tooLargeClaims.add(claimed);
            if (tooLargeClaims.size > MAX_TOO_LARGE_CLAIMS) {
              tooLargeClaims.delete(tooLargeClaims.values().next().value as string);
            }
          }
          onRefused({ method, code: error.code });
        }
        throw error;
      }
      // The SDK asks for the keys of an answered claim next: the later rounds of early requests may start.
      early?.answered();
      if (typeof claimed === 'string' && CLAIM_JOBS.has(current.job)) {
        const payload = claimSigningPayload(args[0], answer);
        if (payload && payload.length <= MAX_CLAIM_MESSAGE_BYTES) {
          openClaims.set(claimed, {
            payload: payload.toString('hex'),
            job: current,
            leafIds: claimLeafIds(args[0]) ?? [],
          });
          if (openClaims.size > MAX_OPEN_CLAIM_PAYLOADS) {
            openClaims.delete(openClaims.keys().next().value as string);
          }
        }
      }
      return answer;
    };
  }
  spark.getPublicKeyForLeaf = async (...callerArgs: unknown[]) => {
    const args = plainSignerArgs(callerArgs);
    const leafId = (Object(args[0]) as { id?: unknown }).id;
    for (;;) {
      const cached = leafKeys.get(leafId);
      if (cached !== undefined) {
        return cached;
      }
      const pending = keyRequests.get(leafId);
      if (pending === undefined) {
        break;
      }
      if (!pending.early) {
        return pending.done;
      }
      // An early request never rejects: answered, the key is in memory. Refused or timed out, this call asks the device
      // itself; after a stop of the bridge it fails at once with `SignStoppedError` and writes no row.
      await pending.done;
    }
    return track(leafId, false, deviceKey(leafId, args, job()));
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
  // The leaves of a package the device signed (`publishSignedTransferPackage`): the SDK signs their refunds with
  // `signFrost` when it publishes the package, without a `prepareTransfer` call of the job, because the device signed
  // that request as the package itself. Named in the current job, such a `signFrost` is the refunds of the package and
  // no renewal: it carries no renewal context, and the device judges it against the package it signed.
  const namePackage = (leafIds: readonly string[]): void => {
    const ids = namedIn(job());
    leafIds.forEach((id) => ids.add(id));
  };
  return { breez, spark, namePackage };
}
