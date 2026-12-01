import * as btc from '@scure/btc-signer';
import {
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
  PSBT_BYTES_PER_INPUT,
  PSBT_FIXED_BYTES,
} from '../../src/bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, decodeWalletAddress } from '../../src/bitcoin/bitcoin-network';
import { MAX_INPUTS } from '../../src/bitcoin/coin-selection';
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
