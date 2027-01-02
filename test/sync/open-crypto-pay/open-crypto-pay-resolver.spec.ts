import { REGTEST_PARAMS } from '../../../src/bitcoin/bitcoin-network';
import { MAX_FEE_RATE_SAT_PER_VB } from '../../../src/bitcoin/fee-estimates';
import { LnurlHostList } from '../../../src/config/lnurl-hosts';
import {
  BITCOIN_METHOD_ID,
  LIGHTNING_METHOD_ID,
  openCryptoPayMethod,
} from '../../../src/open-crypto-pay/open-crypto-pay';
import { LnurlClient, LnurlRequestError } from '../../../src/sync/lnurl/lnurl-client';
import { DFX_NO_LIGHTNING_MESSAGE } from '../../../src/sync/lnurl/lnurl-resolver';
import {
  DFX_QUOTE_EXPIRED_MESSAGE,
  activate,
  baseUnits,
  handOver,
  resolveOffer,
} from '../../../src/sync/open-crypto-pay/open-crypto-pay-resolver';
import { p2wpkh } from '../../bitcoin-fixtures';
import {
  CALLBACK,
  LINK,
  LINK_ID,
  NOW,
  QUOTE_EXPIRATION,
  QUOTE_ID,
  ocpPayRequest,
  plainPayRequest,
} from '../../lnurl/lnurl.fixtures';
import { PROVIDER_ADDRESS, TXID, activation, offer } from '../../open-crypto-pay/open-crypto-pay.fixtures';

const BITCOIN = openCryptoPayMethod(BITCOIN_METHOD_ID, 'Bitcoin');
const link = new URL(LINK);
const answering = (answer: unknown) => async () => answer;
const refusing = (status: number, message?: string) => async () => {
  throw new LnurlRequestError('status', status, message);
};
const resolve = (overrides: Record<string, unknown> = {}, now = NOW) =>
  resolveOffer(answering(ocpPayRequest(overrides)), link, now);

describe('an amount of the provider in base units', () => {
  it('is read exactly, and nothing else is an amount', () => {
    for (const [amount, units] of [
      ['0.00005742', '5742'],
      ['1', '100000000'],
      ['1.500000000000', '150000000'],
      ['0.00000001', '1'],
      ['21000000', '2100000000000000'],
      ['0', undefined],
      ['0.000000001', undefined],
      ['-1', undefined],
      ['1e-8', undefined],
      ['', undefined],
      [0.5, undefined],
      [undefined, undefined],
    ] as const) {
      expect([amount, baseUnits(amount, 8)]).toEqual([amount, units]);
    }
  });
});

