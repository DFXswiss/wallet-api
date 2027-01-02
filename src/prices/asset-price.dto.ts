import { ApiProperty } from '@nestjs/swagger';
import { MAX_HISTORY_POINTS, PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS } from './price-history';
import type { PriceHistoryCurrency, PriceHistoryPeriod } from './price-history';

export const ASSET_PRICE_STATES = ['known', 'stale', 'unknown'] as const;
export type AssetPriceState = (typeof ASSET_PRICE_STATES)[number];

/** Why a price is not known. `no_price`: the contract was read and has no price now (no equity, or no shares). */
export const ASSET_PRICE_REASONS = [
  'no_source',
  'not_synced',
  'outdated',
  'quote_unknown',
  'simulated',
  'no_price',
] as const;
export type AssetPriceReason = (typeof ASSET_PRICE_REASONS)[number];

export const ASSET_PRICE_SOURCES = ['market', 'contract'] as const;
export type AssetPriceSource = (typeof ASSET_PRICE_SOURCES)[number];

/** What both answers say about the asset and its price. */
export class AssetPriceBaseDto {
  @ApiProperty({ description: 'The asset key as in the path.', example: 'BTC' })
  asset: string;

  @ApiProperty({ enum: ASSET_PRICE_STATES, description: '`unknown`: there is no price, and every price is null.' })
  state: AssetPriceState;

  @ApiProperty({
    enum: ASSET_PRICE_REASONS,
    nullable: true,
    description:
      'Set exactly while `state` is `unknown`. `no_price`: the contract of the asset was read and has no price now.',
  })
  reason: AssetPriceReason | null;

  @ApiProperty({
    enum: ASSET_PRICE_SOURCES,
    nullable: true,
    description: 'A market price or the price of a contract; null for an asset without a price source.',
  })
  source: AssetPriceSource | null;

  @ApiProperty({
    description:
      'The stored price, or at least one point of the history, is invented by the price simulator (Develop and Staging).',
  })
  simulated: boolean;

  @ApiProperty({ description: 'A test coin: it has no market value and shows the price of the real coin.' })
  testValue: boolean;
}

export class ContractPriceDto {
  @ApiProperty({ description: 'Decimal string.', example: '1311.09' })
  price: string;

  @ApiProperty({ description: 'The asset the price is counted in.', example: 'ZCHF' })
  asset: string;
}

export class AssetPriceDto extends AssetPriceBaseDto {
  @ApiProperty({ type: Number, nullable: true, description: 'Price of one unit in CHF; null when unknown, never 0.' })
  chf: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Price of one unit in EUR; null when unknown, never 0.' })
  eur: number | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Price of one unit in USD; null when unknown, never 0.' })
  usd: number | null;

  @ApiProperty({
    type: ContractPriceDto,
    nullable: true,
    description:
      'The price as the contract answers it; null for a market price and while it is not known. The prices in CHF, EUR ' +
      'and USD beside it are derived: this price times the market price of `asset`.',
  })
  contractPrice: ContractPriceDto | null;

  @ApiProperty({ type: String, nullable: true, description: 'Time of the price at its source, ISO 8601.' })
  sourceTime: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Last sync of the price, ISO 8601. For the price of a contract the older of the time of the block it was read at and ' +
      'the last sync of the market price it is converted with.',
  })
  syncedAt: string | null;
}

export class AssetPricePointDto {
  @ApiProperty({ description: 'Unix seconds.' })
  time: number;

  @ApiProperty({ description: 'Price of one unit in the requested currency.' })
  price: number;
}

export class AssetPriceChangeDto {
  @ApiProperty({ description: 'Last price minus first price, in the requested currency.' })
  absolute: number;

  @ApiProperty({ description: 'The same in percent of the first price, 2 decimals.' })
  percent: number;

  @ApiProperty({ description: 'Time of the first point, Unix seconds.' })
  from: number;

  @ApiProperty({ description: 'Time of the last point, Unix seconds.' })
  to: number;

  @ApiProperty({ description: 'False when the stored history starts later than the period.' })
  wholePeriod: boolean;
}

export class AssetPriceHistoryDto extends AssetPriceBaseDto {
  @ApiProperty({ enum: PRICE_HISTORY_CURRENCIES })
  currency: PriceHistoryCurrency;

  @ApiProperty({ enum: PRICE_HISTORY_PERIODS })
  period: PriceHistoryPeriod;

  @ApiProperty({
    type: [AssetPricePointDto],
    description: `At most ${MAX_HISTORY_POINTS} points, oldest first; empty while none is stored.`,
  })
  points: AssetPricePointDto[];

  @ApiProperty({
    type: AssetPriceChangeDto,
    nullable: true,
    description:
      'From the first to the last stored point of the period; null with fewer than two points, and for a history with ' +
      'both simulated and real points.',
  })
  change: AssetPriceChangeDto | null;
}
