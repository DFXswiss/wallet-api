import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const WEI = 'a whole number of wei, decimal';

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
      `The most a transfer of the native coin costs at this price, ${WEI}: 21,000 gas at the highest price, and on ` +
      'Optimism and Base the L1 data fee with 25 % on top. On Arbitrum the L1 part is gas of the transfer itself and ' +
      'is not in it.',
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
