import {
  Body,
  CanActivate,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiConflictResponse,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiGoneResponse,
  ApiOkResponse,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { retryLater, withSubmitHistoryId } from '../bitcoin/bitcoin-send.controller';
import { BitcoinSubmitRequestDto, BitcoinSubmitResponseDto } from '../bitcoin/bitcoin-submit.dto';
import { PrepareLimiter } from '../bitcoin/prepare-limiter';
import { SubmitLimiter } from '../bitcoin/submit-limiter';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WalletNetworks } from '../config/wallet-networks';
import { HistoryIds } from '../dfx-history/history-ids';
import { openCryptoPayBitcoin, openCryptoPayMethods } from './open-crypto-pay';
import {
  CreateOpenCryptoPayDto,
  OpenCryptoPayPaymentDto,
  OpenCryptoPayPrepareRequestDto,
  OpenCryptoPayPrepareResponseDto,
  OpenCryptoPayQueryDto,
  OpenCryptoPayRecoverPrepareResponseDto,
  OpenCryptoPayRecoverRequestDto,
  OpenCryptoPaySubmitResponseDto,
  SelectOpenCryptoPayMethodDto,
} from './open-crypto-pay.dto';
import { OpenCryptoPayService } from './open-crypto-pay.service';

/** Payments opened, renewed or given a way of paying per wallet account and minute, in each running instance. */
export const OPEN_CRYPTO_PAY_REQUESTS_PER_WINDOW = 20;
export const OPEN_CRYPTO_PAY_WINDOW_MS = 60 * 1000;
export const OPEN_CRYPTO_PAY_LIMITER_MAX_ACCOUNTS = 100_000;

/** The per-account budget of the routes that make the sync service ask the provider. */
@Injectable()
export class OpenCryptoPayLimiter {
  readonly limiter = new SlidingWindowLimiter(
    OPEN_CRYPTO_PAY_REQUESTS_PER_WINDOW,
    OPEN_CRYPTO_PAY_WINDOW_MS,
    OPEN_CRYPTO_PAY_LIMITER_MAX_ACCOUNTS,
  );

  /** Throws 429 `OpenCryptoPayRateLimited` once the account used its budget of the current window. */
  take(walletAccountId: string): void {
    if (!this.limiter.take(walletAccountId)) {
      throw walletError(429, 'OpenCryptoPayRateLimited');
    }
  }
}

/**
 * Refuses the routes before the session is checked while nothing can pay a link: 403 `WalletFamilyDisabled` while both
 * families are off, 403 `WalletNetworkDisabled` while both networks are switched off.
 */
@Injectable()
export class OpenCryptoPayNetworksGuard implements CanActivate {
  constructor(private readonly networks: WalletNetworks) {}

  canActivate(): true {
    const bitcoin = openCryptoPayBitcoin((network) => this.networks.isEffective(network));
    this.networks.assertServed(openCryptoPayMethods(bitcoin).map(({ network }) => network));
    return true;
  }
}

/**
 * OpenCryptoPay (README.md, "OpenCryptoPay"). Guard order: the feature and the networks (403), the session (401), the
 * body (400), the budget (429). The Bitcoin routes below `payments/:id` share the budgets of the Bitcoin routes.
 */
@ApiTags('open-crypto-pay')
@ApiBearerAuth()
@ApiForbiddenResponse({
  type: WalletErrorResponseDto,
  description:
    'WalletFeatureDisabled while openCryptoPay is off, WalletFamilyDisabled while spark and bitcoin are off, ' +
    'WalletNetworkDisabled while Lightning and Bitcoin are off.',
})
@RequireWalletFeature('openCryptoPay')
@UseGuards(WalletFeatureGuard, OpenCryptoPayNetworksGuard, SessionGuard)
@Controller('wallet/open-crypto-pay/payments')
export class OpenCryptoPayController {
  constructor(
    private readonly payments: OpenCryptoPayService,
    private readonly limiter: OpenCryptoPayLimiter,
    private readonly prepares: PrepareLimiter,
    private readonly submits: SubmitLimiter,
    // Provided by HistoryIdModule; without it (a test module) the answers carry no `historyId`.
    @Optional() private readonly historyIds?: HistoryIds,
  ) {}

  @Post()
  @ApiCreatedResponse({ type: OpenCryptoPayPaymentDto })
  create(@Req() request: AuthenticatedRequest, @Body() dto: CreateOpenCryptoPayDto) {
    this.limiter.take(request.walletAccountId as string);
    return this.payments.create(request.walletAccountId as string, dto.input);
  }

  @Get(':id')
  @ApiOkResponse({ type: OpenCryptoPayPaymentDto })
  payment(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: OpenCryptoPayQueryDto,
  ) {
    const signal = { aborted: false };
    // `close` also follows a normal answer; only a close before the answer was written means the client has gone.
    response.on('close', () => {
      if (!response.writableFinished) {
        signal.aborted = true;
      }
    });
    const waitSeconds = query.waitSeconds === undefined ? 0 : Number(query.waitSeconds);
    return this.payments.payment(request.walletAccountId as string, id, waitSeconds, signal);
  }

