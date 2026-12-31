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
  "Only the sync service" compares it with wallet-api, the DFX Web Wallet and the app, the programs the architecture
  rule covers; the self-hosted LNURL server of the Lightning address is a separate program outside that scope and
  talks to the SSP and Breez itself ([lightning-address.md](lightning-address.md), section 1).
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
  round trip for public data a device has answered once. A leaf key is a function of the identity and the leaf id
  alone: the SDK's signer (`spark_signer_adapter.rs`, `signing_path`) reads only `id` of its argument and derives the
  key at `<account master>/1'/<first four bytes of SHA-256 of the id, mod 2^31>'`, under the account master whose
  `0'` child is the identity key. The cache therefore has two levels: a map per wallet instance, and the table
  `spark_leaf_key` of the sync service, by wallet account, identity public key of the session and leaf id
  (`spark-leaf-key-store.ts`, migration `1799450000000-SparkLeafKey`), which outlives a restart of the sync service
  and a reopen of the wallet. It stores the device's answer in its wire form, only an answer that is a compressed
  secp256k1 key, never a refusal or a timeout; a missing, malformed or unreadable row asks the device, and a failed
  write is logged and changes nothing. The job `spark.purge` deletes a row 30 days after it was stored, so rows of
  leaves the wallet no longer holds do not grow without limit; a leaf still held is asked for once more. That leaves the operator authentication (once per operator session; sessions are cached
  by the SDK's session store) and the real signing calls.
- A claim asks for the public key of every leaf it brings, one after the other (`sign_claim_refunds`,
  `spark/src/services/transfer.rs`), right after its `prepareClaim`, which names the same leaves (`nodeId`, the id
  `get_public_key_for_leaf` takes). The proxy therefore asks the device for the keys it does not know yet as soon as
  the `prepareClaim` row is written, in the job of that claim, in rounds of at most 19: the claim and its first round
  fit into one poll of the device when the device sees them together, and further keys follow in later rounds
  ([sync-service.md](sync-service.md), Spark, "Signers").
- Target per device round trip: ≤ 1 s (long-poll on the database with `LISTEN`, as for lookups in the migration plan).
  Today two waits of wallet-api read the database every 250 ms instead: the device's long poll for sign requests
  (`GET /v1/wallet/spark/sign-requests`) and the watch of the waiting sends (`GET /v1/wallet/spark/send/:id`). Both are
  a defect against the hard rule
  ([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)). The
  wait of the sync service for the device's answer is not one of them: the `NOTIFY` of the answer (`spark_sign_answer`)
  wakes it, and a read every second is its fallback.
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
  the sync service, not to wallet-api, and it is not used: while a device session is live, the sync service follows the
  event stream of the operators, an outbound connection that names every transfer of the wallet
  ([sync-service.md](sync-service.md), "Events of the operators"), and confirms it with `syncWallet`. So an incoming
  payment reaches the sync service as an event, as the hard rule on events asks
  ([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)), and
  the periodic sync stays only as the safety net.

The wallet's own Lightning address is described in [lightning-address.md](lightning-address.md).

## 6. What the device can check before it signs

**Answer: the device signs nothing that moves funds for a payment the user did not confirm. It signs a FROST share
only for a refund transaction it built itself, from data it checked; what the sync service hands over is data the
device checks again (6.3). What remains to be trusted is listed in 6.5.**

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
4. `amountSat + feeSat` is exactly what the user confirmed.
5. The leaves of the package are worth exactly `amountSat + feeSat`, by the values in their node transactions, which
   the device reads from the sign context of the send (`signContext`, 6.3) and whose hashes it then signs. A value
   that is not the leaf's gives a hash no output accepts.
6. One package per confirmation: a yes of the user signs one package, and the device rebuilds the refunds of its
   leaves itself, to the confirmed receiver or, for Lightning, to the HTLC of the payment hash of the confirmed
   invoice.

A package that needs a leaf swap first is not built before the user confirmed (6.4).

### 6.2 Background signing: policy per method

Each sign request row carries the job that caused it (`address`, `claim`, `receive`, `send:<id>`, `session`). The job
`address` ([lightning-address.md](lightning-address.md), section 4) allows only `signMessage`, and only with exactly the
register message of the Lightning-address row the job names. For the other jobs the device answers by this table and
refuses everything else. In the job of a send the user has not confirmed it answers only the two public-key methods;
`send` below means a send the user confirmed on this device:

| Method                                                                     | Allowed when                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `signAuthenticationChallenge`                                              | job `session`, and only for a login challenge: the bytes must be a `spark_authn.Challenge` of a Spark operator or an `ssp_authn.ProtectedChallenge` of the SSP in its one encoding, issued to this wallet's identity public key, with a timestamp of now ("The login challenge" below). The call signs the bytes it is given with the identity key, so everything else is refused, by the device and, without a sign request, by the sync service's proxy signer (`login-challenge`, `login-identity`, `login-stale`). Bytes with the identity-proof title (section 9) and the forms of an LNURL server message (the `signMessage` row) are refused under their own codes before that (`identity-proof`, `lnurl-message`); none of them is a login challenge either. A login opens an operator or SSP session, which cannot move funds without the transfer signatures below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `prepareClaim`                                                             | job `claim`, and a confirmed `send` (the leaf swap of a send ends with the claim of the leaves that come back, 6.4). The request must name exactly the pinned operators and threshold ("The claim message" below), no leaf the device knows the wallet to hold, and it must carry the sign context of exactly its leaves (purpose `claim`, 6.3), from which the device builds refunds that pay the wallet's own key of each leaf: a claim only moves leaves to keys of this wallet. The proxy signer writes the request only together with its context (`sign-context` otherwise, without a sign request)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prepareLightningReceive`                                                  | job `receive`, bound to a receive request the user started                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `prepareTransfer`                                                          | as a sign request only for a leaf swap inside a send the user confirmed: the receiver is the pinned SSP identity, the operators are the pinned set, once per confirmation, with the sign context of exactly its leaves (purpose `swap`, 6.3), for leaves worth at most 1,000,000 sats that the confirmed total needs (6.4). In every other job it is refused, so the SDK's leaf optimization outside a payment gets no signature. The transfer of the payment itself is no sign request: the device signs `package.prepareTransfer` of the confirmed send (6.1). The sync service asks for a swap only after the device stored the user's confirmation (`POST send/:id/confirm`), never while it prepares a send                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `signFrost`, `signLeafRefundSpend`                                         | `signFrost`: never in the job `session`, and only for a hash the device computed itself in the same job, each hash once. The device takes no hash from a request: it rebuilds the refund transactions of the leaves of the `prepareTransfer`, `prepareClaim` or package it answered in that job from their sign context (6.3), byte for byte as SDK `0.28.3` builds them (cpfp, direct and direct-from-cpfp; plain to the confirmed receiver, to the pinned SSP for a swap, to the wallet's own key for a claim, or the HTLC of the confirmed invoice's payment hash), and signs a job only when its leaf, its 32 bytes and its verifying key are one of them; an adaptor only on the cpfp refund of a swap; `adaptorV2` and every derivation but `signingLeaf` are refused. So the device knows which transaction it co-signs. The operators still co-sign only what they validated themselves, and a user share alone signs nothing (6.5). `signLeafRefundSpend` is always refused: a plain signature of the leaf key over 32 bytes of the request (the refund fee ladder; the SDK keeps the anchored refund without it); the sync service's proxy signer writes no sign request for it (`never-signed`). A timelock renewal is signed only for transactions the device built from the renewal context of the `signFrost` itself, each staying with the wallet's own key (6.6). The sync service's proxy signer forwards the refunds of a call of the job as they come, and a renewal with its renewal context or not at all: the device decides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `signMessage`                                                              | only the signing payload of a claim package, and in the job `address` only its register message (end of this row). SDK `0.28.3` ends every claim of a transfer with an identity-key signature over a payload it builds outside the signer (`tag ‖ tag ‖ transfer id ‖ the key tweak package of each operator`, every part with its length; `src/sync/spark/claim-payload.ts`), and the operators refuse a claim without it, so nothing is received without it. Neither side signs a message it is given: the sync service's proxy signer builds the payload itself from the `prepareClaim` request and the device's answer and forwards a `signMessage` only when its bytes are exactly that, once per claim and in the job that prepared the claim (the exact rule and the bytes: "The claim message" below); the device builds it from its own answer and signs only that, in the job `claim` or a `send` of its own (whose leaf swap ends with a claim). The proxy signer keeps at most 16 such payloads per wallet, one per transfer, and forgets one when it is forwarded. Every other `signMessage` is refused by the proxy signer without a sign request (`sign-message`) and by the device (`policy`). The bytes are pinned on both sides by a vector captured from SDK `0.28.3` on a real claim (`test/sync/spark/fixtures/claim-payload.json` and `test/sync/spark/claim-payload.spec.ts` here, `spark-claim-payload.json` in `@dfx.swiss/wallet`). The SDK asks for one only for an LNURL server, which keeps a wallet's Lightning address; the sync service builds the SDK without one while the feature `lightningAddress` is off, and with the environment's own LNURL server while it is on (section 7). The messages such a server verifies are refused under their own code (`lnurl-message`), here and on every other call that signs caller-chosen bytes with the identity key: bytes that start with `breez-lnurl:`, and UTF-8 text in a form from before `breez-lnurl:v2` (`<name>-<timestamp>`, `unregister:<name>-<timestamp>`, `<identity>-<timestamp>`, `transfer:<name>-<to identity>`). The job `address` (above; [sync-service.md](sync-service.md), "Spark", the Lightning address) is the one exception: there `signMessage` is forwarded and signed only for exactly the register message of the job's row (its domain and name, the hash of `Pay to <name>@<domain>`, a timestamp within 600 seconds), any other bytes are refused as `lnurl-register`, and no claim payload is signed in it; never free text. A message with the identity-proof title `DFX wallet: prove Spark identity` (section 9) is always refused as a sign request: the device signs a proof only in its own flow (section 9) |
| `signSparkInvoice`                                                         | never. It is a BIP340 signature of the identity key over 32 bytes of the request, the operation of `prepareTokenTransaction`: the device cannot tell the hash of a Spark invoice from the hash of a token transaction, and no flow of the wallet needs it (a Spark-address receive answers the plain address without a signer call). The sync service's proxy signer writes no sign request for it (`never-signed`), nor for any other call of this table the device never signs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `prepareStaticDeposit`, `prepareStaticDepositClaim`, static-deposit refund | never (section 3). `prepareStaticDepositClaim` and `startStaticDepositRefund` sign their `userStatement` with the identity key in the scheme of the identity proof; the sync service's proxy signer refuses one whose statement contains the identity-proof title or is a message of an LNURL server under those codes, and every other one as `never-signed`, without a sign request                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| token methods, watchtower recovery                                         | never at first; a later feature has to bring its own rule. `startWatchtowerExitRecovery` signs its `userStatement` with the identity key in the scheme of the identity proof; the sync service's proxy signer refuses one whose statement contains the identity-proof title or is a message of an LNURL server under those codes, and every other one as `never-signed`, without a sign request. The token methods sign with the identity key only in Schnorr form; the proxy signer writes no sign request for them (`never-signed`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Breez signer                                                               | never at first; allow-list of paths, never the root (section 3). The root of the Breez signer is the Spark identity key, so `signEcdsa`, `signEcdsaRecoverable` and `signHashSchnorr` on the root would sign any digest with it, also the digest of an identity proof. `DerivationPath` of `bitcoin` 0.32 reads `""`, `m` and `m/` as the root, and a signer may read a path that is no string (an empty array, empty bytes) as the root too. Both the device and the sync service's proxy signer therefore sign with these three only when the path is a primitive string in the strict form: an optional `m/`, then one or more child numbers separated by `/` (digits without sign or leading zero, at most 2^31 - 1, optional `'` or `h`), with no whitespace, BOM or empty segment; everything else is refused (`identity-key` for the root, `not-path` otherwise; the proxy refuses arguments that are no plain data earlier, as `not-plain`, section 9). SDK 0.28.3 sends the text of a `DerivationPath`, which `bitcoin` 0.32.8 writes without `m/` (`1220588449'/…`, `1782705014'/…`, `44'/1237'/55'/0/0`, the root as `""`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

The device also never signs a DFX login text with a Spark key (`isDfxLoginText`, as today in `@dfx.swiss/wallet`).

#### The login challenge

`signAuthenticationChallenge` signs the bytes it is given with the identity key, ECDSA over SHA-256, so whoever chooses
the bytes chooses what the identity key signs. The rule, the same on the device and in the sync service's proxy signer
(`loginChallengeRefusal`, `src/sync/spark/login-challenge.ts`): the bytes are signed only when they are a login
challenge in one of the two forms below, byte for byte in the one encoding written out here, issued to the wallet's
identity public key, with a timestamp of now. Everything else is refused; the proxy writes no sign request for it.

SDK `0.28.3` calls the signer in exactly two places, and the two sign different messages:

- **A Spark operator** (`crates/spark/src/operator/rpc/auth.rs`): the SDK calls `get_challenge` with the identity
  public key, takes `protected_challenge.challenge` of the answer and signs its protobuf encoding, the message
  `spark_authn.Challenge` (`protos/spark_authn.proto` of buildonspark/spark, commit `467d3893`). The operator builds
  it in `GetChallenge` and verifies the signature over `proto.Marshal` of the same message
  (`so/grpc/spark_authn_server.go`); it refuses another version and a challenge older than its timeout (60 s).
- **The service provider** (`crates/spark/src/ssp/auth.rs`): the SDK decodes `protected_challenge` of the SSP's
  `get_challenge` answer (base64, URL-safe, no padding) and signs those bytes as they are, the message
  `ssp_authn.ProtectedChallenge` (`crates/spark/protos/ssp/ssp_authn.proto` of breez/spark-sdk, tag `0.28.3`; the SDK
  checks them in `crates/spark/src/ssp/challenge.rs` before it calls the signer).

Numbers are protobuf varints in their shortest form; `T` is the timestamp, 5 bytes today.

An operator challenge, `spark_authn.Challenge`, 72 bytes plus `T`:

| Bytes (hex)  | Field           | Value                                                                            |
| ------------ | --------------- | -------------------------------------------------------------------------------- |
| `08 01`      | 1, `version`    | the number 1                                                                     |
| `10` `T`     | 2, `timestamp`  | Unix time in seconds, at most 120 seconds from the signer's clock either way     |
| `1a 20` + 32 | 3, `nonce`      | 32 bytes of the operator's choice                                                |
| `22 21` + 33 | 4, `public_key` | the wallet's identity public key, compressed (first byte `02` or `03`), 33 bytes |

An SSP challenge, `ssp_authn.ProtectedChallenge`, 113 bytes plus `T`:

| Bytes (hex)     | Field                         | Value                                                                        |
| --------------- | ----------------------------- | ---------------------------------------------------------------------------- |
| `08 01`         | 1, `version`                  | the number 1                                                                 |
| `52` `L`        | 10, `challenge`               | `L`, one byte: the length of the next four rows (74 plus `T`)                |
| `08 01`         | 1, `version` of the challenge | the number 1                                                                 |
| `50` `T`        | 10, `timestamp`               | Unix time in seconds, at most 120 seconds from the signer's clock either way |
| `a2 01 20` + 32 | 20, `nonce`                   | 32 bytes of the SSP's choice                                                 |
| `f2 01 21` + 33 | 30, `public_key`              | the wallet's identity public key, compressed, 33 bytes                       |
| `a2 01 20` + 32 | 20, `server_hmac`             | 32 bytes of the SSP's choice (its HMAC over the challenge)                   |

The fields come in exactly this order, each once, with nothing before, between or after them. Refused as no login
challenge (`login-challenge`): another field, order, version or length, a number that is not in its shortest form or
is zero, a public key that is not compressed, a missing or an extra byte. Refused as `login-identity`: a challenge
issued to another public key than the wallet's (compared as its 33 bytes). Refused as `login-stale`: a timestamp more
than 120 seconds from the clock, earlier or later; the operators' own limit is 60 seconds, the rest is room for the
clocks. The proxy judges the time by the clock of the sync service, the device by its own.

What a dishonest sync service can still choose in bytes the identity key signs here is the nonce, 32 bytes, and in the
SSP form the HMAC, 32 more; the version, the timestamp within its window and the key are fixed. Such bytes begin with
`08 01` and name the wallet's own key, so they are no claim message (which begins with its tag), no identity proof, no
LNURL statement, no DFX login text and no payload of a transfer. A signed challenge opens a session of this wallet at
the operator or the SSP that issued it, and nothing else.

The forms are pinned by `test/sync/spark/login-challenge.spec.ts` against
`test/sync/spark/fixtures/login-challenge.json`: the four challenges SDK `0.28.3` asked its signer to sign at one login
on the hosted Spark regtest (three operators and the SSP, captured 2026-12-14 with a fresh wallet, no key and no
funds), and the two SSP challenges the SDK pins in its own source.

**Sign requests of the job `session`.** The sync service labels a request `session` in two cases: every
`signAuthenticationChallenge`, whatever work made the SDK log in, and any other signer call the SDK makes while no
piece of work runs, which is only the open of a wallet (`updateUserSettings`). In the capture above that open asked
for one operator login and nothing else; the three further logins came during the first sync (job `claim`) and were
labelled `session` as logins. In server mode the SDK does no work of its own between two pieces of work, so no
`signFrost` and no `signLeafRefundSpend` is issued under `session`: a sync runs as `claim`, also the one queued right
after the open, a receive as `receive`, a send as `send`. A device that refuses both in the job `session` refuses nothing the sync service asks for today.

#### The claim message

The rule of the sync service's proxy signer (`proxySigners`, `src/sync/spark/sign-bridge.ts`) for `signMessage`: it
forwards a `signMessage` only for the claim message it built itself from the `prepareClaim` request and the device's
answer to it, once per claim, and in the job `address` only the register message of the job's row (the `signMessage`
row above); it refuses everything else and writes no sign request for it: a message of an LNURL server as
`lnurl-message` (in the job `address` any other bytes as `lnurl-register`), every other one as `sign-message`.

**The bytes.** The message (`claimSigningPayload`, `src/sync/spark/claim-payload.ts`) is these fields in this order,
with nothing before, between or after them. Every number is 8 bytes, big-endian.

| Field                        | Bytes      | Value and source                                                                                                                                                          |
| ---------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. tag                       | 32         | a constant: SHA-256 of the words `spark`, `claim`, `signing payload`, each as its length (a number as above) and its UTF-8 bytes; hex `2c808446…b808de`                   |
| 2. tag                       | 32         | the same constant again                                                                                                                                                   |
| 3. length of the transfer id | 8          | the number 16                                                                                                                                                             |
| 4. transfer id               | 16         | `transferId` of the `prepareClaim` request, the first argument of the call the proxy forwarded: a UUID as lower-case text (`8-4-4-4-12` hex digits), here as its 16 bytes |
| 5. length of the count       | 8          | the number 8                                                                                                                                                              |
| 6. operator count            | 8          | the number of entries of `operatorPackages` in the device's answer                                                                                                        |
| 7. length of an identifier   | 8          | the number 64                                                                                                                                                             |
| 8. identifier                | 64         | `operatorIdentifier.bytes` of the entry, 32 bytes, as lower-case hex text                                                                                                 |
| 9. length of the package     | 8          | the number of bytes of field 10                                                                                                                                           |
| 10. package                  | as field 9 | `encryptedPackage` of the entry: the bytes the device answered, unchanged                                                                                                 |

Fields 7 to 10 come once per entry of `operatorPackages`, the entries sorted by their identifier (field 8), ascending.
A message with `n` operators is `104 + 80 n` bytes plus the bytes of the packages. There is no message, and so no
`signMessage`, for a request whose `transferId` is no such UUID, and for an answer without an operator package, with an
identifier that is not 32 bytes, with two packages of one operator, or with bytes that are no bytes (a `Uint8Array` or
an array of integers 0 to 255).

The message carries no network, no amount and no leaf. They are bound only through the transfer id, under which the
operators of one network hold the transfer with its leaves and values, and through the packages, which the device made
for exactly the leaves of its `prepareClaim` request. The proxy cannot check more than the bytes; the device checks its
own answer.

**The job.** A `prepareClaim` opens a message only when it was asked in a job that claims: `claim` (a sync) or `send`
(the leaf swap of that send, which ends with a claim). The message is forwarded only while the wallet's job is that
same job, kind and reference, as when the `prepareClaim` was asked; the sign request carries it. A `prepareClaim` of
the job `session` or `receive` opens none, and none is forwarded in them.

**Once.** A transfer has at most one open message, that of its newest `prepareClaim`: asking `prepareClaim` for a
transfer again drops the message of the earlier attempt at once, also when the device then refuses or does not answer.
That is intended: the SDK retries a failed claim up to five times and prepares it anew each time, so the message of
an earlier attempt belongs to a package the SDK has given up and is never asked for again; keeping it would leave a
second signable message for one transfer.
A message is used up when it is forwarded, whether the device signs it or not; the same bytes are refused afterwards
until a new `prepareClaim` of the transfer is answered. A wallet has at most 16 open messages (the oldest is dropped),
and they live only as long as its SDK instance. The device keeps the same bound of 16 open claims, keyed by transfer
id, and drops them when its session is released (`@dfx.swiss/wallet`). A message longer than the largest answer
wallet-api stores (`SPARK_LIMITS.maxAnswerBytes`) is not opened: it cannot come from an answer the endpoints accepted,
and the device bounds the message it signs the same way.

**Everything else.** The comparison is over the whole message, byte for byte: a message that only starts or ends with
the right bytes, one with a field changed, left out, added or reordered, the message of another transfer, of another
wallet or of an earlier attempt, and a second use are all refused, and a refusal uses nothing up.
`test/sync/spark/claim-signature-rule.spec.ts` pins each of these, and the bytes against a message captured from SDK
`0.28.3`.

**What the proxy does not check.** The transfer id, the leaves and the operators (`operatorRecipients`, `threshold`)
of a `prepareClaim` request come from the SDK, which has them from the operators; the proxy forwards them as they are
and checks none of them. It binds the message to the request and the answer it forwarded, not to the truth of either.
The check of the operators is the device's: it pins the operator set and the threshold of each network (on a local
network only a local build of `@dfx.swiss/wallet` takes them from its own configuration; `GET /v1/wallet/config` of
this service names no operators) and refuses
every `prepareClaim`, `prepareTransfer` and `prepareLightningReceive` whose `operatorRecipients` or `threshold`
deviate. So the packages of an answer, and with them the message, are only ever made for the pinned operators.

