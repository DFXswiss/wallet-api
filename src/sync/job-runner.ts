import { JobStateStore } from './job-state.store';
import { SyncLogger } from './logger';
import { SyncMetrics } from './metrics';

/**
 * What a run reports: the lag of the data it keeps, in seconds, when the job knows it, and how many series it left out
 * although they were due, for a job that has a budget. `partial` is a run that did only a part of the job's work,
 * between two whole ones: it is no success of the job, so the last success, the last error and the health stay those of
 * the last whole run, and so does the number of series left out.
 */
export type JobResult = { lagSeconds?: number; leftOut?: number; partial?: boolean } | void;

/**
 * What a trigger tells a job: which of its events it was, and which input it was about, by a number that the stored input
 * has too, for example its time. `mark` tells two inputs of the same number apart where that can happen: two states of
 * one block time.
 */
export type JobEvent = { name: string; at: number; mark?: string };

export type SyncJob = {
  /** Unique name, the key of `sync_job_state`. */
  name: string;
  intervalMs: number;
  run(): Promise<JobResult>;
  /**
   * False for a job whose failure must not make the sync service unhealthy: `health` leaves it out. `sync_job_state`, the
   * metrics and the log have it like every other.
   */
  inHealth?: boolean;
  /**
   * Called for every trigger, with the event it names. A job whose interval is only the safety net beside its events
   * notes them here: a run that finds a new input without the event of exactly that input logs that it was missed.
   */
  triggered?(event?: JobEvent): void;
  /**
   * For a job with work that takes many runs, or one long run, before its data is complete (the subscriptions after a
   * start): Unix milliseconds of the last advance while such work is open, null otherwise. While it is open, the last
   * advance decides on the job's health instead of its last success.
   */
  advancedAt?(): number | null;
  /**
   * A job no other part of the service depends on (`independentModule`): while it does not succeed, `/health` is
   * `degraded`, never `unhealthy`, so the container platform keeps the service and its other jobs running.
   */
  independent?: boolean;
};

export type JobHealth = {
  job: string;
  lastSuccessAt: string | null;
  lastError: string | null;
  healthy: boolean;
  /** Present for a job no other part of the service depends on (`SyncJob.independent`). */
  independent?: true;
};

export type Timers = {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

type JobSlot = {
  job: SyncJob;
  timer?: unknown;
  running?: Promise<void>;
  again: boolean;
  lastSuccessAt: number | null;
  lastError: string | null;
};

/** Timers that never keep the process alive. */
export const realTimers: Timers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms).unref(),
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

/**
 * Runs every job in its own loop: a run, then a pause of its interval. A run never overlaps itself; a trigger during
 * a run starts the next run right after it. Every run is recorded in `sync_job_state` and in the metrics; a failing
 * job does not stop the others.
 */
export class JobRunner {
  private readonly slots = new Map<string, JobSlot>();
  private readonly startedAt: number;
  private stopped = true;

  constructor(
    jobs: readonly SyncJob[],
    private readonly state: JobStateStore,
    private readonly metrics: SyncMetrics,
    private readonly log: SyncLogger,
    private readonly staleAfterMs: number,
    private readonly now: () => number = Date.now,
    private readonly timers: Timers = realTimers,
  ) {
    for (const job of jobs) {
      if (this.slots.has(job.name)) {
        throw new Error(`duplicate sync job ${job.name}`);
      }
      this.slots.set(job.name, { job, again: false, lastSuccessAt: null, lastError: null });
    }
    this.startedAt = now();
  }

  start(): void {
    this.stopped = false;
    for (const slot of this.slots.values()) {
      this.schedule(slot, 0);
    }
  }

