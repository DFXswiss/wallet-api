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
import { PRICE_RELOAD_REASONS, PriceReload, PriceReloadReason, PriceReloadStore } from './price-reload.store';

export const PRICE_RELOAD_STATES = ['none', 'running', 'unchanged', 'changed', 'failed'] as const;
export type PriceReloadState = (typeof PRICE_RELOAD_STATES)[number];

export class PriceReloadDto {
  @ApiProperty({
    enum: PRICE_RELOAD_STATES,
    description:
      '`none`: the account never asked. `running`: no answer of the source that was read after the request is stored ' +
      'yet. `unchanged` and `changed`: such an answer is stored, and the stored current market prices are the same as ' +
      'before it, or differ. `failed`: no such answer came in time.',
  })
  state: PriceReloadState;

  @ApiProperty({
    enum: PRICE_RELOAD_REASONS,
    nullable: true,
    description:
      'Set exactly while `state` is `failed`. `source_failed`: the source gave no answer that could be stored. ' +
      '`limit`: the price proxy answered from its cache, with what the source said to an earlier request.',
  })
  reason: PriceReloadReason | null;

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
      'When the reload ended, ISO 8601: with `unchanged` and `changed` the time the prices of an answer of the source ' +
      'read after `requestedAt` were stored. Null while the reload runs.',
  })
  doneAt: string | null;
}

const progressOf = (reload: PriceReload | null): PriceReloadDto => ({
  state: reload === null ? 'none' : (reload.result ?? 'running'),
  reason: reload?.reason ?? null,
  requestedAt: reload?.requestedAt.toISOString() ?? null,
  doneAt: reload?.doneAt?.toISOString() ?? null,
});

// The reload of the current prices (docs/asset-prices.md, "Reload of the current prices"): an app whose user reloads
// asks for a comparison of the current prices with their source that happens after the request, and follows it. The
// route itself reaches no source and starts no request to one: it writes the request row of the account, and the next
// answer of the source the sync service reads that is newer than the request ends it. It needs a session, unlike the
// price routes, because the budget belongs to an account. A base feature like them: it has no switch.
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
