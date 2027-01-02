import { Controller, Get, Header, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBearerAuth,
  ApiOkResponse,
  ApiProperty,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import { AuthenticatedRequest, SessionGuard } from '../auth/session.guard';
import { walletError } from '../common/wallet-error';
import { BalanceReload, BalanceReloadStore } from './balance-reload.store';

export class BalanceReloadDto {
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When the account last asked for a reload, ISO 8601; a request while one runs moves it. Null while it never asked.',
  })
  requestedAt: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'When every source of the balances that can be asked was read after `requestedAt` and its answer was stored, ' +
      'ISO 8601; null while the reload runs.',
  })
  doneAt: string | null;
}

const progressOf = (reload: BalanceReload | null): BalanceReloadDto => ({
  requestedAt: reload?.requestedAt.toISOString() ?? null,
  doneAt: reload?.doneAt?.toISOString() ?? null,
});

// The reload of the balances (README.md, "Reload of the balances"): an app whose user reloads asks the sync service for a
// fresh comparison of the stored balances of the account with their source, and follows it. The route itself reaches no
// source: it writes the request row of the account of the session and wakes the sync service. It has no switch and
// belongs to no family: the sync service compares the families that are on.
@ApiTags('balances')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('wallet/balances/reload')
export class BalanceReloadController {
  constructor(private readonly reloads: BalanceReloadStore) {}

  /** No body: asks for a fresh comparison with the source, within the budget of the account (429). */
  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiAcceptedResponse({ type: BalanceReloadDto })
  @ApiTooManyRequestsResponse({ description: '`BalanceReloadRateLimited`: the budget of the account is used up.' })
  async request(@Req() request: AuthenticatedRequest): Promise<BalanceReloadDto> {
    const reload = await this.reloads.request(request.walletAccountId as string);
    if (reload === null) {
      throw walletError(429, 'BalanceReloadRateLimited');
    }
    return progressOf(reload);
  }

  /** The progress of the newest reload of the account. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: BalanceReloadDto })
  async progress(@Req() request: AuthenticatedRequest): Promise<BalanceReloadDto> {
    return progressOf(await this.reloads.newest(request.walletAccountId as string));
  }
}
