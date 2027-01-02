import { redemptionAfterReceiving, redemptionOf } from '../../src/deuro-frankencoin/holding-time';

const READ_AT = 1_798_647_743;
const DAY = 86_400;

describe('when FPS can be sold', () => {
  it('is now once the contract says so', () => {
    const state = { balance: 1n, canRedeem: true, holdingDuration: 90 * DAY, readAt: READ_AT };
    expect(redemptionOf(state)).toEqual({ redeemable: true, redeemableFrom: null });
  });

  it('is after what is missing of the 90 days otherwise', () => {
    const state = { balance: 1n, canRedeem: false, holdingDuration: 1_086_076, readAt: READ_AT };
    expect(redemptionOf(state)).toEqual({ redeemable: false, redeemableFrom: 1_805_337_667 });
  });

  it('is never without FPS, although the contract says yes', () => {
    const state = { balance: 0n, canRedeem: true, holdingDuration: READ_AT, readAt: READ_AT };
    expect(redemptionOf(state)).toEqual({ redeemable: false, redeemableFrom: null });
  });

  /** FPS received so many days after the state. */
  const after = (days: number, amount: bigint) => ({ amount, at: READ_AT + days * DAY });
  const held = (balance: bigint, days: number) => ({
    balance,
    canRedeem: days >= 90,
    holdingDuration: days * DAY,
    readAt: READ_AT,
  });

  it.each([
    ['no FPS before: the whole time', held(5n, 1_000), [after(0, 5n)], 90],
    ['as many again: half of the time counts', held(200n, 60), [after(0, 100n)], 60],
    ['a sellable balance: locked again', held(200n, 90), [after(0, 100n)], 45],
    // The old half is held since 60 days before the state, the new one since 40 days after it.
    ['as many again 40 days later', held(200n, 60), [after(40, 100n)], 80],
    ['no FPS before, and the first ones long after the state', held(5n, 1_000), [after(200, 5n)], 290],
    ['several times, in any order', held(400n, 60), [after(40, 100n), after(80, 100n), after(20, 100n)], 110],
    // 100 of these 150 came in last. What is left is never more of the older ones than that.
    ['more than is left of it', held(150n, 1_000), [after(10, 100n), after(40, 100n)], 120],
  ])('counts FPS received since the state from their own time, %s', (_case, state, received, days) => {
    expect(redemptionAfterReceiving(state, received)).toEqual({
      redeemable: false,
      redeemableFrom: READ_AT + days * DAY,
    });
  });

  it('is never earlier than the contract says, whatever went out in between', () => {
    // Equity weighs the time of the balance with that of what comes in; what goes out takes of all alike.
    const steps = [
      [10, 100n],
      [20, -150n],
      [50, 30n],
      [55, -20n],
      [70, 1n],
    ] as const;
    let [balance, heldSince] = [100n, READ_AT - 80 * DAY];
    for (const [day, amount] of steps) {
      if (amount > 0n) {
        const sum = Number(balance) * heldSince + Number(amount) * (READ_AT + day * DAY);
        heldSince = sum / Number(balance + amount);
      }
      balance += amount;
    }
    const received = steps.filter(([, amount]) => amount > 0n).map(([day, amount]) => after(day, amount));
    const { redeemable, redeemableFrom } = redemptionAfterReceiving(held(balance, 80), received);
    expect(redeemable).toBe(false);
    expect(redeemableFrom).toBeGreaterThanOrEqual(heldSince + 90 * DAY);
  });

  it('rounds to the later second', () => {
    const state = { balance: 3n, canRedeem: false, holdingDuration: 10, readAt: READ_AT };
    const { redeemableFrom } = redemptionAfterReceiving(state, [{ amount: 1n, at: READ_AT }]);
    expect(redeemableFrom).toBe(READ_AT + 90 * DAY - 6);
  });

  it('stays now when the time held is long enough for the larger balance', () => {
    expect(redemptionAfterReceiving(held(200n, 180), [after(0, 100n)])).toEqual({
      redeemable: true,
      redeemableFrom: null,
    });
    expect(redemptionAfterReceiving(held(201n, 180), [after(0, 101n)]).redeemable).toBe(false);
    expect(redemptionAfterReceiving(held(200n, 180), [after(1, 100n)]).redeemable).toBe(false);
  });

  it('stays as it is when nothing is received, and never without FPS', () => {
    expect(redemptionAfterReceiving(held(1n, 90), [])).toEqual({ redeemable: true, redeemableFrom: null });
    expect(redemptionAfterReceiving(held(0n, 90), [after(1, 5n)])).toEqual({
      redeemable: false,
      redeemableFrom: null,
    });
  });
});
