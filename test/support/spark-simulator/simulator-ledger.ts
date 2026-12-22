import { SIMULATOR_ERRORS, SparkSimulatorError } from './simulator-error';

/**
 * The simulator's ledger: every simulated wallet's payments, the invoices it issued, the packages it built, the faucet's
 * use and the Lightning addresses of its LNURL server, in one document. Play money: nothing in it exists on any network.
 */
export const LEDGER_FORMAT = 'dfx-spark-simulator/1';

export type LedgerPayment = {
  /** The transfer id; the sender's and the receiver's payment of one transfer share it, as on Spark. */
  id: string;
  /** The identity public key of the wallet the payment belongs to. */
  identity: string;
  paymentType: 'send' | 'receive';
  /** A receive is `pending` until the receiver's wallet claims it (`prepareClaim` on its device) in a sync. */
  status: 'pending' | 'completed';
  method: 'spark' | 'lightning';
  amount: number;
  fees: number;
  /** Seconds since the epoch. */
  timestamp: number;
  /** For a receive: who sent it (an identity, or the SSP key for Lightning); the device's claim names it. */
  sender?: string;
  invoice?: string;
  description?: string;
  paymentHash?: string;
};

export type LedgerInvoice = {
  identity: string;
  paymentHash: string;
  amountSats: number | null;
  description: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
  /** The transfer that paid it; an invoice is paid at most once. */
  paidBy: string | null;
  /** Issued for the faucet: the simulated external payer settles it at the wallet's next sync, within the caps. */
  faucet: boolean;
};

export type LedgerPackage = {
  identity: string;
  amountSat: number;
  feeSat: number;
  /** The package's `target` and `prepareTransfer.receiverPublicKey`, compared again before it is published. */
  target: Record<string, unknown>;
  receiver: string;
  /** Who gets the payment: a simulated wallet (`identity`), the wallet of an invoice, or the external sink. */
  pays: { kind: 'wallet'; identity: string } | { kind: 'invoice'; invoice: string } | { kind: 'external' };
  published: boolean;
};

export type LedgerState = {
  format: typeof LEDGER_FORMAT;
  payments: LedgerPayment[];
  invoices: Record<string, LedgerInvoice>;
  packages: Record<string, LedgerPackage>;
  /** Faucet sats paid per identity on one UTC day. */
  faucet: Record<string, { day: string; sats: number }>;
  /** Lightning addresses of the LNURL server (`<name>@<domain>`) and their identity. */
  addresses: Record<string, { identity: string; registeredAt: number }>;
  /** Registers per identity on one UTC day (the server's rate limit). */
  registers: Record<string, { day: string; count: number }>;
};

export function emptyLedger(): LedgerState {
  return { format: LEDGER_FORMAT, payments: [], invoices: {}, packages: {}, faucet: {}, addresses: {}, registers: {} };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The ledger of a stored document, or SparkSimulatorError `simulator-state-damaged` when it is none: another format,
 * a missing part, or a payment that is not one. The simulator never repairs or replaces a ledger it cannot read.
 */
export function parseLedger(value: unknown): LedgerState {
  const valid =
    isRecord(value) &&
    value.format === LEDGER_FORMAT &&
    Array.isArray(value.payments) &&
    value.payments.every(
      (payment) =>
        isRecord(payment) &&
        typeof payment.id === 'string' &&
        typeof payment.identity === 'string' &&
        Number.isSafeInteger(payment.amount) &&
        Number.isSafeInteger(payment.fees),
    ) &&
    ['invoices', 'packages', 'faucet', 'addresses', 'registers'].every((key) => isRecord(value[key]));
  if (!valid) {
    throw new SparkSimulatorError(SIMULATOR_ERRORS.stateDamaged);
  }
  return value as LedgerState;
}

/** The balance of a wallet: its completed receives less every send (amount and fee) that was published. */
export function balanceOf(state: LedgerState, identity: string): number {
  return state.payments
    .filter((payment) => payment.identity === identity)
    .reduce((sum, payment) => {
      if (payment.paymentType === 'send') {
        return sum - payment.amount - payment.fees;
      }
      return payment.status === 'completed' ? sum + payment.amount : sum;
    }, 0);
}

/** Where the ledger is kept: one document, read and written in one transaction. */
export interface LedgerStore {
  /**
   * Runs `work` on the current ledger and stores what it returns as `state`, all or nothing; `work` must not wait for
   * anything outside (no device call). Fails with SparkSimulatorError `simulator-unavailable` when the storage cannot be
   * read or written and `simulator-state-damaged` when the stored document is no ledger.
   */
  transaction<T>(work: (state: LedgerState) => { state: LedgerState; result: T }): Promise<T>;
  close(): Promise<void>;
}

/** Runs one piece of work at a time, in order: the transactions of one process never overlap. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

/** Reads the ledger without changing it. */
export function readLedger<T>(store: LedgerStore, read: (state: LedgerState) => T): Promise<T> {
  return store.transaction((state) => ({ state, result: read(state) }));
}
