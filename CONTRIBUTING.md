# Contributing

Changes to Wallet API come through a draft pull request against `develop`. Pull requests must not target `main` or
`staging` directly; how a change reaches `staging` and `main` is in the section "Development and release workflow".

## Architecture rule

Every endpoint reads and writes only the database of this service; only the separate sync service reaches providers
and other programs; the passkey wallet talks to this service only, except the DFX login for buy, sell, the banking
orders of the fiat balance, and granting the read-only DFX history credential, which the rule names (wallet data,
balances and history included, never comes through it). The rule is
[docs/architecture-rule.md](docs/architecture-rule.md). It is binding and comes before every other section here. A pull
request that adds an outbound call (HTTP, RPC, websocket, forwarding) to an endpoint, imports a network client outside
`src/sync/`, or lets endpoint code call the sync service is rejected.

`npm run check:architecture` checks the rule; it needs a Postgres database, see the rule. It is a heavy suite of the CI
start rule (section "CI start rule"): no pull request and no push starts it, it runs by hand as the job "Architecture"
of the GitHub Actions workflow `.github/workflows/wallet-api-heavy.yml`, and it is no required check. The rule itself
stays binding, and the reviews check it in the code. Today's violations are listed
in `test/architecture/known-violations.ts`: the check passes with them, fails on every violation that is not listed,
and fails on every listed one that is gone, so each step of [docs/sync-migration-plan.md](docs/sync-migration-plan.md)
removes its entries. Nothing may be added to that list. From step 9 of the plan on, the check is part of `npm test`.

## Where the logic lives

Wallet logic, data preparation, and calculations belong in this repository. DFXswiss/app stays a thin client. A pull
request that leaves that work in the app is incomplete, including work this service does not expose yet. The rule is
`README.md`, section "Where the logic lives".

For Bitcoin and EVM, balances, prices, fees, input selection, destination checks, history, the unsigned payment, and
submission belong in this service. The device holds the seed, derives an address from that seed, signs the WebAuthn
challenge, and signs the unsigned payment. It returns the signed payment.

Spark is merged and stays switched off by its switch `walletFamilies.spark` (`src/config/environments/<env>.ts`) until
it follows the architecture rule; it is completed rule-conforming, with its network traffic through
this service and the sync service, not from the device (there is no exception for Spark). This service may store the
Spark address and return destination checks and prices from its database. LNURL and Lightning-address lookups go
through this service, which answers from its database; only the sync service contacts the LNURL servers (until step
7b of docs/sync-migration-plan.md they are switched off). A pull
request that moves the seed or the private key into this service in plaintext is incomplete; a seed or an imported
private key reaches it only as device-made ciphertext, section "Seeds: device-encrypted ciphertext only".

## Seeds: device-encrypted ciphertext only

Seeds and private keys never reach this service in plaintext. A seed or an imported private key reaches it only as
ciphertext made on the device, never with the key to it, and nothing in the service can decrypt it. Three kinds of
secret are stored this way:

- An imported seed (M-03 part B): the rule for the imported seeds of measure M-03 part B, approved by the owner on
  2026-12-07 ("alles vollständig und professionell umsetzen", including this rule change). Routes and format:
  README.md, section "Imported seeds".
- The wallet's own seed of an account whose passkey has no PRF (feature `passwordWallet`): the device wraps its data key
  under a key it derives from the user's personal password with Argon2id, and the service stores the ciphertext, the
  wrapped key, and the public Argon2id parameters. The owner's requirements for the DFX Wallet ask for passkeys without
  PRF with a mandatory personal password; this extension of the rule came with the pull request that adds the feature
  and was approved by the owner on 2026-12-08, with the order to merge the wallet requirements completed in full.
  Routes and format: README.md, section "Password wallet".
- An imported private key (a `private-key` wallet, feature `walletManagement`): the owner's product requirements for
  the wallet (section 3: private keys and seeds are encrypted on the device, only encrypted secrets are stored
  centrally) put it under the same rule and format as an imported seed; only its public key arrives in plaintext.
  Routes and format: README.md, section "Wallets".

