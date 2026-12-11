import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { PRICE_CURRENCIES } from './price-periods';
import { BtcValueResponse, PriceValueService } from './price-value.service';

export class BtcValueDto {
  @ApiProperty({ description: 'The sats asked for, an integer as a decimal string.', example: '150000' })
  sats: string;

  @ApiProperty({ enum: PRICE_CURRENCIES })
  currency: string;

  @ApiProperty({ description: 'The value in `currency`, 2 decimals, rounded half-up.', example: '108.77' })
  value: string;

  @ApiProperty({ description: 'Source time of the price, ISO 8601.' })
  sourceTime: string;

  @ApiProperty({ description: 'True once the price is older than 60 seconds; it is still answered.' })
  stale: boolean;
}

// Feature `fiatValues`: 403 `WalletFeatureDisabled` while it is off, before anything else. Public, no session, like
// `GET /v1/wallet/prices`: the answer is the same for every caller and tells nothing about an account. It reads one
// table of this service's database (`price_quote`). A fresh answer carries `Cache-Control: public, max-age=<seconds>`
// (what is left of the 60 seconds), so the CDN may keep it that long; a stale one `no-cache`; errors `no-store`.
@ApiTags('prices')
@RequireWalletFeature('fiatValues')
@UseGuards(WalletFeatureGuard)
@Controller('wallet/prices')
export class PriceValueController {
  constructor(private readonly values: PriceValueService) {}

  @Get('btc/value')
  @ApiQuery({ name: 'sats', description: 'Integer from 0 to 2100000000000000, without leading zeros.' })
  @ApiQuery({ name: 'currency', enum: PRICE_CURRENCIES })
  @ApiOkResponse({ type: BtcValueDto })
  async btcValue(
    @Query('sats') sats: unknown,
    @Query('currency') currency: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BtcValueResponse> {
    response.setHeader('Cache-Control', 'no-store');
    const { body, freshness } = await this.values.btcValue(sats, currency);
    response.setHeader('Cache-Control', freshness.stale ? 'no-cache' : `public, max-age=${freshness.maxAgeSeconds}`);
    return body;
  }
}
