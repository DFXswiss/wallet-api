import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** The bounds of a custom fee rate in sat/vB, in steps of 0.1 (feature `customFeeRate`). */
export class FeeRateLimitsDto {
  @ApiProperty({ description: 'Lowest custom rate, sat/vB: the relay minimum, 0.1.' })
  min: number;

  @ApiProperty({
    description:
      'Highest custom rate, sat/vB: 5 times `fast`, at least 10 and at most 1000; 1000 while the feature ' +
      '`nextBlockFee` is on.',
  })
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
      '`sync`: the estimates of the node, stored by the sync service. `fallback` only on a test network ' +
      '(BitcoinMutinynet, BitcoinTestnet4, BitcoinRegtest), in every environment, when there is no estimate.',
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

  @ApiPropertyOptional({
    description:
      'Feature `nextBlockFee`: sat/vB that puts a payment ahead of all but less than 10,000 vB of the ' +
      'mempool, so at the top of the projected next block; at least `fast` (so in the steps of `fast` when that is ' +
      'higher), at most 1000. Absent while it is off or while the sync ' +
      'service stored no mempool histogram. No guarantee of the next block: a block found before the payment reaches ' +
      "the miners' templates, an empty block, and a miner's own policy are outside any fee rate (README.md, GET fees).",
  })
  nextBlock?: number;
}
