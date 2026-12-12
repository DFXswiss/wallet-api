import { EnvironmentConfig } from './environment-config';

// LOC: the configuration of local development and the test suite, selected by ENVIRONMENT=loc. It matches the
// deployed environments, so a local run shows what the app shows in production.
export const LocEnvironment: EnvironmentConfig = {
  // Owner decision 2026-11-27: the wallet starts with Bitcoin on-chain only; Spark and EVM are not offered.
  walletFamilies: {
    bitcoin: true, // Bitcoin on-chain: Esplora paths from the database, bitcoin addresses, /v1/wallet/bitcoin/* routes
    spark: false, // Spark and Lightning: spark addresses, LNURL and Lightning-address lookup (403 while off)
    evm: false, // EVM: ENS lookup, ethereum addresses (403 while off)
  },
  // Off until the sync service resolves them (sync migration plan, step 7b): 403 LookupDisabled.
  walletLookups: {
    lnurl: false, // LNURL and Lightning-address lookup
    ens: false, // ENS name and reverse lookup
  },
  // Features deployed switched off until they are released: 403 WalletFeatureDisabled while off. A test that needs a
  // feature switches it on itself (test/wallet-features.fixtures.ts; CONTRIBUTING.md, "Feature configuration", point 7).
  // lastPasskeyConfirmation has no route; while off, revoke/finish revokes the last passkey. It is on here already, as
  // in Production once M-05 is released (owner decision of 2026-12-09): the app's full-stack E2E runs against this
  // configuration and tests the 409 LastCredential path for real. stg and prd stay off until the app that sends
  // confirmLast is live (README.md, "Features").
  walletFeatures: {
    assetList: true, // GET /v1/wallet/assets: the central registry of networks and assets
    bitcoinCancel: false, // cancel an unconfirmed outgoing Bitcoin payment with a replacement (.../outgoing/:txid/cancel)
    businessReceipts: false, // PDF receipt of a history entry and the CoinTracking export (/v1/wallet/history/...)
    chainReceipts: false, // PDF receipt of a chain transaction (GET .../transactions/:txid/receipt)
    customFeeRate: false, // bounds of a custom fee rate in GET .../fees and their check in POST .../prepare
    dfxHistory: false, // DFX account link and merged history (/v1/wallet/dfx-link, /v1/wallet/history) and its sync
    fiatBalances: false, // EUR and CHF balances of the linked DFX account
    fiatValues: false, // GET /v1/wallet/prices/btc/value and fiat of prepare: values in CHF, EUR, USD
    hardwareWallets: false, // BIP-32 derivation in prepared payments for Ledger, Trezor, and BitBox (403 while off)
    lastPasskeyConfirmation: true, // revoke/finish refuses the last passkey without confirmLast (M-05), see above
    passwordWallet: false, // wallet seed of a passkey without PRF under a personal password (/v1/wallet/seed)
    portfolioHistory: true, // GET /v1/wallet/portfolio and /portfolio/history, and the portfolio sync job
    sessionReloadSecret: false, // POST /v1/wallet/session/reload-secret: per-session secret for a page reload
    ultra: false, // DFX Ultra 2-of-3 multisig account, /v1/wallet/ultra/* (403 while off)
    walletManagement: false, // /v1/wallet/wallets: wallet list, watch-only and private-key wallets
    walletNames: false, // names of watch-only wallets stored here (POST /v1/wallet/wallets/:id/name, name of the list)
    walletSettings: false, // GET and POST /v1/wallet/settings: the display currency of the account
  },
};
