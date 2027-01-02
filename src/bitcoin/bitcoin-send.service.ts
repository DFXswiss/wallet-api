import { HttpException, Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'node:crypto';
import { walletError, WalletErrorReason, WalletErrors } from '../common/wallet-error';
import { WalletFeatures } from '../config/wallet-features';
import { Queryable } from '../database/read-snapshot';
import { PaymentFiat, PriceValueService } from '../prices/price-value.service';
import {
  BitcoinPreparedInput,
  BitcoinPreparedOutput,
  PrepareEndReason,
} from '../entities/bitcoin-prepared-payment.entity';
import type { OpenCryptoPayKey } from '../open-crypto-pay/open-crypto-pay-guard';
import {
  CHECK_LOCK_TIMEOUT_MS,
  MAX_PAYMENT_VERSIONS,
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
  MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
  MAX_SPENDABLE_OUTPUTS_READ,
  PREPARE_EXPIRES_AT,
} from './bitcoin-limits';
import {
  BitcoinNetwork,
  DecodedAddress,
  DUST_THRESHOLD,
  decodeDestination,
  decodeWalletAddress,
  decodeWalletAddresses,
} from './bitcoin-network';
import { AMOUNT_PATTERN, BitcoinPrepareRequestDto, BitcoinPrepareResponseDto } from './bitcoin-prepare.dto';
import {
  BitcoinSendStore,
  CancelCandidate,
  ChainTip,
  OutgoingRow,
  OutgoingStatus,
  OutState,
  ParentTransaction,
  PreparedOutgoingRow,
  PreparedRow,
  SpendTransaction,
  SpendableOutput,
  WatchedStatus,
} from './bitcoin-send.store';
import { cancellationState, cancelRefusal, replacementFee, vsizeOf } from './bitcoin-cancel';
import type { SwapTargets } from '../swap/payment-swap';
import { PaymentSwap, assertSwapOffered, parsePaymentSwap, storedSwap } from '../swap/payment-swap';
import { SWAP_NETWORKS } from '../swap/swap-networks';
import { SwapService } from '../swap/swap.service';
import { BitcoinSale, parseSale, storedSale } from './bitcoin-sale';
import type { HistoryView, UtxoView } from './account-view';
import {
  Rate,
  SpeedUpParents,
  childInputs,
  historyAncestryUnknown,
  historyTooManyAncestors,
  historyWithSpeedUp,
  packageRate,
  reachedPackageRate,
  parentStateRefusal,
  paysOneOf,
  planChildPaysForParent,
  planSpeedUp,
  signalsReplaceability,
  speedUpRefusal,
  speedUpView,
  versionChain,
} from './bitcoin-speed-up';
import {
  BitcoinChildPaysForParentRequestDto,
  BitcoinChildPaysForParentResponseDto,
  BitcoinSpeedUpPrepareResponseDto,
  BitcoinSpeedUpRequestDto,
} from './bitcoin-speed-up.dto';
import {
  BitcoinCancelPrepareResponseDto,
  BitcoinCancelRequestDto,
  BitcoinOutgoingDto,
  BitcoinSubmitRequestDto,
  BitcoinSubmitResponseDto,
} from './bitcoin-submit.dto';
import {
  CoinSelection,
  CoinSelectionRequest,
  MAX_INPUTS,
  MAX_MONEY_SATS,
  P2WPKH_SPEND,
  SelectableUtxo,
  compareUtxos,
  estimateVsize,
  leastVsize,
  selectCoins,
} from './coin-selection';
import {
  FEE_RATE_CHOICES,
  FEE_RATE_STEP_SAT_PER_VB,
  FeeRateLimits,
  FeeRates,
  belowRelayFee,
  MAX_FEE_RATE_SAT_PER_VB,
  customFeeRateLimits,
  feeForVsize,
  feeRateOf,
  feeRatesFromEstimates,
  isValidFeeRate,
  rejectionReason,
} from './fee-estimates';
import { MAX_INDEX_LAG_BLOCKS, MAX_TIP_AGE_MS } from './chain/chain-account';
import { chainNetwork } from './chain/chain-networks';
import { parseImportId } from './chain/wallet-selector';
import { StoredDerivation, paymentDerivations } from './hardware-wallet';
import { MAX_ANCESTOR_COUNT, MempoolAncestor, PackageFee, packageFeeDeficit } from './package-fee';
import { Bip32Derivation, FINAL_SEQUENCE, RBF_SEQUENCE, buildUnsignedPayment } from './psbt-builder';
import {
  MAX_PREVIOUS_TRANSACTION_BYTES,
  ParsedTransaction,
  PreparedPrevout,
  extractFromPsbt,
  hasValidP2wpkhSignatures,
  isSignedP2wpkh,
  outpointKey,
  parseRawTransaction,
  parseTransactionHex,
} from './raw-transaction';
import { BitcoinConfirmationTarget, CheckedConfirmation, TransactionConfirmations } from './transaction-confirmations';
import { P2WSH_MULTISIG_SPEND, REQUIRED_SIGNATURES } from './ultra/ultra-psbt';

// The tip row must be at most MAX_TIP_AGE_MS old and the index at most MAX_INDEX_LAG_BLOCKS behind its node; more,
// and its outputs may already be spent. The read routes use the same limits for `complete`.
export { MAX_INDEX_LAG_BLOCKS, MAX_TIP_AGE_MS };

/** Whether the stored chain tip is missing or beyond these limits: every prepare, check and submit refuses then. */
function chainSyncStale(tip: ChainTip | undefined): boolean {
  return (
    !tip ||
    tip.ageMs > MAX_TIP_AGE_MS ||
    (tip.nodeHeight !== null && tip.nodeHeight - tip.height > MAX_INDEX_LAG_BLOCKS)
  );
}

/** Fee estimates must be at most this old (docs/sync-migration-plan.md, 1.4). */
export const MAX_FEE_AGE_MS = 2 * 60_000;

/** `Retry-After` of the answers that wait for the sync service, in seconds. */
export const SYNC_RETRY_AFTER_SECONDS = 5;

/** The answers after which the client tries again later; they carry `Retry-After` unless their reason is final. */
export const RETRY_LATER_CODES: ReadonlySet<string> = new Set([
  'AccountSyncPending',
  'ChainSyncStale',
  'FeeEstimatesStale',
  'SpendLockBusy',
  'PaymentUnresolved',
]);

/**
 * 409 `PaymentUnresolved` naming the account's queued payment, and the OpenCryptoPay payment it belongs to when it does;
 * the DFX Ultra routes answer it the same way. With `reason` `alreadySent` the row is the payment that sent exactly the
 * transaction asked for ({@link refuseSentAgain}).
 */
export function paymentUnresolved(row: Pick<OutgoingRow, 'prepareId' | 'openCryptoPayId'>, reason?: 'alreadySent') {
  return walletError(409, 'PaymentUnresolved', {
    prepareId: row.prepareId ?? undefined,
    ...openCryptoPayOf(row),
    ...(reason ? { reason } : {}),
  });
}

/** Whether an answer carries `Retry-After`: its code is one of {@link RETRY_LATER_CODES} and its reason not final. */
export function isRetryLater(body: { code?: string; retryable?: boolean }): boolean {
  return RETRY_LATER_CODES.has(body.code as string) && body.retryable !== false;
}

/** `openCryptoPayId` of an outgoing transaction that pays an OpenCryptoPay payment or takes its coins back; else nothing. */
function openCryptoPayOf(row: Pick<OutgoingRow, 'openCryptoPayId'>): { openCryptoPayId?: string } {
  return row.openCryptoPayId ? { openCryptoPayId: row.openCryptoPayId } : {};
}

/**
 * How far the transaction `txid` got when a submit of it must queue nothing: it is queued, out, in a block, or replaced by
 * a version in a block (`SpendTransaction.outState`), through any prepared payment. It is the same payment then, not a
 * new one: a second outbox row of it could be refused at once and invite a new payment while the first one can still be in
 * a block. Null when it is nowhere, or when the node refused it after it had taken it: then it can be sent again.
 */
export async function sentState(spend: SpendTransaction, txid: string): Promise<OutState | null> {
  const out = await spend.outState(txid);
  return out === 'rejected' ? null : out;
}

/**
 * Refuses a prepare that built exactly the transaction `txid` that is queued or out already ({@link sentState}): 409
 * `PaymentUnresolved` naming that payment, whose status `submit` of its id answers. Its coins can be free although it is
 * out (`inFlightSql`), and a prepare with the same coins, outputs and fee is that payment, not a new one. Every prepare
 * calls it under the spend lock before it stores its payment; another amount, fee or destination passes. Once it was sent
 * the answer has the `reason` `alreadySent`, whose sentence says that it is out and names a speed-up or a cancellation,
 * never a new payment or a higher fee: a prepare can take other coins, and then both would be made. While it is only
 * queued the plain one asks to wait, which ends.
 */
export async function refuseSentAgain(spend: SpendTransaction, walletAccountId: string, txid: string): Promise<void> {
  const state = await sentState(spend, txid);
  if (state !== null) {
    const row = (await spend.sentAs(txid, walletAccountId)) ?? { prepareId: null };
    throw paymentUnresolved(row, state === 'queued' ? undefined : 'alreadySent');
  }
}

/**
 * 410 `PrepareExpired`: the prepared payment can no longer be sent, with its cause as `reason` when it is known
 * (docs/payment-lifecycle.md, "What ends a prepared payment"). Never because time passed, but for a payment the provider
 * of OpenCryptoPay broadcasts: that one ends with the provider's quote, without a `reason`. The DFX Ultra routes answer
 * it the same way. For a transaction that was to replace a payment (`replacesTxid`) the sentence invites no new payment:
 * the payment it was to replace is out (`REPLACEMENT_NOT_SENT`).
 */
export function prepareEnded(reason: WalletErrorReason | null, payment: { replacesTxid?: string | null } = {}) {
  return walletError(410, 'PrepareExpired', reason === null ? {} : { reason }, Boolean(payment.replacesTxid));
}

/**
 * The fee and the vsize of the stuck cancellation or recovery of a payment that its next version must outbid
 * (`stuckSql` of the store), or undefined without one. It pays more than the payment, so what outbids it outbids both.
 */
function stuckVersion(payment: { stuckFee: string | null; stuckRawHex: string | null }): Rate | undefined {
  if (payment.stuckFee === null || payment.stuckRawHex === null) {
    return undefined;
  }
  return { fee: Number(payment.stuckFee), vsize: signedVsizeOf(payment.stuckRawHex) };
}

/** The vsize of a signed transaction (hex). */
function signedVsizeOf(rawHex: string): number {
  return vsizeOf(rawHex.length / 2, parseRawTransaction(Buffer.from(rawHex, 'hex')).withoutWitness.length);
}

/** The payment a check answered, or its refusal thrown, now that the transaction it was decided in is over. */
function ofCheck(result: PreparedRow | HttpException): PreparedRow {
  if (result instanceof HttpException) {
    throw result;
  }
  return result;
}

/** The wallet error code of a refusal, undefined for every other error. */
function codeOf(error: unknown): unknown {
  return error instanceof HttpException ? (error.getResponse() as { code?: unknown }).code : undefined;
}

/** Outgoing transactions that became final within this time stay in the account view. */
export const OUTGOING_RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/** Outgoing transactions in one account view. */
export const MAX_OUTGOING_IN_VIEW = 50;
/**
 * Sales, and swaps, an account answer reads for the `sale` and `swap` of its history rows (README.md "Sales", "Swap"): at
 * least as many as history rows it answers at most ({@link MAX_HISTORY_LIMIT}), so every such row finds its own.
 */
export const MAX_SALES_IN_VIEW = 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A txid as the outbox stores it: 64 lowercase hex characters. */
const TXID_PATTERN = /^[0-9a-f]{64}$/;

/** A selected input with the script of its wallet address (and, for a hardware wallet, the derivation of its key). */
type SpentInput = { txid: string; vout: number; value: number; script: Uint8Array; derivation?: Bip32Derivation };

/** Previous transactions read for one prepare, by txid. */
type PreviousTransactions = Map<string, ParsedTransaction>;

export type SubmitResult = { httpStatus: 200 | 202; body: BitcoinSubmitResponseDto };

/**
 * An OpenCryptoPay payment prepared for the provider to broadcast (feature `openCryptoPay`, README.md "OpenCryptoPay"):
 * the amount and address the provider named are the destination of the request.
 */
export type HandoverPrepare = {
  openCryptoPayId: string;
  key: OpenCryptoPayKey;
  /** Until when it may be handed over (`handoverEndsAt`): the prepared payment does not outlive it. */
  expiresAt: Date;
  /** The lowest fee rate the provider takes, sat/vB; 0 when it names none. */
  minFeeRate: number;
};

/** The submit of an OpenCryptoPay payment, or of the transaction that takes its coins back (`recover`). */
export type OpenCryptoPaySubmit = { openCryptoPayId: string; key: OpenCryptoPayKey; recover: boolean };

/**
 * Inputs of a payment the provider broadcasts. Its signed transaction travels as hex in the query of a GET, and an input
 * takes about 300 characters: 25 of them about 7,600. Measured on 2026-12-31 on the DFX API of `dev`, over HTTP/1.1 and
 * HTTP/2: a request with 15,500 characters of hex reaches the application, one with 16,200 is refused with 431 (16 KiB
 * for the request line and all headers). 25 inputs take half of that, which leaves room for the headers of a proxy.
 */
export const MAX_HANDOVER_INPUTS = 25;

/**
 * The fee rate of a payment the provider broadcasts: at least its lowest rate, in whole steps of
 * {@link FEE_RATE_STEP_SAT_PER_VB}. A chosen speed below it is raised to it; a rate the user typed is never changed, so
 * one below it is refused with 422 `FeeRateOutOfRange`. A lowest rate above {@link MAX_FEE_RATE_SAT_PER_VB}, or that is
 * no number, is never paid: 409 `OpenCryptoPayMethodUnavailable`, before any coin is selected.
 */
export function handoverFeeRate(rate: number, typed: boolean, limits: FeeRateLimits | undefined, minFeeRate: number) {
  if (!Number.isFinite(minFeeRate) || minFeeRate > MAX_FEE_RATE_SAT_PER_VB) {
    throw walletError(409, 'OpenCryptoPayMethodUnavailable');
  }
  const min = Math.ceil(minFeeRate / FEE_RATE_STEP_SAT_PER_VB - 1e-9) / Math.round(1 / FEE_RATE_STEP_SAT_PER_VB);
  if (rate >= min) {
    return rate;
  }
  if (typed) {
    throw walletError(422, 'FeeRateOutOfRange', { min, max: limits?.max ?? MAX_FEE_RATE_SAT_PER_VB });
  }
  return min;
}

/** `max`, or an integer number of sats from 1 to 21 million BTC. Throws 400 `AmountInvalid`. */
export function parseAmount(raw: unknown): number | 'max' {
  if (typeof raw !== 'string' || !AMOUNT_PATTERN.test(raw)) {
    throw walletError(400, 'AmountInvalid');
  }
  if (raw === 'max') {
    return 'max';
  }
  const amount = Number(raw);
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_MONEY_SATS) {
    throw walletError(400, 'AmountInvalid');
  }
  return amount;
}

// The network of a sending route follows the rule of the database read routes (`chainNetwork` of step 3): a known
// Bitcoin network of the environment (`bitcoinBlockchainsOf`), otherwise 404 `EsploraNotConfigured`. A known network
// the sync service does not sync has no tip row and answers 503 `ChainSyncStale`. The spending addresses are decoded
// like the wallet addresses of `account` (`decodeWalletAddresses`).

/** Stored estimates (target blocks to sat/vB); entries that are no positive target with a positive rate are ignored. */
export function storedEstimates(estimates: unknown): Map<number, number> {
  const parsed = new Map<number, number>();
  if (!estimates || typeof estimates !== 'object' || Array.isArray(estimates)) {
    return parsed;
  }
  for (const [key, value] of Object.entries(estimates as Record<string, unknown>)) {
    if (/^[1-9][0-9]{0,4}$/.test(key) && typeof value === 'number' && Number.isFinite(value) && value > 0) {
      parsed.set(Number(key), value);
    }
  }
  return parsed;
}

/** A UTXO with the bytes of its stored previous transaction (without witness; 0 when it is not stored). */
export type BudgetedUtxo = SelectableUtxo & { previousBytes: number };

