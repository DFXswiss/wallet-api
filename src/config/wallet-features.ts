import type { HttpException } from '@nestjs/common';
import { walletError } from '../common/wallet-error';
import type { WalletEnvironment } from './environment';
import { ENVIRONMENT_CONFIGS } from './environments';

// The wallet features that are switched per environment next to the families and lookups. Each one is a boolean in
// every environment file (src/config/environments/<env>.ts); a feature that is off answers 403
// `WalletFeatureDisabled` on its routes (WalletFeatureGuard) and leaves everything else as it is.
// - `chainReceipts`: `GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt`, the PDF receipt of a chain
//   transaction of the wallet.
export const WALLET_FEATURES = ['chainReceipts'] as const;

export type WalletFeature = (typeof WALLET_FEATURES)[number];

export type WalletFeatureSwitches = Readonly<Record<WalletFeature, boolean>>;

export function isWalletFeature(value: unknown): value is WalletFeature {
  return typeof value === 'string' && (WALLET_FEATURES as readonly string[]).includes(value);
}

// Checks one switch record: exactly the known features, each true or false. Anything else stops boot, so a missing or
// mistyped value never falls back to a default.
export function parseWalletFeatureSwitches(value: unknown, source: string): WalletFeatureSwitches {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${source}: walletFeatures must be an object`);
  }
  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter((key) => !isWalletFeature(key));
  if (unknownKeys.length > 0) {
    throw new Error(`${source}: unknown wallet features ${unknownKeys.join(', ')}`);
  }
  const switches = {} as Record<WalletFeature, boolean>;
  for (const feature of WALLET_FEATURES) {
    const flag = Object.hasOwn(record, feature) ? record[feature] : undefined;
    if (flag !== true && flag !== false) {
      throw new Error(`${source}: walletFeatures.${feature} must be true or false`);
    }
    switches[feature] = flag;
  }
  return Object.freeze(switches);
}

// The switches of one environment, checked.
export function readWalletFeatures(environment: WalletEnvironment): WalletFeatureSwitches {
  const config = Object.hasOwn(ENVIRONMENT_CONFIGS, environment) ? ENVIRONMENT_CONFIGS[environment] : undefined;
  if (!config) {
    throw new Error(`No environment configuration for ${environment}`);
  }
  return parseWalletFeatureSwitches(config.walletFeatures, `src/config/environments/${environment}.ts`);
}

// The feature switches of the running process, read once when the application starts (WalletConfigModule).
export class WalletFeatures {
  private readonly switches: WalletFeatureSwitches;

  constructor(switches: WalletFeatureSwitches) {
    this.switches = parseWalletFeatureSwitches(switches, 'WalletFeatures');
  }

  isEnabled(feature: WalletFeature): boolean {
    return this.switches[feature] === true;
  }

  // Refuses a request of a feature that is off: 403 `WalletFeatureDisabled`. Callers place it before any validation,
  // lookup, or database access.
  assertEnabled(feature: WalletFeature): void {
    if (!this.isEnabled(feature)) {
      throw WalletFeatures.disabled();
    }
  }

  static disabled(): HttpException {
    return walletError(403, 'WalletFeatureDisabled');
  }
}
