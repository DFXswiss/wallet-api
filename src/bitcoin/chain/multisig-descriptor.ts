import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import type { BitcoinNetwork } from '../bitcoin-network';
import { AddressChain, descriptorChecksum } from './wallet-descriptor';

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

/** The depth of a BIP-48 account key: m / 48h / coin h / account h / script type h. */
export const BIP48_KEY_DEPTH = 4;

/** Version bytes of extended public keys: `xpub` on mainnet, `tpub` on testnet and regtest. */
const VERSIONS = {
  main: { private: 0x0488ade4, public: 0x0488b21e },
  test: { private: 0x04358394, public: 0x043587cf },
};

/** One cosigner key of the descriptor with its origin. */
export type MultisigKey = {
  /** The master key fingerprint of the origin, 8 hex characters in lower case. */
  fingerprint: string;
  /** The account number of the origin path (hardened). */
  account: number;
  /** The origin path in BIP-32 notation, for example `m/48'/0'/0'/2'`. */
  path: string;
  /** The account key at depth 4, `xpub` or `tpub`. */
  key: HDKey;
};

/** A parsed `wsh(sortedmulti(2, K1, K2, K3))` descriptor; the keys in the order of the descriptor. */
export type MultisigDescriptor = {
  network: BitcoinNetwork;
  threshold: number;
  keys: MultisigKey[];
};

/** One key expression: groups 1 fingerprint, 2 purpose, 3 coin type, 4 account, 5 script type, 6 extended key. */
const KEY_PATTERN =
  /^\[([0-9a-fA-F]{8})\/([0-9]+)['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\]([1-9A-HJ-NP-Za-km-z]{100,120})\/<0;1>\/\*$/;

/** The descriptor body: group 1 the threshold, group 2 the key expressions. */
const BODY_PATTERN = /^wsh\(sortedmulti\(([0-9]+),([^()]+)\)\)$/;

/** True for a descriptor text whose outer function is the multisig of this module (`wsh(`). */
export function isMultisigDescriptor(descriptor: string): boolean {
  return descriptor.trim().startsWith('wsh(');
}

function parseKey(expression: string, mainnet: boolean): MultisigKey {
  const match = KEY_PATTERN.exec(expression);
  if (!match) {
    throw new Error('descriptor key is not [fingerprint/48h/coin h/account h/2h]KEY/<0;1>/*');
  }
  const [, fingerprint, purpose, coin, account, scriptType, extended] = match;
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
  };
}

/** The identity of one account key: chain code and public key, hex (130 characters). */
export function multisigKeyIdentity(key: MultisigKey): string {
  return Buffer.concat([key.key.chainCode as Uint8Array, key.key.publicKey as Uint8Array]).toString('hex');
}

/**
 * Parses the public descriptor of a DFX Ultra account, `wsh(sortedmulti(2,K1,K2,K3))` with each key
 * `[fingerprint/48h/coin h/account h/2h]xpub/<0;1>/*` (receive and change), and an optional `#checksum` (BIP-380,
 * checked when present). Exactly three keys and threshold 2; each origin is the BIP-48 P2WSH account path of the
 * network (coin type 0 on mainnet, 1 on the test networks) and each key is at its depth (4). Only public keys: a
 * private key is refused, and so is a key given twice.
 */
export function parseMultisigDescriptor(descriptor: string, network: BitcoinNetwork): MultisigDescriptor {
  const [body, checksum, ...rest] = descriptor.trim().split('#');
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
  const keys = parts.map((part) => parseKey(part, mainnet));
  if (new Set(keys.map(multisigKeyIdentity)).size !== keys.length) {
    throw new Error('descriptor holds a key twice');
  }
  return { network, threshold: MULTISIG_THRESHOLD, keys };
}

/**
 * The stored form of a valid multisig descriptor: hardened steps written `h`, fingerprints in lower case, the keys in
 * the order given, with its checksum. Call it after {@link parseMultisigDescriptor}.
 */
export function normalizedMultisigDescriptor(descriptor: string): string {
  const body = descriptor
    .trim()
    .split('#')[0]
    .replace(/(\/[0-9]+)['H]/g, '$1h')
    .replace(/\[([0-9a-fA-F]{8})\//g, (_match, fingerprint: string) => `[${fingerprint.toLowerCase()}/`);
  return `${body}#${descriptorChecksum(body)}`;
}

/**
 * The identity of the key set, whatever the order of the keys or the spelling of their origins: `wsh:` and the
 * identities of the three account keys ({@link multisigKeyIdentity}), sorted, concatenated (394 characters).
 */
export function multisigAccountKey(descriptor: MultisigDescriptor): string {
  return `wsh:${descriptor.keys.map(multisigKeyIdentity).sort().join('')}`;
}

/**
 * One cosigner's key of a derived address, as BIP-174 `PSBT_IN_BIP32_DERIVATION` / `PSBT_OUT_BIP32_DERIVATION` stores
 * it: the compressed public key, the master key fingerprint as a 32-bit number (big-endian bytes of the hex), and the
 * full path from the master key with hardened steps plus 2^31 (`[48h, coin h, account h, 2h, chain, index]`).
 */
export type MultisigDerivation = { publicKey: Uint8Array; fingerprint: number; path: number[] };

export type DerivedMultisigAddress = {
  chain: AddressChain;
  index: number;
  address: string;
  /** The P2WSH output script. */
  script: Buffer;
  /** `OP_2 <key> <key> <key> OP_3 OP_CHECKMULTISIG` with the keys sorted (BIP-67). */
  witnessScript: Buffer;
  /** The three keys in the order of the witness script. */
  derivations: MultisigDerivation[];
};

/**
 * The P2WSH address of `chain/index`: the three child keys `KEY/chain/index`, sorted (BIP-67, `sortedmulti`), in a
 * 2-of-3 `CHECKMULTISIG` witness script.
 */
export function deriveMultisigAddress(
  descriptor: MultisigDescriptor,
  chain: AddressChain,
  index: number,
): DerivedMultisigAddress {
  const coin = descriptor.network.params.bech32 === 'bc' ? 0 : 1;
  const derivations = descriptor.keys
    .map((entry): MultisigDerivation => ({
      publicKey: entry.key.deriveChild(chain).deriveChild(index).publicKey as Uint8Array,
      fingerprint: parseInt(entry.fingerprint, 16),
      path: [
        HARDENED + BIP48_PURPOSE,
        HARDENED + coin,
        HARDENED + entry.account,
        HARDENED + BIP48_SCRIPT_TYPE_P2WSH,
        chain,
        index,
      ],
    }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.publicKey), Buffer.from(b.publicKey)));
  const multisig = btc.p2ms(
    descriptor.threshold,
    derivations.map((derivation) => derivation.publicKey),
  );
  const payment = btc.p2wsh(multisig, descriptor.network.params);
  return {
    chain,
    index,
    address: payment.address as string,
    script: Buffer.from(payment.script),
    witnessScript: Buffer.from(multisig.script),
    derivations,
  };
}
