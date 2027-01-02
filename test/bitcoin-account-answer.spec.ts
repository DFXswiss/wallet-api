import { AuthenticatedRequest } from '../src/auth/session.guard';
import { AccountLimiter } from '../src/bitcoin/account-limiter';
import { BitcoinSendService } from '../src/bitcoin/bitcoin-send.service';
import { BitcoinController } from '../src/bitcoin/bitcoin.controller';
import { ChainService } from '../src/bitcoin/chain/chain.service';
import { DataSource } from 'typeorm';
import { HistoryIds, chainEntryKey } from '../src/dfx-history/history-ids';
import { featuresWith } from './wallet-features.fixtures';

const QUEUED = { prepareId: 'p-1', txid: 'ab'.repeat(32), status: 'queued' };
const HISTORY_ROW = { txid: 'cd'.repeat(32), confirmed: true, direction: 'incoming' };

/** HistoryIds over a map of chain keys to ids, without a database. */
function historyIdsOf(enabled: boolean): HistoryIds {
  const db = { query: jest.fn() };
  const ids = new HistoryIds(db as unknown as DataSource, featuresWith({ opaqueHistoryIds: enabled }));
  jest
    .spyOn(ids, 'ids')
    .mockImplementation(async (_account, keys) => new Map(keys.map((key) => [key, `h-${key.slice(-22)}`])));
  return ids;
}

function setup(
  receive?: object,
  wallet: { importId: string | null } = { importId: null },
  historyIds?: HistoryIds,
  history = [HISTORY_ROW],
) {
  const db = { query: jest.fn() };
  const reads = { unspentOf: jest.fn(async (): Promise<object[]> => []) };
  const chain = {
    account: jest.fn(
      async (
        _account: string,
        _blockchain: string,
        _dto: unknown,
        alongside: (db: unknown, selected: { importId: string | null }, view: unknown, reads: unknown) => unknown,
      ) => {
        const view = { blockchain: 'BitcoinRegtest', complete: true, history };
        return { ...view, alongside: await alongside(db, wallet, view, reads), ...(receive ? { receive } : {}) };
      },
    ),
  };
  const send = {
    outgoing: jest.fn(async () => [QUEUED]),
    unresolved: jest.fn(async () => QUEUED),
    // Feature bitcoinSpeedUp: the history rows as they are (the switch is off here).
    historyWithSpeedUp: jest.fn((view: unknown) => view),
    speedUpReservations: jest.fn(async (): Promise<ReadonlySet<string> | undefined> => undefined),
    speedUpParents: jest.fn(async (): Promise<object | undefined> => undefined),
    // README.md "Sales": no sale unless a test names one.
    sales: jest.fn(async (): Promise<Map<string, unknown>> => new Map()),
    // README.md "Swap": no swap unless a test names one.
    swaps: jest.fn(async (): Promise<Map<string, unknown>> => new Map()),
  };
  const controller = new BitcoinController(
    chain as unknown as ChainService,
    send as unknown as BitcoinSendService,
    { take: jest.fn() } as unknown as AccountLimiter,
    historyIds,
  );
  return { controller, chain, send, db, reads, request: { walletAccountId: 'acc' } as AuthenticatedRequest };
}

