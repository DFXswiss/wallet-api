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
  settled,
} from '../../../src/evm/evm-payment-states';
import { AlchemyProvider } from '../../../src/sync/evm/alchemy-provider';
import type { ComputeBudget } from '../../../src/sync/evm/compute-budget';
import { EvmParents } from '../../../src/sync/evm/evm-ancestry';
import { EvmUnfinished } from '../../../src/sync/evm/evm-hops';
import { EvmPaymentProof, EvmProvenTransaction } from '../../../src/sync/evm/evm-payment-proof';
import {
  EVM_HANDOVER_EXPIRED_ERROR,
  EvmPaymentSyncStore,
  HANDOVER_EXCLUDED,
  SENDING_MS,
} from '../../../src/sync/evm/evm-payment-store';
import {
  EvmBroadcastAnswer,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
} from '../../../src/sync/evm/evm-provider';
import { EvmRpcClient, REQUEST_START_MS } from '../../../src/sync/evm/evm-rpc-client';
import { SyncMetrics } from '../../../src/sync/metrics';
import { pollUntil } from '../../support/poll';
import { paymentJobs } from './support/payment-jobs.fixtures';

// What the sender and the follower of payments do with the answers they get and in which order versions go out, with the
// store in memory. The same against Postgres and the simulator is in evm-payments.db-spec.ts.

/** The hash of the block of this height on the chain of the head. */
const blockHash = (height: number): Hex => `0xaa${height.toString(16).padStart(62, '0')}`;
const HEAD = { height: 100, hash: blockHash(100), time: new Date(0) };
/** A block of the confirmed depth, which is 30 on Base. */
const DEEP = 65;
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
const provenAt = (height: number, hash = hashOf(RAW['1'])): EvmProvenTransaction => ({
  hash,
  block: { height, hash: blockHash(height), provenBelow: HEAD.hash },
});

/** What a node answers beside the protocol and the id of the request, which an answer can replace. */
type Answer = { result?: unknown; error?: unknown; id?: unknown; jsonrpc?: string };
const REFUSED: Answer = { error: { code: -32000, message: 'invalid sender' } };
const NO_ANSWER: Answer = { error: { code: -32000, message: 'internal error' } };
/** What a node says of the payment while it waits for a block. */
const WAITING = {
  hash: hashOf(RAW['1']),
  from: FROM,
  to: TO,
  nonce: '0x1',
  value: '0x0',
  blockNumber: null as string | null,
};

/** The row of a payment as the store answers it. */
const rowOf = (id: string, { status, sends, height }: EvmFollowedVersion) => ({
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
  status,
  attempts: 0,
  sends,
  height: height === null ? null : String(height),
  ageMs: 0,
  isTold: false,
  addressNonce: '1',
  isNamed: false,
  lookAt: 'now',
});

const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
const heads = { head: async () => HEAD as never };

/**
 * One payment in memory with the deployed client of the provider, which knows no transaction. `queue` are the versions
 * the next takes of the sender answer, `due` those of the follower. Every `job()` is a service of its own on the same
 * payment, as two containers are during a deployment.
 */
function payment(versions: EvmFollowedVersion[]) {
  const sent: string[] = [];
  /** What became of each version that was taken. */
  const outcomes: unknown[] = [];
  const queue: string[] = [];
  const due: string[] = [];
  const held: ((answer: Answer) => void)[] = [];
  const options = {
    isHeld: false,
    inWait: () => undefined as void,
    afterStart: () => undefined as void,
    /** The receipts the provider answers, one after the other; none after the last. */
    receipts: [] as unknown[],
    /** What the provider says of the transaction of a payment. */
    known: { result: null } as Answer,
    /** The block from which on the chain counts the nonce of the payment as used. */
    usedAt: Infinity,
    /** The transactions the provider has in that block. */
    transactions: [] as { hash: Hex; from: Hex; nonce: number }[],
    /** Every page of that block says that there is another one. */
    isPartial: false,
    /** What the provider answers to these methods, for the client itself where a test takes its mocks away. */
    answers: {} as Record<string, Answer>,
  };
  const parents = new EvmParents();
  for (let height = 1; height <= HEAD.height; height += 1) {
    parents.note(blockHash(height), blockHash(height - 1));
  }
  const metrics = new SyncMetrics();
  const find = (id: string) => versions.find((version) => version.id === id);
  const row = (id: string) => rowOf(id, find(id));
  const write = (id: string, change: Partial<EvmFollowedVersion>) => {
    const at = versions.findIndex((version) => version.id === id);
    versions[at] = { ...versions[at], ...change };
  };
  /** Stores the versions; answers how many changed. */
  const put = (after: readonly EvmFollowedVersion[]): number => {
    const before = versions.splice(0, versions.length, ...after);
    return versions.filter((version, at) => version !== before[at]).length;
  };
  /** Carries an event out. */
  const change = (event: Parameters<typeof afterEvent>[1]): number => put(afterEvent([...versions], event));
  const endSend = async (_network: string, { id }: { id: string }, start: EvmSendStart, isSent: boolean) => {
    if (find(id)?.sends === start.number) {
      write(id, { sends: start.number - (isSent ? 0 : 1), ...(start.isAlone ? { sendingMs: 0 } : {}) });
    }
  };
  const end = jest.fn(async (..._decision: unknown[]) => true);
  const saveHeight = jest.fn(
    async (_network: string, _head: unknown, { id }: { id: string }, { block }: EvmProvenTransaction) =>
      change({ type: 'mined', id, height: block.height }),
  );
  const store = {
    expireHandovers: async () => 0,
    takeQueued: async () => (queue.length === 0 ? null : row(queue.shift())),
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
    saveUnsent: async (
      { id }: { id: string },
      start: EvmSendStart | null,
      { nextMs, lookMs }: { nextMs: number; lookMs?: number },
    ) => {
      outcomes.push({ id, start: start?.number ?? null, nextMs });
      if (lookMs === 0) {
        due.push(id);
      }
    },
    saveSent: async (network: string, { id }: { id: string }, start: EvmSendStart, { answer }: { answer: 'known' }) => {
      const event = sendEvent(versions, id, start, answer);
      change(event);
      await endSend(network, { id }, start, true);
      outcomes.push(`${id} ${event.type}`);
      return event.type;
    },
    pendingSends: async () => ({ queued: 0, oldestSeconds: 0, nextMs: null as null }),
    followBlocks: async () => undefined as void,
    unreadNonces: async () => [] as Hex[],
    takeDue: async () => due.splice(0).map(row) as object[],
    sendAgain: async ({ id }: { id: string }) => void queue.push(id),
    saveUnseen: async ({ id }: { id: string }, nextMs: number, ahead: number | null = null) =>
      void outcomes.push({ id, nextMs, ...(ahead === null ? {} : { ahead }) }),
    saveSeen: async (_network: string, { id }: { id: string }) => {
      outcomes.push(`${id} seen`);
      return change({ type: 'seen', id }) > 0;
    },
    versionsOf: async () => versions.map(({ id }) => row(id)),
    replace: async (_network: string, _head: unknown, _payment: unknown, { block }: EvmProvenTransaction) =>
      change({ type: 'overtaken', height: block.height }),
    saveHeight,
    end,
    settle: async () => put(settled([...versions])),
    pendingLooks: async () => ({ broadcast: 0, nextMs: null as null }),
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
          answer = options.known;
        } else if (method in options.answers) {
          answer = options.answers[method];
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
    jest
      .spyOn(provider, 'nonce')
      .mockImplementation(async (_address, hash) => (parseInt(hash.slice(-2), 16) >= options.usedAt ? 2 : 1));
    jest.spyOn(provider, 'nonceUser').mockImplementation(async (height, address, nonce, skip = 0) => {
      const listed = height === options.usedAt ? options.transactions : [];
      const user = listed.find((transaction) => transaction.from === address && transaction.nonce === nonce);
      return {
        hash: blockHash(height),
        // With one of somebody else, as every block has.
        transactions: [hashOf('0x04'), ...listed.map(({ hash }) => hash)],
        user: user?.hash ?? null,
        next: options.isPartial ? skip + 1 : null,
      };
    });
    const jobs = paymentJobs(
      {
        network: EVM_NETWORKS.Base,
        chainId: EVM_NETWORKS.Base.chainId,
        store: store as never,
        provider,
        parents,
        isConfirmed: () => true,
        metrics,
        log,
      },
      heads,
    );
    return { ...jobs, provider };
  }
  return { versions, sent, outcomes, queue, due, held, options, metrics, store, row, end, saveHeight, job };
}

