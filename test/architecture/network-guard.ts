// The module objects themselves, not namespace copies with read-only bindings: the patches below must reach every
// caller of these modules.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import childProcess = require('node:child_process');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dgram = require('node:dgram');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dns = require('node:dns');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import net = require('node:net');

/**
 * Blocks every outbound connection, name lookup, datagram and child process of this process except the endpoints named
 * in `allow`, and records each blocked attempt. Used by the architecture test of docs/architecture-rule.md: an endpoint
 * of wallet-api reads and writes only its own database, so with this guard installed no endpoint may try to reach
 * anything else, also not a program on the same machine (a sidecar, a node's RPC, the sync service on localhost).
 *
 * - TCP: `net.Socket.prototype.connect` is the one path of every TCP connection (`fetch`, `http`, `https`, `tls`, `net`,
 *   the Postgres driver). Only an allowed `host:port` passes; loopback is not allowed as such, only the allowed ports
 *   on it (the database, the test server itself). Loopback aliases (`localhost`, `127.0.0.1`, `::1`) count as one host.
 * - Unix sockets: only an allowed socket path passes.
 * - UDP: `dgram.Socket.prototype.send` and `connect` are blocked.
 * - Names: the functions of `dns`, `dns.promises` and the `Resolver` classes of both are blocked, except a lookup of an
 *   allowed host name or of a loopback name (it resolves locally; the connection after it is checked by its port).
 * - Programs: `child_process` cannot start anything.
 *
 * A blocked connection fails like an unreachable host; nothing leaves the process.
 *
 * Once uninstalled, a patched function blocks nothing: it hands every call to the function it replaced. A patched
 * function can outlive `uninstall` and stay on its module: a `jest.spyOn` of the same function made while the guard was
 * installed keeps the patched function as its original, and Jest puts that original back when it restores the spy and
 * again when it tears the test file down (`restoreAllMocks`), after the test file's own `afterAll`. Node.js modules are
 * shared by every test file of a run in band, so an active leftover would block the lookups of every later test file.
 */
export type BlockedAttempt = { kind: 'connect' | 'lookup' | 'udp' | 'process'; target: string };

type Restore = () => void;

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);

/** `host:port` with loopback aliases folded into one name, so `localhost:5432` and `127.0.0.1:5432` match. */
export function endpointKey(host: string | undefined, port: number | string | undefined): string {
  return `${hostKey(host)}:${port ?? ''}`;
}

