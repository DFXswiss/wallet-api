import { LNURL_FAILURES } from '../../../src/lnurl/lnurl-offer';
import { LnurlTarget } from '../../../src/lnurl/lnurl-target';
import { LnurlRequestError } from '../../../src/sync/lnurl/lnurl-client';
import { DFX_NO_LIGHTNING_MESSAGE, LnurlResolveRequest, resolveLnurl } from '../../../src/sync/lnurl/lnurl-resolver';
import {
  CALLBACK,
  LINK,
  LINK_ID,
  METADATA,
  NOW,
  PAYMENT_HASH,
  QUOTE_EXPIRATION,
  QUOTE_ID,
  SATS,
  dfxInvoice,
  ocpPayRequest,
  plainPayRequest,
  sha256Hex,
} from '../../lnurl/lnurl.fixtures';
import { BOLT11_TIMESTAMP } from '../../spark/bolt11.fixtures';

const TARGET: LnurlTarget = { kind: 'lnurlPay', url: new URL(LINK) };
const INVOICE_EXPIRES = new Date((BOLT11_TIMESTAMP + 3600) * 1000).toISOString();

type Answer = unknown | (() => never);

/** A network of two answers, pay request and callback, that records the URLs it was asked for. */
function network(payRequest: Answer, callback: Answer = { pr: dfxInvoice(), routes: [] }) {
  const urls: string[] = [];
  const getJson = jest.fn(async (url: URL) => {
    urls.push(url.toString());
    const answer = urls.length === 1 ? payRequest : callback;
    return typeof answer === 'function' ? (answer as () => never)() : answer;
  });
  return { getJson, urls };
}

function failing(error: Error): () => never {
  return () => {
    throw error;
  };
}

async function resolve(payRequest: Answer, callback?: Answer, request: Partial<LnurlResolveRequest> = {}) {
  const net = network(payRequest, callback);
  const result = await resolveLnurl(net.getJson, { target: TARGET, now: NOW, ...request });
  return { result, urls: net.urls };
}

async function code(payRequest: Answer, callback?: Answer, request: Partial<LnurlResolveRequest> = {}) {
  const { result } = await resolve(payRequest, callback, request);
  return result.status === 'failed' ? result.code : result.status;
}

