#!/usr/bin/env bash
# release.yml's "Start the release failsafe": after every run it starts the failsafe, which
# signs the release. Only a run that published says newer_release=true, the input that lets
# the new failsafe run cancel one still waiting for AMO: after a run that failed before
# publishing, the run waiting may be the latest release's, and its wait must not be lost.
# The failsafe is off between releases and GitHub refuses to start it then, so each try
# turns it on first; so does the run's first step, "Turn the release failsafe on".
# gh is a stub logging its arguments; it fails the first $FAILS calls, and every
# `workflow run` when RUN_FAILS is set.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script release.yml 'Start the release failsafe' > "$here/start.sh" || exit 1
step_script release.yml 'Turn the release failsafe on' > "$here/on.sh" || exit 1

mkdir -p "$here/bin"
cat > "$here/bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$LOG"
calls=$(wc -l < "$LOG")
[ "$calls" -gt "${FAILS:-0}" ] || exit 1
if [ "$1 $2" = 'workflow run' ] && [ -n "${RUN_FAILS:-}" ]; then exit 1; fi
exit 0
STUB
printf '#!/usr/bin/env bash\n' > "$here/bin/sleep"
chmod +x "$here/bin/gh" "$here/bin/sleep"
export GITHUB_REPOSITORY=me/fs LOG=$here/log
enable='api -X PUT repos/me/fs/actions/workflows/amo-signing-failsafe.yml/enable --silent'

# start <publish step's outcome> [failed gh calls]: runs the step; its status is the test's.
start() {
  : > "$LOG"
  PUBLISHED=$1 FAILS=${2:-0} PATH="$here/bin:$PATH" run_step "$here/start.sh" > "$here/out" 2>&1
}

# turn_on [failed gh calls]: runs the first step.
turn_on() {
  : > "$LOG"
  FAILS=${1:-0} PATH="$here/bin:$PATH" run_step "$here/on.sh" > "$here/out" 2>&1
}

echo 'the release was published'
check 'the step passes' start success
check 'turns the failsafe on, then starts it as for a newer release' \
  [ "$(cat "$LOG")" = "$enable
workflow run amo-signing-failsafe.yml --repo me/fs -f newer_release=true" ]

echo 'the run failed before publishing'
check 'the step passes' start failure
check 'starts the failsafe, cancelling nothing' \
  contains "$LOG" 'workflow run amo-signing-failsafe.yml --repo me/fs -f newer_release=false'

echo 'the run stopped before the publish step'
check 'the step passes' start skipped
check 'cancels nothing' contains "$LOG" '-f newer_release=false'

echo 'GitHub refuses the first two tries to turn it on'
check 'the step passes' start success 2
check 'tries three times' [ "$(grep -cxF "$enable" "$LOG")" -eq 3 ]
check 'starts it once it is on' [ "$(grep -c 'workflow run' "$LOG")" -eq 1 ]

echo 'GitHub refuses every try'
check 'the step passes' start success 3
check 'starts nothing while it is not on' lacks "$LOG" 'workflow run'
check 'says when the schedule runs it' contains "$here/out" 'its daily schedule runs it if the first step turned it on'

echo 'it turns on, but GitHub refuses to start it'
export RUN_FAILS=1
check 'the step passes' start success
check 'tries three times' [ "$(grep -c 'workflow run' "$LOG")" -eq 3 ]
unset RUN_FAILS

echo 'the first step'
check 'passes' turn_on
check 'turns the failsafe on, once' [ "$(cat "$LOG")" = "$enable" ]
check 'passes after two refusals' turn_on 2
check 'having tried three times' [ "$(grep -cxF "$enable" "$LOG")" -eq 3 ]
check 'passes when GitHub refuses every try' turn_on 3
check 'and says the last step tries again' contains "$here/out" 'the last step tries again'

finish
