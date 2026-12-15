import { DataSource } from 'typeorm';
import { decodeSparkAddress } from '../../src/addresses/spark-address';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import {
  SPARK_LIGHTNING_ADDRESS_IDENTITY_KEY,
  SPARK_LIGHTNING_ADDRESS_NAME_INDEX,
  SPARK_LIGHTNING_ADDRESS_TABLE,
  SPARK_SIGN_JOBS,
} from '../../src/migrations/1799240000000-SparkLightningAddress';
import { SparkLightningAddressService, SparkLightningAddressStore } from '../../src/spark/spark-lightning-address';
import { SparkStore } from '../../src/spark/spark.store';
import { VALID_SPARK_ADDRESS } from '../spark-address.fixtures';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const OTHER = '00000000-0000-4000-8000-0000000000a2';
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const OTHER_IDENTITY = `03${'11'.repeat(32)}`;
const DOMAIN = 'example.com';
const NAME = '0123456789abcdef';
/** Three labels of 63 characters joined by dots: 191 characters, the start of a domain at the length limit. */
const LONG_LABELS = Array(3).fill('a'.repeat(63)).join('.');

/** A connection that acts as `role` for every statement: what the endpoints or the sync service may do. */
async function asRoleSource(role: string): Promise<DataSource> {
  const source = new DataSource({ type: 'postgres', url: testDatabaseUrl(), extra: { max: 1 } });
  await source.initialize();
  await source.query(`SET ROLE "${role}"`);
  return source;
}

/** Runs `sql` as `role` (or as the owner) in a transaction that is rolled back; answers the error message or 'ok'. */
async function tryAs(source: DataSource, role: string | undefined, sql: string): Promise<string> {
  const runner = source.createQueryRunner();
  await runner.startTransaction();
  try {
    if (role) {
      await runner.query(`SET LOCAL ROLE "${role}"`);
    }
    await runner.query(sql);
    return 'ok';
  } catch (error) {
    return (error as Error).message;
  } finally {
    await runner.rollbackTransaction();
    await runner.release();
  }
}

function insertRow(columns: Record<string, string>): string {
  const row = {
    wallet_account_id: `'${ACCOUNT}'`,
    identity_public_key: `'${IDENTITY}'`,
    domain: `'${DOMAIN}'`,
    name: `'${NAME}'`,
    ...columns,
  };
  return `INSERT INTO spark_lightning_address (${Object.keys(row).join(', ')}) VALUES (${Object.values(row).join(', ')})`;
}

