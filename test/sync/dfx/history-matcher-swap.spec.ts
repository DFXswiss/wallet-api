import { decodeSparkAddress } from '../../../src/addresses/spark-address';
import { buildBusinessReceipt } from '../../../src/business-receipts/business-receipt';
import { cointrackingRows } from '../../../src/business-receipts/cointracking-export';
import type { HistoryEntryDetail } from '../../../src/dfx-history/history-entry';
import type { PaymentSwap } from '../../../src/swap/payment-swap';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import {
  ChainTx,
  MatchedEntry,
  StoredSparkPayment,
  matchHistories,
  matchHistory,
  sparkEntryId,
} from '../../../src/sync/dfx/history-matcher';
import { KEY_2G, VALID_SPARK_ADDRESS, sparkAddress } from '../../spark-address.fixtures';
import { OTHER_ADDRESS, OWN_ADDRESS, TXID, chainTx, dfxRow } from './fixtures';

// README.md "Swap": a payment of a swap through DFX is one `swap` entry from the first second, in every state, whether
// it pays or is paid out on Bitcoin, over Lightning or on Spark. The matcher reads no account and no key: it is the same
// for an account with `seedProtection` `prf` and one with `password`; the store tests run for both. The option `swap` is
// given only while the feature `dfxSwap` is on; the tests give it or leave it out themselves.
const IDENTITY = (decodeSparkAddress(VALID_SPARK_ADDRESS) as { identityPublicKey: string }).identityPublicKey;
const ON = { sparkIdentity: IDENTITY };
const ORDER = 'Q0000000000000201';
const TO_ETH: PaymentSwap = { orderUid: ORDER, targetAssetId: 'Ethereum:ETH', targetAmount: '0.0123' };
const TO_BTC: PaymentSwap = { orderUid: ORDER, targetAssetId: 'Bitcoin:BTC', targetAmount: '0.00019' };
const T = (time: string) => new Date(`2026-12-15T${time}.000Z`);
const HASH = 'ab'.repeat(32);
const TRANSFER = '019b1f00-0000-7000-8000-00000000000a';

/** A Bitcoin payment of 26,000 sats to the deposit address of the order, with 43 sats network fee. */
function bitcoinPayment(fields: Partial<ChainTx> = {}): ChainTx {
  return chainTx({
    txId: TXID(0x51),
    sent: 100_000n,
    received: 73_957n,
    fee: 43n,
    status: 'mempool',
    blockTime: null,
    seenAt: T('10:00:00'),
    swap: TO_ETH,
    ...fields,
  });
}

/** A Lightning payment of 20,000 sats to the invoice of the order, with 7 sats fee. */
function sparkPayment(fields: Partial<StoredSparkPayment> = {}): StoredSparkPayment {
  return {
    id: 'ln-1',
    direction: 'send',
    method: 'lightning',
    status: 'completed',
    amountSats: 20_000n,
    feeSats: 7n,
    paidAt: T('10:00:00'),
    updatedAt: T('10:00:05'),
    invoice: 'lnbc200u1pexample',
    address: null,
    description: null,
    paymentHash: HASH,
    swap: TO_BTC,
    ...fields,
  };
}

const received = (fields: Partial<StoredSparkPayment> = {}) =>
  sparkPayment({
    id: TRANSFER,
    direction: 'receive',
    method: 'spark',
    amountSats: 25_800n,
    feeSats: 0n,
    paidAt: T('10:30:00'),
    invoice: null,
    paymentHash: null,
    swap: null,
    ...fields,
  });

/** The swap Bitcoin -> Ethereum as DFX lists it once it has it. */
const bitcoinSwap = (fields: Partial<DfxRow> = {}) =>
  dfxRow({
    uid: 'S1',
    kind: 'swap',
    state: 'Processing',
    inputAmount: '0.00026',
    inputAsset: 'BTC',
    inputNetwork: 'Bitcoin',
    inputAddress: null,
    outputAsset: 'ETH',
    outputNetwork: 'Ethereum',
    orderUid: ORDER,
    createdAt: T('10:05:00'),
    ...fields,
  });

/** The swap Lightning -> Bitcoin. */
const lightningSwap = (fields: Partial<DfxRow> = {}) =>
  bitcoinSwap({
    inputAmount: '0.0002',
    inputNetwork: 'Lightning',
    outputAsset: 'BTC',
    outputNetwork: 'Bitcoin',
    ...fields,
  });

/** The swap Bitcoin -> Spark, whose payment DFX named. */
const swapToSpark = (fields: Partial<DfxRow> = {}) =>
  bitcoinSwap({
    inputTxId: TXID(0x51),
    outputAsset: 'BTC',
    outputNetwork: 'Spark',
    outputAmount: '0.000258',
    outputAddress: VALID_SPARK_ADDRESS,
    state: 'PayoutInProgress',
    ...fields,
  });

const units = (amount: string) => BigInt(Math.round(Number(amount) * 1e8));
const total = (amounts: string[]) => amounts.reduce((sum, amount) => sum + units(amount), 0n);

/**
 * What is wrong with a history as an account of the wallet's money: every payment and receipt that moved money is in it
 * exactly once, as an entry of its own or in the swaps it was joined with, with its real amount and its network fee, and
 * nothing leaves or comes back in Bitcoin that no payment of the wallet moved. A payout of DFX that has not arrived may
 * show (DFX's amount), and so may an estimate; neither is counted as a receipt.
 */
function faults(chain: ChainTx[], spark: StoredSparkPayment[], entries: MatchedEntry[]): string[] {
  const found: string[] = [];
  const check = (what: string, seen: unknown, expected: unknown) => {
    if (seen !== expected) {
      found.push(`${what}: ${String(seen)} instead of ${String(expected)}`);
    }
  };
  const legs = (of: MatchedEntry[], direction: string, asset: RegExp) =>
    total(
      of.flatMap(({ entry }) =>
        entry.legs
          .filter((leg) => leg.direction === direction && !leg.estimated && asset.test(leg.assetId))
          .map((leg) => leg.amount),
      ),
    );
  const fees = (of: MatchedEntry[]) =>
    total(of.flatMap(({ detail }) => detail.fees.filter((fee) => fee.kind === 'network').map((fee) => fee.amount)));
  const movements = [
    ...chain.map((tx) => {
      const fee = tx.sent > 0n ? (tx.fee ?? 0n) : 0n;
      const net = tx.received - tx.sent + fee;
      return {
        id: `c-${tx.networkId}-${tx.txId}`,
        in: (entry: MatchedEntry) => entry.entry.chainTxIds.some((ref) => ref.txId === tx.txId),
        asset: new RegExp(`^${tx.networkId}:BTC$`),
        net,
        fee,
      };
    }),
    ...spark.map((payment) => {
      const moved = payment.status !== 'failed';
      const sent = payment.direction === 'send';
      return {
        id: sparkEntryId(payment.id),
        in: (entry: MatchedEntry) => !!entry.joined?.includes(sparkEntryId(payment.id)),
        asset: /^Spark:BTC$/,
        net: moved ? (sent ? -payment.amountSats : payment.amountSats) : 0n,
        fee: moved && sent ? payment.feeSats : 0n,
      };
    }),
  ];
  const receipts = movements.filter(({ net }) => net > 0n);
  for (const { id, in: within, asset, net, fee } of movements) {
    const own = entries.filter((entry) => entry.id === id);
    const joined = entries.filter((entry) => entry.id !== id && within(entry));
    check(`${id} places`, own.length + (joined.length > 0 ? 1 : 0), 1);
    const holders = [...own, ...joined];
    if (net !== 0n) {
      check(`${id} amount`, legs(holders, net < 0n ? 'out' : 'in', asset), net < 0n ? -net : net);
    }
    if (net <= 0n) {
      check(`${id} fee`, fees(holders), fee);
    }
  }
  const all = (values: bigint[]) => values.reduce((sum, value) => sum + value, 0n);
  const wallet = /^(Bitcoin\w*|Spark|Lightning):BTC$/;
  check('all that left', legs(entries, 'out', wallet), all(movements.map(({ net }) => (net < 0n ? -net : 0n))));
  check('all fees', fees(entries), all(movements.map(({ fee }) => fee)));
  for (const entry of entries) {
    if (['failed', 'returned'].includes(entry.state) && !receipts.some((receipt) => receipt.in(entry))) {
      check(`${entry.id} came back`, legs([entry], 'in', wallet), 0n);
    }
  }
  return found;
}

