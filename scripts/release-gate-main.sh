#!/usr/bin/env bash
# The release gate of main (A38 stage 3, docs/a38.md "Test and review protocol" of DFXswiss/agent): judges the head of
# every open pull request into main and posts the commit status "Release gate (main)" on it. The status is `success`
# only when, for exactly that head SHA, all five conditions hold; otherwise it is `failure` (fail closed):
#
# 1. light checks: the newest `push` or `workflow_dispatch` run of wallet-api-ci.yml of this repository at the head
#    (a first attempt that was cancelled or skipped is left out) completed with `success` and has the jobs Format,
#    Lint, Build and Test, each with the conclusion `success`. A newer run that is queued or in progress (also a re-run
#    of a failed run) fails the condition until it completes, and a re-run (attempt 2 or later) that ended cancelled or
#    skipped fails it as well: the API lists only a run's latest attempt, so a re-run must never hide a failure and let
#    an older success count. A new run started by hand lifts it;
# 2. heavy suites: the same for wallet-api-heavy.yml, but only runs started by hand (`workflow_dispatch`) count, with
#    the jobs Architecture, Sync tests and Spark tests. A pull_request run at the same head SHA runs the workflow file
#    of its merge commit (the base's) and never counts for either, also when it is newer;
# 3. the full-stack E2E: a successful run of .github/workflows/full-stack-e2e.yml in DFXswiss/app, started by hand
#    (`workflow_dispatch`) on a branch of that repository (develop, staging or main; its commit must be on that branch,
#    compare API status identical or ahead, since a run started on a tag reports the tag name), created after the head commit was
#    made, whose job "Resolve heads" succeeded and tested the release stack: its log says
#    "Branch staging: app <sha>, API <sha>, wallet-api <head>, front-api <sha>", and the step's inputs in that log are
#    BRANCH staging, no override of app, API (BACKEND) and front-api (so each ran the head of its staging), and
#    WALLET_API empty or exactly this head; anything else, and a run whose jobs or log cannot be read, does not count;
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
# A record's kind must be one of the two kinds, its result pass or fail and its head 40 lower-case hex digits, each a
# string (an array or any other type is no value); any other value makes the comment malformed. Only comments of listed recorders leave jq, with known words, numbers and
# logins only, so no text of a comment reaches the shell, the log or a status.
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
# PR_BASE_REF and PR_HEAD_REPO) the script exits 1 unless stage 3 holds for that head, so the job carries the verdict,
# and posts no status (its own concurrency group could finish after a shared run); every other run posts the statuses
# and exits 0.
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

