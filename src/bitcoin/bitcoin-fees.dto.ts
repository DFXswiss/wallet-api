import { ApiProperty } from '@nestjs/swagger';

export class BitcoinFeeRatesDto {
  @ApiProperty({ description: 'sat/vB, target 1 block.' })
  fast: number;

  @ApiProperty({ description: 'sat/vB, target 6 blocks.' })
  normal: number;

  @ApiProperty({ description: 'sat/vB, target 144 blocks.' })
  slow: number;
}

export class BitcoinFeesResponseDto {
  @ApiProperty()
  blockchain: string;

  @ApiProperty({
    enum: ['sync', 'fallback'],
    description:
      '`sync`: the estimates of the node, stored by the sync service. `fallback` only on BitcoinTestnet4 and ' +
      'BitcoinRegtest outside prd, when there is no estimate.',
  })
  source: 'sync' | 'fallback';

  @ApiProperty({ enum: ['sat/vB'] })
  unit: 'sat/vB';

  @ApiProperty({ type: BitcoinFeeRatesDto })
  rates: BitcoinFeeRatesDto;

  @ApiProperty({ type: String, nullable: true, description: 'When the sync service stored the estimates (ISO).' })
  syncedAt: string | null;

  @ApiProperty({ description: 'True when the estimates are older than 2 minutes.' })
  stale: boolean;
}
