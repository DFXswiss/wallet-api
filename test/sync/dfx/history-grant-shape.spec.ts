import { parseDfxHistory } from '../../../src/sync/dfx/dfx-parser';
import { ChainTx, MatchedEntry } from '../../../src/sync/dfx/history-matcher';
import { OTHER_ADDRESS, OWN_ADDRESS, TXID, chainTx, matchOwn } from './fixtures';

/**
 * The answer of `GET /v1/historyGrant/transactions` in the shape the DFX API sends it (DFXswiss/intern#747):
 * `TransactionDetailDto` without `sourceAccount`, `chargebackTarget` and `depositAddress` (`HistoryGrantOmittedFields`
 * of the backend), and with `targetAccount` only when `outputBlockchain` is set and the address is not null
 * (`HistoryGrantDtoMapper.toTransactionDto`: a buy, a swap, a referral reward, an open transaction request with a
 * blockchain output, whose `targetAccount` is its route's). A sale pays out to a bank account, so it has none.
 * The unassigned bank deposits have no `chargebackTarget` and no `depositAddress`.
 */
const BITCOIN_BUY = {
  inputAsset: 'CHF',
  inputAssetId: 1,
  inputChainId: null,
  inputEvmChainId: null,
  inputPaymentMethod: 'Bank',
  inputTxId: null,
  inputTxUrl: null,
  outputAsset: 'BTC',
  outputAssetId: 113,
  outputChainId: null,
  outputBlockchain: 'Bitcoin',
  outputEvmChainId: null,
  outputPaymentMethod: 'Crypto',
  priceSteps: [],
  chargebackAsset: 'CHF',
  chargebackAssetId: 1,
  chargebackTxUrl: null,
  externalTransactionId: null,
  networkStartTx: null,
};

const FEES = {
  rate: 0.0099,
  bank: 0,
  bankFixed: 0,
  bankVariable: 0,
  fixed: 0,
  network: 0.5,
  networkStart: 0,
  platform: 0,
  min: 0,
  dfx: 9.9,
  total: 10.4,
};

const BUY_COMPLETED_NAMED = {
  ...BITCOIN_BUY,
  id: 101,
  uid: 'T0000000000000101',
  orderUid: 'Q0000000000000101',
  type: 'Buy',
  state: 'Completed',
  reason: null,
  inputAmount: 1000,
  exchangeRate: 98000.5,
  rate: 100000,
  outputAmount: 0.01,
  outputTxId: TXID(1),
  outputTxUrl: `https://mempool.space/tx/${TXID(1)}`,
  outputDate: '2026-12-01T09:30:00.000Z',
  feeAmount: 10.4,
  feeAsset: 'CHF',
  fees: FEES,
  chargebackAmount: null,
  chargebackTxId: null,
  chargebackDate: null,
  date: '2026-12-01T08:00:00.000Z',
  targetAccount: OWN_ADDRESS,
};

// (1) paid by bank, the payout is not sent yet
const BUY_PAYOUT_PENDING = {
  ...BITCOIN_BUY,
  id: 102,
  uid: 'T0000000000000102',
  orderUid: 'Q0000000000000102',
  type: 'Buy',
  state: 'LiquidityPending',
  reason: null,
  inputAmount: 500,
  exchangeRate: 98100,
  rate: 100100,
  outputAmount: 0.005,
  outputTxId: null,
  outputTxUrl: null,
  outputDate: null,
  feeAmount: 5.45,
  feeAsset: 'CHF',
  fees: { ...FEES, dfx: 4.95, total: 5.45 },
  chargebackAmount: null,
  chargebackTxId: null,
  chargebackDate: null,
  date: '2026-12-02T08:00:00.000Z',
  targetAccount: OWN_ADDRESS,
};

