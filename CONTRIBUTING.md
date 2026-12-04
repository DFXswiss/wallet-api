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
and must pass; it needs a Postgres database, see the rule. Checks run on agent.dfx.swiss, never in GitHub Actions.
Today's violations are listed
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
request that moves the seed or the private key into this service in plaintext is incomplete; encrypted seeds follow
the section "Seeds and private keys: encrypted only, never in plaintext".

The repository starts with `main` only. The `ensure-branches.yml` workflow creates `develop` when that ref is absent.
The `staging-from-main.yml` workflow owns `staging`, and nothing else does: it creates `staging` when absent,
fast-forwards it to every new `main` head, and then starts the `stg` build, including when `staging` already points at
the head. Pull requests never target `staging`. The pull request that introduces that workflow targets `develop` and
becomes active when the bot release pull request reaches `main`. Later pull requests target `develop`.

The pull request from `develop` into `main` is opened only by the Auto Release PR workflow, as `github-actions[bot]`. A
person does not open it. On the next push to `develop`, the workflow closes a release pull request that a person opened
and opens its own. The check "Release PR from the bot" fails any other author.

A38 is the review and local CI standard. The job inventory is `.github/a38.json`. The branch scope is
`.github/pr-guard.json`. The guard enforces A38 on pull requests into `develop`. `main` is excluded: its only
pull request is the release pull request from `develop`, which carries changes that already passed A38 on `develop`.

The standard is pinned at
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38.md>.
The guard guide is pinned at
<https://github.com/DFXswiss/agent/blob/3528240c62d72e8f50f8ec5ddda0c4d213f0f04a/docs/a38-guard.md>.

Required before a pull request is marked ready for review and before every merge: these npm scripts pass on the head of
the pull request. They run on agent.dfx.swiss (or locally), never as GitHub Actions; the pull request names the run.
There is no GitHub check for them; without a passing run the pull request is not merged.

- `npm run format:check` passes.
- `npm run lint` passes.
- `npm test` passes.
- `npm run build` passes.
- `npm run check:architecture` passes (needs `ARCHITECTURE_TEST_DATABASE_URL`, see
  [docs/architecture-rule.md](docs/architecture-rule.md)).
- `npm run test:sync` passes (needs `SYNC_TEST_DATABASE_URL`, see [docs/sync-service.md](docs/sync-service.md)): the
  database tests of the sync service, of sending through the database, and of the price routes, among them the grants
  of the two database roles, and 100 % coverage of their modules.
- `npm run test:spark` passes (needs `SYNC_TEST_DATABASE_URL` as well): the Spark endpoints, their tables and grants,
  and 100 % coverage of `src/spark/` and the Spark migration.

The A38 job inventory (`.github/a38.json`) covers only the first four, which need no database; the last three are
required all the same.

Reviews follow [REVIEW.md](REVIEW.md).

Commits must be signed.

Keep changes scoped to this service. Wallet API owns its database and its session tokens; it does not implement customer
identity verification, purchasing, selling, or account linking for another service.

## Seeds and private keys: encrypted only, never in plaintext

A wallet seed, a wallet private key (any key derived from the seed), a passkey private key, or a key that encrypts a
seed (a key-encryption key, KEK) never reaches this service in plaintext: not in a request, a response, a log, the
database, or a backup. This service may store **encrypted** wallet seeds (owner decision of 2026-12-04): one
ciphertext per sign-in method of a wallet, made on the device under a key that only the device can derive, and
returned to the device as it was stored. This service can neither open nor re-encrypt a ciphertext and never holds what
would open it. The planned model is [docs/encrypted-seed-storage.md](docs/encrypted-seed-storage.md).

The OPAQUE server setup of the password method (OPRF seed, server key-exchange key pair, fake key pair) is this
service's own secret, not a key of a wallet: it is kept in the service's environment, never in the database, an export,
or a backup, and it is never a key that opens a slot.

A pull request that sends, stores, logs, or derives a wallet seed, a wallet or passkey private key, or a KEK in
plaintext in this service is rejected, as is one that lets this service decrypt a stored ciphertext or lowers the
strength floor of that document.
