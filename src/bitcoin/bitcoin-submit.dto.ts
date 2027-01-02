import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsBoolean, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import type { CancellationState } from './bitcoin-cancel';
import {
  BitcoinPreparedInputDto,
  BitcoinPreparedOutputDto,
  BitcoinSaleDto,
  PaymentSwapDto,
} from './bitcoin-prepare.dto';
import { BitcoinSpeedUpStateDto } from './bitcoin-speed-up.dto';

/**
 * A transaction confirmation (feature `transactionPasskeyConfirmation`, README.md "Transaction confirmation"): the
 * `challengeId` of `POST prepare/:prepareId/confirm/begin` and, for a passkey account, the WebAuthn assertion of a
 * passkey of the account for its challenge (`response`) or, for an e-mail account, the signature in the form of the
 * e-mail login's provider (`signature`, handed to it unchanged). wallet-api decides the kind of the account from its
 * database. The service checks every field it defines; the provider checks `signature`.
 */
export class TransactionConfirmationDto {
  @ApiProperty({ format: 'uuid' })
  challengeId: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description:
      'Passkey account (required for it): the `PublicKeyCredential` of `navigator.credentials.get` as JSON (WebAuthn ' +
      'level 3), no PRF results. Not sent by an e-mail account.',
  })
  response?: Record<string, unknown>;

  // Opaque: any JSON value. The `oneOf` keeps swagger from writing the reflected `Object` of `unknown` as its type.
  @ApiPropertyOptional({
    oneOf: [
      { type: 'string' },
      { type: 'number' },
      { type: 'boolean' },
      { type: 'array', items: {} },
      { type: 'object', additionalProperties: true },
    ],
    description:
      'E-mail account (required for it; feature `emailPasswordLogin`): the signature of the challenge in the form ' +
      'the e-mail login defines, any JSON value, handed to its provider unchanged (README.md, "Transaction ' +
      'confirmation"). A passkey account that sends it instead of `response` is refused.',
  })
  signature?: unknown;
}

/** The fields of both answers of `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/confirm/begin`. */
class TransactionConfirmationBeginFieldsDto {
  @ApiProperty({ format: 'uuid', description: 'Pass as `confirmation.challengeId` to submit.' })
  challengeId: string;

  @ApiProperty({ format: 'uuid' })
  prepareId: string;

  @ApiProperty({ description: 'The txid of the prepared payment the challenge is bound to.' })
  txid: string;
}

/** The begin answer for a passkey account: WebAuthn request options for its active passkeys. */
export class TransactionConfirmationBeginResponseDto extends TransactionConfirmationBeginFieldsDto {
  @ApiProperty({ enum: ['passkey'], description: 'The kind of the answer: a passkey account.' })
  kind: 'passkey';

  @ApiProperty({ description: 'base64url: 32 random bytes, then the SHA-256 digest of the prepared payment.' })
  challenge: string;

  @ApiPropertyOptional()
  rpId?: string;

  @ApiPropertyOptional()
  timeout?: number;

  @ApiPropertyOptional({ enum: ['required'] })
  userVerification?: string;

  @ApiPropertyOptional({ type: 'array', items: { type: 'object' }, description: 'The active passkeys of the account.' })
  allowCredentials?: object[];

  @ApiProperty({ format: 'date-time', description: 'The end of the challenge; a submit after it needs a new one.' })
  expiresAt: string;
}

/**
 * The begin answer for an e-mail account: no WebAuthn options. `challenge` and `keyParameters` are the provider's,
 * passed through as it answers them; the device signs the challenge in the provider's form.
 */
export class PasswordConfirmationBeginResponseDto extends TransactionConfirmationBeginFieldsDto {
  @ApiProperty({ enum: ['password'], description: 'The kind of the answer: an e-mail account (no passkey).' })
  kind: 'password';

