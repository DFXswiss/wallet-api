import { BLOCK_WATCH_OPTIONS, WaystoneBlockWatch } from '../../../src/sync/waystone/waystone-block-watch';
import { NODE_TIMEOUT_MS, NodeTip } from '../../../src/sync/waystone/waystone-node-client';
import { pollUntil } from '../../support/poll';
import { MemoryLogger } from '../support/fakes';

const LOST = 'waystone block watch lost: new blocks wait for the interval of the job';

/** A node whose open call the test answers. */
class HeldNode {
  readonly calls: [height: number, waitMs: number][] = [];
  answer: (tip: NodeTip) => void = () => undefined;
  fail: (error: Error) => void = () => undefined;

  waitForBlockHeight(height: number, waitMs: number, signal?: AbortSignal): Promise<NodeTip> {
    this.calls.push([height, waitMs]);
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

describe('the watch of the blocks of the Waystone node (docs/sync-service.md, "Events of the Waystone jobs")', () => {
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

  it('waits for the next height and announces the tip it starts with and every new block, never the same one', async () => {
    watch.start();
    watch.start();
    await node.open(1);
    node.answer({ height: 100, hash: 'a' });
    await node.open(2);
    expect(announce).toHaveBeenCalledTimes(1);
    // The wait ended without a block.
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
    expect(node.calls).toEqual([
      [0, 7],
      [101, 7],
      [101, 7],
      [102, 7],
      [102, 7],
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
    expect(announce).toHaveBeenCalledTimes(2);
    expect(log.entries).toEqual([{ level: 'warn', message: LOST, fields: { reason: 'node unreachable: refused' } }]);
    // Whatever was mined meanwhile: asked from height 0, the node answers its tip at once.
    expect(node.calls.at(-1)).toEqual([0, 7]);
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

  it('holds a call open for less than the time limit of a call', () => {
    expect(BLOCK_WATCH_OPTIONS.waitMs).toBeLessThan(NODE_TIMEOUT_MS);
  });
});
