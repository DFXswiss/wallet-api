# Spark under the architecture rule: spike

This document belongs to [architecture-rule.md](architecture-rule.md) and [sync-migration-plan.md](sync-migration-plan.md).
It answers the open questions of the approved Spark design with evidence from the SDK, the Spark operators and
measurements. Nothing here changes code; the build steps follow in their own pull requests, after step 1 (sync service
skeleton) of the migration plan.

Spark is switched on only on the owner's order: in wallet-api by the switch `spark` of `walletFamilies` in
`src/config/environments/<env>.ts`, in `@dfx.swiss/wallet` by `enabled`, off by default there.

## 1. The approved design

Owner decision of 2026-12-01:

- **The Breez SDK runs in the sync service**, not on the device: one SDK instance per wallet, built with
  `SdkBuilder.newWithSigner(config, breezSigner, sparkSigner)` in the SDK's server mode (`defaultServerConfig`), its
  state in Postgres. Only the sync service talks to the Spark operators, the Spark service provider (SSP), Breez, and
  DFX's own chain data. As built in S2, the SDK's chain service answers tip and fee rates from the rows the Bitcoin
  part of the sync service keeps (DFX's Electrum) and refuses every other lookup, so on-chain deposits and withdrawals
  stay off; see the S2 row of section 7.
  "Only the sync service" compares it with wallet-api, the passkey wallet and the app, the programs the architecture rule covers (owner decision of 2026-12-09); the self-hosted LNURL server of the Lightning address is a separate program outside that scope and talks to the SSP and Breez itself ([lightning-address.md](lightning-address.md), section 1).
- **The device signs.** The two signers the SDK gets are proxies: every signer call becomes a row, the device reads it
  through wallet-api, checks it, signs locally and writes the answer through wallet-api. The device signs with
  `defaultExternalSigners(mnemonic, null, 'mainnet', 1)` of the SDK's WebAssembly, which only computes; step S3
  (section 7) proves with a test that the device opens no connection other than wallet-api.
- **wallet-api only reads and writes its database**: sign requests and answers, payments, balances, receive and send
  requests. It never talks to Spark, Breez or the SSP.
- **No custody.** The mnemonic and every private key stay on the device. DFX holds no key that can move funds. DFX does
  see the Spark balance and history in its own database, exactly as it sees Bitcoin data: the wallet reads only from the
  wallet-api database.

  Note (2026-12-07, extended 2026-12-08): this still holds for Spark. The only seeds wallet-api stores are ciphertexts
  made on the device, without the key to them: imported seeds (M-03 part B) and the wallet seed of a passkey without
  PRF under the user's password (README.md, sections "Imported seeds" and "Password wallet"; CONTRIBUTING.md, section
  "Seeds: device-encrypted ciphertext only"). DFX holds no key that can open them.

## 2. Sources and method

- Breez SDK Spark `0.27.2` (the version pinned in `@dfx.swiss/wallet`): repository `breez/spark-sdk`, tag `0.27.2`
  (commit `bc3a1150`), and the published npm package `@breeztech/breez-sdk-spark@0.27.2`. Paths below are relative to
  `crates/` of that tag.
- Spark operator software: repository `buildonspark/spark`, default branch at commit `467d3893` (2026-11-03). Paths
  below are relative to `spark/so/`.
- Measurements: the Node build of the SDK `0.27.2` on Spark **regtest** (play money, no API key), with signer proxies
  that send every argument and result through JSON (as through a database row) and wait a fixed delay before each
  call. The scripts are in [spark-spike/](spark-spike/).

## 3. Key material stays with the signer

**Answer: yes for every flow DFX needs, with two exceptions that the device refuses.**

What leaves the signer, per method of `ExternalSparkSigner` (`breez-sdk/core/src/signer/external_spark.rs`,
types in `external_spark_types.rs`, reference implementation `spark/src/signer/spark_signer_adapter.rs`):

