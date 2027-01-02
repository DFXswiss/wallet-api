import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { WALLET_ERROR_REASONS } from './wallet-error-catalog';

/** The contact an error names, always one of the account that asked. */
class WalletErrorContactDto {
  @ApiProperty()
  id: string;

  @ApiProperty()
  name: string;
}

/**
 * The body of an error answer with a code, as `WalletExceptionFilter` (src/common/wallet-exception.filter.ts) writes
 * it: the fields after `retryable` come only with the codes named at each.
 */
export class WalletErrorResponseDto {
  @ApiProperty({ description: 'The HTTP status of the answer.' })
  statusCode: number;

  @ApiProperty({ description: 'The error code, for example `PaymentSpedUp`.' })
  code: string;

  @ApiProperty({ description: 'The code again; released clients compare it.' })
  message: string;

  @ApiPropertyOptional({
    description:
      'For a code of the error catalogue (src/common/wallet-error-catalog.ts), on whichever route answers it, for ' +
      'example `PaymentSpedUp` or `EmailLoginRateLimited`: a sentence meant for the user.',
  })
  userMessage?: string;

  @ApiPropertyOptional({
    description:
      'For a code of the error catalogue, with `userMessage`: whether the same request can succeed when it is sent ' +
      'again.',
  })
  retryable?: boolean;

  @ApiPropertyOptional({
    description:
      'For `PaymentUnresolved`: the prepared payment that is still being sent, or that sent exactly the transaction asked ' +
      'for again; absent when this account has none. `submit` of this id answers its status.',
  })
  prepareId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'For `PaymentUnresolved`: the OpenCryptoPay payment the queued one belongs to, when it does. Its outcome and its ' +
      'recovery are on `GET /v1/wallet/open-crypto-pay/payments/:id`.',
  })
  openCryptoPayId?: string;

  @ApiPropertyOptional({
    description:
      'For `FeeRateOutOfRange`: the lowest fee rate in sat/vB a custom fee rate may have; from the outgoing speed-up ' +
      'also the lowest 0.1 step from `currentFeeRate` plus 0.1 up that its rate guards do not refuse, when they ' +
      'refuse every rate from the requested one up to `max` of `feeRateLimits`; from `recover/prepare` of OpenCryptoPay ' +
      'also the lowest rate that outbids a transaction that takes the coins back already and that the node refuses only ' +
      'for its fee. For `FeeRateTooLow` (the outgoing ' +
      'speed-up): the lowest 0.1 step from the requested rate (and from `currentFeeRate` plus 0.1) up to `max` of ' +
      '`feeRateLimits` that the rate guards of the speed-up do not refuse, those against a cancellation the node ' +
      'refuses only for its fee included. A speed-up prepared at either is answered, or gets ' +
      'another refusal at that rate. The `min` of `FeeRateTooLow` is no lower bound of the accepted rates: a rate ' +
      'below the requested one may be accepted where a higher one is refused.',
  })
  min?: number;

  @ApiPropertyOptional({
    description:
      'For `FeeRateOutOfRange`: the highest fee rate in sat/vB a custom fee rate may have; from the outgoing speed-up ' +
      'also the highest 0.1 step below the requested rate that its rate guards do not refuse (with `min` above).',
  })
  max?: number;

  @ApiPropertyOptional({
    pattern: '^[0-9a-f]{64}$',
    description:
      'For `PaymentSpedUp`: on submit, the txid of the speed-up of the payment that is in a block (the payment reached ' +
      'its destination as that one); on cancel, the txid of the payment’s live version to cancel instead. It comes in ' +
      'both positions of the feature `bitcoinSpeedUp` (src/config/environments/<env>.ts); while it is off the outgoing ' +
      'row carries no `currentTxid`, and this field is the way to the live version.',
  })
  replacedBy?: string;

  @ApiPropertyOptional({
    description:
      'For `FeeExceedsAmount`: the whole sats of the fee that pay for unconfirmed parents of the spent outputs; 0 ' +
      'when the fee pays for the payment alone.',
  })
  packageFee?: number;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'For `SparkInvoiceSendOpen`: the send of the account that holds the invoice (open, or its outcome is not known ' +
      'yet); `GET /v1/wallet/spark/send/{id}` reads it.',
  })
  sendId?: string;

  @ApiPropertyOptional({
    enum: Object.keys(WALLET_ERROR_REASONS),
    description:
      'For `DestinationUnsupported` and `DestinationInvalid` why it is refused, and on the payment routes of the EVM ' +
      'networks for `AmountInvalid`, `BroadcastRejected`, `ChainSyncStale`, `PaymentCancelled`, ' +
      '`PaymentNotBroadcast` and `PrepareNotFound`. There `evmPaymentInProgress` and `evmPaymentOvertaken` come with ' +
      'any code of a version that was not sent while the payment itself may have been. On the Bitcoin routes, for ' +
      '`PrepareExpired`: why the prepared payment can no longer be sent (`released`, `superseded`, `inputsSpent`, ' +
      '`feeTooLow`); absent when no cause was recorded. That answer is final: the payment has ended, and every later request for it answers the same. For ' +
      '`BroadcastRejected`: `feeTooLow` when the node refused the fee, `inputsSpent` when another ' +
      'transaction in its mempool spends the coins, `refusedAfterSent` when the node had taken the payment before, so ' +
      'that it may still be confirmed. For `PaymentUnresolved` of a prepare: `alreadySent` when it would ' +
      'build exactly a transaction that was sent already; absent while a payment is queued. `userMessage` and ' +
      '`retryable` are then those of that reason; for a cancellation, a speed-up or the recovery of an OpenCryptoPay ' +
      'payment that was not sent, `userMessage` says that the payment it was to replace may still be confirmed.',
  })
  reason?: string;

  @ApiPropertyOptional({
    description:
      'For a refusal about one address of a contact (`/v1/wallet/contacts`): its position in `addresses` of the ' +
      'request, from 0.',
  })
  index?: number;

  @ApiPropertyOptional({
    type: WalletErrorContactDto,
    description:
      'For `ContactAddressDuplicate`: the contact of the same account that holds the address already; absent when the ' +
      'request itself names the address twice.',
  })
  contact?: WalletErrorContactDto;

  @ApiPropertyOptional({ description: 'For `InsufficientFunds` of an EVM network: the asset that is missing.' })
  assetId?: string;

  @ApiPropertyOptional({ description: 'With `assetId`: what the payment needs, in the smallest unit of the asset.' })
  required?: string;

  @ApiPropertyOptional({ description: 'With `assetId`: the balance without what open payments take.' })
  available?: string;

  @ApiPropertyOptional({ description: 'With `assetId`: `required` less `available`.' })
  missing?: string;

  @ApiPropertyOptional({
    description:
      'The whole seconds to wait, also sent as the `Retry-After` header, on the refusals whose throw site sets it; ' +
      'README.md names them in the sections of the routes (those of the password confirmation of an e-mail account, ' +
      'on every route that checks one, in "E-mail login", "Transaction confirmation").',
  })
  retryAfter?: number;
}
