import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** The bounds of a custom fee rate in sat/vB, in steps of 0.1 (feature `customFeeRate`). */
export class FeeRateLimitsDto {
  @ApiProperty({ description: 'Lowest custom rate, sat/vB: the relay minimum, 0.1.' })
  min: number;

  @ApiProperty({ description: 'Highest custom rate, sat/vB: 5 times `fast`, at least 10 and at most 1000.' })
  max: number;
}

export class BitcoinFeeRatesDto {
  @ApiProperty({ description: 'sat/vB in steps of 0.1 (at least 0.1), target 1 block.' })
  fast: number;

  @ApiProperty({ description: 'sat/vB in steps of 0.1 (at least 0.1), target 6 blocks.' })
  normal: number;

  @ApiProperty({ description: 'sat/vB in steps of 0.1 (at least 0.1), target 144 blocks.' })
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

  @ApiPropertyOptional({
    type: FeeRateLimitsDto,
    description:
      'Feature `customFeeRate`: the bounds of `feeRateSatPerVb` in prepare, from these rates. Absent while it is off.',
  })
  custom?: FeeRateLimitsDto;
}
