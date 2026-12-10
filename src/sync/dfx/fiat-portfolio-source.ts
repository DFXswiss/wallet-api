import {
  FIAT_CURRENCIES,
  FIAT_DECIMALS,
  FIAT_SOURCE,
  FIAT_STALE_AFTER_MS,
  fiatAssetId,
  fiatPriceAsset,
} from '../../fiat/fiat-model';
import type { Queryable } from '../database';

/**
 * SQL: since when the balance `alias` (a row of `fiat_balance`) is known, for the opening entry of a balance without
 * movements: the earlier of its source time (`updated` of the DFX API) and the time of the link (`linkedAt`, SQL of a
 * timestamptz). Not the source time alone: whether the DFX API moves it with every answer or only with a change of
 * the balance, this time stays where it is while the amounts stay, so neither a sync that changes nothing moves the
 * history nor does it make the account due (the portfolio's input key holds this time, src/sync/portfolio/).
 */
export const FIAT_KNOWN_SINCE_SQL = (alias: string, linkedAt: string): string =>
  `least(${alias}."source_updated_at", ${linkedAt})`;

/**
 * One holding as a source gives it to the pre-computed portfolio (`portfolioJob` takes these in while the fiat
 * balances are part of it): balances in the smallest unit (cents here), the ledger of confirmed changes, `complete`
 * false while the source is behind, and then `currentAt`, the time of its last sync (Unix milliseconds), up to which
 * the stored values are known current.
 */
export type FiatHoldingInput = {
  assetId: string;
  source: string;
  decimals: number;
  testValue: boolean;
  priceAsset: string | null;
  data: {
    balance: bigint;
    ledger: { time: number; amount: bigint }[];
    complete: boolean;
    currentAt?: number;
  } | null;
};

/**
 * The fiat holdings of an account (source `fiat`, assets `fiat:EUR` and `fiat:CHF`), none while it has no `active` DFX
 * link. A holding's value is `available + reserved`: a reservation (a buy or payout from the balance that is not
 * settled yet) moves money between the two and keeps the value, and `pending` (sale proceeds not credited yet) is never
 * counted. Its ledger is the movements, each with what it moved of `available + reserved`, so the history counts a
 * transfer between fiat and crypto once on each side: a buy from the balance leaves the fiat balance when it settles
 * (`BuySettled`) and arrives as an on-chain transaction of the chain source; a sale leaves the chain and arrives as
 * `SaleProceedsCredited`.
 *
 * When the stored movements do not add up to the current balance (the DFX API keeps no older history), the difference
 * is an opening entry at the time of the oldest movement, or, without movements, at the time the balance is known
 * since ({@link FIAT_KNOWN_SINCE_SQL}), so the history never invents a jump at the current point. The holding is not
 * known (`data` null) before the first sync, and not complete while the last sync is older than
 * {@link FIAT_STALE_AFTER_MS}.
 */
export async function fiatHoldings(db: Queryable, walletAccountId: string, now: number): Promise<FiatHoldingInput[]> {
  const [link] = await db.query<{ state: string; synced_at: Date | null; linked_at: Date }>(
    `SELECT l."state", s."synced_at", l."linked_at" FROM "dfx_link" l
     LEFT JOIN "fiat_sync_state" s ON s."wallet_account_id" = l."wallet_account_id"
     WHERE l."wallet_account_id" = $1`,
    [walletAccountId],
  );
  if (!link || link.state !== 'active') {
    return [];
  }
  const balances = await db.query<{ currency: string; value: string; known_since: string }>(
    `SELECT "currency", trunc(("available" + "reserved") * 100)::text AS "value",
       floor(extract(epoch FROM ${FIAT_KNOWN_SINCE_SQL('b', '$2')}))::bigint::text AS "known_since"
     FROM "fiat_balance" b WHERE b."wallet_account_id" = $1`,
    [walletAccountId, link.linked_at],
  );
  const movements = await db.query<{ currency: string; time: string; amount: string }>(
    `SELECT "currency", extract(epoch FROM "created")::bigint::text AS "time",
       trunc(("available_delta" + "reserved_delta") * 100)::text AS "amount"
     FROM "fiat_balance_movement" WHERE "wallet_account_id" = $1 AND "available_delta" + "reserved_delta" <> 0
     ORDER BY "created", "id"`,
    [walletAccountId],
  );
  const syncedAt = link.synced_at === null ? null : new Date(link.synced_at).getTime();
  const complete = syncedAt !== null && now - syncedAt <= FIAT_STALE_AFTER_MS;
  return FIAT_CURRENCIES.map((currency): FiatHoldingInput => {
    const holding = {
      assetId: fiatAssetId(currency),
      source: FIAT_SOURCE,
      decimals: FIAT_DECIMALS,
      testValue: false,
      priceAsset: fiatPriceAsset(currency),
    };
    const balanceRow = balances.find((row) => row.currency === currency);
    if (syncedAt === null || !balanceRow) {
      return { ...holding, data: null };
    }
    const balance = BigInt(balanceRow.value);
    const ledger = movements
      .filter((row) => row.currency === currency)
      .map((row) => ({ time: Number(row.time), amount: BigInt(row.amount) }));
    const opening = balance - ledger.reduce((sum, entry) => sum + entry.amount, 0n);
    if (opening !== 0n) {
      const time = ledger.length > 0 ? ledger[0].time : Number(balanceRow.known_since);
      ledger.unshift({ time, amount: opening });
    }
    return {
      ...holding,
      data: complete ? { balance, ledger, complete } : { balance, ledger, complete, currentAt: syncedAt },
    };
  });
}
