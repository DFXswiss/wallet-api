/**
 * First key of the advisory lock of one wallet account's requests of a blockchain (the second key is
 * `hashtext(blockchain || ':' || wallet account)`): wallet-api holds it while it counts and writes the account's
 * requests, the sync service while it deletes the account's expired ones.
 */
export const CHAIN_REQUEST_ADVISORY_LOCK = 481201007;

/** SQL: takes the advisory lock of the account's requests; `$1` is the blockchain, `$2` the wallet account. */
export const LOCK_ACCOUNT_REQUESTS = `SELECT pg_advisory_xact_lock(${CHAIN_REQUEST_ADVISORY_LOCK}, hashtext($1::text || ':' || $2::text))`;

/**
 * The channel wallet-api notifies when an account asked for an address the sync service has to read
 * (`requestWatchedAddresses`); the payload is the blockchain and the mark of this notification (`<blockchain>:<id>`). It
 * wakes the address job of the sync service at once.
 */
export const ADDRESS_REQUEST_CHANNEL = 'btc_address_request';

/**
 * SQL: notifies `$1` ({@link ADDRESS_REQUEST_CHANNEL}) for the blockchain `$2` and leaves the mark the payload names
 * (`btc_address_wake`), both with the transaction. The address job takes the marks with every run
 * (`BitcoinStore.takeAddressWakes`), so a notification that never arrived is logged instead of repaired in silence
 * (CONTRIBUTING.md, hard rule on events, point 6).
 */
export const NOTIFY_ADDRESS_REQUEST = `WITH "mark" AS (INSERT INTO "btc_address_wake" ("blockchain") VALUES ($2::text) RETURNING "id")
  SELECT pg_notify($1, $2::text || ':' || "id") FROM "mark"`;

/**
 * First key of the advisory lock of one descriptor's watch rows (the second key is `hashtext(descriptor id)`): the sync
 * service holds it shared while it adds or links the derived addresses of the descriptor (`BitcoinStore.addDerived`),
 * wallet-api exclusively while it deletes an imported seed (`EncryptedSecretStore.remove`), so the fixed wallet
 * addresses it detaches from the seed's descriptors first are all the rows the descriptors have.
 */
export const DESCRIPTOR_LINK_ADVISORY_LOCK = 481201012;

/** SQL: takes the lock of a descriptor's watch rows shared; `$1` is the descriptor id. */
export const LOCK_DESCRIPTOR_LINKS_SHARED = `SELECT pg_advisory_xact_lock_shared(${DESCRIPTOR_LINK_ADVISORY_LOCK}, hashtext($1::text))`;

/** SQL: takes the lock of a descriptor's watch rows exclusively; `$1` is the descriptor id. */
export const LOCK_DESCRIPTOR_LINKS = `SELECT pg_advisory_xact_lock(${DESCRIPTOR_LINK_ADVISORY_LOCK}, hashtext($1::text))`;

/**
 * `last_error` of a requested address (without descriptor) whose history is longer than the sync service follows. It
 * is not subscribed and not tried again, and its transaction and output rows are deleted; a descriptor that derives
 * the address syncs it again. It counts as an address without activity.
 */
export const HISTORY_TOO_LONG = 'history too long';

/** SQL: the row (of `table` when named) is a requested address refused for its long history (`HISTORY_TOO_LONG`). */
export const refusedForHistory = (table = ''): string => {
  const prefix = table ? `"${table}".` : '';
  return `(${prefix}"status" = 'error' AND ${prefix}"last_error" = '${HISTORY_TOO_LONG}')`;
};

/**
 * SQL: every coin and transaction of the watched address row `watched` (an alias of `btc_watched_address`) carries the id
 * of its key: none was ever written, or the last sync wrote them with it (`rows_synced_at`, `rows_key_id`), or it found
 * none. The trigger `wallet_address_synced` judges the same way. Read from the row alone, whatever their number.
 */
export const rowsMarked = (watched: string): string => `(${watched}."synced_at" IS NULL
  OR COALESCE(${watched}."rows_synced_at" = ${watched}."synced_at", false)
    AND (COALESCE(${watched}."rows_tx_count" = 0, false)
      OR COALESCE(${watched}."rows_key_id" = ${watched}."key_id", false)))`;

/**
 * SQL: the row `request` (an alias of `btc_address_request`) expired by its own last request: `windowDays` (a
 * parameter) ago, or `activeWindowDays` ago for an address with activity (transactions or outputs, and not refused for
 * its long history), whether or not the address stays watched for someone else. The expiry of the address itself
 * (`BitcoinStore.expireRequested`) also counts a non-null `electrum_status` as activity; a request of such an address
 * without transactions or outputs therefore expires after `windowDays`, and is started again as a first request, while
 * the address can stay watched until `activeWindowDays`. wallet-api starts an expired request again as a first request (`requestWatchedAddresses`), and the sync
 * service deletes it (`BitcoinStore.expireRequested`): one rule for both.
 */
export const requestExpired = (request: string, windowDays: string, activeWindowDays: string): string =>
  `${request}."last_requested_at" < now() - make_interval(days => CASE WHEN
     (EXISTS (SELECT 1 FROM "btc_address_transaction" x
              WHERE x."blockchain" = ${request}."blockchain" AND x."address" = ${request}."address")
      OR EXISTS (SELECT 1 FROM "btc_utxo" x
                 WHERE x."blockchain" = ${request}."blockchain" AND x."address" = ${request}."address"))
     AND NOT EXISTS (SELECT 1 FROM "btc_watched_address" x
                     WHERE x."blockchain" = ${request}."blockchain" AND x."address" = ${request}."address"
                       AND ${refusedForHistory('x')})
     THEN ${activeWindowDays}::int ELSE ${windowDays}::int END)`;

/**
 * SQL: the row `request` (an alias of `btc_address_request`) has lapsed: it expired ({@link requestExpired}) and no
 * wallet of its own account holds the address (`account_wallet_address`, README "Wallets"), whose request is kept while
 * the wallet holds it. The readers that count an account's requested addresses as its own (the portfolio) use it, so a
 * fixed wallet address never drops out of them; the subquery's alias (`held_fixed`) is used nowhere else.
 */
export const requestLapsed = (request: string, windowDays: string, activeWindowDays: string): string =>
  `(${requestExpired(request, windowDays, activeWindowDays)} AND NOT EXISTS (
     SELECT 1 FROM "account_wallet_address" held_fixed
     WHERE held_fixed."blockchain" = ${request}."blockchain" AND held_fixed."address" = ${request}."address"
       AND held_fixed."wallet_account_id" = ${request}."wallet_account_id"))`;
