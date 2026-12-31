import {
  NodeBlock,
  NodeResultError,
  NodeRpcError,
  NodeTip,
  NodeUnspent,
  WaystoneNodeClient,
  tipOf,
} from './waystone-node-client';
import type { StoredAttempt } from './waystone-store';

/**
 * The way back from a block the sync service recorded to the chain the node has now. A chain may become shorter or be
 * replaced, so a height alone says nothing about what came after the record; the hash does.
 */

/**
 * The depth of the reorg check in both modes: a payment below this many blocks stays confirmed, and the shared mode
 * forgets the scanned blocks below them.
 */
export const KEEP_BLOCKS = 1000;

/** The parent of a block; none of the genesis block. */
const parentOf = ({ height, previousblockhash }: NodeBlock): NodeTip | undefined =>
  height === 0 ? undefined : { hash: previousblockhash as string, height: height - 1 };

/** The JSON-RPC code of `getblock` for a block the node does not know. */
const BLOCK_NOT_FOUND = -5;

/**
 * A recorded block, or undefined when the node says it does not have it (any more); any other error says nothing. The
 * hash alone names the block of a record, and its header has the height: a height recorded wrong is never a dead end.
 */
async function recorded(
  node: WaystoneNodeClient,
  at: { hash: string; height?: number } | undefined,
): Promise<NodeBlock | undefined> {
  if (at === undefined) {
    return undefined;
  }
  try {
    return await node.getBlock(at.hash, at.height);
  } catch (error) {
    if (error instanceof NodeRpcError && error.code === BLOCK_NOT_FOUND) {
      return undefined;
    }
    throw error;
  }
}

/**
 * The blocks of the node's best chain above the last one it shares with the chain of `anchor`, highest first; all of
 * them when there is no anchor or the node does not have its block. Every block is read by the hash its child names, so
 * the blocks are those of one chain, also when the tip changes meanwhile.
 */
export async function* blocksSince(node: WaystoneNodeClient, anchor: NodeTip | undefined): AsyncGenerator<NodeBlock> {
  let old = await recorded(node, anchor && { hash: anchor.hash });
  let at: NodeTip | undefined = tipOf(await node.getBlockchainInfo());
  while (at !== undefined) {
    const block = await node.getBlock(at.hash, at.height);
    while (old !== undefined && old.height > block.height) {
      old = await recorded(node, parentOf(old));
    }
    if (old?.hash === block.hash) {
      return;
    }
    yield block;
    at = parentOf(block);
  }
}

/**
 * The height of the last block the node's best chain shares with the chain of `anchor`; 0, the genesis block, without an
 * anchor or when the node does not have its block. `nodeTip` is the height of the node.
 */
export async function sharedHeight(
  node: WaystoneNodeClient,
  anchor: NodeTip | undefined,
  nodeTip: number,
): Promise<number> {
  let old = await recorded(node, anchor && { hash: anchor.hash });
  while (old !== undefined) {
    if (old.height <= nodeTip && (await node.getBlockHash(old.height)) === old.hash) {
      return old.height;
    }
    old = await recorded(node, parentOf(old));
  }
  return 0;
}

/** The block an attempt was recorded at; undefined without its hash. */
export function anchorOf(row: StoredAttempt): NodeTip | undefined {
  return row.attempt_height === null || row.attempt_hash === null
    ? undefined
    : { hash: row.attempt_hash, height: row.attempt_height };
}

/** The blocks and outputs `BlockFacts` keeps at most, of each; then it starts again and asks the node for them anew. */
export const MAX_FACTS = 10_000;

/**
 * What a job knows of the blocks of its node. A height, a number of confirmations or a coinbase flag in one answer is
 * worth nothing without the block it belongs to, so no height is stored and no maturity judged before it is the one the
 * header of that hash has. Every new hash is read with `getblock`, and every pair of hash and height is held against the
 * ones known before: the stored blocks (`learn`), the ones read since, and the parent each block names. The first
 * contradiction refuses the whole answer (`NodeResultError`), and nothing of it is used.
 */
export class BlockFacts {
  /** The height of each known block. */
  private heights = new Map<string, number>();
  /** What the block of each known output says about it. */
  private readonly outputs = new Map<string, string>();

  constructor(
    private readonly node: WaystoneNodeClient,
    private readonly limit = MAX_FACTS,
  ) {}

  /** Starts from the stored blocks: what was learned besides them is forgotten, so what is stored always counts. */
  learn(stored: readonly NodeTip[]): void {
    this.heights = new Map(stored.map(({ hash, height }) => [hash, height]));
  }

  /** The chain is another one: the blocks stay what they are, but each output must show again that it is on the chain. */
  reorg(): void {
    this.outputs.clear();
  }

  /** Takes a block the node answered for its hash; it must fit what is known of it and of its parent. */
  block(block: NodeBlock): void {
    this.pair(block);
    const parent = parentOf(block);
    if (parent) {
      this.pair(parent);
    }
  }

  /** Checks a tip an answer names: a block not known yet is read, and its header must have that height. */
  async tip({ hash, height }: NodeTip): Promise<void> {
    if (this.heights.has(hash)) {
      this.pair({ hash, height });
    } else {
      this.block(await this.node.getBlock(hash, height));
    }
  }

  /**
   * Checks outputs of a scan: each is in the block it names, with that height, script and amount, and it is of the
   * coinbase exactly when it says so. A block is read once for the outputs not known yet. It must be on the best chain:
   * the one of `chain` (the scanned blocks by height, when the scan was read at their tip), else the one of the node.
   */
  async coins(unspents: readonly NodeUnspent[], chain: ReadonlyMap<number, string> = new Map()): Promise<void> {
    let block: NodeBlock | undefined;
    for (const unspent of [...unspents].sort((a, b) => a.height - b.height)) {
      const { txid, vout, scriptPubKey, amountSats, blockHash: hash, height, coinbase } = unspent;
      if ((chain.get(height) ?? hash) !== hash) {
        this.refuse(`the output ${txid}:${vout} is in no block of the scanned chain`);
      }
      const outpoint = `${hash}:${txid}:${vout}`;
      if (!this.outputs.has(outpoint)) {
        if (block?.hash !== hash) {
          block = await this.node.getBlock(hash, height);
          this.block(block);
          if (!chain.has(height) && (await this.node.getBlockHash(height)) !== hash) {
            this.refuse(`the output ${txid}:${vout} is in no block of the best chain`);
          }
        }
        const index = block.tx.findIndex((tx) => tx.txid === txid);
        const output = block.tx[index]?.vout[vout];
        this.keep(this.outputs, outpoint, `${height} ${index === 0} ${output?.script} ${output?.valueSats}`);
      }
      if (this.outputs.get(outpoint) !== `${height} ${coinbase} ${scriptPubKey} ${amountSats}`) {
        this.refuse(`the output ${txid}:${vout} is another one in its block`);
      }
    }
  }

  private pair({ hash, height }: NodeTip): void {
    const known = this.heights.get(hash);
    if (known === undefined) {
      this.keep(this.heights, hash, height);
    } else if (known !== height) {
      this.refuse(`the node names the block ${hash} at two heights`);
    }
  }

  private keep<T>(facts: Map<string, T>, key: string, value: T): void {
    if (facts.size >= this.limit) {
      facts.clear();
    }
    facts.set(key, value);
  }

  /** Forgets everything: which of the two answers was wrong is open, so the next run asks for all of it again. */
  private refuse(reason: string): never {
    this.heights.clear();
    this.outputs.clear();
    throw new NodeResultError(reason);
  }
}
