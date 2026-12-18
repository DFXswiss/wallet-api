# The wallet's own Lightning address: design

This document belongs to [architecture-rule.md](architecture-rule.md) and [spark-spike.md](spark-spike.md). It designs
the Lightning address every passkey wallet with Spark gets, and answers the open questions with evidence from the
Breez SDK and its LNURL server. Nothing here changes code; the build steps follow in their own pull requests (section
12). Where `walletFamilies.spark` and `walletFeatures.lightningAddress` are on is stated only in
`src/config/environments/<env>.ts`; while either is off, the wallet has no Lightning address: wallet-api's route and the
sync work stop, and the edge answers no public path, also for an address registered before (section 9).

## 1. What is decided

Owner decisions, stated as given:

- Every passkey wallet with Spark gets a Lightning address `<name>@<address domain>`. The address domain is the apex
  `dfx.swiss` in production; DEV and STG use domains of their own (proposed in section 13, O1).
- Names are generated, not chosen by the user: a fixed pattern of lower-case hex characters (section 5).
- The LNURL server is Breez's LNURL server (`crates/breez-sdk/lnurl` of `breez/spark-sdk`), self-hosted, one instance
  with its own database.
- On the address domain a thin edge proxy answers only the public LNURL paths, forces JSON responses and refuses every
  name that does not match the pattern. Registration paths (`/lnurlpay/*`) are not public.
- [architecture-rule.md](architecture-rule.md) is binding: no wallet-api endpoint reaches another service or forwards a
  request; only the sync service does. The device only signs ([spark-spike.md](spark-spike.md), sections 1 and 6).
- Owner decision of 2026-12-09: the architecture rule covers only wallet-api, the passkey wallet in packages and the
  app. Breez's LNURL server is a separate program outside its scope, and the sync service registering with it is what
  rule 3 allows. No exception to the rule is needed (F6, settled).
- Zap receipts and the payment webhook are out of scope (section 11).
- Owner decision of 2026-12-07: the first version is plain receive only, without Nostr zaps and without a payment
  webhook. The LNURL server runs without Nostr and webhook configuration (no `--nsec`, no `--webhook-domain`), and the
  edge never routes `/webhook` or a zap path. Zaps and the webhook are a possible later extension that needs a new
  decision.

**The LNURL server and the rule.** The LNURL server talks to the SSP and to Breez itself: it asks the SSP for invoices
for the wallets' identities, under its own Spark identity and the Breez API key (sections 8 and 10). It holds no wallet
key and no access to wallet-api's database; of a wallet it receives only the registration the sync service sends (the
identity public key, the derived name, the domain and the description), and it reaches neither wallet-api nor the
device. The sync service is the only
caller of its `/lnurlpay` paths (sections 3 and 7); the edge is its only other caller, limited to the public GET paths
of section 9. These limits hold for every deployment of the server. By the owner decision of 2026-12-09 the server is
outside the scope of [architecture-rule.md](architecture-rule.md), which stays unchanged; its own calls to the SSP and
Breez are therefore no breach of rule 3, and the sync service's calls to it are what rule 3 allows.

Two points of this list do not work exactly as stated; they are written down in section 13 (F1 and F2) and are not
designed around.

## 2. Sources and method

- Breez SDK Spark `0.27.2`, the version pinned in `@dfx.swiss/wallet` (`packages/wallet/package.json:31` of
  `DFXswiss/packages`): repository `breez/spark-sdk`, tag `0.27.2` (commit `bc3a1150`), the SDK and the LNURL server
  of the same tag. Paths below are relative to `crates/` of that tag.
- The sync service runs SDK `0.28.3` ([sync-service.md](sync-service.md), Spark; tag `0.28.3`, commit `a2732768`).
  Where that tag differs in something this design depends on, the citation says `0.28.3`.
- The device side: `@dfx.swiss/wallet` on `develop` of `DFXswiss/packages`, and the sync service of this repository.
- Method: reading the source. Nothing in this document was measured. Every claim that needs a run before it can be
  relied on is listed as open in section 13 and is part of the acceptance of a build step in section 12.

## 3. Who registers the name

**Answer: the sync service, with the SDK in server mode and the device's proxy signers. The SDK has one field for the
LNURL server, and it is at the same time the domain the signature names; so the internal route has to carry the
public address domain as `Host`.**

- **The call.** `registerLightningAddress({ username, description })` (`breez-sdk/core/src/sdk/lightning_address.rs:104-136`).
  It needs the SDK's LNURL server client and one signature: the client signs the canonical register message with
  `SparkWallet.sign_message` (`breez-sdk/core/src/lnurl.rs:344-376`, signing at 225-234), which hands the UTF-8 bytes
  to the Spark signer's `sign_message` (`spark-wallet/src/wallet.rs:1509-1511`), in DFX's setup the proxy signer's
  `signMessage`. No operator call and no Breez signer call are involved.
- **Server mode.** The LNURL server client is built from `config.lnurl_domain` in every runtime
  (`breez-sdk/core/src/sdk_builder.rs:569-574`, `resolve_lnurl_server_client` at 1035-1052). Server mode refuses only
  stable balance, real-time sync, automatic optimization and cross-chain (`0.28.3` `breez-sdk/core/src/sdk_builder.rs:667-704`).
  So `SdkBuilder.newWithSigner` with `defaultServerConfig` can register with the proxy signers. Not run yet (O6).
- **The config field.** `Config.lnurlDomain`, "the domain used for receiving through lnurl-pay and lightning address"
  (`breez-sdk/core/src/models/mod.rs:728-729`). There is no separate server URL: the client parses this one value into
  the URL it calls and the authority it signs, "so no request can address one domain and sign another"
  (`breez-sdk/core/src/lnurl.rs:19-73`, 169-171). `withLnurlClient` replaces a different HTTP client, the one for
  paying LNURLs; the server client uses the SDK's shared client (`breez-sdk/core/src/sdk_builder.rs:537-539` against
  1044-1050). The WebAssembly and Node builder has no `withLnurlServerClient` (`breez-sdk/wasm/src/sdk_builder.rs:425-427`
  is `withLnurlClient` only).
- **The default.** `default_config` sets `lnurl_domain` to `breez.tips` on mainnet (`breez-sdk/core/src/sdk/mod.rs:257-260`),
  and `default_server_config` keeps it (332-339). The sync service builds `defaultServerConfig('mainnet')` and always
  overwrites that default (`src/sync/spark/spark-sdk-build.ts:48`): with `undefined` while `lightningAddress` is off,
  with `http://<address domain>` while it is on (`lnurlDomainOf`, `src/sync/spark/spark-config.ts:72-73`); see F4 in
  section 13.
