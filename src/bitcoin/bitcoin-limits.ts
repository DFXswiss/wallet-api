/** Addresses per account or prepare request (receive and change together). */
export const MAX_WALLET_ADDRESSES = 50;

/**
 * Gap limit of the receive scan of `POST account` with `receiveAddresses`: the service watches the receive addresses up
 * to this many unused ones after the last used one (at least this many), as the passkey app's own loop did
 * (`ADDRESS_GAP`). The app shows only the first unused address and pays its change there, so its used addresses form a
 * prefix; the gap covers a few addresses used out of order (the same seed in another wallet).
 */
export const RECEIVE_ADDRESS_GAP = 5;

/** Shortest and longest Bitcoin address string accepted before decoding. */
export const MIN_ADDRESS_LENGTH = 14;
export const MAX_ADDRESS_LENGTH = 90;

/**
 * The `expires_at` of a live prepared payment and the `expiresAt` of every prepare answer: a fixed instant in the far
 * future, because a prepared payment has no time limit (docs/payment-lifecycle.md). In the database it means "not
 * ended"; ending a payment writes the time of its end. In the answers it carries no meaning: released apps compare it
 * with the device clock and refuse to sign without a readable instant that lies ahead. Not for a payment the provider of
 * OpenCryptoPay broadcasts: that one ends with the provider's quote, and both name that time.
 */
export const PREPARE_EXPIRES_AT = '9999-12-31T23:59:59.999Z';

/**
 * Unsubmitted prepared payments are deleted once they ended this long ago; until then a submit of one answers 410
 * `PrepareExpired`, afterwards 404 `PrepareNotFound`. A live one is never deleted, a submitted one neither, so its outcome
 * is answered at any time. One whose transaction is out all the same, or can still be sent or was submitted through
 * another prepared payment of the account, stays answered as well: its row is kept, or another row of the same
 * transaction answers for it (`prepare-kin.ts`). The delete runs every {@link PREPARE_SWEEP_INTERVAL_MS} in each running
 * instance (BitcoinSendStore), never in a request.
 */
export const PREPARE_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Interval of the background sweep of prepared payments past {@link PREPARE_RETENTION_MS}. */
export const PREPARE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Prepared payments one transaction of the sweep decides. Each batch takes the spend lock of its blockchain, which every
 * prepare and submit waits for, and gives it back before the next one.
 */
export const PREPARE_SWEEP_BATCH = 100;

/**
 * Ended, unsubmitted prepared payments an account keeps per transaction (the newest ones). A new prepare of the same
 * transaction deletes the ones beyond at once; their ids are answered from the rows that are left (`prepare-kin.ts`).
 */
export const MAX_ENDED_PREPARES_PER_TRANSACTION = 5;

/**
 * Live, unsubmitted prepared payments per wallet account, of every blockchain and kind. A prepare that would exceed it
 * ends the account's oldest ones (`endOldestPrepares`), so the cap never refuses a payment.
 */
export const MAX_LIVE_PREPARES = 20;

/**
 * Versions of one payment a speed-up may build on (feature `bitcoinSpeedUp`): the payment and its speed-ups that are
 * queued, broadcast, confirmed or `replaced`, which the outgoing speed-up answers as `versionTransactionsHex`. Nothing
 * else bounds them (each speed-up needs only 0.1 sat/vB more, up to 1,000 sat/vB), so the bound is the one of an
 * unconfirmed chain (`MAX_ANCESTOR_COUNT`, 25): a payment with more versions answers 409 `SpeedUpNotPossible`.
 */
export const MAX_PAYMENT_VERSIONS = 25;

/**
 * `balance-history` requests per wallet account and minute, in each running instance. One request reads the whole
 * history of up to 50 addresses and a price series from the database in one snapshot. The chart loads once per period
 * switch, so 10 per minute serves a person and bounds the database work one account can cause.
 */
export const BALANCE_HISTORY_REQUESTS_PER_WINDOW = 10;
export const BALANCE_HISTORY_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the balance-history limiter of one instance; the least recently used one is dropped beyond. */
export const BALANCE_HISTORY_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * `account` requests per wallet account and minute, in each running instance. The app reads the account when the
 * wallet opens and while a payment is pending; one per second serves that and bounds the database reads and the
 * address requests one account can cause.
 */
