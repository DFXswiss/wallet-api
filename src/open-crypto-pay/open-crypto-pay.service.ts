import type { BitcoinPrepareRequestDto } from '../bitcoin/bitcoin-prepare.dto';
import type { BitcoinSendService } from '../bitcoin/bitcoin-send.service';
import type { BitcoinSubmitRequestDto } from '../bitcoin/bitcoin-submit.dto';
import { WalletErrors, walletError } from '../common/wallet-error';
import type { WalletEnvironment } from '../config/environment';
import type { LnurlHostList } from '../config/lnurl-hosts';
import type { WalletNetwork, WalletNetworks } from '../config/wallet-networks';
import type { EvmFeeChoice } from '../evm/evm-api.types';
import { EvmNetworkId, isEvmNetworkId } from '../evm/evm-networks';
import type { EvmSubmitRequestDto } from '../evm/evm-payment.dto';
import type { EvmPayments } from '../evm/evm-payments';
import { LNURL_LOOKUP_LIMITS, readDfxTarget } from '../lnurl/lnurl-lookup.service';
import type { LnurlLookupStore } from '../lnurl/lnurl-lookup.store';
import { openCryptoPayTarget } from '../lnurl/lnurl-target';
import {
  BITCOIN_METHOD_ID,
  OpenCryptoPayBitcoinNetwork,
  OpenCryptoPayEvmActivation,
  SeenOffer,
  isBitcoinActivation,
  isEvmActivation,
  openCryptoPayBitcoin,
  openCryptoPayEvmNetworks,
  openCryptoPayMethod,
} from './open-crypto-pay';
import type { OpenCryptoPayKey } from './open-crypto-pay-guard';
import {
  OPEN_CRYPTO_PAY_STANDING,
  OPEN_CRYPTO_PAY_WAITING,
  OpenCryptoPayView,
  handoverEndsAt,
  paymentState,
  paymentView,
} from './open-crypto-pay-view';
import type { OpenCryptoPayRow, OpenCryptoPayStore } from './open-crypto-pay.store';

export const OPEN_CRYPTO_PAY_LIMITS = {
  /** Payments per account whose link is not read yet; a scan makes one, a renewal one more. */
  maxPending: 5,
  /** Longest wait of `GET payments/:id` for the sync service. */
  maxWaitSeconds: 20,
  /** How often a waiting request reads the row again. */
  pollIntervalMs: 250,
} as const;

export type OpenCryptoPayPrepareRequest = Pick<
  BitcoinPrepareRequestDto,
  'addresses' | 'changeAddress' | 'feeRate' | 'feeRateSatPerVb' | 'includeUnconfirmed' | 'bip32Derivation'
>;

export type OpenCryptoPayRecoverRequest = Pick<
  BitcoinPrepareRequestDto,
  'changeAddress' | 'feeRate' | 'feeRateSatPerVb'
>;

/**
 * What pays a link on the EVM networks: the payments of the family `evm`, and the environment, which decides whether
 * its networks can pay a link at all (`openCryptoPayEvmNetworks`).
 */
export type OpenCryptoPayEvm = {
  payments: Pick<EvmPayments, 'prepareHandover' | 'submit'>;
  environment: WalletEnvironment;
};

/** What the new offer of a renewal is compared with: this offer, or what the user saw before it when it has none. */
function seenBy(row: OpenCryptoPayRow): SeenOffer | null {
  if (!row.offer) {
    return row.seen;
  }
  const chosen = row.offer.methods.find(({ id }) => id === row.selectedMethod);
  return { requested: row.offer.requested, method: chosen ? { id: chosen.id, amount: chosen.amount } : null };
}

/** What names the payment against paying it twice; only a payment whose link was read has a quote to pay. */
function keyOf(row: OpenCryptoPayRow): OpenCryptoPayKey {
  if (!row.offer) {
    throw walletError(409, 'OpenCryptoPayNotReady');
  }
  return { link: row.link, paymentId: row.offer.paymentId };
}

