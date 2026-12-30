import { ExchangeRoute, QuoteRefusal } from './exchange-quote';
import { Risk } from './risks';
import { PendingRateChange, SavingsAction, SavingsVersion } from './savings';
import { FlowView } from './transaction-flow';

/**
 * The answers of the routes of the feature. Every amount is a decimal string in the smallest unit of its token (18
 * decimals), every time is ISO 8601 in UTC, and every value is from the database as of `readAt`, the block time the
 * sync service read it at.
 */
export type TokenAmount = string;

export interface ExchangeQuoteRequest {
  route: ExchangeRoute;
  address: string;
  amount: TokenAmount;
  /** Within `SLIPPAGE_BPS`; its default when absent. */
  slippageBps?: number;
}

export interface ExchangeQuoteAnswer {
  route: ExchangeRoute;
  amount: TokenAmount;
  expected: TokenAmount;
  minimum: TokenAmount;
  fee: TokenAmount;
  spotPrice: TokenAmount | null;
  priceEffectPpm: number;
  /** Whether the FPS of the address can be sold now, and from when otherwise. */
  redeemable: boolean;
  redeemableFrom: string | null;
  /** From when the FPS can be sold once this exchange has brought them in; null when it brings in none or at once. */
  redeemableFromAfter: string | null;
  risks: readonly Risk[];
  readAt: string;
}

/** The body of a refused quote (422). */
export interface ExchangeQuoteRefusal {
  refusal: QuoteRefusal;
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

/** An exchange or a savings action the user started, as it stands. */
export interface FlowAnswer {
  id: string;
  action: ExchangeRoute | SavingsAction;
  amount: TokenAmount;
  flow: FlowView;
}
