#!/usr/bin/env bash
# release.yml's "Start the release failsafe": after every run it starts the failsafe, which
# signs the release. Only a run that published says newer_release=true, the input that lets
# the new failsafe run cancel one still waiting for AMO: after a run that failed before
# publishing, the run waiting may be the latest release's, and its wait must not be lost.
# gh is a stub logging its arguments; it fails the first $FAILS calls.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script release.yml 'Start the release failsafe' > "$here/start.sh" || exit 1

mkdir -p "$here/bin"
cat > "$here/bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$LOG"
calls=$(wc -l < "$LOG")
[ "$calls" -gt "${FAILS:-0}" ]
STUB
printf '#!/usr/bin/env bash\n' > "$here/bin/sleep"
chmod +x "$here/bin/gh" "$here/bin/sleep"
export GITHUB_REPOSITORY=me/fs LOG=$here/log

# start <publish step's outcome> [failed gh calls]: runs the step; its status is the test's.
start() {
  : > "$LOG"
  PUBLISHED=$1 FAILS=${2:-0} PATH="$here/bin:$PATH" run_step "$here/start.sh" > "$here/out" 2>&1
}

echo 'the release was published'
check 'the step passes' start success
check 'starts the failsafe as for a newer release' \
  contains "$LOG" 'workflow run amo-signing-failsafe.yml --repo me/fs -f newer_release=true'

echo 'the run failed before publishing'
check 'the step passes' start failure
check 'starts the failsafe, cancelling nothing' \
  contains "$LOG" 'workflow run amo-signing-failsafe.yml --repo me/fs -f newer_release=false'

echo 'the run stopped before the publish step'
check 'the step passes' start skipped
check 'cancels nothing' contains "$LOG" '-f newer_release=false'

echo 'GitHub refuses the first two tries'
check 'the step passes' start success 2
check 'tries three times' [ "$(grep -c 'workflow run' "$LOG")" -eq 3 ]

echo 'GitHub refuses all three'
check 'the step passes' start success 3
check 'says the schedule runs it' contains "$here/out" 'its daily schedule runs it'

finish
