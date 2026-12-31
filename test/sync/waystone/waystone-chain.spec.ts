import { BlockFacts, blocksSince, sharedHeight } from '../../../src/sync/waystone/waystone-chain';
import { FAUCET_MATURING_BLOCKS, waystoneJob } from '../../../src/sync/waystone/waystone-job';
import {
  NodeResultError,
  NodeTip,
  NodeUnreachableError,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import type { QueuedFaucetRequest, QueuedPayment, WaystoneSyncStore } from '../../../src/sync/waystone/waystone-store';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex } from '../../../src/waystone/p2mr';
import { TRIPLE_KEY, TRIPLE_KEY_2 } from '../../waystone/live/live.fixtures';
import { MemoryLogger } from '../support/fakes';
import { MOCK_COOKIE, MockRpcError, WaystoneNodeMock, blockNotFound, mockTxid } from '../support/waystone-node-mock';

const ADDRESS = liveOutput(fromHex(TRIPLE_KEY)).address;
const ADDRESS_2 = liveOutput(fromHex(TRIPLE_KEY_2)).address;

describe('the way back from a recorded block to the chain of the node', () => {
  let node: WaystoneNodeMock;
  let client: WaystoneNodeClient;

  beforeEach(async () => {
    node = new WaystoneNodeMock();
    client = new WaystoneNodeClient(await node.listen(), '/c', undefined, async () => MOCK_COOKIE);
  });

  afterEach(() => node.close());

  const at = (height: number): NodeTip => ({ hash: node.blockHash(height), height });
  const since = async (anchor: NodeTip | undefined) => {
    const heights: number[] = [];
    for await (const block of blocksSince(client, anchor)) {
      expect(block.hash).toBe(node.blockHash(block.height));
      heights.push(block.height);
    }
    return heights;
  };

  it('answers the blocks mined on the recorded one, highest first', async () => {
    const anchor = at(100);
    expect(await since(anchor)).toEqual([]);
    node.mineTxids([]);
    node.mineTxids([]);
    expect(await since(anchor)).toEqual([102, 101]);
    expect(await sharedHeight(client, anchor, 102)).toBe(100);
  });

  it('starts at the last shared block when the chain became shorter or was replaced', async () => {
    const anchor = at(100);
    node.invalidate(99);
    expect(await since(anchor)).toEqual([]);
    expect(await sharedHeight(client, anchor, 98)).toBe(98);
    node.mineTxids([]);
    expect(await since(anchor)).toEqual([99]);
    expect(await sharedHeight(client, anchor, 99)).toBe(98);
    node.mineTxids([]);
    node.mineTxids([]);
    expect(await since(anchor)).toEqual([101, 100, 99]);
    expect(await sharedHeight(client, anchor, 101)).toBe(98);
  });

  it('goes back to the genesis block without a recorded block, or with one the node does not have', async () => {
    node.height = 3;
    const all = [3, 2, 1, 0];
    expect(await since(undefined)).toEqual(all);
    expect(await sharedHeight(client, undefined, 3)).toBe(0);
    const unknown = { hash: 'ab'.repeat(32), height: 2 };
    const { getblock } = node.handlers;
    node.handlers.getblock = (params) => {
      if (params[0] === unknown.hash) {
        throw blockNotFound();
      }
      return getblock(params);
    };
    expect(await since(unknown)).toEqual(all);
    expect(await sharedHeight(client, unknown, 3)).toBe(0);
  });

  it('takes no node that cannot be reached, and no malformed block, for an unknown one', async () => {
    const anchor = at(100);
    node.invalidate(100);
    node.mineTxids([]);
    node.handlers.getblock = () => null;
    const malformed = 'the node answered getblock with a malformed result';
    await expect(since(anchor)).rejects.toThrow(malformed);
    await expect(sharedHeight(client, anchor, 100)).rejects.toThrow(malformed);
    node.handlers.getblock = () => {
      throw new Error('crash');
    };
    await expect(since(anchor)).rejects.toThrow(NodeUnreachableError);
    await expect(sharedHeight(client, anchor, 100)).rejects.toThrow(NodeUnreachableError);
    // Nor any other error: only the code of an unknown block says that the node does not have it.
    node.handlers.getblock = () => {
      throw new MockRpcError('Block not available (pruned data)', -1);
    };
    await expect(since(anchor)).rejects.toThrow('Block not available (pruned data)');
    await expect(sharedHeight(client, anchor, 100)).rejects.toThrow('Block not available (pruned data)');
  });

  describe('what a job knows of the blocks and outputs of its node', () => {
    const SCRIPT = `5220${'aa'.repeat(32)}`;
    let facts: BlockFacts;
    const reads = () => node.calls.filter((call) => call.method === 'getblock').length;
    const twice = (height: number) => `the node names the block ${node.blockHash(height)} at two heights`;
    /** The outputs of `node.unspents` as a scan answers them. */
    const scanned = async () => (await client.scanScripts([SCRIPT])).unspents;
    const unspent = (byte: string, height: number, coinbase = false, vout = 0) => ({
      txid: byte.repeat(32),
      vout,
      scriptPubKey: SCRIPT,
      amount: 0.5,
      height,
      coinbase,
    });

    beforeEach(() => {
      facts = new BlockFacts(client);
    });

    it('believes the height of a tip by the header of its hash, and reads it once', async () => {
      await facts.tip(at(100));
      await facts.tip(at(100));
      // The parent is known by it.
      await facts.tip(at(99));
      expect(reads()).toBe(1);
      await expect(facts.tip({ hash: node.blockHash(98), height: 97 })).rejects.toThrow(
        'the node answered getblock with a malformed result',
      );
    });

    it.each([99, 101])('refuses a known block at height %i, and then asks for everything again', async (height) => {
      await facts.tip(at(100));
      const wrong = facts.tip({ hash: node.blockHash(100), height });
      await expect(wrong).rejects.toThrow(NodeResultError);
      await expect(wrong).rejects.toThrow(twice(100));
      await facts.tip(at(100));
      expect(reads()).toBe(2);
    });

    it('holds a tip against the stored blocks, and a new block against its stored parent', async () => {
      facts.learn([at(100)]);
      await facts.tip(at(100));
      expect(reads()).toBe(0);
      await expect(facts.tip({ hash: node.blockHash(100), height: 150 })).rejects.toThrow(twice(100));
      facts.learn([{ hash: node.blockHash(100), height: 90 }]);
      const child = { hash: node.mineTxids([]), height: 101 };
      await expect(facts.tip(child)).rejects.toThrow(twice(100));
      // What is stored counts, not what was learned beside it.
      facts.learn([at(100)]);
      await facts.tip(child);
    });

    it('knows the genesis block, which has no parent', async () => {
      await facts.tip(at(0));
      await facts.tip(at(0));
      expect(reads()).toBe(1);
    });

    it('reads each block once for its outputs, and nothing for the ones it knows', async () => {
      node.unspents = [unspent('a1', 90), unspent('a2', 80, true), unspent('a1', 90, false, 2)];
      const unspents = await scanned();
      await facts.coins(unspents);
      await facts.coins(unspents);
      expect(reads()).toBe(2);
      expect(node.calls.filter((call) => call.method === 'getblockhash').map((call) => call.params)).toEqual([
        [80],
        [90],
      ]);
    });

    it.each([
      ['another height', { height: 91 }, 'the node answered getblock with a malformed result'],
      ['another amount', { amountSats: 1 }, `the output ${'a1'.repeat(32)}:0 is another one in its block`],
      ['another script', { scriptPubKey: '51' }, `the output ${'a1'.repeat(32)}:0 is another one in its block`],
      ['a coinbase flag it does not have', { coinbase: true }, `the output ${'a1'.repeat(32)}:0 is another one`],
      [
        'a transaction its block does not hold',
        { txid: 'a3'.repeat(32) },
        `the output ${'a3'.repeat(32)}:0 is another`,
      ],
      ['an index its transaction does not have', { vout: 7 }, `the output ${'a1'.repeat(32)}:7 is another one`],
    ])('refuses an output with %s, also once it is known', async (_case, wrong, message) => {
      node.unspents = [unspent('a1', 90)];
      const [right] = await scanned();
      await expect(facts.coins([{ ...right, ...wrong }])).rejects.toThrow(message);
      await facts.coins([right]);
      await expect(facts.coins([{ ...right, ...wrong }])).rejects.toThrow(NodeResultError);
    });

    it('refuses an output of a block that is not on the chain', async () => {
      node.unspents = [unspent('a1', 90)];
      const unspents = await scanned();
      const other = 'ef'.repeat(32);
      await expect(facts.coins(unspents, new Map([[90, other]]))).rejects.toThrow(
        'is in no block of the scanned chain',
      );
      // The scanned chain tells it without asking the node; what it does not reach the node tells.
      await facts.coins(unspents, new Map([[90, node.blockHash(90)]]));
      expect(node.methods()).not.toContain('getblockhash');
      node.handlers.getblockhash = () => other;
      await expect(new BlockFacts(client).coins(unspents)).rejects.toThrow('is in no block of the best chain');
    });

    it('asks for the outputs it knows again after a reorg', async () => {
      node.unspents = [unspent('a1', 90)];
      const unspents = await scanned();
      await facts.coins(unspents);
      node.invalidate(90);
      node.mineTxids([]);
      await facts.coins(unspents);
      facts.reorg();
      await expect(facts.coins(unspents)).rejects.toThrow('is in no block of the best chain');
    });

    it('keeps a bounded number of facts', async () => {
      const few = new BlockFacts(client, 2);
      for (const height of [100, 98, 100]) {
        await few.tip(at(height));
      }
      expect(reads()).toBe(3);
    });
  });

  describe('of an attempt whose answer was lost', () => {
    type Row = { status: string; reason?: string; height?: number | null; block_hash?: string | null };
    let faucet: QueuedFaucetRequest & Row;
    let payment: QueuedPayment & Row;
    let requests: (QueuedFaucetRequest & Row)[];
    let payments: (QueuedPayment & Row)[];
    let log: MemoryLogger;
    /** The scripts of the live addresses, the states of the node a job wrote, and how often it replaced the outputs. */
    let scripts: string[];
    let states: unknown[][];
    let outputWrites: number;
    /** A job of a process that just started. */
    let start: () => { run(): Promise<unknown> };
    let run: () => Promise<unknown>;

    beforeEach(() => {
      const attempt = { attempt_height: null, attempt_hash: null };
      faucet = { id: 'faucet', address: ADDRESS, block_hash: null, status: 'queued', ...attempt };
      payment = { id: 'payment', txid: mockTxid('txid-of-02aa'), signed_tx: '02aa', status: 'queued', ...attempt };
      requests = [];
      payments = [];
      scripts = [];
      states = [];
      outputWrites = 0;
      const queued = <T extends Row>(rows: T[]) => rows.filter((row) => row.status === 'queued').map((r) => ({ ...r }));
      const write = (id: string, values: object) => {
        Object.assign([...requests, ...payments].find((row) => row.id === id) as object, values);
        return Promise.resolve();
      };
      const attempted = (id: string, tip: NodeTip) => write(id, { attempt_height: tip.height, attempt_hash: tip.hash });
      const store: Partial<WaystoneSyncStore> = {
        writeNodeState: async (...state) => {
          states.push(state);
        },
        liveScripts: async () => scripts,
        replaceUtxos: async () => {
          outputWrites++;
        },
        queuedFaucetRequests: async () => queued(requests),
        queuedPayments: async () => queued(payments),
        queuedPaymentTxids: async () => queued(payments).map((row) => row.txid),
        queuedIds: async () => [],
        faucetBlocks: async () => new Set(requests.flatMap((row) => row.block_hash ?? [])),
        faucetAttempt: attempted,
        paymentAttempt: attempted,
        faucetMined: async (id, hash) => {
          const free = requests.every((row) => row.id === id || row.block_hash !== hash);
          await write(id, free ? { block_hash: hash } : {});
          return free;
        },
        faucetPaid: (id, _txid, hash, height) => write(id, { status: 'paid', block_hash: hash, height }),
        faucetFailed: (id, reason) => write(id, { status: 'failed', reason }),
        paymentConfirmed: (id, hash, height) => write(id, { status: 'confirmed', block_hash: hash, height }),
        confirmedBlocks: async (above) =>
          payments
            .filter((row) => row.status === 'confirmed' && Number(row.height) > above)
            .map((row) => ({ hash: String(row.block_hash), height: Number(row.height) })),
        paymentsQueuedAgain: async (hashes) => {
          const lost = payments.filter((row) => row.status === 'confirmed' && hashes.includes(String(row.block_hash)));
          lost.forEach((row) => Object.assign(row, { status: 'queued', block_hash: null, height: null }));
          return lost.map((row) => row.id);
        },
        paymentRejected: (id, reason) => write(id, { status: 'rejected', reason }),
      };
      log = new MemoryLogger();
      start = () => waystoneJob(store as WaystoneSyncStore, client, log);
      run = () => start().run();
    });

    /** Loses the first answers of a mining method: the block is mined on what the chain has become in between. */
    const lose = (
      method: 'generatetoaddress' | 'generateblock',
      answer: () => unknown,
      before: () => void = () => undefined,
      times = 1,
    ) => {
      const mine = node.handlers[method];
      let calls = 0;
      node.handlers[method] = (params) => {
        if (++calls > times) {
          return mine(params);
        }
        before();
        mine(params);
        return answer();
      };
    };
    /**
     * The payouts the job asked for, told by their address: a maturing call may be one block as well, but it pays the burn
     * address.
     */
    const payouts = () =>
      node.calls.filter((call) => call.method === 'generatetoaddress' && call.params[1] === ADDRESS).length;
    const minedPayments = () => node.calls.filter((call) => call.method === 'generateblock').length;

    /** What happens to the chain between the attempt at 100 and its block, and the height of that block. */
    const chains: [string, () => void, number][] = [
      ['a chain that became shorter', () => node.invalidate(99), 99],
      ['a block replaced at the height of the attempt', () => node.invalidate(100), 100],
      ['a chain that only grew', () => undefined, 101],
    ];
    const answers: [string, () => unknown][] = [
      ['malformed', () => null],
      [
        'lost',
        () => {
          throw new Error('crash');
        },
      ],
      [
        'an error',
        () => {
          throw new MockRpcError('the node says no');
        },
      ],
    ];
    const cases = chains.flatMap(([chain, before, height]) =>
      answers.map(([name, answer]) => [chain, name, before, answer, height] as const),
    );

    it.each(cases)('pays a faucet request once: %s, the answer %s', async (_c, _a, before, answer, height) => {
      requests = [faucet];
      lose('generatetoaddress', answer, before);
      await run();
      await run();
      expect(faucet).toMatchObject({ status: 'paid', attempt_height: 100, block_hash: node.blockHash(height), height });
      expect(payouts()).toBe(1);
    });

    it.each(cases)('confirms a payment once: %s, the answer %s', async (_c, _a, before, answer, height) => {
      payments = [payment];
      lose('generateblock', answer, before);
      await run();
      // Mined once already, the node would refuse it.
      node.rejects.set('02aa', 'bad-txns-inputs-missingorspent');
      await run();
      expect(payment).toMatchObject({ status: 'confirmed', attempt_height: 100, height });
      expect(minedPayments()).toBe(1);
    });

    it.each<[string, () => unknown]>([
      ['an error that is no refusal', () => new MockRpcError('Loading block index', -28)],
      ['an internal error', () => new MockRpcError('ProcessNewBlock, block not accepted', -32603)],
      ['no block made', () => new MockRpcError('Failed to make block.', -1)],
    ])('fails and rejects nothing after %s, and does it once the node answers', async (_case, error) => {
      requests = [faucet];
      payments = [payment];
      const { generatetoaddress, generateblock } = node.handlers;
      node.handlers.generatetoaddress = node.handlers.generateblock = () => {
        throw error();
      };
      await run();
      expect([faucet, payment].map((row) => [row.status, row.reason])).toEqual(Array(2).fill(['queued', undefined]));
      Object.assign(node.handlers, { generatetoaddress, generateblock });
      await run();
      expect([faucet.status, payment.status]).toEqual(['paid', 'confirmed']);
    });

    it('mines a payout and a payment again when their block left the chain', async () => {
      requests = [faucet];
      payments = [payment];
      node.failBlock(101, new MockRpcError('Block not available', -1));
      node.failBlock(102, new MockRpcError('Block not available', -1));
      await run();
      // The payout was in 101 and the payment in 102; neither block could be read, so neither is recorded.
      expect([faucet.block_hash, faucet.status, payment.status]).toEqual([null, 'queued', 'queued']);
      node.invalidate(101);
      await run();
      expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
      expect(payment).toMatchObject({ status: 'confirmed', height: 101 + FAUCET_MATURING_BLOCKS + 1 });
    });

    it('gives two requests for the same address a payout each when both answers were lost', async () => {
      const second = { ...faucet, id: 'second' };
      requests = [faucet, second];
      lose('generatetoaddress', () => null, undefined, 2);
      await run();
      await run();
      expect([faucet, second].map((row) => [row.status, row.height])).toEqual([
        ['paid', 101],
        ['paid', 102],
      ]);
      expect(payouts()).toBe(2);
    });

    it('never closes two requests for the same address with one payout', async () => {
      const second = { ...faucet, id: 'second' };
      requests = [faucet, second];
      const { generatetoaddress } = node.handlers;
      let payout: unknown;
      // The node names the block of the first payout again and mines nothing.
      node.handlers.generatetoaddress = (params) =>
        params[0] === 1 ? (payout ??= generatetoaddress(params)) : generatetoaddress(params);
      await run();
      expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101) });
      expect(second).toMatchObject({ status: 'queued', block_hash: null });
      node.handlers.generatetoaddress = generatetoaddress;
      await run();
      expect(second).toMatchObject({ status: 'paid', block_hash: node.blockHash(202), height: 202 });
    });

    it('takes no block from before the attempt for the payout, also when it pays the address', async () => {
      requests = [faucet];
      const { generatetoaddress } = node.handlers;
      const older = generatetoaddress([1, ADDRESS]);
      node.handlers.generatetoaddress = () => older;
      await run();
      expect(faucet).toMatchObject({ status: 'queued', attempt_height: 101 });
      node.handlers.generatetoaddress = generatetoaddress;
      await run();
      expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(102), height: 102 });
    });

    it.each([
      ['a chain of the same length', 0],
      ['a longer chain', 1],
    ])('pays a request again whose payout left for %s before it was mature', async (_case, more) => {
      requests = [faucet];
      const { generatetoaddress } = node.handlers;
      node.handlers.generatetoaddress = ([blocks, address]) => {
        if (blocks === 1) {
          return generatetoaddress([blocks, address]);
        }
        node.invalidate(101);
        const mined = generatetoaddress([Number(blocks) + more, address]) as string[];
        return mined.slice(0, Number(blocks));
      };
      await run();
      expect(faucet.status).toBe('queued');
      node.handlers.generatetoaddress = generatetoaddress;
      await run();
      expect(faucet).toMatchObject({ status: 'paid', height: 201 + more, block_hash: node.blockHash(201 + more) });
      expect(payouts()).toBe(2);
    });

    it('confirms no payment by a block that is not on the best chain at that moment', async () => {
      payments = [payment];
      const { getblockhash } = node.handlers;
      node.handlers.getblockhash = (params) => (params[0] === 101 ? 'ef'.repeat(32) : getblockhash(params));
      await run();
      expect(payment.status).toBe('queued');
      node.handlers.getblockhash = getblockhash;
      await run();
      expect(payment).toMatchObject({ status: 'confirmed', height: 101 });
      expect(minedPayments()).toBe(1);
    });

    /** The runs between the confirmation and the reorg, and whether the process starts again before the next one. */
    const reorgs = [0, 1].flatMap((runs) => [false, true].map((restart) => [runs, restart] as const));
    it.each(reorgs)(
      'queues a payment again when its block leaves the chain (runs %i, restart %s)',
      async (runs, restart) => {
        const second = { ...payment, id: 'second', txid: mockTxid('txid-of-02bb'), signed_tx: '02bb' };
        payments = [payment, second];
        let job = start();
        for (let n = 0; n <= runs; n++) {
          await job.run();
        }
        expect([payment.height, second.height]).toEqual([101, 102]);
        const kept = { ...payment };
        // First the chain only becomes shorter, then another block replaces the one of the payment.
        for (const replaced of [false, true]) {
          const old = second.block_hash;
          node.invalidate(102);
          if (replaced) {
            node.mineTxids([]);
          }
          job = restart ? start() : job;
          await job.run();
          const height = replaced ? 103 : 102;
          expect(second).toMatchObject({ status: 'confirmed', height, block_hash: node.blockHash(height) });
          expect(second.block_hash).not.toBe(old);
          expect(payment).toEqual(kept);
        }
        expect(minedPayments()).toBe(4);
        expect(log.entries.map((entry) => [entry.message, entry.fields])).toEqual(
          Array(2).fill(['waystone reorg: payments queued again', { payments: ['second'] }]),
        );
      },
    );

    describe('and of an answer that contradicts another one', () => {
      it.each([
        ['higher', 150],
        ['lower', 99],
      ])('records no attempt at a %s height than the one of its block, and works it off after', async (_c, height) => {
        requests = [faucet];
        payments = [payment];
        const { getblockchaininfo } = node.handlers;
        let asked = 0;
        // The run starts with the right height; the answers after it name the same block at another one.
        node.handlers.getblockchaininfo = (params) => ({
          ...(getblockchaininfo(params) as object),
          ...(asked++ === 0 ? {} : { blocks: height }),
        });
        await run();
        for (const row of [faucet, payment]) {
          expect(row).toMatchObject({ status: 'queued', attempt_height: null, attempt_hash: null });
        }
        expect([payouts(), minedPayments()]).toEqual([0, 0]);
        expect(states.at(-1)?.slice(0, 2)).toEqual(['unavailable', null]);
        node.handlers.getblockchaininfo = getblockchaininfo;
        await run();
        expect([faucet.status, payment.status]).toEqual(['paid', 'confirmed']);
        expect([payouts(), minedPayments()]).toEqual([1, 1]);
      });

      it.each([150, 3])(
        'works off an attempt stored with the height %i, which its block does not have',
        async (height) => {
          node.handlers.generatetoaddress([1, ADDRESS]);
          node.mine('02aa');
          const attempt = { attempt_height: height, attempt_hash: node.blockHash(100) };
          requests = [Object.assign(faucet, attempt)];
          payments = [Object.assign(payment, attempt)];
          await run();
          expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
          expect(payment).toMatchObject({ status: 'confirmed', block_hash: node.blockHash(102), height: 102 });
          expect([payouts(), minedPayments()]).toEqual([0, 0]);
        },
      );

      it('claims no payout of another request, which finds it and gets no second one', async () => {
        const other = { ...faucet, id: 'other', address: ADDRESS_2 };
        requests = [other, Object.assign(faucet, { attempt_height: 100, attempt_hash: node.blockHash(100) })];
        const { generatetoaddress } = node.handlers;
        // The answer for the payout of the other request is lost; for this one the node names the same block.
        node.handlers.generatetoaddress = (params) => {
          if (params[1] === ADDRESS_2) {
            generatetoaddress(params);
            return null;
          }
          return [node.blockHash(101)];
        };
        await run();
        expect(requests.map((row) => [row.status, row.block_hash])).toEqual(Array(2).fill(['queued', null]));
        node.handlers.generatetoaddress = generatetoaddress;
        await run();
        expect(other).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
        expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(202), height: 202 });
        const minedFor = (address: string) => [...node.coinbaseTo.values()].filter((to) => to === address).length;
        expect([minedFor(ADDRESS), minedFor(ADDRESS_2)]).toEqual([1, 1]);
      });

      it.each([
        ['nothing, and another script the reward', 0, 50],
        ['a part of the reward', 49, 1],
        ['less than the subsidy', 25, 0],
        ['more than the subsidy', 51, 0],
      ])('closes and mines nothing while the coinbase pays the request %s', async (_case, own, others) => {
        requests = [faucet];
        const { getblock } = node.handlers;
        const pays = (n: number, value: number, hex: string) => ({ n, value, scriptPubKey: { hex } });
        node.handlers.getblock = (params) => {
          const block = getblock(params) as { height: number; tx: { vout: unknown[] }[] };
          if (block.height === 101) {
            block.tx[0].vout = [pays(0, own, node.scriptOf(ADDRESS)), pays(1, others, '51')];
          }
          return block;
        };
        await run();
        await run();
        expect(faucet).toMatchObject({ status: 'queued', block_hash: null, attempt_height: 100 });
        expect([payouts(), node.height]).toEqual([1, 101]);
        node.handlers.getblock = getblock;
        await run();
        expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
        expect(payouts()).toBe(1);
      });

      it('makes the node unavailable for a known tip at another height', async () => {
        const { getblockchaininfo } = node.handlers;
        let asked = 0;
        node.handlers.getblockchaininfo = (params) => ({
          ...(getblockchaininfo(params) as object),
          ...(asked++ === 0 ? {} : { blocks: 150 }),
        });
        await run();
        const reason = `the node names the block ${node.blockHash(100)} at two heights`;
        expect(states).toEqual([
          ['ok', 100, null],
          ['unavailable', null, reason],
        ]);
      });

      it('stores no outputs of a scan that names a known tip at another height', async () => {
        scripts = [`5220${'aa'.repeat(32)}`];
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = (params) => ({ ...(scantxoutset(params) as object), height: 150 });
        await run();
        const reason = `the node names the block ${node.blockHash(100)} at two heights`;
        expect([states.at(-1), outputWrites]).toEqual([['unavailable', null, reason], 0]);
        node.handlers.scantxoutset = scantxoutset;
        await run();
        expect([states.at(-1), outputWrites]).toEqual([['ok', 100, null], 1]);
      });
    });

    describe('refused by a chain that lacks its input for now', () => {
      const IMMATURE = 'bad-txns-premature-spend-of-coinbase, tried to spend coinbase at depth 99';
      const MISSING = 'bad-txns-inputs-missingorspent';
      const REORG = 'waystone reorg: payments queued again';
      const WAITS = 'waystone payment waits for the chain';

      it('keeps a payment queued whose coinbase input a shorter chain made immature', async () => {
        payments = [payment];
        const job = start();
        await job.run();
        expect(payment).toMatchObject({ status: 'confirmed', height: 101 });
        node.invalidate(101);
        node.rejects.set('02aa', IMMATURE);
        await job.run();
        await job.run();
        expect(payment).toMatchObject({ status: 'queued', block_hash: null });
        expect(payment.reason).toBeUndefined();
        expect(log.messages('warn')).toEqual([REORG, WAITS]);
        node.mineTxids([]);
        node.rejects.clear();
        await job.run();
        expect(payment).toMatchObject({ status: 'confirmed', height: 102 });
      });

      it('rejects a payment for a missing input only once the chain of a wiped node is as long again', async () => {
        payments = [payment];
        const job = start();
        await job.run();
        node.invalidate(1);
        node.rejects.set('02aa', MISSING);
        await job.run();
        expect([node.height, payment.status]).toEqual([0, 'queued']);
        expect(log.messages('warn')).toEqual([REORG, WAITS]);
        for (let n = 0; n < 99; n++) {
          node.mineTxids([]);
        }
        await job.run();
        expect(payment.status).toBe('queued');
        node.mineTxids([]);
        await job.run();
        expect(payment).toMatchObject({ status: 'rejected', reason: MISSING });
      });

      it('keeps a payment queued that spends the change of another queued one', async () => {
        const spent = Buffer.from(payment.txid, 'hex').reverse().toString('hex');
        const child = { ...payment, id: 'child', txid: mockTxid(`txid-of-02${spent}`), signed_tx: `02${spent}` };
        payments = [payment, child];
        node.rejects.set('02aa', IMMATURE);
        node.rejects.set(child.signed_tx, MISSING);
        await run();
        expect([payment.status, child.status]).toEqual(['queued', 'queued']);
        node.rejects.clear();
        await run();
        expect([payment.status, child.status]).toEqual(['confirmed', 'confirmed']);
      });
    });

    it('takes no other block for the payout or the payment', async () => {
      requests = [faucet];
      payments = [payment];
      const other = () => node.mineTxids([]);
      node.handlers.generatetoaddress = () => [other()];
      node.handlers.generateblock = () => ({ hash: other() });
      await run();
      expect([faucet.status, payment.status]).toEqual(['queued', 'queued']);
    });
  });
});
