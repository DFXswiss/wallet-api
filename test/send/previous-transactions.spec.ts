import { HttpException } from '@nestjs/common';
import * as btc from '@scure/btc-signer';
import {
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
  MAX_SPENDABLE_OUTPUTS_READ,
  PSBT_BYTES_PER_INPUT,
  PSBT_FIXED_BYTES,
} from '../../src/bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { BudgetedUtxo, selectWithinPreviousBytes } from '../../src/bitcoin/bitcoin-send.service';
import {
  CoinSelection,
  CoinSelectionRequest,
  MAX_INPUTS,
  SelectableUtxo,
  selectCoins,
} from '../../src/bitcoin/coin-selection';
import * as coinSelection from '../../src/bitcoin/coin-selection';
import { walletError } from '../../src/common/wallet-error';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../../src/bitcoin/psbt-builder';
import {
  MAX_PREVIOUS_TRANSACTION_BYTES,
  MAX_PSBT_BASE64_LENGTH,
  MAX_RAW_TRANSACTION_BYTES,
  parseRawTransaction,
} from '../../src/bitcoin/raw-transaction';
import { txid, walletCode, walletCodeAsync } from '../bitcoin-fixtures';
import { ACCOUNT, CHANGE, RECEIVE, deviceSign, prepareDto, previousTransaction, sendSetup } from './send.fixtures';

// The previous transactions of prepare (the PSBT's `nonWitnessUtxo`) come from `btc_transaction`, stored by the sync
// service without witness. The bound on the bytes the PSBT carries stays as before.

const REGTEST = 'BitcoinRegtest';
const script = (address: string) => decodeWalletAddress(BITCOIN_NETWORKS.BitcoinRegtest, address).script;

/** A previous transaction paying `value` to each of `addresses` after `dummies` 1,000-sat outputs. */
function shared(value: number, byte: string, addresses: string[], dummies: number) {
  const raw = serializeWithoutWitness(
    [{ txid: txid(byte), vout: 0 }],
    [
      ...Array.from({ length: dummies }, () => ({ value: 1_000, script: script(CHANGE) })),
      ...addresses.map((address) => ({ value, script: script(address) })),
    ],
    FINAL_SEQUENCE,
  );
  return { raw, id: txidFromSerialization(raw), vout: (index: number) => dummies + index };
}

/** The most dummy outputs whose previous transaction still fits the total bound. */
const DUMMIES_AT_BOUND = Math.floor((MAX_PREVIOUS_TRANSACTIONS_BYTES - 84) / 31);

function withLarge(value: number, byte: string, address: string, dummies: number) {
  const context = sendSetup();
  context.store.synced(RECEIVE, CHANGE);
  const add = (v: number, b: string, a: string, d: number) => {
    const tx = shared(v, b, [a], d);
    context.store.addOutput(tx.raw.toString('hex'), tx.id, tx.vout(0), v, a);
    return { ...tx, size: tx.raw.length };
  };
  return { ...context, add, first: add(value, byte, address, dummies) };
}

