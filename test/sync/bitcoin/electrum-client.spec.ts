import { EventEmitter } from 'node:events';
import { createServer } from 'node:net';
import {
  ElectrumClient,
  ElectrumDisconnectedError,
  ElectrumError,
  ElectrumTimeoutError,
  MAX_LINE_BYTES,
  connectWith,
  socketConnector,
} from '../../../src/sync/bitcoin/electrum-client';
import { pollUntil } from '../../support/poll';
import { ElectrumMock } from '../support/electrum-mock';

/** Longer than the jest timeout: a test that needs the connection or the answer never fails by this limit. */
const NO_LIMIT_MS = 30_000;

describe('ElectrumClient over TCP (Electrum mock)', () => {
  let mock: ElectrumMock;
  let client: ElectrumClient;

  beforeEach(async () => {
    mock = new ElectrumMock();
    const port = await mock.listen();
    client = new ElectrumClient(await socketConnector({ host: '127.0.0.1', port }, NO_LIMIT_MS), NO_LIMIT_MS);
  });

  /** The server may take the connection after the client has it; a wait in the body ends with its test. */
  const serverHasConnection = (): Promise<void> => pollUntil(() => mock.openConnections === 1);

  afterEach(async () => {
    client.close();
    await mock.close();
  });

  it('answers requests in any order and with default params', async () => {
    mock.handlers['echo'] = (params) => params;
    const [version, echo] = await Promise.all([
      client.request('server.version', ['wallet-sync', '1.4']),
      client.request('echo'),
    ]);
    expect(version).toEqual(['mock', '1.4']);
    expect(echo).toEqual([]);
  });

  it('turns an error answer into an ElectrumError with its code', async () => {
    await expect(client.request('nope')).rejects.toMatchObject({
      name: 'ElectrumError',
      message: 'unknown nope',
      code: -32601,
    });
    mock.handlers['odd'] = () => {
      throw new Error('bad');
    };
    await expect(client.request('odd')).rejects.toThrow('bad');
  });

  it('emits notifications and ignores answers nobody waits for and empty lines', async () => {
    const notifications: unknown[] = [];
    client.on('notification', (method, params) => notifications.push([method, params]));
    await client.request('blockchain.scripthash.subscribe', ['aa']);
    mock.notify('aa', 'status1');
    mock.broadcast(
      '\n{"jsonrpc":"2.0","id":999,"result":1}\n{"jsonrpc":"2.0","id":"x","result":1}\n{"jsonrpc":"2.0","method":"other"}\n',
    );
    await client.request('server.ping');
    expect(notifications).toEqual([
      ['blockchain.scripthash.subscribe', ['aa', 'status1']],
      ['other', []],
    ]);
  });

  it('closes on a request without answer and fails every open request', async () => {
    client.close();
    client = new ElectrumClient(await socketConnector({ host: '127.0.0.1', port: mock.port }, NO_LIMIT_MS), 500);
    mock.silent.add('slow');
    const closed = jest.fn();
    client.on('close', closed);
    const first = client.request('slow');
    const second = client.request('slow');
    await expect(first).rejects.toThrow('Electrum slow timed out');
    await expect(second).rejects.toThrow('Electrum connection closed');
    expect(client.isClosed).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    await expect(client.request('server.ping')).rejects.toBeInstanceOf(ElectrumError);
  });

  it('sends a batch as one line and answers a result or an error per call', async () => {
    mock.handlers['echo'] = ([value]) => {
      if (value === 'bad') {
        throw new Error('refused');
      }
      return value;
    };
    const answers = await client.requestBatch('echo', [['a'], ['bad'], ['b']]);
    expect(answers).toEqual(['a', expect.any(ElectrumError), 'b']);
    expect(answers[1]).toMatchObject({ message: 'refused', code: 1 });
    expect(mock.batches).toEqual([3]);
    // The connection serves the next request.
    await expect(client.request('echo', ['c'])).resolves.toBe('c');
  });

  it('closes on a batch without answer, reports it once, and fails every open request', async () => {
    client.close();
    client = new ElectrumClient(await socketConnector({ host: '127.0.0.1', port: mock.port }, NO_LIMIT_MS), 500);
    mock.silent.add('slow');
    const timeouts: unknown[] = [];
    client.on('timeout', (method, params) => timeouts.push([method, params]));
    const batch = client.requestBatch('slow', [['a'], ['b']]);
    const behind = client.requestBatch('slow', [['c'], ['d']]);
    await expect(batch).rejects.toThrow(ElectrumTimeoutError);
    await expect(behind).rejects.toThrow(ElectrumDisconnectedError);
    expect(timeouts).toEqual([['slow', ['a', 'b']]]);
    expect(client.isClosed).toBe(true);
    await expect(client.requestBatch('slow', [['a']])).rejects.toThrow(ElectrumDisconnectedError);
  });

  it('matches the answers of a batch by their ids and names a missing one', async () => {
    const socket = { write: jest.fn(), destroy: jest.fn(), on: jest.fn() };
    const local = new ElectrumClient(socket, NO_LIMIT_MS);
    const receive = (message: unknown) =>
      socket.on.mock.calls.find(([event]) => event === 'data')[1](`${JSON.stringify(message)}\n`);
    const answer = local.requestBatch('x', [['a'], ['b'], ['c']]);
    // Nobody waits for these: a batch of unknown ids, an odd entry, and a single answer to a call of the batch.
    receive([{ id: 77, result: 0 }, null]);
    receive({ id: 1, result: 'single' });
    receive([
      { id: 3, result: 'third' },
      { id: 1, result: 'first' },
    ]);
    const answers = await answer;
    expect(answers).toEqual(['first', expect.any(ElectrumError), 'third']);
    expect(answers[1]).toMatchObject({ message: 'Electrum gave no answer to a call of a batch' });
    local.close();
  });

  it('closes when the server closes', async () => {
    const closed = new Promise((resolve) => client.on('close', resolve));
    await serverHasConnection();
    mock.dropAll();
    await closed;
    expect(client.isClosed).toBe(true);
  });

  it('closes on a line that is not JSON', async () => {
    const closed = new Promise((resolve) => client.on('close', resolve));
    await serverHasConnection();
    mock.broadcast('not json\n');
    await closed;
  });

  it('closes when a line grows beyond the limit', () => {
    const socket = { write: jest.fn(), destroy: jest.fn(), on: jest.fn() };
    const local = new ElectrumClient(socket, 1000);
    const onData = socket.on.mock.calls.find(([event]) => event === 'data')[1];
    onData(Buffer.from('x'.repeat(MAX_LINE_BYTES + 1)));
    expect(local.isClosed).toBe(true);
    expect(socket.destroy).toHaveBeenCalled();
  });

  it('closes on a socket error', () => {
    const socket = { write: jest.fn(), destroy: jest.fn(), on: jest.fn() };
    const local = new ElectrumClient(socket, 1000);
    socket.on.mock.calls.find(([event]) => event === 'error')[1](new Error('reset'));
    expect(local.isClosed).toBe(true);
  });

  it('names an error without message and code', async () => {
    mock.broadcast('');
    const socket = { write: jest.fn(), destroy: jest.fn(), on: jest.fn() };
    const local = new ElectrumClient(socket, 1000);
    const answer = local.request('x');
    socket.on.mock.calls.find(([event]) => event === 'data')[1]('{"id":1,"error":{}}\n');
    await expect(answer).rejects.toMatchObject({ message: 'Electrum error', code: undefined });
    const second = local.request('y');
    socket.on.mock.calls.find(([event]) => event === 'data')[1]('{"id":2,"error":null,"result":5}\n');
    await expect(second).resolves.toBe(5);
    local.close();
  });
});

describe('socketConnector', () => {
  it('fails when nobody listens', async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await expect(socketConnector({ host: '127.0.0.1', port }, NO_LIMIT_MS)).rejects.toThrow('ECONNREFUSED');
  });

  it('times out on a connection that never completes', async () => {
    const socket = Object.assign(new EventEmitter(), { destroy: jest.fn() });
    const pending = connectWith((() => socket) as never, { host: '127.0.0.1', port: 1 }, 200);
    socket.emit('timeout');
    await expect(pending).rejects.toThrow('Electrum connect timed out');
    expect(socket.destroy).toHaveBeenCalled();
  });
});
