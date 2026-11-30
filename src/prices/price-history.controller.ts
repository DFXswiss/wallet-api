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

// Public, no session. The answer is the same for every caller, so the CDN may cache it for the remaining lifetime of
// the cached series. Errors are sent with `Cache-Control: no-store`.
@ApiTags('prices')
@Controller('wallet/prices')
export class PriceHistoryController {
  constructor(private readonly history: PriceHistoryService) {}

  @Get('btc/history')
  @ApiQuery({ name: 'currency', enum: PRICE_HISTORY_CURRENCIES })
  @ApiQuery({ name: 'period', enum: PRICE_HISTORY_PERIODS })
  @ApiOkResponse({
    type: [PricePointDto],
    description: `At most ${MAX_HISTORY_POINTS} points, oldest first.`,
  })
  async btcHistory(
    @Query('currency') currency: unknown,
    @Query('period') period: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PricePoint[]> {
    response.setHeader('Cache-Control', 'no-store');
    const result = await this.history.history(currency, period);
    response.setHeader('Cache-Control', `public, max-age=${result.maxAgeSeconds}`);
    return result.points;
  }
}
