import { channel } from 'node:diagnostics_channel';
import { type AddressInfo, type Socket } from 'node:net';
import { type Server, createServer } from 'node:http';
import { CLAIM_TRANSFER_PATH, ClaimCall, SessionOwner, followClaimCalls } from '../../../src/sync/spark/claim-calls';

const IDENTITY = `02${'aa'.repeat(32)}`;
const TOKEN = 'session-token';

const flush = async () => {
  for (let turn = 0; turn < 5; turn++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const operatorsAt = (address: string) => ({
  coordinator: { address, identityPublicKey: `03${'c0'.repeat(32)}` },
  network: 1,
});

/** Follows the calls to `address` and notes each with whether it has ended. */
function follow(address: string, owner: SessionOwner = async (token) => (token === TOKEN ? IDENTITY : undefined)) {
  const calls: { identity: string; ended: boolean }[] = [];
  const asked = jest.fn(owner);
  const stop = followClaimCalls(
    operatorsAt(address),
    asked,
  )(({ identityPublicKey, ended }: ClaimCall) => {
    const call = { identity: identityPublicKey, ended: false };
    calls.push(call);
    void ended.then(() => (call.ended = true));
  });
  return { calls, asked, stop };
}

describe('followClaimCalls', () => {
  // What undici publishes is no documented promise of the SDK, so it is checked with the `fetch` the SDK uses.
  describe('with the fetch of this Node', () => {
    let server: Server;
    let address: string;
    let respond: (() => void) | undefined;
    const sockets = new Set<Socket>();

    beforeEach(async () => {
      respond = undefined;
      server = createServer((_request, response) => {
        respond = () => response.writeHead(200).end('answer');
      });
      server.on('connection', (socket) => sockets.add(socket));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
      sockets.forEach((socket) => socket.destroy());
      sockets.clear();
      await new Promise((resolve) => server.close(resolve));
    });

    const claim = (path = CLAIM_TRANSFER_PATH) =>
      fetch(`${address}${path}`, { method: 'POST', headers: { authorization: TOKEN }, body: 'x' });

    const reached = async () => {
      while (!respond) {
        await flush();
      }
      return respond;
    };

    it('hands over a claim call while it runs, and its end once it is answered', async () => {
      const { calls, stop } = follow(address);
      const call = claim();
      const answer = await reached();
      await flush();
      expect(calls).toEqual([{ identity: IDENTITY, ended: false }]);
      answer();
      await (await call).text();
      await flush();
      expect(calls).toEqual([{ identity: IDENTITY, ended: true }]);
      stop();
    });

    it('takes a call that breaks off as ended, and no call of another method', async () => {
      const { calls, stop } = follow(address);
      const other = claim('/spark.SparkService/query_balance');
      (await reached())();
      await other;
      expect(calls).toEqual([]);
      respond = undefined;
      const call = claim().catch(() => 'broken');
      await reached();
      await flush();
      expect(calls).toEqual([{ identity: IDENTITY, ended: false }]);
      sockets.forEach((socket) => socket.destroy());
      await expect(call).resolves.toBe('broken');
      await flush();
      expect(calls).toEqual([{ identity: IDENTITY, ended: true }]);
      stop();
    });
  });

  describe('what it leaves alone', () => {
    const ADDRESS = 'https://0.operator.example';
    const made = (request: Record<string, unknown>) => {
      channel('undici:request:create').publish({ request });
      return request;
    };
    const claimCall = (overrides: Record<string, unknown> = {}) =>
      made({ origin: ADDRESS, path: CLAIM_TRANSFER_PATH, headers: ['Authorization', TOKEN], ...overrides });

    it('asks whose session it is only for a claim call to the coordinator that carries one', async () => {
      const { calls, asked, stop } = follow(ADDRESS);
      claimCall({ origin: 'https://1.operator.example' });
      claimCall({ headers: ['x-session', 'authorization'] });
      claimCall({ headers: undefined });
      claimCall({ path: '/spark.SparkService/claim_transfer_sign_refunds' });
      // The answer to a call nobody follows.
      channel('undici:request:headers').publish({ request: {} });
      await flush();
      expect(asked).not.toHaveBeenCalled();
      claimCall({ headers: ['accept', 'x', 'authorization', 'of-nobody'] });
      await flush();
      expect(asked.mock.calls).toEqual([['of-nobody']]);
      expect(calls).toEqual([]);
      stop();
    });

    it('hands over no call whose session cannot be read, and goes on with the next', async () => {
      const answers: Awaited<ReturnType<SessionOwner>>[] = [IDENTITY];
      let down = true;
      const { calls, stop } = follow(ADDRESS, async () => {
        if (down) {
          throw new Error('db down');
        }
        return answers.shift();
      });
      claimCall();
      await flush();
      expect(calls).toEqual([]);
      down = false;
      const request = claimCall();
      // Ended before the session was read.
      channel('undici:request:headers').publish({ request });
      await flush();
      expect(calls).toEqual([{ identity: IDENTITY, ended: true }]);
      stop();
    });

    it('hands over none after its stop', async () => {
      const { asked, stop } = follow(ADDRESS);
      stop();
      claimCall();
      await flush();
      expect(asked).not.toHaveBeenCalled();
      expect(channel('undici:request:headers').hasSubscribers).toBe(false);
    });
  });
});
