import { ConfigService } from '@nestjs/config';
import { AuthenticatedRequest } from '../../src/auth/session.guard';
import { DfxHistoryController, DfxLinkController } from '../../src/dfx-history/dfx-history.controller';
import { DfxHistoryModule } from '../../src/dfx-history/dfx-history.module';
import {
  DFX_HISTORY_READS_PER_HOUR,
  DFX_HISTORY_WINDOW_MS,
  DFX_LINK_WRITES_PER_HOUR,
  DfxHistoryLimiter,
} from '../../src/dfx-history/dfx-history-limiter';
import {
  DfxHistoryService,
  HISTORY_PAGE_DEFAULT,
  HISTORY_PAGE_MAX,
  decodeCursor,
  encodeCursor,
  parseLimit,
} from '../../src/dfx-history/dfx-history.service';
import { DfxHistoryStore, HistoryCursor } from '../../src/dfx-history/dfx-history.store';
import type { HistoryEntry } from '../../src/dfx-history/history-entry';
import { HistoryIds } from '../../src/dfx-history/history-ids';
import { failure } from '../encrypted-secret/fixtures';
import { CREDENTIAL, testKeys } from '../sync/dfx/fixtures';
import { allNetworksOn } from '../wallet-networks.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const OTHER_ACCOUNT = '00000000-0000-4000-8000-0000000000f2';

const entry = (n: number): HistoryEntry => ({
  id: `c-Bitcoin-${n}`,
  kind: 'receive',
  state: 'completed',
  time: `2026-12-0${n}T10:00:00.000Z`,
  legs: [],
  fiatLegs: [],
  chainTxIds: [],
  dfxReference: null,
});

function fakeStore() {
  const calls: unknown[][] = [];
  const store = {
    link: async (...args: unknown[]) => (calls.push(['link', ...args]), { state: 'none' }),
    saveLink: jest.fn(async (...args: unknown[]) => (calls.push(['saveLink', ...args]), { state: 'active' })),
    unlink: async (...args: unknown[]) => void calls.push(['unlink', ...args]),
    page: jest.fn(async (_account: string, _cursor: HistoryCursor | null, limit: number) => ({
      entries: [entry(3), entry(2), entry(1)].slice(0, limit),
      networkParts: [entry(3), entry(2), entry(1)]
        .slice(0, limit)
        .map(() => ({ rates: [], fees: [], chainTransactions: [] })),
      matchedAt: '2026-12-08T10:00:00.000Z',
    })),
    entry: jest.fn(async (_account: string, id: string) => (id === 'd-B1' ? { ...entry(1), id } : undefined)),
  };
  return { calls, store: store as unknown as DfxHistoryStore & typeof store };
}

const config = (value: string | undefined) => ({ get: () => value }) as unknown as ConfigService;

