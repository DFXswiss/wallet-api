import { checksumAddress } from './evm-address';
import type { EvmAction, EvmGasPrice, EvmPayment, EvmPaymentState } from './evm-api.types';
import { feeCeiling } from './evm-fees';
import type { Hex } from './evm-hex';
import { EvmNetwork } from './evm-networks';
import { possibleOf } from './evm-payment-states';
import type { EvmPaymentRow } from './evm-payment.store';
import type { EvmTransactionFields } from './evm-transaction';

// What the routes answer of a stored payment (docs/evm-foundation.md, section 10). Pure functions.

export const nativeAssetOf = ({ id, nativeSymbol }: EvmNetwork): string => `${id}:${nativeSymbol}`;

/**
 * The state of a payment. One that was refused by the network or expired while another payment sent the very same
 * transaction is `replaced` by that one: "rejected" and "expired" say that nothing left the wallet for it.
 */
export function stateOf({
  status,
  state,
  live,
  same,
}: Pick<EvmPaymentRow, 'status' | 'state' | 'live' | 'same'>): EvmPaymentState {
  const own = status ?? (live || state === 'refused' ? state : 'expired');
  return same.length > 0 && (own === 'rejected' || own === 'expired') ? 'replaced' : own;
}

/** The transaction of a payment whose estimate is done. */
export const fieldsOf = (row: EvmPaymentRow, chainId: bigint): EvmTransactionFields => ({
  type: row.type,
  chainId,
  nonce: BigInt(row.nonce),
  maxFee: BigInt(row.maxFee),
  priorityFee: row.priorityFee === null ? null : BigInt(row.priorityFee),
  gasLimit: BigInt(row.gasLimit),
  to: row.callTo,
  value: BigInt(row.callValue),
  data: row.callData,
});

/** The fee ceiling of a payment; null while its gas is not known. */
export const ceilingOf = ({ gasLimit, maxFee, l1Fee }: EvmPaymentRow): bigint | null =>
  gasLimit === null ? null : feeCeiling(BigInt(gasLimit), BigInt(maxFee), BigInt(l1Fee));

export function paymentAnswer(row: EvmPaymentRow, network: EvmNetwork, chainId: bigint): EvmPayment {
  const state = stateOf(row);
  const isPrepared = state === 'prepared';
  const { assetId, recipient, amount } = (row.result ?? row.params) as {
    assetId: string;
    recipient: Hex;
    amount: string;
  };
  const price: EvmGasPrice =
    row.type === 'legacy'
      ? { type: 'legacy', gasPrice: row.maxFee }
      : { type: 'eip1559', maxFeePerGas: row.maxFee, maxPriorityFeePerGas: row.priorityFee };
  const ceiling = ceilingOf(row);
  return {
    prepareId: row.id,
    network: network.id,
    from: checksumAddress(row.from),
    state,
    kind: row.kind,
    replaces: row.replacesId,
    versionTransactions: isPrepared && row.kind !== 'payment' ? row.versions.map(({ raw }) => raw) : [],
    action: { type: row.action as EvmAction['type'], assetId, recipient: checksumAddress(recipient), amount },
    signing: isPrepared
      ? {
          transaction: {
            ...price,
            chainId: Number(chainId),
            nonce: Number(row.nonce),
            to: checksumAddress(row.callTo),
            value: row.callValue,
            data: row.callData,
            gasLimit: row.gasLimit,
          },
          signingHash: row.signingHash,
        }
      : null,
    fee:
      ceiling === null ? null : { assetId: nativeAssetOf(network), ceiling: ceiling.toString(), l1DataFee: row.l1Fee },
    ...possibleOf(row.versions, row.status === 'rejected', row.handover ?? null),
    refusal: row.refusal,
    expiresAt: new Date(row.expiresAt).toISOString(),
    hash: row.hash,
    confirmations: row.confirmations,
    // As the Bitcoin account names it (`openCryptoPayOf` of bitcoin-send.service.ts): only where it belongs to one.
    ...(row.openCryptoPayOf ? { openCryptoPayId: row.openCryptoPayOf } : {}),
  };
}
