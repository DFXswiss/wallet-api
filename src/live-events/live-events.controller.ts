import { Controller, Get, Inject, Optional, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiProduces, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { SessionAccountService } from '../auth/session-account.service';
import { AuthenticatedRequest, SessionGuard, readBearerToken } from '../auth/session.guard';
import { RequireWalletFeature, WalletFeatureGuard } from '../config/wallet-feature.guard';
import { LiveAddressRequests } from './live-address-requests';
import { LiveEventsHub } from './live-events.hub';
import { LIVE_STREAM_TIMING, LiveStream, LiveStreamTiming } from './live-events.stream';

/** Injection token of the stream timing; the tests set shorter ones. */
export const LIVE_STREAM_TIMING_TOKEN = 'LIVE_STREAM_TIMING';

/**
 * `GET /v1/wallet/events`: a Server-Sent Events stream that tells the wallet when something of its account changed
 * (README.md, "Live events"). It reads only this service's database: the `NOTIFY` of the triggers through the
 * process's one `LISTEN` connection, and the session row with every heartbeat. The feature switch comes first (403
 * `WalletFeatureDisabled` while `liveUpdates` is off), then the session (401 `SessionRequired`, 401 `SessionInvalid`),
 * then the room of the process (503 `LiveEventsBusy`); these answer as JSON like every other route. Then the stream
 * starts with `ready`.
 */
@ApiTags('events')
@ApiBearerAuth()
@RequireWalletFeature('liveUpdates')
@UseGuards(WalletFeatureGuard, SessionGuard)
@Controller('wallet/events')
export class LiveEventsController {
  constructor(
    private readonly hub: LiveEventsHub,
    private readonly accounts: SessionAccountService,
    private readonly addressRequests: LiveAddressRequests,
    @Optional() @Inject(LIVE_STREAM_TIMING_TOKEN) private readonly timing: LiveStreamTiming = LIVE_STREAM_TIMING,
  ) {}

  @Get()
  @ApiProduces('text/event-stream')
  @ApiOkResponse({
    description:
      'event: ready, then event: changed with data {"kinds":[...]}, event: assets with data ' +
      '{"price":[...],"history":[...]} (asset keys), and : hb comments',
  })
  open(@Req() request: AuthenticatedRequest, @Res() response: Response): void {
    const accountId = request.walletAccountId as string;
    const token = readBearerToken(request) as string;
    this.hub.assertRoom(accountId);
    const stream = new LiveStream(
      response,
      // The timed check of every heartbeat: the session check, which records no use (SEC-260), so an open stream alone
      // never keeps the reload secret within its idle limit (README.md "What counts as use").
      async () => (await this.accounts.requireAccountId(token)) === accountId,
      this.timing,
    );
    const remove = this.hub.add(accountId, stream);
    stream.onClose(remove);
    stream.start();
    this.addressRequests.opened(accountId);
  }
}
