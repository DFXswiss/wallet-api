import { Body, Controller, HttpCode, HttpException, Optional, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { HistoryIds } from '../dfx-history/history-ids';
import { BitcoinFamilyGuard } from './bitcoin-family.guard';
import { BITCOIN_NETWORKS } from './bitcoin-network';
import { BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from './bitcoin-prepare.dto';
import { BitcoinSendService, SYNC_RETRY_AFTER_SECONDS, SubmitResult, isRetryLater } from './bitcoin-send.service';
import { BitcoinSubmitRequestDto, BitcoinSubmitResponseDto } from './bitcoin-submit.dto';
import { PrepareCheckLimiter } from './prepare-check-limiter';
import { PrepareLimiter } from './prepare-limiter';
import { SubmitLimiter } from './submit-limiter';

export const BlockchainParam = () =>
  ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description:
      'A Bitcoin blockchain id of the environment: `Bitcoin` or `BitcoinMutinynet`; `BitcoinTestnet4` and `BitcoinRegtest` ' +
      'only on loc. Others answer 404 `EsploraNotConfigured`.',
  });

/**
 * Adds `Retry-After` to the answers that wait for the sync service or for the spend lock, then lets the exception
 * filter answer.
 */
export function retryLater(response: Response, error: unknown): never {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string; retryable?: boolean };
    if (typeof body === 'object' && isRetryLater(body)) {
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
    private readonly checks: PrepareCheckLimiter,
    // Provided by HistoryIdModule; without it (a test module) the answers carry no `historyId`.
    @Optional() private readonly historyIds?: HistoryIds,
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

  @Post('prepare/:prepareId/cancel')
  @HttpCode(204)
  @BlockchainParam()
  @ApiParam({ name: 'prepareId', description: 'The `prepareId` of a prepared payment of this account.' })
  @ApiNoContentResponse({
    description:
      'Released (also when it had ended before): its coins are free for the next prepare. 404 `PrepareNotFound`, 409 ' +
      '`PrepareAlreadySubmitted` (submitted, or its transaction is out already: `submit` of its id answers it).',
  })
  async cancel(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    try {
      await this.send.cancel(request.walletAccountId, blockchain, prepareId);
    } catch (error) {
      retryLater(response, error);
    }
  }

  @Post('prepare/:prepareId/check')
  @HttpCode(204)
  @BlockchainParam()
  @ApiParam({
    name: 'prepareId',
    description:
      'A prepared payment of this account: a payment, a cancellation, a speed-up, a child or a DFX Ultra one.',
  })
  @ApiNoContentResponse({
    description:
      'The payment can be sent now; asked before the device signs. Nothing is queued or reserved, only a 410 ends the ' +
      'payment (every later request for it answers the same 410), and `submit` checks again. 404 `PrepareNotFound`; 409 `PrepareAlreadySubmitted` (submitted, or its transaction is out ' +
      'already: `submit` of its id answers it), `PaymentUnresolved` (with `prepareId`), `AccountSyncPending` (an address ' +
      'it spends from is not synced; the sync service is asked for it, so ask again) and `TooManyAddresses`, as ' +
      '`prepare` answers them, for a payment of OpenCryptoPay ' +
      '`OpenCryptoPayUnresolved` and `OpenCryptoPayNotRecoverable`; 410 ' +
      '`PrepareExpired` with `reason` (`released`, `superseded`, `inputsSpent`, `feeTooLow`; absent when no cause was ' +
      'recorded), never because time passed, but for a payment of OpenCryptoPay whose quote ended; for a cancellation, a speed-up or a child also the refusals of `submit`; ' +
      '429 `SubmitRateLimited` (30 checks per minute, a budget of its own); 503 `ChainSyncStale` (the chain data is ' +
      'not current; the payment stays prepared, ask again) and `SpendLockBusy` (a 410 could not be ' +
      'confirmed at once: it says nothing about the payment, `submit` decides).',
  })
  async check(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    this.checks.take(request.walletAccountId as string);
    try {
      await this.send.check(request.walletAccountId, blockchain, prepareId);
    } catch (error) {
      retryLater(response, error);
    }
  }

  @Post('submit')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinSubmitResponseDto, description: 'Broadcast (or already confirmed).' })
  @ApiAcceptedResponse({ type: BitcoinSubmitResponseDto, description: 'Queued; the sync service keeps trying.' })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description:
      'Among them 409 `PaymentUnresolved` (with `prepareId`), `AccountSyncPending` (an address the payment spends from ' +
      'is not synced; the payment stays prepared, submit it again), `PaymentCancelled`, and `PaymentSpedUp` with ' +
      '`replacedBy`, the txid of the speed-up of the payment that is in a block (feature `bitcoinSpeedUp`, in both ' +
      'positions of its switch); both also when the transaction was submitted through another prepared payment.',
  })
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
      result = await this.send.submit(request.walletAccountId, blockchain, dto, request.walletSessionKey);
    } catch (error) {
      retryLater(response, error);
    }
    response.status(result.httpStatus);
    return withSubmitHistoryId(this.historyIds, request.walletAccountId as string, blockchain, result.body);
  }
}

/**
 * The answer of a submit route with `historyId`, the opaque id of the payment's entry of the history, while the feature
 * `opaqueHistoryIds` is on (README.md, "History ids"); unchanged while it is off or without the ids (a test module).
 */
export async function withSubmitHistoryId(
  historyIds: HistoryIds | undefined,
  walletAccountId: string,
  blockchain: string,
  body: BitcoinSubmitResponseDto,
): Promise<BitcoinSubmitResponseDto> {
  if (!historyIds) {
    return body;
  }
  const [[answer]] = await historyIds.withChainIds(walletAccountId, blockchain, [[body]]);
  return answer;
}
