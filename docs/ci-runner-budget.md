# CI runner budget

The budget is defined in the A38 method, chapter
[Start and budget of the checks](https://github.com/DFXswiss/agent/blob/develop/docs/a38.md#start-and-budget-of-the-checks).
Here it is counted as 600 seconds per push to `develop`, `staging`
or `main`, or per update of a pull request into one of them. Count **all automatic jobs** of that event, including its
release pull request and the follow-ups that run on the default branch (`workflow_run`). Two jobs running side by side
for three minutes each spend six runner-minutes. Scheduled sweeps are events of their own. A run of
`breez-lnurl-image.yml` whose job `build` has started, failures included, is the one exception to the budget; a run that
ends in `check` or `key` counts. The method is the one of
DFXswiss/app `docs/ci-runner-budget.md`; `test/ci-runner-budget.spec.ts` checks it.

## How to count

1. Identify the event by branch, SHA and time, and trace its chain by event, time, ref and pull request head and base:
   the push runs; the `synchronize` (or `opened`) runs of the release pull request whose head the push moved; and the
   `workflow_run` follow-ups on the default branch that those completions start (`release-pr-status.yml`). A SHA alone also lists unrelated comments and other branches. Count a run once.
2. For each automatic run take its first attempt and every page of its jobs
   (`GET /actions/runs/<id>/attempts/1/jobs?per_page=100`). Count each job ID once. A job counts only when a runner was
   assigned (`runner_id` > 0) and it was not skipped; failures and work up to a cancellation count.
3. Sum each such job's `completed_at - started_at` in seconds, including overlaps, and compare with 600 before rounding.
   A job that has not completed makes the total partial, and a partial total is no evidence. Queue time, skipped jobs,
   runs held for approval (`action_required`) and cancellations without a runner add nothing. Report runs a person
   started (`triggering_actor`) and retries (attempt 2 and later) separately.

The times in [ci-workflows.md](ci-workflows.md) run from the start of a run to its end, with the wait for a runner and
with parallel jobs counted once; neither they nor their totals are budget evidence.

## Measured events (2026-12-19)

| Event                                        | Runs (first attempts, runner-seconds)                                                                                                                                      | Runner time | Verdict                |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------: | ---------------------- |
| Push `develop` 229ada7 (merge of #219)       | Wallet API CI 50487987992 (292), wallet-api DEV 50487987919 (54), Auto Release PR 50487988015 (11)                                                                         |       357 s | blocked (runs pending) |
| ↳ release PR #229 opened (develop → staging) | Release PR author 50488673323, Release source branch 50488673350, release gate 50488673336: held for approval (`action_required`), no job yet                              |     pending |                        |
| Push `staging` 7dbbb2e (merge of #207)       | Wallet API CI 50478128552 (240), wallet-api STG 50478128534 (34), Auto Release PR 50478128549 (10)                                                                         |       284 s |                        |
| ↳ `synchronize` of #200 (staging → main)     | Wallet API CI 50478132722 (219), Release PR author 50478132746 (3), Release source branch 50478132768 (4), release gate 50478132791 (21, its verdict job cancelled itself) |       247 s |                        |
| ↳ default-branch follow-ups                  | release gate `judge` 50478425782 (14), 50479484937 (15), 50479790067 (11); Release pull request status 50478425751 (13)                                                    |        53 s |                        |
| **Staging 7dbbb2e total**                    |                                                                                                                                                                            |   **584 s** | **pass, 16 s left**    |
| Schedule: Release pull request status        | 50450345324: Post release pull request statuses                                                                                                                            |        12 s | pass                   |
| Schedule: release gate                       | 50450063031: Judge pull requests into main (the verdict job skipped)                                                                                                       |        52 s | pass                   |

`main` has had no push since #219 (2026-12-19); no event of `main` is measured here. The release gate lost its job
`judge` and its schedule on 2026-12-26: the 40 s of its follow-ups and its sweep above no longer arise, so the 365 s of
staging 7dbbb2e without its second light run (below) are 325 s today. Since 2026-12-30 its verdict job ends normally
while the gate is pending and no longer cancels itself as in the run above.

A verdict is `pass` only when every run of the chain has completed and the total keeps 600 s, `fail` when the counted
jobs already exceed it, and `blocked` while a run is pending or data is missing. All jobs of a run
of `breez-lnurl-image.yml` whose job `build` has started stay out of the total. The held runs of #229 add runner time
only once a maintainer approves them; what such runs took before (about 54 s) is an observed estimate, no bound and no
pass.

Sources: develop 229ada7 and the sweeps through the jobs API (`runner_id`, `started_at`, `completed_at`); staging 7dbbb2e
through the runs' usage pages (job IDs from the run pages, whole seconds), because the unauthenticated API quota was
spent. The follow-ups of staging 7dbbb2e are attributed by their trigger, each the completion of a listed run; Release
pull request status 50479416800 (8 s) in the same window follows an earlier separate release update and is not counted,
50478817654 and 50478876116 were cancelled without a runner, and 50479416816 skipped its job.

## Rollout gap of `staging`

Staging 7dbbb2e does not contain #219 yet. A `pull_request` run reads the workflow file of the pull request's merge
commit, so the `synchronize` of #200 still ran the light checks a second time (Wallet API CI 50478132722, 219 s). That
run brought the event to 584 s, 16 s below the budget. Once release pull request #229 brings develop into `staging`, the
next push to `staging` and the `synchronize` of the release pull request into `main` start no light `pull_request`
run; the recorded chain without that run adds up to 365 s (a calculation from these runs, not a new measurement). Until
then a slower Test job on `staging` can break the budget; release pull request #229, the normal release flow, closes the
gap.

## The Hub's dispatch after Review 1

Since the repository's gate workflow was retired, the Hub of agent.dfx.swiss dispatches `wallet-api-ci.yml` once it
has stored the Review 1 record of a pull request's head into `develop` without a merge blocker (CONTRIBUTING.md, "CI
start rule"); draft or not, the label `ci` is no condition. Look for a `workflow_dispatch` run on that head created at
or after that record; the `triggering_actor` of its first attempt tells the Hub's dispatch from a person's
(manual). An eligible head without such a run is a **blocker** of its light checks, never evidence that the budget is
met: a missing run adds no runner time. On 2026-12-19 #222 (head 7e045dc) had no light run since its clean Review 1 of
2026-12-18 19:39 UTC (then a comment, before the Review 1 record).

## Push run instead of the release pull request's run

A release pull request's light checks are the push run of its head commit (the tip of `develop` or `staging`). The
pull request run checked GitHub's merge commit of head and base instead. `scripts/release-ancestry.sh` refuses a base
commit outside the head (into `main`), so both trees are the same; after a repair commit on `staging` they can differ,
and then the push run of `staging` checks the merged tree right after the merge, before the next release pull request
into `main` can pass. The release gate of `main` takes only `push` or `workflow_dispatch` runs of `wallet-api-ci.yml` at
exactly the head SHA (`scripts/release-gate-main.sh`), so the light evidence of a release is of the same head.
