import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as btc from '@scure/btc-signer';
import { createECDH } from 'node:crypto';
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
    addresses: async () => [],
    utxos: async () => [],
    history: async () => [],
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
