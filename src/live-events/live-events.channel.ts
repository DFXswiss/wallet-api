/**
 * The database channel of the live account events (README.md, "Live events"). The triggers of the migration
 * `1799210000000-LiveAccountEvents` send `NOTIFY wallet_account_changed, '<account id>:<kind>[,<kind>]'` in the same
 * transaction that changes a row the wallet shows, and wallet-api's one `LISTEN` connection hands them to the open
 * streams of that account. The payload holds the internal account id and the kinds only: no amount, address, txid, or
 * other id. A change that belongs to no account names `*` instead of one and goes to every open stream.
 *
 * The triggers of the migration `1799535000000-AssetPrice` send `asset:<change>:<asset key>` on the same channel when a
 * price or a price history is stored. It is the same for every account, so one notification serves every open stream.
 * They send `asset:synced:<asset key>[,<asset key>]` with every write that moves the time of a sync, also of a price that
 * was only confirmed.
 */
export const LIVE_EVENTS_CHANNEL = 'wallet_account_changed';

/** In place of the account id: the change concerns every account. */
export const EVERY_ACCOUNT = '*';

/**
 * Before the keys of the assets whose stored prices were synced, which may end that one is `stale`. It is for wallet-api
 * alone (`AssetStateWatch`); a process that does not know it ignores it.
 */
export const ASSETS_SYNCED = 'asset:synced:';

/**
 * One notification of `ASSETS_SYNCED` has at most this many keys, a write of more sends several. A key has at most 21
 * characters, so the payload stays far below the 8000 bytes from which Postgres refuses it, and with it the write.
 */
export const SYNCED_ASSETS_MAX = 100;

/**
 * What changed, as the client reloads it:
 * - `chain`: a transaction of an address of the account was seen, confirmed, replaced or dropped, a balance changed,
 *   an address finished its sync, an outgoing payment was queued or changed its status, a wallet came or went, its key
 *   was bound or moved, an `xpub` wallet got addresses, or a prepared payment came or ended before its time; for an
 *   account with a live Waystone address also what `GET /v1/wallet/waystone/regtest/live/account` answers changed: the
 *   address, a payment, the welcome grant, a faucet request, an output, or the state or the height of the node (the
 *   triggers of the migration `1799561961000-WaystoneRulesVersion`); for every account when that node became usable or
 *   stopped being it;
 * - `history`: the merged history of chain and DFX transactions, or the DFX link;
 * - `fiat`: the fiat balances of the linked DFX account and their movements;
 * - `portfolio`: the pre-computed portfolio value;
 * - `deuroFrankencoin`: the contract state of the feature `dEUROFrankencoin`, for every account: the reserve, supply or
 *   price of FPS, a rate of the dEURO savings or its pending change (the triggers of the migration
 *   `1799553700000-DeuroFrankencoinState`); for one account: a reload of that state was asked for or has ended,
 *   which its progress tells (the migration `1799555000000-DeuroFrankencoinReload`), or what the contracts hold of its
 *   EVM address changed (the migration `1799561200000-DeuroFrankencoinAccount`). Its notifications name no other
 *   kind, because a process that does not know a kind ignores the whole payload;
 * - `swapAssets`: the assets of the swap through DFX (feature `dfxSwap`), for every account: the list the sync service
 *   stores changed, or it is fresh again after it was too old to be offered (the triggers of the migration
 *   `1799512000000-DfxSwap`). Its notifications name no other kind either;
 * - `evmHead`: an EVM network has another newest block or other fees, for every account: the confirmations of its
 *   movements and its fees, and nothing of any other family (the migration `1799557300000-EvmLiveHeads`);
 * - `contacts`: a contact of the account's contact book, or an address of one, was added, changed or deleted (the
 *   triggers of the migration `1799561300000-ContactLiveEvents`). Its notifications name no other kind either;
 * - `assetReload`: a reload of an asset by the account was accepted or has ended, which the route of the reload tells
 *   (the migration `1799561500000-AssetReload`). Its notifications name no other kind either;
 * - `balanceReload`: for one account, a reload of its balances was asked for or has ended, which its progress tells
 *   (`GET /v1/wallet/balances/reload`, the migration `1799561600000-BalanceReload`). Its notifications name no other
 *   kind either. A changed balance itself is the kind `chain` or `portfolio`;
 * - `priceReload`: for one account, a reload of the prices was asked for or has ended, which its progress tells
 *   (`GET /v1/wallet/prices/reload`, the migration `1799561700000-AssetPriceReload`). Its notifications name no other
 *   kind either. A changed price itself is the event `assets`, below.
 */
export const LIVE_EVENT_KINDS = [
  'chain',
  'history',
  'fiat',
  'portfolio',
  'deuroFrankencoin',
  'swapAssets',
  'evmHead',
  'contacts',
  'assetReload',
  'balanceReload',
  'priceReload',
] as const;

export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number];

/**
 * The kinds a change that belongs to no account may name: only what is the same for every account. For `chain` that is
 * whether the Waystone node can be used; it also reaches a wallet that could not register its address meanwhile.
 */
const GLOBAL_KINDS: readonly LiveEventKind[] = ['deuroFrankencoin', 'swapAssets', 'evmHead', 'chain'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `accountId` is `EVERY_ACCOUNT` for a change that concerns all of them. */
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

const ASSET_KEY = '(?:test:)?[A-Za-z0-9][A-Za-z0-9.]{0,15}';
const ASSET_CHANGE = new RegExp(`^asset:(price|history):(${ASSET_KEY})$`);
const ASSET_KEYS = new RegExp(`^${ASSET_KEY}(?:,${ASSET_KEY})*$`);

/** Reads one payload of the channel about an asset; anything but `asset:<change>:<asset key>` is ignored. */
export function parseAssetNotification(
  payload: string | undefined,
): { change: LiveAssetChange; asset: string } | undefined {
  const match = ASSET_CHANGE.exec(payload ?? '');
  return match ? { change: match[1] as LiveAssetChange, asset: match[2] } : undefined;
}

/** Reads the keys of `asset:synced:<asset key>[,<asset key>]`; anything else is ignored. */
export function parseSyncedAssets(payload: string | undefined): string[] | undefined {
  const keys = payload?.startsWith(ASSETS_SYNCED) ? payload.slice(ASSETS_SYNCED.length) : '';
  return ASSET_KEYS.test(keys) ? keys.split(',') : undefined;
}

/**
 * Reads one payload of the channel; anything that is not `<uuid or *>:<kind>[,<kind>]` of known kinds is ignored, and so
 * is the whole payload of `*` when it names a kind outside `GLOBAL_KINDS`.
 */
export function parseLiveNotification(payload: string | undefined): LiveNotification | undefined {
  const [accountId, list, ...extra] = (payload ?? '').split(':');
  if (extra.length > 0 || !(accountId === EVERY_ACCOUNT || UUID.test(accountId)) || !list) {
    return undefined;
  }
  const kinds = list.split(',');
  if (!kinds.every(isKind)) {
    return undefined;
  }
  if (accountId === EVERY_ACCOUNT && !kinds.every((kind) => GLOBAL_KINDS.includes(kind))) {
    return undefined;
  }
  return { accountId, kinds: [...new Set(kinds)] };
}
