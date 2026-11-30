import * as btc from '@scure/btc-signer';
import { MAX_PREVIOUS_TRANSACTIONS_BYTES, PSBT_BYTES_PER_INPUT, PSBT_FIXED_BYTES } from '../src/bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, decodeWalletAddress } from '../src/bitcoin/bitcoin-network';
import { MAX_INPUTS } from '../src/bitcoin/coin-selection';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../src/bitcoin/psbt-builder';
import {
  MAX_PREVIOUS_TRANSACTION_BYTES,
  MAX_PSBT_BASE64_LENGTH,
  MAX_RAW_TRANSACTION_BYTES,
  parseRawTransaction,
} from '../src/bitcoin/raw-transaction';
import { txid, walletCode, walletCodeAsync } from './bitcoin-fixtures';
import {
  ACCOUNT,
  CHANGE,
  FUNDED_TXID,
  OTHER_ACCOUNT,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  confirmedAt,
  deviceSign,
  fundedRoutes,
  prepareDto,
  previousTransaction,
  setup,
  signedHex,
  spendableUtxo,
  utxoRoute,
} from './bitcoin-service.fixtures';

const script = (address: string) => decodeWalletAddress(BITCOIN_NETWORKS.BitcoinRegtest, address).script;

function hexRequests(transport: { request: jest.Mock }): string[] {
  return transport.request.mock.calls
    .map(([request]) => new URL(request.url).pathname.slice(1))
    .filter((path: string) => /^tx\/[0-9a-f]{64}\/hex$/.test(path));
}

describe('prepare puts the full previous transactions into the PSBT', () => {
  it('carries nonWitnessUtxo next to witnessUtxo on every input', async () => {
    const extra = spendableUtxo(50_000, 'b', CHANGE);
    const { service, transport } = setup({ routes: fundedRoutes({ [`address/${CHANGE}/utxo`]: [extra] }) });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    expect(psbt.inputsLength).toBe(2);
    prepared.inputs.forEach((input, index) => {
      const psbtInput = psbt.getInput(index);
      expect(Buffer.from(psbtInput.txid as Uint8Array).toString('hex')).toBe(input.txid);
      expect(psbtInput.witnessUtxo?.amount).toBe(BigInt(input.value));
      const previous = Buffer.from(
        btc.RawTx.encode(psbtInput.nonWitnessUtxo as NonNullable<typeof psbtInput.nonWitnessUtxo>),
      );
      expect(previous.toString('hex')).toBe(PREVIOUS_TRANSACTIONS.get(input.txid));
      expect(txidFromSerialization(previous)).toBe(input.txid);
    });
    expect(hexRequests(transport).sort()).toEqual([`tx/${FUNDED_TXID}/hex`, `tx/${extra.txid}/hex`].sort());
  });

  it('reads a previous transaction once when two inputs spend it', async () => {
    const raw = serializeWithoutWitness(
      [{ txid: txid('d'), vout: 0 }],
      [
        { value: 30_000, script: script(RECEIVE) },
        { value: 20_000, script: script(CHANGE) },
      ],
      FINAL_SEQUENCE,
    );
    const id = txidFromSerialization(raw);
    PREVIOUS_TRANSACTIONS.set(id, raw.toString('hex'));
    const { service, transport } = setup({
      routes: {
        [`address/${RECEIVE}/utxo`]: [{ txid: id, vout: 0, value: 30_000, status: confirmedAt(100) }],
        [`address/${CHANGE}/utxo`]: [{ txid: id, vout: 1, value: 20_000, status: confirmedAt(100) }],
      },
    });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    expect(prepared.inputs.map((input) => input.vout).sort()).toEqual([0, 1]);
    expect(hexRequests(transport)).toEqual([`tx/${id}/hex`]);
    // The device can sign it: btc-signer checks nonWitnessUtxo against witnessUtxo and the txid when signing.
    expect(signedHex(prepared)).toMatch(/^[0-9a-f]+$/);
  });

  it('accepts the hex in upper case and with surrounding whitespace', async () => {
    const hex = PREVIOUS_TRANSACTIONS.get(FUNDED_TXID) as string;
    const { service } = setup({ routes: fundedRoutes({ [`tx/${FUNDED_TXID}/hex`]: `  ${hex.toUpperCase()}\n` }) });
    await expect(service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto())).resolves.toMatchObject({
      inputs: [{ txid: FUNDED_TXID }],
    });
  });

  const other = spendableUtxo(100_000, 'c');
  it.each<[string, Record<string, unknown>]>([
    ['an upstream error', { [`address/${RECEIVE}/utxo`]: [utxoRoute(100_000, 'e')] }],
    ['an empty answer', { [`tx/${FUNDED_TXID}/hex`]: '' }],
    ['an answer that is not hex', { [`tx/${FUNDED_TXID}/hex`]: 'zz' }],
    ['hex of odd length', { [`tx/${FUNDED_TXID}/hex`]: 'abc' }],
    ['hex that is no transaction', { [`tx/${FUNDED_TXID}/hex`]: '0200000000' }],
    ['another transaction', { [`tx/${FUNDED_TXID}/hex`]: PREVIOUS_TRANSACTIONS.get(other.txid) as string }],
    [
      'an output index beyond the previous transaction',
      { [`address/${RECEIVE}/utxo`]: [{ txid: FUNDED_TXID, vout: 3, value: 100_000, status: confirmedAt(100) }] },
    ],
    [
      'a UTXO value the previous transaction does not pay',
      { [`address/${RECEIVE}/utxo`]: [{ txid: FUNDED_TXID, vout: 0, value: 90_000, status: confirmedAt(100) }] },
    ],
    [
      'an output that pays another address',
      { [`address/${RECEIVE}/utxo`]: [], [`address/${CHANGE}/utxo`]: [spendableUtxo(100_000, 'a')] },
    ],
  ])('answers 502 and stores nothing for %s', async (_case, routes) => {
    const { service, store } = setup({ routes: fundedRoutes(routes) });
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto()))).toEqual({
      status: 502,
      code: 'OutboundRequestFailed',
    });
    expect(store.rows.size).toBe(0);
  });
});

