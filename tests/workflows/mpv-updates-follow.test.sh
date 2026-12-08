#!/usr/bin/env bash
# mpv-updates.yml follows the build mpv-config pins (the mpv the owner runs), and puts the
# commit CI passed with it onto main by itself, with no pull request (the owner, 2026-12-08).
# It tracked shinchiro's daily builds on its own before, and offered one whose mpv commit
# mpv's own CI had failed (#940), which mpv-config had skipped. This takes the step's
# follow_pin() and land() and runs them: follow_pin() with a stub gh, land() pushing to a
# local repository.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
step_script mpv-updates.yml "Pin mpv-config's build once CI passes with it" > "$here/step.sh" || exit 1
func() { # <name>: that function of the step, from its first line to its closing brace
  awk -v start="^$1\\\\(\\\\) \\\\{" '$0 ~ start { on = 1 } on { print } on && /^\}$/ { exit }' "$here/step.sh"
}
func follow_pin > "$here/follow.sh"
func land > "$here/land.sh"
check 'the step has follow_pin()' contains "$here/follow.sh" 'repos/$FOLLOW/contents/mpv-build.json?ref=main'
check 'the step has land()' contains "$here/land.sh" 'push -q origin "$1:refs/heads/main"'
check 'it reads no shinchiro release to offer' lacks "$here/step.sh" 'releases/latest'
check 'and opens no pull request' lacks "$here/step.sh" 'gh pr create'

# --- follow_pin(): mpv-config's json as "<release> <asset> <sha256>", or a failure.
mkdir -p "$here/bin"
cat > "$here/bin/gh" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  "api -H Accept: application/vnd.github.raw repos/Nawid3333/mpv-config/contents/mpv-build.json?ref=main")
    [ -f "$FIX/follow.json" ] || { echo 'HTTP 502' >&2; exit 1; }
    cat "$FIX/follow.json" ;;
  *) echo "stub gh: unexpected call: $*" >&2; exit 2 ;;
esac
EOF
chmod +x "$here/bin/gh"
export FIX=$here/fix FOLLOW=Nawid3333/mpv-config
mkdir -p "$FIX"
{
  echo 'set -euo pipefail'
  cat "$here/follow.sh"
  echo 'wanted=$(follow_pin)'
  echo 'echo "wanted=$wanted"'
} > "$here/follow-run.sh"
follow() {
  PATH="$here/bin:$PATH" run_step "$here/follow-run.sh" > "$here/out" 2>&1
}
sha=1d73572372f7ffa46f2f30be43a8b1692db13ca90013f2a58d94237dd43f269e
cat > "$FIX/follow.json" <<EOF
{"tag": "20261105", "arch": "x86_64-v3", "asset": "mpv-x86_64-v3-20261105-git-3138fc8eea.7z",
 "url": "https://example.invalid/x.7z", "sha256": "$sha", "upstream_files": {"mpv.exe": "00"}}
EOF
follow
check "mpv-config's pin is read as release, asset and SHA-256" contains "$here/out" "wanted=20261105 mpv-x86_64-v3-20261105-git-3138fc8eea.7z $sha"
echo '{"release": "20261105", "asset": "mpv-x86_64-v3-20261105-git-3138fc8eea.7z", "sha256": "'$sha'"}' > "$FIX/follow.json"
follow && status=0 || status=$?
failed_read() { [ "$status" -ne 0 ] && lacks "$here/out" 'wanted='; }
check 'a json of another shape fails the run, rather than pin half of it' failed_read
echo '{"tag": "20261105", "asset": "mpv-aarch64-20261105-git-3138fc8eea.7z", "sha256": "'$sha'"}' > "$FIX/follow.json"
follow && status=0 || status=$?
check 'so does a build of another kind than CI installs' failed_read
rm "$FIX/follow.json"
follow && status=0 || status=$?
check 'and a json that cannot be read' failed_read

# --- land(): a fast-forward onto main, or nothing when main moved on.
git init -q --bare -b main "$here/remote.git"
git clone -q "$here/remote.git" "$here/clone" 2> /dev/null
cd "$here/clone" || exit 1
git config user.name test
git config user.email test@example.invalid
echo base > file
git add file
git commit -q -m base
git push -q origin main
base=$(git rev-parse HEAD)
git checkout -q -b mpv/20261105
echo pin > pin
git add pin
git commit -q -m pin
commit=$(git rev-parse HEAD)
{
  echo 'set -euo pipefail'
  echo 'authgit() { git "$@"; }'
  cat "$here/land.sh"
  echo 'echo "result=$(land "$1")"'
} > "$here/land-run.sh"
landing() {
  bash -e "$here/land-run.sh" "$commit" > "$here/out" 2>&1
}
landing
check 'a commit CI passed lands on main when main is its parent' contains "$here/out" 'result=landed'
on_main() { [ "$(git -C "$here/remote.git" rev-parse main)" = "$1" ]; }
check 'main is that commit now' on_main "$commit"

# main moved on while CI ran: nothing pushed.
git -C "$here/remote.git" update-ref refs/heads/main "$base"
git checkout -q main
echo other > other
git add other
git commit -q -m 'a change that landed while CI ran'
git push -q origin main
moved=$(git rev-parse HEAD)
landing
check 'with main moved on, it says so' contains "$here/out" 'result=moved'
check 'and main keeps its newer commit' on_main "$moved"

finish
