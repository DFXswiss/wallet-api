import { Controller, Get, Header, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiForbiddenResponse, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { EvmAddressRequests } from '../evm/evm-address-requests';
import { PORTFOLIO_CURRENCIES, PORTFOLIO_PERIODS } from './portfolio-model';
import { PortfolioHistoryResponseDto, PortfolioResponseDto } from './portfolio.dto';
import { PortfolioLimiter } from './portfolio-limiter';
import { PortfolioHistoryView, PortfolioService, PortfolioView } from './portfolio.service';

// The pre-computed portfolio of the session's account. Guard order: WalletFeatureGuard (403 WalletFeatureDisabled
// while the feature portfolioHistory is off, before any other work), then SessionGuard, then the rate limit, then the
// service. The answer describes one account, so it is never stored by a cache.
@ApiTags('portfolio')
@ApiBearerAuth()
@Controller('wallet/portfolio')
@RequireWalletFeature('portfolioHistory')
@UseGuards(WalletFeatureGuard, SessionGuard)
export class PortfolioController {
  constructor(
    private readonly portfolio: PortfolioService,
    private readonly limiter: PortfolioLimiter,
    private readonly evmAddresses: EvmAddressRequests,
  ) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'currency', enum: PORTFOLIO_CURRENCIES })
  @ApiOkResponse({ type: PortfolioResponseDto })
  @ApiForbiddenResponse({ description: '`WalletFeatureDisabled`: the portfolio is switched off here.' })
  async current(@Req() request: AuthenticatedRequest, @Query('currency') currency: unknown): Promise<PortfolioView> {
    const walletAccountId = request.walletAccountId as string;
    this.limiter.take(walletAccountId);
    const view = await this.portfolio.portfolio(walletAccountId, currency);
    // The wallet was opened, or read again: the sync service looks at the account's EVM address, once a minute at most.
    await this.evmAddresses.requested(walletAccountId);
    return view;
  }

  @Get('history')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'currency', enum: PORTFOLIO_CURRENCIES })
  @ApiQuery({ name: 'period', enum: PORTFOLIO_PERIODS })
  @ApiOkResponse({ type: PortfolioHistoryResponseDto })
  @ApiForbiddenResponse({ description: '`WalletFeatureDisabled`: the portfolio is switched off here.' })
  history(
    @Req() request: AuthenticatedRequest,
    @Query('currency') currency: unknown,
    @Query('period') period: unknown,
  ): Promise<PortfolioHistoryView> {
    const walletAccountId = request.walletAccountId as string;
    this.limiter.take(walletAccountId);
    return this.portfolio.history(walletAccountId, currency, period);
  }
}
