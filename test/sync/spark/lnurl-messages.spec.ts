import { createHash } from 'node:crypto';
import {
  IDENTITY_PROOF_REFUSAL,
  LNURL_MESSAGE_REFUSAL,
  LOGIN_METHOD,
  NEVER_SIGNED_REFUSAL,
  SESSION_JOB,
  SIGN_MESSAGE_REFUSAL,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignRequestStore,
  isLnurlServerMessage,
  proxySigners,
  signMessageRefusal,
} from '../../../src/sync/spark/sign-bridge';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../../src/spark/spark-session';
import { LOGIN_CHALLENGE_REFUSAL } from '../../../src/sync/spark/login-challenge';
import { operatorLoginChallenge } from '../support/login-challenge';

/**
 * The LNURL server messages at the proxy signer outside the job `address` (Lightning address,
 * docs/lightning-address.md, sections 4 and 12), in the jobs `session`, `claim`, `receive` and `send`: every
 * `signMessage` is refused without a sign request: bytes that contain the identity proof's title as `identity-proof`,
 * any other LNURL server message (every message with the prefix `breez-lnurl:` and the forms from before `v2`, the
 * register included) as `lnurl-message`, and any other bytes as `sign-message`. The four other calls that sign
 * caller-chosen bytes with the identity key (the operator login and the deposit, refund and exit statements) refuse
 * bytes that contain the identity proof's title as `identity-proof` and any other LNURL server message as
 * `lnurl-message`, and still forward operator challenges and statements, and `isLnurlServerMessage` recognises the
 * messages by their bytes. In the job `address` the identity proof's title keeps
 * `identity-proof` as well; its register check (the exact register message of the job's row is forwarded, any other
 * bytes are refused as `lnurl-register`) is tested in test/sync/spark/sign-bridge.spec.ts.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const OTHER_IDENTITY = `03${'cd'.repeat(32)}`;
const DOMAIN = 'dfx.swiss';
const NAME = '0123456789abcdef';
const TIMESTAMP = '1800000000';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest();
const DESCRIPTION_HASH = sha256(`Pay to ${NAME}@${DOMAIN}`).toString('hex');

/** The messages of `breez-sdk/lnurl-models/src/signed_message.rs` (SDK 0.28.3): fields joined by LF, no final LF. */
const v2 = (...fields: string[]) => ['breez-lnurl:v2', ...fields].join('\n');

const V2_MESSAGES: Record<string, string> = {
  register: v2('register', DOMAIN, NAME, DESCRIPTION_HASH, TIMESTAMP),
  unregister: v2('unregister', DOMAIN, NAME, TIMESTAMP),
  recover: v2('recover', DOMAIN, IDENTITY, TIMESTAMP),
  'transfer-from': v2('transfer-from', DOMAIN, NAME, IDENTITY, OTHER_IDENTITY, TIMESTAMP),
  'transfer-to': v2('transfer-to', DOMAIN, NAME, IDENTITY, OTHER_IDENTITY, DESCRIPTION_HASH, TIMESTAMP),
  available: v2('available', DOMAIN, IDENTITY, NAME, TIMESTAMP),
  metadata: v2('metadata', DOMAIN, IDENTITY, TIMESTAMP),
  // What a syncWallet asks for with the SDK's mainnet default (test/sync/spark/spark-sdk-lnurl.spec.ts).
  'metadata on breez.tips': v2('metadata', 'breez.tips', IDENTITY, TIMESTAMP),
  // A register of another domain or name, without a description (0.28.3), or with a final line end.
  'register of another name': v2('register', 'breez.tips', 'satoshi', '', TIMESTAMP),
  'register with a final LF': `${v2('register', DOMAIN, NAME, DESCRIPTION_HASH, TIMESTAMP)}\n`,
  // Any later message of the namespace.
  'an unknown v3 message': 'breez-lnurl:v3\nsomething',
};