  /** No body: a new payment of the same link with a fresh quote. */
  @Post(':id/renew')
  @ApiCreatedResponse({ type: OpenCryptoPayPaymentDto })
  @ApiConflictResponse({ type: WalletErrorResponseDto, description: 'OpenCryptoPayUnresolved.' })
  renew(@Req() request: AuthenticatedRequest, @Param('id', ParseUUIDPipe) id: string) {
    this.limiter.take(request.walletAccountId as string);
    return this.payments.renew(request.walletAccountId as string, id);
  }

  @Post(':id/select')
  @HttpCode(200)
  @ApiOkResponse({ type: OpenCryptoPayPaymentDto })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description: 'OpenCryptoPayMethodUnavailable, OpenCryptoPayNotReady, OpenCryptoPayUnresolved.',
  })
  @ApiGoneResponse({ type: WalletErrorResponseDto, description: 'OpenCryptoPayExpired.' })
  select(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SelectOpenCryptoPayMethodDto,
  ) {
    this.limiter.take(request.walletAccountId as string);
    return this.payments.select(request.walletAccountId as string, id, dto.methodId);
  }

  @Post(':id/prepare')
  @ApiCreatedResponse({ type: OpenCryptoPayPrepareResponseDto })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description: 'OpenCryptoPayNotReady, OpenCryptoPayUnresolved, and the codes of the Bitcoin prepare.',
  })
  @ApiGoneResponse({ type: WalletErrorResponseDto, description: 'OpenCryptoPayExpired.' })
  prepare(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OpenCryptoPayPrepareRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OpenCryptoPayPrepareResponseDto> {
    this.prepares.take(request.walletAccountId as string);
    return this.payments
      .prepare(request.walletAccountId as string, id, dto)
      .catch((error: unknown) => retryLater(response, error));
  }

  @Post(':id/submit')
  @HttpCode(202)
  @ApiAcceptedResponse({ type: OpenCryptoPaySubmitResponseDto })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description: 'OpenCryptoPayNotReady, OpenCryptoPayUnresolved, and the codes of the Bitcoin submit.',
  })
  @ApiGoneResponse({ type: WalletErrorResponseDto, description: 'OpenCryptoPayExpired, PrepareExpired.' })
  submit(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BitcoinSubmitRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OpenCryptoPaySubmitResponseDto> {
    const accountId = request.walletAccountId as string;
    this.submits.take(accountId);
    return this.submitted(response, accountId, this.payments.submit(accountId, id, dto, request.walletSessionKey));
  }

  @Post(':id/recover/prepare')
  @ApiCreatedResponse({ type: OpenCryptoPayRecoverPrepareResponseDto })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description:
      'OpenCryptoPayNotRecoverable (also while another transaction takes the coins back, unless the node refuses that one ' +
      'only for its fee and no mempool or block has it: the new one must outbid it), and the codes of the Bitcoin prepare.',
  })
  @ApiUnprocessableEntityResponse({
    type: WalletErrorResponseDto,
    description:
      'CancelNotAffordable; FeeRateOutOfRange with `min` and `max`, also for a rate that does not outbid such a ' +
      'transaction: `min` is then the lowest rate that does.',
  })
  prepareRecovery(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: OpenCryptoPayRecoverRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OpenCryptoPayRecoverPrepareResponseDto> {
    this.prepares.take(request.walletAccountId as string);
    return this.payments
      .prepareRecovery(request.walletAccountId as string, id, dto)
      .catch((error: unknown) => retryLater(response, error));
  }

  @Post(':id/recover/submit')
  @HttpCode(202)
  @ApiAcceptedResponse({ type: OpenCryptoPaySubmitResponseDto })
  @ApiConflictResponse({
    type: WalletErrorResponseDto,
    description: 'OpenCryptoPayNotRecoverable, and the codes of the Bitcoin submit.',
  })
  @ApiGoneResponse({ type: WalletErrorResponseDto, description: 'PrepareExpired.' })
  submitRecovery(
    @Req() request: AuthenticatedRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: BitcoinSubmitRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OpenCryptoPaySubmitResponseDto> {
    const accountId = request.walletAccountId as string;
    this.submits.take(accountId);
    return this.submitted(
      response,
      accountId,
      this.payments.submitRecovery(accountId, id, dto, request.walletSessionKey),
    );
  }

  /** The answer of a submit: always 202, as the outcome is the provider's or the chain's, with the history id. */
  private async submitted(
    response: Response,
    accountId: string,
    result: Promise<BitcoinSubmitResponseDto & { paymentId: string }>,
  ): Promise<OpenCryptoPaySubmitResponseDto> {
    const { paymentId, ...body } = await result.catch((error: unknown) => retryLater(response, error));
    const { bitcoinNetwork } = this.payments;
    return { ...(await withSubmitHistoryId(this.historyIds, accountId, bitcoinNetwork, body)), paymentId };
  }
}