**What the signature allows.** With the signature of a claim message its holder, the sync service, can hand the
operators the claim package of that one transfer with exactly the key tweak packages the device made: the claim the
device prepared, to the keys the device chose for this wallet. It cannot be used for another transfer, for other
packages or for other operators, and handing it in twice is the same claim. It moves nothing out of the wallet.

**What the rule cannot protect against.** A sync service that does not ask for a claim, does not forward its message,
or does not hand in the signed package withholds or delays the claim: the transfer then stays pending at the operators
(section 5), and neither the proxy rule nor the device can force it through. The rule limits what is signed, not
whether a claim happens.

### 6.3 The sign context

A FROST job carries 32 bytes to sign and no transaction, so a device that signs the bytes of a request signs whatever
the sync service asks for. The device therefore signs a FROST share only for a hash it computed itself: it rebuilds
the refund transactions of the leaves a request names, byte for byte as SDK `0.28.3` builds them, and compares
(`@dfx.swiss/wallet`, README, "FROST rule"). The data of the leaves it needs for that comes from the sync service, as
the **sign context**. The device trusts none of it: it reads the context strictly (one shape, nothing corrected,
nothing ignored), every node and direct transaction must pay the script of the leaf's verifying key, and the hash it
computes commits to the outpoint, the value and the script of the output it spends, so a context that is false gives
hashes no existing output accepts. A context that is missing or unreadable makes the device refuse. Nothing in the
context is a check of the sync service; it only hands the data over as the SDK holds it
(`src/sync/spark/sign-context.ts`).

