# Release of the image by hand

`.github/workflows/wallet-api-prd.yml` builds `dfxswiss/wallet-api` on a push to `main` and promotes it to `latest`.
This is the fallback for as long as the release workflows (`wallet-api-dev.yml`, `wallet-api-stg.yml`,
`wallet-api-prd.yml`) are switched off in this repository (GitHub Actions were switched off on 2026-11-18; the checks
of pull requests run again, the release workflows run again on GitHub-hosted runners once an admin switches them on):
a person with write access to
`dfxswiss/wallet-api` on Docker Hub publishes the image by hand with `scripts/release-image.sh`. The script does what
the workflow does and checks the image before anything is published. This manual fallback is a deviation from the rule
that deployments are fully automatic (CONTRIBUTING.md, "Branch flow and deployments: rule and today's deviation"); it
ends once an admin switches the release workflows on again.

## What you need

- A clone of this repository, Docker with buildx, `jq` and `openssl`. A Mac with Apple silicon or an arm64 Linux host
  builds natively; elsewhere buildx emulates `linux/arm64` (QEMU), which is slower.
- The containerd image store (Docker Desktop: Settings > General > "Use containerd for pulling and storing images";
  Docker Engine: `"features": {"containerd-snapshotter": true}` in `daemon.json`). With it the ID of the checked image
  is the digest that the push publishes, and the script refuses to promote anything else.
- Write access to `dfxswiss/wallet-api` on Docker Hub. No password and no token: you sign in in the browser.

## Steps

```bash
git checkout develop && git pull                       # any branch that contains scripts/release-image.sh
bash scripts/release-image.sh build                    # head of origin/main; publishes nothing
bash scripts/release-image.sh publish <sha from build> # sign in, confirm, push
```

`build` (about a minute on arm64):