| Method                                                                      | What the SDK (and so the sync service) receives                                                                                                                                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `getIdentityPublicKey`, `getPublicKeyForLeaf`, `getStaticDepositPublicKey`  | public keys                                                                                                                                                                                                                                |
| `signAuthenticationChallenge`, `signMessage`                                | an ECDSA signature with the identity key                                                                                                                                                                                                   |
| `signFrost`, `signLeafRefundSpend`                                          | the user's FROST commitment and signature share, or a Schnorr signature                                                                                                                                                                    |
| `prepareTransfer`                                                           | new leaf public keys, the transfer signature, and per operator a package ECIES-encrypted to that operator (`spark_signer_adapter.rs:411`); the new leaf secrets stay in the signer (`SecretSource::Encrypted`)                             |
| `prepareClaim`                                                              | per operator an ECIES-encrypted package; the incoming leaf key is decrypted and re-split inside the signer (`spark_signer_adapter.rs:462`, 498)                                                                                            |
| `prepareLightningReceive`                                                   | the payment hash and preimage shares ECIES-encrypted to the operators ("in-enclave preimage", `external_spark.rs`)                                                                                                                         |
| `prepareStaticDeposit`                                                      | the static-deposit secret ECIES-encrypted to the SSP, plus FROST shares                                                                                                                                                                    |
| **`prepareStaticDepositClaim`**                                             | **the static-deposit secret key in the clear** (`external_spark_types.rs:908` "exported in the clear for the SSP"; `spark_signer_adapter.rs:689`); the SDK then encrypts it to the SSP itself (`spark/src/services/deposit.rs` around 486) |
| `startStaticDepositRefund` / `signStaticDepositRefund`, watchtower recovery | commitments and signatures                                                                                                                                                                                                                 |

The SDK says itself that this interface is made for remote signers: `isRemote()` "Whether this signer is backed by a
remote service, so its operations are network round-trips rather than local computation" (`external_spark.rs:43-51`),
and Breez ships a remote signer of its own (`createTurnkeySigner`).

**Exception 1: static deposits (on-chain Bitcoin into Spark).** `prepareStaticDepositClaim` hands the deposit secret
in the clear to the SDK, so the sync service would see it. The device therefore refuses `prepareStaticDeposit` and
`prepareStaticDepositClaim`, and DFX offers no Spark deposit address. On-chain Bitcoin stays the job of the Bitcoin
family. Withdrawing from Spark to a Bitcoin address (cooperative exit) is not affected: it is a transfer to the SSP.

**Exception 2: the Breez signer.** `defaultExternalSigners` builds the Breez signer on the identity key itself: its
master is `identity_master_key` = account base `/0'` (`spark/src/signer/default_signer.rs:74-81`,
`breez-sdk/core/src/signer/default_external.rs:53`), and it derives every key from a path the SDK passes
(`breez-sdk/core/src/signer/breez.rs`). The root is therefore the identity key, which also decrypts incoming leaf keys
(they are ECIES-encrypted to the identity key). The SDK passes the path as the text of a `DerivationPath`
(`derivation_path_to_string`, `path.to_string()`), which `bitcoin` 0.32.8 writes without `m/`: `1220588449'/0'/0'/0/0`,
and the root as `""`; `DerivationPath` parses `""`, `m` and `m/` as the root. The device signs with the Breez signer
only on an allow-list of paths and refuses the root and every other path. In `defaultServerConfig` the measured runs
made **no** Breez signer call at all (section 4); the allow-list starts empty and grows only with a feature that needs
it (for example LNURL-auth, `138'/…`).

## 4. Timing over the database and the device

**Answer: one hard limit of about one minute, for the operator login; everything else leaves minutes to hours, and the
limits that matter are our own.**

Evidence from the code:

- **Operator login: 60 s.** An operator session starts with a challenge that the identity key signs
  (`signAuthenticationChallenge`). Operators refuse an answer older than `--challenge-timeout`, default one minute
  (`buildonspark/spark` paths `spark/bin/operator/main.go:163` and `spark/so/grpc/spark_authn_server.go`, error
  `challenge expired`). The 65 s run
  below fails exactly there.