/** The history of the account with its swaps. Every case of this file that uses it is checked by {@link faults}. */
function match(chain: ChainTx[], rows: DfxRow[], spark: StoredSparkPayment[] = [], addresses = [OWN_ADDRESS]) {
  const entries = matchHistory(chain, rows, [], addresses, spark, ON);
  expect(faults(chain, spark, entries)).toEqual([]);
  return entries;
}

/** The one entry of a match. */
function only(entries: MatchedEntry[]): MatchedEntry {
  expect(entries).toHaveLength(1);
  return entries[0];
}

const OUT = { assetId: 'Bitcoin:BTC', amount: '0.00026', direction: 'out' };
const ESTIMATE = { assetId: 'Ethereum:ETH', amount: '0.0123', direction: 'in', estimated: true };
const SPARK_OUT = { assetId: 'Spark:BTC', amount: '0.0002', direction: 'out' };

describe('history matcher: a swap paid from Bitcoin (README.md "Swap")', () => {
  it('is a swap, pending, while its payment waits for a block and DFX has not seen it', () => {
    const entry = only(match([bitcoinPayment()], []));
    const id = `c-Bitcoin-${TXID(0x51)}`;
    expect(entry).toMatchObject({ id, kind: 'swap', state: 'pending', dfxUid: null, time: T('10:00:00') });
    expect(entry.entry).toEqual({
      id,
      kind: 'swap',
      state: 'pending',
      time: T('10:00:00').toISOString(),
      legs: [OUT, ESTIMATE],
      fiatLegs: [],
      chainTxIds: [{ networkId: 'Bitcoin', txId: TXID(0x51) }],
      dfxReference: null,
    });
    expect(entry.detail).toMatchObject({
      paymentMethod: 'crypto',
      times: { completed: null },
      dfx: null,
      fees: [{ kind: 'network', amount: '0.00000043', assetId: 'Bitcoin:BTC' }],
    });
  });

  it('is processing once its payment is in a block and DFX has not named it', () => {
    const entry = only(match([bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') })], []));
    expect(entry).toMatchObject({ kind: 'swap', state: 'processing' });
    expect(entry.detail.times.completed).toBeNull();
  });

  it('is one entry with the swap of DFX once DFX names the payment', () => {
    const entry = only(match([bitcoinPayment()], [bitcoinSwap({ inputTxId: TXID(0x51) })]));
    expect(entry).toMatchObject({ id: 'd-S1', kind: 'swap', state: 'processing' });
    expect(entry.entry.legs).toEqual([OUT, ESTIMATE]);
    expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x51) }]);
    expect(entry.detail.chainTransactions[0]).toMatchObject({ direction: 'out', synced: true });
    expect(entry.detail).not.toHaveProperty('spark');
  });

  it("shows what the wallet paid while DFX names no amount, then DFX's amounts instead of the estimate", () => {
    const waiting = only(match([bitcoinPayment()], [bitcoinSwap({ inputAmount: null, inputTxId: TXID(0x51) })]));
    expect(waiting.entry.legs).toEqual([OUT, ESTIMATE]);
    const priced = only(match([bitcoinPayment()], [bitcoinSwap({ inputTxId: TXID(0x51), outputAmount: '0.0121' })]));
    expect(priced.entry.legs).toEqual([OUT, { assetId: 'Ethereum:ETH', amount: '0.0121', direction: 'in' }]);
  });

  it('is completed with the amounts of DFX', () => {
    const entry = only(
      match(
        [bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') })],
        [
          bitcoinSwap({
            state: 'Completed',
            inputTxId: TXID(0x51),
            outputAmount: '0.0121',
            outputTxId: '0xpayout',
            outputDate: T('10:20:00'),
          }),
        ],
      ),
    );
    expect(entry).toMatchObject({ id: 'd-S1', state: 'completed' });
    expect(entry.entry.legs).toEqual([OUT, { assetId: 'Ethereum:ETH', amount: '0.0121', direction: 'in' }]);
    expect(entry.detail.times.completed).toBe(T('10:20:00').toISOString());
  });

  it('is failed with what moved, and returned with what came back', () => {
    const paid = bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') });
    const failed = only(match([paid], [bitcoinSwap({ state: 'Failed', inputTxId: TXID(0x51) })]));
    expect(failed.state).toBe('failed');
    expect(failed.entry.legs).toEqual([OUT]);
    const back = chainTx({ txId: TXID(0x52), received: 25_900n, blockTime: T('11:00:00') });
    const returned = only(
      match(
        [paid, back],
        [
          bitcoinSwap({
            state: 'Returned',
            inputTxId: TXID(0x51),
            chargebackAmount: '0.000259',
            chargebackAsset: 'BTC',
            chargebackTxId: TXID(0x52),
          }),
        ],
      ),
    );
    expect(returned.state).toBe('returned');
    expect(returned.entry.legs).toEqual([OUT, { assetId: 'Bitcoin:BTC', amount: '0.000259', direction: 'in' }]);
  });

  it('keeps a payment visible with its real amount when the transaction DFX named was replaced', () => {
    // The payment that replaced it, of another amount: the wallet has no transaction with the id DFX names.
    const faster = bitcoinPayment({ txId: TXID(0x53), sent: 150_000n });
    const paid = { ...OUT, amount: '0.00076' };
    const replaced = bitcoinSwap({ inputTxId: TXID(0x51) });
    expect(only(match([faster], [replaced]))).toMatchObject({
      id: `c-Bitcoin-${TXID(0x53)}`,
      entry: { legs: [paid, ESTIMATE] },
      detail: { fees: [{ kind: 'network', amount: '0.00000043' }] },
    });
    // The same for a swap that is the wallet's by its address: it never takes the place of the payment.
    const entries = match([faster], [{ ...replaced, inputAddress: OWN_ADDRESS }]);
    expect(entries.map((entry) => entry.id).sort()).toEqual([`c-Bitcoin-${TXID(0x53)}`, 'd-S1']);
    expect(entries.find((entry) => entry.id !== 'd-S1')?.entry.legs).toEqual([paid, ESTIMATE]);
    expect(entries.find((entry) => entry.id === 'd-S1')?.entry.legs).toEqual([]);
    // Once DFX names the replacement, the two are one entry with the amount that left the wallet.
    const named = only(match([faster], [bitcoinSwap({ inputTxId: TXID(0x53) })]));
    expect(named).toMatchObject({ id: 'd-S1', entry: { legs: [paid, ESTIMATE] } });
  });

  it.each(['0.0002', '0.0003'])('shows what left the wallet and its fee when DFX names %s', (inputAmount) => {
    const entry = only(match([bitcoinPayment()], [bitcoinSwap({ inputTxId: TXID(0x51), inputAmount })]));
    expect(entry.entry.legs).toEqual([OUT, ESTIMATE]);
    expect(entry.detail.fees).toEqual([{ kind: 'network', amount: '0.00000043', assetId: 'Bitcoin:BTC' }]);
  });

  it('shows together what left the wallet when DFX names one payment for several transactions', () => {
    const outs = (rows: DfxRow[]) =>
      new Map(
        match([bitcoinPayment()], rows).map((entry) => [
          entry.id,
          entry.entry.legs.filter((leg) => leg.direction === 'out').map((leg) => leg.amount),
        ]),
      );
    const first = bitcoinSwap({ inputTxId: TXID(0x51), inputAmount: '0.0001' });
    const second = bitcoinSwap({ uid: 'S2', inputTxId: TXID(0x51), inputAmount: '0.00012' });
    // 26,000 sats left: the first swap shows the 4,000 sats DFX names nowhere, whatever the order of the rows.
    const expected = new Map([
      ['d-S1', ['0.00014']],
      ['d-S2', ['0.00012']],
    ]);
    expect(outs([first, second])).toEqual(expected);
    expect(outs([second, first])).toEqual(expected);
    // A sale keeps the amount of DFX, so the swap beside it shows the rest.
    expect(outs([{ ...first, kind: 'sell', outputAsset: 'CHF', outputNetwork: null }, second])).toEqual(
      new Map([
        ['d-S1', ['0.0001']],
        ['d-S2', ['0.00016']],
      ]),
    );
    // DFX names more than left (20,000 and 12,000 sats): both are reduced in proportion.
    expect(outs([{ ...first, inputAmount: '0.0002' }, second])).toEqual(
      new Map([
        ['d-S1', ['0.0001625']],
        ['d-S2', ['0.0000975']],
      ]),
    );
  });

  it('keeps one entry when DFX names the version of the payment that a speed-up replaced', () => {
    // The outbox of the account knows that 0x53 took the place of 0x51 (and of another speed-up, 0x52).
    const faster = bitcoinPayment({ txId: TXID(0x53), fee: 143n, sent: 100_100n, versions: [TXID(0x51), TXID(0x52)] });
    for (const inputTxId of [TXID(0x51), TXID(0x52), TXID(0x53)]) {
      for (const inputAddress of [null, OWN_ADDRESS]) {
        const entry = only(match([faster], [bitcoinSwap({ inputTxId, inputAddress })]));
        expect(entry).toMatchObject({ id: 'd-S1', kind: 'swap', state: 'processing' });
        expect(entry.entry.legs).toEqual([OUT, ESTIMATE]);
        expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x53) }]);
        expect(entry.detail.fees).toEqual([{ kind: 'network', amount: '0.00000143', assetId: 'Bitcoin:BTC' }]);
      }
    }
    // Neither the version of another network nor the history without the swaps follows it.
    const elsewhere = { ...faster, networkId: 'BitcoinTestnet4' };
    expect(match([elsewhere], [bitcoinSwap({ inputTxId: TXID(0x51) })]).map((entry) => entry.id)).toEqual([
      `c-BitcoinTestnet4-${TXID(0x53)}`,
    ]);
    const plain = matchHistory([faster], [bitcoinSwap({ inputTxId: TXID(0x51) })], [], [OWN_ADDRESS]);
    expect(plain.map((entry) => entry.kind)).toEqual(['send']);
  });

  it('keeps the version DFX names while the wallet still has it', () => {
    const old = bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') });
    const faster = bitcoinPayment({ txId: TXID(0x53), versions: [TXID(0x51)] });
    const entries = match([old, faster], [bitcoinSwap({ inputTxId: TXID(0x51) })]);
    expect(entries.find((entry) => entry.id === 'd-S1')?.entry.chainTxIds).toEqual([
      { networkId: 'Bitcoin', txId: TXID(0x51) },
    ]);
  });

  it('takes the estimate of the payment only for the order DFX names, or while DFX names none', () => {
    const legs = (orderUid: string | null) =>
      only(match([bitcoinPayment()], [bitcoinSwap({ inputTxId: TXID(0x51), orderUid })])).entry.legs;
    expect(legs(ORDER)).toEqual([OUT, ESTIMATE]);
    expect(legs(null)).toEqual([OUT, ESTIMATE]);
    expect(legs('Q2')).toEqual([OUT]);
  });

  it('never joins a payment DFX does not name, and leaves an ordinary payment a send', () => {
    const other = bitcoinPayment();
    const elsewhere = bitcoinPayment({ txId: TXID(0x54), networkId: 'BitcoinTestnet4' });
    const ordinary = bitcoinPayment({ txId: TXID(0x55), swap: null });
    const entries = match([other, elsewhere, ordinary], [bitcoinSwap({ inputAddress: OWN_ADDRESS })]);
    const kinds = new Map(entries.map((entry) => [entry.id, [entry.kind, entry.state]]));
    expect(kinds).toEqual(
      new Map([
        ['d-S1', ['swap', 'processing']],
        [`c-Bitcoin-${TXID(0x51)}`, ['swap', 'pending']],
        [`c-BitcoinTestnet4-${TXID(0x54)}`, ['swap', 'pending']],
        [`c-Bitcoin-${TXID(0x55)}`, ['send', 'pending']],
      ]),
    );
  });

  it('never turns an incoming or own transfer into a swap', () => {
    const entries = match(
      [
        bitcoinPayment({ txId: TXID(0x71), sent: 0n, received: 5_000n }),
        bitcoinPayment({ txId: TXID(0x72), sent: 10_043n, received: 10_000n }),
      ],
      [],
    );
    expect(entries.map((entry) => entry.kind).sort()).toEqual(['receive', 'self']);
  });

  it('leaves out the swap of another wallet of the same DFX account', () => {
    const foreign = bitcoinSwap({ orderUid: 'Q9', inputAddress: null, outputAddress: OTHER_ADDRESS });
    expect(match([], [foreign, { ...foreign, uid: 'S2', orderUid: null }])).toEqual([]);
  });

  it('keeps the other DFX transactions as they are without a swap', () => {
    const buy = dfxRow({ uid: 'B1', kind: 'buy', state: 'Processing', orderUid: ORDER, outputNetwork: 'Spark' });
    const chain = [bitcoinPayment({ swap: null })];
    expect(match(chain, [buy], [received()])).toEqual(
      matchHistory(chain, [buy], [], [OWN_ADDRESS], [received()], undefined),
    );
  });
});

