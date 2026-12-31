import { walletError } from '../../src/common/wallet-error';
import type { WalletNetworks } from '../../src/config/wallet-networks';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { LNURL_LOOKUP_LIMITS } from '../../src/lnurl/lnurl-lookup.service';
import { BITCOIN_METHOD_ID, HANDOVER_MARGIN_MS, LIGHTNING_METHOD_ID } from '../../src/open-crypto-pay/open-crypto-pay';
import { OPEN_CRYPTO_PAY_LIMITS, OpenCryptoPayService } from '../../src/open-crypto-pay/open-crypto-pay.service';
import type { OpenCryptoPayRow, OpenCryptoPayStore } from '../../src/open-crypto-pay/open-crypto-pay.store';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { LINK, NOW, QUOTE_EXPIRATION, SATS, encodeLnurl } from '../lnurl/lnurl.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import {
  LOOKUP,
  PAYMENT,
  PROVIDER_ADDRESS,
  PROVIDER_PAYMENT,
  activation,
  bitcoinRow,
  handover,
  lightningRow,
  offer,
  offeredRow,
  pendingRow,
} from './open-crypto-pay.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
const PREPARE = '00000000-0000-4000-8000-0000000000e2';
const KEY = { link: LINK, paymentId: PROVIDER_PAYMENT };
const END = Date.parse(QUOTE_EXPIRATION);
/** From then on nothing is handed over. */
const LAST = END - HANDOVER_MARGIN_MS;

/** The service over fakes; `rows` are what the reads of the payment answer, the last one from then on. */
function setup(
  rows: (OpenCryptoPayRow | undefined)[],
  options: {
    networks?: WalletNetworks;
    now?: () => number;
    created?: string | undefined;
    selected?: boolean;
    lookup?: boolean;
  } = {},
) {
  let reads = 0;
  const store = {
    payment: jest.fn(async () => rows[Math.min(reads++, rows.length - 1)]),
    create: jest.fn(async () => ('created' in options ? options.created : PAYMENT)),
    select: jest.fn(async () => options.selected ?? true),
  };
  const lookups = { create: jest.fn(async () => (options.lookup === false ? undefined : { id: LOOKUP })) };
  const bitcoin = {
    prepare: jest.fn(async () => ({ prepareId: PREPARE })),
    prepareRecovery: jest.fn(async () => ({ prepareId: PREPARE })),
    submit: jest.fn(async () => ({ httpStatus: 202, body: { prepareId: PREPARE, status: 'queued' } })),
    refuseQuoteEnded: jest.fn(async (): Promise<void> => {
      throw walletError(410, 'OpenCryptoPayExpired');
    }),
  };
  const sleep = jest.fn(async () => undefined);
  const service = new OpenCryptoPayService(
    store as unknown as OpenCryptoPayStore,
    lookups as never,
    bitcoin as never,
    LnurlHostList.forEnvironment('prd', undefined),
    options.networks ?? networksWith({}, { environment: 'prd' }),
    options.now ?? (() => NOW),
    sleep,
  );
  return { service, store, lookups, bitcoin, sleep };
}

