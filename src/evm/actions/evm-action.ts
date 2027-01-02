import type { TransferEvent } from '../evm-abi';
import type { Hex } from '../evm-hex';

/** What the chain is asked to carry out. */
export type EvmActionCall = { to: Hex; value: bigint; data: Hex };

/** What a payment takes from the address, beside the fee. */
export type EvmSpend = { assetId: string; amount: bigint };

/** What an action may use to build its call: values of the database only. */
export type EvmActionContext = {
  /** The registry id of the native coin of the network. */
  nativeAssetId: string;
  /** The contract of a token of the registry; null for the native coin. Throws for an asset it does not list. */
  contractOf(assetId: string): Hex | null;
  /** What the address can spend of an asset: its balance without what its open payments take. */
  available(assetId: string): bigint;
  /** The fee ceiling of the payment; 0n before the gas is known. */
  fee: bigint;
};

/**
 * One action of a payment (docs/evm-foundation.md, section 9, "Contract calls of other features"), used by wallet-api
 * and the sync service alike. Everything else of a payment knows its action only by the name.
 */
export interface EvmActionHandler<Params, Result> {
  /** The value of the column `action` and of `action.type` in the answers. */
  readonly type: string;
  /** Checks the stored parameters; pure, without the database. */
  parse(params: unknown): Params;
  /** The call and the completed action; pure. */
  build(params: Params, context: EvmActionContext): { call: EvmActionCall; result: Result };
  /**
   * Whether these parameters take what the fee leaves of the native coin. Such an amount is known only with the fee, and
   * a speed-up makes it smaller, because nothing else is left to pay the higher fee from.
   */
  leavesFee(params: Params, nativeAssetId: string): boolean;
  /** What the completed action takes, for the balance check of this payment and of the later ones. */
  spends(result: Result): EvmSpend[];
  /** The `Transfer` without which a mined payment did not do what was confirmed; null when its success is enough. */
  proof(result: Result, call: EvmActionCall, from: Hex): TransferEvent | null;
}
