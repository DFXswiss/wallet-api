import { buildChainAccountView } from '../../src/bitcoin/chain/chain-account';
import type { AddressRow, HistoryRow, TipRow } from '../../src/bitcoin/chain/chain.store';
import { fundingTx, spendTx, testAccount } from '../sync/support/chain-fixtures';

const account = testAccount(Buffer.alloc(32, 5));
const A = account.address(0, 0);
const B = account.address(1, 0);
const OTHER = testAccount(Buffer.alloc(32, 6)).address(0, 0);

const tip: TipRow = { height: 110, hash: 'aa'.repeat(32), nodeHeight: 111, syncedAt: new Date('2026-12-01T10:00:00Z') };

function row(address: string, extra: Partial<AddressRow> = {}): AddressRow {
  return {
    address,
    status: 'synced',
    syncedAt: new Date('2026-12-01T10:00:00Z'),
    syncedTipHeight: 110,
    confirmedBalance: 0,
    unconfirmedBalance: 0,
    txCount: 0,
    ...extra,
  };
}

// A payment of 10 000 to A, then a spend from A: 6 000 to OTHER, 3 000 change to B, 1 000 fee; then a transfer of
// B's 3 000 to A (all own, fee 500).
const funding = fundingTx([[A, 10_000n]]);
const spend = spendTx(funding, 0, 10_000n, account.key(0, 0), [
  [OTHER, 6_000n],
  [B, 3_000n],
]);
const transfer = spendTx(spend, 1, 3_000n, account.key(1, 0), [[A, 2_500n]]);
const strip = (hex: string) => hex; // the analysis accepts the witness form as well

function history(): HistoryRow[] {
  return [
    {
      txid: funding.txid,
      address: A,
      received: 10_000,
      sent: 0,
      blockHeight: 100,
      blockTime: new Date(1_700_000_000_000),
      fee: null,
      rawHex: strip(funding.hex),
    },
    {
      txid: spend.txid,
      address: A,
      received: 0,
      sent: 10_000,
      blockHeight: 105,
      blockTime: new Date(1_700_000_600_000),
      fee: 1_000,
      rawHex: strip(spend.hex),
    },
    {
      txid: spend.txid,
      address: B,
      received: 3_000,
      sent: 0,
      blockHeight: 105,
      blockTime: new Date(1_700_000_600_000),
      fee: 1_000,
      rawHex: strip(spend.hex),
    },
    {
      txid: transfer.txid,
      address: B,
      received: 0,
      sent: 3_000,
      blockHeight: null,
      blockTime: null,
      fee: 500,
      rawHex: strip(transfer.hex),
    },
    {
      txid: transfer.txid,
      address: A,
      received: 2_500,
      sent: 0,
      blockHeight: null,
      blockTime: null,
      fee: 500,
      rawHex: strip(transfer.hex),
    },
  ];
}