// (2) failed after the AML check, and one that went back to the bank account: neither has a payout
const BUY_FAILED = {
  ...BITCOIN_BUY,
  id: 103,
  uid: 'T0000000000000103',
  orderUid: 'Q0000000000000103',
  type: 'Buy',
  state: 'Failed',
  reason: 'AccountHolderMismatch',
  inputAmount: 300,
  outputAmount: null,
  outputTxId: null,
  outputTxUrl: null,
  outputDate: null,
  feeAmount: null,
  feeAsset: null,
  fees: null,
  chargebackAmount: null,
  chargebackTxId: null,
  chargebackDate: null,
  date: '2026-12-03T08:00:00.000Z',
  targetAccount: OWN_ADDRESS,
};

const BUY_RETURNED = {
  ...BUY_FAILED,
  id: 104,
  uid: 'T0000000000000104',
  orderUid: 'Q0000000000000104',
  state: 'Returned',
  reason: 'MonthlyLimitExceeded',
  inputAmount: 20000,
  chargebackAmount: 19995,
  chargebackTxId: 'DFX-RETURN-104',
  chargebackDate: '2026-12-04T10:00:00.000Z',
  date: '2026-12-04T08:00:00.000Z',
};

// (3) the payout reached the wallet, DFX has not named its transaction yet
const BUY_PAYOUT_UNNAMED = {
  ...BUY_PAYOUT_PENDING,
  id: 105,
  uid: 'T0000000000000105',
  orderUid: 'Q0000000000000105',
  state: 'PayoutInProgress',
  inputAmount: 200,
  outputAmount: 0.002,
  date: '2026-12-05T08:00:00.000Z',
};

// (4) a sale paid from the wallet: the payout goes to a bank account, so there is no targetAccount
const SELL = {
  id: 106,
  uid: 'T0000000000000106',
  orderUid: 'Q0000000000000106',
  type: 'Sell',
  state: 'Completed',
  reason: null,
  inputAmount: 0.1,
  inputAsset: 'BTC',
  inputAssetId: 113,
  inputChainId: null,
  inputBlockchain: 'Bitcoin',
  inputEvmChainId: null,
  inputPaymentMethod: 'Crypto',
  inputTxId: TXID(6),
  inputTxUrl: `https://mempool.space/tx/${TXID(6)}`,
  exchangeRate: 0.0000111,
  rate: 0.0000112,
  outputAmount: 8900,
  outputAsset: 'EUR',
  outputAssetId: 2,
  outputChainId: null,
  outputBlockchain: null,
  outputEvmChainId: null,
  outputPaymentMethod: 'Bank',
  // the remittance information of the bank payout, not a chain transaction
  outputTxId: 'DFX-T0000000000000106',
  outputTxUrl: null,
  outputDate: '2026-12-06T12:00:00.000Z',
  priceSteps: [],
  feeAmount: 0.00099,
  feeAsset: 'BTC',
  fees: { ...FEES, dfx: 0.00099, network: 0, total: 0.00099 },
  chargebackAmount: null,
  chargebackAsset: 'BTC',
  chargebackAssetId: 113,
  chargebackTxId: null,
  chargebackTxUrl: null,
  chargebackDate: null,
  externalTransactionId: null,
  date: '2026-12-06T08:00:00.000Z',
};

// (5) a buy of the same DFX account for another wallet (Monero)
const BUY_OTHER_WALLET = {
  ...BUY_COMPLETED_NAMED,
  id: 107,
  uid: 'T0000000000000107',
  orderUid: 'Q0000000000000107',
  outputAmount: 1.5,
  outputAsset: 'XMR',
  outputAssetId: 300,
  outputBlockchain: 'Monero',
  outputTxId: 'a'.repeat(64),
  outputTxUrl: `https://xmrscan.org/tx/${'a'.repeat(64)}`,
  date: '2026-12-07T08:00:00.000Z',
  targetAccount: OTHER_ADDRESS,
};

