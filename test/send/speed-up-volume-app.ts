import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { readdirSync, readFileSync } from 'node:fs';
import { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Profiler } from 'node:inspector';
import { Session } from 'node:inspector/promises';
import { createRequire } from 'node:module';
import { relative } from 'node:path';
import { constants as perfConstants, performance, PerformanceObserver } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { MempoolAncestor } from '../../src/bitcoin/package-fee';
import { PrepareCheckLimiter } from '../../src/bitcoin/prepare-check-limiter';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { UltraSignatureLimiter } from '../../src/bitcoin/ultra/ultra-signature-limiter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE } from '../../src/database/database-roles';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

// The app of test/send/bitcoin-speed-up-volume.db-spec.ts, in a process of its own: the spec starts it with
// `child_process.fork` and the repository's ts-node, so the service runs with the heap of the service alone, without
// jest and its compiler in the process (docs/response-time-rule.md, section 2, counts every wait inside the service, the event
// loop's too). It boots AppModule as bitcoin-speed-up-accounts.http.db-spec.ts does, with `bitcoinSpeedUp` on (off with
// SPEED_UP_BASELINE=1, the baseline of `POST account`) and `transactionPasskeyConfirmation` off (its switch:
// `src/config/environments/<env>.ts`; the confirmation check of `POST submit` is therefore not timed), the budgets of
// prepare, its check and submit replaced (one map lookup each; the runs would use them up) and BitcoinSendService built without the
// stored prices, so prepare reads none. It times every request from the HTTP server's `request` event (request line and
// headers received) to the response's `finish` event (last byte handed to the transport), times the reads of the store
// the spec names in this process as well, and answers the spec over IPC. Run only by that spec; not a test itself.

const REGTEST = 'BitcoinRegtest';

type Message = { id: number; type: string; [key: string]: unknown };
type Runner = { query: (sql: string, parameters?: unknown[]) => Promise<any> };

function roleUrl(role: string): string {
  const url = new URL(process.env.DATABASE_URL as string);
  url.searchParams.set('options', `-c role=${role}`);
  return url.toString();
}

