# Scan to pay: OpenCryptoPay, LNURL-pay and Lightning address over Spark

Stage 2 of the Spark wallet: the user scans a DFX payment link (OpenCryptoPay), an LNURL-pay or a Lightning address,
sees merchant, amount in fiat and sats and the fee, confirms, and the device signs one Spark payment of the invoice the
payment link returned. This note states what each party can check, where the device has to trust the sync service, and
how the work is cut into branches. It builds on [spark-spike.md](spark-spike.md) (section 6, what the device checks
before it signs) and the architecture rule ([architecture-rule.md](architecture-rule.md)).

## 1. The DFX API flow (DFXswiss/backend, `develop` `c4ba44a0`)

| Step | Route (public, no login, `@Throttle(100, 60)` per /24 or /64)                                                        | Answer                                                                                                                                                                                                                                                                                                                                                                        |
| ---- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| QR   | `https://app.dfx.swiss/pl?lightning=LNURL1…`, a bare `LNURL1…`, or `https://<api>/v1/plp?r=&a=&m=`                   | The LNURL is the bech32 of `https://<api>/v1/lnurlp/<id>` (`lightning-helper.ts:114-120`; `<id>` is `pl_…` for a link, `plp_…` for a payment)                                                                                                                                                                                                                                 |
| 1    | `GET /v1/lnurlp/<id>?timeout=0` (`lnurlp-forward.controller.ts:22-27`)                                               | `PaymentLinkPayRequest` (`docs/payment-links.md` §7.1): `tag: payRequest`, `callback`, `minSendable = maxSendable` (msat, fixed), `metadata` `[["text/plain","<payee> - <ccy> <amount>"]]`, `displayName`, `recipient`, `quote {id, expiration, payment}`, `requestedAmount {asset, amount}` (fiat), `transferAmounts[] {method, minFee, assets[{asset, amount}], available}` |
| 2    | `GET /v1/lnurlp/cb/<id>?quote=<quote.id>&amount=<msat>` (no `method`: Lightning, `lnurl-forward.service.ts:194-197`) | `{ pr }`: a BOLT11 of DFX's Spark wallet whose description hash is `sha256(metadata)` of the memo of the payment (`payment-activation.service.ts:733-735`, LUD-06) and whose amount is the quote's                                                                                                                                                                            |
| done | `GET /v1/lnurlp/wait/<id>`                                                                                           | `{ status }` once the payment is terminal                                                                                                                                                                                                                                                                                                                                     |

A request for the same quote without a refund address gets the open invoice again (`docs/payment-links.md` §6.2); a
`Single` payment allows 10 open Lightning invoices, a quote of a `Multiple` payment 10. A `Lightning`/`BTC` entry is
always in `transferAmounts` on a DFX link (§7.2), but `available` may be `false` and the process switches
(`PaymentLinkPayment`, `Lightning`) can refuse the callback. CORS of the DFX API is `cors()` without options
(`src/main.ts:93-97`): every origin may send a simple `GET`. The DFX API has no Lightning-address route
(`/.well-known/lnurlp/<name>`); a Lightning address of a DFX domain comes only with the wallet's own address (plan
L1-L6).

## 2. What is checked where

**Sync service** (the only process that reaches the DFX API, architecture rule):

1. The URL of the scanned text is on the fixed host list of the environment (section 4), no redirect followed;
   anything else is refused before a request leaves. A third-party LNURL server is never asked by this service (owner
   decision D2, reversed flow, section 4): the device fetches its invoice itself.
2. Pay request: `tag` is `payRequest` (a `withdrawRequest`, LNURL-auth or channel request is refused as
   `DestinationUnsupported`), `callback` on the same host, `metadata` a JSON array with one `text/plain` entry,
   `minSendable <= maxSendable`, both whole msat.
3. OpenCryptoPay (a pay request with `quote` and `transferAmounts`): the `Lightning` entry with asset `BTC` and
   `available: true` is chosen; without one the answer is `noLightning`, nothing else is requested. Its amount in sats
   must equal `minSendable / 1000`, and `minSendable` must equal `maxSendable`; the fiat amount is `requestedAmount`.
   The DFX API does not answer such a link with a pay request today: when its quote names no Lightning transfer amount,
   `GET /v1/lnurlp/<id>` answers `404` with exactly the message `No BTC transfer amount found`
   (`payment-link.service.ts`, `createPayRequest`). Exactly that answer is read as `noLightning` as well (owner decision
   D3); every other `404` of the pay request stays `nothingToPay`, and a `404` of the callback stays `refused`.
4. Callback with `quote` and `amount`; the answer's `pr` must be a BOLT11 of this service's Spark network with exactly
   `amount` msat, `description_hash = sha256(metadata)`, not expired, and expiring no later than one hour after the
   quote's `expiration` (a margin of the quote clock, `docs/payment-links.md` §8.3).
5. On a renewal (the user waited, the invoice ran out) the amount the user saw is sent along; a pay request with
   another amount ends as `amountChanged` and the user sees the new amount before anything is signed.