// an unassigned bank deposit without a return (mapUnassignedTransaction): its chargeback fields are undefined
const UNASSIGNED_DEPOSIT = {
  id: 108,
  uid: 'T0000000000000108',
  type: 'Buy',
  state: 'Unassigned',
  inputAmount: 250,
  inputAsset: 'EUR',
  inputAssetId: 2,
  inputBlockchain: null,
  inputPaymentMethod: 'Bank',
  inputTxId: null,
  inputTxUrl: null,
  date: '2026-12-08T08:00:00.000Z',
};

// an open buy request (mapTxRequestTransactionDetail): targetAccount is the buy route's address, the user's own
const REQUEST_BUY_OPEN = {
  id: null,
  uid: 'Q0000000000000109',
  type: 'Buy',
  state: 'WaitingForPayment',
  reason: null,
  inputAmount: 400,
  inputAsset: 'CHF',
  inputAssetId: 1,
  inputChainId: null,
  inputBlockchain: null,
  inputEvmChainId: null,
  inputPaymentMethod: 'Bank',
  outputAmount: null,
  outputAsset: 'BTC',
  outputAssetId: 113,
  outputChainId: null,
  outputBlockchain: 'Bitcoin',
  outputEvmChainId: null,
  outputPaymentMethod: 'Crypto',
  priceSteps: null,
  feeAsset: null,
  fees: null,
  inputTxId: null,
  inputTxUrl: null,
  outputTxId: null,
  outputTxUrl: null,
  outputDate: null,
  chargebackAmount: null,
  chargebackTxId: null,
  chargebackTxUrl: null,
  chargebackDate: null,
  date: '2026-12-09T08:00:00.000Z',
  externalTransactionId: null,
  networkStartTx: null,
  targetAccount: OWN_ADDRESS,
};

/** The entry without its `targetAccount`, as the DFX API sends an entry without `outputBlockchain`. */
const withoutTargetAccount = (entry: object): Record<string, unknown> =>
  Object.fromEntries(Object.entries(entry).filter(([key]) => key !== 'targetAccount'));

// an open sell request: its route pays out to a bank account, so there is no targetAccount
const REQUEST_SELL_OPEN_UID = 'Q0000000000000110';
const REQUEST_SELL_OPEN = withoutTargetAccount({
  ...REQUEST_BUY_OPEN,
  uid: REQUEST_SELL_OPEN_UID,
  type: 'Sell',
  inputAmount: 0.05,
  inputAsset: 'BTC',
  inputAssetId: 113,
  inputBlockchain: 'Bitcoin',
  inputPaymentMethod: 'Crypto',
  outputAsset: 'CHF',
  outputAssetId: 1,
  outputBlockchain: null,
  outputPaymentMethod: 'Bank',
  date: '2026-12-10T08:00:00.000Z',
});

const TRANSACTIONS = [
  BUY_COMPLETED_NAMED,
  BUY_PAYOUT_PENDING,
  BUY_FAILED,
  BUY_RETURNED,
  BUY_PAYOUT_UNNAMED,
  SELL,
  BUY_OTHER_WALLET,
  REQUEST_BUY_OPEN,
  REQUEST_SELL_OPEN,
];

const ANSWER = { transactions: TRANSACTIONS, unassigned: [UNASSIGNED_DEPOSIT] };

/** The wallet's chain transactions: the named payout, the unnamed payout of 0.002 BTC, and the payment of the sale. */
const CHAIN: ChainTx[] = [
  chainTx({
    txId: TXID(1),
    received: 1_000_000n,
    blockTime: new Date('2026-12-01T09:20:00.000Z'),
    seenAt: new Date('2026-12-01T09:10:00.000Z'),
  }),
  chainTx({
    txId: TXID(5),
    received: 200_000n,
    status: 'mempool',
    blockTime: null,
    seenAt: new Date('2026-12-05T09:00:00.000Z'),
  }),
  chainTx({
    txId: TXID(6),
    sent: 20_000_000n,
    received: 9_990_000n,
    fee: 10_000n,
    blockTime: new Date('2026-12-06T08:30:00.000Z'),
    seenAt: new Date('2026-12-06T08:20:00.000Z'),
  }),
];

