import { ORDER_UID } from '../../swap/payment-swap';

/**
 * Reads the answer of the DFX history route (`GET /v1/historyGrant/transactions`): `{ transactions, unassigned }`, the
 * account's business transactions and its unassigned bank deposits, in the shape of the DFX transaction detail. Every
 * field is checked; a malformed answer is an error and stores nothing. An entry of a transaction type this service does
 * not know yet is left out (counted in `skipped`).
 */
export type DfxKind = 'buy' | 'sell' | 'swap' | 'referral' | 'deposit';

export type DfxFees = { dfx?: string; network?: string; bank?: string; platform?: string; total?: string };

/** One business transaction of the DFX account, as stored in `dfx_transaction`. Amounts are decimal strings. */
export type DfxRow = {
  uid: string;
  kind: DfxKind;
  state: string;
  reason: string | null;
  inputAmount: string | null;
  inputAsset: string | null;
  inputNetwork: string | null;
  inputPaymentMethod: string | null;
  inputTxId: string | null;
  /**
   * The address the crypto input came from (`sourceAccount` of the DFX API), only when the input is on a blockchain
   * (`inputNetwork`); null for a bank, card or other fiat input, so no bank account is ever stored.
   */
  inputAddress: string | null;
  outputAmount: string | null;
  outputAsset: string | null;
  outputNetwork: string | null;
  outputPaymentMethod: string | null;
  outputTxId: string | null;
  /**
   * The address the crypto output went to (`targetAccount` of the DFX API: the payout address), only when the output is
   * on a blockchain (`outputNetwork`); null for a bank payout, so no bank account is ever stored.
   */
  outputAddress: string | null;
  outputDate: Date | null;
  exchangeRate: string | null;
  rate: string | null;
  fees: DfxFees | null;
  chargebackAmount: string | null;
  chargebackAsset: string | null;
  chargebackTxId: string | null;
  chargebackDate: Date | null;
  /** The uid of the order the transaction belongs to (`orderUid` of the DFX API), or null where DFX names none. */
  orderUid: string | null;
  createdAt: Date;
};

export type DfxHistory = { rows: DfxRow[]; skipped: number };

/**
 * The longest `sourceAccount` or `targetAccount` read (and stored, migration DfxTransactionAddress1799180000000): room for
 * the sender addresses of a pay-in with many inputs, which DFX may list in one field, separated by commas.
 */
export const MAX_ADDRESS_LENGTH = 2048;

/** At most this many entries per answer; more is refused as malformed (the route answers one account). */
export const MAX_DFX_ENTRIES = 10_000;

const TYPES: Readonly<Record<string, DfxKind>> = { Buy: 'buy', Sell: 'sell', Swap: 'swap', Referral: 'referral' };
const UID = /^[A-Za-z0-9_-]{1,64}$/;
const FEE_KEYS = ['dfx', 'network', 'bank', 'platform', 'total'] as const;
/** DFX states of a deposit that went back to its sender. */
const RETURN_STATES = new Set(['Returned', 'ReturnPending']);

