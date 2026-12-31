import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { SessionAccountService } from '../../src/auth/session-account.service';
import { SessionGuard } from '../../src/auth/session.guard';
import { WalletExceptionFilter } from '../../src/common/wallet-exception.filter';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { WalletFamilies } from '../../src/config/wallet-families';
import { WalletFeatures } from '../../src/config/wallet-features';
import { WalletLookups } from '../../src/config/wallet-lookups';
import {
  LNURL_LOOKUPS_PER_WINDOW,
  LnurlLookupController,
  LnurlLookupGuard,
  LnurlLookupLimiter,
} from '../../src/lnurl/lnurl-lookup.controller';
import { LnurlLookupService } from '../../src/lnurl/lnurl-lookup.service';
import { LnurlLookupRow, LnurlLookupStore } from '../../src/lnurl/lnurl-lookup.store';
import { LnurlController } from '../../src/lnurl/lnurl.controller';
import { LnurlModule } from '../../src/lnurl/lnurl.module';
import { LnurlService } from '../../src/lnurl/lnurl.service';
import { allFamiliesOn, launchFamilies } from '../wallet-families.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { LINK } from './lnurl.fixtures';
import { WalletNetworks } from '../../src/config/wallet-networks';
import { allNetworksOn } from '../wallet-networks.fixtures';
import { pollUntil } from '../support/poll';

const ACCOUNT = '00000000-0000-4000-8000-0000000000f1';
const ID = '00000000-0000-4000-8000-0000000000f2';

function row(status: LnurlLookupRow['status'] = 'pending'): LnurlLookupRow {
  return {
    id: ID,
    kind: 'lnurlPay',
    target: LINK,
    address: null,
    amountSats: null,
    seenAmountSats: null,
    status,
    errorCode: null,
    offer: null,
    requestedAt: new Date('2026-12-16T10:00:00.000Z'),
    resolvedAt: null,
  };
}

/** A plain LNURL-pay of the listed DFX host: a Lightning deposit, no payment link. */
const DEPOSIT = 'https://api.dfx.swiss/v1/lnurlp/deposit1';

