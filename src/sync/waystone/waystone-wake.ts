import { WAYSTONE_WORK_KINDS, WaystoneWorkKind, workOf } from '../../waystone/live/live-config';
import { Timers, realTimers } from '../job-runner';
import type { SyncLogger } from '../logger';
import { WaystoneStopped } from './waystone-http';

/**
 * What the event path tells apart: the work wallet-api stores, the blocks of the node, and the refusals of the submission
 * queue, which nothing announces.
 */
export type WaystoneKind = WaystoneWorkKind | 'block' | 'rejection';

/** A block whose header the run has read, with the hash that header names as the block before it (none for genesis). */
export type WaystoneBlockLink = { hash: string; previousblockhash?: string };

/** What one run tells `WaystoneWake` about its work. Blocks are named by their hash. */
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
  /**
   * Blocks the run read. Only these links prove that one block is below another; neither a height nor the order in which
   * blocks are named does.
   */
  link(blocks: Iterable<WaystoneBlockLink>): void;
  /** The run read the chain only to a block below this tip: its blocks are judged by the run that gets up to the tip. */
  behind(tip: string): void;
  /** The run does not look at these kinds: their events and their open work are for the next run that does. */
  skip(kinds: readonly WaystoneKind[]): void;
  /**
   * The ids of a kind the events before this run named and no run has worked off; null when the kind was announced without
   * a name, so only a look at all of it finds what came.
   */
  announced(kind: WaystoneKind): string[] | null;
  /** The announced work of a skipped kind the run worked off after all: known from now on, and announced no more. */
  took(kind: WaystoneKind, ids: readonly string[]): void;
  /** Work is left that waits for nothing: the next run starts right after this one (after the distance of the pace). */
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

/**
 * The least time between the end of a run of the shared job and the next one. An event after a quiet time starts its run
 * at once; under steady events each one still starts its run well within a second.
 */
export const WAKE_DISTANCE_MS = 500;

/** The pace of the runs: without a distance each starts at once. `now` is a monotonic time in milliseconds. */
export type WakePace = { distanceMs?: number; now?: () => number; timers?: Timers };

