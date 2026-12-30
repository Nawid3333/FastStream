# How updates reach FastStream

Nothing merges itself (your choice, 2026-10-02): every update arrives as a PR and waits for
your merge. `update-prs.yml` runs after every completed CI run for this repository's
`dependabot/*`, `toolchain/*` and `patched/*` branches and comments
on the PR without a mention and with no one assigned: **ready to merge** once CI is green and its checks hold (only
that bot's commits, only the files that kind of update changes, the dependency review
passed, and the build unchanged when it is not meant to ship), or what to look at before merging, or why CI
failed; red twice, it is parked with a migration issue that says what to do. The comment
says whether your merge releases: an update that ships starts CI on `main` with your merge,
and a green run there releases it to Firefox. None of those comments or issues mentions you
or assigns you (below). The mpv pin comes as one PR that keeps up with
shinchiro's builds. Updates without a PR - a runner image, a new Firefox - are watched by
their own workflows, which stay silent while they pass. Until 2026-10-02 green updates
merged themselves.

## Every update source

| What | How it arrives | What happens on green | What reaches you |
| ---- | -------------- | ---------------------- | ---------------- |
| npm tooling, minor/patch | one grouped Dependabot PR that keeps up, looked for daily (`tooling-minor-and-patch`) | "ready to merge"; your merge releases nothing (the build is unchanged) | the PR |
| npm shipped libraries (fuse.js, mediabunny with @mediabunny/ac3, sortablejs), minor/patch | one grouped Dependabot PR that keeps up, looked for daily (`shipped-minor-and-patch`) | "ready to merge"; your merge starts CI on `main`, and a green run there releases it | the PR; GitHub emails you when CI on `main` fails after your merge |
| npm major | a Dependabot PR of its own | "ready to merge": a tooling major when the build is unchanged; a shipped library's releases after your merge, as for the shipped group | the PR |
| npm packages other packages bring (`package.json` does not name them; Dependabot has no updates for these on npm) | ONE rolling PR, "Indirect packages", from `indirect-updates.yml` (monthly, on the 2nd; by hand any time) on `toolchain/indirect-packages`, changing only `pnpm-lock.yaml`: each at its newest release within the range asked for that is 3 days old. An older major of a package of `package.json` that another one brings (js-yaml 4) moves too. One with a pnpm patch stays. Rebuilt when `main`'s lockfile changes | "ready to merge" when the dependency review passed and the build is unchanged | the PR; closing it skips the month. If one package breaks CI, give it an exact version in `pnpm-workspace.yaml`'s `overrides`, run `pnpm install`, and bring both files to `main` together: an open PR is then rebuilt without it. When only the dependency review was red and passes later, start `update-prs.yml` by hand as its comment says. An issue when the workflow fails |
| GitHub Actions | one grouped Dependabot PR that keeps up (minor/patch), a major on its own, looked for daily | "ready to merge" when it changes only workflow and action files; `update-prs.yml` brings its branch up to date with your token `UPDATE_PRS_TOKEN` (below) | the PR |
| pnpm 12.x | a PR from `toolchain-updates.yml` (daily, 07:00 UTC) on `toolchain/pnpm-<version>`, changing only `packageManager`; one in conflict with `main` is rebuilt on it at the next daily run | "ready to merge" | the PR |
| pnpm next major | a PR from `toolchain-updates.yml` | as for the same major; one that wants the lockfile rewritten fails CI, and the comment says so | the PR |
| Node LTS | a PR from `toolchain-updates.yml` (daily, 07:00 UTC) on `toolchain/node-<major>`, changing `.nvmrc` | "ready to merge" when the build is unchanged | the PR |
| the live suite's player libraries (`tests/e2e/live-specs/player-libraries.json`; CI's `ext-specs/player-qualities.e2e.mjs` and `player-subtitles.e2e.mjs` load them too), new majors included | ONE rolling PR from `toolchain-updates.yml` (daily, 07:00 UTC) on `toolchain/player-libraries`, rebuilt in place when the set changes or it conflicts with `main`: each library at its newest release that fits the ranges they declare on each other (and on our hls.js); the PR names a new major, whose page may need a change. `MAJOR_HOLDS` in `tools/check-toolchain.mjs` keeps a library on its major on purpose (video.js on 8: its 10 on npm holds no player, and Video.js 10 is `@videojs/cdn`, a library of its own); CI and the live suite are started on it | "ready to merge" once CI and the live suite passed on its commit, it changes only that file, its branch holds `main` and the build is unchanged. A failed live suite is named with its run (a public stream may be down): re-run it, and its end decides again. Closing the PR skips that set; the next set comes as a new PR | the PR |
| a hold in `MAJOR_HOLDS` to look at again | the daily run fails when a held line has had no release for a year (`staleAfterDays`), when the pin has passed the hold, or when the hold names a library the file does not pin; the rolling PR goes ahead | decide: drop the hold (the next set takes the major, and its page may need a change), or keep it: bring its reason up to date and, for a line that is quiet on purpose, give it a longer `staleAfterDays` | the failed run's issue |
| uBlock Origin in the dev profile | a PR from `toolchain-updates.yml` (daily, 07:00 UTC) on `toolchain/ublock-origin-<version>`, changing its entry in `tools/setup-dev-profile.mjs` (version, file, SHA-256); the run downloads the file and checks it against AMO's SHA-256 first | "ready to merge" when the build is unchanged; nothing in CI uses the add-on | the PR |
| WSL, on your PC | `update-local.cmd` compares your WSL with WSL's latest release; nothing in the repository changes | nothing to merge: answer Y, and it runs `wsl --update` and `wsl --shutdown` | no e-mail: you see it when you run `update-local.cmd` |
| patched libraries, minor/patch | a PR from `patched-libraries.yml` on `patched/<name>-<version>` with the re-cut patch, CI dispatched on it | "ready to merge"; your merge releases as for the shipped libraries | the PR |
| patched libraries, major | the same (a re-cut that is not clean comes as an issue instead) | as for minor/patch | the PR |
| upstream (Andrews54757/FastStream) | nothing to merge any more: this fork no longer follows upstream (your decision, 2026-10-09). `upstream-watch.yml` (daily) lists upstream's commits you have not reviewed yet, the files each touches and which of them this fork still has, and marks the likely fixes | nothing merges; port a fix by hand if it helps this fork | one issue, "Upstream: N commit(s) to review", updated in place; close it once reviewed |
| mpv build | `mpv-updates.yml` (daily) follows the build mpv-config's main pins, the mpv you run (you choose it there, on its mpv-update PR): CI runs with it on branch `mpv/<release>`, and that commit goes onto main by itself once CI passes | nothing to merge; nothing is released (only CI installs this mpv) | nothing; an issue when CI fails with it, or when the pinned build is gone upstream |
| runner images | `runner-images.yml` runs `ci.yml` on the new image | the run is recorded, so the same image is not retested | nothing; an issue per image on failure |
| actionlint and zizmor images | a PR from `toolchain-updates.yml` (daily, 07:00 UTC) on `toolchain/<image>-<version>`, changing the tag and digest on the FROM line of `.github/actionlint/Dockerfile` or `.github/zizmor/Dockerfile`, which `ci.yml`'s workflows job and the WSL verify read | "ready to merge" when it changes only that file: CI ran every workflow file through the new image | the PR |
| Firefox stable, beta | `firefox-stable.yml` (daily) and `firefox-beta.yml` (Mon, Thu) run the e2e suites on that Firefox | a stable version is recorded as tested, so later days skip it | nothing; an issue on failure, closed by the next green run |
| OpenSubtitles' API (search, sign-in, downloads left) | `opensubtitles-live-check.yml` (Mondays, 06:25 UTC; by hand any time) checks it against the real service with the account in the `OPENSUBTITLES_USERNAME` and `OPENSUBTITLES_PASSWORD` secrets (docs/notes/workflows.md) | nothing | nothing; an issue on failure, closed by the next clean run |
| Firefox VPN, Mozilla's side | `firefox-vpn-live.yml` (Mon, Thu, 05:40 UTC; by hand any time) runs the real Firefox VPN on Stable and Beta with the test account in the `firefox-vpn` environment's `FIREFOX_VPN_ACCOUNT` secret (docs/notes/workflows.md) | nothing | nothing; an issue on failure, closed by the next clean run |
| what a new Firefox changed (APIs, removals, media and WebExtensions fixes) | `firefox-api-watch.yml` (once a quarter, in the first week of January, April, July and October; by hand any time) reads each new Stable release's MDN notes for developers, browser-compat-data, its fixed Bugzilla bugs and the add-ons blog, and keeps what touches the APIs FastStream's code uses | nothing to merge; a release with nothing relevant posts nothing | one issue, "Firefox API Watch: starting with Firefox N": a section per release, a box per finding (priority, confidence, the files that use it, the links); tick what you dealt with, close it when reviewed, and the next quarter's releases with findings open a new one |
| security alerts | a Dependabot alert on the Security tab, and a Dependabot PR that fixes it (the rows above); `security-alerts.yml` (daily) watches for an alert with no such PR | as the PR's row says | GitHub's alert email; for an alert over 6 hours old with no Dependabot PR, an issue per package, "Security alert: <package>", closed once its alerts are fixed on `main` or dismissed |
| security alerts Dependabot cannot fix, when an override floor fixes them | ONE rolling PR from `security-alerts.yml` (daily) on `security/overrides`, "Security fixes: override floors": a floor per package and major in `pnpm-workspace.yaml`'s `overrides` (raised, or added with a comment), and `pnpm-lock.yaml` rewritten for it (`--lockfile-only --ignore-scripts`, in a job with no write token), checked to fix every alert it takes and to move nothing but the floored packages and what their old or new releases depend on, which the PR lists; CI and the dependency review are started on it | "ready to merge" when CI and the dependency review pass and it changes only those two files. An alert it cannot take (no patched version, the fix a new major, a floor `main` has already, a parent-scoped override) gets the issue above, with the reason. Closing the PR unmerged hands its alerts to you as issues | the PR |

