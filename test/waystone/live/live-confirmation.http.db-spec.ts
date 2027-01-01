import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { SessionService } from '../../../src/auth/session.service';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { emailConfirmationMessage } from '../../../src/email-login/email-confirmation';
import { confirmationDigest } from '../../../src/passkey/transaction-confirmation';
import { waystoneTxid } from '../../../src/waystone/live/live-confirmation';
import { TRIPLE_KEY_TYPE, liveOutput, tripleVsize } from '../../../src/waystone/live/live-keys';
import { WaystoneLiveService } from '../../../src/waystone/live/live.service';
import { fromHex, toHex } from '../../../src/waystone/p2mr';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { confirmPublicKey, confirmSignature, emailLoginConfig, proof } from '../../email-login/fixtures';
import { b64, kdf } from '../../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../../sync/support/database';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import {
  EARLIER_HYBRID,
  EARLIER_P521,
  EARLIER_TRIPLE,
  TRIPLE_KEY,
  TRIPLE_KEY_2,
  TRIPLE_SIG,
  insertEarlierAddress,
  signedTransaction,
} from './live.fixtures';

// The three signatures are checked with the real verification in live.db-spec.ts; here the form decides.
jest.mock('../../../src/waystone/p2mr-verify', () => ({
  ...jest.requireActual('../../../src/waystone/p2mr-verify'),
  verifyP2mrInput: () => ({ valid: true }),
}));

/**
 * The established transaction confirmation (feature `transactionPasskeyConfirmation`) of a payment of a stable Waystone
 * live address in the shared mode, over HTTP on Postgres (README.md, "Welcome grant"): AppModule with a software
 * passkey, the e-mail login's provider and the module's real `TransactionConfirmations`; only the switches and the
 * wallet families are the test's. The begin is the existing `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/
 * confirm/begin`, with the answer of a Bitcoin payment; the target is `BitcoinRegtest`, the prepareId and the txid of
 * the prepared Waystone transaction.
 */

const LIVE = '/v1/wallet/waystone/regtest/live';
const BEGIN = (prepareId: string) => `/v1/wallet/bitcoin/BitcoinRegtest/prepare/${prepareId}/confirm/begin`;
const ORIGIN = 'http://localhost:3000';
const STABLE = liveOutput(fromHex(TRIPLE_KEY));
const STABLE_2 = liveOutput(fromHex(TRIPLE_KEY_2));
const DESTINATION = STABLE_2.address;

type Answer = { status: number; body: any };

/** The prepared transaction with the witness [signature, leaf script, control block] per input. */
const signedLive = (prepared: { unsignedTx: string; inputs: { leafScript: string; controlBlock: string }[] }): string =>
  signedTransaction(prepared.unsignedTx, (index) => [
    TRIPLE_SIG,
    prepared.inputs[index].leafScript,
    prepared.inputs[index].controlBlock,
  ]);

/** What the device of an e-mail account signs for a challenge (base64url), with the confirmation key of `fill`. */
const signChallenge = (challenge: string, fill = 1) =>
  confirmSignature(emailConfirmationMessage(Buffer.from(challenge, 'base64url')), fill);

