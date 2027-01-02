import { readEvmAddress } from '../evm/evm-address';
import type { Hex } from '../evm/evm-hex';

/**
 * What the provider of an OpenCryptoPay link names for a payment on an EVM network (README.md, "OpenCryptoPay"): the
 * coin of the network to an address, or a token of a contract to an address. Amounts are in the smallest unit of the
 * asset, decimal.
 */
export type EvmPaymentUri =
  | { kind: 'coin'; recipient: Hex; chainId: bigint; amount: string }
  | { kind: 'token'; contract: Hex; recipient: Hex; chainId: bigint; amount: string };

const ADDRESS = '0x[0-9a-fA-F]{40}';
/** A chain id or an amount: decimal, above zero, without a leading zero, a sign, a fraction or an exponent. */
const CHAIN_ID = '[1-9][0-9]{0,18}';
const AMOUNT = '[1-9][0-9]{0,77}';
const COIN = new RegExp(`^ethereum:(${ADDRESS})@(${CHAIN_ID})\\?value=(${AMOUNT})$`);
const TOKEN = new RegExp(`^ethereum:(${ADDRESS})@(${CHAIN_ID})/transfer\\?address=(${ADDRESS})&uint256=(${AMOUNT})$`);
const MAX_UINT256 = (1n << 256n) - 1n;

/**
 * Reads exactly the two forms the provider writes, and nothing else of EIP-681:
 *
 * - `ethereum:<address>@<chain id>?value=<wei>` for the coin of the network,
 * - `ethereum:<contract>@<chain id>/transfer?address=<address>&uint256=<units>` for a token.
 *
 * Undefined for everything else: another scheme or prefix, a missing or repeated part, a parameter it does not know
 * (`gas`, `gasPrice`, a second `value`), another order of the parameters, an amount of zero, with a sign, a fraction, an
 * exponent or above 2^256 - 1, an address that is none (a wrong EIP-55 checksum, the zero address), a name in place of
 * an address, and a token paid to its own contract. Nothing is guessed: what is not read is not paid.
 */
export function parseEvmPaymentUri(text: string): EvmPaymentUri | undefined {
  const coin = COIN.exec(text);
  if (coin) {
    const recipient = readEvmAddress(coin[1]);
    return recipient === null || !isUint256(coin[3])
      ? undefined
      : { kind: 'coin', recipient, chainId: BigInt(coin[2]), amount: coin[3] };
  }
  const token = TOKEN.exec(text);
  if (!token) {
    return undefined;
  }
  const contract = readEvmAddress(token[1]);
  const recipient = readEvmAddress(token[3]);
  if (contract === null || recipient === null || recipient === contract || !isUint256(token[4])) {
    return undefined;
  }
  return { kind: 'token', contract, recipient, chainId: BigInt(token[2]), amount: token[4] };
}

function isUint256(amount: string): boolean {
  return BigInt(amount) <= MAX_UINT256;
}