One key goes the other way: the reload secret of a session (feature `sessionReloadSecret`, README.md, "Reload
secret"). This service makes it, stores it with the session and hands it out only while the session is live; the app
encrypts the recovery words it keeps for a page reload under it as well as under a non-extractable key of the browser,
so a copy of the browser profile cannot open them once the session has ended. The words, their ciphertext and the
browser's key never reach this service, so it still cannot decrypt anything. This exception came with the pull request
that adds the feature, by the owner's decision of 2026-12-11 on DFXswiss/app#1878 ("Finding 1: A ... wallet-api hands
out a per-session secret only while the session is valid, and the stored words are also encrypted with it"). A pull
request is incomplete when it lets the reload secret outlive the end of its session (sign-out, revocation) in the
database, hands it out for a session that is not live, or lets that ciphertext reach this service.

A pull request is incomplete when it lets a seed, a BIP-39 passphrase, a private key, a PRF output, a personal
password, a key derived from one, a data key, or a key that wraps one reach this service in plaintext (in a request, a
response, a log, the database, or a backup); when it adds code that could decrypt a stored ciphertext or wrapped key, or
derive a key from a password (`test/encrypted-secret/imported-seed.controller.spec.ts` checks `src/` for both); when it
weakens the minimum Argon2id parameters of README.md, section "Password wallet"; or when it logs a stored ciphertext or
wrapped key. The one file that decrypts is the sync service's box of the DFX history credential,
`src/sync/dfx/credential-box.ts` (README.md, section "DFX history"): it opens only a credential that wallet-api sealed to
the sync service's own key, reads no table, and cannot open a stored seed, whose keys never reach the service; the same
test fails for any other file that decrypts and for a change of this file that reads a table. The seal of that
credential in wallet-api, `src/dfx-history/credential-seal.ts`, only encrypts; it derives the key with HKDF-SHA-256 from
the X25519 shared secret of a fresh key pair, never from a password, and the box uses that step. The test applies the
whole forbidden list to both files: the seal may contain exactly that one HKDF call and nothing else of it, the box only
the AES-GCM deciphering of the credential (no HKDF, no WebCrypto key derivation, no password key derivation).

The repository starts with `main` only. On a push to `main`, the `ensure-branches.yml` workflow creates `develop` and
`staging` from the new `main` head when a ref is absent; it never moves an existing branch. `staging` is fed only from
`develop`, through the release pull request (section "Branch flow and deployments").

The release pull requests `develop` -> `staging` and `staging` -> `main` are opened only by the Auto Release PR workflow,
as `github-actions[bot]`. A person does not open them. On the next push to `develop` or `staging`, the workflow closes a
pull request of either pair that anyone else opened and opens its own. It also closes, with a comment and whoever
opened it, every pull request of this repository from `develop` or `staging` into `staging` or `main` that is no pair
(`develop` -> `main`), because it shares the head SHA of a release pull request and fails its "Release source branch"
status. The status "Release PR from the bot" fails any
other author, and the status "Release source branch" fails a pull request into `staging` whose head is not this
repository's `develop` and one into `main` whose head is not this repository's `staging`.

A38 is the review and local CI standard. The job inventory is `.github/a38.json`. The branch scope is
`.github/pr-guard.json`. The guard enforces A38 on pull requests into `develop`. `staging` and `main` are excluded: their
only pull requests are the release pull requests, which carry changes that already passed A38 on `develop`, so the
bot-opened release pull requests get no A38 review comments. The guard reads `.github/pr-guard.json` from the default
branch, so the exclusion of `staging` needs the default branch `develop` (switch-over steps in the section on the two
gates below).

The standard is pinned at
<https://github.com/DFXswiss/agent/blob/4893350b5f6317a3f04a7a2607b44e03187acc10/docs/a38.md>.
The guard guide is pinned at
<https://github.com/DFXswiss/agent/blob/4893350b5f6317a3f04a7a2607b44e03187acc10/docs/a38-guard.md>.
The guard takes its AI attribution patterns from the Actions variable `A38_ATTRIBUTION_PATTERNS` (input
`attribution_patterns` of `a38-guard.yml`); without it every assessed pull request fails (section "Attribution
patterns" of the guard guide).

This is a public repository. The trusted `.github/pr-guard.json` sets `"public_ci_on_github": true`, so a pull request
needs no author local CI report: the guard records the reason `public repository`, and the required light checks of
`lifecycle.required_checks` are the Ready gate. The reviews, the required light checks and a pull request without
conflict stay required.

Required before every merge: these npm scripts, the light checks, pass on the head of the pull request. They run in
GitHub Actions on GitHub-hosted runners, one job each of `.github/workflows/wallet-api-ci.yml` (the check name in
brackets), and need no service. Without a green run of every light check on the head the pull request is not merged.
Each run stays under ten minutes: make a slow job faster instead of raising its `timeout-minutes`.

- `npm run format:check` passes (Format).
- `npm run lint` passes (Lint).
- `npm test` passes (Test; the `*.spec.ts` files, without the `*.db-spec.ts` database tests).
- `npm run build` passes (Build).

The heavy suites need a Postgres database. They are no required check and start only by hand, as jobs of
`.github/workflows/wallet-api-heavy.yml` (section "CI start rule"); each job starts its own Postgres server:

- `npm run check:architecture` (Architecture; needs `ARCHITECTURE_TEST_DATABASE_URL`, see
  [docs/architecture-rule.md](docs/architecture-rule.md)).
- `npm run test:sync` (Sync tests; needs `SYNC_TEST_DATABASE_URL`, see
  [docs/sync-service.md](docs/sync-service.md)): the database tests of the sync service, of sending through the
  database, of the price routes and the stored current prices (the migration `1799110000000-PriceTick`), of the
  encrypted secrets (imported seeds and the wallet seed of the password wallet, with the passkey step-up of a password
  change and the migration `1798810000000-PasswordWallet`), of the asset registry with the feature switches
  (`test/wallet-features.spec.ts`), of the receipts of chain transactions, of the pre-computed portfolio (its sync job,
  its routes, and the migrations `1798800000000-PortfolioHistory` and `1799120000000-PortfolioFiatHolding`), of the
  DFX history (its sync jobs, its routes, and the migrations `1798950000000-DfxHistory`,
  `1799130000000-HistoryPayoutKind` and `1799180000000-DfxTransactionAddress`) with its business receipts and
  CoinTracking export, of the wallets of an account
  (routes, the shared plaintext detector, and the migration `1799010000000-WalletManagement`), and of the fiat balances
  (their sync jobs, the route, and the migration `1799100000000-FiatBalance`), of the reload secret of a session (the
  route and the migration `1799140000000-SessionReloadSecret`), of the fee rates (the migrations
  `1799170000000-FractionalFeeRate` and `1799200000000-FeeHistogram`), of the live account events (the stream, its
  listener, and the triggers of the migration `1799210000000-LiveAccountEvents`), among them the grants of the two
  database roles, and 100 % coverage of their modules; it also runs the passkey database tests (`test/passkey/`), which
  are not counted in its coverage.
- `npm run test:spark` (Spark tests; needs `SYNC_TEST_DATABASE_URL` as well): the Spark endpoints, their tables and
  grants, and 100 % coverage of `src/spark/` and the Spark migration.

The A38 job inventory (`.github/a38.json`) and the required checks of `.github/pr-guard.json` cover only the four light
checks; the three heavy suites are listed as exclusions there. The rule that decides which checks start when is the
section "CI start rule" below.

The time limits keep every run of a pull request or a push, waiting included, under ten minutes:

- `wallet-api-ci.yml`: the jobs run in parallel with 8 minutes each. Its concurrency group is the branch (a release
  pull request: its number), never the commit: a newer push to the branch cancels the run of the older commit through
  `cancel-light-wallet-api-ci.yml`, and a newer start for the same branch cancels the older run, so no run waits.
- `wallet-api-heavy.yml`: the jobs run in parallel with 8 minutes each; it starts only by hand. A newer commit of the
  branch cancels it through `cancel-heavy-wallet-api-heavy.yml`.
- `ci-after-review-1.yml`: 2 minutes (a run takes about 10 s: two or three API reads and the dispatch).
- `cancel-light-wallet-api-ci.yml`, `cancel-heavy-wallet-api-heavy.yml`: no runner; their only job is skipped.
- `a38-pr-event.yml`, `release-pr-author.yml`, `release-source-branch.yml`: 1 minute each, for the release pull
  requests only. They only signal a pull request event; their completion starts the guard or `release-pr-status.yml`.
  A newer event of the same pull request cancels the older signal.
- `release-pr-status.yml`: 3 minutes. Its runs share one concurrency group, so a run waits at most 3 minutes for the one
  before it and ends within 6 minutes; signal and status end within 7 minutes after GitHub starts the signal run. Its
  sweep every 10 minutes is no pull request or push run and has the same 3-minute limit.
- `a38-guard.yml`: 4 minutes for a Review or local CI report comment, a finished dispatched light run, or an event of
  a release pull request (every other comment or completion skips its job, section "CI start rule"); the runs of one
  pull request share one concurrency group, so a run that waits for the run of the same pull request before it still
  ends within 8 minutes. The sweep of all open pull requests (schedule, or manual dispatch with `all_open`) may take 45 minutes; it
  is no pull request or push run.
- `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml`: build 5 minutes, then promote 2 minutes. A promote
  waits for the promote of the same tag in progress (a newer promote replaces a waiting one), so build, wait and promote
  end within 9 minutes.
- `auto-release-pr.yaml` waits for its own run in progress (a newer run replaces a waiting one): 4 minutes, so wait and
  run end within 8 minutes.
- `ensure-branches.yml`: 5 minutes; a newer push to `main` cancels the older run, the newer one does the same work.

The workflows use GitHub-hosted runners only, never self-hosted ones: `test/workflow-runners.spec.ts` (part of
`npm test`) fails on a `runs-on` that is not one of its GitHub-hosted labels, because a job whose label no runner serves
waits in the queue without an error. The same test pins the parts of `a38-guard.yml` that must stay those of the
template in DFXswiss/agent (triggers, concurrency, job condition, time limit, action inputs, and a pin equal to the one
of the standard below); its one deviation from the template is the CI start rule's set-aside runs (section "CI start
rule"). Pull requests from forks get no secret: the checks
of a pull request read none, its token is read-only, and nothing is built for deployment or published from a pull
request; images are published only on a push to `develop`, `staging` or `main` or by `workflow_dispatch`. Every action
from outside this repository is pinned to a full commit SHA.

No workflow uses `pull_request_target`; `test/workflow-triggers.spec.ts` (part of `npm test`) fails if one does. A check
of a pull request runs on `pull_request` with a read-only token and reads no secret. Work that needs a write permission
or a secret is split: an unprivileged `pull_request` workflow only names the event, and a `workflow_run` workflow that
runs from the default branch and never checks out or runs pull request code does the privileged part. The A38 guard
works this way, within the CI start rule (section "CI start rule"): `a38-pr-event.yml` runs without permissions only
for the release pull requests (into `staging` or `main`, its job only for `develop` -> `staging` and `staging` ->
`main` from this repository, opened by `github-actions[bot]`), and `a38-guard.yml` follows its completion through
`workflow_run`. An ordinary pull request has no signal run: it reaches the guard through Review and local CI report
comments of the authors the section "CI start rule" lists (`issue_comment`), through the completion of its dispatched light run (`workflow_run` of
`Wallet API CI`) and through the sweep at minutes 17 and 47. The guard finds the pull request by the run's head branch
and head SHA.

The two gates of pull requests into `staging` and `main` are the commit statuses "Release PR from the bot" (the author
is `github-actions[bot]`) and "Release source branch" (the head is `develop` of this repository for a pull request into
`staging`, `staging` of this repository for one into `main`, and that `staging` head carries no non-merge commit that is
on neither `main` nor `develop`, such as a commit made on `staging` or a squash or rebase merge of the release; the
sweep reads this through the compare API). `release-pr-status.yml` posts them with
`statuses: write`. It runs from the default branch only, so a pull request cannot change it: on a `schedule` every 10
minutes, on `workflow_dispatch`, and, for speed, on `workflow_run` when a signal completes: `release-pr-author.yml`
("Release PR author", job "Release PR author signal"), `release-source-branch.yml` ("Release source branch", job
"Release source branch signal") or `a38-pr-event.yml`. The signals run on `pull_request` without permissions and run
nothing of the pull request; their jobs run only for the release pull requests (another pull request into `staging` or
`main` gets its failing statuses from the sweep, section "CI start rule"). Every run reads all open pull requests into `staging` and `main` through the API (never
`workflow_run.pull_requests` or artifacts) and posts both statuses on each head, `failure` for every pull request whose
author is not the bot, whose head is not the expected branch of this repository, or, into `main`, whose `staging` head
carries a non-merge commit on neither `main` nor `develop`, also when its signal run is missing.

"Release source branch" also fails when `scripts/release-ancestry.sh` fails for the pull request: head and base must
have exactly one merge base, and into `main` every commit of `main` outside the `staging` head must be a release merge
of `staging` (a merge commit on the first-parent chain of `main` whose second parent is on `staging`). GitHub judges a
pull request against one merge base; with two (for example after `staging` was recreated from `main` while releases
still went `develop` -> `main`) it may report a conflict for content that merges cleanly (DFXswiss/app#1854). The
compare API returns one merge base and cannot tell, so `release-pr-status.yml` checks out the default branch with the
history of every branch and fetches the head commit of the pull request as objects only; the script is the default
branch's. `auto-release-pr.yaml` runs the same script for each pair before it skips an open release pull request or
opens a new one and fails its run when the script fails. The repair the script prints is a merge commit built locally
(`git merge origin/main` on a branch of `staging`, merged into `staging` through a pull request), because a pull
request between the two branches on GitHub shows the same false conflict. `test/release-ancestry.spec.ts` runs the
script's cases (`scripts/release-ancestry.test.sh`).
A pull request that deletes or renames its signal workflows therefore still gets a failing status within one sweep. A
fork pull request's signal run may wait for the approval of its workflows; the sweep does not wait for it.

Statuses belong to a commit, not to a pull request. Every open pull request into `staging` or `main` at the same head
SHA is judged, and one failure fails the status of that SHA. So a pull request from a fork whose head is the SHA of
`develop` shows the bot pull request's green statuses only until the next run of `release-pr-status.yml` (at most one
sweep, about 10 minutes); then both pull requests show the failure until the fork pull request is closed.

What GitHub does when a check run and a commit status share a required name: "If a check and a commit status have the
same name, both must pass when that name is required"
(<https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks>).
A pull request that adds its own job named "Release PR from the bot" or "Release source branch" therefore does not pass
the branch rule while the status of that name fails. What remains:

- Before the first status of a new head arrives (one signal run, or at most one sweep of about 10 minutes when the
  signals are removed), only such a faked check run carries the name, and nothing documented makes GitHub wait for the
  status: in that window the branch rule does not block the merge.
- A pull request from a branch of this repository can give its own `pull_request` job `statuses: write` and post a
  passing status under either name, which stands until the next run of `release-pr-status.yml`. A fork pull request
  cannot; its token is read-only.

Both are open as long as the branch rules accept the names from GitHub Actions, because the jobs of a pull request and
`release-pr-status.yml` share that source. The fix is to require both names from a dedicated source the pull request
cannot use: a GitHub App whose key is stored only in an environment that only the release branches may deploy to, with
the required checks of the branch rules of `staging` and `main` pinned to that app, and `release-pr-status.yml` posting
the statuses with that app's token. Until then the branch rules of `staging` and `main` must require exactly the two
names, "Release PR from the bot" and "Release source branch", and accept them as commit statuses set by GitHub Actions;
the signal jobs have other names, and with no status and no check run of a required name the merge stays blocked.

The default branch decides which definition runs: GitHub runs a `workflow_run` workflow, `issue_comment` and `schedule`
only from the default branch, and the A38 guard reads `.github/pr-guard.json` from there. The default branch must
therefore be `develop`. While it is still `main`, the old files of `main` run: the first release pull request
`develop` -> `staging` is held by A38 (the old `pr-guard.json` of `main` does not exclude `staging`) and gets no
"Release source branch" status, and the first `staging` -> `main` gets the failing old status "Main only from develop"
from the old `main-pr-status.yml` of `main`.

Required admin steps of the switch-over, after this change is merged into `develop` and before the first release pull
request is merged:

1. Set the default branch to `develop`. This starts `release-pr-status.yml` and makes the guard read the new
   `pr-guard.json`.
2. Branch rule of `main`: require "Release PR from the bot" and "Release source branch" instead of "Main only from
   develop" (and no longer "Full-stack E2E").
3. Branch rule of `staging`: require "Release PR from the bot", "Release source branch" and the checks of
   `wallet-api-ci.yml`.
4. Close the old release pull request `develop` -> `main`; it fails "Release source branch" and is replaced by
   `develop` -> `staging`.

Reviews follow [REVIEW.md](REVIEW.md).

Commits must be signed.

Keep changes scoped to this service. Wallet API owns its database and its session tokens; it does not implement customer
identity verification, purchasing, selling, or banking orders for another service. Its one link to an account of another
service is the read-only DFX history link (README.md, section "DFX history"; table `dfx_link`): the user grants it, the
sync service reads the business transactions and the fiat balances of the DFX account with it (README.md, "Fiat
balances"), and nothing in this service can buy, sell, change, refund, or place an order through it. The banking
orders and their deposit instructions (and buy and sell, as before) go from the wallet to the DFX API through the DFX
login, the exception of the architecture rule. This rule
follows the owner's order of 8 December 2026 for the wallet product requirements ("make sure everything is completed in
full").

## Passkey wallet: permanent RP ID and frozen derivations

**Both rules below are binding, approved by the owner on 2026-12-11, and every review checks them.** The seed of a PRF
wallet exists nowhere but in the PRF output of its passkey, and that output depends on the RP ID and on every input of
the derivation. Changing either makes every wallet of an environment unreachable, on every device and in every later
client (browser extension, Android, iOS, desktop). The same rules are in the CONTRIBUTING.md of DFXswiss/packages and
DFXswiss/app.

### The WebAuthn RP ID is permanent

1. The RP IDs are `app.dfx.swiss` (`prd`), `stg-app.dfx.swiss` (`stg`) and `dev-app.dfx.swiss` (`dev`)
   (`src/config/relying-party.ts:8-13`, README.md lines 508-523; DFXswiss/packages
   `packages/wallet/src/config/environment.ts:13-27`). They never change. A passkey is bound to its RP ID for good, and
   the seed of a PRF wallet comes from the PRF output of that passkey (DFXswiss/packages
   `packages/wallet/src/derivation/v1.ts:12-48`), so a new RP ID would orphan every passkey and every wallet of its
   environment. `prd` and `stg` accept only their RP ID (`relying-party.ts:54-64`); `dev` also accepts another RP ID
   outside the DFX hosts (`:66-87`), so on `dev` its deployment setting keeps the RP ID, and that setting stays
   `dev-app.dfx.swiss`. `localhost` (`loc`, and the second relying party `PASSKEY_LOCAL_ORIGIN` of `stg` and `dev`,
   `relying-party.ts:90-130`) is for development and holds no customer wallet.
2. `dfx.swiss` is never an RP ID, and neither is any other parent of `app.dfx.swiss`: a page may request a ceremony for
   its own host or any registrable parent of it, so with `dfx.swiss` every subdomain of DFX could request the PRF output
   and derive the seed. `dev` and `loc` refuse these already (`relying-party.ts:72-83`).
3. The domain `app.dfx.swiss` is never given up, let lapse or put to another use. No code of a third party is ever
   hosted under it, and no other host that serves code lives below it (CONTRIBUTING.md of DFXswiss/app, section
   "Staging"). Its host must always be able to serve static files under `/.well-known/` with status 200, without a
   redirect and as `application/json`: later clients prove there that they belong to the RP ID (`assetlinks.json` for
   Android, `apple-app-site-association` for iOS and macOS, `webauthn` for related origins).
4. Later clients join through the same RP ID, never through a new one: a browser extension with a host permission for
   the RP ID's host, an Android app through Digital Asset Links, an iOS or macOS app through Associated Domains, another
   web origin through Related Origin Requests. Each signs in with the same passkey and derives the same seed. This
   service accepts one origin per relying party today (`relying-party.ts:54-88`; the localhost relying party of `stg`
   and `dev` aside, `:90-130`); a later client is added as a further accepted origin of the same RP ID, never as a
   second RP ID. A pull request that adds a second RP ID for an existing environment is rejected.

### Frozen derivations and formats

5. Version 1 of the following is frozen. Changing an input, a constant, an order or an encoding changes or breaks every
   wallet or every stored secret. The derivations run on the device (DFXswiss/packages, `@dfx.swiss/wallet`); this
   service stores and checks their results:

   - Seed derivation v1 (DFXswiss/packages `packages/wallet/src/derivation/v1.ts:12-24`, `:32-48`, `:75-77`): PRF input
     (`prf.eval.first`) is SHA-256 of the UTF-8 label `dfx.swiss/passkey-seed/prf/v1`; HKDF-SHA-256 over the 32-byte
     PRF output with salt `dfx.swiss/passkey-seed/hkdf/v1` and info `bip39-entropy-128` gives 16 bytes of entropy, 12
     English BIP-39 words, with the empty BIP-39 passphrase; pinned by the known-answer vectors of
     `packages/wallet/src/__tests__/fixtures/derivation-v1.json`.
   - The key of a `passkey-prf` slot (DFXswiss/packages `packages/wallet/src/encrypted-secret/encrypted-secret.ts:33-36`
     and `deriveSlotKey`): PRF input (`prf.eval.second`) is SHA-256 of `dfx.swiss/encrypted-secret/prf/v1`;
     HKDF-SHA-256 with salt `dfx.swiss/encrypted-secret/kek/v1` and info
     `passkey-prf|<wallet account id>|<credential id>`.
   - Envelope v1 (`src/encrypted-secret/encrypted-secret.format.ts:10-23`, `:126-135`, `:181-221`; on the device
     `encrypted-secret.ts`, `payloadAad` and `slotAad`): AES-256-GCM, `{ v: 1, alg: 'A256GCM', nonce, ciphertext }`,
     a 12-byte nonce and a 48-byte wrapped key, and these associated data of the payload and of a slot:

     ```text
     dfx.swiss/encrypted-secret|v1|payload|<purpose>|<wallet account>|<secret id>
     dfx.swiss/encrypted-secret|v1|slot|<purpose>|<wallet account>|<secret id>|<slot id>|<kind>|<binding>
     ```

     The binding of a `passphrase` slot is its Argon2id parameters as JSON without white space, fields in exactly the
     order `name, version, memoryKiB, iterations, parallelism, salt`, the order this service answers them in
     (`src/encrypted-secret/encrypted-secret.store.ts:77-93`); Argon2id version 19 with one lane
     (`encrypted-secret.format.ts:41-61`).

   - The payload of a password wallet's seed (DFXswiss/packages
     `packages/wallet/src/password-wallet/password-wallet.ts:91-129`): the UTF-8 JSON
     `{ t: 'wallet-seed', v: 1, mnemonic, createdAt }`, 12 English words.
   - The derivation paths (DFXswiss/packages `packages/wallet/src/derivation/bitcoin-keys.ts:12-17`, `:44-47`,
     `evm-keys.ts:9-13`, `keyring.ts:99-103`, `spark-keys.ts:10`): Bitcoin BIP-84 `m/84'/0'/0'` on mainnet
     (`m/84'/1'/0'` on testnet4 and regtest) with receive chain 0 and change chain 1; EVM `m/44'/60'/0'/0/i`; the Spark
     identity `m/8797555'/1'/0'`. The descriptors and xpubs this service stores follow them.

6. Every input of a derivation, a key or an associated data is a constant that is the same on every platform, or an
   input of the user (the PRF output, the password) or an id this service stores (wallet account, credential, secret
   and slot ids, the Argon2id parameters). Nothing specific to an origin, a host, a browser, an operating system, a
   device or an app build enters it: no origin or RP ID text, user agent, client data, authenticator data, credential
   public key, device id or local setting. This service never answers such a value as an input of a derivation.
7. A change comes only as a new version beside the old one: new labels (`.../v2`), a new `v` of the envelope or of the
   payload, a new path added beside the old ones, each with known-answer vectors of its own. Old versions stay readable
   forever: this service keeps accepting and answering v1, never deletes or rewrites a stored payload or slot to move it
   to a new version, and a new version is a new value of `v` or of the slot `kind`, never a new meaning of an old one. A
   PRF wallet of v1 stays on v1; moving it would need a new seed and a transfer of its coins, which only the owner
   decides.
8. A new `passphrase` slot asks for at most 256 MiB of Argon2id memory (`MAX_KDF_MEMORY_KIB`,
   `encrypted-secret.format.ts:41-61`; README.md, section "Password wallet"), because phones and browser extensions run
   Argon2id in one JavaScript thread and must unlock what a desktop set up. The ceiling applies to every slot a route is
   sent, never to a stored slot: a slot stored under the former ceiling of 1 GiB is answered as stored, and until the
   next password change a further secret under its parameters is refused (400 `EncryptedSecretInvalid`). Raising the
   ceiling needs the owner's decision.
9. A pull request that changes anything listed in 5 to 8 other than by a new version beside it is rejected; reviews
   report it as a defect.

## CI start rule

The owner's rule, binding for every workflow of this repository: **No CI before Review 1.**

1. On a pull request no run that takes a runner starts before a Review 1 comment for its current head exists: no light
   check, no control or signal workflow (`a38 pr event`, `dfx pr guard`, `Release source branch`, `Release PR author`,
   `Release pull request status`, or any later scanner, review bot, notice or canceller), and nothing of the platform's
   CI controller. The label `ci` does not lift this, and a new commit voids it until a Review 1 comment names the new
   head. The one exception are the runs of the review process itself: the gate and the guard run a job for the A38
   comments of the listed authors (section "Runs on comments are part of the review process"); they build and test
   nothing.
2. Draft or not, once the Review 1 comment for the head exists only the light checks start automatically; a draft also
   needs the label `ci`.
3. Heavy suites never start automatically (no push, pull request, comment, label, ready for review, `workflow_run`,
   schedule, A38 guard or CI controller). They start only by hand, by a person or on a person's explicit order. No suite
   is deleted; each stays runnable by hand.
4. A newer commit cancels everything of the older one at once (light runs and heavy runs of its branch). The deploy
   workflows keep their serialization: a run in progress is never cancelled, and a newer run replaces a waiting one of
   the same group. This does not hold in the cases that section "Limits of the
   cancellers" lists: the close of a conflicted pull request, a newer commit that leaves a release pull request
   conflicted, a skip instruction (the `[skip ci]` markers or the trailer `skip-checks: true`) in a push or in the head
   commit of a pull request, and a branch created before this rule until `develop` is merged into it once.
5. The only exception: the release pull requests that `auto-release-pr.yaml` opens (`develop` -> `staging` and
   `staging` -> `main`, head branch in this repository, opened by `github-actions[bot]`). By the rule of this repository
   they get no review comments (section "Merging"), so they keep their light checks automatically, draft or not, and
   the signals of their status (below).

A Review 1 comment for the head is an issue comment on the pull request whose author is a person (`user.type` not
`Bot`) with the association `OWNER`, `MEMBER`, `COLLABORATOR` or `CONTRIBUTOR` (GitHub's `author_association`; an
organization member with a private membership shows as `CONTRIBUTOR`) and write, maintain or admin permission on this
repository (the gate reads it through `GET /repos/{repo}/collaborators/{login}/permission` before it dispatches
anything), or whose author is the platform's GitHub App, `dfx-agent[bot]` with `user.type` `Bot`, its only current
login (the A38 guard counts only the pull request author's review comments, so a pull request the App `dfx-agent`
opened gets its Review 1 from that App; an App is no collaborator and needs no permission check). The association is
never accepted for a bot: GitHub gives an App or bot account the association `CONTRIBUTOR` once one of its commits is
on the default branch (until then it shows `NONE`; a condition must hold for either), so every condition
checks `user.type` first, and any other bot is refused whatever its association (`github-actions[bot]`,
`renovate[bot]`, `dependabot[bot]`, ...). A login no App holds is never listed, because anyone could register it later. The
comment holds `<!-- A38-REVIEW:v1 -->`, a first-run title line
`First review with <reviewer>` (or `Erster Review mit <reviewer>`), and in the JSON block between the markers `"head"`
equal to the pull request's current 40-hex head and zero defects, written compactly as A38 writes its JSON:
`"defects":0`, without a space. A spaced form such as `"defects": 0` does not start the gate (its job condition looks
for the compact text); post the comment again in the compact form, or a person starts the gate by hand, which parses
the JSON. Any reviewer counts, as for the A38 guard: a
platform review session titles it `First review with Review session <ID>`, a local review run
`First review with <model>`. When the JSON block lists its lanes, they are exactly the first run (`conformity-a` with
`logic-a`). A second-run comment (`Second review with ...`, lanes `conformity-b` with `logic-b`) or a comment with both
runs is none.

### The gate

`.github/workflows/ci-after-review-1.yml` ("ci after review 1") runs on every new issue comment, but its only job runs
only for a comment on a pull request that holds `<!-- A38-REVIEW:v1 -->`, `First review with ` or
`Erster Review mit ` (any reviewer) and the text `"defects":0` (the compact JSON A38 writes), and whose author is a
person (`user.type` not `Bot`) with the association `OWNER`, `MEMBER`, `COLLABORATOR` or `CONTRIBUTOR`, or the
platform App (`dfx-agent[bot]` with `user.type` `Bot`); for every other comment the job is skipped and takes no runner. It
checks out nothing and runs no code of the pull request. With `gh api` it reads the pull request and the comment and
checks that the comment has a first-run title line naming a reviewer, that its JSON names the current head with zero
defects (and, when it lists lanes, exactly `conformity-a` with `logic-a`), that the pull request is open, that its head
branch is in this repository, that its base is exactly `develop` (a release pull request runs its own light checks, any
other base gets none), that its head branch is none of `develop`, `staging` and `main` in any letter case (a back-merge into
`develop`: its close is keyed by its number and would not cancel a dispatch run of that branch, and a case variant such
as `Develop` would join the push group of `develop`, so the gate stops with a notice),
and for a draft that it carries the label `ci` (any letter case). Then it checks the
author's permission, deciding on the `permission` field of the answer (`admin`, `maintain` or `write`; a custom role
based on write shows `write` there, whatever its `role_name`; started by hand: of any author of such a comment): without it the
gate logs a notice and stops; a lookup that fails otherwise than with "not found" fails the run. A comment of the platform
App is accepted without that lookup. Then it reads every light workflow at the head SHA and dispatches it for the head
branch, only when that workflow declares the inputs `pr` and `head`:

```sh
gh workflow run wallet-api-ci.yml --ref <head branch> -f pr=<number> -f head=<head SHA>
```

The gate has no concurrency group, only the permissions it needs (`actions: write` for the dispatch, read for
contents, issues and pull requests), and no `${{` in its script: every value of the event reaches the script through
`env`. Its whole file is pinned by the test (below).

Every light job starts with the step "Check the dispatched head", before any checkout. On a dispatch, when `head` is no
longer the head of the branch (`inputs.head != github.sha`, a commit pushed between the gate's check and the dispatch),
it fails with "The branch moved after the gate's check; post Review 1 for the new head." On a `pull_request` run it
compares, in bash and so with letter case, the pair of head and base branch (`develop` -> `staging` or `staging` ->
`main`) and the head repository with this repository, and fails for anything else: the job condition compares these
names without letter case, as GitHub's expressions do. The job never ends skipped there, because a skipped required
check counts as passed: the race fails closed. It costs a few seconds of a runner and one guard job (the failed run's
completion starts the guard), only in that race. The step has exactly the keys `name`, `env` and `run` (the
comparison is in its script), so nothing can let it pass: no `if`, `continue-on-error` (also not as an expression),
`shell`, `timeout-minutes` or `working-directory`; no light job has `continue-on-error`, and neither a light job nor the
light workflow sets `defaults`, whose shell would replace the step's, or a workflow `env`. Each light job has only the
pinned keys (no `needs`, `container`, `services` or `strategy`), its pinned `runs-on`, its pinned `env` exactly (a
`BASH_ENV` would run code before the check) and exactly the pinned actions. No later step of a light job may run after the failed check, and
the test decides this without evaluating anything, whatever the event: in a later step's `if:` (the `${{ }}` wrapper
removed, function names in any letter case), a condition without a status function is allowed, because GitHub reads it
as `success() && ...`; with a status function only exactly `success()` or a top-level
conjunction that starts with `success() &&` (also `success() && (...)`) is allowed. Everything else is refused, such as
`always()`, `Always()`, `failure()`, `cancelled()` (it runs after the failed check when the run is cancelled),
`!success()`, `always() == 1` or `always() && 1 == '1'`, unless the step is an exactly pinned cleanup step; no light job
has one. A condition that still holds `${{` or `}}` after removing one outer
`${{ }}` around the whole value is refused in every case, also inside quotes: GitHub splits such a value into a
`format(...)` of its parts and drops the implicit `success() &&`, so `success() && '${{ always() }}'` would run after
the failed check. GitHub runs `issue_comment` workflows only from the
default branch (`develop`), so a change of the gate takes effect once it is merged into `develop`. The gate has no
concurrency group: a comment run whose job is skipped must never replace or cancel a real gate run in a shared group,
and two real runs for the same head only dispatch the light checks twice (the second cancels the first).

### How CI starts

- Post the Review 1 comment for the head. That is all for a pull request that is not a draft.
- On a draft, set the label `ci` first and then post the Review 1 comment. In the reverse order nothing starts: a
  person then starts the gate by hand (`gh workflow run ci-after-review-1.yml -f pr=<n>`) or posts the Review 1
  comment again. This order is the rule; there is no trigger on the label (a `labeled` trigger would take a runner
  when the label comes before Review 1) and no schedule that looks for it (it would run all day).
- A person can start the gate by hand for a pull request (it runs from the default branch); it then looks for a Review 1
  comment for the current head among all comments of the pull request and dispatches the light checks only when it
  finds one:

  ```sh
  gh workflow run ci-after-review-1.yml -f pr=<n>
  ```

- Old branches: before it dispatches, the gate reads each light workflow as the head commit has it (as data, through
  `gh api repos/<repo>/contents/.github/workflows/<file>?ref=<head SHA>`). It dispatches, always with `-f pr -f head`,
  only when that workflow declares the input `head` (with `pr`): only such a workflow carries the head check. A branch
  created before this rule carries the old light workflow, whose `workflow_dispatch` has no inputs: the gate
  dispatches nothing for it and logs the remedy, "Take develop into the branch once, then post Review 1 for the new
  head." The same holds for a workflow at the head without `workflow_dispatch`, or no such file there. Any other error
  fails the gate's run.
- Required checks on old branches: until the remedy, the gate dispatches no light run for such a branch. Check runs
  belong to the commit, not to the pull request, so a check run of the same commit from another run may still show on
  it; only a run dispatched by the gate or started by a person for that head counts. The remedy for every old branch is
  to merge `develop` into it once (it then carries the current workflows) and post the Review 1 comment for the new
  head.

- A person can start the light checks of a branch of this repository directly (for example for this repository's own
  pull request that brings the gate, before it is merged into `develop`):

  ```sh
  gh workflow run wallet-api-ci.yml --ref <branch> -f pr=<number> -f head=$(git rev-parse origin/<branch>)
  ```

  With a `head` that is not the branch's head every job fails in its first step.

- Pull requests from forks: a fork's branch cannot be dispatched in this repository, so the gate dispatches nothing for
  them (its log says so), and a fork pull request into `develop` has no run of its own. Never push a fork's head to a
  branch of this repository and dispatch it: its workflows and scripts would run with this repository's token and
  secrets. Instead, a person with write access takes the change into a branch of this repository by a new commit, only
  after a review confirmed that no `.github/` change and no workflow or script change of the fork is taken over
  unreviewed; that branch's own pull request then follows this rule.
- Release pull requests (`develop` -> `staging`, `staging` -> `main`, opened by the release automation) are the
  exception of point 5: their own `pull_request` runs start the light checks only, draft or not; the gate dispatches
  nothing for them (its base is not `develop`), and no heavy suite starts.

### Where the workflows run from

GitHub reads a workflow from a different commit per event, and this decides which version of a file acts:

- The gate (`issue_comment` and its manual start) and the guard (`issue_comment`, `workflow_run`, `schedule` and its
  manual start) run from the default branch (`develop`): a change of either takes effect once it is merged there, and a
  pull request cannot change them for its own runs.
- A dispatched light run runs the light workflow of the ref the dispatch names, the head branch of the pull request;
  the gate reads that file at the head SHA first and dispatches only a version with the head check.
- The cancellers run from the commit of their event: on a push, the pushed commit; on a closed pull request, the
  pull request's last merge commit.
- A release pull request's own `pull_request` runs read its merge commit.

### Limits of the rule for changes to workflow files

A pull request's own changes to workflow files take effect before Review 1: a commit that adds or changes a workflow
with a `push` or `pull_request` trigger can start a runner on its own push, before any review. The claim that a
dispatch whose head moved fails in its first step holds only while the tip of the branch keeps that first step: a
dispatch runs the workflow file of the branch's new tip. Changes to workflow files therefore need a person's review.

### Runs on comments are part of the review process

Two workflows run a job for comments, and only for A38 comments of the review process: the gate (above) for a
Review 1 comment with `"defects":0`, and the guard (`a38-guard.yml`) for a comment that carries the Review marker
`<!-- A38-REVIEW:v1 -->` or the local CI report marker `<!-- DFX-LOCAL-CI:v1 -->`, in both cases only by a person
(`user.type` not `Bot`) with the association `OWNER`, `MEMBER`, `COLLABORATOR` or `CONTRIBUTOR` (a private
organization member shows as `CONTRIBUTOR`) or by the platform App (`dfx-agent[bot]`, `user.type` `Bot`; no other bot,
whatever its association), and only on a pull request. The association
alone proves no write access (`CONTRIBUTOR` covers any earlier contributor too): the gate dispatches only after the
API shows the author's `permission` as `admin`, `maintain` or `write` (the platform App without that lookup); the guard
judges the evidence itself. These runs build and test nothing and run no code of the pull request: the gate (about
10 s) checks the comment and starts the light checks, the guard (up to 4 minutes) reconciles the review and report
state of the pull request. So a local CI report or a Review comment of such an author posted before
Review 1 gives a guard run; that is part of the review, not CI. Every other comment (any other text, any other author,
an issue) takes no runner.

### What runs when

Light checks (`.github/workflows/wallet-api-ci.yml`): Format, Lint, Build and Test, the required checks. They need no
service, database, browser or Docker build and take well under a minute each (Format 27 s, Lint 32 s, Build 24 s, Test
53 s on average). They start on `workflow_dispatch` (by the gate or a person, inputs `pr`
and `head`), on a push to `develop`, `staging` or `main`, and on `pull_request` into `staging` or `main` with the types
`opened`, `synchronize` and `reopened`, where every job runs only for a release pull request. There is no `labeled` and
no `ready_for_review` trigger: neither a label nor leaving draft starts CI. The concurrency group is
`light-wallet-api-ci-<branch>` (a release pull request: `light-wallet-api-ci-release-pr:<number>`; no branch name can
hold the colon, so the two never collide) with
`cancel-in-progress: true`.

Before Review 1 no CI runs on a pull request; only the review-process runs on the A38 comments above. What still
runs then is no pull request run: the pushes to `develop`,
`staging` and `main` (light checks, deploys, release automation; light checks about 1 minute, a deploy within 9
minutes, the release automation within 8), the guard's sweep at minutes 17 and 47 (up to 45 minutes) and the status
sweep every 10 minutes (up to 3 minutes). A push to a branch, and the close of a pull request, starts the cancellers,
whose jobs are skipped and take no runner.

Cancellers: `cancel-light-wallet-api-ci.yml` runs on every push to a branch other than `develop`, `staging` and `main`
(their push runs share the group of their branch and cancel each other), `cancel-heavy-wallet-api-heavy.yml` on every
push to any branch (a heavy run started by hand on a long-lived branch is cancelled by its next commit too), and both
on every closed pull request (`pull_request` with the type `closed`). Each joins the concurrency group of its workflow
for that branch (`light-wallet-api-ci-<branch>`, `heavy-wallet-api-heavy-<branch>`) with `cancel-in-progress: true`, so
GitHub cancels the run of the older commit, or every light and heavy run of a closed pull request's head branch, at
once. A closed pull request is keyed by its head branch only when the gate could have dispatched for it: head in this
repository, base `develop`, head none of `develop`, `staging` and `main`. Every other closed pull request (a release
pull request, a fork's, one whose head is a long-lived branch, one into another base) is keyed by its number,
`release-pr:<number>`, with a `:` separator that no branch name can hold: that is the group of its own `pull_request`
runs, so its close cancels them, and it never cancels a push run of a long-lived branch or a dispatch run of a branch.
Their only job is skipped by `if: false` and takes no runner. Their job names are no required check names: a skipped
job reports success, and under a required name it would count as a passed check.

Limits of the cancellers:

- GitHub starts no `pull_request` run for a pull request with a merge conflict, so the close of a conflicted pull
  request cancels nothing; its dispatched runs end by themselves within their time limits.
- A newer commit that leaves a release pull request conflicted starts no `pull_request` run, so the older run ends by
  itself within its time limits; its check runs stay on the old head. A canceller on the push of `develop` or `staging`
  into the release group would race the new `pull_request` run, so there is none.
- Skip instructions must not be used: the markers `[skip ci]`, `[ci skip]`, `[no ci]`, `[skip actions]` and
  `[actions skip]` in a commit message, and the commit trailer `skip-checks: true` or `skip-checks:true` (GitHub,
  "Skipping workflow runs"). A skip instruction in a push skips the cancellers of that push, and the run of the older
  commit goes on. One in the HEAD commit of a pull request also skips its `pull_request` runs, the close canceller
  included, so closing such a pull request cancels nothing.
- A branch created before this rule carries no cancellers and the old group names until `develop` is merged into it
  once. Until then a newer commit or the close of its pull request cancels no run started by hand on that branch (the
  gate dispatches nothing for it).
- GitHub compares concurrency group names without letter case. So no two branches may differ only in letter case, and
  no branch may be a case variant of `develop`, `staging` or `main`: they would share a group and cancel each other's
  runs.

A skipped light check is never green, although GitHub reports a skipped job as success and counts it as passing for a
required check. It arises only on a pull request into `staging` or `main` that is no release pull request (below). A
dispatched run whose `head` is no longer the head of the branch never ends skipped: its jobs fail in their first step
(above), and the commit that moved the branch gets its real run after its own Review 1. A pull request whose newest
light checks are skipped or failed gets a real `success` run before it is merged; the A38 guard requires `success` as
well.

A pull request into `staging` or `main` that is no release pull request cannot pass on skipped runs. Its light checks
and its signal jobs are skipped, but the branch rules of `staging` and `main` require the commit statuses
`Release source branch` and `Release PR from the bot`, which only `release-pr-status.yml` posts. No job of any workflow
carries one of those two names (the signal jobs are `Release source branch signal` and `Release PR author signal`, the
status job `Post release pull request statuses`; the test refuses a job with such a name), so no skipped check run can
stand in for them: GitHub matches a required check by its name, and until the sweep (at most 10 minutes, plus up to 6
minutes of waiting and running) posts the failing status, the required status is missing and blocks the merge as well.
There is no window in which such a pull request passes.

On a pull request into `develop` the order is: Review 1 (with the label `ci` set before it on a draft), the gate, the
light checks, then the guard, which runs on the completion of the dispatched light run and sets Ready; Ready starts no
run and stays.

The guard (`a38-guard.yml`) acts with `GITHUB_TOKEN`; GitHub starts no workflow run for an event that `GITHUB_TOKEN`
caused, so its Ready starts no run. A pull request held Ready by the guard's write hold without a real light run of its
head (no Review 1 for that head yet) is not merged. Check runs belong to the commit, not to the pull request: for an
ordinary pull request only a run dispatched by the gate or started by a person for that head counts, never a check run
of the same commit from another run.

Case variants of the release branches: GitHub's expressions compare without letter case, so the job conditions of the
release-only jobs (the light jobs on `pull_request`, `a38-pr-event.yml`, `release-pr-author.yml`,
`release-source-branch.yml`) also match a same-repo head such as `Develop` into `staging`. Each of these jobs therefore
starts with a step that compares head, base and head repository exactly in bash ("Check the dispatched head" in the
light jobs, "Check the release pull request" in the signal jobs) and fails for anything but `develop` -> `staging` or
`staging` -> `main` of this repository, before any checkout. Such a run ends failed, and the guard and
`release-pr-status.yml` follow only successful `pull_request` runs, so it starts neither. A case-variant head costs
only the seconds of the failing first steps.

Heavy suites (`.github/workflows/wallet-api-heavy.yml`, `workflow_dispatch` only): Architecture, Sync tests and Spark
tests, each with a Postgres service. Start them for a branch with

```sh
gh workflow run wallet-api-heavy.yml --ref <branch>
```

or in GitHub under Actions -> "Wallet API heavy suites" -> Run workflow, choosing the branch. A newer start for the same
branch, and a newer commit of the branch, cancel the older run. Locally they run as `npm run check:architecture`, `npm run test:sync` and
`npm run test:spark` against a Postgres database (docs/architecture-rule.md, docs/sync-service.md).

Release pull requests are opened as drafts by `auto-release-pr.yaml` as `github-actions[bot]`. Their `pull_request`
runs of `wallet-api-ci.yml` run the light jobs, draft or not (no label needed); GitHub may hold such a run for approval
("Action required", for example the runs of #125), and then a person approves it. The push run of the head branch
(`develop` or `staging`) runs the light checks on the same commit as well.

### Every workflow

| Workflow                                                                  | On a pull request before Review 1                                          | Starts                                                                               |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `wallet-api-ci.yml` (light)                                               | nothing                                                                    | gate or person (dispatch), push to `develop`/`staging`/`main`, release pull requests |
| `ci-after-review-1.yml` (gate)                                            | job skipped for every comment but a Review 1 comment                       | issue comment, by hand                                                               |
| `cancel-light-wallet-api-ci.yml`, `cancel-heavy-wallet-api-heavy.yml`     | no runner (job skipped)                                                    | push (light: other branches; heavy: every branch), closed pull request               |
| `wallet-api-heavy.yml` (heavy)                                            | nothing                                                                    | by hand only                                                                         |
| `a38-pr-event.yml`                                                        | nothing (release pull requests only)                                       | pull request into `staging`/`main`                                                   |
| `a38-guard.yml`                                                           | job skipped but for a Review or local CI report comment of a listed author | comments, dispatched light runs, release runs, sweep, by hand                        |
| `release-source-branch.yml`, `release-pr-author.yml`                      | nothing (release pull requests only)                                       | pull request into `staging`/`main`                                                   |
| `release-pr-status.yml`                                                   | job skipped for a signal that did not run                                  | signal completion, every 10 minutes, by hand                                         |
| `auto-release-pr.yaml`, `ensure-branches.yml`                             | nothing                                                                    | push to `develop`/`staging`, `main`                                                  |
| `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml` (deploy) | nothing                                                                    | push to their branch, by hand                                                        |

The guard consumes the comment markers `<!-- A38-REVIEW:v1 -->` (the Review comments) and `<!-- DFX-LOCAL-CI:v1 -->`
(the local CI report) (docs/a38-guard.md of the pinned agent revision); a comment of another author than a person
with `OWNER`, `MEMBER`, `COLLABORATOR` or `CONTRIBUTOR` or the platform App (a first-time contributor or another bot,
for example) reaches it through the sweep. Its own comments stay set aside
as in the template. Unlike the template it follows the completed light runs (`Wallet API CI`), but only dispatched ones
and successful `pull_request` runs whose head is `develop` or `staging` of this repository (a release pull request);
every other completion is set aside. A cancelled or skipped run never starts the guard: a dispatched light run that a new commit or
the close of the pull request cancelled (while the new head has no Review 1 yet) has the conclusion `cancelled`, and
the guard's condition (`github.event.workflow_run.conclusion == 'cancelled'` among the runs it sets aside, the same in
its concurrency group) skips its job, which takes no runner. The race of the head check costs one guard job: the failed
dispatched run is a completion the guard follows.

Control workflows build and test nothing: `a38-pr-event.yml`, `release-pr-author.yml`, `release-source-branch.yml` (one
concurrency group per pull request, a newer event cancels the older signal), `ensure-branches.yml` (a newer push to
`main` cancels the older run), `ci-after-review-1.yml`, and `a38-guard.yml`, `release-pr-status.yml` and
`auto-release-pr.yaml`, which are serialized by design (`cancel-in-progress: false`: the guard and the status sweep work
through every open pull request, the release automation must not stop half-way; a completion with nothing to do gets a
group of its own, so it never replaces a waiting run). A concurrency group holds one run in progress and at most one
waiting run: with `cancel-in-progress: false` a run in progress is never cancelled, and a newer run replaces a waiting
one of the same group, which ends cancelled; the newest run decides. Deploy workflows (`wallet-api-dev.yml`,
`wallet-api-stg.yml`, `wallet-api-prd.yml`) have no workflow concurrency, so each pushed head is built; their promote
job is serialized per tag with `cancel-in-progress: false`, so a promote in progress is never cancelled, a newer
promote replaces a waiting one of the same tag, and the newest head is published.

### The test of the rule

`test/workflow-ci-start-rule.spec.ts` (part of `npm test`, so of the light check Test) reads every workflow and fails
when:

- a workflow can take a runner on a pull request event (`pull_request`, `pull_request_target`, `pull_request_review`,
  `pull_request_review_comment`, `issue_comment`, `workflow_run`) without the gate: such an event is allowed only in
  the workflows listed for it, `pull_request` only with the branches `staging` and `main`, and every job of such a
  workflow carries exactly its pinned condition (the light job condition, the gate's comment condition, the guard's
  marker condition, release pull requests only, or the status job condition) or is skipped (`if: false`);
- a light workflow has a trigger other than `pull_request` (types exactly `opened`, `synchronize`, `reopened`), `push`
  to exactly `develop`, `staging` and `main`, and `workflow_dispatch` with the required string inputs `pr` and `head`,
  or its concurrency group is not exactly the pinned group (`LIGHT_GROUP` of `test/workflow-ci-rule.fixtures.ts`: the
  branch, a release pull request by its number) with `cancel-in-progress: true`;
- a canceller does not run exactly on its pushes (light: outside `develop`, `staging` and `main`; heavy: every branch)
  and on closed pull requests, has another group than its workflow for the branch (the test evaluates both groups for
  several branch names, for a closed pull request of a branch, of a release, of a fork and into another base), lacks
  `cancel-in-progress: true`, has a permission, or a job that is not skipped; or a light or heavy workflow has no
  canceller;
- the gate has a concurrency group, other permissions, or a `${{` in its script;
- a stable control workflow (the gate, both cancellers, the guard, `a38-pr-event.yml`, `release-source-branch.yml`,
  `release-pr-author.yml`, `release-pr-status.yml`) differs from its pinned normalised content hash (SHA-256 of the
  parsed file with sorted keys; comments do not count), or the gate's script from its pinned hash;
- a light job does not start with the step "Check the dispatched head" exactly as pinned (before any checkout, keys
  exactly `name`, `env` and `run`), a light job has `continue-on-error` in any form, a key outside its pinned set
  (`needs`, `container`, `services`, `strategy`, ...), another `runs-on`, `env` or actions than pinned, or a light job
  or the light workflow sets `defaults`, or the light workflow sets `env`;
- a pinned job condition's raw value is not a single expression (no `${{` at all, or one `${{ }}` around the whole
  value without `${{` or `}}` inside);
- the gate's script dispatches without the `permission` `admin`, `maintain` or `write` of a Review 1 author, decides
  on `role_name` instead of `permission`, accepts `read`, or ignores a failed permission lookup;
- a later step of a light job has an `if:` with a status function that is not exactly `success()` or a top-level
  conjunction starting with `success() &&` (`cancelled()` is refused), and is no exactly pinned cleanup step;
- a job outside the light workflow carries a required check name (Format, Lint, Build, Test, in any case), or a job of
  any workflow carries a required release status name (`Release source branch`, `Release PR from the bot`);
- the trigger set of a workflow differs from its pin: every workflow's triggers are pinned completely (names, branches,
  types, inputs, schedules, the workflows a `workflow_run` follows), so any other trigger (`status`, `check_suite`,
  `check_run`, `merge_group`, `repository_dispatch`, `pull_request_target`, ...), push branch or followed workflow
  fails, and so does a workflow without a pin;
