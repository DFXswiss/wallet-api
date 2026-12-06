/**
 * The codes of the payment routes (`POST account`, `prepare`, `submit` of `/v1/wallet/bitcoin/:blockchain/`) with the
 * sentence the user sees and whether the same request can succeed when it is sent again. The client shows `message`
 * (the passkey app uses the English sentence as its translation key) and offers a retry only when `retryable` is true;
 * it never has to show a code or guess. A code answers with its entry on every route that answers it.
 */
export type WalletErrorEntry = { message: string; retryable: boolean };

export const WALLET_ERROR_CATALOG: Readonly<Record<string, WalletErrorEntry>> = {
  // The life cycle of a payment.
  PaymentUnresolved: {
    message: 'Another payment from this wallet is still being sent. Please wait until it is sent or has failed.',
    retryable: true,
  },
  PaymentNotSubmitted: {
    message: 'This payment was not sent. Nothing left your wallet.',
    retryable: false,
  },
  PrepareExpired: {
    message: 'This payment expired before it was sent. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  PrepareNotFound: {
    message: 'This payment is not known. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  BroadcastRejected: {
    message: 'The Bitcoin network refused this payment. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  BroadcastFailed: {
    message: 'This payment could not be sent within 24 hours. Nothing left your wallet. Please start a new payment.',
    retryable: false,
  },
  // The signed payment does not fit the prepared one.
  SubmitPayloadInvalid: {
    message: 'The signed payment could not be read. Nothing was sent.',
    retryable: false,
  },
  TransactionInvalid: {
    message: 'The signed payment could not be read. Nothing was sent.',
    retryable: false,
  },
  TransactionMismatch: {
    message: 'The signed payment differs from the prepared one. Nothing was sent.',
    retryable: false,
  },
  TransactionNotSigned: {
    message: 'The payment is not signed completely. Nothing was sent.',
    retryable: false,
  },
  SignatureInvalid: {
    message: 'The signature of the payment is not valid. Nothing was sent.',
    retryable: false,
  },
  // The request cannot succeed as it is.
  AmountInvalid: {
    message: 'Please enter an amount of at least 1 sat.',
    retryable: false,
  },
  AmountBelowDust: {
    message: 'The amount is too small to be sent to this address.',
    retryable: false,
  },
  InsufficientFunds: {
    message: 'Your balance is not enough for this amount and the network fee.',
    retryable: false,
  },
  FeeExceedsAmount: {
    message: 'The network fee would be higher than the amount.',
    retryable: false,
  },
  TooManyInputs: {
    message: 'This amount needs too many coins for one payment. Please send a smaller amount.',
    retryable: false,
  },
  PsbtTooLarge: {
    message: 'This amount needs too many coins for one payment. Please send a smaller amount.',
    retryable: false,
  },
  DestinationInvalid: {
    message: 'This is not a valid Bitcoin address.',
    retryable: false,
  },
  DestinationWrongNetwork: {
    message: 'This address belongs to another Bitcoin network.',
    retryable: false,
  },
  DestinationIsOwnAddress: {
    message: 'This is an address of your own wallet.',
    retryable: false,
  },
  AddressInvalid: {
    message: 'The wallet addresses are not valid for this network.',
    retryable: false,
  },
  AddressNotOwned: {
    message: 'An address of this wallet belongs to another wallet.',
    retryable: false,
  },
  FeeRateChoiceInvalid: {
    message: 'Please choose a valid network fee.',
    retryable: false,
  },
  HistoryLimitInvalid: {
    message: 'The history could not be loaded with these settings.',
    retryable: false,
  },
  TooManyAddresses: {
    message: 'This wallet has asked for too many addresses. Please try again in a few days.',
    retryable: false,
  },
  DescriptorNotRegistered: {
    message: 'This wallet has no addresses yet.',
    retryable: false,
  },
  EsploraNotConfigured: {
    message: 'This Bitcoin network is not available.',
    retryable: false,
  },
  // Wait for the sync service, the lock or the limit.
  AccountSyncPending: {
    message: 'Your wallet is still being synchronised. Please try again in a few seconds.',
    retryable: true,
  },
  ChainSyncStale: {
    message: 'The Bitcoin network data is not up to date. Please try again in a few seconds.',
    retryable: true,
  },
  FeeEstimatesStale: {
    message: 'The network fees are being updated. Please try again in a few seconds.',
    retryable: true,
  },
  FeeEstimatesUnavailable: {
    message: 'No network fee is available yet. Please try again later.',
    retryable: true,
  },
  SpendLockBusy: {
    message: 'The service is busy. Please try again in a few seconds.',
    retryable: true,
  },
  PrepareRateLimited: {
    message: 'Too many payments were started. Please try again in a minute.',
    retryable: true,
  },
  AccountRateLimited: {
    message: 'Your wallet was refreshed too often. Please try again in a minute.',
    retryable: true,
  },
};
