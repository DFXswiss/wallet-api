import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { EVM_TRANSACTION_KINDS } from './evm-api.types';
import { EVM_NETWORK_IDS } from './evm-networks';
import { EvmPaymentDto } from './evm-payment.dto';

const WEI = 'a whole number of wei, decimal';
const AMOUNT = 'a whole number in the smallest unit of the asset, decimal';
const SYNCED_AT = 'When the sync service read the address last, ISO 8601; null before the first time.';
const COMPLETE = 'False while the first sync, the old history, a token balance or an unexplained difference is open.';
const REFRESHING =
  'True while a comparison with the chain the user asked for has not ended; its end is told by the live event `chain`.';

export class EvmAccountQueryDto {
  @ApiPropertyOptional({
    enum: ['true', 'false'],
    description: '`false` for a read after a live event: it answers what is stored and asks for no comparison.',
  })
  @IsOptional()
  @IsIn(['true', 'false'])
  refresh?: string;
}

export class EvmTransactionsQueryDto {
  @ApiPropertyOptional({ description: '1 to 100, 50 without it.' })
  @IsOptional()
  @Matches(/^(?:[1-9][0-9]?|100)$/)
  limit?: string;

  @ApiPropertyOptional({ description: '`nextCursor` of the page before.' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;

  @ApiPropertyOptional({ description: 'Only the movements of this asset of the network.', example: 'Base:USDC' })
  @IsOptional()
  @Matches(/^[A-Za-z0-9]{1,64}:[A-Za-z0-9][A-Za-z0-9.]{0,15}$/)
  assetId?: string;
}

export class EvmBalanceDto {
  @ApiProperty({ description: 'The id of `GET /v1/wallet/assets`.', example: 'Base:USDC' })
  assetId: string;

  @ApiProperty({ description: AMOUNT })
  amount: string;
}

export class EvmAccountDto {
  @ApiProperty({ enum: EVM_NETWORK_IDS })
  network: string;

  @ApiProperty({ description: 'With the EIP-55 checksum.' })
  address: string;

  @ApiProperty({ description: 'The chain id a transaction is signed for; outside Production that of a simulation.' })
  chainId: number;

  @ApiProperty({ type: String, nullable: true, description: SYNCED_AT })
  syncedAt: string | null;

  @ApiProperty({ description: COMPLETE })
  complete: boolean;

  @ApiProperty({ description: REFRESHING })
  refreshing: boolean;

  @ApiProperty({
    type: [EvmBalanceDto],
    description: 'The native coin once it was read, also with 0, and every token of the registry above 0.',
  })
  balances: EvmBalanceDto[];

  @ApiProperty({
    type: [EvmPaymentDto],
    description:
      'The signed payments of the account, one entry per version: first those that are `queued` or `broadcast`, then ' +
      'those that ended in the last 7 days, each newest first, at most 50.',
  })
  outgoing: EvmPaymentDto[];

  @ApiProperty({ description: 'True while a payment is `queued`.' })
  unresolved: boolean;
}

export class EvmTransactionEntryDto {
  @ApiProperty()
  id: string;

  @ApiProperty({ type: String, nullable: true, description: 'Null only for an `adjustment`.' })
  hash: string | null;

  @ApiProperty({ enum: EVM_TRANSACTION_KINDS })
  kind: string;

  @ApiProperty({ description: 'The id of `GET /v1/wallet/assets`.' })
  assetId: string;

  @ApiProperty({ description: `Negative for what left the address: ${AMOUNT}.` })
  amount: string;

  @ApiProperty({ type: String, nullable: true, description: 'With the EIP-55 checksum.' })
  counterparty: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      `The whole fee the address paid for the transaction, ${WEI}; null when another address paid it, and when a part ` +
      'of it is not known (`feeKnown` false).',
  })
  fee: string | null;

  @ApiProperty({
    description:
      'False when the address paid and a part of the fee is not known (an old payment on Optimism or Base). The ' +
      '`amount` of the entry of kind `fee` is then the known part: the address paid at least that.',
  })
  feeKnown: boolean;

  @ApiProperty({ description: 'The time of the block, ISO 8601.' })
  time: string;

  @ApiProperty()
  confirmations: number;

  @ApiProperty({ description: 'False for a transaction that reverted: only its fee was paid.' })
  success: boolean;
}

export class EvmTransactionPageDto {
  @ApiProperty({ type: [EvmTransactionEntryDto] })
  entries: EvmTransactionEntryDto[];

  @ApiProperty({ type: String, nullable: true, description: 'The `cursor` of the next page; null on the last one.' })
  nextCursor: string | null;

  @ApiProperty({ type: String, nullable: true, description: SYNCED_AT })
  syncedAt: string | null;

  @ApiProperty({ description: COMPLETE })
  complete: boolean;

  @ApiProperty({ description: REFRESHING })
  refreshing: boolean;
}

export class EvmFeeDto {
  @ApiProperty({
    enum: ['eip1559', 'legacy'],
    description: 'How a transaction of the network names its price; `legacy` only on BinanceSmartChain.',
  })
  type: string;

  @ApiPropertyOptional({ description: `For \`eip1559\`: the highest price per gas, ${WEI}.` })
  maxFeePerGas?: string;

  @ApiPropertyOptional({ description: `For \`eip1559\`: the priority fee per gas, ${WEI}.` })
  maxPriorityFeePerGas?: string;

  @ApiPropertyOptional({ description: `For \`legacy\`: the price per gas, ${WEI}.` })
  gasPrice?: string;

  @ApiProperty({
    description:
      `An estimate of a plain transfer of the native coin to an address without code, ${WEI}: 21,000 gas at the ` +
      'highest price, and on Optimism and Base the L1 data fee with 25 % on top. No upper bound: a recipient that is a ' +
      'contract takes more gas, and on Arbitrum the L1 part is gas of the transfer itself and is not in it.',
  })
  transferCost: string;
}

export class EvmFeesDto {
  @ApiProperty({ type: EvmFeeDto })
  slow: EvmFeeDto;

  @ApiProperty({ type: EvmFeeDto })
  normal: EvmFeeDto;

  @ApiProperty({ type: EvmFeeDto })
  fast: EvmFeeDto;

  @ApiProperty({ description: 'When the sync service read the fees, ISO 8601.' })
  syncedAt: string;
}
