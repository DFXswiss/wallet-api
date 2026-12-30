import { randomBytes, randomUUID } from 'node:crypto';
import { MAINNET_SSP_IDENTITY_PUBLIC_KEY, encodeInvoice } from './simulator-formats';
import type { LedgerState } from './simulator-ledger';

/** How long an invoice of the simulator may be paid. */
export const INVOICE_EXPIRY_SECONDS = 24 * 60 * 60;

/** The description that asks the faucet to pay an invoice (any case, surrounding white space ignored). */
export const FAUCET_DESCRIPTION = 'faucet';

/** The faucet's caps (`SPARK_SIMULATOR_FAUCET_MAX_SATS`, `SPARK_SIMULATOR_FAUCET_DAILY_SATS`); 0 switches it off. */
export type FaucetCaps = { maxSats: number; dailySats: number };

/** The simulated Lightning fee of a send: 0.1 % of the amount, at least 1 sat. Spark-to-Spark costs nothing. */
export function lightningFeeSats(amountSats: number): number {
  return Math.max(1, Math.ceil(amountSats / 1000));
}

/** True when an invoice over `amountSats` described `description` is one for the faucet within its per-invoice cap. */
export function isFaucetInvoice(description: string, amountSats: number | null, caps: FaucetCaps): boolean {
  return description.trim().toLowerCase() === FAUCET_DESCRIPTION && amountSats !== null && amountSats <= caps.maxSats;
}

/** Issues a BOLT11 invoice of `identity` and keeps it in the ledger; returns it. */
export function issueInvoice(
  state: LedgerState,
  invoice: {
    identity: string;
    paymentHash: string;
    amountSats: number | null;
    description: string;
    nowMs: number;
    faucet: boolean;
  },
): string {
  const paymentRequest = encodeInvoice(
    {
      paymentHash: invoice.paymentHash,
      amountSats: invoice.amountSats,
      description: invoice.description,
      timestamp: Math.floor(invoice.nowMs / 1000),
      expirySeconds: INVOICE_EXPIRY_SECONDS,
    },
    randomBytes(32),
  );
  state.invoices[paymentRequest] = {
    identity: invoice.identity,
    paymentHash: invoice.paymentHash,
    amountSats: invoice.amountSats,
    description: invoice.description,
    expiresAt: invoice.nowMs + INVOICE_EXPIRY_SECONDS * 1000,
    paidBy: null,
    faucet: invoice.faucet,
  };
  return paymentRequest;
}

/**
 * The simulated external payer of the faucet: pays the open faucet invoices of `identity` that have not expired, as
 * Lightning receives from the SSP (pending until the wallet claims them), while the identity's faucet sats of the UTC
 * day stay within `dailySats`. An invoice over the cap stays unpaid. Play money only.
 */
export function settleFaucet(state: LedgerState, identity: string, nowMs: number, caps: FaucetCaps): void {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  for (const [paymentRequest, invoice] of Object.entries(state.invoices)) {
    if (invoice.identity !== identity || !invoice.faucet || invoice.paidBy !== null || invoice.expiresAt <= nowMs) {
      continue;
    }
    const used = state.faucet[identity]?.day === day ? state.faucet[identity].sats : 0;
    const amount = invoice.amountSats as number;
    if (used + amount > caps.dailySats) {
      continue;
    }
    const id = randomUUID();
    state.faucet[identity] = { day, sats: used + amount };
    invoice.paidBy = id;
    state.payments.push({
      id,
      identity,
      paymentType: 'receive',
      status: 'pending',
      method: 'lightning',
      amount,
      fees: 0,
      timestamp: Math.floor(nowMs / 1000),
      sender: MAINNET_SSP_IDENTITY_PUBLIC_KEY,
      invoice: paymentRequest,
      description: invoice.description,
      paymentHash: invoice.paymentHash,
    });
  }
}
