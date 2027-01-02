import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as btc from '@scure/btc-signer';
import { createECDH, createHash, createPrivateKey, sign } from 'node:crypto';
import { BitcoinNetworkParams } from '../src/bitcoin/bitcoin-network';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { ChainStore } from '../src/bitcoin/chain/chain.store';
import { WalletFamilies } from '../src/config/wallet-families';
import { allFamiliesOn } from './wallet-families.fixtures';

/**
 * A ConfigService that answers only from `values`. `new ConfigService(values)` reads `process.env` first, so an
 * ambient ENVIRONMENT or ESPLORA_* variable of the test runner would override the values a test sets.
 */
export function isolatedConfig(values: Record<string, string | undefined>): ConfigService {
  const get = (key: string, fallback?: unknown) => (Object.hasOwn(values, key) ? values[key] : fallback);
  return { get } as unknown as ConfigService;
}

/**
 * The read routes' service (account, fees, Esplora paths, descriptors) over an empty database: no tip, no fees, no
 * addresses, no descriptor. For the HTTP tests of the controllers; the database side has its own tests (test/chain/).
 */
export function emptyChainService(environment = 'loc', families: WalletFamilies = allFamiliesOn()): ChainService {
  const store: Record<string, unknown> = {
    tip: async () => undefined,
    fees: async () => undefined,
    requestAddresses: async () => new Set<string>(),
    snapshot: (read: (store: unknown, db: unknown) => Promise<unknown>) => read(store, { query: async () => [] }),
    descriptorAddresses: async () => [],
    countDescriptors: async () => 0,
    addressReads: async (_blockchain: string, addresses: readonly string[]) => ({
      addresses,
      rows: [],
      utxos: async () => [],
      history: async () => [],
      unspentOf: async () => [],
    }),
    findDescriptor: async () => undefined,
    registerDescriptor: async (_blockchain: string, walletAccountId: string, descriptor: string) => ({
      id: '00000000-0000-4000-8000-0000000000d1',
      walletAccountId,
      descriptor,
      scannedAt: null,
    }),
  };
  return new ChainService(isolatedConfig({ ENVIRONMENT: environment }), store as unknown as ChainStore, families);
}

/** Test-only keys. A key is 32 bytes of the same value; never use such keys with real funds. */
export function privateKey(seed: number): Uint8Array {
  return new Uint8Array(32).fill(seed);
}

export function publicKey(seed: number): Uint8Array {
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(privateKey(seed)));
  return new Uint8Array(ecdh.getPublicKey(null, 'compressed'));
}

/** The order of the secp256k1 group. */
export const SECP256K1_N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');

/** DER prefix of the SubjectPublicKeyInfo of a compressed secp256k1 key. */
export const SECP256K1_SPKI_PREFIX = Buffer.from('3036301006072a8648ce3d020106052b8104000a032200', 'hex');

/**
 * An ECDSA signature of the test key `seed` over the double SHA-256 of `preimage` (the Bitcoin sighash), with a low s.
 */
export function ecdsaSign(seed: number, preimage: Buffer): { r: bigint; s: bigint } {
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(privateKey(seed)));
  const point = ecdh.getPublicKey();
  const key = createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'secp256k1',
      d: Buffer.from(privateKey(seed)).toString('base64url'),
      x: point.subarray(1, 33).toString('base64url'),
      y: point.subarray(33).toString('base64url'),
    },
    format: 'jwk',
  });
  // `sign` hashes once more with SHA-256.
  const once = createHash('sha256').update(preimage).digest();
  const compact = sign('sha256', once, { key, dsaEncoding: 'ieee-p1363' });
  const r = BigInt(`0x${compact.subarray(0, 32).toString('hex')}`);
  const s = BigInt(`0x${compact.subarray(32).toString('hex')}`);
  return { r, s: s > SECP256K1_N / BigInt(2) ? SECP256K1_N - s : s };
}

/** The minimal DER encoding of the signature (r, s), without a sighash byte. */
export function derSignature(r: bigint, s: bigint): Buffer {
  const integer = (value: bigint) => {
    let bytes = Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
    while (bytes.length > 1 && bytes[0] === 0 && (bytes[1] & 0x80) === 0) {
      bytes = bytes.subarray(1);
    }
    if (bytes[0] & 0x80) {
      bytes = Buffer.concat([Buffer.from([0]), bytes]);
    }
    return Buffer.concat([Buffer.from([0x02, bytes.length]), bytes]);
  };
  const body = Buffer.concat([integer(r), integer(s)]);
  return Buffer.concat([Buffer.from([0x30, body.length]), body]);
}

export function p2wpkh(seed: number, params: BitcoinNetworkParams): string {
  return btc.p2wpkh(publicKey(seed), params).address as string;
}

export function p2pkh(seed: number, params: BitcoinNetworkParams): string {
  return btc.p2pkh(publicKey(seed), params).address as string;
}

export function p2shP2wpkh(seed: number, params: BitcoinNetworkParams): string {
  return btc.p2sh(btc.p2wpkh(publicKey(seed), params), params).address as string;
}

export function p2tr(seed: number, params: BitcoinNetworkParams): string {
  return btc.p2tr(publicKey(seed).subarray(1), undefined, params).address as string;
}

export function txid(byte: string): string {
  return byte.repeat(64);
}

export function walletCode(run: () => unknown): { status: number; code: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
    }
    throw error;
  }
  throw new Error('Expected a wallet error');
}

export async function walletCodeAsync(run: () => Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await run();
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
    }
    throw error;
  }
  throw new Error('Expected a wallet error');
}