  /** Runs the job now (or right after its current run), and tells it so. Unknown names are ignored. */
  trigger(name: string, event?: JobEvent): void {
    const slot = this.slots.get(name);
    if (!slot || this.stopped) {
      return;
    }
    slot.job.triggered?.(event);
    if (slot.running) {
      slot.again = true;
      return;
    }
    this.schedule(slot, 0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const slot of this.slots.values()) {
      if (slot.timer !== undefined) {
        this.timers.clearTimeout(slot.timer);
        slot.timer = undefined;
      }
    }
    await Promise.all([...this.slots.values()].map((slot) => slot.running));
  }

  /**
   * Healthy while every job succeeded within max(staleAfterMs, 3 intervals), counted from the start; a job with open
   * long work (`advancedAt`) while that work advanced within the same time. Jobs with `inHealth: false` are left out.
   */
  health(): JobHealth[] {
    const now = this.now();
    const slots = [...this.slots.values()].filter(({ job }) => job.inHealth !== false);
    return slots.map(({ job, lastSuccessAt, lastError }) => {
      const limit = Math.max(this.staleAfterMs, 3 * job.intervalMs);
      return {
        job: job.name,
        lastSuccessAt: lastSuccessAt === null ? null : new Date(lastSuccessAt).toISOString(),
        lastError,
        healthy: now - (job.advancedAt?.() ?? lastSuccessAt ?? this.startedAt) <= limit,
        ...(job.independent ? { independent: true as const } : {}),
      };
    });
  }

  private schedule(slot: JobSlot, delay: number): void {
    if (slot.timer !== undefined) {
      this.timers.clearTimeout(slot.timer);
    }
    slot.timer = this.timers.setTimeout(() => {
      slot.timer = undefined;
      slot.running = this.runOnce(slot).finally(() => {
        slot.running = undefined;
        if (!this.stopped) {
          const again = slot.again;
          slot.again = false;
          this.schedule(slot, again ? 0 : slot.job.intervalMs);
        }
      });
    }, delay);
  }

  /** One run of a job; never throws. */
  private async runOnce(slot: JobSlot): Promise<void> {
    const { name } = slot.job;
    const started = this.now();
    await this.state.recordRun(name).catch((error) => this.log.warn('job state not recorded', { job: name, error }));
    try {
      const result = await slot.job.run();
      if (result && typeof result.leftOut === 'number') {
        const help = 'Due series that the last run of a sync job that did not fail left out.';
        this.metrics.set('wallet_sync_job_left_out_series', help, { job: name }, result.leftOut);
      }
      if (result && result.partial) {
        this.metrics.inc('wallet_sync_job_runs_total', 'Runs of a sync job by result.', {
          job: name,
          result: 'partial',
        });
        return;
      }
      const lagSeconds = result && typeof result.lagSeconds === 'number' ? result.lagSeconds : null;
      slot.lastSuccessAt = this.now();
      slot.lastError = null;
      this.metrics.inc('wallet_sync_job_runs_total', 'Runs of a sync job by result.', { job: name, result: 'ok' });
      this.metrics.set(
        'wallet_sync_job_last_success_timestamp_seconds',
        'Time of the last successful run of a sync job.',
        { job: name },
        Math.floor(slot.lastSuccessAt / 1000),
      );
      if (lagSeconds !== null) {
        this.metrics.set('wallet_sync_job_lag_seconds', 'Lag of the data a sync job keeps.', { job: name }, lagSeconds);
      }
      await this.state
        .recordSuccess(name, lagSeconds)
        .catch((error) => this.log.warn('job state not recorded', { job: name, error }));
    } catch (error) {
      slot.lastError = error instanceof Error ? error.message : String(error);
      this.metrics.inc('wallet_sync_job_runs_total', 'Runs of a sync job by result.', { job: name, result: 'error' });
      this.log.error('sync job failed', { job: name, error });
      await this.state
        .recordFailure(name, error)
        .catch((stateError) => this.log.warn('job state not recorded', { job: name, error: stateError }));
    } finally {
      this.metrics.set(
        'wallet_sync_job_duration_seconds',
        'Duration of the last run of a sync job.',
        { job: name },
        (this.now() - started) / 1000,
      );
    }
  }
}
