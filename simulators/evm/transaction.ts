import { secp256k1 } from '@noble/curves/secp256k1';
import { keccak256 } from '../../src/ens/keccak';
import { Hex, bytesOf, hexOf } from '../../src/evm/evm-hex';

// Signed transactions of type 0 (legacy, EIP-155) and type 2 (EIP-1559): decoded as a node does, with the sender
// recovered from the signature.

export type Rlp = Buffer | Rlp[];

const lengthPrefix = (length: number, short: number): Buffer => {
  if (length < 56) {
    return Buffer.from([short + length]);
  }
  const hex = length.toString(16);
  const bytes = Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
  return Buffer.concat([Buffer.from([short + 55 + bytes.length]), bytes]);
};

export function encodeRlp(value: Rlp): Buffer {
  if (Array.isArray(value)) {
    const content = Buffer.concat(value.map(encodeRlp));
    return Buffer.concat([lengthPrefix(content.length, 0xc0), content]);
  }
  return value.length === 1 && value[0] < 0x80 ? value : Buffer.concat([lengthPrefix(value.length, 0x80), value]);
}

function readItem(data: Buffer, at: number): { value: Rlp; end: number } {
  const first = data[at];
  if (first === undefined) {
    throw new Error('rlp: input too short');
  }
  if (first < 0x80) {
    return { value: data.subarray(at, at + 1), end: at + 1 };
  }
  const list = first >= 0xc0;
  const code = first - (list ? 0xc0 : 0x80);
  const sizeBytes = code > 55 ? code - 55 : 0;
  const length = sizeBytes > 0 ? Number(`0x${data.toString('hex', at + 1, at + 1 + sizeBytes) || '0'}`) : code;
  const start = at + 1 + sizeBytes;
  const end = start + length;
  if (end > data.length) {
    throw new Error('rlp: value larger than input');
  }
  if (!list) {
    return { value: data.subarray(start, end), end };
  }
  const items: Rlp[] = [];
  for (let next = start; next < end; ) {
    const item = readItem(data, next);
    items.push(item.value);
    next = item.end;
  }
  return { value: items, end };
}

export function decodeRlp(data: Buffer): Rlp {
  const { value, end } = readItem(data, 0);
  if (end !== data.length) {
    throw new Error('rlp: input has trailing bytes');
  }
  return value;
}

export type DecodedTransaction = {
  hash: Hex;
  type: 0 | 2;
  chainId: bigint;
  from: Hex;
  to: Hex;
  nonce: number;
  gasLimit: bigint;
  /** On type 0 both are the gas price. */
  maxFee: bigint;
  priorityFee: bigint;
  value: bigint;
  data: Hex;
  size: number;
};

const number = (value: Rlp): bigint => {
  if (!Buffer.isBuffer(value) || value[0] === 0) {
    throw new Error('rlp: not a canonical number');
  }
  return value.length === 0 ? 0n : BigInt(hexOf(value));
};

const numberBytes = (value: bigint): Buffer => {
  const hex = value === 0n ? '' : value.toString(16);
  return Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex');
};

function sender(digest: Buffer, yParity: bigint, r: bigint, s: bigint): Hex {
  let signature: InstanceType<typeof secp256k1.Signature>;
  try {
    signature = new secp256k1.Signature(r, s).addRecoveryBit(Number(yParity));
    if (yParity > 1n || signature.hasHighS()) {
      throw new Error('not canonical');
    }
    return addressOf(signature.recoverPublicKey(digest).toRawBytes(false));
  } catch {
    throw new Error('invalid sender');
  }
}

/** The address of an uncompressed public key. */
export const addressOf = (publicKey: Uint8Array): Hex => hexOf(keccak256(publicKey.subarray(1)).subarray(12));

export function decodeTransaction(raw: Hex): DecodedTransaction {
  const bytes = bytesOf(raw);
  const typed = bytes[0] === 2;
  if (!typed && !(bytes[0] >= 0xc0)) {
    throw new Error('transaction type not supported');
  }
  const fields = decodeRlp(typed ? bytes.subarray(1) : bytes) as Buffer[];
  if (fields.length !== (typed ? 12 : 9)) {
    throw new Error('rlp: wrong number of fields');
  }
  const common = { hash: hexOf(keccak256(bytes)), size: bytes.length };
  const target = (to: Buffer): Hex => {
    if (to.length !== 20) {
      throw new Error('rlp: the simulator creates no contract');
    }
    return hexOf(to);
  };
  if (typed) {
    const digest = keccak256(Buffer.concat([Buffer.from([2]), encodeRlp(fields.slice(0, 9))]));
    return {
      ...common,
      type: 2,
      chainId: number(fields[0]),
      nonce: Number(number(fields[1])),
      priorityFee: number(fields[2]),
      maxFee: number(fields[3]),
      gasLimit: number(fields[4]),
      to: target(fields[5]),
      value: number(fields[6]),
      data: hexOf(fields[7]),
      from: sender(digest, number(fields[9]), number(fields[10]), number(fields[11])),
    };
  }
  const v = number(fields[6]);
  if (v < 35n) {
    throw new Error('only replay-protected (EIP-155) transactions allowed over RPC');
  }
  const chainId = (v - 35n) / 2n;
  const digest = keccak256(
    encodeRlp([...fields.slice(0, 6), numberBytes(chainId), Buffer.alloc(0), Buffer.alloc(0)]),
  );
  const gasPrice = number(fields[1]);
  return {
    ...common,
    type: 0,
    chainId,
    nonce: Number(number(fields[0])),
    priorityFee: gasPrice,
    maxFee: gasPrice,
    gasLimit: number(fields[2]),
    to: target(fields[3]),
    value: number(fields[4]),
    data: hexOf(fields[5]),
    from: sender(digest, (v - 35n) % 2n, number(fields[7]), number(fields[8])),
  };
}

export type UnsignedTransaction = Pick<
  DecodedTransaction,
  'type' | 'chainId' | 'to' | 'nonce' | 'gasLimit' | 'maxFee' | 'priorityFee' | 'value' | 'data'
>;

/** Signs a transaction as the device does: for the tests, which send through the simulator. */
export function signTransaction(transaction: UnsignedTransaction, privateKey: Uint8Array): Hex {
  const { type, chainId, to, nonce, gasLimit, maxFee, priorityFee, value, data } = transaction;
  const call = [numberBytes(gasLimit), bytesOf(to), numberBytes(value), bytesOf(data)];
  if (type === 2) {
    const fields: Rlp[] = [
      ...[chainId, BigInt(nonce), priorityFee, maxFee].map(numberBytes),
      ...call,
      [],
    ];
    const encode = (list: Rlp[]) => Buffer.concat([Buffer.from([2]), encodeRlp(list)]);
    const signature = secp256k1.sign(keccak256(encode(fields)), privateKey);
    return hexOf(
      encode([...fields, ...[BigInt(signature.recovery), signature.r, signature.s].map(numberBytes)]),
    );
  }
  const fields = [numberBytes(BigInt(nonce)), numberBytes(maxFee), ...call];
  const digest = keccak256(encodeRlp([...fields, numberBytes(chainId), Buffer.alloc(0), Buffer.alloc(0)]));
  const signature = secp256k1.sign(digest, privateKey);
  const v = chainId * 2n + 35n + BigInt(signature.recovery);
  return hexOf(encodeRlp([...fields, ...[v, signature.r, signature.s].map(numberBytes)]));
}