describe('an OpenCryptoPay link', () => {
  it('chooses Lightning, asks the callback for the quote and the amount, and checks the invoice', async () => {
    const { result, urls } = await resolve(ocpPayRequest());
    expect(urls).toEqual([LINK, `${CALLBACK}?amount=${SATS * 1000}&quote=${QUOTE_ID}`]);
    expect(result).toEqual({
      status: 'invoice',
      offer: {
        kind: 'openCryptoPay',
        link: LINK,
        host: 'api.dfx.swiss',
        linkId: LINK_ID,
        callback: CALLBACK,
        metadata: METADATA,
        description: 'Coffeeshop - CHF 4.5',
        merchant: { displayName: 'Coffeeshop', recipientName: 'Coffeeshop GmbH' },
        minSendableMsat: SATS * 1000,
        maxSendableMsat: SATS * 1000,
        quote: { id: QUOTE_ID, expiresAt: QUOTE_EXPIRATION, paymentId: 'plp_3Hf72Kd0Za' },
        fiat: { asset: 'CHF', amount: 4.5 },
        invoice: {
          bolt11: dfxInvoice(),
          amountMsat: SATS * 1000,
          amountSats: SATS,
          expiresAt: INVOICE_EXPIRES,
          paymentHash: PAYMENT_HASH,
          descriptionHash: sha256Hex(METADATA),
        },
        // The quote runs out before the invoice.
        expiresAt: QUOTE_EXPIRATION,
      },
    });
  });

  it('never sends payer data or a comment, and keeps the parameters of the callback', async () => {
    const callback = `${CALLBACK}?k=v`;
    const { urls } = await resolve(ocpPayRequest({ callback }));
    expect(urls[1]).toBe(`${CALLBACK}?k=v&amount=${SATS * 1000}&quote=${QUOTE_ID}`);
    expect(urls[1]).not.toMatch(/payerdata|comment|refund/);
  });

  it('answers noLightning with the merchant and the fiat amount when no Lightning method is available', async () => {
    const amounts = ocpPayRequest().transferAmounts as Record<string, unknown>[];
    const [lightning, ...others] = amounts;
    for (const transferAmounts of [
      others,
      [{ ...lightning, available: false }, ...others],
      [{ ...lightning, available: 'true' }, ...others],
      [{ ...lightning, method: 'lightning' }, ...others],
      [{ ...lightning, assets: [{ asset: 'USDT', amount: '0.00005742' }] }, ...others],
      [{ ...lightning, assets: [{ asset: 'BTC', amount: 5742 }] }],
      [{ ...lightning, assets: [{ asset: 'BTC', amount: '0.000057421' }] }],
      [{ ...lightning, assets: [{ asset: 'BTC', amount: '-0.1' }] }],
      [{ ...lightning, assets: 'BTC' }],
      [{ ...lightning, assets: [null] }],
      ['Lightning'],
      [],
    ]) {
      const { result, urls } = await resolve(ocpPayRequest({ transferAmounts }));
      expect(result).toMatchObject({
        status: 'failed',
        code: 'noLightning',
        offer: { kind: 'openCryptoPay', fiat: { asset: 'CHF', amount: 4.5 }, merchant: { displayName: 'Coffeeshop' } },
      });
      expect(urls).toHaveLength(1);
    }
  });

  it('takes the first available Lightning entry with BTC', async () => {
    const transferAmounts = [
      { method: 'Lightning', available: false, assets: [{ asset: 'BTC', amount: '1' }] },
      {
        method: 'Lightning',
        available: true,
        assets: [
          { asset: 'USDT', amount: '1' },
          { asset: 'BTC', amount: '0.00005742' },
        ],
      },
    ];
    expect(await code(ocpPayRequest({ transferAmounts }))).toBe('invoice');
  });

  it('refuses a Lightning amount that is not the fixed amount of the pay request', async () => {
    expect(await code(ocpPayRequest({ minSendable: SATS * 1000 + 1000, maxSendable: SATS * 1000 + 1000 }))).toBe(
      'malformedAnswer',
    );
    expect(await code(ocpPayRequest({ maxSendable: SATS * 1000 + 1000 }))).toBe('malformedAnswer');
    expect(await code(ocpPayRequest({ minSendable: SATS * 1000 + 1, maxSendable: SATS * 1000 + 1 }))).toBe(
      'malformedAnswer',
    );
    // Whole bitcoin count as well: 1.5 BTC is 150 000 000 sats.
    const whole = ocpPayRequest({
      minSendable: 150_000_000_000,
      maxSendable: 150_000_000_000,
      transferAmounts: [{ method: 'Lightning', available: true, assets: [{ asset: 'BTC', amount: '1.5' }] }],
    });
    const { result } = await resolve(whole, { pr: dfxInvoice({ sats: 150_000_000, hrp: 'lnbc1500m' }) });
    expect(result).toMatchObject({ status: 'invoice', offer: { invoice: { amountSats: 150_000_000 } } });
    // A BTC amount without decimals.
    const two = ocpPayRequest({
      minSendable: 200_000_000_000,
      maxSendable: 200_000_000_000,
      transferAmounts: [{ method: 'Lightning', available: true, assets: [{ asset: 'BTC', amount: '2' }] }],
    });
    expect(await code(two, { pr: dfxInvoice({ sats: 200_000_000, hrp: 'lnbc2' }) })).toBe('invoice');
  });

  it('answers expired for a quote that has run out, before the callback', async () => {
    for (const expiration of [new Date(NOW).toISOString(), new Date(NOW - 1).toISOString()]) {
      const { result, urls } = await resolve(ocpPayRequest({ quote: { id: QUOTE_ID, expiration } }));
      expect(result).toMatchObject({ status: 'failed', code: 'expired', offer: { quote: { id: QUOTE_ID } } });
      expect(urls).toHaveLength(1);
    }
    expect(await code(ocpPayRequest({ quote: { id: QUOTE_ID, expiration: new Date(NOW + 1).toISOString() } }))).toBe(
      'invoice',
    );
  });

  it('answers amountChanged with the new amount when the merchant changed it since the user saw it', async () => {
    const { result, urls } = await resolve(ocpPayRequest(), undefined, { seenAmountSats: SATS - 1 });
    expect(result).toMatchObject({
      status: 'failed',
      code: 'amountChanged',
      offer: { minSendableMsat: SATS * 1000, fiat: { amount: 4.5 } },
    });
    expect(urls).toHaveLength(1);
    expect(await code(ocpPayRequest(), undefined, { seenAmountSats: SATS })).toBe('invoice');
  });

  it('requests no invoice when the link asks for another payment of the provider than the user was offered', async () => {
    const seen = { seenAmountSats: SATS, seenPaymentId: 'plp_3Hf72Kd0Za' };
    const quote = { id: 'plq_2', expiration: QUOTE_EXPIRATION };
    for (const payRequest of [
      // The next payment of a link that takes several, of the same amount.
      ocpPayRequest({ quote: { ...quote, payment: 'plp_other' } }),
      ocpPayRequest({ quote }),
      ocpPayRequest({ quote: undefined }),
      plainPayRequest(),
    ]) {
      const { result, urls } = await resolve(payRequest, undefined, { ...seen });
      expect(result).toMatchObject({ status: 'failed', code: 'expired' });
      expect(urls).toEqual([LINK]);
    }
    // A new quote of the same payment is paid.
    const same = await resolve(ocpPayRequest({ quote: { ...quote, payment: seen.seenPaymentId } }), undefined, seen);
    expect(same.result).toMatchObject({ status: 'invoice', offer: { quote: { id: 'plq_2' } } });
    // Another amount says so, whichever payment asks for it.
    const other = ocpPayRequest({ quote: { ...quote, payment: 'plp_other' } });
    expect(await code(other, undefined, { ...seen, seenAmountSats: SATS - 1 })).toBe('amountChanged');
  });

  it('refuses a quote or a requested amount it cannot read', async () => {
    expect(await code(ocpPayRequest({ quote: { expiration: QUOTE_EXPIRATION } }))).toBe('malformedAnswer');
    expect(await code(ocpPayRequest({ quote: { id: QUOTE_ID, expiration: 'soon' } }))).toBe('malformedAnswer');
    expect(await code(ocpPayRequest({ quote: { id: QUOTE_ID } }))).toBe('malformedAnswer');
    const { result } = await resolve(ocpPayRequest({ requestedAmount: { asset: 'CHF', amount: '4.5' } }));
    expect(result.status === 'invoice' && result.offer.fiat).toBeUndefined();
    const noAsset = await resolve(ocpPayRequest({ requestedAmount: { amount: 4.5 } }));
    expect(noAsset.result.status === 'invoice' && noAsset.result.offer.fiat).toBeUndefined();
    const none = await resolve(ocpPayRequest({ requestedAmount: undefined }));
    expect(none.result.status === 'invoice' && none.result.offer.fiat).toBeUndefined();
    const infinite = await resolve(ocpPayRequest({ requestedAmount: { asset: 'CHF', amount: Infinity } }));
    expect(infinite.result.status === 'invoice' && infinite.result.offer.fiat).toBeUndefined();
    const noPayment = await resolve(ocpPayRequest({ quote: { id: QUOTE_ID, expiration: QUOTE_EXPIRATION } }));
    expect(noPayment.result.status === 'invoice' && noPayment.result.offer.quote).toEqual({
      id: QUOTE_ID,
      expiresAt: QUOTE_EXPIRATION,
    });
  });

  it('is a plain LNURL-pay without both a quote and transfer amounts', async () => {
    const { result, urls } = await resolve(ocpPayRequest({ quote: undefined }));
    expect(result).toMatchObject({ status: 'invoice', offer: { kind: 'lnurlPay' } });
    expect(urls[1]).toBe(`${CALLBACK}?amount=${SATS * 1000}`);
    expect(await code(ocpPayRequest({ transferAmounts: undefined }))).toBe('invoice');
  });
});