describe('prepare puts the stored previous transactions into the PSBT', () => {
  it('carries nonWitnessUtxo next to witnessUtxo on every input', async () => {
    const { service, store } = sendSetup();
    store.fund(100_000, 'a');
    store.fund(50_000, 'b', CHANGE);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max' }));
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    expect(psbt.inputsLength).toBe(2);
    prepared.inputs.forEach((input, index) => {
      const psbtInput = psbt.getInput(index);
      const previous = Buffer.from(
        btc.RawTx.encode(psbtInput.nonWitnessUtxo as NonNullable<typeof psbtInput.nonWitnessUtxo>),
      );
      expect(previous.toString('hex')).toBe(store.transactions.get(input.txid));
      expect(txidFromSerialization(previous)).toBe(input.txid);
    });
  });

  it('reads a previous transaction once when two inputs spend it, and the device can sign', async () => {
    const { service, store } = sendSetup();
    const tx = shared(30_000, 'd', [RECEIVE, CHANGE], 0);
    store.addOutput(tx.raw.toString('hex'), tx.id, 0, 30_000, RECEIVE);
    store.addOutput(tx.raw.toString('hex'), tx.id, 1, 30_000, CHANGE);
    const reads: string[][] = [];
    const original = store.underSpendLock.bind(store);
    jest.spyOn(store, 'underSpendLock').mockImplementation((blockchain, account, work) =>
      original(blockchain, account, async (spend) => {
        const read = spend.previousTransactions.bind(spend);
        spend.previousTransactions = async (txids) => {
          reads.push([...txids]);
          return read(txids);
        };
        return work(spend);
      }),
    );
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max' }));
    expect(prepared.inputs.map((input) => input.vout).sort()).toEqual([0, 1]);
    expect(reads).toEqual([[tx.id]]);
    expect(
      Buffer.from(
        deviceSign(
          prepared.psbt,
          prepared.inputs.map((input) => input.address),
        ).extract(),
      ).length,
    ).toBeGreaterThan(0);
  });

  it('embeds a segwit previous transaction without its witness, under its txid', async () => {
    const legacy = previousTransaction(100_000, '7', RECEIVE);
    const id = txidFromSerialization(legacy);
    const segwit = Buffer.concat([
      legacy.subarray(0, 4),
      Buffer.from([0x00, 0x01]),
      legacy.subarray(4, legacy.length - 4),
      Buffer.from([0x01, 0x03, 0xaa, 0xbb, 0xcc]),
      legacy.subarray(legacy.length - 4),
    ]);
    const { service, store } = sendSetup();
    store.synced(CHANGE);
    store.addOutput(segwit.toString('hex'), id, 0, 100_000, RECEIVE);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto());
    const previous = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64'))).getInput(
      0,
    ).nonWitnessUtxo;
    expect(Buffer.from(btc.RawTx.encode(previous as NonNullable<typeof previous>)).equals(legacy)).toBe(true);
  });
});

/**
 * The selection of develop (61b2b3c) as a reference: select, and while the previous transactions of the inputs exceed
 * the bound, leave out the input with the largest one and select again (one selection per output left out).
 */
function developLoop(
  utxos: BudgetedUtxo[],
  request: Omit<CoinSelectionRequest, 'utxos'>,
  budget = MAX_PREVIOUS_TRANSACTIONS_BYTES,
): { selection: CoinSelection; oversized: number } {
  const excluded = new Set<SelectableUtxo>();
  for (;;) {
    let selection: CoinSelection;
    try {
      selection = selectCoins({ ...request, utxos: utxos.filter((item) => !excluded.has(item)) });
    } catch (error) {
      if (excluded.size > 0 && error instanceof HttpException && error.getStatus() === 422) {
        throw walletError(422, 'PsbtTooLarge');
      }
      throw error;
    }
    const inputs = selection.inputs as BudgetedUtxo[];
    if (inputs.reduce((sum, input) => sum + input.previousBytes, 0) <= budget) {
      return { selection, oversized: excluded.size };
    }
    excluded.add(inputs.reduce((largest, input) => (input.previousBytes > largest.previousBytes ? input : largest)));
  }
}

