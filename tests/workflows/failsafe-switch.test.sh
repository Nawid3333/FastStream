#!/usr/bin/env bash
# The failsafe's daily run happens only while a release waits:
#   amo-signing-failsafe.yml "Keep the daily run only while a release waits" turns the
#   workflow off after a green run that followed a complete release's update path, with no
#   release left to sign, no tag waiting for its release and no other failsafe, release.yml
#   or auto-release.yml run
#   still to come, and on in every other case (a run beside it may have turned it off); and
#   on again when such a run started while it switched off.
#   auto-release.yml "Trigger the release build" turns it on before it starts release.yml, so
#   the schedule finds the tag should that start fail.
# gh is a stub: `run list` answers from $FIX/runs-<workflow file>.json, PUTs and dispatches
# are logged to $LOG; $FIX/runs-fail, put-fails and run-fails make those calls fail, and
# $FIX/starts-on-disable is release.yml's runs once the workflow was switched off.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script amo-signing-failsafe.yml 'Keep the daily run only while a release waits' > "$here/switch.sh" || exit 1
step_script auto-release.yml 'Trigger the release build' > "$here/trigger.sh" || exit 1

mkdir -p "$here/bin" "$here/fix"
cat > "$here/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$LOG"
jqf=''
workflow=''
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[i]}" = --jq ]; then jqf=${args[i + 1]-}; fi
  if [ "${args[i]}" = --workflow ]; then workflow=${args[i + 1]-}; fi
done
case "$1 $2" in
  'run list')
    [ ! -f "$FIX/runs-fail" ] || { echo 'stub gh: HTTP 502' >&2; exit 1; }
    jq -r "$jqf" "$FIX/runs-$workflow.json" ;;
  'api -X')
    [ ! -f "$FIX/put-fails" ] || { echo 'stub gh: HTTP 502' >&2; exit 1; }
    if [[ $4 == */disable ]] && [ -f "$FIX/starts-on-disable" ]; then
      cp "$FIX/starts-on-disable" "$FIX/runs-release.yml.json"
    fi ;;
  'workflow run') [ ! -f "$FIX/run-fails" ] || { echo 'stub gh: HTTP 502' >&2; exit 1; } ;;
  *) echo "stub gh: unexpected call: $*" >&2; exit 2 ;;
esac
EOF
printf '#!/usr/bin/env bash\n' > "$here/bin/sleep"
chmod +x "$here/bin/gh" "$here/bin/sleep"
export GITHUB_REPOSITORY=me/fs GITHUB_RUN_ID=500 LOG=$here/log FIX=$here/fix
off='api -X PUT repos/me/fs/actions/workflows/amo-signing-failsafe.yml/disable --silent'
on='api -X PUT repos/me/fs/actions/workflows/amo-signing-failsafe.yml/enable --silent'

# runs <workflow file> <json>: that workflow's runs, as gh run list gives them.
runs() {
  printf '%s\n' "$2" > "$FIX/runs-$1.json"
}

# switch <job status> <path state> [orphan] [queue]: runs the failsafe's step; its status is the test's.
switch() {
  : > "$LOG"
  JOB_STATUS=$1 PATH_STATE=$2 ORPHAN=${3-} QUEUE=${4-[]} TAG=v1.2.3 PATH="$here/bin:$PATH" \
    run_step "$here/switch.sh" > "$here/out" 2>&1
}

# quiet: only this run is going; release.yml and auto-release.yml have none.
quiet() {
  rm -f "$FIX"/runs-fail "$FIX"/put-fails "$FIX"/starts-on-disable
  runs amo-signing-failsafe.yml '[{"databaseId":500,"status":"in_progress"},{"databaseId":499,"status":"completed"}]'
  runs release.yml '[{"databaseId":400,"status":"completed"}]'
  runs auto-release.yml '[{"databaseId":300,"status":"completed"}]'
}

echo 'a green run found the latest release reaching Firefox, nothing else going'
quiet
check 'the step passes' switch success holds
check 'turns the workflow off, this run not counting as another' contains "$LOG" "$off"
check 'and not on again' lacks "$LOG" "$on"
check 'having read the runs again after switching off' \
  [ "$(awk '/disable/ { after = 1 } after' "$LOG" | grep -c 'run list')" -eq 3 ]
check 'says so' contains "$here/out" 'v1.2.3 reaches Firefox and every release has its files: the daily run is off until the next release turns it on.'