/**
 * The UTXOs a fixed amount leaves out, by the rule prepare always had: select largest value first; while the previous
 * transactions of the selected inputs exceed `budget`, leave out the selected input with the largest one (the first
 * of equals) and select again. Selecting again only extends the selection with the next UTXOs in value order (the
 * inputs before it could not pay without the one left out), so this keeps the selection and its byte sum and walks
 * the UTXOs once: at most `ordered.length` additions and as many removals, each removal a scan of at most
 * {@link MAX_INPUTS} selected inputs. `ordered` holds the economical UTXOs in the order of {@link selectCoins}. When
 * the UTXOs run out or the selection would need more than MAX_INPUTS inputs, the UTXOs left out so far are answered
 * and the selection gives its own answer.
 */
function leftOutByLargestPrevious(
  ordered: readonly BudgetedUtxo[],
  request: Omit<CoinSelectionRequest, 'utxos'> & { amount: number },
  budget: number,
): Set<SelectableUtxo> {
  const leftOut = new Set<SelectableUtxo>();
  if (request.amount < request.destinationDust) {
    // The selection refuses the amount before it selects anything.
    return leftOut;
  }
  const selected: BudgetedUtxo[] = [];
  let next = 0;
  let total = 0;
  let bytes = 0;
  for (;;) {
    while (
      total <
      request.amount +
        feeForVsize(estimateVsize(selected.length, [request.destinationScriptLength], request.spend), request.feeRate) +
        (request.extraFee ?? 0)
    ) {
      if (next === ordered.length || selected.length === MAX_INPUTS) {
        return leftOut;
      }
      const utxo = ordered[next++];
      selected.push(utxo);
      total += utxo.value;
      bytes += utxo.previousBytes;
    }
    if (bytes <= budget) {
      return leftOut;
    }
    let heaviest = 0;
    for (let index = 1; index < selected.length; index++) {
      if (selected[index].previousBytes > selected[heaviest].previousBytes) {
        heaviest = index;
      }
    }
    const [removed] = selected.splice(heaviest, 1);
    leftOut.add(removed);
    total -= removed.value;
    bytes -= removed.previousBytes;
  }
}

/** The UTXOs one pass, lightest previous transaction first, leaves out because they do not fit the rest of `budget`. */
function leftOutByLightestFirst(ordered: readonly BudgetedUtxo[], budget: number): Set<SelectableUtxo> {
  const leftOut = new Set<SelectableUtxo>();
  let remaining = budget;
  for (const utxo of [...ordered].sort((a, b) => a.previousBytes - b.previousBytes || compareUtxos(a, b))) {
    if (utxo.previousBytes <= remaining) {
      remaining -= utxo.previousBytes;
    } else {
      leftOut.add(utxo);
    }
  }
  return leftOut;
}

/**
 * Coin selection within the bound on the previous transactions the PSBT carries (`nonWitnessUtxo`, one copy per
 * input), with bounded work: {@link selectCoins} runs at most twice, on the UTXOs that are not left out (`oversized`).
 *
 * - A fixed amount first leaves out what prepare always left out (largest previous transaction of the selection first,
 *   {@link leftOutByLargestPrevious}), in one walk instead of one selection per UTXO left out, so it pays whenever
 *   that rule paid, with the same inputs. When that selection fails after a UTXO was left out, one pass that keeps the
 *   lightest previous transactions first ({@link leftOutByLightestFirst}) gives a second chance; the inputs of a
 *   payment then count only the UTXOs left out before its last input.
 * - `"max"` makes the lightest-first pass only, so it spends as many UTXOs as fit.
 *
 * UTXOs that are uneconomical at the fee rate are never spent and use no budget. When the last selection fails (422)
 * after a UTXO was left out, the answer is 422 `PsbtTooLarge`.
 */
export function selectWithinPreviousBytes(
  utxos: readonly BudgetedUtxo[],
  request: Omit<CoinSelectionRequest, 'utxos'>,
  budget: number = MAX_PREVIOUS_TRANSACTIONS_BYTES,
): { selection: CoinSelection; oversized: number } {
  const inputVbytes = (request.spend ?? P2WPKH_SPEND).inputVbytes;
  const ordered = utxos.filter((utxo) => utxo.value > feeForVsize(inputVbytes, request.feeRate)).sort(compareUtxos);

  /** One selection without `leftOut`; undefined when it fails (422) after a UTXO was left out. */
  const attempt = (leftOut: Set<SelectableUtxo>) => {
    try {
      return selectCoins({ ...request, utxos: utxos.filter((utxo) => !leftOut.has(utxo)) });
    } catch (error) {
      if (leftOut.size > 0 && error instanceof HttpException && error.getStatus() === 422) {
        return undefined;
      }
      throw error;
    }
  };

  const amount = request.amount;
  if (amount !== 'max') {
    const largest = leftOutByLargestPrevious(ordered, { ...request, amount }, budget);
    const selection = attempt(largest);
    if (selection) {
      return { selection, oversized: largest.size };
    }
  }
  const lightest = leftOutByLightestFirst(ordered, budget);
  const selection = attempt(lightest);
  if (!selection) {
    throw walletError(422, 'PsbtTooLarge');
  }
  const last = selection.inputs[selection.inputs.length - 1];
  const oversized =
    amount === 'max' ? lightest.size : [...lightest].filter((utxo) => compareUtxos(utxo, last) < 0).length;
  return { selection, oversized };
}

/**
 * The UTXOs without those whose unconfirmed ancestry reaches a transaction with unknown unconfirmed parents
 * (`unknownParents`, typically an incoming payment whose sender's transaction spends unconfirmed outputs the sync
 * service never stored): their fee, size and chain limits cannot be known, so they are not spent until they confirm.
 * One ancestor walk per distinct unconfirmed transaction; confirmed UTXOs pass unread.
 */
export async function withoutUnknownAncestry(
  utxos: readonly BudgetedUtxo[],
  ancestorsOf: (txids: string[]) => Promise<Map<string, MempoolAncestor>>,
): Promise<BudgetedUtxo[]> {
  const unknown = new Set<string>();
  for (const txid of new Set(utxos.filter((utxo) => !utxo.confirmed).map((utxo) => utxo.txid))) {
    const ancestors = await ancestorsOf([txid]);
    if ([...ancestors.values()].some((ancestor) => ancestor.unknownParents === true)) {
      unknown.add(txid);
    }
  }
  return utxos.filter((utxo) => utxo.confirmed || !unknown.has(utxo.txid));
}

/** Rounds of selection and package fee before prepare gives up; `extraFee` grows every round, so few are needed. */
export const MAX_PACKAGE_FEE_ROUNDS = 8;

/**
 * {@link selectWithinPreviousBytes} with child pays for parent: when the selection spends unconfirmed outputs, the fee
 * their unconfirmed ancestors lack for the fee rate ({@link packageFeeDeficit}) is added to the fee (`extraFee`) and the
 * selection runs again with it. Confirmed outputs come first in the order of the selection, so unconfirmed ones are
 * spent only when the confirmed ones do not pay.
 *
 * The deficit of a selection can be lower than the one of the round before: an input added for the higher fee may come
 * from a transaction that pays well for an ancestor the first inputs depend on. `extraFee` therefore never goes down:
 * when a selection needs less than the fee it was selected for, its own inputs are kept and priced again with exactly
 * their deficit (`spendAll`), so the fee always matches the inputs and the loop never flips between two selections.
 * `packageFee` is null when no unconfirmed output is spent, or when no unconfirmed ancestor of the spent ones is found.
 */
export async function selectWithPackageFee(
  utxos: readonly BudgetedUtxo[],
  request: Omit<CoinSelectionRequest, 'utxos' | 'extraFee' | 'spendAll'>,
  ancestorsOf: (txids: string[]) => Promise<Map<string, MempoolAncestor>>,
): Promise<{ selection: CoinSelection; oversized: number; packageFee: PackageFee | null }> {
  const deficitOf = async (selection: CoinSelection): Promise<PackageFee | null> => {
    const unconfirmed = [...new Set(selection.inputs.filter((input) => !input.confirmed).map((input) => input.txid))];
    if (unconfirmed.length === 0) {
      return null;
    }
    // The output may still be unconfirmed while its transaction's row is in a block already (a block between the reads,
    // or another address's sync was first): no unconfirmed ancestor, nothing to pay for, no `packageFee`.
    const ancestors = await ancestorsOf(unconfirmed);
    return ancestors.size === 0 ? null : packageFeeDeficit(ancestors, selection.vsize, request.feeRate);
  };
  let extraFee = 0;
  for (let round = 0; round < MAX_PACKAGE_FEE_ROUNDS; round++) {
    const { selection, oversized } = selectWithinPreviousBytes(utxos, { ...request, extraFee });
    const packageFee = await deficitOf(selection);
    const needed = packageFee?.fee ?? 0;
    if (needed === extraFee) {
      return { selection, oversized, packageFee };
    }
    if (needed < extraFee) {
      // These inputs pay with less: the same inputs, priced with their own deficit (less fee, so they still pay).
      const priced = selectCoins({ ...request, utxos: selection.inputs, extraFee: needed, spendAll: true });
      return { selection: priced, oversized, packageFee: await deficitOf(priced) };
    }
    extraFee = needed;
  }
  // Not reached in practice (`extraFee` grows every round and is bounded by the ancestor limits); refused rather than
  // paying a fee that does not match the inputs.
  throw walletError(422, 'InsufficientFunds');
}

/**
 * Locks the prepared row of the payment (`FOR UPDATE`) in the spend transaction: a cancellation or speed-up of one
 * payment is decided with it locked, so two of them cannot both be prepared or queued against a stale state. A payment
 * whose prepared row was deleted before submitted prepares were kept has none; the spend lock still serializes it.
 */
