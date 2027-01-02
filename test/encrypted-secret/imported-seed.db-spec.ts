import { ConfigService } from '@nestjs/config';
import { HDKey } from '@scure/bip32';
import { DataSource, EntityManager } from 'typeorm';
import { ChainBalanceHistoryService } from '../../src/bitcoin/chain/chain-balance-history.service';
import { ChainService } from '../../src/bitcoin/chain/chain.service';
import { ChainStore } from '../../src/bitcoin/chain/chain.store';
import { BitcoinSendStore } from '../../src/bitcoin/bitcoin-send.store';
import { featuresWith } from '../wallet-features.fixtures';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { EncryptedSecret1798730000000 } from '../../src/migrations/1798730000000-EncryptedSecret';
import { WalletManagement1799010000000 } from '../../src/migrations/1799010000000-WalletManagement';
import { DeviceAccounts1799470000000 } from '../../src/migrations/1799470000000-DeviceAccounts';
import { KeySets1799581200000 } from '../../src/migrations/1799581200000-KeySets';
import { EncryptedSecretStore } from '../../src/encrypted-secret/encrypted-secret.store';
import { parsePayload, parseSlot } from '../../src/encrypted-secret/encrypted-secret.format';
import { ImportedSeedService, MAX_IMPORTED_SEEDS_PER_ACCOUNT } from '../../src/encrypted-secret/imported-seed.service';
import { TEST_VERSIONS } from '../sync/support/chain-fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { b64, failure, payload, slot, uuid } from './fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const OTHER = '00000000-0000-4000-8000-0000000000e2';
const LOGIN = 'wallet_api_seed_test';

/** The data source of a login user that holds only the grants of `wallet_api`, as the service in production. */
async function apiSource(): Promise<DataSource> {
  const url = new URL(testDatabaseUrl());
  url.username = LOGIN;
  url.password = 'seed-test';
  const source = new DataSource({ type: 'postgres', url: url.toString() });
  await source.initialize();
  return source;
}