/** The forms from before `v2` the server still verifies (`breez-sdk/lnurl/src/routes.rs`, 0.28.3). */
const LEGACY_MESSAGES: Record<string, string> = {
  'legacy register or unregister': `${NAME}-${TIMESTAMP}`,
  'legacy register of a chosen name': `satoshi.nakamoto-${TIMESTAMP}`,
  'legacy unregister': `unregister:${NAME}-${TIMESTAMP}`,
  'legacy recover or metadata': `${IDENTITY}-${TIMESTAMP}`,
  'legacy transfer': `transfer:${NAME}-${OTHER_IDENTITY}`,
  'legacy transfer of a chosen name': `transfer:satoshi-${OTHER_IDENTITY.toUpperCase()}`,
};

const LNURL_MESSAGES: [string, string][] = [...Object.entries(V2_MESSAGES), ...Object.entries(LEGACY_MESSAGES)];

/** The bytes in both forms the SDK hands its signer. */
const forms = (text: string): [string, unknown][] => [
  ['Uint8Array', new TextEncoder().encode(text)],
  ['number array', [...Buffer.from(text, 'utf8')]],
];

/** A protobuf varint. */
function varint(value: number): number[] {
  const bytes: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    bytes.push((rest % 0x80) | 0x80);
    rest = Math.floor(rest / 0x80);
  }
  bytes.push(rest);
  return bytes;
}

/**
 * An operator challenge as the SDK signs it (`spark/src/operator/rpc/auth.rs`: `challenge.encode_to_vec()` of
 * `spark_authn.Challenge`: version 1, timestamp, a 32-byte nonce, the public key).
 */
function operatorChallenge(seed: number): Uint8Array {
  const nonce = sha256(`nonce ${seed}`);
  const key = Buffer.concat([Buffer.from([0x04]), sha256(`x ${seed}`), sha256(`y ${seed}`)]);
  return new Uint8Array([
    0x08,
    0x01,
    0x10,
    ...varint(1_800_000_000 + seed),
    0x1a,
    nonce.length,
    ...nonce,
    0x22,
    key.length,
    ...key,
  ]);
}

const le = (value: number, bytes: number) => {
  const out = Buffer.alloc(bytes);
  out.writeUIntLE(value, 0, Math.min(bytes, 6));
  return out;
};

/**
 * A static-deposit statement (`serialize_static_deposit_claim_payload`, `spark/src/services/deposit.rs`): the action,
 * the network, the txid in hex, vout (u32 LE), the request type (0 fixed, 2 refund), the credit (u64 LE) and the
 * signing payload (the SSP's DER signature for a claim, the sighash for a refund).
 */
function depositStatement(seed: number, requestType: number, payload: Buffer): Uint8Array {
  return Buffer.concat([
    Buffer.from('claim_static_deposit', 'utf8'),
    Buffer.from('bitcoin', 'utf8'),
    Buffer.from(sha256(`txid ${seed}`).toString('hex'), 'utf8'),
    le(seed % 4, 4),
    Buffer.from([requestType]),
    le(10_000 + seed, 8),
    payload,
  ]);
}

const derSignature = (seed: number) =>
  Buffer.concat([
    Buffer.from([0x30, 0x44, 0x02, 0x20]),
    sha256(`r ${seed}`),
    Buffer.from([0x02, 0x20]),
    sha256(`s ${seed}`),
  ]);

/** A watchtower exit statement (`recovery_statement`, `spark/src/services/watchtower_recovery.rs`). */
function exitStatement(seed: number): Uint8Array {
  const leafId = [8, 4, 4, 4, 12].map((length, part) =>
    sha256(`leaf ${seed} ${part}`).toString('hex').slice(0, length),
  );
  return Buffer.concat([
    Buffer.from('recover_watchtower_exited_leaf', 'utf8'),
    Buffer.from('MAINNET', 'utf8'),
    Buffer.from(leafId.join('-'), 'utf8'),
    sha256(`sighash ${seed}`),
  ]);
}

