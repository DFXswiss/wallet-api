import { Body, Controller, Get, Header, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsString } from 'class-validator';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WALLET_CURRENCIES } from '../migrations/1799170000000-WalletSettingsNames';
import { WalletSettings, WalletSettingsService } from './wallet-settings.service';
import { WalletSettingsLimiter } from './wallet-settings.limiter';

export class WalletSettingsDto implements WalletSettings {
  @ApiProperty({ enum: WALLET_CURRENCIES, description: 'The display currency of the wallet; CHF until it is changed.' })
  currency: WalletSettings['currency'];
}

// The decorator checks only the JSON type and presence (400 `BadRequest`); the value is checked by the service (400
// `CurrencyInvalid`).
export class WalletSettingsRequestDto {
  @ApiProperty({ enum: WALLET_CURRENCIES, description: 'The new display currency: CHF, EUR, or USD.' })
  @IsString()
  currency: string;
}

/**
 * `/v1/wallet/settings` (feature `walletSettings`, README.md "Wallet settings"): the settings of the session's
 * account. Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while the feature is off), SessionGuard (401), the
 * ValidationPipe (JSON types only), the per-account budget (429 `WalletSettingsRateLimited`), then the service, which
 * reads and writes only this service's database. The change is a POST, as every change of this service; the answers
 * are never cached.
 */
@ApiTags('settings')
@ApiBearerAuth()
@RequireWalletFeature('walletSettings')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/settings')
export class WalletSettingsController {
  constructor(
    private readonly settings: WalletSettingsService,
    private readonly limiter: WalletSettingsLimiter,
  ) {}

  private budget(kind: 'read' | 'write', request: AuthenticatedRequest, response: Response): string {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(kind, walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'WalletSettingsRateLimited');
    }
    return walletAccountId;
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: WalletSettingsDto })
  get(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response): Promise<WalletSettings> {
    return this.settings.get(this.budget('read', request, response));
  }

  @Post()
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: WalletSettingsDto, description: 'The settings of the account after the change.' })
  update(
    @Req() request: AuthenticatedRequest,
    @Body() dto: WalletSettingsRequestDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WalletSettings> {
    return this.settings.update(this.budget('write', request, response), dto);
  }
}
