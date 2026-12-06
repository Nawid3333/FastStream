#!/usr/bin/env bash
# amo-signing-failsafe.yml:
#   already_reported, which its three "tell the owner" steps ask before opening an issue: an
#   open issue with the title counts, and a closed one when a person closed it; one the
#   workflow closed itself (the problem was gone) does not, so the same thing breaking
#   again is reported again.
#   "Start release.yml again for a tag it did not publish": only the release.yml runs since
#   the tag was made count toward its two restarts, so a tag made again starts afresh; and a
#   run still going when the wait ends is left to finish, never doubled.
#   "Look at the newest tag and the latest release": a latest release that cannot be read
#   stops the run, rather than going on with no tag.
#   "Report this workflow's own failure": one issue, then comments on it.
#   "Fail unless the latest release reaches Firefox": red without the signed xpi or updates.json
#   (AMO refused every upload for six releases while the runs stayed green), or with a broken
#   update path; green when the network only kept the path check from running.
#   "Fetch the signed xpi from AMO, or sign it": a version AMO does not have (every new release,
#   since signing follows publishing) is uploaded; when the upload's wait ends unsigned, AMO is
#   asked once more, so a version in review reads as pending, not as a failed upload.
# gh and git are stubs answering from $FIX; calls are logged to $LOG. So are node (AMO's
# answers, as fetch-amo-signed.mjs's exit codes) and pnpm (sign:amo) for the sign step.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script amo-signing-failsafe.yml 'Define already_reported' > "$here/define.sh" || exit 1
step_script amo-signing-failsafe.yml 'Start release.yml again for a tag it did not publish' > "$here/restart.sh" || exit 1
step_script amo-signing-failsafe.yml 'Look at the newest tag and the latest release' > "$here/look.sh" || exit 1
step_script amo-signing-failsafe.yml "Report this workflow's own failure" > "$here/report.sh" || exit 1
step_script amo-signing-failsafe.yml 'Fail unless the latest release reaches Firefox' > "$here/reaches.sh" || exit 1
step_script amo-signing-failsafe.yml 'Fetch the signed xpi from AMO, or sign it' > "$here/sign.sh" || exit 1

mkdir -p "$here/bin"
cat > "$here/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$LOG"
jqf=''
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[i]}" = --jq ]; then jqf=${args[i + 1]-}; fi
done
case "$1 $2" in
  'issue list') jq -r "$jqf" "$FIX/issues.json" ;;
  'api --paginate')
    n=${3#repos/me/fs/issues/}; n=${n%/events}
    [ -f "$FIX/events-$n.json" ] || { echo 'stub gh: HTTP 502' >&2; exit 1; }
    jq -r "$jqf" "$FIX/events-$n.json" ;;
  'run list') jq -r "$jqf" "$FIX/runs.json" ;;
  'release view')
    # With --json: the latest release, or with a tag that one's assets, from latest.json.
    # A fail-first file makes the first such call fail, as a hiccup of the API would.
    # Without --json: whether a tag has a release; none has.
    case " $* " in
      *' --json '*)
        if [ -f "$FIX/fail-first" ]; then rm "$FIX/fail-first"; echo 'stub gh: HTTP 502' >&2; exit 1; fi
        [ -f "$FIX/latest.json" ] || { echo 'stub gh: release not found' >&2; exit 1; }
        jq -r "$jqf" "$FIX/latest.json" ;;
      *) exit 1 ;;
    esac ;;
  'workflow run') ;;
  'issue create') ;;
  'issue comment') ;;
  *) echo "stub gh: unexpected: $*" >&2; exit 2 ;;
esac
EOF
cat > "$here/bin/git" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  # git tag -l 'v*': the repository's tags.
  tag) cat "$FIX/tags" 2> /dev/null || true ;;
  # git merge-base --is-ancestor <tag> refs/remotes/origin/main: whether the tag is on main;
  # every tag is, but those listed in off-main.
  merge-base) ! grep -qxF -- "$3" "$FIX/off-main" 2> /dev/null ;;
  # git for-each-ref --format='%(creatordate:unix)' refs/tags/<tag>: when the tag was made.
  *) cat "$FIX/tagged" ;;