/**
 * OpenCryptoPay payments (feature `openCryptoPay`, README.md "OpenCryptoPay"): the routes check what was scanned, write
 * it and the user's choice, and answer what the sync service read from the provider. They reach nothing but the
 * database (docs/architecture-rule.md). A Lightning payment goes on as an LNURL lookup and a Spark send; a payment on
 * Bitcoin or an EVM network is prepared, signed and submitted as every other one, but the provider broadcasts it.
 * `evm` is absent where nothing pays on an EVM network, as in a test of the other ways: then no EVM way can be chosen.
 */
export class OpenCryptoPayService {
  constructor(
    private readonly store: OpenCryptoPayStore,
    private readonly lookups: Pick<LnurlLookupStore, 'create'>,
    private readonly bitcoin: Pick<BitcoinSendService, 'prepare' | 'prepareRecovery' | 'submit'>,
    private readonly hosts: LnurlHostList,
    private readonly networks: Pick<WalletNetworks, 'isEffective' | 'assertServed'>,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    private readonly evm: OpenCryptoPayEvm | null = null,
  ) {}

  /** The Bitcoin network an OpenCryptoPay payment is paid on in this environment. */
  get bitcoinNetwork(): OpenCryptoPayBitcoinNetwork {
    return openCryptoPayBitcoin((network) => this.networks.isEffective(network));
  }

  /** The EVM networks an OpenCryptoPay payment is paid on in this environment; none where they are simulated. */
  get evmNetworks(): EvmNetworkId[] {
    const effective = (network: WalletNetwork) => this.networks.isEffective(network);
    return this.evm ? openCryptoPayEvmNetworks(effective, this.evm.environment) : [];
  }

  /** Whether a network pays a link here: an EVM network by {@link evmNetworks}, any other one while it is effective. */
  private networkOn(network: WalletNetwork): boolean {
    return isEvmNetworkId(network) ? this.evmNetworks.includes(network) : this.networks.isEffective(network);
  }

  private view(row: OpenCryptoPayRow): OpenCryptoPayView {
    return paymentView(row, this.now(), (network) => this.networkOn(network));
  }

  /** The payment of the account; 404 `OpenCryptoPayNotFound` for an unknown id or another account's. */
  private async read(accountId: string, id: string): Promise<OpenCryptoPayRow> {
    const row = await this.store.payment(accountId, id);
    if (!row) {
      throw walletError(404, 'OpenCryptoPayNotFound');
    }
    return row;
  }

  private async open(accountId: string, link: string, seen: SeenOffer | null): Promise<OpenCryptoPayView> {
    const id = await this.store.create(accountId, link, seen, OPEN_CRYPTO_PAY_LIMITS.maxPending);
    if (!id) {
      throw walletError(429, 'OpenCryptoPayRateLimited');
    }
    return this.view(await this.read(accountId, id));
  }

  /**
   * Opens a payment for what was scanned; the sync service reads the link. The codes of the destination check answer
   * what is no OpenCryptoPay link of a listed DFX API host: 400 `DestinationUnrecognized` and `DestinationUnsupported`
   * (`readDfxTarget`), the latter also for a plain LNURL-pay of DFX. 429 `OpenCryptoPayRateLimited` while the account has
   * its maximum of payments not read yet.
   */
  async create(accountId: string, input: string): Promise<OpenCryptoPayView> {
    const target = readDfxTarget(input, this.hosts);
    if (!openCryptoPayTarget(target.url)) {
      throw WalletErrors.destinationUnsupported();
    }
    return this.open(accountId, target.url.toString(), null);
  }

