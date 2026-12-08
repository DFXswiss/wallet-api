import { Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { walletError } from '../common/wallet-error';
import { SessionAccountService } from './session-account.service';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from './session.guard';

@ApiTags('session')
@Controller('wallet')
export class SessionController {
  constructor(private readonly accounts: SessionAccountService) {}

  /**
   * Signs out: ends the session of the bearer token in the database, so the token is refused from now on. Other
   * sessions of the account stay open. The route takes no body; the session is the one of the token.
   */
  @Post('logout')
  @HttpCode(204)
  @ApiBearerAuth()
  @UseGuards(SessionGuard)
  async logout(@Req() request: AuthenticatedRequest): Promise<void> {
    const token = readBearerToken(request);
    /* istanbul ignore next -- SessionGuard has refused a request without a bearer token */
    if (!token) {
      throw walletError(401, 'SessionRequired');
    }
    await this.accounts.endSession(token);
  }
}