- **How the server derives the domain.** From the `Host` header, else the authority of the request URI
  (`breez-sdk/lnurl/src/routes.rs:1976-1998`), trimmed and lower-cased, and only if it is on the allow-list
  (`sanitize_domain`, 1958-1974); an unknown host gets 404. The allow-list is the `allowed_domains` table, to which
  `--domains` is added at start (`breez-sdk/lnurl/src/main.rs:132-136`, 356-368), reloaded every minute
  (`breez-sdk/lnurl/src/domains.rs:8`, 18-50). On mainnet an empty allow-list refuses everything (`routes.rs:1967-1971`).
  `Forwarded` and `X-Forwarded-Host` are not read. Every signed message names the resolved domain
  (`breez-sdk/lnurl-models/src/signed_message.rs:70-176`), so a signature verifies only for the host the request was
  sent to (`routes.rs:1412-1423`).
- **What the internal route requires.** The address the SDK calls may differ from the public one in scheme and in how
  its name resolves, never in its host:

  1. While `walletFeatures.lightningAddress` is on, the sync service sets `lnurlDomain` to `http://<address domain>`
     (for production `http://dfx.swiss`) when it builds a wallet's SDK instance; while it is off, `undefined` (L0).
     The SDK then
     calls `http://dfx.swiss/lnurlpay/…` and signs `dfx.swiss`: the parse drops the scheme's default port
     (`breez-sdk/core/src/lnurl.rs:551`, `http://localhost:80` gives `localhost`).
  2. Only inside the sync service's container the address domain resolves to the LNURL server's private address (a
     host entry of that container; nothing else in it uses the address domain), on a private network. The sync
     service checks before each register that the address domain resolves to that private address; otherwise it
     registers nothing and marks the row `failed` with `unreachable` (`src/sync/spark/spark-addresses.ts:143-148`), so
     a missing entry cannot send a register over the public network. The check gates only the register:
     `lnurlDomain` stays set, so the open SDK keeps its LNURL client. The server
     listens on plain HTTP and leaves TLS to a proxy (`main.rs:100-103`); on the internal route there is none, or one
     with a certificate for the address domain.
  3. Nothing on the internal route rewrites `Host`; it arrives as the address domain.
  4. The server runs with `--scheme https`, so the URLs it hands to payers (callback, verify) are HTTPS
     (`routes.rs:602-605`, 788-791).

  A request on this route carries no secret: a register is a signature over one name, one domain and a timestamp,
  valid for 600 seconds and accepted once (section 4).

  Not chosen: `Config.proxy`, which would send all SDK traffic (operators, SSP, Breez) through one proxy; a private
  host as `lnurlDomain`, which the server would register as the address domain; the domain aliases of `0.28.3`
  (`0.28.3` `breez-sdk/lnurl/src/domain_aliases.rs:166-197`), which still need the client to sign and send the alias
  it calls, so they change nothing here.

## 4. What the device signs

**Answer: in the first build exactly one message, the register message of its own name on the environment's address
domain, as a sign request of the job `address`. Every other LNURL message is refused, by the proxy signer before it
becomes a sign request and by the device.**

**Key and scheme.** All LNURL server messages are signed with the identity key through `signMessage`: ECDSA secp256k1
over SHA-256 of the UTF-8 bytes, without tag or prefix (`breez-sdk/lnurl/README.md:183-208`); the SDK sends the
signature DER-encoded in hex (`breez-sdk/core/src/lnurl.rs:225-234`). This is the scheme of wallet-api's identity proof
([spark-spike.md](spark-spike.md), section 9), so the domain separation below matters.

**Formats** (`breez-sdk/lnurl-models/src/signed_message.rs`; the fields below are joined by LF, without a final line
end; `<identity>` is the compressed identity public key in lower-case hex):

- register, `POST /lnurlpay/<identity>` (70-81): `breez-lnurl:v2`, `register`, `<domain>`, `<name>`,
  `<SHA-256 hex of the description>`, `<timestamp>`.
- unregister, `DELETE /lnurlpay/<identity>` (83-93): `breez-lnurl:v2`, `unregister`, `<domain>`, `<name>`,
  `<timestamp>`.
- recover, `POST /lnurlpay/<identity>/recover` (95-100): `breez-lnurl:v2`, `recover`, `<domain>`, `<identity>`,
  `<timestamp>`.
- transfer, `POST /lnurlpay/<new identity>/transfer`, signed by both: the current owner signs `breez-lnurl:v2`,
  `transfer-from`, `<domain>`, `<name>`, `<from identity>`, `<to identity>`, `<timestamp>` (130-151); the new owner
  signs `breez-lnurl:v2`, `transfer-to`, the same fields and the description hash before the timestamp (153-176).
- availability and payment metadata (102-128): `breez-lnurl:v2`, `available`, `<domain>`, `<identity>`, `<name>`,
  `<timestamp>`; and `breez-lnurl:v2`, `metadata`, `<domain>`, `<identity>`, `<timestamp>`.

The timestamp is seconds since the epoch and must lie within 600 seconds of the server's clock, in either direction
(`VALIDITY_SECS`, `signed_message.rs:39-48`; `breez-sdk/lnurl/src/routes.rs:1377-1391`). Register, unregister and
transfer are single use: the server claims the statement before it acts, and the same bytes again get 409
(`routes.rs:1857-1901`; `breez-sdk/lnurl/README.md:228-236`). In `0.28.3` the description is optional and its field
is empty when absent (`0.28.3` `breez-sdk/lnurl-models/src/signed_message.rs:66-88`); the sync service always sends
the description, so the bytes are the same on both versions.

The server still accepts the messages from before `v2` (`0.28.3` `breez-sdk/lnurl/src/routes.rs:1464-1516`): a
register as `<name>-<timestamp>`, an unregister as `unregister:<name>-<timestamp>`, a recover or metadata read as
`<identity>-<timestamp>`, and a transfer as `transfer:<name>-<to identity>` without any expiry (1633-1636). The device
must never produce one of them, which is why its rule below is an exact allow-list, not a list of refusals.

**Which messages this design needs.** Register only. Recover is not needed: the name is derived (section 5) and
wallet-api keeps the state (section 7). Unregister has no flow: wallet-api has no account deletion. Transfer is never
wanted: the name belongs to the identity, and handing it over would send its payers' money to someone else. The
availability check is not needed: the name is derived, and the register answer says whether it is taken.

**The device's rule for `signMessage`**, in the style of [spark-spike.md](spark-spike.md), section 6.2. A sign request
of the job `address` names in `jobRef` the id of the account's Lightning-address row. The device reads that row from
`GET /v1/wallet/spark/lightning-address`, which answers a row in the table state `requested` as `pending` with its
`id` (section 7):

| `signMessage` bytes                                 | Allowed when                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `breez-lnurl:v2` `register`                         | job `address`, bound to the row answered `pending` with its `id`; the bytes pass all of the checks listed below this |
| `breez-lnurl:v2` `unregister`                       | never at first; a deletion flow brings its own job and rule, bound to a confirmation on this device                  |
| `breez-lnurl:v2` `recover`, `available`, `metadata` | never; the proxy signer refuses them before they become sign requests (`metadata`: every `syncWallet`, section 7)    |
| `breez-lnurl:v2` `transfer-from`, `transfer-to`     | never                                                                                                                |
| any other text                                      | never: other `breez-lnurl:` texts, the forms from before `v2`, free text                                             |
| a text with the proof title, a DFX login text       | always refused, as today (spark-spike.md, sections 6.2 and 9; `isDfxLoginText`)                                      |

