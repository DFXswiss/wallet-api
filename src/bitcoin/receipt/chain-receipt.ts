import * as btc from '@scure/btc-signer';
import { createHash } from 'node:crypto';
import type {
  ReceiptAsset,
  ReceiptCurrency,
  ReceiptDocument,
  ReceiptField,
  ReceiptLine,
  ReceiptValuation,
} from '../../receipts/receipt-document';
import type { StoredPrice } from '../../receipts/receipt-price.store';
import type { BitcoinNetworkParams } from '../bitcoin-network';
import { historyDirection } from '../chain/chain-account';
import { parseRawTransaction } from '../raw-transaction';
import type { ReceiptAddressRow, ReceiptTransactionRow } from './bitcoin-receipt.store';

/** Outputs to other wallets listed one by one; the rest are one line. */
export const MAX_LISTED_RECIPIENTS = 20;

export type ChainReceiptInput = {
  /** The blockchain id, also the network id of the asset (`Bitcoin:BTC`). */
  blockchain: string;
  params: BitcoinNetworkParams;
  /** Coins of a test network have no market value: no fiat value is stated. */
  testNetwork: boolean;
  walletAccountId: string;
  txid: string;
  transaction: ReceiptTransactionRow;
  addresses: readonly ReceiptAddressRow[];
  tipHeight: number | null;
  currency: ReceiptCurrency;
  /** The stored price at the block time; null when there is none (or no valuation applies). */
  price: StoredPrice | null;
  issuedAt: Date;
};

/** The asset of a Bitcoin network as the asset registry names it: `<network id>:BTC`. */
export function bitcoinAsset(blockchain: string): ReceiptAsset {
  return { id: `${blockchain}:BTC`, symbol: 'BTC', decimals: 8 };
}

/**
 * A reference of the wallet account for the receipt that does not show its id: the first 16 hex digits of the SHA-256
 * of the id (after LedgerReport, which prints a hash instead of the address).
 */
export function walletReference(walletAccountId: string): string {
  return createHash('sha256').update(walletAccountId).digest('hex').slice(0, 16);
}

/** The address an output pays, or a short description of an output without one (OP_RETURN, a non-standard script). */
function outputDestination(script: Buffer, params: BitcoinNetworkParams): string {
  try {
    return btc.Address(params).encode(btc.OutScript.decode(script));
  } catch {
    return script[0] === 0x6a ? 'OP_RETURN' : `script ${script.toString('hex').slice(0, 40)}`;
  }
}

/**
 * The receipt document of one chain transaction of the wallet, from the rows of the database only. The amounts are the
 * wallet's: what its addresses received and sent in the transaction (`btc_address_transaction`); the recipients are
 * the outputs of the stored raw transaction that pay no address of the wallet. A pending transaction gets a receipt
 * marked pending without a fiat value; a confirmed one is valued with the stored price at its block time, if there is
 * one.
 */