esac
EOF
printf '#!/usr/bin/env bash\n' > "$here/bin/sleep"
# node tools/fetch-amo-signed.mjs <version> [--wait <minutes>]: exits with the next code in
# $FIX/amo, one a line (0 signed, 3 pending, 4 missing, 5 rejected, 1 error).
cat > "$here/bin/node" <<'STUB'
#!/usr/bin/env bash
printf 'node %s\n' "$*" >> "$LOG"
code=$(head -n 1 "$FIX/amo")
sed -i 1d "$FIX/amo"
exit "$code"
STUB
# pnpm run sign:amo: exits with $FIX/upload's code; 0 leaves a signed xpi, as web-ext does.
cat > "$here/bin/pnpm" <<'STUB'
#!/usr/bin/env bash
printf 'pnpm %s\n' "$*" >> "$LOG"
code=$(cat "$FIX/upload")
if [ "$code" = 0 ]; then mkdir -p web-ext-artifacts && : > web-ext-artifacts/faststream-1.3.82.272.xpi; fi
exit "$code"
STUB
chmod +x "$here/bin/gh" "$here/bin/git" "$here/bin/sleep" "$here/bin/node" "$here/bin/pnpm"

export GITHUB_REPOSITORY=me/fs OWNER=nawid GITHUB_SERVER_URL=https://github.com
fresh() {
  export FIX=$here/fix LOG=$here/fix/log RUNNER_TEMP=$here/fix/tmp
  rm -rf "$FIX"
  mkdir -p "$RUNNER_TEMP"
  : > "$LOG"
}

# reported <title>: already_reported's answer, after the step that defines it ran.
reported() {
  (PATH="$here/bin:$PATH" run_step "$here/define.sh" && PATH="$here/bin:$PATH" bash -c \
    'set -euo pipefail; source "$RUNNER_TEMP/already-reported.sh"; already_reported "$1"' _ "$1") > "$FIX/out" 2>&1
}
not_reported() { ! reported "$1"; }
issue() { # <number> <state> [closed by]
  jq --argjson n "$1" --arg s "$2" '. + [{number: $n, state: $s, title: "Release v1.3.82.49 failed"}]' \
    "$FIX/issues.json" > "$FIX/i.tmp" && mv "$FIX/i.tmp" "$FIX/issues.json"
  if [ -n "${3-}" ]; then
    jq -n --arg who "$3" '[{event: "labeled", actor: {login: "someone"}}, {event: "closed", actor: {login: $who}}]' > "$FIX/events-$1.json"
  fi
}

echo 'no issue with the title'
fresh; echo '[]' > "$FIX/issues.json"
check 'not reported' not_reported 'Release v1.3.82.49 failed'

echo 'an open one'
fresh; echo '[]' > "$FIX/issues.json"; issue 7 OPEN
check 'reported' reported 'Release v1.3.82.49 failed'

echo 'closed by the workflow (the problem was gone): it broke again'
fresh; echo '[]' > "$FIX/issues.json"; issue 7 CLOSED 'github-actions[bot]'
check 'not reported' not_reported 'Release v1.3.82.49 failed'

echo 'closed by the owner: stop telling him'
fresh; echo '[]' > "$FIX/issues.json"; issue 7 CLOSED nawid
check 'reported' reported 'Release v1.3.82.49 failed'

echo 'closed by the workflow once, by the owner later'
fresh; echo '[]' > "$FIX/issues.json"; issue 7 CLOSED 'github-actions[bot]'; issue 9 CLOSED nawid
check 'reported' reported 'Release v1.3.82.49 failed'

echo "who closed it can't be read"
fresh; echo '[]' > "$FIX/issues.json"; issue 7 CLOSED
check 'counts as a person: reported' reported 'Release v1.3.82.49 failed'

