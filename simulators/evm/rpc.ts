import { TRANSFER_TOPIC, addressTopic, encodeWord } from '../../src/evm/evm-abi';
import { Hex, parseAddress, parseData, parseHash, parseQuantity, toQuantity } from '../../src/evm/evm-hex';
import {
  ChainBlock,
  DEPOSIT_TYPE,
  MinedTransaction,
  Movement,
  NodeError,
  OPERATOR_FEE_FIELDS,
  SimulatedChain,
} from './chain';

// The JSON-RPC methods of docs/evm-foundation.md, section 4, as Alchemy answers them.

type Json = Record<string, any>;

const EMPTY: Hex = `0x${'0'.repeat(64)}`;

/** The block of a state read: `latest`, a height, or a hash as `{ blockHash }` (EIP-1898), which has to be on the chain. */
function heightOf(chain: SimulatedChain, tag: any): number {
  if (tag?.blockHash !== undefined) {
    const height = chain.heightOfHash(parseHash(tag.blockHash));
    if (height === undefined) {
      throw new NodeError('header not found');
    }
    return height;
  }
  const height = tag === undefined || tag === 'latest' ? chain.height() : Number(parseQuantity(tag));
  if (height > chain.height()) {
    throw new NodeError('header not found');
  }
  return height;
}

const quantity = (value: number | bigint): Hex => toQuantity(value);

/** The header of a block, as `eth_getBlockByNumber` and the subscription `newHeads` answer it. */
export const headerOf = (chain: SimulatedChain, block: ChainBlock): Json => ({
  number: quantity(block.height),
  hash: block.hash,
  parentHash: block.height === 0 ? EMPTY : block.parentHash,
  timestamp: quantity(block.time),
  baseFeePerGas: quantity(chain.baseFee(block.height)),
});

function logOf(chain: SimulatedChain, transaction: MinedTransaction, movement: Movement): Json {
  return {
    address: movement.contract,
    topics: [TRANSFER_TOPIC, addressTopic(movement.from), addressTopic(movement.to)],
    data: encodeWord(movement.value),
    blockNumber: quantity(transaction.height),
    blockHash: chain.block(transaction.height).hash,
    transactionHash: transaction.hash,
    transactionIndex: '0x0',
    logIndex: quantity(movement.logIndex),
    removed: false,
  };
}

const tokenMovements = (transaction: MinedTransaction) =>
  transaction.movements.filter((movement) => movement.contract !== null);

/** The addresses of a topic filter: one, several, or undefined for any. */
function topicAddresses(topic: unknown): Hex[] | undefined {
  if (topic === null || topic === undefined) {
    return undefined;
  }
  return [topic].flat().map((entry) => parseAddress(`0x${String(entry).slice(-40)}`));
}

function getLogs(chain: SimulatedChain, filter: Json): Json[] {
  const contracts = [filter.address].flat().map(parseAddress);
  const from = topicAddresses(filter.topics?.[1]);
  const to = topicAddresses(filter.topics?.[2]);
  [...(from ?? []), ...(to ?? [])].forEach((address) => chain.seed(address));
  // One block by its hash, which has to be on the chain, or a range of heights.
  const [first, last] =
    filter.blockHash === undefined
      ? [filter.fromBlock, filter.toBlock].map((height) => Number(parseQuantity(height)))
      : [heightOf(chain, filter), heightOf(chain, filter)];
  return chain
    .minedUntil(Math.min(chain.height(), last))
    .filter((transaction) => transaction.height >= first)
    .flatMap((transaction) =>
      tokenMovements(transaction)
        .filter(
          (movement) =>
            contracts.includes(movement.contract) &&
            (!from || from.includes(movement.from)) &&
            (!to || to.includes(movement.to)),
        )
        .map((movement) => logOf(chain, transaction, movement)),
    );
}

