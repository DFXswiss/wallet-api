import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiParam,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { retryLater } from '../bitcoin/bitcoin-send.controller';
import { PrepareLimiter } from '../bitcoin/prepare-limiter';
import { SubmitLimiter } from '../bitcoin/submit-limiter';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import type { EvmPayment } from './evm-api.types';
import { EvmNetworkGuard } from './evm-network.guard';
import { EVM_NETWORK_IDS, EvmNetworkId } from './evm-networks';
import { EvmPaymentDto, EvmPrepareRequestDto, EvmSpeedUpRequestDto, EvmSubmitRequestDto } from './evm-payment.dto';
import { EvmPayments } from './evm-payments';

const Network = () => ApiParam({ name: 'network', enum: EVM_NETWORK_IDS });
const PrepareId = () => ApiParam({ name: 'prepareId', format: 'uuid', description: 'Of a payment of this account.' });
const error = (description: string) => ({ type: WalletErrorResponseDto, description });
const ESTIMATING = 'The payment, `estimating`; the live event `chain` tells when that has ended.';
const ENDED =
  '`PaymentNotBroadcast`, `PaymentBeingChecked`, `PaymentInBlock`, `CancellationInBlock`, `PaymentReverted`, ' +
  '`PaymentCancelled`';

// Sending on the EVM networks (docs/evm-foundation.md, section 10), from the database only: the sync service estimates
// and sends. Guard order as EvmController. The budgets of `prepare` and `submit` are those of the account, shared with
// Bitcoin; a speed-up and a cancellation are prepares too.
@ApiTags('evm')
@ApiBearerAuth()
@ApiForbiddenResponse(
  error('`WalletFamilyDisabled`, `WalletNetworkDisabled`; on submit `TransactionConfirmationRequired`'),
)
@UseGuards(EvmNetworkGuard, SessionGuard)
@Controller('wallet/evm/:network')
export class EvmPaymentController {
  constructor(
    private readonly payments: EvmPayments,
    private readonly prepares: PrepareLimiter,
    private readonly submits: SubmitLimiter,
  ) {}

