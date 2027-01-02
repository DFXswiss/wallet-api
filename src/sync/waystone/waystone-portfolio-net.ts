import type { Queryable } from '../database';
import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';
import { takeWaystoneMarks } from './waystone-portfolio-source';

/**
 * The log line of the writes that changed something of Waystone, that a run of the portfolio found and whose notification
 * did not arrive, with the number of their transactions (`changes`).
 */
export const WAYSTONE_CHANGE_MISSED = 'change of Waystone found by the portfolio without its notification';
/** How long the notification of a change a run has found may still arrive before the change is logged as missed. */
export const WAYSTONE_CHANGE_WAIT_MS = 2_000;
/** The marks of notifications the net keeps at most until a run takes them; the oldest goes first. */
export const WAYSTONE_MARKS_KEPT = 10_000;

export type WaystonePortfolioNetOptions = { waitMs?: number; kept?: number; timers?: Timers };

export type WaystonePortfolioNet = {
  /** The listener received the notification of a write: its payload, which is the mark of the write. */
  notified: (mark: string) => void;
  /** The listener has connected: the run that follows catches up with what was sent while nothing listened. */
  connected: () => void;
  /** Takes the marks of the writes since the last run and judges them. */
  judge: (db: Queryable) => Promise<void>;
  stop: () => void;
};

/**
 * The safety net of the event `waystone_portfolio` (CONTRIBUTING.md, hard rule on events, point 6). The event path is the
 * notification of a write, which starts the portfolio job at once; the interval of the job only finds what was lost. Every
 * transaction that changes what the portfolio reads of Waystone leaves a mark, the number of the transaction, and its
 * notification names the same mark (migration `1799581500000-WaystonePortfolio`). Every run takes the marks and compares
 * them with the ones it was told, like the net of the swaps (`swapSafetyNet` of src/sync/dfx/dfx-module.ts):
 *
 * - A mark that was notified was brought by the event path. One that was not waits: a run can take it between the commit
 *   and the arrival of the notification. If its own notification does not arrive within `waitMs`, it is logged as a
 *   defect of the event path, once, with the number of such writes alone. The notification of another write stands for
 *   none, whenever it arrives and whatever it changed.
 * - That the node or the scan is missing for more than 60 s is no write: it has no event, no mark and no log line.
 * - The run after a connect of the listener is the catch-up of the event path and is not judged, the first one included;
 *   the lost connection is logged by the listener. Runs while the connection is down are judged like every other.
 * - Not logged: a write whose mark no run took within an hour, because the next scan removes it, and one whose 2 s the end
 *   of the process cuts off. A write the triggers do not take for a change has neither a mark nor a notification.
 */
export function waystonePortfolioNet(
  log: SyncLogger,
  {
    waitMs = WAYSTONE_CHANGE_WAIT_MS,
    kept = WAYSTONE_MARKS_KEPT,
    timers = realTimers,
  }: WaystonePortfolioNetOptions = {},
): WaystonePortfolioNet {
  /** The marks that were notified and that no run has taken; the oldest first. */
  const told = new Set<string>();
  /** The marks each run took without their notification, by the timer that ends their wait. */
  const waiting = new Map<unknown, Set<string>>();
  let catchUp = true;

  return {
    notified: (mark) => {
      for (const marks of waiting.values()) {
        if (marks.delete(mark)) {
          return;
        }
      }
      told.add(mark);
      if (told.size > kept) {
        told.delete(told.values().next().value as string);
      }
    },
    connected: () => {
      catchUp = true;
    },
    judge: async (db) => {
      const judged = !catchUp;
      catchUp = false;
      let taken: string[];
      try {
        taken = await takeWaystoneMarks(db);
      } catch (error) {
        // Nothing was taken, so the next run is still the catch-up this one was.
        catchUp ||= !judged;
        throw error;
      }
      const missing = new Set(taken.filter((mark) => !told.delete(mark)));
      if (!judged || missing.size === 0) {
        return;
      }
      const handle = timers.setTimeout(() => {
        waiting.delete(handle);
        if (missing.size > 0) {
          log.warn(WAYSTONE_CHANGE_MISSED, { changes: missing.size });
        }
      }, waitMs);
      waiting.set(handle, missing);
    },
    stop: () => {
      waiting.forEach((_marks, handle) => timers.clearTimeout(handle));
      waiting.clear();
    },
  };
}
