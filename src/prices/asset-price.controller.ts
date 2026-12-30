import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import { ApiBadRequestResponse, ApiNotFoundResponse, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AssetPriceDto, AssetPriceHistoryDto } from './asset-price.dto';
import { AssetPriceService } from './asset-price.service';
import { PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS } from './price-history';

// The price and the price history of every asset (docs/asset-prices.md). Public, no session: the answers are the same
// for every caller. The routes stand under `wallet/assets` because paths match without regard to case, so
// `wallet/prices/BTC/history` is the route of `PriceHistoryController`. A base feature: they have no switch, unlike the
// asset list on `wallet/assets` itself. A known price may be cached for what is left of its freshness limit, any other
// answer is sent with `no-cache`, an error with `no-store`. No answer has a `Last-Modified`: its state changes with the
// time alone, and a 304 for a history without a new point would keep an expired `known`. The `ETag` of Express covers
// the whole answer, its state included.
@ApiTags('prices')
@Controller('wallet/assets/:asset/price')
export class AssetPriceController {
  constructor(private readonly prices: AssetPriceService) {}

  @Get()
  @ApiOkResponse({ type: AssetPriceDto })
  @ApiNotFoundResponse({ description: '`AssetNotFound`: no asset with this key is listed for prices.' })
  async price(@Param('asset') asset: string, @Res({ passthrough: true }) response: Response): Promise<AssetPriceDto> {
    response.setHeader('Cache-Control', 'no-store');
    const { price, maxAgeSeconds } = await this.prices.current(asset);
    response.setHeader('Cache-Control', price.state === 'known' ? `public, max-age=${maxAgeSeconds}` : 'no-cache');
    return price;
  }

  @Get('history')
  @ApiQuery({ name: 'currency', enum: PRICE_HISTORY_CURRENCIES })
  @ApiQuery({ name: 'period', enum: PRICE_HISTORY_PERIODS })
  @ApiOkResponse({ type: AssetPriceHistoryDto })
  @ApiBadRequestResponse({ description: '`CurrencyInvalid` or `PeriodInvalid`, checked before the asset.' })
  @ApiNotFoundResponse({ description: '`AssetNotFound`: no asset with this key is listed for prices.' })
  async priceHistory(
    @Param('asset') asset: string,
    @Query('currency') currency: unknown,
    @Query('period') period: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AssetPriceHistoryDto> {
    response.setHeader('Cache-Control', 'no-store');
    const { history, freshness } = await this.prices.history(asset, currency, period);
    response.setHeader(
      'Cache-Control',
      freshness && !freshness.stale ? `public, max-age=${freshness.maxAgeSeconds}` : 'no-cache',
    );
    return history;
  }
}
