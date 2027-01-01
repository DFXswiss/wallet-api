import { HttpException } from '@nestjs/common';
import type { LnurlLookupRow } from '../../src/lnurl/lnurl-lookup.store';
import type { ScanToPayOffer } from '../../src/lnurl/lnurl-offer';
import { SPARK_LIMITS, SparkService } from '../../src/spark/spark.service';
import type { SendRow, SparkStore } from '../../src/spark/spark.store';
import { resolveLnurl } from '../../src/sync/lnurl/lnurl-resolver';
import {
  CALLBACK,
  LINK,
  METADATA,
  NOW,
  QUOTE_EXPIRATION,
  SATS,
  dfxInvoice,
  ocpPayRequest,
  plainPayRequest,
} from '../lnurl/lnurl.fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import { BOLT11_TIMESTAMP } from './bolt11.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-000000000a01';
const SEND = '00000000-0000-4000-8000-000000000a02';
const LOOKUP = '00000000-0000-4000-8000-000000000a03';
const INVOICE_EXPIRY = new Date((BOLT11_TIMESTAMP + 3600) * 1000).toISOString();

async function offerOf(payRequest: unknown, pr = dfxInvoice()): Promise<ScanToPayOffer> {
  const result = await resolveLnurl(async (url) => (url.toString().startsWith(CALLBACK) ? { pr } : payRequest), {
    target: { kind: 'lnurlPay', url: new URL(LINK) },
    now: NOW,
  });
  if (result.status !== 'invoice') {
    throw new Error(`no invoice: ${JSON.stringify(result)}`);
  }
  return result.offer;
}

function lookupRow(offer: ScanToPayOffer | null, overrides: Partial<LnurlLookupRow> = {}): LnurlLookupRow {
  return {
    id: LOOKUP,
    kind: 'lnurlPay',
    target: LINK,
    address: null,
    amountSats: null,
    seenAmountSats: null,
    status: 'invoice',
    errorCode: null,
    offer,
    requestedAt: new Date(NOW - 5000),
    resolvedAt: new Date(NOW - 4000),
    ...overrides,
  };
}

function sendRow(overrides: Partial<SendRow> = {}): SendRow {
  return {
    id: SEND,
    destination: dfxInvoice(),
    amountSats: null,
    clientRequestId: null,
    fiat: null,
    lnurl: null,
    dfxSwap: null,
    status: 'prepared',
    package: { type: 'transfer' },
    signContext: null,
    swapSats: null,
    confirmedAt: null,
    passkeyConfirmation: null,
    amountSat: SATS,
    feeSat: 2,
    target: null,
    paymentId: null,
    errorCode: null,
    createdAt: new Date(NOW - 3000),
    preparedAt: new Date(NOW - 2000),
    signedAt: null,
    publishedAt: null,
    expiresAt: new Date(NOW + 60_000),
    updatedAt: new Date(NOW - 2000),
    ...overrides,
  };
}

function setup(clock = { now: NOW }, features = featuresWith({})) {
  const store = {
    lnurlLookup: jest.fn(async (): Promise<LnurlLookupRow | undefined> => undefined),
    createSend: jest.fn(async (_account: string, request: { destination: string; lnurl: unknown }) => ({
      row: sendRow({ destination: request.destination, lnurl: request.lnurl as SendRow['lnurl'] }),
      created: true,
    })),
    send: jest.fn(async (): Promise<SendRow | undefined> => undefined),
    signSend: jest.fn(async () => true),
    renewSend: jest.fn(async () => true),
    sendByClientRequest: jest.fn(async () => undefined),
    unsettledSendTo: jest.fn(async () => undefined),
    quote: jest.fn(async () => undefined),
  };
  const service = new SparkService(store as unknown as SparkStore, features, () => clock.now);
  return { store, service, clock };
}

