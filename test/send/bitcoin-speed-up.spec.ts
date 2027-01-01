import * as btc from '@scure/btc-signer';
import { HttpException } from '@nestjs/common';
import { isDeepStrictEqual } from 'util';
import type { HistoryView, UtxoView } from '../../src/bitcoin/account-view';
import {
  MAX_LIVE_PREPARES,
  MAX_PAYMENT_VERSIONS,
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
} from '../../src/bitcoin/bitcoin-limits';
import { txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import { outgoingView, signalsFromHex } from '../../src/bitcoin/bitcoin-send.service';
import { OutgoingRow } from '../../src/bitcoin/bitcoin-send.store';
import {
  AncestorPackage,
  HistorySpeedUpView,
  SpeedUpFacts,
  childInputs,
  errorCode,
  exceedsAncestorLimits,
  historyAncestryUnknown,
  historyTooManyAncestors,
  historyWithSpeedUp,
  ownRateAbove,
  packageRate,
  parentStateRefusal,
  paysOneOf,
  planChildPaysForParent as planChild,
  planSpeedUp,
  reachedPackageRate,
  signalsReplaceability,
  speedUpRefusal,
  speedUpView,
  txidBefore,
  versionChain,
} from '../../src/bitcoin/bitcoin-speed-up';
import * as speedUpRules from '../../src/bitcoin/bitcoin-speed-up';
import { REGTEST_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { MAX_INPUTS, estimateVsize } from '../../src/bitcoin/coin-selection';
import { feeForVsize, feeRateOf, reachedFeeRateOf } from '../../src/bitcoin/fee-estimates';
import {
  MAX_ANCESTOR_COUNT,
  MAX_ANCESTOR_VSIZE,
  MempoolAncestor,
  packageFeeDeficit,
} from '../../src/bitcoin/package-fee';
import { PriceValueService } from '../../src/prices/price-value.service';
import { RBF_SEQUENCE } from '../../src/bitcoin/psbt-builder';
import { parseRawTransaction } from '../../src/bitcoin/raw-transaction';
import { WALLET_ERROR_CATALOG } from '../../src/common/wallet-error-catalog';
import { walletCode, walletCodeAsync } from '../bitcoin-fixtures';
import { featuresWith } from '../wallet-features.fixtures';
import {
  ACCOUNT,
  CHANGE,
  DESTINATION,
  FOREIGN,
  OTHER_ACCOUNT,
  RECEIVE,
  prepareDto,
  sendSetup,
  signedHex,
} from './send.fixtures';

// Speeding up an unconfirmed transaction (feature bitcoinSpeedUp, README.md "Speed up a transaction"): the rules of
// src/bitcoin/bitcoin-speed-up.ts and the two prepares, the submit and the account fields of BitcoinSendService.

const REGTEST = 'BitcoinRegtest';
const TXID = 'a'.repeat(64);
/** An unconfirmed incoming history row; `txid` is set by the test. */
const HISTORY_ENTRY: HistoryView = {
  txid: TXID,
  confirmed: false,
  height: null,
  time: null,
  confirmations: 0,
  netAmount: 1,
  fee: 1,
  direction: 'incoming',
};
// The services of these tests have no confirmation check: with transactionPasskeyConfirmation on they would refuse every
// signed submit (fail closed), so it is off here. The confirmation of a speed-up and of a child is tested in
// transaction-confirmation.spec.ts.
const NO_CONFIRMATION = { transactionPasskeyConfirmation: false };
/** `isEnabled` with bitcoinSpeedUp switched off at runtime; the confirmation stays off as above. */
const speedUpOff = (feature: string) => feature !== 'bitcoinSpeedUp' && feature !== 'transactionPasskeyConfirmation';

/** The floor `planSpeedUp` refuses below with `FeeRateTooLow`: the live version's package rate plus 0.1 sat/vB. */
const minimumSpeedUpRate = (fee: number, vsize: number, ancestors: ReadonlyMap<string, MempoolAncestor> = new Map()) =>
  (Math.round(packageRate(fee, vsize, ancestors) * 10) + 1) / 10;

const details = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch (error) {
    return (error as HttpException).getResponse() as Record<string, unknown>;
  }
  throw new Error('Expected a wallet error');
};

describe('the rules of a speed-up', () => {
  const facts = (change: Partial<SpeedUpFacts> = {}): SpeedUpFacts => ({
    status: 'broadcast',
    replacesTxid: null,
    cancelStatus: null,
    currentStatus: 'broadcast',
    hasDescendant: false,
    signals: true,
    ...change,
  });
  const codeOf = (change: Partial<SpeedUpFacts>) => {
    const refusal = speedUpRefusal(facts(change));
    return refusal === null ? null : errorCode(refusal);
  };

  it.each<[Partial<SpeedUpFacts>, string | null]>([
    [{}, null],
    [{ cancelStatus: 'rejected' }, null],
    [{ cancelStatus: 'failed' }, null],
    [{ replacesTxid: TXID }, 'SpeedUpNotPossible'],
    [{ status: 'confirmed' }, 'PaymentAlreadyConfirmed'],
    [{ currentStatus: 'confirmed' }, 'PaymentAlreadyConfirmed'],
    // Replaced by its speed-up in a block (also an older one while a newer one is out): the store reads that speed-up
    // as the live version, so the payment reached its destination.
    [{ status: 'replaced', currentStatus: 'confirmed' }, 'PaymentAlreadyConfirmed'],
    [{ status: 'replaced', currentStatus: 'confirmed', cancelStatus: 'broadcast' }, 'PaymentAlreadyConfirmed'],
    [{ status: 'replaced' }, 'PaymentCancelled'],
    [{ cancelStatus: 'confirmed' }, 'PaymentCancelled'],
    [{ status: 'queued' }, 'PaymentNotBroadcast'],
    [{ currentStatus: 'queued' }, 'PaymentNotBroadcast'],
    [{ status: 'rejected' }, 'SpeedUpNotPossible'],
    [{ status: 'failed' }, 'SpeedUpNotPossible'],
    [{ cancelStatus: 'queued' }, 'CancelPending'],
    [{ cancelStatus: 'broadcast' }, 'CancelPending'],
    // A stuck cancellation can be outbid, and one a speed-up outbid is history.
    [{ cancelStatus: 'broadcast', cancelStuck: true }, null],
    [{ cancelStatus: 'broadcast', cancelOutdated: true }, null],
    [{ cancelStatus: 'queued', cancelStuck: true }, 'CancelPending'],
    [{ hasDescendant: true }, 'PaymentSpentOnward'],
    [{ signals: false }, 'PaymentNotReplaceable'],
  ])('%j is refused with %s', (change, code) => {
    expect(codeOf(change)).toBe(code);
  });

  it('reads the state of a parent', () => {
    const code = (parent: Parameters<typeof parentStateRefusal>[0]) => {
      const refusal = parentStateRefusal(parent);
      return refusal === null ? null : [refusal.getStatus(), errorCode(refusal)];
    };
    expect(code(undefined)).toEqual([404, 'ParentNotFound']);
    expect(code({ status: 'confirmed', blockHeight: 100, rawHex: '' })).toEqual([409, 'ParentConfirmed']);
    // A block height counts even while the status still says mempool.
    expect(code({ status: 'mempool', blockHeight: 100, rawHex: '' })).toEqual([409, 'ParentConfirmed']);
    expect(code({ status: 'dropped', blockHeight: null, rawHex: '' })).toEqual([409, 'ParentReplaced']);
    expect(code({ status: 'mempool', blockHeight: null, rawHex: '' })).toBeNull();
  });

  it('answers the versions of a payment as a chain, or null instead of a gap', () => {
    const { store } = sendSetup();
    // Distinct transactions by their value.
    const version = (value: number) => {
      const output = store.fund(value, '9', RECEIVE, false);
      return { txid: output.txid, rawHex: store.transactions.get(output.txid) as string };
    };
    const [payment, one, two] = [version(30_000), version(30_001), version(30_002)];
    expect(versionChain(payment, [], payment.txid)).toEqual([payment.rawHex]);
    expect(versionChain(payment, [one, two], two.txid)).toEqual([payment.rawHex, one.rawHex, two.rawHex]);
    // A txid stored twice is one version, at its first place.
    expect(versionChain(payment, [one, one, two], two.txid)).toEqual([payment.rawHex, one.rawHex, two.rawHex]);
    expect(versionChain(payment, [one, two, one], one.txid)).toBeNull();
    // The last version must be the one that is replaced.
    expect(versionChain(payment, [one, two], one.txid)).toBeNull();
    expect(versionChain(payment, [], one.txid)).toBeNull();
    // A transaction that cannot be read, or that is not the one of its txid.
    expect(versionChain(payment, [{ txid: one.txid, rawHex: 'zz' }], one.txid)).toBeNull();
    expect(versionChain(payment, [{ txid: one.txid, rawHex: two.rawHex }], one.txid)).toBeNull();
    expect(versionChain({ txid: payment.txid, rawHex: one.rawHex }, [], payment.txid)).toBeNull();
    // At most MAX_PAYMENT_VERSIONS versions.
    const many = Array.from({ length: MAX_PAYMENT_VERSIONS }, (_, index) => version(40_000 + index));
    expect(versionChain(payment, many.slice(1), many[MAX_PAYMENT_VERSIONS - 1].txid)).toHaveLength(
      MAX_PAYMENT_VERSIONS,
    );
    expect(versionChain(payment, many, many[MAX_PAYMENT_VERSIONS - 1].txid)).toBeNull();
  });

  it('reads whether a stored transaction pays one of the scripts', () => {
    const { store } = sendSetup();
    const output = store.fund(30_000, '7', RECEIVE, false);
    const rawHex = store.transactions.get(output.txid) as string;
    const script = (address: string) => btc.OutScript.encode(btc.Address(REGTEST_PARAMS).decode(address));
    expect(paysOneOf(rawHex, [script(RECEIVE)])).toBe(true);
    expect(paysOneOf(rawHex, [script(CHANGE), script(RECEIVE)])).toBe(true);
    expect(paysOneOf(rawHex, [script(CHANGE)])).toBe(false);
    expect(paysOneOf(rawHex, [])).toBe(false);
    // A stored transaction that cannot be read pays nobody.
    expect(paysOneOf('', [script(RECEIVE)])).toBe(false);
    expect(paysOneOf('zz', [script(RECEIVE)])).toBe(false);
  });

  it('answers speedUp of a row as possible or with the code', () => {
    expect(speedUpView(null)).toEqual({ possible: true });
    expect(speedUpView(speedUpRefusal(facts({ signals: false })))).toEqual({
      possible: false,
      reason: 'PaymentNotReplaceable',
    });
  });

  it('reads BIP 125 signalling from the sequences', () => {
    const tx = (sequences: number[]) =>
      ({ inputs: sequences.map((sequence) => ({ sequence })) }) as Parameters<typeof signalsReplaceability>[0];
    expect(signalsReplaceability(tx([0xfffffffd]))).toBe(true);
    expect(signalsReplaceability(tx([0xffffffff, 0xfffffffd]))).toBe(true);
    expect(signalsReplaceability(tx([0xfffffffe]))).toBe(false);
    expect(signalsReplaceability(tx([0xffffffff]))).toBe(false);
    expect(signalsFromHex(undefined)).toBe(false);
    expect(signalsFromHex(null)).toBe(false);
    expect(signalsFromHex('zz')).toBe(false);
  });

  it('has a user message for every code of the two routes', () => {
    for (const code of [
      'SpeedUpNotPossible',
      'PaymentAlreadyConfirmed',
      'PaymentSpentOnward',
      'PaymentNotReplaceable',
      'FeeRateTooLow',
      'SpeedUpSendsEverything',
      'PaymentSpedUp',
      'ParentNotFound',
      'ParentConfirmed',
      'ParentReplaced',
      'ParentIsOutgoingPayment',
      'OutputNotSpendable',
      'OutputAlreadySpent',
      'OutputBelowCost',
      'AncestryUnknown',
      'ParentFeeSufficient',
      'PaymentCancelled',
      'CancelPending',
      'PaymentNotBroadcast',
      'InsufficientFunds',
      'PsbtTooLarge',
    ]) {
      expect(WALLET_ERROR_CATALOG[code]?.userMessage).toEqual(expect.any(String));
    }
    expect(WALLET_ERROR_CATALOG.AncestryUnknown.retryable).toBe(true);
    expect(WALLET_ERROR_CATALOG.FeeRateTooLow.retryable).toBe(false);
  });
});

describe('the plan of a replace-by-fee speed-up', () => {
  const coin = (value: number, id = String(value), previousBytes = 200) => ({ value, id, previousBytes });
  const base = {
    inputValues: [100_000],
    amount: 40_000,
    destinationScriptLength: 22,
    currentFee: 282,
    currentVsize: 141,
    feeRate: 10,
    hasChange: true,
    candidates: [] as Array<{ value: number; id: string; previousBytes: number }>,
    previousBytesBudget: MAX_PREVIOUS_TRANSACTIONS_BYTES,
    ancestors: new Map<string, MempoolAncestor>(),
    maxFeeRate: 1_000,
  };

  // The coins a speed-up adds stay within the bound of prepare on the previous transactions of the PSBT.
  it('skips a coin whose previous transaction does not fit the rest of the budget', () => {
    const tight = { ...base, inputValues: [41_000], feeRate: 15 };
    // 5,000 carries 600 bytes of the 1,000 left: it fits and pays.
    const fits = planSpeedUp({
      ...tight,
      candidates: [coin(5_000, 'a', 600), coin(3_000, 'b', 500)],
      previousBytesBudget: 1_000,
    });
    expect(fits.added).toEqual([coin(5_000, 'a', 600)]);
    // A large coin from a large transaction is skipped, the next one that fits is added.
    const skipped = planSpeedUp({
      ...tight,
      candidates: [coin(9_000, 'big', 1_001), coin(5_000, 'a', 1_000)],
      previousBytesBudget: 1_000,
    });
    expect(skipped.added).toEqual([coin(5_000, 'a', 1_000)]);
    // Two coins that together exceed the budget: the second is skipped, so the fee is not covered.
    expect(
      walletCode(() =>
        planSpeedUp({
          ...tight,
          amount: 44_000,
          candidates: [coin(5_000, 'a', 600), coin(5_000, 'b', 600)],
          previousBytesBudget: 1_000,
        }),
      ),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    // The same without the bound pays: InsufficientFunds is kept for coins that do not pay at all.
    expect(
      planSpeedUp({
        ...tight,
        amount: 44_000,
        candidates: [coin(5_000, 'a', 600), coin(5_000, 'b', 600)],
        previousBytesBudget: 1_200,
      }).added,
    ).toHaveLength(2);
    // The live version's inputs used the whole budget: no coin fits.
    expect(
      walletCode(() => planSpeedUp({ ...tight, candidates: [coin(5_000, 'a', 1)], previousBytesBudget: 0 })),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    // A coin without stored previous transaction (0 bytes) fits an exhausted budget; readPreviousTransactions refuses
    // it later (AccountSyncPending).
    expect(planSpeedUp({ ...tight, candidates: [coin(5_000, 'a', 0)], previousBytesBudget: 0 }).added).toHaveLength(1);
  });

  it('pays the higher fee from the change and keeps destination and amount', () => {
    expect(planSpeedUp(base)).toEqual({
      added: [],
      vsize: 141,
      fee: 1_410,
      change: 100_000 - 40_000 - 1_410,
      changeAddedToFee: 0,
      totalInput: 100_000,
      packageFee: null,
    });
  });

  it('pays at least the live fee plus 0.1 sat/vB for its own size (BIP 125 rules 3 and 4)', () => {
    // A live version of 50 vB that paid 1,000 sat (20 sat/vB) at a chosen rate of 20.1: 141 vB × 20.1 = 2,835 sat,
    // more than 1,000 + 15; a live version of 141 vB that paid 282 at 2.1: 297 (rule 4) against 297 (the rate).
    expect(planSpeedUp({ ...base, currentFee: 1_000, currentVsize: 50, feeRate: 20.1 }).fee).toBe(2_835);
    expect(planSpeedUp({ ...base, feeRate: 2.1 }).fee).toBe(297);
    // 15 sat for 141 vB at 0.3 sat/vB: the rate asks for 43, rule 4 for 15 + 15 = 30.
    expect(planSpeedUp({ ...base, currentFee: 15, feeRate: 0.3 }).fee).toBe(43);
    expect(planSpeedUp({ ...base, currentFee: 40, currentVsize: 141, feeRate: 0.4 }).fee).toBe(57);
    // A live version larger than the replacement (300 vB at 2 sat/vB): the rate alone would pay 2.1 × 141 = 297 sat,
    // less than the live fee; rules 3 and 4 ask for 600 + 15.
    expect(planSpeedUp({ ...base, currentFee: 600, currentVsize: 300, feeRate: 2.1 }).fee).toBe(615);
  });

  it('refuses a rate not above the live rate by the incremental relay fee', () => {
    expect(walletCode(() => planSpeedUp({ ...base, feeRate: 2 }))).toEqual({ status: 422, code: 'FeeRateTooLow' });
    try {
      planSpeedUp({ ...base, feeRate: 2 });
    } catch (error) {
      expect((error as HttpException).getResponse()).toMatchObject({ min: 2.1 });
    }
  });

  it('asks for a rate that outbids a stuck cancellation as well, and never raises the fee by itself', () => {
    const minOf = (outbid: { fee: number; vsize: number }, feeRate: number) =>
      walletError(() => planSpeedUp({ ...base, outbid, feeRate }));
    // 330 sat for 110 vB are 3 sat/vB: 3.0 for 141 vB is the same rate, 3.1 is above.
    const cancel = { fee: 330, vsize: 110 };
    expect(minOf(cancel, 2.5)).toEqual({ code: 'FeeRateTooLow', min: 3.1 });
    expect(minOf(cancel, 3)).toEqual({ code: 'FeeRateTooLow', min: 3.1 });
    expect(planSpeedUp({ ...base, outbid: cancel, feeRate: 3.1 }).fee).toBe(438);
    // A large one at a low rate: 500 sat plus 0.1 sat/vB for 141 vB are 515, which 3.6 (508) does not pay and 3.7 does.
    const large = { fee: 500, vsize: 300 };
    expect(minOf(large, 2.5)).toEqual({ code: 'FeeRateTooLow', min: 3.7 });
    expect(planSpeedUp({ ...base, outbid: large, feeRate: 3.7 }).fee).toBe(522);
    // A rate that outbids it anyway plans what it plans without one.
    expect(planSpeedUp({ ...base, outbid: cancel })).toEqual(planSpeedUp(base));
  });

  it('gives a remainder below the dust limit to the fee', () => {
    // 41,000 in, 40,000 out: at 5.5 sat/vB the fee is 776 and 224 sat would remain.
    expect(planSpeedUp({ ...base, inputValues: [41_000], feeRate: 5.5 })).toMatchObject({
      fee: 1_000,
      change: 0,
      changeAddedToFee: 224,
    });
    // Exactly the dust limit stays change.
    expect(planSpeedUp({ ...base, inputValues: [40_000 + 1_410 + 294] })).toMatchObject({
      change: 294,
      changeAddedToFee: 0,
    });
  });

  it('adds further coins in their order while the change does not cover the fee, never one that costs more than it adds', () => {
    const plan = planSpeedUp({
      ...base,
      inputValues: [41_000],
      feeRate: 15,
      // 68 vB at 15 sat/vB cost 1,020 sat: the coin of 1,020 is worth nothing and is left out.
      candidates: [coin(1_020), coin(5_000), coin(3_000)],
    });
    expect(plan.added).toEqual([coin(5_000)]);
    expect(plan.totalInput).toBe(46_000);
    expect(plan.vsize).toBe(209);
    expect(plan.fee).toBe(3_135);
    expect(plan.change).toBe(46_000 - 40_000 - 3_135);
  });

  it('refuses a payment that sent everything, and one whose change and coins do not cover the fee', () => {
    expect(walletCode(() => planSpeedUp({ ...base, inputValues: [41_000], feeRate: 15, hasChange: false }))).toEqual({
      status: 422,
      code: 'SpeedUpSendsEverything',
    });
    // Only coins worth less than their cost: the same as none.
    expect(
      walletCode(() =>
        planSpeedUp({ ...base, inputValues: [41_000], feeRate: 15, hasChange: false, candidates: [coin(1_000)] }),
      ),
    ).toEqual({ status: 422, code: 'SpeedUpSendsEverything' });
    expect(walletCode(() => planSpeedUp({ ...base, inputValues: [41_000], feeRate: 15 }))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    expect(
      walletCode(() =>
        planSpeedUp({ ...base, inputValues: [41_000], feeRate: 15, hasChange: false, candidates: [coin(1_500)] }),
      ),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
  });

  it('stops at the most inputs a payment may have', () => {
    const inputValues = Array.from({ length: MAX_INPUTS }, () => 300);
    expect(
      walletCode(() => planSpeedUp({ ...base, inputValues, amount: 59_000, candidates: [coin(1_000_000)] })),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
  });

  it('pays what unconfirmed ancestors of its inputs lack for the rate', () => {
    const ancestors = new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 100, vsize: 200, parents: [] }]]);
    const plan = planSpeedUp({ ...base, ancestors });
    expect(plan.packageFee).toEqual({ fee: 1_900, ancestorCount: 1, ancestorVsize: 200 });
    expect(plan.fee).toBe(1_410 + 1_900);
  });

  const parent = new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 10_000, vsize: 10_000, parents: [] }]]);
  const paidForParent = { ...base, inputValues: [500_000], currentFee: 91_410, currentVsize: 141, ancestors: parent };

  it('bounds a payment that paid for unconfirmed ancestors by the rate of its package', () => {
    expect(packageRate(91_410, 141, parent)).toBe(10);
    expect(minimumSpeedUpRate(91_410, 141, parent)).toBe(10.1);
    // Without its parent the floor comes from its own rate.
    expect(minimumSpeedUpRate(91_410, 141)).toBe(648.4);
    expect(walletError(() => planSpeedUp({ ...paidForParent, feeRate: 10 }))).toEqual({
      code: 'FeeRateTooLow',
      min: 10.1,
    });
    // Without ancestors the package is the payment alone.
    expect(packageRate(282, 141, new Map())).toBe(2);
    expect(packageRate(283, 141, new Map())).toBe(2.1);
  });

  it('prices a payment that paid for unconfirmed ancestors by its package, without paying for them twice', () => {
    expect(planSpeedUp({ ...paidForParent, feeRate: 12 })).toMatchObject({
      vsize: 141,
      fee: 111_692,
      packageFee: { fee: 110_000, ancestorCount: 1, ancestorVsize: 10_000 },
    });
    expect(planSpeedUp({ ...paidForParent, feeRate: 10.1 }).fee).toBe(92_425);
  });

  it('asks for a rate at which a larger replacement still pays a higher own rate than the live version', () => {
    // Its change does not pay 12 sat/vB for the package; with a further coin the replacement's own rate stays below the
    // live version's, which a node refuses.
    const larger = {
      ...paidForParent,
      inputValues: [40_000 + 91_410 + 1_000],
      amount: 40_000,
      candidates: [coin(200_000)],
    };
    expect(walletError(() => planSpeedUp({ ...larger, feeRate: 12 }))).toEqual({ code: 'FeeRateTooLow', min: 14.3 });
    const plan = planSpeedUp({ ...larger, feeRate: 14.3 });
    expect(plan).toMatchObject({ vsize: 209, fee: 135_989, added: [coin(200_000)] });
    expect(plan.fee * 141).toBeGreaterThan(91_410 * 209);
  });

  it('refuses a payment whose unconfirmed ancestors are not fully stored', () => {
    const unknownFee = new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: null, vsize: 200, parents: [] }]]);
    expect(walletCode(() => planSpeedUp({ ...base, ancestors: unknownFee }))).toEqual({
      status: 422,
      code: 'AncestryUnknown',
    });
    const unknownChain = new Map<string, MempoolAncestor>([
      ['p', { txid: 'p', fee: 100, vsize: 200, parents: [], unknownParents: true }],
    ]);
    expect(walletCode(() => planSpeedUp({ ...base, ancestors: unknownChain }))).toEqual({
      status: 422,
      code: 'AncestryUnknown',
    });
  });

  it('keeps the replacement rules for random payments with unconfirmed ancestors', () => {
    const random = seeded(0x5eed);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    const steps = (rate: number) => Math.round(rate * 10);
    let built = 0;
    for (let round = 0; round < 400; round++) {
      const ancestors = new Map<string, MempoolAncestor>();
      for (let index = 0; index < pick(1, 3); index++) {
        const vsize = pick(100, 3_000);
        const txid = `t${index}`;
        const parents = index > 0 && random() < 0.5 ? [`t${index - 1}`] : [];
        ancestors.set(txid, { txid, fee: pick(0, vsize * 30), vsize, parents });
      }
      // The live version as prepare built it: its own rate plus what the ancestors lacked, and with a chance of 3 in
      // 10 up to 50 sat more.
      const currentVsize = pick(110, 260);
      const paidRate = pick(10, 400) / 10;
      const currentFee =
        feeForVsize(currentVsize, paidRate) +
        packageFeeDeficit(ancestors, currentVsize, paidRate).fee +
        (random() < 0.3 ? pick(1, 50) : 0);
      const amount = pick(10_000, 200_000);
      const liveChange = random() < 0.2 ? 0 : pick(294, 300_000);
      const input = {
        ...base,
        inputValues: [amount + currentFee + liveChange],
        amount,
        currentFee,
        currentVsize,
        hasChange: liveChange > 0,
        candidates: Array.from({ length: pick(0, 3) }, (_, index) => coin(pick(1_000, 400_000), `c${index}`)),
        ancestors,
      };
      const package_ = packageRate(currentFee, currentVsize, ancestors);
      // The package rate is the score at which the independent miner takes the live version (coreRate).
      expect(package_).toBe(coreRate(currentFee, currentVsize, ancestors));
      const min = minimumSpeedUpRate(currentFee, currentVsize, ancestors);
      expect(steps(min)).toBe(steps(package_) + 1);
      if (min > 0.1) {
        // Below the package minimum: always FeeRateTooLow, whatever a higher rate would answer.
        const below = (steps(min) - 1) / 10;
        expect(codeAt(input, below)).toBe('FeeRateTooLow');
        namedMinHolds(input, below);
      }
      const feeRate = (steps(min) + pick(0, 400)) / 10;
      let plan: ReturnType<typeof planSpeedUp>;
      try {
        plan = planSpeedUp({ ...input, feeRate });
      } catch (error) {
        const refusal = (error as HttpException).getResponse() as { code: string; min?: number };
        expect(['FeeRateTooLow', ...FUNDS]).toContain(refusal.code);
        if (refusal.code === 'FeeRateTooLow') {
          expect(refusal.min).toBeGreaterThan(feeRate);
        }
        namedMinHolds(input, feeRate);
        continue;
      }
      built++;
      const { fee, vsize, change, changeAddedToFee, totalInput } = plan;
      expect(totalInput).toBe(amount + change + fee);
      expect(change === 0 || change >= 294).toBe(true);
      expect(changeAddedToFee === 0 || change === 0).toBe(true);
      // BIP 125 rules 3 and 4, and an own rate above the live version's.
      expect(fee).toBeGreaterThanOrEqual(currentFee);
      expect(fee - currentFee).toBeGreaterThanOrEqual(feeForVsize(vsize, 0.1));
      expect(fee * currentVsize).toBeGreaterThan(currentFee * vsize);
      // ... also in whole sat/kvB, each cut off, as Bitcoin Core v29.0 compares them.
      expect(Math.floor((fee * 1000) / vsize)).toBeGreaterThan(Math.floor((currentFee * 1000) / currentVsize));
      const replacementPackage = packageRate(fee, vsize, ancestors);
      expect([round, replacementPackage]).toEqual([round, coreRate(fee, vsize, ancestors)]);
      expect(replacementPackage).toBeGreaterThanOrEqual(feeRate);
      expect(replacementPackage).toBeGreaterThan(package_);
      const shown = reachedPackageRate(fee, vsize, ancestors);
      expect([round, shown]).toEqual([round, coreReachedRate(fee, vsize, ancestors)]);
      expect(shown).toBeLessThanOrEqual(reachedFeeRateOf(...coreScore(fee, vsize, ancestors, false)));
      expect(shown).toBeLessThanOrEqual(reachedFeeRateOf(...coreScore(fee, vsize, ancestors, true)));
      expect(shown).toBeGreaterThanOrEqual(feeRate);
      expect(shown).toBeGreaterThan(package_);
      const packageFee = new AncestorPackage(ancestors).deficit(vsize, feeRate).fee;
      expect(plan.packageFee?.fee).toBe(packageFee);
      expect(fee - changeAddedToFee).toBe(
        Math.max(feeForVsize(vsize, feeRate) + packageFee, currentFee + feeForVsize(vsize, 0.1)),
      );
      expect(fee - changeAddedToFee).toBeLessThanOrEqual(
        Math.max(feeForVsize(vsize, feeRate), currentFee + feeForVsize(vsize, 0.1)) + packageFee,
      );
      // The bounds of `packageFeeOf` of the device: whole numbers, at most 24 ancestors (`MAX_UNCONFIRMED_ANCESTORS`)
      // and `MAX_ANCESTOR_VSIZE`, and the fee at most the rate for `ancestorVsize`.
      const reported = plan.packageFee as NonNullable<typeof plan.packageFee>;
      expect([
        round,
        [reported.fee, reported.ancestorCount, reported.ancestorVsize].every(Number.isSafeInteger),
        reported.fee >= 0 && reported.ancestorCount >= 1 && reported.ancestorCount <= 24,
        reported.ancestorVsize >= 0 && reported.ancestorVsize <= MAX_ANCESTOR_VSIZE,
        reported.fee <= feeForVsize(reported.ancestorVsize, feeRate),
      ]).toEqual([round, true, true, true, true]);
    }
    expect(built).toBeGreaterThan(200);
  });

  /** The code `planSpeedUp` refuses `rate` with, or null when it plans. */
  const codeAt = (input: Parameters<typeof planSpeedUp>[0], rate: number): string | null => {
    try {
      planSpeedUp({ ...input, feeRate: rate });
      return null;
    } catch (error) {
      return ((error as HttpException).getResponse() as { code: string }).code;
    }
  };
  /** The refusals other than `FeeRateTooLow`: the funds, the bound of the PSBT, the ancestor limits. */
  const FUNDS = ['InsufficientFunds', 'SpeedUpSendsEverything', 'PsbtTooLarge', 'TooManyUnconfirmedAncestors'];
  /** The steps below a named `min` that {@link namedMinHolds} plans (each plan scans up to `min` again). */
  const MAX_CHECKED_STEPS = 40;
  /** The refusal of `rate` (its code, and `min` and `max` when there are), or null when it plans. */
  const refusalAt = (input: Parameters<typeof planSpeedUp>[0], rate: number): Record<string, unknown> | null => {
    try {
      planSpeedUp({ ...input, feeRate: rate });
      return null;
    } catch (error) {
      const { code, min, max } = (error as HttpException).getResponse() as { code: string; min?: number; max?: number };
      return { code, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
    }
  };
  /** The codes the rate guards answer with (every other refusal is one of the plan at that rate). */
  const RATE_CODES = ['FeeRateTooLow', 'FeeRateOutOfRange', 'SpeedUpNotPossible'];
  /**
   * A live version with 1 to 3 unconfirmed ancestors (chained or not, paying 0 to 40 sat/vB), change of up to 3,000
   * sat, and up to 40 further coins of 300 to 60,000 sat: a higher rate can need a coin, and a remainder below the dust
   * limit may go to the fee.
   */
  function littleChange(pick: (low: number, high: number) => number, random: () => number) {
    const ancestors = new Map<string, MempoolAncestor>();
    for (let index = 0; index < pick(1, 3); index++) {
      const vsize = pick(100, 8_000);
      const parents = index > 0 && random() < 0.5 ? [`t${index - 1}`] : [];
      ancestors.set(`t${index}`, { txid: `t${index}`, fee: pick(0, vsize * 40), vsize, parents });
    }
    const currentVsize = pick(110, 260);
    const paidRate = pick(10, 500) / 10;
    const currentFee =
      feeForVsize(currentVsize, paidRate) +
      packageFeeDeficit(ancestors, currentVsize, paidRate).fee +
      (random() < 0.3 ? pick(1, 500) : 0);
    const amount = pick(10_000, 200_000);
    return {
      ...base,
      inputValues: [amount + currentFee + pick(0, 3_000)],
      amount,
      currentFee,
      currentVsize,
      hasChange: random() < 0.9,
      candidates: Array.from({ length: pick(0, 40) }, (_, index) => coin(pick(300, 60_000), `c${index}`)),
      ancestors,
    };
  }

  it('takes as package rate the score at which a miner takes the version', () => {
    // A miner scores every transaction by the lower of its own rate and its rate with its ancestors not taken yet; here
    // the version scores above every ancestor and is taken with all of them.
    const t = (txid: string, fee: number, vsize: number, parents: string[] = []): [string, MempoolAncestor] => [
      txid,
      { txid, fee, vsize, parents },
    ];
    const four = new Map<string, MempoolAncestor>([
      t('t0', 1_774, 316),
      t('t1', 29_866, 803, ['t0']),
      t('t2', 121_334, 3_919, ['t0']),
      t('t3', 15_216, 559),
    ]);
    expect(packageRate(4_398, 139, four)).toBe(30.1);
    expect(minimumSpeedUpRate(4_398, 139, four)).toBe(30.2);
    // What prepare's model (packageFeeDeficit, the rate of whole sets) lets the ancestors lack at a target rate holds at
    // 28.2 and 29.0, not at 29.1 and 30.0, and again at 30.1: no monotonic function of the rate, so it does not define
    // the package rate.
    const reaches = (rate: number) =>
      Math.round(rate * 10) * 139 + 10 * packageFeeDeficit(four, 139, rate).fee >= 10 * 4_398;
    expect([28.1, 28.2, 29.0, 29.1, 30.0, 30.1].map(reaches)).toEqual([false, true, true, false, false, true]);
    // A version whose ancestors pay more is never taken above its own rate.
    const richer = new Map<string, MempoolAncestor>([
      t('t0', 1_000, 200),
      t('t1', 0, 400),
      t('t2', 6_000, 300, ['t0', 't1']),
      t('t3', 4_000, 200, ['t2']),
      t('t4', 2_500, 100, ['t1']),
    ]);
    expect(packageRate(1_500, 300, richer)).toBe(5);
    // The two children of a cheap parent pay for it and are taken first; the version follows alone at its own rate, so
    // a speed-up pays nothing for the ancestors.
    const children = new Map<string, MempoolAncestor>([
      t('a', 1_000, 1_000),
      t('b1', 10_000, 100, ['a']),
      t('b2', 10_000, 100, ['a']),
    ]);
    expect(packageRate(705, 141, children)).toBe(5);
    expect(minimumSpeedUpRate(705, 141, children)).toBe(5.1);
    const sixPlan = planSpeedUp({ ...base, currentFee: 705, currentVsize: 141, feeRate: 6, ancestors: children });
    expect(sixPlan).toMatchObject({ fee: 846, vsize: 141, packageFee: { fee: 0, ancestorCount: 3, ancestorVsize: 0 } });
    expect(new AncestorPackage(children).rateOf(846, 141)).toBe(6);
    // An ancestor whose own rate is below its rate with its ancestors scores by its own rate: t5 is not taken before a
    // version at 10 sat/vB, so the version pays for it and what it leaves. Scored by its whole set it would seem to pay
    // for itself.
    const overlapping = new Map<string, MempoolAncestor>([
      t('t0', 2_100, 300),
      t('t1', 3_200, 400),
      t('t2', 3_000, 300, ['t1']),
      t('t3', 17_500, 500, ['t0', 't1']),
      t('t4', 16_000, 400, ['t0', 't1']),
      t('t5', 2_800, 400, ['t2', 't3', 't4']),
    ]);
    expect(new AncestorPackage(overlapping).deficit(141, 10).fee).toBe(1_200);
    expect(coreRate(1_410 + 1_200, 141, overlapping)).toBeGreaterThanOrEqual(10);
    expect(coreRate(1_410, 141, overlapping)).toBeLessThan(10);
    // A tie of the version with an ancestor set: the version first gives the higher score, the set first the lower. The
    // live version's rate (`currentFeeRate`, rounded up) counts the tie for it; the rate a new version reaches (rounded
    // down) counts it against it.
    const tie = new Map<string, MempoolAncestor>([
      t('t0', 4_500, 300),
      t('t1', 1_500, 300),
      t('t2', 1_400, 200, ['t0', 't1']),
      t('t3', 1_600, 200, ['t0', 't2']),
      t('t4', 12_500, 500, ['t1']),
      t('t5', 7_000, 200, ['t0', 't1', 't2']),
    ]);
    expect(packageRate(3_000, 100, tie)).toBe(17.5);
    expect(coreRate(3_000, 100, tie)).toBe(17.5);
    expect(reachedPackageRate(3_000, 100, tie)).toBe(15.3);
    expect(coreReachedRate(3_000, 100, tie)).toBe(15.3);
    // A single parent below the rate is taken with the version; one above it first.
    const one = (fee: number) => new Map<string, MempoolAncestor>([t('p', fee, 200)]);
    expect(packageRate(282, 141, one(100))).toBe(feeRateOf(382, 341));
    expect(packageRate(282, 141, one(10_000))).toBe(2);
    expect(packageRate(282, 141, new Map())).toBe(2);
  });

  // Core breaks a tie of scores by txid, which the fee planner does not have: it depends on the inputs, fee and outputs
  // being chosen (known once the unsigned transaction is built). The fee counts a tie against the replacement, and so
  // does the rate the answer shows (`packageFeeRate`): with the tie for it, it would show 17.5, a rate it does not
  // reach when a miner takes the set that ties with it first (10.0).
  it('shows the new rate a miner takes the replacement at with a tie counted against it', () => {
    const t = (txid: string, fee: number, vsize: number, parents: string[] = []): [string, MempoolAncestor] => [
      txid,
      { txid, fee, vsize, parents },
    ];
    const ancestors = new Map<string, MempoolAncestor>([
      t('t0', 705, 141),
      t('t1', 2_820, 564, ['t0']),
      t('t2', 10_575, 423, ['t1']),
      t('t3', 21_150, 705, ['t1']),
      t('t4', 564, 282, ['t0']),
    ]);
    const plan = planSpeedUp({ ...base, currentFee: 300, currentVsize: 141, feeRate: 10, ancestors });
    expect([plan.fee, plan.vsize]).toEqual([3_666, 141]);
    expect(reachedPackageRate(plan.fee, plan.vsize, ancestors)).toBe(10);
    expect(coreScore(plan.fee, plan.vsize, ancestors, false)).toEqual([4_230, 423]);
    expect(reachedFeeRateOf(...coreScore(plan.fee, plan.vsize, ancestors, true))).toBe(17.5);
    expect(coreReachedRate(plan.fee, plan.vsize, ancestors)).toBe(10);
  });

  // Ancestors whose scores tie are taken in the order Core gives their txids (`CompareTxMemPoolEntryByAncestorFee`), not
  // in the order the walk found them: both walk orders answer the same, the answer Core gives.
  describe('a tie of ancestors', () => {
    // Txids that Core sorts a0 < a1 < ... (it compares the last byte of the shown hex first); the shown hex sorts the
    // other way round.
    const id = (index: number) => (0x50 - index).toString(16) + '00'.repeat(30) + index.toString(16).padStart(2, '0');
    const a = (index: number, fee: number, vsize: number, parents: number[] = []): [string, MempoolAncestor] => [
      id(index),
      { txid: id(index), fee, vsize, parents: parents.map(id) },
    ];
    /** The walk starts at the youngest ancestor (the map from the last one to the first), or the other way round. */
    const walks = (entries: Array<[string, MempoolAncestor]>) => ({
      youngestFirst: new Map([...entries].reverse()),
      oldestFirst: new Map(entries),
    });
    /** Two packages whose tied ancestors decide: [fee, vsize, parents] of a0, a1, ... */
    const SHAPES: Record<'fee' | 'rate', Array<[number, number, number[]]>> = {
      fee: [
        [600, 200, []],
        [500, 100, [0]],
        [600, 100, [0]],
        [500, 100, [0, 1]],
        [600, 200, [0, 1]],
        [400, 100, [1, 2, 3, 4]],
      ],
      rate: [
        [200, 200, []],
        [800, 200, [0]],
        [1_000, 200, [0]],
        [200, 200, [1, 2]],
        [500, 100, [1, 3]],
      ],
    };

    it('prices a replacement as Core orders the tied ancestors', () => {
      // Several ancestor sets tie, and Core takes them in its txid order, whatever the order of the walk. At 3.7 the
      // replacement is taken before them only when it outscores them: 565 sat, the least fee; at 522 sat it reaches
      // only 3.4.
      const entries = SHAPES.fee.map(([fee, vsize, parents], index) => a(index, fee, vsize, parents));
      for (const [walk, ancestors] of Object.entries(walks(entries))) {
        const plan = planSpeedUp({ ...base, currentFee: 141, currentVsize: 141, feeRate: 3.7, ancestors });
        expect([walk, plan.fee, plan.vsize, plan.packageFee]).toEqual([
          walk,
          565,
          141,
          { fee: 43, ancestorCount: 6, ancestorVsize: 800 },
        ]);
        // At 564 sat it only ties with them: taken first only if its own txid wins.
        expect([
          walk,
          coreTakes(565, 141, ancestors, 3.7, false),
          coreTakes(564, 141, ancestors, 3.7, false),
          coreTakes(564, 141, ancestors, 3.7, true),
        ]).toEqual([walk, true, false, true]);
        expect([walk, reachedPackageRate(565, 141, ancestors), coreReachedRate(565, 141, ancestors)]).toEqual([
          walk,
          4,
          4,
        ]);
        expect([walk, reachedPackageRate(522, 141, ancestors), coreReachedRate(522, 141, ancestors)]).toEqual([
          walk,
          3.4,
          3.4,
        ]);
      }
    });

    it('answers the current fee rate as Core orders the tied ancestors', () => {
      // Two ancestor sets tie; Core takes the one with the lower txid first, after which the live version scores 1,293
      // sat over 500 vB, 2.6 rounded up, whatever the order of the walk.
      const entries = SHAPES.rate.map(([fee, vsize, parents], index) => a(index, fee, vsize, parents));
      for (const [walk, ancestors] of Object.entries(walks(entries))) {
        expect([walk, packageRate(593, 200, ancestors), coreRate(593, 200, ancestors)]).toEqual([walk, 2.6, 2.6]);
        expect([walk, coreScore(593, 200, ancestors)]).toEqual([walk, [1_293, 500]]);
      }
    });

    it('answers as Core for random packages where the order of tied ancestors decides', () => {
      // A tie decides an answer only where the set taken first changes what is left of the other, so the packages here
      // are the two above, scaled 1 to 4 times, with a chance of 1 in 2 with a further random ancestor, under random
      // txids, txids that Core sorts in the order of the walk, and in the opposite one; the version and the rate are
      // random. Each answer is the independent miner's, and another order of the walk changes none.
      const random = seeded(0x7135);
      const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
      const decided = { fee: 0, rate: 0, reached: 0 };
      const orders = ['random', 'walk', 'reverse'] as const;
      for (let round = 0; round < 3_000; round++) {
        const scale = pick(1, 4);
        const named = new Map<string, MempoolAncestor>();
        SHAPES[round % 2 === 0 ? 'fee' : 'rate'].forEach(([fee, vsize, parents], index) =>
          named.set(`t${index}`, {
            txid: `t${index}`,
            fee: fee * scale,
            vsize: vsize * scale,
            parents: parents.map((parent) => `t${parent}`),
          }),
        );
        if (random() < 0.5) {
          const index = named.size;
          const parents = [...Array(index).keys()].filter(() => random() < 0.3).map((parent) => `t${parent}`);
          named.set(`t${index}`, { txid: `t${index}`, fee: pick(0, 8) * 100, vsize: pick(1, 3) * 100, parents });
        }
        const youngestFirst = new Map([...named].reverse());
        const vsize = pick(100, 250);
        const fee = Math.round((vsize * pick(200, 400)) / 100);
        const rate = pick(20, 50) / 10;
        const answers = orders.map((order) => {
          const ancestors = withTxids(youngestFirst, random, order);
          const ancestorPackage = new AncestorPackage(ancestors);
          const least = ancestorPackage.leastFee(vsize, rate).fee;
          const answer = {
            least,
            rate: ancestorPackage.rateOf(fee, vsize),
            reached: ancestorPackage.reachedRateOf(fee, vsize),
          };
          // The least fee at which Core takes the new transaction at the rate, its own tie counted against it, and the
          // rates of a version that paid `fee`: the independent miner's.
          expect([
            round,
            order,
            coreTakes(least, vsize, ancestors, rate, false),
            coreTakes(least - 1, vsize, ancestors, rate, false),
            answer.rate,
            answer.reached,
          ]).toEqual([
            round,
            order,
            true,
            false,
            coreRate(fee, vsize, ancestors),
            coreReachedRate(fee, vsize, ancestors),
          ]);
          const other = new AncestorPackage(shuffled(ancestors, random));
          expect([
            round,
            order,
            other.leastFee(vsize, rate).fee,
            other.rateOf(fee, vsize),
            other.reachedRateOf(fee, vsize),
          ]).toEqual([round, order, answer.least, answer.rate, answer.reached]);
          return answer;
        });
        const [, walk, reverse] = answers;
        decided.fee += walk.least !== reverse.least ? 1 : 0;
        decided.rate += walk.rate !== reverse.rate ? 1 : 0;
        decided.reached += walk.reached !== reverse.reached ? 1 : 0;
      }
      // The order of a tie decides each answer in more than 400 of these packages.
      expect(decided.fee).toBeGreaterThan(400);
      expect(decided.rate).toBeGreaterThan(400);
      expect(decided.reached).toBeGreaterThan(400);
    });

    it('compares txids in the byte order Core compares them', () => {
      // Core compares the bytes of the shown hex from the last pair to the first.
      expect([txidBefore(id(0), id(1)), txidBefore(id(1), id(0)), txidBefore(id(1), id(1))]).toEqual([
        true,
        false,
        false,
      ]);
      expect(txidBefore('01' + 'ff'.repeat(31), 'ff'.repeat(31) + '01')).toBe(false);
    });
  });

  // The ancestor limits come before the floor computed from the ancestors and before AncestryUnknown: a rate below the
  // floor, or no rate at all up to the maximum, is not what refuses a payment with too many unconfirmed ancestors.
  it('refuses ancestors beyond the limits before the floor and before AncestryUnknown', () => {
    const chain = (count: number, unknownFee?: string) =>
      new Map<string, MempoolAncestor>(
        Array.from({ length: count }, (_, i): [string, MempoolAncestor] => [
          `a${i}`,
          {
            txid: `a${i}`,
            fee: `a${i}` === unknownFee ? null : 1_000,
            vsize: 100,
            parents: i > 0 ? [`a${i - 1}`] : [],
          },
        ]),
      );
    const input = { ...base, currentFee: 1_410, currentVsize: 141 };
    for (const feeRate of [1, 10, 10.1, 900]) {
      expect([
        feeRate,
        walletCode(() => planSpeedUp({ ...input, feeRate, ancestors: chain(MAX_ANCESTOR_COUNT) })),
      ]).toEqual([feeRate, { status: 422, code: 'TooManyUnconfirmedAncestors' }]);
    }
    expect(walletCode(() => planSpeedUp({ ...input, feeRate: 1, ancestors: chain(MAX_ANCESTOR_COUNT, 'a3') }))).toEqual(
      {
        status: 422,
        code: 'TooManyUnconfirmedAncestors',
      },
    );
    // Within the limits the unknown fee answers AncestryUnknown, and a rate below the floor FeeRateTooLow.
    expect(
      walletCode(() => planSpeedUp({ ...input, feeRate: 1, ancestors: chain(MAX_ANCESTOR_COUNT - 1, 'a3') })),
    ).toEqual({
      status: 422,
      code: 'AncestryUnknown',
    });
    expect(
      walletError(() => planSpeedUp({ ...input, feeRate: 1, ancestors: chain(MAX_ANCESTOR_COUNT - 1) })),
    ).toMatchObject({
      code: 'FeeRateTooLow',
    });
  });

  // The size limit is checked first with the smallest replacement (the live version's inputs, the destination and a
  // change output: 141 vB here), so ancestors that only fit a smaller transaction answer TooManyUnconfirmedAncestors at
  // every rate, before the floor and before AncestryUnknown, not FeeRateTooLow first and the limit at `min`.
  it('checks the size limit first with the smallest replacement, at every rate', () => {
    const chain = (total: number, unknownFee?: string) =>
      new Map<string, MempoolAncestor>(
        Array.from({ length: MAX_ANCESTOR_COUNT - 1 }, (_, i): [string, MempoolAncestor] => [
          `a${i}`,
          {
            txid: `a${i}`,
            fee: `a${i}` === unknownFee ? null : 1_000,
            vsize: i === 0 ? total - 100 * (MAX_ANCESTOR_COUNT - 2) : 100,
            parents: i > 0 ? [`a${i - 1}`] : [],
          },
        ]),
      );
    const input = { ...base, currentFee: 2_000, currentVsize: 141 };
    const edge = MAX_ANCESTOR_VSIZE - 141;
    const rates = [0.1, 0.2, 0.5, 10, 900];
    const codes = (total: number, unknownFee?: string) =>
      rates.map((feeRate) => {
        try {
          planSpeedUp({ ...input, feeRate, ancestors: chain(total, unknownFee) });
          return 'planned';
        } catch (error) {
          return errorCode(error as HttpException);
        }
      });
    // Beyond the edge, also with an unknown fee.
    for (const total of [100_950, edge + 1]) {
      expect([total, codes(total)]).toEqual([total, rates.map(() => 'TooManyUnconfirmedAncestors')]);
      expect([total, codes(total, 'a3')]).toEqual([total, rates.map(() => 'TooManyUnconfirmedAncestors')]);
    }
    // At the edge and one vB below the replacement fits: the rates and the unknown fee decide.
    for (const total of [edge, edge - 1]) {
      expect([total, codes(total)]).toEqual([
        total,
        ['FeeRateTooLow', 'FeeRateTooLow', 'planned', 'InsufficientFunds', 'InsufficientFunds'],
      ]);
      expect([total, codes(total, 'a3')]).toEqual([total, rates.map(() => 'AncestryUnknown')]);
      expect(planSpeedUp({ ...input, feeRate: 0.5, ancestors: chain(total) }).vsize).toBe(141);
    }
  });

  // The first check (the smallest replacement) and the check of each plan never disagree when no coin can be added:
  // near the limits, every rate answers TooManyUnconfirmedAncestors exactly when the first check exceeds them.
  it('refuses for the ancestor limits at every rate or at none, for random packages near the limits', () => {
    const random = seeded(0x1d17);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    let exceeded = 0;
    for (let round = 0; round < 400; round++) {
      const count = pick(MAX_ANCESTOR_COUNT - 3, MAX_ANCESTOR_COUNT);
      const inputCount = pick(1, 3);
      const destinationScriptLength = [22, 25, 34][pick(0, 2)];
      const smallest = estimateVsize(inputCount, [destinationScriptLength, 22]);
      const total = MAX_ANCESTOR_VSIZE - smallest + pick(-3, 3);
      const ancestors = new Map<string, MempoolAncestor>(
        Array.from({ length: count }, (_, i): [string, MempoolAncestor] => [
          `a${i}`,
          {
            txid: `a${i}`,
            fee: pick(0, 3_000),
            vsize: i === 0 ? total - 100 * (count - 1) : 100,
            parents: i > 0 && random() < 0.7 ? [`a${pick(0, i - 1)}`] : [],
          },
        ]),
      );
      const first = exceedsAncestorLimits(ancestors, smallest);
      exceeded += first ? 1 : 0;
      const input = {
        ...base,
        inputValues: Array.from({ length: inputCount }, () => pick(20_000, 200_000)),
        amount: 10_000,
        destinationScriptLength,
        currentFee: pick(200, 20_000),
        currentVsize: smallest,
        ancestors,
      };
      for (const feeRate of [0.1, 1, 5, 30, 300]) {
        let code = 'planned';
        try {
          planSpeedUp({ ...input, feeRate });
        } catch (error) {
          code = errorCode(error as HttpException);
        }
        expect([round, feeRate, code === 'TooManyUnconfirmedAncestors']).toEqual([round, feeRate, first]);
      }
    }
    expect(exceeded).toBeGreaterThan(50);
    expect(exceeded).toBeLessThan(350);
  });

  it('takes as package rate what a miner takes, for random versions with chained ancestors', () => {
    const random = seeded(0xa11);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    for (let round = 0; round < 3_000; round++) {
      const ancestors = new Map<string, MempoolAncestor>();
      const count = pick(1, 6);
      for (let index = 0; index < count; index++) {
        const vsize = pick(100, 5_000);
        const parents = [...Array(index).keys()].filter(() => random() < 0.4).map((parent) => `t${parent}`);
        ancestors.set(`t${index}`, { txid: `t${index}`, fee: pick(0, vsize * 60), vsize, parents });
      }
      const vsize = pick(100, 400);
      const fee = pick(100, vsize * 60);
      const rate = packageRate(fee, vsize, ancestors);
      expect([round, rate]).toEqual([round, coreRate(fee, vsize, ancestors)]);
      expect([round, rate <= feeRateOf(fee, vsize)]).toEqual([round, true]);
      expect(packageRate(fee, vsize, new Map())).toBe(feeRateOf(fee, vsize));
    }
  });

  it('takes as package rate what Core takes, and prices what Core needs, for random packages with ties and overlaps', () => {
    // Sizes in 100 vB and rates in whole sat/vB from 0 to 8 or multiples of 5 up to 40, so that scores can tie and
    // ancestor sets can overlap. The txids are random, or sorted by Core in the order of the walk, or in the opposite
    // order.
    const random = seeded(0x71e);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    const orders = ['random', 'walk', 'reverse'] as const;
    for (let round = 0; round < 20_000; round++) {
      const named = new Map<string, MempoolAncestor>();
      const count = pick(1, 6);
      for (let index = 0; index < count; index++) {
        const vsize = pick(1, 5) * 100;
        const parents = [...Array(index).keys()].filter(() => random() < 0.5).map((parent) => `t${parent}`);
        const fee = pick(0, 8) * vsize * (random() < 0.5 ? 1 : 5);
        named.set(`t${index}`, { txid: `t${index}`, fee, vsize, parents });
      }
      // The walk starts at the youngest: the map lists the ancestors from the last one to the first.
      const ancestors = withTxids(new Map([...named].reverse()), random, orders[round % 3]);
      const vsize = pick(1, 5) * 100;
      const fee = pick(0, 8) * vsize * 5;
      const ancestorPackage = new AncestorPackage(ancestors);
      expect([round, ancestorPackage.rateOf(fee, vsize)]).toEqual([round, coreRate(fee, vsize, ancestors)]);
      // At a target rate, `ceil(rate × vsize)` plus the deficit is taken at that rate or more.
      const rate = pick(1, 400) / 10;
      const paid = feeForVsize(141, rate) + ancestorPackage.deficit(141, rate).fee;
      expect([round, rate, coreRate(paid, 141, ancestors) >= rate]).toEqual([round, rate, true]);
      // Another order of the walk changes no answer.
      const other = new AncestorPackage(shuffled(ancestors, random));
      expect([
        round,
        other.rateOf(fee, vsize),
        other.reachedRateOf(fee, vsize),
        other.deficit(141, rate),
        other.leastFee(vsize, rate),
      ]).toEqual([
        round,
        ancestorPackage.rateOf(fee, vsize),
        ancestorPackage.reachedRateOf(fee, vsize),
        ancestorPackage.deficit(141, rate),
        ancestorPackage.leastFee(vsize, rate),
      ]);
    }
  });

  let namedMins = 0;
  /**
   * What a refusal of `requested` says: a request below the package minimum is refused with `FeeRateTooLow` or
   * `SpeedUpNotPossible`; after `SpeedUpNotPossible` the nearest and the last steps up to the maximum answer the same;
   * at the `min` of `FeeRateTooLow` the plan succeeds or is refused for the funds, the PSBT or the ancestor limits, and
   * the up to `MAX_CHECKED_STEPS` steps below it, from the requested rate and the package minimum on, answer
   * `FeeRateTooLow` with the same `min`.
   */
  function namedMinHolds(input: Parameters<typeof planSpeedUp>[0], requested: number): void {
    const refusal = refusalAt(input, requested);
    const floor = minimumSpeedUpRate(input.currentFee, input.currentVsize, input.ancestors);
    if (requested < floor) {
      expect([requested, ['FeeRateTooLow', 'SpeedUpNotPossible'].includes(refusal?.code as string)]).toEqual([
        requested,
        true,
      ]);
    }
    if (refusal?.code === 'SpeedUpNotPossible') {
      // No rate up to the maximum is accepted: each step answers the same (the nearest and the last steps checked).
      const top = Math.round(input.maxFeeRate * 10);
      const first = Math.round(Math.max(floor, requested) * 10);
      for (const steps of [first, first + 1, top - 1, top].filter((each) => each >= first && each <= top)) {
        expect([requested, steps / 10, refusalAt(input, steps / 10)]).toEqual([
          requested,
          steps / 10,
          { code: 'SpeedUpNotPossible' },
        ]);
      }
      return;
    }
    if (refusal === null || refusal.code !== 'FeeRateTooLow') {
      return;
    }
    namedMins++;
    const min = refusal.min as number;
    const atMin = refusalAt(input, min);
    expect([requested, min, atMin === null || FUNDS.includes(atMin.code as string)]).toEqual([requested, min, true]);
    const first = Math.max(Math.round(Math.max(floor, requested) * 10), Math.round(min * 10) - MAX_CHECKED_STEPS);
    for (let steps = first; steps < Math.round(min * 10); steps++) {
      expect([requested, steps / 10, refusalAt(input, steps / 10)]).toEqual([
        requested,
        steps / 10,
        { code: 'FeeRateTooLow', min },
      ]);
    }
  }

  it('names in FeeRateTooLow the lowest rate it accepts, for random payments with ancestors and further coins', () => {
    const random = seeded(0xc0ffee);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    const before = namedMins;
    let raised = 0;
    for (let round = 0; round < 2_000; round++) {
      const input = littleChange(pick, random);
      const rate = pick(1, 600) / 10;
      const refusal = refusalAt(input, rate);
      if (refusal?.code === 'FeeRateTooLow') {
        const floor = minimumSpeedUpRate(input.currentFee, input.currentVsize, input.ancestors);
        if ((refusal.min as number) > Math.max(floor, rate)) {
          raised++;
        }
      }
      namedMinHolds(input, rate);
    }
    // Enough refusals, among them ones whose rate had to be raised for a larger replacement.
    expect(namedMins - before).toBeGreaterThan(300);
    expect(raised).toBeGreaterThan(50);
  });

  it('names the lowest accepted rate where a remainder below the dust limit lifts the own rate', () => {
    // From the package minimum the change pays a replacement whose own rate is too low until the remainder below the
    // dust limit goes to the fee and lifts it above the live version's; no coin is added.
    const remainder = {
      ...base,
      inputValues: [274_385],
      amount: 183_812,
      currentFee: 88_610,
      currentVsize: 138,
      candidates: [8_738, 8_569, 7_133, 4_793, 3_419, 890, 345].map((value) => coin(value)),
      ancestors: new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 30_305, vsize: 2_743, parents: [] }]]),
    };
    expect(minimumSpeedUpRate(88_610, 138, remainder.ancestors)).toBe(41.4);
    for (const rate of [0.1, 41.3, 41.4, 41.8]) {
      expect([rate, refusalAt(remainder, rate)]).toEqual([rate, { code: 'FeeRateTooLow', min: 41.9 }]);
    }
    expect(planSpeedUp({ ...remainder, feeRate: 41.9 })).toMatchObject({
      added: [],
      fee: 90_573,
      changeAddedToFee: 38,
    });
    // A rate the guards accept that change and coins do not pay is refused for that, without `min`.
    expect(refusalAt(remainder, 55.8)).toEqual({ code: 'InsufficientFunds' });
    namedMinHolds(remainder, 0.1);
  });

  it('names in FeeRateTooLow the rate at which another refusal applies, never answering it for a rate below the floor', () => {
    // A: a live version over a cheap parent, change at the dust limit, no coin. The lowest rate the guards allow is 1.6,
    // where the change does not pay the parent.
    const parentOf = (fee: number, vsize: number) =>
      new Map<string, MempoolAncestor>([['p', { txid: 'p', fee, vsize, parents: [] }]]);
    const a = {
      ...base,
      inputValues: [40_000 + 7_000 + 294],
      currentFee: 7_000,
      currentVsize: 140,
      ancestors: parentOf(500, 5_000),
    };
    expect(minimumSpeedUpRate(7_000, 140, a.ancestors)).toBe(1.6);
    expect(refusalAt(a, 1)).toEqual({ code: 'FeeRateTooLow', min: 1.6 });
    expect(refusalAt(a, 1.6)).toEqual({ code: 'InsufficientFunds' });
    namedMinHolds(a, 1);
    // B: a payment that sent everything, with one confirmed coin worth less than its own fee at 5.1.
    const b = {
      ...base,
      inputValues: [40_000 + 700],
      currentFee: 700,
      currentVsize: 140,
      hasChange: false,
      candidates: [coin(340)],
    };
    expect(refusalAt(b, 3)).toEqual({ code: 'FeeRateTooLow', min: 5.1 });
    expect(refusalAt(b, 5.1)).toEqual({ code: 'SpeedUpSendsEverything' });
    namedMinHolds(b, 3);
  });

  it('names the lowest accepted rate where the replacement is taken with a set that scores above the rate', () => {
    // At 20.6 two sets score at least the rate, at 20.7 none; at either rate the least fee takes the replacement with
    // all ancestors. The least fee never falls as the rate rises; from 21.7 to 30.0 every step is accepted
    // (asserted below).
    const t = (txid: string, fee: number, vsize: number, parents: string[] = []): [string, MempoolAncestor] => [
      txid,
      { txid, fee, vsize, parents },
    ];
    const ancestors = new Map<string, MempoolAncestor>([
      t('t0', 400, 200),
      t('t1', 12_500, 500, ['t0']),
      t('t2', 12_000, 400, ['t0']),
      t('t3', 600, 200, ['t0']),
      t('t4', 3_000, 200, ['t0', 't1', 't2']),
    ]);
    const falling = {
      ...base,
      inputValues: [43_788],
      amount: 38_283,
      currentFee: 4_961,
      currentVsize: 121,
      candidates: [coin(72_612, 'c0'), coin(61_866, 'c1'), coin(40_094, 'c2')],
      ancestors,
      maxFeeRate: 282,
    };
    const ancestorPackage = new AncestorPackage(ancestors);
    expect([ancestorPackage.takenAlone(20.6), ancestorPackage.takenAlone(20.7)]).toEqual([2, 0]);
    expect([ancestorPackage.deficit(172, 20.6), ancestorPackage.deficit(172, 20.7)]).toEqual([
      { fee: 2_511, ancestorCount: 5, ancestorVsize: 1_500 },
      { fee: 2_550, ancestorCount: 5, ancestorVsize: 1_500 },
    ]);
    // Exact: the miner takes a transaction of 172 vB at 20.6 for 3,544 + 2,511 sat, and not for one sat less.
    expect([
      coreTakes(3_544 + 2_511, 172, ancestors, 20.6, false),
      coreTakes(3_544 + 2_510, 172, ancestors, 20.6, true),
    ]).toEqual([true, false]);
    expect(minimumSpeedUpRate(4_961, 121, ancestors)).toBe(16.6);
    for (let steps = 8; steps < 217; steps++) {
      expect([steps / 10, refusalAt(falling, steps / 10)]).toEqual([steps / 10, { code: 'FeeRateTooLow', min: 21.7 }]);
    }
    for (let steps = 217; steps <= 300; steps++) {
      expect([steps / 10, refusalAt(falling, steps / 10)]).toEqual([steps / 10, null]);
    }
    expect(planSpeedUp({ ...falling, feeRate: 21.7 })).toMatchObject({ fee: 8_586, vsize: 209 });
    namedMinHolds(falling, 0.8);
    namedMinHolds(falling, 20.7);
  });

  it('pays exactly the least fee at which a miner takes the replacement, or the floor of BIP 125 rules 3 and 4', () => {
    // Random live versions over chained and overlapping ancestors (sizes in 100 vB, rates in whole sat/vB from 0 to 8
    // or multiples of 5 up to 40, so that scores can tie). Each accepted plan, less a remainder below the dust limit
    // that went to its fee, is the least fee at which the miner with the rate as its minimum takes the replacement,
    // whichever way it breaks a tie, and not one sat lower; or, the one exception by name, the live fee plus the
    // incremental relay fee for the new size (rules 3 and 4), when that is higher.
    const random = seeded(0x1ea57);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    const cases = { least: 0, rules34: 0, dust: 0 };
    const orders = ['random', 'walk', 'reverse'] as const;
    for (let round = 0; round < 6_000; round++) {
      const named = new Map<string, MempoolAncestor>();
      for (let index = 0; index < pick(0, 6); index++) {
        const vsize = pick(1, 5) * 100;
        const parents = [...Array(index).keys()].filter(() => random() < 0.5).map((parent) => `t${parent}`);
        const fee = pick(0, 8) * vsize * (random() < 0.5 ? 1 : 5);
        named.set(`t${index}`, { txid: `t${index}`, fee, vsize, parents });
      }
      // Txids random, or sorted by Core in the order of the walk (the youngest first), or in the opposite order.
      const ancestors = withTxids(new Map([...named].reverse()), random, orders[round % 3]);
      const currentVsize = pick(110, 260);
      const currentFee = pick(1, 40) * currentVsize;
      const input = {
        ...base,
        inputValues: [pick(30_000, 120_000)],
        amount: 20_000,
        currentFee,
        currentVsize,
        hasChange: random() < 0.8,
        candidates: Array.from({ length: pick(0, 3) }, (_, index) => coin(pick(1_000, 60_000), `c${index}`)),
        ancestors,
        maxFeeRate: 1_000,
      };
      const rate = pick(1, 600) / 10;
      let plan: ReturnType<typeof planSpeedUp>;
      try {
        plan = planSpeedUp({ ...input, feeRate: rate });
      } catch {
        continue;
      }
      const fee = plan.fee - plan.changeAddedToFee;
      const rules34 = currentFee + Math.ceil(plan.vsize / 10);
      const takes = (paid: number, versionFirst: boolean) => coreTakes(paid, plan.vsize, ancestors, rate, versionFirst);
      // A tie counts against the replacement (Core breaks it by txid), so "one sat lower" is checked as it does.
      const least = takes(fee, false) && takes(fee, true) && !takes(fee - 1, false);
      expect([round, least || (fee === rules34 && takes(fee, false))]).toEqual([round, true]);
      // Another order of the walk plans the same.
      expect([round, planSpeedUp({ ...input, ancestors: shuffled(ancestors, random), feeRate: rate })]).toEqual([
        round,
        plan,
      ]);
      cases[least ? 'least' : 'rules34']++;
      if (plan.changeAddedToFee > 0) cases.dust++;
    }
    // Every kind occurs, so the equality is checked on each side of the exception.
    expect(cases.least).toBeGreaterThan(1_000);
    expect(cases.rules34).toBeGreaterThan(10);
    expect(cases.dust).toBeGreaterThan(10);
  });

  describe('the cost of the search for min', () => {
    // Versions that paid a package rate over a large package of ancestors (`over`: the rate for the ancestors' vsize
    // and 141 vB): their own rate is at least that rate × (ancestors' vsize + 141) / 141, and a replacement that needs
    // further coins is accepted only once its own rate is above that.
    const coins = (value: number) => Array.from({ length: 199 }, (_, index) => coin(value + index, `c${index}`));
    const over = (ancestors: Map<string, MempoolAncestor>, rate: number, value: number) => {
      const total = [...ancestors.values()].reduce((sum, ancestor) => sum + ancestor.vsize, 0);
      const currentFee = Math.ceil(rate * (total + 141));
      return {
        ...base,
        inputValues: [40_000 + currentFee + 300],
        currentFee,
        currentVsize: 141,
        candidates: coins(value),
        ancestors,
        plannedSteps: { count: 0 },
      };
    };
    const parent = (fee: number) =>
      new Map<string, MempoolAncestor>([['p', { txid: 'p', fee, vsize: 72_000, parents: [] }]]);
    const chain = new Map<string, MempoolAncestor>(
      Array.from({ length: 24 }, (_, index): [string, MempoolAncestor] => [
        `t${index}`,
        { txid: `t${index}`, fee: 0, vsize: 3_000, parents: index > 0 ? [`t${index - 1}`] : [] },
      ]),
    );
    it.each([
      [
        'a version over a 72,000 vB parent that pays 72,000 sat, 199 coins from 100,000 sat',
        over(parent(72_000), 9, 100_000),
        { code: 'FeeRateTooLow', min: 241 },
        206,
      ],
      [
        'a version over 24 chained ancestors of 3,000 vB that pay nothing, 199 coins from 400,000 sat',
        over(chain, 30, 400_000),
        { code: 'FeeRateTooLow', min: 954.7 },
        209,
      ],
      [
        'a version over a 72,000 vB parent that pays nothing, 199 coins from 1,000,000 sat',
        over(parent(0), 100, 1_000_000),
        { code: 'SpeedUpNotPossible' },
        72,
      ],
    ])('plans %s with exactly the stated number of plans', (_name, input, answer, steps) => {
      expect(refusalAt(input, 1)).toEqual(answer);
      // The exact number of plans is the guard of the cost. No time is asserted, as a shared runner's speed varies.
      expect(input.plannedSteps.count).toBe(steps);
      // The stated bound: never more than one plan per 0.1 sat/vB up to the maximum, and at most three per number of
      // coins and per change of the usable coins.
      expect(input.plannedSteps.count).toBeLessThanOrEqual(10 * input.maxFeeRate + 1);
      expect(input.plannedSteps.count).toBeLessThanOrEqual(
        3 * (input.candidates.length + 1) * (input.candidates.length + 1),
      );
    });

    // A step at which the remainder only reaches zero (the coins still pay the fee) or the dust limit (the change
    // stays) plans what the step before planned, so the search goes past it.
    it('names min with the exact number of plans where the remainder only reaches zero or the dust limit', () => {
      const search = (input: Parameters<typeof planSpeedUp>[0]) => {
        const plannedSteps = { count: 0 };
        return [walletError(() => planSpeedUp({ ...input, plannedSteps })), plannedSteps.count];
      };
      const fixture = (
        inputValue: number,
        amount: number,
        currentFee: number,
        hasChange: boolean,
        coins: number[],
        ancestors: Array<[number, number]>,
        feeRate: number,
        maxFeeRate: number,
      ) => ({
        ...base,
        inputValues: [inputValue],
        amount,
        currentFee,
        hasChange,
        candidates: coins.map((value, index) => coin(value, `c${index}`)),
        ancestors: new Map<string, MempoolAncestor>(
          ancestors.map(([fee, vsize], i): [string, MempoolAncestor] => [
            `t${i}`,
            { txid: `t${i}`, fee, vsize, parents: i > 0 ? [`t${i - 1}`] : [] },
          ]),
        ),
        feeRate,
        maxFeeRate,
      });
      expect(search(fixture(41_929, 37_148, 4_611, false, [1_671, 1_709], [[1_600, 1_600]], 0.9, 101))).toEqual([
        { code: 'FeeRateTooLow', min: 5.3 },
        5,
      ]);
      expect(search(fixture(26_206, 20_525, 5_649, true, [1_643], [[400, 400]], 1.4, 226))).toEqual([
        { code: 'FeeRateTooLow', min: 12.7 },
        3,
      ]);
    });

    it('names exactly the rate that planning every step names, for random plans', () => {
      const random = seeded(0xbee);
      const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
      let compared = 0;
      for (let round = 0; round < 600; round++) {
        const input = { ...littleChange(pick, random), maxFeeRate: pick(20, 120) };
        const requested = pick(1, 600) / 10;
        const refusal = refusalAt(input, requested);
        if (refusal?.code !== 'FeeRateTooLow' && refusal?.code !== 'SpeedUpNotPossible') {
          continue;
        }
        // Every step from max(requested, floor) to the maximum, each by its own plan: the first one the rate guards do
        // not refuse is `min`; none, and the answer is SpeedUpNotPossible.
        const floor = minimumSpeedUpRate(input.currentFee, input.currentVsize, input.ancestors);
        let expected: Record<string, unknown> = { code: 'SpeedUpNotPossible' };
        for (let steps = Math.round(Math.max(floor, requested) * 10); steps <= input.maxFeeRate * 10; steps++) {
          // A step the rate guards refuse answers one of RATE_CODES; any other answer ends the search.
          const code = refusalAt(input, steps / 10)?.code;
          if (!RATE_CODES.includes(code as string)) {
            expected = { code: 'FeeRateTooLow', min: steps / 10 };
            break;
          }
        }
        expect([round, refusal]).toEqual([round, expected]);
        compared++;
      }
      expect(compared).toBeGreaterThan(150);
    });

    it('answers SpeedUpNotPossible when no rate up to the maximum speeds the payment up', () => {
      const input = over(parent(0), 100, 1_000_000);
      namedMinHolds(input, 1);
      // The bound of a custom fee rate decides: with a maximum of 240.9 sat/vB the first example has no accepted rate.
      const capped = { ...over(parent(72_000), 9, 100_000), maxFeeRate: 240.9 };
      expect(refusalAt(capped, 1)).toEqual({ code: 'SpeedUpNotPossible' });
      expect(refusalAt({ ...capped, maxFeeRate: 241 }, 1)).toEqual({ code: 'FeeRateTooLow', min: 241 });
      // A maximum below the package minimum: nothing to search.
      expect(refusalAt({ ...capped, maxFeeRate: 5 }, 1)).toEqual({ code: 'SpeedUpNotPossible' });
    });

    // A live version over a parent it paid for, with 3,000 sat of change (163,692 - 40,000 - 120,692) and one further
    // coin: the change pays the lowest steps; from a higher step on the coin is needed, and the larger replacement's
    // own rate is not above the live version's until 17.7 (asserted with a wide maximum below), above the maximum 15.
    const lowerOnly = {
      ...base,
      inputValues: [163_692],
      currentFee: 120_692,
      currentVsize: 141,
      candidates: [coin(200_000)],
      ancestors: new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 1_000, vsize: 10_000, parents: [] }]]),
    };

    it('names the accepted range below the requested rate when no rate from it up to the maximum passes', () => {
      const narrow = { ...lowerOnly, maxFeeRate: 15 };
      const answers = [3, 12, 12.1, 12.2, 12.3, 13, 14, 15].map((rate) => [rate, refusalAt(narrow, rate)]);
      expect(answers).toEqual([
        [3, { code: 'FeeRateTooLow', min: 12.1 }],
        [12, { code: 'FeeRateTooLow', min: 12.1 }],
        [12.1, null],
        [12.2, null],
        [12.3, { code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
        [13, { code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
        [14, { code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
        [15, { code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
      ]);
      expect(planSpeedUp({ ...narrow, feeRate: 12.1 })).toMatchObject({ fee: 121_707, added: [] });
      expect(planSpeedUp({ ...narrow, feeRate: 12.2 })).toMatchObject({ fee: 122_721, added: [] });
      // With 2,029 sat of live change the change pays exactly the fee at 12.2 (a remainder of 0, so no change): the step
      // the downward search reaches from the segment above with the coin added, whose plan without the coin pays.
      const exact = { ...narrow, inputValues: [162_721] };
      expect(refusalAt(exact, 15)).toEqual({ code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 });
      expect(planSpeedUp({ ...exact, feeRate: 12.2 })).toMatchObject({ fee: 122_721, change: 0, added: [] });
      // With a wide maximum a higher step passes: FeeRateTooLow names it.
      const wide = { ...lowerOnly, maxFeeRate: 1_000 };
      for (const rate of [12.3, 13, 14, 15]) {
        expect([rate, refusalAt(wide, rate)]).toEqual([rate, { code: 'FeeRateTooLow', min: 17.7 }]);
      }
      // A step below refused for another reason than the rate passes the guards: the range reaches it. Here a small coin,
      // usable only up to 13.2, takes the budget the large one needs (PsbtTooLarge from 12.4 to 13.2).
      const budgeted = {
        ...narrow,
        candidates: [coin(900, 'small', 600), coin(200_000, 'large', 600)],
        previousBytesBudget: 1_000,
      };
      expect([12.3, 13.2, 14].map((rate) => refusalAt(budgeted, rate))).toEqual([
        { code: 'FeeRateTooLow', min: 12.4 },
        { code: 'PsbtTooLarge' },
        { code: 'FeeRateOutOfRange', min: 12.1, max: 13.2 },
      ]);
      // The same with the small coin worth exactly its own fee at 13.2 (68 vB × 13.2 = 897.6, so 898): usable up to 13.1.
      const edge = { ...budgeted, candidates: [coin(898, 'small', 600), coin(200_000, 'large', 600)] };
      expect([13.1, 14].map((rate) => refusalAt(edge, rate))).toEqual([
        { code: 'PsbtTooLarge' },
        { code: 'FeeRateOutOfRange', min: 12.1, max: 13.1 },
      ]);
      // And worth one sat more than its own fee at 13.2 (899): usable up to 13.2.
      const above = { ...budgeted, candidates: [coin(899, 'small', 600), coin(200_000, 'large', 600)] };
      // At 13.3 only the large coin is usable (68 vB × 13.3 = 904.4, so 905 > 899), at 13.2 both.
      expect([13.2, 13.4, 14].map((rate) => refusalAt(above, rate))).toEqual([
        { code: 'PsbtTooLarge' },
        { code: 'FeeRateOutOfRange', min: 12.1, max: 13.2 },
        { code: 'FeeRateOutOfRange', min: 12.1, max: 13.2 },
      ]);
      // A maximum below the lowest accepted step: nothing passes from the floor up to it. The range ends at the maximum.
      expect(refusalAt({ ...lowerOnly, maxFeeRate: 12 }, 12)).toEqual({ code: 'SpeedUpNotPossible' });
      expect(refusalAt({ ...lowerOnly, maxFeeRate: 12.1 }, 13)).toEqual({
        code: 'FeeRateOutOfRange',
        min: 12.1,
        max: 12.1,
      });
      // The searches plan at most 3 × (coins + 1)² steps upward from the requested rate and from the floor, and at most
      // (coins + 1)² downward.
      const plannedSteps = { count: 0 };
      expect(refusalAt({ ...narrow, plannedSteps }, 15)).toEqual({ code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 });
      expect(plannedSteps.count).toBe(4);
      expect(plannedSteps.count).toBeLessThanOrEqual(7 * 2 * 2 + 1);
      // The exact number of plans where the downward search starts, ends and jumps: it plans first the step below the
      // requested one (12.2 for 12.3), goes on just below the start of each refused segment, and stops at the floor.
      const plansOf = (input: Parameters<typeof planSpeedUp>[0], rate: number) => {
        const counted = { count: 0 };
        return [refusalAt({ ...input, plannedSteps: counted }, rate), counted.count];
      };
      expect([
        plansOf(narrow, 12.3),
        plansOf(above, 14),
        // 1 sat less of live change: the change misses the fee at 12.2 by 1 sat, so 12.2 needs the coin as well.
        plansOf({ ...narrow, inputValues: [162_720] }, 15),
        // The change pays no step: every step needs the coin, and its own rate is refused up to the maximum.
        plansOf({ ...narrow, inputValues: [150_000] }, 15),
        // Ancestors that pay more than the live version's package rate (15.8) needs, and a replacement smaller than the
        // live version (141 vB against 153): the plan without a coin pays at least the live fee plus 0.1 per vB (rules
        // 3 and 4), 4,060 + ceil(0.1 × 141) = 4,075 sat, which sets its fee at the lowest steps.
        plansOf(
          {
            ...base,
            inputValues: [56_898],
            amount: 52_824,
            currentFee: 4_060,
            currentVsize: 153,
            candidates: [coin(2_342, 'c0', 142), coin(1_976, 'c1', 694), coin(2_490, 'c2', 374)],
            previousBytesBudget: 909,
            ancestors: new Map<string, MempoolAncestor>([
              ['t0', { txid: 't0', fee: 103_655, vsize: 5_592, parents: [] }],
              ['t1', { txid: 't1', fee: 180_806, vsize: 4_838, parents: ['t0'] }],
              ['t2', { txid: 't2', fee: 1_828, vsize: 222, parents: ['t1'] }],
            ]),
            maxFeeRate: 17,
          },
          16.4,
        ),
      ]).toEqual([
        [{ code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }, 3],
        [{ code: 'FeeRateOutOfRange', min: 12.1, max: 13.2 }, 4],
        [{ code: 'FeeRateOutOfRange', min: 12.1, max: 12.1 }, 4],
        [{ code: 'SpeedUpNotPossible' }, 2],
        [{ code: 'SpeedUpNotPossible' }, 2],
      ]);
    });

    it('reaches a step whose fee the rule 3/4 term sets with a remainder of exactly 0', () => {
      // A P2PKH destination and three inputs: the replacement without a coin has 280 vB, so its rule 3/4 term is the
      // live fee plus exactly 28 sat (0.1 × 280). At 11.3 and 11.4 that term (9,669 sat) is above the fee for the rate
      // and the inputs pay it with nothing left; from 11.5 the coin is needed and the larger replacement is refused.
      const ruled = {
        ...base,
        inputValues: [66_564, 1_434, 4_824],
        amount: 63_153,
        destinationScriptLength: 25,
        currentFee: 9_641,
        currentVsize: 308,
        candidates: [coin(262_923)],
        ancestors: new Map<string, MempoolAncestor>([['a0', { txid: 'a0', fee: 7_176, vsize: 1_196, parents: [] }]]),
        maxFeeRate: 11.7,
      };
      expect(planSpeedUp({ ...ruled, feeRate: 11.3 })).toMatchObject({ fee: 9_669, vsize: 280, change: 0, added: [] });
      expect(planSpeedUp({ ...ruled, feeRate: 11.4 })).toMatchObject({ fee: 9_669, vsize: 280, change: 0, added: [] });
      for (const rate of [11.5, 11.6, 11.7]) {
        expect([rate, refusalAt(ruled, rate)]).toEqual([rate, { code: 'FeeRateOutOfRange', min: 11.3, max: 11.4 }]);
      }
    });

    it('plans the upward search where the fee for the rate stays within 0.2 sat/vB of the live fee', () => {
      // Ancestors whose deficit rises and falls along the steps: G pays nothing, nine Y on G pay 1.15 sat/vB, T on all
      // Y pays 0.4, and A, apart, nothing. The live version is 200 sat over 246 vB, three inputs, no change. A search
      // that predicted the fee with 0.2 sat/vB for rules 3 and 4 gives the same answers here with more plans: the
      // counts pin that the prediction uses the 0.1 sat/vB the plan pays.
      const id = (i: number) => i.toString(16).padStart(2, '0') + 'ab'.repeat(31);
      const ys = Array.from({ length: 9 }, (_, i) => id(0x20 + i));
      const rising = {
        ...base,
        inputValues: [28_200, 1_000, 1_000],
        amount: 30_000,
        currentFee: 200,
        currentVsize: 246,
        hasChange: false,
        candidates: [coin(50, 'c', 200)],
        previousBytesBudget: 400_000,
        maxFeeRate: 10,
        ancestors: new Map<string, MempoolAncestor>([
          [id(0x10), { txid: id(0x10), fee: 0, vsize: 200, parents: [] }],
          ...ys.map((y): [string, MempoolAncestor] => [y, { txid: y, fee: 115, vsize: 100, parents: [id(0x10)] }]),
          [id(0x30), { txid: id(0x30), fee: 40, vsize: 100, parents: ys }],
          [id(0x40), { txid: id(0x40), fee: 0, vsize: 1_754, parents: [] }],
        ]),
      };
      const plansOf = (rate: number) => {
        const plannedSteps = { count: 0 };
        return [rate, refusalAt({ ...rising, plannedSteps }, rate), plannedSteps.count];
      };
      expect([0.1, 0.2, 0.3, 0.4, 0.5].map(plansOf)).toEqual([
        [0.1, { code: 'FeeRateTooLow', min: 0.5 }, 2],
        [0.2, { code: 'FeeRateTooLow', min: 0.5 }, 2],
        [0.3, { code: 'FeeRateTooLow', min: 0.5 }, 2],
        [0.4, { code: 'FeeRateTooLow', min: 0.5 }, 2],
        [0.5, { code: 'InsufficientFunds' }, 0],
      ]);
    });

    it('takes a remainder of exactly -1 sat as short when it searches the next change', () => {
      // At 19.4 the replacement without a coin (141 vB) needs ceil(19.4 × (141 + 1,448)) - 190 = 30,637 sat, exactly
      // what the inputs leave (114,895 - 84,258): a remainder of 0, paid as fee. At 19.8 only `c1` is usable (68 vB ×
      // 19.8 = 1,346.4 > 943), and with it the replacement has 209 vB and is 1 sat short: ceil(19.8 × (209 + 1,448)) -
      // 190 = 32,619 needed, 114,895 + 1,981 - 84,258 = 32,618 there. That refusal for its funds passes the rate
      // guards, so 19.8 is the `min` below; a search that took a remainder of -1 as enough would skip 19.8.
      const short = {
        ...base,
        inputValues: [114_895],
        amount: 84_258,
        currentFee: 29_670,
        currentVsize: 140,
        candidates: [coin(943, 'c0', 251), coin(1_981, 'c1', 342)],
        previousBytesBudget: 1_000_000,
        ancestors: new Map<string, MempoolAncestor>([['z', { txid: 'z', fee: 190, vsize: 1_448, parents: [] }]]),
        maxFeeRate: 20.8,
      };
      expect(planSpeedUp({ ...short, feeRate: 19.4 })).toMatchObject({ fee: 30_637, change: 0, added: [] });
      expect([19.5, 19.6, 19.7].map((rate) => refusalAt(short, rate))).toEqual([
        { code: 'FeeRateTooLow', min: 19.8 },
        { code: 'FeeRateTooLow', min: 19.8 },
        { code: 'FeeRateTooLow', min: 19.8 },
      ]);
    });

    it('names exactly what planning every step names, for random plans under narrow maxima', () => {
      const ROUNDS = Number(process.env.SPEED_UP_ROUNDS ?? 3_000);
      const random = seeded(Number(process.env.SPEED_UP_SEED ?? 0x2a7e));
      const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
      const counts = { planned: 0, other: 0, tooLow: 0, range: 0, impossible: 0 };
      // Whether the rate guards pass a step: its own answer, with the maximum at that step, is no answer of theirs.
      const accepted = (input: Parameters<typeof planSpeedUp>[0], steps: number) =>
        !RATE_CODES.includes(
          refusalAt({ ...input, maxFeeRate: steps / 10, plannedSteps: undefined }, steps / 10)?.code as string,
        );
      /**
       * A payment that paid 2 to 20 sat/vB for itself and a parent of 1,000 to 20,000 vB paying 0 to 1 sat/vB, with up
       * to 8,000 sat of change and up to 3 coins of 20,000 to 400,000 sat.
       */
      const paidForParentPlan = () => {
        const parentVsize = pick(1_000, 20_000);
        const ancestors = new Map<string, MempoolAncestor>([
          ['p', { txid: 'p', fee: pick(0, parentVsize), vsize: parentVsize, parents: [] }],
        ]);
        const paidRate = pick(20, 200) / 10;
        const currentFee = feeForVsize(141, paidRate) + packageFeeDeficit(ancestors, 141, paidRate).fee;
        const amount = pick(10_000, 500_000);
        return {
          ...base,
          inputValues: [amount + currentFee + pick(0, 8_000)],
          amount,
          currentFee,
          currentVsize: 141,
          hasChange: random() < 0.9,
          candidates: Array.from({ length: pick(0, 3) }, (_, index) => coin(pick(20_000, 400_000), `c${index}`)),
          ancestors,
        };
      };
      for (let round = 0; round < ROUNDS; round++) {
        const generated = round % 2 === 0 ? littleChange(pick, random) : paidForParentPlan();
        const floorOf = minimumSpeedUpRate(generated.currentFee, generated.currentVsize, generated.ancestors);
        const input = {
          ...generated,
          candidates: generated.candidates.slice(0, pick(0, 4)),
          // Maxima of 5 to 40 sat/vB, or 0 to 8 sat/vB above the floor.
          maxFeeRate: random() < 0.5 ? pick(5, 40) : Math.round(floorOf * 10 + pick(0, 80)) / 10,
          plannedSteps: { count: 0 },
        };
        const floor = Math.round(floorOf * 10);
        const top = Math.round(input.maxFeeRate * 10);
        const requested = random() < 0.5 || floor > top ? pick(1, top) : pick(floor, top);
        const answer = refusalAt(input, requested / 10);
        const coins = input.candidates.length;
        expect([round, input.plannedSteps.count <= 7 * (coins + 1) * (coins + 1) + 1]).toEqual([round, true]);
        // Brute force: every step from the floor to the maximum, each by its own plan.
        const passes = Array.from({ length: Math.max(0, top - floor + 1) }, (_, index) => floor + index).filter(
          (steps) => accepted(input, steps),
        );
        let expected: Record<string, unknown> | null | 'plan' = 'plan';
        if (requested < floor || !passes.includes(requested)) {
          const above = passes.filter((steps) => steps >= Math.max(requested, floor));
          const below = passes.filter((steps) => steps < requested);
          expected =
            above.length > 0
              ? { code: 'FeeRateTooLow', min: above[0] / 10 }
              : below.length > 0
                ? { code: 'FeeRateOutOfRange', min: below[0] / 10, max: below[below.length - 1] / 10 }
                : { code: 'SpeedUpNotPossible' };
        }
        if (expected === 'plan') {
          // The requested step passes: it plans, or is refused for a reason other than the rate.
          expect([round, answer === null || !RATE_CODES.includes(answer.code as string)]).toEqual([round, true]);
          counts[answer === null ? 'planned' : 'other']++;
          continue;
        }
        expect([round, requested, answer]).toEqual([round, requested, expected]);
        // Every rate an answer names passes the guards.
        for (const named of [answer?.min, answer?.max].filter((rate) => rate !== undefined) as number[]) {
          expect([round, named, accepted(input, Math.round(named * 10))]).toEqual([round, named, true]);
        }
        counts[
          answer?.code === 'FeeRateTooLow' ? 'tooLow' : answer?.code === 'FeeRateOutOfRange' ? 'range' : 'impossible'
        ]++;
      }
      if (process.env.SPEED_UP_COUNTS) {
        console.log(JSON.stringify(counts));
      }
      expect(counts.planned).toBeGreaterThan(50);
      expect(counts.tooLow).toBeGreaterThan(50);
      expect(counts.range).toBeGreaterThan(50);
      expect(counts.impossible).toBeGreaterThan(10);
    });

    /**
     * One step of the outgoing plan, written again from its rules without any search: the plan at `steps` (0.1 sat/vB
     * each) and whether its own rate is above the live version's, or the code that refuses the step for its funds. The
     * fee is `max(ceil(rate × vsize) + what the ancestors lack, live fee + ceil(0.1 × vsize))` (rules 3 and 4); it comes
     * from the change first, then from the next candidate worth more than its own input at the rate (68 vB) whose
     * previous transaction fits the budget; a remainder below 294 sat (the dust limit) goes to the fee.
     */
    const stepOf = (input: Parameters<typeof planSpeedUp>[0], steps: number) => {
      const rate = steps / 10;
      const ancestors = new AncestorPackage(input.ancestors);
      const coins = input.candidates.filter((candidate) => candidate.value > feeForVsize(68, rate));
      const added: typeof coins = [];
      let budget = input.previousBytesBudget;
      let skipped = false;
      let totalInput = input.inputValues.reduce((sum, value) => sum + value, 0);
      let next = 0;
      for (;;) {
        const vsize = estimateVsize(input.inputValues.length + added.length, [input.destinationScriptLength, 22]);
        const packageFee = input.ancestors.size > 0 ? ancestors.deficit(vsize, rate) : null;
        const fee = Math.max(
          feeForVsize(vsize, rate) + (packageFee?.fee ?? 0),
          input.currentFee + feeForVsize(vsize, 0.1),
        );
        const rest = totalInput - input.amount - fee;
        if (rest >= 0) {
          const change = rest >= 294 ? rest : 0;
          const plan = {
            added,
            vsize,
            fee: fee + rest - change,
            change,
            changeAddedToFee: rest - change,
            totalInput,
            packageFee,
          };
          return { plan, accepted: ownRateAbove(plan.fee, vsize, input.currentFee, input.currentVsize) };
        }
        while (next < coins.length && coins[next].previousBytes > budget) {
          next++;
          skipped = true;
        }
        if (next === coins.length || input.inputValues.length + added.length === MAX_INPUTS) {
          const code =
            !input.hasChange && coins.length === 0
              ? 'SpeedUpSendsEverything'
              : skipped
                ? 'PsbtTooLarge'
                : 'InsufficientFunds';
          return { code };
        }
        budget -= coins[next].previousBytes;
        totalInput += coins[next].value;
        added.push(coins[next]);
        next++;
      }
    };

    // A state built to sit on a boundary the searches use, at a target step: a coin worth its own input's fee there
    // within 2 sat, or a remainder of the plan there within 2 sat of 0 or of the dust limit (294 sat). Ancestors that
    // pay 0 to 3 and ancestors that pay 5 to 60 sat/vB, so that what they lack can rise and fall along the steps.
    const BOUNDARIES = ['coin', 'zero', 'dust'] as const;
    function boundaryState(pick: (low: number, high: number) => number, random: () => number, boundary: string) {
      const ancestors = new Map<string, MempoolAncestor>();
      // With a chance of 1 in 2 the state paid for large parents (2,000 to 20,000 vB at 0 to 1 sat/vB): its fee carries
      // what the parents lack, so that a larger replacement's own rate can fall below its own (the lower ranges of
      // FeeRateOutOfRange).
      const paidForParents = random() < 0.5;
      const count = paidForParents ? pick(1, 2) : pick(0, 4);
      for (let index = 0; index < count; index++) {
        // Small ancestors too (100 to 2,000 vB in half of the draws): with them 0.1 sat/vB of the whole package can
        // cost less than the dust limit, so that a plan without change can go on for more than one step.
        const vsize = paidForParents ? pick(2_000, 20_000) : random() < 0.5 ? pick(100, 2_000) : pick(100, 12_000);
        const rate = paidForParents ? pick(0, 10) / 10 : random() < 0.5 ? pick(0, 30) / 10 : pick(50, 600) / 10;
        const parents = index > 0 && random() < 0.5 ? [`a${index - 1}`] : [];
        ancestors.set(`a${index}`, { txid: `a${index}`, fee: Math.floor(vsize * rate), vsize, parents });
      }
      // With a chance of 1 in 5 for the others: a diamond at low rates, whose deficit can fall as the rate rises: a
      // root G that pays 0 to 0.5 sat/vB, 2 to 9 children of G that pay 0.5 to 2 sat/vB, one child T of all of them
      // that pays 0 to 1 sat/vB, and an ancestor A apart that pays nothing; a live version priced at 0.1 to 1.5 sat/vB.
      const diamond = !paidForParents && random() < 0.2;
      if (diamond) {
        ancestors.clear();
        ancestors.set('e0', { txid: 'e0', fee: pick(0, 50), vsize: pick(100, 400), parents: [] });
        const middle = Array.from({ length: pick(2, 9) }, (_, index) => `d${index}`);
        middle.forEach((txid) => ancestors.set(txid, { txid, fee: pick(50, 200), vsize: 100, parents: ['e0'] }));
        ancestors.set('c0', { txid: 'c0', fee: pick(0, 100), vsize: 100, parents: middle });
        ancestors.set('b0', { txid: 'b0', fee: 0, vsize: pick(500, 3_000), parents: [] });
      }
      // Destinations of every script length (P2WPKH, P2SH, P2PKH, P2WSH or P2TR) and 1 to 3 inputs: their sizes include
      // multiples of 10 vB, where 0.1 sat/vB of rules 3 and 4 is a whole number of sat.
      const destinationScriptLength = [22, 23, 25, 34][pick(0, 3)];
      const inputCount = paidForParents ? 1 : diamond ? 3 : pick(1, 3);
      // The live version with change as the plan estimates it, or any size.
      // The diamond's live version: three inputs and no change, all of whose remainder went to its fee.
      const currentVsize = paidForParents
        ? estimateVsize(1, [destinationScriptLength, 22])
        : diamond
          ? estimateVsize(3, [destinationScriptLength])
          : pick(110, 300) + (inputCount - 1) * 68;
      const paid = diamond ? pick(1, 15) / 10 : pick(10, 400) / 10;
      const currentFee =
        feeForVsize(currentVsize, paid) +
        (ancestors.size > 0 ? new AncestorPackage(ancestors).deficit(currentVsize, paid).fee : 0) +
        (random() < 0.3 ? pick(1, 3_000) : 0);
      const amount = pick(5_000, 300_000);
      // Change for up to 5 steps for the states that paid for parents (each 0.1 sat/vB costs 0.1 sat per vB of the
      // whole package), up to 6,000 sat for the others, none for a diamond.
      const packageVsize = [...ancestors.values()].reduce((sum, ancestor) => sum + ancestor.vsize, currentVsize);
      const total = amount + currentFee + (diamond ? 0 : pick(0, paidForParents ? Math.ceil(packageVsize / 2) : 6_000));
      const others = Array.from({ length: inputCount - 1 }, () => pick(1, Math.floor(total / 4)));
      const shrunk = !paidForParents && !diamond && random() < 0.4;
      const input = {
        ...base,
        inputValues: [total - others.reduce((sum, value) => sum + value, 0), ...others],
        amount,
        destinationScriptLength,
        currentFee,
        // With a chance of 4 in 10 for the other states that are no diamond: a live version of 100 to 140 vB with the
        // fee priced for the size above, smaller than every replacement with change or with more than one input, so
        // that the own-rate rule can refuse even plans without coins or change and the searches meet the boundaries
        // just above the floor.
        currentVsize: shrunk ? pick(100, 140) : currentVsize,
        hasChange: !diamond && random() < 0.9,
        // 1 to 4 coins of 20,000 to 400,000 sat for states that paid for parents; 0 to 4 for the others, each of 300 to
        // 5,000 sat with a chance of 4 in 10, else as large; one coin of 20 to 100 or of 20,000 to 400,000 sat for a
        // diamond.
        candidates: diamond
          ? [coin(random() < 0.5 ? pick(20, 100) : pick(20_000, 400_000), 'c0', 200)]
          : Array.from({ length: paidForParents ? pick(1, 4) : pick(0, 4) }, (_, index) =>
              coin(
                !paidForParents && random() < 0.4 ? pick(300, 5_000) : pick(20_000, 400_000),
                `c${index}`,
                pick(100, 700),
              ),
            ),
        previousBytesBudget: random() < 0.3 ? pick(200, 2_000) : MAX_PREVIOUS_TRANSACTIONS_BYTES,
        ancestors,
        maxFeeRate: 0,
      };
      const floor = Math.round(packageRate(currentFee, input.currentVsize, ancestors) * 10) + 1;
      // Narrow maxima from 0.5 sat/vB below the floor to 4 above it (8 in 10 of the states that paid for parents, 6 in
      // 10 of the others), or wide ones 10 to 40 sat/vB above it; the targets of states that paid for parents at most
      // 1.5 sat/vB above the floor, where their change runs out.
      const top = Math.max(1, random() < (paidForParents ? 0.8 : 0.6) ? floor + pick(-5, 40) : floor + pick(100, 400));
      input.maxFeeRate = top / 10;
      const target = shrunk
        ? floor + pick(1, 7)
        : pick(Math.max(1, floor - 5), Math.max(1, Math.min(top, floor + (paidForParents ? 15 : 80))));
      let built = false;
      if (boundary === 'coin') {
        if (input.candidates.length === 0) {
          input.candidates.push(coin(1, 'c0', pick(100, 700)));
        }
        const index = pick(0, input.candidates.length - 1);
        const value = Math.max(1, feeForVsize(68, target / 10) + pick(-2, 2));
        input.candidates[index] = { ...input.candidates[index], value };
        // Each further coin, with a chance of 1 in 2, on a boundary up to 3 steps away, so that the usable coins can
        // change at neighbouring steps.
        input.candidates = input.candidates.map((candidate, other) =>
          other !== index && random() < 0.5
            ? { ...candidate, value: Math.max(1, feeForVsize(68, (target + pick(-3, 3)) / 10) + pick(-2, 2)) }
            : candidate,
        );
        built = true;
      } else {
        // The remainder of the plan at the target, or (half of the states) of the plan without further coins there: its
        // inputs raised by a billion sat so that it plans, the billion taken off again.
        const lift = random() < 0.5 ? 1_000_000_000 : 0;
        const probe =
          lift > 0
            ? { ...input, candidates: [], inputValues: [input.inputValues[0] + lift, ...input.inputValues.slice(1)] }
            : input;
        const step = stepOf(probe, target);
        if ('plan' in step) {
          const rest = step.plan.change + step.plan.changeAddedToFee - lift;
          const moved = input.inputValues[0] + (boundary === 'zero' ? 0 : 294) + pick(-2, 2) - rest;
          if (moved > 0) {
            input.inputValues = [moved, ...input.inputValues.slice(1)];
            built = true;
          }
        }
      }
      return { input, floor, top, target, built, diamond };
    }

    it('names exactly what a brute force over every step names, for states on the boundaries of the searches', () => {
      // 3 × 1,000 states, each request against the brute force (SPEED_UP_COUNTS=1 prints the counts below).
      const SEEDS = [0x51e7, 0xb0d1, 0x7ea5];
      const STATES = Number(process.env.SPEED_UP_BOUNDARY_STATES ?? 1_000);
      // At least these many requests of each answer, on each boundary and below the floor (at the seeds above: 15,151
      // plans, 12,529 other refusals, 20,751 FeeRateTooLow, 3,729 FeeRateOutOfRange, 13,781 SpeedUpNotPossible;
      // 21,939, 18,762 and 19,275 on the three boundaries; 22,108 below the floor; 5,720 over the diamond; 65,941
      // requests).
      // The plans of all requests at the seeds above (see the end of the test).
      const PLANS_AT_SEEDS = { total: 78_224, weighted: 631_448_699 };
      const MINIMUM_COUNTS: Record<string, number> = {
        requests: 50_000,
        planned: 10_000,
        other: 5_000,
        tooLow: 10_000,
        range: 2_500,
        impossible: 8_000,
        coin: 10_000,
        zero: 10_000,
        dust: 10_000,
        belowFloor: 10_000,
        diamond: 3_000,
      };
      const counts = {
        requests: 0,
        planned: 0,
        other: 0,
        tooLow: 0,
        range: 0,
        impossible: 0,
        coin: 0,
        zero: 0,
        dust: 0,
        belowFloor: 0,
        diamond: 0,
      };
      const mismatches: unknown[] = [];
      // The plans of every request, summed plain, and weighted by the request's place modulo 1,000,000,007: the
      // searches' cost at these seeds.
      const plans = { total: 0, weighted: 0 };
      for (const seed of SEEDS) {
        const random = seeded(seed);
        const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
        for (let round = 0; round < STATES; round++) {
          const boundary = BOUNDARIES[round % BOUNDARIES.length];
          const { input, floor, top, target, built, diamond } = boundaryState(pick, random, boundary);
          const steps = new Map<number, ReturnType<typeof stepOf>>();
          const step = (at: number) => {
            if (!steps.has(at)) {
              steps.set(at, stepOf(input, at));
            }
            return steps.get(at) as ReturnType<typeof stepOf>;
          };
          // A step passes the rate guards when it plans with a higher own rate, or is refused for its funds.
          const passes = (at: number) => {
            const own = step(at);
            return 'code' in own || own.accepted;
          };
          const coins = input.candidates.length;
          for (let requested = Math.max(1, target - 12); requested <= Math.min(top, target + 12); requested++) {
            let expected: unknown = null;
            const own = requested >= floor ? step(requested) : null;
            if (own !== null && 'code' in own) {
              expected = { status: 422, code: own.code };
            } else if (own !== null && own.accepted) {
              expected = { plan: own.plan };
            } else {
              let min: number | null = null;
              for (let at = Math.max(requested, floor); at <= top && min === null; at++) {
                min = passes(at) ? at : null;
              }
              const below: number[] = [];
              for (let at = floor; at < requested && at <= top; at++) {
                if (passes(at)) {
                  below.push(at);
                }
              }
              expected =
                min !== null
                  ? { status: 422, code: 'FeeRateTooLow', min: min / 10 }
                  : below.length > 0
                    ? { status: 422, code: 'FeeRateOutOfRange', min: below[0] / 10, max: below[below.length - 1] / 10 }
                    : { status: 409, code: 'SpeedUpNotPossible' };
            }
            const plannedSteps = { count: 0 };
            let actual: unknown;
            try {
              actual = { plan: planSpeedUp({ ...input, feeRate: requested / 10, plannedSteps }) };
            } catch (error) {
              const { code, min, max } = (error as HttpException).getResponse() as Record<string, unknown>;
              const status = (error as HttpException).getStatus();
              actual = { status, code, ...(min === undefined ? {} : { min }), ...(max === undefined ? {} : { max }) };
            }
            if (!isDeepStrictEqual(actual, expected) || plannedSteps.count > 7 * (coins + 1) * (coins + 1) + 1) {
              mismatches.push({ seed, round, requested, actual, expected, plans: plannedSteps.count, input });
            }
            const code = (expected as { code?: string }).code;
            counts.requests++;
            plans.total += plannedSteps.count;
            plans.weighted = (plans.weighted + plannedSteps.count * counts.requests) % 1_000_000_007;
            counts[
              code === undefined
                ? 'planned'
                : code === 'FeeRateTooLow'
                  ? 'tooLow'
                  : code === 'FeeRateOutOfRange'
                    ? 'range'
                    : code === 'SpeedUpNotPossible'
                      ? 'impossible'
                      : 'other'
            ]++;
            counts.belowFloor += requested < floor ? 1 : 0;
            counts.diamond += diamond ? 1 : 0;
            counts[boundary] += built ? 1 : 0;
          }
        }
      }
      if (process.env.SPEED_UP_COUNTS) {
        console.log(JSON.stringify({ counts, plans }));
      }
      expect(mismatches.slice(0, 1)).toEqual([]);
      // The exact number of plans of all requests (the bound above only caps each one): a change of the searches that
      // keeps every answer but plans a step more or less changes it. A deliberate change of the searches' cost updates it.
      expect(plans).toEqual(PLANS_AT_SEEDS);
      // The generator keeps reaching every answer and every boundary.
      expect(Object.entries(counts).filter(([key, count]) => count < MINIMUM_COUNTS[key])).toEqual([]);
    });
  });

  it('answers the package rate of the replacement next to the one of the live version', () => {
    // Rounded up: the live version's package rate 1.5, the replacement's 2; its own rate, which pays for the parent,
    // 69.4.
    const a = {
      ...base,
      inputValues: [40_000 + 7_000 + 20_000],
      currentFee: 7_000,
      currentVsize: 140,
      ancestors: new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 500, vsize: 5_000, parents: [] }]]),
    };
    const plan = planSpeedUp({ ...a, feeRate: 2 });
    expect(plan).toMatchObject({ fee: 9_782, vsize: 141 });
    expect([packageRate(7_000, 140, a.ancestors), packageRate(plan.fee, plan.vsize, a.ancestors)]).toEqual([1.5, 2]);
    expect(feeRateOf(plan.fee, plan.vsize)).toBe(69.4);
    // Without ancestors it is the own rate.
    const alone = planSpeedUp({ ...base, feeRate: 10 });
    expect(packageRate(alone.fee, alone.vsize, new Map())).toBe(feeRateOf(alone.fee, alone.vsize));
  });

  it('compares own rates in whole sat/kvB, each cut off', () => {
    expect(ownRateAbove(1_008, 142, 1_000, 141)).toBe(true);
    expect(ownRateAbove(7_093, 1_000, 1_000, 141)).toBe(true);
    expect(ownRateAbove(1_007, 142, 1_000, 141)).toBe(false);
    // Higher as an exact fraction, equal cut off: refused.
    expect(1_000_001 * 141).toBeGreaterThan(1_000 * 141_000);
    expect(ownRateAbove(1_000_001, 141_000, 1_000, 141)).toBe(false);
  });

  it('names the lowest accepted rate, not one step above it', () => {
    const plan = {
      ...base,
      inputValues: [178_818],
      amount: 173_972,
      currentFee: 3_998,
      currentVsize: 120,
      candidates: [coin(5_506), coin(728), coin(16_855)],
      ancestors: new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 10_566, vsize: 779, parents: [] }]]),
    };
    expect(refusalAt(plan, 11.3)).toEqual({ code: 'FeeRateTooLow', min: 16.5 });
    expect(refusalAt(plan, 16.5)).toBeNull();
    namedMinHolds(plan, 11.3);
  });

  it('refuses a further coin that would take the package beyond the ancestor limits', () => {
    // The live version's inputs alone fit the ancestor limits; with a further coin they do not.
    const heavy = {
      ...base,
      inputValues: [41_000],
      feeRate: 15,
      candidates: [coin(500_000)],
      ancestors: new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 2_000_000, vsize: 100_800, parents: [] }]]),
    };
    expect(walletCode(() => planSpeedUp(heavy))).toEqual({ status: 422, code: 'TooManyUnconfirmedAncestors' });
    expect(planSpeedUp({ ...heavy, inputValues: [100_000] })).toMatchObject({ added: [], vsize: 141 });
  });

  it('names the rate at which the larger replacement is accepted, not the package minimum it outgrows', () => {
    const larger = {
      ...paidForParent,
      inputValues: [40_000 + 91_410 + 1_000],
      amount: 40_000,
      candidates: [coin(200_000)],
    };
    // At the package minimum the change no longer pays: the coin makes the replacement 209 vB, which needs 14.3.
    expect(walletError(() => planSpeedUp({ ...larger, feeRate: 5 }))).toEqual({ code: 'FeeRateTooLow', min: 14.3 });
    expect(walletError(() => planSpeedUp({ ...larger, feeRate: 10.1 }))).toEqual({ code: 'FeeRateTooLow', min: 14.3 });
    expect(walletError(() => planSpeedUp({ ...larger, feeRate: 14.2 }))).toEqual({ code: 'FeeRateTooLow', min: 14.3 });
    expect(planSpeedUp({ ...larger, feeRate: 14.3 })).toMatchObject({ vsize: 209 });
  });

  it('rounds the package rate as the own rate when the ancestors lack nothing', () => {
    // Rounded up as the own rate, with or without an ancestor that pays for itself.
    const rich = new Map<string, MempoolAncestor>([['r', { txid: 'r', fee: 100_000, vsize: 200, parents: [] }]]);
    expect(packageRate(804, 277, new Map())).toBe(3);
    expect(packageRate(804, 277, rich)).toBe(3);
    expect(feeRateOf(804, 277)).toBe(3);
    const random = seeded(0xfee);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    for (let round = 0; round < 2_000; round++) {
      const vsize = pick(100, 1_000);
      const fee = pick(100, 200_000);
      // Ancestors whose own rate is at least the payment's: mined without it, they change nothing.
      const ownRate = feeRateOf(fee, vsize);
      const ancestors = new Map<string, MempoolAncestor>();
      for (let index = 0; index < pick(1, 3); index++) {
        const size = pick(100, 5_000);
        const paid = Math.ceil(size * ownRate) + pick(0, 10_000);
        ancestors.set(`a${index}`, { txid: `a${index}`, fee: paid, vsize: size, parents: [] });
      }
      expect([fee, vsize, packageRate(fee, vsize, ancestors)]).toEqual([fee, vsize, ownRate]);
    }
  });
});