  @Post('prepare')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @Network()
  @ApiAcceptedResponse({ type: EvmPaymentDto, description: ESTIMATING })
  @ApiBadRequestResponse(error('`BadRequest`, `AssetUnsupported`, `DestinationInvalid`, `AmountInvalid`'))
  @ApiConflictResponse(error('`PaymentUnresolved` (with `prepareId`), `AccountSyncPending`, `AddressNotRegistered`'))
  @ApiUnprocessableEntityResponse(
    error('`InsufficientFunds` (with `assetId`, `required`, `available`, `missing`), `DestinationIsOwnAddress`'),
  )
  @ApiTooManyRequestsResponse(error('`PrepareRateLimited`'))
  @ApiServiceUnavailableResponse(error('`ChainSyncStale`, `FeeEstimatesStale`, `SpendLockBusy`'))
  async prepare(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Body() dto: EvmPrepareRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EvmPayment> {
    this.prepares.take(request.walletAccountId as string);
    return this.payments
      .prepareTransfer(request.walletAccountId as string, network, dto)
      .catch((failure) => retryLater(response, failure));
  }

  @Get('payments/:prepareId')
  @Header('Cache-Control', 'no-store')
  @Network()
  @PrepareId()
  @ApiOkResponse({ type: EvmPaymentDto, description: 'Read on the live event `chain`, never in a loop.' })
  @ApiNotFoundResponse(error('`PrepareNotFound`, `EvmNetworkUnknown`'))
  @ApiServiceUnavailableResponse(error('`ChainSyncStale`: the estimate did not come within 30 seconds'))
  async payment(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EvmPayment> {
    return this.payments
      .payment(request.walletAccountId as string, network, prepareId)
      .catch((failure) => retryLater(response, failure));
  }

  @Post('prepare/:prepareId/cancel')
  @HttpCode(204)
  @Network()
  @PrepareId()
  @ApiNoContentResponse({ description: 'Released, also when it had expired.' })
  @ApiNotFoundResponse(error('`PrepareNotFound`, `EvmNetworkUnknown`'))
  @ApiConflictResponse(error('`PrepareAlreadySubmitted`'))
  @ApiServiceUnavailableResponse(error('`SpendLockBusy`'))
  async release(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.payments
      .release(request.walletAccountId as string, network, prepareId)
      .catch((failure) => retryLater(response, failure));
  }

  @Post('submit')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @Network()
  @ApiOkResponse({ type: EvmPaymentDto, description: 'The state of a payment that is sent or has ended.' })
  @ApiAcceptedResponse({ type: EvmPaymentDto, description: '`queued`; the sync service sends it.' })
  @ApiBadRequestResponse(error('`BadRequest`, `TransactionConfirmationInvalid`'))
  @ApiNotFoundResponse(error('`PrepareNotFound`, `EvmNetworkUnknown`'))
  @ApiConflictResponse(
    error(
      '`NonceTaken`: prepare again; `PaymentNotSubmitted`; `PaymentUnresolved` (with `prepareId`); ' +
        '`AccountSyncPending`: the balance has to be read first, submit again; for a speed-up or ' +
        'cancellation that is not possible anymore, or that expired or was refused while its payment got into a block, ' +
        'the code of `speedUp` or `cancel` in place of any other. `reason` `evmPaymentInProgress` with any code of a ' +
        'version that was not sent: its payment can still be mined, so it must not be paid again',
    ),
  )
  @ApiGoneResponse(error('`PrepareExpired`'))
  @ApiUnprocessableEntityResponse(
    error(
      '`TransactionMismatch`, `SignatureInvalid`; `InsufficientFunds`, `InsufficientFundsForFee` (each with `assetId`, ' +
        '`required`, `available`, `missing`): the balance fell after the estimate; `BroadcastRejected` (`reason` ' +
        '`evmBroadcastRejected`, `evmReplacementRejected` while the payment a speed-up or a cancellation was to replace ' +
        'is still on its way, or `evmPaymentInProgress` while the same transaction is, under another `prepareId`)',
    ),
  )
  @ApiTooManyRequestsResponse(error('`SubmitRateLimited`'))
  @ApiServiceUnavailableResponse(error('`SpendLockBusy`'))
  async submit(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Body() dto: EvmSubmitRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EvmPayment> {
    this.submits.take(request.walletAccountId as string);
    const { httpStatus, body } = await this.payments
      .submit(request.walletAccountId as string, network, dto, request.walletSessionKey)
      .catch((failure) => retryLater(response, failure));
    response.status(httpStatus);
    return body;
  }

  @Post('payments/:prepareId/speed-up')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @Network()
  @PrepareId()
  @ApiAcceptedResponse({ type: EvmPaymentDto, description: `A new version with a higher fee. ${ESTIMATING}` })
  @ApiBadRequestResponse(error('`BadRequest`'))
  @ApiNotFoundResponse(error('`PaymentNotFound`, `EvmNetworkUnknown`'))
  @ApiConflictResponse(
    error(`\`PaymentAlreadyConfirmed\`, \`SpeedUpNotPossible\`, \`CancelPending\`, ${ENDED}, \`AccountSyncPending\``),
  )
  @ApiTooManyRequestsResponse(error('`PrepareRateLimited`'))
  @ApiServiceUnavailableResponse(error('`ChainSyncStale`, `FeeEstimatesStale`, `SpendLockBusy`'))
  async speedUp(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Param('prepareId') prepareId: string,
    @Body() { fee }: EvmSpeedUpRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EvmPayment> {
    this.prepares.take(request.walletAccountId as string);
    return this.payments
      .replace(request.walletAccountId as string, network, prepareId, 'speedUp', fee)
      .catch((failure) => retryLater(response, failure));
  }

  @Post('payments/:prepareId/cancel')
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @Network()
  @PrepareId()
  @ApiAcceptedResponse({
    type: EvmPaymentDto,
    description: `A new version that pays nothing to the own address. ${ESTIMATING}`,
  })
  @ApiNotFoundResponse(error('`PaymentNotFound`, `EvmNetworkUnknown`'))
  @ApiConflictResponse(error(`\`PaymentConfirmed\`, \`PaymentNotCancellable\`, ${ENDED}, \`AccountSyncPending\``))
  @ApiTooManyRequestsResponse(error('`PrepareRateLimited`'))
  @ApiServiceUnavailableResponse(error('`ChainSyncStale`, `FeeEstimatesStale`, `SpendLockBusy`'))
  async cancel(
    @Req() request: AuthenticatedRequest,
    @Param('network') network: EvmNetworkId,
    @Param('prepareId') prepareId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<EvmPayment> {
    this.prepares.take(request.walletAccountId as string);
    return this.payments
      .replace(request.walletAccountId as string, network, prepareId, 'cancel', 'fast')
      .catch((failure) => retryLater(response, failure));
  }
}
