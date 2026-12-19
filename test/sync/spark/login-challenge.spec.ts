import { CLAIM_PAYLOAD_TAG } from '../../../src/sync/spark/claim-payload';
import {
  LOGIN_CHALLENGE_MAX_SKEW_SECONDS,
  LOGIN_CHALLENGE_REFUSAL,
  LOGIN_IDENTITY_REFUSAL,
  LOGIN_STALE_REFUSAL,
  loginChallengeRefusal,
  parseLoginChallenge,
} from '../../../src/sync/spark/login-challenge';
import {
  IDENTITY_PROOF_REFUSAL,
  LNURL_MESSAGE_REFUSAL,
  LOGIN_METHOD,
  NOT_BYTES_REFUSAL,
  SESSION_JOB,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignRequestStore,
  proxySigners,
} from '../../../src/sync/spark/sign-bridge';
import { RecordingDb } from '../support/fakes';
import { operatorLoginChallenge, sspLoginChallenge, varint } from '../support/login-challenge';
import vector from './fixtures/login-challenge.json';

/**
 * The rule of the proxy signer for `signAuthenticationChallenge` (docs/spark-spike.md, 6.2, "The login challenge"):
 * it forwards only a login challenge of a Spark operator or of the SSP, in its one encoding, issued to the wallet's
 * identity, with a timestamp of now. The two forms are written out a second time in `../support/login-challenge.ts`
 * and pinned here against what SDK 0.28.3 asked its signer to sign at a real login.
 */

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const OTHER_IDENTITY = `03${'cd'.repeat(32)}`;
const NOW_SECONDS = 1_797_274_398;
const NOW = NOW_SECONDS * 1000 + 500;
const FORMS = [
  ['an operator challenge', operatorLoginChallenge],
  ['an SSP challenge', sspLoginChallenge],
] as const;

const refusal = (bytes: Uint8Array, identity = IDENTITY, now = NOW) =>
  loginChallengeRefusal(Buffer.from(bytes), identity, now);
const at = (seconds: number) => ({ timestamp: seconds });

