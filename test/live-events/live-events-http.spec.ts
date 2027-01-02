import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { walletError } from '../../src/common/wallet-error';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { WalletFeatureGuard } from '../../src/config/wallet-feature.guard';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { EvmAddressRequests } from '../../src/evm/evm-address-requests';
import { LiveAddressRequests } from '../../src/live-events/live-address-requests';
import { LIVE_STREAM_TIMING_TOKEN, LiveEventsController } from '../../src/live-events/live-events.controller';
import { LiveEventAccounts } from '../../src/live-events/live-event-accounts';
import { LIVE_EVENTS_LIMITS, LIVE_EVENTS_LIMITS_TOKEN, LiveEventsHub } from '../../src/live-events/live-events.hub';
import { LiveConnectionSource } from '../../src/live-events/live-events.listener';
import { LiveEventsModule } from '../../src/live-events/live-events.module';
import { LiveStreamTiming } from '../../src/live-events/live-events.stream';
import { AssetStateStore } from '../../src/prices/asset-states';
import { featuresWith } from '../wallet-features.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import { pollUntil } from '../support/poll';
import { FakeConnectionSource, SseReader, events, openSse, stateStore } from './live-events.fixtures';

const ACCOUNT_A = '00000000-0000-4000-8000-00000000a001';
const ACCOUNT_B = '00000000-0000-4000-8000-00000000b001';
const TOKENS: Record<string, string> = { 'token-a': ACCOUNT_A, 'token-a2': ACCOUNT_A, 'token-b': ACCOUNT_B };

type Options = { enabled?: boolean; timing?: LiveStreamTiming; perAccount?: number; perProcess?: number };