A release reaches you as a PR as soon as its source's daily look sees it (your call of
2026-11-09), one from Dependabot 3 days after it came out: its default, which you kept on
2026-12-30. Security updates do not wait. You decide when each update is merged. Green CI cannot see a compromised release - malware passes the tests - and most npm
compromises were found and pulled within hours to days, so a PR that came today is the one to
leave for a few days if you want that margin. The patched libraries are ignored by
Dependabot on purpose: they arrive from `patched-libraries.yml`
(`docs/updating-patched-libraries.md`). The other libraries the extension ships come in the
shipped group, `mediabunny` among them since 2026-09-30 (until then `mp4-muxer`,
which Mediabunny replaced, was held for a last release that crashed; `onnxruntime-web` was
in it until the speech detector went, 2026-10-10). A PR from that group changes the
extension, so CI runs on `main` after its merge and decides the release;
`tests/e2e/specs/modules.e2e.mjs` is what checks Mediabunny, and
`tests/e2e/specs/toolbar-reorder.e2e.mjs` sortablejs (a tool dragged along the player's control
bar, across it and into the "more" menu, saved, and in place in the next player). Mediabunny releases every few days, so expect it in most of them.
A security update Dependabot cannot make itself leaves its alert open with no PR: a
package the lockfile holds at several majors, as brace-expansion was (1.x, 2.x and 5.x,
2026-09-30), fails in its "Dependabot Updates" run, which emails no one. So
`security-alerts.yml` opens the "Security alert: <package>" issue for it, with its alerts
and these steps. `pnpm update <package>` on a branch moves every major to its patched
release within the ranges that ask for it; check `git diff` touches nothing else, and open a PR.
The issue closes itself once none of its alerts is open: GitHub marks an alert fixed once
the fix is on `main`, and a push that changes a lockfile waits up to 10 minutes for that
(the daily run closes it otherwise). Dismissing an alert on the Security tab closes it too.
Closing the issue yourself skips the alerts it lists; a new alert for that package still
opens a new one.
In the table, "ready to merge" means one comment on the PR - CI is green and every check
holds - written without a mention and with no one assigned, so it does not email you. A comment
with the same verdict as the last one is edited in place.