- the gate starts any workflow but the light ones, or with another line than its one pinned dispatch with `pr` and
  `head`;
- this section no longer states the order for a draft (label `ci` first, then the Review 1 comment) word for word, or
  no longer documents the remedy for old branches;
- any job that starts automatically has a service or a container, starts a browser or a service, runs a heavy suite,
  starts a workflow (but the gate), uses Docker outside the deploy jobs, or a control job runs a build or test tool;
- a deploy or serialized control workflow loses its non-cancelling concurrency, a workflow other than a control
  workflow uses `schedule` or `workflow_run`, or a condition reacts to a label other than `ci`;
- a job of any workflow is not classified in `.github/a38.json`, or a workflow is neither required nor ignored in
  `.github/pr-guard.json`.

It also evaluates the pinned conditions with a small reader of GitHub expressions (`test/workflow-ci-rule.fixtures.ts`)
for pushes, release and ordinary pull requests, forks, comments of every author association, first-run titles of a
review session and of a local review run, second-run titles, stale dispatches and workflow completions. It pins the
gate's job condition word for word, and runs the gate's script against recorded GitHub answers through a stand-in `gh`
(head, defects, association, write permission, title and reviewer, first-run lanes, state, fork, base, draft and
label, the light workflow at the head), and the head check with bash, including a mutation of each of their checks.