The fields, exactly as the device's decoder reads them (`decodeWalletSparkSignContext` of `@dfx.swiss/core`); hex is
lower case, and there is no other field:

| Field                     | Type                              | Source: the `TreeNode` of the leaf as SDK `0.28.3` holds it                                        |
| ------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------- |
| `purpose`                 | `'send'`, `'swap'` or `'claim'`   | what the leaves are for (below)                                                                    |
| `leaves`                  | 1 to 48 entries, each leaf once   | exactly the leaves the request names, in its order, no other                                       |
| `leaves[].leafId`         | string, 1 to 128 characters       | `id`: the id the leaf's signing key is derived from                                                |
| `leaves[].nodeTx`         | hex, at most 4096 bytes           | `node_tx`, raw (the consensus serialization, with the witness when an input has one)               |
| `leaves[].directTx`       | hex, at most 4096 bytes, optional | `direct_tx`, raw; the field is absent for a leaf without one                                       |
| `leaves[].refundSequence` | unsigned 32-bit number            | `refund_tx.input[0].sequence` as it is before the request: the timelock the new refunds count from |
| `leaves[].verifyingKey`   | hex, 33 bytes, compressed         | `verifying_public_key`                                                                             |

Where it travels, and where the leaf data comes from:

| Purpose | Travels as                                                                               | The leaves                                                   | Source of their data                                                                       |
| ------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `send`  | `signContext` of the send (`GET send/:id` and every other send route), next to `package` | the leaves of `package.prepareTransfer`                      | the SDK's leaf store                                                                       |
| `swap`  | `request.context` of a `prepareTransfer` sign request, next to `request.args`            | the leaves the swap gives to the service provider            | the SDK's leaf store                                                                       |
| `claim` | `request.context` of a `prepareClaim` sign request, next to `request.args`               | the leaves the claim brings to the wallet (`nodeId` of each) | the coordinator of the wallet's operators, asked for the pending transfer ("Claims" below) |

