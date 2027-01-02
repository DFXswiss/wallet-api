import { ApiProperty } from '@nestjs/swagger';
import {
  ASSET_PRICE_REASONS,
  ASSET_PRICE_SOURCES,
  ASSET_PRICE_STATES,
  AssetPriceChangeDto,
} from '../prices/asset-price.dto';
import type { AssetPriceReason, AssetPriceSource, AssetPriceState } from '../prices/asset-price.dto';
import { PORTFOLIO_CURRENCIES, PORTFOLIO_PERIODS, PORTFOLIO_STATES } from './portfolio-model';
import type { PortfolioCurrency, PortfolioPeriod, PortfolioState } from './portfolio-model';

export const ASSET_POSITION_STATES = [...PORTFOLIO_STATES, 'unavailable'] as const;
export type AssetPositionState = (typeof ASSET_POSITION_STATES)[number];

/** The part of a position on one network. */
export class AssetPositionNetworkDto {
  @ApiProperty({ description: 'Network id of the asset registry.', example: 'Bitcoin' })
  network: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'In the smallest unit on this network, a decimal string; null while the network syncs.',
  })
  amount: string | null;

  @ApiProperty({ description: 'The unit of this `amount`; it can differ from that of the position.' })
  decimals: number;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'In `currency`, with 2 decimals, below 1 with up to 12 significant digits: 0 only for an amount of 0. Null ' +
      'while the amount or the price is not known.',
  })
  value: number | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Percent of the whole amount, 2 decimals; the shares add up to 100. Null while any network syncs and when the ' +
      'whole amount is 0.',
  })
  share: number | null;

  @ApiProperty({ enum: PORTFOLIO_STATES })
  state: PortfolioState;
}

export class AssetPositionPriceChangeDto extends AssetPriceChangeDto {
  @ApiProperty({ enum: PORTFOLIO_PERIODS })
  period: PortfolioPeriod;
}

/** The price of one whole unit in the currency of the position. */
export class AssetPositionPriceDto {
  @ApiProperty({ enum: ASSET_PRICE_STATES })
  state: AssetPriceState;

  @ApiProperty({
    enum: ASSET_PRICE_REASONS,
    nullable: true,
    description:
      'Set exactly while `state` is `unknown`. `no_price`: the contract of the asset was read and has no price now.',
  })
  reason: AssetPriceReason | null;

  @ApiProperty({ enum: ASSET_PRICE_SOURCES, nullable: true, description: 'Null for an asset without a price source.' })
  source: AssetPriceSource | null;

  @ApiProperty({ type: Number, nullable: true, description: 'Null exactly while `state` is `unknown`, never 0.' })
  price: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Source time of the price, ISO 8601; null while none is stored or only a withheld simulated one.',
  })
  sourceTime: string | null;

  @ApiProperty({
    type: AssetPositionPriceChangeDto,
    nullable: true,
    description:
      'The change of the price over the period, as the price history answers it; null with fewer than two stored ' +
      'points. No profit or loss of the account.',
  })
  change: AssetPositionPriceChangeDto | null;
}

export class AssetPositionDto {
  @ApiProperty({ description: 'The asset key as in the path.', example: 'BTC' })
  asset: string;

  @ApiProperty({ enum: PORTFOLIO_CURRENCIES })
  currency: PortfolioCurrency;

  @ApiProperty({
    enum: ASSET_POSITION_STATES,
    description: '`unavailable`: the portfolio counts no balance of this asset at the moment.',
  })
  state: AssetPositionState;

  @ApiProperty({ description: 'The unit of `amount`: the most decimals the asset has on any network. Always set.' })
  decimals: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Sum over the networks in the smallest unit, a decimal string; `0` when the account holds none; null while a ' +
      'network syncs or `state` is `unavailable`, never a partial sum.',
  })
  amount: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'The value of the whole amount in `currency`, in the precision of the values of the networks: 0 only for an ' +
      'amount of 0. Null while the amount or the price is not known.',
  })
  value: number | null;

  @ApiProperty({ type: [AssetPositionNetworkDto], description: 'One entry per network that holds the asset.' })
  networks: AssetPositionNetworkDto[];

  @ApiProperty({ type: AssetPositionPriceDto })
  price: AssetPositionPriceDto;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'As `syncedAt` of the portfolio, ISO 8601; null before the sync service first computed the account and while ' +
      '`state` is `unavailable`.',
  })
  syncedAt: string | null;

  @ApiProperty({ description: 'The stored price is invented by the price simulator (Develop and Staging).' })
  simulated: boolean;

  @ApiProperty({ description: 'A test coin: it has no market value and is valued at the price of the real coin.' })
  testValue: boolean;
}
