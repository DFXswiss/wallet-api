import * as btc from '@scure/btc-signer';
import { MAINNET_PARAMS } from '../../src/bitcoin/bitcoin-network';
import type { ChainReceiptInput } from '../../src/bitcoin/receipt/chain-receipt';
import type { ReceiptDrawing } from '../../src/receipts/receipt-pdf';
import { p2tr, p2wpkh } from '../bitcoin-fixtures';

/**
 * Fixed sample transactions of the receipt tests: mainnet addresses of the test keys of bitcoin-fixtures.ts (32 bytes
 * of one value; never used with real funds), inputs from a fixed made-up outpoint, no personal data.
 */
export const OWN_RECEIVE = p2wpkh(11, MAINNET_PARAMS);
export const OWN_CHANGE = p2wpkh(12, MAINNET_PARAMS);
export const EXTERNAL = p2wpkh(21, MAINNET_PARAMS);
/** A Taproot address: 62 characters, longer than one line of the detail column. */
export const EXTERNAL_TAPROOT = p2tr(22, MAINNET_PARAMS);

/** A fixed account id of the samples. */
export const SAMPLE_ACCOUNT = '00000000-0000-4000-8000-00000000e001';

/** The time of every sample receipt. */
export const ISSUED_AT = new Date('2026-12-07T10:00:00Z');
export const BLOCK_TIME = new Date('2026-11-30T14:05:09Z');

/** A transaction spending a fixed made-up outpoint and paying `outputs` (address or raw script, sats). */
export function rawTransaction(outputs: [string | Uint8Array, bigint][], previousTxid = 'ab'.repeat(32)): string {
  const tx = new btc.Transaction({ allowUnknownInputs: true, allowUnknownOutputs: true });
  // The outputs first: the input is final (signed), and a signed transaction takes no new output.
  for (const [destination, amount] of outputs) {
    if (typeof destination === 'string') {
      tx.addOutputAddress(destination, amount, MAINNET_PARAMS);
    } else {
      tx.addOutput({ script: destination, amount });
    }
  }
  tx.addInput({ txid: previousTxid, index: 0, finalScriptSig: new Uint8Array([0x51]) });
  return tx.hex;
}

/** Incoming: 150,000 sats to the wallet, 50,000 to someone else. */
export const INCOMING_RAW = rawTransaction([
  [OWN_RECEIVE, 150_000n],
  [EXTERNAL, 50_000n],
]);
/** Outgoing: the wallet spends 150,000 sats, pays 120,000 to EXTERNAL, 29,000 change back, 1,000 fee. */
export const OUTGOING_RAW = rawTransaction([
  [EXTERNAL, 120_000n],
  [OWN_CHANGE, 29_000n],
]);
/** Self: the wallet moves 150,000 sats to its change address, 1,000 fee. */
export const SELF_RAW = rawTransaction([[OWN_CHANGE, 149_000n]]);

export const SAMPLE_TXID = 'c0ffee'.padEnd(64, '0');

/** The input of the sample receipt: the outgoing payment, confirmed, valued at a stored CHF price. */
export function sampleInput(overrides: Partial<ChainReceiptInput> = {}): ChainReceiptInput {
  return {
    blockchain: 'Bitcoin',
    params: MAINNET_PARAMS,
    testNetwork: false,
    walletAccountId: SAMPLE_ACCOUNT,
    importId: null,
    txid: SAMPLE_TXID,
    transaction: {
      rawHex: OUTGOING_RAW,
      blockHeight: 870_000,
      blockHash: '0000000000000000000'.padEnd(64, 'a'),
      blockTime: BLOCK_TIME,
      fee: 1_000,
      status: 'confirmed',
    },
    addresses: [
      { address: OWN_RECEIVE, received: 0, sent: 150_000 },
      { address: OWN_CHANGE, received: 29_000, sent: 0 },
    ],
    tipHeight: 870_005,
    currency: 'chf',
    price: { price: 72_000.5, time: new Date('2026-11-30T14:00:00Z'), resolution: '1w' },
    issuedAt: ISSUED_AT,
    ...overrides,
  };
}

/** The drawings of a receipt as text, one per line, for the comparison with the fixed samples. */
export function drawingText(drawings: readonly ReceiptDrawing[]): string {
  return drawings
    .map((drawing) =>
      drawing.kind === 'text'
        ? `p${drawing.page} text ${drawing.x} ${drawing.y} ${drawing.font} ${drawing.size} ${drawing.text}`
        : `p${drawing.page} rule ${drawing.x1}-${drawing.x2} ${drawing.y} ${drawing.width}`,
    )
    .join('\n');
}