describe('DFX history service', () => {
  const keys = testKeys();

  it('seals the credential to the sync service key before it stores it', async () => {
    const { store } = fakeStore();
    const service = new DfxHistoryService(store, config(` ${keys.publicKey} `), allNetworksOn());
    expect(await service.saveLink(ACCOUNT, CREDENTIAL)).toEqual({ state: 'active' });
    const [account, sealed, keyId] = store.saveLink.mock.calls[0] as [string, Buffer, string];
    expect(account).toBe(ACCOUNT);
    expect(sealed.toString('utf8')).not.toContain(CREDENTIAL);
    expect(keyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses anything that is not a credential, a link without the key, and a second link', async () => {
    const { store } = fakeStore();
    const service = new DfxHistoryService(store, config(keys.publicKey), allNetworksOn());
    for (const credential of [undefined, 1, '', `dfxh_${'A'.repeat(42)}`, `xxxx_${'A'.repeat(43)}`]) {
      expect(await failure(service.saveLink(ACCOUNT, credential))).toBe('400 DfxCredentialInvalid');
    }
    expect(
      await failure(new DfxHistoryService(store, config(undefined), allNetworksOn()).saveLink(ACCOUNT, CREDENTIAL)),
    ).toBe('503 DfxLinkNotConfigured');
    expect(
      await failure(new DfxHistoryService(store, config('  '), allNetworksOn()).saveLink(ACCOUNT, CREDENTIAL)),
    ).toBe('503 DfxLinkNotConfigured');
    store.saveLink.mockResolvedValueOnce(undefined as never);
    expect(await failure(service.saveLink(ACCOUNT, CREDENTIAL))).toBe('409 DfxLinkActive');
    // only the last request reached the database
    expect(store.saveLink).toHaveBeenCalledTimes(1);
  });

  it('refuses to start with a malformed public key', () => {
    expect(() => new DfxHistoryService(fakeStore().store, config('nope'), allNetworksOn())).toThrow(
      'WALLET_DFX_CREDENTIAL_PUBLIC_KEY must be a 32-byte X25519 public key in base64url',
    );
  });

  it('answers pages with a cursor while more entries follow', async () => {
    const { store } = fakeStore();
    const service = new DfxHistoryService(store, config(undefined), allNetworksOn());
    const page = await service.page(ACCOUNT, '2', undefined);
    expect(page.entries.map((item) => item.id)).toEqual(['c-Bitcoin-3', 'c-Bitcoin-2']);
    expect(page.matchedAt).toBe('2026-12-08T10:00:00.000Z');
    expect(decodeCursor(page.nextCursor as string)).toEqual({ time: '2026-12-02T10:00:00.000Z', id: 'c-Bitcoin-2' });
    expect(store.page).toHaveBeenLastCalledWith(ACCOUNT, null, 3);
    const last = await service.page(ACCOUNT, undefined, page.nextCursor);
    expect(last.nextCursor).toBeNull();
    expect(store.page).toHaveBeenLastCalledWith(
      ACCOUNT,
      { time: '2026-12-02T10:00:00.000Z', id: 'c-Bitcoin-2' },
      HISTORY_PAGE_DEFAULT + 1,
    );
  });

  it('refuses a malformed limit or cursor', async () => {
    const service = new DfxHistoryService(fakeStore().store, config(undefined), allNetworksOn());
    for (const limit of ['0', '101', '1.5', 'x', '1000', ['1']]) {
      expect(await failure(service.page(ACCOUNT, limit, undefined))).toBe('400 HistoryLimitInvalid');
    }
    for (const cursor of [
      'x',
      ['a'],
      Buffer.from('{"t":"2026-12-01","i":"c-x"}').toString('base64url'),
      Buffer.from('{"t":"2026-12-01T10:00:00.000Z","i":"bad id"}').toString('base64url'),
      Buffer.from('[]').toString('base64url'),
    ]) {
      expect(await failure(service.page(ACCOUNT, undefined, cursor))).toBe('400 HistoryCursorInvalid');
    }
    expect(parseLimit(String(HISTORY_PAGE_MAX))).toBe(HISTORY_PAGE_MAX);
    expect(encodeCursor({ time: '2026-12-01T10:00:00.000Z', id: 'd-1' })).toBe(
      Buffer.from('{"t":"2026-12-01T10:00:00.000Z","i":"d-1"}').toString('base64url'),
    );
  });

  it('answers one entry of the account, else 404', async () => {
    const { store } = fakeStore();
    const service = new DfxHistoryService(store, config(undefined), allNetworksOn());
    expect((await service.entry(ACCOUNT, 'd-B1')).id).toBe('d-B1');
    expect(await failure(service.entry(ACCOUNT, 'd-B2'))).toBe('404 HistoryEntryNotFound');
    expect(await failure(service.entry(ACCOUNT, '../x'))).toBe('404 HistoryEntryNotFound');
    // a malformed id never reaches the database
    expect(store.entry).toHaveBeenCalledTimes(2);
  });
});

/** HistoryIds over a map: `h-<key>` padded, the way the real ones never look, so a test sees which key it names. */
function fakeIds(enabled: boolean) {
  const opaque = (key: string) => `h-${key.replace(/[^A-Za-z0-9]/g, '').padEnd(22, '0')}`;
  const ids = {
    enabled,
    ids: jest.fn(async (_account: string, keys: string[]) => new Map(keys.map((key) => [key, opaque(key)]))),
    key: jest.fn(async (account: string, id: string) =>
      account === ACCOUNT
        ? ['c-Bitcoin-1', 'c-Bitcoin-2', 'c-Bitcoin-3', 'd-B1'].find((key) => opaque(key) === id)
        : undefined,
    ),
    entryId: jest.fn(async (account: string, id: string) =>
      id === opaque('c-Bitcoin-9') ? 'd-B1' : ids.key(account, id),
    ),
  };
  return { ids: ids as unknown as HistoryIds & typeof ids, opaque };
}

describe('DFX history service with opaque ids', () => {
  it('answers every entry and the cursor by the opaque id, and reads the next page by its key', async () => {
    const { store } = fakeStore();
    const { ids, opaque } = fakeIds(true);
    const service = new DfxHistoryService(store, config(undefined), allNetworksOn(), ids);
    const page = await service.page(ACCOUNT, '2', undefined);
    expect(page.entries.map((item) => item.id)).toEqual([opaque('c-Bitcoin-3'), opaque('c-Bitcoin-2')]);
    expect(ids.ids).toHaveBeenCalledWith(ACCOUNT, ['c-Bitcoin-3', 'c-Bitcoin-2']);
    expect(decodeCursor(page.nextCursor as string)).toEqual({
      time: '2026-12-02T10:00:00.000Z',
      id: opaque('c-Bitcoin-2'),
    });
    await service.page(ACCOUNT, undefined, page.nextCursor);
    expect(store.page).toHaveBeenLastCalledWith(
      ACCOUNT,
      { time: '2026-12-02T10:00:00.000Z', id: 'c-Bitcoin-2' },
      HISTORY_PAGE_DEFAULT + 1,
    );
  });

  it('refuses a cursor that does not name an entry by an opaque id of the account', async () => {
    const { store } = fakeStore();
    const { ids } = fakeIds(true);
    const service = new DfxHistoryService(store, config(undefined), allNetworksOn(), ids);
    for (const id of ['c-Bitcoin-2', 'h-unknown0000000000000000']) {
      const cursor = encodeCursor({ time: '2026-12-02T10:00:00.000Z', id });
      expect(await failure(service.page(ACCOUNT, undefined, cursor))).toBe('400 HistoryCursorInvalid');
    }
    expect(store.page).not.toHaveBeenCalled();
  });

  it('answers an entry only by its opaque id, and with it', async () => {
    const { store } = fakeStore();
    const { ids, opaque } = fakeIds(true);
    const service = new DfxHistoryService(store, config(undefined), allNetworksOn(), ids);
    expect((await service.entry(ACCOUNT, opaque('d-B1'))).id).toBe(opaque('d-B1'));
    // The id of a chain transaction that became part of the DFX entry answers that entry, with the entry's own id.
    expect((await service.entry(ACCOUNT, opaque('c-Bitcoin-9'))).id).toBe(opaque('d-B1'));
    expect(store.entry).toHaveBeenLastCalledWith(ACCOUNT, 'd-B1');
    // The old id form, another account's id, and an unknown id answer like an unknown entry.
    store.entry.mockClear();
    expect(await failure(service.entry(ACCOUNT, 'd-B1'))).toBe('404 HistoryEntryNotFound');
    expect(await failure(service.entry(OTHER_ACCOUNT, opaque('d-B1')))).toBe('404 HistoryEntryNotFound');
    expect(store.entry).not.toHaveBeenCalled();
    // A known id whose entry is gone.
    expect(await failure(service.entry(ACCOUNT, opaque('c-Bitcoin-1')))).toBe('404 HistoryEntryNotFound');
  });

  it('answers the old ids while the feature is off, and never touches the ids', async () => {
    const { store } = fakeStore();
    const { ids } = fakeIds(false);
    const service = new DfxHistoryService(store, config(undefined), allNetworksOn(), ids);
    expect((await service.page(ACCOUNT, '2', undefined)).entries.map((item) => item.id)).toEqual([
      'c-Bitcoin-3',
      'c-Bitcoin-2',
    ]);
    expect((await service.entry(ACCOUNT, 'd-B1')).id).toBe('d-B1');
    expect(ids.ids).not.toHaveBeenCalled();
    expect(ids.key).not.toHaveBeenCalled();
    expect(ids.entryId).not.toHaveBeenCalled();
  });
});

describe('DFX history routes', () => {
  const calls: unknown[][] = [];
  const service = {
    link: async (...args: unknown[]) => (calls.push(['link', ...args]), {}),
    saveLink: async (...args: unknown[]) => (calls.push(['saveLink', ...args]), {}),
    unlink: async (...args: unknown[]) => void calls.push(['unlink', ...args]),
    page: async (...args: unknown[]) => (calls.push(['page', ...args]), {}),
    entry: async (...args: unknown[]) => (calls.push(['entry', ...args]), {}),
  } as unknown as DfxHistoryService;
  const request = { walletAccountId: ACCOUNT } as AuthenticatedRequest;
  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => (headers[name] = value) } as never;

  beforeEach(() => {
    calls.length = 0;
  });

  it('passes the session account and the input to the service', async () => {
    const limiter = new DfxHistoryLimiter();
    const links = new DfxLinkController(service, limiter);
    const history = new DfxHistoryController(service, limiter);
    await links.get(request, response);
    await links.save(request, { credential: CREDENTIAL }, response);
    await links.remove(request, response);
    await history.page(request, '10', 'c', response);
    await history.entry(request, 'd-1', response);
    expect(calls).toEqual([
      ['link', ACCOUNT],
      ['saveLink', ACCOUNT, CREDENTIAL],
      ['unlink', ACCOUNT],
      ['page', ACCOUNT, '10', 'c'],
      ['entry', ACCOUNT, 'd-1'],
    ]);
  });

  it('answers 429 with Retry-After once an account used its budget', async () => {
    jest.useFakeTimers({ now: 1_000_000 });
    try {
      const limiter = new DfxHistoryLimiter();
      const links = new DfxLinkController(service, limiter);
      const history = new DfxHistoryController(service, limiter);
      for (let n = 0; n < DFX_LINK_WRITES_PER_HOUR; n++) {
        await links.remove(request, response);
      }
      jest.advanceTimersByTime(60_000);
      expect(await failure(links.remove(request, response))).toBe('429 DfxHistoryRateLimited');
      expect(headers['Retry-After']).toBe(String((DFX_HISTORY_WINDOW_MS - 60_000) / 1000));
      for (let n = 0; n < DFX_HISTORY_READS_PER_HOUR; n++) {
        await history.page(request, undefined, undefined, response);
      }
      expect(await failure(Promise.resolve().then(() => history.entry(request, 'd-1', response)))).toBe(
        '429 DfxHistoryRateLimited',
      );
      await links.get({ walletAccountId: 'other' } as AuthenticatedRequest, response);
    } finally {
      jest.useRealTimers();
    }
  });

  it('declares the module with its controllers', () => {
    expect(Reflect.getMetadata('controllers', DfxHistoryModule)).toEqual([DfxLinkController, DfxHistoryController]);
  });
});