**Device** (`@dfx.swiss/wallet`, plan PR 11), from data it gets through wallet-api and its own decoding:

1. The BOLT11 of the package (`target.lightning.bolt11`) is the invoice of the offer the user saw, and its amount, read
   on the device, is the confirmed amount in sats ([spark-spike.md](spark-spike.md) 6.1, checks 1, 3, 4).
2. Not expired by the device clock; the payment hash of the refunds is the invoice's (6.1, check 6).
3. `sha256(metadata) = description_hash` of the invoice, and the merchant and fiat amount shown are read from that
   metadata text (and only shown next to `displayName`), so what the user saw is bound to the invoice.
4. `amountSat + feeSat` is what the user confirmed; the fee is the one of the prepared package (6.1, check 4).

**What the device cannot check from wallet-api data alone.** Every value above comes through the sync service. A
dishonest sync service can make an invoice of its own (any Lightning or Spark wallet) with the genuine amount and
`description_hash = sha256(genuine metadata)`; every device check passes and the money goes to the sync service's
invoice. The payee key does not help: invoices of Spark wallets are issued by the SSP for every wallet alike. The
plan's own words (#1219, "Bauplan v2" 2b): "Das Gerät kann nicht prüfen, ob die Rechnung wirklich zur Adresse gehört."
Owner decision E3 accepted this residual trust; the security goal of stage 2 ("a dishonest sync service must not be
able to redirect") does not hold without one more step.

## 3. Closing the gap: the device asks the DFX API once

The callback hands out the open invoice of a quote again. So the device can confirm the invoice itself, after the user
confirmed and before it signs:

1. It reads host and `<id>` from the scanned text with its own decoder (the app passes the raw text), never from a
   server answer, and requires the host to be on its own copy of the fixed host list of its environment.
2. It sends `GET https://<host>/v1/lnurlp/cb/<id>?quote=<quote id>&amount=<msat>` (quote id from the offer, amount
   from the invoice it decoded) and requires the answer's `pr` to equal the package's invoice, byte for byte.
3. A wrong quote id gives a 4xx or another invoice, a wrong link is impossible (the id is the scanned one), so a sync
   service that substituted anything is caught and nothing is signed.

The `plp` form (`/v1/plp?r=<route>&…`) carries no `<id>`: there the device compares the pay request's `route` with the
`r` of the scanned text, and the link id of the callback stays a value of the sync service (a link of another DFX
merchant with the same route label is the remaining case; DFX route labels are unique per environment, so this needs a
dishonest DFX API, not only a dishonest sync service).

CORS allows the request (section 1). It is the second exception to rule 8 of [REVIEW.md](../REVIEW.md) (clients
address only wallet-api), granted by the owner with **decision D1 of 17.12.** In `@dfx.swiss/wallet` it is the option
`lnurlDirectCheck: { get }` of `SparkDeviceSession` with the app's `fetch`; the hosts are the package's own fixed list
per environment (`SPARK_LNURL_DIRECT_HOSTS`, the same hosts as section 4; `loc` takes only the local hosts of the
harness). It is on by default for an OpenCryptoPay link: without `get` such a payment is refused before anything is
created, and a request that gets no answer (offline, CORS, a 4xx) refuses it after the user's yes; nothing is signed
in either case. A dishonest sync service's own invoice with the genuine amount and metadata is caught here (red on the
heads before D1; tests "the direct check (D1)" of `spark-dishonest-server-lnurl.test.ts`). wallet-api needs no change
for it: it hands over host, link id, quote id and callback as before, and the device does not use them for its
request.

## 4. Host list

A fixed list per environment in code (`src/config/lnurl-hosts.ts`), no switch file entry and no environment variable
outside `loc`:

| Environment | Hosts                                                                                                                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `prd`       | `api.dfx.swiss`                                                                                                                                                                                              |
| `stg`       | `stg.api.dfx.swiss`                                                                                                                                                                                          |
| `dev`       | `dev.api.dfx.swiss`                                                                                                                                                                                          |
| `loc`       | none, plus `LNURL_LOCAL_ORIGINS`: `<origin in the link>=<origin to connect to>` pairs (the local DFX API writes `http://localhost:<port>` into its links and is reached as `http://api:3000` in the harness) |

`LNURL_LOCAL_ORIGINS` set on any other environment stops the start.

**Third-party LNURL servers (owner decision D2 of 17.12., reversed flow).** A Lightning address or an LNURL-pay of
any other host can be paid, like other Lightning wallets do, when its URL is `https` on the default port without user
info and its host is a public name: two labels at least, no number as the top label, no IP literal, not `localhost`
and not under `.localhost`, `.local`, `.internal`, `.intranet`, `.lan`, `.home`, `.corp` or `.home.arpa`
(`LnurlHostList.reachable`). Anything else is refused as `DestinationUnsupported` (reason `hostNotAllowed`). The
device's own fetch is the invoice that is paid, as decision D2 says ("the device fetches the invoice itself and signs
only on an exact match"):

