# Scan to pay: OpenCryptoPay, LNURL-pay and Lightning address over Spark

Scan to pay over Spark: the user scans a DFX payment link (OpenCryptoPay), an LNURL-pay or a Lightning address, sees
merchant, amount in fiat and sats and the fee, confirms, and the device signs one Spark payment of the invoice the
payment link returned. This note states what each party checks and where the device would have to trust the sync
service without its own request to the DFX API. It builds on [spark-spike.md](spark-spike.md) (section 6, what the device checks
before it signs) and the architecture rule ([architecture-rule.md](architecture-rule.md)).

Two switches of `src/config/environments/<env>.ts` say what is offered, each without the other: the feature
`openCryptoPay` for an OpenCryptoPay link of a listed DFX API host (section 4), and the lookup `walletLookups.lnurl` for
every other target, a Lightning deposit of the DFX API (`/v1/lnurlp/<id>` with another id than `pl_…` or `plp_…`) and a
third-party server included. The URL alone decides which one a target needs (`openCryptoPayTarget`,
`src/lnurl/lnurl-target.ts`), since the DFX API tells its links apart by the same ids. This note covers paying over the
`spark` family and the network `Lightning` (README.md, "Lookups" and "Features"); an OpenCryptoPay link can also be paid
on-chain (README.md, "OpenCryptoPay").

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
2. Pay request: `tag` is `payRequest` (an answer with the tag `withdrawRequest`, `login` or `channelRequest` ends the
   lookup as `notPayRequest`, any other tag as `malformedAnswer`; an LNURL whose own `tag` query names one of those
   three is refused as `DestinationUnsupported` before a lookup is written), `callback` on the same origin and on the
   public callback route `/v1/lnurlp/cb/<id>`, `metadata` a JSON array with one `text/plain` entry,
   `minSendable <= maxSendable`, both whole msat; a fixed amount (`minSendable = maxSendable`) that is no whole number
   of sats ends as `malformedAnswer`.
3. OpenCryptoPay (a pay request with `quote` and `transferAmounts`): the `Lightning` entry with asset `BTC` and
   `available: true` is chosen; without one the answer is `noLightning`, nothing else is requested. Its amount in sats
   must equal `minSendable / 1000`, and `minSendable` must equal `maxSendable`; the fiat amount is `requestedAmount`.
   The DFX API does not answer such a link with a pay request today: when its quote names no Lightning transfer amount,
   `GET /v1/lnurlp/<id>` answers `404` with exactly the message `No BTC transfer amount found`
   (`payment-link.service.ts`, `createPayRequest`). Exactly that answer is read as `noLightning` as well (section 5,
   D3); every other `404` of the pay request stays `nothingToPay`, and a `404` of the callback stays `refused`.
4. Callback with `quote` and `amount`; the answer's `pr` must be a BOLT11 of this service's Spark network with exactly
   `amount` msat, `description_hash = sha256(metadata)` and not expired. The offer then runs out with the earlier of
   the invoice's expiry and the quote's `expiration`.
5. On a renewal (the user waited, the invoice ran out) the amount the user saw is sent along; a pay request with
   another amount ends as `amountChanged` and the user sees the new amount before anything is signed. The lookup of an
   OpenCryptoPay payment also names the provider's payment the user was offered: another or no `quote.payment` ends as
   `expired`, before the callback; a new quote of the same payment goes on.

**Device** (`@dfx.swiss/wallet`), from data it gets through wallet-api and its own decoding:

1. The BOLT11 of the package (`target.lightning.bolt11`) is the invoice of the offer the user saw, and its amount, read
   on the device, is the confirmed amount in sats ([spark-spike.md](spark-spike.md) 6.1, checks 1, 3, 4).
2. Not expired by the device clock; the payment hash of the refunds is the invoice's (6.1, check 6).
3. `sha256(metadata) = description_hash` of the invoice, so the description shown is the one the invoice commits to.
   The payee and fiat amount shown (`shown.merchant`, `shown.fiat`) are read from that metadata text, and only when it
   is the DFX payment-link text `<payee> - <CCY> <amount>` (`DFX_PAYMENT_TEXT`) and the scanned text, read on the
   device, names a DFX API host of its own list (`sparkLnurlDirectHost`); otherwise both are `null`. The offer's
   `merchant`, `fiat`, `host`, `link`, `linkId` and `callback` are never read; the host shown is the scanned text's.
