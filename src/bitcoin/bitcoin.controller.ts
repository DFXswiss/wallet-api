import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiParam, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { BitcoinAccountRequestDto, BitcoinAccountResponseDto } from './bitcoin-account.dto';
import { BitcoinDescriptorRequestDto, BitcoinDescriptorResponseDto } from './bitcoin-descriptor.dto';
import { ChainService } from './chain/chain.service';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BitcoinFeesResponseDto } from './bitcoin-fees.dto';
import { BITCOIN_NETWORKS } from './bitcoin-network';
import { BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from './bitcoin-prepare.dto';
import { BitcoinSubmitRequestDto, BitcoinSubmitResponseDto } from './bitcoin-submit.dto';
import { BitcoinService } from './bitcoin.service';
import { PrepareLimiter } from './prepare-limiter';

// The `blockchain` path parameter of every route. `@ApiParam` is a method decorator in this @nestjs/swagger version,
// so each route carries it.
const BlockchainParam = () =>
  ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description: 'An Esplora blockchain id that is configured in this environment; others answer 404.',
  });

// Guard order: BitcoinFamilyGuard (403 WalletFamilyDisabled while the bitcoin family is off), then SessionGuard,
// then the ValidationPipe, then the service.
@ApiTags('bitcoin')
@ApiBearerAuth()
@UseGuards(BitcoinFamilyGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinController {
  constructor(
    private readonly bitcoin: BitcoinService,
    private readonly chain: ChainService,
    private readonly prepares: PrepareLimiter,
  ) {}

  /** From the database: the given addresses, or without addresses the registered descriptors' addresses. */
  @Post('account')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinAccountResponseDto })
  account(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinAccountRequestDto,
  ) {
    return this.chain.account(request.walletAccountId as string, blockchain, dto);
  }

  /** From the database, with the time of the estimates. */
  @Get('fees')
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinFeesResponseDto })
  fees(@Param('blockchain') blockchain: string) {
    return this.chain.fees(blockchain);
  }

  /** Registers the wallet's public BIP-84 account descriptor once; the sync service derives and watches its addresses. */
  @Post('descriptor')
  @HttpCode(201)
  @BlockchainParam()
  @ApiCreatedResponse({ type: BitcoinDescriptorResponseDto })
  descriptor(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinDescriptorRequestDto,
  ) {
    return this.chain.registerDescriptor(request.walletAccountId as string, blockchain, dto.descriptor);
  }

  @Post('prepare')
  @HttpCode(201)
  @BlockchainParam()
  @ApiCreatedResponse({ type: BitcoinPrepareResponseDto })
  prepare(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinPrepareRequestDto,
  ) {
    // After the guards and the ValidationPipe, before any service check: every such request uses the budget.
    this.prepares.take(request.walletAccountId as string);
    return this.bitcoin.prepare(request.walletAccountId, blockchain, dto);
  }

  @Post('submit')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinSubmitResponseDto })
  submit(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinSubmitRequestDto,
  ) {
    return this.bitcoin.submit(request.walletAccountId, blockchain, dto);
  }
}
