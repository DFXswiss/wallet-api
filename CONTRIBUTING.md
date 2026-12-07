# Contributing

Changes to Wallet API come through a draft pull request against `develop`. Pull requests must not target `main` or
`staging` directly.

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
request that moves the seed or the private key into this service is incomplete.

The repository starts with `main` only. The `ensure-branches.yml` workflow creates `develop` when that ref is absent.
The `staging-from-main.yml` workflow owns `staging`, and nothing else does: it creates `staging` when absent,
fast-forwards it to every new `main` head, and then starts the `stg` build, including when `staging` already points at
the head. Pull requests never target `staging`. The pull request that introduces that workflow targets `develop` and
becomes active when the bot release pull request reaches `main`. Later pull requests target `develop`.

The pull request from `develop` into `main` is opened only by the Auto Release PR workflow, as `github-actions[bot]`. A
person does not open it. On the next push to `develop`, the workflow closes a release pull request that a person opened
and opens its own. The status "Release PR from the bot" fails any other author, and the status "Main only from develop"
fails any other head than this repository's `develop`.

A38 is the review and local CI standard. The job inventory is `.github/a38.json`. The branch scope is
`.github/pr-guard.json`. The guard enforces A38 on pull requests into `develop`. `main` is excluded: its only
pull request is the release pull request from `develop`, which carries changes that already passed A38 on `develop`.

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
  database, and of the price routes, among them the grants of the two database roles, and 100 % coverage of their
  modules.
- `npm run test:spark` passes (Spark tests; needs `SYNC_TEST_DATABASE_URL` as well): the Spark endpoints, their tables
  and grants, and 100 % coverage of `src/spark/` and the Spark migration.

The A38 job inventory (`.github/a38.json`) covers only the first four, which need no database; the last three are
required all the same and run only in GitHub Actions.

The time limits keep every run of a pull request or a push, waiting included, under ten minutes:

- `wallet-api-ci.yml`: the jobs run in parallel with 8 minutes each. A new commit of a pull request cancels the run of
  the older one; every push has a concurrency group of its own, so it neither waits nor is cancelled.
- `a38-pr-event.yml`, `release-pr-author.yml`, `main-from-develop.yml`: 1 minute each. They only signal a pull request
  event; their completion starts the guard or `main-pr-status.yml`.
- `main-pr-status.yml`: 3 minutes. Its runs share one concurrency group, so a run waits at most 3 minutes for the one
  before it and ends within 6 minutes; signal and status end within 7 minutes after GitHub starts the signal run. Its
  sweep every 10 minutes is no pull request or push run and has the same 3-minute limit.
- `a38-guard.yml`: 4 minutes for a pull request event, a comment or a finished CI run, so an event that waits for the
  run of the same head still ends within 8 minutes. The scheduled sweep of all open pull requests may take 45 minutes;
  it is no pull request or push run.
- `wallet-api-dev.yml`, `wallet-api-stg.yml`, `wallet-api-prd.yml`: build 5 minutes, then promote 2 minutes. Promote
  queues behind the promote of the same tag, so build, wait and promote end within 9 minutes.
- `staging-from-main.yml` and `auto-release-pr.yaml` queue behind their own previous run: 4 minutes each, so wait and
  run end within 8 minutes. The other workflows have one job of 5 minutes and no queue.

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

