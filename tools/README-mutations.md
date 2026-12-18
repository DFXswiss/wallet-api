# Mutation run of the Spark proxy signer rules

`tools/mutate.mjs` checks that the unit tests of the Spark sync (`test/sync/spark`, part of `npm test`) hold each rule
of the proxy signer and of the sign contexts ([docs/sync-service.md](../docs/sync-service.md), "Sign policy of the
proxy signer"): it applies one plausible wrong variant of a rule at a time, runs those tests, and reports whether a test
fails.

`tools/mutations-p.json` lists the variants, each with the rule it breaks:

- `sign-bridge.ts` (P01 to P48): the plain-data copy, bytes, the identity proof and LNURL messages, the calls the device
  never signs, the login challenge, the claim message, the memory of a claim whose answer was too large (413), the
  leaf cap, the sign context of a swap and a claim, the recognition of a renewal and its context, `adaptorV2`, and the
  derivation path of the Breez digest signers;
- `sign-context.ts` (C01 to C29): leaf ids, the raw transactions, the leaf, claim and renewal contexts, the leaves a
  request names, the swap cap and the minimal set, the kind of a renewal and its parent, and the reads of the leaf
  store;
- `spark-wallets.ts` (W01 to W10): the states of a confirmed swap (changed, incomplete, interrupted), the package value,
  the swap cap and the minimal set before the confirmation, and that a renewal refusal ends no claim;
- `login-challenge.ts` (L01 to L03) and `claim-payload.ts` (K01 to K03): the checks the proxy signer forwards a login
  challenge and a claim message by.

`tools/mutations-l.json` lists the variants of the LNURL rules of scan to pay
([docs/spark-scan-to-pay.md](../docs/spark-scan-to-pay.md)), run against their own tests with
`--tests test/lnurl,test/sync/lnurl,test/destination,test/spark`:

- `lnurl-hosts.ts` (H01 to H17): the fixed host per environment, https and the default port only, no user info, the
  local pairs only on `loc`, mapped with path and query, origins without a path; for third-party LNURL servers (owner
  decision D2, H10 to H17) a public name only (no IP literal, no single label, no number as the top label, no
  local suffix), https, the default port, no user info, and a listed host kept as DFX;
- `lnurl-client.ts` (N01 to N10): the mapped origin, no redirect, no credentials, 200 only, 4xx kept apart from 5xx,
  the size limit, nothing sent to a host that is not listed (since the reversed flow of D2 also no third-party
  server); the `message` of a refusal's JSON body read, only within its own size limit and only as text (N08 to N10);
- `lnurl-target.ts` (T01 to T08): LNURL-withdraw, -auth and -channel, `lnurlp://` as https, the bech32 checksum and
  padding, the Lightning-address path, only DFX payment-link URLs as plain URLs, the id of a callback;
- `lnurl-resolver.ts` (R01 to R24): the choice of the Lightning method, the fixed amount, the quote's and the invoice's
  expiry, the amount the user saw, the range of a chosen amount, the invoice's amount, description hash, network and
  payment hash, the callback's origin and quote, LNURL errors, metadata, the meaning of a 404; the DFX API's `404`
  `No BTC transfer amount found` of the pay request as `noLightning`, exactly that message, only with 404 and only for
  the pay request (R29 to R31, owner decision D3);
- `bolt11.ts` (B01 to B03) and `destination.ts` (D01 to D10): the hash fields, and the host list, the spark and lookup
  switches and the answer for LNURL-withdraw in the destination check; for the LNURL-pay or Lightning address in the
  `lightning` parameter of a BIP-21 URI next to an address (D05 to D10): the spark and lookup switches, a host that is
  not listed, LNURL-withdraw or a broken LNURL (each pays the address instead), the URI's amount, and Lightning first.
  A third-party host refused as before, also beside an address (D11, D12, owner decision D2); a third-party server
  answered for a lookup of the service, or a DFX link answered for the device (D13, D14, the reversed flow of D2). D01
  to D14 also run alone with `--tests test/destination`;
- `lnurl-lookup.service.ts` (Q01 to Q06): a BIP-21 URI is looked up by its `lightning` value, as the destination check
  answers it, and refused where that check refuses it (no `lightning` value, a `req-` parameter); a third-party server
  looked up by the service (Q06, the reversed flow of D2).

`tools/mutations-k.json` lists the variants of the LNURL lookup table and its sync (K01 to K30): the switch
`walletLookups.lnurl`, the guard order of the lookup routes and their budget, the host check, the codes, the pending cap
and the wait of the routes, the lock, notification and account filter of the store, the sync store (answered once,
overdue lookups, the purge, the offer of a failure), the module (both switches, the local pairs, the wake-up, the
amount the user saw) and the grants and checks of the migration. They need the database tests:
`--config jest.sync.config.js --tests test/lnurl,test/sync/lnurl,test/wallet-lookups.spec.ts` with
`SYNC_TEST_DATABASE_URL`.

`tools/mutations-s.json` lists the variants of the Spark send of an LNURL lookup (S01 to S24): a destination, an amount
in fiat or another amount next to the lookup, which lookups may be paid, the checks of the offer's invoice (amount,
sats and msat, description hash, network), the quote's expiry at the send, the signature and the renewal of the send,
the stored lookup and offer and their answer to the device, the account filter, the grants and check of the migration,
and the renewal of a lookup. S01 to S21 run with `--config jest.spark.config.js --tests test/spark`, S22 to S24 with
`--config jest.sync.config.js --tests test/lnurl`, both with `SYNC_TEST_DATABASE_URL`.

