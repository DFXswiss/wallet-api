import { createHash } from 'node:crypto';
import { sparkIdentityProofMessage } from '../../../src/spark/spark-identity-proof';
import { lightningAddressRegisterMessage } from '../../../src/sync/spark/lightning-address-name';
import { SPARK_IDENTITY_PROOF_TITLE } from '../../../src/spark/spark-session';
import {
  BREEZ_SIGNER_METHODS,
  IDENTITY_KEY_REFUSAL,
  IDENTITY_PROOF_REFUSAL,
  LNURL_MESSAGE_REFUSAL,
  LNURL_REGISTER_REFUSAL,
  LOGIN_METHOD,
  MAX_OPEN_CLAIM_PAYLOADS,
  NEVER_SIGNED_METHODS,
  NEVER_SIGNED_REFUSAL,
  lnurlSignRefusal,
  NOT_BYTES_REFUSAL,
  NOT_PATH_REFUSAL,
  NOT_PLAIN_REFUSAL,
  SESSION_JOB,
  SIGN_MESSAGE_REFUSAL,
  SPARK_SIGNER_METHODS,
  SignBridge,
  SignJob,
  SignRefusedError,
  SignRequestStore,
  SignStoppedError,
  SignTimeoutError,
  digestPathRefusal,
  isChildKeyPath,
  isIdentityProofMessage,
  isLnurlServerMessage,
  plainSignerArgs,
  proxySigners,
  signerBytes,
} from '../../../src/sync/spark/sign-bridge';
import { claimSigningPayload } from '../../../src/sync/spark/claim-payload';
import { LOGIN_CHALLENGE_REFUSAL } from '../../../src/sync/spark/login-challenge';
import { decodeSparkValue } from '../../../src/sync/spark/spark-codec';
import { RecordingDb } from '../support/fakes';
import { operatorLoginChallenge } from '../support/login-challenge';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const IDENTITY = `02${'ab'.repeat(32)}`;
const NOW = 1_800_000_000_000;
const SEND: SignJob = { job: 'send', jobRef: 'r1' };

describe('SignRequestStore', () => {
  it('inserts, reads, expires and purges sign requests', async () => {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT') ? [{ id: 'id-1' }] : sql.includes('RETURNING') ? [{}, {}] : [],
    );
    const store = new SignRequestStore(db);
    const expires = new Date(NOW);
    expect(
      await store.insert(ACCOUNT, { job: 'claim', jobRef: null }, 'spark', 'prepareClaim', { args: [] }, expires),
    ).toBe('id-1');
    expect(db.calls[0].params).toEqual([ACCOUNT, 'claim', null, 'spark', 'prepareClaim', '{"args":[]}', expires]);
    expect(await store.read('id-1')).toBeUndefined();
    expect(db.calls[1].params).toEqual(['id-1']);
    expect(await store.expireOverdue()).toBe(2);
    expect(db.calls[2].sql).toContain(`SET "status" = 'expired'`);
    await store.purge();
    expect(db.calls[3].sql).toContain('DELETE FROM "spark_sign_request"');
  });
});

type Row = { status: string; answer?: unknown; refusal_code?: string | null } | undefined;

function bridgeWith(rows: Row[], options = { signTimeoutMs: 1000, loginSignTimeoutMs: 300, pollMs: 100 }) {
  const clock = { now: NOW };
  const sleeps: number[] = [];
  const store = {
    insert: jest.fn(async () => 'id-1'),
    read: jest.fn(async () => (rows.length > 1 ? rows.shift() : rows[0])),
  };
  const bridge = new SignBridge(
    store as unknown as SignRequestStore,
    options,
    () => clock.now,
    async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
    },
  );
  return { bridge, store, sleeps };
}

describe('SignBridge', () => {
  it('puts the call into the database with its job and returns the decoded answer', async () => {
    const { bridge, store, sleeps } = bridgeWith([
      { status: 'pending' },
      { status: 'answered', answer: { bytes: [1], challenge: { $bytes: 'ff' } } },
    ]);
    const answer = await bridge.call(ACCOUNT, { job: 'receive', jobRef: 'r1' }, 'spark', 'prepareLightningReceive', [
      new Uint8Array([7]),
      3n,
    ]);
    expect(answer).toEqual({ bytes: [1], challenge: new Uint8Array([255]) });
    expect(store.insert).toHaveBeenCalledWith(
      ACCOUNT,
      { job: 'receive', jobRef: 'r1' },
      'spark',
      'prepareLightningReceive',
      { args: [{ $bytes: '07' }, { $bigint: '3' }] },
      new Date(NOW + 1000),
    );
    expect(sleeps).toEqual([100]);
  });

  it('gives the operator login the shorter time', async () => {
    const { bridge, store } = bridgeWith([{ status: 'answered', answer: null }]);
    await bridge.call(ACCOUNT, SESSION_JOB, 'spark', LOGIN_METHOD, []);
    expect((store.insert.mock.calls[0] as unknown[])[5]).toEqual(new Date(NOW + 300));
  });

  it('throws the refusal code of the device, or a generic one', async () => {
    await expect(
      bridgeWith([{ status: 'refused', refusal_code: 'policy' }]).bridge.call(ACCOUNT, SEND, 'spark', 'x', []),
    ).rejects.toEqual(new SignRefusedError('policy'));
    const error = (await bridgeWith([{ status: 'refused', refusal_code: null }])
      .bridge.call(ACCOUNT, SEND, 'breez', 'x', [])
      .catch((caught: unknown) => caught)) as SignRefusedError;
    expect(error).toBeInstanceOf(SignRefusedError);
    expect(error.code).toBe('refused');
  });

  it.each([
    ['the request expired', [{ status: 'expired' }]],
    ['the request is gone', [undefined]],
    ['the device does not answer in time', [{ status: 'pending' }]],
  ])('times out when %s', async (_label, rows) => {
    const { bridge, sleeps } = bridgeWith(rows as Row[]);
    await expect(bridge.call(ACCOUNT, SEND, 'spark', 'signFrost', [])).rejects.toBeInstanceOf(SignTimeoutError);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(1000);
  });

  it('reads the request again at once when woken by an answer notification', async () => {
    const store = { insert: jest.fn(async () => 'id-1'), read: jest.fn() };
    store.read.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValue({ status: 'answered', answer: 2 });
    // The pause never ends by itself: only the wake lets the call go on.
    const bridge = new SignBridge(
      store as unknown as SignRequestStore,
      { signTimeoutMs: 5000, loginSignTimeoutMs: 1000 },
      Date.now,
      () => new Promise(() => undefined),
    );
    const call = bridge.call(ACCOUNT, SEND, 'spark', 'signFrost', []);
    await new Promise((resolve) => setImmediate(resolve));
    bridge.wake();
    await expect(call).resolves.toBe(2);
    expect(store.read).toHaveBeenCalledTimes(2);
  });

  it('ends waiting calls and refuses new ones once stopped', async () => {
    const store = { insert: jest.fn(async () => 'id-1'), read: jest.fn(async () => ({ status: 'pending' })) };
    const bridge = new SignBridge(
      store as unknown as SignRequestStore,
      { signTimeoutMs: 5000, loginSignTimeoutMs: 1000 },
      Date.now,
      () => new Promise(() => undefined),
    );
    const call = bridge.call(ACCOUNT, SEND, 'spark', 'signFrost', []);
    await new Promise((resolve) => setImmediate(resolve));
    bridge.stop();
    await expect(call).rejects.toBeInstanceOf(SignStoppedError);
    await expect(bridge.call(ACCOUNT, SEND, 'spark', 'signFrost', [])).rejects.toBeInstanceOf(SignStoppedError);
    expect(store.insert).toHaveBeenCalledTimes(1);
  });

  it('uses the real clock, pause and poll interval when none is given', async () => {
    const store = { insert: jest.fn(async () => 'id-1'), read: jest.fn() };
    store.read.mockResolvedValueOnce({ status: 'pending' }).mockResolvedValue({ status: 'answered', answer: 1 });
    const bridge = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 5000,
      loginSignTimeoutMs: 1000,
      pollMs: 5,
    });
    await expect(bridge.call(ACCOUNT, SEND, 'spark', 'signFrost', [])).resolves.toBe(1);
    const fallback = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 5000,
      loginSignTimeoutMs: 1000,
    });
    await expect(fallback.call(ACCOUNT, SEND, 'spark', 'signFrost', [])).resolves.toBe(1);
  });
});

