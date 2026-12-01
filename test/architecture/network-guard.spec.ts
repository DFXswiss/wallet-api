// eslint-disable-next-line @typescript-eslint/no-require-imports
import childProcess = require('node:child_process');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dgram = require('node:dgram');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import dns = require('node:dns');
// eslint-disable-next-line @typescript-eslint/no-require-imports
import net = require('node:net');
import { NetworkGuard, endpointKey } from './network-guard';

/** The guard of endpoints-offline.spec.ts itself: what it lets through and what it blocks. No database needed. */

function listen(): Promise<net.Server> {
  return new Promise((resolve) => {
    const server = net.createServer((socket) => socket.end());
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function connect(host: string, port: number): Promise<'connected' | string> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
  });
}

describe('the network guard of the architecture test', () => {
  let allowedServer: net.Server;
  let otherServer: net.Server;
  let guard: NetworkGuard;
  const port = (server: net.Server) => (server.address() as net.AddressInfo).port;

  beforeAll(async () => {
    allowedServer = await listen();
    otherServer = await listen();
  });

  afterAll(async () => {
    await new Promise((resolve) => allowedServer.close(resolve));
    await new Promise((resolve) => otherServer.close(resolve));
  });

  beforeEach(() => {
    guard = new NetworkGuard([
      { host: 'localhost', port: port(allowedServer) },
      { host: 'db.internal', port: 5432 },
    ]);
    guard.install();
  });

  afterEach(() => guard.uninstall());

  it('folds the loopback aliases into one host', () => {
    expect(endpointKey('localhost', 5432)).toBe(endpointKey('127.0.0.1', 5432));
    expect(endpointKey('[::1]', 5432)).toBe(endpointKey(undefined, 5432));
    expect(endpointKey('db.internal', 5432)).not.toBe(endpointKey('localhost', 5432));
  });

  it('lets an allowed host:port through, also under another loopback alias', async () => {
    expect(await connect('127.0.0.1', port(allowedServer))).toBe('connected');
    expect(guard.take()).toEqual([]);
  });

  it('blocks another port on loopback (a sidecar, a node RPC, the sync service on localhost)', async () => {
    expect(await connect('127.0.0.1', port(otherServer))).toBe('ECONNREFUSED');
    expect(guard.take()).toEqual([{ kind: 'connect', target: `127.0.0.1:${port(otherServer)}` }]);
  });

  it('blocks an outside host and an allowed host on another port', async () => {
    expect(await connect('203.0.113.1', 443)).toBe('ECONNREFUSED');
    expect(await connect('db.internal', 6379)).toBe('ECONNREFUSED');
    expect(guard.take().map((attempt) => attempt.target)).toEqual(['203.0.113.1:443', 'db.internal:6379']);
  });

  it('blocks a unix socket that is not allowed', async () => {
    const result = await new Promise<string>((resolve) => {
      const socket = net.connect({ path: '/var/run/docker.sock' });
      socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
      socket.once('connect', () => resolve('connected'));
    });
    expect(result).toBe('ECONNREFUSED');
    expect(guard.take()).toEqual([{ kind: 'connect', target: '/var/run/docker.sock' }]);
  });

  it('blocks name lookups through dns, dns.promises and both Resolver classes, except allowed and loopback names', async () => {
    await expect(dns.promises.lookup('example.com')).rejects.toMatchObject({ code: 'ENOTFOUND' });
    await expect(new dns.promises.Resolver().resolve4('example.com')).rejects.toMatchObject({ code: 'ENOTFOUND' });
    const viaResolver = await new Promise<string>((resolve) =>
      new dns.Resolver().resolve4('example.org', (error) => resolve(error?.code ?? 'resolved')),
    );
    expect(viaResolver).toBe('ENOTFOUND');
    await expect(dns.promises.lookup('localhost')).resolves.toBeDefined();
    expect(guard.take().map((attempt) => `${attempt.kind} ${attempt.target}`)).toEqual([
      'lookup example.com',
      'lookup example.com',
      'lookup example.org',
    ]);
  });

  it('blocks UDP', async () => {
    const socket = dgram.createSocket('udp4');
    const result = await new Promise<string>((resolve) =>
      socket.send(Buffer.from('x'), 53, '198.51.100.1', (error) => resolve(error ? 'blocked' : 'sent')),
    );
    socket.close();
    expect(result).toBe('blocked');
    expect(guard.take()).toEqual([{ kind: 'udp', target: '198.51.100.1:53' }]);
  });

  it('starts no program', () => {
    expect(() => childProcess.spawn('curl', ['https://example.com'])).toThrow('Starting a program is blocked');
    expect(() => childProcess.execSync('true')).toThrow('Starting a program is blocked');
    expect(guard.take().map((attempt) => attempt.kind)).toEqual(['process', 'process']);
  });

  it('restores every patch on uninstall', async () => {
    guard.uninstall();
    expect(await connect('127.0.0.1', port(otherServer))).toBe('connected');
    expect(childProcess.execSync('echo ok').toString().trim()).toBe('ok');
  });
});