## Your PC

GitHub can't update your PC, so one double-click checks it: `update-local.cmd` in the
repository's root. It compares your tools with what CI uses, by CI's rule, and changes nothing without asking:

- Node.js of the major `.nvmrc` names: whether a newer eligible release is on nodejs.org.
- npm's newest release, and the pnpm version `package.json` pins (inside the repository
  pnpm switches to that one by itself).
- On `main` with nothing uncommitted: how many commits it is behind origin, and whether the
  locked dependencies (`pnpm install --frozen-lockfile`) need a run: only when the lockfile changed
  after the last install.
- The mpv helper: whether the repository's differs from the installed one.

When it finds something out of date it asks "Update these now?", and Y applies all of it
(the same as `tools/update-local.ps1 -Apply`), by the same rule as the check: Node comes as nodejs.org's installer, checked against its
`SHASUMS256.txt` (Windows asks for admin rights; say yes), npm and pnpm install with
scripts off, the pull is `--ff-only` on a clean `main`, and the mpv helper keeps your mpv
and Node paths.

WSL itself is checked too (`pnpm run verify:linux` runs in it): a newer release is
installed with `wsl --update`, then `wsl --shutdown`, which stops every running distro, so
do not answer Y while a `verify:linux` run is going.

It never touches Firefox (it updates itself, and FastStream from the releases), mpv
(`C:\Program Files\mpv` has its own repository and updater) or the Ubuntu releases inside
WSL (`pnpm run verify:linux` updates them). Run the
check whenever you like: it changes nothing, and lists everything out of date with what to
do about it.

