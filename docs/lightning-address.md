# The wallet's own Lightning address

This document belongs to [architecture-rule.md](architecture-rule.md), [spark-spike.md](spark-spike.md) and
[sync-service.md](sync-service.md) (section "Spark", the Lightning address). It describes how a DFX Web Wallet account with
Spark gets a Lightning address `<name>@<address domain>`: who registers it, what the device signs, how the name is
made, and how the address reaches the wallet.

## 1. Overview

- **What it is.** Every DFX Web Wallet account with Spark gets one Lightning address. Its name is derived from the wallet's
  Spark identity public key and the address domain (section 5); the user never chooses it.
- **Who does what.** The sync service registers the name with the environment's LNURL server, Breez's LNURL server
  (`crates/breez-sdk/lnurl` of `breez/spark-sdk`), self-hosted with a database of its own (section 3). The device
  only signs the one register message of its own name (section 4). wallet-api only reads the result from its database
  (section 7). A payment to the address is received while the device is offline and claimed at its next session
  ([spark-spike.md](spark-spike.md), section 5).
- **The architecture rule.** [architecture-rule.md](architecture-rule.md) covers wallet-api, the DFX Web Wallet in
  `DFXswiss/packages` and the app. The LNURL server is a separate program outside that scope: it asks the Spark service
  provider (SSP) for the invoices of the wallets' identities under its own Spark identity and the Breez API key. It
  holds no wallet key, has no access to wallet-api's database and reaches neither wallet-api nor the device. Of a
  wallet it receives only what the sync service sends it to register (identity public key, name, domain and
  description); the sync service calling it is what rule 3 allows. Payers use its LNURL-pay paths.
- **Switches.** wallet-api's route, the job `spark.address` and the SDK's LNURL server client run only while all three
  are on in the environment's `src/config/environments/<env>.ts`: the family `walletFamilies.spark`, the network
  `Lightning` (`walletNetworks`, README.md, ["Wallet networks"](../README.md#wallet-networks)) and the feature
  `walletFeatures.lightningAddress`. While the family is off, the sync service loads no SDK at all; while the network
  or the feature is off, it builds the SDK without an LNURL server and registers nothing (section 3), and the route
  refuses (section 7). A name the LNURL server already holds stays registered there.
- **Scope.** Plain receive only: no Nostr zap receipts, no payment webhook, no way to give an address up and no LNURL
  QR code. The device refuses every LNURL message but the register (section 4).

## 2. Sources

- This repository: the sync service's `src/sync/spark/` (`spark-addresses.ts`, `spark-address-store.ts`,
  `lightning-address-name.ts`, `sign-bridge.ts`, `spark-config.ts`, `spark-sdk-build.ts`, `spark-module.ts`), wallet-api's
  `src/spark/spark-lightning-address.ts` and `src/spark/spark-lightning-address.controller.ts`, and migration
  `1799240000000-SparkLightningAddress`.
- The device: `@dfx.swiss/wallet` in `DFXswiss/packages`, `packages/wallet/src/spark/lightning-address.ts` and
  `packages/wallet/src/spark/device/spark-sign-policy.ts`.
- Breez SDK Spark and its LNURL server at the sync service's pin, `0.28.3` ([sync-service.md](sync-service.md), Spark).
  `test/sync/spark/lightning-address-register.db-spec.ts` registers a wallet against that server on regtest, reached
  as the sync service reaches it ([sync-service.md](sync-service.md), "Tests").

## 3. Who registers the name

**The sync service, with the SDK in server mode and the device's proxy signers.**

- **The call.** `registerLightningAddress({ username, description })` of the SDK. The SDK signs the register message
  with the identity key through the Spark signer's `signMessage`, which is the proxy signer of the sync service: the
  call becomes one sign request for the device (section 4). No operator call and no Breez signer call are involved.
- **One field for server and domain.** The SDK has a single setting for the LNURL server, `Config.lnurlDomain`. It is
  both the address the SDK calls and the domain every signed message names; there is no separate server URL. The
  server takes the domain from the `Host` header and verifies a signature only for that domain.
- **The setting.** `sparkSdkConfig` (`src/sync/spark/spark-sdk-build.ts`) always overwrites the default of the SDK's
  mainnet preset, Breez's hosted server `breez.tips`:
  - while `lightningAddress` or the network `Lightning` is off, `lnurlDomain` is unset (`walletsConfig` in
    `spark-module.ts`), so the SDK builds no LNURL server client: a sync neither reads payment metadata from such a
    server nor asks the device to sign for it (`test/sync/spark/spark-sdk-lnurl.spec.ts`);
  - while both are on, it is `http://<address domain>` (`lnurlDomainOf`, `spark-config.ts`), with the domain from
    `SPARK_LIGHTNING_ADDRESS_DOMAIN`. The SDK drops the scheme's default port, so it calls
    `http://<address domain>/lnurlpay/…` and signs `<address domain>`.
- **The internal route.** Only inside the sync service's container the address domain resolves to the LNURL server's
  private address (a host entry), `SPARK_LNURL_SERVER_ADDRESS`, which must be a private or loopback IP address. Nothing
  on that route rewrites `Host`. Before each register the job checks that the domain resolves to exactly that address
  and to nothing else (`routeReady` in `spark-addresses.ts`); otherwise it registers nothing and marks the row `failed`
  with `unreachable`, so a missing host entry never sends a register over the public network. The check gates only the
  register: while the network `Lightning` and the feature are on, the SDK keeps its LNURL server client. A request on this route carries no secret:
  a register is a signature over the six fields of section 4, valid for 600 seconds.

## 4. What the device signs

**Exactly one message, the register message of its own name on the environment's address domain, as a sign request of
the job `address`. Every other LNURL message is refused, by the proxy signer before it becomes a sign request and by
the device.**

**Key and scheme.** The LNURL server verifies its messages as ECDSA secp256k1 signatures of the identity key over
SHA-256 of the UTF-8 bytes. This is also the scheme of wallet-api's identity proof ([spark-spike.md](spark-spike.md),
section 9), so the separation below matters.