afterEach(() => jest.restoreAllMocks());

describe('the last decision before a payment is sent', () => {
  it.each([
    ['one no node knows anymore', original],
    ['one that was never sent', unsent],
  ])('withholds %s once its cancellation is queued while it waits for the budget', async (_name, first) => {
    const own = payment([first]);
    (first === unsent ? own.queue : own.due).push('1');
    own.options.inWait = () => void own.versions.push(cancellation);
    await own.job().run();
    expect(own.versions).toEqual([first, cancellation]);
    expect(own.sent).toEqual([]);
    // Nothing was tried: what was queued is taken again at once and follows the other one from then on.
    const withheld = { id: '1', start: null as null, nextMs: 0 };
    expect(own.outcomes).toEqual(first === unsent ? [withheld] : [{ id: '1', nextMs: 60_000 }, withheld]);
  });

  it.each([
    ['one no node knows anymore', original],
    ['one that was never sent', unsent],
  ])('sends %s when nothing came in between', async (_name, first) => {
    const own = payment([first]);
    (first === unsent ? own.queue : own.due).push('1');
    await own.job().run();
    expect(own.sent).toEqual([RAW['1']]);
    expect(own.versions).toEqual([{ ...original, sends: first.sends + 1 }]);
  });
});

describe('a cancellation that is queued while the payment is on its way to a node again', () => {
  it('goes out only after that has arrived', async () => {
    const own = payment([original]);
    own.options.isHeld = true;
    own.due.push('1');
    const again = own.job().run();
    await pollUntil(() => own.held.length === 1);
    // The bytes of the payment have left and no node has answered yet.
    own.versions.push(cancellation);
    own.queue.push('2');
    await own.job().run();
    expect(own.sent).toEqual([RAW['1']]);
    expect(own.outcomes.at(-1)).toBe('2 waits');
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
    own.due.push('1');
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
    own.due.push('1');
    const again = own.job().run();
    await pollUntil(() => own.held.length === 1);
    own.versions.push(cancellation);
    own.held[0](NO_ANSWER);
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

  it('counts a request the provider asked to wait for after it was sent', async () => {
    const own = payment([unsent]);
    await answered(own, { error: { code: 429, message: 'exceeded' } });
    expect(own.outcomes[0]).toEqual({ id: '1', start: 1, nextMs: 5_000 });
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    await answered(own, REFUSED);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sent: true }]);
  });

  it('keeps the reason when a payment that is sent again is refused, and decides nothing', async () => {
    const own = payment([original]);
    own.options.isHeld = true;
    own.due.push('1');
    const endSend = jest.spyOn(own.store, 'endSend');
    const run = own.job().run();
    await pollUntil(() => own.held.length === 1);
    own.held[0](REFUSED);
    await run;
    const start: EvmSendStart = { number: 2, isAlone: true };
    expect(endSend.mock.calls).toEqual([['Base', expect.objectContaining({ id: '1' }), start, true, 'invalid']]);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sends: 2 }]);
  });
});

/** One attempt of the queued payment, which the node answers with this. */
async function answered(own: ReturnType<typeof payment>, answer: Answer): Promise<void> {
  own.options.isHeld = true;
  own.queue.push('1');
  const ran = own.job().run();
  await pollUntil(() => own.held.length === 1);
  own.held.shift()(answer);
  await ran;
}

