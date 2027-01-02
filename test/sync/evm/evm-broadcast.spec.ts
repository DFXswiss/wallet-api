import { keccak256 } from '../../../src/ens/keccak';
import { TRANSFER_TOPIC, addressTopic, encodeWord } from '../../../src/evm/evm-abi';
import { Hex, bytesOf, hexOf } from '../../../src/evm/evm-hex';
import { EVM_NETWORKS } from '../../../src/evm/evm-networks';
import {
  EvmFollowedVersion,
  EvmSendStart,
  afterEvent,
  nextStep,
  possibleOf,
  sendEvent,
} from '../../../src/evm/evm-payment-states';
import { AlchemyProvider } from '../../../src/sync/evm/alchemy-provider';
import type { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import { EvmParents } from '../../../src/sync/evm/evm-ancestry';
import { EvmBroadcastJob } from '../../../src/sync/evm/evm-broadcast.job';
import { SENDING_MS } from '../../../src/sync/evm/evm-payment-store';
import type { EvmReceipt } from '../../../src/sync/evm/evm-provider';
import { EvmRpcClient, REQUEST_START_MS } from '../../../src/sync/evm/evm-rpc-client';
import { SyncMetrics } from '../../../src/sync/metrics';
import { pollUntil } from '../../support/poll';

// What the broadcaster does with the answers it gets and in which order versions go out, with the store in memory. The
// same against Postgres and the simulator is in evm-payments.db-spec.ts.

const HEAD = { height: 100, hash: `0x${'aa'.repeat(32)}` as Hex, time: new Date(0) };
const FROM: Hex = `0x${'a1'.repeat(20)}`;
const TO: Hex = `0x${'b2'.repeat(20)}`;
const OTHER: Hex = `0x${'c3'.repeat(20)}`;
const original: EvmFollowedVersion = {
  id: '1',
  version: 0,
  status: 'broadcast',
  sent: true,
  height: null,
  endedHeight: null,
  sends: 1,
  sendingMs: 0,
};
const unsent: EvmFollowedVersion = { ...original, status: 'queued', sent: false, sends: 0 };
const cancellation: EvmFollowedVersion = { ...unsent, id: '2', version: 1 };
/** The signed bytes of each version. */
const RAW: Readonly<Record<string, Hex>> = { '1': '0x02', '2': '0x03' };
const hashOf = (raw: Hex) => hexOf(keccak256(bytesOf(raw)));

type Answer = { result: unknown } | { error: { code: number; message: string } };
const REFUSED: Answer = { error: { code: -32000, message: 'invalid sender' } };

/**
 * One payment in memory with the deployed client of the provider, which knows no transaction. `queue` are the versions
 * the next takes answer, `dropped` those that are looked for. Every `job()` is a service of its own on the same payment,
 * as two containers are during a deployment.
 */
function payment(versions: EvmFollowedVersion[]) {
  const sent: string[] = [];
  /** What became of each version that was taken. */
  const outcomes: unknown[] = [];
  const queue: string[] = [];
  const dropped: string[] = [];
  const held: ((answer: Answer) => void)[] = [];
  const options = {
    isHeld: false,
    inWait: () => undefined as void,
    afterStart: () => undefined as void,
    /** The receipts the provider answers, one after the other; none after the last. */
    receipts: [] as unknown[],
    /** What the provider says of the transaction of a payment. */
    known: null as unknown,
  };
  // Every block below the head has its hash, as far as a test names no other parent.
  const parents = new EvmParents();
  parents.note(HEAD.hash, HEAD.hash);
  const metrics = new SyncMetrics();
  const row = (id: string) => ({
    id,
    hash: hashOf(RAW[id]),
    raw: RAW[id],
    from: FROM,
    callTo: TO,
    callValue: '0',
    callData: '0x',
    kind: 'cancel',
    action: 'transfer',
    result: null as unknown,
    nonce: '1',
    status: find(id).status,
    attempts: 0,
    sends: find(id).sends,
    ageMs: 0,
  });
  const find = (id: string) => versions.find((version) => version.id === id);
  const write = (id: string, change: Partial<EvmFollowedVersion>) => {
    const at = versions.findIndex((version) => version.id === id);
    versions[at] = { ...versions[at], ...change };
  };
  const endSend = async (_network: string, { id }: { id: string }, start: EvmSendStart, isSent: boolean) => {
    if (find(id)?.sends === start.number) {
      write(id, { sends: start.number - (isSent ? 0 : 1), ...(start.isAlone ? { sendingMs: 0 } : {}) });
    }
  };
  const end = jest.fn(async (..._decision: unknown[]) => true);
  const store = {
    followBlocks: async () => 0,
    takeQueued: async () => (queue.length === 0 ? null : row(queue.shift())),
    takeConfirmable: async () => null as unknown,
    unseen: async () => dropped.splice(0).map(row),
    nextStep: async (_network: string, { id }: { id: string }) => nextStep(versions, id),
    startSend: async (_network: string, { id }: { id: string }): Promise<EvmSendStart | null> => {
      if (nextStep(versions, id) !== 'send') {
        return null;
      }
      const { sends, sendingMs } = find(id);
      write(id, { sends: sends + 1, sendingMs: SENDING_MS });
      options.afterStart();
      return { number: sends + 1, isAlone: sendingMs === 0 };
    },
    endSend,
    wait: async (_network: string, { id }: { id: string }) => void outcomes.push(`${id} waits`),
    saveUnsent: async ({ id }: { id: string }, start: EvmSendStart | null, { nextMs }: { nextMs: number }) =>
      void outcomes.push({ id, start: start?.number ?? null, nextMs }),
    saveUnseen: async ({ id }: { id: string }, nextMs: number) => void outcomes.push({ id, nextMs }),
    replace: async (
      _network: string,
      _head: unknown,
      _payment: unknown,
      _pauses: unknown,
      { height }: { height: number },
    ) => {
      const before = [...versions];
      versions.splice(0, versions.length, ...afterEvent(before, { type: 'overtaken', height }));
      return versions.filter((version, at) => version !== before[at]).length;
    },
    saveSent: async (network: string, { id }: { id: string }, start: EvmSendStart, { answer }: { answer: 'known' }) => {
      const event = sendEvent(versions, id, start, answer);
      versions.splice(0, versions.length, ...afterEvent(versions, event));
      await endSend(network, { id }, start, true);
      outcomes.push(`${id} ${event.type}`);
      return event.type;
    },
    saveSeen: async (_network: string, { id }: { id: string }, nextMs: number) => {
      const before = [...versions];
      versions.splice(0, versions.length, ...afterEvent(before, { type: 'seen', id }));
      outcomes.push({ id, seen: nextMs });
      return versions.some((version, at) => version !== before[at]);
    },
    versionsOf: async () => [] as unknown[],
    end,
    pending: async () => ({ queued: 0, broadcast: 0, oldestSeconds: 0, nextMs: null as null }),
  };
  function job() {
    let next = '';
    const budget = {
      block: () => undefined as void,
      take: async () => {
        if (next === 'eth_sendRawTransaction') {
          options.inWait();
        }
      },
    } as unknown as ComputeBudget;
    const rpc = new EvmRpcClient({
      network: 'Base',
      url: 'https://provider.example',
      use: 'payment',
      budget,
      fetchImpl: async (_url, init) => {
        const { id, method, params } = JSON.parse(String(init.body));
        let answer: Answer = { result: null };
        if (method === 'eth_sendRawTransaction') {
          sent.push(params[0]);
          const accepted = { result: hashOf(params[0]) };
          answer = options.isHeld ? await new Promise<Answer>((resolve) => held.push(resolve)) : accepted;
        } else if (method === 'eth_getTransactionReceipt') {
          answer = { result: options.receipts.shift() ?? null };
        } else if (method === 'eth_getTransactionByHash') {
          answer = { result: options.known };
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, ...answer }));
      },
    });
    const requestIf = rpc.requestIf.bind(rpc);
    jest.spyOn(rpc, 'requestIf').mockImplementation((method, params, isWanted) => {
      next = method;
      return requestIf(method, params, isWanted);
    });
    const provider = new AlchemyProvider(EVM_NETWORKS.Base, rpc);
    const broadcaster = new EvmBroadcastJob({
      network: EVM_NETWORKS.Base,
      chainId: EVM_NETWORKS.Base.chainId,
      store: store as never,
      provider,
      parents,
      isConfirmed: () => true,
      wake: { in: () => undefined },
      metrics,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
      heads: { head: async () => HEAD as never },
    });
    return { run: () => broadcaster.run(), provider };
  }
  return { versions, sent, outcomes, queue, dropped, held, options, parents, metrics, store, row, end, job };
}

