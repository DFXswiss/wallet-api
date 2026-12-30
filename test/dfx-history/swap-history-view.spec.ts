import type { ConfigService } from '@nestjs/config';
import type { DataSource } from 'typeorm';
import { BusinessReceiptService } from '../../src/business-receipts/business-receipt.service';
import { BusinessReceiptStore } from '../../src/business-receipts/business-receipt.store';
import type { WalletFamilies } from '../../src/config/wallet-families';
import type { WalletNetwork } from '../../src/config/wallet-networks';
import { answeredEntry } from '../../src/dfx-history/answered-entry';
import { DfxHistoryService } from '../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore } from '../../src/dfx-history/dfx-history.store';
import type { HistoryEntryDetail } from '../../src/dfx-history/history-entry';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { historyEntries } from '../../src/dfx-history/history-source';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { launchFamilies } from '../wallet-families.fixtures';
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
const NETWORK_OFF = { status: 403, code: 'WalletNetworkDisabled' };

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

const spark = (method: 'lightning' | 'spark') => ({
  paymentId: 'p-1',
  method,
  invoice: null,
  address: null,
  description: null,
});
const SPARK_OUT = { assetId: 'Spark:BTC', amount: '0.0002', direction: 'out' as const };

const without = (...networks: WalletNetwork[]) =>
  networksWith(Object.fromEntries(networks.map((network) => [network, false])));

describe('a swap whose target network is off', () => {
  it('keeps the debit and names nothing of the network that is off', () => {
    for (const entry of [swap(), paidOut]) {
      const shown = answeredEntry(without('Ethereum'), entry, true) as HistoryEntryDetail;
      expect(shown).toMatchObject({ id: 'd-S1', kind: 'swap', state: entry.state, legs: [OUT], fees: [NETWORK_FEE] });
      expect(shown.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID }]);
      expect(shown.chainTransactions.map((tx) => tx.networkId)).toEqual(['Bitcoin']);
      expect(shown.rates).toEqual([]);
      expect(JSON.stringify(shown)).not.toMatch(/Ethereum|0xpayout/);
    }
  });

  it('is answered whole while every network it names is on, as the same object', () => {
    const entry = swap();
    expect(answeredEntry(networksWith(), entry, true)).toBe(entry);
  });

  it('leaves out only what the policy of the history withholds: Polygon stays while the family evm is off', () => {
    const POL = { assetId: 'Polygon:POL', amount: '40', direction: 'in' as const };
    const POLYGON_TX = { networkId: 'Polygon', txId: '0xpolygon' };
    const familyOff = networksWith({ Polygon: false }, { families: launchFamilies() });
    const polygon = swap({ legs: [OUT, POL], chainTxIds: [...swap().chainTxIds, POLYGON_TX], rates: [] });
    expect(answeredEntry(familyOff, polygon, true)).toBe(polygon);
    // With a part on Ethereum the entry is trimmed, but only by that part.
    const mixed = { ...polygon, rates: swap().rates };
    const shown = answeredEntry(familyOff, mixed, true) as HistoryEntryDetail;
    expect(shown).toMatchObject({ legs: [OUT, POL], chainTxIds: polygon.chainTxIds, rates: [] });
    // With the family on the switch of the network decides.
    const switchedOff = answeredEntry(without('Polygon'), polygon, true) as HistoryEntryDetail;
    expect(switchedOff).toMatchObject({ legs: [OUT], chainTxIds: swap().chainTxIds });
  });

  it('is withheld as before while the feature is off, and so is every other kind', () => {
    expect(answeredEntry(without('Ethereum'), swap(), false)).toBeUndefined();
    expect(answeredEntry(without('Ethereum'), swap({ kind: 'sell' }), true)).toBeUndefined();
  });

  it('is withheld when nothing the wallet moved is on a network that is on', () => {
    expect(answeredEntry(without('Bitcoin'), swap(), true)).toBeUndefined();
    // An open swap of DFX the wallet has not paid: no coins moved.
    const open = swap({ legs: [ETH], chainTxIds: [], chainTransactions: [], fees: [] });
    expect(answeredEntry(without('Ethereum'), open, true)).toBeUndefined();
    // A transaction the wallet does not know proves no debit.
    const unknown = swap({ chainTransactions: swap().chainTransactions.map((tx) => ({ ...tx, synced: false })) });
    expect(answeredEntry(without('Ethereum'), unknown, true)).toBeUndefined();
  });

  it('keeps a payment of the Spark wallet by its rail', () => {
    const paid = swap({
      legs: [SPARK_OUT, ETH],
      chainTxIds: [],
      chainTransactions: [],
      fees: [{ kind: 'network', amount: '0.00000007', assetId: 'Spark:BTC' }],
      rates: [],
      spark: spark('lightning'),
    });
    expect(answeredEntry(without('Ethereum'), paid, true)).toMatchObject({
      legs: [SPARK_OUT],
      spark: { paymentId: 'p-1' },
    });
    expect(answeredEntry(without('Lightning'), paid, true)).toBeUndefined();
  });

  it('keeps the Bitcoin debit of a swap paid out to a Spark wallet that is off', () => {
    const entry = swap({
      legs: [OUT, { assetId: 'Spark:BTC', amount: '0.000258', direction: 'in' }],
      rates: [],
      spark: spark('spark'),
    });
    // Lightning stays on, so the asset `Spark:BTC` alone would still be answered.
    const shown = answeredEntry(without('Spark'), entry, true) as HistoryEntryDetail;
    expect(shown.legs).toEqual([OUT]);
    expect(shown).not.toHaveProperty('spark');
  });
});