describe('proxy signers', () => {
  function setup() {
    const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [9] })) };
    const current = { job: { job: 'receive', jobRef: 'r7' } as SignJob };
    const signers = proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY, () => current.job);
    return { bridge, signers, current };
  }

  it('answers the identity from the session without asking the device, says it is remote and keeps the adaptor form of SDK 0.27', async () => {
    const { bridge, signers } = setup();
    expect((signers.spark.isRemote as () => boolean)()).toBe(true);
    expect((signers.spark.supportsAdaptorV2 as () => boolean)()).toBe(false);
    await expect((signers.spark.getIdentityPublicKey as () => Promise<unknown>)()).resolves.toEqual({
      bytes: [...Buffer.from(IDENTITY, 'hex')],
    });
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('forwards every other Spark and Breez method to the device, labelled with the current job', async () => {
    const { bridge, signers, current } = setup();
    // The methods that sign bytes with the identity key get bytes; the others take any arguments. signMessage is left
    // out here because the cases below cover it: refused in every job but `address`, and forwarded there only as the
    // register message of the job's row.
    const argsOf = (method: string): unknown[] => {
      if (['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'].includes(method)) {
        return [{ index: 0, userStatement: [1, 2] }];
      }
      return ['a', 1];
    };
    // signMessage is forwarded only as the signing payload of a prepared claim (below), and the calls the device never
    // signs are not forwarded at all (below).
    for (const method of SPARK_SIGNER_METHODS.filter(
      (name) =>
        name !== 'getPublicKeyForLeaf' &&
        name !== LOGIN_METHOD &&
        name !== 'signMessage' &&
        !NEVER_SIGNED_METHODS.has(name),
    )) {
      await (signers.spark[method] as (...args: unknown[]) => Promise<unknown>)(...argsOf(method));
      expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, current.job, 'spark', method, argsOf(method));
    }
    current.job = { job: 'claim', jobRef: null };
    // The digest signers need a child path (see below); the others take any arguments.
    const breezArgs = ['m', "1220588449'/0'/0'/0/0"];
    for (const method of BREEZ_SIGNER_METHODS) {
      await (signers.breez[method] as (...args: unknown[]) => Promise<unknown>)(...breezArgs);
      expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, { job: 'claim', jobRef: null }, 'breez', method, breezArgs);
    }
  });

  it('labels the operator login as the session, whatever job runs', async () => {
    const { bridge, signers } = setup();
    const challenge = operatorLoginChallenge(IDENTITY);
    await (signers.spark[LOGIN_METHOD] as (...args: unknown[]) => Promise<unknown>)(challenge);
    expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, SESSION_JOB, 'spark', LOGIN_METHOD, [challenge]);
  });

  // Fail closed: the five methods that sign caller-chosen bytes with the identity key forward only bytes the proxy can
  // check. An array-like object, for example, would pass a check for the title and be signed by the SDK signer.
  it('refuses the bytes of an identity-key signature in any form it cannot check', async () => {
    const { bridge, signers } = setup();
    const proof = [...Buffer.from(`${SPARK_IDENTITY_PROOF_TITLE}\npurpose: session`)];
    const arrayLike = { length: proof.length, ...Object.fromEntries(proof.map((byte, index) => [index, byte])) };
    const unreadable = [arrayLike, 'text', [1, 256], [1.5], [-1], undefined, { 0: 1 }];
    const direct = ['signMessage', LOGIN_METHOD];
    const statements = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];
    for (const value of unreadable) {
      for (const method of direct) {
        const refusal = await refusalOf((signers.spark[method] as (arg: unknown) => Promise<unknown>)(value));
        expect((refusal as SignRefusedError).code).toBe(NOT_BYTES_REFUSAL);
      }
      for (const method of statements) {
        const request = { index: 0, userStatement: value };
        const refusal = await refusalOf((signers.spark[method] as (arg: unknown) => Promise<unknown>)(request));
        expect((refusal as SignRefusedError).code).toBe(NOT_BYTES_REFUSAL);
      }
    }
    expect(bridge.call).not.toHaveBeenCalled();
    expect(signerBytes(Buffer.from([1, 2]))).toEqual(Buffer.from([1, 2]));
    expect(signerBytes(arrayLike)).toBeUndefined();
  });

  it('asks the device for a leaf key once and keeps it', async () => {
    const { bridge, signers } = setup();
    const leafKey = signers.spark.getPublicKeyForLeaf as (leaf: { id: string }) => Promise<unknown>;
    await expect(leafKey({ id: 'leaf-1' })).resolves.toEqual({ bytes: [9] });
    await expect(leafKey({ id: 'leaf-1' })).resolves.toEqual({ bytes: [9] });
    await leafKey({ id: 'leaf-2' });
    expect(bridge.call.mock.calls.filter((call) => call[3] === 'getPublicKeyForLeaf')).toHaveLength(2);
    expect(bridge.call).toHaveBeenLastCalledWith(
      ACCOUNT,
      { job: 'receive', jobRef: 'r7' },
      'spark',
      'getPublicKeyForLeaf',
      [{ id: 'leaf-2' }],
    );
  });

  // Domain separation: a sign request must never ask the device for wallet-api's identity proof, which would bind the
  // device's identity to another account (docs/spark-spike.md, sections 6.2 and 9).
  describe('the signature of a claim package', () => {
    const TRANSFER = '01a26576-a3f9-7f03-8dc2-a1264c16aaad';
    const claimRequest = (transferId = TRANSFER) => ({ transferId, leaves: [], operatorRecipients: [], threshold: 2 });
    const PREPARED = {
      operatorPackages: [1, 2, 3].map((last) => ({
        operatorIdentifier: { bytes: [...new Array<number>(31).fill(0), last] },
        encryptedPackage: [last, last],
      })),
    };
    const payloadOf = (transferId = TRANSFER) => claimSigningPayload(claimRequest(transferId), PREPARED) as Buffer;

    /** Proxy signers whose device answers a `prepareClaim` with `prepared` and everything else with a signature. */
    function claimSetup(prepared: unknown = PREPARED) {
      const job = { job: 'claim' as const, jobRef: null };
      const bridge = {
        call: jest.fn(async (...args: unknown[]) => (args[3] === 'prepareClaim' ? prepared : { bytes: [9] })),
      };
      const signers = proxySigners(bridge as unknown as SignBridge, ACCOUNT, IDENTITY, () => job);
      const call = (method: string, ...args: unknown[]) =>
        (signers.spark[method] as (...rest: unknown[]) => Promise<unknown>)(...args);
      const forwarded = () => bridge.call.mock.calls.filter((entry) => entry[3] === 'signMessage');
      return { bridge, call, forwarded, job };
    }

    const refusalCode = async (promise: Promise<unknown>) =>
      promise.then(
        () => 'forwarded',
        (error: unknown) => (error as SignRefusedError).code,
      );

    it('forwards the signing payload of a claim the device prepared, as bytes in either form', async () => {
      for (const message of [payloadOf(), new Uint8Array(payloadOf()), [...payloadOf()]]) {
        const { bridge, call, job } = claimSetup();
        expect(await call('prepareClaim', claimRequest())).toBe(PREPARED);
        expect(await call('signMessage', message)).toEqual({ bytes: [9] });
        // The proxy forwards a plain copy: a Buffer travels as a plain Uint8Array.
        const copy = Array.isArray(message) ? message : new Uint8Array(message);
        expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, job, 'spark', 'signMessage', [copy]);
      }
    });

    it('forwards it once: the same message again is refused', async () => {
      const { call, forwarded } = claimSetup();
      await call('prepareClaim', claimRequest());
      await call('signMessage', payloadOf());
      expect(await refusalCode(call('signMessage', payloadOf()))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(forwarded()).toHaveLength(1);
    });

    it('refuses the payload before its claim was prepared, and every other message after it', async () => {
      const { call, forwarded } = claimSetup();
      expect(await refusalCode(call('signMessage', payloadOf()))).toBe(SIGN_MESSAGE_REFUSAL);
      await call('prepareClaim', claimRequest());
      const changed = Buffer.from(payloadOf());
      changed[changed.length - 1] ^= 1;
      for (const message of [changed, payloadOf().subarray(1), payloadOf('01a26576-a3f9-7f03-8dc2-a1264c16aaae')]) {
        expect(await refusalCode(call('signMessage', message))).toBe(SIGN_MESSAGE_REFUSAL);
      }
      expect(forwarded()).toEqual([]);
      // The refusals did not use the payload up.
      await call('signMessage', payloadOf());
      expect(forwarded()).toHaveLength(1);
    });

    it.each([
      ['no packages', { operatorPackages: [] }],
      ['no object', null],
      [
        'a package of another shape',
        { operatorPackages: [{ operatorIdentifier: { bytes: [1] }, encryptedPackage: [1] }] },
      ],
    ])('allows no message for an answer with %s', async (_label, prepared) => {
      const { call, forwarded } = claimSetup(prepared);
      expect(await call('prepareClaim', claimRequest())).toBe(prepared);
      expect(await refusalCode(call('signMessage', payloadOf()))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(forwarded()).toEqual([]);
    });

    it('allows no message when the device refused the claim', async () => {
      const { bridge, call, forwarded } = claimSetup();
      bridge.call.mockRejectedValueOnce(new SignRefusedError('policy'));
      expect(await refusalCode(call('prepareClaim', claimRequest()))).toBe('policy');
      expect(await refusalCode(call('signMessage', payloadOf()))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(forwarded()).toEqual([]);
    });

    it('keeps the payloads of one wallet apart from another wallet', async () => {
      const first = claimSetup();
      const second = claimSetup();
      await first.call('prepareClaim', claimRequest());
      expect(await refusalCode(second.call('signMessage', payloadOf()))).toBe(SIGN_MESSAGE_REFUSAL);
      expect(await refusalCode(first.call('signMessage', payloadOf()))).toBe('forwarded');
    });

    it('keeps the newest 16 open payloads of a wallet, the bound the device keeps too', async () => {
      // The literal, not only the constant: the device counts to the same 16.
      expect(MAX_OPEN_CLAIM_PAYLOADS).toBe(16);
      const { call } = claimSetup();
      const ids = Array.from(
        { length: 17 },
        (_, index) => `01a26576-a3f9-7f03-8dc2-${index.toString(16).padStart(12, '0')}`,
      );
      for (const id of ids) {
        await call('prepareClaim', claimRequest(id));
      }
      expect(await refusalCode(call('signMessage', payloadOf(ids[0])))).toBe(SIGN_MESSAGE_REFUSAL);
      for (const id of ids.slice(1)) {
        expect(await refusalCode(call('signMessage', payloadOf(id)))).toBe('forwarded');
      }
    });
  });

  it("refuses a signMessage that carries the identity proof's title, without a sign request", async () => {
    const { bridge, signers } = setup();
    const signMessage = signers.spark.signMessage as (message: unknown) => Promise<unknown>;
    const proof = sparkIdentityProofMessage({
      purpose: 'session',
      accountId: '00000000-0000-4000-8000-0000000000ff',
      identityPublicKey: IDENTITY,
      challenge: 'ab'.repeat(32),
    });
    for (const message of [
      new TextEncoder().encode(proof),
      [...Buffer.from(proof)],
      new TextEncoder().encode(`prefix\n${SPARK_IDENTITY_PROOF_TITLE}`),
    ]) {
      const refusal = await signMessage(message).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(SignRefusedError);
      expect((refusal as SignRefusedError).code).toBe(IDENTITY_PROOF_REFUSAL);
    }
    expect(bridge.call).not.toHaveBeenCalled();

    // Any other message is refused as well, with its own code (docs/lightning-address.md, section 4).
    const other = new TextEncoder().encode('lightning address transfer');
    expect(((await refusalOf(signMessage(other))) as SignRefusedError).code).toBe(SIGN_MESSAGE_REFUSAL);
    expect(bridge.call).not.toHaveBeenCalled();
    expect(isIdentityProofMessage('DFX wallet: prove Spark identity')).toBe(false);
  });

  // The messages of Breez's LNURL server (SDK 0.28.3): `breez-lnurl:v2` statements and the forms from before `v2`.
  const TIMESTAMP = '1796979203';
  const OTHER_IDENTITY = `03${'cd'.repeat(32)}`;
  const v2 = (...fields: string[]) => ['breez-lnurl:v2', ...fields].join('\n');
  const LNURL_MESSAGES: [string, string][] = [
    ['metadata', v2('metadata', 'lnurl.example', IDENTITY, TIMESTAMP)],
    ['recover', v2('recover', 'lnurl.example', IDENTITY, TIMESTAMP)],
    ['available', v2('available', 'lnurl.example', IDENTITY, 'alice', TIMESTAMP)],
    ['register', v2('register', 'lnurl.example', 'alice', 'ab'.repeat(32), TIMESTAMP)],
    ['unregister', v2('unregister', 'lnurl.example', 'alice', TIMESTAMP)],
    ['transfer-from', v2('transfer-from', 'lnurl.example', 'alice', IDENTITY, OTHER_IDENTITY, TIMESTAMP)],
    ['transfer-to', v2('transfer-to', 'lnurl.example', 'alice', IDENTITY, OTHER_IDENTITY, 'ab'.repeat(32), TIMESTAMP)],
    ['another breez-lnurl text', 'breez-lnurl:v3\nanything'],
    ['a register from before v2', `alice-${TIMESTAMP}`],
    ['an unregister from before v2', `unregister:alice.b+c-${TIMESTAMP}`],
    ['a recover or metadata read from before v2', `${IDENTITY}-${TIMESTAMP}`],
    ['a transfer from before v2', `transfer:alice-${OTHER_IDENTITY}`],
  ];
  const STATEMENT_METHODS = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];

  /** Proxy signers over the real bridge and store, so a sign request would be an INSERT in `db.calls`. */
  function setupWithStore() {
    const db = new RecordingDb((sql) =>
      sql.startsWith('INSERT')
        ? [{ id: 'id-1' }]
        : [{ status: 'answered', answer: { bytes: [9] }, refusal_code: null }],
    );
    const bridge = new SignBridge(new SignRequestStore(db), { signTimeoutMs: 1000, loginSignTimeoutMs: 1000 });
    const signers = proxySigners(bridge, ACCOUNT, IDENTITY, () => ({ job: 'receive', jobRef: 'r7' }));
    const inserts = () => db.calls.filter((call) => call.sql.startsWith('INSERT'));
    return { db, signers, inserts };
  }

  // No job of the sync service registers a Lightning address, so no signMessage is expected: the SDK asks for one
  // only for an LNURL server (the metadata read of every syncWallet when a domain is set), and it is built without.
  it('refuses every signMessage that is no claim signing payload, without a sign request', async () => {
    const { db, signers } = setupWithStore();
    const signMessage = signers.spark.signMessage as (message: unknown) => Promise<unknown>;
    for (const [label, text] of LNURL_MESSAGES) {
      for (const message of [new TextEncoder().encode(text), [...Buffer.from(text)]]) {
        const refusal = await refusalOf(signMessage(message));
        expect(refusal).toBeInstanceOf(SignRefusedError);
        expect([label, (refusal as SignRefusedError).code]).toEqual([label, LNURL_MESSAGE_REFUSAL]);
      }
    }
    for (const text of ['lightning address transfer', 'hello', '', 'alice-bob', 'breez-lnurl']) {
      const refusal = await refusalOf(signMessage(new TextEncoder().encode(text)));
      expect(refusal).toBeInstanceOf(SignRefusedError);
      expect([text, (refusal as SignRefusedError).code]).toEqual([text, SIGN_MESSAGE_REFUSAL]);
    }
    const binary = await refusalOf(signMessage(new Uint8Array([0xff, 0xfe, 0x2d, 0x31])));
    expect((binary as SignRefusedError).code).toBe(SIGN_MESSAGE_REFUSAL);
    expect(db.calls).toEqual([]);
  });

  // Bypass: four more calls sign caller-chosen bytes with the identity key in the scheme the LNURL server verifies.
  it('refuses an LNURL server message as an operator challenge or a user statement, without a sign request', async () => {
    const { db, signers } = setupWithStore();
    const login = signers.spark[LOGIN_METHOD] as (challenge: unknown) => Promise<unknown>;
    for (const [label, text] of LNURL_MESSAGES) {
      for (const bytes of [new TextEncoder().encode(text), [...Buffer.from(text)]]) {
        const refusals = [await refusalOf(login(bytes))];
        for (const method of STATEMENT_METHODS) {
          const start = signers.spark[method] as (request: unknown) => Promise<unknown>;
          refusals.push(await refusalOf(start({ index: 0, userStatement: bytes })));
        }
        for (const refusal of refusals) {
          expect(refusal).toBeInstanceOf(SignRefusedError);
          expect([label, (refusal as SignRefusedError).code]).toEqual([label, LNURL_MESSAGE_REFUSAL]);
        }
      }
    }
    expect(db.calls).toEqual([]);
  });

  it('still forwards an operator challenge and the other calls as sign requests, and a user statement to no device', async () => {
    const { signers, inserts } = setupWithStore();
    // An operator challenge is a protobuf message with a random nonce: also as valid UTF-8 its field tags are control
    // characters, which no form from before v2 holds.
    const challenge = operatorLoginChallenge(IDENTITY);
    const login = signers.spark[LOGIN_METHOD] as (challenge: unknown) => Promise<unknown>;
    await expect(login(challenge)).resolves.toEqual({ bytes: [9] });
    expect(inserts()).toHaveLength(1);
    expect(inserts()[0].params.slice(0, 5)).toEqual([ACCOUNT, 'session', null, 'spark', LOGIN_METHOD]);
    expect(decodeSparkValue(JSON.parse(inserts()[0].params[5] as string))).toEqual({ args: [challenge] });

    // A statement that is neither a proof nor an LNURL message passes those checks, and is then refused as a call the
    // device never signs: no sign request either.
    const statements = ['claim deposit', 'alice bob-1', 'transfer:alice', 'unregister:-x', 'not breez-lnurl:v2'];
    const expected = 1;
    for (const method of STATEMENT_METHODS) {
      for (const text of statements) {
        const start = signers.spark[method] as (request: unknown) => Promise<unknown>;
        const refusal = await refusalOf(start({ index: 0, userStatement: new TextEncoder().encode(text) }));
        expect([method, text, (refusal as SignRefusedError).code]).toEqual([method, text, NEVER_SIGNED_REFUSAL]);
        expect(inserts()).toHaveLength(expected);
      }
    }
    // Bytes that are no valid UTF-8 are no text of the forms from before v2, and no login challenge either.
    expect(((await refusalOf(login(new Uint8Array([0x61, 0xff, 0x2d, 0x31])))) as SignRefusedError).code).toBe(
      LOGIN_CHALLENGE_REFUSAL,
    );
    await (signers.spark.prepareClaim as (request: unknown) => Promise<unknown>)({ leaves: [] });
    expect(inserts()).toHaveLength(expected + 1);
    expect(inserts()[expected].params.slice(0, 5)).toEqual([ACCOUNT, 'receive', 'r7', 'spark', 'prepareClaim']);
  });

  it('recognises the messages of an LNURL server only as bytes', () => {
    for (const [label, text] of LNURL_MESSAGES) {
      expect([label, isLnurlServerMessage(Buffer.from(text))]).toEqual([label, true]);
    }
    // A byte order mark, a final line end or a space makes none of the forms from before v2.
    const bom = String.fromCharCode(0xfeff);
    for (const text of [`${bom}alice-${TIMESTAMP}`, `alice-${TIMESTAMP}\n`, `al ice-${TIMESTAMP}`, 'alice-', '-1']) {
      expect([text, isLnurlServerMessage(Buffer.from(text))]).toEqual([text, false]);
    }
  });

  /** The refusal of `call`, or undefined when it resolved. */
  const refusalOf = (call: Promise<unknown>) =>
    call.then(
      () => undefined,
      (error: unknown) => error,
    );

  // An own `__proto__` key would become the prototype of the copy: the check would read an inherited userStatement
  // that the sign request does not carry.
  it('refuses a request with an own __proto__ key, without a sign request', async () => {
    const { bridge, signers } = setup();
    for (const method of ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery']) {
      const request: unknown = JSON.parse('{"__proto__":{"userStatement":[1,2,3]},"index":0}');
      const refusal = await refusalOf((signers.spark[method] as (value: unknown) => Promise<unknown>)(request));
      expect(refusal).toBeInstanceOf(SignRefusedError);
      expect((refusal as SignRefusedError).code).toBe(NOT_PLAIN_REFUSAL);
    }
    expect(bridge.call).not.toHaveBeenCalled();
  });

  // An array may own only its index elements and length: any other own property is refused, not left behind.
  it('refuses an array that owns anything but its elements and length, and forwards plain arrays and bytes', async () => {
    const { bridge, signers } = setup();
    const bytes = () => [1, 2, 3];
    const symbol = Symbol('extra');
    const arrays: [string, () => unknown][] = [
      ['an own __proto__', () => Object.defineProperty(bytes(), '__proto__', { value: [4], enumerable: true })],
      ['a getter', () => Object.defineProperty(bytes(), 'extra', { get: () => [4], enumerable: true })],
      ['an own map', () => Object.assign(bytes(), { map: () => [4] })],
      ['an own toJSON', () => Object.assign(bytes(), { toJSON: () => [4] })],
      ['a symbol key', () => Object.assign(bytes(), { [symbol]: 1 })],
      ['a non-enumerable property', () => Object.defineProperty(bytes(), 'hidden', { value: 1 })],
      [
        'an index beyond its length',
        () => Object.defineProperty(bytes(), '4294967295', { value: 1, enumerable: true }),
      ],
    ];
    const statements = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];
    for (const [label, array] of arrays) {
      for (const method of ['signMessage', LOGIN_METHOD]) {
        const refusal = await refusalOf((signers.spark[method] as (value: unknown) => Promise<unknown>)(array()));
        expect([label, method, (refusal as SignRefusedError).code]).toEqual([label, method, NOT_PLAIN_REFUSAL]);
      }
      for (const method of statements) {
        const call = (signers.spark[method] as (value: unknown) => Promise<unknown>)({
          index: 0,
          userStatement: array(),
        });
        expect([label, method, ((await refusalOf(call)) as SignRefusedError).code]).toEqual([
          label,
          method,
          NOT_PLAIN_REFUSAL,
        ]);
      }
      // Also as a Breez signer argument and nested deeper.
      const nested = await refusalOf(
        (signers.breez.signEcdsa as (...args: unknown[]) => Promise<unknown>)({ bytes: array() }, "0'/1"),
      );
      expect([label, (nested as SignRefusedError).code]).toEqual([label, NOT_PLAIN_REFUSAL]);
    }
    expect(bridge.call).not.toHaveBeenCalled();

    // The shapes the SDK sends still go to the device: plain number arrays, Uint8Array and Buffer, nested in requests,
    // also a sparse array (a hole is copied as undefined).
    const sparse: number[] = [1];
    sparse[2] = 3;
    const challenge = operatorLoginChallenge(IDENTITY);
    const forwarded: [string, unknown[]][] = [
      [LOGIN_METHOD, [challenge]],
      [LOGIN_METHOD, [[...challenge]]],
      [LOGIN_METHOD, [Buffer.from(challenge)]],
      ['signFrost', [[{ message: new Uint8Array([1]), keyPackage: { ids: [1, 2] } }]]],
      ['prepareTransfer', [{ leaves: [{ id: 'leaf-1' }], extra: sparse }]],
    ];
    for (const [method, args] of forwarded) {
      await expect((signers.spark[method] as (...values: unknown[]) => Promise<unknown>)(...args)).resolves.toEqual({
        bytes: [9],
      });
    }
    expect(bridge.call).toHaveBeenCalledTimes(forwarded.length);
    expect((bridge.call.mock.calls[4] as unknown[])[4]).toEqual([
      { leaves: [{ id: 'leaf-1' }], extra: [1, undefined, 3] },
    ]);
    await expect(
      (signers.breez.signEcdsa as (...args: unknown[]) => Promise<unknown>)({ bytes: [1, 2] }, "1220588449'/0'/0'/0/0"),
    ).resolves.toEqual({ bytes: [9] });
  });

  // The proxy checked the caller's objects once, and the bridge encoded the same objects again for the sign request
  // (`value.map`, `Object.entries`, `JSON.stringify`). An object that answers the second read differently passed the
  // check as harmless bytes and put the proof text into the request, which the device's signer then signed.
  it('checks and forwards one plain copy of the arguments, so no sign request carries the proof title', async () => {
    const stored: string[] = [];
    const store = {
      // As the real store: the request is written with JSON.stringify.
      insert: jest.fn(async (...insertArgs: unknown[]) => {
        stored.push(JSON.stringify(insertArgs[4]));
        return 'id-1';
      }),
      read: jest.fn(async () => ({ status: 'answered', answer: { bytes: [9] }, refusal_code: null })),
    };
    const bridge = new SignBridge(store as unknown as SignRequestStore, {
      signTimeoutMs: 1000,
      loginSignTimeoutMs: 1000,
    });
    const signers = proxySigners(bridge, ACCOUNT, IDENTITY, () => ({ job: 'receive', jobRef: 'r7' }));
    const proof = [
      ...Buffer.from(
        sparkIdentityProofMessage({
          purpose: 'session',
          accountId: '00000000-0000-4000-8000-0000000000ff',
          identityPublicKey: IDENTITY,
          challenge: '12'.repeat(32),
        }),
      ),
    ];
    const benign = proof.map(() => 0x61);
    class FlippingArray extends Array<number> {
      override map<U>(fn: (value: number, index: number, array: number[]) => U): U[] {
        return proof.map(fn);
      }
    }
    const flipOnSecondRead = () => {
      let reads = 0;
      return () => (reads++ === 0 ? benign : proof);
    };
    // The bytes: [shape, refused (not-plain) or neutralised (forwarded with the bytes at its indices)].
    const bytesShapes: [string, () => unknown, boolean][] = [
      [
        'an array with its own map',
        () => Object.assign([...benign], { map: (fn: (byte: number) => unknown) => proof.map(fn) }),
        true,
      ],
      // The subclass owns only its indices and length; its map stays on the prototype and is not copied.
      ['an Array subclass overriding map', () => FlippingArray.from(benign), false],
      ['an array with toJSON', () => Object.assign([...benign], { toJSON: () => proof }), true],
      [
        'a Proxy array',
        () =>
          new Proxy([...benign], {
            get: (target, key, receiver) =>
              key === 'map' ? (fn: (byte: number) => unknown) => proof.map(fn) : Reflect.get(target, key, receiver),
          }),
        true,
      ],
      [
        'an array with a getter',
        () => {
          const flip = flipOnSecondRead();
          return Object.defineProperty([...benign], 0, { get: () => flip()[0], enumerable: true });
        },
        true,
      ],
    ];
    // The request of the three userStatement methods.
    const requestShapes: [string, () => unknown][] = [
      [
        'a userStatement getter',
        () => {
          const flip = flipOnSecondRead();
          return {
            index: 0,
            get userStatement() {
              return flip();
            },
          };
        },
      ],
      [
        'a request with toJSON',
        () => ({ index: 0, userStatement: benign, toJSON: () => ({ index: 0, userStatement: proof }) }),
      ],
      [
        'a Proxy request',
        () => {
          const flip = flipOnSecondRead();
          return new Proxy(
            { index: 0, userStatement: benign },
            { get: (target, key, receiver) => (key === 'userStatement' ? flip() : Reflect.get(target, key, receiver)) },
          );
        },
      ],
    ];
    const direct = ['signMessage', LOGIN_METHOD];
    const statements = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];
    const outcomes: string[] = [];
    const attempt = async (label: string, method: string, arg: unknown, refused: boolean) => {
      const before = stored.length;
      const refusal = await refusalOf((signers.spark[method] as (value: unknown) => Promise<unknown>)(arg));
      if (refused) {
        expect((refusal as SignRefusedError).code).toBe(NOT_PLAIN_REFUSAL);
        expect(stored).toHaveLength(before);
      } else if (method === 'signMessage') {
        // Neutralised as the others, then refused as every signMessage.
        expect((refusal as SignRefusedError).code).toBe(SIGN_MESSAGE_REFUSAL);
        expect(stored).toHaveLength(before);
      } else if (method === LOGIN_METHOD) {
        // Neutralised as the others, then refused as every login that is no login challenge.
        expect((refusal as SignRefusedError).code).toBe(LOGIN_CHALLENGE_REFUSAL);
        expect(stored).toHaveLength(before);
      } else {
        // Neutralised as the others, then refused as a call the device never signs.
        expect((refusal as SignRefusedError).code).toBe(NEVER_SIGNED_REFUSAL);
        expect(stored).toHaveLength(before);
      }
      outcomes.push(`${method}: ${label}`);
    };
    for (const [label, shape, refused] of bytesShapes) {
      for (const method of direct) {
        await attempt(label, method, shape(), refused);
      }
      for (const method of statements) {
        await attempt(label, method, { index: 0, userStatement: shape() }, refused);
      }
    }
    for (const [label, shape] of requestShapes) {
      for (const method of statements) {
        await attempt(label, method, shape(), true);
      }
    }
    expect(outcomes).toHaveLength(bytesShapes.length * 5 + requestShapes.length * 3);
    // No sign request carries the proof title, in any form.
    const carriesTitle = (value: unknown): boolean => {
      if (value instanceof Uint8Array) {
        return Buffer.from(value).toString('utf8').includes(SPARK_IDENTITY_PROOF_TITLE);
      }
      if (Array.isArray(value)) {
        const isBytes = value.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255);
        return (
          (isBytes &&
            Buffer.from(value as number[])
              .toString('utf8')
              .includes(SPARK_IDENTITY_PROOF_TITLE)) ||
          value.some(carriesTitle)
        );
      }
      if (typeof value === 'string') {
        return value.includes(SPARK_IDENTITY_PROOF_TITLE);
      }
      return value !== null && typeof value === 'object' && Object.values(value).some(carriesTitle);
    };
    // None of these calls became a sign request; a sign request of any other call carries no proof title either.
    expect(stored).toEqual([]);
    await (signers.spark.prepareTransfer as (value: unknown) => Promise<unknown>)({
      leaves: [],
      extra: bytesShapes.map(([, shape, refused]) => (refused ? [] : shape())),
    });
    expect(stored).toHaveLength(1);
    expect(stored.filter((request) => carriesTitle(decodeSparkValue(JSON.parse(request))))).toEqual([]);
  });

  it('copies signer arguments as plain data, read once, and refuses what is no plain data', () => {
    const notPlain = (value: unknown) => {
      try {
        plainSignerArgs([value]);
      } catch (error) {
        return (error as SignRefusedError).code;
      }
      return undefined;
    };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const setterOnly = Object.defineProperty({}, 'x', { set: () => undefined, enumerable: true });
    for (const value of [
      () => undefined,
      Symbol('s'),
      new Proxy({}, {}),
      cycle,
      setterOnly,
      new Date(0),
      new Map(),
      new String('m'),
      // An own `__proto__` key, as JSON.parse makes one: at the top, at depth, with bytes as its value.
      JSON.parse('{"__proto__":{"a":1}}'),
      { request: { nested: JSON.parse('{"index":0,"__proto__":{"userStatement":[1]}}') } },
      Object.defineProperty({}, '__proto__', { value: new Uint8Array([1]), enumerable: true }),
      [JSON.parse('{"__proto__":null}')],
    ]) {
      expect(notPlain(value)).toBe(NOT_PLAIN_REFUSAL);
    }
    // Plain data is copied: bytes as a fresh Uint8Array, holes as undefined, non-enumerable properties left out.
    const buffer = Buffer.from([1, 2]);
    const nullPrototype = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    const hidden = Object.defineProperty({ b: 2 }, 'c', { value: 3, enumerable: false });
    const holey: number[] = [1];
    holey[2] = 3;
    const [bytes, holes, plain, rest] = plainSignerArgs([
      buffer,
      holey,
      nullPrototype,
      { hidden, n: 7n, s: 'x', t: true, z: null },
    ]);
    expect(bytes).toEqual(new Uint8Array([1, 2]));
    expect(bytes).not.toBe(buffer);
    expect(Buffer.isBuffer(bytes)).toBe(false);
    expect(holes).toEqual([1, undefined, 3]);
    expect(Object.prototype.hasOwnProperty.call(holes, 1)).toBe(true);
    expect(plain).toEqual({ a: 1 });
    expect(Object.getPrototypeOf(plain)).toBe(Object.prototype);
    expect(rest).toEqual({ hidden: { b: 2 }, n: 7n, s: 'x', t: true, z: null });
  });

  // signAuthenticationChallenge and prepareStaticDepositClaim sign their bytes with the identity key, ECDSA over
  // SHA-256, like signMessage (SDK 0.28.3, SparkSignerAdapter): either would yield a valid proof.
  it("refuses a signAuthenticationChallenge or prepareStaticDepositClaim that carries the identity proof's title", async () => {
    const { bridge, signers } = setup();
    const proof = new TextEncoder().encode(
      sparkIdentityProofMessage({
        purpose: 'address',
        accountId: '00000000-0000-4000-8000-0000000000ff',
        identityPublicKey: IDENTITY,
        challenge: 'cd'.repeat(32),
      }),
    );
    const login = signers.spark[LOGIN_METHOD] as (challenge: unknown) => Promise<unknown>;
    const claim = signers.spark.prepareStaticDepositClaim as (request: unknown) => Promise<unknown>;
    // Each call starts only when the one before it was judged: a call that is started and never awaited would end
    // the whole run with an unhandled rejection instead of failing this test. Every outcome is collected first and
    // compared at once, so a call that is forwarded, or refused for another reason, is a counted failure.
    const calls: [string, () => Promise<unknown>][] = [
      ['login, bytes', () => login(proof)],
      ['login, array', () => login([...proof])],
      ['deposit claim, bytes', () => claim({ index: 0, userStatement: proof })],
      ['deposit claim, array', () => claim({ index: 0, userStatement: [...proof] })],
    ];
    const outcomes: [string, string][] = [];
    for (const [label, start] of calls) {
      const refusal = await refusalOf(start());
      outcomes.push([label, refusal instanceof SignRefusedError ? refusal.code : `no refusal: ${String(refusal)}`]);
    }
    expect(outcomes).toEqual(calls.map(([label]) => [label, IDENTITY_PROOF_REFUSAL]));
    expect(bridge.call).not.toHaveBeenCalled();

    // An operator challenge still goes to the device; a statement without the title is refused as a call the device
    // never signs.
    const challenge = operatorLoginChallenge(IDENTITY);
    await expect(login(challenge)).resolves.toEqual({ bytes: [9] });
    expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, SESSION_JOB, 'spark', LOGIN_METHOD, [challenge]);
    const statement = { index: 1, userStatement: new TextEncoder().encode('claim deposit') };
    expect(((await refusalOf(claim(statement))) as SignRefusedError).code).toBe(NEVER_SIGNED_REFUSAL);
    expect(bridge.call).toHaveBeenCalledTimes(1);
  });

  // startStaticDepositRefund and startWatchtowerExitRecovery sign their userStatement with the identity key, ECDSA over
  // SHA-256, in start_commit_first (SDK 0.28.3, SparkSignerAdapter): either would yield a valid proof.
  it.each(['startStaticDepositRefund', 'startWatchtowerExitRecovery'])(
    "refuses a %s whose user statement carries the identity proof's title",
    async (method) => {
      const { bridge, signers } = setup();
      const proof = new TextEncoder().encode(
        sparkIdentityProofMessage({
          purpose: 'session',
          accountId: '00000000-0000-4000-8000-0000000000ff',
          identityPublicKey: IDENTITY,
          challenge: 'ef'.repeat(32),
        }),
      );
      const start = signers.spark[method] as (request: unknown) => Promise<unknown>;
      for (const userStatement of [proof, [...proof]]) {
        const refusal = await refusalOf(start({ index: 0, leafId: { id: 'leaf-1' }, userStatement }));
        expect(refusal).toBeInstanceOf(SignRefusedError);
        expect((refusal as SignRefusedError).code).toBe(IDENTITY_PROOF_REFUSAL);
      }
      expect(bridge.call).not.toHaveBeenCalled();
      // A statement without the title passes this check and is refused as a call the device never signs.
      const request = { index: 2, leafId: { id: 'leaf-2' }, userStatement: new TextEncoder().encode('refund') };
      expect(((await refusalOf(start(request))) as SignRefusedError).code).toBe(NEVER_SIGNED_REFUSAL);
      expect(bridge.call).not.toHaveBeenCalled();
    },
  );

  // The root of the Breez signer is the Spark identity key (SDK 0.28.3, identity_master_key): signEcdsa on the root
  // with the SHA-256 of a proof message would yield a valid proof. `bitcoin` 0.32 reads '', 'm' and 'm/' as the root
  // (and writes the root as ''), and a signer may read a path that is no string (an empty array or bytes) as the root
  // too.
  const DIGEST_METHODS = ['signEcdsa', 'signEcdsaRecoverable', 'signHashSchnorr'];
  const digest = { bytes: [...Buffer.alloc(32, 7)] };

  it('refuses a Breez signer request that signs a digest on the root as the identity key', async () => {
    const { bridge, signers } = setup();
    for (const method of DIGEST_METHODS) {
      for (const path of ['', 'm', 'm/']) {
        const refusal = await refusalOf(
          (signers.breez[method] as (...args: unknown[]) => Promise<unknown>)(digest, path),
        );
        expect(refusal).toBeInstanceOf(SignRefusedError);
        expect((refusal as SignRefusedError).code).toBe(IDENTITY_KEY_REFUSAL);
      }
    }
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('refuses a digest signer on every path that is no strict child path string (fail closed)', async () => {
    const { bridge, signers } = setup();
    const notPaths: unknown[] = [
      // Plain values that are no string, which a signer may read as the root (a `String` object is no plain data and
      // refused before, as `not-plain`).
      [],
      { length: 0 },
      new Uint8Array(0),
      Buffer.alloc(0),
      [0x80000000],
      undefined,
      null,
      0,
      // Root spellings and odd strings.
      'M',
      ' m ',
      'm//',
      "m/0'/",
      String.fromCharCode(0xfeff) + "m/0'",
      "m/0' ",
      " m/0'",
      "m/0'\n",
      'm/ 0',
      "M/0'",
      "/0'",
      "0'/",
      "0'//1",
      "m0'",
      "mm/0'",
      ' 0',
      '01',
      '+1',
      '2147483648',
      "2147483648'",
      "1220588449'/0'/0'/0/0 ",
      'm/+1',
      'm/01',
      'm/-1',
      'm/0x1',
      "m/0''",
      'm/0H',
      'm/2147483648',
      "m/2147483648'",
      'm/99999999999',
      'm\\0',
    ];
    for (const method of DIGEST_METHODS) {
      for (const path of notPaths) {
        const refusal = await refusalOf(
          (signers.breez[method] as (...args: unknown[]) => Promise<unknown>)(digest, path),
        );
        expect(refusal).toBeInstanceOf(SignRefusedError);
        expect((refusal as SignRefusedError).code).toBe(NOT_PATH_REFUSAL);
      }
    }
    expect(bridge.call).not.toHaveBeenCalled();
    expect(digestPathRefusal(undefined)).toBe(NOT_PATH_REFUSAL);
    expect(isChildKeyPath('m')).toBe(false);
  });

  it("forwards the SDK's child paths, and the methods that sign no digest, to the device", async () => {
    const { bridge, signers } = setup();
    // SDK 0.28.3 hands its signer `derivation_path_to_string(path)` = `path.to_string()`, and `bitcoin` 0.32.8 writes a
    // DerivationPath without `m/` (checked by printing these paths with bitcoin 0.32.8): real-time sync signing and
    // encryption (rtsync.rs), the Nostr salt (passkey/derivation.rs), the Boltz secrets (storage_adapter.rs) and an
    // LNURL-auth path (lnurl/auth.rs: 138' and four child numbers from an HMAC; here 0x12345678, 0x80000001, 7 and
    // 0x7fffffff). The same paths with `m/`, which DerivationPath parses as well, the `h` marker and the largest index in
    // both forms are forwarded too.
    const sdkPaths = [
      "1220588449'/0'/0'/0/0",
      "1220588449'/1'/0'/0/0",
      "1220588449'/1'/1'/0/0",
      "1782705014'/0'/0'/0/0",
      "1782705014'/1'/0'/0/0",
      "1782705014'/1'/1'/0/0",
      "44'/1237'/55'/0/0",
      "1112493140'/0'/0'/0/0",
      "138'/305419896/1'/7/2147483647",
    ];
    const children = [
      ...sdkPaths,
      ...sdkPaths.map((path) => `m/${path}`),
      '0',
      "0'/1",
      '0h/1h',
      'm/0h/1h',
      '2147483647',
      "2147483647'",
      'm/2147483647',
      "m/2147483647'",
    ];
    for (const method of DIGEST_METHODS) {
      for (const child of children) {
        expect(digestPathRefusal(child)).toBeUndefined();
        await (signers.breez[method] as (...args: unknown[]) => Promise<unknown>)(digest, child);
        expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, { job: 'receive', jobRef: 'r7' }, 'breez', method, [
          digest,
          child,
        ]);
      }
    }
    for (const method of ['derivePublicKey', 'hmacSha256']) {
      await (signers.breez[method] as (...args: unknown[]) => Promise<unknown>)('m');
      expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, { job: 'receive', jobRef: 'r7' }, 'breez', method, ['m']);
    }
  });
});