The checks of a register, all on the bytes of the sign request:

1. They are exactly six fields joined by LF: no further field, no final line end, no BOM.
2. The first two are `breez-lnurl:v2` and `register`.
3. The domain is the environment's address domain, pinned in the client.
4. The name is the one the device derives itself from its identity key and that domain (section 5).
5. The description hash is the SHA-256 hex of `Pay to <name>@<domain>`.
6. The timestamp is digits only and within 600 seconds of the device's clock; the proxy checks the same window
   against the sync service's clock.

Since L2 the sync service's proxy signer applies the same exact allow-list to the bytes it forwards, after its checks
for plain data (`not-plain`), a byte form (`not-bytes`) and the identity-proof title: in the job `address` it forwards
a `signMessage` only when the bytes are the register message of that job's row and writes a sign request for it, and
refuses any other bytes of that job as `lnurl-register`; in every other job it refuses every `signMessage`, an LNURL
server message as `lnurl-message`, anything else as `sign-message` (`lnurlSignRefusal`,
`src/sync/spark/sign-bridge.ts:237-244`, called at 529). A refused `signMessage` writes no sign request. Today the
device refuses every `signMessage` (`packages/wallet/src/spark/device/spark-sign-policy.ts:150-154` of
`DFXswiss/packages`) until L3.

**Every call that signs caller-chosen bytes.** `signMessage` is not the only way to these bytes: four more calls
sign bytes the caller chooses with the identity key, ECDSA over SHA-256, the scheme the LNURL server verifies:
`signAuthenticationChallenge` and the `userStatement` of `prepareStaticDepositClaim`, `startStaticDepositRefund` and
`startWatchtowerExitRecovery` (`IDENTITY_ECDSA_BYTES`, `src/sync/spark/sign-bridge.ts:381-387`;
[spark-spike.md](spark-spike.md), section 6.2).
Today the device allows `signAuthenticationChallenge` only for the job `session` and never signs the static-deposit
claim and refund or the watchtower recovery ([spark-spike.md](spark-spike.md), section 6.2); on all four it refuses
bytes that contain the proof title or are no byte form (section 9 there). The device refuses
no LNURL message on `signAuthenticationChallenge` yet. The rule, added by L0 for the proxy (landed) and by L3 for the
device, is that both refuse, on each of these four calls, bytes that are an LNURL server message: bytes that start with
`breez-lnurl:`, and bytes that are valid UTF-8 in one of the forms from before `v2` above (`<name>-<timestamp>`,
`unregister:<name>-<timestamp>`, `<identity>-<timestamp>`, `transfer:<name>-<to identity>`). The proxy refuses them
with its own code and writes no sign request; like its other byte checks, it runs this one on the plain-data copy of
the arguments (`plainSignerArgs`, after `not-plain`) and writes the sign request only from that copy
(`src/sync/spark/sign-bridge.ts:489-503`); the device refuses them whatever the job. That the operator challenges
and the deposit and exit statements of the allowed jobs never take one of these forms is not verified from source; the
tests of L0 and L3 show that they still pass. Without this, a compromised sync service could pass a `transfer-from` or a `transfer:`
from before `v2` as a session challenge and get a valid signature for it.

**No confusion with the DFX login text or the identity proof.**

- A DFX login text matches `^(\[[a-z]{1,16}\]_)?By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_(Blockchain|DeFiChain)_address`
  (`packages/wallet/src/signing/login-text-guard.ts:8-9`). The register message starts with `breez-lnurl:v2`, so its
  first byte alone excludes a match, and the device checks `isDfxLoginText` all the same.
- The identity proof is five lines starting with `DFX wallet: prove Spark identity` ([spark-spike.md](spark-spike.md),
  section 9). The allowed register message consists of fixed words, the pinned domain, 16 hex characters, 64 hex
  characters and digits, so it can contain neither the title nor a line of the proof, and wallet-api accepts only the
  exact five-line proof. The other way round, a proof cannot authorize an LNURL request: the server verifies only its
  own candidate messages, which start with `breez-lnurl:v2` or are one of the old forms above, whose names are limited
  to the characters of an e-mail local part without spaces (`breez-sdk/lnurl/src/user.rs:1-6`, `routes.rs:1245-1270`);
  a proof contains spaces.
- Breez reserves the namespace for these messages: the SDK's own public `signMessage` refuses any text starting with
  `breez-lnurl:` (`breez-sdk/core/src/sdk/api.rs:732-756`).

## 5. The name

**Answer: the first 16 hex characters of a SHA-256 over the address domain and the Spark identity public key. Fixed
for the wallet, never chosen, never changed.**

**The server's rules for names.** A name is trimmed and lower-cased (`breez-sdk/lnurl-models/src/lib.rs:118-120`), at
most 64 characters (`breez-sdk/lnurl/src/routes.rs:1245-1251`) and an unquoted e-mail local part
(`breez-sdk/lnurl/src/user.rs:1-6`). A name is unique per domain, and an identity holds one name per domain (primary
key `(domain, pubkey)`, unique `(domain, name)`: `breez-sdk/lnurl/src/postgresql/migrations.rs:169-177`). A name its
identity gives up stays reserved for that identity for good (`breez-sdk/lnurl/src/postgresql/repository.rs:62-93`;
`breez-sdk/lnurl/README.md:253-269`). An identity may change its name at most 5 times per domain in 24 hours
(`--max-registrations-per-day`, `main.rs:113-116`; `repository.rs:144-178`); registering the name it already holds
does not count (`repository.rs:372-381`).

**Derivation.**

```text
name = first 16 characters of lower-case hex( SHA-256( UTF-8(
         "dfx-lightning-address:v1" + "\n" + <address domain, lower case> + "\n" + <identity public key, 66 lower-case hex> ) ) )
```

The edge pattern is `^[0-9a-f]{16}$`; a production address has the form `<16 hex characters>@dfx.swiss`. Steps L2 and
L3 (section 12) fix test vectors that both sides check.

**Why derived, not random and stored.**

1. The device recomputes the name and so checks the exact bytes it signs (section 4). A random name would be chosen
   by the sync service, and the device could check only its form.
2. Recovery needs nothing stored. A new device with the same passkey has the same seed and so the same identity key
   ([spark-spike.md](spark-spike.md), sections 1 and 9), so it gets the same name. If the LNURL server's database were
   lost, a new register would give every wallet the address its payers have stored; the job of section 7 does not
   register a `registered` row again, so this needs the path of O8.
3. There is no secret and no state to back up.

**Why the domain is part of the hash.** DEV, STG and production give one wallet three different names, so an address
of a test environment does not link to the production address.