**The register message** (`lightningAddressRegisterMessage`, `src/sync/spark/lightning-address-name.ts`): six fields
joined by LF, without a final line end:

1. `breez-lnurl:v2`
2. `register`
3. the address domain
4. the name (section 5)
5. the SHA-256 hex of the description `Pay to <name>@<domain>`
6. the timestamp, seconds since the epoch, digits only

The server accepts it within 600 seconds of its own clock, in either direction (`LNURL_MESSAGE_VALIDITY_SECONDS`).

**The checks of a register**, on the bytes of the sign request. The proxy signer runs them in
`isLightningAddressRegisterMessage` (`lightning-address-name.ts`), the device in `checkLightningAddressRegister`
(`packages/wallet/src/spark/lightning-address.ts`):

1. Valid UTF-8, exactly six fields joined by LF: no further field, no final line end, no BOM.
2. The first two fields are `breez-lnurl:v2` and `register`.
3. The domain is the address domain: for the proxy the one of the job's row, for the device the domain pinned for the
   environment in the client (`LIGHTNING_ADDRESS_DOMAINS`). An environment without a pinned domain signs no register
   message.
4. The name is the row's name; the device compares it with the name it derives itself from its identity key and that
   domain (section 5).
5. The description hash is the SHA-256 hex of `Pay to <name>@<domain>`.
6. The timestamp is digits only and within 600 seconds of the checker's own clock: the sync service's for the proxy,
   the device's for the device.

**The proxy signer** (`proxySigners`, `src/sync/spark/sign-bridge.ts`). Every check runs on the plain-data copy of the
arguments that is then forwarded (`plainSignerArgs`); arguments that are no plain data are refused first
(`not-plain`), bytes in no byte form as `not-bytes`, and bytes with the identity-proof title as `identity-proof`. Then:

- In the job `address`, a `signMessage` is forwarded only when its bytes are the register message of the job's row
  (`lnurlSignRefusal`); any other bytes are refused as `lnurl-register`.
- In every other job, a `signMessage` is forwarded only as the signing payload of a claim package
  ([spark-spike.md](spark-spike.md), 6.2, "The claim message"); a message of an LNURL server is refused as
  `lnurl-message`, anything else as `sign-message`.
- A refused call writes no sign request.

**The device** (`decideSignRequest`, `packages/wallet/src/spark/device/spark-sign-policy.ts`) signs a `signMessage` of
the job `address` only when the request's `jobRef` is the `id` that `GET /v1/wallet/spark/lightning-address` answered
with `pending` (section 7) and the bytes pass the checks above. The job `address` signs nothing else. Outside it the
device signs a `signMessage` only as a claim payload it built itself.

