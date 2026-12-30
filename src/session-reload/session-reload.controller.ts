import { Controller, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiNoContentResponse, ApiOkResponse, ApiProperty, ApiTags } from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { ReloadSecretAnswer, SessionReloadService } from './session-reload.service';

class ReloadSecretDto implements ReloadSecretAnswer {
  @ApiProperty({
    description: 'The 32-byte reload secret of this session, base64url without padding; the same for the whole session',
    example: 'q3v1Zt8l0m9n2b4c6d8e0f1g3h5j7k9l1m3n5p7r9s0',
  })
  secret: string;
}

/**
 * The session routes of a page reload (README.md "Reload secret"). `POST /v1/wallet/session/reload-secret` belongs to
 * the feature `sessionReloadSecret`; `POST /v1/wallet/session/activity` belongs to no switch, because the idle limit of
 * the password seed counts its signals whatever the switch says (below).
 */
@ApiTags('session')
@ApiBearerAuth()
@Controller('wallet/session')
export class SessionReloadController {
  constructor(private readonly reload: SessionReloadService) {}

  /**
   * The secret of the session of the bearer token, only while that session is live (feature `sessionReloadSecret`).
   * The feature switch comes first (403 `WalletFeatureDisabled` while off, WalletFeatureGuard), then the session (401
   * `SessionRequired` without one, 401 `SessionInvalid` for one that is not live). POST, because the first call creates
   * the secret; the answer is never cached.
   */
  @Post('reload-secret')
  @RequireWalletFeature('sessionReloadSecret')
  @UseGuards(WalletFeatureGuard, SessionGuard)
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: ReloadSecretDto })
  async secret(@Req() request: AuthenticatedRequest): Promise<ReloadSecretAnswer> {
    const token = readBearerToken(request);
    /* istanbul ignore next -- SessionGuard has refused a request without a bearer token */
    if (!token) {
      throw walletError(401, 'SessionRequired');
    }
    return this.reload.secret(token);
  }

  /**
   * `POST /v1/wallet/session/activity` (SEC-260, README.md "What counts as use"): the app's signal that its user was
   * active (the sign-in that opened the wallet, then pointer, key, wheel or touch on a visible page); the app sends it at
   * most every 30 s, and the service writes the use at most once a minute (`WALLET_SESSION_TOUCH_SECONDS`). It records a
   * use of the session, and its first call marks the session as one whose client signals, from which on the idle limit
   * also ends the password seed. No other request records a use, neither polling nor the live stream. No feature
   * switch: only the session (401 `SessionRequired`, 401 `SessionInvalid`). 204 without a body.
   */
  @Post('activity')
  @UseGuards(SessionGuard)
  @HttpCode(204)
  @Header('Cache-Control', 'no-store')
  @ApiNoContentResponse({ description: 'The use of the session is recorded' })
  async activity(@Req() request: AuthenticatedRequest): Promise<void> {
    const token = readBearerToken(request);
    /* istanbul ignore next -- SessionGuard has refused a request without a bearer token */
    if (!token) {
      throw walletError(401, 'SessionRequired');
    }
    await this.reload.recordUse(token);
  }
}
