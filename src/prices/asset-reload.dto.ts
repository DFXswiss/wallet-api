import { ApiProperty } from '@nestjs/swagger';
import { PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS } from './price-history';
import type { PriceHistoryCurrency, PriceHistoryPeriod } from './price-history';

/** How a comparison with the source ended, as the sync service stores it. */
export type AssetReloadResult = 'unchanged' | 'changed' | 'failed';

export const ASSET_RELOAD_STATES = ['none', 'running', 'unchanged', 'changed', 'failed'] as const;
export type AssetReloadState = (typeof ASSET_RELOAD_STATES)[number];

/** Why a comparison with the source failed. */
export const ASSET_RELOAD_REASONS = [
  'no_source',
  'not_synced',
  'source_failed',
  'no_price',
  'limit',
  'not_stored',
] as const;
export type AssetReloadReason = (typeof ASSET_RELOAD_REASONS)[number];

export class AssetPriceReloadDto {
  @ApiProperty({ description: 'The asset key as in the path.', example: 'BTC' })
  asset: string;

  @ApiProperty({
    enum: PRICE_HISTORY_CURRENCIES,
    nullable: true,
    description: 'The currency and the period whose history is compared; null while `state` is `none`.',
  })
  currency: PriceHistoryCurrency | null;

  @ApiProperty({ enum: PRICE_HISTORY_PERIODS, nullable: true })
  period: PriceHistoryPeriod | null;

  @ApiProperty({
    enum: ASSET_RELOAD_STATES,
    description:
      '`none`: the account never asked for it. `running`: the comparison with the source has not ended. `unchanged` and ' +
      '`changed`: it ended, without or with a new price or point of the history. `failed`: see `reason`.',
  })
  state: AssetReloadState;

  @ApiProperty({
    enum: ASSET_RELOAD_REASONS,
    nullable: true,
    description:
      'Set exactly while `state` is `failed`. `no_source`: the asset has no price source here. `not_synced`: the state of ' +
      'its contract was never read. `source_failed`: the source did not answer, or not with a valid answer. `no_price`: ' +
      'the source has no price of it, or its contract has none now. `limit`: the price, the history or both were not ' +
      'compared, because the same was asked for less than 60 seconds ago, by a reload or by the regular sync, so the ' +
      'source had no new answer for it, or because the requests to the source for reloads are used up for today (UTC). ' +
      'The other of the two may have been compared and stored all the same. ' +
      '`not_stored`: the answer could not be stored.',
  })
  reason: AssetReloadReason | null;

  @ApiProperty({ type: String, nullable: true, description: 'When it was asked for, ISO 8601.' })
  requestedAt: string | null;

  @ApiProperty({ type: String, nullable: true, description: 'When it ended, ISO 8601; null while it runs.' })
  doneAt: string | null;
}
