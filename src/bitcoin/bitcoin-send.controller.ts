import { Body, Controller, HttpCode, HttpException, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BITCOIN_NETWORKS } from './bitcoin-network';
import { BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from './bitcoin-prepare.dto';
import { BitcoinSendService, RETRY_LATER_CODES, SYNC_RETRY_AFTER_SECONDS, SubmitResult } from './bitcoin-send.service';
import { BitcoinSubmitRequestDto, BitcoinSubmitResponseDto } from './bitcoin-submit.dto';
import { PrepareLimiter } from './prepare-limiter';
import { SubmitLimiter } from './submit-limiter';

const BlockchainParam = () =>
  ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description: 'A Bitcoin blockchain id; `BitcoinRegtest` not on prd. Others answer 404 `EsploraNotConfigured`.',
  });

/**
 * Adds `Retry-After` to the answers that wait for the sync service or for the spend lock, then lets the exception
 * filter answer.
 */
function retryLater(response: Response, error: unknown): never {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string };
    if (typeof body === 'object' && RETRY_LATER_CODES.has(body.code as string)) {
      response.setHeader('Retry-After', String(SYNC_RETRY_AFTER_SECONDS));
    }
  }
  throw error;
}

// Sending through the database (docs/sync-migration-plan.md, step 6). Guard order as BitcoinController:
// BitcoinFamilyGuard, SessionGuard, the ValidationPipe, then the service.
@ApiTags('bitcoin')
@ApiBearerAuth()
@UseGuards(BitcoinFamilyGuard, SessionGuard)
@Controller('wallet/bitcoin/:blockchain')
export class BitcoinSendController {
  constructor(
    private readonly send: BitcoinSendService,
    private readonly prepares: PrepareLimiter,
    private readonly submits: SubmitLimiter,
  ) {}

  @Post('prepare')
  @HttpCode(201)
  @BlockchainParam()
  @ApiCreatedResponse({ type: BitcoinPrepareResponseDto })
  async prepare(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinPrepareRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BitcoinPrepareResponseDto> {
    // After the guards and the ValidationPipe, before any service check: every such request uses the budget.
    this.prepares.take(request.walletAccountId as string);
    try {
      return await this.send.prepare(request.walletAccountId, blockchain, dto);
    } catch (error) {
      retryLater(response, error);
    }
  }

  @Post('submit')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinSubmitResponseDto, description: 'Broadcast (or already confirmed).' })
  @ApiAcceptedResponse({ type: BitcoinSubmitResponseDto, description: 'Queued; the sync service keeps trying.' })
  async submit(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: BitcoinSubmitRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BitcoinSubmitResponseDto> {
    // As for prepare: after the guards and the ValidationPipe, before any service check.
    this.submits.take(request.walletAccountId as string);
    let result: SubmitResult;
    try {
      result = await this.send.submit(request.walletAccountId, blockchain, dto);
    } catch (error) {
      retryLater(response, error);
    }
    response.status(result.httpStatus);
    return result.body;
  }
}