**Every call that signs caller-chosen bytes.** Four more calls sign bytes the caller chooses with the identity key in
the same scheme: `signAuthenticationChallenge` and the `userStatement` of `prepareStaticDepositClaim`,
`startStaticDepositRefund` and `startWatchtowerExitRecovery` (`IDENTITY_ECDSA_BYTES` in `sign-bridge.ts`). On these
four both the proxy (`lnurl-message`, without a sign request) and the device refuse, in every job, bytes that are a
message of an LNURL server (`isLnurlServerMessage` on both sides): bytes that start with `breez-lnurl:`, and valid UTF-8
in one of the forms from before `v2` that the server still accepts (`<name>-<timestamp>`,
`unregister:<name>-<timestamp>`, `<identity>-<timestamp>`, `transfer:<name>-<to identity>`). So a dishonest sync
service cannot pass a register, an unregister or a transfer of the name off as a login challenge or a statement. The
other rules of these calls are in [spark-spike.md](spark-spike.md), 6.2.

**No confusion with the DFX login text or the identity proof.** The register message starts with `breez-lnurl:v2`, so
it is no DFX login text (`isDfxLoginText`, refused by the device on every call). It consists of fixed words, the
domain, 16 and 64 hex characters and digits, so it cannot contain the title of the identity proof
(`DFX wallet: prove Spark identity`), and both sides refuse bytes with that title on every call.

## 5. The name

**The first 16 hex characters of a SHA-256 over the address domain and the Spark identity public key: fixed for the
wallet, never chosen, never changed.**

```text
name = first 16 characters of lower-case hex( SHA-256( UTF-8(
         "dfx-lightning-address:v1" + "\n" + <address domain, lower case> + "\n" + <identity public key, 66 lower-case hex> ) ) )
```

The sync service derives it with `lightningAddressName` (`src/sync/spark/lightning-address-name.ts`), the device with
`lightningAddressName` (`packages/wallet/src/spark/lightning-address.ts`); both check the same known-answer vectors
(`test/sync/spark/lightning-address-name.spec.ts` here, `src/__tests__/fixtures/lightning-address-v1.json` there). A
name matches `^[0-9a-f]{16}$`, which the table also checks; a production address on `dfx.swiss` has 26 characters.

**Why derived.**

1. The device recomputes the name and so checks the exact bytes it signs (section 4); a name chosen by the sync
   service could be checked only for its form.
2. A new device with the same passkey has the same seed, the same identity key and so the same name.
3. There is nothing to store or back up besides the row that records the registration.

**The domain is part of the hash**, so each environment gives a wallet a different name, and a test address does not
link to the production address.

**16 hex characters (64 bits).** With `n` wallets the chance that two names collide is about `n² / 2^65`: for a million
wallets about 3 in 100 million. Taking a wallet's name first would need a second identity with the same 64-bit prefix,
about 2^64 hash and key operations.

