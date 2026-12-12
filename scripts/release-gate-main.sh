#!/usr/bin/env bash
# The release gate of main (A38 stage 3, docs/a38.md "Test and review protocol" of DFXswiss/agent): judges the head of
# every open pull request into main and posts the commit status "Release gate (main)" on it. The status is `success`
# only when, for exactly that head SHA, all five conditions hold; otherwise it is `failure` (fail closed):
#
# 1. light checks: the newest completed run of wallet-api-ci.yml at the head that was not cancelled or skipped has the
#    jobs Format, Lint, Build and Test, each with the conclusion `success`;
# 2. heavy suites: the newest such run of wallet-api-heavy.yml at the head was started by hand (`workflow_dispatch`)
#    and has the jobs Architecture, Sync tests and Spark tests, each `success`;
# 3. the full-stack E2E: a successful run of .github/workflows/full-stack-e2e.yml in DFXswiss/app, started by hand
#    (`workflow_dispatch`) on a branch of that repository (develop, staging or main), created after the head commit was
#    made, whose job "Resolve heads" succeeded and logged that it ran wallet-api at exactly this head
#    ("Branch <branch>: app <sha>, API <sha>, wallet-api <head>, front-api <sha>"); the log is read through the API, and
#    a run whose jobs or log cannot be read does not count;
# 4. a release-review record with the result `pass`;
# 5. a cloudflare-security-review record with the result `pass`.
#
# A record is one line in a comment on the pull request:
#   <!-- A38-RELEASE-RECORD:v1 {"kind":"release-review","head":"<40-hex sha>","result":"pass"} -->
# kind is release-review or cloudflare-security-review, result pass or fail. A record counts only when its comment is
# by a GitHub user (`user.type` User, no bot) whose login is in RELEASE_RECORDERS and whose permission on this
# repository is admin, maintain or write. RELEASE_RECORDERS comes from the Actions repository variable
# A38_RELEASE_RECORDERS, which only an admin can change (no file of any branch counts): a JSON array of logins or a
# comma-separated list; unset, empty or malformed (one entry that is no login is enough) lets no record count.
# If any record comment of a kind that names this head by a listed recorder was edited (`updated_at` differs from
# `created_at`) or posted through a GitHub App (`performed_via_github_app` set), that kind does not pass: "edited
# record - post a new record comment". A correction is a new comment, and the edited one is deleted. Such a comment of
# anyone else never counts and blocks nothing, so a stranger cannot block a release.
# Otherwise, for each kind the newest counting record of that head (by its comment's creation) decides, so a later
# `fail` withdraws an earlier `pass`, and a record for another head never counts.
#
# In the verdict run (EVENT_NAME pull_request, the release pull request staging -> main with PR_HEAD_SHA, PR_HEAD_REF,
# PR_BASE_REF and PR_HEAD_REPO) the script also exits 1 unless stage 3 holds for that head, so the job carries the
# verdict; every other run exits 0 after posting.
#
# The pull requests come from the API (every open pull request into main), never from an event's
# workflow_run.pull_requests, which is empty for a run of a branch.
#
# The gate starts nothing: no workflow, no heavy suite, no re-run. It reads GitHub through the API only and runs no code
# of a pull request. Every read that fails leaves its condition unmet, so an error fails the status, never passes it.
#
# Environment: REPO (owner/name), GH_TOKEN (for gh), RUN_URL (the target URL of the status), RELEASE_RECORDERS,
# APP_REPO (default DFXswiss/app). Tested by test/release-gate-main.spec.ts with a stand-in gh.

set -euo pipefail

CONTEXT='Release gate (main)'
APP_REPO="${APP_REPO:-DFXswiss/app}"
LIGHT_WORKFLOW='wallet-api-ci.yml'
LIGHT_JOBS=('Format' 'Lint' 'Build' 'Test')
HEAVY_WORKFLOW='wallet-api-heavy.yml'
HEAVY_JOBS=('Architecture' 'Sync tests' 'Spark tests')
E2E_WORKFLOW='full-stack-e2e.yml'
E2E_PATH=".github/workflows/${E2E_WORKFLOW}"
KINDS=('release-review' 'cloudflare-security-review')
CONDITIONS=5
MARKER='<!-- A38-RELEASE-RECORD:v1 '
sep=$'\x1f'

