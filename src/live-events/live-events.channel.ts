/**
 * The database channel of the live account events (README.md, "Live events"). The triggers of the migration
 * `1799210000000-LiveAccountEvents` send `NOTIFY wallet_account_changed, '<account id>:<kind>[,<kind>]'` in the same
 * transaction that changes a row the wallet shows, and wallet-api's one `LISTEN` connection hands them to the open
 * streams of that account. The payload holds the internal account id and the kinds only: no amount, address, txid, or
 * other id.
 *
 * The triggers of the migration `1799535000000-AssetPrice` send `asset:<change>:<asset key>` on the same channel when a
 * price or a price history is stored. It is the same for every account, so one notification serves every open stream.
 */
export const LIVE_EVENTS_CHANNEL = 'wallet_account_changed';

/**
 * What changed, as the client reloads it:
 * - `chain`: a transaction of an address of the account was seen, confirmed, replaced or dropped, a balance changed,
 *   an address finished its sync, or an outgoing payment was queued or changed its status;
 * - `history`: the merged history of chain and DFX transactions, or the DFX link;
 * - `fiat`: the fiat balances of the linked DFX account and their movements;
 * - `portfolio`: the pre-computed portfolio value.
 */
export const LIVE_EVENT_KINDS = ['chain', 'history', 'fiat', 'portfolio'] as const;

export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type LiveNotification = { accountId: string; kinds: LiveEventKind[] };

function isKind(value: string): value is LiveEventKind {
  return (LIVE_EVENT_KINDS as readonly string[]).includes(value);
}

/**
 * What changed of an asset: `price`, the answer of `GET /v1/wallet/assets/:asset/price`, or `history`, that of
 * `GET /v1/wallet/assets/:asset/price/history`.
 */
export type LiveAssetChange = 'price' | 'history';

/** The keys of the changed assets, as the stream sends them: sorted, each once per list. */
export type LiveAssetChanges = Record<LiveAssetChange, readonly string[]>;

const ASSET_CHANGE = /^asset:(price|history):((?:test:)?[A-Za-z0-9][A-Za-z0-9.]{0,15})$/;

/** Reads one payload of the channel about an asset; anything but `asset:<change>:<asset key>` is ignored. */
export function parseAssetNotification(
  payload: string | undefined,
): { change: LiveAssetChange; asset: string } | undefined {
  const match = ASSET_CHANGE.exec(payload ?? '');
  return match ? { change: match[1] as LiveAssetChange, asset: match[2] } : undefined;
}

/** Reads one payload of the channel; anything that is not `<uuid>:<kind>[,<kind>]` of known kinds is ignored. */
export function parseLiveNotification(payload: string | undefined): LiveNotification | undefined {
  const [accountId, list, ...extra] = (payload ?? '').split(':');
  if (extra.length > 0 || !UUID.test(accountId) || !list) {
    return undefined;
  }
  const kinds = list.split(',');
  if (!kinds.every(isKind)) {
    return undefined;
  }
  return { accountId, kinds: [...new Set(kinds)] };
}