  /**
   * The payment; with `waitSeconds` (at most `maxWaitSeconds`), waits on the database while the sync service has
   * something to answer ({@link OPEN_CRYPTO_PAY_WAITING}), until the time is up or the client has gone.
   */
  async payment(accountId: string, id: string, waitSeconds = 0, signal?: { aborted: boolean }) {
    const deadline = this.now() + Math.min(waitSeconds, OPEN_CRYPTO_PAY_LIMITS.maxWaitSeconds) * 1000;
    for (;;) {
      const view = this.view(await this.read(accountId, id));
      if (!OPEN_CRYPTO_PAY_WAITING.has(view.status) || this.now() >= deadline || signal?.aborted) {
        return view;
      }
      await this.sleep(OPEN_CRYPTO_PAY_LIMITS.pollIntervalMs);
    }
  }

  /**
   * Reads the link again for a new quote: a new payment that knows what the user saw (`amountChanged`). One the sync
   * service still works on is answered as it is. 409 `OpenCryptoPayUnresolved` once it is paid or may be.
   */
  async renew(accountId: string, id: string): Promise<OpenCryptoPayView> {
    const row = await this.read(accountId, id);
    const { status } = paymentState(row, this.now());
    if (OPEN_CRYPTO_PAY_STANDING.has(status)) {
      throw walletError(409, 'OpenCryptoPayUnresolved');
    }
    return status === 'resolving' || status === 'selecting'
      ? this.view(row)
      : this.open(accountId, row.link, seenBy(row));
  }

  /**
   * Chooses the way of paying, or another one as long as nothing was submitted; choosing the same one again changes
   * nothing. A Lightning payment gets an LNURL lookup of the link at the offered amount, and keeps it: only a failed one,
   * which has no invoice to pay, is replaced when Lightning is chosen again, also while Lightning still is the chosen way.
   * A Bitcoin payment is activated by the sync service. 409 `OpenCryptoPayMethodUnavailable` for a way the link does not offer or that cannot be used now.
   */
  async select(accountId: string, id: string, methodId: string): Promise<OpenCryptoPayView> {
    const row = await this.read(accountId, id);
    this.assertPayable(row);
    const view = this.view(row);
    if (view.methods.find((offered) => offered.id === methodId)?.available !== true) {
      throw walletError(409, 'OpenCryptoPayMethodUnavailable');
    }
    const needsLookup =
      openCryptoPayMethod(methodId, this.bitcoinNetwork)?.flow === 'lnurlLookup' &&
      (row.lookupId === null || row.lookupError !== null);
    if (row.selectedMethod === methodId && !needsLookup) {
      return view;
    }
    const lookupId = needsLookup ? await this.lookUp(accountId, row, methodId) : null;
    const chosen = await this.store.select(accountId, id, row.selectedMethod, methodId, lookupId);
    const current = await this.read(accountId, id);
    // Another request changed the payment in between: the same choice is this one's answer, any other is not.
    if (!chosen && current.selectedMethod !== methodId) {
      throw walletError(409, 'OpenCryptoPayNotReady');
    }
    return this.view(current);
  }

  private async lookUp(accountId: string, row: OpenCryptoPayRow, methodId: string): Promise<string> {
    const amountSats = Number(row.offer?.methods.find(({ id }) => id === methodId)?.amount);
    const lookup = await this.lookups.create(
      accountId,
      {
        kind: 'lnurlPay',
        target: row.link,
        address: null,
        amountSats: null,
        seenAmountSats: amountSats,
        // The link may ask for another payment of the same amount by the time the lookup reads it.
        seenPaymentId: keyOf(row).paymentId,
        openCryptoPayId: row.id,
      },
      LNURL_LOOKUP_LIMITS.maxPending,
    );
    if (!lookup) {
      throw walletError(429, 'OpenCryptoPayRateLimited');
    }
    return lookup.id;
  }

  /** Refuses a payment that is paid or may be (409), one whose quote ran out (410), and one not read or ended (409). */
  private assertPayable(row: OpenCryptoPayRow): void {
    const { status } = paymentState(row, this.now());
    if (OPEN_CRYPTO_PAY_STANDING.has(status)) {
      throw walletError(409, 'OpenCryptoPayUnresolved');
    }
    if (status === 'expired') {
      throw walletError(410, 'OpenCryptoPayExpired');
    }
    // A chosen way that failed leaves the others: the offer stands.
    if (row.offerStatus !== 'offered' || row.handover || row.evmHandover) {
      throw walletError(409, 'OpenCryptoPayNotReady');
    }
  }

