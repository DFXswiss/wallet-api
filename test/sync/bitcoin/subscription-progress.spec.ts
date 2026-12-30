import { SubscriptionProgress } from '../../../src/sync/bitcoin/subscription-progress';

describe('SubscriptionProgress', () => {
  let now: number;
  let progress: SubscriptionProgress;

  beforeEach(() => {
    now = 1_000;
    progress = new SubscriptionProgress(() => now);
  });

  /** Does the step 10 s later and answers whether it was an advance. */
  const advances = (step: () => void): boolean => {
    now += 10_000;
    step();
    return progress.advancedAt === now;
  };

  it('is open from the start until every address is subscribed', () => {
    expect(progress.advancedAt).toBe(1_000);
    expect(progress.total).toBeNull();
    progress.setTotal(3);
    expect(progress.total).toBe(3);
    progress.finish();
    expect(progress.advancedAt).toBeNull();
  });

  it('advances with every further subscription and every address read', () => {
    expect(advances(() => progress.subscribed(1, 50))).toBe(true);
    expect(advances(() => progress.subscribed(1, 100))).toBe(true);
    expect(advances(() => progress.subscribed(1, 100))).toBe(false);
    expect(advances(() => progress.read())).toBe(true);
  });

  it('does not advance when connections are lost at the same point again and again', () => {
    progress.subscribed(1, 100);
    // Further than every connection before it (none): the second one repeats the subscriptions as an advance.
    expect(advances(() => progress.subscribed(2, 50))).toBe(true);
    progress.subscribed(2, 100);
    // The second one came no further than the first.
    expect(advances(() => progress.subscribed(3, 50))).toBe(false);
    expect(advances(() => progress.read())).toBe(false);
    expect(advances(() => progress.subscribed(3, 100))).toBe(false);
    expect(advances(() => progress.subscribed(3, 150))).toBe(true);
    expect(advances(() => progress.read())).toBe(true);
    // The third one did.
    expect(advances(() => progress.subscribed(4, 50))).toBe(true);
  });

  it('counts the repeated subscriptions after an address was decided', () => {
    progress.subscribed(1, 100);
    progress.subscribed(2, 100);
    expect(advances(() => progress.subscribed(3, 50))).toBe(false);
    progress.decided();
    expect(advances(() => progress.subscribed(3, 100))).toBe(true);
    expect(advances(() => progress.subscribed(4, 50))).toBe(true);
    expect(advances(() => progress.subscribed(5, 50))).toBe(false);
  });

  it('opens again when a group leaves subscriptions, and counts anew', () => {
    progress.subscribed(1, 1_000);
    // Open already: nothing changes.
    now += 10_000;
    progress.begin();
    expect(progress.advancedAt).toBe(1_000);
    progress.finish();
    now += 10_000;
    progress.begin();
    expect(progress.advancedAt).toBe(now);
    // Fewer than the connection before had, and still an advance.
    expect(advances(() => progress.subscribed(2, 50))).toBe(true);
    expect(advances(() => progress.subscribed(2, 100))).toBe(true);
    // Lost as well: the next one repeats them as an advance, and only one lost at the same point again does not count.
    expect(advances(() => progress.subscribed(3, 50))).toBe(true);
    expect(advances(() => progress.subscribed(3, 100))).toBe(true);
    expect(advances(() => progress.subscribed(4, 50))).toBe(false);
    progress.finish();
    expect(progress.advancedAt).toBeNull();
  });
});
