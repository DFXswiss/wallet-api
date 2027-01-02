import type { Queryable } from '../database';
import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';
import { takeWaystoneMarks, waystoneMark } from './waystone-portfolio-source';

/**
 * The log line of the writes that changed something of Waystone, that a run of the portfolio found and whose notification
 * did not arrive, with the number of these notifications (`changes`): a transaction that sends two counts for each.
 */
export const WAYSTONE_CHANGE_MISSED = 'change of Waystone found by the portfolio without its notification';
/** How long the notification of a change a run has found may still arrive before the change is logged as missed. */
export const WAYSTONE_CHANGE_WAIT_MS = 2_000;
/**
 * The log line of the writes a run found without their notification after more notifications than the net keeps
 * (`WAYSTONE_MARKS_KEPT`), with their number: whether theirs were among the ones dropped cannot be told.
 */
export const WAYSTONE_CHANGE_UNJUDGED = 'changes of Waystone found by the portfolio, their notifications not judged';
/** The marks of notifications the net keeps at most between two runs; the oldest goes first. */
export const WAYSTONE_MARKS_KEPT = 10_000;

export type WaystonePortfolioNetOptions = { waitMs?: number; kept?: number; timers?: Timers };

export type WaystonePortfolioNet = {
  /** The listener received the notification of a write on this channel; its payload is the number of the transaction. */
  notified: (channel: string, transaction: string) => void;
  /** The listener has connected: the run that follows catches up with what was sent while nothing listened. */
  connected: () => void;
  /** Takes the marks of the writes since the last run and judges them. */
  judge: (db: Queryable) => Promise<void>;
  stop: () => void;
};

/**
 * The safety net of the events `waystone_portfolio` and `waystone_portfolio_check` (CONTRIBUTING.md, hard rule on events,
 * point 6). The event path is the notification of a write, which starts the portfolio job at once, or for a check or a scan
 * that ends as the one before lets the deadline of the balances be read again; the interval of the job only finds what was
 * lost. Every transaction that changes what the portfolio reads of Waystone, that deadline included, leaves a mark for each
 * notification it sends: its number and the channel (migration `1799581500000-WaystonePortfolio`). Every run takes the
 * marks and compares them with the notifications it was told, like the net of the swaps (`swapSafetyNet` of
 * src/sync/dfx/dfx-module.ts):
 *
 * - A scan that stores outputs and only moves the deadline sends both notifications in one transaction. Only the one of the
 *   change starts a run, so the one of the check never settles its mark: when it alone arrives, the lost change is logged.
 *   The other way round the run of the change reads the deadline itself, so the lost check changes nothing a wallet sees;
 *   it is logged all the same, because it was sent and did not arrive.
 * - A mark that was notified was brought by the event path. One that was not waits: a run can take it between the commit
 *   and the arrival of the notification. If its own notification does not arrive within `waitMs`, it is logged as a
 *   defect of the event path, once, with the number of such notifications alone. Another notification stands for none,
 *   whenever it arrives and whatever it says; the same one again settles nothing more.
 * - So a check that made the balances current again, because it was committed only after the one before had ended, is
 *   logged when its notification is lost. A lost check that only moved the deadline is logged as well: the net does not
 *   tell the two apart.
 * - The net keeps the newest `kept` notifications between two runs. When more came, the run after that cannot tell a lost
 *   one from a dropped one: it logs the number of the writes it has no notification of as not judged
 *   ({@link WAYSTONE_CHANGE_UNJUDGED}) and never as missed.
 * - That the node or the scan is missing for more than 60 s is no write and has no mark: its event is the timer of
 *   `waystonePortfolioDeadline` (src/sync/waystone/waystone-portfolio-deadline.ts), which has a net of its own.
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
  /** The marks that were notified since the last run took its marks; the oldest first. */
  let told = new Set<string>();
  /** More than `kept` were: the oldest are dropped. */
  let dropped = false;
  /** The marks each run took without their notification, by the timer that ends their wait. */
  const waiting = new Map<unknown, Set<string>>();
  let catchUp = true;

  const tell = (mark: string): void => {
    told.add(mark);
    if (told.size > kept) {
      told.delete(told.values().next().value as string);
      dropped = true;
    }
  };

  return {
    notified: (channel, transaction) => {
      const mark = waystoneMark(channel, transaction);
      for (const marks of waiting.values()) {
        if (marks.delete(mark)) {
          return;
        }
      }
      tell(mark);
    },
    connected: () => {
      catchUp = true;
    },
    judge: async (db) => {
      const judged = !catchUp;
      catchUp = false;
      // A notification comes after the commit of its write, so what was told before has its mark taken now or before.
      const before = { told, dropped };
      told = new Set();
      dropped = false;
      let taken: string[];
      try {
        taken = await takeWaystoneMarks(db);
      } catch (error) {
        // Nothing was taken, so the next run is still the catch-up this one was, and judges what was told until then.
        catchUp ||= !judged;
        const since = told;
        told = before.told;
        dropped ||= before.dropped;
        since.forEach(tell);
        throw error;
      }
      const missing = new Set(taken.filter((mark) => !before.told.has(mark) && !told.delete(mark)));
      if (!judged || missing.size === 0) {
        return;
      }
      if (before.dropped || dropped) {
        log.warn(WAYSTONE_CHANGE_UNJUDGED, { changes: missing.size });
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