describe('history matcher: a swap paid from the Spark wallet (README.md "Swap")', () => {
  const BTC_ESTIMATE = { assetId: 'Bitcoin:BTC', amount: '0.00019', direction: 'in', estimated: true };

  it.each([
    ['pending', 'pending'],
    ['completed', 'processing'],
  ] as const)('is a swap from the first second: a %s payment is a %s swap', (status, state) => {
    const entry = only(match([], [], [sparkPayment({ status })]));
    expect(entry).toMatchObject({ id: sparkEntryId('ln-1'), kind: 'swap', state });
    expect(entry.entry.legs).toEqual([SPARK_OUT, BTC_ESTIMATE]);
    expect(entry.detail).toMatchObject({ paymentMethod: 'crypto', spark: { paymentId: 'ln-1' } });
    expect(entry.detail.times.completed).toBeNull();
  });

  it('is a failed swap without anything that moved when the payment failed', () => {
    const entry = only(match([], [], [sparkPayment({ status: 'failed' })]));
    expect(entry).toMatchObject({ kind: 'swap', state: 'failed' });
    expect(entry.entry.legs).toEqual([]);
  });

  it('leaves an ordinary payment a send and a received one a receive', () => {
    const entries = match([], [], [sparkPayment({ swap: null }), received({ swap: TO_BTC })]);
    expect(entries.map((entry) => entry.kind)).toEqual(['receive', 'send']);
  });

  it('is one entry with the swap of DFX that names the payment hash, in the asset of the wallet', () => {
    const entry = only(match([], [lightningSwap({ inputTxId: HASH.toUpperCase(), orderUid: null })], [sparkPayment()]));
    expect(entry).toMatchObject({ id: 'd-S1', kind: 'swap', state: 'processing' });
    expect(entry.entry.legs).toEqual([SPARK_OUT, BTC_ESTIMATE]);
    // A payment of the Spark wallet is no chain transaction; the detail names it.
    expect(entry.entry.chainTxIds).toEqual([]);
    expect(entry.detail.chainTransactions).toEqual([]);
    expect(entry.detail.spark).toMatchObject({ paymentId: 'ln-1', method: 'lightning' });
    expect(entry.detail.fees).toEqual([{ kind: 'network', amount: '0.00000007', assetId: 'Spark:BTC' }]);
  });

  it('is one entry with the swap of DFX that names the transfer on Spark', () => {
    const paid = sparkPayment({ id: TRANSFER, method: 'spark', paymentHash: null, feeSats: 0n });
    const row = lightningSwap({ inputNetwork: 'Spark', inputTxId: TRANSFER, orderUid: null });
    const entry = only(match([], [row], [paid]));
    expect(entry.id).toBe('d-S1');
    expect(entry.detail.spark).toMatchObject({ paymentId: TRANSFER, method: 'spark' });
    expect(entry.detail.fees).toEqual([]);
  });

  it.each([null, '0.0001', '0.0003'])('shows what the wallet paid and its fee when DFX names %s', (inputAmount) => {
    const entry = only(match([], [lightningSwap({ inputTxId: HASH, inputAmount })], [sparkPayment()]));
    expect(entry.id).toBe('d-S1');
    expect(entry.entry.legs).toEqual([SPARK_OUT, BTC_ESTIMATE]);
    expect(entry.detail.fees).toEqual([{ kind: 'network', amount: '0.00000007', assetId: 'Spark:BTC' }]);
  });

  it('stays an entry of its own while DFX has not named the payment', () => {
    const entry = only(match([], [lightningSwap()], [sparkPayment()]));
    expect(entry).toMatchObject({ id: sparkEntryId('ln-1'), kind: 'swap', state: 'processing', dfxUid: null });
  });

  it('takes the payment that went through, not a failed attempt of the same order', () => {
    const failed = sparkPayment({ id: 'ln-0', status: 'failed', paidAt: T('09:59:00') });
    const entries = match([], [lightningSwap({ inputTxId: HASH })], [failed, sparkPayment()]);
    expect(entries.map((entry) => [entry.id, entry.state])).toEqual([
      ['d-S1', 'processing'],
      [sparkEntryId('ln-0'), 'failed'],
    ]);
    expect(entries[0].detail.spark?.paymentId).toBe('ln-1');
  });

  it("never joins a payment DFX does not name, also for a swap that is the wallet's by its Spark address", () => {
    const row = lightningSwap({ inputAddress: VALID_SPARK_ADDRESS });
    const entries = match([], [row], [sparkPayment({ paymentHash: null })]);
    expect(entries.map((entry) => entry.id).sort()).toEqual(['d-S1', sparkEntryId('ln-1')]);
    expect(entries.find((entry) => entry.id === 'd-S1')?.entry.legs).toEqual([]);
  });

  it.each(['pending', 'failed'] as const)(
    'two wallets of one DFX account, the same invoice: a %s attempt never shows the swap of the other wallet',
    (status) => {
      // DFX names the payment hash of the invoice, which is the same for both; the other wallet's payment settled.
      const row = lightningSwap({ inputTxId: HASH, state: 'Completed', outputAmount: '0.000189' });
      const attempt = sparkPayment({ id: 'ln-lost', status });
      const lost = match([], [row], [attempt]);
      expect(lost).toEqual(match([], [], [attempt]));
      expect(only(lost)).toMatchObject({ id: sparkEntryId('ln-lost'), kind: 'swap', state: status, dfxUid: null });
      expect(JSON.stringify(lost)).not.toContain('d-S1');
      const settled = only(match([], [row], [sparkPayment()]));
      expect(settled).toMatchObject({ id: 'd-S1', state: 'completed' });
    },
  );

  it('joins its own payment once it settled, and shows it once before', () => {
    // The swap is the wallet's by the address it pays out to, and DFX names the payment before the wallet has it settled.
    const row = lightningSwap({ inputTxId: HASH, outputAddress: OWN_ADDRESS });
    const paid = (status: StoredSparkPayment['status']) =>
      match([], [row], [sparkPayment({ status })]).flatMap(({ id, entry }) =>
        entry.legs.filter((leg) => leg.direction === 'out').map((leg) => [id, leg.amount]),
      );
    expect(paid('pending')).toEqual([[sparkEntryId('ln-1'), '0.0002']]);
    expect(paid('failed')).toEqual([]);
    expect(paid('completed')).toEqual([['d-S1', '0.0002']]);
  });

  it('never takes a pending transfer on Spark as proof', () => {
    const row = lightningSwap({ inputNetwork: 'Spark', inputTxId: TRANSFER, orderUid: null });
    const pending = sparkPayment({ id: TRANSFER, method: 'spark', paymentHash: null, status: 'pending' });
    expect(match([], [row], [pending])).toEqual(match([], [], [pending]));
  });

  it('keeps the ids the entries of its payments had, so an id the app holds still finds the swap', () => {
    const row = lightningSwap({
      state: 'Completed',
      inputTxId: HASH,
      outputNetwork: 'Spark',
      outputAmount: '0.000258',
      outputTxId: TRANSFER,
    });
    expect(only(match([], [row], [sparkPayment(), received()])).joined).toEqual([
      sparkEntryId('ln-1'),
      sparkEntryId(TRANSFER),
    ]);
    expect(only(match([], [], [sparkPayment()])).joined).toBeUndefined();
    expect(only(match([bitcoinPayment()], [bitcoinSwap({ inputTxId: TXID(0x51) })])).joined).toBeUndefined();
  });

  describe('a deposit that came back over Lightning, which DFX names by an id the wallet does not know', () => {
    // DFX approved the refund at 10:20 and names the Lightning payment it sent by the id of the send request at Spark.
    const REFUND = {
      state: 'Returned',
      inputTxId: HASH,
      chargebackAmount: '0.000199',
      chargebackAsset: 'BTC',
      chargebackTxId: 'SparkLightningSendRequest:019b1f00-0000-7000-8000-0000000000ff',
      chargebackDate: new Date(T('10:20:00').getTime() + 700),
    };
    const row = lightningSwap(REFUND);
    const back = received({
      id: 'ln-back',
      method: 'lightning',
      amountSats: 19_900n,
      paidAt: T('10:21:00'),
      paymentHash: 'cd'.repeat(32),
    });
    const BACK = { assetId: 'Spark:BTC', amount: '0.000199', direction: 'in' };
    /** The legs of every entry by its id. */
    const legsOf = (rows: DfxRow[], spark: StoredSparkPayment[]) =>
      Object.fromEntries(match([], rows, spark).map((entry) => [entry.id, entry.entry.legs]));

    it('belongs to the swap, once', () => {
      const entry = only(match([], [row], [sparkPayment(), back]));
      expect(entry).toMatchObject({ id: 'd-S1', state: 'returned' });
      expect(entry.entry.legs).toEqual([SPARK_OUT, BACK]);
      expect(entry.joined).toEqual([sparkEntryId('ln-1'), sparkEntryId('ln-back')]);
      // From the second of the approval to two hours after it.
      for (const time of ['10:20:00', '12:20:00']) {
        expect(only(match([], [row], [sparkPayment(), { ...back, paidAt: T(time) }])).entry.legs).toEqual([
          SPARK_OUT,
          BACK,
        ]);
      }
    });

    it.each<[string, Partial<DfxRow>, Partial<StoredSparkPayment>]>([
      ['of another amount', {}, { amountSats: 19_901n }],
      ['before DFX approved the refund', {}, { paidAt: T('10:19:59') }],
      ['later than two hours after the approval', {}, { paidAt: T('12:20:01') }],
      ['a week later', {}, { paidAt: new Date('2026-12-22T10:21:00.000Z') }],
      ['that has not arrived', {}, { status: 'pending' }],
      ['over Spark', {}, { method: 'spark' }],
      ['of a refund without a date', { chargebackDate: null }, {}],
      ['of a refund DFX does not name', { chargebackTxId: null }, {}],
      ['of a refund named by a payment hash', { chargebackTxId: 'ef'.repeat(32) }, {}],
      ['of a refund to a bank account', { chargebackTxId: 'DFX-RETURN-104' }, {}],
      ['of a swap that is not returned', { state: 'Processing' }, {}],
    ])(
      'keeps a receipt %s an entry of its own, and the swap shows nothing that came back',
      (_label, fields, payment) => {
        const legs = legsOf([{ ...row, ...fields }], [sparkPayment({ swap: null }), { ...back, ...payment }]);
        expect(legs).toEqual({
          'd-S1': [SPARK_OUT],
          [sparkEntryId('ln-back')]: [
            { assetId: 'Spark:BTC', amount: payment.amountSats ? '0.00019901' : '0.000199', direction: 'in' },
          ],
        });
      },
    );

    it('keeps a later unrelated receipt of the same amount beside the refund', () => {
      const later = { ...back, id: 'ln-later', paidAt: T('15:00:00') };
      expect(legsOf([row], [sparkPayment(), back, later])).toEqual({
        'd-S1': [SPARK_OUT, BACK],
        [sparkEntryId('ln-later')]: [BACK],
      });
    });

    it('joins neither of two receipts that could both be the refund', () => {
      const other = { ...back, id: 'ln-other', paidAt: T('10:25:00') };
      expect(legsOf([row], [sparkPayment(), back, other])).toEqual({
        'd-S1': [SPARK_OUT],
        [sparkEntryId('ln-back')]: [BACK],
        [sparkEntryId('ln-other')]: [BACK],
      });
    });

    it('joins one receipt to neither of two swaps it could be the refund of', () => {
      const hash = 'ce'.repeat(32);
      const second = lightningSwap({ ...REFUND, uid: 'S2', inputTxId: hash });
      const payments = [sparkPayment(), sparkPayment({ id: 'ln-2', paymentHash: hash }), back];
      expect(legsOf([row, second], payments)).toEqual({
        'd-S1': [SPARK_OUT],
        'd-S2': [SPARK_OUT],
        [sparkEntryId('ln-back')]: [BACK],
      });
      // A refund of another time is of its own swap only.
      const apart = { ...second, chargebackDate: T('15:00:00') };
      expect(legsOf([row, apart], payments)).toEqual({ 'd-S1': [SPARK_OUT, BACK], 'd-S2': [SPARK_OUT] });
    });

    it('stays a receive of a wallet that did not pay the swap', () => {
      expect(only(match([], [row], [back])).kind).toBe('receive');
    });
  });

  it.each<[string, Partial<DfxRow>]>([
    ['Lightning', { inputTxId: HASH }],
    ['Spark', { inputNetwork: 'Spark', inputTxId: 'ln-1' }],
  ])('shows nothing paid over %s without a settled payment of the wallet, whether it tried or not', (_label, input) => {
    // The swap is the wallet's by the address it pays out to; another wallet paid it.
    const row = lightningSwap({ ...input, outputAddress: OWN_ADDRESS });
    const attempts = [[], ...(['pending', 'failed'] as const).map((status) => [sparkPayment({ status })])];
    for (const state of ['Processing', 'Completed', 'Failed', 'Returned']) {
      for (const spark of attempts) {
        const entry = match([], [{ ...row, state }], spark).find((one) => one.id === 'd-S1');
        expect(entry?.entry.legs).toEqual([]);
        expect(entry?.detail.fees).toEqual([]);
      }
    }
  });

  it('is completed with the Bitcoin payout, named or not, as one entry', () => {
    for (const outputTxId of [TXID(0x91), null]) {
      const entry = only(
        match(
          [chainTx({ txId: TXID(0x91), received: 18_900n, blockTime: T('10:40:00') })],
          [lightningSwap({ state: 'Completed', inputTxId: HASH, outputAmount: '0.000189', outputTxId })],
          [sparkPayment()],
        ),
      );
      expect(entry).toMatchObject({ id: 'd-S1', state: 'completed' });
      expect(entry.entry.legs).toEqual([SPARK_OUT, { assetId: 'Bitcoin:BTC', amount: '0.000189', direction: 'in' }]);
      expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x91) }]);
      expect(entry.detail.times.completed).toBe(T('10:40:00').toISOString());
    }
  });

  it('is returned as one entry with the transfer that came back', () => {
    const row = lightningSwap({
      inputNetwork: 'Spark',
      state: 'Returned',
      inputTxId: 'not synced',
      chargebackAmount: '0.000258',
      chargebackAsset: 'BTC',
      chargebackTxId: TRANSFER,
      orderUid: null,
    });
    const entry = only(match([], [row], [received()]));
    expect(entry.state).toBe('returned');
    // The wallet has no payment with the id DFX names, so nothing left it.
    expect(entry.entry.legs).toEqual([{ assetId: 'Spark:BTC', amount: '0.000258', direction: 'in' }]);
    expect(entry.detail.spark?.paymentId).toBe(TRANSFER);
    expect(entry.entry.chainTxIds).toEqual([]);
    // What came back is what arrived, whatever DFX names.
    const more = only(match([], [{ ...row, chargebackAmount: '0.0003' }], [received()]));
    expect(more.entry.legs).toEqual(entry.entry.legs);
    // DFX names no asset and no amount that was paid for a swap the wallet did not pay: what came back is in the entry
    // all the same, once, because the transfer has no entry of its own any more.
    const unpaid = { ...row, inputAsset: null, inputAmount: null };
    expect(only(match([], [unpaid], [received()])).entry.legs).toEqual(entry.entry.legs);
    const back = chainTx({ txId: TXID(0x52), received: 25_800n });
    const onChain = only(match([back], [{ ...unpaid, inputNetwork: 'Bitcoin', chargebackTxId: TXID(0x52) }]));
    expect(onChain.entry.legs).toEqual([{ assetId: 'Bitcoin:BTC', amount: '0.000258', direction: 'in' }]);
    expect(onChain.entry.chainTxIds).toContainEqual({ networkId: 'Bitcoin', txId: TXID(0x52) });
    // A swap that is not returned shows no money that came back, so the transfer stays visible as a receive.
    const early = match([], [{ ...row, state: 'Processing' }], [received()]);
    expect(early.map((one) => one.kind).sort()).toEqual(['receive', 'swap']);
  });

  it.each<[string, (string | null)[], (string | null)[]]>([
    ['no asset and no amount', [null, null], ['0.000258', null]],
    ['exactly what came back', ['0.000158', '0.0001'], ['0.000158', '0.0001']],
    ['less than came back', ['0.0001', '0.0001'], ['0.000158', '0.0001']],
    ['more than came back', ['0.000258', '0.000258'], ['0.000129', '0.000129']],
  ])('shows one transfer that came back for two swaps once when DFX names %s', (_label, amounts, expected) => {
    const rows = amounts.map((chargebackAmount, index) =>
      lightningSwap({
        uid: `S${index + 1}`,
        state: 'Returned',
        inputTxId: HASH,
        inputNetwork: 'Spark',
        chargebackAmount,
        chargebackAsset: chargebackAmount && 'BTC',
        chargebackTxId: TRANSFER,
      }),
    );
    // The same for a transaction that came back on Bitcoin.
    const onChain = rows.map((row) => ({ ...row, inputNetwork: 'Bitcoin', chargebackTxId: TXID(0x52) }));
    const back = chainTx({ txId: TXID(0x52), received: 25_800n });
    for (const entries of [match([], rows, [received()]), match([back], onChain)]) {
      const incoming = new Map(entries.map((entry) => [entry.id, entry.entry.legs.map((leg) => leg.amount)]));
      expect(incoming).toEqual(new Map(expected.map((amount, index) => [`d-S${index + 1}`, amount ? [amount] : []])));
    }
  });
});