# restart <tag age, minutes>: runs the restart step on v1.3.82.49 with $FIX/runs.json.
restart() {
  echo $(( $(date +%s) - $1 * 60 )) > "$FIX/tagged"
  # The job defines already_reported first.
  (PATH="$here/bin:$PATH" run_step "$here/define.sh" &&
    ORPHAN=v1.3.82.49 PATH="$here/bin:$PATH" run_step "$here/restart.sh") > "$FIX/out" 2>&1
}
run_at() { # <minutes ago> <status>: a release.yml run for the tag
  jq --arg t "$(date -u -d "$1 minutes ago" +%Y-%m-%dT%H:%M:%SZ)" --arg s "$2" '. + [{status: $s, createdAt: $t}]' \
    "$FIX/runs.json" > "$FIX/r.tmp" && mv "$FIX/r.tmp" "$FIX/runs.json"
}

echo 'a tag made again: the two failed runs were for the one before'
fresh; echo '[]' > "$FIX/issues.json"; echo '[]' > "$FIX/runs.json"
run_at 300 completed; run_at 290 completed
restart 30
check 'starts release.yml again' contains "$LOG" 'workflow run release.yml --repo me/fs --ref v1.3.82.49'
check 'opens no issue' lacks "$LOG" 'issue create'

echo 'two failed runs since the tag was made'
fresh; echo '[]' > "$FIX/issues.json"; echo '[]' > "$FIX/runs.json"
run_at 20 completed; run_at 10 completed
restart 30
check 'starts nothing more' lacks "$LOG" 'workflow run'
check 'tells the owner' contains "$LOG" 'issue create'

echo 'release.yml still signing when the wait ends (the schedule came during the release)'
fresh; echo '[]' > "$FIX/issues.json"; echo '[]' > "$FIX/runs.json"
run_at 24 in_progress
check 'the step passes' restart 25
check 'says the next run looks again' contains "$FIX/out" 'still running for v1.3.82.49 after 15 minutes'
check 'starts no second release.yml beside it' lacks "$LOG" 'workflow run'
check 'opens no issue' lacks "$LOG" 'issue create'

not() { ! "$@"; }

# look: runs "Look at the newest tag and the latest release"; its status is the test's.
look() {
  export GITHUB_OUTPUT=$FIX/output
  : > "$GITHUB_OUTPUT"
  PATH="$here/bin:$PATH" run_step "$here/look.sh" > "$FIX/out" 2>&1
}
latest() { # <tag>: the latest release, published two hours ago, complete
  jq -n --arg tag "$1" --arg at "$(date -u -d '2 hours ago' +%Y-%m-%dT%H:%M:%SZ)" \
    '{tagName: $tag, publishedAt: $at, assets: [{name: "firefox-github-\($tag).zip"}, {name: "faststream.xpi"}, {name: "updates.json"}]}' \
    > "$FIX/latest.json"
}

echo 'the latest release, complete, and the newest tag is its own'
fresh; latest v1.3.82.57; printf 'v1.3.82.56\nv1.3.82.57\nV1.3.77\n' > "$FIX/tags"
check 'the step passes' look
check 'names the tag' grep -qx 'tag=v1.3.82.57' "$FIX/output"
check 'complete' grep -qx 'complete=true' "$FIX/output"
check 'no orphan' grep -qx 'orphan=' "$FIX/output"

echo 'a newer tag without a release: an orphan, release.yml is started again for it'
fresh; latest v1.3.82.57; printf 'v1.3.82.57\nv1.3.82.58\n' > "$FIX/tags"
check 'the step passes' look
check 'the orphan' grep -qx 'orphan=v1.3.82.58' "$FIX/output"

echo 'a newer tag without a release, not on main: not released'
fresh; latest v1.3.82.57; printf 'v1.3.82.57\nv1.3.82.58\n' > "$FIX/tags"; echo v1.3.82.58 > "$FIX/off-main"
check 'the step passes' look
check 'no orphan' grep -qx 'orphan=' "$FIX/output"
check 'says why' contains "$FIX/out" 'v1.3.82.58 is not on main'

echo 'reading the latest release fails once (the API hiccups), then answers'
fresh; latest v1.3.82.57; printf 'v1.3.82.57\n' > "$FIX/tags"; : > "$FIX/fail-first"
check 'the step fails' not look
check 'with no tag handed on' lacks "$FIX/output" 'tag='