## Development and release workflow

The binding development and release workflow of the DFX team rule set applies to this repository. Its binding core
(the branches and the release pull requests are in the section "Branch flow and deployments" below):

- Development, deployment, and switching a feature on are separate steps.
- A new feature is defined explicitly in the versioned configuration files named below: on for Develop, off for Staging
  and Production. A missing configuration is not allowed. Staging and Production always have the same feature
  configuration; a difference is a bug, with no exception (section "Staging equals Production").
- A feature can be merged and deployed safely while it is off, in the frontend, the backend, the API, and background
  processes; existing behaviour does not change by accident.
- An AI agent, on its own and within its existing permissions, develops and tests locally, merges its feature pull
  request into Develop and tests the feature there, then merges the release pull request from Develop into Staging
  that the release automation opened, and tests there that the feature is really off and has no unintended effect,
  together with regression tests of the existing functions. Then it reports to a person that the change is ready for
  Production. A failed test stops it: it goes on to no further stage and reports no successful release.
- Switching an existing feature on or off is a pull request of its own that changes only the line of that switch in
  each environment file it switches (section "Switch changes"): no test, fixture, document, code change, bug fix,
  refactoring, or unrelated configuration change. An agent prepares and opens
  it only after an explicit order of a person and never decides on its own to switch a feature on or off. To switch a
  feature on, the agent changes the switch line in `stg.ts` and `prd.ts` (and in `loc.ts` when the order names it),
  merges into Develop (no new functional
  test there), merges from Develop into Staging, tests the feature and runs regression tests there, and reports to a
  person that it is ready for Production; after a failure it recommends no release. Switching a feature off also needs
  such a pull request and an explicit order of a person, and it too changes the line in `stg.ts` and `prd.ts` together.