**Why 16 hex characters (64 bits).** With `n` wallets the chance that two names collide is about `n² / 2^65`: for a
million wallets about 3 in 100 million. Twelve characters (48 bits) would give about 2 in 1000 for a million wallets,
too high for a name that never changes. Guessing a registered name is hopeless (section 10). The address stays short:
26 characters on `dfx.swiss`.

**Collisions.** Handled by refusal, not by a second name. A register that the server answers with 409 `name already
taken` or `name is reserved` (`routes.rs:223-241`) marks the row `failed` with `name-taken`, is not retried and raises
an alert. Without a weakness of SHA-256, an attacker who wants to take a wallet's name first would need a second
identity with the same 64-bit prefix, about 2^64 hash and key operations, and registration is not public (section 9).

**Change.** The name never changes: the same identity and domain always give the same name. A wallet with a new seed
has a new identity and so a new name; the old name stays reserved for the old identity (`repository.rs:62-93`).

**What one address reveals.** The lookup shows the callback, the amount limits, the fixed description
`Pay to <name>@<domain>` and the address itself (`routes.rs:576-615`, 1921-1927); nothing about balance or history.
The invoices carry no Spark address of the receiver: the server adds one only in a development build
(`main.rs:491-509`). The domain shows that it is a DFX wallet. The link the derivation makes: whoever knows a wallet's
identity public key, for example from its Spark address, which contains it, can compute the wallet's Lightning address
and so link the two. The other direction, from a name to the identity, needs the LNURL server's or DFX's tables. Two
wallets of one person (two passkeys) have two identities and names that cannot be linked. DFX and the LNURL server
know which identity holds which name. If the owner does not accept the link from a Spark address, the alternative is
a random name stored in wallet-api, at the cost of points 1 and 2 above (O3).

## 6. When it is created

**Answer: at the first Spark session after the address is switched on, in a job of its own; the wallet shows the
address only once the server has registered it.**

- **When.** The sync service registers the address right after it has opened the wallet's SDK instance for a live
  device session, as the job `address`. The device signature it needs exists only during a live session anyway
  ([spark-spike.md](spark-spike.md), section 5), and registering at the first session means the address is ready when
  the user first opens Receive. Registering on the first Receive would add a device round trip to that screen;
  registering on request would make a standard part of every wallet optional.
- **Before a name exists.** `GET /v1/wallet/spark/lightning-address` answers `pending` and no address. The wallet
  shows that the Lightning address is being set up, and never shows a name it computed itself before the row is
  `registered`: a payer would get 404. Once it is `registered`, the device shows the address only if it equals its
  own derivation (section 5).
- **When registration fails.** The row becomes `failed` with a short code (`sign-refused`, `sign-timeout`,
  `unreachable`, `server-error`, `rate-limited`, `name-taken`) and is tried again in later sessions with the backoff the
  sync service uses for opening wallets: after a minute, twice as long after each further failure, at most after 30
  minutes ([sync-service.md](sync-service.md), Spark); `rate-limited` after 24 hours, `name-taken` never. The wallet
  says that the Lightning address is not available right now; receiving by invoice and Spark address keeps working.
- **A new device.** With the same passkey: same seed, same identity, same name. The row is `registered` already, so
  nothing happens. The row belongs to the identity: when the identity is bound to another account
  ([spark-spike.md](spark-spike.md), section 9), the job moves the row to that account. Should the row be missing, the
  job registers again: the server's write for the same identity and the same name changes nothing and counts nothing
  against the limit (`breez-sdk/lnurl/src/postgresql/repository.rs:320-385`).

## 7. Data flow under the architecture rule

**Answer: one new table, one new job label, one new read route; wallet-api stays database-only; the sync service is
the only caller of the LNURL server's `/lnurlpay` paths, and the edge the only other caller, limited to the public GET
paths of section 9.**

**Tables.**

- New `spark_lightning_address`: `id` (uuid), `wallet_account_id`, `identity_public_key` (compressed, lower-case hex),
  `domain`, `name` (`^[0-9a-f]{16}$`), `status` (`requested`, `registered`, `failed`), `error_code`, `attempts`,
  `next_attempt_at`, `registered_at`, `updated_at`. Unique `(domain, identity_public_key)`; `(domain, name)` is unique
  only over `registered` rows (a partial index), so a second identity whose name collides is stored as `requested` and
  ends `failed` with `name-taken` by the server's 409 (section 5), never by a failed insert. Grants:
  `wallet_sync` reads and writes it; `wallet_api` only reads it (`SPARK_LIGHTNING_ADDRESS_GRANTS`, `src/migrations/1799240000000-SparkLightningAddress.ts:30-33`). The row is the sync service's decision at a session;
  the device has nothing to choose, so no endpoint writes it.
- `spark_sign_request`: since L1 the check of `job` accepts `address`
  (`src/migrations/1799240000000-SparkLightningAddress.ts:23`, 78-81); `job_ref` is the id of the row. The sync
  service emits it only from L2 on, when `SparkJob` (`src/sync/spark/sign-bridge.ts:18`) and the Spark job lists of
  [sync-service.md](sync-service.md) gain `address`.
- The LNURL server's database is its own. Neither wallet-api nor the sync service has access to it; the sync service
  talks to the server over HTTP only.

**Routes the device uses.**

- New `GET /v1/wallet/spark/lightning-address` (spark family, session, database only):
  `{ status: "pending" | "registered" | "failed", id?, address?, errorCode? }`; `pending` before a row exists and,
  with `id`, for a row in the table state `requested`. It reads the row of the identity of the account's current Spark
  address. The address is a wallet feature: a `walletFeatures` key `lightningAddress`, set in
  `src/config/environments/<env>.ts` like every switch. The route checks the family first (`SparkFamilyGuard`, 403
  `WalletFamilyDisabled` while `walletFamilies.spark` is off), then the feature: while the key is off, it answers 403
  `WalletFeatureDisabled` before the session check, validation and database access (`WalletFeatureGuard`, `CONTRIBUTING.md`, "Feature configuration", point 5), and the job `spark.address` is not
  registered and the sync service builds no LNURL server client (`lnurlDomain = undefined`, section 3). It needs `walletFamilies.spark`, so it has an effect only where that family is on (section 12, L1 and L6).
- As today: `GET /v1/wallet/spark/sign-requests` (now also job `address`), `POST /v1/wallet/spark/sign-requests/:id/answer`
  and `POST /v1/wallet/spark/sign-requests/:id/refusal`.

**The sync service's job `spark.address`**, in the style of [spark-spike.md](spark-spike.md), section 7:

1. For each wallet whose SDK instance is open for a live session, read the row of the session's identity for the
   environment's address domain. If the row belongs to another account, move it to the session's account, whatever its
   status. If it is `registered`, stop: nothing is registered again. A missing row is inserted at once as `requested`
   with the name of section 5. A `requested` row is due when its `next_attempt_at` is empty or past. A `failed` row is
   set back to `requested` only when its `next_attempt_at` is due; `name-taken` keeps none and is never picked up
   again. Before the SDK call the job sets `next_attempt_at` of the attempt, so a row left `requested` by a stop is
   retried after that time.