/**
 * Bitcoin Core v29.0's block assembly over the ancestors and the version alone, transcribed entry by entry (written
 * apart from src/bitcoin/bitcoin-speed-up.ts, which orders the ancestors once instead):
 * - every entry carries its own fee and size and the totals with all its ancestors still in the mempool
 *   (`CTxMemPoolModifiedEntry`, `nModFeesWithAncestors`, `nSizeWithAncestors`);
 * - the next entry is the first by `CompareTxMemPoolEntryByAncestorFee`: its key is the own fee and size when
 *   `fee × sizeWithAncestors <= feesWithAncestors × size`, else the totals, the higher key first; on a tie the lower
 *   hash ({@link coreHashLess}), and a tie of the version, whose hash the fee planner does not have (it depends on the
 *   inputs, fee and outputs being chosen; known once the unsigned transaction is built), as `versionFirst` of
 *   {@link coreSelection} says;
 * - the entry is added with its ancestors not in the block yet (`addPackageTxs`), and every remaining entry that
 *   descends from an added one loses its fee and size from its totals (`UpdatePackagesForAdded`).
 * Answers the key of the version when it is selected with `versionFirst`, rounded up to 0.1 sat/vB.
 */
function coreRate(fee: number, vsize: number, ancestors: ReadonlyMap<string, MempoolAncestor>): number {
  return feeRateOf(...coreScore(fee, vsize, ancestors));
}