/**
 * A UTXO of `address` from a registered previous transaction with `dummies` 1,000-sat outputs before the paying one, so
 * its size is 84 + 31 * dummies bytes (one input, P2WPKH outputs, three-byte output count).
 */
function largeUtxo(value: number, byte: string, address: string, dummies: number) {
  const utxo = spendableUtxo(value, byte, address, true, dummies);
  const size = (PREVIOUS_TRANSACTIONS.get(utxo.txid) as string).length / 2;
  return { utxo, size };
}

/** The most dummy outputs whose previous transaction still fits the total bound. */
const DUMMIES_AT_BOUND = Math.floor((MAX_PREVIOUS_TRANSACTIONS_BYTES - 84) / 31);

describe('previous transactions total bound', () => {
  it('accepts previous transactions up to the bound and refuses one byte group beyond it', async () => {
    expect(MAX_PREVIOUS_TRANSACTIONS_BYTES).toBe(600_000);
    const atBound = largeUtxo(100_000, '1', RECEIVE, DUMMIES_AT_BOUND);
    const beyond = largeUtxo(100_000, '2', RECEIVE, DUMMIES_AT_BOUND + 1);
    expect(atBound.size).toBeLessThanOrEqual(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    expect(beyond.size).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);

    const ok = setup({ routes: fundedRoutes({ [`address/${RECEIVE}/utxo`]: [atBound.utxo] }) });
    const prepared = await ok.service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    expect(prepared.inputs).toEqual([expect.objectContaining({ txid: atBound.utxo.txid })]);

    const refused = setup({ routes: fundedRoutes({ [`address/${RECEIVE}/utxo`]: [beyond.utxo] }) });
    expect(await walletCodeAsync(() => refused.service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto()))).toEqual({
      status: 422,
      code: 'PsbtTooLarge',
    });
    expect(refused.store.rows.size).toBe(0);
  });

  it('sums the previous transactions of all inputs', async () => {
    const half = Math.ceil(DUMMIES_AT_BOUND / 2);
    const first = largeUtxo(60_000, '3', RECEIVE, half);
    const second = largeUtxo(60_000, '4', CHANGE, half);
    expect(first.size).toBeLessThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    expect(first.size + second.size).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    const { service, store } = setup({
      routes: { [`address/${RECEIVE}/utxo`]: [first.utxo], [`address/${CHANGE}/utxo`]: [second.utxo] },
    });
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }))),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    expect(store.rows.size).toBe(0);
  });

  it('accepts a valid previous transaction larger than a submittable transaction', async () => {
    const large = largeUtxo(100_000, '5', RECEIVE, 14_500);
    expect(large.size).toBeGreaterThan(MAX_RAW_TRANSACTION_BYTES);
    const { service } = setup({ routes: fundedRoutes({ [`address/${RECEIVE}/utxo`]: [large.utxo] }) });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    expect(psbt.getInput(0).nonWitnessUtxo?.outputs).toHaveLength(14_501);
  });

  it('keeps the largest allowed prepare submittable as a signed PSBT', async () => {
    const atBound = largeUtxo(100_000, '6', RECEIVE, DUMMIES_AT_BOUND);
    const context = setup({ routes: fundedRoutes({ [`address/${RECEIVE}/utxo`]: [atBound.utxo] }) });
    const prepared = await context.service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    const signed = Buffer.from(
      deviceSign(
        prepared.psbt,
        prepared.inputs.map((input) => input.address),
        false,
      ).toPSBT(),
    ).toString('base64');
    expect(signed.length).toBeLessThanOrEqual(MAX_PSBT_BASE64_LENGTH);
    const decoded = Buffer.from(signed, 'base64').length;
    expect(decoded).toBeLessThanOrEqual(
      atBound.size + prepared.inputs.length * PSBT_BYTES_PER_INPUT + PSBT_FIXED_BYTES,
    );
    await expect(
      context.service.submit(ACCOUNT, 'BitcoinRegtest', { prepareId: prepared.prepareId, psbt: signed }),
    ).resolves.toEqual({ txid: prepared.txid, prepareId: prepared.prepareId, alreadySubmitted: false });
  });

  it('bounds a signed PSBT of the most inputs below the submit limit', () => {
    expect(MAX_PREVIOUS_TRANSACTIONS_BYTES + MAX_INPUTS * PSBT_BYTES_PER_INPUT + PSBT_FIXED_BYTES).toBeLessThanOrEqual(
      (MAX_PSBT_BASE64_LENGTH / 4) * 3,
    );
  });
});