echo 'the latest release reads as no tag'
fresh; latest ''; printf 'v1.3.82.57\n' > "$FIX/tags"
check 'the step fails' not look
check 'says why' contains "$FIX/out" 'no tag or no publication date'
check 'with no tag handed on' lacks "$FIX/output" 'tag='

# reaches <assets, as names> [AMO's answer] [update path]: runs "Fail unless the latest release reaches
# Firefox" on v1.3.82.57 with those assets; its status is the test's.
reaches() {
  jq -n --arg names "$1" '{tagName: "v1.3.82.57", assets: [$names | split(" ")[] | {name: .}]}' > "$FIX/latest.json"
  TAG=v1.3.82.57 SIGN_STATE=${2-} PATH_STATE=${3-} PATH_PREFIX='Update path broken: ' \
    PATH="$here/bin:$PATH" run_step "$here/reaches.sh" > "$FIX/out" 2>&1
}

echo 'the latest release has its signed xpi and updates.json, its path holds'
fresh
check 'the run passes' reaches 'firefox-github-1.3.82.57.zip faststream-1.3.82.57.xpi updates.json' '' holds

echo 'signed and attached by this run (the path is checked by the next one)'
fresh
check 'the run passes' reaches 'firefox-github-1.3.82.57.zip faststream-1.3.82.57.xpi updates.json' signed
check 'says so' contains "$FIX/out" 'checked by the next run'

echo 'AMO refused the upload: no xpi, no updates.json (254-259, 2026-12)'
fresh
check 'the run fails' not reaches 'firefox-github-1.3.82.57.zip native-host.sha256' error
check 'names both' contains "$FIX/out" 'lacks the signed xpi and updates.json'
check "and AMO's answer" contains "$FIX/out" "AMO's answer: error"

echo 'still pending at AMO after the wait'
fresh
check 'the run fails' not reaches 'firefox-github-1.3.82.57.zip' pending
check "says AMO's answer" contains "$FIX/out" "AMO's answer: pending"

echo 'the xpi but no updates.json'
fresh
check 'the run fails' not reaches 'firefox-github-1.3.82.57.zip faststream-1.3.82.57.xpi' signed
check 'names updates.json alone' contains "$FIX/out" 'lacks updates.json,'

echo 'complete, but the update path is broken'
fresh
check 'the run fails' not reaches 'firefox-github-1.3.82.57.zip faststream-1.3.82.57.xpi updates.json' '' broken
check 'points at the issue' contains "$FIX/out" 'Update path broken: v1.3.82.57'

echo 'complete, the network kept the path check from running'
fresh
check 'the run passes' reaches 'firefox-github-1.3.82.57.zip faststream-1.3.82.57.xpi updates.json' '' unchecked

# report <issues.json>: runs "Report this workflow's own failure" against those open issues.
report() {
  echo "$1" > "$FIX/issues.json"
  RUN_URL=https://github.com/me/fs/actions/runs/7 TITLE='Release failsafe failed' \
    PATH="$here/bin:$PATH" run_step "$here/report.sh" > "$FIX/out" 2>&1
}

# sign <AMO's answers> <sign:amo's exit code> [WAIT_MINUTES, 40 as in a run release.yml
# starts]: runs "Fetch the signed xpi from AMO, or sign it" for 1.3.82.272 in an empty
# folder; the state it hands on is in $FIX/output.
sign() {
  tr ' ' '\n' <<< "$1" > "$FIX/amo"
  echo "$2" > "$FIX/upload"
  mkdir -p "$FIX/work"
  (cd "$FIX/work" && VERSION=1.3.82.272 WAIT_MINUTES=${3:-40} GITHUB_OUTPUT="$FIX/output" \
    PATH="$here/bin:$PATH" run_step "$here/sign.sh") > "$FIX/out" 2>&1
}

echo 'a new release: AMO does not have it, the upload is signed'
fresh
check 'the step passes' sign 4 0
check 'uploads it' contains "$LOG" 'pnpm run sign:amo'
check 'hands on signed' contains "$FIX/output" 'state=signed'

