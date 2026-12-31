import { WAYSTONE_WORK_KINDS, WaystoneWorkKind, workOf } from '../../waystone/live/live-config';
import type { SyncLogger } from '../logger';
import { WaystoneStopped } from './waystone-http';

/**
 * What the event path tells apart: the work wallet-api stores, the blocks of the node, and the refusals of the submission
 * queue, which nothing announces.
 */
export type WaystoneKind = WaystoneWorkKind | 'block' | 'rejection';

/**
 * What one run tells `WaystoneWake` about its work. Blocks are named by their hash, in the order of their chain, so a
 * block of which the job knows covers the ones named before it.
 */
export type WaystoneRun = {
  /** Open work of a kind the run sees, by id; an id the run before did not leave is news. */
  open(kind: WaystoneKind, ids: Iterable<string>): void;
  /** Work the run itself opened: no news for this run or the next. */
  opened(kind: WaystoneKind, ids: Iterable<string>): void;
  /** What the run left of a kind, instead of what it found and opened: anything else is news for the next run. */
  left(kind: WaystoneKind, ids: Iterable<string>): void;
  /** News beside the open work, by id. */
  found(kind: WaystoneKind, ids: Iterable<string>): void;
  /** Blocks the run saw only at its end: their event may still be on its way, so the next run judges them. */
  late(hashes: Iterable<string>): void;
  /** Work is left that waits for nothing: the next run starts right after this one. */
  again(): void;
  /** Work is left that may go on in `ms` milliseconds: a run starts then, not only with the next interval. */
  after(ms: number): void;
  /** Work is left that something refused which may be back any moment: the next run starts after the backoff. */
  retry(): void;
};

/** The news of a run by kind, in the order it saw them; a kind without any was looked at. */
type WaystoneNews = ReadonlyMap<WaystoneKind, readonly string[]>;

/** The pause before the run after one that did not get through or asked for a retry; doubled up to the maximum. */
export const RETRY_MIN_MS = 500;
export const RETRY_MAX_MS = 5_000;

/** A block hash as the node writes it. */
const BLOCK_HASH = /^[0-9a-f]{64}$/;

const merge = <K>(map: Map<K, Set<string>>, kind: K, ids: Iterable<string>) =>
  map.set(kind, new Set([...(map.get(kind) ?? []), ...ids]));

/**
 * The event path into a Waystone job (docs/sync-service.md, "Events of the Waystone jobs"): a `NOTIFY` of wallet-api
 * and a new tip of the node wake the job, which then runs at once. The interval of the job is only the safety net
 * beside it, so every run is judged, whatever started it: news that no event announced is logged as a defect of the event
 * path, also when the run does not get through.
 *
 * An event announces only what it names, whenever it arrives: a notification one piece of work by its kind and id, a tip
 * the block of its hash and the ones below it. So an event of one kind never covers news of another, nor other news of
 * its own kind. Only two moments announce work without its name: the start of the process, for the first run, and a new
 * connection of the listener (`connected`), for the run that begins after it; whatever was stored before had nobody to
 * tell. Both are signals inside the process. What comes from outside must name its work: an event that names nothing the
 * service knows still starts a run, covers nothing, and is itself logged as a defect of the event path.
 */
export class WaystoneWake {
  /** The runs begun so far; an event keeps the number, so a run can tell what came before it. */
  private runs = 0;
  /** The announced ids of each kind, until a run that began later has looked at the kind. */
  private readonly announced = new Map<WaystoneKind, Map<string, number>>();
  /** The kinds announced without a name, for the runs that begin later, until one has looked at the kind. */
  private readonly unnamed = new Map<WaystoneKind, number>();
  /** The open work the last finished run left, by kind. */
  private known = new Map<WaystoneKind, Set<string>>();
  /** The news of the runs since then that did not get through, by kind: announced or logged already. */
  private readonly carried = new Map<WaystoneKind, Set<string>>();
  /** The blocks the next run that looks at the chain judges with its own. */
  private late: string[] = [];
  /** The one run planned for the end of a wait. */
  private timer: NodeJS.Timeout | undefined;
  /** The next try of a run that left its work open, and the pause before the one after it. */
  private retry: NodeJS.Timeout | undefined;
  private retryMs = RETRY_MIN_MS;
  private stopped = false;

