import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { hash } from 'node:crypto';
import type { BitcoinNetwork } from '../bitcoin-network';
import type { Bip32Derivation } from '../psbt-builder';
import { AddressChain, descriptorChecksum, keyIdOf } from './wallet-descriptor';

/** The DFX Ultra account: a 2-of-3 multisig of three BIP-48 keys (P2WSH, script type 2). */
export const MULTISIG_THRESHOLD = 2;
export const MULTISIG_KEY_COUNT = 3;

/** The BIP-48 purpose and the script type of native segwit multisig (P2WSH). */
export const BIP48_PURPOSE = 48;
export const BIP48_SCRIPT_TYPE_P2WSH = 2;

/** Hardened indexes are below 2^31. */
const MAX_HARDENED_INDEX = 0x7fffffff;

/** The offset of a hardened derivation step. */
const HARDENED = 0x80000000;

const OP_2 = 0x52;
const OP_3 = 0x53;
const OP_CHECKMULTISIG = 0xae;

/** The depth of a BIP-48 account key: m / 48h / coin h / account h / script type h. */
export const BIP48_KEY_DEPTH = 4;

/** Version bytes of extended public keys: `xpub` on mainnet, `tpub` on testnet and regtest. */
const VERSIONS = {
  main: { private: 0x0488ade4, public: 0x0488b21e },
  test: { private: 0x04358394, public: 0x043587cf },
};

/** One key of the descriptor with its origin. */
export type MultisigKey = {
  /** The master key fingerprint of the origin, 8 hex characters in lower case. */
  fingerprint: string;
  /** The account number of the origin path (hardened). */
  account: number;
  /** The origin path in BIP-32 notation, for example `m/48'/0'/0'/2'`. */
  path: string;
  /** The account key at depth 4, `xpub` or `tpub`. */
  key: HDKey;
  /** The Base58 text of the account key. */
  extended: string;
};

/** A parsed `wsh(sortedmulti(2, K1, K2, K3))` descriptor; the keys in the order of the descriptor. */
export type MultisigDescriptor = {
  network: BitcoinNetwork;
  threshold: number;
  keys: MultisigKey[];
};

/** Two keys of a descriptor name one master fingerprint: no device could tell which of them is its own. */
export class RepeatedFingerprintError extends Error {}

/**
 * One key expression: groups 1 fingerprint, 2 purpose, 3 coin type, 4 account, 5 script type, 6 extended key, 7 the
 * chains: both (`<0;1>`), or the one a coordinator exports, receive (`0`) or change (`1`).
 */
