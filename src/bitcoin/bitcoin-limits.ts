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
 * Bytes (without witness data) of the previous transactions one prepare puts into the PSBT (`nonWitnessUtxo`),
 * counted once per input, since every input carries its own copy; beyond this the heaviest inputs are left out of the
 * selection (`oversizedUtxos`). Anyone can pay a wallet from a large transaction, and a prepare spends up to 200
 * inputs. The bound keeps the signed
 * PSBT within the `psbt` limit of submit (`MAX_PSBT_BASE64_LENGTH`, 750,000 decoded bytes): with at most
 * {@link PSBT_BYTES_PER_INPUT} per input and {@link PSBT_FIXED_BYTES} besides, a signed PSBT of 200 inputs stays below
 * it (checked by a test).
 */
export const MAX_PREVIOUS_TRANSACTIONS_BYTES = 600_000;

/**
 * Bytes (with witness data) of the previous transactions one prepare reads from Esplora, each txid once, counted when
 * each answer arrived; the txid whose answer passes it, and every txid not read yet once it is reached, cannot be used
 * and its inputs are left out of the selection (`oversizedUtxos`). Up to {@link ESPLORA_CONCURRENCY} answers
 * of up to 10 MiB each are read at a time, so a prepare can download that much beyond it before it stops. It allows
 * one previous transaction of the largest size a block can hold (`MAX_PREVIOUS_TRANSACTION_BYTES`), whose hex answer
 * fits within the 10 MiB response limit of the Esplora proxy.
 */
export const MAX_PREVIOUS_TRANSACTIONS_READ_BYTES = 4_000_000;

/**
 * Upper bound of the bytes a signed PSBT spends on one P2WPKH input apart from its previous transaction: the outpoint
 * and sequence in the unsigned transaction (41), `witnessUtxo` (about 40), and the final witness or a partial
 * signature with its key (about 115), each with its PSBT key and length bytes.
 */
export const PSBT_BYTES_PER_INPUT = 300;

/** Upper bound of the rest of a signed PSBT: header, version, lock time, counts, and two outputs. */
export const PSBT_FIXED_BYTES = 1_000;

/**
 * `prepare` requests per wallet account and minute, in each running instance. Each one can read the UTXOs of up to 50
 * addresses and up to {@link MAX_PREVIOUS_TRANSACTIONS_READ_BYTES} of previous transactions from Esplora before
 * anything is stored; a person sends a few per payment.
 */
export const PREPARE_REQUESTS_PER_WINDOW = 10;
export const PREPARE_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the prepare limiter of one instance; the least recently used one is dropped beyond. */
export const PREPARE_LIMITER_MAX_ACCOUNTS = 100_000;

/** Parallel Esplora requests per wallet request. */
export const ESPLORA_CONCURRENCY = 4;
