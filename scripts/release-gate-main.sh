#!/usr/bin/env bash
# The release gate of main (stage 3 of the test and review protocol, CONTRIBUTING.md "Test and review protocol"):
# judges the head of every open pull request into main and posts on it one commit status per item and the overall
# status "release gate". No context and no name of the gate carries the protocol's name.
#
# Items (context "release gate / <item>", target URL the run that decides it, or this run):
# 1. "light checks": the newest `push` or `workflow_dispatch` run of wallet-api-ci.yml of this repository at the head
#    decides, whatever its state (no run is left out): none -> pending "not started - start by hand: gh workflow run
#    wallet-api-ci.yml --ref staging"; queued, in progress or waiting (also a re-run) -> pending "running (attempt N)";
#    completed with `success` and the jobs Format, Lint, Build and Test each `success` -> success; any other conclusion
#    (failure, cancelled, timed_out, skipped, ...) -> failure "failed: <conclusion>; start a new run by hand", and a job
#    that is missing or not `success` -> failure as well. The API lists only a run's latest attempt, so neither a
#    re-run nor a cancel may hide a failure and let an older success count; the jobs of a run run independently, so a
#    run cancelled after one job failed is a failure too. A new run started by hand lifts it. A pull_request run at the
#    same head SHA runs the workflow file of its merge commit (the base's) and never counts, also when it is newer;
# 2. "heavy test runs": scripts/heavy-runs/check.js judges docs/test-results.csv at the head: a run that is red, never run
#    or too old, unless its row is ignored, or a wrong time there -> failure, else success; its report is in the log of
#    this run. No run of a suite is asked for;
# 3. "Full-stack E2E": the hand-started (`workflow_dispatch`) runs of .github/workflows/full-stack-e2e.yml in
#    DFXswiss/app on a branch of that repository (develop, staging or main; its commit must be on that branch, compare
#    API status identical or ahead, since a run started on a tag reports the tag name), created after the head commit
#    was made, newest first. A run is of this release when its job "Resolve heads" logged
#    "Branch staging: app <sha>, API <sha>, wallet-api <head>, front-api <sha>" and the step's inputs in that log are
#    BRANCH staging, no override of app, API (BACKEND) and front-api (so each ran the head of its staging), and
#    WALLET_API empty or exactly this head. The newest run of this release decides: success when it, its job
#    "Resolve heads" and its summary job, named exactly "Full-stack E2E (branch staging, app <sha>, api <sha>,
#    wallet-api <head>, front-api <sha>)" with the commits of that log line, succeeded; pending while it runs; failure
#    otherwise (also when that summary job is missing or has another name). A run that still runs and has not logged its
#    stack yet keeps the item pending (it may be this release's); a completed run whose jobs or log cannot be read, or
#    of another stack, does not count. None -> pending "not started: gh workflow run full-stack-e2e.yml -R <app repo>
#    -f branch=staging -f wallet_api=<head>" (the app's input branch defaults to develop);
# 4. "release review" and 5. "Cloudflare security review": the release records (below). The kind passes -> success; a
#    fail or a blocked entry -> failure with its fixed reason; no record -> pending;
# 6. "response times": scripts/response-times/check.js judges docs/response-times.csv and the routes of src/ at the head:
#    red -> failure, else success; its report is in the log of this run.
#    The text of 2 and 6 names how many rows are ignored and the first time at which one no longer is: from then on the
#    next judgement counts that row again.
#
# The overall status "release gate" is success only when every item is success, failure when any item is failure, and
# pending otherwise. Every read that fails makes its item a failure, never a success.
#
# A record is one line in a comment on the pull request:
#   <!-- A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"<40-hex sha>","result":"pass"} -->
# kind is release-review or cloudflare-security-review, result pass or fail. A record counts only when its comment is
# by a GitHub user (`user.type` User, no bot) whose login is in RELEASE_RECORDERS and whose permission on this
# repository is admin, maintain or write. RELEASE_RECORDERS comes from the Actions repository variable
# A38_RELEASE_RECORDERS, which only an admin can change (no file of any branch counts): a JSON array of logins or a
# comma-separated list; unset, empty or malformed (one entry that is no login is enough) lets no record count.
# A record's kind must be one of the two kinds, its result pass or fail and its head 40 lower-case hex digits, each a
# string (an array or any other type is no value); any other value makes the comment malformed. Only comments of listed
# recorders leave jq, with known words, numbers and logins only, so no text of a comment reaches the shell, the log or
# a status.
# Per kind, each listed recorder's newest entry counts (by comment id, which rises with time). An entry is a clean
# record of that head (`pass` or `fail`, in a comment never edited and not posted through an app), or a tainted comment
# of that recorder, which is "blocked" for both kinds whatever it says now: edited (`updated_at` differs from
# `created_at`), posted through a GitHub App (`performed_via_github_app` set), or holding a record marker that is not
# an exact record ("malformed"). The API shows only the new text of an edited comment, so an edited `fail` must not
# vanish. The kind passes only when no recorder's newest entry is a `fail` or blocked and at least one is a `pass`.
# A recorder lifts their own fail or block with a newer clean record ("edited record - post a new record comment",
# "malformed record - post a new record comment"); another recorder's `pass` never overrides them. The records of a
# tainted comment never count, a stranger's entries count for nothing (a stranger cannot block a release), and a record
# for another head never counts. A permission lookup that fails otherwise than with exactly HTTP 404 decides nothing:
# that kind fails, and no older record counts in its place.
#
# In the verdict run (EVENT_NAME pull_request, the release pull request staging -> main with PR_HEAD_SHA, PR_HEAD_REF,
# PR_BASE_REF and PR_HEAD_REPO) the script posts no status (its own concurrency group could finish after a shared run)
# and ends the run by the overall state of that head: success -> exit 0; failure -> exit 1; pending -> it cancels its
# own run (RUN_ID, POST actions/runs/<RUN_ID>/cancel) and waits, so the required check shows "cancelled", never
# success; if the cancel fails or does not take effect, exit 1. Every other run posts the statuses and exits 0.
#
# The pull requests come from the API (every open pull request into main), never from an event's
# workflow_run.pull_requests, which is empty for a run of a branch.
#
# The gate starts nothing: no workflow, no heavy suite, no re-run; its only write besides statuses is the cancel of its
# own verdict run. It reads GitHub through the API only and runs no code of a pull request: the files of the head are
# data for the checks of the default branch, and the TypeScript parser one of them needs is the archive package-lock.json
# of the default branch names, taken only with the sha512 it states.
#
# Environment: REPO (owner/name), GH_TOKEN (for gh), RUN_URL (the target URL of the statuses), RUN_ID (this run),
# RELEASE_RECORDERS, APP_REPO (default DFXswiss/app), CANCEL_WAIT (seconds the verdict run waits for its cancel,
# default 300, at most 300), LIST_CHECK_SECONDS (the limit of the check of one list, default 30). Tested by
# test/release-gate-main.spec.ts with a stand-in gh.

