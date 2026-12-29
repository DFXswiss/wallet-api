# Release of the image by hand

`.github/workflows/wallet-api-prd.yml` builds `dfxswiss/wallet-api` on a push to `main` and promotes it to `latest`;
the workflow is enabled and only publishes the image (CONTRIBUTING.md, "Production rollout"). This page is the fallback
for when the workflow cannot run (for example while GitHub Actions does not run in this repository): a person with
write access to `dfxswiss/wallet-api` on Docker Hub publishes the production image by hand with
`scripts/release-image.sh`. The script does what the workflow does and checks the image before anything is published.
Publishing `latest`, by the workflow or by hand, is no production rollout: Production is rolled out only after two valid
approvals from whitelisted keys (CONTRIBUTING.md, "Production rollout").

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
   the label `org.opencontainers.image.revision=<sha>` (as the workflows set it; the deploy gate compares it with the
   approved commit), tag `dfxswiss/wallet-api:<sha>`, into the local image store.
   Because the context is a git checkout, buildx records the repository and the commit (`vcs:source`, `vcs:revision`)
   in the provenance of the image.
2. Checks the image: platform `linux/arm64`; the label `org.opencontainers.image.revision` names the commit; a throwaway Postgres 16 with the roles `wallet_api` and `wallet_sync`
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

The workflow also told the infrastructure about the new digest (`image-published`). Putting the digest into the PRD
stack is the production rollout: it needs two valid approvals from whitelisted keys first, and no tool for
these approvals exists yet (CONTRIBUTING.md, "Production rollout"). With both approvals, put the printed
`dfxswiss/wallet-api:latest@sha256:<digest>` into the PRD stack of the infrastructure for both `wallet-api` and `wallet-sync`. The roles `wallet_api` and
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

While `wallet-api-prd.yml` runs, the workflow publishes the image and this page is not needed.

## Image of the Breez LNURL server

`.github/workflows/breez-lnurl-image.yml` publishes `dfxswiss/breez-lnurl`, the server of the Lightning addresses
([lightning-address.md](lightning-address.md)). Breez publishes only its source, so the workflow builds it from the
recipe in `docker/breez-lnurl/`: `build.conf` names the source, the version and the revision, `Dockerfile` builds it. It
runs on a push to `develop` that changes the recipe or the workflow, and by hand on `develop`.

### Publish a new version

Before the first run, the repository `dfxswiss/breez-lnurl` must exist on Docker Hub and be public, because the workflow
looks the tag up and verifies the signature without a login, and the login of the environment `development` must be able to
write it.

1. Change `docker/breez-lnurl/build.conf` in a pull request:
   - with a new version of `@breeztech/breez-sdk-spark`, set `TAG` to that version, `COMMIT` to the commit the tag points
     to (`git ls-remote https://github.com/breez/spark-sdk.git 'refs/tags/<TAG>*'`; for an annotated tag the line with
     `^{}`) and `REVISION=1`. `test/breez-lnurl-image.spec.ts` fails while `TAG` differs from the pinned version. Compare
     the Rust version of the Dockerfile with `rust-toolchain.toml` of the new source;
   - to build the same version again, for example on a newer base image, raise `REVISION` by 1.
2. After the merge into `develop` the workflow checks that `TAG` points to `COMMIT`, builds the image for `linux/arm64`,
   scans it (a critical finding stops the run), pushes it as `<TAG>-<first 8 of COMMIT>-r<REVISION>` and signs its digest.
   The run keeps the SBOM as the artifact `breez-lnurl-sbom`; its summary shows image, revision tag and digest.

There is no `latest`, and the workflow does not overwrite a revision tag it finds: when the tag exists, the run ends green
without a build. It looks the tag up before it pushes, but it cannot stop another writer between lookup and push, nor one
that moves the tag later. The
scan covers the Alpine packages of the image. The Rust crates are linked into the binary, where it does not see them.

The workflow shares the Docker Hub login of the DEV deploy (`DOCKER_USERNAME` and `DOCKER_PASSWORD` of the environment
`development`), so whoever holds that login can write both `dfxswiss/wallet-api` and `dfxswiss/breez-lnurl`. This is
accepted because the image is consumed only pinned by digest with a verified signature ("Verify the image"). What the
signature does not prevent: whoever can write `dfxswiss/breez-lnurl` can replace or delete a signature tag, also with the
tag rule below, and then the verification of a pinned image fails until its digest is signed again.

Optional hardening: make the revision tags immutable on Docker Hub (`dfxswiss/breez-lnurl`, Settings > General > Tag
mutability settings, specific tags): `^[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]+-r[0-9]+$`. The signature tags (`sha256-….sig`)
stay mutable, so a rerun can sign.

### Verify the image

Pin the digest, never the tag, and check its signature with `docker/breez-lnurl/image-signing.pub` (cosign 2.6.1):

```bash
cosign verify --key image-signing.pub --insecure-ignore-tlog=true dfxswiss/breez-lnurl@sha256:<digest>
```

