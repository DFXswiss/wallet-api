# Contributing

Changes to Wallet API come through a draft pull request against `develop`. Pull requests must not target `main` or
`staging` directly: those two branches change only through the release pull requests (section "Branches and
release"). The DFX development and release workflow behind it is the section "Development and release workflow".

## Architecture rule

Every endpoint reads and writes only the database of this service; only the separate sync service reaches providers
and other programs; the passkey wallet talks to this service only, except the DFX login for buy and sell that the
rule names (wallet data never comes through it). The rule is
[docs/architecture-rule.md](docs/architecture-rule.md). It is binding and comes before every other section here. A pull
request that adds an outbound call (HTTP, RPC, websocket, forwarding) to an endpoint, imports a network client outside
`src/sync/`, or lets endpoint code call the sync service is rejected.

`npm run check:architecture` checks the rule. It is one of the **npm scripts required before every merge** (list below)
and must pass; it needs a Postgres database, see the rule. It runs on every pull request as the check "Architecture"
of the GitHub Actions workflow `.github/workflows/wallet-api-ci.yml`. Today's violations are listed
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
request that moves the seed or the private key into this service is incomplete; the one exception is an imported seed
as device-made ciphertext, section "Imported seeds: device-encrypted ciphertext only".

## Imported seeds: device-encrypted ciphertext only

Seeds and private keys never reach this service. The one exception is an imported seed (M-03 part B): the service
stores it only as ciphertext made on the device, never in plaintext and never with the key to it, and nothing in the
service can decrypt it. This is the rule for the imported seeds
of measure M-03 part B (DFXswiss/intern `docs/systems/wallet/abgleich-endanwender-wallet-2026-12-04/massnahmen.md`),
approved by the owner on 2026-12-07 ("alles vollständig und professionell umsetzen", including this rule change). The
routes and the format are README.md, section "Imported seeds".

A pull request is incomplete when it lets a seed, a BIP-39 passphrase, a private key, a PRF output, a data key, or a key
that wraps one reach this service in plaintext (in a request, a response, a log, the database, or a backup); when it
adds code that could decrypt a stored ciphertext or wrapped key (`test/encrypted-secret/imported-seed.controller.spec.ts`
checks `src/` for it); or when it logs a stored ciphertext or wrapped key.

## Branches and release

The branch flow is feature branch -> `develop` -> `staging` -> `main`. Each of the three branches deploys exactly one
environment, fully automatically, with no manual step and no approval between the merge and the rollout. Each branch
has one image build: a push builds the image of the pushed commit and points the branch's tag at it.

- `develop` is the integration branch. Every pull request targets it. It deploys DEV only (host `dfxcoredev`): every
  push publishes the image tag `beta` (`wallet-api-dev.yml`), and the DEV host fetches `beta` itself.
- `staging` is the release candidate for production. It deploys STG only (host `dfxcorestg`): every push publishes the
  image tag `stg` (`wallet-api-stg.yml`), and the STG host fetches `stg` itself. It changes only through the release
  pull request from `develop`.
- The DEV and STG workflows only build and tag the image: they deploy nothing, connect to no host and notify nothing.
- `main` is production: every push publishes the image tag `latest` (`wallet-api-prd.yml`). It changes only through
  the release pull request from `staging`.

Merging: an AI agent may merge a pull request into `develop`, and the release pull request from `develop` into
`staging`, once every condition of this repository is met on the current head of that pull request:

- the reviews this file and [REVIEW.md](REVIEW.md) require (both A38 review comments, or one where
  `.github/pr-guard.json` allows it) name exactly that head and report no blocking finding, and the A38 report or its
  waiver covers that head, wherever the guard requires them (pull requests into `develop`; the release pull requests
  into `staging` and `main` are excluded, section "Reviews and checks");
- every required check and status is green on that head (a failed, cancelled, skipped or missing one is not green): the
  checks of `wallet-api-ci.yml` and `A38 / report (develop)` into `develop`, "Release PR from the bot" and "Staging only
  from develop" into `staging`;
- the pull request is out of draft and GitHub reports it mergeable, without a conflict with its base. The release
  pull request into `staging` opens as a draft and nothing takes it out of draft by itself (the A38 guard excludes
  it): the AI agent or person who merges it marks it ready once every other condition is met;
- every commit of the pull request is signed and verified by GitHub;
- no review comment of the pull request is left unanswered.

For the release pull request into `staging` it first marks it ready, as above. It merges with one explicit merge of
exactly that head, never with auto-merge, and then checks that the pull request is merged. If a condition cannot be met, it does not merge and reports what is missing. A person may merge into `develop`
and `staging` under the same conditions; nobody merges a pull request whose reviews or checks are missing or failing.
Only the owner merges the release pull request from `staging` into `main`; no AI agent merges into `main`.

The branch rule of `develop` enforces these conditions without a required approval: it requires the checks of
`wallet-api-ci.yml` and the commit status `A38 / report (develop)` that the A38 guard (`a38-guard.yml`) sets on the
head through GitHub Actions. That status passes only when the review comments the guard requires and a valid author
report or its waiver cover the head; a missing second review keeps the pull request from Ready and moves a ready one
back to Draft (reason `second review comment missing`,
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38-guard.md>). Residual: the
branch rule accepts this status from GitHub Actions, and a `pull_request` job of a branch of this repository can
request `statuses: write` and post a passing `A38 / report (develop)` on its own head, which stands until the guard's
next run on that head; a fork pull request cannot, its token is read-only. The section "Reviews and checks" lists
this with the release statuses and names the fix.

Release: `develop` -> `staging` -> `main`. Only the release automation opens the release pull requests: the Auto
Release PR workflow (`auto-release-pr.yaml`), as `github-actions[bot]`. A push to `develop` opens `Release: develop ->
staging`, a push to `staging` opens `Release: staging -> main`. A rerun of that workflow (`workflow_dispatch`) works
only on `develop` or `staging` and does the same as a push there; on any other branch it fails. No person and no AI
agent opens a release pull request, by hand or through the API (`gh pr create`, an agent's create-pull-request
operation), and no workflow merges one: the paragraph "Merging" above says who merges them. On the next push to the head
branch, the workflow closes a release pull request that someone else opened and opens its own; a push to `develop`
also closes every open pull request from `develop` into
`main`, since `develop` is released only through `staging`. The status "Release PR from the bot" fails any other
author, the status "Staging only from develop" fails a pull request into `staging` whose head is not this repository's
`develop`, and the status "Main only from staging" fails a pull request into `main` whose head is not this repository's
`staging`.

The repository starts with `main` only. The `ensure-branches.yml` workflow creates `develop` and `staging` from the
`main` head when one of them is absent.

## Reviews and checks

A38 is the review and local CI standard. The job inventory is `.github/a38.json`. The branch scope is
`.github/pr-guard.json`. The guard enforces A38 on pull requests into `develop`. `staging` and `main` are excluded: their
only pull requests are the release pull requests, which carry changes that already passed A38 on `develop`.

The standard is pinned at
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md>.
The guard guide is pinned at
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38-guard.md>.

Required before a pull request is marked ready for review and before every merge: these npm scripts pass on the head of
the pull request. They run in GitHub Actions on GitHub-hosted runners, one job each of
`.github/workflows/wallet-api-ci.yml` (the check name in brackets); the database jobs start their own Postgres server.
Without a green run of every check on the head the pull request is not merged. Each run stays under ten minutes: make a
slow job faster instead of raising its `timeout-minutes`.

- `npm run format:check` passes (Format).
- `npm run lint` passes (Lint).
- `npm test` passes (Test).
- `npm run build` passes (Build).
- `npm run check:architecture` passes (Architecture; needs `ARCHITECTURE_TEST_DATABASE_URL`, see
  [docs/architecture-rule.md](docs/architecture-rule.md)).
- `npm run test:sync` passes (Sync tests; needs `SYNC_TEST_DATABASE_URL`, see
  [docs/sync-service.md](docs/sync-service.md)): the database tests of the sync service, of sending through the
  database, of the price routes, and of the encrypted secrets (imported seeds), among them the grants of the two
  database roles, and 100 % coverage of their modules.
- `npm run test:spark` passes (Spark tests; needs `SYNC_TEST_DATABASE_URL` as well): the Spark endpoints, their tables
  and grants, and 100 % coverage of `src/spark/` and the Spark migration.

The A38 job inventory (`.github/a38.json`) covers only the first four, which need no database; the last three are
required all the same and run only in GitHub Actions.

The time limits keep every run of a pull request or a push, waiting included, under ten minutes:

- `wallet-api-ci.yml`: the jobs run in parallel with 8 minutes each. A new commit of a pull request cancels the run of
  the older one; every push has a concurrency group of its own, so it neither waits nor is cancelled.
- `a38-pr-event.yml`, `release-pr-author.yml`, `release-source-branch.yml`: 1 minute each. They only signal a pull
  request event; their completion starts the guard or `release-pr-status.yml`.
- `release-pr-status.yml`: 3 minutes. Its runs share one concurrency group, so a run waits at most 3 minutes for the one
  before it and ends within 6 minutes; signal and status end within 7 minutes after GitHub starts the signal run. Its
  sweep every 10 minutes is no pull request or push run and has the same 3-minute limit.
- `a38-guard.yml`: 4 minutes for a pull request event, a comment or a finished CI run, so an event that waits for the
  run of the same head still ends within 8 minutes. The scheduled sweep of all open pull requests may take 45 minutes;
  it is no pull request or push run.
- `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml`: build 5 minutes, then promote 2 minutes (the DEV
  and STG promote only moves the tag; the PRD promote also notifies the infrastructure). Promote
  queues behind the promote of the same tag, so build, wait and promote end within 9 minutes.
- `auto-release-pr.yaml` queues behind its own previous run of the same branch: 4 minutes, so wait and run end within 8
  minutes. The other workflows have one job of 5 minutes and no queue.

The workflows use GitHub-hosted runners only, never self-hosted ones. Pull requests from forks get no secret: the checks
of a pull request read none, its token is read-only, and nothing is built for deployment or published from a pull
request; images are published only on a push to `develop`, `staging` or `main` or by `workflow_dispatch`. Every action
from outside this repository is pinned to a full commit SHA.

No workflow uses `pull_request_target`; `test/workflow-triggers.spec.ts` (part of `npm test`) fails if one does. A check
of a pull request runs on `pull_request` with a read-only token and reads no secret. Work that needs a write permission
or a secret is split: an unprivileged `pull_request` workflow only names the event, and a `workflow_run` workflow that
runs from the default branch and never checks out or runs pull request code does the privileged part. The A38 guard
works this way: `a38-pr-event.yml` runs on every pull request event without permissions, and `a38-guard.yml` follows
its completion through `workflow_run` and finds the pull request by the run's head branch and head SHA.

The gates of the release pull requests are commit statuses. A pull request into `staging` needs "Release PR from the
bot" (the author is `github-actions[bot]`) and "Staging only from develop" (the head is `develop` of this repository);
a pull request into `main` needs "Release PR from the bot" and "Main only from staging" (the head is `staging` of this
repository). `release-pr-status.yml` posts them with `statuses: write`. It runs from the default branch only, so a pull
request cannot change it: on a `schedule` every 10 minutes, on `workflow_dispatch`, and, for speed, on `workflow_run`
when a signal completes: `release-pr-author.yml` ("Release PR author", job "Release PR author signal"),
`release-source-branch.yml` ("Release source branch", job "Release source branch signal") or `a38-pr-event.yml`. The
signals run on `pull_request` without permissions and run nothing of the pull request. Every run reads all open pull
requests into `staging` and `main` through the API (never `workflow_run.pull_requests` or artifacts) and posts on each
head "Release PR from the bot" and the source status of its base, `failure` for every pull request whose author is not
the bot or whose head is not the source branch of its base in this repository, also when its signal run is missing. A
pull request that deletes or renames its signal workflows therefore still gets a failing status within one sweep. A
fork pull request's signal run may wait for the approval of its workflows; the sweep does not wait for it.

Statuses belong to a commit, not to a pull request. Every open pull request into `staging` or `main` at the same head
SHA is judged, and one failure fails the status of that SHA. So a pull request from a fork whose head is the SHA of
`develop` or `staging` shows the bot pull request's green statuses only until the next run of `release-pr-status.yml`
(at most one sweep, about 10 minutes); then both pull requests show the failure until the fork pull request is closed.

What GitHub does when a check run and a commit status share a required name: "If a check and a commit status have the
same name, both must pass when that name is required"
(<https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks>).
A pull request that adds its own job named "Release PR from the bot", "Staging only from develop" or "Main only from
staging" therefore does not pass the branch rule while the status of that name fails. What remains:

- Before the first status of a new head arrives (one signal run, or at most one sweep of about 10 minutes when the
  signals are removed), only such a faked check run carries the name, and nothing documented makes GitHub wait for the
  status: in that window the branch rule does not block the merge.
- A pull request from a branch of this repository can give its own `pull_request` job `statuses: write` and post a
  passing status under any of these names, which stands until the next run of `release-pr-status.yml`. A fork pull
  request cannot; its token is read-only.
- The same holds for `A38 / report (develop)`, the status the branch rule of `develop` requires instead of a human
  approval: a `pull_request` job of a branch of this repository can post it passing on its own head, and it stands
  until the guard's next run on that head. With no human approval on `develop`, that status and the checks of
  `wallet-api-ci.yml` are all that hold back a merge there.

These are open as long as the branch rules accept the names from GitHub Actions, because the jobs of a pull request,
`release-pr-status.yml` and the A38 guard share that source. The fix is to require the names from a dedicated source
the pull request cannot use: a GitHub App whose key is stored only in an environment that only `main` may deploy to,
with the required checks of the branch rules of `develop`, `staging` and `main` pinned to that app, and
`release-pr-status.yml` and the A38 guard posting their statuses with that app's token. Until then the branch rule of `staging` must require exactly "Release PR from the bot" and
"Staging only from develop", the branch rule of `main` exactly "Release PR from the bot" and "Main only from staging",
both accepting them as commit statuses set by GitHub Actions; the signal jobs have other names, and with no status and
no check run of a required name the merge stays blocked.

One-time steps of this setup. Order: the release pull request from `develop` into `main` of the earlier setup is merged
first; then the pull request that brings this setup is merged into `develop`. The environment `staging` keeps the
deployment branch `staging` ([docs/release-image.md](docs/release-image.md), step 1): STG deploys `staging` in the
earlier setup and in this one. With this setup the DEV and STG workflows no longer notify the image publish endpoint or
the repository in `DISPATCH_REPO`: the DEV and STG hosts fetch `beta` and `stg` themselves, and the endpoint accepts
only `latest` (docs/release-image.md, steps 2, 4 and 6). No step below opens a release pull request; the Auto Release PR workflow opens each of them.

At the release of this setup: the default branch is `main`, and GitHub runs a `workflow_run` workflow,
`issue_comment` and `schedule` only from the default branch. So `release-pr-status.yml` takes effect only once this
setup is released to `main`; the guard's trigger on "a38 pr event" arrives in `main` with the release pull request
#74, which is merged first. Until then `main` keeps the release gates of the
earlier setup: its status workflow judges pull requests into `main` only, fails "Main only from develop" for every head
other than `develop` and posts it again at every sweep (every 10 minutes), so a status set by hand does not last.
Nothing judges pull requests into `staging`, and the A38 guard reads `.github/pr-guard.json` from `main`, which
excludes only `main`: it enforces A38 on a pull request into `staging` and moves it back to Draft, and a Draft cannot
be merged. The conditions of the paragraph "Merging" therefore cannot all be met for the first two release pull
requests, so no AI agent merges them; the owner merges them once, as an admin of this repository:

1. The first release pull request `develop -> staging`, opened by the Auto Release PR workflow: the owner checks its
   author (`github-actions[bot]`) and head (`DFXswiss/wallet-api@develop`), disables the workflow "dfx pr guard"
   (Actions > dfx pr guard > Disable workflow), marks the pull request ready for review, merges it (with a bypass of
   the branch rule of `staging` when that rule already requires statuses), and enables the workflow again right after
   the merge. The merge deploys STG without a further step.
2. The first release pull request `staging -> main`, opened by the Auto Release PR workflow: the owner checks its author
   (`github-actions[bot]`) and head (`DFXswiss/wallet-api@staging`) and merges it with a bypass of the branch rule of
   `main`; setting the statuses by hand does not work here, because the earlier status workflow overwrites "Main only
   from develop" with a failure.
3. Once that merge reaches `main`, an admin switches the branch rules: `staging` requires "Release PR from the bot"
   and "Staging only from develop", `main` requires "Release PR from the bot" and "Main only from staging" instead of
   "Main only from develop", all as commit statuses set by GitHub Actions; the rule of `staging` requires no approval
   of a person ([docs/release-image.md](docs/release-image.md), step 5). From then on `release-pr-status.yml`
   provides them for every pull request into `staging` and `main`, and the guard no longer enforces A38 on `staging`.

Reviews follow [REVIEW.md](REVIEW.md).

Commits must be signed.

Keep changes scoped to this service. Wallet API owns its database and its session tokens; it does not implement customer
identity verification, purchasing, selling, or account linking for another service.

## Development and release workflow

The binding development and release workflow of the DFX team rule set applies to this repository. Its binding core
(the steps on Staging apply once the settings named in the section "Branch flow and deployments" below are applied):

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

An AI agent merges a pull request into `develop`, and the release pull request from `develop` into `staging`, itself
once every condition of the paragraph "Merging" of the section "Branches and release" is met on the final head of that
pull request, and the branch rule of the base is satisfied, a required approval included: while a rule requires one,
the agent merges only after a person has given it.

A pull request into `develop` leaves draft through the A38 guard. The release pull request into `staging` carries only
changes that already passed those conditions on `develop`; the A38 guard leaves it out (`.github/pr-guard.json`), so no
review comments are written for it and nothing takes it out of draft by itself. The agent merges it only when it was
opened by the release automation (`github-actions[bot]`) and its head is `develop` of this repository, every required
status is green on that head, and GitHub reports no conflict with the base. Once every other condition is met, the
agent (or the person who merges it) marks it ready for review and merges it.

For both, it merges with one explicit merge of exactly that head, never with auto-merge, and then checks that the pull
request is merged and its merge commit is on the base. If a condition cannot be met, it does not merge and reports what is
missing. An AI agent never merges into `main`, the production branch: only the owner merges the release pull request
into `main`.

### Branch flow and deployments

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

The files of this repository follow the rule (section "Branches and release"). Which branch builds which image
(`.github/workflows/`):

| Environment | Branch    | Workflow                                         | Image tag | Environment file |
| ----------- | --------- | ------------------------------------------------ | --------- | ---------------- |
| Develop     | `develop` | `wallet-api-dev.yml`, on every push to `develop` | `beta`    | `dev.ts`         |
| Staging     | `staging` | `wallet-api-stg.yml`, on every push to `staging` | `stg`     | `stg.ts`         |
| Production  | `main`    | `wallet-api-prd.yml`, on every push to `main`    | `latest`  | `prd.ts`         |

Each branch has one image build. The DEV and STG workflows only build the image and point their tag at it; the DEV
and STG hosts fetch their tag themselves, and which `ENVIRONMENT` a server runs is set outside this repository, so the
last column names the file meant for that environment. `test/release-workflows.spec.ts` (part of `npm test`) pins the
column "Branch" of this table: it fails when a release workflow runs on a push to another branch or loses its check of
the publishing branch, and when the DEV or STG workflow gets a deploy or notify step. The image tag is not tested.

What is still missing lies outside the files of this repository:

- The three release workflows are switched off in the Actions settings of this repository, so an image is published by
  hand ([docs/release-image.md](docs/release-image.md)) and no deployment runs automatically.
- The branch rules of `staging` and `main` for the new statuses, no required reviewers and no wait timer on the
  environments, the dispatch secrets only in `production` and the image publish endpoint accepting only `latest`
  ([docs/release-image.md](docs/release-image.md), "GitHub settings of the release workflows"), and the DEV and STG
  hosts fetching `beta` and `stg` by themselves.

Until these settings are applied, an agent that has tested its change on Develop reports to a person what it tested
and that the tests on Staging are missing; it does not report the change as ready for Production. The first two
release pull requests are merged by the owner (section "Reviews and checks", one-time steps).

### Feature configuration

The feature configuration of this repository is in `src/config/environments/`: `dev.ts`, `stg.ts`, `prd.ts`, and
`loc.ts` (local development and the test suite), one per value of `ENVIRONMENT`, of the type `EnvironmentConfig`
(`environment-config.ts`) and listed in `index.ts`. Today it has two sections: `walletFamilies` (`bitcoin`, `spark`,
`evm`, each `true` or `false`) and `walletLookups` (`lnurl`, `ens`, each only `false` until step 7b of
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
   `Record<WalletFamily, boolean>` over `WALLET_FAMILIES` and `Record<WalletLookup, false>` over `WALLET_LOOKUPS`;
   `test/environment-configs.spec.ts`, `test/wallet-families.spec.ts`, and `test/wallet-lookups.spec.ts`.
3. The environment is selected once at boot by `ENVIRONMENT`; a missing or unknown value stops boot and never falls
   back to a default. Met (`src/config/environment.ts`).
4. Code reads a switch only through one accessor, never the file directly. Partly met: the files are read only by one
   module per section, `src/config/wallet-families.ts` (`readWalletFamilies`, `WalletFamilies`) and
   `src/config/wallet-lookups.ts` (`readWalletLookups`, `WalletLookups`), and `test/environment-configs.spec.ts`
   fails when any other module of `src/` imports an environment file, by a relative path or by a `src/` path.
   Deviation: two accessor modules instead of one. Recommendation: one accessor over the whole `EnvironmentConfig`
   that both modules use, in a pull request of its own.
5. A switched-off feature is off everywhere: its routes refuse before validation, database access, and outbound
   requests (`PUT /v1/wallet/addresses` after its session check, README.md "Wallet families"), its sync jobs do not
   run, and nothing calls its client; tests cover both positions. Met for `spark` (the Spark sync runs only while it is
   on, `src/sync/spark/spark-config.ts`) and for `evm` (there is no EVM sync); the family switch is tested in both
   positions for routes of all three families (`test/wallet-families.spec.ts`, `test/bitcoin-family-guard.spec.ts`,
   `test/addresses-family-guard.spec.ts`, `test/spark/spark-http.spec.ts`). Deviation: the Bitcoin sync jobs start from
   `SYNC_BITCOIN_BLOCKCHAINS` (`src/sync/bitcoin/bitcoin-config.ts`) and do not read the `bitcoin` switch, so they
   would keep running with `bitcoin` off; so would the timer of wallet-api that removes expired prepared Bitcoin
   payments from its database (`src/bitcoin/bitcoin-send.store.ts`). Recommendation: a follow-up that starts both only
   while `bitcoin` is on, with tests of both positions. The lookups have only the off position until their sync exists,
   so only that position is tested.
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
   Recommendation: a person decides whether `loc` follows Develop or Production.

A missing configuration does not pass:

- an environment without its file, or a file without a key of `EnvironmentConfig` or of one of its sections, does not
  compile (`npm run build`, `npm test`);
- a missing, unknown, or non-boolean switch of `walletFamilies`, and a missing or unknown switch of `walletLookups` or
  one that is not `false`, stops boot;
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
