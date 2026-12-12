# Receipts

Wallet API renders the PDF receipt of a transaction itself, from the rows of its own database
([architecture-rule.md](architecture-rule.md)): no endpoint fetches a price, a font, or an image for it. The first
kind is the receipt of a chain transaction of the wallet (README, `GET transactions/:txid/receipt`); the second the
receipt of a business transaction of DFX in the merged history, a buy, a sell, a swap, a bank deposit, a referral
reward, or an entry of the fiat balance of the linked DFX account (a deposit to it, a buy from it, sale proceeds
credited to it, a bank payout from it, with its movements) (README, "Business receipts",
`src/business-receipts/business-receipt.ts`). Both use the document model and the renderer below.

## Document model

`ReceiptDocument` (`src/receipts/receipt-document.ts`) knows nothing of Bitcoin or of any other kind of transaction:

| Field        | What it holds                                                                                                 |
| ------------ | ------------------------------------------------------------------------------------------------------------- |
| `title`      | the heading, a key of the text catalog                                                                        |
| `reference`  | the receipt number, printed as it is; the same transaction always gets the same one                           |
| `issuedAt`   | the time of issue (the time of the request); also the creation date of the PDF                                |
| `status`     | a key of the catalog, for example `status.confirmed`                                                          |
| `overview`   | rows under the heading (`ReceiptField`: a label key and a value)                                              |
| `lines`      | the amounts table (`ReceiptLine`: label key, optional verbatim `detail`, `credit`/`debit`/`neutral`, amount)  |
| `total`      | the net change, printed bold, or null                                                                         |
| `valuation`  | `valued` with rates (asset, currency, price, time of the price) and their sources, or `missing` with a reason |
| `references` | sections of rows, for example one per chain transaction with its id                                           |
| `notes`      | remarks, keys of the catalog                                                                                  |

- An amount is an integer in the smallest unit of its asset (`bigint`) with the asset (`id` as the asset registry names
  it, `<network id>:<symbol>`, the symbol, and the decimals). The renderer prints all decimals.
- A value is `text` (printed as it is, `monospace` for ids and addresses), `label` (a key of the catalog), `time`
  (printed in UTC), `integer`, or `amount`.
- The renderer rounds the price of the valuation half up to six significant digits, but never to fewer decimals than
  the cents (a price of 1,000 or more, such as the price of BTC, is rounded to cents; a price of 0.7934 stays 0.7934),
  prints that rate, and computes every fiat value from the amount and exactly the printed rate, in whole numbers,
  rounded half up to cents: each value is the amount times the stated rate. A builder never passes a fiat value and never an estimated rate: without a stored price
  for the time of the transaction it gives `missing` with its reason, and the receipt says so.
- Each line is valued at the rate of its own asset: the main rate or one of the further rates (at most one per asset).
  A line whose asset has no rate is printed without a fiat value; the business receipt then adds a note saying so.
  The chain receipt has one asset and no further rates.
- The price comes from the stored current prices (`price_tick`, every price the sync service fetched, kept for good)
  when one is at most 2 minutes from the time of the transaction, otherwise from the finest stored series that has one
  near that time. A receipt of the same transaction issued later can state another rate (and its time): while the stored
  current prices of the 2 minutes after the transaction are not all in yet (a nearer one can still come), when it falls
  back to a series while the step of the transaction is still current (the current price takes the newest point's place
  until its step is over), after the sync service has filled a hole near it, or once the finer points have rolled off
  (the finer series cover only the recent past; the sync service drops the points of each series that are older than its
  period). The stored current prices exist from their migration on.
- The chain receipt lists the recipients of an outgoing transaction and its network fee only when the wallet funded
  every input (what the wallet's addresses sent equals the outputs plus the fee). Otherwise (a transaction several
  wallets funded together) it lists what each wallet address sent and received, leaves out the recipients and the fee,
  which are not the wallet's alone, and says so in a note; the net change is the wallet's in either case.
- Labels are keys of the text catalog (`src/receipts/receipt-texts.ts`), one catalog per language (`de`, `en`, `fr`,
  `it`; English when none is asked for). English defines the keys and every other catalog must name each of them. A
  new kind adds its keys to all four catalogs. Every text must be drawable with the PDF standard fonts (Windows-1252),
  and every amount label must fit its column; tests check both.
- Nothing of a request goes into a document except the enumerated currency and language.

`renderReceiptPdf(document, language)` (`src/receipts/receipt-pdf.ts`) returns the PDF and the list of what it drew.
The same document gives the same bytes: the creation date is `issuedAt`, the producer is fixed, and the PDF library's
resource names come from its seeded generator. The tests compare the drawings and the SHA-256 of a fixed sample per
language with the files in `test/receipts/samples/`.

## PDF library

`pdf-lib` 1.17.1 (MIT, pinned), with its dependencies `@pdf-lib/standard-fonts`, `@pdf-lib/upng`, `pako`, and `tslib`:
pure computation in the process, no network or file access of its own. The receipts use the standard fonts Helvetica,
Helvetica-Bold, and Courier, which are referenced by name and not embedded, and no image. It is on the allow list of
`test/architecture/no-outbound-clients.spec.ts`; `test/receipts/receipt-pdf.spec.ts` renders every sample with every
connection, name lookup, and program start blocked and with `fetch` and the file reads watched, and expects none.

## What comes from LedgerReport

LedgerReport (ledgerreport.com, MIT License) renders a balance report in the browser with jsPDF. Taken over, with its
licence notice in `src/receipts/receipt-format.ts`:

- the layout: a bold title, a rule, labels in a left column with the values aligned in a second column 60 mm from the
  page edge, 20 mm margins, a rule, and the time of generation in the footer;
- the Swiss number format with an apostrophe (`1'234.56`) and the day-first date (`30.11.2026`), here for `de` and
  `it`, and amounts with their natural precision (here all decimals of the asset);
- a hash in place of an identifier (LedgerReport prints a hash of the address; the receipt prints a hash of the wallet
  account id, for an imported seed together with its import id, as the wallet reference);
- stating the fiat value together with the currency and, here also, the rate and the time of the price.

Not taken over:

- its calls of price and chain providers (CoinGecko, an EVM node) and its browser cache: every number of a receipt
  comes from the database of wallet-api;
- jsPDF and the rasterising of SVG logos in a browser canvas: the receipt is rendered on the server, with `pdf-lib`,
  the standard fonts, and no image;
- the year-end tax value of the Swiss Federal Tax Administration (the ICTax closing rate) that LedgerReport puts in
  place of the market price for CHF on 31 December: a tax value needs an official source and an owner decision, so the
  receipts state the stored market price only.
