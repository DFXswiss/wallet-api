/** Addresses per account or prepare request (receive and change together). */
export const MAX_WALLET_ADDRESSES = 50;

/** Shortest and longest Bitcoin address string accepted before decoding. */
export const MIN_ADDRESS_LENGTH = 14;
export const MAX_ADDRESS_LENGTH = 90;

/** A prepared payment can be submitted for this long. */
export const PREPARE_TTL_MS = 10 * 60 * 1000;

/**
 * Prepared payments are deleted once they expired this long ago; a repeat submit within that window is answered.
 * The delete runs in every prepare, before every submit lookup, and every {@link PREPARE_SWEEP_INTERVAL_MS} in each
 * running instance (BitcoinPaymentStore).
 */
export const PREPARE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Interval of the background sweep of prepared payments past {@link PREPARE_RETENTION_MS}. */
export const PREPARE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Unexpired, unsubmitted prepared payments per wallet account. The next prepare answers 429. */
export const MAX_LIVE_PREPARES = 20;

/**
 * `balance-history` requests per wallet account and minute, in each running instance. One request can cost about 600
 * Esplora requests: two attempts, each reading for 50 addresses the stats, up to 4 pages, and the stats again (300),
 * plus the chain tip before and after. The chart loads once per period switch, so 10 per minute serves a person and
 * caps one account at roughly 6,000 upstream requests per minute and instance.
 */
export const BALANCE_HISTORY_REQUESTS_PER_WINDOW = 10;
export const BALANCE_HISTORY_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the balance-history limiter of one instance; the least recently used one is dropped beyond. */
export const BALANCE_HISTORY_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * Bytes of all previous transactions one prepare puts into the PSBT (`nonWitnessUtxo`). Anyone can pay a wallet from a
 * large transaction, and a prepare spends up to 200 inputs; beyond this the prepare answers 422 `PsbtTooLarge`.
 */
export const MAX_PREVIOUS_TRANSACTIONS_BYTES = 5_000_000;

/** Parallel Esplora requests per wallet request. */
export const ESPLORA_CONCURRENCY = 4;
