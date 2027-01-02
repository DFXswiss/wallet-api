// The tests of the sync service, of the routes that read its tables (among them the receipts of chain transactions), of
// the stored current prices (migrations `1799110000000-PriceTick` and `1799460000000-PriceQuoteSimulated`), of the
// prices of every asset (routes, migration `1799535000000-AssetPrice`) and their reload (route, migration
// `1799561500000-AssetReload`), of the reload of the current prices (routes, migration
// `1799561700000-AssetPriceReload`), of sending
// through the database, of the central
// asset registry, of the pre-computed portfolio (sync job, routes, migrations `1798800000000-PortfolioHistory` and
// `1799120000000-PortfolioFiatHolding`), of the DFX history (migrations `1798950000000-DfxHistory`,
// `1799130000000-HistoryPayoutKind` and `1799180000000-DfxTransactionAddress`) and its business receipts and
// CoinTracking export, of the wallets
// of an account (routes, migration `1799010000000-WalletManagement`) with the device accounts of hardware wallets
// (migrations `1799470000000-DeviceAccounts` and `1799578200000-DeviceAccountIndexes`), of the fiat balances (endpoint side in
// test/fiat/, sync side in test/sync/dfx/, migration `1799100000000-FiatBalance`), of the reload secret of a session
// (route, migrations `1799140000000-SessionReloadSecret` and `1799226000000-SessionLastUse`), of the settings of an
// account and the names of its watch-only wallets (routes, migration `1799170000000-WalletSettingsNames`), of the live
// account events (stream, listener, migration `1799210000000-LiveAccountEvents`), of the speed-up of an unconfirmed
// transaction (routes, migration `1799220000000-BitcoinSpeedUp`), of the e-mail login (routes, migration
// `1799231000000-EmailLogin`), of the Waystone regtest experiment (routes, live path, sync job of its node, migrations
// `1799240000000-WaystoneRegtest` and `1799250000000-WaystoneSharedMode`), of the destination check (test/destination/),
// of the LNURL lookups of scan to pay (routes in test/lnurl/, resolver in test/sync/lnurl/, migration
// `1799400000000-LnurlLookup`), of the contact book (test/contacts/, migration `1799492160000-WalletContacts`), of the
// EVM networks (shared code and simulator in test/evm/, sync side in test/sync/evm/, migrations
// `1799531400000-EvmChain`, `1799541600000-EvmAccounts`, `1799548800000-EvmReceive`,
// `1799557300000-EvmLiveHeads`, `1799580060000-EvmPayments` and `1799580120000-EvmSend`), of the reload of the balances
// (migration `1799561600000-BalanceReload`), of OpenCryptoPay (routes, sync jobs, migrations
// `1799552160000-OpenCryptoPay` and `1799556360000-OpenCryptoPaySend`), of the exchange of ZCHF, FPS and WFPS and the
// dEURO savings
// (test/deuro-frankencoin/, sync side in test/sync/evm/, migrations `1799553700000-DeuroFrankencoinState`,
// `1799555000000-DeuroFrankencoinReload`, `1799561200000-DeuroFrankencoinAccount`,
// `1799562000000-DeuroFrankencoinReloadTime`, `1799573500000-DeuroFrankencoinBounds` and
// `1799577000000-DeuroFrankencoinReloadId`), and of the
// feature switches and
// their guard (`test/wallet-features.spec.ts`), with 100 % coverage of these modules: `npm run test:sync`. It also runs
// the passkey database tests (`test/passkey/`), which are not counted in its coverage. The `*.db-spec.ts` tests need a
// Postgres database that they wipe, named by SYNC_TEST_DATABASE_URL (docs/sync-service.md). The register test of the
// Lightning address also needs Breez's LNURL server (SPARK_LNURL_TEST_ADDRESS, `npm run lnurl:up`, docs/sync-service.md,
// "Tests"). `npm test` runs the `*.spec.ts` tests as well, without the database.
//
// The heavy runs of test/heavy-runs.json start parts of the suite without coverage (`--coverage=false`). The 100 % of
// coverageThreshold below is judged by the run `sync coverage` there, which starts the whole suite. None runs in the CI.
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/test'],
  testMatch: [
    '<rootDir>/test/sync/**/*.spec.ts',
    '<rootDir>/test/sync/**/*.db-spec.ts',
    '<rootDir>/test/chain/**/*.spec.ts',
    '<rootDir>/test/chain/**/*.db-spec.ts',
    '<rootDir>/test/send/**/*.spec.ts',
    '<rootDir>/test/send/**/*.db-spec.ts',
    '<rootDir>/test/price-history.spec.ts',
    '<rootDir>/test/price-history-http.spec.ts',
    // The price and the price history of every asset (docs/asset-prices.md).
    '<rootDir>/test/asset-price.spec.ts',
    '<rootDir>/test/asset-price-http.spec.ts',
    '<rootDir>/test/asset-price-states.spec.ts',
    '<rootDir>/test/asset-price-reload-http.spec.ts',
    // The reload of the current prices (docs/asset-prices.md, "Reload of the current prices"); the sync side is
    // test/sync/price-reloads.spec.ts.
    '<rootDir>/test/price-reload-http.spec.ts',
    '<rootDir>/test/price-reload.db-spec.ts',
    // The reload of the balances (README.md, "Reload of the balances"); the sync side is in test/sync/.
    '<rootDir>/test/balance-reload-http.spec.ts',
    '<rootDir>/test/balance-reload.db-spec.ts',
    // The fiat values of sats and of a prepared payment (feature fiatValues).
    '<rootDir>/test/price-value.spec.ts',
    '<rootDir>/test/wallet-lookups.spec.ts',
    // A custom fee rate (feature customFeeRate): its bounds in a prepare and in `fees`.
    '<rootDir>/test/custom-fee-rate.spec.ts',
    // The next-block fee rate and the wide custom bound (feature nextBlockFee).
    '<rootDir>/test/next-block-fee.spec.ts',
    // The switches of the wallet networks (README.md, "Wallet networks"): the answers of the portfolio, the
    // history, the receipts, the destination check and the wallet routes while a network is off.
    '<rootDir>/test/wallet-networks.spec.ts',
    '<rootDir>/test/wallet-networks-scan-to-pay.spec.ts',
    '<rootDir>/test/wallet-network-wiring.spec.ts',
    // The passkey database tests: full challenge pools and revocation on Postgres (the passkey modules are covered by
    // `npm test`, not here).
    '<rootDir>/test/passkey/**/*.db-spec.ts',
    // M-03 part B: the encrypted secrets and the imported seeds on top of them.
    '<rootDir>/test/encrypted-secret/**/*.spec.ts',
    '<rootDir>/test/encrypted-secret/**/*.db-spec.ts',
    // The central asset registry and the feature switches.
    '<rootDir>/test/assets/**/*.db-spec.ts',
    // The swap through DFX (feature dfxSwap): its assets and the swap of a payment; the sync side is in
    // test/sync/dfx/.
    '<rootDir>/test/swap/**/*.spec.ts',
    '<rootDir>/test/swap/**/*.db-spec.ts',
    // The PDF receipts of chain transactions.
    '<rootDir>/test/receipts/**/*.spec.ts',
    '<rootDir>/test/receipts/**/*.db-spec.ts',
    '<rootDir>/test/wallet-features.spec.ts',
    // The lifetimes of the challenges, settings of the environments.
    '<rootDir>/test/wallet-lifetimes.spec.ts',
    // The test profile of a local run (WALLET_LOC_PROFILE): the switches of the sync modules.
    '<rootDir>/test/loc-profile.spec.ts',
    // The fiat balances of the linked DFX account (endpoint side; the sync side is in test/sync/dfx/).
    '<rootDir>/test/fiat/**/*.spec.ts',
    // The own Lightning address (step L1 of docs/lightning-address.md).
    '<rootDir>/test/lightning-address/**/*.spec.ts',
    '<rootDir>/test/lightning-address/**/*.db-spec.ts',
    '<rootDir>/test/fiat/**/*.db-spec.ts',
    // The destination check of the send field.
    '<rootDir>/test/destination/**/*.spec.ts',
    // The LNURL lookups of scan to pay (endpoint side; the sync side is under test/sync/lnurl/).
    '<rootDir>/test/lnurl/**/*.spec.ts',
    // OpenCryptoPay (README, "OpenCryptoPay"; endpoint side, the sync side is under test/sync/open-crypto-pay/).
    '<rootDir>/test/open-crypto-pay/**/*.spec.ts',
    '<rootDir>/test/open-crypto-pay/**/*.db-spec.ts',
    // The DFX account link and the merged history (endpoint side; the sync side is under test/sync/dfx/).
    '<rootDir>/test/dfx-history/**/*.spec.ts',
    // The pre-computed portfolio (sync job and routes).
    '<rootDir>/test/portfolio/**/*.spec.ts',
    '<rootDir>/test/portfolio/**/*.db-spec.ts',
    // The business receipts of the merged history and its CoinTracking export.
    '<rootDir>/test/business-receipts/**/*.spec.ts',
    '<rootDir>/test/business-receipts/**/*.db-spec.ts',
    // The wallets of an account (README, "Wallets").
    '<rootDir>/test/wallets/**/*.spec.ts',
    '<rootDir>/test/wallets/**/*.db-spec.ts',
    // The reload secret of a wallet session (README, "Reload secret").
    '<rootDir>/test/session-reload/**/*.spec.ts',
    '<rootDir>/test/session-reload/**/*.db-spec.ts',
    // The settings of a wallet account (README, "Wallet settings").
    '<rootDir>/test/wallet-settings/**/*.spec.ts',
    '<rootDir>/test/wallet-settings/**/*.db-spec.ts',
    // The contact book of a wallet account (README, "Contacts").
    '<rootDir>/test/contacts/**/*.spec.ts',
    '<rootDir>/test/contacts/**/*.db-spec.ts',
    // The live account events (README, "Live events"): the stream, its listener, and the triggers.
    '<rootDir>/test/live-events/**/*.spec.ts',
    '<rootDir>/test/live-events/**/*.db-spec.ts',
    // The e-mail login (README, "E-mail login"): its routes, keys, throttle, and table.
    '<rootDir>/test/email-login/**/*.spec.ts',
    '<rootDir>/test/email-login/**/*.db-spec.ts',
    // The Waystone regtest experiment (README, "Waystone regtest experiment"): its routes, the live path and its table;
    // the sync job of its node is under test/sync/waystone/.
    '<rootDir>/test/waystone/**/*.spec.ts',
    '<rootDir>/test/waystone/**/*.db-spec.ts',
    // The EVM networks (docs/evm-foundation.md): the shared code, the simulator and the start check; the client, the
    // budget and the head job are under test/sync/evm/.
    '<rootDir>/test/evm/**/*.spec.ts',
    // The exchange of ZCHF, FPS and WFPS and the dEURO savings (feature dEUROFrankencoin); the sync side is under
    // test/sync/evm/.
    '<rootDir>/test/deuro-frankencoin/**/*.spec.ts',
  ],
  moduleFileExtensions: ['ts', 'js', 'json'],
  clearMocks: true,
  collectCoverage: true,
  collectCoverageFrom: [
    'src/sync/**/*.ts',
    // The Spark simulator and the hermetic sync service: test code the default build never compiles (only the Docker
    // stage `e2e` ships it), held to the same coverage as the sync service.
    'test/support/spark-simulator/**/*.ts',
    'test/support/sync-hermetic.ts',
    'src/database/**/*.ts',
    // Steps 3 and 5: the Bitcoin read routes from the database.
    'src/bitcoin/chain/**/*.ts',
    'src/migrations/1797000000000-SyncJobState.ts',
    'src/migrations/1797000100000-BitcoinSync.ts',
    'src/migrations/1797000600000-BitcoinOutgoing.ts',
    'src/migrations/1798000000000-PriceSync.ts',
    'src/migrations/1798100000000-DescriptorRequestColumns.ts',
    'src/migrations/1798300000000-DescriptorAccountKey.ts',
    'src/migrations/1798305800000-OutgoingPerPrepare.ts',
    'src/migrations/1798347261537-WatchedAddressQuarantine.ts',
    'src/migrations/1798450000000-BtcAddressRequest.ts',
    'src/migrations/1798480000000-ProvenAddressOwner.ts',
    'src/migrations/1798490000000-BtcProbeTurn.ts',
    'src/migrations/1799480000000-WatchedAddressLookup.ts',
    // M-03 part B: the encrypted secrets (endpoint side).
    'src/migrations/1798730000000-EncryptedSecret.ts',
    'src/encrypted-secret/**/*.ts',
    // The password wallet (feature passwordWallet) on top of them.
    'src/migrations/1798810000000-PasswordWallet.ts',
    // Step 6: the index of the unsubmitted prepared payments.
    'src/migrations/1798750000000-PreparedPaymentUnsubmittedIndex.ts',
    // The DFX account link and the merged history (endpoint side).
    'src/migrations/1798950000000-DfxHistory.ts',
    'src/dfx-history/**/*.ts',
    // The DFX Ultra account (endpoint side; its descriptors are in `src/bitcoin/chain/`).
    'src/migrations/1799000000000-UltraMultisig.ts',
    'src/bitcoin/ultra/**/*.ts',
    // The reload of the balances an account asks for.
    'src/balances/**/*.ts',
    'src/migrations/1799561600000-BalanceReload.ts',
    // Every fetched current price kept for good (sync side).
    'src/migrations/1799110000000-PriceTick.ts',
    // The mark of a current price that the price simulator invented (sync side).
    'src/migrations/1799460000000-PriceQuoteSimulated.ts',
    // Where the price of each asset comes from.
    'src/migrations/1799535000000-AssetPrice.ts',
    // The requests for a reload of an asset.
    'src/migrations/1799561500000-AssetReload.ts',
    // The reload of the current prices an account asks for.
    'src/migrations/1799561700000-AssetPriceReload.ts',
    // The kind `payout` of the merged history (the movements of the fiat balances).
    'src/migrations/1799130000000-HistoryPayoutKind.ts',
    // The addresses of the DFX rows: the history shows only the DFX transactions of the wallet's addresses.
    'src/migrations/1799180000000-DfxTransactionAddress.ts',
    // Step 6: sending through the database (endpoint side).
    'src/bitcoin/bitcoin-send.controller.ts',
    'src/bitcoin/bitcoin-send.service.ts',
    'src/bitcoin/bitcoin-send.store.ts',
    'src/bitcoin/spend-lock.ts',
    // The confirmation of each signed payment (feature transactionPasskeyConfirmation).
    'src/bitcoin/transaction-confirmations.ts',
    'src/bitcoin/transaction-confirmation.controller.ts',
    'src/bitcoin/confirmation-begin-limiter.ts',
    // Cancelling a payment with a replacement (feature bitcoinCancel).
    'src/bitcoin/bitcoin-cancel.ts',
    'src/bitcoin/bitcoin-cancel.controller.ts',
    'src/migrations/1799161000000-BitcoinCancel.ts',
    // Speeding up an unconfirmed transaction, replace-by-fee and child pays for parent (feature bitcoinSpeedUp).
    'src/bitcoin/bitcoin-speed-up.ts',
    'src/bitcoin/bitcoin-speed-up.controller.ts',
    'src/migrations/1799220000000-BitcoinSpeedUp.ts',
    // A payment that pays a DFX sale: its sale with the payment, in the account answer and the merged history.
    'src/bitcoin/bitcoin-sale.ts',
    'src/migrations/1799230000000-BitcoinSale.ts',
    // Fee rates in 0.1 sat/vB steps in the prepared payments.
    'src/migrations/1799170000000-FractionalFeeRate.ts',
    // The mempool fee histogram of the next-block rate (feature nextBlockFee).
    'src/migrations/1799200000000-FeeHistogram.ts',
    // The derivation of a hardware wallet's keys in a prepared payment.
    'src/bitcoin/hardware-wallet.ts',
    // Step 4: the price routes (endpoint side).
    'src/prices/**/*.ts',
    // Step 7: the lookups; the LNURL lookups of scan to pay are answered from `lnurl_lookup`.
    'src/config/wallet-lookups.ts',
    'src/config/lnurl-hosts.ts',
    'src/lnurl/**/*.ts',
    'src/migrations/1799400000000-LnurlLookup.ts',
    // OpenCryptoPay: its routes and its table (the sync jobs are under src/sync/).
    'src/open-crypto-pay/**/*.ts',
    'src/migrations/1799552160000-OpenCryptoPay.ts',
    'src/migrations/1799556360000-OpenCryptoPaySend.ts',
    'src/ens/ens.service.ts',
    // The central asset registry and the feature switches.
    'src/assets/**/*.ts',
    'src/migrations/1798741200000-AssetRegistry.ts',
    // Mutinynet, the test network of the hosted environments, in the registry.
    'src/migrations/1799283000000-BitcoinMutinynet.ts',
    // Which entries of the registry are the same asset.
    'src/migrations/1799490000000-AssetIdentity.ts',
    // The networks and assets of the EVM family in the registry.
    'src/migrations/1799520000000-EvmAssets.ts',
    'src/migrations/1799548800000-EvmReceive.ts',
    // The coin of the Waystone test network in the registry.
    'src/migrations/1799555100000-WaystoneAsset.ts',
    // The swap through DFX: its assets and the swap of a payment.
    'src/swap/**/*.ts',
    'src/migrations/1799512000000-DfxSwap.ts',
    'src/migrations/1799512100000-DfxSwapIndexes.ts',
    // The PDF receipts of chain transactions (from the database).
    'src/receipts/**/*.ts',
    'src/bitcoin/receipt/**/*.ts',
    'src/config/wallet-features.ts',
    'src/config/wallet-feature.guard.ts',
    // The fiat balances: the tables on the DFX link of the DFX history, and the route.
    'src/migrations/1799100000000-FiatBalance.ts',
    'src/fiat/**/*.ts',
    // The destination check of the send field (its BOLT11 decoder is covered by `npm run test:spark`).
    'src/destination/**/*.ts',
    // The pre-computed portfolio (endpoint side; the sync job is under src/sync/).
    'src/portfolio/**/*.ts',
    'src/migrations/1798800000000-PortfolioHistory.ts',
    // The fiat balances as holdings of the portfolio.
    'src/migrations/1799120000000-PortfolioFiatHolding.ts',
    // The business receipts of the merged history (from the database).
    'src/business-receipts/**/*.ts',
    // The wallets of an account (endpoint side).
    'src/wallets/**/*.ts',
    'src/migrations/1799010000000-WalletManagement.ts',
    // The device account of a hardware wallet: its binding and the proof of its key.
    'src/migrations/1799470000000-DeviceAccounts.ts',
    'src/migrations/1799578200000-DeviceAccountIndexes.ts',
    'src/bitcoin/signed-message.ts',
    'src/config/wallet-lifetimes.ts',
    // The reload secret of a wallet session.
    'src/session-reload/**/*.ts',
    'src/migrations/1799140000000-SessionReloadSecret.ts',
    // The last use of a session: the idle limit of its reload secret.
    'src/migrations/1799226000000-SessionLastUse.ts',
    // The settings of a wallet account and the names of its watch-only wallets.
    'src/wallet-settings/**/*.ts',
    'src/migrations/1799170000000-WalletSettingsNames.ts',
    // The expert mode and the network mode of a wallet account.
    'src/migrations/1799284000000-WalletExpertNetworkMode.ts',
    // The contact book of a wallet account.
    'src/contacts/**/*.ts',
    'src/migrations/1799492160000-WalletContacts.ts',
    // Its live event: the triggers that notify the account of a changed contact.
    'src/migrations/1799561300000-ContactLiveEvents.ts',
    // The opaque ids of the merged history (feature opaqueHistoryIds; the module is under src/dfx-history/).
    'src/migrations/1799172400000-OpaqueHistoryId.ts',
    // The live account events: the stream, its listener, and the triggers that notify.
    'src/live-events/**/*.ts',
    'src/migrations/1799210000000-LiveAccountEvents.ts',
    // The e-mail login: its routes, keys, throttle, secrets, and table.
    'src/email-login/**/*.ts',
    'src/config/email-login-secrets.ts',
    'src/migrations/1799231000000-EmailLogin.ts',
    // The Waystone regtest experiment: its routes, the live path, and its tables (the sync job is under src/sync/).
    'src/waystone/**/*.ts',
    'src/migrations/1799240000000-WaystoneRegtest.ts',
    // Its shared mode: the scanned blocks and the submissions of the payments.
    'src/migrations/1799250000000-WaystoneSharedMode.ts',
    'src/migrations/1799260000000-WaystoneQueueCheck.ts',
    // The welcome grant of the shared mode, the stable live address and the incoming outputs.
    'src/migrations/1799270000000-WaystoneWelcomeGrant.ts',
    // The triple key of the DFX test network v2: the hard cut of the shared mode.
    'src/migrations/1799280000000-WaystoneTripleKey.ts',
    // The proof that a scan read a live address, and the push of every change of `balanceStale`.
    'src/migrations/1799561400000-WaystoneAddressScan.ts',
    // Only the roles of the sync job may call the functions of a scan.
    'src/migrations/1799578260000-WaystoneScanRights.ts',
    // The EVM networks: the code the sync service shares with the simulator, and the chain head and fees (the client and
    // the jobs are under src/sync/).
    'src/evm/**/*.ts',
    'src/migrations/1799531400000-EvmChain.ts',
    // Their account data: addresses, balances, transactions, transfers.
    'src/migrations/1799541600000-EvmAccounts.ts',
    'src/migrations/1799557300000-EvmLiveHeads.ts',
    // Their payments, and the assets the wallet sends.
    'src/migrations/1799580060000-EvmPayments.ts',
    'src/migrations/1799580120000-EvmSend.ts',
    // The exchange of ZCHF, FPS and WFPS and the dEURO savings: the routes and the contract state they read.
    'src/deuro-frankencoin/**/*.ts',
    'src/migrations/1799553700000-DeuroFrankencoinState.ts',
    'src/migrations/1799555000000-DeuroFrankencoinReload.ts',
    'src/migrations/1799561200000-DeuroFrankencoinAccount.ts',
    'src/migrations/1799562000000-DeuroFrankencoinReloadTime.ts',
    'src/migrations/1799573500000-DeuroFrankencoinBounds.ts',
    'src/migrations/1799577000000-DeuroFrankencoinReloadId.ts',
    // The rules generation of every Waystone row: the standard of waystone.info on a chain of its own.
    'src/migrations/1799561961000-WaystoneRulesVersion.ts',
  ],
  // The regtest integration tests run on their own: `npm run test:sync:regtest`.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/test/sync/regtest/'],
  coverageReporters: ['text', 'text-summary'],
  coverageThreshold: { global: { branches: 100, functions: 100, lines: 100, statements: 100 } },
};