// The history, the receipts and the CoinTracking export are built from the same entries: whatever DFX names, the entries
// of one payment add up to exactly what it moved, the amount and one network fee.
describe('history matcher: several swaps of DFX share one payment (README.md "Swap")', () => {
  const done = { state: 'Completed', outputAmount: '0.0001', orderUid: null } as const;
  const lightning = (amounts: (string | null)[]) =>
    amounts.map((inputAmount, index) => lightningSwap({ ...done, uid: `S${index + 1}`, inputTxId: HASH, inputAmount }));
  const chain = (amounts: (string | null)[]) =>
    amounts.map((inputAmount, index) =>
      bitcoinSwap({ ...done, uid: `S${index + 1}`, inputTxId: TXID(0x51), inputAmount }),
    );
  const detail = (entry: MatchedEntry) => ({ ...entry.entry, ...entry.detail }) as HistoryEntryDetail;

  /** What the entries, their receipts and their rows of the export say left the wallet, in sats. */
  function moved(entries: MatchedEntry[]) {
    const details = entries.map(detail);
    const history = details.flatMap((entry) => [
      ...entry.legs.filter((leg) => leg.direction === 'out').map((leg) => leg.amount),
      ...entry.fees.filter((fee) => fee.kind === 'network').map((fee) => fee.amount),
    ]);
    const receipts = details.flatMap((entry) =>
      buildBusinessReceipt({
        walletAccountId: '00000000-0000-4000-8000-0000000000a1',
        entry,
        currency: 'eur',
        storedPrice: null,
        issuedAt: T('12:00:00'),
      }).lines.filter((line) => line.direction === 'debit'),
    );
    const rows = cointrackingRows(
      details.map((entry) => ({ entry, eurPrice: null })),
      'all',
    );
    return {
      history: total(history),
      receipts: receipts.reduce((sum, line) => sum + line.amount.units, 0n),
      export: total(rows.filter((row) => row.sellAmount !== '').map((row) => row.sellAmount)),
    };
  }

  it.each<[string, (string | null)[]]>([
    ['two, exactly the payment', ['0.0001', '0.0001']],
    ['two, less than the payment', ['0.00005', '0.0001']],
    ['two, more than the payment', ['0.0002', '0.0002']],
    ['two, one more than the whole payment', ['0.0003', '0.00000001']],
    ['two, one without an amount', [null, '0.0001']],
    ['two without an amount', [null, null]],
    ['three, exactly the payment', ['0.0001', '0.00006', '0.00004']],
    ['three, less than the payment', ['0.00001', '0.00002', '0.00003']],
    ['three, more than the payment, not divisible', ['0.0001', '0.0001', '0.0001']],
    ['three, one without an amount', ['0.0001', null, '0.0002']],
  ])('%s: the sum is what the payment moved, its fee once', (_label, amounts) => {
    const spark = match([], lightning(amounts), [sparkPayment()]);
    expect(moved(spark)).toEqual({ history: 20_007n, receipts: 20_007n, export: 20_007n });
    const bitcoin = match([bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') })], chain(amounts));
    expect(moved(bitcoin)).toEqual({ history: 26_043n, receipts: 26_043n, export: 26_043n });
    for (const entries of [spark, bitcoin]) {
      expect(entries.map((entry) => entry.id).sort()).toEqual(amounts.map((_amount, index) => `d-S${index + 1}`));
      expect(entries.flatMap((entry) => entry.detail.fees.filter((fee) => fee.kind === 'network'))).toHaveLength(1);
    }
  });

  it('gives the first swap with an amount the rest and the fee, whatever the order of the rows', () => {
    const rows = lightning([null, '0.00005', '0.0001']);
    for (const order of [rows, [...rows].reverse()]) {
      const entries = new Map(match([], order, [sparkPayment()]).map((entry) => [entry.id, entry]));
      const out = (id: string) => entries.get(id)?.entry.legs.find((leg) => leg.direction === 'out')?.amount;
      expect([out('d-S1'), out('d-S2'), out('d-S3')]).toEqual([undefined, '0.0001', '0.0001']);
      expect(entries.get('d-S2')?.detail.fees).toEqual([
        { kind: 'network', amount: '0.00000007', assetId: 'Spark:BTC' },
      ]);
      expect(entries.get('d-S3')?.detail.fees).toEqual([]);
    }
  });

  it('counts a sale beside the swap in the same total, and keeps the fees of DFX', () => {
    const fees = { dfx: '0.000001', network: '0.000002', bank: null, platform: null, total: null };
    const [first, second] = chain(['0.0002', '0.0002']);
    const sale = {
      ...second,
      kind: 'sell' as const,
      outputAsset: 'CHF',
      outputNetwork: null,
      outputAmount: '12',
      fees,
    };
    const entries = match([bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') })], [first, sale]);
    expect(moved(entries)).toEqual({ history: 26_043n, receipts: 26_043n, export: 26_043n });
    expect(entries.find((entry) => entry.id === 'd-S2')?.detail.fees.map((fee) => fee.kind)).toEqual([
      'dfx',
      'payoutNetwork',
    ]);
  });

  it('shows the estimate of the payment only on the swap whose order it names', () => {
    const open = { state: 'Processing', outputAmount: null };
    const [first, second] = lightning(['0.0001', '0.0001']);
    const estimated = (rows: DfxRow[]) =>
      match([], rows, [sparkPayment()])
        .filter((entry) => entry.entry.legs.some((leg) => leg.estimated))
        .map((entry) => entry.id);
    expect(
      estimated([
        { ...first, ...open },
        { ...second, ...open, orderUid: ORDER },
      ]),
    ).toEqual(['d-S2']);
    expect(
      estimated([
        { ...first, ...open },
        { ...second, ...open },
      ]),
    ).toEqual([]);
  });
});

describe('history matcher: the order a payment names proves nothing (README.md "Swap")', () => {
  // A swap of another wallet of the same DFX account. The client of this wallet wrote its order into a payment.
  const foreign = bitcoinSwap({
    uid: 'F1',
    state: 'Completed',
    inputTxId: TXID(0xf1),
    inputAddress: OTHER_ADDRESS,
    outputAmount: '0.5',
    outputTxId: '0xforeign',
    outputAddress: '0x00000000000000000000000000000000000000f1',
    outputDate: T('10:20:00'),
  });
  const foreignLightning = { ...foreign, inputNetwork: 'Lightning', inputTxId: 'cd'.repeat(32) };

  it.each<[string, ChainTx[], StoredSparkPayment[]]>([
    ['a payment of the same amount to another address', [bitcoinPayment()], []],
    ['a payment of another amount', [bitcoinPayment({ sent: 200_000n })], []],
    ['a confirmed payment', [bitcoinPayment({ status: 'confirmed', blockTime: T('10:10:00') })], []],
    ['a Lightning payment', [], [sparkPayment()]],
    ['a transfer on Spark', [], [sparkPayment({ id: TRANSFER, method: 'spark', paymentHash: null })]],
    ['a failed send', [], [sparkPayment({ status: 'failed' })]],
    ['a failed send without a payment hash', [], [sparkPayment({ status: 'failed', paymentHash: null })]],
  ])('shows nothing of the swap of another wallet for %s', (_label, chain, spark) => {
    for (const row of [foreign, foreignLightning, { ...foreign, inputTxId: null }]) {
      expect(match(chain, [row], spark)).toEqual(match(chain, [], spark));
    }
  });
});

describe('history matcher: a swap paid out to the Spark wallet (README.md "Swap")', () => {
  const IN = { assetId: 'Spark:BTC', amount: '0.000258', direction: 'in' };
  const paid = bitcoinPayment({ swap: { ...TO_ETH, targetAssetId: 'Spark:BTC', targetAmount: '0.00026' } });

  it('is one entry with the transfer DFX names, completed when the transfer arrived', () => {
    const row = swapToSpark({ state: 'Completed', inputTxId: TXID(0x51), outputTxId: TRANSFER.toUpperCase() });
    const entry = only(match([paid], [row], [received()]));
    expect(entry).toMatchObject({ id: 'd-S1', state: 'completed' });
    expect(entry.entry.legs).toEqual([OUT, IN]);
    expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x51) }]);
    expect(entry.detail.spark?.paymentId).toBe(TRANSFER);
    expect(entry.detail.times.completed).toBe(T('10:30:00').toISOString());
    const dated = only(match([paid], [{ ...row, outputDate: T('10:29:00') }], [received()]));
    expect(dated.detail.times.completed).toBe(T('10:29:00').toISOString());
  });

  it('takes the transfer of exactly the amount before DFX names it, so it shows once', () => {
    const entry = only(match([paid], [swapToSpark()], [received()]));
    expect(entry).toMatchObject({ id: 'd-S1', state: 'processing' });
    expect(entry.entry.legs).toEqual([OUT, IN]);
    expect(entry.detail.spark?.paymentId).toBe(TRANSFER);
  });

  it('shows what arrived when DFX names the transfer and another amount', () => {
    const row = swapToSpark({ state: 'Completed', outputTxId: TRANSFER, outputAmount: '0.00026' });
    expect(only(match([paid], [row], [received()])).entry.legs).toEqual([OUT, IN]);
  });

  it('shows the amounts of DFX when one transfer paid out several swaps', () => {
    const row = swapToSpark({ state: 'Completed', outputTxId: TRANSFER, outputAmount: '0.000158' });
    const entries = match([paid], [row, { ...row, uid: 'S2', outputAmount: '0.0001', inputTxId: null }], [received()]);
    const incoming = entries.map((entry) => [entry.id, entry.entry.legs.find((leg) => leg.direction === 'in')?.amount]);
    expect(new Map(incoming as [string, string][])).toEqual(
      new Map([
        ['d-S1', '0.000158'],
        ['d-S2', '0.0001'],
      ]),
    );
  });

  it.each(['Failed', 'Returned'])('leaves the transfer a receive when the swap it is named for is %s', (state) => {
    const entries = match([paid], [swapToSpark({ state, outputTxId: TRANSFER })], [received()]);
    expect(entries.map((entry) => [entry.id, entry.kind])).toEqual([
      [sparkEntryId(TRANSFER), 'receive'],
      ['d-S1', 'swap'],
    ]);
  });

  it.each<[string, Partial<DfxRow>, Partial<StoredSparkPayment>]>([
    ['another amount', {}, { amountSats: 25_801n }],
    ['a transfer before the swap', {}, { paidAt: T('10:04:59') }],
    ['a Lightning payment', {}, { method: 'lightning' }],
    ['a transfer that was sent', {}, { direction: 'send' }],
    ['a failed transfer', {}, { status: 'failed' }],
    ['a failed swap', { state: 'Failed' }, {}],
    ['a payout without an amount', { outputAmount: null }, {}],
    ['a payout to another Spark wallet', { outputAddress: sparkAddress(KEY_2G) }, {}],
    ['a payout to an address DFX does not name', { outputAddress: null }, {}],
    ['a payout of another asset', { outputAsset: 'USDB' }, {}],
  ])('never joins %s', (_label, row, payment) => {
    const entries = match([paid], [swapToSpark(row)], [received(payment)]);
    expect(entries.map((entry) => entry.id).sort()).toEqual(['d-S1', sparkEntryId(TRANSFER)]);
  });

  it('takes a transfer in the second of the swap: the times of the Spark wallet are whole seconds', () => {
    const row = swapToSpark({ createdAt: new Date(T('10:05:00').getTime() + 700) });
    expect(only(match([paid], [row], [received({ paidAt: T('10:05:00') })])).id).toBe('d-S1');
  });

  it("is the wallet's by its Spark address alone, and not without the identity of a Spark wallet", () => {
    const row = swapToSpark({ inputNetwork: null, inputAsset: null, inputAmount: null, orderUid: null });
    expect(only(match([], [row])).id).toBe('d-S1');
    expect(matchHistory([], [row], [], [], [], { sparkIdentity: null })).toEqual([]);
    expect(match([], [{ ...row, outputAddress: sparkAddress(KEY_2G) }])).toEqual([]);
  });
});

