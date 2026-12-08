import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { DfxHistoryEntryDetailDto, DfxHistoryPageDto, DfxLinkDto, DfxLinkRequestDto } from './dfx-history.dto';
import { DfxHistoryLimiter } from './dfx-history-limiter';
import { DfxHistoryService } from './dfx-history.service';

function budget(
  limiter: DfxHistoryLimiter,
  kind: 'read' | 'write',
  request: AuthenticatedRequest,
  response: Response,
): string {
  const walletAccountId = request.walletAccountId as string;
  const retryAfter = limiter.take(kind, walletAccountId);
  if (retryAfter !== undefined) {
    response.setHeader('Retry-After', String(retryAfter));
    throw walletError(429, 'DfxHistoryRateLimited');
  }
  return walletAccountId;
}

/**
 * `/v1/wallet/dfx-link` (feature `dfxHistory`). Order: the feature switch, SessionGuard, the ValidationPipe, the
 * per-account budget, then the service, which reads and writes only this service's database. The unlink is a POST
 * route, because CORS allows no DELETE (src/config/cors.ts).
 */
@ApiTags('dfx-history')
@ApiBearerAuth()
@RequireWalletFeature('dfxHistory')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/dfx-link')
export class DfxLinkController {
  constructor(
    private readonly history: DfxHistoryService,
    private readonly limiter: DfxHistoryLimiter,
  ) {}

  @Get()
  @ApiOkResponse({ type: DfxLinkDto })
  get(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    return this.history.link(budget(this.limiter, 'read', request, response));
  }

  @Put()
  @ApiOkResponse({ type: DfxLinkDto })
  save(
    @Req() request: AuthenticatedRequest,
    @Body() dto: DfxLinkRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.history.saveLink(budget(this.limiter, 'write', request, response), dto.credential);
  }

  @Post('delete')
  @HttpCode(204)
  @ApiNoContentResponse()
  async remove(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response): Promise<void> {
    await this.history.unlink(budget(this.limiter, 'write', request, response));
  }
}

/** `/v1/wallet/history` (feature `dfxHistory`): the merged history, as the sync service stored it. */
@ApiTags('dfx-history')
@ApiBearerAuth()
@RequireWalletFeature('dfxHistory')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/history')
export class DfxHistoryController {
  constructor(
    private readonly history: DfxHistoryService,
    private readonly limiter: DfxHistoryLimiter,
  ) {}

  @Get()
  @ApiOkResponse({ type: DfxHistoryPageDto })
  page(
    @Req() request: AuthenticatedRequest,
    @Query('limit') limit: unknown,
    @Query('cursor') cursor: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.history.page(budget(this.limiter, 'read', request, response), limit, cursor);
  }

  @Get(':id')
  @ApiOkResponse({ type: DfxHistoryEntryDetailDto })
  entry(@Req() request: AuthenticatedRequest, @Param('id') id: string, @Res({ passthrough: true }) response: Response) {
    return this.history.entry(budget(this.limiter, 'read', request, response), id);
  }
}
