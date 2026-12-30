import { decodeSparkAddress } from '../../../src/addresses/spark-address';
import type { PaymentSwap } from '../../../src/swap/payment-swap';
import type { DfxRow } from '../../../src/sync/dfx/dfx-parser';
import {
  ChainTx,
  MatchedEntry,
  StoredSparkPayment,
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

/** The swap Bitcoin -> Spark. */
const swapToSpark = (fields: Partial<DfxRow> = {}) =>
  bitcoinSwap({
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

  it('is one entry with the swap DFX lists before it names the payment, joined by the order', () => {
    const entry = only(match([bitcoinPayment()], [bitcoinSwap()]));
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

  it('follows a payment that a speed-up gave another id: the transaction DFX named first is gone', () => {
    const faster = bitcoinPayment({ txId: TXID(0x53) });
    const entry = only(match([faster], [bitcoinSwap({ inputTxId: TXID(0x51) })]));
    expect(entry.id).toBe('d-S1');
    expect(entry.entry.chainTxIds).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x53) }]);
    expect(entry.entry.legs).toEqual([OUT, ESTIMATE]);
  });

  it('gives each swap of an order its own payment, oldest first, and one payment never to two swaps', () => {
    const first = bitcoinPayment({ txId: TXID(0x61), seenAt: T('09:00:00') });
    const second = bitcoinPayment({ txId: TXID(0x62), seenAt: T('09:30:00') });
    const rows = [
      bitcoinSwap({ uid: 'S3', createdAt: T('10:03:00') }),
      bitcoinSwap({ uid: 'S2', createdAt: T('10:02:00') }),
      bitcoinSwap({ uid: 'S1', createdAt: T('10:01:00') }),
    ];
    const byId = new Map(match([second, first], rows).map((entry) => [entry.id, entry.entry.chainTxIds]));
    expect([...byId.keys()].sort()).toEqual(['d-S1', 'd-S2', 'd-S3']);
    expect(byId.get('d-S1')).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x61) }]);
    expect(byId.get('d-S2')).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x62) }]);
    expect(byId.get('d-S3')).toEqual([]);
  });

  it.each<[string, number[], string[]]>([
    ['payments listed out of order', [0x82, 0x81], ['S8', 'S9']],
    ['swaps listed out of order', [0x81, 0x82], ['S9', 'S8']],
  ])('pairs swaps and payments of the same second in a fixed order: %s', (_label, txIds, uids) => {
    const entries = match(
      txIds.map((id) => bitcoinPayment({ txId: TXID(id) })),
      uids.map((uid) => bitcoinSwap({ uid })),
    );
    const byId = new Map(entries.map((entry) => [entry.id, entry.entry.chainTxIds]));
    expect(byId.get('d-S8')).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x81) }]);
    expect(byId.get('d-S9')).toEqual([{ networkId: 'Bitcoin', txId: TXID(0x82) }]);
  });

  it('never joins a payment of another order or on another network, and leaves an ordinary payment a send', () => {
    const other = bitcoinPayment({ swap: { ...TO_ETH, orderUid: 'Q2' } });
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

  it('is one entry by the order while DFX has not named the payment, and shows what the wallet paid', () => {
    const entry = only(match([], [lightningSwap({ inputAmount: null })], [sparkPayment()]));
    expect(entry.id).toBe('d-S1');
    expect(entry.entry.legs).toEqual([SPARK_OUT, BTC_ESTIMATE]);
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

  it('gives payments of the same second to the swaps in a fixed order', () => {
    const payments = ['ln-b', 'ln-a'].map((id) => sparkPayment({ id, paymentHash: null }));
    const entries = match([], [lightningSwap({ uid: 'S8' }), lightningSwap({ uid: 'S9' })], payments);
    const byId = new Map(entries.map((entry) => [entry.id, entry.detail.spark?.paymentId]));
    expect(byId).toEqual(
      new Map([
        ['d-S8', 'ln-a'],
        ['d-S9', 'ln-b'],
      ]),
    );
  });

  it('never joins a payment of another order', () => {
    const other = sparkPayment({ paymentHash: null, swap: { ...TO_BTC, orderUid: 'Q2' } });
    const entries = match([], [lightningSwap({ inputAddress: VALID_SPARK_ADDRESS })], [other]);
    expect(entries.map((entry) => entry.id).sort()).toEqual(['d-S1', sparkEntryId('ln-1')]);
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
    // The same without the payout address, for a swap that is the wallet's by its order.
    expect(only(match([paid], [swapToSpark({ outputAddress: null })], [received()])).id).toBe('d-S1');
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
});
