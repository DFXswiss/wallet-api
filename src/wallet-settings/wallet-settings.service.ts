import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WALLET_CURRENCIES } from '../migrations/1799170000000-WalletSettingsNames';

export type WalletCurrency = (typeof WALLET_CURRENCIES)[number];

/** The settings of a wallet account, as `GET` and `POST /v1/wallet/settings` answer them. */
export type WalletSettings = { currency: WalletCurrency };

/** The display currency of an account without a stored setting. */
export const DEFAULT_WALLET_CURRENCY: WalletCurrency = 'CHF';

/** Reads the stored settings of one account; no row for an account that never changed them. */
export const READ_SETTINGS_SQL = `SELECT "currency" FROM "wallet_account_setting" WHERE "wallet_account_id" = $1`;

/** Stores the display currency of one account: the first change inserts its row, every later one updates it. */
export const WRITE_SETTINGS_SQL = `INSERT INTO "wallet_account_setting" ("wallet_account_id", "currency")
VALUES ($1, $2)
ON CONFLICT ("wallet_account_id") DO UPDATE SET "currency" = EXCLUDED."currency", "updated_at" = now()
RETURNING "currency"`;

function isCurrency(value: unknown): value is WalletCurrency {
  return typeof value === 'string' && (WALLET_CURRENCIES as readonly string[]).includes(value);
}

/**
 * The settings of a wallet account (feature `walletSettings`, README.md "Wallet settings"): today its display currency,
 * which the device kept before (owner decision of 2026-12-12: the device stores no wallet data). Reads and writes only
 * `wallet_account_setting` of this service's database.
 */
@Injectable()
export class WalletSettingsService {
  constructor(private readonly dataSource: DataSource) {}

  /** The settings of the account; `CHF` while it has stored none. */
  async get(walletAccountId: string): Promise<WalletSettings> {
    // The check of the column holds only the three currencies.
    const [row] = (await this.dataSource.query(READ_SETTINGS_SQL, [walletAccountId])) as { currency: WalletCurrency }[];
    return { currency: row?.currency ?? DEFAULT_WALLET_CURRENCY };
  }

  /** Stores the display currency of the account: `CHF`, `EUR`, or `USD` exactly, else 400 `CurrencyInvalid`. */
  async update(walletAccountId: string, body: { currency?: unknown }): Promise<WalletSettings> {
    const currency = body.currency;
    if (!isCurrency(currency)) {
      throw walletError(400, 'CurrencyInvalid');
    }
    const [row] = (await this.dataSource.query(WRITE_SETTINGS_SQL, [walletAccountId, currency])) as {
      currency: WalletCurrency;
    }[];
    return { currency: row.currency };
  }
}