describe('the invoice of the callback', () => {
  it.each([
    ['another amount', { pr: dfxInvoice({ sats: SATS + 1 }) }],
    ['no amount', { pr: dfxInvoice({ hrp: 'lnbc' }) }],
    ['the description hash of other metadata', { pr: dfxInvoice({ metadata: '[["text/plain","Evil"]]' }) }],
    ['no payment hash', { pr: dfxInvoice({ paymentHash: null }) }],
    ['another network', { pr: dfxInvoice({ hrp: `lntb${SATS * 10}n` }) }],
    ['a Spark address', { pr: 'spark1notaninvoice' }],
    ['no invoice', { pr: 42 }],
    ['nothing', {}],
  ])('is refused with %s', async (_name, answer) => {
    const { result } = await resolve(ocpPayRequest(), answer);
    expect(result).toMatchObject({ status: 'failed', code: 'invoiceMismatch', offer: { kind: 'openCryptoPay' } });
  });

  it('is accepted in upper case with lightning:', async () => {
    const { result } = await resolve(ocpPayRequest(), { pr: `lightning:${dfxInvoice().toUpperCase()}` });
    expect(result).toMatchObject({ status: 'invoice', offer: { invoice: { bolt11: dfxInvoice() } } });
  });

  it('answers expired for an invoice that has run out, and the earlier expiry for the offer', async () => {
    // Made ten minutes before NOW: an expiry of 600 s ends exactly now.
    expect(await code(ocpPayRequest(), { pr: dfxInvoice({ expiry: 600 }) })).toBe('expired');
    const { result } = await resolve(ocpPayRequest(), { pr: dfxInvoice({ expiry: 601 }) });
    const invoiceExpiry = new Date((BOLT11_TIMESTAMP + 601) * 1000).toISOString();
    expect(result).toMatchObject({
      status: 'invoice',
      offer: { expiresAt: invoiceExpiry, invoice: { expiresAt: invoiceExpiry } },
    });
  });

  it('answers refused for an LNURL error and malformedAnswer for no object', async () => {
    expect(await code(ocpPayRequest(), { status: 'ERROR', reason: 'no' })).toBe('refused');
    expect(await code(ocpPayRequest(), { status: 'error', reason: 'no' })).toBe('refused');
    expect(await code(ocpPayRequest(), ['pr'])).toBe('malformedAnswer');
    expect(await code(ocpPayRequest(), null)).toBe('malformedAnswer');
  });
});

