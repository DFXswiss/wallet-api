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
import { PriceReload, PriceReloadStore } from './price-reload.store';

export class PriceReloadDto {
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
      'When the prices of a request to the source that began after `requestedAt` were stored, ISO 8601; null while ' +
      'the reload runs.',
  })
  doneAt: string | null;
}

const progressOf = (reload: PriceReload | null): PriceReloadDto => ({
  requestedAt: reload?.requestedAt.toISOString() ?? null,
  doneAt: reload?.doneAt?.toISOString() ?? null,
});

// The reload of the current prices (docs/asset-prices.md, "Reload of the current prices"): an app whose user reloads asks
// the sync service for a fresh comparison of the current prices with their source, and follows it. The route itself reaches no source: it writes the
// request row of the account and wakes the sync service. It needs a session, unlike the price routes, because the budget
// belongs to an account. A base feature like them: it has no switch.
@ApiTags('prices')
@ApiBearerAuth()
@UseGuards(SessionGuard)
@Controller('wallet/prices/reload')
export class PriceReloadController {
  constructor(private readonly reloads: PriceReloadStore) {}

  /** No body: asks for a fresh comparison with the source, within the budget of the account (429). */
  @Post()
  @HttpCode(202)
  @Header('Cache-Control', 'no-store')
  @ApiAcceptedResponse({ type: PriceReloadDto })
  @ApiTooManyRequestsResponse({ description: '`PriceReloadRateLimited`: the budget of the account is used up.' })
  async request(@Req() request: AuthenticatedRequest): Promise<PriceReloadDto> {
    const reload = await this.reloads.request(request.walletAccountId as string);
    if (reload === null) {
      throw walletError(429, 'PriceReloadRateLimited');
    }
    return progressOf(reload);
  }

  /** The progress of the newest reload of the account. */
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: PriceReloadDto })
  async progress(@Req() request: AuthenticatedRequest): Promise<PriceReloadDto> {
    return progressOf(await this.reloads.newest(request.walletAccountId as string));
  }
}