async function code(promise: Promise<unknown>): Promise<{ status: number; code: string }> {
  const error = await promise.then(
    () => {
      throw new Error('expected a refusal');
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(HttpException);
  return {
    status: (error as HttpException).getStatus(),
    code: ((error as HttpException).getResponse() as { code: string }).code,
  };
}

describe('a Spark send of an LNURL lookup', () => {
  let offer: ScanToPayOffer;

  beforeAll(async () => {
    offer = await offerOf(ocpPayRequest());
  });

  it('pays the invoice of the lookup and keeps the lookup and its offer for the device', async () => {
    const { store, service } = setup();
    store.lnurlLookup.mockResolvedValue(lookupRow(offer));
    const view = await service.createSend(ACCOUNT, { lookupId: LOOKUP });
    expect(store.lnurlLookup).toHaveBeenCalledWith(ACCOUNT, LOOKUP);
    expect(store.createSend).toHaveBeenCalledWith(
      ACCOUNT,
      {
        destination: dfxInvoice(),
        amountSats: null,
        clientRequestId: null,
        fiat: null,
        lnurl: { lookupId: LOOKUP, offer },
      },
      SPARK_LIMITS.maxOpenRequests,
    );
    // The view hands the device everything it checks, in the shape a direct callback check (D1) can use as it is.
    expect(view).toMatchObject({
      destination: dfxInvoice(),
      kind: 'bolt11',
      // The quote runs out before the invoice: the send can be paid until then.
      invoiceExpiresAt: QUOTE_EXPIRATION,
      lnurl: {
        lookupId: LOOKUP,
        offer: {
          kind: 'openCryptoPay',
          link: LINK,
          host: 'api.dfx.swiss',
          linkId: 'pl_8sJ2Kd9fQ1',
          callback: CALLBACK,
          metadata: METADATA,
          quote: { id: 'plq_Qe91Hf0Tz7', expiresAt: QUOTE_EXPIRATION },
          fiat: { asset: 'CHF', amount: 4.5 },
          invoice: { bolt11: dfxInvoice(), amountSats: SATS, amountMsat: SATS * 1000, expiresAt: INVOICE_EXPIRY },
        },
      },
    });
    // With the invoice's own amount in sats as well.
    await service.createSend(ACCOUNT, { lookupId: LOOKUP, amountSats: SATS });
    expect(store.createSend).toHaveBeenCalledTimes(2);
    // The invoice carries the amount; the send stores none of its own.
    expect(store.createSend).toHaveBeenLastCalledWith(
      ACCOUNT,
      expect.objectContaining({ amountSats: null }),
      SPARK_LIMITS.maxOpenRequests,
    );
  });

  it('stores the OpenCryptoPay payment the lookup was made for with the send, and does not answer it', async () => {
    const { store, service } = setup();
    const openCryptoPayId = '00000000-0000-4000-8000-000000000a04';
    store.lnurlLookup.mockResolvedValue(lookupRow(offer, { openCryptoPayId }));
    const view = await service.createSend(ACCOUNT, { lookupId: LOOKUP });
    expect(store.createSend).toHaveBeenCalledWith(
      ACCOUNT,
      expect.objectContaining({ lnurl: { lookupId: LOOKUP, offer, openCryptoPayId } }),
      SPARK_LIMITS.maxOpenRequests,
    );
    expect(view.lnurl).toEqual({ lookupId: LOOKUP, offer });
  });

  it('makes no new send of an OpenCryptoPay lookup while openCryptoPay is off, but one of another lookup', async () => {
    const { store, service } = setup({ now: NOW }, featuresWith({ openCryptoPay: false }));
    store.lnurlLookup.mockResolvedValue(lookupRow(offer));
    expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP }))).toEqual({
      status: 403,
      code: 'WalletFeatureDisabled',
    });
    expect(store.createSend).not.toHaveBeenCalled();
    store.lnurlLookup.mockResolvedValue(lookupRow(offer, { target: 'https://api.dfx.swiss/v1/lnurlp/deposit1' }));
    await service.createSend(ACCOUNT, { lookupId: LOOKUP });
    expect(store.createSend).toHaveBeenCalledTimes(1);
    // A send made while it was on is still answered and signed.
    store.send.mockResolvedValue(sendRow({ lnurl: { lookupId: LOOKUP, offer } }));
    await service.signSend(ACCOUNT, SEND, { type: 'transfer' });
    expect(store.signSend).toHaveBeenCalledTimes(1);
  });

  it('refuses a send without a destination and without a lookup', async () => {
    const { store, service } = setup();
    expect(await code(service.createSend(ACCOUNT, {}))).toEqual({ status: 400, code: 'SparkDestinationUnsupported' });
    expect(store.lnurlLookup).not.toHaveBeenCalled();
  });

  it('refuses a destination, a fiat amount or another amount next to the lookup', async () => {
    const { store, service } = setup();
    store.lnurlLookup.mockResolvedValue(lookupRow(offer));
    expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP, destination: dfxInvoice() }))).toEqual({
      status: 400,
      code: 'SparkLookupConflict',
    });
    expect(
      await code(service.createSend(ACCOUNT, { lookupId: LOOKUP, amountFiat: { amount: '4.50', currency: 'chf' } })),
    ).toEqual({ status: 400, code: 'SparkAmountConflict' });
    expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP, amountSats: SATS + 1 }))).toEqual({
      status: 400,
      code: 'SparkAmountConflict',
    });
    expect(store.createSend).not.toHaveBeenCalled();
  });

  it('refuses an unknown lookup, one that is not resolved to an invoice, and a failed one', async () => {
    const { store, service } = setup();
    expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP }))).toEqual({
      status: 404,
      code: 'LnurlLookupNotFound',
    });
    for (const [row, expected] of [
      [lookupRow(null, { status: 'pending', resolvedAt: null }), { status: 409, code: 'LnurlLookupNotReady' }],
      [
        lookupRow({ ...offer, invoice: undefined }, { status: 'amountRequired' }),
        { status: 409, code: 'LnurlLookupNotReady' },
      ],
      [lookupRow(offer, { status: 'amountRequired' }), { status: 409, code: 'LnurlLookupNotReady' }],
      [lookupRow({ ...offer, invoice: undefined }), { status: 409, code: 'LnurlLookupNotReady' }],
      [lookupRow(null, { status: 'failed', errorCode: 'amountChanged' }), { status: 409, code: 'LnurlLookupFailed' }],
      [lookupRow(offer, { status: 'failed', errorCode: 'expired' }), { status: 409, code: 'LnurlLookupFailed' }],
    ] as const) {
      store.lnurlLookup.mockResolvedValueOnce(row);
      expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP }))).toEqual(expected);
    }
    expect(store.createSend).not.toHaveBeenCalled();
  });

  it('refuses an offer whose invoice is not the one it describes', async () => {
    const { store, service } = setup();
    const invoice = offer.invoice as NonNullable<ScanToPayOffer['invoice']>;
    for (const bad of [
      { ...offer, invoice: { ...invoice, bolt11: dfxInvoice({ sats: SATS + 1 }) } },
      { ...offer, invoice: { ...invoice, amountMsat: SATS * 1000 + 1 } },
      { ...offer, invoice: { ...invoice, amountSats: SATS + 1 } },
      // An invoice of 1500 msat as a resolver before the whole-sats rule stored it: 1.5 sats.
      {
        ...offer,
        minSendableMsat: 1500,
        maxSendableMsat: 1500,
        invoice: { ...invoice, bolt11: dfxInvoice({ hrp: 'lnbc15n' }), amountMsat: 1500, amountSats: 1.5 },
      },
      { ...offer, metadata: '[["text/plain","Evil - CHF 4.5"]]' },
      { ...offer, invoice: { ...invoice, bolt11: dfxInvoice({ hrp: `lntb${SATS * 10}n` }) } },
      { ...offer, invoice: { ...invoice, bolt11: 'spark1nothing' } },
    ]) {
      store.lnurlLookup.mockResolvedValueOnce(lookupRow(bad));
      expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP }))).toEqual({
        status: 409,
        code: 'LnurlLookupFailed',
      });
    }
    expect(store.createSend).not.toHaveBeenCalled();
  });

  it('refuses a lookup whose quote or invoice has run out, before a send is stored', async () => {
    const { store, service, clock } = setup();
    store.lnurlLookup.mockResolvedValue(lookupRow(offer));
    clock.now = Date.parse(QUOTE_EXPIRATION);
    expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP }))).toEqual({
      status: 410,
      code: 'SparkInvoiceExpired',
    });
    clock.now = Date.parse(QUOTE_EXPIRATION) - 1;
    await service.createSend(ACCOUNT, { lookupId: LOOKUP });
    // A plain LNURL-pay has no quote: its invoice decides.
    const plain = await offerOf(plainPayRequest({ minSendable: SATS * 1000, maxSendable: SATS * 1000 }));
    store.lnurlLookup.mockResolvedValue(lookupRow(plain));
    clock.now = Date.parse(INVOICE_EXPIRY);
    expect(await code(service.createSend(ACCOUNT, { lookupId: LOOKUP }))).toEqual({
      status: 410,
      code: 'SparkInvoiceExpired',
    });
    clock.now = Date.parse(INVOICE_EXPIRY) - 1;
    await expect(service.createSend(ACCOUNT, { lookupId: LOOKUP })).resolves.toMatchObject({
      invoiceExpiresAt: INVOICE_EXPIRY,
    });
    expect(store.createSend).toHaveBeenCalledTimes(2);
  });

  it('takes no signature for a send of a lookup whose quote has run out; other sends are not held to it', async () => {
    const { store, service, clock } = setup();
    const lookupSend = sendRow({ lnurl: { lookupId: LOOKUP, offer } });
    store.send.mockResolvedValue(lookupSend);
    clock.now = Date.parse(QUOTE_EXPIRATION);
    expect(await code(service.signSend(ACCOUNT, SEND, { type: 'transfer' }))).toEqual({
      status: 410,
      code: 'SparkInvoiceExpired',
    });
    expect(store.signSend).not.toHaveBeenCalled();
    clock.now = Date.parse(QUOTE_EXPIRATION) - 1;
    await service.signSend(ACCOUNT, SEND, { type: 'transfer' });
    expect(store.signSend).toHaveBeenCalledTimes(1);
    // A send without a lookup is signed as before, whatever the clock says about its invoice here.
    store.send.mockResolvedValue(sendRow());
    clock.now = Date.parse(INVOICE_EXPIRY) + 1;
    await service.signSend(ACCOUNT, SEND, { type: 'transfer' });
    expect(store.signSend).toHaveBeenCalledTimes(2);
  });

  it('does not renew a send of a lookup whose quote has run out: the way on is a renewal of the lookup', async () => {
    const { store, service, clock } = setup();
    store.send.mockResolvedValue(sendRow({ lnurl: { lookupId: LOOKUP, offer } }));
    clock.now = Date.parse(QUOTE_EXPIRATION);
    expect(await code(service.renewSend(ACCOUNT, SEND))).toEqual({ status: 410, code: 'SparkInvoiceExpired' });
    expect(store.renewSend).not.toHaveBeenCalled();
    clock.now = Date.parse(QUOTE_EXPIRATION) - 1;
    await service.renewSend(ACCOUNT, SEND);
    expect(store.renewSend).toHaveBeenCalledTimes(1);
  });

  it('answers the lookup of a send in its view, and the invoice expiry of an offer without one', async () => {
    const { store, service } = setup();
    const withoutExpiry = { ...offer };
    delete withoutExpiry.expiresAt;
    store.send.mockResolvedValue(sendRow({ lnurl: { lookupId: LOOKUP, offer: withoutExpiry } }));
    await expect(service.send(ACCOUNT, SEND)).resolves.toMatchObject({
      invoiceExpiresAt: INVOICE_EXPIRY,
      lnurl: { lookupId: LOOKUP, offer: { metadata: METADATA } },
    });
    store.send.mockResolvedValue(sendRow());
    await expect(service.send(ACCOUNT, SEND)).resolves.toMatchObject({ lnurl: null, invoiceExpiresAt: INVOICE_EXPIRY });
    // An offer that expires later than its invoice: the invoice decides.
    const later = { ...offer, expiresAt: new Date(Date.parse(INVOICE_EXPIRY) + 1).toISOString() };
    store.send.mockResolvedValue(sendRow({ lnurl: { lookupId: LOOKUP, offer: later } }));
    await expect(service.send(ACCOUNT, SEND)).resolves.toMatchObject({ invoiceExpiresAt: INVOICE_EXPIRY });
  });
});