// The split of every timed request and read, recorded always (not only on demand), so that a slow one explains itself.
// What each figure is:
// - wallMs: the time the bound is held to: for a request from the first statement of the HTTP server's `request`
//   listener to the first statement of the response's `finish` listener (the opening samples below are taken after
//   the start, so their time is inside the measured time; the closing ones after the end); for a read likewise.
// - processCpuMs: CPU time of this whole process in the window (`process.cpuUsage`, user and system), its helper
//   threads included (the figure does not say what they run).
// - mainThreadCpuMs: CPU time of the main thread alone (`process.threadCpuUsage`), whatever runs on it.
// - gc: every garbage collection of this process that overlaps the window, as `perf_hooks` reports it: its `kind`
//   (`detail.kind`, one of `perf_hooks.constants.NODE_PERFORMANCE_GC_*`; named by `GC_KINDS` below), its `flags`
//   (`detail.flags`, a bit set of the `NODE_PERFORMANCE_GC_FLAGS_*` constants) and its milliseconds inside the window.
//   These are the entries `perf_hooks` reports, nothing more; the CPU time of the process' other threads is only in
//   processCpuMs and in `scheduler`.
// - databaseMs, statements: the round trips of the statements this process sent through the pg driver that ended in
//   the window, summed, and their number: Postgres' work, the transfer, and any time Postgres waited for a core.
// - notOnMainThreadOrDatabaseMs: wallMs less mainThreadCpuMs less databaseMs: time the request neither ran on the main
//   thread nor waited for Postgres, that is waiting for the core (to helper threads, other processes or the host) or for
//   anything else; slightly negative when the two overlap.
// - machine: deltas over the window of the `cpu` line of /proc/stat (user, nice, system, idle, iowait, irq, softirq,
//   steal; in clock ticks of 10 ms each, so only coarse for one request) and of the `some total` of /proc/pressure/cpu
//   (microseconds in which some runnable task of the machine waited for a CPU; absent where the kernel has no PSI).
// - scheduler: who had the core, per task of the kernel, from /proc/<task>/schedstat (time run on a CPU, time spent
//   runnable waiting for one), as deltas over the window in ms: this process' main thread (`app main thread`) and its
//   other threads summed (`app other threads`; what they run is not recorded), the spec's process with all its threads
//   (`test process`: jest, the client of the requests), and, when Postgres runs on
//   this machine, each process of it summed by its role (`postgres backend`, `postgres checkpointer`, `postgres
//   autovacuum worker`, ...). Other processes of the machine are not in it: reading all of them for every window
//   raised the medians of the baseline by about 0.5 ms; their time is only in `machine` (`user`: processes at a nice
//   of 0 or below, `nice`: processes at a positive nice, `system`: the kernel). A task that ended inside the window is
//   missing, one that started inside it counts from its start. Null where /proc has no schedstat.
// - slowestStatement: of the statements that ended in the window, the one with the longest round trip: its ms and the
//   first 100 characters of its text, whitespace folded. Recorded for every timed request and read; the spec prints it
//   and fails on no time.
// The /proc files are read synchronously right after the start and right after the end of the window.
type Window = {
  start: number;
  cpu: NodeJS.CpuUsage;
  thread: NodeJS.CpuUsage;
  databaseMs: number;
  statements: number;
  stat: number[] | null;
  pressure: number | null;
  tasks: Map<string, [number, number]> | null;
};
type Split = {
  wallMs: number;
  processCpuMs: number;
  mainThreadCpuMs: number;
  gc: { kind: number; name: string; flags: number; ms: number }[];
  databaseMs: number;
  statements: number;
  notOnMainThreadOrDatabaseMs: number;
  machine: { stat: Record<string, number> | null; pressureSomeUs: number | null };
  scheduler: Record<string, { runMs: number; waitMs: number }> | null;
  slowestStatement: { ms: number; text: string } | null;
};
const STAT_FIELDS = ['user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal'];
const database = { ms: 0, statements: 0 };
/** The last statements sent through the pg driver: when each ended, its round trip, its text. */
const statementLog: { end: number; ms: number; text: unknown }[] = [];
const collections: { start: number; end: number; kind: number; flags: number }[] = [];
/** The names of the GC kinds of `perf_hooks`, from its constants. */
const GC_KINDS: Record<number, string> = {
  [perfConstants.NODE_PERFORMANCE_GC_MINOR]: 'minor',
  [perfConstants.NODE_PERFORMANCE_GC_MAJOR]: 'major',
  [perfConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: 'incremental',
  [perfConstants.NODE_PERFORMANCE_GC_WEAKCB]: 'weak callbacks',
};
// Not in the type definitions of every Node version: minor mark-sweep (2 on Node 24).
const MINOR_MARK_SWEEP = (perfConstants as Record<string, number>).NODE_PERFORMANCE_GC_MINOR_MARK_SWEEP;
if (MINOR_MARK_SWEEP !== undefined) {
  GC_KINDS[MINOR_MARK_SWEEP] = 'minor mark-sweep';
}
const threadCpu = () => (process as unknown as { threadCpuUsage: () => NodeJS.CpuUsage }).threadCpuUsage();
const cpuMs = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / 1000;

function procStat(): number[] | null {
  try {
    return readFileSync('/proc/stat', 'utf8').split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  } catch {
    return null;
  }
}

function cpuPressure(): number | null {
  try {
    const some = readFileSync('/proc/pressure/cpu', 'utf8').split('\n')[0];
    return Number(/total=(\d+)/.exec(some)?.[1] ?? NaN);
  } catch {
    return null;
  }
}

/** The process id of the Postgres server when it runs on this machine (found once the app is connected), else null. */
let postmaster: number | null = null;
const roles = new Map<string, string>();

/** The role of the Postgres process `pid`, from its command line (`postgres: 16/main: checkpointer`, ...). */
function postgresRole(pid: string): string {
  let role = roles.get(pid);
  if (role === undefined) {
    let title = '';
    try {
      title = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
    } catch {
      // Ended meanwhile.
    }
    const background =
      /(checkpointer|background writer|walwriter|autovacuum launcher|autovacuum worker|logical replication launcher|archiver|startup|walreceiver|walsender)/.exec(
        title,
      );
    role = `postgres ${background ? background[1] : 'backend'}`;
    roles.set(pid, role);
  }
  return role;
}

/** Run and wait time in ns of every task named in the comment above, keyed `<group> <task id>`; null without schedstat. */
function tasks(): Map<string, [number, number]> | null {
  const read = (path: string): [number, number] | null => {
    try {
      const [run, wait] = readFileSync(path, 'utf8').split(' ');
      return [Number(run), Number(wait)];
    } catch {
      return null;
    }
  };
  const all = new Map<string, [number, number]>();
  try {
    for (const tid of readdirSync('/proc/self/task')) {
      const times = read(`/proc/self/task/${tid}/schedstat`);
      if (times) all.set(`${Number(tid) === process.pid ? 'app main thread' : 'app other threads'} ${tid}`, times);
    }
  } catch {
    return null;
  }
  // The spec's process (jest, the client of the requests), all its threads summed.
  try {
    for (const tid of readdirSync(`/proc/${process.ppid}/task`)) {
      const times = read(`/proc/${process.ppid}/task/${tid}/schedstat`);
      if (times) all.set(`test process ${tid}`, times);
    }
  } catch {
    // Gone.
  }
  if (postmaster !== null) {
    let children = '';
    try {
      children = readFileSync(`/proc/${postmaster}/task/${postmaster}/children`, 'utf8');
    } catch {
      // No children list in this kernel: the app's threads alone.
    }
    for (const pid of children.trim().split(/\s+/).filter(Boolean)) {
      const times = read(`/proc/${pid}/schedstat`);
      if (times) all.set(`${postgresRole(pid)} ${pid}`, times);
    }
  }
  return all.size > 0 ? all : null;
}

/** The deltas of `after` over `before` summed by group (the key without its task id), in ms. */
function schedulerOf(
  before: Map<string, [number, number]> | null,
  after: Map<string, [number, number]> | null,
): Split['scheduler'] {
  if (!before || !after) {
    return null;
  }
  const groups: Record<string, { runMs: number; waitMs: number }> = {};
  for (const [key, [run, wait]] of after) {
    const [runBefore, waitBefore] = before.get(key) ?? [0, 0];
    const group = key.slice(0, key.lastIndexOf(' '));
    const sum = (groups[group] ??= { runMs: 0, waitMs: 0 });
    sum.runMs += (run - runBefore) / 1e6;
    sum.waitMs += (wait - waitBefore) / 1e6;
  }
  return groups;
}

/** Finds the Postgres server's process through the backend of `runner` when it is a process of this machine. */
async function findPostmaster(runner: Runner): Promise<void> {
  const [{ pid }] = await runner.query('SELECT pg_backend_pid() AS pid');
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (/postgres/.test(readFileSync(`/proc/${parent}/cmdline`, 'utf8'))) {
      postmaster = parent;
    }
  } catch {
    // Postgres runs elsewhere: the app's threads alone.
  }
}

