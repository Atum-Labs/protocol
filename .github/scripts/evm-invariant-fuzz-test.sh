#!/usr/bin/env bash
# Tests for evm-invariant-fuzz.sh, with stand-ins for forge and gh. No network and no compiler.
# Each check is a string that `check` evaluates, so its variables expand there.
# shellcheck disable=SC2016,SC2034
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/evm-invariant-fuzz.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/src/test/invariants"
cat > "$TMP/src/test/invariants/A.sol" << 'SOL'
    function invariant_one() public view {
    function invariant_two() public view {
SOL
cat > "$TMP/bin/forge" << 'SH'
#!/usr/bin/env bash
if [ "$1" = --version ]; then
  [ -z "${FAKE_NO_VERSION:-}" ] || exit 1
  echo "forge Version: 9.9.9"
  exit
fi
echo SECRET-STDERR >&2
echo "$FOUNDRY_FUZZ_SEED" > "$FAKE/seed"
[ -z "${FAKE_SLEEP:-}" ] || sleep "$FAKE_SLEEP"
cat "$FAKE/forge.json"
exit "${FAKE_RC:-0}"
SH
cat > "$TMP/bin/gh" << 'SH'
#!/usr/bin/env bash
echo "$*" >> "$FAKE/gh.log"
[ "$1 $2" != "issue ${FAKE_GH_REFUSE:-}" ] || exit 1
if [ "$1" = api ]; then
  [ -z "${FAKE_GH_FAIL:-}" ] || exit 1
  cat "$FAKE/issues.json"
else
  while [ $# -gt 0 ]; do
    if [ "$1" = --title ] && [ "${#2}" -gt 256 ]; then exit 1; fi
    if [ "$1" = --body-file ] && [ "$(wc -c < "$2")" -gt 65536 ]; then exit 1; fi
    shift
  done
  echo "https://github.com/private/repo/issues/7"
fi
SH
chmod +x "$TMP/bin/forge" "$TMP/bin/gh"

export PATH="$TMP/bin:$PATH" FAKE="$TMP" SOURCE_DIR="$TMP/src" FUZZ_OUT="$TMP/out"
export GITHUB_OUTPUT="$TMP/gh-output" GITHUB_STEP_SUMMARY="$TMP/summary" GITHUB_REPOSITORY="Atum-Labs/protocol"
export FOUNDRY_INVARIANT_RUNS=400 FOUNDRY_INVARIANT_DEPTH=100 PERMIT2_ADDRESS=0xPERMIT2 PR_NUMBER=13 REPORT_REPO=private/repo GH_TOKEN=unused
unset GITHUB_ACTIONS FOUNDRY_FUZZ_SEED

failures=0
check() {
  if eval "$2"; then echo "ok   $1"; else echo "FAIL $1"; sed 's/^/     | /' "$TMP/log"; failures=$((failures + 1)); fi
}
# Nothing public holds the seed, a sequence, a reason or forge's stderr. The one line that may hold
# the seed is the runner's own mask command.
quiet() {
  ! grep -v '^::add-mask::' "$TMP/log" | cat - "$GITHUB_STEP_SUMMARY" "$GITHUB_OUTPUT" \
    | grep -qE "CALLDATA|SECRET|not json|$(cat "$TMP/seed")"
}
# $1: expected exit code. $2: forge's JSON. Every case also checks that nothing leaked.
run_case() {
  : > "$GITHUB_OUTPUT"
  : > "$GITHUB_STEP_SUMMARY"
  : > "$TMP/gh.log"
  printf '%s' "$2" > "$TMP/forge.json"
  rc=0
  "$SCRIPT" run > "$TMP/log" 2>&1 || rc=$?
  [ "$rc" -eq "$1" ] || { echo "     exit $rc, expected $1"; return 1; }
  quiet || { echo "     leaked"; return 1; }
}
result() { # name status runs [reason]
  printf '"%s()":{"status":"%s","reason":"%s","counterexample":{"Sequence":["CALLDATA"]},"kind":{"Invariant":{"runs":%s,"calls":%s,"metrics":{"H.sol:H.deposit":{"calls":9}}}}}' "$1" "$2" "${4:-}" "$3" "${5:-40000}"
}
suite() { printf '{"A.sol:A":{"test_results":{%s}}}' "$1"; }
ONE="$(result invariant_one Success 400)"
TWO="$(result invariant_two Success 400)"

check "a full run passes" 'run_case 0 "$(suite "$ONE,$TWO")"'
check "  the summary counts it" 'grep -q "2 invariants passed, 400 runs each, 80000 contract calls" "$GITHUB_STEP_SUMMARY"'
check "  the summary lists each action" 'grep -q "| H.deposit | 18 |" "$GITHUB_STEP_SUMMARY"'
check "  nothing to record" '! grep -q record=true "$GITHUB_OUTPUT"'
first="$(cat "$TMP/seed")"
run_case 0 "$(suite "$ONE,$TWO")"
check "each run draws a new 32-byte seed" '[ "$first" != "$(cat "$TMP/seed")" ] && [ "${#first}" -eq 66 ]'

check "no matching test fails" 'run_case 1 "{}"'
check "a missing invariant fails" 'run_case 1 "$(suite "$ONE")"'
check "fewer runs than asked fails" 'run_case 1 "$(suite "$ONE,$(result invariant_two Success 7)")" && grep -q "invariant_two (7 runs" "$TMP/log"'
check "shorter runs than asked fail" 'run_case 1 "$(suite "$ONE,$(result invariant_two Success 400 "" 400)")" && grep -q "400 calls" "$TMP/log"'
check "a supplied seed is used" 'FOUNDRY_FUZZ_SEED=0xabc run_case 0 "$(suite "$ONE,$TWO")" && [ "$(cat "$TMP/seed")" = 0xabc ]'
check "in Actions the seed is masked first" 'GITHUB_ACTIONS=true run_case 0 "$(suite "$ONE,$TWO")" && [ "$(head -n 1 "$TMP/log")" = "::add-mask::$(cat "$TMP/seed")" ]'

export FAKE_RC=1
bad="$(suite "$ONE,$(result invariant_two Failure 3 'SECRET-REASON ``` @someone')")"
check "a broken invariant fails" 'run_case 1 "$bad"'
seed="$(cat "$TMP/seed")"
check "  the log names it" 'grep -q "Failed: invariant_two" "$TMP/log"'
check "  the report has all three" 'grep -q CALLDATA "$TMP/out/issue.md" && grep -q SECRET-REASON "$TMP/out/issue.md" && grep -q "$seed" "$TMP/out/issue.md"'
check "  the report cannot close its code fence" '[ "$(grep -c "^\`\`\`" "$TMP/out/issue.md")" -eq 4 ] && ! grep -q "SECRET-REASON \`" "$TMP/out/issue.md"'
check "  the report can be replayed" 'grep -q "^FOUNDRY_FUZZ_SEED=$seed FOUNDRY_INVARIANT_RUNS=400 " "$TMP/out/issue.md" && grep -q "FOUNDRY_INVARIANT_DEPTH=100" "$TMP/out/issue.md" && grep -q "PERMIT2_ADDRESS=0xPERMIT2 forge test" "$TMP/out/issue.md"'
check "  the report has the commit, its parents and the pull request" 'grep -q "^- Commit: $(git -C "$(dirname "$SCRIPT")" rev-parse HEAD)" "$TMP/out/issue.md" && [ "$(grep -c "^- Parent: " "$TMP/out/issue.md")" -eq "$(git -C "$(dirname "$SCRIPT")" cat-file -p HEAD | sed -n "1,/^$/p" | grep -c "^parent ")" ] && grep -q "Atum-Labs/protocol/pull/13" "$TMP/out/issue.md"'
check "  the report names the invariant and the forge version" 'grep -q "Failed: .invariant_two" "$TMP/out/issue.md" && grep -q "forge Version: 9.9.9" "$TMP/out/issue.md"'
check "  it asks to be recorded" 'grep -q record=true "$GITHUB_OUTPUT"'

check "a name cannot carry a workflow command" 'run_case 1 "$(suite "$(result "invariant_x%0A::warning::y" Failure 3)")" && ! grep -q "::warning" "$TMP/log"'
check "a missing forge version does not lose the report" 'FAKE_NO_VERSION=1 run_case 1 "$bad" && grep -q record=true "$GITHUB_OUTPUT"'

record() { : > "$TMP/gh.log"; rc=0; "$SCRIPT" record > "$TMP/log" 2>&1 || rc=$?; }
title="$(cat "$TMP/out/title.txt")"
echo "[{\"number\":4,\"title\":\"$title\",\"pull_request\":{}},{\"number\":5,\"title\":\"other\"}]" > "$TMP/issues.json"
record
check "a new failure opens an issue" '[ "$rc" -eq 0 ] && grep -q "^issue create --repo private/repo" "$TMP/gh.log"'
check "  its link is not printed" '! grep -q "issues/7" "$TMP/log"'
echo "[{\"number\":6,\"title\":\"$title\"}]" > "$TMP/issues.json"
record
check "  a comment's link is not printed" '! grep -q "issues/7" "$TMP/log"'
check "a repeat comments on the open issue" 'grep -q "^issue comment 6 " "$TMP/gh.log" && ! grep -q "issue create" "$TMP/gh.log"'
FAKE_GH_REFUSE=comment record
check "a refused comment is an error" '[ "$rc" -eq 1 ] && ! grep -q "Recorded" "$TMP/log"'
echo "[]" > "$TMP/issues.json"
FAKE_GH_REFUSE=create record
check "a refused issue is an error" '[ "$rc" -eq 1 ] && ! grep -q "Recorded" "$TMP/log"'
export FAKE_GH_FAIL=1
record
check "a failed read is an error, not a new issue" '[ "$rc" -eq 1 ] && ! grep -q "issue create" "$TMP/gh.log"'
unset FAKE_GH_FAIL

# Every invariant fails at once, as one broken action makes them do, with sequences too long to post.
echo "[]" > "$TMP/issues.json"
long="$(printf 'x%.0s' $(seq 1 9000))"
many=""
for i in 1 2 3 4 5 6 7 8 9; do many="$many,$(result "invariant_a_name_as_long_as_the_real_ones_are_$i" Failure 3 "$long")"; done
check "nine long failures at once fail" 'run_case 1 "$(suite "${many#,}")"'
check "  the report says it was cut" 'grep -q "Cut at 50,000 bytes" "$TMP/out/issue.md"'
record
check "  GitHub's limits still accept the issue" '[ "$rc" -eq 0 ] && grep -q "^issue create" "$TMP/gh.log"'
check "  the title is the same as for one failure" '[ "$(cat "$TMP/out/title.txt")" = "$title" ]'

check "unreadable output fails and is recorded" 'run_case 1 "not json" && grep -q record=true "$GITHUB_OUTPUT" && grep -q SECRET-STDERR "$TMP/out/issue.md"'
unset FAKE_RC
mv "$TMP/src/test/invariants/A.sol" "$TMP/A.sol"
: > "$TMP/src/test/invariants/A.sol"
check "a suite with no invariants says so" 'run_case 1 "{}" && grep -q "No invariant_ function found" "$TMP/log"'
mv "$TMP/A.sol" "$TMP/src/test/invariants/A.sol"
check "a non-zero exit with passing results fails" 'FAKE_RC=1 run_case 1 "$(suite "$ONE,$TWO")" && grep -q SECRET-STDERR "$TMP/out/issue.md"'
check "a killed forge fails and is recorded" 'FAKE_RC=137 run_case 1 "" && grep -q "Stopped at" "$TMP/log" && grep -q record=true "$GITHUB_OUTPUT"'
export FAKE_SLEEP=5 FUZZ_TIMEOUT=1s
check "a timeout fails and records the seed" 'run_case 1 "" && grep -q record=true "$GITHUB_OUTPUT" && grep -q "$(cat "$TMP/seed")" "$TMP/out/issue.md"'

[ "$failures" -eq 0 ] || { echo "$failures failed"; exit 1; }
