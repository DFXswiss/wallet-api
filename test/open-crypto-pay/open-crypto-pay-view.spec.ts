import { WALLET_NETWORKS, WalletNetwork } from '../../src/config/wallet-networks';
import { LNURL_FAILURES } from '../../src/lnurl/lnurl-offer';
import {
  BITCOIN_METHOD_ID,
  LIGHTNING_METHOD_ID,
  OPEN_CRYPTO_PAY_FAILURES,
  OPEN_CRYPTO_PAY_METHODS,
  offerChanged,
  transactionUrl,
} from '../../src/open-crypto-pay/open-crypto-pay';
import { lookupPaymentKey } from '../../src/open-crypto-pay/open-crypto-pay-guard';
import { paymentExpiresAt, paymentState, paymentView } from '../../src/open-crypto-pay/open-crypto-pay-view';
import { toOpenCryptoPayRow } from '../../src/open-crypto-pay/open-crypto-pay.store';
import { CALLBACK, LINK, NOW, QUOTE_EXPIRATION, QUOTE_ID, SATS } from '../lnurl/lnurl.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import {
  LOOKUP,
  PAYMENT,
  PROVIDER_ADDRESS,
  PROVIDER_PAYMENT,
  TXID,
  activation,
  bitcoinRow,
  handover,
  lightningRow,
  offer,
  offeredRow,
  pendingRow,
} from './open-crypto-pay.fixtures';

const END = Date.parse(QUOTE_EXPIRATION);
/** Every network of a hosted environment. */
const allOn = (network: WalletNetwork) => network !== 'BitcoinRegtest';

describe('the ways of paying an OpenCryptoPay link', () => {
  it('are named by method and asset, each with a network and an asset of the wallet', () => {
    expect(OPEN_CRYPTO_PAY_METHODS.map(({ id }) => id)).toEqual([LIGHTNING_METHOD_ID, BITCOIN_METHOD_ID]);
    for (const method of OPEN_CRYPTO_PAY_METHODS) {
      expect(method.id).toBe(`${method.method}:${method.asset}`);
      expect(WALLET_NETWORKS).toContain(method.network);
    }
  });

  it('pay Bitcoin on mainnet in every hosted environment and on regtest on loc, with the ids unchanged', () => {
    const ids = [LIGHTNING_METHOD_ID, BITCOIN_METHOD_ID];
    for (const [environment, network] of [
      ['dev', 'Bitcoin'],
      ['stg', 'Bitcoin'],
      ['prd', 'Bitcoin'],
      ['loc', 'BitcoinRegtest'],
    ] as const) {
      // Every switch on: only the environment keeps regtest away from the hosted ones.
      const networks = networksWith({ Bitcoin: true, BitcoinRegtest: true }, { environment });
      const { methods } = paymentView(offeredRow(), NOW, (id) => networks.isEffective(id));
      expect(methods.map(({ id }) => id)).toEqual(ids);
      expect([environment, methods[1]]).toMatchObject([
        environment,
        { network, assetId: `${network}:BTC`, family: 'bitcoin', available: true },
      ]);
    }
  });

  it('hand a transaction over beside the callback, without its query', () => {
    expect(transactionUrl(`${CALLBACK}?x=1`).toString()).toBe(CALLBACK.replace('/cb/', '/tx/'));
  });
});

