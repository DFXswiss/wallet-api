import type { Queryable } from '../database';
import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';
import { WaystoneCurrent, waystoneCurrent } from './waystone-portfolio-source';

/**
 * The log line of the changes of Waystone a run of the portfolio found and whose notification did not arrive, with their
 * number: the accounts with a change, and one for the state of the node and the scan.
 */
export const WAYSTONE_CHANGE_MISSED = 'change of Waystone found by the portfolio without its notification';
/** How long the notification of a change a run has found may still arrive before the change is logged as missed. */
export const WAYSTONE_CHANGE_WAIT_MS = 2_000;

export type WaystonePortfolioNetOptions = { waitMs?: number; timers?: Timers };

/** An account as the net compares it: the key of what the database announces of it, none without a live address. */
type Announced = { announcedKey?: string };

export type WaystonePortfolioNet = {
  /** The listener received a notification. */
  notified: () => void;
  /** The listener has connected: the run that follows catches up with what was sent while nothing listened. */
  connected: () => void;
  /** Reads the keys of all accounts with `read`, and judges what changed since the last time. */
  judged: <K extends Announced>(db: Queryable, read: () => Promise<Map<string, K>>) => Promise<Map<string, K>>;
  stop: () => void;
};

/**
 * The safety net of the event `waystone_portfolio` (CONTRIBUTING.md, hard rule on events, point 6). The event path is the
 * notification of a write, which starts the portfolio job at once; the interval of the job only finds what was lost. So
 * every run compares what it reads of Waystone with what the run before read, and a change no notification announced is
 * logged as a defect of the event path, without naming an account, an address or an amount.
 *
 * - Compared is only what a write changes: the address, the outputs and the proof of the scan of each account, and whether
 *   the node and the last scan count. That they are missing for more than 60 s is no write and has no event, so a state
 *   that only grew old is no lost event; one that is current again is a write. An account that is gone sends none either.
 * - A notification names no change, and the run it starts reads everything. So it stands for every change found by the next
 *   read, also for one before it whose own notification was lost: that one is not logged.
 * - A change found without a notification waits: a run can read it between the commit and the arrival of the notification.
 *   If none arrives within `waitMs`, it is logged, once.
 * - The first read has nothing to compare with, and the one after a connect of the listener is the catch-up of the event
 *   path; the lost connection is logged by the listener. Runs while the connection is down are judged like every other.
 */
export function waystonePortfolioNet(
  log: SyncLogger,
  { waitMs = WAYSTONE_CHANGE_WAIT_MS, timers = realTimers }: WaystonePortfolioNetOptions = {},
): WaystonePortfolioNet {
  /** The notifications and connects so far, and how many of them a finished read has used up. */
  let events = 0;
  let used = 0;
  let before: { state: WaystoneCurrent; keys: Map<string, string> } | undefined;
  const waiting = new Set<unknown>();

  const forget = (): void => {
    waiting.forEach((handle) => timers.clearTimeout(handle));
    waiting.clear();
  };
  const wait = (changes: number): void => {
    const handle = timers.setTimeout(() => {
      waiting.delete(handle);
      log.warn(WAYSTONE_CHANGE_MISSED, { changes });
    }, waitMs);
    waiting.add(handle);
  };

  return {
    notified: () => {
      events += 1;
      forget();
    },
    connected: () => {
      events += 1;
    },
    judged: async (db, read) => {
      // An event that comes during the read may be of a later change, so it also stands for the next read.
      const begun = events;
      const state = await waystoneCurrent(db);
      const accounts = await read();
      const keys = new Map<string, string>();
      for (const [account, { announcedKey }] of accounts) {
        if (announcedKey !== undefined) {
          keys.set(account, announcedKey);
        }
      }
      if (before && events === used) {
        const last = before;
        const changed = [...keys].filter(([account, key]) => last.keys.get(account) !== key).length;
        const written = state.usable !== last.state.usable || (state.current && !last.state.current);
        const changes = changed + Number(written);
        if (changes > 0) {
          wait(changes);
        }
      }
      used = begun;
      before = { state, keys };
      return accounts;
    },
    stop: forget,
  };
}
