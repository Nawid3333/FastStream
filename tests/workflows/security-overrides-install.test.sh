#!/usr/bin/env bash
# security-alerts.yml's install job: the workspace its steps leave for "Try the floored install
# and verify the result", and that step with the plan the real planner wrote. The steps before
# it are replayed in the job's own order, as the actions behave on a new runner: a checkout
# empties the workspace first, a download adds the plan at its `path:`. pnpm is stubbed: it
# writes a lockfile, or fails with the scenario's message.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step='Try the floored install and verify the result'
step_script security-alerts.yml "$step" > "$here/try.sh" || exit 1

# The job's checkouts and downloads above that step, a line each: "checkout", or
# "download <artifact> <path>".
awk -v step="$step" '
  function flush() { if (download) print "download", name, path; download = 0; name = ""; path = "" }
  /^  [a-z_-]+:$/ { flush(); job = ($1 == "install:"); next }
  !job { next }
  /^      - / { flush() }
  /^      - uses: actions\/checkout@/ { print "checkout" }
  /^      - uses: actions\/download-artifact@/ { download = 1 }
  index($0, "- name: " step) { exit }
  download && /^          name: / { name = $2 }
  download && /^          path: / { path = $2 }' "$WORKFLOWS_DIR/security-alerts.yml" > "$here/steps"

# lock <name@version[>name@version]>...: a lockfile holding those packages, each with what it depends on.
lock() {
  printf "lockfileVersion: '9.0'\n\npackages:\n\n"
  for p in "$@"; do printf '  %s:\n    resolution: {integrity: sha512-A}\n\n' "${p%>*}"; done
  printf 'snapshots:\n\n'
  for p in "$@"; do
    case $p in
      *'>'*) dep=${p#*>}; printf '  %s:\n    dependencies:\n      %s: %s\n\n' "${p%>*}" "${dep%@*}" "${dep##*@}" ;;
      *) printf '  %s: {}\n\n' "$p" ;;
    esac
  done
}

# main, with the real planner, and the plan check makes on it: floors for minimist (alert 60), which two
# keys send to 1.x, and @scope/tar (alert 61).
repo=$here/repo
bundle=$here/bundle
mkdir -p "$repo/tools" "$bundle"
cp "$(dirname "$0")/../../tools/security-overrides.mjs" "$repo/tools/"
printf 'overrides:\n  adm-zip: ^0.6.1\n  minimist@0: ^1.2.1\n  minimist@1: ^1.2.1\nallowBuilds:\n  esbuild: true\n' > "$repo/pnpm-workspace.yaml"
lock "'@scope/tar@3.0.0'" minimist@1.2.2 other@2.0.0 > "$repo/pnpm-lock.yaml"
git -C "$repo" init -q && git -C "$repo" add -A &&
  git -C "$repo" -c user.name=t -c user.email=t@t commit -q -m main
echo '[{"number": 60, "package": "minimist", "manifest": "pnpm-lock.yaml", "severity": "high", "summary": "A flaw", "range": "< 1.2.3", "patched": "1.2.3"},
  {"number": 61, "package": "@scope/tar", "manifest": "pnpm-lock.yaml", "severity": "low", "summary": "Another", "range": "< 3.0.1", "patched": "3.0.1"}]' > "$here/alerts.json"
(cd "$repo" && node tools/security-overrides.mjs plan "$here/alerts.json" "$bundle") > /dev/null || exit 1
echo '{"number": 0, "head_sha": "", "alerts": []}' > "$bundle/old-pr.json"

mkdir -p "$here/bin"
cat > "$here/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "PNPM [$*]" >> "$LOG"
cp pnpm-workspace.yaml "$FIX/workspace-seen.yaml"
if [ -n "${FX_ERROR:-}" ]; then echo "$FX_ERROR"; exit 1; fi
printf '%s\n' "$FX_LOCK" > pnpm-lock.yaml
EOF
chmod +x "$here/bin/pnpm"

