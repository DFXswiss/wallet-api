import { secp256k1 } from '@noble/curves/secp256k1';
import { Rlp, decodeRlp, decodeTransaction, encodeRlp } from '../../simulators/evm/transaction';
import { Hex, bytesOf, hexOf } from '../../src/evm/evm-hex';
import { EVM_NETWORKS, EvmNetworkId } from '../../src/evm/evm-networks';
import {
  EvmTransactionFields,
  decodeSigned,
  isSameTransaction,
  signingHash,
  unsignedBytes,
} from '../../src/evm/evm-transaction';
import { TestKey, recipientOf } from './support/evm.fixtures';

// The simulator has an encoder and a decoder of its own: what both sides agree on is no mistake of one of them.

const KEY = new TestKey(7);
const TO = recipientOf('aaaaaa');

const fieldsFor = (network: EvmNetworkId, rest: Partial<EvmTransactionFields> = {}): EvmTransactionFields => {
  const isLegacy = EVM_NETWORKS[network].transactionType === 'legacy';
  return {
    type: isLegacy ? 'legacy' : 'eip1559',
    chainId: EVM_NETWORKS[network].simulatedChainId,
    nonce: 3n,
    maxFee: 2_000_000_000n,
    priorityFee: isLegacy ? null : 1_000_000n,
    gasLimit: 62_400n,
    to: TO,
    value: 5n * 10n ** 17n,
    data: '0x',
    ...rest,
  };
};

const signed = (network: EvmNetworkId, fields: EvmTransactionFields): Hex =>
  KEY.sign(network, {
    to: fields.to,
    nonce: Number(fields.nonce),
    gasLimit: fields.gasLimit,
    maxFee: fields.maxFee,
    ...(fields.priorityFee === null ? {} : { priorityFee: fields.priorityFee }),
    value: fields.value,
    data: fields.data,
  });

describe.each(['Base', 'BinanceSmartChain'] as const)('a signed transaction of %s', (network) => {
  it.each([
    ['a payment of the coin', {}],
    ['zeros', { nonce: 0n, value: 0n }],
    ['a call of 68 bytes', { value: 0n, data: `0x${'ab'.repeat(68)}` as Hex }],
    ['a call of 300 bytes', { data: `0x${'00ff'.repeat(150)}` as Hex }],
    ['one byte of data', { data: '0x7f' as Hex }],
  ])('is read as what was signed: %s', (_name, rest) => {
    const fields = fieldsFor(network, rest);
    const raw = signed(network, fields);
    const answer = decodeSigned(raw);
    expect(answer).toEqual({ fields, hash: decodeTransaction(raw).hash, from: KEY.address });
    expect(isSameTransaction(answer.fields, fields)).toBe(true);
  });

  it('differs from the prepared one in every single field', () => {
    const fields = fieldsFor(network);
    const others: Partial<EvmTransactionFields>[] = [
      { chainId: 1n },
      { nonce: 4n },
      { maxFee: 2_000_000_001n },
      { gasLimit: 62_401n },
      { to: recipientOf('bbbbbb') },
      { value: 1n },
      { data: '0x00' },
      ...(fields.priorityFee === null ? [] : [{ priorityFee: 1n }]),
    ];
    for (const other of others) {
      expect(isSameTransaction({ ...fields, ...other }, fields)).toBe(false);
      expect(signingHash({ ...fields, ...other })).not.toBe(signingHash(fields));
    }
    const isLegacy = fields.type === 'legacy';
    const otherType: EvmTransactionFields = isLegacy
      ? { ...fields, type: 'eip1559', priorityFee: fields.maxFee }
      : { ...fields, type: 'legacy', priorityFee: null };
    expect(isSameTransaction(otherType, fields)).toBe(false);
  });

  /** The signed transaction with its list changed; `at` counts from the end: 3 is the recovery, 2 is `r`, 1 is `s`. */
  const changed = (change: (items: Rlp[]) => Rlp[], raw = signed(network, fieldsFor(network))): Hex => {
    const bytes = bytesOf(raw);
    const isLegacy = bytes[0] !== 2;
    const list = encodeRlp(change(decodeRlp(isLegacy ? bytes : bytes.subarray(1)) as Rlp[]));
    return hexOf(isLegacy ? list : Buffer.concat([Buffer.from([2]), list]));
  };
  const replaced = (at: number, item: Rlp) =>
    changed((items) => items.map((old, i) => (i === items.length - at ? item : old)));

  it('names nobody as its signer with a high s, an r that is no number of the curve, or none that recovers', () => {
    const items = decodeRlp(
      bytesOf(signed(network, fieldsFor(network))).subarray(network === 'Base' ? 1 : 0),
    ) as Buffer[];
    const s = BigInt(hexOf(items[items.length - 1]));
    const high = Buffer.from((secp256k1.CURVE.n - s).toString(16).padStart(64, '0'), 'hex');
    expect(decodeSigned(replaced(1, high)).from).toBeNull();
    expect(decodeSigned(replaced(2, Buffer.alloc(32, 0xff))).from).toBeNull();
    expect(decodeSigned(replaced(2, Buffer.alloc(0))).from).toBeNull();
    // Another signature is one of another address.
    expect(decodeSigned(replaced(1, Buffer.from([1]))).from).not.toBe(KEY.address);
  });

  it('is refused in every form but the one', () => {
    const raw = signed(network, fieldsFor(network));
    const nonceAt = network === 'Base' ? 1 : 0;
    const longer = (item: Buffer) => Buffer.concat([Buffer.from([0]), item]);
    const refused: Hex[] = [
      '0x',
      '0x02',
      '0x01',
      '0xc1',
      '0xc101',
      '0xc2c101',
      '0xc181',
      '0xf8',
      `${raw}00`,
      raw.slice(0, -2) as Hex,
      changed((items) => items.slice(0, -1)),
      changed((items) => [...items, Buffer.from([1])]),
      // A nonce with a leading zero is the same number in other bytes.
      changed((items) => items.map((item, at) => (at === nonceAt ? longer(item as Buffer) : item))),
      // No recipient: it would create a contract.
      changed((items) => items.map((item) => ((item as Buffer).length === 20 ? Buffer.alloc(0) : item))),
      // An access list where none belongs, and none where one belongs.
      changed((items) => items.map((item, at) => (at === 8 ? (Array.isArray(item) ? Buffer.alloc(0) : []) : item))),
    ];
    for (const bytes of refused) {
      expect(() => decodeSigned(bytes)).toThrow('not a signed transaction');
    }
  });
});

it('signs the chain id of a legacy transaction too', () => {
  const fields = fieldsFor('BinanceSmartChain');
  const items = decodeRlp(unsignedBytes(fields)) as Buffer[];
  expect(items).toHaveLength(9);
  expect(items.slice(6).map((item) => item.toString('hex'))).toEqual([fields.chainId.toString(16), '', '']);
  expect(decodeSigned(signed('BinanceSmartChain', fields)).fields.chainId).toBe(fields.chainId);
});
