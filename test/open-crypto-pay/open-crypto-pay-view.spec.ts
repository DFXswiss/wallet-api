import { WALLET_NETWORKS, WalletNetwork } from '../../src/config/wallet-networks';
import { checksumAddress } from '../../src/evm/evm-address';
import type { Hex } from '../../src/evm/evm-hex';
import { EVM_NETWORK_IDS } from '../../src/evm/evm-networks';
import { LNURL_FAILURES } from '../../src/lnurl/lnurl-offer';
import {
  BITCOIN_METHOD_ID,
  LIGHTNING_METHOD_ID,
  OPEN_CRYPTO_PAY_FAILURES,
  OPEN_CRYPTO_PAY_METHODS,
  evmMethod,
  offerChanged,
  offeredWay,
  openCryptoPayEvmNetworks,
  transactionUrl,
} from '../../src/open-crypto-pay/open-crypto-pay';
import { lookupPaymentKey } from '../../src/open-crypto-pay/open-crypto-pay-guard';
import { paymentExpiresAt, paymentState, paymentView } from '../../src/open-crypto-pay/open-crypto-pay-view';
import { toOpenCryptoPayRow } from '../../src/open-crypto-pay/open-crypto-pay.store';
import { CALLBACK, LINK, NOW, QUOTE_EXPIRATION, QUOTE_ID, SATS } from '../lnurl/lnurl.fixtures';
import { networksWith } from '../wallet-networks.fixtures';
import {
  EVM_AMOUNT,
  EVM_CHAIN_ID,
  EVM_COIN,
  EVM_HASH,
  EVM_MIN_GAS_PRICE,
  EVM_PREPARE,
  EVM_RECIPIENT,
  EVM_TOKEN,
  LOOKUP,
  PAYMENT,
  PROVIDER_ADDRESS,
  PROVIDER_PAYMENT,
  TXID,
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
      evm: null,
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
      evmHandover: null,
      evmPrepareId: null,
      sendStatus: null,
      sendLookupId: null,
    });
    expect(
      toOpenCryptoPayRow({ id: PAYMENT, handoverStatus: 'queued', handoverTxid: TXID, handoverSent: true }),
    ).toMatchObject({ handover: { status: 'queued', txid: TXID, sent: true, recoverableAt: null } });
  });

  it('carries the transaction of an EVM network and its prepared payment the same way', () => {
    const recoverableAt = new Date(NOW + 3_600_000);
    expect(
      toOpenCryptoPayRow({
        id: PAYMENT,
        evmStatus: 'queued',
        evmHash: EVM_HASH,
        evmSent: true,
        evmRecoverableAt: recoverableAt,
        evmPrepareId: EVM_PREPARE,
      }),
    ).toEqual({
      id: PAYMENT,
      handover: null,
      evmHandover: { status: 'queued', hash: EVM_HASH, sent: true, recoverableAt },
      evmPrepareId: EVM_PREPARE,
      sendStatus: null,
      sendLookupId: null,
    });
    // Prepared and not submitted: no transaction yet.
    expect(
      toOpenCryptoPayRow({ id: PAYMENT, evmStatus: null, evmSent: false, evmPrepareId: EVM_PREPARE }),
    ).toMatchObject({ evmHandover: null, evmPrepareId: EVM_PREPARE });
    expect(toOpenCryptoPayRow({ id: PAYMENT, evmStatus: 'rejected', evmHash: EVM_HASH, evmSent: false })).toMatchObject(
      {
        evmHandover: { status: 'rejected', sent: false, recoverableAt: null },
      },
    );
  });
});

