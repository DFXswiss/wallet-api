import { DataSource, EntityManager } from 'typeorm';
import { walletError } from '../../src/common/wallet-error';
import { featuresWith } from '../wallet-features.fixtures';
import { PasskeyService } from '../../src/passkey/passkey.service';
import { API_ROLE } from '../../src/database/database-roles';
import { parsePayload, parseSlot, ALL_SLOT_KINDS } from '../../src/encrypted-secret/encrypted-secret.format';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { ImportedSeedService } from '../../src/encrypted-secret/imported-seed.service';
import { MAX_PASSWORD_CHANGE_SLOTS, WalletSeedService } from '../../src/encrypted-secret/wallet-seed.service';
import { PasswordWallet1798810000000 } from '../../src/migrations/1798810000000-PasswordWallet';
import { WalletManagement1799010000000 } from '../../src/migrations/1799010000000-WalletManagement';
import { DeviceAccounts1799470000000 } from '../../src/migrations/1799470000000-DeviceAccounts';
import { KeySets1799581200000 } from '../../src/migrations/1799581200000-KeySets';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { b64, failure, kdf, passphraseSlot, payload, slot, uuid } from './fixtures';

const PASSWORD = '00000000-0000-4000-8000-0000000000e5';
const OTHER_PASSWORD = '00000000-0000-4000-8000-0000000000e6';
const PRF = '00000000-0000-4000-8000-0000000000e7';
const UNKNOWN = '00000000-0000-4000-8000-0000000000e8';
const LOGIN = 'wallet_api_password_test';

async function apiSource(): Promise<DataSource> {
  const url = new URL(testDatabaseUrl());
  url.username = LOGIN;
  url.password = 'password-test';
  const source = new DataSource({ type: 'postgres', url: url.toString() });
  await source.initialize();
  return source;
}

/**
 * The wallet seed of a password account and the passphrase slots of imported seeds (feature `passwordWallet`; README,
 * "Password wallet") on Postgres, as the login of the service with only the grants of `wallet_api`. Needs
 * SYNC_TEST_DATABASE_URL (`npm run test:sync`), a database the test wipes.
 */
