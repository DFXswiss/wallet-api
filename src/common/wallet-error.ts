import { HttpException } from '@nestjs/common';
import { REPLACEMENT_NOT_SENT, WALLET_ERROR_CATALOG, WALLET_ERROR_REASONS } from './wallet-error-catalog';

export type WalletErrorBody = {
  statusCode: number;
  code: string;
  /** The code. Released clients compare it; the sentence for the user is `userMessage`. */
  message: string;
  /** For the codes of `WALLET_ERROR_CATALOG`, on whichever route answers them: a sentence meant for the user. */
  userMessage?: string;
  /** For the codes of `WALLET_ERROR_CATALOG`: whether the same request can succeed when it is sent again. */
  retryable?: boolean;
  /**
   * For `PaymentUnresolved`: the prepared payment that is still being sent, or that sent exactly the transaction asked
   * for again, when this account has one.
   */
  prepareId?: string;
  /** For `PaymentUnresolved`: the OpenCryptoPay payment that one belongs to, when it does. */
  openCryptoPayId?: string;
  /**
   * For `FeeRateOutOfRange`: the lowest fee rate in sat/vB that a custom rate may have, or, from the outgoing speed-up,
   * the lowest step from its floor up that its rate guards do not refuse, or, from the recovery of an OpenCryptoPay
   * payment, the lowest rate that outbids a stuck one. For `FeeRateTooLow`: the lowest 0.1 step from the requested rate
   * up that the rate guards of the speed-up do not refuse (no lower bound of the accepted rates).
   */
  min?: number;
  /**
   * For `FeeRateOutOfRange`: the highest fee rate in sat/vB that a custom rate may have, or, from the outgoing speed-up,
   * the highest step below the requested rate that its rate guards do not refuse.
   */
  max?: number;
  /**
   * For `PaymentSpedUp`: on submit, the txid of the speed-up of the payment that is in a block; on cancel, the txid of
   * the payment's live version to cancel instead, which may be unconfirmed (a speed-up, or the payment itself when the
   * requested txid is a speed-up that is out of date).
   */
  replacedBy?: string;
  /**
   * For `FeeExceedsAmount`: the sats of the fee that pay for unconfirmed parents of the spent outputs (child pays for
   * parent); 0 when the fee pays for the payment alone.
   */
  packageFee?: number;
  /**
   * The whole seconds of the `Retry-After` header, for a client that cannot read response headers, on the refusals
   * whose throw site sets it (README.md lists them).
   */
  retryAfter?: number;
  /** For `SparkInvoiceSendOpen`: the send of the account that holds the invoice. */
  sendId?: string;
  /**
   * For a code answered with a sentence of its own for one reason: that reason (`WALLET_ERROR_REASONS`). For a Bitcoin
   * `PrepareExpired`: why the prepared payment can no longer be sent (`released`, `superseded`, `inputsSpent`,
   * `feeTooLow`; absent when no cause was recorded). For `BroadcastRejected`: `feeTooLow` when the node refused the fee,
   * `inputsSpent` when another transaction in its mempool spends the coins, `refusedAfterSent` when the node had taken the
   * payment before, so that it may still be confirmed. For `PaymentUnresolved`: `alreadySent` when the prepare built
   * exactly a transaction that was sent already; absent while a payment is queued.
   */
  reason?: WalletErrorReason;
  /** For a refusal about one address of a contact: its position in `addresses` of the request, from 0. */
  index?: number;
  /** For `ContactAddressDuplicate`: the contact of the same account that holds the address already. */
  contact?: { id: string; name: string };
  /** For `InsufficientFunds` of an EVM network: the asset, and amounts in its smallest unit. */
  assetId?: string;
  required?: string;
  available?: string;
  missing?: string;
};

/** The reasons of a code that has a sentence of its own for one of them (`WALLET_ERROR_REASONS`). */
export type WalletErrorReason = keyof typeof WALLET_ERROR_REASONS;