describe('opening an OpenCryptoPay payment', () => {
  it('stores the link in every form a scan can bring and answers it resolving', async () => {
    for (const input of [LINK, encodeLnurl(LINK), `https://app.dfx.swiss/pl?lightning=${encodeLnurl(LINK)}`]) {
      const { service, store } = setup([pendingRow()]);
      expect(await service.create(ACCOUNT, input)).toMatchObject({ id: PAYMENT, status: 'resolving', link: LINK });
      expect(store.create).toHaveBeenCalledWith(ACCOUNT, LINK, null, OPEN_CRYPTO_PAY_LIMITS.maxPending);
      expect(store.payment).toHaveBeenCalledWith(ACCOUNT, PAYMENT);
    }
  });

  it('refuses what is no OpenCryptoPay link of a listed DFX host before anything is written', async () => {
    const { service, store } = setup([pendingRow()]);
    for (const [input, code] of [
      ['nonsense', 'DestinationUnrecognized'],
      // A Lightning deposit of DFX, a third-party server and a Lightning address: they stay under the lookup lnurl.
      ['https://api.dfx.swiss/v1/lnurlp/deposit1', 'DestinationUnsupported'],
      [encodeLnurl('https://pay.example.com/v1/lnurlp/pl_1'), 'DestinationUnsupported'],
      ['alice@lightning.example', 'DestinationUnsupported'],
    ]) {
      expect([input, await walletCodeAsync(() => service.create(ACCOUNT, input))]).toEqual([
        input,
        { status: 400, code },
      ]);
    }
    expect(store.create).not.toHaveBeenCalled();
  });

  it('answers 429 while the account has its maximum of links not read yet', async () => {
    const { service } = setup([pendingRow()], { created: undefined });
    expect(await walletCodeAsync(() => service.create(ACCOUNT, LINK))).toEqual({
      status: 429,
      code: 'OpenCryptoPayRateLimited',
    });
  });
});

