import { generateKeyPairSync } from 'node:crypto';
import { rawPublicKey } from '../../../src/dfx-history/credential-seal';
import type { StoredFiatMovement } from '../../../src/fiat/fiat-history';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import { ChainTx, MatchedEntry, matchHistory } from '../../../src/sync/dfx/history-matcher';

export const CREDENTIAL = `dfxh_${'A'.repeat(43)}`;

/** A key pair of the sync service: the private key for the box, the public key as wallet-api reads it. */
export function testKeys(): { privateKey: string; publicKey: string } {
  const pair = generateKeyPairSync('x25519');
  const jwk = pair.privateKey.export({ format: 'jwk' }) as { d: string };
  return { privateKey: jwk.d, publicKey: rawPublicKey(pair.publicKey).toString('base64url') };
}

/** An address of the wallet account of the matcher tests (bech32, as the account's Bitcoin addresses are). */
export const OWN_ADDRESS = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4';

/** An address of another wallet of the same DFX account (a Monero address: base58, its case is part of it). */
export const OTHER_ADDRESS = '48XmrAddressOfAnotherWalletOfTheSameDfxAccount';

/**
 * A DFX row with every field empty but the ones given. It belongs to the wallet account of the matcher tests by its
 * address (`inputAddress` {@link OWN_ADDRESS}), unless a test gives other addresses.
 */
export function dfxRow(fields: Partial<DfxRow> & Pick<DfxRow, 'uid' | 'kind' | 'state'>): DfxRow {
  return {
    reason: null,
    inputAmount: null,
    inputAsset: null,
    inputNetwork: null,
    inputPaymentMethod: null,
    inputTxId: null,
    inputAddress: OWN_ADDRESS,
    outputAmount: null,
    outputAsset: null,
    outputNetwork: null,
    outputPaymentMethod: null,
    outputTxId: null,
    outputAddress: null,
    outputDate: null,
    exchangeRate: null,
    rate: null,
    fees: null,
    chargebackAmount: null,
    chargebackAsset: null,
    chargebackTxId: null,
    chargebackDate: null,
    orderUid: null,
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    ...fields,
  };
}

/** The merged history of the wallet account of the matcher tests, whose one address is {@link OWN_ADDRESS}. */
export const matchOwn = (
  chainTxs: readonly ChainTx[],
  dfxRows: readonly DfxRow[],
  fiatMovements: readonly StoredFiatMovement[] = [],
): MatchedEntry[] => matchHistory(chainTxs, dfxRows, fiatMovements, [OWN_ADDRESS]);

/** A chain transaction of the account on Bitcoin. */
export function chainTx(fields: Partial<ChainTx> & Pick<ChainTx, 'txId'>): ChainTx {
  return {
    networkId: 'Bitcoin',
    received: 0n,
    sent: 0n,
    fee: null,
    status: 'confirmed',
    blockTime: new Date('2026-12-01T11:00:00.000Z'),
    seenAt: new Date('2026-12-01T10:59:00.000Z'),
    ...fields,
  };
}

export const TXID = (n: number) => n.toString(16).padStart(64, '0');

/** The answer of the DFX history route, as the DFX API sends it (TransactionDetailDto / UnassignedTransactionDto). */
export const DFX_ANSWER = {
  transactions: [
    {
      id: 1,
      uid: 'T1A2B3C4D5',
      type: 'Buy',
      state: 'Completed',
      inputAmount: 1000,
      inputAsset: 'CHF',
      inputAssetId: 1,
      inputPaymentMethod: 'Bank',
      outputAmount: 0.01,
      outputAsset: 'BTC',
      outputAssetId: 113,
      outputBlockchain: 'Bitcoin',
      outputPaymentMethod: 'Crypto',
      outputTxId: TXID(1),
      outputTxUrl: 'https://example.invalid/tx',
      // the bank account it was paid from (never stored) and the payout address
      sourceAccount: 'CH93 0076 2011 6238 5295 7',
      targetAccount: OWN_ADDRESS,
      outputDate: '2026-12-01T12:00:00.000Z',
      exchangeRate: 98000.5,
      rate: 100000,
      fees: { min: 0, rate: 0.0099, fixed: 0, dfx: 9.9, network: 0.5, platform: 0, bank: 0, total: 10.4 },
      priceSteps: [],
      date: '2026-12-01T10:00:00.000Z',
    },
    {
      uid: 'T2',
      type: 'Staking',
      state: 'Completed',
      date: '2026-12-01T10:00:00.000Z',
    },
  ],
  unassigned: [
    {
      uid: 'T3',
      type: 'Buy',
      state: 'Unassigned',
      inputAmount: 250,
      inputAsset: 'EUR',
      inputPaymentMethod: 'Bank',
      date: '2026-12-02T09:00:00.000Z',
    },
  ],
};
