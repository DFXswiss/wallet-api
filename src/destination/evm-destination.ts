import { WalletErrors } from '../common/wallet-error';
import type { WalletEnvironment } from '../config/environment';
import { checksumAddress, readEvmAddress } from '../evm/evm-address';
import type { Amount } from '../evm/evm-api.types';
import type { Hex } from '../evm/evm-hex';
import { EVM_NETWORKS, EVM_NETWORK_IDS, EvmNetworkId, evmChainId } from '../evm/evm-networks';
import { Erc681Request, isErc681, parseErc681, parseErc681Number } from './erc681';

/** An address of the EVM networks, or a payment request of ERC-681 (docs/evm-foundation.md, section 10). */
export type EvmDestinationAnswer = {
  kind: 'evmAddress';
  family: 'evm';
  /** The recipient, with the checksum of EIP-55. */
  normalized: Hex;
  /** The networks it can be paid on: every effective one for an address, the one of the request for ERC-681. */
  networks: EvmNetworkId[];
  /** For ERC-681: the network of its chain id, Ethereum without one. */
  network?: EvmNetworkId;
  /** For ERC-681: what is paid, an id of `GET /v1/wallet/assets`. */
  assetId?: string;
  /** For ERC-681 that names an amount: that amount in the smallest unit of the asset. */
  amount?: Amount;
};

export type EvmDestinationContext = {
  /** The effective networks of the family. */
  networks: readonly EvmNetworkId[];
  environment: WalletEnvironment;
  /** The registry id of the token of this contract, or null (`EvmReadStore.tokenOf`). */
  tokenOf(network: EvmNetworkId, contract: Hex): Promise<string | null>;
};

const ADDRESS_FORM = /^0x[0-9a-f]{40}$/i;
/** A name in a request: anything with a dot inside, as ENS names may hold almost every character. */
const NAME_FORM = /^[^\s.]+(?:\.[^\s.]+)+$/;
/** A name on its own is taken for ENS only with the ending of ENS; every other one could be a web address. */
const ENS_NAME = /^[^\s.@:/?]+(?:\.[^\s.@:/?]+)*\.eth$/i;

/** The address in lower case; 400 `DestinationInvalid` for a wrong checksum and for the zero address. */
function addressOf(text: string): Hex {
  // A QR code of capital letters only writes `0X`.
  const address = readEvmAddress(text.replace(/^0X/, '0x'));
  if (address === null) {
    throw WalletErrors.destinationEvmAddressInvalid();
  }
  return address;
}

/** The network of a chain id; on simulated chains the real chain id is read as its network as well. */
function networkOf(chainId: bigint, environment: WalletEnvironment): EvmNetworkId | undefined {
  return EVM_NETWORK_IDS.find(
    (id) => EVM_NETWORKS[id].chainId === chainId || evmChainId(EVM_NETWORKS[id], environment) === chainId,
  );
}

/** The amount of a request; undefined when it names none or zero. */
function amountOf(text: string | undefined): bigint | undefined {
  const amount = text === undefined ? 0n : parseErc681Number(text);
  if (amount === null) {
    throw WalletErrors.destinationNotAPayment();
  }
  return amount === 0n ? undefined : amount;
}

async function requestAnswer(
  request: Erc681Request | null,
  context: EvmDestinationContext,
): Promise<EvmDestinationAnswer> {
  if (request === null || (request.functionName !== undefined && request.functionName !== 'transfer')) {
    throw WalletErrors.destinationNotAPayment();
  }
  const isToken = request.functionName !== undefined;
  // The types of the arguments are a part of the function: with others, more or another order it is another call than the
  // payment of a token. A payment in the native coin calls nothing.
  const [to, tokens, ...others] = request.arguments;
  if (
    others.length > 0 ||
    to?.type !== (isToken ? 'address' : undefined) ||
    tokens?.type !== (isToken ? 'uint256' : undefined)
  ) {
    throw WalletErrors.destinationNotAPayment();
  }
  const recipient = isToken ? to.value : request.target;
  const value = amountOf(request.value);
  // A token payment that sends the native coin to the contract as well is another call than `transfer`.
  if (
    [request.target, recipient].some((text) => !ADDRESS_FORM.test(text) && !NAME_FORM.test(text)) ||
    (isToken && value !== undefined)
  ) {
    throw WalletErrors.destinationNotAPayment();
  }
  const amount = isToken ? amountOf(tokens.value) : value;
  const network = request.chainId === undefined ? 'Ethereum' : networkOf(request.chainId, context.environment);
  if (network === undefined || !context.networks.includes(network)) {
    throw WalletErrors.destinationOtherNetwork();
  }
  if ([request.target, recipient].some((text) => !ADDRESS_FORM.test(text))) {
    throw WalletErrors.destinationNameNotSupported();
  }
  const target = addressOf(request.target);
  const normalized = checksumAddress(addressOf(recipient));
  const coin = `${network}:${EVM_NETWORKS[network].nativeSymbol}`;
  const assetId = isToken ? await context.tokenOf(network, target) : coin;
  if (assetId === null) {
    throw WalletErrors.destinationAssetNotListed();
  }
  return {
    kind: 'evmAddress',
    family: 'evm',
    normalized,
    networks: [network],
    network,
    assetId,
    ...(amount === undefined ? {} : { amount: amount.toString() }),
  };
}

/**
 * What the text is for the family `evm`, which is on: an address, a payment request of ERC-681, or a refusal of either.
 * Null for any other text, which the classifiers of the other families read.
 */
export async function evmDestination(
  text: string,
  context: EvmDestinationContext,
): Promise<EvmDestinationAnswer | null> {
  if (isErc681(text)) {
    return requestAnswer(parseErc681(text), context);
  }
  if (ENS_NAME.test(text)) {
    throw WalletErrors.destinationNameNotSupported();
  }
  if (!ADDRESS_FORM.test(text)) {
    return null;
  }
  const normalized = checksumAddress(addressOf(text));
  if (context.networks.length === 0) {
    throw WalletErrors.destinationUnsupported();
  }
  return { kind: 'evmAddress', family: 'evm', normalized, networks: [...context.networks] };
}