const STATEMENT_METHODS = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];
const JOBS: SignJob[] = [
  SESSION_JOB,
  { job: 'claim', jobRef: null },
  { job: 'receive', jobRef: 'r1' },
  { job: 'send', jobRef: 's1' },
];

/** The proxy signers over a real SignBridge whose store records every sign request it would write. */
function setup() {
  const inserted: unknown[][] = [];
  const store = {
    insert: jest.fn(async (...args: unknown[]) => {
      inserted.push(args);
      return `id-${inserted.length}`;
    }),
    read: jest.fn(async () => ({ status: 'answered', answer: { bytes: [9] }, refusal_code: null })),
  };
  const bridge = new SignBridge(store as unknown as SignRequestStore, {
    signTimeoutMs: 1000,
    loginSignTimeoutMs: 1000,
  });
  const current = { job: JOBS[0] };
  const signers = proxySigners(bridge, ACCOUNT, IDENTITY, () => current.job);
  const call = (method: string, arg: unknown) => (signers.spark[method] as (value: unknown) => Promise<unknown>)(arg);
  const refusalOf = (method: string, arg: unknown) =>
    call(method, arg).then(
      () => undefined,
      (error: unknown) => (error instanceof SignRefusedError ? error.code : error),
    );
  return { inserted, current, call, refusalOf };
}