const byId = (entries: MatchedEntry[]) => new Map(entries.map((entry) => [entry.id, entry]));

describe('DFX history in the shape of the history grant answer (DFXswiss/intern#747)', () => {
  it('has the shape the DFX API sends: no sourceAccount, targetAccount only with an outputBlockchain', () => {
    for (const entry of TRANSACTIONS as Record<string, unknown>[]) {
      expect(entry).not.toHaveProperty('sourceAccount');
      expect(entry).not.toHaveProperty('chargebackTarget');
      expect(entry).not.toHaveProperty('depositAddress');
      expect('targetAccount' in entry).toBe(entry.outputBlockchain != null);
    }
    expect(UNASSIGNED_DEPOSIT).not.toHaveProperty('chargebackTarget');
    expect(UNASSIGNED_DEPOSIT).not.toHaveProperty('depositAddress');
  });

  it('stores the payout address of every buy and no address of the sale or the bank deposit', () => {
    const { rows, skipped } = parseDfxHistory(ANSWER);
    expect(skipped).toBe(0);
    expect(
      rows.map(({ uid, kind, inputAddress, outputAddress }) => ({ uid, kind, inputAddress, outputAddress })),
    ).toEqual([
      { uid: UNASSIGNED_DEPOSIT.uid, kind: 'deposit', inputAddress: null, outputAddress: null },
      { uid: BUY_COMPLETED_NAMED.uid, kind: 'buy', inputAddress: null, outputAddress: OWN_ADDRESS },
      { uid: BUY_PAYOUT_PENDING.uid, kind: 'buy', inputAddress: null, outputAddress: OWN_ADDRESS },
      { uid: BUY_FAILED.uid, kind: 'buy', inputAddress: null, outputAddress: OWN_ADDRESS },
      { uid: BUY_RETURNED.uid, kind: 'buy', inputAddress: null, outputAddress: OWN_ADDRESS },
      { uid: BUY_PAYOUT_UNNAMED.uid, kind: 'buy', inputAddress: null, outputAddress: OWN_ADDRESS },
      { uid: SELL.uid, kind: 'sell', inputAddress: null, outputAddress: null },
      { uid: BUY_OTHER_WALLET.uid, kind: 'buy', inputAddress: null, outputAddress: OTHER_ADDRESS },
      { uid: REQUEST_BUY_OPEN.uid, kind: 'buy', inputAddress: null, outputAddress: OWN_ADDRESS },
      { uid: REQUEST_SELL_OPEN_UID, kind: 'sell', inputAddress: null, outputAddress: null },
    ]);
  });

  it('shows every buy of the wallet, merges the unnamed payout, keeps the sale, hides the other wallet', () => {
    const entries = matchOwn(CHAIN, parseDfxHistory(ANSWER).rows);
    const shown = byId(entries);

    expect(entries.map(({ id, kind, state }) => ({ id, kind, state }))).toEqual([
      { id: `d-${REQUEST_BUY_OPEN.uid}`, kind: 'buy', state: 'pending' },
      { id: `d-${SELL.uid}`, kind: 'sell', state: 'completed' },
      { id: `d-${BUY_PAYOUT_UNNAMED.uid}`, kind: 'buy', state: 'processing' },
      { id: `d-${BUY_RETURNED.uid}`, kind: 'buy', state: 'returned' },
      { id: `d-${BUY_FAILED.uid}`, kind: 'buy', state: 'failed' },
      { id: `d-${BUY_PAYOUT_PENDING.uid}`, kind: 'buy', state: 'processing' },
      { id: `d-${BUY_COMPLETED_NAMED.uid}`, kind: 'buy', state: 'completed' },
    ]);

    // (1) the payout is not sent yet: the buy is shown with what it will pay out, and names no chain transaction
    const pending = shown.get(`d-${BUY_PAYOUT_PENDING.uid}`) as MatchedEntry;
    expect(pending.entry.fiatLegs).toEqual([{ currency: 'CHF', amount: '500', direction: 'out' }]);
    expect(pending.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.005', direction: 'in' }]);
    expect(pending.entry.chainTxIds).toEqual([]);

    // (2) failed and returned without a payout: shown, with nothing arriving; the returned one shows its chargeback
    const failed = shown.get(`d-${BUY_FAILED.uid}`) as MatchedEntry;
    expect(failed.entry.legs).toEqual([]);
    expect(failed.entry.fiatLegs).toEqual([{ currency: 'CHF', amount: '300', direction: 'out' }]);
    expect(failed.detail.dfx).toEqual({ uid: BUY_FAILED.uid, state: 'Failed', reason: 'AccountHolderMismatch' });
    const returned = shown.get(`d-${BUY_RETURNED.uid}`) as MatchedEntry;
    expect(returned.entry.legs).toEqual([]);
    expect(returned.entry.fiatLegs).toEqual([
      { currency: 'CHF', amount: '20000', direction: 'out' },
      { currency: 'CHF', amount: '19995', direction: 'in' },
    ]);
    expect(returned.detail.times.completed).toBe('2026-12-04T10:00:00.000Z');

    // (3) the payout DFX has not named yet is merged into the buy, not shown as a plain incoming payment
    const unnamed = shown.get(`d-${BUY_PAYOUT_UNNAMED.uid}`) as MatchedEntry;
    expect(unnamed.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(5) }]);
    expect(unnamed.detail.chainTransactions).toEqual([
      expect.objectContaining({ txId: TXID(5), direction: 'in', amount: '0.002', synced: true, confirmed: false }),
    ]);
    expect(shown.has(`c-Bitcoin-${TXID(5)}`)).toBe(false);

    // the payout DFX names is merged as before
    const named = shown.get(`d-${BUY_COMPLETED_NAMED.uid}`) as MatchedEntry;
    expect(named.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(1) }]);

    // (4) the sale paid from the wallet: one entry with its chain payment and the bank payout
    const sell = shown.get(`d-${SELL.uid}`) as MatchedEntry;
    expect(sell.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.1', direction: 'out' }]);
    expect(sell.entry.fiatLegs).toEqual([{ currency: 'EUR', amount: '8900', direction: 'in' }]);
    expect(sell.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(6) }]);
    expect(shown.has(`c-Bitcoin-${TXID(6)}`)).toBe(false);

    // (5) the buy for another wallet of the same DFX account, and the bank deposit no movement names, stay hidden
    expect(shown.has(`d-${BUY_OTHER_WALLET.uid}`)).toBe(false);
    expect(shown.has(`d-${UNASSIGNED_DEPOSIT.uid}`)).toBe(false);

    // the open buy request to the wallet's address is shown as pending; the open sell request, with no address and no
    // chain transaction yet, is not
    const request = shown.get(`d-${REQUEST_BUY_OPEN.uid}`) as MatchedEntry;
    expect(request.entry.chainTxIds).toEqual([]);
    expect(request.entry.legs).toEqual([]);
    expect(shown.has(`d-${REQUEST_SELL_OPEN_UID}`)).toBe(false);
  });

  it('documents the answer before the fix: without targetAccount the buys of the wallet are lost', () => {
    const withoutTarget = {
      ...ANSWER,
      transactions: TRANSACTIONS.map(withoutTargetAccount),
    };
    const entries = matchOwn(CHAIN, parseDfxHistory(withoutTarget).rows);
    expect(entries.map(({ id, kind }) => ({ id, kind }))).toEqual([
      { id: `d-${SELL.uid}`, kind: 'sell' },
      // the unnamed payout of the buy is a plain incoming payment
      { id: `c-Bitcoin-${TXID(5)}`, kind: 'receive' },
      { id: `d-${BUY_COMPLETED_NAMED.uid}`, kind: 'buy' },
    ]);
  });
});
