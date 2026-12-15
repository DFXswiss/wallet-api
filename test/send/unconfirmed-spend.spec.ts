import { HttpException } from '@nestjs/common';
import {
  BudgetedUtxo,
  MAX_PACKAGE_FEE_ROUNDS,
  selectWithPackageFee,
  withoutUnknownAncestry,
} from '../../src/bitcoin/bitcoin-send.service';
import { compareUtxos, selectCoins } from '../../src/bitcoin/coin-selection';
import {
  MAX_ANCESTOR_COUNT,
  MAX_ANCESTOR_VSIZE,
  MempoolAncestor,
  packageFeeDeficit,
} from '../../src/bitcoin/package-fee';
import { walletCodeAsync } from '../bitcoin-fixtures';
import { ACCOUNT, CHANGE, RECEIVE, prepareDto, sendSetup, signedHex } from './send.fixtures';

const REGTEST = 'BitcoinRegtest';

function code(run: () => unknown): { status: number; code: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof HttpException) {
      return { status: error.getStatus(), code: (error.getResponse() as { code: string }).code };
    }
    throw error;
  }
  throw new Error('expected an error');
}

const ancestor = (txid: string, fee: number | null, vsize: number, parents: string[] = []): MempoolAncestor => ({
  txid,
  fee,
  vsize,
  parents,
});
const mempool = (...entries: MempoolAncestor[]) => new Map(entries.map((entry) => [entry.txid, entry]));

describe('the fee a payment adds for its unconfirmed ancestors (child pays for parent)', () => {
  it('adds what a parent below the fee rate lacks, rounded up', () => {
    // A parent of 200 vB paying 1 sat/vB; the payment at 5 sat/vB must add 4 sat/vB for it.
    expect(packageFeeDeficit(mempool(ancestor('p', 200, 200)), 141, 5)).toEqual({
      fee: 800,
      ancestorCount: 1,
      ancestorVsize: 200,
    });
  });

  it('adds nothing for a parent that already pays the fee rate or more', () => {
    expect(packageFeeDeficit(mempool(ancestor('p', 1_000, 200)), 141, 5)).toEqual({
      fee: 0,
      ancestorCount: 1,
      ancestorVsize: 0,
    });
    expect(packageFeeDeficit(mempool(ancestor('p', 5_000, 200)), 141, 5).fee).toBe(0);
  });

  it('lets a parent that pays above the rate carry its own low grandparent, but not another parent', () => {
    // g (1 sat/vB) <- p (9 sat/vB): together 5 sat/vB, so they are mined without the payment. q pays 1 sat/vB alone.
    const entries = mempool(ancestor('g', 100, 100), ancestor('p', 900, 100, ['g']), ancestor('q', 100, 100));
    expect(packageFeeDeficit(entries, 141, 5)).toEqual({ fee: 400, ancestorCount: 3, ancestorVsize: 100 });
  });

  it('never lets the surplus of a high-fee ancestor that miners take alone pay for a low-fee one behind it', () => {
    // Review 1, defect 1: Y 100 vB at 100 sat/vB; X spends Y, 100 vB at 1 sat/vB; the payment at 10 sat/vB. Miners
    // take Y alone; X stays and lacks 9 sat/vB × 100 vB.
    const entries = mempool(ancestor('y', 10_000, 100), ancestor('x', 100, 100, ['y']));
    expect(packageFeeDeficit(entries, 110, 10)).toEqual({ fee: 900, ancestorCount: 2, ancestorVsize: 100 });
    // Scored again after each set taken: z (20 sat/vB) behind y is taken next, x still stays.
    const more = mempool(ancestor('y', 10_000, 100), ancestor('z', 2_000, 100, ['y']), ancestor('x', 100, 100, ['y']));
    expect(packageFeeDeficit(more, 110, 10)).toEqual({ fee: 900, ancestorCount: 3, ancestorVsize: 100 });
  });

  it('rounds the deficit at a fractional rate up in whole 0.1 sat/vB steps, as feeForVsize and the device do', () => {
    // 0.5 sat/vB over a 141 vB parent paying nothing: ceil(70.5) = 71.
    expect(packageFeeDeficit(mempool(ancestor('p', 0, 141)), 110, 0.5)).toEqual({
      fee: 71,
      ancestorCount: 1,
      ancestorVsize: 141,
    });
    // 2.3 sat/vB over 100 vB paying 100 sat: 230 − 100 = 130 (2.3 × 100 is 229.99999999999997 in floating point).
    expect(packageFeeDeficit(mempool(ancestor('p', 100, 100)), 110, 2.3).fee).toBe(130);
    // 1.1 × 100 is 110.00000000000001 in floating point: a plain Math.ceil would ask 111 sat, the steps ask 110.
    expect(1.1 * 100).toBeGreaterThan(110);
    expect(packageFeeDeficit(mempool(ancestor('p', 0, 100)), 110, 1.1).fee).toBe(110);
    // A parent at exactly the fractional rate (0.3 × 141 = 42.3 → 43 sat paid) needs nothing; one sat less needs one.
    expect(packageFeeDeficit(mempool(ancestor('p', 43, 141)), 110, 0.3)).toEqual({
      fee: 0,
      ancestorCount: 1,
      ancestorVsize: 0,
    });
    expect(packageFeeDeficit(mempool(ancestor('p', 42, 141)), 110, 0.3).fee).toBe(1);
  });

  it('pays for the whole chain when the ancestors together are below the rate', () => {
    const entries = mempool(ancestor('g', 100, 100), ancestor('p', 200, 100, ['g']));
    expect(packageFeeDeficit(entries, 141, 5)).toEqual({ fee: 700, ancestorCount: 2, ancestorVsize: 200 });
  });

  it('counts an ancestor of unknown fee with 0', () => {
    expect(packageFeeDeficit(mempool(ancestor('p', null, 150)), 141, 2).fee).toBe(300);
  });

  it('refuses more than 25 transactions or 101 kvB in the ancestor set', () => {
    const chain = Array.from({ length: MAX_ANCESTOR_COUNT }, (_, index) =>
      ancestor(`t${index}`, 10_000, 100, index > 0 ? [`t${index - 1}`] : []),
    );
    // 24 ancestors and the payment: within the limit.
    expect(packageFeeDeficit(mempool(...chain.slice(0, MAX_ANCESTOR_COUNT - 1)), 141, 1).ancestorCount).toBe(24);
    expect(code(() => packageFeeDeficit(mempool(...chain), 141, 1))).toEqual({
      status: 422,
      code: 'TooManyUnconfirmedAncestors',
    });
    expect(code(() => packageFeeDeficit(mempool(ancestor('big', 1e9, MAX_ANCESTOR_VSIZE - 140)), 141, 1))).toEqual({
      status: 422,
      code: 'TooManyUnconfirmedAncestors',
    });
    expect(packageFeeDeficit(mempool(ancestor('big', 1e9, MAX_ANCESTOR_VSIZE - 141)), 141, 1).fee).toBe(0);
  });
});