describe('the state of an OpenCryptoPay payment', () => {
  it('follows the offer, the choice and the activation', () => {
    for (const [row, status, errorCode] of [
      [pendingRow(), 'resolving', null],
      [pendingRow({ offerStatus: 'failed', offerError: 'alreadyPaid' }), 'failed', 'alreadyPaid'],
      [pendingRow({ offerStatus: 'failed', offerError: 'expired' }), 'expired', 'expired'],
      [offeredRow(), 'offered', null],
      [lightningRow(), 'ready', null],
      [offeredRow({ selectedMethod: BITCOIN_METHOD_ID }), 'selecting', null],
      [bitcoinRow(), 'ready', null],
      [bitcoinRow({ activation: null, activationError: 'amountMismatch' }), 'failed', 'amountMismatch'],
      // Bitcoin was activated, then Lightning chosen: the activation of the other way does not count.
      [lightningRow({ activationMethod: BITCOIN_METHOD_ID, activationError: 'refused' }), 'ready', null],
    ] as const) {
      expect(paymentState(row, NOW)).toEqual({ status, errorCode });
    }
  });

  it('expires with the quote, or with the activation when that ends first', () => {
    expect(paymentState(offeredRow(), END - 1).status).toBe('offered');
    for (const row of [offeredRow(), lightningRow(), bitcoinRow()]) {
      expect(paymentState(row, END)).toEqual({ status: 'expired', errorCode: 'expired' });
    }
    const earlier = bitcoinRow({ activation: activation({ expiresAt: new Date(END - 60_000).toISOString() }) });
    expect(paymentExpiresAt(earlier)).toEqual(new Date(END - 60_000));
    expect(paymentState(earlier, END - 60_000).status).toBe('expired');
    // The activation of a way that is not chosen any more ends nothing.
    const other = lightningRow({ activationMethod: BITCOIN_METHOD_ID, activation: earlier.activation });
    expect(paymentState(other, END - 60_000).status).toBe('ready');
    expect(paymentExpiresAt(pendingRow())).toBeNull();
  });

  it('says why the lookup of a Lightning payment failed, with a code of its own', () => {
    for (const lookupError of LNURL_FAILURES) {
      const { status, errorCode } = paymentState(lightningRow({ lookupError }), NOW);
      expect([lookupError, status]).toEqual([lookupError, lookupError === 'expired' ? 'expired' : 'failed']);
      expect(OPEN_CRYPTO_PAY_FAILURES).toContain(errorCode);
    }
    for (const [lookupError, errorCode] of [
      ['amountChanged', 'amountChanged'],
      ['noLightning', 'noMethod'],
      ['invoiceMismatch', 'malformedAnswer'],
    ] as const) {
      expect(paymentState(lightningRow({ lookupError }), NOW)).toEqual({ status: 'failed', errorCode });
    }
    // The failure of a lookup that is not chosen any more ends nothing.
    expect(paymentState(bitcoinRow({ lookupError: 'refused' }), NOW).status).toBe('ready');
  });

  it('follows the Bitcoin transaction once it is submitted, also after the quote ran out', () => {
    for (const [state, status, errorCode] of [
      [handover(), 'submitted', null],
      [handover({ sent: true }), 'submitted', null],
      [handover({ status: 'broadcast', sent: true }), 'accepted', null],
      [handover({ status: 'confirmed', sent: true }), 'confirmed', null],
      [handover({ status: 'replaced', sent: true }), 'recovered', null],
      [handover({ status: 'rejected', sent: true }), 'rejected', 'refused'],
      [handover({ status: 'rejected' }), 'rejected', 'expired'],
    ] as const) {
      expect(paymentState(bitcoinRow({ handover: state }), END + 1)).toEqual({ status, errorCode });
    }
  });

  it('follows the Spark send of a Lightning payment once the device signed it', () => {
    for (const [sendStatus, status] of [
      ['requested', 'ready'],
      ['prepared', 'ready'],
      ['failed', 'ready'],
      ['signed', 'submitted'],
      ['publishing', 'submitted'],
      ['unknown', 'submitted'],
      ['completed', 'confirmed'],
    ]) {
      expect([sendStatus, paymentState(lightningRow({ sendStatus }), NOW).status]).toEqual([sendStatus, status]);
    }
    expect(paymentState(lightningRow({ sendStatus: 'unknown' }), END + 1).status).toBe('submitted');
  });

  it('follows the Spark send of an earlier choice also after Bitcoin was chosen, refused or taken back', () => {
    const chosen = [
      bitcoinRow({ lookupId: LOOKUP }),
      bitcoinRow({ lookupId: LOOKUP, handover: handover({ status: 'rejected' }) }),
      bitcoinRow({ lookupId: LOOKUP, handover: handover({ status: 'replaced', sent: true }) }),
      offeredRow({ lookupId: LOOKUP, selectedMethod: BITCOIN_METHOD_ID }),
    ];
    for (const row of chosen) {
      for (const [sendStatus, status] of [
        ['signed', 'submitted'],
        ['publishing', 'submitted'],
        ['unknown', 'submitted'],
        ['completed', 'confirmed'],
      ]) {
        const view = paymentView({ ...row, sendStatus }, END + 1, allOn);
        expect(view).toMatchObject({ status, lightning: { lookupId: LOOKUP } });
      }
    }
    // A send of a renewed lookup: the answer names that one, but only while the send stands.
    const renewed = lightningRow({ sendLookupId: 'renewed' });
    for (const [sendStatus, lookupId] of [
      ['signed', 'renewed'],
      ['completed', 'renewed'],
      ['prepared', LOOKUP],
      ['failed', LOOKUP],
    ]) {
      const { lightning } = paymentView({ ...renewed, sendStatus }, NOW, allOn);
      expect([sendStatus, lightning]).toEqual([sendStatus, { lookupId }]);
    }
    // A send that is not signed, or came back, leaves the state to the chosen way.
    for (const sendStatus of [null, 'prepared', 'failed']) {
      const views = chosen.map((row) => paymentView({ ...row, sendStatus }, NOW, allOn));
      expect(views.map(({ status }) => status)).toEqual(['ready', 'rejected', 'recovered', 'selecting']);
      expect(views.map(({ lightning }) => lightning)).toEqual([null, null, null, null]);
    }
    // Neither does the failure of the lookup that is not chosen any more.
    expect(paymentState(bitcoinRow({ lookupId: LOOKUP, lookupError: 'refused' }), NOW).status).toBe('ready');
  });
});

