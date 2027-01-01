import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { HISTORY_KINDS, HISTORY_STATES } from './history-entry';

// The decorator checks only the JSON type and presence (400 `BadRequest`); the form of the credential is checked by
// DfxHistoryService (400 `DfxCredentialInvalid`). The other classes document the answers.

export class DfxLinkRequestDto {
  @ApiProperty({
    description:
      'The read-only history credential the DFX API issued to the signed-in user for this wallet (`dfxh_` and 43 ' +
      'base64url characters). Stored only sealed to the sync service; never answered.',
  })
  @IsString()
  credential: string;
}

export class DfxLinkDto {
  @ApiProperty({ enum: ['none', 'active', 'revoking', 'refused', 'revoked'] })
  state: string;

  @ApiProperty({ nullable: true, format: 'date-time' })
  linkedAt: string | null;

  @ApiProperty({ nullable: true, format: 'date-time', description: 'The last sync of the DFX history.' })
  lastSyncAt: string | null;

  @ApiProperty({
    nullable: true,
    description: 'Short code of the last failure: `credential-refused`, `credential-unreadable`, `unreachable`, ...',
  })
  lastError: string | null;
}

export class AssetLegDto {
  @ApiProperty({ example: 'Bitcoin:BTC' })
  assetId: string;

  @ApiProperty({ example: '0.1' })
  amount: string;

  @ApiProperty({ enum: ['in', 'out'] })
  direction: string;

  @ApiPropertyOptional({
    enum: [true],
    description:
      'Only on what comes in from a swap the wallet paid while DFX names no amount for it yet (README.md "Swap"): the ' +
      'amount DFX estimated for the order, shown as "about". Absent otherwise.',
  })
  estimated?: true;
}

export class FiatLegDto {
  @ApiProperty({ example: 'CHF' })
  currency: string;

  @ApiProperty({ example: '1000' })
  amount: string;

  @ApiProperty({ enum: ['in', 'out'] })
  direction: string;

  @ApiPropertyOptional({
    enum: [true],
    description:
      'Only on the proceeds of a sale the wallet paid that DFX has not processed yet (README.md "Sales"): the amount ' +
      'DFX quoted, shown as "about"; DFX fixes the rate when it processes the sale. Absent otherwise.',
  })
  estimated?: true;
}

export class ChainTxRefDto {
  @ApiProperty({ example: 'Bitcoin' })
  networkId: string;

  @ApiProperty()
  txId: string;
}

export class DfxHistoryEntryDto {
  @ApiProperty({
    description:
      'Stable id. Feature `opaqueHistoryIds` on: `h-` and 22 random base64url characters, per account, that do not ' +
      'reveal the txid. Off: `d-<DFX uid>`, `c-<network id>-<txid>`, `f-<hash>` for an entry of the fiat balance ' +
      'of the linked DFX account, or `s-<hash>` for a payment of the Spark wallet.',
  })
  id: string;

  @ApiProperty({ enum: HISTORY_KINDS })
  kind: string;

  @ApiProperty({ enum: HISTORY_STATES })
  state: string;

  @ApiProperty({ format: 'date-time' })
  time: string;

  @ApiProperty({ type: AssetLegDto, isArray: true })
  legs: AssetLegDto[];

  @ApiProperty({ type: FiatLegDto, isArray: true })
  fiatLegs: FiatLegDto[];

  @ApiProperty({ type: ChainTxRefDto, isArray: true })
  chainTxIds: ChainTxRefDto[];

  @ApiProperty({
    nullable: true,
    description:
      'The uid of the DFX business transaction; for an entry of the fiat balance its DFX order id, else the uid of ' +
      'its transaction, or null.',
  })
  dfxReference: string | null;
}

export class DfxHistoryPageDto {
  @ApiProperty({ type: DfxHistoryEntryDto, isArray: true })
  entries: DfxHistoryEntryDto[];

  @ApiProperty({ nullable: true, description: 'Pass as `cursor` for the next page; null on the last page.' })
  nextCursor: string | null;

