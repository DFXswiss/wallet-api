import { WALLET_LIFETIMES, WalletLifetimeSeconds, WalletLifetimes } from '../src/config/wallet-lifetimes';

/** The lifetimes of a test: five minutes each, as in every environment, with the given ones in place. */
export function lifetimesWith(overrides: Partial<WalletLifetimeSeconds> = {}): WalletLifetimes {
  const defaults = Object.fromEntries(WALLET_LIFETIMES.map((name) => [name, 300])) as WalletLifetimeSeconds;
  return new WalletLifetimes({ ...defaults, ...overrides });
}