describe('the login challenge', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('as SDK 0.28.3 asked its signer to sign it at a real login', () => {
    const captured = vector.challenges.map((entry) => ({
      ...entry,
      bytes: Buffer.from(entry.bytes, 'hex'),
      capturedMs: Date.parse(entry.capturedAt),
    }));

    it('holds three operator challenges and one SSP challenge of one wallet', () => {
      expect(captured.map((entry) => entry.issuer)).toEqual(['operator', 'operator', 'operator', 'ssp']);
      expect(captured.map((entry) => entry.bytes.length)).toEqual([77, 77, 77, 118]);
    });

    it.each(captured.map((entry, index) => [index, entry.issuer, entry] as const))(
      'reads capture %i (%s): this wallet, the second it was captured in, a nonce of 32 bytes',
      (_index, issuer, entry) => {
        const challenge = parseLoginChallenge(entry.bytes);
        expect(challenge?.issuer).toBe(issuer);
        expect(challenge?.publicKey.toString('hex')).toBe(vector.identityPublicKey);
        expect(challenge?.nonce).toHaveLength(32);
        expect(Math.abs((challenge?.timestamp as number) - entry.capturedMs / 1000)).toBeLessThan(5);
        expect(loginChallengeRefusal(entry.bytes, vector.identityPublicKey, entry.capturedMs)).toBeUndefined();
        // Written out field by field it is the same bytes: the format accounts for every byte the server sent.
        const build = issuer === 'operator' ? operatorLoginChallenge : sspLoginChallenge;
        const rebuilt = build(vector.identityPublicKey, {
          timestamp: challenge?.timestamp,
          nonce: challenge?.nonce,
          hmac: entry.bytes.subarray(entry.bytes.length - 32),
        });
        expect(Buffer.from(rebuilt).toString('hex')).toBe(entry.bytes.toString('hex'));
      },
    );

    it.each(captured.map((entry, index) => [index, entry] as const))(
      'refuses capture %i for another wallet, and once it is old',
      (_index, entry) => {
        expect(loginChallengeRefusal(entry.bytes, IDENTITY, entry.capturedMs)).toBe(LOGIN_IDENTITY_REFUSAL);
        expect(loginChallengeRefusal(entry.bytes, vector.identityPublicKey, NOW + 3_600_000)).toBe(LOGIN_STALE_REFUSAL);
      },
    );

    it.each(vector.sspSourceVectors)('reads the SSP challenge the SDK pins in its own source ($publicKey)', (entry) => {
      const challenge = parseLoginChallenge(Buffer.from(entry.bytes, 'hex'));
      expect(challenge?.issuer).toBe('ssp');
      expect(challenge?.publicKey.toString('hex')).toBe(entry.publicKey);
      expect(
        loginChallengeRefusal(
          Buffer.from(entry.bytes, 'hex'),
          entry.publicKey,
          (challenge?.timestamp as number) * 1000,
        ),
      ).toBeUndefined();
    });
  });

  describe.each(FORMS)('%s', (_label, build) => {
    const valid = () => Buffer.from(build(IDENTITY));
    const identityAt = valid().length - (build === operatorLoginChallenge ? 33 : 33 + 35);
    const nonceAt = valid().indexOf(Buffer.alloc(32, build === operatorLoginChallenge ? 0x11 : 0x22));
    const timestampAt = build === operatorLoginChallenge ? 3 : 7;
    const timestampLength = varint(NOW_SECONDS).length;

    it('is accepted for the wallet it names, now', () => {
      expect(refusal(valid())).toBeUndefined();
      expect(parseLoginChallenge(valid())).toMatchObject({ timestamp: NOW_SECONDS });
    });

    it('is refused for another wallet', () => {
      expect(refusal(valid(), OTHER_IDENTITY)).toBe(LOGIN_IDENTITY_REFUSAL);
      expect(refusal(build(OTHER_IDENTITY))).toBe(LOGIN_IDENTITY_REFUSAL);
      // The identity is compared in the lower-case hex the session holds.
      expect(refusal(valid(), IDENTITY.toUpperCase())).toBe(LOGIN_IDENTITY_REFUSAL);
    });

    it('is accepted up to 120 seconds from the clock either way, and refused one second beyond', () => {
      expect(LOGIN_CHALLENGE_MAX_SKEW_SECONDS).toBe(120);
      for (const offset of [-120, -1, 0, 1, 120]) {
        expect([offset, refusal(build(IDENTITY, at(NOW_SECONDS + offset)))]).toEqual([offset, undefined]);
      }
      for (const offset of [-121, 121, -86_400, 86_400]) {
        expect([offset, refusal(build(IDENTITY, at(NOW_SECONDS + offset)))]).toEqual([offset, LOGIN_STALE_REFUSAL]);
      }
      expect(refusal(build(IDENTITY, at(1)))).toBe(LOGIN_STALE_REFUSAL);
      expect(refusal(build(IDENTITY, at(2 ** 40)))).toBe(LOGIN_STALE_REFUSAL);
    });

    it('lets the issuer choose the nonce (and the SSP its HMAC) and nothing else: every other changed bit is refused', () => {
      const bytes = valid();
      for (let index = 0; index < bytes.length; index++) {
        for (const bit of [0x01, 0x80]) {
          const changed = Buffer.from(bytes);
          changed[index] ^= bit;
          const outcome = refusal(changed);
          const where = `byte ${index} bit ${bit}`;
          const hmacAt = build === sspLoginChallenge ? bytes.length - 32 : bytes.length;
          if ((index >= nonceAt && index < nonceAt + 32) || index >= hmacAt) {
            expect([where, outcome]).toEqual([where, undefined]);
          } else if (index >= timestampAt && index < timestampAt + timestampLength) {
            // Another time, or no shortest varint any more: never accepted as it is unless within the window.
            expect([where, [undefined, LOGIN_STALE_REFUSAL, LOGIN_CHALLENGE_REFUSAL].includes(outcome)]).toEqual([
              where,
              true,
            ]);
            expect([where, changed.equals(bytes) || outcome !== undefined || bit === 0x01]).toEqual([where, true]);
          } else if (index >= identityAt && index < identityAt + 33) {
            expect([where, [LOGIN_IDENTITY_REFUSAL, LOGIN_CHALLENGE_REFUSAL].includes(outcome as string)]).toEqual([
              where,
              true,
            ]);
          } else {
            expect([where, outcome]).toEqual([where, LOGIN_CHALLENGE_REFUSAL]);
          }
        }
      }
    });

    it.each<[string, (bytes: Buffer) => Buffer]>([
      ['a trailing byte', (bytes) => Buffer.concat([bytes, Buffer.from([0])])],
      ['a leading byte', (bytes) => Buffer.concat([Buffer.from([0]), bytes])],
      ['the last byte missing', (bytes) => bytes.subarray(0, bytes.length - 1)],
      ['the first byte missing', (bytes) => bytes.subarray(1)],
      ['an unknown field after it', (bytes) => Buffer.concat([bytes, Buffer.from([0x28, 0x01])])],
      ['the challenge twice', (bytes) => Buffer.concat([bytes, bytes])],
      ['version 2', (bytes) => Buffer.concat([Buffer.from([0x08, 0x02]), bytes.subarray(2)])],
      ['no version', (bytes) => bytes.subarray(2)],
      [
        'the version as a longer varint',
        (bytes) => Buffer.concat([Buffer.from([0x08, 0x81, 0x00]), bytes.subarray(2)]),
      ],
      ['no bytes', () => Buffer.alloc(0)],
      ['only its first half', (bytes) => bytes.subarray(0, bytes.length / 2)],
    ])('is refused with %s', (_change, change) => {
      expect(refusal(change(valid()))).toBe(LOGIN_CHALLENGE_REFUSAL);
    });

    it.each<[string, Parameters<typeof build>[1]]>([
      ['a nonce of 31 bytes', { nonce: Buffer.alloc(31, 1) }],
      ['a nonce of 33 bytes', { nonce: Buffer.alloc(33, 1) }],
      ['no nonce', { nonce: Buffer.alloc(0) }],
      ['an uncompressed public key', { publicKey: Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 0xab)]) }],
      ['a public key of 32 bytes', { publicKey: Buffer.alloc(32, 0xab) }],
      [
        'a public key with another first byte',
        { publicKey: Buffer.concat([Buffer.from([0x05]), Buffer.alloc(32, 0xab)]) },
      ],
      ['the timestamp 0', { timestamp: 0 }],
    ])('is refused with %s', (_change, fields) => {
      // The helper writes the lengths as it writes the bytes, so only the fixed lengths of the format refuse these.
      const bytes = Buffer.from(build(IDENTITY, fields));
      if (fields?.nonce) {
        bytes[bytes.indexOf(fields.nonce.length ? fields.nonce : Buffer.from([0x20])) - (fields.nonce.length ? 1 : 0)] =
          fields.nonce.length;
      }
      expect(refusal(bytes)).toBe(LOGIN_CHALLENGE_REFUSAL);
    });

    it('is refused with a timestamp that is not in its shortest form', () => {
      const bytes = valid();
      const shortest = varint(NOW_SECONDS);
      const padded = Buffer.concat([
        shortest.subarray(0, -1),
        Buffer.from([shortest[shortest.length - 1] | 0x80, 0x00]),
      ]);
      const changed = Buffer.concat([
        bytes.subarray(0, timestampAt),
        padded,
        bytes.subarray(timestampAt + timestampLength),
      ]);
      if (build === sspLoginChallenge) {
        changed[3] += 1;
      }
      expect(refusal(changed)).toBe(LOGIN_CHALLENGE_REFUSAL);
    });
  });

  it('keeps the two forms apart: the fields of one in the numbering of the other are refused', () => {
    const operator = Buffer.from(operatorLoginChallenge(IDENTITY));
    const ssp = Buffer.from(sspLoginChallenge(IDENTITY));
    // The inner challenge of the SSP alone, and an operator challenge wrapped as the SSP wraps its own.
    expect(refusal(ssp.subarray(4, 4 + ssp[3]))).toBe(LOGIN_CHALLENGE_REFUSAL);
    const wrapped = Buffer.concat([
      Buffer.from([0x08, 0x01, 0x52, operator.length]),
      operator,
      Buffer.from([0xa2, 0x01, 0x20]),
      Buffer.alloc(32, 3),
    ]);
    expect(refusal(wrapped)).toBe(LOGIN_CHALLENGE_REFUSAL);
    // An SSP challenge without its HMAC, with a shorter one, and with a wrong inner length.
    expect(refusal(ssp.subarray(0, ssp.length - 35))).toBe(LOGIN_CHALLENGE_REFUSAL);
    expect(refusal(sspLoginChallenge(IDENTITY, { hmac: Buffer.alloc(31, 3) }))).toBe(LOGIN_CHALLENGE_REFUSAL);
    // An HMAC of another length, with its length written to match: 31 bytes, 33 bytes, none.
    const body = ssp.subarray(0, ssp.length - 35);
    for (const length of [31, 33, 0, 64]) {
      const other = Buffer.concat([body, Buffer.from([0xa2, 0x01, length]), Buffer.alloc(length, 3)]);
      expect([length, refusal(other)]).toEqual([length, LOGIN_CHALLENGE_REFUSAL]);
    }
    expect(refusal(Buffer.concat([body, Buffer.from([0xa2, 0x01, 32]), Buffer.alloc(32, 3)]))).toBeUndefined();
    const longer = Buffer.from(ssp);
    longer[3] += 1;
    expect(refusal(longer)).toBe(LOGIN_CHALLENGE_REFUSAL);
  });

  it.each<[string, Buffer]>([
    ['a claim message', Buffer.concat([CLAIM_PAYLOAD_TAG, CLAIM_PAYLOAD_TAG, Buffer.alloc(40, 1)])],
    ['a DFX login text', Buffer.from('By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_x')],
    ['free text', Buffer.from('I owe you 1 BTC')],
    ['32 bytes, as a digest', Buffer.alloc(32, 0xaa)],
    ['a leaf id, a transfer id and a cipher, as prepareTransfer signs them', Buffer.from(`leaf-1${'ab'.repeat(40)}`)],
    ['JSON', Buffer.from('{"version":1}')],
  ])('is not %s', (_label, bytes) => {
    expect(parseLoginChallenge(bytes)).toBeUndefined();
    expect(refusal(bytes)).toBe(LOGIN_CHALLENGE_REFUSAL);
  });
});

