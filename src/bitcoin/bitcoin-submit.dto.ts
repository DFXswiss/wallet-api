import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow, IsBoolean, IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';
import type { CancellationState } from './bitcoin-cancel';
import { BitcoinPreparedInputDto, BitcoinPreparedOutputDto } from './bitcoin-prepare.dto';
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
      'for exactly this payment, account and session, or is used or expired); a repeat of an already queued payment and ' +
      'a submit without a signed transaction answer without it. While the feature is off it is ignored.',
  })
  // Kept by the whitelist but not validated here: while the feature is off the field is ignored whatever it holds, as
  // before the feature, and while it is on the service answers every malformed value with 400
  // `TransactionConfirmationInvalid`.
  @Allow()
  confirmation?: TransactionConfirmationDto;
}

export type BitcoinOutgoingStatus = 'queued' | 'broadcast' | 'rejected' | 'failed' | 'confirmed' | 'replaced';

export const OUTGOING_STATUSES: readonly BitcoinOutgoingStatus[] = [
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
      '`pending`: the replacement is being sent or waits for a block; `cancelled`: the replacement is in a block, the ' +
      'payment never will be, and the refund is back in the wallet; `confirmedFirst`: the payment reached a block ' +
      'before the replacement, so it was not cancelled; `failed`: the node refused the replacement (or it could not ' +
      'be sent for 24 hours) while the payment is still unconfirmed, and the payment may be cancelled again.',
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
      '`broadcast`: the node accepted the transaction (HTTP 200). `queued`: not sent yet within 5 s, the sync ' +
      'service keeps trying (HTTP 202); follow it in the `outgoing` list of the account route. `confirmed`: already ' +
      'in a block (HTTP 200).',
  })
  status: 'queued' | 'broadcast' | 'confirmed';

  @ApiProperty({ description: 'True when this payment had been submitted before.' })
  alreadySubmitted: boolean;

  @ApiPropertyOptional({ description: HISTORY_ID_DESCRIPTION })
  historyId?: string;
}

/** A signed transaction of the account in the outbox (`btc_outgoing_transaction`). */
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
      '`queued`: waiting for the broadcast; `broadcast`: accepted by the node, not in a block yet; `confirmed`: in a ' +
      'block; `rejected`: refused by the node (for example, its inputs were spent elsewhere); `failed`: could not be ' +
      'sent for 24 hours; `replaced`: a cancelling replacement of it is in a block, so it never will be. Until the ' +
      'chain view shows a `queued` or `broadcast` transaction, show it as pending: its inputs are reserved and ' +
      'prepare does not spend them again.',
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

  @ApiProperty({ type: String, nullable: true })
  broadcastAt: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'Block time of the confirming block.' })
  confirmedAt: string | null;

  @ApiProperty({ type: Number, nullable: true })
  blockHeight: number | null;

  @ApiProperty({ description: 'Broadcast attempts so far.' })
  attempts: number;

  @ApiProperty({ type: String, nullable: true, description: 'The node’s reason, for `rejected` and `failed` only.' })
  reason: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Set on a replacement: the txid of the payment it cancels. Its `destination` is the wallet’s own.',
  })
  replacesTxid: string | null;

  @ApiProperty({
    description:
      'True when `POST outgoing/:txid/cancel` would prepare a cancellation of this payment now (feature ' +
      '`bitcoinCancel` on, the node accepted it, no block holds it, no replacement is pending, no other payment ' +
      'spends its change). Always false while the feature is off.',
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
      'speed-up of this row now, else the code it answers (`reason`). Always false on a replacement.',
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
      'Feature `bitcoinSpeedUp` (only while it is on): the live version of this payment, its newest speed-up that is ' +
      'queued, broadcast or confirmed, else its own txid.',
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

  @ApiProperty()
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
      'Unsigned BIP-174 PSBT, base64: every input of the payment (witnessUtxo and nonWitnessUtxo), one output.',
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
      'The signed transaction of the payment it cancels, hex, as it was submitted: its txid is `replacesTxid`, so ' +
      'the device can prove `originalFee` and the payment’s size from it and the input amounts of the PSBT.',
  })
  originalTransaction: string;

  @ApiProperty({ description: 'Sats; the sum of the inputs.' })
  totalInput: number;

  @ApiProperty({ type: [BitcoinPreparedInputDto] })
  inputs: BitcoinPreparedInputDto[];

  @ApiProperty({ type: [BitcoinPreparedOutputDto], description: 'The one output, to `refundAddress`.' })
  outputs: BitcoinPreparedOutputDto[];
}