describe('a plain LNURL-pay and a Lightning address', () => {
  it('asks for an amount within the range when the pay request has none fixed', async () => {
    const { result, urls } = await resolve(plainPayRequest());
    expect(result).toEqual({
      status: 'amountRequired',
      offer: {
        kind: 'lnurlPay',
        link: LINK,
        host: 'api.dfx.swiss',
        linkId: LINK_ID,
        callback: CALLBACK,
        metadata: METADATA,
        description: 'Coffeeshop - CHF 4.5',
        minSendableMsat: 1000,
        maxSendableMsat: 100_000_000,
      },
    });
    expect(urls).toHaveLength(1);
  });

  it('requests the chosen amount and refuses one outside the range', async () => {
    const { result, urls } = await resolve(plainPayRequest(), undefined, { amountSats: SATS });
    expect(result).toMatchObject({ status: 'invoice', offer: { invoice: { amountSats: SATS } } });
    expect(urls[1]).toBe(`${CALLBACK}?amount=${SATS * 1000}`);
    expect(result.status === 'invoice' && result.offer.expiresAt).toBe(INVOICE_EXPIRES);
    const bounds = plainPayRequest({ minSendable: SATS * 1000, maxSendable: (SATS + 1) * 1000 });
    expect(await code(bounds, undefined, { amountSats: SATS })).toBe('invoice');
    expect(await code(bounds, { pr: dfxInvoice({ sats: SATS + 1 }) }, { amountSats: SATS + 1 })).toBe('invoice');
    expect(await code(bounds, undefined, { amountSats: SATS - 1 })).toBe('amountOutOfRange');
    expect(await code(bounds, undefined, { amountSats: SATS + 2 })).toBe('amountOutOfRange');
    expect(await code(bounds, undefined, { amountSats: SATS + 0.5 })).toBe('amountOutOfRange');
    expect(await code(bounds, undefined, { amountSats: Number.MAX_SAFE_INTEGER })).toBe('amountOutOfRange');
  });

  it('pays a fixed amount without asking, and refuses another chosen amount', async () => {
    const fixed = plainPayRequest({ minSendable: SATS * 1000, maxSendable: SATS * 1000 });
    expect(await code(fixed)).toBe('invoice');
    expect(await code(fixed, undefined, { amountSats: SATS })).toBe('invoice');
    const { result, urls } = await resolve(fixed, undefined, { amountSats: SATS + 1 });
    expect(result).toMatchObject({
      status: 'failed',
      code: 'amountOutOfRange',
      offer: { minSendableMsat: SATS * 1000 },
    });
    expect(urls).toHaveLength(1);
  });

  it('refuses a fixed amount that is no whole number of sats as malformedAnswer, before the callback', async () => {
    for (const msat of [1500, 1, SATS * 1000 + 1]) {
      const fixed = plainPayRequest({ minSendable: msat, maxSendable: msat });
      const { result, urls } = await resolve(fixed, { pr: dfxInvoice({ hrp: 'lnbc15n' }) });
      expect([msat, result]).toEqual([msat, { status: 'failed', code: 'malformedAnswer' }]);
      expect(urls).toHaveLength(1);
    }
    // A range whose bounds are no whole sats still takes a whole chosen amount within them.
    const range = plainPayRequest({ minSendable: 1500, maxSendable: SATS * 1000 + 500 });
    expect(await code(range, undefined, { amountSats: SATS })).toBe('invoice');
  });

  it('keeps the kind and the address of a Lightning address', async () => {
    const url = new URL('https://api.dfx.swiss/.well-known/lnurlp/alice');
    const net = network(plainPayRequest({ callback: 'https://api.dfx.swiss/v1/lnurlp/cb/alice' }));
    const result = await resolveLnurl(net.getJson, {
      target: { kind: 'lightningAddress', url, address: 'alice@api.dfx.swiss' },
      now: NOW,
    });
    expect(result).toMatchObject({
      status: 'amountRequired',
      offer: { kind: 'lightningAddress', address: 'alice@api.dfx.swiss', link: url.toString() },
    });
    // The resolver keeps what the target says; that a Lightning address of a DFX host never reaches it (the DFX API has
    // no such route) is the host list's (test/lnurl/lnurl-hosts.spec.ts).
  });

  it('names the lnurlp id of the callback as the linkId of the offer', async () => {
    const { result } = await resolve(plainPayRequest({ callback: CALLBACK }));
    expect(result).toMatchObject({ status: 'amountRequired', offer: { callback: CALLBACK, linkId: LINK_ID } });
  });
});

