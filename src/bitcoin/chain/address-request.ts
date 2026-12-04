/**
 * First key of the advisory lock of one wallet account's requests of a blockchain (the second key is
 * `hashtext(blockchain || ':' || wallet account)`): wallet-api holds it while it counts and writes the account's
 * requests, the sync service while it deletes the account's expired ones.
 */
export const CHAIN_REQUEST_ADVISORY_LOCK = 481201007;

/** SQL: takes the advisory lock of the account's requests; `$1` is the blockchain, `$2` the wallet account. */
export const LOCK_ACCOUNT_REQUESTS = `SELECT pg_advisory_xact_lock(${CHAIN_REQUEST_ADVISORY_LOCK}, hashtext($1::text || ':' || $2::text))`;

/**
 * SQL: the row `request` (an alias of `btc_address_request`) expired by its own last request: `windowDays` (a
 * parameter) ago, or `activeWindowDays` ago for an address with activity (transactions or outputs), whether or not the
 * address stays watched for someone else. wallet-api starts an expired request again as a first request
 * (`requestWatchedAddresses`), and the sync service deletes it (`BitcoinStore.expireRequested`): one rule for both.
 */
export const requestExpired = (request: string, windowDays: string, activeWindowDays: string): string =>
  `${request}."last_requested_at" < now() - make_interval(days => CASE WHEN
     EXISTS (SELECT 1 FROM "btc_address_transaction" x
             WHERE x."blockchain" = ${request}."blockchain" AND x."address" = ${request}."address")
     OR EXISTS (SELECT 1 FROM "btc_utxo" x
                WHERE x."blockchain" = ${request}."blockchain" AND x."address" = ${request}."address")
     THEN ${activeWindowDays}::int ELSE ${windowDays}::int END)`;