  /**
   * The activation of the chosen way on an EVM network, and what pays there. 409 `OpenCryptoPayNotReady` when the
   * payment has none, 403 as every route of the network while it is off, 409 `OpenCryptoPayMethodUnavailable` while the
   * network pays no link here.
   */
  private evmWay(row: OpenCryptoPayRow): {
    activation: OpenCryptoPayEvmActivation;
    payments: OpenCryptoPayEvm['payments'];
  } {
    const { activation } = row;
    if (!isEvmActivation(activation)) {
      throw walletError(409, 'OpenCryptoPayNotReady');
    }
    this.networks.assertServed([activation.evm.network]);
    if (!this.evm || !this.networkOn(activation.evm.network)) {
      throw walletError(409, 'OpenCryptoPayMethodUnavailable');
    }
    return { activation, payments: this.evm.payments };
  }

  /**
   * Prepares the payment on an EVM network to the address and amount the provider named (`EvmPayments.prepareHandover`):
   * the client names only the fee. The answer is the payment of the family `evm` (`estimating`, then `prepared` with the
   * transaction to sign); it is read, confirmed and released with the routes of that family. 409 `OpenCryptoPayNotReady`
   * unless a way of an EVM network is chosen and activated, 410 `OpenCryptoPayExpired` once too little of the quote is
   * left to hand a transaction over ({@link handoverEndsAt}).
   */
  async prepareEvm(accountId: string, id: string, fee: EvmFeeChoice) {
    const row = await this.read(accountId, id);
    this.assertPayable(row);
    if (paymentState(row, this.now()).status !== 'ready') {
      throw walletError(409, 'OpenCryptoPayNotReady');
    }
    const { activation, payments } = this.evmWay(row);
    const until = handoverEndsAt(row);
    if (until.getTime() <= this.now()) {
      throw walletError(410, 'OpenCryptoPayExpired');
    }
    const { network, assetId } = activation.evm;
    const minGasPrice = row.offer?.methods.find((offered) => offered.id === row.selectedMethod)?.minFeeRate ?? 0;
    const prepared = await payments.prepareHandover(accountId, network, {
      openCryptoPayId: id,
      key: keyOf(row),
      assetId,
      recipient: activation.address,
      amount: activation.amount,
      fee,
      until,
      minGasPrice: BigInt(Math.ceil(minGasPrice)),
    });
    return { ...prepared, paymentId: id };
  }

  /**
   * Stores the signed transaction of {@link prepareEvm} for the sync service to hand to the provider; this service never
   * broadcasts it. Only the payment that was prepared for the activation of now is taken (404 `PrepareNotFound` for any
   * other one). A repeat answers the stored outcome. 410 `OpenCryptoPayExpired` for a signed transaction after
   * {@link handoverEndsAt}.
   */
  async submitEvm(accountId: string, id: string, dto: EvmSubmitRequestDto, sessionKey?: string) {
    const row = await this.read(accountId, id);
    const key = keyOf(row);
    const { activation, payments } = this.evmWay(row);
    const signed = (dto.transaction ?? null) !== null;
    if (signed && !row.evmHandover && handoverEndsAt(row).getTime() <= this.now()) {
      throw walletError(410, 'OpenCryptoPayExpired');
    }
    const { httpStatus, body } = await payments.submit(accountId, activation.evm.network, dto, sessionKey, {
      openCryptoPayId: id,
      key,
      assetId: activation.evm.assetId,
      recipient: activation.address,
      amount: activation.amount,
    });
    return { httpStatus, body: { ...body, paymentId: id } };
  }

