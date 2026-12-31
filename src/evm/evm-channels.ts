/**
 * `NOTIFY` of wallet-api to the sync service: an address is new (the address itself), or one that is known was asked
 * for (`ADDRESS_ASKED`).
 */
export const EVM_ADDRESS_CHANNEL = 'evm_address_requested';
export const ADDRESS_ASKED = 'asked';

/** An address counts as requested for this long: the job `changes` then reads it after each head. */
export const REQUESTED_MINUTES = 15;

/** A wallet that is read or stays open is noted at most once in this time. A reload of the user is noted each time. */
export const REQUEST_SECONDS = 60;

/**
 * An address is compared for its users at most once in this time, six times a minute, as each comparison can ask the
 * provider's transfer index. A request within it is not lost: it is taken up after it, and `refreshing` says so.
 */
export const COMPARE_SECONDS = 10;

/**
 * The rows `a` of `evm_account_address` whose request a network has not taken up yet and may take up now; `e` is the row
 * of the address on that network, null before it has one.
 */
export const REQUEST_OPEN = `(a."asked_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
  AND (e."asked_at" IS NULL OR (
    e."asked_at" < a."asked_at" AND e."asked_at" < now() - make_interval(secs => ${COMPARE_SECONDS})
  )))`;