describe('LNURL server messages at the proxy signer (Lightning address, step L0)', () => {
  // The job `address` forwards the register message of its row; its check is in test/sync/spark/sign-bridge.spec.ts.
  it('refuses every LNURL server message as a signMessage, the register included, under every job but address', async () => {
    const { inserted, current, refusalOf } = setup();
    for (const job of JOBS) {
      current.job = job;
      for (const [label, text] of LNURL_MESSAGES) {
        for (const [form, bytes] of forms(text)) {
          expect([job.job, label, form, await refusalOf('signMessage', bytes)]).toEqual([
            job.job,
            label,
            form,
            LNURL_MESSAGE_REFUSAL,
          ]);
        }
      }
    }
    expect(inserted).toEqual([]);
  });

  it('refuses every other signMessage with its own code, without a sign request', async () => {
    const { inserted, refusalOf } = setup();
    for (const text of ['', 'hello', 'Breez-lnurl:v2\nregister', ' breez-lnurl:v2', `${NAME}-${TIMESTAMP}x`]) {
      expect([text, await refusalOf('signMessage', new TextEncoder().encode(text))]).toEqual([
        text,
        SIGN_MESSAGE_REFUSAL,
      ]);
    }
    expect(await refusalOf('signMessage', new Uint8Array([0xff, 0xfe, 0x2d, 0x31]))).toBe(SIGN_MESSAGE_REFUSAL);
    // The identity proof's title keeps its own code.
    expect(await refusalOf('signMessage', new TextEncoder().encode(SPARK_IDENTITY_PROOF_TITLE))).toBe(
      IDENTITY_PROOF_REFUSAL,
    );
    expect(inserted).toEqual([]);
  });

  // Bypass: the four other calls sign caller-chosen bytes with the identity key in the scheme the LNURL server
  // verifies, so a compromised sync service could pass an LNURL message as an operator challenge or a statement.
  it('refuses every LNURL server message, the register included, as an operator challenge or a user statement', async () => {
    const { inserted, current, refusalOf } = setup();
    const outcomes: string[] = [];
    for (const job of JOBS) {
      current.job = job;
      for (const [label, text] of LNURL_MESSAGES) {
        for (const [form, bytes] of forms(text)) {
          expect([label, form, await refusalOf(LOGIN_METHOD, bytes)]).toEqual([label, form, LNURL_MESSAGE_REFUSAL]);
          outcomes.push(`${LOGIN_METHOD} ${label}`);
          for (const method of STATEMENT_METHODS) {
            const request = { index: 0, leafId: { id: 'leaf-1' }, userStatement: bytes };
            expect([method, label, form, await refusalOf(method, request)]).toEqual([
              method,
              label,
              form,
              LNURL_MESSAGE_REFUSAL,
            ]);
            outcomes.push(`${method} ${label}`);
          }
        }
      }
    }
    expect(outcomes).toHaveLength(JOBS.length * LNURL_MESSAGES.length * 2 * 4);
    expect(inserted).toEqual([]);
  });

  it('refuses no operator challenge or statement as an LNURL message: each meets its own rule', async () => {
    const { inserted, current, call, refusalOf } = setup();
    current.job = { job: 'receive', jobRef: 'r1' };
    const seeds = Array.from({ length: 64 }, (_, seed) => seed);
    for (const seed of seeds) {
      // A made-up operator challenge is no LNURL message; it is refused only as no login challenge of this wallet.
      const challenge = operatorChallenge(seed);
      expect(isLnurlServerMessage(Buffer.from(challenge))).toBe(false);
      expect(await refusalOf(LOGIN_METHOD, challenge)).toBe(LOGIN_CHALLENGE_REFUSAL);
      const statements: [string, Uint8Array][] = [
        ['prepareStaticDepositClaim', depositStatement(seed, 0, derSignature(seed))],
        ['startStaticDepositRefund', depositStatement(seed, 2, sha256(`refund sighash ${seed}`))],
        ['startWatchtowerExitRecovery', exitStatement(seed)],
      ];
      for (const [method, userStatement] of statements) {
        // No LNURL message either; these are calls the device never signs (`never-signed`).
        expect(isLnurlServerMessage(Buffer.from(userStatement))).toBe(false);
        const arg = { index: seed, leafId: { id: `leaf-${seed}` }, userStatement };
        expect(await refusalOf(method, arg)).toBe(NEVER_SIGNED_REFUSAL);
      }
    }
    expect(inserted).toEqual([]);
    // A login challenge of an operator to this wallet's identity, of now, is forwarded, labelled `session`.
    await expect(call(LOGIN_METHOD, operatorLoginChallenge(IDENTITY))).resolves.toEqual({ bytes: [9] });
    expect(inserted[0].slice(1, 4)).toEqual([SESSION_JOB, 'spark', LOGIN_METHOD]);
  });

  it('recognises the LNURL server messages by their bytes', () => {
    for (const [label, text] of LNURL_MESSAGES) {
      expect([label, isLnurlServerMessage(Buffer.from(text, 'utf8'))]).toEqual([label, true]);
      expect(signMessageRefusal(Buffer.from(text, 'utf8'))).toBe(LNURL_MESSAGE_REFUSAL);
    }
    // The prefix is matched on the bytes, also when the rest is no UTF-8.
    expect(isLnurlServerMessage(Buffer.concat([Buffer.from('breez-lnurl:'), Buffer.from([0xff])]))).toBe(true);
    for (const text of [
      '',
      'breez-lnurl',
      'claim deposit',
      `${NAME} -${TIMESTAMP}`,
      `${NAME}-${TIMESTAMP} `,
      `${NAME}-${TIMESTAMP}\n`,
      // A BOM in front is kept as part of the text (the server never builds one).
      `\uFEFF${NAME}-${TIMESTAMP}`,
      `-${TIMESTAMP}`,
      `${NAME}-`,
      'transfer:',
      `transfer:${NAME} ${OTHER_IDENTITY}`,
    ]) {
      expect([text, isLnurlServerMessage(Buffer.from(text, 'utf8'))]).toEqual([text, false]);
    }
    // Invalid UTF-8 that would read as a legacy form with replacement characters.
    expect(isLnurlServerMessage(Buffer.concat([Buffer.from([0xc3]), Buffer.from(`-${TIMESTAMP}`)]))).toBe(false);
    expect(signMessageRefusal(Buffer.from('hello'))).toBe(SIGN_MESSAGE_REFUSAL);
  });
});
