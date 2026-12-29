import { DataSource } from 'typeorm';
import { WALLET_MIGRATIONS } from '../../src/database/migrations';
import { BitcoinPreparedPayment } from '../../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../../src/entities/wallet-account.entity';
import {
  CHALLENGE_TTL_SECONDS,
  MAX_LIVE_CHALLENGES_PER_CLIENT,
  MAX_LIVE_CHALLENGES_PER_NETWORK,
  PasskeyService,
} from '../../src/passkey/passkey.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

/**
 * The client and network limits of register and authenticate begins on Postgres count every begin of the challenge
 * lifetime, also once a finish used its challenge (finding
 * `wallet-api:passkey:authenticate-pool-kept-young-by-sustained-begin-finish-flood`). Needs SYNC_TEST_DATABASE_URL
 * (`npm run test:sync`), a database the test wipes.
 */
describe('passkey begins counted over the challenge lifetime on Postgres', () => {
  let source: DataSource;
  let service: PasskeyService;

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
      {} as any,
      source.getRepository(PasskeyChallenge),
      {} as any,
      {} as any,
      source,
      {} as any,
      {} as any,
    );
  }, 60_000);

  afterAll(async () => {
    await source?.destroy();
  });

  beforeEach(async () => {
    await source.query('DELETE FROM "passkey_challenge"');
    await source.query('DELETE FROM "passkey_ceremony_begin"');
  });

  const client = (name: string, network: string) => ({ key: `${name}-key`, networkKey: network });

  /** A begin of `purpose` as the route stores it; answers the stored challenge or the status of the refusal. */
  async function begin(purpose: 'register' | 'authenticate', keys: { key: string; networkKey: string }) {
    try {
      return (await (service as any).storeChallenge(`${keys.key}-${Math.random()}`, purpose, null, keys)) as {
        id: string;
      };
    } catch (error) {
      return { status: (error as { status?: number }).status };
    }
  }

  /** What a successful finish does with the challenge: it deletes it. */
  async function useAll(network: string) {
    const rows: { id: string }[] = await source.query(
      `SELECT "id" FROM "passkey_challenge" WHERE "client_network_key" = $1`,
      [network],
    );
    for (const row of rows) {
      await (service as any).consumeChallenge(row.id);
    }
  }

  it('keeps a client at its limit once a finish used every one of its challenges', async () => {
    const over = client('over', 'net-a');
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      await expect(begin(index % 2 === 0 ? 'authenticate' : 'register', over)).resolves.toHaveProperty('id');
    }
    await useAll('net-a');
    expect(await source.query(`SELECT 1 FROM "passkey_challenge"`)).toHaveLength(0);
    await expect(begin('authenticate', over)).resolves.toEqual({ status: 429 });
    await expect(begin('register', over)).resolves.toEqual({ status: 429 });
    // Another client of the same network is served.
    await expect(begin('authenticate', client('other', 'net-a'))).resolves.toHaveProperty('id');
  }, 60_000);

  it('keeps a network at its limit once a finish used every one of its challenges', async () => {
    const clients = MAX_LIVE_CHALLENGES_PER_NETWORK / MAX_LIVE_CHALLENGES_PER_CLIENT;
    for (let index = 0; index < clients; index += 1) {
      for (let count = 0; count < MAX_LIVE_CHALLENGES_PER_CLIENT; count += 1) {
        await expect(begin('authenticate', client(`n-${index}`, 'net-b'))).resolves.toHaveProperty('id');
      }
      await useAll('net-b');
    }
    await expect(begin('authenticate', client('fresh', 'net-b'))).resolves.toEqual({ status: 429 });
    await expect(begin('authenticate', client('fresh', 'net-c'))).resolves.toHaveProperty('id');
  }, 120_000);

  it('gives the budget back once the begins are older than the challenge lifetime, and deletes their records', async () => {
    const back = client('back', 'net-d');
    const before = Date.now();
    for (let index = 0; index < MAX_LIVE_CHALLENGES_PER_CLIENT; index += 1) {
      await begin('authenticate', back);
    }
    const after = Date.now();
    await expect(begin('authenticate', back)).resolves.toEqual({ status: 429 });
    const records: { expires_at: Date }[] = await source.query(
      `SELECT "expires_at" FROM "passkey_ceremony_begin" WHERE "client_key" = 'back-key'`,
    );
    expect(records).toHaveLength(MAX_LIVE_CHALLENGES_PER_CLIENT);
    // Each record counts as long as its challenge lives: it expires the lifetime after a moment within the begins,
    // however long they took (A38: no time window).
    for (const record of records) {
      expect(record.expires_at.getTime()).toBeGreaterThanOrEqual(before + CHALLENGE_TTL_SECONDS * 1000);
      expect(record.expires_at.getTime()).toBeLessThanOrEqual(after + CHALLENGE_TTL_SECONDS * 1000);
    }
    // The lifetime passes for the begins and their challenges.
    for (const table of ['passkey_challenge', 'passkey_ceremony_begin']) {
      await source.query(`UPDATE "${table}" SET "expires_at" = now() - interval '1 second'`);
    }
    await expect(begin('authenticate', back)).resolves.toHaveProperty('id');
    expect(await source.query(`SELECT "client_key" FROM "passkey_ceremony_begin"`)).toEqual([
      { client_key: 'back-key' },
    ]);
  }, 60_000);

  it('records nothing for a begin without a public client address', async () => {
    await expect((service as any).storeChallenge('anonymous', 'authenticate', null, null)).resolves.toHaveProperty(
      'id',
    );
    expect(await source.query(`SELECT 1 FROM "passkey_ceremony_begin"`)).toHaveLength(0);
  });

  it('carries the live ceremonies of known clients over when it is migrated', async () => {
    const migrations = new DataSource({ type: 'postgres', url: testDatabaseUrl(), migrations: WALLET_MIGRATIONS });
    await migrations.initialize();
    try {
      // Back to the state before the migration: it and every later one are undone.
      while (
        (await migrations.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'PasskeyCeremonyBegin%'`)).length > 0
      ) {
        await migrations.undoLastMigration();
      }
      expect(await migrations.query(`SELECT to_regclass('passkey_ceremony_begin') AS t`)).toEqual([{ t: null }]);
      // Challenges begun before the deploy: a live one of a known client, one without a client, an expired one and a
      // revocation.
      await migrations.query(
        `INSERT INTO "passkey_challenge" ("challenge", "purpose", "expires_at", "client_key", "client_network_key")
         VALUES ('live', 'authenticate', now() + interval '200 seconds', 'k1', 'n1'),
                ('anonymous', 'register', now() + interval '200 seconds', NULL, NULL),
                ('expired', 'register', now() - interval '1 second', 'k2', 'n2'),
                ('revoke', 'revoke', now() + interval '200 seconds', 'k3', 'n3')`,
      );
      await migrations.runMigrations();
      expect(await migrations.query(`SELECT "client_key", "client_network_key" FROM "passkey_ceremony_begin"`)).toEqual(
        [{ client_key: 'k1', client_network_key: 'n1' }],
      );
      // The client of the carried-over challenge holds one begin of its 20.
      await migrations.query(
        `INSERT INTO "passkey_ceremony_begin" ("client_key", "expires_at")
         SELECT 'k1', now() + interval '200 seconds' FROM generate_series(2, $1)`,
        [MAX_LIVE_CHALLENGES_PER_CLIENT],
      );
      await expect(begin('authenticate', { key: 'k1', networkKey: 'n9' })).resolves.toEqual({ status: 429 });
    } finally {
      await migrations.destroy();
    }
  });
});
