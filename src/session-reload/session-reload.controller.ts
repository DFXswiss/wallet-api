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
 * `POST /v1/wallet/session/reload-secret` (feature `sessionReloadSecret`, README.md "Reload secret"): the secret of the
 * session of the bearer token, only while that session is live. The feature switch comes first (403
 * `WalletFeatureDisabled` while off, WalletFeatureGuard), then the session (401 `SessionRequired` without one, 401
 * `SessionInvalid` for one that is not live). POST, because the first call creates the secret; the answer is never
 * cached. `POST /v1/wallet/session/activity` beside it records a use of the session (below).
 */
@ApiTags('session')
@ApiBearerAuth()
@RequireWalletFeature('sessionReloadSecret')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/session')
export class SessionReloadController {
  constructor(private readonly reload: SessionReloadService) {}

  @Post('reload-secret')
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
   * active (pointer, key, wheel or touch on a visible page) since its last signal; it sends it at most every 30 s, and the service writes the use at most once a minute
   * (`WALLET_SESSION_TOUCH_SECONDS`).
   * It records a use of the session, which keeps its reload secret within the idle limit; no other request does,
   * neither polling nor the live stream. 204 without a body; the same feature switch and session refusals as above.
   */
  @Post('activity')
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