describe('previous transactions without witness data', () => {
  it('embeds a segwit previous transaction without its witness, under its txid', async () => {
    const legacy = previousTransaction(100_000, '7', RECEIVE);
    const id = txidFromSerialization(legacy);
    // version | marker, flag | inputs and outputs | one witness of one 3-byte item | lock time
    const segwit = Buffer.concat([
      legacy.subarray(0, 4),
      Buffer.from([0x00, 0x01]),
      legacy.subarray(4, legacy.length - 4),
      Buffer.from([0x01, 0x03, 0xaa, 0xbb, 0xcc]),
      legacy.subarray(legacy.length - 4),
    ]);
    PREVIOUS_TRANSACTIONS.set(id, segwit.toString('hex'));
    expect(parseRawTransaction(segwit).txid).toBe(id);
    const { service } = setup({
      routes: fundedRoutes({
        [`address/${RECEIVE}/utxo`]: [{ txid: id, vout: 0, value: 100_000, status: confirmedAt(100) }],
      }),
    });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    const psbt = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(prepared.psbt, 'base64')));
    const previous = psbt.getInput(0).nonWitnessUtxo;
    const embedded = Buffer.from(btc.RawTx.encode(previous as NonNullable<typeof previous>));
    expect(embedded.equals(legacy)).toBe(true);
  });

  it('stores the PSBT without the previous transactions', async () => {
    const { service, store } = setup({ routes: fundedRoutes() });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    const stored = store.rows.get(prepared.prepareId)?.psbt as string;
    const storedTx = btc.Transaction.fromPSBT(new Uint8Array(Buffer.from(stored, 'base64')));
    expect(storedTx.getInput(0).nonWitnessUtxo).toBeUndefined();
    expect(storedTx.getInput(0).witnessUtxo?.amount).toBe(100_000n);
    expect(stored.length).toBeLessThan(prepared.psbt.length);
  });
});

describe('submit of another account', () => {
  it('answers 404 and leaves the prepared payment of its account unsubmitted', async () => {
    const { service, store, posts } = setup({ routes: fundedRoutes() });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    expect(
      await walletCodeAsync(() =>
        service.submit(OTHER_ACCOUNT, 'BitcoinRegtest', {
          prepareId: prepared.prepareId,
          transactionHex: signedHex(prepared),
        }),
      ),
    ).toEqual({ status: 404, code: 'PrepareNotFound' });
    await store.markSubmitted(prepared.prepareId, OTHER_ACCOUNT, new Date());
    expect(store.rows.get(prepared.prepareId)?.submittedAt).toBeNull();
    expect(posts).toHaveLength(0);
  });
});

describe('previous transaction size bound', () => {
  it('parses up to the block weight limit and still caps submitted transactions', () => {
    expect(MAX_PREVIOUS_TRANSACTION_BYTES).toBe(4_000_000);
    const raw = Buffer.from(PREVIOUS_TRANSACTIONS.get(FUNDED_TXID) as string, 'hex');
    expect(parseRawTransaction(raw, MAX_PREVIOUS_TRANSACTION_BYTES).txid).toBe(FUNDED_TXID);
    const oversized = Buffer.alloc(MAX_RAW_TRANSACTION_BYTES + 1);
    expect(walletCode(() => parseRawTransaction(oversized))).toEqual({ status: 400, code: 'TransactionInvalid' });
    expect(
      walletCode(() =>
        parseRawTransaction(Buffer.alloc(MAX_PREVIOUS_TRANSACTION_BYTES + 1), MAX_PREVIOUS_TRANSACTION_BYTES),
      ),
    ).toEqual({
      status: 400,
      code: 'TransactionInvalid',
    });
  });
});
