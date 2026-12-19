import { EnvironmentConfig } from './environment-config';

// DEV: the configuration of this environment, selected by ENVIRONMENT=dev.
export const DevEnvironment: EnvironmentConfig = {
  // The chain families the wallet offers (README.md, "Wallet families").
  walletFamilies: {
    bitcoin: true, // Bitcoin on-chain: Esplora paths from the database, bitcoin addresses, /v1/wallet/bitcoin/* routes
    spark: true, // Spark and Lightning: spark addresses, LNURL and Lightning-address lookup (403 while off)
    evm: false, // EVM: ENS lookup, ethereum addresses (403 while off)
  },
  // The lookups (README.md, "Lookups"): 403 LookupDisabled while off. ens stays off until its sync exists.
  walletLookups: {
    lnurl: true, // LNURL-pay and Lightning-address lookup through the sync service (docs/spark-scan-to-pay.md)
    ens: false, // ENS name and reverse lookup
  },
  // Features deployed switched off until they are released: 403 WalletFeatureDisabled while off. A new feature is on
  // for Develop unless point 7 records an exception (CONTRIBUTING.md, "Feature configuration", point 7).
  // lastPasskeyConfirmation has no route: while off,
  // revoke/finish revokes the last passkey.
  walletFeatures: {
    assetList: true, // GET /v1/wallet/assets: the central registry of networks and assets
    bitcoinCancel: true, // cancel an unconfirmed outgoing Bitcoin payment with a replacement (.../outgoing/:txid/cancel)
    bitcoinSpeedUp: true, // speed up an unconfirmed Bitcoin transaction, RBF or CPFP (.../outgoing/:txid/speed-up)
    businessReceipts: true, // PDF receipt of a history entry and the CoinTracking export (/v1/wallet/history/...)
    chainReceipts: true, // PDF receipt of a chain transaction (GET .../transactions/:txid/receipt)
    customFeeRate: true, // bounds of a custom fee rate in GET .../fees and their check in POST .../prepare
    destinationCheck: true, // POST /v1/wallet/destination: what a scanned or pasted destination is
    dfxHistory: true, // DFX account link and merged history (/v1/wallet/dfx-link, /v1/wallet/history) and its sync
    emailPasswordLogin: true, // POST /v1/wallet/email/*: e-mail and password login of a password wallet account
    fiatBalances: false, // EUR and CHF balances of the linked DFX account
    fiatValues: true, // GET /v1/wallet/prices/btc/value and fiat of prepare: values in CHF, EUR, USD
    hardwareWallets: true, // BIP-32 derivation in prepared payments for Ledger, Trezor, and BitBox (403 while off)
    lastPasskeyConfirmation: true, // revoke/finish refuses the last passkey without confirmLast (M-05)
    lightningAddress: true, // GET /v1/wallet/spark/lightning-address; needs spark (403 while off)
    liveUpdates: true, // GET /v1/wallet/events: live account events (Server-Sent Events) from database notifications
    nextBlockFee: true, // nextBlock rate in GET .../fees and the custom fee bound up to 1000 sat/vB
    opaqueHistoryIds: true, // random history entry ids that do not reveal the txid, historyId of the Bitcoin rows
    passwordWallet: true, // wallet seed of a passkey without PRF under a personal password (/v1/wallet/seed)
    portfolioHistory: true, // GET /v1/wallet/portfolio and /portfolio/history, and the portfolio sync job
    sessionReloadSecret: true, // POST /v1/wallet/session/reload-secret: per-session secret for a page reload
    transactionPasskeyConfirmation: true, // passkey ceremony per prepared payment, required by POST .../submit
    ultra: true, // DFX Ultra 2-of-3 multisig account, /v1/wallet/ultra/* (403 while off)
    walletManagement: true, // /v1/wallet/wallets: wallet list, watch-only and private-key wallets
    walletNames: true, // names of watch-only wallets stored here (POST /v1/wallet/wallets/:id/name, name of the list)
    walletSettings: true, // GET and POST /v1/wallet/settings: the display currency of the account
    // waystoneRegtest: the regtest prepare and verify routes and the live regtest path (POST live/*, GET live/account),
    // which also needs WAYSTONE_REGTEST_MODE (isolated: the harness node; shared: the shared DEV network, read only,
    // payments through the producer's queue, no faucet); the switch alone connects no node (README.md).
    waystoneRegtest: true,
    // waystoneWelcomeGrant: the once-only 10000 sat grant of the shared Waystone DEV network to the stable live address
    // of a new account (stableAddress of POST live/address); only with waystoneRegtest, WAYSTONE_REGTEST_MODE=shared on
    // dev or loc, and paid only while the sync service has WAYSTONE_GRANT_RESERVE_KEY (README.md, "Welcome grant").
    waystoneWelcomeGrant: true,
  },
};