  @ApiProperty({ description: 'The challenge of the e-mail login, as its provider issued it for this payment.' })
  challenge: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    description: 'What the e-mail login hands the device with the challenge, if anything (its provider decides).',
  })
  keyParameters?: Record<string, unknown>;
}

// The decorators check only JSON type and presence (400 `BadRequest`). Format and size are checked by BitcoinService,
// which answers the documented codes (`PrepareNotFound`, `SubmitPayloadInvalid`, `TransactionInvalid`, ...).
export class BitcoinSubmitRequestDto {
  @ApiProperty({ description: 'The id returned by prepare.', format: 'uuid' })
  @IsString()
  prepareId: string;

  @ApiPropertyOptional({
    description:
      'Signed transaction, hex. At most one of `transactionHex` and `psbt`; without either, submit answers the ' +
      'stored outcome of the prepared payment (409 `PaymentNotSubmitted` when its signed transaction never arrived).',
  })
  @IsAbsentOr()
  @IsString()
  transactionHex?: string;

  @ApiPropertyOptional({ description: 'Signed (finalized or not) PSBT, base64.' })
  @IsAbsentOr()
  @IsString()
  psbt?: string;

  @ApiPropertyOptional({
    type: TransactionConfirmationDto,
    description:
      'Feature `transactionPasskeyConfirmation`: the passkey assertion of `POST prepare/:prepareId/confirm/begin` for ' +
      'this prepared payment. While the feature is on, a signed submit that queues the payment needs it (403 ' +
      '`TransactionConfirmationRequired` without it, 400 `TransactionConfirmationInvalid` for one that is not valid ' +
      'for exactly this payment, account and session, or is used or expired; an e-mail account answers ' +
      '`{ challengeId, signature }` and gets 429 `EmailLoginRateLimited` while its session holds the limit of wrong ' +
      'signatures); a repeat of an already queued payment and ' +
      'a submit without a signed transaction answer without it. While the feature is off it is ignored.',
  })
  // Kept by the whitelist but not validated here: while the feature is off the field is ignored whatever it holds, as
  // before the feature, and while it is on the service answers every malformed value with 400
  // `TransactionConfirmationInvalid`.
  @Allow()
  confirmation?: TransactionConfirmationDto;
}

export type BitcoinOutgoingStatus =
  'prepared' | 'queued' | 'broadcast' | 'rejected' | 'failed' | 'confirmed' | 'replaced';

export const OUTGOING_STATUSES: readonly BitcoinOutgoingStatus[] = [
  'prepared',
  'queued',
  'broadcast',
  'rejected',
  'failed',
  'confirmed',
  'replaced',
];

export const CANCELLATION_STATES: readonly CancellationState[] = ['pending', 'cancelled', 'confirmedFirst', 'failed'];

/** The newest cancelling replacement of a payment (README.md, "Cancel a payment"). */
export class BitcoinCancellationDto {
  @ApiProperty({ description: 'Txid of the replacement.' })
  txid: string;

  @ApiProperty({
    enum: CANCELLATION_STATES,
    description:
      '`pending`: the replacement is being sent or waits for a block, also while the node refuses to take it again only ' +
      'for its fee (the payment can then be cancelled again or sped up at a higher fee); `cancelled`: the replacement is in a block, the ' +
      'payment never will be, and the refund is back in the wallet; `confirmedFirst`: the payment (or a speed-up of ' +
      'it, feature `bitcoinSpeedUp`) reached a block before the replacement, so it was not cancelled; `failed`: the ' +
      'node refused the replacement (or it could not ' +
      'be sent for 24 hours), or a newer speed-up outbid it, while the payment is still unconfirmed, and the payment ' +
      'may be cancelled again.',
  })
  state: CancellationState;

  @ApiProperty({ description: 'Sats; the fee of the replacement.' })
  fee: number;

  @ApiProperty({ description: 'Sats the replacement pays back to the wallet.' })
  refund: number;