describe('history matcher: every payment of the wallet is in the history exactly once (README.md "Swap")', () => {
  const NETWORKS = ['Bitcoin', 'Lightning', 'Spark'] as const;
  const STATES = ['WaitingForPayment', 'Processing', 'Completed', 'Failed', 'Returned'];

  /** A payment of the wallet to the deposit on `network`, and how DFX names it. */
  const payment = (network: string, status: StoredSparkPayment['status']) =>
    network === 'Bitcoin'
      ? { txId: TXID(0x51), chain: status === 'failed' ? [] : [bitcoinPayment()], spark: [] }
      : network === 'Lightning'
        ? { txId: HASH, chain: [], spark: [sparkPayment({ status })] }
        : {
            txId: 'sp-1',
            chain: [],
            spark: [sparkPayment({ id: 'sp-1', method: 'spark', paymentHash: null, status })],
          };

  /** 25,800 sats that came in on `network`, and how DFX names them. */
  const receipt = (network: string) =>
    network === 'Bitcoin'
      ? {
          txId: TXID(0x52),
          chain: [chainTx({ txId: TXID(0x52), received: 25_800n, blockTime: T('10:30:00') })],
          spark: [],
        }
      : network === 'Lightning'
        ? { txId: 'SparkLightningSendRequest:1', chain: [], spark: [received({ id: 'ln-back', method: 'lightning' })] }
        : { txId: TRANSFER, chain: [], spark: [received()] };

  it.each(NETWORKS)('for every state, payment, receipt and naming of a swap paid on %s', (input) => {
    const wrong: string[] = [];
    let cases = 0;
    for (const state of STATES)
      for (const status of ['completed', 'pending', 'failed', null] as const)
        for (const [role, network] of [
          ['refund', input],
          ['payout', 'Bitcoin'],
          ['payout', 'Spark'],
        ] as const)
          for (const naming of ['named', 'not named', 'not received'])
            for (const amount of ['0.000258', '0.0002', '0.0003', null])
              for (const count of [1, 2])
                for (const address of [OWN_ADDRESS, null])
                  for (const inputAsset of ['BTC', null])
                    // A purchase that has the whole of the receipt on the chain the swaps name as well.
                    for (const bought of naming === 'named' && network === 'Bitcoin' ? [false, true] : [false]) {
                      const paid = payment(input, status ?? 'failed');
                      const came = naming === 'not received' ? { txId: null, chain: [], spark: [] } : receipt(network);
                      const txId = naming === 'named' ? came.txId : null;
                      const buy = dfxRow({
                        uid: 'B1',
                        kind: 'buy',
                        state: 'Completed',
                        inputAmount: '10',
                        inputAsset: 'CHF',
                        outputAmount: '0.000258',
                        outputAsset: 'BTC',
                        outputNetwork: 'Bitcoin',
                        outputTxId: txId,
                      });
                      const swaps = Array.from({ length: count }, (_, index) =>
                        bitcoinSwap({
                          uid: `S${index + 1}`,
                          state,
                          inputAsset,
                          inputAmount: inputAsset && '0.00026',
                          inputNetwork: input,
                          inputTxId: paid.txId,
                          inputAddress: address,
                          outputAsset: 'BTC',
                          outputNetwork: role === 'payout' ? network : 'Bitcoin',
                          outputAddress: role === 'payout' && network === 'Spark' ? VALID_SPARK_ADDRESS : null,
                          ...(role === 'payout'
                            ? { outputAmount: amount, outputTxId: txId }
                            : {
                                chargebackAmount: amount,
                                chargebackAsset: amount && 'BTC',
                                chargebackTxId: txId,
                                chargebackDate: T('10:29:00'),
                              }),
                        }),
                      );
                      const rows = bought ? [buy, ...swaps] : swaps;
                      const chain = [...paid.chain, ...came.chain];
                      const spark = [...(status === null ? [] : paid.spark), ...came.spark];
                      const found = faults(chain, spark, matchHistory(chain, rows, [], [OWN_ADDRESS], spark, ON));
                      cases += 1;
                      if (found.length > 0) {
                        wrong.push(
                          JSON.stringify([
                            state,
                            status,
                            role,
                            network,
                            naming,
                            amount,
                            count,
                            address,
                            inputAsset,
                            bought,
                            found,
                          ]),
                        );
                      }
                    }
    // 5,760 without a purchase, and with one for each of them whose receipt is named on the chain.
    expect(cases).toBe(input === 'Bitcoin' ? 7040 : 6400);
    expect(wrong.slice(0, 5)).toEqual([]);
  });

  it('leaves what a buy got in the same chain transaction to the buy', () => {
    const payout = chainTx({ txId: TXID(0x91), received: 30_000n, blockTime: T('10:40:00') });
    const buy = dfxRow({
      uid: 'B1',
      kind: 'buy',
      state: 'Completed',
      inputAmount: '10',
      inputAsset: 'CHF',
      outputAmount: '0.0001',
      outputAsset: 'BTC',
      outputNetwork: 'Bitcoin',
      outputTxId: TXID(0x91),
    });
    const swap = lightningSwap({ state: 'Completed', inputTxId: HASH, outputAmount: null, outputTxId: TXID(0x91) });
    const incoming = match([payout], [buy, swap], [sparkPayment()]).map((entry) => [
      entry.id,
      entry.entry.legs.find((leg) => leg.direction === 'in')?.amount,
    ]);
    expect(new Map(incoming as [string, string][])).toEqual(
      new Map([
        ['d-B1', '0.0001'],
        ['d-S1', '0.0002'],
      ]),
    );
  });

  it.each<[string, string, string | null, (string | undefined)[]]>([
    ['the whole receipt', '0.00001', '0.000005', [undefined, undefined]],
    ['the whole receipt, and DFX names no amount for the swaps', '0.00001', null, [undefined, undefined]],
    ['more than the receipt', '0.000015', '0.000005', [undefined, undefined]],
    ['a part of the receipt', '0.000004', '0.000005', ['0.000003', '0.000003']],
    ['a part, and DFX names less for the swaps than is left', '0.000004', '0.000001', ['0.000005', '0.000001']],
  ])('never shows more than a receipt of 1,000 sats when a buy has %s', (_label, bought, swapped, expected) => {
    const payout = chainTx({ txId: TXID(0x91), received: 1_000n, blockTime: T('10:40:00') });
    const buy = dfxRow({
      uid: 'B1',
      kind: 'buy',
      state: 'Completed',
      inputAmount: '10',
      inputAsset: 'CHF',
      outputAmount: bought,
      outputAsset: 'BTC',
      outputNetwork: 'Bitcoin',
      outputTxId: TXID(0x91),
    });
    const swaps = ['S1', 'S2'].map((uid) =>
      lightningSwap({ uid, state: 'Completed', inputTxId: HASH, outputAmount: swapped, outputTxId: TXID(0x91) }),
    );
    const entries = matchHistory([payout], [buy, ...swaps], [], [OWN_ADDRESS], [sparkPayment()], ON);
    const incoming = (id: string) =>
      entries.find((entry) => entry.id === id)?.entry.legs.find((leg) => leg.direction === 'in')?.amount;
    // The buy keeps the amount DFX names for it; the swaps divide what is left of the receipt, or show nothing.
    expect(incoming('d-B1')).toBe(bought);
    expect(['d-S1', 'd-S2'].map(incoming)).toEqual(expected);
    const shown = total(
      entries.flatMap(({ entry }) => entry.legs.filter((leg) => leg.direction === 'in')).map((leg) => leg.amount),
    );
    expect(shown).toBe(units(bought) > 1_000n ? units(bought) : 1_000n);
    // The chain transaction has no entry of its own beside them.
    expect(entries.map((entry) => entry.id).sort()).toEqual(['d-B1', 'd-S1', 'd-S2']);
  });

  it('shows no estimate for a swap whose named receipt is all of a buy', () => {
    const payout = chainTx({ txId: TXID(0x91), received: 1_000n, blockTime: T('10:40:00') });
    const buy = dfxRow({
      uid: 'B1',
      kind: 'buy',
      state: 'Completed',
      inputAmount: '10',
      inputAsset: 'CHF',
      outputAmount: '0.00001',
      outputAsset: 'BTC',
      outputNetwork: 'Bitcoin',
      outputTxId: TXID(0x91),
    });
    const swap = lightningSwap({ inputTxId: HASH, outputAmount: '0.000005', outputTxId: TXID(0x91) });
    const entries = match([payout], [buy, swap], [sparkPayment()]);
    expect(entries.find((entry) => entry.id === 'd-S1')?.entry.legs).toEqual([SPARK_OUT]);
    // Without the buy the swap has the receipt, and before its payout is named it shows the estimate of its order.
    expect(only(match([payout], [swap], [sparkPayment()])).entry.legs).toEqual([
      SPARK_OUT,
      { assetId: 'Bitcoin:BTC', amount: '0.00001', direction: 'in' },
    ]);
    expect(only(match([], [{ ...swap, outputAmount: null, outputTxId: null }], [sparkPayment()])).entry.legs).toEqual([
      SPARK_OUT,
      { assetId: 'Bitcoin:BTC', amount: '0.00019', direction: 'in', estimated: true },
    ]);
  });

  it('finds a payment that is missing, shown twice, or shown with another amount or fee', () => {
    const paid = [sparkPayment()];
    const entries = matchHistory([], [], [], [OWN_ADDRESS], paid, ON);
    expect(faults([], paid, entries)).toEqual([]);
    expect(faults([], paid, [])).not.toEqual([]);
    expect(faults([], paid, [...entries, ...entries])).not.toEqual([]);
    expect(faults([], [sparkPayment({ amountSats: 19_999n })], entries)).not.toEqual([]);
    expect(faults([], [sparkPayment({ feeSats: 8n })], entries)).not.toEqual([]);
    expect(faults([], [], entries)).not.toEqual([]);
  });
});

