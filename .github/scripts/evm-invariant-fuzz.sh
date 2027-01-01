#!/usr/bin/env bash
# Fuzz the EVM escrow invariants in CI, keeping any counterexample out of the public log.
#
#   .github/scripts/evm-invariant-fuzz.sh run      # fuzz, check the run was real, write the report
#   .github/scripts/evm-invariant-fuzz.sh record   # post the report as an issue in $REPORT_REPO
#
# WHY. This repository is public, so its Actions logs are too, and the escrows already deployed are
# not upgradeable. A failing call sequence is a recipe that can be replayed, and so is the seed that
# finds it. `run` therefore prints only which invariant failed. The sequence, the seed and the
# commits go into $FUZZ_OUT/issue.md, which `record` posts to a private repository. Never print,
# upload or cache $FUZZ_OUT.
#
# `run` reads FOUNDRY_INVARIANT_RUNS and FOUNDRY_INVARIANT_DEPTH (required) and FOUNDRY_FUZZ_SEED
# (optional, to replay a report; random otherwise). It exits non-zero on a failed invariant, on a timeout, and on a run
# that checked less than it was asked to. Step outputs: `record=true` when there is a report.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SOURCE_DIR="${SOURCE_DIR:-$ROOT/contracts/evm/source}"
FUZZ_OUT="${FUZZ_OUT:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/evm-invariant-fuzz}"
FUZZ_TIMEOUT="${FUZZ_TIMEOUT:-25m}"
SUITES='test/invariants/*'

output() { if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "$1" >> "$GITHUB_OUTPUT"; fi; }
summary() { if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat >> "$GITHUB_STEP_SUMMARY"; else cat; fi; }
fail() {
  echo "::error title=Escrow invariant fuzzing::$1"
  exit 1
}