describe('reading an OpenCryptoPay payment', () => {
  it('answers 404 for a payment the account does not have, on every route', async () => {
    const { service, bitcoin } = setup([undefined]);
    const submit = { prepareId: PREPARE, transactionHex: '00' };
    for (const call of [
      () => service.payment(ACCOUNT, PAYMENT),
      () => service.renew(ACCOUNT, PAYMENT),
      () => service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID),
      () => service.prepare(ACCOUNT, PAYMENT, { addresses: [], changeAddress: '' }),
      () => service.submit(ACCOUNT, PAYMENT, submit),
      () => service.prepareRecovery(ACCOUNT, PAYMENT, { changeAddress: '' }),
      () => service.submitRecovery(ACCOUNT, PAYMENT, submit),
    ]) {
      expect(await walletCodeAsync(call)).toEqual({ status: 404, code: 'OpenCryptoPayNotFound' });
    }
    for (const call of Object.values(bitcoin)) {
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('waits on the database until the sync service answered, and no longer than asked', async () => {
    const answered = setup([pendingRow(), pendingRow(), offeredRow()]);
    expect(await answered.service.payment(ACCOUNT, PAYMENT, 20)).toMatchObject({ status: 'offered' });
    expect(answered.sleep.mock.calls).toEqual([
      [OPEN_CRYPTO_PAY_LIMITS.pollIntervalMs],
      [OPEN_CRYPTO_PAY_LIMITS.pollIntervalMs],
    ]);

    const atOnce = setup([pendingRow()]);
    expect(await atOnce.service.payment(ACCOUNT, PAYMENT)).toMatchObject({ status: 'resolving' });
    expect(atOnce.sleep).not.toHaveBeenCalled();

    // The answer never comes: the wait ends at its limit, also when more was asked.
    let clock = NOW;
    const never = setup([bitcoinRow({ handover: handover({ sent: true }) })], { now: () => clock });
    never.sleep.mockImplementation(async () => {
      clock += 1000;
    });
    expect(await never.service.payment(ACCOUNT, PAYMENT, 60)).toMatchObject({
      status: 'submitted',
      bitcoin: { outcomeUnknown: true },
    });
    expect(never.sleep).toHaveBeenCalledTimes(OPEN_CRYPTO_PAY_LIMITS.maxWaitSeconds);
  });

  it('stops waiting once the client has gone, and waits for nothing the user has to do', async () => {
    const signal = { aborted: false };
    const gone = setup([pendingRow()]);
    gone.sleep.mockImplementation(async () => {
      signal.aborted = true;
    });
    expect(await gone.service.payment(ACCOUNT, PAYMENT, 20, signal)).toMatchObject({ status: 'resolving' });
    expect(gone.sleep).toHaveBeenCalledTimes(1);
    for (const row of [offeredRow(), bitcoinRow(), lightningRow()]) {
      const { service, sleep } = setup([row]);
      await service.payment(ACCOUNT, PAYMENT, 20);
      expect(sleep).not.toHaveBeenCalled();
    }
  });
});

describe('renewing an OpenCryptoPay payment', () => {
  it('reads the link again and keeps what the user saw', async () => {
    const seen = { requested: offer().requested, method: null };
    const expired = setup([offeredRow(), pendingRow({ seen })], { now: () => END + 1 });
    expect(await expired.service.renew(ACCOUNT, PAYMENT)).toMatchObject({ status: 'resolving' });
    expect(expired.store.create).toHaveBeenCalledWith(ACCOUNT, LINK, seen, OPEN_CRYPTO_PAY_LIMITS.maxPending);

    const chosen = setup([bitcoinRow()]);
    await chosen.service.renew(ACCOUNT, PAYMENT);
    expect(chosen.store.create).toHaveBeenCalledWith(
      ACCOUNT,
      LINK,
      { requested: offer().requested, method: { id: BITCOIN_METHOD_ID, amount: String(SATS) } },
      OPEN_CRYPTO_PAY_LIMITS.maxPending,
    );

    // A renewal that failed keeps what was seen before it.
    const failed = setup([pendingRow({ offerStatus: 'failed', offerError: 'unreachable', seen })]);
    await failed.service.renew(ACCOUNT, PAYMENT);
    expect(failed.store.create).toHaveBeenCalledWith(ACCOUNT, LINK, seen, OPEN_CRYPTO_PAY_LIMITS.maxPending);
  });

  it('shows the new amount after the lookup got another quote than the user saw', async () => {
    const changed = lightningRow({ lookupError: 'amountChanged' });
    const { service, store } = setup([changed, changed, pendingRow()]);
    expect(await service.payment(ACCOUNT, PAYMENT)).toMatchObject({ status: 'failed', errorCode: 'amountChanged' });
    await service.renew(ACCOUNT, PAYMENT);
    const seen = {
      requested: offer().requested,
      method: { id: LIGHTNING_METHOD_ID, amount: String(SATS) },
    };
    expect(store.create).toHaveBeenCalledWith(ACCOUNT, LINK, seen, OPEN_CRYPTO_PAY_LIMITS.maxPending);
    // The second quote asks for one sat more: the renewed payment says so.
    const methods = [{ id: LIGHTNING_METHOD_ID, amount: String(SATS + 1), minFeeRate: 0, available: true }];
    const renewed = setup([offeredRow({ seen, offer: offer({ quoteId: 'plq_2', methods }) })]);
    expect(await renewed.service.payment(ACCOUNT, PAYMENT)).toMatchObject({ status: 'offered', amountChanged: true });
  });

  it('answers a payment the sync service works on as it is', async () => {
    for (const row of [pendingRow(), offeredRow({ selectedMethod: BITCOIN_METHOD_ID })]) {
      const { service, store } = setup([row]);
      expect(await service.renew(ACCOUNT, PAYMENT)).toMatchObject({ id: PAYMENT });
      expect(store.create).not.toHaveBeenCalled();
    }
  });

  it('refuses one that is paid or may be, and opens one whose transaction was refused or taken back', async () => {
    for (const row of [
      bitcoinRow({ handover: handover() }),
      bitcoinRow({ handover: handover({ status: 'broadcast', sent: true }) }),
      bitcoinRow({ handover: handover({ status: 'confirmed', sent: true }) }),
      lightningRow({ sendStatus: 'unknown' }),
      lightningRow({ sendStatus: 'completed' }),
    ]) {
      const { service, store } = setup([row], { now: () => END + 1 });
      expect(await walletCodeAsync(() => service.renew(ACCOUNT, PAYMENT))).toEqual({
        status: 409,
        code: 'OpenCryptoPayUnresolved',
      });
      expect(store.create).not.toHaveBeenCalled();
    }
    for (const status of ['rejected', 'replaced'] as const) {
      const { service, store } = setup([bitcoinRow({ handover: handover({ status, sent: true }) }), pendingRow()]);
      await service.renew(ACCOUNT, PAYMENT);
      expect(store.create).toHaveBeenCalledTimes(1);
    }
  });
});

describe('choosing the way of paying', () => {
  it('opens a lookup of the link for the offered payment and amount for Lightning', async () => {
    const { service, store, lookups } = setup([offeredRow(), lightningRow()]);
    expect(await service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID)).toMatchObject({
      status: 'ready',
      lightning: { lookupId: LOOKUP },
    });
    expect(lookups.create).toHaveBeenCalledWith(
      ACCOUNT,
      {
        kind: 'lnurlPay',
        target: LINK,
        address: null,
        amountSats: null,
        seenAmountSats: SATS,
        seenPaymentId: PROVIDER_PAYMENT,
        openCryptoPayId: PAYMENT,
      },
      LNURL_LOOKUP_LIMITS.maxPending,
    );
    expect(store.select).toHaveBeenCalledWith(ACCOUNT, PAYMENT, null, LIGHTNING_METHOD_ID, LOOKUP);
  });

  it('leaves the activation of Bitcoin to the sync service', async () => {
    const { service, store, lookups } = setup([lightningRow(), offeredRow({ selectedMethod: BITCOIN_METHOD_ID })]);
    expect(await service.select(ACCOUNT, PAYMENT, BITCOIN_METHOD_ID)).toMatchObject({ status: 'selecting' });
    expect(store.select).toHaveBeenCalledWith(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID, BITCOIN_METHOD_ID, null);
    expect(lookups.create).not.toHaveBeenCalled();
  });

  // Its Spark send may exist: a second lookup would hide it. A failed lookup has no invoice, so no send.
  it('keeps the lookup when Lightning is chosen again, and opens another one only after it failed', async () => {
    const kept = setup([bitcoinRow({ lookupId: LOOKUP }), lightningRow()]);
    expect(await kept.service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID)).toMatchObject({
      status: 'ready',
      lightning: { lookupId: LOOKUP },
    });
    expect(kept.lookups.create).not.toHaveBeenCalled();
    expect(kept.store.select).toHaveBeenCalledWith(ACCOUNT, PAYMENT, BITCOIN_METHOD_ID, LIGHTNING_METHOD_ID, null);

    const failed = setup([bitcoinRow({ lookupId: 'failed', lookupError: 'unreachable' }), lightningRow()]);
    await failed.service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID);
    expect(failed.lookups.create).toHaveBeenCalledTimes(1);
    expect(failed.store.select).toHaveBeenCalledWith(ACCOUNT, PAYMENT, BITCOIN_METHOD_ID, LIGHTNING_METHOD_ID, LOOKUP);

    // Also while Lightning still is the chosen way.
    const again = setup([lightningRow({ lookupId: 'failed', lookupError: 'unreachable' }), lightningRow()]);
    expect(await again.service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID)).toMatchObject({
      status: 'ready',
      lightning: { lookupId: LOOKUP },
    });
    expect(again.lookups.create).toHaveBeenCalledTimes(1);
    const chosenAgain = [ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID, LIGHTNING_METHOD_ID, LOOKUP];
    expect(again.store.select).toHaveBeenCalledWith(...chosenAgain);
  });

  it('neither renews, changes nor prepares a Bitcoin payment whose earlier Lightning send is signed', async () => {
    for (const sendStatus of ['signed', 'unknown', 'completed']) {
      const { service, store, bitcoin } = setup([bitcoinRow({ lookupId: LOOKUP, sendStatus })]);
      for (const call of [
        () => service.renew(ACCOUNT, PAYMENT),
        () => service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID),
        () => service.prepare(ACCOUNT, PAYMENT, { addresses: ['a'], changeAddress: 'c' }),
      ]) {
        expect(await walletCodeAsync(call)).toEqual({ status: 409, code: 'OpenCryptoPayUnresolved' });
      }
      expect(store.create).not.toHaveBeenCalled();
      expect(store.select).not.toHaveBeenCalled();
      expect(bitcoin.prepare).not.toHaveBeenCalled();
    }
  });

  it('changes nothing when the same way is chosen again, also after it failed', async () => {
    for (const row of [lightningRow(), bitcoinRow(), bitcoinRow({ activation: null, activationError: 'refused' })]) {
      const { service, store, lookups } = setup([row]);
      await service.select(ACCOUNT, PAYMENT, row.selectedMethod as string);
      expect(store.select).not.toHaveBeenCalled();
      expect(lookups.create).not.toHaveBeenCalled();
    }
  });

  it('refuses a way that is not offered, not served or switched off', async () => {
    const polygon = offer({ methods: [{ id: 'Polygon:ZCHF', amount: '1', minFeeRate: 0, available: true }] });
    const off = networksWith({ Bitcoin: false }, { environment: 'prd' });
    for (const [row, methodId, networks] of [
      [offeredRow(), 'Polygon:ZCHF', undefined],
      [offeredRow({ offer: polygon }), 'Polygon:ZCHF', undefined],
      [offeredRow({ offer: polygon }), LIGHTNING_METHOD_ID, undefined],
      [offeredRow(), BITCOIN_METHOD_ID, off],
    ] as const) {
      const { service, store } = setup([row], { networks });
      expect(await walletCodeAsync(() => service.select(ACCOUNT, PAYMENT, methodId))).toEqual({
        status: 409,
        code: 'OpenCryptoPayMethodUnavailable',
      });
      expect(store.select).not.toHaveBeenCalled();
    }
  });

  it('refuses a payment that is paid or may be, one that ran out and one that is not read', async () => {
    for (const [row, now, status, code] of [
      [lightningRow({ sendStatus: 'signed' }), NOW, 409, 'OpenCryptoPayUnresolved'],
      [bitcoinRow({ handover: handover() }), NOW, 409, 'OpenCryptoPayUnresolved'],
      [offeredRow(), END, 410, 'OpenCryptoPayExpired'],
      [pendingRow(), NOW, 409, 'OpenCryptoPayNotReady'],
      [pendingRow({ offerStatus: 'failed', offerError: 'alreadyPaid' }), NOW, 409, 'OpenCryptoPayNotReady'],
      [bitcoinRow({ handover: handover({ status: 'rejected', sent: true }) }), NOW, 409, 'OpenCryptoPayNotReady'],
    ] as const) {
      const { service, store } = setup([row], { now: () => now });
      expect(await walletCodeAsync(() => service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID))).toEqual({
        status,
        code,
      });
      expect(store.select).not.toHaveBeenCalled();
    }
  });

  it('answers a choice another request made meanwhile only when it is the same one', async () => {
    const same = setup([offeredRow(), bitcoinRow()], { selected: false });
    expect(await same.service.select(ACCOUNT, PAYMENT, BITCOIN_METHOD_ID)).toMatchObject({ status: 'ready' });
    const other = setup([offeredRow(), lightningRow()], { selected: false });
    expect(await walletCodeAsync(() => other.service.select(ACCOUNT, PAYMENT, BITCOIN_METHOD_ID))).toEqual({
      status: 409,
      code: 'OpenCryptoPayNotReady',
    });
  });

  it('answers 429 when the account has its maximum of open lookups, with nothing chosen', async () => {
    const { service, store } = setup([offeredRow()], { lookup: false });
    expect(await walletCodeAsync(() => service.select(ACCOUNT, PAYMENT, LIGHTNING_METHOD_ID))).toEqual({
      status: 429,
      code: 'OpenCryptoPayRateLimited',
    });
    expect(store.select).not.toHaveBeenCalled();
  });
});

