/**
 * `NOTIFY` of wallet-api to the sync service: an address is new (no payload), or one that is known was asked for
 * (`ADDRESS_ASKED`).
 */
export const EVM_ADDRESS_CHANNEL = 'evm_address_requested';
export const ADDRESS_ASKED = 'asked';

/** An address counts as requested for this long: the job `changes` then reads it after each head. */
export const REQUESTED_MINUTES = 15;