/**
 * The rate a miner takes the version at whichever way it breaks a tie of keys (Core compares txids, which the fee planner
 * does not have before the unsigned transaction is built), rounded down to 0.1 sat/vB: the lower of its keys with the
 * version first and with it last.
 */
function coreReachedRate(fee: number, vsize: number, ancestors: ReadonlyMap<string, MempoolAncestor>): number {
  return Math.min(
    reachedFeeRateOf(...coreScore(fee, vsize, ancestors, true)),
    reachedFeeRateOf(...coreScore(fee, vsize, ancestors, false)),
  );
}

/**
 * Whether the miner of {@link coreRate} takes a transaction of `vsize` that pays `fee` at a key of at least `rate`: every
 * key selected before it and its own are at least the rate: the criterion of `AncestorPackage.leastFee`, stricter than
 * Core's own stop (the first package whose fee is below the minimum for its size). `versionFirst`: whether the version
 * wins a tie of keys.
 */
function coreTakes(
  fee: number,
  vsize: number,
  ancestors: ReadonlyMap<string, MempoolAncestor>,
  rate: number,
  versionFirst: boolean,
): boolean {
  return coreSelection(fee, vsize, ancestors, versionFirst).every(
    ([keyFee, keySize]) => keyFee * 10 >= Math.round(rate * 10) * keySize,
  );
}

