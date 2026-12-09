import { Body, Controller, Get, HttpCode, HttpException, Logger, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ClientKeyService, ClientKeys } from '../common/client-key.service';
import { walletError } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { SEED_PROTECTIONS, SeedProtection } from '../entities/wallet-account.entity';
import { PasskeyConfiguredGuard } from './passkey-configured.guard';
import { CHALLENGE_RETRY_AFTER_SECONDS, PasskeyService } from './passkey.service';
import { RegistrationLimiter } from './registration-limiter';

/** At most one warning per this interval about requests without a public client address. */
export const NO_CLIENT_WARNING_INTERVAL_MS = 60_000;

/**
 * Runs a begin and adds `Retry-After` when the challenge lock was busy; the exception filter answers. Also used by the
 * step-up begin of a password change (`WalletSeedController`).
 */
export async function retryWhenBusy<T>(response: Response, begin: () => Promise<T>): Promise<T> {
  try {
    return await begin();
  } catch (error) {
    if (error instanceof HttpException && (error.getResponse() as { code?: unknown }).code === 'ChallengeLockBusy') {
      response.setHeader('Retry-After', String(CHALLENGE_RETRY_AFTER_SECONDS));
    }
    throw error;
  }
}

@ApiTags('passkeys')
@Controller('wallet')
export class PasskeyController {
  private readonly logger = new Logger(PasskeyController.name);
  private readonly lastNoClientWarning = new Map<string, number>();

  constructor(
    private readonly passkeys: PasskeyService,
    private readonly clients: ClientKeyService,
    private readonly registrations: RegistrationLimiter,
    private readonly features: WalletFeatures,
  ) {}

  /**
   * The per-client keys of the request. Without a public client address (for example when `CF-Connecting-IP` does not
   * arrive) the per-client limits of `route` are skipped (`consequence` says what still applies), and a warning is
   * logged at most once a minute per route.
   */
  private clientOf(request: Request, route: string, consequence: string): ClientKeys | null {
    const client = this.clients.keysOf(request);
    const now = Date.now();
    const last = this.lastNoClientWarning.get(route) ?? Number.NEGATIVE_INFINITY;
    if (client === null && now - last >= NO_CLIENT_WARNING_INTERVAL_MS) {
      this.lastNoClientWarning.set(route, now);
      this.logger.warn(`${route} without a public client address; per-client limits skipped, ${consequence}`);
    }
    return client;
  }

  @Post('register/begin')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  async beginRegistration(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const result = await retryWhenBusy(response, () =>
      this.passkeys.beginRegistration(
        this.clientOf(request, 'register/begin', 'only the challenge pool of the route applies'),
        request.headers.origin,
      ),
    );
    return {
      ...result.options,
      rpId: result.rpId,
      rpName: result.rpName,
      challengeId: result.challengeId,
      userHandle: result.userHandle,
    };
  }

  /**
   * The optional `seedProtection` of a registration (feature `passwordWallet`): absent is `prf`, as before the feature.
   * While the feature is off, a present field answers 403 `WalletFeatureDisabled`, so a device that asks for a password
   * wallet never gets a `prf` account; another value than `prf` or `password` answers 400 `SeedProtectionInvalid`.
   */
  private seedProtectionOf(body: unknown): SeedProtection {
    const value = (body as { seedProtection?: unknown } | null | undefined)?.seedProtection;
    if (value === undefined) {
      return 'prf';
    }
    this.features.assertEnabled('passwordWallet');
    if (!(SEED_PROTECTIONS as readonly unknown[]).includes(value)) {
      throw walletError(400, 'SeedProtectionInvalid');
    }
    return value as SeedProtection;
  }

  @Post('register/finish')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  finishRegistration(@Req() request: Request, @Body() body: unknown) {
    // First, so a refused field charges no budget.
    const seedProtection = this.seedProtectionOf(body);
    // Before the service: every finish of a known client uses its client budget, also one that then fails. The budget
    // its network shares is charged only by a finish that creates an account.
    const client = this.clientOf(request, 'register/finish', 'no registration limit applies');
    if (!client) {
      return this.passkeys.finishRegistration(body, undefined, seedProtection);
    }
    this.registrations.takeClient(client);
    return this.passkeys.finishRegistration(body, () => this.registrations.takeNetwork(client), seedProtection);
  }

  @Post('authenticate/begin')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  async beginAuthentication(
    @Req() request: Request,
    @Body() body: { credentialId?: unknown } | undefined,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await retryWhenBusy(response, () =>
      this.passkeys.beginAuthentication(
        body?.credentialId,
        this.clientOf(request, 'authenticate/begin', 'only the challenge pool of the route applies'),
        request.headers.origin,
      ),
    );
    return { ...result.options, challengeId: result.challengeId };
  }

  @Post('authenticate/finish')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  finishAuthentication(@Body() body: unknown) {
    return this.passkeys.finishAuthentication(body);
  }

  @Post('revoke/begin')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(PasskeyConfiguredGuard, SessionGuard)
  async beginRevocation(@Req() request: AuthenticatedRequest, @Res({ passthrough: true }) response: Response) {
    const result = await retryWhenBusy(response, () =>
      this.passkeys.beginRevocation(
        request.walletAccountId,
        request.walletSessionKey,
        this.clientOf(request, 'revoke/begin', 'the account shares one revocation limit for such begins'),
        request.headers.origin,
      ),
    );
    return { ...result.options, challengeId: result.challengeId };
  }

  @Post('revoke/finish')
  @HttpCode(200)
  @ApiBearerAuth()
  @UseGuards(PasskeyConfiguredGuard, SessionGuard)
  finishRevocation(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    return this.passkeys.finishRevocation(request.walletAccountId, body);
  }

  @Get('credentials')
  @ApiBearerAuth()
  @UseGuards(PasskeyConfiguredGuard, SessionGuard)
  listCredentials(@Req() request: AuthenticatedRequest) {
    return this.passkeys.listCredentials(request.walletAccountId);
  }
}
