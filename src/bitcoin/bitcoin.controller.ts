import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { BitcoinAccountRequestDto, BitcoinAccountResponseDto } from './bitcoin-account.dto';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinFeesResponseDto } from './bitcoin-fees.dto';
import { BITCOIN_NETWORKS } from './bitcoin-network';
import { BitcoinSendService } from './bitcoin-send.service';
import { BitcoinService } from './bitcoin.service';

// The `blockchain` path parameter of every route. `@ApiParam` is a method decorator in this @nestjs/swagger version,
// so each route carries it.
const BlockchainParam = () =>
  ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description: 'An Esplora blockchain id that is configured in this environment; others answer 404.',
  });

// Guard order: BitcoinFamilyGuard (403 WalletFamilyDisabled while the bitcoin family is off), then SessionGuard,
// then the ValidationPipe, then the service. `prepare` and `submit` are in BitcoinSendController.
@ApiTags('bitcoin')
@ApiBearerAuth()
@UseGuards(BitcoinFamilyGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinController {
  constructor(
    private readonly bitcoin: BitcoinService,
    private readonly send: BitcoinSendService,
  ) {}

  /** The account view, with the account's outgoing transactions from the outbox (`outgoing`). */
  @Post('account')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinAccountResponseDto })
  async account(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinAccountRequestDto,
  ) {
    const view = await this.bitcoin.account(blockchain, dto);
    return { ...view, outgoing: await this.send.outgoing(request.walletAccountId, blockchain) };
  }

  @Get('fees')
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinFeesResponseDto })
  fees(@Param('blockchain') blockchain: string) {
    return this.bitcoin.fees(blockchain);
  }
}