/**
 * The vsize of the ancestors the miner of {@link coreRate} takes together with a version that pays `fee`: those not in
 * the block when it selects the version, a tie of keys counted against the version.
 */
function coreTakenWith(fee: number, vsize: number, ancestors: ReadonlyMap<string, MempoolAncestor>): number {
  const before = new Set<string>();
  coreSelection(fee, vsize, ancestors, false, before);
  return [...ancestors.values()].filter((ancestor) => !before.has(ancestor.txid)).reduce((sum, a) => sum + a.vsize, 0);
}

/**
 * The key of the version when the miner of {@link coreRate} selects it, exact: [fee, size]; `versionFirst` as in
 * {@link coreSelection}.
 */
function coreScore(
  fee: number,
  vsize: number,
  ancestors: ReadonlyMap<string, MempoolAncestor>,
  versionFirst = true,
): [number, number] {
  const keys = coreSelection(fee, vsize, ancestors, versionFirst);
  return keys[keys.length - 1];
}

/**
 * The keys of the entries the miner of {@link coreRate} selects, in order, up to and with the version's. A tie of keys
 * goes to the version when `versionFirst`, else to the ancestor; ancestors among themselves by hash, as Core
 * ({@link coreHashLess}), whatever the order of the map.
 */
function coreSelection(
  fee: number,
  vsize: number,
  ancestors: ReadonlyMap<string, MempoolAncestor>,
  versionFirst: boolean,
  takenBefore?: Set<string>,
): Array<[number, number]> {
  type Entry = {
    txid: string;
    fee: number;
    size: number;
    ancestorTxids: Set<string>;
    feesWithAncestors: number;
    sizeWithAncestors: number;
  };
  const allAncestorsOf = (txid: string): Set<string> => {
    const found = new Set<string>();
    const walk = (parents: readonly string[]) =>
      parents.forEach((parent) => {
        if (!found.has(parent)) {
          found.add(parent);
          walk((ancestors.get(parent) as MempoolAncestor).parents);
        }
      });
    walk((ancestors.get(txid) as MempoolAncestor).parents);
    return found;
  };
  const sumFee = (txids: Iterable<string>) =>
    [...txids].reduce((sum, txid) => sum + ((ancestors.get(txid) as MempoolAncestor).fee as number), 0);
  const sumSize = (txids: Iterable<string>) =>
    [...txids].reduce((sum, txid) => sum + (ancestors.get(txid) as MempoolAncestor).vsize, 0);
  const VERSION = 'the version';
  const version: Entry = {
    txid: VERSION,
    fee,
    size: vsize,
    ancestorTxids: new Set(ancestors.keys()),
    feesWithAncestors: fee + sumFee(ancestors.keys()),
    sizeWithAncestors: vsize + sumSize(ancestors.keys()),
  };
  const others: Entry[] = [
    ...[...ancestors.values()].map((ancestor) => {
      const ancestorTxids = allAncestorsOf(ancestor.txid);
      return {
        txid: ancestor.txid,
        fee: ancestor.fee as number,
        size: ancestor.vsize,
        ancestorTxids,
        feesWithAncestors: (ancestor.fee as number) + sumFee(ancestorTxids),
        sizeWithAncestors: ancestor.vsize + sumSize(ancestorTxids),
      };
    }),
  ];
  const entries = [version, ...others];
  const key = (entry: Entry): [number, number] =>
    entry.fee * entry.sizeWithAncestors > entry.feesWithAncestors * entry.size
      ? [entry.feesWithAncestors, entry.sizeWithAncestors]
      : [entry.fee, entry.size];
  // `CompareTxMemPoolEntryByAncestorFee`: the higher key first; on a tie the lower hash. The version's
  // hash is not available to the fee planner (known once the unsigned transaction is built): `versionFirst` decides
  // its ties.
  const sortsFirst = (a: Entry, b: Entry): boolean => {
    const [aFee, aSize] = key(a);
    const [bFee, bSize] = key(b);
    if (aFee * bSize !== aSize * bFee) {
      return aFee * bSize > aSize * bFee;
    }
    if (a.txid === VERSION || b.txid === VERSION) {
      return (a.txid === VERSION) === versionFirst;
    }
    return coreHashLess(a.txid, b.txid);
  };
  const inBlock = new Set<string>();
  const selected: Array<[number, number]> = [];
  for (;;) {
    let next: Entry | undefined;
    for (const entry of entries.filter((each) => !inBlock.has(each.txid))) {
      if (next === undefined || sortsFirst(entry, next)) {
        next = entry;
      }
    }
    const chosen = next as Entry;
    selected.push(key(chosen));
    if (chosen.txid === VERSION) {
      // The ancestors in the block before the version; the rest is taken with it.
      inBlock.forEach((txid) => takenBefore?.add(txid));
      return selected;
    }
    const added = [chosen.txid, ...[...chosen.ancestorTxids].filter((txid) => !inBlock.has(txid))];
    for (const txid of added) {
      inBlock.add(txid);
      const parent = ancestors.get(txid) as MempoolAncestor;
      for (const descendant of entries) {
        if (!inBlock.has(descendant.txid) && descendant.ancestorTxids.has(txid)) {
          descendant.feesWithAncestors -= parent.fee as number;
          descendant.sizeWithAncestors -= parent.vsize;
        }
      }
    }
  }
}

/**
 * `GetHash() <` of two transactions in Bitcoin Core v29.0: a `memcmp` of the bytes of each `uint256` in their internal
 * order, whose shown hex lists them last byte first (`GetHex`). Here each txid is read back into its internal bytes and
 * compared byte by byte. A fixture whose ancestors tie needs real txids: a name there has no order Core would give it.
 */
function coreHashLess(a: string, b: string): boolean {
  const internal = (txid: string): number[] => {
    if (!/^[0-9a-f]{64}$/.test(txid)) {
      throw new Error(`The ancestors ${a} and ${b} tie: the fixture needs real txids`);
    }
    return Array.from({ length: 32 }, (_, byte) => parseInt(txid.slice(62 - 2 * byte, 64 - 2 * byte), 16));
  };
  const [x, y] = [internal(a), internal(b)];
  const at = x.findIndex((byte, index) => byte !== y[index]);
  return at >= 0 && x[at] < y[at];
}

/**
 * The same ancestors under txids of 64 hex digits: every name becomes a random txid (`order` `random`), or txids that
 * Core sorts in the order of the map (`walk`, the order the walk found them in) or in the opposite order (`reverse`).
 * Their shown hex sorts the other way round than Core does, so an order by the shown hex is never Core's.
 */
function withTxids(
  named: ReadonlyMap<string, MempoolAncestor>,
  random: () => number,
  order: 'random' | 'walk' | 'reverse' = 'random',
): Map<string, MempoolAncestor> {
  const names = [...named.keys()];
  const byte = (value: number) => value.toString(16).padStart(2, '0');
  const txids = new Map(
    names.map((name, index) => {
      const middle = Array.from({ length: 30 }, () => byte(Math.floor(random() * 256))).join('');
      const rank = order === 'walk' ? index : order === 'reverse' ? names.length - 1 - index : -1;
      // Core compares the last byte of the shown hex first: the rank goes there, and its opposite to the first byte.
      const txid =
        rank < 0
          ? byte(Math.floor(random() * 256)) + middle + byte(Math.floor(random() * 256))
          : byte(255 - rank) + middle + byte(rank);
      return [name, txid];
    }),
  );
  const rename = (name: string) => txids.get(name) as string;
  return new Map(
    [...named.values()].map((ancestor): [string, MempoolAncestor] => [
      rename(ancestor.txid),
      { ...ancestor, txid: rename(ancestor.txid), parents: ancestor.parents.map(rename) },
    ]),
  );
}

/** The same map in another order (another order of the walk): a random permutation. */
function shuffled<T>(map: ReadonlyMap<string, T>, random: () => number): Map<string, T> {
  const entries = [...map];
  for (let index = entries.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1));
    [entries[index], entries[other]] = [entries[other], entries[index]];
  }
  return new Map(entries);
}

/** A small deterministic random generator (mulberry32), so a failure can be run again. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** The code and the details of a wallet error thrown by `run`. */
function walletError(run: () => unknown): Record<string, unknown> {
  try {
    run();
  } catch (error) {
    const { code, min } = (error as HttpException).getResponse() as Record<string, unknown>;
    return min === undefined ? { code } : { code, min };
  }
  throw new Error('Expected a wallet error');
}

describe('the outputs of a parent a child spends', () => {
  const output = (vout: number, value: number) => ({ vout, value });
  const outputs = [output(0, 1_000), output(1, 5_000), output(2, 3_000), output(3, 5_000)];

  it('spends every output while the copies of the parent fit the budget', () => {
    expect(childInputs(outputs, 100, 400)).toEqual(outputs);
  });

  it('spends the largest that fit, in output order, of equal values the earlier', () => {
    expect(childInputs(outputs, 100, 399)).toEqual([output(1, 5_000), output(2, 3_000), output(3, 5_000)]);
    expect(childInputs(outputs, 100, 200)).toEqual([output(1, 5_000), output(3, 5_000)]);
    expect(childInputs(outputs, 100, 100)).toEqual([output(1, 5_000)]);
  });

  it('spends at most MAX_INPUTS outputs, and refuses a parent larger than the budget', () => {
    const many = Array.from({ length: MAX_INPUTS + 1 }, (_, vout) => output(vout, 1_000 + vout));
    expect(childInputs(many, 1, MAX_PREVIOUS_TRANSACTIONS_BYTES)).toEqual(many.slice(1));
    expect(walletCode(() => childInputs(outputs, 101, 100))).toEqual({ status: 422, code: 'PsbtTooLarge' });
  });
});