A `signFrost` request carries no context, but for a renewal (6.6): the device signs a FROST job only when its hash is
one it computed from the context of the `prepareTransfer`, `prepareClaim` or package of the same job, or from the
renewal context of that `signFrost` itself. The endpoints hand the context through
unchanged: `sign_context` of `spark_send_request` (migration `1799390000000-SparkSendSignContext`; only the sync
service writes it) and `request` of `spark_sign_request`.

**The SDK's leaf store.** SDK `0.28.3` gives a leaf's transactions to nobody: its signer interface names leaves by id
only (`ExternalTransferLeafInput`, `ExternalClaimLeafInput`: the binding drops the `TreeNode` the Rust request
holds), and no call of `BreezSdk` answers one. The wallet's own leaves are in the SDK's own storage, though, and with
Postgres storage that is a table the sync service can read: `brz_tree_leaves`, one row per leaf and tenant, with the
serialized `TreeNode` as JSON in `data` (the SDK's `postgres-tree-store`). `PostgresLeafStore` reads the rows of the
leaves a request names, of the wallet's own tenant (the identity key as bytes), over a connection of its own to the
storage database, and `rawTransaction` writes the stored transactions (the JSON of `bitcoin` 0.32's `Transaction`) as
their consensus bytes. Three things follow:

- The table is the SDK's storage, not an interface. An SDK update can change it; the reader then finds no readable
  node, no context is handed over, and the send ends `sign-context`. It fails closed, on both sides.
- With `SPARK_STORAGE` as a directory the SDK keeps its leaves in a file this service does not read: every send ends
  `sign-context`. Sending needs the Postgres storage.
- The stored form is the JSON of the SDK's `TreeNode` (`crates/spark/src/tree/mod.rs`, serialized human-readable
  and stored with `JSON.stringify`). It is pinned by leaves captured from a wallet
  (`test/sync/spark/fixtures/claim-leaves-live.json`): for each of them the stored node transaction, written as
  consensus bytes, equals the raw bytes the operator sends. A wrong reading would give bytes the device rejects
  (`leaf-script`, or hashes that fit nothing), never a signature.

**A request without a context is not written.** With its context source the proxy signer writes a `prepareTransfer`
or a `prepareClaim` as a sign request only together with the context of exactly its leaves. When there is none to hand
over (a leaf without a readable node, leaves it cannot read from the request, no source), it refuses the call itself
(`sign-context`), before a sign request exists: the device would refuse the request anyway, and so nobody is asked
to. A send ends `failed` with the error code `sign-context`; a sync that could not claim leaves the wallet `ready`
with `claim-sign-context`, as for the size refusals ([sync-service.md](sync-service.md), "Leaf cap").

**The value of a package.** The device signs only a package whose leaves are worth exactly `amountSat + feeSat`, by
the values in the node transactions whose hashes it signs. The sync service reads the same values from the stored
nodes and stores no package for which that does not hold (`package-value`); the device checks it again.

**Claims: the coordinator is asked.** The leaves of a claim are those of a pending transfer. The wallet does not
hold them yet, so they are not in the SDK's leaf store before the claim, and SDK `0.28.3` hands them to nothing
outside itself: it reads the transfer from the operators, keeps it in memory and calls `prepareClaim` with the leaf
ids. The sync service therefore asks for them where the SDK got them (`src/sync/spark/claim-leaves.ts`):

- **Whom.** The coordinator of the operators the SDK instance is built with: `sparkConfig.coordinatorIdentifier` and
  `signingOperators` of the SDK configuration (`sparkSdkConfig`), the same set the instance talks to. No address
  comes from anywhere else.
- **What.** `spark.SparkService/query_all_transfers` with a `TransferFilter` of the transfer id of the
  `prepareClaim` request, the network, and the wallet as sender or receiver: the call and the filter of the SDK's own
  `query_transfer`. It is made once per `prepareClaim`, in whatever job asks: a sync (`claim`), or a send, whose leaf
  swap ends with the claim of the leaves that come back.
- **How.** gRPC-web over `fetch` (`application/grpc-web+proto`), the SDK's own transport in Node; no redirect is
  followed, the answer has ten seconds and at most one megabyte.
- **With which right.** The operator session of that wallet's SDK instance: the token the SDK stored in
  `brz_sessions` of its Postgres storage after the device signed the coordinator's login challenge, sent as the
  `authorization` header as the SDK sends it. The sync service has no credential of its own and makes no login of its
  own; without a session that has not run out it asks nobody (the SDK logs in again with its next call, and the next
  sync claims). Nothing is written.
- **The mapping.** Of each `TransferLeaf`: `leaf.id` is `leafId`, `leaf.node_tx` is `nodeTx` and `leaf.direct_tx`
  is `directTx` (raw bytes as they come; absent when empty), `leaf.verifying_public_key` is `verifyingKey`, and
  `refundSequence` is the sequence of input 0 of `intermediate_refund_tx`, the refund the sender signed to the
  receiver, which is the refund the SDK's claim counts from. The context names exactly the leaves of the request, in
  its order.

When the leaves cannot be read (no session, no answer, an answer that is no answer of this call, a leaf the answer
does not name), there is no context, the `prepareClaim` is refused before a sign request is written
(`sign-context`), the reason is logged as a short code, and the transfer stays pending for the next sync. With
`SPARK_STORAGE` as a directory there is no session to read, so nothing is claimed, as nothing is sent.

**Whether a transfer waits** is asked in the same way: of the same coordinator, over the same transport and with the
same session, but with `spark.SparkService/query_pending_transfers` and a `TransferFilter` of the wallet as receiver, the
network and a page of ten. It is the query with which the SDK's own claim finds its transfers
(`query_claimable_receiver_transfers`). Of the answer only the id, the type and the creation time of each transfer are
read; a counter swap of at most 300 seconds is left out, as the SDK's sync does not claim it. The answer has five
seconds and counts only with the gRPC status 0. The operators answer this call also without a valid session, then without the transfers of a wallet in
private mode, so an empty answer is no proof that nothing waits. When the calls are made, and what follows from an
answer, is in [sync-service.md](sync-service.md), "Checks for incoming transfers".

**Measured against real operators** (2026-12-15, section 8): on a local Spark
network of three operators, a service provider and two Lightning nodes, with the device package
(`@dfx.swiss/wallet`, `SparkDeviceSession`) as the signer of the wallet. An incoming Spark transfer (one leaf) and an
incoming Lightning payment (six leaves) were claimed with the `claim` context, and a send that needed a leaf swap
went through the confirmation, the swap (`swap` context of one leaf), the claim of the fifteen leaves that came back
(`claim` context, in the job of the send) and the package (`send` context of nine leaves) to a paid invoice. The
device answered all 39 sign requests and refused none, so every hash it was asked to sign was one it had computed
from these contexts. The answers of the coordinator and the stored leaves of that run are the fixture
`test/sync/spark/fixtures/claim-leaves-live.json`; `claim-leaves-live.spec.ts` checks that the raw node transaction
the operator sends is, byte for byte, the stored JSON of the same leaf written as consensus bytes. Not covered by the
run: a leaf with a direct transaction (the operators of that network send none), the hosted operators, and mainnet.

### 6.4 The leaf swap after the confirmation

When the wallet's leaves do not add up to amount plus fee, SDK `0.28.3` answers `buildUnsignedTransferPackage` with a
`swap` package first: a transfer of leaves to the service provider (SSP), which sends leaves of the same total back
in the denominations the payment needs. The device answers the `prepareTransfer` of a swap only inside a send the
user confirmed, once per confirmation, for leaves worth at most 1,000,000 sats that the confirmed total needs. So the
swap cannot run while a send is prepared; it follows the user's yes:

1. **Prepare.** The sync service builds the package. A `transfer` package is stored as before, with its sign context
   (`prepared`, `package`, `signContext`). For a `swap` package nothing is signed or published: the send is stored
   `prepared` **without a package**, with `amountSat`, `feeSat` and `swap: { sats, confirmedAt: null }`, where `sats`
   is the value of the leaves the swap gives away.
2. **The user confirms** amount, fee and the swap. The device then binds the send (its own rule) and calls
   `POST /v1/wallet/spark/send/:id/confirm` (with `confirmation` while the feature `transactionPasskeyConfirmation`
   is on, README.md, "Spark sends"; else no body). The route only writes the database: `confirmed_at` of the send,
   once (with the confirmation of the send while the feature is on), and a notification for the sync service.
3. **The swap.** The sync service takes the confirmation (`swap_started_at`; a confirmation is taken once, whatever
   happens next) and, while amount and fee are still the confirmed ones, carries out the swap package it kept from the
   prepare (`swap_package`, migration `1799430000000-SparkSwapPackage`) when its leaves are still held, worth exactly
   the confirmed value to swap and still a swap the device takes (logged as `plan` `kept`). Without a kept package (a
   send prepared before it was kept) or with one that no longer holds, it builds the swap anew, with the leaves the
   total does not need taken out, and carries it out only when it gives away exactly the confirmed value (`built`; its
   leaves may be others of that value). Otherwise (amount or fee changed, the swap built anew is worth another value,
   or it cannot be asked for; logged reasons `amount`, `fee`, `leaves`, `swap-cap`, `leaf-limit`, `sign-context`)
   nothing is signed and the send is offered anew (README.md, "Leaf
   swap after the confirmation"). The device signs the swap as a sign request of the send
   (`prepareTransfer`, job `send`, with the `swap` context); the SDK publishes it and claims the leaves that come
   back (`prepareClaim` with the `claim` context, `signFrost`, `signMessage`, all in the job of the send).
4. **The package.** The package is built again and must now be the `transfer` package with the confirmed amount and
   fee. It is stored with its `send` context and a lifetime of its own; the send is `prepared` with `package` and
   `swap.confirmedAt` set. The device checks it like any package and signs it (`POST send/:id/signature`): one
   package per confirmation.

**Which leaves are swapped.** The SDK names the leaves of a swap in the order of its store until they reach the
total (`select_leaves_by_minimum_amount`), which often includes small leaves the larger ones make unnecessary; the
device refuses such a swap (`swap-not-minimal`: without its smallest leaf the set must not reach the confirmed
total). The sync service therefore takes the leaves the total does not need out of the swap package, smallest first
(`minimalSwapLeaves`), before the value is shown and before the swap is signed; the SDK publishes a swap by the
leaves its package names. A swap that still gives away more than 1,000,000 sats (one large leaf) is not asked for.
Taking leaves out of the SDK's package is done on the package's public data. In the run against a local network
(6.3) the SDK named leaves worth more than the swap needed, the sync service asked for a swap of one leaf of 16,384
sats, and the service provider and the operators carried it out.

**States of a send, and what ends it.** No status was added: a send that waits for its swap is `prepared` without a
package.

| State                                         | `status`   | `package` | `swap`                        | Next                                                      |
| --------------------------------------------- | ---------- | --------- | ----------------------------- | --------------------------------------------------------- |
| waits for the user's confirmation of its swap | `prepared` | `null`    | `{ sats, confirmedAt: null }` | `confirm`, `refusal`, `renew`, or it runs out (`expired`) |
| confirmed, the swap is to run or runs         | `prepared` | `null`    | `{ sats, confirmedAt }`       | the sync service stores the package or fails the send     |
| swapped, the package waits for its signature  | `prepared` | set       | `{ sats, confirmedAt }`       | `signature`, `refusal`, `renew`, or it runs out           |
| no swap needed                                | `prepared` | set       | `null`                        | as before                                                 |

| Error code of a `failed` send                                        | When                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sign-context`                                                       | no leaf data to hand over for the package or the swap (6.3)                                                                                                                                                                                                                                                                                                                               |
| `package-value`                                                      | the leaves of the package are not worth exactly amount plus fee                                                                                                                                                                                                                                                                                                                           |
| `swap-cap`                                                           | the swap would give away more than 1,000,000 sats                                                                                                                                                                                                                                                                                                                                         |
| `swap-not-minimal`                                                   | the swap names a leaf the total does not need (cannot arise after the leaves were taken out; kept as the device's code)                                                                                                                                                                                                                                                                   |
| `swap-changed`                                                       | after the confirmed swap, the package has another amount or fee than the user confirmed. Before the swap a send that is no longer the confirmed one is offered anew instead (renewed, nothing signed); the swap carried out is the one kept from the prepare, or one built anew of exactly the confirmed value                                                                            |
| `swap-incomplete`                                                    | after its one swap the leaves still do not add up; no second swap                                                                                                                                                                                                                                                                                                                         |
| `swap-interrupted`                                                   | the swap did not run to its end and its outcome is unknown: the publish of the signed swap failed (its error does not tell whether the leaves reached the service provider), or the sync service stopped between taking the confirmation and storing the package (set when the wallet opens again). Leaves that went to the service provider come back as a transfer the next sync claims |
| `leaf-limit`, `answer-too-large`, `signer-refused`, `signer-timeout` | as before, also for the swap's sign requests                                                                                                                                                                                                                                                                                                                                              |

**`POST /v1/wallet/spark/send/:id/confirm`** answers the send (201). 404 `SparkRequestNotFound`; 409
`SparkRequestClosed` for a send that is not `prepared` (or, while `transactionPasskeyConfirmation` is off, has neither
a swap nor a package); 410 `SparkRequestExpired` when the prepared send ran out before the confirmation arrived. A
prepared send with its package and no swap is answered as it is while the feature is off. Sent again for a confirmed
send it changes nothing and answers the send as it is, with or without its package by now. While the feature is on,
every prepared send needs it with `confirmation` (README.md, "Spark sends", the codes of the transaction
confirmation).

**What a retry does.** Every retry is by `clientRequestId` (`POST send` answers the same send in whatever state it
is) or by the routes of the send:

| Point                                               | A repeated request                                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST send` again, any state                        | the same send, nothing stored, nothing prepared twice                                                                                         |
| `confirm` again, before or after the swap           | the same send; `confirmed_at` is written once, the confirmation is taken once, so there is one swap                                           |
| the send ran out before `confirm`                   | 410; `renew` sends it back to `requested`, and the next swap needs a new confirmation (a renewal clears context, swap and confirmation)       |
| the send ran out or failed during or after the swap | the swap is not undone and not repeated for this confirmation; after `renew` (from `expired`) the leaves usually add up and no swap is needed |
| `signature` for a send without a package            | 409 `SparkRequestClosed`; nothing is stored                                                                                                   |
| `signature` again                                   | 409; a send is signed once and published once, as before                                                                                      |

No step pays twice: a swap moves the wallet's own value to the service provider and back, a confirmation is taken
for one swap, and the payment itself is still the one signed package of a send, published once.

### 6.5 What remains to be trusted

With the device-built hashes a dishonest sync service alone gets no signature that moves funds: every share signs a
refund the device built for the confirmed receiver, for the confirmed invoice or for the wallet itself, and every key
share goes to the pinned operators. What neither the device nor this service can check:

- **The operator threshold.** A user share alone signs nothing; the operators hold their half of every leaf key. The
  sync service together with the pinned threshold of operators (and a receiver) can move any leaf. This is the trust
  of Spark itself and holds for every client.
- **The service provider, for the value of a swap.** Inside a confirmed send that needs a leaf swap, the sync
  service and the service provider together can keep what the swap gives away: at most 1,000,000 sats, and no leaf
  the payment does not need. The operators do not compare the two values of a swap.
- **The server holds an operator session.** The device signs the login challenges of the operators and the service
  provider for the sync service. With that session the server reads the wallet's leaves and transfers (privacy; the sync service does so itself
  for the leaves of a claim, 6.3),
  can cancel pending transfers of the wallet and can change its wallet settings (private mode); it moves no funds
  without the signatures above.
- **Fake receipts and refusal of service.** Balances, the history and the state of a send are the server's word. A
  forged claim costs nothing (its refunds pay the wallet itself) but can show a receipt that did not happen, and the
  server can refuse to prepare, swap, publish or claim.
- **An SDK update.** The rebuild is byte-exact. When an update of the SDK or the operators changes a refund
  transaction by one byte, or the stored form of a leaf, the device computes other hashes, or gets no context, and
  refuses every share until both sides follow: it fails closed, and nothing is received or sent meanwhile.

### 6.6 Renewals

SDK `0.28.3` renews a leaf whose timelocks run low (`crates/spark/src/services/timelock_manager.rs`): after a claim,
during a sync, and for a leaf that came back from a failed Lightning payment. A renewal moves no value to anyone; it
replaces the leaf's transactions by ones with fresh timelocks under the same keys. Both sides are built (owner decision
D of 2026-12-15): the device signs a renewal only when it built every transaction of it itself and each stays with
the wallet's own key (`@dfx.swiss/wallet`, README, "Renewal rule"), and the sync service hands it the context it
builds from ("What the proxy hands over" below). The design that led there follows.

