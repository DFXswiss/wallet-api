import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';

export const ACCOUNT = '00000000-0000-4000-8000-00000000b0a1';
export const ISSUED_AT = new Date('2026-12-08T09:00:00Z');
export const PAYOUT_TXID = 'a1'.repeat(32);
export const PAYIN_TXID = 'b2'.repeat(32);

/** A completed buy: 100 CHF paid by bank transfer, 0.00136 BTC paid out to the wallet, two fees of DFX in CHF. */
export const BUY: HistoryEntryDetail = {
  id: 'd-B1',
  kind: 'buy',
  state: 'completed',
  time: '2026-11-30T10:00:00.000Z',
  legs: [{ assetId: 'Bitcoin:BTC', amount: '0.00136', direction: 'in' }],
  fiatLegs: [{ currency: 'CHF', amount: '100', direction: 'out' }],
  chainTxIds: [{ networkId: 'Bitcoin', txId: PAYOUT_TXID }],
  dfxReference: 'B1',
  fees: [
    { kind: 'dfx', amount: '1.25', currency: 'CHF' },
    { kind: 'payoutNetwork', amount: '0.5', currency: 'CHF' },
  ],
  rates: [
    { from: 'CHF', to: 'Bitcoin:BTC', rate: '72000', kind: 'exchange' },
    { from: 'CHF', to: 'Bitcoin:BTC', rate: '73529.41', kind: 'final' },
  ],
  paymentMethod: 'bank',
  times: {
    created: '2026-11-30T10:00:00.000Z',
    updated: '2026-11-30T11:00:00.000Z',
    completed: '2026-11-30T11:00:00.000Z',
  },
  chainTransactions: [
    {
      networkId: 'Bitcoin',
      txId: PAYOUT_TXID,
      direction: 'in',
      assetId: 'Bitcoin:BTC',
      amount: '0.00136',
      synced: true,
      confirmed: true,
      blockTime: '2026-11-30T11:00:00.000Z',
    },
  ],
  dfx: { uid: 'B1', state: 'Completed', reason: null },
};

/** A completed sell of 0.002 BTC from the wallet for 140 EUR, with the wallet's network fee of its pay-in. */
export const SELL: HistoryEntryDetail = {
  id: 'd-S1',
  kind: 'sell',
  state: 'completed',
  time: '2026-11-29T08:00:00.000Z',
  legs: [{ assetId: 'Bitcoin:BTC', amount: '0.002', direction: 'out' }],
  fiatLegs: [{ currency: 'EUR', amount: '140', direction: 'in' }],
  chainTxIds: [{ networkId: 'Bitcoin', txId: PAYIN_TXID }],
  dfxReference: 'S1',
  fees: [
    { kind: 'network', amount: '0.000005', assetId: 'Bitcoin:BTC' },
    { kind: 'dfx', amount: '0.00002', assetId: 'Bitcoin:BTC' },
  ],
  rates: [{ from: 'Bitcoin:BTC', to: 'EUR', rate: '0.0000142857', kind: 'exchange' }],
  paymentMethod: 'bank',
  times: {
    created: '2026-11-29T08:00:00.000Z',
    updated: '2026-11-29T09:00:00.000Z',
    completed: '2026-11-29T09:00:00.000Z',
  },
  chainTransactions: [
    {
      networkId: 'Bitcoin',
      txId: PAYIN_TXID,
      direction: 'out',
      assetId: 'Bitcoin:BTC',
      amount: '0.002',
      synced: true,
      confirmed: true,
      blockTime: '2026-11-29T08:10:00.000Z',
    },
  ],
  dfx: { uid: 'S1', state: 'Completed', reason: null },
};

