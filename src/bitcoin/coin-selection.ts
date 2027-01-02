import { walletError } from '../common/wallet-error';
import { DUST_THRESHOLD } from './bitcoin-network';
import { feeForVsize, isValidFeeRate } from './fee-estimates';

/** 21 million BTC in sats. */
export const MAX_MONEY_SATS = 2_100_000_000_000_000;

/** Inputs per prepared transaction. Selection that needs more answers 422 `TooManyInputs`. */
export const MAX_INPUTS = 200;

/** P2WPKH output script: OP_0 <20-byte hash>. */
export const P2WPKH_SCRIPT_LENGTH = 22;

/** Change is P2WPKH; change below this value is not created and is added to the fee instead. */
export const CHANGE_DUST_THRESHOLD = DUST_THRESHOLD.wpkh;

/**
 * Upper bound of a signed P2WPKH input in vbytes: 41 bytes outside the witness (outpoint 36, empty script 1,
 * sequence 4) = 164 weight units, plus a witness of 108 weight units (item count 1, a 72-byte signature with its
 * length byte, a 33-byte public key with its length byte). 272 / 4 = 68.
 */
export const P2WPKH_INPUT_VBYTES = 68;

const P2WPKH_INPUT_BASE_BYTES = 41;
const P2WPKH_INPUT_WITNESS_WEIGHT = 108;
const SEGWIT_MARKER_FLAG_WEIGHT = 2;

/** What one signed input of the wallet costs and what its change output looks like. */
export type SpendProfile = {
  /** Bytes of a signed input outside the witness. */
  inputBaseBytes: number;
  /** Upper bound of the weight of a signed input's witness. */
  inputWitnessWeight: number;
  /** Upper bound of a signed input in vbytes, rounded up; an output worth less than this times the fee is uneconomical. */
  inputVbytes: number;
  changeScriptLength: number;
  /** Change below this value is not created and is added to the fee instead. */
  changeDust: number;
};

/** The passkey wallet: P2WPKH inputs and P2WPKH change. */
export const P2WPKH_SPEND: SpendProfile = Object.freeze({
  inputBaseBytes: P2WPKH_INPUT_BASE_BYTES,
  inputWitnessWeight: P2WPKH_INPUT_WITNESS_WEIGHT,
  inputVbytes: P2WPKH_INPUT_VBYTES,
  changeScriptLength: P2WPKH_SCRIPT_LENGTH,
  changeDust: DUST_THRESHOLD.wpkh,
});

export type SelectableUtxo = {
  txid: string;
  vout: number;
  value: number;
  address: string;
  confirmed: boolean;
};

export type CoinSelectionRequest = {
  utxos: SelectableUtxo[];
  /** Integer sats, or `max` to send everything spendable minus the fee. */
  amount: number | 'max';
  /** sat/vB, a multiple of 0.1 from 0.1 to 1000 ({@link isValidFeeRate}); a fee is `ceil(rate × vsize)` sats. */
  feeRate: number;
  destinationScriptLength: number;
  destinationDust: number;
  /** The inputs and the change of the wallet; P2WPKH ({@link P2WPKH_SPEND}) when absent. */
  spend?: SpendProfile;
  /**
   * Integer sats the fee must carry on top of the fee rate times the vsize: the fee the unconfirmed parents of the
   * inputs lack for the fee rate (child pays for parent, `packageFeeDeficit`). 0 when absent.
   */
  extraFee?: number;
  /** A fixed amount spends every economical UTXO given, not only as many as it needs (the inputs are already chosen). */
  spendAll?: boolean;
};

export type CoinSelection = {
  inputs: SelectableUtxo[];
  totalInput: number;
  amount: number;
  fee: number;
  /** 0 when no change output is created. */
  change: number;
  vsize: number;
  /** Change below the dust threshold that went to the fee instead of a change output. 0 otherwise. */
  changeAddedToFee: number;
  /** UTXOs left out because spending them costs at least their value at this fee rate. */
  uneconomicalUtxos: number;
};

export function varIntSize(value: number): number {
  if (value < 0xfd) {
    return 1;
  }
  if (value <= 0xffff) {
    return 3;
  }
  return value <= 0xffffffff ? 5 : 9;
}

/**
 * Virtual size in vbytes of a version 2 transaction with `inputCount` signed inputs of `spend` (P2WPKH by default) and
 * outputs with the given script lengths. Signatures are counted at their maximum length, so the estimate never
 * undershoots.
 */
export function estimateVsize(
  inputCount: number,
  outputScriptLengths: number[],
  spend: SpendProfile = P2WPKH_SPEND,
): number {
  const outputs = outputScriptLengths.reduce((sum, length) => sum + 8 + varIntSize(length) + length, 0);
  const base =
    4 +
    varIntSize(inputCount) +
    inputCount * spend.inputBaseBytes +
    varIntSize(outputScriptLengths.length) +
    outputs +
    4;
  const witness = SEGWIT_MARKER_FLAG_WEIGHT + inputCount * spend.inputWitnessWeight;
  return Math.ceil((base * 4 + witness) / 4);
}

/**
 * Bytes one signature can be shorter than the 72 bytes {@link estimateVsize} counts, for {@link leastVsize}: each
 * leading zero byte of its two numbers shortens it by one, so a signature 8 bytes shorter is no practical case (seven
 * zero bytes beyond the usual form, once in 2^56 signatures).
 */
export const SIGNATURE_SHORTFALL_BYTES = 8;

/**
 * The size {@link estimateVsize} counts, with every signature at its shortest: a signed transaction is never smaller, so
 * a fee that is too low for this size is too low for certain. `signatures` per input: 1 for P2WPKH.
 */