**What a renewal signs.** Only `signFrost`, no `prepareTransfer` and no `prepareClaim`; each job carries the leaf's
derivation (`signingLeaf`), a hash and a verifying key, and the signed transactions go to the operators'
`renew_leaf`. That call has three kinds, and the SDK has a fourth arm that re-signs the refunds only
(`RenewalArm`, `timelock_manager.rs`):

| Kind (`renew_leaf` result)                   | When (`RenewalArm::for_leaf`)                                      | Transactions the device would sign, each a FROST job                                                                                                       | Needs besides the leaf        |
| -------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| refund timelock (`RenewRefundTimelock`)      | the default: the refund's timelock is low                          | the node and direct node transaction again from the parent's output with a decremented timelock, then the refunds (cpfp, direct, direct-from-cpfp) on them | the parent's node transaction |
| node timelock (`RenewNodeTimelock`)          | the node transaction's timelock is low                             | a split node and its direct variant on the parent's output (timelock 0), the node and direct node transaction on the split node, then the three refunds    | the parent's node transaction |
| zero timelock (`RenewNodeZeroTimelock`)      | the node transaction's timelock is 0                               | a node and its direct variant on output 0 of the leaf's own node transaction, then the refunds on them                                                     | nothing                       |
| refund decrement (`DecrementRefundTimelock`) | a leaf that came back (a failed Lightning send), above a threshold | the refunds the leaf has, one interval lower; the node transactions stay                                                                                   | nothing                       |