/** A completed swap of 0.01 BTC into 0.30125 ETH; the ETH payout is only reported by DFX. */
export const SWAP: HistoryEntryDetail = {
  id: 'd-W1',
  kind: 'swap',
  state: 'completed',
  time: '2026-11-28T08:00:00.000Z',
  legs: [
    { assetId: 'Bitcoin:BTC', amount: '0.01', direction: 'out' },
    { assetId: 'Ethereum:ETH', amount: '0.30125', direction: 'in' },
  ],
  fiatLegs: [],
  chainTxIds: [
    { networkId: 'Bitcoin', txId: PAYIN_TXID },
    { networkId: 'Ethereum', txId: '0x' + 'c3'.repeat(32) },
  ],
  dfxReference: 'W1',
  fees: [{ kind: 'dfx', amount: '0.0001', assetId: 'Bitcoin:BTC' }],
  rates: [{ from: 'Bitcoin:BTC', to: 'Ethereum:ETH', rate: '30.125', kind: 'exchange' }],
  paymentMethod: 'crypto',
  times: {
    created: '2026-11-28T08:00:00.000Z',
    updated: '2026-11-28T09:00:00.000Z',
    completed: '2026-11-28T09:00:00.000Z',
  },
  chainTransactions: [
    {
      networkId: 'Bitcoin',
      txId: PAYIN_TXID,
      direction: 'out',
      assetId: 'Bitcoin:BTC',
      amount: '0.01',
      synced: true,
      confirmed: true,
      blockTime: null,
    },
    {
      networkId: 'Ethereum',
      txId: '0x' + 'c3'.repeat(32),
      direction: 'in',
      assetId: 'Ethereum:ETH',
      amount: null,
      synced: false,
      confirmed: false,
      blockTime: null,
    },
  ],
  dfx: { uid: 'W1', state: 'Completed', reason: null },
};

/** A buy that went back: 100 CHF paid, 99 CHF returned to the bank account. */
export const RETURNED: HistoryEntryDetail = {
  ...BUY,
  id: 'd-R1',
  state: 'returned',
  legs: [],
  fiatLegs: [
    { currency: 'CHF', amount: '100', direction: 'out' },
    { currency: 'CHF', amount: '99', direction: 'in' },
  ],
  chainTxIds: [],
  chainTransactions: [],
  dfxReference: 'R1',
  fees: [{ kind: 'bank', amount: '1', currency: 'CHF' }],
  rates: [],
  times: { created: '2026-11-27T08:00:00.000Z', updated: '2026-11-27T08:00:00.000Z', completed: null },
  dfx: { uid: 'R1', state: 'Returned', reason: 'NameMismatch' },
};

/** A buy that waits for the payment. */
export const PENDING: HistoryEntryDetail = {
  ...BUY,
  id: 'd-P1',
  state: 'pending',
  legs: [],
  chainTxIds: [],
  chainTransactions: [],
  fees: [],
  times: { created: '2026-12-01T08:00:00.000Z', updated: '2026-12-01T08:00:00.000Z', completed: null },
  dfx: { uid: 'P1', state: 'WaitingForPayment', reason: null },
};

/** An unassigned bank deposit of 50 CHF. */
export const DEPOSIT: HistoryEntryDetail = {
  ...PENDING,
  id: 'd-D1',
  kind: 'deposit',
  state: 'unassigned',
  fiatLegs: [{ currency: 'CHF', amount: '50', direction: 'in' }],
  rates: [],
  dfxReference: 'D1',
  dfx: { uid: 'D1', state: 'Unassigned', reason: null },
};

/** A completed referral reward of 0.0001 BTC without a rate of DFX. */
export const REFERRAL: HistoryEntryDetail = {
  ...BUY,
  id: 'd-F1',
  kind: 'referral',
  legs: [{ assetId: 'Bitcoin:BTC', amount: '0.0001', direction: 'in' }],
  fiatLegs: [],
  fees: [],
  rates: [],
  paymentMethod: 'crypto',
  dfxReference: 'F1',
  dfx: { uid: 'F1', state: 'Completed', reason: null },
};

/** A chain transaction of the wallet without a DFX transaction: a payment it received. */
export const RECEIVE: HistoryEntryDetail = {
  id: `c-Bitcoin-${PAYOUT_TXID}`,
  kind: 'receive',
  state: 'completed',
  time: '2026-11-26T08:00:00.000Z',
  legs: [{ assetId: 'Bitcoin:BTC', amount: '0.005', direction: 'in' }],
  fiatLegs: [],
  chainTxIds: [{ networkId: 'Bitcoin', txId: PAYOUT_TXID }],
  dfxReference: null,
  fees: [],
  rates: [],
  paymentMethod: null,
  times: {
    created: '2026-11-26T08:00:00.000Z',
    updated: '2026-11-26T08:00:00.000Z',
    completed: '2026-11-26T08:00:00.000Z',
  },
  chainTransactions: [
    {
      networkId: 'Bitcoin',
      txId: PAYOUT_TXID,
      direction: 'in',
      assetId: 'Bitcoin:BTC',
      amount: '0.005',
      synced: true,
      confirmed: true,
      blockTime: '2026-11-26T08:00:00.000Z',
    },
  ],
  dfx: null,
};

