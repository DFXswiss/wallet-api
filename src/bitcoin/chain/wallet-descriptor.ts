import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import type { BitcoinNetwork } from '../bitcoin-network';

const INPUT_CHARSET =
  '0123456789()[],\'/*abcdefgh@:$%{}IJKLMNOPQRSTUVWXYZ&+-.;<=>?!^_|~ijklmnopqrstuvwxyzABCDEFGH`#"\\ ';
const CHECKSUM_CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GENERATOR = [0xf5dee51989n, 0xa9fdca3312n, 0x1bab10e32dn, 0x3706b1677an, 0x644d626ffdn];

function polymod(symbols: number[]): bigint {
  let chk = 1n;
  for (const value of symbols) {
    const top = chk >> 35n;
    chk = ((chk & 0x7ffffffffn) << 5n) ^ BigInt(value);
    for (let i = 0; i < 5; i++) {
      if ((top >> BigInt(i)) & 1n) {
        chk ^= GENERATOR[i];
      }
    }
  }
  return chk;
}

/** The checksum of an output descriptor (BIP-380), or `undefined` for a character outside the descriptor set. */
export function descriptorChecksum(descriptor: string): string | undefined {
  const symbols: number[] = [];
  const groups: number[] = [];
  for (const char of descriptor) {
    const value = INPUT_CHARSET.indexOf(char);
    if (value < 0) {
      return undefined;
    }
    symbols.push(value & 31);
    groups.push(value >> 5);
    if (groups.length === 3) {
      symbols.push(groups[0] * 9 + groups[1] * 3 + groups[2]);
      groups.length = 0;
    }
  }
  if (groups.length === 1) {
    symbols.push(groups[0]);
  } else if (groups.length === 2) {
    symbols.push(groups[0] * 3 + groups[1]);
  }
  const checksum = polymod([...symbols, 0, 0, 0, 0, 0, 0, 0, 0]) ^ 1n;
  return Array.from({ length: 8 }, (_, i) => CHECKSUM_CHARSET[Number((checksum >> BigInt(5 * (7 - i))) & 31n)]).join(
    '',
  );
}

/** Version bytes of extended public keys: `xpub` on mainnet, `tpub` on testnet and regtest. */
const VERSIONS = {
  main: { private: 0x0488ade4, public: 0x0488b21e },
  test: { private: 0x04358394, public: 0x043587cf },
};

/**
 * The script type of an account descriptor: `wpkh` BIP-84 (P2WPKH), `tr` BIP-86 (P2TR, key path only), `sh-wpkh`
 * BIP-49 (P2SH-P2WPKH), `pkh` BIP-44 (P2PKH). The passkey wallet registers `wpkh` only; an imported seed (M-03 part B)
 * registers one descriptor of each type.
 */
export type DescriptorScriptType = 'wpkh' | 'tr' | 'sh-wpkh' | 'pkh';

/** Every script type, in the order an imported seed registers them. */
export const DESCRIPTOR_SCRIPT_TYPES: readonly DescriptorScriptType[] = Object.freeze(['wpkh', 'tr', 'sh-wpkh', 'pkh']);

/** BIP-32: an index at or above this is a hardened step. */
export const HARDENED_OFFSET = 0x80000000;

/** The key origin of an account descriptor: the fingerprint of the master key and the hardened account path. */
export type KeyOrigin = {
  /** The master key fingerprint as a 32-bit number, as BIP-174 stores it (big-endian bytes of the hex). */
  fingerprint: number;
  /** `[purpose', coin type', account']`, each with {@link HARDENED_OFFSET} added. */
  path: number[];
};

export type WalletDescriptor = {
  /** The account key, `xpub` or `tpub`. */
  key: HDKey;
  network: BitcoinNetwork;
  scriptType: DescriptorScriptType;
  /** The origin of `key`, from the descriptor's `[fingerprint/purpose h/coin h/account h]`. */
  origin: KeyOrigin;
};