- Apart from that, the SDK puts **no time limit on signer calls**: no timeout in `breez-sdk/core/src/signer/` or
  `spark/src/signer/`.
- The gRPC client limits each **operator request** to 60 s (`spark/src/operator/rpc/transport/grpc_client.rs:72`). The
  signer runs between requests, so its time does not count against that limit.
- Operators keep the FROST nonces behind their commitments for **24 h** before they purge them (`task/task.go:842`,
  task `purge_signing_nonces`).
- Lightning receive invoices default to **30 days**, Lightning send transfers to **16 days**
  (`spark/src/services/lightning.rs:35-36`). A BOLT11 invoice of a payee has its own expiry (usually minutes).

Measurement on regtest (`spark-spike/latency-probe.mjs`): connect, first sync and creating a 1000-sat BOLT11 invoice,
with every signer call delayed:

| Delay per signer call | Config                | Signer calls                                                                                                                               | Connect and sync | BOLT11 invoice | Result |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------- | -------------- | ------ |
| 0 s                   | `defaultConfig`       | 30                                                                                                                                         | 5.1 s            | 1.0 s          | ok     |
| 2 s                   | `defaultConfig`       | 33: `getIdentityPublicKey` 15, `breez.signEcdsaRecoverable` 11 (path `1220588449'/…`, real-time sync), auth 6, `prepareLightningReceive` 1 | 28.2 s           | 4.7 s          | ok     |
| 10 s                  | `defaultConfig`       | 35, same kinds                                                                                                                             | 125.3 s          | 20.9 s         | ok     |
| 65 s                  | `defaultConfig`       | 84, then refused: `challenge validation failed: challenge expired: challenge expired 7 seconds ago`                                        | -                | -              | failed |
| 2 s                   | `defaultServerConfig` | 18: `getIdentityPublicKey` 12, `signAuthenticationChallenge` 5, `prepareLightningReceive` 1; **no Breez signer call**                      | 24.1 s           | 5.5 s          | ok     |

Every argument and result made the JSON round trip unchanged, so the signer calls can travel as database rows.

Consequences for the build:

- The proxy answers `getIdentityPublicKey` from the registered Spark identity and caches leaf public keys: no device
  round trip for public data. That leaves the operator authentication (once per operator session; sessions are cached
  by the SDK's session store) and the real signing calls.
- Target per device round trip: ≤ 1 s (long-poll on the database with `LISTEN`, as for lookups in the migration plan).
- Limits of the proxy: `signAuthenticationChallenge` fails after 30 s, well inside the operators' 60 s. Every other
  sign request fails after 60 s, and the SDK call fails with it; those 60 s are ours to choose, the protocol allows far
  more.
- The sync service opens operator sessions only while the device is online and answering, so a login is never left
  waiting for an absent device.

**Still to measure** (needs funded regtest wallets; the Lightspark regtest faucet refuses automated use): a Spark
transfer and its claim with delayed `prepareTransfer`, `signFrost` and `prepareClaim`.
`spark-spike/transfer-probe.mjs` is ready for it (section 8).

## 5. Device offline and the Lightning address

**Answer: receiving works while the device is offline; claiming waits for the device, and nothing is lost meanwhile.**

- **Lightning address.** Breez's LNURL server creates the invoice for the receiver's identity public key with its own
  invoice wallet; the receiver's device is not involved (`breez-sdk/lnurl/src/routes.rs:689-700`,
  `create_lightning_invoice(…, Some(pubkey), …)`). A payment to the Lightning address therefore arrives while the
  device is offline.
- **Claiming.** An incoming transfer is credited to the wallet only after `prepareClaim`, which needs the signer. While
  the device is offline the transfer stays pending; the sync service claims it at the next device session.
