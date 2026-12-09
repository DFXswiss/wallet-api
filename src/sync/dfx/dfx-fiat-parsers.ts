import {
  FIAT_CURRENCIES,
  FiatCurrency,
  FiatMovementType,
  isFiatCurrency,
  isFiatMovementType,
  toCents,
} from '../../fiat/fiat-model';

/** One balance as the DFX API answers it, in cents. */
export type FiatBalanceAmounts = { available: bigint; reserved: bigint; pending: bigint };

/** `GET /v1/fiat-balance`: every wallet currency (a currency the API leaves out is 0), and the API's own time. */
export type FiatBalancesAnswer = { balances: Record<FiatCurrency, FiatBalanceAmounts>; updated: Date };

/** One entry of `GET /v1/fiat-balance/history`, amounts in cents. */
export type FiatMovement = {
  id: string;
  type: FiatMovementType;
  currency: FiatCurrency;
  amount: bigint;
  availableDelta: bigint;
  reservedDelta: bigint;
  orderId: string | null;
  transactionUid: string | null;
  created: Date;
};

/** A page of the history: its movements, and how many entries the API answered (unknown types included). */
export type FiatHistoryPage = { movements: FiatMovement[]; entries: number; newest: Date | null };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function malformed(what: string): Error {
  return new Error(`DFX API answered a malformed ${what}`);
}

function cents(value: unknown, what: string, nonNegative: boolean): bigint {
  const parsed = toCents(value);
  if (parsed === null || (nonNegative && parsed < 0n)) {
    throw malformed(what);
  }
  return parsed;
}

function time(value: unknown, what: string): Date {
  if (typeof value !== 'string') {
    throw malformed(what);
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw malformed(what);
  }
  return parsed;
}

/** An optional reference: absent or null is null, a string of 1 to 128 characters or a safe integer is its text. */
function reference(value: unknown, what: string): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return String(value);
  }
  if (typeof value === 'string' && value.length >= 1 && value.length <= 128) {
    return value;
  }
  throw malformed(what);
}

/**
 * `{ balances: [{ currency, available, reserved, pending }], updated }`. Currencies other than EUR and CHF are left
 * out; a currency named twice or a negative amount refuses the whole answer, so nothing half-read is stored.
 */
export function parseFiatBalances(json: unknown): FiatBalancesAnswer {
  if (!isRecord(json) || !Array.isArray(json.balances)) {
    throw malformed('balance');
  }
  const zero = (): FiatBalanceAmounts => ({ available: 0n, reserved: 0n, pending: 0n });
  const balances = Object.fromEntries(FIAT_CURRENCIES.map((currency) => [currency, zero()])) as Record<
    FiatCurrency,
    FiatBalanceAmounts
  >;
  const seen = new Set<string>();
  for (const entry of json.balances) {
    if (!isRecord(entry) || typeof entry.currency !== 'string' || seen.has(entry.currency)) {
      throw malformed('balance');
    }
    seen.add(entry.currency);
    if (!isFiatCurrency(entry.currency)) {
      continue;
    }
    balances[entry.currency] = {
      available: cents(entry.available, 'balance', true),
      reserved: cents(entry.reserved, 'balance', true),
      pending: cents(entry.pending ?? 0, 'balance', true),
    };
  }
  return { balances, updated: time(json.updated, 'balance') };
}

/**
 * The answer of `GET /v1/fiat-balance/history` for one currency: an array of movements. An entry of a type this
 * service does not know is counted (so paging goes on) but not stored; an entry of another currency, a missing field,
 * or an amount that is not a decimal refuses the whole page.
 */
export function parseFiatHistory(json: unknown, currency: FiatCurrency): FiatHistoryPage {
  if (!Array.isArray(json)) {
    throw malformed('history');
  }
  const movements: FiatMovement[] = [];
  let newest: Date | null = null;
  for (const entry of json) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length < 1 || entry.id.length > 128) {
      throw malformed('history');
    }
    if (entry.currency !== currency) {
      throw malformed('history');
    }
    const created = time(entry.created, 'history');
    newest = newest === null || created > newest ? created : newest;
    if (!isFiatMovementType(entry.type)) {
      continue;
    }
    movements.push({
      id: entry.id,
      type: entry.type,
      currency,
      amount: cents(entry.amount, 'history', false),
      availableDelta: cents(entry.availableDelta, 'history', false),
      reservedDelta: cents(entry.reservedDelta, 'history', false),
      orderId: reference(entry.orderId, 'history'),
      transactionUid: reference(entry.transactionUid, 'history'),
      created,
    });
  }
  return { movements, entries: json.length, newest };
}