describe('reading an OpenCryptoPay link', () => {
  it('keeps the merchant, the amount, the quote and the ways of paying the wallet serves', async () => {
    expect(await resolve()).toEqual({ ok: offer() });
    const getJson = jest.fn(async (_url: URL) => ocpPayRequest());
    await resolveOffer(getJson, link, NOW);
    expect(getJson.mock.calls.map(([url]) => url.toString())).toEqual([LINK]);
  });

  it('keeps a way the provider cannot take now, and reads a quote without a payment or an unnamed merchant', async () => {
    const bitcoin = { method: 'Bitcoin', assets: [{ asset: 'BTC', amount: '0.0001' }], available: false };
    expect(
      await resolve({
        transferAmounts: [bitcoin],
        quote: { id: QUOTE_ID, expiration: QUOTE_EXPIRATION },
        displayName: undefined,
        recipient: undefined,
        requestedAmount: undefined,
        metadata: 'no json',
      }),
    ).toEqual({
      ok: offer({
        paymentId: QUOTE_ID,
        displayName: null,
        recipientName: null,
        requested: null,
        description: null,
        methods: [{ id: BITCOIN_METHOD_ID, amount: '10000', minFeeRate: 0, available: false }],
      }),
    });
  });

  // A lookup takes an invoice only of the payment the user saw, so without one it would always end `expired`.
  it('does not offer Lightning for a quote that names no payment, but Bitcoin', async () => {
    const result = (await resolve({ quote: { id: QUOTE_ID, expiration: QUOTE_EXPIRATION } })) as {
      ok: ReturnType<typeof offer>;
    };
    expect(result.ok.paymentId).toBe(QUOTE_ID);
    expect(result.ok.methods.map(({ id, available }) => [id, available])).toEqual([
      [LIGHTNING_METHOD_ID, false],
      [BITCOIN_METHOD_ID, true],
    ]);
  });

  it('does not offer a way whose lowest fee rate the wallet never pays', async () => {
    const read = async (minFee: unknown) => {
      const way = { method: 'Bitcoin', assets: [{ asset: 'BTC', amount: '0.0001' }], available: true, minFee };
      const result = await resolve({ transferAmounts: [way] });
      return 'ok' in Object(result) ? (result as { ok: ReturnType<typeof offer> }).ok.methods[0] : result;
    };
    const max = MAX_FEE_RATE_SAT_PER_VB;
    expect(await read(max)).toMatchObject({ minFeeRate: max, available: true });
    for (const minFee of [max + 1, JSON.parse('1e999')]) {
      expect(await read(minFee)).toMatchObject({ minFeeRate: 0, available: false });
    }
    expect(await read(-1)).toMatchObject({ minFeeRate: 0, available: true });
  });

  it('says why a link cannot be paid', async () => {
    const polygon = { method: 'Polygon', assets: [{ asset: 'ZCHF', amount: '4.50' }], available: true };
    for (const [answer, failed] of [
      [resolve({ transferAmounts: [polygon] }), 'noMethod'],
      [resolve({ transferAmounts: [] }), 'noMethod'],
      [resolve({}, Date.parse(QUOTE_EXPIRATION)), 'expired'],
      [resolve({ quote: undefined }), 'malformedAnswer'],
      [resolve({ quote: { id: QUOTE_ID, expiration: 'soon' } }), 'malformedAnswer'],
      [resolve({ tag: 'withdrawRequest' }), 'malformedAnswer'],
      [resolve({ callback: undefined }), 'malformedAnswer'],
      [resolve({ callback: 'no url' }), 'malformedAnswer'],
      // A callback on another host, or on another route of the same host, is never asked.
      [resolve({ callback: CALLBACK.replace('api.dfx.swiss', 'evil.example') }), 'malformedAnswer'],
      [resolve({ callback: 'https://api.dfx.swiss/v1/auth' }), 'malformedAnswer'],
      [resolveOffer(answering(plainPayRequest()), link, NOW), 'malformedAnswer'],
      [resolveOffer(answering(null), link, NOW), 'malformedAnswer'],
      [resolveOffer(refusing(404, DFX_NO_LIGHTNING_MESSAGE), link, NOW), 'noMethod'],
      [resolveOffer(refusing(404), link, NOW), 'nothingToPay'],
      [resolveOffer(refusing(409), link, NOW), 'alreadyPaid'],
      [resolveOffer(refusing(400), link, NOW), 'refused'],
      [resolveOffer(refusing(400, DFX_QUOTE_EXPIRED_MESSAGE), link, NOW), 'expired'],
    ] as const) {
      expect(await answer).toEqual({ failed });
    }
    for (const error of [new LnurlRequestError('unreachable'), new LnurlRequestError('hostNotAllowed')]) {
      expect(await resolveOffer(async () => Promise.reject(error), link, NOW)).toEqual({ failed: 'unreachable' });
    }
    expect(await resolveOffer(refusing(429), link, NOW)).toBe('retry');
    await expect(resolveOffer(async () => Promise.reject(new Error('bug')), link, NOW)).rejects.toThrow('bug');
  });
});