/**
 * Fields an error may carry besides its code: `prepareId` and `openCryptoPayId` (`PaymentUnresolved`), `min` and `max` of
 * `FeeRateOutOfRange` (`min` also of `FeeRateTooLow`), `replacedBy` of `PaymentSpedUp` (submit: the speed-up in a
 * block; cancel: the live version), `packageFee` of `FeeExceedsAmount`, `retryAfter`, `sendId` (`SparkInvoiceSendOpen`:
 * the Spark send that holds the invoice), `reason` (a reason of `WALLET_ERROR_REASONS`, whose sentence replaces
 * the code's), `index` (the refused address of a contact), `contact` (`ContactAddressDuplicate`: the contact of the
 * account that holds the address), and `assetId`, `required`, `available` and `missing` (`InsufficientFunds` of an EVM
 * network).
 */
export type WalletErrorDetails = {
  prepareId?: string;
  openCryptoPayId?: string;
  min?: number;
  max?: number;
  replacedBy?: string;
  packageFee?: number;
  retryAfter?: number;
  sendId?: string;
  reason?: WalletErrorReason;
  index?: number;
  contact?: { id: string; name: string };
  assetId?: string;
  required?: string;
  available?: string;
  missing?: string;
};

/**
 * The error `code` with its sentence from the catalog. `replacement`: it is about a transaction that was to replace a
 * payment and was not sent, so the sentence is {@link REPLACEMENT_NOT_SENT}; code, reason and the rest stay the same.
 */
export function walletError(
  status: number,
  code: string,
  details: WalletErrorDetails = {},
  replacement = false,
): HttpException {
  const catalogEntry = WALLET_ERROR_CATALOG[code];
  // A reason with a sentence of its own: the user is told why, not only what kind of refusal it is.
  const entry =
    catalogEntry && details.reason ? { ...catalogEntry, ...WALLET_ERROR_REASONS[details.reason] } : catalogEntry;
  // An entry may name another sentence for a fee that also pays for unconfirmed parents (`packageFee` above 0).
  const userMessage =
    entry?.packageFeeMessage !== undefined && (details.packageFee ?? 0) > 0
      ? entry.packageFeeMessage
      : entry?.userMessage;
  const body: WalletErrorBody = entry
    ? {
        statusCode: status,
        code,
        message: code,
        userMessage: replacement ? REPLACEMENT_NOT_SENT : userMessage,
        retryable: entry.retryable,
        ...details,
      }
    : { statusCode: status, code, message: code, ...details };
  return new HttpException(body, status);
}