  /** Without a trigger and a log (a job run by hand) nothing is woken and nothing is logged. */
  constructor(
    private readonly trigger: () => void = () => undefined,
    private readonly log?: SyncLogger,
  ) {
    this.announceUnnamed([...WAYSTONE_WORK_KINDS, 'block']);
  }

  /** Starts a run and announces nothing (the node is lost: its state changes at once). */
  wake(): void {
    this.trigger();
  }

  /** The listener has a new connection and says so itself: no payload of a notification stands for it. */
  connected(): void {
    this.announceUnnamed(WAYSTONE_WORK_KINDS);
    this.trigger();
  }

  /** The notification of stored work. */
  work(payload: string): void {
    const work = workOf(payload);
    if (work) {
      this.announce(work.kind, work.id);
    } else {
      this.nameless('notification', payload);
    }
    this.trigger();
  }

  /** A new tip of the node. */
  block(hash: string): void {
    if (BLOCK_HASH.test(hash)) {
      this.announce('block', hash);
    } else {
      this.nameless('block', hash);
    }
    this.trigger();
  }

  /** Forgets the planned runs and plans no other. */
  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.retry);
  }

  private announce(kind: WaystoneKind, id: string): void {
    this.announced.set(kind, (this.announced.get(kind) ?? new Map<string, number>()).set(id, this.runs));
  }

  /** Logs an event that names nothing. Only its length: any sender may have written it. */
  private nameless(event: 'notification' | 'block', text: string): void {
    this.log?.warn('waystone event path failed: an event names nothing the service knows', {
      event,
      length: text.length,
    });
  }

  private announceUnnamed(kinds: readonly WaystoneKind[]): void {
    kinds.forEach((kind) => this.unnamed.set(kind, this.runs));
  }

  /** Plans the run for `at` instead of an earlier plan: a run names every wait it still finds. It is no event. */
  private plan(at: number | undefined): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (at !== undefined && !this.stopped) {
      this.timer = setTimeout(() => this.trigger(), Math.max(1, at - Date.now()));
      this.timer.unref();
    }
  }

  /** Plans the next try while work is open; it is no event, so it announces nothing. */
  private tryAgain(open: boolean): void {
    clearTimeout(this.retry);
    if (!open) {
      this.retryMs = RETRY_MIN_MS;
    } else if (!this.stopped) {
      this.retry = setTimeout(() => this.trigger(), this.retryMs);
      this.retry.unref();
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    }
  }

  /** The news nothing announced and no run before logged. The announcement of a block covers the ones before it. */
  private missed(kind: WaystoneKind, news: readonly string[]): string[] {
    const covered = news.map((id) => this.announced.get(kind)?.has(id) || this.carried.get(kind)?.has(id) || false);
    return kind === 'block' ? news.slice(covered.lastIndexOf(true) + 1) : news.filter((_id, index) => !covered[index]);
  }

  /**
   * The blocks nothing announced: those the run before saw late and the ones of this run. When it saw blocks late itself,
   * only the former are judged now; the others wait for the next run, which may know the event of a block above them.
   */
  private missedBlocks(news: readonly string[], late: readonly string[]): string[] {
    const waited = new Set(this.late);
    const missed = this.missed('block', [...this.late, ...news, ...late]);
    this.late = late.length > 0 ? missed.filter((hash) => !waited.has(hash)) : [];
    return late.length > 0 ? missed.filter((hash) => waited.has(hash)) : missed;
  }

  /** Logs the kinds of which the run found news that no event announced. */
  private judge(unnamed: ReadonlySet<WaystoneKind>, news: WaystoneNews, late: readonly string[]): void {
    const found: string[] = [];
    for (const [kind, ids] of news) {
      const named = unnamed.has(kind) ? [] : ids;
      const missed = kind === 'block' ? this.missedBlocks(named, late) : this.missed(kind, named);
      if (missed.length > 0) {
        found.push(kind);
      }
    }
    if (found.length > 0) {
      this.log?.warn('waystone event path failed: the interval found what no event announced', { found: found.sort() });
    }
  }

  /** Keeps the news of a run that did not get through, because the next one finds it again. Late blocks still wait. */
  private carry(news: WaystoneNews): void {
    for (const [kind, ids] of news) {
      const judged = kind === 'block' ? ids.filter((hash) => !this.late.includes(hash)) : ids;
      merge(this.carried, kind, judged);
    }
  }

  /**
   * Forgets the announcements the run has used up: of a kind it looked at, or of every kind when it got through, the ones
   * that came before it, and the named ones it found. The others are for a later run, as are those of late blocks.
   */
  private settle(run: number, done: boolean, news: WaystoneNews, late: readonly string[]): void {
    for (const [kind, before] of this.unnamed) {
      if (before < run && (done || news.has(kind))) {
        this.unnamed.delete(kind);
      }
    }
    for (const [kind, ids] of this.announced) {
      const found = new Set(news.get(kind));
      for (const [id, before] of ids) {
        const used = found.has(id) || (before < run && (done || news.has(kind)));
        if (used && !late.includes(id)) {
          ids.delete(id);
        }
      }
    }
  }

  /**
   * One run of the job; `work` answers whether it got through. Otherwise (the node is away, another process holds the
   * lock, an error) its news stays announced, or logged, for the run that works it off. Then, and when the run asks for a
   * retry, the next one starts after the backoff. A run the stop of the service ended is no failure of the job.
   */
  async run(work: (run: WaystoneRun) => Promise<boolean>): Promise<void> {
    const number = ++this.runs;
    /** The kinds announced without a name before this run. */
    const unnamed = new Set(this.unnamed.keys());
    const known = new Map<WaystoneKind, Set<string>>();
    /** What the run opened itself. */
    const own = new Map<WaystoneKind, Set<string>>();
    const news = new Map<WaystoneKind, string[]>();
    const late: string[] = [];
    const old = (kind: WaystoneKind, id: string) => this.known.get(kind)?.has(id) || own.get(kind)?.has(id) || false;
    const look = (kind: WaystoneKind, ids: Iterable<string>) => {
      const seen = [...ids];
      const fresh =
        kind === 'block'
          ? seen.slice(seen.map((id) => old(kind, id)).lastIndexOf(true) + 1)
          : seen.filter((id) => !old(kind, id));
      news.set(kind, [...(news.get(kind) ?? []), ...fresh]);
    };
    let again = false;
    let later = false;
    let at: number | undefined;
    let done = false;
    try {
      done = await work({
        open: (kind, ids) => {
          const now = new Set(ids);
          look(kind, now);
          merge(known, kind, now);
        },
        opened: (kind, ids) => {
          const now = new Set(ids);
          merge(own, kind, now);
          merge(known, kind, now);
        },
        left: (kind, ids) => known.set(kind, new Set(ids)),
        found: look,
        late: (hashes) => {
          look('block', []);
          late.push(...[...hashes].filter((hash) => !old('block', hash) && !known.get('block')?.has(hash)));
        },
        again: () => (again = true),
        after: (ms) => (at = Math.min(at ?? Infinity, Date.now() + ms)),
        retry: () => (later = true),
      });
    } catch (error) {
      if (!(error instanceof WaystoneStopped)) {
        throw error;
      }
      this.log?.info('waystone run ended by the stop of the service');
    } finally {
      this.judge(unnamed, news, late);
      this.settle(number, done, news, late);
      if (!done) {
        this.carry(news);
      }
      this.tryAgain(!done || later);
    }
    if (!done) {
      return;
    }
    this.known = known;
    this.carried.clear();
    this.plan(at);
    if (again) {
      this.trigger();
    }
  }
}
