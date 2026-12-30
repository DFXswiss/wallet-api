import { walletError } from '../common/wallet-error';

/**
 * The swap through DFX whose deposit a payment pays (README.md, "Swap"; feature `dfxSwap`): the app names it when it
 * prepares the Bitcoin payment or starts the Spark send of the deposit, and it stays with the payment and its speed-ups.
 * So the wallet knows from the first second that the payment is a swap, not a payment to a third party, and the merged
 * history joins it to DFX's transaction by the order.
 *
 * - `orderUid`: the `uid` of the order as the DFX API answered it.
 * - `targetAssetId`: the asset the customer receives, an id of `GET /v1/wallet/assets`.
 * - `targetAmount`: the amount DFX estimated, a decimal string above zero in units of the target asset. It is an
 *   estimate: the history shows DFX's amount instead once DFX names one.
 */
export type PaymentSwap = {
  orderUid: string;
  targetAssetId: string;
  targetAmount: string;
};

/** A uid of the DFX API; `dfx_transaction.order_uid` holds the same. */
export const ORDER_UID = /^[A-Za-z0-9_-]{1,64}$/;
const ASSET_ID = /^[A-Za-z0-9]{1,64}:[^\s:]{1,64}$/;
/** At most 30 digits before the point and 18 after it, the most decimals an asset of the wallet has. */
const AMOUNT = /^(0|[1-9][0-9]{0,29})(\.[0-9]{1,18})?$/;
const KEYS = ['orderUid', 'targetAssetId', 'targetAmount'];

const isText = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value);

/** The swap `value` describes, or undefined for anything but an object of exactly the three valid fields. */
function readSwap(value: unknown): PaymentSwap | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { orderUid, targetAssetId, targetAmount } = value as Record<string, unknown>;
  return Object.keys(value).every((key) => KEYS.includes(key)) &&
    isText(orderUid, ORDER_UID) &&
    isText(targetAssetId, ASSET_ID) &&
    isText(targetAmount, AMOUNT) &&
    /[1-9]/.test(targetAmount)
    ? { orderUid, targetAssetId, targetAmount }
    : undefined;
}

/**
 * The present `swap` of a payment request that pays `paidAssetId`, checked: 400 `SwapInvalid` for anything but the
 * object above, for the paid asset itself as the target, and for a target that `isAsset` does not know.
 */
export async function parsePaymentSwap(
  value: unknown,
  paidAssetId: string,
  isAsset: (assetId: string) => Promise<boolean>,
): Promise<PaymentSwap> {
  const swap = readSwap(value);
  if (!swap || swap.targetAssetId === paidAssetId || !(await isAsset(swap.targetAssetId))) {
    throw walletError(400, 'SwapInvalid');
  }
  return swap;
}

/**
 * A stored `swap` (jsonb) read back: what {@link parsePaymentSwap} wrote, or null for none and for anything else (a row
 * written by hand), so a broken row never breaks an answer.
 */
export function storedSwap(value: unknown): PaymentSwap | null {
  return readSwap(value) ?? null;
}

/** Whether two payments name the same swap, or both none. */
export function sameSwap(a: PaymentSwap | null, b: PaymentSwap | null): boolean {
  return (
    a?.orderUid === b?.orderUid && a?.targetAssetId === b?.targetAssetId && a?.targetAmount === b?.targetAmount
  );
}

/** The rows of the account answer's history with the swap of their payment (`swaps`, by txid), others unchanged. */
export function historyWithSwaps<T extends { txid: string }>(
  history: readonly T[],
  swaps: ReadonlyMap<string, PaymentSwap>,
): (T & { swap?: PaymentSwap })[] {
  return history.map((row) => {
    const swap = swaps.get(row.txid);
    return swap ? { ...row, swap } : row;
  });
}

/** SQL: whether the registry holds the asset `$1`. */
export const ASSET_EXISTS_SQL = `SELECT EXISTS (SELECT 1 FROM "wallet_asset" WHERE "id" = $1) AS "known"`;
