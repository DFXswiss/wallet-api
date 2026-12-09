import { REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS, REQUESTED_ADDRESSES_WINDOW_DAYS } from '../../bitcoin/bitcoin-limits';
import { bitcoinNetwork } from '../../bitcoin/bitcoin-network';
import { refusedForHistory, requestLapsed } from '../../bitcoin/chain/address-request';
import { MAX_INDEX_LAG_BLOCKS, MAX_TIP_AGE_MS } from '../../bitcoin/chain/chain-account';
import { CHAIN_SOURCE } from '../../portfolio/portfolio-model';
import { PRICE_ASSET } from '../../prices/price-periods';
import type { Queryable } from '../database';
import type { HoldingInput, LedgerEntry } from './portfolio-series';

/** The main network: its coins have a market value; every other one is valued with its price and flagged. */
const MAINNET_BLOCKCHAIN = 'Bitcoin';

/** Decimal places of a satoshi. */
export const BITCOIN_DECIMALS = 8;

/** The asset key of the registry for BTC on a Bitcoin blockchain, for example `Bitcoin:BTC`. */
export const bitcoinAssetId = (blockchain: string) => `${blockchain}:BTC`;

/**
 * What the portfolio needs of `btc_chain_tip`: whether the chain data of the blockchain is current, and when the sync
 * service last confirmed the tip (Unix milliseconds).
 */
export type TipState = { height: number; hash: string; current: boolean; syncedAt: number };

/**
 * The tips of every blockchain; a tip is current while the sync service confirmed it within the last minute and the
 * index is at most 2 blocks behind its node: the rule of `account` and `balance-history` (`syncState`).
 */
export async function readTips(db: Queryable, now: number): Promise<Map<string, TipState>> {
  const rows = await db.query<TipRow>(
    `SELECT "blockchain", "height", "hash", "node_height", "synced_at" FROM "btc_chain_tip" ORDER BY "blockchain"`,
  );
  const tips = new Map<string, TipState>();
  for (const row of rows) {
    const syncedAt = new Date(row.synced_at).getTime();
    const fresh = now - syncedAt <= MAX_TIP_AGE_MS;
    const indexCurrent = row.node_height !== null && row.node_height - row.height <= MAX_INDEX_LAG_BLOCKS;
    tips.set(row.blockchain, { height: row.height, hash: row.hash, current: fresh && indexCurrent, syncedAt });
  }
  return tips;
}

type TipRow = { blockchain: string; height: number; hash: string; node_height: number | null; synced_at: Date };

/**
 * SQL: the request `r` (an alias of `btc_address_request`) has not lapsed (`requestLapsed`: the request of a fixed
 * address of a wallet of the account, README "Wallets", never does); the arguments name the parameters of the two
 * windows.
 */
const currentRequest = (windowDays: string, activeWindowDays: string) =>
  `NOT ${requestLapsed('r', windowDays, activeWindowDays)}`;

/**
 * The on-chain holdings of an account (source `chain`): per Bitcoin blockchain on which it registered a descriptor or
 * asked for an address, one holding of BTC over the addresses of its descriptors (without those another account owns,
 * as `account` and `balance-history` do) and the addresses it asked for whose request has not lapsed (`requestLapsed`:
 * a fixed address a wallet of the account holds never lapses), each address once. A transaction between two of these
 * addresses counts once, with its fee.
 *
 * Only the blockchains the sync service of the environment syncs (`syncedBlockchains`, from
 * `SYNC_BITCOIN_BLOCKCHAINS`) are read: the balance of a wallet on another blockchain is never known there, so it is not part of the portfolio, as a
 * blockchain wallet-api does not know.
 *
 * The holding is not known (`data` null) while a descriptor has not been scanned to its gap limit, an address is not
 * synced, or a requested address was not synced since the account first asked for it: the rule by which `account`
 * answers an address as syncing. A requested address the sync service refused for its long history
 * (`HISTORY_TOO_LONG`) is never synced while its request lives: its holding is not known either, and `refused` says
 * that no re-sync of it is under way.
 */
