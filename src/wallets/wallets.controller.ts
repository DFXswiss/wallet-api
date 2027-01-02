import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { ImportedSeedSlotDto, ImportedSeedSlotRequestDto } from '../encrypted-secret/imported-seed.dto';
import { PlaintextSecretGuard } from './plaintext-secret.guard';
import { WalletsNetworkGuard } from './wallets-network.guard';
import {
  AddressWalletRequestDto,
  DescriptorWalletRequestDto,
  DeviceChallengeDto,
  DeviceProofRequestDto,
  PrivateKeyWalletRequestDto,
  WalletDto,
  WalletListDto,
  WalletNameRequestDto,
  XpubCandidatesDto,
  XpubCandidatesRequestDto,
  XpubWalletRequestDto,
} from './wallets.dto';
import { WalletsLimiter } from './wallets-limiter';
import { WALLET_KINDS, WalletsService } from './wallets.service';

/**
 * `/v1/wallet/wallets` (README, "Wallets"). Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while
 * `walletManagement` is off, for `POST :id/name` also while `walletNames` is off, and for the `device` routes also while
 * `hardwareWallets` is off), SessionGuard,
 * PlaintextSecretGuard (400 `PlaintextSecretRefused`), WalletsNetworkGuard (403 `WalletNetworkDisabled` for a named
 * Bitcoin network whose switch is off), the ValidationPipe (JSON types only), the per-account budget, then the service,
 * which reads and writes only this service's database.
 * Deletes are POST routes, because CORS allows no DELETE (src/config/cors.ts).
 */
@ApiTags('wallets')
@ApiBearerAuth()
@RequireWalletFeature('walletManagement')
@UseGuards(WalletFeatureGuard, SessionGuard, PlaintextSecretGuard, WalletsNetworkGuard)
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
  @ApiQuery({ name: 'kind', required: false, enum: WALLET_KINDS, description: 'Only the wallets of this kind.' })
  @ApiQuery({
    name: 'blockchain',
    required: false,
    type: String,
    description: 'Only the wallets whose blockchains hold this one (a Bitcoin network of this environment).',
  })
  @ApiOkResponse({ type: WalletListDto })
  list(
    @Req() request: AuthenticatedRequest,
    @Query('kind') kind: unknown,
    @Query('blockchain') blockchain: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.list(this.budget('read', request, response), { kind, blockchain });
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

  /** 201 with the new wallet; 200 with the account's existing `xpub` wallet of the same key and descriptor. */
  @Post('xpub')
  @HttpCode(201)
  @ApiCreatedResponse({ type: WalletDto, description: 'The new xpub wallet.' })
  @ApiOkResponse({
    type: WalletDto,
    description: 'The xpub wallet of this account with the same key and descriptor, which exists already.',
  })
  async createXpubWallet(
    @Req() request: AuthenticatedRequest,
    @Body() dto: XpubWalletRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { wallet, created } = await this.wallets.createXpubWallet(this.budget('write', request, response), dto);
    if (!created) {
      response.status(200);
    }
    return wallet;
  }

  /**
   * The script types of an extended public key with the state of their first addresses. Every call takes one read of
   * the budget before the service runs (the list does the same; every other route takes a write); the service takes a
   * write on top only when the call adds requests of addresses for the account, so the polling while `complete` is
   * false keeps the wallet writes.
   */
  @Post('xpub/candidates')
  @HttpCode(200)
  @ApiOkResponse({ type: XpubCandidatesDto })
  xpubCandidates(
    @Req() request: AuthenticatedRequest,
    @Body() dto: XpubCandidatesRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const walletAccountId = this.budget('read', request, response);
    return this.wallets.xpubCandidates(walletAccountId, dto, () => {
      this.budget('write', request, response);
    });
  }

  /** As `POST xpub`: 201 with the new wallet; 200 with the account's existing `xpub` wallet of the same descriptor. */
  @Post('descriptor')
  @HttpCode(201)
  @ApiCreatedResponse({ type: WalletDto, description: 'The new xpub wallet.' })
  @ApiOkResponse({
    type: WalletDto,
    description: 'The xpub wallet of this account with the same key and descriptor, which exists already.',
  })
  async createDescriptorWallet(
    @Req() request: AuthenticatedRequest,
    @Body() dto: DescriptorWalletRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const { wallet, created } = await this.wallets.createDescriptorWallet(this.budget('write', request, response), dto);
    if (!created) {
      response.status(200);
    }
    return wallet;
  }

  @Post('private-key')
  @HttpCode(201)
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

  /** Feature `walletNames` as well: 403 `WalletFeatureDisabled` while either feature is off. */
  @Post(':id/name')
  @RequireWalletFeature('walletNames')
  @HttpCode(200)
  @ApiOkResponse({ type: WalletDto, description: 'The watch-only wallet with its new name.' })
  rename(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: WalletNameRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.rename(this.budget('write', request, response), id, dto);
  }

  /** Feature `hardwareWallets` as well: 403 `WalletFeatureDisabled` while either feature is off. */
  @Post(':id/device/challenge')
  @RequireWalletFeature('hardwareWallets')
  @HttpCode(200)
  @ApiOkResponse({ type: DeviceChallengeDto })
  deviceChallenge(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.deviceChallenge(this.budget('write', request, response), id);
  }

  /** Feature `hardwareWallets` as well: 403 `WalletFeatureDisabled` while either feature is off. */
  @Post(':id/device')
  @RequireWalletFeature('hardwareWallets')
  @HttpCode(200)
  @ApiOkResponse({ type: WalletDto, description: 'The xpub wallet, bound to this wallet account.' })
  bindDevice(
    @Req() request: AuthenticatedRequest,
    @Param('id') id: string,
    @Body() dto: DeviceProofRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.wallets.bindDevice(this.budget('write', request, response), id, dto);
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
