import { HttpException } from '@nestjs/common';
import { WALLET_ERROR_CATALOG } from './wallet-error-catalog';

export type WalletErrorBody = {
  statusCode: number;
  code: string;
  /** The code. Released clients compare it; the sentence for the user is `userMessage`. */
  message: string;
  /** For the codes of the payment routes (`WALLET_ERROR_CATALOG`): a sentence meant for the user. */
  userMessage?: string;
  /** For the codes of the payment routes: whether the same request can succeed when it is sent again. */
  retryable?: boolean;
  /** For `PaymentUnresolved`: the prepared payment that is still being sent. */
  prepareId?: string;
  /** For `FeeRateOutOfRange`: the lowest fee rate in sat/vB that a custom rate may have. */
  min?: number;
  /** For `FeeRateOutOfRange`: the highest fee rate in sat/vB that a custom rate may have. */
  max?: number;
  /** For `PaymentSpedUp`: the txid of the speed-up of the payment that is in a block. */
  replacedBy?: string;
  /**
   * On the refusals of the e-mail routes that ask to wait (429, and 503 `ChallengeLockBusy`): the whole seconds of the
   * `Retry-After` header, for a client that cannot read response headers.
   */
  retryAfter?: number;
  /**
   * A finer reason of a refusal whose `code` released clients already know, for example `ConfirmKeyMissing` of 403
   * `TransactionConfirmationRequired` (an e-mail account that has to sign in again to register its confirmation key).
   */
  reason?: string;
};

/**
 * Fields an error may carry besides its code: `prepareId`, `min` and `max` of `FeeRateOutOfRange` (`min` also of
 * `FeeRateTooLow`), `replacedBy` of `PaymentSpedUp`, `retryAfter`, and `reason`.
 */
export type WalletErrorDetails = {
  prepareId?: string;
  min?: number;
  max?: number;
  replacedBy?: string;
  retryAfter?: number;
  reason?: string;
};

export function walletError(status: number, code: string, details: WalletErrorDetails = {}): HttpException {
  const entry = WALLET_ERROR_CATALOG[code];
  const body: WalletErrorBody = entry
    ? {
        statusCode: status,
        code,
        message: code,
        userMessage: entry.userMessage,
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
  sparkInvoiceSendOpen: () => walletError(409, 'SparkInvoiceSendOpen'),
};
