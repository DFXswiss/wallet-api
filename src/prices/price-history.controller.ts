import { Controller, Get, Query, Res } from '@nestjs/common';
import { ApiOkResponse, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { MAX_HISTORY_POINTS, PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS, PricePoint } from './price-history';
import { PriceHistoryService } from './price-history.service';

export class PricePointDto {
  @ApiProperty({ description: 'Unix seconds.' })
  time: number;

  @ApiProperty({ description: 'Price of 1 BTC in the requested currency.' })
  price: number;
}

// Public, no session. The answer is the same for every caller. `Last-Modified` is the write time of the newest point of
// the series, a point filled from the source counting at its own time (a header every browser may read across origins),
// and the CDN may cache a fresh series for what is left of its freshness limit; a stale one is answered with
// `no-cache`. Errors are sent with `Cache-Control: no-store`.
@ApiTags('prices')
@Controller('wallet/prices')
export class PriceHistoryController {
  constructor(private readonly history: PriceHistoryService) {}

  @Get('btc/history')
  @ApiQuery({ name: 'currency', enum: PRICE_HISTORY_CURRENCIES })
  @ApiQuery({ name: 'period', enum: PRICE_HISTORY_PERIODS })
  @ApiOkResponse({
    type: [PricePointDto],
    description: `At most ${MAX_HISTORY_POINTS} points, oldest first. Last-Modified: write time of the newest point (a point filled from the source counts at its own time).`,
  })
  async btcHistory(
    @Query('currency') currency: unknown,
    @Query('period') period: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PricePoint[]> {
    response.setHeader('Cache-Control', 'no-store');
    const { points, freshness } = await this.history.history(currency, period);
    response.setHeader('Cache-Control', freshness.stale ? 'no-cache' : `public, max-age=${freshness.maxAgeSeconds}`);
    response.setHeader('Last-Modified', new Date(freshness.syncedAt).toUTCString());
    return points;
  }
}
