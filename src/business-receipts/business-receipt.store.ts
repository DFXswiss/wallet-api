import { Inject, Injectable, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { MULTISIG_DESCRIPTOR_PREFIX, notOwnedByOther } from '../bitcoin/chain/chain.store';
import { fixedOfWallet } from '../bitcoin/receipt/bitcoin-receipt.store';
import { WalletFeatures } from '../config/wallet-features';
import { readSnapshot } from '../database/read-snapshot';
import type { HistoryDetail, HistoryEntry, HistoryEntryDetail } from '../dfx-history/history-entry';
import { historyEntries } from '../dfx-history/history-source';
import { PRICE_ASSET, PriceCurrency } from '../prices/price-periods';
import {
  NearestPoint,
  PRICE_TOLERANCE_SECONDS,
  ReceiptPriceStore,
  StoredPrice,
  selectStoredPrice,
} from '../receipts/receipt-price.store';
import { FIAT_CURRENCIES, FiatCurrency, fiatPriceAsset } from '../fiat/fiat-model';
import { isBusinessKind, needsStoredPrice, storedFiatCodes, valuationTime } from './business-receipt';
import type { ExportEntry } from './cointracking-export';

/** The widest tolerance of a stored price: rows farther away than this are never read. */
const MAX_TOLERANCE_SECONDS = Math.max(...Object.values(PRICE_TOLERANCE_SECONDS));

/**
 * SQL: the history entries `e` (`entries`, {@link historyEntries}) with their valuation time `v."at"`: when completed,
 * else their time.
 */
const completedAt = (entries: string) => `${entries} e
  CROSS JOIN LATERAL (
    SELECT COALESCE((e."detail" -> 'times' ->> 'completed')::timestamptz, e."time") AS "at") v`;

/**
 * SQL: per source the stored price of the asset `$2` in EUR nearest to `v."at"`: current prices (`price_tick`) within
 * `$4` seconds, series points (`price_point`) within `$3` seconds; `selectStoredPrice` chooses among them.
 */
const NEAREST_EUR_POINTS = `(
  SELECT DISTINCT ON ("source") "source", "time", "price", abs(extract(epoch FROM ("time" - v."at"))) AS "distance"
  FROM (
    SELECT 'tick' AS "source", "time", "price" FROM "price_tick"
    WHERE "asset" = $2 AND "currency" = 'eur'
      AND "time" BETWEEN v."at" - make_interval(secs => $4) AND v."at" + make_interval(secs => $4)
    UNION ALL
    SELECT "resolution" AS "source", "time", "price" FROM "price_point"
    WHERE "asset" = $2 AND "currency" = 'eur'
      AND "time" BETWEEN v."at" - make_interval(secs => $3) AND v."at" + make_interval(secs => $3)
  ) AS "stored"
  ORDER BY "source", abs(extract(epoch FROM ("time" - v."at"))), "time")`;

/** One nearest point of an entry as the queries answer it; `source` is null for an entry without any. */
type PointRow = {
  id: string;
  source: string | null;
  price_time: Date | null;
  price: number | string | null;
  distance: number | string | null;
};

function addPoint(points: NearestPoint[], row: PointRow): void {
  if (row.source !== null) {
    points.push({
      source: row.source,
      time: new Date(row.price_time as Date),
      price: Number(row.price),
      distance: Number(row.distance),
    });
  }
}

export type BusinessReceiptRows = {
  entry: HistoryEntryDetail;
  /** A business transaction that needs it: the stored BTC price at its valuation time, or null. */
  storedPrice: StoredPrice | null;
  /**
   * A business transaction with amounts in another fiat currency than the receipt's (`storedFiatCodes`): the stored
   * value of one unit of each in the receipt's currency at its valuation time, where one is stored.
   */
  storedFiatPrices?: Partial<Record<FiatCurrency, StoredPrice>>;
  /**
   * A chain transaction of the wallet: the wallet of the account whose descriptor holds an address of it (null: the
   * passkey wallet, else the id of the imported seed), else the wallet of `account_wallet` that holds a fixed address
   * of it (its id), as the chain receipt takes it; null when none does.
   */
  importId: string | null;
};

/**
 * The reads of the business receipts and the CoinTracking export: the merged history the sync service stored
 * (`wallet_history_entry`), the stored BTC prices (`price_tick` first, then `price_point`), the stored rates of EUR and
 * CHF that `dfx.fiat-rates` derives from them (`price_point` of the assets `eur` and `chf`), and for a chain
 * transaction the descriptor or the wallet of `account_wallet` that holds it. Only reads, on one read-only snapshot
 * each; nothing else is reached.
 */
@Injectable()
export class BusinessReceiptStore {
  constructor(
    @Inject(DataSource) private readonly dataSource: DataSource,
    // Provided by the module (WalletConfigModule); a store built without it answers the history without the swaps.
    @Optional() private readonly features?: WalletFeatures,
  ) {}

  /** The entries of the history by the switch `dfxSwap` of this service; `$1` of every query is the account. */
  private get history(): string {
    return historyEntries(this.features?.isEnabled('dfxSwap') === true);
  }

  /** The entry `id` of the account with what its receipt needs, or null when the account has no such entry. */
  read(walletAccountId: string, id: string, currency: PriceCurrency): Promise<BusinessReceiptRows | null> {
    return readSnapshot(this.dataSource, async (db) => {
      const [row] = await db.query(
        `SELECT "entry", "detail" FROM ${this.history} "history" WHERE "wallet_account_id" = $1 AND "id" = $2`,
        [walletAccountId, id],
      );
      if (!row) {
        return null;
      }
      const entry: HistoryEntryDetail = {
        ...(row.entry as HistoryEntry),
        ...(row.detail as HistoryDetail),
      };
      let storedPrice: StoredPrice | null = null;
      const prices = new ReceiptPriceStore(db);
      if (needsStoredPrice(entry)) {
        storedPrice = await prices.priceAt(currency, valuationTime(entry));
      }
      const storedFiatPrices: Partial<Record<FiatCurrency, StoredPrice>> = {};
      for (const code of storedFiatCodes(entry, currency)) {
        const price = await prices.priceAt(currency, valuationTime(entry), fiatPriceAsset(code));
        if (price) {
          storedFiatPrices[code] = price;
        }
      }
      let importId: string | null = null;
      const tx = entry.chainTxIds[0];
      if (!isBusinessKind(entry.kind) && tx) {
        // As the chain receipt takes a wallet: a DFX Ultra descriptor (`wsh(`) is no descriptor of the passkey wallet or
        // of an imported seed, and an address another account owns is no address of this account.
        const [wallet] = await db.query(
          `SELECT d."encrypted_secret_id" FROM "btc_address_transaction" x
           JOIN "btc_watched_address" w ON w."blockchain" = x."blockchain" AND w."address" = x."address"
           JOIN "btc_wallet_descriptor" d ON d."id" = w."descriptor_id"
           WHERE x."blockchain" = $1 AND d."wallet_account_id" = $2 AND x."txid" = $3
             AND d."descriptor" NOT LIKE '${MULTISIG_DESCRIPTOR_PREFIX}' AND ${notOwnedByOther('w')}
           ORDER BY d."encrypted_secret_id" NULLS FIRST LIMIT 1`,
          [tx.networkId, walletAccountId, tx.txId.toLowerCase()],
        );
        if (wallet) {
          importId = wallet.encrypted_secret_id;
        } else {
          // Else the wallet of section "Wallets" that holds a fixed address of it (`fixedOfWallet`, as the chain receipt
          // takes it): its own receipt, never the passkey wallet's.
          const [held] = await db.query(
            `SELECT a."id" FROM "btc_address_transaction" x
             JOIN "btc_watched_address" w ON w."blockchain" = x."blockchain" AND w."address" = x."address"
             JOIN "account_wallet_address" f ON f."blockchain" = x."blockchain" AND f."address" = x."address"
             JOIN "account_wallet" a ON a."id" = f."wallet_id"
             WHERE x."blockchain" = $1 AND f."wallet_account_id" = $2 AND x."txid" = $3
               AND ${notOwnedByOther('w')} AND ${fixedOfWallet('w', 'a."id"')}
             ORDER BY a."created_at", a."id" LIMIT 1`,
            [tx.networkId, walletAccountId, tx.txId.toLowerCase()],
          );
          importId = held?.id ?? null;
        }
      }
      return { entry, storedPrice, storedFiatPrices, importId };
    });
  }

  /**
   * The completed entries of the account, newest first, each with the stored BTC price in EUR at its valuation time
   * (the nearest stored current price within its tolerance and the nearest point of each series within the widest
   * tolerance, chosen as for a receipt), and for an entry with amounts in CHF the stored value of one CHF in EUR at the
   * same time, where one is stored.
   */
  completed(walletAccountId: string): Promise<ExportEntry[]> {
    return readSnapshot(this.dataSource, async (db) => {
      const params = [walletAccountId, PRICE_ASSET, MAX_TOLERANCE_SECONDS, PRICE_TOLERANCE_SECONDS.tick];
      const rows: (PointRow & { entry: HistoryEntry; detail: HistoryDetail })[] = await db.query(
        `SELECT e."id", e."entry", e."detail", p."source", p."time" AS "price_time", p."price", p."distance"
         FROM ${completedAt(this.history)} LEFT JOIN LATERAL ${NEAREST_EUR_POINTS} p ON true
         WHERE e."wallet_account_id" = $1 AND e."state" = 'completed'
         ORDER BY e."time" DESC, e."id" DESC, p."source"`,
        params,
      );
      const entries = new Map<string, { entry: HistoryEntryDetail; points: NearestPoint[] }>();
      for (const row of rows) {
        let item = entries.get(row.id);
        if (!item) {
          item = { entry: { ...row.entry, ...row.detail }, points: [] };
          entries.set(row.id, item);
        }
        addPoint(item.points, row);
      }
      // An amount in another fiat currency than EUR (CHF) is valued with its stored rate in EUR at the same time: one
      // read per such currency for every entry at once, and none while no entry has an amount in it.
      const fiatEurPrices = new Map<string, Partial<Record<FiatCurrency, StoredPrice>>>();
      for (const code of FIAT_CURRENCIES.filter((each) => each !== 'EUR')) {
        const needing = [...entries.entries()].filter(([, { entry }]) => storedFiatCodes(entry, 'eur').includes(code));
        if (needing.length === 0) {
          continue;
        }
        const rateRows: PointRow[] = await db.query(
          `SELECT e."id", p."source", p."time" AS "price_time", p."price", p."distance"
           FROM ${completedAt(this.history)} JOIN LATERAL ${NEAREST_EUR_POINTS} p ON true
           WHERE e."wallet_account_id" = $1 AND e."state" = 'completed' AND e."id" = ANY($5::text[])`,
          [
            walletAccountId,
            fiatPriceAsset(code),
            MAX_TOLERANCE_SECONDS,
            PRICE_TOLERANCE_SECONDS.tick,
            needing.map(([id]) => id),
          ],
        );
        const points = new Map<string, NearestPoint[]>();
        for (const row of rateRows) {
          const list = points.get(row.id) ?? [];
          addPoint(list, row);
          points.set(row.id, list);
        }
        for (const [id] of needing) {
          const price = selectStoredPrice(points.get(id) ?? []);
          if (price) {
            fiatEurPrices.set(id, { ...fiatEurPrices.get(id), [code]: price });
          }
        }
      }
      return [...entries.entries()].map(([id, { entry, points }]) => ({
        entry,
        eurPrice: selectStoredPrice(points),
        fiatEurPrices: fiatEurPrices.get(id) ?? {},
      }));
    });
  }
}