## Email

No workflow @mentions or assigns you, so none of them emails you: pull requests and issues
wait in the repository's lists. An issue is opened only for a real problem (a failed run, a
broken Firefox, a security alert...). The daily digest issue was removed on 2026-11-11 (your
wish: not useful, it cluttered the issue list).

Your GitHub settings for no emails from the workflows:

- **Settings > Notifications > System > Actions**: untick Email (keep Web), so failed runs
  of workflows you started or scheduled send none.
- **Settings > Notifications > Dependabot alerts**: untick Email, or pick the weekly email
  digest.
- Unwatch pull requests and issues you were mentioned on before (each one's Unsubscribe
  button), or they keep emailing on every comment until closed.

### CI red on an update PR

CI has already failed twice on the same commit by the time you read this: after a
first failure `update-prs.yml` starts CI once more, in case a test was flaky, and the
comment says it failed twice. (If GitHub refused to start that second run, the comment
reports the one failure.) It holds a table of
each failed job, the step that failed and what that step checks, the last 40 lines
of each failed log, and `main`'s latest CI status; the PR carries the `ci-failed`
label. It mentions no one, so it emails no one.

Failed twice, the new version most likely needs changes to the code here, which no rerun
or rebase brings (your call, 2026-10-20). So the PR is also labelled `hold`, and one issue,
"Migration: <package or group> <version>", carries the same diagnosis and what to do:

- An agent session (or you) changes the code on a branch of its own off `main`,
  `migrate/<name>-<version>`, with a test that pins the new behaviour, and opens a PR for it.
- Once that is merged: if it took the new version itself, Dependabot (or the workflow that
  opened the PR) closes the update PR; otherwise `@dependabot rebase` (**Update branch** for
  a toolchain or patched-library PR) runs CI on it again.
- Meanwhile `@dependabot ignore this major version` parks a Dependabot PR.

The issue closes itself when CI passes on the PR, which also takes off the `hold` label the
workflow set (one you set yourself stays), or when the PR is merged or closed (checked once
a day). Failing twice again edits the same issue.

A run that failed only because GitHub or a download host did not answer (a 5xx on
geckodriver's, mpv's or the npm registry's download, after their own tries) is no failure of
the update: `update-prs.yml` comments that it was an outage, and
`outage-retry.yml` runs CI again on the commit three hours later, up to three times. No
`ci-failed`, no `hold`, no migration issue, and an outage run is no first try. Only when the
third retry meets an outage too, or the retry cannot be started, does the comment ask you to
start CI on the branch by hand once GitHub answers again - still without a mention. A failed job that left no log (a
lost runner) opens no migration issue either; the comment says so.

Or, by hand:

- Push a fix to the branch: the next CI run decides again. A fix you push makes the
  PR yours, so the comment then asks you to look at it even when CI is green.
- Or close the PR. For this repository's own update PRs (toolchain, patched
  libraries) a title is never used twice, so closing skips that version for good.
  For a Dependabot PR, tell Dependabot: `@dependabot ignore this minor version` (or
  `this major version`, `this dependency`). `@dependabot rebase` rebuilds its branch
  on the newest `main`.

### CI green: ready, or look first

"Ready to merge": merge it when you like.
Otherwise the comment names the check the PR failed - a tooling update whose build differs
from the latest release, a file that kind of update does not change, a GitHub
Actions update while `UPDATE_PRS_TOKEN` is missing, the `hold` label - and the PR is
written with no one assigned and no mention. Look
at that, then merge it or close it as above. The comment is edited in place while the PR
keeps waiting, even if the reasons change.

A CI run that was cancelled or skipped decides nothing. The next completed run
does: rerun it from the Actions tab, or push. (The daily toolchain run starts CI on
its own pull requests when their head has no run that decides.)

A pull request a workflow opened - toolchain, patched library - shows
its CI and Dependency review runs as "approval required": GitHub holds the
`pull_request` runs of a pull request its own token opened. You can leave them: the
workflow that opened the pull request starts CI on its branch itself, and that run
decides. For a patched-library PR (it changes `pnpm-lock.yaml`) it
starts `dependency-review.yml` there too, and "Review dependency changes" appears among
the PR's checks; when it did not pass, `update-prs.yml`'s comment names that. A
toolchain PR leaves the lockfile alone.

### An issue from a watcher