The two gates of pull requests into `main` are the commit statuses "Release PR from the bot" (the author is
`github-actions[bot]`) and "Main only from develop" (the head is `develop` of this repository). `main-pr-status.yml`
posts them with `statuses: write`. It runs from the default branch only, so a pull request cannot change it: on a
`schedule` every 10 minutes, on `workflow_dispatch`, and, for speed, on `workflow_run` when a signal completes:
`release-pr-author.yml` ("Release PR author", job "Release PR author signal"), `main-from-develop.yml` ("Main source
branch", job "Main source branch signal") or `a38-pr-event.yml`. The signals run on `pull_request` without permissions
and run nothing of the pull request. Every run reads all open pull requests into `main` through the API (never
`workflow_run.pull_requests` or artifacts) and posts both statuses on each head, `failure` for every pull request whose
author is not the bot or whose head is not `develop` of this repository, also when its signal run is missing. A pull
request that deletes or renames its signal workflows therefore still gets a failing status within one sweep. A fork pull
request's signal run may wait for the approval of its workflows; the sweep does not wait for it.

Statuses belong to a commit, not to a pull request. Every open pull request into `main` at the same head SHA is judged,
and one failure fails the status of that SHA. So a pull request from a fork whose head is the SHA of `develop` shows the
bot pull request's green statuses only until the next run of `main-pr-status.yml` (at most one sweep, about 10 minutes);
then both pull requests show the failure until the fork pull request is closed.

What GitHub does when a check run and a commit status share a required name: "If a check and a commit status have the
same name, both must pass when that name is required"
(<https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks>).
A pull request that adds its own job named "Release PR from the bot" or "Main only from develop" therefore does not pass
the branch rule while the status of that name fails. What remains:

- Before the first status of a new head arrives (one signal run, or at most one sweep of about 10 minutes when the
  signals are removed), only such a faked check run carries the name, and nothing documented makes GitHub wait for the
  status: in that window the branch rule does not block the merge.
- A pull request from a branch of this repository can give its own `pull_request` job `statuses: write` and post a
  passing status under either name, which stands until the next run of `main-pr-status.yml`. A fork pull request
  cannot; its token is read-only.

Both are open as long as the branch rule accepts the names from GitHub Actions, because the jobs of a pull request and
`main-pr-status.yml` share that source. The fix is to require both names from a dedicated source the pull request
cannot use: a GitHub App whose key is stored only in an environment that only `main` may deploy to, with the required
checks of the branch rule of `main` pinned to that app, and `main-pr-status.yml` posting the statuses with that app's
token. Until then the branch rule of `main` must require exactly the two names, "Release PR from the bot" and "Main only
from develop", and accept them as commit statuses set by GitHub Actions; the signal jobs have other names, and with no status
and no check run of a required name the merge stays blocked.

One-time step at the release of this setup: the default branch is `main`, and GitHub runs a `workflow_run` workflow,
`issue_comment` and `schedule` only from the default branch. So `main-pr-status.yml` and the guard's trigger on
"a38 pr event" take effect only once the change is released to `main`. Until then the guard reacts to comments, the
schedule, manual dispatch and finished runs of Wallet API CI, but not to "a38 pr event" (its old `pull_request_target`
trigger on `main` fails at start), and the old checks "Release PR from the
bot" and "Main only from develop" on `main` fail at start as well. The release pull request that carries the change can
therefore get the two statuses from no workflow. For that one release pull request an admin checks its author
(`github-actions[bot]`) and head (`DFXswiss/wallet-api@develop`) and either sets the two commit statuses "Release PR from
the bot" and "Main only from develop" on its head once, or merges it with a bypass of the branch rule. At that moment the
admin switches the branch rule of `main` to require these two names as commit statuses. From then on
`main-pr-status.yml` provides them for every pull request into `main`.

Reviews follow [REVIEW.md](REVIEW.md).

Commits must be signed.

Keep changes scoped to this service. Wallet API owns its database and its session tokens; it does not implement customer
identity verification, purchasing, selling, or account linking for another service.

## Development and release workflow

The DFX development and release workflow of the DFX team rule set applies to this repository (skill
`entwicklungs-und-freigabeworkflow` of the team plugin `dfx`, "DFX – Verbindlicher Entwicklungs- und
Freigabeworkflow"). Its binding core:

- Development, deployment, and switching a feature on are separate steps.
- A new feature is defined explicitly in the versioned configuration files named below: on for Develop, off for Staging
  and Production. A missing configuration is not allowed. Staging and Production have the same feature configuration;
  they differ only for a while during a release a person ordered explicitly, to test the coming change on Staging.
- A feature can be merged and deployed safely while it is off, in the frontend, the backend, the API, and background
  processes; existing behaviour does not change by accident.
- An AI agent, on its own and within its existing permissions, develops and tests locally, merges its feature pull
  request into Develop and tests the feature there, then merges into Staging and tests there that the feature is
  really off and has no unintended effect, together with regression tests of the existing functions. Then it reports
  to a person that the change is ready for Production. A failed test stops it: it goes on to no further stage and
  reports no successful release.
- Switching an existing feature on or off is a pull request of its own that changes only the configuration files
  needed for it: no code change, bug fix, refactoring, or unrelated configuration change. An agent prepares and opens
  it only after an explicit order of a person and never decides on its own to switch a feature on or off. To switch a
  feature on, the agent changes the configuration of Staging and Production, merges into Develop (no new functional
  test there), merges into Staging, tests the feature and runs regression tests there, and reports to a person that
  it is ready for Production; after a failure it recommends no release.
- Only a person merges into Production.

The feature configuration of this repository is in `src/config/environments/`: `dev.ts`, `stg.ts`, `prd.ts`, and
`loc.ts` (local development and the test suite), one per value of `ENVIRONMENT`, of the type `EnvironmentConfig`
(`environment-config.ts`) and listed in `index.ts`. Today it has two sections: `walletFamilies` (`bitcoin`, `spark`,
`evm`, each `true` or `false`) and `walletLookups` (`lnurl`, `ens`, each only `false` until step 7b of
[docs/sync-migration-plan.md](docs/sync-migration-plan.md)). For the switches, the deployment sets only
`ENVIRONMENT`; no environment variable sets one of these switches (README.md, "Wallet families"). A new switch is a key
of `EnvironmentConfig` or of one of its sections, and all four files set it. A missing configuration does not pass:

- an environment without its file, or a file without a key of `EnvironmentConfig` or of one of its sections, does not
  compile (`npm run build`, `npm test`);
- a missing, unknown, or non-boolean switch of `walletFamilies`, and a missing or unknown switch of `walletLookups` or
  one that is not `false`, stops boot;
- `test/environment-configs.spec.ts` (part of `npm test`) fails for an optional key of `EnvironmentConfig` or of one of
  its sections, for a section that a file does not set, and for a value that is `undefined` or `null` or whose key or
  type differs from `prd.ts`.

Which branch deploys which environment today (`.github/workflows/`):

| Environment | Branch    | Workflow                                                 | Image tag | Environment file |
| ----------- | --------- | -------------------------------------------------------- | --------- | ---------------- |
| Develop     | `develop` | `wallet-api-dev.yml`, on every push to `develop`         | `beta`    | `dev.ts`         |
| Staging     | `staging` | `wallet-api-stg.yml`, started by `staging-from-main.yml` | `stg`     | `stg.ts`         |
| Production  | `main`    | `wallet-api-prd.yml`, on every push to `main`            | `latest`  | `prd.ts`         |

The workflows publish the image tags; which server runs a tag, and with which `ENVIRONMENT`, is set outside this
repository, so the last column names the file meant for that environment. Where today's flow and values differ from
the DFX workflow:

- Staging does not come before Production. Changes go from `develop` to `main` through the release pull request; only
  after that merge does `staging-from-main.yml` fast-forward `staging` to the new `main` head and build `stg`. There is
  no merge from `develop` into `staging`, so Staging runs what Production already runs.
- Today's values are the same in every environment: `bitcoin` on, `spark` and `evm` off, both lookups off. So `spark`
  and `evm` are off in Develop as well, by the owner decision named in the environment files, and the lookups cannot be
  switched on before their sync exists. [docs/architecture-rule.md](docs/architecture-rule.md), the section "Where the
  logic lives" above, and REVIEW.md keep Spark off in every environment until its traffic runs through this service
  and the sync service.
- `loc.ts` is meant to match Production, not Develop ("a local run shows what the app shows in production"), so a new
  feature that is on only in Develop would be off in a local run and in the test suite.

Until the owner decides otherwise, the rules of this file and of REVIEW.md stay in force where they differ from the
DFX workflow (among them: `staging` is moved only by `staging-from-main.yml`, pull requests never target `staging`, the
release pull request into `main` is opened only by the Auto Release PR workflow, and the architecture rule comes before
every other section): a step they do not allow is not taken, the agent stops and reports, and a person decides and
merges.
