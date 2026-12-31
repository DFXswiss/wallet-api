import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { EvmAddressRequests } from '../evm/evm-address-requests';
import { LiveEventsHub } from './live-events.hub';

const INTERVAL_MS = 60_000;

/**
 * An open event stream keeps the account's EVM address among those followed closely (docs/evm-foundation.md, section
 * 7): once a minute for all open streams of the process, in one statement. While the family `evm` is off there is no timer.
 */
@Injectable()
export class LiveAddressRequests implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly hub: LiveEventsHub,
    private readonly requests: EvmAddressRequests,
  ) {}

  onModuleInit(): void {
    if (this.requests.active) {
      this.timer = setInterval(() => void this.requests.stillOpen(this.hub.accountIds()), INTERVAL_MS).unref();
    }
  }

  onModuleDestroy(): void {
    clearInterval(this.timer);
  }

  /**
   * A stream has opened. No request of the user by itself: a stream ends after a while and the app opens the next one.
   * Not awaited by the stream: it never fails.
   */
  opened(accountId: string): void {
    void this.requests.stillOpen([accountId]);
  }
}