async function lockPaymentRow(tx: SpendTransaction, payment: CancelCandidate, walletAccountId: string): Promise<void> {
  if (payment.prepareId) {
    await tx.lockPrepared(payment.prepareId, walletAccountId);
  }
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/** Whether the signed transaction (hex) signals BIP 125; a transaction that cannot be read counts as not signalling. */
export function signalsFromHex(hex: string | null | undefined): boolean {
  if (typeof hex !== 'string') {
    return false;
  }
  try {
    return signalsReplaceability(parseRawTransaction(Buffer.from(hex, 'hex')));
  } catch {
    return false;
  }
}

/** The fields of the feature `bitcoinSpeedUp` on an outgoing row (only while it is on). */
function speedUpFields(
  row: OutgoingRow,
): Required<Pick<BitcoinOutgoingDto, 'speedUp' | 'currentTxid'>> &
  Pick<BitcoinOutgoingDto, 'replacementKind' | 'parentTxid'> {
  const refusal = speedUpRefusal({
    status: row.status,
    replacesTxid: row.replacesTxid ?? null,
    cancelStatus: row.cancelStatus ?? null,
    cancelStuck: row.cancelStuck,
    cancelOutdated: row.cancelOutdated,
    currentStatus: row.currentStatus ?? row.status,
    // A stored mempool spend of an output of its live version counts as well, as for the route.
    hasDescendant: row.hasDescendant === true || row.spentOnward === true,
    signals: signalsFromHex(row.signalHex),
    handover: row.handover,
  });
  // At the version limit the route refuses the next speed-up (`versionChain`), after the refusals above.
  const atLimit = (row.versionCount ?? 0) > MAX_PAYMENT_VERSIONS;
  return {
    speedUp: speedUpView(refusal ?? (atLimit ? walletError(409, 'SpeedUpNotPossible') : null)),
    replacementKind: row.replacementKind ?? null,
    currentTxid: row.currentTxid ?? row.txid,
    parentTxid: row.parentTxid ?? null,
  };
}

/**
 * The account view of one outgoing transaction. `cancelEnabled` is the switch `bitcoinCancel`: while it is off no row
 * is `cancellable`; a replacement made while it was on is still shown with its state. `speedUpEnabled` is the switch
 * `bitcoinSpeedUp`: only while it is on the row carries `speedUp`, `replacementKind`, `currentTxid` and `parentTxid`.
 * `swapEnabled` is the switch `dfxSwap`: only while it is on the row carries `swap`.
 */
export function outgoingView(
  row: OutgoingRow,
  cancelEnabled = false,
  speedUpEnabled = false,
  swapEnabled = false,
): BitcoinOutgoingDto {
  const facts = {
    status: row.status,
    replacesTxid: row.replacesTxid ?? null,
    cancelStatus: row.cancelStatus ?? null,
    cancelStuck: row.cancelStuck,
    cancelOutdated: row.cancelOutdated,
    hasDescendant: row.hasDescendant === true,
    currentStatus: row.currentStatus,
    handover: row.handover,
  };
  const state = cancellationState(facts);
  return {
    txid: row.txid,
    prepareId: row.prepareId,
    status: row.status,
    amount: Number(row.amount),
    fee: Number(row.fee),
    destination: row.destination,
    createdAt: row.createdAt.toISOString(),
    broadcastAt: iso(row.broadcastAt),
    confirmedAt: iso(row.confirmedAt),
    blockHeight: row.blockHeight,
    attempts: row.attempts,
    reason: row.status === 'rejected' || row.status === 'failed' ? row.lastError : null,
    replacesTxid: facts.replacesTxid,
    cancellable: cancelEnabled && cancelRefusal(facts) === null,
    cancellation:
      state === null
        ? null
        : {
            txid: row.cancelTxid as string,
            state,
            fee: Number(row.cancelFee),
            refund: Number(row.cancelAmount),
            reason: state === 'failed' ? (row.cancelError ?? null) : null,
          },
    ...(speedUpEnabled ? speedUpFields(row) : {}),
    sale: storedSale(row.sale),
    ...(swapEnabled ? { swap: storedSwap(row.swap) } : {}),
    ...openCryptoPayOf(row),
  };
}

/**
 * The account view of a live prepared payment of a bound device account that was not submitted yet: in the shape of
 * {@link outgoingView}, with `expiresAt`. The node does not have it, so it can be neither cancelled nor sped up.
 * `swapEnabled` as in {@link outgoingView}.
 */
export function preparedView(
  row: PreparedOutgoingRow,
  speedUpEnabled: boolean,
  swapEnabled = false,
): BitcoinOutgoingDto {
  const destination = row.outputs.find((output) => output.kind === 'destination') as BitcoinPreparedOutput;
  return {
    txid: row.txid,
    prepareId: row.prepareId,
    status: 'prepared',
    amount: Number(row.amount),
    fee: Number(row.fee),
    destination: destination.address,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    broadcastAt: null,
    confirmedAt: null,
    blockHeight: null,
    attempts: 0,
    reason: null,
    replacesTxid: row.replacesTxid,
    cancellable: false,
    cancellation: null,
    ...(speedUpEnabled
      ? {
          speedUp: speedUpView(walletError(409, 'PaymentNotBroadcast')),
          replacementKind: row.replacementKind,
          currentTxid: row.txid,
          parentTxid: row.parentTxid,
        }
      : {}),
    sale: storedSale(row.sale),
    ...(swapEnabled ? { swap: storedSwap(row.swap) } : {}),
    ...openCryptoPayOf(row),
  };
}

/** The bound device account a prepare with `importId` spends from: its wallet id, its descriptor and the id of its key. */
type DeviceAccount = { descriptorId: string; descriptor: string; keyId: string };

/** The outputs a payment may spend; of a device account also its change address and the keys of all their addresses. */
type PaymentCoins = { outputs: SpendableOutput[]; change?: string; keys?: StoredDerivation[] };

/** The scripts of own addresses, each decoded once. */
const walletScripts = (network: BitcoinNetwork, addresses: readonly string[]): Map<string, Uint8Array> =>
  new Map([...new Set(addresses)].map((address) => [address, decodeWalletAddress(network, address).script]));

/**
 * The BIP-32 derivation of every address of `keyed` (the inputs, and the change address when the payment has change)
 * for a hardware wallet (`hardware-wallet.ts`). 422 `DerivationUnknown` when one of them has none or they come from
 * more than one descriptor: a device could not sign such a payment, or would show its own change as a payment to
 * someone else. Nothing is stored then.
 */
function knownDerivations(
  network: BitcoinNetwork,
  rows: readonly StoredDerivation[],
  keyed: ReadonlyMap<string, Uint8Array>,
): Map<string, Bip32Derivation> {
  const derivations = paymentDerivations(network, rows, keyed);
  if (!derivations) {
    throw walletError(422, 'DerivationUnknown');
  }
  return derivations;
}

/**
 * Sending through the database (docs/sync-migration-plan.md, 1.5, step 6). `prepare` builds the PSBT from the outputs
 * and previous transactions the sync service stored, reserving its inputs; `submit` checks the signed transaction
 * against the prepared payment and queues it in `btc_outgoing_transaction`; the broadcaster of the sync service sends
 * it over Electrum. Nothing here reaches anything but the database (docs/architecture-rule.md).
 */
@Injectable()
export class BitcoinSendService {
  constructor(
    private readonly config: ConfigService,
    private readonly store: BitcoinSendStore,
    // Required by the application (WalletConfigModule provides it); a service built without it has every feature off.
    private readonly features?: WalletFeatures,
    // The stored prices for `fiat` of prepare (feature `fiatValues`, PricesModule provides it); without it no `fiat`.
    @Optional() private readonly prices?: PriceValueService,
    // The check of a transaction confirmation (feature `transactionPasskeyConfirmation`, BitcoinModule provides it).
    @Optional() private readonly confirmationCheck?: TransactionConfirmations,
    // What a payment of a swap can name as its target now (feature `dfxSwap`). Required by the application (SwapModule
    // provides it); a service built without it refuses every swap.
    @Inject(SwapService) private readonly swapTargets?: SwapTargets,
  ) {}

  private get environment(): string | undefined {
    return this.config.get<string>('ENVIRONMENT');
  }

  /**
   * Prepares a payment. With `handover` it is an OpenCryptoPay payment the provider broadcasts: it ends when it may no
   * longer be handed over (`expiresAt` names that time, the only time limit a prepared payment has), pays at least the provider's lowest fee rate, spends at most {@link MAX_HANDOVER_INPUTS}
   * outputs, signals no BIP 125 whatever `rbf` says, and is refused with 409 `OpenCryptoPayUnresolved` while another payment of the same link or payment stands.
   */
  async prepare(
    walletAccountId: string,
    blockchain: string,
    dto: BitcoinPrepareRequestDto,
    handover?: HandoverPrepare,
  ): Promise<BitcoinPrepareResponseDto> {
    // The derivation for a hardware wallet is part of the feature `hardwareWallets`: while it is off, asking for it is
    // refused before any other check, and a prepare without it is the same as before the feature.
    const withDerivation = dto.bip32Derivation === true;
    if ((withDerivation || dto.importId !== undefined) && this.features?.isEnabled('hardwareWallets') !== true) {
      throw WalletErrors.walletFeatureDisabled();
    }
    // The swap a payment pays is part of the feature `dfxSwap`, in the same way.
    if (dto.swap !== undefined && !this.swapEnabled) {
      throw WalletErrors.walletFeatureDisabled();
    }
    const network = chainNetwork(this.environment, blockchain);
    // A payment of a bound device account names its wallet; this service selects from its coins and chooses the change.
    // Nothing below reads its addresses one by one: it may have thousands, and any number of coins.
    const deviceId = parseImportId(dto.importId);
    const account =
      deviceId === null ? undefined : await this.deviceAccount(blockchain, walletAccountId, deviceId, dto);
    const given = account ? [] : decodeWalletAddresses(network, dto.addresses);
    const givenChange = account ? undefined : decodeWalletAddress(network, dto.changeAddress);
    // The addresses the payment may spend from; none are named for a device account.
    const spendable = given.map((row) => row.address);
    const destination = decodeDestination(network, dto.destination);
    const device =
      account && (await this.store.deviceState(walletAccountId, account.descriptorId, destination.address));
    const own = device?.own ?? [...spendable, givenChange?.address].includes(destination.address);
    if (own && dto.allowOwnDestination !== true) {
      throw walletError(422, 'DestinationIsOwnAddress');
    }
    const amount = parseAmount(dto.amount);
    // The DFX sale the payment pays (README.md "Sales"), checked before anything is read: 400 `SaleInvalid`.
    const sale = parseSale(dto.sale);
    // The swap through DFX the payment pays (README.md "Swap"): 400 `SwapInvalid`, also together with a sale and on a
    // network no swap goes through, so never on a test network.
    if (dto.swap !== undefined && (sale || !SWAP_NETWORKS.has(blockchain))) {
      throw walletError(400, 'SwapInvalid');
    }
    const swap = dto.swap === undefined ? undefined : parsePaymentSwap(dto.swap, `${blockchain}:BTC`);
    if (swap) {
      await assertSwapOffered(swap, this.swapTargets);
    }
    const { feeRate: resolvedRate, feeRateLimits } = await this.resolveFeeRate(network, dto);
    const feeRate = handover
      ? handoverFeeRate(resolvedRate, typeof dto.feeRateSatPerVb === 'number', feeRateLimits, handover.minFeeRate)
      : resolvedRate;
    // A payment the provider broadcasts never signals BIP 125: the merchant takes it before it is in a block, and this
    // wallet replaces none of them. Taking the coins back (`prepareRecovery`) spends the same inputs and needs no signal.
    const rbf = dto.rbf !== false && !handover;
    const includeUnconfirmed = dto.includeUnconfirmed === true;
    await this.assertChainSynced(blockchain);
    if (givenChange) {
      await this.assertAddressesSynced(blockchain, walletAccountId, spendable, givenChange.address);
    } else if (!device?.ready) {
      // As for given addresses: coins the sync service has not read yet would be missing from the payment. The same
      // answer until it added the public key to every address stored without one: deriving them takes too long here.
      throw walletError(409, 'AccountSyncPending');
    }

    // Of a device account only the addresses of the selected inputs are decoded.
    const scripts = new Map(given.map((decoded) => [decoded.address, decoded.script]));
    const scriptOf = (address: string) => scripts.get(address) ?? decodeWalletAddress(network, address).script;
    const { unsigned, answer } = await this.store.underSpendLock(blockchain, walletAccountId, async (tx) => {
      if (handover && (await tx.openCryptoPayUnresolved(walletAccountId, handover.key))) {
        throw walletError(409, 'OpenCryptoPayUnresolved');
      }
      // Under the spend lock, which every submit of the blockchain holds while it queues: no payment can be queued
      // between this look and the stored prepare.
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      // A new prepare replaces the account's earlier unsubmitted prepares of these addresses (the user went back from
      // the review, changed the amount or the fee, or left the page): their coins count for this selection instead of
      // staying reserved, whether or not the client released them. In this transaction, so a refused prepare leaves
      // them as they were.
      const coins = account
        ? await this.deviceCoins(tx, walletAccountId, account, includeUnconfirmed)
        : await this.givenCoins(tx, walletAccountId, spendable, includeUnconfirmed);
      const change = givenChange ?? decodeWalletAddress(network, coins.change as string);
      const utxos = coins.outputs.map((output): BudgetedUtxo => ({
        txid: output.txid,
        vout: output.vout,
        value: output.value,
        address: output.address,
        confirmed: output.blockHeight !== null,
        previousBytes: output.previousBytes,
      }));

      const ancestorsOf = (txids: string[]) => tx.mempoolAncestors(txids, MAX_ANCESTOR_COUNT);
      const { selection, oversized, packageFee } = await selectWithPackageFee(
        await withoutUnknownAncestry(utxos, ancestorsOf),
        {
          amount,
          feeRate,
          destinationScriptLength: destination.script.length,
          destinationDust: DUST_THRESHOLD[destination.type],
        },
        ancestorsOf,
      );
      if (handover && selection.inputs.length > MAX_HANDOVER_INPUTS) {
        throw walletError(422, 'TooManyInputs');
      }
      // The addresses a device needs the keys of: those of the inputs and, with change, the change address.
      const keyed = new Map(
        [...new Set(selection.inputs.map((input) => input.address))].map((address) => [address, scriptOf(address)]),
      );
      if (selection.change > 0) {
        keyed.set(change.address, change.script);
      }
      // Those of a device account came with its outputs and its change address.
      const derivations = withDerivation
        ? knownDerivations(network, coins.keys ?? (await this.storedDerivations(tx, walletAccountId, keyed)), keyed)
        : undefined;
      const spent: SpentInput[] = selection.inputs.map(({ txid, vout, value, address }) => ({
        txid,
        vout,
        value,
        script: keyed.get(address) as Uint8Array,
        derivation: derivations?.get(address),
      }));
      const previous = await this.readPreviousTransactions(tx, spent);

      const outputs: Array<BitcoinPreparedOutput & { script: Uint8Array }> = [
        { address: destination.address, value: selection.amount, kind: 'destination', script: destination.script },
      ];
      if (selection.change > 0) {
        const changeOutput = {
          address: change.address,
          value: selection.change,
          kind: 'change' as const,
          script: change.script,
        };
        // The change position is random so that it does not mark which output is the payment.
        if (randomInt(2) === 0) {
          outputs.unshift(changeOutput);
        } else {
          outputs.push(changeOutput);
        }
      }
      const sequence = rbf ? RBF_SEQUENCE : FINAL_SEQUENCE;
      const unsigned = buildUnsignedPayment(
        spent.map((input) => ({
          ...input,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
        })),
        outputs.map((output) => ({
          value: output.value,
          script: output.script,
          // Only the change output is the wallet's own; the destination never carries a derivation.
          derivation: output.kind === 'change' ? derivations?.get(output.address) : undefined,
        })),
        sequence,
      );

      const inputs: BitcoinPreparedInput[] = selection.inputs.map(({ txid, vout, value, address }) => ({
        txid,
        vout,
        value,
        address,
      }));
      const storedOutputs: BitcoinPreparedOutput[] = outputs.map(({ address, value, kind }) => ({
        address,
        value,
        kind,
      }));
      if (handover && handover.expiresAt.getTime() <= Date.now()) {
        throw walletError(410, 'OpenCryptoPayExpired');
      }
      await refuseSentAgain(tx, walletAccountId, unsigned.txid);
      await tx.endOldestPrepares(walletAccountId);
      const record = await tx.insertPrepared({
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs: storedOutputs,
        amount: selection.amount,
        fee: selection.fee,
        feeRate,
        sale,
        swap,
        ...(handover ? { openCryptoPayId: handover.openCryptoPayId, handoverUntil: handover.expiresAt } : {}),
      });

      const answer = {
        prepareId: record.id,
        expiresAt: handover ? handover.expiresAt.toISOString() : PREPARE_EXPIRES_AT,
        blockchain,
        txid: unsigned.txid,
        destination: destination.address,
        amount: selection.amount,
        fee: selection.fee,
        feeRate,
        change: selection.change,
        changeAddress: selection.change > 0 ? change.address : null,
        changeAddedToFee: selection.changeAddedToFee,
        vsize: selection.vsize,
        rbf,
        totalInput: selection.totalInput,
        uneconomicalUtxos: selection.uneconomicalUtxos,
        oversizedUtxos: oversized,
        inputs,
        outputs: storedOutputs,
        // Only for a custom rate while the feature `customFeeRate` is on; otherwise the answer is as before it.
        ...(feeRateLimits ? { feeRateLimits } : {}),
        // Only when an unconfirmed output is spent; otherwise the answer is as before.
        ...(packageFee ? { packageFee } : {}),
      };
      return { unsigned, answer };
    });
    // The PSBT with every previous transaction is written once the lock is free (`UnsignedPayment.psbt`).
    return this.withFiat({ ...answer, psbt: unsigned.psbt });
  }

  /**
   * The bound device account `walletId` a prepare with `importId` spends from. 400
   * `WalletSelectorInvalid` when the request also names addresses or leaves `bip32Derivation` out (a device signs only
   * with it), 404 `WalletNotFound` for an id that is no `xpub` wallet of the account on this blockchain (also another
   * account's), 409 `ProofRequired` while no proof bound the wallet.
   */
  private async deviceAccount(
    blockchain: string,
    walletAccountId: string,
    walletId: string,
    dto: BitcoinPrepareRequestDto,
  ): Promise<DeviceAccount> {
    if (dto.addresses !== undefined || dto.changeAddress !== undefined || dto.bip32Derivation !== true) {
      throw walletError(400, 'WalletSelectorInvalid');
    }
    const wallet = await this.store.deviceWallet(blockchain, walletAccountId, walletId);
    if (!wallet) {
      throw walletError(404, 'WalletNotFound');
    }
    if (wallet.keyId === null) {
      throw walletError(409, 'ProofRequired');
    }
    return { descriptorId: walletId, descriptor: wallet.descriptor, keyId: wallet.keyId };
  }

  /**
   * The outputs a payment from the given addresses may spend, after the release of the account's earlier prepares of
   * these addresses, whose coins count again.
   */
  private async givenCoins(
    tx: SpendTransaction,
    walletAccountId: string,
    addresses: readonly string[],
    includeUnconfirmed: boolean,
  ): Promise<PaymentCoins> {
    await tx.releaseReplacedPrepares(walletAccountId, addresses);
    return {
      outputs: await tx.spendableOutputs(walletAccountId, addresses, includeUnconfirmed, MAX_SPENDABLE_OUTPUTS_READ),
    };
  }

  /**
   * As {@link givenCoins} for a bound device account, with the keys of the outputs' addresses and the change address:
   * the first address of chain 1 without a transaction that no payment of the wallet itself pays which can still be
   * submitted, and no queued or broadcast payment from an address of its key, whichever account submitted it
   * (`SpendTransaction.addressesInPayments`). Read under the spend lock, so two
   * payments never take the same one. 409 `ProofRequired` when the wallet lost its binding meanwhile, 409
   * `AccountSyncPending` while there is no such address the sync service has read, or it has no public key yet.
   */
  private async deviceCoins(
    tx: SpendTransaction,
    walletAccountId: string,
    account: DeviceAccount,
    includeUnconfirmed: boolean,
  ): Promise<PaymentCoins> {
    const { descriptorId, descriptor, keyId } = account;
    await tx.releaseWalletPrepares(walletAccountId, descriptorId);
    const taken = await tx.addressesInPayments(walletAccountId, descriptorId, keyId);
    const change = await tx.changeAddress(walletAccountId, descriptorId, taken);
    if (change === 'unbound') {
      throw walletError(409, 'ProofRequired');
    }
    if (!change) {
      throw walletError(409, 'AccountSyncPending');
    }
    const outputs = await tx.walletOutputs(
      walletAccountId,
      descriptorId,
      keyId,
      includeUnconfirmed,
      MAX_SPENDABLE_OUTPUTS_READ,
    );
    const keys = [...outputs, change].map(({ address, chain, index, publicKey }) => ({
      address,
      descriptorId,
      descriptor,
      chain,
      index,
      publicKey,
    }));
    return { outputs, change: change.address, keys };
  }

  /**
   * Feature `fiatValues`: adds `fiat`, the values of the amount and the fee at the stored prices, read after the spend
   * lock is released, with `testValue` on a test network (valued at the BTC mainnet price). Without a stored price, or
   * when reading it fails, the answer is left without `fiat`: a payment never fails because of prices. While the
   * feature is off no price is read and the answer is as before the feature.
   */
  private async withFiat<T extends { amount: number; fee: number; blockchain: string }>(prepared: T): Promise<T> {
    if (this.features?.isEnabled('fiatValues') !== true || !this.prices) {
      return prepared;
    }
    let fiat: PaymentFiat | undefined;
    try {
      fiat = await this.prices.paymentFiat(prepared.amount, prepared.fee, prepared.blockchain);
    } catch {
      fiat = undefined;
    }
    return fiat ? { ...prepared, fiat } : prepared;
  }

  /**
   * Releases a prepared payment the account will not submit (the user cancelled its review): its inputs are free for
   * the next prepare, it leaves the cap of live prepares, and a submit of it answers 410 `PrepareExpired` with the
   * reason `released`. The next prepare that replaces it ends it as well (docs/payment-lifecycle.md); this route frees
   * it without one. Repeating it, or releasing an ended one, answers the same. 404 `PrepareNotFound` when the
   * account has no such prepared payment on this blockchain (also another account's), 409 `PrepareAlreadySubmitted`
   * once it was submitted, or while its transaction is out through another prepared payment or outside of this service
   * (`SpendTransaction.releasePrepared`): such a payment is never released. Under the locks prepare and submit take (account,
   * then blockchain), so it cannot release a payment while it is being queued.
   */
  async cancel(walletAccountId: string, blockchain: string, prepareId: string): Promise<void> {
    chainNetwork(this.environment, blockchain);
    if (!UUID_PATTERN.test(prepareId)) {
      throw walletError(404, 'PrepareNotFound');
    }
    const outcome = await this.store.underSpendLock(blockchain, walletAccountId, (spend) =>
      spend.releasePrepared(prepareId, walletAccountId),
    );
    if (outcome === 'missing') {
      throw walletError(404, 'PrepareNotFound');
    }
    if (outcome === 'submitted') {
      throw walletError(409, 'PrepareAlreadySubmitted');
    }
  }

  /**
   * Whether the prepared payment can be sent now, asked before the device signs (`prepare/:prepareId/check`): the checks
   * of {@link submit} on one read snapshot, for every kind (a payment, a replacement, a child, DFX Ultra). It queues and
   * reserves nothing; submit checks again under the spend lock. 404 `PrepareNotFound`, 409
   * `PrepareAlreadySubmitted` (submitted, or its transaction is out: {@link refuseUnlessOut}), `PaymentUnresolved`,
   * `OpenCryptoPayUnresolved` (a payment of OpenCryptoPay that was paid another way since), 410 `PrepareExpired` with its
   * reason, and the refusals of {@link unsendable} ({@link askingForSync}).
   *
   * A client prepares again on a 410, so that answer is given only under the locks of submit: a submit of the same
   * payment that was still queuing it while the snapshot was read is answered with 409, never with 410. And it ends the
   * payment there ({@link endRefused}), as at submit: the device may have signed it before, for a submit that is still on
   * its way, which must not send it after the customer was told to start another one. Locks that are not free within
   * {@link CHECK_LOCK_TIMEOUT_MS} each answer 503 `SpendLockBusy`.
   */
  async check(walletAccountId: string, blockchain: string, prepareId: string): Promise<PreparedRow> {
    const network = chainNetwork(this.environment, blockchain);
    if (!UUID_PATTERN.test(prepareId)) {
      throw walletError(404, 'PrepareNotFound');
    }
    let record: PreparedRow | undefined;
    const checked = async (spend: SpendTransaction, locked: boolean) => {
      const read = await spend.readPrepared(prepareId, walletAccountId);
      if (!read && record) {
        // On the snapshot, but swept before the locks were held.
        await this.refuseUnlessOut(spend, record.txid, walletError(404, 'PrepareNotFound'));
        throw walletError(409, 'PrepareAlreadySubmitted');
      }
      record = read;
      return this.checkOn(spend, network, walletAccountId, record, locked);
    };
    return this.askingForSync(
      walletAccountId,
      blockchain,
      () => record.inputs,
      async () => {
        try {
          return ofCheck(await this.store.underReadSnapshot(blockchain, (spend) => checked(spend, false)));
        } catch (error) {
          if (!(error instanceof HttpException) || error.getStatus() !== 410) {
            throw error;
          }
        }
        // Thrown only here: an error inside the transaction would roll the end of the payment back.
        return ofCheck(
          await this.store.underSpendLock(
            blockchain,
            walletAccountId,
            (spend) => checked(spend, true),
            CHECK_LOCK_TIMEOUT_MS,
          ),
        );
      },
    );
  }

  /**
   * Refuses a prepared payment that was read as ended, for a route that queues nothing (the `combine` of DFX Ultra): 410
   * `PrepareExpired` with its reason, or 404 `PrepareNotFound` when it was swept meanwhile. Under the locks of submit, as
   * the 410 of {@link check} and with its short wait: a submit of the same transaction `txid`, through this or another
   * prepared payment, that has not committed is waited for, never missed. Returns when the payment was submitted, or
   * when its transaction is out ({@link refuseUnlessOut}).
   */
  async refuseEnded(walletAccountId: string, blockchain: string, prepareId: string, txid: string): Promise<void> {
    await this.store.underSpendLock(
      blockchain,
      walletAccountId,
      async (spend) => {
        const record = await spend.readPrepared(prepareId, walletAccountId);
        if (!record || (!record.submittedAt && !record.live)) {
          const refusal = record ? prepareEnded(record.endReason, record) : walletError(404, 'PrepareNotFound');
          await this.refuseUnlessOut(spend, txid, refusal);
        }
      },
      CHECK_LOCK_TIMEOUT_MS,
    );
  }

  /**
   * Refuses the signed submit of an OpenCryptoPay payment whose quote ended before it was handed over: 410
   * `OpenCryptoPayExpired`. The caller read that without a lock, so an earlier attempt that is still queueing the payment
   * was not seen: the refusal is given under the locks of submit. Returns when the payment was submitted, or when its
   * transaction is out (`SpendTransaction.outState`): {@link submit} then answers how far it got. 409
   * `OpenCryptoPayUnresolved` when another payment of the same link stands meanwhile. One that ended for a reason before
   * its quote did keeps that answer, 410 `PrepareExpired` with the reason. It writes nothing, so it waits
   * {@link CHECK_LOCK_TIMEOUT_MS} at most for each lock, as {@link check}: 503 `SpendLockBusy` after that.
   */
  async refuseQuoteEnded(
    walletAccountId: string,
    blockchain: string,
    prepareId: unknown,
    payment: OpenCryptoPaySubmit,
  ): Promise<void> {
    await this.store.underSpendLock(
      blockchain,
      walletAccountId,
      async (spend) => {
        const known = typeof prepareId === 'string' && UUID_PATTERN.test(prepareId);
        const record = known ? await spend.readPrepared(prepareId, walletAccountId) : undefined;
        if (record && (record.submittedAt || (await spend.outState(record.txid)) !== null)) {
          return;
        }
        if (await spend.openCryptoPayUnresolved(walletAccountId, payment.key)) {
          throw walletError(409, 'OpenCryptoPayUnresolved');
        }
        const ended = record?.openCryptoPayId === payment.openCryptoPayId && !record.live && record.endReason;
        throw ended ? prepareEnded(ended, record) : walletError(410, 'OpenCryptoPayExpired');
      },
      CHECK_LOCK_TIMEOUT_MS,
    );
  }

  /**
   * Runs `work`, a check or a submit. When it refuses because an address of the payment's `inputs` is not in step (409
   * `AccountSyncPending` of {@link unsendable}), the sync service is asked to watch these addresses again, as prepare
   * asks it, after the transaction of `work` rolled back: their watch may have expired while the review was open, and
   * nothing else would ever bring them back. The refusal stands, the payment stays as it is, and the same request passes
   * once they are synced. 409 `TooManyAddresses` when the account cannot ask for them, as at prepare. The question waits
   * {@link CHECK_LOCK_TIMEOUT_MS} at most for each lock: when another request of the account holds one longer, the
   * refusal is the same, and the client's next call asks again.
   */
  async askingForSync<T>(
    walletAccountId: string,
    blockchain: string,
    inputs: () => readonly BitcoinPreparedInput[],
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (codeOf(error) !== 'AccountSyncPending') {
        throw error;
      }
      const asked = await this.store.watchAgain(
        blockchain,
        walletAccountId,
        [...new Set(inputs().map((input) => input.address))],
        MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
        CHECK_LOCK_TIMEOUT_MS,
      );
      throw asked === 'refused' ? walletError(409, 'TooManyAddresses') : error;
    }
  }

  /**
   * {@link check} of `record` on `spend`: a read snapshot, or with `locked` a transaction under the spend lock. Only that
   * one ends a payment, and then answers the refusal instead of throwing it, so that the end is committed.
   */
  private async checkOn(
    spend: SpendTransaction,
    network: BitcoinNetwork,
    walletAccountId: string,
    record: PreparedRow | undefined,
    locked: boolean,
  ): Promise<PreparedRow | HttpException> {
    if (!record) {
      throw walletError(404, 'PrepareNotFound');
    }
    // The transaction decides before anything else, as at submit: one that is out is not signed again.
    if (record.submittedAt || (await sentState(spend, record.txid)) !== null) {
      throw walletError(409, 'PrepareAlreadySubmitted');
    }
    if (!record.live) {
      await this.refuseUnlessOut(spend, record.txid, prepareEnded(record.endReason, record));
      throw walletError(409, 'PrepareAlreadySubmitted');
    }
    if (
      record.openCryptoPayId &&
      record.handoverUntil &&
      (await spend.openCryptoPayPaid(walletAccountId, record.openCryptoPayId))
    ) {
      throw walletError(409, 'OpenCryptoPayUnresolved');
    }
    const unresolved = await spend.unresolved(walletAccountId);
    if (unresolved) {
      throw paymentUnresolved(unresolved);
    }
    const refusal = await this.unsendable(spend, network, record);
    if (refusal) {
      const out = locked
        ? await this.endRefused(spend, record, refusal)
        : await this.refuseUnlessOut(spend, record.txid, refusal);
      return out instanceof HttpException ? out : walletError(409, 'PrepareAlreadySubmitted');
    }
    return record;
  }

  /**
   * {@link refuseUnlessOut} for a live payment that {@link unsendable} refuses, under the spend lock. A 410
   * `PrepareExpired` tells the customer to start a new payment, which can spend other coins: one that stayed live could
   * then be sent as well once its cause passes (the node relays its fee again, the coins are back), by a submit that was
   * delayed or is repeated, and both would be made. So the payment ends here for that reason, as if it had been released:
   * every later request of it answers the same 410. So does one the node refused after it had taken it, whose answer is
   * that refusal. Answers the refusal instead of throwing it: the caller throws it once its transaction is committed, as an
   * error inside would roll the end back. Every other refusal passes by itself or names no new payment; it is thrown, and
   * the payment stays as it is.
   */
  async endRefused(
    spend: SpendTransaction,
    record: PreparedRow,
    refusal: HttpException,
  ): Promise<OutState | HttpException> {
    const { code, reason } = refusal.getResponse() as { code?: string; reason?: PrepareEndReason };
    if (code !== 'PrepareExpired') {
      return this.refuseUnlessOut(spend, record.txid, refusal);
    }
    const out = await spend.outState(record.txid);
    if (out === null || out === 'rejected') {
      await spend.endPrepared(record.id, reason);
    }
    return out ?? refusal;
  }

  /**
   * Throws `refusal` of an unsubmitted prepared payment, unless it is a 410 `PrepareExpired`, 404 `PrepareNotFound`, 409
   * `AccountSyncPending` or 503 `ChainSyncStale` and the payment's own transaction `txid` is out all the same
   * (`SpendTransaction.outState`): signed on the device and sent outside of this service, or submitted through another
   * prepared payment. Its coins are then spent by itself, and a client that prepares again on the 410 or 404 would pay
   * twice. It answers then how far the transaction got (`queued`: the node has not taken it yet; `replaced`: a speed-up or
   * cancellation of it is in a block; `rejected`: the node refused it after it had taken it), and the caller answers the
   * payment as submitted with that status and queues nothing. `rejected` leaves the two refusals that pass by themselves
   * as they are: the payment can still be sent then.
   */
  async refuseUnlessOut(spend: SpendTransaction, txid: string, refusal: HttpException): Promise<OutState> {
    const code = codeOf(refusal);
    const passes = code === 'AccountSyncPending' || code === 'ChainSyncStale';
    const mayBeOut = passes || refusal.getStatus() === 410 || code === 'PrepareNotFound';
    const out = mayBeOut ? await spend.outState(txid) : null;
    if (out === null || (passes && out === 'rejected')) {
      throw refusal;
    }
    return out;
  }

  /**
   * The prepared payment a transaction confirmation is begun for (feature `transactionPasskeyConfirmation`): any
   * prepared payment of the account on this blockchain that passes {@link check}, with its refusals.
   */
  async confirmationTarget(
    walletAccountId: string,
    blockchain: string,
    prepareId: string,
  ): Promise<BitcoinConfirmationTarget> {
    const record = await this.check(walletAccountId, blockchain, prepareId);
    return { blockchain, prepareId: record.id, txid: record.txid };
  }

  /**
   * Why a live, unsubmitted prepared payment can no longer be sent, from what this database holds, or null: the checks
   * of {@link submit} (under the spend lock, with the `signedVsize` of the signed transaction; it locks the row of the
   * payment a replacement replaces) and of {@link check} (without). No clock refuses here (docs/payment-lifecycle.md,
   * "What ends a prepared payment").
   *
   * - A cancellation (feature `bitcoinCancel`) only while its payment can still be cancelled: not after it confirmed,
   *   was replaced, got a descendant, or while another replacement of it is prepared or out. A speed-up (feature
   *   `bitcoinSpeedUp`) likewise. One prepared while its feature was on is refused after it was switched off (403
   *   `WalletFeatureDisabled`).
   * - The transaction that takes the coins of an OpenCryptoPay payment back belongs to that feature alone, whatever
   *   `bitcoinCancel` says, and has its own condition: the payment may still be taken back (`recoverableAtSql`), else 409
   *   `OpenCryptoPayNotRecoverable`.
   * - A child that pays for an incoming transaction only while its parent still waits.
   * - 503 `ChainSyncStale`, by the rule of prepare ({@link chainSyncStale}): what this database holds of the coins is old,
   *   so it proves neither that they are unspent nor that they are spent. Before every 410 of the coins, and it passes by
   *   itself once the chain sync is current.
   * - `inputsSpent`: an input comes from an out-of-date version of a payment (a speed-up or cancellation of it is
   *   queued, out or in a block, or it was replaced), which is gone with that version, also while both features are off
   *   (`staleInputs`); or a coin is spent or gone (`inputsState` of the store).
   * - 409 `AccountSyncPending`, as prepare answers it: the address of a coin is not synced, so nothing proves that the coin
   *   is unspent (`inputsState`). Before the fee: a 410 invites a new payment, and while an address is not in step this
   *   database may not know yet that this one is out.
   * - `feeTooLow`: a replacement pays no more than the version it replaces or than a stuck cancellation or recovery of
   *   the same payment ({@link stuckVersion}), or the fee is below what the node relays at all
   *   ({@link belowNodeMinimum}).
   */
  async unsendable(
    spend: SpendTransaction,
    network: BitcoinNetwork,
    record: PreparedRow,
    signedVsize?: number,
  ): Promise<HttpException | null> {
    let replacedFee = 0;
    if (record.replacesTxid && record.openCryptoPayId) {
      const handedOver = await spend.handedOver(record.openCryptoPayId, record.walletAccountId);
      if (handedOver?.recoverable !== true || handedOver.txid !== record.replacesTxid) {
        return walletError(409, 'OpenCryptoPayNotRecoverable');
      }
      replacedFee = Math.max(Number(handedOver.fee), Number(handedOver.stuckFee ?? 0));
    } else if (record.replacesTxid) {
      const speedUp = record.replacementKind === 'speedUp';
      if (!(speedUp ? this.speedUpEnabled : this.cancelEnabled)) {
        return WalletErrors.walletFeatureDisabled();
      }
      const payment = await spend.lockOutgoing(record.replacesTxid, record.walletAccountId, record.id, speedUp);
      if (!payment) {
        return walletError(404, 'PaymentNotFound');
      }
      if (signedVsize !== undefined) {
        // So a cancellation and a speed-up of one payment are never both queued.
        await lockPaymentRow(spend, payment, record.walletAccountId);
      }
      const refusal = speedUp
        ? speedUpRefusal({
            status: payment.status,
            replacesTxid: payment.replacesTxid,
            cancelStatus: payment.cancelStatus,
            cancelStuck: payment.cancelStuck,
            cancelOutdated: payment.cancelOutdated,
            currentStatus: payment.currentStatus as OutgoingStatus,
            hasDescendant: payment.hasDescendant || payment.spentOnward === true,
            signals: signalsFromHex(payment.paymentRawHex),
            handover: payment.handover,
          })
        : cancelRefusal({
            status: payment.status,
            replacesTxid: payment.replacesTxid,
            cancelStatus: payment.cancelStatus,
            cancelStuck: payment.cancelStuck,
            cancelOutdated: payment.cancelOutdated,
            hasDescendant: payment.hasDescendant,
            cancelPrepared: payment.cancelPrepared,
            currentStatus: payment.currentStatus,
            handover: payment.handover,
          });
      if (refusal) {
        return refusal;
      }
      replacedFee = Math.max(Number(payment.fee), Number(payment.stuckFee ?? 0));
    }
    if (record.parentTxid) {
      if (!this.speedUpEnabled) {
        return WalletErrors.walletFeatureDisabled();
      }
      const parentRefusal = parentStateRefusal(await spend.parentTransaction(record.parentTxid));
      if (parentRefusal) {
        return parentRefusal;
      }
    }
    if (chainSyncStale(await spend.chainTip())) {
      return walletError(503, 'ChainSyncStale');
    }
    if ((await spend.staleInputs(record.inputs.map((input) => input.txid))).length > 0) {
      return prepareEnded('inputsSpent', record);
    }
    const coins = await spend.inputsState(record);
    if (coins !== 'unspent') {
      return coins === 'spent' ? prepareEnded('inputsSpent', record) : walletError(409, 'AccountSyncPending');
    }
    const fee = Number(record.fee);
    return fee <= replacedFee || (await this.belowNodeMinimum(spend, network, record, fee, signedVsize))
      ? prepareEnded('feeTooLow', record)
      : null;
  }

  /**
   * Whether the fee is below the lowest one the node relays (`blockchain.relayfee`), by the rate the sync service stored
   * with the last runs of its tip job (`SpendTransaction.relayFeeRate`, read on `spend` like everything that judges here):
   *
   * - Read at most {@link MAX_TIP_AGE_MS} ago, the age the chain tip may have here ({@link chainSyncStale}, checked
   *   before): true for a fee below it, counted for the size of the signed transaction at submit, and before there is one
   *   for the smallest size it can have.
   * - Older: false. The node may ask less by now, so refusing could end a payment it takes.
   * - None stored, or the node gives none (the login of electrs may not call `getnetworkinfo`): false.
   *
   * No other bound can stand in for a missing value: 0.1 sat/vB (`MIN_RELAY_FEE_RATE_SAT_PER_VB`) is the lowest rate this
   * service prepares at, so it refuses nothing, and every higher one could refuse a payment the node takes. The backstop
   * is the node itself: it refuses such a payment at the broadcast without sending it (422 `BroadcastRejected` with
   * `feeTooLow`, its coins are free), as it does one its full mempool asks more for. One it had taken before stays
   * `broadcast`, and its coins are free for a payment that outbids it (`inFlightSql`).
   */
  private async belowNodeMinimum(
    spend: SpendTransaction,
    network: BitcoinNetwork,
    record: PreparedRow,
    fee: number,
    signedVsize?: number,
  ): Promise<boolean> {
    const rate = await spend.relayFeeRate(MAX_TIP_AGE_MS);
    if (rate === undefined) {
      return false;
    }
    if (signedVsize !== undefined) {
      return belowRelayFee(fee, rate, signedVsize);
    }
    const scripts = record.outputs.map((output) => decodeDestination(network, output.address).script.length);
    const vsize = record.multisig
      ? leastVsize(record.inputs.length, scripts, P2WSH_MULTISIG_SPEND, REQUIRED_SIGNATURES)
      : leastVsize(record.inputs.length, scripts, P2WPKH_SPEND, 1);
    return belowRelayFee(fee, rate, vsize);
  }

  /**
   * Checks the signed transaction against the prepared payment and queues it for the broadcaster (one database
   * transaction, under the spend lock). Then answers with the status of the stored row and never waits for the
   * broadcaster (docs/response-time-rule.md): 202 `queued` for the payment it queued, whose result the client follows in
   * `outgoing` of the account; 200 `broadcast` (or `confirmed`), 422 `BroadcastRejected`, 502 `BroadcastFailed` once
   * the broadcaster stored it. A repeated submit of the same payment answers the status of its row. Without a signed
   * transaction ({@link outcome}) it answers the stored outcome of the prepared payment. Another queued payment of the
   * account answers 409 `PaymentUnresolved`; a payment that ended or can no longer be sent ({@link unsendable}) 410
   * `PrepareExpired` with its reason, which ends it ({@link endRefused}), 409 `AccountSyncPending` while the address of a
   * coin is not synced ({@link askingForSync}), or the refusal of its replacement or parent. However long ago it was prepared is no reason.
   * While the chain sync is not current it answers 503 `ChainSyncStale`, as prepare does; the payment stays prepared.
   * When the payment's transaction is out already, through another prepared payment or outside of this service, nothing is
   * queued ({@link sentState}, {@link refuseUnlessOut}): 200 `broadcast`, 202 `queued` while the other one is queued and
   * the node has not taken it yet, or 409 `PaymentSpedUp` or `PaymentCancelled` when that one was replaced.
   *
   * With `payment` it is the submit of an OpenCryptoPay payment (feature `openCryptoPay`): only a payment prepared for it
   * is found. One the provider broadcasts is queued for the hand-over, never for the broadcaster, only until the
   * provider's quote ends, and only while no other payment of the same link or payment stands (409
   * `OpenCryptoPayUnresolved`).
   */
  async submit(
    walletAccountId: string,
    blockchain: string,
    dto: BitcoinSubmitRequestDto,
    sessionKey?: string,
    payment?: OpenCryptoPaySubmit,
  ): Promise<SubmitResult> {
    const network = chainNetwork(this.environment, blockchain);
    // A prepareId that is not a UUID can never name a prepared payment.
    if (typeof dto.prepareId !== 'string' || !UUID_PATTERN.test(dto.prepareId)) {
      throw walletError(404, 'PrepareNotFound');
    }
    const hasHex = dto.transactionHex !== undefined && dto.transactionHex !== null;
    const hasPsbt = dto.psbt !== undefined && dto.psbt !== null;
    if (hasHex && hasPsbt) {
      throw walletError(400, 'SubmitPayloadInvalid');
    }
    if (!hasHex && !hasPsbt) {
      return this.outcome(walletAccountId, blockchain, dto.prepareId, payment);
    }
    const raw = hasHex ? parseTransactionHex(dto.transactionHex) : extractFromPsbt(dto.psbt);
    const tx = parseRawTransaction(raw);
    const record = await this.preparedOf(walletAccountId, blockchain, dto.prepareId, payment);
    if (tx.txid !== record.txid) {
      throw walletError(422, 'TransactionMismatch');
    }
    // The txid commits to no witness data, so an unsigned or badly signed body has the prepared txid too. The
    // signature shape is checked before the idempotent answer: only a fully signed spend of the prepared inputs is
    // ever queued or confirmed as submitted.
    const prevouts = new Map<string, PreparedPrevout>(
      record.inputs.map((input) => [
        outpointKey(input.txid, input.vout),
        { script: decodeWalletAddress(network, input.address).script, value: input.value },
      ]),
    );
    const prevoutScripts = new Map([...prevouts].map(([key, prevout]) => [key, prevout.script]));
    if (!isSignedP2wpkh(tx, prevoutScripts)) {
      throw walletError(400, 'TransactionNotSigned');
    }
    // A signature the node would refuse must not be queued: the row would keep the inputs reserved while the
    // broadcaster tries it again for a day.
    if (!hasValidP2wpkhSignatures(tx, prevouts)) {
      throw walletError(422, 'SignatureInvalid');
    }
    // Only this prepared payment's own row answers: a row of another payment (another account's, or a final one of
    // the same transaction) neither answers this submit nor keeps it from being queued.
    // Submitted without a row of its own: sent before the outbox existed, or marked by the sweep (`sweepEndedPrepares`).
    if ((await this.store.outgoingOfPrepare(blockchain, record.id, walletAccountId)) || record.submittedAt) {
      return this.answer(blockchain, record, true);
    }
    // Feature `transactionPasskeyConfirmation`: a fresh passkey assertion of this account and session for exactly this
    // prepared payment, checked after the answers of an already submitted payment above (a retry needs no second
    // ceremony) and used up below in the transaction that queues it. Null while the feature is off. A retry whose
    // earlier attempt queued the payment (and used its confirmation up) after the read above is answered like a repeat.
    const checked = await this.confirmationOrQueued(
      walletAccountId,
      sessionKey,
      { blockchain, prepareId: record.id, txid: record.txid },
      dto.confirmation,
    );
    // `=== true`: without strictNullChecks a truthiness test does not narrow the union.
    if (checked.queued === true) {
      return this.answer(blockchain, record, true, checked.out);
    }
    const confirmed = checked.confirmed;
    // Whether it ended is checked under the locks only: a parallel submit of the same payment that is still queuing it
    // must be answered with its row, never with 410. Under the account's lock too, in the order prepare takes them
    // (account, then blockchain): a newer prepare, deleting an imported seed and `cancel` hold that lock while they end
    // unsubmitted prepares, so this submit is either queued before them (then the delete is refused and the cancel
    // answers 409), or it runs after them and sees the end (`live` reads `clock_timestamp()`).
    // How far the payment's transaction got when it is out without a row of this payment; nothing is queued then.
    let out: OutState | undefined;
    // The refusal that ended the payment: thrown below, once its end is committed.
    let ended: HttpException | undefined;
    const signedVsize = vsizeOf(raw.length, tx.withoutWitness.length);
    const queue = async (spend: SpendTransaction) => {
      const locked = await spend.lockPrepared(record.id, walletAccountId);
      if (!locked) {
        // Swept while this request waited for the lock: it had ended more than a day ago, and nothing was queued, unless
        // another prepared payment sent the same transaction meanwhile.
        out = await this.refuseUnlessOut(spend, record.txid, walletError(404, 'PrepareNotFound'));
        return false;
      }
      if (locked.submittedAt) {
        // A parallel submit of the same payment was first; its row is answered below.
        return false;
      }
      const sent = await sentState(spend, locked.txid);
      if (sent !== null) {
        // The same transaction is queued or out through another prepared payment: that is this payment, answered below.
        out = sent;
        return false;
      }
      if (!locked.live) {
        // Its transaction is out although this service never queued it for this payment: answered with its status below.
        out = await this.refuseUnlessOut(spend, locked.txid, prepareEnded(locked.endReason, locked));
        return false;
      }
      // The same OpenCryptoPay payment by another way (a Spark send, another prepared payment): never both.
      if (payment && !payment.recover && (await spend.openCryptoPayUnresolved(walletAccountId, payment.key))) {
        throw walletError(409, 'OpenCryptoPayUnresolved');
      }
      // A second payment while one is queued: its outcome is not known yet, and paying again could pay twice. Read
      // under the spend lock of the blockchain, which every queue of it holds, so two submits cannot both pass.
      // The payment's own row (queued by a parallel submit of it) is answered below, never refused.
      const unresolved = await spend.unresolved(walletAccountId);
      if (unresolved && unresolved.prepareId !== locked.id) {
        throw paymentUnresolved(unresolved);
      }
      // What the device may have asked before it signed, now binding: every queue of the blockchain holds this lock, so of
      // two prepared payments with a common coin only one is ever queued.
      const refusal = await this.unsendable(spend, network, locked, signedVsize);
      if (refusal) {
        const refused = await this.endRefused(spend, locked, refusal);
        if (refused instanceof HttpException) {
          ended = refused;
        } else {
          out = refused;
        }
        return false;
      }
      // The signatures of the inputs were verified above: the account presented a transaction validly signed by the key
      // of each input address, so the addresses without owner become its own. Nothing else claims an address. This is
      // not a proof that the account holds the key: a copy of a transaction the key holder signed outside this service
      // passes too when prepare builds the same txid (README, `POST prepare`, "What remains").
      await spend.claimOwnership(
        walletAccountId,
        locked.inputs.map((input) => input.address),
      );
      await spend.useConfirmation(confirmed);
      const destination = locked.outputs.find((output) => output.kind === 'destination') as BitcoinPreparedOutput;
      return spend.queue({
        blockchain,
        txid: locked.txid,
        prepareId: locked.id,
        walletAccountId,
        rawHex: raw.toString('hex'),
        inputs: locked.inputs,
        amount: Number(locked.amount),
        fee: Number(locked.fee),
        destination: destination.address,
      });
    };
    const queued = await this.askingForSync(
      walletAccountId,
      blockchain,
      () => record.inputs,
      () => this.store.underSpendLock(blockchain, walletAccountId, queue),
    );
    if (ended) {
      throw ended;
    }
    return this.answer(blockchain, record, !queued, out);
  }

  /**
   * The check of a transaction confirmation (`TransactionConfirmations.check`), for every route that queues a signed
   * payment (this submit, the Ultra submit, and any later one: call `confirmationOrQueued` after the answers of an
   * already queued payment, answer `if (checked.queued === true)` like a repeat - `=== true`, because without
   * strictNullChecks a truthiness test does not narrow the union -, then pass `checked.confirmed` to
   * `spend.useConfirmation` right before `spend.queue`). A service built without the check (a
   * test that does not name it) refuses every signed submit while the feature is on, so the check can never be skipped
   * by leaving it out; while the feature is off it answers null, as without the feature.
   */
  async confirmationOf(
    walletAccountId: string,
    sessionKey: string | undefined,
    target: BitcoinConfirmationTarget,
    confirmation: unknown,
  ): Promise<CheckedConfirmation | null> {
    if (this.confirmationCheck) {
      return this.confirmationCheck.check(walletAccountId, sessionKey, target, confirmation);
    }
    if (this.features?.isEnabled('transactionPasskeyConfirmation') === true) {
      throw walletError(
        confirmation === undefined || confirmation === null ? 403 : 400,
        confirmation === undefined || confirmation === null
          ? 'TransactionConfirmationRequired'
          : 'TransactionConfirmationInvalid',
      );
    }
    return null;
  }

  /**
   * {@link confirmationOf} for a submit that read no outgoing row of its payment before: when the check refuses (403
   * `TransactionConfirmationRequired`, 400 `TransactionConfirmationInvalid`), the row is read again. An earlier attempt
   * of the same payment that was still running (a retry after an unknown outcome) may have queued it meanwhile and used
   * its confirmation up in that transaction; then the payment is queued and the submit answers it like a repeat
   * (`queued: true`) instead of refusing. So is a payment whose transaction is out although it was never queued here
   * (`SpendTransaction.outState`, answered as `out` for {@link answer}): `confirm/begin` answers it as submitted, so its
   * client can get no confirmation, and nothing is queued for it. Otherwise the refusal stands.
   */
  async confirmationOrQueued(
    walletAccountId: string,
    sessionKey: string | undefined,
    target: BitcoinConfirmationTarget,
    confirmation: unknown,
  ): Promise<{ queued: true; out?: OutState } | { queued: false; confirmed: CheckedConfirmation | null }> {
    try {
      return { queued: false, confirmed: await this.confirmationOf(walletAccountId, sessionKey, target, confirmation) };
    } catch (error) {
      const code = codeOf(error);
      if (code !== 'TransactionConfirmationRequired' && code !== 'TransactionConfirmationInvalid') {
        throw error;
      }
      if (await this.store.outgoingOfPrepare(target.blockchain, target.prepareId, walletAccountId)) {
        return { queued: true };
      }
      const out = await this.store.underReadSnapshot(target.blockchain, (read) => read.outState(target.txid));
      // One the node refused after it had taken it can be sent again, with its confirmation.
      if (out === null || out === 'rejected') {
        throw error;
      }
      return { queued: true, out };
    }
  }

  /**
   * The prepared payment a submit names: an ordinary one, or with `payment` one of that OpenCryptoPay payment, prepared
   * for the provider or (`recover`) to take the coins back. 404 `PrepareNotFound` for every other.
   */
  private async preparedOf(
    walletAccountId: string,
    blockchain: string,
    prepareId: string,
    payment?: OpenCryptoPaySubmit,
  ): Promise<PreparedRow> {
    const record = payment
      ? await this.store.findPrepared(prepareId, walletAccountId, blockchain, payment.openCryptoPayId)
      : await this.store.findPrepared(prepareId, walletAccountId, blockchain);
    // Of one whose row was deleted nothing says any more which of the two it was; it ended, so nothing is queued for it.
    if (!record || (payment && !record.forgotten && payment.recover !== !record.handoverUntil)) {
      throw walletError(404, 'PrepareNotFound');
    }
    return record;
  }

  /**
   * The outcome of a prepared payment by its id alone (submit without a signed transaction), for a client that lost the
   * answer of its submit or the signed transaction (a reload, another login, another passkey): the status of its outbox
   * row, as a repeat submit answers it; 409 `PaymentNotSubmitted` when this service never received its signed
   * transaction (then this service sent nothing, and the payment is `released` with this answer), 410 `PrepareExpired`
   * with its reason when it had ended before, 404 `PrepareNotFound` when there is no such payment. A payment whose
   * transaction is out although it was never submitted here (`SpendTransaction.outState`) is answered with how far that
   * got: 200 `broadcast`, 202 `queued`, or 409 `PaymentSpedUp` or `PaymentCancelled` once it was replaced.
   */
  private async outcome(
    walletAccountId: string,
    blockchain: string,
    prepareId: string,
    payment?: OpenCryptoPaySubmit,
  ): Promise<SubmitResult> {
    const record = await this.preparedOf(walletAccountId, blockchain, prepareId, payment);
    // Submitted without a row of its own: as in {@link submit}.
    if ((await this.store.outgoingOfPrepare(blockchain, record.id, walletAccountId)) || record.submittedAt) {
      return this.answer(blockchain, record, true);
    }
    // Not submitted so far. A signed submit of it may still be on its way (waiting for the spend lock, or in
    // transit), so "not sent" is only true if it stays so: under the spend lock, which every queue holds, the payment
    // is either queued meanwhile (then its outcome is answered) or ended now, so that a later signed submit of it
    // answers 410 and can never send it after this answer.
    // Under the account's lock too, as the signed submit takes them (account, then blockchain).
    const state = await this.store.underSpendLock<'submitted' | 'released' | OutState>(
      blockchain,
      walletAccountId,
      async (spend) => {
        const locked = await spend.lockPrepared(record.id, walletAccountId);
        if (!locked) {
          // Swept in between: it had ended more than a day ago.
          return this.refuseUnlessOut(spend, record.txid, walletError(404, 'PrepareNotFound'));
        }
        if (locked.submittedAt) {
          return 'submitted';
        }
        const out = await spend.outState(locked.txid);
        // One the node refused after it had taken it through another prepared payment ends as well: its answer names a
        // refusal, so a signed submit that arrives later must not send it after all.
        // One that is not live has its end already. So has one the proof of another account blocks, although its row may
        // not say so yet: it is never live again, and its answer stays the one of `check`, 410 without a reason.
        const ends = out === null || out === 'rejected';
        const released = ends && locked.live && (await spend.endPrepared(locked.id, 'released'));
        if (!released && out === null) {
          throw prepareEnded(locked.endReason, locked);
        }
        return out ?? 'released';
      },
    );
    if (state === 'released') {
      throw walletError(409, 'PaymentNotSubmitted');
    }
    return this.answer(blockchain, record, true, state === 'submitted' ? undefined : state);
  }

  /** The account's unresolved payment of the blockchain (its oldest `queued` outbox row), on `db` when given. */
  async unresolved(walletAccountId: string, blockchain: string, db?: Queryable): Promise<BitcoinOutgoingDto | null> {
    const row = await this.store.unresolvedOfAccount(walletAccountId, blockchain, db);
    return row ? outgoingView(row, this.cancelEnabled, this.speedUpEnabled, this.swapEnabled) : null;
  }

  /**
   * Feature `bitcoinSpeedUp`: what the incoming route reads of the unconfirmed history rows of `view` that are not
   * outgoing, on `db` when given, for {@link historyWithSpeedUp}: `stale`, `tooManyAncestors` and `ancestryUnknown`
   * ({@link SpeedUpParents}). Undefined, and nothing read, while it is off.
   */
  async speedUpParents(
    blockchain: string,
    view: { history: readonly HistoryView[] },
    db?: Queryable,
  ): Promise<SpeedUpParents | undefined> {
    if (!this.speedUpEnabled) {
      return undefined;
    }
    const txids = view.history.filter((entry) => !entry.confirmed && entry.direction !== 'outgoing').map((e) => e.txid);
    const { stale, ancestors, cutOff } = await this.store.speedUpParents(blockchain, txids, MAX_ANCESTOR_COUNT, db);
    // A walk the store did not finish within the bounds all rows of this answer share is not known in full: the row
    // says `AncestryUnknown`, unless what it found is beyond the limits already (then it is beyond them in full too);
    // `historyWithSpeedUp` answers `ParentReplaced` and `OutputAlreadySpent` before either.
    const unfinished = new Set(cutOff ?? []);
    return {
      stale: new Set(stale),
      tooManyAncestors: new Set(
        [...ancestors].filter(([, found]) => historyTooManyAncestors(found)).map(([txid]) => txid),
      ),
      ancestryUnknown: new Set(
        [...ancestors]
          .filter(
            ([txid, found]) =>
              historyAncestryUnknown(found) || (unfinished.has(txid) && !historyTooManyAncestors(found)),
          )
          .map(([txid]) => txid),
      ),
    };
  }

  /**
   * Feature `bitcoinSpeedUp`: the history rows of an account answer with `speedUp` and `replacementKind`
   * ({@link historyWithSpeedUp}) while it is on, `parents` ({@link speedUpParents}) read as for the route; while it is
   * off they are answered as they are.
   */
  historyWithSpeedUp<T extends { history: HistoryView[]; utxos: UtxoView[] }>(
    view: T,
    outgoing: readonly BitcoinOutgoingDto[],
    parents?: SpeedUpParents,
  ): T {
    return this.speedUpEnabled
      ? { ...view, history: historyWithSpeedUp(view.history, outgoing, view.utxos, parents) }
      : view;
  }

  /**
   * The outgoing transactions of one wallet of the account (`importId` null: the passkey wallet) that are not final yet
   * or became final recently, newest first, those of a bound device account with its live prepared payments. `account`
   * reads them on its read snapshot (`db`), so they agree with its outputs.
   */
  async outgoing(
    walletAccountId: string,
    blockchain: string,
    importId: string | null,
    db?: Queryable,
  ): Promise<BitcoinOutgoingDto[]> {
    const rows = await this.store.outgoingOfAccount(
      walletAccountId,
      blockchain,
      OUTGOING_RECENT_MS,
      MAX_OUTGOING_IN_VIEW,
      importId,
      db,
      // Feature `bitcoinSpeedUp`: `spentOnward` is read only while it is on.
      this.speedUpEnabled,
    );
    const sent = rows.map((row) => outgoingView(row, this.cancelEnabled, this.speedUpEnabled, this.swapEnabled));
    if (importId === null) {
      return sent;
    }
    const prepared = await this.store.preparedOfDevice(walletAccountId, blockchain, importId, MAX_OUTGOING_IN_VIEW, db);
    return [...prepared.map((row) => preparedView(row, this.speedUpEnabled, this.swapEnabled)), ...sent]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, MAX_OUTGOING_IN_VIEW);
  }

  /**
   * The sales of the account's sent transactions of the blockchain by txid (README.md "Sales"), read on `db` when given
   * (the read snapshot of `account`), for the `sale` of its history rows.
   */
  sales(walletAccountId: string, blockchain: string, db?: Queryable): Promise<Map<string, BitcoinSale>> {
    return this.store.salesOfAccount(walletAccountId, blockchain, MAX_SALES_IN_VIEW, db);
  }

  /**
   * The swaps of the account's sent transactions of the blockchain by txid (README.md "Swap"), for the `swap` of the
   * history rows as {@link sales} for the sales. While the feature `dfxSwap` is off nothing is read and there is none.
   */
  async swaps(walletAccountId: string, blockchain: string, db?: Queryable): Promise<Map<string, PaymentSwap>> {
    return this.swapEnabled
      ? this.store.swapsOfAccount(walletAccountId, blockchain, MAX_SALES_IN_VIEW, db)
      : new Map<string, PaymentSwap>();
  }

  private get swapEnabled(): boolean {
    return this.features?.isEnabled('dfxSwap') === true;
  }

  private get cancelEnabled(): boolean {
    return this.features?.isEnabled('bitcoinCancel') === true;
  }

  private get speedUpEnabled(): boolean {
    return this.features?.isEnabled('bitcoinSpeedUp') === true;
  }

  /**
   * Prepares the replacement that cancels the account's unconfirmed payment `txid` (feature `bitcoinCancel`, README.md
   * "Cancel a payment"): it spends every input of the payment and pays everything but its fee to an own address of
   * the wallet: the change address of the payment, or the address of its first input when it had no change (both are
   * the wallet's: the wallet chose the one and signed for the other). The fee follows {@link replacementFee} with the
   * current `fast` rate, and outbids a stuck cancellation ({@link stuckVersion}) when there is one. The replacement is
   * stored as a prepared payment with `replaces_txid`; the device signs it and `submit` queues it like any payment. 404 `PaymentNotFound` when the account has no such payment of a single-key
   * wallet on this blockchain; the refusals of {@link cancelRefusal}; 409 `PaymentUnresolved` while another payment of
   * the account is queued; 422 `CancelNotAffordable`; and the sync answers of prepare.
   */
  async prepareCancel(
    walletAccountId: string,
    blockchain: string,
    txid: string,
    // The body is optional: without one (no content type) the route passes undefined.
    dto?: BitcoinCancelRequestDto,
  ): Promise<BitcoinCancelPrepareResponseDto> {
    // As for prepare: the derivations for a hardware wallet are part of `hardwareWallets`, refused first while it is off.
    const withDerivation = dto?.bip32Derivation === true;
    if (withDerivation && this.features?.isEnabled('hardwareWallets') !== true) {
      throw WalletErrors.walletFeatureDisabled();
    }
    const network = chainNetwork(this.environment, blockchain);
    if (typeof txid !== 'string' || !TXID_PATTERN.test(txid)) {
      throw walletError(404, 'PaymentNotFound');
    }
    const marketRate = (await this.feeRates(network)).fast;
    await this.assertChainSynced(blockchain);

    const { unsigned, answer } = await this.store.underSpendLock(blockchain, walletAccountId, async (tx) => {
      const requested = await tx.lockOutgoing(txid, walletAccountId);
      if (!requested) {
        throw walletError(404, 'PaymentNotFound');
      }
      // Cancel after a speed-up (README.md "Cancel a payment"): the txid of a speed-up names its payment, which is
      // cancelled; the answer proves the version it replaces, which must be the requested one.
      const payment =
        requested.replacesTxid !== null && requested.replacementKind === 'speedUp'
          ? await tx.lockOutgoing(requested.replacesTxid, walletAccountId)
          : requested;
      if (!payment) {
        throw walletError(404, 'PaymentNotFound');
      }
      await lockPaymentRow(tx, payment, walletAccountId);
      const refusal = cancelRefusal({
        status: payment.status,
        replacesTxid: payment.replacesTxid,
        cancelStatus: payment.cancelStatus,
        cancelStuck: payment.cancelStuck,
        cancelOutdated: payment.cancelOutdated,
        hasDescendant: payment.hasDescendant,
        currentStatus: payment.currentStatus,
        handover: payment.handover,
      });
      if (refusal) {
        throw refusal;
      }
      // The live version is what the cancellation replaces in the mempool and what the device proves (`replacesTxid`,
      // the signed transaction and its fee): an out-of-date version of the payment is refused with the live one.
      if (payment.currentTxid !== txid) {
        throw walletError(409, 'PaymentSpedUp', { replacedBy: payment.currentTxid as string });
      }
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      // A replacement prepared before and not submitted (lost answer, reload, another device) is superseded: one
      // replacement at a time, and submit refuses the older one (410 `PrepareExpired`).
      await tx.endPreparedReplacements(payment.txid, walletAccountId);
      const refund = decodeWalletAddress(network, payment.changeAddress ?? payment.inputs[0].address);
      // A hardware wallet signs only inputs, and recognises the refund as its own, with their BIP-32 derivations.
      const scripts = walletScripts(
        network,
        payment.inputs.map((input) => input.address),
      );
      const derivations = withDerivation
        ? await this.paymentDerivations(tx, network, walletAccountId, scripts, refund)
        : undefined;
      const spent: SpentInput[] = payment.inputs.map(({ txid: inputTxid, vout, value, address }) => ({
        txid: inputTxid,
        vout,
        value,
        script: scripts.get(address) as Uint8Array,
        derivation: derivations?.get(address),
      }));
      const previous = await this.readPreviousTransactions(tx, spent);
      const totalInput = payment.inputs.reduce((sum, input) => sum + input.value, 0);
      // Priced against the live version, or against a stuck cancellation of it: another node may hold either.
      const outbid = stuckVersion(payment) ?? { fee: Number(payment.fee), vsize: signedVsizeOf(payment.rawHex) };
      const fee = replacementFee({
        inputCount: spent.length,
        totalInput,
        originalFee: outbid.fee,
        originalVsize: outbid.vsize,
        marketRate,
      });
      const unsigned = buildUnsignedPayment(
        spent.map((input) => ({
          ...input,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
        })),
        [{ value: fee.refund, script: refund.script, derivation: derivations?.get(refund.address) }],
        RBF_SEQUENCE,
      );
      const inputs: BitcoinPreparedInput[] = payment.inputs.map(({ txid: inputTxid, vout, value, address }) => ({
        txid: inputTxid,
        vout,
        value,
        address,
      }));
      // The refund is the replacement's destination: `submit` queues it with it, and the account shows it so.
      const outputs: BitcoinPreparedOutput[] = [{ address: refund.address, value: fee.refund, kind: 'destination' }];
      await refuseSentAgain(tx, walletAccountId, unsigned.txid);
      await tx.endOldestPrepares(walletAccountId);
      const record = await tx.insertPrepared({
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs,
        amount: fee.refund,
        fee: fee.fee,
        feeRate: fee.feeRate,
        replacesTxid: payment.txid,
      });
      const answer = {
        prepareId: record.id,
        expiresAt: PREPARE_EXPIRES_AT,
        blockchain,
        // The live version it replaces, the requested txid (the payment itself without a speed-up). The prepared row
        // and the outbox record the cancellation against the payment, as every version of it.
        replacesTxid: txid,
        txid: unsigned.txid,
        refundAddress: refund.address,
        refund: fee.refund,
        fee: fee.fee,
        feeRate: fee.feeRate,
        vsize: fee.vsize,
        originalFee: Number(payment.fee),
        originalAmount: Number(payment.amount),
        // The signed payment as the node has it: the device hashes it to `replacesTxid` and proves the payment's fee
        // and size from it and the input amounts of the PSBT, instead of trusting `originalFee`. After a speed-up it is
        // the signed live version (`lockOutgoing` reads the live version's transaction), whose txid is `replacesTxid`.
        originalTransaction: payment.rawHex,
        totalInput,
        inputs,
        outputs,
      };
      return { unsigned, answer };
    });
    return { ...answer, psbt: unsigned.psbt };
  }

  /**
   * Prepares the transaction that takes the coins of an OpenCryptoPay payment back (feature `openCryptoPay`, README.md
   * "OpenCryptoPay"), for a payment the provider was given and whose outcome never came: it spends every input of the
   * payment and pays everything but its fee to `changeAddress`, so at most one of the two can ever be in a block. The fee
   * follows {@link replacementFee} with the requested rate, high enough to replace the payment should the provider have
   * broadcast it after all: a node that replaces only what signals BIP 125 then keeps the payment. Stored with
   * `replaces_txid`, the device signs it, `submit` queues it for the broadcaster of this service. Independent of
   * `bitcoinCancel`. 409 `OpenCryptoPayNotRecoverable` unless the last hand-over is an hour ago, 14 days for a payment the
   * provider accepted, and neither the mempool nor a block has the payment ({@link recoverableAtSql}). One that is out
   * already and that the node refuses only for its fee can be followed by another one at a higher fee, which outbids it:
   * 422 `FeeRateOutOfRange` with `min` for a rate that does not. 409 `PaymentUnresolved` while another payment of
   * the account is queued; 422 `CancelNotAffordable`; the rate and sync answers of prepare.
   */
  async prepareRecovery(
    walletAccountId: string,
    blockchain: string,
    openCryptoPayId: string,
    dto: Pick<BitcoinPrepareRequestDto, 'changeAddress' | 'feeRate' | 'feeRateSatPerVb'>,
  ): Promise<BitcoinPrepareResponseDto & { originalFee: number; originalTransaction: string }> {
    const network = chainNetwork(this.environment, blockchain);
    const refund = decodeWalletAddress(network, dto.changeAddress);
    const { feeRate: marketRate, feeRateLimits } = await this.resolveFeeRate(network, dto);
    await this.assertChainSynced(blockchain);
    // The coins come back to an address the sync service watches, so the wallet sees them.
    const watched = await this.store.watch(
      blockchain,
      walletAccountId,
      [refund.address],
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
    );
    if (!watched) {
      throw walletError(409, 'TooManyAddresses');
    }

    const { unsigned, answer } = await this.store.underSpendLock(blockchain, walletAccountId, async (tx) => {
      const payment = await tx.handedOver(openCryptoPayId, walletAccountId);
      if (payment?.recoverable !== true) {
        throw walletError(409, 'OpenCryptoPayNotRecoverable');
      }
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      await tx.endPreparedReplacements(payment.txid, walletAccountId);
      const inputs: BitcoinPreparedInput[] = payment.inputs.map(({ txid, vout, value, address }) => ({
        txid,
        vout,
        value,
        address,
      }));
      const spent: SpentInput[] = inputs.map(({ txid, vout, value, address }) => ({
        txid,
        vout,
        value,
        script: decodeWalletAddress(network, address).script,
      }));
      const previous = await this.readPreviousTransactions(tx, spent);
      const totalInput = inputs.reduce((sum, input) => sum + input.value, 0);
      const stuck = stuckVersion(payment);
      const outbid = stuck ?? { fee: Number(payment.fee), vsize: signedVsizeOf(payment.rawHex) };
      const fee = replacementFee({
        inputCount: inputs.length,
        totalInput,
        originalFee: outbid.fee,
        originalVsize: outbid.vsize,
        marketRate,
      });
      // The device bounds the fee by the requested rate and by what the payment itself asks for, which it can prove. A
      // stuck recovery it cannot, so a rate that does not outbid that one is refused with the lowest that does.
      if (stuck && fee.fee > feeForVsize(fee.vsize, marketRate)) {
        throw walletError(422, 'FeeRateOutOfRange', {
          min: fee.feeRate,
          max: feeRateLimits?.max ?? MAX_FEE_RATE_SAT_PER_VB,
        });
      }
      const unsigned = buildUnsignedPayment(
        spent.map((input) => ({
          ...input,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
        })),
        [{ value: fee.refund, script: refund.script }],
        RBF_SEQUENCE,
      );
      const outputs: BitcoinPreparedOutput[] = [{ address: refund.address, value: fee.refund, kind: 'destination' }];
      await refuseSentAgain(tx, walletAccountId, unsigned.txid);
      await tx.endOldestPrepares(walletAccountId);
      const record = await tx.insertPrepared({
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs,
        amount: fee.refund,
        fee: fee.fee,
        feeRate: fee.feeRate,
        replacesTxid: payment.txid,
        openCryptoPayId,
      });
      const answer = {
        prepareId: record.id,
        expiresAt: PREPARE_EXPIRES_AT,
        blockchain,
        txid: unsigned.txid,
        destination: refund.address,
        amount: fee.refund,
        fee: fee.fee,
        feeRate: fee.feeRate,
        change: 0,
        changeAddress: null,
        changeAddedToFee: 0,
        vsize: fee.vsize,
        rbf: true,
        totalInput,
        uneconomicalUtxos: 0,
        oversizedUtxos: 0,
        inputs,
        outputs,
        // As for a cancellation: the device reads the coins and the fee of the payment from its signed transaction.
        originalFee: Number(payment.fee),
        originalTransaction: payment.rawHex,
        ...(feeRateLimits ? { feeRateLimits } : {}),
      };
      return { unsigned, answer };
    });
    // The PSBT is written once the lock is free, as in `prepare`.
    return this.withFiat({ ...answer, psbt: unsigned.psbt });
  }

  /**
   * The rate of a speed-up (feature `bitcoinSpeedUp`): `feeRateSatPerVb` as for prepare (400 `FeeRateChoiceInvalid`),
   * within the bounds of a custom fee rate, {@link customFeeRateLimits} of the stored estimates (wide while
   * `nextBlockFee` is on), whatever the switch `customFeeRate` says (422 `FeeRateOutOfRange` with `min` and `max`;
   * 503 `FeeEstimatesStale` or
   * `FeeEstimatesUnavailable` without estimates).
   */
  private async speedUpRate(
    network: BitcoinNetwork,
    rate: unknown,
  ): Promise<{ feeRate: number; feeRateLimits: FeeRateLimits }> {
    if (!isValidFeeRate(rate)) {
      throw walletError(400, 'FeeRateChoiceInvalid');
    }
    // The bounds `custom` of `GET fees` shows: the wide bound while `nextBlockFee` is on, as for prepare.
    const limits = customFeeRateLimits(await this.feeRates(network), this.features?.isEnabled('nextBlockFee') === true);
    if (rate < limits.min || rate > limits.max) {
      throw walletError(422, 'FeeRateOutOfRange', { min: limits.min, max: limits.max });
    }
    return { feeRate: rate, feeRateLimits: limits };
  }

  /**
   * Prepares the speed-up of the account's unconfirmed payment `txid` (feature `bitcoinSpeedUp`, README.md "Speed up a
   * transaction"): a replacement of its live version (the payment, or its newest speed-up that is out) that spends
   * every input of that version, pays the payment's amount to its destination, and pays the higher fee from the change
   * and, when that does not cover it, from further confirmed coins of `addresses` ({@link planSpeedUp}) whose previous
   * transactions fit the bound of prepare after the live version's inputs. It is stored
   * as a prepared payment with `replaces_txid` (the payment) and `replacement_kind` `speedUp`; the device signs it and
   * `submit` queues it like a cancellation. Under the locks of prepare and submit, with the payment's prepared row
   * locked; a new speed-up ends a replacement of the payment that was prepared and not submitted. 404
   * `PaymentNotFound`; the refusals of {@link speedUpRefusal}; 409 `PaymentUnresolved`; the rate refusals of
   * {@link speedUpRate} and {@link planSpeedUp}; and the sync answers of prepare.
   */
  async prepareSpeedUp(
    walletAccountId: string,
    blockchain: string,
    txid: string,
    dto: BitcoinSpeedUpRequestDto,
  ): Promise<BitcoinSpeedUpPrepareResponseDto> {
    const withDerivation = dto.bip32Derivation === true;
    if (withDerivation && this.features?.isEnabled('hardwareWallets') !== true) {
      throw WalletErrors.walletFeatureDisabled();
    }
    const network = chainNetwork(this.environment, blockchain);
    if (typeof txid !== 'string' || !TXID_PATTERN.test(txid)) {
      throw walletError(404, 'PaymentNotFound');
    }
    const addresses =
      dto.addresses === undefined || dto.addresses === null
        ? []
        : decodeWalletAddresses(network, dto.addresses).map((decoded) => decoded.address);
    const { feeRate, feeRateLimits } = await this.speedUpRate(network, dto.feeRateSatPerVb);
    await this.assertChainSynced(blockchain);
    if (addresses.length > 0) {
      await this.assertAddressesSynced(blockchain, walletAccountId, addresses, addresses[0]);
    }

    const { unsigned, answer } = await this.store.underSpendLock(blockchain, walletAccountId, async (tx) => {
      const payment = await tx.lockOutgoing(txid, walletAccountId, null, true);
      if (!payment) {
        throw walletError(404, 'PaymentNotFound');
      }
      await lockPaymentRow(tx, payment, walletAccountId);
      // A stored mempool transaction that spends an output of the live version (also one sent outside this service)
      // counts as a descendant. A payment only prepared on such an output does not: a review the user left has no time
      // limit and would refuse the speed-up for good. Once the speed-up is queued, that payment's own submit answers 410
      // `inputsSpent`. Checked again at submit.
      const refusal = speedUpRefusal({
        status: payment.status,
        replacesTxid: payment.replacesTxid,
        cancelStatus: payment.cancelStatus,
        cancelStuck: payment.cancelStuck,
        cancelOutdated: payment.cancelOutdated,
        currentStatus: payment.currentStatus as OutgoingStatus,
        hasDescendant: payment.hasDescendant || payment.spentOnward === true,
        signals: signalsFromHex(payment.paymentRawHex),
        handover: payment.handover,
      });
      if (refusal) {
        throw refusal;
      }
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      // Every version of the payment from the payment to the live one, so the device can follow the chain from the
      // payment the customer named to the version it replaces (`versionTransactionsHex`); no answer with a gap.
      const versionTransactionsHex = versionChain(
        { txid: payment.txid, rawHex: payment.paymentRawHex as string },
        await tx.paymentSpeedUps(payment.txid, walletAccountId, MAX_PAYMENT_VERSIONS),
        payment.currentTxid as string,
      );
      if (versionTransactionsHex === null) {
        throw walletError(409, 'SpeedUpNotPossible');
      }
      // One replacement at a time: a cancellation or speed-up prepared before and not submitted is superseded. So is
      // every unsubmitted payment from the addresses it may take coins of, as for prepare: a review the user left keeps
      // no coin from the speed-up.
      await tx.endPreparedReplacements(payment.txid, walletAccountId);
      if (addresses.length > 0) {
        await tx.releaseReplacedPrepares(walletAccountId, addresses);
      }
      const current = parseRawTransaction(Buffer.from(payment.rawHex, 'hex'));
      const currentFee = Number(payment.fee);
      const currentVsize = vsizeOf(payment.rawHex.length / 2, current.withoutWitness.length);
      const amount = Number(payment.amount);
      const destination = decodeDestination(network, payment.destination as string);
      // The change address of the live version, or the address of its first input: both are the wallet's.
      const change = decodeWalletAddress(network, payment.changeAddress ?? payment.inputs[0].address);
      // Only confirmed coins: a replacement may not add an unconfirmed input (BIP 125 rule 2).
      // Never one it spends already: a version the node refuses for its fee does not reserve its coins (`inFlightSql`).
      const own = new Set(payment.inputs.map((input) => `${input.txid}:${input.vout}`));
      const spendable =
        addresses.length === 0
          ? []
          : await tx.spendableOutputs(walletAccountId, addresses, false, MAX_SPENDABLE_OUTPUTS_READ);
      const candidates = spendable.filter((output) => !own.has(`${output.txid}:${output.vout}`));
      const ancestors = await tx.mempoolAncestors(
        [...new Set(payment.inputs.map((input) => input.txid))],
        MAX_ANCESTOR_COUNT,
      );
      // The PSBT carries the previous transaction of every input: what the live version's inputs carry
      // counts against the bound of prepare first, the added coins get the rest.
      const livePrevious = await tx.previousTransactions([...new Set(payment.inputs.map((input) => input.txid))]);
      const liveBytes = payment.inputs.reduce((sum, input) => sum + (livePrevious.get(input.txid)?.length ?? 0) / 2, 0);
      const plan = planSpeedUp({
        inputValues: payment.inputs.map((input) => input.value),
        amount,
        destinationScriptLength: destination.script.length,
        currentFee,
        currentVsize,
        outbid: stuckVersion(payment),
        feeRate,
        hasChange: payment.changeAddress !== null,
        candidates,
        previousBytesBudget: MAX_PREVIOUS_TRANSACTIONS_BYTES - liveBytes,
        ancestors,
        // Above the bounds of a custom fee rate a prepare answers FeeRateOutOfRange: the search for `min` stops there.
        maxFeeRate: feeRateLimits.max,
      });
      const inputs: BitcoinPreparedInput[] = [...payment.inputs, ...plan.added].map(
        ({ txid: inputTxid, vout, value, address }) => ({ txid: inputTxid, vout, value, address }),
      );
      const scripts = walletScripts(
        network,
        inputs.map((input) => input.address),
      );
      const derivations = withDerivation
        ? await this.paymentDerivations(tx, network, walletAccountId, scripts, plan.change > 0 ? change : undefined)
        : undefined;
      const spent: SpentInput[] = inputs.map(({ txid: inputTxid, vout, value, address }) => ({
        txid: inputTxid,
        vout,
        value,
        script: scripts.get(address) as Uint8Array,
        derivation: derivations?.get(address),
      }));
      const previous = await this.readPreviousTransactions(tx, spent);
      const outputs: Array<BitcoinPreparedOutput & { script: Uint8Array }> = [
        { address: destination.address, value: amount, kind: 'destination', script: destination.script },
      ];
      if (plan.change > 0) {
        const changeOutput = {
          address: change.address,
          value: plan.change,
          kind: 'change' as const,
          script: change.script,
        };
        // The outputs keep the order of the version it replaces; a new change output gets a random position.
        const destinationFirst =
          payment.changeAddress === null
            ? randomInt(2) === 0
            : current.outputs[0].script.equals(Buffer.from(destination.script));
        if (destinationFirst) {
          outputs.push(changeOutput);
        } else {
          outputs.unshift(changeOutput);
        }
      }
      const unsigned = buildUnsignedPayment(
        spent.map((input) => ({
          ...input,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
        })),
        outputs.map((output) => ({
          value: output.value,
          script: output.script,
          derivation: output.kind === 'change' ? derivations?.get(output.address) : undefined,
        })),
        RBF_SEQUENCE,
      );
      const storedOutputs: BitcoinPreparedOutput[] = outputs.map(({ address, value, kind }) => ({
        address,
        value,
        kind,
      }));
      await refuseSentAgain(tx, walletAccountId, unsigned.txid);
      await tx.endOldestPrepares(walletAccountId);
      const replacementRate = feeRateOf(plan.fee, plan.vsize);
      const record = await tx.insertPrepared({
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs: storedOutputs,
        amount,
        fee: plan.fee,
        feeRate: replacementRate,
        replacesTxid: payment.txid,
        replacementKind: 'speedUp',
      });
      const answer = {
        prepareId: record.id,
        expiresAt: PREPARE_EXPIRES_AT,
        blockchain,
        kind: 'speedUp' as const,
        replacesTxid: payment.txid,
        currentTxid: payment.currentTxid as string,
        versionTransactionsHex,
        txid: unsigned.txid,
        destination: destination.address,
        amount,
        change: plan.change,
        changeAddress: plan.change > 0 ? change.address : null,
        changeAddedToFee: plan.changeAddedToFee,
        currentFee,
        // The rate of the live version with the unconfirmed ancestors it pays for, from which `FeeRateTooLow` counts.
        currentFeeRate: packageRate(currentFee, currentVsize, ancestors),
        fee: plan.fee,
        feeRate: replacementRate,
        // Rounded down, a rate the replacement reaches; `currentFeeRate` is rounded up.
        packageFeeRate: reachedPackageRate(plan.fee, plan.vsize, ancestors),
        additionalFee: plan.fee - currentFee,
        remaining: plan.change,
        vsize: plan.vsize,
        totalInput: plan.totalInput,
        addedInputs: plan.added.length,
        inputs,
        outputs: storedOutputs,
        feeRateLimits,
        originalTransactionHex: payment.rawHex,
        ...(plan.packageFee ? { packageFee: plan.packageFee } : {}),
      };
      return { unsigned, answer };
    });
    return this.withFiat({ ...answer, psbt: unsigned.psbt });
  }

  /**
   * Prepares a child that pays for the unconfirmed incoming transaction `txid` (feature `bitcoinSpeedUp`, README.md
   * "Speed up a transaction"): it spends every unspent output of the transaction at `addresses` (checked like the
   * addresses of prepare) that no payment spends or reserves, as many as fit the bound of prepare ({@link childInputs}),
   * to the address of the first of them, with the fee of
   * {@link planChildPaysForParent}. Stored as a prepared payment with `parent_txid`; the device signs it and `submit`
   * queues it; a child of the account prepared before for the same parent and not submitted is superseded. 404
   * `ParentNotFound` unless a stored transaction with this txid pays one of `addresses` or is a payment of the account;
   * 409 `ParentConfirmed`, `ParentReplaced`, `ParentIsOutgoingPayment`,
   * `OutputNotSpendable`, `OutputAlreadySpent`, `PaymentUnresolved`; 422 `AncestryUnknown`, `PsbtTooLarge` and the
   * refusals of the plan;
   * the rate refusals of {@link speedUpRate}; and the sync answers of prepare.
   */
  async prepareChildPaysForParent(
    walletAccountId: string,
    blockchain: string,
    txid: string,
    dto: BitcoinChildPaysForParentRequestDto,
  ): Promise<BitcoinChildPaysForParentResponseDto> {
    const withDerivation = dto.bip32Derivation === true;
    if (withDerivation && this.features?.isEnabled('hardwareWallets') !== true) {
      throw WalletErrors.walletFeatureDisabled();
    }
    const network = chainNetwork(this.environment, blockchain);
    if (typeof txid !== 'string' || !TXID_PATTERN.test(txid)) {
      throw walletError(404, 'ParentNotFound');
    }
    const decoded = decodeWalletAddresses(network, dto.addresses);
    const addresses = decoded.map((entry) => entry.address);
    const { feeRate, feeRateLimits } = await this.speedUpRate(network, dto.feeRateSatPerVb);
    await this.assertChainSynced(blockchain);
    await this.assertAddressesSynced(blockchain, walletAccountId, addresses, addresses[0]);

    const { unsigned, answer } = await this.store.underSpendLock(blockchain, walletAccountId, async (tx) => {
      const parent = await tx.parentTransaction(txid);
      // Only a transaction that pays one of the account's `addresses`, or a payment the account sent, is answered by
      // its state: any other stored transaction answers as an unknown txid does, so the route tells no account what
      // the service stores of other accounts.
      const sent = parent !== undefined && (await tx.isOutgoingOf(txid, walletAccountId));
      const known =
        sent ||
        (parent !== undefined &&
          paysOneOf(
            parent.rawHex,
            decoded.map((entry) => entry.script),
          ));
      const parentRefusal = parentStateRefusal(known ? parent : undefined);
      if (parentRefusal) {
        throw parentRefusal;
      }
      if (sent) {
        throw walletError(409, 'ParentIsOutgoingPayment');
      }
      // An out-of-date version of a payment (one its sender in this service sped up or cancelled) leaves the mempool
      // once its replacement is accepted, and a child of it with it.
      if ((await tx.staleInputs([txid])).length > 0) {
        throw walletError(409, 'ParentReplaced');
      }
      const unresolved = await tx.unresolved(walletAccountId);
      if (unresolved) {
        throw paymentUnresolved(unresolved);
      }
      // One child of a parent at a time: a child of the account prepared before and not submitted (another fee rate, a
      // reload) is superseded, its outputs of the parent are free again below, and its submit answers 410. So is every
      // unsubmitted payment from `addresses`, as for prepare: a review the user left keeps no output from the child.
      await tx.endPreparedChildren(txid, walletAccountId);
      await tx.releaseReplacedPrepares(walletAccountId, addresses);
      const parentOutputs = await tx.parentOutputs(walletAccountId, txid, addresses);
      if (parentOutputs.length === 0) {
        throw walletError(409, 'OutputNotSpendable');
      }
      const unspent = parentOutputs.filter((output) => !output.taken);
      if (unspent.length === 0) {
        throw walletError(409, 'OutputAlreadySpent');
      }
      // The PSBT carries the parent once per input: as many of its outputs as fit the bound of prepare.
      const free = childInputs(
        unspent,
        (parent as ParentTransaction).rawHex.length / 2,
        MAX_PREVIOUS_TRANSACTIONS_BYTES,
      );
      const ancestors = await tx.mempoolAncestors([txid], MAX_ANCESTOR_COUNT);
      const plan = planChildPaysForParent({
        inputValues: free.map((output) => output.value),
        feeRate,
        parentTxid: txid,
        ancestors,
      });
      const destination = decodeWalletAddress(network, free[0].address);
      const inputs: BitcoinPreparedInput[] = free.map(({ txid: inputTxid, vout, value, address }) => ({
        txid: inputTxid,
        vout,
        value,
        address,
      }));
      const scripts = walletScripts(
        network,
        inputs.map((input) => input.address),
      );
      const derivations = withDerivation
        ? await this.paymentDerivations(tx, network, walletAccountId, scripts, destination)
        : undefined;
      const spent: SpentInput[] = inputs.map(({ txid: inputTxid, vout, value, address }) => ({
        txid: inputTxid,
        vout,
        value,
        script: scripts.get(address) as Uint8Array,
        derivation: derivations?.get(address),
      }));
      const previous = await this.readPreviousTransactions(tx, spent);
      const unsigned = buildUnsignedPayment(
        spent.map((input) => ({
          ...input,
          previousTransaction: (previous.get(input.txid) as ParsedTransaction).withoutWitness,
        })),
        [{ value: plan.value, script: destination.script, derivation: derivations?.get(destination.address) }],
        RBF_SEQUENCE,
      );
      // The output to the wallet is the child's destination: `submit` queues it with it, and the account shows it so.
      const outputs: BitcoinPreparedOutput[] = [
        { address: destination.address, value: plan.value, kind: 'destination' },
      ];
      await refuseSentAgain(tx, walletAccountId, unsigned.txid);
      await tx.endOldestPrepares(walletAccountId);
      const record = await tx.insertPrepared({
        walletAccountId,
        blockchain,
        txid: unsigned.txid,
        psbt: unsigned.storedPsbt,
        inputs,
        outputs,
        amount: plan.value,
        fee: plan.fee,
        feeRate,
        parentTxid: txid,
      });
      const answer = {
        prepareId: record.id,
        expiresAt: PREPARE_EXPIRES_AT,
        blockchain,
        kind: 'childPaysForParent' as const,
        parentTxid: txid,
        txid: unsigned.txid,
        destination: destination.address,
        amount: plan.value,
        currentFee: plan.currentFee,
        currentFeeRate: plan.currentFeeRate,
        fee: plan.fee,
        feeRate: plan.feeRate,
        additionalFee: plan.fee,
        remaining: plan.value,
        vsize: plan.vsize,
        totalInput: plan.totalInput,
        inputs,
        outputs,
        feeRateLimits,
        originalTransactionHex: (parent as ParentTransaction).rawHex,
        packageFee: plan.packageFee,
      };
      return { unsigned, answer };
    });
    return this.withFiat({ ...answer, psbt: unsigned.psbt });
  }

  /**
   * Reads the payment's outgoing row once and maps it to the answer of submit; the DFX Ultra submit
   * (`src/bitcoin/ultra/`) answers the same way. Called only for a submitted payment or one whose transaction is out: one
   * without a row was sent before the outbox existed, or outside of it, and is answered as broadcast, or it is `out`
   * through another prepared payment and is answered with that status: `queued` is not sent yet, and one that a speed-up
   * or cancellation in a block replaced, or that the node refused after it had taken it, is answered with that row, as
   * the prepared payment it was submitted through (409 `PaymentSpedUp` or `PaymentCancelled`, 422 `BroadcastRejected`
   * with the reason `refusedAfterSent`). A caller that did not read how far the transaction got leaves `out` away; for a
   * payment without a row it is read here, since a refused transaction can be sent again through a later prepared
   * payment.
   *
   * A payment whose own row was refused or given up answers by its transaction as well: when that is queued, out or
   * replaced through another prepared payment, with that status, and when the node refused it after it had taken it there,
   * with that reason. Its own refusal would say that nothing was sent and invite a new payment.
   */
  async answer(
    blockchain: string,
    record: PreparedRow,
    alreadySubmitted: boolean,
    out?: OutState,
  ): Promise<SubmitResult> {
    let row = await this.store.outgoingOfPrepare(blockchain, record.id, record.walletAccountId);
    const refused = row?.status === 'rejected' || row?.status === 'failed';
    const state =
      row && !refused
        ? undefined
        : (out ?? (await this.store.underReadSnapshot(blockchain, (read) => read.outState(record.txid))));
    if (state === 'replaced' || state === 'rejected') {
      row = (await this.store.endedOutgoing(blockchain, record.txid)) ?? row;
    } else if (state) {
      row = undefined;
    }
    if (!row) {
      // Queued or out through another prepared payment, whatever became of a row of its own.
      // A `replaced` one without such a row by now: a reorg took the replacement out of its block, and it is sent again.
      // A `rejected` one likewise: the chain sync saw it after all.
      const status = state === 'queued' ? 'queued' : 'broadcast';
      return {
        httpStatus: status === 'queued' ? 202 : 200,
        body: { txid: record.txid, prepareId: record.id, status, alreadySubmitted: true },
      };
    }
    const status = row.status;
    if (status === 'rejected') {
      // The node refused its fee (its mempool can ask for more than the relay minimum), or another transaction in the
      // mempool spends its coins: the cause, for a new prepare. Not for a payment the node had accepted before: other
      // nodes may still hold it, so its answer says that and invites no new one.
      if (row.broadcastAt) {
        throw walletError(422, 'BroadcastRejected', { reason: 'refusedAfterSent' });
      }
      const replacement = Boolean(row.replacesTxid);
      const reason = rejectionReason(row.lastError, replacement);
      throw walletError(422, 'BroadcastRejected', reason ? { reason } : {}, replacement);
    }
    if (status === 'failed') {
      throw walletError(502, 'BroadcastFailed', {}, Boolean(row.replacesTxid));
    }
    if (status === 'replaced' && row.replacedByKind === 'speedUp') {
      // A speed-up of it is in a block (feature `bitcoinSpeedUp`): the payment reached its destination as that one.
      throw walletError(409, 'PaymentSpedUp', { replacedBy: row.replacedByTxid as string });
    }
    if (status === 'replaced') {
      // Its cancelling replacement is in a block (feature `bitcoinCancel`): it never reached its destination.
      throw walletError(409, 'PaymentCancelled');
    }
    return {
      httpStatus: status === 'queued' ? 202 : 200,
      body: { txid: record.txid, prepareId: record.id, status, alreadySubmitted },
    };
  }

  /** 503 `ChainSyncStale` while the sync service has no current tip or its index lags behind its node. */
  private async assertChainSynced(blockchain: string): Promise<void> {
    if (chainSyncStale(await this.store.chainTip(blockchain))) {
      throw walletError(503, 'ChainSyncStale');
    }
  }

  /**
   * Asks the sync service to watch the spending addresses and the change address, answers 409
   * `AccountSyncPending` while a spending address is not synced (new, not synced since the wallet account first asked
   * for it, rolled back, or failed last time) or the account may not spend from it (`BitcoinSendStore.foreignAddresses`:
   * another account owns it, or a descriptor of another account derives it). Both cases get the same answer after the
   * same reads, so, for an address no descriptor of the account derives, the first answer does not tell whether it
   * belongs to another wallet account; after one sync pass it does, since an unclaimed address then goes on to the coin
   * selection while an owned one stays refused. For an address of the account's own descriptor it tells at once: an
   * unclaimed one is visible without a pass (README, `POST prepare`, "What remains"). Prepare claims no
   * address; a submit with valid signatures claims the addresses of its inputs.
   */
  private async assertAddressesSynced(
    blockchain: string,
    walletAccountId: string,
    addresses: readonly string[],
    changeAddress: string,
  ): Promise<void> {
    const statuses = await this.store.watch(
      blockchain,
      walletAccountId,
      [...new Set([...addresses, changeAddress])],
      MAX_REQUESTED_ADDRESSES_PER_ACCOUNT,
    );
    if (!statuses) {
      throw walletError(409, 'TooManyAddresses');
    }
    const foreign = await this.store.foreignAddresses(blockchain, walletAccountId, addresses);
    const synced = (address: string) => (statuses.get(address) as WatchedStatus) === 'synced';
    if (foreign.length > 0 || !addresses.every(synced)) {
      throw walletError(409, 'AccountSyncPending');
    }
    // One payment spends the coins of one wallet: the passkey wallet, one imported seed (M-03 part B), or one
    // private-key wallet (README, "Wallets"). Checked only after the addresses proved to be the account's, so the
    // answer tells nothing about another account.
    if (await this.store.spansWallets(blockchain, walletAccountId, addresses)) {
      throw walletError(400, 'AddressesOfSeveralWallets');
    }
  }

  /**
   * The derivations ({@link knownDerivations}) of the input addresses of a replacement or a child, with their
   * `scripts`, and of its own output, when it has one.
   */
  private async paymentDerivations(
    tx: SpendTransaction,
    network: BitcoinNetwork,
    walletAccountId: string,
    scripts: ReadonlyMap<string, Uint8Array>,
    output: DecodedAddress | undefined,
  ): Promise<Map<string, Bip32Derivation>> {
    const keyed = new Map(scripts);
    if (output) {
      keyed.set(output.address, output.script);
    }
    return knownDerivations(network, await this.storedDerivations(tx, walletAccountId, keyed), keyed);
  }

  /**
   * The stored derivations of the addresses of `keyed`, from the registered descriptor or the bound device account that
   * derives them. 409 `AccountSyncPending` while the sync service still adds the public key of one a device account
   * holds: such a payment has up to 200 inputs, too many keys to derive in a request.
   */
  private async storedDerivations(
    tx: SpendTransaction,
    walletAccountId: string,
    keyed: ReadonlyMap<string, Uint8Array>,
  ): Promise<StoredDerivation[]> {
    const rows = await tx.derivations(walletAccountId, [...keyed.keys()]);
    if (rows.some((row) => row.keyMissing)) {
      throw walletError(409, 'AccountSyncPending');
    }
    return rows;
  }

  /**
   * Reads the previous transactions of the selected `inputs` from `btc_transaction`, each once. Each must be stored,
   * parse with the requested txid, and pay exactly the output's value to the wallet address's script at `vout`.
   * Anything else means the sync service is in the middle of an update (a reorg, a replaced transaction): 409
   * `AccountSyncPending`, and the client tries again.
   */
  private async readPreviousTransactions(tx: SpendTransaction, inputs: SpentInput[]): Promise<PreviousTransactions> {
    const previous: PreviousTransactions = new Map();
    const txids = [...new Set(inputs.map((input) => input.txid))];
    const stored = await tx.previousTransactions(txids);
    for (const txid of txids) {
      const hex = stored.get(txid);
      let parsed: ParsedTransaction | undefined;
      try {
        parsed =
          hex === undefined ? undefined : parseRawTransaction(Buffer.from(hex, 'hex'), MAX_PREVIOUS_TRANSACTION_BYTES);
      } catch {
        parsed = undefined;
      }
      if (!parsed || parsed.txid !== txid) {
        throw walletError(409, 'AccountSyncPending');
      }
      previous.set(txid, parsed);
    }
    for (const input of inputs) {
      const output = (previous.get(input.txid) as ParsedTransaction).outputs[input.vout];
      if (!output || output.value !== BigInt(input.value) || !output.script.equals(Buffer.from(input.script))) {
        throw walletError(409, 'AccountSyncPending');
      }
    }
    return previous;
  }

  /**
   * The fee rate of a prepare: a choice from the stored estimates, or an explicit rate, a multiple of 0.1 sat/vB from
   * the relay minimum of 0.1 to 1000 sat/vB ({@link isValidFeeRate}). While the feature
   * `customFeeRate` is on, an explicit rate must lie within {@link customFeeRateLimits} of the stored estimates (the
   * wide bound while `nextBlockFee` is on as well; 503
   * `FeeEstimatesStale` or `FeeEstimatesUnavailable` like a choice when they are missing, 422 `FeeRateOutOfRange` with
   * `min` and `max` outside them), and the limits go into the answer; while it is off, an explicit rate reads no
   * estimate, as before the feature.
   */
  private async resolveFeeRate(
    network: BitcoinNetwork,
    dto: Pick<BitcoinPrepareRequestDto, 'feeRate' | 'feeRateSatPerVb'>,
  ): Promise<{ feeRate: number; feeRateLimits?: FeeRateLimits }> {
    const hasChoice = dto.feeRate !== undefined && dto.feeRate !== null;
    const hasExplicit = dto.feeRateSatPerVb !== undefined && dto.feeRateSatPerVb !== null;
    if (hasChoice === hasExplicit) {
      throw walletError(400, 'FeeRateChoiceInvalid');
    }
    if (hasExplicit) {
      const rate = dto.feeRateSatPerVb;
      if (!isValidFeeRate(rate)) {
        throw walletError(400, 'FeeRateChoiceInvalid');
      }
      if (this.features?.isEnabled('customFeeRate') !== true) {
        return { feeRate: rate };
      }
      // Feature nextBlockFee: the wide bound (the relay minimum to MAX_FEE_RATE_SAT_PER_VB), still only with fresh
      // estimates.
      const limits = customFeeRateLimits(
        await this.feeRates(network),
        this.features?.isEnabled('nextBlockFee') === true,
      );
      if (rate < limits.min || rate > limits.max) {
        throw walletError(422, 'FeeRateOutOfRange', { min: limits.min, max: limits.max });
      }
      return { feeRate: rate, feeRateLimits: limits };
    }
    if (!FEE_RATE_CHOICES.includes(dto.feeRate)) {
      throw walletError(400, 'FeeRateChoiceInvalid');
    }
    return { feeRate: (await this.feeRates(network))[dto.feeRate] };
  }

  /**
   * The fee rates from `btc_fee_estimate`: 503 `FeeEstimatesStale` when the row is missing or older than
   * {@link MAX_FEE_AGE_MS}; without any estimate the fallback rates of a test network (Mutinynet, and testnet4 and
   * regtest on `loc`), in every environment alike, else 503 `FeeEstimatesUnavailable`.
   */
  private async feeRates(network: BitcoinNetwork): Promise<FeeRates> {
    const stored = await this.store.feeEstimates(network.blockchain);
    if (!stored || stored.ageMs > MAX_FEE_AGE_MS) {
      throw walletError(503, 'FeeEstimatesStale');
    }
    const rates = feeRatesFromEstimates(storedEstimates(stored.estimates));
    if (rates) {
      return rates;
    }
    if (network.feeFallback) {
      return { ...network.feeFallback };
    }
    throw walletError(503, 'FeeEstimatesUnavailable');
  }
}
