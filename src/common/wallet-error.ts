import { HttpException } from '@nestjs/common';
import { WALLET_ERROR_CATALOG } from './wallet-error-catalog';

export type WalletErrorBody = {
  statusCode: number;
  code: string;
  /** The code. Released clients compare it; the sentence for the user is `userMessage`. */
  message: string;
  /** For the codes of `WALLET_ERROR_CATALOG`, on whichever route answers them: a sentence meant for the user. */
  userMessage?: string;
  /** For the codes of `WALLET_ERROR_CATALOG`: whether the same request can succeed when it is sent again. */
  retryable?: boolean;
  /** For `PaymentUnresolved`: the prepared payment that is still being sent, when it has one. */
  prepareId?: string;
  /**
   * For `FeeRateOutOfRange`: the lowest fee rate in sat/vB that a custom rate may have. For `FeeRateTooLow`: the lowest
   * 0.1 step from the requested rate up that the rate guards of the speed-up do not refuse (no lower bound of the
   * accepted rates).
   */
  min?: number;
  /** For `FeeRateOutOfRange`: the highest fee rate in sat/vB that a custom rate may have. */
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
   * The whole seconds of the `Retry-After` header, for a client that cannot read response headers, only on these
   * refusals: of the e-mail routes, 429 `ChallengeRateLimited` and 503 `ChallengeLockBusy` of `prelogin`, 429
   * `RegistrationRateLimited` of `register`, 429 `EmailLoginRateLimited` of `login` and `password`, 429
   * `WalletSeedRateLimited` of `password`; for the password confirmation of an e-mail account, 429
   * `EmailLoginRateLimited` of `submit` and 503 `ChallengeLockBusy` of `prepare/:prepareId/confirm/begin`. The passkey
   * routes and the `/v1/wallet/seed` routes send none in the body.
   */
  retryAfter?: number;
};

/**
 * Fields an error may carry besides its code: `prepareId`, `min` and `max` of `FeeRateOutOfRange` (`min` also of
 * `FeeRateTooLow`), `replacedBy` of `PaymentSpedUp` (submit: the speed-up in a block; cancel: the live version),
 * `packageFee` of `FeeExceedsAmount`, and `retryAfter`.
 */
export type WalletErrorDetails = {
  prepareId?: string;
  min?: number;
  max?: number;
  replacedBy?: string;
  packageFee?: number;
  retryAfter?: number;
};

export function walletError(status: number, code: string, details: WalletErrorDetails = {}): HttpException {
  const entry = WALLET_ERROR_CATALOG[code];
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
        userMessage,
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
