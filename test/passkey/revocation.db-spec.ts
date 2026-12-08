import { HttpException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { WalletFeatures } from '../../src/config/wallet-features';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFeaturesOn } from '../wallet-features.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000005a1';

/**
 * Revoking the last active passkey of an account on Postgres (M-05): the refusal without `confirmLast`, the used-up
 * challenge, and two revocations of one account at the same time. The WebAuthn signature check is stubbed; locks,
 * counts and transactions are the real ones. Needs SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test
 * wipes.
 */
describe('revoking the last passkey on Postgres', () => {
  let source: DataSource;
  let service: PasskeyService;
  // The same service with the feature lastPasskeyConfirmation off, as deployed until it is released.
  let serviceOff: PasskeyService;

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
      extra: { max: 4 },
    });
    await source.initialize();
    const build = (features: WalletFeatures) =>
      new PasskeyService(
        source.getRepository(PasskeyCredential),
        source.getRepository(PasskeyChallenge),
        { assertConfigured: () => ({ rpId: 'localhost', origin: 'http://localhost:3000' }) } as any,
        {} as any,
        source,
        { verifyAuthentication: async () => ({ verified: true }) } as any,
        features,
      );
    service = build(allFeaturesOn());
    serviceOff = build(new WalletFeatures({ assetList: true, lastPasskeyConfirmation: false }));
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "passkey_challenge"');
    await source.query('DELETE FROM "passkey_credential"');
    await source.query('DELETE FROM "wallet_account"');
    await source.query('INSERT INTO "wallet_account" ("id") VALUES ($1)', [ACCOUNT]);
  });

  async function addPasskey(credentialId: string): Promise<void> {
    await source.getRepository(PasskeyCredential).save({
      walletAccountId: ACCOUNT,
      credentialId,
      publicKey: 'pk',
      userHandle: `handle-${credentialId}`,
      backupEligible: true,
      backedUp: true,
      aaguid: null,
      transports: '[]',
      revokedAt: null,
    });
  }

  /**
   * A revoke ceremony of `credentialId`: a live revoke challenge row of the account, as `revoke/begin` stores it, and
   * the body the client sends back. The row is written directly, so the test does not depend on how `beginRevocation`
   * is called or limited.
   */
  async function ceremony(credentialId: string, extra: Record<string, unknown> = {}) {
    const challenge = randomBytes(32).toString('base64url');
    const stored = await source.getRepository(PasskeyChallenge).save({
      challenge,
      purpose: 'revoke' as const,
      walletAccountId: ACCOUNT,
      clientKey: null,
      clientNetworkKey: null,
      expiresAt: new Date(Date.now() + 60_000),
      usedAt: null,
    });
    const clientDataJSON = Buffer.from(JSON.stringify({ challenge })).toString('base64url');
    return { challengeId: stored.id, response: { id: credentialId, response: { clientDataJSON } }, ...extra };
  }

  async function active(): Promise<string[]> {
    const rows = await source.query(
      'SELECT "credential_id" FROM "passkey_credential" WHERE "revoked_at" IS NULL ORDER BY "credential_id"',
    );
    return rows.map((row: { credential_id: string }) => row.credential_id);
  }

  async function liveRevokeChallenges(): Promise<number> {
    const [row] = await source.query(`SELECT count(*)::int AS n FROM "passkey_challenge" WHERE "purpose" = 'revoke'`);
    return row.n;
  }

  function code(error: unknown): unknown {
    return error instanceof HttpException ? (error.getResponse() as { code?: unknown }).code : error;
  }

  it('refuses the last passkey without the confirmation, uses up the challenge and revokes it with it', async () => {
    await addPasskey('only');
    const refused = await ceremony('only');

    await expect(service.finishRevocation(ACCOUNT, refused)).rejects.toMatchObject({ status: 409 });
    expect(await active()).toEqual(['only']);
    expect(await liveRevokeChallenges()).toBe(0);
    // The used-up challenge does not take the same assertion again, also not with the confirmation.
    const again = await service.finishRevocation(ACCOUNT, { ...refused, confirmLast: true }).catch(code);
    expect(again).toBe('ChallengeInvalid');
    expect(await active()).toEqual(['only']);

    const confirmed = await ceremony('only', { confirmLast: true });
    await expect(service.finishRevocation(ACCOUNT, confirmed)).resolves.toEqual({ revokedAt: expect.any(String) });
    expect(await active()).toEqual([]);
    const [account] = await source.query('SELECT "session_valid_after" FROM "wallet_account" WHERE "id" = $1', [
      ACCOUNT,
    ]);
    expect(account.session_valid_after).not.toBeNull();
  });

  it('revokes the last passkey without the confirmation while the feature is off', async () => {
    await addPasskey('only');
    await expect(serviceOff.finishRevocation(ACCOUNT, await ceremony('only'))).resolves.toEqual({
      revokedAt: expect.any(String),
    });
    expect(await active()).toEqual([]);
    expect(await liveRevokeChallenges()).toBe(0);
  });

  it('revokes one of two passkeys without the confirmation and refuses the other one afterwards', async () => {
    await addPasskey('first');
    await addPasskey('second');

    await expect(service.finishRevocation(ACCOUNT, await ceremony('first'))).resolves.toEqual({
      revokedAt: expect.any(String),
    });
    expect(await active()).toEqual(['second']);
    const refused = await service.finishRevocation(ACCOUNT, await ceremony('second')).catch(code);
    expect(refused).toBe('LastCredential');
    expect(await active()).toEqual(['second']);
  });

  it('lets only one of two passkeys revoked at the same time go without the confirmation', async () => {
    await addPasskey('first');
    await addPasskey('second');
    const bodies = [await ceremony('first'), await ceremony('second')];
    // Each revocation waits after its count (when it deletes its challenge) until the other one got there too, or
    // 500 ms. Without the account lock both count the other passkey as active and both revoke; with it the second
    // one counts only after the first committed.
    const deleteChallenge = (service as any).deleteUsableChallenge.bind(service);
    let arrived = 0;
    let bothArrived: () => void = () => undefined;
    const barrier = new Promise<void>((resolve) => (bothArrived = resolve));
    (service as any).deleteUsableChallenge = async (...args: unknown[]) => {
      arrived += 1;
      if (arrived === 2) bothArrived();
      await Promise.race([barrier, new Promise((resolve) => setTimeout(resolve, 500))]);
      return deleteChallenge(...args);
    };

    let results: PromiseSettledResult<{ revokedAt: string }>[];
    try {
      results = await Promise.allSettled(bodies.map((body) => service.finishRevocation(ACCOUNT, body)));
    } finally {
      (service as any).deleteUsableChallenge = deleteChallenge;
    }

    expect(arrived).toBe(2);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    expect(refused.map((result) => code(result.reason))).toEqual(['LastCredential']);
    expect(await active()).toHaveLength(1);
    expect(await liveRevokeChallenges()).toBe(0);
  });
});
