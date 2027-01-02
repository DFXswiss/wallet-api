import { WalletFamilies } from '../../src/config/wallet-families';
import type { EvmAddressRequests } from '../../src/evm/evm-address-requests';
import type { Hex } from '../../src/evm/evm-hex';
import { LiveAddressRequests } from '../../src/live-events/live-address-requests';
import { LiveEventAccounts } from '../../src/live-events/live-event-accounts';
import {
  ASSETS_SYNCED,
  SYNCED_ASSETS_MAX,
  parseAssetNotification,
  parseLiveNotification,
  parseSyncedAssets,
} from '../../src/live-events/live-events.channel';
import { ADDRESSES_PER_LOOK, LIVE_EVENTS_LIMITS, LiveEventsHub } from '../../src/live-events/live-events.hub';
import { LiveSink } from '../../src/live-events/live-events.stream';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { FakeConnectionSource, settle, stateStore } from './live-events.fixtures';

const A = '00000000-0000-4000-8000-00000000a001';
const B = '00000000-0000-4000-8000-00000000b001';
const ADDRESS = `0x${'ab'.repeat(20)}`;
const OTHER_ADDRESS = `0x${'cd'.repeat(20)}`;

function sink(): LiveSink & { ready: jest.Mock; changed: jest.Mock; assets: jest.Mock; close: jest.Mock } {
  return { ready: jest.fn(), changed: jest.fn(), assets: jest.fn(), close: jest.fn() };
}

type Switches = {
  features?: Parameters<typeof featuresWith>[0];
  ethereum?: boolean;
  evm?: boolean;
  waystone?: boolean;
  environment?: string;
  source?: FakeConnectionSource;
  having?: LiveEventAccounts['having'];
  states?: ReturnType<typeof stateStore>;
};

function hubWith(switches: Switches = {}): LiveEventsHub {
  const { ethereum = true, evm = true, waystone = true, environment, source, having, states } = switches;
  const features = featuresWith(switches.features ?? {});
  const families = new WalletFamilies({ bitcoin: true, spark: true, evm });
  const networks = networksWith({ Ethereum: ethereum, Waystone: waystone }, { families, features, environment });
  return new LiveEventsHub(
    features,
    networks,
    source ?? new FakeConnectionSource(),
    { having: having ?? (async () => []) } as LiveEventAccounts,
    states ?? stateStore(),
  );
}

