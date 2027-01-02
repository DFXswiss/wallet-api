/** The balances behind the shares of an account: ETH, which every read writes, FPS and WFPS. */
export const SHARE_ASSETS = { native: 'Ethereum:ETH', fps: 'Ethereum:FPS', wfps: 'Ethereum:WFPS' } as const;

/**
 * First key of the advisory lock of an address on Ethereum; the second one is the hash of the address. Whoever stores its
 * balances, stores what the contracts of `dEUROFrankencoin` answered of it, or registers it for an account holds the lock
 * until the transaction ends. So each of them sees what the one before it wrote, and tells every account that has the
 * address by then. The triggers of `1799579400000-DeuroFrankencoinShares` take it for every writer. It comes after the
 * checkpoint of a block and the row of `evm_address`, and before the balances and the state of the address.
 */
export const SHARES_ADVISORY_LOCK = 481201060;

/** SQL: takes the lock of one address, until the transaction ends. */
export const lockSharesSql = (address: string): string =>
  `pg_advisory_xact_lock(${SHARES_ADVISORY_LOCK}, hashtext(${address}))`;