# workflow_green <label> <workflow file> <sha> <events> <job names...>: one condition. Only runs of one of the events
# (space-separated) whose head repository is this repository count: a pull_request run at the same head SHA runs the
# workflow file of its merge commit (the base's), and a run of a fork is no run of this repository, so neither ever
# counts, also not when it is newer.
workflow_green() {
  local label="$1" file="$2" sha="$3" events="$4"
  shift 4
  local pages newest id status conclusion attempt jobs name ok
  if ! pages=$(gh api --paginate "repos/${REPO}/actions/workflows/${file}/runs?head_sha=${sha}&per_page=100"); then
    reason "${label}: the runs of ${file} could not be read"
    return 0
  fi
  # The newest counted run decides, whatever its state. Only a first attempt that was cancelled or skipped is dropped
  # (a newer run at the same head cancelled it, and it never had a conclusion to hide). The list shows only the latest
  # attempt of a run, so a re-run hides the earlier conclusion: a run that is queued or in progress (a new one, or a
  # re-run of a failed one) fails the condition until it completes, and a re-run that was cancelled or skipped fails it
  # too, never letting an older success count; a fresh run started by hand lifts it.
  if ! newest=$(jq -rs --arg sep "${sep}" --arg events "${events}" --arg repo "${REPO}" '[.[].workflow_runs[]?
      | select(((.event // "") as $e | $events | split(" ") | index($e)) != null)
      | select(.head_repository.full_name == $repo)
      | select((.status == "completed" and (.conclusion == "cancelled" or .conclusion == "skipped")
          and ((.run_attempt // 1) | type == "number" and . <= 1)) | not)]
      | sort_by(.created_at, .id) | last
      | if . == null then "" else [(.id | tostring), (.status // "" | tostring), (.conclusion // "" | tostring),
          (.run_attempt // 1 | tostring)] | join($sep) end' \
    <<< "${pages}"); then
    reason "${label}: the runs of ${file} could not be parsed"
    return 0
  fi
  if [ -z "${newest}" ]; then
    reason "${label}: no ${events// / or } run of ${file} of ${REPO} at this head"
    return 0
  fi
  IFS="${sep}" read -r id status conclusion attempt <<< "${newest}"
  # GitHub's words only; anything else is named as unknown
  [[ "${id}" =~ ^[0-9]+$ ]] || id="?"
  [[ "${status}" =~ ^[a-z_]{1,20}$ ]] || status="unknown"
  [[ "${conclusion}" =~ ^[a-z_]{0,20}$ ]] || conclusion="unknown"
  [[ "${attempt}" =~ ^[0-9]{1,6}$ ]] || attempt="?"
  if [ "${status}" != "completed" ]; then
    reason "${label}: run ${id} of ${file} is still running (${status}, attempt ${attempt})"
    return 0
  fi
  if [ "${conclusion}" != "success" ]; then
    case "${conclusion}" in
      cancelled | skipped)
        reason "${label}: the newest run ${id} of ${file} was re-run and ended ${conclusion} (attempt ${attempt}); a new run started by hand lifts it"
        ;;
      *) reason "${label}: the newest run ${id} of ${file} ended ${conclusion}" ;;
    esac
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

# e2e_green <sha>: the full-stack E2E condition. The candidates are the successful hand-started runs of the app's
# workflow from a long-lived branch of the app repository, created after the head commit was made, newest first; one
# whose job "Resolve heads" succeeded and logged wallet-api at exactly this head meets it.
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

e2e_green() {
  local sha="$1" made runs run run_sha run_branch on_branch job log
  if ! made=$(gh api "repos/${REPO}/commits/${sha}" | jq -er '.commit.committer.date | select(test("^[0-9T:Z-]+$"))'); then
    reason "full-stack E2E: the date of the head commit could not be read"
    return 0
  fi
  if ! runs=$(gh api "repos/${APP_REPO}/actions/workflows/${E2E_WORKFLOW}/runs?event=workflow_dispatch&status=success&created=%3E%3D${made}&per_page=30" |
    jq -r --arg repo "${APP_REPO}" --arg path "${E2E_PATH}" --arg made "${made}" --arg sep "${sep}" '[.workflow_runs[]?
      | select(.event == "workflow_dispatch" and .status == "completed" and .conclusion == "success")
      | select(((.path // "") | split("@")[0]) == $path)
      | select(.repository.full_name == $repo and .head_repository.full_name == $repo)
      | select(.head_branch == "develop" or .head_branch == "staging" or .head_branch == "main")
      | select((.created_at | fromdateiso8601) >= ($made | fromdateiso8601))]
      | sort_by(.created_at, .id) | reverse | .[]
      | [(.id | tostring), (.head_sha // ""), .head_branch] | join($sep)'); then
    reason "full-stack E2E: the runs of ${APP_REPO} could not be read"
    return 0
  fi
  while IFS="${sep}" read -r run run_sha run_branch; do
    [[ "${run}" =~ ^[0-9]+$ ]] || continue
    [[ "${run_sha}" =~ ^[0-9a-f]{40}$ ]] || continue
    # The run's commit must be on the branch it names: a run started on a tag (--ref refs/tags/staging) reports the
    # tag's name as head_branch, and a tag can point at a commit whose full-stack-e2e.yml is trivial. The compare API
    # proves it: base the run's commit, head the branch, status identical or ahead. Any error or other status: no.
    on_branch=$(gh api "repos/${APP_REPO}/compare/${run_sha}...refs/heads/${run_branch}" < /dev/null 2> /dev/null |
      jq -r '.status // ""' 2> /dev/null) || continue
    case "${on_branch}" in identical | ahead) ;; *) continue ;; esac
    job=$(gh api --paginate "repos/${APP_REPO}/actions/runs/${run}/jobs?filter=latest&per_page=100" < /dev/null |
      jq -rs '[.[].jobs[]? | select(.name == "Resolve heads" and .conclusion == "success") | .id] | first // ""') || job=""
    [[ "${job}" =~ ^[0-9]+$ ]] || continue
    log=$(gh api "repos/${APP_REPO}/actions/jobs/${job}/logs" < /dev/null | tr -d '\r') || continue
    # the release stack: branch staging, wallet-api at exactly this head, the other three at the head of their staging
    if grep -Eq "Branch staging: app [0-9a-f]{40}, API [0-9a-f]{40}, wallet-api ${sha}, front-api [0-9a-f]{40}\$" <<< "${log}" &&
      release_inputs "${log}" "${sha}"; then
      echo "full-stack E2E: run ${run} of ${APP_REPO} ran wallet-api at ${sha}"
      met=$((met + 1))
      return 0
    fi
  done <<< "${runs}"
  reason "full-stack E2E: no successful hand-started run of ${APP_REPO} after the head commit tested the release stack (staging, wallet-api ${sha})"
}

# records <number> <sha>: the two record conditions.
records() {
  local number="$1" sha="$2" pages lines blocked_entries kind id login rtype rkind result rc lookup_failed
  if [ -z "${recorders}" ]; then
    reason "${recorders_problem}"
    return 0
  fi
  if ! pages=$(gh api --paginate "repos/${REPO}/issues/${number}/comments?per_page=100"); then
    reason "records: the comments of #${number} could not be read"
    return 0
  fi
  # Every marker occurrence must be an exact record: the text after each marker (up to the next marker) starts with one
  # JSON object on the same line, then " -->", and that object has the strings kind, head and result. A comment with
  # one occurrence that is not ("malformed", also next to valid records) counts no record at all. The tag
  # A38-RELEASE-RECORD:v1 outside the exact marker form (without "<!-- " or the space after it) is malformed as well.
  # shellcheck disable=SC2016 # a jq program: its $marker is jq's, not the shell's
  # A record is an exact JSON object: kind one of the two kinds, result pass or fail, head 40 lower-case hex digits, each
  # a string compared with ==; any other value makes the comment malformed. (jq's index with an array argument matches
  # subsequences, so ["release-review"] | index(["release-review"]) would pass an array as a kind.) Only comments of listed recorders (whose logins are GitHub logins) leave
  # jq, and every field that leaves it is a known word, a number or such a login, so no text of a comment reaches the
  # shell, the log or a status.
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
    reason "records: the comments of #${number} could not be parsed"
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
    reason "records: the comments of #${number} could not be parsed"
    return 0
  fi
  # The entries, newest first by comment id.
  local entries
  entries=$(printf '%s\n%s' "${lines}" "${blocked_entries}" | grep -v '^$' | sort -t "${sep}" -k1,1nr || true)
  # Per kind: each listed recorder's newest entry counts, a clean record (pass or fail) or a tainted comment of that
  # recorder (blocked, for both kinds). The kind passes only when no recorder's newest entry is a fail or blocked and at
  # least one is a pass. A recorder lifts their own block or fail with a newer clean record; another recorder's pass
  # never overrides them. A stranger's entries never count, so a stranger cannot block a release.
  for kind in "${KINDS[@]}"; do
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
      reason "${kind}: the permission lookup of ${lookup_failed} failed (not an HTTP 404), so no record counts"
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
      reason "${fail_note}"
      continue
    fi
    if [ -n "${blocked_note}" ]; then
      reason "${blocked_note}"
      continue
    fi
    if [ -n "${any_pass}" ]; then
      met=$((met + 1))
      continue
    fi
    reason "no ${kind} record of a listed recorder with write access for this head"
  done
}

# judge <number> <sha>: fills reasons and met for one pull request.
judge() {
  reasons=()
  met=0
  # the light checks run on the push to staging (the head of the release pull request) and by dispatch; the heavy
  # suites only by hand
  workflow_green "light checks" "${LIGHT_WORKFLOW}" "$2" "push workflow_dispatch" "${LIGHT_JOBS[@]}"
  workflow_green "heavy suites" "${HEAVY_WORKFLOW}" "$2" "workflow_dispatch" "${HEAVY_JOBS[@]}"
  e2e_green "$2"
  records "$1" "$2"
}

# post <sha> <state> <text>: posts the status unless the same state and description are already the newest status of
# the context. The description is exactly what is posted and compared: printable ASCII only (so a cut never splits a
# character and GitHub stores it as sent) and at most 140 characters, GitHub's limit. A sweep therefore never re-posts
# an unchanged status, which keeps a head far below GitHub's cap of 1000 statuses per SHA and context.
post() {
  local sha="$1" state="$2" description current
  description=$(printf '%s' "$3" | LC_ALL=C tr -cd ' -~')
  description="${description:0:140}"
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
declare -A state_of note_of head_of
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

# The verdict run (its own concurrency group per pull request) posts no status: it could finish after a shared-group
# run and post an older success over a newer failure. Only the runs of the shared group post the status.
verdict_run=no
if [ "${EVENT_NAME:-}" = "pull_request" ]; then verdict_run=yes; fi
if [ "${verdict_run}" = "no" ]; then
  for sha in "${shas[@]}"; do
    post "${sha}" "${state_of[${sha}]}" "${note_of[${sha}]}"
  done
else
  echo "Verdict run: no status posted; the shared runs post ${CONTEXT}."
fi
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
  # the head judged for this pull request must be the head of the event (github.event.pull_request.head.sha); a push
  # after the event gets its own run
  if ! [[ "${PR_NUMBER:-}" =~ ^[0-9]+$ ]] || [ "${head_of[${PR_NUMBER}]:-}" != "${PR_HEAD_SHA}" ]; then
    echo "::error::The judged head of #${PR_NUMBER:-?} (${head_of[${PR_NUMBER:-0}]:-none}) is not the event's head ${PR_HEAD_SHA}."
    exit 1
  fi
  if [ "${state_of[${PR_HEAD_SHA}]}" != "success" ]; then
    echo "::error::Stage 3 does not hold on ${PR_HEAD_SHA}: ${note_of[${PR_HEAD_SHA}]}"
    exit 1
  fi
  echo "Stage 3 holds on ${PR_HEAD_SHA}."
fi
