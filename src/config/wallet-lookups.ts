import type { HttpException } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';

// The lookups of other services that the wallet offers next to its families (docs/sync-migration-plan.md, step 7b):
// - `lnurl`: `POST /v1/wallet/lnurl/lookups` and `GET /v1/wallet/lnurl/lookups/:id` (spark family), answered from
//   `lnurl_lookup`, which the sync service fills from the listed hosts (docs/spark-scan-to-pay.md), for every target but
//   an OpenCryptoPay link, which belongs to the feature `openCryptoPay` (src/config/wallet-features.ts);
// - `ens`: `GET /v1/wallet/ens/address` and `GET /v1/wallet/ens/name` (evm family).
//
// No endpoint may reach another service (docs/architecture-rule.md). `lnurl` has its sync and is a switch like the
// others (`true` or `false`); `ens` has none yet, so every environment file sets it to `false` and `true` stops boot.
export const WALLET_LOOKUPS = ['lnurl', 'ens'] as const;

export type WalletLookup = (typeof WALLET_LOOKUPS)[number];

export type WalletLookupSwitches = Readonly<{ lnurl: boolean; ens: false }>;

// Checks one switch record: exactly the known lookups, `lnurl` a boolean, `ens` false. Anything else stops boot.
export function parseWalletLookupSwitches(value: unknown, source: string): WalletLookupSwitches {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: walletLookups must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !(WALLET_LOOKUPS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source}: unknown wallet lookups ${unknownKeys.join(', ')}`);
  }
  const lnurl = Object.hasOwn(record, 'lnurl') ? record.lnurl : undefined;
  if (typeof lnurl !== 'boolean') {
    throw new Error(`${source}: walletLookups.lnurl must be true or false`);
  }
  const ens = Object.hasOwn(record, 'ens') ? record.ens : undefined;
  if (ens !== false) {
    throw new Error(
      `${source}: walletLookups.ens must be false until its sync exists (docs/sync-migration-plan.md, step 7b)`,
    );
  }
  return Object.freeze({ lnurl, ens: false });
}

// The switches of one environment, checked.
export function readWalletLookups(environment: WalletEnvironment): WalletLookupSwitches {
  const config = Object.hasOwn(ENVIRONMENT_CONFIGS, environment) ? ENVIRONMENT_CONFIGS[environment] : undefined;
  if (!config) {
    throw new Error(`No environment configuration for ${environment}`);
  }
  return parseWalletLookupSwitches(config.walletLookups, `src/config/environments/${environment}.ts`);
}

// The lookup switches of the running process, read once when the application starts (WalletConfigModule).
export class WalletLookups {
  private readonly switches: WalletLookupSwitches;

  constructor(switches: WalletLookupSwitches) {
    this.switches = parseWalletLookupSwitches(switches, 'WalletLookups');
  }

  isEnabled(lookup: WalletLookup): boolean {
    return this.switches[lookup];
  }

  // The answer of a lookup route while its lookup is off: 403 `LookupDisabled`. Callers check the family first, so a
  // family that is off still answers 403 `WalletFamilyDisabled`; nothing is validated, read, or requested.
  disabled(): HttpException {
    return walletError(403, 'LookupDisabled');
  }

  // Throws 403 `LookupDisabled` while `lookup` is off.
  assertEnabled(lookup: WalletLookup): void {
    if (!this.isEnabled(lookup)) {
      throw this.disabled();
    }
  }
}
