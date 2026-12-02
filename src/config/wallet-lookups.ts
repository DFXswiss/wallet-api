import type { HttpException } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';

// The lookups of other services that the wallet offers next to its families (docs/sync-migration-plan.md, step 7b):
// - `lnurl`: `GET /v1/wallet/lnurl` and `GET /v1/wallet/lightning-address/:address` (spark family);
// - `ens`: `GET /v1/wallet/ens/address` and `GET /v1/wallet/ens/name` (evm family).
//
// No endpoint may reach another service (docs/architecture-rule.md), and these lookups have no sync yet: only the sync
// service, through `external_lookup`, may resolve them. Until that step every environment file sets them to `false`,
// and `true` stops boot, so no configuration can switch one on before its sync exists.
export const WALLET_LOOKUPS = ['lnurl', 'ens'] as const;

export type WalletLookup = (typeof WALLET_LOOKUPS)[number];

export type WalletLookupSwitches = Readonly<Record<WalletLookup, false>>;

// Checks one switch record: exactly the known lookups, each `false`. Anything else stops boot.
export function parseWalletLookupSwitches(value: unknown, source: string): WalletLookupSwitches {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: walletLookups must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !(WALLET_LOOKUPS as readonly string[]).includes(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source}: unknown wallet lookups ${unknownKeys.join(', ')}`);
  }
  for (const lookup of WALLET_LOOKUPS) {
    const flag = Object.hasOwn(record, lookup) ? record[lookup] : undefined;
    if (flag !== false) {
      throw new Error(
        `${source}: walletLookups.${lookup} must be false until its sync exists (docs/sync-migration-plan.md, step 7b)`,
      );
    }
  }
  return Object.freeze({ lnurl: false, ens: false });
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

  // The answer of a lookup route while its lookup is off, which is always until its sync exists: 403
  // `LookupDisabled`. Callers check the family first, so a family that is off still answers 403
  // `WalletFamilyDisabled`; nothing is validated, read, or requested.
  disabled(): HttpException {
    return walletError(403, 'LookupDisabled');
  }
}