describe('POST account answer', () => {
  it('answers the outgoing transactions and the unresolved payment, read on the snapshot of the view', async () => {
    const { controller, send, db, request } = setup();
    await expect(controller.account(request, 'BitcoinRegtest', { addresses: ['a'] })).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      complete: true,
      history: [HISTORY_ROW],
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
    });
    expect(send.outgoing).toHaveBeenCalledWith('acc', 'BitcoinRegtest', null, db);
    expect(send.unresolved).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
  });

  it('reads the reservations of the speed-up on the same snapshot and hands them to the history, not to the answer', async () => {
    const { controller, send, db, request } = setup();
    const reserved = new Set(['ab'.repeat(32) + ':0']);
    send.speedUpReservations.mockResolvedValueOnce(reserved);
    // What the incoming route reads of the parents of the history, read for the history rows of the view.
    const parents = {
      stale: new Set<string>(),
      tooManyAncestors: new Set<string>(),
      ancestryUnknown: new Set([HISTORY_ROW.txid]),
    };
    send.speedUpParents.mockResolvedValueOnce(parents);
    const answer = await controller.account(request, 'BitcoinRegtest', { addresses: ['a'] });
    expect(answer).not.toHaveProperty('reserved');
    expect(answer).not.toHaveProperty('parents');
    expect(send.speedUpReservations).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
    expect(send.speedUpParents).toHaveBeenCalledWith(
      'BitcoinRegtest',
      expect.objectContaining({ history: [HISTORY_ROW] }),
      db,
    );
    expect(send.historyWithSpeedUp).toHaveBeenCalledWith(expect.anything(), [QUEUED], reserved, parents);
  });

  it('asks for an unspent output of each unconfirmed row, only for the speed-up, and keeps the page of the answer', async () => {
    const open = { ...HISTORY_ROW, txid: 'ef'.repeat(32), confirmed: false };
    const { controller, send, reads, request } = setup(undefined, undefined, undefined, [open, HISTORY_ROW]);
    await controller.account(request, 'BitcoinRegtest', { addresses: ['a'] });
    expect(reads.unspentOf).not.toHaveBeenCalled();
    const reserved = new Set<string>();
    const coin = { txid: open.txid, vout: 7, confirmed: false };
    send.speedUpReservations.mockResolvedValueOnce(reserved);
    reads.unspentOf.mockResolvedValueOnce([coin]);
    const answer = await controller.account(request, 'BitcoinRegtest', { addresses: ['a'] });
    expect(reads.unspentOf.mock.calls).toEqual([[[open.txid], reserved]]);
    const rows = { history: [open, HISTORY_ROW], utxos: [coin] };
    expect(send.historyWithSpeedUp).toHaveBeenLastCalledWith(rows, [QUEUED], reserved, undefined);
    expect(answer).not.toHaveProperty('coins');
    expect(answer).not.toHaveProperty('utxos');
  });

  it('names the sale on the history row of its payment, read on the same snapshot and not answered itself', async () => {
    const { controller, send, db, request } = setup();
    const sale = { currency: 'EUR', amount: '10.53', payoutAccount: 'CH…2957' };
    send.sales.mockResolvedValueOnce(new Map([[HISTORY_ROW.txid, sale]]));
    const answer = await controller.account(request, 'BitcoinRegtest', { addresses: ['a'] });
    expect(answer).not.toHaveProperty('sales');
    expect(answer.history).toEqual([{ ...HISTORY_ROW, sale }]);
    expect(send.sales).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
  });

  it('names the swap on the history row of its payment, read on the same snapshot and not answered itself', async () => {
    const { controller, send, db, request } = setup();
    const swap = { orderUid: 'Q1', targetAssetId: 'Ethereum:ETH', targetAmount: '0.1' };
    send.swaps.mockResolvedValueOnce(new Map([[HISTORY_ROW.txid, swap]]));
    const answer = await controller.account(request, 'BitcoinRegtest', { addresses: ['a'] });
    expect(answer).not.toHaveProperty('swaps');
    expect(answer.history).toEqual([{ ...HISTORY_ROW, swap }]);
    expect(send.swaps).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
  });

  it("answers the outgoing transactions of the imported seed the view shows, and the account's unresolved payment", async () => {
    const importId = '11111111-1111-4111-8111-111111111111';
    const { controller, send, db, request } = setup(undefined, { importId });
    await expect(controller.account(request, 'BitcoinRegtest', { importId })).resolves.toMatchObject({
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
    });
    // A queued payment of any wallet of the account refuses the next prepare, so the view names it whatever it shows.
    expect(send.outgoing).toHaveBeenCalledWith('acc', 'BitcoinRegtest', importId, db);
    expect(send.unresolved).toHaveBeenCalledWith('acc', 'BitcoinRegtest', db);
  });

  it('adds the receive index, address, and reuse of the receive scan, without its window detail', async () => {
    const { controller, request } = setup({
      receiveIndex: 3,
      receiveAddress: 'r3',
      receiveAddressReused: false,
      windowComplete: true,
    });
    await expect(controller.account(request, 'BitcoinRegtest', { receiveAddresses: ['r0'] })).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      complete: true,
      history: [HISTORY_ROW],
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
      receiveIndex: 3,
      receiveAddress: 'r3',
      receiveAddressReused: false,
    });
  });

  it('names the entry of every row and payment by historyId while opaqueHistoryIds is on', async () => {
    const historyId = (txid: string) => `h-${chainEntryKey('BitcoinRegtest', txid).slice(-22)}`;
    const { controller, request } = setup(
      { receiveIndex: 1, receiveAddress: 'r1', receiveAddressReused: false },
      undefined,
      historyIdsOf(true),
    );
    await expect(controller.account(request, 'BitcoinRegtest', { receiveAddresses: ['r0'] })).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      complete: true,
      history: [{ ...HISTORY_ROW, historyId: historyId(HISTORY_ROW.txid) }],
      outgoing: [{ ...QUEUED, historyId: historyId(QUEUED.txid) }],
      unresolvedPayment: { ...QUEUED, historyId: historyId(QUEUED.txid) },
      receiveIndex: 1,
      receiveAddress: 'r1',
      receiveAddressReused: false,
    });
  });

  it('answers without historyId while opaqueHistoryIds is off', async () => {
    const historyIds = historyIdsOf(false);
    const { controller, request } = setup(undefined, undefined, historyIds);
    await expect(controller.account(request, 'BitcoinRegtest', {})).resolves.toEqual({
      blockchain: 'BitcoinRegtest',
      complete: true,
      history: [HISTORY_ROW],
      outgoing: [QUEUED],
      unresolvedPayment: QUEUED,
    });
    expect(historyIds.ids).not.toHaveBeenCalled();
  });
});