describe('the plan of a child that pays for its parent', () => {
  const ancestors = (fee: number | null, vsize = 200) =>
    new Map<string, MempoolAncestor>([['p', { txid: 'p', fee, vsize, parents: [] }]]);
  const planChildPaysForParent = (
    input: Omit<Parameters<typeof planChild>[0], 'parentTxid'> & { parentTxid?: string },
  ) => planChild({ parentTxid: 'p', ...input });

  it('lets child and parent together pay the rate', () => {
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: ancestors(100) })).toEqual({
      vsize: 110,
      fee: 1_100 + 1_900,
      value: 27_000,
      totalInput: 30_000,
      packageFee: { fee: 1_900, ancestorCount: 1, ancestorVsize: 200 },
      currentFee: 100,
      currentFeeRate: 0.5,
      feeRate: 10,
    });
  });

  it('answers the rates a miner takes parent and child at, not the sums of their fees over their sizes', () => {
    // A pays much, its child, the parent P, little: a miner takes A alone and then P at 2; the sums over sizes would say
    // 26 now and 23 with the child.
    const p = (fee: number, parents: string[]): MempoolAncestor => ({ txid: 'p', fee, vsize: 100, parents });
    const outscored = new Map<string, MempoolAncestor>([
      ['a', { txid: 'a', fee: 5_000, vsize: 100, parents: [] }],
      ['p', p(200, ['a'])],
    ]);
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: outscored })).toMatchObject({
      fee: 1_900,
      packageFee: { fee: 800, ancestorCount: 2, ancestorVsize: 100 },
      currentFee: 5_200,
      currentFeeRate: 2,
      feeRate: 10,
    });
    expect(feeRateOf(5_200, 200)).toBe(26);
    expect(feeRateOf(5_200 + 1_900, 200 + 110)).toBe(23);
    // At 3 the parent does not pay the rate yet (the sum over sizes would refuse it); at 2 it does.
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 3, ancestors: outscored })).toMatchObject({
      fee: 330 + 100,
      currentFeeRate: 2,
      feeRate: 3,
    });
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 2.1, ancestors: outscored }).feeRate).toBe(2.1);
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 2, ancestors: outscored })),
    ).toEqual({ status: 422, code: 'ParentFeeSufficient' });
    // A parent that outscores its ancestor is taken together with it, so the child pays for both.
    const outscoring = new Map<string, MempoolAncestor>([
      ['g', { txid: 'g', fee: 0, vsize: 1_000, parents: [] }],
      ['p', p(3_000, ['g'])],
    ]);
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: outscoring })).toMatchObject({
      fee: 1_100 + 8_000,
      packageFee: { fee: 8_000, ancestorCount: 2, ancestorVsize: 1_100 },
      currentFeeRate: 2.8,
      feeRate: 10,
    });
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 2.8, ancestors: outscoring })),
    ).toEqual({ status: 422, code: 'ParentFeeSufficient' });
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 2.9, ancestors: outscoring }).feeRate).toBe(2.9);
  });

  it('carries 1 sat for the ancestors when they lack nothing but the parent scores below the rate', () => {
    // At 20.5 the ancestors lack nothing for the child, yet without the child a miner takes P at 20.
    const lifted = new Map<string, MempoolAncestor>([
      ['t0', { txid: 't0', fee: 3_500, vsize: 500, parents: [] }],
      ['t1', { txid: 't1', fee: 1_000, vsize: 200, parents: ['t0'] }],
      ['t2', { txid: 't2', fee: 20_000, vsize: 500, parents: ['t1'] }],
      ['t3', { txid: 't3', fee: 12_000, vsize: 400, parents: ['t1'] }],
      ['p', { txid: 'p', fee: 2_000, vsize: 100, parents: ['t0', 't1', 't2', 't3'] }],
    ]);
    expect(new AncestorPackage(lifted).deficit(110, 20.5).fee).toBe(0);
    // With a fee of 0 `ancestorVsize` is 0, although a miner takes the transaction together with all ancestors: it
    // names the ancestors a positive fee pays for. `ancestorCount` names all of them.
    expect(new AncestorPackage(lifted).deficit(141, 20.5)).toEqual({ fee: 0, ancestorCount: 5, ancestorVsize: 0 });
    expect(new AncestorPackage(lifted).leastFee(141, 20.5).ancestorVsize).toBe(1_700);
    expect(coreTakes(feeForVsize(141, 20.5), 141, lifted, 20.5, false)).toBe(true);
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 20.5, ancestors: lifted })).toMatchObject({
      fee: 2_255 + 1,
      packageFee: { fee: 1, ancestorCount: 5, ancestorVsize: 1_700 },
      currentFeeRate: 20,
      // Rounded down to a rate the child reaches (rounded up it would be 20.6, below).
      feeRate: 20.5,
    });
    expect([coreReachedRate(2_256, 110, lifted), coreRate(2_256, 110, lifted)]).toEqual([20.5, 20.6]);
    // At the edge, ancestors that pay exactly the rate together: 1 sat as well.
    const exactly = new Map(lifted);
    exactly.set('p', { ...(lifted.get('p') as MempoolAncestor), fee: 1_750 });
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 22.5, ancestors: exactly }).packageFee).toEqual({
      fee: 1,
      ancestorCount: 5,
      ancestorVsize: 1_700,
    });
    // The declared exception to the least fee: the child alone at ceil(rate × vsize) is already taken at the rate.
    expect([coreTakes(2_255, 110, lifted, 20.5, false), coreTakes(2_254, 110, lifted, 20.5, true)]).toEqual([
      true,
      false,
    ]);
  });

  it('names the ancestors a miner takes with the child at the 1 sat more it pays, not at its least fee', () => {
    // At its least fee (2,101 sat) a miner takes the child after `02` alone, with 10,506 vB; at the 2,102 sat the
    // prepared child pays it is taken before `02`, with all 12,258 vB.
    const id = (i: number) => i.toString(16).padStart(2, '0') + 'ab'.repeat(31);
    const ancestors = new Map<string, MempoolAncestor>([
      [id(0), { txid: id(0), fee: 49_781, vsize: 2_634, parents: [] }],
      [id(1), { txid: id(1), fee: 31_196, vsize: 1_608, parents: [id(0)] }],
      [id(2), { txid: id(2), fee: 33_464, vsize: 1_752, parents: [] }],
      [id(3), { txid: id(3), fee: 91_448, vsize: 4_763, parents: [id(0)] }],
      [id(4), { txid: id(4), fee: 28_369, vsize: 1_501, parents: [id(1), id(2), id(3)] }],
    ]);
    expect([coreTakenWith(2_101, 110, ancestors), coreTakenWith(2_102, 110, ancestors)]).toEqual([10_506, 12_258]);
    expect(planChild({ inputValues: [100_000], feeRate: 19.1, parentTxid: id(4), ancestors })).toEqual({
      vsize: 110,
      fee: 2_102,
      value: 97_898,
      totalInput: 100_000,
      packageFee: { fee: 1, ancestorCount: 5, ancestorVsize: 12_258 },
      currentFee: 234_258,
      currentFeeRate: 19,
      feeRate: 19.1,
    });
  });

  it('names in packageFee what a miner takes with the child at the fee it pays, for random parents', () => {
    const random = seeded(0x15a7);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    const txid = () => Array.from({ length: 64 }, () => '0123456789abcdef'[pick(0, 15)]).join('');
    const counts = { plans: 0, oneSat: 0, earlier: 0 };
    const mismatches: unknown[] = [];
    for (let round = 0; round < 3_000; round++) {
      const ancestors = new Map<string, MempoolAncestor>();
      const add = (fee: number, vsize: number, parents: string[]) => {
        const name = txid();
        ancestors.set(name, { txid: name, fee, vsize, parents });
        return name;
      };
      // Ancestors of the parent, then the parent, which spends every one that nothing else spends: all of them are its
      // ancestors. Three families: 1 to 4 with any fees (0 to 50 sat/vB, each spending each earlier one with a chance
      // of 4 in 10); 1 to 4 alternating low (0 to 30 sat/vB) and high (10 to 60 sat/vB) fees; and the shape of the
      // 1-sat case: a root 0.1 to 1 sat/vB below a rate and 2 or 3 children of it 0.1 to 1 sat/vB above the rate, each
      // sized to pay 40 to 90 % of what the root lacks but at least 60 vB (with that minimum one child alone can pay
      // more); with a chance of 7 in 10 an ancestor apart, which with a chance of 1 in 2 pays exactly the rate (its
      // score then ties a child that pays exactly the rate); asked at those of the 17 steps from 0.8 sat/vB below that
      // rate to 0.8 above it that are above the parent's package rate.
      const family = round % 3;
      const center = pick(10, 300);
      const names: string[] = [];
      if (family === 2) {
        const below = pick(1, 10);
        const rootSize = pick(500, 3_000);
        const root = add(Math.round((rootSize * (center - below)) / 10), rootSize, []);
        names.push(root);
        for (let index = 0; index < pick(2, 3); index++) {
          const above = pick(1, 10);
          const size = Math.max(60, Math.round((rootSize * below * pick(40, 90)) / 100 / above));
          names.push(add(Math.round((size * (center + above)) / 10), size, [root]));
        }
        if (random() < 0.7) {
          // Exactly the rate, or up to 1/55 sat/vB above it: a child of 110 vB then needs 1 to 3 sat above its own
          // fee to be taken before this ancestor (3 only at exactly 1/55 sat/vB above it).
          const size = pick(6, 300) * 10;
          names.push(add((size * center) / 10 + (random() < 0.5 ? 0 : pick(1, Math.floor(size / 55))), size, []));
        }
      } else {
        for (let index = 0; index < pick(1, 4); index++) {
          const size = pick(60, 5_000);
          const rate = family === 0 ? pick(0, 500) : index % 2 === 0 ? pick(0, 300) : pick(100, 600);
          names.push(
            add(
              Math.round((size * rate) / 10),
              size,
              names.filter(() => random() < 0.4),
            ),
          );
        }
      }
      const spent = new Set([...ancestors.values()].flatMap((ancestor) => ancestor.parents));
      const size = pick(60, 2_000);
      // The parent pays below the rate of the 1-sat shape, else any rate.
      const parentRate = family === 2 ? center - pick(1, 5) : pick(0, 300);
      const parentTxid = add(
        Math.round((size * parentRate) / 10),
        size,
        names.filter((name) => !spent.has(name)),
      );
      const parent = ancestors.get(parentTxid) as MempoolAncestor;
      const ofParent = new Map([...ancestors].filter(([name]) => name !== parentTxid));
      const current = Math.round(coreRate(parent.fee as number, parent.vsize, ofParent) * 10);
      // The 17 steps from 0.8 sat/vB below the rate of the 1-sat shape to 0.8 above it that are above the parent's
      // package rate, else 6 random steps 0.1 to 4 sat/vB above it.
      const steps =
        family === 2
          ? Array.from({ length: 17 }, (_, index) => center - 8 + index).filter((step) => step > current)
          : Array.from({ length: 6 }, () => current + pick(1, 40));
      for (const step of steps) {
        const rate = step / 10;
        let plan: ReturnType<typeof planChild>;
        try {
          plan = planChild({ inputValues: [1_000_000], feeRate: rate, parentTxid, ancestors });
        } catch (error) {
          mismatches.push({ round, rate, refused: errorCode(error as HttpException) });
          continue;
        }
        counts.plans++;
        // The least fee a miner takes the child at the rate for, a tie counted against it, found by halving.
        const own = feeForVsize(plan.vsize, rate);
        let [low, high] = [own, plan.fee];
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          [low, high] = coreTakes(middle, plan.vsize, ancestors, rate, false) ? [low, middle] : [middle + 1, high];
        }
        const ancestorFee = Math.max(low - own, 1);
        const expected = {
          fee: ancestorFee,
          ancestorCount: ancestors.size,
          ancestorVsize: coreTakenWith(own + ancestorFee, plan.vsize, ancestors),
        };
        if (!coreTakes(plan.fee, plan.vsize, ancestors, rate, false) || !isDeepStrictEqual(plan.packageFee, expected)) {
          mismatches.push({ round, rate, packageFee: plan.packageFee, expected, ancestors: [...ancestors.values()] });
        }
        if (low === own) {
          counts.oneSat++;
          // The 1 sat lets a miner take the child at an earlier point, with more ancestors than at its least fee.
          counts.earlier += expected.ancestorVsize > coreTakenWith(own, plan.vsize, ancestors) ? 1 : 0;
        }
      }
    }
    if (process.env.SPEED_UP_COUNTS) {
      console.log(JSON.stringify(counts));
    }
    expect(mismatches.slice(0, 1)).toEqual([]);
    // The generator keeps reaching the 1-sat case, and the case where its 1 sat reaches an earlier take-point.
    // At the seed (SPEED_UP_COUNTS=1 prints them): 22,613 plans, 852 in the 1-sat case, 258 of them taken at an
    // earlier take-point.
    expect([counts.plans >= 15_000, counts.oneSat >= 600, counts.earlier >= 200]).toEqual([true, true, true]);
  });

  // The fee counts a tie of scores against the child (Core breaks it by txid, which the fee planner does not have before
  // the unsigned transaction is built), and so does the
  // `feeRate` the answer shows: with the tie for it, it would show 22.5, a rate it does not reach when a miner takes
  // the tied set first (4,950 sat over 330 vB).
  it('answers the feeRate the child reaches with a tie counted against it', () => {
    const tied = new Map<string, MempoolAncestor>([
      ['t0', { txid: 't0', fee: 1_650, vsize: 550, parents: [] }],
      ['t1', { txid: 't1', fee: 18_150, vsize: 330, parents: ['t0'] }],
      ['t2', { txid: 't2', fee: 4_950, vsize: 110, parents: ['t0'] }],
      ['p', { txid: 'p', fee: 440, vsize: 220, parents: ['t0', 't1', 't2'] }],
    ]);
    const plan = planChildPaysForParent({ inputValues: [30_000], feeRate: 15, ancestors: tied });
    expect([plan.fee, plan.vsize, plan.feeRate]).toEqual([4_510, 110, 15]);
    expect(coreScore(plan.fee, plan.vsize, tied, false)).toEqual([4_950, 330]);
    expect(reachedFeeRateOf(...coreScore(plan.fee, plan.vsize, tied, true))).toBe(22.5);
    expect(coreReachedRate(plan.fee, plan.vsize, tied)).toBe(15);
  });

  // The ancestor limits come before every rate computed from the ancestors and before AncestryUnknown: what exceeds
  // them is refused whatever the rate and whatever else is unknown.
  it('refuses ancestors beyond the limits before any rate, also a walk the store cut off', () => {
    const chain = (from: number, unknownFee?: string) =>
      new Map<string, MempoolAncestor>([
        ['p', { txid: 'p', fee: 1_000, vsize: 100, parents: ['a29'] }],
        ...Array.from({ length: 30 - from }, (_, index): [string, MempoolAncestor] => {
          const i = from + index;
          const txid = `a${i}`;
          return [
            txid,
            {
              txid,
              fee: txid === unknownFee ? null : i < 5 ? 0 : 1_000,
              vsize: i < 5 ? 10_000 : 100,
              // The walk keeps only parents it found (bitcoin-send.store.ts, mempoolAncestors).
              parents: i > from ? [`a${i - 1}`] : [],
            },
          ];
        }),
      ]);
    // The stored walk stops beyond the limit (a5's parent cut off): every rate is refused for the limits.
    const walk = chain(5);
    expect(walk.size).toBe(26);
    for (const feeRate of [5, 10, 10.1]) {
      expect([
        feeRate,
        walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate, ancestors: walk })),
      ]).toEqual([feeRate, { status: 422, code: 'TooManyUnconfirmedAncestors' }]);
    }
    // A complete walk with which the child exceeds the count limit.
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 5, ancestors: chain(6) })),
    ).toEqual({
      status: 422,
      code: 'TooManyUnconfirmedAncestors',
    });
    // An unknown fee beyond the limits: the limits decide, not AncestryUnknown.
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 5, ancestors: chain(5, 'a20') })),
    ).toEqual({ status: 422, code: 'TooManyUnconfirmedAncestors' });
    // Within the limits the same unknown fee answers AncestryUnknown, and a known chain plans.
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 5, ancestors: chain(7, 'a20') })),
    ).toEqual({ status: 422, code: 'AncestryUnknown' });
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 10.1, ancestors: chain(7) }).feeRate).toBe(10.1);
    // The history row says what the route answers: the limits beyond them (also with an unknown fee), else the fee.
    expect([historyTooManyAncestors(chain(5, 'a20')), historyAncestryUnknown(chain(5, 'a20'))]).toEqual([true, false]);
    expect([historyTooManyAncestors(chain(7, 'a20')), historyAncestryUnknown(chain(7, 'a20'))]).toEqual([false, true]);
    expect([historyTooManyAncestors(chain(7)), historyAncestryUnknown(chain(7))]).toEqual([false, false]);
    // The size limit counts the transaction's own size.
    const heavy = (vsize: number) =>
      new Map<string, MempoolAncestor>([['p', { txid: 'p', fee: 0, vsize, parents: [] }]]);
    expect([
      exceedsAncestorLimits(heavy(MAX_ANCESTOR_VSIZE - 110), 110),
      exceedsAncestorLimits(heavy(MAX_ANCESTOR_VSIZE - 109), 110),
    ]).toEqual([false, true]);
  });

  // The history row checks the limits with the smallest child, as the route checks its child: a walk that fits a
  // smaller transaction but not the child says TooManyUnconfirmedAncestors, not AncestryUnknown.
  it('says TooManyUnconfirmedAncestors on the history row exactly where the route answers it for the smallest child', () => {
    const walk = (total: number, unknownFee?: string) =>
      new Map<string, MempoolAncestor>(
        Array.from({ length: MAX_ANCESTOR_COUNT - 1 }, (_, i): [string, MempoolAncestor] => {
          const txid = i === MAX_ANCESTOR_COUNT - 2 ? 'p' : `a${i}`;
          return [
            txid,
            {
              txid,
              fee: txid === unknownFee ? null : 1_000,
              vsize: i === 0 ? total - 100 * (MAX_ANCESTOR_COUNT - 2) : 100,
              parents: i > 0 ? [`a${i - 1}`] : [],
            },
          ];
        }),
      );
    const route = (total: number, feeRate: number, unknownFee?: string) => {
      try {
        planChildPaysForParent({ inputValues: [100_000], feeRate, ancestors: walk(total, unknownFee) });
        return 'planned';
      } catch (error) {
        return errorCode(error as HttpException);
      }
    };
    const edge = MAX_ANCESTOR_VSIZE - 110;
    // Beyond the edge: the route at every rate, and the row, whatever is unknown.
    for (const total of [100_950, edge + 1]) {
      for (const unknownFee of [undefined, 'a3']) {
        expect([total, unknownFee, [0.1, 0.5, 5, 50].map((rate) => route(total, rate, unknownFee))]).toEqual([
          total,
          unknownFee,
          [0.1, 0.5, 5, 50].map(() => 'TooManyUnconfirmedAncestors'),
        ]);
        expect([
          historyTooManyAncestors(walk(total, unknownFee)),
          historyAncestryUnknown(walk(total, unknownFee)),
        ]).toEqual([true, false]);
      }
    }
    // At the edge and one vB below the child fits: the route answers the rate, the row is possible or AncestryUnknown.
    for (const total of [edge, edge - 1]) {
      expect([total, [0.1, 0.5, 5, 50].map((rate) => route(total, rate))]).toEqual([
        total,
        ['ParentFeeSufficient', 'planned', 'OutputBelowCost', 'OutputBelowCost'],
      ]);
      expect([total, route(total, 0.5, 'a3')]).toEqual([total, 'AncestryUnknown']);
      expect([historyTooManyAncestors(walk(total)), historyAncestryUnknown(walk(total))]).toEqual([false, false]);
      expect([historyTooManyAncestors(walk(total, 'a3')), historyAncestryUnknown(walk(total, 'a3'))]).toEqual([
        false,
        true,
      ]);
    }
    // For random walks near the limits, the row says TooManyUnconfirmedAncestors exactly where the route answers it for
    // a child of one input at every rate.
    const random = seeded(0x110);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    for (let round = 0; round < 300; round++) {
      const total = edge + pick(-3, 3);
      const count = pick(MAX_ANCESTOR_COUNT - 3, MAX_ANCESTOR_COUNT);
      const ancestors = new Map<string, MempoolAncestor>(
        Array.from({ length: count }, (_, i): [string, MempoolAncestor] => {
          const txid = i === count - 1 ? 'p' : `a${i}`;
          return [
            txid,
            {
              txid,
              fee: pick(0, 3_000),
              vsize: i === 0 ? total - 100 * (count - 1) : 100,
              parents: i > 0 ? [`a${pick(0, i - 1)}`] : [],
            },
          ];
        }),
      );
      for (const feeRate of [0.1, 2, 20]) {
        const code = (() => {
          try {
            planChildPaysForParent({ inputValues: [100_000], feeRate, ancestors });
            return 'planned';
          } catch (error) {
            return errorCode(error as HttpException);
          }
        })();
        expect([round, feeRate, code === 'TooManyUnconfirmedAncestors']).toEqual([
          round,
          feeRate,
          historyTooManyAncestors(ancestors),
        ]);
      }
    }
  });

  it('answers ParentFeeSufficient for a rate not above the current fee rate as answered, rounded up', () => {
    // A parent without ancestors whose rate is rounded up to its current fee rate as answered.
    const alone = ancestors(300, 141);
    const refusalText = (feeRate: number) => {
      try {
        planChildPaysForParent({ inputValues: [30_000], feeRate, ancestors: alone });
      } catch (error) {
        const { code } = (error as HttpException).getResponse() as { code: string };
        return [code, WALLET_ERROR_CATALOG[code as keyof typeof WALLET_ERROR_CATALOG].userMessage];
      }
      return undefined;
    };
    const notHigher = [
      'ParentFeeSufficient',
      "This fee rate is not higher than the transaction's current fee rate. Please choose a higher fee rate.",
    ];
    // Both are refused with the text that speaks of the current fee rate shown, true for both.
    expect([refusalText(2.1), refusalText(2.2)]).toEqual([notHigher, notHigher]);
    expect(planChildPaysForParent({ inputValues: [30_000], feeRate: 2.3, ancestors: alone })).toMatchObject({
      currentFeeRate: 2.2,
      fee: 253 + 25,
      feeRate: 2.3,
    });
    // The child reaches 2.3, not 2.4 as its score rounded up would say.
    expect([coreReachedRate(278, 110, alone), coreRate(278, 110, alone)]).toEqual([2.3, 2.4]);
  });

  it('pays the least fee and names the ancestors taken with it when sets tie with the transaction', () => {
    const named = new Map<string, MempoolAncestor>([
      ['t0', { txid: 't0', fee: 0, vsize: 300, parents: [] }],
      ['t1', { txid: 't1', fee: 1_500, vsize: 100, parents: [] }],
      ['t2', { txid: 't2', fee: 5_000, vsize: 200, parents: ['t0', 't1'] }],
      ['t3', { txid: 't3', fee: 200, vsize: 100, parents: ['t1'] }],
      ['t4', { txid: 't4', fee: 9_000, vsize: 300, parents: ['t0', 't1'] }],
    ]);
    // t1 alone and t4 with t0 and t1 tie: their txids decide, either order here.
    for (const order of ['walk', 'reverse'] as const) {
      const tied = withTxids(named, seeded(0x7ed), order);
      expect([order, new AncestorPackage(tied).deficit(100, 9)]).toEqual([
        order,
        { fee: 601, ancestorCount: 5, ancestorVsize: 1_000 },
      ]);
      // One sat less only ties with a set: taken only when the miner breaks the tie for the transaction.
      expect([
        order,
        coreTakes(900 + 601, 100, tied, 9, false),
        coreTakes(900 + 600, 100, tied, 9, false),
        coreTakes(900 + 600, 100, tied, 9, true),
      ]).toEqual([order, true, false, true]);
    }
  });

  it('pays exactly the least fee at which a miner takes the child at the rate', () => {
    // A miner takes the child with all ancestors at 5,706 sat (a1's surplus above the rate pays part of the rest), and
    // not at 5,705.
    const upper = new Map<string, MempoolAncestor>([
      ['a0', { txid: 'a0', fee: 141, vsize: 250, parents: [] }],
      ['a1', { txid: 'a1', fee: 5_000, vsize: 400, parents: ['a0'] }],
      ['a2', { txid: 'a2', fee: 282, vsize: 250, parents: ['a0', 'a1'] }],
      ['a3', { txid: 'a3', fee: 2_000, vsize: 250, parents: ['a0'] }],
      ['p', { txid: 'p', fee: 1, vsize: 400, parents: ['a2', 'a3'] }],
    ]);
    const plan = planChildPaysForParent({ inputValues: [1_000_000], feeRate: 7.9, ancestors: upper });
    expect(plan).toMatchObject({ fee: 5_706, packageFee: { fee: 4_837, ancestorCount: 5, ancestorVsize: 1_550 } });
    expect([
      coreTakes(5_706, plan.vsize, upper, 7.9, false),
      coreTakes(5_706, plan.vsize, upper, 7.9, true),
      coreTakes(5_705, plan.vsize, upper, 7.9, true),
    ]).toEqual([true, true, false]);
    expect(coreReachedRate(plan.fee, plan.vsize, upper)).toBeGreaterThanOrEqual(7.9);
  });

  it('answers for every package the rates of the independent miner, which the device accepts', () => {
    const random = seeded(0xc4fc);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    let planned = 0;
    let sufficient = 0;
    let oneSatCases = 0;
    const differs = { below: 0, above: 0 };
    for (let round = 0; round < 20_000; round++) {
      const pool = new Map<string, MempoolAncestor>();
      for (let index = 0; index < pick(0, 5); index++) {
        const vsize = pick(1, 5) * 100;
        const parents = [...Array(index).keys()].filter(() => random() < 0.5).map((parent) => `t${parent}`);
        pool.set(`t${index}`, {
          txid: `t${index}`,
          fee: pick(0, 8) * vsize * (random() < 0.5 ? 1 : 5),
          vsize,
          parents,
        });
      }
      const parentVsize = pick(1, 5) * 100;
      const parent: MempoolAncestor = {
        txid: 'p',
        fee: pick(0, 8) * parentVsize * (random() < 0.5 ? 1 : 5),
        vsize: parentVsize,
        parents: [...pool.keys()].filter(() => random() < 0.6),
      };
      // Only the parent's ancestors, as they are read.
      const ofParent = new Map<string, MempoolAncestor>();
      const walk = (txids: readonly string[]) =>
        txids.forEach((txid) => {
          if (!ofParent.has(txid)) {
            ofParent.set(txid, pool.get(txid) as MempoolAncestor);
            walk((pool.get(txid) as MempoolAncestor).parents);
          }
        });
      walk(parent.parents);
      // As the route reads them: the parent first, then its ancestors as the walk found them; the txids random, or
      // sorted by Core in that order, or in the opposite order.
      const named = new Map([['p', parent], ...ofParent]);
      const all = withTxids(named, random, (['random', 'walk', 'reverse'] as const)[round % 3]);
      const parentTxid = [...all.keys()][0];
      ofParent.clear();
      [...all].slice(1).forEach(([txid, ancestor]) => ofParent.set(txid, ancestor));
      const planChildPaysForParent = (input: Omit<Parameters<typeof planChild>[0], 'parentTxid'>) =>
        planChild({ ...input, parentTxid });
      const rate = pick(1, 400) / 10;
      const current = coreRate(parent.fee as number, parent.vsize, ofParent);
      if (Math.round(rate * 10) <= Math.round(current * 10)) {
        expect([
          round,
          walletCode(() => planChildPaysForParent({ inputValues: [100_000], feeRate: rate, ancestors: all })),
        ]).toEqual([round, { status: 422, code: 'ParentFeeSufficient' }]);
        sufficient++;
        continue;
      }
      const plan = planChildPaysForParent({ inputValues: [100_000], feeRate: rate, ancestors: all });
      planned++;
      const steps = Math.round(rate * 10);
      const feeSteps = Math.round(plan.feeRate * 10);
      const { fee: ancestorFee, ancestorCount, ancestorVsize } = plan.packageFee;
      expect([
        round,
        plan.currentFeeRate === current,
        plan.feeRate === coreReachedRate(plan.fee, plan.vsize, all),
        plan.feeRate > plan.currentFeeRate,
        plan.feeRate >= rate,
        // The device (`verifyBitcoinChildPaysForParentPrepare`): a rate in 0.1 steps not below the requested one, a
        // package fee above 0 within its bounds, and a fee within `ceil(rate × vsize)` plus the package fee.
        Math.abs(plan.feeRate * 10 - feeSteps) < 1e-6 && feeSteps >= steps,
        ancestorFee > 0 && ancestorFee <= Math.ceil((steps * ancestorVsize) / 10),
        // `packageFeeOf`: whole numbers, at most 24 ancestors (`MAX_UNCONFIRMED_ANCESTORS` of the device) and
        // `MAX_ANCESTOR_VSIZE`.
        [ancestorFee, ancestorCount, ancestorVsize].every(Number.isSafeInteger) &&
          ancestorCount >= 1 &&
          ancestorCount <= 24 &&
          ancestorVsize >= 0 &&
          ancestorVsize <= MAX_ANCESTOR_VSIZE,
        plan.fee <= Math.ceil((steps * plan.vsize) / 10) + ancestorFee,
      ]).toEqual([round, true, true, true, true, true, true, true, true]);
      // Exactly the least fee: the miner with the rate as its minimum takes the child at the planned fee whichever way
      // it breaks a tie, and not one sat lower (taken at the rate only rises with the fee). The one exception, by name:
      // the 1-sat case, where the child alone at `ceil(rate × vsize)` is taken and the device needs 1 sat for the parent.
      const takes = (fee: number, versionFirst: boolean) => coreTakes(fee, plan.vsize, all, rate, versionFirst);
      const oneSat = ancestorFee === 1 && plan.fee === Math.ceil((steps * plan.vsize) / 10) + 1;
      expect([round, takes(plan.fee, false), takes(plan.fee, true), takes(plan.fee - 1, false) === oneSat]).toEqual([
        round,
        true,
        true,
        true,
      ]);
      if (oneSat) oneSatCases++;
      // Another order of the walk plans the same.
      expect([
        round,
        planChildPaysForParent({ inputValues: [100_000], feeRate: rate, ancestors: shuffled(all, random) }),
      ]).toEqual([round, plan]);
      const currentVsize = [...all.values()].reduce((sum, ancestor) => sum + ancestor.vsize, 0);
      const plain = feeRateOf(plan.fee + plan.currentFee, plan.vsize + currentVsize);
      if (plain < plan.feeRate) differs.below++;
      if (plain > plan.feeRate) differs.above++;
    }
    expect(planned).toBeGreaterThan(5_000);
    expect(sufficient).toBeGreaterThan(1_000);
    // The sum of fees over sizes is above the miner's rate in more than 1,000 of these packages and never below it:
    // every set a miner takes before the child pays at least its score, which is at least the child's, and the child's
    // own set pays at least the child's score, so their average does too.
    expect(differs.above).toBeGreaterThan(1_000);
    expect(differs.below).toBe(0);
    // The exception (the 1-sat case, as in the test above) occurs exactly once in these packages.
    expect(oneSatCases).toBe(1);
  });

  // The incoming route has no gap the outgoing one has: over the rates, a child is refused with ParentFeeSufficient up
  // to some rate, plans above it, and is refused with OutputBelowCost from some higher rate on (its fee only rises with
  // the rate), so every refusal names a side on which no rate helps.
  it('refuses a child for the rate only below the rates it plans at or above them', () => {
    const random = seeded(0x0bc);
    const pick = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
    const shapes = { all: 0, refusedBelow: 0, refusedAbove: 0 };
    for (let round = 0; round < 300; round++) {
      const parentVsize = pick(100, 600);
      const walk = new Map<string, MempoolAncestor>([
        ['g', { txid: 'g', fee: pick(0, 8) * 100, vsize: 100, parents: [] }],
        ['p', { txid: 'p', fee: pick(0, 3_000), vsize: parentVsize, parents: random() < 0.5 ? ['g'] : [] }],
      ]);
      if (walk.get('p')?.parents.length === 0) walk.delete('g');
      const inputValues = [pick(300, 12_000)];
      const codes = Array.from({ length: 300 }, (_, index) => {
        try {
          planChildPaysForParent({ inputValues, feeRate: (index + 1) / 10, ancestors: walk });
          return 'P';
        } catch (error) {
          const code = errorCode(error as HttpException);
          return code === 'ParentFeeSufficient' ? 'F' : code === 'OutputBelowCost' ? 'O' : code;
        }
      }).join('');
      expect([round, /^F*P*O*$/.test(codes)]).toEqual([round, true]);
      if (/F/.test(codes)) shapes.refusedBelow++;
      if (/O/.test(codes)) shapes.refusedAbove++;
      if (/F+P+O+/.test(codes)) shapes.all++;
    }
    expect(shapes.all).toBeGreaterThan(20);
  });

  it('answers ParentConfirmed for a walk without the parent, before anything else', () => {
    // The walk reads only transactions without a block: without the parent, it is in a block.
    const others = new Map<string, MempoolAncestor>([['g', { txid: 'g', fee: null, vsize: 300, parents: [] }]]);
    // Also before the ancestor limits.
    const beyondLimits = new Map<string, MempoolAncestor>(
      Array.from({ length: MAX_ANCESTOR_COUNT }, (_, i): [string, MempoolAncestor] => [
        `a${i}`,
        { txid: `a${i}`, fee: 0, vsize: 100, parents: i > 0 ? [`a${i - 1}`] : [] },
      ]),
    );
    expect(exceedsAncestorLimits(beyondLimits, 110)).toBe(true);
    for (const walk of [new Map<string, MempoolAncestor>(), others, beyondLimits]) {
      expect(walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: walk }))).toEqual(
        { status: 409, code: 'ParentConfirmed' },
      );
    }
  });

  it('refuses a parent or ancestor whose fee or chain is not stored, instead of paying for all of it', () => {
    // Counted as 0, the child would pay for the whole parent and show a current fee of 0; the parent may well pay the
    // rate itself (ParentFeeSufficient), which only its fee tells.
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: ancestors(null) })),
    ).toEqual({ status: 422, code: 'AncestryUnknown' });
    const withGrandparent = (fee: number | null, unknownParents = false) =>
      new Map<string, MempoolAncestor>([
        ['p', { txid: 'p', fee: 100, vsize: 200, parents: ['g'] }],
        ['g', { txid: 'g', fee, vsize: 300, parents: [], unknownParents }],
      ]);
    expect(
      walletCode(() =>
        planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: withGrandparent(null) }),
      ),
    ).toEqual({ status: 422, code: 'AncestryUnknown' });
    expect(
      walletCode(() =>
        planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: withGrandparent(50, true) }),
      ),
    ).toEqual({ status: 422, code: 'AncestryUnknown' });
    // Also for a rate a parent that pays much may already pay: AncestryUnknown comes before ParentFeeSufficient.
    const richParent = new Map<string, MempoolAncestor>([
      ['p', { txid: 'p', fee: 2_000, vsize: 200, parents: ['g'] }],
      ['g', { txid: 'g', fee: null, vsize: 300, parents: [] }],
    ]);
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 2, ancestors: richParent })),
    ).toEqual({ status: 422, code: 'AncestryUnknown' });
    // Known: child, parent and grandparent pay the rate together.
    expect(
      planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: withGrandparent(50) }),
    ).toMatchObject({ fee: 1_100 + 5_000 - 150, currentFee: 150 });
  });

  it('refuses a parent that pays the rate itself, and outputs below the cost', () => {
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [30_000], feeRate: 10, ancestors: ancestors(2_000) })),
    ).toEqual({ status: 422, code: 'ParentFeeSufficient' });
    // ParentFeeSufficient comes before OutputBelowCost.
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [300], feeRate: 10, ancestors: ancestors(2_000) })),
    ).toEqual({ status: 422, code: 'ParentFeeSufficient' });
    expect(
      walletCode(() => planChildPaysForParent({ inputValues: [3_000 + 293], feeRate: 10, ancestors: ancestors(100) })),
    ).toEqual({ status: 422, code: 'OutputBelowCost' });
    expect(planChildPaysForParent({ inputValues: [3_000 + 294], feeRate: 10, ancestors: ancestors(100) }).value).toBe(
      294,
    );
  });
});

