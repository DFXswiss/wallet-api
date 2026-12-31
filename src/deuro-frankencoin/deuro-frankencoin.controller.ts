import { Controller, Get, Header, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiAcceptedResponse, ApiBearerAuth, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { RequireWalletNetwork, WalletNetworkGuard } from '../config/wallet-network.guard';
import { ExchangeQuoteResponseDto, ReloadResponseDto, SavingsRatesResponseDto } from './deuro-frankencoin.dto';
import { DeuroFrankencoinService } from './deuro-frankencoin.service';
import { EXCHANGE_ROUTES, SLIPPAGE_BPS } from './exchange-quote';
import { ReloadLimiter } from './reload-limiter';

/**
 * The exchange of ZCHF, FPS and WFPS and the dEURO savings, read from the database of wallet-api only. Refusals in this
 * order, before any other work: 403 `WalletFamilyDisabled` while `evm` is off, 403 `WalletNetworkDisabled` while
 * `Ethereum` is off, 403 `WalletFeatureDisabled` while `dEUROFrankencoin` is off, then the session (401).
 */
@ApiTags('dEURO and Frankencoin')
@ApiBearerAuth()
@RequireWalletNetwork('Ethereum')
@RequireWalletFeature('dEUROFrankencoin')
@UseGuards(WalletNetworkGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/deuro-frankencoin')
export class DeuroFrankencoinController {
  constructor(
    private readonly service: DeuroFrankencoinService,
    private readonly reloads: ReloadLimiter,
  ) {}

  @Get('exchange/quote')
  @Header('Cache-Control', 'no-store')
  @ApiQuery({ name: 'route', enum: EXCHANGE_ROUTES })
  @ApiQuery({ name: 'amount', description: 'What is paid in, an integer in the smallest unit of its token.' })
  @ApiQuery({
    name: 'slippageBps',
    required: false,
    description:
      `How far below the quote the result may end, in basis points from ${SLIPPAGE_BPS.min} to ${SLIPPAGE_BPS.max}; ` +
      `${SLIPPAGE_BPS.default} when absent.`,
  })
  @ApiOkResponse({ type: ExchangeQuoteResponseDto })
  quote(
    @Query('route') route: unknown,
    @Query('amount') amount: unknown,
    @Query('slippageBps') slippageBps: unknown,
  ): Promise<ExchangeQuoteResponseDto> {
    return this.service.quote(route, amount, slippageBps);
  }

  @Get('savings/rates')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: SavingsRatesResponseDto })
  savingsRates(): Promise<SavingsRatesResponseDto> {
    return this.service.savingsRates();
  }

  /** No body: asks the sync service for a fresh comparison with the chain, within the budget of the account (429). */
  @Post('reload')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiAcceptedResponse({ type: ReloadResponseDto })
  requestReload(@Req() request: AuthenticatedRequest): Promise<ReloadResponseDto> {
    const walletAccountId = request.walletAccountId as string;
    this.reloads.take(walletAccountId);
    return this.service.requestReload(walletAccountId);
  }

  /** The progress of the newest reload of the account. */
  @Get('reload')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: ReloadResponseDto })
  reload(@Req() request: AuthenticatedRequest): Promise<ReloadResponseDto> {
    return this.service.reload(request.walletAccountId as string);
  }
}
