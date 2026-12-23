import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { readdirSync, readFileSync } from 'node:fs';
import { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { BitcoinSendService } from '../../src/bitcoin/bitcoin-send.service';
import { BitcoinSendStore, SpendTransaction } from '../../src/bitcoin/bitcoin-send.store';
import { MempoolAncestor } from '../../src/bitcoin/package-fee';
import { PrepareLimiter } from '../../src/bitcoin/prepare-limiter';
import { SubmitLimiter } from '../../src/bitcoin/submit-limiter';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { API_ROLE } from '../../src/database/database-roles';
import { allFamiliesOn } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';

// The app of test/send/bitcoin-speed-up-volume.db-spec.ts, in a process of its own: the spec starts it with
// `child_process.fork` and the repository's ts-node, so the service runs with the heap of the service alone, without
// jest and its compiler in the process (docs/100-ms-rule.md, section 2, counts every wait inside the service, the event
// loop's too). It boots AppModule as bitcoin-speed-up-accounts.http.db-spec.ts does, with `bitcoinSpeedUp` on (off with
// SPEED_UP_BASELINE=1, the baseline of `POST account`) and `transactionPasskeyConfirmation` off (its switch:
// `src/config/environments/<env>.ts`; the confirmation check of `POST submit` is therefore not timed), the budgets of
// prepare and submit replaced (one map lookup each; the runs would use them up) and the wait of submit for the
// broadcaster settable. It times every request from the HTTP server's `request` event (request line and headers
// received) to the response's `finish` event (last byte handed to the transport), times the reads of the store the
// spec names in this process as well, and answers the spec over IPC. Run only by that spec; not a test itself.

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
// - wallMs: the time the bound is held to (the request's `request` to `finish` events, or the read).
// - processCpuMs: CPU time of this whole process in the window (`process.cpuUsage`, user and system), its helper
//   threads included: garbage collection marking concurrently, compilation, libuv.
// - mainThreadCpuMs: CPU time of the main thread alone (`process.threadCpuUsage`): the request's JavaScript and the GC
//   pauses on that thread.
// - gc: every garbage collection of this process that overlaps the window, with its kind (V8's: 1 minor, 2 major, 4
//   incremental, 8 weak callbacks, 16 forced) and its milliseconds inside the window. These are the pauses V8 reports;
//   marking done concurrently on helper threads is not in them but in processCpuMs.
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
//   other threads summed (`app other threads`: GC helpers, libuv, compiler), the spec's process with all its threads
//   (`test process`: jest, the client of the requests, with its own garbage collection), and, when Postgres runs on
//   this machine, each process of it summed by its role (`postgres backend`, `postgres checkpointer`, `postgres
//   autovacuum worker`, ...), and every other process of the machine that is not a kernel thread, by its name
//   (`other <name>`, only those that ran or waited in the window; found again before every request and read, so one
//   started since counts too: the VM's agent, a shell, ...). A task that ended inside the window is missing, one that
//   started inside it counts from its start. Kernel threads are not in it (their time is in `system` of `machine`).
//   Null where /proc has no schedstat.
// - slowestStatement: of the statements that ended in the window, the one with the longest round trip: its ms and the
//   first 100 characters of its text, whitespace folded.
// The /proc files are read synchronously once before and once after the window, nothing in between.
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
  gc: { kind: number; ms: number }[];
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
const collections: { start: number; end: number; kind: number }[] = [];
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

/** The other processes of the machine (see the comment above), with their names: found by `findOthers`. */
let others: { pid: string; name: string }[] = [];

/**
 * Finds every process of the machine that is neither a kernel thread nor this one, the spec's or one of Postgres:
 * one read of /proc/<pid>/stat each, before a request or read, outside every timed window.
 */
function findOthers(): void {
  const own = new Set([String(process.pid), String(process.ppid), String(postmaster)]);
  const found: { pid: string; name: string }[] = [];
  let pids: string[] = [];
  try {
    pids = readdirSync('/proc').filter((entry) => /^\d+$/.test(entry) && !own.has(entry));
  } catch {
    // No /proc.
  }
  for (const pid of pids) {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      // After the name: state, ppid, pgrp, session, tty, tpgid, flags.
      const fields = stat.slice(close + 2).split(' ');
      const kernelThread = (Number(fields[6]) & 0x00200000) !== 0;
      if (!kernelThread && fields[1] !== String(postmaster)) {
        found.push({ pid, name: stat.slice(stat.indexOf('(') + 1, close) });
      }
    } catch {
      // Ended meanwhile.
    }
  }
  others = found;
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
  for (const { pid, name } of others) {
    try {
      for (const tid of readdirSync(`/proc/${pid}/task`)) {
        const times = read(`/proc/${pid}/task/${tid}/schedstat`);
        if (times) all.set(`other ${name} ${pid}:${tid}`, times);
      }
    } catch {
      // Ended meanwhile.
    }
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
  // Of the other processes only those that ran or waited.
  for (const [group, { runMs, waitMs }] of Object.entries(groups)) {
    if (group.startsWith('other ') && runMs < 0.05 && waitMs < 0.05) {
      delete groups[group];
    }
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

function openWindow(): Window {
  const stat = procStat();
  const pressure = cpuPressure();
  return {
    stat,
    pressure,
    tasks: tasks(),
    databaseMs: database.ms,
    statements: database.statements,
    cpu: process.cpuUsage(),
    thread: threadCpu(),
    start: performance.now(),
  };
}

/** The split of `window`, closed now; `gc` is filled in by `withCollections` once V8 has reported them. */
function closeWindow(window: Window): Split & { end: number; start: number } {
  const end = performance.now();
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
      .map((each) => ({ kind: each.kind, ms: Math.min(end, each.end) - Math.max(start, each.start) })),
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
      });
    }
    collections.splice(0, Math.max(0, collections.length - 2_000));
  }).observe({ entryTypes: ['gc'] });
}