# scenario <name> [NAME=value]...: the job's steps up to and with the try step. FX_LOCK is the
# lockfile pnpm writes, FX_ERROR what it says when it fails.
scenario() {
  echo "$1"
  shift
  export FIX="$here/fix" LOG="$here/fix/log"
  rm -rf "$FIX"
  mkdir -p "$FIX/tmp" "$FIX/work"
  : > "$LOG"
  while read -r action artifact path; do
    case $action in
      checkout) rm -rf "$FIX/work" && git clone -q "$repo" "$FIX/work" ;;
      download)
        [ "$artifact" = plan ] || { echo "no artifact \"$artifact\" in this test" >&2; exit 1; }
        mkdir -p "$FIX/work/$path" && cp "$bundle"/* "$FIX/work/$path/" ;;
    esac
  done < "$here/steps"
  (
    export RUNNER_TEMP="$FIX/tmp" GITHUB_OUTPUT="$FIX/output"
    for kv in "$@"; do export "${kv?}"; done
    cd "$FIX/work" || exit 1
    PATH="$here/bin:$PATH" run_step "$here/try.sh"
  ) > "$FIX/out" 2>&1
  status=$?
  result=$FIX/work/result
}

check 'the job checks out once and downloads the plan once' test "$(sort "$here/steps" | cut -d' ' -f1,2 | xargs)" = 'checkout download plan'

scenario 'i1 the floor resolves -> the result publish pushes' "FX_LOCK=$(lock "'@scope/tar@3.0.1'" minimist@1.2.8 other@2.0.0)"
check 'succeeds' test "$status" -eq 0
check 'finds the plan next to the checkout' lacks "$FIX/out" 'cannot stat'
check 'pnpm sees the floor' contains "$FIX/workspace-seen.yaml" '  minimist@0: ^1.2.3'
check 'under both keys' contains "$FIX/workspace-seen.yaml" '  minimist@1: ^1.2.3'
check 'only the lockfile, no package code' contains "$LOG" 'PNPM [install --lockfile-only --ignore-scripts --no-frozen-lockfile]'
check 'the plan goes along for publish' test -s "$result/plan.json" -a -s "$result/routing.json" -a -s "$result/old-pr.json"
check 'the new lockfile' contains "$result/pnpm-lock.yaml" 'minimist@1.2.8'
check 'the floored workspace file' contains "$result/pnpm-workspace.yaml" '  minimist@1: ^1.2.3'
check 'nothing failed' contains "$result/report.json" '"failed": []'
check 'no failure class' contains "$FIX/output" 'failure_class='

scenario 'i2 no version fits one floor -> its alerts go back, not the other floor'\''s, the job passes' 'FX_ERROR=ERR_PNPM_NO_MATCHING_VERSION No matching version found for minimist@^1.2.3'
check 'succeeds' test "$status" -eq 0
check 'the class' contains "$FIX/output" 'failure_class=deterministic'
check 'the alert, for the demote step' test "$(jq -c '[.failed[] | [.package, .alerts]]' "$result/report.json")" = '[["minimist",[60]],["minimist",[60]]]'
check 'the plan goes along for publish' test -s "$result/plan.json"

scenario 'i2b the same for a scoped package' 'FX_ERROR=ERR_PNPM_NO_MATCHING_VERSION No matching version found for @scope/tar@^3.0.1 while fetching it'
check 'the alert' test "$(jq -c '[.failed[] | [.package, .alerts]]' "$result/report.json")" = '[["@scope/tar",[61]]]'

scenario 'i2c pnpm names a package that is no floor -> every alert goes back' 'FX_ERROR=ERR_PNPM_NO_MATCHING_VERSION No matching version found for deep@^9.0.0'
check 'the class' contains "$FIX/output" 'failure_class=deterministic'
check 'both alerts' test "$(jq -c '[.failed[] | [.package, .alerts]] | sort' "$result/report.json")" = '[["@scope/tar",[61]],["minimist",[60]],["minimist",[60]]]'
# shellcheck disable=SC2016 # backticks are Markdown
check 'the reason names that package' test "$(jq '[.failed[] | select(.reason | contains("no version that fits of `deep`"))] | length' "$result/report.json")" = 3

scenario 'i3 the registry is down -> the job fails, and the next run tries again' 'FX_ERROR=ERR_PNPM_META_FETCH_FAIL request to https://registry.npmjs.org/minimist failed'
check 'fails' test "$status" -ne 0
check 'the class' contains "$FIX/output" 'failure_class=transient'

scenario 'i4 another package moved too -> the job fails' "FX_LOCK=$(lock "'@scope/tar@3.0.1'" minimist@1.2.8 other@2.1.0)"
check 'fails' test "$status" -ne 0
check 'says so' contains "$FIX/out" 'the lockfile changed more than the floored packages and what they depend on: other 2.0.0 -> 2.1.0'
check 'reports nothing publishable' test ! -e "$result/report.json"

# The pull request's text, which publish writes from that result.
step_script security-alerts.yml 'Push the branch and mind the rolling pull request' > "$here/push.sh" || exit 1
{ echo 'set -euo pipefail'; sed -n '/^# The claims table and the floors/,/pr-body.md"$/p' "$here/push.sh"; } > "$here/body.sh"
check 'the part is found' contains "$here/body.sh" 'pr-moved.md'
# And the end of that step, which hands it over.
{ echo 'set -euo pipefail'; sed -n '/^# The fixed title/,$p' "$here/push.sh"; } > "$here/hand-over.sh"
check 'the end is found' contains "$here/hand-over.sh" 'tools/rolling-pr.sh'
hand_over() { # <number of the open pull request, or 0> <exit code of rolling-pr.sh>
  mkdir -p "$FIX/work/tools"
  echo "{\"number\": $1}" > "$FIX/work/plan/old-pr.json"
  printf 'printf "%%s|" "$@" "had $HAD_PR" > ../handed\nexit %s\n' "$2" > "$FIX/work/tools/rolling-pr.sh"
  (cd "$FIX/work" && T="$FIX/tmp" BRANCH=security/overrides run_step "$here/hand-over.sh") > "$FIX/hand-over.out" 2>&1
}
body() { (cd "$FIX/work" && T="$FIX/tmp" ALERTS_URL=https://example.invalid run_step "$here/body.sh") > "$FIX/body.out" 2>&1; }

scenario 'i5 the new release brings a dependency along -> published, and the pull request names it' "FX_LOCK=$(lock "'@scope/tar@3.0.1'" 'minimist@1.2.8>dep@1.0.0' dep@1.0.0 other@2.0.0)"
check 'succeeds' test "$status" -eq 0
check 'its text is written' body
check 'a floor added' contains "$FIX/tmp/pr-body.md" '| `@scope/tar` | `@scope/tar` | add | - | `^3.0.1` |'
check 'one raised' contains "$FIX/tmp/pr-body.md" '| `minimist` | `minimist@0` | raise | ^1.2.1 | `^1.2.3` |'
check 'and its other key' contains "$FIX/tmp/pr-body.md" '| `minimist` | `minimist@1` | raise | ^1.2.1 | `^1.2.3` |'
check 'what moved along' contains "$FIX/tmp/pr-body.md" '| `dep` | (new) | 1.0.0 |'
check 'the alerts it takes' contains "$FIX/tmp/pr-body.md" '<!-- alerts: 60 61 -->'

scenario 'i6 nothing moved along -> no table for it' "FX_LOCK=$(lock "'@scope/tar@3.0.1'" minimist@1.2.8 other@2.0.0)"
check 'its text is written' body
check 'the alerts it takes' contains "$FIX/tmp/pr-body.md" '<!-- alerts: 60 61 -->'
check 'no table' lacks "$FIX/tmp/pr-body.md" 'moved along'
check 'is handed over' hand_over 0 0
check 'the names of the floors, main at the plan, both files' contains "$FIX/handed" "|Security floors: @scope/tar, minimist|$FIX/tmp/pr-body.md|$(jq -r .base_sha "$FIX/work/plan/plan.json")|pnpm-lock.yaml=result/pnpm-lock.yaml|pnpm-workspace.yaml=result/pnpm-workspace.yaml|had |"
check 'which pull request there was' hand_over 7 0
check '(its number)' contains "$FIX/handed" '|had 7|'
check 'main or the branch moved: no failure, tomorrow is another day' hand_over 7 75
check 'any other end is one' eval '! hand_over 7 1'

finish