2. Label the wallet's current job `address` with `job_ref` = the row and call
   `registerLightningAddress({ username: <name>, description: "Pay to <name>@<domain>" })`.
3. The SDK asks the proxy signer for `signMessage`. The proxy checks the bytes against the row (section 4) and writes
   one sign request; the device reads it by long-poll, checks it, signs and answers through wallet-api.
4. The SDK sends `POST /lnurlpay/<identity>` over the internal route (section 3).
5. An answer whose `lightningAddress` is exactly `<name>@<domain>` makes the row `registered`. Anything else makes it
   `failed` with a code and a next attempt (section 6).
6. The sync service sends nothing else to the LNURL server. Every `syncWallet` of the SDK also reads the payment metadata from the LNURL
   server (`SyncType::Full` contains `LnurlMetadata`: `breez-sdk/core/src/sdk/mod.rs:55-64`; `breez-sdk/core/src/sdk/sync.rs:235-259`,
   699-744; in server mode as well, `breez-sdk/core/src/sdk/runtime/server.rs:32-45`), and so does a sync for each
   received payment with a description hash (`sync.rs:86-114`). The proxy refuses that `metadata` message, so the step
   fails locally without a sign request and is only logged; a failed metadata step does not fail the sync
   (`0.28.3` `breez-sdk/core/src/sdk/sync.rs:287-308`).

## 8. Receiving

**Answer: as [spark-spike.md](spark-spike.md), section 5 states, confirmed against the server's source: a payment to
the address completes while the device is offline and is claimed at the next device session. `/verify` needs no
device, but it reports a payment as settled only with the SSP webhook, which is out of scope (F2).**

- **Lookup.** The payer reads `GET /.well-known/lnurlp/<name>` and gets a `payRequest` with the callback
  `https://<domain>/lnurlp/<name>/invoice`, `minSendable`, `maxSendable`, the metadata and `commentAllowed: 255`
  (`breez-sdk/lnurl/src/routes.rs:576-615`).
- **Invoice.** The callback takes `amount` in millisatoshi, whole satoshis within the limits (`routes.rs:643-653`;
  defaults 1 to 4,000,000 satoshis, `main.rs:105-111`). The server's own invoice wallet asks for an invoice for the
  wallet's identity with the hash of the metadata as description (`routes.rs:680-698`,
  `create_lightning_invoice(…, Some(pubkey), …)`). Its own signer makes the preimage and stores shares of it with the
  operators (`spark/src/services/lightning.rs:485-503`); the SSP issues the invoice for `receiver_identity_pubkey`
  (512-525). Neither the device nor the sync service is involved.
- **Payment.** The payer pays the SSP's invoice; Spark's Lightning receive turns it into a transfer to the wallet's
  identity, and the payer's payment completes without the receiver ([spark-spike.md](spark-spike.md), section 5).
- **Claim.** The transfer stays pending until `prepareClaim` at the next device session, when the sync service syncs
  the wallet; nothing is lost meanwhile ([spark-spike.md](spark-spike.md), section 5).
- **What the payer sees.** The standard LNURL-pay flow, an invoice from the SSP's node with the description hash of
  `Pay to <name>@<domain>`, and a `verify` URL (`routes.rs:788-797`); on success the preimage, as for any Lightning
  payment.
- **`/verify` without the device.** The route reads the invoice row only and needs neither the device nor the sync
  service (`routes.rs:811-839`); it does not check the host either. But `settled` is true only once the preimage is
  stored (`routes.rs:832`), and the only code that stores it is the SSP webhook `POST /webhook`
  (`routes.rs:843-1034`, `breez-sdk/lnurl/src/invoice_paid.rs:33-63`), which the server registers with the SSP only
  when `--webhook-domain` is set (`main.rs:156-158`, 482-489). Without it, verify answers
  `{"status":"OK","settled":false,"preimage":null,"pr":…}` for every invoice, paid or not.
- **Trust.** Breez's README states it: the user trusts that the LNURL server and the SSP do not collude by sharing the
  preimage, and that the server does not hand out invoices for someone else (`breez-sdk/lnurl/README.md:18`).

## 9. The public surface

**Answer: three GET paths, everything else refused at the edge; every answer is JSON, not cached and never
renderable as a page.**

**Public, `GET` only:**

- `/.well-known/lnurlp/<name>`, the lookup. The server answers 200 with the `payRequest`, and 404 with the JSON body
  `""` for an unknown name or a host not on the allow-list (`routes.rs:595-597`, 1972-1973). The edge requires the
  name to match `^[0-9a-f]{16}$` and passes no query.
- `/lnurlp/<name>/invoice`, the callback. The server answers 200 `{ pr, routes, verify }`; 200
  `{"status":"ERROR","reason":…}` for a missing or broken amount, an amount out of bounds or a comment that is too long
  (`lnurl_error`, `routes.rs:1929-1941`); 404 `""` for an unknown name (639-641). The edge requires the name pattern
  and passes only the query parameters `amount` (digits, in millisatoshi, no longer than the digit count of
  `maxSendable` in millisatoshi, that is the satoshi maximum × 1000: 10 digits for the default) and `comment` (at most 255 characters); it refuses a longer value, and a query that repeats `amount` or `comment`, like a malformed name (below). This bound holds until
  O4 is decided, which may relax it. `nostr`, `expiry` and every other parameter are dropped.
- `/lnurlp/verify/<hash>`, the verify URL the server hands out (F1). The server answers 200 `{"status":"OK",…}`, or
  200 `{"status":"ERROR","reason":"Not found"}` for an unknown hash (`routes.rs:811-839`). The edge requires the hash
  to match `^[0-9a-f]{64}$`.

**Not public, refused by the edge:**

- `/verify/<hash>`, named in the decision; the server keeps it only for URLs that older versions handed out
  (`main.rs:578-579`), so it is not needed (F1).

- `/lnurlpay/*`, every method: registration, availability, recover, transfer, and the payment metadata with preimages
  (`main.rs:528-554`). Without `--ca-cert` these routes check nothing but the signature (`breez-sdk/lnurl/src/auth.rs:27-29`).
- `/lnurlp/<name>`, the `payRequest` of the bech32 LNURL form (`main.rs:559-562`); needed only for an LNURL QR code
  (O5).
- `/webhook` and any zap path, never routed: the first version has no webhook and no zaps (section 1).
- Everything else, among it `/health` and `/lnurlp/verify/invoice` (the invoice callback of a user named `verify`,
  `main.rs:571-577`).

**What the edge enforces.**

- The public paths only while `walletFamilies.spark` and `walletFeatures.lightningAddress` are both on in the
  environment (`CONTRIBUTING.md`, "Feature configuration", point 5). While either is off, the edge answers every path
  with its own 404 below, so a name registered earlier can neither be looked up nor get an invoice; nothing is
  unregistered, and switching both on again serves the same names.