/**
 * Opens a window that started at `start` (taken by the caller as its first statement): the samples are read after the
 * start, so the time they take is inside the measured time.
 */
function openWindow(start: number): Window {
  return {
    start,
    cpu: process.cpuUsage(),
    thread: threadCpu(),
    databaseMs: database.ms,
    statements: database.statements,
    stat: procStat(),
    pressure: cpuPressure(),
    tasks: tasks(),
  };
}

/**
 * The split of `window`, closed at `end` (taken by the caller as its first statement; the closing samples are read after
 * it); `gc` is filled in by `withCollections` once V8 has reported them.
 */
function closeWindow(window: Window, end: number): Split & { end: number; start: number } {
  const processCpuMs = cpuMs(process.cpuUsage(window.cpu));
  const mainThreadCpuMs = cpuMs(threadCpu());
  const databaseMs = database.ms - window.databaseMs;
  const statements = database.statements - window.statements;
  const stat = procStat();
  const pressure = cpuPressure();
  const scheduler = schedulerOf(window.tasks, tasks());
  return {
    start: window.start,
    end,
    wallMs: end - window.start,
    processCpuMs,
    mainThreadCpuMs: mainThreadCpuMs - cpuMs(window.thread),
    gc: [],
    databaseMs,
    statements,
    notOnMainThreadOrDatabaseMs: end - window.start - (mainThreadCpuMs - cpuMs(window.thread)) - databaseMs,
    machine: {
      stat:
        stat && window.stat
          ? Object.fromEntries(
              STAT_FIELDS.map((field, index) => [field, stat[index] - (window.stat as number[])[index]]),
            )
          : null,
      pressureSomeUs: pressure !== null && window.pressure !== null ? pressure - window.pressure : null,
    },
    scheduler,
    slowestStatement: null,
  };
}

