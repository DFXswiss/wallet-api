import type { BitcoinNetwork } from './bitcoin-network';
import {
  DESCRIPTOR_SCRIPT_TYPES,
  HARDENED_OFFSET,
  WalletDescriptor,
  deriveAddress,
  parseWalletDescriptor,
} from './chain/wallet-descriptor';
import type { Bip32Derivation } from './psbt-builder';

/**
 * Hardware wallets (README, "Hardware wallets"): a Ledger, Trezor, or BitBox signs a prepared payment only when the PSBT
 * names, for every input and for the change output, the key's master fingerprint and its full BIP-32 path. This service
 * holds no key: it takes them from the public account descriptor the wallet registered (`POST descriptor`, with its
 * origin) and from the derivation the sync service stored for each address (`btc_watched_address`: `descriptor_id`,
 * `chain`, `derivation_index`). Pure computation; the caller reads the rows from the database.
 */

/** One address of the account with the descriptor that derives it, as the sync service stored it. */
export type StoredDerivation = {
  address: string;
  descriptorId: string;
  /** The stored account descriptor text (`POST descriptor`). */
  descriptor: string;
  chain: number;
  index: number;
};

/**
 * The BIP-32 derivation of each of `addresses` (the input addresses and the change address of one payment), or
 * undefined when one of them has none a device could use: it is no address the sync service derived from a registered
 * descriptor of the account (`rows` holds only those), the addresses come from more than one descriptor (a device signs
 * for one account), or the stored descriptor does not derive the address at its stored `chain` and index (a row the
 * sync service is about to correct). Each derivation is checked by deriving the address again from the public account
 * key: a wrong row never reaches a device.
 */
export function paymentDerivations(
  network: BitcoinNetwork,
  rows: readonly StoredDerivation[],
  addresses: readonly string[],
): Map<string, Bip32Derivation> | undefined {
  const stored = new Map(rows.map((row) => [row.address, row]));
  const derivations = new Map<string, Bip32Derivation>();
  let descriptorId: string | undefined;
  let descriptor: WalletDescriptor | undefined;
  for (const address of new Set(addresses)) {
    const row = stored.get(address);
    if (!row || (descriptorId !== undefined && row.descriptorId !== descriptorId)) {
      return undefined;
    }
    if (descriptor === undefined) {
      try {
        descriptor = parseWalletDescriptor(row.descriptor, network, DESCRIPTOR_SCRIPT_TYPES);
      } catch {
        return undefined;
      }
      descriptorId = row.descriptorId;
    }
    // The stored index has no CHECK in the database: one outside the non-hardened range derives nothing.
    const { chain, index } = row;
    if ((chain !== 0 && chain !== 1) || !Number.isInteger(index) || index < 0 || index >= HARDENED_OFFSET) {
      return undefined;
    }
    const derived = deriveAddress(descriptor, chain, index);
    if (derived.address !== address) {
      return undefined;
    }
    derivations.set(address, {
      publicKey: derived.publicKey,
      fingerprint: descriptor.origin.fingerprint,
      path: [...descriptor.origin.path, chain, index],
    });
  }
  return derivations;
}