  /**
   * Prepares the Bitcoin payment to the address and amount the provider named (`BitcoinSendService.prepare` with
   * `handover`): the client names neither. 409 `OpenCryptoPayNotReady` unless Bitcoin is chosen and activated,
   * 410 `OpenCryptoPayExpired` once too little of the quote is left to hand a transaction over ({@link handoverEndsAt}).
   */
  async prepare(accountId: string, id: string, request: OpenCryptoPayPrepareRequest) {
    this.networks.assertServed([this.bitcoinNetwork]);
    const row = await this.read(accountId, id);
    this.assertPayable(row);
    const { status } = paymentState(row, this.now());
    const { activation } = row;
    if (status !== 'ready' || row.selectedMethod !== BITCOIN_METHOD_ID || !isBitcoinActivation(activation)) {
      throw walletError(409, 'OpenCryptoPayNotReady');
    }
    if (handoverEndsAt(row).getTime() <= this.now()) {
      throw walletError(410, 'OpenCryptoPayExpired');
    }
    const { addresses, changeAddress, feeRate, feeRateSatPerVb, includeUnconfirmed, bip32Derivation } = request;
    const prepared = await this.bitcoin.prepare(
      accountId,
      this.bitcoinNetwork,
      {
        addresses,
        changeAddress,
        feeRate,
        feeRateSatPerVb,
        includeUnconfirmed,
        bip32Derivation,
        destination: activation.address,
        amount: String(activation.amountSats),
      },
      {
        openCryptoPayId: id,
        key: keyOf(row),
        expiresAt: handoverEndsAt(row),
        minFeeRate: row.offer?.methods.find((offered) => offered.id === BITCOIN_METHOD_ID)?.minFeeRate ?? 0,
      },
    );
    return { ...prepared, paymentId: id };
  }

  /**
   * Stores the signed transaction for the sync service to hand to the provider; this service never broadcasts it. A
   * repeat answers the stored outcome. 410 `OpenCryptoPayExpired` for a signed transaction after {@link handoverEndsAt}.
   */
  async submit(accountId: string, id: string, dto: BitcoinSubmitRequestDto, sessionKey?: string) {
    this.networks.assertServed([this.bitcoinNetwork]);
    const row = await this.read(accountId, id);
    const key = keyOf(row);
    const signed = (dto.transactionHex ?? dto.psbt ?? null) !== null;
    if (signed && !row.handover && handoverEndsAt(row).getTime() <= this.now()) {
      throw walletError(410, 'OpenCryptoPayExpired');
    }
    const { body } = await this.bitcoin.submit(accountId, this.bitcoinNetwork, dto, sessionKey, {
      openCryptoPayId: id,
      key,
      recover: false,
    });
    return { ...body, paymentId: id };
  }

  /**
   * Prepares the transaction that takes the coins of a payment without a known outcome back
   * (`BitcoinSendService.prepareRecovery`). 409 `OpenCryptoPayNotRecoverable` before `recoverableAt`.
   */
  async prepareRecovery(accountId: string, id: string, request: OpenCryptoPayRecoverRequest) {
    this.networks.assertServed([this.bitcoinNetwork]);
    await this.read(accountId, id);
    const { changeAddress, feeRate, feeRateSatPerVb } = request;
    const prepared = await this.bitcoin.prepareRecovery(accountId, this.bitcoinNetwork, id, {
      changeAddress,
      feeRate,
      feeRateSatPerVb,
    });
    return { ...prepared, paymentId: id };
  }

  /** Queues the signed transaction of {@link prepareRecovery}; the sync service broadcasts it as every other one. */
  async submitRecovery(accountId: string, id: string, dto: BitcoinSubmitRequestDto, sessionKey?: string) {
    this.networks.assertServed([this.bitcoinNetwork]);
    const key = keyOf(await this.read(accountId, id));
    const { body } = await this.bitcoin.submit(accountId, this.bitcoinNetwork, dto, sessionKey, {
      openCryptoPayId: id,
      key,
      recover: true,
    });
    return { ...body, paymentId: id };
  }
}