describe('activating Bitcoin for an OpenCryptoPay payment', () => {
  const answer = (overrides: Record<string, unknown> = {}) => ({
    expiryDate: QUOTE_EXPIRATION,
    blockchain: 'Bitcoin',
    uri: `bitcoin:${PROVIDER_ADDRESS}?amount=0.00005742`,
    hint: 'text',
    ...overrides,
  });
  const read = (overrides: Record<string, unknown> = {}, now = NOW) =>
    activate(answering(answer(overrides)), offer(), BITCOIN, now);

  it('asks the callback for the quote, the method and the asset, and for nothing of the payer', async () => {
    const getJson = jest.fn(async (_url: URL) => answer());
    expect(await activate(getJson, offer(), BITCOIN, NOW)).toEqual({ ok: activation() });
    expect(getJson.mock.calls.map(([url]) => url.toString())).toEqual([
      `${CALLBACK}?quote=${QUOTE_ID}&method=Bitcoin&asset=BTC`,
    ]);
  });

  it('refuses any amount but the one the user was offered', async () => {
    for (const amount of ['0.00005743', '0.00005741', '5742', '1']) {
      const uri = `bitcoin:${PROVIDER_ADDRESS}?amount=${amount}`;
      expect([amount, await read({ uri })]).toEqual([amount, { failed: 'amountMismatch' }]);
    }
    expect(await read({ uri: `bitcoin:${PROVIDER_ADDRESS}` })).toEqual({ failed: 'amountMismatch' });
  });

  it('refuses an address that is none of Bitcoin mainnet, and an answer it cannot read', async () => {
    const regtest = p2wpkh(4, REGTEST_PARAMS);
    for (const overrides of [
      { uri: `bitcoin:${regtest}?amount=0.00005742` },
      { uri: 'bitcoin:nonsense?amount=0.00005742' },
      { uri: 'bitcoin:?amount=0.00005742' },
      { uri: `bitcoin:${PROVIDER_ADDRESS}?amount=0.00005742&req-x=1` },
      { uri: PROVIDER_ADDRESS },
      { uri: undefined },
      { blockchain: 'Polygon' },
      { expiryDate: undefined },
    ]) {
      expect([overrides, await read(overrides)]).toEqual([overrides, { failed: 'malformedAnswer' }]);
    }
    expect(await activate(answering([]), offer(), BITCOIN, NOW)).toEqual({ failed: 'malformedAnswer' });
  });

  it('takes only a regtest address where BitcoinRegtest pays, and asks for the same method', async () => {
    const regtest = openCryptoPayMethod(BITCOIN_METHOD_ID, 'BitcoinRegtest');
    const address = p2wpkh(4, REGTEST_PARAMS);
    const getJson = jest.fn(async (_url: URL) => answer({ uri: `bitcoin:${address}?amount=0.00005742` }));
    expect(await activate(getJson, offer(), regtest, NOW)).toEqual({ ok: activation({ address }) });
    expect(getJson.mock.calls.map(([url]) => url.toString())).toEqual([
      `${CALLBACK}?quote=${QUOTE_ID}&method=Bitcoin&asset=BTC`,
    ]);
    expect(await activate(answering(answer()), offer(), regtest, NOW)).toEqual({ failed: 'malformedAnswer' });
  });

  it('refuses a quote that ran out and says why the provider refuses', async () => {
    expect(await read({}, Date.parse(QUOTE_EXPIRATION))).toEqual({ failed: 'expired' });
    for (const [getJson, result] of [
      [refusing(400, DFX_QUOTE_EXPIRED_MESSAGE), { failed: 'expired' }],
      [refusing(409), { failed: 'alreadyPaid' }],
      [refusing(400), { failed: 'refused' }],
      [refusing(404), { failed: 'refused' }],
      [refusing(429), 'retry'],
      [async () => Promise.reject(new LnurlRequestError('unreachable', 500)), { failed: 'unreachable' }],
    ] as const) {
      expect(await activate(getJson, offer(), BITCOIN, NOW)).toEqual(result);
    }
    expect(await activate(answering(answer()), offer({ methods: [] }), BITCOIN, NOW)).toEqual({ failed: 'noMethod' });
  });
});

