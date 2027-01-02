import { HttpException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CheckedConfirmation, TransactionConfirmations } from '../bitcoin/transaction-confirmations';
import { WalletErrorDetails, WalletErrors, walletError } from '../common/wallet-error';
import { WalletEnvironment, parseEnvironment } from '../config/environment';
import type { Queryable } from '../database/read-snapshot';
import type { EvmConfirmationTarget } from '../passkey/transaction-confirmation';
import { evmAction } from './actions';
import type { EvmSpend } from './actions/evm-action';
import type { EvmTransferParams } from './actions/transfer';
import { readEvmAddress } from './evm-address';
import type { EvmFeeChoice, EvmPayment } from './evm-api.types';
import { paymentPrice, replacementPrice } from './evm-fees';
import type { Hex } from './evm-hex';
import { EVM_HEAD_STALE_SECONDS, EVM_NETWORKS, EvmNetworkId, evmChainId } from './evm-networks';
import { EvmBalanceUnread, EvmFunds, availableOf, missingFunds, spendsOf } from './evm-payment';
import { ceilingOf, fieldsOf, nativeAssetOf, paymentAnswer } from './evm-payment-answer';
import { EvmImpossible, decisiveOf, possibleOf, unsentAnswer } from './evm-payment-states';
import { EvmPaymentRow, EvmPaymentStore, EvmPaymentTransaction } from './evm-payment.store';
import type { EvmPrepareRequestDto, EvmSubmitRequestDto } from './evm-payment.dto';
import { EvmReadStore } from './evm-read.store';
import { EvmSignedTransaction, decodeSigned, isSameTransaction } from './evm-transaction';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AMOUNT = /^[1-9][0-9]{0,77}$/;
/** A head or fees that were not confirmed for this long are not paid with. */
export const STALE_SECONDS = EVM_HEAD_STALE_SECONDS;
const CONFIRMATION_REFUSALS = ['TransactionConfirmationRequired', 'TransactionConfirmationInvalid'];

/** The answer of a submit: 202 while the payment is `queued`, else 200. */
export type EvmSubmitResult = { httpStatus: 200 | 202; body: EvmPayment };

/** What a prepare needs of the address: where it is, and the prices of now. */
type Spending = { address: Hex; fees: Awaited<ReturnType<EvmReadStore['fees']>>; isListed: boolean };

/**
 * The payments of the EVM networks (docs/evm-foundation.md, section 9), from the database only: the sync service
 * estimates and sends them. `prepare` is the one way every action takes; what is special to a transfer is in
 * {@link prepareTransfer}.
 */
@Injectable()
export class EvmPayments {
  private readonly environment: WalletEnvironment;

  constructor(
    private readonly store: EvmPaymentStore,
    private readonly reads: EvmReadStore,
    private readonly confirmations: TransactionConfirmations,
    config: ConfigService,
  ) {
    this.environment = parseEnvironment(config.get('ENVIRONMENT'));
  }

  /** Prepares the payment of an asset of the registry to an address. */
  async prepareTransfer(accountId: string, network: EvmNetworkId, dto: EvmPrepareRequestDto): Promise<EvmPayment> {
    const recipient = readEvmAddress(dto.recipient);
    // What is sent to the contract of a token is lost.
    if (recipient === null || (await this.reads.tokenOf(network, recipient)) !== null) {
      throw WalletErrors.destinationEvmAddressInvalid();
    }
    const isMax = dto.max === true;
    if (isMax ? dto.amount !== undefined : !AMOUNT.test(dto.amount ?? '')) {
      throw WalletErrors.evmAmountInvalid();
    }
    const spending = await this.spending(accountId, network, dto.assetId);
    if (!spending.isListed) {
      throw walletError(400, 'AssetUnsupported');
    }
    if (recipient === spending.address && dto.allowOwnDestination !== true) {
      throw walletError(422, 'DestinationIsOwnAddress');
    }
    const params: EvmTransferParams = { assetId: dto.assetId, recipient, amount: isMax ? null : dto.amount };
    return this.prepare(accountId, network, { action: 'transfer', params, fee: dto.fee }, spending);
  }

