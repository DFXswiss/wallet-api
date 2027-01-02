import { Body, Controller, Header, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ClientKeyService } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { retryWhenBusy } from '../passkey/passkey.controller';
import { DfxProofChallengeDto, DfxProofChallengeRequestDto, DfxProofDto, DfxProofRequestDto } from './dfx-proof.dto';
import { DfxProofLimiter } from './dfx-proof.limiter';
import { DfxProofService } from './dfx-proof.service';

/**
 * `POST /v1/wallet/dfx-proof/challenge` and `POST /v1/wallet/dfx-proof` (README.md, "DFX sign-in statement"). Order:
 * SessionGuard, the ValidationPipe, the per-account budget, then the service, which uses only this service's database.
 */
@ApiTags('dfx-proof')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('wallet/dfx-proof')
export class DfxProofController {
  constructor(
    private readonly proofs: DfxProofService,
    private readonly limiter: DfxProofLimiter,
    private readonly clients: ClientKeyService,
  ) {}

  @Post('challenge')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: DfxProofChallengeDto })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto, description: '`BadRequest`.' })
  @ApiNotFoundResponse({ type: WalletErrorResponseDto, description: '`DfxProofAddressUnknown`.' })
  @ApiTooManyRequestsResponse({
    type: WalletErrorResponseDto,
    description: '`DfxProofRateLimited`, with `Retry-After`; `ChallengeRateLimited`.',
  })
  @ApiServiceUnavailableResponse({
    type: WalletErrorResponseDto,
    description: '`DfxProofNotConfigured`; `ChallengeLockBusy`, with `Retry-After`.',
  })
  challenge(
    @Req() request: AuthenticatedRequest,
    @Body() dto: DfxProofChallengeRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DfxProofChallengeDto> {
    const walletAccountId = this.withinBudget(request, response);
    return retryWhenBusy(response, () =>
      this.proofs.challenge(
        walletAccountId,
        request.walletSessionKey as string,
        this.clients.keysOf(request),
        dto.address,
      ),
    );
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: DfxProofDto })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto, description: '`BadRequest`.' })
  @ApiForbiddenResponse({ type: WalletErrorResponseDto, description: '`DfxProofInvalid`.' })
  @ApiNotFoundResponse({ type: WalletErrorResponseDto, description: '`DfxProofAddressUnknown`.' })
  @ApiTooManyRequestsResponse({
    type: WalletErrorResponseDto,
    description: '`DfxProofRateLimited`, with `Retry-After`.',
  })
  @ApiServiceUnavailableResponse({ type: WalletErrorResponseDto, description: '`DfxProofNotConfigured`.' })
  issue(
    @Req() request: AuthenticatedRequest,
    @Body() dto: DfxProofRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DfxProofDto> {
    const walletAccountId = this.withinBudget(request, response);
    return this.proofs.issue(walletAccountId, request.walletSessionKey as string, dto);
  }

  /** The account of the session, whose budget this request counts toward. */
  private withinBudget(request: AuthenticatedRequest, response: Response): string {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'DfxProofRateLimited');
    }
    return walletAccountId;
  }
}