/** `split` with the garbage collections V8 has reported that overlap its window, without the window's times. */
function withCollections({ start, end, ...split }: Split & { end: number; start: number }): Split {
  const slowest = statementLog
    .filter((each) => each.end >= start && each.end <= end)
    .reduce<(typeof statementLog)[number] | null>((most, each) => (most && most.ms >= each.ms ? most : each), null);
  const text = (given: unknown) =>
    (typeof given === 'string' ? given : String((given as { text?: unknown } | null)?.text ?? ''))
      .replace(/\s+/g, ' ')
      .slice(0, 100);
  return {
    ...split,
    slowestStatement: slowest ? { ms: slowest.ms, text: text(slowest.text) } : null,
    gc: collections
      .filter((each) => each.end > start && each.start < end)
      .map((each) => ({
        kind: each.kind,
        name: GC_KINDS[each.kind] ?? 'unknown',
        flags: each.flags,
        ms: Math.min(end, each.end) - Math.max(start, each.start),
      })),
  };
}

/** Counts the round trip of every statement sent through the pg driver (the app's pool and the reads' data source). */
function timeStatements(): void {
  // The same module instance TypeORM loads (the package has no types here, so it is loaded, not imported).
  const pg = createRequire(__filename)('pg') as { Client: { prototype: { query: (...args: unknown[]) => unknown } } };
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: unknown, ...args: unknown[]) {
    const at = performance.now();
    const done = () => {
      const end = performance.now();
      database.ms += end - at;
      database.statements += 1;
      // The text is kept as given (a string or a query config) and read only for the slowest of a window.
      statementLog.push({ end, ms: end - at, text: args[0] });
      if (statementLog.length > 4_000) {
        statementLog.splice(0, 2_000);
      }
    };
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      args[args.length - 1] = function (this: unknown, ...result: unknown[]) {
        done();
        return (last as (...result: unknown[]) => unknown).apply(this, result);
      };
      return query.apply(this, args);
    }
    const result = query.apply(this, args) as { then?: unknown } | undefined;
    if (result && typeof result.then === 'function') {
      return (result as Promise<unknown>).then(
        (value) => (done(), value),
        (error) => {
          done();
          throw error;
        },
      );
    }
    return result;
  };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      collections.push({
        start: entry.startTime,
        end: entry.startTime + entry.duration,
        kind: (entry as unknown as { detail?: { kind?: number } }).detail?.kind ?? 0,
        flags: (entry as unknown as { detail?: { flags?: number } }).detail?.flags ?? 0,
      });
    }
    collections.splice(0, Math.max(0, collections.length - 2_000));
  }).observe({ entryTypes: ['gc'] });
}