describe('the refusal of the only start of a payment', () => {
  it('rejects it when it is definite and nothing says otherwise', async () => {
    const own = payment([unsent]);
    await answered(own, REFUSED);
    expect(own.versions).toMatchObject([{ status: 'rejected', sent: false }]);
  });

  // Each class of answer that is not one definite outcome of exactly this request.
  it.each<[string, Answer]>([
    ['of another request', { ...REFUSED, id: 999 }],
    ['of no request', { ...REFUSED, id: null }],
    ['beside an acceptance', { ...REFUSED, result: hashOf(RAW['1']) }],
    ['beside an empty result', { ...REFUSED, result: null }],
    ['of another protocol', { ...REFUSED, jsonrpc: '1.0' }],
    ['without a code', { error: { message: 'invalid sender' } }],
    ['without a text', { error: { code: -32000 } }],
    ['with a code that is not about the transaction', { error: { code: -32603, message: 'invalid sender' } }],
    ['with a text nobody knows', { error: { code: -32000, message: 'something else' } }],
    ['only mentioned in its text', { error: { code: -32000, message: 'retry after invalid sender' } }],
    ['that is the acceptance of another transaction', { result: hashOf(RAW['2']) }],
  ])('releases nothing when it is one %s', async (_name, answer) => {
    const own = payment([unsent]);
    await answered(own, answer);
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    // It counts as on its way for as long as the request could take.
    expect(own.versions[0].sendingMs).toBe(SENDING_MS);
  });

  it('releases nothing when a node shows the payment all the same', async () => {
    const own = payment([unsent]);
    own.options.known = { result: WAITING };
    await answered(own, REFUSED);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sent: true }]);
  });

  it('releases nothing while no node can be asked for the payment, also when it is refused once more', async () => {
    const own = payment([unsent]);
    own.options.known = NO_ANSWER;
    await answered(own, REFUSED);
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    await answered(own, REFUSED);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sends: 2 }]);
  });
});

describe('a payment whose nonce is used', () => {
  const winner = { hash: hashOf(RAW['2']), from: FROM, nonce: 1 };

  it.each([
    ['queued', unsent],
    ['broadcast', original],
  ] as const)('stays %s without a limit until the transaction that used it is proven', async (status, first) => {
    const own = payment([first]);
    const look = async () => {
      own.due.push('1');
      await own.job().follow();
    };
    own.options.usedAt = DEEP;
    // No receipt, and what was read of the block names none of the address: nobody knows yet who used the nonce.
    own.options.isPartial = true;
    for (const transactions of [[], [{ ...winner, from: OTHER }], [{ ...winner, nonce: 2 }]]) {
      own.options.transactions = transactions;
      await look();
      expect(own.versions).toEqual([first]);
      expect(own.outcomes.splice(0)).toEqual([{ id: '1', nextMs: 60_000 }]);
    }
    expect(own.versions[0].status).toBe(status);
    expect(own.sent).toEqual([]);
    own.options.transactions = [winner];
    await look();
    expect(own.versions).toMatchObject([{ status: 'replaced', endedHeight: DEEP }]);
    expect(own.metrics.get('wallet_sync_evm_payments_total', { network: 'Base', result: 'replaced' })).toBe(1);
  });

  it.each([
    ['queued', unsent],
    ['broadcast', original],
  ] as const)('is not %s anymore once its block was read in full without any version of it', async (_status, first) => {
    const own = payment([first, { ...first, id: '2', version: 1 }]);
    const replace = jest.spyOn(own.store, 'replace');
    own.options.usedAt = DEEP;
    own.due.push('1');
    await own.job().follow();
    // A contract creation by delegated code raises the nonce, and no transaction of that nonce exists.
    expect(own.versions).toMatchObject([1, 2].map(() => ({ status: 'replaced', height: null, endedHeight: DEEP })));
    const { block } = provenAt(DEEP);
    const passed = { absent: [hashOf(RAW['1']), hashOf(RAW['2'])], block };
    expect(replace.mock.calls).toEqual([['Base', HEAD, expect.objectContaining({ id: '1' }), passed]]);
    expect(own.sent).toEqual([]);
    expect(own.metrics.get('wallet_sync_evm_payments_total', { network: 'Base', result: 'replaced' })).toBe(1);
  });

  it('gets its own block when that lists it, also where nothing says that it used the nonce', async () => {
    const own = payment([original]);
    own.options.usedAt = DEEP;
    own.options.transactions = [{ ...winner, hash: hashOf(RAW['1']), from: OTHER }];
    own.due.push('1');
    await own.job().follow();
    expect(own.versions).toEqual([{ ...original, height: DEEP }]);
  });

  it('is not replaced by a transaction that can still be reorganised', async () => {
    const own = payment([original]);
    // One block above the confirmed depth.
    own.options.usedAt = HEAD.height - EVM_NETWORKS.Base.confirmations + 2;
    own.options.transactions = [winner];
    own.due.push('1');
    await own.job().follow();
    expect(own.versions).toEqual([original]);
  });

  it('gets its own block when that proves it and only its receipt is missing', async () => {
    const own = payment([original]);
    own.options.usedAt = DEEP;
    own.options.transactions = [{ ...winner, hash: hashOf(RAW['1']) }];
    own.due.push('1');
    await own.job().follow();
    expect(own.versions).toEqual([{ ...original, height: DEEP }]);
    expect(own.saveHeight.mock.calls).toEqual([['Base', HEAD, expect.objectContaining({ id: '1' }), provenAt(DEEP)]]);
  });

  it('is not replaced while a node leaves transactions of that block out, and gets the block once all are there', async () => {
    const own = payment([original]);
    own.options.usedAt = DEEP;
    const listed = [hashOf('0x04'), hashOf(RAW['1'])].map((hash, at) => ({
      ...{ hash, from: at === 0 ? OTHER : FROM, to: TO, nonce: '0x1', value: '0x0' },
      ...{ blockHash: blockHash(DEEP), blockNumber: '0x41', transactionIndex: `0x${at}` },
    }));
    const answer = (transactions: unknown[]) => ({
      eth_getBlockByNumber: { result: { number: '0x41', hash: blockHash(DEEP), transactions } },
      eth_getBlockTransactionCountByHash: { result: '0x2' },
    });
    const look = async () => {
      const { follow, provider } = own.job();
      // The client itself reads the block.
      (provider.nonceUser as jest.Mock).mockRestore();
      own.due.push('1');
      await follow();
    };
    for (const part of [[listed[0]], [], [listed[1]]]) {
      own.options.answers = answer(part);
      await look();
      expect(own.versions).toEqual([original]);
      expect(own.outcomes.splice(0)).toEqual([{ id: '1', nextMs: 5_000 }]);
    }
    expect(own.sent).toEqual([]);
    own.options.answers = answer(listed);
    await look();
    expect(own.versions).toEqual([{ ...original, height: DEEP }]);
  });

  describe('that a node names a block for without its receipt', () => {
    const look = async (own: ReturnType<typeof payment>) => {
      own.options.known = { result: { ...WAITING, blockNumber: '0x5a' } };
      own.due.push('1');
      await own.job().follow();
    };

    it('gets that block when the block itself holds it', async () => {
      const own = payment([original]);
      own.options.usedAt = 90;
      own.options.transactions = [{ ...winner, hash: hashOf(RAW['1']) }];
      await look(own);
      expect(own.saveHeight.mock.calls).toEqual([['Base', HEAD, expect.objectContaining({ id: '1' }), provenAt(90)]]);
      expect(own.versions).toEqual([{ ...original, height: 90 }]);
      // Whether it did what it should is said by its receipt alone.
      expect(own.end).not.toHaveBeenCalled();
    });

    it('gets none when the block does not hold it, is not sent again, and is looked for again soon', async () => {
      const own = payment([original]);
      await look(own);
      expect(own.versions).toEqual([original]);
      expect(own.sent).toEqual([]);
      expect(own.outcomes).toEqual([{ id: '1', nextMs: 5_000 }]);
    });
  });

  it('gets the block of its own receipt', async () => {
    const own = payment([unsent]);
    own.options.usedAt = 90;
    own.options.receipts.push({
      transactionHash: hashOf(RAW['1']),
      blockNumber: '0x5a',
      blockHash: blockHash(90),
      from: FROM,
      to: TO,
      gasUsed: '0x1',
      effectiveGasPrice: '0x1',
      status: '0x1',
      logs: [],
    });
    await answered(own, NO_ANSWER);
    expect(own.saveHeight.mock.calls).toEqual([['Base', HEAD, expect.objectContaining({ id: '1' }), provenAt(90)]]);
    expect(own.versions).toMatchObject([{ status: 'broadcast', height: 90 }]);
  });
});

