import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import {
  WALLET_CURRENCIES,
  WalletSettingsNames1799170000000,
} from '../../src/migrations/1799170000000-WalletSettingsNames';
import { WalletSettingsService } from '../../src/wallet-settings/wallet-settings.service';
import { freshSchema, testDatabaseUrl } from '../sync/support/database';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e3';
const OTHER = '00000000-0000-4000-8000-0000000000e4';

function roleUrl(role: string): string {
  const url = new URL(testDatabaseUrl());
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return `${(error as any).getStatus()} ${(error as any).getResponse().code}`;
  }
  throw new Error('Expected a refusal');
}

describe('the settings of a wallet account in the database (README, "Wallet settings")', () => {
  let owner: DataSource;
  let api: DataSource;
  let service: WalletSettingsService;

  beforeAll(async () => {
    owner = await freshSchema();
    api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
    await api.initialize();
    service = new WalletSettingsService(api);
  });

  afterAll(async () => {
    await api?.destroy();
    await owner?.destroy();
  });

  beforeEach(async () => {
    await owner.query(`TRUNCATE "wallet_account" CASCADE`);
    await owner.query(`INSERT INTO "wallet_account" ("id") VALUES ($1), ($2)`, [ACCOUNT, OTHER]);
  });

  const rows = () =>
    owner.query(`SELECT "wallet_account_id" AS "account", "currency" FROM "wallet_account_setting" ORDER BY 1`);

  it('answers CHF for an account that never changed its settings, and writes nothing', async () => {
    expect(await service.get(ACCOUNT)).toEqual({ currency: 'CHF' });
    expect(await rows()).toEqual([]);
  });

  it('stores the display currency of each account on its own, and changes it again', async () => {
    expect(await service.update(ACCOUNT, { currency: 'EUR' })).toEqual({ currency: 'EUR' });
    expect(await service.get(ACCOUNT)).toEqual({ currency: 'EUR' });
    expect(await service.get(OTHER)).toEqual({ currency: 'CHF' });
    const [{ updated: first }] = await owner.query(
      `SELECT "updated_at" AS "updated" FROM "wallet_account_setting" WHERE "wallet_account_id" = $1`,
      [ACCOUNT],
    );
    expect(await service.update(ACCOUNT, { currency: 'USD' })).toEqual({ currency: 'USD' });
    expect(await service.update(OTHER, { currency: 'CHF' })).toEqual({ currency: 'CHF' });
    expect(await rows()).toEqual([
      { account: ACCOUNT, currency: 'USD' },
      { account: OTHER, currency: 'CHF' },
    ]);
    const [{ updated: second }] = await owner.query(
      `SELECT "updated_at" AS "updated" FROM "wallet_account_setting" WHERE "wallet_account_id" = $1`,
      [ACCOUNT],
    );
    expect(second.getTime()).toBeGreaterThanOrEqual(first.getTime());
  });

  it('refuses another currency with 400 CurrencyInvalid and keeps the stored one', async () => {
    await service.update(ACCOUNT, { currency: 'EUR' });
    for (const currency of ['GBP', 'eur', '', undefined, null, 1]) {
      expect(await failure(service.update(ACCOUNT, { currency }))).toBe('400 CurrencyInvalid');
    }
    expect(await service.get(ACCOUNT)).toEqual({ currency: 'EUR' });
  });

  it('goes with its account', async () => {
    await service.update(ACCOUNT, { currency: 'USD' });
    await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [ACCOUNT]);
    expect(await rows()).toEqual([]);
  });

  it('holds only the three currencies and one row per account', async () => {
    expect(WALLET_CURRENCIES).toEqual(['CHF', 'EUR', 'USD']);
    await expect(
      owner.query(`INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency") VALUES ($1, 'GBP')`, [
        ACCOUNT,
      ]),
    ).rejects.toThrow('CHK_wallet_account_setting_currency');
    await owner.query(`INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency") VALUES ($1, 'EUR')`, [
      ACCOUNT,
    ]);
    await expect(
      owner.query(`INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency") VALUES ($1, 'USD')`, [
        ACCOUNT,
      ]),
    ).rejects.toThrow('PK_wallet_account_setting');
  });

  it('lets the endpoints read, insert, and update the settings, and the sync service nothing', async () => {
    const asRole = async (role: string, sql: string) => {
      const runner = owner.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`SET LOCAL ROLE "${role}"`);
        await runner.query(sql);
        return 'ok';
      } catch (error) {
        return (error as Error).message;
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
    };
    const insert = `INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency")
      VALUES ('${ACCOUNT}', 'EUR')`;
    expect(await asRole(API_ROLE, insert)).toBe('ok');
    expect(await asRole(API_ROLE, `SELECT * FROM "wallet_account_setting"`)).toBe('ok');
    expect(await asRole(API_ROLE, `UPDATE "wallet_account_setting" SET "currency" = 'USD'`)).toBe('ok');
    expect(await asRole(API_ROLE, `DELETE FROM "wallet_account_setting"`)).toContain('permission denied');
    expect(await asRole(SYNC_ROLE, `SELECT * FROM "wallet_account_setting"`)).toContain('permission denied');
    expect(await asRole(SYNC_ROLE, insert)).toContain('permission denied');
    // The name of a wallet: the endpoints update it, the sync service does not read the wallets.
    expect(await asRole(API_ROLE, `UPDATE "account_wallet" SET "name" = NULL`)).toBe('ok');
    expect(await asRole(SYNC_ROLE, `SELECT "name" FROM "account_wallet"`)).toContain('permission denied');
  });

  it('goes down and up again', async () => {
    await service.update(ACCOUNT, { currency: 'EUR' });
    const migration = new WalletSettingsNames1799170000000();
    const runner = owner.createQueryRunner();
    const state = async () =>
      (
        await owner.query(
          `SELECT to_regclass('wallet_account_setting') AS "table",
             (SELECT count(*)::int FROM information_schema.columns
              WHERE "table_name" = 'account_wallet' AND "column_name" = 'name') AS "names"`,
        )
      )[0];
    try {
      await migration.down(runner);
      expect(await state()).toEqual({ table: null, names: 0 });
      // A second rollback finds nothing to remove.
      await migration.down(runner);
      await migration.up(runner);
      expect(await state()).toEqual({ table: 'wallet_account_setting', names: 1 });
    } finally {
      await runner.release();
    }
    expect(await service.get(ACCOUNT)).toEqual({ currency: 'CHF' });
    expect(await service.update(ACCOUNT, { currency: 'USD' })).toEqual({ currency: 'USD' });
  });
});