4. `amountSat + feeSat` is what the user confirmed; the fee is the one of the prepared package (6.1, check 4).

**What the device cannot check from wallet-api data alone.** Every value above comes through the sync service. A
dishonest sync service can make an invoice of its own (any Lightning or Spark wallet) with the genuine amount and
`description_hash = sha256(genuine metadata)`; every device check passes and the money goes to the sync service's
invoice. The payee key does not help: invoices of Spark wallets are issued by the SSP for every wallet alike: from
wallet-api data alone the device cannot check that the invoice belongs to the scanned address. Owner decision E3
accepted this residual trust; the security goal of scan to pay ("a dishonest sync service must not be
able to redirect") does not hold without one more step.

## 3. Closing the gap: the device asks the DFX API itself

The callback hands out the open invoice of a quote again. So the device can confirm the invoice itself, after the user
confirmed, before a confirmed leaf swap and again before it signs the package (`checkSparkLnurlDirect`). For a lookup
whose offer is `openCryptoPay`:

1. It reads host and `<id>` from the scanned text with its own decoder (the app passes the raw text: a bare LNURL, a
   link with an LNURL in `lightning`, or the URL itself), never from a server answer, and requires the host to be on
   its own copy of the fixed host list of its environment (`sparkLnurlDirectHost`) and the path to be `…/lnurlp/<id>`
   (`LNURLP_PATH`, `sparkLnurlDirectRequest`).
2. It sends `GET https://<host>/v1/lnurlp/cb/<id>?quote=<quote id>&amount=<msat>` (quote id from the offer, amount
   from the invoice it decoded) and requires the answer's `pr`, trimmed, in lower case and without a `lightning:`
   prefix, to equal the invoice it checked in lower case, the destination of the send (`callbackInvoice`).
3. A wrong quote id gives a 4xx or another invoice, a wrong link is impossible (the id is the scanned one), so a sync
   service that substituted anything is caught and nothing is signed.

The `plp` form (`/v1/plp?r=<route>&…`) and the `/v1/paymentLink/payment` form carry no `<id>`, so an OpenCryptoPay link
scanned in either form ends with `lnurl-direct` at this check: the device has no link id to ask for, compares no
`route`, and never takes a link id from a server answer (REVIEW.md, rule 8). Nothing is signed. Such a link is paid
only when it is scanned as an LNURL or a URL whose path is `…/lnurlp/<id>`.

For a lookup whose offer is not `openCryptoPay` (a pay request of a listed DFX API host without a quote), the device
sends the `GET` of the pay request to the URL of the scanned text, which must name a host of its own list, then the
`GET` of the callback that answer names, only on the same origin, without user info, and with only `amount`, and
requires that answer's
`pr`, read as in point 2, to equal the invoice (`checkSparkLnurlServer`): two `GET`s per check.

CORS allows the request (section 1). It is the second exception to rule 8 of [REVIEW.md](../REVIEW.md) (clients
address only wallet-api), granted by the owner with **decision D1 of 17.12.** In `@dfx.swiss/wallet` it is the option
`lnurlDirectCheck: { get }` of `SparkDeviceSession` with the app's `fetch`; the hosts are the package's own fixed list
per environment (`SPARK_LNURL_DIRECT_HOSTS`, the same hosts as section 4; `loc` takes only the local hosts of the
harness). The session requires it for every send of a lookup, whatever the offer's kind: without `get` the send is
refused with `spark-lnurl-unreachable` before anything is created, asked or signed. After the user's yes, a request
that gets no answer (offline, CORS, a 4xx) ends the send with `spark-lnurl-unreachable`, and an answer without exactly
the invoice, or a scanned text the device cannot read as above, with `spark-lnurl-mismatch` (`lnurl-direct`); nothing
is signed in either case. A dishonest sync service's own invoice with the genuine amount and metadata is caught here
(red on the heads before D1; tests "the direct check (D1)" of `spark-dishonest-server-lnurl.test.ts`). wallet-api needs
no change for it: it hands over host, link id, quote id and callback as before; for its request the device uses only
the quote id of them (point 2 above, OpenCryptoPay only), and takes host and link id from the scanned text and its own
host list.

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

On a listed host (and a local origin) only the public `lnurlp` routes are requested: a pay request (`/v1/lnurlp/<id>`,
`/v1/plp`, `/v1/paymentLink/payment`) and its callback (`/v1/lnurlp/cb/<id>`; `dfxLnurlpPath`, `LnurlHostList.listed`).
Any other path of the host, a Lightning address of it included (the DFX API has none), is refused as
`DestinationUnsupported` (reason `hostNotAllowed`) before a lookup is written and is never handed to the device as a
third-party server. A callback is accepted only on the origin of the link and on `/v1/lnurlp/cb/<id>`, the one route
the DFX API builds a callback on (`dfxCallbackPath`); a callback on any other path, a pay request route
(`/v1/lnurlp/<id>`, `/v1/plp`, `/v1/paymentLink/payment`) included, is a `malformedAnswer`: no request leaves for it. A host is
compared without one trailing dot (`lnurlHostName`): `api.dfx.swiss.` is the listed host, reached as `api.dfx.swiss`.

A Lightning address whose last label is a number (`a@b.7`) and a target whose stored form, the percent-encoded URL, is
longer than a lookup holds (2048 characters, `lnurlTargetFits`) are malformed: 400 `DestinationUnrecognized` before
anything is written, and beside an address in a BIP-21 URI the address is answered instead.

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
   callback a URL without user info, on the origin of the pay request or on another host that is itself a public name
   over https on the default port, a local host of `loc` only on the pay request's origin; one `text/plain` entry)
   and shows it; the user enters the amount.
3. The device fetches the callback with only that amount added itself (no comment, no payer data) and checks
   the invoice: amount, `description_hash = sha256(metadata)`, expiry, the Spark network of the session.
4. It sends exactly that BOLT11 to `POST /v1/wallet/spark/send` as `destination`, as any invoice; at the confirmation
   and before it signs it requires the prepared send to have exactly that invoice as destination and target, and no
   lookup.

wallet-api neither substitutes nor fetches anything for such a server: `POST /v1/wallet/lnurl/lookups` refuses it
(`hostNotAllowed`), and the sync service asks only hosts of the fixed list. The fixed list stays for OpenCryptoPay and
for every lookup (quote, fiat amount, Lightning method, the `404` of D3). OpenCryptoPay keeps the lookup with the
direct check of section 3: the DFX API answers the same open invoice per quote, so the order there stays as built; the
reversed order would move the quote handling to the device and would be no safer. LUD-06 allows a callback on any
host, so the callback of a third-party server may be on another host than its pay request (DFXswiss/packages#399;
Wallet of Satoshi answers on `walletofsatoshi.com` with a callback on `livingroomofsatoshi.com`), as long as that host
is itself a public name as above (`acceptedCallback`). The direct check of a DFX API lookup (section 3) keeps the
callback on the origin of the pay request.
LNURL-withdraw, -auth and -channel stay refused. A server whose CORS does not allow the device's request cannot be
paid; the app says so in a clear sentence.

## 5. Owner decisions

- **D1** (decided 17.12., yes; section 3): the device asks the DFX host of its own list itself and signs only exactly
  the invoice it gets. It checks after the user's yes, before a confirmed leaf swap and again before it signs the
  package; each check of an OpenCryptoPay lookup sends one `GET` of the callback, each check of another lookup two
  (the pay request, then its callback). Required for every send of a lookup, the second exception to rule 8 of
  REVIEW.md.
- **D2** (decided 17.12., yes; section 4): Lightning addresses and LNURL-pay of third-party hosts are paid with the
  invoice the device fetched itself from the callback its pay request names (on the pay request's origin or on another
  public https host, section 4) and checked exactly; wallet-api only classifies them and
  makes no request to such a host. The fixed list stays for OpenCryptoPay and every lookup.
- **D3** (17.12., replaced by the owner's order of 30.12. that OpenCryptoPay is a feature of its own which offers every
  method the link offers and the wallet serves): an OpenCryptoPay link is paid through
  `/v1/wallet/open-crypto-pay/payments`, over Lightning or Bitcoin (README.md, "OpenCryptoPay"), so a link without an
  available Lightning entry can be paid on-chain. An LNURL lookup itself gets only a Lightning invoice: it answers
  `noLightning` for such a link and never falls back to another method; the DFX API's `404`
  `No BTC transfer amount found` of the pay request is read as the same (section 2, point 3), pinned by a test of the
  resolver. D1 and D2 cover Lightning only: for an on-chain payment the device sends no request of its own, and trusts
  the sync service for address and amount.
- **D4**: payer data (refund address, wallet id) is never sent: it would let the callback hand out another invoice
  than the one the device compares (section 3) and it reveals wallet data to the merchant.
