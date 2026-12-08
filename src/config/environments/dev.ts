import { EnvironmentConfig } from './environment-config';

// DEV: the configuration of this environment, selected by ENVIRONMENT=dev.
export const DevEnvironment: EnvironmentConfig = {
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
  walletFeatures: {
    assetList: true, // GET /v1/wallet/assets: the central registry of networks and assets
    chainReceipts: true, // PDF receipt of a chain transaction (GET .../transactions/:txid/receipt)
    portfolioHistory: true, // GET /v1/wallet/portfolio and /portfolio/history, and the portfolio sync job
    lastPasskeyConfirmation: true, // revoke/finish refuses the last passkey without confirmLast (M-05)
  },
};
