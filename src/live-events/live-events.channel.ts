import type { Hex } from '../evm/evm-hex';

/**
 * The database channel of the live account events (README.md, "Live events"). The triggers of the migration
 * `1799210000000-LiveAccountEvents` send `NOTIFY wallet_account_changed, '<account id>:<kind>[,<kind>]'` in the same
 * transaction that changes a row the wallet shows, and wallet-api's one `LISTEN` connection hands them to the open
 * streams of that account. The payload holds the internal account id and the kinds only: no amount, txid, or other id. A
 * change that belongs to no account names `*` instead of one and goes to every open stream. One of an EVM address names
 * the address (`1799579400000-DeuroFrankencoinShares`): wallet-api looks up its accounts after the commit, so none that
 * registers it at the same time is missed. A stream gets the kinds alone.
 */
export const LIVE_EVENTS_CHANNEL = 'wallet_account_changed';

/** In place of the account id: the change concerns every account. */
export const EVERY_ACCOUNT = '*';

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
 *   EVM address changed (the migrations `1799561200000-DeuroFrankencoinAccount` and
 *   `1799579400000-DeuroFrankencoinShares`), or that address was registered. Its notifications name no other kind, because a process that does not know a kind ignores the whole payload;
 * - `swapAssets`: the assets of the swap through DFX (feature `dfxSwap`), for every account: the list the sync service
 *   stores changed, or it is fresh again after it was too old to be offered (the triggers of the migration
 *   `1799512000000-DfxSwap`). Its notifications name no other kind either;
 * - `evmHead`: an EVM network has another newest block or other fees, for every account: the confirmations of its
 *   movements and its fees, and nothing of any other family (the migration `1799557300000-EvmLiveHeads`);
 * - `contacts`: a contact of the account's contact book, or an address of one, was added, changed or deleted (the
 *   triggers of the migration `1799561300000-ContactLiveEvents`). Its notifications name no other kind either;
 * - `balanceReload`: for one account, a reload of its balances was asked for or has ended, which its progress tells
 *   (`GET /v1/wallet/balances/reload`, the migration `1799561600000-BalanceReload`). Its notifications name no other
 *   kind either. A changed balance itself is the kind `chain` or `portfolio`.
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
  'balanceReload',
] as const;

export type LiveEventKind = (typeof LIVE_EVENT_KINDS)[number];

/**
 * The kinds a change that belongs to no account may name: only what is the same for every account. For `chain` that is
 * whether the Waystone node can be used; it also reaches a wallet that could not register its address meanwhile.
 */
const GLOBAL_KINDS: readonly LiveEventKind[] = ['deuroFrankencoin', 'swapAssets', 'evmHead', 'chain'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The kinds a change of an EVM address may name. */
const ADDRESS_KINDS: readonly LiveEventKind[] = ['deuroFrankencoin'];
const ADDRESS = /^0x[0-9a-f]{40}$/;

/** `accountId` is `EVERY_ACCOUNT` for a change that concerns all of them; `address` stands for the accounts that have it. */
export type LiveNotification = { accountId: string; kinds: LiveEventKind[] } | { address: Hex; kinds: LiveEventKind[] };

function isKind(value: string): value is LiveEventKind {
  return (LIVE_EVENT_KINDS as readonly string[]).includes(value);
}

/** The kinds a notification of this account, of every account (`*`) or of this address may name; undefined: it is none. */
function kindsOf(subject: string): readonly LiveEventKind[] | undefined {
  if (subject === EVERY_ACCOUNT) {
    return GLOBAL_KINDS;
  }
  if (ADDRESS.test(subject)) {
    return ADDRESS_KINDS;
  }
  return UUID.test(subject) ? LIVE_EVENT_KINDS : undefined;
}

/**
 * Reads one payload of the channel; anything that is not `<uuid, * or address>:<kind>[,<kind>]` of known kinds is ignored,
 * and so is the whole payload of `*` when it names a kind outside `GLOBAL_KINDS`, or of an address outside `ADDRESS_KINDS`.
 */
export function parseLiveNotification(payload: string | undefined): LiveNotification | undefined {
  const [subject, list, ...extra] = (payload ?? '').split(':');
  const allowed = kindsOf(subject);
  if (extra.length > 0 || !allowed || !list) {
    return undefined;
  }
  const kinds = list.split(',');
  if (!kinds.every(isKind) || !kinds.every((kind) => allowed.includes(kind))) {
    return undefined;
  }
  const unique = [...new Set(kinds)];
  return ADDRESS.test(subject) ? { address: subject as Hex, kinds: unique } : { accountId: subject, kinds: unique };
}
