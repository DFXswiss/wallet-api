import { COINTRACKING_SCOPES, ExportEntry, cointrackingRows } from '../../src/business-receipts/cointracking-export';
import type { StoredPrice } from '../../src/receipts/receipt-price.store';
import { MatchedEntry, matchHistory } from '../../src/sync/dfx/history-matcher';
import { OTHER_ADDRESS, OWN_ADDRESS, TXID, chainTx, dfxRow } from '../sync/dfx/fixtures';

const EUR_PRICE: StoredPrice = { price: 70_000, time: new Date('2026-12-01T11:00:00Z'), source: '1w' };

/** The completed entries as the export reads them from `wallet_history_entry` (BusinessReceiptStore.completed). */
const exported = (entries: readonly MatchedEntry[]): ExportEntry[] =>
  entries
    .filter((entry) => entry.state === 'completed')
    .map((entry) => ({ entry: { ...entry.entry, ...entry.detail }, eurPrice: EUR_PRICE, fiatEurPrices: {} }));

/**
 * Both CoinTracking exports (`GET /v1/wallet/history/export/cointracking`, scopes `all` and `withoutDfxExport`) read the
 * merged history, so a DFX business transaction of another address of the DFX account (DFXswiss/wallet-api#166: XMR
 * bought and sold for another wallet) is in neither of them.
 */
describe('the CoinTracking exports of a wallet whose DFX account serves other addresses too', () => {
  const own = [
    dfxRow({
      uid: 'BTCBUY',
      kind: 'buy',
      state: 'Completed',
      inputAmount: '100',
      inputAsset: 'CHF',
      inputAddress: null,
      outputAmount: '0.001',
      outputAsset: 'BTC',
      outputNetwork: 'Bitcoin',
      outputAddress: OWN_ADDRESS,
      createdAt: new Date('2026-12-01T08:00:00.000Z'),
    }),
  ];
  const foreign = [
    dfxRow({
      uid: 'XMRBUY',
      kind: 'buy',
      state: 'Completed',
      inputAmount: '500',
      inputAsset: 'CHF',
      inputAddress: null,
      outputAmount: '2.5',
      outputAsset: 'XMR',
      outputNetwork: 'Monero',
      outputTxId: 'f'.repeat(64),
      outputAddress: OTHER_ADDRESS,
      createdAt: new Date('2026-12-01T09:00:00.000Z'),
    }),
    dfxRow({
      uid: 'XMRSELL',
      kind: 'sell',
      state: 'Completed',
      inputAmount: '1',
      inputAsset: 'XMR',
      inputNetwork: 'Monero',
      inputTxId: 'e'.repeat(64),
      inputAddress: OTHER_ADDRESS,
      outputAmount: '200',
      outputAsset: 'CHF',
      createdAt: new Date('2025-11-25T09:00:00.000Z'),
    }),
    // a bank deposit of no address of the wallet: the export without the DFX export would hold it
    dfxRow({
      uid: 'DEP',
      kind: 'deposit',
      state: 'Completed',
      inputAmount: '75',
      inputAsset: 'EUR',
      inputAddress: null,
      createdAt: new Date('2026-12-02T09:00:00.000Z'),
    }),
  ];
  const chain = [chainTx({ txId: TXID(50), received: 5_000n })];

  it.each(COINTRACKING_SCOPES)('holds only the transactions of the wallet in the scope %s', (scope) => {
    const rows = cointrackingRows(exported(matchHistory(chain, [...own, ...foreign], [], [OWN_ADDRESS])), scope);
    expect(rows).toEqual(cointrackingRows(exported(matchHistory(chain, own, [], [OWN_ADDRESS])), scope));
    expect(rows.length).toBeGreaterThan(0);
    // no asset, uid or chain transaction of the other address, and not the bank deposit
    expect(JSON.stringify(rows)).not.toMatch(/XMR|Monero|\bDEP\b|eeeeeeee|ffffffff/);
  });

  it('holds the business transactions of the wallet in the scope all', () => {
    const rows = cointrackingRows(exported(matchHistory(chain, [...own, ...foreign], [], [OWN_ADDRESS])), 'all');
    expect(rows.map((row) => row.type)).toEqual(['Deposit', 'Trade']);
  });
});