echo 'a new release: uploaded, but AMO has not signed it within the wait'
fresh
check 'the step passes' sign '4 3' 1
check 'asks AMO first, then uploads, then waits up to 40 minutes more' \
  [ "$(grep -E '^(node|pnpm) ' "$LOG" | tr '\n' '|')" = \
    'node tools/fetch-amo-signed.mjs 1.3.82.272 --wait 40|pnpm run sign:amo|node tools/fetch-amo-signed.mjs 1.3.82.272 --wait 40|' ]
check 'hands on pending, not error' contains "$FIX/output" 'state=pending'

echo 'the daily run uploads a version AMO does not have, unsigned within the upload'"'"'s wait'
fresh
check 'the step passes' sign '4 3' 1 0
check 'asks AMO again once, without waiting' \
  [ "$(grep -c '^node tools/fetch-amo-signed.mjs 1.3.82.272 --wait 0$' "$LOG")" -eq 2 ]
check 'hands on pending' contains "$FIX/output" 'state=pending'

echo 'a new release: the upload failed, AMO still does not have it'
fresh
check 'the step passes' sign '4 4' 1
check 'hands on error' contains "$FIX/output" 'state=error'

echo 'a new release: AMO rejected the upload'
fresh
check 'the step passes' sign '4 5' 1
check 'hands on rejected' contains "$FIX/output" 'state=rejected'

echo 'a version AMO has, still in review'
fresh
check 'the step passes' sign 3 0
check 'waits for it' contains "$LOG" 'node tools/fetch-amo-signed.mjs 1.3.82.272 --wait 40'
check 'uploads nothing' lacks "$LOG" 'pnpm'
check 'hands on pending' contains "$FIX/output" 'state=pending'

echo 'a version AMO has signed'
fresh
check 'the step passes' sign 0 0
check 'uploads nothing' lacks "$LOG" 'pnpm'
check 'hands on signed' contains "$FIX/output" 'state=signed'

echo 'AMO could not be asked'
fresh
check 'the step passes' sign 1 0
check 'uploads nothing' lacks "$LOG" 'pnpm'
check 'hands on error' contains "$FIX/output" 'state=error'

echo 'the failsafe failed, no issue open'
fresh
check 'the step passes' report '[{"number": 3, "title": "Other"}]'
check 'opens "Release failsafe failed"' contains "$LOG" 'issue create --repo me/fs --title Release failsafe failed'

echo 'the failsafe failed again, its issue open'
fresh
check 'the step passes' report '[{"number": 3, "title": "Other"}, {"number": 12, "title": "Release failsafe failed"}]'
check 'comments on it' contains "$LOG" 'issue comment 12 --repo me/fs'
check 'opens no second one' lacks "$LOG" 'issue create'
check 'names no AMO state it was not given' lacks "$RUNNER_TEMP/comment.md" 'AMO says'

echo 'the failsafe failed again as AMO has not signed the latest release yet'
fresh
export TAG=v1.3.82.269 SIGN_STATE=pending
check 'the step passes' report '[{"number": 12, "title": "Release failsafe failed"}]'
check 'comments on its issue' contains "$LOG" 'issue comment 12 --repo me/fs'
check 'the comment says Mozilla has not signed it yet' \
  contains "$RUNNER_TEMP/comment.md" 'v1.3.82.269: AMO says pending, Mozilla has not signed it yet.'

echo 'the failsafe failed while AMO has not signed the latest release yet, no issue open'
fresh
check 'the step passes' report '[]'
check 'opens "Release failsafe failed"' contains "$LOG" 'issue create --repo me/fs --title Release failsafe failed'
check 'its text says Mozilla has not signed it yet' \
  contains "$RUNNER_TEMP/body.md" 'v1.3.82.269: AMO says pending, Mozilla has not signed it yet.'
check 'and still how to read the run' contains "$RUNNER_TEMP/body.md" 'The run log names the failed command.'
unset TAG SIGN_STATE

finish
