import { DataSource } from 'typeorm';
import { API_ROLE, SYNC_ROLE } from '../../src/database/database-roles';
import {
  WALLET_CURRENCIES,
  WalletSettingsNames1799170000000,
} from '../../src/migrations/1799170000000-WalletSettingsNames';
import {
  NETWORK_MODE_NEEDS_EXPERT_MODE,
  WALLET_NETWORK_MODES,
  WalletExpertNetworkMode1799284000000,
} from '../../src/migrations/1799284000000-WalletExpertNetworkMode';
import { WRITE_SETTINGS_SQL, WalletSettingsService } from '../../src/wallet-settings/wallet-settings.service';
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

const DEFAULTS = { currency: 'CHF', expertMode: false, networkMode: 'mainnet' };
const EXPERT_TESTNET = { currency: 'CHF', expertMode: true, networkMode: 'testnet' };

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
    // CONTRIBUTING.md "Password accounts are equal to PRF accounts": the settings need no key, so ACCOUNT is a PRF
    // account and OTHER a password account, and the test below runs the settings for both.
    await owner.query(`INSERT INTO "wallet_account" ("id", "seed_protection") VALUES ($1, 'prf'), ($2, 'password')`, [
      ACCOUNT,
      OTHER,
    ]);
  });

  const rows = () =>
    owner.query(
      `SELECT "wallet_account_id" AS "account", "currency", "expert_mode", "network_mode"
       FROM "wallet_account_setting" ORDER BY 1`,
    );

  it('answers the defaults for an account that never changed its settings, and writes nothing', async () => {
    expect(await service.get(ACCOUNT)).toEqual(DEFAULTS);
    expect(await rows()).toEqual([]);
  });

  it('stores the display currency of each account on its own, and changes it again', async () => {
    expect(await service.update(ACCOUNT, { currency: 'EUR' })).toEqual({ ...DEFAULTS, currency: 'EUR' });
    expect(await service.get(ACCOUNT)).toEqual({ ...DEFAULTS, currency: 'EUR' });
    expect(await service.get(OTHER)).toEqual(DEFAULTS);
    const [{ updated: first }] = await owner.query(
      `SELECT "updated_at" AS "updated" FROM "wallet_account_setting" WHERE "wallet_account_id" = $1`,
      [ACCOUNT],
    );
    expect(await service.update(ACCOUNT, { currency: 'USD' })).toEqual({ ...DEFAULTS, currency: 'USD' });
    expect(await service.update(OTHER, { currency: 'CHF' })).toEqual(DEFAULTS);
    expect(await rows()).toEqual([
      { account: ACCOUNT, currency: 'USD', expert_mode: false, network_mode: 'mainnet' },
      { account: OTHER, currency: 'CHF', expert_mode: false, network_mode: 'mainnet' },
    ]);
    const [{ updated: second }] = await owner.query(
      `SELECT "updated_at" AS "updated" FROM "wallet_account_setting" WHERE "wallet_account_id" = $1`,
      [ACCOUNT],
    );
    expect(second.getTime()).toBeGreaterThanOrEqual(first.getTime());
  });

  it('refuses another currency with 400 CurrencyInvalid and keeps the stored one', async () => {
    await service.update(ACCOUNT, { currency: 'EUR' });
    for (const currency of ['GBP', 'eur', '', null, 1]) {
      expect(await failure(service.update(ACCOUNT, { currency }))).toBe('400 CurrencyInvalid');
    }
    expect(await failure(service.update(ACCOUNT, { currency: undefined }))).toBe('400 SettingsEmpty');
    expect(await service.get(ACCOUNT)).toEqual({ ...DEFAULTS, currency: 'EUR' });
  });

  it('changes only the fields a change names', async () => {
    await service.update(ACCOUNT, { currency: 'USD' });
    expect(await service.update(ACCOUNT, { expertMode: true })).toEqual({
      ...DEFAULTS,
      currency: 'USD',
      expertMode: true,
    });
    expect(await service.update(ACCOUNT, { networkMode: 'testnet' })).toEqual({
      currency: 'USD',
      expertMode: true,
      networkMode: 'testnet',
    });
    expect(await service.update(ACCOUNT, { currency: 'EUR' })).toEqual({
      currency: 'EUR',
      expertMode: true,
      networkMode: 'testnet',
    });
    expect(await service.update(ACCOUNT, { networkMode: 'mainnet' })).toEqual({
      currency: 'EUR',
      expertMode: true,
      networkMode: 'mainnet',
    });
    expect(await service.get(OTHER)).toEqual(DEFAULTS);
  });

  it('stores a first change of the expert or the network mode alone with the defaults of the other fields', async () => {
    expect(await service.update(ACCOUNT, { expertMode: true })).toEqual({ ...DEFAULTS, expertMode: true });
    expect(await service.update(OTHER, { networkMode: 'mainnet' })).toEqual(DEFAULTS);
    expect(await rows()).toEqual([
      { account: ACCOUNT, currency: 'CHF', expert_mode: true, network_mode: 'mainnet' },
      { account: OTHER, currency: 'CHF', expert_mode: false, network_mode: 'mainnet' },
    ]);
  });

  it('turns the expert mode and testnet on in one change, also for an account without a row', async () => {
    expect(await service.update(ACCOUNT, { expertMode: true, networkMode: 'testnet' })).toEqual(EXPERT_TESTNET);
    expect(await service.get(ACCOUNT)).toEqual(EXPERT_TESTNET);
  });

  it('puts the network mode back to mainnet when the expert mode goes off', async () => {
    await service.update(ACCOUNT, { currency: 'EUR', expertMode: true, networkMode: 'testnet' });
    expect(await service.update(ACCOUNT, { expertMode: false })).toEqual({ ...DEFAULTS, currency: 'EUR' });
    // Also when the change names mainnet itself, and when the account is already off.
    await service.update(ACCOUNT, { expertMode: true, networkMode: 'testnet' });
    expect(await service.update(ACCOUNT, { expertMode: false, networkMode: 'mainnet' })).toEqual({
      ...DEFAULTS,
      currency: 'EUR',
    });
    expect(await service.update(ACCOUNT, { expertMode: false })).toEqual({ ...DEFAULTS, currency: 'EUR' });
  });

  it('refuses testnet without the expert mode with 400 NetworkModeRequiresExpertMode and stores nothing', async () => {
    // No row yet: nothing is inserted.
    expect(await failure(service.update(ACCOUNT, { networkMode: 'testnet', currency: 'USD' }))).toBe(
      '400 NetworkModeRequiresExpertMode',
    );
    expect(await rows()).toEqual([]);
    // A row in the mainnet mode without the expert mode keeps everything.
    await service.update(ACCOUNT, { currency: 'EUR' });
    expect(await failure(service.update(ACCOUNT, { networkMode: 'testnet', currency: 'USD' }))).toBe(
      '400 NetworkModeRequiresExpertMode',
    );
    // The expert mode off and testnet in the same change.
    await service.update(ACCOUNT, { expertMode: true });
    expect(await failure(service.update(ACCOUNT, { expertMode: false, networkMode: 'testnet' }))).toBe(
      '400 NetworkModeRequiresExpertMode',
    );
    expect(await service.get(ACCOUNT)).toEqual({ ...DEFAULTS, currency: 'EUR', expertMode: true });
  });

  it('gives a PRF account and a password account the same settings, answers and rows', async () => {
    const steps: [Record<string, unknown>, string | object][] = [
      [{ networkMode: 'testnet' }, '400 NetworkModeRequiresExpertMode'],
      [
        { currency: 'EUR', expertMode: true },
        { currency: 'EUR', expertMode: true, networkMode: 'mainnet' },
      ],
      [{ networkMode: 'testnet' }, { currency: 'EUR', expertMode: true, networkMode: 'testnet' }],
      [{ expertMode: false }, { currency: 'EUR', expertMode: false, networkMode: 'mainnet' }],
      [{ networkMode: 'testnet' }, '400 NetworkModeRequiresExpertMode'],
    ];
    for (const account of [ACCOUNT, OTHER]) {
      expect(await service.get(account)).toEqual(DEFAULTS);
      for (const [change, expected] of steps) {
        const answer =
          typeof expected === 'string'
            ? await failure(service.update(account, change))
            : await service.update(account, change);
        expect(answer).toEqual(expected);
      }
      expect(await service.get(account)).toEqual({ ...DEFAULTS, currency: 'EUR' });
    }
    expect(await owner.query(`SELECT "seed_protection" AS "p" FROM "wallet_account" ORDER BY "id"`)).toEqual([
      { p: 'prf' },
      { p: 'password' },
    ]);
    expect(await rows()).toEqual([
      { account: ACCOUNT, currency: 'EUR', expert_mode: false, network_mode: 'mainnet' },
      { account: OTHER, currency: 'EUR', expert_mode: false, network_mode: 'mainnet' },
    ]);
  });

  it('refuses an unknown expert or network mode before the database', async () => {
    for (const [body, code] of [
      [{ expertMode: 'yes' }, '400 ExpertModeInvalid'],
      [{ networkMode: 'signet' }, '400 NetworkModeInvalid'],
      [{}, '400 SettingsEmpty'],
    ] as const) {
      expect(await failure(service.update(ACCOUNT, body))).toBe(code);
    }
    expect(await rows()).toEqual([]);
  });

  it('keeps both of two concurrent changes of different fields', async () => {
    await service.update(ACCOUNT, { currency: 'CHF', expertMode: true });
    // The first change holds the row until it commits; the second waits for it and then changes its own field of
    // the row it locked, never one it read before.
    const runner = owner.createQueryRunner();
    await runner.startTransaction();
    try {
      await runner.query(WRITE_SETTINGS_SQL, [ACCOUNT, 'USD', null, null]);
      const second = service.update(ACCOUNT, { networkMode: 'testnet' });
      await new Promise((resolve) => setTimeout(resolve, 200));
      await runner.commitTransaction();
      expect(await second).toEqual({ currency: 'USD', expertMode: true, networkMode: 'testnet' });
    } finally {
      await runner.release();
    }
    expect(await service.get(ACCOUNT)).toEqual({ currency: 'USD', expertMode: true, networkMode: 'testnet' });
  });

  it('never leaves testnet without the expert mode, also when the expert mode goes off concurrently', async () => {
    await service.update(ACCOUNT, { expertMode: true });
    const runner = owner.createQueryRunner();
    await runner.startTransaction();
    try {
      // The expert mode goes off first; testnet, started meanwhile, finds it off on the row it locks.
      await runner.query(WRITE_SETTINGS_SQL, [ACCOUNT, null, false, null]);
      const testnet = failure(service.update(ACCOUNT, { networkMode: 'testnet' }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      await runner.commitTransaction();
      expect(await testnet).toBe('400 NetworkModeRequiresExpertMode');
    } finally {
      await runner.release();
    }
    expect(await service.get(ACCOUNT)).toEqual(DEFAULTS);
  });

  it('goes with its account', async () => {
    await service.update(ACCOUNT, { currency: 'USD', expertMode: true });
    await owner.query(`DELETE FROM "wallet_account" WHERE "id" = $1`, [ACCOUNT]);
    expect(await rows()).toEqual([]);
  });

  it('holds only the known values, testnet only with the expert mode, and one row per account', async () => {
    expect(WALLET_CURRENCIES).toEqual(['CHF', 'EUR', 'USD']);
    expect(WALLET_NETWORK_MODES).toEqual(['mainnet', 'testnet']);
    const insert = (values: string) =>
      owner.query(
        `INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency", "expert_mode", "network_mode")
         VALUES ($1, ${values})`,
        [ACCOUNT],
      );
    await expect(insert(`'GBP', false, 'mainnet'`)).rejects.toThrow('CHK_wallet_account_setting_currency');
    await expect(insert(`'CHF', true, 'regtest'`)).rejects.toThrow('CHK_wallet_account_setting_network_mode');
    await expect(insert(`'CHF', false, 'testnet'`)).rejects.toThrow(NETWORK_MODE_NEEDS_EXPERT_MODE);
    await expect(insert(`'CHF', NULL, 'mainnet'`)).rejects.toThrow('null value');
    await insert(`'EUR', true, 'testnet'`);
    await expect(
      owner.query(`UPDATE "wallet_account_setting" SET "expert_mode" = false WHERE "wallet_account_id" = $1`, [
        ACCOUNT,
      ]),
    ).rejects.toThrow(NETWORK_MODE_NEEDS_EXPERT_MODE);
    await expect(insert(`'USD', true, 'mainnet'`)).rejects.toThrow('PK_wallet_account_setting');
    // A row of the currency alone, as the first migration stored it, gets the defaults of the new columns.
    await owner.query(`INSERT INTO "wallet_account_setting" ("wallet_account_id") VALUES ($1)`, [OTHER]);
    expect(await service.get(OTHER)).toEqual(DEFAULTS);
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
    const insert = `INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency", "expert_mode", "network_mode")
      VALUES ('${ACCOUNT}', 'EUR', true, 'testnet')`;
    expect(await asRole(API_ROLE, insert)).toBe('ok');
    expect(await asRole(API_ROLE, `SELECT * FROM "wallet_account_setting"`)).toBe('ok');
    expect(await asRole(API_ROLE, `UPDATE "wallet_account_setting" SET "currency" = 'USD', "expert_mode" = true`)).toBe(
      'ok',
    );
    expect(await asRole(API_ROLE, `DELETE FROM "wallet_account_setting"`)).toContain('permission denied');
    expect(await asRole(SYNC_ROLE, `SELECT * FROM "wallet_account_setting"`)).toContain('permission denied');
    expect(await asRole(SYNC_ROLE, insert)).toContain('permission denied');
    // The name of a wallet: the endpoints update it, the sync service does not read the wallets.
    expect(await asRole(API_ROLE, `UPDATE "account_wallet" SET "name" = NULL`)).toBe('ok');
    expect(await asRole(SYNC_ROLE, `SELECT "name" FROM "account_wallet"`)).toContain('permission denied');
  });

  it('goes down and up again', async () => {
    await service.update(ACCOUNT, { currency: 'EUR', expertMode: true, networkMode: 'testnet' });
    const first = new WalletSettingsNames1799170000000();
    const modes = new WalletExpertNetworkMode1799284000000();
    const runner = owner.createQueryRunner();
    const state = async () =>
      (
        await owner.query(
          `SELECT to_regclass('wallet_account_setting') AS "table",
             (SELECT count(*)::int FROM information_schema.columns
              WHERE "table_name" = 'account_wallet' AND "column_name" = 'name') AS "names",
             (SELECT count(*)::int FROM information_schema.columns
              WHERE "table_name" = 'wallet_account_setting' AND "column_name" IN ('expert_mode', 'network_mode')) AS "modes"`,
        )
      )[0];
    try {
      // The modes go first: the account keeps its currency and is back in the mainnet mode.
      await modes.down(runner);
      expect(await state()).toEqual({ table: 'wallet_account_setting', names: 1, modes: 0 });
      expect(await owner.query(`SELECT "currency" FROM "wallet_account_setting"`)).toEqual([{ currency: 'EUR' }]);
      // A second rollback finds nothing to remove.
      await modes.down(runner);
      await first.down(runner);
      expect(await state()).toEqual({ table: null, names: 0, modes: 0 });
      await first.down(runner);
      await first.up(runner);
      await owner.query(`INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency") VALUES ($1, 'USD')`, [
        OTHER,
      ]);
      await modes.up(runner);
      expect(await state()).toEqual({ table: 'wallet_account_setting', names: 1, modes: 2 });
    } finally {
      await runner.release();
    }
    // A row stored before the modes gets their defaults.
    expect(await service.get(OTHER)).toEqual({ ...DEFAULTS, currency: 'USD' });
    expect(await service.get(ACCOUNT)).toEqual(DEFAULTS);
    expect(await service.update(ACCOUNT, { currency: 'USD' })).toEqual({ ...DEFAULTS, currency: 'USD' });
  });
});
