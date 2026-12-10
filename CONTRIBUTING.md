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

Spark is merged and switched off by configuration; it is completed rule-conforming, with its network traffic through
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
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md>.
The guard guide is pinned at
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38-guard.md>.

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
  DFX history (its sync jobs, its routes, and the migrations `1798950000000-DfxHistory` and
  `1799130000000-HistoryPayoutKind`) with its business receipts and CoinTracking export, of the wallets of an account
  (routes, the shared plaintext detector, and the migration `1799010000000-WalletManagement`), and of the fiat balances
  (their sync jobs, the route, and the migration `1799100000000-FiatBalance`), among them the grants of the two
  database roles, and 100 % coverage of their modules; it also runs the passkey database tests (`test/passkey/`), which
  are not counted in its coverage.
- `npm run test:spark` (Spark tests; needs `SYNC_TEST_DATABASE_URL` as well): the Spark endpoints, their tables and
  grants, and 100 % coverage of `src/spark/` and the Spark migration.

The A38 job inventory (`.github/a38.json`) and the required checks of `.github/pr-guard.json` cover only the four light
checks; the three heavy suites are listed as exclusions there. The rule that decides which checks start when is the
section "CI start rule" below.

The time limits keep every run of a pull request or a push, waiting included, under ten minutes:

- `wallet-api-ci.yml`: the jobs run in parallel with 8 minutes each. Its concurrency group is the pull request or the
  pushed branch, never the commit: a newer commit of a pull request or a newer push to the same branch cancels the run
  of the older one, so no run waits. A newer event of the same head (a `labeled` event) cancels the head's run and
  starts it again, so the head always keeps a run of its own.
- `wallet-api-heavy.yml`: the jobs run in parallel with 8 minutes each; it starts only by hand.
- `a38-pr-event.yml`, `release-pr-author.yml`, `release-source-branch.yml`: 1 minute each. They only signal a pull
  request event; their completion starts the guard or `release-pr-status.yml`. A newer event of the same pull request
  cancels the older signal.
- `release-pr-status.yml`: 3 minutes. Its runs share one concurrency group, so a run waits at most 3 minutes for the one
  before it and ends within 6 minutes; signal and status end within 7 minutes after GitHub starts the signal run. Its
  sweep every 10 minutes is no pull request or push run and has the same 3-minute limit.
- `a38-guard.yml`: 4 minutes for a pull request event or a comment (a finished CI run starts no guard run, the owner's
  lean-CI rule of 2026-12-09; the sweep at minutes 17 and 47 picks it up); the runs of one pull request
  share one concurrency group, so a run that waits for the run of the same pull request before it still ends within 8
  minutes. The sweep of all open pull requests (schedule, or manual dispatch with `all_open`) may take 45 minutes; it
  is no pull request or push run.
- `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml`: build 5 minutes, then promote 2 minutes. Promote
  queues behind the promote of the same tag, so build, wait and promote end within 9 minutes.
- `auto-release-pr.yaml` queues behind its own previous run: 4 minutes, so wait and run end within 8 minutes.
- `ensure-branches.yml`: 5 minutes; a newer push to `main` cancels the older run, the newer one does the same work.

The workflows use GitHub-hosted runners only, never self-hosted ones: `test/workflow-runners.spec.ts` (part of
`npm test`) fails on a `runs-on` that is not one of its GitHub-hosted labels, because a job whose label no runner serves
waits in the queue without an error. The same test pins the parts of `a38-guard.yml` that must stay those of the
template in DFXswiss/agent (triggers, concurrency, job condition, time limit, action inputs, and a pin equal to the one
of the standard below). Pull requests from forks get no secret: the checks
of a pull request read none, its token is read-only, and nothing is built for deployment or published from a pull
request; images are published only on a push to `develop`, `staging` or `main` or by `workflow_dispatch`. Every action
from outside this repository is pinned to a full commit SHA.

