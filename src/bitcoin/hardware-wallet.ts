import { hash } from 'node:crypto';
import type { BitcoinNetwork } from './bitcoin-network';
import {
  DESCRIPTOR_SCRIPT_TYPES,
  HARDENED_OFFSET,
  KeyOrigin,
  WalletDescriptor,
  deriveAddress,
  parseWalletDescriptor,
  storedOrigin,
} from './chain/wallet-descriptor';
import type { Bip32Derivation } from './psbt-builder';

/**
 * Hardware wallets (README, "Hardware wallets"): a Ledger, Trezor, or BitBox signs a prepared payment only when the PSBT
 * names, for every input and for the change output, the key's master fingerprint and its full BIP-32 path. This service
 * holds no key: it takes them from the public account descriptor of the wallet (with its origin) and from the derivation
 * stored for each address: by the sync service for a registered descriptor (`btc_watched_address`: `descriptor_id`,
 * `chain`, `derivation_index`), by this service for a bound device account (`account_wallet_address`, with the public
 * key). Pure computation; the caller reads the rows from the database.
 */

/** One address of the account with the descriptor that derives it, as it is stored. */
export type StoredDerivation = {
  address: string;
  descriptorId: string;
  /** The stored account descriptor text (`POST descriptor`, `POST wallets/descriptor`). */
  descriptor: string;
  chain: number;
  index: number;
  /** The stored public key of an address of a bound device account (hex); null or absent: derived again. */
  publicKey?: string | null;
};

/** Whether `script` is the P2WPKH script of the compressed public key. */
function paysTo(script: Uint8Array, publicKey: Uint8Array): boolean {
  const program = hash('ripemd160', hash('sha256', publicKey, 'buffer'), 'buffer');
  return Buffer.concat([Buffer.from([0x00, 0x14]), program]).equals(script);
}

/** The descriptor of a row, or undefined when it is none of this network. */
function parsed(descriptor: string, network: BitcoinNetwork): WalletDescriptor | undefined {
  try {
    return parseWalletDescriptor(descriptor, network, DESCRIPTOR_SCRIPT_TYPES);
  } catch {
    return undefined;
  }
}

/**
 * The BIP-32 derivation of each address of `scripts` (the input addresses and the change address of one payment, each
 * with its P2WPKH script), or undefined when one of them has none a device could use: `rows` holds none for it, the
 * addresses come from more than one descriptor (a device signs for one account), or the key is not the one of the
 * address (a row the sync service is about to correct). A stored public key is checked by its hash, which the script
 * holds; without one the address is derived again from the account key, at about 0.2 ms each: only for registered
 * descriptors, whose payments name at most 50 addresses. A payment of a bound device account may spend from 200.
 */
export function paymentDerivations(
  network: BitcoinNetwork,
  rows: readonly StoredDerivation[],
  scripts: ReadonlyMap<string, Uint8Array>,
): Map<string, Bip32Derivation> | undefined {
  const stored = new Map(rows.map((row) => [row.address, row]));
  const derivations = new Map<string, Bip32Derivation>();
  // All rows are of the descriptor of the first one.
  let first: { id: string; origin: KeyOrigin } | undefined;
  let descriptor: WalletDescriptor | undefined;
  for (const [address, script] of scripts) {
    const row = stored.get(address);
    const origin = row && (first?.origin ?? storedOrigin(row.descriptor));
    if (!row || !origin || (first && row.descriptorId !== first.id)) {
      return undefined;
    }
    first ??= { id: row.descriptorId, origin };
    // The stored index has no CHECK in the database: one outside the non-hardened range derives nothing.
    const { chain, index } = row;
    if ((chain !== 0 && chain !== 1) || !Number.isInteger(index) || index < 0 || index >= HARDENED_OFFSET) {
      return undefined;
    }
    let publicKey: Uint8Array;
    if (row.publicKey) {
      publicKey = Buffer.from(row.publicKey, 'hex');
      if (!paysTo(script, publicKey)) {
        return undefined;
      }
    } else {
      descriptor ??= parsed(row.descriptor, network);
      const derived = descriptor && deriveAddress(descriptor, chain, index);
      if (derived?.address !== address) {
        return undefined;
      }
      publicKey = derived.publicKey;
    }
    derivations.set(address, { publicKey, fingerprint: origin.fingerprint, path: [...origin.path, chain, index] });
  }
  return derivations;
}