  /** Prepares any action: checks the funds without the fee, takes the nonce and asks for the estimate. */
  private async prepare(
    accountId: string,
    network: EvmNetworkId,
    { action, params, fee }: { action: string; params: unknown; fee: EvmFeeChoice },
    { address, fees }: Spending,
  ): Promise<EvmPayment> {
    const prepareId = await this.store.underLock(network, address, async (payments) => {
      // Under the lock too: another payment of the address can have been queued before it was free.
      assertAffordable(await payments.funds(), action, params);
      const unresolved = await payments.unresolved(accountId);
      if (unresolved !== null) {
        throw walletError(409, 'PaymentUnresolved', { prepareId: unresolved });
      }
      await payments.release(accountId);
      return payments.prepare(accountId, {
        kind: 'payment',
        replacesId: null,
        nonce: await payments.freeNonce(),
        version: 0,
        action,
        params,
        type: EVM_NETWORKS[network].transactionType,
        price: paymentPrice(EVM_NETWORKS[network], fees, fee),
      });
    });
    return this.answer(network, await this.store.payment(accountId, network, prepareId));
  }

  /**
   * Prepares the next version of a sent payment: the same again with higher fees, or nothing to the own address. A payment
   * of everything there is of the native coin has nothing else to pay the higher fee from, so its amount becomes less.
   */
  async replace(
    accountId: string,
    network: EvmNetworkId,
    prepareId: string,
    kind: 'speedUp' | 'cancel',
    fee: EvmFeeChoice,
  ): Promise<EvmPayment> {
    const found = UUID.test(prepareId) ? await this.store.payment(accountId, network, prepareId) : null;
    if (found === null) {
      throw walletError(404, 'PaymentNotFound');
    }
    assertPossible(found, kind);
    const { fees } = await this.spending(accountId, network, null);
    const replacementId = await this.store.underLock(network, found.from, async (payments) => {
      // Again under the lock: another version can have been queued meanwhile.
      const payment = await payments.payment(accountId, prepareId);
      assertPossible(payment, kind);
      const { versions } = payment;
      const before = versions[versions.length - 1];
      // The payment that was sent first has its completed action. The one that is named can be a replacement without one:
      // it is not estimated yet, or its estimate was refused.
      const first = payment.replacesId === null ? payment : await payments.payment(accountId, payment.replacesId);
      const handler = evmAction(first.action);
      const isLeftByFee = handler.leavesFee(handler.parse(first.params), nativeAssetOf(EVM_NETWORKS[network]));
      await payments.release(accountId);
      return payments.prepare(accountId, {
        kind,
        replacesId: first.id,
        nonce: payment.nonce,
        version: versions.length,
        action: payment.action,
        // Of everything there is, the higher fee leaves less: the estimate says how much. Any other amount stays.
        params: kind === 'speedUp' && isLeftByFee ? first.params : first.result,
        type: payment.type,
        price: replacementPrice(EVM_NETWORKS[network], fees, fee, {
          maxFee: BigInt(before.maxFee),
          priorityFee: before.priorityFee === null ? null : BigInt(before.priorityFee),
        }),
      });
    });
    return this.answer(network, await this.store.payment(accountId, network, replacementId));
  }

  /** The state of a payment. 503 `ChainSyncStale` for one whose estimate did not come in time. */
  async payment(accountId: string, network: EvmNetworkId, prepareId: string): Promise<EvmPayment> {
    const row = await this.stored(accountId, network, prepareId);
    if (row.live && row.overdue) {
      throw WalletErrors.evmChainSyncStale();
    }
    return this.answer(network, row);
  }

  /** The signed payments of the account, for the account route, as the snapshot `db` has them. */
  async outgoing(accountId: string, network: EvmNetworkId, db?: Queryable): Promise<EvmPayment[]> {
    return (await this.store.outgoing(accountId, network, db)).map((row) => this.answer(network, row));
  }

  /** Whether the account waits for a payment before it can start another one: of all its payments, not of a page. */
  unresolved(accountId: string, network: EvmNetworkId, db?: Queryable): Promise<boolean> {
    return this.store.unresolved(accountId, network, db);
  }