describe('what a look finds', () => {
  type Own = ReturnType<typeof payment>;
  const receiptAt = (height: number) => ({
    transactionHash: hashOf(RAW['1']),
    blockNumber: `0x${height.toString(16)}`,
    blockHash: blockHash(height),
    ...{ from: FROM, to: TO, gasUsed: '0x1', effectiveGasPrice: '0x1', status: '0x1', logs: [] as unknown[] },
  });
  const listed = { hash: hashOf(RAW['1']), from: FROM, nonce: 1 };
  const inBlock = { ...original, height: 10 };
  const ended: EvmFollowedVersion = { ...cancellation, status: 'confirmed', sent: true, height: 10, endedHeight: 10 };
  const gapsOf = ({ metrics }: Own) => metrics.get('wallet_sync_evm_payment_event_gaps_total', { network: 'Base' });
  const nonceUsed = (own: Own, height: number, transactions: Own['options']['transactions'] = []) =>
    Object.assign(own.options, { usedAt: height, transactions });

  // Every branch of a look that changes what became of the payment: what the chain and the nodes say, and what comes of it.
  const branches: [string, EvmFollowedVersion[], (own: Own) => unknown, (own: Own) => unknown, unknown][] = [
    [
      'the block of its receipt',
      [original],
      (own) => own.options.receipts.push(receiptAt(90)),
      (own) => own.versions[0].height,
      90,
    ],
    [
      'the block a node names, which holds it',
      [original],
      (own) => {
        own.options.known = { result: { ...WAITING, blockNumber: '0x5a' } };
        nonceUsed(own, 90, [listed]);
      },
      (own) => own.versions[0].height,
      90,
    ],
    [
      'its block by the used nonce',
      [original],
      (own) => nonceUsed(own, DEEP, [listed]),
      (own) => own.versions[0].height,
      DEEP,
    ],
    [
      'another transaction with its nonce',
      [original],
      (own) => nonceUsed(own, DEEP, [{ ...listed, hash: hashOf(RAW['2']) }]),
      (own) => own.versions[0].status,
      'replaced',
    ],
    [
      'that its nonce passed without a transaction',
      [original],
      (own) => nonceUsed(own, DEEP),
      (own) => own.versions[0].status,
      'replaced',
    ],
    [
      'the end at its block',
      [inBlock],
      (own) => own.options.receipts.push(receiptAt(10)),
      (own) => own.end.mock.calls.length,
      1,
    ],
    [
      'another block than the stored one',
      [inBlock],
      (own) => own.options.receipts.push(receiptAt(90)),
      (own) => own.versions[0].height,
      90,
    ],
    ['the end of another version', [original, ended], () => undefined, (own) => own.versions[0].status, 'replaced'],
  ];

  describe.each(branches)('%s', (_name, versions, arrange, outcome, expected) => {
    it.each([
      ['is a gap of the events when only the timer brought the look', {}, 1],
      ['is none when news made it due', { isTold: true }, undefined],
      ['is none when the history names it', { isNamed: true }, undefined],
      ['is none when a read of its nonce told of it', { addressNonce: '2' }, undefined],
    ] as [string, object, number | undefined][])('%s', async (_case, news, gaps) => {
      const own = payment([...versions]);
      const { follow } = own.job();
      jest.spyOn(heads, 'head').mockResolvedValueOnce({ ...HEAD, height: 5 } as never);
      await follow();
      own.store.takeDue = async () => own.due.splice(0).map((id) => ({ ...own.row(id), ...news }));
      arrange(own);
      own.due.push('1');
      await follow();
      expect(outcome(own)).toBe(expected);
      expect(gapsOf(own)).toBe(gaps);
    });
  });

  // The service starts at the first head; then the timer alone finds the payment in a block at or below that height.
  it.each<[string, object, number, boolean, number | undefined]>([
    ['is no gap in the first head the service saw', {}, 100, true, undefined],
    ['is no gap in a block below the first head, which is still on the chain', {}, 90, true, undefined],
    ['is none either once later heads have come', { height: 95, hash: blockHash(95) }, 90, true, undefined],
    ['is a gap in the block that replaced the first head', { hash: `0x${'bb'.repeat(32)}` }, 100, true, 1],
    ['is a gap below a first head a reorg took', { height: 95, hash: `0x${'bb'.repeat(32)}` }, 90, true, 1],
    ['is a gap when nobody can say whether that head is on the chain', {}, 90, false, 1],
  ])('%s', async (_name, first, height, isKnown, gaps) => {
    const own = payment([original]);
    const { follow } = own.job();
    jest.spyOn(heads, 'head').mockResolvedValueOnce({ ...HEAD, ...first } as never);
    await follow();
    if (!isKnown) {
      jest.spyOn(EvmPaymentProof.prototype, 'holds').mockRejectedValue(new EvmProviderUnavailable('no answer'));
    }
    own.options.receipts.push(receiptAt(height));
    own.due.push('1');
    await follow();
    expect(own.versions).toMatchObject([{ height }]);
    expect(gapsOf(own)).toBe(gaps);
  });

  it('fails on a defect while it asks whether the first head is still on the chain', async () => {
    const own = payment([original]);
    jest.spyOn(EvmPaymentProof.prototype, 'holds').mockRejectedValue(new Error('a defect'));
    own.options.receipts.push(receiptAt(90));
    own.due.push('1');
    await expect(own.job().follow()).rejects.toThrow('a defect');
  });

  // What is found later without an event is a gap again, unless the look could not answer the news it came by.
  it.each<[string, Answer, boolean]>([
    ['answers its news when nothing came of them', { result: WAITING }, false],
    [
      'keeps its news while a node names a block that does not prove it',
      { result: { ...WAITING, blockNumber: '0x5a' } },
      true,
    ],
    ['keeps its news while a node names a block above the head', { result: { ...WAITING, blockNumber: '0x65' } }, true],
    ['keeps its news when no node answers', NO_ANSWER, true],
  ])('%s', async (_name, known, isKept) => {
    const own = payment([original]);
    const saveUnseen = jest.spyOn(own.store, 'saveUnseen');
    own.store.takeDue = async () => own.due.splice(0).map((id) => ({ ...own.row(id), isTold: true }));
    own.options.known = known;
    own.due.push('1');
    await own.job().follow();
    expect(saveUnseen.mock.calls.map(([row]) => row)).toEqual([expect.objectContaining({ isTold: isKept })]);
  });
});

