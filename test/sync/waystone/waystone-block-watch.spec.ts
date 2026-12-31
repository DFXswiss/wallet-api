import type { Socket } from 'node:net';
import { BLOCK_WATCH_OPTIONS, WaystoneBlockWatch } from '../../../src/sync/waystone/waystone-block-watch';
import { NODE_TIMEOUT_MS, NodeTip, WaystoneNodeClient } from '../../../src/sync/waystone/waystone-node-client';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';
import { CUT_OFF, RawServer, answerJson, headersOnly } from '../support/raw-server';
import { MOCK_COOKIE, WaystoneNodeMock } from '../support/waystone-node-mock';

const LOST = 'waystone block watch lost: new blocks wait for the interval of the job';

/** A node whose open call the test answers. */
class HeldNode {
  readonly calls: [known: string | undefined, waitMs: number][] = [];
  answer: (tip: NodeTip) => void = () => undefined;
  fail: (error: Error) => void = () => undefined;

  waitForTipChange(known: string | undefined, waitMs: number, signal?: AbortSignal): Promise<NodeTip> {
    this.calls.push([known, waitMs]);
    return new Promise((resolve, reject) => {
      this.answer = resolve;
      this.fail = reject;
      signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  }

  /** Until the watch holds its `n`th call open. */
  open(n: number): Promise<void> {
    return pollUntil(() => this.calls.length === n);
  }
}

describe('the watch of the tip of the Waystone node (docs/sync-service.md, "Events of the Waystone jobs")', () => {
  const options = { waitMs: 7, idleMs: 1, minBackoffMs: 1, maxBackoffMs: 2 };
  let node: HeldNode;
  let log: MemoryLogger;
  let announce: jest.Mock;
  let watch: WaystoneBlockWatch;

  beforeEach(() => {
    node = new HeldNode();
    log = new MemoryLogger();
    announce = jest.fn();
    watch = new WaystoneBlockWatch(node, announce, log, options);
  });

  afterEach(() => watch.stop());

  it('waits for another tip than the last one and announces the first and every other, never the same one', async () => {
    watch.start();
    watch.start();
    await node.open(1);
    node.answer({ height: 100, hash: 'a' });
    await node.open(2);
    expect(announce).toHaveBeenCalledTimes(1);
    // The wait ended without a change.
    node.answer({ height: 100, hash: 'a' });
    await node.open(3);
    expect(announce).toHaveBeenCalledTimes(1);
    node.answer({ height: 101, hash: 'b' });
    await node.open(4);
    expect(announce).toHaveBeenCalledTimes(2);
    // Another block of the same height after a reorg.
    node.answer({ height: 101, hash: 'c' });
    await node.open(5);
    expect(announce).toHaveBeenCalledTimes(3);
    // A shorter chain.
    node.answer({ height: 99, hash: 'd' });
    await node.open(6);
    // Each by its own hash: the job judges its blocks by it.
    expect(announce.mock.calls).toEqual([
      [{ height: 100, hash: 'a' }],
      [{ height: 101, hash: 'b' }],
      [{ height: 101, hash: 'c' }],
      [{ height: 99, hash: 'd' }],
    ]);
    expect(node.calls).toEqual([
      [undefined, 7],
      ['a', 7],
      ['a', 7],
      ['b', 7],
      ['c', 7],
      ['d', 7],
    ]);
    expect(log.entries).toEqual([]);
  });

  it('announces and logs a lost node once, and the tip once it is back', async () => {
    watch.start();
    await node.open(1);
    node.answer({ height: 100, hash: 'a' });
    for (const call of [2, 3, 4]) {
      await node.open(call);
      node.fail(new Error('node unreachable: refused'));
    }
    await node.open(5);
    // The loss names no block.
    expect(announce.mock.calls).toEqual([[{ height: 100, hash: 'a' }], []]);
    expect(log.entries).toEqual([{ level: 'warn', message: LOST, fields: { reason: 'node unreachable: refused' } }]);
    // Whatever happened meanwhile: asked without a known tip, the node answers at once.
    expect(node.calls.at(-1)).toEqual([undefined, 7]);
    node.answer({ height: 100, hash: 'a' });
    await node.open(6);
    expect(announce).toHaveBeenCalledTimes(3);
    expect(log.messages('info')).toEqual(['waystone block watch back']);
  });

  it('ends its open call when it stops, and asks no more', async () => {
    watch.start();
    await node.open(1);
    await watch.stop();
    expect(node.calls).toHaveLength(1);
    expect(announce).not.toHaveBeenCalled();
    expect(log.entries).toEqual([]);
  });

  it('ends the pause after a lost node when it stops, and asks no more', async () => {
    const pausing = new WaystoneBlockWatch(node, announce, log, {
      ...options,
      minBackoffMs: 600_000,
      maxBackoffMs: 600_000,
    });
    pausing.start();
    await node.open(1);
    node.fail(new Error('node unreachable: refused'));
    await pollUntil(() => announce.mock.calls.length === 1);
    await pausing.stop();
    expect(node.calls).toHaveLength(1);
    expect(log.messages()).toEqual([LOST]);
  });

  describe('on the chain of a node, with a call held open far longer than the test', () => {
    let chain: WaystoneNodeMock;
    let onChain: WaystoneBlockWatch;

    beforeEach(async () => {
      chain = new WaystoneNodeMock();
      const client = new WaystoneNodeClient(await chain.listen(), '/c', undefined, async () => MOCK_COOKIE);
      onChain = new WaystoneBlockWatch(client, announce, log, { ...options, waitMs: 20_000 });
      onChain.start();
      await pollUntil(() => chain.calls.length === 2);
      expect(announce).toHaveBeenCalledTimes(1);
    });

    afterEach(async () => {
      await onChain.stop();
      await chain.close();
    });

    it('announces a shorter chain without a new block, then the block that replaces the old one', async () => {
      const old = chain.blockHash(100);
      chain.invalidate(100);
      await pollUntil(() => chain.calls.length === 3);
      expect(announce).toHaveBeenCalledTimes(2);
      expect(chain.calls.at(-1)?.params).toEqual([20_000, chain.blockHash(99)]);
      const replaced = chain.mineTxids([]);
      await pollUntil(() => chain.calls.length === 4);
      expect(announce).toHaveBeenCalledTimes(3);
      expect([chain.height, replaced === old]).toEqual([100, false]);
      expect(chain.calls.at(-1)?.params).toEqual([20_000, replaced]);
      expect(log.entries).toEqual([]);
    });

    it('announces a block replaced by another of the same height in one step', async () => {
      chain.invalidate(100);
      const replaced = chain.mineTxids([]);
      await pollUntil(() => chain.calls.at(-1)?.params[1] === replaced);
      expect(chain.height).toBe(100);
      expect(announce).toHaveBeenCalledTimes(2);
    });
  });

  it.each([
    ...CUT_OFF,
    [
      'answered with a tip without a hash',
      (socket: Socket) => answerJson(socket, { result: { height: 100 }, error: null }),
    ] as (typeof CUT_OFF)[number],
  ])('asks again after a call %s, and announces the tip of the node that is back', async (_case, answer) => {
    const broken = new RawServer(answer);
    const client = new WaystoneNodeClient(await broken.listen(), '/c', undefined, async () => MOCK_COOKIE);
    const onBroken = new WaystoneBlockWatch(client, announce, log, { ...options, waitMs: 20_000 });
    onBroken.start();
    try {
      await pollUntil(() => broken.asked > 2);
      expect(announce).toHaveBeenCalledTimes(1);
      expect(log.messages('warn')).toEqual([LOST]);
      const result = { hash: 'ab'.repeat(32), height: 100 };
      let answers = 0;
      // Back: the first call is answered, the next one held open.
      broken.answer = (socket) => {
        if (answers++ === 0) {
          // Every call reached the server, so their number is the id of this one.
          answerJson(socket, { result, error: null, id: broken.asked });
        }
      };
      await pollUntil(() => answers === 2);
      expect(announce).toHaveBeenCalledTimes(2);
      expect(log.messages('info')).toEqual(['waystone block watch back']);
    } finally {
      await onBroken.stop();
      await broken.close();
    }
  });

  it('stops while an answer has begun and does not end', async () => {
    const held = new RawServer(headersOnly);
    const client = new WaystoneNodeClient(await held.listen(), '/c', undefined, async () => MOCK_COOKIE);
    const onHeld = new WaystoneBlockWatch(client, announce, log, { ...options, waitMs: 20_000 });
    try {
      onHeld.start();
      await pollUntil(() => held.asked === 1);
      await onHeld.stop();
      expect([announce.mock.calls, log.entries]).toEqual([[], []]);
    } finally {
      await held.close();
    }
  });

  it('holds a call open for less than the time limit of a call', () => {
    expect(BLOCK_WATCH_OPTIONS.waitMs).toBeLessThan(NODE_TIMEOUT_MS);
  });
});
