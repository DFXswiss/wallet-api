import { ExchangeRoute } from './exchange-quote';
import { PendingRateChange, SavingsAction, SavingsVersion } from './savings';
import { FlowView } from './transaction-flow';

/**
 * The shapes of the answers of the feature that no route gives yet; those of its routes are in
 * `deuro-frankencoin.dto.ts`. An amount is a decimal string in the smallest unit of its token (18 decimals), and a time
 * is ISO 8601 in UTC. `readAt` is the block time of the contract state an answer is computed from.
 */
export type TokenAmount = string;

/** What the address may sell, beside the quote of an exchange, which is the same for every address. */
export interface RedeemableAnswer {
  /** Whether the FPS of the address can be sold now, and from when otherwise. */
  redeemable: boolean;
  redeemableFrom: string | null;
  /** From when the FPS can be sold once this exchange has brought them in; null when it brings in none or at once. */
  redeemableFromAfter: string | null;
  readAt: string;
}

export interface SavingsPositionAnswer {
  version: SavingsVersion;
  saved: TokenAmount;
  /** Interest the contract would pay now, settled or not. */
  interest: TokenAmount;
  /** Interest the equity of dEURO does not cover. */
  uncoveredInterest: TokenAmount;
  ratePpm: number;
  pendingRateChange: (Omit<PendingRateChange, 'from'> & { from: string }) | null;
  /** What the client offers for this position. */
  actions: readonly SavingsAction[];
  readAt: string;
}

/** One transaction of the savings history. */
export interface SavingsHistoryAnswer {
  version: SavingsVersion;
  transactionHash: string;
  time: string;
  entries: readonly { kind: 'saved' | 'withdrawn' | 'interestSettled' | 'interestClaimed'; amount: TokenAmount }[];
}

/**
 * An exchange or a savings action the user started, as it stands, with all that a device needs to go on with it without
 * a new quote: the minimum the user confirmed for an exchange, the contract of a savings action.
 */
export type FlowAnswer = {
  id: string;
  amount: TokenAmount;
  flow: FlowView;
} & (
  | { action: ExchangeRoute; minimum: TokenAmount; version: null }
  | { action: SavingsAction; minimum: null; version: SavingsVersion }
);
