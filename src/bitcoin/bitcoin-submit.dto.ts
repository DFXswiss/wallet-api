import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { IsAbsentOr } from '../common/is-absent-or.decorator';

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
}

export type BitcoinOutgoingStatus = 'queued' | 'broadcast' | 'rejected' | 'failed' | 'confirmed';

export const OUTGOING_STATUSES: readonly BitcoinOutgoingStatus[] = [
  'queued',
  'broadcast',
  'rejected',
  'failed',
  'confirmed',
];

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
      'sent for 24 hours. Until the chain view shows a `queued` or `broadcast` transaction, show it as pending: its ' +
      'inputs are reserved and prepare does not spend them again.',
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
}