describe('the ways of paying on the EVM networks', () => {
  const polygonOn = (network: WalletNetwork) => allOn(network);
  const polygonOff = (network: WalletNetwork) => allOn(network) && network !== 'Polygon';

  it('follow from the asset of the registry: the method is the network, the asset the symbol', () => {
    expect(evmMethod(EVM_TOKEN)).toEqual({
      id: 'Polygon:USDT',
      method: 'Polygon',
      asset: 'USDT',
      family: 'evm',
      network: 'Polygon',
      assetId: 'Polygon:USDT',
      symbol: 'USDT',
      decimals: 6,
      flow: 'handover',
      contract: EVM_TOKEN.contract,
    });
    expect(evmMethod(EVM_COIN)).toMatchObject({ id: 'Polygon:POL', asset: 'POL', decimals: 18, contract: null });
    expect(offeredWay(evmOffered(), 'Bitcoin')).toEqual(evmMethod(EVM_TOKEN));
    expect(offeredWay(offer().methods[1], 'BitcoinRegtest')).toMatchObject({
      family: 'bitcoin',
      network: 'BitcoinRegtest',
    });
    // An id of the registry without what the offer stored of it is no way of paying.
    expect(offeredWay({ id: 'Polygon:USDT', amount: '1', minFeeRate: 0, available: true }, 'Bitcoin')).toBeUndefined();
  });

  it('pay a link only on the networks that are on, and nowhere the EVM networks are simulated', () => {
    const everyNetwork = () => true;
    expect(openCryptoPayEvmNetworks(everyNetwork, 'prd')).toEqual([...EVM_NETWORK_IDS]);
    expect(openCryptoPayEvmNetworks((network) => network === 'Base' || network === 'Bitcoin', 'prd')).toEqual(['Base']);
    expect(openCryptoPayEvmNetworks(() => false, 'prd')).toEqual([]);
    for (const environment of ['loc', 'dev', 'stg'] as const) {
      expect(openCryptoPayEvmNetworks(everyNetwork, environment)).toEqual([]);
    }
  });

  it('are listed with the family evm, and with the reason while the network is off or the provider takes none', () => {
    const row = offeredRow({ offer: offer({ methods: [...offer().methods, evmOffered(), evmOffered(EVM_COIN)] }) });
    const evm = (view: ReturnType<typeof paymentView>) => view.methods.filter(({ family }) => family === 'evm');
    expect(evm(paymentView(row, NOW, polygonOn))).toEqual([
      {
        id: 'Polygon:USDT',
        family: 'evm',
        network: 'Polygon',
        assetId: 'Polygon:USDT',
        symbol: 'USDT',
        decimals: 6,
        amount: EVM_AMOUNT,
        available: true,
        reason: null,
      },
      {
        id: 'Polygon:POL',
        family: 'evm',
        network: 'Polygon',
        assetId: 'Polygon:POL',
        symbol: 'POL',
        decimals: 18,
        amount: EVM_AMOUNT,
        available: true,
        reason: null,
      },
    ]);
    expect(evm(paymentView(row, NOW, polygonOff)).map(({ available, reason }) => [available, reason])).toEqual([
      [false, 'networkOff'],
      [false, 'networkOff'],
    ]);
    const refused = offeredRow({ offer: offer({ methods: [evmOffered(EVM_TOKEN, { available: false })] }) });
    expect(paymentView(refused, NOW, polygonOn).methods).toMatchObject([
      { available: false, reason: 'providerUnavailable' },
    ]);
  });

  it('are selecting until the provider named the address, then ready or failed as every activated way', () => {
    for (const [row, status, errorCode] of [
      [evmRow({ activationMethod: null, activation: null }), 'selecting', null],
      [evmRow(), 'ready', null],
      [evmRow({ activation: null, activationError: 'malformedAnswer' }), 'failed', 'malformedAnswer'],
      [evmRow({ activation: null, activationError: 'amountMismatch' }), 'failed', 'amountMismatch'],
      [evmRow({ activation: null, activationError: 'expired' }), 'expired', 'expired'],
    ] as const) {
      expect(paymentState(row, NOW)).toEqual({ status, errorCode });
    }
    expect(paymentState(evmRow(), END)).toEqual({ status: 'expired', errorCode: 'expired' });
  });

  it('follow the transaction once it is submitted, also after the quote ran out', () => {
    for (const [state, status, errorCode] of [
      [evmHandover(), 'submitted', null],
      [evmHandover({ sent: true }), 'submitted', null],
      [evmHandover({ status: 'broadcast', sent: true }), 'accepted', null],
      [evmHandover({ status: 'confirmed', sent: true }), 'confirmed', null],
      [evmHandover({ status: 'replaced', sent: true }), 'recovered', null],
      // In a block and moved nothing: the merchant got nothing, so it is no payment that stands.
      [evmHandover({ status: 'reverted', sent: true }), 'failed', 'reverted'],
      [evmHandover({ status: 'rejected', sent: true }), 'rejected', 'refused'],
      [evmHandover({ status: 'rejected' }), 'rejected', 'expired'],
    ] as const) {
      expect(paymentState(evmRow({ evmHandover: state }), END + 1)).toEqual({ status, errorCode });
    }
    expect(OPEN_CRYPTO_PAY_FAILURES).toContain('reverted');
  });

  it('answer where the payment goes to and what became of its transaction', () => {
    const evm = {
      network: 'Polygon',
      chainId: EVM_CHAIN_ID,
      assetId: 'Polygon:USDT',
      contract: checksumAddress(EVM_TOKEN.contract as Hex),
      recipient: checksumAddress(EVM_RECIPIENT),
      amount: EVM_AMOUNT,
      minGasPrice: String(EVM_MIN_GAS_PRICE),
      prepareId: null as string | null,
      state: null as string | null,
      hash: null as string | null,
      outcomeUnknown: false,
      recoverableAt: null as string | null,
    };
    expect(paymentView(evmRow(), NOW, polygonOn)).toMatchObject({
      status: 'ready',
      lightning: null,
      bitcoin: null,
      evm,
    });
    expect(paymentView(evmRow({ evmPrepareId: EVM_PREPARE }), NOW, polygonOn).evm).toEqual({
      ...evm,
      prepareId: EVM_PREPARE,
    });
    const recoverableAt = new Date(NOW + 3_600_000);
    const lost = evmRow({ evmPrepareId: EVM_PREPARE, evmHandover: evmHandover({ sent: true, recoverableAt }) });
    expect(paymentView(lost, NOW, polygonOn).evm).toEqual({
      ...evm,
      prepareId: EVM_PREPARE,
      state: 'queued',
      hash: EVM_HASH,
      outcomeUnknown: true,
      recoverableAt: recoverableAt.toISOString(),
    });
    // Not handed over yet: the provider certainly does not have it.
    expect(paymentView(evmRow({ evmHandover: evmHandover() }), NOW, polygonOn).evm?.outcomeUnknown).toBe(false);
    // The coin of the network has no contract, and a provider that names no lowest price asks for none.
    const coin = evmRow({
      offer: offer({ methods: [evmOffered(EVM_COIN, { minFeeRate: 0 })] }),
      selectedMethod: EVM_COIN.id,
      activationMethod: EVM_COIN.id,
      activation: evmActivation({
        evm: { network: 'Polygon', chainId: EVM_CHAIN_ID, assetId: EVM_COIN.id, contract: null },
      }),
    });
    expect(paymentView(coin, NOW, polygonOn).evm).toMatchObject({
      assetId: 'Polygon:POL',
      contract: null,
      minGasPrice: '0',
    });
    // A way the offer does not hold anymore names no lowest price either.
    expect(paymentView({ ...coin, offer: offer() }, NOW, polygonOn).evm?.minGasPrice).toBe('0');
  });

  it('show the block of the way that is chosen or paid with, never that of another way', () => {
    // Bitcoin is chosen now; the activation is still that of the EVM way until the sync service answered.
    const left = evmRow({ selectedMethod: BITCOIN_METHOD_ID });
    expect(paymentView(left, NOW, polygonOn)).toMatchObject({ status: 'selecting', bitcoin: null, evm: null });
    // The other way round: an EVM way is chosen, the activation is still the one of Bitcoin.
    const chosen = bitcoinRow({ selectedMethod: EVM_TOKEN.id });
    expect(paymentView(chosen, NOW, polygonOn)).toMatchObject({ status: 'selecting', bitcoin: null, evm: null });
    // Once a transaction was submitted the block stays, whatever is chosen.
    const paid = evmRow({
      selectedMethod: BITCOIN_METHOD_ID,
      evmHandover: evmHandover({ status: 'confirmed', sent: true }),
    });
    expect(paymentView(paid, NOW, polygonOn)).toMatchObject({ status: 'confirmed', evm: { state: 'confirmed' } });
    // A row read without the EVM columns has none.
    const bare = evmRow();
    delete bare.evmHandover;
    delete bare.evmPrepareId;
    expect(paymentView(bare, NOW, polygonOn).evm).toMatchObject({ prepareId: null, state: null });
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
