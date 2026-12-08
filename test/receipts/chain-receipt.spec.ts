import { createHash } from 'node:crypto';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import { MAX_LISTED_RECIPIENTS, buildChainReceipt, walletReference } from '../../src/bitcoin/receipt/chain-receipt';
import type { ReceiptLine } from '../../src/receipts/receipt-document';
import { p2wpkh } from '../bitcoin-fixtures';
import {
  EXTERNAL,
  EXTERNAL_TAPROOT,
  INCOMING_RAW,
  OWN_CHANGE,
  OWN_RECEIVE,
  SAMPLE_ACCOUNT,
  SAMPLE_TXID,
  SELF_RAW,
  rawTransaction,
  sampleInput,
} from './receipt.fixtures';

const BTC = { id: 'Bitcoin:BTC', symbol: 'BTC', decimals: 8 };
const line = (label: string, direction: string, units: number | bigint, detail?: string) => ({
  label,
  direction,
  amount: { asset: BTC, units: BigInt(units) },
  ...(detail === undefined ? {} : { detail }),
});

describe('the receipt of a chain transaction', () => {
  it('lists an outgoing payment: the recipient, the fee, and the net change, valued at the stored price', () => {
    const document = buildChainReceipt(sampleInput());
    expect(document).toMatchObject({
      title: 'title.chainTransaction',
      reference: `Bitcoin-${SAMPLE_TXID.slice(0, 16)}-${walletReference(SAMPLE_ACCOUNT).slice(0, 8)}`,
      status: 'status.confirmed',
      lines: [line('line.sentTo', 'debit', 120_000, EXTERNAL), line('line.networkFee', 'debit', 1_000)],
      total: line('line.netChange', 'debit', 121_000),
      valuation: {
        state: 'valued',
        currency: 'chf',
        rate: { asset: BTC, currency: 'chf', price: 72_000.5, time: new Date('2026-11-30T14:00:00Z') },
        source: 'valuation.source.storedHistory',
      },
      notes: ['note.ownView', 'note.records'],
    });
    expect(document.overview).toEqual([
      { label: 'field.wallet', value: { kind: 'text', text: walletReference(SAMPLE_ACCOUNT), monospace: true } },
      { label: 'field.network', value: { kind: 'text', text: 'Bitcoin' } },
      { label: 'field.asset', value: { kind: 'text', text: 'Bitcoin:BTC' } },
      { label: 'field.type', value: { kind: 'label', key: 'type.outgoing' } },
      { label: 'field.transactionTime', value: { kind: 'time', time: new Date('2026-11-30T14:05:09Z') } },
    ]);
    expect(document.references).toEqual([
      {
        title: 'section.chainTransaction',
        fields: [
          { label: 'field.transactionId', value: { kind: 'text', text: SAMPLE_TXID, monospace: true } },
          { label: 'field.blockHeight', value: { kind: 'integer', value: 870_000 } },
          {
            label: 'field.blockHash',
            value: { kind: 'text', text: '0000000000000000000'.padEnd(64, 'a'), monospace: true },
          },
          { label: 'field.confirmations', value: { kind: 'integer', value: 6 } },
        ],
      },
    ]);
  });

  it('names the wallet by a hash of its account id, never by the id', () => {
    const reference = walletReference(SAMPLE_ACCOUNT);
    expect(reference).toBe(createHash('sha256').update(SAMPLE_ACCOUNT).digest('hex').slice(0, 16));
    const text = JSON.stringify(buildChainReceipt(sampleInput()), (_key, value) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    expect(text).not.toContain(SAMPLE_ACCOUNT);
  });

  it('names an imported seed by a hash of the account id and its import id, never by either id', () => {
    const importId = '00000000-0000-4000-8000-00000000a0b1';
    const document = buildChainReceipt(sampleInput({ importId }));
    const reference = walletReference(`${SAMPLE_ACCOUNT}:${importId}`);
    expect(reference).not.toBe(walletReference(SAMPLE_ACCOUNT));
    expect(document.overview[0]).toEqual({
      label: 'field.wallet',
      value: { kind: 'text', text: reference, monospace: true },
    });
    expect(document.reference).toBe(`Bitcoin-${SAMPLE_TXID.slice(0, 16)}-${reference.slice(0, 8)}`);
    const text = JSON.stringify(document, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
    expect(text).not.toContain(SAMPLE_ACCOUNT);
    expect(text).not.toContain(importId);
  });

  it('lists an incoming payment by the wallet address that received it, without the fee the sender paid', () => {
    const document = buildChainReceipt(
      sampleInput({
        transaction: { ...sampleInput().transaction, rawHex: INCOMING_RAW },
        addresses: [{ address: OWN_RECEIVE, received: 150_000, sent: 0 }],
      }),
    );
    expect(document.lines).toEqual([line('line.received', 'credit', 150_000, OWN_RECEIVE)]);
    expect(document.total).toEqual(line('line.netChange', 'credit', 150_000));
    expect(document.overview[3]).toEqual({ label: 'field.type', value: { kind: 'label', key: 'type.incoming' } });
  });

  it('lists a transfer between own addresses without a sign, with the fee as the net change', () => {
    const document = buildChainReceipt(
      sampleInput({
        transaction: { ...sampleInput().transaction, rawHex: SELF_RAW },
        addresses: [
          { address: OWN_RECEIVE, received: 0, sent: 150_000 },
          { address: OWN_CHANGE, received: 149_000, sent: 0 },
        ],
      }),
    );
    expect(document.lines).toEqual([
      line('line.transferred', 'neutral', 149_000),
      line('line.networkFee', 'debit', 1_000),
    ]);
    expect(document.total).toEqual(line('line.netChange', 'debit', 1_000));
    expect(document.overview[3]).toEqual({ label: 'field.type', value: { kind: 'label', key: 'type.self' } });
  });

  it('marks a pending transaction pending, without block, confirmations, or fiat value', () => {
    const document = buildChainReceipt(
      sampleInput({
        transaction: {
          ...sampleInput().transaction,
          status: 'mempool',
          blockHeight: null,
          blockHash: null,
          blockTime: null,
        },
        price: null,
      }),
    );
    expect(document.status).toBe('status.pending');
    expect(document.overview[4]).toEqual({
      label: 'field.transactionTime',
      value: { kind: 'label', key: 'value.notInBlock' },
    });
    expect(document.references[0].fields).toEqual([
      { label: 'field.transactionId', value: { kind: 'text', text: SAMPLE_TXID, monospace: true } },
      { label: 'field.blockHeight', value: { kind: 'label', key: 'value.notInBlock' } },
    ]);
    expect(document.valuation).toEqual({ state: 'missing', currency: 'chf', reason: 'notConfirmed' });
    expect(document.notes).toEqual(['note.ownView', 'note.pending', 'note.records']);
  });

  it('states no fiat value when no price is stored for the time, and never a guessed one', () => {
    const document = buildChainReceipt(sampleInput({ price: null }));
    expect(document.valuation).toEqual({ state: 'missing', currency: 'chf', reason: 'noPriceAtTime' });
  });

  it('states no fiat value for a confirmed transaction whose block time is not known yet', () => {
    const document = buildChainReceipt(sampleInput({ transaction: { ...sampleInput().transaction, blockTime: null } }));
    expect(document.valuation).toEqual({ state: 'missing', currency: 'chf', reason: 'noTransactionTime' });
    // Confirmed, so in a block: the receipt says that only the time of the block is not known yet.
    expect(document.status).toBe('status.confirmed');
    expect(document.overview[4].value).toEqual({ kind: 'label', key: 'value.blockTimeUnknown' });
  });

  it('states no fiat value on a test network and says why', () => {
    const document = buildChainReceipt(sampleInput({ blockchain: 'BitcoinTestnet4', testNetwork: true }));
    expect(document.valuation).toEqual({ state: 'missing', currency: 'chf', reason: 'testNetwork' });
    expect(document.notes).toEqual(['note.ownView', 'note.testNetwork', 'note.records']);
    expect(document.overview[2].value).toEqual({ kind: 'text', text: 'BitcoinTestnet4:BTC' });
  });

  it('leaves out the confirmations while the tip is not stored', () => {
    const document = buildChainReceipt(sampleInput({ tipHeight: null }));
    expect(document.references[0].fields.map((field) => field.label)).toEqual([
      'field.transactionId',
      'field.blockHeight',
      'field.blockHash',
    ]);
  });

  it('lists only the wallet’s own part of an outgoing transaction while its fee is not known', () => {
    // Without the fee the receipt cannot tell that the wallet funded every input.
    const document = buildChainReceipt(sampleInput({ transaction: { ...sampleInput().transaction, fee: null } }));
    expect(document.lines).toEqual([
      line('line.sentFrom', 'debit', 150_000, OWN_RECEIVE),
      line('line.received', 'credit', 29_000, OWN_CHANGE),
    ]);
    expect(document.total).toEqual(line('line.netChange', 'debit', 121_000));
    expect(document.notes).toEqual(['note.ownView', 'note.ownPartOnly', 'note.records']);
  });

  it('lists only the wallet’s own part of a transaction it partly funded: no recipients, no fee', () => {
    // OUTGOING_RAW pays 149,000 sats with a fee of 1,000, so its inputs are 150,000; the wallet spent 100,000 of them
    // and another wallet the rest.
    const document = buildChainReceipt(
      sampleInput({
        addresses: [
          { address: OWN_RECEIVE, received: 0, sent: 100_000 },
          { address: OWN_CHANGE, received: 29_000, sent: 0 },
        ],
      }),
    );
    expect(document.overview[3]).toEqual({ label: 'field.type', value: { kind: 'label', key: 'type.outgoing' } });
    expect(document.lines).toEqual([
      line('line.sentFrom', 'debit', 100_000, OWN_RECEIVE),
      line('line.received', 'credit', 29_000, OWN_CHANGE),
    ]);
    expect(document.lines.some((entry) => entry.label === 'line.sentTo' || entry.label === 'line.networkFee')).toBe(
      false,
    );
    expect(document.total).toEqual(line('line.netChange', 'debit', 71_000));
    expect(document.notes).toEqual(['note.ownView', 'note.ownPartOnly', 'note.records']);
  });

  it('lists recipients and the fee when the wallet funded every input, without the own-part note', () => {
    const document = buildChainReceipt(sampleInput());
    expect(document.lines.map((entry) => entry.label)).toEqual(['line.sentTo', 'line.networkFee']);
    expect(document.notes).not.toContain('note.ownPartOnly');
  });

  it('lists 20 recipients one by one and the rest as one line, and names outputs without an address', () => {
    const outputs: [string | Uint8Array, bigint][] = Array.from({ length: MAX_LISTED_RECIPIENTS + 3 }, (_, index) => [
      p2wpkh(30 + index, MAINNET_PARAMS),
      BigInt(1_000 + index),
    ]);
    outputs.unshift([new Uint8Array([0x6a, 0x02, 0xab, 0xcd]), 0n], [new Uint8Array([0x51, 0x52]), 5n]);
    outputs.push([EXTERNAL_TAPROOT, 7n], [OWN_CHANGE, 100n]);
    const raw = rawTransaction(outputs);
    const document = buildChainReceipt(
      sampleInput({
        transaction: { ...sampleInput().transaction, rawHex: raw, fee: 10 },
        // The wallet funded every input: the outputs (23,365 sats) plus the fee.
        addresses: [
          { address: OWN_RECEIVE, received: 0, sent: 23_375 },
          { address: OWN_CHANGE, received: 100, sent: 0 },
        ],
      }),
    );
    const sentTo = document.lines.filter((entry) => entry.label === 'line.sentTo');
    expect(sentTo).toHaveLength(MAX_LISTED_RECIPIENTS);
    expect(sentTo.slice(0, 3).map((entry) => entry.detail)).toEqual([
      'OP_RETURN',
      'script 5152',
      p2wpkh(30, MAINNET_PARAMS),
    ]);
    // 23 + 2 + 1 recipients (the own change is not one): 20 listed, 6 combined.
    const rest = outputs.slice(MAX_LISTED_RECIPIENTS, outputs.length - 1).reduce((sum, [, value]) => sum + value, 0n);
    expect(document.lines.at(-2)).toEqual(line('line.otherRecipients', 'debit', rest));
    expect(document.lines.at(-1)).toEqual(line('line.networkFee', 'debit', 10));
    expect(document.lines.some((entry: ReceiptLine) => entry.detail === OWN_CHANGE)).toBe(false);
  });

  it('gives the net change no sign when it is zero', () => {
    // Sent and received alike in a transaction the wallet only partly funded.
    const document = buildChainReceipt(
      sampleInput({
        addresses: [
          { address: OWN_RECEIVE, received: 0, sent: 29_000 },
          { address: OWN_CHANGE, received: 29_000, sent: 0 },
        ],
      }),
    );
    expect(document.total).toEqual(line('line.netChange', 'neutral', 0));
    expect(document.lines).toEqual([
      line('line.sentFrom', 'debit', 29_000, OWN_RECEIVE),
      line('line.received', 'credit', 29_000, OWN_CHANGE),
    ]);
  });
});
