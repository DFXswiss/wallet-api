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

/** What an address received of FPS, also by unwrapping or buying, and what it sent, in one block. */
export interface FpsMovement {
  received: bigint;
  sent: bigint;
  /** The time of the block, in seconds since 1970. */
  at: number;
}

/**
 * What the contract says after these movements, the oldest first, which are all there were since `state`. It asks for the
 * average time of holding: what comes in counts from its own time and is averaged with the balance there was; what goes
 * out takes of all alike and changes nothing. Within a block what went out counts as sent first, which is never too early.
 */
export function redemptionAfter(state: HoldingState, movements: readonly FpsMovement[]): Redemption {
  if (movements.length === 0) {
    return redemptionOf(state);
  }
  let { balance } = state;
  let heldSince = BigInt(state.readAt - state.holdingDuration);
  for (const { received, sent, at } of movements) {
    const kept = balance > sent ? balance - sent : 0n;
    balance += received - sent;
    if (balance > 0n) {
      // Rounded up: to the later second.
      heldSince = (kept * heldSince + (balance - kept) * BigInt(at) + balance - 1n) / balance;
    }
  }
  const readAt = movements.at(-1).at;
  const holdingDuration = readAt - Number(heldSince);
  const canRedeem = state.canRedeem && holdingDuration >= MIN_HOLDING_SECONDS;
  return redemptionOf({ balance, canRedeem, holdingDuration, readAt });
}
