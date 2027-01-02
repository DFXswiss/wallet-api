import {
  BlockFacts,
  ChainSpends,
  KEEP_BLOCKS,
  PROOF_BATCH,
  SearchUnfinished,
  WALK_BLOCKS,
  anchorOf,
  searchSince,
  sharedBlock,
  walk,
} from '../../../src/sync/waystone/waystone-chain';
import { FAUCET_MATURING_BLOCKS, waystoneJob } from '../../../src/sync/waystone/waystone-job';
import {
  NodeResultError,
  NodeTip,
  NodeUnreachableError,
  RUN_TIME_USED_UP,
  WaystoneNodeClient,
} from '../../../src/sync/waystone/waystone-node-client';
import {
  QueuedFaucetRequest,
  QueuedPayment,
  WAYSTONE_BATCH,
  WaystoneSyncStore,
  WaystoneTransactions,
  WaystoneUtxo,
} from '../../../src/sync/waystone/waystone-store';
import { WaystoneWake } from '../../../src/sync/waystone/waystone-wake';
import { liveOutput } from '../../../src/waystone/live/live-keys';
import { fromHex } from '../../../src/waystone/p2mr';
import { TRIPLE_KEY, TRIPLE_KEY_2 } from '../../waystone/live/live.fixtures';
import { MemoryLogger } from '../support/fakes';
import {
  MOCK_COOKIE,
  MockRpcError,
  WaystoneNodeMock,
  blockNotFound,
  inputOf,
  mockTxid,
} from '../support/waystone-node-mock';

const ADDRESS = liveOutput(fromHex(TRIPLE_KEY)).address;
const ADDRESS_2 = liveOutput(fromHex(TRIPLE_KEY_2)).address;