describe('the history routes with such a swap', () => {
  function service(dfxSwap: boolean, entries: HistoryEntryDetail[]) {
    const store = {
      page: async () => ({
        entries: entries.map(({ id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference }) => {
          return { id, kind, state, time, legs, fiatLegs, chainTxIds, dfxReference };
        }),
        networkParts: entries.map(({ rates, fees, chainTransactions }) => {
          return { rates, fees, chainTransactions, spark: null };
        }),
        matchedAt: null,
      }),
      entry: async (_account: string, id: string) => entries.find((entry) => entry.id === id),
    };
    return new DfxHistoryService(
      store as unknown as DfxHistoryStore,
      { get: () => undefined } as unknown as ConfigService,
      without('Ethereum'),
      undefined,
      featuresWith({ dfxSwap }),
    );
  }

  it('on: the list and the detail answer the debit; the list carries no part of the detail', async () => {
    const on = service(true, [swap()]);
    const { entries } = await on.page(ACCOUNT, undefined, undefined);
    expect(entries).toEqual([
      {
        id: 'd-S1',
        kind: 'swap',
        state: 'processing',
        time: AT,
        legs: [OUT],
        fiatLegs: [],
        chainTxIds: [{ networkId: 'Bitcoin', txId: TXID }],
        dfxReference: 'S1',
      },
    ]);
    await expect(on.entry(ACCOUNT, 'd-S1')).resolves.toMatchObject({ legs: [OUT], rates: [] });
  });

  it('off: the network policy withholds the entry whole, as without the feature', async () => {
    const off = service(false, [swap()]);
    expect((await off.page(ACCOUNT, undefined, undefined)).entries).toEqual([]);
    expect(await walletCodeAsync(() => off.entry(ACCOUNT, 'd-S1'))).toEqual(NETWORK_OFF);
  });

  it.each([
    [true, 2],
    [false, 1],
  ])('exports the debit of a completed swap while dfxSwap is %s', async (dfxSwap, lines) => {
    const store = { completed: async () => [{ entry: paidOut, eurPrice: null, fiatEurPrices: {} }] };
    const receipts = new BusinessReceiptService(
      store as unknown as BusinessReceiptStore,
      {} as never,
      featuresWith({ dfxSwap }),
      {} as WalletFamilies,
      without('Ethereum'),
    );
    const { csv } = await receipts.cointracking(ACCOUNT, undefined);
    expect(csv.trim().split('\n')).toHaveLength(lines);
    expect(csv).not.toContain('ETH');
    expect(csv.includes('0.00026')).toBe(dfxSwap);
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
