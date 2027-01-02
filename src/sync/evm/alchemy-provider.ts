import {
  ARB_SYS,
  MULTICALL3,
  MulticallCall,
  MulticallResult,
  OP_GAS_PRICE_ORACLE,
  TRANSFER_TOPIC,
  addressTopic,
  decodeAggregate3,
  decodeTransfer,
  decodeUint,
  encodeAggregate3,
  encodeCall,
} from '../../evm/evm-abi';
import { authorityOf } from '../../evm/evm-authorization';
import { keccak256 } from '../../ens/keccak';
import {
  Hex,
  bytesOf,
  hexOf,
  parseAddress,
  parseData,
  parseHash,
  parseQuantity,
  parseSmallQuantity,
  toQuantity,
} from '../../evm/evm-hex';
import type { EvmNetwork, EvmNetworkId } from '../../evm/evm-networks';
import {
  EvmBalances,
  EvmBlock,
  EvmBlockTransactions,
  EvmBroadcastAnswer,
  EvmBlockUnknown,
  EvmCall,
  EvmFeeData,
  EvmHeadListener,
  EvmIndexedTransfer,
  EvmNonceRead,
  EvmProvider,
  EvmProviderUnavailable,
  EvmReceipt,
  EvmTokenTransfer,
  EvmTransactionState,
  EvmTransferEvent,
  IndexedTransferQuery,
  RecentTransferQuery,
} from './evm-provider';
import { EvmMethod, EvmRpcAnswer, EvmRpcClient } from './evm-rpc-client';
import { readRefusal } from './evm-send-refusals';

/** Alchemy's endpoint of each network; the key is sent in a header (https://www.alchemy.com/docs/how-to-use-api-keys-in-http-headers). */
export const ALCHEMY_URLS: Readonly<Record<EvmNetworkId, string>> = {
  Ethereum: 'https://eth-mainnet.g.alchemy.com/v2',
  BinanceSmartChain: 'https://bnb-mainnet.g.alchemy.com/v2',
  Polygon: 'https://polygon-mainnet.g.alchemy.com/v2',
  Arbitrum: 'https://arb-mainnet.g.alchemy.com/v2',
  Optimism: 'https://opt-mainnet.g.alchemy.com/v2',
  Base: 'https://base-mainnet.g.alchemy.com/v2',
};

/** Alchemy has no index of internal transfers on Arbitrum and Optimism. */
const INTERNAL_INDEXED: readonly EvmNetworkId[] = ['Ethereum', 'BinanceSmartChain', 'Polygon', 'Base'];
export const hasInternalIndex = (network: EvmNetworkId): boolean => INTERNAL_INDEXED.includes(network);

/** Calls of one Multicall3 request. */
const CALLS_PER_REQUEST = 500;
/** The longest range of `recentTokenTransfers`. */
export const MAX_RECENT_BLOCKS = 500;
const TRANSFERS_PER_PAGE = 1_000;
/** Authorizations of one block whose signers are recovered; for one beyond it the nonce is what tells. */
export const MAX_AUTHORIZATIONS_PER_BLOCK = 200;
/** Authorizations of one page of `nonceUser` whose signers are recovered, and how many of them without a pause. */
export const AUTHORIZATIONS_PER_PAGE = 1_000;
const RECOVERIES_AT_ONCE = 20;
const FEE_BLOCKS = 20;
const FEE_PERCENTILES = [10, 50, 90];

type Json = Record<string, any>;

const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * State at one block, by its hash (EIP-1898). A height can name another block a request later; a hash cannot, and one
 * that a reorg took off the chain is an error of the node, so no answer.
 */
const atBlock = (blockHash: Hex) => ({ blockHash, requireCanonical: true });

const nullable = <T>(value: unknown, parse: (value: unknown) => T): T | null =>
  value === null || value === undefined ? null : parse(value);

