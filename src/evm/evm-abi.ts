import { keccak256 } from '../ens/keccak';
import { Hex, bytesOf, hexOf } from './evm-hex';

// The part of the contract ABI this family needs, in both directions: calls of static arguments, Multicall3, and the
// `Transfer` event. Pure functions; malformed data is an error, never a zero.

/** Multicall3, at the same address on all six networks (https://www.multicall3.com). */
export const MULTICALL3: Hex = '0xca11bde05977b3631167028862be2a173976ca11';
/** Arbitrum's own contract for its blocks: there the `BLOCKHASH` of a contract is that of Ethereum (https://docs.arbitrum.io/build-decentralized-apps/precompiles/reference#arbsys). */
export const ARB_SYS: Hex = '0x0000000000000000000000000000000000000064';
/** The `GasPriceOracle` every OP Stack chain has at this address. */
export const OP_GAS_PRICE_ORACLE: Hex = '0x420000000000000000000000000000000000000f';

export const TRANSFER_TOPIC: Hex = hexOf(keccak256(Buffer.from('Transfer(address,address,uint256)')));

const WORD = 32;
const MAX_UINT = (1n << 256n) - 1n;

/** The first four bytes of the hash of a signature such as `balanceOf(address)`. */
export function selectorOf(signature: string): Hex {
  return hexOf(keccak256(Buffer.from(signature)).subarray(0, 4));
}

function word(value: bigint | number | Hex): Buffer {
  const number = BigInt(value);
  if (number < 0n || number > MAX_UINT) {
    throw new Error('a value does not fit an ABI word');
  }
  return Buffer.from(number.toString(16).padStart(WORD * 2, '0'), 'hex');
}

/** A call whose arguments are all one word: addresses and unsigned integers. */
export function encodeCall(signature: string, args: readonly (bigint | number | Hex)[] = []): Hex {
  return hexOf(Buffer.concat([bytesOf(selectorOf(signature)), ...args.map(word)]));
}

/** Reads ABI data by byte positions; anything outside of it is an error. */
export class AbiReader {
  private readonly data: Buffer;

  constructor(data: Hex | Buffer) {
    this.data = typeof data === 'string' ? bytesOf(data) : data;
  }

  uint(at: number): bigint {
    return BigInt(hexOf(this.slice(at, WORD)));
  }

  /** A word that is a position, a length or a flag. */
  small(at: number): number {
    const value = this.uint(at);
    if (value > BigInt(this.data.length)) {
      throw new Error('ABI data is malformed');
    }
    return Number(value);
  }

  address(at: number): Hex {
    return hexOf(this.slice(at + 12, 20));
  }

  /** `bytes`: a length, then the content. */
  bytes(at: number): Hex {
    return hexOf(this.slice(at + WORD, this.small(at)));
  }

  /** The start of every element of an array of dynamic tuples at `at`. */
  tuples(at: number): number[] {
    const base = at + WORD;
    return Array.from({ length: this.small(at) }, (_, index) => base + this.small(base + index * WORD));
  }

  private slice(at: number, length: number): Buffer {
    if (at + length > this.data.length) {
      throw new Error('ABI data is malformed');
    }
    return this.data.subarray(at, at + length);
  }
}

/** The one unsigned integer a call answered, or null when the answer is none (no contract, no value). */
export function decodeUint(data: Hex): bigint | null {
  return data.length < 2 + WORD * 2 ? null : new AbiReader(data).uint(0);
}

function encodeBytes(data: Hex): Buffer {
  const content = bytesOf(data);
  const padding = (WORD - (content.length % WORD)) % WORD;
  return Buffer.concat([word(content.length), content, Buffer.alloc(padding)]);
}

function encodeTuples(tuples: readonly Buffer[]): Buffer {
  let offset = tuples.length * WORD;
  const offsets = tuples.map((tuple) => {
    const at = word(offset);
    offset += tuple.length;
    return at;
  });
  return Buffer.concat([word(WORD), word(tuples.length), ...offsets, ...tuples]);
}

export type MulticallCall = { target: Hex; data: Hex };
export type MulticallResult = { success: boolean; data: Hex };

const AGGREGATE3 = 'aggregate3((address,bool,bytes)[])';

/** Multicall3 `aggregate3`: every call may fail on its own. */
export function encodeAggregate3(calls: readonly MulticallCall[]): Hex {
  const tuples = calls.map((call) =>
    Buffer.concat([word(call.target), word(1), word(3 * WORD), encodeBytes(call.data)]),
  );
  return hexOf(Buffer.concat([bytesOf(selectorOf(AGGREGATE3)), encodeTuples(tuples)]));
}

/**
 * The answers of an `aggregate3`, in the one encoding the contract writes: each answer follows the one before it, so no
 * two calls share one, and `success` is 0 or 1. Any other encoding is malformed, also one that could be read.
 */
export function decodeAggregate3(data: Hex): MulticallResult[] {
  const reader = new AbiReader(data);
  const tuples = reader.tuples(reader.small(0));
  let next = (2 + tuples.length) * WORD;
  const results = tuples.map((at) => {
    if (at !== next) {
      throw new Error('ABI data is malformed');
    }
    const result = { success: reader.uint(at) !== 0n, data: reader.bytes(at + 2 * WORD) };
    next = at + 2 * WORD + encodeBytes(result.data).length;
    return result;
  });
  if (encodeAggregate3Results(results) !== data) {
    throw new Error('ABI data is malformed');
  }
  return results;
}

/** The calls of an `aggregate3`, as the contract itself reads them (the simulator is one). */
export function decodeAggregate3Calls(data: Hex): MulticallCall[] {
  const reader = new AbiReader(bytesOf(data).subarray(4));
  return reader
    .tuples(reader.small(0))
    .map((at) => ({ target: reader.address(at), data: reader.bytes(at + reader.small(at + 2 * WORD)) }));
}

export function encodeAggregate3Results(results: readonly MulticallResult[]): Hex {
  return hexOf(
    encodeTuples(
      results.map((result) => Buffer.concat([word(result.success ? 1 : 0), word(2 * WORD), encodeBytes(result.data)])),
    ),
  );
}

export const encodeWord = (value: bigint | number | Hex): Hex => hexOf(word(value));

/** An address as an indexed argument of an event. */
export const addressTopic = (address: Hex): Hex => encodeWord(address);

export type TransferEvent = { contract: Hex; from: Hex; to: Hex; value: bigint };

/**
 * The ERC-20 `Transfer` of a log, or null when the log is another event. The transfer of an NFT (ERC-721) has the same
 * first topic, but its id as a fourth one and no data.
 */
export function decodeTransfer(contract: Hex, topics: readonly Hex[], data: Hex): TransferEvent | null {
  if (topics.length !== 3 || topics[0] !== TRANSFER_TOPIC || data.length !== 2 + WORD * 2) {
    return null;
  }
  return {
    contract,
    from: new AbiReader(topics[1]).address(0),
    to: new AbiReader(topics[2]).address(0),
    value: BigInt(data),
  };
}
