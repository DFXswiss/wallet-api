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
# kind is release-review or cloudflare-security-review, result pass or fail. A record counts only when its comment
# - is by a GitHub user (`user.type` User, no bot) whose login is listed in .github/release-recorders.json
#   ({"recorders":[...]}, read through the API from the DEFAULT branch, never from the pull request) and whose
#   permission on this repository is admin, maintain or write; a missing, invalid or empty list lets no record count;
# - was not posted through a GitHub App (`performed_via_github_app` null);
# - was never edited (`updated_at` equals `created_at`): an edited record comment counts no more, so editing it
#   withdraws it, as deleting it does.
# For each kind the newest counting record of that head (by its comment's creation) decides, so a later `fail`
# withdraws an earlier `pass`, and a record for another head never counts.
#
# The gate starts nothing: no workflow, no heavy suite, no re-run. It reads GitHub through the API only and runs no code
# of a pull request. Every read that fails leaves its condition unmet, so an error fails the status, never passes it.
#
# Environment: REPO (owner/name), GH_TOKEN (for gh), RUN_URL (the target URL of the status), APP_REPO (default
# DFXswiss/app). Tested by test/release-gate-main.spec.ts with a stand-in gh.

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
RECORDERS_FILE='.github/release-recorders.json'
sep=$'\x1f'

reasons=()
met=0
declare -A permission_of
recorders=""
recorders_problem=""

reason() { reasons+=("$1"); }

# load_recorders: the lower-cased logins of RECORDERS_FILE on the default branch, one per line, in `recorders`; when
# there are none, why, in `recorders_problem`.
load_recorders() {
  local default_branch raw
  recorders=""
  if ! default_branch=$(gh api "repos/${REPO}" < /dev/null |
    jq -er '.default_branch | select(type == "string" and test("^[A-Za-z0-9._/-]+$"))'); then
    recorders_problem="the default branch could not be read, so no record counts"
    return 0
  fi
  if ! raw=$(gh api -H "Accept: application/vnd.github.raw" \
    "repos/${REPO}/contents/${RECORDERS_FILE}?ref=${default_branch}" 2> /dev/null < /dev/null); then
    recorders_problem="no ${RECORDERS_FILE} on ${default_branch}, so no record counts"
    return 0
  fi
  if ! recorders=$(jq -er '.recorders
      | if type == "array" and all(type == "string" and test("^[A-Za-z0-9-]+$")) then .[] | ascii_downcase
        else error("invalid") end' <<< "${raw}" 2> /dev/null); then
    recorders=""
  fi
  if [ -z "${recorders}" ]; then
    recorders_problem="${RECORDERS_FILE} on ${default_branch} lists no valid recorder, so no record counts"
  fi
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
  local number="$1" sha="$2" pages lines kind _created id login rkind result
  if [ -z "${recorders}" ]; then
    reason "${recorders_problem}"
    return 0
  fi
  if ! pages=$(gh api --paginate "repos/${REPO}/issues/${number}/comments?per_page=100"); then
    reason "records: the comments of #${number} could not be read"
    return 0
  fi
  # One line per record of this head, newest first: created, id, login, kind, result. Only comments of a user,
  # not posted through an app and never edited.
  if ! lines=$(jq -rs --arg head "${sha}" --arg sep "${sep}" --arg marker "${MARKER}" '[.[][]?
      | select(.user.type == "User")
      | select(.performed_via_github_app == null)
      | select(.created_at != null and .updated_at == .created_at)
      | . as $c
      | ($c.body // "") | [scan($marker + "(\\{[^\\n]*?\\}) -->")[0]][]
      | (try fromjson catch null) | select(type == "object" and .head == $head)
      | {created: $c.created_at, id: $c.id, login: $c.user.login,
         kind: (.kind | tostring), result: (.result | tostring)}]
      | sort_by(.created, .id) | reverse | .[]
      | [.created, (.id | tostring), .login, .kind, .result] | join($sep)' <<< "${pages}"); then
    reason "records: the comments of #${number} could not be parsed"
    return 0
  fi
  for kind in "${KINDS[@]}"; do
    local decided=""
    while IFS="${sep}" read -r _created id login rkind result; do
      [ -n "${id:-}" ] || continue
      [ "${rkind}" = "${kind}" ] || continue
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

if [ "${#shas[@]}" -eq 0 ]; then
  echo "No open pull request into main."
  exit 0
fi
for sha in "${shas[@]}"; do
  post "${sha}" "${state_of[${sha}]}" "${note_of[${sha}]}"
done
