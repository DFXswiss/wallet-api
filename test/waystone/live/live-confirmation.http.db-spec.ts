import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { SessionService } from '../../../src/auth/session.service';
import { WalletFamilies } from '../../../src/config/wallet-families';
import { WalletFeatures } from '../../../src/config/wallet-features';
import { emailConfirmationMessage } from '../../../src/email-login/email-confirmation';
import { confirmationDigest } from '../../../src/passkey/transaction-confirmation';
import { waystoneTxid } from '../../../src/waystone/live/live-confirmation';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { compactSize, concatBytes, fromHex, toHex } from '../../../src/waystone/p2mr';
import { parseTransaction } from '../../../src/waystone/p2mr-transaction';
import { TestAuthenticator } from '../../architecture/test-authenticator';
import { confirmPublicKey, confirmSignature, emailLoginConfig, proof } from '../../email-login/fixtures';
import { b64, kdf } from '../../encrypted-secret/fixtures';
import { freshSchema, testDatabaseUrl } from '../../sync/support/database';
import { allFamiliesOn } from '../../wallet-families.fixtures';
import { featuresWith } from '../../wallet-features.fixtures';
import { K1_KEY, P521_KEY } from './live.fixtures';

/**
 * The established transaction confirmation (feature `transactionPasskeyConfirmation`) of a payment of a stable Waystone
 * live address in the shared DEV mode, over HTTP on Postgres (README.md, "Welcome grant"): AppModule with a software
 * passkey, the e-mail login's provider and the module's real `TransactionConfirmations`; only the switches and the
 * wallet families are the test's. The begin is the existing `POST /v1/wallet/bitcoin/BitcoinRegtest/prepare/:prepareId/
 * confirm/begin`, with the answer of a Bitcoin payment; the target is `BitcoinRegtest`, the prepareId and the txid of
 * the prepared Waystone transaction.
 */

const LIVE = '/v1/wallet/waystone/regtest/live';
const BEGIN = (prepareId: string) => `/v1/wallet/bitcoin/BitcoinRegtest/prepare/${prepareId}/confirm/begin`;
const ORIGIN = 'http://localhost:3000';
const STABLE = liveOutput('secp521r1', fromHex(P521_KEY));
const HYBRID = liveOutput('secp256k1+secp521r1', fromHex(`${K1_KEY}${P521_KEY}`));
const SIG = 'ab'.repeat(133);

type Answer = { status: number; body: any };

/** The prepared transaction with the witness [signature, leaf script, control block] per input (the node judges it). */
function signedLive(prepared: { unsignedTx: string; inputs: { leafScript: string; controlBlock: string }[] }): string {
  const raw = fromHex(prepared.unsignedTx);
  const tx = parseTransaction(raw);
  const witnesses = tx.inputs.map((_, index) => {
    const items = [SIG, prepared.inputs[index].leafScript, prepared.inputs[index].controlBlock].map(fromHex);
    return concatBytes(compactSize(items.length), ...items.flatMap((item) => [compactSize(item.length), item]));
  });
  return toHex(
    concatBytes(raw.slice(0, 4), new Uint8Array([0x00, 0x01]), raw.slice(4, -4), ...witnesses, raw.slice(-4)),
  );
}

/** What the device of an e-mail account signs for a challenge (base64url), with the confirmation key of `fill`. */
const signChallenge = (challenge: string, fill = 1) =>
  confirmSignature(emailConfirmationMessage(Buffer.from(challenge, 'base64url')), fill);