  /** Releases a payment that was not submitted. */
  async release(accountId: string, network: EvmNetworkId, prepareId: string): Promise<void> {
    const { from } = await this.stored(accountId, network, prepareId);
    await this.store.underLock(network, from, async (payments) => {
      const row = await payments.payment(accountId, prepareId);
      if (row?.submitted) {
        throw walletError(409, 'PrepareAlreadySubmitted');
      }
      await payments.end(prepareId);
    });
  }

  /** The payment a confirmation is begun for: one that waits for its signature. */
  async confirmationTarget(
    accountId: string,
    network: EvmNetworkId,
    prepareId: string,
  ): Promise<EvmConfirmationTarget> {
    const row = await this.stored(accountId, network, prepareId);
    if (row.submitted) {
      throw walletError(409, 'PrepareAlreadySubmitted');
    }
    if (!row.live) {
      throw unsent(row, walletError(410, 'PrepareExpired'));
    }
    if (row.state !== 'prepared') {
      // Nothing to sign: the estimate is still open, or refused the payment.
      throw unsent(row, walletError(404, 'PrepareNotFound'));
    }
    return targetOf(network, row);
  }

  /**
   * Queues a signed payment that is exactly the prepared one, signed by the address of the account and confirmed. A
   * repeat answers the state of the payment, also with another valid signature: the first one counts.
   */
  async submit(
    accountId: string,
    network: EvmNetworkId,
    dto: EvmSubmitRequestDto,
    sessionKey: string | undefined,
  ): Promise<EvmSubmitResult> {
    const { prepareId, transaction } = dto;
    const row = await this.stored(accountId, network, prepareId);
    if (transaction === undefined || transaction === null) {
      return this.outcome(accountId, network, row);
    }
    const signed = this.checked(network, row, transaction.toLowerCase() as Hex);
    if (row.submitted) {
      return this.submitted(network, row);
    }
    if (!row.live) {
      throw unsent(row, walletError(410, 'PrepareExpired'));
    }
    let confirmed: CheckedConfirmation | null;
    try {
      confirmed = await this.confirmations.check(accountId, sessionKey, targetOf(network, row), dto.confirmation);
    } catch (error) {
      if (!isConfirmationRefusal(error)) {
        throw error;
      }
      // An earlier attempt of the same submit can have queued the payment and used up the confirmation meanwhile.
      const now = await this.stored(accountId, network, prepareId);
      if (now.submitted) {
        return this.submitted(network, now);
      }
      throw unsent(now, error);
    }
    await this.store.underLock(network, row.from, async (payments) => {
      const now = await payments.payment(accountId, prepareId);
      if (now === null) {
        throw WalletErrors.evmPrepareNotFound();
      }
      if (now.submitted) {
        return;
      }
      if (!now.live) {
        throw unsent(now, walletError(410, 'PrepareExpired'));
      }
      await this.assertFree(accountId, payments, now);
      const { hash } = signed;
      const feeCeiling = ceilingOf(now);
      // The estimate checked them too, but what the address holds can have become less since, also without a nonce of its
      // own: somebody with an allowance can move a token.
      const missing = lackOf(await payments.funds(now.nonce), () => ({
        spends: spendsOf(now.kind, now.action, now.result),
        fee: feeCeiling,
      }));
      if (missing !== null) {
        throw unsent(now, missing);
      }
      const raw = transaction.toLowerCase() as Hex;
      await payments.queue(accountId, now, { hash, raw, feeCeiling }, confirmed).catch((error) => {
        throw isConfirmationRefusal(error) ? unsent(now, error) : error;
      });
    });
    return this.submitted(network, await this.stored(accountId, network, prepareId));
  }

  /** Refuses a payment that cannot be queued anymore, because of another one of the account or of the address. */
  private async assertFree(accountId: string, payments: EvmPaymentTransaction, row: EvmPaymentRow): Promise<void> {
    if (row.kind === 'payment') {
      const unresolved = await payments.unresolved(accountId);
      if (unresolved !== null) {
        throw walletError(409, 'PaymentUnresolved', { prepareId: unresolved });
      }
    } else if (unsentAnswer(row.kind, row.versions) === 'overtaken') {
      // "Cannot be sped up" would not say that the nonce of the payment was used without it.
      throw unsent(row, walletError(409, 'NonceTaken'));
    } else {
      assertPossible(row, row.kind);
    }
    if (await payments.isNonceTaken(row)) {
      // For a replacement the nonce is that of its payment, which can be the one that used it.
      throw unsent(row, walletError(409, 'NonceTaken'));
    }
  }