// How the clients of the OP Stack say that they hold no state of an old block anymore, all with the code -32000: op-geth
// with either storage scheme, and op-reth. Whole sentences: a fee that is wrongly taken for unknown stays so.
const STATE_PRUNED_CODE = -32_000;
const STATE_PRUNED =
  /^(?:missing trie node [0-9a-f]{64}\b|(?:required )?historical state (?:[0-9a-f]{64} )?(?:is not available|unavailable|not available in path scheme)|state at block #\d+ is pruned$)/i;

// How they say that the block of a hash is not on their chain (geth, bor, op-geth, nitro, BNB, erigon, reth). A text that
// matches none of them, or that names the state, is an ordinary failure, after which the caller asks for the block
// itself. Code 3 is a revert, whose text the contract chooses.
const BLOCK_UNKNOWN =
  /^(?!.*\bstate\b).*(?:\b(?:header|block)\b.*\bnot found\b|\bnot (?:currently )?canonical\b|\bunknown block\b)/i;
const REVERTED_CODE = 3;

const REVERTED = /revert|out of gas|gas required exceeds|invalid opcode|invalid jump|stack underflow/i;

/** `EvmProvider` over the JSON-RPC of Alchemy for one network. The simulator speaks the same methods. */
export class AlchemyProvider implements EvmProvider {
  constructor(
    private readonly network: EvmNetwork,
    private readonly rpc: EvmRpcClient,
  ) {}

  async chainId(): Promise<bigint> {
    return this.ask('eth_chainId', [], parseQuantity);
  }

  async block(height: 'latest' | number): Promise<EvmBlock | null> {
    const tag = height === 'latest' ? height : toQuantity(height);
    return this.ask('eth_getBlockByNumber', [tag, false], (value) =>
      nullable(value, (block: Json) => parseBlock(height === 'latest' ? block : ofHeight(block, height))),
    );
  }

  async header(height: number): Promise<{ hash: Hex; parentHash: Hex } | null> {
    return this.ask('eth_getBlockByNumber', [toQuantity(height), false], (value) =>
      nullable(value, (block: Json) => {
        const { hash, parentHash } = ofHeight(block, height);
        return { hash: parseHash(hash), parentHash: parseHash(parentHash) };
      }),
    );
  }

  async blockTransactions(height: number): Promise<EvmBlockTransactions | null> {
    return this.ask('eth_getBlockByNumber', [toQuantity(height), true], (value) =>
      nullable(value, (block: Json) => ({
        hash: parseHash(ofHeight(block, height).hash),
        parentHash: parseHash(block.parentHash),
        time: parseBlock(block).time,
        ...this.withAuthorities(block.transactions as Json[]),
      })),
    );
  }

  async ancestor(blockHash: Hex, height: number): Promise<Hex> {
    const [to, signature] =
      this.network.id === 'Arbitrum' ? [ARB_SYS, 'arbBlockHash(uint256)'] : [MULTICALL3, 'getBlockHash(uint256)'];
    const call = { to, data: encodeCall(signature, [height]) };
    return this.askAt('eth_call', [call, atBlock(blockHash)], (value) => {
      const hash = parseHash(value);
      // What the chain does not keep is answered as zero.
      same(BigInt(hash) === 0n, false);
      return hash;
    });
  }

  async nonceUser(height: number, address: Hex, nonce: number, skip = 0): Promise<EvmNonceRead | null> {
    const block = await this.ask('eth_getBlockByNumber', [toQuantity(height), true], (value) =>
      nullable(value, (read: Json) => {
        const blockHash = parseHash(ofHeight(read, height).hash);
        const transactions = read.transactions as Json[];
        const hashes = transactions.map((transaction, at) => hashInBlock(transaction, { height, blockHash, at }));
        same(new Set(hashes).size, hashes.length);
        const sent = transactions.find(
          ({ from, nonce: of }) => parseAddress(from) === address && parseSmallQuantity(of) === nonce,
        );
        return {
          hash: blockHash,
          transactions: hashes,
          sent: sent === undefined ? null : parseHash(sent.hash),
          authorizations: transactions.flatMap(({ hash, authorizationList }) =>
            ((authorizationList ?? []) as Json[])
              .filter((entry) => isOfNonce(entry, nonce))
              .map((entry) => ({ hash: parseHash(hash), entry })),
          ),
        };
      }),
    );
    if (block === null) {
      return null;
    }
    const { hash, transactions, sent, authorizations } = block;
    // The places say that nothing is missing in between, and this count that nothing is missing at the end.
    const count = await this.ask('eth_getBlockTransactionCountByHash', [hash], parseSmallQuantity);
    if (count !== transactions.length) {
      throw this.rpc.unavailable('eth_getBlockByNumber', 'not every transaction of the block');
    }
    if (sent !== null) {
      return { hash, transactions, user: sent, next: null };
    }
    const end = Math.min(skip + AUTHORIZATIONS_PER_PAGE, authorizations.length);
    for (let at = skip; at < end; at += 1) {
      if (parseAuthority(authorizations[at].entry) === address) {
        return { hash, transactions, user: authorizations[at].hash, next: null };
      }
      if ((at - skip + 1) % RECOVERIES_AT_ONCE === 0) {
        // Each recovery takes about a millisecond: everything else in the process goes on in between.
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    return { hash, transactions, user: null, next: end < authorizations.length ? end : null };
  }

  /**
   * Each recovery takes about a millisecond, so a block full of authorizations is read up to a bound, and says that it
   * holds more.
   */
  private withAuthorities(listed: readonly Json[]): Pick<EvmBlockTransactions, 'transactions' | 'hasMoreAuthorities'> {
    let left = MAX_AUTHORIZATIONS_PER_BLOCK;
    let hasMore = false;
    const transactions = listed.map((transaction) => {
      const parsed = {
        hash: parseHash(transaction.hash),
        from: parseAddress(transaction.from),
        to: nullable(transaction.to, parseAddress),
        nonce: parseSmallQuantity(transaction.nonce),
        value: parseQuantity(transaction.value),
      };
      const all = (transaction.authorizationList ?? []) as Json[];
      const read = all.slice(0, left);
      left -= read.length;
      hasMore ||= read.length < all.length;
      const authorities = read.map(parseAuthority).filter((address) => address !== null);
      return authorities.length === 0 ? parsed : { ...parsed, authorities };
    });
    return hasMore ? { transactions, hasMoreAuthorities: true } : { transactions };
  }

  /** `newHeads` exists on all six networks; each event holds the hash (https://www.alchemy.com/docs/reference/newheads). */
  subscribeHeads({ onOpen, onHead, onEnd }: EvmHeadListener): () => void {
    return this.rpc.subscribe('newHeads', parseBlock, { onOpen, onEvent: onHead, onEnd });
  }

  async fees(): Promise<EvmFeeData> {
    if (this.network.transactionType === 'legacy') {
      const price = await this.ask('eth_gasPrice', [], parseQuantity);
      return { baseFee: 0n, slow: price, normal: (price * 110n) / 100n, fast: (price * 125n) / 100n, height: null };
    }
    const params = [toQuantity(FEE_BLOCKS), 'latest', FEE_PERCENTILES];
    return this.ask('eth_feeHistory', params, (value: Json) => {
      // The last base fee is that of the next block. An empty block has no priority fee to learn from.
      const baseFee = parseQuantity(value.baseFeePerGas[value.baseFeePerGas.length - 1]);
      const rows = (value.reward as unknown[][]).filter((_, index) => value.gasUsedRatio[index] > 0);
      const [slow, normal, fast] = FEE_PERCENTILES.map((_, index) => {
        const fees = rows.map((row) => parseQuantity(row[index])).sort(ascending);
        const median = fees.length === 0 ? 0n : fees[fees.length >> 1];
        return median > this.network.minPriorityFee ? median : this.network.minPriorityFee;
      });
      const height = parseSmallQuantity(value.oldestBlock) + value.gasUsedRatio.length - 1;
      return { baseFee, slow, normal, fast, height };
    });
  }

  async balances(addresses: readonly Hex[], tokens: readonly Hex[], blockHash: Hex): Promise<EvmBalances> {
    const calls = addresses.flatMap((address) => [
      { target: MULTICALL3, data: encodeCall('getEthBalance(address)', [address]) },
      ...tokens.map((token) => ({ target: token, data: encodeCall('balanceOf(address)', [address]) })),
    ]);
    const results = await this.multicall(calls, atBlock(blockHash));
    const width = tokens.length + 1;
    return new Map(
      addresses.map((address, index) => {
        const row = results.slice(index * width, (index + 1) * width);
        return [
          address,
          {
            native: this.required(row[0]),
            tokens: new Map(tokens.map((token, at) => [token, valueOf(row[at + 1])])),
          },
        ];
      }),
    );
  }

  async nonce(address: Hex, blockHash: Hex): Promise<number> {
    return this.askAt('eth_getTransactionCount', [address, atBlock(blockHash)], parseSmallQuantity);
  }

  async recentTokenTransfers(query: RecentTransferQuery): Promise<EvmTokenTransfer[]> {
    if (query.toHeight - query.fromHeight >= MAX_RECENT_BLOCKS) {
      throw new Error(`a range of more than ${MAX_RECENT_BLOCKS} blocks is read from the index`);
    }
    if (query.contracts.length === 0 || query.addresses.length === 0) {
      return [];
    }
    const topics = query.addresses.map(addressTopic);
    const found = new Map<string, EvmTokenTransfer>();
    // One query for what left the addresses, one for what they received; a transfer between two of them is in both.
    for (const filter of [
      [TRANSFER_TOPIC, topics],
      [TRANSFER_TOPIC, null, topics],
    ]) {
      const params = [
        {
          address: query.contracts,
          fromBlock: toQuantity(query.fromHeight),
          toBlock: toQuantity(query.toHeight),
          topics: filter,
        },
      ];
      const transfers = await this.ask('eth_getLogs', params, (logs: Json[]) =>
        logs
          .filter((log) => log.removed !== true)
          .flatMap(parseLog)
          .map((transfer) => within(transfer, query)),
      );
      for (const transfer of transfers) {
        if (query.contracts.includes(transfer.contract)) {
          found.set(`${transfer.blockHash}:${transfer.logIndex}`, transfer);
        }
      }
    }
    return [...found.values()];
  }

  async eventAddresses(contracts: readonly Hex[], blockHash: Hex): Promise<Hex[]> {
    return this.askAt('eth_getLogs', [{ address: contracts, blockHash }], (logs: Json[]) => [
      ...new Set(logs.filter((log) => log.removed !== true).flatMap(addressesIn)),
    ]);
  }

  async indexedTransfers(
    query: IndexedTransferQuery,
  ): Promise<{ transfers: EvmIndexedTransfer[]; next: string | null }> {
    if (query.kind === 'token' && query.contracts.length === 0) {
      // Without this list the index answers every token, also those the wallet does not know.
      return { transfers: [], next: null };
    }
    const params = [
      {
        fromBlock: toQuantity(query.fromHeight),
        toBlock: toQuantity(query.toHeight),
        [query.direction === 'in' ? 'toAddress' : 'fromAddress']: query.address,
        order: 'desc',
        withMetadata: true,
        // A transaction without a value still costs its sender a fee.
        excludeZeroValue: query.kind === 'token',
        maxCount: toQuantity(TRANSFERS_PER_PAGE),
        ...(query.kind === 'token'
          ? { category: ['erc20'], contractAddresses: query.contracts }
          : { category: hasInternalIndex(this.network.id) ? ['external', 'internal'] : ['external'] }),
        ...(query.page ? { pageKey: query.page } : {}),
      },
    ];
    return this.ask('alchemy_getAssetTransfers', params, (value: Json) => ({
      transfers: (value.transfers as Json[])
        .map(parseIndexed)
        .filter(
          (transfer) =>
            transfer !== null &&
            (query.kind === 'token' ? query.contracts.includes(transfer.contract) : transfer.contract === null),
        )
        .map((transfer) => within(transfer, query)),
      next: nullable(value.pageKey, String),
    }));
  }

  async transaction(hash: Hex): Promise<EvmTransactionState | null> {
    return this.ask('eth_getTransactionByHash', [hash], (value) =>
      nullable(value, (transaction: Json) => ({
        hash: same(parseHash(transaction.hash), hash),
        from: parseAddress(transaction.from),
        to: nullable(transaction.to, parseAddress),
        nonce: parseSmallQuantity(transaction.nonce),
        value: parseQuantity(transaction.value),
        height: nullable(transaction.blockNumber, parseSmallQuantity),
      })),
    );
  }

  async receipt(hash: Hex): Promise<EvmReceipt | null> {
    const read = await this.ask('eth_getTransactionReceipt', [hash], (value) =>
      nullable(value, (receipt: Json) => {
        const gasUsed = parseQuantity(receipt.gasUsed);
        const place: LogPlace = {
          hash: same(parseHash(receipt.transactionHash), hash),
          height: parseSmallQuantity(receipt.blockNumber),
          blockHash: parseHash(receipt.blockHash),
        };
        return {
          ...place,
          gasUsed,
          gasFee: gasUsed * parseQuantity(receipt.effectiveGasPrice),
          // A deposit from L1 (type 0x7e) pays no L1 data fee, so its receipt has no `l1Fee`.
          l1DataFee: this.network.l1DataFee ? (nullable(receipt.l1Fee, parseQuantity) ?? 0n) : 0n,
          operator: [receipt.operatorFeeScalar, receipt.operatorFeeConstant].some(
            (part) => (nullable(part, parseQuantity) ?? 0n) > 0n,
          ),
          from: parseAddress(receipt.from),
          to: nullable(receipt.to, parseAddress),
          success: parseStatus(receipt.status),
          transfers: (receipt.logs as Json[]).flatMap((log) => parseTransferLog(ofReceipt(log, place))),
        };
      }),
    );
    if (read === null) {
      return null;
    }
    const { gasUsed, gasFee, l1DataFee, operator, ...receipt } = read;
    // The formula of the operator fee has changed between upgrades of the OP Stack, so its own contract computes it.
    const operatorFee = this.network.l1DataFee && operator ? await this.operatorFee(gasUsed, receipt.blockHash) : 0n;
    const l1Fee = l1DataFee + (operatorFee ?? 0n);
    return { ...receipt, fee: gasFee + l1Fee, l1Fee, feeKnown: operatorFee !== null };
  }

  async estimateGas(call: EvmCall): Promise<{ gas: bigint } | { refused: 'reverted' | 'insufficientFunds' }> {
    const answer = await this.rpc.request('eth_estimateGas', [{ ...call, value: toQuantity(call.value) }]);
    if ('result' in answer) {
      return { gas: this.parsed('eth_estimateGas', () => parseQuantity(answer.result)) };
    }
    if (/insufficient funds/i.test(answer.error.message)) {
      return { refused: 'insufficientFunds' };
    }
    if (REVERTED.test(answer.error.message)) {
      return { refused: 'reverted' };
    }
    throw this.rpc.unavailable('eth_estimateGas', `error ${answer.error.code}`);
  }

  async read(contract: Hex, data: Hex, at?: EvmBlock): Promise<{ result: Hex; block: EvmBlock }> {
    const block = at ?? (await this.block('latest'));
    if (block === null) {
      throw this.rpc.unavailable('eth_getBlockByNumber', 'no newest block');
    }
    const result = await this.askAt('eth_call', [{ to: contract, data }, atBlock(block.hash)], parseData);
    return { result, block };
  }

  async l1DataFee(unsignedBytes: number, gas: bigint, blockHash?: Hex): Promise<bigint> {
    if (!this.network.l1DataFee) {
      return 0n;
    }
    const results = await this.multicall(
      [encodeCall('getL1FeeUpperBound(uint256)', [unsignedBytes]), encodeCall('getOperatorFee(uint256)', [gas])].map(
        (data) => ({ target: OP_GAS_PRICE_ORACLE, data }),
      ),
      blockHash === undefined ? 'latest' : atBlock(blockHash),
    );
    return this.required(results[0]) + this.required(results[1]);
  }

  async broadcast(raw: Hex, mayGo = async () => true): Promise<EvmBroadcastAnswer | 'withheld'> {
    const answer = await this.rpc.requestIf('eth_sendRawTransaction', [raw], mayGo);
    if (answer === null) {
      return 'withheld';
    }
    if ('result' in answer) {
      // An answer that names another transaction does not say that the node has this one.
      this.parsed('eth_sendRawTransaction', () => same(parseHash(answer.result), hexOf(keccak256(bytesOf(raw)))));
      return 'accepted';
    }
    // With status 400 something before the node may have answered, which knows nothing of the transaction.
    const meaning = answer.isBadRequest ? null : readRefusal(answer.error);
    if (meaning !== null) {
      return meaning;
    }
    throw this.rpc.unavailable('eth_sendRawTransaction', `error ${answer.error.code}`);
  }

  /** What the operator charged for this gas at this block; null when the node does not hold the state of it anymore. */
  private async operatorFee(gas: bigint, blockHash: Hex): Promise<bigint | null> {
    const data = encodeCall('getOperatorFee(uint256)', [gas]);
    const answer = await this.rpc.request('eth_call', [{ to: OP_GAS_PRICE_ORACLE, data }, atBlock(blockHash)]);
    if ('result' in answer) {
      return this.parsed('eth_call', () => parseQuantity(parseHash(answer.result)));
    }
    if (answer.error.code === STATE_PRUNED_CODE && STATE_PRUNED.test(answer.error.message)) {
      return null;
    }
    throw this.failureAt('eth_call', answer);
  }

  private async multicall(
    calls: readonly MulticallCall[],
    block: 'latest' | ReturnType<typeof atBlock>,
  ): Promise<MulticallResult[]> {
    const results: MulticallResult[] = [];
    for (let at = 0; at < calls.length; at += CALLS_PER_REQUEST) {
      const chunk = calls.slice(at, at + CALLS_PER_REQUEST);
      const params = [{ to: MULTICALL3, data: encodeAggregate3(chunk) }, block];
      results.push(
        ...(await this.askAt('eth_call', params, (value) => {
          const answers = decodeAggregate3(parseData(value));
          if (answers.length !== chunk.length) {
            throw new Error('another number of answers');
          }
          return answers;
        })),
      );
    }
    return results;
  }

  /** A value of Multicall3 or the oracle that has to be there. */
  private required(result: MulticallResult): bigint {
    const value = valueOf(result);
    if (value === null) {
      throw this.rpc.unavailable('eth_call', 'a value is missing');
    }
    return value;
  }

  private async ask<T>(method: EvmMethod, params: readonly unknown[], parse: (value: any) => T): Promise<T> {
    const result = await this.rpc.result(method, params);
    return this.parsed(method, () => parse(result));
  }

  /** As `ask`, for the state at a block: a node without that block is told from every other failure. */
  private async askAt<T>(method: EvmMethod, params: readonly unknown[], parse: (value: any) => T): Promise<T> {
    const answer = await this.rpc.request(method, params);
    if ('error' in answer) {
      throw this.failureAt(method, answer);
    }
    return this.parsed(method, () => parse(answer.result));
  }

  private failureAt(method: EvmMethod, { error }: Extract<EvmRpcAnswer, { error: unknown }>): EvmProviderUnavailable {
    const failure = this.rpc.unavailable(method, `error ${error.code}`);
    return error.code !== REVERTED_CODE && BLOCK_UNKNOWN.test(error.message)
      ? new EvmBlockUnknown(failure.message)
      : failure;
  }

  /** A malformed answer is no answer. */
  private parsed<T>(method: EvmMethod, parse: () => T): T {
    try {
      return parse();
    } catch {
      throw this.rpc.unavailable(method, 'malformed answer');
    }
  }
}

/** The words of a log that can be an address: those of its topics but the first, which names the event, and of its data. */
function addressesIn({ topics, data }: Json): Hex[] {
  const words = [...topics.slice(1).map(parseHash), ...(parseData(data).slice(2).match(/.{64}/g) ?? [])];
  return words
    .flatMap((word: string) => /^(?:0x)?0{24}([0-9a-f]{40})$/.exec(word)?.slice(1) ?? [])
    .map((hex): Hex => `0x${hex}`);
}

const valueOf = (result: MulticallResult): bigint | null => (result.success ? decodeUint(result.data) : null);

/** What an answer names, when it is what was asked for; anything else is a malformed answer. */
function same<T>(named: T, asked: T): T {
  if (named !== asked) {
    throw new Error('the answer names something else');
  }
  return named;
}

/** A block by its height; one of another height would be taken for a deeper one than it is. */
function ofHeight(block: Json, height: number): Json {
  same(parseSmallQuantity(block.number), height);
  return block;
}

/** The hash of the transaction at this place of a block, which has to say itself that it stands there. */
function hashInBlock(
  transaction: Json,
  { height, blockHash, at }: { height: number; blockHash: Hex; at: number },
): Hex {
  same(parseHash(transaction.blockHash), blockHash);
  same(parseSmallQuantity(transaction.blockNumber), height);
  same(parseSmallQuantity(transaction.transactionIndex), at);
  return parseHash(transaction.hash);
}

/** An entry of a range of blocks; one outside of it was not asked for, and can be above the head it is stored with. */
function within<T extends { height: number }>(entry: T, query: { fromHeight: number; toHeight: number }): T {
  same(entry.height >= query.fromHeight && entry.height <= query.toHeight, true);
  return entry;
}

/** The transaction and the block a log belongs to. */
type LogPlace = { hash: Hex; height: number; blockHash: Hex };

/**
 * A log of a receipt, which has to be of the transaction and the block the receipt names, and still be there. One that
 * says something else contradicts its own receipt, so the whole answer proves nothing.
 */
function ofReceipt(log: Json, { hash, height, blockHash }: LogPlace): Json {
  same(log.removed ?? false, false);
  same(parseHash(log.transactionHash), hash);
  same(parseHash(log.blockHash), blockHash);
  same(parseSmallQuantity(log.blockNumber), height);
  return log;
}

/** Only these two exist (EIP-658); another one is no answer about the outcome. */
function parseStatus(value: unknown): boolean {
  const status = parseQuantity(value);
  if (status !== 0n && status !== 1n) {
    throw new Error('not a status');
  }
  return status === 1n;
}

function parseBlock(block: Json): EvmBlock {
  return {
    height: parseSmallQuantity(block.number),
    hash: parseHash(block.hash),
    time: new Date(parseSmallQuantity(block.timestamp) * 1000),
    parentHash: nullable(block.parentHash, parseHash) ?? undefined,
  };
}

/** Whether an authorization names this nonce; a malformed one names none. */
function isOfNonce(entry: Json, nonce: number): boolean {
  try {
    return parseQuantity(entry.nonce) === BigInt(nonce);
  } catch {
    return false;
  }
}

/** Who signed an authorization; null for a malformed one, which must not cost the block. */
function parseAuthority(entry: Json): Hex | null {
  try {
    return authorityOf({
      chainId: parseQuantity(entry.chainId),
      address: parseAddress(entry.address),
      nonce: parseQuantity(entry.nonce),
      yParity: parseQuantity(entry.yParity),
      r: parseQuantity(entry.r),
      s: parseQuantity(entry.s),
    });
  } catch {
    return null;
  }
}

function parseTransferLog(log: Json): EvmTransferEvent[] {
  const event = decodeTransfer(
    parseAddress(log.address),
    (log.topics as unknown[]).map(parseHash),
    parseData(log.data),
  );
  return event === null ? [] : [{ ...event, logIndex: parseSmallQuantity(log.logIndex) }];
}

function parseLog(log: Json): EvmTokenTransfer[] {
  return parseTransferLog(log).map((event) => ({
    ...event,
    hash: parseHash(log.transactionHash),
    height: parseSmallQuantity(log.blockNumber),
    blockHash: parseHash(log.blockHash),
  }));
}

const INDEXED_KINDS: Readonly<Record<string, EvmIndexedTransfer['kind']>> = {
  external: 'native',
  internal: 'internal',
  erc20: 'token',
};

/** An entry of the index; null for another category and for a token entry that names no log, which proves nothing. */
function parseIndexed(entry: Json): EvmIndexedTransfer | null {
  const kind = INDEXED_KINDS[entry.category];
  const id = String(entry.uniqueId);
  const log = /:log:(0x[0-9a-f]+|[0-9]+)$/i.exec(id);
  if (kind === undefined || (kind === 'token' && log === null)) {
    return null;
  }
  return {
    id,
    hash: parseHash(entry.hash),
    kind,
    from: parseAddress(entry.from),
    to: nullable(entry.to, parseAddress),
    contract: kind === 'token' ? parseAddress(entry.rawContract.address) : null,
    // The raw value; `value` beside it is rounded.
    value: parseQuantity(entry.rawContract.value),
    logIndex: kind === 'token' ? Number(log[1]) : null,
    height: parseSmallQuantity(entry.blockNum),
    time: new Date(parseTime(entry.metadata.blockTimestamp)),
  };
}

function parseTime(value: unknown): number {
  const time = Date.parse(String(value));
  if (Number.isNaN(time)) {
    throw new Error('not a time');
  }
  return time;
}