async function main(): Promise<void> {
  // The spec's process went away (ended, killed), also while this one still boots: this one ends too, with its server
  // and its database sessions.
  process.on('disconnect', () => process.exit(1));
  // Before the app loads the pg driver's pool: every statement is counted for the splits.
  timeStatements();
  // How long submit waits for the broadcaster to try the payment once (develop's `DEFAULT_SUBMIT_TIMING`: 5,000 ms).
  const timing = { waitMs: 300, pollMs: 20 };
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
        new BitcoinSendService(config, sendStore, timing, features),
      inject: [ConfigService, BitcoinSendStore, WalletFeatures],
    })
    .overrideProvider(PrepareLimiter)
    .useValue({ take: () => undefined })
    .overrideProvider(SubmitLimiter)
    .useValue({ take: () => undefined })
    .compile();
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
  configureWalletApp(app, 'loc', process.env.PASSKEY_ORIGIN as string);
  await app.listen(0, '127.0.0.1');

  let peakHeapUsed = 0;
  const sampleHeap = () => (peakHeapUsed = Math.max(peakHeapUsed, process.memoryUsage().heapUsed));
  const served: (Split & { end: number; start: number })[] = [];
  (app.getHttpServer() as Server).prependListener('request', (_request: IncomingMessage, response: ServerResponse) => {
    const window = openWindow();
    response.on('finish', () => {
      served.push(closeWindow(window));
      sampleHeap();
    });
  });

  // The reads of the store, as role wallet_api, timed here too.
  const api = new DataSource({ type: 'postgres', url: roleUrl(API_ROLE) });
  await api.initialize();
  await findPostmaster(api);
  findOthers();
  const store = new BitcoinSendStore(api);
  const reads: Record<string, (runner: Runner, args: any) => Promise<unknown>> = {
    speedUpParents: (runner, { tips, limit }) => store.speedUpParents(REGTEST, tips, limit, runner as never),
    // The read of `speedUpParents` before it walked all rows at once (the figures "before"): one walk per row.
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
  };

  /**
   * Runs a read once to warm up and `runs` times on a runner that counts statements and times each of them as the
   * service runs it: from handing it to the database client to the rows it answers (docs/100-ms-rule.md, section 1:
   * a statement behind a call that alone takes longer than 100 ms breaks the rule).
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
      findOthers();
      const window = openWindow();
      await reads[name](runner, args);
      const split = closeWindow(window);
      times.push(split.wallMs);
      windows.push(split);
      statements = count;
      sampleHeap();
    }
    // Lets V8 report the collections of the last run before the splits are answered (outside every timed window).
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { statements, times, statementTimes, splits: windows.map(withCollections) };
  }

  const answer = (id: number, body: Record<string, unknown>) => process.send?.({ id, ...body });
  process.on('message', (message: Message) => {
    void (async () => {
      try {
        switch (message.type) {
          case 'durations': {
            const splits = served.splice(0).map(withCollections);
            // The spec asks before every timed request: the other processes are found again here.
            findOthers();
            answer(message.id, { durations: splits.map((split) => split.wallMs), splits });
            break;
          }
          case 'waitMs':
            timing.waitMs = message.waitMs as number;
            answer(message.id, {});
            break;
          case 'measure':
            answer(message.id, await measure(message.read as string, message.args, message.runs as number));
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