describe('selection within the bound', () => {
  const utxo = (byte: string, value: number, previousBytes: number): BudgetedUtxo => ({
    txid: txid(byte),
    vout: 0,
    value,
    address: RECEIVE,
    confirmed: true,
    previousBytes,
  });
  const request = (amount: number | 'max') => ({
    amount,
    feeRate: 1,
    destinationScriptLength: 22,
    destinationDust: 294,
  });
  const select = (utxos: BudgetedUtxo[], amount: number | 'max', budget = 1_000) => {
    const run = () => selectWithinPreviousBytes(utxos, request(amount), budget);
    try {
      const { selection, oversized } = run();
      return { inputs: selection.inputs.map((input) => input.txid[0]), oversized };
    } catch {
      return walletCode(run);
    }
  };

  it('selects exactly as before while the previous transactions fit', () => {
    const utxos = [utxo('a', 5_000, 100), utxo('b', 20_000, 100), utxo('c', 10_000, 100), utxo('d', 50, 0)];
    for (const amount of [1_000, 15_000, 25_000, 'max'] as const) {
      const before = selectCoins({ ...request(amount), utxos });
      const { selection, oversized } = selectWithinPreviousBytes(utxos, request(amount), 1_000);
      expect(selection).toEqual(before);
      expect(oversized).toBe(0);
    }
  });

  it('pays a fixed amount largest first and counts only the outputs left out before its last input', () => {
    // b does not fit after a; c still does. e, left out after the last input, is not counted.
    const utxos = [utxo('a', 30_000, 600), utxo('b', 20_000, 600), utxo('c', 10_000, 300), utxo('e', 5_000, 900)];
    expect(select(utxos, 35_000)).toEqual({ inputs: ['a', 'c'], oversized: 1 });
    expect(select(utxos, 20_000)).toEqual({ inputs: ['a'], oversized: 0 });
    expect(select(utxos, 60_000)).toEqual({ status: 422, code: 'PsbtTooLarge' });
    expect(select(utxos, 70_000, 10_000)).toEqual({ status: 422, code: 'InsufficientFunds' });
  });

  it('pays a fixed amount from light previous transactions when large outputs with heavy ones use up the bound', () => {
    // Six 20,000-sat outputs of a 99.9 kB transaction take 599.4 kB; leaving out the heaviest selected input one at a
    // time pays with 5 heavy and 21 light outputs, as the loop of develop did.
    const heavy = Array.from({ length: 6 }, (_, vout) => ({ ...utxo('a', 20_000, 99_900), vout }));
    const light = Array.from({ length: 100 }, (_, vout) => ({ ...utxo('b', 10_000, 225), vout }));
    const { selection, oversized } = selectWithinPreviousBytes([...heavy, ...light], request(300_000));
    expect(selection.inputs).toHaveLength(26);
    expect(selection.inputs.filter((input) => input.value === 20_000)).toHaveLength(5);
    expect(selection.amount).toBe(300_000);
    expect(oversized).toBe(1);
    expect(developLoop([...heavy, ...light], request(300_000))).toEqual({ selection, oversized });
    // The 1,120,000 sats would pay 1,095,000, but the 1,100,000 sats that fit the bound cannot.
    expect(walletCode(() => selectWithinPreviousBytes([...heavy, ...light], request(1_095_000)))).toEqual({
      status: 422,
      code: 'PsbtTooLarge',
    });
  });

  it('sends the maximum from the lightest previous transactions, larger value first among equals', () => {
    const utxos = [utxo('a', 30_000, 600), utxo('b', 20_000, 400), utxo('c', 10_000, 400), utxo('d', 5_000, 300)];
    expect(select(utxos, 'max')).toEqual({ inputs: ['b', 'd'], oversized: 2 });
    expect(select(utxos, 'max', 100)).toEqual({ status: 422, code: 'PsbtTooLarge' });
  });

  it('spends no budget on uneconomical outputs and passes other errors on', () => {
    const utxos = [utxo('a', 10_000, 500), utxo('b', 68, 900), utxo('c', 9_000, 600)];
    expect(selectWithinPreviousBytes(utxos, request('max'), 1_000)).toMatchObject({
      selection: { uneconomicalUtxos: 1, inputs: [{ txid: txid('a') }] },
      oversized: 1,
    });
    expect(() => selectWithinPreviousBytes([utxo('a', 10_000, 500)], { ...request(1_000), feeRate: 1.55 })).toThrow(
      'Coin selection received an invalid fee rate',
    );
    expect(() =>
      selectWithinPreviousBytes(
        [utxo('a', 10_000, 500), utxo('c', 9_000, 600)],
        { ...request(1_000), feeRate: 1.55 },
        1_000,
      ),
    ).toThrow('Coin selection received an invalid fee rate');
  });

  it('pays a fixed amount when heavy outputs above the wallet’s own and light dust from a third party both fill the bound', () => {
    // The wallet: 50 x 100,000 sats from 2,000-byte transactions. A third party: 2 x 100,001 sats from a 299.9 kB
    // transaction (first by value) and 320 x 300 sats from 1,900-byte transactions (first by size).
    const honest = Array.from({ length: 50 }, (_, index) => ({ ...utxo('c', 100_000, 2_000), vout: index }));
    const heavy = Array.from({ length: 2 }, (_, vout) => ({ ...utxo('a', 100_001, 299_900), vout }));
    const dust = Array.from({ length: 320 }, (_, index) => ({ ...utxo('b', 300, 1_900), vout: index }));
    const utxos = [...honest, ...heavy, ...dust];
    for (const [amount, inputs] of [
      [250_000, 3],
      [3_000_000, 31],
    ]) {
      const result = selectWithinPreviousBytes(utxos, request(amount));
      expect(result.selection.inputs).toHaveLength(inputs);
      expect(result.oversized).toBe(1);
      expect(result.selection.inputs.filter((input) => input.value === 300)).toHaveLength(0);
      expect(developLoop(utxos, request(amount))).toEqual(result);
    }
    // At 5 sat/vB the 300-sat outputs cost more to spend than they are worth: never selected, no budget used.
    const expensive = selectWithinPreviousBytes(utxos, { ...request(250_000), feeRate: 5 });
    expect(expensive.selection.uneconomicalUtxos).toBe(320);
    expect(expensive.selection.inputs.every((input) => input.value > 300)).toBe(true);
  });

  it('answers the selection’s own refusals of the amount and of too many inputs', () => {
    const heavy = Array.from({ length: 3 }, (_, vout) => ({ ...utxo('a', 10_000, 600), vout }));
    expect(select(heavy, 100)).toEqual({ status: 422, code: 'AmountBelowDust' });
    const small = Array.from({ length: 250 }, (_, vout) => ({ ...utxo('b', 1_000, 1), vout }));
    expect(select(small, 220_000)).toEqual({ status: 422, code: 'TooManyInputs' });
  });

  it('pays every amount the loop of develop paid, with the same inputs (random small wallets)', () => {
    // A fixed Park-Miller sequence: the same wallets in every run.
    let seed = 20_261_203;
    const random = (bound: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % bound;
    };
    let paid = 0;
    for (let round = 0; round < 2_000; round++) {
      const utxos = Array.from({ length: 1 + random(10) }, (_, vout) => ({
        ...utxo(random(2) === 0 ? 'a' : 'b', [50, 300, 1_000 + random(200_000)][random(3)], random(1_001)),
        vout,
      }));
      const total = utxos.reduce((sum, item) => sum + item.value, 0);
      const amount = random(5) === 0 ? 'max' : 294 + random(total);
      const req = { ...request(amount), feeRate: 1 + random(3) };
      let before: ReturnType<typeof developLoop>;
      try {
        before = developLoop(utxos, req, 1_000);
      } catch {
        continue;
      }
      paid++;
      const after = selectWithinPreviousBytes(utxos, req, 1_000);
      if (amount === 'max') {
        expect(after.selection.amount).toBeGreaterThanOrEqual(before.selection.amount);
      } else {
        expect(after).toEqual(before);
      }
    }
    expect(paid).toBeGreaterThan(500);
  });

  it('runs at most two selections over many outputs from large previous transactions', () => {
    const many = Array.from({ length: 12_000 }, (_, index) => ({
      ...utxo('a', 10_000, 93_000),
      vout: index,
    }));
    const selections = jest.spyOn(coinSelection, 'selectCoins');
    try {
      expect(walletCode(() => selectWithinPreviousBytes(many, request(1_000_000)))).toEqual({
        status: 422,
        code: 'PsbtTooLarge',
      });
      expect(selections.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(selections.mock.calls.length).toBeLessThanOrEqual(2);
      selections.mockClear();
      const { selection, oversized } = selectWithinPreviousBytes(many, request(50_000));
      expect(selection.inputs).toHaveLength(6);
      expect(oversized).toBe(0);
      expect(selections.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(selections.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      selections.mockRestore();
    }
  });
});

describe('previous transactions total bound', () => {
  it('accepts previous transactions up to the bound and refuses one byte group beyond it', async () => {
    expect(MAX_PREVIOUS_TRANSACTIONS_BYTES).toBe(600_000);
    const ok = withLarge(100_000, '1', RECEIVE, DUMMIES_AT_BOUND);
    expect(ok.first.size).toBeLessThanOrEqual(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    await expect(ok.service.prepare(ACCOUNT, REGTEST, prepareDto())).resolves.toMatchObject({
      inputs: [{ txid: ok.first.id }],
    });

    const refused = withLarge(100_000, '2', RECEIVE, DUMMIES_AT_BOUND + 1);
    expect(refused.first.size).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    expect(await walletCodeAsync(() => refused.service.prepare(ACCOUNT, REGTEST, prepareDto()))).toEqual({
      status: 422,
      code: 'PsbtTooLarge',
    });
    expect(refused.store.prepared.size).toBe(0);
  });

  it('sums the previous transactions of all inputs and leaves out the heaviest', async () => {
    const half = Math.ceil(DUMMIES_AT_BOUND / 2);
    const context = withLarge(60_000, '3', RECEIVE, half);
    const second = context.add(60_000, '4', CHANGE, half + 10);
    expect(context.first.size + second.size).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    const prepared = await context.service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max' }));
    expect(prepared).toMatchObject({ oversizedUtxos: 1, totalInput: 60_000, inputs: [{ txid: context.first.id }] });
    expect(
      await walletCodeAsync(() =>
        withLarge(60_000, '3', RECEIVE, half).service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '100000' })),
      ),
    ).toEqual({ status: 422, code: 'InsufficientFunds' });
  });

  it('answers 422 PsbtTooLarge when the outputs that fit cannot pay the amount', async () => {
    const half = Math.ceil(DUMMIES_AT_BOUND / 2);
    const context = withLarge(60_000, '3', RECEIVE, half);
    context.add(60_000, '4', CHANGE, half + 10);
    expect(
      await walletCodeAsync(() => context.service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '100000' }))),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    expect(context.store.prepared.size).toBe(0);
  });

  it('counts a previous transaction once for every input that spends it', async () => {
    const tx = shared(60_000, '8', [RECEIVE, CHANGE], Math.ceil(DUMMIES_AT_BOUND * 0.6));
    expect(tx.raw.length * 2).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    const { service, store } = sendSetup();
    store.addOutput(tx.raw.toString('hex'), tx.id, tx.vout(0), 60_000, RECEIVE);
    store.addOutput(tx.raw.toString('hex'), tx.id, tx.vout(1), 60_000, CHANGE);
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: 'max' }));
    expect(prepared).toMatchObject({ oversizedUtxos: 1 });
    expect(prepared.inputs).toHaveLength(1);
  });

  it('accepts a valid previous transaction larger than a submittable transaction', async () => {
    const context = withLarge(100_000, '5', RECEIVE, 14_500);
    expect(context.first.size).toBeGreaterThan(MAX_RAW_TRANSACTION_BYTES);
    const prepared = await context.service.prepare(ACCOUNT, REGTEST, prepareDto());
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    expect(psbt.getInput(0).nonWitnessUtxo?.outputs).toHaveLength(14_501);
  });

  it('keeps the largest allowed prepare submittable as a signed PSBT', async () => {
    const context = withLarge(100_000, '6', RECEIVE, DUMMIES_AT_BOUND);
    const prepared = await context.service.prepare(ACCOUNT, REGTEST, prepareDto());
    const signed = Buffer.from(
      deviceSign(
        prepared.psbt,
        prepared.inputs.map((input) => input.address),
        false,
      ).toPSBT(),
    ).toString('base64');
    expect(signed.length).toBeLessThanOrEqual(MAX_PSBT_BASE64_LENGTH);
    expect(Buffer.from(signed, 'base64').length).toBeLessThanOrEqual(
      context.first.size + prepared.inputs.length * PSBT_BYTES_PER_INPUT + PSBT_FIXED_BYTES,
    );
    await expect(
      context.service.submit(ACCOUNT, REGTEST, { prepareId: prepared.prepareId, psbt: signed }),
    ).resolves.toMatchObject({ httpStatus: 200, body: { txid: prepared.txid, alreadySubmitted: false } });
  });

  it('bounds a signed PSBT of the most inputs below the submit limit', () => {
    expect(MAX_PREVIOUS_TRANSACTIONS_BYTES + MAX_INPUTS * PSBT_BYTES_PER_INPUT + PSBT_FIXED_BYTES).toBeLessThanOrEqual(
      (MAX_PSBT_BASE64_LENGTH / 4) * 3,
    );
  });

  it('reads at most the largest outputs of the bound, without the unconfirmed ones unless asked', async () => {
    const { service, store } = sendSetup();
    store.synced(CHANGE);
    const count = MAX_SPENDABLE_OUTPUTS_READ + 5;
    const raw = serializeWithoutWitness(
      [{ txid: txid('e'), vout: 0 }],
      Array.from({ length: count }, (_, index) => ({ value: 1_000 + index, script: script(RECEIVE) })),
      FINAL_SEQUENCE,
    );
    for (let index = 0; index < count; index++) {
      store.addOutput(raw.toString('hex'), txidFromSerialization(raw), index, 1_000 + index, RECEIVE);
    }
    store.fund(1_000_000, 'f', RECEIVE, false);
    const reads: Array<[boolean, number, number]> = [];
    const original = store.underSpendLock.bind(store);
    jest.spyOn(store, 'underSpendLock').mockImplementation((blockchain, account, work) =>
      original(blockchain, account, async (spend) => {
        const read = spend.spendableOutputs.bind(spend);
        spend.spendableOutputs = async (walletAccountId, addresses, includeUnconfirmed, limit) => {
          const outputs = await read(walletAccountId, addresses, includeUnconfirmed, limit);
          reads.push([includeUnconfirmed, limit, outputs.length]);
          return outputs;
        };
        return work(spend);
      }),
    );
    const prepared = await service.prepare(ACCOUNT, REGTEST, prepareDto({ amount: '3000' }));
    // Largest first: the two largest confirmed outputs pay it.
    expect(prepared.inputs.map((input) => input.value)).toEqual([1_000 + count - 1, 1_000 + count - 2]);
    expect(reads).toEqual([[false, MAX_SPENDABLE_OUTPUTS_READ, MAX_SPENDABLE_OUTPUTS_READ]]);
  });

  it('parses previous transactions up to the block weight limit and still caps submitted transactions', () => {
    expect(MAX_PREVIOUS_TRANSACTION_BYTES).toBe(4_000_000);
    const raw = previousTransaction(1, 'a', RECEIVE);
    expect(parseRawTransaction(raw, MAX_PREVIOUS_TRANSACTION_BYTES).txid).toBe(txidFromSerialization(raw));
    expect(walletCode(() => parseRawTransaction(Buffer.alloc(MAX_RAW_TRANSACTION_BYTES + 1)))).toEqual({
      status: 400,
      code: 'TransactionInvalid',
    });
  });
});
