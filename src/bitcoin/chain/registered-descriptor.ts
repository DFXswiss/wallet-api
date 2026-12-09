import type { BitcoinNetwork } from '../bitcoin-network';
import {
  MultisigDescriptor,
  deriveMultisigAddress,
  isMultisigDescriptor,
  parseMultisigDescriptor,
} from './multisig-descriptor';
import {
  AddressChain,
  DESCRIPTOR_SCRIPT_TYPES,
  WalletDescriptor,
  deriveAddress,
  parseWalletDescriptor,
} from './wallet-descriptor';

/** A row of `btc_wallet_descriptor`, parsed: a single-key account descriptor, or a DFX Ultra 2-of-3 multisig. */
export type RegisteredDescriptor =
  { kind: 'single'; descriptor: WalletDescriptor } | { kind: 'multisig'; descriptor: MultisigDescriptor };

/** What the sync service watches of a derived address. */
export type WatchedScript = { address: string; script: Buffer };

/**
 * Parses a stored descriptor of any kind wallet-api registers: `wpkh` for the passkey wallet, the four script types of
 * an imported seed (M-03 part B), and `wsh(sortedmulti(2,...))` for a DFX Ultra account. Throws like the parsers.
 */
export function parseRegisteredDescriptor(descriptor: string, network: BitcoinNetwork): RegisteredDescriptor {
  return isMultisigDescriptor(descriptor)
    ? { kind: 'multisig', descriptor: parseMultisigDescriptor(descriptor, network) }
    : { kind: 'single', descriptor: parseWalletDescriptor(descriptor, network, DESCRIPTOR_SCRIPT_TYPES) };
}

/** The address and output script of `chain/index` of a registered descriptor. */
export function deriveRegisteredAddress(
  registered: RegisteredDescriptor,
  chain: AddressChain,
  index: number,
): WatchedScript {
  const { address, script } =
    registered.kind === 'multisig'
      ? deriveMultisigAddress(registered.descriptor, chain, index)
      : deriveAddress(registered.descriptor, chain, index);
  return { address, script };
}
