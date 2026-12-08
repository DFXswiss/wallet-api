import { Body, Controller, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import {
  ImportedSeedListDto,
  ImportedSeedRequestDto,
  ImportedSeedResponseDto,
  ImportedSeedSlotDto,
  ImportedSeedSlotRequestDto,
} from './imported-seed.dto';
import { ImportedSeedLimiter } from './imported-seed-limiter';
import { ImportedSeedService } from './imported-seed.service';

/**
 * `/v1/wallet/imported-seeds` (M-03 part B). Order: SessionGuard, the ValidationPipe (JSON types only), the
 * per-account budget, then the service, which checks shape and sizes and reads and writes only this service's database.
 * Deletes are POST routes, because CORS allows no DELETE (src/config/cors.ts).
 */
@ApiTags('imported-seeds')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('wallet/imported-seeds')
export class ImportedSeedController {
  constructor(
    private readonly seeds: ImportedSeedService,
    private readonly limiter: ImportedSeedLimiter,
  ) {}

  private budget(kind: 'read' | 'write', request: AuthenticatedRequest, response: Response): string {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(kind, walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'ImportedSeedRateLimited');
    }
    return walletAccountId;
  }

  @Get()
  @ApiOkResponse({ type: ImportedSeedListDto })
  list(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    return this.seeds.list(this.budget('read', request, response));
  }

  @Post()
  @HttpCode(201)
  @ApiCreatedResponse({ type: ImportedSeedResponseDto })
  create(
    @Req() request: AuthenticatedRequest,
    @Body() dto: ImportedSeedRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.seeds.create(this.budget('write', request, response), dto);
  }

  @Post(':id/slots')
  @HttpCode(201)
  @ApiCreatedResponse({ type: ImportedSeedSlotDto })
  addSlot(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: ImportedSeedSlotRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.seeds.addSlot(this.budget('write', request, response), id, dto);
  }

  @Post(':id/delete')
  @HttpCode(204)
  @ApiNoContentResponse()
  async remove(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.seeds.remove(this.budget('write', request, response), id);
  }

  @Post(':id/slots/:slotId/delete')
  @HttpCode(204)
  @ApiNoContentResponse()
  async removeSlot(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Param('slotId') slotId: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.seeds.removeSlot(this.budget('write', request, response), id, slotId);
  }
}
