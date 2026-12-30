#!/usr/bin/env bash
# tools/rolling-pr.sh, the rolling pull request of security-alerts.yml and indirect-updates.yml: what it pushes and
# opens, when it keeps its hands off, and that CI and the dependency review each start when no run of their own
# covers the head. gh is stubbed; it logs what would change something.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
script=$(cd "$(dirname "$0")/../.." && pwd)/tools/rolling-pr.sh

mkdir -p "$here/bin"
cat > "$here/bin/gh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
args=("$@")
jqf=. workflow=
for ((i = 0; i < ${#args[@]}; i++)); do
  case "${args[i]}" in --workflow) workflow=${args[i + 1]} ;; --jq) jqf=${args[i + 1]} ;; esac
done
answer() { jq -r "$jqf" <<< "$1"; }
case "$*" in
  "api repos/$GH_REPO/commits/main "*)
    if grep -q '^\["TREE"' "$LOG"; then FX_MAIN=${FX_MAIN_LATE:-$FX_MAIN}; fi
    if [ -e "$LOG.refused" ]; then FX_MAIN=${FX_MAIN_THEN:-$FX_MAIN}; fi
    answer "{\"sha\": \"$FX_MAIN\"}" ;;
  'pr list '*) answer "$FX_PRS" ;;
  "api repos/$GH_REPO/compare/base...$FX_HEAD "*) answer "$FX_COMMITS" ;;
  "api repos/$GH_REPO/git/blobs "*) jq -c '{sha: ("blob of " + .content)}' | jq -r "$jqf" ;;
  "api repos/$GH_REPO/git/trees "*) jq -c '["TREE", .base_tree, (.tree[] | [.path, .sha])]' >> "$LOG"; answer '{"sha": "tree-new"}' ;;
  "api repos/$GH_REPO/git/matching-refs/heads/$BRANCH "*)
    if [ "$FX_HEAD" = error ]; then echo 'HTTP 502' >&2; exit 1; fi
    if [ -e "$LOG.refused" ]; then FX_HEAD=$FX_HEAD_THEN; fi
    other='{"ref": "refs/heads/toolchain/x-2", "object": {"sha": "another"}}'
    if [ -z "$FX_HEAD" ]; then answer "[$other]"; else answer "[$other, {\"ref\": \"refs/heads/$BRANCH\", \"object\": {\"sha\": \"$FX_HEAD\"}}]"; fi ;;
  "api repos/$GH_REPO/git/commits --input"*) jq -c '["COMMIT", .tree, .parents, .message]' >> "$LOG"; answer '{"sha": "commit-new"}' ;;
  "api repos/$GH_REPO/git/commits/base "*) answer '{"tree": {"sha": "tree-base"}}' ;;
  "api repos/$GH_REPO/git/commits/$FX_HEAD "*) answer "{\"tree\": {\"sha\": \"$FX_HEAD_TREE\"}}" ;;
  "api repos/$GH_REPO --jq .node_id") answer '{"node_id": "R_1"}' ;;
  'api graphql '*updateRefs*)
    if [ -n "${FX_HEAD_THEN:-}" ]; then touch "$LOG.refused"; echo 'Something went wrong while executing your query' >&2; exit 1; fi
    echo "REF$(printf '%s\n' "${args[@]}" | sed -n 's/^\(repo\|name\|before\|after\)=/ &/p' | tr -d '\n')" >> "$LOG" ;;
  'pr edit '*|'pr create '*) echo "PR $*" >> "$LOG" ;;
  'run list '*) name=FX_RUNS_${workflow%.yml}; name=${name//-/_}; answer "${!name:-[]}" ;;
  'workflow run '*)
    if [ "$3" = "${FX_REFUSED:-}" ]; then echo 'HTTP 500' >&2; exit 1; fi
    [ "$4 $5" = "--ref $BRANCH" ] || { echo "stub gh: started on $5" >&2; exit 2; }
    echo "START $3" >> "$LOG" ;;
  *) echo "stub gh: unexpected call: $*" >&2; exit 2 ;;
esac
EOS
chmod +x "$here/bin/gh"
printf 'the lockfile' > "$here/lock"
printf 'the workspace' > "$here/ws"

