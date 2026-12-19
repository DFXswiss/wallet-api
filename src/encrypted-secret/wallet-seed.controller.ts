import { Body, Controller, Get, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { SessionAccountService } from '../auth/session-account.service';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from '../auth/session.guard';
import { ClientKeyService } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { retryWhenBusy } from '../passkey/passkey.controller';
import { ImportedSeedResponseDto } from './imported-seed.dto';
import { assertNoPlaintextSecret } from './plaintext-secret';
import {
  PasswordChangeResultDto,
  WalletSeedPasswordRequestDto,
  WalletSeedRequestDto,
  WalletSeedStateDto,
} from './wallet-seed.dto';
import { WalletSeedLimiter } from './wallet-seed-limiter';
import { WalletSeedService } from './wallet-seed.service';

/**
 * `/v1/wallet/seed` (feature `passwordWallet`). Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while off),
 * SessionGuard, the ValidationPipe (JSON types only), the per-account budget, the plaintext guard on the raw body, then
 * the service, which checks shape and sizes and reads and writes only this service's database. A password change needs
 * a step-up assertion of a passkey of the account in the same session (`password/begin`, then `password`).
 */
@ApiTags('wallet-seed')
@ApiBearerAuth()
@RequireWalletFeature('passwordWallet')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/seed')
export class WalletSeedController {
  constructor(
    private readonly seeds: WalletSeedService,
    private readonly limiter: WalletSeedLimiter,
    private readonly clients: ClientKeyService,
    private readonly accounts: SessionAccountService,
  ) {}

  private budget(kind: 'read' | 'write', request: AuthenticatedRequest, response: Response): string {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.limiter.take(kind, walletAccountId);
    if (retryAfter !== undefined) {
      response.setHeader('Retry-After', String(retryAfter));
      throw walletError(429, 'WalletSeedRateLimited');
    }
    return walletAccountId;
  }

  /**
   * The seed state with the ciphertext. Only while the session's reload is live (SEC-260, README.md "Reload secret"): a
   * session that signals activity and that a request found idle for 15 minutes answers 401 `SessionInvalid` here for
   * good (a session of a client without the signal keeps the seed as before), so the data key a
   * device kept ("Keep the wallet unlocked") opens nothing over a page reload after the idle limit; a new sign-in
   * (passkey, or e-mail and password for an e-mail account) opens a new session. Asked before the budget, so a refusal spends none.
   */
  @Get()
  @ApiOkResponse({ type: WalletSeedStateDto })
  async get(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    await this.accounts.requireReloadLive(readBearerToken(request) as string);
    return this.seeds.get(this.budget('read', request, response));
  }

  @Post()
  @HttpCode(201)
  @ApiCreatedResponse({ type: ImportedSeedResponseDto })
  create(
    @Req() request: AuthenticatedRequest,
    @Body() dto: WalletSeedRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const walletAccountId = this.budget('write', request, response);
    assertNoPlaintextSecret(request.body);
    return this.seeds.create(walletAccountId, dto);
  }

  /** The step-up challenge of a password change: WebAuthn request options for the account's active passkeys. */
  @Post('password/begin')
  @HttpCode(200)
  async beginPasswordChange(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    const walletAccountId = this.budget('write', request, response);
    // 503 `ChallengeLockBusy` with `Retry-After`, as on every begin.
    const result = await retryWhenBusy(response, () =>
      this.seeds.beginPasswordChange(
        walletAccountId,
        request.walletSessionKey as string,
        this.clients.keysOf(request),
        request.headers.origin,
      ),
    );
    return { ...result.options, challengeId: result.challengeId };
  }

  @Post('password')
  @HttpCode(200)
  @ApiOkResponse({ type: PasswordChangeResultDto })
  changePassword(
    @Req() request: AuthenticatedRequest,
    @Body() dto: WalletSeedPasswordRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const walletAccountId = this.budget('write', request, response);
    // Every field but the WebAuthn assertion: its PRF results are answered 400 `PrfResultsRefused` by the passkey
    // check, as on the other ceremonies, and it is never stored.
    const screened = { ...(request.body as Record<string, unknown>) };
    delete screened.response;
    assertNoPlaintextSecret(screened);
    return this.seeds.changePassword(walletAccountId, request.walletSessionKey as string, dto);
  }
}
