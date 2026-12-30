#!/usr/bin/env bash
# indirect-updates.yml: the publish step (the pull request's text, closing one with nothing left to update, starting
# again), and the job that looks for an open one. gh and tools/rolling-pr.sh (rolling-pr.test.sh) are stubbed.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script indirect-updates.yml 'Open, rebuild or close it' > "$here/step.sh" || exit 1
mkdir -p "$here/bin" "$here/tools" "$here/result"
# shellcheck disable=SC2016 # the stubs' own variables
printf '#!/usr/bin/env bash\necho "gh $*" >> "$LOG"\ncase "$1 $2" in "$FX_DOWN"*) echo "HTTP 502" >&2; exit 1 ;; api*) echo "${FX_MAIN:-abc}" ;; "pr view") echo "${FX_STATE:-OPEN}" ;; esac\n' > "$here/bin/gh"
# shellcheck disable=SC2016
printf 'printf "%%s|" "$@" "had $HAD_PR" >> "$LOG"\nexit "${FX_EXIT:-0}"\n' > "$here/tools/rolling-pr.sh"
chmod +x "$here/bin/gh"

scenario() { # <name> <moved.json> [<open pull request>]
  echo "$1"
  : > "$here/log"
  rm -f "$here/body.md"
  printf '%s\n' "$2" > "$here/result/moved.json"
  echo 'the lockfile' > "$here/pnpm-lock.yaml"
  echo "${FX_LOCK:-another lockfile}" > "$here/result/pnpm-lock.yaml"
  (
    export FX_DOWN="${FX_DOWN:-none}" LOG="$here/log" GH_REPO=me/fs NUMBER="${3:-}" HAD_PR="${3:-${FX_HAD:-}}" BRANCH=toolchain/indirect-packages GITHUB_SHA=abc RUN_URL=https://example.invalid/run PATH="$here/bin:$PATH"
    cd "$here" && run_step "$here/step.sh"
  ) > "$here/out" 2>&1
  status=$?
}

scenario 'n1 packages moved' '[{"name": "a", "from": ["1.0.0", "2.0.0"], "to": ["2.0.1"]}, {"name": "sax", "from": ["1.6.1"], "to": ["2.0.1"]},
  {"name": "@s/new", "from": [], "to": ["1.0.0"]}, {"name": "old", "from": ["1.0.0"], "to": []}]'
check 'succeeds' test "$status" -eq 0
check 'hands over the lockfile, on this commit' test "$(cat "$here/log")" = 'toolchain/indirect-packages|Indirect packages|build(deps): refresh the indirect packages|body.md|abc|pnpm-lock.yaml=result/pnpm-lock.yaml|had |'
# shellcheck disable=SC2016 # backticks are Markdown
{
  check 'a package' contains "$here/body.md" '| `a` | 1.0.0, 2.0.0 | 2.0.1 |'
  check 'a new major' contains "$here/body.md" '| `sax` | 1.6.1 | 2.0.1 (new major) |'
  check 'one that is new' contains "$here/body.md" '| `@s/new` | (new) | 1.0.0 |'
  check 'one that is gone' contains "$here/body.md" '| `old` | 1.0.0 | (gone) |'
  check 'how old a release is' contains "$here/body.md" 'at least 3 days old'
  check 'what to do about a package that breaks something' contains "$here/body.md" 'in the `overrides` of `pnpm-workspace.yaml`, run `pnpm install`, and bring that file and `pnpm-lock.yaml` to `main` together'
  check 'what closing it does' contains "$here/body.md" 'Closing it skips this month'
  check 'the run' contains "$here/body.md" 'https://example.invalid/run'
}

one='[{"name": "a", "from": ["1.0.0"], "to": ["1.0.1"]}]'
FX_EXIT=75 scenario 'n2 main moved meanwhile' "$one" 9
check 'starts again, and says which pull request there was' contains "$here/log" 'gh workflow run indirect-updates.yml -f had_pr=9'
check 'is no failure' test "$status" -eq 0

