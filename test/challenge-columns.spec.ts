import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource, EntityMetadata } from 'typeorm';
import { WALLET_MIGRATIONS } from '../src/database/migrations';
import { PasskeyChallengeSessionKey1798356420000 } from '../src/migrations/1798356420000-PasskeyChallengeSessionKey';
import { BitcoinPreparedPayment } from '../src/entities/bitcoin-prepared-payment.entity';
import { PasskeyAddress } from '../src/entities/passkey-address.entity';
import { PasskeyChallenge } from '../src/entities/passkey-challenge.entity';
import { PasskeyCredential } from '../src/entities/passkey-credential.entity';
import { PasskeyDiagnostic } from '../src/entities/passkey-diagnostic.entity';
import { WalletAccount } from '../src/entities/wallet-account.entity';

const root = join(__dirname, '..');

/**
 * The challenge queries of PasskeyService write raw column names (`challenge.client_key`, ...). There is no database in
 * the test run, so this checks that every such name is a column of the entity, that the migration creates the new
 * columns and indexes, and that the entity declares the same indexes.
 */
describe('passkey_challenge columns used by the queries', () => {
  let challenge: EntityMetadata;

  beforeAll(async () => {
    const dataSource = new DataSource({
      type: 'postgres',
      entities: [
        WalletAccount,
        PasskeyCredential,
        PasskeyChallenge,
        PasskeyAddress,
        PasskeyDiagnostic,
        BitcoinPreparedPayment,
      ],
    });
    // Builds the entity metadata without connecting.
    await (dataSource as unknown as { buildMetadatas(): Promise<void> }).buildMetadatas();
    challenge = dataSource.getMetadata(PasskeyChallenge);
  });

  it('knows every column the service queries name', () => {
    const source = readFileSync(join(root, 'src/passkey/passkey.service.ts'), 'utf8');
    const used = new Set([...source.matchAll(/challenge\.([a-z_]+)\s*[=<>]/g)].map((match) => match[1]));
    expect([...used].sort()).toEqual([
      'client_key',
      'client_network_key',
      'expires_at',
      'purpose',
      'session_key',
      'wallet_account_id',
    ]);
    for (const column of used) {
      expect(challenge.findColumnWithDatabaseName(column)).toBeDefined();
    }
    const swept = [...source.matchAll(/'(expires_at|used_at|id) /g)].map((match) => match[1]);
    for (const column of swept) {
      expect(challenge.findColumnWithDatabaseName(column)).toBeDefined();
    }
  });

  it('creates the new columns and indexes in the migration as the entity declares them', () => {
    const migration = readFileSync(join(root, 'src/migrations/1796000000000-PasskeyChallengeClientKey.ts'), 'utf8');
    expect(migration).toContain('ADD COLUMN "client_key" text NULL');
    expect(migration).toContain('ADD COLUMN "client_network_key" text NULL');
    const indices = challenge.indices.map((index) => ({
      name: index.name,
      columns: index.columns.map((column) => column.databaseName),
    }));
    for (const expected of [
      { name: 'IDX_passkey_challenge_client_key', columns: ['client_key', 'expires_at'] },
      { name: 'IDX_passkey_challenge_client_network_key', columns: ['client_network_key', 'expires_at'] },
    ]) {
      expect(indices).toContainEqual(expected);
      // The statement may be split over string literals; join them first.
      const statements = migration.replace(/['`]\s*\+\s*['`]/g, '');
      expect(statements).toContain(
        `CREATE INDEX "${expected.name}" ON "passkey_challenge" (${expected.columns.map((c) => `"${c}"`).join(', ')})`,
      );
      expect(migration).toContain(`DROP INDEX IF EXISTS "${expected.name}"`);
    }
  });

  it('adds the session of a revocation in its own migration, listed after the earlier ones', () => {
    const migration = readFileSync(join(root, 'src/migrations/1798356420000-PasskeyChallengeSessionKey.ts'), 'utf8');
    expect(migration).toContain('ALTER TABLE "passkey_challenge" ADD COLUMN "session_key" text NULL');
    expect(migration).toContain('ALTER TABLE "passkey_challenge" DROP COLUMN IF EXISTS "session_key"');
    expect(challenge.findColumnWithDatabaseName('session_key')?.isNullable).toBe(true);
    // The full-pool queries group by this expression; the entity names the index and leaves it to the migration.
    expect(migration.replace(/['`]\s*\+\s*['`]/g, '')).toContain(
      'CREATE INDEX "IDX_passkey_challenge_pool" ON "passkey_challenge" ' +
        '("purpose", (COALESCE("client_network_key", "client_key")), "expires_at")',
    );
    expect(migration).toContain('DROP INDEX IF EXISTS "IDX_passkey_challenge_pool"');
    expect(challenge.indices.find((index) => index.name === 'IDX_passkey_challenge_pool')?.synchronize).toBe(false);
    // Listed once, and the list runs in timestamp order: every earlier migration before it, every later one after it.
    expect(WALLET_MIGRATIONS.filter((migration) => migration === PasskeyChallengeSessionKey1798356420000)).toHaveLength(
      1,
    );
    const stamps = WALLET_MIGRATIONS.map((migration) => Number(/(\d{13})$/.exec(migration.name)?.[1]));
    expect(stamps.every((stamp) => Number.isInteger(stamp))).toBe(true);
    expect(stamps).toEqual([...stamps].sort((a, b) => a - b));
  });
});
