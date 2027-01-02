import type { WalletFamily } from '../wallet-families';
import type { WalletFeature } from '../wallet-features';
import type { WalletLookupSwitches } from '../wallet-lookups';
import type { WalletLifetimeSeconds } from '../wallet-lifetimes';
import type { WalletNetwork } from '../wallet-networks';

// The configuration of one environment that belongs in the repository. Secrets and deployment wiring stay in
// environment variables (README.md, section "Configuration").
//
// `walletFamilies`: one switch per chain family the passkey wallet offers, true = on, false = off. The record
// lists every family, so a new family does not compile until every environment file says whether it is on.
// Changing a value needs a reviewed pull request and a deploy; no environment variable can switch a family on.
//
// `walletLookups`: the LNURL and ENS lookups (src/config/wallet-lookups.ts). `lnurl` is a switch (`true` or `false`)
// for LNURL-pay and Lightning addresses (`LnurlHostList.reachable`, docs/spark-scan-to-pay.md, section 4), except an
// OpenCryptoPay link of DFX, whose switch is `walletFeatures.openCryptoPay` (`openCryptoPayTarget`). No URL may
// carry user info. By the sync service: a public `lnurlp` route of this environment's listed DFX host over https
// on the default port, and on `loc` also that route of a configured `LNURL_LOCAL_ORIGINS` origin; by the device: a
// public third-party host over https on the default port; every other target refused. `ens` is `false` until the sync
// service resolves it (docs/sync-migration-plan.md, step 7b), and the type allows nothing else.
//
// `walletFeatures`: one switch per feature that is deployed switched off until it is released
// (src/config/wallet-features.ts), true = on, false = off. Like the families, every feature must be set.
//
// `walletNetworks`: one activation switch per network of the wallet (src/config/wallet-networks.ts), true = on,
// false = off, so one network can be switched off without its family. A network is offered only while its switch is
// on and its family, the environment and, for Waystone, the feature `waystoneRegtest` allow it as well. Like the
// families, every network must be set.
//
// `walletLifetimes`: the lifetimes of short-lived challenges and of a prepared payment of a key set in whole seconds
// (src/config/wallet-lifetimes.ts), the one section of settings, not of switches. On `loc` alone an environment
// variable may change one for a test.
export interface EnvironmentConfig {
  walletFamilies: Record<WalletFamily, boolean>;
  walletNetworks: Record<WalletNetwork, boolean>;
  walletLookups: WalletLookupSwitches;
  walletFeatures: Record<WalletFeature, boolean>;
  walletLifetimes: WalletLifetimeSeconds;
}
