import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from '../auth/session.guard';
import { SessionService } from '../auth/session.service';
import { ClientKeyService } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { assertNoPlaintextSecret } from '../encrypted-secret/plaintext-secret';
import { PasswordChangeResultDto } from '../encrypted-secret/wallet-seed.dto';
import { WalletSeedLimiter } from '../encrypted-secret/wallet-seed-limiter';
import { retryWhenBusy } from '../passkey/passkey.controller';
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
 * `register` and `password`, the budgets, and the service (503 `EmailLoginNotConfigured` without the two secrets; the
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
  prelogin(
    @Req() request: Request,
    @Body() dto: EmailPreloginRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    // 503 `ChallengeLockBusy` with `Retry-After`, as on every begin.
    return retryWhenBusy(response, () => this.logins.prelogin(dto, this.clients.keysOf(request)));
  }

  /** A new e-mail account and its first session; the budget of `register/finish`. */
  @Post('register')
  @HttpCode(200)
  @ApiOkResponse({ type: SignInResponseDto })
  register(@Req() request: Request, @Body() dto: EmailRegisterRequestDto) {
    // Before the budget, so an instance without the secrets charges none.
    this.logins.assertConfigured();
    assertNoPlaintextSecret(request.body);
    // Every registration of a known client uses its client budget, also one that then fails; the budget its network
    // shares only one that creates an account. Without a public client address neither applies.
    const client = this.clients.keysOf(request);
    if (!client) {
      return this.logins.register(dto);
    }
    this.registrations.takeClient(client);
    return this.logins.register(dto, () => this.registrations.takeNetwork(client));
  }

  @Post('login')
  @HttpCode(200)
  @ApiOkResponse({ type: SignInResponseDto })
  login(@Req() request: Request, @Body() dto: EmailLoginRequestDto, @Res({ passthrough: true }) response: Response) {
    return this.logins.login(dto, this.clients.keysOf(request), (seconds) =>
      response.setHeader('Retry-After', String(seconds)),
    );
  }

  /** The password change of an e-mail account; one of the writes of the wallet seed's budget. */
  @Post('password')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(SessionGuard)
  @ApiOkResponse({ type: PasswordChangeResultDto })
  async changePassword(
    @Req() request: AuthenticatedRequest,
    @Body() dto: EmailPasswordRequestDto,
    @Res({ passthrough: true }) response: Response,
  ) {
    const walletAccountId = request.walletAccountId as string;
    const wait = this.seedLimiter.take('write', walletAccountId);
    if (wait !== undefined) {
      response.setHeader('Retry-After', String(wait));
      throw walletError(429, 'WalletSeedRateLimited');
    }
    assertNoPlaintextSecret(request.body);
    // SessionGuard has accepted the token, so it is there and verifies; its `jti` names the session that stays open.
    const claims = await this.sessions.verify(readBearerToken(request) as string);
    return this.logins.changePassword(walletAccountId, claims.jti, dto, this.clients.keysOf(request), (seconds) =>
      response.setHeader('Retry-After', String(seconds)),
    );
  }
}