The option is needed because the signature has no entry in a transparency log.

Take the digest from the summary "Published and signed" of the run that published the revision you want. The signature
proves that a holder of the signing key signed the digest, not which revision it is: a moved revision tag can point to an older signed
image. A run that finds the tag shows only its current digest in the registry.

### When a run fails

- In `check`, `key` or `build`: repair the cause and run the workflow again. Nothing was published.
- In `publish`, at any step, also when it is not known whether the push reached Docker Hub: use "Re-run failed jobs" on that
  run (`gh run rerun <run id> --failed`), within 30 days. It needs the signing key that belongs to the `image-signing.pub` of
  that run's commit; after a key change it stops at the key check, so raise `REVISION` instead. It
  also needs the artifact `breez-lnurl-image` of that run, which a shorter artifact retention of the repository or
  organization deletes before the 30 days; the rerun then fails at the download. Without the artifact, run the workflow
  again when the revision tag is absent, and raise `REVISION` when it exists. The rerun
  runs only the job `publish` again, which takes the image that run built and looks the revision tag up:
  - the tag has the digest of that image: it signs the digest;
  - the tag is gone: it pushes the same image again and signs it;
  - the tag has another digest, so another writer moved it: it stops and signs nothing. Raise `REVISION`.
- "Re-run all jobs", a new run, or a rerun after 30 days cannot replace that: while the tag exists, such a run builds and
  signs nothing, writes no summary "Published and signed", and warns when the signature is missing. Raise `REVISION` then.

When the signature of a published image was deleted or replaced later, a holder of the key that belongs to the
`image-signing.pub` of the publishing run signs the same digest again. Take the digest from the summary of that run, never
from the registry:

```bash
docker login # an account that can write dfxswiss/breez-lnurl
cosign sign --key cosign.key --tlog-upload=false dfxswiss/breez-lnurl@sha256:<digest> # asks for the password of the key
anonymous="$(mktemp -d)" && DOCKER_CONFIG="$anonymous" cosign verify --key image-signing.pub \
  --insecure-ignore-tlog=true dfxswiss/breez-lnurl@sha256:<digest> # without the login
```

Without that key the digest cannot be verified again: raise `REVISION`, and consumers move their pin to the new digest.

### Signing key

The environment `development` holds the key pair's private half in two secrets, and the repository the public half:

| Name                                   | Content                                                                      |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| Secret `BREEZ_LNURL_SIGNING_KEY`       | the text of `cosign.key`: PEM, `ENCRYPTED SIGSTORE PRIVATE KEY`, ECDSA P-256 |
| Secret `BREEZ_LNURL_SIGNING_PASSWORD`  | the password that opens it, not empty                                        |
| `docker/breez-lnurl/image-signing.pub` | the text of `cosign.pub`: PEM, `PUBLIC KEY`                                  |

The workflow hands both secrets to cosign in the environment of the step and writes neither to a file. Before the build
and again before the push it checks that the key opens and belongs to `image-signing.pub`; without a
secret or with another key it stops there. To make the key pair, with Docker and `gh` as an admin of this repository:

```bash
(
  set +x -euo pipefail # +x: a trace would print the password
  keys="$(mktemp -d)"
  echo "Folder of the key pair: $keys"
  COSIGN_PASSWORD="$(openssl rand -base64 32)"
  export COSIGN_PASSWORD
  printf '%s' "$COSIGN_PASSWORD" > "$keys/password"
  docker run --rm --user "$(id -u):$(id -g)" --env COSIGN_PASSWORD --volume "$keys:/keys" --workdir /keys \
    gcr.io/projectsigstore/cosign@sha256:68839b7f13dac5a6744a5d8818e984dd39183374e37855c19e14d623d9bc9037 generate-key-pair
  test -s "$keys/cosign.key"
  test -s "$keys/cosign.pub"
  gh secret set BREEZ_LNURL_SIGNING_KEY --repo DFXswiss/wallet-api --env development < "$keys/cosign.key"
  gh secret set BREEZ_LNURL_SIGNING_PASSWORD --repo DFXswiss/wallet-api --env development < "$keys/password"
  cat "$keys/cosign.pub"
)
```

The block stops at the first failure and changes no secret before both key files exist. When an upload fails, the two
secrets may not match: run both `gh secret set` commands again with the files of the printed folder, or with the former
key and password from the password manager to go back.

The printed `cosign.pub` is the new content of `docker/breez-lnurl/image-signing.pub`, through a pull request. Keep
`cosign.key` and the password in the password manager, then delete the folder. The merge of the public key starts the
workflow. A new key pair makes the old signatures fail against the new public key, so consumers of an older digest keep
the public key it was signed with.

## GitHub settings of the release workflows

The release workflows read the Docker Hub, dispatch and signing secrets; none of them requests an identity token. The branch
check at the top of each workflow is part of the workflow file, which anyone with write access
can change on a branch of their own and start with `workflow_dispatch`; it does not protect the secrets. They are
protected by GitHub environments: every job that reads a secret or requests an identity token names its environment,
and GitHub releases the environment's secrets only to a run from a branch that the environment allows.

