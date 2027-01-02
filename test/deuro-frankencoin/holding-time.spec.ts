import { redemptionAfter, redemptionOf } from '../../src/deuro-frankencoin/holding-time';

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

  /** FPS received or, below zero, sent so many days after the state. */
  const after = (days: number, amount: bigint) => ({
    received: amount > 0n ? amount : 0n,
    sent: amount < 0n ? -amount : 0n,
    at: READ_AT + days * DAY,
  });
  /** An address that held this balance for so many days at its state. */
  const held = (balance: bigint, days: number) => ({
    balance,
    canRedeem: days >= 90,
    holdingDuration: days * DAY,
    readAt: READ_AT,
  });

  it.each([
    ['no FPS before: the whole time', held(0n, 1_000), [after(0, 5n)], 90],
    ['as many again: half of the time counts', held(100n, 60), [after(0, 100n)], 60],
    ['a sellable balance: locked again', held(100n, 90), [after(0, 100n)], 45],
    // The old half is held since 60 days before the state, the new one since 40 days after it.
    ['as many again 40 days later', held(100n, 60), [after(40, 100n)], 80],
    ['no FPS before, and the first ones long after the state', held(0n, 1_000), [after(200, 5n)], 290],
    ['several times', held(100n, 60), [after(20, 100n), after(40, 100n), after(80, 100n)], 110],
    ['all sent, and then new ones', held(100n, 200), [after(5, -100n), after(10, 100n)], 100],
    // Averaged to 20 days before the state; sending most of them changes nothing of it.
    ['as many again, and most sent', held(100n, 60), [after(20, 100n), after(30, -190n)], 70],
    // The order within a block is not known: what went out counts as sent first.
    ['some sent and received in one block', held(100n, 60), [{ received: 100n, sent: 50n, at: READ_AT }], 70],
    ['received and mostly sent in one block', held(10n, 60), [{ received: 100n, sent: 50n, at: READ_AT }], 90],
  ])('counts the time of what came in from its own time, %s', (_case, state, movements, days) => {
    expect(redemptionAfter(state, movements)).toEqual({ redeemable: false, redeemableFrom: READ_AT + days * DAY });
  });

  it('rounds to the later second', () => {
    const state = { balance: 2n, canRedeem: false, holdingDuration: 10, readAt: READ_AT };
    expect(redemptionAfter(state, [after(0, 1n)]).redeemableFrom).toBe(READ_AT + 90 * DAY - 6);
  });

  it('stays now when the time held is long enough for the larger balance, at the time of the last movement', () => {
    const now = { redeemable: true, redeemableFrom: null as null };
    expect(redemptionAfter(held(100n, 180), [after(0, 100n)])).toEqual(now);
    expect(redemptionAfter(held(100n, 180), [after(0, 101n)]).redeemable).toBe(false);
    expect(redemptionAfter(held(100n, 200), [after(1, 100n), after(2, -100n)])).toEqual(now);
    expect(redemptionAfter(held(100n, 200), [after(1, -100n), after(2, 100n)]).redeemable).toBe(false);
  });

  it('is not now by time alone when the contract said no', () => {
    // The 90 days were over on day 10; no time before the last movement, at which it is judged, is named.
    expect(redemptionAfter(held(100n, 80), [after(20, -50n)])).toEqual({
      redeemable: false,
      redeemableFrom: READ_AT + 20 * DAY,
    });
  });

  it('stays as it is when nothing moved, and never without FPS', () => {
    expect(redemptionAfter(held(1n, 90), [])).toEqual({ redeemable: true, redeemableFrom: null });
    expect(redemptionAfter(held(5n, 90), [after(1, -5n)])).toEqual({ redeemable: false, redeemableFrom: null });
  });
});
