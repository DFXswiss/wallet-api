import type { EvmActionHandler } from './evm-action';
import { EVM_TRANSFER } from './transfer';

/** Every action a payment can have; the `CHECK` of `evm_prepared_payment.action` names the same ones. */
const EVM_ACTIONS: readonly EvmActionHandler<unknown, unknown>[] = [EVM_TRANSFER];

export function evmAction(type: string): EvmActionHandler<unknown, unknown> {
  const handler = EVM_ACTIONS.find((action) => action.type === type);
  if (!handler) {
    throw new Error(`the action ${type} of a payment is unknown`);
  }
  return handler;
}
