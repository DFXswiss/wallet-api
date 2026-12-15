import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from '../auth/session.guard';
import { SessionService } from '../auth/session.service';
import { ClientKeyService } from '../common/client-key.service';
import { SlidingWindowLimiter } from '../common/sliding-window-limiter';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { assertNoPlaintextSecret } from '../encrypted-secret/plaintext-secret';
import { PasswordChangeResultDto } from '../encrypted-secret/wallet-seed.dto';
import { WalletSeedLimiter } from '../encrypted-secret/wallet-seed-limiter';
import { RegistrationLimiter } from '../passkey/registration-limiter';
import {
  EmailLoginRequestDto,
  EmailPasswordRequestDto,
  EmailPreloginRequestDto,
  EmailPreloginResponseDto,
  EmailRegisterRequestDto,
  SignInResponseDto,
} from './email-login.dto';
import { EmailLoginService } from './email-login.service';

/**
 * `/v1/wallet/email/*` (feature `emailPasswordLogin`, which also needs `passwordWallet`; README.md, "E-mail login").
 * Order: WalletFeatureGuard (403 `WalletFeatureDisabled` while either is off, before anything else), the session check
 * of `password`, the ValidationPipe (JSON types only), then per route: the plaintext guard on the raw body of
 * `register` (without its `email`) and `password`, the budgets, and the service (503 `EmailLoginNotConfigured` without the two secrets; the
 * values; the database of this service only).
 */
@ApiTags('email-login')
@RequireWalletFeature('emailPasswordLogin', 'passwordWallet')
@UseGuards(WalletFeatureGuard)
@Controller('wallet/email')
export class EmailLoginController {
  constructor(
    private readonly logins: EmailLoginService,
    private readonly clients: ClientKeyService,
    private readonly registrations: RegistrationLimiter,
    private readonly seedLimiter: WalletSeedLimiter,
    private readonly sessions: SessionService,
  ) {}

  /** The parameters of the login proof; counts as a sign-in begin of the client, like `authenticate/begin`. */
  @Post('prelogin')
  @HttpCode(200)
  @ApiOkResponse({ type: EmailPreloginResponseDto })
  prelogin(@Req() request: Request, @Body() dto: EmailPreloginRequestDto) {
    // 429 `ChallengeRateLimited` and 503 `ChallengeLockBusy` carry `retryAfter` (body and header).
    return this.logins.prelogin(dto, this.clients.keysOf(request));
  }

  /** A new e-mail account and its first session; the budget of `register/finish`. */
  @Post('register')
  @HttpCode(200)
  @ApiOkResponse({ type: SignInResponseDto })
  register(@Req() request: Request, @Body() dto: EmailRegisterRequestDto) {
    // Before the budget, so an instance without the secrets charges none.
    this.logins.assertConfigured();
    // Every field but `email`: the address is only the input of its HMAC, holds no white space (`parseEmail`), and a
    // valid address of many dotted parts would otherwise read as recovery words, refused here while prelogin and login
    // accept it. `walletName` stays screened, as on the other wallet-name routes. The pipe has made `email` a string.
    const screened = { ...(request.body as Record<string, unknown>) };
    delete screened.email;
    assertNoPlaintextSecret(screened);
    // Every registration of a known client uses its client budget, also one that then fails; the budget its network
    // shares only one that creates an account. Without a public client address neither applies. The same windows as
    // `register/finish` (RegistrationLimiter), refused with `retryAfter` (body and header).
    const client = this.clients.keysOf(request);
    if (!client) {
      return this.logins.register(dto);
    }
    take(this.registrations.clients, client.key, 'RegistrationRateLimited');
    return this.logins.register(dto, () => {
      if (client.networkKey !== null) {
        take(this.registrations.networks, client.networkKey, 'RegistrationRateLimited');
      }
    });
  }

  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ type: SignInResponseDto })
  login(@Req() request: Request, @Body() dto: EmailLoginRequestDto) {
    return this.logins.login(dto, this.clients.keysOf(request));
  }

  /** The password change of an e-mail account; one of the writes of the wallet seed's budget. */
  @Post('password')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(SessionGuard)
  @ApiOkResponse({ type: PasswordChangeResultDto })
  async changePassword(@Req() request: AuthenticatedRequest, @Body() dto: EmailPasswordRequestDto) {
    const walletAccountId = request.walletAccountId as string;
    const retryAfter = this.seedLimiter.take('write', walletAccountId);
    if (retryAfter !== undefined) {
      throw walletError(429, 'WalletSeedRateLimited', { retryAfter });
    }
    assertNoPlaintextSecret(request.body);
    // SessionGuard has accepted the token, so it is there and verifies; its `jti` names the session that stays open.
    const claims = await this.sessions.verify(readBearerToken(request) as string);
    return this.logins.changePassword(
      walletAccountId,
      { id: claims.jti, key: request.walletSessionKey as string },
      dto,
    );
  }
}

/** Counts one event of `key`; at the limit, 429 `code` with `retryAfter` in whole seconds (body and header). */
function take(limiter: SlidingWindowLimiter, key: string, code: string): void {
  if (!limiter.take(key)) {
    throw walletError(429, code, { retryAfter: Math.max(1, Math.ceil(limiter.retryAfterMs(key) / 1000)) });
  }
}
