import { Controller, Get, Header, Param, Query, Req, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { AssetPositionDto } from './asset-position.dto';
import { AssetPositionService } from './asset-position.service';
import { PORTFOLIO_CURRENCIES, PORTFOLIO_PERIODS } from './portfolio-model';

// The position of the session's account in one asset (docs/asset-prices.md). A base feature without a switch: while no
// stored balance of the asset is counted (the portfolio is off for an asset of Bitcoin or Spark, the family `evm` for
// one of the EVM networks, or the asset has no network here), it answers the price with the state `unavailable`. The
// answer describes one account, so it is never stored by a cache.
@ApiTags('portfolio')
@ApiBearerAuth()
@Controller('wallet/assets/:asset/position')
@UseGuards(SessionGuard)
export class AssetPositionController {
  constructor(private readonly positions: AssetPositionService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'currency', enum: PORTFOLIO_CURRENCIES })
  @ApiQuery({ name: 'period', enum: PORTFOLIO_PERIODS })
  @ApiOkResponse({ type: AssetPositionDto })
  @ApiBadRequestResponse({ description: '`CurrencyInvalid` or `PeriodInvalid`, checked before the asset.' })
  @ApiNotFoundResponse({ description: '`AssetNotFound`: the asset registry has no entry of this asset.' })
  position(
    @Req() request: AuthenticatedRequest,
    @Param('asset') asset: string,
    @Query('currency') currency: unknown,
    @Query('period') period: unknown,
  ): Promise<AssetPositionDto> {
    return this.positions.position(request.walletAccountId as string, asset, currency, period);
  }
}
