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

export type WalletDescriptor = {
  /** The account key, `xpub` or `tpub`. */
  key: HDKey;
  network: BitcoinNetwork;
};

/** 0: receive addresses (`/0/*`), 1: change addresses (`/1/*`). */
export type AddressChain = 0 | 1;

/** Groups: 1 fingerprint, 2 coin type, 3 account, 4 account key. */
const PATTERN =
  /^wpkh\(\[([0-9a-fA-F]{8})\/84['hH]\/([0-9]+)['hH]\/([0-9]+)['hH]\]([1-9A-HJ-NP-Za-km-z]{100,120})\/<0;1>\/\*\)$/;

/** Hardened indexes are below 2^31. */
const MAX_HARDENED_INDEX = 0x7fffffff;

/**
 * Parses the public BIP-84 account descriptor a wallet registers: `wpkh([fingerprint/84h/coin h/account h]xpub/<0;1>/*)`
 * with an optional `#checksum` (checked when present). One descriptor covers receive (`/0/*`) and change (`/1/*`).
 * The origin is required and must be the BIP-84 path of the network: coin type 0 on mainnet, 1 on the test networks;
 * the key must be at its depth (3). Only public keys: a private key is refused.
 */
export function parseWalletDescriptor(descriptor: string, network: BitcoinNetwork): WalletDescriptor {
  const [body, checksum, ...rest] = descriptor.trim().split('#');
  if (rest.length > 0 || (checksum !== undefined && descriptorChecksum(body) !== checksum)) {
    throw new Error('descriptor checksum does not match');
  }
  const match = PATTERN.exec(body);
  if (!match) {
    throw new Error(
      'descriptor is not a BIP-84 account descriptor wpkh([fingerprint/84h/coin h/account h]KEY/<0;1>/*)',
    );
  }
  const mainnet = network.params.bech32 === 'bc';
  if (Number(match[2]) !== (mainnet ? 0 : 1) || Number(match[3]) > MAX_HARDENED_INDEX) {
    throw new Error('descriptor path is not the BIP-84 account path of this network');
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
    throw new Error('descriptor key is not at the depth of a BIP-84 account key');
  }
  return { key, network };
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
    .replace(/^wpkh\(\[([0-9a-fA-F]{8})/, (_match, fingerprint: string) => `wpkh([${fingerprint.toLowerCase()}`);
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

export type DerivedAddress = { chain: AddressChain; index: number; address: string; script: Buffer };

/** The P2WPKH address of `chain/index` below the account key. */
export function deriveAddress(descriptor: WalletDescriptor, chain: AddressChain, index: number): DerivedAddress {
  const child = descriptor.key.deriveChild(chain).deriveChild(index);
  const payment = btc.p2wpkh(child.publicKey as Uint8Array, descriptor.network.params);
  return { chain, index, address: payment.address as string, script: Buffer.from(payment.script) };
}
