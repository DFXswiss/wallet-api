import type { WalletFamily } from '../wallet-families';
import type { WalletFeature } from '../wallet-features';
import type { WalletLookupSwitches } from '../wallet-lookups';

// The configuration of one environment that belongs in the repository. Secrets and deployment wiring stay in
// environment variables (README.md, section "Configuration").
//
// `walletFamilies`: one switch per chain family the passkey wallet offers, true = on, false = off. The record
// lists every family, so a new family does not compile until every environment file says whether it is on.
// Changing a value needs a reviewed pull request and a deploy; no environment variable can switch a family on.
//
// `walletLookups`: the LNURL (with Lightning-address) and ENS lookups (src/config/wallet-lookups.ts). `lnurl` is a switch
// (`true` or `false`); `ens` is `false` until the sync service resolves it (docs/sync-migration-plan.md, step 7b), and
// the type allows nothing else.
//
// `walletFeatures`: one switch per feature that is deployed switched off until it is released
// (src/config/wallet-features.ts), true = on, false = off. Like the families, every feature must be set.
export interface EnvironmentConfig {
  walletFamilies: Record<WalletFamily, boolean>;
  walletLookups: WalletLookupSwitches;
  walletFeatures: Record<WalletFeature, boolean>;
}