describe('the answer of an OpenCryptoPay payment', () => {
  it('names the merchant, the amount, the quote and the ways of paying', () => {
    expect(paymentView(offeredRow(), NOW, allOn)).toEqual({
      id: PAYMENT,
      status: 'offered',
      errorCode: null,
      link: LINK,
      merchant: { displayName: 'Coffeeshop', recipientName: 'Coffeeshop GmbH' },
      description: 'Coffeeshop - CHF 4.5',
      requested: { currency: 'CHF', amount: '4.5' },
      quote: { id: QUOTE_ID, expiresAt: QUOTE_EXPIRATION },
      methods: [
        {
          id: 'Lightning:BTC',
          family: 'spark',
          network: 'Lightning',
          assetId: 'Spark:BTC',
          symbol: 'BTC',
          decimals: 8,
          amount: String(SATS),
          available: true,
          reason: null,
        },
        {
          id: 'Bitcoin:BTC',
          family: 'bitcoin',
          network: 'Bitcoin',
          assetId: 'Bitcoin:BTC',
          symbol: 'BTC',
          decimals: 8,
          amount: String(SATS),
          available: true,
          reason: null,
        },
      ],
      selectedMethodId: null,
      amountChanged: false,
      lightning: null,
      bitcoin: null,
      createdAt: new Date(NOW - 5_000).toISOString(),
      updatedAt: new Date(NOW - 1_000).toISOString(),
    });
    expect(paymentView(pendingRow(), NOW, allOn)).toMatchObject({
      status: 'resolving',
      merchant: null,
      description: null,
      requested: null,
      quote: null,
      methods: [],
    });
    const unnamed = offeredRow({ offer: offer({ displayName: null, recipientName: null }) });
    expect(paymentView(unnamed, NOW, allOn).merchant).toBeNull();
  });

  it('says why a way of paying cannot be chosen, and leaves out one the wallet does not serve', () => {
    const methods = [
      { id: LIGHTNING_METHOD_ID, amount: '1', minFeeRate: 0, available: true },
      { id: BITCOIN_METHOD_ID, amount: '1', minFeeRate: 0, available: false },
      { id: 'Polygon:ZCHF', amount: '1', minFeeRate: 0, available: true },
    ];
    const view = paymentView(
      offeredRow({ offer: offer({ methods }) }),
      NOW,
      (network) => allOn(network) && network !== 'Lightning',
    );
    expect(view.methods.map(({ id, available, reason }) => [id, available, reason])).toEqual([
      [LIGHTNING_METHOD_ID, false, 'networkOff'],
      [BITCOIN_METHOD_ID, false, 'providerUnavailable'],
    ]);
  });

  it('answers the lookup of a Lightning payment and the address of a Bitcoin one', () => {
    expect(paymentView(lightningRow(), NOW, allOn)).toMatchObject({ lightning: { lookupId: LOOKUP }, bitcoin: null });
    const bitcoin = {
      address: PROVIDER_ADDRESS,
      amountSats: SATS,
      minFeeRateSatPerVb: 2,
      txid: null,
      outcomeUnknown: false,
      recoverableAt: null,
    };
    expect(paymentView(bitcoinRow(), NOW, allOn)).toMatchObject({ lightning: null, bitcoin });
    const recoverableAt = new Date(NOW + 3_600_000);
    const lost = bitcoinRow({ handover: handover({ sent: true, recoverableAt }) });
    expect(paymentView(lost, NOW, allOn).bitcoin).toEqual({
      ...bitcoin,
      txid: TXID,
      outcomeUnknown: true,
      recoverableAt: recoverableAt.toISOString(),
    });
    // Not handed over yet: the provider certainly does not have it.
    expect(paymentView(bitcoinRow({ handover: handover() }), NOW, allOn).bitcoin?.outcomeUnknown).toBe(false);
  });

  it('says after a renewal whether the link asks for something else than the user saw', () => {
    const { requested } = offer();
    const method = { id: LIGHTNING_METHOD_ID, amount: String(SATS) };
    expect(offerChanged(null, offer())).toBe(false);
    expect(offerChanged({ requested, method }, null)).toBe(false);
    expect(offerChanged({ requested, method: null }, offer())).toBe(false);
    expect(offerChanged({ requested, method }, offer())).toBe(false);
    expect(offerChanged({ requested, method: { ...method, amount: '1' } }, offer())).toBe(true);
    expect(offerChanged({ requested, method }, offer({ methods: [] }))).toBe(true);
    expect(offerChanged({ requested: { currency: 'CHF', amount: '5' }, method: null }, offer())).toBe(true);
    expect(offerChanged({ requested: { currency: 'EUR', amount: '4.5' }, method: null }, offer())).toBe(true);
    const renewed = offeredRow({ seen: { requested: null, method: null } });
    expect(paymentView(renewed, NOW, allOn).amountChanged).toBe(true);
  });
});