`tools/mutations-f.json` lists the variants of a Lightning invoice asked for in fiat (F01 to F15): both amounts at
once, a malformed amount, an amount in fiat for the Spark address, the converted sats, the stored and the answered
amount and price, the price of the entered currency, the store's write and read, the check and grants of migration
`1799310000000-SparkReceiveFiat`, and the JSON type check of the route. They run with
`--config jest.spark.config.js --tests test/spark` and `SYNC_TEST_DATABASE_URL`.

`tools/mutations-y.json` lists the variants of the Spark payments in the merged history (Y01 to Y21): payments not
read while the spark family is on or read while it is off, an account with Spark payments only left out or counted
while the family is off, a changed payment that makes no account due or does so while the family is off, other
methods or another account's payments taken, the invoice of the account's send not named or an invoice named as the
address, a failed payment with an amount and a fee, a fee on a receive, a send counted as coming in, another asset, a
pending payment named completed or processing, a payment left out, a leg of zero sats, the payment id used as the
entry id, and the module that does not follow the spark family or reads another one. They run with
`--config jest.sync.config.js --tests test/sync/dfx` and `SYNC_TEST_DATABASE_URL`.

`tools/mutations-w.json` lists the variants of the Spark wallet in the portfolio (W01 to W18): the wallet not valued
while the spark family is on or valued while it is off, no wallet part, balance, payments or payment status in the
keys or the sync time in them, the fee of a send not taken, pending payments or another account's counted, the opening
entry at the newest payment or none, an unknown balance as 0, a test value on mainnet, the route that never or always
counts the wallet, and another family read. They run with
`--config jest.sync.config.js --tests test/portfolio/portfolio-spark` and `SYNC_TEST_DATABASE_URL`.

`tools/mutations-a.json` lists the variants of the own Lightning address, step L1 of
[docs/lightning-address.md](../docs/lightning-address.md) (A01 to A21), and of its public LNURL-pay answers, step L2
(A22 to A34: no domain answered or not in lower case, a released address answered to payers, metadata without its
identifier, a callback over http, a fraction of a sat or an amount above the maximum taken, the session not checked, an
ended or long unseen session taken as live, the username rule not applied before the lookup, the public routes without
the feature check or cached). A01 to A21: a username rule that takes upper case, two
characters, any text containing a match, a reserved name or a number; a claim without a stored Spark address or for
another identity, a second active address, a race answered as taken; a released username taken by another account, a
claim again that keeps the old identity, a released address read as active, a release that deletes the username,
another account's Spark address; the active index, the grants of both roles; and the route without the feature or the
family check, or with the session checked first. They run with
`--config jest.sync.config.js --tests test/lightning-address` and `SYNC_TEST_DATABASE_URL`.

## Run

From the root of the repository, after `npm ci`:

```bash
node tools/mutate.mjs tools/mutations-p.json
```

and for the LNURL rules:

```bash
node tools/mutate.mjs tools/mutations-l.json --tests test/lnurl,test/sync/lnurl,test/destination,test/spark
```

Options: `--out <file>` writes the results as JSON, `--tree <dir>` runs in another checkout, `--tests <paths>` runs
other tests than `test/sync/spark` (comma-separated), `--config <file>` another jest configuration (coverage off, in
band), and ids after the file run
only those mutations (`node tools/mutate.mjs tools/mutations-p.json P03 C17`). The runner first checks that the
unchanged tests pass and restores every file it changed. It takes about seven minutes on eight cores.

Expected: `killed 93 / 93`, exit code 0. A mutation whose text is no longer found exactly once is reported `invalid` and
must be rewritten for the changed code; a `survived` mutation needs a test that fails on it. A variant is written so
that it still compiles: a test that fails because a suite no longer compiles kills nothing.