  @ApiProperty({ nullable: true, format: 'date-time', description: 'When the sync service last matched the history.' })
  matchedAt: string | null;
}

export class HistoryFeeDto {
  @ApiProperty({ enum: ['network', 'dfx', 'payoutNetwork', 'bank', 'platform'] })
  kind: string;

  @ApiProperty()
  amount: string;

  @ApiPropertyOptional()
  assetId?: string;

  @ApiPropertyOptional()
  currency?: string;
}

export class HistoryRateDto {
  @ApiProperty()
  from: string;

  @ApiProperty()
  to: string;

  @ApiProperty({ description: 'Units of `from` per unit of `to`.' })
  rate: string;

  @ApiProperty({ enum: ['exchange', 'final'], description: '`final` includes the fees.' })
  kind: string;
}

export class HistoryTimesDto {
  @ApiProperty({ format: 'date-time' })
  created: string;

  @ApiProperty({ format: 'date-time' })
  updated: string;

  @ApiProperty({ nullable: true, format: 'date-time' })
  completed: string | null;
}

export class HistoryChainTransactionDto extends ChainTxRefDto {
  @ApiProperty({ enum: ['in', 'out', 'self'] })
  direction: string;

  @ApiProperty()
  assetId: string;

  @ApiProperty({ nullable: true })
  amount: string | null;

  @ApiProperty({ description: 'False when only DFX reported the transaction (a network this wallet does not sync).' })
  synced: boolean;

  @ApiProperty()
  confirmed: boolean;

  @ApiProperty({ nullable: true, format: 'date-time' })
  blockTime: string | null;
}

export class HistoryDfxStatusDto {
  @ApiProperty()
  uid: string;

  @ApiProperty({ description: 'The DFX state, for example `KycRequired` or `PayoutInProgress`.' })
  state: string;

  @ApiProperty({ nullable: true })
  reason: string | null;
}

export class HistoryFiatMovementDto {
  @ApiProperty({ description: 'The id of the movement at the DFX API.' })
  id: string;

  @ApiProperty({
    enum: [
      'DepositCredited',
      'BuyReserved',
      'BuyReservationReleased',
      'BuySettled',
      'SaleProceedsCredited',
      'PayoutReserved',
      'PayoutSent',
      'PayoutReturned',
    ],
  })
  type: string;

  @ApiProperty({ enum: ['EUR', 'CHF'] })
  currency: string;

  @ApiProperty({ example: '50.00' })
  amount: string;

  @ApiProperty({ enum: ['in', 'out'], description: '`in` adds to the available balance, `out` takes from it.' })
  direction: string;

  @ApiProperty({ format: 'date-time' })
  time: string;
}

export class DfxHistoryEntryDetailDto extends DfxHistoryEntryDto {
  @ApiProperty({ type: HistoryFeeDto, isArray: true })
  fees: HistoryFeeDto[];

  @ApiProperty({ type: HistoryRateDto, isArray: true })
  rates: HistoryRateDto[];

  @ApiProperty({ nullable: true, enum: ['bank', 'instant', 'card', 'crypto'] })
  paymentMethod: string | null;

  @ApiProperty({ type: HistoryTimesDto })
  times: HistoryTimesDto;

  @ApiProperty({ type: HistoryChainTransactionDto, isArray: true })
  chainTransactions: HistoryChainTransactionDto[];

  @ApiProperty({ type: HistoryDfxStatusDto, nullable: true })
  dfx: HistoryDfxStatusDto | null;

  @ApiPropertyOptional({
    type: HistoryFiatMovementDto,
    isArray: true,
    description:
      'The movements of the fiat balance of the linked DFX account that make up or belong to the entry, oldest ' +
      'first; absent on an entry without any.',
  })
  fiatMovements?: HistoryFiatMovementDto[];

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'A sale the wallet paid (README.md "Sales"): the payout account DFX pays to, masked to its country code and ' +
      'last four characters (`CH…2957`), or null when the wallet did not name it. Absent on every other entry.',
  })
  payoutAccount?: string | null;
}
