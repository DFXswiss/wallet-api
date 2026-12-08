import { Body, Controller, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { ImportedSeedSlotDto, ImportedSeedSlotRequestDto } from '../encrypted-secret/imported-seed.dto';
import { OpaqueBodyKeys, PlaintextSecretGuard } from './plaintext-secret.guard';
import {
  AddressWalletRequestDto,
  PrivateKeyWalletRequestDto,
  WalletDto,
  WalletListDto,
  XpubWalletRequestDto,
} from './wallets.dto';
import { WalletsLimiter } from './wallets-limiter';
import { WalletsService } from './wallets.service';

/**
 * `/v1/wallet/wallets` (README, "Wallets"). Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while
 * `walletManagement` is off), SessionGuard, PlaintextSecretGuard (400 `PlaintextSecretRefused`), the ValidationPipe (JSON
 * types only), the per-account budget, then the service, which reads and writes only this service's database.
 * Deletes are POST routes, because CORS allows no DELETE (src/config/cors.ts).
 */
@ApiTags('wallets')
@ApiBearerAuth()
@RequireWalletFeature('walletManagement')
@UseGuards(WalletFeatureGuard, SessionGuard, PlaintextSecretGuard)
@Controller('wallet/wallets')
export class WalletsController {
  constructor(
    private readonly wallets: WalletsService,
    private readonly limiter: WalletsLimiter,
  ) {}

  private budget(kind: 'read' | 'write', request: AuthenticatedRequest, response: Response): string {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(kind, walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'WalletsRateLimited');
    }
    return walletAccountId;
  }

  @Get()
  @ApiOkResponse({ type: WalletListDto })
  list(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    return this.wallets.list(this.budget('read', request, response));
  }

  @Post('addresses')
  @HttpCode(201)
  @ApiCreatedResponse({ type: WalletDto })
  createAddressWallet(
    @Req() request: AuthenticatedRequest,
    @Body() dto: AddressWalletRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.createAddressWallet(this.budget('write', request, response), dto);
  }

  @Post('xpub')
  @HttpCode(201)
  @ApiCreatedResponse({ type: WalletDto })
  createXpubWallet(
    @Req() request: AuthenticatedRequest,
    @Body() dto: XpubWalletRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.createXpubWallet(this.budget('write', request, response), dto);
  }

  @Post('private-key')
  @HttpCode(201)
  @OpaqueBodyKeys('payload', 'slots')
  @ApiCreatedResponse({ type: WalletDto })
  createPrivateKeyWallet(
    @Req() request: AuthenticatedRequest,
    @Body() dto: PrivateKeyWalletRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.createPrivateKeyWallet(this.budget('write', request, response), dto);
  }

  @Post(':id/slots')
  @HttpCode(201)
  @OpaqueBodyKeys('credentialId', 'nonce', 'wrappedKey', 'kdf')
  @ApiCreatedResponse({ type: ImportedSeedSlotDto })
  addSlot(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: ImportedSeedSlotRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.addSlot(this.budget('write', request, response), id, dto);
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
    await this.wallets.removeSlot(this.budget('write', request, response), id, slotId);
  }

  @Post(':id/delete')
  @HttpCode(204)
  @ApiNoContentResponse()
  async remove(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.wallets.remove(this.budget('write', request, response), id);
  }
}