/** The links between blocks `WaystoneWake` keeps at most; the oldest go first. */
const MAX_LINKS = 10_000;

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
 * the block of its hash and the ones below it, to which the previous-block hashes of the blocks the runs read lead from
 * there. A block that was replaced is below no block of the other chain, so the event of its replacement does not cover
 * it. So an event of one kind never covers news of another, nor other news of its own kind. A log is all a missed event
 * leads to: each run reads everything again from what is stored and what the node has, whatever started it.
 *
 * Only two moments announce work without its name: the start of the process, for the first run, and a new connection of
 * the listener (`connected`), for the run that begins after it; whatever was stored before had nobody to tell. Both are
 * signals inside the process. What comes from outside must name its work: an event that names nothing the service knows
 * still starts a run, covers nothing, and is itself logged as a defect of the event path.
 *
 * Any number of events cause one run, at least `distanceMs` after the end of the last one, so steady registrations never
 * run the job back to back. An event during a run starts one after it.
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
  /** The block before each block the runs read. */
  private readonly parents = new Map<string, string>();
  /** The one run planned for the end of a wait. */
  private timer: unknown;
  /** The next try of a run that left its work open, and the pause before the one after it. */
  private retry: unknown;
  private retryMs = RETRY_MIN_MS;
  /** The start for work behind the last run (`wakeIn`). */
  private behind: unknown;
  private stopped = false;
  private running = false;
  /** Something asked for a run while one was under way. */
  private wanted = false;
  /** The job was triggered and its run has not begun: another trigger would only add a second run behind it. */
  private asked = false;
  /** The end of the last run (`now`). */
  private endedAt = -Infinity;
  /** The start that waits for the distance to the last run. */
  private starting: unknown;
  private readonly distanceMs: number;
  private readonly now: () => number;
  private readonly timers: Timers;

  /** Without a trigger and a log (a job run by hand) nothing is woken and nothing is logged. */
  constructor(
    private readonly trigger?: () => void,
    private readonly log?: SyncLogger,
    { distanceMs = 0, now = () => performance.now(), timers = realTimers }: WakePace = {},
  ) {
    this.distanceMs = distanceMs;
    this.now = now;
    this.timers = timers;
    this.announceUnnamed([...WAYSTONE_WORK_KINDS, 'block']);
  }

  /** Whether events start runs of the job, so a run may leave work to a later one; false for a job run by hand. */
  get paced(): boolean {
    return this.trigger !== undefined;
  }

  /** Starts a run: now, once the distance to the last run has passed, or after the one under way. */
  private start(): void {
    const { trigger } = this;
    if (this.running) {
      this.wanted = true;
      return;
    }
    if (!trigger || this.stopped || this.asked || this.starting !== undefined) {
      return;
    }
    const begin = () => {
      this.starting = undefined;
      this.asked = true;
      trigger();
    };
    const wait = this.endedAt + this.distanceMs - this.now();
    if (wait <= 0) {
      begin();
    } else {
      this.starting = this.timers.setTimeout(begin, wait);
    }
  }

  /** Starts a run and announces nothing (the node is lost: its state changes at once). */
  wake(): void {
    this.start();
  }

  /** As `wake`, in `ms` milliseconds, for work behind the last run that has to wait; a run that begins before takes it up. */
  wakeIn(ms: number): void {
    this.timers.clearTimeout(this.behind);
    if (!this.stopped) {
      this.behind = this.timers.setTimeout(() => this.start(), ms);
    }
  }

  /** The listener has a new connection and says so itself: no payload of a notification stands for it. */
  connected(): void {
    this.announceUnnamed(WAYSTONE_WORK_KINDS);
    this.start();
  }

  /** The notification of stored work. */
  work(payload: string): void {
    const work = workOf(payload);
    if (work) {
      this.announce(work.kind, work.id);
    } else {
      this.nameless('notification', payload);
    }
    this.start();
  }

  /** A new tip of the node. */
  block(hash: string): void {
    if (BLOCK_HASH.test(hash)) {
      this.announce('block', hash);
    } else {
      this.nameless('block', hash);
    }
    this.start();
  }

  /** Forgets the planned runs and plans no other. */
  stop(): void {
    this.stopped = true;
    this.timers.clearTimeout(this.timer);
    this.timers.clearTimeout(this.retry);
    this.timers.clearTimeout(this.starting);
    this.timers.clearTimeout(this.behind);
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
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (at !== undefined && !this.stopped) {
      this.timer = this.timers.setTimeout(() => this.start(), Math.max(1, at - Date.now()));
    }
  }

  /** Plans the next try while work is open; it is no event, so it announces nothing. */
  private tryAgain(open: boolean): void {
    this.timers.clearTimeout(this.retry);
    if (!open) {
      this.retryMs = RETRY_MIN_MS;
    } else if (!this.stopped) {
      this.retry = this.timers.setTimeout(() => this.start(), this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    }
  }

  private keepLinks(blocks: Iterable<WaystoneBlockLink>): void {
    for (const { hash, previousblockhash } of blocks) {
      if (previousblockhash !== undefined) {
        this.parents.set(hash, previousblockhash);
      }
    }
    for (const oldest of this.parents.keys()) {
      if (this.parents.size <= MAX_LINKS) {
        break;
      }
      this.parents.delete(oldest);
    }
  }

  /** The blocks the events cover: each one named, and every block its previous-block hashes lead to. */
  private announcedBlocks(): ReadonlySet<string> {
    const covered = new Set<string>();
    for (const named of this.announced.get('block')?.keys() ?? []) {
      let hash: string | undefined = named;
      while (hash !== undefined && !covered.has(hash)) {
        covered.add(hash);
        hash = this.parents.get(hash);
      }
    }
    return covered;
  }

  /** The news nothing announced and no run before logged. */
  private missed(kind: WaystoneKind, news: readonly string[]): string[] {
    const announced = kind === 'block' ? this.announcedBlocks() : new Set(this.announced.get(kind)?.keys());
    return news.filter((id) => !announced.has(id) && !this.carried.get(kind)?.has(id));
  }

  /**
   * The blocks nothing announced: those the run before saw late and the ones of this run. When it saw blocks late itself,
   * only the former are judged now; the others wait for the next run, which may know the event of a block above them. All
   * of them wait while the scan is behind the tip: the links from the tip down to them are not read yet.
   */
  private missedBlocks(news: readonly string[], late: readonly string[], behind: boolean): string[] {
    const waited = new Set(this.late);
    const missed = this.missed('block', [...new Set([...this.late, ...news, ...late])]);
    if (behind) {
      this.late = missed;
      return [];
    }
    this.late = late.length > 0 ? missed.filter((hash) => !waited.has(hash)) : [];
    return late.length > 0 ? missed.filter((hash) => waited.has(hash)) : missed;
  }

  /** Logs the kinds of which the run found news that no event announced. */
  private judge(
    unnamed: ReadonlySet<WaystoneKind>,
    news: WaystoneNews,
    late: readonly string[],
    behind: boolean,
  ): void {
    const found: string[] = [];
    for (const [kind, ids] of news) {
      const named = unnamed.has(kind) ? [] : ids;
      const missed = kind === 'block' ? this.missedBlocks(named, late, behind) : this.missed(kind, named);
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
   * that came before it, and the named ones it found. The others are for a later run, as are those of late blocks, those
   * of all blocks while the scan is behind the tip, and those of the kinds it did not look at (`skipped`).
   */
  private settle(
    run: number,
    done: boolean,
    news: WaystoneNews,
    late: readonly string[],
    behind: boolean,
    skipped: ReadonlySet<WaystoneKind>,
  ): void {
    for (const [kind, before] of this.unnamed) {
      if (!skipped.has(kind) && before < run && (done || news.has(kind))) {
        this.unnamed.delete(kind);
      }
    }
    for (const [kind, ids] of this.announced) {
      if (skipped.has(kind) || (kind === 'block' && behind)) {
        continue;
      }
      const found = new Set(news.get(kind));
      for (const [id, before] of ids) {
        const used = found.has(id) || (before < run && (done || news.has(kind)));
        if (used && !late.includes(id)) {
          ids.delete(id);
        }
      }
    }
  }

  /** Forgets the announcements of the work a run took; one that came again under the run is for the next one. */
  private forgetTaken(kind: WaystoneKind, taken: ReadonlySet<string>, run: number): void {
    for (const [id, before] of this.announced.get(kind) ?? []) {
      if (taken.has(id) && before < run) {
        this.announced.get(kind)?.delete(id);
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
    // This run takes up every event so far, whoever started it.
    this.timers.clearTimeout(this.starting);
    this.timers.clearTimeout(this.behind);
    this.starting = undefined;
    this.asked = false;
    this.running = true;
    const skipped = new Set<WaystoneKind>();
    /** The kinds announced without a name before this run. */
    const unnamed = new Set(this.unnamed.keys());
    const known = new Map<WaystoneKind, Set<string>>();
    /** What the run opened itself. */
    const own = new Map<WaystoneKind, Set<string>>();
    const news = new Map<WaystoneKind, string[]>();
    const late: string[] = [];
    /** What the run worked off of the kinds it skipped. */
    const taken = new Map<WaystoneKind, Set<string>>();
    let behind = false;
    const old = (kind: WaystoneKind, id: string) => this.known.get(kind)?.has(id) || own.get(kind)?.has(id) || false;
    const look = (kind: WaystoneKind, ids: Iterable<string>) => {
      const fresh = [...ids].filter((id) => !old(kind, id));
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
        link: (blocks) => this.keepLinks(blocks),
        behind: (tip) => {
          look('block', []);
          behind = true;
          if (unnamed.has('block')) {
            // The start of the process covers the chain its first run found, also the part the next runs read.
            this.announce('block', tip);
          }
        },
        skip: (kinds) => kinds.forEach((kind) => skipped.add(kind)),
        announced: (kind) =>
          unnamed.has(kind)
            ? null
            : [...(this.announced.get(kind) ?? [])].flatMap(([id, before]) => (before < number ? [id] : [])),
        took: (kind, ids) => merge(taken, kind, ids),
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
      this.judge(unnamed, news, late, behind);
      this.settle(number, done, news, late, behind, skipped);
      if (done) {
        skipped.forEach((kind) => merge(known, kind, this.known.get(kind) ?? []));
        taken.forEach((ids, kind) => {
          merge(known, kind, ids);
          this.forgetTaken(kind, ids, number);
        });
        this.known = known;
        [...this.carried.keys()].filter((kind) => !skipped.has(kind)).forEach((kind) => this.carried.delete(kind));
        this.plan(at);
      } else {
        this.carry(news);
      }
      this.tryAgain(!done || later);
      this.running = false;
      this.endedAt = this.now();
      const next = this.wanted || (done && again);
      this.wanted = false;
      if (next) {
        this.start();
      }
    }
  }
}