set -euo pipefail

CONTEXT='release gate'
APP_REPO="${APP_REPO:-DFXswiss/app}"
LIGHT_WORKFLOW='wallet-api-ci.yml'
LIGHT_JOBS=('Format' 'Lint' 'Build' 'Test')
LIGHT_ITEM='light checks'
RUNS_ITEM='heavy test runs'
E2E_WORKFLOW='full-stack-e2e.yml'
E2E_PATH=".github/workflows/${E2E_WORKFLOW}"
E2E_ITEM='Full-stack E2E'
KINDS=('release-review' 'cloudflare-security-review')
KIND_ITEMS=('release review' 'Cloudflare security review')
TIMES_ITEM='response times'
ITEMS=("${LIGHT_ITEM}" "${RUNS_ITEM}" "${E2E_ITEM}" "${KIND_ITEMS[@]}" "${TIMES_ITEM}")
MARKER='<!-- A38-RELEASE-RECORD:v1 '
sep=$'\x1f'

declare -A permission_of item_state item_desc item_url
recorders=""
recorders_problem=""

# item <name> <state> <description> [<url>]: the judgement of one item for the pull request being judged.
item() {
  item_state[$1]="$2"
  item_desc[$1]="$3"
  item_url[$1]="${4:-${RUN_URL:-}}"
}