| Workflow                | Jobs                        | Environment   | Deployment branch | Tag                                 |
| ----------------------- | --------------------------- | ------------- | ----------------- | ----------------------------------- |
| `wallet-api-prd.yml`    | `build-and-push`, `promote` | `production`  | `main`            | `latest`                            |
| `wallet-api-stg.yml`    | `build-and-push`, `promote` | `staging`     | `staging`         | `stg`                               |
| `wallet-api-dev.yml`    | `build-and-push`, `promote` | `development` | `develop`         | `beta`                              |
| `breez-lnurl-image.yml` | `key`, `publish`            | `development` | `develop`         | revision tag `dfxswiss/breez-lnurl` |

The job `build` of `breez-lnurl-image.yml` runs third-party code, so it has no environment and reads no secret.
Its job `check` has none either, because GitHub drops a job output that contains a secret of the environment
(`test/breez-lnurl-image.spec.ts`).

`test/release-workflows.spec.ts` (part of `npm test`) parses every workflow in `.github/workflows/` as YAML (the
`yaml` package, YAML 1.2; anchors, aliases and merge keys resolved, duplicate keys refused) and fails when a job
without one of the environments `production`, `staging` or `development` reads a stored secret or may request an
identity token, when a workflow does so outside its jobs (wherever that stands in the file), when a release job of
a `wallet-api-*.yml` row names another environment than the table, or when one of these three workflows loses its branch
check; `test/breez-lnurl-image.spec.ts` checks both for the row `breez-lnurl-image.yml`. The first test scans every string of a job,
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

No job reads a secret outside an environment; the test has no exemption.

The `environment:` lines alone protect nothing. When a job names an environment that does not exist, GitHub creates it
on the first run, without a branch policy and without secrets, and the job runs; repository and organization secrets
stay readable by every job, with or without an environment. The protection holds only once all of the required
steps 1 to 5 below are applied. Step 3 (repository and organization secrets deleted) is the one that keeps the
secrets away from runs of other branches; step 4 keeps the `development` and `staging` credentials from writing
`latest` only once `stg` and `beta` are published to repositories of their own (until then the residual of step 4
stays); step 5 keeps people from pushing to the release branches directly. After steps 1 to 3, a release job on its
own branch whose environment lacks a secret fails: without the Docker Hub secrets before anything is pushed; without
`DISPATCH_TOKEN` or `DISPATCH_REPO` (`production` and `development`, manual runs only) in the step "Notify
infrastructure", which fails the run, but only after the promote step has already moved the channel tag. An admin of
this repository applies steps 1 to 6, except the check of `image-published` per tag in step 4, which the owner
of the repository in `DISPATCH_REPO` makes there. All of
this is done before the release workflows run with their `environment:` lines, since every push to `main`, `staging`
or `develop` starts one:

1. Settings > Environments: create `production`, `staging` and `development`. For each, "Deployment branches and
   tags": "Selected branches and tags" with exactly one branch rule, `main` for `production`, `staging` for `staging`,
   `develop` for `development`. No tag rule, no wildcard.
2. Put `DOCKER_USERNAME` and `DOCKER_PASSWORD` into each of the three environments as environment secrets, and
   `DISPATCH_TOKEN` and `DISPATCH_REPO` into `production` and `development` (the two workflows that send the
   dispatch). `BREEZ_LNURL_SIGNING_KEY` and `BREEZ_LNURL_SIGNING_PASSWORD` go into `development` only ("Signing key"
   above).
3. Delete the same secrets at repository level (Settings > Secrets and variables > Actions > Repository secrets) and
   make sure no organization secret of the same name is available to this repository. A repository or organization
   secret would still be readable by any job, with or without an environment.
4. Separate credentials per environment, so that the `staging` and `development` credentials cannot write `latest`.
   Docker Hub: for each of `production`, `staging` and `development` either a Docker Hub account of its own whose
   rights cover only the repository that environment publishes to, or an organization access token scoped to that
   repository. The one exception is `dfxswiss/breez-lnurl`: the credential of `development` can write it as well ("Image
   of the Breez LNURL server"). A personal access token is no option: it has one permission level for every repository its account can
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
   force pushes: changes only through pull requests with at least one required approval, `develop` included. `staging` takes changes only through the
   release pull request from `develop` (CONTRIBUTING.md, "Branch flow and deployments"), so its rule lets no workflow
   push.
6. No required reviewers and no wait timer on `production`, `staging` or `development`: a release workflow publishes
   its tag without a manual step or approval after the merge (CONTRIBUTING.md, "Branch flow and deployments"). For
   `production` that publish is no production rollout, which needs the two approvals from whitelisted keys of CONTRIBUTING.md,
   "Production rollout".
   `staging` and `main` only move through the release pull requests (`release-source-branch.yml`,
   `release-pr-author.yml`, `release-pr-status.yml`) once step 5 is applied.