function transferEntry(chain: SimulatedChain, transaction: MinedTransaction, movement: Movement): Json {
  const suffix =
    movement.kind === 'erc20' ? `log:${movement.logIndex}` : movement.kind === 'internal' ? 'internal:0' : 'external';
  return {
    blockNum: quantity(transaction.height),
    uniqueId: `${transaction.hash}:${suffix}`,
    hash: transaction.hash,
    from: movement.from,
    to: movement.to,
    // Rounded, as the real index does: a reader has to take the raw value.
    value: Number(movement.value) / 1e18,
    asset: movement.contract === null ? chain.network.nativeSymbol : 'TOKEN',
    category: movement.kind,
    rawContract: { value: quantity(movement.value), address: movement.contract, decimal: null },
    metadata: { blockTimestamp: new Date(chain.block(transaction.height).time * 1000).toISOString() },
  };
}

function getAssetTransfers(chain: SimulatedChain, query: Json): Json {
  const categories = query.category as string[];
  if (categories.includes('internal') && !chain.profile.internalIndexed) {
    throw new NodeError('internal transfers are not supported on this network', -32602);
  }
  const from = query.fromAddress === undefined ? undefined : parseAddress(query.fromAddress);
  const to = query.toAddress === undefined ? undefined : parseAddress(query.toAddress);
  [from, to].forEach((address) => address && chain.seed(address));
  const contracts = query.contractAddresses?.map(parseAddress);
  const first = Number(parseQuantity(query.fromBlock));
  const entries = chain
    .minedUntil(Math.min(chain.height(), Number(parseQuantity(query.toBlock))))
    .filter((transaction) => transaction.height >= first && transaction.success)
    .flatMap((transaction) => {
      // Every transaction is an external transfer, also of nothing: a call of a contract.
      const call: Movement[] = transaction.movements.some((movement) => movement.kind === 'external')
        ? []
        : [{ kind: 'external', contract: null, from: transaction.from, to: transaction.to, value: 0n, logIndex: null }];
      return [...call, ...transaction.movements].map((movement) => ({ transaction, movement }));
    })
    .filter(
      ({ movement }) =>
        categories.includes(movement.kind) &&
        (from === undefined || movement.from === from) &&
        (to === undefined || movement.to === to) &&
        (movement.kind !== 'erc20' || !contracts || contracts.includes(movement.contract)) &&
        (query.excludeZeroValue === false || movement.value > 0n),
    );
  if (query.order === 'desc') {
    entries.reverse();
  }
  const start = query.pageKey === undefined ? 0 : Number(query.pageKey);
  const end = start + Number(parseQuantity(query.maxCount ?? '0x3e8'));
  return {
    transfers: entries
      .slice(start, end)
      .map(({ transaction, movement }) => transferEntry(chain, transaction, movement)),
    ...(end < entries.length ? { pageKey: String(end) } : {}),
  };
}

function getReceipt(chain: SimulatedChain, hash: Hex): Json | null {
  const transaction = chain.receipt(hash);
  if (!transaction) {
    return null;
  }
  return {
    transactionHash: hash,
    blockNumber: quantity(transaction.height),
    blockHash: chain.block(transaction.height).hash,
    from: transaction.from,
    to: transaction.to,
    status: transaction.success ? '0x1' : '0x0',
    type: quantity(transaction.type),
    gasUsed: quantity(transaction.gasUsed),
    effectiveGasPrice: quantity(transaction.gasPrice),
    logs: tokenMovements(transaction).map((movement) => logOf(chain, transaction, movement)),
    ...(chain.network.l1DataFee && transaction.type !== DEPOSIT_TYPE
      ? {
          l1Fee: quantity(transaction.l1Fee),
          operatorFeeScalar: quantity(transaction.source ? OPERATOR_FEE_FIELDS.scalar : 0n),
          operatorFeeConstant: quantity(transaction.source ? OPERATOR_FEE_FIELDS.constant : 0n),
        }
      : {}),
  };
}

/** The hashes of the transactions of a block, in the order of the chain. */
const hashesOf = (chain: SimulatedChain, height: number): Hex[] =>
  chain
    .minedUntil(height)
    .filter((transaction) => transaction.height === height)
    .map(({ hash }) => hash);