  @ApiProperty({ type: String, nullable: true, description: 'The node’s reason, for `failed` only.' })
  reason: string | null;
}

/** `historyId` of the rows that name a chain transaction (README.md, "History ids"). */
export const HISTORY_ID_DESCRIPTION =
  'Feature `opaqueHistoryIds`: the opaque id of the entry of `GET /v1/wallet/history` of this transaction, as ' +
  '`GET /v1/wallet/history/:id` takes it; random, it does not reveal the txid. Absent while the feature is off.';

export class BitcoinSubmitResponseDto {
  @ApiProperty()
  txid: string;

  @ApiProperty()
  prepareId: string;

  @ApiProperty({
    enum: ['queued', 'broadcast', 'confirmed'],
    description:
      '`queued`: stored, the node has not accepted the transaction yet (HTTP 202), the answer of a submit that queues ' +
      'it; the sync service sends it, follow it in the `outgoing` list of the account route. `broadcast`: the node ' +
      'accepted the transaction (HTTP 200). `confirmed`: already in a block (HTTP 200).',
  })
  status: 'queued' | 'broadcast' | 'confirmed';

  @ApiProperty({ description: 'True when this payment had been submitted before.' })
  alreadySubmitted: boolean;

  @ApiPropertyOptional({ description: HISTORY_ID_DESCRIPTION })
  historyId?: string;
}

/**
 * A signed transaction of the account in the outbox (`btc_outgoing_transaction`), or a live prepared payment of a bound
 * device account that was not submitted yet (`prepared`).
 */
