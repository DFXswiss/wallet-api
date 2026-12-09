import { HDKey } from '@scure/bip32';
import * as btc from '@scure/btc-signer';
import { createHash } from 'node:crypto';

/** SLIP-132 version pairs of the extended keys the tests encode. */
export const VERSIONS = {
  x: { private: 0x0488ade4, public: 0x0488b21e },
  y: { private: 0x049d7878, public: 0x049d7cb2 },
  z: { private: 0x04b2430c, public: 0x04b24746 },
  t: { private: 0x04358394, public: 0x043587cf },
  u: { private: 0x044a4e28, public: 0x044a5262 },
  v: { private: 0x045f18bc, public: 0x045f1cf6 },
} as const;

export const SEED = Buffer.alloc(32, 7);

/** The master key of {@link SEED} with the version pair of `prefix`. */
export function master(prefix: keyof typeof VERSIONS, seed: Buffer = SEED): HDKey {
  return HDKey.fromMasterSeed(seed, VERSIONS[prefix]);
}

/** The account key at `path` (for example `m/84'/0'/0'`) with the version pair of `prefix`. */
export function accountKey(prefix: keyof typeof VERSIONS, path: string, seed: Buffer = SEED): HDKey {
  return master(prefix, seed).derive(path);
}

/** The master fingerprint of {@link SEED}, 8 hex characters. */
export function fingerprint(seed: Buffer = SEED): string {
  return master('x', seed).fingerprint.toString(16).padStart(8, '0');
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Base58check of a payload, for keys the libraries refuse to encode. */
export function base58check(payload: Buffer): string {
  const sha = (data: Buffer) => createHash('sha256').update(data).digest();
  const bytes = Buffer.concat([payload, sha(sha(payload)).subarray(0, 4)]);
  let value = BigInt(`0x${bytes.toString('hex') || '0'}`);
  let text = '';
  while (value > 0n) {
    text = BASE58_ALPHABET[Number(value % 58n)] + text;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) {
      break;
    }
    text = `1${text}`;
  }
  return text;
}

/** The private key 1 and its keys. */
export const PRIVATE_KEY = Buffer.from(`${'00'.repeat(31)}01`, 'hex');
/** The compressed public key of the private key 1 (the generator point). */
export const COMPRESSED_G = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
export const UNCOMPRESSED_G =
  '0479be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798' +
  '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8';

/** WIF of the private key 1: compressed on mainnet and testnet, and uncompressed on mainnet. */
export const WIF_MAIN = btc.WIF().encode(PRIVATE_KEY);
export const WIF_TEST = btc.WIF(btc.TEST_NETWORK).encode(PRIVATE_KEY);
export const WIF_UNCOMPRESSED = base58check(Buffer.concat([Buffer.from([0x80]), PRIVATE_KEY]));

/** Twelve words of the BIP-39 list (the well-known test mnemonic). */
export const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
