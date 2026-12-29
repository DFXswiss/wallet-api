import { requestLapsed } from './address-request';

/**
 * The parameters of the account's address set: SQL expressions (usually parameters such as `$2`) of the wallet account,
 * optionally of one blockchain, and of the two windows of a request (`REQUESTED_ADDRESSES_WINDOW_DAYS`,
 * `REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS`).
 */
export type AccountAddressParams = {
  account: string;
  blockchain?: string;
  windowDays: string;
  activeWindowDays: string;
};

const onBlockchain = (alias: string, blockchain: string | undefined) =>
  blockchain === undefined ? '' : ` AND ${alias}."blockchain" = ${blockchain}`;

/**
 * SQL: the addresses of the account's own registered descriptors (`blockchain`, `address`), derived by the sync service,
 * without those another account owns (`btc_address_owner`): an owner submitted a transaction validly signed by the
 * address key, a descriptor proves nothing. An ownership from the binding of a device account hides nothing: the account
 * still sees the address (`notOwnedByOther`). The rule of `account`, `balance-history`, and the portfolio.
 */
export const ownDescriptorAddressesSql = ({ account, blockchain }: AccountAddressParams): string =>
  `SELECT acc_watched."blockchain", acc_watched."address" FROM "btc_watched_address" acc_watched
   JOIN "btc_wallet_descriptor" acc_descriptor ON acc_descriptor."id" = acc_watched."descriptor_id"
   WHERE acc_descriptor."wallet_account_id" = ${account}${onBlockchain('acc_descriptor', blockchain)}
     AND NOT EXISTS (SELECT 1 FROM "btc_address_owner" acc_owner
                     WHERE acc_owner."blockchain" = acc_watched."blockchain"
                       AND acc_owner."address" = acc_watched."address"
                       AND acc_owner."wallet_account_id" <> ${account} AND acc_owner."account_wallet_id" IS NULL)`;

/**
 * SQL: the addresses the account asked for whose request has not lapsed (`blockchain`, `address`,
 * `first_requested_at`): the requested and watched addresses of a wallet without a descriptor, among them the fixed
 * addresses of the wallets of README "Wallets". A request counts whether or not another account or a descriptor has the
 * address watched; a lapsed request ({@link requestLapsed}: expired, and no wallet of the account holds the address)
 * no longer counts.
 */
export const currentRequestedAddressesSql = ({
  account,
  blockchain,
  windowDays,
  activeWindowDays,
}: AccountAddressParams): string =>
  `SELECT r."blockchain", r."address", r."first_requested_at" FROM "btc_address_request" r
   WHERE r."wallet_account_id" = ${account}${onBlockchain('r', blockchain)}
     AND NOT ${requestLapsed('r', windowDays, activeWindowDays)}`;

/**
 * SQL: the requested address row `request` (a row of {@link currentRequestedAddressesSql}) is visible to the account:
 * the sync service synced the address (`watched`, an alias of `btc_watched_address`) after the account first asked for
 * it. Until then `account` and `balance-history` answer it `pending` and the portfolio does not know its holding, so
 * nothing tells whether another account had it watched before.
 */
export const requestVisibleSql = (watched: string, request: string): string =>
  `COALESCE(${watched}."synced_at" >= ${request}."first_requested_at", false)`;

/**
 * SQL: every address of the account whose chain data the wallet shows (`blockchain`, `address`, each once): the
 * addresses of its own descriptors ({@link ownDescriptorAddressesSql}) and the addresses it asked for whose request has
 * not lapsed ({@link currentRequestedAddressesSql}), each once it is visible ({@link requestVisibleSql}). The portfolio
 * values exactly these addresses (it knows a holding only once every one is visible), and the DFX history matches
 * their chain transactions: one definition for a wallet with a descriptor and one without.
 */
export const accountAddressesSql = (params: AccountAddressParams): string =>
  `SELECT own."blockchain", own."address" FROM (${ownDescriptorAddressesSql(params)}) own
   UNION
   SELECT req."blockchain", req."address" FROM (${currentRequestedAddressesSql(params)}) req
   JOIN "btc_watched_address" acc_synced
     ON acc_synced."blockchain" = req."blockchain" AND acc_synced."address" = req."address"
   WHERE ${requestVisibleSql('acc_synced', 'req')}`;
