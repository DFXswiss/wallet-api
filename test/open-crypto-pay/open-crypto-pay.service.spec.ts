import type { WalletEnvironment } from '../../src/config/environment';
import type { WalletNetworks } from '../../src/config/wallet-networks';
import { LnurlHostList } from '../../src/config/lnurl-hosts';
import { EVM_NETWORK_IDS } from '../../src/evm/evm-networks';
import { LNURL_LOOKUP_LIMITS } from '../../src/lnurl/lnurl-lookup.service';
import { BITCOIN_METHOD_ID, HANDOVER_MARGIN_MS, LIGHTNING_METHOD_ID } from '../../src/open-crypto-pay/open-crypto-pay';
import { OPEN_CRYPTO_PAY_LIMITS, OpenCryptoPayService } from '../../src/open-crypto-pay/open-crypto-pay.service';
import type { OpenCryptoPayRow, OpenCryptoPayStore } from '../../src/open-crypto-pay/open-crypto-pay.store';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { LINK, NOW, QUOTE_EXPIRATION, SATS, encodeLnurl } from '../lnurl/lnurl.fixtures';
import { launchFamilies } from '../wallet-families.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import {
  EVM_AMOUNT,
  EVM_CHAIN_ID,
  EVM_COIN,
  EVM_MIN_GAS_PRICE,
  EVM_PREPARE,
  EVM_RECIPIENT,
  EVM_TOKEN,
  LOOKUP,
  PAYMENT,
  PROVIDER_ADDRESS,
  PROVIDER_PAYMENT,
  activation,
  bitcoinRow,
  evmActivation,
  evmHandover,
  evmOffered,
  evmRow,
  handover,
  lightningRow,
  offer,
  offeredRow,
  pendingRow,
} from './open-crypto-pay.fixtures';

const ACCOUNT = '00000000-0000-4000-8000-0000000000e1';
/** An account whose seed its password protects; the service never reads which kind an account is. */
const PASSWORD_ACCOUNT = '00000000-0000-4000-8000-0000000000e3';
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
    /** The environment whose EVM payments pay a link; absent: nothing pays on an EVM network. */
    evm?: WalletEnvironment;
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
  };
  const evm = {
    prepareHandover: jest.fn(async () => ({ prepareId: EVM_PREPARE, status: 'estimating' })),
    submit: jest.fn(async () => ({ httpStatus: 202, body: { prepareId: EVM_PREPARE, status: 'queued' } })),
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
    options.evm ? { payments: evm as never, environment: options.evm } : null,
  );
  return { service, store, lookups, bitcoin, evm, sleep };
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
    await late.service.submit(ACCOUNT, PAYMENT, { prepareId: PREPARE });
    expect(late.bitcoin.submit).toHaveBeenCalledTimes(1);
    const repeat = setup([bitcoinRow({ handover: handover() })], { now: () => END });
    await repeat.service.submit(ACCOUNT, PAYMENT, signed);
    expect(repeat.bitcoin.submit).toHaveBeenCalledTimes(1);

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

