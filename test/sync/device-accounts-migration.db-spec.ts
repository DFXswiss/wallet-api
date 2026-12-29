import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import { DeviceAccounts1799470000000 } from '../../src/migrations/1799470000000-DeviceAccounts';
import { freshSchema } from './support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const WALLET = '00000000-0000-4000-8000-0000000000e2';

const present = async (source: DataSource) => {
  const [row] = await source.query(
    `SELECT to_regclass('account_wallet_binding') IS NOT NULL AS "binding",
            to_regclass('key_proof_challenge') IS NOT NULL AS "challenge",
            (SELECT count(*)::int FROM information_schema.columns
             WHERE ("table_name", "column_name") IN (('account_wallet', 'scanned_at'),
               ('btc_address_owner', 'account_wallet_id'), ('account_wallet_address', 'public_key'))) AS "columns",
            to_regclass('"IDX_account_wallet_address_key_missing"') IS NOT NULL AS "index"`,
  );
  return row;
};

const privileges = (source: DataSource, role: string, table: string): Promise<string[]> =>
  source
    .query(
      `SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) AS p WHERE has_table_privilege($1, $2, p)`,
      [role, table],
    )
    .then((rows: { p: string }[]) => rows.map((row) => row.p));

const columnUpdate = async (
  source: DataSource,
  table: string,
  column: string,
  role: string = API_ROLE,
): Promise<boolean> => {
  const [row] = await source.query(`SELECT has_column_privilege($1, $2, $3, 'UPDATE') AS "may"`, [role, table, column]);
  return row.may;
};

const owned = (source: DataSource) =>
  source
    .query(`SELECT "address" FROM "btc_address_owner" ORDER BY "address"`)
    .then((rows) => rows.map((row: { address: string }) => row.address));

describe('migration DeviceAccounts1799470000000', () => {
  let source: DataSource;

  beforeAll(async () => {
    source = await freshSchema();
    await source.query(`INSERT INTO "wallet_account" ("id") VALUES ($1)`, [ACCOUNT]);
    await source.query(
      `INSERT INTO "account_wallet" ("id", "wallet_account_id", "kind", "blockchain", "descriptor", "account_key")
       VALUES ($1, $2, 'xpub', 'BitcoinRegtest', 'wpkh(key)', 'key')`,
      [WALLET, ACCOUNT],
    );
  });

  afterAll(async () => {
    await source?.destroy();
  });

  it('gives wallet-api what a proof needs and the sync service none of the new tables', async () => {
    expect(await privileges(source, API_ROLE, 'account_wallet_binding')).toEqual(['SELECT', 'INSERT', 'UPDATE']);
    expect(await privileges(source, API_ROLE, 'key_proof_challenge')).toEqual(['SELECT', 'INSERT', 'DELETE']);
    for (const table of ['account_wallet_binding', 'key_proof_challenge']) {
      expect(await privileges(source, SYNC_ROLE, table)).toEqual([]);
    }
    expect(await columnUpdate(source, 'account_wallet', 'scanned_at')).toBe(true);
    expect(await columnUpdate(source, 'account_wallet', 'descriptor')).toBe(false);
    expect(await columnUpdate(source, 'btc_address_owner', 'account_wallet_id')).toBe(true);
    expect(await columnUpdate(source, 'btc_address_owner', 'wallet_account_id')).toBe(true);
    expect(await columnUpdate(source, 'btc_address_owner', 'address')).toBe(false);
  });

  it('lets the sync service alone add the public key of an address, and nothing else of the row', async () => {
    expect(await columnUpdate(source, 'account_wallet_address', 'public_key', SYNC_ROLE)).toBe(true);
    expect(await columnUpdate(source, 'account_wallet_address', 'address', SYNC_ROLE)).toBe(false);
    expect(await columnUpdate(source, 'account_wallet_address', 'public_key')).toBe(false);
    expect(await privileges(source, SYNC_ROLE, 'account_wallet_address')).toEqual(['SELECT']);
  });

  it('takes only a compressed public key in lower-case hex, or none', async () => {
    const insert = (address: string, key: string | null) =>
      source.query(
        `INSERT INTO "account_wallet_address" ("wallet_id", "wallet_account_id", "blockchain", "address", "script_type",
           "public_key") VALUES ($1, $2, 'BitcoinRegtest', $3, 'wpkh', $4)`,
        [WALLET, ACCOUNT, address, key],
      );
    await insert('keyed', `02${'ab'.repeat(32)}`);
    await insert('keyless', null);
    for (const key of [`02${'AB'.repeat(32)}`, `04${'ab'.repeat(32)}`, `02${'ab'.repeat(31)}`]) {
      await expect(insert('refused', key)).rejects.toThrow('CHK_account_wallet_address_public_key');
    }
  });

  it('takes only a nonce of 32 lower-case hex characters', async () => {
    const insert = (nonce: string) =>
      source.query(
        `INSERT INTO "key_proof_challenge" ("wallet_account_id", "blockchain", "descriptor", "nonce", "expires_at")
         VALUES ($1, 'BitcoinRegtest', 'wpkh(key)', $2, now())`,
        [ACCOUNT, nonce],
      );
    await insert('0a'.repeat(16));
    await expect(insert('0A'.repeat(16))).rejects.toThrow('CHK_key_proof_challenge_nonce');
  });

  it('goes down, without an ownership that came from a binding, and up again', async () => {
    await source.query(
      `INSERT INTO "btc_address_owner" ("blockchain", "address", "wallet_account_id", "account_wallet_id")
       VALUES ('BitcoinRegtest', 'bound', $1, $2), ('BitcoinRegtest', 'spent', $1, NULL)`,
      [ACCOUNT, WALLET],
    );
    const runner = source.createQueryRunner();
    try {
      await new DeviceAccounts1799470000000().down(runner);
      expect(await present(source)).toEqual({ binding: false, challenge: false, columns: 0, index: false });
      expect(await owned(source)).toEqual(['spent']);
      expect(await columnUpdate(source, 'btc_address_owner', 'wallet_account_id')).toBe(false);
      await new DeviceAccounts1799470000000().up(runner);
      expect(await present(source)).toEqual({ binding: true, challenge: true, columns: 3, index: true });
      expect(await columnUpdate(source, 'account_wallet_address', 'public_key', SYNC_ROLE)).toBe(true);
      expect(await owned(source)).toEqual(['spent']);
    } finally {
      await runner.release();
    }
  });
});