describe('the transaction confirmation of a stable Waystone payment in the shared DEV mode (Postgres)', () => {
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
    await owner.query(`INSERT INTO "waystone_node_state" ("id", "status", "height") VALUES (1, 'ok', 300)`);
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

  /** Registers the live address (stable or disposable) and funds it with two confirmed outputs of 50,000 sats. */
  async function live(token: string, stableAddress: boolean | undefined, output = STABLE, seed = 'a') {
    const keyType = output === STABLE ? 'secp521r1' : 'secp256k1+secp521r1';
    const publicKey = output === STABLE ? P521_KEY : `${K1_KEY}${P521_KEY}`;
    const registered = await call(
      'POST',
      `${LIVE}/address`,
      { keyType, publicKey, address: output.address, ...(stableAddress === undefined ? {} : { stableAddress }) },
      token,
    );
    expect(registered.status).toBe(200);
    for (const n of [1, 2]) {
      await owner.query(`INSERT INTO "waystone_utxo" VALUES ($1, 0, $2, 50000, 100, false) ON CONFLICT DO NOTHING`, [
        `${seed}${n}`.padEnd(64, '0'),
        toHex(output.scriptPubKey),
      ]);
    }
    return registered;
  }

  async function prepare(token: string): Promise<Answer> {
    const prepared = await call('POST', `${LIVE}/prepare`, { destination: HYBRID.address, amountSats: 20_000 }, token);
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
      await live(token, true);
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
    await live(token, true);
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

  it('confirms a stable payment of an e-mail account with its key over its own challenge', async () => {
    const registered = await call('POST', '/v1/wallet/email/register', {
      email: 'alice@example.com',
      kdf: kdf({ salt: b64(16, 21) }),
      loginProof: proof(1),
      confirmPublicKey: confirmPublicKey(1),
    });
    expect(registered.status).toBe(200);
    const token = registered.body.token as string;
    await live(token, true);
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

  it('leaves a disposable address as before: no confirmation, and no begin for its prepares', async () => {
    const { token } = await passkeyAccount();
    for (const stableAddress of [undefined, false]) {
      await owner.query(`TRUNCATE "waystone_live_address", "waystone_utxo", "waystone_prepare" CASCADE`);
      await live(token, stableAddress, HYBRID, 'b');
      const prepared = await call(
        'POST',
        `${LIVE}/prepare`,
        { destination: STABLE.address, amountSats: 20_000 },
        token,
      );
      expect(await call('POST', BEGIN(prepared.body.prepareId), undefined, token)).toMatchObject({
        status: 404,
        body: { code: 'PrepareNotFound' },
      });
      expect(await submit(token, prepared)).toMatchObject({ status: 200, body: { status: 'queued' } });
    }
    // A disposable registration makes no welcome grant.
    expect(await owner.query(`SELECT * FROM "waystone_grant"`)).toEqual([]);
  });

  it('keeps a stable address: no legacy or other registration replaces it, the grant is made once', async () => {
    const { token, accountId } = await passkeyAccount();
    const first = await live(token, true);
    expect(first.body.welcomeGrant).toMatchObject({ status: 'pending', amountSats: 10_000, address: STABLE.address });
    const locked = { status: 409, body: { code: 'WaystoneStableAddressLocked' } };
    const register = (body: object) =>
      call(
        'POST',
        `${LIVE}/address`,
        { keyType: 'secp521r1', publicKey: P521_KEY, address: STABLE.address, ...body },
        token,
      );
    // A legacy registration of the same key, without or with a false opt-in.
    expect(await register({})).toMatchObject(locked);
    expect(await register({ stableAddress: false })).toMatchObject(locked);
    // Another key, also as a stable one.
    expect(
      await call(
        'POST',
        `${LIVE}/address`,
        {
          keyType: 'secp256k1+secp521r1',
          publicKey: `${K1_KEY}${P521_KEY}`,
          address: HYBRID.address,
          stableAddress: true,
        },
        token,
      ),
    ).toMatchObject(locked);
    // The same stable address again (another unlock, another device): unchanged, one grant.
    expect(await register({ stableAddress: true })).toMatchObject({ status: 200, body: { address: STABLE.address } });
    expect(
      await owner.query(`SELECT "address", "stable" FROM "waystone_live_address" WHERE "wallet_account_id" = $1`, [
        accountId,
      ]),
    ).toEqual([{ address: STABLE.address, stable: true }]);
    expect(await owner.query(`SELECT count(*)::int AS "n" FROM "waystone_grant"`)).toEqual([{ n: 1 }]);
    // Its payments still need the confirmation.
    expect(await submit(token, await prepare(token))).toMatchObject(required);
  });
});