1. `POST /v1/wallet/destination` classifies the scanned text: `kind` `lightningAddress` or `lnurlPay` with `resolver`
   `device` (a listed DFX API host answers `resolver` `service`, a lookup as before).
2. The device fetches the pay request from the scanned host itself (metadata, `minSendable`, `maxSendable`; the
   callback on the same origin, one `text/plain` entry) and shows it; the user enters the amount.
3. The device fetches the callback with only that amount itself (same origin, no comment, no payer data) and checks
   the invoice: amount, `description_hash = sha256(metadata)`, expiry, the Spark network of the session.
4. It sends exactly that BOLT11 to `POST /v1/wallet/spark/send` as `destination`, as any invoice; at the confirmation
   and before it signs it requires the prepared send to have exactly that invoice as destination and target, and no
   lookup.

wallet-api neither substitutes nor fetches anything for such a server: `POST /v1/wallet/lnurl/lookups` refuses it
(`hostNotAllowed`), and the sync service asks only hosts of the fixed list. The fixed list stays for OpenCryptoPay and
for every lookup (quote, fiat amount, Lightning method, the `404` of D3). OpenCryptoPay keeps the lookup with the
direct check of section 3: the DFX API answers the same open invoice per quote, so the order there stays as built; the
reversed order would move the quote handling to the device and would be no safer. The callback must stay on the
origin of the pay request (LUD-06 allows any callback URL; the conservative choice keeps it on the scanned host).
LNURL-withdraw, -auth and -channel stay refused. A server whose CORS does not allow the device's request cannot be
paid; the app says so in a clear sentence.

## 5. Plan PRs 9-14 and the branches

| Plan PR | Content                                                                                                                                             | Repository | Branch (parent)                                                                       |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------------------- |
| 9       | 7b for LNURL: host list, target parser, resolver in the sync service, offer with every value the device and the app need                            | wallet-api | `feat/spark-scan-to-pay-lnurl` (`fix/spark-sync-package-refunds-no-renewal`)          |
| 9b      | `lnurl_lookup` table, `POST /v1/wallet/lnurl/lookups` and `GET …/:id` answered from it, the sync job (LISTEN), `walletLookups.lnurl` accepts `true` | wallet-api | `feat/spark-scan-to-pay-lookup-table` (`feat/spark-scan-to-pay-lnurl`)                |
| 10      | `POST /v1/wallet/spark/send` with `lookupId`: the send pays the offer's invoice, renewal through the lookup                                         | wallet-api | `feat/spark-scan-to-pay-send` (9b)                                                    |
| 11      | Device check of section 2 (and section 3 after D1), `WalletApi` methods for the lookup                                                              | packages   | `feat/wallet-spark-scan-to-pay-check` (`fix/wallet-spark-transfer-binding-hardening`) |
| 12      | App: one scan entry, LNURL-pay and Lightning-address amount screen                                                                                  | services   | `feat/passkey-wallet-spark-scan-to-pay` (`fix/passkey-wallet-spark-error-texts`)      |
| 13      | OpenCryptoPay recognised, Lightning chosen, `noLightning`: in wallet-api, part of PR 9 here (the plan's "wallet-api (sync)")                        | wallet-api | in `feat/spark-scan-to-pay-lnurl`                                                     |
| 14      | App: merchant confirmation (merchant, fiat and sats, fee, expiry, "not supported" state)                                                            | services   | `feat/passkey-wallet-spark-merchant-confirm` (12)                                     |

Full-Stack test of stage 2 on `test/passkey-wallet-spark-full-stack-6` (`test/passkey-wallet-spark-full-stack-5`):
payment link with an amount in the local DFX API, QR as an image through the real scan path, confirm, Spark pays, the
DFX API marks the payment completed; expired link, amount changed by the merchant, host not on the list, Lightning
address, plain LNURL-pay.

## 6. Open decisions

- **D1** (decided 17.12., yes; section 3): the device sends the one `GET` of the callback to the DFX host of its own
  list itself and signs only exactly the invoice it gets; on by default for OpenCryptoPay, the second exception to
  rule 8 of REVIEW.md.
- **D2** (decided 17.12., yes; section 4): Lightning addresses and LNURL-pay of third-party hosts are paid with the
  invoice the device fetched itself from the scanned host and checked exactly; wallet-api only classifies them and
  makes no request to such a host. The fixed list stays for OpenCryptoPay and every lookup.
- **D3** (decided 17.12., yes): an OpenCryptoPay link without an available Lightning entry is `noLightning`, no
  fallback to another method (on-chain from the wallet is stage 3 and out of scope here); the DFX API's `404`
  `No BTC transfer amount found` of the pay request is read as the same (section 2, point 3), pinned by a test of the
  resolver. Follow-up for DFX (DFXswiss/backend): the pay request should answer such a link with its
  `transferAmounts` without a Lightning entry (or with `available: false`) instead of a `404`, so that no message text
  has to be read; once it does, the `404` rule can go.
- **D4**: payer data (refund address, wallet id) is never sent: it would let the callback hand out another invoice
  than the one the device compares (section 3) and it reveals wallet data to the merchant.
