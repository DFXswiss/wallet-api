/**
 * `NOTIFY` of wallet-api to the sync service: an address is new (the address itself), or one that is known was asked
 * for (`ADDRESS_ASKED`).
 */
export const EVM_ADDRESS_CHANNEL = 'evm_address_requested';
export const ADDRESS_ASKED = 'asked';

/** An address counts as requested for this long: the job `changes` then reads it after each head. */
export const REQUESTED_MINUTES = 15;

/** Requests count at most once in this time: per account where they are noted, per address where they are taken up. */
export const REQUEST_SECONDS = 60;
