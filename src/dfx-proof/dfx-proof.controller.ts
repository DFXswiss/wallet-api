import { Body, Controller, Header, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { WalletErrorResponseDto } from '../common/wallet-error.dto';
import { DfxProofDto, DfxProofRequestDto } from './dfx-proof.dto';
import { DfxProofLimiter } from './dfx-proof.limiter';
import { DfxProofService } from './dfx-proof.service';

/**
 * `POST /v1/wallet/dfx-proof` (README.md, "DFX sign-in statement"). Order: SessionGuard, the ValidationPipe, the
 * per-account budget, then the service, which reads only this service's database.
 */
@ApiTags('dfx-proof')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('wallet/dfx-proof')
export class DfxProofController {
  constructor(
    private readonly proofs: DfxProofService,
    private readonly limiter: DfxProofLimiter,
  ) {}

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: DfxProofDto })
  @ApiBadRequestResponse({ type: WalletErrorResponseDto, description: '`BadRequest`.' })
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
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'DfxProofRateLimited');
    }
    return this.proofs.issue(walletAccountId, dto.address);
  }
}