export function buildChainReceipt(input: ChainReceiptInput): ReceiptDocument {
  const asset = bitcoinAsset(input.blockchain);
  const amount = (sats: number | bigint) => ({ asset, units: BigInt(sats) });
  const received = input.addresses.reduce((sum, row) => sum + row.received, 0);
  const sent = input.addresses.reduce((sum, row) => sum + row.sent, 0);
  const { transaction } = input;
  const direction = historyDirection({ received, sent, fee: transaction.fee, rawHex: transaction.rawHex });
  const confirmed = transaction.blockHeight !== null;
  const net = received - sent;

  const lines: ReceiptLine[] = [];
  if (direction === 'incoming') {
    for (const row of input.addresses.filter((each) => each.received > 0)) {
      lines.push({ label: 'line.received', detail: row.address, direction: 'credit', amount: amount(row.received) });
    }
  } else if (direction === 'self') {
    lines.push({ label: 'line.transferred', direction: 'neutral', amount: amount(received) });
  } else {
    const own = new Set(input.addresses.map((row) => row.address));
    const parsed = parseRawTransaction(Buffer.from(transaction.rawHex, 'hex'), Number.MAX_SAFE_INTEGER);
    const recipients = parsed.outputs
      .map((output) => ({ destination: outputDestination(output.script, input.params), value: output.value }))
      .filter((output) => !own.has(output.destination));
    for (const output of recipients.slice(0, MAX_LISTED_RECIPIENTS)) {
      lines.push({
        label: 'line.sentTo',
        detail: output.destination,
        direction: 'debit',
        amount: amount(output.value),
      });
    }
    const rest = recipients.slice(MAX_LISTED_RECIPIENTS);
    if (rest.length > 0) {
      const total = rest.reduce((sum, output) => sum + output.value, 0n);
      lines.push({ label: 'line.otherRecipients', direction: 'debit', amount: amount(total) });
    }
  }
  if (direction !== 'incoming' && transaction.fee !== null) {
    lines.push({ label: 'line.networkFee', direction: 'debit', amount: amount(transaction.fee) });
  }
  const total: ReceiptLine = {
    label: 'line.netChange',
    direction: net > 0 ? 'credit' : net < 0 ? 'debit' : 'neutral',
    amount: amount(Math.abs(net)),
  };

  const overview: ReceiptField[] = [
    { label: 'field.wallet', value: { kind: 'text', text: walletReference(input.walletAccountId), monospace: true } },
    { label: 'field.network', value: { kind: 'text', text: input.blockchain } },
    { label: 'field.asset', value: { kind: 'text', text: asset.id } },
    { label: 'field.type', value: { kind: 'label', key: `type.${direction}` } },
    {
      label: 'field.transactionTime',
      value:
        confirmed && transaction.blockTime
          ? { kind: 'time', time: transaction.blockTime }
          : { kind: 'label', key: 'value.notInBlock' },
    },
  ];

  const chainFields: ReceiptField[] = [
    { label: 'field.transactionId', value: { kind: 'text', text: input.txid, monospace: true } },
    {
      label: 'field.blockHeight',
      value:
        transaction.blockHeight !== null
          ? { kind: 'integer', value: transaction.blockHeight }
          : { kind: 'label', key: 'value.notInBlock' },
    },
  ];
  if (transaction.blockHash) {
    chainFields.push({
      label: 'field.blockHash',
      value: { kind: 'text', text: transaction.blockHash, monospace: true },
    });
  }
  if (transaction.blockHeight !== null && input.tipHeight !== null) {
    const confirmations = Math.max(0, input.tipHeight - transaction.blockHeight + 1);
    chainFields.push({ label: 'field.confirmations', value: { kind: 'integer', value: confirmations } });
  }

  let valuation: ReceiptValuation;
  if (input.testNetwork) {
    valuation = { state: 'missing', currency: input.currency, reason: 'testNetwork' };
  } else if (!confirmed) {
    valuation = { state: 'missing', currency: input.currency, reason: 'notConfirmed' };
  } else if (!transaction.blockTime) {
    valuation = { state: 'missing', currency: input.currency, reason: 'noTransactionTime' };
  } else if (!input.price) {
    valuation = { state: 'missing', currency: input.currency, reason: 'noPriceAtTime' };
  } else {
    valuation = {
      state: 'valued',
      currency: input.currency,
      rate: { asset, currency: input.currency, price: input.price.price, time: input.price.time },
      source: 'valuation.source.storedHistory',
    };
  }

  return {
    title: 'title.chainTransaction',
    reference: `${input.blockchain}-${input.txid.slice(0, 16)}-${walletReference(input.walletAccountId).slice(0, 8)}`,
    issuedAt: input.issuedAt,
    status: confirmed ? 'status.confirmed' : 'status.pending',
    overview,
    lines,
    total,
    valuation,
    references: [{ title: 'section.chainTransaction', fields: chainFields }],
    notes: [
      'note.ownView',
      ...(confirmed ? [] : ['note.pending' as const]),
      ...(input.testNetwork ? ['note.testNetwork' as const] : []),
      'note.records',
    ],
  };
}