export function leastVsize(
  inputCount: number,
  outputScriptLengths: number[],
  spend: SpendProfile,
  signatures: number,
): number {
  return estimateVsize(inputCount, outputScriptLengths, {
    ...spend,
    inputWitnessWeight: spend.inputWitnessWeight - signatures * SIGNATURE_SHORTFALL_BYTES,
  });
}

/**
 * The order of {@link selectCoins}: confirmed outputs first, so unconfirmed ones are spent only when the confirmed ones
 * do not pay; within each, largest value first, then by txid and vout.
 */
export function compareUtxos(a: SelectableUtxo, b: SelectableUtxo): number {
  if (a.confirmed !== b.confirmed) {
    return a.confirmed ? -1 : 1;
  }
  if (a.value !== b.value) {
    return b.value - a.value;
  }
  if (a.txid !== b.txid) {
    return a.txid < b.txid ? -1 : 1;
  }
  return a.vout - b.vout;
}

function assertInteger(value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error('Coin selection received a non-integer amount');
  }
}

/**
 * Deterministic largest-first selection over P2WPKH UTXOs, confirmed ones first ({@link compareUtxos}). All amounts
 * are integer sats.
 *
 * - The fee is `ceil(fee rate x vsize)` sats ({@link feeForVsize}), so it never pays less than the chosen rate, plus
 *   `extraFee` (the deficit of unconfirmed parents, 0 by default).
 * - UTXOs whose value does not exceed the cost of spending them (68 vB x fee rate) are left out.
 * - A change output is created only when it is at least the P2WPKH dust threshold (294 sats); a smaller remainder
 *   is added to the fee and reported as `changeAddedToFee`.
 * - Errors (all 422): `AmountBelowDust` when the amount is below the destination's dust threshold,
 *   `InsufficientFunds`, `TooManyInputs` above {@link MAX_INPUTS}, and `FeeExceedsAmount` when the fee is higher
 *   than the amount that reaches the destination; it names `extraFee` as its `packageFee`, so the user is told when
 *   the fee is high because it also pays for unconfirmed parents.
 */
export function selectCoins(request: CoinSelectionRequest): CoinSelection {
  const { feeRate, destinationScriptLength, destinationDust } = request;
  const spend = request.spend ?? P2WPKH_SPEND;
  const extraFee = request.extraFee ?? 0;
  if (!isValidFeeRate(feeRate)) {
    throw new Error('Coin selection received an invalid fee rate');
  }
  assertInteger(extraFee, 0);
  // Zero-value outputs are valid on chain and anyone can send one to a wallet address; they are counted as
  // uneconomical below and never spent.
  request.utxos.forEach((utxo) => assertInteger(utxo.value, 0));
  const ordered = [...request.utxos].sort(compareUtxos);
  const spendable = ordered.filter((utxo) => utxo.value > feeForVsize(spend.inputVbytes, feeRate));
  const uneconomicalUtxos = ordered.length - spendable.length;
  const destinationOnly = [destinationScriptLength];
  const withChange = [destinationScriptLength, spend.changeScriptLength];

  if (request.amount === 'max') {
    if (spendable.length === 0) {
      throw walletError(422, 'InsufficientFunds');
    }
    if (spendable.length > MAX_INPUTS) {
      throw walletError(422, 'TooManyInputs');
    }
    const totalInput = spendable.reduce((sum, utxo) => sum + utxo.value, 0);
    const vsize = estimateVsize(spendable.length, destinationOnly, spend);
    const fee = feeForVsize(vsize, feeRate) + extraFee;
    const amount = totalInput - fee;
    if (amount <= 0) {
      throw walletError(422, 'InsufficientFunds');
    }
    if (amount < destinationDust) {
      throw walletError(422, 'AmountBelowDust');
    }
    if (fee > amount) {
      throw walletError(422, 'FeeExceedsAmount', { packageFee: extraFee });
    }
    return {
      inputs: spendable,
      totalInput,
      amount,
      fee,
      change: 0,
      vsize,
      changeAddedToFee: 0,
      uneconomicalUtxos,
    };
  }

  const amount = request.amount;
  assertInteger(amount, 1);
  if (amount < destinationDust) {
    throw walletError(422, 'AmountBelowDust');
  }
  const inputs: SelectableUtxo[] = [];
  let totalInput = 0;
  for (const utxo of spendable) {
    if (inputs.length === MAX_INPUTS) {
      throw walletError(422, 'TooManyInputs');
    }
    inputs.push(utxo);
    totalInput += utxo.value;
    if (request.spendAll === true && inputs.length < spendable.length) {
      continue;
    }
    const vsizeWithoutChange = estimateVsize(inputs.length, destinationOnly, spend);
    const feeWithoutChange = feeForVsize(vsizeWithoutChange, feeRate) + extraFee;
    if (totalInput < amount + feeWithoutChange) {
      continue;
    }
    const vsizeWithChange = estimateVsize(inputs.length, withChange, spend);
    const feeWithChange = feeForVsize(vsizeWithChange, feeRate) + extraFee;
    const change = totalInput - amount - feeWithChange;
    const selection: CoinSelection =
      change >= spend.changeDust
        ? {
            inputs,
            totalInput,
            amount,
            fee: feeWithChange,
            change,
            vsize: vsizeWithChange,
            changeAddedToFee: 0,
            uneconomicalUtxos,
          }
        : {
            inputs,
            totalInput,
            amount,
            fee: totalInput - amount,
            change: 0,
            vsize: vsizeWithoutChange,
            changeAddedToFee: totalInput - amount - feeWithoutChange,
            uneconomicalUtxos,
          };
    if (selection.fee > amount) {
      throw walletError(422, 'FeeExceedsAmount', { packageFee: extraFee });
    }
    return selection;
  }
  throw walletError(422, 'InsufficientFunds');
}