/** Where a function of a CPU profile comes from: its npm package, `node`, the file of this repository, or `V8`. */
function placeOf(url: string): string {
  const packages = url.split('/node_modules/');
  if (packages.length > 1) {
    const [scope, name] = packages[packages.length - 1].split('/');
    return scope.startsWith('@') ? `${scope}/${name}` : scope;
  }
  if (url === '' || url.startsWith('node:')) {
    return url === '' ? 'V8' : 'node';
  }
  return relative(process.cwd(), url.replace(/^file:\/\//, ''));
}

/**
 * A CPU profile of the main thread as figures in ms: its busy time, its idle time, the busy time by the place the
 * running function comes from (`selfMs`, the 12 longest), and the 60 named functions with the longest time on the stack, the
 * functions they call included (`onStackMs`; a function that calls itself counts once, and the figures overlap). The
 * line is the package's file's; a function of this repository has none (ts-node's lines are not the source's). The
 * start of the profiler itself (`startProfile`) is left out.
 */
function profileFigures({ nodes, samples = [], timeDeltas = [] }: Profiler.Profile): Record<string, unknown> {
  const own = new Map<number, number>();
  samples.forEach((id, index) => own.set(id, (own.get(id) ?? 0) + timeDeltas[index] / 1000));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const selfMs = new Map<string, number>();
  const onStackMs = new Map<string, number>();
  const add = (to: Map<string, number>, key: string, ms: number) => to.set(key, (to.get(key) ?? 0) + ms);
  let idleMs = 0;
  const walk = (node: Profiler.ProfileNode, open: ReadonlySet<string>): number => {
    const { functionName, url, lineNumber } = node.callFrame;
    let ms = own.get(node.id) ?? 0;
    if (functionName === 'startProfile') {
      return 0;
    }
    if (functionName === '(idle)') {
      idleMs += ms;
      return 0;
    }
    const place = placeOf(url);
    // V8 names its own work in brackets: `(garbage collector)`, `(program)`.
    add(selfMs, place === 'V8' && functionName.startsWith('(') ? functionName : place, ms);
    const name = `${functionName} ${url.includes('/node_modules/') ? `${place}:${lineNumber + 1}` : place}`;
    const inside = new Set(open).add(name);
    for (const child of node.children ?? []) {
      ms += walk(byId.get(child) as Profiler.ProfileNode, inside);
    }
    if (functionName !== '' && !open.has(name)) {
      add(onStackMs, name, ms);
    }
    return ms;
  };
  const busyMs = walk(nodes[0], new Set());
  const longest = (of: Map<string, number>, count: number) =>
    Object.fromEntries([...of].sort(([, a], [, b]) => b - a).slice(0, count));
  return { busyMs, idleMs, selfMs: longest(selfMs, 12), onStackMs: longest(onStackMs, 60) };
}

async function main(): Promise<void> {
  // The spec's process went away (ended, killed), also while this one still boots: this one ends too, with its server
  // and its database sessions.
  process.on('disconnect', () => process.exit(1));
  // Before the app loads the pg driver's pool: every statement is counted for the splits.
  timeStatements();
  const { AppModule } = await import('../../src/app.module');
  const { configureWalletApp } = await import('../../src/app-setup');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(WalletFamilies)
    .useValue(allFamiliesOn())
    .overrideProvider(WalletFeatures)
    .useValue(
      featuresWith({
        bitcoinSpeedUp: process.env.SPEED_UP_BASELINE !== '1',
        transactionPasskeyConfirmation: false,
      }),
    )
    .overrideProvider(BitcoinSendService)
    .useFactory({
      factory: (config: ConfigService, sendStore: BitcoinSendStore, features: WalletFeatures) =>
        new BitcoinSendService(config, sendStore, features),
      inject: [ConfigService, BitcoinSendStore, WalletFeatures],
    })
    .overrideProvider(PrepareLimiter)
    .useValue({ take: () => undefined })
    .overrideProvider(SubmitLimiter)
    .useValue({ take: () => undefined })
    .overrideProvider(PrepareCheckLimiter)
    .useValue({ take: () => undefined })
    .overrideProvider(UltraSignatureLimiter)
    .useValue({ take: () => undefined })
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', process.env.PASSKEY_ORIGIN as string);
  await app.listen(0, '127.0.0.1');

  let peakHeapUsed = 0;
  const sampleHeap = () => (peakHeapUsed = Math.max(peakHeapUsed, process.memoryUsage().heapUsed));
  const served: (Split & { end: number; start: number })[] = [];
  // The first listener of `request`, and its first statement takes the start (docs/response-time-rule.md, section 2: the
  // request line and the headers are received); the first statement of the `finish` listener takes the end.
  (app.getHttpServer() as Server).prependListener('request', (_request: IncomingMessage, response: ServerResponse) => {
    const start = performance.now();
    const window = openWindow(start);
    response.on('finish', () => {
      const end = performance.now();
      served.push(closeWindow(window, end));
      sampleHeap();
    });
  });

  // The reads of the store, as role wallet_api, timed here too.
  const api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
  await api.initialize();
  await findPostmaster(api);
  const store = new BitcoinSendStore(api);
  const reads: Record<string, (runner: Runner, args: any) => Promise<unknown>> = {
    speedUpParents: (runner, { tips, limit }) => store.speedUpParents(REGTEST, tips, limit, runner as never),
    // The figures "before": the previous implementation of this branch's `speedUpParents` (one walk per row, each with
    // develop's single-row `mempoolAncestors`); develop itself has no `speedUpParents`.
    oneWalkPerRow: async (runner, { tips, limit }) => {
      const read = new SpendTransaction(runner as never, REGTEST);
      const distinct = [...new Set(tips as string[])].sort();
      const ancestors = new Map<string, Map<string, MempoolAncestor>>();
      for (const txid of distinct) {
        ancestors.set(txid, await read.mempoolAncestors([txid], limit));
      }
      return read.staleInputs(distinct);
    },
    outgoingOfAccount: (runner, { account, speedUp }) =>
      store.outgoingOfAccount(account, REGTEST, 7 * 24 * 3_600_000, 50, null, runner as never, speedUp),
    lockOutgoing: (runner, { txid, account, speedUp }) =>
      new SpendTransaction(runner as never, REGTEST).lockOutgoing(txid, account, null, speedUp),
    staleInputs: (runner, { txids }) => new SpendTransaction(runner as never, REGTEST).staleInputs(txids),
    inputsState: (runner, { payment }) => new SpendTransaction(runner as never, REGTEST).inputsState(payment),
    outState: (runner, { txid }) => new SpendTransaction(runner as never, REGTEST).outState(txid),
    endOldestPrepares: (runner, { account }) =>
      new SpendTransaction(runner as never, REGTEST).endOldestPrepares(account),
    spendableOutputs: (runner, { account, addresses, limit }) =>
      new SpendTransaction(runner as never, REGTEST).spendableOutputs(account, addresses, true, limit),
  };

  /**
   * Runs a read once to warm up and `runs` times on a runner that counts statements and times each of them as the
   * service runs it: from handing it to the database client to the rows it answers (docs/response-time-rule.md, section 1:
   * a statement behind a call that alone takes longer than its maximum breaks the rule).
   */
  async function measure(name: string, args: unknown, runs: number) {
    await reads[name](api, args);
    const times: number[] = [];
    const statementTimes: number[] = [];
    const windows: (Split & { end: number; start: number })[] = [];
    let statements = 0;
    for (let run = 0; run < runs; run++) {
      let count = 0;
      const runner = {
        query: async (sql: string, parameters?: unknown[]) => {
          count++;
          const at = performance.now();
          try {
            return await api.query(sql, parameters);
          } finally {
            statementTimes.push(performance.now() - at);
          }
        },
      };
      const window = openWindow(performance.now());
      await reads[name](runner, args);
      const split = closeWindow(window, performance.now());
      times.push(split.wallMs);
      windows.push(split);
      statements = count;
      sampleHeap();
    }
    // Lets V8 report the collections of the last run before the splits are answered (outside every timed window).
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { statements, times, statementTimes, splits: windows.map(withCollections) };
  }

  // The CPU profile of one request that is not timed (sampling slows it a little), every 0.5 ms.
  let profiler: Session | undefined;
  async function startProfile(): Promise<void> {
    profiler = new Session();
    profiler.connect();
    await profiler.post('Profiler.enable');
    await profiler.post('Profiler.setSamplingInterval', { interval: 500 });
    await profiler.post('Profiler.start');
  }
  async function stopProfile(): Promise<Record<string, unknown>> {
    const { profile } = await (profiler as Session).post('Profiler.stop');
    profiler?.disconnect();
    return profileFigures(profile);
  }

  const answer = (id: number, body: Record<string, unknown>) => process.send?.({ id, ...body });
  process.on('message', (message: Message) => {
    void (async () => {
      try {
        switch (message.type) {
          case 'durations': {
            const splits = served.splice(0).map(withCollections);
            answer(message.id, { durations: splits.map((split) => split.wallMs), splits });
            break;
          }
          case 'measure':
            answer(message.id, await measure(message.read as string, message.args, message.runs as number));
            break;
          case 'profile start':
            await startProfile();
            answer(message.id, {});
            break;
          case 'profile stop':
            answer(message.id, { profile: await stopProfile() });
            break;
          case 'heap':
            sampleHeap();
            answer(message.id, { peakHeapUsed, heapUsed: process.memoryUsage().heapUsed });
            break;
          case 'stop':
            await app.close();
            await api.destroy();
            // Exits once the answer is handed to the channel.
            process.send?.({ id: message.id }, () => process.exit(0));
        }
      } catch (error) {
        answer(message.id, { error: String((error as Error)?.stack ?? error) });
      }
    })();
  });
  process.send?.({ id: 0, url: (await app.getUrl()).replace('[::1]', '127.0.0.1') });
}

main().catch((error) => {
  process.send?.({ id: 0, error: String((error as Error)?.stack ?? error) });
  process.exit(1);
});
