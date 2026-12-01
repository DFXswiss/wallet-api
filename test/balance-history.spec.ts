import {
  BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS,
  BLOCK_TIME_SKEW_SECONDS,
  buildBalanceTimeline,
} from '../src/bitcoin/balance-history';
import { EsploraTx } from '../src/bitcoin/account-view';
import { BitcoinBalanceHistoryRequestDto } from '../src/bitcoin/bitcoin-balance-history.dto';
import { MAINNET_PARAMS, TESTNET_PARAMS } from '../src/bitcoin/bitcoin-network';
import { walletError } from '../src/common/wallet-error';
import { priceAt } from '../src/prices/price-history';
import { PriceHistoryService } from '../src/prices/price-history.service';
import { PriceStore } from '../src/prices/price.store';
import { TIP, balanceSetup, blockHash, esploraTx, numberedTxid, stats } from './balance-history.fixtures';
import { p2wpkh, txid, walletCodeAsync } from './bitcoin-fixtures';
import { CHANGE, DESTINATION, FOREIGN, RECEIVE } from './bitcoin-service.fixtures';

const NOW = 1_800_000_000;
const HOUR = 3600;
const DAY = 24 * HOUR;

type Overrides = Partial<BitcoinBalanceHistoryRequestDto>;
type Context = ReturnType<typeof balanceSetup>;

const dto = (overrides: Overrides = {}): BitcoinBalanceHistoryRequestDto => ({
  addresses: [RECEIVE, CHANGE],
  currency: 'chf',
  period: '1w',
  ...overrides,
});

/** A BitcoinRegtest balance history of RECEIVE alone, unless `overrides` says otherwise. */
const run = (context: Context, overrides: Overrides = {}) =>
  context.service.balanceHistory('BitcoinRegtest', dto({ addresses: [RECEIVE], ...overrides }));

const fiat = (sats: number, price: number) => Math.round((sats / 100_000_000) * price * 100) / 100;

/** An address with `count` incoming payments of 1000 sats, one per hour back from NOW, in Esplora pages of 25. */
function hourlyHistory(address: string, count: number): Record<string, unknown> {
  const txs = Array.from({ length: count }, (_, index) =>
    esploraTx(numberedTxid(index + 1), NOW - (index + 1) * HOUR, { [FOREIGN]: 1000 }, { [address]: 1000 }),
  );
  const routes: Record<string, unknown> = { [`address/${address}`]: stats(count * 1000, count) };
  routes[`address/${address}/txs/chain`] = txs.slice(0, 25);
  for (let start = 25; start < count; start += 25) {
    routes[`address/${address}/txs/chain/${numberedTxid(start)}`] = txs.slice(start, start + 25);
  }
  return routes;
}