# Every result as one object. Fails on input that is not forge's JSON.
# shellcheck disable=SC2016
RESULTS='[to_entries[] | .key as $suite | .value.test_results | to_entries[]
  | {suite: $suite, name: (.key | sub("\\(.*"; "") | gsub("[^A-Za-z0-9_]"; "")), status: .value.status,
     runs: (.value.kind.Invariant.runs // 0), calls: (.value.kind.Invariant.calls // 0),
     metrics: (.value.kind.Invariant.metrics // {}),
     reason: .value.reason, counterexample: .value.counterexample}]'

# $1: what failed, already reduced to identifiers. $2: file with the details.
write_report() {
  local where="${PR_NUMBER:+protocol#$PR_NUMBER}"
  # Without the invariants' names: a new seed can fail a different set, and `record` finds the open
  # issue by its title, which GitHub limits to 256 characters.
  echo "Contract fuzzing failed on ${where:-protocol main}" > "$FUZZ_OUT/title.txt"
  {
    echo "The escrow invariant fuzzing in the public protocol repository failed. Keep the call"
    echo "sequence and the seed out of that repository until it is known whether deployed escrows"
    echo "are affected."
    echo
    echo "- Failed: \`$1\`"
    [ -z "${PR_NUMBER:-}" ] || echo "- Pull request: https://github.com/${GITHUB_REPOSITORY:-}/pull/$PR_NUMBER"
    echo "- Run: ${GITHUB_SERVER_URL:-https://github.com}/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-} (attempt ${GITHUB_RUN_ATTEMPT:-1})"
    echo "- Commit: $(git -C "$ROOT" rev-parse HEAD)"
    git -C "$ROOT" cat-file -p HEAD | sed -n '1,/^$/s/^parent /- Parent: /p'
    echo "- forge: $(forge --version 2> /dev/null | head -n 1 || true)"
    echo
    echo "On a pull request the commit is a temporary merge. If it is gone, check out the first"
    echo "parent and merge the second."
    echo
    echo "Replay, from \`contracts/evm/source\` at that commit, with the same forge version (another"
    echo "one can draw different calls from the seed):"
    echo
    echo '```sh'
    echo "FOUNDRY_FUZZ_SEED=$SEED FOUNDRY_INVARIANT_RUNS=$FOUNDRY_INVARIANT_RUNS \\"
    echo "  FOUNDRY_INVARIANT_DEPTH=$FOUNDRY_INVARIANT_DEPTH \\"
    echo "  PERMIT2_ADDRESS=${PERMIT2_ADDRESS:-} forge test -vvv --match-path '$SUITES'"
    echo '```'
    echo
    echo "Once fixed, add the sequence to the escrow tests as an ordinary regression test."
    echo
    echo '```'
    # An issue body holds 65,536 characters. A backtick could close the fence, so drop them.
    head -c 50000 "$2" | tr -d '`'
    echo
    echo '```'
    if [ "$(wc -c < "$2")" -gt 50000 ]; then echo "Cut at 50,000 bytes. Replay the seed for the rest."; fi
  } > "$FUZZ_OUT/issue.md"
  output "record=true"
}

run() {
  : "${FOUNDRY_INVARIANT_RUNS:?set FOUNDRY_INVARIANT_RUNS}" "${FOUNDRY_INVARIANT_DEPTH:?set FOUNDRY_INVARIANT_DEPTH}"
  rm -rf "$FUZZ_OUT"
  mkdir -p "$FUZZ_OUT"
  # Not derived from the commit or the run id: anyone could then rebuild a failing run's seed.
  SEED="${FOUNDRY_FUZZ_SEED:-0x$(od -An -N32 -tx1 /dev/urandom | tr -d ' \n')}"
  if [ -n "${GITHUB_ACTIONS:-}" ]; then echo "::add-mask::$SEED"; fi

  cd "$SOURCE_DIR"
  local rc=0 start seconds
  start=$(date +%s)
  FOUNDRY_FUZZ_SEED="$SEED" timeout --kill-after=30s "$FUZZ_TIMEOUT" \
    forge test --json --match-path "$SUITES" > "$FUZZ_OUT/result.json" 2> "$FUZZ_OUT/stderr.txt" || rc=$?
  seconds=$(($(date +%s) - start))

  if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then
    echo "forge printed no result before the limit. The seed replays the run." > "$FUZZ_OUT/details.txt"
    write_report "timeout" "$FUZZ_OUT/details.txt"
    fail "Stopped at the $FUZZ_TIMEOUT limit, which can mean a failure was still being shrunk."
  fi

  if ! jq -es 'length == 1' "$FUZZ_OUT/result.json" > /dev/null 2>&1 \
    || ! jq "$RESULTS" "$FUZZ_OUT/result.json" > "$FUZZ_OUT/results.json" 2> /dev/null; then
    { echo "forge exited $rc without a readable result."; tail -c 20000 "$FUZZ_OUT/stderr.txt"; } > "$FUZZ_OUT/details.txt"
    write_report "forge" "$FUZZ_OUT/details.txt"
    fail "forge exited $rc without a readable result. Run make test-invariants locally to see why."
  fi

  local failed
  failed=$(jq -r '[.[] | select(.status != "Success") | .name] | unique | join(", ")' "$FUZZ_OUT/results.json")
  if [ -n "$failed" ] || [ "$rc" -ne 0 ]; then
    # One failure per line, without the fields that repeat another.
    jq -c '.[] | select(.status != "Success") | del(.metrics)
      | walk(if type == "object" then del(.raw_args) | with_entries(select(.value != null)) else . end)' \
      "$FUZZ_OUT/results.json" > "$FUZZ_OUT/details.txt"
    if [ -z "$failed" ]; then
      { echo "forge exited $rc, but no invariant failed."; tail -c 20000 "$FUZZ_OUT/stderr.txt"; } >> "$FUZZ_OUT/details.txt"
    fi
    write_report "${failed:-forge}" "$FUZZ_OUT/details.txt"
    fail "Failed: ${failed:-forge exited $rc}. The call sequence is withheld because this log is public."
  fi

  # A green exit is not proof: forge exits 0 when no file matches, and an inline `forge-config`
  # comment can pin one invariant to fewer runs or shorter ones. Compare with the functions the source declares.
  local declared ran short
  declared=$(cat test/invariants/*.sol | grep -oE 'function +invariant_[A-Za-z0-9_]+' | awk '{print $2}' | sort || true)
  ran=$(jq -r '.[].name' "$FUZZ_OUT/results.json" | sort)
  [ -n "$declared" ] || fail "No invariant_ function found under $SUITES."
  [ "$declared" = "$ran" ] || fail "The invariants that ran are not the ones declared under $SUITES."
  short=$(jq -r --argjson runs "$FOUNDRY_INVARIANT_RUNS" --argjson depth "$FOUNDRY_INVARIANT_DEPTH" \
    '[.[] | select(.runs != $runs or .calls != $runs * $depth) | "\(.name) (\(.runs) runs, \(.calls) calls)"] | join(", ")' \
    "$FUZZ_OUT/results.json")
  [ -z "$short" ] || fail "Expected $FOUNDRY_INVARIANT_RUNS runs of $FOUNDRY_INVARIANT_DEPTH calls for each invariant, got: $short."

  # The per-action table shows an action that was dropped from a suite's selectors.
  {
    echo "### Escrow invariant fuzzing"
    echo
    jq -r --arg s "$seconds" --arg r "$FOUNDRY_INVARIANT_RUNS" \
      '"\(length) invariants passed, \($r) runs each, \(map(.calls) | add) contract calls, in \($s) s."' "$FUZZ_OUT/results.json"
    echo
    echo "| Action | Calls |"
    echo "|---|---|"
    jq -r '[.[].metrics | to_entries[]] | group_by(.key)[]
      | "| \(.[0].key | sub("^.*:"; "")) | \(map(.value.calls) | add) |"' "$FUZZ_OUT/results.json"
  } | summary
  echo "Passed in $seconds s: $(echo "$ran" | wc -l | tr -d ' ') invariants, $FOUNDRY_INVARIANT_RUNS runs each."
}

record() {
  : "${REPORT_REPO:?set REPORT_REPO}" "${GH_TOKEN:?set GH_TOKEN}"
  local title number
  title=$(cat "$FUZZ_OUT/title.txt")
  # One open issue per pull request, and one for main; a later failure adds a comment. The issues API also
  # lists pull requests. gh's own output names the private issue, so none of it is printed.
  if ! number=$(gh api --paginate "repos/$REPORT_REPO/issues?state=open&per_page=100" 2> /dev/null \
    | jq -rs --arg t "$title" '[.[][] | select(.pull_request == null and .title == $t) | .number] | first // empty'); then
    fail "Could not read the private issues, so this failure was not recorded."
  fi
  if [ -n "$number" ]; then
    gh issue comment "$number" --repo "$REPORT_REPO" --body-file "$FUZZ_OUT/issue.md" > /dev/null 2>&1 \
      || fail "Could not comment on the private issue, so this failure was not recorded."
  else
    gh issue create --repo "$REPORT_REPO" --title "$title" --body-file "$FUZZ_OUT/issue.md" > /dev/null 2>&1 \
      || fail "Could not open the private issue, so this failure was not recorded."
  fi
  echo "Recorded privately."
}

case "${1:-}" in
  run) run ;;
  record) record ;;
  *)
    echo "usage: $(basename "$0") run|record" >&2
    exit 2
    ;;
esac