export const ACCOUNT_REQUESTS_PER_WINDOW = 60;
export const ACCOUNT_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the account limiter of one instance; the least recently used one is dropped beyond. */
export const ACCOUNT_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * Addresses a wallet account may ask the sync service to watch per blockchain through `account`, `balance-history`,
 * and `prepare` within {@link REQUESTED_ADDRESSES_WINDOW_DAYS} (the addresses of registered descriptors are not
 * counted). Every watched address is a subscription at DFX's Electrum index, so the table cannot be filled quickly from
 * outside; a wallet with 50 addresses per request stays far below it. An address counts from its last request, so a
 * long-lived wallet is never locked out: addresses it stopped asking for leave the count after the window.
 *
 * The count is the account's own: every address it asked for and does not own through a registered descriptor counts,
 * whether or not another account or a descriptor already has the address watched (`btc_address_request`), so, for an
 * address no descriptor of the account derives, the answers of `account` and `balance-history` do not tell whether
 * someone else watches it; prepare answers an address another account owns (`btc_address_owner`) like one that is not
 * synced yet, so its first answer does not tell either; after one sync pass it does, and for an address of the
 * account's own descriptor all of them tell at once (README, `POST prepare`, "What remains"). The sync service stops
 * watching an address without
 * descriptor that nobody asked for within the window ({@link REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS} for an address
 * with activity), and deletes its expired requests.
 */
export const MAX_REQUESTED_ADDRESSES_PER_ACCOUNT = 1_000;
export const REQUESTED_ADDRESSES_WINDOW_DAYS = 30;

/**
 * Requests of all accounts of a blockchain that wait for their first sync (made within the last
 * {@link WAITING_REQUESTS_WINDOW_HOURS} hours, the address not synced after the request: the rule by which wallet-api
 * answers it as not synced to its account). New addresses of an account that has a waiting request of its own are
 * refused (409 `TooManyAddresses`, nothing written) when they would take the waiting requests of all accounts over
 * this number. An account with no waiting request is not refused by it, so a flood cannot lock it out: it can add one
 * more request (up to `MAX_WALLET_ADDRESSES` addresses) at the cap. The check refuses only new addresses: requests
 * admitted before stay waiting, up to `MAX_REQUESTED_ADDRESSES_PER_ACCOUNT` per account. Accounts can be registered
 * freely, so the total is not bounded. The order on probation (`BitcoinStore.probationAddresses`) decides the wait: an
 * account's never-failed first address is due at its request, or at the account's last read on probation if that was
 * later. Counted from the first probe round that starts after that, it waits, after the derived addresses of
 * descriptors on probation (read first, not bounded across accounts) and the addresses without a request that were due
 * before, for at most one read of every other account whose first turn was not due later, however many addresses they
 * asked for and over any number of rounds; failed addresses come after, in turns per failure count. A round already
 * underway when the address comes due first finishes the list it took at its start (up to `PROBE_BATCH` reads, possibly
 * several of one account, and at most one timeout). A
 * request counts by its own time and the address's last sync only, never by the current state of the address's row (in
 * error, for example), whether or not someone else watches the address, and never by an owner (`btc_address_owner`),
 * so the refusal tells neither. An address that
 * keeps failing counts until its request is older than the window.
 */
export const MAX_WAITING_REQUESTS = 1_000;
export const WAITING_REQUESTS_WINDOW_HOURS = 24;

/**
 * Days an address without descriptor that had activity (transactions or outputs) stays watched after its last request.
 * Longer than {@link REQUESTED_ADDRESSES_WINDOW_DAYS}, so a wallet that comes back after a month still finds its
 * balance at once; still bounded, so requested addresses with history cannot fill the watch set for good. A wallet
 * that comes back later sees the address as syncing for one pass of the sync service.
 */
export const REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS = 180;

/**
 * Bytes (without witness data) of the previous transactions one prepare puts into the PSBT (`nonWitnessUtxo`),
 * counted once per input, since every input carries its own copy; outputs whose previous transaction does not fit the
 * rest of this bound are left out of the selection (`oversizedUtxos`). Anyone can pay a wallet from a large
 * transaction, and a prepare spends up to 200
 * inputs. The bound keeps the signed
 * PSBT within the `psbt` limit of submit (`MAX_PSBT_BASE64_LENGTH`, 750,000 decoded bytes): with at most
 * {@link PSBT_BYTES_PER_INPUT} per input and {@link PSBT_FIXED_BYTES} besides, a signed PSBT of 200 inputs stays below
 * it (checked by a test).
 */
export const MAX_PREVIOUS_TRANSACTIONS_BYTES = 600_000;

/**
 * Unspent outputs one prepare reads, largest value first. The read, the selection, and the previous transactions all
 * run under the spend lock of the blockchain, which every prepare and submit of that blockchain waits for, so their
 * work must not grow with the outputs anyone can send to a wallet address. 1,000 is five times the 200 inputs a
 * prepare can spend: a wallet with more outputs prepares from its 1,000 largest (`"max"` among them too), and
 * `uneconomicalUtxos` counts only the uneconomical ones among them.
 */