describe('the channel payload', () => {
  it('reads an account id and known kinds, without duplicates', () => {
    expect(parseLiveNotification(`${A}:chain`)).toEqual({ accountId: A, kinds: ['chain'] });
    expect(parseLiveNotification(`${A}:history,fiat,history`)).toEqual({ accountId: A, kinds: ['history', 'fiat'] });
  });

  it('reads a change that concerns every account', () => {
    const everyone = { accountId: '*', kinds: ['deuroFrankencoin'] };
    expect(parseLiveNotification('*:deuroFrankencoin')).toEqual(everyone);
    expect(parseLiveNotification('*:deuroFrankencoin,deuroFrankencoin')).toEqual(everyone);
    // The same kind for one account: its reload was asked for or has ended.
    expect(parseLiveNotification(`${A}:deuroFrankencoin`)).toEqual({ accountId: A, kinds: ['deuroFrankencoin'] });
    expect(parseLiveNotification('*:evmHead')).toEqual({ accountId: '*', kinds: ['evmHead'] });
  });

  it('reads the return or the loss of the Waystone node, which concerns every account', () => {
    expect(parseLiveNotification('*:chain')).toEqual({ accountId: '*', kinds: ['chain'] });
  });

  it('reads a change of the swap assets, which concerns every account', () => {
    expect(parseLiveNotification('*:swapAssets')).toEqual({ accountId: '*', kinds: ['swapAssets'] });
  });

  it('tells every open stream that the assets of the swap through DFX changed', async () => {
    jest.useFakeTimers();
    try {
      const hub = hubWith();
      const [a, b] = [sink(), sink()];
      hub.add(A, a);
      hub.add(B, b);
      hub.notify('*:swapAssets');
      await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
      expect(a.changed.mock.calls).toEqual([[['swapAssets']]]);
      expect(b.changed.mock.calls).toEqual([[['swapAssets']]]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('tells only the account that asked of its reload of an asset', async () => {
    jest.useFakeTimers();
    try {
      const hub = hubWith();
      const [a, b] = [sink(), sink()];
      hub.add(A, a);
      hub.add(B, b);
      hub.notify(`${A}:assetReload`);
      await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
      expect(a.changed.mock.calls).toEqual([[['assetReload']]]);
      expect(b.changed).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each(['history', 'fiat', 'portfolio', 'contacts', 'assetReload', 'balanceReload'])(
    'takes %s for one account only, never for all',
    (kind) => {
      expect(parseLiveNotification(`${A}:${kind}`)).toEqual({ accountId: A, kinds: [kind] });
      for (const list of [
        kind,
        `chain,${kind}`,
        `deuroFrankencoin,${kind}`,
        `${kind},deuroFrankencoin`,
        `${kind},${kind}`,
      ]) {
        expect(parseLiveNotification(`*:${list}`)).toBeUndefined();
      }
    },
  );

  it('reads a change of an EVM address, which names its accounts to nobody', () => {
    expect(parseLiveNotification(`${ADDRESS}:deuroFrankencoin`)).toEqual({
      address: ADDRESS,
      kinds: ['deuroFrankencoin'],
    });
    for (const kinds of ['chain', 'evmHead', 'deuroFrankencoin,chain']) {
      expect(parseLiveNotification(`${ADDRESS}:${kinds}`)).toBeUndefined();
    }
  });

  it('ignores anything else', () => {
    for (const payload of [
      undefined,
      '',
      A,
      `${A}:`,
      `${A}:balance`,
      `${A}:chain:extra`,
      'not-a-uuid:chain',
      `${A.toUpperCase()}:chain`,
      `${A}:chain,`,
      // A process of the build before the event `assets` drops it like any other text.
      'asset:price:ETH',
      `${ASSETS_SYNCED}ETH`,
      '*',
      '*:',
      '*:balance',
      '*:deuroFrankencoin,',
      '*:deuroFrankencoin,balance',
      '*:deuroFrankencoin:extra',
      `*,${A}:deuroFrankencoin`,
      '**:chain',
      `${ADDRESS.toUpperCase()}:deuroFrankencoin`,
      `${ADDRESS}0:deuroFrankencoin`,
      `${ADDRESS}:deuroFrankencoin:extra`,
      '**:deuroFrankencoin',
    ]) {
      expect(parseLiveNotification(payload)).toBeUndefined();
    }
  });

  it('reads a change of an asset, also of a test asset', () => {
    expect(parseAssetNotification('asset:price:USDC.e')).toEqual({ change: 'price', asset: 'USDC.e' });
    expect(parseAssetNotification('asset:history:test:BTC')).toEqual({ change: 'history', asset: 'test:BTC' });
    for (const payload of [
      undefined,
      '',
      `${A}:chain`,
      'asset:price:',
      'asset:value:ETH',
      'asset:price:a b',
      `${ASSETS_SYNCED}ETH`,
    ]) {
      expect(parseAssetNotification(payload)).toBeUndefined();
    }
  });

  it('reads the assets whose prices were synced, all of them or none', () => {
    expect(parseSyncedAssets('asset:synced:ETH')).toEqual(['ETH']);
    expect(parseSyncedAssets('asset:synced:BTC,USDC.e,test:BTC')).toEqual(['BTC', 'USDC.e', 'test:BTC']);
    // The most keys of one notification, each as long as a key can be: Postgres takes less than 8000 bytes.
    const longest = Array.from({ length: SYNCED_ASSETS_MAX }, (_, index) => `test:${String(index).padStart(16, '0')}`);
    const payload = ASSETS_SYNCED + longest.join(',');
    expect(parseSyncedAssets(payload)).toEqual(longest);
    expect(Buffer.byteLength(payload)).toBeLessThan(8000);
    for (const payload of [
      undefined,
      '',
      'asset:synced',
      ASSETS_SYNCED,
      'asset:synced:ETH,',
      'asset:synced:a b',
      'ETH',
    ]) {
      expect(parseSyncedAssets(payload)).toBeUndefined();
    }
  });
});

describe('the live events hub', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('asks for the EVM addresses of the accounts with an open stream once a minute, only with the family on', () => {
    const hub = hubWith();
    hub.add(A, sink());
    hub.add(A, sink());
    const remove = hub.add(B, sink());
    // No `requested`: a timer never counts as a request of the user.
    const requests = { active: false, stillOpen: jest.fn(async () => undefined) };
    const live = new LiveAddressRequests(hub, requests as unknown as EvmAddressRequests);
    live.onModuleInit();
    jest.advanceTimersByTime(120_000);
    expect(requests.stillOpen).not.toHaveBeenCalled();
    live.onModuleDestroy();

    requests.active = true;
    live.onModuleInit();
    jest.advanceTimersByTime(59_999);
    expect(requests.stillOpen).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    remove();
    jest.advanceTimersByTime(60_000);
    expect(requests.stillOpen.mock.calls).toEqual([[[A, B]], [[A]]]);
    live.onModuleDestroy();
    jest.advanceTimersByTime(120_000);
    expect(requests.stillOpen).toHaveBeenCalledTimes(2);
  });

  it('merges the notifications of an account within the window into one changed, for its streams only', async () => {
    const hub = hubWith();
    const a1 = sink();
    const a2 = sink();
    const b = sink();
    hub.add(A, a1);
    hub.add(A, a2);
    hub.add(B, b);
    hub.notify(`${A}:portfolio`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs - 1);
    hub.notify(`${A}:chain`);
    expect(a1.changed).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(a1.changed).toHaveBeenCalledWith(['chain', 'portfolio']);
    expect(a2.changed).toHaveBeenCalledWith(['chain', 'portfolio']);
    expect(b.changed).not.toHaveBeenCalled();

    // A notification after the window is a change of its own.
    hub.notify(`${A}:fiat`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    expect(a1.changed).toHaveBeenLastCalledWith(['fiat']);
    expect(a1.changed).toHaveBeenCalledTimes(2);
  });

  it('merges the changes of all assets within the window into one event for every stream, each asset once', async () => {
    const hub = hubWith();
    const sinks = [sink(), sink(), sink()];
    // Nobody listens yet: nothing is kept for later.
    hub.notify('asset:price:UNI');
    hub.add(A, sinks[0]);
    hub.add(A, sinks[1]);
    hub.add(B, sinks[2]);
    hub.notify('asset:price:ETH');
    hub.notify('asset:history:ETH');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs - 1);
    hub.notify('asset:price:BTC');
    hub.notify('asset:price:ETH');
    sinks.forEach((entry) => expect(entry.assets).not.toHaveBeenCalled());
    // Within a second of the first notification, as the hard rule asks.
    expect(LIVE_EVENTS_LIMITS.coalesceMs).toBeLessThan(1000);
    await jest.advanceTimersByTimeAsync(1);
    hub.notify('asset:history:BTC');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    for (const entry of sinks) {
      expect(entry.assets.mock.calls).toEqual([
        ['event: assets\ndata: {"price":["BTC","ETH"],"history":["ETH"]}\n\n'],
        ['event: assets\ndata: {"price":[],"history":["BTC"]}\n\n'],
      ]);
      expect(entry.changed).not.toHaveBeenCalled();
    }
  });

  it('sends no pending change of an asset once the application closes', async () => {
    const hub = hubWith();
    const a = sink();
    hub.add(A, a);
    hub.notify('asset:price:ETH');
    hub.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a.assets).not.toHaveBeenCalled();
  });

  it('tells every account of a change that belongs to none, each merged with its own changes', async () => {
    const hub = hubWith();
    hub.notify('*:deuroFrankencoin');
    const [a1, a2, b] = [sink(), sink(), sink()];
    hub.add(A, a1);
    hub.add(A, a2);
    hub.add(B, b);
    hub.notify(`${A}:chain`);
    hub.notify('*:deuroFrankencoin');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    expect(a1.changed.mock.calls).toEqual([[['chain', 'deuroFrankencoin']]]);
    expect(a2.changed.mock.calls).toEqual([[['chain', 'deuroFrankencoin']]]);
    expect(b.changed.mock.calls).toEqual([[['deuroFrankencoin']]]);
  });

  it('hands the return of the Waystone node to every open stream as `chain`, and nothing else of it', async () => {
    const hub = hubWith();
    const [a, b] = [sink(), sink()];
    hub.add(A, a);
    hub.add(B, b);
    hub.notify('*:chain');
    // One account also hears of its own output in the same moment: still one event.
    hub.notify(`${A}:chain`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    expect(a.changed.mock.calls).toEqual([[['chain']]]);
    expect(b.changed.mock.calls).toEqual([[['chain']]]);
  });

  it('tells every stream of the account that asked for a reload, and no other account', async () => {
    const hub = hubWith();
    const [a1, a2, b] = [sink(), sink(), sink()];
    hub.add(A, a1);
    hub.add(A, a2);
    hub.add(B, b);
    // The accepted request, then the end of the reload.
    for (const times of [1, 2]) {
      hub.notify(`${A}:deuroFrankencoin`);
      await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
      expect(a1.changed.mock.calls).toEqual(Array(times).fill([['deuroFrankencoin']]));
      expect(a2.changed.mock.calls).toEqual(Array(times).fill([['deuroFrankencoin']]));
    }
    expect(b.changed).not.toHaveBeenCalled();
  });

  it.each<[string, Switches, boolean]>([
    ['everything is on', {}, true],
    ['the feature is off', { features: { dEUROFrankencoin: false } }, false],
    ['the network Ethereum is off', { ethereum: false }, false],
    ['the family evm is off', { evm: false }, false],
  ])('passes deuroFrankencoin on only while its routes answer: %s', async (_case, switches, passes) => {
    const hub = hubWith(switches);
    const [a, b] = [sink(), sink()];
    hub.add(A, a);
    hub.add(B, b);
    hub.notify('*:deuroFrankencoin');
    hub.notify(`${A}:deuroFrankencoin`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    for (const { changed } of [a, b]) {
      expect(changed.mock.calls).toEqual(passes ? [[['deuroFrankencoin']]] : []);
      changed.mockClear();
    }
    // Every other kind passes in both positions, also beside the filtered one.
    hub.notify(`${A}:chain,deuroFrankencoin,history`);
    hub.notify(`${A}:fiat,portfolio`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    const others = ['fiat', 'history', 'portfolio'];
    expect(a.changed.mock.calls).toEqual([[['chain', ...(passes ? ['deuroFrankencoin'] : []), ...others]]]);
    expect(b.changed).not.toHaveBeenCalled();
  });

  it.each<[string, Switches, boolean]>([
    ['everything is on', {}, true],
    ['the feature is off', { features: { waystoneRegtest: false } }, false],
    ['the network Waystone is off', { waystone: false }, false],
    ['the environment has no such network', { environment: 'staging' }, false],
  ])('passes the state of the Waystone node on only while its routes answer: %s', async (_case, switches, passes) => {
    const hub = hubWith(switches);
    const [a, b] = [sink(), sink()];
    hub.add(A, a);
    hub.add(B, b);
    hub.notify('*:chain');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    for (const { changed } of [a, b]) {
      expect(changed.mock.calls).toEqual(passes ? [[['chain']]] : []);
      changed.mockClear();
    }
    // The other kind of `*` beside it, and a change on a chain of one account, pass in both positions.
    hub.notify('*:chain,deuroFrankencoin');
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    expect(b.changed.mock.calls).toEqual([[[...(passes ? ['chain'] : []), 'deuroFrankencoin']]]);
    a.changed.mockClear();
    hub.notify(`${A}:chain`);
    await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
    expect(a.changed.mock.calls).toEqual([[['chain']]]);
  });

  it.each<[string, Switches, boolean]>([
    ['everything is on', {}, true],
    ['one network is off', { ethereum: false }, true],
    ['the family evm is off', { evm: false }, false],
  ])(
    'tells every stream of an EVM head alone, only while an EVM route answers: %s',
    async (_case, switches, passes) => {
      const hub = hubWith(switches);
      // Neither account needs an EVM address: the fees are the same for all.
      const [a, b] = [sink(), sink()];
      hub.add(A, a);
      hub.add(B, b);
      hub.notify('*:evmHead');
      await jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);
      for (const { changed } of [a, b]) {
        // Without `chain`, for which a client and the service read Bitcoin data as well.
        expect(changed.mock.calls).toEqual(passes ? [[['evmHead']]] : []);
      }
    },
  );

  describe('with a change of an EVM address', () => {
    const passTime = () => jest.advanceTimersByTimeAsync(LIVE_EVENTS_LIMITS.coalesceMs);

    it('tells the accounts that have it by then, in one look for all that came during the last one', async () => {
      const ends: (() => void)[] = [];
      // B registers the other address while the first look is under way.
      const answers = [[A], [A, B]];
      const having = jest.fn(async () => {
        await new Promise<void>((resolve) => ends.push(resolve));
        return answers.shift();
      });
      const hub = hubWith({ having });
      const [a, b] = [sink(), sink()];
      hub.add(A, a);
      hub.add(B, b);
      hub.notify(`${ADDRESS}:deuroFrankencoin`);
      hub.notify(`${OTHER_ADDRESS}:deuroFrankencoin`);
      hub.notify(`${ADDRESS}:deuroFrankencoin`);
      expect(having.mock.calls).toEqual([[[ADDRESS], [A, B]]]);
      ends.shift()();
      await passTime();
      expect([a.changed.mock.calls, b.changed.mock.calls]).toEqual([[[['deuroFrankencoin']]], []]);
      // Seen again during the look: looked up again, since that look may have been before its commit.
      expect(having.mock.calls.slice(1)).toEqual([
        [
          [OTHER_ADDRESS, ADDRESS],
          [A, B],
        ],
      ]);
      ends.shift()();
      await passTime();
      expect(a.changed).toHaveBeenCalledTimes(2);
      expect(b.changed.mock.calls).toEqual([[['deuroFrankencoin']]]);
      expect(having).toHaveBeenCalledTimes(2);
    });

    it('looks nobody up without a stream or while the routes are off, and tells none that closed meanwhile', async () => {
      const having = jest.fn(async () => [A]);
      hubWith({ having }).notify(`${ADDRESS}:deuroFrankencoin`);
      const off = hubWith({ having, features: { dEUROFrankencoin: false } });
      off.add(A, sink());
      off.notify(`${ADDRESS}:deuroFrankencoin`);
      expect(having).not.toHaveBeenCalled();
      const hub = hubWith({ having });
      const a = sink();
      const close = hub.add(A, a);
      hub.notify(`${ADDRESS}:deuroFrankencoin`);
      close();
      await passTime();
      expect(having).toHaveBeenCalledTimes(1);
      expect(a.changed).not.toHaveBeenCalled();
    });

    it('looks again when a look fails, and then tells the accounts that have it alone', async () => {
      const having = jest.fn<Promise<string[]>, []>(async () => [A]);
      having.mockRejectedValueOnce(new Error('no connection'));
      const hub = hubWith({ having });
      const [a, b] = [sink(), sink()];
      hub.add(A, a);
      hub.add(B, b);
      hub.notify(`${ADDRESS}:deuroFrankencoin`);
      await passTime();
      expect(having).toHaveBeenCalledTimes(2);
      expect([a.changed.mock.calls, b.changed.mock.calls]).toEqual([[[['deuroFrankencoin']]], []]);
    });

    it('tells every stream of that kind alone when both looks fail, and goes on with the next change', async () => {
      const having = jest.fn<Promise<string[]>, []>(async () => [A]);
      having.mockRejectedValueOnce(new Error('no connection')).mockRejectedValueOnce(new Error('no connection'));
      const hub = hubWith({ having });
      const [a, b] = [sink(), sink()];
      hub.add(A, a);
      hub.add(B, b);
      hub.notify(`${ADDRESS}:deuroFrankencoin`);
      await passTime();
      hub.notify(`${OTHER_ADDRESS}:deuroFrankencoin`);
      await passTime();
      expect(having).toHaveBeenCalledTimes(3);
      expect(a.changed.mock.calls).toEqual([[['deuroFrankencoin']], [['deuroFrankencoin']]]);
      expect(b.changed.mock.calls).toEqual([[['deuroFrankencoin']]]);
      // `ready` would have each app read everything again.
      expect([a.ready, b.ready].flatMap(({ mock }) => mock.calls)).toEqual([]);
    });

    it('looks for a bounded number of addresses at a time, one look after the other', async () => {
      let running = 0;
      const having = jest.fn(async (_addresses: readonly Hex[]) => {
        running += 1;
        expect(running).toBe(1);
        await Promise.resolve();
        running -= 1;
        return [A];
      });
      const hub = hubWith({ having });
      const a = sink();
      hub.add(A, a);
      const addresses = Array.from({ length: 2 * ADDRESSES_PER_LOOK + 2 }, (_, index): Hex => {
        return `0x${index.toString(16).padStart(40, '0')}`;
      });
      addresses.forEach((address) => hub.notify(`${address}:deuroFrankencoin`));
      await passTime();
      // The first one came alone; the others were waiting when its look ended.
      expect(having.mock.calls.map(([page]) => page.length)).toEqual([1, ADDRESSES_PER_LOOK, ADDRESSES_PER_LOOK, 1]);
      expect(having.mock.calls.flatMap(([page]) => page)).toEqual(addresses);
      expect(a.changed).toHaveBeenCalledTimes(1);
    });
  });

  it('ignores invalid payloads and accounts without a stream', async () => {
    const hub = hubWith();
    const a = sink();
    hub.add(A, a);
    hub.notify('garbage');
    hub.notify(`${B}:chain`);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a.changed).not.toHaveBeenCalled();
  });

  it('drops the pending change of an account whose last stream closes', async () => {
    const hub = hubWith();
    const a = sink();
    const remove = hub.add(A, a);
    hub.notify(`${A}:chain`);
    remove();
    remove();
    expect(hub.open).toBe(0);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(a.changed).not.toHaveBeenCalled();
  });

  it('keeps the other streams of an account when one closes', () => {
    const hub = hubWith();
    const remove = hub.add(A, sink());
    hub.add(A, sink());
    remove();
    expect(hub.open).toBe(1);
  });

  it('listens only while the feature is on, tells every stream to reload after a reconnect, and ends all on destroy', async () => {
    const off = new FakeConnectionSource();
    const offHub = hubWith({ features: { liveUpdates: false }, source: off });
    offHub.onModuleInit();
    await settle();
    expect(off.clients).toHaveLength(0);
    expect(offHub.listening).toBe(false);
    offHub.onModuleDestroy();

    const source = new FakeConnectionSource();
    const states = stateStore();
    const hub = hubWith({ source, states });
    hub.onModuleInit();
    await settle();
    expect(hub.listening).toBe(true);
    const a = sink();
    const b = sink();
    hub.add(A, a);
    hub.add(B, b);
    source.last.notify(`${A}:chain`);
    source.last.emit('end');
    await jest.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(source.clients).toHaveLength(2);
    expect(a.ready).toHaveBeenCalledTimes(1);
    expect(b.ready).toHaveBeenCalledTimes(1);
    // A price stored while nobody listened may have a nearer limit: the times are read again.
    expect(states.read).toHaveBeenCalledTimes(2);
    hub.notify(`${B}:history`);
    hub.onModuleDestroy();
    expect(a.close).toHaveBeenCalled();
    expect(b.close).toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(b.changed).not.toHaveBeenCalled();
  });
});
