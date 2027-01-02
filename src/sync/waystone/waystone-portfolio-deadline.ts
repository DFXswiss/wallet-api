import type { Queryable } from '../database';
import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';
import { WaystoneCurrent, readWaystoneCurrent } from './waystone-portfolio-source';

/** The log line of a passed deadline a look of the portfolio found although its timer did not announce it. */
export const WAYSTONE_DEADLINE_MISSED = 'end of the current state of Waystone found by the portfolio without its timer';
/** How long the timer of a deadline a look has found passed may still fire before the deadline is logged as missed. */
export const WAYSTONE_DEADLINE_WAIT_MS = 2_000;
/** Node fires a longer timer at once; only a clock that was set back by weeks asks for one. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

export type WaystonePortfolioDeadlineOptions = { deadlineWaitMs?: number; timers?: Timers };

type Deadline = { at: number; timer: unknown; fired: boolean };

export type WaystonePortfolioDeadline = {
  /** The listener was told of a check or a scan: reads when the state ends now and sets the timer to it. */
  checked: () => Promise<void>;
  /**
   * The same for a run of the portfolio, before it reads the accounts; it starts no other run. Answers whether the state
   * is current, with which the run compares what it reads afterwards; undefined after the stop.
   */
  look: () => Promise<boolean | undefined>;
  stop: () => void;
};

/**
 * The event of the one change of Waystone no write brings: a balance becomes old when the node was not checked, or its
 * outputs were not scanned, for 60 s, and nobody writes anything then (CONTRIBUTING.md, hard rule on events). The time at
 * which that happens is known beforehand, so this is a timer for exactly that time and no poll: it starts the portfolio
 * job (`start`) when the state ends, and the job computes the accounts whose holding changed.
 *
 * - The database answers the state and its end by its own clock (`waystone_portfolio_current`), and the timer runs for the
 *   difference, so the clock of this process does not matter.
 * - Every check and every scan is told (`NOTIFY waystone_portfolio_check`, or `waystone_portfolio`, which starts a run),
 *   and every run looks as well, so the timer always belongs to the newest check. A check whose notification is lost
 *   leaves an earlier timer: it starts a run that sets the next one.
 * - A check that finds another state than the last look starts the job too: it was written while the check before it still
 *   counted, so it is no change for the triggers, and committed after that had ended. When its notification is lost, a run
 *   of the interval finds the balances current again. Like every check it left a mark, by which `waystonePortfolioNet`
 *   (src/sync/waystone/waystone-portfolio-net.ts) logs it.
 * - So does a check that finds the same state as the last look, but only after the armed time has passed and before its
 *   timer fired: that time was to start the job, and the check replaces its timer. The passed timer is not cancelled; when
 *   it fires as well, the job runs once more at most.
 * - A check that finds the same state before the armed time starts nothing. A run that read another state than its look,
 *   for example past that time and without seeing the check, asks for the next run itself
 *   (src/sync/portfolio/portfolio.module.ts).
 * - Looks take their turn, so an older answer never replaces the timer of a newer one.
 *
 * The interval of the job is the safety net here too (point 6 of the rule): when a look finds that the time known
 * beforehand has passed, whatever the state is by then, and the timer for it does not fire within `deadlineWaitMs`
 * either, that is logged as a defect of the event path, whatever other looks find meanwhile.
 */
export function waystonePortfolioDeadline(
  db: Queryable,
  log: SyncLogger,
  start: () => void,
  { deadlineWaitMs = WAYSTONE_DEADLINE_WAIT_MS, timers = realTimers }: WaystonePortfolioDeadlineOptions = {},
): WaystonePortfolioDeadline {
  /** What the last look answered. */
  let known: WaystoneCurrent | undefined;
  /** The deadline whose timer has not fired. */
  let armed: Deadline | undefined;
  /** The deadlines a look found passed, which wait for their own timer, by the timer that ends the wait. */
  const waiting = new Map<unknown, Deadline>();
  let stopped = false;
  let turn: Promise<unknown> = Promise.resolve();

  const arm = ({ at, changesAt }: WaystoneCurrent): void => {
    if (armed?.at === changesAt) {
      return;
    }
    timers.clearTimeout(armed?.timer);
    armed = undefined;
    if (changesAt !== null) {
      const deadline: Deadline = { at: changesAt, timer: undefined, fired: false };
      // One millisecond more: a timer may fire within the one before its time, when the state still holds.
      deadline.timer = timers.setTimeout(
        () => {
          deadline.fired = true;
          if (armed === deadline) {
            armed = undefined;
          }
          start();
        },
        Math.min(Math.ceil(changesAt - at) + 1, LONGEST_TIMER_MS),
      );
      armed = deadline;
    }
  };

  /**
   * Leaves the timer of a passed deadline a moment more, then says that it did not fire. The deadline is no longer the
   * armed one, so what a later look arms does not end the wait.
   */
  const judge = (deadline: Deadline): void => {
    armed = undefined;
    const wait = timers.setTimeout(() => {
      waiting.delete(wait);
      if (!deadline.fired) {
        timers.clearTimeout(deadline.timer);
        log.warn(WAYSTONE_DEADLINE_MISSED);
      }
    }, deadlineWaitMs);
    waiting.set(wait, deadline);
  };

  const take = async (byRun: boolean): Promise<boolean | undefined> => {
    const state = await readWaystoneCurrent(db);
    if (stopped || state === undefined) {
      return undefined;
    }
    const changed = known !== undefined && known.current !== state.current;
    // Its timer is still pending, and the run it was to start is due also when this look finds the state as before.
    const passed = armed !== undefined && armed.at <= state.at ? armed : undefined;
    known = state;
    if (!byRun && (changed || passed !== undefined)) {
      start();
    }
    if (passed !== undefined) {
      judge(passed);
    }
    arm(state);
    return state.current;
  };

  const look = (byRun: boolean): Promise<boolean | undefined> => {
    const mine = turn.then(() => take(byRun));
    turn = mine.catch(() => undefined);
    return mine;
  };

  return {
    checked: async () => {
      try {
        await look(false);
      } catch (error) {
        // The timer of the check before stays: it starts a run, which looks again.
        log.warn('state of Waystone not read after a check', { error });
      }
    },
    look: () => look(true),
    stop: () => {
      stopped = true;
      timers.clearTimeout(armed?.timer);
      armed = undefined;
      waiting.forEach((deadline, wait) => {
        timers.clearTimeout(wait);
        timers.clearTimeout(deadline.timer);
      });
      waiting.clear();
    },
  };
}
