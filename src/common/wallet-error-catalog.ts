/**
 * The codes of the payment routes (`POST account`, `prepare`, `prepare/:prepareId/cancel`, `submit`, `outgoing/:txid/cancel`,
 * `outgoing/:txid/speed-up`, `incoming/:txid/speed-up` of `/v1/wallet/bitcoin/:blockchain/`, and those of
 * `/v1/wallet/evm/:network/`) with the sentence the user sees (`userMessage`) and whether the same request can succeed when it is sent again (`retryable`).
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
  // The prepared payment ended before it was sent; `reason` names the cause when it is known. One of Bitcoin never ends
  // because time passed, one of an EVM network does after 10 minutes.
  PrepareExpired: {
    userMessage: 'This payment can no longer be sent. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  PrepareAlreadySubmitted: {
    userMessage: 'This payment was already submitted. Please check its status before you pay again.',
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
  // For the rate of a speed-up only when no rate from the floor up to the maximum of a custom fee rate passes its rate
  // guards; when a lower rate does, the answer is FeeRateOutOfRange with that range.
  SpeedUpNotPossible: {
    userMessage: 'This transaction cannot be sped up.',
    retryable: false,
  },
  PaymentAlreadyConfirmed: {
    userMessage: 'This payment is already confirmed. It needs no speed-up.',
    retryable: false,
  },
  // Answered when a queued or sent payment of the outbox or a stored mempool transaction spends an output of the live
  // version. A queued one is not out yet, so the text says "spends or is about to spend".
  PaymentSpentOnward: {
    userMessage: 'Another payment spends or is about to spend an output of this payment, so it cannot be sped up now.',
    retryable: false,
  },
  PaymentNotReplaceable: {
    userMessage: 'This payment was sent without the option to replace it, so it cannot be sped up.',
    retryable: false,
  },
  // Only the outgoing speed-up answers it, always with `min` (README.md "Speed up a transaction"): the rate may be
  // refused because it is not above `currentFeeRate`, because the replacement pays no higher own rate than the live
  // version, or because it does not outbid a stuck cancellation, so the text names no cause.
  FeeRateTooLow: {
    userMessage: 'This fee rate is too low for this speed-up. Please choose at least the rate named.',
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
  // Answered when the transaction left the mempool (dropped), and when its sender in this service queued, sent or got
  // into a block another version of it (a speed-up or cancellation), or another version of it is in a block: a queued
  // version may still be refused by the node, so the text offers "is replacing it" beside "it left the mempool".
  ParentReplaced: {
    userMessage:
      'This transaction cannot be sped up: it left the mempool, or its sender replaced it or is replacing it with another version.',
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
  // Answered while the fee of the transaction itself (incoming) or of one of its unconfirmed ancestors is not stored,
  // or the chain of one of them may go on beyond what is stored (its unconfirmed parents, and so their fees, unknown).
  AncestryUnknown: {
    userMessage:
      'The fees of this transaction and of the unconfirmed transactions it depends on are not all known yet. Please try again in a few minutes.',
    retryable: true,
  },
  // Answered when the requested rate is not above the transaction's current fee rate as the incoming answer shows it
  // (`currentFeeRate`, its package rate rounded UP). The transaction itself may pay a little less, so the text speaks of
  // that current fee rate, not of what the transaction pays.
  ParentFeeSufficient: {
    userMessage:
      "This fee rate is not higher than the transaction's current fee rate. Please choose a higher fee rate.",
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
  WalletNotFound: {
    userMessage: 'This wallet is not known. Please reload the wallet.',
    retryable: false,
  },
  // A payment from an `xpub` wallet no proof of its key bound (README.md "Hardware wallets").
  ProofRequired: {
    userMessage: 'This account is watch-only. Please confirm it with your hardware wallet first.',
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
  // OpenCryptoPay (`/v1/wallet/open-crypto-pay`, feature `openCryptoPay`).
  OpenCryptoPayNotFound: {
    userMessage: 'This payment request is not known. Please scan it again.',
    retryable: false,
  },
  OpenCryptoPayNotReady: {
    userMessage: 'This payment is not ready yet. Please wait a moment or scan the code again.',
    retryable: true,
  },
  OpenCryptoPayMethodUnavailable: {
    userMessage: 'This way of paying is not available for this payment. Please choose another one.',
    retryable: false,
  },
  OpenCryptoPayExpired: {
    userMessage: 'This payment request has expired. Nothing left your wallet. Please request it again.',
    retryable: false,
  },
  // Also answered by a Spark send of the same payment.
  OpenCryptoPayUnresolved: {
    userMessage:
      'You already paid this request or its payment is still being processed. It is not paid a second time; please wait for the result.',
    retryable: false,
  },
  OpenCryptoPayNotRecoverable: {
    userMessage: 'The coins of this payment cannot be taken back now.',
    retryable: false,
  },
  OpenCryptoPayRateLimited: {
    userMessage: 'Too many payment requests were opened. Please try again in a minute.',
    retryable: true,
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
  SwapInvalid: {
    userMessage: 'The details of this swap are not valid. Please start the swap again.',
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
  // `min` and `max` of the answer, and `GET fees` answers them as `custom` before the user types. The outgoing speed-up
  // also answers it with the range of the rates it can take now, below the requested one (README.md "Speed up a
  // transaction"), and the recovery of an OpenCryptoPay payment with the lowest rate that outbids a stuck one as `min`.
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
  // The routes of the EVM networks (`/v1/wallet/evm/:network/`).
  EvmNetworkUnknown: {
    userMessage: 'This network is not available.',
    retryable: false,
  },
  AddressNotRegistered: {
    userMessage: 'This wallet has no address on this network yet.',
    retryable: false,
  },
  AssetUnsupported: {
    userMessage: 'The wallet cannot send this asset.',
    retryable: false,
  },
  NonceTaken: {
    userMessage: 'Another payment of this address was sent first. Nothing was sent. Please start a new payment.',
    retryable: false,
  },
  // What became of a payment of an EVM network that cannot be sped up or cancelled anymore (docs/evm-foundation.md,
  // section 9, "States and transitions"), beside the codes it shares with Bitcoin.
  PaymentBeingChecked: {
    userMessage: 'Your payment is being checked. Please do not send it again.',
    retryable: false,
  },
  PaymentInBlock: {
    userMessage:
      'This payment is in a block but not final yet. It can no longer be changed. Please do not send it again.',
    retryable: false,
  },
  CancellationInBlock: {
    userMessage: 'The cancellation of this payment is in a block but not final yet. Please wait until it is final.',
    retryable: false,
  },
  PaymentReverted: {
    userMessage:
      'This payment failed on the network. A network fee was charged. Please check your balance before you send it again.',
    retryable: false,
  },
  // The coin of an EVM network that pays the fee, also of a token.
  InsufficientFundsForFee: {
    userMessage: 'Your balance is not enough for the network fee.',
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
  // The contact book of a wallet account (`/v1/wallet/contacts`, README.md "Contacts"). No sentence repeats a name or an
  // address.
  ContactNameInvalid: {
    userMessage: 'Please enter a name of 1 to 64 characters.',
    retryable: false,
  },
  ContactAddressesInvalid: {
    userMessage: 'Please enter at least one address for this contact.',
    retryable: false,
  },
  ContactAddressLimit: {
    userMessage: 'This contact has too many addresses. Please remove some of them.',
    retryable: false,
  },
  ContactAddressUnrecognized: {
    userMessage: 'This is not an address the wallet knows. Please check what you scanned or entered.',
    retryable: false,
  },
  ContactAddressNotReusable: {
    userMessage: 'This is a payment request and cannot be saved. Please enter an address that can be paid again.',
    retryable: false,
  },
  ContactAddressUnsupported: {
    userMessage: 'The wallet cannot send to this kind of address, so it cannot be saved.',
    retryable: false,
  },
  ContactAddressDuplicate: {
    userMessage: 'This address is already saved in your contacts.',
    retryable: false,
  },
  ContactLimit: {
    userMessage: 'Your contact book is full. Please delete a contact first.',
    retryable: false,
  },
  ContactNotFound: {
    userMessage: 'This contact does not exist any more.',
    retryable: false,
  },
  ContactChanged: {
    userMessage: 'This contact was changed in the meantime. Please check it and try again.',
    retryable: false,
  },
  ContactsRateLimited: {
    userMessage: 'Too many requests for your contacts. Please try again later.',
    retryable: true,
  },
  // The reload of an asset (docs/asset-prices.md, "Reload").
  AssetReloadRateLimited: {
    userMessage: 'Too many reloads. Please try again later.',
    retryable: true,
  },
  AssetReloadBusy: {
    userMessage: 'The reload could not be started right now. Please try again in a moment.',
    retryable: true,
  },
  // The Waystone regtest experiment (feature `waystoneRegtest`, README.md "Waystone regtest experiment"): regtest play
  // money of an isolated test node or of the shared test network, never of a network with real value.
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
  // A stable live address of the shared test network never changes and never becomes disposable (README.md, "Welcome
  // grant").
  WaystoneStableAddressLocked: {
    userMessage: 'This wallet already has its fixed address on the test network. It cannot be replaced.',
    retryable: false,
  },
  WaystoneKeyTypeRetired: {
    userMessage: 'This key type is no longer used on the test network. Please update the app.',
    retryable: false,
  },
  WaystoneStableAddressRequired: {
    userMessage: 'The shared test network takes only the fixed address of the wallet. Please update the app.',
    retryable: false,
  },
  // Prepared from an earlier address of the wallet, or its coins were spent or taken by another payment meanwhile, or
  // one is a coinbase output that lost its 100 confirmations in a reorg.
  WaystonePrepareStale: {
    userMessage:
      'This payment is out of date: its address or its coins are no longer usable. Please start a new payment.',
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
 * The sentence of `PrepareExpired`, `BroadcastRejected` and `BroadcastFailed` for a transaction that was to replace a
 * payment (a cancellation, a speed-up, or what takes the coins of an OpenCryptoPay payment back) and was not sent itself,
 * whatever the `reason`. Their own sentences invite a new payment; here the payment to be replaced may still be confirmed.
 */