scenario() { # <name> [NAME=value]...
  echo "$1"
  shift
  : > "$here/log"
  rm -f "$here/log.refused"
  (
    export LOG="$here/log" GH_REPO=me/fs BRANCH=toolchain/x PATH="$here/bin:$PATH"
    export FX_MAIN=base FX_PRS='[]' FX_COMMITS='{"total_commits": 0, "commits": [], "files": []}' FX_HEAD='' FX_HEAD_TREE=tree-old
    for pair in "$@"; do export "${pair?}"; done
    bash "$script" "$BRANCH" 'The title' 'the message' body.md base "pnpm-lock.yaml=$here/lock" "pnpm-workspace.yaml=$here/ws"
  ) > "$here/out" 2>&1
  status=$?
  started=$(sed -n 's/^START //p' "$here/log" | sort | tr '\n' ' ')
}
has() { contains "$here/log" "$1"; }
mine='[{"number": 9, "author": {"login": "app/github-actions"}, "isCrossRepository": false}]'
commits() { # <login> <headline> [<file besides the lockfile>...]
  jq -cn --arg who "$1" --arg what "$2" '{total_commits: 2, commits: [{author: {login: "github-actions[bot]"}, commit: {message: "m"}}, {author: (if $who == "" then null else {login: $who} end), commit: {message: $what}}], files: ($ARGS.positional | map({filename: .}))}' --args pnpm-lock.yaml "${@:3}"
}
covers() { printf '[{"headSha": "%s", "conclusion": "%s"}]' "$1" "$2"; }

scenario 'r1 no branch yet'
check 'succeeds' test "$status" -eq 0
check 'each file in its place, on the tree of main' has '["TREE","tree-base",["pnpm-lock.yaml","blob of the lockfile"],["pnpm-workspace.yaml","blob of the workspace"]]'
check 'one commit on main' has '["COMMIT","tree-new",["base"],"the message"]'
check 'a new branch, if there is none still' has 'REF repo=R_1 name=refs/heads/toolchain/x before=0000000000000000000000000000000000000000 after=commit-new'
check 'a new pull request' has 'PR pr create --base main --head toolchain/x --title The title --body-file body.md'
check 'both workflows start' [ "$started" = 'ci.yml dependency-review.yml ' ]

scenario 'r2 an open one with other files' "FX_PRS=$mine" FX_HEAD=head-old
check 'succeeds' test "$status" -eq 0
check 'the branch is moved, from where it was' has 'REF repo=R_1 name=refs/heads/toolchain/x before=head-old after=commit-new'
check 'its text is new' has 'PR pr edit 9 --title The title --body-file body.md'
check 'no second one' lacks "$here/log" 'pr create'

scenario 'r3 an open one with these files, tested' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_TREE=tree-new \
  "FX_RUNS_ci=$(covers head-old success)" "FX_RUNS_dependency_review=$(covers head-old success)"
check 'no commit' lacks "$here/log" COMMIT
check 'its text is new' has 'PR pr edit 9'
check 'nothing starts' [ "$status:$started" = 0: ]

scenario 'r4 main moved' FX_MAIN=newer
check 'nothing happens, and the caller knows' test "$status:$(cat "$here/log")" = 75:
check 'it says so' contains "$here/out" 'main moved while this run ran (base -> newer)'

scenario 'r5 someone pushed to it' "FX_PRS=$mine" FX_HEAD=head-old "FX_COMMITS=$(commits someone 'a fix')"
check 'nothing happens' test "$status:$(cat "$here/log")" = 0:
check 'it says so' contains "$here/out" 'toolchain/x holds changes of someone else'

scenario 'r6 the owner only merged main into it' "FX_PRS=$mine" FX_HEAD=head-old "FX_COMMITS=$(commits someone "Merge branch 'main' into toolchain/x")"
check 'the branch is moved' has 'REF '

scenario 'r6b their merge of main changes another file too' "FX_PRS=$mine" FX_HEAD=head-old "FX_COMMITS=$(commits someone "Merge branch 'main' into toolchain/x" pnpm-workspace.yaml package.json)"
check 'nothing happens' test "$status:$(cat "$here/log")" = 0:

scenario "r7 someone else's pull request, from a branch of that name elsewhere" "FX_PRS=${mine/app\/github-actions/someone}"
check 'one of its own' has 'PR pr create'
scenario 'r7b a pull request from a fork' "FX_PRS=${mine/\"isCrossRepository\": false/\"isCrossRepository\": true}"
check 'one of its own' has 'PR pr create'

scenario 'r8 the dependency review cannot be started' FX_REFUSED=dependency-review.yml
check 'CI starts, and the run fails' [ "$status:$started" = '1:ci.yml ' ]
check 'it names the one that did not' contains "$here/out" 'Could not start on toolchain/x: dependency-review.yml'