describe('the pay request', () => {
  it('refuses LNURL-withdraw, -auth and -channel behind a plain LNURL as notPayRequest', async () => {
    for (const tag of ['withdrawRequest', 'login', 'channelRequest']) {
      const { result, urls } = await resolve({ tag, callback: CALLBACK, k1: '00' });
      expect(result).toEqual({ status: 'failed', code: 'notPayRequest' });
      expect(urls).toHaveLength(1);
    }
    expect(await code(plainPayRequest({ tag: 'payrequest' }))).toBe('malformedAnswer');
    expect(await code(plainPayRequest({ tag: undefined }))).toBe('malformedAnswer');
  });

  it('answers refused for an LNURL error', async () => {
    expect(await code({ status: 'ERROR', reason: 'Payment link not found' })).toBe('refused');
  });

  it('refuses a callback on another origin than the link, or none', async () => {
    for (const callback of [
      'https://evil.example/v1/lnurlp/cb/pl_1',
      'http://api.dfx.swiss/v1/lnurlp/cb/pl_1',
      'https://api.dfx.swiss:8443/v1/lnurlp/cb/pl_1',
      'not a url',
      '',
      undefined,
      42,
    ]) {
      expect(await code(ocpPayRequest({ callback }))).toBe('malformedAnswer');
    }
  });

  it('takes the callback of a link that names the listed host with its trailing dot', async () => {
    const dotted = new URL(LINK.replace('api.dfx.swiss', 'api.dfx.swiss.'));
    const { result, urls } = await resolve(ocpPayRequest(), undefined, { target: { kind: 'lnurlPay', url: dotted } });
    expect(result.status).toBe('invoice');
    expect(urls).toEqual([dotted.toString(), `${CALLBACK}?amount=${SATS * 1000}&quote=${QUOTE_ID}`]);
    // Another host than the link's stays refused, with or without the dot.
    for (const callback of [
      'https://api.dfx.swiss.evil.example/v1/lnurlp/cb/pl_1',
      'https://dfx.swiss./v1/lnurlp/cb/pl_1',
    ]) {
      const refused = await resolve(ocpPayRequest({ callback }), undefined, {
        target: { kind: 'lnurlPay', url: dotted },
      });
      expect([callback, refused.result]).toEqual([callback, { status: 'failed', code: 'malformedAnswer' }]);
    }
  });

  it('refuses a callback on the origin of the link outside the public lnurlp routes, and asks nothing more', async () => {
    for (const callback of [
      'https://api.dfx.swiss/lnurl/cb/alice',
      'https://api.dfx.swiss/v1/auth',
      'https://api.dfx.swiss/v1/user?amount=1',
      'https://api.dfx.swiss/v1/lnurlp/wait/pl_1',
      'https://api.dfx.swiss/v1/lnurlp/cb/pl_1/x',
    ]) {
      const { result, urls } = await resolve(ocpPayRequest({ callback }));
      expect([callback, result]).toEqual([callback, { status: 'failed', code: 'malformedAnswer' }]);
      expect(urls).toHaveLength(1);
    }
  });

  it.each([
    ['the pay request route /v1/lnurlp/<id>', `https://api.dfx.swiss/v1/lnurlp/${LINK_ID}`],
    ['the pay request route /v1/plp', 'https://api.dfx.swiss/v1/plp?id=pl_1'],
    ['the pay request route /v1/paymentLink/payment', 'https://api.dfx.swiss/v1/paymentLink/payment'],
  ])('refuses a callback on %s as malformedAnswer, and asks nothing more', async (_route, callback) => {
    // The DFX API builds a callback only on /v1/lnurlp/cb/<id> (decision of 2026-12-21, docs/spark-scan-to-pay.md).
    for (const answer of [ocpPayRequest({ callback }), plainPayRequest({ callback })]) {
      const { result, urls } = await resolve(answer, undefined, { amountSats: SATS });
      expect([callback, result]).toEqual([callback, { status: 'failed', code: 'malformedAnswer' }]);
      expect(urls).toHaveLength(1);
    }
  });

  it('refuses metadata without exactly one text/plain entry', async () => {
    for (const metadata of [
      'not json',
      '{"text/plain":"x"}',
      '[]',
      '[["text/plain","a"],["text/plain","b"]]',
      '[["text/plain",1]]',
      '[["text/plain"]]',
      '[["text/html","x"]]',
      42,
      undefined,
    ]) {
      expect(await code(plainPayRequest({ metadata }))).toBe('malformedAnswer');
    }
    const mixed = '[["image/png;base64","AA=="],["text/plain","Tip"],["text/identifier","a@b.c"]]';
    const { result } = await resolve(
      plainPayRequest({ metadata: mixed }),
      { pr: dfxInvoice({ metadata: mixed }) },
      { amountSats: SATS },
    );
    expect(result).toMatchObject({ status: 'invoice', offer: { description: 'Tip', metadata: mixed } });
  });

  it('refuses amounts that are no positive whole msat or no range', async () => {
    for (const overrides of [
      { minSendable: 0 },
      { minSendable: -1000 },
      { minSendable: 1000.5 },
      { minSendable: '1000' },
      { maxSendable: 2 ** 53 },
      { minSendable: 2000, maxSendable: 1000 },
    ]) {
      expect(await code(plainPayRequest(overrides))).toBe('malformedAnswer');
    }
  });

  it('names the merchant only with what the pay request gives', async () => {
    const shown = async (overrides: Record<string, unknown>) => {
      const { result } = await resolve(plainPayRequest(overrides));
      return result.status === 'amountRequired' ? result.offer.merchant : 'failed';
    };
    expect(await shown({})).toBeUndefined();
    expect(await shown({ displayName: 'Shop' })).toEqual({ displayName: 'Shop' });
    expect(await shown({ recipient: { name: 'Shop AG' } })).toEqual({ recipientName: 'Shop AG' });
    expect(await shown({ displayName: ' ', recipient: { name: 7 } })).toBeUndefined();
    expect(await shown({ recipient: 'Shop AG' })).toBeUndefined();
  });

  it('refuses an answer that is no object', async () => {
    for (const answer of [null, 'payRequest', ['tag'], 42]) {
      expect(await code(answer)).toBe('malformedAnswer');
    }
  });
});