1. Checks the commit out into a temporary clean worktree (what the workflow's checkout sees) and builds it as the
   workflow does: the `Dockerfile` of the repository, no build arguments, `linux/arm64`, buildx with the
   `docker-container` driver, provenance `mode=max` (what `docker/build-push-action` records for a public repository),
   tag `dfxswiss/wallet-api:<sha>`, into the local image store.
   Because the context is a git checkout, buildx records the repository and the commit (`vcs:source`, `vcs:revision`)
   in the provenance of the image.
2. Checks the image: platform `linux/arm64`; a throwaway Postgres 16 with the roles `wallet_api` and `wallet_sync`
   and one login in each (as `docs/sync-service.md` describes for the infrastructure); wallet-api with
   `ENVIRONMENT=prd`, migrations as the schema owner, the API as the `wallet_api` login: `/v1/wallet/health` 200 and
   every migration of `src/database/migrations.ts` recorded; `/version` (200 must name the commit; 404 is reported,
   wallet-api has no such endpoint today); the start command `sync` as the `wallet_sync` login with `ENVIRONMENT=loc`
   (no chain and no price source needed): `/health` 200 and a successful database job. On `prd` the sync service also
   needs its chain variables, which the PRD stack provides; without price variables it starts without price jobs. The containers and the network are removed
   afterwards.
3. Prints the size and the image ID and writes the commit and the ID to `$OUT` (default `~/wallet-api-release-out`).

`publish`:

1. Refuses a commit other than the head of `origin/main` (`latest` comes only from `main`, as in the workflow) and an
   image other than the one `build` checked.
2. `docker login`: Docker prints a one-time code and the address `https://login.docker.com/activate`. Open it, check
   that the code is the same, confirm with the Docker Hub account that may write `dfxswiss/wallet-api`. This is the
   only click. The code is valid for a few minutes; if it expires, run `publish` again.
3. Asks you to type the first 12 characters of the commit. Anything else publishes nothing.
4. `docker push dfxswiss/wallet-api:<sha>`, checks that the pushed digest is the checked image ID and that its
   provenance names `<sha>`, then
   `docker buildx imagetools create --tag dfxswiss/wallet-api:latest dfxswiss/wallet-api:<sha>` (the promote step of
   the workflow), prints both digests and the line for the PRD stack, `dfxswiss/wallet-api:latest@sha256:<digest>`,
   and logs out.

## After publishing

The workflow also told the infrastructure about the new digest (`image-published`). By hand, put the printed
`dfxswiss/wallet-api:latest@sha256:<digest>` into the PRD stack (DFXServer/dfxcore,
`infrastructure/dfxcoreprd/wallet-api/`) for both `wallet-api` and `wallet-sync`. The roles `wallet_api` and
`wallet_sync` and their logins must exist on the PRD database before the first start of an image that contains the
migration `SyncJobState` (`docs/sync-service.md`, "Database roles").

## Which commit runs

wallet-api has no `/version` endpoint. The commit of a running container is read from its image digest:

```bash
docker inspect wallet-api --format '{{.Config.Image}}'   # on the host: dfxswiss/wallet-api:latest@sha256:<digest>
docker buildx imagetools inspect dfxswiss/wallet-api@sha256:<digest> --format '{{json .Provenance}}' \
  | jq -r '[.. | objects | .["vcs:revision"]? // empty] | first'   # the commit
```

The tag `dfxswiss/wallet-api:<sha>` of that commit has the same digest
(`docker buildx imagetools inspect dfxswiss/wallet-api:<sha>`).

Once the release workflows run again, the workflow publishes as before and this is not needed.

## GitHub settings of the release workflows

The release workflows read the Docker Hub and dispatch secrets and request an identity token for the image publish
endpoint. The branch check at the top of each workflow is part of the workflow file, which anyone with write access
can change on a branch of their own and start with `workflow_dispatch`; it does not protect the secrets. They are
protected by GitHub environments: every job that reads a secret or requests an identity token names its environment,
and GitHub releases the environment's secrets only to a run from a branch that the environment allows.

| Workflow             | Jobs                        | Environment   | Deployment branch | Tag      |
| -------------------- | --------------------------- | ------------- | ----------------- | -------- |
| `wallet-api-prd.yml` | `build-and-push`, `promote` | `production`  | `main`            | `latest` |
| `wallet-api-stg.yml` | `build-and-push`, `promote` | `staging`     | `staging`         | `stg`    |
| `wallet-api-dev.yml` | `build-and-push`, `promote` | `development` | `develop`         | `beta`   |

`test/release-workflows.spec.ts` (part of `npm test`) parses every workflow in `.github/workflows/` as YAML (the
`yaml` package, YAML 1.2; anchors, aliases and merge keys resolved, duplicate keys refused) and fails when a job
without one of the environments `production`, `staging` or `development` reads a stored secret or may request an
identity token, when a workflow does so outside its jobs (wherever that stands in the file), when a release job names
another environment than the table, or when a release workflow loses its branch check. It scans every string of a job,
mapping keys included, so a `#` line inside a `run: |` block (GitHub still evaluates `${{ }}` there), a quoted or
spaced job id, flow-style jobs and values reused through an alias or a merge key are all seen. A stored secret is any
use of the `secrets` context in a `${{ }}` expression or an `if:` value (case-insensitive) other than
`secrets.GITHUB_TOKEN`: `secrets.NAME`, `secrets['NAME']`, `secrets.*` (also in `join(secrets.*, ',')`),
`toJSON(secrets)`, the bare `secrets`; and a `secrets:` key of a job (`inherit` or a map). An identity token is
`permissions: write-all` or `id-token: write`, in any letter case. An environment counts in short form or map form
(`name:`); an expression as environment counts as none. What the test cannot see: secrets that reach a job other than
through its workflow file (there is no such way for a job of this repository; an action or a called workflow gets a
secret only through the `with:`, `env:` or `secrets:` the test scans), and a difference between how GitHub and the
`yaml` package read a file (the test resolves merge keys and refuses duplicate keys, so it reads at least as much as
GitHub runs). `secrets['GITHUB_TOKEN']` counts as a stored secret (stricter than needed).

One job reads a secret outside an environment: `e2e` of `full-stack-e2e.yml` (the Full-stack E2E check, see
CONTRIBUTING.md). It hands exactly the repository secret `E2E_API_CHECKOUT_KEY`, a read-only deploy key of the private
API repository, to the shared full-stack workflow, and nothing else. It runs without an environment because the check
must not create a GitHub deployment on every pull request event. The test exempts exactly that shape: that file, that
job, a `secrets:` map with only that key whose value names only that secret, no other secret use, no identity token and
no `environment:`; any other form of it fails. The key grants read access to the API source only; it is no release
credential, and it is not one of the secrets steps 1 to 3 below move into the environments.

The `environment:` lines alone protect nothing. When a job names an environment that does not exist, GitHub creates it
on the first run, without a branch policy and without secrets, and the job runs; repository and organization secrets
stay readable by every job, with or without an environment. The protection holds only once all of the required
steps 1 to 6 below are applied. Step 3 (repository and organization secrets deleted) is the one that keeps the
secrets away from runs of other branches; step 4 keeps the `development` and `staging` credentials from writing
`latest` only once `stg` and `beta` are published to repositories of their own (until then the residual of step 4
stays); step 5 keeps people from pushing to the release branches directly; step 6 keeps identity tokens of other
branches and environments away from the image publish endpoint. After steps 1 to 3, a release job on its
own branch whose environment lacks a secret fails: without the Docker Hub secrets before anything is pushed; without
`DISPATCH_TOKEN` or `DISPATCH_REPO` (`production` and `development`, manual runs only) in the step "Notify
infrastructure", which fails the run, but only after the promote step has already moved the channel tag. An admin of
this repository applies steps 1 to 5 and 7, except the check of `image-published` per tag in step 4, which the owner
of the repository in `DISPATCH_REPO` makes there; the operator of the image publish endpoint applies step 6. All of
this is done before the release workflows run with their `environment:` lines, since every push to `main`, `staging`
or `develop` starts one:

1. Settings > Environments: create `production`, `staging` and `development`. For each, "Deployment branches and
   tags": "Selected branches and tags" with exactly one branch rule, `main` for `production`, `staging` for `staging`,
   `develop` for `development`. No tag rule, no wildcard.
2. Put `DOCKER_USERNAME` and `DOCKER_PASSWORD` into each of the three environments as environment secrets, and
   `DISPATCH_TOKEN` and `DISPATCH_REPO` into `production` and `development` (the two workflows that send the
   dispatch).
3. Delete the same secrets at repository level (Settings > Secrets and variables > Actions > Repository secrets) and
   make sure no organization secret of the same name is available to this repository. A repository or organization
   secret would still be readable by any job, with or without an environment.
4. Separate credentials per environment, so that the `staging` and `development` credentials cannot write `latest`.
   Docker Hub: for each of `production`, `staging` and `development` either a Docker Hub account of its own whose
   rights cover only the repository that environment publishes to, or an organization access token scoped to that
   repository. A personal access token is no option: it has one permission level for every repository its account can
   reach. Neither kind is scoped to tags: in one repository `dfxswiss/wallet-api`, credentials that can push `beta` or
   `stg` can also push `latest`. Separate credentials therefore protect `latest` only when `stg` and `beta` are
   published to other repositories than `latest` (for example `dfxswiss/wallet-api-stg` and `dfxswiss/wallet-api-dev`,
   with the workflows and the stacks changed to match). Until that is done, the residual stays: whoever can run a job in
   the `staging` or `development` environment (a push to `staging` or `develop`) holds credentials that can overwrite
   `latest`. `DISPATCH_TOKEN` (`production` and `development`): one per environment, each of a user of its own, and
   the repository in `DISPATCH_REPO` accepts `image-published` for a tag only from the user of that tag's environment
   (a change in that repository, made by its owner); otherwise a `development` job can send `image-published` with the
   tag `latest`.
5. Branch protection (Settings > Branches or rulesets) of `main`, `staging` and `develop` against direct pushes and
   force pushes: changes only through pull requests with at least one required approval, `develop` included. `staging`
   is today updated only by `staging-from-main.yml`, so its rule must let GitHub Actions push. This is a deviation
   from the rule of the DFX development and release workflow (CONTRIBUTING.md, "Branch flow and deployments: rule and
   today's deviation"): under the rule `staging` takes changes only through the release pull request from `develop`,
   and its rule then lets no workflow push. Until then, the limit: a workflow run's
   `GITHUB_TOKEN` acts as the GitHub Actions app, whichever workflow it is, so a rule that lets `staging-from-main.yml`
   push lets every workflow run with `contents: write` push to `staging` as well, also a workflow that a person with
   write access adds on a branch of their own and starts with `workflow_dispatch`. GitHub offers no rule that allows
   one workflow file only. A push made with a run's `GITHUB_TOKEN` starts no `push` workflow, so such a push publishes
   `stg` only when a run with `actions: write` or a person with write access then dispatches `wallet-api-stg.yml` on
   `staging` (as `staging-from-main.yml` does with `gh workflow run wallet-api-stg.yml --ref staging`; a dispatch by a
   person would be a manual step, which the rule of automatic deployments excludes). A `GITHUB_TOKEN` cannot push
   changes to workflow files (that needs the `workflows` permission, which it never has), so such a push cannot change
   the workflows that `staging` runs.
6. Required: the image publish endpoint (`https://image-published.dfxserve.com/v1/image-published`) checks the claims
   of the identity token. For every tag it requires the claim `repository` `DFXswiss/wallet-api`, and it accepts a
   token for the `latest` tag only with `environment` `production` and `ref` `refs/heads/main`; for `stg` only with
   `environment` `staging` and `ref` `refs/heads/staging`, for `beta` only with `environment` `development` and `ref`
   `refs/heads/develop`. Without this check any branch can request an identity token (a workflow on it only needs
   `id-token: write`, no secret and no environment) and have the endpoint accept it. With an environment the token's
   `sub` becomes `repo:DFXswiss/wallet-api:environment:<environment>` instead of `repo:DFXswiss/wallet-api:ref:<ref>`:
   an endpoint still configured for the old `sub` refuses the tokens of the release jobs, so its configuration must be
   changed together with steps 1 and 2. This is a setting of the endpoint, not of GitHub.
7. No required reviewers and no wait timer on `production`, `staging` or `development`: a deployment runs without a
   manual step or approval between the merge and the rollout (CONTRIBUTING.md, "Branch flow and deployments: rule and
   today's deviation"). `main` itself only moves through the reviewed release pull request (`main-from-develop.yml`,
   `release-pr-author.yml`) once step 5 is applied.
