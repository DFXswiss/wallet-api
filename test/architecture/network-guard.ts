// The module objects themselves, not namespace copies with read-only bindings: the patches below must reach every
// caller of these modules.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dns = require('node:dns');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import net = require('node:net');

/**
 * Blocks every outbound connection and name lookup of this process except to the hosts named in `allow`, and records
 * each blocked attempt. Used by the architecture test of docs/architecture-rule.md: an endpoint of wallet-api reads
 * and writes only its own database, so with this guard installed no endpoint may try to reach anything else.
 *
 * The guard sits below every HTTP, RPC and socket client of Node.js: `net.Socket.prototype.connect` is the one path of
 * every TCP connection (`fetch`, `http`, `https`, `tls`, `net`, the Postgres driver), and `dns` is the path of every
 * name lookup. A blocked connection fails like an unreachable host; nothing leaves the machine.
 */
export type BlockedAttempt = { kind: 'connect' | 'lookup'; target: string };

type Restore = () => void;

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);

export class NetworkGuard {
  readonly attempts: BlockedAttempt[] = [];
  private readonly restores: Restore[] = [];

  constructor(private readonly allow: ReadonlySet<string>) {}

  install(): void {
    this.patchConnect();
    this.patchLookups();
  }

  uninstall(): void {
    while (this.restores.length > 0) {
      (this.restores.pop() as Restore)();
    }
  }

  /** Returns the attempts recorded since the last call and starts a new list. */
  take(): BlockedAttempt[] {
    return this.attempts.splice(0, this.attempts.length);
  }

  private allowed(host: string | undefined): boolean {
    if (host === undefined || host === '') {
      // Node.js connects to localhost when no host is given.
      return true;
    }
    const normalized = host.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
    return LOOPBACK.has(normalized) || this.allow.has(normalized);
  }

  private patchConnect(): void {
    const allowed = (host: string | undefined) => this.allowed(host);
    const record = (attempt: BlockedAttempt) => this.attempts.push(attempt);
    const original = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]) {
      const target = connectTarget(args);
      if (target.path !== undefined || allowed(target.host)) {
        return (original as (...rest: unknown[]) => net.Socket).apply(this, args);
      }
      const where = `${target.host}:${target.port ?? '?'}`;
      record({ kind: 'connect', target: where });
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
    const allowed = (host: string | undefined) => this.allowed(host);
    const record = (attempt: BlockedAttempt) => this.attempts.push(attempt);
    const callbackNames = [
      'lookup',
      'resolve',
      'resolve4',
      'resolve6',
      'resolveAny',
      'resolveCname',
      'resolveMx',
      'resolveNs',
      'resolveSrv',
      'resolveTxt',
      'reverse',
    ] as const;
    for (const name of callbackNames) {
      const original = (dns as any)[name];
      (dns as any)[name] = function (host: string, ...rest: unknown[]) {
        if (name !== 'reverse' && allowed(host)) {
          return original.call(this, host, ...rest);
        }
        record({ kind: 'lookup', target: String(host) });
        const callback = rest.reverse().find((value) => typeof value === 'function') as
          ((error: Error) => void) | undefined;
        const error = Object.assign(new Error(`Name lookup blocked by the architecture test: ${host}`), {
          code: 'ENOTFOUND',
        });
        if (callback) {
          process.nextTick(() => callback(error));
        }
      };
      this.restores.push(() => {
        (dns as any)[name] = original;
      });
    }
    const promises = dns.promises as any;
    for (const name of callbackNames) {
      const original = promises[name];
      promises[name] = async function (host: string, ...rest: unknown[]) {
        if (name !== 'reverse' && allowed(host)) {
          return original.call(this, host, ...rest);
        }
        record({ kind: 'lookup', target: String(host) });
        throw Object.assign(new Error(`Name lookup blocked by the architecture test: ${host}`), { code: 'ENOTFOUND' });
      };
      this.restores.push(() => {
        promises[name] = original;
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
