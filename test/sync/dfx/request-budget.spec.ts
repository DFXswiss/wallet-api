import { RequestBudget } from '../../../src/sync/dfx/request-budget';

describe('request budget of a DFX API route', () => {
  it('allows the limit within the window and frees each request one window after it', () => {
    let now = 1_000;
    const budget = new RequestBudget(3, 60_000, () => now);
    expect(budget.available()).toBe(3);
    expect([budget.take(), budget.take()]).toEqual([true, true]);
    now += 30_000;
    expect(budget.take()).toBe(true);
    expect(budget.available()).toBe(0);
    expect(budget.take()).toBe(false);
    // a sliding window: the first two leave exactly one window after they were taken, the third later
    now = 1_000 + 60_000;
    expect(budget.available()).toBe(2);
    now = 31_000 + 60_000;
    expect(budget.available()).toBe(3);
  });

  it('counts the whole budget as used at the start when asked, for one window', () => {
    let now = 5_000;
    const budget = new RequestBudget(2, 60_000, () => now, true);
    expect(budget.take()).toBe(false);
    now += 59_999;
    expect(budget.available()).toBe(0);
    now += 1;
    expect(budget.available()).toBe(2);
    expect(new RequestBudget(2, 60_000, () => now).available()).toBe(2);
  });

  it('uses the rest of the budget up at once, after a 429', () => {
    let now = 0;
    const budget = new RequestBudget(4, 60_000, () => now);
    budget.take();
    now = 10_000;
    budget.useUp();
    expect(budget.take()).toBe(false);
    now = 69_999;
    expect(budget.available()).toBe(0);
    now = 70_000;
    expect(budget.available()).toBe(4);
  });

  it('uses the clock by default', () => {
    const budget = new RequestBudget(1, 60_000);
    expect(budget.take()).toBe(true);
    expect(budget.take()).toBe(false);
  });
});