- **No loss while pending.** The sender can cancel a transfer only while it is `SENDER_INITIATED` (or for a preimage
  swap `SENDER_KEY_TWEAK_PENDING`), or after it was returned (`handler/base_transfer_handler.go:1323-1336`), and never
  once the preimage of a Lightning invoice is revealed (`:1355`). A transfer that has reached the receiver cannot be
  taken back.
- **Server mode.** With `defaultServerConfig` the SDK runs no background work ("no background service is started",
  `breez-sdk/core/src/models/mod.rs:820-844`; preset `default_server_config`, `sdk/mod.rs:298-332`, "Builds a Config
  suitable for multi-tenant server-mode deployments … the host orchestrates sync, claiming, and event delivery"). The
  sync service starts sync and claims itself, only while the device holds a live Spark session. So every sign request
  belongs to a job the sync service started and can name.
- **Webhooks.** Breez can notify a server of incoming payments (`registerWebhook`). That would be inbound traffic to
  the sync service, not to wallet-api. The first build uses polling (`syncWallet` while a device session is live); a
  webhook is a later, separate decision.

The design of the wallet's own Lightning address is [lightning-address.md](lightning-address.md).

## 6. What the device can check before it signs

**Answer: user sends are fully bound to what the user confirmed; background signing is bound to the job and protected
by the operators.**

### 6.1 Sends: client-signed packages

SDK `0.27.2` has a send flow built for signing outside the SDK (`breez-sdk/core/src/sdk/payments/client_signing.rs`):
`prepareSendPayment` → `buildUnsignedTransferPackage` → the client signs → `publishSignedTransferPackage`
(also for LNURL-pay). The unsigned package carries, in the clear:

- `target`: `spark { address, sparkInvoice }`, `lightning { bolt11, lnurlPay, feePolicy }` or
  `coopExit { address, feeQuote, confirmationSpeed }`;
- `amountSat` and `feeSat`;
- `prepareTransfer`, the request the device signs, with `receiverPublicKey` and the leaves.

Cross-chain sends and conversions are refused by the SDK in this mode (`client_signing.rs:67-74`, 143-145).

The device checks before it signs:

1. `target` equals what the user confirmed (address, invoice, LNURL), compared on the device.
2. `receiverPublicKey` is the identity in the confirmed Spark address, or for Lightning and cooperative exit the SSP
   identity pinned in the client.
3. For BOLT11, the amount is read from the invoice on the device, not from the server.
4. `amountSat + feeSat` stays within what the user confirmed.

What the device cannot check: the value of each leaf (the package names leaves by id only). A dishonest server could
therefore make the device transfer more value than confirmed, but only **to the receiver the user confirmed or to the
SSP**, never to DFX. This is the remaining trust in the sync service and is stated as such.

### 6.2 Background signing: policy per method

Each sign request row carries the job that caused it (`address`, `claim`, `receive`, `send:<id>`, `session`). The job
`address` ([lightning-address.md](lightning-address.md), section 4) allows only `signMessage`, and only with exactly the
register message of the Lightning-address row the job names. For the other jobs the device answers by this table and
refuses everything else:

| Method                                                                     | Allowed when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signAuthenticationChallenge`                                              | job `session`; it opens an operator session, which cannot move funds without the transfer signatures below. It signs the challenge bytes with the identity key in the scheme of the identity proof, so challenge bytes that contain the identity-proof title (section 9) are always refused; the sync service's proxy signer does not forward them either                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `prepareClaim`                                                             | job `claim`; a claim only moves leaves to keys of this wallet                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `prepareLightningReceive`                                                  | job `receive`, bound to a receive request the user started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prepareTransfer`                                                          | only as part of a confirmed package (6.1), or for a leaf swap whose `receiverPublicKey` is the pinned SSP identity                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `signFrost`, `signLeafRefundSpend`                                         | inside one of the jobs above. The sighash cannot be interpreted on the device; operators co-sign only transactions they have validated themselves (for example `handler/tree_creation_handler.go:161`, `handler/lightning_handler.go:491`), and a user share alone signs nothing. This is Spark's normal trust in the operators.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `signMessage`                                                              | never today: the device refuses every `signMessage`; the register message of the job `address` is the device rule of L3 and the proxy check of L2 (lightning-address.md, section 4), never free text and never a transfer message. A message with the identity-proof title `DFX wallet: prove Spark identity` (section 9) is always refused as a sign request: the device signs a proof only in its own flow (section 9); the sync service's proxy signer does not forward one either                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `signSparkInvoice`                                                         | job `receive`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `prepareStaticDeposit`, `prepareStaticDepositClaim`, static-deposit refund | never (section 3). `prepareStaticDepositClaim` and `startStaticDepositRefund` sign their `userStatement` with the identity key in the scheme of the identity proof; the sync service's proxy signer does not forward one whose statement contains the identity-proof title                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| token methods, watchtower recovery                                         | never at first; a later feature has to bring its own rule. `startWatchtowerExitRecovery` signs its `userStatement` with the identity key in the scheme of the identity proof; the sync service's proxy signer does not forward one whose statement contains the identity-proof title. The token methods sign with the identity key only in Schnorr form                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Breez signer                                                               | never at first; allow-list of paths, never the root (section 3). The root of the Breez signer is the Spark identity key, so `signEcdsa`, `signEcdsaRecoverable` and `signHashSchnorr` on the root would sign any digest with it, also the digest of an identity proof. `DerivationPath` of `bitcoin` 0.32 reads `""`, `m` and `m/` as the root, and a signer may read a path that is no string (an empty array, empty bytes) as the root too. Both the device and the sync service's proxy signer therefore sign with these three only when the path is a primitive string in the strict form: an optional `m/`, then one or more child numbers separated by `/` (digits without sign or leading zero, at most 2^31 - 1, optional `'` or `h`), with no whitespace, BOM or empty segment; everything else is refused (`identity-key` for the root, `not-path` otherwise; the proxy refuses arguments that are no plain data earlier, as `not-plain`, section 9). SDK 0.28.3 sends the text of a `DerivationPath`, which `bitcoin` 0.32.8 writes without `m/` (`1220588449'/…`, `1782705014'/…`, `44'/1237'/55'/0/0`, the root as `""`) |

Today the device refuses every `signMessage`; the job column accepts `address` since L1, but the sync service emits it only from L2 on. The device rule of L3 and the proxy check of L2 allow only the Lightning-address register message of the job `address`; the transfer stays refused ([lightning-address.md](lightning-address.md), section 4).

The device also never signs a DFX login text with a Spark key (`isDfxLoginText`, as today in `@dfx.swiss/wallet`).

## 7. Consequences for the build steps

These steps follow step 1 of the migration plan (the sync service skeleton) and run after the Bitcoin steps. Each is
one pull request; Spark stays off until the owner switches it on.

| Step | Repository        | Content                                                                                                                                                                                                                                                                |
| ---- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1   | wallet-api        | Tables `spark_session`, `spark_sign_request`, `spark_payment`, `spark_receive_request`, `spark_send_request`; routes for the device (sign requests by long-poll, answers, balance, history, receive, send), database only, behind `families.spark`                     |
| S2   | wallet-api (sync) | Spark job in the sync service: the SDK in server mode with Postgres storage, the signer proxies, sync and claim while a device session is live, client-signed sends, own chain data as chain service, prices from `price_quote`, the LNURL client with the SSRF checks |
| S3   | packages          | The device signer of `@dfx.swiss/wallet`: `defaultExternalSigners`, the checks of section 6, the wallet-api client; the on-device `SparkWallet` of #275 is replaced. A test proves that the device opens no connection other than wallet-api                           |
| S4   | packages, app     | `useSparkWallet` and the Spark screens of the app                                                                                                                                                                                                                      |
| S5   | DFXServer/server  | Breez API key and Spark settings for the sync container only                                                                                                                                                                                                           |
| S6   | wallet-api        | Switching on in `stg.ts` and `prd.ts` together, then the live STG test before the owner's merge into `main`, both only after the owner's decision                                                                                                                      |

The measurement of section 4 that is still open is part of S2's acceptance: a transfer and its claim over the database
path with the device delay of the target.

**What S2 delivers (wallet-api#38) and what stays open before Spark is switched on.** S2 is stricter than the row
above in three points, on purpose:

- **Chain service:** tip and fee rates from `btc_chain_tip` and `btc_fee_estimate` (DFX's Electrum through the Bitcoin
  part of the sync service), not from an Esplora server; address and transaction lookups and broadcasts are refused,
  so Spark's on-chain deposits and withdrawals stay off. Switching them on needs those lookups served from the sync
  service's own Electrum first.
- **LNURL and Lightning addresses:** refused as send destinations (wallet-api accepts a Spark address or a BOLT11
  invoice only), and the SDK's LNURL client refuses every call. A resolver with the SSRF checks in the sync service is
  open; until then a Lightning address can be paid only with a BOLT11 invoice obtained for it first.
- **Prices:** the SDK's fiat service refuses every call; fiat rates for Spark from `price_quote` are open.

These open items, and the measurement above, block switching Spark on; they do not block merging S2 while Spark is off.

## 8. Reproducing the measurements

- `spark-spike/latency-probe.mjs`: `DELAY_MS=<ms> [SERVER=1] node latency-probe.mjs` connects a fresh regtest wallet
  through delayed JSON signer proxies, syncs and creates a BOLT11 invoice; it prints the timings and every signer call.
- `spark-spike/transfer-probe.mjs`: needs two regtest wallets `A` and `B`, with `A` funded from the Lightspark regtest
  faucet (a person has to use it). It claims the funding, sends 1000 sats from `A` to `B` through
  `buildUnsignedTransferPackage` / device signature / `publishSignedTransferPackage`, and lets `B` claim, all with
  delayed signer calls.

Both run with `npm i @breeztech/breez-sdk-spark@0.27.2 bip39` and Node 22 or later; they use regtest only and need no
API key.

## 9. Binding a Spark identity to an account

The sync service treats the identity of a session as the wallet's: it opens the SDK instance on it (its storage tenant
and its cached operator session) and stores what the SDK reports under the session's account. So wallet-api binds an
identity to an account only when the device proves that it holds the identity key, and an identity has at most one
open session across all accounts (`UQ_spark_session_open_identity`, migration `1798360000000-SparkIdentityProof`). The
sync service also opens at most one instance per identity. The sync service pins Breez SDK `0.28.3` or later: from that
version on the SDK's Postgres storage keeps each wallet with a remote signer under its own identity (see
[sync-service.md](sync-service.md), Spark).