describe('the password wallet in the database', () => {
  let owner: DataSource;
  let api: DataSource;
  let seeds: WalletSeedService;
  let imports: ImportedSeedService;
  let credential: string;
  /** The step-up checks the service asked for: account, session key, challenge id. */
  const stepUps: unknown[][] = [];

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN
        CREATE ROLE "${LOGIN}" LOGIN PASSWORD 'password-test' NOSUPERUSER;
      END IF;
    END $$`);
    await owner.query(`GRANT "${API_ROLE}" TO "${LOGIN}"`);
    await owner.query(`GRANT CONNECT ON DATABASE "${new URL(testDatabaseUrl()).pathname.slice(1)}" TO "${LOGIN}"`);
    api = await apiSource();
    // The passkey step-up is tested on its own (test/passkey/step-up.db-spec.ts); here it passes `ok` only.
    const passkeys = {
      beginStepUp: async (account: string, sessionKey: string, _client: unknown, origin?: string) => ({
        options: {},
        challengeId: `begin:${account}:${sessionKey}:${origin}`,
      }),
      verifyStepUp: async (account: string, sessionKey: string, stepUp: { challengeId?: unknown }) => {
        stepUps.push([account, sessionKey, stepUp.challengeId]);
        if (stepUp.challengeId !== 'ok') {
          throw walletError(400, 'ChallengeInvalid');
        }
      },
    } as unknown as PasskeyService;
    seeds = new WalletSeedService(new EncryptedSecretStore(api), passkeys);
    imports = new ImportedSeedService(new EncryptedSecretStore(api), featuresWith({ passwordWallet: true }));
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    stepUps.length = 0;
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(
      `INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'password'), ($2, 'password'), ($3, 'prf')`,
      [PASSWORD, OTHER_PASSWORD, PRF],
    );
    const [row] = await owner.query(
      `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
       VALUES ($1, 'Y3JlZGVudGlhbA', 'pk', 'handle') RETURNING "id"`,
      [PASSWORD],
    );
    credential = row.id;
  });

  /** A password change of `entries` with the step-up `challengeId` (the stub passes `ok` only). */
  const change = (account: string, entries: unknown, challengeId = 'ok') =>
    seeds.changePassword(account, 'session-key', { slots: entries, challengeId, response: {} });
  /** The entry of the wallet seed `d1` with its new slot. */
  const seedEntry = (slotBody: unknown, secretId = uuid('d', 1)) => [{ secretId, slot: slotBody }];

  const body = (n: number, overrides: Record<string, unknown> = {}) => ({
    id: uuid('d', n),
    payload: payload({ ciphertext: b64(48, n) }),
    slots: [passphraseSlot({ id: uuid('e', n) })],
    ...overrides,
  });

  describe('GET /v1/wallet/seed', () => {
    it('answers the seed protection and no seed before one is stored', async () => {
      expect(await seeds.get(PRF)).toEqual({ seedProtection: 'prf', walletSeed: null });
      expect(await seeds.get(PASSWORD)).toEqual({ seedProtection: 'password', walletSeed: null });
      expect(await failure(seeds.get(UNKNOWN))).toBe('401 SessionInvalid');
    });

    it('answers the stored seed to its own account only', async () => {
      const stored = await seeds.create(PASSWORD, body(1));
      expect(stored).toMatchObject({
        id: uuid('d', 1),
        payload: { v: 1, alg: 'A256GCM', nonce: b64(12), ciphertext: b64(48, 1) },
        slots: [
          {
            v: 1,
            id: uuid('e', 1),
            kind: 'passphrase',
            credentialId: null,
            kdf: kdf(),
            nonce: b64(12, 4),
            wrappedKey: b64(48, 5),
          },
        ],
      });
      expect(await seeds.get(PASSWORD)).toEqual({ seedProtection: 'password', walletSeed: stored });
      // The key derivation comes back in its canonical field order, byte for byte (the device binds it into the
      // associated data); jsonb alone would reorder the keys.
      const canonical = JSON.stringify(kdf());
      expect(JSON.stringify(stored.slots[0].kdf)).toBe(canonical);
      expect(JSON.stringify((await seeds.get(PASSWORD)).walletSeed?.slots[0].kdf)).toBe(canonical);
      expect(await seeds.get(OTHER_PASSWORD)).toEqual({ seedProtection: 'password', walletSeed: null });
      // Neither an imported seed of the account nor anything another account sees.
      expect(await imports.list(PASSWORD)).toEqual({ items: [] });
      expect(await failure(imports.remove(PASSWORD, uuid('d', 1)))).toBe('404 ImportedSeedNotFound');
      expect(await failure(imports.remove(OTHER_PASSWORD, uuid('d', 1)))).toBe('404 ImportedSeedNotFound');
      const [row] = await owner.query(`SELECT "purpose", "wallet_account_id" FROM "encrypted_secret"`);
      expect(row).toEqual({ purpose: 'wallet-seed', wallet_account_id: PASSWORD });
    });
  });

  describe('POST /v1/wallet/seed', () => {
    it('stores one seed per account and never replaces it', async () => {
      await seeds.create(PASSWORD, body(1));
      expect(await failure(seeds.create(PASSWORD, body(2)))).toBe('409 WalletSeedExists');
      const results = await Promise.allSettled([
        seeds.create(OTHER_PASSWORD, body(3)),
        seeds.create(OTHER_PASSWORD, body(4)),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
      const rows = await owner.query(`SELECT "id", "ciphertext" FROM "encrypted_secret" ORDER BY "id"`);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({ id: uuid('d', 1), ciphertext: Buffer.alloc(48, 1) });
    });

    it('stores a seed only for a password account', async () => {
      expect(await failure(seeds.create(PRF, body(1)))).toBe('409 SeedProtectionMismatch');
      expect(await failure(seeds.create(UNKNOWN, body(2)))).toBe('409 SeedProtectionMismatch');
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret"`)).toEqual([]);
    });

    it.each([
      ['no slot', { slots: [] }, '400 EncryptedSecretInvalid'],
      [
        'two slots',
        { slots: [passphraseSlot({ id: uuid('e', 8) }), slot({ id: uuid('e', 9) })] },
        '400 EncryptedSecretInvalid',
      ],
      ['a passkey slot', { slots: [slot({ id: uuid('e', 9) })] }, '400 EncryptedSecretInvalid'],
      ['weak parameters', { slots: [passphraseSlot({ kdf: kdf({ iterations: 1 }) })] }, '400 KdfParametersTooWeak'],
      [
        'more than 256 MiB of memory',
        { slots: [passphraseSlot({ kdf: kdf({ memoryKiB: 262145 }) })] },
        '400 EncryptedSecretInvalid',
      ],
      ['a bad payload', { payload: payload({ v: 2 }) }, '400 EncryptedSecretInvalid'],
      ['a bad id', { id: 'x' }, '400 EncryptedSecretInvalid'],
    ])('refuses %s and stores nothing', async (_name, overrides, answer) => {
      expect(await failure(seeds.create(PASSWORD, body(1, overrides)))).toBe(answer);
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret"`)).toEqual([]);
    });

    it('refuses an id that exists anywhere', async () => {
      await seeds.create(OTHER_PASSWORD, body(1));
      expect(await failure(seeds.create(PASSWORD, body(1, { slots: [passphraseSlot({ id: uuid('e', 7) })] })))).toBe(
        '409 EncryptedSecretIdTaken',
      );
      expect(await failure(seeds.create(PASSWORD, body(2, { slots: [passphraseSlot({ id: uuid('e', 1) })] })))).toBe(
        '409 EncryptedSecretIdTaken',
      );
    });
  });

  describe('POST /v1/wallet/seed/password', () => {
    it('replaces the passphrase slot and keeps the payload', async () => {
      const stored = await seeds.create(PASSWORD, body(1));
      await seeds.create(OTHER_PASSWORD, body(2));
      const next = passphraseSlot({
        id: uuid('f', 1),
        kdf: kdf({ memoryKiB: 131072, iterations: 4, salt: b64(32, 8) }),
        wrappedKey: b64(48, 9),
      });
      const { slots } = await change(PASSWORD, seedEntry(next));
      expect(stepUps).toEqual([[PASSWORD, 'session-key', 'ok']]);
      expect(slots).toHaveLength(1);
      expect(slots[0].secretId).toBe(uuid('d', 1));
      expect(slots[0].slot).toMatchObject({ id: uuid('f', 1), kind: 'passphrase', credentialId: null, kdf: next.kdf });
      const { walletSeed } = await seeds.get(PASSWORD);
      expect(walletSeed?.payload).toEqual(stored.payload);
      expect(walletSeed?.slots).toEqual([slots[0].slot]);
      expect(walletSeed!.updatedAt >= stored.updatedAt).toBe(true);
      // The other account's seed is untouched.
      expect((await seeds.get(OTHER_PASSWORD)).walletSeed?.slots.map((entry) => entry.id)).toEqual([uuid('e', 2)]);
    });

    it('still answers a slot stored under the former 1 GiB ceiling, and a password change moves it below 256 MiB', async () => {
      await seeds.create(PASSWORD, body(1));
      // A slot stored while the ceiling was 1 GiB: the routes never check a stored slot again.
      const former = kdf({ memoryKiB: 1048576 });
      await owner.query(`UPDATE "encrypted_secret_slot" SET "kdf" = $1::jsonb WHERE "id" = $2`, [
        JSON.stringify(former),
        uuid('e', 1),
      ]);
      const { walletSeed } = await seeds.get(PASSWORD);
      expect(JSON.stringify(walletSeed?.slots[0].kdf)).toBe(JSON.stringify(former));
      // The same parameters are refused for a new slot.
      expect(await failure(change(PASSWORD, seedEntry(passphraseSlot({ id: uuid('f', 6), kdf: former }))))).toBe(
        '400 EncryptedSecretInvalid',
      );
      // A further secret under the stored parameters is refused until the password change.
      const importUnder = (parameters: Record<string, unknown>, n: number) =>
        imports.create(PASSWORD, {
          id: uuid('a', n),
          payload: payload(),
          slots: [passphraseSlot({ id: uuid('b', n), kdf: parameters })],
        });
      expect(await failure(importUnder(former, 41))).toBe('400 EncryptedSecretInvalid');
      const { slots } = await change(PASSWORD, seedEntry(passphraseSlot({ id: uuid('f', 7) })));
      expect(slots[0].slot).toMatchObject({ id: uuid('f', 7), kdf: kdf() });
      await expect(importUnder(kdf(), 42)).resolves.toMatchObject({ id: uuid('a', 42) });
    });

    it('re-wraps the wallet seed and every import with a passphrase slot together, or nothing', async () => {
      await seeds.create(PASSWORD, body(1));
      // An import with a passkey slot and a passphrase slot, and one with a passkey slot only.
      await imports.create(PASSWORD, {
        id: uuid('a', 1),
        payload: payload(),
        slots: [slot({ id: uuid('b', 1) }), passphraseSlot({ id: uuid('b', 2) })],
      });
      await imports.create(PASSWORD, { id: uuid('a', 3), payload: payload(), slots: [slot({ id: uuid('b', 3) })] });
      await seeds.create(OTHER_PASSWORD, body(2));
      const seedSlot = passphraseSlot({ id: uuid('f', 1), kdf: kdf({ salt: b64(16, 21) }) });
      const importSlot = passphraseSlot({ id: uuid('f', 2), kdf: kdf({ salt: b64(16, 22) }) });
      const slotIds = async () =>
        (await owner.query(`SELECT "id" FROM "encrypted_secret_slot" WHERE "kind" = 'passphrase' ORDER BY "id"`)).map(
          (row: { id: string }) => row.id,
        );
      const before = await slotIds();
      // The wallet seed alone would leave the import under the old password.
      for (const entries of [
        seedEntry(seedSlot),
        [...seedEntry(seedSlot), { secretId: uuid('a', 3), slot: importSlot }],
        [
          ...seedEntry(seedSlot),
          { secretId: uuid('a', 1), slot: importSlot },
          { secretId: uuid('d', 2), slot: passphraseSlot({ id: uuid('f', 3) }) },
        ],
        [{ secretId: uuid('a', 1), slot: importSlot }],
      ]) {
        expect(await failure(change(PASSWORD, entries))).toBe('409 PassphraseSlotsMismatch');
      }
      expect(await slotIds()).toEqual(before);
      const { slots } = await change(PASSWORD, [{ secretId: uuid('a', 1), slot: importSlot }, ...seedEntry(seedSlot)]);
      expect(slots.map((entry) => [entry.secretId, entry.slot.id])).toEqual([
        [uuid('a', 1), uuid('f', 2)],
        [uuid('d', 1), uuid('f', 1)],
      ]);
      // The import keeps its passkey slot; only the passphrase slots changed.
      const [first] = (await imports.list(PASSWORD)).items;
      expect(first.slots.map((entry) => entry.id).sort()).toEqual([uuid('b', 1), uuid('f', 2)]);
      expect((await seeds.get(PASSWORD)).walletSeed?.slots.map((entry) => entry.id)).toEqual([uuid('f', 1)]);
      expect((await seeds.get(OTHER_PASSWORD)).walletSeed?.slots.map((entry) => entry.id)).toEqual([uuid('e', 2)]);
    });

    it('refuses an account without passphrase slots, and malformed, weak, duplicate or taken slots', async () => {
      expect(await failure(change(PASSWORD, seedEntry(passphraseSlot())))).toBe('409 PassphraseSlotsMismatch');
      expect(await failure(change(PRF, seedEntry(passphraseSlot())))).toBe('409 PassphraseSlotsMismatch');
      await seeds.create(PASSWORD, body(1));
      const many = Array.from({ length: MAX_PASSWORD_CHANGE_SLOTS + 1 }, (_, n) => ({
        secretId: uuid('9', n),
        slot: passphraseSlot({ id: uuid('8', n) }),
      }));
      for (const [entries, answer] of [
        [seedEntry(slot({ id: uuid('f', 2) })), '400 EncryptedSecretInvalid'],
        [seedEntry(passphraseSlot({ kdf: kdf({ memoryKiB: 1024 }) })), '400 KdfParametersTooWeak'],
        [seedEntry(passphraseSlot(), 'x'), '400 EncryptedSecretInvalid'],
        [[null], '400 EncryptedSecretInvalid'],
        [[], '400 EncryptedSecretInvalid'],
        ['x', '400 EncryptedSecretInvalid'],
        [many, '400 EncryptedSecretInvalid'],
        [
          [...seedEntry(passphraseSlot()), ...seedEntry(passphraseSlot({ id: uuid('f', 5) }))],
          '400 EncryptedSecretInvalid',
        ],
        [[...seedEntry(passphraseSlot()), ...seedEntry(passphraseSlot(), uuid('a', 1))], '400 EncryptedSecretInvalid'],
        [seedEntry(passphraseSlot({ id: uuid('e', 1) })), '409 EncryptedSecretIdTaken'],
      ] as const) {
        expect(await failure(change(PASSWORD, entries))).toBe(answer);
      }
      expect((await seeds.get(PASSWORD)).walletSeed?.slots.map((entry) => entry.id)).toEqual([uuid('e', 1)]);
    });

    it('needs the step-up assertion, and checks the new slots before it uses the assertion up', async () => {
      await seeds.create(PASSWORD, body(1));
      stepUps.length = 0;
      // A session token alone changes nothing.
      expect(await failure(change(PASSWORD, seedEntry(passphraseSlot({ id: uuid('f', 4) })), 'missing'))).toBe(
        '400 ChallengeInvalid',
      );
      // A malformed slot, or no body at all, is refused before the assertion is looked at.
      expect(await failure(change(PASSWORD, seedEntry(passphraseSlot({ kdf: kdf({ iterations: 2 }) }))))).toBe(
        '400 KdfParametersTooWeak',
      );
      expect(await failure(seeds.changePassword(PASSWORD, 'session-key', undefined))).toBe(
        '400 EncryptedSecretInvalid',
      );
      expect(await failure(seeds.changePassword(PASSWORD, 'session-key', null))).toBe('400 EncryptedSecretInvalid');
      expect(stepUps).toEqual([[PASSWORD, 'session-key', 'missing']]);
      expect((await seeds.get(PASSWORD)).walletSeed?.slots.map((entry) => entry.id)).toEqual([uuid('e', 1)]);
      // The begin is the passkey step-up of the account and session.
      expect(await seeds.beginPasswordChange(PASSWORD, 'session-key', null, 'https://wallet.example')).toEqual({
        options: {},
        challengeId: `begin:${PASSWORD}:session-key:https://wallet.example`,
      });
    });

    it('answers a slot id stored between the check and the insert as taken, and passes other errors on', async () => {
      await seeds.create(PASSWORD, body(1));
      await seeds.create(OTHER_PASSWORD, body(2));
      // A store whose id check sees nothing, as when another account's request commits right after it.
      const blind = new EncryptedSecretStore({
        transaction: (run: (manager: EntityManager) => Promise<unknown>) =>
          api.transaction((manager) =>
            run(
              new Proxy(manager, {
                get: (target, property) =>
                  property === 'query'
                    ? (sql: string, parameters: unknown[]) =>
                        sql.includes('SELECT 1 FROM "encrypted_secret_slot"') ? [] : target.query(sql, parameters)
                    : Reflect.get(target, property),
              }),
            ),
          ),
      } as unknown as DataSource);
      const taken = parseSlot(passphraseSlot({ id: uuid('e', 2) }), ALL_SLOT_KINDS);
      expect(await blind.replacePassphraseSlots(PASSWORD, [{ secretId: uuid('d', 1), slot: taken }])).toBe('id-taken');
      // A slot the table refuses (a passphrase slot without its key derivation) is no refusal of the store.
      const broken = { ...parseSlot(passphraseSlot({ id: uuid('f', 3) }), ALL_SLOT_KINDS), kdf: null };
      await expect(
        new EncryptedSecretStore(api).replacePassphraseSlots(PASSWORD, [{ secretId: uuid('d', 1), slot: broken }]),
      ).rejects.toThrow(/CHK_encrypted_secret_slot_kdf/);
      expect((await seeds.get(PASSWORD)).walletSeed?.slots.map((entry) => entry.id)).toEqual([uuid('e', 1)]);
    });
  });

  describe('passphrase slots of imported seeds', () => {
    it('stores an import with a passphrase slot, at most one, and keeps it when the passkey is revoked', async () => {
      const imported = await imports.create(PASSWORD, {
        id: uuid('a', 1),
        payload: payload(),
        slots: [slot({ id: uuid('b', 1) }), passphraseSlot({ id: uuid('b', 2) })],
      });
      expect(imported.slots.map((entry) => [entry.kind, entry.credentialId])).toEqual([
        ['passkey-prf', 'Y3JlZGVudGlhbA'],
        ['passphrase', null],
      ]);
      expect(await failure(imports.addSlot(PASSWORD, uuid('a', 1), passphraseSlot({ id: uuid('b', 3) })))).toBe(
        '409 SlotExists',
      );
      // A user without a PRF passkey imports with the passphrase slot alone.
      await imports.create(OTHER_PASSWORD, {
        id: uuid('a', 2),
        payload: payload(),
        slots: [passphraseSlot({ id: uuid('b', 4) })],
      });
      await api.transaction((manager) => EncryptedSecretStore.removeSlotsOfCredential(manager, credential));
      const [after] = (await imports.list(PASSWORD)).items;
      expect(after.slots.map((entry) => entry.kind)).toEqual(['passphrase']);
      expect(await failure(imports.removeSlot(PASSWORD, uuid('a', 1), uuid('b', 2)))).toBe('409 LastSlot');
      await imports.addSlot(PASSWORD, uuid('a', 1), slot({ id: uuid('b', 5) }));
      await imports.removeSlot(PASSWORD, uuid('a', 1), uuid('b', 2));
      expect((await imports.list(PASSWORD)).items[0].slots.map((entry) => entry.kind)).toEqual(['passkey-prf']);
      await imports.addSlot(PASSWORD, uuid('a', 1), passphraseSlot({ id: uuid('b', 6) }));
    });
  });

  describe('the table', () => {
    it('enforces the slot kinds, one wallet seed and one passphrase slot', async () => {
      await seeds.create(PASSWORD, body(1));
      const insertSlot = (id: string, kind: string, credentialId: string | null, kdfValue: unknown) =>
        owner.query(
          `INSERT INTO "encrypted_secret_slot" ("id", "encrypted_secret_id", "kind", "credential_id", "kdf", "nonce",
             "wrapped_key") VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
          [id, uuid('d', 1), kind, credentialId, JSON.stringify(kdfValue), Buffer.alloc(12), Buffer.alloc(48)],
        );
      await expect(insertSlot(uuid('c', 1), 'passphrase', null, kdf())).rejects.toThrow(
        /UQ_encrypted_secret_slot_passphrase/,
      );
      await expect(insertSlot(uuid('c', 2), 'passphrase', credential, kdf())).rejects.toThrow(
        /CHK_encrypted_secret_slot_kdf/,
      );
      await expect(insertSlot(uuid('c', 3), 'passphrase', null, null)).rejects.toThrow(/CHK_encrypted_secret_slot_kdf/);
      await expect(insertSlot(uuid('c', 4), 'passphrase', null, 'argon2id')).rejects.toThrow(
        /CHK_encrypted_secret_slot_kdf/,
      );
      await expect(insertSlot(uuid('c', 5), 'passkey-prf', credential, kdf())).rejects.toThrow(
        /CHK_encrypted_secret_slot_kdf/,
      );
      await expect(
        owner.query(
          `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
             "ciphertext") VALUES ($1, $2, 'wallet-seed', 1, 'A256GCM', $3, $4)`,
          [uuid('d', 9), PASSWORD, Buffer.alloc(12), Buffer.alloc(32)],
        ),
      ).rejects.toThrow(/UQ_encrypted_secret_wallet_seed/);
      await expect(
        owner.query(
          `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
             "ciphertext") VALUES ($1, $2, 'other', 1, 'A256GCM', $3, $4)`,
          [uuid('d', 8), PASSWORD, Buffer.alloc(12), Buffer.alloc(32)],
        ),
      ).rejects.toThrow(/CHK_encrypted_secret_purpose/);
      // The parsed payload helper still checks the envelope.
      expect(parsePayload(payload())).toEqual({ nonce: Buffer.alloc(12, 1), ciphertext: Buffer.alloc(64, 1) });
    });

    it('refuses to migrate down while a password wallet exists, and migrates down and up without one', async () => {
      const migration = new PasswordWallet1798810000000();
      const runner = owner.createQueryRunner();
      try {
        await expect(migration.down(runner)).rejects.toThrow(/rollback is refused/);
        expect(await owner.query(`SELECT "seed_protection" FROM "wallet_account" WHERE "id" = $1`, [PASSWORD])).toEqual(
          [{ seed_protection: 'password' }],
        );
        await owner.query(`TRUNCATE "wallet_account" CASCADE`);
        // Each of the other two conditions refuses on its own, without a password account: an import of a prf account
        // held by a passphrase slot, and a wallet seed row.
        const secret = (id: string, purpose: string) =>
          owner.query(
            `INSERT INTO "encrypted_secret" ("id", "wallet_account_id", "purpose", "format_version", "alg", "nonce",
               "ciphertext") VALUES ($1, $2, $3, 1, 'A256GCM', $4, $5)`,
            [id, PRF, purpose, Buffer.alloc(12), Buffer.alloc(32)],
          );
        await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [PRF]);
        await secret(uuid('e', 1), 'imported-seed');
        await owner.query(
          `INSERT INTO "encrypted_secret_slot" ("id", "encrypted_secret_id", "kind", "credential_id", "kdf", "nonce",
             "wrapped_key") VALUES ($1, $2, 'passphrase', NULL, $3::jsonb, $4, $5)`,
          [uuid('e', 2), uuid('e', 1), JSON.stringify(kdf()), Buffer.alloc(12), Buffer.alloc(48)],
        );
        await expect(migration.down(runner)).rejects.toThrow(/rollback is refused/);
        await owner.query(`DELETE FROM "encrypted_secret" WHERE "id" = $1`, [uuid('e', 1)]);
        await secret(uuid('e', 3), 'wallet-seed');
        await expect(migration.down(runner)).rejects.toThrow(/rollback is refused/);
        // Neither refusal dropped anything.
        const kdfCheck = `SELECT 1 FROM pg_constraint WHERE "conname" = 'CHK_encrypted_secret_slot_kdf'`;
        expect(await owner.query(kdfCheck)).toHaveLength(1);
        await owner.query(`TRUNCATE "wallet_account" CASCADE`);
        await migration.down(runner);
        expect(
          await owner.query(
            `SELECT 1 FROM information_schema.columns WHERE table_name = 'wallet_account' AND column_name = 'seed_protection'`,
          ),
        ).toEqual([]);
        await migration.up(runner);
      } finally {
        await runner.release();
      }
      await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [PRF]);
      expect(await seeds.get(PRF)).toEqual({ seedProtection: 'prf', walletSeed: null });
    });

    it('keeps the purpose of the WalletManagement migration, whichever of the two runs first', async () => {
      const migration = new PasswordWallet1798810000000();
      const runner = owner.createQueryRunner();
      const purposeChecks = () =>
        owner.query(
          `SELECT "conname" AS "name", pg_get_constraintdef("oid") AS "definition" FROM pg_constraint
            WHERE "conrelid" = '"encrypted_secret"'::regclass AND "contype" = 'c' AND "conname" LIKE '%purpose%'`,
        );
      const check = (name: string, purposes: string[]) => [
        {
          name,
          definition:
            purposes.length === 1
              ? `CHECK ((purpose = '${purposes[0]}'::text))`
              : `CHECK ((purpose = ANY (ARRAY[${purposes.map((purpose) => `'${purpose}'::text`).join(', ')}])))`,
        },
      ];
      // The real `WalletManagement` (1799010000000), which runs after this one: it reads the one purpose check there is,
      // under either name, and adds (`up`) or removes (`down`) only `private-key`.
      const walletManagement = (step: 'up' | 'down') => new WalletManagement1799010000000()[step](runner);
      try {
        await owner.query(`TRUNCATE "wallet_account" CASCADE`);
        // The device accounts build on the wallets and the key sets on both: they go first and come back last.
        await new KeySets1799581200000().down(runner);
        await new DeviceAccounts1799470000000().down(runner);
        await walletManagement('down');
        await migration.down(runner);
        expect(await purposeChecks()).toEqual(check('encrypted_secret_purpose_check', ['imported-seed']));

        // WalletManagement first, then this migration; rolled back in the reverse order.
        await walletManagement('up');
        expect(await purposeChecks()).toEqual(check('CHK_encrypted_secret_purpose', ['imported-seed', 'private-key']));
        await migration.up(runner);
        expect(await purposeChecks()).toEqual(
          check('CHK_encrypted_secret_purpose', ['imported-seed', 'private-key', 'wallet-seed']),
        );
        await migration.down(runner);
        expect(await purposeChecks()).toEqual(check('CHK_encrypted_secret_purpose', ['imported-seed', 'private-key']));
        await walletManagement('down');
        expect(await purposeChecks()).toEqual(check('encrypted_secret_purpose_check', ['imported-seed']));

        // This migration first, then WalletManagement; rolled back in the reverse order.
        await migration.up(runner);
        expect(await purposeChecks()).toEqual(check('CHK_encrypted_secret_purpose', ['imported-seed', 'wallet-seed']));
        await walletManagement('up');
        expect(await purposeChecks()).toEqual(
          check('CHK_encrypted_secret_purpose', ['imported-seed', 'wallet-seed', 'private-key']),
        );
        await walletManagement('down');
        expect(await purposeChecks()).toEqual(check('CHK_encrypted_secret_purpose', ['imported-seed', 'wallet-seed']));
        await migration.down(runner);
        expect(await purposeChecks()).toEqual(check('encrypted_secret_purpose_check', ['imported-seed']));

        // Rolled back out of order: this migration leaves `private-key` alone.
        await migration.up(runner);
        await walletManagement('up');
        await migration.down(runner);
        expect(await purposeChecks()).toEqual(check('CHK_encrypted_secret_purpose', ['imported-seed', 'private-key']));
        await walletManagement('down');
        await migration.up(runner);
        await walletManagement('up');
        await new DeviceAccounts1799470000000().up(runner);
        await new KeySets1799581200000().up(runner);
      } finally {
        await runner.release();
      }
      expect(await purposeChecks()).toEqual(
        check('CHK_encrypted_secret_purpose', ['imported-seed', 'wallet-seed', 'private-key']),
      );
    });

    it('refuses to migrate up, and changes nothing, while the purpose check is missing under both names', async () => {
      const migration = new PasswordWallet1798810000000();
      const runner = owner.createQueryRunner();
      const seedProtection = () =>
        owner.query(
          `SELECT 1 FROM information_schema.columns WHERE table_name = 'wallet_account' AND column_name = 'seed_protection'`,
        );
      try {
        await owner.query(`TRUNCATE "wallet_account" CASCADE`);
        // Rolled back newest first: the check is back to its first name with `imported-seed` alone.
        await new KeySets1799581200000().down(runner);
        await new DeviceAccounts1799470000000().down(runner);
        await new WalletManagement1799010000000().down(runner);
        await migration.down(runner);
        await owner.query(`ALTER TABLE "encrypted_secret" DROP CONSTRAINT "encrypted_secret_purpose_check"`);
        await expect(migration.up(runner)).rejects.toThrow(/purpose check of encrypted_secret is missing/);
        // Nothing was added: no column, and still no purpose check.
        expect(await seedProtection()).toEqual([]);
        expect(
          await owner.query(
            `SELECT 1 FROM pg_constraint WHERE "conrelid" = '"encrypted_secret"'::regclass AND "conname" LIKE '%purpose%'`,
          ),
        ).toEqual([]);
        await owner.query(
          `ALTER TABLE "encrypted_secret" ADD CONSTRAINT "encrypted_secret_purpose_check" CHECK ("purpose" IN ('imported-seed'))`,
        );
        await migration.up(runner);
        await new WalletManagement1799010000000().up(runner);
        await new DeviceAccounts1799470000000().up(runner);
        await new KeySets1799581200000().up(runner);
      } finally {
        await runner.release();
      }
      expect(await seedProtection()).toEqual([{ '?column?': 1 }]);
    });
  });
});