function getTransaction(chain: SimulatedChain, hash: Hex): Json | null {
  const mined = chain.mined(hash);
  const transaction = mined ?? chain.pending(hash);
  if (!transaction) {
    return null;
  }
  return {
    hash,
    from: transaction.from,
    to: transaction.to,
    nonce: quantity(transaction.nonce),
    value: quantity(transaction.value),
    type: quantity(transaction.type),
    blockNumber: mined ? quantity(mined.height) : null,
    blockHash: mined ? chain.block(mined.height).hash : null,
    transactionIndex: mined ? quantity(hashesOf(chain, mined.height).indexOf(hash)) : null,
    ...(mined?.authorization ? { authorizationList: [mined.authorization.entry] } : {}),
  };
}

function feeHistory(chain: SimulatedChain, count: number, percentiles: number[]): Json {
  const newest = chain.height();
  const heights = Array.from({ length: count }, (_, index) => newest - count + 1 + index);
  const rewards = heights.map((height) => chain.rewards(height, percentiles));
  return {
    oldestBlock: quantity(heights[0]),
    baseFeePerGas: [...heights, newest + 1].map((height) => quantity(chain.baseFee(height))),
    gasUsedRatio: rewards.map(({ used }) => used),
    reward: rewards.map(({ fees }) => fees.map(quantity)),
  };
}

const callOf = (call: Json) => ({
  from: call.from === undefined ? (`0x${'0'.repeat(40)}` as Hex) : parseAddress(call.from),
  to: parseAddress(call.to),
  value: call.value === undefined ? 0n : parseQuantity(call.value),
  data: parseData(call.data ?? '0x'),
});

const METHODS: Readonly<Record<string, (chain: SimulatedChain, params: any[]) => unknown>> = {
  eth_chainId: (chain) => quantity(chain.network.simulatedChainId),
  eth_getBlockByNumber: (chain, [tag, full]) => {
    const block = chain.block(tag === 'latest' ? chain.height() : Number(parseQuantity(tag)));
    if (block === null) {
      return null;
    }
    const hashes = hashesOf(chain, block.height);
    return {
      ...headerOf(chain, block),
      transactions: full === true ? hashes.map((hash) => getTransaction(chain, hash)) : hashes,
    };
  },
  eth_getBlockTransactionCountByHash: (chain, [hash]) => {
    const height = chain.heightOfHash(parseHash(hash));
    return height === undefined ? null : quantity(hashesOf(chain, height).length);
  },
  eth_feeHistory: (chain, [count, , percentiles]) => feeHistory(chain, Number(parseQuantity(count)), percentiles),
  eth_gasPrice: (chain) => quantity(chain.gasPrice()),
  eth_getTransactionCount: (chain, [address, tag]) => {
    chain.seed(parseAddress(address));
    return quantity(chain.nonce(parseAddress(address), heightOf(chain, tag)));
  },
  eth_call: (chain, [call, tag]) => {
    const { to, data } = callOf(call);
    return chain.call(to, data, heightOf(chain, tag));
  },
  eth_estimateGas: (chain, [call]) => quantity(chain.estimateGas(callOf(call))),
  eth_getLogs: (chain, [filter]) => getLogs(chain, filter),
  alchemy_getAssetTransfers: (chain, [query]) => getAssetTransfers(chain, query),
  eth_sendRawTransaction: (chain, [raw]) => chain.submit(parseData(raw)),
  eth_getTransactionByHash: (chain, [hash]) => getTransaction(chain, hash),
  eth_getTransactionReceipt: (chain, [hash]) => getReceipt(chain, hash),
};

/** Answers one request; an error of the node is thrown as `NodeError`. */
export function answer(chain: SimulatedChain, method: string, params: unknown[]): unknown {
  const handler = Object.hasOwn(METHODS, method) ? METHODS[method] : undefined;
  if (!handler) {
    throw new NodeError(`the method ${method} does not exist/is not available`, -32601);
  }
  chain.advance();
  return handler(chain, params);
}