- Only the owner merges into `main`, the branch of Production. Production is rolled out only after two valid approvals
  from whitelisted keys (section "Production rollout").

### Merging

An AI agent merges a pull request into `develop` itself once every condition of this repository is met on the final
head of that pull request:

- every required check is green on that head (the checks of `wallet-api-ci.yml` listed above); a failed, cancelled,
  skipped, or missing check is not green. The light checks of that head come from the gate after its Review 1 comment
  (section "CI start rule"); a pull request held Ready by the guard's write hold without them gets them first;
- the comments of both reviews ([REVIEW.md](REVIEW.md), A38) name exactly that head and report no finding;
- the A38 report or its waiver covers that head where the guard requires one;
- the A38 guard has taken the pull request out of draft;
- GitHub reports no conflict with the base;
- the branch rule of the base is satisfied, a required approval included: while a rule requires one, the agent merges
  only after a person has given it.

An AI agent also merges the release pull request from `develop` into `staging` itself. That pull request carries only
changes that already passed the conditions above on `develop`. The A38 guard leaves it out (`.github/pr-guard.json`
excludes `staging`), so no review comments are written for it and the guard does not take it out of draft. Its
conditions on its final head are:

- it was opened by the release automation, and its head is `develop` of this repository;
- every required check is green on that head, from a real run (a skipped light check is not green);
- GitHub reports no conflict with the base;
- the branch rule of `staging` is satisfied, a required approval included: while a rule requires one, the agent merges
  only after a person has given it.

