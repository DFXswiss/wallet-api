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

/**
 * From when an address can sell its FPS after it received `received` more, also by unwrapping or buying: the holding
 * time it has counts only for the balance it had, `holdingDuration * balance / (balance + received)`.
 */
export function redemptionAfterReceiving(state: HoldingState, received: bigint): Redemption {
  if (received <= 0n) {
    return redemptionOf(state);
  }
  const holdingDuration = Number((BigInt(state.holdingDuration) * state.balance) / (state.balance + received));
  return redemptionOf({
    balance: state.balance + received,
    canRedeem: holdingDuration >= MIN_HOLDING_SECONDS,
    holdingDuration,
    readAt: state.readAt,
  });
}