echo 'another failsafe run waits its turn'
quiet
runs amo-signing-failsafe.yml '[{"databaseId":501,"status":"pending"},{"databaseId":500,"status":"in_progress"}]'
check 'the step passes' switch success holds
check 'leaves it on' [ "$(tail -n 1 "$LOG")" = "$on" ]
check 'says that run decides' contains "$here/out" 'that one decides'

echo 'release.yml is running'
quiet
runs release.yml '[{"databaseId":401,"status":"in_progress"}]'
check 'the step passes' switch success holds
check 'leaves it on' [ "$(tail -n 1 "$LOG")" = "$on" ]

echo 'auto-release.yml is running (it may be about to push a tag)'
quiet
runs auto-release.yml '[{"databaseId":301,"status":"queued"}]'
check 'the step passes' switch success holds
check 'leaves it on' [ "$(tail -n 1 "$LOG")" = "$on" ]
check 'without switching off' lacks "$LOG" "$off"

echo 'release.yml starts while this run switches off'
quiet
echo '[{"databaseId":402,"status":"queued"}]' > "$FIX/starts-on-disable"
check 'the step passes' switch success holds
check 'switches off, then on again' [ "$(grep -xF -e "$off" -e "$on" "$LOG")" = "$off
$on" ]
check 'says why' contains "$here/out" 'A run started while this one switched off'

echo 'the runs cannot be read'
quiet
touch "$FIX/runs-fail"
check 'the step passes' switch success holds
check 'leaves it on' [ "$(tail -n 1 "$LOG")" = "$on" ]

echo 'the network kept the update path check from running'
quiet
check 'the step passes' switch success unchecked
check 'leaves it on, without asking for runs' [ "$(cat "$LOG")" = "$on" ]
check 'says until when' contains "$here/out" 'stays on until a run finds the latest release reaching Firefox'

echo 'this run has just attached the files (the path is checked by the next one)'
quiet
check 'the step passes' switch success ''
check 'leaves it on' [ "$(cat "$LOG")" = "$on" ]

echo 'the run failed'
quiet
check 'the step passes' switch failure holds
check 'leaves it on' [ "$(cat "$LOG")" = "$on" ]

echo 'a newer tag waits for its release'
quiet
check 'the step passes' switch success holds v1.2.4
check 'leaves it on' [ "$(cat "$LOG")" = "$on" ]

echo 'older releases were in the queue (signed by this run, or still pending at AMO)'
quiet
check 'the step passes' switch success holds '' '[{"tag":"v1.2.1","version":"1.2.1","latest":false}]'
check 'leaves it on, for the next run to look again' [ "$(cat "$LOG")" = "$on" ]
check 'says until when' contains "$here/out" 'no release waiting for its files'

echo 'looking at the releases failed, so no queue came'
quiet
check 'the step passes' switch failure '' '' ''
check 'leaves it on' [ "$(cat "$LOG")" = "$on" ]

echo 'GitHub refuses the switch'
quiet
touch "$FIX/put-fails"
check 'the step passes' switch success holds
check 'warns that the next run tries again' contains "$here/out" 'Could not disable this workflow; the next run tries again.'

not() { ! "$@"; }

# trigger: runs auto-release's step for v1.2.3.
trigger() {
  : > "$LOG"
  NEW_TAG=v1.2.3 PATH="$here/bin:$PATH" run_step "$here/trigger.sh" > "$here/out" 2>&1
}

echo 'auto-release starts release.yml'
rm -f "$FIX"/put-fails "$FIX"/run-fails
check 'the step passes' trigger
check 'turning the failsafe on first' [ "$(cat "$LOG")" = "$on
workflow run release.yml --ref v1.2.3" ]

echo 'GitHub refuses to turn the failsafe on'
touch "$FIX/put-fails"
check 'the step passes' trigger
check 'starts release.yml all the same' contains "$LOG" 'workflow run release.yml --ref v1.2.3'
check 'and warns' contains "$here/out" 'release.yml turns it on as well'
rm -f "$FIX/put-fails"

echo 'GitHub refuses to start release.yml'
touch "$FIX/run-fails"
check 'the step fails' not trigger
check 'after three tries' [ "$(grep -c 'workflow run release.yml' "$LOG")" -eq 3 ]
check 'with the failsafe on' [ "$(head -n 1 "$LOG")" = "$on" ]

finish