**Client contract.** Before `PUT /v1/wallet/addresses` with chain `spark`, and before every `PUT /v1/wallet/spark/session`:

1. `POST /v1/wallet/spark/identity-challenge` with `{ "identityPublicKey": "<33-byte compressed key, hex>",
"purpose": "address" | "session" }`. The answer (201) is `{ purpose, identityPublicKey, challenge, message,
expiresAt }`: `challenge` is 32 random bytes in hex, valid for 120 s. An account has one challenge per purpose; a new
   one replaces the old one.
2. The device checks that `message` is exactly these five lines, joined with `\n` and without a final line end, and
   that every value is its own (its account, the purpose of the step it is in, its identity key):

   ```text
   DFX wallet: prove Spark identity
   purpose: <address|session>
   account: <wallet account id>
   identity: <identity public key, lower-case hex>
   challenge: <challenge>
   ```

   Then it signs the UTF-8 bytes with its Spark signer's `signMessage` (`ExternalSparkSigner.signMessage` of
   `defaultExternalSigners`, the identity key): ECDSA secp256k1 over SHA-256 of the message, 64 bytes `r || s`. The
   device signs this format only here, in its own foreground flow, as the answer to a challenge it fetched itself for
   its own account in step 1. It never signs it as the answer to a sign request (`GET /v1/wallet/spark/sign-requests`):
   no sign request may yield a signature that verifies as a proof, because it could bind the device's identity to
   another account (domain separation, section 6.2). The device therefore refuses, as a sign request:

   - `signMessage` and `signAuthenticationChallenge` whose bytes contain the title `DFX wallet: prove Spark identity`,
     and `prepareStaticDepositClaim`, `startStaticDepositRefund` and `startWatchtowerExitRecovery` whose
     `userStatement` contains it: all five sign the given bytes with the identity key, ECDSA over SHA-256, the scheme
     of the proof. The device also refuses any of these five whose bytes are not a `Uint8Array` or an array of integers
     0 to 255 (for example an array-like object), because it cannot check them for the title;
   - the Breez signer's `signEcdsa`, `signEcdsaRecoverable` and `signHashSchnorr` on any path that is not a primitive
     string in the strict form `[m/]<index>[']/…` (an optional `m/`, then one or more child numbers separated by `/`,
     each digits without sign or leading zero and at most 2^31 - 1, hardened by `'` or `h`; no whitespace, no BOM, no
     empty segment): the Breez signer's root is the identity key, so on the root they would sign any given digest with
     it, also the SHA-256 of a proof message, and `""`, `m`, `m/` and values that are no string (an empty array, empty
     bytes) may all be read as the root. SDK 0.28.3 sends the text of a `DerivationPath`, which `bitcoin` 0.32.8 writes
     without `m/` (`1220588449'/0'/0'/0/0`) and the root as `""`. The device applies the same strict check as the proxy
     signer (`isChildKeyPath` in `src/sync/spark/sign-bridge.ts`).

   The sync service's proxy signer refuses the same requests itself and writes no sign request for them. It first
   copies the arguments once into plain data (`plainSignerArgs`), reading every property as a descriptor, so no getter
   runs: a `Uint8Array`, also a subclass such as `Buffer`, becomes a fresh plain `Uint8Array` of its bytes; an array,
   also a subclass, that owns nothing but its index elements and `length`, a fresh plain array of its indices; a plain
   object (prototype `Object.prototype` or null) a fresh object of its own enumerable string-keyed properties, and its
   non-enumerable and symbol-keyed members are dropped. Refused as `not-plain`, before any other check: a Proxy; an
   array with any other own property, also a non-enumerable or symbol-keyed one (an own `map` or `toJSON`, a
   `__proto__` key, a getter); a getter or setter, a function or symbol among the values copied; an object of another
   class; a cycle; and an own `__proto__` key of an object. It checks this copy and writes exactly this copy into
   the sign request, so the bytes it checked are the bytes the request carries. The device checks the bytes of the
   request it reads, which are plain JSON, and signs those. Of the other
   methods (SDK 0.28.3, `SparkSignerAdapter`), `prepareTransfer` signs with the identity key in the proof's scheme,
   but only over `leaf_id || transfer_id || secret_cipher`, which ends with a cipher the device makes of a fresh random
   key, and over a tagged hash of the transfer: neither can equal a proof text. `signSparkInvoice` and
   `prepareTokenTransaction` sign with the identity key only in Schnorr form, which no proof accepts. All other methods
   sign with leaf, static-deposit or FROST keys.

3. The device sends `challenge` and `signature` (hex, 128 characters) with the request: in the body of
   `PUT /v1/wallet/addresses` next to `chain` and `address`, or of `PUT /v1/wallet/spark/session` next to
   `identityPublicKey`.

wallet-api takes the challenge from the database (it can be used once, also when the proof fails), checks that it was
issued for this account, purpose and identity and has not expired, and verifies the signature locally. No endpoint
reaches anything but the database. Errors: 400 `SparkIdentityProofRequired` without `challenge` or without
`signature` (both routes accept the request without them, so this code comes back rather than a validation error), 403
`SparkIdentityProofInvalid` for a proof that does not hold, 409 `SparkIdentityInUse` when another account holds a live
session on the identity (a session of another account that has not been seen for 60 s is ended instead).