describe('the Bitcoin payment of an OpenCryptoPay link', () => {
  const request = { addresses: ['a'], changeAddress: 'c', feeRate: 'normal' as const };

  it('is prepared to the address and amount of the provider, whatever the client names', async () => {
    const { service, bitcoin } = setup([bitcoinRow()]);
    const forged = { ...request, destination: 'mine', amount: 'max', allowOwnDestination: true, sale: {} };
    expect(await service.prepare(ACCOUNT, PAYMENT, forged)).toEqual({ prepareId: PREPARE, paymentId: PAYMENT });
    expect(bitcoin.prepare).toHaveBeenCalledWith(
      ACCOUNT,
      'Bitcoin',
      { ...request, destination: PROVIDER_ADDRESS, amount: String(SATS) },
      { openCryptoPayId: PAYMENT, key: KEY, expiresAt: new Date(LAST), minFeeRate: 2 },
    );
  });

  it('ends with the activation when that runs out before the quote', async () => {
    const expiresAt = new Date(END - 1000).toISOString();
    const { service, bitcoin } = setup([bitcoinRow({ activation: activation({ expiresAt }) })]);
    await service.prepare(ACCOUNT, PAYMENT, request);
    expect(bitcoin.prepare.mock.calls[0]).toEqual([
      ACCOUNT,
      'Bitcoin',
      expect.anything(),
      expect.objectContaining({ expiresAt: new Date(LAST - 1000) }),
    ]);
  });

  it('is prepared only once Bitcoin is chosen and activated, and before it runs out', async () => {
    for (const [row, now, status, code] of [
      [offeredRow(), NOW, 409, 'OpenCryptoPayNotReady'],
      [lightningRow(), NOW, 409, 'OpenCryptoPayNotReady'],
      [offeredRow({ selectedMethod: BITCOIN_METHOD_ID }), NOW, 409, 'OpenCryptoPayNotReady'],
      [bitcoinRow({ activation: null, activationError: 'amountMismatch' }), NOW, 409, 'OpenCryptoPayNotReady'],
      [bitcoinRow(), END, 410, 'OpenCryptoPayExpired'],
      // The quote still runs, but a request to the provider could outlast it.
      [bitcoinRow(), LAST, 410, 'OpenCryptoPayExpired'],
      [bitcoinRow({ handover: handover({ sent: true }) }), END, 409, 'OpenCryptoPayUnresolved'],
    ] as const) {
      const { service, bitcoin } = setup([row], { now: () => now });
      expect(await walletCodeAsync(() => service.prepare(ACCOUNT, PAYMENT, request))).toEqual({ status, code });
      expect(bitcoin.prepare).not.toHaveBeenCalled();
    }
  });

  it('is submitted for the hand-over with its key, and answers the stored outcome after the quote ran out', async () => {
    const signed = { prepareId: PREPARE, transactionHex: '00' };
    const { service, bitcoin } = setup([bitcoinRow()]);
    expect(await service.submit(ACCOUNT, PAYMENT, signed, 'session')).toEqual({
      prepareId: PREPARE,
      status: 'queued',
      paymentId: PAYMENT,
    });
    expect(bitcoin.submit).toHaveBeenCalledWith(ACCOUNT, 'Bitcoin', signed, 'session', {
      openCryptoPayId: PAYMENT,
      key: KEY,
      recover: false,
    });

    // A signed transaction after the end is refused; a repeat of a submitted one and a question for the outcome are not.
    const late = setup([bitcoinRow()], { now: () => LAST });
    for (const body of [signed, { prepareId: PREPARE, psbt: 'cHNidP8=' }]) {
      expect(await walletCodeAsync(() => late.service.submit(ACCOUNT, PAYMENT, body))).toEqual({
        status: 410,
        code: 'OpenCryptoPayExpired',
      });
    }
    expect(late.bitcoin.submit).not.toHaveBeenCalled();
    // The refusal is decided under the locks of submit, never from the payment read here.
    const payment = { openCryptoPayId: PAYMENT, key: KEY, recover: false };
    expect(late.bitcoin.refuseQuoteEnded).toHaveBeenCalledWith(ACCOUNT, 'Bitcoin', PREPARE, payment);
    await late.service.submit(ACCOUNT, PAYMENT, { prepareId: PREPARE });
    expect(late.bitcoin.submit).toHaveBeenCalledTimes(1);
    // An earlier attempt queued it meanwhile: its outcome is answered.
    late.bitcoin.refuseQuoteEnded.mockResolvedValueOnce(undefined);
    expect(await late.service.submit(ACCOUNT, PAYMENT, signed)).toMatchObject({ status: 'queued' });
    const repeat = setup([bitcoinRow({ handover: handover() })], { now: () => END });
    await repeat.service.submit(ACCOUNT, PAYMENT, signed);
    expect(repeat.bitcoin.submit).toHaveBeenCalledTimes(1);
    expect(repeat.bitcoin.refuseQuoteEnded).not.toHaveBeenCalled();

    const unread = setup([pendingRow()]);
    expect(await walletCodeAsync(() => unread.service.submit(ACCOUNT, PAYMENT, signed))).toEqual({
      status: 409,
      code: 'OpenCryptoPayNotReady',
    });
  });

  it('is taken back with a transaction of its own', async () => {
    const lost = bitcoinRow({ handover: handover({ sent: true, recoverableAt: new Date(NOW) }) });
    const { service, bitcoin } = setup([lost], { now: () => END + 3_600_000 });
    expect(await service.prepareRecovery(ACCOUNT, PAYMENT, { changeAddress: 'c', feeRateSatPerVb: 3 })).toEqual({
      prepareId: PREPARE,
      paymentId: PAYMENT,
    });
    expect(bitcoin.prepareRecovery).toHaveBeenCalledWith(ACCOUNT, 'Bitcoin', PAYMENT, {
      changeAddress: 'c',
      feeRate: undefined,
      feeRateSatPerVb: 3,
    });
    const signed = { prepareId: PREPARE, transactionHex: '00' };
    expect(await service.submitRecovery(ACCOUNT, PAYMENT, signed, 'session')).toMatchObject({ paymentId: PAYMENT });
    expect(bitcoin.submit).toHaveBeenCalledWith(ACCOUNT, 'Bitcoin', signed, 'session', {
      openCryptoPayId: PAYMENT,
      key: KEY,
      recover: true,
    });
  });

  it('is paid on BitcoinRegtest on loc, on every step, whatever the client names', async () => {
    const networks = networksWith({}, { environment: 'loc' });
    const { service, bitcoin } = setup([bitcoinRow()], { networks });
    const signed = { prepareId: PREPARE, transactionHex: '00' };
    await service.prepare(ACCOUNT, PAYMENT, { ...request, blockchain: 'Bitcoin' } as never);
    await service.submit(ACCOUNT, PAYMENT, signed);
    await service.prepareRecovery(ACCOUNT, PAYMENT, { changeAddress: 'c' });
    await service.submitRecovery(ACCOUNT, PAYMENT, signed);
    const calls = [bitcoin.prepare, bitcoin.submit, bitcoin.prepareRecovery].flatMap(
      (call) => call.mock.calls as unknown[][],
    );
    expect(calls.map(([, blockchain]) => blockchain)).toEqual(Array(4).fill('BitcoinRegtest'));
  });

  it('is refused on every route while the network Bitcoin is off, before anything is read', async () => {
    const networks = networksWith({ Bitcoin: false }, { environment: 'prd' });
    const { service, store } = setup([bitcoinRow()], { networks });
    const signed = { prepareId: PREPARE, transactionHex: '00' };
    for (const call of [
      () => service.prepare(ACCOUNT, PAYMENT, request),
      () => service.submit(ACCOUNT, PAYMENT, signed),
      () => service.prepareRecovery(ACCOUNT, PAYMENT, { changeAddress: 'c' }),
      () => service.submitRecovery(ACCOUNT, PAYMENT, signed),
    ]) {
      expect(await walletCodeAsync(call)).toEqual({ status: 403, code: 'WalletNetworkDisabled' });
    }
    expect(store.payment).not.toHaveBeenCalled();
  });
});