function hostKey(host: string | undefined): string {
  const normalized = (host ?? '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  // Node.js connects to localhost when no host is given.
  return normalized === '' || LOOPBACK.has(normalized) ? 'loopback' : normalized;
}

const DNS_FUNCTIONS = [
  'lookup',
  'lookupService',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTxt',
  'reverse',
] as const;

const PROCESS_FUNCTIONS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const;

export class NetworkGuard {
  readonly attempts: BlockedAttempt[] = [];
  private readonly restores: Restore[] = [];
  private readonly endpoints = new Set<string>();
  private readonly hosts = new Set<string>();
  private readonly socketPaths = new Set<string>();
  /** True between `install` and `uninstall`; a patched function left on its module afterwards passes every call. */
  private active = false;

  /** `allow`: `{ host, port }` of TCP endpoints and `{ path }` of unix sockets that may be reached. */
  constructor(allow: ReadonlyArray<{ host?: string; port?: number | string; path?: string }> = []) {
    allow.forEach((entry) => this.allow(entry));
  }

  /** Allows one more endpoint, for example the test server once it listens. */
  allow(entry: { host?: string; port?: number | string; path?: string }): void {
    if (entry.path !== undefined) {
      this.socketPaths.add(entry.path);
      return;
    }
    this.endpoints.add(endpointKey(entry.host, entry.port));
    if (entry.host !== undefined && hostKey(entry.host) !== 'loopback') {
      this.hosts.add(hostKey(entry.host));
    }
  }

  install(): void {
    this.active = true;
    this.patchConnect();
    this.patchLookups();
    this.patchDatagrams();
    this.patchProcesses();
  }

  uninstall(): void {
    this.active = false;
    while (this.restores.length > 0) {
      (this.restores.pop() as Restore)();
    }
  }

  /** Returns the attempts recorded since the last call and starts a new list. */
  take(): BlockedAttempt[] {
    return this.attempts.splice(0, this.attempts.length);
  }

  private record(attempt: BlockedAttempt): void {
    this.attempts.push(attempt);
  }

  private patchConnect(): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const guard = this;
    const original = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      const target = connectTarget(args);
      const allowed =
        !guard.active ||
        (target.path !== undefined
          ? guard.socketPaths.has(target.path)
          : guard.endpoints.has(endpointKey(target.host, target.port)));
      if (allowed) {
        return (original as (...rest: unknown[]) => net.Socket).apply(this, args);
      }
      const where = target.path ?? `${target.host ?? 'localhost'}:${target.port ?? '?'}`;
      guard.record({ kind: 'connect', target: where });
      const error = Object.assign(new Error(`Outbound connection blocked by the architecture test: ${where}`), {
        code: 'ECONNREFUSED',
      });
      process.nextTick(() => this.destroy(error));
      return this;
    } as typeof net.Socket.prototype.connect;
    this.restores.push(() => {
      net.Socket.prototype.connect = original;
    });
  }

  private patchLookups(): void {
    // A loopback name resolves locally and reaches nothing; the connection that follows is checked by its port.
    const allowedName = (host: unknown) =>
      typeof host === 'string' && (hostKey(host) === 'loopback' || this.hosts.has(hostKey(host)));
    const passes = (name: (typeof DNS_FUNCTIONS)[number], host: unknown) =>
      !this.active || (name !== 'reverse' && name !== 'lookupService' && allowedName(host));
    const record = (host: unknown) => this.record({ kind: 'lookup', target: String(host) });
    const blockedError = (host: unknown) =>
      Object.assign(new Error(`Name lookup blocked by the architecture test: ${String(host)}`), { code: 'ENOTFOUND' });

    const patchCallbackApi = (target: any) => {
      for (const name of DNS_FUNCTIONS) {
        const original = target[name];
        if (typeof original !== 'function') {
          continue;
        }
        target[name] = function (this: unknown, host: unknown, ...rest: unknown[]) {
          if (passes(name, host)) {
            return original.call(this, host, ...rest);
          }
          record(host);
          const callback = [...rest].reverse().find((value) => typeof value === 'function') as
            ((error: Error) => void) | undefined;
          if (callback) {
            process.nextTick(() => callback(blockedError(host)));
          }
        };
        this.restores.push(() => {
          target[name] = original;
        });
      }
    };
    const patchPromiseApi = (target: any) => {
      for (const name of DNS_FUNCTIONS) {
        const original = target[name];
        if (typeof original !== 'function') {
          continue;
        }
        target[name] = async function (this: unknown, host: unknown, ...rest: unknown[]) {
          if (passes(name, host)) {
            return original.call(this, host, ...rest);
          }
          record(host);
          throw blockedError(host);
        };
        this.restores.push(() => {
          target[name] = original;
        });
      }
    };

    patchCallbackApi(dns);
    patchCallbackApi(dns.Resolver.prototype);
    patchPromiseApi(dns.promises);
    patchPromiseApi(dns.promises.Resolver.prototype);
  }

  private patchDatagrams(): void {
    const record = (target: string) => this.record({ kind: 'udp', target });
    const active = () => this.active;
    const prototype = dgram.Socket.prototype as any;
    for (const name of ['send', 'connect'] as const) {
      const original = prototype[name];
      prototype[name] = function (this: dgram.Socket, ...args: unknown[]) {
        if (!active()) {
          return original.apply(this, args);
        }
        const port = args.find((value) => typeof value === 'number');
        const host = args.find((value, index) => index > 0 && typeof value === 'string');
        record(`${host ?? 'localhost'}:${port ?? '?'}`);
        const callback = [...args].reverse().find((value) => typeof value === 'function') as
          ((error: Error) => void) | undefined;
        const error = Object.assign(new Error('UDP blocked by the architecture test'), { code: 'ECONNREFUSED' });
        if (callback) {
          process.nextTick(() => callback(error));
        }
      };
      this.restores.push(() => {
        prototype[name] = original;
      });
    }
  }

  private patchProcesses(): void {
    const record = (target: string) => this.record({ kind: 'process', target });
    const active = () => this.active;
    const module = childProcess as any;
    for (const name of PROCESS_FUNCTIONS) {
      const original = module[name];
      module[name] = function (this: unknown, command: unknown, ...rest: unknown[]) {
        if (!active()) {
          return original.call(this, command, ...rest);
        }
        record(`${name} ${String(command)}`);
        throw Object.assign(new Error(`Starting a program is blocked by the architecture test: ${String(command)}`), {
          code: 'EACCES',
        });
      };
      this.restores.push(() => {
        module[name] = original;
      });
    }
  }
}

function connectTarget(args: unknown[]): { host?: string; port?: number | string; path?: string } {
  // Node.js passes either (options[, listener]), (port[, host][, listener]), (path[, listener]) or, internally, the
  // normalized [options, listener] array.
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === 'object') {
    const options = first as { host?: string; port?: number | string; path?: string };
    return { host: options.host, port: options.port, path: options.path };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) {
    return { path: first };
  }
  return { port: first as number, host: typeof args[1] === 'string' ? args[1] : undefined };
}
