#!/usr/bin/env bash
# security-alerts.yml's publish job starts ci.yml and dependency-review.yml on the rolling
# branch, each when no run of its own covers the head: one that could not be started neither
# keeps the other from starting nor counts as started. Only that part of the step runs here.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script security-alerts.yml 'Push the branch and mind the rolling pull request' > "$here/step.sh" || exit 1
{ echo 'set -euo pipefail'; sed -n '/^# Start CI when no run of ci.yml exists/,$p' "$here/step.sh"; } > "$here/dispatch.sh"
check 'the part is found' contains "$here/dispatch.sh" 'gh workflow run'

mkdir -p "$here/bin"
cat > "$here/bin/gh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
workflow=$3
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in --workflow) workflow=${args[i + 1]} ;; --jq) jqf=${args[i + 1]} ;; esac
done
case "$1 $2" in
  'run list') name=FX_RUNS_${workflow%.yml}; name=${name//-/_}; value=${!name:-[]}; jq -r "$jqf" <<< "$value" ;;
  'workflow run')
    if [ "$workflow" = "${FX_REFUSED:-}" ]; then echo 'HTTP 500' >&2; exit 1; fi
    echo "$workflow" >> "$LOG" ;;
  *) echo "stub gh: unexpected call: $*" >&2; exit 2 ;;
esac
EOS
chmod +x "$here/bin/gh"

scenario() { # <name> [NAME=value]...
  echo "$1"
  shift
  : > "$here/log"
  (
    export LOG="$here/log" BRANCH=security/overrides head_sha=aaaa1111bbbb PATH="$here/bin:$PATH"
    for pair in "$@"; do export "${pair?}"; done
    run_step "$here/dispatch.sh"
  ) > "$here/out" 2>&1
  status=$?
  started=$(sort "$here/log" | tr '\n' ' ')
}
covers='[{"headSha": "aaaa1111bbbb", "conclusion": "success"}]'
waits='[{"headSha": "aaaa1111bbbb", "conclusion": "action_required"}, {"headSha": "older", "conclusion": "success"}]'

scenario 'd1: a head nothing ran for'
check 'both start' [ "$status:$started" = '0:ci.yml dependency-review.yml ' ]

scenario 'd2: a head both ran for' "FX_RUNS_ci=$covers" "FX_RUNS_dependency_review=$covers"
check 'nothing starts' [ "$status:$started" = '0:' ]

scenario 'd3: the dependency review cannot be started' FX_REFUSED=dependency-review.yml
check 'CI starts, and the step fails' [ "$status:$started" = '1:ci.yml ' ]
check 'it names the one that did not' contains "$here/out" 'Could not start on security/overrides: dependency-review.yml'

scenario 'd4: the next run after that' "FX_RUNS_ci=$covers"
check 'only the dependency review starts' [ "$status:$started" = '0:dependency-review.yml ' ]

scenario 'd5: runs that wait for an approval, and one of another head' "FX_RUNS_ci=$waits" "FX_RUNS_dependency_review=$waits"
check 'both start' [ "$status:$started" = '0:ci.yml dependency-review.yml ' ]

finish
