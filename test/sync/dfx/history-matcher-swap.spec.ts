import { decodeSparkAddress } from '../../../src/addresses/spark-address';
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

const match = (chain: ChainTx[], rows: DfxRow[], spark: StoredSparkPayment[] = [], addresses = [OWN_ADDRESS]) =>
  matchHistory(chain, rows, [], addresses, spark, ON);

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
    // DFX names more than left: each amount stays as DFX names it.
    expect(outs([{ ...first, inputAmount: '0.0002' }, second])).toEqual(
      new Map([
        ['d-S1', ['0.0002']],
        ['d-S2', ['0.00012']],
      ]),
    );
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

  it('never joins a failed payment, also when DFX names its payment hash', () => {
    const failed = sparkPayment({ status: 'failed' });
    expect(match([], [lightningSwap({ inputTxId: HASH })], [failed])).toEqual(match([], [], [failed]));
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
    expect(entry.entry.legs).toEqual([SPARK_OUT, { assetId: 'Spark:BTC', amount: '0.000258', direction: 'in' }]);
    expect(entry.detail.spark?.paymentId).toBe(TRANSFER);
    expect(entry.entry.chainTxIds).toEqual([]);
    // What came back is what arrived, whatever DFX names.
    const more = only(match([], [{ ...row, chargebackAmount: '0.0003' }], [received()]));
    expect(more.entry.legs).toEqual(entry.entry.legs);
    // A swap that is not returned shows no money that came back, so the transfer stays visible as a receive.
    const early = match([], [{ ...row, state: 'Processing' }], [received()]);
    expect(early.map((one) => one.kind).sort()).toEqual(['receive', 'swap']);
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
