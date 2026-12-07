import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { walletError } from '../../common/wallet-error';
import { parseCurrency } from '../../prices/price-history';
import type { ReceiptLanguage } from '../../receipts/receipt-document';
import { renderReceiptPdf } from '../../receipts/receipt-pdf';
import { parseReceiptLanguage } from '../../receipts/receipt-request';
import { chainNetwork } from '../chain/chain-networks';
import { BitcoinReceiptStore } from './bitcoin-receipt.store';
import { buildChainReceipt } from './chain-receipt';

/** The only network whose coins have a market value (as in `balance-history`). */
const MAINNET_BLOCKCHAIN = 'Bitcoin';

/** A transaction id: 64 hex digits (either case; answered and stored in lower case). */
const TXID = /^[0-9a-fA-F]{64}$/;

export type ChainReceiptFile = { fileName: string; language: ReceiptLanguage; pdf: Uint8Array };

/** The query of the receipt route; nothing else of the request is read. */
export type ChainReceiptQuery = { txid: unknown; currency: unknown; language: unknown };

/**
 * `GET /v1/wallet/bitcoin/:blockchain/transactions/:txid/receipt`: the PDF receipt of a transaction of the wallet
 * account, rendered in this process from the rows of the database of wallet-api (the transaction, the wallet's part in
 * it, the tip, and the stored prices, read on one snapshot). Nothing else is reached, and nothing is written.
 */
@Injectable()
export class BitcoinReceiptService {
  constructor(
    private readonly config: ConfigService,
    private readonly store: BitcoinReceiptStore,
  ) {}

  /**
   * Checks in this order: blockchain (404 `EsploraNotConfigured`), txid (400 `TxidInvalid`), currency (400
   * `CurrencyInvalid`), language (400 `LanguageInvalid`); then the database: a transaction of none of the account's
   * addresses, or none at all, is 404 `TransactionNotFound` (the two are not told apart), a dropped one 409
   * `TransactionDropped`, and on `Bitcoin` 503 `PricesNotSynced` for a confirmed transaction with a known block time
   * while no price of the currency is stored (a pending one needs no price).
   */
  async receipt(
    walletAccountId: string,
    blockchain: string,
    query: ChainReceiptQuery,
    now: number = Date.now(),
  ): Promise<ChainReceiptFile> {
    const network = chainNetwork(this.config.get<string>('ENVIRONMENT'), blockchain);
    if (typeof query.txid !== 'string' || !TXID.test(query.txid)) {
      throw walletError(400, 'TxidInvalid');
    }
    const txid = query.txid.toLowerCase();
    const currency = parseCurrency(query.currency);
    const language = parseReceiptLanguage(query.language);
    const testNetwork = network.blockchain !== MAINNET_BLOCKCHAIN;

    const rows = await this.store.read(blockchain, walletAccountId, txid, testNetwork ? null : currency);
    if (!rows) {
      throw walletError(404, 'TransactionNotFound');
    }
    if (rows.transaction.status === 'dropped') {
      throw walletError(409, 'TransactionDropped');
    }
    if (rows.prices && !rows.prices.stored) {
      throw walletError(503, 'PricesNotSynced');
    }
    const document = buildChainReceipt({
      blockchain,
      params: network.params,
      testNetwork,
      walletAccountId,
      txid,
      transaction: rows.transaction,
      addresses: rows.addresses,
      tipHeight: rows.tipHeight,
      currency,
      price: rows.prices ? rows.prices.price : null,
      issuedAt: new Date(now),
    });
    const { pdf } = await renderReceiptPdf(document, language);
    return { fileName: `transaction-receipt-${blockchain}-${txid.slice(0, 16)}-${language}.pdf`, language, pdf };
  }
}
