import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { BusinessReceiptService } from '../../src/business-receipts/business-receipt.service';
import { BusinessReceiptStore } from '../../src/business-receipts/business-receipt.store';
import type { WalletFamilies } from '../../src/config/wallet-families';
import type { WalletNetwork } from '../../src/config/wallet-networks';
import { DfxHistoryService } from '../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../src/dfx-history/dfx-history.store';
import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { historyEntries } from '../../src/dfx-history/history-source';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';

// README.md "Swap", "A swap in the history": which stored history the readers answer in each position of the switch
// `dfxSwap`, and that a payment of a swap that moved coins is never dropped for what it was swapped into. The tests set
// the switch themselves.
const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const TXID = '51'.repeat(32);
const AT = '2026-12-15T10:00:00.000Z';
const OUT = { assetId: 'Bitcoin:BTC', amount: '0.00026', direction: 'out' as const };
const ETH = { assetId: 'Ethereum:ETH', amount: '0.0123', direction: 'in' as const, estimated: true as const };
const NETWORK_FEE = { kind: 'network' as const, amount: '0.00000043', assetId: 'Bitcoin:BTC' };

const swap = (more: Partial<HistoryEntryDetail> = {}): HistoryEntryDetail => ({
  id: 'd-S1',
  kind: 'swap',
  state: 'processing',
  time: AT,
  legs: [OUT, ETH],
  fiatLegs: [],
  chainTxIds: [{ networkId: 'Bitcoin', txId: TXID }],
  dfxReference: 'S1',
  fees: [NETWORK_FEE],
  rates: [{ from: 'Bitcoin:BTC', to: 'Ethereum:ETH', rate: '30', kind: 'exchange' }],
  paymentMethod: 'crypto',
  times: { created: AT, updated: AT, completed: null },
  chainTransactions: [
    {
      networkId: 'Bitcoin',
      txId: TXID,
      direction: 'out',
      assetId: 'Bitcoin:BTC',
      amount: '0.00026',
      synced: true,
      confirmed: true,
      blockTime: AT,
    },
  ],
  dfx: { uid: 'S1', state: 'Processing', reason: null },
  ...more,
});

/** The swap once DFX paid it out on Ethereum. */
const paidOut = swap({
  state: 'completed',
  legs: [OUT, { ...ETH, estimated: undefined }],
  chainTxIds: [
    { networkId: 'Bitcoin', txId: TXID },
    { networkId: 'Ethereum', txId: '0xpayout' },
  ],
  chainTransactions: [
    ...swap().chainTransactions,
    {
      networkId: 'Ethereum',
      txId: '0xpayout',
      direction: 'in',
      assetId: 'Ethereum:ETH',
      amount: '0.0123',
      synced: false,
      confirmed: false,
      blockTime: null,
    },
  ],
});

const SPARK_OUT = { assetId: 'Spark:BTC', amount: '0.0002', direction: 'out' as const };
/** A swap the Spark wallet paid over Lightning. */
const sparkPaid = swap({
  id: 'd-S2',
  legs: [SPARK_OUT, ETH],
  chainTxIds: [],
  chainTransactions: [],
  fees: [{ kind: 'network', amount: '0.00000007', assetId: 'Spark:BTC' }],
  spark: { paymentId: 'p-1', method: 'lightning', invoice: null, address: null, description: null },
});

const without = (...networks: WalletNetwork[]) =>
  networksWith(Object.fromEntries(networks.map((network) => [network, false])));

describe('a swap in the history while a network it names is off', () => {
  // The target, the paid network and the rail of the Spark wallet: README.md "Wallet networks", the history is the
  // account's own record.
  it.each<WalletNetwork[]>([['Ethereum'], ['Bitcoin'], ['Spark', 'Lightning']])(
    'stays whole in the list and the detail while %s is off',
    async (...off) => {
      const stored = [paidOut, sparkPaid];
      const store = {
        page: async () => ({
          entries: stored.map(({ id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference }) => {
            return { id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference };
          }),
          networkParts: stored.map(({ rates, fees, chainTransactions }) => ({ rates, fees, chainTransactions })),
          matchedAt: null,
        }),
        entry: async (_account: string, id: string) => stored.find((entry) => entry.id === id),
      };
      const service = new DfxHistoryService(
        store as unknown as DfxHistoryStore,
        { get: () => undefined } as unknown as ConfigService,
        without(...off),
      );
      const { entries } = await service.page(ACCOUNT, undefined, undefined);
      expect(entries.map(({ id, legs }) => ({ id, legs }))).toEqual(stored.map(({ id, legs }) => ({ id, legs })));
      await expect(service.entry(ACCOUNT, 'd-S1')).resolves.toEqual(paidOut);
      await expect(service.entry(ACCOUNT, 'd-S2')).resolves.toEqual(sparkPaid);
    },
  );

  it.each([true, false])('exports a completed swap with its debit while dfxSwap is %s', async (dfxSwap) => {
    const store = { completed: async () => [{ entry: paidOut, eurPrice: null, fiatEurPrices: {} }] };
    const receipts = new BusinessReceiptService(
      store as unknown as BusinessReceiptStore,
      {} as never,
      featuresWith({ dfxSwap }),
      {} as WalletFamilies,
      without('Ethereum'),
    );
    const { csv } = await receipts.cointracking(ACCOUNT, undefined);
    expect(csv.trim().split('\n')).toHaveLength(2);
    expect(csv).toContain('0.00026');
    expect(csv).toContain('0.0123');
  });
});

describe('which stored history is read', () => {
  const SWAP_TABLE = '"wallet_history_swap_entry"';
  const PLAIN_TABLE = '"wallet_history_entry"';

  it('off: only the history without the feature; on: the one with the swaps where the account has one', () => {
    expect(historyEntries(false)).toBe(PLAIN_TABLE);
    expect(historyEntries(true)).toContain(SWAP_TABLE);
    expect(historyEntries(true)).toContain(PLAIN_TABLE);
  });

  it.each([true, false])('every reader follows its own switch, without a new match (dfxSwap %s)', async (dfxSwap) => {
    const sql: string[] = [];
    const query = async (text: string) => {
      sql.push(text);
      return text.includes('"wallet_history_id"') ? [{ entry_key: `c-Bitcoin-${TXID}` }] : [];
    };
    const runner = { query, connect: async () => undefined, release: async () => undefined };
    const db = { query, createQueryRunner: () => runner } as unknown as DataSource;
    const features = featuresWith({ dfxSwap });
    const history = new DfxHistoryStore(db, features);
    const receipts = new BusinessReceiptStore(db, features);
    for (const read of [
      () => history.page(ACCOUNT, null, 10),
      () => history.entry(ACCOUNT, 'd-S1'),
      () => receipts.read(ACCOUNT, 'd-S1', 'chf'),
      () => receipts.completed(ACCOUNT),
      () => new HistoryIds(db, features).entryId(ACCOUNT, 'h-AAAAAAAAAAAAAAAAAAAAAA'),
    ]) {
      sql.length = 0;
      await read();
      const reads = sql.filter((text) => text.includes(PLAIN_TABLE));
      expect(reads).toHaveLength(1);
      expect(reads[0].includes(SWAP_TABLE)).toBe(dfxSwap);
    }
  });

  it('a reader without the features answers the history without the swaps', async () => {
    const query = jest.fn(async (_sql: string) => []);
    await new DfxHistoryStore({ query } as unknown as DataSource).entry(ACCOUNT, 'd-S1');
    expect(query.mock.calls[0][0]).not.toContain(SWAP_TABLE);
  });
});
