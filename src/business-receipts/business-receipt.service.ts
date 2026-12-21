import { Injectable, Optional } from '@nestjs/common';
import { BITCOIN_ROUTE_FAMILY } from '../bitcoin/bitcoin-family.guard';
import { BitcoinReceiptService } from '../bitcoin/receipt/bitcoin-receipt.service';
import { walletError } from '../common/wallet-error';
import { HistoryIds } from '../dfx-history/history-ids';
import { WalletFamilies } from '../config/wallet-families';
import { WalletNetworks } from '../config/wallet-networks';
import { WalletFeatures } from '../config/wallet-features';
import { parseCurrency } from '../prices/price-history';
import type { ReceiptLanguage } from '../receipts/receipt-document';
import { renderReceiptPdf } from '../receipts/receipt-pdf';
import { parseReceiptLanguage } from '../receipts/receipt-request';
import { buildBusinessReceipt, isBusinessKind } from './business-receipt';
import { BusinessReceiptStore } from './business-receipt.store';
import { cointrackingCsv, cointrackingRows, parseScope } from './cointracking-export';

/** The id of a history entry, as `GET /v1/wallet/history/:id` takes it. */
const ENTRY_ID = /^[a-z]-[A-Za-z0-9_-]{1,200}$/;

export type BusinessReceiptFile = {
  fileName: string;
  language: ReceiptLanguage;
  pdf: Uint8Array;
};
export type CoinTrackingFile = { fileName: string; csv: string };

/** The query of the receipt route; nothing else of the request is read. */
export type BusinessReceiptQuery = { currency: unknown; language: unknown };

/**
 * `GET /v1/wallet/history/:id/receipt` and `GET /v1/wallet/history/export/cointracking` (feature `businessReceipts`):
 * documents of the merged history (feature `dfxHistory`), rendered in this process from the rows of the database of
 * wallet-api. Nothing else is reached, and nothing is written.
 */
@Injectable()
export class BusinessReceiptService {
  constructor(
    private readonly store: BusinessReceiptStore,
    private readonly chainReceipts: BitcoinReceiptService,
    private readonly features: WalletFeatures,
    private readonly families: WalletFamilies,
    // Provided by the module (HistoryIdModule); a service built without it takes the ids of the sync service.
    @Optional() private readonly historyIds?: HistoryIds,
    // Provided by WalletConfigModule; a service built without it answers every entry.
    @Optional() private readonly networks?: WalletNetworks,
  ) {}

  /**
   * Checks in this order: currency (400 `CurrencyInvalid`), language (400 `LanguageInvalid`); then the database: an
   * entry the account does not have is 404 `HistoryEntryNotFound` (also an id of another account's entry or a malformed
   * one). A business transaction of DFX gets its business receipt; a chain transaction of the wallet (`send`,
   * `receive`, `self`) the chain receipt of that transaction, with its answers (README.md, "GET
   * transactions/:txid/receipt"), under the same switches as that route: 403 `WalletFeatureDisabled` while
   * `chainReceipts` is off, 403 `WalletFamilyDisabled` while the bitcoin family is off, 403 `WalletNetworkDisabled`
   * while the switch of its network is off.
   */
  async receipt(
    walletAccountId: string,
    id: string,
    query: BusinessReceiptQuery,
    now: number = Date.now(),
  ): Promise<BusinessReceiptFile> {
    const currency = parseCurrency(query.currency);
    const language = parseReceiptLanguage(query.language);
    // While `opaqueHistoryIds` is on, only an opaque id of the account names an entry (README.md, "History ids").
    const opaque = this.historyIds?.enabled ? this.historyIds : undefined;
    const entryId = opaque ? await opaque.entryId(walletAccountId, id) : ENTRY_ID.test(id) ? id : undefined;
    const rows = entryId === undefined ? null : await this.store.read(walletAccountId, entryId, currency);
    const tx = rows?.entry.chainTxIds[0];
    if (!rows || (!isBusinessKind(rows.entry.kind) && !tx)) {
      throw walletError(404, 'HistoryEntryNotFound');
    }
    const { entry } = rows;
    if (tx && !isBusinessKind(entry.kind)) {
      this.families.assertEnabled(BITCOIN_ROUTE_FAMILY);
    }
    // An entry whose chain transactions are all on networks that are not effective is not answered (as in the history).
    if (!this.answered(entry.chainTxIds)) {
      throw walletError(403, 'WalletNetworkDisabled');
    }
    if (tx && !isBusinessKind(entry.kind)) {
      this.features.assertEnabled('chainReceipts');
      const file = await this.chainReceipts.receipt(
        walletAccountId,
        tx.networkId,
        {
          txid: tx.txId,
          currency,
          language,
          importId: rows.importId ?? undefined,
        },
        now,
      );
      // The chain receipt's own file name holds the start of the txid; the opaque id does not reveal it.
      return opaque ? { ...file, fileName: `receipt-${id}-${file.language}.pdf` } : file;
    }
    const document = buildBusinessReceipt({
      walletAccountId,
      entry,
      currency,
      storedPrice: rows.storedPrice,
      storedFiatPrices: rows.storedFiatPrices,
      issuedAt: new Date(now),
    });
    const { pdf } = await renderReceiptPdf(document, language);
    return {
      // The id the request named: while `opaqueHistoryIds` is on, the opaque one.
      fileName: `receipt-${(opaque ? id : entry.id).slice(0, 66)}-${language}.pdf`,
      language,
      pdf,
    };
  }

  /** False only for chain transactions that are all on networks of the wallet that are not effective. */
  private answered(chainTxIds: readonly { networkId: string }[]): boolean {
    const networks = this.networks;
    return !networks || chainTxIds.length === 0 || chainTxIds.some((tx) => networks.answers(tx.networkId));
  }

  /** The CoinTracking CSV of the account's completed entries; 400 `ScopeInvalid` for an unknown scope. */
  async cointracking(walletAccountId: string, rawScope: unknown, now: number = Date.now()): Promise<CoinTrackingFile> {
    const scope = parseScope(rawScope);
    // Only the entries the history answers (`DfxHistoryService`): none of a network that is not effective.
    const entries = (await this.store.completed(walletAccountId)).filter((row) => this.answered(row.entry.chainTxIds));
    const day = new Date(now).toISOString().slice(0, 10);
    return {
      fileName: `cointracking-dfx-wallet-${scope}-${day}.csv`,
      csv: cointrackingCsv(cointrackingRows(entries, scope)),
    };
  }
}
