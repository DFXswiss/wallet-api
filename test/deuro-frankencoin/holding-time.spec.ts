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

  it.each([
    ['no FPS before: the whole time', 0n, READ_AT, 5n, 90],
    ['as many again: half of the time counts', 100n, 60 * DAY, 100n, 60],
    ['a sellable balance: locked again', 100n, 90 * DAY, 100n, 45],
  ])('counts the time held only for the balance held, %s', (_case, balance, holdingDuration, received, days) => {
    const state = { balance, canRedeem: holdingDuration >= 90 * DAY, holdingDuration, readAt: READ_AT };
    expect(redemptionAfterReceiving(state, received)).toEqual({
      redeemable: false,
      redeemableFrom: READ_AT + days * DAY,
    });
  });

  it('stays now when the time held is long enough for the larger balance', () => {
    const state = { balance: 100n, canRedeem: true, holdingDuration: 180 * DAY, readAt: READ_AT };
    expect(redemptionAfterReceiving(state, 100n)).toEqual({ redeemable: true, redeemableFrom: null });
    expect(redemptionAfterReceiving(state, 101n).redeemable).toBe(false);
  });

  it('stays as it is when nothing is received', () => {
    const state = { balance: 1n, canRedeem: true, holdingDuration: 90 * DAY, readAt: READ_AT };
    expect(redemptionAfterReceiving(state, 0n)).toEqual({ redeemable: true, redeemableFrom: null });
  });
});