describe('coin selection with unconfirmed outputs', () => {
  const utxo = (value: number, id: string, confirmed: boolean): BudgetedUtxo => ({
    txid: id.repeat(64),
    vout: 0,
    value,
    address: RECEIVE,
    confirmed,
    previousBytes: 200,
  });
  const request = { amount: 40_000, feeRate: 2, destinationScriptLength: 22, destinationDust: 294 };

  it('orders confirmed outputs before unconfirmed ones, larger first within each', () => {
    const sorted = [utxo(90_000, 'a', false), utxo(50_000, 'b', true), utxo(60_000, 'c', true)].sort(compareUtxos);
    expect(sorted.map((each) => each.value)).toEqual([60_000, 50_000, 90_000]);
  });

  it('spends a confirmed output when it pays, even if an unconfirmed one is larger', async () => {
    const read: string[][] = [];
    const result = await selectWithPackageFee(
      [utxo(90_000, 'a', false), utxo(50_000, 'b', true)],
      request,
      async (t) => {
        read.push(t);
        return new Map();
      },
    );
    expect(result.selection.inputs.map((input) => input.value)).toEqual([50_000]);
    expect(result.packageFee).toBeNull();
    expect(read).toEqual([]);
  });

  it('adds unconfirmed outputs when the confirmed ones do not pay, and their parents’ deficit to the fee', async () => {
    const parent = 'a'.repeat(64);
    const result = await selectWithPackageFee(
      [utxo(30_000, 'a', false), utxo(20_000, 'b', true)],
      { ...request, feeRate: 5 },
      async () => mempool(ancestor(parent, 200, 200)),
    );
    expect(result.selection.inputs.map((input) => input.value)).toEqual([20_000, 30_000]);
    // 2 inputs with change: 209 vB at 5 sat/vB, plus 4 sat/vB for the parent's 200 vB.
    expect(result.selection.vsize).toBe(209);
    expect(result.packageFee).toEqual({ fee: 800, ancestorCount: 1, ancestorVsize: 200 });
    expect(result.selection.fee).toBe(209 * 5 + 800);
    expect(result.selection.change).toBe(50_000 - 40_000 - 209 * 5 - 800);
  });

  it('takes one more input when the deficit makes the first ones too few', async () => {
    // Without the deficit 41,000 + fee fits; with 2,000 sat for the parent it needs the second unconfirmed output.
    const ancestors = mempool(ancestor('a'.repeat(64), 0, 1_000), ancestor('b'.repeat(64), 1_000_000, 100));
    const result = await selectWithPackageFee(
      [utxo(41_000, 'a', false), utxo(10_000, 'b', false)],
      request,
      async (txids) => mempool(...txids.map((txid) => ancestors.get(txid) as MempoolAncestor)),
    );
    expect(result.selection.inputs.map((input) => input.value)).toEqual([41_000, 10_000]);
    expect(result.packageFee?.fee).toBe(2_000);
    expect(result.selection.fee).toBe(result.selection.vsize * 2 + 2_000);
  });

  it('sends everything with the deficit taken from the amount', async () => {
    const result = await selectWithPackageFee([utxo(38_181, 'a', false)], { ...request, amount: 'max' }, async () =>
      mempool(ancestor('a'.repeat(64), 141, 141)),
    );
    expect(result.packageFee?.fee).toBe(141);
    expect(result.selection.fee).toBe(110 * 2 + 141);
    expect(result.selection.amount).toBe(38_181 - 110 * 2 - 141);
  });

  it('pays with inputs whose deficit drops when one more is added, instead of flipping to InsufficientFunds', async () => {
    // Review 1, defect 2: X (1000 vB, fee 0) holds 41,000 sat of the wallet; Z spends X (100 vB, fee 100,000) and
    // holds 10,000 sat. X alone needs 2,000 sat for X; with Z, miners take X and Z without the payment, so nothing.
    const x = 'a'.repeat(64);
    const z = 'b'.repeat(64);
    const all = mempool(ancestor(x, 0, 1_000), ancestor(z, 100_000, 100, [x]));
    const closure = async (txids: string[]) => {
      const found = new Map<string, MempoolAncestor>();
      const queue = [...txids];
      while (queue.length > 0) {
        const next = all.get(queue.pop() as string) as MempoolAncestor;
        found.set(next.txid, next);
        queue.push(...next.parents);
      }
      return found;
    };
    const result = await selectWithPackageFee([utxo(41_000, 'a', false), utxo(10_000, 'b', false)], request, closure);
    expect(result.selection.inputs.map((input) => input.value)).toEqual([41_000, 10_000]);
    expect(result.packageFee).toEqual({ fee: 0, ancestorCount: 2, ancestorVsize: 0 });
    // The fee matches the inputs: the rate for 2 inputs with change, nothing more.
    expect(result.selection).toMatchObject({ vsize: 209, fee: 418, change: 51_000 - 40_000 - 418 });
  });

  it('answers InsufficientFunds when the deficit is more than the balance can pay', async () => {
    expect(
      await walletCodeAsync(() =>
        selectWithPackageFee([utxo(41_000, 'a', false)], request, async () =>
          mempool(ancestor('a'.repeat(64), 0, 1_000)),
        ),
      ),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
  });

  it('gives up with InsufficientFunds when the deficit still grows after MAX_PACKAGE_FEE_ROUNDS rounds', async () => {
    // A stub whose ancestors lack more every time they are read: the fee never settles, so prepare refuses instead of
    // paying a fee that does not match the inputs.
    let reads = 0;
    const growing = async () => {
      reads++;
      return mempool(ancestor('a'.repeat(64), 0, 100 * reads));
    };
    expect(await walletCodeAsync(() => selectWithPackageFee([utxo(1_000_000, 'a', false)], request, growing))).toEqual({
      status: 422,
      code: 'InsufficientFunds',
    });
    expect(reads).toBe(MAX_PACKAGE_FEE_ROUNDS);
  });

  it('keeps the selection of confirmed outputs as before (no extra fee)', () => {
    const coins = [utxo(50_000, 'b', true), utxo(60_000, 'c', true)];
    expect(selectCoins({ ...request, utxos: coins }).fee).toBe(
      selectCoins({ ...request, utxos: coins, extraFee: 0 }).fee,
    );
  });
});

describe('prepare from unconfirmed outputs (the refund of a cancelled payment)', () => {
  function unconfirmedOnly(parentFee: number | null, parentVsize = 141) {
    const context = sendSetup();
    // The whole balance is the unconfirmed output of a cancellation, as in the reported case.
    const refund = context.store.fund(38_181, 'a', RECEIVE, false);
    context.store.mempool.set(refund.txid, ancestor(refund.txid, parentFee, parentVsize));
    context.store.synced(CHANGE);
    return { ...context, refund };
  }

  it('sends from an unconfirmed output when asked, and the parent paying the rate adds nothing', async () => {
    const { service, store, refund } = unconfirmedOnly(1_000);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true }));
    expect(prepared.inputs).toEqual([{ txid: refund.txid, vout: 0, value: 38_181, address: RECEIVE }]);
    expect(prepared).toMatchObject({ fee: 282, vsize: 141, feeRate: 2 });
    expect(prepared.packageFee).toEqual({ fee: 0, ancestorCount: 1, ancestorVsize: 0 });
    // Once to check that its chain is known, once for the fee of the selection.
    expect(store.ancestorReads).toEqual([[refund.txid], [refund.txid]]);
    // It can be signed and queued like any payment.
    await expect(
      service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, transactionHex: signedHex(prepared) }),
    ).resolves.toMatchObject({ body: { status: 'broadcast' } });
  });

  it('sends everything from an unconfirmed output', async () => {
    const { service } = unconfirmedOnly(1_000);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max', includeUnconfirmed: true }));
    expect(prepared).toMatchObject({ amount: 38_181 - 220, fee: 220, change: 0, packageFee: { fee: 0 } });
  });

  it('adds the deficit of a parent below the rate to the fee and reports it', async () => {
    // The parent: 141 vB at 1 sat/vB; the payment at 2 sat/vB pays 1 sat/vB more for it.
    const { service, store } = unconfirmedOnly(141);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true }));
    expect(prepared).toMatchObject({ vsize: 141, feeRate: 2, fee: 282 + 141, change: 38_181 - 30_000 - 282 - 141 });
    expect(prepared.packageFee).toEqual({ fee: 141, ancestorCount: 1, ancestorVsize: 141 });
    // The package (parent and payment) pays the chosen rate.
    expect((141 + prepared.fee) / (141 + prepared.vsize)).toBeGreaterThanOrEqual(2);
    expect(store.prepared.get(prepared.prepareId)?.fee).toBe(String(282 + 141));
  });

  it('prefers a confirmed output that pays and leaves the unconfirmed one alone', async () => {
    const { service, store, refund } = unconfirmedOnly(141);
    const confirmed = store.fund(50_000, 'b', RECEIVE, true);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true }));
    expect(prepared.inputs.map((input) => input.txid)).toEqual([confirmed.txid]);
    expect(prepared.inputs.map((input) => input.txid)).not.toContain(refund.txid);
    expect(prepared.packageFee).toBeUndefined();
    expect(prepared.fee).toBe(282);
  });

  it('refuses a payment beyond the ancestor limits with a code of its own', async () => {
    const { service, store, refund } = unconfirmedOnly(10_000);
    let child = refund.txid;
    for (let index = 0; index < MAX_ANCESTOR_COUNT; index++) {
      const parent = index.toString(16).padStart(64, 'e');
      store.mempool.set(child, ancestor(child, 10_000, 141, [parent]));
      store.mempool.set(parent, ancestor(parent, 10_000, 141));
      child = parent;
    }
    expect(
      await walletCodeAsync(() =>
        service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true })),
      ),
    ).toEqual({ status: 422, code: 'TooManyUnconfirmedAncestors' });
  });

  it('reports no packageFee when the output is unconfirmed but no unconfirmed ancestor is stored', async () => {
    // Review 1 of packages#346: btc_utxo still says unconfirmed, btc_transaction already has the block (or no row).
    const { service, store, refund } = unconfirmedOnly(10_000);
    store.mempool.delete(refund.txid);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true }));
    expect(prepared.inputs.map((input) => input.txid)).toEqual([refund.txid]);
    expect(prepared).toMatchObject({ fee: 282, vsize: 141 });
    expect(prepared).not.toHaveProperty('packageFee');
  });

  it('never spends an output whose unconfirmed ancestry has parents the sync service never stored', async () => {
    // Review 1, defect 3: an incoming payment whose sender's transaction spends unconfirmed outputs that touch no
    // wallet address. Neither their fee nor the chain limits can be known, so it waits for its confirmation.
    const { service, store, refund } = unconfirmedOnly(10_000);
    store.mempool.set(refund.txid, { ...ancestor(refund.txid, 10_000, 141), unknownParents: true });
    expect(
      await walletCodeAsync(() =>
        service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true })),
      ),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
    // Also when it is only an ancestor of the output; an unconfirmed output with a known chain is still spent.
    const known = store.fund(60_000, 'c', RECEIVE, false);
    store.mempool.set(known.txid, ancestor(known.txid, 10_000, 141));
    const behind = store.fund(70_000, 'd', RECEIVE, false);
    store.mempool.set(behind.txid, ancestor(behind.txid, 10_000, 141, [refund.txid]));
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '30000', includeUnconfirmed: true }));
    expect(prepared.inputs.map((input) => input.txid)).toEqual([known.txid]);
  });
});