Its light checks start by themselves, draft or not: it is the one exception of the CI start rule (section "CI start
rule"; a run held for approval needs a person's approval first). Once these light checks are green on the head and the
conditions above are met, the agent marks the pull request ready for review and merges it. Marking a release pull
request ready for review starts no light check and no heavy suite; it starts only the signal jobs of
`a38-pr-event.yml`, `release-pr-author.yml` and `release-source-branch.yml` (their `ready_for_review` trigger, each
job a few seconds, its exact first step "Check the release pull request" and an echo), whose completion starts
`release-pr-status.yml` and the guard to read the new state at once. The trigger stays: without it the statuses and the
guard would wait for their sweeps.

For both, it merges with one explicit merge of exactly that head, never with auto-merge, and then checks that the pull request is
merged and its merge commit is on the base. A release pull request is merged with a merge commit, never squashed or
rebased. If a condition cannot be met, it does not merge and reports what is
missing. An AI agent never merges into `main`, the production branch: only the owner merges the release pull request
into `main`.

### Branch flow and deployments

Every pull request targets `develop`. The release path is `develop` -> `staging` -> `main`: a push to `develop` deploys DEV and a push to `staging` deploys STG; a push to `main` only publishes the image tag `latest`, and PRD is rolled out only after two valid approvals from whitelisted keys (section "Production rollout"). `.github/workflows/auto-release-pr.yaml` runs after every push to `develop` or `staging` (and by hand) and opens the release pull requests `develop` -> `staging` and `staging` -> `main` whenever the head has commits the base lacks and no such pull request is open; nobody opens a release pull request by hand. The check `Release source branch` fails a pull request into `staging` whose head is not this repository's `develop` and one into `main` whose head is not this repository's `staging`. Release pull requests are merged with a merge commit. An AI agent may merge into `develop` and, under the conditions of this file, the release pull request `develop` -> `staging`; only a person merges `staging` -> `main`.

`Release source branch` also fails a pull request into `main` whose `staging` head carries a non-merge commit that is on
neither `main` nor `develop` (a commit made on `staging`, or a squash or rebase merge of the release).

The rule of this repository, as of every DFX repository:

- A change goes from its feature branch to `develop`, from `develop` to `staging`, and from `staging` to `main`.
- `develop` deploys the Develop environment (DEV) only. `staging` deploys the Staging environment (STG) only, with the
  feature configuration of Production (`stg.ts`, equal to `prd.ts`). `main` is the branch of Production. No
  environment deploys from another branch, and `staging` never follows `main`.
- Deployments to Develop and Staging are automatic today: a merge into `develop` or `staging` rolls out its environment
  with no manual step and no approval between the merge and the rollout. Planned: a two-key gate for all environments,
  Develop and Staging included (owner decision 2026-12-12). Production is rolled out only after two
  valid approvals from whitelisted keys; a merge into `main` is not the production rollout (section
  "Production rollout").
- The release pull requests from `develop` into `staging` and from `staging` into `main` come only from the release
  automation: the release workflow of this repository (`auto-release-pr.yaml`) or the release function of the DFX
  platform. Nobody opens one by hand: no person, and no agent with `gh pr create`, the GitHub API, or an operation that
  opens a pull request.
- Host names of the environments have the form `<env>-<service>.<zone>` (for example `stg-app.dfx.swiss`), never
  `<env>.<service>.<zone>`.

Which branch publishes the image of which environment (`.github/workflows/`):

| Environment | Branch    | Workflow                                                                                                                               | Image tag | Environment file |
| ----------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------- | --------- | ---------------- |
| Develop     | `develop` | `wallet-api-dev.yml`, on every push to `develop`                                                                                       | `beta`    | `dev.ts`         |
| Staging     | `staging` | `wallet-api-stg.yml`, on every push to `staging`                                                                                       | `stg`     | `stg.ts`         |
| Production  | `main`    | `wallet-api-prd.yml`, on every push to `main`; publishes `latest` only; rollout after two key approvals (section "Production rollout") | `latest`  | `prd.ts`         |

The workflows publish the image tags; which server runs a tag, and with which `ENVIRONMENT`, is set outside this
repository, so the last column names the file meant for that environment. `test/release-workflows.spec.ts` (part of
`npm test`) pins the column "Branch" of this table: it fails when a release workflow runs on a push to another branch
or loses its check of the publishing branch. It also pins the pairs of `auto-release-pr.yaml` and the branches the
release gates judge. The image tag is not tested.

Where this repository still differs from the rule:

- Which server runs a tag is set outside this repository, so this repository does not show that a published `beta`
  or `stg` reaches its host without a manual step.
- Until an admin has made the switch-over steps of the section on the two gates above (default branch `develop`, the
  new required statuses of `main` and `staging`), the release flow does not work: no release pull request is merged
  before them.

Further settings outside the files of this repository: merge commits allowed for the release pull requests; no required reviewers and no wait timer on the environments; and
the rollout of the tags `beta` and `stg` to their hosts without a manual step today (planned: the two-key gate for all
environments of the section "Production rollout"; the tag `latest` is rolled out only after the two approvals from whitelisted keys).

### Production rollout

Production is rolled out only after two valid approvals from whitelisted keys. A merge into `main` by a person
is not the production rollout.

Today Develop and Staging deploy automatically from `develop` and `staging`, without an approval. Planned: Develop and
Staging also need two key approvals; a two-key gate for all environments is designed and built in a task of its own
(owner decision 2026-12-12).

- `wallet-api-prd.yml` stays enabled and only publishes the image tag `latest` (and the commit SHA tag) on a push to
  `main`; so does the release by hand of [docs/release-image.md](docs/release-image.md), the fallback when the
  workflow cannot run. Publishing `latest` is no production rollout, and neither the
  published tag nor the notice `image-published` to the infrastructure may roll Production out.
- A pull agent on the production host that follows `latest` would roll out without the two approvals, so such an agent
  must not be armed there.
- Open point: no tool for the two approvals exists yet. Without both approvals, Production of this
  service is not rolled out. Until the tool exists, it is rolled out only by hand, after the two approvals.

### Feature configuration

The feature configuration of this repository is in `src/config/environments/`: `dev.ts`, `stg.ts`, `prd.ts`, and
`loc.ts` (local development and the test suite), one per value of `ENVIRONMENT`, of the type `EnvironmentConfig`
(`environment-config.ts`) and listed in `index.ts`. Today it has three sections: `walletFamilies` (`bitcoin`, `spark`,
`evm`, each `true` or `false`), `walletFeatures` (one switch per feature that is deployed before it is released, the
list `WALLET_FEATURES` of `src/config/wallet-features.ts`, each `true` or `false`; README.md, "Features"), and
`walletLookups` (`lnurl`, `ens`, each only `false` until step 7b of
[docs/sync-migration-plan.md](docs/sync-migration-plan.md)). Feature switches live only in these files; no environment
variable sets one (README.md, "Wallet families"; the Bitcoin sync is the exception named in point 5 below). Secrets
and connection settings stay in environment variables. A new switch is a key of `EnvironmentConfig` or of one of its
sections, and all four files set it.

Equal feature configuration does not make Staging equal to Production in every respect: networks and connections
differ outside these files, for example the test networks: the sync service may sync `BitcoinTestnet4` and
`BitcoinRegtest` on every environment but `prd` (the list `ALLOWED` in `src/sync/bitcoin/bitcoin-config.ts`; which
blockchains it syncs is set by `SYNC_BITCOIN_BLOCKCHAINS`), and wallet-api answers
`BitcoinRegtest` only on `stg`, `dev`, and `loc` (`src/bitcoin/chain/chain-networks.ts`, README.md "Optional
variables"). A test on Staging covers the feature configuration of Production, not its networks.

The DFX feature configuration model of the DFX team rule set, and where this repository stands:

1. One versioned file per environment (`dev`, `stg`, `prd`, and `loc` for local runs and tests) holds only non-secret
   boolean switches; secrets and connection settings stay in environment variables. Met.
2. The key set is a type over one list of features, so a missing or extra key fails the build; a test checks that every
   file has exactly the keys and only booleans, and that an unknown environment name is refused. Met:
   `Record<WalletFamily, boolean>` over `WALLET_FAMILIES`, `Record<WalletFeature, boolean>` over `WALLET_FEATURES`, and
   `Record<WalletLookup, false>` over `WALLET_LOOKUPS`; `test/environment-configs.spec.ts`,
   `test/wallet-families.spec.ts`, `test/wallet-features.spec.ts`, and `test/wallet-lookups.spec.ts`.
3. The environment is selected once at boot by `ENVIRONMENT`; a missing or unknown value stops boot and never falls
   back to a default. Met (`src/config/environment.ts`).
4. Code reads a switch only through one accessor, never the file directly. Partly met: the files are read only by one
   module per section, `src/config/wallet-families.ts` (`readWalletFamilies`, `WalletFamilies`),
   `src/config/wallet-features.ts` (`readWalletFeatures`, `WalletFeatures`), and `src/config/wallet-lookups.ts`
   (`readWalletLookups`, `WalletLookups`), and `test/environment-configs.spec.ts` fails when any other module of `src/`
   imports an environment file, by a relative path or by a `src/` path. Deviation: three accessor modules instead of
   one. Recommendation: one accessor over the whole `EnvironmentConfig` that the three modules use, in a pull request
   of its own.
5. A switched-off feature is off everywhere: its routes refuse before validation, database access, and outbound
   requests (`PUT /v1/wallet/addresses` after its session check, README.md "Wallet families"), its sync jobs do not
   run, and nothing calls its client; tests cover both positions. Met for `spark` (the Spark sync runs only while it is
   on, `src/sync/spark/spark-config.ts`), for `evm` (there is no EVM sync), and for `fiatBalances`
   (`GET /v1/wallet/fiat` answers 403 `WalletFeatureDisabled` before the session check; the fiat balance job
   (`dfx.fiat-balances`) exists only while it and `dfxHistory` are on, `src/sync/dfx/dfx-fiat-config.ts`, and logs
   nothing while it is off, and the matching of the merged history reads the movements only then;
   `test/fiat/fiat-http.spec.ts`, `test/sync/dfx/dfx-fiat-module.spec.ts`, `test/sync/dfx/dfx-module.spec.ts`,
   `test/sync/dfx/fiat-history.db-spec.ts`; the fiat holdings of the portfolio and the job `dfx.fiat-rates` exist only
   while it, `dfxHistory`, and `portfolioHistory` are on, `test/portfolio/portfolio-sync.db-spec.ts`,
   `test/portfolio/portfolio-http.db-spec.ts`); the family switch
   is tested in both positions for routes of all three families (`test/wallet-families.spec.ts`,
   `test/bitcoin-family-guard.spec.ts`, `test/addresses-family-guard.spec.ts`, `test/spark/spark-http.spec.ts`).
   Deviation: the Bitcoin sync jobs start from `SYNC_BITCOIN_BLOCKCHAINS` (`src/sync/bitcoin/bitcoin-config.ts`) and
   do not read the `bitcoin` switch, so they would keep running with `bitcoin` off; so would the timer of wallet-api
   that removes expired prepared Bitcoin payments from its database (`src/bitcoin/bitcoin-send.store.ts`).
   Recommendation: a follow-up that starts both only while `bitcoin` is on, with tests of both positions. The lookups
   have only the off position until their sync exists, so only that position is tested. Met for the wallet features:
   while a feature is off, its routes answer 403 `WalletFeatureDisabled` before the session check, validation, and
   database access (`WalletFeatureGuard`, which
   fails closed for a guarded route without a feature), a sync job of a feature is registered only while its switch is
   on, and `test/wallet-features.spec.ts` and the tests of each feature cover both positions
   (`test/dfx-history/dfx-history-http.spec.ts`, `test/sync/dfx/dfx-config.spec.ts`, `test/sync/dfx/dfx-module.spec.ts`
   for `dfxHistory`, `test/ultra-feature-guard.spec.ts` for `ultra`, `test/business-receipts/business-receipt-http.spec.ts`
   for `businessReceipts`, `test/send/bitcoin-cancel.controller.spec.ts` and `test/send/bitcoin-cancel.spec.ts` for
   `bitcoinCancel`, `test/price-value.spec.ts` and `test/send/bitcoin-send-fiat.spec.ts` for `fiatValues`).
   `fiatValues` is also the response field `fiat` of `POST prepare`, a route that stays on: while it is off, prepare
   reads no price and answers without it (README.md, "Features"). Deviation: the broadcaster of the sync service follows a cancelling replacement (status
   `replaced`, no new broadcast of the payment while its replacement is out) whatever `bitcoinCancel` says; while it is
   off no replacement can be made, and `POST submit` queues no replacement (403 `WalletFeatureDisabled`), so this
   concerns only replacements queued while it was on. Recommendation: keep it so; switching the feature off must not
   let the sync service send a cancelled payment again. Deviation: `GET /v1/wallet/history/:id/receipt` (on while `businessReceipts` and
   `dfxHistory` are on) answers a chain entry with the chain receipt, and refuses it while `chainReceipts` is off (403
   `WalletFeatureDisabled`) or the `bitcoin` family is off (403 `WalletFamilyDisabled`) only after the session check,
   the receipt budget, the check of the query, and the read of the entry, because only the entry says whether it is a
   chain entry (README.md, "Business receipts"). Recommendation: keep it so; the route itself is refused before the
   session check while its own switches are off. Deviation: a feature that
   is a request field of a route that stays on (`hardwareWallets`, `bip32Derivation` of `POST prepare`) refuses that
   field with the same answer only after what the route does before its service runs: the family check
   (`BitcoinFamilyGuard`), the session check (which reads the session from the database), the JSON type check, and the
   prepare budget (429 `PrepareRateLimited`); it comes before every check of the service and before any database
   access of the route's own logic (README.md, "Features"), because the route itself must keep working without the
   field. Recommendation: keep it so; a request
   field cannot be refused before the route that carries it. Deviation: `customFeeRate` refuses no route and no
   field: it changes the answers of two routes that stay on, `custom` of `GET fees` and the check of
   `feeRateSatPerVb` in `POST prepare` (422 `FeeRateOutOfRange`, `feeRateLimits`), and while it is off both answer
   exactly as before the feature (README.md, "Features"; `test/custom-fee-rate.spec.ts` tests both positions).
   Recommendation: keep it so; refusing `feeRateSatPerVb` while the feature is off would break the clients that send
   it today. Deviation: `nextBlockFee` refuses no route either: it adds `nextBlock` to `GET fees` and widens the bound
   of `customFeeRate`, and while it is off both routes answer exactly as before (`test/next-block-fee.spec.ts` tests
   both positions); the fee job of the sync service stores the mempool fee histogram whatever it says.
   Recommendation: keep it so; the histogram is one more read of the same job. Deviation: `passwordWallet` is also a request value of
   the imported-seed writes, which stay on, and of the key slots of the wallet routes (`walletManagement`): while it is
   off, a `passphrase` slot answers 400 `SlotKindNotSupported`
   (not 403) after the session check, the JSON type check, and the write budget of the route (429
   `ImportedSeedRateLimited` on the imported-seed writes, 429 `WalletsRateLimited` on the wallet routes, where the
   plaintext check comes before the JSON type check), so it counts against the budget. On `POST imported-seeds/:id/slots` the JSON type check no longer asks such a slot for a
   `credentialId`, where before the feature one without it answered 400 `BadRequest` before the budget; on
   `POST imported-seeds` the answer is unchanged (README.md, "Features"). Recommendation: keep it so; the slot kind is
   checked by the service that checks every other field of a slot. Deviation: `ultra` has no sync job of its own; the
   Bitcoin sync derives, scans and watches every stored `wsh(` descriptor whatever `ultra` says, the portfolio job
   counts their addresses, the matching job of the DFX history (while `dfxHistory` is on) takes their transactions, and `POST /v1/wallet/bitcoin/:blockchain/prepare/:prepareId/cancel` releases an Ultra
   prepared payment while `ultra` is off. While it is off no descriptor can be registered, so this concerns only
   descriptors stored while it was on. Recommendation: in the follow-up of the Bitcoin sync above, the sync leaves out
   `wsh(` descriptors and the cancel route leaves out Ultra prepared payments while `ultra` is off, with tests of both
   positions. Deviation: `walletManagement` switches off its
   routes (`/v1/wallet/wallets`), so while it is off no wallet is created or deleted and no key slot changes through
   them, but the wallets an account created while it was on stay in force: `POST account`, `POST balance-history`, and
   the receipts still answer for their ids (for an `xpub` wallet they still top up its derived addresses to the gap
   limit), `prepare` still spends the coins of a private-key wallet as that wallet, the sync service keeps their
   addresses watched, and a password change or a passkey revocation still changes their slots (README.md, "Wallets").
   No route serves the wallet list while it is off, so a device without its own copy cannot read a private-key
   wallet's ciphertext and slots then, and a password change that must name such a wallet's passphrase slot answers 409
   `PassphraseSlotsMismatch` until the feature is on again. Recommendation: keep it so; switching a feature off must not
   hide or strand coins that a user holds in such a wallet on the server; switch `walletManagement` off only together
   with `passwordWallet`, or after its private-key wallets are gone.
6. Runtime overrides may only switch further off, never on. Met for the switches of the files: there is no runtime
   override; they are read once at boot and do not change while the process runs. The Bitcoin sync of point 5 is the
   exception: a deployment variable starts it whatever the `bitcoin` switch says.
7. A new feature is on in `dev` and off in `stg` and `prd`; `stg` equals `prd` in every switch (without `loc`), always,
   and a test checks it (section "Staging equals Production"). Deviation: the families `spark` and `evm` may stay off in `dev`
   against this point, by the owner decision of 2026-11-27, and for Spark by the architecture rule
   ([docs/architecture-rule.md](docs/architecture-rule.md), the section "Where the logic lives" above, and REVIEW.md),
   which comes first; the lookups cannot be on before their sync exists. Where they are on is stated only in
   `src/config/environments/<env>.ts`. Recommendation: record them as explicit exceptions for Develop, or switch them
   on in `dev` by an isolated configuration pull request on a person's order once the architecture rule allows it. `loc.ts` is the configuration of local runs; its switches are set per switch
   on a person's order (for example one the app's full-stack E2E needs against this service). No test depends on the
   values of any file: a test that needs a switch in a position sets it itself (`test/wallet-features.fixtures.ts`,
   `test/environment-switches.fixtures.ts`; section "Switch changes"). Which feature is on in which environment is
   stated only in the files.

A missing configuration does not pass:

- an environment without its file, or a file without a key of `EnvironmentConfig` or of one of its sections, does not
  compile (`npm run build`, `npm test`);
- a missing, unknown, or non-boolean switch of `walletFamilies` or `walletFeatures`, and a missing or unknown switch of
  `walletLookups` or one that is not `false`, stops boot;
- `test/environment-configs.spec.ts` (part of `npm test`) fails for an optional key of `EnvironmentConfig` or of one of
  its sections, for a section that a file does not set, for a value that is not a boolean, for a key or type that
  differs from `prd.ts`, and for a value of `stg.ts` that differs from `prd.ts`.

### Staging equals Production

The owner's decision of 2026-12-14, verbatim: "die Feature Schalter müssen zwischen PRD und STG immer identsich sein,
wenn es nicht identisch ist, ist es ein bug! bitte sicherstellen dass das als Regel definiert und korrekt umgesetzt
ist" (the feature switches of PRD and STG must always be identical; a difference is a bug).

- Every switch of `stg.ts` has the value it has in `prd.ts`, in every section, `walletFamilies`, `walletLookups` and
  `walletFeatures`, and in every section or switch added later. A difference between the two files is a bug. There is
  no exception: no allowlist, no skip of the test, no second file, no override that switches a feature on, and no
  environment variable that switches a feature on Staging outside these files. The Bitcoin sync that
  `SYNC_BITCOIN_BLOCKCHAINS` starts whatever the `bitcoin` switch says is an existing deviation named in points 5 and 6
  of "Feature configuration", not an exception to this rule. The emergency switch-off stays as section "Emergency
  switch-off" says; its follow-up configuration pull request changes `stg.ts` and `prd.ts` together.
- Interpretation (by the session that wrote this rule, for the owner to correct): the rule applies to the versioned
  files at every commit of every branch. An activation or deactivation pull request therefore changes the line of the
  switch in `stg.ts` and `prd.ts` together (section "Switch changes"), and the only difference left is one in time:
  for the versioned files between the deployment of `staging` and the owner's merge into `main`, for the running
  Production until its rollout (section "Production rollout"), and for an emergency switch-off until its follow-up
  configuration pull request (section "Emergency switch-off"). That is how a change is tested on Staging before
  Production. A difference between `stg.ts` and `prd.ts` themselves is a bug and is fixed in a pull request of its own:
  because Production is live, the fix normally sets the Staging value to the Production value; where that would switch
  a feature on or off that no person ordered, or where the Production value is the mistaken one, a person decides which
  value is right (an agent never decides on its own to switch a feature on or off).
- Properties of an environment that are no feature switches, such as its URLs, networks, database and the test
  networks named above, stay outside these files and may differ.
- `test/environment-configs.spec.ts`, test "sets every switch of stg to the value it has in prd" (part of `npm test`,
  so of the light check Test of `.github/workflows/wallet-api-ci.yml`), compares the whole exported objects
  `StgEnvironment` and `PrdEnvironment`: the union of the keys at every level and every value. It fails for every
  switch that differs or that only one file has, and names each one with both values, for example
  `walletFeatures.ultra: stg=true, prd=false`. It needs no change when a switch or a section is added.

### External providers: mocks on Develop and Staging

The owner's decision of 2026-12-14, verbatim, in two statements: "[...] Externe Anbieter wie Banken und Mails müssen
mittels Mocks abgedeckt werden, so dass man alles vollständig simulieren kann." and "[...] Das sollte klar als Regel
definiert sein, dass es auf Staging und Develop mit Mocks abgedeckt wird. Alles, was wir mit Tests abdecken können, wird
mit Tests abgedeckt. Externe Anbieter wie Banken, die werden mit Mocks abgedeckt." (first statement: external providers
such as banks and mail must be covered by mocks, so that everything can be simulated completely; second statement: it
should be defined clearly as a rule that it is covered with mocks on Staging and Develop; whatever can be covered by
tests is covered by tests; external providers such as banks are covered with mocks). The test-suite part of this rule
stands in the public app repository (DFXswiss/app, CONTRIBUTING.md, "What 100 % means").

