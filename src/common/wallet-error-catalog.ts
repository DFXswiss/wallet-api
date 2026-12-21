/**
 * The codes of the payment routes (`POST account`, `prepare`, `prepare/:prepareId/cancel`, `submit`, `outgoing/:txid/cancel`,
 * `outgoing/:txid/speed-up`, `incoming/:txid/speed-up` of `/v1/wallet/bitcoin/:blockchain/`) with the
 * sentence the user sees (`userMessage`) and whether the same request can succeed when it is sent again (`retryable`).
 * The client shows `userMessage` (the passkey app uses the English sentence as its translation key) and offers a retry
 * only when `retryable` is true; it never has to show a code or guess. `message` stays the code, as released clients
 * compare it. A code answers with its entry on every route that answers it, whichever route that is.
 */
export type WalletErrorEntry = {
  userMessage: string;
  retryable: boolean;
  /**
   * The sentence instead of `userMessage` when the error's `packageFee` is above 0: the fee is high because it also
   * pays for an unconfirmed incoming payment (child pays for parent), which the user should be told with what helps.
   */
  packageFeeMessage?: string;
};

export const WALLET_ERROR_CATALOG: Readonly<Record<string, WalletErrorEntry>> = {
  // The life cycle of a payment.
  PaymentUnresolved: {
    userMessage: 'Another payment from your account is still being sent. Please wait until it is sent or has failed.',
    retryable: true,
  },
  PaymentNotSubmitted: {
    userMessage: 'This payment was not sent. Nothing left your wallet.',
    retryable: false,
  },
  PrepareExpired: {
    userMessage: 'This payment expired before it was sent. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  PrepareAlreadySubmitted: {
    userMessage: 'This payment was already submitted and can no longer be cancelled.',
    retryable: false,
  },
  PrepareNotFound: {
    userMessage: 'This payment is not known. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  BroadcastRejected: {
    userMessage: 'The Bitcoin network refused this payment. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  BroadcastFailed: {
    userMessage:
      'This payment could not be sent within 24 hours. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  // Cancelling a sent payment (`outgoing/:txid/cancel`, feature `bitcoinCancel`).
  PaymentNotFound: {
    userMessage: 'This payment is not a payment of this wallet that is being sent.',
    retryable: false,
  },
  PaymentConfirmed: {
    userMessage: 'This payment is already confirmed and can no longer be cancelled.',
    retryable: false,
  },
  PaymentNotBroadcast: {
    userMessage: 'This payment is still being sent. Please try again once the Bitcoin network has accepted it.',
    retryable: true,
  },
  PaymentNotCancellable: {
    userMessage: 'This payment can no longer be cancelled.',
    retryable: false,
  },
  CancelPending: {
    userMessage: 'A cancellation of this payment is already being sent.',
    retryable: false,
  },
  PaymentHasDescendants: {
    userMessage:
      'Another payment already spends an output of this payment, so it cannot be cancelled now. Please wait until it is confirmed.',
    retryable: false,
  },
  PaymentCancelled: {
    userMessage: 'This payment was cancelled. It did not reach its destination; the coins are back in your wallet.',
    retryable: false,
  },
  CancelNotAffordable: {
    userMessage: 'This payment is too small to cancel: the fee of the cancellation would take all of it.',
    retryable: false,
  },
  // Speeding up a transaction (`outgoing/:txid/speed-up`, `incoming/:txid/speed-up`, feature `bitcoinSpeedUp`).
  SpeedUpNotPossible: {
    userMessage: 'This transaction cannot be sped up.',
    retryable: false,
  },
  PaymentAlreadyConfirmed: {
    userMessage: 'This payment is already confirmed. It needs no speed-up.',
    retryable: false,
  },
  PaymentSpentOnward: {
    userMessage:
      'Another payment already spends an output of this payment, so it cannot be sped up now. Please wait until it is confirmed.',
    retryable: false,
  },
  PaymentNotReplaceable: {
    userMessage: 'This payment was sent without the option to replace it, so it cannot be sped up.',
    retryable: false,
  },
  FeeRateTooLow: {
    userMessage: 'This fee rate is not higher than the current one. Please choose a higher fee rate.',
    retryable: false,
  },
  SpeedUpSendsEverything: {
    userMessage:
      'This payment sent everything and your wallet has no further confirmed coins, so its fee cannot be raised without lowering the amount.',
    retryable: false,
  },
  PaymentSpedUp: {
    userMessage: 'Another version of this payment takes its place.',
    retryable: false,
  },
  ParentNotFound: {
    userMessage: 'This transaction is not known.',
    retryable: false,
  },
  ParentConfirmed: {
    userMessage: 'This transaction is already confirmed. It needs no speed-up.',
    retryable: false,
  },
  ParentReplaced: {
    userMessage: 'This transaction is no longer waiting for a block: it was replaced or dropped.',
    retryable: false,
  },
  ParentIsOutgoingPayment: {
    userMessage: 'This is a payment of your wallet. Please speed it up as a sent payment.',
    retryable: false,
  },
  OutputNotSpendable: {
    userMessage: 'This transaction pays nothing to this wallet that it could spend.',
    retryable: false,
  },
  OutputAlreadySpent: {
    userMessage: 'What this transaction pays to your wallet is already being spent.',
    retryable: false,
  },
  OutputBelowCost: {
    userMessage: 'What this transaction pays to your wallet is too small to pay for the speed-up.',
    retryable: false,
  },
  AncestryUnknown: {
    userMessage: 'This transaction depends on transactions that are not known yet. Please try again in a few minutes.',
    retryable: true,
  },
  ParentFeeSufficient: {
    userMessage: 'This transaction already pays this fee rate. Please choose a higher fee rate.',
    retryable: false,
  },
  // The signed payment does not fit the prepared one.
  SubmitPayloadInvalid: {
    userMessage: 'The signed payment could not be read. Nothing was sent.',
    retryable: false,
  },
  TransactionInvalid: {
    userMessage: 'The signed payment could not be read. Nothing was sent.',
    retryable: false,
  },
  TransactionMismatch: {
    userMessage: 'The signed payment differs from the prepared one. Nothing was sent.',
    retryable: false,
  },
  TransactionNotSigned: {
    userMessage: 'The payment is not signed completely. Nothing was sent.',
    retryable: false,
  },
  SignatureInvalid: {
    userMessage: 'The signature of the payment is not valid. Nothing was sent.',
    retryable: false,
  },
  // The confirmation of the payment (feature `transactionPasskeyConfirmation`): with the passkey, or with the wallet
  // password for an e-mail account, so the text names neither.
  TransactionConfirmationRequired: {
    userMessage: 'Please confirm this payment. Nothing was sent.',
    retryable: false,
  },
  TransactionConfirmationInvalid: {
    userMessage: 'The confirmation of this payment is not valid. Nothing was sent.',
    retryable: false,
  },
  // The request cannot succeed as it is.
  AddressesOfSeveralWallets: {
    userMessage: 'A payment can only spend the coins of one wallet. Please send from one wallet at a time.',
    retryable: false,
  },
  ImportIdInvalid: {
    userMessage: 'This imported wallet is not known. Please reload the wallet.',
    retryable: false,
  },
  WalletSelectorInvalid: {
    userMessage: 'This wallet cannot be shown this way. Please reload the wallet.',
    retryable: false,
  },
  AmountInvalid: {
    userMessage: 'This amount is not valid. Please enter an amount of at least 1 sat and at most 21 million BTC.',
    retryable: false,
  },
  AmountBelowDust: {
    userMessage: 'The amount is too small to be sent to this address.',
    retryable: false,
  },
  InsufficientFunds: {
    userMessage: 'Your balance is not enough for this amount and the network fee.',
    retryable: false,
  },
  FeeExceedsAmount: {
    userMessage: 'The network fee would be higher than the amount.',
    retryable: false,
    packageFeeMessage:
      'The network fee would be higher than the amount, because it also pays for an incoming payment that is not confirmed yet. Choose a lower fee, wait for the confirmation, or send a larger amount.',
  },
  TooManyInputs: {
    userMessage: 'This amount needs too many coins for one payment. Please send a smaller amount.',
    retryable: false,
  },
  PsbtTooLarge: {
    userMessage: 'This amount needs too many coins for one payment. Please send a smaller amount.',
    retryable: false,
  },
  TooManyUnconfirmedAncestors: {
    userMessage:
      'This payment would depend on too many unconfirmed payments. Please wait for a confirmation and try again.',
    retryable: true,
  },
  DestinationInvalid: {
    userMessage: 'This is not a valid Bitcoin address.',
    retryable: false,
  },
  DestinationWrongNetwork: {
    userMessage: 'This address belongs to another Bitcoin network.',
    retryable: false,
  },
  // The destination check of the send field (`POST /v1/wallet/destination`).
  DestinationUnrecognized: {
    userMessage: 'This is not a destination the wallet can pay. Please check what you scanned or entered.',
    retryable: false,
  },
  DestinationUnsupported: {
    userMessage: 'The wallet cannot pay this kind of destination yet.',
    retryable: false,
  },
  DestinationOtherNetwork: {
    userMessage: 'This destination belongs to another network.',
    retryable: false,
  },
  DestinationExpired: {
    userMessage: 'This invoice has expired. Please ask the recipient for a new one.',
    retryable: false,
  },
  DestinationRateLimited: {
    userMessage: 'Too many destinations were checked. Please try again in a minute.',
    retryable: true,
  },
  // The LNURL lookups of scan to pay (`/v1/wallet/lnurl/lookups`).
  LnurlLookupTooMany: {
    userMessage: 'Other payment requests are still being looked up. Please wait a moment and try again.',
    retryable: true,
  },
  LnurlLookupRateLimited: {
    userMessage: 'Too many payment requests were looked up. Please try again in a minute.',
    retryable: true,
  },
  LnurlLookupNotFound: {
    userMessage: 'This payment request is not known. Please scan it again.',
    retryable: false,
  },
  // A Spark send of a lookup (`POST /v1/wallet/spark/send` with `lookupId`).
  LnurlLookupNotReady: {
    userMessage: 'This payment request is still being looked up. Please wait a moment.',
    retryable: true,
  },
  LnurlLookupFailed: {
    userMessage: 'This payment request cannot be paid. Nothing left your wallet. Please scan it again.',
    retryable: false,
  },
  SparkLookupConflict: {
    userMessage: 'This payment names a destination and a payment request. Please start the payment again.',
    retryable: false,
  },
  DestinationIsOwnAddress: {
    userMessage: 'This is an address of your own wallet.',
    retryable: false,
  },
  SaleInvalid: {
    userMessage: 'The details of this sale are not valid. Please start the sale again.',
    retryable: false,
  },
  AddressInvalid: {
    userMessage: 'The wallet addresses are not valid for this network.',
    retryable: false,
  },
  DerivationUnknown: {
    userMessage: 'Your hardware wallet cannot sign this payment. Please send from one account of the device.',
    retryable: false,
  },
  FeeRateChoiceInvalid: {
    userMessage: 'Please choose a valid network fee.',
    retryable: false,
  },
  // A fixed sentence like every entry: the passkey app uses it as its translation key. The bounds travel as the fields
  // `min` and `max` of the answer, and `GET fees` answers them as `custom` before the user types.
  FeeRateOutOfRange: {
    userMessage: 'This fee rate is not possible right now. Please enter a fee rate within the limits shown.',
    retryable: false,
  },
  HistoryLimitInvalid: {
    userMessage: 'The history could not be loaded with these settings.',
    retryable: false,
  },
  TooManyAddresses: {
    userMessage: 'This wallet has asked for too many addresses. Please try again in a few days.',
    retryable: false,
  },
  DescriptorNotRegistered: {
    userMessage: 'This wallet has no addresses yet.',
    retryable: false,
  },
  EsploraNotConfigured: {
    userMessage: 'This Bitcoin network is not available.',
    retryable: false,
  },
  // Wait for the sync service, the lock or the limit.
  AccountSyncPending: {
    userMessage: 'Your wallet is still being synchronised. Please try again in a few seconds.',
    retryable: true,
  },
  ChainSyncStale: {
    userMessage: 'The Bitcoin network data is not up to date. Please try again in a few seconds.',
    retryable: true,
  },
  FeeEstimatesStale: {
    userMessage: 'The network fees are being updated. Please try again in a few seconds.',
    retryable: true,
  },
  FeeEstimatesUnavailable: {
    userMessage: 'No network fee is available yet. Please try again later.',
    retryable: true,
  },
  SpendLockBusy: {
    userMessage: 'The service is busy. Please try again in a few seconds.',
    retryable: true,
  },
  PrepareRateLimited: {
    userMessage: 'Too many payments were started. Please try again in a minute.',
    retryable: true,
  },
  SubmitRateLimited: {
    userMessage: 'Too many requests were sent for your payments. Please try again in a minute.',
    retryable: true,
  },
  // The failure throttle of the e-mail login (README.md, "E-mail login"): its sign-in and password change, and the
  // payment confirmation of an e-mail account at `submit`, so the text names none of them. `retryAfter` travels with it.
  EmailLoginRateLimited: {
    userMessage: 'Too many attempts. Please try again in a few minutes.',
    retryable: true,
  },
  // The transaction confirmation of an e-mail account (README.md, "E-mail login", "Transaction confirmation"): an
  // account registered before its confirmation key existed signs in again with `confirmPublicKey`.
  ConfirmationKeyMissing: {
    userMessage: 'Please sign in again to confirm payments.',
    retryable: false,
  },
  AccountRateLimited: {
    userMessage: 'Your wallet was refreshed too often. Please try again in a minute.',
    retryable: true,
  },
  // A change of the settings of a wallet account (`POST /v1/wallet/settings`, feature `walletSettings`, README.md
  // "Wallet settings").
  SettingsEmpty: {
    userMessage: 'Please choose a setting to change.',
    retryable: false,
  },
  ExpertModeInvalid: {
    userMessage: 'The expert mode can only be switched on or off.',
    retryable: false,
  },
  NetworkModeInvalid: {
    userMessage: 'Please choose mainnet or testnet.',
    retryable: false,
  },
  NetworkModeRequiresExpertMode: {
    userMessage: 'Testnet is available only in the expert mode. Please switch the expert mode on first.',
    retryable: false,
  },
  // The Waystone regtest experiment (feature `waystoneRegtest`, README.md "Waystone regtest experiment"): regtest play
  // money of an isolated test node, never any network.
  WaystoneRateLimited: {
    userMessage: 'Too many requests for the regtest experiment. Please try again later.',
    retryable: true,
  },
  WaystoneRegtestUnavailable: {
    userMessage: 'The regtest experiment is not available here.',
    retryable: false,
  },
  WaystoneNodeUnavailable: {
    userMessage: 'The regtest node of the experiment is not available right now. Please try again later.',
    retryable: true,
  },
  WaystonePublicKeyInvalid: {
    userMessage: 'This key cannot be used for the regtest experiment.',
    retryable: false,
  },
  WaystoneRequestInvalid: {
    userMessage: 'This request of the regtest experiment could not be read.',
    retryable: false,
  },
  WaystoneAddressMismatch: {
    userMessage: 'The address does not belong to this key.',
    retryable: false,
  },
  WaystoneAddressMissing: {
    userMessage: 'Please create the regtest address first.',
    retryable: false,
  },
  // A stable live address of the shared DEV network never changes and never becomes disposable (README.md, "Welcome
  // grant").
  WaystoneStableAddressLocked: {
    userMessage: 'This wallet already has its fixed address on the test network. It cannot be replaced.',
    retryable: false,
  },
  WaystoneKeyTypeRetired: {
    userMessage: 'This key type is no longer used on the shared test network. Please update the app.',
    retryable: false,
  },
  WaystoneStableAddressRequired: {
    userMessage: 'The shared test network takes only the fixed address of the wallet. Please update the app.',
    retryable: false,
  },
  WaystonePrepareStale: {
    userMessage: 'This payment was prepared for an earlier address of the wallet. Please start a new payment.',
    retryable: false,
  },
  WaystoneFaucetUnavailable: {
    userMessage: 'The shared regtest network has no faucet. Test coins are given out by the operator.',
    retryable: false,
  },
  WaystoneFaucetLimited: {
    userMessage: 'The faucet has paid out enough for now. Please try again later.',
    retryable: true,
  },
  WaystoneDestinationInvalid: {
    userMessage: 'This is not a regtest P2MR address.',
    retryable: false,
  },
  WaystoneAmountInvalid: {
    userMessage: 'Please send an amount between 1000 sats and 21 million BTC.',
    retryable: false,
  },
  WaystoneInsufficientFunds: {
    userMessage: 'Your regtest balance is not enough for this amount and the fee.',
    retryable: false,
  },
  WaystoneUtxoLocked: {
    userMessage: 'Your coins are held by another payment. Please wait until it is sent or has expired.',
    retryable: true,
  },
  WaystonePrepareNotFound: {
    userMessage: 'This payment is not known. Please start a new payment.',
    retryable: false,
  },
  WaystonePrepareExpired: {
    userMessage: 'This payment expired before it was sent. Please start a new payment.',
    retryable: false,
  },
  WaystonePrepareUsed: {
    userMessage: 'This payment was already sent.',
    retryable: false,
  },
  WaystoneTransactionMismatch: {
    userMessage: 'The signed payment differs from the prepared one. Nothing was sent.',
    retryable: false,
  },
  WaystoneWitnessInvalid: {
    userMessage: 'The signed payment is not signed as prepared. Nothing was sent.',
    retryable: false,
  },
};

/**
 * Reasons a code is answered with (`reason` of the error), each with a sentence of its own that replaces the code's:
 * the code stays what released clients compare, and the user is told why. `hostNotAllowed`: `DestinationUnsupported`
 * for an LNURL-pay or a Lightning address of a host that is not on the environment's list (docs/spark-scan-to-pay.md,
 * section 4), with the sentence the app shows for a lookup refused for the same reason.
 */
export const WALLET_ERROR_REASONS = {
  hostNotAllowed: {
    userMessage:
      'This payment request leads to a server the wallet does not pay. Nothing was paid. Please check the code with the receiver.',
    retryable: false,
  },
} as const satisfies Record<string, WalletErrorEntry>;