export const REPLACEMENT_NOT_SENT =
  'This transaction was meant to replace a payment that was already sent, and was not sent itself. That payment may still be confirmed. Please check its status before you try again.';

/**
 * Reasons a code is answered with (`reason` of the error), each with a sentence of its own that replaces the code's:
 * the code stays what released clients compare, and the user is told why. `hostNotAllowed`: `DestinationUnsupported`
 * for an LNURL-pay or a Lightning address of a host that is not on the environment's list (docs/spark-scan-to-pay.md,
 * section 4), with the sentence the app shows for a lookup refused for the same reason. `notAPayment`,
 * `nameNotSupported`, `assetNotListed` (`DestinationUnsupported`) and `evmAddressInvalid` (`DestinationInvalid`, whose
 * own sentence names Bitcoin) are those of the EVM networks (docs/evm-foundation.md, section 10), and so are
 * `evmAmountInvalid`, `evmBroadcastRejected`, `evmChainSyncStale` and `evmPaymentNotBroadcast`, each for the code it is
 * named after: the sentence of that code names Bitcoin and is the translation key of released clients, so it stays.
 * `evmReplacementRejected` (`BroadcastRejected`): a speed-up or a cancellation was refused, and the payment it was to
 * replace is still on its way. `evmPaymentInProgress` and `evmPaymentOvertaken` come with any code whose own sentence
 * says that nothing was sent, when that is not proven for the whole payment: another version of it can still be mined,
 * or its nonce was used without it. `evmPaymentCancelled` (`PaymentCancelled`) names the fee and no coins of
 * Bitcoin, and `evmPrepareNotFound` (`PrepareNotFound`) is for an id nobody knows anymore, which can have been that of a
 * replacement.
 * `released`, `superseded`, `inputsSpent` and `feeTooLow`: why a prepared Bitcoin payment can no longer be sent
 * (`PrepareExpired`, docs/payment-lifecycle.md). They may ask for a new payment because that answer ends the prepared
 * one. The last two also name why the node refused a payment (`BroadcastRejected`).
 * `alreadySent`: `PaymentUnresolved` of a prepare that built exactly a transaction that was sent already. Waiting, as
 * the code's own sentence asks, may never end for it (a payment the node refuses only for its fee stays `broadcast`), so
 * its sentence says that the payment is out and names only what always conflicts with it, a speed-up or a cancellation:
 * never a new payment or a higher fee, which can spend other coins, so that both would be made. `refusedAfterSent`:
 * `BroadcastRejected` of a payment the node had taken before it refused it; other nodes may still hold it.
 */
