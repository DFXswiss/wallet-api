import { Controller, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiQuery,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { AssetPriceReloadDto } from './asset-reload.dto';
import { AssetReloadService } from './asset-reload.service';
import { PRICE_HISTORY_CURRENCIES, PRICE_HISTORY_PERIODS } from './price-history';

/**
 * The reload of the price and the history of an asset (docs/asset-prices.md, "Reload"). Unlike the prices themselves it
 * needs a session: the request, its progress and its limit belong to the account. It has no switch.
 */
@ApiTags('prices')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('wallet/assets/:asset/price/reload')
export class AssetReloadController {
  constructor(private readonly reloads: AssetReloadService) {}

  /** No body: asks the sync service for a fresh comparison with the source, within the limit of the account. */
  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'currency', enum: PRICE_HISTORY_CURRENCIES })
  @ApiQuery({ name: 'period', enum: PRICE_HISTORY_PERIODS })
  @ApiAcceptedResponse({ type: AssetPriceReloadDto })
  @ApiBadRequestResponse({ description: '`CurrencyInvalid` or `PeriodInvalid`, checked before the asset.' })
  @ApiNotFoundResponse({ description: '`AssetNotFound`: no asset with this key is listed for prices.' })
  @ApiTooManyRequestsResponse({ description: '`AssetReloadRateLimited`: the account used its limit.' })
  @ApiServiceUnavailableResponse({
    description: '`AssetReloadBusy` with `Retry-After`: a lock of the account was not free in time; nothing changed.',
  })
  request(
    @Req() request: AuthenticatedRequest,
    @Param('asset') asset: string,
    @Query('currency') currency: unknown,
    @Query('period') period: unknown,
  ): Promise<AssetPriceReloadDto> {
    return this.reloads.request(request.walletAccountId as string, asset, currency, period);
  }

  /** The progress of the newest reload of this asset by the account. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: AssetPriceReloadDto })
  @ApiNotFoundResponse({ description: '`AssetNotFound`: no asset with this key is listed for prices.' })
  newest(@Req() request: AuthenticatedRequest, @Param('asset') asset: string): Promise<AssetPriceReloadDto> {
    return this.reloads.newest(request.walletAccountId as string, asset);
  }
}