describe('a queued payment no node answers', () => {
  const possible = ({ versions }: ReturnType<typeof payment>) =>
    possibleOf(
      versions.map((version) => ({ ...version, kind: 'payment' as const })),
      false,
    );

  it('is sent as soon as a node shows it, however often the replies are lost, and can be replaced then', async () => {
    const own = payment([unsent]);
    await answered(own, NO_ANSWER);
    await answered(own, NO_ANSWER);
    // Two replies lost and no node shows it: nobody knows whether anything left.
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 2 }]);
    expect(possible(own).cancel).toEqual({ possible: false, reason: 'PaymentNotBroadcast' });
    own.options.known = { result: WAITING };
    own.outcomes.length = 0;
    await answered(own, NO_ANSWER);
    expect(own.versions).toMatchObject([{ status: 'broadcast', sent: true, sends: 3 }]);
    expect(possible(own)).toEqual({ speedUp: { possible: true }, cancel: { possible: true } });
    expect(own.outcomes).toEqual([{ id: '1', start: 3, nextMs: 5_000 }, '1 seen', { id: '1', nextMs: 60_000 }]);
    expect(own.metrics.get('wallet_sync_evm_payments_total', { network: 'Base', result: 'broadcast' })).toBe(1);
    // From here on it is followed: it is not handed out again while a node has it.
    own.due.push('1');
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
    own.options.known = { result: { ...WAITING, ...wrong } };
    await answered(own, NO_ANSWER);
    expect(own.versions).toMatchObject([{ status: 'queued', sends: 1 }]);
    expect(own.outcomes).toEqual([
      { id: '1', start: 1, nextMs: 5_000 },
      { id: '1', nextMs: 5_000 },
    ]);
  });

  it('stays queued when its stored hash is not that of the signed bytes', async () => {
    const own = payment([unsent]);
    own.store.takeDue = async () => own.due.splice(0).map((id) => ({ ...own.row(id), raw: RAW['2'] }));
    own.options.known = { result: WAITING };
    await answered(own, NO_ANSWER);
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
      blockHash: blockHash(10),
      blockNumber: '0xa',
      removed: false,
    };
    const receipt = (entry: object) => ({
      transactionHash: hashOf(RAW['1']),
      blockNumber: '0xa',
      blockHash: blockHash(10),
      from: FROM,
      to: TO,
      gasUsed: '0x1',
      effectiveGasPrice: '0x1',
      status: '0x1',
      logs: [entry],
    });
    own.options.receipts.push(receipt({ ...transfer, ...wrong }), receipt(transfer));
    own.store.takeDue = async () => own.due.splice(0).map((id) => ({ ...own.row(id), ...token }));
    for (const ends of [0, 1]) {
      own.due.push('1');
      await own.job().follow();
      // Neither confirmed nor reverted by an answer that contradicts itself.
      expect(own.end).toHaveBeenCalledTimes(ends);
    }
    expect(own.end.mock.calls).toEqual([
      ['Base', HEAD, expect.objectContaining({ id: '1' }), 'confirmed', provenAt(10)],
    ]);
  });

  const receiptOf = (rest: Partial<EvmReceipt> = {}): EvmReceipt => ({
    hash: hashOf(RAW['1']),
    height: 10,
    blockHash: blockHash(10),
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
    own.due.push('1');
    const { follow, provider } = own.job();
    jest.spyOn(provider, 'receipt').mockResolvedValue(receiptOf(rest));
    await follow();
    expect(own.end).toHaveBeenCalledTimes(ends);
  });

  it('is none of a block the head is not on, though it has the confirmed depth and a node says so twice', async () => {
    const own = payment([{ ...original, height: 10 }]);
    const { follow, provider } = own.job();
    const fork: Hex = `0x${'cc'.repeat(32)}`;
    const receipt = jest.spyOn(provider, 'receipt').mockResolvedValue(receiptOf({ blockHash: fork }));
    for (const times of [1, 2]) {
      own.due.push('1');
      await follow();
      expect(receipt).toHaveBeenCalledTimes(times);
    }
    expect(own.end).not.toHaveBeenCalled();
    // The receipt of the block that is there decides it.
    own.due.push('1');
    receipt.mockResolvedValue(receiptOf());
    await follow();
    expect(own.end.mock.calls).toEqual([['Base', HEAD, expect.anything(), 'confirmed', provenAt(10)]]);
  });

  it.each([{ from: OTHER }, { to: OTHER }, { blockHash: `0x${'cc'.repeat(32)}` as Hex }])(
    'gives a payment that is looked for no block with %j',
    async (rest) => {
      const own = payment([original]);
      own.due.push('1');
      const { run, provider } = own.job();
      jest.spyOn(provider, 'receipt').mockResolvedValue(receiptOf(rest));
      await run();
      expect(own.saveHeight).not.toHaveBeenCalled();
      // It is asked again soon, and nothing is sent: this answer does not say that there is no receipt either.
      expect(own.outcomes).toEqual([{ id: '1', nextMs: 5_000 }]);
      expect(own.sent).toEqual([]);
    },
  );
});

