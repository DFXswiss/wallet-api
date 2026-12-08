import { ApiProperty } from '@nestjs/swagger';
import { MAX_PORTFOLIO_POINTS, PORTFOLIO_CURRENCIES, PORTFOLIO_PERIODS, PORTFOLIO_STATES } from './portfolio-model';

const STATE_DESCRIPTION =
  '`synced`; `syncing` while the initial synchronization of a wallet is not finished, or while a requested address ' +
  'the sync service refused for its long history is part of it (for as long as its request lives; the values are ' +
  'null, never 0); `stale` while the sync service is behind (the values are of the last synced state).';

export class PortfolioAssetDto {
  @ApiProperty({ description: 'Key of the asset registry, `<network id>:<symbol>`, for example `Bitcoin:BTC`.' })
  assetId: string;

  @ApiProperty({ description: 'Where the balance comes from: `chain` (the wallets synced from the chain).' })
  source: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Balance in the smallest unit of the asset (sats for BTC) as a decimal string; null while syncing.',
  })
  balance: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Value in `currency`, rounded to 2 decimals; null while the balance or the price is not known.',
  })
  value: number | null;

  @ApiProperty({ enum: PORTFOLIO_STATES, description: STATE_DESCRIPTION })
  state: string;

  @ApiProperty({ description: 'True on test networks: valued with the BTC mainnet price although it has no value.' })
  testValue: boolean;
}

class PortfolioHeaderDto {
  @ApiProperty({ enum: PORTFOLIO_CURRENCIES })
  currency: string;

  @ApiProperty({ enum: PORTFOLIO_STATES, description: STATE_DESCRIPTION })
  state: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When the sync service last found the stored portfolio current (ISO): its last look at the account, or, while ' +
      'a stored asset is stale, the computation of the stored values (or, when a chain tip was behind then, its last ' +
      'confirmation); null before it first computed the account.',
  })
  syncedAt: string | null;

  @ApiProperty({ description: 'When the sync service last wrote the prices of `currency` (ISO).' })
  pricesSyncedAt: string;

  @ApiProperty({ description: 'True once the prices are older than their limit; the values are still answered.' })
  pricesStale: boolean;

  @ApiProperty({ description: 'True when an asset of a test network is part of the answer.' })
  testValue: boolean;
}

export class PortfolioResponseDto extends PortfolioHeaderDto {
  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'Total value of all assets; null while one of them is not known, never a sum that leaves one out.',
  })
  total: number | null;

  @ApiProperty({ type: [PortfolioAssetDto] })
  assets: PortfolioAssetDto[];
}

export class PortfolioPointDto {
  @ApiProperty({ description: 'Unix seconds.' })
  time: number;

  @ApiProperty({ type: Number, nullable: true, description: 'Total value at `time`; null while not known.' })
  value: number | null;
}

export class PortfolioHistoryResponseDto extends PortfolioHeaderDto {
  @ApiProperty({ enum: PORTFOLIO_PERIODS })
  period: string;

  @ApiProperty({
    type: [PortfolioPointDto],
    description: `At most ${MAX_PORTFOLIO_POINTS} points, oldest first; the last one is the time of the last computation.`,
  })
  points: PortfolioPointDto[];
}
