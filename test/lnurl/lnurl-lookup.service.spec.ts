import type { HttpException } from '@nestjs/common';
import { WALLET_ERROR_CATALOG, WALLET_ERROR_REASONS } from '../../src/common/wallet-error-catalog';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { LNURL_LOOKUP_LIMITS, LnurlLookupService, lookupView } from '../../src/lnurl/lnurl-lookup.service';
import { LnurlLookupRow, LnurlLookupStore, NewLnurlLookup } from '../../src/lnurl/lnurl-lookup.store';
import { walletCode } from '../bitcoin-fixtures';
import { LINK, encodeLnurl } from './lnurl.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const ID = '00000000-0000-4000-8000-0000000000e2';

function row(overrides: Partial<LnurlLookupRow> = {}): LnurlLookupRow {
  return {
    id: ID,
    kind: 'lnurlPay',
    target: LINK,
    address: null,
    amountSats: null,
    seenAmountSats: null,
    status: 'pending',
    errorCode: null,
    offer: null,
    requestedAt: new Date('2026-12-16T10:00:00.000Z'),
    resolvedAt: null,
    ...overrides,
  };
}

function fakeStore(rows: (LnurlLookupRow | undefined)[] = [], created: LnurlLookupRow | null = row()) {
  const creates: { accountId: string; lookup: NewLnurlLookup; maxPending: number }[] = [];
  const reads: [string, string][] = [];
  const store = {
    create: jest.fn(async (accountId: string, lookup: NewLnurlLookup, maxPending: number) => {
      creates.push({ accountId, lookup, maxPending });
      return created ?? undefined;
    }),
    lookup: jest.fn(async (accountId: string, id: string) => {
      reads.push([accountId, id]);
      return rows.length > 1 ? rows.shift() : rows[0];
    }),
    paymentOfLookup: jest.fn(async (): Promise<string | undefined> => undefined),
  };
  return { store: store as unknown as LnurlLookupStore, creates, reads, paymentOfLookup: store.paymentOfLookup };
}

const PRD = LnurlHostList.forEnvironment('prd', undefined);
const ON = { lnurl: true, openCryptoPay: true };

async function refusal(operation: Promise<unknown>) {
  try {
    await operation;
  } catch (error) {
    return walletCode(() => {
      throw error;
    });
  }
  throw new Error('no refusal');
}

