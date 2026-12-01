import * as btc from '@scure/btc-signer';
import {
  MAX_LIVE_PREPARES,
  MAX_PREVIOUS_TRANSACTIONS_BYTES,
  MAX_PREVIOUS_TRANSACTIONS_READ_BYTES,
  PSBT_BYTES_PER_INPUT,
  PSBT_FIXED_BYTES,
} from '../src/bitcoin/bitcoin-limits';
import { ESPLORA_MAX_RESPONSE_BYTES } from '../src/proxy/proxy.service';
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

  it('sums the previous transactions of all inputs and leaves out the heaviest', async () => {
    const half = Math.ceil(DUMMIES_AT_BOUND / 2);
    const first = largeUtxo(60_000, '3', RECEIVE, half);
    const second = largeUtxo(60_000, '4', CHANGE, half + 10);
    expect(first.size).toBeLessThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    expect(first.size + second.size).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    const { service } = setup({
      routes: { [`address/${RECEIVE}/utxo`]: [first.utxo], [`address/${CHANGE}/utxo`]: [second.utxo] },
    });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    expect(prepared.inputs).toEqual([expect.objectContaining({ txid: first.utxo.txid })]);
    expect(prepared.oversizedUtxos).toBe(1);
    expect(prepared.totalInput).toBe(60_000);
  });

  it('answers 422 PsbtTooLarge when the UTXOs that fit cannot pay the amount', async () => {
    const half = Math.ceil(DUMMIES_AT_BOUND / 2);
    const first = largeUtxo(60_000, '3', RECEIVE, half);
    const second = largeUtxo(60_000, '4', CHANGE, half + 10);
    const { service, store } = setup({
      routes: { [`address/${RECEIVE}/utxo`]: [first.utxo], [`address/${CHANGE}/utxo`]: [second.utxo] },
    });
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: '100000' }))),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    expect(store.rows.size).toBe(0);
  });

  it('keeps a wallet spendable when someone pays it from heavy transactions', async () => {
    // A light UTXO next to several heavy ones whose copies together exceed the bound.
    const heavy = [5, 6, 7].map((n) => sharedPrevious(30_000, String(n), [RECEIVE], Math.ceil(DUMMIES_AT_BOUND * 0.4)));
    const { service } = setup({
      routes: fundedRoutes({
        [`address/${RECEIVE}/utxo`]: [spendableUtxo(100_000, 'a'), ...heavy.map((h) => h.utxo(0))],
      }),
    });
    const max = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    expect(max.inputs.map((input) => input.txid)).toContain(FUNDED_TXID);
    expect(max.oversizedUtxos).toBeGreaterThan(0);
    expect(max.inputs.length + max.oversizedUtxos).toBe(4);
    const small = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    expect(small).toMatchObject({ oversizedUtxos: 0, inputs: [{ txid: FUNDED_TXID }] });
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

/** A previous transaction paying `value` to each of `addresses` after `dummies` 1,000-sat outputs, registered. */
function sharedPrevious(value: number, byte: string, addresses: string[], dummies: number) {
  const raw = serializeWithoutWitness(
    [{ txid: txid(byte), vout: 0 }],
    [
      ...Array.from({ length: dummies }, () => ({ value: 1_000, script: script(CHANGE) })),
      ...addresses.map((address) => ({ value, script: script(address) })),
    ],
    FINAL_SEQUENCE,
  );
  const id = txidFromSerialization(raw);
  PREVIOUS_TRANSACTIONS.set(id, raw.toString('hex'));
  const utxo = (index: number) => ({ txid: id, vout: dummies + index, value, status: confirmedAt(100) });
  return { id, raw, utxo };
}

/** `legacy` re-serialized as segwit with one witness item of `witnessBytes` bytes on its single input. */
function withWitness(legacy: Buffer, witnessBytes: number): Buffer {
  const length = Buffer.alloc(5);
  length[0] = 0xfe;
  length.writeUInt32LE(witnessBytes, 1);
  return Buffer.concat([
    legacy.subarray(0, 4),
    Buffer.from([0x00, 0x01]),
    legacy.subarray(4, legacy.length - 4),
    Buffer.from([0x01]),
    length,
    Buffer.alloc(witnessBytes, 0xab),
    legacy.subarray(legacy.length - 4),
  ]);
}

describe('previous transactions counted per input', () => {
  it('counts a previous transaction once for every input that spends it', async () => {
    // Each copy is below the bound, two copies are above it: one of the two inputs is left out.
    const dummies = Math.ceil(DUMMIES_AT_BOUND * 0.6);
    const shared = sharedPrevious(60_000, '8', [RECEIVE, CHANGE], dummies);
    expect(shared.raw.length).toBeLessThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    expect(shared.raw.length * 2).toBeGreaterThan(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    const { service, transport } = setup({
      routes: { [`address/${RECEIVE}/utxo`]: [shared.utxo(0)], [`address/${CHANGE}/utxo`]: [shared.utxo(1)] },
    });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    expect(prepared.inputs).toHaveLength(1);
    expect(prepared.oversizedUtxos).toBe(1);
    // The previous transaction is read once, also across the two selections.
    expect(hexRequests(transport)).toEqual([`tx/${shared.id}/hex`]);
  });

  it('keeps a prepare whose copies fit the bound submittable', async () => {
    const shared = sharedPrevious(60_000, '9', [RECEIVE, CHANGE], Math.floor(DUMMIES_AT_BOUND * 0.45));
    expect(shared.raw.length * 2).toBeLessThanOrEqual(MAX_PREVIOUS_TRANSACTIONS_BYTES);
    const context = setup({
      routes: { [`address/${RECEIVE}/utxo`]: [shared.utxo(0)], [`address/${CHANGE}/utxo`]: [shared.utxo(1)] },
    });
    const prepared = await context.service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    expect(prepared.inputs).toHaveLength(2);
    const signed = Buffer.from(
      deviceSign(
        prepared.psbt,
        prepared.inputs.map((input) => input.address),
        false,
      ).toPSBT(),
    ).toString('base64');
    expect(signed.length).toBeLessThanOrEqual(MAX_PSBT_BASE64_LENGTH);
    await expect(
      context.service.submit(ACCOUNT, 'BitcoinRegtest', { prepareId: prepared.prepareId, psbt: signed }),
    ).resolves.toMatchObject({ txid: prepared.txid, alreadySubmitted: false });
  });

  it('answers 502 for a previous transaction that does not match its input even when it is too large', async () => {
    const beyond = largeUtxo(100_000, 'f', RECEIVE, DUMMIES_AT_BOUND + 1);
    const { service } = setup({
      routes: fundedRoutes({ [`address/${RECEIVE}/utxo`]: [{ ...beyond.utxo, value: 99_999 }] }),
    });
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto()))).toEqual({
      status: 502,
      code: 'OutboundRequestFailed',
    });
  });
});