export const WalletErrors = {
  passkeyNotConfigured: () => walletError(503, 'PasskeyNotConfigured'),
  challengeInvalid: () => walletError(400, 'ChallengeInvalid'),
  passkeyCredentialNotFound: () => walletError(404, 'PasskeyCredentialNotFound'),
  passkeyCredentialRevoked: () => walletError(401, 'PasskeyCredentialRevoked'),
  prfResultsRefused: () => walletError(400, 'PrfResultsRefused'),
  crossDeviceRegistration: () => walletError(400, 'CrossDeviceRegistration'),
  sessionRequired: () => walletError(401, 'SessionRequired'),
  sessionInvalid: () => walletError(401, 'SessionInvalid'),
  addressConflict: () => walletError(409, 'AddressConflict'),
  esploraNotConfigured: () => walletError(404, 'EsploraNotConfigured'),
  outboundRefused: () => walletError(400, 'OutboundUrlRefused'),
  outboundFailed: () => walletError(502, 'OutboundRequestFailed'),
  listNotFound: () => walletError(404, 'WalletListNotFound'),
  diagnosticInvalid: () => walletError(400, 'DiagnosticInvalid'),
  diagnosticTooLarge: () => walletError(413, 'DiagnosticTooLarge'),
  challengeRateLimited: () => walletError(429, 'ChallengeRateLimited'),
  diagnosticRateLimited: () => walletError(429, 'DiagnosticRateLimited'),
  walletFamilyDisabled: () => walletError(403, 'WalletFamilyDisabled'),
  // Like `WalletFamilyDisabled`, a code of every route of a switched-off feature, so it is not in the catalog.
  walletFeatureDisabled: () => walletError(403, 'WalletFeatureDisabled'),
  // Like `WalletFamilyDisabled`, a code of every route of a network whose switch is off (README.md, "Wallet networks").
  walletNetworkDisabled: () => walletError(403, 'WalletNetworkDisabled'),
  sparkAddressMissing: () => walletError(409, 'SparkAddressMissing'),
  sparkIdentityMismatch: () => walletError(409, 'SparkIdentityMismatch'),
  sparkIdentityProofRequired: () => walletError(400, 'SparkIdentityProofRequired'),
  sparkIdentityProofInvalid: () => walletError(403, 'SparkIdentityProofInvalid'),
  sparkIdentityInUse: () => walletError(409, 'SparkIdentityInUse'),
  sparkSessionRequired: () => walletError(409, 'SparkSessionRequired'),
  sparkRequestNotFound: () => walletError(404, 'SparkRequestNotFound'),
  sparkRequestClosed: () => walletError(409, 'SparkRequestClosed'),
  sparkRequestExpired: () => walletError(410, 'SparkRequestExpired'),
  sparkAnswerTooLarge: () => walletError(413, 'SparkAnswerTooLarge'),
  sparkTooManyOpenRequests: () => walletError(429, 'SparkTooManyOpenRequests'),
  sparkDestinationUnsupported: () => walletError(400, 'SparkDestinationUnsupported'),
  sparkAmountRequired: () => walletError(400, 'SparkAmountRequired'),
  sparkInvoiceSendOpen: (sendId?: string) => walletError(409, 'SparkInvoiceSendOpen', sendId ? { sendId } : {}),
  sparkInvoiceExpired: () => walletError(410, 'SparkInvoiceExpired'),
  sparkAmountConflict: () => walletError(400, 'SparkAmountConflict'),
  sparkAmountInvalid: () => walletError(400, 'SparkAmountInvalid'),
  sparkRequestIdConflict: () => walletError(409, 'SparkRequestIdConflict'),
  // The code of the price routes: no price of `price_quote` that is fresh enough to convert with.
  pricesNotSynced: () => walletError(503, 'PricesNotSynced'),
  // `POST /v1/wallet/destination` (README.md, "Destination"); in the catalog, so each carries a sentence for the user.
  destinationUnrecognized: () => walletError(400, 'DestinationUnrecognized'),
  destinationUnsupported: () => walletError(400, 'DestinationUnsupported'),
  // An LNURL-pay or a Lightning address of a host that is not on the environment's list (docs/spark-scan-to-pay.md,
  // section 4): the same code, with the reason and its own sentence.
  destinationHostNotAllowed: () => walletError(400, 'DestinationUnsupported', { reason: 'hostNotAllowed' }),
  // The destinations of the EVM networks (docs/evm-foundation.md, section 10), each with its reason and sentence.
  destinationNotAPayment: () => walletError(400, 'DestinationUnsupported', { reason: 'notAPayment' }),
  destinationNameNotSupported: () => walletError(400, 'DestinationUnsupported', { reason: 'nameNotSupported' }),
  destinationAssetNotListed: () => walletError(400, 'DestinationUnsupported', { reason: 'assetNotListed' }),
  destinationEvmAddressInvalid: () => walletError(400, 'DestinationInvalid', { reason: 'evmAddressInvalid' }),
  // The payments of the EVM networks (docs/evm-foundation.md, section 10): codes of Bitcoin, whose sentences name it.
  evmAmountInvalid: () => walletError(400, 'AmountInvalid', { reason: 'evmAmountInvalid' }),
  evmBroadcastRejected: () => walletError(422, 'BroadcastRejected', { reason: 'evmBroadcastRejected' }),
  evmReplacementRejected: () => walletError(422, 'BroadcastRejected', { reason: 'evmReplacementRejected' }),
  evmChainSyncStale: () => walletError(503, 'ChainSyncStale', { reason: 'evmChainSyncStale' }),
  evmPaymentNotBroadcast: () => walletError(409, 'PaymentNotBroadcast', { reason: 'evmPaymentNotBroadcast' }),
  evmPaymentCancelled: () => walletError(409, 'PaymentCancelled', { reason: 'evmPaymentCancelled' }),
  evmPrepareNotFound: () => walletError(404, 'PrepareNotFound', { reason: 'evmPrepareNotFound' }),
  destinationOtherNetwork: () => walletError(400, 'DestinationOtherNetwork'),
  destinationExpired: () => walletError(400, 'DestinationExpired'),
};
