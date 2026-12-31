#!/usr/bin/env bash
# tools/refresh-indirect.mjs as indirect-updates.yml runs it: what it asks pnpm for, what it writes for the publish job,
# and that it writes nothing when something is wrong. pnpm is stubbed; its answers are lockfiles of the scenario.
source "$(dirname "$0")/lib.sh"

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
tool=$(cd "$(dirname "$0")/../.." && pwd)/tools/refresh-indirect.mjs

mkdir -p "$here/bin"
cat > "$here/bin/pnpm" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
echo "pnpm $*" >> "$FIX/log"
case $1 in
  update)
    round=$(grep -c '^pnpm update' "$FIX/log")
    cmp -s pnpm-lock.yaml "$FIX/before" || echo "round $round begins with another lockfile" >> "$FIX/log"
    cp package.json "$FIX/asked.json"
    [ -e "$FIX/round$round" ] || { echo 'half' > pnpm-lock.yaml; echo 'ERR_PNPM_META_FETCH_FAIL' >&2; exit 1; }
    # pnpm writes the range package.json names into the lockfile.
    sed 's/specifier: ^1.0.0/specifier: 1.0.0/' "$FIX/round$round" > pnpm-lock.yaml ;;
  install)
    cmp -s package.json "$FIX/package" || echo 'the install sees another package.json' >> "$FIX/log"
    cp pnpm-workspace.yaml "$FIX/asked.yaml"
    cp pnpm-lock.yaml "$FIX/asked.lock"
    exit "${FX_AGE:-0}" ;;
esac
EOS
chmod +x "$here/bin/pnpm"

lock() { # <version of the direct package> <name>@<version>...: a lockfile in which "user" depends on each
  printf "lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      user:\n        specifier: ^1.0.0\n        version: %s\npackages:\n" "$1"
  printf '  %s:\n    resolution: {integrity: sha512-A}\n' "user@$1" "${@:2}"
  printf 'snapshots:\n  user@%s:\n    dependencies:\n' "$1"
  local id
  for id in "${@:2}"; do printf '      %s: %s\n' "${id%@*}" "${id##*@}"; done
  printf '  %s: {}\n' "${@:2}"
}

scenario() { # <name> <lockfile before> <lockfile after each update>...
  echo "$1"
  export FIX="$here/${1%% *}"
  mkdir -p "$FIX/work"
  : > "$FIX/log"
  printf '%s\n' "$2" | tee "$FIX/before" > "$FIX/work/pnpm-lock.yaml"
  local i
  for ((i = 3; i <= $#; i++)); do printf '%s\n' "${!i}" > "$FIX/round$((i - 2))"; done
  echo '{"dependencies": {"unlocked": "1.0.0"}, "devDependencies": {"user": "^1.0.0"}}' | tee "$FIX/package" > "$FIX/work/package.json"
  printf 'overrides:\n  a: ^1.0.0\npatchedDependencies:\n  held@1.0.0: patches/held.patch\nminimumReleaseAge: 0\n' | tee "$FIX/workspace" > "$FIX/work/pnpm-workspace.yaml"
  (cd "$FIX/work" && PATH="$here/bin:$PATH" node "$tool") > "$FIX/out" 2>&1
  status=$?
  result=$FIX/work/result
}
restored() { cmp -s "$FIX/work/pnpm-workspace.yaml" "$FIX/workspace" && cmp -s "$FIX/work/package.json" "$FIX/package"; }
untouched() { restored && cmp -s "$FIX/work/pnpm-lock.yaml" "$FIX/before"; }

scenario 'm1 a package moves' "$(lock 1.0.0 a@1.0.0 b@1.0.0)" "$(lock 1.0.0 a@1.2.0 b@1.0.0)"
check 'succeeds' test "$status" -eq 0
check 'leaves the patched ones, and one of package.json the lockfile gives no version for' contains "$FIX/log" 'Infinity !unlocked !held --config'
check 'asks for the version there is of the others' test "$(jq -c .devDependencies "$FIX/asked.json")" = '{"user":"1.0.0"}'
check 'waits, but takes a younger release where no older one fits' contains "$FIX/log" '--config.minimumReleaseAge=4320 --config.minimumReleaseAgeStrict=false'
check 'the new lockfile, with the ranges of package.json' cmp -s "$result/pnpm-lock.yaml" "$FIX/round1"
check 'what moved' test "$(jq -c . "$result/moved.json")" = '[{"name":"a","from":["1.0.0"],"to":["1.2.0"]}]'
check 'the ages are checked on that lockfile' cmp -s "$FIX/asked.lock" "$FIX/round1"
check 'which pnpm must not change' contains "$FIX/log" 'pnpm install --frozen-lockfile --lockfile-only --ignore-scripts'
check 'with the package.json there was' lacks "$FIX/log" 'another package.json'
check 'with 3 days' contains "$FIX/asked.yaml" 'minimumReleaseAge: 4320'
check 'but for what was there' contains "$FIX/asked.yaml" "  - 'a@1.0.0'"
check 'the new release is not let through' lacks "$FIX/asked.yaml" 'a@1.2.0'
check 'package.json and pnpm-workspace.yaml are as before' restored
check 'pnpm-lock.yaml is the new one' cmp -s "$FIX/work/pnpm-lock.yaml" "$FIX/round1"

scenario 'm2 a young release goes back -> again, with that one let through' "$(lock 1.0.0 a@1.2.0 b@1.0.0)" "$(lock 1.0.0 a@1.1.0 b@1.5.0)" "$(lock 1.0.0 a@1.2.0 b@1.5.0)"
check 'succeeds' test "$status" -eq 0
check 'names it to pnpm' contains "$FIX/log" '--config.minimumReleaseAgeExclude=a@1.2.0'
check 'begins with the lockfile of main' lacks "$FIX/log" 'begins with another lockfile'
check 'the second answer counts' cmp -s "$result/pnpm-lock.yaml" "$FIX/round2"

scenario 'm3 a package of package.json moved' "$(lock 1.0.0 a@1.0.0)" "$(lock 1.1.0 a@1.2.0)"
check 'fails' test "$status" -ne 0
check 'says so' contains "$FIX/out" 'a package of package.json moved'
check 'writes no result' test ! -e "$result"
check 'leaves every file as it was' untouched

FX_AGE=1 scenario 'm4 pnpm refuses the age of a release' "$(lock 1.0.0 a@1.0.0)" "$(lock 1.0.0 a@1.2.0)"
check 'fails' test "$status" -ne 0
check 'says at what' contains "$FIX/out" 'pnpm install failed (exit 1)'
check 'writes no result' test ! -e "$result"
check 'leaves every file as it was' untouched

scenario 'm5 the registry is down' "$(lock 1.0.0 a@1.0.0)"
check 'fails' test "$status" -ne 0
check 'says at what' contains "$FIX/out" 'pnpm update failed (exit 1)'
check 'writes no result' test ! -e "$result"
check 'leaves every file as it was' untouched

finish