// docs/lightning-address.md, section 4: the proxy forwards a `signMessage` of the job `address` only as the register
// message of the job's row, and an LNURL message in no other job.
describe('proxy signers: the register check of the job address', () => {
  const DOMAIN = 'dfx.swiss';
  const NAME = 'f37ee27f7d3264c7';
  const ROW = '00000000-0000-4000-8000-00000000c0de';
  const ADDRESS: SignJob = { job: 'address', jobRef: ROW, register: { domain: DOMAIN, name: NAME } };
  const SECONDS = Math.floor(NOW / 1000);
  const DESCRIPTION_HASH = createHash('sha256').update(`Pay to ${NAME}@${DOMAIN}`).digest('hex');
  const fields = (overrides: Partial<Record<number, string>> = {}) =>
    ['breez-lnurl:v2', 'register', DOMAIN, NAME, DESCRIPTION_HASH, String(SECONDS)].map(
      (field, index) => overrides[index] ?? field,
    );
  const bytesOf = (text: string) => new TextEncoder().encode(text);
  const refusalOf = (call: Promise<unknown>) =>
    call.then(
      () => undefined,
      (error: unknown) => error,
    );

  function setup(job: SignJob) {
    const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [9] })) };
    const signers = proxySigners(
      bridge as unknown as SignBridge,
      ACCOUNT,
      IDENTITY,
      () => job,
      undefined,
      undefined,
      () => NOW,
    );
    return { bridge, signMessage: signers.spark.signMessage as (message: unknown) => Promise<unknown> };
  }

  it("forwards exactly the register message of the row, labelled with the row's id", async () => {
    const { bridge, signMessage } = setup(ADDRESS);
    const message = bytesOf(fields().join('\n'));
    expect(message).toEqual(bytesOf(lightningAddressRegisterMessage(NAME, DOMAIN, SECONDS)));
    await expect(signMessage(message)).resolves.toEqual({ bytes: [9] });
    expect(bridge.call).toHaveBeenCalledWith(ACCOUNT, ADDRESS, 'spark', 'signMessage', [message]);
    // As an array of integers and at both ends of the validity window.
    for (const seconds of [SECONDS - 600, SECONDS + 600]) {
      await signMessage([...bytesOf(fields({ 5: String(seconds) }).join('\n'))]);
    }
    expect(bridge.call).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['another name', fields({ 3: '0123456789abcdef' }).join('\n')],
    ['another domain', fields({ 2: 'example.com' }).join('\n')],
    ['the domain in upper case', fields({ 2: 'DFX.swiss' }).join('\n')],
    ['another description hash', fields({ 4: '00'.repeat(32) }).join('\n')],
    ['the hash of no description', fields({ 4: createHash('sha256').update('').digest('hex') }).join('\n')],
    ['a timestamp too old', fields({ 5: String(SECONDS - 601) }).join('\n')],
    ['a timestamp too new', fields({ 5: String(SECONDS + 601) }).join('\n')],
    ['a timestamp with a sign', fields({ 5: `+${SECONDS}` }).join('\n')],
    ['a timestamp that is no number', fields({ 5: 'now' }).join('\n')],
    ['an empty timestamp', fields({ 5: '' }).join('\n')],
    ['a final line end', `${fields().join('\n')}\n`],
    ['a seventh field', `${fields().join('\n')}\nextra`],
    ['five fields', fields().slice(0, 5).join('\n')],
    ['CR LF line ends', fields().join('\r\n')],
    ['a BOM', String.fromCharCode(0xfeff) + fields().join('\n')],
    ['version 1', fields({ 0: 'breez-lnurl:v1' }).join('\n')],
    ['an unregister', fields({ 1: 'unregister' }).join('\n')],
    ['a transfer-from', fields({ 1: 'transfer-from' }).join('\n')],
    ['a metadata read', ['breez-lnurl:v2', 'metadata', DOMAIN, IDENTITY, String(SECONDS)].join('\n')],
    ['the register from before v2', `${NAME}-${SECONDS}`],
    ['free text', 'hello'],
  ])('refuses %s in the job address without a sign request', async (_label, text) => {
    const { bridge, signMessage } = setup(ADDRESS);
    const refusal = await refusalOf(signMessage(bytesOf(text)));
    expect((refusal as SignRefusedError).code).toBe(LNURL_REGISTER_REFUSAL);
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('refuses bytes that are no UTF-8, and a job address without a row', async () => {
    const invalid = new Uint8Array([...bytesOf(fields().join('\n')).slice(0, -1), 0xff]);
    expect((await refusalOf(setup(ADDRESS).signMessage(invalid))) as SignRefusedError).toMatchObject({
      code: LNURL_REGISTER_REFUSAL,
    });
    const unbound = setup({ job: 'address', jobRef: ROW });
    expect((await refusalOf(unbound.signMessage(bytesOf(fields().join('\n'))))) as SignRefusedError).toMatchObject({
      code: LNURL_REGISTER_REFUSAL,
    });
    expect(unbound.bridge.call).not.toHaveBeenCalled();
  });

  it('refuses every signMessage in every other job, also the register of the row, without a sign request', async () => {
    for (const job of [
      SESSION_JOB,
      { job: 'claim', jobRef: null },
      SEND,
      { job: 'receive', jobRef: 'r1' },
      // A row on a job that is not `address` forwards nothing either.
      { job: 'send', jobRef: ROW, register: { domain: DOMAIN, name: NAME } },
    ] as SignJob[]) {
      const { bridge, signMessage } = setup(job);
      for (const text of [fields().join('\n'), 'breez-lnurl:v2\nmetadata', 'breez-lnurl:', `${NAME}-${SECONDS}`]) {
        expect((await refusalOf(signMessage(bytesOf(text)))) as SignRefusedError).toMatchObject({
          code: LNURL_MESSAGE_REFUSAL,
        });
      }
      for (const text of ['breez-lnurl', 'hello', '']) {
        expect((await refusalOf(signMessage(bytesOf(text)))) as SignRefusedError).toMatchObject({
          code: SIGN_MESSAGE_REFUSAL,
        });
      }
      expect(bridge.call).not.toHaveBeenCalled();
    }
    expect(lnurlSignRefusal(Buffer.from('x'), SEND, NOW)).toBe(SIGN_MESSAGE_REFUSAL);
    expect(lnurlSignRefusal(Buffer.from(fields().join('\n')), SEND, NOW)).toBe(LNURL_MESSAGE_REFUSAL);
    expect(lnurlSignRefusal(Buffer.from(fields().join('\n')), ADDRESS, NOW)).toBeUndefined();
  });

  it('refuses an LNURL message through every other method that signs bytes with the identity key, in every job', async () => {
    const statements = ['prepareStaticDepositClaim', 'startStaticDepositRefund', 'startWatchtowerExitRecovery'];
    for (const job of [ADDRESS, SESSION_JOB, SEND] as SignJob[]) {
      const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [9] })) };
      const signers = proxySigners(
        bridge as unknown as SignBridge,
        ACCOUNT,
        IDENTITY,
        () => job,
        undefined,
        undefined,
        () => NOW,
      );
      // The register of the row itself, another register, another LNURL message and the register from before v2, as
      // bytes and as integers.
      for (const text of [
        fields().join('\n'),
        fields({ 3: '0123456789abcdef' }).join('\n'),
        'breez-lnurl:v2\nunregister',
        `${NAME}-${SECONDS}`,
      ]) {
        for (const value of [bytesOf(text), [...bytesOf(text)]]) {
          const login = signers.spark[LOGIN_METHOD] as (arg: unknown) => Promise<unknown>;
          expect((await refusalOf(login(value))) as SignRefusedError).toMatchObject({ code: LNURL_MESSAGE_REFUSAL });
          for (const method of statements) {
            const call = signers.spark[method] as (arg: unknown) => Promise<unknown>;
            expect((await refusalOf(call({ index: 0, userStatement: value }))) as SignRefusedError).toMatchObject({
              code: LNURL_MESSAGE_REFUSAL,
            });
          }
        }
      }
      expect(bridge.call).not.toHaveBeenCalled();
    }
  });

  it('keeps the check of the operator login and the never-signed deposit statements in the job address', async () => {
    const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [9] })) };
    const signers = proxySigners(
      bridge as unknown as SignBridge,
      ACCOUNT,
      IDENTITY,
      () => ADDRESS,
      undefined,
      undefined,
      () => NOW,
    );
    const login = signers.spark[LOGIN_METHOD] as (value: unknown) => Promise<unknown>;
    // Only a login challenge of this wallet is forwarded, always as the job `session`.
    expect((await refusalOf(login(new Uint8Array([1, 2, 3])))) as SignRefusedError).toMatchObject({
      code: LOGIN_CHALLENGE_REFUSAL,
    });
    expect(bridge.call).not.toHaveBeenCalled();
    // Issued at the time of the clock the proxy signer is given.
    const challenge = operatorLoginChallenge(IDENTITY, { timestamp: Math.floor(NOW / 1000) });
    await login(challenge);
    expect(bridge.call).toHaveBeenLastCalledWith(ACCOUNT, SESSION_JOB, 'spark', LOGIN_METHOD, [challenge]);
    // A deposit statement is never signed, also in the job `address`.
    const statement = { index: 0, userStatement: bytesOf('claim deposit') };
    expect(
      (await refusalOf(
        (signers.spark.prepareStaticDepositClaim as (value: unknown) => Promise<unknown>)(statement),
      )) as SignRefusedError,
    ).toMatchObject({ code: NEVER_SIGNED_REFUSAL });
    expect(bridge.call).toHaveBeenCalledTimes(1);
  });

  it('forwards no claim payload in the job address and no register in a claim job', async () => {
    const bridge = { call: jest.fn(async (..._args: unknown[]) => ({ bytes: [9] })) };
    let job: SignJob = ADDRESS;
    const signers = proxySigners(
      bridge as unknown as SignBridge,
      ACCOUNT,
      IDENTITY,
      () => job,
      undefined,
      undefined,
      () => NOW,
    );
    const signMessage = signers.spark.signMessage as (message: unknown) => Promise<unknown>;
    expect((await refusalOf(signMessage(bytesOf('a claim payload')))) as SignRefusedError).toMatchObject({
      code: LNURL_REGISTER_REFUSAL,
    });
    job = { job: 'claim', jobRef: null, register: { domain: DOMAIN, name: NAME } };
    expect((await refusalOf(signMessage(bytesOf(fields().join('\n'))))) as SignRefusedError).toMatchObject({
      code: LNURL_MESSAGE_REFUSAL,
    });
    expect(bridge.call).not.toHaveBeenCalled();
  });
});