export const WALLET_ERROR_REASONS = {
  alreadySent: {
    userMessage:
      'This payment is already on its way, so it is not sent a second time. If it is not confirmed yet, you can speed it up or cancel it where the wallet offers this.',
    retryable: false,
  },
  refusedAfterSent: {
    userMessage:
      'The Bitcoin network had accepted this payment and now refuses it. It may still be confirmed. Please check your history and your balance before you pay again.',
    retryable: false,
  },
  released: {
    userMessage: 'This payment was discarded before it was sent. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  superseded: {
    userMessage: 'A newer payment replaced this one. Nothing left your wallet with it. Please start a new payment.',
    retryable: false,
  },
  inputsSpent: {
    userMessage:
      'The coins of this payment were spent in the meantime. This payment was not sent. Please check your balance and start a new payment.',
    retryable: false,
  },
  feeTooLow: {
    userMessage: 'The Bitcoin network now asks for a higher fee. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  notAPayment: {
    userMessage: 'This request asks for something other than a simple payment. The wallet cannot carry it out.',
    retryable: false,
  },
  nameNotSupported: {
    userMessage: 'The wallet cannot send to a name yet. Please ask the recipient for the address.',
    retryable: false,
  },
  assetNotListed: {
    userMessage: 'This request asks for a token the wallet does not support.',
    retryable: false,
  },
  evmAddressInvalid: {
    userMessage: 'This address is not valid. Please check what you scanned or entered.',
    retryable: false,
  },
  evmAmountInvalid: {
    userMessage: 'This amount is not valid. Please enter another amount.',
    retryable: false,
  },
  evmBroadcastRejected: {
    userMessage: 'The network refused this payment. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  evmChainSyncStale: {
    userMessage: 'The network data is not up to date. Please try again in a few seconds.',
    retryable: true,
  },
  evmPaymentCancelled: {
    userMessage: 'This payment was cancelled. It did not reach its destination. A network fee was charged.',
    retryable: false,
  },
  evmPaymentInProgress: {
    userMessage: 'Nothing new was sent. Your payment is still being processed. Please do not send it again.',
    retryable: false,
  },
  evmPaymentOvertaken: {
    userMessage:
      'The transaction number (nonce) of this payment was used without it. Please check your balance before you send it again.',
    retryable: false,
  },
  evmPrepareNotFound: {
    userMessage: 'This payment is not known. Please check your payments before you start a new one.',
    retryable: false,
  },
  evmPaymentNotBroadcast: {
    userMessage: 'This payment is still being sent. Please try again once the network has accepted it.',
    retryable: true,
  },
  evmReplacementRejected: {
    userMessage:
      'The network refused this change. Your original payment is still on its way. Please do not send it again.',
    retryable: false,
  },
  hostNotAllowed: {
    userMessage:
      'This payment request leads to a server the wallet does not pay. Nothing was paid. Please check the code with the receiver.',
    retryable: false,
  },
} as const satisfies Record<string, WalletErrorEntry>;