describe('speedUp of the history rows', () => {
  const entry = (txid: string, direction: HistoryView['direction'], confirmed = false): HistoryView => ({
    txid,
    confirmed,
    height: confirmed ? 100 : null,
    time: null,
    confirmations: confirmed ? 1 : 0,
    netAmount: 1,
    fee: 1,
    direction,
  });
  const utxo = (txid: string, confirmed: boolean): UtxoView => ({
    txid,
    vout: 0,
    value: 1,
    address: RECEIVE,
    confirmed,
    height: null,
    confirmations: 0,
  });

  it('answers what the outgoing row answers, and what is known of other transactions', () => {
    const rows = historyWithSpeedUp(
      [
        entry('1', 'outgoing', true),
        entry('2', 'incoming', true),
        entry('3', 'outgoing'),
        entry('4', 'outgoing'),
        entry('5', 'outgoing'),
        entry('6', 'incoming'),
        entry('7', 'self'),
        entry('8', 'incoming'),
        entry('9', 'incoming', true),
        entry('10', 'outgoing', true),
        entry('11', 'self', true),
      ],
      [
        { txid: '3', speedUp: { possible: true }, replacementKind: null },
        { txid: '4', replacementKind: 'speedUp' },
        { txid: '9', speedUp: { possible: false, reason: 'PaymentAlreadyConfirmed' } },
        { txid: '10', speedUp: { possible: false, reason: 'SpeedUpNotPossible' }, replacementKind: 'cancel' },
      ],
      [utxo('6', false), utxo('7', false), utxo('8', true)],
    );
    expect(rows.map((row) => [row.txid, row.speedUp, row.replacementKind])).toEqual([
      // Confirmed and outgoing without an outgoing row: the one exception to the route (404 PaymentNotFound), as the
      // answer cannot tell an outgoing row older than the recent ones from a payment not sent through this service.
      ['1', { possible: false, reason: 'PaymentAlreadyConfirmed' }, null],
      ['2', { possible: false, reason: 'ParentConfirmed' }, null],
      ['3', { possible: true }, null],
      ['4', { possible: false, reason: 'SpeedUpNotPossible' }, 'speedUp'],
      ['5', { possible: false, reason: 'PaymentNotFound' }, null],
      ['6', { possible: true }, null],
      ['7', { possible: true }, null],
      // Its output is confirmed already: nothing unconfirmed of it is left to spend.
      ['8', { possible: false, reason: 'OutputAlreadySpent' }, null],
      // An incoming row the account also sent (a transfer between own wallets) answers what its outgoing row answers.
      ['9', { possible: false, reason: 'PaymentAlreadyConfirmed' }, null],
      // A confirmed replacement the account sent: its outgoing row (and the route) answer SpeedUpNotPossible first.
      ['10', { possible: false, reason: 'SpeedUpNotPossible' }, 'cancel'],
      // A confirmed transfer between own addresses not sent through this service: the incoming route's ParentConfirmed.
      ['11', { possible: false, reason: 'ParentConfirmed' }, null],
    ]);
    expect(rows[0]).toMatchObject({ netAmount: 1, fee: 1, direction: 'outgoing' });
  });

  it('needs one unspent unconfirmed output of the transaction, as the route does', () => {
    const second = { ...utxo('6', false), vout: 1 };
    const speedUpOf = (utxos: UtxoView[]) =>
      historyWithSpeedUp([entry('6', 'incoming')], [], utxos).map((row) => row.speedUp);
    expect(speedUpOf([utxo('6', false), second])).toEqual([{ possible: true }]);
    expect(speedUpOf([second])).toEqual([{ possible: true }]);
    expect(speedUpOf([])).toEqual([{ possible: false, reason: 'OutputAlreadySpent' }]);
    // An output of another transaction changes nothing.
    expect(speedUpOf([utxo('7', false)])).toEqual([{ possible: false, reason: 'OutputAlreadySpent' }]);
  });
});

describe('the fields of the feature on an outgoing row', () => {
  const row = (change: Partial<OutgoingRow> = {}): OutgoingRow => ({
    txid: TXID,
    prepareId: null,
    status: 'broadcast',
    attempts: 1,
    lastError: null,
    amount: '40000',
    fee: '282',
    destination: DESTINATION,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    broadcastAt: null,
    confirmedAt: null,
    blockHeight: null,
    ...change,
  });

  it('adds them only while the feature is on', () => {
    const off = outgoingView(row(), true, false);
    for (const field of ['speedUp', 'replacementKind', 'currentTxid', 'parentTxid']) {
      expect(off).not.toHaveProperty(field);
    }
    expect(outgoingView(row(), true)).not.toHaveProperty('speedUp');
    // Without the facts of the SQL a row is read as a payment without a speed-up whose transaction is not known.
    expect(outgoingView(row(), false, true)).toMatchObject({
      speedUp: { possible: false, reason: 'PaymentNotReplaceable' },
      replacementKind: null,
      currentTxid: TXID,
      parentTxid: null,
      cancellable: false,
    });
    expect(
      outgoingView(
        row({
          replacesTxid: 'b'.repeat(64),
          replacementKind: 'speedUp',
          currentTxid: 'c'.repeat(64),
          currentStatus: 'broadcast',
          cancelStatus: null,
          hasDescendant: false,
          parentTxid: 'd'.repeat(64),
        }),
        true,
        true,
      ),
    ).toMatchObject({
      speedUp: { possible: false, reason: 'SpeedUpNotPossible' },
      replacementKind: 'speedUp',
      currentTxid: 'c'.repeat(64),
      parentTxid: 'd'.repeat(64),
    });
  });
});

/** A service with every feature on but those named, and a broadcast payment of 40,000 sat. */
async function sent(
  options: { dto?: ReturnType<typeof prepareDto>; switches?: Parameters<typeof featuresWith>[0]; fund?: number } = {},
) {
  const features = featuresWith({ ...NO_CONFIRMATION, ...options.switches });
  const context = sendSetup({ features });
  context.store.fund(options.fund ?? 100_000, 'a');
  context.store.synced(CHANGE);
  const payment = await context.service.prepare(ACCOUNT, REGTEST, options.dto ?? prepareDto());
  await context.service.submit(ACCOUNT, REGTEST, { prepareId: payment.prepareId, transactionHex: signedHex(payment) });
  return { ...context, features, payment };
}

const submit = (
  service: ReturnType<typeof sendSetup>['service'],
  prepared: { prepareId: string; psbt: string; inputs: { address: string }[] },
) => service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) });

type Prepared = Parameters<typeof signedHex>[0] & {
  txid: string;
  prepareId: string;
  fee: number;
  outputs: { address: string; value: number; kind: string }[];
};

/**
 * The change of a payment (or a version of it) the node accepted, as the sync service stores it: an unconfirmed output
 * at CHANGE, its transaction stored and in the mempool. Answers its vout.
 */
function storeChange(store: ReturnType<typeof sendSetup>['store'], version: Prepared): number {
  const vout = version.outputs.findIndex((output) => output.kind === 'change');
  const raw = signedHex(version);
  store.outputs.push({
    txid: version.txid,
    vout,
    value: version.outputs[vout].value,
    address: CHANGE,
    blockHeight: null,
  });
  store.transactions.set(version.txid, raw);
  store.mempool.set(version.txid, { txid: version.txid, fee: version.fee, vsize: 141, parents: [] });
  return vout;
}

/** A payment of 10,000 sat prepared from CHANGE, unconfirmed outputs included (the payment's change, #169). */
const prepareOnChange = (service: ReturnType<typeof sendSetup>['service']) =>
  service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [CHANGE], amount: '10000', includeUnconfirmed: true }));

describe('a payment of the account on an output of a payment that is sped up', () => {
  it('speeds the payment up although a payment on its change was prepared and left, which is never queued then', async () => {
    const { service, store, payment } = await sent();
    storeChange(store, payment);
    const speed = (feeRateSatPerVb = 10) => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb });
    // A review that was left (a closed tab, another device): it has no time limit, so it must not block the speed-up.
    const onChange = await prepareOnChange(service);
    expect(onChange.inputs.map((input) => input.txid)).toEqual([payment.txid]);
    expect((await service.outgoing(ACCOUNT, REGTEST, null)).find((view) => view.txid === payment.txid)).toMatchObject({
      speedUp: { possible: true },
      cancellable: true,
    });
    const speedUp = await speed();
    await expect(service.check(ACCOUNT, REGTEST, onChange.prepareId)).resolves.toMatchObject({ txid: onChange.txid });
    await expect(submit(service, speedUp)).resolves.toMatchObject({
      body: { txid: speedUp.txid, status: 'broadcast' },
    });
    // The coin of the other one is gone with the payment: refused before and at its submit.
    for (const attempt of [
      () => service.check(ACCOUNT, REGTEST, onChange.prepareId),
      () => submit(service, onChange),
    ]) {
      expect(await details(attempt)).toMatchObject({ code: 'PrepareExpired', reason: 'inputsSpent' });
    }
    expect(store.rowOf(onChange.prepareId)).toBeUndefined();

    // The speed-up is out: the payment's change is gone with the payment and is no longer offered.
    expect(await walletCodeAsync(() => prepareOnChange(service))).toEqual({ status: 422, code: 'InsufficientFunds' });
    // The change of the live version is: a healthy payment on it is prepared and queued.
    storeChange(store, speedUp);
    const healthy = await prepareOnChange(service);
    expect(healthy.inputs.map((input) => input.txid)).toEqual([speedUp.txid]);
    await expect(submit(service, healthy)).resolves.toMatchObject({ body: { txid: healthy.txid } });
  });

  it('refuses a prepared speed-up once a payment on the change was sent, at its check and its submit', async () => {
    const { service, store, payment } = await sent();
    storeChange(store, payment);
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, await prepareOnChange(service));
    for (const attempt of [() => service.check(ACCOUNT, REGTEST, speedUp.prepareId), () => submit(service, speedUp)]) {
      expect(await walletCodeAsync(attempt)).toEqual({ status: 409, code: 'PaymentSpentOnward' });
    }
    expect(store.rowOf(speedUp.prepareId)).toBeUndefined();
  });

  it('never queues a payment prepared on the change once a cancellation of the payment is out', async () => {
    const { service, store, payment } = await sent();
    storeChange(store, payment);
    const onChange = await prepareOnChange(service);
    // A cancellation is not refused for a prepared payment on the change (only a speed-up is) ...
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    await submit(service, cancel);
    // ... but that payment is never queued: its input is gone with the payment.
    expect(await walletCodeAsync(() => submit(service, onChange))).toEqual({ status: 410, code: 'PrepareExpired' });
    expect(store.rowOf(onChange.prepareId)).toBeUndefined();
  });

  it('guards every submit and prepare while the switches are off, and never refuses a healthy input', async () => {
    const features = featuresWith({ ...NO_CONFIRMATION, bitcoinCancel: false, bitcoinSpeedUp: false });
    const context = sendSetup({ features });
    const { service, store } = context;
    store.fund(100_000, 'a');
    store.synced(CHANGE);
    const payment = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await submit(service, payment);
    storeChange(store, payment);
    const paymentRow = store.rowOf(payment.prepareId)!;
    // A newer version of the payment, sent while a switch was on (a queued one is the account's unresolved payment,
    // which refuses prepare and submit first; the database test covers it).
    const newer = { ...paymentRow, txid: 'e'.repeat(64), prepareId: null, replacesTxid: payment.txid };
    /** Prepares a payment on the change, then lets `change` happen, then submits it. */
    const attempt = async (change: () => void) => {
      store.outbox.delete('newer');
      const onChange = await prepareOnChange(service);
      change();
      const outcome = await submit(service, onChange).then(
        (result) => ({ queued: result.body.txid === onChange.txid, refused: null }),
        async (error: unknown) => ({ queued: false, refused: await walletCodeAsync(() => Promise.reject(error)) }),
      );
      // A queued payment is followed by the broadcaster; it is not part of the next round. Its prepared payment goes
      // with its row: one marked submitted without a row reads as sent, and the next round prepares the same transaction.
      for (const [id, row] of store.outbox) {
        if (row.inputs.some((input) => input.txid === payment.txid)) {
          store.outbox.delete(id);
          store.prepared.delete(onChange.prepareId);
        }
      }
      return outcome;
    };
    const expired = { queued: false, refused: { status: 410, code: 'PrepareExpired' } };
    const queued = { queued: true, refused: null };
    for (const [kind, status, outcome] of [
      ['speedUp', 'broadcast', expired],
      ['cancel', 'broadcast', expired],
      ['speedUp', 'confirmed', expired],
      // A version the node refused or never sent leaves the payment live: its change stays spendable.
      ['speedUp', 'rejected', queued],
      ['cancel', 'failed', queued],
    ] as const) {
      const version = { ...newer, replacementKind: kind === 'cancel' ? null : kind, status };
      expect([kind, status, await attempt(() => store.outbox.set('newer', version))]).toEqual([kind, status, outcome]);
      // While it is there, a new prepare no longer offers the change.
      store.outbox.set('newer', version);
      expect(await walletCodeAsync(() => prepareOnChange(service)).catch(() => 'prepared')).toEqual(
        outcome === expired ? { status: 422, code: 'InsufficientFunds' } : 'prepared',
      );
    }
    // The payment itself replaced: its change is gone.
    expect(await attempt(() => (paymentRow.status = 'replaced'))).toEqual(expired);
    // In a block, its change stays spendable whatever another row says.
    paymentRow.status = 'confirmed';
    expect(
      await attempt(() => store.outbox.set('newer', { ...newer, replacementKind: 'speedUp', status: 'broadcast' })),
    ).toEqual(queued);
  });
});

