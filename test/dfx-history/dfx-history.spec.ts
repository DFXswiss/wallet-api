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
import { failure } from '../encrypted-secret/fixtures';
import { CREDENTIAL, testKeys } from '../sync/dfx/fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';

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
    const service = new DfxHistoryService(store, config(` ${keys.publicKey} `));
    expect(await service.saveLink(ACCOUNT, CREDENTIAL)).toEqual({ state: 'active' });
    const [account, sealed, keyId] = store.saveLink.mock.calls[0] as [string, Buffer, string];
    expect(account).toBe(ACCOUNT);
    expect(sealed.toString('utf8')).not.toContain(CREDENTIAL);
    expect(keyId).toMatch(/^[0-9a-f]{16}$/);
  });

  it('refuses anything that is not a credential, a link without the key, and a second link', async () => {
    const { store } = fakeStore();
    const service = new DfxHistoryService(store, config(keys.publicKey));
    for (const credential of [undefined, 1, '', `dfxh_${'A'.repeat(42)}`, `xxxx_${'A'.repeat(43)}`]) {
      expect(await failure(service.saveLink(ACCOUNT, credential))).toBe('400 DfxCredentialInvalid');
    }
    expect(await failure(new DfxHistoryService(store, config(undefined)).saveLink(ACCOUNT, CREDENTIAL))).toBe(
      '503 DfxLinkNotConfigured',
    );
    expect(await failure(new DfxHistoryService(store, config('  ')).saveLink(ACCOUNT, CREDENTIAL))).toBe(
      '503 DfxLinkNotConfigured',
    );
    store.saveLink.mockResolvedValueOnce(undefined as never);
    expect(await failure(service.saveLink(ACCOUNT, CREDENTIAL))).toBe('409 DfxLinkActive');
    // only the last request reached the database
    expect(store.saveLink).toHaveBeenCalledTimes(1);
  });

  it('refuses to start with a malformed public key', () => {
    expect(() => new DfxHistoryService(fakeStore().store, config('nope'))).toThrow(
      'WALLET_DFX_CREDENTIAL_PUBLIC_KEY must be a 32-byte X25519 public key in base64url',
    );
  });

  it('answers pages with a cursor while more entries follow', async () => {
    const { store } = fakeStore();
    const service = new DfxHistoryService(store, config(undefined));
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
    const service = new DfxHistoryService(fakeStore().store, config(undefined));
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
    const service = new DfxHistoryService(store, config(undefined));
    expect((await service.entry(ACCOUNT, 'd-B1')).id).toBe('d-B1');
    expect(await failure(service.entry(ACCOUNT, 'd-B2'))).toBe('404 HistoryEntryNotFound');
    expect(await failure(service.entry(ACCOUNT, '../x'))).toBe('404 HistoryEntryNotFound');
    // a malformed id never reaches the database
    expect(store.entry).toHaveBeenCalledTimes(2);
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