/** A payment the wallet sent, with its network fee. */
export const SEND: HistoryEntryDetail = {
  ...RECEIVE,
  id: `c-Bitcoin-${PAYIN_TXID}`,
  kind: 'send',
  legs: [{ assetId: 'Bitcoin:BTC', amount: '0.003', direction: 'out' }],
  chainTxIds: [{ networkId: 'Bitcoin', txId: PAYIN_TXID }],
  fees: [{ kind: 'network', amount: '0.00001', assetId: 'Bitcoin:BTC' }],
  chainTransactions: [{ ...RECEIVE.chainTransactions[0], txId: PAYIN_TXID, direction: 'out', amount: '0.003' }],
};

/** A completed bank payout of 250 CHF from the fiat balance of the linked DFX account, reserved, then sent. */
export const FIAT_PAYOUT: HistoryEntryDetail = {
  id: 'f-PAYOUT_PO1_hash',
  kind: 'payout',
  state: 'completed',
  time: '2026-12-02T08:00:00.000Z',
  legs: [],
  fiatLegs: [{ currency: 'CHF', amount: '250.00', direction: 'out' }],
  chainTxIds: [],
  dfxReference: 'PO1',
  fees: [],
  rates: [],
  paymentMethod: 'bank',
  times: {
    created: '2026-12-02T08:00:00.000Z',
    updated: '2026-12-02T09:00:00.000Z',
    completed: '2026-12-02T09:00:00.000Z',
  },
  chainTransactions: [],
  dfx: null,
  fiatMovements: [
    {
      id: 'q1',
      type: 'PayoutReserved',
      currency: 'CHF',
      amount: '250.00',
      direction: 'out',
      time: '2026-12-02T08:00:00.000Z',
    },
    {
      id: 'q2',
      type: 'PayoutSent',
      currency: 'CHF',
      amount: '250.00',
      direction: 'out',
      time: '2026-12-02T09:00:00.000Z',
    },
  ],
};

/** A completed deposit of 80 EUR to the fiat balance, without an order. */
export const FIAT_DEPOSIT: HistoryEntryDetail = {
  ...FIAT_PAYOUT,
  id: 'f-DEPOSIT_d1_hash',
  kind: 'deposit',
  fiatLegs: [{ currency: 'EUR', amount: '80.00', direction: 'in' }],
  dfxReference: null,
  times: {
    created: '2026-12-01T08:00:00.000Z',
    updated: '2026-12-01T08:00:00.000Z',
    completed: '2026-12-01T08:00:00.000Z',
  },
  time: '2026-12-01T08:00:00.000Z',
  fiatMovements: [
    {
      id: 'd1',
      type: 'DepositCredited',
      currency: 'EUR',
      amount: '80.00',
      direction: 'in',
      time: '2026-12-01T08:00:00.000Z',
    },
  ],
};

/** A completed buy from the fiat balance (30 EUR) that the history shows without a DFX business transaction. */
export const FIAT_BUY: HistoryEntryDetail = {
  ...FIAT_DEPOSIT,
  id: 'f-BUY_o1_hash',
  kind: 'buy',
  fiatLegs: [{ currency: 'EUR', amount: '30.00', direction: 'out' }],
  dfxReference: 'o1',
  paymentMethod: null,
  fiatMovements: [],
};

/** Sale proceeds of 45.50 EUR credited to the fiat balance. */
export const FIAT_SALE: HistoryEntryDetail = {
  ...FIAT_BUY,
  id: 'f-SALE_p1_hash',
  kind: 'sell',
  fiatLegs: [{ currency: 'EUR', amount: '45.50', direction: 'in' }],
  dfxReference: 'S9',
};

/** A transfer between the wallet's own addresses, with its network fee. */
export const SELF: HistoryEntryDetail = {
  ...SEND,
  id: `c-Bitcoin-${'d4'.repeat(32)}`,
  kind: 'self',
  legs: [],
  chainTxIds: [{ networkId: 'Bitcoin', txId: 'd4'.repeat(32) }],
  fees: [{ kind: 'network', amount: '0.000002', assetId: 'Bitcoin:BTC' }],
  chainTransactions: [{ ...RECEIVE.chainTransactions[0], txId: 'd4'.repeat(32), direction: 'self', amount: '0' }],
};
