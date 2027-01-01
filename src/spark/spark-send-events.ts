import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WalletFamilies } from '../config/wallet-families';
import {
  DEFAULT_LIVE_LISTEN_OPTIONS,
  LiveConnectionSource,
  LiveEventsListener,
  LiveListenOptions,
} from '../live-events/live-events.listener';
import { SPARK_SEND_WAIT_CHANNEL } from './spark-send-wait.channel';
import { SparkSendWatch } from './spark-send-watch';

/**
 * A wait lasts at most 20 s, so a silent connection is found and opened again within a few seconds: a ping every second
 * that proves the delivery of a notification, at most 2 s for its answer, then a new connection after 100 ms, and the
 * comparison after that connect. The live account events allow more.
 */
export const SPARK_SEND_LISTEN_OPTIONS: LiveListenOptions = {
  ...DEFAULT_LIVE_LISTEN_OPTIONS,
  minBackoffMs: 100,
  maxBackoffMs: 2_000,
  connectTimeoutMs: 2_000,
  pingMs: 1_000,
  pingTimeoutMs: 2_000,
  pingByNotification: true,
};

/**
 * The `LISTEN spark_send_wait` connection of the process, which hands every event to its waiting `GET send/:id`
 * (`SparkSendWatch`). It is taken from the process's own database pool and open while the family `spark` is on, also
 * while no request waits, so a wait starts without a connect.
 */
export class SparkSendEvents implements OnModuleInit, OnModuleDestroy {
  private readonly listener: LiveEventsListener;

  constructor(
    private readonly families: WalletFamilies,
    connections: LiveConnectionSource,
    watch: SparkSendWatch,
    options: LiveListenOptions = SPARK_SEND_LISTEN_OPTIONS,
    log: Pick<Logger, 'log' | 'warn'> = new Logger('SparkSendEvents'),
  ) {
    this.listener = new LiveEventsListener(
      connections,
      (payload) => watch.notify(payload),
      () => watch.resync(),
      options,
      log,
      { channel: SPARK_SEND_WAIT_CHANNEL, name: 'spark send wait' },
    );
  }

  get listening(): boolean {
    return this.listener.listening;
  }

  onModuleInit(): void {
    if (this.families.isEnabled('spark')) {
      this.listener.start();
    }
  }

  onModuleDestroy(): void {
    this.listener.stop();
  }
}