Some failures arrive as an issue rather than a red PR: the mpv build, a runner
image, a Firefox version, the upstream watch, a patched library whose patch could
not be cut. (The "Firefox API Watch" review issue is not a failure: it lists what a new
Firefox changed, for you to tick off and close. "Firefox API watch failed" is its failure
issue: a source answering wrongly, or a release whose notes stayed missing for 10 days.)
Each names what failed. The Firefox, runner-image and upstream-watch issues
close themselves on the next green run, a patched-library one when the patch is
cut against that version or newer, a "Security alert" one when its alerts are fixed or
dismissed. If `update-prs.yml`, `toolchain-updates.yml` or `security-alerts.yml` itself
fails, it opens one issue, "Update PRs workflow failed", "Toolchain updates workflow
failed" or "Security alerts workflow failed" ("Update PR watch failed" for its daily watch,
below), while that one is open.

Once a day, `security-alerts.yml` also watches the open update PRs. Dependabot opens no more
PRs for an entry of `.github/dependabot.yml` once it has that entry's
`open-pull-requests-limit` open - not even for a new release - and says nothing. So
"Update pull requests piling up" opens when an entry has its limit minus 2 open, at least 2
(npm 8 of 10, GitHub Actions 3 of 5), or when an update PR
has been red for more than 14 days. It lists them, is updated in place each day, and closes
itself once neither holds. Merge what is ready and close what you will not take; for a red
one, its comment and its "Migration" issue say what to do.

The same daily watch opens "Dependabot update jobs failing" when one of Dependabot's jobs
failed at its last two runs: GitHub emails no one about those, and while one fails nothing in
its directories is updated. Its rows link the failed runs, whose log says why. The issue is
updated each day and closes itself once none fails.

Once a week, `flaky-specs.yml` opens "Flaky e2e specs: week to <date>" when a CI run in
those 7 days had to run a spec file again: a test that failed once and passed on its
retry leaves a green run, so this is the only place it shows up besides that run's
summary. The next week's issue closes it, and so does a week with no retry.

Three more watchers send issues (their details: `docs/notes/workflows.md`):

- **Release failsafe** (`amo-signing-failsafe.yml`, after every release run and once a
  day while a release waits) signs each release on AMO and makes sure it reaches Firefox. Every
  release without `updates.json` waits in its queue until it has its signed xpi, so each one can
  be installed from its release page; one Mozilla rejected says so in its release text and is
  not asked for again. "Release <tag> failed": a version tag got
  no release, and two automatic retries did not help; fix what it reports, then run
  `gh workflow run release.yml --ref <tag>`. "AMO signing incomplete: <tag>": Mozilla rejected
  the version, or had not signed the latest release 24 hours after it was published. "Update path broken:
  <tag>": the way Firefox finds the update, from the `update_url` to the signed xpi, fails
  somewhere; the issue quotes the check's output. Each closes itself at the first run that finds it
  resolved. "Release failsafe failed" is the workflow's own failure; it is also red, with a
  comment on that issue each run, while the latest release lacks its signed xpi or
  `updates.json` (AMO's answer is in the run's error line, e.g. `error` for a refused upload),
  its update path is broken, or signing an older release failed; the next run that passes
  closes it. Between releases the Actions tab shows it as disabled: it turns itself off once
  the latest release reaches Firefox and no release waits for its files, and the next release
  turns it on. To give up on a release it cannot sign, put the line
  `<!-- release failsafe: AMO rejected this version -->` into that release's text.
  So between releases nothing checks the update path; a break shows at the next release.
  To run it by hand then: `gh workflow enable amo-signing-failsafe.yml`, then
  `gh workflow run amo-signing-failsafe.yml`. Turning it off yourself lasts only until the
  next release; to stop releases, turn off Auto release and Release.
- **Real streams** (`live-streams.yml`, Mondays) plays real streams and sites' players.
  "Real streams stop playing (<date>)" means a scheduled run failed; it closes itself once a
  scheduled run passes. A stream or site it uses may just be down: run it again by hand
  (Actions, Real streams, Run workflow) before looking further; the issue says the rest.
- **Keepalive** (`keepalive.yml`, Wednesdays) re-enables the scheduled workflows before
  GitHub disables them after 60 quiet days. "Keepalive failed" does not close itself: close
  it once the workflow runs green again.

A push to `main` is released even when a late run cancelled its CI run (GitHub once
delivered an older push a second time), or when a push landed while
it ran and nothing started CI after it: `auto-release.yml` restarts the run, or starts CI
on `main` itself, and you hear nothing. "CI on main needs a re-run" arrives only when a
third attempt was cancelled too or GitHub refused the re-run: re-run it from the Actions
tab, and the issue closes at the next green CI run on `main`. "Auto release failed" means
such a run was red or its release failed; the issue links the run.

## What update-prs.yml checks before it says "ready to merge"

