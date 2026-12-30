import { Body, Controller, HttpCode, HttpException, Optional, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../../config/wallet-feature.guard';
import { HistoryIds } from '../../dfx-history/history-ids';
import { AccountLimiter } from '../account-limiter';
import { BitcoinFamilyGuard } from '../bitcoin-family.guard';
import { BITCOIN_NETWORKS } from '../bitcoin-network';
import { withSubmitHistoryId } from '../bitcoin-send.controller';
import { RETRY_LATER_CODES, SYNC_RETRY_AFTER_SECONDS, SubmitResult } from '../bitcoin-send.service';
import { BitcoinSubmitResponseDto } from '../bitcoin-submit.dto';
import { PrepareLimiter } from '../prepare-limiter';
import {
  UltraAccountRequestDto,
  UltraAccountResponseDto,
  UltraCombineRequestDto,
  UltraCombineResponseDto,
  UltraDescriptorChallengeDto,
  UltraDescriptorChallengeRequestDto,
  UltraDescriptorDeleteRequestDto,
  UltraDescriptorRequestDto,
  UltraDescriptorResponseDto,
  UltraPrepareRequestDto,
  UltraPrepareResponseDto,
  UltraSubmitRequestDto,
} from './ultra.dto';
import { UltraService } from './ultra.service';
import { UltraSignatureLimiter } from './ultra-signature-limiter';

const BlockchainParam = () =>
  ApiParam({
    name: 'blockchain',
    enum: Object.keys(BITCOIN_NETWORKS),
    description:
      'A Bitcoin blockchain id of the environment: `Bitcoin` or `BitcoinMutinynet`; `BitcoinTestnet4` and `BitcoinRegtest` ' +
      'only on loc. Others answer 404 `EsploraNotConfigured`.',
  });

/** Adds `Retry-After` to the answers that wait for the sync service or the spend lock, then rethrows. */
function retryLater(response: Response, error: unknown): never {
  if (error instanceof HttpException) {
    const body = error.getResponse() as { code?: string };
    if (typeof body === 'object' && RETRY_LATER_CODES.has(body.code as string)) {
      response.setHeader('Retry-After', String(SYNC_RETRY_AFTER_SECONDS));
    }
  }
  throw error;
}

// The key sets (README, "DFX Ultra"): 2-of-3 multisig wallets of own keys. Guard order: BitcoinFamilyGuard (403
// WalletFamilyDisabled while the bitcoin family is off), WalletFeatureGuard (403 WalletFeatureDisabled while the
// `ultra` feature is off), SessionGuard, the ValidationPipe, then the service. Every route answers from the database of
// wallet-api only.
@ApiTags('ultra')
@ApiBearerAuth()
@RequireWalletFeature('ultra')
@UseGuards(BitcoinFamilyGuard, WalletFeatureGuard, SessionGuard)
@Controller('wallet/ultra/:blockchain')
export class UltraController {
  constructor(
    private readonly ultra: UltraService,
    private readonly accounts: AccountLimiter,
    private readonly prepares: PrepareLimiter,
    private readonly signatures: UltraSignatureLimiter,
    // Provided by HistoryIdModule; without it (a test module) the answers carry no `historyId`.
    @Optional() private readonly historyIds?: HistoryIds,
  ) {}

  /** The challenge each key of a key set signs to bind it to this wallet account. */
  @Post('descriptor/challenge')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: UltraDescriptorChallengeDto })
  challenge(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraDescriptorChallengeRequestDto,
  ): Promise<UltraDescriptorChallengeDto> {
    return this.ultra.challenge(request.walletAccountId as string, blockchain, dto.descriptor);
  }

  /** Removes a key set with its binding and its addresses. */
  @Post('descriptor/delete')
  @HttpCode(204)
  @BlockchainParam()
  @ApiNoContentResponse()
  async remove(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraDescriptorDeleteRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    this.signatures.take(request.walletAccountId as string);
    try {
      await this.ultra.removeDescriptor(request.walletAccountId as string, blockchain, dto.id);
    } catch (error) {
      retryLater(response, error);
    }
  }

  /** Registers the public descriptor of a key set; the sync service derives and watches its addresses. */
  @Post('descriptor')
  @HttpCode(201)
  @BlockchainParam()
  @ApiCreatedResponse({ type: UltraDescriptorResponseDto })
  async descriptor(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraDescriptorRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UltraDescriptorResponseDto> {
    if (dto.proofs) {
      this.signatures.take(request.walletAccountId as string);
    }
    try {
      return await this.ultra.registerDescriptor(request.walletAccountId as string, blockchain, dto);
    } catch (error) {
      retryLater(response, error);
    }
  }

  @Post('account')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: UltraAccountResponseDto })
  async account(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraAccountRequestDto,
  ): Promise<UltraAccountResponseDto> {
    const walletAccountId = request.walletAccountId as string;
    this.accounts.take(walletAccountId);
    const answer = await this.ultra.account(walletAccountId, blockchain, dto);
    if (!this.historyIds?.enabled) {
      return answer;
    }
    // Feature `opaqueHistoryIds`: every row and payment of every wallet names its entry of the history by `historyId`.
    const historyIds = this.historyIds;
    const [unresolved, ...groups] = await historyIds.withChainIds<{ txid: string }>(walletAccountId, blockchain, [
      answer.unresolvedPayment ? [answer.unresolvedPayment] : [],
      ...answer.wallets.flatMap((wallet) => [wallet.history, wallet.outgoing]),
    ]);
    return {
      ...answer,
      wallets: answer.wallets.map((wallet, index) => ({
        ...wallet,
        history: groups[2 * index] as typeof wallet.history,
        outgoing: groups[2 * index + 1] as typeof wallet.outgoing,
      })),
      unresolvedPayment: (unresolved[0] as UltraAccountResponseDto['unresolvedPayment'] | undefined) ?? null,
    };
  }

  @Post('prepare')
  @HttpCode(201)
  @BlockchainParam()
  @ApiCreatedResponse({ type: UltraPrepareResponseDto })
  async prepare(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraPrepareRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UltraPrepareResponseDto> {
    this.prepares.take(request.walletAccountId as string);
    try {
      return await this.ultra.prepare(request.walletAccountId as string, blockchain, dto);
    } catch (error) {
      retryLater(response, error);
    }
  }

  @Post('combine')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: UltraCombineResponseDto })
  combine(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraCombineRequestDto,
  ): Promise<UltraCombineResponseDto> {
    this.signatures.take(request.walletAccountId as string);
    return this.ultra.combine(request.walletAccountId as string, blockchain, dto);
  }

  @Post('submit')
  @HttpCode(200)
  @BlockchainParam()
  @ApiOkResponse({ type: BitcoinSubmitResponseDto, description: 'Broadcast (or already confirmed).' })
  @ApiAcceptedResponse({ type: BitcoinSubmitResponseDto, description: 'Queued; the sync service keeps trying.' })
  async submit(
    @Req() request: AuthenticatedRequest,
    @Param('blockchain') blockchain: string,
    @Body() dto: UltraSubmitRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BitcoinSubmitResponseDto> {
    this.signatures.take(request.walletAccountId as string);
    let result: SubmitResult;
    try {
      result = await this.ultra.submit(request.walletAccountId as string, blockchain, dto, request.walletSessionKey);
    } catch (error) {
      retryLater(response, error);
    }
    response.status(result.httpStatus);
    return withSubmitHistoryId(this.historyIds, request.walletAccountId as string, blockchain, result.body);
  }
}
