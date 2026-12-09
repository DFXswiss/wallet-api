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
  // Features deployed switched off until they are released. While off, the routes of a feature answer 403
  // WalletFeatureDisabled; lastPasskeyConfirmation has no route: while off, revoke/finish revokes the last passkey.
  // lastPasskeyConfirmation is on here as in Production once M-05 is released (order of the main session,
  // 2026-12-09): the app's full-stack E2E runs against this configuration and tests the 409 LastCredential path for
  // real. stg and prd stay off until the app that sends confirmLast is live (README.md, "Features").
  walletFeatures: {
    assetList: false, // GET /v1/wallet/assets: the central registry of networks and assets
    chainReceipts: false, // PDF receipt of a chain transaction (GET .../transactions/:txid/receipt)
    dfxHistory: false, // DFX account link and merged history (/v1/wallet/dfx-link, /v1/wallet/history) and its sync
    hardwareWallets: false, // BIP-32 derivation in prepared payments for Ledger, Trezor, and BitBox (403 while off)
    lastPasskeyConfirmation: true, // revoke/finish refuses the last passkey without confirmLast (M-05), see above
    passwordWallet: false, // wallet seed of a passkey without PRF under a personal password (/v1/wallet/seed)
    portfolioHistory: false, // GET /v1/wallet/portfolio and /portfolio/history, and the portfolio sync job
    ultra: false, // DFX Ultra 2-of-3 multisig account, /v1/wallet/ultra/* (403 while off)
  },
};