describe('the Lightning-address table, its grants and the read of the endpoint (step L1)', () => {
  let owner: DataSource;
  let api: DataSource;
  let sync: DataSource;
  let service: SparkLightningAddressService;

  beforeAll(async () => {
    owner = await freshSchema();
    for (const account of [ACCOUNT, OTHER]) {
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [account]);
    }
    api = await asRoleSource(API_ROLE);
    sync = await asRoleSource(SYNC_ROLE);
    service = new SparkLightningAddressService(new SparkStore(api), new SparkLightningAddressStore(api));
  });

  afterAll(async () => {
    await api?.destroy();
    await sync?.destroy();
    await owner?.destroy();
  });

  afterEach(async () => {
    await owner.query(`DELETE FROM spark_lightning_address`);
    await owner.query(`DELETE FROM passkey_address`);
    await owner.query(`DELETE FROM spark_sign_request`);
  });

  describe('grants', () => {
    it('lets the sync service read and write the table, and the endpoints only read it', async () => {
      const checks: [string, string, string][] = [
        [SYNC_ROLE, insertRow({}), 'ok'],
        [SYNC_ROLE, `UPDATE spark_lightning_address SET status = 'failed', error_code = 'unreachable'`, 'ok'],
        [SYNC_ROLE, `SELECT * FROM spark_lightning_address`, 'ok'],
        [SYNC_ROLE, `DELETE FROM spark_lightning_address`, 'denied'],
        [API_ROLE, `SELECT * FROM spark_lightning_address`, 'ok'],
        [API_ROLE, insertRow({}), 'denied'],
        [API_ROLE, `UPDATE spark_lightning_address SET status = 'registered', registered_at = now()`, 'denied'],
        [API_ROLE, `DELETE FROM spark_lightning_address`, 'denied'],
      ];
      for (const [role, sql, expected] of checks) {
        const result = await tryAs(owner, role, sql);
        const outcome = result === 'ok' ? 'ok' : result.includes('permission denied') ? 'denied' : result;
        expect({ role, sql, outcome }).toEqual({ role, sql, outcome: expected });
      }
    });

    it('lets the sync service write sign requests of the job address, bound to the row', async () => {
      const [row] = await sync.query(`${insertRow({})} RETURNING id`);
      await sync.query(
        `INSERT INTO spark_sign_request (wallet_account_id, job, job_ref, signer, method, request, expires_at)
         VALUES ($1, 'address', $2, 'spark', 'signMessage', '{}', now() + interval '1 minute')`,
        [ACCOUNT, row.id],
      );
      expect(await new SparkStore(api).pendingSignRequests(ACCOUNT, 20)).toMatchObject([
        { job: 'address', jobRef: row.id, method: 'signMessage' },
      ]);
    });
  });

  describe('table', () => {
    it('has exactly the columns of the design, section 7', async () => {
      const columns = await owner.query(
        `SELECT column_name AS name, data_type AS type, is_nullable AS nullable FROM information_schema.columns
         WHERE table_name = $1 ORDER BY ordinal_position`,
        [SPARK_LIGHTNING_ADDRESS_TABLE],
      );
      expect(columns).toEqual([
        { name: 'id', type: 'uuid', nullable: 'NO' },
        { name: 'wallet_account_id', type: 'uuid', nullable: 'NO' },
        { name: 'identity_public_key', type: 'text', nullable: 'NO' },
        { name: 'domain', type: 'text', nullable: 'NO' },
        { name: 'name', type: 'text', nullable: 'NO' },
        { name: 'status', type: 'text', nullable: 'NO' },
        { name: 'error_code', type: 'text', nullable: 'YES' },
        { name: 'attempts', type: 'integer', nullable: 'NO' },
        { name: 'next_attempt_at', type: 'timestamp with time zone', nullable: 'YES' },
        { name: 'registered_at', type: 'timestamp with time zone', nullable: 'YES' },
        { name: 'updated_at', type: 'timestamp with time zone', nullable: 'NO' },
      ]);
    });

    it('starts a row as requested, with no attempt and no error', async () => {
      const [row] = await sync.query(`${insertRow({})} RETURNING *`);
      expect(row).toMatchObject({
        status: 'requested',
        error_code: null,
        attempts: 0,
        next_attempt_at: null,
        registered_at: null,
      });
      expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row.updated_at).toBeInstanceOf(Date);
    });

    it.each([
      ['an identity that is not a compressed key', { identity_public_key: `'04${'ab'.repeat(32)}'` }],
      ['an upper-case identity', { identity_public_key: `'02${'AB'.repeat(32)}'` }],
      ['an upper-case domain', { domain: `'Example.com'` }],
      ['a domain with a scheme', { domain: `'https://example.com'` }],
      ['an empty domain', { domain: `''` }],
      ['a domain with an empty label', { domain: `'a..b'` }],
      ['a label that ends with a hyphen', { domain: `'foo-.example'` }],
      ['a label that starts with a hyphen', { domain: `'foo.-example'` }],
      ['a label of 64 characters', { domain: `'${'a'.repeat(64)}.example'` }],
      ['a domain of 254 characters', { domain: `'${LONG_LABELS}.${'a'.repeat(62)}'` }],
      ['a name of 15 characters', { name: `'${NAME.slice(1)}'` }],
      ['a name of 17 characters', { name: `'${NAME}0'` }],
      ['an upper-case name', { name: `'${NAME.toUpperCase()}'` }],
      ['another status', { status: `'pending'` }],
      ['a registered row without registered_at', { status: `'registered'` }],
      ['a failed row without a code', { status: `'failed'` }],
      ['a code with free text', { status: `'failed'`, error_code: `'The server said no'` }],
      ['negative attempts', { attempts: '-1' }],
      ['an unknown account', { wallet_account_id: `'00000000-0000-4000-8000-0000000000ff'` }],
    ])('refuses %s', async (_label, columns) => {
      expect(await tryAs(owner, undefined, insertRow(columns))).not.toBe('ok');
    });

    it.each([
      ['a registered row', { status: `'registered'`, registered_at: 'now()' }],
      ['a failed row with a code', { status: `'failed'`, error_code: `'name-taken'`, attempts: '1' }],
      ['a requested row that keeps its last code', { error_code: `'sign-timeout'`, next_attempt_at: 'now()' }],
      ['a single-label domain', { domain: `'localhost'` }],
      ['a label of 63 characters with inner hyphens', { domain: `'a-${'b'.repeat(59)}-c.example'` }],
      ['a domain of 253 characters', { domain: `'${LONG_LABELS}.${'a'.repeat(61)}'` }],
    ])('accepts %s', async (_label, columns) => {
      expect(await tryAs(owner, undefined, insertRow(columns))).toBe('ok');
    });

    it('keeps one row per domain and identity', async () => {
      await sync.query(insertRow({}));
      const duplicate = await tryAs(owner, undefined, insertRow({ wallet_account_id: `'${OTHER}'` }));
      expect(duplicate).toContain(SPARK_LIGHTNING_ADDRESS_IDENTITY_KEY);
      expect(await tryAs(owner, undefined, insertRow({ domain: `'other.example.com'` }))).toBe('ok');
    });

    it('stores a colliding name of another identity as requested, and refuses only a second registered one', async () => {
      await sync.query(insertRow({ status: `'registered'`, registered_at: 'now()' }));
      const second = { identity_public_key: `'${OTHER_IDENTITY}'`, wallet_account_id: `'${OTHER}'` };
      expect(await tryAs(owner, SYNC_ROLE, insertRow(second))).toBe('ok');
      expect(
        await tryAs(owner, SYNC_ROLE, insertRow({ ...second, status: `'failed'`, error_code: `'name-taken'` })),
      ).toBe('ok');
      expect(
        await tryAs(owner, SYNC_ROLE, insertRow({ ...second, status: `'registered'`, registered_at: 'now()' })),
      ).toContain(SPARK_LIGHTNING_ADDRESS_NAME_INDEX);
    });

    it('accepts every job of a sign request, address included, and nothing else', async () => {
      const insert = (job: string) =>
        `INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at)
         VALUES ('${ACCOUNT}', '${job}', 'spark', 'signMessage', '{}', now())`;
      expect([...SPARK_SIGN_JOBS]).toEqual(['session', 'claim', 'receive', 'send', 'address']);
      for (const job of SPARK_SIGN_JOBS) {
        expect(await tryAs(owner, SYNC_ROLE, insert(job))).toBe('ok');
      }
      expect(await tryAs(owner, SYNC_ROLE, insert('lnurl'))).toContain('spark_sign_request_job_check');
    });

    it('removes the rows of an account with the account', async () => {
      const removed = '00000000-0000-4000-8000-0000000000a9';
      await owner.query('INSERT INTO wallet_account (id) VALUES ($1)', [removed]);
      await sync.query(insertRow({ wallet_account_id: `'${removed}'` }));
      await owner.query('DELETE FROM wallet_account WHERE id = $1', [removed]);
      expect(await owner.query(`SELECT count(*)::int AS n FROM spark_lightning_address`)).toEqual([{ n: 0 }]);
    });
  });

  describe('the read of GET /v1/wallet/spark/lightning-address', () => {
    async function storeSparkAddress(account: string): Promise<void> {
      await owner.query(`INSERT INTO passkey_address (wallet_account_id, chain, address) VALUES ($1, 'spark', $2)`, [
        account,
        VALID_SPARK_ADDRESS,
      ]);
    }

    it('answers pending without an id before the account has a Spark address or a row', async () => {
      await sync.query(insertRow({}));
      expect(await service.read(OTHER)).toEqual({ status: 'pending' });
      await storeSparkAddress(OTHER);
      // The row of the identity belongs to another account until the sync service moves it at a session.
      expect(await service.read(OTHER)).toEqual({ status: 'pending' });
    });

    it('answers the row of the identity of the account through its states', async () => {
      await storeSparkAddress(ACCOUNT);
      expect(await service.read(ACCOUNT)).toEqual({ status: 'pending' });
      // A row of another identity of the account is not the one of its current Spark address.
      await sync.query(
        insertRow({
          identity_public_key: `'${OTHER_IDENTITY}'`,
          name: `'fedcba9876543210'`,
          status: `'registered'`,
          registered_at: 'now()',
        }),
      );
      expect(await service.read(ACCOUNT)).toEqual({ status: 'pending' });

      const [row] = await sync.query(`${insertRow({})} RETURNING id`);
      expect(await service.read(ACCOUNT)).toEqual({ status: 'pending', id: row.id });

      await sync.query(
        `UPDATE spark_lightning_address SET status = 'failed', error_code = 'unreachable', attempts = 1,
           next_attempt_at = now() + interval '1 minute', updated_at = now() WHERE id = $1`,
        [row.id],
      );
      expect(await service.read(ACCOUNT)).toEqual({ status: 'failed', errorCode: 'unreachable' });

      await sync.query(
        `UPDATE spark_lightning_address SET status = 'registered', error_code = NULL, registered_at = now(),
           updated_at = now() WHERE id = $1`,
        [row.id],
      );
      expect(await service.read(ACCOUNT)).toEqual({ status: 'registered', address: `${NAME}@${DOMAIN}` });
    });

    it('answers the most recently changed row when the identity has rows of several domains', async () => {
      await storeSparkAddress(ACCOUNT);
      await sync.query(
        insertRow({
          domain: `'old.example.com'`,
          status: `'registered'`,
          registered_at: 'now()',
          updated_at: `now() - interval '1 day'`,
        }),
      );
      await sync.query(insertRow({ status: `'registered'`, registered_at: 'now()' }));
      expect(await service.read(ACCOUNT)).toEqual({ status: 'registered', address: `${NAME}@${DOMAIN}` });
    });

    // CONTRIBUTING.md, "Password accounts are equal to PRF accounts", point 5: the route needs no key, so an account
    // with seedProtection `password` gets exactly the answer of one with `prf`.
    it('answers a password account exactly as a prf account', async () => {
      const password = '00000000-0000-4000-8000-0000000000b1';
      await owner.query(`INSERT INTO wallet_account (id, seed_protection) VALUES ($1, 'password')`, [password]);
      // ACCOUNT keeps the column default `prf`.
      const protections = await owner.query(
        `SELECT seed_protection FROM wallet_account WHERE id = ANY($1) ORDER BY seed_protection DESC`,
        [[ACCOUNT, password]],
      );
      expect(protections).toEqual([{ seed_protection: 'prf' }, { seed_protection: 'password' }]);
      const views: unknown[] = [];
      for (const account of [ACCOUNT, password]) {
        await storeSparkAddress(account);
        await sync.query(
          insertRow({ wallet_account_id: `'${account}'`, status: `'registered'`, registered_at: 'now()' }),
        );
        views.push(await service.read(account));
        await owner.query(`DELETE FROM spark_lightning_address`);
        await owner.query(`DELETE FROM passkey_address`);
      }
      expect(views).toEqual([
        { status: 'registered', address: `${NAME}@${DOMAIN}` },
        { status: 'registered', address: `${NAME}@${DOMAIN}` },
      ]);
      await owner.query('DELETE FROM wallet_account WHERE id = $1', [password]);
    });
  });

  it('migrates down and up again; down removes the sign requests of the job address', async () => {
    const [row] = await sync.query(`${insertRow({})} RETURNING id`);
    for (const job of ['address', 'claim']) {
      await sync.query(
        `INSERT INTO spark_sign_request (wallet_account_id, job, job_ref, signer, method, request, expires_at)
         VALUES ($1, $2, $3, 'spark', 'signMessage', '{}', now())`,
        [ACCOUNT, job, row.id],
      );
    }
    while ((await owner.query(`SELECT 1 FROM "migrations" WHERE "name" LIKE 'SparkLightningAddress%'`)).length > 0) {
      await owner.undoLastMigration();
    }
    expect(await owner.query(`SELECT to_regclass($1) AS t`, [SPARK_LIGHTNING_ADDRESS_TABLE])).toEqual([{ t: null }]);
    expect(await owner.query(`SELECT job FROM spark_sign_request`)).toEqual([{ job: 'claim' }]);
    expect(
      await tryAs(
        owner,
        undefined,
        `INSERT INTO spark_sign_request (wallet_account_id, job, signer, method, request, expires_at)
         VALUES ('${ACCOUNT}', 'address', 'spark', 'signMessage', '{}', now())`,
      ),
    ).toContain('spark_sign_request_job_check');

    await owner.runMigrations();
    expect(await tryAs(owner, API_ROLE, `SELECT * FROM "${SPARK_LIGHTNING_ADDRESS_TABLE}"`)).toBe('ok');
    expect(await tryAs(owner, SYNC_ROLE, insertRow({}))).toBe('ok');
  });
});