export async function bitcoinHoldings(
  db: Queryable,
  walletAccountId: string,
  tips: ReadonlyMap<string, TipState>,
  syncedBlockchains: ReadonlySet<string>,
): Promise<HoldingInput[]> {
  const windows = [REQUESTED_ADDRESSES_WINDOW_DAYS, REQUESTED_ACTIVE_ADDRESSES_WINDOW_DAYS];
  const blockchains = await db.query<{ blockchain: string }>(
    `SELECT DISTINCT b."blockchain" FROM (
       SELECT d."blockchain" FROM "btc_wallet_descriptor" d WHERE d."wallet_account_id" = $1
       UNION
       SELECT r."blockchain" FROM "btc_address_request" r
       WHERE r."wallet_account_id" = $1 AND ${currentRequest('$2', '$3')}
     ) b ORDER BY b."blockchain"`,
    [walletAccountId, ...windows],
  );
  const holdings: HoldingInput[] = [];
  for (const { blockchain } of blockchains) {
    if (!bitcoinNetwork(blockchain) || !syncedBlockchains.has(blockchain)) {
      continue;
    }
    holdings.push(await bitcoinHolding(db, walletAccountId, blockchain, tips.get(blockchain), windows));
  }
  return holdings;
}

async function bitcoinHolding(
  db: Queryable,
  walletAccountId: string,
  blockchain: string,
  tip: TipState | undefined,
  windows: number[],
): Promise<HoldingInput> {
  const holding = {
    assetId: bitcoinAssetId(blockchain),
    source: CHAIN_SOURCE,
    decimals: BITCOIN_DECIMALS,
    testValue: blockchain !== MAINNET_BLOCKCHAIN,
    priceAsset: PRICE_ASSET,
  };
  const [descriptors] = await db.query<{ unscanned: string }>(
    `SELECT count(*) FILTER (WHERE "scanned_at" IS NULL) AS "unscanned" FROM "btc_wallet_descriptor"
     WHERE "blockchain" = $1 AND "wallet_account_id" = $2`,
    [blockchain, walletAccountId],
  );
  const addresses = await db.query<{
    address: string;
    status: string | null;
    refused: boolean | null;
    confirmed_balance: string | null;
    unconfirmed_balance: string | null;
    visible: boolean;
  }>(
    `WITH "own" AS (
       SELECT w."address" FROM "btc_watched_address" w
       JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
       WHERE d."blockchain" = $1 AND d."wallet_account_id" = $2
         AND NOT EXISTS (SELECT 1 FROM "btc_address_owner" o
                         WHERE o."blockchain" = w."blockchain" AND o."address" = w."address"
                           AND o."wallet_account_id" <> $2)
     ), "requested" AS (
       SELECT r."address", r."first_requested_at" FROM "btc_address_request" r
       WHERE r."blockchain" = $1 AND r."wallet_account_id" = $2 AND ${currentRequest('$3', '$4')}
     )
     SELECT a."address", w."status", ${refusedForHistory('w')} AS "refused", w."confirmed_balance",
       w."unconfirmed_balance",
       (EXISTS (SELECT 1 FROM "own" o WHERE o."address" = a."address")
        OR COALESCE(w."synced_at" >= q."first_requested_at", false)) AS "visible"
     FROM (SELECT "address" FROM "own" UNION SELECT "address" FROM "requested") a
     LEFT JOIN "btc_watched_address" w ON w."blockchain" = $1 AND w."address" = a."address"
     LEFT JOIN "requested" q ON q."address" = a."address"
     ORDER BY a."address"`,
    [blockchain, walletAccountId, ...windows],
  );
  const unsynced = addresses.some((row) => !row.visible || row.status !== 'synced');
  if (Number(descriptors.unscanned) > 0 || unsynced) {
    return { ...holding, data: null, refused: addresses.some((row) => row.refused === true) };
  }
  const nets = await db.query<{ net: string; time: string | null }>(
    `SELECT sum("received" - "sent")::text AS "net", min(extract(epoch FROM "block_time"))::bigint AS "time"
     FROM "btc_address_transaction"
     WHERE "blockchain" = $1 AND "address" = ANY($2::text[]) AND "block_height" IS NOT NULL
     GROUP BY "txid"`,
    [blockchain, addresses.map((row) => row.address)],
  );
  const ledger: LedgerEntry[] = nets
    .filter((row) => row.time !== null)
    .map((row) => ({ time: Number(row.time), amount: BigInt(row.net) }));
  const balance = addresses.reduce(
    (sum, row) => sum + BigInt(row.confirmed_balance as string) + BigInt(row.unconfirmed_balance as string),
    0n,
  );
  return {
    ...holding,
    data: {
      balance,
      ledger,
      complete: tip?.current === true && ledger.length === nets.length,
      // Behind with the chain: the data is current as of the tip's last confirmation, not as of this computation.
      ...(tip && !tip.current ? { currentAt: tip.syncedAt } : {}),
    },
  };
}
