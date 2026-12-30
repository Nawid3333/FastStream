#!/usr/bin/env bash
# indirect-updates.yml's publish step: the pull request's text, and closing one with nothing left to update. gh and
# tools/rolling-pr.sh (rolling-pr.test.sh) are stubbed.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script indirect-updates.yml 'Open, rebuild or close it' > "$here/step.sh" || exit 1
mkdir -p "$here/bin" "$here/tools" "$here/result"
# shellcheck disable=SC2016 # the stubs' own variables
printf '#!/usr/bin/env bash\necho "gh $*" >> "$LOG"\ncase "$*" in api*) echo "${FX_MAIN:-abc}" ;; "pr view"*) echo "${FX_STATE:-OPEN}" ;; esac\n' > "$here/bin/gh"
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
    export LOG="$here/log" GH_REPO=me/fs NUMBER="${3:-}" HAD_PR="${3:-${FX_HAD:-}}" BRANCH=toolchain/indirect-packages GITHUB_SHA=abc RUN_URL=https://example.invalid/run PATH="$here/bin:$PATH"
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
  check 'what to do about a package that breaks something' contains "$here/body.md" 'in the `overrides` of `pnpm-workspace.yaml` on `main`'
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
check 'starts again' contains "$here/log" 'gh workflow run indirect-updates.yml -f had_pr='

FX_LOCK='the lockfile' scenario 'n4 nothing newer, none open' '[]'
check 'only asks where main is' test "$status:$(cat "$here/log")" = '0:gh api repos/me/fs/commits/main --jq .sha'

FX_LOCK='the lockfile' scenario 'n5 nothing newer, one open' '[]' 9
check 'closes it' contains "$here/log" 'gh pr close 9 --comment'
check 'is done' lacks "$here/log" 'workflow run'

FX_LOCK='the lockfile' FX_MAIN=newer scenario 'n6 main moved before it was closed' '[]' 9
check 'starts again' contains "$here/log" 'gh workflow run indirect-updates.yml'

FX_LOCK='the lockfile' FX_STATE=CLOSED scenario 'n6b it was closed meanwhile' '[]' 9
check 'is left alone' test "$status:$(grep -c 'pr close' "$here/log")" = 0:0

scenario 'n7 no release came or went, but a package gets another one' '[]' 9
check 'is published' contains "$here/log" 'toolchain/indirect-packages|Indirect packages|'
check 'says that no release came or went' contains "$here/body.md" 'Packages with other releases than before: 0<'
check 'says which pull request there was' contains "$here/log" '|had 9|'
check 'closes nothing' lacks "$here/log" 'pr close'

finish