reasons=()
met=0
declare -A permission_of
recorders=""
recorders_problem=""

reason() { reasons+=("$1"); }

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

# workflow_green <label> <workflow file> <sha> <manual: yes|no> <job names...>: one condition.
workflow_green() {
  local label="$1" file="$2" sha="$3" manual="$4"
  shift 4
  local pages newest id conclusion event jobs name ok
  if ! pages=$(gh api --paginate "repos/${REPO}/actions/workflows/${file}/runs?head_sha=${sha}&per_page=100"); then
    reason "${label}: the runs of ${file} could not be read"
    return 0
  fi
  if ! newest=$(jq -rs --arg sep "${sep}" '[.[].workflow_runs[]?
      | select(.status == "completed" and .conclusion != "cancelled" and .conclusion != "skipped")]
      | sort_by(.created_at, .id) | last
      | if . == null then "" else [(.id | tostring), (.conclusion // ""), (.event // "")] | join($sep) end' \
    <<< "${pages}"); then
    reason "${label}: the runs of ${file} could not be parsed"
    return 0
  fi
  if [ -z "${newest}" ]; then
    reason "${label}: no completed run of ${file} at this head"
    return 0
  fi
  IFS="${sep}" read -r id conclusion event <<< "${newest}"
  if [ "${manual}" = "yes" ] && [ "${event}" != "workflow_dispatch" ]; then
    reason "${label}: the newest run ${id} of ${file} was not started by hand (event ${event})"
    return 0
  fi
  if [ "${conclusion}" != "success" ]; then
    reason "${label}: the newest run ${id} of ${file} ended ${conclusion}"
    return 0
  fi
  if ! jobs=$(gh api --paginate "repos/${REPO}/actions/runs/${id}/jobs?filter=latest&per_page=100"); then
    reason "${label}: the jobs of run ${id} could not be read"
    return 0
  fi
  ok=yes
  for name in "$@"; do
    if ! jq -es --arg name "${name}" \
      '[.[].jobs[]? | select(.name == $name)] | length > 0 and all(.conclusion == "success")' \
      <<< "${jobs}" > /dev/null; then
      reason "${label}: job ${name} of run ${id} did not succeed"
      ok=no
    fi
  done
  if [ "${ok}" = "yes" ]; then met=$((met + 1)); fi
}

# writer <login>: whether the login has admin, maintain or write on this repository (cached; a failed lookup: no).
writer() {
  local login="$1" answer
  if [ -z "${permission_of[${login}]+set}" ]; then
    if answer=$(gh api "repos/${REPO}/collaborators/${login}/permission" 2> /dev/null < /dev/null) &&
      answer=$(jq -r '.permission // ""' <<< "${answer}"); then
      permission_of[${login}]="${answer}"
    else
      permission_of[${login}]=""
    fi
  fi
  case "${permission_of[${login}]}" in admin | maintain | write) return 0 ;; *) return 1 ;; esac
}

