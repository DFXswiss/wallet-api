import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { walletError } from '../common/wallet-error';
import { WALLET_CURRENCIES } from '../migrations/1799170000000-WalletSettingsNames';
import {
  NETWORK_MODE_NEEDS_EXPERT_MODE,
  WALLET_NETWORK_MODES,
} from '../migrations/1799284000000-WalletExpertNetworkMode';

export type WalletCurrency = (typeof WALLET_CURRENCIES)[number];
export type WalletNetworkMode = (typeof WALLET_NETWORK_MODES)[number];

/** The settings of a wallet account, as `GET` and `POST /v1/wallet/settings` answer them. */
export type WalletSettings = { currency: WalletCurrency; expertMode: boolean; networkMode: WalletNetworkMode };

/** The fields of a change: any of the settings, at least one. */
export const WALLET_SETTINGS_FIELDS = ['currency', 'expertMode', 'networkMode'] as const;

/** The settings of an account without a stored row (and the defaults of the columns of a row). */
export const DEFAULT_WALLET_SETTINGS: Readonly<WalletSettings> = Object.freeze({
  currency: 'CHF',
  expertMode: false,
  networkMode: 'mainnet',
});

/** The display currency of an account without a stored setting. */
export const DEFAULT_WALLET_CURRENCY: WalletCurrency = DEFAULT_WALLET_SETTINGS.currency;

type SettingsRow = { currency: WalletCurrency; expert_mode: boolean; network_mode: WalletNetworkMode };

/** Reads the stored settings of one account; no row for an account that never changed them. */
export const READ_SETTINGS_SQL = `SELECT "currency", "expert_mode", "network_mode" FROM "wallet_account_setting"
WHERE "wallet_account_id" = $1`;

/**
 * Stores a change of the settings of one account in one statement: the first change inserts its row (the fields not
 * given take their defaults), every later one updates it. `$2` to `$4` are the given fields, null for one not given,
 * which keeps its stored value: the update reads the row it locked, never a value this service read before, so two
 * concurrent changes of different fields both stay. `expertMode` `false` puts the network mode back to `mainnet` in the
 * same statement, unless the change names a network mode; a `testnet` without the expert mode then fails the check
 * `NETWORK_MODE_NEEDS_EXPERT_MODE`, also when a concurrent change turned the expert mode off.
 *
 * Postgres checks the proposed row of `VALUES` against the checks before it looks for a conflict, so that row takes the
 * expert mode the account has in the statement's snapshot where the change names none: a first change to `testnet`
 * alone fails the check, and one of an account in the expert mode passes it and goes on to the update, which the check
 * judges again on the locked row. The snapshot only decides whether the statement may go on; every stored value comes
 * from the locked row.
 */
export const WRITE_SETTINGS_SQL = `INSERT INTO "wallet_account_setting" AS s
  ("wallet_account_id", "currency", "expert_mode", "network_mode")
VALUES (
  $1,
  COALESCE($2::text, 'CHF'),
  COALESCE(
    $3::boolean,
    (SELECT "expert_mode" FROM "wallet_account_setting" WHERE "wallet_account_id" = $1),
    false
  ),
  COALESCE($4::text, 'mainnet')
)
ON CONFLICT ("wallet_account_id") DO UPDATE SET
  "currency" = COALESCE($2::text, s."currency"),
  "expert_mode" = COALESCE($3::boolean, s."expert_mode"),
  "network_mode" = CASE
    WHEN $4::text IS NOT NULL THEN $4::text
    WHEN $3::boolean IS FALSE THEN 'mainnet'
    ELSE s."network_mode"
  END,
  "updated_at" = now()
RETURNING "currency", "expert_mode", "network_mode"`;

function isCurrency(value: unknown): value is WalletCurrency {
  return typeof value === 'string' && (WALLET_CURRENCIES as readonly string[]).includes(value);
}

function isNetworkMode(value: unknown): value is WalletNetworkMode {
  return typeof value === 'string' && (WALLET_NETWORK_MODES as readonly string[]).includes(value);
}

/** True for the refusal of the check that keeps the testnet mode to the expert mode. */
export function isNetworkModeWithoutExpertMode(error: unknown): boolean {
  const failure = (error as { driverError?: unknown } | null)?.driverError ?? error;
  const { code, constraint } = (failure ?? {}) as { code?: unknown; constraint?: unknown };
  return code === '23514' && constraint === NETWORK_MODE_NEEDS_EXPERT_MODE;
}

function settingsOf(row: SettingsRow): WalletSettings {
  return { currency: row.currency, expertMode: row.expert_mode, networkMode: row.network_mode };
}

/**
 * The settings of a wallet account (feature `walletSettings`, README.md "Wallet settings"): its display currency, which
 * the device kept before (owner decision of 2026-12-12: the device stores no wallet data), its expert mode, and its
 * network mode. Reads and writes only `wallet_account_setting` of this service's database.
 */
@Injectable()
export class WalletSettingsService {
  constructor(private readonly dataSource: DataSource) {}

  /** The settings of the account; the defaults (`CHF`, no expert mode, `mainnet`) while it has stored none. */
  async get(walletAccountId: string): Promise<WalletSettings> {
    // The checks of the columns hold only the known values.
    const [row] = (await this.dataSource.query(READ_SETTINGS_SQL, [walletAccountId])) as SettingsRow[];
    return row ? settingsOf(row) : { ...DEFAULT_WALLET_SETTINGS };
  }

  /**
   * Stores a change of the account's settings and answers all of them after it. The change names at least one field
   * (400 `SettingsEmpty`); each field it names is checked in this order: `currency` exactly `CHF`, `EUR`, or `USD` (400
   * `CurrencyInvalid`), `expertMode` a boolean (400 `ExpertModeInvalid`), `networkMode` exactly `mainnet` or `testnet`
   * (400 `NetworkModeInvalid`). Then one statement (`WRITE_SETTINGS_SQL`); `testnet` while the account is not, or no
   * longer, in the expert mode answers 400 `NetworkModeRequiresExpertMode` and stores nothing. Unknown fields are refused
   * before (the controller's pipe).
   */
  async update(
    walletAccountId: string,
    body: { currency?: unknown; expertMode?: unknown; networkMode?: unknown },
  ): Promise<WalletSettings> {
    const { currency, expertMode, networkMode } = body;
    if (currency === undefined && expertMode === undefined && networkMode === undefined) {
      throw walletError(400, 'SettingsEmpty');
    }
    if (currency !== undefined && !isCurrency(currency)) {
      throw walletError(400, 'CurrencyInvalid');
    }
    if (expertMode !== undefined && typeof expertMode !== 'boolean') {
      throw walletError(400, 'ExpertModeInvalid');
    }
    if (networkMode !== undefined && !isNetworkMode(networkMode)) {
      throw walletError(400, 'NetworkModeInvalid');
    }
    let rows: SettingsRow[];
    try {
      rows = (await this.dataSource.query(WRITE_SETTINGS_SQL, [
        walletAccountId,
        currency ?? null,
        expertMode ?? null,
        networkMode ?? null,
      ])) as SettingsRow[];
    } catch (error) {
      if (isNetworkModeWithoutExpertMode(error)) {
        throw walletError(400, 'NetworkModeRequiresExpertMode');
      }
      throw error;
    }
    return settingsOf(rows[0]);
  }
}
