import type { WalletFamily } from '../wallet-families';
import type { WalletFeature } from '../wallet-features';
import type { WalletLookup } from '../wallet-lookups';

// The configuration of one environment that belongs in the repository. Secrets and deployment wiring stay in
// environment variables (README.md, section "Configuration").
//
// `walletFamilies`: one switch per chain family the passkey wallet offers, true = on, false = off. The record
// lists every family, so a new family does not compile until every environment file says whether it is on.
// Changing a value needs a reviewed pull request and a deploy; no environment variable can switch a family on.
//
// `walletLookups`: the LNURL, Lightning-address, and ENS lookups (src/config/wallet-lookups.ts). They are `false` until
// the sync service resolves them (docs/sync-migration-plan.md, step 7b); the type allows nothing else.
//
// `walletFeatures`: one switch per wallet feature (src/config/wallet-features.ts), true = on, false = off. Like the
// families, every environment file names every feature, and a missing or invalid value stops boot.
export interface EnvironmentConfig {
  walletFamilies: Record<WalletFamily, boolean>;
  walletLookups: Record<WalletLookup, false>;
  walletFeatures: Record<WalletFeature, boolean>;
}
