import type { Queryable } from '../database';
import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';
import { WaystoneCurrent, readWaystoneCurrent } from './waystone-portfolio-source';

/** The log line of a passed deadline a run of the portfolio found although its timer did not announce it. */
export const WAYSTONE_DEADLINE_MISSED = 'end of the current state of Waystone found by the portfolio without its timer';
/** How long the timer of a deadline a run has found passed may still fire before the deadline is logged as missed. */
export const WAYSTONE_DEADLINE_WAIT_MS = 2_000;
/** Node fires a longer timer at once; only a clock that was set back by weeks asks for one. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;

export type WaystonePortfolioDeadlineOptions = { deadlineWaitMs?: number; timers?: Timers };

export type WaystonePortfolioDeadline = {
  /** The listener was told of a check or a scan: reads when the state ends now and sets the timer to it. */
  checked: () => Promise<void>;
  /** The same for a run of the portfolio, before it reads the accounts; also judges a deadline that passed. */
  look: () => Promise<void>;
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
 *   and every run looks as well, so the timer always belongs to the newest check. A check whose notification is lost only
 *   leaves an earlier timer: it starts a run that changes nothing and sets the next one.
 * - A check that finds another state than the last look starts the job too: it was written while the check before it still
 *   counted, so it is no change for the triggers, and committed after that had ended.
 * - Looks take their turn, so an older answer never replaces the timer of a newer one.
 *
 * The interval of the job is the safety net here too (point 6 of the rule): when a run finds that the state ended and the
 * timer for it does not fire within `deadlineWaitMs` either, that is logged as a defect of the event path.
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
  let armed: { at: number; timer: unknown } | undefined;
  /** The timers that end the wait for a deadline a run found passed. */
  const waiting = new Set<unknown>();
  let stopped = false;
  let turn: Promise<unknown> = Promise.resolve();

  const arm = ({ at, changesAt }: WaystoneCurrent): void => {
    if (armed?.at === changesAt) {
      return;
    }
    timers.clearTimeout(armed?.timer);
    armed = undefined;
    if (changesAt !== null) {
      const deadline = { at: changesAt, timer: undefined as unknown };
      // One millisecond more: a timer may fire within the one before its time, when the state still holds.
      deadline.timer = timers.setTimeout(
        () => {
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

  /** Leaves the timer of a passed deadline a moment more, then says that it did not fire. */
  const judge = (deadline: { at: number; timer: unknown }): void => {
    const wait = timers.setTimeout(() => {
      waiting.delete(wait);
      if (armed === deadline) {
        timers.clearTimeout(deadline.timer);
        armed = undefined;
        log.warn(WAYSTONE_DEADLINE_MISSED);
      }
    }, deadlineWaitMs);
    waiting.add(wait);
  };

  const take = async (byRun: boolean): Promise<void> => {
    const state = await readWaystoneCurrent(db);
    if (stopped || state === undefined) {
      return;
    }
    const changed = known !== undefined && known.current !== state.current;
    known = state;
    if (changed && !byRun) {
      start();
    }
    if (changed && byRun && armed !== undefined && armed.at <= state.at && state.changesAt === null) {
      judge(armed);
    } else {
      arm(state);
    }
  };

  const look = (byRun: boolean): Promise<void> => {
    const mine = turn.then(() => take(byRun));
    turn = mine.catch(() => undefined);
    return mine;
  };

  return {
    checked: () =>
      // The timer of the check before stays: it starts a run, which looks again.
      look(false).catch((error) => log.warn('state of Waystone not read after a check', { error })),
    look: () => look(true),
    stop: () => {
      stopped = true;
      timers.clearTimeout(armed?.timer);
      armed = undefined;
      waiting.forEach((timer) => timers.clearTimeout(timer));
      waiting.clear();
    },
  };
}