describe('a fee above the amount because the payment also pays for an unconfirmed parent', () => {
  // The case of 15.12.2026, 16:05 UTC: the only coin of the wallet is the change of its own sale, 27,687 sats of a
  // parent of 142 vB that paid 43 sats (0.3 sat/vB), and 1000 sats are sent.
  function changeOfASale() {
    const context = sendSetup();
    const change = context.store.fund(27_687, 'a', RECEIVE, false);
    context.store.mempool.set(change.txid, ancestor(change.txid, 43, 142));
    context.store.synced(CHANGE);
    return context;
  }

  async function refusal(run: () => Promise<unknown>): Promise<Record<string, unknown>> {
    try {
      await run();
    } catch (error) {
      if (error instanceof HttpException) return error.getResponse() as Record<string, unknown>;
      throw error;
    }
    throw new Error('expected an error');
  }

  it('names the share for the parent and says what helps', async () => {
    const { service } = changeOfASale();
    // 4 sat/vB: 141 vB × 4 = 564 sats for the payment and 142 × 4 − 43 = 525 for the parent, 1089 > 1000.
    const body = await refusal(() =>
      service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '1000', feeRateSatPerVb: 4, includeUnconfirmed: true })),
    );
    expect(body).toMatchObject({
      statusCode: 422,
      code: 'FeeExceedsAmount',
      message: 'FeeExceedsAmount',
      retryable: false,
      packageFee: 525,
      userMessage:
        'The network fee would be higher than the amount, because it also pays for an incoming payment that is not confirmed yet. Choose a lower fee, wait for the confirmation, or send a larger amount.',
    });
  });

  it('prepares the same payment at a lower fee rate', async () => {
    const { service } = changeOfASale();
    // 1 sat/vB: 141 + (142 − 43) = 240 sats.
    const prepared = await service.prepare(
      ACCOUNT,
      REGTEST,
      prepareDto({ amount: '1000', feeRateSatPerVb: 1, includeUnconfirmed: true }),
    );
    expect(prepared).toMatchObject({ amount: 1_000, fee: 240, packageFee: { fee: 99 } });
  });

  it('keeps the sentence of a fee that pays for the payment alone, with packageFee 0', async () => {
    const context = sendSetup();
    context.store.fund(100_000, 'b', RECEIVE, true);
    context.store.synced(CHANGE);
    const body = await refusal(() =>
      context.service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '300', feeRateSatPerVb: 5 })),
    );
    expect(body).toMatchObject({
      code: 'FeeExceedsAmount',
      packageFee: 0,
      userMessage: 'The network fee would be higher than the amount.',
    });
  });
});

describe('leaving out outputs of an unknown unconfirmed ancestry', () => {
  const utxo = (id: string, confirmed: boolean): BudgetedUtxo => ({
    txid: id.repeat(64),
    vout: 0,
    value: 50_000,
    address: RECEIVE,
    confirmed,
    previousBytes: 200,
  });

  it('keeps confirmed outputs unread and unconfirmed ones whose chain is known', async () => {
    const reads: string[][] = [];
    const unknown = 'b'.repeat(64);
    const kept = await withoutUnknownAncestry(
      [utxo('a', true), utxo('b', false), utxo('c', false), utxo('c', false)],
      async (txids) => {
        reads.push(txids);
        return mempool({ ...ancestor(txids[0], 100, 100), unknownParents: txids[0] === unknown });
      },
    );
    expect(kept.map((each) => each.txid[0])).toEqual(['a', 'c', 'c']);
    // One walk per distinct unconfirmed transaction.
    expect(reads).toEqual([['b'.repeat(64)], ['c'.repeat(64)]]);
  });
});