describe('the way from a recorded block to the chain of the node', () => {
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
    const tip = at(node.height);
    const walked = await walk(client, anchor, tip, (block) => {
      expect(block.hash).toBe(node.blockHash(block.height));
      heights.push(block.height);
      return false;
    });
    expect(walked).toEqual({ at: tip, end: 'tip' });
    return heights;
  };

  it('answers the blocks mined on the recorded one, lowest first', async () => {
    const anchor = at(100);
    expect(await since(anchor)).toEqual([]);
    node.mineTxids([]);
    node.mineTxids([]);
    expect(await since(anchor)).toEqual([101, 102]);
    expect(await sharedBlock(client, anchor, 102)).toEqual(anchor);
  });

  it('starts at the last shared block when the chain became shorter or was replaced', async () => {
    const anchor = at(100);
    node.invalidate(99);
    expect(await since(anchor)).toEqual([]);
    expect(await sharedBlock(client, anchor, 98)).toEqual(at(98));
    node.mineTxids([]);
    expect(await since(anchor)).toEqual([99]);
    expect(await sharedBlock(client, anchor, 99)).toEqual(at(98));
    node.mineTxids([]);
    node.mineTxids([]);
    expect(await since(anchor)).toEqual([99, 100, 101]);
    expect(await sharedBlock(client, anchor, 101)).toEqual(at(98));
  });

  it('reads a bounded number of blocks, and goes on where it stopped', async () => {
    const anchor = at(100);
    for (let n = 0; n < 2 * WALK_BLOCKS + 1; n++) {
      node.mineTxids([]);
    }
    const tip = at(node.height);
    const ends: [number, string][] = [];
    const read: number[] = [];
    const take = (height: number) => {
      read.push(height);
      return false;
    };
    for (let from = anchor, end = ''; end !== 'tip';) {
      ({ at: from, end } = await walk(client, from, tip, (block) => take(block.height)));
      ends.push([from.height, end]);
    }
    expect(ends).toEqual([
      [100 + WALK_BLOCKS, 'bound'],
      [100 + 2 * WALK_BLOCKS, 'bound'],
      [101 + 2 * WALK_BLOCKS, 'tip'],
    ]);
    // Each once, and none left out.
    expect(read).toEqual(Array.from({ length: 2 * WALK_BLOCKS + 1 }, (_, n) => 101 + n));
  });

  it('gets on by one block when there is no time, down a chain that left and up the new one', async () => {
    const left = at(100);
    const between = at(99);
    node.invalidate(99);
    node.mineTxids([]);
    node.mineTxids([]);
    const ends = [];
    for (let from = left, end = ''; end !== 'tip';) {
      ({ at: from, end } = await walk(client, from, at(100), () => false, { goesOn: () => false }));
      ends.push(from);
    }
    // The last step reaches the tip.
    expect(ends).toEqual([between, at(98), at(99), at(100)]);
  });

  it('starts at the height it is given when the node does not have the recorded block', async () => {
    const read: number[] = [];
    const take = ({ height }: { height: number }) => read.push(height) > 2;
    const walked = await walk(client, undefined, at(100), take, { first: 95, goesOn: () => true });
    expect([read, walked]).toEqual([[95, 96, 97], { at: at(97), end: 'found' }]);
  });

  it('says nothing about the blocks above one that is not on the block before it', async () => {
    const anchor = at(100);
    node.mineTxids([]);
    node.mineTxids([]);
    const { getblockhash } = node.handlers;
    node.handlers.getblockhash = (params) => {
      if (params[0] === 102) {
        node.invalidate(101);
        node.mineTxids([]);
        node.mineTxids([]);
      }
      return getblockhash(params);
    };
    const read: number[] = [];
    const walking = walk(client, anchor, at(102), (block) => read.push(block.height) < 0);
    await expect(walking).rejects.toThrow('the chain of the node changed while it was read');
    expect(read).toEqual([101]);
  });

  it('goes back to the genesis block without a recorded block, or with one the node does not have', async () => {
    node.height = 3;
    const all = [0, 1, 2, 3];
    expect(await since(undefined)).toEqual(all);
    expect(await sharedBlock(client, undefined, 3)).toBeUndefined();
    const unknown = { hash: 'ab'.repeat(32), height: 2 };
    const { getblock } = node.handlers;
    node.handlers.getblock = (params) => {
      if (params[0] === unknown.hash) {
        throw blockNotFound();
      }
      return getblock(params);
    };
    expect(await since(unknown)).toEqual(all);
    expect(await sharedBlock(client, unknown, 3)).toBeUndefined();
  });

  it('takes an attempt for a place on the chain only with its height and its hash', () => {
    expect(anchorOf({ attempt_height: 100, attempt_hash: 'aa' })).toEqual({ height: 100, hash: 'aa' });
    expect(anchorOf({ attempt_height: 100, attempt_hash: null })).toBeUndefined();
    expect(anchorOf({ attempt_height: null, attempt_hash: null })).toBeUndefined();
  });

  it('proves that a block is not there only while the tip stands still', async () => {
    const anchor = at(100);
    node.mineTxids([]);
    const tip = at(101);
    const search = (txid: string) =>
      searchSince(client, new BlockFacts(client), anchor, tip, (block) => block.tx.some((tx) => tx.txid === txid));
    expect(await search(mockTxid('late'))).toBeUndefined();
    // The block that holds it comes while the chain up to the tip is read.
    const { getblock } = node.handlers;
    node.handlers.getblock = (params) => {
      const block = getblock(params);
      if (params[0] === tip.hash && node.height === 101) {
        node.mineTxids(['late']);
      }
      return block;
    };
    const late = search(mockTxid('late'));
    await expect(late).rejects.toThrow(NodeResultError);
    await expect(late).rejects.toThrow('the chain of the node changed while it was read');
    // Nor when the best chain has another block at the height of the tip.
    node.handlers.getblock = getblock;
    node.invalidate(101);
    node.mineTxids([]);
    await expect(search(mockTxid('late'))).rejects.toThrow('the chain of the node changed while it was read');
  });

  it('answers the lowest wanted block, and decides nothing by a search that did not read all', async () => {
    const anchor = at(100);
    node.mineTxids([]);
    const first = node.mineTxids(['wanted']);
    node.mineTxids(['wanted']);
    const search = (goesOn?: () => boolean) =>
      searchSince(
        client,
        new BlockFacts(client),
        anchor,
        at(103),
        (block) => block.tx.some((tx) => tx.txid === mockTxid('wanted')),
        goesOn,
      );
    expect((await search())?.hash).toBe(first);
    const unfinished = search(() => false);
    await expect(unfinished).rejects.toThrow(SearchUnfinished);
    await expect(unfinished).rejects.toMatchObject({ at: at(101) });
  });

  it('takes no node that cannot be reached, and no malformed block, for an unknown one', async () => {
    const anchor = at(100);
    node.invalidate(100);
    node.mineTxids([]);
    node.handlers.getblock = () => null;
    const malformed = 'the node answered getblock with a malformed result';
    await expect(since(anchor)).rejects.toThrow(malformed);
    await expect(sharedBlock(client, anchor, 100)).rejects.toThrow(malformed);
    node.handlers.getblock = () => {
      throw new Error('crash');
    };
    await expect(since(anchor)).rejects.toThrow(NodeUnreachableError);
    await expect(sharedBlock(client, anchor, 100)).rejects.toThrow(NodeUnreachableError);
    // Nor any other error: only the code of an unknown block says that the node does not have it.
    node.handlers.getblock = () => {
      throw new MockRpcError('Block not available (pruned data)', -1);
    };
    await expect(since(anchor)).rejects.toThrow('Block not available (pruned data)');
    await expect(sharedBlock(client, anchor, 100)).rejects.toThrow('Block not available (pruned data)');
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
      await facts.coins(unspents, at(100));
      await facts.coins(unspents, at(100));
      expect(reads()).toBe(2);
      // The last one asks whether the scan is still one of the best chain.
      expect(node.calls.filter((call) => call.method === 'getblockhash').map((call) => call.params)).toEqual([
        [80],
        [90],
        [100],
      ]);
    });

    it('keeps the outputs it knows while the chain only grows', async () => {
      node.unspents = [unspent('a1', 90)];
      await facts.coins(await scanned(), at(100));
      node.mineTxids([]);
      node.mineTxids([]);
      const before = node.calls.length;
      await facts.coins((await client.scanScripts([SCRIPT])).unspents, at(102));
      // Only the way from the new tip back to the one before.
      expect(node.calls.slice(before + 1)).toEqual(
        [102, 101].map((height) => ({ method: 'getblock', params: [node.blockHash(height), 2] })),
      );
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
      await expect(facts.coins([{ ...right, ...wrong }], at(100))).rejects.toThrow(message);
      await facts.coins([right], at(100));
      await expect(facts.coins([{ ...right, ...wrong }], at(100))).rejects.toThrow(NodeResultError);
    });

    it('refuses an output of a block that is not on the chain', async () => {
      node.unspents = [unspent('a1', 90)];
      const unspents = await scanned();
      const other = 'ef'.repeat(32);
      await expect(facts.coins(unspents, at(100), new Map([[90, other]]))).rejects.toThrow(
        'is in no block of the scanned chain',
      );
      // The scanned chain tells it without asking the node; what it does not reach the node tells.
      await facts.coins(unspents, at(100), new Map([[90, node.blockHash(90)]]));
      expect(node.methods()).not.toContain('getblockhash');
      node.handlers.getblockhash = () => other;
      await expect(new BlockFacts(client).coins(unspents, at(100))).rejects.toThrow('is in no block of the best chain');
    });

    it('refuses the outputs when the chain they were scanned on is replaced while they are read', async () => {
      node.unspents = [unspent('a1', 90)];
      const unspents = await scanned();
      const tip = at(100);
      const { getblockhash } = node.handlers;
      node.handlers.getblockhash = (params) => {
        const hash = getblockhash(params);
        if (params[0] === 90) {
          node.invalidate(95);
          Array.from({ length: 6 }, () => node.mineTxids([]));
        }
        return hash;
      };
      await expect(facts.coins(unspents, tip)).rejects.toThrow(
        'the chain of the node changed while its outputs were read',
      );
    });

    it.each([
      ['shorter than', 1],
      ['as long as', 11],
      ['longer than', 12],
    ])('asks for every output it knows again on a chain %s the one before', async (_case, blocks) => {
      node.unspents = [unspent('a1', 90), unspent('a2', 80)];
      const unspents = await scanned();
      await facts.coins(unspents, at(100));
      node.invalidate(90);
      Array.from({ length: blocks }, () => node.mineTxids([]));
      // The node still names the output of the chain that left, and the cached proof of it does not count any more.
      await expect(facts.coins(unspents, at(89 + blocks))).rejects.toThrow('is in no block of the best chain');
      // What both chains have counts again once it is proven on the new one.
      const before = node.calls.length;
      await facts.coins([unspents[1]], at(89 + blocks));
      expect(node.calls.slice(before)).toContainEqual({ method: 'getblock', params: [node.blockHash(80), 2] });
    });

    it('keeps what it proved before an error, so a long proof goes on where it was', async () => {
      // Each in a block of its own, one more than the node is asked about between two looks at the tip.
      const blocks = Array.from({ length: PROOF_BATCH + 1 }, (_, n) => 50 + n);
      node.unspents = blocks.map((height) => unspent(String(height), height));
      const unspents = await scanned();
      const { getblock } = node.handlers;
      node.handlers.getblock = (params) => {
        const block = getblock(params) as { height: number };
        if (block.height === blocks[PROOF_BATCH]) {
          throw new MockRpcError('no time left');
        }
        return block;
      };
      await expect(facts.coins(unspents, at(100))).rejects.toThrow('no time left');
      // The last ones were not held against the tip yet, so they do not count.
      const open = reads();
      await expect(facts.coins(unspents, at(100))).rejects.toThrow('no time left');
      expect(reads() - open).toBe(PROOF_BATCH + 1);
      // With one block more the first batch is settled, and only the rest is read again.
      node.handlers.getblock = getblock;
      node.unspents.push(unspent('c1', 80));
      const more = await scanned();
      node.failBlock(80, new MockRpcError('no time left'));
      await expect(facts.coins(more, at(100))).rejects.toThrow('no time left');
      const before = reads();
      await facts.coins(more, at(100));
      expect(reads() - before).toBe(2);
    });

    it('asks for its outputs anew when the tip they were proven at is too far back', async () => {
      node.unspents = [unspent('a1', 90)];
      const unspents = await scanned();
      await facts.coins(unspents, at(100));
      node.height = 1_101;
      const before = reads();
      await facts.coins(unspents, at(1_101));
      expect(reads() - before).toBe(1_001);
    });

    it('keeps a bounded number of facts', async () => {
      const few = new BlockFacts(client, 2);
      for (const height of [100, 98, 100]) {
        await few.tip(at(height));
      }
      expect(reads()).toBe(3);
    });
  });

  describe('which outputs its blocks spend', () => {
    const [A, B, C] = ['a', 'b', 'c'].map((digit) => ({ txid: digit.repeat(64), vout: 1 }));
    const outpoint = ({ txid, vout }: { txid: string; vout: number }) => `${txid}:${vout}`;
    const WANTED = [A, B, C].map(outpoint);
    const reads = () => node.calls.filter((call) => call.method === 'getblock').length;
    /** Mines a block with a transaction that spends these outputs. */
    const spend = (name: string, ...outputs: (typeof A)[]) => {
      node.inputs.set(mockTxid(name), outputs);
      return node.mineTxids([name]);
    };
    /** What the blocks tell once one call has read on. */
    const readDown = async (spends: ChainSpends, tip: NodeTip, first: number) => {
      await spends.read(client, tip, first);
      return spends.since(tip, first, WANTED);
    };

    it('answers from the blocks it has and asks the node for none', () => {
      const spends = new ChainSpends(new BlockFacts(client));
      spend('first', A);
      expect(spends.since(at(101), 101, WANTED)).toEqual({ spent: new Set(), lowest: 102, ended: false });
      expect(reads()).toBe(0);
    });

    it('tells every spend of the chain of the tip, and reads each block once', async () => {
      const spends = new ChainSpends(new BlockFacts(client));
      spend('first', A, { txid: 'd'.repeat(64), vout: 0 });
      spend('second', B);
      const first = {
        spent: new Set([A, B].map(outpoint)),
        lowest: 101,
        ended: true,
      };
      expect(await readDown(spends, at(102), 101)).toEqual(first);
      expect(await readDown(spends, at(102), 101)).toEqual(first);
      expect(reads()).toBe(2);
      // Another chain of the same height is another one.
      node.invalidate(102);
      spend('third', C);
      expect((await readDown(spends, at(102), 101)).spent).toEqual(new Set([A, C].map(outpoint)));
      // Nothing to read above the tip.
      expect(await readDown(spends, at(102), 103)).toEqual({
        spent: new Set(),
        lowest: 103,
        ended: true,
      });
    });

    it('says how far down it got when it read as many blocks as it may, and goes on from there', async () => {
      const spends = new ChainSpends(new BlockFacts(client));
      spend('first', A);
      // One block more than a walk reads.
      node.height = 101 + WALK_BLOCKS;
      const long = await readDown(spends, at(node.height), 101);
      expect(long).toEqual({ spent: new Set(), lowest: 102, ended: false });
      expect(reads()).toBe(WALK_BLOCKS);
      const last = await readDown(spends, at(node.height), 101);
      expect(last).toEqual({ spent: new Set([outpoint(A)]), lowest: 101, ended: true });
      expect(reads()).toBe(WALK_BLOCKS + 1);
    });

    it('keeps the blocks it got before it was ended, and says that the others are missing', async () => {
      // Just large enough for the two blocks of the way with one spend each.
      const spends = new ChainSpends(new BlockFacts(client), 4);
      spend('first', A);
      spend('left', C);
      await spends.read(client, at(102), 102);
      node.invalidate(102);
      spend('second', B);
      node.failBlock(101, new MockRpcError('ended'));
      await expect(spends.read(client, at(102), 101)).rejects.toThrow('ended');
      expect(spends.since(at(102), 101, WANTED)).toEqual({ spent: new Set([outpoint(B)]), lowest: 102, ended: false });
      const before = reads();
      const walked = { spent: new Set([A, B].map(outpoint)), lowest: 101, ended: true };
      expect(await readDown(spends, at(102), 101)).toEqual(walked);
      // Only the missing one is read, and the block of the chain that was left is gone.
      expect(reads() - before).toBe(1);
      expect(spends.since(at(102), 101, WANTED)).toEqual(walked);
    });

    it.each([
      ['a walk may read', WALK_BLOCKS / 2],
      ['two walks read', WALK_BLOCKS + 50],
    ])(
      'ends when it keeps as much as fits, fewer blocks than %s, and reads none of them again',
      async (_case, limit) => {
        const spends = new ChainSpends(new BlockFacts(client), limit);
        spend('old', A);
        node.height = 101 + 3 * WALK_BLOCKS;
        const walkDown = () => readDown(spends, at(node.height), 101);
        let walked = await walkDown();
        for (let walks = 1; !walked.ended; walks++) {
          expect(walks).toBeLessThan(3);
          walked = await walkDown();
        }
        // The spend below is not known, and the caller sees that by the lowest block.
        expect(walked).toEqual({ spent: new Set(), lowest: node.height - limit + 1, ended: true });
        expect(reads()).toBe(limit);
        expect(await walkDown()).toEqual(walked);
        // The next block takes the place of the lowest one.
        const hash = spend('new', B);
        spends.take(await client.getBlock(hash, node.height));
        expect(await walkDown()).toEqual({
          spent: new Set([outpoint(B)]),
          lowest: node.height - limit + 2,
          ended: true,
        });
        expect(reads()).toBe(limit + 1);
      },
    );

    it('keeps no block deeper than the reorg check', async () => {
      const spends = new ChainSpends(new BlockFacts(client));
      node.height = 100 + KEEP_BLOCKS;
      while (!(await readDown(spends, at(node.height), 101)).ended);
      expect(reads()).toBe(KEEP_BLOCKS);
      spends.take(await client.getBlock(node.mineTxids([]), node.height));
      expect(await readDown(spends, at(node.height), 102)).toMatchObject({ lowest: 102, ended: true });
      expect(reads()).toBe(KEEP_BLOCKS + 1);
      await readDown(spends, at(node.height), 101);
      expect(reads()).toBe(KEEP_BLOCKS + 2);
    });

    it('gives the blocks of a chain that was left no room', async () => {
      // Just large enough for two blocks with one spend each.
      const spends = new ChainSpends(new BlockFacts(client), 4);
      spend('first', A);
      spend('second', B);
      await readDown(spends, at(102), 101);
      node.invalidate(102);
      spend('third', C);
      const walked = { spent: new Set([A, C].map(outpoint)), lowest: 101, ended: true };
      expect(await readDown(spends, at(102), 101)).toEqual(walked);
      expect(await readDown(spends, at(102), 101)).toEqual(walked);
      expect(reads()).toBe(3);
    });

    it('gives the blocks of a chain that was left no room when it is handed the blocks of a run either', async () => {
      // Just large enough for two blocks with one spend each.
      const spends = new ChainSpends(new BlockFacts(client), 4);
      const take = async (height: number) => spends.take(await client.getBlock(node.blockHash(height), height));
      spend('first', A);
      spend('second', B);
      await take(101);
      await take(102);
      node.invalidate(102);
      spend('third', C);
      await take(102);
      const before = reads();
      // The block below the fork is still known, so the way is at its end without a call.
      const walked = { spent: new Set([A, C].map(outpoint)), lowest: 101, ended: true };
      expect(spends.since(at(102), 101, WANTED)).toEqual(walked);
      expect(await readDown(spends, at(102), 101)).toEqual(walked);
      expect(reads()).toBe(before);
    });

    it('forgets what it read', async () => {
      const spends = new ChainSpends(new BlockFacts(client));
      spend('first', A);
      await readDown(spends, at(101), 101);
      spends.forget();
      await readDown(spends, at(101), 101);
      expect(reads()).toBe(2);
    });

    it('counts a block it is handed twice once', async () => {
      // Just large enough for two blocks with one spend each.
      const spends = new ChainSpends(new BlockFacts(client), 4);
      spend('first', A);
      spend('second', B);
      for (const height of [101, 101, 102]) {
        spends.take(await client.getBlock(node.blockHash(height), height));
      }
      const before = reads();
      expect((await readDown(spends, at(102), 101)).spent).toEqual(new Set([A, B].map(outpoint)));
      expect(reads()).toBe(before);
    });
  });

  describe('of an attempt whose answer was lost', () => {
    type Row = { status: string; reason?: string; height?: number | null; block_hash?: string | null };
    let faucet: QueuedFaucetRequest & Row;
    let payment: QueuedPayment & Row;
    let requests: (QueuedFaucetRequest & Row)[];
    let payments: (QueuedPayment & Row)[];
    let log: MemoryLogger;
    /** The scripts of the live addresses, and the states of the node and the outputs the runs committed, in their order. */
    let scripts: string[];
    let states: unknown[][];
    let outputs: (readonly WaystoneUtxo[])[];
    /** The block the event path has read the links up to, as the database keeps it. */
    let linked: NodeTip | undefined;
    /** Whether another run holds the lock. */
    let locked: boolean;
    let transactions: WaystoneTransactions;
    /**
     * A job of a process that just started. Its `run` goes on as long as a run asks for the next one at once, as the
     * trigger of the service does: the first one records the attempts, and only the next one mines.
     */
    let start: (bounds?: { limitMs: number; clock: () => number }) => { run(): Promise<unknown> };
    let run: () => Promise<unknown>;

    beforeEach(() => {
      const attempt = { attempt_height: null, attempt_hash: null };
      faucet = { id: 'faucet', address: ADDRESS, block_hash: null, status: 'queued', ...attempt };
      payment = { id: 'payment', txid: mockTxid('txid-of-02aa'), signed_tx: '02aa', status: 'queued', ...attempt };
      requests = [];
      payments = [];
      scripts = [];
      states = [];
      outputs = [];
      linked = undefined;
      locked = false;
      const queued = <T extends Row & { id: string }>(rows: T[], tried: readonly string[] = []) =>
        rows
          .filter((row) => row.status === 'queued')
          .map((row) => ({ ...row }))
          .sort((a, b) => tried.indexOf(a.id) - tried.indexOf(b.id))
          .slice(0, WAYSTONE_BATCH);
      const write = (id: string, values: object) => {
        Object.assign([...requests, ...payments].find((row) => row.id === id) as object, values);
        return Promise.resolve();
      };
      const attempted = (id: string, tip: NodeTip) => write(id, { attempt_height: tip.height, attempt_hash: tip.hash });
      const store: Partial<WaystoneSyncStore> = {
        tryLock: async () => !locked,
        writeNodeState: async (...state) => {
          states.push(state);
        },
        linkedBlock: async () => linked,
        linkedUpTo: async (block) => {
          linked = block;
        },
        liveScripts: async () => scripts,
        replaceUtxos: async (utxos) => {
          outputs.push(utxos);
        },
        utxosMissed: async () => undefined,
        queuedFaucetRequests: async (tried) => queued(requests, tried),
        queuedPayments: async (tried) => queued(payments, tried),
        queuedIds: async (kind) =>
          (kind === 'payment' ? payments : requests).filter((row) => row.status === 'queued').map((row) => row.id),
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
      /** One transaction: what the work wrote is taken back when it throws. */
      transactions = async (work) => {
        const rows = [...requests, ...payments];
        const before = rows.map((row) => ({ ...row }));
        const written = [states.length, outputs.length];
        try {
          return await work(store as WaystoneSyncStore);
        } catch (error) {
          rows.forEach((row, n) => Object.assign(row, { reason: undefined, height: undefined }, before[n]));
          [states.length, outputs.length] = written;
          throw error;
        }
      };
      log = new MemoryLogger();
      start = (bounds) => {
        let again = false;
        // No run is planned for later, so each test says itself when the next one comes.
        const timers = { setTimeout: () => undefined, clearTimeout: () => undefined };
        const wake = new WaystoneWake(() => (again = true), undefined, { timers });
        const job = waystoneJob(transactions, client, log, wake, bounds);
        const settle = async () => {
          do {
            again = false;
            await job.run();
          } while (again);
        };
        return { run: settle };
      };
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
      // Both were attempted at 100, so either may have the lowest block, and each block closes one request.
      const paid = [faucet, second];
      expect(paid.map((row) => row.status)).toEqual(['paid', 'paid']);
      expect(new Set(paid.map((row) => row.block_hash)).size).toBe(2);
      paid.forEach((row) => expect(node.coinbaseTo.get(String(row.block_hash))).toBe(ADDRESS));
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

    it('claims no payout another request has recorded meanwhile', async () => {
      const other = { ...faucet, id: 'other', status: 'paid' };
      requests = [faucet, other];
      const { generatetoaddress } = node.handlers;
      node.handlers.generatetoaddress = (params) => {
        const mined = generatetoaddress(params) as string[];
        other.block_hash = mined[0];
        return mined;
      };
      await run();
      expect(faucet).toMatchObject({ status: 'queued', block_hash: null });
      expect(log.entries.map((entry) => entry.fields?.reason)).toEqual([
        'the block the node named for the payout is the one of another request',
      ]);
      node.handlers.generatetoaddress = generatetoaddress;
      await run();
      expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(102), height: 102 });
    });

    it('pays no request while the chain lost blocks above its payout, and makes up for them', async () => {
      requests = [faucet];
      const { generatetoaddress } = node.handlers;
      node.handlers.generatetoaddress = (params) => {
        const mined = generatetoaddress(params);
        if (params[0] !== 1) {
          node.invalidate(150);
        }
        return mined;
      };
      await run();
      expect(faucet).toMatchObject({ status: 'queued', block_hash: node.blockHash(101) });
      expect(log.entries.map((entry) => entry.fields?.reason)).toEqual(['the payout is not mature yet']);
      node.handlers.generatetoaddress = generatetoaddress;
      await run();
      expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
      expect([payouts(), node.height]).toEqual([1, 101 + FAUCET_MATURING_BLOCKS]);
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
        expect(states).toEqual([['unavailable', null, reason]]);
      });

      it('stores no outputs of a scan that names a known tip at another height', async () => {
        scripts = [`5220${'aa'.repeat(32)}`];
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = (params) => ({ ...(scantxoutset(params) as object), height: 150 });
        await run();
        const reason = `the node names the block ${node.blockHash(100)} at two heights`;
        expect([states, outputs]).toEqual([[['unavailable', null, reason]], []]);
        node.handlers.scantxoutset = scantxoutset;
        await run();
        expect([states.at(-1), outputs]).toEqual([['ok', 100, null], [[]]]);
      });

      it.each([
        ['faucet request', 'another block', () => 'ef'.repeat(32)],
        ['payment', 'another block', () => 'ef'.repeat(32)],
        [
          'faucet request',
          'no block',
          () => {
            throw new MockRpcError('Block height out of range', -8);
          },
        ],
      ] as const)('records no attempt of a %s while the node names %s at its height', async (kind, _case, answer) => {
        const row = kind === 'payment' ? payment : faucet;
        requests = kind === 'payment' ? [] : [faucet];
        payments = kind === 'payment' ? [payment] : [];
        const { getblockhash } = node.handlers;
        node.handlers.getblockhash = (params) => (params[0] === 100 ? answer() : getblockhash(params));
        await run();
        expect(row).toMatchObject({ status: 'queued', attempt_height: null, attempt_hash: null });
        expect([payouts(), minedPayments()]).toEqual([0, 0]);
        node.handlers.getblockhash = getblockhash;
        await run();
        expect(row).toMatchObject({ status: kind === 'payment' ? 'confirmed' : 'paid', attempt_height: 100 });
      });

      it.each(['faucet request', 'payment'])(
        'mines nothing again for a %s after a search the tip overtook',
        async (kind) => {
          requests = kind === 'payment' ? [] : [faucet];
          payments = kind === 'payment' ? [payment] : [];
          const lost = () => {
            throw new Error('crash');
          };
          lose('generatetoaddress', lost);
          lose('generateblock', lost);
          await run();
          const { getblockchaininfo } = node.handlers;
          const old = { blocks: 100, bestblockhash: node.blockHash(100) };
          let asked = 0;
          // The node still names the tip from before the block when the run starts and when the search does.
          node.handlers.getblockchaininfo = (params) => ({
            ...(getblockchaininfo(params) as object),
            ...(asked++ < 2 ? old : {}),
          });
          await run();
          expect([...requests, ...payments].map((row) => row.status)).toEqual(['queued']);
          expect(payouts() + minedPayments()).toBe(1);
          await run();
          expect([...requests, ...payments]).toEqual([expect.objectContaining({ height: 101 })]);
          expect(payouts() + minedPayments()).toBe(1);
        },
      );

      it('mines nothing again while the node still works on the call whose answer was lost', async () => {
        requests = [faucet];
        payments = [payment];
        const { generatetoaddress, getrpcinfo } = node.handlers;
        node.handlers.generatetoaddress = () => {
          throw new Error('crash');
        };
        await run();
        node.handlers.generatetoaddress = generatetoaddress;
        node.handlers.getrpcinfo = () => ({
          active_commands: ['generatetoaddress', 'getrpcinfo'].map((method) => ({ method, duration: 1 })),
        });
        await run();
        expect([payouts(), minedPayments(), node.height]).toEqual([1, 0, 100]);
        // Only now the node mines the block of the first call.
        generatetoaddress([1, ADDRESS]);
        node.handlers.getrpcinfo = getrpcinfo;
        await run();
        expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
        expect([payouts(), payment.status]).toEqual([1, 'confirmed']);
      });

      /** The payout block 101 as the node answers it, changed by `change`. */
      const changePayout = (change: (block: { nTx: number; tx: Record<string, unknown>[] }) => void) => {
        const { getblock } = node.handlers;
        node.handlers.getblock = (params) => {
          const block = getblock(params) as { height: number; nTx: number; tx: Record<string, unknown>[] };
          if (block.height === 101) {
            change(block);
          }
          return block;
        };
        return () => (node.handlers.getblock = getblock);
      };
      const other = (fee?: number) => ({
        txid: mockTxid('other'),
        vin: [inputOf('other')],
        vout: [{ n: 0, value: 1, scriptPubKey: { hex: '51' } }],
        ...(fee === undefined ? {} : { fee }),
      });
      const reward = (value: number) => [{ n: 0, value, scriptPubKey: { hex: node.scriptOf(ADDRESS) } }];

      it('takes a block with other transactions for the payout when it pays the subsidy and their fees', async () => {
        requests = [faucet];
        changePayout((block) => {
          block.tx[0].vout = reward(50.0003);
          block.tx.push(other(0.0001), { ...other(0.0002), txid: mockTxid('more'), vin: [inputOf('more')] });
          block.nTx = 3;
        });
        await run();
        expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
        expect(payouts()).toBe(1);
      });

      it.each<[string, (block: { nTx: number; tx: Record<string, unknown>[] }) => void]>([
        [
          'whose reward leaves out the fees',
          (block) => {
            block.tx.push(other(0.0001));
            block.nTx = 2;
          },
        ],
        [
          'with a fee the node does not name',
          (block) => {
            block.tx[0].vout = reward(50.0001);
            block.tx.push(other());
            block.nTx = 2;
          },
        ],
        [
          'whose first transaction is no coinbase',
          (block) => {
            block.tx[0].vin = [inputOf('spent')];
          },
        ],
        [
          'with fewer transactions than it counts',
          (block) => {
            block.nTx = 2;
          },
        ],
      ])('claims no block %s for the payout, and mines none again', async (_case, change) => {
        requests = [faucet];
        const restore = changePayout(change);
        await run();
        await run();
        expect(faucet).toMatchObject({ status: 'queued', block_hash: null, attempt_height: 100 });
        expect([payouts(), node.height]).toEqual([1, 101]);
        restore();
        await run();
        expect(faucet).toMatchObject({ status: 'paid', block_hash: node.blockHash(101), height: 101 });
        expect(payouts()).toBe(1);
      });

      it('mines a payment not again while its block is answered without it', async () => {
        payments = [payment];
        lose('generateblock', () => null);
        const restore = changePayout((block) => block.tx.pop());
        await run();
        await run();
        expect([payment.status, minedPayments()]).toEqual(['queued', 1]);
        restore();
        await run();
        expect([payment.status, payment.height, minedPayments()]).toEqual(['confirmed', 101, 1]);
      });
    });

    describe('in one transaction', () => {
      const SCRIPT = `5220${'aa'.repeat(32)}`;
      const coin = (height: number) => ({
        txid: 'a1'.repeat(32),
        vout: 0,
        scriptPubKey: SCRIPT,
        amount: 50,
        height,
        coinbase: true,
      });

      it('stores the outputs only with the height they were scanned at, or neither', async () => {
        scripts = [SCRIPT];
        const job = start();
        await job.run();
        node.mineTxids([]);
        node.unspents = [coin(101)];
        const { getblockchaininfo, scantxoutset } = node.handlers;
        let scanned = false;
        // The node is lost after the scan, before the run ends.
        node.handlers.scantxoutset = (params) => {
          scanned = true;
          return scantxoutset(params);
        };
        node.handlers.getblockchaininfo = (params) => {
          if (scanned) {
            throw new Error('crash');
          }
          return getblockchaininfo(params);
        };
        await job.run();
        expect(outputs).toEqual([[]]);
        expect(states.map(([status, height]) => [status, height])).toEqual([
          ['ok', 100],
          ['unavailable', null],
        ]);
        Object.assign(node.handlers, { getblockchaininfo, scantxoutset });
        await job.run();
        expect(outputs.slice(1)).toEqual([[expect.objectContaining({ height: 101, amountSats: 5_000_000_000 })]]);
        expect(states.at(-1)).toEqual(['ok', 101, null]);
      });

      it('names the height of the scan when a block comes after it, and scans again', async () => {
        scripts = [SCRIPT];
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = (params) => {
          const scan = scantxoutset(params);
          if (node.height === 100) {
            node.mineTxids([]);
          }
          return scan;
        };
        await run();
        expect(states).toEqual([
          ['ok', 100, null],
          ['ok', 101, null],
        ]);
      });

      it('mines only for an attempt an earlier run committed', async () => {
        requests = [faucet];
        payments = [payment];
        const { getblockchaininfo } = node.handlers;
        let asked = 0;
        // The first run is lost at its end, after it recorded both attempts.
        node.handlers.getblockchaininfo = (params) => {
          if (asked++ === 3) {
            throw new Error('crash');
          }
          return getblockchaininfo(params);
        };
        const job = start();
        await job.run();
        expect([faucet.attempt_height, payment.attempt_height]).toEqual([null, null]);
        expect([payouts(), minedPayments()]).toEqual([0, 0]);
        await job.run();
        expect([faucet.status, payment.status]).toEqual(['paid', 'confirmed']);
      });

      it('does nothing while another run holds the lock', async () => {
        requests = [faucet];
        locked = true;
        await run();
        expect([states, faucet.attempt_height, node.height]).toEqual([[], null, 100]);
        expect(log.messages('info')).toEqual(['waystone regtest run skipped: another run holds the lock']);
      });

      it('lets a payment that ends every run take the results of no other with it', async () => {
        const second = { ...payment, id: 'second', txid: mockTxid('txid-of-02bb'), signed_tx: '02bb' };
        requests = [faucet];
        payments = [payment, second];
        const { generateblock } = node.handlers;
        node.handlers.generateblock = (params) => {
          if ((params[1] as string[])[0] === '02aa') {
            throw new Error('crash');
          }
          return generateblock(params);
        };
        const job = start();
        for (let n = 0; n < 4; n++) {
          await job.run();
        }
        expect([faucet.status, payment.status, second.status]).toEqual(['paid', 'queued', 'confirmed']);
        expect(payouts()).toBe(1);
      });

      it('begins no further payment after half of its time, and goes on with the next run', async () => {
        const attempt = { attempt_height: 100, attempt_hash: node.blockHash(100) };
        const second = { ...payment, id: 'second', txid: mockTxid('txid-of-02bb'), signed_tx: '02bb', ...attempt };
        payments = [Object.assign(payment, attempt), second];
        await start({ limitMs: 1_000, clock: () => minedPayments() * 600 }).run();
        expect([payment.height, second.height]).toEqual([101, 102]);
        expect(states.map(([status, height]) => [status, height])).toEqual([
          ['ok', 101],
          ['ok', 102],
        ]);
      });

      it('fails a run that uses up its time and keeps the node available, which answered in it', async () => {
        payments = [payment];
        let time = 0;
        const job = start({ limitMs: 45_000, clock: () => time });
        const { generateblock } = node.handlers;
        node.handlers.generateblock = (params) => {
          time += 45_000;
          return generateblock(params);
        };
        await expect(job.run()).rejects.toThrow(RUN_TIME_USED_UP);
        expect(payment.status).toBe('queued');
        // The run that recorded the attempt, then the one that was too long: the height stays the last one.
        expect(states).toEqual([
          ['ok', 100, null],
          ['ok', null, null],
        ]);
        expect(log.messages('warn')).toEqual([]);
        // The next run has its own time and finds the block that was mined.
        await job.run();
        expect(payment).toMatchObject({ status: 'confirmed', height: 101 });
        expect(minedPayments()).toBe(1);
      });

      it('records the node as unavailable when the time is used up before the node has passed the check', async () => {
        let time = 0;
        const { getblockchaininfo } = node.handlers;
        node.handlers.getblockchaininfo = (params) => {
          time += 45_000;
          return getblockchaininfo(params);
        };
        await start({ limitMs: 45_000, clock: () => time }).run();
        expect(states).toEqual([['unavailable', null, `node unreachable: ${RUN_TIME_USED_UP}`]]);
      });
    });

    /**
     * No run here is started by a timer: each one is asked for by the run before it (`start`), or is the one the test
     * says comes after the pause of a retry.
     */
    describe('after many blocks while the service was away', () => {
      const SCRIPT = `5220${'aa'.repeat(32)}`;
      const GAP = 2 * WALK_BLOCKS + 50;
      const DEFECT = 'waystone event path failed: the interval found what no event announced';
      const mineGap = (blocks = GAP) => Array.from({ length: blocks }, () => node.mineTxids([]));
      const attempt = () => ({ attempt_height: node.height, attempt_hash: node.blockHash(node.height) });
      /** Stores a payment that was attempted at the tip, with its notification. */
      const pay = (wake: WaystoneWake) => {
        const id = '00000000-0000-4000-8000-000000000001';
        payments = [Object.assign(payment, { id }, attempt())];
        wake.work(`payment:${id}`);
      };
      /** A job of a process that just started; each run tells whether it asks for the next one, and what it planned. */
      const single = (bounds?: { limitMs: number; clock: () => number }) => {
        let again = false;
        const planned: number[] = [];
        const timers = { setTimeout: (_: () => void, ms: number) => planned.push(ms), clearTimeout: () => undefined };
        const wake = new WaystoneWake(() => (again = true), log, { timers });
        const job = waystoneJob(transactions, client, log, wake, bounds);
        const run = async () => {
          again = false;
          planned.splice(0);
          await job.run();
          return { again, planned: [...planned] };
        };
        return { wake, run };
      };

      it('confirms a payment in the first run, while the links of the blocks follow over the next ones', async () => {
        const job = single();
        await job.run();
        expect(linked).toEqual(at(100));
        mineGap();
        const top = at(node.height);
        pay(job.wake);
        job.wake.block(top.hash);
        expect((await job.run()).again).toBe(true);
        expect(payment).toMatchObject({ status: 'confirmed', height: top.height + 1 });
        expect(states.at(-1)).toEqual(['ok', top.height + 1, null]);
        // The place is stored with each run, and the next one goes on there.
        const places = [linked?.height];
        while ((await job.run()).again) {
          places.push(linked?.height);
        }
        expect(places).toEqual([100 + WALK_BLOCKS, 100 + 2 * WALK_BLOCKS]);
        expect(linked).toEqual(at(top.height + 1));
        expect(log.messages('warn')).toEqual([]);
      });

      it('goes on at its stored place after a restart', async () => {
        await single().run();
        mineGap();
        await single().run();
        expect(linked).toEqual(at(100 + WALK_BLOCKS));
        node.calls.splice(0);
        await single().run();
        expect(linked).toEqual(at(100 + 2 * WALK_BLOCKS));
        const read = node.calls.filter((call) => call.method === 'getblock').map((call) => call.params[0]);
        expect(read).not.toContain(node.blockHash(100 + WALK_BLOCKS - 1));
      });

      it('judges the blocks only once the links are read up to the tip', async () => {
        const job = single();
        await job.run();
        // No event announces any of them.
        mineGap();
        const logged = [];
        for (let again = true; again;) {
          ({ again } = await job.run());
          logged.push(log.messages('warn').length);
        }
        expect(logged).toEqual([0, 0, 1]);
        expect(log.messages('warn')).toEqual([DEFECT]);
      });

      it('keeps the results and the state of the node when the node is lost while the links are read', async () => {
        const job = single();
        await job.run();
        mineGap(20);
        pay(job.wake);
        const top = node.height;
        job.wake.block(node.blockHash(top));
        node.failBlock(110, new Error('crash'));
        const { again, planned } = await job.run();
        // The next try comes after the pause, not at once and not only with the interval.
        expect([again, planned]).toEqual([false, [500]]);
        expect(payment).toMatchObject({ status: 'confirmed', height: top + 1 });
        expect(states.at(-1)).toEqual(['ok', top + 1, null]);
        expect(linked).toEqual(at(109));
        expect(log.messages('warn')).toEqual(['waystone block links not read: the next run goes on']);
        await job.run();
        expect(linked).toEqual(at(top + 1));
        expect(log.messages('warn')).toHaveLength(1);
      });

      it('fails the run for an error of the links that is not the node, and keeps what was committed before', async () => {
        const job = single();
        await job.run();
        mineGap(1);
        const broken = jest.spyOn(WaystoneNodeClient.prototype, 'getBlockHash').mockImplementation(async (height) => {
          if (height === 101) {
            throw new TypeError('broken');
          }
          return node.blockHash(height);
        });
        try {
          await expect(job.run()).rejects.toThrow('broken');
        } finally {
          broken.mockRestore();
        }
        expect(states.at(-1)).toEqual(['ok', 101, null]);
        expect(linked).toEqual(at(100));
      });

      // More rows than two batches, so a row can be tried and then be beyond the batch of the runs after it.
      describe('with more payments than a run works off', () => {
        const store = (count: number) => {
          payments = Array.from({ length: count }, (_, n) => {
            const signed_tx = `02${String(n).padStart(2, '0')}`;
            const row = { ...payment, id: `payment-${n}`, txid: mockTxid(`txid-of-${signed_tx}`), signed_tx };
            return { ...row, ...attempt() };
          });
          return payments;
        };
        const refuse = (rows: typeof payments) =>
          rows.forEach(({ signed_tx }) => node.rejects.set(signed_tx, 'bad-txns-inputs-missingorspent'));
        const confirmed = () => payments.filter(({ status }) => status === 'confirmed').length;
        /** Goes on as long as a run asks for the next one, at once or after the backoff; the interval never comes. */
        const drive = async (job: ReturnType<typeof single>) => {
          for (let n = 0; n < 40; n++) {
            const { again, planned } = await job.run();
            if (!again && planned.length === 0) {
              return;
            }
          }
          throw new Error('the runs never come to an end');
        };

        it('confirms each one although runs that tried them were rolled back', async () => {
          store(2 * WAYSTONE_BATCH + 1);
          scripts = [SCRIPT];
          const { scantxoutset } = node.handlers;
          let scans = 0;
          node.handlers.scantxoutset = (params) => {
            if ([1, 3].includes(++scans)) {
              throw new MockRpcError('Out of memory');
            }
            return scantxoutset(params);
          };
          await drive(single());
          expect(states.at(-1)?.[0]).toBe('ok');
          expect(confirmed()).toBe(payments.length);
          expect(minedPayments()).toBe(payments.length);
        });

        /** The next scan of the outputs fails, which rolls its run back after the rows were worked off. */
        const failNextScan = () => {
          scripts = [SCRIPT];
          const { scantxoutset } = node.handlers;
          node.handlers.scantxoutset = () => {
            node.handlers.scantxoutset = scantxoutset;
            throw new MockRpcError('Out of memory');
          };
        };

        it('confirms the tenth of twelve tried ones by its block although the run that found it was rolled back', async () => {
          const rows = store(12);
          refuse(rows);
          const job = single();
          await drive(job);
          const mining = () =>
            node.calls
              .splice(0)
              .filter((call) => call.method === 'generateblock')
              .map((call) => (call.params[1] as string[])[0]);
          // The first run tried ten, the second the last two and eight of the ten again: now the ninth comes first.
          const turns = [...rows.slice(8), ...rows.slice(0, 8)];
          const tenth = turns[9];
          const hash = node.mine(tenth.signed_tx);
          failNextScan();
          job.wake.block(hash);
          mining();
          expect(await job.run()).toEqual({ again: false, planned: [500] });
          // It came to the tenth, found it in the block and mined for the nine before it.
          expect(mining()).toEqual(turns.slice(0, 9).map((row) => row.signed_tx));
          expect(states.at(-1)?.[0]).toBe('unavailable');
          expect(tenth.status).toBe('queued');
          // The turns are those of the last commit: the retry begins with the first one again, not with the eleventh.
          expect((await job.run()).again).toBe(true);
          expect(mining()).toEqual([turns[0].signed_tx]);
          await drive(job);
          expect(tenth).toMatchObject({ status: 'confirmed', block_hash: hash, height: 101 });
          // Every other one was tried at the new tip as well, and waits for the next block.
          const others = rows.filter((row) => row !== tenth);
          expect(others.map((row) => [row.status, row.attempt_hash])).toEqual(others.map(() => ['queued', hash]));
        });

        it('pays the tenth of twelve tried faucet requests by its block although that run was rolled back', async () => {
          requests = Array.from({ length: 12 }, (_, n) => ({
            ...faucet,
            id: `faucet-${n}`,
            address: n === 5 ? ADDRESS_2 : ADDRESS,
            ...attempt(),
          }));
          // After the two runs below the ninth comes first, so this one is the tenth in turn.
          const tenth = requests[5];
          const { generatetoaddress } = node.handlers;
          node.handlers.generatetoaddress = () => {
            throw new MockRpcError('the node says no', -1);
          };
          const job = single();
          expect([(await job.run()).again, (await job.run()).again]).toEqual([true, false]);
          const [hash] = generatetoaddress([1, ADDRESS_2]) as string[];
          mineGap(FAUCET_MATURING_BLOCKS);
          failNextScan();
          job.wake.block(node.blockHash(node.height));
          for (let n = 0; n < 10 && tenth.status === 'queued'; n++) {
            const { again, planned } = await job.run();
            // Something but the interval starts the next run.
            expect(again || planned.length > 0).toBe(true);
          }
          expect(tenth).toMatchObject({ status: 'paid', block_hash: hash, height: 101 });
        });

        it('goes on with the others however many at the front end every run they are in', async () => {
          const rows = store(WAYSTONE_BATCH + 2);
          const poison = new Set(rows.slice(0, WAYSTONE_BATCH).map((row) => row.signed_tx));
          const { generateblock } = node.handlers;
          node.handlers.generateblock = (params) => {
            if (poison.has((params[1] as string[])[0])) {
              throw new Error('crash');
            }
            return generateblock(params);
          };
          const job = single();
          for (let n = 0; n < 2 * WAYSTONE_BATCH; n++) {
            await job.run();
          }
          expect(confirmed()).toBe(2);
        });

        it('tries one again after the backoff that an error answer left behind a batch of waiting ones', async () => {
          const rows = store(2 * WAYSTONE_BATCH + 1);
          refuse(rows.slice(0, -1));
          const last = rows[rows.length - 1];
          const { generateblock } = node.handlers;
          let failures = 1;
          node.handlers.generateblock = (params) => {
            if ((params[1] as string[])[0] === last.signed_tx && failures-- > 0) {
              throw new MockRpcError('the node says no', -1);
            }
            return generateblock(params);
          };
          await drive(single());
          expect([last.status, confirmed()]).toEqual(['confirmed', 1]);
        });

        it('tries every waiting one again after the one block that lifts all refusals', async () => {
          const rows = store(WAYSTONE_BATCH + 2);
          refuse(rows);
          const job = single();
          await drive(job);
          expect(confirmed()).toBe(0);
          node.rejects.clear();
          job.wake.block(node.mineTxids([]));
          await drive(job);
          expect(confirmed()).toBe(rows.length);
        });

        it('pauses before the next run when every one ends with an error answer', async () => {
          store(WAYSTONE_BATCH + 1);
          node.handlers.generateblock = () => {
            throw new MockRpcError('the node says no', -1);
          };
          const job = single();
          const next = [await job.run(), await job.run(), await job.run()];
          expect(next).toEqual([
            { again: true, planned: [500] },
            { again: false, planned: [1_000] },
            { again: false, planned: [2_000] },
          ]);
        });

        it('pauses also when the node names no tip for the attempts, and lets every one have its turn', async () => {
          store(WAYSTONE_BATCH + 1).forEach((row) => Object.assign(row, { attempt_height: null, attempt_hash: null }));
          const { getblockchaininfo } = node.handlers;
          let asked = 0;
          // The check of the run and its end get their answer, the rows between them none.
          node.handlers.getblockchaininfo = (params) => {
            if (asked++ % (WAYSTONE_BATCH + 2) === 0 || asked % (WAYSTONE_BATCH + 2) === 0) {
              return getblockchaininfo(params);
            }
            throw new MockRpcError('the node says no');
          };
          const job = single();
          expect([(await job.run()).again, (await job.run()).again]).toEqual([true, false]);
          node.handlers.getblockchaininfo = getblockchaininfo;
          await drive(job);
          expect(confirmed()).toBe(payments.length);
        });
      });

      it.each(['faucet request', 'payment'] as const)(
        'searches for a %s over several runs, mines nothing before the last one, and finds what is there',
        async (kind) => {
          const row = kind === 'payment' ? payment : faucet;
          Object.assign(row, attempt());
          requests = kind === 'payment' ? [] : [faucet];
          payments = kind === 'payment' ? [payment] : [];
          mineGap();
          // The answer of an earlier call was lost: the block is high above the attempt.
          const hash =
            kind === 'payment' ? node.mine('02aa') : (node.handlers.generatetoaddress([1, ADDRESS]) as string[])[0];
          const height = node.height;
          const job = single();
          const places = [];
          for (let n = 0; n < 2; n++) {
            expect((await job.run()).again).toBe(true);
            places.push([row.status, row.attempt_height, row.attempt_hash]);
          }
          expect(places).toEqual(
            [1, 2].map((n) => ['queued', 100 + n * WALK_BLOCKS, node.blockHash(100 + n * WALK_BLOCKS)]),
          );
          await job.run();
          expect(row).toMatchObject({ status: kind === 'payment' ? 'confirmed' : 'paid', block_hash: hash, height });
          expect([payouts(), minedPayments()]).toEqual([0, 0]);
        },
      );

      it('finds the block a request recorded, also below the place its search has reached', async () => {
        const [hash] = node.handlers.generatetoaddress([1, ADDRESS]) as string[];
        mineGap(FAUCET_MATURING_BLOCKS);
        requests = [Object.assign(faucet, attempt(), { block_hash: hash })];
        await run();
        expect(faucet).toMatchObject({ status: 'paid', block_hash: hash, height: 101 });
        expect(payouts()).toBe(0);
      });

      it.each([
        ['is busy with the scan of another caller', true],
        ['uses up the time of the scan', false],
      ])('confirms a payment and keeps the outputs as they are when the node %s', async (_case, busy) => {
        scripts = [SCRIPT];
        payments = [Object.assign(payment, attempt())];
        let time = 0;
        const job = single({ limitMs: 45_000, clock: () => time });
        const { scantxoutset } = node.handlers;
        node.handlers.scantxoutset = (params) => {
          if (busy) {
            throw new MockRpcError('Scan already in progress');
          }
          // It names a tip the run has to look up, and the time of the scan is over.
          time += 41_000;
          node.mineTxids([]);
          return scantxoutset(params);
        };
        await expect(job.run()).rejects.toThrow('the UTXOs of the live addresses were not read: ');
        expect(payment).toMatchObject({ status: 'confirmed', height: 101 });
        expect([states, outputs]).toEqual([[['ok', null, null]], []]);
        expect(log.messages('warn')).toEqual([
          'waystone regtest scan left out: the node is busy or slow, or its answer is too large',
        ]);
        node.handlers.scantxoutset = scantxoutset;
        await job.run();
        expect([states.at(-1)?.[0], outputs]).toEqual(['ok', [[]]]);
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

      it('never rejects a payment whose input a transient fork lacks, and confirms it on the chain that comes back', async () => {
        payments = [payment];
        // The node is on a fork that does not have the input when it is asked to mine the payment.
        const job = start();
        node.invalidate(99);
        node.mineTxids([]);
        node.mineTxids([]);
        node.mineTxids([]);
        node.rejects.set('02aa', MISSING);
        await job.run();
        await job.run();
        expect(payment).toMatchObject({ status: 'queued', attempt_height: 101, attempt_hash: node.blockHash(101) });
        expect(payment.reason).toBeUndefined();
        expect(log.messages('warn')).toEqual([WAITS]);
        node.invalidate(99);
        node.mineTxids([]);
        node.rejects.clear();
        await job.run();
        expect(payment).toMatchObject({ status: 'confirmed', height: 100 });
      });

      it('finds a payment the chain that comes back holds already', async () => {
        payments = [payment];
        const job = start();
        node.mineTxids([]);
        node.rejects.set('02aa', MISSING);
        await job.run();
        expect(payment).toMatchObject({ status: 'queued', attempt_height: 101 });
        node.invalidate(101);
        node.mine('02aa');
        const mined = minedPayments();
        await job.run();
        expect(payment).toMatchObject({ status: 'confirmed', height: 101, block_hash: node.blockHash(101) });
        expect(minedPayments()).toBe(mined);
      });

      it.each([
        'block-script-verify-flag-failed (Invalid Schnorr signature)',
        'bad-txns-in-belowout, value in (0.1) < value out (0.2)',
        'bad-txns-vout-toolarge',
      ])('rejects a payment for a reason no chain can lift: %s', async (reason) => {
        payments = [payment];
        node.rejects.set('02aa', reason);
        await run();
        expect(payment).toMatchObject({ status: 'rejected', reason });
      });

      it('tries every payment in its turn, however many wait for the chain', async () => {
        const row = (n: number) => {
          const signed_tx = `02${String(n).padStart(2, '0')}`;
          return { ...payment, id: `payment-${n}`, txid: mockTxid(`txid-of-${signed_tx}`), signed_tx };
        };
        payments = Array.from({ length: WAYSTONE_BATCH + 3 }, (_, n) => row(n));
        const waiting = payments.slice(0, -1);
        waiting.forEach(({ signed_tx }) => node.rejects.set(signed_tx, MISSING));
        const job = start();
        await job.run();
        expect(payments.at(-1)?.status).toBe('confirmed');
        // The last of the others becomes valid: it gets its turn although more than a batch is before it.
        const lifted = waiting.at(-1) as (typeof payments)[number];
        node.rejects.delete(lifted.signed_tx);
        await job.run();
        await job.run();
        expect(payments.filter(({ status }) => status === 'confirmed')).toEqual([lifted, payments.at(-1)]);
      });

      it('rejects no payment for a missing input on the chain of a wiped node, however long it is again', async () => {
        payments = [payment];
        const job = start();
        await job.run();
        node.invalidate(1);
        node.rejects.set('02aa', MISSING);
        await job.run();
        expect([node.height, payment.status]).toEqual([0, 'queued']);
        expect(log.messages('warn')).toEqual([REORG, WAITS]);
        for (let n = 0; n < 101; n++) {
          node.mineTxids([]);
        }
        await job.run();
        expect([payment.status, payment.reason]).toEqual(['queued', undefined]);
        node.rejects.clear();
        await job.run();
        expect(payment).toMatchObject({ status: 'confirmed', height: 102 });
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