describe('history matcher: swaps while the feature dfxSwap is off', () => {
  it('matches a swap of DFX by its chain transactions only and joins no payment of the Spark wallet', () => {
    const chain = [bitcoinPayment({ swap: undefined })];
    const spark = [received({ swap: undefined, paymentHash: undefined })];
    const rows = [swapToSpark({ inputTxId: TXID(0x51), outputTxId: TRANSFER })];
    const entries = matchHistory(chain, rows, [], [OWN_ADDRESS], spark);
    expect(entries.map((entry) => entry.id)).toEqual([sparkEntryId(TRANSFER), 'd-S1']);
    // The history without the feature, unchanged: the payout as DFX names it.
    expect(entries[1].entry.chainTxIds).toEqual([
      { networkId: 'Bitcoin', txId: TXID(0x51) },
      { networkId: 'Spark', txId: TRANSFER },
    ]);
    expect(matchHistory(chain, [bitcoinSwap()], [], [OWN_ADDRESS], []).map((entry) => entry.kind)).toEqual(['send']);
  });

  it('shows a payment that names a swap as the plain payment it is', () => {
    const plain = (chain: ChainTx[], spark: StoredSparkPayment[]) =>
      matchHistory(chain, [], [], [OWN_ADDRESS], spark).map((entry) => [entry.kind, entry.entry.legs]);
    expect(plain([bitcoinPayment()], [])).toEqual([['send', [OUT]]]);
    expect(plain([], [sparkPayment()])).toEqual([['send', [SPARK_OUT]]]);
  });
});

