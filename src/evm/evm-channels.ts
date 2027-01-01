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
 * The provider's transfer index is asked for the requests of an address at most once in this time, six times a minute,
 * however many accounts hold it. Every request is compared with the chain at once; only the look at the index of one
 * that comes within this time of the last look waits, until the moment this time is over, and `refreshing` says so.
 */
export const INDEX_SECONDS = 10;

/**
 * The rows `a` of `evm_account_address` whose request a network has not taken up yet; `e` is the row of the address on
 * that network, null before it has one. Each request is taken up as soon as a head answers it.
 */
export const REQUEST_OPEN = `(a."asked_at" > now() - make_interval(mins => ${REQUESTED_MINUTES})
  AND (e."asked_at" IS NULL OR e."asked_at" < a."asked_at"))`;