Nothing merges itself (the owner's choice, 2026-10-02; from 2026-10-01 every kind of update
merged itself once CI was green, and before that the routine ones that ship nothing). The
comment says "ready to merge" only when all of this holds:

- the PR was opened by its bot, targets `main`, is not a draft and has no `hold` label;
- its commits are that bot's, or the merges of `main` this workflow makes when it updates
  the branch;
- it changes only what that kind of update changes: `package.json` and `pnpm-lock.yaml`
  (Dependabot npm; for pnpm, only the `packageManager` line); `.nvmrc` (Node); workflow and action files (GitHub
  Actions); the two Dockerfiles (actionlint, zizmor); a re-cut's files (patched libraries);
- its dependency review passed;
- an update not meant to ship (tooling, toolchain, workflows): CI's build of the
  extension is file-for-file the latest release's, the version number aside, so it releases
  nothing. A shipped library or a patched library is meant to ship: CI
  then runs on `main` and a green run releases;
- last: the PR is mergeable and the branch contains the newest `main`, so what you merge is
  what CI tested; if it does not, the workflow runs GitHub's update-branch, CI starts again
  and that run decides, at most 3 times.

The `hold` label the workflow sets on a PR that failed twice (with its "Migration" issue,
above) comes off again when CI passes on it; a `hold` you set stays until you take it off.

Your merge is a push of yours, so CI runs on `main` after it, and a green run releases what
ships (auto-release.yml); GitHub emails you when that run fails. A red `main` releases
nothing, and nothing is reverted on its own. `main` carries a ruleset that blocks
force-pushes and deletion only, with no required checks.

## Moving Node by hand

`.nvmrc` is the one place the Node major is named. Every workflow's setup-node
reads it (`node-version-file: .nvmrc`, with `check-latest`), and so does
`tools/linux/setup.sh`, which keeps the WSL verify on the same major as CI. A
Node update is therefore a one-file change: the toolchain workflow's
`GITHUB_TOKEN` may not push changes to `.github/workflows/*`, and
`tests/unit/checkToolchain.test.mjs` fails if a workflow names its own
`node-version` or a setup-node step lacks `node-version-file: .nvmrc`.

- Edit `.nvmrc`, run `pnpm run verify` and `pnpm run verify:linux` (the same two
  halves CI runs), then push. `toolchain-updates.yml` runs on a push to `main` that
  touches `.nvmrc` or `package.json`, and closes any open PR the project has
  just reached.
- Or run the Toolchain updates workflow (Actions, Run workflow), which opens the
  PR on `toolchain/node-<major>` for a newer LTS major, with CI on it; it waits
  for your merge.

## Pinning a new tool

A version written down somewhere needs something that updates it, or it stays on that
version and nobody hears. `tests/unit/checkToolchain.test.mjs` fails for an action or an
image pinned in a form Dependabot does not update, a version typed into a workflow, a second lockfile, and
an override that names neither a major nor whose dependency it is:

- An action, in a workflow or in a composite action under `.github/actions/<name>/`:
  pinned to its commit, with the version as a comment (`uses: owner/repo@<sha> # v1.2.3`).
  Dependabot's github-actions entry watches `/` (which means `.github/workflows` only) and
  `/.github/actions/*`.
- A container image: not a `docker://` line in a workflow, but a
  `FROM <image>:<x.y.z>@sha256:<digest>` line in `.github/<name>/Dockerfile`, with an entry in
  `IMAGES` in `tools/check-toolchain.mjs` (image, registry, token endpoint) (and a branch pattern in `update-prs.yml`); the
  workflow reads the line from there, as `ci.yml` does with `.github/actionlint/Dockerfile`.
- Node only in `.nvmrc`, pnpm only in `package.json`'s `packageManager`, npm packages in
  `package.json` and `pnpm-lock.yaml`, mpv in `.github/mpv-build.json`: each has its
  updater in the table above.
- An override in `pnpm-workspace.yaml` only for what a package's own range keeps out, such as a security fix in the
  next major. Within the range, the lockfile holds the fix and `indirect-updates.yml` keeps moving it.

Moved only by hand, on purpose: Mozilla's signing keys (`FENIX_CERT_SHA256` in `android.yml`, `mozilla_key` in
`tools/linux/setup.sh`), where another key must stop the run; the emulator's Android (`api-level` in `android.yml`); the oldest
Firefox supported (`strict_min_version` in `build.mjs`); and `cheerio-select` and `css-select`, whose patches go with the
cheerio that no longer needs them: pnpm then stops at a patch nothing uses, and the pull request or the monthly run is red.

## Vendored files

One file the extension ships comes from another project without a package manager:
`vendored-updates.yml` (daily) watches it.

