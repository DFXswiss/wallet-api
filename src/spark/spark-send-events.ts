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

/** A wait lasts at most 20 s, so a lost connection is opened again sooner than that of the live account events. */
export const SPARK_SEND_LISTEN_OPTIONS: LiveListenOptions = {
  ...DEFAULT_LIVE_LISTEN_OPTIONS,
  minBackoffMs: 100,
  maxBackoffMs: 2_000,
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
