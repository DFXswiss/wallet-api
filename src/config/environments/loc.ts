import { EnvironmentConfig } from './environment-config';

// LOC: the configuration of local development, selected by ENVIRONMENT=loc. Tests do not depend on its values: a test
// that needs a switch in a position sets it itself (CONTRIBUTING.md, "Switch changes").
export const LocEnvironment: EnvironmentConfig = {
  // The chain families the wallet offers (README.md, "Wallet families").
  walletFamilies: {
    bitcoin: true, // Bitcoin on-chain: Esplora paths from the database, bitcoin addresses, /v1/wallet/bitcoin/* routes
    spark: false, // Spark and Lightning: spark addresses, LNURL and Lightning-address lookup (403 while off)
    evm: false, // EVM: ENS lookup, ethereum addresses (403 while off)
  },
  // One activation switch per network (README.md, "Wallet networks"): 403 WalletNetworkDisabled while off. A network is
  // offered only while its family, the environment and, for Waystone, waystoneRegtest allow it as well. A local run
  // takes these switches also with WALLET_LOC_PROFILE, since its networks stay those of loc.
  walletNetworks: {
    Bitcoin: true, // Bitcoin mainnet: /v1/wallet/bitcoin/Bitcoin/*, Ultra, Esplora paths, bitcoin addresses
    BitcoinMutinynet: true, // Mutinynet signet: /v1/wallet/bitcoin/BitcoinMutinynet/*, Ultra, Esplora paths
    BitcoinTestnet4: true, // testnet4: /v1/wallet/bitcoin/BitcoinTestnet4/*, Ultra, Esplora paths
    BitcoinRegtest: true, // Bitcoin regtest: /v1/wallet/bitcoin/BitcoinRegtest/*, Ultra, Esplora paths
    Spark: true, // Spark transfers: sends to and receives at a Spark address
    Lightning: true, // Lightning through Spark: BOLT11 sends and receives, Lightning address, LNURL lookup
    Ethereum: true, // Ethereum: ENS lookup, ethereum addresses
    BinanceSmartChain: true, // BNB Smart Chain: ethereum addresses
    Polygon: true, // Polygon: ethereum addresses
    Arbitrum: true, // Arbitrum One: ethereum addresses
    Optimism: true, // OP Mainnet: ethereum addresses
    Base: true, // Base: ethereum addresses
    Waystone: true, // the chain of the Waystone regtest experiment: /v1/wallet/waystone/regtest/*
  },
  // The lookups (README.md, "Lookups"): 403 LookupDisabled while off.
  walletLookups: {
    lnurl: false, // LNURL-pay and Lightning-address destinations: sync or device per LnurlHostList.reachable
    ens: false, // ENS name and reverse lookup
  },
  // Lifetimes in seconds, settings and no switches (README.md, "Configuration").
  walletLifetimes: {
    transactionConfirmationSeconds: 300, // the challenge of confirm/begin: passkey and password alike
    keyProofChallengeSeconds: 300, // the challenge a key signs to bind its registration
    keySetPaymentSeconds: 3600, // a prepared payment of a 2-of-3 key set: two signers, each with a device at hand
  },
  // Features deployed switched off until they are released: 403 WalletFeatureDisabled while off. A test that needs a
  // feature switches it on itself (test/wallet-features.fixtures.ts). lastPasskeyConfirmation has no route; while off,
  // revoke/finish revokes the last passkey. The app's full-stack E2E runs against this configuration and needs it on
  // to test the 409 LastCredential path, and bitcoinSpeedUp on to test the speed-up of a transaction (README.md,
  // "Features").
  walletFeatures: {
    assetList: true, // GET /v1/wallet/assets: the central registry of networks and assets
    bitcoinCancel: false, // cancel an unconfirmed outgoing Bitcoin payment with a replacement (.../outgoing/:txid/cancel)
    bitcoinSpeedUp: true, // speed up an unconfirmed Bitcoin transaction, RBF or CPFP (.../outgoing/:txid/speed-up)
    businessReceipts: false, // PDF receipt of a history entry and the CoinTracking export (/v1/wallet/history/...)
    chainReceipts: false, // PDF receipt of a chain transaction (GET .../transactions/:txid/receipt)
    customFeeRate: false, // bounds of a custom fee rate in GET .../fees and their check in POST .../prepare
    dEUROFrankencoin: false, // native exchange of ZCHF, FPS and WFPS, dEURO savings; no effect while evm is off
    destinationCheck: false, // POST /v1/wallet/destination: what a scanned or pasted destination is
    dfxHistory: false, // DFX account link and merged history (/v1/wallet/dfx-link, /v1/wallet/history) and its sync
    dfxSwap: false, // swap of one asset of the wallet into another through DFX: the swap page of the app
    emailPasswordLogin: true, // POST /v1/wallet/email/*: e-mail and password login of a password wallet account
    fiatBalances: false, // EUR and CHF balances of the linked DFX account
    fiatValues: false, // GET /v1/wallet/prices/btc/value and fiat of prepare: values in CHF, EUR, USD
    hardwareWallets: false, // BIP-32 derivation in prepared payments for Ledger, Trezor, and BitBox (403 while off)
    lastPasskeyConfirmation: true, // revoke/finish refuses the last passkey without confirmLast (M-05)
    lightningAddress: false, // GET /v1/wallet/spark/lightning-address; needs spark (403 while off)
    liveUpdates: true, // GET /v1/wallet/events: live account events (Server-Sent Events) from database notifications
    nextBlockFee: false, // nextBlock rate in GET .../fees and the custom fee bound up to 1000 sat/vB
    opaqueHistoryIds: false, // random history entry ids that do not reveal the txid, historyId of the Bitcoin rows
    openCryptoPay: false, // pay an OpenCryptoPay link of DFX: its lookup, destination answer and send
    passwordWallet: true, // wallet seed of a passkey without PRF under a personal password (/v1/wallet/seed)
    portfolioHistory: true, // GET /v1/wallet/portfolio and /portfolio/history, and the portfolio sync job
    sessionReloadSecret: false, // POST /v1/wallet/session/reload-secret: per-session secret for a page reload
    transactionPasskeyConfirmation: true, // passkey ceremony per prepared payment, required by POST .../submit
    ultra: false, // DFX Ultra 2-of-3 multisig account, /v1/wallet/ultra/* (403 while off)
    walletManagement: false, // /v1/wallet/wallets: wallet list, watch-only and private-key wallets
    walletNames: false, // names of watch-only wallets stored here (POST /v1/wallet/wallets/:id/name, name of the list)
    walletSettings: false, // GET and POST /v1/wallet/settings: the display currency of the account
    // waystoneRegtest: the regtest prepare and verify routes and the live regtest path (POST live/*, GET live/account),
    // which also needs WAYSTONE_REGTEST_MODE (isolated: the harness node, only on dev and loc; shared: the shared
    // test network, read only, payments through the producer's queue, no faucet); the switch alone connects no node
    // (README.md).
    waystoneRegtest: false,
    // waystoneWelcomeGrant: the once-only 10000 sat grant of the shared Waystone test network to the stable live
    // address of every account (stableAddress of POST live/address); only with waystoneRegtest and
    // WAYSTONE_REGTEST_MODE=shared, and paid only while the sync service has WAYSTONE_GRANT_RESERVE_KEY (README.md,
    // "Welcome grant").
    waystoneWelcomeGrant: false,
  },
};