describe('account view from the database', () => {
  it('builds balances, unspent outputs, and history with directions, and marks it complete', () => {
    const view = buildChainAccountView({
      blockchain: 'BitcoinRegtest',
      addresses: [A, B],
      tip,
      rows: [
        row(A, { confirmedBalance: 0, unconfirmedBalance: 2_500, txCount: 3 }),
        row(B, {
          confirmedBalance: 3_000,
          unconfirmedBalance: -3_000,
          txCount: 2,
          syncedAt: new Date('2026-12-01T09:59:00Z'),
        }),
      ],
      utxos: [
        { txid: transfer.txid, vout: 0, address: A, value: 2_500, blockHeight: null },
        { txid: 'bb'.repeat(32), vout: 1, address: A, value: 1, blockHeight: 100 },
        { txid: 'bb'.repeat(32), vout: 0, address: A, value: 1, blockHeight: 100 },
        { txid: 'aa'.repeat(32), vout: 0, address: B, value: 1, blockHeight: 100 },
        { txid: 'cc'.repeat(32), vout: 0, address: B, value: 1, blockHeight: 101 },
      ],
      history: history(),
      historyLimit: 50,
    });
    expect(view.balance).toEqual({ confirmed: 3_000, unconfirmed: -500, total: 2_500 });
    expect(view.addresses).toEqual([
      { address: A, confirmed: 0, unconfirmed: 2_500, total: 2_500, txCount: 3, used: true, syncing: false },
      { address: B, confirmed: 3_000, unconfirmed: -3_000, total: 0, txCount: 2, used: true, syncing: false },
    ]);
    expect(view.utxos.map((utxo) => [utxo.txid.slice(0, 2), utxo.vout, utxo.confirmations])).toEqual([
      [transfer.txid.slice(0, 2), 0, 0],
      ['cc', 0, 10],
      ['aa', 0, 11],
      ['bb', 0, 11],
      ['bb', 1, 11],
    ]);
    expect(view.history).toEqual([
      {
        txid: transfer.txid,
        confirmed: false,
        height: null,
        time: null,
        confirmations: 0,
        netAmount: -500,
        fee: 500,
        direction: 'self',
      },
      {
        txid: spend.txid,
        confirmed: true,
        height: 105,
        time: 1_700_000_600,
        confirmations: 6,
        netAmount: -7_000,
        fee: 1_000,
        direction: 'outgoing',
      },
      {
        txid: funding.txid,
        confirmed: true,
        height: 100,
        time: 1_700_000_000,
        confirmations: 11,
        netAmount: 10_000,
        fee: 0,
        direction: 'incoming',
      },
    ]);
    expect(view).toMatchObject({
      blockchain: 'BitcoinRegtest',
      tipHeight: 110,
      historyLimit: 50,
      historyComplete: true,
      complete: true,
      syncedAt: '2026-12-01T09:59:00.000Z',
    });
  });

  it('cuts the history at the limit and orders transactions of the same height by txid', () => {
    const rows = history().filter((entry) => entry.txid !== transfer.txid);
    const same = rows.map((entry) => ({ ...entry, blockHeight: 100 }));
    const view = buildChainAccountView({
      blockchain: 'Bitcoin',
      addresses: [A, B],
      tip,
      rows: [row(A), row(B)],
      utxos: [],
      history: same,
      historyLimit: 1,
    });
    expect(view.history).toHaveLength(1);
    expect(view.history[0].txid).toBe([funding.txid, spend.txid].sort()[0]);
    expect(view.historyComplete).toBe(false);
  });

  it('is not complete while an address syncs, lags the tip, or is unknown, or while the index lags', () => {
    const base = { blockchain: 'Bitcoin', addresses: [A], tip, utxos: [], history: [], historyLimit: 50 };
    expect(buildChainAccountView({ ...base, rows: [row(A, { status: 'pending', syncedAt: null })] })).toMatchObject({
      complete: false,
      syncedAt: null,
      addresses: [expect.objectContaining({ syncing: true })],
    });
    expect(buildChainAccountView({ ...base, rows: [row(A, { syncedTipHeight: 109 })] }).complete).toBe(false);
    expect(buildChainAccountView({ ...base, rows: [row(A, { syncedTipHeight: null })] }).complete).toBe(false);
    expect(buildChainAccountView({ ...base, rows: [] })).toMatchObject({
      complete: false,
      syncedAt: null,
      addresses: [{ address: A, confirmed: 0, unconfirmed: 0, total: 0, txCount: 0, used: false, syncing: true }],
    });
    expect(buildChainAccountView({ ...base, tip: { ...tip, nodeHeight: 113 }, rows: [row(A)] }).complete).toBe(false);
    expect(buildChainAccountView({ ...base, tip: { ...tip, nodeHeight: 112 }, rows: [row(A)] }).complete).toBe(true);
    expect(buildChainAccountView({ ...base, tip: { ...tip, nodeHeight: null }, rows: [row(A)] }).complete).toBe(false);
    expect(buildChainAccountView({ ...base, tip: undefined, rows: [row(A)] })).toMatchObject({
      tipHeight: 0,
      complete: false,
      syncedAt: null,
    });
    expect(buildChainAccountView({ ...base, addresses: [], rows: [] })).toMatchObject({
      complete: false,
      syncedAt: null,
    });
  });
});