- Only `GET` on the paths above; any other method or path, and a name or hash that does not match its pattern, is
  answered by the edge itself with 404 and the body `{"status":"ERROR","reason":"not found"}`, without a request to
  the server. A malformed name and an unknown one tell a caller nothing it could not see from the pattern.
- Toward the server: `Host` is set to the address domain in lower case; `Forwarded`, `X-Forwarded-*`, `Cookie` and
  `Authorization` are dropped; no request body.
- On every answer, overwriting what the server sent: `Content-Type: application/json; charset=utf-8`,
  `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`,
  `Referrer-Policy: no-referrer`, `Access-Control-Allow-Origin: *` without credentials (web wallets read these paths;
  the server allows any origin as well, `main.rs:583-588`). Every other header of the server, `Set-Cookie` included,
  is dropped. A body that does not parse as JSON is replaced by 502 with a JSON error; the server's 404 for an
  unknown name has the body `""`, which is JSON, so it stays a 404.
- `Cache-Control: no-store` on all public paths, and no cache in front may keep them: every invoice is new and can be
  paid once, so a cached invoice would fail for the second payer; the verify status changes; and the lookup's metadata
  must match the description hash of the invoice and disappear when a name is given up. The server sets no cache
  header on these paths; only the metadata read is `no-store, private` (`routes.rs:568-573`).
- Why a page must never render: the address domain is the apex, whose origin serves the landing page. A response that
  a browser rendered as HTML there would run as that origin. The server's strings on these paths are its own or
  fixed (the description is fixed by this design, comments are stored, not echoed), and the headers above hold even
  if that changes.

## 10. Abuse and limits

- **Enumerating names.** There are 2^64 names. With a million registered, a guess hits one with a chance of about 5 in
  10^14; even a billion guesses find nothing in expectation. The edge limits 404 answers per client all the same.
- **Rate limits at the edge** (proposals, O4): per client address 30 lookups and 10 invoices per minute; per name 20
  invoices per minute from all clients; a ceiling of all invoices per minute for the instance. Above a limit, 429 with
  a JSON error.
- **Invoice spam.** Every invoice costs a request to the SSP under the instance's Breez API key, a preimage in the
  server's signer, a row in its `invoices` table and, with a comment, a row of that (`routes.rs:752-786`). A flood can
  use up the SSP's quota for the key and so make every address of the instance fail, and it grows the database. The
  interim instance ceiling of the storage rule below, and the limits above once O4 sets them, bound the rate of both;
  the storage rule limits the size.
- **Storage.** The LNURL server's database grows by one `invoices` row per invoice and at most one comment row per
  invoice. Whether the server removes old rows itself, and its invoice lifetime, were not checked (O6), so until O4 is
  decided the deployment (L4) bounds both outside the server's code:
  1. The edge enforces an interim ceiling of 600 invoices per minute for the instance (429 above it, as the limits
     above); O4 may change it.
  2. A daily cleanup job deletes `invoices` rows, and their comments, created more than 8 days ago. L4 records the
     server's invoice lifetime and checks that it is at most 7 days, so only expired invoices go. Should it be
     longer, an invoice deleted while open can still be paid (the payment goes to the wallet's identity, section 8),
     but `/lnurlp/verify` answers "Not found" for it.
  3. Growth of the invoices: at most 600 × 1440 = 864,000 invoice rows and as many comment rows per day; with the
     cleanup at most 9 days of them (8 days and one more for the daily run), 7,776,000 of each. At the ceiling this
     part reaches its maximum after 9 days and stays there.
  4. Growth of the registrations: the same database holds one registration row per registered wallet and domain,
     never cleaned up. The name is derived and never changes, and the device signs no other name (sections 4 and 5),
     so no identity gives up a name and no reserved names accrue: this part grows by one row per new wallet. L4 takes
     an expected wallet count per environment (O2) and measures the registration row with its indexes.
  5. Volume, in bytes: 2 × (7,776,000 × the largest invoice row with indexes + 7,776,000 × the largest comment row
     with indexes + the expected wallet count × the registration row with indexes). L4 records the row sizes, the wallet count and the volume; the volume is
     raised when the registered wallets approach the expected count.
  6. A disk alarm fires at 80 % of the volume, which means the ceiling or the cleanup failed, or the wallets exceed
     the expected count. At a full disk the server cannot write an invoice: the invoice callback answers an
     error, which the edge passes on as JSON (section 9); the payer gets no invoice and no money moves, lookups keep
     working, and a register ends `failed` with `server-error` and is tried again (section 6).
- **Registration.** Not reachable from outside (section 9). Inside, the server allows 5 name changes per identity and
  domain per day (`main.rs:113-116`), and the sync service registers only identities that wallet-api bound by proof
  ([spark-spike.md](spark-spike.md), section 9).
- **A compromised LNURL server** holds no wallet key. It holds: its own Spark identity for invoices and the SSP login
  (`--ssp-auth-seed`, `main.rs:160-163`, 325-343); the Breez API key and the partner tokens made from it
  (`main.rs:138-141`, 386-391); the webhook secret (`main.rs:474-480`); and its database: which identity holds which
  name, every invoice, comment, amount and time, and the preimages its signer made. It could: hand out invoices for
  another receiver and so take the payments made from then on; together with the SSP, settle a payment without paying
  the wallet; change or remove names in its database; refuse service; disclose the names and their identities. It
  could not: sign for a wallet, move funds a wallet holds or a transfer already made to it, reach wallet-api or the
  device (the sync service calls it, never the other way round), or make a device sign anything (it never sees a sign
  request).
- **A compromised sync service** could ask the device to register another name or on another domain, or pass an LNURL
  message (a transfer, a register, a form from before `v2`) through `signAuthenticationChallenge` or a `userStatement`;
  the device refuses both, because it refuses LNURL message forms on every call that signs caller-chosen bytes (section
  4). It could stop registering, as it can stop any Spark work today.

## 11. Zap receipts and the payment webhook, later

Zap receipts (NIP-57) need the server's Nostr key (`--nsec`, `main.rs:143-145`), the SSP webhook to learn when an
invoice is paid, and outbound connections from the LNURL server to Nostr relays; the server then advertises
`allowsNostr` and publishes a receipt for each paid zap request (`routes.rs:599-614`, 655-678; `zap.rs`). The payment
webhooks would add two things: the SSP's call to the server (`/webhook`), which makes `/verify` report a payment as
settled (F2), and the server's own deliveries of "invoice paid" to a URL per domain (`domain_webhooks`,
`breez-sdk/lnurl/src/webhooks/`), which under the architecture rule would go to the sync service, never to wallet-api,
so that the wallet could show an incoming payment before the next device session claims it. Each needs a public
inbound endpoint and a decision of its own.