afterEach(() => jest.restoreAllMocks());

describe('the last decision before a payment is sent', () => {
  it.each([
    ['one no node knows anymore', original],
    ['one that was never sent', unsent],
  ])('withholds %s once its cancellation is queued while it waits for the budget', async (_name, first) => {
    const own = payment([first]);
    (first === unsent ? own.queue : own.dropped).push('1');
    own.options.inWait = () => void own.versions.push(cancellation);
    await own.job().run();
    expect(own.versions).toEqual([first, cancellation]);
    expect(own.sent).toEqual([]);
    // Nothing was tried: what was queued is taken again at once and follows the other one from then on.
    expect(own.outcomes).toEqual([
      first === unsent ? { id: '1', start: null, nextMs: 0 } : { id: '1', nextMs: 60_000 },
    ]);
  });

  it.each([
    ['one no node knows anymore', original],
    ['one that was never sent', unsent],
  ])('sends %s when nothing came in between', async (_name, first) => {
    const own = payment([first]);
    (first === unsent ? own.queue : own.dropped).push('1');
    await own.job().run();
    expect(own.sent).toEqual([RAW['1']]);
    expect(own.versions).toEqual([{ ...original, sends: first.sends + 1 }]);
  });
});

describe('a cancellation that is queued while the payment is on its way to a node again', () => {
  it('goes out only after that has arrived', async () => {
    const own = payment([original]);
    own.options.isHeld = true;
    own.dropped.push('1');
    const again = own.job().run();
    await pollUntil(() => own.held.length === 1);
    // The bytes of the payment have left and no node has answered yet.
    own.versions.push(cancellation);
    own.queue.push('2');
    await own.job().run();
    expect(own.sent).toEqual([RAW['1']]);
    expect(own.outcomes).toEqual(['2 waits']);
    own.held[0]({ result: hashOf(RAW['1']) });
    await again;
    own.options.isHeld = false;
    own.queue.push('2');
    await own.job().run();
    expect(own.sent).toEqual([RAW['1'], RAW['2']]);
    expect(own.outcomes.at(-1)).toBe('2 sent');
  });

  it('is not overtaken by it when the process was paused between the permission and the request', async () => {
    const own = payment([original]);
    own.dropped.push('1');
    let now = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    own.options.afterStart = () => {
      // The permission is stored; then nothing runs for longer than it is good for.
      now += REQUEST_START_MS + 1;
      own.versions.push(cancellation);
      own.options.afterStart = () => undefined;
    };
    await own.job().run();
    expect(own.sent).toEqual([]);
    // Nothing went out, so the start does not count, and the cancellation waits for nothing.
    expect(own.versions[0]).toMatchObject({ sends: 1, sendingMs: 0 });
    own.queue.push('2');
    await own.job().run();
    expect(own.sent).toEqual([RAW['2']]);
  });

  it('waits for the whole time of a request without an answer', async () => {
    const own = payment([original]);
    own.options.isHeld = true;
    own.dropped.push('1');
    const again = own.job().run();
    await pollUntil(() => own.held.length === 1);
    own.versions.push(cancellation);
    own.held[0]({ error: { code: -32000, message: 'internal error' } });
    await again;
    expect(nextStep(own.versions, '2')).toBe('wait');
  });
});