No workflow uses `pull_request_target`; `test/workflow-triggers.spec.ts` (part of `npm test`) fails if one does. A check
of a pull request runs on `pull_request` with a read-only token and reads no secret. Work that needs a write permission
or a secret is split: an unprivileged `pull_request` workflow only names the event, and a `workflow_run` workflow that
runs from the default branch and never checks out or runs pull request code does the privileged part. The A38 guard
works this way: `a38-pr-event.yml` runs on every pull request event without permissions, and `a38-guard.yml` follows
its completion through `workflow_run` and finds the pull request by the run's head branch and head SHA.

The two gates of pull requests into `staging` and `main` are the commit statuses "Release PR from the bot" (the author
is `github-actions[bot]`) and "Release source branch" (the head is `develop` of this repository for a pull request into
`staging`, `staging` of this repository for one into `main`, and that `staging` head carries no non-merge commit that is
on neither `main` nor `develop`, such as a commit made on `staging` or a squash or rebase merge of the release; the
sweep reads this through the compare API). `release-pr-status.yml` posts them with
`statuses: write`. It runs from the default branch only, so a pull request cannot change it: on a `schedule` every 10
minutes, on `workflow_dispatch`, and, for speed, on `workflow_run` when a signal completes: `release-pr-author.yml`
("Release PR author", job "Release PR author signal"), `release-source-branch.yml` ("Release source branch", job
"Release source branch signal") or `a38-pr-event.yml`. The signals run on `pull_request` without permissions and run
nothing of the pull request. Every run reads all open pull requests into `staging` and `main` through the API (never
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

## CI start rule

The owner's decision of 2026-12-10, binding for every workflow of this repository:

1. A draft pull request without the label `ci` starts no CI job: no build, lint, format, type check, test or other
   suite. Its run of `wallet-api-ci.yml` shows every job as skipped.
2. The label `ci` (draft or not) starts only the light checks. No label ever starts a heavy suite; a label such as
   `ci:full` has no effect.
3. A pull request that is not a draft starts only the light checks, on its events `opened`, `synchronize`, `reopened`
   and `labeled`. Leaving draft (ready for review) starts nothing at all.
4. Heavy suites never start automatically (no push, pull request, label, ready for review, `workflow_run`, schedule, A38
   guard or platform CI controller). They start only by hand, by a person or on a person's explicit order. No suite is
   deleted; each stays runnable by hand.
5. A newer commit cancels the CI run of the older one at once: `wallet-api-ci.yml` has one concurrency group per pull
   request or pushed branch with `cancel-in-progress: true`. The deploy workflows keep their non-cancelling
   serialization.

Light checks (`.github/workflows/wallet-api-ci.yml`, on `pull_request` with the types `opened`, `synchronize`,
`reopened` and `labeled`, on every push to `develop`, `staging` and `main`, and by hand): Format,
Lint, Build and Test. They need no service, database, browser or Docker build and take well under a minute each
(Format 27 s, Lint 32 s, Build 24 s, Test 53 s on average over the runs of 2026-12-10). Every job carries the gate of
points 1 to 3: on a pull request it runs only when the pull request is not a draft or carries the label `ci`. GitHub
compares label names without case, so `CI` is the label `ci` as well.

Every `labeled` event, whatever the label, re-runs the light checks of a pull request that is not a draft or carries
`ci`; it never skips them there. This matters because GitHub's required checks read only the newest check suite of a
workflow on a commit, and a job skipped by its `if:` reports success: a skipped newer run would hide a red one. A
skipped run arises only on a draft without `ci`. It stays the newest light run of that head when the pull request
leaves draft by hand (below), so it can be the deciding check of a pull request that is about to be merged; GitHub then
counts it as passing.

`ready_for_review` is no trigger of the light checks. The shared CI start rule of the five repositories leaves it out:
leaving draft must not start CI, and the light checks of a draft come from the label `ci`. Where a guard acts with an
App token, a run started by its Ready would let its next pass see the newest required run queued or in progress and
return Triage or fork pull requests to draft (no write hold for them), then set Ready again once it was green, without
end. In this repository the guard (`a38-guard.yml`) acts with `GITHUB_TOKEN`, and GitHub starts no workflow run for an
event that `GITHUB_TOKEN` caused, so here its Ready starts no run either way.

A person who marks a draft without `ci` ready for review gets no run: the newest light run of the head is still the
skipped draft run. What happens next depends on the A38 guard's write hold:

- When the author has no write access (Triage or a fork) and no write collaborator marked it Ready, the guard accepts
  only `success`, so it returns the pull request to draft; there only the label `ci` starts a real run (a commit pushed
  to the draft gives another skipped run).
- When the author has write access, or a write collaborator marked the pull request Ready, the guard holds Ready even
  on checks that are not green; only a conflict or a review problem sends it back. The pull request then stays Ready on
  the skipped run, which GitHub counts as passing.

Before such a pull request is merged, someone sets the label `ci` (or pushes a commit while it is not a draft), so that
the head gets a real light run that ends in `success`. A pull request held Ready whose newest light checks are skipped
is not merged.

Heavy suites (`.github/workflows/wallet-api-heavy.yml`, `workflow_dispatch` only): Architecture, Sync tests and Spark
tests, each with a Postgres service. Start them for a branch with

```sh
gh workflow run wallet-api-heavy.yml --ref <branch>
```

or in GitHub under Actions -> "Wallet API heavy suites" -> Run workflow, choosing the branch. A newer start for the same
branch cancels the older run. Locally they run as `npm run check:architecture`, `npm run test:sync` and
`npm run test:spark` against a Postgres database (docs/architecture-rule.md, docs/sync-service.md).

Release pull requests are opened as drafts by `auto-release-pr.yaml` as `github-actions[bot]`. GitHub creates their
`pull_request` runs and holds them for approval ("Action required", for example the runs of #125). Once a run is
approved, the light jobs run when the release pull request is not a draft or carries `ci`; otherwise they are skipped.
While they are skipped, the light checks of the head come from the push run of the head branch (`develop` or
`staging`), whose head is the same commit. A release pull request that is still a draft gets a real `pull_request` run
only from the label `ci`, never from ready for review, which starts nothing; a new push to its head branch gives a real
push run of that branch, but its `pull_request` run on the draft is skipped again. A release pull request
gets the label `ci` instead of being marked ready for review to start its checks: marked ready without `ci`, it would
keep the skipped draft run as its newest light check. The run that `ci` starts is the newest suite of the head, so the
release pull request is merged only once it is green.

A light check that is skipped on a draft without `ci` is the expected skip of this rule. It is no evidence that the
check passed, although GitHub reports a skipped job as success and counts it as passing for a required check. Read
it never as green; a pull request whose newest light checks are skipped gets the label `ci` (or a new commit while it
is not a draft) and a real `success` run before it is merged.

On a pull request into `develop` the A38 guard needs green light checks. The order is: Review 1, then the label `ci`,
then the light checks, then the guard, which sets Ready; Ready starts no run and stays.

Control workflows build and test nothing and keep running on their events: `a38-pr-event.yml`,
`release-pr-author.yml`, `release-source-branch.yml` (one concurrency group per pull request, a newer event cancels
the older signal), `ensure-branches.yml` (a newer push to `main` cancels the older run), and `a38-guard.yml`,
`release-pr-status.yml` and `auto-release-pr.yaml`, which are serialized by design (`cancel-in-progress: false`: the
guard and the status sweep work through every open pull request, the release automation must not stop half-way).
Deploy workflows (`wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml`) are never cancelled: each pushed
head is built, and the promote job is serialized per tag with `cancel-in-progress: false`.

`test/workflow-ci-start-rule.spec.ts` (part of `npm test`, so of the light check Test) reads every workflow and fails
when a job outside its light, control or deploy lists can start automatically; when a light workflow has a trigger
other than `pull_request`, `push`, `workflow_dispatch` or `workflow_call`, lacks `push` or `workflow_dispatch`, or its
`push` does not name exactly the branches `develop`, `staging` and `main` (all three, no other filter); when a light job
has a service, a container or a Docker step (also `uses: docker://<image>`); when any job that starts automatically
(light, control or deploy) has a service or a container, starts a browser or a service (`playwright install`,
`playwright test`, puppeteer, cypress, `browser-actions/`, `systemctl start`, `service <name> start`, `pg_ctl`), runs a
heavy suite (`npm run check:architecture`, `npm run test:sync`, `npm run test:spark`, `npm run regtest:up`,
`npm run regtest:down`, or jest with
`jest.architecture.config.js`, `jest.sync.config.js`, `jest.spark.config.js` or `jest.regtest.config.js`, also through
`npx`), starts a workflow (`gh workflow run`, a
workflow dispatch or re-run through the API, `gh run rerun`, a call of `wallet-api-heavy.yml`) or uses Docker outside
the deploy jobs (`build-and-push` builds the image, `promote` only retags it); when a control job runs a build or test
tool (`npm`, `npx`, `node`, `yarn`, `pnpm`, `make`, `docker`) or `actions/setup-node`; when a job of a pull request
workflow lacks the gate or its `pull_request` types are not exactly `opened`, `synchronize`, `reopened` and `labeled`
(`ready_for_review` fails); when a push or pull request workflow other than a deploy or serialized control
workflow lacks `cancel-in-progress: true` or its group is not exactly
`${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}` (with a pull request trigger) or
`${{ github.workflow }}-${{ github.ref }}` (push only); when a deploy or serialized control workflow loses its
non-cancelling concurrency (`cancel-in-progress: false` and today's group names); when a workflow other than a control
workflow uses `schedule` or `workflow_run`; or when a condition reacts to a label other than `ci`.

## Development and release workflow

The binding development and release workflow of the DFX team rule set applies to this repository. Its binding core
(the branches and the release pull requests are in the section "Branch flow and deployments" below):

- Development, deployment, and switching a feature on are separate steps.
- A new feature is defined explicitly in the versioned configuration files named below: on for Develop, off for Staging
  and Production. A missing configuration is not allowed. Staging and Production have the same feature configuration;
  they differ only for a while during a release a person ordered explicitly, to test the coming change on Staging.
- A feature can be merged and deployed safely while it is off, in the frontend, the backend, the API, and background
  processes; existing behaviour does not change by accident.
- An AI agent, on its own and within its existing permissions, develops and tests locally, merges its feature pull
  request into Develop and tests the feature there, then merges the release pull request from Develop into Staging
  that the release automation opened, and tests there that the feature is really off and has no unintended effect,
  together with regression tests of the existing functions. Then it reports to a person that the change is ready for
  Production. A failed test stops it: it goes on to no further stage and reports no successful release.
- Switching an existing feature on or off is a pull request of its own that changes only the configuration files
  needed for it, with the tests and documents that state the value (section "Configuration pull requests"): no code
  change, bug fix, refactoring, or unrelated configuration change. An agent prepares and opens
  it only after an explicit order of a person and never decides on its own to switch a feature on or off. To switch a
  feature on, the agent changes the configuration of Staging and Production (and `loc.ts` while it follows
  Production, point 7 of "Feature configuration"), merges into Develop (no new functional
  test there), merges from Develop into Staging, tests the feature and runs regression tests there, and reports to a
  person that it is ready for Production; after a failure it recommends no release. Switching a feature off also needs
  such a pull request and an explicit order of a person.
- Only the owner merges into Production (`main`).

### Merging

An AI agent merges a pull request into `develop` itself once every condition of this repository is met on the final
head of that pull request:

- every required check is green on that head (the checks of `wallet-api-ci.yml` listed above); a failed, cancelled,
  skipped, or missing check is not green. A pull request held Ready by the guard's write hold (section "CI start rule")
  may still have the skipped draft run as its newest light checks; it gets the label `ci` (or a new commit) and a real
  `success` run first;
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

Before that, the agent sets the label `ci` on the draft release pull request, which starts its light checks (section
"CI start rule"; a run held for approval needs a person's approval first). Once these light checks are green on the
head and the conditions above are met, the agent marks the pull request ready for review, which starts no run, and
merges it. It never marks a release pull request ready for review to get its checks: without `ci` it would stay on
the skipped draft run.

For both, it merges with one explicit merge of exactly that head, never with auto-merge, and then checks that the pull request is
merged and its merge commit is on the base. A release pull request is merged with a merge commit, never squashed or
rebased. If a condition cannot be met, it does not merge and reports what is
missing. An AI agent never merges into `main`, the production branch: only the owner merges the release pull request
into `main`.

### Branch flow and deployments

Every pull request targets `develop`. The release path is `develop` -> `staging` -> `main`: a push to `develop` deploys DEV, a push to `staging` deploys STG and a push to `main` deploys PRD. `.github/workflows/auto-release-pr.yaml` runs after every push to `develop` or `staging` (and by hand) and opens the release pull requests `develop` -> `staging` and `staging` -> `main` whenever the head has commits the base lacks and no such pull request is open; nobody opens a release pull request by hand. The check `Release source branch` fails a pull request into `staging` whose head is not this repository's `develop` and one into `main` whose head is not this repository's `staging`. Release pull requests are merged with a merge commit. An AI agent may merge into `develop` and, under the conditions of this file, the release pull request `develop` -> `staging`; only a person merges `staging` -> `main`.

`Release source branch` also fails a pull request into `main` whose `staging` head carries a non-merge commit that is on
neither `main` nor `develop` (a commit made on `staging`, or a squash or rebase merge of the release).

The rule of this repository, as of every DFX repository:

- A change goes from its feature branch to `develop`, from `develop` to `staging`, and from `staging` to `main`.
- `develop` deploys the Develop environment (DEV) only. `staging` deploys the Staging environment (STG) only, with the
  feature configuration of Production (`stg.ts`, equal to `prd.ts`). `main` is Production. No environment deploys from
  another branch, and `staging` never follows `main`.
- Deployments are fully automatic: a merge into one of these branches rolls out its environment with no manual step
  and no manual approval between the merge and the rollout.
- The release pull requests from `develop` into `staging` and from `staging` into `main` come only from the release
  automation: the release workflow of this repository (`auto-release-pr.yaml`) or the release function of the DFX
  platform. Nobody opens one by hand: no person, and no agent with `gh pr create`, the GitHub API, or an operation that
  opens a pull request.
- Host names of the environments have the form `<env>-<service>.<zone>` (for example `stg-app.dfx.swiss`), never
  `<env>.<service>.<zone>`.

Which branch deploys which environment (`.github/workflows/`):

| Environment | Branch    | Workflow                                         | Image tag | Environment file |
| ----------- | --------- | ------------------------------------------------ | --------- | ---------------- |
| Develop     | `develop` | `wallet-api-dev.yml`, on every push to `develop` | `beta`    | `dev.ts`         |
| Staging     | `staging` | `wallet-api-stg.yml`, on every push to `staging` | `stg`     | `stg.ts`         |
| Production  | `main`    | `wallet-api-prd.yml`, on every push to `main`    | `latest`  | `prd.ts`         |

The workflows publish the image tags; which server runs a tag, and with which `ENVIRONMENT`, is set outside this
repository, so the last column names the file meant for that environment. `test/release-workflows.spec.ts` (part of
`npm test`) pins the column "Branch" of this table: it fails when a release workflow runs on a push to another branch
or loses its check of the publishing branch. It also pins the pairs of `auto-release-pr.yaml` and the branches the
release gates judge. The image tag is not tested.

Where this repository still differs from the rule:

- Deployments are not fully automatic today. `wallet-api-prd.yml` is switched off in the Actions settings of this
  repository, so the production image is published by hand ([docs/release-image.md](docs/release-image.md)), and
  which server runs a tag is set outside this repository.
- Until an admin has made the switch-over steps of the section on the two gates above (default branch `develop`, the
  new required statuses of `main` and `staging`), the release flow does not work: no release pull request is merged
  before them.

Further settings outside the files of this repository: merge commits allowed for the release pull requests; `wallet-api-prd.yml` switched on again; no required reviewers and no wait timer on the environments; and
the rollout of each tag to its host without a manual step.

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
   for `businessReceipts`). Deviation: `GET /v1/wallet/history/:id/receipt` (on while `businessReceipts` and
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
   field cannot be refused before the route that carries it. Deviation: `passwordWallet` is also a request value of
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
   hide or strand coins that a user holds in such a wallet on the server, and a feature that was on only on Staging
   leaves no such wallet on Production; switch `walletManagement` off on an environment only together with
   `passwordWallet`, or after its private-key wallets are gone.
6. Runtime overrides may only switch further off, never on. Met for the switches of the files: there is no runtime
   override; they are read once at boot and do not change while the process runs. The Bitcoin sync of point 5 is the
   exception: a deployment variable starts it whatever the `bitcoin` switch says.
7. A new feature is on in `dev` and off in `stg` and `prd`; `stg` equals `prd` (without `loc`), and a test checks it.
   The test is in `test/environment-configs.spec.ts`, and `stg` equals `prd` today. Deviation: `spark` and `evm` are
   off in `dev` as well, by the owner decision named in the environment files, and for Spark by the architecture rule
   ([docs/architecture-rule.md](docs/architecture-rule.md), the section "Where the logic lives" above, and REVIEW.md),
   which comes first; the lookups cannot be on before their sync exists. Recommendation: record them as explicit
   exceptions for Develop, or switch them on in `dev` by an isolated configuration pull request on a person's order
   once the architecture rule allows it. `loc.ts` matches Production ("a local run shows what the app shows in
   production"), so a new feature that is on only in `dev` is off in a local run and in the test suite.
   Recommendation: a person decides whether `loc` follows Develop or Production. The wallet features follow this point
   as it stands: each is on in `dev` and off in `stg`, `prd`, and `loc`, and a test that needs a feature switches it
   on itself (`test/wallet-features.fixtures.ts`). Exception by order of the main session (2026-12-09):
   `lastPasskeyConfirmation` is on in `loc` already, as Production will have it once M-05 is released, so the app's
   full-stack E2E tests the 409 `LastCredential` path against this service; it stays off in `stg` and `prd` until
   the app that sends `confirmLast` is live.

A missing configuration does not pass:

- an environment without its file, or a file without a key of `EnvironmentConfig` or of one of its sections, does not
  compile (`npm run build`, `npm test`);
- a missing, unknown, or non-boolean switch of `walletFamilies` or `walletFeatures`, and a missing or unknown switch of
  `walletLookups` or one that is not `false`, stops boot;
- `test/environment-configs.spec.ts` (part of `npm test`) fails for an optional key of `EnvironmentConfig` or of one of
  its sections, for a section that a file does not set, for a value that is not a boolean, and for a key or type that
  differs from `prd.ts`.

### Emergency switch-off

Switching a process or a feature off at runtime without a pull request, with an operational switch that can only
switch off, and back to the value of its file, is an explicit emergency exception to this workflow. A configuration
pull request follows it. Switching a feature on beyond its file always needs a pull request. This repository has no
such runtime switch today: the switches change only with a pull request and a deploy.

### Configuration pull requests

The tests that pin the value of a switch (for example `test/wallet-families.spec.ts` and
`test/wallet-lookups.spec.ts`) and the documents that state it (for example README.md, "Wallet families") are part of
the configuration that a pull request switching a feature on or off changes; they belong in that pull request and are
no unrelated change.

### Open points

Not settled by this workflow yet: the technical enforcement through GitHub permissions and CI checks, and the test
procedure for switching a feature off.