export class BitcoinOutgoingDto {
  @ApiProperty()
  txid: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Null only for a payment whose prepared row was deleted before submitted prepares were kept.',
  })
  prepareId: string | null;

  @ApiProperty({
    enum: OUTGOING_STATUSES,
    description:
      '`prepared`: only in the view of a bound device account (`importId` of an `xpub` wallet): prepared, not ' +
      'submitted yet, and without a time limit; `queued`: waiting for the broadcast; `broadcast`: accepted by the node, ' +
      'not in a block yet; `confirmed`: in a ' +
      'block; `rejected`: refused by the node (for example, its inputs were spent elsewhere), or, for a replacement, ' +
      'ended because an older version of its payment is in a block; `failed`: could not be sent for 24 hours; ' +
      '`replaced`: a newer version of the payment is in a block, so this one never will be: a cancellation (the ' +
      'payment did not reach its destination) or a speed-up (feature `bitcoinSpeedUp`: the payment reached its ' +
      'destination as that speed-up). On the payment’s own row `cancellation` or `currentTxid` names that version; ' +
      'a replaced speed-up row names neither, the row of its payment (`replacesTxid`) does. Until the chain view ' +
      'shows a `queued` or `broadcast` transaction, show it as pending: its inputs are reserved and prepare does not ' +
      'spend them again, except while the node refuses a `broadcast` one only for its fee (docs/payment-lifecycle.md).',
  })
  status: BitcoinOutgoingStatus;

  @ApiProperty({ description: 'Sats reaching the destination.' })
  amount: number;

  @ApiProperty({ description: 'Sats.' })
  fee: number;

  @ApiProperty()
  destination: string;

  @ApiProperty()
  createdAt: string;

  @ApiPropertyOptional({
    description:
      'Only with `prepared`: `9999-12-31T23:59:59.999Z`, as on `prepare`, because the payment has no time limit; for a ' +
      'payment the provider of OpenCryptoPay broadcasts the end of its quote.',
  })
  expiresAt?: string;

  @ApiProperty({ type: String, nullable: true })
  broadcastAt: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Block time of the confirming block.' })
  confirmedAt: string | null;

  @ApiProperty({ type: Number, nullable: true })
  blockHeight: number | null;

  @ApiProperty({ description: 'Broadcast attempts so far.' })
  attempts: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'For `rejected` and `failed` only, else null. `rejected`: the node’s reason, or, for a replacement the sync ' +
      'service ended, `superseded: an older version of the payment is in a block`. `failed`: `not accepted by the ' +
      'node within 24 hours`.',
  })
  reason: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Set on a replacement: the txid of the payment it replaces. A cancellation pays back to the wallet (its ' +
      '`destination` is the wallet’s own); a speed-up (feature `bitcoinSpeedUp`) pays the payment’s recipient (its ' +
      '`destination`) with a higher fee. `replacementKind` tells which while that feature is on.',
  })
  replacesTxid: string | null;

  @ApiProperty({
    description:
      'True when `POST outgoing/:txid/cancel` would prepare a cancellation of this payment now (feature ' +
      '`bitcoinCancel` on, the node accepted the payment and its live version, no block holds a version of it, no ' +
      'cancellation is pending unless the node refuses it only for its fee, no other payment spends its outputs or those of its live version). Always false on ' +
      'a replacement and while the feature is off. After a speed-up (feature `bitcoinSpeedUp`) it is false while the ' +
      'speed-up is `queued` (the route answers 409 `PaymentNotBroadcast`) and true again once it is broadcast; the ' +
      'request then names the live version, `currentTxid`, and the payment’s own txid answers 409 `PaymentSpedUp` ' +
      'with `replacedBy`, the live version. While `bitcoinSpeedUp` is off the row carries no `currentTxid`: ' +
      '`replacedBy` of that refusal is then the way to the live version.',
  })
  cancellable: boolean;

  @ApiProperty({ type: BitcoinCancellationDto, nullable: true, description: 'Its newest cancelling replacement.' })
  cancellation: BitcoinCancellationDto | null;

  @ApiPropertyOptional({ description: HISTORY_ID_DESCRIPTION })
  historyId?: string;

  @ApiPropertyOptional({
    type: BitcoinSpeedUpStateDto,
    description:
      'Feature `bitcoinSpeedUp` (only while it is on): whether `POST outgoing/:txid/speed-up` would prepare a ' +
      'speed-up of this row now, else the code it answers (`reason`; `PaymentSpentOnward` also while a stored ' +
      'mempool transaction spends an output of its live version). Always false on a replacement. What needs the ' +
      'rate, the funds or the unconfirmed ancestors of the inputs is decided by the route.',
  })
  speedUp?: BitcoinSpeedUpStateDto;

  @ApiPropertyOptional({
    enum: ['cancel', 'speedUp'],
    nullable: true,
    description:
      'Feature `bitcoinSpeedUp` (only while it is on): with `replacesTxid`, whether this row cancels its payment or ' +
      'speeds it up; null on a payment.',
  })
  replacementKind?: 'cancel' | 'speedUp' | null;

  @ApiPropertyOptional({
    description:
      'Feature `bitcoinSpeedUp` (only while it is on): the live version of this payment: its speed-up or the ' +
      'payment itself in a block (after a cancellation in a block: the payment’s own txid); else its newest ' +
      'speed-up that is queued or broadcast; else its own txid. On a replacement row its own txid. A cancellation ' +
      'names the live version as the txid of the request.',
  })
  currentTxid?: string;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'Feature `bitcoinSpeedUp` (only while it is on): the incoming transaction this row pays for (child pays for ' +
      'parent), else null.',
  })
  parentTxid?: string | null;

  @ApiProperty({
    type: BitcoinSaleDto,
    nullable: true,
    description:
      'The DFX sale this payment pays, as named on its `prepare` (README.md "Sales"); a speed-up of it carries the ' +
      'same. Null for an ordinary payment and for a cancellation. Show such a payment as a sale, never as a payment ' +
      'to its `destination` (DFX’s deposit address).',
  })
  sale: BitcoinSaleDto | null;

  @ApiPropertyOptional({
    type: PaymentSwapDto,
    nullable: true,
    description:
      'Feature `dfxSwap` (only while it is on): the swap through DFX whose deposit this payment pays, as named on its ' +
      '`prepare` (README.md "Swap"); a speed-up of it carries the same. Null for every other payment and for a ' +
      'cancellation. Show such a payment as a swap, never as a payment to its `destination` (DFX’s deposit address).',
  })
  swap?: PaymentSwapDto | null;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Only on a transaction that pays an OpenCryptoPay payment or takes its coins back (feature `openCryptoPay`): that ' +
      'payment, `GET /v1/wallet/open-crypto-pay/payments/:id`. Its outcome and its recovery are there.',
  })
  openCryptoPayId?: string;
}