/** 0: receive addresses (`/0/*`), 1: change addresses (`/1/*`). */
export type AddressChain = 0 | 1;

/** The BIP-44 purpose of each script type, the first step of its account path. */
const PURPOSE: Readonly<Record<DescriptorScriptType, number>> = Object.freeze({
  wpkh: 84,
  tr: 86,
  'sh-wpkh': 49,
  pkh: 44,
});

/** The descriptor function around the key expression of each script type. */
const WRAPPER: Readonly<Record<DescriptorScriptType, [string, string]>> = Object.freeze({
  wpkh: ['wpkh(', ')'],
  tr: ['tr(', ')'],
  'sh-wpkh': ['sh(wpkh(', '))'],
  pkh: ['pkh(', ')'],
});

function escapeRegExp(text: string): string {
  return text.replace(/[()]/g, '\\$&');
}

/** Groups: 1 fingerprint, 2 coin type, 3 account, 4 account key. */
const PATTERNS: Readonly<Record<DescriptorScriptType, RegExp>> = Object.freeze(
  Object.fromEntries(
    DESCRIPTOR_SCRIPT_TYPES.map((type) => {
      const [open, close] = WRAPPER[type];
      const key = `\\[([0-9a-fA-F]{8})\\/${PURPOSE[type]}['hH]\\/([0-9]+)['hH]\\/([0-9]+)['hH]\\]([1-9A-HJ-NP-Za-km-z]{100,120})\\/<0;1>\\/\\*`;
      return [type, new RegExp(`^${escapeRegExp(open)}${key}${escapeRegExp(close)}$`)];
    }),
  ) as Record<DescriptorScriptType, RegExp>,
);

/** Hardened indexes are below 2^31. */
const MAX_HARDENED_INDEX = 0x7fffffff;

/** The script type of a descriptor text by its outer function, or `undefined` for any other text. */
export function descriptorScriptType(descriptor: string): DescriptorScriptType | undefined {
  const body = descriptor.trim();
  if (body.startsWith('sh(wpkh(')) {
    return 'sh-wpkh';
  }
  return DESCRIPTOR_SCRIPT_TYPES.find((type) => type !== 'sh-wpkh' && body.startsWith(WRAPPER[type][0]));
}

/**
 * Parses a public account descriptor for receive (`/0/*`) and change (`/1/*`) with an optional `#checksum` (checked
 * when present): `wpkh([fingerprint/84h/coin h/account h]xpub/<0;1>/*)` (BIP-84) and, where `allowed` lists them,
 * `tr([…/86h/…]xpub/<0;1>/*)` (BIP-86), `sh(wpkh([…/49h/…]xpub/<0;1>/*))` (BIP-49), `pkh([…/44h/…]xpub/<0;1>/*)`
 * (BIP-44). `allowed` defaults to `wpkh` alone, the passkey wallet. The origin is required and must be the account path
 * of the script type on the network: coin type 0 on mainnet, 1 on the test networks; the key must be at its depth (3).
 * Only public keys: a private key is refused.
 */
