import { Body, Controller, Header, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { BalanceHistoryLimiter } from './balance-history-limiter';
import { BitcoinBalanceHistoryRequestDto, BitcoinBalanceHistoryResponseDto } from './bitcoin-balance-history.dto';
import { BitcoinBalanceHistoryService } from './bitcoin-balance-history.service';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BITCOIN_NETWORKS } from './bitcoin-network';

// Same path prefix and guard order as BitcoinController: BitcoinFamilyGuard (403 WalletFamilyDisabled while the
// bitcoin family is off), then SessionGuard, then the ValidationPipe, then the service. The answer describes one
// wallet, so it is never stored by a cache.
@ApiTags('bitcoin')
@ApiBearerAuth()
@UseGuards(BitcoinFamilyGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinBalanceHistoryController {
  constructor(
    private readonly history: BitcoinBalanceHistoryService,
    private readonly limiter: BalanceHistoryLimiter,
  ) {}

  @Post('balance-history')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description: 'An Esplora blockchain id that is configured in this environment; others answer 404.',
  })
  @ApiOkResponse({ type: BitcoinBalanceHistoryResponseDto })
  balanceHistory(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinBalanceHistoryRequestDto,
  ) {
    // After the guards and the ValidationPipe, before any service check: every such request uses the budget.
    this.limiter.take(request.walletAccountId as string);
    return this.history.balanceHistory(blockchain, dto);
  }
}
