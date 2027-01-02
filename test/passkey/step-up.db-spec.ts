import { DataSource } from 'typeorm';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import {
  MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION,
  PasskeyService,
} from '../../src/passkey/passkey.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFeaturesOn } from '../wallet-features.fixtures';
import { lifetimesWith } from '../wallet-lifetimes.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-00000000c0a1';
const OTHER = '00000000-0000-4000-8000-00000000c0a2';
const CLIENT = { key: 'step-up-client', networkKey: 'step-up-network' };

/**
 * The step-up ceremony of a password change (feature `passwordWallet`, README "Password wallet") on Postgres: a fresh
 * assertion of an active passkey of the account, on a challenge bound to the account and the session, used up once.
 * Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test wipes.
 */
describe('the passkey step-up on Postgres', () => {
  let source: DataSource;
  let service: PasskeyService;
  /** What the verifier answers for the next assertion. */
  let verified = true;

  beforeAll(async () => {
    await (await freshSchema()).destroy();
    source = new DataSource({
      type: 'postgres',
      url: testDatabaseUrl(),
      entities: [
        WalletAccount,
        PasskeyCredential,
        PasskeyChallenge,
        PasskeyAddress,
        PasskeyDiagnostic,
        BitcoinPreparedPayment,
      ],
    });
    await source.initialize();
    service = new PasskeyService(
      source.getRepository(PasskeyCredential),
      source.getRepository(PasskeyChallenge),
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      { issue: () => 'token' } as any,
      source,
      { verifyAuthentication: async () => ({ verified, backedUp: false }) } as any,
      allFeaturesOn(),
    );
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    verified = true;
    await source.query(`TRUNCATE "wallet_account", "passkey_challenge", "passkey_ceremony_begin" CASCADE`);
    await source.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'password'), ($2, 'prf')`, [
      ACCOUNT,
      OTHER,
    ]);
    const insert = (account: string, credentialId: string, revoked: boolean) =>
      source.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle", "revoked_at")
         VALUES ($1, $2, 'pk', 'handle', $3)`,
        [account, credentialId, revoked ? new Date() : null],
      );
    await insert(ACCOUNT, 'bWluZQ', false);
    await insert(ACCOUNT, 'cmV2b2tlZA', true);
    await insert(OTHER, 'b3RoZXI', false);
  });

  const begin = (sessionKey = 'session-a', account = ACCOUNT) =>
    service.beginStepUp(account, sessionKey, CLIENT, 'https://localhost');
  const assertion = (challenge: string, credentialId = 'bWluZQ', extra: Record<string, unknown> = {}) => ({
    id: credentialId,
    rawId: credentialId,
    type: 'public-key',
    response: {
      clientDataJSON: Buffer.from(JSON.stringify({ challenge, origin: 'https://localhost' })).toString('base64url'),
    },
    clientExtensionResults: {},
    ...extra,
  });
  const failure = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch (error) {
      const { status, response } = error as { status: number; response: { code: string } };
      return `${status} ${response.code}`;
    }
    throw new Error('expected a rejection');
  };

  it('offers the active passkeys of the account and binds the challenge to the account and the session', async () => {
    const started = await begin();
    expect(started.options.userVerification).toBe('required');
    expect(started.options.allowCredentials?.map((entry) => entry.id)).toEqual(['bWluZQ']);
    const [row] = await source.query(
      `SELECT "purpose", "wallet_account_id", "session_key", "client_key" FROM "passkey_challenge" WHERE "id" = $1`,
      [started.challengeId],
    );
    expect(row).toEqual({
      purpose: 'step-up',
      wallet_account_id: ACCOUNT,
      session_key: 'session-a',
      client_key: CLIENT.key,
    });
  });

  it('gives only the challenge of a transaction confirmation the lifetime of the deployment', async () => {
    const short = new PasskeyService(
      source.getRepository(PasskeyCredential),
      source.getRepository(PasskeyChallenge),
      { assertConfigured: () => ({ rpId: 'localhost', origin: 'https://localhost' }) } as any,
      {} as any,
      source,
      {} as any,
      allFeaturesOn(),
      lifetimesWith({ transactionConfirmationSeconds: 60 }),
    );
    const target = {
      blockchain: 'Bitcoin',
      prepareId: '00000000-0000-4000-8000-00000000c0a3',
      txid: 'aa'.repeat(32),
    };
    const begun = await short.beginConfirmation(ACCOUNT, 'session', CLIENT, target);
    await short.beginStepUp(ACCOUNT, 'session', CLIENT);
    const rows = await source.query(
      `SELECT "purpose", "expires_at", "expires_at" - now() <= interval '60 seconds' AS "short"
       FROM "passkey_challenge" ORDER BY "purpose"`,
    );
    expect(rows).toEqual([
      { purpose: 'confirm', expires_at: begun.expiresAt, short: true },
      { purpose: 'step-up', expires_at: expect.any(Date), short: false },
    ]);
  });

  it('accepts one assertion once', async () => {
    const started = await begin();
    const body = { challengeId: started.challengeId, response: assertion(started.options.challenge) };
    await service.verifyStepUp(ACCOUNT, 'session-a', body);
    expect(await source.query(`SELECT 1 FROM "passkey_challenge" WHERE "id" = $1`, [started.challengeId])).toEqual([]);
    expect(await failure(service.verifyStepUp(ACCOUNT, 'session-a', body))).toBe('400 ChallengeInvalid');
  });

  it('refuses another session, another account, another purpose, and a failed verification', async () => {
    const started = await begin();
    const body = { challengeId: started.challengeId, response: assertion(started.options.challenge) };
    expect(await failure(service.verifyStepUp(ACCOUNT, 'session-b', body))).toBe('400 ChallengeInvalid');
    // Another account's passkey, and this passkey for another account.
    expect(
      await failure(
        service.verifyStepUp(ACCOUNT, 'session-a', {
          ...body,
          response: assertion(started.options.challenge, 'b3RoZXI'),
        }),
      ),
    ).toBe('404 PasskeyCredentialNotFound');
    expect(await failure(service.verifyStepUp(OTHER, 'session-a', body))).toBe('404 PasskeyCredentialNotFound');
    // A challenge of another account, under the same session key, answered with this account's own passkey: the
    // passkey is found, and the account the challenge is bound to refuses it.
    const others = await begin('session-a', OTHER);
    expect(
      await failure(
        service.verifyStepUp(ACCOUNT, 'session-a', {
          challengeId: others.challengeId,
          response: assertion(others.options.challenge),
        }),
      ),
    ).toBe('400 ChallengeInvalid');
    expect(
      await failure(
        service.verifyStepUp(ACCOUNT, 'session-a', {
          ...body,
          response: assertion(started.options.challenge, 'cmV2b2tlZA'),
        }),
      ),
    ).toBe('401 PasskeyCredentialRevoked');
    // A revoke challenge is no step-up challenge, and a step-up challenge revokes nothing.
    const revoke = await service.beginRevocation(ACCOUNT, 'session-a', CLIENT, 'https://localhost');
    expect(
      await failure(
        service.verifyStepUp(ACCOUNT, 'session-a', {
          challengeId: revoke.challengeId,
          response: assertion(revoke.options.challenge),
        }),
      ),
    ).toBe('400 ChallengeInvalid');
    expect(await failure(service.finishRevocation(ACCOUNT, body))).toBe('400 ChallengeInvalid');
    verified = false;
    expect(await failure(service.verifyStepUp(ACCOUNT, 'session-a', body))).toBe('400 ChallengeInvalid');
    // None of these used the challenge up.
    verified = true;
    await service.verifyStepUp(ACCOUNT, 'session-a', body);
  });

  it('refuses a response without an assertion or with PRF results', async () => {
    const started = await begin();
    for (const body of [undefined, {}, { challengeId: started.challengeId, response: { id: 'bWluZQ' } }]) {
      expect(await failure(service.verifyStepUp(ACCOUNT, 'session-a', body))).toBe('400 ChallengeInvalid');
    }
    const prf = assertion(started.options.challenge, 'bWluZQ', {
      clientExtensionResults: { prf: { results: { first: 'AAAA' } } },
    });
    expect(
      await failure(service.verifyStepUp(ACCOUNT, 'session-a', { challengeId: started.challengeId, response: prf })),
    ).toBe('400 PrfResultsRefused');
  });

  it('keeps at most twenty live step-up challenges per account and client, apart from its revoke challenges', async () => {
    // Five live ones in each of four sessions: the limit of the account and client.
    const sessions = MAX_LIVE_REVOKE_CHALLENGES_PER_CLIENT / MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION;
    for (let session = 0; session < sessions; session++) {
      for (let n = 0; n < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION; n++) {
        await begin(`session-${session}`);
      }
    }
    expect(await failure(begin('session-new'))).toBe('429 ChallengeRateLimited');
    // The revoke challenges of the account and client are counted on their own.
    await service.beginRevocation(ACCOUNT, 'session-new', CLIENT, 'https://localhost');
  });

  it('keeps at most five live step-up challenges per session, apart from its revoke challenges', async () => {
    await service.beginRevocation(ACCOUNT, 'session-a', CLIENT, 'https://localhost');
    for (let n = 0; n < MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION + 2; n++) {
      await begin();
    }
    const counts = await source.query(
      `SELECT "purpose", count(*)::int AS "n" FROM "passkey_challenge" WHERE "session_key" = 'session-a'
       GROUP BY "purpose" ORDER BY "purpose"`,
    );
    expect(counts).toEqual([
      { purpose: 'revoke', n: 1 },
      { purpose: 'step-up', n: MAX_LIVE_REVOKE_CHALLENGES_PER_SESSION },
    ]);
  });
});