- **vtt.js** (`chrome/player/modules/vtt.mjs`, from dash.js): a dash.js release that changes
  the file opens an issue, "vtt.js changed in dash.js <tag>". Move the tag in
  `tools/verify-vtt.mjs` and run `pnpm run verify:vtt`, which says where FastStream's changes
  no longer apply.

The issue closes itself once the pin reaches the release; a newer release closes the older one.
If the workflow itself fails, it opens "Vendored updates workflow failed (vtt.js)".
(Until 2026-10-22 it also watched StreamSaver.js for `StreamSaver.mjs`, whose body is now
FastStream's own: an upstream change had nothing to port.)

## Quiet upstreams: what stays, and why

Checked on 2026-10-24: every direct dependency's newest release, its npm deprecation, and its
source repository (archived or not, last commit, open issues). Everything not named here is
current and actively maintained. Look again when one of these changes.

- **gif.js** (shipped: the loop menu's GIF): no release since 0.2.0 (2016), no commit since
  2019. It stays. Its input is only the player's own canvas, so its state carries no security
  risk, and no maintained encoder makes GIFs as close to the video. Measured on two 1-second
  scenes of Tears of Steel (30 frames, 1280x534), one thread each. PSNR is of the decoded GIF
  (omggif) against the frames; higher is closer to the video:

  | Encoder | ms per frame | Size | PSNR |
  |---|---|---|---|
  | gif.js 0.2.0 (as the player sets it: quality 4, no dither) | 215 / 275 | 9.7 / 9.6 MB | 42.7 / 36.7 dB |
  | gifenc 1.0.3 | 20 / 110 | 6.7 / 8.1 MB | 39.3 / 34.9 dB |
  | modern-gif 2.1.0 | 101 / 176 | 6.4 / 5.1 MB | 40.7 / 32.3 dB |

  - gifenc is the most used encoder (about 390,000 downloads a week). It is faster and
    smaller, but it loses 1.8-3.4 dB, and it has had no release since 2021 either.
  - modern-gif is the only active one, with one maintainer and about 7,000 downloads a week.
    It uses one palette for every frame, and on the colourful scene it loses 4.4 dB.
- **Coloris** (shipped: the subtitle colour fields): its last release was 2025-06, but its
  maintainer still answers issues (2025-11, 2026-09). It is finished, not abandoned. Firefox's
  own `<input type="color">` has no alpha channel, which the subtitle colours need.
- **eslint 9.39.4**, inside addons-linter (`web-ext lint`): npm marks it unsupported.
  addons-linter pins it exactly, so that it lints as addons.mozilla.org does, and its
  maintainers have turned eslint 10 down since 2026-06. An override would make our lint differ
  from AMO's. FastStream's own eslint is 10.
- **whatwg-encoding** (deprecated, its repository archived): gone since 2026-10-24.
  - The override `encoding-sniffer@0: ^1.0.2` in `pnpm-workspace.yaml` brings in the release
    that uses @exodus/bytes instead. cheerio's own main branch made the same move.
  - Before and after: addons-linter printed the same, and cheerio decoded 7 encodings the same.
- **The live suite's players**: plyr and vidstack are deprecated (security fixes only;
  vidstack's until January 2028), and DPlayer's last release is from 2023. They stay as long
  as sites run them: their pages check FastStream against what sites use, and nothing of
  theirs ships. Video.js 10, which replaces both, has pages of its own.

## A token for workflow updates

GitHub's own token in a workflow may not push a change to a workflow file, so bringing
Dependabot's GitHub Actions PRs up to date with `main` needs one of yours. `update-prs.yml`
uses it only for that (it merges nothing); nothing else sees it, and it never runs the PR's
code. Without it the comment asks you to use **Update branch** on such a PR yourself.

1. On GitHub: your picture, **Settings**, **Developer settings**, **Personal access tokens**,
   **Fine-grained tokens**, **Generate new token**.
2. Name it `FastStream update-prs`. Expiration: the longest offered (GitHub emails you a week
   before it runs out; an expired token fails `update-prs.yml`, which opens an issue).
3. **Repository access**: Only select repositories, `Nawid3333/FastStream`.
4. **Permissions**, Repository permissions: **Contents**, **Pull requests** and **Workflows**,
   each Read and write. (Metadata: read-only is added by itself.)
5. **Generate token**, and copy it.
6. In the repository: **Settings**, **Environments**, **update-prs**, under
   **Environment secrets** **Add Secret**. Name `UPDATE_PRS_TOKEN`, paste the token,
   **Add secret**. (Not a repository secret: see "Secrets in environments" below.)

An Actions update changes nothing the extension ships, so your merge of one releases
nothing.

## Secrets in environments

The three secrets that can do harm live in GitHub Environments, not as repository secrets
(#163, 2026-10-03): `AMO_API_KEY` and `AMO_API_SECRET` (they sign and publish the add-on) in
**release**, which only `main` may use (tags `v*` too until 2026-12-06, when signing moved from
`release.yml`, which runs on the tag, to the failsafe), and `UPDATE_PRS_TOKEN` in
**update-prs**, which only `main` may use. A workflow file on any other branch - an upstream
sync's, a pull request's - runs with this repository's token but cannot read them: GitHub
hands a job an environment's secrets only when the job names that environment and its
branch or tag is allowed there. The release failsafe and `update-prs.yml` name
them (`environment:` with `deployment: false`, so no deployment is recorded);
`tests/unit/workflowSecrets.test.mjs` fails for a job that reads one of these secrets
without its environment.

To set them up (or check them): **Settings**, **Environments**. (A workflow run that names
an environment that does not exist creates it, with no rules and no secrets: if `release`
or `update-prs` is listed already, click it instead of **New environment**.)

1. **New environment**, name `release`, **Configure environment**. In the **Deployment
   branches** dropdown pick **Selected branches and tags**. **Add deployment branch or tag
   rule**: Ref type **Branch**, name pattern `main`, **Add rule**. Leave reviewers and wait
   timer off.
2. Under **Environment secrets**, **Add Secret** twice: `AMO_API_KEY` (AMO's "JWT issuer")
   and `AMO_API_SECRET` (its "JWT secret"), with the same values as before. GitHub never
   shows a secret again: if you no longer have them, make new credentials on AMO's API key
   page, https://addons.mozilla.org/developers/addon/api/key/ (the old ones stop working).
3. **New environment**, name `update-prs`, **Configure environment**. **Selected branches
   and tags**, one rule: Ref type **Branch**, `main`. Under **Environment secrets** add
   `UPDATE_PRS_TOKEN`: a new token, made as in "A token for workflow updates" above, or the
   old one's **Regenerate token** on GitHub's token page.
4. Then **Settings**, **Secrets and variables**, **Actions**, **Repository secrets**: delete
   `AMO_API_KEY`, `AMO_API_SECRET` and `UPDATE_PRS_TOKEN` there. Until they are deleted, any
   branch's workflow can still read those copies.

**firefox-vpn** (2026-12-10, main only) holds `FIREFOX_VPN_ACCOUNT`: the sign-in of the Mozilla
account kept for `firefox-vpn-live.yml`, a test account with nothing else in it and Sync off.
To renew it, when the check's run says "the test account is signed out":

1. Start Firefox with the profile kept for it, not your own: `firefox.exe -no-remote
   -new-instance -profile "%LOCALAPPDATA%\FastStreamTest\vpn-ci-profile"`. Sign in to the test
   account through the VPN button in the toolbar (the accounts website signs in only itself), and
   close Firefox.
2. In the repository's folder, in PowerShell:
   `[Convert]::ToBase64String([IO.File]::ReadAllBytes("$env:LOCALAPPDATA\FastStreamTest\vpn-ci-profile\signedInUser.json")) | gh secret set FIREFOX_VPN_ACCOUNT --env firefox-vpn -R Nawid3333/FastStream`
3. Run **Firefox VPN live check** by hand (Actions, **Run workflow**).

If the secret may have leaked, change the test account's password at accounts.firefox.com first:
that ends every sign-in, the copies too.

## Nothing personal (the privacy guard)

The repository is public, its history, branch names, pull requests and Actions logs too.
`tools/privacy-check.mjs` keeps out user folder paths, private claude.ai links, e-mail
addresses (but noreply and public ones), identities that are not a GitHub noreply address,
and the words of a private list: real name, user and PC names, private paths, and titles of
what you watch and the sites you watch them on.

- **Before a commit and a push**, in every clone that ran `pnpm install` (its `prepare` sets
  `core.hooksPath .githooks`), with the clone's own `.git/info/private-words` (one word per
  line, never committed). A deliberate exception: `--no-verify`.
- **In CI**, `privacy.yml` on every pull request and push to `main`: every tracked file, the
  new commits and the branch name, with the `PRIVATE_WORDS` repository secret (**Settings**,
  **Secrets and variables**, **Actions**). Its log names the file, line and rule, never the
  text. A fork's or Dependabot's pull request gets no secret: the words are not checked
  there, and the run says so.

A new word goes into both lists, and into mpv-config's pair as well: the two repositories
keep the same list. Nothing checks a pull request's or an issue's own text: write it the
same way.
