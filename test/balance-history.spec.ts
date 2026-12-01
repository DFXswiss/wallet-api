import { buildBalanceTimeline } from '../src/bitcoin/balance-history';

const NOW = 1_800_000_000;
const HOUR = 3600;
const DAY = 24 * HOUR;

// The balance series of POST balance-history; the route itself reads the database (test/chain/*.db-spec.ts).
describe('buildBalanceTimeline', () => {
  const prices = [{ time: 0, price: 10_000 }];

  it('subtracts the net change of every later transaction from the current balance, in any input order', () => {
    const points = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW - 2 * DAY,
      confirmed: 9_500,
      total: 9_500,
      prices,
      maxPoints: 3,
      nets: [
        { time: NOW - DAY, net: -500 },
        { time: NOW - 3 * DAY, net: 10_000 },
      ],
    });
    expect(points.map((point) => `${point.time}:${point.btc}`)).toEqual([
      `${NOW - 2 * DAY}:10000`,
      `${NOW - DAY}:9500`,
      `${NOW}:9500`,
    ]);
    expect(points[0].fiat).toBe(1);
  });

  it('shows a negative dip from out-of-order block times as 0, and the unconfirmed part only at now', () => {
    const points = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW - 2 * DAY,
      confirmed: 0,
      total: -10,
      prices,
      maxPoints: 2,
      nets: [{ time: NOW - HOUR, net: 1000 }],
    });
    expect(points.map((point) => point.btc)).toEqual(['0', '0']);
  });

  it('answers a single point when the period starts at now', () => {
    const points = buildBalanceTimeline({ now: NOW, periodStart: NOW, confirmed: 5000, total: 4000, prices, nets: [] });
    expect(points).toEqual([{ time: NOW, btc: '4000', fiat: 0.4 }]);
  });

  it('never answers more than the point cap', () => {
    const points = buildBalanceTimeline({
      now: NOW,
      periodStart: NOW - 365 * DAY,
      confirmed: 0,
      total: 0,
      prices,
      nets: [],
    });
    expect(points).toHaveLength(120);
    expect(points[0].time).toBe(NOW - 365 * DAY);
    expect(points[119].time).toBe(NOW);
  });

  it('starts `all` at the oldest transaction, or at the first price without one', () => {
    const base = { now: NOW, periodStart: null, confirmed: 7, total: 7, maxPoints: 5 };
    const withTx = buildBalanceTimeline({ ...base, prices, nets: [{ time: NOW - 4 * DAY, net: 7 }] });
    expect(withTx[0]).toMatchObject({ time: NOW - 4 * DAY, btc: '7' });
    const without = buildBalanceTimeline({ ...base, prices: [{ time: NOW - 8 * DAY, price: 1 }], nets: [] });
    expect(without[0].time).toBe(NOW - 8 * DAY);
    expect(without).toHaveLength(5);
  });
});