export function parseWalletDescriptor(
  descriptor: string,
  network: BitcoinNetwork,
  allowed: readonly DescriptorScriptType[] = ['wpkh'],
): WalletDescriptor {
  const [body, checksum, ...rest] = descriptor.trim().split('#');
  if (rest.length > 0 || (checksum !== undefined && descriptorChecksum(body) !== checksum)) {
    throw new Error('descriptor checksum does not match');
  }
  const scriptType = descriptorScriptType(body);
  const match = scriptType && allowed.includes(scriptType) ? PATTERNS[scriptType].exec(body) : null;
  if (!scriptType || !match) {
    throw new Error(
      allowed.length === 1 && allowed[0] === 'wpkh'
        ? 'descriptor is not a BIP-84 account descriptor wpkh([fingerprint/84h/coin h/account h]KEY/<0;1>/*)'
        : `descriptor is not an account descriptor of the types ${allowed.join(', ')}`,
    );
  }
  const mainnet = network.params.bech32 === 'bc';
  if (Number(match[2]) !== (mainnet ? 0 : 1) || Number(match[3]) > MAX_HARDENED_INDEX) {
    throw new Error(`descriptor path is not the BIP-${PURPOSE[scriptType]} account path of this network`);
  }
  let key: HDKey;
  try {
    key = HDKey.fromExtendedKey(match[4], mainnet ? VERSIONS.main : VERSIONS.test);
  } catch {
    throw new Error('descriptor key is not an extended public key of this network');
  }
  if (key.privateKey) {
    throw new Error('descriptor holds a private key');
  }
  if (key.depth !== 3) {
    throw new Error(`descriptor key is not at the depth of a BIP-${PURPOSE[scriptType]} account key`);
  }
  const origin: KeyOrigin = {
    fingerprint: parseInt(match[1], 16),
    path: [PURPOSE[scriptType], Number(match[2]), Number(match[3])].map((step) => step + HARDENED_OFFSET),
  };
  return { key, network, scriptType, origin };
}

/**
 * The stored form of a valid descriptor: hardened steps written `h`, the fingerprint in lower case, with its checksum.
 * Call it after {@link parseWalletDescriptor}. Two descriptors of one account key may still differ in their origin
 * (fingerprint, account number) and in the encoding of the key; registration therefore identifies a descriptor by the
 * key material of its account key ({@link descriptorAccountKey}).
 */
export function normalizedDescriptor(descriptor: string): string {
  const body = descriptor
    .trim()
    .split('#')[0]
    .replace(/(\/[0-9]+)['H]/g, '$1h')
    .replace(/^((?:sh\()?[a-z]+\(\[)([0-9a-fA-F]{8})/, (_match, prefix: string, fingerprint: string) => {
      return `${prefix}${fingerprint.toLowerCase()}`;
    });
  return `${body}#${descriptorChecksum(body)}`;
}

/**
 * The identity of a descriptor's account key: chain code and public key, hex (130 characters). They alone decide the
 * derived addresses; depth, parent fingerprint, and child number of the extended key do not, so a key re-encoded with
 * other values there is the same account key. What one registration stands for, whatever the spelling of the
 * descriptor.
 */
export function descriptorAccountKey(descriptor: WalletDescriptor): string {
  return Buffer.concat([descriptor.key.chainCode as Uint8Array, descriptor.key.publicKey as Uint8Array]).toString(
    'hex',
  );
}

export type DerivedAddress = {
  chain: AddressChain;
  index: number;
  address: string;
  script: Buffer;
  /** The compressed public key of `chain/index`. */
  publicKey: Uint8Array;
};

/**
 * The address of `chain/index` below the account key, of the descriptor's script type: P2WPKH, P2TR with the BIP-86
 * key-path tweak (no script tree), P2SH-P2WPKH, or P2PKH.
 */
export function deriveAddress(descriptor: WalletDescriptor, chain: AddressChain, index: number): DerivedAddress {
  const child = descriptor.key.deriveChild(chain).deriveChild(index);
  const publicKey = child.publicKey as Uint8Array;
  const params = descriptor.network.params;
  let payment: { address?: string; script: Uint8Array };
  switch (descriptor.scriptType) {
    case 'tr':
      payment = btc.p2tr(publicKey.subarray(1), undefined, params);
      break;
    case 'sh-wpkh':
      payment = btc.p2sh(btc.p2wpkh(publicKey, params), params);
      break;
    case 'pkh':
      payment = btc.p2pkh(publicKey, params);
      break;
    default:
      payment = btc.p2wpkh(publicKey, params);
  }
  return { chain, index, address: payment.address as string, script: Buffer.from(payment.script), publicKey };
}