describe('the stored row of an OpenCryptoPay payment', () => {
  it('carries the hand-over and the send only when there are any', () => {
    expect(toOpenCryptoPayRow({ id: PAYMENT, handoverStatus: null, handoverSent: false })).toEqual({
      id: PAYMENT,
      handover: null,
      sendStatus: null,
      sendLookupId: null,
    });
    expect(
      toOpenCryptoPayRow({ id: PAYMENT, handoverStatus: 'queued', handoverTxid: TXID, handoverSent: true }),
    ).toMatchObject({ handover: { status: 'queued', txid: TXID, sent: true, recoverableAt: null } });
  });
});

describe('the key against paying twice of a Spark send', () => {
  it('is the link with the payment of the quote, or the quote when it names none; none for any other lookup', () => {
    const quote = { id: QUOTE_ID, paymentId: PROVIDER_PAYMENT };
    expect(lookupPaymentKey({ kind: 'openCryptoPay', link: LINK, quote })).toEqual({
      link: LINK,
      paymentId: PROVIDER_PAYMENT,
    });
    expect(lookupPaymentKey({ kind: 'openCryptoPay', link: LINK, quote: { id: QUOTE_ID } })).toEqual({
      link: LINK,
      paymentId: QUOTE_ID,
    });
    expect(lookupPaymentKey({ kind: 'lnurlPay', link: LINK, quote })).toBeNull();
    expect(lookupPaymentKey({ kind: 'openCryptoPay', link: LINK })).toBeNull();
  });
});