describe('prepareSpeedUp', () => {
  // A remainder below the dust limit goes to the fee: the rate to show is that of the whole fee.
  it('shows the package rate of the whole fee when the remainder below the dust limit goes to it', async () => {
    const { service, payment } = await sent({ fund: 41_551 });
    expect(payment).toMatchObject({ amount: 40_000, fee: 282 });
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    expect(speedUp).toMatchObject({
      fee: 1_551,
      vsize: 141,
      change: 0,
      changeAddedToFee: 141,
      feeRate: 11,
      packageFeeRate: 11,
    });
  });

  it('shows the package rate rounded down and the own rate rounded up when whole sats exceed the rate', async () => {
    // 10.3 × 141 vB is 1,452.3 sat: the fee is 1,453, the rate a miner takes it at is shown as 10.3 (rounded down, a
    // rate it reaches), its own rate as 10.4 (rounded up, as every rate the service shows).
    const { service, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10.3 });
    expect(speedUp).toMatchObject({ fee: 1_453, vsize: 141, feeRate: 10.4, packageFeeRate: 10.3 });
  });

  it('replaces the payment with the same payment at the higher fee, from its change', async () => {
    const { service, store, payment } = await sent();
    const signed = signedHex(payment);
    const currentVsize = parseRawTransaction(Buffer.from(signed, 'hex'));
    expect(currentVsize.inputs).toHaveLength(1);
    const locksBefore = store.preparedLocks.length;
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    expect(speedUp).toMatchObject({
      blockchain: REGTEST,
      kind: 'speedUp',
      replacesTxid: payment.txid,
      currentTxid: payment.txid,
      destination: DESTINATION,
      amount: 40_000,
      currentFee: 282,
      fee: 1_410,
      feeRate: 10,
      additionalFee: 1_128,
      change: 100_000 - 40_000 - 1_410,
      remaining: 100_000 - 40_000 - 1_410,
      changeAddress: CHANGE,
      changeAddedToFee: 0,
      vsize: 141,
      totalInput: 100_000,
      addedInputs: 0,
      inputs: payment.inputs,
      originalTransactionHex: signed,
      // A first speed-up: the payment is the only version, equal to `originalTransactionHex`.
      versionTransactionsHex: [signed],
    });
    expect(store.versionReads).toEqual([[payment.txid, MAX_PAYMENT_VERSIONS]]);
    expect(speedUp.currentFeeRate).toBeGreaterThanOrEqual(2);
    // Without unconfirmed ancestors the replacement's package rate is its own rate.
    expect(speedUp.packageFeeRate).toBe(speedUp.feeRate);
    expect(speedUp.feeRateLimits).toEqual({ min: 0.1, max: 1_000 });
    expect(speedUp).not.toHaveProperty('packageFee');
    expect(speedUp).not.toHaveProperty('fiat');
    // The outputs keep the order of the payment.
    expect(speedUp.outputs.map((output) => output.kind)).toEqual(payment.outputs.map((output) => output.kind));
    expect(speedUp.outputs.find((output) => output.kind === 'destination')).toEqual({
      address: DESTINATION,
      value: 40_000,
      kind: 'destination',
    });
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(speedUp.psbt, 'base64')));
    expect(psbt.getInput(0).sequence).toBe(RBF_SEQUENCE);
    expect(store.prepared.get(speedUp.prepareId)).toMatchObject({
      replacesTxid: payment.txid,
      replacementKind: 'speedUp',
      fee: '1410',
    });
    // Under the locks of prepare, with the payment's prepared row locked.
    expect(store.locks).toContainEqual([REGTEST, ACCOUNT]);
    expect(store.preparedLocks.slice(locksBefore)).toEqual([payment.prepareId]);

    // The submit locks its own prepared row and then the payment's, in one transaction under the spend lock.
    const locksBeforeSubmit = store.preparedLocks.length;
    await expect(submit(service, speedUp)).resolves.toMatchObject({ body: { txid: speedUp.txid } });
    expect(store.preparedLocks.slice(locksBeforeSubmit)).toEqual([speedUp.prepareId, payment.prepareId]);
    const views = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(views.find((view) => view.txid === payment.txid)).toMatchObject({
      currentTxid: speedUp.txid,
      replacementKind: null,
      speedUp: { possible: true },
      cancellable: true,
    });
    expect(views.find((view) => view.txid === speedUp.txid)).toMatchObject({
      replacesTxid: payment.txid,
      replacementKind: 'speedUp',
      speedUp: { possible: false, reason: 'SpeedUpNotPossible' },
      destination: DESTINATION,
      amount: 40_000,
      fee: 1_410,
    });
  });

  it('does not prepare the speed-up again whose transaction is out already, and prepares one at another rate', async () => {
    const { service, store, payment } = await sent();
    const speed = (feeRateSatPerVb = 10) => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb });
    const first = await speed();
    // Signed and sent outside of this service.
    store.seen.add(first.txid);
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'PaymentUnresolved' });
    expect(store.prepared.size).toBe(2);
    await expect(speed(12)).resolves.toMatchObject({ replacesTxid: payment.txid });
  });

  it('speeds up twice in a row, each time against the live version', async () => {
    const { service, payment } = await sent();
    const first = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, first);
    // Not above the rate of the first speed-up.
    const refused = await details(() =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 }),
    );
    expect(refused).toMatchObject({ code: 'FeeRateTooLow' });
    expect(refused.min).toBeGreaterThan(10);
    const second = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 12 });
    expect(second).toMatchObject({
      replacesTxid: payment.txid,
      currentTxid: first.txid,
      currentFee: 1_410,
      originalTransactionHex: signedHex(first),
      fee: 1_692,
      additionalFee: 282,
      inputs: payment.inputs,
    });
    await expect(submit(service, second)).resolves.toMatchObject({ body: { txid: second.txid } });
    // A speed-up of a speed-up is refused: speed up its payment.
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, first.txid, { feeRateSatPerVb: 20 })),
    ).toEqual({ status: 409, code: 'SpeedUpNotPossible' });
  });

  it('answers every version of the payment in order, from the payment to the one it replaces', async () => {
    const { service, store, payment } = await sent();
    const speed = (feeRateSatPerVb: number) =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb });
    const first = await speed(10);
    expect(first.versionTransactionsHex).toEqual([signedHex(payment)]);
    await submit(service, first);
    const second = await speed(12);
    expect(second).toMatchObject({
      currentTxid: first.txid,
      versionTransactionsHex: [signedHex(payment), signedHex(first)],
      originalTransactionHex: signedHex(first),
    });
    await submit(service, second);
    // A speed-up the node refused and a cancellation are no versions the chain went through.
    const secondRow = store.rowOf(second.prepareId)!;
    store.outbox.set('refused', { ...secondRow, txid: 'e'.repeat(64), prepareId: null, status: 'rejected' });
    store.outbox.set('cancel', {
      ...secondRow,
      txid: 'c'.repeat(64),
      prepareId: null,
      replacementKind: null,
      status: 'failed',
    });
    const third = await speed(14);
    expect(third.currentTxid).toBe(second.txid);
    expect(third.versionTransactionsHex).toEqual([signedHex(payment), signedHex(first), signedHex(second)]);
    expect(third.versionTransactionsHex[third.versionTransactionsHex.length - 1]).toBe(third.originalTransactionHex);
    // The chain's txids are the versions' txids, in order.
    const txidOf = (hex: string) => txidFromSerialization(parseRawTransaction(Buffer.from(hex, 'hex')).withoutWitness);
    expect(third.versionTransactionsHex.map(txidOf)).toEqual([payment.txid, first.txid, second.txid]);
    // Another account's rows are no versions of this payment.
    expect(store.versionReads.every(([txid]) => txid === payment.txid)).toBe(true);
  });

  it('says SpeedUpNotPossible on the outgoing row once the payment has more versions than the limit', async () => {
    const { service, store, payment, features } = await sent();
    const view = async () =>
      (await service.outgoing(ACCOUNT, REGTEST, null)).find((row) => row.txid === payment.txid)?.speedUp;
    const paymentRow = store.rowOf(payment.prepareId)!;
    /** `count` earlier speed-ups of the payment (versions, `replaced`), each with its own txid. */
    const versions = (count: number, from = 0) => {
      for (let index = from; index < from + count; index++) {
        const txid = index.toString(16).padStart(64, 'e');
        store.outbox.set(`v${index}`, {
          ...paymentRow,
          txid,
          prepareId: null,
          replacesTxid: payment.txid,
          replacementKind: 'speedUp',
          status: 'replaced',
        });
      }
    };
    // The payment and MAX_PAYMENT_VERSIONS - 1 speed-ups: the route may still build on them.
    versions(MAX_PAYMENT_VERSIONS - 1);
    expect(await view()).toEqual({ possible: true });
    // A txid stored twice is one version, as for the route.
    store.outbox.set('again', { ...store.outbox.get('v0')! });
    expect(await view()).toEqual({ possible: true });
    // One more: the route refuses the next speed-up, and so does the row.
    versions(1, MAX_PAYMENT_VERSIONS - 1);
    expect(await view()).toEqual({ possible: false, reason: 'SpeedUpNotPossible' });
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 })),
    ).toEqual({ status: 409, code: 'SpeedUpNotPossible' });
    // A refusal the route answers first is the row's reason as well.
    paymentRow.status = 'queued';
    expect(await view()).toEqual({ possible: false, reason: 'PaymentNotBroadcast' });
    paymentRow.status = 'broadcast';
    // A pending cancellation of the broadcast payment comes before the version limit, on the route and on the row.
    store.outbox.set('cancel', {
      ...paymentRow,
      txid: 'c'.repeat(64),
      prepareId: null,
      replacesTxid: payment.txid,
      replacementKind: 'cancel',
      status: 'queued',
    });
    expect(await view()).toEqual({ possible: false, reason: 'CancelPending' });
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 })),
    ).toEqual({ status: 409, code: 'CancelPending' });
    store.outbox.delete('cancel');
    // Only while the switch is on.
    jest.spyOn(features, 'isEnabled').mockImplementation(speedUpOff);
    expect(await view()).toBeUndefined();
  });

  it('refuses a speed-up whose versions are no readable chain', async () => {
    const { service, store, payment } = await sent();
    const speed = () => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 30 });
    const first = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, first);
    const firstRow = store.rowOf(first.prepareId)!;
    const firstHex = firstRow.rawHex;
    // A stored version whose transaction is not the one of its txid: no answer with a gap, and nothing prepared.
    firstRow.rawHex = signedHex(payment);
    const before = store.prepared.size;
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'SpeedUpNotPossible' });
    expect(store.prepared.size).toBe(before);
    firstRow.rawHex = firstHex;
    await expect(speed()).resolves.toMatchObject({ versionTransactionsHex: [signedHex(payment), firstHex] });
  });

  /**
   * What the device proves of a cancellation (SEC-276, DFXswiss/packages#348): the signed transaction it replaces
   * hashes to `replacesTxid`, spends exactly the PSBT's inputs, and its fee (proven input amounts minus its outputs) is
   * `originalFee`. Answers the proven fee.
   */
  function provenFee(cancel: { psbt: string; replacesTxid: string; originalTransaction: string }): number {
    const raw = Buffer.from(cancel.originalTransaction, 'hex');
    const replaced = parseRawTransaction(raw);
    // The txid of the stripped serialization is `replacesTxid`, and the transaction carries its witnesses (signed).
    expect(txidFromSerialization(replaced.withoutWitness)).toBe(cancel.replacesTxid);
    expect(replaced.withoutWitness.length).toBeLessThan(raw.length);
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(cancel.psbt, 'base64')));
    const amounts = new Map<string, bigint>();
    for (let index = 0; index < psbt.inputsLength; index++) {
      const input = psbt.getInput(index);
      const previous = input.nonWitnessUtxo as { outputs: { amount: bigint }[] };
      amounts.set(
        `${Buffer.from(input.txid as Uint8Array).toString('hex')}:${input.index}`,
        previous.outputs[input.index as number].amount,
      );
    }
    expect(replaced.inputs.map((input) => `${input.txid}:${input.vout}`).sort()).toEqual([...amounts.keys()].sort());
    const inputs = [...amounts.values()].reduce((sum, amount) => sum + amount, 0n);
    return Number(inputs - replaced.outputs.reduce((sum, output) => sum + output.value, 0n));
  }

  it('cancels the live version after one and after two speed-ups, and refuses an out-of-date txid', async () => {
    const { service, store, payment } = await sent({ fund: 60_000 });
    const first = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, first);
    // After one speed-up: the request names the live version, the answer proves it.
    const afterOne = await service.prepareCancel(ACCOUNT, REGTEST, first.txid);
    expect(afterOne).toMatchObject({
      replacesTxid: first.txid,
      originalTransaction: signedHex(first),
      inputs: first.inputs,
      originalFee: first.fee,
    });
    expect(provenFee(afterOne)).toBe(afterOne.originalFee);
    // The payment's own txid is out of date: refused with the live version, never answered for another txid.
    expect(await details(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toMatchObject({
      code: 'PaymentSpedUp',
      replacedBy: first.txid,
    });
    const second = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 14 });
    await submit(service, second);
    const afterTwo = await service.prepareCancel(ACCOUNT, REGTEST, second.txid);
    expect(afterTwo).toMatchObject({
      replacesTxid: second.txid,
      originalTransaction: signedHex(second),
      inputs: second.inputs,
      originalFee: second.fee,
    });
    expect(provenFee(afterTwo)).toBe(afterTwo.originalFee);
    for (const outOfDate of [payment.txid, first.txid]) {
      expect(await details(() => service.prepareCancel(ACCOUNT, REGTEST, outOfDate))).toMatchObject({
        code: 'PaymentSpedUp',
        replacedBy: second.txid,
      });
    }
    // Recorded against the payment as before: the prepared row replaces the payment, its submit is queued, and the
    // payment's row shows the pending cancellation.
    expect(store.prepared.get(afterTwo.prepareId)).toMatchObject({ replacesTxid: payment.txid });
    await expect(submit(service, afterTwo)).resolves.toMatchObject({ body: { txid: afterTwo.txid } });
    expect((await service.outgoing(ACCOUNT, REGTEST, null)).find((view) => view.txid === payment.txid)).toMatchObject({
      currentTxid: second.txid,
      cancellation: { txid: afterTwo.txid, state: 'pending' },
    });
    // The first prepared cancellation was superseded by the second speed-up.
    expect(await walletCodeAsync(() => submit(service, afterOne))).toEqual({ status: 410, code: 'PrepareExpired' });
  });

  it('answers 404 for a speed-up whose payment row is gone', async () => {
    const { service, store, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, speedUp);
    store.rowOf(payment.prepareId)!.walletAccountId = OTHER_ACCOUNT;
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, speedUp.txid))).toEqual({
      status: 404,
      code: 'PaymentNotFound',
    });
  });

  it('can be cancelled after a speed-up, and is not sped up after a cancellation', async () => {
    const { service, store, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, speedUp);
    // The cancellation spends the inputs of the live version and is priced against its fee.
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, speedUp.txid);
    expect(cancel).toMatchObject({ replacesTxid: speedUp.txid, inputs: speedUp.inputs, originalFee: 1_410 });
    expect(cancel.originalTransaction).toBe(signedHex(speedUp));
    expect(cancel.fee).toBeGreaterThan(1_410);
    await submit(service, cancel);
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 20 })),
    ).toEqual({ status: 409, code: 'CancelPending' });
    expect((await service.outgoing(ACCOUNT, REGTEST, null)).find((view) => view.txid === payment.txid)).toMatchObject({
      speedUp: { possible: false, reason: 'CancelPending' },
      cancellation: { txid: cancel.txid, state: 'pending' },
    });
    // The cancellation is in a block.
    store.rowOf(cancel.prepareId)!.status = 'confirmed';
    store.rowOf(payment.prepareId)!.status = 'replaced';
    store.rowOf(speedUp.prepareId)!.status = 'replaced';
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 20 })),
    ).toEqual({ status: 409, code: 'PaymentCancelled' });
    expect(await walletCodeAsync(() => submit(service, speedUp))).toEqual({ status: 409, code: 'PaymentCancelled' });
  });

  it('tells a repeat submit of the payment that its speed-up reached a block', async () => {
    const { service, store, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, speedUp);
    store.rowOf(speedUp.prepareId)!.status = 'confirmed';
    store.rowOf(payment.prepareId)!.status = 'replaced';
    expect(await details(() => submit(service, payment))).toMatchObject({
      code: 'PaymentSpedUp',
      replacedBy: speedUp.txid,
    });
    // The payment reached its destination: neither a speed-up nor a cancellation any more.
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 20 })),
    ).toEqual({ status: 409, code: 'PaymentAlreadyConfirmed' });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'PaymentConfirmed',
    });
    expect((await service.outgoing(ACCOUNT, REGTEST, null)).find((view) => view.txid === payment.txid)).toMatchObject({
      status: 'replaced',
      currentTxid: speedUp.txid,
      speedUp: { possible: false },
    });
  });

  it('adds further confirmed coins of the given addresses when the change does not cover the fee', async () => {
    const { service, store, payment } = await sent({ fund: 41_000 });
    expect(payment.change).toBe(718);
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 15 })),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
    // An unconfirmed coin is never added (BIP 125 rule 2), a confirmed one is.
    store.fund(20_000, 'c', RECEIVE, false);
    expect(
      await walletCodeAsync(() =>
        service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 15, addresses: [RECEIVE] }),
      ),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
    const coin = store.fund(10_000, 'b');
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, {
      feeRateSatPerVb: 15,
      addresses: [RECEIVE, CHANGE],
    });
    expect(speedUp).toMatchObject({ addedInputs: 1, amount: 40_000, fee: 3_135, totalInput: 51_000 });
    expect(speedUp.inputs).toEqual([...payment.inputs, { txid: coin.txid, vout: 0, value: 10_000, address: RECEIVE }]);
    expect(speedUp.change).toBe(51_000 - 40_000 - 3_135);
    // The payment has its own coin; that the added one is unspent only a synced address proves.
    store.watched.set(RECEIVE, 'pending');
    expect(await walletCodeAsync(() => submit(service, speedUp))).toEqual({ status: 409, code: 'AccountSyncPending' });
    store.synced(RECEIVE);
    await expect(submit(service, speedUp)).resolves.toMatchObject({ body: { txid: speedUp.txid } });
  });

  it('never adds a coin the payment has already while the node refuses the payment for its fee', async () => {
    const { service, store, payment } = await sent({ fund: 41_000 });
    store.rowOf(payment.prepareId)!.lastError = 'mempool min fee not met, 282 < 1410';
    const speed = () =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 15, addresses: [RECEIVE, CHANGE] });
    // Its own coin is free for a new payment, and no further coin of a speed-up.
    expect(await walletCodeAsync(speed)).toEqual({ status: 422, code: 'InsufficientFunds' });
    const coin = store.fund(10_000, 'b');
    expect((await speed()).inputs.map((input) => input.txid)).toEqual([payment.inputs[0].txid, coin.txid]);
  });

  it('speeds a payment up past a cancellation the node refuses only for its fee, and cancels that one again', async () => {
    const { service, store, payment } = await sent();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    await submit(service, cancel);
    const speed = (feeRateSatPerVb: number) =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb });
    const pending = { status: 409, code: 'CancelPending' };
    expect(await walletCodeAsync(() => speed(10))).toEqual(pending);
    const row = store.rowOf(cancel.prepareId)!;
    const stuckFor = 'min relay fee not met, 330 < 1100';
    row.lastError = stuckFor;
    const viewOf = async () =>
      (await service.outgoing(ACCOUNT, REGTEST, null)).find((view) => view.txid === payment.txid);
    expect(await viewOf()).toMatchObject({ speedUp: { possible: true }, cancellation: { state: 'pending' } });
    // The cancellation pays 3 sat/vB: a speed-up has to pay more than that, not only more than the payment.
    expect(await details(() => speed(2.5))).toMatchObject({ code: 'FeeRateTooLow', min: 3.1 });
    const speedUp = await speed(10);
    expect(speedUp).toMatchObject({ fee: 1_410, amount: 40_000, inputs: payment.inputs });
    // The node took the cancellation back meanwhile: the speed-up is not queued beside it.
    row.lastError = null;
    for (const attempt of [() => service.check(ACCOUNT, REGTEST, speedUp.prepareId), () => submit(service, speedUp)]) {
      expect(await walletCodeAsync(attempt)).toEqual(pending);
    }
    row.lastError = stuckFor;
    await expect(submit(service, speedUp)).resolves.toMatchObject({
      body: { txid: speedUp.txid, status: 'broadcast' },
    });
    // The speed-up is the live version: the older cancellation no longer counts, whatever the node says of it.
    row.lastError = null;
    expect(await viewOf()).toMatchObject({
      currentTxid: speedUp.txid,
      speedUp: { possible: true },
      cancellable: true,
      cancellation: { txid: cancel.txid, state: 'failed' },
    });
    const again = await service.prepareCancel(ACCOUNT, REGTEST, speedUp.txid);
    expect(again).toMatchObject({ fee: 1_421, replacesTxid: speedUp.txid });
    await submit(service, again);
    expect(await viewOf()).toMatchObject({
      cancellable: false,
      speedUp: { possible: false, reason: 'CancelPending' },
      cancellation: { txid: again.txid, state: 'pending' },
    });
  });

  it('lets the newest version decide whether the coins of a payment are free', async () => {
    const { service, store, payment } = await sent();
    const refused = 'min relay fee not met, 282 < 1410';
    const again = () => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', feeRateSatPerVb: 20 }));
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, speedUp);
    // The node has the speed-up: what it said of the payment before does not free the coins the two share.
    store.rowOf(payment.prepareId)!.lastError = refused;
    expect(await walletCodeAsync(again)).toEqual({ status: 422, code: 'InsufficientFunds' });
    // It refuses the speed-up, and never gets the payment again: both free them.
    Object.assign(store.rowOf(payment.prepareId)!, { lastError: null });
    store.rowOf(speedUp.prepareId)!.lastError = refused;
    const next = await again();
    expect(next.inputs).toEqual(payment.inputs);
    await expect(submit(service, next)).resolves.toMatchObject({ body: { txid: next.txid, status: 'broadcast' } });
  });

  it('keeps a coin only the speed-up spends reserved: the payment is sent again once the speed-up ended', async () => {
    const { service, store, payment } = await sent({ fund: 41_000 });
    const added = store.fund(60_000, 'b');
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, {
      feeRateSatPerVb: 15,
      addresses: [RECEIVE, CHANGE],
    });
    expect(speedUp.inputs.map((input) => input.txid)).toEqual([payment.inputs[0].txid, added.txid]);
    await submit(service, speedUp);
    const row = store.rowOf(speedUp.prepareId)!;
    const pay = (amount: string) => service.prepare(ACCOUNT, REGTEST, prepareDto({ amount, feeRateSatPerVb: 20 }));
    row.lastError = 'mempool min fee not met, 282 < 1410';
    // A new payment gets the coin both versions spend, so it conflicts with whichever of them is sent again.
    expect(await walletCodeAsync(() => pay('50000'))).toEqual({ status: 422, code: 'InsufficientFunds' });
    expect((await pay('30000')).inputs).toEqual(payment.inputs);

    // Once the speed-up ended, the added coin is free, and the payment, which is sent again, has its own.
    row.status = 'rejected';
    const next = await pay('50000');
    expect(next.inputs.map((input) => input.txid)).toEqual([added.txid]);
    // While the speed-up is out, the check and the submit refuse a payment that spends the added coin.
    row.status = 'broadcast';
    for (const ask of [() => service.check(ACCOUNT, REGTEST, next.prepareId), () => submit(service, next)]) {
      expect(await walletCodeAsync(ask)).toEqual({ status: 410, code: 'PrepareExpired' });
    }
  });

  it('adds only coins whose previous transactions fit the bound of prepare after the live inputs', async () => {
    const { service, store, payment } = await sent({ fund: 41_000 });
    const liveBytes = (store.transactions.get(payment.inputs[0].txid) as string).length / 2;
    const speed = () =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 15, addresses: [RECEIVE] });
    // A confirmed coin from a transaction (as stored) that fills exactly the rest of the budget is added.
    const coin = store.fund(10_000, 'b');
    const coinHex = store.transactions.get(coin.txid) as string;
    const padded = (bytes: number) => coinHex + '00'.repeat(bytes - coinHex.length / 2);
    store.transactions.set(coin.txid, padded(MAX_PREVIOUS_TRANSACTIONS_BYTES - liveBytes + 1));
    // One byte more: skipped, and nothing else pays.
    expect(await walletCodeAsync(speed)).toEqual({ status: 422, code: 'PsbtTooLarge' });
    // Exactly the rest: it fits (the speed-up then fails reading the padded transaction, which is no real one).
    store.transactions.set(coin.txid, padded(MAX_PREVIOUS_TRANSACTIONS_BYTES - liveBytes));
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'AccountSyncPending' });
    store.transactions.set(coin.txid, coinHex);
    await expect(speed()).resolves.toMatchObject({ addedInputs: 1 });
    // The live version's previous transaction not stored (the sync service in the middle of an update): it counts
    // nothing for the budget, and the read of the previous transactions refuses the speed-up.
    store.transactions.delete(payment.inputs[0].txid);
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'AccountSyncPending' });
  });

  it('gives a remainder below the dust limit to the fee and then has no change output', async () => {
    const { service, payment } = await sent({ fund: 41_000 });
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 5.5 });
    expect(speedUp).toMatchObject({ change: 0, changeAddress: null, changeAddedToFee: 224, fee: 1_000, remaining: 0 });
    expect(speedUp.outputs).toEqual([{ address: DESTINATION, value: 40_000, kind: 'destination' }]);
  });

  it('refuses a payment that sent everything, unless a further coin pays', async () => {
    const { service, store, payment } = await sent({ dto: prepareDto({ amount: 'max' }) });
    expect(payment.changeAddress).toBeNull();
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 })),
    ).toEqual({ status: 422, code: 'SpeedUpSendsEverything' });
    store.fund(20_000, 'b');
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, {
      feeRateSatPerVb: 10,
      addresses: [RECEIVE],
    });
    // The amount stays; the new change goes to the address of the first input, which is the wallet's.
    expect(speedUp).toMatchObject({ amount: payment.amount, addedInputs: 1, changeAddress: RECEIVE });
    expect(speedUp.outputs.map((output) => output.kind).sort()).toEqual(['change', 'destination']);
  });

  it('refuses a payment that does not signal BIP 125', async () => {
    const { service, payment } = await sent({ dto: prepareDto({ rbf: false }) });
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 })),
    ).toEqual({ status: 409, code: 'PaymentNotReplaceable' });
    expect((await service.outgoing(ACCOUNT, REGTEST, null))[0]).toMatchObject({
      speedUp: { possible: false, reason: 'PaymentNotReplaceable' },
      // It can still be cancelled, as before the feature.
      cancellable: true,
    });
  });

  it('refuses a queued payment, while another payment is queued, and a payment spent onward', async () => {
    const { service, store, payment } = await sent();
    const speed = () => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    store.rowOf(payment.prepareId)!.status = 'queued';
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'PaymentNotBroadcast' });
    store.rowOf(payment.prepareId)!.status = 'confirmed';
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'PaymentAlreadyConfirmed' });
    store.rowOf(payment.prepareId)!.status = 'rejected';
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'SpeedUpNotPossible' });
    store.rowOf(payment.prepareId)!.status = 'broadcast';
    const row = store.rowOf(payment.prepareId)!;
    store.outbox.set('child', {
      ...row,
      txid: 'd'.repeat(64),
      prepareId: null,
      inputs: [{ txid: payment.txid, vout: 0, value: 1, address: CHANGE }],
    });
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'PaymentSpentOnward' });
    store.outbox.delete('child');
    store.fund(50_000, 'b');
    store.onQueue = () => undefined;
    const other = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    await submit(service, other);
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'PaymentUnresolved' });
  });

  it('answers 404 for a txid that is no payment of the account', async () => {
    const { service, payment } = await sent();
    for (const txid of ['nope', 'A'.repeat(64), 'f'.repeat(64)]) {
      expect(
        await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, txid, { feeRateSatPerVb: 10 })),
      ).toEqual({ status: 404, code: 'PaymentNotFound' });
    }
    expect(
      await walletCodeAsync(() =>
        service.prepareSpeedUp(OTHER_ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 }),
      ),
    ).toEqual({ status: 404, code: 'PaymentNotFound' });
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, 'Litecoin', payment.txid, { feeRateSatPerVb: 10 })),
    ).toEqual({ status: 404, code: 'EsploraNotConfigured' });
  });

  it('checks the rate against the bounds of a custom fee rate', async () => {
    const { service, payment } = await sent({ switches: { nextBlockFee: false } });
    const speed = (feeRateSatPerVb: unknown) =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: feeRateSatPerVb as number });
    for (const rate of [0.15, 0, 1_000.1, '10', undefined]) {
      expect(await walletCodeAsync(() => speed(rate))).toEqual({ status: 400, code: 'FeeRateChoiceInvalid' });
    }
    // fast is 3 sat/vB: the bound is 15 (five times fast, at least 10).
    expect(await details(() => speed(15.1))).toMatchObject({ code: 'FeeRateOutOfRange', min: 0.1, max: 15 });
    await expect(speed(15)).resolves.toMatchObject({ feeRate: 15, feeRateLimits: { min: 0.1, max: 15 } });
    // The wide bound while nextBlockFee is on, as `custom` of GET fees shows it.
    const wide = await sent();
    await expect(
      wide.service.prepareSpeedUp(ACCOUNT, REGTEST, wide.payment.txid, { feeRateSatPerVb: 15.1 }),
    ).resolves.toMatchObject({ feeRateLimits: { max: 1_000 } });
    // The bounds hold whatever `customFeeRate` says.
    const off = await sent({ switches: { nextBlockFee: false } });
    jest
      .spyOn(off.features, 'isEnabled')
      .mockImplementation(
        (feature) =>
          feature !== 'customFeeRate' && feature !== 'nextBlockFee' && feature !== 'transactionPasskeyConfirmation',
      );
    expect(
      await details(() => off.service.prepareSpeedUp(ACCOUNT, REGTEST, off.payment.txid, { feeRateSatPerVb: 15.1 })),
    ).toMatchObject({ code: 'FeeRateOutOfRange', min: 0.1, max: 15 });
  });

  // The search for `min` stops at `max` of the bounds of a custom fee rate (here 15): a payment whose
  // lowest accepted rate lies above it answers SpeedUpNotPossible, one whose lowest rate is exactly it FeeRateTooLow
  // with that `min`, and a prepare at `min` plans.
  it('searches `min` only up to the maximum of a custom fee rate', async () => {
    const speed = (context: Awaited<ReturnType<typeof sent>>, feeRateSatPerVb: number) =>
      context.service.prepareSpeedUp(ACCOUNT, REGTEST, context.payment.txid, { feeRateSatPerVb });
    // Sent at the maximum: its replacement needs more.
    const above = await sent({ switches: { nextBlockFee: false }, dto: prepareDto({ feeRateSatPerVb: 15 }) });
    expect(above.payment.fee).toBe(2_115);
    const refusal = async (run: () => Promise<unknown>) => {
      const { code, min } = await details(run);
      return { code, min };
    };
    for (const rate of [1, 10, 15]) {
      expect([rate, await refusal(() => speed(above, rate))]).toEqual([
        rate,
        { code: 'SpeedUpNotPossible', min: undefined },
      ]);
    }
    // Sent just below: the lowest accepted rate is the maximum.
    const at = await sent({ switches: { nextBlockFee: false }, dto: prepareDto({ feeRateSatPerVb: 14.8 }) });
    expect(at.payment.fee).toBe(2_087);
    expect(await refusal(() => speed(at, 10))).toEqual({ code: 'FeeRateTooLow', min: 15 });
    await expect(speed(at, 15)).resolves.toMatchObject({
      currentFeeRate: 14.9,
      feeRate: 15,
      feeRateLimits: { max: 15 },
    });
  });

  // The accepted rates need not be one range: under the maximum of a custom fee rate, a payment over a parent it paid
  // for is sped up from its change at the lowest steps, while every higher step needs a further coin whose larger
  // replacement pays no higher own rate up to the maximum.
  it('answers FeeRateOutOfRange with the accepted range below the requested rate under a narrow maximum', async () => {
    const context = sendSetup({ features: featuresWith({ ...NO_CONFIRMATION, nextBlockFee: false }) });
    const parent = context.store.fund(623_692, '7', RECEIVE, false);
    context.store.mempool.set(parent.txid, { txid: parent.txid, fee: 1_000, vsize: 10_000, parents: [] });
    context.store.synced(CHANGE);
    const payment = await context.service.prepare(
      ACCOUNT,
      REGTEST,
      prepareDto({ includeUnconfirmed: true, feeRateSatPerVb: 12, amount: '500000' }),
    );
    expect(payment.fee).toBe(120_692);
    await submit(context.service, payment);
    context.store.fund(200_000, '8', RECEIVE, true);
    const speed = (feeRateSatPerVb: number) =>
      context.service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb, addresses: [RECEIVE] });
    const answer = async (rate: number) => {
      try {
        const prepared = await speed(rate);
        return { fee: prepared.fee, addedInputs: prepared.addedInputs, max: prepared.feeRateLimits.max };
      } catch (error) {
        const { code, min, max } = (error as HttpException).getResponse() as Record<string, unknown>;
        return { status: (error as HttpException).getStatus(), code, min, max };
      }
    };
    const answers: Array<[number, unknown]> = [];
    for (const rate of [12, 12.1, 12.2, 12.3, 13, 15]) {
      answers.push([rate, await answer(rate)]);
    }
    expect(answers).toEqual([
      [12, { status: 422, code: 'FeeRateTooLow', min: 12.1, max: undefined }],
      [12.1, { fee: 121_707, addedInputs: 0, max: 15 }],
      [12.2, { fee: 122_721, addedInputs: 0, max: 15 }],
      [12.3, { status: 422, code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
      [13, { status: 422, code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
      [15, { status: 422, code: 'FeeRateOutOfRange', min: 12.1, max: 12.2 }],
    ]);
  });

  it('refuses addresses that are no wallet addresses or not synced, and waits for the sync service', async () => {
    const { service, store, payment } = await sent();
    const speed = (addresses?: string[] | null) =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, {
        feeRateSatPerVb: 10,
        addresses: addresses as string[],
      });
    expect(await walletCodeAsync(() => speed(['nope']))).toEqual({ status: 400, code: 'AddressInvalid' });
    expect(await walletCodeAsync(() => speed([FOREIGN]))).toEqual({ status: 409, code: 'AccountSyncPending' });
    // Absent, null and empty addresses: only the change pays.
    await expect(speed(null)).resolves.toMatchObject({ addedInputs: 0 });
    await expect(speed(undefined)).resolves.toMatchObject({ addedInputs: 0 });
    store.fees = undefined;
    expect(await walletCodeAsync(() => speed())).toEqual({ status: 503, code: 'FeeEstimatesStale' });
    store.fees = { estimates: { '1': 3 }, ageMs: 1_000 };
    store.tip = undefined;
    expect(await walletCodeAsync(() => speed())).toEqual({ status: 503, code: 'ChainSyncStale' });
  });

  it('ends the oldest live prepare of the account at the cap, after the replacement it supersedes', async () => {
    const { service, store, payment } = await sent();
    const [oldest, next] = store.fillLive(ACCOUNT);
    await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    expect([store.live(oldest), oldest.endReason, store.live(next)]).toEqual([false, 'superseded', true]);
    // The cancellation supersedes the speed-up, which makes the room: no other one ends.
    await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(store.live(next)).toBe(true);
    expect(await store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
    const replacements = [...store.prepared.values()].filter(
      (row) => row.replacesTxid === payment.txid && !row.submittedAt && store.live(row),
    );
    expect(replacements).toHaveLength(1);
  });

  it('ends the prepares left at its addresses, so their coins can pay for the speed-up', async () => {
    const { service, store, payment } = await sent({ fund: 41_551 });
    // The payment has no change to speak of; the only other coin is held by a review that was left.
    store.fund(50_000, 'b', RECEIVE);
    const left = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '10000' }));
    const speed = (addresses?: string[]) =>
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 30, addresses });
    // Refused (without further coins there is nothing to pay the rate from): the review stays as it was.
    expect(await walletCodeAsync(() => speed())).toMatchObject({ status: 422 });
    expect(store.live(store.prepared.get(left.prepareId)!)).toBe(true);
    await expect(speed([RECEIVE])).resolves.toMatchObject({ addedInputs: 1 });
    expect(await details(() => submit(service, left))).toMatchObject({
      code: 'PrepareExpired',
      reason: 'superseded',
    });
  });

  it('sends a speed-up however long ago it was prepared, while its payment still waits', async () => {
    const { service, store, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    expect(speedUp.expiresAt).toBe('9999-12-31T23:59:59.999Z');
    const later = Date.now() + 10 * 24 * 60 * 60_000;
    store.now = () => later;
    store.outputs[0].spentBy = payment.txid;
    await expect(service.check(ACCOUNT, REGTEST, speedUp.prepareId)).resolves.toMatchObject({ txid: speedUp.txid });
    await expect(submit(service, speedUp)).resolves.toMatchObject({ body: { txid: speedUp.txid } });
    // The speed-up in the mempool spends the coin for the next version as little.
    const second = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 14 });
    store.outputs[0].spentBy = speedUp.txid;
    await expect(submit(service, second)).resolves.toMatchObject({ body: { txid: second.txid } });
  });

  it('refuses the derivation of a hardware wallet while hardwareWallets is off, before anything else', async () => {
    const { service, store, payment } = await sent({ switches: { hardwareWallets: false } });
    const before = store.locks.length;
    expect(
      await walletCodeAsync(() =>
        service.prepareSpeedUp(ACCOUNT, REGTEST, 'nope', { feeRateSatPerVb: 0, bip32Derivation: true }),
      ),
    ).toEqual({ status: 403, code: 'WalletFeatureDisabled' });
    expect(store.locks.length).toBe(before);
    await expect(
      service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10, bip32Derivation: false }),
    ).resolves.toMatchObject({ kind: 'speedUp' });
  });

  it('adds fiat only while fiatValues is on', async () => {
    const fiat = { currency: 'CHF', amount: 1, fee: 1 };
    const prices = { paymentFiat: jest.fn(async () => fiat) } as unknown as PriceValueService;
    for (const fiatValues of [true, false]) {
      const context = sendSetup({ features: featuresWith({ ...NO_CONFIRMATION, fiatValues }), prices });
      context.store.fund(100_000, 'a');
      context.store.synced(CHANGE);
      const payment = await context.service.prepare(ACCOUNT, REGTEST, prepareDto());
      await submit(context.service, payment);
      const speedUp = await context.service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
      if (fiatValues) {
        expect(speedUp.fiat).toEqual(fiat);
        expect(prices.paymentFiat).toHaveBeenLastCalledWith(40_000, 1_410, REGTEST);
      } else {
        expect(speedUp).not.toHaveProperty('fiat');
      }
    }
  });

  it('prepares a payment whose prepared row is gone (a row older than the kept prepares)', async () => {
    const { service, store, payment } = await sent();
    store.rowOf(payment.prepareId)!.prepareId = null;
    const locks = store.preparedLocks.length;
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    expect(store.preparedLocks.length).toBe(locks);
    // Without its prepared payment the change is not known: the payment is read without change.
    expect(speedUp.changeAddress).toBe(RECEIVE);
  });

  it('pays for the unconfirmed ancestors of the payment’s inputs', async () => {
    const context = sendSetup({ features: featuresWith(NO_CONFIRMATION) });
    const parent = context.store.fund(100_000, '7', RECEIVE, false);
    context.store.mempool.set(parent.txid, { txid: parent.txid, fee: 100, vsize: 200, parents: [] });
    context.store.synced(CHANGE);
    const payment = await context.service.prepare(ACCOUNT, REGTEST, prepareDto({ includeUnconfirmed: true }));
    await submit(context.service, payment);
    const speedUp = await context.service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    expect(speedUp.packageFee).toEqual({ fee: 1_900, ancestorCount: 1, ancestorVsize: 200 });
    expect(speedUp.fee).toBe(1_410 + 1_900);
  });

  it('counts the rate of a payment that paid for its parent over its package, and pays for the parent once', async () => {
    const context = sendSetup({ features: featuresWith(NO_CONFIRMATION) });
    const parent = context.store.fund(100_000, '7', RECEIVE, false);
    context.store.mempool.set(parent.txid, { txid: parent.txid, fee: 100, vsize: 200, parents: [] });
    context.store.synced(CHANGE);
    // 2 sat/vB for the payment and its parent together.
    const payment = await context.service.prepare(ACCOUNT, REGTEST, prepareDto({ includeUnconfirmed: true }));
    expect(payment.fee).toBe(582);
    await submit(context.service, payment);
    const speed = (feeRateSatPerVb: number) =>
      context.service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb });
    // Its package rate is 2: a replacement at 3 sat/vB is taken sooner, and rules 3 and 4 hold.
    expect(await details(() => speed(2))).toMatchObject({ code: 'FeeRateTooLow', min: 2.1 });
    const speedUp = await speed(3);
    expect(speedUp).toMatchObject({
      currentFee: 582,
      currentFeeRate: 2,
      // The pair to compare is `currentFeeRate` and `packageFeeRate`; `feeRate` is its own rate, which pays for the
      // parent.
      packageFeeRate: 3,
      feeRate: 6.6,
      // The parent is paid for once.
      fee: 923,
      packageFee: { fee: 500, ancestorCount: 1, ancestorVsize: 200 },
      additionalFee: 923 - 582,
    });
    // An ancestor whose fee the sync service has not stored (yet): the route cannot price the package.
    context.store.mempool.get(parent.txid)!.fee = null;
    expect(await walletCodeAsync(() => speed(10))).toEqual({ status: 422, code: 'AncestryUnknown' });
    context.store.mempool.get(parent.txid)!.fee = 100;
    context.store.mempool.get(parent.txid)!.unknownParents = true;
    expect(await walletCodeAsync(() => speed(10))).toEqual({ status: 422, code: 'AncestryUnknown' });
  });

  it('refuses a payment whose live version a stored mempool transaction spends, on the route, the row and at submit', async () => {
    const { service, store, payment } = await sent();
    const vout = storeChange(store, payment);
    const speed = () => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    const row = async () => (await service.outgoing(ACCOUNT, REGTEST, null)).find((view) => view.txid === payment.txid);
    const change = store.outputs.find((output) => output.txid === payment.txid && output.vout === vout)!;
    // Before: possible. A speed-up prepared now and submitted after the spend appeared is refused at submit.
    expect((await row())?.speedUp).toEqual({ possible: true });
    const early = await speed();
    // Its change spent by a transaction sent outside this service (another app of the same seed): a speed-up would
    // evict that transaction.
    change.spentBy = 'e'.repeat(64);
    expect(await walletCodeAsync(speed)).toEqual({ status: 409, code: 'PaymentSpentOnward' });
    expect(await row()).toMatchObject({
      speedUp: { possible: false, reason: 'PaymentSpentOnward' },
      cancellable: true,
    });
    expect(await walletCodeAsync(() => submit(service, early))).toEqual({ status: 409, code: 'PaymentSpentOnward' });
    // An output of an older version spent onward says nothing about the live version.
    delete change.spentBy;
    const speedUp = await speed();
    await submit(service, speedUp);
    change.spentBy = 'e'.repeat(64);
    expect((await row())?.speedUp).toEqual({ possible: true });
    // Its live version's change spent onward does.
    const liveVout = storeChange(store, speedUp);
    store.outputs.find((output) => output.txid === speedUp.txid && output.vout === liveVout)!.spentBy = 'f'.repeat(64);
    expect((await row())?.speedUp).toEqual({ possible: false, reason: 'PaymentSpentOnward' });
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 20 })),
    ).toEqual({ status: 409, code: 'PaymentSpentOnward' });
  });
});

describe('submitting a speed-up', () => {
  it('ends an older prepared replacement: one step at a time, decided under the locks', async () => {
    const { service, store, payment } = await sent();
    // A speed-up, then a cancellation of the same payment (another device): the speed-up is ended.
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(await walletCodeAsync(() => submit(service, speedUp))).toEqual({ status: 410, code: 'PrepareExpired' });
    // A cancellation, then a speed-up: the cancellation is ended.
    const again = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 11 });
    expect(await walletCodeAsync(() => submit(service, cancel))).toEqual({ status: 410, code: 'PrepareExpired' });
    // While the speed-up is queued, neither a cancellation nor another speed-up is prepared or queued.
    store.onQueue = () => undefined;
    await expect(submit(service, again)).resolves.toMatchObject({ httpStatus: 202, body: { status: 'queued' } });
    expect(await walletCodeAsync(() => service.prepareCancel(ACCOUNT, REGTEST, payment.txid))).toEqual({
      status: 409,
      code: 'PaymentNotBroadcast',
    });
    expect(
      await walletCodeAsync(() => service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 20 })),
    ).toEqual({ status: 409, code: 'PaymentNotBroadcast' });
    expect(store.preparedLocks.filter((id) => id === payment.prepareId).length).toBeGreaterThanOrEqual(4);
  });

  it('refuses a second live replacement of either kind at submit', async () => {
    const { service, store, payment } = await sent();
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    // A second live one can only come from outside the routes' rule: the cancellation is refused while it is live.
    store.prepared.get(cancel.prepareId)!.expiresAt = new Date(Date.now() + 60_000);
    expect(await walletCodeAsync(() => submit(service, cancel))).toEqual({ status: 409, code: 'CancelPending' });
    // The speed-up is queued; the cancellation then finds the payment's live version out and is refused.
    await expect(submit(service, speedUp)).resolves.toMatchObject({ body: { txid: speedUp.txid } });
  });

  it('checks the payment again: confirmed, gone, or cancelled meanwhile', async () => {
    const { service, store, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    store.rowOf(payment.prepareId)!.status = 'confirmed';
    expect(await walletCodeAsync(() => submit(service, speedUp))).toEqual({
      status: 409,
      code: 'PaymentAlreadyConfirmed',
    });
    expect(store.rowOf(speedUp.prepareId)).toBeUndefined();
    store.rowOf(payment.prepareId)!.walletAccountId = OTHER_ACCOUNT;
    expect(await walletCodeAsync(() => submit(service, speedUp))).toEqual({ status: 404, code: 'PaymentNotFound' });
    store.rowOf(payment.prepareId)!.walletAccountId = ACCOUNT;
    store.rowOf(payment.prepareId)!.status = 'broadcast';
    await expect(submit(service, speedUp)).resolves.toMatchObject({ body: { txid: speedUp.txid } });
  });

  it('queues no speed-up prepared before bitcoinSpeedUp was switched off, and cancellations stay as before', async () => {
    const { service, store, features, payment } = await sent();
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    const switched = jest.spyOn(features, 'isEnabled').mockImplementation(speedUpOff);
    expect(await walletCodeAsync(() => submit(service, speedUp))).toEqual({
      status: 403,
      code: 'WalletFeatureDisabled',
    });
    expect(store.rowOf(speedUp.prepareId)).toBeUndefined();
    // While it is off: no field of the feature on any row, and the history as it is.
    const views = await service.outgoing(ACCOUNT, REGTEST, null);
    expect(views[0]).not.toHaveProperty('speedUp');
    expect(views[0]).not.toHaveProperty('currentTxid');
    const view = { history: [], utxos: [] };
    expect(service.historyWithSpeedUp(view, views)).toBe(view);
    // A cancellation works as before the feature.
    const cancel = await service.prepareCancel(ACCOUNT, REGTEST, payment.txid);
    expect(cancel).not.toHaveProperty('kind');
    switched.mockRestore();
    const again = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await expect(submit(service, again)).resolves.toMatchObject({ body: { txid: again.txid } });
  });

  it('adds speedUp and replacementKind to the history rows only while the feature is on', async () => {
    const { service, payment } = await sent();
    const outgoing = await service.outgoing(ACCOUNT, REGTEST, null);
    const history: HistoryView[] = [
      {
        txid: payment.txid,
        confirmed: false,
        height: null,
        time: null,
        confirmations: 0,
        netAmount: -40_282,
        fee: 282,
        direction: 'outgoing',
      },
    ];
    expect(service.historyWithSpeedUp({ history, utxos: [] }, outgoing).history).toEqual([
      { ...history[0], speedUp: { possible: true }, replacementKind: null },
    ]);
  });

  it('answers a history row as the incoming route does: a payment that is only prepared takes no output', async () => {
    const { service, store, payment } = await sent();
    const vout = storeChange(store, payment);
    await prepareOnChange(service);
    const entry: HistoryView = {
      txid: payment.txid,
      confirmed: false,
      height: null,
      time: null,
      confirmations: 0,
      netAmount: 0,
      fee: 282,
      direction: 'self',
    };
    const utxo: UtxoView = {
      txid: payment.txid,
      vout,
      value: 1,
      address: CHANGE,
      confirmed: false,
      height: null,
      confirmations: 0,
    };
    const speedUpOf = (utxos: UtxoView[]) =>
      service.historyWithSpeedUp({ history: [entry], utxos }, []).history[0] as { speedUp?: unknown };
    expect(speedUpOf([utxo]).speedUp).toEqual({ possible: true });
    // Spent (the account answer leaves out such outputs): nothing is left for a child.
    expect(speedUpOf([]).speedUp).toEqual({ possible: false, reason: 'OutputAlreadySpent' });
  });
});