The first version has neither (owner decision of 2026-12-07, section 1). The LNURL server runs without `--nsec` and
without `--webhook-domain`, so it advertises no `allowsNostr`, answers a `nostr` parameter with an error
(`routes.rs:655-662`) and registers no webhook with the SSP (`main.rs:482-489`). The edge never routes `/webhook` and
drops the `nostr` parameter (section 9).

## 12. Build steps

One pull request each, in the order they can be built and tested; everything on DEV first. The address is served only
where `walletFamilies.spark` and `lightningAddress` are on: wallet-api's route (the family guard runs first, see
section 7) and the edge's public paths (section 9) alike, also after a registration. #216 changed both switch lines in `dev.ts`; where they are
on is stated only in `src/config/environments/<env>.ts`.

| Step | Repository               | Content                                                                            | Acceptance test                                               |
| ---- | ------------------------ | ---------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| L0   | wallet-api (sync)        | no LNURL client while off; proxy refuses `signMessage` (job `address` from L2)     | `syncWallet` asks for no `signMessage`, calls no LNURL server |
| L1   | wallet-api               | table, job `address`, `GET /v1/wallet/spark/lightning-address`                     | `test:spark` and `check:architecture`                         |
| L2   | wallet-api (sync)        | job `spark.address`, proxy register check, derivation                              | register against a local LNURL server on regtest              |
| L3   | DFXswiss/packages        | device rule of section 4, derivation, `WalletApi` route                            | unit tests of every message of section 4                      |
| L4   | deployment configuration | LNURL server, internal route, edge rules                                           | the public surface of section 9, checked from outside on DEV  |
| L5   | DFXswiss/app             | Receive shows the address and its states                                           | UI tests of `pending`, `registered`, `failed`                 |
| L6   | wallet-api               | configuration pull request: `stg.ts` and `prd.ts` together                         | live test on Staging, described below the table               |

L0 can come first and on its own (until L1 adds the key, L0 treats it as off: it builds no LNURL server client and
forwards no `signMessage`); L1 before L2 and L3; L5 after L3; L0, L2, L3 and L4 before L6. L0 and L3 also come
before `walletFamilies.spark` is switched on in any environment, and every app build that can answer Spark sign
requests includes L3 before then; `enabled` of `@dfx.swiss/wallet` ([spark-spike.md](spark-spike.md), introduction)
is switched on only in such builds. #216 changed the `walletFamilies.spark` line in `dev.ts`; whether every app build
that answers Spark sign requests there includes L3 is decided in `DFXswiss/packages` and the app, not in this
repository.
Without L3 the device signs a job-`session` challenge of plain bytes without the
identity-proof title (section 4), also a transfer message from before `v2`, which has no expiry, for a name known in
advance (section 5), and section 10 relies on that refusal. In detail:

- **L0.** While `walletFeatures.lightningAddress` is off, whatever `walletFamilies.spark` says, the sync service
  overwrites the default with `lnurlDomain = undefined`, so the
  SDK builds no LNURL server client (`resolve_lnurl_server_client`, `breez-sdk/core/src/sdk_builder.rs:1044`; F4); the
  test below confirms it with the Node build. The proxy signer refused every `signMessage` until L2, without a sign
  request; since L2 it forwards only the register of an `address` job (section 4). Accepted when `npm run test:sync`
  shows that a `syncWallet` of the pinned SDK on regtest, also with `walletFamilies.spark` on and the key off, asks the device for no `signMessage` and makes no request to
  an LNURL server (the claim's `prepareClaim` and the login's `signAuthenticationChallenge` stay allowed), and that the proxy refuses `metadata`, `recover`, `available`, `transfer-from`, `transfer-to`, `unregister`
  and the forms from before `v2`; and, as bypass tests, that it refuses each of these messages and a `register` when
  they come through `signAuthenticationChallenge` or the `userStatement` of `prepareStaticDepositClaim`,
  `startStaticDepositRefund` and `startWatchtowerExitRecovery`, without a sign request, while an operator challenge
  and a deposit statement still pass.
- **L1.** Migration with `spark_lightning_address` and the job `address` in `spark_sign_request`;
  `GET /v1/wallet/spark/lightning-address`, database only, behind `walletFamilies.spark` and the `walletFeatures` key
  `lightningAddress` (section 7), added to the README's list of Spark routes. L1 adds the key to every
  `src/config/environments/<env>.ts` off, under the deviation of `CONTRIBUTING.md`, "Feature configuration", point 7
  (owner decision of 2026-12-16: every switch of the step stays off); wherever `walletFamilies.spark` is off, the family guard refuses the route first, so the key
  has no effect there. Where it is on is stated only in `src/config/environments/<env>.ts`.
  Accepted
  when `npm run test:spark` (route, table, grants, 100 % coverage; the guards run in the order family
  (`SparkFamilyGuard`), `WalletFeatureGuard`, session, and with `walletFamilies.spark` on and the key off the route
  answers 403 `WalletFeatureDisabled` before the session check), `test/wallet-features.spec.ts` and `npm run check:architecture` (the route
  reaches nothing outside the database) pass.
- **L2.** The job `spark.address` of section 7, the proxy's register check bound to the row, and the derivation of
  section 5 with fixed test vectors. Accepted when, in `npm run test:sync`, a wallet with scripted device answers
  gets `registered` with the derived name from an LNURL server of the sync service's pin with its own Postgres on
  regtest, reached through a host entry with `Host` = the address domain; a refusal, a timeout, 409 and 429 give the
  codes of section 6, and a second identity with a forced colliding name ends `failed` with `name-taken`; with the
  family on and the key off, a `syncWallet` asks for no `signMessage`, makes no LNURL call and logs no metadata step.
- **L3.** `@dfx.swiss/wallet`: the rule of section 4 for the job `address`, the derivation with the same test vectors,
  the address in the wallet state; `@dfx.swiss/core`: `WalletApi` for the new route. Accepted when unit tests show
  that a register message is signed only with the device's own name, domain, description and a fresh timestamp, that
  every other message of section 4, the forms from before `v2`, a DFX login text and the proof title are refused, that
  every LNURL message form, the register included, is refused through `signAuthenticationChallenge` and each
  `userStatement` call under every job (bypass tests), and that the shown address equals the derivation.
- **L4.** Per environment:
  the LNURL server at the sync service's pin with its own database, allow-list, mainnet
  Breez API key and `--scheme https`; the internal route from the sync service's container (section 3); the edge
  rules of section 9 on the address domain. Accepted when, on DEV from outside, the public paths answer JSON with the
  headers of section 9, while `/lnurlpay/*`, `/verify/<hash>`, `/webhook`, `/health`, other methods, malformed names
  and an `amount` (millisatoshi) or `comment` over the bound of section 9 and a repeated `amount` or `comment` get the edge's 404, and no response is ever `text/html`; and when, on DEV,
  the cleanup job of section 10 deletes `invoices` rows and their comments older than 8 days while the server keeps
  answering, the edge answers 429 above 600 invoices per minute, the disk alarm fires in a test, and the server's
  invoice lifetime (at most 7 days), the measured invoice, comment and registration row sizes, the expected wallet
  count and the volume size of section 10 are recorded; and when, after a name is registered, switching either
  `walletFamilies.spark` or `lightningAddress` off makes the edge answer its lookup and invoice paths with 404.