describe('the answer to a payment that was sent twice', () => {
  /** Two services have handed the same bytes to a node, and neither has an answer yet. */
  async function twice() {
    const own = payment([unsent]);
    own.options.isHeld = true;
    own.queue.push('1', '1');
    const runs: Promise<unknown>[] = [];
    for (const count of [1, 2]) {
      const { run } = own.job();
      // Each service takes it once.
      const rest = own.queue.splice(1);
      runs.push(run());
      await pollUntil(() => own.held.length === count);
      own.queue.push(...rest);
    }
    return { ...own, runs };
  }

  it('is no refusal of the payment when the first one is refused after the second one was accepted', async () => {
    const { versions, held, runs, outcomes } = await twice();
    // The node has accepted the second one; that answer is still on its way when the refusal of the first one comes.
    held[0](REFUSED);
    await runs[0];
    expect(versions).toMatchObject([{ status: 'broadcast', sent: true }]);
    held[1]({ result: hashOf(RAW['1']) });
    await runs[1];
    expect(versions).toMatchObject([{ status: 'broadcast', sent: true }]);
    expect(outcomes).toEqual(['1 sent', '1 sent']);
  });

  it('is none either when that acceptance is stored already, or when the second one is refused too', async () => {
    const accepted = await twice();
    accepted.held[1]({ result: hashOf(RAW['1']) });
    await accepted.runs[1];
    accepted.held[0](REFUSED);
    await accepted.runs[0];
    expect(accepted.versions).toMatchObject([{ status: 'broadcast', sent: true }]);
    const refused = await twice();
    refused.held[1](REFUSED);
    await refused.runs[1];
    refused.held[0](REFUSED);
    await refused.runs[0];
    expect(refused.versions).toMatchObject([{ status: 'broadcast', sent: true }]);
  });

  it('is one for the only start of it', async () => {
    const own = payment([unsent]);
    own.options.isHeld = true;
    own.queue.push('1');
    const run = own.job().run();
    await pollUntil(() => own.held.length === 1);
    own.held[0](REFUSED);
    await run;
    expect(own.versions).toMatchObject([{ status: 'rejected', sent: false }]);
  });

  it('counts a request the provider asked to wait for after it was sent', async () => {
    const own = payment([unsent]);
    own.options.isHeld = true;
    own.queue.push('1');
    const { run } = own.job();
    const first = run();
    await pollUntil(() => own.held.length === 1);
    own.held[0]({ error: { code: 429, message: 'exceeded' } });
    await first;
    expect(own.outcomes).toEqual([{ id: '1', start: 1, nextMs: 5_000 }]);
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    own.queue.push('1');
    const second = own.job().run();
    await pollUntil(() => own.held.length === 2);
    own.held[1](REFUSED);
    await second;
    expect(own.versions).toMatchObject([{ status: 'broadcast', sent: true }]);
  });

  it('keeps the reason when a payment that is sent again is refused, and decides nothing', async () => {
    const own = payment([original]);
    own.options.isHeld = true;
    own.dropped.push('1');
    const endSend = jest.spyOn(own.store, 'endSend');
    const run = own.job().run();
    await pollUntil(() => own.held.length === 1);
    own.held[0](REFUSED);
    await run;
    const start: EvmSendStart = { number: 2, isAlone: true };
    expect(endSend.mock.calls).toEqual([['Base', expect.objectContaining({ id: '1' }), start, true, 'invalid']]);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sends: 2 }]);
  });

  it('is no acceptance when it names another transaction', async () => {
    const own = payment([unsent]);
    own.options.isHeld = true;
    own.queue.push('1');
    const run = own.job().run();
    await pollUntil(() => own.held.length === 1);
    own.held[0]({ result: hashOf(RAW['2']) });
    await run;
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
  });
});