describe('a look that cannot end yet', () => {
  it.each(['receipt', 'transaction'])('keeps the block above the head a node names in the %s', async (named) => {
    const own = payment([original]);
    const above = { transactionHash: hashOf(RAW['1']), blockHash: blockHash(101), blockNumber: '0x65', from: FROM };
    const receipt = {
      ...above,
      to: TO,
      gasUsed: '0x1',
      effectiveGasPrice: '0x1',
      status: '0x1',
      logs: [] as unknown[],
    };
    if (named === 'receipt') {
      own.options.receipts.push(receipt);
    } else {
      own.options.known = { result: { ...WAITING, blockNumber: '0x65' } };
    }
    own.due.push('1');
    await own.job().follow();
    // The head of that height makes it due, whatever the pause is.
    expect(own.outcomes).toEqual([{ id: '1', nextMs: 5_000, ahead: 101 }]);
  });

  it.each([null, 10])('goes on a minute later with a proof that is not finished (block %p)', async (height) => {
    const own = payment([{ ...original, height }]);
    const { follow, provider } = own.job();
    jest.spyOn(provider, 'receipt').mockRejectedValue(new EvmUnfinished('Base'));
    own.due.push('1');
    await follow();
    expect(own.outcomes).toEqual([{ id: '1', nextMs: 60_000 }]);
    expect(own.end).not.toHaveBeenCalled();
    expect(own.metrics.get('wallet_sync_evm_budget_stops_total', { network: 'Base' })).toBe(1);
  });
});

describe('a node that does not answer one payment', () => {
  /** Payments of different addresses, each with a store that only says what was done with it. */
  function many() {
    const queue: string[] = [];
    const due: string[] = [];
    const told: string[] = [];
    const gates = new Map<string, () => void>();
    /** Whether the nonce of an address has to be read, which the provider answers only behind a gate. */
    const own = { isWaiting: false };
    const bytes = (name: string): Hex => `0x${Buffer.from(name).toString('hex')}`;
    const payments = new Map<Hex, string>();
    const row = (name: string, height: number | null) => {
      payments.set(hashOf(bytes(name)), name);
      payments.set(bytes(name), name);
      const version = height === null ? unsent : { ...original, height };
      return { ...rowOf('1', version), id: name, raw: bytes(name), hash: hashOf(bytes(name)) };
    };
    /** Waits behind a gate for the payments whose name begins with `slow`, and for no other one. */
    const pass = async (key: Hex) => {
      const name = payments.get(key);
      if (name.startsWith('slow')) {
        await new Promise<void>((resolve) => gates.set(name, resolve));
      }
    };
    const store = {
      expireHandovers: async () => 0,
      takeQueued: async () => (queue.length === 0 ? null : row(queue.shift(), null)),
      nextStep: async () => 'send',
      startSend: async () => ({ number: 1, isAlone: true }),
      saveSent: async (_network: string, { id }: { id: string }) => void told.push(`${id} sent`),
      pendingSends: async () => ({ queued: queue.length, oldestSeconds: 0, nextMs: queue.length > 0 ? 0 : null }),
      followBlocks: async () => undefined as void,
      unreadNonces: async (_network: string, _height: number, _limit: number, without: readonly Hex[]) =>
        [FROM].filter((address) => own.isWaiting && !without.includes(address)),
      saveNonce: async (_network: string, _head: unknown, _address: Hex, nonce: number) => told.push(`nonce ${nonce}`),
      takeDue: async (_network: string, _head: unknown, _height: number, _pauseMs: number, limit: number) =>
        due.splice(0, limit).map((name) => row(name, 10)),
      end: async (_network: string, _head: unknown, { id }: { id: string }) => told.push(`${id} ended`) > 0,
      pendingLooks: async () => ({ broadcast: 0, nextMs: due.length > 0 ? 0 : null }),
    };
    const provider: Partial<EvmProvider> = {
      nonce: () => new Promise((resolve) => gates.set('nonce', () => resolve(5))),
      broadcast: async (raw, mayGo): Promise<EvmBroadcastAnswer> => {
        await mayGo();
        await pass(raw);
        return 'accepted';
      },
      receipt: async (hash) => {
        await pass(hash);
        return {
          ...{ hash, height: 10, blockHash: blockHash(10), from: FROM, to: TO, success: true },
          ...{ fee: 1n, l1Fee: 0n, feeKnown: true, transfers: [] },
        };
      },
    };
    const parents = new EvmParents();
    for (let height = 1; height <= HEAD.height; height += 1) {
      parents.note(blockHash(height), blockHash(height - 1));
    }
    const jobs = paymentJobs(
      {
        network: EVM_NETWORKS.Base,
        chainId: EVM_NETWORKS.Base.chainId,
        store: store as never,
        provider: provider as EvmProvider,
        parents,
        isConfirmed: () => true,
        metrics: new SyncMetrics(),
        log,
      },
      heads,
    );
    return { ...jobs, own, queue, due, told, gates };
  }

  it('holds no payment either when it does not answer the nonce of an address', async () => {
    const { own, follower, due, told, gates } = many();
    own.isWaiting = true;
    due.push('mined');
    await follower.run();
    await pollUntil(() => gates.has('nonce') && told.length === 1);
    expect(told).toEqual(['mined ended']);
    // Nor is it asked twice at one head.
    await follower.run();
    gates.get('nonce')();
    await follower.nonces.flights.landed();
    await follower.run();
    await follower.nonces.flights.landed();
    expect(told).toEqual(['mined ended', 'nonce 5']);
  });

  it('holds neither a block of confirmed depth nor the payment a new notification tells of', async () => {
    const own = many();
    own.queue.push('slow');
    // The run is over while its send hangs.
    await own.sender.run();
    await pollUntil(() => own.gates.has('slow'));
    own.due.push('mined');
    await own.follow();
    expect(own.told).toEqual(['mined ended']);
    own.queue.push('new');
    await own.sender.run();
    await pollUntil(() => own.told.length === 2);
    expect(own.told).toEqual(['mined ended', 'new sent']);
    expect(own.sender.flights.ids).toEqual(['slow']);
    own.gates.get('slow')();
    await own.sender.flights.landed();
    expect(own.told.at(-1)).toBe('slow sent');
  });

  it('holds no other payment when it is the follow-up of one that hangs', async () => {
    const own = many();
    own.due.push('slow', 'mined');
    await own.follower.run();
    await pollUntil(() => own.told.length === 1);
    own.queue.push('new');
    await own.sender.run();
    await own.sender.flights.landed();
    expect(own.told).toEqual(['mined ended', 'new sent']);
    own.gates.get('slow')();
    await own.follower.flights.landed();
    expect(own.told.at(-1)).toBe('slow ended');
  });

  it('takes no more than twenty at once, and the next one as soon as one of them is over', async () => {
    const own = many();
    const slow = Array.from({ length: 20 }, (_, at) => `slow ${at}`);
    own.queue.push(...slow, 'last');
    await own.sender.run();
    await pollUntil(() => own.gates.size === 20);
    await own.sender.run();
    expect([own.queue, own.sender.flights.free]).toEqual([['last'], 0]);
    own.gates.get('slow 7')();
    await pollUntil(() => own.sender.flights.free === 1);
    await own.sender.run();
    await pollUntil(() => own.told.includes('last sent'));
    expect(own.told).toEqual(['slow 7 sent', 'last sent']);
    own.gates.forEach((open) => open());
    await own.sender.flights.landed();
    expect(own.told).toHaveLength(21);
  });
});