describe('buildBalanceTimeline', () => {
  const prices = [{ time: 0, price: 10_000 }];

  it('counts a transaction between wallet addresses once, with the fee as its net change', () => {
    const transfer: EsploraTx = {
      txid: txid('c'),
      confirmed: true,
      height: 1,
      time: NOW - DAY,
      fee: 500,
      inputs: [{ address: RECEIVE, value: 10_000 }],
      outputs: [{ address: CHANGE, value: 9_500 }],
    };
    const timeline = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW - 2 * DAY,
      prices,
      maxPoints: 3,
      addresses: [
        { address: RECEIVE, confirmed: 0, unconfirmed: 0, knownFrom: null, transactions: [transfer] },
        { address: CHANGE, confirmed: 9_500, unconfirmed: 0, knownFrom: null, transactions: [transfer] },
      ],
    });
    expect(timeline.complete).toBe(true);
    expect(timeline.points.map((point) => `${point.time}:${point.btc}`)).toEqual([
      `${NOW - 2 * DAY}:10000`,
      `${NOW - DAY}:9500`,
      `${NOW}:9500`,
    ]);
  });

  it('shows a negative dip from out-of-order block times as 0', () => {
    const late: EsploraTx = {
      txid: txid('d'),
      confirmed: true,
      height: 1,
      time: NOW - HOUR,
      fee: 0,
      inputs: [],
      outputs: [{ address: RECEIVE, value: 1000 }],
    };
    const timeline = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW - 2 * DAY,
      prices,
      maxPoints: 2,
      addresses: [{ address: RECEIVE, confirmed: 0, unconfirmed: 0, knownFrom: null, transactions: [late] }],
    });
    expect(timeline.points.map((point) => point.btc)).toEqual(['0', '0']);
  });

  it('answers a single point when the period starts at now', () => {
    const timeline = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW,
      prices,
      addresses: [{ address: RECEIVE, confirmed: 5000, unconfirmed: -1000, knownFrom: null, transactions: [] }],
    });
    expect(timeline.points).toEqual([{ time: NOW, btc: '4000', fiat: 0.4 }]);
  });

  it('never answers more than the point cap', () => {
    const timeline = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW - 365 * DAY,
      prices,
      addresses: [{ address: RECEIVE, confirmed: 0, unconfirmed: 0, knownFrom: null, transactions: [] }],
    });
    expect(timeline.points).toHaveLength(120);
    expect(timeline.points[0].time).toBe(NOW - 365 * DAY);
    expect(timeline.points[119].time).toBe(NOW);
  });
});

