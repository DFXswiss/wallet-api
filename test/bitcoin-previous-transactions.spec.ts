import * as btc from '@scure/btc-signer';
import { MAX_PREVIOUS_TRANSACTIONS_BYTES } from '../src/bitcoin/bitcoin-limits';
import { BITCOIN_NETWORKS, decodeWalletAddress } from '../src/bitcoin/bitcoin-network';
import { FINAL_SEQUENCE, serializeWithoutWitness, txidFromSerialization } from '../src/bitcoin/psbt-builder';
import {
  MAX_PREVIOUS_TRANSACTION_BYTES,
  MAX_RAW_TRANSACTION_BYTES,
  parseRawTransaction,
} from '../src/bitcoin/raw-transaction';
import { txid, walletCode, walletCodeAsync } from './bitcoin-fixtures';
import {
  ACCOUNT,
  CHANGE,
  FUNDED_TXID,
  PREVIOUS_TRANSACTIONS,
  RECEIVE,
  confirmedAt,
  fundedRoutes,
  prepareDto,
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

describe('previous transactions total bound', () => {
  it('answers 422 PsbtTooLarge and stores nothing once the previous transactions exceed the total', async () => {
    expect(MAX_PREVIOUS_TRANSACTIONS_BYTES).toBe(5_000_000);
    const oversized = '00'.repeat(MAX_PREVIOUS_TRANSACTIONS_BYTES + 1);
    const { service, store } = setup({ routes: fundedRoutes({ [`tx/${FUNDED_TXID}/hex`]: oversized }) });
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto()))).toEqual({
      status: 422,
      code: 'PsbtTooLarge',
    });
    expect(store.rows.size).toBe(0);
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