- On Staging and Develop, external providers are covered by mocks, so that everything can be simulated completely.
- Whatever can be covered by tests is covered by tests.

Interpretation (by the session that wrote this rule, for the owner to correct):

- The external providers of this service are the services outside this repository that it talks to, other than the DFX
  API: the Bitcoin indexes and nodes (Electrum), the price source and the price proxy (DFXswiss/pricing-proxy, a company
  service that fronts the real price source, which is why it counts as an external provider here), the Spark SDK and
  its operators, the lookup servers (LNURL, ENS), and every outbound integration added later.
- The DFX API of the same environment (the DFX history and the fiat balances, `SYNC_DFX_API_URL`) is an internal service
  of the environment, not an external provider: on Develop and Staging this service talks to that environment's
  instance, never to a mock of it and never to the production instance. The providers behind it are covered by the API
  under the same rule. The test suites of this repository keep stubbing it.
- In the test suites, too, every external provider is mocked (the test-suite rule named above). A simulator counts as
  a mock. "The provider is switched off in the test environment" is not a mock; a disabled
  provider leaves the function untested.
- On Develop and Staging no feature, process, sync job or route may be off because an external provider is absent, so
  that every flow can be simulated: balances and history, a payment with its broadcast, confirmations and reorgs, fees,
  prices and fiat values, and Spark, Lightning and the lookups where they are on; the DFX history with its fiat balances
  runs against the DFX API of the environment.