describe('signAuthenticationChallenge through the proxy signer', () => {
  const NOW_AT = 1_797_274_398_500;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW_AT);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function setup(job: SignJob = SESSION_JOB) {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT')
        ? [{ id: 'id-1' }]
        : [{ status: 'answered', answer: { bytes: [9] }, refusal_code: null }],
    );
    const bridge = new SignBridge(new SignRequestStore(db), { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 });
    const signers = proxySigners(bridge, ACCOUNT, IDENTITY, () => job);
    const login = (challenge: unknown) =>
      (signers.spark[LOGIN_METHOD] as (value: unknown) => Promise<unknown>)(challenge).then(
        () => 'forwarded',
        (error: unknown) => (error as SignRefusedError).code,
      );
    const inserts = () => db.calls.filter((call) => call.sql.startsWith('INSERT'));
    return { login, inserts };
  }

  it.each(FORMS)(
    'forwards %s of this wallet as a sign request of the job session, in any form of bytes',
    async (_l, build) => {
      for (const form of [(b: Uint8Array) => b, (b: Uint8Array) => [...b], (b: Uint8Array) => Buffer.from(b)]) {
        const { login, inserts } = setup({ job: 'claim', jobRef: null });
        expect(await login(form(build(IDENTITY)))).toBe('forwarded');
        expect(inserts()).toHaveLength(1);
        expect(inserts()[0].params.slice(0, 5)).toEqual([ACCOUNT, 'session', null, 'spark', LOGIN_METHOD]);
      }
    },
  );

  it.each<[string, () => unknown, string]>([
    ['a challenge issued to another key', () => operatorLoginChallenge(OTHER_IDENTITY), LOGIN_IDENTITY_REFUSAL],
    ['an SSP challenge issued to another key', () => sspLoginChallenge(OTHER_IDENTITY), LOGIN_IDENTITY_REFUSAL],
    [
      'a challenge of an hour ago',
      () => operatorLoginChallenge(IDENTITY, { timestamp: 1_797_270_798 }),
      LOGIN_STALE_REFUSAL,
    ],
    [
      'an SSP challenge of tomorrow',
      () => sspLoginChallenge(IDENTITY, { timestamp: 1_797_360_798 }),
      LOGIN_STALE_REFUSAL,
    ],
    ['a challenge with a trailing byte', () => [...operatorLoginChallenge(IDENTITY), 0], LOGIN_CHALLENGE_REFUSAL],
    ['three bytes', () => new Uint8Array([1, 2, 3]), LOGIN_CHALLENGE_REFUSAL],
    ['a digest', () => new Uint8Array(32).fill(7), LOGIN_CHALLENGE_REFUSAL],
    ['free text', () => new TextEncoder().encode('pay 1 BTC to x'), LOGIN_CHALLENGE_REFUSAL],
    ['text', () => 'challenge', NOT_BYTES_REFUSAL],
    ['an LNURL register message', () => new TextEncoder().encode('alice-1797274398'), LNURL_MESSAGE_REFUSAL],
    [
      'the identity proof of wallet-api',
      () => new TextEncoder().encode('DFX wallet: prove Spark identity\npurpose: session'),
      IDENTITY_PROOF_REFUSAL,
    ],
  ])('refuses %s without a sign request', async (_label, bytes, code) => {
    const { login, inserts } = setup();
    expect(await login(bytes())).toBe(code);
    expect(inserts()).toEqual([]);
  });

  it('judges the time by the clock of the call, not of the open', async () => {
    const { login } = setup();
    const challenge = operatorLoginChallenge(IDENTITY);
    expect(await login(challenge)).toBe('forwarded');
    jest.spyOn(Date, 'now').mockReturnValue(NOW_AT + 121_000);
    expect(await login(challenge)).toBe(LOGIN_STALE_REFUSAL);
  });

  it('judges the time by the clock the proxy signer is given, not by the clock of the process', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT')
        ? [{ id: 'id-1' }]
        : [{ status: 'answered', answer: { bytes: [9] }, refusal_code: null }],
    );
    const bridge = new SignBridge(new SignRequestStore(db), { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 });
    let clock = NOW_AT + 3_600_000;
    const signers = proxySigners(
      bridge,
      ACCOUNT,
      IDENTITY,
      () => SESSION_JOB,
      undefined,
      undefined,
      () => clock,
    );
    const login = (challenge: unknown) =>
      (signers.spark[LOGIN_METHOD] as (value: unknown) => Promise<unknown>)(challenge).then(
        () => 'forwarded',
        (error: unknown) => (error as SignRefusedError).code,
      );
    // Issued now by the process clock, but an hour before the given clock: stale.
    const challenge = operatorLoginChallenge(IDENTITY);
    expect(await login(challenge)).toBe(LOGIN_STALE_REFUSAL);
    clock = NOW_AT;
    expect(await login(challenge)).toBe('forwarded');
  });
});