describe('BitcoinBalanceHistoryService', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reconstructs the balance backwards from the current one and values it with the price history', async () => {
    const t1 = NOW - 5 * DAY;
    const t2 = NOW - 2 * DAY;
    const funding = esploraTx(txid('a'), t1, { [FOREIGN]: 300_000 }, { [RECEIVE]: 200_000, [FOREIGN]: 99_000 });
    const payment = esploraTx(txid('b'), t2, { [RECEIVE]: 200_000 }, { [DESTINATION]: 50_000, [CHANGE]: 149_000 });
    const prices = [
      { time: NOW - 8 * DAY, price: 40_000 },
      { time: NOW - 3 * DAY, price: 50_000 },
      { time: NOW, price: 60_000 },
    ];
    const context = balanceSetup({
      prices,
      routes: {
        [`address/${RECEIVE}`]: stats(0, 2),
        [`address/${RECEIVE}/txs/chain`]: [payment, funding],
        [`address/${CHANGE}`]: stats(149_000, 1, 1_000, 1),
        [`address/${CHANGE}/txs/chain`]: [payment],
      },
    });

    const result = await run(context, { addresses: [RECEIVE, CHANGE, RECEIVE.toUpperCase()] });

    expect(result).toMatchObject({
      blockchain: 'BitcoinRegtest',
      currency: 'chf',
      period: '1w',
      testValue: true,
      complete: true,
    });
    expect(result.points).toHaveLength(120);
    expect(result.points[0].time).toBe(NOW - 7 * DAY);
    expect(result.points[119]).toEqual({ time: NOW, btc: '150000', fiat: 90 });
    for (const point of result.points.slice(0, -1)) {
      const sats = point.time >= t2 ? 149_000 : point.time >= t1 ? 200_000 : 0;
      expect(point).toEqual({ time: point.time, btc: String(sats), fiat: fiat(sats, priceAt(prices, point.time)) });
    }
    expect(new Set(result.points.map((point) => point.btc))).toEqual(new Set(['0', '200000', '149000', '150000']));
    expect(context.prices.series).toHaveBeenCalledWith('chf', '1w');
    // The chain tip is read before and again after all addresses, and the stats of every address are read again, to
    // see that the wallet did not change in between.
    const expected = [
      'blocks/tip/hash',
      `address/${CHANGE}`,
      `address/${CHANGE}/txs/chain`,
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${CHANGE}`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
    ];
    expect([...context.paths].sort()).toEqual(expected.sort());
  });

  it('caps the pages per address and starts the skew after the block time of the oldest block read', async () => {
    const context = balanceSetup({ routes: hourlyHistory(RECEIVE, 200) });
    const result = await run(context, { period: 'all' });
    const read = BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS * 25;
    const skewHours = BLOCK_TIME_SKEW_SECONDS / HOUR;
    expect(result.complete).toBe(false);
    expect(result.points).toHaveLength(120);
    // An unread older transaction can carry a block time up to the skew after the oldest one read.
    expect(result.points[0]).toMatchObject({
      time: NOW - (read - skewHours) * HOUR,
      btc: String(200_000 - (read - skewHours - 1) * 1000),
    });
    expect(result.points[119]).toMatchObject({ time: NOW, btc: '200000' });
    const pages = context.paths.filter((path) => path.includes('/txs/chain'));
    expect(pages).toHaveLength(BALANCE_HISTORY_MAX_PAGES_PER_ADDRESS);
    expect(pages).not.toContain(`address/${RECEIVE}/txs/chain/${numberedTxid(read)}`);
  });

  it('reads pages past the period start up to the cap and stays complete when the period is covered', async () => {
    const context = balanceSetup({ routes: hourlyHistory(RECEIVE, 200) });
    const result = await run(context, { period: '1d' });
    expect(result.complete).toBe(true);
    expect(context.paths).toEqual([
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${RECEIVE}/txs/chain/${numberedTxid(25)}`,
      `address/${RECEIVE}/txs/chain/${numberedTxid(50)}`,
      `address/${RECEIVE}/txs/chain/${numberedTxid(75)}`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
    ]);
    // Transactions 1 to 23 hours ago lie after the first point; the one exactly 24 hours ago is already in it.
    expect(result.points[0]).toMatchObject({ time: NOW - DAY, btc: String(200_000 - 23 * 1000) });
  });

  it('reads every page of an address with fewer transactions than the cap', async () => {
    const context = balanceSetup({ routes: hourlyHistory(RECEIVE, 60) });
    const result = await run(context, { period: '1d' });
    expect(result.complete).toBe(true);
    expect(context.paths).toEqual([
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${RECEIVE}/txs/chain/${numberedTxid(25)}`,
      `address/${RECEIVE}/txs/chain/${numberedTxid(50)}`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
    ]);
    expect(result.points[0]).toMatchObject({ time: NOW - DAY, btc: String(60_000 - 23 * 1000) });
  });

  it('counts a transaction on an older page whose block time is later than the period start', async () => {
    // Esplora pages go by height. The 25th transaction (page 1) has a block time before the period start, but the
    // 26th, in a lower block on page 2, has a later block time inside the period.
    const txs = Array.from({ length: 26 }, (_, index) => {
      const time = index === 25 ? NOW - DAY + HOUR / 2 : NOW - (index + 1) * HOUR;
      return esploraTx(numberedTxid(index + 1), time, { [FOREIGN]: 1000 }, { [RECEIVE]: 1000 });
    });
    const context = balanceSetup({
      routes: {
        [`address/${RECEIVE}`]: stats(26_000, 26),
        [`address/${RECEIVE}/txs/chain`]: txs.slice(0, 25),
        [`address/${RECEIVE}/txs/chain/${numberedTxid(25)}`]: txs.slice(25),
      },
    });

    const result = await run(context, { period: '1d' });

    expect(result.complete).toBe(true);
    expect(context.paths).toContain(`address/${RECEIVE}/txs/chain/${numberedTxid(25)}`);
    // After the first point: the transactions 1 to 23 hours ago and the late-stamped 26th one.
    expect(result.points[0]).toMatchObject({ time: NOW - DAY, btc: String(26_000 - 24 * 1000) });
    // From its block time on, the late-stamped transaction is part of the balance.
    const lateIndex = result.points.findIndex((point) => point.time >= NOW - DAY + HOUR / 2);
    expect(result.points[lateIndex - 1].btc).toBe('2000');
    expect(result.points[lateIndex].btc).toBe('3000');
  });

  it.each(['1d', '1w', '1m', '1y'])('answers zeros for a wallet without history over %s', async (period) => {
    const context = balanceSetup({
      routes: { [`address/${RECEIVE}`]: stats(0, 0), [`address/${CHANGE}`]: stats(0, 0) },
    });
    const result = await run(context, { addresses: [RECEIVE, CHANGE], period });
    expect(result.complete).toBe(true);
    expect(result.points).toHaveLength(120);
    expect(result.points.every((point) => point.btc === '0' && point.fiat === 0)).toBe(true);
    expect([...context.paths].sort()).toEqual(
      [
        'blocks/tip/hash',
        `address/${CHANGE}`,
        `address/${RECEIVE}`,
        `address/${CHANGE}`,
        `address/${RECEIVE}`,
        'blocks/tip/hash',
      ].sort(),
    );
  });

  it('starts an empty history over all at the first price', async () => {
    const context = balanceSetup({
      prices: [
        { time: NOW - 1000 * DAY, price: 1000 },
        { time: NOW, price: 2000 },
      ],
      routes: { [`address/${RECEIVE}`]: stats(0, 0) },
    });
    const result = await run(context, { period: 'all' });
    expect(result.points[0]).toEqual({ time: NOW - 1000 * DAY, btc: '0', fiat: 0 });
  });

  it('starts a history over all at the oldest transaction', async () => {
    const context = balanceSetup({ routes: hourlyHistory(RECEIVE, 10) });
    const result = await run(context, { period: 'all' });
    expect(result.complete).toBe(true);
    expect(result.points[0]).toMatchObject({ time: NOW - 10 * HOUR, btc: '1000' });
  });

  it('shows unconfirmed funds only in the last point', async () => {
    const context = balanceSetup({ routes: { [`address/${RECEIVE}`]: stats(0, 0, 5000, 1) } });
    const result = await run(context);
    expect(result.points.slice(0, -1).every((point) => point.btc === '0')).toBe(true);
    expect(result.points[119].btc).toBe('5000');
  });

  it('reports the history incomplete when Esplora answers a short page before every transaction', async () => {
    const routes = hourlyHistory(RECEIVE, 10);
    routes[`address/${RECEIVE}`] = stats(10_000, 20);
    const result = await run(balanceSetup({ routes }));
    expect(result.complete).toBe(false);
    // The last transaction read (the oldest by height) has a block time 10 hours ago; the points start the skew later.
    const start = NOW - 10 * HOUR + BLOCK_TIME_SKEW_SECONDS;
    const after = Array.from({ length: 10 }, (_, index) => NOW - (index + 1) * HOUR).filter((time) => time > start);
    expect(result.points[0]).toMatchObject({ time: start, btc: String(10_000 - after.length * 1000) });
  });

  it('anchors the skew at the oldest block read, not at an earlier block time of a newer block', async () => {
    // Esplora answers a short page of 10 transactions out of 20. The 5th one, in a newer block than the 10th, carries
    // an out-of-order block time 30 hours ago: anchored there, the skew would end before the period start and claim
    // the period covered, although the unread transactions in lower blocks can carry times up to the skew after the
    // 10th one (10 hours ago).
    const times = Array.from({ length: 10 }, (_, index) => (index === 4 ? NOW - 30 * HOUR : NOW - (index + 1) * HOUR));
    const txs = times.map((time, index) =>
      esploraTx(numberedTxid(index + 1), time, { [FOREIGN]: 1000 }, { [RECEIVE]: 1000 }),
    );
    const context = balanceSetup({
      routes: { [`address/${RECEIVE}`]: stats(10_000, 20), [`address/${RECEIVE}/txs/chain`]: txs },
    });

    const result = await run(context, { period: '1d' });

    expect(result.complete).toBe(false);
    const start = NOW - 10 * HOUR + BLOCK_TIME_SKEW_SECONDS;
    const after = times.filter((time) => time > start);
    // 1, 2, 3, 4 and 6 hours ago; the out-of-order one (30 hours ago) is already in the first point.
    expect(after).toHaveLength(5);
    expect(result.points[0]).toMatchObject({ time: start, btc: String(10_000 - after.length * 1000) });
  });

  it('reports the history incomplete when Esplora answers an empty first page', async () => {
    const context = balanceSetup({
      routes: { [`address/${RECEIVE}`]: stats(5000, 5), [`address/${RECEIVE}/txs/chain`]: [] },
    });
    const result = await run(context, { period: '1d' });
    expect(result.complete).toBe(false);
    // Nothing was read, so the balance is known exactly only at now.
    expect(result.points).toEqual([{ time: NOW, btc: '5000', fiat: 2.5 }]);
  });

  it.each<[string, string, boolean]>([
    ['Bitcoin', p2wpkh(1, MAINNET_PARAMS), false],
    ['BitcoinTestnet4', p2wpkh(1, TESTNET_PARAMS), true],
    ['BitcoinRegtest', RECEIVE, true],
  ])('flags %s with testValue %s', async (blockchain, address, testValue) => {
    const context = balanceSetup({ routes: { [`address/${address}`]: stats(0, 0) } });
    const result = await context.service.balanceHistory(blockchain, dto({ addresses: [address] }));
    expect(result.testValue).toBe(testValue);
    expect(result.blockchain).toBe(blockchain);
  });

  it.each<[string, string, Overrides, number, string]>([
    ['an unknown blockchain', 'Litecoin', {}, 404, 'EsploraNotConfigured'],
    ['no address', 'BitcoinRegtest', { addresses: [] }, 400, 'AddressInvalid'],
    ['51 addresses', 'BitcoinRegtest', { addresses: new Array(51).fill(RECEIVE) }, 400, 'AddressInvalid'],
    ['an address of another network', 'Bitcoin', {}, 400, 'AddressInvalid'],
    ['an unknown currency', 'BitcoinRegtest', { currency: 'gbp' }, 400, 'CurrencyInvalid'],
    ['an unknown period', 'BitcoinRegtest', { period: '5y' }, 400, 'PeriodInvalid'],
  ])('refuses %s before any request', async (_case, blockchain, overrides, status, code) => {
    const context = balanceSetup();
    await expect(walletCodeAsync(() => context.service.balanceHistory(blockchain, dto(overrides)))).resolves.toEqual({
      status,
      code,
    });
    expect(context.transport.request).not.toHaveBeenCalled();
    expect(context.prices.series).not.toHaveBeenCalled();
  });

  it('answers 503 PricesNotSynced from the database before any Esplora request', async () => {
    const store = { series: jest.fn(async () => null) };
    const priceService = new PriceHistoryService(store as unknown as PriceStore);
    const context = balanceSetup({ priceService });
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({
      status: 503,
      code: 'PricesNotSynced',
    });
    expect(store.series).toHaveBeenCalledWith('chf', '1w');
    expect(context.transport.request).not.toHaveBeenCalled();
  });

  it('answers the error of the price series and no points', async () => {
    const context = balanceSetup({ routes: { [`address/${RECEIVE}`]: stats(0, 0) } });
    context.prices.series.mockRejectedValueOnce(walletError(503, 'PricesNotSynced'));
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 503, code: 'PricesNotSynced' });
    expect(context.transport.request).not.toHaveBeenCalled();
  });

  it('answers 502 when Esplora fails', async () => {
    const context = balanceSetup();
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 502, code: 'OutboundRequestFailed' });
  });

  it('answers 502 for a confirmed transaction without a block time', async () => {
    const context = balanceSetup({
      routes: {
        [`address/${RECEIVE}`]: stats(1000, 1),
        [`address/${RECEIVE}/txs/chain`]: [esploraTx(txid('e'), null, { [FOREIGN]: 1000 }, { [RECEIVE]: 1000 })],
      },
    });
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 502, code: 'OutboundRequestFailed' });
  });

  it('reads the history again when a block confirms a mempool transaction during the read', async () => {
    const old = esploraTx(txid('f'), NOW - 5 * DAY, { [FOREIGN]: 1000 }, { [RECEIVE]: 1000 });
    const incoming = esploraTx(txid('1'), NOW - HOUR, { [FOREIGN]: 5000 }, { [RECEIVE]: 5000 });
    const context = balanceSetup({
      routes: { [`address/${RECEIVE}/txs/chain`]: [incoming, old] },
      // First the incoming payment is in the mempool; the chain page already shows it confirmed, and the tip moved.
      sequences: {
        'blocks/tip/hash': [blockHash(1), blockHash(2)],
        [`address/${RECEIVE}`]: [stats(1000, 1, 5000, 1), stats(6000, 2)],
      },
    });

    const result = await run(context);

    expect(result.complete).toBe(true);
    expect(result.points[119]).toMatchObject({ time: NOW, btc: '6000' });
    for (const point of result.points.slice(0, -1)) {
      const sats = point.time >= NOW - HOUR ? 6000 : point.time >= NOW - 5 * DAY ? 1000 : 0;
      expect(point.btc).toBe(String(sats));
    }
    expect(result.points.some((point) => point.btc === '1000')).toBe(true);
    expect(context.paths).toEqual([
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
    ]);
  });

  it('reads every address again when a block between two address reads moves funds between them', async () => {
    // A self-transfer RECEIVE -> CHANGE (fee 500) confirms while the wallet is read: CHANGE is read before the block
    // (no transaction yet), RECEIVE after it. Summed as read, the current balance would be 0 instead of 9 500.
    const funding = esploraTx(txid('3'), NOW - 3 * DAY, { [FOREIGN]: 10_000 }, { [RECEIVE]: 10_000 });
    const transfer = esploraTx(txid('4'), NOW - HOUR, { [RECEIVE]: 10_000 }, { [CHANGE]: 9_500 });
    const context = balanceSetup({
      routes: {
        [`address/${RECEIVE}`]: stats(0, 2),
        [`address/${RECEIVE}/txs/chain`]: [transfer, funding],
        [`address/${CHANGE}/txs/chain`]: [transfer],
      },
      sequences: {
        'blocks/tip/hash': [blockHash(1), blockHash(2)],
        [`address/${CHANGE}`]: [stats(0, 0), stats(9_500, 1)],
      },
    });

    const result = await run(context, { addresses: [RECEIVE, CHANGE] });

    expect(result.complete).toBe(true);
    expect(result.points[119]).toMatchObject({ time: NOW, btc: '9500' });
    for (const point of result.points.slice(0, -1)) {
      const sats = point.time >= NOW - HOUR ? 9_500 : point.time >= NOW - 3 * DAY ? 10_000 : 0;
      expect(point.btc).toBe(String(sats));
    }
    // Each round reads the stats of every address twice (before its pages and after all addresses).
    expect(context.paths.filter((path) => path === 'blocks/tip/hash')).toHaveLength(3);
    expect(context.paths.filter((path) => path === `address/${CHANGE}`)).toHaveLength(4);
    expect(context.paths.filter((path) => path === `address/${RECEIVE}`)).toHaveLength(4);
  });

  it('reads every address again when a mempool transfer between them arrives between two address reads', async () => {
    // A self-transfer RECEIVE -> CHANGE (fee 500) enters the mempool while the wallet is read; the chain tip stays.
    // CHANGE is read after it (+9 500 unconfirmed), RECEIVE before it (no mempool spend yet). Summed as read, the
    // current balance would be 19 500 instead of 9 500, a state the wallet never held.
    const funding = esploraTx(txid('5'), NOW - 3 * DAY, { [FOREIGN]: 10_000 }, { [RECEIVE]: 10_000 });
    const context = balanceSetup({
      routes: {
        [`address/${RECEIVE}/txs/chain`]: [funding],
        [`address/${CHANGE}`]: stats(0, 0, 9_500, 1),
      },
      sequences: {
        [`address/${RECEIVE}`]: [stats(10_000, 1), stats(10_000, 1, -10_000, 1)],
      },
    });

    const result = await run(context, { addresses: [RECEIVE, CHANGE] });

    expect(result.complete).toBe(true);
    expect(result.points[119]).toMatchObject({ time: NOW, btc: '9500' });
    for (const point of result.points.slice(0, -1)) {
      expect(point.btc).toBe(point.time >= NOW - 3 * DAY ? '10000' : '0');
    }
    expect(context.paths.filter((path) => path === 'blocks/tip/hash')).toHaveLength(3);
    expect(context.paths.filter((path) => path === `address/${CHANGE}`)).toHaveLength(4);
    expect(context.paths.filter((path) => path === `address/${RECEIVE}`)).toHaveLength(4);
  });

  it('answers 502 when the unconfirmed part of an address changes again during the second read', async () => {
    // The chain tip stays; only the mempool part of RECEIVE differs between the two reads of each round.
    const context = balanceSetup({
      sequences: {
        [`address/${RECEIVE}`]: [stats(0, 0), stats(0, 0, 5000, 1), stats(0, 0), stats(0, 0, 5000, 1)],
      },
    });
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 502, code: 'OutboundRequestFailed' });
    expect(context.paths).toEqual([
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
    ]);
  });

  it('answers 502 when the chain tip changes again during the second read', async () => {
    const context = balanceSetup({
      routes: {
        [`address/${RECEIVE}`]: stats(1000, 1),
        [`address/${RECEIVE}/txs/chain`]: [esploraTx(txid('2'), NOW - HOUR, { [FOREIGN]: 1000 }, { [RECEIVE]: 1000 })],
      },
      sequences: { 'blocks/tip/hash': [blockHash(1), blockHash(2), blockHash(3)] },
    });
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 502, code: 'OutboundRequestFailed' });
    expect(context.paths).toEqual([
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
      `address/${RECEIVE}`,
      `address/${RECEIVE}/txs/chain`,
      `address/${RECEIVE}`,
      'blocks/tip/hash',
    ]);
  });

  it.each<[string, unknown]>([
    ['a malformed', 'not-a-hash'],
    ['a JSON', { hash: TIP }],
  ])('answers 502 for %s chain tip hash', async (_case, tip) => {
    const context = balanceSetup({ routes: { 'blocks/tip/hash': tip, [`address/${RECEIVE}`]: stats(0, 0) } });
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 502, code: 'OutboundRequestFailed' });
  });

  it('answers 502 when the chain tip cannot be read', async () => {
    const context = balanceSetup({ routes: { [`address/${RECEIVE}`]: stats(0, 0) } });
    delete context.routes['blocks/tip/hash'];
    await expect(walletCodeAsync(() => run(context))).resolves.toEqual({ status: 502, code: 'OutboundRequestFailed' });
    expect(context.paths).toEqual(['blocks/tip/hash']);
  });

  it('values points older than the price series with its first price', async () => {
    const context = balanceSetup({
      prices: [
        { time: NOW - 6 * DAY, price: 30_000 },
        { time: NOW, price: 60_000 },
      ],
      routes: { [`address/${RECEIVE}`]: stats(100_000_000, 0) },
    });
    const result = await run(context, { period: '1w' });
    expect(result.points[0]).toEqual({ time: NOW - 7 * DAY, btc: '100000000', fiat: 30_000 });
    expect(result.points[119]).toEqual({ time: NOW, btc: '100000000', fiat: 60_000 });
  });
});
