import { AnnouncedRequests } from '../../src/sync/announced-requests';

const named = (...keys: string[]) => keys.map((key) => ({ key }));

describe('the announced requests', () => {
  it('tell which ended request no notification named, but none from before the listener connected', () => {
    const requests = new AnnouncedRequests();
    requests.announce('11');
    // Nobody listened yet: nothing is judged.
    expect(requests.takeMissed(['11', '12'])).toBe(0);
    requests.listening('20');
    requests.announce('21');
    expect(requests.takeMissed(['19', '20', '21', '22'])).toBe(1);
    // Each name stands for one end.
    expect(requests.takeMissed(['21'])).toBe(1);
  });

  it('judge a request named by an ID and its time by the time, and tell two of one time apart', () => {
    const requests = new AnnouncedRequests(1);
    requests.listening('20');
    requests.announce('a:21');
    // Another request that got the same time was not named.
    expect(requests.takeMissed(['b:21', 'a:21', 'c:20'])).toBe(1);
    requests.announce('a:30');
    requests.announce('b:31');
    // The forgotten one is of 30: nothing up to it is judged any more.
    expect(requests.takeMissed(['c:30', 'd:32'])).toBe(1);
  });

  it('forget what is no longer pending, but nothing that was named while the pending ones were read', async () => {
    const requests = new AnnouncedRequests();
    requests.listening('0');
    requests.announce('1');
    requests.announce('2');
    const pending = await requests.pending(async () => {
      requests.announce('3');
      return named('2');
    });
    expect(pending).toEqual(named('2'));
    expect(requests.takeMissed(['1'])).toBe(1);
    expect(requests.takeMissed(['2', '3'])).toBe(0);
  });

  it('keep the last named ones within their limit, and judge nothing that is older than a forgotten one', () => {
    const requests = new AnnouncedRequests(2);
    requests.listening('0');
    requests.announce('1');
    requests.announce('2');
    requests.announce('1');
    requests.announce('3');
    // 2 was the least recently named one.
    expect(requests.takeMissed(['1', '2', '3'])).toBe(0);
    expect(requests.takeMissed(['4'])).toBe(1);
  });
});