describe('handing a transaction to the provider', () => {
  const transaction = { txid: TXID, rawHex: '02ab' };
  const hand = (send: (url: URL) => Promise<unknown>, first = true) =>
    handOver(send, offer(), BITCOIN, transaction, first);

  it('sends the hex with the quote and the method, and is accepted when the provider names the transaction', async () => {
    const send = jest.fn(async (_url: URL) => ({ txId: TXID.toUpperCase() }));
    expect(await hand(send)).toEqual({ kind: 'accepted' });
    expect(send.mock.calls.map(([url]) => url.toString())).toEqual([
      `https://api.dfx.swiss/v1/lnurlp/tx/${LINK_ID}?quote=${QUOTE_ID}&method=Bitcoin&hex=02ab`,
    ]);
  });

  it('knows nothing from an answer that names no or another transaction', async () => {
    for (const answer of [{}, { txId: '' }, { txId: 'b'.repeat(64) }, null, 'ok']) {
      expect((await hand(answering(answer))).kind).toBe('unknown');
    }
  });

  it('takes only a refusal from before the broadcast as proof, and only on the first hand-over', async () => {
    for (const message of [
      'Invalid transaction hex',
      'Method Bitcoin is not offered',
      `Method Bitcoin is not offered by quote ${QUOTE_ID}`,
      // After the claim, but before the provider sends it.
      'Failed to handle hex payment plp_1: Fee 1.5 lower than min fee 2',
    ]) {
      expect(await hand(refusing(400, message))).toEqual({ kind: 'rejected', error: message });
      expect((await hand(refusing(400, message), false)).kind).toBe('unknown');
      // Another status with the same text is not the provider's check.
      expect((await hand(refusing(409, message))).kind).toBe('unknown');
    }
  });

  // The transaction may be out in each of these: the coins stay reserved.
  it('knows nothing when the answer never comes, or when the refusal does not prove it', async () => {
    for (const send of [
      async () => Promise.reject(new LnurlRequestError('unreachable')),
      async () => Promise.reject(new LnurlRequestError('unreachable', 500)),
      refusing(400),
      // The quote was claimed: the node may have the transaction, whatever the reason says.
      refusing(400, 'Failed to handle hex payment plp_1: timeout'),
      refusing(400, 'Failed to handle hex payment plp_1: Invalid transaction hex'),
      // Reasons of the mempool check, which the broadcast itself can fail with too.
      refusing(400, 'Failed to handle hex payment plp_1: txn-already-in-mempool'),
      refusing(400, 'Failed to handle hex payment plp_1: min relay fee not met, 100 < 141'),
      refusing(400, 'Failed to handle hex payment plp_1: missing-inputs'),
      refusing(400, 'Failed to handle hex payment plp_1: Fee 1.5 lower than min fee 2, then sent'),
      // An answer this service does not know.
      refusing(400, 'Transaction could not be processed'),
      refusing(400, 'Invalid transaction hex: already sent'),
      refusing(400, DFX_QUOTE_EXPIRED_MESSAGE),
      // Also the answer to a repeated delivery of a request whose first one was broadcast.
      refusing(404, `No actual quote with ID ${QUOTE_ID} found`),
      refusing(404, `Pending payment not found by id ${LINK_ID}`),
      refusing(404, 'Not found'),
      refusing(409, 'Conflict'),
      // The limit may have met the repeat of a request that was delivered before.
      refusing(429),
      refusing(429, 'Invalid transaction hex'),
    ]) {
      expect((await hand(send)).kind).toBe('unknown');
      expect((await hand(send, false)).kind).toBe('unknown');
    }
  });

  it('was not sent only when no connection was made or the host is not listed', async () => {
    for (const send of [
      async () => Promise.reject(new LnurlRequestError('unreachable', undefined, undefined, true)),
      async () => Promise.reject(new LnurlRequestError('hostNotAllowed')),
    ]) {
      expect((await hand(send)).kind).toBe('notSent');
      expect((await hand(send, false)).kind).toBe('notSent');
    }
    await expect(hand(async () => Promise.reject(new Error('bug')))).rejects.toThrow('bug');
  });

  // Every way a request can end, through the client that sends it.
  it('takes every end of a request that may have reached the provider as unknown', async () => {
    const failed = (cause?: unknown) => () =>
      Promise.reject(Object.assign(new TypeError('fetch failed'), cause === undefined ? {} : { cause }));
    const answered = (body: string, status: number) => async () => new Response(body, { status });
    const accepted = JSON.stringify({ txId: TXID });
    for (const [name, fetch, kind] of [
      ['accepted', answered(accepted, 200), 'accepted'],
      ['refused by the network', failed({ code: 'ECONNREFUSED' }), 'notSent'],
      ['no such host', failed({ code: 'ENOTFOUND' }), 'notSent'],
      ['reset', failed({ code: 'ECONNRESET' }), 'unknown'],
      ['broken pipe', failed({ code: 'EPIPE' }), 'unknown'],
      ['closed by the other side', failed({ code: 'UND_ERR_SOCKET' }), 'unknown'],
      ['no headers in time', failed({ code: 'UND_ERR_HEADERS_TIMEOUT' }), 'unknown'],
      ['redirect', failed(new Error('unexpected redirect')), 'unknown'],
      ['no cause', failed(), 'unknown'],
      ['our timeout', () => Promise.reject(new DOMException('timed out', 'TimeoutError')), 'unknown'],
      ['redirect answer', answered('', 302), 'unknown'],
      ['other 2xx', answered(accepted, 202), 'unknown'],
      ['408', answered('{}', 408), 'unknown'],
      ['429', answered('{}', 429), 'unknown'],
      ['500', answered('{"message":"Invalid transaction hex"}', 500), 'unknown'],
      ['502', answered('<html>', 502), 'unknown'],
      ['504', answered('', 504), 'unknown'],
      ['no JSON', answered('<html>', 200), 'unknown'],
      ['cut off', answered(accepted.slice(0, -5), 200), 'unknown'],
      ['empty', answered('', 200), 'unknown'],
      ['400 without a text', answered('<html>', 400), 'unknown'],
    ] as const) {
      const client = new LnurlClient(LnurlHostList.forEnvironment('prd', undefined), fetch);
      expect([name, (await hand((url) => client.handOver(url))).kind]).toEqual([name, kind]);
    }
  });

  it('never names the transaction in an error', async () => {
    const outcome = await hand(async () => Promise.reject(new LnurlRequestError('unreachable')));
    expect(JSON.stringify(outcome)).not.toContain(transaction.rawHex);
  });
});