describe('the transaction confirmation of a stable Waystone payment in the shared mode (Postgres)', () => {
  let owner: DataSource;
  let app: INestApplication;
  let baseUrl: string;

  beforeAll(async () => {
    owner = await freshSchema();
    Object.assign(process.env, {
      ...emailLoginConfig(),
      ENVIRONMENT: 'loc',
      DATABASE_URL: testDatabaseUrl(),
      WALLET_SESSION_SECRET: 'waystone-confirmation-test-session-secret-32',
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ORIGIN: ORIGIN,
      // The shared mode: wallet-api needs only the mode (loc is an environment of the shared mode).
      WAYSTONE_REGTEST_MODE: 'shared',
    });
    const { AppModule } = await import('../../../src/app.module');
    const { configureWalletApp } = await import('../../../src/app-setup');
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(WalletFamilies)
      .useValue(allFamiliesOn())
      // The test sets the switches itself (CONTRIBUTING.md, "Switch changes"): every feature on, among them
      // transactionPasskeyConfirmation, waystoneRegtest, waystoneWelcomeGrant, emailPasswordLogin and passwordWallet.
      .overrideProvider(WalletFeatures)
      .useValue(featuresWith({ customFeeRate: false }))
      .compile();
    app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    configureWalletApp(app, 'loc', ORIGIN);
    await app.listen(0, '127.0.0.1');
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await owner?.destroy();
    delete process.env.WAYSTONE_REGTEST_MODE;
  });

  beforeEach(async () => {
    await owner.query(
      `TRUNCATE "wallet_account", "waystone_utxo", "waystone_node_state", "waystone_grant", "passkey_challenge" CASCADE`,
    );
    await owner.query(
      `INSERT INTO "waystone_node_state" ("id", "status", "height", "checked_at", "rules_checked_at", "rules_version")
       SELECT 1, 'ok', 300, t."at", t."at", 3 FROM (SELECT now() AS "at") t`,
    );
  });

  async function call(method: string, path: string, json?: unknown, session?: string): Promise<Answer> {
    const headers: Record<string, string> = {};
    if (session) headers.authorization = `Bearer ${session}`;
    if (json !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  /** A registered passkey account (`prf`, or `password` for a passkey without PRF), its session and its passkey. */
  async function passkeyAccount(seedProtection: 'prf' | 'password' = 'prf') {
    const passkey = new TestAuthenticator('localhost', ORIGIN);
    const begin = await call('POST', '/v1/wallet/register/begin', {});
    const finish = await call('POST', '/v1/wallet/register/finish', {
      challengeId: begin.body.challengeId,
      response: passkey.register(begin.body.challenge),
      ...(seedProtection === 'password' ? { seedProtection } : {}),
    });
    expect(finish.status).toBe(200);
    return { token: finish.body.token as string, accountId: finish.body.accountId as string, passkey };
  }

  /** Registers the triple key as the stable address and funds it with `count` confirmed outputs of `sats` each. */
  async function live(token: string, seed = 'a', count = 2, sats = 50_000) {
    const registered = await call(
      'POST',
      `${LIVE}/address`,
      {
        rulesVersion: 3,
        keyType: TRIPLE_KEY_TYPE,
        publicKey: TRIPLE_KEY,
        address: STABLE.address,
        stableAddress: true,
      },
      token,
    );
    expect(registered.status).toBe(200);
    for (let n = 1; n <= count; n++) {
      await owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, $3, 100, false, 3) ON CONFLICT DO NOTHING`, [
        `${seed}${n}`.padEnd(64, '0'),
        toHex(STABLE.scriptPubKey),
        sats,
      ]);
    }
    return registered;
  }

  async function prepare(token: string): Promise<Answer> {
    const prepared = await call(
      'POST',
      `${LIVE}/prepare`,
      { rulesVersion: 3, destination: DESTINATION, amountSats: 20_000 },
      token,
    );
    expect(prepared.status).toBe(200);
    return prepared;
  }

  const submit = (token: string, prepared: Answer, confirmation?: unknown) =>
    call(
      'POST',
      `${LIVE}/submit`,
      { prepareId: prepared.body.prepareId, signedTx: signedLive(prepared.body), confirmation },
      token,
    );
  const confirmLeft = async () =>
    (await owner.query(`SELECT count(*)::int AS "n" FROM passkey_challenge WHERE purpose = 'confirm'`))[0].n as number;
  const payments = async () => (await owner.query(`SELECT count(*)::int AS "n" FROM waystone_payment`))[0].n as number;
  const required = { status: 403, body: { code: 'TransactionConfirmationRequired' } };
  const invalid = { status: 400, body: { code: 'TransactionConfirmationInvalid' } };

  // CONTRIBUTING.md, "Password accounts are equal to PRF accounts": both confirm with the passkey alone.
  it.each(['prf', 'password'] as const)(
    'queues a stable payment of a %s account only with the standard confirmation, once',
    async (kind) => {
      const { token, passkey } = await passkeyAccount(kind);
      await live(token);
      const prepared = await prepare(token);
      expect(await submit(token, prepared)).toMatchObject(required);

      const begun = await call('POST', BEGIN(prepared.body.prepareId), undefined, token);
      const txid = waystoneTxid(prepared.body.unsignedTx);
      expect(begun).toMatchObject({
        status: 200,
        body: { kind: 'passkey', prepareId: prepared.body.prepareId, txid, challengeId: expect.any(String) },
      });
      // The challenge carries the digest of exactly this payment, under the label of the chain below it.
      expect(Buffer.from(begun.body.challenge, 'base64url').subarray(32)).toEqual(
        confirmationDigest({ blockchain: 'BitcoinRegtest', prepareId: prepared.body.prepareId, txid }),
      );
      const confirmation = {
        challengeId: begun.body.challengeId,
        response: passkey.authenticate(begun.body.challenge),
      };
      expect(await submit(token, prepared, confirmation)).toMatchObject({
        status: 200,
        body: { txid, status: 'queued' },
      });
      // Used up in the transaction that queued the payment; a repeat is answered as one, never queued twice.
      expect(await confirmLeft()).toBe(0);
      expect(await submit(token, prepared, confirmation)).toMatchObject({
        status: 409,
        body: { code: 'WaystonePrepareUsed' },
      });
      expect(await call('POST', BEGIN(prepared.body.prepareId), undefined, token)).toMatchObject({
        status: 409,
        body: { code: 'PrepareAlreadySubmitted' },
      });
      expect(await payments()).toBe(1);
    },
  );

  it('binds the confirmation to its payment, its session and its account, and refuses an expired prepare', async () => {
    const { token, accountId, passkey } = await passkeyAccount();
    await live(token);
    const first = await prepare(token);
    const second = await prepare(token);
    const begun = await call('POST', BEGIN(first.body.prepareId), undefined, token);
    const confirmation = { challengeId: begun.body.challengeId, response: passkey.authenticate(begun.body.challenge) };
    // Another payment (another txid and prepareId).
    expect(await submit(token, second, confirmation)).toMatchObject(invalid);
    // Another session of the same account.
    const sessions = app.get(SessionService, { strict: false });
    const otherSession = await sessions.issue(accountId, app.get(DataSource).manager);
    expect(await submit(otherSession, first, confirmation)).toMatchObject(invalid);
    // Another account: its begin and submit do not see the payment at all.
    const other = await passkeyAccount();
    expect(await call('POST', BEGIN(first.body.prepareId), undefined, other.token)).toMatchObject({
      status: 404,
      body: { code: 'PrepareNotFound' },
    });
    expect(await submit(other.token, first, confirmation)).toMatchObject({
      status: 404,
      body: { code: 'WaystonePrepareNotFound' },
    });
    // A confirmation that is no assertion of the passkey.
    expect(await submit(token, first, { challengeId: begun.body.challengeId, response: { id: 'x' } })).toMatchObject(
      invalid,
    );
    expect(await payments()).toBe(0);
    // The right one still works: refusals never used it up.
    expect(await submit(token, first, confirmation)).toMatchObject({ status: 200 });
    // An expired prepare: no begin.
    await owner.query(`UPDATE "waystone_prepare" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`, [
      second.body.prepareId,
    ]);
    expect(await call('POST', BEGIN(second.body.prepareId), undefined, token)).toMatchObject({
      status: 410,
      body: { code: 'PrepareExpired' },
    });
  });

  it('leaves the confirmation usable when the node is lost or a coin is gone under the locks of submit', async () => {
    const { token, passkey } = await passkeyAccount();
    await live(token);
    const prepared = await prepare(token);
    const begun = await call('POST', BEGIN(prepared.body.prepareId), undefined, token);
    const confirmation = { challengeId: begun.body.challengeId, response: passkey.authenticate(begun.body.challenge) };
    // The route still finds the node available; the transaction does not.
    const service = app.get(WaystoneLiveService, { strict: false });
    const real = service.nodeState.bind(service);
    const setStatus = (status: string) => owner.query(`UPDATE "waystone_node_state" SET "status" = $1`, [status]);
    const nodeState = jest.spyOn(service, 'nodeState').mockImplementation(async () => {
      const state = await real();
      await setStatus('unavailable');
      return state;
    });
    try {
      expect(await submit(token, prepared, confirmation)).toMatchObject({
        status: 503,
        body: { code: 'WaystoneNodeUnavailable' },
      });
      expect(nodeState).toHaveBeenCalledTimes(1);
    } finally {
      nodeState.mockRestore();
      await setStatus('ok');
    }
    const moved = `UPDATE "waystone_utxo" SET "rules_version" = $1`;
    await owner.query(moved, [2]);
    expect(await submit(token, prepared, confirmation)).toMatchObject({
      status: 409,
      body: { code: 'WaystonePrepareStale' },
    });
    expect([await payments(), await confirmLeft()]).toEqual([0, 1]);
    await owner.query(moved, [3]);
    expect(await submit(token, prepared, confirmation)).toMatchObject({ status: 200, body: { status: 'queued' } });
    expect([await payments(), await confirmLeft()]).toEqual([1, 0]);
  });

  it('confirms a stable payment of an e-mail account with its key over its own challenge', async () => {
    const registered = await call('POST', '/v1/wallet/email/register', {
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
      confirmPublicKey: confirmPublicKey(1),
    });
    expect(registered.status).toBe(200);
    const token = registered.body.token as string;
    await live(token);
    const prepared = await prepare(token);
    expect(await submit(token, prepared)).toMatchObject(required);
    const begun = await call('POST', BEGIN(prepared.body.prepareId), undefined, token);
    expect(begun).toMatchObject({
      status: 200,
      body: { kind: 'password', prepareId: prepared.body.prepareId, txid: waystoneTxid(prepared.body.unsignedTx) },
    });
    const { challengeId, challenge } = begun.body as { challengeId: string; challenge: string };
    expect(await submit(token, prepared, { challengeId, signature: signChallenge(challenge, 2) })).toMatchObject(
      invalid,
    );
    expect(await submit(token, prepared, { challengeId, signature: signChallenge(challenge) })).toMatchObject({
      status: 200,
      body: { status: 'queued' },
    });
    expect(await submit(token, prepared, { challengeId, signature: signChallenge(challenge) })).toMatchObject({
      status: 409,
      body: { code: 'WaystonePrepareUsed' },
    });
  });

  it('takes only the stable triple key: no retired key type and no disposable address', async () => {
    const { token } = await passkeyAccount();
    const register = (body: object) => call('POST', `${LIVE}/address`, { rulesVersion: 3, ...body }, token);
    for (const { keyType, publicKey, address } of [EARLIER_P521, EARLIER_HYBRID]) {
      expect(await register({ keyType, publicKey, address, stableAddress: true })).toMatchObject({
        status: 400,
        body: { code: 'WaystoneKeyTypeRetired' },
      });
    }
    for (const stableAddress of [undefined, false]) {
      expect(
        await register({ keyType: TRIPLE_KEY_TYPE, publicKey: TRIPLE_KEY, address: STABLE.address, stableAddress }),
      ).toMatchObject({ status: 400, body: { code: 'WaystoneStableAddressRequired' } });
    }
    expect(await owner.query(`SELECT * FROM "waystone_live_address"`)).toEqual([]);
    expect(await owner.query(`SELECT * FROM "waystone_grant"`)).toEqual([]);
  });

  it('keeps a stable triple address: no other key replaces it, the grant is made once', async () => {
    const { token, accountId } = await passkeyAccount();
    const first = await live(token);
    expect(first.body).toMatchObject({
      keyType: TRIPLE_KEY_TYPE,
      welcomeGrant: { status: 'pending', amountSats: 10_000, address: STABLE.address, retired: false, rulesVersion: 3 },
    });
    const register = (publicKey: string, address: string) =>
      call(
        'POST',
        `${LIVE}/address`,
        { rulesVersion: 3, keyType: TRIPLE_KEY_TYPE, publicKey, address, stableAddress: true },
        token,
      );
    expect(await register(TRIPLE_KEY_2, STABLE_2.address)).toMatchObject({
      status: 409,
      body: { code: 'WaystoneStableAddressLocked' },
    });
    // The same stable address again (another unlock, another device): unchanged, one grant.
    expect(await register(TRIPLE_KEY, STABLE.address)).toMatchObject({
      status: 200,
      body: { address: STABLE.address },
    });
    expect(
      await owner.query(`SELECT "address", "stable" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`, [
        accountId,
      ]),
    ).toEqual([{ address: STABLE.address, stable: true }]);
    expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 1 }]);
    // Its payments still need the confirmation.
    expect(await submit(token, await prepare(token))).toMatchObject(required);
  });

  it.each(['prf', 'password'] as const)(
    'replaces the stable address of the earlier generation of a %s account once, leaving its coins behind',
    async (kind) => {
      const { token, accountId, passkey } = await passkeyAccount(kind);
      // The account's stable address of the earlier generation, funded, with its confirmed grant and an open prepare, as
      // the migration left them.
      await insertEarlierAddress(owner, accountId);
      await owner.query(
        `INSERT INTO "waystone_grant" ("id", "wallet_account_id", "address", "script_pubkey", "status", "txid",
           "signed_tx", "height") VALUES (gen_random_uuid(), $1, $2, $3, 'confirmed', 'g9', '02', 250)`,
        [accountId, EARLIER_TRIPLE.address, EARLIER_TRIPLE.script],
      );
      await owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, 10000, 250, false)`, [
        'c1'.padEnd(64, '0'),
        EARLIER_TRIPLE.script,
      ]);
      await owner.query(
        `INSERT INTO "waystone_prepare" ("id", "wallet_account_id", "unsigned_tx", "leaf_script", "control_block",
           "amount_sats", "fee_sats", "change_sats", "expires_at", "stable")
         VALUES ('00000000-0000-4000-8000-0000000000c1', $1, '02000000000000000000', $2, $3, 1000, 1000, 0,
           now() + interval '5 minutes', true)`,
        [accountId, EARLIER_TRIPLE.leafScript, EARLIER_TRIPLE.controlBlock],
      );
      expect((await call('GET', `${LIVE}/account`, undefined, token)).body).toMatchObject({
        address: null,
        balanceSats: 0,
        welcomeGrant: { status: 'confirmed', address: EARLIER_TRIPLE.address, retired: true, rulesVersion: 2 },
      });

      const registered = await live(token, 'd', 1, 30_000);
      expect(registered.body).toMatchObject({
        address: STABLE.address,
        keyType: TRIPLE_KEY_TYPE,
        welcomeGrant: { status: 'pending', address: STABLE.address, retired: false, rulesVersion: 3 },
      });
      const account = (await call('GET', `${LIVE}/account`, undefined, token)).body;
      expect(account).toMatchObject({ address: STABLE.address, keyType: TRIPLE_KEY_TYPE, balanceSats: 30_000 });
      // The grant of the earlier generation stays as history beside the one of this generation.
      expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 2 }]);
      // The open prepare of the earlier generation is never confirmed or queued.
      const stale = '00000000-0000-4000-8000-0000000000c1';
      expect(await call('POST', BEGIN(stale), undefined, token)).toMatchObject({
        status: 404,
        body: { code: 'PrepareNotFound' },
      });
      expect(await call('POST', `${LIVE}/submit`, { prepareId: stale, signedTx: '00' }, token)).toMatchObject({
        status: 409,
        body: { code: 'WaystonePrepareStale' },
      });
      // Exactly once: another triple key is refused now.
      expect(
        await call(
          'POST',
          `${LIVE}/address`,
          {
            rulesVersion: 3,
            keyType: TRIPLE_KEY_TYPE,
            publicKey: TRIPLE_KEY_2,
            address: STABLE_2.address,
            stableAddress: true,
          },
          token,
        ),
      ).toMatchObject({ status: 409, body: { code: 'WaystoneStableAddressLocked' } });
      // The triple address pays with the confirmation of its passkey, as before.
      const prepared = await prepare(token);
      const begun = await call('POST', BEGIN(prepared.body.prepareId), undefined, token);
      const confirmation = {
        challengeId: begun.body.challengeId,
        response: passkey.authenticate(begun.body.challenge),
      };
      expect(await submit(token, prepared, confirmation)).toMatchObject({ status: 200, body: { status: 'queued' } });
    },
  );

  it('carries a payment of eight full triple witnesses through the real body limit of the service', async () => {
    const { token, passkey } = await passkeyAccount();
    await live(token, 'e', 8, 3_000);
    const prepared = await call(
      'POST',
      `${LIVE}/prepare`,
      { rulesVersion: 3, destination: DESTINATION, amountSats: 10_000 },
      token,
    );
    expect(prepared).toMatchObject({ status: 200, body: { feeSats: tripleVsize(8, 2) } });
    expect(prepared.body.inputs).toHaveLength(8);
    const signedTx = signedLive(prepared.body);
    // About 99 kB of hex in the JSON body: within the limit of submit (100000 bytes) and of the body parser (1 MB).
    expect(signedTx.length).toBeGreaterThan(95_000);
    const begun = await call('POST', BEGIN(prepared.body.prepareId), undefined, token);
    const confirmation = { challengeId: begun.body.challengeId, response: passkey.authenticate(begun.body.challenge) };
    expect(await submit(token, prepared, confirmation)).toMatchObject({ status: 200, body: { status: 'queued' } });
    expect(await owner.query(`SELECT length("signed_tx")::int AS "n" FROM "waystone_payment"`)).toEqual([
      { n: signedTx.length },
    ]);
  });
});
