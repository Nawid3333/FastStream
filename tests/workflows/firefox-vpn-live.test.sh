#!/usr/bin/env bash
# firefox-vpn-live.yml: the test step puts the account's sign-in where wdio.vpn.conf.mjs reads
# it (vpnSignIn.mjs, in the temp folder), masks every value in it, and removes it afterwards,
# also when the test fails; with no secret, or a folder already there, it runs nothing. The
# report step closes, comments on or opens the one failure issue. A stub pnpm stands in for the
# e2e run, a stub gh for GitHub.
source "$(dirname "$0")/lib.sh"
root=$(cd "$(dirname "$0")/../.." && pwd)

here=$(mktemp -d)
trap 'rm -rf "$here"' EXIT
vpn_step=$here/vpn.sh
report_step=$here/report.sh
step_script firefox-vpn-live.yml 'Real Firefox VPN' > "$vpn_step" || exit 1
step_script firefox-vpn-live.yml 'Open or close the failure issue' > "$report_step" || exit 1

mkdir -p "$here/bin" "$here/tmp"
# pnpm: records its arguments and a copy of the sign-in it finds; exits $PNPM_EXIT.
cat > "$here/bin/pnpm" <<'EOF'
#!/usr/bin/env bash
echo "$*" >> "$LOG"
[ -f "$SIGNIN_FILE" ] && cp "$SIGNIN_FILE" "$SEEN"
exit "${PNPM_EXIT:-0}"
EOF
# gh: the open issues from $FIX through the real jq; close, comment and create logged to $LOG.
cat > "$here/bin/gh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
jqf=''
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  if [ "${args[i]}" = --jq ]; then jqf=${args[i + 1]-}; fi
done
case "$1 $2" in
  'issue list') jq -r "$jqf" "$FIX" ;;
  'issue close'|'issue comment'|'issue create') echo "$*" >> "$LOG" ;;
  *) echo "stub gh: unexpected $*" >&2; exit 2 ;;
esac
EOF
chmod +x "$here/bin/pnpm" "$here/bin/gh"
export PATH="$here/bin:$PATH" LOG="$here/log" SEEN="$here/seen.json" TMPDIR="$here/tmp"
SIGNIN_FILE=$(cd "$root" && node --input-type=module -e 'import {SIGNIN_FILE} from "./tests/e2e/vpnSignIn.mjs"; console.log(SIGNIN_FILE)')
export SIGNIN_FILE
# As GitHub runs a step: in the checkout.
run_step() {
  (cd "$root" && bash -e "$1")
}
check 'the sign-in goes into the temp folder' [ "$SIGNIN_FILE" = "$TMPDIR/faststream-vpn-account/signedInUser.json" ]

signin='{"version":1,"accountData":{"email":"someone@example.test","sessionToken":"0123456789abcdef","uid":"u0123456789","verified":true,"oauthTokens":{"vpn":{"token":"tok-0123456789"}}}}'
account=$(printf '%s' "$signin" | base64 -w0)

echo "the test step"
: > "$LOG"
rm -f "$SEEN"
ACCOUNT=$account run_step "$vpn_step" > "$here/out" 2>&1
status=$?
check 'passes when the test passes' [ "$status" -eq 0 ]
check 'runs the VPN suite' contains "$LOG" 'run test:vpn'
check 'hands the test the sign-in as it was' [ "$(cat "$SEEN")" = "$signin" ]
check 'masks the session token' contains "$here/out" '::add-mask::0123456789abcdef'
check 'masks the e-mail address' contains "$here/out" '::add-mask::someone@example.test'
check 'masks a nested token' contains "$here/out" '::add-mask::tok-0123456789'
check 'leaves no sign-in behind' [ -z "$(ls -A "$TMPDIR")" ]

: > "$LOG"
ACCOUNT=$account PNPM_EXIT=1 run_step "$vpn_step" > "$here/out" 2>&1
status=$?
check 'fails when the test fails' [ "$status" -ne 0 ]
check 'leaves no sign-in behind after a failure' [ -z "$(ls -A "$TMPDIR")" ]

: > "$LOG"
mkdir "$TMPDIR/faststream-vpn-account"
ACCOUNT=$account run_step "$vpn_step" > "$here/out" 2>&1
status=$?
check 'fails when the sign-in folder is already there' [ "$status" -ne 0 ]
check '... runs no test then' [ ! -s "$LOG" ]
check '... and leaves that folder alone' [ -d "$TMPDIR/faststream-vpn-account" ]
rmdir "$TMPDIR/faststream-vpn-account"

: > "$LOG"
ACCOUNT='' run_step "$vpn_step" > "$here/out" 2>&1
status=$?
check 'fails without the secret' [ "$status" -ne 0 ]
check 'says the secret is missing' contains "$here/out" 'no FIREFOX_VPN_ACCOUNT secret'
check 'runs no test without the secret' [ ! -s "$LOG" ]

echo "the report step"
export TITLE='Firefox VPN live check failed' RUN_URL='https://github.example/run/1' FIX="$here/issues.json"
open='[{"number":7,"title":"Firefox VPN live check failed"},{"number":8,"title":"Something else"}]'
none='[{"number":8,"title":"Something else"}]'
report() {
  printf '%s' "$2" > "$FIX"
  : > "$LOG"
  RESULT=$1 run_step "$report_step" > "$here/out" 2>&1
}
report success "$open"
check 'a clean run closes the open issue' contains "$LOG" 'issue close 7'
report success "$none"
check 'a clean run with no issue does nothing' [ ! -s "$LOG" ]
report failure "$open"
check 'a failure comments on the open issue' contains "$LOG" 'issue comment 7'
check '... and opens no second one' lacks "$LOG" 'issue create'
report failure "$none"
check 'a first failure opens the issue' contains "$LOG" "issue create --title $TITLE"
report cancelled "$open"
check 'a cancelled run does nothing' [ ! -s "$LOG" ]

finish
