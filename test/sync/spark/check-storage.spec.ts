import { AddressInfo, Socket, createServer } from 'net';
import { CheckStorage } from '../../../src/sync/spark/check-storage';
import { ClaimLeavesError, OperatorClaimLeaves } from '../../../src/sync/spark/claim-leaves';
import { followEvents } from '../../../src/sync/spark/operator-events';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';

const IDENTITY = `02${'ab'.repeat(32)}`;
const OPERATORS = {
  coordinator: { address: 'http://operator', identityPublicKey: `03${'c0'.repeat(32)}` },
  network: 1,
};

/** One message of the Postgres protocol from the server: its type, its length and its body. */
function message(type: string, body = ''): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length + 4);
  return Buffer.concat([Buffer.from(type), length, Buffer.from(body, 'latin1')]);
}
const READY = message('Z', 'I');
/** The end of a query with parameters: the message `Sync`. */
const SYNC = Buffer.from('S\0\0\0\x04', 'latin1');

/**
 * A server that takes logins while `logins` is true and answers queries, with no rows, while `answers` is true; what it
 * did not answer is answered by `release`.
 */
async function setup() {
  const state = { logins: true, answers: true, connections: 0, queries: 0, open: new Set<Socket>() };
  const stalled: (() => void)[] = [];
  const server = createServer((socket) => {
    let started = false;
    state.connections++;
    state.open.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => state.open.delete(socket));
    socket.on('data', (data) => {
      const simple = data.toString('latin1', 0, 1) === 'Q';
      if (!started) {
        started = true;
        if (state.logins) {
          socket.write(Buffer.concat([message('R', '\0\0\0\0'), READY]));
        }
      } else if (simple || data.subarray(-SYNC.length).equals(SYNC)) {
        state.queries++;
        const prepared = simple ? [] : [message('1'), message('2'), message('n')];
        const answer = () => void socket.write(Buffer.concat([...prepared, message('C', 'SELECT 0\0'), READY]));
        if (state.answers) {
          answer();
        } else {
          stalled.push(answer);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const log = new MemoryLogger();
  const storage = new CheckStorage(`postgres://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/spark`, log);
  const stop = async () => {
    await storage.close();
    state.open.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
  };
  const source = new OperatorClaimLeaves(storage, OPERATORS, () => Promise.reject(new Error('no operator')));
  /** The code a check ends with; `no-session` says that its read was answered. */
  const check = (signal = new AbortController().signal) =>
    source
      .waiting(IDENTITY, signal, () => true)
      .then(
        () => 'answered',
        (error: unknown) => (error instanceof ClaimLeavesError ? error.code : `threw ${String(error)}`),
      );
  return { state, log, storage, source, check, stop, release: () => stalled.splice(0).forEach((answer) => answer()) };
}

describe('CheckStorage', () => {
  it('ends a check that waits for a connection, and leaves the two that others hold alone', async () => {
    const { state, check, stop, release } = await setup();
    try {
      state.answers = false;
      const holders = [check(), check()];
      await pollUntil(() => state.queries === 2);
      const late = new AbortController();
      const third = check(late.signal);
      late.abort();
      await expect(third).resolves.toBe('session-timeout');
      expect(state.queries).toBe(2);
      release();
      await expect(Promise.all(holders)).resolves.toEqual(['no-session', 'no-session']);
      // Its turn comes now: it takes no connection and sends no query, and both connections are used again.
      state.answers = true;
      await expect(Promise.all([check(), check()])).resolves.toEqual(['no-session', 'no-session']);
      expect(state).toMatchObject({ connections: 2, queries: 4 });
      expect(state.open.size).toBe(2);
    } finally {
      await stop();
    }
  });

  it.each(['login', 'query'])('closes the connection of a check that ends during a stalled %s', async (step) => {
    const { state, check, stop } = await setup();
    try {
      state.logins = step !== 'login';
      state.answers = false;
      const controller = new AbortController();
      const checks = [check(controller.signal), check(controller.signal)];
      await pollUntil(() => (step === 'login' ? state.connections : state.queries) === 2);
      controller.abort();
      await expect(Promise.all(checks)).resolves.toEqual(['session-timeout', 'session-timeout']);
      await pollUntil(() => state.open.size === 0);
      state.logins = true;
      state.answers = true;
      await expect(check()).resolves.toBe('no-session');
    } finally {
      await stop();
    }
  });

  // Regression: these two reads had no limit. Two of them on a storage that stalled kept both connections for good, and
  // neither a stream nor a check got one again.
  it.each(['the owner of a claim call', 'the session of a stream'])(
    'gives back both connections after stalled reads of %s, and the next reads are answered',
    async (what) => {
      const { state, source, storage, check, stop } = await setup();
      try {
        state.answers = false;
        const stopped = new AbortController();
        const follow = followEvents(OPERATORS, (identity, signal) => source.sessionToken(identity, 0, signal));
        const read = () =>
          (what === 'the owner of a claim call'
            ? source.sessionOwner('token')
            : follow(IDENTITY, stopped.signal, () => undefined)
          ).then(
            () => 'answered',
            () => 'ended',
          );
        const reads = [read(), read()];
        await pollUntil(() => state.queries === 2);
        // Nobody ends them from outside.
        await expect(Promise.all(reads)).resolves.toEqual(['ended', 'ended']);
        await pollUntil(() => state.open.size === 0);
        state.answers = true;
        await expect(check()).resolves.toBe('no-session');
        await expect(follow(IDENTITY, stopped.signal, () => undefined)).rejects.toMatchObject({ code: 'no-session' });
        await expect(storage.query('SELECT 1')).resolves.toEqual([]);
      } finally {
        await stop();
      }
    },
    15_000,
  );

  it('outlives a connection that breaks, during a read and while it is idle', async () => {
    const { state, log, storage, stop } = await setup();
    try {
      state.answers = false;
      const broken = storage.query('SELECT 1').catch(() => 'failed');
      await pollUntil(() => state.queries === 1);
      state.open.forEach((socket) => socket.destroy());
      await expect(broken).resolves.toBe('failed');
      state.answers = true;
      await expect(storage.query('SELECT 1')).resolves.toEqual([]);
      state.open.forEach((socket) => socket.destroy());
      await pollUntil(() => log.messages('error').length > 0);
      expect(log.messages()).toEqual(['database connection lost']);
      await expect(storage.query('SELECT 1')).resolves.toEqual([]);
    } finally {
      await stop();
    }
  });
});
