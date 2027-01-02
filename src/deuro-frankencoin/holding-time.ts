/** FPS can be sold once an address has held its FPS for 90 days on average (`MIN_HOLDING_DURATION` of Equity). */
export const MIN_HOLDING_SECONDS = 90 * 24 * 60 * 60;

/** What the contract said about one address, all read in the same block. */
export interface HoldingState {
  /** FPS of the address. */
  balance: bigint;
  /** `canRedeem()`; the contract also says true for an address that never held FPS. */
  canRedeem: boolean;
  /** `holdingDuration()`, in seconds. */
  holdingDuration: number;
  /** The time of the block, in seconds since 1970. */
  readAt: number;
}

export interface Redemption {
  /** Whether the FPS of the address can be sold now. */
  redeemable: boolean;
  /**
   * From when they can be sold if nothing changes, in seconds since 1970; null when they can now or there are none.
   * More FPS received or a decision of other holders moves it to later.
   */
  redeemableFrom: number | null;
}

const unlockedAt = (readAt: number, holdingDuration: number): number =>
  readAt + Math.max(0, MIN_HOLDING_SECONDS - holdingDuration);

/** Whether an address can sell its FPS, as the contract said; the time alone never unlocks it here. */
export function redemptionOf({ balance, canRedeem, holdingDuration, readAt }: HoldingState): Redemption {
  if (balance === 0n) {
    return { redeemable: false, redeemableFrom: null };
  }
  return canRedeem
    ? { redeemable: true, redeemableFrom: null }
    : { redeemable: false, redeemableFrom: unlockedAt(readAt, holdingDuration) };
}

/** FPS an address received, also by unwrapping or buying, and when, in seconds since 1970. */
export interface ReceivedFps {
  amount: bigint;
  at: number;
}

/**
 * From when an address can sell the `balance` of FPS it holds now, after it received some of them since the block of
 * `state`. The contract asks for the average time of holding: what was received counts from its own time, the rest since
 * the time the contract said. How much went out in between is not known here, so the newest ones count as those that are
 * left: the answer is never earlier than that of the contract.
 */
export function redemptionAfterReceiving(state: HoldingState, received: readonly ReceivedFps[]): Redemption {
  let rest = state.balance;
  let sum = 0n;
  for (const { amount, at } of [...received].sort((a, b) => b.at - a.at)) {
    const left = amount < rest ? amount : rest;
    rest -= left;
    sum += left * BigInt(at);
  }
  if (rest === state.balance) {
    return redemptionOf(state);
  }
  sum += rest * BigInt(state.readAt - state.holdingDuration);
  // Rounded up: to the later second.
  const heldSince = Number((sum + state.balance - 1n) / state.balance);
  const holdingDuration = state.readAt - heldSince;
  const canRedeem = state.canRedeem && holdingDuration >= MIN_HOLDING_SECONDS;
  return redemptionOf({ ...state, canRedeem, holdingDuration });
}
