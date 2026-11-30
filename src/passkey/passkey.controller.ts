import { Body, Controller, Get, HttpCode, Logger, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Request } from 'express';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { ClientKeyService, ClientKeys } from '../common/client-key.service';
import { PasskeyConfiguredGuard } from './passkey-configured.guard';
import { PasskeyService } from './passkey.service';
import { RegistrationLimiter } from './registration-limiter';

/** At most one warning per this interval about requests without a public client address. */
export const NO_CLIENT_WARNING_INTERVAL_MS = 60_000;

@ApiTags('passkeys')
@Controller('wallet')
export class PasskeyController {
  private readonly logger = new Logger(PasskeyController.name);
  private lastNoClientWarning = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly passkeys: PasskeyService,
    private readonly clients: ClientKeyService,
    private readonly registrations: RegistrationLimiter,
  ) {}

  /**
   * The per-client keys of the request. Without a public client address (for example when `CF-Connecting-IP` does not
   * arrive) the request counts against the global cap only, and a warning is logged at most once a minute.
   */
  private clientOf(request: Request): ClientKeys | null {
    const client = this.clients.keysOf(request);
    const now = Date.now();
    if (client === null && now - this.lastNoClientWarning >= NO_CLIENT_WARNING_INTERVAL_MS) {
      this.lastNoClientWarning = now;
      this.logger.warn('Passkey begin without a public client address; only the global challenge cap applies');
    }
    return client;
  }

  @Post('register/begin')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  async beginRegistration(@Req() request: Request) {
    const result = await this.passkeys.beginRegistration(this.clientOf(request));
    return {
      ...result.options,
      rpId: result.rpId,
      rpName: result.rpName,
      challengeId: result.challengeId,
      userHandle: result.userHandle,
    };
  }

  @Post('register/finish')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  finishRegistration(@Req() request: Request, @Body() body: unknown) {
    // Before the service: every finish of a known client uses its budget, also one that then fails.
    const client = this.clientOf(request);
    if (client) {
      this.registrations.take(client.key);
    }
    return this.passkeys.finishRegistration(body);
  }

  @Post('authenticate/begin')
  @HttpCode(200)
  @UseGuards(PasskeyConfiguredGuard)
  async beginAuthentication(@Req() request: Request, @Body() body: { credentialId?: unknown } | undefined) {
    const result = await this.passkeys.beginAuthentication(body?.credentialId, this.clientOf(request));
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
  async beginRevocation(@Req() request: AuthenticatedRequest) {
    const result = await this.passkeys.beginRevocation(request.walletAccountId);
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
