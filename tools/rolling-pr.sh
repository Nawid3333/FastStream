#!/usr/bin/env bash
# A workflow's rolling pull request: files of its run as one commit on main, on a branch rebuilt in place, with CI and
# the dependency review started on it. All through the API, so that the job holds no git credential. For
# security-alerts.yml and indirect-updates.yml.
#
#   tools/rolling-pr.sh <branch> <title> <commit message> <body file> <base sha> <path>=<file>...
#
# <base sha>: the main the files were made on. GH_TOKEN writes contents, pull requests and actions; GH_REPO is set.
# HAD_PR: the number of its pull request when the run began, if there was one.
# Exit 75: main or the branch moved while this ran, and nothing was done.
set -euo pipefail
branch=$1
title=$2
message=$3
body=$4
base=$5
shift 5

# On a newer main the files would undo what was merged since.
stop_if_main_moved() {
  local main
  main=$(gh api "repos/$GH_REPO/commits/main" --jq .sha)
  if [ "$main" != "$base" ]; then
    echo "::warning::main moved while this run ran ($base -> $main): nothing is pushed for $branch."
    exit 75
  fi
}
stop_if_main_moved

# matching-refs answers with an empty list for no branch, so that an error is one.
branch_head() {
  REF="refs/heads/$branch" gh api "repos/$GH_REPO/git/matching-refs/heads/$branch" --jq '[.[] | select(.ref == env.REF)][0].object.sha // empty'
}

number=$(gh pr list --state open --head "$branch" --json number,author,isCrossRepository \
  --jq '[.[] | select(.author.login == "app/github-actions" and (.isCrossRepository | not))][0].number // empty')
if [ -n "${HAD_PR:-}" ] && [ -z "$number" ]; then
  echo "::warning::#$HAD_PR was closed while this run ran: no new one is opened in its place."
  exit 0
fi
head=$(branch_head)
if [ -n "$head" ]; then
  # What a person pushed there is not overwritten, whoever opened its pull request. A merge of main may be theirs, as
  # long as the branch changes no other file than these, which are made anew. A commit past the 250 GitHub lists counts
  # as a person's.
  others=$(OURS=$(printf '%s\n' "${@%%=*}") gh api "repos/$GH_REPO/compare/$base...$head" \
    --jq '(env.OURS | split("\n")) as $ours
      | (.total_commits - (.commits | length))
      + ([.commits[] | select(.author.login != "github-actions[bot]" and (.commit.message | startswith("Merge branch '"'main'"' into ") | not))] | length)
      + ([.files[] | select(.filename | IN($ours[]) | not)] | length)')
  if [ "$others" != 0 ]; then
    echo "::warning::$branch holds changes of someone else: it is left to them."
    exit 0
  fi
fi

entries='[]'
for pair in "$@"; do
  blob=$(jq -cn --rawfile c "${pair#*=}" '{content: $c, encoding: "utf-8"}' | gh api "repos/$GH_REPO/git/blobs" --input - --jq .sha)
  entries=$(jq -c --arg path "${pair%%=*}" --arg sha "$blob" '. + [{path: $path, mode: "100644", type: "blob", sha: $sha}]' <<< "$entries")
done
base_tree=$(gh api "repos/$GH_REPO/git/commits/$base" --jq .tree.sha)
tree=$(jq -cn --argjson entries "$entries" --arg base "$base_tree" '{tree: $entries, base_tree: $base}' |
  gh api "repos/$GH_REPO/git/trees" --input - --jq .sha)

there=
if [ -n "$head" ]; then
  there=$(gh api "repos/$GH_REPO/git/commits/$head" --jq .tree.sha)
fi
# The calls above took seconds.
stop_if_main_moved
if [ "$there" = "$tree" ]; then
  echo "$branch has these files already."
else
  commit=$(jq -cn --arg tree "$tree" --arg parent "$base" --arg m "$message" '{tree: $tree, parents: [$parent], message: $m}' |
    gh api "repos/$GH_REPO/git/commits" --input - --jq .sha)
  repo=$(gh api "repos/$GH_REPO" --jq .node_id)
  # Refused unless the branch is where it was read above (zeros: not there): a push in between is not overwritten.
  # shellcheck disable=SC2016 # GraphQL's own variables
  if ! gh api graphql -f query='mutation($repo: ID!, $name: GitRefname!, $before: GitObjectID!, $after: GitObjectID!) {
    updateRefs(input: {repositoryId: $repo, refUpdates: [{name: $name, beforeOid: $before, afterOid: $after, force: true}]}) { clientMutationId }
  }' -f repo="$repo" -f name="refs/heads/$branch" \
    -f before="${head:-0000000000000000000000000000000000000000}" -f after="$commit" --jq .data > /dev/null; then
    # GitHub also refuses this token a commit whose workflow files are not main's.
    stop_if_main_moved
    now=$(branch_head)
    if [ "$now" != "$head" ]; then
      echo "::warning::$branch moved while this run ran (${head:-none} -> ${now:-none}): nothing is pushed."
      exit 75
    fi
    echo "::error::$branch could not be moved to $commit."
    exit 1
  fi
  head=$commit
fi

if [ -n "$number" ]; then
  gh pr edit "$number" --title "$title" --body-file "$body" > /dev/null
  echo "Updated #$number (head ${head:0:8})."
else
  gh pr create --base main --head "$branch" --title "$title" --body-file "$body"
fi

# A push with the workflow's own token starts nothing, and the pull_request runs of a pull request it opened wait for
# an approval. Each workflow by its own runs: one that could not be started does not keep the other from starting. No
# answer about the runs counts as none: a second run costs less than a missing one. A run counts that is under way ("")
# or has passed or failed, not one that was cancelled or never ran.
failed=
for workflow in ci.yml dependency-review.yml; do
  runs=$(HEAD_SHA="$head" gh run list --workflow "$workflow" --branch "$branch" --limit 20 --json headSha,conclusion \
    --jq '[.[] | select(.headSha == env.HEAD_SHA and (.conclusion | IN("", "success", "neutral", "failure", "timed_out")))] | length') || runs=0
  if [ "$runs" -ne 0 ]; then
    echo "$workflow ran on ${head:0:8} already."
  elif gh workflow run "$workflow" --ref "$branch"; then
    echo "Started $workflow on $branch (head ${head:0:8})."
  else
    failed="$failed $workflow"
  fi
done
if [ -n "$failed" ]; then
  echo "::error::Could not start on $branch:$failed. The next run tries again."
  exit 1
fi