  /** The signed transaction, once it is the prepared one and its signature is that of the address. */
  private checked(network: EvmNetworkId, row: EvmPaymentRow, raw: Hex): EvmSignedTransaction {
    let signed: EvmSignedTransaction;
    try {
      signed = decodeSigned(raw);
    } catch {
      throw unsent(row, walletError(422, 'TransactionMismatch'));
    }
    if (row.state !== 'prepared' || !isSameTransaction(signed.fields, fieldsOf(row, this.chainId(network)))) {
      throw unsent(row, walletError(422, 'TransactionMismatch'));
    }
    if (signed.from !== row.from) {
      throw unsent(row, walletError(422, 'SignatureInvalid'));
    }
    return signed;
  }

  /**
   * The answer of a submit without a signed transaction: the outcome of an earlier one. Without one the payment is ended
   * now, so an attempt that is still on its way cannot queue it after this answer.
   */
  private async outcome(accountId: string, network: EvmNetworkId, row: EvmPaymentRow): Promise<EvmSubmitResult> {
    if (!row.submitted) {
      await this.store.underLock(network, row.from, async (payments) => {
        const now = await payments.payment(accountId, row.id);
        if (now?.live && !now.submitted) {
          await payments.end(row.id);
        }
      });
    }
    const now = row.submitted ? row : await this.stored(accountId, network, row.id);
    if (!now.submitted) {
      throw unsent(now, row.live ? walletError(409, 'PaymentNotSubmitted') : walletError(410, 'PrepareExpired'));
    }
    return this.submitted(network, now);
  }

  private submitted(network: EvmNetworkId, row: EvmPaymentRow): EvmSubmitResult {
    if (row.status === 'rejected') {
      // "The payment before is still on its way" is not all of it when this very transaction is on its way too.
      throw row.same.length === 0 && unsentAnswer(row.kind, row.versions) === 'inProgress'
        ? WalletErrors.evmReplacementRejected()
        : unsent(row, WalletErrors.evmBroadcastRejected());
    }
    return { httpStatus: row.status === 'queued' ? 202 : 200, body: this.answer(network, row) };
  }

  private async stored(accountId: string, network: EvmNetworkId, prepareId: string): Promise<EvmPaymentRow> {
    // Any other text can never name a payment.
    const row = UUID.test(prepareId) ? await this.store.payment(accountId, network, prepareId) : null;
    if (row === null) {
      // It can have been a replacement that was deleted a day after its end, so nothing is said of its payment.
      throw WalletErrors.evmPrepareNotFound();
    }
    return row;
  }

  /** The address of the account and the fees, both as new as a payment needs them. */
  private async spending(accountId: string, network: EvmNetworkId, assetId: string | null): Promise<Spending> {
    const { address, headAgeSeconds, feeAgeSeconds, chainNonce, isListed } = await this.store.context(
      accountId,
      network,
      assetId,
    );
    if (address === null) {
      throw walletError(409, 'AddressNotRegistered');
    }
    if (headAgeSeconds === null || headAgeSeconds > STALE_SECONDS) {
      throw WalletErrors.evmChainSyncStale();
    }
    if (feeAgeSeconds === null || feeAgeSeconds > STALE_SECONDS) {
      throw walletError(503, 'FeeEstimatesStale');
    }
    if (chainNonce === null) {
      throw walletError(409, 'AccountSyncPending');
    }
    return { address, fees: await this.reads.fees(network), isListed };
  }

  private chainId(network: EvmNetworkId): bigint {
    return evmChainId(EVM_NETWORKS[network], this.environment);
  }

  private answer(network: EvmNetworkId, row: EvmPaymentRow): EvmPayment {
    return paymentAnswer(row, EVM_NETWORKS[network], this.chainId(network));
  }
}

const targetOf = (network: EvmNetworkId, { id, signingHash }: EvmPaymentRow): EvmConfirmationTarget => ({
  kind: 'evm-payment',
  network,
  prepareId: id,
  signingHash,
});