const KEY_PATTERN =
  /^\[([0-9a-fA-F]{8})\/([0-9]+)['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\]([1-9A-HJ-NP-Za-km-z]{100,120})\/(<0;1>|0|1)\/\*$/;

/** The descriptor body: group 1 the threshold, group 2 the key expressions. */
const BODY_PATTERN = /^wsh\(sortedmulti\(([0-9]+),([^()]+)\)\)$/;

/** True for a descriptor text whose outer function is the multisig of this module (`wsh(`). */
export function isMultisigDescriptor(descriptor: string): boolean {
  return descriptor.trim().startsWith('wsh(');
}

function parseKey(expression: string, mainnet: boolean): MultisigKey & { chains: string } {
  const match = KEY_PATTERN.exec(expression);
  if (!match) {
    throw new Error('descriptor key is not [fingerprint/48h/coin h/account h/2h]KEY/<0;1>/*');
  }
  const [, fingerprint, purpose, coin, account, scriptType, extended, chains] = match;
  if (
    Number(purpose) !== BIP48_PURPOSE ||
    Number(scriptType) !== BIP48_SCRIPT_TYPE_P2WSH ||
    Number(coin) !== (mainnet ? 0 : 1) ||
    Number(account) > MAX_HARDENED_INDEX
  ) {
    throw new Error('descriptor key path is not the BIP-48 P2WSH account path of this network');
  }
  let key: HDKey;
  try {
    key = HDKey.fromExtendedKey(extended, mainnet ? VERSIONS.main : VERSIONS.test);
  } catch {
    throw new Error('descriptor key is not an extended public key of this network');
  }
  if (key.privateKey) {
    throw new Error('descriptor holds a private key');
  }
  if (key.depth !== BIP48_KEY_DEPTH) {
    throw new Error('descriptor key is not at the depth of a BIP-48 account key');
  }
  // The key itself must be the script type 2h child its origin names: a 1h (P2SH-P2WSH) key under a 2h origin would
  // derive the same addresses here but be signed by a device for another script type.
  if (key.index !== HARDENED + BIP48_SCRIPT_TYPE_P2WSH) {
    throw new Error('descriptor key is not the BIP-48 P2WSH (2h) account key');
  }
  return {
    fingerprint: fingerprint.toLowerCase(),
    account: Number(account),
    path: `m/${BIP48_PURPOSE}'/${Number(coin)}'/${Number(account)}'/${BIP48_SCRIPT_TYPE_P2WSH}'`,
    key,
    extended,
    chains,
  };
}

/** The identity of one account key: chain code and public key, hex (130 characters). */
export function multisigKeyIdentity(key: MultisigKey): string {
  return Buffer.concat([key.key.chainCode as Uint8Array, key.key.publicKey as Uint8Array]).toString('hex');
}

/**
 * Parses the public descriptor of a 2-of-3 key set, `wsh(sortedmulti(2,K1,K2,K3))` with each key
 * `[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*`, and an optional `#checksum` (BIP-380, checked when present, over
 * the text as it was written). Also in the ways other coordinators write it: `/0/*` or `/1/*` (one of them for all three
 * keys) for `<0;1>`, hardened steps as `h`, `H` or `'`, fingerprints in either case, the keys in any order, and any white
 * space. Exactly three keys and threshold 2; each origin is the BIP-48 P2WSH account path of the network (coin type 0 on
 * mainnet, 1 on the test networks) and each key is at its depth (4). Only public keys: a private key is refused, and so
 * is a key given twice. With `distinctFingerprints`, two keys with one master fingerprint are a
 * {@link RepeatedFingerprintError}.
 */
export function parseMultisigDescriptor(
  descriptor: string,
  network: BitcoinNetwork,
  options: { distinctFingerprints?: boolean } = {},
): MultisigDescriptor {
  const [body, checksum, ...rest] = descriptor.replace(/\s+/g, '').split('#');
  if (rest.length > 0 || (checksum !== undefined && descriptorChecksum(body) !== checksum)) {
    throw new Error('descriptor checksum does not match');
  }
  const match = BODY_PATTERN.exec(body);
  if (!match) {
    throw new Error('descriptor is not wsh(sortedmulti(2,KEY,KEY,KEY))');
  }
  const [, threshold, expressions] = match;
  const parts = expressions.split(',');
  if (Number(threshold) !== MULTISIG_THRESHOLD || parts.length !== MULTISIG_KEY_COUNT) {
    throw new Error('descriptor is not a 2-of-3 multisig');
  }
  const mainnet = network.params.bech32 === 'bc';
  const parsed = parts.map((part) => parseKey(part, mainnet));
  if (new Set(parsed.map((key) => key.chains)).size !== 1) {
    throw new Error('descriptor keys do not name the same chains');
  }
  const keys = parsed.map(({ chains: _chains, ...key }): MultisigKey => key);
  if (options.distinctFingerprints === true && new Set(keys.map((key) => key.fingerprint)).size !== keys.length) {
    throw new RepeatedFingerprintError('descriptor names a master fingerprint twice');
  }
  if (new Set(keys.map(multisigKeyIdentity)).size !== keys.length) {
    throw new Error('descriptor holds a key twice');
  }
  return { network, threshold: MULTISIG_THRESHOLD, keys };
}

/** The text of these keys: hardened steps written `h`, fingerprints in lower case, both chains, with its checksum. */
function descriptorText(keys: readonly MultisigKey[]): string {
  const named = keys.map(
    ({ fingerprint, path, extended }) => `[${fingerprint}${path.slice(1).replace(/'/g, 'h')}]${extended}/<0;1>/*`,
  );
  const body = `wsh(sortedmulti(${MULTISIG_THRESHOLD},${named.join(',')}))`;
  return `${body}#${descriptorChecksum(body)}`;
}

/** The stored form of a descriptor: its one spelling, with the keys in the order the registration gave them. */
export function normalizedMultisigDescriptor(descriptor: MultisigDescriptor): string {
  return descriptorText(descriptor.keys);
}

/**
 * The one form of a key set whatever the text it was given in: the keys in ascending order of the Base58 text of their
 * extended keys, by code units. Its checksum names the key set in every key proof, on the devices and in the app
 * (`MultisigWallet.descriptor` of DFXswiss/packages).
 */
export function canonicalMultisigDescriptor(descriptor: MultisigDescriptor): string {
  return descriptorText([...descriptor.keys].sort((a, b) => (a.extended < b.extended ? -1 : 1)));
}

/** The keys in the order of their identities, the same in every spelling and order of the descriptor. */
function keysByIdentity(descriptor: MultisigDescriptor): MultisigKey[] {
  return [...descriptor.keys].sort((a, b) => (multisigKeyIdentity(a) < multisigKeyIdentity(b) ? -1 : 1));
}

/**
 * The identity of the key set, whatever the order of the keys or the spelling of their origins: `wsh:` and the
 * identities of the three account keys ({@link multisigKeyIdentity}), sorted, concatenated (394 characters).
 */
export function multisigAccountKey(descriptor: MultisigDescriptor): string {
  return `wsh:${keysByIdentity(descriptor).map(multisigKeyIdentity).join('')}`;
}

/** The id of the key set ({@link multisigAccountKey}) on its addresses and coins, as `accountKeyId` of a single key. */
export function multisigKeyId(descriptor: MultisigDescriptor): string {
  return keyIdOf(multisigAccountKey(descriptor));
}

export type DerivedMultisigAddress = {
  chain: AddressChain;
  index: number;
  address: string;
  /** The P2WSH output script. */
  script: Buffer;
  /** `OP_2 <key> <key> <key> OP_3 OP_CHECKMULTISIG` with the keys sorted (BIP-67). */
  witnessScript: Buffer;
  /** The three keys in the order of the witness script. */
  derivations: Bip32Derivation[];
  /** Their compressed public keys (hex) in the order of the keys' identities, as they are stored. */
  publicKeys: readonly string[];
};

/** The BIP-32 derivation of the key `entry` at `chain/index`, whose compressed public key is `publicKey`. */
function derivationOf(
  descriptor: MultisigDescriptor,
  entry: MultisigKey,
  chain: AddressChain,
  index: number,
  publicKey: Uint8Array,
): Bip32Derivation {
  const coin = descriptor.network.params.bech32 === 'bc' ? 0 : 1;
  return {
    publicKey,
    fingerprint: parseInt(entry.fingerprint, 16),
    path: [
      HARDENED + BIP48_PURPOSE,
      HARDENED + coin,
      HARDENED + entry.account,
      HARDENED + BIP48_SCRIPT_TYPE_P2WSH,
      chain,
      index,
    ],
  };
}

const byPublicKey = (a: Bip32Derivation, b: Bip32Derivation) =>
  Buffer.compare(Buffer.from(a.publicKey), Buffer.from(b.publicKey));

/**
 * The compressed public keys (hex) of `chain/index`, in the order of the keys' identities: stored with the address
 * (`btc_watched_address.multisig_keys`), so a payment derives none ({@link storedMultisigAddress}).
 */
function multisigPublicKeys(descriptor: MultisigDescriptor, chain: AddressChain, index: number): string[] {
  return keysByIdentity(descriptor).map((entry) =>
    Buffer.from(entry.key.deriveChild(chain).deriveChild(index).publicKey as Uint8Array).toString('hex'),
  );
}

/**
 * The P2WSH address of `chain/index`: the three child keys `KEY/chain/index`, sorted (BIP-67, `sortedmulti`), in a
 * 2-of-3 `CHECKMULTISIG` witness script.
 */
export function deriveMultisigAddress(
  descriptor: MultisigDescriptor,
  chain: AddressChain,
  index: number,
): DerivedMultisigAddress {
  const publicKeys = multisigPublicKeys(descriptor, chain, index);
  const { script, witnessScript, derivations } = multisigScripts(descriptor, chain, index, publicKeys);
  const multisig = btc.p2ms(
    descriptor.threshold,
    derivations.map((derivation) => derivation.publicKey),
  );
  const payment = btc.p2wsh(multisig, descriptor.network.params);
  return { chain, index, address: payment.address as string, script, witnessScript, derivations, publicKeys };
}

/** The scripts of three public keys in the order of the keys' identities, without any elliptic-curve work. */
function multisigScripts(
  descriptor: MultisigDescriptor,
  chain: AddressChain,
  index: number,
  publicKeys: readonly string[],
): Pick<DerivedMultisigAddress, 'script' | 'witnessScript' | 'derivations'> {
  const derivations = keysByIdentity(descriptor)
    .map((entry, position) =>
      derivationOf(descriptor, entry, chain, index, new Uint8Array(Buffer.from(publicKeys[position], 'hex'))),
    )
    .sort(byPublicKey);
  const witnessScript = Buffer.concat([
    Buffer.from([OP_2]),
    ...derivations.flatMap(({ publicKey }) => [Buffer.from([publicKey.length]), publicKey]),
    Buffer.from([OP_3, OP_CHECKMULTISIG]),
  ]);
  const script = Buffer.concat([Buffer.from([0x00, 0x20]), hash('sha256', witnessScript, 'buffer')]);
  return { script, witnessScript, derivations };
}

/**
 * The scripts and derivations of an address from its stored public keys ({@link multisigPublicKeys}), or undefined when
 * they are not the keys of `address`: the output script commits to them, so nothing is derived again.
 */
export function storedMultisigAddress(
  descriptor: MultisigDescriptor,
  stored: { address: string; chain: number; index: number; publicKeys: readonly string[] },
): DerivedMultisigAddress | undefined {
  const { address, chain, index, publicKeys } = stored;
  if ((chain !== 0 && chain !== 1) || publicKeys.length !== MULTISIG_KEY_COUNT) {
    return undefined;
  }
  const scripts = multisigScripts(descriptor, chain, index, publicKeys);
  const encoded = btc.Address(descriptor.network.params).encode({ type: 'wsh', hash: scripts.script.subarray(2) });
  return encoded === address ? { chain, index, address, ...scripts, publicKeys } : undefined;
}
