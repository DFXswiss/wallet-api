import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WalletFamilies } from '../config/wallet-families';
import {
  DEFAULT_LIVE_LISTEN_OPTIONS,
  LiveConnectionSource,
  LiveEventsListener,
  LiveListenOptions,
} from '../live-events/live-events.listener';
import { RelayFeeAnswers } from './relay-fee-answers';
import { RELAY_FEE_ANSWER_CHANNEL } from './relay-fee-request';

/**
 * While no notification arrives, every check and submit waits its whole `RELAY_FEE_WAIT_MS`, so a silent connection is
 * found and opened again within a few seconds: a ping every second that proves the delivery of a notification, at most
 * 2 s for its answer, then a new connection after 100 ms, as for the waiting Spark sends (`SparkSendEvents`).
 */
export const RELAY_FEE_LISTEN_OPTIONS: LiveListenOptions = {
  ...DEFAULT_LIVE_LISTEN_OPTIONS,
  minBackoffMs: 100,
  maxBackoffMs: 2_000,
  connectTimeoutMs: 2_000,
  pingMs: 1_000,
  pingTimeoutMs: 2_000,
  pingByNotification: true,
};

/**
 * The `LISTEN btc_relay_fee_answer` connection of the process, which hands every answer to the requests that wait for
 * the lowest fee rate of the node (`RelayFeeAnswers`). It is taken from the process's own database pool and open while
 * the family `bitcoin` is on, also while no request waits, so a question starts without a connect.
 *
 * A connect has nothing to catch up on: a request whose notification was lost reads the database at the end of its wait,
 * and takes only an answer to its own question then (`BitcoinSendStore.relayFeeNow`).
 */
export class RelayFeeEvents implements OnModuleInit, OnModuleDestroy {
  private readonly listener: LiveEventsListener;

  constructor(
    private readonly families: WalletFamilies,
    connections: LiveConnectionSource,
    answers: RelayFeeAnswers,
    log: Pick<Logger, 'log' | 'warn'> = new Logger('RelayFeeEvents'),
  ) {
    this.listener = new LiveEventsListener(
      connections,
      (payload) => answers.notify(payload),
      () => undefined,
      RELAY_FEE_LISTEN_OPTIONS,
      log,
      { channel: RELAY_FEE_ANSWER_CHANNEL, name: 'relay fee answer' },
    );
  }

  get listening(): boolean {
    return this.listener.listening;
  }

  onModuleInit(): void {
    if (this.families.isEnabled('bitcoin')) {
      this.listener.start();
    }
  }

  onModuleDestroy(): void {
    this.listener.stop();
  }
}