describe('history matcher: the two histories a match stores', () => {
  const both = (chain: ChainTx[], swap?: { sparkIdentity: string | null }) =>
    matchHistories(chain, [], [], [OWN_ADDRESS], [], swap);

  it('stores the plain history next to the one with the swaps, so switching the feature off needs no new match', () => {
    const { entries, swapEntries } = both([bitcoinPayment()], ON);
    expect(entries.map((entry) => [entry.id, entry.kind])).toEqual([[`c-Bitcoin-${TXID(0x51)}`, 'send']]);
    expect(swapEntries?.map((entry) => [entry.id, entry.kind])).toEqual([[`c-Bitcoin-${TXID(0x51)}`, 'swap']]);
  });

  it('stores one history while the feature is off or no payment is of a swap', () => {
    const plain = both([bitcoinPayment()]);
    expect(plain.swapEntries).toBeUndefined();
    expect(both([bitcoinPayment({ swap: null })], ON).swapEntries).toBeUndefined();
    // The fingerprint is of both, so the switch in either direction and another estimate store the rows again.
    const on = both([bitcoinPayment()], ON);
    expect(on.entries).toEqual(plain.entries);
    expect(on.fingerprint).not.toBe(plain.fingerprint);
    const other = both([bitcoinPayment({ swap: { ...TO_ETH, targetAmount: '0.0124' } })], ON);
    expect(other.fingerprint).not.toBe(on.fingerprint);
  });
});