describe('the failure codes', () => {
  it('are the documented list', () => {
    expect(LNURL_FAILURES).toEqual([
      'hostNotAllowed',
      'notPayRequest',
      'malformedAnswer',
      'refused',
      'nothingToPay',
      'unreachable',
      'noLightning',
      'expired',
      'amountChanged',
      'amountOutOfRange',
      'invoiceMismatch',
    ]);
  });
});

describe('the requests', () => {
  it('maps the client errors of the pay request', async () => {
    expect(await code(failing(new LnurlRequestError('hostNotAllowed')))).toBe('hostNotAllowed');
    expect(await code(failing(new LnurlRequestError('status', 404)))).toBe('nothingToPay');
    expect(await code(failing(new LnurlRequestError('status', 409)))).toBe('nothingToPay');
    expect(await code(failing(new LnurlRequestError('status', 400)))).toBe('refused');
    expect(await code(failing(new LnurlRequestError('status', 429)))).toBe('refused');
    expect(await code(failing(new LnurlRequestError('unreachable')))).toBe('unreachable');
    expect(await code(failing(new LnurlRequestError('unreachable', 503)))).toBe('unreachable');
  });

  it('maps the client errors of the callback; a 404 there is a refusal, not nothing to pay', async () => {
    expect(await code(ocpPayRequest(), failing(new LnurlRequestError('status', 404)))).toBe('refused');
    expect(await code(ocpPayRequest(), failing(new LnurlRequestError('status', 409)))).toBe('refused');
    expect(await code(ocpPayRequest(), failing(new LnurlRequestError('hostNotAllowed')))).toBe('hostNotAllowed');
    expect(await code(ocpPayRequest(), failing(new LnurlRequestError('unreachable')))).toBe('unreachable');
  });

  // Owner decision D3: the DFX API answers a pay request whose quote names no Lightning transfer amount with exactly
  // this 404 (payment-link.service.ts, createPayRequest): the link offers no Lightning, "not supported".
  it("reads exactly the DFX API's 404 'No BTC transfer amount found' of the pay request as noLightning", async () => {
    expect(DFX_NO_LIGHTNING_MESSAGE).toBe('No BTC transfer amount found');
    const noLightning = new LnurlRequestError('status', 404, 'No BTC transfer amount found');
    const { result } = await resolve(failing(noLightning));
    expect(result).toEqual({ status: 'failed', code: 'noLightning' });
    // Any other message, another status or the callback keeps its own code.
    for (const message of ['No BTC transfer amount found.', 'no btc transfer amount found', 'Payment not found', '']) {
      expect(await code(failing(new LnurlRequestError('status', 404, message)))).toBe('nothingToPay');
    }
    expect(await code(failing(new LnurlRequestError('status', 409, DFX_NO_LIGHTNING_MESSAGE)))).toBe('nothingToPay');
    expect(await code(failing(new LnurlRequestError('status', 400, DFX_NO_LIGHTNING_MESSAGE)))).toBe('refused');
    expect(await code(ocpPayRequest(), failing(noLightning))).toBe('refused');
  });

  it('lets an error that is no request error through', async () => {
    await expect(resolve(failing(new TypeError('bug')))).rejects.toThrow('bug');
    await expect(resolve(ocpPayRequest(), failing(new RangeError('bug')))).rejects.toThrow('bug');
  });
});