async function start(options: Options = {}) {
  const revoked = new Set<string>();
  const accounts = {
    requireAccountId: jest.fn(async (token: string) => {
      const account = TOKENS[token];
      if (!account || revoked.has(token)) {
        throw walletError(401, 'SessionInvalid');
      }
      return account;
    }),
  };
  const evmAddresses = { active: false, stillOpen: jest.fn(async () => undefined) };
  const source = new FakeConnectionSource();
  const moduleRef = await Test.createTestingModule({
    controllers: [LiveEventsController],
    providers: [
      { provide: WalletFeatures, useValue: featuresWith({ liveUpdates: options.enabled ?? true }) },
      { provide: WalletNetworks, useValue: networksWith() },
      { provide: SessionAccountService, useValue: accounts },
      { provide: LiveConnectionSource, useValue: source },
      { provide: AssetStateStore, useValue: stateStore() },
      // Without a timing of the test the controller takes its own (LIVE_STREAM_TIMING).
      ...(options.timing ? [{ provide: LIVE_STREAM_TIMING_TOKEN, useValue: options.timing }] : []),
      {
        provide: LIVE_EVENTS_LIMITS_TOKEN,
        useValue: {
          ...LIVE_EVENTS_LIMITS,
          perAccount: options.perAccount ?? LIVE_EVENTS_LIMITS.perAccount,
          perProcess: options.perProcess ?? LIVE_EVENTS_LIMITS.perProcess,
        },
      },
      { provide: LiveEventAccounts, useValue: { having: async () => [] } },
      LiveEventsHub,
      LiveAddressRequests,
      { provide: EvmAddressRequests, useValue: evmAddresses },
      SessionGuard,
      WalletFeatureGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.setGlobalPrefix('v1');
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const hub = app.get(LiveEventsHub);
  const opened: SseReader[] = [];
  const open = async (token: string | undefined) => {
    const reader = await openSse(`${baseUrl}/v1/wallet/events`, token);
    opened.push(reader);
    return reader;
  };
  const stop = async () => {
    opened.forEach((reader) => reader.close());
    await app.close();
  };
  return { app, hub, source, accounts, evmAddresses, revoked, open, stop };
}

const hasEvents = (count: number) => (text: string) => events(text).length >= count;

describe('GET /v1/wallet/events', () => {
  it('is a module of the service', () => {
    expect(LiveEventsModule).toBeDefined();
  });

  it('answers 403 WalletFeatureDisabled while the feature is off, before the session, and does not listen', async () => {
    const context = await start({ enabled: false });
    try {
      const response = await fetch(`${(await context.app.getUrl()).replace('[::1]', '127.0.0.1')}/v1/wallet/events`, {
        headers: { authorization: 'Bearer token-a' },
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({
        statusCode: 403,
        code: 'WalletFeatureDisabled',
        message: 'WalletFeatureDisabled',
      });
      expect(context.accounts.requireAccountId).not.toHaveBeenCalled();
      expect(context.source.clients).toHaveLength(0);
      expect(context.hub.listening).toBe(false);
    } finally {
      await context.stop();
    }
  });

  it('answers 401 as JSON without a session or with one that is not live', async () => {
    const context = await start();
    try {
      const anonymous = await context.open(undefined);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers.get('content-type')).toContain('application/json');
      expect(JSON.parse(await anonymous.until(() => false))).toMatchObject({ code: 'SessionRequired' });
      const invalid = await context.open('unknown');
      expect(invalid.status).toBe(401);
      expect(JSON.parse(await invalid.until(() => false))).toMatchObject({ code: 'SessionInvalid' });
      expect(context.hub.open).toBe(0);
    } finally {
      await context.stop();
    }
  });

  it('answers the stream headers and ready at once, and listens on the channel', async () => {
    const context = await start();
    try {
      const stream = await context.open('token-a');
      expect(stream.status).toBe(200);
      expect(stream.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
      expect(stream.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(stream.headers.get('connection')).toBe('keep-alive');
      expect(stream.headers.get('x-accel-buffering')).toBe('no');
      expect(stream.headers.get('content-encoding')).toBeNull();
      await stream.until(hasEvents(1));
      expect(stream.text()).toBe('event: ready\ndata: {}\n\n');
      expect(context.hub.listening).toBe(true);
      expect(context.source.last.queries).toEqual(['LISTEN "wallet_account_changed"']);
      expect(context.hub.open).toBe(1);
      // An open stream keeps the account's EVM address among those followed closely.
      expect(context.evmAddresses.stillOpen.mock.calls).toEqual([[[ACCOUNT_A]]]);
    } finally {
      await context.stop();
    }
  });

  it('sends changed to the streams of the notified account only, coalesced', async () => {
    const context = await start();
    try {
      const a1 = await context.open('token-a');
      const a2 = await context.open('token-a2');
      const b = await context.open('token-b');
      await Promise.all([a1, a2, b].map((stream) => stream.until(hasEvents(1))));
      context.source.last.notify(`${ACCOUNT_A}:portfolio`);
      context.source.last.notify(`${ACCOUNT_A}:chain`);
      context.source.last.notify(`${ACCOUNT_A}:chain,history`);
      await a1.until(hasEvents(2));
      await a2.until(hasEvents(2));
      for (const stream of [a1, a2]) {
        expect(events(stream.text())).toEqual([
          { event: 'ready', data: {} },
          { event: 'changed', data: { kinds: ['chain', 'history', 'portfolio'] } },
        ]);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(events(b.text())).toEqual([{ event: 'ready', data: {} }]);
      context.source.last.notify(`${ACCOUNT_B}:fiat`);
      await b.until(hasEvents(2));
      expect(events(b.text())[1]).toEqual({ event: 'changed', data: { kinds: ['fiat'] } });
      expect(events(a1.text())).toHaveLength(2);
    } finally {
      await context.stop();
    }
  });

  it('sends one assets event to every stream, whatever its account, without a query per stream', async () => {
    const context = await start();
    try {
      const streams = [await context.open('token-a'), await context.open('token-b')];
      await Promise.all(streams.map((stream) => stream.until(hasEvents(1))));
      const checks = context.accounts.requireAccountId.mock.calls.length;
      context.source.last.notify('asset:price:ETH');
      context.source.last.notify('asset:history:ETH');
      context.source.last.notify('asset:price:test:BTC');
      for (const stream of streams) {
        await stream.until(hasEvents(2));
        expect(events(stream.text())).toEqual([
          { event: 'ready', data: {} },
          { event: 'assets', data: { price: ['ETH', 'test:BTC'], history: ['ETH'] } },
        ]);
      }
      expect(context.accounts.requireAccountId).toHaveBeenCalledTimes(checks);
      expect(context.source.last.queries).toHaveLength(1);
    } finally {
      await context.stop();
    }
  });

  it('sends an accepted reload to every device of the account that asked, and to no other account', async () => {
    const context = await start();
    try {
      const devices = [await context.open('token-a'), await context.open('token-a2')];
      const other = await context.open('token-b');
      await Promise.all([...devices, other].map((stream) => stream.until(hasEvents(1))));
      // What the database sends for the request (test/sync/evm/deuro-frankencoin-store.db-spec.ts).
      context.source.last.notify(`${ACCOUNT_A}:deuroFrankencoin`);
      for (const stream of devices) {
        await stream.until(hasEvents(2));
        expect(events(stream.text())[1]).toEqual({ event: 'changed', data: { kinds: ['deuroFrankencoin'] } });
      }
      // The next event of the other account is its own.
      context.source.last.notify(`${ACCOUNT_B}:fiat`);
      await other.until(hasEvents(2));
      expect(events(other.text())[1]).toEqual({ event: 'changed', data: { kinds: ['fiat'] } });
    } finally {
      await context.stop();
    }
  });

  it('sends a heartbeat and ends the stream once its session is no longer live', async () => {
    const context = await start({ timing: { heartbeatMs: 50, maxAgeMs: 60_000 } });
    try {
      const stream = await context.open('token-a');
      await stream.until((text) => text.includes(': hb\n\n'));
      expect(stream.text()).toContain(': hb\n\n');
      expect(stream.ended()).toBe(false);
      context.revoked.add('token-a');
      await stream.until(() => false);
      expect(stream.ended()).toBe(true);
      expect(context.hub.open).toBe(0);
    } finally {
      await context.stop();
    }
  });

  it('ends the stream after its maximum age', async () => {
    const context = await start({ timing: { heartbeatMs: 60_000, maxAgeMs: 100 } });
    try {
      const stream = await context.open('token-a');
      await stream.until(() => false);
      expect(stream.ended()).toBe(true);
      expect(events(stream.text())).toEqual([{ event: 'ready', data: {} }]);
      expect(context.hub.open).toBe(0);
    } finally {
      await context.stop();
    }
  });

  it('closes the oldest stream of an account beyond its limit', async () => {
    const context = await start({ perAccount: 2 });
    try {
      const first = await context.open('token-a');
      await first.until(hasEvents(1));
      const second = await context.open('token-a');
      await second.until(hasEvents(1));
      const third = await context.open('token-a');
      await third.until(hasEvents(1));
      await first.until(() => false);
      expect(first.ended()).toBe(true);
      expect(second.ended()).toBe(false);
      expect(third.ended()).toBe(false);
      expect(context.hub.open).toBe(2);
    } finally {
      await context.stop();
    }
  });

  it('lets an account at its own limit replace its oldest stream while the process is full', async () => {
    const context = await start({ perProcess: 2, perAccount: 1 });
    try {
      const a = await context.open('token-a');
      const b = await context.open('token-b');
      await a.until(hasEvents(1));
      await b.until(hasEvents(1));
      const replacing = await context.open('token-a2');
      expect(replacing.status).toBe(200);
      await a.until(() => false);
      expect(a.ended()).toBe(true);
      expect(b.ended()).toBe(false);
      expect(context.hub.open).toBe(2);
    } finally {
      await context.stop();
    }
  });

  it('refuses a new account with 503 LiveEventsBusy when the process is full', async () => {
    const context = await start({ perProcess: 1 });
    try {
      const a = await context.open('token-a');
      await a.until(hasEvents(1));
      const busy = await context.open('token-b');
      expect(busy.status).toBe(503);
      expect(JSON.parse(await busy.until(() => false))).toEqual({
        statusCode: 503,
        code: 'LiveEventsBusy',
        message: 'LiveEventsBusy',
      });
      a.close();
      // The server learns of the closed stream when it learns it, however long that takes; only the jest timeout ends
      // a hang.
      await pollUntil(() => context.hub.open === 0);
      const later = await context.open('token-b');
      expect(later.status).toBe(200);
    } finally {
      await context.stop();
    }
  });

  it('ends every stream when the application closes', async () => {
    const context = await start();
    let closed = false;
    let stream: Awaited<ReturnType<typeof context.open>> | undefined;
    try {
      stream = await context.open('token-a');
      await stream.until(hasEvents(1));
      closed = true;
      await context.app.close();
      await stream.until(() => false);
      expect(stream.ended()).toBe(true);
      expect(context.source.released).toHaveLength(1);
    } finally {
      // A wait that ended with the test still closes what the test opened: the application once, the stream always.
      if (closed) {
        stream?.close();
      } else {
        await context.stop();
      }
    }
  });
});