/** The optional body of `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel`. */
export class BitcoinCancelRequestDto {
  @ApiPropertyOptional({
    default: false,
    description:
      'Hardware wallet (feature `hardwareWallets`, 403 `WalletFeatureDisabled` while it is off): every input and the ' +
      'refund output carry the BIP-32 derivation of the registered descriptor of the account (422 `DerivationUnknown` ' +
      'otherwise), as on `prepare`.',
  })
  @IsAbsentOr()
  @IsBoolean()
  bip32Derivation?: boolean;
}

/** `POST /v1/wallet/bitcoin/:blockchain/outgoing/:txid/cancel`: the prepared replacement; sign it, then submit it. */
export class BitcoinCancelPrepareResponseDto {
  @ApiProperty({ description: 'Pass to submit with the signed replacement.' })
  prepareId: string;

  @ApiProperty({
    deprecated: true,
    description: 'Always `9999-12-31T23:59:59.999Z`, as on `prepare`: a prepared payment has no time limit.',
  })
  expiresAt: string;

  @ApiProperty()
  blockchain: string;

  @ApiProperty({
    description:
      'The transaction it replaces, the txid of the request: the payment, or after a speed-up its live version ' +
      '(feature `bitcoinSpeedUp`).',
  })
  replacesTxid: string;

  @ApiProperty({
    description:
      'Unsigned BIP-174 PSBT, base64: every input of the transaction it replaces (`replacesTxid`: the payment, or ' +
      'after a speed-up its live version) with witnessUtxo and nonWitnessUtxo, one output.',
  })
  psbt: string;

  @ApiProperty({ description: 'Txid the signed replacement will have.' })
  txid: string;

  @ApiProperty({ description: 'The own address of the wallet that gets the refund.' })
  refundAddress: string;

  @ApiProperty({ description: 'Sats back to the wallet.' })
  refund: number;

  @ApiProperty({ description: 'Sats; the fee of the replacement.' })
  fee: number;

  @ApiProperty({ description: 'sat/vB, rounded up from fee and vsize.' })
  feeRate: number;

  @ApiProperty({ description: 'Upper bound of the virtual size of the signed replacement.' })
  vsize: number;

  @ApiProperty({ description: 'Sats; the fee of the transaction it replaces (`replacesTxid`).' })
  originalFee: number;

  @ApiProperty({ description: 'Sats; what the payment it cancels pays to its destination.' })
  originalAmount: number;

  @ApiProperty({
    description:
      'The signed transaction it replaces, hex, as it was submitted: its txid is `replacesTxid`, so the device can ' +
      'prove `originalFee` and that transaction’s size from it and the input amounts of the PSBT. It is the payment, ' +
      'or after a speed-up (feature `bitcoinSpeedUp`) the signed live version.',
  })
  originalTransaction: string;

  @ApiProperty({ description: 'Sats; the sum of the inputs.' })
  totalInput: number;

  @ApiProperty({ type: [BitcoinPreparedInputDto] })
  inputs: BitcoinPreparedInputDto[];

  @ApiProperty({ type: [BitcoinPreparedOutputDto], description: 'The one output, to `refundAddress`.' })
  outputs: BitcoinPreparedOutputDto[];
}
