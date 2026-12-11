#!/usr/bin/env bash
# Runs every workflow script test in this folder (*.test.sh; see lib.sh), and fails if
# any fails. `pnpm run test:workflows`; CI runs it in its workflows job.
#
# Each test has TestSeconds: a hung one fails here, named, with the log kept. The job's
# own time limit cancels the run instead, and auto-release takes a cancelled run on main
# for one cancelled by hand: nothing was released and no one was told.
#
# Side by side, as many at a time as the machine has cores: each test works in a folder of
# its own (mktemp), and one after another they took about 2 minutes on CI, which decided how
# soon main's run after a merge tested in its pull request ended. Each test's output is
# printed whole, in name order, once all have ended.
set -uo pipefail
cd "$(dirname "$0")" || exit 1
TestSeconds=120
slots=$(nproc 2> /dev/null || echo 4)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
tests=(*.test.sh)
# Started largest first (file size, about the number of cases): update-prs-decide.test.sh takes
# most of the time, and started last by name it ran alone after all the others had ended.
mapfile -t by_size < <(ls -S -- *.test.sh)

running=0
for test in "${by_size[@]}"; do
  {
    timeout "$TestSeconds" bash "$test" < /dev/null > "$out/$test.log" 2>&1
    echo $? > "$out/$test.status"
  } &
  running=$((running + 1))
  if [ "$running" -ge "$slots" ]; then
    wait -n
    running=$((running - 1))
  fi
done
wait

failed=()
for test in "${tests[@]}"; do
  echo "== $test"
  cat "$out/$test.log"
  status=$(cat "$out/$test.status" 2> /dev/null || echo 1)
  [ "$status" -eq 124 ] && echo "$test did not end within $TestSeconds s"
  [ "$status" -eq 0 ] || failed+=("$test")
done
if [ ${#failed[@]} -ne 0 ]; then
  echo "Failed: ${failed[*]}"
  exit 1
fi
echo 'All workflow script tests passed.'
