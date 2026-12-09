import { DataSource } from 'typeorm';
import { walletError } from '../../src/common/wallet-error';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

/**
 * The hook of `register/finish` that charges the network budget, on Postgres: only a finish that creates an account
 * runs it, and its refusal rolls the account and the used challenge back (finding
 * `wallet-api:passkey-register:ipv4-network-budget-burned-by-failing-finishes`). Needs SYNC_TEST_DATABASE_URL (`npm run
 * test:sync`), a database the test wipes.
 */
describe('the network budget hook of register/finish on Postgres', () => {
  let source: DataSource;
  let service: PasskeyService;
  /** Resolves a waiting attestation check; set by a test that holds finishes until both have checked theirs. */
  let gate: Promise<void> | undefined;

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
      {
        // Every attestation is valid and names the credential id of the response.
        verifyRegistration: async ({ response }: { response: { id: string } }) => {
          await gate;
          return {
            verified: true,
            credentialId: response.id,
            publicKey: 'public-key',
            backupEligible: true,
            backedUp: false,
            transports: [],
          };
        },
      } as any,
      {} as any,
    );
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(() => {
    gate = undefined;
  });

  const client = { key: 'finish-client', networkKey: 'finish-network' };
  const challenge = async (): Promise<string> =>
    ((await (service as any).storeChallenge(`c-${Math.random()}`, 'register', null, client)) as { id: string }).id;
  const body = (challengeId: string, credentialId: string) => ({
    challengeId,
    response: { id: credentialId, response: {} },
  });
  const count = async (table: string): Promise<number> =>
    (await source.query(`SELECT count(*)::int AS "n" FROM "${table}"`))[0].n;

  it('charges nothing for a valid attestation of a credential that is already registered (409)', async () => {
    const charged: string[] = [];
    const hook = () => {
      charged.push('network');
    };
    await expect(service.finishRegistration(body(await challenge(), 'known'), hook)).resolves.toMatchObject({
      token: 'token',
    });
    expect(charged).toHaveLength(1);
    await expect(service.finishRegistration(body(await challenge(), 'known'), hook)).rejects.toMatchObject({
      status: 409,
      response: { code: 'PasskeyCredentialAlreadyRegistered' },
    });
    expect(charged).toHaveLength(1);
  });

  it('charges only the winner of two simultaneous finishes of one challenge', async () => {
    const charged: string[] = [];
    const id = await challenge();
    // Both finishes check their attestation before either of them uses the challenge.
    let open: () => void = () => undefined;
    gate = new Promise((resolve) => (open = resolve));
    const finishes = ['first', 'second'].map((credentialId) =>
      service.finishRegistration(body(id, credentialId), () => {
        charged.push(credentialId);
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    open();
    const outcomes = await Promise.allSettled(finishes);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    const lost = outcomes.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 400, response: { code: 'ChallengeInvalid' } });
    expect(charged).toHaveLength(1);
  });

  it('rolls the account and the used challenge back when the hook refuses, so the challenge stays usable', async () => {
    const id = await challenge();
    const accounts = await count('wallet_account');
    await expect(
      service.finishRegistration(body(id, 'refused'), () => {
        throw walletError(429, 'RegistrationRateLimited');
      }),
    ).rejects.toMatchObject({ status: 429, response: { code: 'RegistrationRateLimited' } });
    expect(await count('wallet_account')).toBe(accounts);
    expect(await source.query(`SELECT 1 FROM "passkey_credential" WHERE "credential_id" = 'refused'`)).toHaveLength(0);
    expect(await source.query(`SELECT "used_at" FROM "passkey_challenge" WHERE "id" = $1`, [id])).toEqual([
      { used_at: null },
    ]);
    // Once the budget allows it again, the same challenge creates the account.
    await expect(service.finishRegistration(body(id, 'refused'), () => undefined)).resolves.toMatchObject({
      token: 'token',
    });
    expect(await count('wallet_account')).toBe(accounts + 1);
  });

  it('stores the seed protection of the new account: prf by default, password when asked for', async () => {
    const protection = async (accountId: string) =>
      (await source.query(`SELECT "seed_protection" FROM "wallet_account" WHERE "id" = $1`, [accountId]))[0]
        .seed_protection;
    const prf = await service.finishRegistration(body(await challenge(), 'prf-passkey'));
    const explicit = await service.finishRegistration(body(await challenge(), 'prf-explicit'), undefined, 'prf');
    const password = await service.finishRegistration(body(await challenge(), 'no-prf-passkey'), undefined, 'password');
    expect(await protection(prf.accountId)).toBe('prf');
    expect(await protection(explicit.accountId)).toBe('prf');
    expect(await protection(password.accountId)).toBe('password');
    // The column takes nothing else.
    await expect(
      source.query(`UPDATE "wallet_account" SET "seed_protection" = 'pin' WHERE "id" = $1`, [prf.accountId]),
    ).rejects.toThrow(/CHK_wallet_account_seed_protection/);
  });
});