describe('previous transactions read bound', () => {
  it('relates the bounds to the Esplora response limit', () => {
    expect(MAX_PREVIOUS_TRANSACTIONS_READ_BYTES).toBeGreaterThanOrEqual(MAX_PREVIOUS_TRANSACTION_BYTES);
    // The hex answer of the largest previous transaction (two characters per byte) must fit one Esplora answer.
    expect(2 * MAX_PREVIOUS_TRANSACTION_BYTES + 2).toBeLessThanOrEqual(ESPLORA_MAX_RESPONSE_BYTES);
  });

  /** Two UTXOs whose previous transactions carry witnesses of half the read bound each. */
  function witnessHeavyPair(first: string, second: string, value = 60_000) {
    const big = Math.ceil(MAX_PREVIOUS_TRANSACTIONS_READ_BYTES / 2);
    const [a, b] = [previousTransaction(value, first, RECEIVE), previousTransaction(value, second, CHANGE)];
    const ids = [a, b].map((raw) => txidFromSerialization(raw));
    PREVIOUS_TRANSACTIONS.set(ids[0], withWitness(a, big).toString('hex'));
    PREVIOUS_TRANSACTIONS.set(ids[1], withWitness(b, big).toString('hex'));
    const utxo = (id: string) => ({ txid: id, vout: 0, value, status: confirmedAt(100) });
    return { ids, utxo };
  }

  it('leaves out what cannot be read within the bound, witness included, and spends the rest', async () => {
    const heavy = witnessHeavyPair('b', 'c');
    const { service, transport } = setup({
      routes: {
        [`address/${RECEIVE}/utxo`]: [spendableUtxo(100_000, 'a'), heavy.utxo(heavy.ids[0])],
        [`address/${CHANGE}/utxo`]: [heavy.utxo(heavy.ids[1])],
      },
    });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: 'max' }));
    expect(prepared.inputs.map((input) => input.txid)).toContain(FUNDED_TXID);
    expect(prepared.oversizedUtxos).toBe(1);
    expect(prepared.inputs).toHaveLength(2);
    // A txid that passed the bound is never read again in later selections.
    const reads = hexRequests(transport);
    expect(new Set(reads).size).toBe(reads.length);
  });

  it('answers 422 PsbtTooLarge when the UTXOs that can be read cannot pay the amount', async () => {
    const heavy = witnessHeavyPair('d', 'e');
    const { service, store } = setup({
      routes: {
        [`address/${RECEIVE}/utxo`]: [heavy.utxo(heavy.ids[0])],
        [`address/${CHANGE}/utxo`]: [heavy.utxo(heavy.ids[1])],
      },
    });
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: '100000' }))),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    expect(store.rows.size).toBe(0);
  });

  it('keeps the read count across selections: a later selection can reach the read bound', async () => {
    // Round 1 selects only the copy-bound breaker (read, then left out). Round 2 selects both witness-heavy UTXOs; their
    // reads pass the read bound, so the second one is left out. Round 3 cannot pay with the one left: 422.
    const breaker = largeUtxo(200_000, '2', RECEIVE, DUMMIES_AT_BOUND + 1);
    const heavy = witnessHeavyPair('f', '9', 100_000);
    const { service, transport } = setup({
      routes: {
        [`address/${RECEIVE}/utxo`]: [breaker.utxo, heavy.utxo(heavy.ids[0])],
        [`address/${CHANGE}/utxo`]: [heavy.utxo(heavy.ids[1])],
      },
    });
    expect(
      await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto({ amount: '150000' }))),
    ).toEqual({ status: 422, code: 'PsbtTooLarge' });
    const reads = hexRequests(transport);
    expect(reads).toHaveLength(3);
    expect(new Set(reads).size).toBe(3);
  });

  it('accepts one witness-heavy previous transaction within the read bound', async () => {
    const legacy = previousTransaction(100_000, 'd', RECEIVE);
    const id = txidFromSerialization(legacy);
    PREVIOUS_TRANSACTIONS.set(id, withWitness(legacy, 3_000_000).toString('hex'));
    const { service } = setup({
      routes: fundedRoutes({
        [`address/${RECEIVE}/utxo`]: [{ txid: id, vout: 0, value: 100_000, status: confirmedAt(100) }],
      }),
    });
    const prepared = await service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto());
    expect(Buffer.from(prepared.psbt, 'base64').length).toBeLessThan(10_000);
  });
});

describe('prepare at the live limit', () => {
  it('answers 429 PrepareRateLimited before any Esplora request', async () => {
    const { service, store, transport } = setup({ routes: fundedRoutes() });
    const now = Date.now();
    for (let index = 0; index < MAX_LIVE_PREPARES; index += 1) {
      store.rows.set(`row-${index}`, {
        walletAccountId: ACCOUNT,
        expiresAt: new Date(now + 60_000),
        submittedAt: null,
      } as any);
    }
    expect(await walletCodeAsync(() => service.prepare(ACCOUNT, 'BitcoinRegtest', prepareDto()))).toEqual({
      status: 429,
      code: 'PrepareRateLimited',
    });
    expect(transport.request).not.toHaveBeenCalled();
    await expect(service.prepare(OTHER_ACCOUNT, 'BitcoinRegtest', prepareDto())).resolves.toMatchObject({
      amount: 40_000,
    });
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