describe('imported seeds in the database (M-03 part B)', () => {
  let owner: DataSource;
  let api: DataSource;
  let service: ImportedSeedService;
  let credential: string;
  let otherCredential: string;
  let revokedCredential: string;

  beforeAll(async () => {
    owner = await freshSchema();
    await owner.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${LOGIN}') THEN
        CREATE ROLE "${LOGIN}" LOGIN PASSWORD 'seed-test' NOSUPERUSER;
      END IF;
    END $$`);
    // Another suite may have dropped and created the role again (test/sync/roles.db-spec.ts): renew the membership.
    await owner.query(`GRANT "${API_ROLE}" TO "${LOGIN}"`);
    await owner.query(`GRANT CONNECT ON DATABASE "${new URL(testDatabaseUrl()).pathname.slice(1)}" TO "${LOGIN}"`);
    api = await apiSource();
    // The feature passwordWallet off: the behaviour before it (test/encrypted-secret/wallet-seed.db-spec.ts has it on).
    service = new ImportedSeedService(new EncryptedSecretStore(api), featuresWith({ passwordWallet: false }));
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
    const insert = async (account: string, id: string, revoked = false) => {
      const [row] = await owner.query(
        `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle",
           "revoked_at") VALUES ($1, $2, 'pk', 'handle', $3) RETURNING "id"`,
        [account, id, revoked ? new Date() : null],
      );
      return row.id as string;
    };
    credential = await insert(ACCOUNT, 'Y3JlZGVudGlhbA');
    await insert(ACCOUNT, 'c2Vjb25k');
    revokedCredential = await insert(ACCOUNT, 'cmV2b2tlZA', true);
    otherCredential = await insert(OTHER, 'b3RoZXI');
  });

  const body = (n: number, overrides: Record<string, unknown> = {}) => ({
    id: uuid('a', n),
    payload: payload({ ciphertext: b64(40, n % 250) }),
    slots: [slot({ id: uuid('b', n) })],
    ...overrides,
  });

  it('stores the ciphertext and answers it to the account only', async () => {
    const stored = await service.create(ACCOUNT, body(1));
    expect(stored).toMatchObject({
      id: uuid('a', 1),
      payload: { v: 1, alg: 'A256GCM', nonce: b64(12), ciphertext: b64(40, 1) },
      slots: [
        {
          v: 1,
          id: uuid('b', 1),
          kind: 'passkey-prf',
          credentialId: 'Y3JlZGVudGlhbA',
          kdf: null,
          nonce: b64(12, 2),
          wrappedKey: b64(48, 3),
        },
      ],
    });
    expect(await service.list(ACCOUNT)).toEqual({ items: [stored] });
    expect(await service.list(OTHER)).toEqual({ items: [] });
    const [row] = await owner.query(`SELECT "purpose", "format_version", "alg" FROM "encrypted_secret"`);
    expect(row).toEqual({ purpose: 'imported-seed', format_version: 1, alg: 'A256GCM' });
  });

  it('refuses an id that exists, also in another account, and never overwrites it', async () => {
    await service.create(ACCOUNT, body(1));
    expect(await failure(service.create(ACCOUNT, body(1, { slots: [slot({ id: uuid('b', 9) })] })))).toBe(
      '409 EncryptedSecretIdTaken',
    );
    expect(
      await failure(service.create(OTHER, body(1, { slots: [slot({ id: uuid('b', 8), credentialId: 'b3RoZXI' })] }))),
    ).toBe('409 EncryptedSecretIdTaken');
    // A slot id is unique as well.
    expect(await failure(service.create(ACCOUNT, body(2, { slots: [slot({ id: uuid('b', 1) })] })))).toBe(
      '409 EncryptedSecretIdTaken',
    );
    const rows = await owner.query(`SELECT "wallet_account_id", "ciphertext" FROM "encrypted_secret"`);
    expect(rows).toEqual([{ wallet_account_id: ACCOUNT, ciphertext: Buffer.alloc(40, 1) }]);
  });

  it('answers a race on one id as taken', async () => {
    const results = await Promise.allSettled([
      service.create(ACCOUNT, body(3)),
      service.create(OTHER, body(3, { slots: [slot({ id: uuid('b', 30), credentialId: 'b3RoZXI' })] })),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(await failure(Promise.reject(rejected.reason))).toBe('409 EncryptedSecretIdTaken');
  });

  it('answers an id stored between the check and the insert as taken', async () => {
    // A store whose id check sees nothing, as when another account's request commits right after it.
    const blind = new EncryptedSecretStore({
      transaction: (run: (manager: EntityManager) => Promise<unknown>) =>
        api.transaction((manager) =>
          run(
            new Proxy(manager, {
              get: (target, property) =>
                property === 'query'
                  ? (sql: string, parameters?: unknown[]) =>
                      /^SELECT 1 FROM "encrypted_secret" WHERE "id" = \$1$|^SELECT 1 FROM "encrypted_secret_slot" WHERE "id" = ANY/.test(
                        sql,
                      )
                        ? Promise.resolve([])
                        : target.query(sql, parameters)
                  : Reflect.get(target, property),
            }),
          ),
        ),
    } as unknown as DataSource);
    await service.create(ACCOUNT, body(1));
    expect(
      await blind.create(
        ACCOUNT,
        'imported-seed',
        uuid('a', 1),
        parsePayload(payload()),
        [parseSlot(slot({ id: uuid('b', 5) }))],
        20,
      ),
    ).toBe('id-taken');
    expect(
      await blind.addSlot(
        ACCOUNT,
        'imported-seed',
        uuid('a', 1),
        parseSlot(slot({ id: uuid('b', 1), credentialId: 'c2Vjb25k' })),
        10,
      ),
    ).toBe('id-taken');
    // Any other database error is not hidden.
    await expect(
      blind.addSlot(
        ACCOUNT,
        'imported-seed',
        uuid('a', 1),
        { ...parseSlot(slot({ id: uuid('b', 6), credentialId: 'c2Vjb25k' })), nonce: Buffer.alloc(3) },
        10,
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('keeps at most 20 imports per account, also under parallel requests', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: MAX_IMPORTED_SEEDS_PER_ACCOUNT + 5 }, (_, n) => service.create(ACCOUNT, body(n + 10))),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(MAX_IMPORTED_SEEDS_PER_ACCOUNT);
    for (const result of results.filter((entry) => entry.status === 'rejected') as PromiseRejectedResult[]) {
      expect(await failure(Promise.reject(result.reason))).toBe('409 TooManyImportedSeeds');
    }
    // The other account has its own budget.
    await expect(
      service.create(OTHER, body(99, { slots: [slot({ id: uuid('b', 99), credentialId: 'b3RoZXI' })] })),
    ).resolves.toBeDefined();
  });

  it.each([
    ['another account', 'b3RoZXI'],
    ['a revoked passkey', 'cmV2b2tlZA'],
    ['an unknown passkey', 'dW5rbm93bg'],
  ])('refuses a slot of %s', async (_name, credentialId) => {
    expect(await failure(service.create(ACCOUNT, body(4, { slots: [slot({ id: uuid('b', 4), credentialId })] })))).toBe(
      '400 CredentialNotOwned',
    );
    expect(await owner.query(`SELECT 1 FROM "encrypted_secret"`)).toEqual([]);
  });

  it('checks shape and sizes before the database', async () => {
    expect(await failure(service.create(ACCOUNT, body(5, { payload: payload({ v: 2 }) })))).toBe(
      '400 EncryptedSecretInvalid',
    );
    expect(await failure(service.create(ACCOUNT, body(5, { slots: [slot({ kind: 'passphrase' })] })))).toBe(
      '400 SlotKindNotSupported',
    );
    expect(await failure(service.create(ACCOUNT, body(5, { id: 'nope' })))).toBe('400 EncryptedSecretInvalid');
  });

  describe('slots', () => {
    beforeEach(() => service.create(ACCOUNT, body(1)));

    it('adds a slot for another passkey of the account', async () => {
      const added = await service.addSlot(ACCOUNT, uuid('a', 1), slot({ id: uuid('b', 2), credentialId: 'c2Vjb25k' }));
      expect(added).toMatchObject({ id: uuid('b', 2), credentialId: 'c2Vjb25k', kind: 'passkey-prf' });
      const { items } = await service.list(ACCOUNT);
      expect(items[0].slots.map((entry) => entry.credentialId)).toEqual(['Y3JlZGVudGlhbA', 'c2Vjb25k']);
      expect(items[0].updatedAt >= items[0].createdAt).toBe(true);
    });

    it.each([
      [
        'another account',
        OTHER,
        uuid('a', 1),
        slot({ id: uuid('b', 2), credentialId: 'b3RoZXI' }),
        '404 ImportedSeedNotFound',
      ],
      ['an unknown import', ACCOUNT, uuid('a', 7), slot({ id: uuid('b', 2) }), '404 ImportedSeedNotFound'],
      ['a path id that is no UUID', ACCOUNT, 'x', slot({ id: uuid('b', 2) }), '404 ImportedSeedNotFound'],
      ['a passkey that has a slot', ACCOUNT, uuid('a', 1), slot({ id: uuid('b', 2) }), '409 SlotExists'],
      [
        'a taken slot id',
        ACCOUNT,
        uuid('a', 1),
        slot({ id: uuid('b', 1), credentialId: 'c2Vjb25k' }),
        '409 EncryptedSecretIdTaken',
      ],
      [
        'a revoked passkey',
        ACCOUNT,
        uuid('a', 1),
        slot({ id: uuid('b', 2), credentialId: 'cmV2b2tlZA' }),
        '400 CredentialNotOwned',
      ],
      [
        'a bad slot',
        ACCOUNT,
        uuid('a', 1),
        slot({ id: uuid('b', 2), wrappedKey: b64(47) }),
        '400 EncryptedSecretInvalid',
      ],
    ])('refuses a slot of %s', async (_name, account, id, value, expected) => {
      expect(await failure(service.addSlot(account, id, value))).toBe(expected);
    });

    it('keeps at most 10 slots', async () => {
      const store = new EncryptedSecretStore(api);
      for (let n = 2; n <= 10; n++) {
        const [row] = await owner.query(
          `INSERT INTO "passkey_credential" ("wallet_account_id", "credential_id", "public_key", "user_handle")
           VALUES ($1, $2, 'pk', 'h') RETURNING "credential_id"`,
          [ACCOUNT, b64(6, n)],
        );
        await service.addSlot(ACCOUNT, uuid('a', 1), slot({ id: uuid('b', n), credentialId: row.credential_id }));
      }
      expect(
        await store.addSlot(
          ACCOUNT,
          'imported-seed',
          uuid('a', 1),
          parseSlot(slot({ id: uuid('b', 11), credentialId: 'c2Vjb25k' })),
          10,
        ),
      ).toBe('too-many-slots');
      expect(
        await failure(service.addSlot(ACCOUNT, uuid('a', 1), slot({ id: uuid('b', 11), credentialId: 'c2Vjb25k' }))),
      ).toBe('409 TooManySlots');
    });

    it('deletes a slot, but never the last one', async () => {
      await service.addSlot(ACCOUNT, uuid('a', 1), slot({ id: uuid('b', 2), credentialId: 'c2Vjb25k' }));
      await service.removeSlot(ACCOUNT, uuid('a', 1), uuid('b', 2));
      expect(await failure(service.removeSlot(ACCOUNT, uuid('a', 1), uuid('b', 1)))).toBe('409 LastSlot');
      expect(await failure(service.removeSlot(ACCOUNT, uuid('a', 1), uuid('b', 2)))).toBe('404 SlotNotFound');
      expect(await failure(service.removeSlot(ACCOUNT, uuid('a', 1), 'x'))).toBe('404 SlotNotFound');
      expect(await failure(service.removeSlot(OTHER, uuid('a', 1), uuid('b', 1)))).toBe('404 ImportedSeedNotFound');
    });

    it('drops the slots of a revoked passkey in the revocation transaction', async () => {
      await service.addSlot(ACCOUNT, uuid('a', 1), slot({ id: uuid('b', 2), credentialId: 'c2Vjb25k' }));
      await api.transaction((manager) => EncryptedSecretStore.removeSlotsOfCredential(manager, credential));
      const { items } = await service.list(ACCOUNT);
      expect(items[0].slots.map((entry) => entry.credentialId)).toEqual(['c2Vjb25k']);
    });

    it('drops the slots when the passkey row goes', async () => {
      await owner.query(`DELETE FROM "passkey_credential" WHERE "id" = $1`, [credential]);
      expect((await service.list(ACCOUNT)).items[0].slots).toEqual([]);
    });
  });

  describe('delete', () => {
    const network = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
    const seed = HDKey.fromMasterSeed(Buffer.alloc(32, 5), TEST_VERSIONS);
    const descriptor = (purpose: number, wrap: (key: string) => string) =>
      wrap(
        `[${seed.fingerprint.toString(16).padStart(8, '0')}/${purpose}h/1h/0h]${seed.derive(`m/${purpose}'/1'/0'`).publicExtendedKey}/<0;1>/*`,
      );

    it('deletes the import with its slots and descriptors, and answers 404 to another account', async () => {
      await service.create(ACCOUNT, body(1));
      const chain = new ChainService(network, new ChainStore(api), allFamiliesOn());
      await chain.registerDescriptor(
        ACCOUNT,
        'BitcoinRegtest',
        descriptor(86, (key) => `tr(${key})`),
        uuid('a', 1),
      );
      const [watched] = await owner.query(`SELECT "id" FROM "btc_wallet_descriptor"`);
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id")
         VALUES ('BitcoinRegtest', 'bcrt1pexample', $1, $2)`,
        [ACCOUNT, watched.id],
      );
      expect(await failure(service.remove(OTHER, uuid('a', 1)))).toBe('404 ImportedSeedNotFound');
      expect(await failure(service.remove(ACCOUNT, 'x'))).toBe('404 ImportedSeedNotFound');
      await service.remove(ACCOUNT, uuid('a', 1));
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret_slot"`)).toEqual([]);
      expect(await owner.query(`SELECT 1 FROM "btc_wallet_descriptor"`)).toEqual([]);
      expect(await owner.query(`SELECT 1 FROM "btc_watched_address"`)).toEqual([]);
      expect(await failure(service.remove(ACCOUNT, uuid('a', 1)))).toBe('404 ImportedSeedNotFound');
    });

    it('deletes everything with the account', async () => {
      await service.create(ACCOUNT, body(1));
      await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [ACCOUNT]);
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret"`)).toEqual([]);
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret_slot"`)).toEqual([]);
    });
  });

  describe('descriptors and the wallet of each read', () => {
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
    const keyOf = (fill: number, purpose: number) => {
      const master = HDKey.fromMasterSeed(Buffer.alloc(32, fill), TEST_VERSIONS);
      const fingerprint = master.fingerprint.toString(16).padStart(8, '0');
      return `[${fingerprint}/${purpose}h/1h/0h]${master.derive(`m/${purpose}'/1'/0'`).publicExtendedKey}/<0;1>/*`;
    };
    const forms = (fill: number) => ({
      wpkh: `wpkh(${keyOf(fill, 84)})`,
      tr: `tr(${keyOf(fill, 86)})`,
      'sh-wpkh': `sh(wpkh(${keyOf(fill, 49)}))`,
      pkh: `pkh(${keyOf(fill, 44)})`,
    });
    let chain: ChainService;

    beforeEach(async () => {
      chain = new ChainService(config, new ChainStore(api), allFamiliesOn());
      await service.create(ACCOUNT, body(1));
      await service.create(ACCOUNT, body(2));
    });

    /** What the sync service does for a descriptor: one derived, synced address. */
    const watch = async (descriptorId: string, address: string) =>
      owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index", "status", "synced_at", "scripthash", "confirmed_balance")
         VALUES ('BitcoinRegtest', $1, $2, $3, 0, 0, 'synced', now(), 'x', 1000)`,
        [address, ACCOUNT, descriptorId],
      );

    it('registers the four types of an import, BIP-84 only for the passkey wallet', async () => {
      const seed = forms(6);
      for (const text of Object.values(seed)) {
        await expect(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', text, uuid('a', 1))).resolves.toMatchObject({
          scannedAt: null,
        });
      }
      // The same seed again under the same import answers the stored registration.
      await expect(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', seed.tr, uuid('a', 1))).resolves.toBeDefined();
      expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(7).tr))).toBe(
        '400 DescriptorInvalid',
      );
      // A second BIP-84 account under the same import: one descriptor of each type, so at most four.
      expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(7).wpkh, uuid('a', 1)))).toBe(
        '409 DescriptorTypeRegistered',
      );
      // The same seed as another wallet of this account, or in another account.
      expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', seed.wpkh, uuid('a', 2)))).toBe(
        '409 DescriptorRegisteredInAccount',
      );
      expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', seed.wpkh))).toBe(
        '409 DescriptorRegisteredInAccount',
      );
      expect(await failure(chain.registerDescriptor(OTHER, 'BitcoinRegtest', seed.wpkh))).toBe(
        '409 DescriptorRegisteredElsewhere',
      );
      expect(await failure(chain.registerDescriptor(OTHER, 'BitcoinRegtest', forms(8).wpkh, uuid('a', 1)))).toBe(
        '404 ImportedSeedNotFound',
      );
      expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', seed.wpkh, 'A'))).toBe(
        '400 ImportIdInvalid',
      );
      // The passkey wallet keeps its own limit.
      await expect(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(9).wpkh)).resolves.toBeDefined();
    });

    it('records the wallet of each payment, lists each wallet its own, and refuses addresses of two wallets', async () => {
      const passkey = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(12).wpkh);
      const first = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(13).wpkh, uuid('a', 1));
      const second = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(14).wpkh, uuid('a', 2));
      await watch(passkey.descriptorId, 'bcrt1qpasskey');
      await watch(first.descriptorId, 'bcrt1qfirst');
      await watch(second.descriptorId, 'bcrt1qsecond');
      const store = new BitcoinSendStore(api);
      const input = (address: string) => ({ txid: 'c'.repeat(64), vout: 0, value: 1, address });
      // Prepared and then queued as prepare and submit do it, each in a spend transaction of the API role.
      const prepare = (byte: string, ...addresses: string[]) =>
        store.underSpendLock('BitcoinRegtest', ACCOUNT, (tx) =>
          tx.insertPrepared({
            walletAccountId: ACCOUNT,
            blockchain: 'BitcoinRegtest',
            txid: byte.repeat(64),
            psbt: 'psbt',
            inputs: addresses.map(input),
            outputs: [],
            amount: 1,
            fee: 1,
            feeRate: 1,
            ttlMs: 600_000,
          }),
        );
      const submit = (byte: string, prepareId: string, address: string) =>
        store.underSpendLock('BitcoinRegtest', ACCOUNT, (tx) =>
          tx.queue({
            blockchain: 'BitcoinRegtest',
            txid: byte.repeat(64),
            prepareId,
            walletAccountId: ACCOUNT,
            rawHex: '00',
            inputs: [input(address)],
            amount: 1,
            fee: 1,
            destination: 'x',
          }),
        );
      const pay = async (byte: string, address: string) => submit(byte, (await prepare(byte, address)).id, address);
      await pay('a', 'bcrt1qpasskey');
      await pay('b', 'bcrt1qfirst');
      // A payment that is not final keeps its import: its delete is refused, since the payment is followed through the
      // import's watched addresses, which the delete would take with it.
      const late = await prepare('d', 'bcrt1qsecond');
      await submit('d', late.id, 'bcrt1qsecond');
      expect(await failure(service.remove(ACCOUNT, uuid('a', 2)))).toBe('409 ImportedSeedPaymentPending');
      const status = (value: string, txid: string) =>
        owner.query(`UPDATE "btc_outgoing_transaction" SET "status" = $1 WHERE "txid" = $2`, [value, txid]);
      await status('broadcast', 'd'.repeat(64));
      expect(await failure(service.remove(ACCOUNT, uuid('a', 2)))).toBe('409 ImportedSeedPaymentPending');
      // An input on a given address without descriptor (the passkey wallet's addresses of earlier clients).
      await pay('e', 'bcrt1qgiven');
      const txids = async (importId: string | null) =>
        (await store.outgoingOfAccount(ACCOUNT, 'BitcoinRegtest', 3_600_000, 50, importId)).map((row) => row.txid);
      expect((await txids(null)).sort()).toEqual(['a'.repeat(64), 'e'.repeat(64)]);
      expect(await txids(uuid('a', 1))).toEqual(['b'.repeat(64)]);
      expect(await txids(uuid('a', 2))).toEqual(['d'.repeat(64)]);
      // Final payments and an expired prepare no longer keep it. Deleted, its payments stay its own, never the passkey
      // wallet's.
      await status('confirmed', 'b'.repeat(64));
      await status('failed', 'd'.repeat(64));
      const expired = await prepare('9', 'bcrt1qfirst');
      await owner.query(
        `UPDATE "bitcoin_prepared_payment" SET "expires_at" = now() - interval '1 second' WHERE "id" = $1`,
        [expired.id],
      );
      await service.remove(ACCOUNT, uuid('a', 1));
      await service.remove(ACCOUNT, uuid('a', 2));
      expect((await txids(null)).sort()).toEqual(['a'.repeat(64), 'e'.repeat(64)]);
      expect(await txids(uuid('a', 1))).toEqual(['b'.repeat(64)]);
      expect(await txids(uuid('a', 2))).toEqual(['d'.repeat(64)]);
      // One payment spends one wallet: before the selection, and again for the selected inputs.
      // A second address of the passkey wallet's descriptor (receive index 1).
      await owner.query(
        `INSERT INTO "btc_watched_address" ("blockchain", "address", "wallet_account_id", "descriptor_id", "chain",
           "derivation_index", "status", "synced_at", "scripthash", "confirmed_balance")
         VALUES ('BitcoinRegtest', 'bcrt1qpasskey2', $1, $2, 0, 1, 'synced', now(), 'y', 1000)`,
        [ACCOUNT, passkey.descriptorId],
      );
      await service.create(ACCOUNT, body(3));
      const third = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(15).wpkh, uuid('a', 3));
      await watch(third.descriptorId, 'bcrt1qthird');
      expect(await store.spansWallets('BitcoinRegtest', ACCOUNT, ['bcrt1qpasskey', 'bcrt1qgiven'])).toBe(false);
      expect(await store.spansWallets('BitcoinRegtest', ACCOUNT, ['bcrt1qthird'])).toBe(false);
      expect(await store.spansWallets('BitcoinRegtest', ACCOUNT, ['bcrt1qpasskey', 'bcrt1qthird'])).toBe(true);
      // Another account's import counts for nothing: for it, both addresses are its passkey wallet's.
      expect(await store.spansWallets('BitcoinRegtest', OTHER, ['bcrt1qpasskey', 'bcrt1qthird'])).toBe(false);
      expect(await failure(prepare('f', 'bcrt1qpasskey2', 'bcrt1qthird'))).toBe('400 AddressesOfSeveralWallets');
      // A payment of another account from an address this account's import derives is never that import's.
      await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1) ON CONFLICT DO NOTHING`, [OTHER]);
      const foreign = await store.underSpendLock('BitcoinRegtest', OTHER, (tx) =>
        tx.insertPrepared({
          walletAccountId: OTHER,
          blockchain: 'BitcoinRegtest',
          txid: '8'.repeat(64),
          psbt: 'psbt',
          inputs: [input('bcrt1qthird'), input('bcrt1qpasskey')],
          outputs: [],
          amount: 1,
          fee: 1,
          feeRate: 1,
          ttlMs: 600_000,
        }),
      );
      expect(
        await owner.query(`SELECT "encrypted_secret_id" FROM "bitcoin_prepared_payment" WHERE "id" = $1`, [foreign.id]),
      ).toEqual([{ encrypted_secret_id: null }]);
    });

    it('deletes an import whose only payment was prepared and never submitted, and releases that payment', async () => {
      const own = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(16).wpkh, uuid('a', 1));
      await watch(own.descriptorId, 'bcrt1qcancelled');
      const store = new BitcoinSendStore(api);
      const prepared = await store.underSpendLock('BitcoinRegtest', ACCOUNT, (tx) =>
        tx.insertPrepared({
          walletAccountId: ACCOUNT,
          blockchain: 'BitcoinRegtest',
          txid: '7'.repeat(64),
          psbt: 'psbt',
          inputs: [{ txid: 'c'.repeat(64), vout: 0, value: 1, address: 'bcrt1qcancelled' }],
          outputs: [],
          amount: 1,
          fee: 1,
          feeRate: 1,
          ttlMs: 600_000,
        }),
      );
      // A prepared payment of the passkey wallet of the same account stays live.
      const passkeyPayment = await store.underSpendLock('BitcoinRegtest', ACCOUNT, (tx) =>
        tx.insertPrepared({
          walletAccountId: ACCOUNT,
          blockchain: 'BitcoinRegtest',
          txid: '6'.repeat(64),
          psbt: 'psbt',
          inputs: [{ txid: 'c'.repeat(64), vout: 1, value: 1, address: 'bcrt1qgiven' }],
          outputs: [],
          amount: 1,
          fee: 1,
          feeRate: 1,
          ttlMs: 600_000,
        }),
      );
      await service.remove(ACCOUNT, uuid('a', 1));
      expect(await owner.query(`SELECT 1 FROM "encrypted_secret" WHERE "id" = $1`, [uuid('a', 1)])).toEqual([]);
      const live = async (id: string) => (await store.findPrepared(id, ACCOUNT, 'BitcoinRegtest'))?.live;
      expect(await live(prepared.id)).toBe(false);
      expect(await live(passkeyPayment.id)).toBe(true);
    });

    it('answers each wallet from its own descriptors only', async () => {
      const passkey = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(10).wpkh);
      const importWpkh = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(11).wpkh, uuid('a', 1));
      const importTr = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(11).tr, uuid('a', 1));
      const importSh = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(11)['sh-wpkh'], uuid('a', 1));
      const importPkh = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', forms(11).pkh, uuid('a', 1));
      await watch(passkey.descriptorId, 'bcrt1qpasskey');
      await watch(importWpkh.descriptorId, 'bcrt1qimport');
      await watch(importTr.descriptorId, 'bcrt1pimport');
      await watch(importSh.descriptorId, '2import');
      await watch(importPkh.descriptorId, 'mimport');
      const addresses = async (request: Record<string, unknown>) =>
        (await chain.account(ACCOUNT, 'BitcoinRegtest', request)).addresses.map((entry) => entry.address).sort();
      expect(await addresses({})).toEqual(['bcrt1qpasskey']);
      expect(await addresses({ importId: uuid('a', 1) })).toEqual([
        '2import',
        'bcrt1pimport',
        'bcrt1qimport',
        'mimport',
      ]);
      expect(await addresses({ importId: uuid('a', 1), scriptType: 'tr' })).toEqual(['bcrt1pimport']);
      expect(await addresses({ importId: uuid('a', 1), scriptType: 'wpkh' })).toEqual(['bcrt1qimport']);
      expect(await addresses({ importId: uuid('a', 1), scriptType: 'sh-wpkh' })).toEqual(['2import']);
      expect(await addresses({ importId: uuid('a', 1), scriptType: 'pkh' })).toEqual(['mimport']);
      expect(await failure(chain.account(ACCOUNT, 'BitcoinRegtest', { importId: uuid('a', 2) }))).toBe(
        '404 DescriptorNotRegistered',
      );
      expect(
        await failure(chain.account(ACCOUNT, 'BitcoinRegtest', { importId: uuid('a', 1), scriptType: 'p2sh' })),
      ).toBe('400 WalletSelectorInvalid');
      expect(await failure(chain.account(ACCOUNT, 'BitcoinRegtest', { scriptType: 'tr' }))).toBe(
        '400 WalletSelectorInvalid',
      );
      expect(
        await failure(chain.account(ACCOUNT, 'BitcoinRegtest', { importId: uuid('a', 1), addresses: ['bcrt1qx'] })),
      ).toBe('400 WalletSelectorInvalid');
      // Another account's import is no wallet of this account.
      expect(await failure(chain.account(OTHER, 'BitcoinRegtest', { importId: uuid('a', 1) }))).toBe(
        '404 DescriptorNotRegistered',
      );

      const history = new ChainBalanceHistoryService(config, new ChainStore(api));
      const request = { currency: 'usd', period: '1d' };
      expect(
        await failure(history.balanceHistory(ACCOUNT, 'BitcoinRegtest', { ...request, importId: uuid('a', 2) })),
      ).toBe('404 DescriptorNotRegistered');
      // With the import's descriptors the history reads on (here up to the missing price series).
      expect(
        await failure(history.balanceHistory(ACCOUNT, 'BitcoinRegtest', { ...request, importId: uuid('a', 1) })),
      ).toBe('503 PricesNotSynced');
      expect(
        await failure(
          history.balanceHistory(ACCOUNT, 'BitcoinRegtest', { ...request, importId: uuid('a', 1), addresses: ['x'] }),
        ),
      ).toBe('400 WalletSelectorInvalid');
    });
  });

  it('keeps one descriptor of each script type per import', async () => {
    await service.create(ACCOUNT, body(1));
    const chain = new ChainService(
      { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService,
      new ChainStore(api),
      allFamiliesOn(),
    );
    const master = HDKey.fromMasterSeed(Buffer.alloc(32, 12), TEST_VERSIONS);
    const fingerprint = master.fingerprint.toString(16).padStart(8, '0');
    const tr = (account: number) =>
      `tr([${fingerprint}/86h/1h/${account}h]${master.derive(`m/86'/1'/${account}'`).publicExtendedKey}/<0;1>/*)`;
    await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', tr(0), uuid('a', 1));
    expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', tr(1), uuid('a', 1)))).toBe(
      '409 DescriptorTypeRegistered',
    );
    // The same account key once more as another type of the same import.
    const sameKey = `wpkh([${fingerprint}/84h/1h/0h]${master.derive("m/86'/1'/0'").publicExtendedKey}/<0;1>/*)`;
    expect(await failure(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', sameKey, uuid('a', 1)))).toBe(
      '409 DescriptorTypeRegistered',
    );
    // Again as the same type it answers the stored registration.
    await expect(chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', tr(0), uuid('a', 1))).resolves.toBeDefined();
  });

  it('stores an import while a revocation of the same account runs, without a deadlock', async () => {
    // The revocation locks the account row, then its credential, then updates both (PasskeyService.finishRevocation).
    const revocation = owner.createQueryRunner();
    await revocation.startTransaction();
    try {
      await revocation.query(`SELECT 1 FROM "wallet_account" WHERE "id" = $1 FOR NO KEY UPDATE`, [ACCOUNT]);
      await revocation.query(`SELECT 1 FROM "passkey_credential" WHERE "id" = $1 FOR UPDATE`, [credential]);
      const stored = service.create(ACCOUNT, body(1));
      // The store now waits for the credential; the revocation goes on with its updates.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await revocation.query(`UPDATE "wallet_account" SET "session_valid_after" = now() WHERE "id" = $1`, [ACCOUNT]);
      await revocation.query(`UPDATE "passkey_credential" SET "revoked_at" = now() WHERE "id" = $1`, [credential]);
      await revocation.commitTransaction();
      // The credential was revoked before the store could lock it.
      expect(await failure(stored)).toBe('400 CredentialNotOwned');
    } finally {
      if (revocation.isTransactionActive) await revocation.rollbackTransaction();
      await revocation.release();
    }
  });

  it('lets the service update nothing of a secret but its time, and no slot at all', async () => {
    await service.create(ACCOUNT, body(1));
    await expect(api.query(`UPDATE "encrypted_secret" SET "ciphertext" = $1`, [Buffer.alloc(40)])).rejects.toThrow(
      'permission denied',
    );
    await expect(api.query(`UPDATE "encrypted_secret_slot" SET "nonce" = $1`, [Buffer.alloc(12)])).rejects.toThrow(
      'permission denied',
    );
    await expect(api.query(`UPDATE "encrypted_secret" SET "updated_at" = now()`)).resolves.toBeDefined();
  });

  it('enforces the formats in the table as well', async () => {
    const store = new EncryptedSecretStore(api);
    const parsed = parsePayload(payload());
    await expect(
      store.create(
        ACCOUNT,
        'imported-seed',
        uuid('a', 1),
        { ...parsed, nonce: Buffer.alloc(11) },
        [parseSlot(slot())],
        20,
      ),
    ).rejects.toThrow(/check constraint/);
    await expect(
      owner.query(
        `INSERT INTO "encrypted_secret_slot" ("id", "encrypted_secret_id", "kind", "nonce", "wrapped_key")
         VALUES ($1, $2, 'passkey-prf', $3, $4)`,
        [uuid('b', 1), uuid('a', 1), Buffer.alloc(12), Buffer.alloc(48)],
      ),
    ).rejects.toThrow();
  });

  it('keeps the sync service out of the secrets', async () => {
    const runner = owner.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(`SET LOCAL ROLE "${SYNC_ROLE}"`);
      await expect(runner.query(`SELECT * FROM "encrypted_secret"`)).rejects.toThrow('permission denied');
    } finally {
      await runner.rollbackTransaction();
      await runner.release();
    }
    void otherCredential;
    void revokedCredential;
  });

  it('migrates down without turning import descriptors into passkey-wallet descriptors, and up again', async () => {
    await service.create(ACCOUNT, body(1));
    const config = { get: (key: string) => (key === 'ENVIRONMENT' ? 'loc' : undefined) } as unknown as ConfigService;
    const chain = new ChainService(config, new ChainStore(api), allFamiliesOn());
    const master = HDKey.fromMasterSeed(Buffer.alloc(32, 13), TEST_VERSIONS);
    const fingerprint = master.fingerprint.toString(16).padStart(8, '0');
    const key = (purpose: number) =>
      `[${fingerprint}/${purpose}h/1h/0h]${master.derive(`m/${purpose}'/1'/0'`).publicExtendedKey}/<0;1>/*`;
    const passkey = await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', `wpkh(${key(84)})`);
    await chain.registerDescriptor(ACCOUNT, 'BitcoinRegtest', `tr(${key(86)})`, uuid('a', 1));
    const runner = owner.createQueryRunner();
    try {
      // The later migrations that build on these tables go first, and come back last.
      await new KeySets1799581200000().down(runner);
      await new DeviceAccounts1799470000000().down(runner);
      await new WalletManagement1799010000000().down(runner);
      await new EncryptedSecret1798730000000().down(runner);
      expect(await owner.query(`SELECT "id" FROM "btc_wallet_descriptor"`)).toEqual([{ id: passkey.descriptorId }]);
      expect(await owner.query(`SELECT to_regclass('encrypted_secret') AS t`)).toEqual([{ t: null }]);
      await new EncryptedSecret1798730000000().up(runner);
      await new WalletManagement1799010000000().up(runner);
      await new DeviceAccounts1799470000000().up(runner);
      await new KeySets1799581200000().up(runner);
    } finally {
      await runner.release();
    }
    expect(await owner.query(`SELECT to_regclass('encrypted_secret') AS t`)).toEqual([{ t: 'encrypted_secret' }]);
  });
});
