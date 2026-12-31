import { NodeBlock, NodeRpcError, NodeTip, WaystoneNodeClient, tipOf } from './waystone-node-client';
import type { StoredAttempt } from './waystone-store';

/**
 * The way back from a block the sync service recorded to the chain the node has now. A chain may become shorter or be
 * replaced, so a height alone says nothing about what came after the record; the hash does.
 */

/** The parent of a block; none of the genesis block. */
const parentOf = ({ height, previousblockhash }: NodeBlock): NodeTip | undefined =>
  height === 0 ? undefined : { hash: previousblockhash as string, height: height - 1 };

/** The JSON-RPC code of `getblock` for a block the node does not know. */
const BLOCK_NOT_FOUND = -5;

/** A recorded block, or undefined when the node says it does not have it (any more); any other error says nothing. */
async function recorded(node: WaystoneNodeClient, at: NodeTip | undefined): Promise<NodeBlock | undefined> {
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
  let old = await recorded(node, anchor);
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
  let at = anchor;
  while (at !== undefined) {
    if (at.height <= nodeTip && (await node.getBlockHash(at.height)) === at.hash) {
      return at.height;
    }
    const block = await recorded(node, at);
    at = block && parentOf(block);
  }
  return 0;
}

/** The block an attempt was recorded at; undefined without its hash. */
export function anchorOf(row: StoredAttempt): NodeTip | undefined {
  return row.attempt_height === null || row.attempt_hash === null
    ? undefined
    : { hash: row.attempt_hash, height: row.attempt_height };
}