describe('prepareChildPaysForParent', () => {
  /** An unconfirmed incoming transaction of 30,000 sat to RECEIVE that paid 100 sat for 200 vB. */
  function incoming(
    options: { switches?: Parameters<typeof featuresWith>[0]; value?: number; fee?: number | null } = {},
  ) {
    const features = featuresWith({ ...NO_CONFIRMATION, ...options.switches });
    const context = sendSetup({ features });
    const output = context.store.fund(options.value ?? 30_000, '7', RECEIVE, false);
    const rawHex = context.store.transactions.get(output.txid) as string;
    context.store.parents.set(output.txid, { status: 'mempool', blockHeight: null, rawHex });
    context.store.mempool.set(output.txid, {
      txid: output.txid,
      fee: options.fee === undefined ? 100 : options.fee,
      vsize: 200,
      parents: [],
    });
    return { ...context, features, parent: output.txid, rawHex };
  }
  const child = (
    context: ReturnType<typeof incoming>,
    change: Partial<{ addresses: string[]; feeRateSatPerVb: number; bip32Derivation: boolean }> = {},
    txid = context.parent,
  ) =>
    context.service.prepareChildPaysForParent(ACCOUNT, REGTEST, txid, {
      addresses: [RECEIVE],
      feeRateSatPerVb: 10,
      ...change,
    });

  it('spends the wallet’s outputs of the parent to the wallet with a fee for both', async () => {
    const context = incoming();
    const prepared = await child(context);
    // `packageFeeRate` is only in the outgoing answer.
    expect(prepared).not.toHaveProperty('packageFeeRate');
    expect(prepared).toMatchObject({
      kind: 'childPaysForParent',
      parentTxid: context.parent,
      destination: RECEIVE,
      amount: 27_000,
      remaining: 27_000,
      currentFee: 100,
      currentFeeRate: 0.5,
      fee: 3_000,
      feeRate: feeRateOf(3_100, 310),
      additionalFee: 3_000,
      vsize: 110,
      totalInput: 30_000,
      packageFee: { fee: 1_900, ancestorCount: 1, ancestorVsize: 200 },
      originalTransactionHex: context.rawHex,
      outputs: [{ address: RECEIVE, value: 27_000, kind: 'destination' }],
      feeRateLimits: { min: 0.1, max: 1_000 },
    });
    expect(prepared.feeRate).toBe(10);
    expect(prepared.inputs).toEqual([{ txid: context.parent, vout: 0, value: 30_000, address: RECEIVE }]);
    expect(context.store.prepared.get(prepared.prepareId)).toMatchObject({
      parentTxid: context.parent,
      replacesTxid: null,
    });
    await expect(submit(context.service, prepared)).resolves.toMatchObject({ body: { txid: prepared.txid } });
    expect((await context.service.outgoing(ACCOUNT, REGTEST, null))[0]).toMatchObject({
      txid: prepared.txid,
      parentTxid: context.parent,
      replacementKind: null,
    });
    // Its output is reserved now.
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'OutputAlreadySpent' });
  });

  it('answers a child built again as the one that is out, while the node refuses it for its fee', async () => {
    const context = incoming();
    const first = await child(context);
    await submit(context.service, first);
    Object.assign(context.store.rowOf(first.prepareId)!, {
      broadcastAt: new Date(),
      lastError: 'mempool min fee not met, 3000 < 9000',
    });
    const refusal = (await child(context).catch((error: HttpException) => error)) as HttpException;
    expect(refusal.getStatus()).toBe(409);
    expect(refusal.getResponse()).toMatchObject({ code: 'PaymentUnresolved', prepareId: first.prepareId });
    await expect(child(context, { feeRateSatPerVb: 20 })).resolves.toMatchObject({ inputs: first.inputs });
  });

  it('spends the outputs of the parent that fit the bound of prepare', async () => {
    const context = incoming();
    const bound = jest.spyOn(speedUpRules, 'childInputs');
    await child(context);
    expect(bound).toHaveBeenCalledWith(
      [expect.objectContaining({ txid: context.parent, vout: 0, taken: false })],
      context.rawHex.length / 2,
      MAX_PREVIOUS_TRANSACTIONS_BYTES,
    );
    // What the bound answers is what the child spends: none here, so nothing pays for the child.
    bound.mockReturnValueOnce([]);
    expect(await walletCodeAsync(() => child(context, { feeRateSatPerVb: 12 }))).toEqual({
      status: 422,
      code: 'OutputBelowCost',
    });
    bound.mockRestore();
  });

  it('refuses a parent that is not known, confirmed, replaced, or a payment of the account', async () => {
    const context = incoming();
    for (const txid of ['nope', 'f'.repeat(64)]) {
      expect(await walletCodeAsync(() => child(context, {}, txid))).toEqual({ status: 404, code: 'ParentNotFound' });
    }
    context.store.parents.get(context.parent)!.status = 'dropped';
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'ParentReplaced' });
    context.store.parents.get(context.parent)!.status = 'confirmed';
    context.store.parents.get(context.parent)!.blockHeight = 101;
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'ParentConfirmed' });
    expect(await walletCodeAsync(() => child(context, {}, context.parent))).toEqual({
      status: 409,
      code: 'ParentConfirmed',
    });

    const { service, payment, store } = await sent();
    store.parents.set(payment.txid, { status: 'mempool', blockHeight: null, rawHex: '00' });
    expect(
      await walletCodeAsync(() =>
        service.prepareChildPaysForParent(ACCOUNT, REGTEST, payment.txid, {
          addresses: [CHANGE],
          feeRateSatPerVb: 10,
        }),
      ),
    ).toEqual({ status: 409, code: 'ParentIsOutgoingPayment' });
  });

  // The parent's state and the walk of its ancestors are two reads: a block the chain sync stores between them leaves
  // the parent out of the walk, which reads only transactions without a block.
  it('answers ParentConfirmed when the parent is in a block by the time its ancestors are read', async () => {
    const context = incoming();
    // The state read first still says mempool; the walk no longer finds the parent.
    context.store.mempool.delete(context.parent);
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'ParentConfirmed' });
  });

  // The route checks the ancestor limits before AncestryUnknown, whatever is unknown: the walk of a parent over a long
  // chain stops beyond the limits, and the unknown fee of its first ancestor changes nothing.
  it('answers TooManyUnconfirmedAncestors before AncestryUnknown for a parent beyond the ancestor limits', async () => {
    const chained = (length: number) => {
      const context = incoming({ switches: { bitcoinSpeedUp: true } });
      const ids = Array.from({ length }, (_, index) => `a${index}`);
      context.store.mempool.get(context.parent)!.parents = [ids[0]];
      ids.forEach((txid, index) =>
        context.store.mempool.set(txid, {
          txid,
          fee: index === 0 ? null : 1_000,
          vsize: 100,
          parents: index + 1 < length ? [ids[index + 1]] : [],
        }),
      );
      return context;
    };
    expect(await walletCodeAsync(() => child(chained(30)))).toEqual({
      status: 422,
      code: 'TooManyUnconfirmedAncestors',
    });
    expect(await walletCodeAsync(() => child(chained(5)))).toEqual({ status: 422, code: 'AncestryUnknown' });
    // The history row reads the same walk and says the same (speedUpParents, historyWithSpeedUp).
    const parents = async (context: ReturnType<typeof chained>) => {
      const read = await context.service.speedUpParents(REGTEST, {
        history: [{ ...HISTORY_ENTRY, txid: context.parent }],
      });
      return [read?.tooManyAncestors.has(context.parent), read?.ancestryUnknown.has(context.parent)];
    };
    expect(await parents(chained(30))).toEqual([true, false]);
    expect(await parents(chained(5))).toEqual([false, true]);
    // With all its outputs spent, the route answers OutputAlreadySpent before the ancestor limits.
    const spent = chained(30);
    spent.store.outputs.find((output) => output.txid === spent.parent)!.spentBy = 'e'.repeat(64);
    expect(await walletCodeAsync(() => child(spent))).toEqual({ status: 409, code: 'OutputAlreadySpent' });
  });

  it('answers a stored transaction that pays none of the addresses as an unknown txid', async () => {
    const context = incoming();
    const unknown = await walletCodeAsync(() => child(context, {}, 'f'.repeat(64)));
    expect(unknown).toEqual({ status: 404, code: 'ParentNotFound' });
    // Transactions of another account that the service stores: in the mempool, in a block, left the mempool.
    for (const [byte, state] of [
      ['8', { status: 'mempool', blockHeight: null }],
      ['9', { status: 'confirmed', blockHeight: 101 }],
      ['b', { status: 'dropped', blockHeight: null }],
    ] as const) {
      const foreign = context.store.fund(30_000, byte, FOREIGN, false);
      context.store.parents.set(foreign.txid, {
        ...state,
        rawHex: context.store.transactions.get(foreign.txid) as string,
      });
      context.store.mempool.set(foreign.txid, { txid: foreign.txid, fee: 100, vsize: 200, parents: [] });
      expect(await walletCodeAsync(() => child(context, {}, foreign.txid))).toEqual(unknown);
    }
    // Nor is a stored chain beyond the ancestor limits.
    const deep = context.store.fund(30_000, 'd', FOREIGN, false);
    context.store.parents.set(deep.txid, {
      status: 'mempool',
      blockHeight: null,
      rawHex: context.store.transactions.get(deep.txid) as string,
    });
    const chain = Array.from({ length: 30 }, (_, index) => index.toString(16).padStart(64, 'd'));
    context.store.mempool.set(deep.txid, { txid: deep.txid, fee: 100, vsize: 200, parents: [chain[0]] });
    chain.forEach((txid, index) =>
      context.store.mempool.set(txid, {
        txid,
        fee: 100,
        vsize: 200,
        parents: index + 1 < chain.length ? [chain[index + 1]] : [],
      }),
    );
    expect(await walletCodeAsync(() => child(context, {}, deep.txid))).toEqual(unknown);
    // The same transaction answers its state to an account it pays (CHANGE is no output of it, RECEIVE is).
    context.store.synced(CHANGE);
    context.store.parents.get(context.parent)!.status = 'dropped';
    expect(await walletCodeAsync(() => child(context, { addresses: [CHANGE] }))).toEqual(unknown);
    expect(await walletCodeAsync(() => child(context, { addresses: [CHANGE, RECEIVE] }))).toEqual({
      status: 409,
      code: 'ParentReplaced',
    });
  });

  it('supersedes a child of the same parent prepared before and not submitted', async () => {
    const context = incoming();
    const first = await child(context);
    const second = await child(context, { feeRateSatPerVb: 20 });
    expect(second.inputs).toEqual(first.inputs);
    expect(second.fee).toBeGreaterThan(first.fee);
    expect(await context.store.countLive(ACCOUNT)).toBe(1);
    expect(await walletCodeAsync(() => submit(context.service, first))).toEqual({
      status: 410,
      code: 'PrepareExpired',
    });
    await expect(submit(context.service, second)).resolves.toMatchObject({ body: { txid: second.txid } });
    // A refused prepare ends nothing: the child prepared before stays live.
    const again = incoming();
    const kept = await child(again);
    again.store.mempool.get(again.parent)!.fee = 100_000;
    expect(await walletCodeAsync(() => child(again, { feeRateSatPerVb: 20 }))).toEqual({
      status: 422,
      code: 'ParentFeeSufficient',
    });
    expect(again.store.live(again.store.prepared.get(kept.prepareId)!)).toBe(true);
    // A child of another parent is ended with it when it spends from the same addresses, like every prepare there; one
    // at another address is not.
    const other = incoming();
    const ofOther = await child(other);
    const secondParent = other.store.fund(40_000, 'c', CHANGE, false);
    other.store.parents.set(secondParent.txid, {
      status: 'mempool',
      blockHeight: null,
      rawHex: other.store.transactions.get(secondParent.txid) as string,
    });
    other.store.mempool.set(secondParent.txid, { txid: secondParent.txid, fee: 100, vsize: 200, parents: [] });
    await child(other, { addresses: [CHANGE] }, secondParent.txid);
    expect(other.store.live(other.store.prepared.get(ofOther.prepareId)!)).toBe(true);
    await child(other, { addresses: [CHANGE, RECEIVE] }, secondParent.txid);
    expect(other.store.live(other.store.prepared.get(ofOther.prepareId)!)).toBe(false);
  });

  it('spends an output a review that was left holds: that payment ends, and only the child is queued', async () => {
    const context = incoming();
    const left = await context.service.prepare(
      ACCOUNT,
      REGTEST,
      prepareDto({ addresses: [RECEIVE], amount: '10000', includeUnconfirmed: true }),
    );
    expect(left.inputs[0].txid).toBe(context.parent);
    const prepared = await child(context);
    expect(await details(() => submit(context.service, left))).toMatchObject({
      code: 'PrepareExpired',
      reason: 'superseded',
    });
    const later = Date.now() + 5 * 24 * 60 * 60_000;
    context.store.now = () => later;
    await expect(submit(context.service, prepared)).resolves.toMatchObject({ body: { txid: prepared.txid } });
    expect(context.store.outbox.size).toBe(1);
  });

  it('refuses outputs that are not the wallet’s, already spent, or too small, and a parent that pays enough', async () => {
    const context = incoming();
    context.store.synced(CHANGE);
    // A parent that pays none of the addresses is not answered; one that pays them without a stored output there
    // is not spendable.
    expect(await walletCodeAsync(() => child(context, { addresses: [CHANGE] }))).toEqual({
      status: 404,
      code: 'ParentNotFound',
    });
    const output = context.store.outputs.find((entry) => entry.txid === context.parent)!;
    context.store.outputs.splice(context.store.outputs.indexOf(output), 1);
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'OutputNotSpendable' });
    context.store.outputs.push(output);
    output.spentBy = 'e'.repeat(64);
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'OutputAlreadySpent' });
    delete output.spentBy;
    context.store.mempool.get(context.parent)!.fee = 2_000;
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 422, code: 'ParentFeeSufficient' });

    const small = incoming({ value: 3_000 });
    expect(await walletCodeAsync(() => child(small))).toEqual({ status: 422, code: 'OutputBelowCost' });
  });

  it('refuses a parent whose ancestry is not known or beyond the limits of prepare', async () => {
    const context = incoming();
    context.store.mempool.get(context.parent)!.unknownParents = true;
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 422, code: 'AncestryUnknown' });
    // A parent whose fee the sync service has not stored: the child would pay for all of it and show a current fee of
    // 0, although the parent may pay the rate itself.
    const unknownFee = incoming({ fee: null });
    expect(await walletCodeAsync(() => child(unknownFee))).toEqual({ status: 422, code: 'AncestryUnknown' });
    expect(unknownFee.store.prepared.size).toBe(0);
    // An unconfirmed ancestor of the parent without a stored fee likewise.
    const grandparent = incoming();
    grandparent.store.mempool.get(grandparent.parent)!.parents = ['9'.repeat(64)];
    grandparent.store.mempool.set('9'.repeat(64), { txid: '9'.repeat(64), fee: null, vsize: 300, parents: [] });
    expect(await walletCodeAsync(() => child(grandparent))).toEqual({ status: 422, code: 'AncestryUnknown' });
    grandparent.store.mempool.get('9'.repeat(64))!.fee = 50;
    await expect(child(grandparent)).resolves.toMatchObject({ currentFee: 150, currentFeeRate: 0.3 });
    // A chain of more unconfirmed ancestors than a payment may have.
    const deep = incoming();
    let previous = deep.parent;
    for (let index = 0; index < MAX_ANCESTOR_COUNT; index++) {
      const txid = index.toString(16).padStart(64, '0');
      deep.store.mempool.get(previous)!.parents = [txid];
      deep.store.mempool.set(txid, { txid, fee: 100, vsize: 200, parents: [] });
      previous = txid;
    }
    expect(await walletCodeAsync(() => child(deep))).toEqual({ status: 422, code: 'TooManyUnconfirmedAncestors' });
  });

  it('refuses while another payment is queued, checks rate and addresses, and keeps to the cap', async () => {
    const context = incoming();
    expect(await walletCodeAsync(() => child(context, { feeRateSatPerVb: 0.15 }))).toEqual({
      status: 400,
      code: 'FeeRateChoiceInvalid',
    });
    expect(await walletCodeAsync(() => child(context, { addresses: ['nope'] }))).toEqual({
      status: 400,
      code: 'AddressInvalid',
    });
    expect(await walletCodeAsync(() => child(context, { addresses: [FOREIGN] }))).toEqual({
      status: 409,
      code: 'AccountSyncPending',
    });
    const [oldest] = context.store.fillLive(ACCOUNT);
    await child(context);
    expect(context.store.live(oldest)).toBe(false);
    expect(await context.store.countLive(ACCOUNT)).toBe(MAX_LIVE_PREPARES);
    context.store.tip = undefined;
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 503, code: 'ChainSyncStale' });
    context.store.tip = { height: 105, nodeHeight: 105, ageMs: 1_000 };
    context.store.fund(50_000, 'b');
    context.store.synced(CHANGE);
    context.store.onQueue = () => undefined;
    const other = await context.service.prepare(ACCOUNT, REGTEST, prepareDto({ addresses: [RECEIVE] }));
    await submit(context.service, other);
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 409, code: 'PaymentUnresolved' });
  });

  it('refuses the derivation while hardwareWallets is off, and is queued only while the parent waits', async () => {
    const off = incoming({ switches: { hardwareWallets: false } });
    expect(await walletCodeAsync(() => child(off, { bip32Derivation: true }, 'nope'))).toEqual({
      status: 403,
      code: 'WalletFeatureDisabled',
    });
    const context = incoming();
    const prepared = await child(context);
    context.store.parents.get(context.parent)!.status = 'confirmed';
    expect(await walletCodeAsync(() => submit(context.service, prepared))).toEqual({
      status: 409,
      code: 'ParentConfirmed',
    });
    context.store.parents.get(context.parent)!.status = 'mempool';
    const switched = jest.spyOn(context.features, 'isEnabled').mockImplementation(speedUpOff);
    expect(await walletCodeAsync(() => submit(context.service, prepared))).toEqual({
      status: 403,
      code: 'WalletFeatureDisabled',
    });
    switched.mockRestore();
    await expect(submit(context.service, prepared)).resolves.toMatchObject({ body: { txid: prepared.txid } });
  });

  it('adds fiat only while fiatValues is on', async () => {
    const fiat = { currency: 'CHF', amount: 1, fee: 1 };
    const prices = { paymentFiat: jest.fn(async () => fiat) } as unknown as PriceValueService;
    const context = incoming();
    const withPrices = sendSetup({ features: featuresWith(NO_CONFIRMATION), prices });
    Object.assign(withPrices.store, { outputs: context.store.outputs });
    for (const [key, value] of context.store.transactions) withPrices.store.transactions.set(key, value);
    for (const [key, value] of context.store.parents) withPrices.store.parents.set(key, value);
    for (const [key, value] of context.store.mempool) withPrices.store.mempool.set(key, value);
    for (const [key, value] of context.store.watched) withPrices.store.watched.set(key, value);
    const prepared = await withPrices.service.prepareChildPaysForParent(ACCOUNT, REGTEST, context.parent, {
      addresses: [RECEIVE],
      feeRateSatPerVb: 10,
    });
    expect(prepared.fiat).toEqual(fiat);
    expect(prices.paymentFiat).toHaveBeenLastCalledWith(27_000, 3_000, REGTEST);
  });

  it('refuses a parent that is an out-of-date version of a payment, on the route and on the history row', async () => {
    // A payment of another account of this service pays DESTINATION, an address of this account.
    const { service, store, features, payment } = await sent();
    store.synced(DESTINATION);
    const raw = signedHex(payment);
    const vout = payment.outputs.findIndex((output) => output.kind === 'destination');
    store.outputs.push({ txid: payment.txid, vout, value: 40_000, address: DESTINATION, blockHeight: null });
    store.transactions.set(payment.txid, raw);
    store.parents.set(payment.txid, { status: 'mempool', blockHeight: null, rawHex: raw });
    store.mempool.set(payment.txid, { txid: payment.txid, fee: 282, vsize: 141, parents: [] });
    const childOf = () =>
      service.prepareChildPaysForParent(OTHER_ACCOUNT, REGTEST, payment.txid, {
        addresses: [DESTINATION],
        feeRateSatPerVb: 10,
      });
    const entry: HistoryView = {
      txid: payment.txid,
      confirmed: false,
      height: null,
      time: null,
      confirmations: 0,
      netAmount: 40_000,
      fee: 282,
      direction: 'incoming',
    };
    const utxos: UtxoView[] = [
      {
        txid: payment.txid,
        vout,
        value: 40_000,
        address: DESTINATION,
        confirmed: false,
        height: null,
        confirmations: 0,
      },
    ];
    const history = async () =>
      service
        .historyWithSpeedUp(
          { history: [entry], utxos },
          [],
          await service.speedUpParents(REGTEST, { history: [entry] }),
        )
        .history.map((row) => (row as HistorySpeedUpView).speedUp)[0];
    // While it is the live version of its payment, a child of it can be prepared.
    expect(await history()).toEqual({ possible: true });
    const early = await childOf();
    // Its sender speeds it up, whatever the recipient only prepared: its outputs leave the mempool with it, and
    // submit never queues a child of them.
    const speedUp = await service.prepareSpeedUp(ACCOUNT, REGTEST, payment.txid, { feeRateSatPerVb: 10 });
    await submit(service, speedUp);
    const queued = store.outbox.size;
    const child = { prepareId: early.prepareId, transactionHex: signedHex(early) };
    expect(await walletCodeAsync(() => service.submit(OTHER_ACCOUNT, REGTEST, child))).toEqual({
      status: 410,
      code: 'PrepareExpired',
    });
    expect(store.outbox.size).toBe(queued);
    const before = store.prepared.size;
    expect(await walletCodeAsync(childOf)).toEqual({ status: 409, code: 'ParentReplaced' });
    expect(store.prepared.size).toBe(before);
    expect(await history()).toEqual({ possible: false, reason: 'ParentReplaced' });
    // With all its outputs spent as well, the route answers ParentReplaced before OutputAlreadySpent.
    store.outputs.find((output) => output.txid === payment.txid && output.vout === vout)!.spentBy = 'e'.repeat(64);
    expect(await walletCodeAsync(childOf)).toEqual({ status: 409, code: 'ParentReplaced' });
    // Out of date, it answers its state only to a party: its sender is sent to the outgoing route, and an account it
    // does not pay gets the answer to an unknown txid.
    const childFor = (account: string, address: string) =>
      service.prepareChildPaysForParent(account, REGTEST, payment.txid, { addresses: [address], feeRateSatPerVb: 10 });
    expect(await walletCodeAsync(() => childFor(ACCOUNT, RECEIVE))).toEqual({
      status: 409,
      code: 'ParentIsOutgoingPayment',
    });
    store.synced(FOREIGN);
    expect(await walletCodeAsync(() => childFor('third-account', FOREIGN))).toEqual({
      status: 404,
      code: 'ParentNotFound',
    });
    // Off: nothing is read.
    jest.spyOn(features, 'isEnabled').mockImplementation(speedUpOff);
    const read = jest.spyOn(store, 'speedUpParents');
    expect(await service.speedUpParents(REGTEST, { history: [entry] })).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  it('answers AncestryUnknown on the history row while the parent’s fee or an ancestor is not stored', async () => {
    const context = incoming({ fee: null });
    const entry: HistoryView = {
      txid: context.parent,
      confirmed: false,
      height: null,
      time: null,
      confirmations: 0,
      netAmount: 30_000,
      fee: 0,
      direction: 'incoming',
    };
    const utxos: UtxoView[] = [
      {
        txid: context.parent,
        vout: 0,
        value: 30_000,
        address: RECEIVE,
        confirmed: false,
        height: null,
        confirmations: 0,
      },
    ];
    const history = async (rows: HistoryView[] = [entry]) =>
      context.service
        .historyWithSpeedUp(
          { history: rows, utxos },
          [],
          await context.service.speedUpParents(REGTEST, { history: rows }),
        )
        .history.map((row) => (row as HistorySpeedUpView).speedUp);
    expect(await history()).toEqual([{ possible: false, reason: 'AncestryUnknown' }]);
    expect(await walletCodeAsync(() => child(context))).toEqual({ status: 422, code: 'AncestryUnknown' });
    context.store.mempool.get(context.parent)!.fee = 100;
    expect(await history()).toEqual([{ possible: true }]);
    context.store.mempool.get(context.parent)!.unknownParents = true;
    expect(await history()).toEqual([{ possible: false, reason: 'AncestryUnknown' }]);
    // A row whose walk the store did not finish within the bounds all rows share is not known in full: AncestryUnknown,
    // never TooManyUnconfirmedAncestors for a walk within the limits; one already beyond them keeps that reason.
    context.store.mempool.get(context.parent)!.unknownParents = false;
    expect(await history()).toEqual([{ possible: true }]);
    const read = context.store.speedUpParents.bind(context.store);
    const unfinished = (found?: Map<string, MempoolAncestor>) =>
      jest.spyOn(context.store, 'speedUpParents').mockImplementationOnce(async (...args) => {
        const answer = await read(...args);
        return {
          ...answer,
          ancestors: found ? new Map([[context.parent, found]]) : answer.ancestors,
          cutOff: [context.parent],
        };
      });
    const within = unfinished();
    expect(await history()).toEqual([{ possible: false, reason: 'AncestryUnknown' }]);
    within.mockRestore();
    const beyond = new Map(
      Array.from({ length: 25 }, (_, index) => {
        const id = index.toString(16).padStart(64, '0');
        const ancestor: MempoolAncestor = { txid: id, fee: 100, vsize: 100, parents: [], unknownParents: false };
        return [id, ancestor] as [string, MempoolAncestor];
      }),
    );
    const already = unfinished(beyond);
    expect(await history()).toEqual([{ possible: false, reason: 'TooManyUnconfirmedAncestors' }]);
    already.mockRestore();
    context.store.mempool.get(context.parent)!.unknownParents = true;
    // Confirmed and outgoing rows are not read: their answer needs no ancestors.
    context.store.ancestorReads.length = 0;
    await history([
      { ...entry, txid: 'c'.repeat(64), confirmed: true, height: 100 },
      { ...entry, txid: 'd'.repeat(64), direction: 'outgoing' },
    ]);
    expect(context.store.ancestorReads).toEqual([]);
  });

  it('answers an earlier refusal of a history row left unfinished by the shared bounds before AncestryUnknown', async () => {
    const context = incoming();
    const entry: HistoryView = {
      txid: context.parent,
      confirmed: false,
      height: null,
      time: null,
      confirmations: 0,
      netAmount: 30_000,
      fee: 0,
      direction: 'incoming',
    };
    const unspent: UtxoView = {
      txid: context.parent,
      vout: 0,
      value: 30_000,
      address: RECEIVE,
      confirmed: false,
      height: null,
      confirmations: 0,
    };
    const read = context.store.speedUpParents.bind(context.store);
    // The store did not finish the walk of the row within the bounds all rows share (`cutOff`), and may name it stale.
    const cutOff = (stale: string[]) =>
      jest.spyOn(context.store, 'speedUpParents').mockImplementationOnce(async (...args) => {
        const answer = await read(...args);
        return { ...answer, stale, cutOff: [context.parent] };
      });
    const reason = async (utxos: UtxoView[]) =>
      (
        context.service
          .historyWithSpeedUp(
            { history: [entry], utxos },
            [],
            await context.service.speedUpParents(REGTEST, { history: [entry] }),
          )
          .history.map((row) => (row as HistorySpeedUpView).speedUp)[0] as { reason?: string }
      ).reason;
    // Cut off alone: AncestryUnknown.
    cutOff([]);
    expect(await reason([unspent])).toBe('AncestryUnknown');
    // Cut off, and no unspent output of it is left: OutputAlreadySpent, as the route answers first.
    cutOff([]);
    expect(await reason([])).toBe('OutputAlreadySpent');
    // Cut off, and an out-of-date version of a payment: ParentReplaced, before OutputAlreadySpent too.
    cutOff([context.parent]);
    expect(await reason([unspent])).toBe('ParentReplaced');
    cutOff([context.parent]);
    expect(await reason([])).toBe('ParentReplaced');
  });
});

describe('speedUp of the history rows with what the incoming route reads', () => {
  const entry = (txid: string): HistoryView => ({
    txid,
    confirmed: false,
    height: null,
    time: null,
    confirmations: 0,
    netAmount: 1,
    fee: 1,
    direction: 'incoming',
  });
  const utxo = (txid: string): UtxoView => ({
    txid,
    vout: 0,
    value: 1,
    address: RECEIVE,
    confirmed: false,
    height: null,
    confirmations: 0,
  });

  it('answers ParentReplaced, OutputAlreadySpent, TooManyUnconfirmedAncestors and AncestryUnknown in the order of the route', () => {
    const rows = historyWithSpeedUp(
      ['1', '2', '3', '4', '5', '6', '7'].map(entry),
      [],
      [utxo('1'), utxo('3'), utxo('4'), utxo('6'), utxo('7')],
      {
        stale: new Set(['1', '2']),
        tooManyAncestors: new Set(['1', '5', '6', '7']),
        ancestryUnknown: new Set(['1', '2', '3', '5', '6']),
      },
    );
    expect(rows.map((row) => [row.txid, row.speedUp])).toEqual([
      ['1', { possible: false, reason: 'ParentReplaced' }],
      ['2', { possible: false, reason: 'ParentReplaced' }],
      ['3', { possible: false, reason: 'AncestryUnknown' }],
      ['4', { possible: true }],
      ['5', { possible: false, reason: 'OutputAlreadySpent' }],
      ['6', { possible: false, reason: 'TooManyUnconfirmedAncestors' }],
      ['7', { possible: false, reason: 'TooManyUnconfirmedAncestors' }],
    ]);
  });
});