describe('the payment of an OpenCryptoPay link on an EVM network', () => {
  const signed = { prepareId: EVM_PREPARE, transaction: '0x02f8ab' };
  const handedOver = {
    openCryptoPayId: PAYMENT,
    key: KEY,
    assetId: EVM_TOKEN.id,
    recipient: EVM_RECIPIENT,
    amount: EVM_AMOUNT,
  };
  const prd = { evm: 'prd' as const };

  it('pays on the effective EVM networks of production only, and on none without the payments of the family', () => {
    expect(setup([evmRow()], prd).service.evmNetworks).toEqual([...EVM_NETWORK_IDS]);
    const some = networksWith({ Polygon: false, Base: false }, { environment: 'prd' });
    expect(setup([evmRow()], { ...prd, networks: some }).service.evmNetworks).toEqual(
      EVM_NETWORK_IDS.filter((network) => network !== 'Polygon' && network !== 'Base'),
    );
    const familyOff = networksWith({}, { environment: 'prd', families: launchFamilies() });
    expect(setup([evmRow()], { ...prd, networks: familyOff }).service.evmNetworks).toEqual([]);
    // Where the EVM networks are simulated no provider could take a payment of the wallet.
    for (const environment of ['loc', 'dev'] as const) {
      const networks = networksWith({}, { environment });
      expect(setup([evmRow()], { evm: environment, networks }).service.evmNetworks).toEqual([]);
    }
    expect(setup([evmRow()]).service.evmNetworks).toEqual([]);
  });

  it('is chosen as the link offers it, and activated by the sync service', async () => {
    const unchosen = evmRow({ selectedMethod: null, activationMethod: null, activation: null });
    const waiting = evmRow({ activationMethod: null, activation: null });
    const { service, store, lookups } = setup([unchosen, waiting], prd);
    expect(await service.select(ACCOUNT, PAYMENT, EVM_TOKEN.id)).toMatchObject({ status: 'selecting' });
    expect(store.select).toHaveBeenCalledWith(ACCOUNT, PAYMENT, null, EVM_TOKEN.id, null);
    expect(lookups.create).not.toHaveBeenCalled();

    // Not while the family, the network or the payments of the family are off, and not where they are simulated.
    for (const options of [
      {},
      { ...prd, networks: networksWith({ Polygon: false }, { environment: 'prd' }) },
      { evm: 'dev' as const, networks: networksWith({}, { environment: 'dev' }) },
    ]) {
      const off = setup([unchosen], options);
      expect(await walletCodeAsync(() => off.service.select(ACCOUNT, PAYMENT, EVM_TOKEN.id))).toEqual({
        status: 409,
        code: 'OpenCryptoPayMethodUnavailable',
      });
      expect(off.store.select).not.toHaveBeenCalled();
    }
  });

  it('is prepared to the address, asset and amount of the provider: the client names only the fee', async () => {
    const { service, evm } = setup([evmRow()], prd);
    expect(await service.prepareEvm(ACCOUNT, PAYMENT, 'fast')).toEqual({
      prepareId: EVM_PREPARE,
      status: 'estimating',
      paymentId: PAYMENT,
    });
    expect(evm.prepareHandover).toHaveBeenCalledWith(ACCOUNT, 'Polygon', {
      ...handedOver,
      fee: 'fast',
      until: new Date(LAST),
      minGasPrice: BigInt(EVM_MIN_GAS_PRICE),
    });
  });

  it('ends with the activation when that runs out before the quote, and rounds the lowest price up', async () => {
    const expiresAt = new Date(END - 1000).toISOString();
    const methods = [evmOffered(EVM_TOKEN, { minFeeRate: 0.01 })];
    const row = evmRow({ offer: offer({ methods }), activation: evmActivation({ expiresAt }) });
    const { service, evm } = setup([row], prd);
    await service.prepareEvm(ACCOUNT, PAYMENT, 'normal');
    expect(evm.prepareHandover.mock.calls[0]).toEqual([
      ACCOUNT,
      'Polygon',
      expect.objectContaining({ until: new Date(LAST - 1000), minGasPrice: 1n }),
    ]);
  });

  it('is prepared only once its way is chosen and activated, and before the quote runs out', async () => {
    for (const [row, now, status, code] of [
      [offeredRow(), NOW, 409, 'OpenCryptoPayNotReady'],
      [bitcoinRow(), NOW, 409, 'OpenCryptoPayNotReady'],
      [lightningRow(), NOW, 409, 'OpenCryptoPayNotReady'],
      [evmRow({ activationMethod: null, activation: null }), NOW, 409, 'OpenCryptoPayNotReady'],
      [evmRow({ activation: null, activationError: 'amountMismatch' }), NOW, 409, 'OpenCryptoPayNotReady'],
      [evmRow({ activation: null, activationError: 'malformedAnswer' }), NOW, 409, 'OpenCryptoPayNotReady'],
      // The expired quote: nothing is prepared for it, and nothing in the part a request could outlast.
      [evmRow(), END, 410, 'OpenCryptoPayExpired'],
      [evmRow(), LAST, 410, 'OpenCryptoPayExpired'],
      // Paying twice: a transaction was submitted for the payment, whatever became of it.
      [evmRow({ evmHandover: evmHandover() }), NOW, 409, 'OpenCryptoPayUnresolved'],
      [evmRow({ evmHandover: evmHandover({ sent: true }) }), END, 409, 'OpenCryptoPayUnresolved'],
      [evmRow({ evmHandover: evmHandover({ status: 'broadcast', sent: true }) }), NOW, 409, 'OpenCryptoPayUnresolved'],
      [evmRow({ evmHandover: evmHandover({ status: 'confirmed', sent: true }) }), NOW, 409, 'OpenCryptoPayUnresolved'],
      [evmRow({ evmHandover: evmHandover({ status: 'rejected', sent: true }) }), NOW, 409, 'OpenCryptoPayNotReady'],
      [evmRow({ evmHandover: evmHandover({ status: 'reverted', sent: true }) }), NOW, 409, 'OpenCryptoPayNotReady'],
      // An earlier Lightning send of the same payment may still pay it.
      [evmRow({ lookupId: LOOKUP, sendStatus: 'unknown' }), NOW, 409, 'OpenCryptoPayUnresolved'],
    ] as const) {
      const { service, evm } = setup([row], { ...prd, now: () => now });
      expect([
        row.evmHandover,
        now,
        await walletCodeAsync(() => service.prepareEvm(ACCOUNT, PAYMENT, 'normal')),
      ]).toEqual([row.evmHandover, now, { status, code }]);
      expect(evm.prepareHandover).not.toHaveBeenCalled();
    }
  });

  it('is submitted for the hand-over with what the activation of now asks for', async () => {
    const { service, evm } = setup([evmRow()], prd);
    expect(await service.submitEvm(ACCOUNT, PAYMENT, signed, 'session')).toEqual({
      httpStatus: 202,
      body: { prepareId: EVM_PREPARE, status: 'queued', paymentId: PAYMENT },
    });
    expect(evm.submit).toHaveBeenCalledWith(ACCOUNT, 'Polygon', signed, 'session', handedOver);

    // The coin of the network is named the same way.
    const coin = evmRow({
      offer: offer({ methods: [evmOffered(EVM_COIN, { amount: '7' })] }),
      selectedMethod: EVM_COIN.id,
      activationMethod: EVM_COIN.id,
      activation: evmActivation({
        evm: { network: 'Polygon', chainId: EVM_CHAIN_ID, assetId: EVM_COIN.id, contract: null },
        amount: '7',
      }),
    });
    const paid = setup([coin], prd);
    await paid.service.submitEvm(ACCOUNT, PAYMENT, signed);
    expect(paid.evm.submit).toHaveBeenCalledWith(ACCOUNT, 'Polygon', signed, undefined, {
      ...handedOver,
      assetId: EVM_COIN.id,
      amount: '7',
    });
  });

  // CONTRIBUTING.md, "A password account is a full DFX Web Wallet account": both routes know the account by its id alone
  // and never read its seed protection, so an account whose seed its password protects gets what one with `prf` gets.
  // With real accounts of both kinds: test/architecture/endpoints-offline.spec.ts.
  it.each([
    ['prf', ACCOUNT],
    ['password', PASSWORD_ACCOUNT],
  ])('is prepared and submitted for a %s account alike', async (_seedProtection, account) => {
    const { service, store, evm } = setup([evmRow()], prd);
    expect(await service.prepareEvm(account, PAYMENT, 'normal')).toEqual({
      prepareId: EVM_PREPARE,
      status: 'estimating',
      paymentId: PAYMENT,
    });
    expect(await service.submitEvm(account, PAYMENT, signed, 'session')).toEqual({
      httpStatus: 202,
      body: { prepareId: EVM_PREPARE, status: 'queued', paymentId: PAYMENT },
    });
    expect(evm.prepareHandover).toHaveBeenCalledWith(account, 'Polygon', expect.objectContaining(handedOver));
    expect(evm.submit).toHaveBeenCalledWith(account, 'Polygon', signed, 'session', handedOver);
    // The payment of the account is all that is read of it.
    expect(store.payment.mock.calls).toEqual(store.payment.mock.calls.map(() => [account, PAYMENT]));
    expect(store.create).not.toHaveBeenCalled();
    expect(store.select).not.toHaveBeenCalled();
  });

  it('takes no signed transaction after the quote ran out, but answers the stored outcome', async () => {
    const late = setup([evmRow()], { ...prd, now: () => LAST });
    expect(await walletCodeAsync(() => late.service.submitEvm(ACCOUNT, PAYMENT, signed))).toEqual({
      status: 410,
      code: 'OpenCryptoPayExpired',
    });
    expect(late.evm.submit).not.toHaveBeenCalled();
    // A question for the outcome, and the repeat of a submit that was stored in time.
    await late.service.submitEvm(ACCOUNT, PAYMENT, { prepareId: EVM_PREPARE });
    expect(late.evm.submit).toHaveBeenCalledTimes(1);
    const repeat = setup([evmRow({ evmHandover: evmHandover() })], { ...prd, now: () => END });
    await repeat.service.submitEvm(ACCOUNT, PAYMENT, signed);
    expect(repeat.evm.submit).toHaveBeenCalledTimes(1);
  });

  it('is neither prepared nor submitted without an activation of an EVM way', async () => {
    for (const row of [pendingRow(), offeredRow(), bitcoinRow(), lightningRow()]) {
      const { service, evm } = setup([row], prd);
      expect(await walletCodeAsync(() => service.submitEvm(ACCOUNT, PAYMENT, signed))).toEqual({
        status: 409,
        code: 'OpenCryptoPayNotReady',
      });
      expect(evm.submit).not.toHaveBeenCalled();
    }
    // The Bitcoin routes take no payment of an EVM way either.
    const { service, bitcoin } = setup([evmRow()], prd);
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, PAYMENT, { addresses: ['a'], changeAddress: 'c' })),
    ).toEqual({ status: 409, code: 'OpenCryptoPayNotReady' });
    expect(bitcoin.prepare).not.toHaveBeenCalled();
  });

  it('is refused while its network is off or pays no link here', async () => {
    const calls = (service: OpenCryptoPayService) => [
      () => service.prepareEvm(ACCOUNT, PAYMENT, 'normal'),
      () => service.submitEvm(ACCOUNT, PAYMENT, signed),
    ];
    const off = setup([evmRow()], { ...prd, networks: networksWith({ Polygon: false }, { environment: 'prd' }) });
    for (const call of calls(off.service)) {
      expect(await walletCodeAsync(call)).toEqual({ status: 403, code: 'WalletNetworkDisabled' });
    }
    const simulated = setup([evmRow()], { evm: 'dev', networks: networksWith({}, { environment: 'dev' }) });
    const absent = setup([evmRow()]);
    for (const { service, evm } of [simulated, absent]) {
      for (const call of calls(service)) {
        expect(await walletCodeAsync(call)).toEqual({ status: 409, code: 'OpenCryptoPayMethodUnavailable' });
      }
      expect(evm.prepareHandover).not.toHaveBeenCalled();
      expect(evm.submit).not.toHaveBeenCalled();
    }
    expect(off.evm.prepareHandover).not.toHaveBeenCalled();
    expect(off.evm.submit).not.toHaveBeenCalled();
  });

  it('answers 404 for a payment the account does not have', async () => {
    const { service, evm } = setup([undefined], prd);
    for (const call of [
      () => service.prepareEvm(ACCOUNT, PAYMENT, 'normal'),
      () => service.submitEvm(ACCOUNT, PAYMENT, signed),
    ]) {
      expect(await walletCodeAsync(call)).toEqual({ status: 404, code: 'OpenCryptoPayNotFound' });
    }
    expect(evm.prepareHandover).not.toHaveBeenCalled();
    expect(evm.submit).not.toHaveBeenCalled();
  });

  it('is neither renewed nor changed while its transaction may pay it', async () => {
    for (const state of [evmHandover(), evmHandover({ status: 'broadcast', sent: true })]) {
      const { service, store } = setup([evmRow({ evmHandover: state })], { ...prd, now: () => END + 1 });
      for (const call of [
        () => service.renew(ACCOUNT, PAYMENT),
        () => service.select(ACCOUNT, PAYMENT, BITCOIN_METHOD_ID),
      ]) {
        expect(await walletCodeAsync(call)).toEqual({ status: 409, code: 'OpenCryptoPayUnresolved' });
      }
      expect(store.create).not.toHaveBeenCalled();
      expect(store.select).not.toHaveBeenCalled();
    }
    // A transaction the provider refused, one that moved nothing and one that was taken back leave the link to pay.
    for (const status of ['rejected', 'reverted', 'replaced'] as const) {
      const ended = evmRow({ evmHandover: evmHandover({ status, sent: true }) });
      const { service, store } = setup([ended, pendingRow()], prd);
      await service.renew(ACCOUNT, PAYMENT);
      expect(store.create).toHaveBeenCalledTimes(1);
    }
  });
});
