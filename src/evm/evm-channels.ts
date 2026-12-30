/** `NOTIFY` of wallet-api to the sync service: an address is new, or was asked for after a pause. No payload. */
export const EVM_ADDRESS_CHANNEL = 'evm_address_requested';

/** An address counts as requested for this long: the job `changes` then reads it after each head. */
export const REQUESTED_MINUTES = 15;