describe('a queued payment no node answers', () => {
  const NO_ANSWER: Answer = { error: { code: -32000, message: 'internal error' } };

  /** One attempt without an answer, while every read works: the chain counts this nonce at the confirmed depth. */
  async function attempt(own: ReturnType<typeof payment>, nonce: number) {
    own.options.isHeld = true;
    own.queue.push('1');
    const { run, provider } = own.job();
    jest.spyOn(provider, 'block').mockResolvedValue({ height: 90, hash: HEAD.hash, time: new Date(0) });
    jest.spyOn(provider, 'nonce').mockResolvedValue(nonce);
    const ran = run();
    await pollUntil(() => own.held.length === 1);
    own.held.shift()(NO_ANSWER);
    await ran;
  }

  it('ends as replaced once another transaction has used its nonce at the confirmed depth', async () => {
    const own = payment([unsent]);
    // The nonce of the payment is 1: the first look says that it is unused, the second one that it is used.
    await attempt(own, 1);
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    await attempt(own, 2);
    expect(own.versions).toMatchObject([{ status: 'replaced', endedHeight: 90 }]);
    // It was handed out by its attempts alone, and keeps their pause.
    expect(own.sent).toEqual([RAW['1'], RAW['1']]);
    expect(own.outcomes).toEqual([
      { id: '1', start: 1, nextMs: 5_000 },
      { id: '1', start: 2, nextMs: 5_000 },
    ]);
  });

  it('gets the block of its own receipt, although its nonce is used', async () => {
    const own = payment([unsent]);
    const saveHeight = jest.fn(async () => true);
    Object.assign(own.store, { saveHeight });
    own.options.receipts.push({
      transactionHash: hashOf(RAW['1']),
      blockNumber: '0x5a',
      blockHash: HEAD.hash,
      from: FROM,
      to: TO,
      gasUsed: '0x1',
      effectiveGasPrice: '0x1',
      status: '0x1',
      logs: [],
    });
    await attempt(own, 2);
    expect(saveHeight).toHaveBeenCalledTimes(1);
    expect(saveHeight).toHaveBeenCalledWith('Base', HEAD, expect.objectContaining({ id: '1' }), {
      height: 90,
      hash: HEAD.hash,
      provenBelow: HEAD.hash,
    });
    expect(own.versions).toMatchObject([{ status: 'queued' }]);
  });

  /** What a node says of the payment while it waits for a block. */
  const WAITING = {
    hash: hashOf(RAW['1']),
    from: FROM,
    to: TO,
    nonce: '0x1',
    value: '0x0',
    blockNumber: null as string | null,
  };
  const possible = ({ versions }: ReturnType<typeof payment>) =>
    possibleOf(
      versions.map((version) => ({ ...version, kind: 'payment' as const })),
      false,
    );

  it('is sent as soon as a node shows it, however often the replies are lost, and can be replaced then', async () => {
    const own = payment([unsent]);
    await attempt(own, 1);
    await attempt(own, 1);
    // Two replies lost and no node shows it: nobody knows whether anything left.
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 2 }]);
    expect(possible(own).cancel).toEqual({ possible: false, reason: 'PaymentNotBroadcast' });
    own.options.known = WAITING;
    own.outcomes.length = 0;
    await attempt(own, 1);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sent: true, sends: 3 }]);
    expect(possible(own)).toEqual({ speedUp: { possible: true }, cancel: { possible: true } });
    expect(own.outcomes).toEqual([
      { id: '1', start: 3, nextMs: 5_000 },
      { id: '1', seen: 60_000 },
      { id: '1', nextMs: 60_000 },
    ]);
    expect(own.metrics.get('wallet_sync_evm_payments_total', { network: 'Base', result: 'broadcast' })).toBe(1);
    // From here on it is followed: it is not handed out again while a node has it.
    own.dropped.push('1');
    await own.job().run();
    expect(own.sent).toHaveLength(3);
  });

  it.each<[string, object]>([
    ['another transaction', { hash: hashOf(RAW['2']) }],
    ['another sender', { from: OTHER }],
    ['another nonce', { nonce: '0x2' }],
    ['another target', { to: OTHER }],
    ['another value', { value: '0x1' }],
  ])('stays queued when a node answers its look with %s', async (_name, wrong) => {
    const own = payment([unsent]);
    own.options.known = { ...WAITING, ...wrong };
    await attempt(own, 1);
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    // Only the pause of its attempt counts.
    expect(own.outcomes).toEqual([{ id: '1', start: 1, nextMs: 5_000 }]);
  });

  it('stays queued when its stored hash is not that of the signed bytes', async () => {
    const own = payment([unsent]);
    const { row } = own;
    own.store.takeQueued = async () => (own.queue.length === 0 ? null : { ...row(own.queue.shift()), raw: RAW['2'] });
    own.options.known = WAITING;
    await attempt(own, 1);
    expect(own.versions).toMatchObject([{ status: 'queued' }]);
  });
});