**A collision** is handled by refusal, not by a second name: the server's 409 (`name already taken` or `name is
reserved`) ends the row `failed` with `name-taken`; it is never tried again and logs an error (section 6).

**What the address reveals.** Nothing about balance or history; the domain shows that it belongs to the DFX Web Wallet. Whoever knows a wallet's identity
public key, for example from its Spark address, which contains it, can compute its Lightning address and so link the
two. The other direction, from a name to the identity, needs the tables of the LNURL server or of DFX. Two wallets
with different seeds have two identities and two names that the derivation does not link.

## 6. When it is created

**At a Spark session of the wallet while the address is switched on, in a job of its own; the wallet shows the address
only once the server has registered it.**

- **When.** The job `spark.address` runs at the interval of the session job and queues one piece of work on every
  wallet whose SDK instance is open for a live device session (`SparkWallets.addresses`). The device signature it
  needs exists only during such a session. It runs only when nothing else of the wallet waits
  ([sync-service.md](sync-service.md), "Order of work"). For a wallet whose row is `registered`, or whose next attempt is not due,
  the work registers nothing; it still moves a row of another account to the session's account (section 7, step 1).
  That the job runs only at an interval is a defect against the hard rule
  ([CONTRIBUTING.md](../CONTRIBUTING.md#hard-rule-every-event-reaches-the-user-in-under-one-second-event-based)).
- **Before a name is registered.** `GET /v1/wallet/spark/lightning-address` answers `pending`. The device shows that
  the address is being set up and never a name it computed itself before the row is `registered`. Once it is
  `registered`, the device shows the address only when it equals its own derivation (otherwise `failed` with
  `address-mismatch`).
- **When registration fails.** The row becomes `failed` with a short code (`LIGHTNING_ADDRESS_ERRORS`,
  `src/sync/spark/spark-addresses.ts`):

  | Code           | When                                                                                                                               | Tried again    |
  | -------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------- |
  | `sign-refused` | the device refused the sign request, or the proxy refused the bytes first (for example `lnurl-register`) and wrote no sign request | backoff        |
  | `sign-timeout` | the device did not answer in time                                                                                                  | backoff        |
  | `unreachable`  | the domain does not resolve to the server only (section 3), or no server answered                                                  | backoff        |
  | `server-error` | any other answer, also one whose address is not exactly `<name>@<domain>`                                                          | backoff        |
  | `rate-limited` | the server's 429                                                                                                                   | after 24 hours |
  | `name-taken`   | the server's 409 for a name taken or reserved                                                                                      | never          |

  The backoff is the one of opening a wallet: after a minute, twice as long after each further attempt, at most after
  30 minutes. The device then reads the address as `failed` with that code; receiving by invoice and Spark address
  keeps working. When the sync service stops during a register, the row stays `requested` and is tried again
  from the time its attempt set.

- **A new device or another account.** With the same passkey the identity and the name are the same, and a
  `registered` row stays as it is. The row belongs to the identity: when the identity is bound to another account
  ([spark-spike.md](spark-spike.md), section 9), the job moves the row to that account, whatever its status.

## 7. Data flow under the architecture rule

**One table, one job label, one read route. wallet-api stays database-only; only the sync service talks to the LNURL
server.**

**Table `spark_lightning_address`** (migration `1799240000000-SparkLightningAddress`): `id`, `wallet_account_id`,
`identity_public_key` (compressed, lower-case hex), `domain`, `name` (`^[0-9a-f]{16}$`), `status` (`requested`,
`registered`, `failed`), `error_code`, `attempts`, `next_attempt_at`, `registered_at`, `updated_at`.

- One row per identity and domain (unique `(domain, identity_public_key)`). `(domain, name)` is unique only over
  `registered` rows, so a second identity with a colliding name is stored as `requested` and ends `failed` with
  `name-taken` from the server's answer, never by a failed insert.
- Grants (`SPARK_LIGHTNING_ADDRESS_GRANTS`): `wallet_sync` may read, insert and update; `wallet_api` only reads.
  Neither `wallet_sync` nor `wallet_api` may delete; a removed account takes its rows with it.
- `spark_sign_request.job` accepts `address`; `job_ref` of such a request is the row's `id`.
- The LNURL server's database is its own; neither wallet-api nor the sync service has access to it.

**The route `GET /v1/wallet/spark/lightning-address`** (`SparkLightningAddressController`, database only). Guard order:
the spark family (403 `WalletFamilyDisabled`), the network `Lightning` (403 `WalletNetworkDisabled`), the feature
`lightningAddress` (403 `WalletFeatureDisabled`), all before the session check (401). It reads the row of the identity
of the account's stored Spark address, while that row belongs to the account, and answers 200 with one of:

- `{ "status": "pending" }`: no Spark address, or no row of the account;
- `{ "status": "pending", "id": "<uuid>" }`: the row is `requested`; the device binds a sign request of the job
  `address` to this `id` (section 4);
- `{ "status": "registered", "address": "<name>@<domain>" }`;
- `{ "status": "failed", "errorCode": "<code>" }` with a code of section 6.

The device reads its sign requests as for every other job (`GET /v1/wallet/spark/sign-requests`, then `answer` or
`refusal`; README.md, ["Spark"](../README.md#spark)).

**The job `spark.address`** (`SparkAddresses.run`, `src/sync/spark/spark-addresses.ts`). It exists only while the family,
the network `Lightning` and the feature are on (`sparkModule`); with the feature on and the network off, the sync
service logs a warning and registers nothing. For one open wallet:

1. Read the row of the session's identity on the address domain; insert it as `requested` with the derived name when
   it is missing; move it to the session's account when it belongs to another.
2. Stop for a `registered` row, a row that failed with `name-taken`, and a row whose `next_attempt_at` is not due.
   Otherwise claim the attempt: the row becomes `requested`, `attempts` grows by one and `next_attempt_at` is set
   before the SDK is called.
3. Check the internal route (section 3); on a miss, `failed` with `unreachable`.
4. Label the wallet's work `address`, bound to the row (its `id`, domain and name), and call
   `registerLightningAddress` with the name and the description `Pay to <name>@<domain>`. The SDK asks the proxy for
   one `signMessage`, which becomes one sign request (section 4); the device answers through wallet-api.
5. An answer whose address is exactly `<name>@<domain>` makes the row `registered`; any other answer or error makes it
   `failed` with a code of section 6. A stop of the sync service leaves it `requested`.

While the family, the network `Lightning` and the feature are all on, a sync of the SDK (job `claim`) also asks for a `breez-lnurl:v2` `metadata` signature to read
the wallet's payment metadata from the LNURL server. The proxy refuses it as `lnurl-message`, without a sign request.
