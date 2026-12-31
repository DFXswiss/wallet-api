/** Lower-case hex with `0x`, as every address, hash and piece of data is kept (docs/evm-foundation.md, section 4). */
export type Hex = `0x${string}`;

const DATA = /^0x(?:[0-9a-f]{2})*$/;
const QUANTITY = /^0x[0-9a-f]{1,64}$/;

function fixed(value: unknown, bytes: number, what: string): Hex {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (text.length !== 2 + bytes * 2 || !DATA.test(text)) {
    throw new Error(`not ${what}`);
  }
  return text as Hex;
}

/** An address of 20 bytes in lower case; a checksum is not checked here. */
export const parseAddress = (value: unknown): Hex => fixed(value, 20, 'an address');

/** A hash or any other word of 32 bytes. */
export const parseHash = (value: unknown): Hex => fixed(value, 32, 'a hash');

/** Data of any whole number of bytes, `0x` included. */
export function parseData(value: unknown): Hex {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (!DATA.test(text)) {
    throw new Error('not hex data');
  }
  return text as Hex;
}

/** A number of JSON-RPC: hex with `0x`. Leading zeros are accepted, as some providers write them. */
export function parseQuantity(value: unknown): bigint {
  const text = typeof value === 'string' ? value.toLowerCase() : '';
  if (!QUANTITY.test(text)) {
    throw new Error('not a hex quantity');
  }
  return BigInt(text);
}

/** A quantity that has to be a safe integer: a height, a nonce, a time. */
export function parseSmallQuantity(value: unknown): number {
  const number = Number(parseQuantity(value));
  if (!Number.isSafeInteger(number)) {
    throw new Error('a quantity is too large');
  }
  return number;
}

export const toQuantity = (value: bigint | number): Hex => `0x${value.toString(16)}`;

export const hexOf = (bytes: Uint8Array): Hex => `0x${Buffer.from(bytes).toString('hex')}`;

export const bytesOf = (hex: Hex): Buffer => Buffer.from(hex.slice(2), 'hex');