const isConfirmationRefusal = (error: unknown): error is HttpException =>
  error instanceof HttpException && CONFIRMATION_REFUSALS.includes(codeOf(error));

const codeOf = (error: HttpException): string => (error.getResponse() as { code?: string }).code;

/** What an error says is missing of which asset; nothing for any other error. */
function fundsIn(error: HttpException): WalletErrorDetails {
  const { assetId, required, available, missing } = error.getResponse() as WalletErrorDetails;
  return assetId === undefined ? {} : { assetId, required, available, missing };
}

/** The error of each code of `evm-payment-states.ts`. */
const IMPOSSIBLE: Record<EvmImpossible, () => HttpException> = {
  PaymentNotBroadcast: () => WalletErrors.evmPaymentNotBroadcast(),
  CancelPending: () => walletError(409, 'CancelPending'),
  PaymentBeingChecked: () => walletError(409, 'PaymentBeingChecked'),
  PaymentInBlock: () => walletError(409, 'PaymentInBlock'),
  CancellationInBlock: () => walletError(409, 'CancellationInBlock'),
  PaymentAlreadyConfirmed: () => walletError(409, 'PaymentAlreadyConfirmed'),
  PaymentConfirmed: () => walletError(409, 'PaymentConfirmed'),
  PaymentReverted: () => walletError(409, 'PaymentReverted'),
  PaymentCancelled: () => WalletErrors.evmPaymentCancelled(),
  SpeedUpNotPossible: () => walletError(409, 'SpeedUpNotPossible'),
  PaymentNotCancellable: () => walletError(409, 'PaymentNotCancellable'),
};

/**
 * The error of a version that was not sent. `plain` says that nothing was sent or left the wallet, so it goes out only
 * when no other version of the payment, and no other payment with the very same transaction, says otherwise
 * ({@link unsentAnswer}, {@link decisiveOf}); every such error is made here.
 */
function unsent(row: Pick<EvmPaymentRow, 'kind' | 'versions' | 'same'>, plain: HttpException): HttpException {
  const answer = unsentAnswer(row.kind, decisiveOf(row));
  switch (answer) {
    case 'nothingSent':
      return plain;
    case 'inProgress':
      return walletError(plain.getStatus(), codeOf(plain), { ...fundsIn(plain), reason: 'evmPaymentInProgress' });
    case 'overtaken':
      return walletError(plain.getStatus(), codeOf(plain), { ...fundsIn(plain), reason: 'evmPaymentOvertaken' });
    default:
      return IMPOSSIBLE[answer]();
  }
}

/** Refuses an action its funds do not cover, without the fee, which only the estimate knows. */
function assertAffordable(funds: EvmFunds, action: string, params: unknown): void {
  const handler = evmAction(action);
  const { nativeAssetId } = funds;
  const missing = lackOf(funds, (available) => {
    // Only what it spends is looked at here; the sync service builds the call.
    const { result } = handler.build(handler.parse(params), {
      nativeAssetId,
      contractOf: () => null,
      available,
      fee: 0n,
    });
    return { spends: handler.spends(result), fee: 0n };
  });
  if (missing !== null) {
    throw missing;
  }
}

/** Why these funds do not cover what is to be spent, as the error that says it; null when they do. */
function lackOf(
  funds: EvmFunds,
  spending: (available: (assetId: string) => bigint) => { spends: readonly EvmSpend[]; fee: bigint },
): HttpException | null {
  const { nativeAssetId } = funds;
  const available = availableOf(funds);
  try {
    const { spends, fee } = spending(available);
    const missing = missingFunds(spends, fee, { nativeAssetId, available });
    if (missing === null) {
      return null;
    }
    const { code, ...details } = missing;
    return code === 'InsufficientFunds'
      ? walletError(422, 'InsufficientFunds', details)
      : walletError(422, 'InsufficientFundsForFee', details);
  } catch (error) {
    if (error instanceof EvmBalanceUnread) {
      return walletError(409, 'AccountSyncPending');
    }
    throw error;
  }
}

function assertPossible({ versions, status }: EvmPaymentRow, kind: 'speedUp' | 'cancel'): void {
  const answer = possibleOf(versions, status === 'rejected')[kind];
  if (answer.possible === false) {
    throw IMPOSSIBLE[answer.reason]();
  }
}