export const MAX_SPENDABLE_OUTPUTS_READ = 1_000;

/**
 * How long a prepare or submit waits for the spend lock (and the other locks of its transaction) before it answers
 * 503 `SpendLockBusy` with `Retry-After`, instead of queueing up requests behind a slow one.
 */
export const SPEND_LOCK_TIMEOUT_MS = 5_000;

/**
 * The same wait for `prepare/:prepareId/check` and `confirm/begin`, per lock: they take the two locks (the account's, then
 * the blockchain's) only to repeat a 410, so together they wait at most 200 ms, within the 500 ms these routes may take
 * (docs/response-times). They queue nothing, and a client that gets the 503 `SpendLockBusy` of a check goes on: submit
 * decides. Every check and submit that refuses with 409 `AccountSyncPending` also waits this long at most, per lock, to
 * ask the sync service for the addresses again; it answers the 409 with or without the lock.
 */
export const CHECK_LOCK_TIMEOUT_MS = 100;

/**
 * How long a check or a submit waits for the lowest fee rate the node relays, which the sync service reads from the node
 * for it (`BitcoinSendStore.relayFeeNow`). A read takes a few milliseconds; with the two lock waits of a check
 * ({@link CHECK_LOCK_TIMEOUT_MS}) this stays within the 500 ms these routes may take (docs/response-times). Without an
 * answer in time the payment is not judged by that rate: the node judges it at the broadcast.
 */
export const RELAY_FEE_WAIT_MS = 200;

/**
 * How long that answer judges, counted from the question: a submit asks before it takes its locks, and one that waited
 * longer for them no longer judges by it. The rule on events allows a change this long to arrive (CONTRIBUTING.md).
 */
export const RELAY_FEE_VALID_MS = 1_000;

/**
 * Upper bound of the bytes a signed PSBT spends on one P2WPKH input apart from its previous transaction: the outpoint
 * and sequence in the unsigned transaction (41), `witnessUtxo` (about 40), and the final witness or a partial
 * signature with its key (about 115), each with its PSBT key and length bytes.
 */
export const PSBT_BYTES_PER_INPUT = 300;

/** Upper bound of the rest of a signed PSBT: header, version, lock time, counts, and two outputs. */
export const PSBT_FIXED_BYTES = 1_000;

/**
 * `prepare` requests per wallet account and minute, in each running instance. Each one reads the outputs of up to 50
 * addresses and their previous transactions from the database, under the spend lock of its blockchain; a person sends
 * a few per payment.
 */
export const PREPARE_REQUESTS_PER_WINDOW = 10;
export const PREPARE_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the prepare limiter of one instance; the least recently used one is dropped beyond. */
export const PREPARE_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * `prepare/:prepareId/confirm/begin` requests (feature `transactionPasskeyConfirmation`) per wallet account and minute,
 * in each running instance: a budget of its own, so a passkey confirmation never takes the budget of `prepare`. A
 * person begins one per payment, and again after a dismissed passkey dialog; every begin also counts against the live
 * `confirm` challenges of its session (`ChallengeRateLimited`).
 */
export const CONFIRM_BEGIN_REQUESTS_PER_WINDOW = 10;
export const CONFIRM_BEGIN_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the confirmation begin limiter of one instance; the least recently used one is dropped beyond. */
export const CONFIRM_BEGIN_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * `prepare/:prepareId/check` requests per wallet account and minute, in each running instance: a budget of its own, so
 * checking a payment never takes the budget of `submit`. A client asks once before the device signs.
 */
export const PREPARE_CHECK_REQUESTS_PER_WINDOW = 30;
export const PREPARE_CHECK_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the check limiter of one instance; the least recently used one is dropped beyond. */
export const PREPARE_CHECK_LIMITER_MAX_ACCOUNTS = 100_000;

/**
 * `submit` requests per wallet account and minute, in each running instance. A submit of a payment that is not queued
 * yet (with the signed transaction, or by its `prepareId` alone) waits for the spend lock of its blockchain, which
 * every prepare and submit of every account needs, so one account must not be able to ask for it without a bound. A
 * client sends at most a few submits per payment (the wallet package tries a signed payment six times), so 30 leaves
 * room for several payments and their repeats.
 */
export const SUBMIT_REQUESTS_PER_WINDOW = 30;
export const SUBMIT_WINDOW_MS = 60 * 1000;
/** Accounts tracked by the submit limiter of one instance; the least recently used one is dropped beyond. */
export const SUBMIT_LIMITER_MAX_ACCOUNTS = 100_000;