scenario 'r9 the next run after that' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_TREE=tree-new "FX_RUNS_ci=$(covers head-old success)"
check 'only the dependency review starts' [ "$status:$started" = '0:dependency-review.yml ' ]

scenario 'r9b the branch moves to a new commit, after runs on the old one' "FX_PRS=$mine" FX_HEAD=head-old "FX_RUNS_ci=$(covers head-old success)" "FX_RUNS_dependency_review=$(covers head-old success)"
check 'both start' [ "$status:$started" = '0:ci.yml dependency-review.yml ' ]

scenario 'r10 runs that wait for an approval, and one of another head' "FX_RUNS_ci=$(covers commit-new action_required)" "FX_RUNS_dependency_review=$(covers older success)"
check 'both start' [ "$status:$started" = '0:ci.yml dependency-review.yml ' ]
scenario 'r10a one that never came to a start, and one under way' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_TREE=tree-new "FX_RUNS_ci=$(covers head-old startup_failure)" "FX_RUNS_dependency_review=$(covers head-old '')"
check 'only the first starts' [ "$status:$started" = '0:ci.yml ' ]
scenario 'r10b a run that was cancelled' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_TREE=tree-new "FX_RUNS_ci=$(covers head-old cancelled)" "FX_RUNS_dependency_review=$(covers head-old success)"
check 'starts again' [ "$status:$started" = '0:ci.yml ' ]

scenario "r11 someone else's pull request with their commits" "FX_PRS=${mine/app\/github-actions/someone}" FX_HEAD=head-old "FX_COMMITS=$(commits someone 'a fix')"
check 'nothing happens' test "$status:$(cat "$here/log")" = 0:

scenario 'r12 no pull request, and a commit GitHub knows no account for' FX_HEAD=head-old "FX_COMMITS=$(commits '' 'a fix')"
check 'nothing happens' test "$status:$(cat "$here/log")" = 0:

scenario 'r13 a branch of its own left without a pull request' FX_HEAD=head-old "FX_COMMITS=$(commits 'github-actions[bot]' m)"
check 'the branch is moved' has 'REF '
check 'a new pull request' has 'PR pr create'

scenario 'r14 GitHub does not say whether there is a branch' FX_HEAD=error
check 'fails, and nothing happens' test "$status:$(cat "$here/log")" = 1:

scenario 'r15 someone pushes while this runs' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_THEN=theirs
check 'the caller knows' test "$status" -eq 75
check 'says that the branch moved' contains "$here/out" 'toolchain/x moved while this run ran (head-old -> theirs)'
check 'the text stays' lacks "$here/log" 'PR pr edit'

scenario 'r15b main moves while the tree is made' "FX_PRS=$mine" FX_HEAD=head-old FX_MAIN_LATE=newer
check 'says that main moved' test "$status" -eq 75
check 'the branch stays' lacks "$here/log" 'REF '

scenario 'r15c the same, and the branch has these files already' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_TREE=tree-new FX_MAIN_LATE=newer
check 'says that main moved' test "$status" -eq 75
check 'the text stays, and nothing starts' [ "$started:$(grep -c 'PR ' "$here/log")" = ':0' ]

scenario 'r16 main moves in the last moment' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_THEN=head-old FX_MAIN_THEN=newer
check 'says that main moved' test "$status" -eq 75

scenario 'r17 GitHub refuses the move, and nobody pushed' "FX_PRS=$mine" FX_HEAD=head-old FX_HEAD_THEN=head-old
check 'fails' test "$status" -eq 1
check 'says so' contains "$here/out" 'toolchain/x could not be moved to commit-new'
check 'the text stays' lacks "$here/log" 'PR pr edit'

scenario 'r18 its pull request was closed while this runs' HAD_PR=9 FX_HEAD=head-old
check 'nothing happens' test "$status:$(cat "$here/log")" = 0:
check 'it says so' contains "$here/out" '#9 was closed while this run ran'

scenario 'r19 its pull request is still open' HAD_PR=9 "FX_PRS=$mine" FX_HEAD=head-old
check 'it is updated' has 'PR pr edit 9'

scenario 'r20 more commits than GitHub lists' "FX_PRS=$mine" FX_HEAD=head-old 'FX_COMMITS={"total_commits": 251, "commits": [], "files": []}'
check 'nothing happens' test "$status:$(cat "$here/log")" = 0:

finish