// The payment of an OpenCryptoPay link: its provider broadcasts it, this service hands it to no node. On a database, with
// a restart, a retry and the roll-back of a reorganization: evm-payments.db-spec.ts.
describe('a payment its provider broadcasts', () => {
  /** The store over a database that records its statements and answers what `answer` says. */
  function recording(answer: (sql: string) => unknown[] = () => []) {
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    const query = async (sql: string, params: readonly unknown[] = []) => {
      calls.push({ sql, params });
      return answer(sql);
    };
    const db = { query, transaction: <T>(work: (tx: { query: typeof query }) => Promise<T>) => work({ query }) };
    return { calls, store: new EvmPaymentSyncStore(db as never) };
  }
  const squeezed = (sql: string) => sql.replace(/\s+/g, ' ');
  const queuedVersion = { ...unsent, id: '7', from: FROM, nonce: '1' };

  it('is left out by the one condition of every statement that hands a payment to a node', async () => {
    expect(HANDOVER_EXCLUDED).toBe('"handover_until" IS NULL');
    const { calls, store } = recording((sql) =>
      sql.includes('"broadcast_at" IS NOT NULL AS "sent"') ? [queuedVersion] : [],
    );
    // The take, whatever made the row due: a submit, a retry, a restart or the roll-back of a reorganization.
    expect(await store.takeQueued('Base', 5_000, 60_000, [])).toBeNull();
    expect(squeezed(calls[0].sql)).toContain(
      `o."next_attempt_at" <= clock_timestamp() AND o.${HANDOVER_EXCLUDED} AND NOT (o."id" = ANY($4::bigint[]))`,
    );
    // The second send of one no node knows anymore.
    await store.sendAgain({ id: '7' });
    expect(squeezed(calls[1].sql)).toContain(`"status" = 'broadcast' AND "height" IS NULL AND ${HANDOVER_EXCLUDED}`);
    // The wake-up of the broadcaster and its count.
    await store.pendingSends('Base', []);
    expect(squeezed(calls[2].sql)).toContain(`"next_attempt_at" IS NOT NULL AND ${HANDOVER_EXCLUDED}`);
    // The note of a start, the last guard: without it nothing goes out, also for a row that was taken before it became one.
    calls.length = 0;
    expect(await store.startSend('Base', { id: '7', from: FROM, nonce: '1' } as never)).toBeNull();
    const noted = calls[calls.length - 1];
    expect(squeezed(noted.sql)).toContain(`WHERE "id" = $1 AND ${HANDOVER_EXCLUDED} RETURNING "id"`);
    expect(noted.params).toEqual(['7', 1, SENDING_MS]);
  });

  it('notes a start only for a payment this service sends', async () => {
    const { store } = recording((sql) =>
      sql.includes('"broadcast_at" IS NOT NULL AS "sent"')
        ? [queuedVersion]
        : sql.includes('RETURNING "id"')
          ? [{ id: '7' }]
          : [],
    );
    expect(await store.startSend('Base', { id: '7', from: FROM, nonce: '1' } as never)).toEqual({
      number: 1,
      isAlone: true,
    });
  });

  it('ends one that was never handed over before its quote ran out, and no other one', async () => {
    const due = [{ id: '7', from: FROM, nonce: '1' }];
    const { calls, store } = recording((sql) =>
      sql.includes('"handover_sent_at" IS NULL')
        ? due
        : sql.includes('"broadcast_at" IS NOT NULL AS "sent"')
          ? [queuedVersion]
          : [],
    );
    expect(await store.expireHandovers('Base')).toBe(1);
    expect(squeezed(calls[0].sql)).toContain(
      `"status" = 'queued' AND "handover_until" <= clock_timestamp() AND "handover_sent_at" IS NULL`,
    );
    expect(calls[0].sql).toContain('FOR UPDATE SKIP LOCKED');
    // It ends as a refusal, by the one place that decides what becomes of a version.
    const written = calls.find(({ sql }) => sql.includes('jsonb_to_recordset($1::jsonb) AS v('));
    expect(JSON.parse(written?.params[0] as string)).toMatchObject([{ id: '7', status: 'rejected', isChanged: true }]);
    const last = calls[calls.length - 1];
    expect(last.params).toEqual([['7'], EVM_HANDOVER_EXPIRED_ERROR]);
    expect(squeezed(last.sql)).toContain(`WHERE "id" = ANY($1::bigint[]) AND "status" = 'rejected'`);

    const none = recording();
    expect(await none.store.expireHandovers('Base')).toBe(0);
    expect(none.calls).toHaveLength(1);
  });

  it('is ended by every run of the broadcaster, also while the chain is not confirmed, and counted', async () => {
    for (const isConfirmed of [true, false]) {
      const metrics = new SyncMetrics();
      const steps: string[] = [];
      const store = {
        expireHandovers: async () => {
          steps.push('expire');
          return 2;
        },
        takeQueued: async (): Promise<null> => {
          steps.push('take');
          return null;
        },
        pendingSends: async () => ({ queued: 0, oldestSeconds: 0, nextMs: null as null }),
      };
      const { sender } = paymentJobs(
        {
          network: EVM_NETWORKS.Base,
          chainId: EVM_NETWORKS.Base.chainId,
          store: store as never,
          provider: {} as EvmProvider,
          parents: new EvmParents(),
          isConfirmed: () => isConfirmed,
          metrics,
          log,
        },
        heads,
      );
      await sender.run();
      expect(steps).toEqual(isConfirmed ? ['expire', 'take'] : ['expire']);
      expect(metrics.get('wallet_sync_evm_payments_total', { network: 'Base', result: 'handoverExpired' })).toBe(2);
    }
  });

  it('wakes the broadcaster at the end of its quote, also while nothing is sent', async () => {
    for (const [isConfirmed, nextMs, expiryMs, woken] of [
      // The earlier of the two moments.
      [true, 1_000, 4_000, [1_000]],
      [true, 9_000, 4_000, [4_000]],
      [true, null, 4_000, [4_000]],
      // One that is over already is ended by the very next run.
      [true, null, -5, [0]],
      // Without a confirmed chain nothing is sent, so only the end of a quote wakes.
      [false, 1_000, 4_000, [4_000]],
      [false, 1_000, null, []],
      [true, null, null, []],
    ] as const) {
      const steps: string[] = [];
      const wakes: number[] = [];
      const store = {
        expireHandovers: async () => {
          steps.push('expire');
          return 0;
        },
        takeQueued: async (): Promise<null> => {
          steps.push('take');
          return null;
        },
        pendingSends: async () => ({ queued: 0, oldestSeconds: 0, nextMs, expiryMs }),
      };
      const { sender } = paymentJobs(
        {
          network: EVM_NETWORKS.Base,
          chainId: EVM_NETWORKS.Base.chainId,
          store: store as never,
          provider: {} as EvmProvider,
          parents: new EvmParents(),
          isConfirmed: () => isConfirmed,
          metrics: new SyncMetrics(),
          log,
        },
        heads,
        (job, ms) => void (job === 'broadcast' && wakes.push(ms)),
      );
      await sender.run();
      expect([isConfirmed, nextMs, expiryMs, wakes]).toEqual([isConfirmed, nextMs, expiryMs, woken]);
      // The run the wake-up starts ends the payment first, and takes only what a node gets.
      expect(steps).toEqual(isConfirmed ? ['expire', 'take'] : ['expire']);
    }
  });

  it('reads the end of the next quote of a queued one with the wake-up', async () => {
    const pending = { queued: 0, oldestSeconds: 0, nextMs: null as null, expiryMs: 12 };
    const { calls, store } = recording(() => [pending]);
    expect(await store.pendingSends('Base', ['3'])).toEqual(pending);
    const sql = squeezed(calls[0].sql);
    expect(sql).toContain(`min(h."handover_until") - clock_timestamp()`);
    expect(sql).toContain(
      `h."handover_until" IS NOT NULL AND h."status" = 'queued' ` +
        `AND (h."handover_sent_at" IS NULL OR h."handover_until" > clock_timestamp())) AS "expiryMs"`,
    );
    // What a node gets stays without them.
    expect(sql).toContain(`"next_attempt_at" IS NOT NULL AND ${HANDOVER_EXCLUDED}`);
    expect(calls[0].params).toEqual(['Base', ['3']]);
  });

  it('is noted by the follower while no node shows what the provider accepted, and sent by nobody', async () => {
    const own = payment([original]);
    const noted: [string, boolean][] = [];
    Object.assign(own.store, {
      takeDue: async () => own.due.splice(0).map((id) => ({ ...own.row(id), isHandover: true })),
      noteHandoverLook: async ({ id }: { id: string }, isUnseen: boolean) => void noted.push([id, isUnseen]),
    });
    own.due.push('1');
    await own.job().run();
    expect(noted).toEqual([['1', true]]);
    // Not marked to be sent again, and nothing went to a node.
    expect([own.queue, own.sent]).toEqual([[], []]);
    expect(own.versions).toEqual([original]);

    // A node shows it: the note ends.
    own.options.known = { result: WAITING };
    own.due.push('1');
    await own.job().run();
    expect(noted).toEqual([
      ['1', true],
      ['1', false],
    ]);
    expect([own.queue, own.sent]).toEqual([[], []]);
  });

  it('notes the first look that found it at no node, and writes only a change', async () => {
    const { calls, store } = recording();
    await store.noteHandoverLook({ id: '7' }, true);
    await store.noteHandoverLook({ id: '7' }, false);
    expect(calls.map(({ params }) => params)).toEqual([
      ['7', true],
      ['7', false],
    ]);
    const sql = squeezed(calls[0].sql);
    expect(sql).toContain(`SET "handover_unseen_since" = CASE WHEN $2::boolean THEN clock_timestamp() END`);
    expect(sql).toContain(
      `WHERE "id" = $1 AND "handover_until" IS NOT NULL AND "status" = 'broadcast' AND "height" IS NULL ` +
        `AND ("handover_unseen_since" IS NULL) = $2::boolean`,
    );
  });

  it('is never sped up, and cancelled only once it is recoverable', () => {
    const version = { version: 0, kind: 'payment', height: null } as const;
    const speedUp = { possible: false, reason: 'SpeedUpNotPossible' };
    for (const status of ['queued', 'broadcast'] as const) {
      expect(possibleOf([{ ...version, status }], false, { recoverable: false })).toEqual({
        speedUp,
        cancel: { possible: false, reason: 'PaymentNotCancellable' },
      });
      expect(possibleOf([{ ...version, status }], false, { recoverable: true })).toEqual({
        speedUp,
        cancel: { possible: true },
      });
    }
  });
});