describe('the LNURL lookup service', () => {
  it('writes a lookup of a listed host with the amounts the user gave and answers it', async () => {
    const { store, creates } = fakeStore();
    const service = new LnurlLookupService(store, PRD, ON);
    await expect(
      service.create(ACCOUNT, { input: encodeLnurl(LINK), amountSats: 5, seenAmountSats: 6 }),
    ).resolves.toEqual(lookupView(row()));
    expect(creates).toEqual([
      {
        accountId: ACCOUNT,
        lookup: { kind: 'lnurlPay', target: LINK, address: null, amountSats: 5, seenAmountSats: 6 },
        maxPending: LNURL_LOOKUP_LIMITS.maxPending,
      },
    ]);
    // A Lightning address of a listed DFX host is no lookup: the DFX API has no such route, and the sync service requests
    // a listed host only on its public lnurlp routes (src/config/lnurl-hosts.ts). Nothing is written.
    for (const input of ['Bob@api.dfx.swiss', encodeLnurl('https://api.dfx.swiss/v1/auth')]) {
      expect([input, await refusal(service.create(ACCOUNT, { input }))]).toEqual([
        input,
        { status: 400, code: 'DestinationUnsupported' },
      ]);
    }
    expect(creates).toHaveLength(1);
  });

  // Owner decision D2, reversed flow: a third-party server is no lookup, the device fetches its invoice itself and this
  // service fetches nothing of it. Red on 8cc27dfd, which stored the lookup for the sync service to resolve.
  it('stores no lookup of a third-party server: it answers hostNotAllowed before anything is written', async () => {
    const { store, creates } = fakeStore();
    const service = new LnurlLookupService(store, PRD, ON);
    for (const input of [
      'alice@lightning.example',
      encodeLnurl('https://pay.example.com/lnurlp/x'),
      'lnurlp://pay.example.com/lnurlp/x',
      `bitcoin:bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq?lightning=alice%40lightning.example`,
    ]) {
      expect([input, await refusal(service.create(ACCOUNT, { input }))]).toEqual([
        input,
        { status: 400, code: 'DestinationUnsupported' },
      ]);
    }
    expect(creates).toEqual([]);
  });

  it('refuses what cannot be looked up with the codes of the destination check, before anything is written', async () => {
    const { store, creates } = fakeStore();
    const service = new LnurlLookupService(store, PRD, ON);
    for (const [input, code] of [
      ['hello', 'DestinationUnrecognized'],
      [`lnurl1${'dp68gurn8ghj7'.repeat(8)}`, 'DestinationUnrecognized'],
      ['lnurlw://api.dfx.swiss/w?k1=00', 'DestinationUnsupported'],
      [encodeLnurl('https://api.dfx.swiss/w?tag=withdrawRequest'), 'DestinationUnsupported'],
      ['alice@printer.local', 'DestinationUnsupported'],
      [encodeLnurl('https://127.0.0.1/v1/lnurlp/pl_1'), 'DestinationUnsupported'],
    ]) {
      expect(await refusal(service.create(ACCOUNT, { input }))).toEqual({ status: 400, code });
    }
    expect(creates).toEqual([]);
  });

  it('refuses a host that is not reachable with the reason hostNotAllowed and its sentence, the other targets without', async () => {
    const { store, creates } = fakeStore();
    const service = new LnurlLookupService(store, PRD, ON);
    const answer = (input: string) =>
      service.create(ACCOUNT, { input }).then(
        () => undefined,
        (error: HttpException) => error.getResponse(),
      );
    for (const input of ['alice@printer.local', encodeLnurl('https://127.0.0.1/v1/lnurlp/pl_1')]) {
      expect(await answer(input)).toEqual({
        statusCode: 400,
        code: 'DestinationUnsupported',
        message: 'DestinationUnsupported',
        userMessage: WALLET_ERROR_REASONS.hostNotAllowed.userMessage,
        retryable: false,
        reason: 'hostNotAllowed',
      });
    }
    expect(await answer('lnurlw://api.dfx.swiss/w?k1=00')).toEqual({
      statusCode: 400,
      code: 'DestinationUnsupported',
      message: 'DestinationUnsupported',
      userMessage: WALLET_ERROR_CATALOG.DestinationUnsupported.userMessage,
      retryable: false,
    });
    expect(creates).toEqual([]);
  });

  it('looks a BIP-21 URI up by its lightning value, as the destination check answers it', async () => {
    const { store, creates } = fakeStore();
    const service = new LnurlLookupService(store, PRD, ON);
    const address = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
    await service.create(ACCOUNT, { input: ` bitcoin:${address}?amount=0.0001&lightning=${encodeLnurl(LINK)} ` });
    await service.create(ACCOUNT, { input: `bitcoin:?lightning=${encodeLnurl(LINK)}`, amountSats: 7 });
    expect(creates.map((create) => create.lookup)).toEqual([
      { kind: 'lnurlPay', target: LINK, address: null, amountSats: null, seenAmountSats: null },
      { kind: 'lnurlPay', target: LINK, address: null, amountSats: 7, seenAmountSats: null },
    ]);
  });

  it('refuses a BIP-21 URI the destination check refuses as well, before anything is written', async () => {
    const { store, creates } = fakeStore();
    const service = new LnurlLookupService(store, PRD, ON);
    const address = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
    for (const [input, code] of [
      [`bitcoin:${address}`, 'DestinationUnrecognized'],
      [`bitcoin:${address}?amount=0.0001`, 'DestinationUnrecognized'],
      [`bitcoin:${address}?lightning=%E0%A4%A`, 'DestinationUnrecognized'],
      [`bitcoin:${address}?lightning=hello`, 'DestinationUnrecognized'],
      [`bitcoin:${address}?lightning=${encodeLnurl(LINK)}&req-pop=1`, 'DestinationUnsupported'],
      [`bitcoin:${address}?lightning=alice@printer.local`, 'DestinationUnsupported'],
      [`bitcoin:${address}?lightning=lnurlw://api.dfx.swiss/w?k1=00`, 'DestinationUnsupported'],
    ]) {
      expect(await refusal(service.create(ACCOUNT, { input }))).toEqual({ status: 400, code });
    }
    expect(creates).toEqual([]);
  });

  it('answers 429 LnurlLookupTooMany at the pending cap', async () => {
    const { store } = fakeStore([], null);
    expect(await refusal(new LnurlLookupService(store, PRD, ON).create(ACCOUNT, { input: LINK }))).toEqual({
      status: 429,
      code: 'LnurlLookupTooMany',
    });
  });

  it('answers a lookup at once, or waits while it is pending', async () => {
    const resolved = row({ status: 'invoice', offer: { kind: 'lnurlPay' } as never, resolvedAt: new Date(0) });
    let clock = 0;
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    };
    const { store, reads } = fakeStore([row(), row(), resolved]);
    const service = new LnurlLookupService(store, PRD, ON, () => clock, sleep);
    await expect(service.lookup(ACCOUNT, ID, 5)).resolves.toEqual(lookupView(resolved));
    expect(sleeps).toEqual([LNURL_LOOKUP_LIMITS.pollIntervalMs, LNURL_LOOKUP_LIMITS.pollIntervalMs]);
    expect(reads).toEqual([
      [ACCOUNT, ID],
      [ACCOUNT, ID],
      [ACCOUNT, ID],
    ]);
    // Without a wait, a pending lookup is answered as it is.
    const once = fakeStore([row()]);
    await expect(
      new LnurlLookupService(once.store, PRD, ON, () => clock, sleep).lookup(ACCOUNT, ID),
    ).resolves.toMatchObject({
      status: 'pending',
    });
  });

  it('waits at most its maximum and stops when the client has gone', async () => {
    let clock = 0;
    const { store } = fakeStore([row()]);
    const service = new LnurlLookupService(
      store,
      PRD,
      ON,
      () => clock,
      async (ms) => {
        clock += ms;
      },
    );
    await service.lookup(ACCOUNT, ID, 999);
    expect(clock).toBe(LNURL_LOOKUP_LIMITS.maxWaitSeconds * 1000);
    const gone = { aborted: true };
    clock = 0;
    await service.lookup(ACCOUNT, ID, 20, gone);
    expect(clock).toBe(0);
  });

  it('renews a resolved lookup with the amount the user saw: the old invoice, else the old amount the user saw', async () => {
    const invoiceOffer = { invoice: { amountSats: 5742 } } as never;
    for (const [old, seen] of [
      [row({ status: 'invoice', offer: invoiceOffer, amountSats: 7, resolvedAt: new Date() }), 5742],
      [row({ status: 'failed', errorCode: 'expired', seenAmountSats: 99, resolvedAt: new Date() }), 99],
      [row({ status: 'amountRequired', offer: {} as never, resolvedAt: new Date() }), null],
    ] as const) {
      const { store, creates } = fakeStore([old]);
      await expect(new LnurlLookupService(store, PRD, ON).renew(ACCOUNT, ID)).resolves.toEqual(lookupView(row()));
      expect(creates).toEqual([
        {
          accountId: ACCOUNT,
          lookup: {
            kind: old.kind,
            target: old.target,
            address: old.address,
            amountSats: old.amountSats,
            seenAmountSats: seen,
          },
          maxPending: LNURL_LOOKUP_LIMITS.maxPending,
        },
      ]);
    }
    // The lookup of an OpenCryptoPay payment stays bound to it and the provider's payment, and the answer names neither.
    const binding = { seenPaymentId: 'plp_1', openCryptoPayId: '00000000-0000-4000-8000-00000000d0c1' };
    const bound = row({ status: 'failed', errorCode: 'expired', ...binding, resolvedAt: new Date() });
    const renewed = fakeStore([bound], bound);
    const answer = await new LnurlLookupService(renewed.store, PRD, ON).renew(ACCOUNT, ID);
    expect(renewed.creates[0].lookup).toMatchObject(binding);
    for (const name of Object.keys(binding)) {
      expect(answer).not.toHaveProperty(name);
    }
    const address = row({
      kind: 'lightningAddress',
      address: 'bob@api.dfx.swiss',
      status: 'failed',
      errorCode: 'refused',
      resolvedAt: new Date(),
    });
    const { store, creates } = fakeStore([address]);
    await new LnurlLookupService(store, PRD, ON).renew(ACCOUNT, ID);
    expect(creates[0].lookup).toMatchObject({ kind: 'lightningAddress', address: 'bob@api.dfx.swiss' });
  });

  // An instance of the version before the column writes none during a rollout.
  it('renews a lookup that names no OpenCryptoPay payment for the one that names the lookup', async () => {
    const resolved = { status: 'failed', errorCode: 'expired', resolvedAt: new Date() } as const;
    const payment = '00000000-0000-4000-8000-00000000d0c1';
    const renew = async (old: Partial<LnurlLookupRow>, found: string | undefined) => {
      const { store, creates, paymentOfLookup } = fakeStore([row({ ...resolved, ...old })]);
      paymentOfLookup.mockResolvedValue(found);
      await new LnurlLookupService(store, PRD, ON).renew(ACCOUNT, ID);
      return { payment: creates[0].lookup.openCryptoPayId, asked: paymentOfLookup.mock.calls };
    };
    expect(await renew({ seenPaymentId: 'plp_1' }, payment)).toEqual({ payment, asked: [[ACCOUNT, ID]] });
    expect(await renew({ seenPaymentId: 'plp_1' }, undefined)).toEqual({ payment: undefined, asked: [[ACCOUNT, ID]] });
    // The one a lookup names stands, and a lookup of no OpenCryptoPay payment asks for none.
    expect(await renew({ seenPaymentId: 'plp_1', openCryptoPayId: payment }, 'another')).toEqual({
      payment,
      asked: [],
    });
    expect(await renew({}, payment)).toEqual({ payment: undefined, asked: [] });
  });

  it('answers a pending lookup as it is instead of renewing it, and refuses an unknown one or one over the cap', async () => {
    const pending = fakeStore([row()]);
    await expect(new LnurlLookupService(pending.store, PRD, ON).renew(ACCOUNT, ID)).resolves.toEqual(lookupView(row()));
    expect(pending.creates).toEqual([]);
    expect(await refusal(new LnurlLookupService(fakeStore([undefined]).store, PRD, ON).renew(ACCOUNT, ID))).toEqual({
      status: 404,
      code: 'LnurlLookupNotFound',
    });
    const full = fakeStore([row({ status: 'failed', errorCode: 'refused', resolvedAt: new Date() })], null);
    expect(await refusal(new LnurlLookupService(full.store, PRD, ON).renew(ACCOUNT, ID))).toEqual({
      status: 429,
      code: 'LnurlLookupTooMany',
    });
  });

  it('answers 404 LnurlLookupNotFound for an unknown lookup or one of another account', async () => {
    const { store } = fakeStore([undefined]);
    expect(await refusal(new LnurlLookupService(store, PRD, ON).lookup(ACCOUNT, ID))).toEqual({
      status: 404,
      code: 'LnurlLookupNotFound',
    });
  });

  it('answers the times as ISO text and has a default clock and pause', async () => {
    const view = lookupView(row({ resolvedAt: new Date('2026-12-16T10:00:01.000Z') }));
    expect(view).toMatchObject({ requestedAt: '2026-12-16T10:00:00.000Z', resolvedAt: '2026-12-16T10:00:01.000Z' });
    expect(lookupView(row()).resolvedAt).toBeNull();
    const { store } = fakeStore([row(), row({ status: 'failed', errorCode: 'noLightning', resolvedAt: new Date() })]);
    await expect(new LnurlLookupService(store, PRD, ON).lookup(ACCOUNT, ID, 1)).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'noLightning',
    });
  });
});