# load_recorders: the lower-cased logins of RELEASE_RECORDERS (the repository variable A38_RELEASE_RECORDERS), one per
# line, in `recorders`; when there are none, why, in `recorders_problem`. A JSON array of strings, or logins separated
# by commas (spaces around them allowed); a single entry that is no GitHub login makes the whole list invalid.
load_recorders() {
  local raw="${RELEASE_RECORDERS:-}" entry list=""
  recorders=""
  recorders_problem="the repository variable A38_RELEASE_RECORDERS lists no valid recorder, so no record counts"
  if [[ "${raw}" =~ ^[[:space:]]*\[ ]]; then
    list=$(jq -er 'if type == "array" and length > 0 and all(type == "string") then .[] else error("invalid") end' \
      <<< "${raw}" 2> /dev/null) || return 0
  else
    # an empty entry anywhere (also a leading or trailing comma) is malformed; the split below would drop a last one
    if [[ "${raw}" =~ (^|,)[[:space:]]*(,|$) ]]; then
      return 0
    fi
    list=$(tr ',' '\n' <<< "${raw}")
  fi
  while IFS= read -r entry; do
    entry="${entry#"${entry%%[![:space:]]*}"}"
    entry="${entry%"${entry##*[![:space:]]}"}"
    if ! [[ "${entry}" =~ ^[A-Za-z0-9-]{1,39}$ ]]; then
      recorders=""
      return 0
    fi
    recorders+="${entry,,}"$'\n'
  done <<< "${list}"
}

# recorder <login>: whether the login is listed (logins compare without letter case, as on GitHub).
recorder() {
  [ -n "${recorders}" ] && grep -Fxq -- "${1,,}" <<< "${recorders}"
}

# workflow_items <file> <sha> <events> <item> <job names...>: the item of one workflow, which needs every job. Only runs
# of one of the events (space-separated) whose head repository is this repository count: a pull_request run at the same
# head SHA runs the workflow file of its merge commit (the base's), and a run of a fork is no run of this repository, so
# neither ever counts, also not when it is newer.
workflow_items() {
  local file="$1" sha="$2" events="$3" whole="$4"
  shift 4
  local pages newest id status conclusion attempt url jobs name job_state
  if ! pages=$(gh api --paginate "repos/${REPO}/actions/workflows/${file}/runs?head_sha=${sha}&per_page=100"); then
    item "${whole}" failure "the runs of ${file} could not be read"
    return 0
  fi
  # The newest counted run decides, whatever its state; no run is dropped. The jobs of a run run independently, so a run
  # cancelled after one job failed (also a first attempt) must not let an older success count; a run cancelled by the
  # concurrency group always has a newer run that decides. The list shows only the latest attempt of a run, so a re-run
  # hides the earlier conclusion: a run that is queued or in progress (a new one, or a re-run of a failed one) keeps
  # the item pending until it completes, and a run that ended cancelled or skipped fails it; a fresh run started by
  # hand lifts it.
  if ! newest=$(jq -rs --arg sep "${sep}" --arg events "${events}" --arg repo "${REPO}" '[.[].workflow_runs[]?
      | select(((.event // "") as $e | $events | split(" ") | index($e)) != null)
      | select(.head_repository.full_name == $repo)]
      | sort_by(.created_at, .id) | last
      | if . == null then "" else [(.id | tostring), (.status // "" | tostring), (.conclusion // "" | tostring),
          (.run_attempt // 1 | tostring)] | join($sep) end' \
    <<< "${pages}"); then
    item "${whole}" failure "the runs of ${file} could not be parsed"
    return 0
  fi
  if [ -z "${newest}" ]; then
    item "${whole}" pending "not started - start by hand: gh workflow run ${file} --ref staging"
    return 0
  fi
  IFS="${sep}" read -r id status conclusion attempt <<< "${newest}"
  # GitHub's words only; anything else is named as unknown
  [[ "${id}" =~ ^[0-9]+$ ]] || id="?"
  [[ "${status}" =~ ^[a-z_]{1,20}$ ]] || status="unknown"
  [[ "${conclusion}" =~ ^[a-z_]{0,20}$ ]] || conclusion="unknown"
  [[ "${attempt}" =~ ^[0-9]{1,6}$ ]] || attempt="?"
  url="${RUN_URL:-}"
  if [ "${id}" != "?" ]; then url="https://github.com/${REPO}/actions/runs/${id}"; fi
  if [ "${status}" != "completed" ]; then
    item "${whole}" pending "running (attempt ${attempt})" "${url}"
    return 0
  fi
  if [ "${conclusion}" != "success" ]; then
    item "${whole}" failure "failed: ${conclusion:-none}; start a new run by hand" "${url}"
    return 0
  fi
  if ! jobs=$(gh api --paginate "repos/${REPO}/actions/runs/${id}/jobs?filter=latest&per_page=100"); then
    item "${whole}" failure "the jobs of run ${id} could not be read" "${url}"
    return 0
  fi
  item "${whole}" success "run ${id} succeeded (attempt ${attempt})" "${url}"
  for name in "$@"; do
    # missing, success, or the first conclusion that is not success (GitHub's words only)
    job_state=$(jq -rs --arg name "${name}" '[.[].jobs[]? | select(.name == $name)]
      | if length == 0 then "missing" elif all(.conclusion == "success") then "success"
        else (map(select(.conclusion != "success")) | first | .conclusion // "none" | tostring) end' \
      <<< "${jobs}" 2> /dev/null) || job_state="unreadable"
    [[ "${job_state}" =~ ^[a-z_]{1,20}$ ]] || job_state="unknown"
    if [ "${job_state}" != "success" ]; then
      item "${whole}" failure "failed: job ${name} ${job_state}; start a new run by hand" "${url}"
    fi
  done
}

# writer <login>: 0 when the login has admin, maintain or write on this repository, 1 when it has less or is no
# collaborator (GitHub answers exactly HTTP 404), 2 when the lookup failed otherwise (cached). Only gh's exact
# "(HTTP 404)" counts as not found, never a 404 somewhere in an error body.
writer() {
  local login="$1" answer errors
  if [ -z "${permission_of[${login}]+set}" ]; then
    errors=$(mktemp)
    if answer=$(gh api "repos/${REPO}/collaborators/${login}/permission" 2> "${errors}" < /dev/null) &&
      answer=$(jq -er '.permission | select(type == "string")' <<< "${answer}" 2> /dev/null); then
      permission_of[${login}]="${answer}"
    elif grep -Fq '(HTTP 404)' "${errors}"; then
      permission_of[${login}]=""
    else
      permission_of[${login}]="lookup failed"
    fi
    rm -f "${errors}"
  fi
  case "${permission_of[${login}]}" in
    admin | maintain | write) return 0 ;;
    "lookup failed") return 2 ;;
    *) return 1 ;;
  esac
}

# release_inputs <log> <sha>: the inputs of the release stack in the log of "Resolve heads".
release_inputs() {
  local log="$1" sha="$2" inputs
  # GitHub writes a step's env into the job log ("  BRANCH: staging", one per line after the timestamp); the inputs of
  # "Resolve the four commits" are BRANCH, APP, WALLET_API, FRONT_API and BACKEND. Each must appear exactly once.
  inputs=$(sed -E 's/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+Z //' <<< "${log}" |
    grep -E '^[[:space:]]+(BRANCH|APP|WALLET_API|FRONT_API|BACKEND):' |
    sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' | sort) || return 1
  # no override but wallet_api, which is empty (the head of staging) or exactly this head
  [ "${inputs}" = "$(printf '%s\n' 'APP:' 'BACKEND:' 'BRANCH: staging' 'FRONT_API:' 'WALLET_API:' | sort)" ] ||
    [ "${inputs}" = "$(printf '%s\n' 'APP:' 'BACKEND:' 'BRANCH: staging' 'FRONT_API:' "WALLET_API: ${sha}" | sort)" ]
}

# e2e_item <sha>: the full-stack E2E item. The candidates are the hand-started runs of the app's workflow from a
# long-lived branch of the app repository, created after the head commit was made, newest first; the newest that
# logged this release stack decides.
e2e_item() {
  local sha="$1" made runs run run_sha run_branch rstatus rconclusion rattempt on_branch jobs job jstatus jconclusion log url
  local stack summary sconclusion
  if ! made=$(gh api "repos/${REPO}/commits/${sha}" | jq -er '.commit.committer.date | select(test("^[0-9T:Z-]+$"))'); then
    item "${E2E_ITEM}" failure "the date of the head commit could not be read"
    return 0
  fi
  if ! runs=$(gh api "repos/${APP_REPO}/actions/workflows/${E2E_WORKFLOW}/runs?event=workflow_dispatch&created=%3E%3D${made}&per_page=30" |
    jq -r --arg repo "${APP_REPO}" --arg path "${E2E_PATH}" --arg made "${made}" --arg sep "${sep}" '[.workflow_runs[]?
      | select(.event == "workflow_dispatch")
      | select(((.path // "") | split("@")[0]) == $path)
      | select(.repository.full_name == $repo and .head_repository.full_name == $repo)
      | select(.head_branch == "develop" or .head_branch == "staging" or .head_branch == "main")
      | select((.created_at | fromdateiso8601) >= ($made | fromdateiso8601))]
      | sort_by(.created_at, .id) | reverse | .[]
      | [(.id | tostring), (.head_sha // ""), .head_branch, (.status // "" | tostring), (.conclusion // "" | tostring),
         (.run_attempt // 1 | tostring)] | join($sep)'); then
    item "${E2E_ITEM}" failure "the runs of ${APP_REPO} could not be read"
    return 0
  fi
  while IFS="${sep}" read -r run run_sha run_branch rstatus rconclusion rattempt; do
    [[ "${run}" =~ ^[0-9]+$ ]] || continue
    [[ "${run_sha}" =~ ^[0-9a-f]{40}$ ]] || continue
    [[ "${rstatus}" =~ ^[a-z_]{1,20}$ ]] || rstatus="unknown"
    [[ "${rconclusion}" =~ ^[a-z_]{0,20}$ ]] || rconclusion="unknown"
    [[ "${rattempt}" =~ ^[0-9]{1,6}$ ]] || rattempt="?"
    url="https://github.com/${APP_REPO}/actions/runs/${run}"
    # The run's commit must be on the branch it names: a run started on a tag (--ref refs/tags/staging) reports the
    # tag's name as head_branch, and a tag can point at a commit whose full-stack-e2e.yml is trivial. The compare API
    # proves it: base the run's commit, head the branch, status identical or ahead. Any error or other status: no.
    on_branch=$(gh api "repos/${APP_REPO}/compare/${run_sha}...refs/heads/${run_branch}" < /dev/null 2> /dev/null |
      jq -r '.status // ""' 2> /dev/null) || continue
    case "${on_branch}" in identical | ahead) ;; *) continue ;; esac
    # the jobs of the run (latest attempt); the job "Resolve heads": id, status and conclusion
    jobs=$(gh api --paginate "repos/${APP_REPO}/actions/runs/${run}/jobs?filter=latest&per_page=100" < /dev/null |
      jq -cs '[.[].jobs[]? | {name: (.name // "" | tostring), id, status, conclusion}]') || jobs="[]"
    job=$(jq -r --arg sep "${sep}" '[.[] | select(.name == "Resolve heads")] | first
        | if . == null then "" else [(.id | tostring), (.status // "" | tostring), (.conclusion // "" | tostring)]
          | join($sep) end' <<< "${jobs}") || job=""
    IFS="${sep}" read -r job jstatus jconclusion <<< "${job}"
    log=""
    # its log once it completed (a job has a conclusion only then)
    if [[ "${job:-}" =~ ^[0-9]+$ ]] && { [ "${jstatus:-}" = "completed" ] || [ -n "${jconclusion:-}" ]; }; then
      log=$(gh api "repos/${APP_REPO}/actions/jobs/${job}/logs" < /dev/null | tr -d '\r') || log=""
    fi
    # the release stack: branch staging, wallet-api at exactly this head, the other three at the head of their staging
    stack=""
    if [ -n "${log}" ]; then
      stack=$(grep -Eo "Branch staging: app [0-9a-f]{40}, API [0-9a-f]{40}, wallet-api ${sha}, front-api [0-9a-f]{40}\$" <<< "${log}" |
        tail -n 1) || stack=""
    fi
    if [ -n "${stack}" ] && release_inputs "${log}" "${sha}"; then
      # The app's summary job carries the branch and every commit that ran in its name:
      # "Full-stack E2E (branch staging, app <sha>, api <sha>, wallet-api <head>, front-api <sha>)", the commits of
      # the stack line above. Only that job, by exactly that name, proves the suite passed for this stack.
      # (the grep above holds the branch and the head; here only the three commits are read)
      if ! [[ "${stack}" =~ ^Branch\ [a-z]+:\ app\ ([0-9a-f]{40}),\ API\ ([0-9a-f]{40}),\ wallet-api\ [0-9a-f]{40},\ front-api\ ([0-9a-f]{40})$ ]]; then
        continue
      fi
      summary=$(printf '%s (branch staging, app %s, api %s, wallet-api %s, front-api %s)' \
        "${E2E_ITEM}" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${sha}" "${BASH_REMATCH[3]}")
      sconclusion=$(jq -r --arg name "${summary}" '[.[] | select(.name == $name)] | first
          | if . == null then "missing" else (.conclusion // "none" | tostring) end' <<< "${jobs}") || sconclusion="unreadable"
      [[ "${sconclusion}" =~ ^[a-z_]{1,20}$ ]] || sconclusion="unknown"
      if [ "${rstatus}" != "completed" ]; then
        item "${E2E_ITEM}" pending "running (attempt ${rattempt})" "${url}"
      elif [ "${rconclusion}" = "success" ] && [ "${jconclusion:-}" = "success" ] && [ "${sconclusion}" = "success" ]; then
        item "${E2E_ITEM}" success "run ${run} of ${APP_REPO} ran wallet-api at ${sha:0:12}" "${url}"
      elif [ "${jconclusion:-}" = "success" ] && [ "${rconclusion}" = "success" ]; then
        # (the order of this test keeps the mutation texts of the success test above unique)
        item "${E2E_ITEM}" failure "its summary job for this stack is ${sconclusion}; start a new run by hand" "${url}"
      else
        item "${E2E_ITEM}" failure "failed: ${rconclusion:-none}; start a new run by hand" "${url}"
      fi
      return 0
    fi
    # a run that still runs and has not logged its stack yet may be this release's: wait for it
    if [ "${rstatus}" != "completed" ]; then
      item "${E2E_ITEM}" pending "running (attempt ${rattempt}); its stack is not known yet" "${url}"
      return 0
    fi
  done <<< "${runs}"
  # The app's input `branch` defaults to develop, and a run counts only with branch staging, no override of app, API and
  # front-api, and wallet-api empty or exactly this head: the hint names branch staging and pins wallet-api to the head.
  # It fits the 140 characters of a description, so the SHA is never cut.
  item "${E2E_ITEM}" pending "not started: gh workflow run ${E2E_WORKFLOW} -R ${APP_REPO} -f branch=staging -f wallet_api=${sha}"
}

# records <number> <sha>: the two record items.
records() {
  local number="$1" sha="$2" pages lines blocked_entries kind kind_item index id login rtype rkind result rc lookup_failed
  if [ -z "${recorders}" ]; then
    for kind_item in "${KIND_ITEMS[@]}"; do item "${kind_item}" failure "${recorders_problem}"; done
    return 0
  fi
  if ! pages=$(gh api --paginate "repos/${REPO}/issues/${number}/comments?per_page=100"); then
    for kind_item in "${KIND_ITEMS[@]}"; do item "${kind_item}" failure "the comments of #${number} could not be read"; done
    return 0
  fi
  # Every marker occurrence must be an exact record: the text after each marker (up to the next marker) starts with one
  # JSON object on the same line, then " -->", and that object has the strings kind, head and result. A comment with
  # one occurrence that is not ("malformed", also next to valid records) counts no record at all. The tag
  # A38-RELEASE-RECORD:v1 outside the exact marker form (without "<!-- " or the space after it) is malformed as well.
  # shellcheck disable=SC2016 # a jq program: its $marker is jq's, not the shell's
  # A record is an exact JSON object: kind one of the two kinds, result pass or fail, head 40 lower-case hex digits, each
  # a string compared with ==; any other value makes the comment malformed. (jq's index with an array argument matches
  # subsequences, so ["release-review"] | index(["release-review"]) would pass an array as a kind.) Only comments of
  # listed recorders (whose logins are GitHub logins) leave jq, and every field that leaves it is a known word, a number
  # or such a login, so no text of a comment reaches the shell, the log or a status.
  local defs='def segments: (.body // "") | split($marker) | .[1:][];
    def record: (capture("^(?<j>\\{[^\\n]*?\\}) -->") | .j | try fromjson catch null)
      | select(type == "object")
      | select((.kind | type) == "string" and (.kind == "release-review" or .kind == "cloudflare-security-review"))
      | select((.result | type) == "string" and (.result == "pass" or .result == "fail"))
      | select((.head | type) == "string" and (.head | test("^[0-9a-f]{40}$")));
    def exact: [record] | length == 1;
    def recs: [segments | record];
    def tags: (.body // "") | [indices($marker | ltrimstr("<!-- ") | rtrimstr(" "))[]] | length;
    def malformed: any(segments; exact | not) or (tags != ([segments] | length));
    def listed: ((.user.login // "") | if type == "string" then ascii_downcase else "" end) as $l
      | $l != "" and (($recorders | split("\n") | map(select(length > 0)) | index($l)) != null);
    def utype: if .user.type == "User" then "User" else "other" end;'
  # The tainted comments of listed recorders, whatever they say: edited (updated_at differs from created_at), posted
  # through a GitHub App, or holding a record marker that is not an exact record. The API shows only the new text of an
  # edited comment, so editing a newer `fail` out (marker removed or broken) must not let an older `pass` count. One
  # entry per such comment: id, login, user type, no kind, no result, and the marker blocked:<why> in a column of its
  # own that no record can set.
  if ! blocked_entries=$(jq -rs --arg sep "${sep}" --arg marker "${MARKER}" --arg recorders "${recorders}" "${defs}"' .[][]?
      | select(listed)
      | select((.created_at == null) or (.updated_at != .created_at) or (.performed_via_github_app != null) or malformed)
      | [(.id | tostring), (.user.login | ascii_downcase), utype, "", "",
         (if (.created_at == null) or (.updated_at != .created_at) or (.performed_via_github_app != null)
          then "blocked:edited" else "blocked:malformed" end)] | join($sep)' <<< "${pages}"); then
    for kind_item in "${KIND_ITEMS[@]}"; do item "${kind_item}" failure "the comments of #${number} could not be parsed"; done
    return 0
  fi
  # The records of this head in the clean comments of listed recorders (never edited, not posted through an app, every
  # marker an exact record): id, login, user type, kind, result, "record". A tainted comment's records never count.
  if ! lines=$(jq -rs --arg head "${sha}" --arg sep "${sep}" --arg marker "${MARKER}" --arg recorders "${recorders}" "${defs}"' .[][]?
      | select(listed)
      | select(.created_at != null and .updated_at == .created_at and .performed_via_github_app == null)
      | select(malformed | not)
      | . as $c | recs[] | select(.head == $head)
      | [($c.id | tostring), ($c.user.login | ascii_downcase), ($c | utype), .kind, .result, "record"] | join($sep)' \
    <<< "${pages}"); then
    for kind_item in "${KIND_ITEMS[@]}"; do item "${kind_item}" failure "the comments of #${number} could not be parsed"; done
    return 0
  fi
  # The entries, newest first by comment id.
  local entries
  entries=$(printf '%s\n%s' "${lines}" "${blocked_entries}" | grep -v '^$' | sort -t "${sep}" -k1,1nr || true)
  # Per kind: each listed recorder's newest entry counts, a clean record (pass or fail) or a tainted comment of that
  # recorder (blocked, for both kinds). The kind passes only when no recorder's newest entry is a fail or blocked and at
  # least one is a pass. A recorder lifts their own block or fail with a newer clean record; another recorder's pass
  # never overrides them. A stranger's entries never count, so a stranger cannot block a release.
  for index in "${!KINDS[@]}"; do
    kind="${KINDS[${index}]}"
    kind_item="${KIND_ITEMS[${index}]}"
    local -A newest_of=()
    local key rresult rid entry fail_note="" blocked_note="" any_pass=""
    lookup_failed=""
    while IFS="${sep}" read -r id login rtype rkind result entry; do
      [[ "${id:-}" =~ ^[0-9]+$ ]] || continue
      # a record counts for its own kind, a blocked entry for both; nothing else is an entry
      case "${entry}" in
        record) [ "${rkind}" = "${kind}" ] || continue ;;
        blocked:edited | blocked:malformed) ;;
        *) continue ;;
      esac
      recorder "${login}" || continue
      # only each recorder's newest entry (the entries come newest first)
      [ -z "${newest_of[${login,,}]+set}" ] || continue
      if [ "${entry}" != "record" ]; then
        newest_of[${login,,}]="${entry}${sep}${id}"
        continue
      fi
      case "${result}" in pass | fail) ;; *) continue ;; esac
      [ "${rtype}" = "User" ] || continue
      rc=0
      writer "${login}" || rc=$?
      # a failed lookup decides nothing and lets no older record count
      if [ "${rc}" -eq 2 ]; then
        lookup_failed="${login}"
        break
      fi
      [ "${rc}" -eq 0 ] || continue
      newest_of[${login,,}]="${result}${sep}${id}"
    done <<< "${entries}"
    if [ -n "${lookup_failed}" ]; then
      item "${kind_item}" failure "${kind}: the permission lookup of ${lookup_failed} failed (not an HTTP 404), so no record counts"
      continue
    fi
    for key in "${!newest_of[@]}"; do
      IFS="${sep}" read -r rresult rid <<< "${newest_of[${key}]}"
      case "${rresult}" in
        pass) any_pass="${rid}" ;;
        blocked:malformed) blocked_note="${kind}: malformed record - post a new record comment (comment ${rid} of ${key} holds a record marker that does not parse)" ;;
        blocked:*) blocked_note="${kind}: edited record - post a new record comment (comment ${rid} of ${key} was edited or posted through an app)" ;;
        *) fail_note="the newest ${kind} record of ${key} (comment ${rid}) is a fail" ;;
      esac
    done
    if [ -n "${fail_note}" ]; then
      item "${kind_item}" failure "${fail_note}"
      continue
    fi
    if [ -n "${blocked_note}" ]; then
      item "${kind_item}" failure "${blocked_note}"
      continue
    fi
    if [ -n "${any_pass}" ]; then
      item "${kind_item}" success "a ${kind} record of a listed recorder with write access passes (comment ${any_pass})"
      continue
    fi
    item "${kind_item}" pending "no ${kind} record of a listed recorder with write access for this head"
  done
}

# typescript_parser <directory>: node_modules/typescript of the checkout; a missing one is unpacked from the archive of
# package-lock.json (no install, no script of a package), checked against its sha512 first.
typescript_parser() {
  local dir="$1" entry='.packages["node_modules/typescript"]' url integrity
  [ ! -d node_modules/typescript ] || return 0
  url=$(jq -er "${entry}.resolved | select(startswith(\"https://registry.npmjs.org/\"))" package-lock.json) || return 1
  integrity=$(jq -er "${entry}.integrity | select(startswith(\"sha512-\"))" package-lock.json) || return 1
  curl -fsS --max-time 60 -o "${dir}/typescript.tgz" "${url}" || return 1
  [ "sha512-$(openssl dgst -sha512 -binary "${dir}/typescript.tgz" | base64 -w 0)" = "${integrity}" ] || return 1
  mkdir -p "${dir}/typescript" node_modules || return 1
  tar -xzf "${dir}/typescript.tgz" -C "${dir}/typescript" --strip-components=1 || return 1
  mv "${dir}/typescript" node_modules/typescript
}

# list_item <item> <what its rows are> <check.js> <directory of the head>: the item of one list. The report goes to the
# log with every line prefixed, since it may name text of the head's files; the message (its first line) holds only
# fixed words, counts and a time.
list_item() {
  local report message code=0
  # with a limit: the check runs a pattern of the head's files, and the other pull requests still have to be judged
  report=$(timeout "${LIST_CHECK_SECONDS:-30}" node "$3" --root "$4" 2>&1) || code=$?
  tr '\r' '\n' <<< "${report}" | sed 's/^/| /' # the log starts a new line at \r as well
  message="${report%%$'\n'*}"
  # anything but the message of a finished check, also a crash of node, is no judgement
  if ! [[ "${message}" =~ ^[0-9]+\ of\ [0-9]+\ $2\ due ]] || [ "${code}" -gt 1 ]; then
    item "$1" failure "not judged: the list or the code it is compared with cannot be read"
  elif [ "${code}" -eq 1 ]; then
    item "$1" failure "${message}"
  else
    item "$1" success "${message}"
  fi
}

# lists <sha>: the items of docs/test-results.csv and docs/response-times.csv.
lists() {
  local sha="$1" dir name
  dir=$(mktemp -d)
  mkdir "${dir}/head"
  if ! gh api "repos/${REPO}/tarball/${sha}" > "${dir}/head.tgz" ||
    ! tar -xzf "${dir}/head.tgz" -C "${dir}/head" --strip-components=1 ||
    [ -n "$(find "${dir}/head/src" "${dir}/head/docs" "${dir}/head/test" -type l 2>&1)" ]; then
    for name in "${RUNS_ITEM}" "${TIMES_ITEM}"; do
      item "${name}" failure "the files of the head could not be read"
    done
  else
    list_item "${RUNS_ITEM}" 'heavy test runs' scripts/heavy-runs/check.js "${dir}/head"
    if typescript_parser "${dir}"; then
      list_item "${TIMES_ITEM}" 'endpoints' scripts/response-times/check.js "${dir}/head"
    else
      item "${TIMES_ITEM}" failure "the TypeScript parser of package-lock.json could not be loaded"
    fi
  fi
  rm -rf "${dir}"
}

# judge <number> <sha>: fills the items of one pull request.
judge() {
  item_state=()
  item_desc=()
  item_url=()
  # The defaults: an item no check reached is a failure (fail closed).
  local name
  for name in "${ITEMS[@]}"; do item "${name}" failure "not judged"; done
  # the light checks run on the push to staging (the head of the release pull request) and by dispatch
  workflow_items "${LIGHT_WORKFLOW}" "$2" "push workflow_dispatch" "${LIGHT_ITEM}" "${LIGHT_JOBS[@]}"
  e2e_item "$2"
  records "$1" "$2"
  lists "$2"
}

# rank <state>: failure 2, pending 1, success 0 (the worse state wins when pull requests share a head).
rank() {
  case "$1" in success) echo 0 ;; pending) echo 1 ;; *) echo 2 ;; esac
}

# post <sha> <context> <state> <text> <url>: posts the status unless the same state and description are already the
# newest status of the context. The description is exactly what is posted and compared: printable ASCII only (so a cut
# never splits a character and GitHub stores it as sent) and at most 140 characters, GitHub's limit. A sweep therefore
# never re-posts an unchanged status, which keeps a head far below GitHub's cap of 1000 statuses per SHA and context.
# An entry with a link of its own (a run that decides it) is also compared by its link, so "running (attempt N)" or
# "failed: ..." never keeps the link of a run that no longer decides; an entry that links this evaluation's run (the
# overall status, "not started", the records) is not, since that link changes with every run.
post() {
  local sha="$1" context="$2" state="$3" url="${5:-${RUN_URL:-}}" description current current_url own_link=no
  description=$(printf '%s' "$4" | LC_ALL=C tr -cd ' -~')
  description="${description:0:140}"
  if [ -n "${url}" ] && [ "${url}" != "${RUN_URL:-}" ]; then own_link=yes; fi
  # the combined status holds the newest status of each context: state, description and link
  current=$(gh api "repos/${REPO}/commits/${sha}/status?per_page=100" |
    jq -r --arg context "${context}" --arg sep "${sep}" \
      '[.statuses[]? | select(.context == $context)] | first // empty
        | [.state, (.description // ""), (.target_url // "")] | join($sep)') ||
    current=""
  current_url=""
  if [ -n "${current}" ]; then
    current_url="${current##*"${sep}"}"
    current="${current%"${sep}"*}"
  fi
  if [ "${current}" = "${state}${sep}${description}" ] && { [ "${own_link}" = "no" ] || [ "${current_url}" = "${url}" ]; }; then
    echo "${sha} ${context}: ${state} (unchanged)"
    return
  fi
  gh api -X POST "repos/${REPO}/statuses/${sha}" \
    -f state="${state}" -f context="${context}" -f description="${description}" -f target_url="${url}" > /dev/null
  echo "${sha} ${context}: ${state} (${description})"
}

load_recorders
prs=$(gh api --paginate "repos/${REPO}/pulls?state=open&base=main&per_page=100" |
  jq -rs --arg sep "${sep}" '.[][]? | [(.number | tostring), .head.sha] | join($sep)')
# per head SHA and context: the worst state of the pull requests at that head, its description and URL
declare -A state_of note_of url_of head_of
shas=()
while IFS="${sep}" read -r number sha; do
  [ -n "${number}" ] || continue
  if ! [[ "${sha}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::Pull request #${number} has no valid head SHA."
    exit 1
  fi
  # </dev/null: the loop reads the pull requests from stdin
  judge "${number}" "${sha}" < /dev/null
  head_of[${number}]="${sha}"
  # the overall state of this pull request: failure when any item fails, success when all pass, pending otherwise
  overall=success
  first_failure=""
  first_pending=""
  failures=0
  pendings=0
  echo "::group::#${number} at ${sha}"
  for name in "${ITEMS[@]}"; do
    state="${item_state[${name}]}"
    echo "${CONTEXT} / ${name}: ${state} - ${item_desc[${name}]}"
    case "${state}" in
      success) ;;
      pending)
        pendings=$((pendings + 1))
        [ -n "${first_pending}" ] || first_pending="${name}"
        ;;
      *)
        failures=$((failures + 1))
        [ -n "${first_failure}" ] || first_failure="${name}"
        ;;
    esac
  done
  echo "::endgroup::"
  if [ "${failures}" -gt 0 ]; then
    overall=failure
    overall_note="#${number}: ${failures} item(s) failed; ${first_failure}: ${item_desc[${first_failure}]}"
  elif [ "${pendings}" -gt 0 ]; then
    overall=pending
    overall_note="#${number}: waiting for ${pendings} item(s); ${first_pending}: ${item_desc[${first_pending}]}"
  else
    overall_note="Every item of the release gate passes on ${sha:0:12}."
  fi
  echo "#${number} at ${sha}: ${CONTEXT} ${overall}"
  if [ -z "${state_of[${sha}${sep}${CONTEXT}]:-}" ]; then shas+=("${sha}"); fi
  # merge into the head's statuses: the worse state wins
  for name in "${ITEMS[@]}" ""; do
    if [ -n "${name}" ]; then
      context="${CONTEXT} / ${name}"
      state="${item_state[${name}]}"
      note="${item_desc[${name}]}"
      url="${item_url[${name}]}"
    else
      context="${CONTEXT}"
      state="${overall}"
      note="${overall_note}"
      url="${RUN_URL:-}"
    fi
    key="${sha}${sep}${context}"
    if [ -z "${state_of[${key}]:-}" ] || [ "$(rank "${state}")" -gt "$(rank "${state_of[${key}]}")" ]; then
      state_of[${key}]="${state}"
      note_of[${key}]="${note}"
      url_of[${key}]="${url}"
    fi
  done
done <<< "${prs}"

# The verdict run (its own concurrency group per run) posts no status: it could finish after a shared-group
# run and post an older success over a newer failure. Only the runs of the shared group post the statuses.
if [ "${EVENT_NAME:-}" != "pull_request" ]; then
  for sha in "${shas[@]}"; do
    for name in "${ITEMS[@]}"; do
      key="${sha}${sep}${CONTEXT} / ${name}"
      post "${sha}" "${CONTEXT} / ${name}" "${state_of[${key}]}" "${note_of[${key}]}" "${url_of[${key}]}"
    done
    # the overall status last, so it never shows success before its items
    key="${sha}${sep}${CONTEXT}"
    post "${sha}" "${CONTEXT}" "${state_of[${key}]}" "${note_of[${key}]}" "${url_of[${key}]}"
  done
else
  echo "Verdict run: no status posted; the shared runs post ${CONTEXT}."
fi
if [ "${#shas[@]}" -eq 0 ]; then
  echo "No open pull request into main."
fi

# The verdict run (the release pull request's own pull_request event into main): the job succeeds only when the gate
# holds for its head, fails on a real failure, and cancels its own run while the gate is pending. The pair is compared
# exactly here, since the job condition compares branch names without letter case. Every other trigger ends here with
# success; it has posted the statuses.
if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  if [ "${PR_HEAD_REPO:-}" != "${REPO}" ] || [ "${PR_HEAD_REF:-}" != "staging" ] || [ "${PR_BASE_REF:-}" != "main" ]; then
    echo "::error::Only the release pull request staging -> main of ${REPO} gets a verdict here."
    exit 1
  fi
  if ! [[ "${PR_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || [ -z "${state_of[${PR_HEAD_SHA}${sep}${CONTEXT}]:-}" ]; then
    echo "::error::The head ${PR_HEAD_SHA:-?} of this pull request is not an open pull request into main; no verdict."
    exit 1
  fi
  # the head judged for this pull request must be the head of the event (github.event.pull_request.head.sha); a push
  # after the event gets its own run
  if ! [[ "${PR_NUMBER:-}" =~ ^[0-9]+$ ]] || [ "${head_of[${PR_NUMBER}]:-}" != "${PR_HEAD_SHA}" ]; then
    echo "::error::The judged head of #${PR_NUMBER:-?} (${head_of[${PR_NUMBER:-0}]:-none}) is not the event's head ${PR_HEAD_SHA}."
    exit 1
  fi
  key="${PR_HEAD_SHA}${sep}${CONTEXT}"
  case "${state_of[${key}]}" in
    success)
      echo "The release gate holds on ${PR_HEAD_SHA}."
      exit 0
      ;;
    pending)
      # Pending is no verdict: the run cancels itself, so the required check shows "cancelled" and blocks the merge
      # until a later run of this pull request passes. If the cancel fails or does not take effect, the job fails.
      echo "The release gate is pending on ${PR_HEAD_SHA}: ${note_of[${key}]}"
      if ! [[ "${RUN_ID:-}" =~ ^[0-9]+$ ]]; then
        echo "::error::No run id to cancel; pending is no success."
        exit 1
      fi
      if ! gh api -X POST "repos/${REPO}/actions/runs/${RUN_ID}/cancel" > /dev/null; then
        echo "::error::The run could not cancel itself; pending is no success."
        exit 1
      fi
      # up to 300 s for the cancel to land; the job's 6 minutes leave room for the judgement before it
      wait_seconds="${CANCEL_WAIT:-300}"
      if ! [[ "${wait_seconds}" =~ ^[0-9]{1,3}$ ]] || [ "${wait_seconds}" -gt 300 ]; then
        wait_seconds=300
      fi
      sleep "${wait_seconds}"
      echo "::error::The run was not cancelled in time; pending is no success."
      exit 1
      ;;
    *)
      echo "::error::The release gate fails on ${PR_HEAD_SHA}: ${note_of[${key}]}"
      exit 1
      ;;
  esac
fi