# e2e_green <sha>: the full-stack E2E condition. The candidates are the successful hand-started runs of the app's
# workflow from a long-lived branch of the app repository, created after the head commit was made, newest first; one
# whose job "Resolve heads" succeeded and logged wallet-api at exactly this head meets it.
e2e_green() {
  local sha="$1" made runs run job log
  if ! made=$(gh api "repos/${REPO}/commits/${sha}" | jq -er '.commit.committer.date | select(test("^[0-9T:Z-]+$"))'); then
    reason "full-stack E2E: the date of the head commit could not be read"
    return 0
  fi
  if ! runs=$(gh api "repos/${APP_REPO}/actions/workflows/${E2E_WORKFLOW}/runs?event=workflow_dispatch&status=success&created=%3E%3D${made}&per_page=30" |
    jq -r --arg repo "${APP_REPO}" --arg path "${E2E_PATH}" --arg made "${made}" '[.workflow_runs[]?
      | select(.event == "workflow_dispatch" and .status == "completed" and .conclusion == "success")
      | select(((.path // "") | split("@")[0]) == $path)
      | select(.repository.full_name == $repo and .head_repository.full_name == $repo)
      | select(.head_branch == "develop" or .head_branch == "staging" or .head_branch == "main")
      | select((.created_at | fromdateiso8601) >= ($made | fromdateiso8601))]
      | sort_by(.created_at, .id) | reverse | .[].id'); then
    reason "full-stack E2E: the runs of ${APP_REPO} could not be read"
    return 0
  fi
  while read -r run; do
    [[ "${run}" =~ ^[0-9]+$ ]] || continue
    job=$(gh api --paginate "repos/${APP_REPO}/actions/runs/${run}/jobs?filter=latest&per_page=100" < /dev/null |
      jq -rs '[.[].jobs[]? | select(.name == "Resolve heads" and .conclusion == "success") | .id] | first // ""') || job=""
    [[ "${job}" =~ ^[0-9]+$ ]] || continue
    log=$(gh api "repos/${APP_REPO}/actions/jobs/${job}/logs" < /dev/null | tr -d '\r') || continue
    if grep -Eq "Branch (develop|staging|main): app [0-9a-f]{40}, API [0-9a-f]{40}, wallet-api ${sha}, front-api [0-9a-f]{40}\$" <<< "${log}"; then
      echo "full-stack E2E: run ${run} of ${APP_REPO} ran wallet-api at ${sha}"
      met=$((met + 1))
      return 0
    fi
  done <<< "${runs}"
  reason "full-stack E2E: no successful hand-started run of ${APP_REPO} after the head commit logged wallet-api ${sha}"
}

# records <number> <sha>: the two record conditions.
records() {
  local number="$1" sha="$2" pages lines kind _created id login rtype rkind result tainted
  if [ -z "${recorders}" ]; then
    reason "${recorders_problem}"
    return 0
  fi
  if ! pages=$(gh api --paginate "repos/${REPO}/issues/${number}/comments?per_page=100"); then
    reason "records: the comments of #${number} could not be read"
    return 0
  fi
  # One line per record of this head in any comment, newest first: created, id, login, user type, kind, result, and
  # whether the comment was edited or posted through an app ("tainted").
  if ! lines=$(jq -rs --arg head "${sha}" --arg sep "${sep}" --arg marker "${MARKER}" '[.[][]?
      | . as $c
      | ($c.body // "") | [scan($marker + "(\\{[^\\n]*?\\}) -->")[0]][]
      | (try fromjson catch null) | select(type == "object" and .head == $head)
      | {created: ($c.created_at // ""), id: $c.id, login: ($c.user.login // ""), type: ($c.user.type // ""),
         kind: (.kind | tostring), result: (.result | tostring),
         tainted: (($c.created_at == null) or ($c.updated_at != $c.created_at) or ($c.performed_via_github_app != null))}]
      | sort_by(.created, .id) | reverse | .[]
      | [.created, (.id | tostring), .login, .type, .kind, .result, (.tainted | tostring)] | join($sep)' \
    <<< "${pages}"); then
    reason "records: the comments of #${number} could not be parsed"
    return 0
  fi
  for kind in "${KINDS[@]}"; do
    local decided="" tainted_id=""
    while IFS="${sep}" read -r _created id login rtype rkind result tainted; do
      [ -n "${id:-}" ] || continue
      # only a listed recorder's comment taints: a stranger on a public repository cannot block a release this way
      if [ "${rkind}" = "${kind}" ] && [ "${tainted}" != "false" ] && recorder "${login}"; then tainted_id="${id}"; fi
    done <<< "${lines}"
    if [ -n "${tainted_id}" ]; then
      reason "${kind}: edited record - post a new record comment (comment ${tainted_id} was edited or posted through an app)"
      continue
    fi
    while IFS="${sep}" read -r _created id login rtype rkind result tainted; do
      [ -n "${id:-}" ] || continue
      [ "${rkind}" = "${kind}" ] || continue
      [ "${rtype}" = "User" ] || continue
      recorder "${login}" || continue
      writer "${login}" || continue
      decided="${result}${sep}${id}"
      break
    done <<< "${lines}"
    if [ -z "${decided}" ]; then
      reason "no ${kind} record of a listed recorder with write access for this head"
      continue
    fi
    IFS="${sep}" read -r result id <<< "${decided}"
    if [ "${result}" != "pass" ]; then
      reason "the newest ${kind} record (comment ${id}) says ${result}"
      continue
    fi
    met=$((met + 1))
  done
}

# judge <number> <sha>: fills reasons and met for one pull request.
judge() {
  reasons=()
  met=0
  workflow_green "light checks" "${LIGHT_WORKFLOW}" "$2" no "${LIGHT_JOBS[@]}"
  workflow_green "heavy suites" "${HEAVY_WORKFLOW}" "$2" yes "${HEAVY_JOBS[@]}"
  e2e_green "$2"
  records "$1" "$2"
}

post() {
  local sha="$1" state="$2" description="${3:0:140}" current
  # the combined status holds the newest status of each context
  current=$(gh api "repos/${REPO}/commits/${sha}/status?per_page=100" |
    jq -r --arg context "${CONTEXT}" --arg sep "${sep}" \
      '[.statuses[]? | select(.context == $context)] | first // empty | [.state, (.description // "")] | join($sep)')
  if [ "${current}" = "${state}${sep}${description}" ]; then
    echo "${sha} ${CONTEXT}: ${state} (unchanged)"
    return
  fi
  gh api -X POST "repos/${REPO}/statuses/${sha}" \
    -f state="${state}" -f context="${CONTEXT}" -f description="${description}" -f target_url="${RUN_URL:-}" > /dev/null
  echo "${sha} ${CONTEXT}: ${state} (${description})"
}

load_recorders
prs=$(gh api --paginate "repos/${REPO}/pulls?state=open&base=main&per_page=100" |
  jq -rs --arg sep "${sep}" '.[][]? | [(.number | tostring), .head.sha] | join($sep)')
declare -A state_of note_of
shas=()
while IFS="${sep}" read -r number sha; do
  [ -n "${number}" ] || continue
  if ! [[ "${sha}" =~ ^[0-9a-f]{40}$ ]]; then
    echo "::error::Pull request #${number} has no valid head SHA."
    exit 1
  fi
  # </dev/null: the loop reads the pull requests from stdin
  judge "${number}" "${sha}" < /dev/null
  echo "::group::#${number} at ${sha}: ${met} of ${CONDITIONS} conditions met"
  printf '%s\n' "${reasons[@]}"
  echo "::endgroup::"
  if [ -z "${state_of[${sha}]:-}" ]; then
    shas+=("${sha}")
    state_of[${sha}]=success
    note_of[${sha}]="Light checks, heavy suites, full-stack E2E and both release records pass on ${sha:0:12}."
  fi
  if [ "${#reasons[@]}" -gt 0 ] || [ "${met}" -ne "${CONDITIONS}" ]; then
    state_of[${sha}]=failure
    note_of[${sha}]="#${number}: ${reasons[0]:-a condition is unmet}${reasons[1]:+ (+$((${#reasons[@]} - 1)) more in the run log)}"
  fi
done <<< "${prs}"

for sha in "${shas[@]}"; do
  post "${sha}" "${state_of[${sha}]}" "${note_of[${sha}]}"
done
if [ "${#shas[@]}" -eq 0 ]; then
  echo "No open pull request into main."
fi

# The verdict run (the release pull request's own pull_request event into main): the job fails unless stage 3 holds for
# its head. The pair is compared exactly here, since the job condition compares branch names without letter case.
# Every other trigger ends here with success; it has posted the statuses.
if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  if [ "${PR_HEAD_REPO:-}" != "${REPO}" ] || [ "${PR_HEAD_REF:-}" != "staging" ] || [ "${PR_BASE_REF:-}" != "main" ]; then
    echo "::error::Only the release pull request staging -> main of ${REPO} gets a verdict here."
    exit 1
  fi
  if ! [[ "${PR_HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || [ -z "${state_of[${PR_HEAD_SHA}]:-}" ]; then
    echo "::error::The head ${PR_HEAD_SHA:-?} of this pull request is not an open pull request into main; no verdict."
    exit 1
  fi
  if [ "${state_of[${PR_HEAD_SHA}]}" != "success" ]; then
    echo "::error::Stage 3 does not hold on ${PR_HEAD_SHA}: ${note_of[${PR_HEAD_SHA}]}"
    exit 1
  fi
  echo "Stage 3 holds on ${PR_HEAD_SHA}."
fi