- A non-production host (Develop, Staging, a local run or a test) must never reach a real provider with real effect,
  and never a mainnet. Production must never reach a mock or a simulator.
- Whether a public test network or a provider's sandbox counts as a simulator or as a real provider is not decided
  here; the owner decides that. The test networks this service knows are named in section "Feature configuration"
  above.
- A feature switch never differs between `stg.ts` and `prd.ts` for want of a provider (section "Staging equals
  Production"): a provider that is absent on Develop or Staging is covered by its mock or simulator, never by a switch
  that differs; Staging must reach the mock where Production reaches the real provider.

Where this repository still differs from this rule (each deviation is fixed in a pull request of its own; the pull
request that added this section changed no behaviour):

- Deviation: mainnet Bitcoin is allowed outside Production by design. `ALLOWED` in `src/sync/bitcoin/bitcoin-config.ts`
  lets `stg`, `dev` and `loc` sync `Bitcoin` beside `BitcoinTestnet4` and `BitcoinRegtest`, and where the family
  `bitcoin` is on, wallet-api serves the `Bitcoin` routes. Which blockchains Develop and Staging sync is set outside
  this repository (`SYNC_BITCOIN_BLOCKCHAINS`, `SYNC_<BLOCKCHAIN>_ELECTRUM_URL`), and no check stops a non-production
  host from naming a mainnet Electrum server. Recommendation: allow outside `prd` only the networks that count as
  simulators, once the owner has decided on the test networks (above).
- Deviation: while `SYNC_BITCOIN_BLOCKCHAINS` is empty the sync service syncs no blockchain, so where the family
  `bitcoin` is on, the Bitcoin routes have no chain data for want of a configured index. Recommendation: Develop and
  Staging each sync a chain that a simulator covers, for example the regtest chain of Staging
  (docs/sync-migration-plan.md).
- Deviation: the sync service reads prices from the real price source through the price proxy (DFXswiss/pricing-proxy,
  docs/sync-service.md), and there is no price mock for a deployed environment. While neither `WALLET_PRICE_URL` nor
  `WALLET_PRICE_HISTORY_URL` is set, the sync service writes no prices, and while no price is stored the price routes,
  `fiatValues` and the portfolio answer 503 `PricesNotSynced`. Recommendation: a price simulator for Develop and
  Staging.
- Deviation: Spark runs on mainnet in every environment by design (README.md, "Spark addresses"; docs/sync-service.md,
  "Spark"): while `walletFamilies.spark` is on in an environment outside `prd`, that environment reaches mainnet Spark.
  No Spark simulator exists. Recommendation: a simulator, or the owner's decision on a test network, before
  `walletFamilies.spark` is switched on outside `prd`.
- Deviation: the lookups (`walletLookups.lnurl`, `ens`) accept only `false` until their sync exists
  (docs/sync-migration-plan.md, step 7b), and no LNURL or ENS mock exists yet. Recommendation: their mocks come with
  their sync.
- Deviation: while `dfxHistory` is on, the DFX link job runs only while `SYNC_DFX_API_URL` and `SYNC_DFX_CREDENTIAL_KEY`
  are both set (with neither, the sync service only warns; with one of them, it does not start), and any `https` origin
  is accepted in every environment (`src/sync/dfx/dfx-config.ts`), so nothing refuses the production origin on Develop
  or Staging. Recommendation: refuse the production origin outside `prd`.
- Partly met: the Bitcoin tests of `test:sync` run against an Electrum mock (`test/sync/support/electrum-mock.ts`), and
  the tests of the DFX clients stub the DFX API. Whether every outbound client is mocked in every suite has not been
  checked.

### Switch changes

Switching a feature on or off is a one-line change. This applies to every per-environment on/off value of this
repository: `walletFamilies` and `walletFeatures` in `src/config/environments/<env>.ts`, and any comparable
per-environment switch added later. `walletLookups` is no switch yet: it accepts only `false` until its sync exists
(README.md, "Lookups"), so switching a lookup on is a code change of its own.

- Switching a feature on or off in an environment is a change of exactly one line of code: the line of that switch for
  that environment in its versioned configuration file (`src/config/environments/<env>.ts`).
- Nothing else changes with it: no test, fixture, contract, snapshot or document.
- Switching the same feature in several environments together is one such line per environment and nothing more.
  Because `stg.ts` and `prd.ts` are always equal (section "Staging equals Production"), switching a feature in Staging
  and Production is always the line in both files, in the same pull request.
- Tests check the mechanism of the switches (structure of the file, behaviour with a switch they set themselves),
  never the shipped value of a real switch. Structural rules that hold whatever the values are stay tested: every key
  in every file, boolean values, an unknown environment refused, and `stg.ts` equal to `prd.ts`. A test that needs a
  switch in a position sets it itself (`test/wallet-features.fixtures.ts`, `test/wallet-families.fixtures.ts`,
  `test/environment-switches.fixtures.ts`) or compares with the value the file has.
- Documents, comments and examples name the switch and point to the configuration file; they do not state which
  environment has it on or off. Describing what a switch does in each position is fine.
- A pull request that needs more than these lines for a switch change shows a bug, which is fixed in a pull request
  of its own.

### Emergency switch-off

Switching a process or a feature off at runtime without a pull request, with an operational switch that can only
switch off, and back to the value of its file, is an explicit emergency exception to this workflow. A configuration
pull request follows it. Switching a feature on beyond its file always needs a pull request. This repository has no
such runtime switch today: the switches change only with a pull request and a deploy.

### Configuration pull requests

A pull request that switches a feature on or off changes only the switch line of each environment it switches
(section "Switch changes"). No test pins the value of a switch and no document states it, so nothing else needs to
change; if something does, that is a bug, fixed in a pull request of its own.

### Open points

Not settled by this workflow yet: the technical enforcement through GitHub permissions and CI checks, the test
procedure for switching a feature off, and the tool for the two approvals from whitelisted keys of a production rollout (section
"Production rollout").
