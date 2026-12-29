import { AddressInfo, Socket, createServer } from 'net';
import { CheckStorage } from '../../../src/sync/spark/check-storage';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';

/** One message of the Postgres protocol from the server: its type, its length and its body. */
function message(type: string, body: string): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, Buffer.from(body, 'latin1')]);
}

/** A server that takes every login and answers a query with no rows, but only while `answers` is true. */
async function setup() {
  const state = { answers: true, queries: 0, open: new Set<Socket>() };
  const server = createServer((socket) => {
    let started = false;
    state.open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => state.open.delete(socket));
    socket.on('data', (data) => {
      if (!started) {
        started = true;
        socket.write(Buffer.concat([message('R', '\0\0\0\0'), message('Z', 'I')]));
      } else if (data.toString('latin1', 0, 1) === 'Q') {
        state.queries++;
        if (state.answers) {
          socket.write(Buffer.concat([message('C', 'SELECT 0\0'), message('Z', 'I')]));
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const log = new MemoryLogger();
  const storage = new CheckStorage(`postgres://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/spark`, log);
  const stop = async () => {
    state.open.forEach((socket) => socket.destroy());
    await storage.close();
    await new Promise((resolve) => server.close(resolve));
  };
  const read = (signal?: AbortSignal) =>
    storage.query('SELECT 1', [], signal).then(
      (rows) => rows,
      () => 'failed',
    );
  return { state, log, storage, read, stop };
}

describe('CheckStorage', () => {
  it('ends an aborted read on the server too, and has its two connections free again', async () => {
    const { state, storage, read, stop } = await setup();
    try {
      state.answers = false;
      const controller = new AbortController();
      const stalled = [read(controller.signal), read(controller.signal)];
      await pollUntil(() => state.queries === 2);
      // The third finds no connection free; its time is over before it gets one, so it sends no query.
      const late = new AbortController();
      const waiting = read(late.signal);
      late.abort();
      controller.abort();
      await expect(Promise.all([...stalled, waiting])).resolves.toEqual(['failed', 'failed', 'failed']);
      await pollUntil(() => state.open.size === 0);
      expect(state.queries).toBe(2);
      state.answers = true;
      await expect(Promise.all([read(new AbortController().signal), storage.query('SELECT 1')])).resolves.toEqual([
        [],
        [],
      ]);
    } finally {
      await stop();
    }
  });

  it('outlives a connection that breaks, during a read and while it is idle', async () => {
    const { state, log, read, stop } = await setup();
    try {
      state.answers = false;
      const broken = read();
      await pollUntil(() => state.queries === 1);
      state.open.forEach((socket) => socket.destroy());
      await expect(broken).resolves.toBe('failed');
      state.answers = true;
      await expect(read()).resolves.toEqual([]);
      state.open.forEach((socket) => socket.destroy());
      await pollUntil(() => log.messages('error').length > 0);
      expect(log.messages()).toEqual(['database connection lost']);
      await expect(read()).resolves.toEqual([]);
    } finally {
      await stop();
    }
  });
});