- **L5.** Receive shows the address with copy and QR code, and the `pending` and `failed` states. Accepted with UI
  tests of the three states; the app reads the address only through `WalletApi`. Once L0 to L4 are in (the `dev.ts` switch
  lines were changed by #216), also live on DEV: a new wallet gets its address at the first session; an outside wallet pays 1000 sats to it while the device is
  offline and the payment completes; the next session claims it.
- **L6.** Isolated configuration pull requests, each only on a person's order (`CONTRIBUTING.md`, "Development and
  release workflow"), each only for an environment where `walletFamilies.spark` is already on (switched by a configuration pull request of
  its own before, each pull request changing one switch line per file):
  the `dev.ts` lines were changed by #216, so L6 is one that changes the `lightningAddress` line in `stg.ts` and
  `prd.ts` together (and in `loc.ts` when the order names it), after a separate pull request has changed their
  `walletFamilies.spark` line, so `stg.ts` and `prd.ts` stay equal and the deployed Staging and Production differ only during
  that ordered release, while it is tested on Staging; only the owner merges into Production. Accepted live on Staging: a new wallet gets its address at the first session; an outside wallet pays 1000 sats to it while the device is
  offline and the payment completes; the next session claims it; the same passkey on a second device shows the same
  address.

## 13. Findings and open points

Findings, where the decided setup does not work exactly as stated:

- **F1, the verify path.** The decision names `/verify/<hash>` as public. The server hands out
  `https://<domain>/lnurlp/verify/<hash>` (`breez-sdk/lnurl/src/routes.rs:788-791`, and the same in `0.28.3`) and keeps
  `/verify/<hash>` only for URLs that older versions handed out (`main.rs:578-579`). So the edge must make
  `/lnurlp/verify/<hash>` public; `/verify/<hash>` is not needed. Owner: confirm the path list of section 9.
- **F2, verify never settles without the webhook.** `/verify` reports `settled: true` only after the SSP webhook
  stored the preimage (section 8). With the payment webhook out of scope, every invoice reads as not settled, paid or
  not. Since the first version has no webhook (owner decision of 2026-12-07, section 1), the owner still chooses
  between keeping verify public knowing that it never settles, and keeping it off the edge (the invoice answer still
  names the URL, and LUD-21 payers then see an error there).
- **F3, one field for server and domain.** There is no separate server URL (section 3). It works with the internal
  route of section 3, which requires a host entry for the address domain in the sync service's container and
  `Host` = the address domain on that route.
- **F4, the default domain, settled by L0.** `defaultServerConfig('mainnet')` names Breez's hosted server
  `breez.tips` (`breez-sdk/core/src/sdk/mod.rs:257-260`; `0.28.3` 269-271); with it, every `syncWallet` would read the
  payment metadata from that server and ask the device for a `signMessage` of a `metadata` text. The sync service
  always overwrites that default (`src/sync/spark/spark-sdk-build.ts:48`): with `undefined` while `lightningAddress`
  is off, so the SDK builds no LNURL server client (`test/sync/spark/spark-sdk-lnurl.spec.ts`), and with the
  environment's own server while it is on (L2).
- **F5, the LNURL server's version.** The decision reads the server at the wallet's pin `0.27.2`, but the sync
  service, the only client of the server's signed `/lnurlpay` API (the edge calls only the public GET paths), runs
  `0.28.3`. In `0.28.3` the description of a register is optional on
  the wire (`0.28.3` `breez-sdk/lnurl-models/src/lib.rs:34-41`) and the server has domain aliases; a `0.27.2` server
  requires the description. With the description always sent (section 7) both versions verify the same bytes, but
  the server should run at the sync service's pin and move with it.
- **F6, the LNURL server under the architecture rule: settled.** The self-hosted LNURL server asks the SSP for
  invoices and holds a Breez API key (sections 8 and 10). Owner decision of 2026-12-09: the architecture rule covers
  only wallet-api, the passkey wallet in packages and the app, so this separate program is outside its scope and the
  sync service registering with it is what rule 3 allows. [architecture-rule.md](architecture-rule.md) stays
  unchanged. The server keeps the limits of section 1: no wallet key, no access to wallet-api's database (only the
  registration data the sync service sends), no path into wallet-api or the device, the sync service the only caller of `/lnurlpay`, public traffic only through the edge.

Open points for the owner or for a run:

- **O1, DEV and STG domains.** Proposed: the landing page's DEV host for DEV and its STG host for STG. This repository
  names only the app hosts (`dev-app.dfx.swiss`, `stg-app.dfx.swiss`, `src/config/relying-party.ts`), not the landing
  page's, so the owner names them; each needs the edge rules of section 9. Spark runs on mainnet in every
  environment ([sync-service.md](sync-service.md), Spark), so DEV and STG addresses receive real satoshis.
- **O2, instances.** This design reads "one instance with its own database" as one per environment, each with only
  its environment's domain on the allow-list, so DEV never touches the production database. One instance for all
  three domains is possible as well (names are unique per domain); owner to confirm.
- **O3, linkability.** The derived name lets whoever knows a wallet's identity key compute its Lightning address
  (section 5). Accept, or choose random stored names and give up the device's exact check and the recovery without
  state.
- **O4, limits.** The rate limits of section 10, `maxSendable` (default 4,000,000 satoshis), and comments: the server
  advertises and stores comments up to 255 characters that the wallet does not show yet; proposed: the edge drops
  `comment` until the wallet shows comments.
- **O5, not in the first build.** Giving up an address (no account deletion exists; the device refuses `unregister`),
  and the bech32 LNURL form `/lnurlp/<name>` (needed only if the app shows an LNURL QR code instead of the address).
- **O6, to be measured or checked.** Acceptance of L2: a register through the proxy signers
  and a device with the delays of [spark-spike.md](spark-spike.md), section 4; that the SDK's Node build reaches the
  internal route through the container's host entry (its HTTP goes through the runtime's `fetch`). Acceptance of L5
  and L6: a payment to the address while the device is offline and its claim at the next session; of L4: the
  storage rule of section 10 (cleanup, row sizes, volume, disk alarm); the server's invoice lifetime.
- **O7, the Breez API key.** On mainnet the server does not start without a default API key, to which it attributes
  the receives (`main.rs:138-141`, 304-318; `breez-sdk/lnurl/README.md:148-154`). Which key each environment's server
  uses is the owner's decision; only that server reads it.
- **O8, a lost LNURL database.** Section 7, step 1 stops at a `registered` row, so after the server lost its database
  the wallet keeps showing an address the server answers 404 for. Open: reset such rows to `requested`, or register a
  `registered` row again when the server no longer holds its name; the same identity and name is a no-op on the server
  (section 6).
