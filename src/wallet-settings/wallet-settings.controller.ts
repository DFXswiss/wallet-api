import { Body, Controller, Get, Header, HttpCode, Post, Req, Res, UseGuards, ValidationPipe } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsOptional } from 'class-validator';
import { Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { WALLET_CURRENCIES } from '../migrations/1799170000000-WalletSettingsNames';
import { WALLET_NETWORK_MODES } from '../migrations/1799284000000-WalletExpertNetworkMode';
import { WalletSettings, WalletSettingsService } from './wallet-settings.service';
import { WalletSettingsLimiter } from './wallet-settings.limiter';

export class WalletSettingsDto implements WalletSettings {
  @ApiProperty({ enum: WALLET_CURRENCIES, description: 'The display currency of the wallet; CHF until it is changed.' })
  currency: WalletSettings['currency'];

  @ApiProperty({ description: 'Whether the wallet shows its expert functions; false until it is changed.' })
  expertMode: boolean;

  @ApiProperty({
    enum: WALLET_NETWORK_MODES,
    description:
      'The networks the wallet shows: mainnet, or testnet (only in the expert mode); mainnet until it is changed, and ' +
      'again whenever the expert mode is turned off.',
  })
  networkMode: WalletSettings['networkMode'];
}

// A change: any non-empty subset of the three fields. The decorators only name the fields: the pipe of the route
// refuses any other field (400 `BadRequest`), and the service checks the values (400 `SettingsEmpty`,
// `CurrencyInvalid`, `ExpertModeInvalid`, `NetworkModeInvalid`, `NetworkModeRequiresExpertMode`).
export class WalletSettingsRequestDto {
  @ApiPropertyOptional({ enum: WALLET_CURRENCIES, description: 'The new display currency: CHF, EUR, or USD.' })
  @IsOptional()
  currency?: unknown;

  @ApiPropertyOptional({
    type: Boolean,
    description: 'The new expert mode; false also puts the network mode back to mainnet unless networkMode is given.',
  })
  @IsOptional()
  expertMode?: unknown;

  @ApiPropertyOptional({
    enum: WALLET_NETWORK_MODES,
    description:
      'The new network mode: mainnet, or testnet while the account is (or with this change gets) in expert mode.',
  })
  @IsOptional()
  networkMode?: unknown;
}

/**
 * The pipe of a change. The service's global pipe (src/app-setup.ts) strips unknown fields without a word and does not
 * run for this parameter (its type is a plain object); this one refuses them (`forbidNonWhitelisted`) and hands the
 * body on unchanged.
 */
export const SETTINGS_CHANGE_PIPE = new ValidationPipe({
  expectedType: WalletSettingsRequestDto,
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: false,
});

/**
 * `/v1/wallet/settings` (feature `walletSettings`, README.md "Wallet settings"): the settings of the session's
 * account. Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while the feature is off), SessionGuard (401), the
 * pipe of the change (400 `BadRequest` for a field that is not a setting), the per-account budget (429
 * `WalletSettingsRateLimited`), then the service, which reads and writes only this service's database. The change is
 * a POST, as every change of this service; the answers are never cached.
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
  @ApiBody({ type: WalletSettingsRequestDto })
  @ApiOkResponse({ type: WalletSettingsDto, description: 'All settings of the account after the change.' })
  update(
    @Req() request: AuthenticatedRequest,
    @Body(SETTINGS_CHANGE_PIPE) body: Record<string, unknown>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WalletSettings> {
    return this.settings.update(this.budget('write', request, response), body);
  }
}