Every new node transaction pays the script the spent output has (the leaf's verifying key), with the whole value
(the direct variant less the fee of 955 sats); every refund pays the wallet's own key of the leaf. No output goes to
another key (the SDK's own test: `a_renewal_pays_the_key_the_leaf_is_held_under`). With the fee ladder on, the
refund timelock kind also signs ladder rungs with `signLeafRefundSpend`, which the device refuses; the SDK treats the
ladder as optional.

**What the proxy hands over** (`src/sync/spark/sign-context.ts`, `renewContext`; read strictly by
`decodeWalletSparkRenewContext` of `@dfx.swiss/core`). A context on the `signFrost` request, the one `signFrost` that
carries one, as `request.context` next to `request.args`:

| Field                    | Type                                                  | Source                                                                                                                         |
| ------------------------ | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `purpose`                | `'renew'`                                             |                                                                                                                                |
| `leaves`                 | 1 to 48 entries, each leaf once                       | the leaves the FROST jobs name (`derivation.leafId.id`), in the order they first appear                                        |
| `leaves[]` fields of 6.3 | as in 6.3                                             | the stored `TreeNode` of the leaf (`brz_tree_leaves`), as it is before the renewal                                             |
| `leaves[].kind`          | `refund`, `node`, `zero` or `decrement`               | `RenewalArm::for_leaf` of the stored node (below)                                                                              |
| `leaves[].parentNodeTx`  | hex, at most 4096 bytes; only for `refund` and `node` | `node_tx` of the leaf's parent: the stored ancestor of the leaf (`brz_tree_ancestors`) whose id is the leaf's `parent_node_id` |

The kind is the SDK's, from the stored node, reading each timelock as the low 16 bits of its sequence as the SDK does
(`to_consensus_u32() as u16`): `decrement` for a leaf with `status` `Returned` whose refund timelock is above 300;
else `zero` for a node transaction at timelock 0; else `node` for one at 100 or below; else `refund`. The 35 leaves of
the device's vectors (`test/sync/spark/fixtures/spark-renewal-vectors.json`, made by the SDK crate at `0.28.3` and
copied unchanged from `@dfx.swiss/wallet`) get the SDK's kind and exactly the entry the device reads
(`sign-renewal-context.spec.ts`).

**Which `signFrost` is a renewal.** The proxy cannot see it from the call itself, so it recognises one by its leaves:
a `signFrost` whose FROST jobs all name a leaf, none of them a leaf a `prepareTransfer` or `prepareClaim` of the same
job named (a claim's leaves count as named until its `signMessage`, which ends the claim; the SDK renews the leaves it
claimed after it). The device signs a `signFrost` with a context only as a renewal and one without only as the
refunds of a call of its job, so the two never mix: the refunds of a swap or a claim travel without a context, a
renewal with one. A `signFrost` with leaves of both, or with a job that names no leaf, goes as it comes, and the
device decides. A renewal is asked for only in a sync (`claim`) or a send, the jobs the device signs one in;
elsewhere it is refused without a sign request (`renew-job`).

**When there is no context.** A leaf that is not in the store, or a `refund` or `node` leaf whose parent is not in
it, gets no context, and the renewal is refused without a sign request (`renew-context`). The SDK renews the outputs
of a swap and the leaves of a claim before it stores them, and fetches a parent it has not stored from the operators;
such a renewal is refused. Neither refusal ends a job or shows in the wallet state: the SDK keeps a leaf it could not
renew and tries again with a later sync, by then from the store. A leaf whose parent the store never holds is not
renewed by this service; it stays the wallet's leaf (not lost) and is renewed once the SDK has stored its chain.

**What the device would rebuild and compare.** For every leaf of the context it builds, from the bytes alone, the
transactions of the stated kind with the builders it has for refunds (`buildSparkTx`; the node builders are the same
transaction with another input and sequence) and checks, before it signs one hash:

- the spent output's script is the taproot script of the leaf's verifying key, as in 6.3;
- every new node transaction pays exactly that same script and the spent value (direct: less 955 sats);
- every refund pays the wallet's own key of the leaf, which the signer derives from the leaf id;
- the sequences only go down, by the SDK's steps, never to a timelock that would let an older transaction win;
- each hash is signed once, and a renewal is signed for a leaf the device knows the wallet to hold (the held-leaf
  memory of the claim rule), so a forged renewal cannot be used to sign for a leaf in flight.

No confirmation of the user is needed: every output stays under the keys the leaf is held under. A renewal that is
false in any byte gives hashes that fit no output.

**Effort** (working days, one person): device, the node builders and the four kinds with vectors from the SDK crate,
3; device, the rule (expected hashes of a renewal, held leaves, one signature per hash) and its dishonest-server
tests, 3; proxy, recognising a renewal and the context with the parent transaction from the leaf store, 2; an end to
end run against regtest, 1. Settled as built: the fee ladder (`signLeafRefundSpend`) stays refused for renewed
leaves as for every other leaf, and a leaf that came back from a failed Lightning send is renewed without the user
(the kind `decrement`; it is the wallet's own leaf).

## 7. Consequences for the build steps

These steps follow step 1 of the migration plan (the sync service skeleton) and run after the Bitcoin steps. Each is
one pull request; switching Spark on in an environment is a decision of the owner, made in a configuration pull request
of its own.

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

**No LNURL server (measured with SDK `0.28.3` on the hosted regtest).**
`defaultServerConfig('mainnet')` carries `lnurlDomain: 'breez.tips'`, Breez's hosted LNURL server; the regtest preset
carries none. With that domain in the config of a fresh regtest wallet, every `syncWallet` made one `signMessage` call,
its first signer call (a `breez-lnurl:v2` `metadata` statement of the identity), and one request to
`https://<domain>/lnurlpay/<identity>/metadata`, on a client of the SDK's own: the client given with `withLnurlClient`
was not called. Without a domain (the regtest preset, and the same with `lnurlDomain` set to `undefined`) there was no
`signMessage` and no such request: connect and two syncs made 16 `getIdentityPublicKey` and 5
`signAuthenticationChallenge` calls, nothing else, and reached only the Spark operators and the SSP. The sync service
therefore never builds the SDK with the default domain (`src/sync/spark/spark-sdk-build.ts`): while the feature
`lightningAddress` is off, `lnurlDomain` is unset on every network, so the SDK neither asks for that signature nor
calls such a server; while it is on, `lnurlDomain` is the environment's own LNURL server (`lnurlDomainOf`,
`src/sync/spark/spark-config.ts`). The proxy signer forwards a `signMessage` only as the signing
payload of a claim package (section 6.2), and in the job `address` only as the register message of the job's row
(`lnurlSignRefusal`, the `signMessage` row of the table in section 6): there any other `signMessage` is refused as
`lnurl-register`; in every other job, and on the other calls that sign caller-chosen bytes with the identity key, a
message of an LNURL server is refused as `lnurl-message`.

**What S2 delivers (wallet-api#38) and what stays open before Spark is switched on.** S2 is stricter than the row
above in three points, on purpose:

- **Chain service:** tip and fee rates from `btc_chain_tip` and `btc_fee_estimate` (DFX's Electrum through the Bitcoin
  part of the sync service), not from an Esplora server; address and transaction lookups and broadcasts are refused,
  so Spark's on-chain deposits and withdrawals stay off. Switching them on needs those lookups served from the sync
  service's own Electrum first.
- **LNURL and Lightning addresses: done after S2.** The SDK's LNURL client still refuses every call, and the
  `destination` of a send is still a Spark address or a BOLT11 invoice. Scan to pay ([spark-scan-to-pay.md](spark-scan-to-pay.md))
  adds the rest while the switch of the target is on (the feature `openCryptoPay` for an OpenCryptoPay link, the lookup
  `walletLookups.lnurl` for every other): the sync service resolves only a pay request of a host
  of the environment's fixed DFX list, on its public `lnurlp` routes, and follows its callback only on
  `/v1/lnurlp/cb/<id>` of the same origin (`src/sync/lnurl/`, no other host or path reachable), and a send takes the resolved invoice by `lookupId`. It never resolves a Lightning address: one of a
  listed host is refused (`hostNotAllowed`, the DFX API has no Lightning-address route), and a Lightning address or an
  LNURL-pay of any other host is fetched by the device itself (owner decision D2) and paid as the BOLT11 invoice it
  got ([spark-scan-to-pay.md](spark-scan-to-pay.md), section 4).
- **Prices: done.** Owner's decision of 2026-12-11: because wallet-api serves the rates from its own database, the item
  of the fiat rates for Spark (from `price_quote`) is done and does not block switching Spark on. The state
  behind it: the SDK's fiat service refuses every call, and no call of the sync service reaches it. In server mode SDK
  `0.28.3` calls the fiat service only from `listFiatRates` and `listFiatCurrencies` and from its cross-chain flows
  (bridging, cross-chain sends and receives; the SDK rejects a server-mode build with `crossChainConfig` set, and
  wallet-api accepts only Spark addresses and BOLT11 invoices). The sync service calls none of them
  (`test/sync/spark/spark-chain-service.spec.ts` fails when code under `src/` names `listFiatRates` or
  `listFiatCurrencies`). Measured on the hosted regtest with a fiat service that counts its calls: 0 calls during
  `getInfo`, `updateUserSettings`, `syncWallet`, `listPayments`, `receivePayment` (a BOLT11 invoice and a Spark
  address), `prepareSendPayment` and `buildUnsignedTransferPackage` (which ended with `insufficient funds`, the wallet
  being unfunded; a publish was not measured); `listFiatRates` and `listFiatCurrencies` made one call each. Fiat values
  of Spark amounts, which are satoshis, come from the endpoints out of `price_quote`: `GET /v1/wallet/prices` belongs
  to no wallet family and answers the price of 1 BTC in `chf`, `eur` and `usd`. A send amount in fiat is converted by the endpoint
  (`POST /v1/wallet/spark/send`, `amountFiat`) with the price of `price_quote`, once, and stored with the price used;
  the SDK only ever gets sats (README.md, "Spark sends").

The item still open above (the on-chain lookups of the chain service), and the transfer measurement, block switching
Spark on; they did not block merging S2 behind its switch. The fiat rates and the LNURL resolver are not among them any
more (owner's decision of 2026-12-11; scan to pay).

**The transfer measurement is still open and blocks switching Spark on:** a Spark transfer and its claim with delayed
`prepareTransfer`, `signFrost` and `prepareClaim` (section 4). It needs a regtest wallet that a person funds; the steps
are in section 8. With SDK `0.28.3` the probe runs up to that point: unfunded, `run` waits for the funding (297 s
measured) and ends with `insufficient funds`.

**After S2: request ids and renewals.** A send takes a request id of the device, so a request that is sent again
answers the same send, and a prepared send the device has not signed can be renewed when its package ran out
(`POST /v1/wallet/spark/send/:id/renew`); migration `1799380000000-SparkSendRenew` lets only an unsigned send go back
to `requested`, so a renewal never leads to a second publish (README.md, "Spark sends";
[sync-service.md](sync-service.md), "Renewed sends").

## 8. Reproducing the measurements

- `spark-spike/latency-probe.mjs`: `DELAY_MS=<ms> [SERVER=1] node latency-probe.mjs` connects a fresh regtest wallet
  through delayed JSON signer proxies, syncs and creates a BOLT11 invoice; it prints the timings and every signer call.
- `spark-spike/transfer-probe.mjs`: needs two regtest wallets `A` and `B`, with `A` funded from the Lightspark regtest
  faucet (a person has to use it). It claims the funding, sends 1000 sats from `A` to `B` through
  `buildUnsignedTransferPackage` / device signature / `publishSignedTransferPackage`, and lets `B` claim, all with
  delayed signer calls. This measurement is still open (section 7).

Both run with `npm i @breeztech/breez-sdk-spark@0.27.2 bip39` and Node 22 or later; they use regtest only and need no
API key.

The measurements of section 7 (the LNURL server) and of section 6.3 (the run against real operators: three operators, a
service provider, two Lightning nodes and one regtest chain, with the device package as the signer of the wallet under
test) were made with scripts that are not part of this repository; the fixture
`test/sync/spark/fixtures/claim-leaves-live.json` comes from that run.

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

   The proxy signer also refuses, without a sign request, every `signMessage` that is not the signing payload of a claim package
   (`sign-message`, section 6.2), and on all five calls bytes that are a message of an LNURL server (`lnurl-message`, section 6.2),
   except the one register message of the Lightning-address row in the job `address` (`spark.address`, section 6.2), which
   it forwards only with exactly that row's domain, name and description hash; any other bytes there are `lnurl-register`.

3. The device sends `challenge` and `signature` (hex, 128 characters) with the request: in the body of
   `PUT /v1/wallet/addresses` next to `chain` and `address`, or of `PUT /v1/wallet/spark/session` next to
   `identityPublicKey`.

wallet-api takes the challenge from the database (it can be used once, also when the proof fails), checks that it was
issued for this account, purpose and identity and has not expired, and verifies the signature locally. No endpoint
reaches anything but the database. Errors: 400 `SparkIdentityProofRequired` without `challenge` or without
`signature` (both routes accept the request without them, so this code comes back rather than a validation error), 403
`SparkIdentityProofInvalid` for a proof that does not hold, 409 `SparkIdentityInUse` when another account holds a live
session on the identity (a session of another account that has not been seen for 60 s is ended instead).