class Malformed extends Error {
  constructor(where: string) {
    super(`DFX history answer malformed: ${where}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A non-negative finite number as a plain decimal string (no exponent), at most 20 fraction digits. */
export function decimalString(value: number): string {
  return value.toLocaleString('en-US', { useGrouping: false, maximumFractionDigits: 20 });
}

function text(entry: Record<string, unknown>, key: string, max: number, where: string): string | null {
  const value = entry[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string' || value.length > max) {
    throw new Malformed(`${where}.${key}`);
  }
  return value === '' ? null : value;
}

/**
 * An address field (`sourceAccount`, `targetAccount`): a non-empty text of at most {@link MAX_ADDRESS_LENGTH}
 * characters, else null. Never malformed: an address that cannot be read leaves only that side without an address (the
 * row then belongs to the wallet only by a chain transaction), and the rest of the answer is still stored.
 */
function address(entry: Record<string, unknown>, key: string): string | null {
  const value = entry[key];
  return typeof value === 'string' && value !== '' && value.length <= MAX_ADDRESS_LENGTH ? value : null;
}

/** The order of the transaction. Never malformed: anything but a uid leaves only this field empty. */
function orderUid(entry: Record<string, unknown>): string | null {
  const value = entry.orderUid;
  return typeof value === 'string' && ORDER_UID.test(value) ? value : null;
}

function amount(entry: Record<string, unknown>, key: string, where: string): string | null {
  const value = entry[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Malformed(`${where}.${key}`);
  }
  return decimalString(value);
}

function date(entry: Record<string, unknown>, key: string, where: string): Date | null {
  const value = entry[key];
  if (value === undefined || value === null) {
    return null;
  }
  const parsed = typeof value === 'string' ? new Date(value) : undefined;
  if (!parsed || Number.isNaN(parsed.getTime())) {
    throw new Malformed(`${where}.${key}`);
  }
  return parsed;
}

function fees(entry: Record<string, unknown>, where: string): DfxFees | null {
  const value = entry.fees;
  if (value === undefined || value === null) {
    return null;
  }
  if (!isRecord(value)) {
    throw new Malformed(`${where}.fees`);
  }
  const result: DfxFees = {};
  for (const key of FEE_KEYS) {
    const fee = amount(value, key, `${where}.fees`);
    if (fee !== null) {
      result[key] = fee;
    }
  }
  return result;
}

function row(entry: unknown, unassigned: boolean, where: string): DfxRow | undefined {
  if (!isRecord(entry)) {
    throw new Malformed(where);
  }
  const uid = entry.uid;
  if (typeof uid !== 'string' || !UID.test(uid)) {
    throw new Malformed(`${where}.uid`);
  }
  const type = text(entry, 'type', 40, where);
  const state = text(entry, 'state', 40, where);
  if (state === null) {
    throw new Malformed(`${where}.state`);
  }
  const createdAt = date(entry, 'date', where);
  if (createdAt === null) {
    throw new Malformed(`${where}.date`);
  }
  const typed = type === null ? undefined : TYPES[type];
  const outputAsset = text(entry, 'outputAsset', 40, where);
  // An unassigned deposit, also one that went back to its sender (the history lists it as a buy without output).
  const deposit = unassigned || (typed === 'buy' && outputAsset === null && RETURN_STATES.has(state));
  const kind: DfxKind | undefined = deposit ? 'deposit' : typed;
  if (kind === undefined) {
    return undefined;
  }
  const inputNetwork = text(entry, 'inputBlockchain', 40, where);
  const outputNetwork = text(entry, 'outputBlockchain', 40, where);
  // Only the side on a blockchain is read: on a fiat side DFX names the bank account, which is never looked at.
  const sourceAccount = inputNetwork === null ? null : address(entry, 'sourceAccount');
  const targetAccount = outputNetwork === null ? null : address(entry, 'targetAccount');
  return {
    uid,
    kind,
    state,
    reason: text(entry, 'reason', 60, where),
    inputAmount: amount(entry, 'inputAmount', where),
    inputAsset: text(entry, 'inputAsset', 40, where),
    inputNetwork,
    inputPaymentMethod: text(entry, 'inputPaymentMethod', 20, where),
    inputTxId: text(entry, 'inputTxId', 256, where),
    inputAddress: sourceAccount,
    outputAmount: amount(entry, 'outputAmount', where),
    outputAsset,
    outputNetwork,
    outputPaymentMethod: text(entry, 'outputPaymentMethod', 20, where),
    outputTxId: text(entry, 'outputTxId', 256, where),
    outputAddress: targetAccount,
    outputDate: date(entry, 'outputDate', where),
    exchangeRate: amount(entry, 'exchangeRate', where),
    rate: amount(entry, 'rate', where),
    fees: fees(entry, where),
    chargebackAmount: amount(entry, 'chargebackAmount', where),
    chargebackAsset: text(entry, 'chargebackAsset', 40, where),
    chargebackTxId: text(entry, 'chargebackTxId', 256, where),
    chargebackDate: date(entry, 'chargebackDate', where),
    orderUid: orderUid(entry),
    createdAt,
  };
}

/** The business transactions of the answer, each uid once (an unassigned deposit wins over its history entry). */
export function parseDfxHistory(body: unknown): DfxHistory {
  if (!isRecord(body) || !Array.isArray(body.transactions) || !Array.isArray(body.unassigned)) {
    throw new Malformed('body');
  }
  if (body.transactions.length + body.unassigned.length > MAX_DFX_ENTRIES) {
    throw new Malformed('too many entries');
  }
  const rows = new Map<string, DfxRow>();
  let skipped = 0;
  body.unassigned.forEach((entry, index) => {
    const parsed = row(entry, true, `unassigned[${index}]`) as DfxRow;
    rows.set(parsed.uid, parsed);
  });
  body.transactions.forEach((entry, index) => {
    const parsed = row(entry, false, `transactions[${index}]`);
    if (parsed === undefined) {
      skipped += 1;
    } else if (!rows.has(parsed.uid)) {
      rows.set(parsed.uid, parsed);
    }
  });
  return { rows: [...rows.values()], skipped };
}