describe('the receipt that decides a payment', () => {
  it.each<[string, object]>([
    ['is removed', { removed: true }],
    ['is of another transaction', { transactionHash: hashOf(RAW['2']) }],
    ['is of another block', { blockHash: `0x${'bb'.repeat(32)}` }],
  ])('proves no token payment while its transfer %s, and does once that is put right', async (_name, wrong) => {
    const own = payment([{ ...original, height: 10 }]);
    const token = { kind: 'payment', callData: '0xa9059cbb', result: { assetId: 'x', recipient: OTHER, amount: '5' } };
    const transfer = {
      address: TO,
      topics: [TRANSFER_TOPIC, addressTopic(FROM), addressTopic(OTHER)],
      data: encodeWord(5n),
      logIndex: '0x0',
      transactionHash: hashOf(RAW['1']),
      blockHash: HEAD.hash,
      blockNumber: '0xa',
      removed: false,
    };
    const receipt = (log: object) => ({
      transactionHash: hashOf(RAW['1']),
      blockNumber: '0xa',
      blockHash: HEAD.hash,
      from: FROM,
      to: TO,
      gasUsed: '0x1',
      effectiveGasPrice: '0x1',
      status: '0x1',
      logs: [log],
    });
    own.options.receipts.push(receipt({ ...transfer, ...wrong }), receipt(transfer));
    const due: unknown[] = [];
    own.store.takeConfirmable = async () => due.shift() ?? null;
    for (const ends of [0, 1]) {
      due.push({ ...own.row('1'), ...token });
      await own.job().run();
      // Neither confirmed nor reverted by an answer that contradicts itself.
      expect(own.end).toHaveBeenCalledTimes(ends);
    }
    const block = { height: 10, hash: HEAD.hash, provenBelow: HEAD.hash };
    expect(own.end.mock.calls).toEqual([['Base', HEAD, expect.objectContaining({ id: '1' }), 'confirmed', block]]);
  });

  const receiptOf = (rest: Partial<EvmReceipt> = {}): EvmReceipt => ({
    hash: hashOf(RAW['1']),
    height: 10,
    blockHash: HEAD.hash,
    from: FROM,
    to: TO,
    success: true,
    fee: 1n,
    l1Fee: 0n,
    feeKnown: true,
    transfers: [],
    ...rest,
  });

  it.each<[string, Partial<EvmReceipt>, number]>([
    ['is that of its hash, its sender and its target', {}, 1],
    ['is none with another hash', { hash: hashOf(RAW['2']) }, 0],
    ['is none with another sender', { from: OTHER }, 0],
    ['is none with another target', { to: OTHER }, 0],
    ['is none without a target', { to: null }, 0],
  ])('%s', async (_name, rest, ends) => {
    const own = payment([{ ...original, height: 10 }]);
    const due = [own.row('1')];
    own.store.takeConfirmable = async () => due.shift() ?? null;
    const { run, provider } = own.job();
    jest.spyOn(provider, 'receipt').mockResolvedValue(receiptOf(rest));
    await run();
    expect(own.end).toHaveBeenCalledTimes(ends);
  });

  it('is none of a block the head is not on, though it has the confirmed depth and a node says so twice', async () => {
    const own = payment([{ ...original, height: 10 }]);
    // The head B:100 was stored after A:99 while a node that is behind still had that: the receipt is of A:10.
    const [a, b] = ['cc', 'dd'].map((byte) => `0x${byte.repeat(32)}` as Hex);
    own.parents.note(HEAD.hash, b);
    own.parents.note(b, b);
    own.parents.note(a, a);
    const due = [own.row('1'), own.row('1')];
    own.store.takeConfirmable = async () => due.shift() ?? null;
    const { run, provider } = own.job();
    const receipt = jest.spyOn(provider, 'receipt').mockResolvedValue(receiptOf({ blockHash: a }));
    await run();
    expect(receipt).toHaveBeenCalledTimes(2);
    expect(own.end).not.toHaveBeenCalled();
    // The receipt of the block that is there decides it.
    due.push(own.row('1'));
    receipt.mockResolvedValue(receiptOf({ blockHash: b }));
    await run();
    expect(own.end.mock.calls).toEqual([
      ['Base', HEAD, expect.anything(), 'confirmed', { height: 10, hash: b, provenBelow: HEAD.hash }],
    ]);
  });

  it.each([{ from: OTHER }, { to: OTHER }])('gives a payment that is looked for no block with %j', async (rest) => {
    const own = payment([original]);
    own.dropped.push('1');
    const saveHeight = jest.fn(async () => true);
    Object.assign(own.store, { saveHeight });
    const { run, provider } = own.job();
    jest.spyOn(provider, 'receipt').mockResolvedValue(receiptOf(rest));
    await run();
    expect(saveHeight).not.toHaveBeenCalled();
    // It is asked again soon, and nothing is sent: this answer does not say that there is no receipt either.
    expect(own.outcomes).toEqual([{ id: '1', nextMs: 5_000 }]);
    expect(own.sent).toEqual([]);
  });
});