async function start(
  options: {
    families?: WalletFamilies;
    lnurl?: boolean;
    openCryptoPay?: boolean;
    found?: boolean;
    target?: string;
  } = {},
) {
  const switches = { lnurl: options.lnurl ?? true, openCryptoPay: options.openCryptoPay ?? true };
  const accounts = { requireAccountId: jest.fn(async () => ACCOUNT) };
  const store = {
    create: jest.fn(async () => row()),
    lookup: jest.fn(async () => (options.found === false ? undefined : { ...row(), target: options.target ?? LINK })),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [LnurlLookupController],
    providers: [
      { provide: WalletNetworks, useValue: allNetworksOn() },
      { provide: WalletFamilies, useValue: options.families ?? allFamiliesOn() },
      { provide: WalletLookups, useValue: new WalletLookups({ lnurl: switches.lnurl, ens: false }) },
      { provide: WalletFeatures, useValue: featuresWith({ openCryptoPay: switches.openCryptoPay }) },
      { provide: SessionAccountService, useValue: accounts },
      {
        provide: LnurlLookupService,
        useValue: new LnurlLookupService(
          store as unknown as LnurlLookupStore,
          LnurlHostList.forEnvironment('prd', ''),
          switches,
        ),
      },
      LnurlLookupGuard,
      LnurlLookupLimiter,
      SessionGuard,
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  app.setGlobalPrefix('v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: false }));
  app.useGlobalFilters(new WalletExceptionFilter());
  await app.listen(0, '127.0.0.1');
  const baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
  const call = (method: 'GET' | 'POST', path: string, body?: unknown, session = true) =>
    fetch(`${baseUrl}/v1/wallet/lnurl/lookups${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(session ? { authorization: 'Bearer token' } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { app, accounts, store, call, limiter: moduleRef.get(LnurlLookupLimiter) };
}

async function codeOf(response: Response) {
  return { status: response.status, code: ((await response.json()) as { code?: string }).code };
}

describe('POST and GET /v1/wallet/lnurl/lookups', () => {
  it('is a module of the service', () => {
    expect(LnurlModule).toBeDefined();
  });

  it('keeps the first GET forms refused while lnurl is on', async () => {
    const on = new WalletLookups({ lnurl: true, ens: false });
    const controller = new LnurlController(new LnurlService(allFamiliesOn(), on));
    for (const call of [() => controller.resolve(), () => controller.lightning()]) {
      await expect(call()).rejects.toMatchObject({ response: { code: 'LookupDisabled' } });
    }
  });

  it('answers 403 WalletFamilyDisabled while spark is off and LookupDisabled while both switches are off, before the session', async () => {
    for (const [options, code] of [
      [{ families: launchFamilies() }, 'WalletFamilyDisabled'],
      // All off: the family decides first.
      [{ families: launchFamilies(), lnurl: false, openCryptoPay: false }, 'WalletFamilyDisabled'],
      [{ lnurl: false, openCryptoPay: false }, 'LookupDisabled'],
    ] as const) {
      const { app, accounts, store, call } = await start(options);
      try {
        for (const response of [
          await call('POST', '', { input: LINK }),
          await call('POST', '', {}, false),
          await call('GET', `/${ID}`, undefined, false),
        ]) {
          expect(await codeOf(response)).toEqual({ status: 403, code });
        }
        expect(accounts.requireAccountId).not.toHaveBeenCalled();
        expect(store.create).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  });

  it('serves an OpenCryptoPay link by openCryptoPay alone and every other target by lnurl alone', async () => {
    for (const [openCryptoPay, lnurl] of [
      [true, false],
      [false, true],
    ]) {
      for (const [target, on, code] of [
        [LINK, openCryptoPay, 'WalletFeatureDisabled'],
        [DEPOSIT, lnurl, 'LookupDisabled'],
      ] as const) {
        const { app, call, store } = await start({ openCryptoPay, lnurl, target });
        try {
          const answers = [
            await call('POST', '', { input: target }),
            await call('POST', `/${ID}/renew`),
            await call('GET', `/${ID}`),
          ];
          if (on) {
            expect([target, answers.map((answer) => answer.status)]).toEqual([target, [201, 201, 200]]);
          } else {
            for (const answer of answers) {
              expect([target, await codeOf(answer)]).toEqual([target, { status: 403, code }]);
            }
            expect(store.create).not.toHaveBeenCalled();
          }
          // The session is still checked before the target.
          expect((await call('POST', '', { input: target }, false)).status).toBe(401);
        } finally {
          await app.close();
        }
      }
    }
  });

  it('needs a session, writes a lookup with 201 and answers it with 200', async () => {
    const { app, call, store } = await start();
    try {
      expect(await codeOf(await call('POST', '', { input: LINK }, false))).toEqual({
        status: 401,
        code: 'SessionRequired',
      });
      const created = await call('POST', '', { input: LINK, amountSats: 1000 });
      expect(created.status).toBe(201);
      expect(await created.json()).toMatchObject({ id: ID, status: 'pending', target: LINK });
      const read = await call('GET', `/${ID}?waitSeconds=0`);
      expect(read.status).toBe(200);
      expect(await read.json()).toMatchObject({ id: ID, status: 'pending' });
      expect(store.lookup).toHaveBeenCalledWith(ACCOUNT, ID);
    } finally {
      await app.close();
    }
  });

  it('refuses a malformed body or query with 400 and an input it cannot look up with its code', async () => {
    const { app, call, store } = await start();
    try {
      for (const body of [
        {},
        { input: '' },
        { input: '  ' },
        { input: 'x'.repeat(2049) },
        { input: LINK, amountSats: 0 },
        { input: LINK, amountSats: 1.5 },
        { input: LINK, seenAmountSats: -1 },
        { input: LINK, amountSats: '1000' },
      ]) {
        expect((await call('POST', '', body)).status).toBe(400);
      }
      expect(store.create).not.toHaveBeenCalled();
      expect(await codeOf(await call('POST', '', { input: 'alice@printer.local' }))).toEqual({
        status: 400,
        code: 'DestinationUnsupported',
      });
      expect((await call('GET', '/not-a-uuid')).status).toBe(400);
      expect((await call('GET', `/${ID}?waitSeconds=21`)).status).toBe(400);
      expect((await call('GET', `/${ID}?waitSeconds=-1`)).status).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('answers 400 DestinationUnrecognized, never 500, for a Lightning address whose last label is a number', async () => {
    const { app, call, store } = await start();
    try {
      for (const input of ['a@b.7', 'user@example.999', 'lightning:x@y.0x1', 'bitcoin:?lightning=a%40b.7']) {
        expect([input, await codeOf(await call('POST', '', { input }))]).toEqual([
          input,
          { status: 400, code: 'DestinationUnrecognized' },
        ]);
      }
      expect(store.create).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('refuses with 400 a target whose stored form is longer than a lookup holds, before anything is written', async () => {
    const { app, call, store } = await start();
    try {
      // 700 characters that the stored URL percent-encodes to 4200.
      const input = `${LINK}?x=${'ä'.repeat(700)}`;
      expect(input.length).toBeLessThanOrEqual(2048);
      expect(await codeOf(await call('POST', '', { input }))).toEqual({ status: 400, code: 'DestinationUnrecognized' });
      expect(store.create).not.toHaveBeenCalled();
      // A target of exactly the limit is written.
      const fits = `${LINK}?x=${'a'.repeat(2048 - LINK.length - 3)}`;
      expect((await call('POST', '', { input: fits })).status).toBe(201);
      expect(store.create).toHaveBeenCalledWith(ACCOUNT, expect.objectContaining({ target: fits }), expect.any(Number));
    } finally {
      await app.close();
    }
  });

  it('stops waiting once the client has gone', async () => {
    const { app, call, store } = await start();
    try {
      const reads = () => store.lookup.mock.calls.length;
      const lookup = jest.spyOn(app.get(LnurlLookupService), 'lookup');
      const gone = new AbortController();
      const request = fetch(
        `${(await app.getUrl()).replace('[::1]', '127.0.0.1')}/v1/wallet/lnurl/lookups/${ID}?waitSeconds=20`,
        {
          headers: { authorization: 'Bearer token' },
          signal: gone.signal,
        },
      ).catch(() => undefined);
      // No deadline of its own; it ends with the test, and the finally below closes the app (test/support/poll.ts).
      await pollUntil(() => reads() >= 2, 20);
      // The route reads the pending lookup again while it waits.
      expect(reads()).toBeGreaterThanOrEqual(2);
      gone.abort();
      await request;
      // The wait ends whenever the server notices the disconnect; one that ignores it goes on past the jest timeout.
      expect(await lookup.mock.results[0].value).toMatchObject({ id: ID, status: 'pending' });
      const after = reads();
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(reads()).toBe(after);
      expect((await call('GET', `/${ID}`)).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('renews a lookup with 201, counted against the budget of writes', async () => {
    const { app, call, store, limiter } = await start();
    try {
      const take = jest.spyOn(limiter, 'take');
      const renewed = await call('POST', `/${ID}/renew`);
      expect(renewed.status).toBe(201);
      expect(await renewed.json()).toMatchObject({ id: ID, status: 'pending' });
      expect(store.lookup).toHaveBeenCalledWith(ACCOUNT, ID);
      expect(take).toHaveBeenCalledWith(ACCOUNT);
      expect((await call('POST', '/not-a-uuid/renew')).status).toBe(400);
      expect(await codeOf(await call('POST', `/${ID}/renew`, undefined, false))).toEqual({
        status: 401,
        code: 'SessionRequired',
      });
    } finally {
      await app.close();
    }
  });

  it('answers 404 LnurlLookupNotFound for a lookup the account does not have', async () => {
    const { app, call } = await start({ found: false });
    try {
      expect(await codeOf(await call('GET', `/${ID}`))).toEqual({ status: 404, code: 'LnurlLookupNotFound' });
    } finally {
      await app.close();
    }
  });

  it('answers 429 LnurlLookupRateLimited once the account used its budget of writes, reads not counted', async () => {
    const { app, call } = await start();
    try {
      for (let i = 0; i < LNURL_LOOKUPS_PER_WINDOW; i++) {
        expect((await call('POST', '', { input: LINK })).status).toBe(201);
      }
      expect(await codeOf(await call('POST', '', { input: LINK }))).toEqual({
        status: 429,
        code: 'LnurlLookupRateLimited',
      });
      expect((await call('GET', `/${ID}`)).status).toBe(200);
    } finally {
      await app.close();
    }
  });
});
