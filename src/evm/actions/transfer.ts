import { encodeCall } from '../evm-abi';
import { Hex, parseAddress } from '../evm-hex';
import type { EvmActionHandler } from './evm-action';

/** `amount` in the smallest unit of the asset; null for everything there is (`max`). */
export type EvmTransferParams = { assetId: string; recipient: Hex; amount: string | null };
export type EvmTransferResult = { assetId: string; recipient: Hex; amount: string };

const WHOLE = /^[0-9]{1,78}$/;

/** The payment of a native coin or a token of the registry to one address. */
export const EVM_TRANSFER: EvmActionHandler<EvmTransferParams, EvmTransferResult> = {
  type: 'transfer',

  parse(params) {
    const { assetId, recipient, amount } = params as Partial<EvmTransferParams>;
    if (typeof assetId !== 'string' || (amount !== null && !WHOLE.test(String(amount)))) {
      throw new Error('the parameters of a transfer are malformed');
    }
    return { assetId, recipient: parseAddress(recipient), amount };
  },

  build({ assetId, recipient, amount }, { nativeAssetId, contractOf, available, fee }) {
    const isNative = assetId === nativeAssetId;
    // `max` of nothing is still a payment of the smallest unit, so the check of the funds says what is missing.
    const most = available(assetId) - (isNative ? fee : 0n);
    const sent = amount !== null ? BigInt(amount) : most > 0n ? most : 1n;
    const contract = contractOf(assetId);
    return {
      call:
        contract === null
          ? { to: recipient, value: sent, data: '0x' }
          : { to: contract, value: 0n, data: encodeCall('transfer(address,uint256)', [recipient, sent]) },
      result: { assetId, recipient, amount: sent.toString() },
    };
  },

  leavesFee: ({ assetId, amount }, nativeAssetId) => amount === null && assetId === nativeAssetId,

  spends: ({ assetId, amount }) => [{ assetId, amount: BigInt(amount) }],

  proof: ({ recipient, amount }, { to, data }, from) =>
    data === '0x' ? null : { contract: to, from, to: recipient, value: BigInt(amount) },
};
