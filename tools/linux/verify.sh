#!/usr/bin/env bash
# Runs CI's Linux checks on a copy of the working tree, as tools/verify-linux.mjs asks.
# Runs as the unprivileged user tools/linux/setup.sh creates.
#
#   verify.sh <repo path> [all|verify|workflows]
#     verify     `pnpm run verify` - CI's verify job
#     workflows  actionlint with shellcheck, zizmor, and the run: scripts' tests
#                (tests/workflows) - CI's workflows job
#     all        both (the default)
set -euo pipefail
# wsl.exe writes stdout and stderr to a redirected file each at its own offset, so one
# overwrites the other; as one stream the log keeps every line.
exec 2>&1

src=${1:?usage: verify.sh <repo path> [all|verify|workflows]}
what=${2:-all}
case "$what" in
  all|verify|workflows) ;;
  *) echo "verify.sh: $what is none of all, verify and workflows"; exit 2 ;;
esac
dst="$HOME/faststream"
mkdir -p "$dst"

# The working tree as it stands, committed or not, without what .gitignore keeps out.
# node_modules (Linux's own) and the pnpm store stay between runs; the e2e fixtures are
# rebuilt every time, as on CI, where each run starts empty.
# --delete-after: deleting during the transfer reads the copy's own, older .gitignore, which
# kept what it ignored. #101 removed the re-encoder and its ignore lines, and the copy's
# generated reencoder/mediabunny.mjs and webm.mjs stayed and failed lint on both distros.
# --delete-excluded: an exclude also protects the copy's matching files from deletion, so a
# generated file ignored in both trees (a recut renames styp-<hash>.mjs) stayed in the copy
# for good and went into every local build. The P rules keep what stays between runs (they
# only protect from deletion; the excludes after them keep the same out of the transfer: a
# worktree's .git is a file naming a Windows folder). They come before the .gitignore merge,
# which names node_modules too (the first match counts). The vendored modules go with the
# rest, as CI has none until build:keep makes them.
# + mp4box.all.d.mts: rsync takes .gitignore's "!" line for no exception.
rsync -a --delete-after --delete-excluded --filter='P .git/' --filter='P node_modules/' \
  --filter='P tests/e2e/fixtures/' --exclude=.git --exclude=node_modules --exclude=tests/e2e/fixtures \
  --filter='+ mp4box.all.d.mts' --filter=':- .gitignore' "$src/" "$dst/"
cd "$dst"
mkdir -p tests/e2e/fixtures
find tests/e2e/fixtures -mindepth 1 -maxdepth 1 ! -name sample.mp4 -exec rm -rf {} +

status=0
if [ "$what" = all ] || [ "$what" = workflows ]; then
  echo "== workflows: actionlint + shellcheck, zizmor, and the run: scripts' tests"
  # actionlint finds the project by its .git, which the copy leaves out.
  [ -d .git ] || git init -q
  actionlint -color || status=1
  # As CI's workflows job runs it next, offline (its online audits ask the GitHub API), with
  # .github/zizmor.yml; findings as text rather than GitHub annotations. It was missing, so a
  # workflow change that only zizmor flags passed here and failed CI (#239).
  zizmor --offline --format plain .github/ || status=1
  # As CI's workflows job does after actionlint; the tests stub gh, so nothing reaches GitHub.
  bash tests/workflows/run.sh || status=1
fi
if [ "$what" = all ] || [ "$what" = verify ]; then
  echo '== verify: pnpm run verify'
  pnpm install --frozen-lockfile
  FIREFOX_BINARY=/opt/firefox/firefox pnpm run verify || status=1
fi
exit "$status"
