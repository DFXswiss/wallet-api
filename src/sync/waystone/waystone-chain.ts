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
 * The blocks of the chain of `tip` (the node's best one without it) above the last one it shares with the chain of
 * `anchor`, highest first; all of them when there is no anchor or the node does not have its block. Every block is read
 * by the hash its child names, so the blocks are those of one chain, also when the tip of the node changes meanwhile.
 */
export async function* blocksSince(
  node: WaystoneNodeClient,
  anchor: NodeTip | undefined,
  tip?: NodeTip,
): AsyncGenerator<NodeBlock> {
  let old = await recorded(node, anchor && { hash: anchor.hash });
  let at: NodeTip | undefined = tip ?? tipOf(await node.getBlockchainInfo());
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

/** Refuses an answer that was read while the best chain of the node changed: the tip must still be `tip`. */
export async function unchanged(node: WaystoneNodeClient, tip: NodeTip): Promise<void> {
  if (tipOf(await node.getBlockchainInfo()).hash !== tip.hash) {
    throw new NodeResultError('the chain of the node changed while it was read');
  }
}

/**
 * The wanted blocks among all the chain of the proven `tip` has beyond `anchor` (`blocksSince`), highest first. After the
 * last one it asks whether the node still has that tip. So what it does not answer is proven as well: at the moment this
 * ends, no block of the best chain after the anchor is a wanted one. An error says nothing about them.
 */
export async function searchSince(
  node: WaystoneNodeClient,
  facts: BlockFacts,
  anchor: NodeTip | undefined,
  tip: NodeTip,
  wanted: (block: NodeBlock) => boolean,
): Promise<NodeBlock[]> {
  const found: NodeBlock[] = [];
  for await (const block of blocksSince(node, anchor, tip)) {
    facts.block(block);
    if (wanted(block)) {
      found.push(block);
    }
  }
  await unchanged(node, tip);
  return found;
}

/**
 * The last block the node's best chain shares with the chain of `anchor`; undefined, so the chain from its start, without
 * an anchor or when the node does not have its block. `nodeTip` is the height of the node.
 */
export async function sharedBlock(
  node: WaystoneNodeClient,
  anchor: NodeTip | undefined,
  nodeTip: number,
): Promise<NodeTip | undefined> {
  let old = await recorded(node, anchor && { hash: anchor.hash });
  while (old !== undefined) {
    if (old.height <= nodeTip && (await node.getBlockHash(old.height)) === old.hash) {
      return { hash: old.hash, height: old.height };
    }
    old = await recorded(node, parentOf(old));
  }
  return undefined;
}

/** The block an attempt was recorded at; undefined without its hash. */
export function anchorOf(row: StoredAttempt): NodeTip | undefined {
  return row.attempt_height === null || row.attempt_hash === null
    ? undefined
    : { hash: row.attempt_hash, height: row.attempt_height };
}

/**
 * The blocks and outputs `BlockFacts` keeps at most, of each; then it starts again and asks the node for them anew. It is
 * above the outputs of 100,000 accounts: their proof may take several runs, so what one run proved must last.
 */
export const MAX_FACTS = 200_000;
/** The blocks outputs are looked up in before the node is asked again for the tip they are proven at, which keeps them. */
export const PROOF_BATCH = 10;
/** The blocks `BlockFacts` goes back at most to find the tip its outputs were proven at; beyond it asks for them anew. */
const MAX_WAY_BACK = KEEP_BLOCKS;

/**
 * What a job knows of the blocks of its node. A height, a number of confirmations or a coinbase flag in one answer is
 * worth nothing without the block it belongs to, so no height is stored and no maturity judged before it is the one the
 * header of that hash has. Every new hash is read with `getblock`, and every pair of hash and height is held against the
 * ones known before: the stored blocks (`learn`), the ones read since, and the parent each block names. The first
 * contradiction refuses the whole answer (`NodeResultError`), and nothing of it is used.
 *
 * Two kinds of facts are kept. What a header or a block says of itself (its height, its parent) belongs to its hash and
 * holds on every chain. That an output is on the chain holds only for one chain, so these facts belong to the tip they
 * were proven at: they count for another tip only when the previous-block hashes lead from there back to it. After a fork
 * they do not, so every one is dropped, and an output counts again only by a new proof. That something is not there is
 * never kept.
 */
export class BlockFacts {
  /** The height of each known block. */
  private heights = new Map<string, number>();
  /** The parent of each block that was read. */
  private readonly parents = new Map<string, NodeTip>();
  /** What the block of each output says about it that is on the chain of `provenAt`. */
  private readonly outputs = new Map<string, string>();
  private provenAt: NodeTip | undefined;

  constructor(
    private readonly node: WaystoneNodeClient,
    private readonly limit = MAX_FACTS,
  ) {}

  /** Starts from the stored blocks: what was learned besides them is forgotten, so what is stored always counts. */
  learn(stored: readonly NodeTip[]): void {
    this.heights = new Map(stored.map(({ hash, height }) => [hash, height]));
  }

  /** Forgets everything: the run that learned it was rolled back, or two answers contradict each other. */
  forget(): void {
    this.heights.clear();
    this.parents.clear();
    this.dropOutputs();
  }

  /** Takes a block the node answered for its hash; it must fit what is known of it and of its parent. */
  block(block: NodeBlock): void {
    this.pair(block);
    const parent = parentOf(block);
    if (parent) {
      this.pair(parent);
      this.keep(this.parents, block.hash, parent);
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
   * Checks outputs of a scan read at `tip`: each is in the block it names, with that height, script and amount, and it is
   * of the coinbase exactly when it says so. A block is read once for the outputs not known yet on the chain of the tip.
   * It must be on the best chain: the one of `chain` (the scanned blocks by height, when the scan was read at their tip),
   * else the one of the node. An error keeps the outputs proven before it, so a proof that one run has no time for goes on
   * in the next one.
   */
  async coins(
    unspents: readonly NodeUnspent[],
    tip: NodeTip,
    chain: ReadonlyMap<number, string> = new Map(),
  ): Promise<void> {
    if (unspents.length === 0) {
      return;
    }
    if (this.outputs.size > 0 && !(await this.leadsBack(tip))) {
      this.dropOutputs();
    }
    this.provenAt = tip;
    /** The outputs taken since the node was last asked whether it still has the tip: none of them counts before. */
    const open: string[] = [];
    let asked = 0;
    const settle = async () => {
      // The node was asked for its best chain: when that is not the one of the scan any more, nothing of it counts.
      if (asked > 0 && (await this.node.getBlockHash(tip.height)) !== tip.hash) {
        this.refuse('the chain of the node changed while its outputs were read');
      }
      asked = 0;
      open.length = 0;
    };
    try {
      await this.proveCoins(unspents, chain, open, async () => {
        if (asked === PROOF_BATCH) {
          await settle();
        }
        asked += 1;
      });
      await settle();
    } catch (error) {
      open.forEach((outpoint) => this.outputs.delete(outpoint));
      throw error;
    }
  }

  /** The proofs of `coins`; `look` is called before each block that only the node can say is on the best chain. */
  private async proveCoins(
    unspents: readonly NodeUnspent[],
    chain: ReadonlyMap<number, string>,
    open: string[],
    look: () => Promise<void>,
  ): Promise<void> {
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
          if (!chain.has(height)) {
            await look();
            if ((await this.node.getBlockHash(height)) !== hash) {
              this.refuse(`the output ${txid}:${vout} is in no block of the best chain`);
            }
          }
        }
        const origin = block.tx.find((tx) => tx.txid === txid);
        const output = origin?.vout[vout];
        open.push(outpoint);
        this.keep(this.outputs, outpoint, `${height} ${origin?.coinbase} ${output?.script} ${output?.valueSats}`);
      }
      if (this.outputs.get(outpoint) !== `${height} ${coinbase} ${scriptPubKey} ${amountSats}`) {
        this.refuse(`the output ${txid}:${vout} is another one in its block`);
      }
    }
  }

  /** Whether the previous-block hashes lead from `tip` back to the tip the kept outputs were proven at. */
  private async leadsBack(tip: NodeTip): Promise<boolean> {
    const proven = this.provenAt as NodeTip;
    let at: NodeTip | undefined = tip;
    for (let read = 0; at !== undefined && at.height > proven.height; read++) {
      if (read === MAX_WAY_BACK) {
        return false;
      }
      if (!this.parents.has(at.hash)) {
        this.block(await this.node.getBlock(at.hash, at.height));
      }
      at = this.parents.get(at.hash);
    }
    return at?.hash === proven.hash;
  }

  private dropOutputs(): void {
    this.outputs.clear();
    this.provenAt = undefined;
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

  /** Which of the two answers was wrong is open, so the next run asks for all of it again. */
  private refuse(reason: string): never {
    this.forget();
    throw new NodeResultError(reason);
  }
}