FX_EXIT=1 scenario 'n3 the publishing failed' "$one"
check 'fails' test "$status" -eq 1
check 'does not start again' lacks "$here/log" 'workflow run'

FX_LOCK='the lockfile' FX_MAIN=newer scenario 'n4b nothing newer, none open, and main moved' '[]'
check 'starts again' grep -qxF 'gh workflow run indirect-updates.yml -f had_pr=' "$here/log"

FX_LOCK='the lockfile' FX_DOWN=api scenario 'n4c GitHub does not say where main is' '[]'
check 'fails, and does not start again' test "$status:$(grep -c 'workflow run' "$here/log")" = 1:0

FX_LOCK='the lockfile' FX_DOWN='pr view' scenario 'n4d nor whether the pull request is open' '[]' 9
check 'fails, and closes nothing' test "$status:$(grep -c 'pr close' "$here/log")" = 1:0

FX_LOCK='the lockfile' scenario 'n4 nothing newer, none open' '[]'
check 'only asks where main is' test "$status:$(cat "$here/log")" = '0:gh api repos/me/fs/commits/main --jq .sha'

FX_LOCK='the lockfile' scenario 'n5 nothing newer, one open' '[]' 9
check 'closes it' contains "$here/log" 'gh pr close 9 --comment'
check 'is done' lacks "$here/log" 'workflow run'

FX_LOCK='the lockfile' FX_MAIN=newer scenario 'n6 main moved before it was closed' '[]' 9
check 'starts again, free to open a new one' grep -qxF 'gh workflow run indirect-updates.yml -f had_pr=' "$here/log"

FX_LOCK='the lockfile' FX_STATE=CLOSED scenario 'n6b it was closed meanwhile' '[]' 9
check 'is left alone' test "$status:$(grep -c 'pr close' "$here/log")" = 0:0

scenario 'n7 no release came or went, but a package gets another one' '[]' 9
check 'is published' contains "$here/log" 'toolchain/indirect-packages|Indirect packages|'
check 'says that no release came or went' contains "$here/body.md" 'Packages with other releases than before: 0<'
check 'says which pull request there was' contains "$here/log" '|had 9|'
check 'closes nothing' lacks "$here/log" 'pr close'

# The first job: which pull request is open.
step_script indirect-updates.yml 'Find it' > "$here/look.sh" || exit 1
cat > "$here/bin/gh" <<'EOS'
#!/usr/bin/env bash
case "$*" in "pr list --state open --head toolchain/indirect-packages --json number,author,isCrossRepository --jq "*) ;; *) echo "stub gh: $*" >&2; exit 2 ;; esac
[ "$FX_PRS" != error ] || { echo 'HTTP 502' >&2; exit 1; }
jq -r "${*: -1}" <<< "$FX_PRS"
EOS
look() { # <name> <the pull requests GitHub lists>
  echo "$1"
  : > "$here/output"
  FX_PRS=$2 BRANCH=toolchain/indirect-packages GITHUB_OUTPUT="$here/output" PATH="$here/bin:$PATH" run_step "$here/look.sh" > "$here/out" 2>&1
  status=$?
}
ours='{"number": 9, "author": {"login": "app/github-actions"}, "isCrossRepository": false}'
look 'l1 its own' "[$ours]"
check 'its number' test "$status:$(cat "$here/output")" = 0:number=9
look "l2 someone else's, and one from a fork" "[${ours/app\/github-actions/someone}, ${ours/false/true}]"
check 'none' test "$status:$(cat "$here/output")" = 0:number=
look 'l3 none' '[]'
check 'none' test "$status:$(cat "$here/output")" = 0:number=
look 'l4 GitHub does not answer' error
check 'fails, rather than none' test "$status:$(cat "$here/output")" = 1:

finish
