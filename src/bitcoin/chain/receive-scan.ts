import { RECEIVE_ADDRESS_GAP } from '../bitcoin-limits';

/** What `POST account` with `receiveAddresses` answers besides the account view. */
export type ReceiveState = {
  /** Index in `receiveAddresses` of the address to show and to pay the change to: the first after the last used one. */
  receiveIndex: number;
  receiveAddress: string;
  /** True when every address sent is used, so `receiveAddress` (the last one sent) is used already. */
  receiveAddressReused: boolean;
  /** False when the watched window is too short for the gap limit (a used address at its end): ask again. */
  windowComplete: boolean;
};

/** Index after the last address of `ordered` that `used` holds; 0 when none is used. */
export function nextUnused(ordered: readonly string[], used: ReadonlySet<string>): number {
  let next = 0;
  ordered.forEach((address, index) => {
    if (used.has(address)) {
      next = index + 1;
    }
  });
  return next;
}

/**
 * How many of the `count` receive addresses the gap-limit scan watches, given the index after the last used one:
 * {@link RECEIVE_ADDRESS_GAP} unused ones after it, at least the gap, at most `count`.
 */
export function receiveWindow(count: number, next: number): number {
  return Math.min(count, Math.max(RECEIVE_ADDRESS_GAP, next + RECEIVE_ADDRESS_GAP));
}

/**
 * The receive state from the answered window: `ordered` are all receive addresses the device sent (from index 0),
 * `window` how many of them were watched and answered, `used` the used ones among those.
 */
export function receiveState(ordered: readonly string[], window: number, used: ReadonlySet<string>): ReceiveState {
  const next = nextUnused(ordered.slice(0, window), used);
  const receiveIndex = Math.min(next, ordered.length - 1);
  return {
    receiveIndex,
    receiveAddress: ordered[receiveIndex],
    receiveAddressReused: next >= ordered.length,
    windowComplete: receiveWindow(ordered.length, next) <= window,
  };
}
