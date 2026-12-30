# Workflows

> Why the code in this area is as it is. A date on an entry is when it was learned; where
> the code and its tests say otherwise, they win. A section named in quotes may be in
> another file: [README.md](README.md) lists every section.

## Workflows

- **`ci.yml`** runs what `pnpm run verify` runs (including `test:pbm` and,
  since 2026-09-25, `verify:vtt` - it had been red for three days when nothing ran it -
  and since 2026-09-30 `verify:fsaunpack`, which starts fsaunpack's express test server; `verify:ort` left the chain on 2026-09-30 with the
  custom ONNX Runtime wasm it stamped, `verify:vad` and `verify:knob` on 2026-10-10 with
  the speech detector and the audio settings), plus a
  `workflows` job: actionlint with its
  bundled shellcheck over every workflow.
- **`pnpm run check` before every push** (2026-12-30, `tools/check.mjs`): the build, then side by side what else
  CI's "Lint, test and build" job runs, and its workflow checks in WSL: a minute on the owner's PC, where `verify`
  takes most of an hour. Five of the twelve red CI runs before it (`gh run list --workflow ci.yml --status failure
  --limit 12` that day, their failed steps) failed on types or a unit test, which it runs. `--e2e` then runs the
  browser specs the branch changed, except those that open mpv or whose suite has a run of its own (live sites, an
  account). `tests/unit/check.test.mjs` fails when CI's "Lint, test and build" job gets a step it lacks.
  Everything running at once is on purpose: the unit tests meet a busy machine, as on GitHub. What that showed:
  - Tests that compared the clock with a limit. A pause of GitHub's runner turned main red (run 52776286249; a
    simulated pause of 31 ms gives that failure). `tests/unit/helpers/quickly.mjs` measures CPU time instead, at least
    four times below each limit; ESLint refuses `expect(performance.now() - start).toBeLess...` in unit tests. vitest's
    own limit is 60 s: 5 s, its default, ended a test that takes 0.5 s.
  - `updateLocal.test.mjs` took 292 s on GitHub's Windows runner (run 52776286249), and 21 s once the script sees only
    the three modules it uses (run 52840537426): with no module analysis cache, PowerShell reads every module there is.
  - `keep-buffer-ways-back.e2e.mjs` allowed half of the parts to be fetched again, and how many are is the machine's
    speed: 23 of 42 on GitHub's runner (run 52780777148). A player that does not use the kept data fetches all, which
    is the limit now.
  - `update-prs-decide.test.sh` took 75 s in WSL on the owner's PC; its 159 scenarios run side by side now: 16 s. One
    of them had never run since it was written, as it was not in the list at the end: the test finds its scenarios
    itself now.
- **All of it here, the way CI runs it** (2026-09-25; PR #20 passed locally
  and failed on CI). The e2e fixtures are built with the machine's ffmpeg: CI's has
  libx264, a local LGPL build only libopenh264, and only libx264 makes B-frames. The
  fixtures no longer depend on that (the DASH and HLS ones are encoded with `-bf 0
  -sc_threshold 0`; the B-frame one is copied from `sample.mp4`). It takes both
  halves of CI: `pnpm run verify` (Windows), and **`pnpm run verify:linux`**,
  which runs CI's Linux verify job and its workflows job (actionlint, zizmor, and the `run:`
  scripts' tests in `tests/workflows`) in WSL, on the newest Ubuntu release GitHub offers,
  read from the runner image table `runner-images.yml` reads, so it follows GitHub; a release
  WSL lacks is installed. The one `ubuntu-latest` gives until it moves there (24.04, rolled
  out to 26.04 Oct 19 - Nov 19 2026) is CI's on every push and no longer a second local
  distro (the owner, 2026-10-24); `--distro Ubuntu-24.04` runs it here when a failure there
  needs reproducing. Every run first brings the distro up to
  date, as a freshly built runner image is: `tools/linux/setup.sh` runs apt update +
  full-upgrade, installs the newest release of the Node major `.nvmrc` names
  (so it moves with CI) with the `packageManager` pnpm through its npm (not corepack, which
  Node 25+ lacks; Node 26 also needs apt's libatomic1, #238), and the current stable Firefox
  (its SHA-512 from the SHA512SUMS Mozilla's release key signs, the key pinned by fingerprint
  in setup.sh, #248; Node's sum is still only from nodejs.org itself), apt ffmpeg
  with libx264, and the actionlint and shellcheck binaries out of the image digest
  `.github/actionlint/Dockerfile` pins (apt's shellcheck is 0.9.0 on 24.04, the image's 0.11.0),
  and zizmor's out of the one `.github/zizmor/Dockerfile` pins (#239). Then
  `tools/linux/verify.sh` runs on a copy of the working tree with fresh fixtures. wsl.exe
  writes stdout and stderr to a redirected file at separate offsets, one over the other,
  so both scripts merge them. The Windows build of actionlint hangs driving shellcheck on
  some scripts; use the Linux one. On CI, `-latest` picks the OS release and GitHub
  rebuilds each image about weekly; what the tests use is fetched fresh every run: ffmpeg
  (apt-get update + install), Firefox `latest`, and Node from `.nvmrc` in every workflow
  (`node-version-file: .nvmrc`, `check-latest` - without it setup-node took the image's
  cached 22.23.2 two days after 22.23.3).
  CI does not apt-upgrade the whole image: minutes per run, for packages the tests do not
  touch. For CI's Windows encoder, delete everything in `tests/e2e/fixtures/` except
  `sample.mp4` and run `pnpm run verify` with a GPL ffmpeg first on `PATH` (on this
  machine: winget's `Gyan.FFmpeg`, gyan.dev 9.0.2 full; Chocolatey gives the Windows
  runner the same version as the essentials build, both with libx264).
- **`auto-release.yml`** only acts on a CI run that was a `push` to this repository's
  `main`. Before, `branches: [main]` matched a fork PR's branch named `main` too, and the
  job would have checked out that commit with a write token, pushed it and released it.
  When `main` has moved past the commit while CI ran, it stops with a notice (2026-09-28):
  the later push's run releases both, and pushing the bump would only be refused.
- **Main's CI after a merge already tested in its pull request** (2026-10-24, his choice:
  measured on #558/#559, the push run on main took ~8 minutes and the release waited for it).
  `ci.yml`'s first job, `tested-in-pr`, runs only on a push to main by CI itself. It answers
  skip=yes only when all of this holds:
  - the commit is a squash merge (one parent) of a pull request of this repository into main;
  - its tree is the tree of that pull request's last commit;
  - main's commit before it is an ancestor of that last commit (`compare ... behind_by` 0),
    so the merge the pull request's run tested is that last commit itself;
  - that commit has a green `ci.yml` run on `pull_request` from the last 24 hours (6 until
    2026-12-11: update pull requests are merged 9 to 20 h after their run, and 3 of 23 pushes in
    four days ran every e2e job again for that alone; a new Firefox or runner image has full
    runs of its own, `firefox-stable.yml` and `runner-images.yml`).
  Then the e2e jobs and the Windows unit tests are skipped. The workflow lint and `verify` still
  run, and verify's `faststream-bundles` is what auto-release compares and releases from, so
  `auto-release.yml` is unchanged: it still releases from a green push run on main. Any failed
  look, or anything else, is skip=no and runs everything; the e2e jobs' and unit-windows' `if:
  !cancelled() && ... != 'yes'` also runs them when the job is skipped (a pull request's run, a
  dispatch, runner-images.yml's call) or fails. What is no longer done on such a push: the same
  tree's e2e suites a second time, minutes later, on a runner fetched anew.
  `tests/workflows/ci-tested-in-pr.test.sh` covers each condition; runner-images.yml's calls grant
  `pull-requests: read`, which GitHub requires of a caller even for a job that is skipped there.
- **Two ways `main`'s changes went unreleased with no one told** (fixed 2026-09-30).
  (1) A late CI run can cancel the run of `main`'s newest commit: on 2026-09-29 GitHub
  delivered the push of 3b74403c a second time, after `main` had moved to 477bcd59;
  through `ci.yml`'s `cancel-in-progress` that run cancelled 477bcd59's, went green, and was
  rightly not released, being behind `main`. 477bcd59 had no run and no release until it
  was re-run by hand. `auto-release.yml`'s `restart-cancelled-ci` job now runs after every
  CI push run on `main`: it finds the newest commit on `main` with a CI run, back to the
  last release bump, and re-runs that run when it was cancelled and a CI run on `main`
  started after it did. A run cancelled by hand is left alone; after a third cancelled
  attempt, or when GitHub refuses the re-run, the issue "CI on main needs a re-run" goes to
  the owner. Since 2026-10-21 no later run cancels a run on `main`: `ci.yml` cancels only a
  pull request's older run, and any other run has a concurrency group of its own (a
  cancelled run shows on its commit as a red X, which the owner read as a failure). (2) A push by `GITHUB_TOKEN` starts no CI (`mpv-updates.yml`'s pin is such a push again since 2026-12-08; until 2026-10-02 `mpv-updates.yml`'s
  pin and `update-prs.yml`'s merges were such pushes), so one landing while CI ran on a commit left that commit's
  run seeing `main` moved on, to a commit whose run never comes. "Is this commit still
  main's newest?" now waits a minute for a later commit's CI run on `main` and, with none,
  starts CI on `main` by dispatch (a release bump after the commit means it is released).
  Both kinds of run are `GITHUB_TOKEN`'s and send no `workflow_run`: `ci.yml`'s
  `release-hand-off` job starts `auto-release.yml` by `workflow_dispatch` with the run's
  id and commit, whatever the run concluded, and "Which CI run?" waits for it to end and
  checks it as the job condition checks the event. A red one, a failed release, or a
  hand-off GitHub refuses opens "Auto release failed", since no one is emailed for a run
  the token started; a failed release on the `workflow_run` path too, since no failed run
  there has shown that it emails the pusher (2026-09-30). The hand-off takes a run either
  of whose actors is the token: the owner's re-run of such a run keeps the token as its
  actor and sends no `workflow_run` either (CI run 36618653582, attempt 2), and released
  nothing while only the triggering actor was checked. With Auto release turned off by the
  owner (its state `disabled_manually`: Release, Auto release and Release failsafe were, from
  2026-11-15, while main is polished before the next release), the hand-off says so in the
  run's summary and starts nothing: GitHub refuses a disabled workflow, and every such run
  opened "Auto release failed" (`release-hand-off.test.sh`). Disabled by GitHub for inactivity,
  it is still reported. Each failure issue here and in the
  other workflows' "Report this workflow's own failure" is one issue while it is open, and
  a failure while it is open adds a comment with its run's link (before, it was dropped).
  The concurrency group is per commit, at job level: a workflow-wide
  group keeps one pending run and cancels it when another arrives, which could have
  dropped the newest commit's release behind a stale one's. The three scripts ran against
  a fake `gh` in WSL, 47 cases, each of eight mutations caught, and a GLM review before they
  went in. Not covered: a push GitHub never delivers.
- **`release.yml`** checks the tag against `package.json` and `chrome/manifest.json` before
  building, and runs lint + unit tests (a hand-cut tag reaches it without CI). Since
  2026-12-06 it does not sign: it publishes at once, without the AMO keys, and the failsafe
  signs (see "Signing follows publishing" in build-and-release.md). Only
  lowercase `v` tags: the 106 capital-`V` tags in the repository are upstream's, copied at
  the fork. Run again for a tag that has a release, it replaces the files. Its last step,
  whatever happened, starts the failsafe. Since 2026-11-13 it also refuses a tag whose
  commit is not on `main` ("Check the tag is on main", before the install and the build; `tests/workflows/release-provenance.test.sh`): `auto-release.yml` pushes `main` and
  the tag together and `tools/cut-release.mjs` runs on `main`, so only a tag cut on a branch
  by mistake stops there. The check is in the tag's own copy of the file, so it guards
  against mistakes only; the failsafe below runs `main`'s copy, and a tag ruleset (only the
  owner and the workflows create `v*` tags) would close the rest (an owner question).
  Since 2026-11-17 a new release's text starts with how to install it
  (`.github/release-notes.md`, then GitHub's generated list of changes): the page offers four
  files, and the unsigned zip read as the add-on (the owner: people thought a special Firefox
  was needed). A release run again keeps its text (`gh release upload`).
  `releaseInstallNotes.test.mjs` pins the flag and the file's points, the Firefox floor read
  from `build.mjs`.
- **`amo-signing-failsafe.yml`** ("Release failsafe"; after every release run, and once a
  day while a release waits: off in between, see build-and-release.md): signs each release (since 2026-12-06; before, it completed one whose signing in
  `release.yml` did not finish), and since 2026-12-07 every older one still without
  `updates.json` as well (a queue, one job a release), re-runs one that did not
  publish, checks the update path; see "AMO signing no longer depends on a timer", "Every
  release gets its signed xpi" and "Every release is checked to reach Firefox" in
  build-and-release.md. Three jobs: `look` (the queue, the restart, the path; no AMO keys),
  `sign` (a matrix over the queue, two at a time; the only job with the `release` environment)
  and `finish` (red or green, the issue, the daily switch). Since 2026-12-07 the next green
  run closes "Release failsafe failed" (#916 stayed open after the run that signed 271: it
  was only ever opened and commented on). Since 2026-11-13: a newest tag not on
  `main` is not started again (a warning), and a latest release whose tag is not on `main`
  is neither built nor signed (the run fails, which opens "Release failsafe failed"); the
  repository token is given to each step that calls `gh`, not to the job, so the tag's
  install and build (`geckodriver`'s and `esbuild`'s install scripts) never see it
  (`tests/unit/workflowSecrets.test.mjs` fails for a token in the env of a job that holds
  the AMO keys, or of its install or build step). Since 2026-12-04 its last step ("Fail unless
  the latest release reaches Firefox") makes the run red while the latest release lacks its
  signed xpi or `updates.json`, or its update path is broken: AMO refused every upload from
  1.3.82.254 to 259 (a new distribution agreement to accept) and every run was green.
- **`live-streams.yml`** (Mondays; 2026-09-28): `pnpm run test:live` on Linux and Windows,
  one issue while it fails. Also on a PR that changes the live suite or the e2e setup, and on
  the player libraries' rolling update PR (dispatched there; 2026-10-24), where a last job,
  hand-off, starts `update-prs.yml` again with the CI run on the same commit once that run
  passed: CI does not play the libraries, and `update-prs.yml` calls that PR ready only once
  the live suite passed on its commit too (`always()`: a failed or timed-out run is decided on
  as well; a cancelled one is started again only while its commit has fewer than two).
- **`.github/actions/e2e-setup`** (2026-09-28): ffmpeg, the e2e port reservation and the
  Firefox to test (`firefox-version`, exported as `FIREFOX_BINARY`), for every e2e job - the
  four copies differed already. Each download (Chocolatey, apt, Mozilla) is retried before
  the job fails. A change to it runs Firefox Beta and the live suite on the PR. Since
  2026-10-03 also `sample.mp4` from the Actions cache, keyed on its pinned SHA-256 and
  checked like a download (`tests/e2e/mp4FixtureCli.mjs`, #256), and on Linux a PulseAudio
  null sink as Firefox's sound device (`PULSE_SERVER`, `E2E_SOUND_SINK`; #265). The
  Windows runner has no audio endpoint. Its scripts: `tests/workflows/e2e-setup.test.sh`,
  `tests/unit/e2eSetupAction.test.mjs`.
- **Artifacts** (2026-09-28): `faststream-bundles` is kept 7 days (auto-release reads it
  minutes after the run; the 90-day default had piled up 57 copies, 469 MB), failure logs
  30 days.
- **`toolchain-updates.yml`** (daily, 07:00 UTC, Mondays only until 2026-11-09; a push to `main` touching
  `.nvmrc`/`package.json` only closes) + `tools/check-toolchain.mjs`: a pull request
  per update, "Toolchain update: <name> <version>", on `toolchain/node-<major>` or
  `toolchain/pnpm-<version>`, with CI started on the branch by `gh workflow run ci.yml`
  (a `GITHUB_TOKEN` push starts no workflow). A newer Node LTS major changes `.nvmrc`
  and waits for the owner's merge (nothing merges itself since 2026-10-02).
  `.nvmrc` is the one place the Node major is named, so a
  Node update is a one-file change: the toolchain workflow's `GITHUB_TOKEN` may not
  push changes to `.github/workflows/*`. `tests/unit/checkToolchain.test.mjs` fails
  if a workflow names its own `node-version` or a setup-node step lacks
  `node-version-file: .nvmrc`. pnpm's newest release of the pinned major
  changes `packageManager` in `package.json` and nothing else, and waits
  for the owner's merge. Nothing from npm runs in that job, beside its write token: CI
  installs the lockfile unchanged with the new pnpm (`--frozen-lockfile`), so one that
  wants it rewritten fails CI and reaches the owner. A newer pnpm major comes
  the same way. pnpm 12 came by hand on 2026-10-11, with `pmOnFail: ignore` in
  pnpm-workspace.yaml: pnpm's own version switching wrote a first lockfile document that
  hides every dependency from GitHub's dependency graph (dependabot-core#15904), and
  without it pnpm-lock.yaml stays one document, byte for byte what pnpm 11 wrote.
  A title is never used twice (issue or PR, open or closed): closing one skips that
  version for good. An open PR closes itself when the project reaches that version,
  or when a newer one on the same track gets its own PR (on a push, which raises
  nothing, only an open one counts: `--close-only`). The daily run also rebuilds on
  `main` an open one `main` has moved into conflict with (the two pnpm tracks change
  the same line) when all its commits are the bot's, rebuilt on a freshly fetched
  `main`, and starts CI on one whose head has no run that decides (a lost dispatch, or
  only cancelled runs). Only the bot's own titles and pull requests count (author
  `github-actions[bot]`, never a fork's): anyone's PR with such a title neither blocks
  an update nor is closed or rebuilt; `patched-libraries.yml` filters the same way. A
  failed run opens one issue "Toolchain updates workflow failed". Node 24 was skipped on
  purpose (issue #11 closed); Node 26 arrives as a PR when it becomes LTS (late
  October 2026). uBlock Origin, which `tools/setup-dev-profile.mjs` puts into the
  developer's Firefox profile (2026-10-24; Dependabot cannot see an add-on pin): AMO's
  newest public listed release, on `toolchain/ublock-origin-<version>`,
  changing only its entry there. Nothing in CI downloads the add-on, so the run downloads
  the file and checks it against AMO's SHA-256 before it pushes; a mismatch is a red run
  and no pull request. The download is tried again, 15 s, 30 s and 1 min apart, when AMO
  does not answer, answers 408, 429 or 5xx, or the transfer breaks off (a warning in the log
  for each), as `e2e-setup`'s geckodriver fetch does; a 404 is not. curl's own `--retry`
  was not enough: it leaves out a TLS handshake AMO cut off (curl exit 35), which turned the
  daily run red once (#791, 2026-11-21). The plan's output carries every track (`updates`), so an open one
  that conflicts with `main` is rebuilt with its file, or left for the plan to replace
  when a newer release is out. The player libraries the live suite plays, and CI's quality and
  subtitle specs (`ext-specs/player-qualities.e2e.mjs`, `player-subtitles.e2e.mjs`) with local files
  (`tests/e2e/live-specs/player-libraries.json`; 2026-10-24; a Dependabot entry for that
  folder was ruled out, since Dependabot's npm fetcher takes `pnpm-lock.yaml` and
  `pnpm-workspace.yaml` from a parent folder when the folder has none) come as ONE rolling PR,
  "Toolchain update: player libraries" on `toolchain/player-libraries`, rebuilt in place on
  `main` when the set changes or it conflicts with `main`: each library at its newest release
  that fits the ranges they declare on each other and on the repository's
  hls.js (`playerTargets()`: xgplayer-hls asks for its exact xgplayer, hls-video-element for a
  custom-media-element), a new major included since 2026-10-24 (until then an issue, "Player
  libraries: newer majors", listed them for a decision by hand: "everything gets handled by
  workflows", the owner). The PR names a new major, since its page may need a change, and the
  live suite shows whether it does. `MAJOR_HOLDS` keeps a library below a version on purpose,
  with its reason: video.js below 9, because video.js 10 on npm holds no player, only errors
  pointing to Video.js 10 (`@videojs/cdn`, pinned and played as a library of its own). A hold
  stands while the held line gets releases: the run fails once its newest is older than
  `staleAfterDays` (a year), or once the pin has passed it. The PR's body marks its set;
  closed unmerged by hand, that set is skipped (this workflow's own close takes the marker out
  first). CI and the live suite are started on each new head. The tracks' decision logic is `plan()` in
  `tools/check-toolchain.mjs`, the players' set `playerTargets()` beside it, both unit-tested. Dependencies stay pinned by the lockfile on purpose (patches, AMO
  reproducibility); Dependabot's grouped PRs, looked for daily, are how they move: npm minor/patch is split into `shipped-minor-and-patch`
  (fuse.js, mediabunny, sortablejs - the unpatched libraries
  `tools/sync-vendor.mjs` copies into the extension) and `tooling-minor-and-patch`
  (everything else), so a tooling update is not held back by a shipped one;
  `update-prs.yml` reports on both when CI has run; the owner merges (the shipped one then
  releases, see below).
- **`update-prs.yml`** (2026-09-29) runs after every completed CI run (`workflow_run`;
  for a run a workflow's token started, which sends none, `ci.yml`'s hand-off starts it by
  `workflow_dispatch`, and opens "Update PRs hand-off failed" when GitHub refuses all three
  tries) for this repository's `dependabot/*`, `toolchain/*` and `patched/*` branches
  (`sync/upstream` too until 2026-10-09), and never checks out PR code. One decision per
  branch at a time, by a concurrency group on the job (since 2026-11-13; before, on the
  workflow, where the runs whose job is skipped queued too and could cancel a pending
  decision, as `auto-release.yml` found). `gh pr list --head`
  lists a fork's pull request from a branch of the same name too: it
  drops those (`isCrossRepository`, #169; `tests/unit/workflowGh.test.mjs`
  fails for a `--head` list that does not ask). CI red: CI is started once more
  on the same commit, and that run decides (a new run, not a re-run: a re-run by this
  workflow's token would reach no workflow when it ends); not when CI already failed on
  that commit (an earlier run, or this run was re-run by hand), and when GitHub refuses
  to start it, this run decides. Still red, one comment on the PR
  without a mention and with no one assigned (since 2026-11-09) names
  the failed job, step and what the step checks, the last 40 lines of each failed
  log and `main`'s latest CI status, and the PR is labelled `ci-failed`. CI green:
  **nothing merges itself** (the owner's choice, 2026-10-02; from 2026-10-01 every kind
  did). One comment, no mention, no assignment: "ready to merge" for any kind (Dependabot
  npm, GitHub Actions, the actionlint/zizmor images, toolchain Node and pnpm,
  patched libraries) when it is not labelled `hold`, and only when its
  bot opened it (not a draft,
  against `main`) and its commits are the bot's or this workflow's merges of `main` (the
  owner's, made with their token; Dependabot's and those merges also signed by GitHub, as
  an author login is only the commit's e-mail, #170), it changes only what its kind
  changes (`package.json` + `pnpm-lock.yaml`; for pnpm only `packageManager`, the lockfile
  untouched; `.nvmrc`; `.github/workflows` + `.github/actions`;
  the two Dockerfiles; a re-cut's `pnpm-workspace.yaml`, `patches/`, `tools/sync-vendor.mjs`), the
  dependency review passed, it is mergeable, it contains the newest `main`
  (otherwise GitHub's update-branch runs, CI restarts and that run decides, at most 3
  times), and, for an update that must not ship (all but the shipped and the patched
  libraries), CI's build of the extension (the `faststream-bundles`
  artifact, both zips) is file-for-file identical to the latest release's zip and xpi
  apart from `manifest.json`'s version - `auto-release.yml`'s own test, so such a merge
  releases nothing. A shipped library's major comes on its own branch: it ships when one of
  its `dependency-name`s is in the `shipped-minor-and-patch` patterns of main's
  `.github/dependabot.yml` (unreadable: treated as tooling, whose build must not differ).
  GitHub Actions updates change workflow files, which `GITHUB_TOKEN` may not merge or
  update: that is done with the owner's fine-grained token, secret `UPDATE_PRS_TOKEN` of the
  `update-prs` environment
  (Contents, Pull requests, Workflows: write; docs/maintenance.md, "A token for workflow
  updates"), used only to bring such a branch up to date. His merge is his
  push: CI runs on `main`, and a green run of a merge that ships releases. A green PR that
  fails a check gets one comment - CI is green, and what to look at
  before merging - written without a mention and with no one assigned. A comment with the same verdict as the last one is edited in
  place. The "behind main" check is the last one: a branch behind `main` is
  brought up to date and CI decides again, so what he merges is what CI tested. A branch
  update refused because the branch moved on meanwhile (Dependabot rebased it), or the PR
  was closed, is no failure: the new commit's CI run decides, or there is nothing to
  decide. A cancelled or skipped CI run decides nothing. The comment keeps one key per
  verdict, so a changed reason edits it. GitHub deletes a merged
  branch. `main`'s ruleset blocks force-pushes and deletion only, no required checks. If `update-prs.yml` itself fails, it
  opens one issue "Update PRs workflow failed" (the decide step has its own
  `timeout-minutes` under the job's, so running out of time fails the step and still
  reaches the report).
- **No release wait** (the owner's call of 2026-11-09: "I decide when to merge them, so there's
  no reason to have an artificial holdback"). A release comes as a PR as soon as its source's
  daily look sees it, Dependabot's 3 days later: its default since 2026-12, kept by the owner on
  2026-12-30 (no `cooldown` of our own, zizmor's `dependabot-cooldown` audit off),
  `MIN_AGE_DAYS = 0` in `tools/check-toolchain.mjs` (and so `tools/newest-release.mjs` and
  update-local.cmd), `minimumReleaseAge: 0` in `pnpm-workspace.yaml` (pnpm 12's own default
  is a day), and update-prs.yml looks at no lockfile. Dependabot and the toolchain look daily
  now, not weekly. It has gone back and forth: 5 to 7 days until 2026-10-11 (351bd7de), none,
  3 days from 2026-10-20 (c0f1908d: green CI cannot see a compromised release, and most npm
  compromises of 2025 were pulled within hours to days; not measured here, no compromised
  release has reached this repository), none again. `tests/unit/checkToolchain.test.mjs` keeps
  it so everywhere.
- **Outages are not failures** (2026-11-09). That morning GitHub answered 504 for about ten
  minutes (geckodriver's and mpv's downloads), and four update PRs were parked with `hold`
  and a migration issue for nothing. Now: (1) the e2e setup keeps geckodriver in a weekly
  Actions cache (`~/geckodriver-e2e`, saved only from a fresh download) and hands it to wdio
  as `GECKODRIVER_VERSION` + `WEBDRIVER_CACHE_DIR` (the geckodriver package then uses the
  cached `geckodriver-<version>` without any network); a fresh download and ci.yml's mpv
  download try again at 15, 30, 60 and 120 s, but only on no answer, 408, 429 or 5xx (a 404
  is an error at once); the runner image's geckodriver is the last fallback. When the tries
  are spent they print `::error::FS-OUTAGE <what>: ...`. (2) `tools/ci-outage.sh <jobs.json>
  <failed.log>` says outage (every failed or timed-out job's log has a signature: our
  `##[error]FS-OUTAGE `, geckodriver's own `statusCode 5xx`, `ERR_PNPM_FETCH_5xx`, npm's own `npm error code ECONNRESET|ETIMEDOUT|ECONNREFUSED` as pnpm/action-setup installs pnpm: run 44134461755, 2026-11-17; ENOTFOUND, E404 and EINTEGRITY stay red), red, or
  unknown (no failed job, or one without a log); never a bare "504", which specs test.
  update-prs.yml reads it at its own commit through the API (no checkout), classifies the run
  and the newest six earlier failed runs on the commit: an outage run is no first try, and an
  outage comments (key `outage <sha12>`, no label) and starts
  `outage-retry.yml` (workflow_dispatch on main: branch, sha, delay; per-branch concurrency,
  cancel-in-progress; it sleeps, checks an open PR is still at the sha, starts ci.yml, each
  call tried again 1, 2, 5 and 10 min later, and comments on the PR when CI
  still could not start) up to three times; then a comment to start it by hand (key
  `outage stuck <sha12>`). Unknown never migrates.
  firefox-beta.yml's report reads each failed job's log through the API (its run is still
  going) and opens no issue on an outage. Tests: `tests/workflows/ci-outage.test.sh`, the
  outage scenarios in `update-prs-decide.test.sh`.
- **No mentions, no digest** (2026-11-09, 2026-11-11). No workflow @mentions or assigns the
  owner (both email); issues, PRs and comments are written plainly, and
  `tests/workflows/no-mentions.test.sh` fails on any workflow that does either again. An
  issue is opened only for a real problem. The daily digest (`daily-digest.yml`, one comment a
  day on a pinned "Daily digest" issue, 2026-11-09) was removed on 2026-11-11 at the owner's
  word: not useful, and it cluttered the issue list. GitHub's own emails (Actions runs he
  started or scheduled, Dependabot alerts) are his settings: docs/maintenance.md, "Email".
- **Update guards** (2026-10-20, the owner's calls, so that a green update PR can be
  merged without a second look). (1) **Red twice: hold + a
  migration issue.** When the second try fails too (again=1) on a dependabot/, toolchain/
  or patched/ branch, the PR also gets `hold` (only when it has none: an existing one stays
  the owner's) and one issue "Migration: <what>" - Dependabot's commit metadata gives
  `<name> <version>` (a scoped name loses its quotes), a group "<group> (first three and N
  more)", a toolchain or patched PR its title less the prefix - with the diagnosis the red
  comment has, the branch `migrate/<slug>`, how to run CI again and how to park it. Found
  again by its `<!-- migration-pr: N -->` marker (or an open bot issue with the same title,
  which it takes over), it is edited, not opened twice. A green run closes it and takes off
  `hold` when the last `labeled hold` event's actor is github-actions[bot] (unreadable
  events: it stays); the daily watch closes the issues of PRs merged or closed. (2) **The
  piling-up issue**, in the daily watch (security-alerts.yml, not ci.yml, which takes no
  `schedule:`; not update-prs.yml either, which a `schedule:` would expose to GitHub's
  60-day disabling): each entry of main's `.github/dependabot.yml` (read with awk as it is
  written: entries at two spaces, keys at four, directory items at six; a file it cannot read
  so fails the job) against the open Dependabot PRs, a branch counting for the entry of its
  package manager whose directory it names (`dependabot/npm_and_yarn/<directory>/...`), else
  the root one. It warns at the limit minus 2, at least 2 (or the limit, if lower): docker's
  limit is 2, and minus 2 would always warn. Security updates count too (GitHub keeps a
  separate limit for them, so this warns early, never late). Red for more than 14 days: since
  the `ci-failed` label last went on after it last came off (issue events). One issue,
  "Update pull requests piling up", edited daily while it holds, closed when neither holds.
  Dependabot's branch names write a leading dot of a directory "dot-" (git refuses a path
  segment that starts with a dot), so `/.github/zizmor` is matched as `dot-github/zizmor/`;
  no docker or composite-action PR has come here yet to show it. Tests:
  `tests/workflows/update-prs-decide.test.sh` (413 -> 621 checks; 22 mutations of the new
  logic, each caught), `tests/workflows/update-watch.test.sh` (86 checks, its p1 on the real
  `.github/dependabot.yml`; 21 mutations, each caught), and `tests/unit/checkToolchain.test.mjs`
  keeps the cooldown, zizmor's setting, update-prs.yml's cutoff and `MIN_AGE_DAYS` at one
  number (a cooldown of 5 in one entry fails it).
- **`firefox-beta.yml`** (Monday and Thursday, and on PRs touching it or the e2e setup action; the
  wdio configs no longer, 2026-12-11: its ten jobs beside CI's made both queue): `test:e2e` and
  `test:ext` against Firefox Beta (`browser-actions/setup-firefox`, `latest-beta`) through
  the `FIREFOX_BINARY` env var the wdio configs honour. A scheduled failure opens one issue
  naming the Beta version - about two weeks before that Firefox reaches users (two-week
  release cycle since Firefox 155, September 2026) - and the
  next green run closes it. Not part of CI; it never blocks a release.
- **`firefox-stable.yml`** (daily): reads the current stable version from
  product-details.mozilla.org (Mozilla sends no notification) and, once per version, runs
  `test:e2e` + `test:ext` against exactly that version; a green run records it as an Actions
  cache key `firefox-stable-tested-<version>`, so later days skip it (a manual run always
  tests). A failure opens one issue per version; a green run closes it. Read release dates
  from that file rather than computing them - it said 157 is due 2026-10-09, not the
  2026-09-29 two-week arithmetic from 155 suggested.
- **`android.yml`** (2026-11-20; every pull request and push to `main`, beside CI): FastStream
  on Firefox for Android in an emulator - it installs, its background starts and answers, its
  player plays an mp4, also in a page's place (`tests/android/smoke.mjs`; `build-and-release.md`, "Firefox for Android"). Not part
  of CI and no release gate: a failure shows on the pull request, and auto-release reads CI only.
- **`runner-images.yml`** (daily, 2026-09-25; the same file is in every repo of the owner
  except mpv and KytyPS5): reads the actions/runner-images README for the image behind
  `ubuntu-latest`/`windows-latest` and the newest GA one, and calls `ci.yml` (which takes
  `linux-runner`/`windows-runner` inputs for this) once on the newest image when it is
  newer than `-latest` - a warning before GitHub switches, as `ubuntu-latest` does to 26.04
  rolled out October 19 - November 19, 2026 - and once more when `-latest` moves. Green runs are recorded as cache
  keys `runner-image-{next,latest}-<images>`; a failure opens one issue per image, closed by
  the next green run. A called CI run is not a "CI" run, so it never releases. Both calls
  grant the most any ci.yml job asks for (`contents: read`, `actions: write`,
  `issues: write`): GitHub refuses the whole run at startup when a called job asks for
  more, even one whose `if:` skips it, and as no job runs, no issue says so (#77's release
  hand-off stopped it so, 2026-09-30). A permission added to a ci.yml job goes in both
  calls; `tests/unit/workflowPermissions.test.mjs` fails until it does, and follows a
  called workflow's own calls down the chain. The image list is read by label shape
  (`ubuntu-NN.NN`, `windows-NNNN`); a new Ubuntu or Windows Server image with no label of
  that shape fails the run by name, as it would otherwise go unseen. Never put a
  `schedule:` in `ci.yml`: GitHub disables a public repo's scheduled workflows after 60 days
  without a commit, and it disables the whole file, push trigger included.
- **Keepalive** (2026-09-30): `keepalive.yml` (Wednesdays 09:20 UTC) keeps the scheduled
  workflows on without committing anything. Once main's last commit is 45 days old (or a
  dispatch sets `force`), it calls the API's enable endpoint for every workflow whose file
  has a `schedule:` trigger (read from the checkout, itself included) and whose state is
  `active` or `disabled_inactivity`; never one the owner disabled (`disabled_manually`).
  That the call restarts GitHub's 60-day count is not documented by GitHub; it is what the
  former keepalive-workflow action's API mode relied on. If they are disabled anyway:
  Actions tab, each workflow, "Enable workflow". A failed run opens "Keepalive failed".
- **Windows e2e** (2026-09-25): CI runs the e2e suites on windows-latest as well as
  Linux, and auto-release waits for the whole workflow, so a release ships only when
  Windows passes too. `firefox-beta.yml` and `firefox-stable.yml` run their e2e jobs on
  ubuntu-latest and windows-latest; the stable version is recorded as tested only when
  all pass (a separate `record` job).
- **e2e side by side** (2026-10-05): CI ran a platform's four e2e suites one after another
  in one job - 30 minutes on Linux, 45 on Windows (run 37347420774: Windows playback 15,
  each extension suite 13), and the run took the Windows job's 45. Now `verify` keeps
  lint, types, unit tests, the build, the linters and `faststream-bundles` (about 4
  minutes), `unit-windows` runs the unit suite on Windows, and the matrix job `e2e` runs
  os [Linux, Windows] x suite [playback, extension (with private browsing), github], six
  jobs side by side, each with its own setup and build (about 2 minutes): 17 minutes (PR
  #350's run 37382065299; each Windows suite about 15, the longest spec file,
  content-cleanup, 127 s). Then each suite was cut into groups of about the same running
  time, `E2E_SHARD=<i>/<n>` (`tests/e2e/shardSpecs.mjs`): three a suite on Windows, two on
  Linux, so each job takes about 5 to 7.5 minutes, the run about 7.5. WebdriverIO's own
  `--shard` cuts by the number of files, and the long spec files sit together (527 s and
  402 s for the halves of the Windows extension suite); the groups here come from each
  spec file's time on the Windows runner, `tests/e2e/specWeights.json`, the longest first,
  each to the group with the least so far; a spec file not in it counts as the median.
  Refresh it from a run's logs: `node tools/e2e-spec-weights.mjs <CI run id>` (each weight
  moves halfway to the run's time, timed from WebdriverIO's "Execution of" line, not the step's
  start: gh can give a log with every step "UNKNOWN STEP"). Refreshed on 2026-10-23 from
  four green runs (39879683023, 39880280436, 39881236737, 39959410952): new spec files had
  counted as the median, and Windows playback 2/3 was the longest job in three of the four
  (542, 512 and 600 s, the other groups 338-554 s). Taken by the new weights, the longest
  playback group goes from 369 to 323 s and the longest extension group (ext-specs and
  classic-specs together) from 325 to 306 s; one run's group times vary by more than that
  (338 to 600 s for the same group), so the gain shows only on average. Without
  E2E_SHARD a config runs all its spec files (local `pnpm run verify`). The private
  browsing suite (one spec file) runs in the first extension group only.
  **Three groups on Linux too, the GitHub smoke set inside a group** (2026-12-06): the suites
  had grown into 8-12-minute jobs (run 47696934315: Linux extension 2/2 641 s of tests, the
  run 12 minutes), and 29 of 112 spec files were missing from the weights, so counted as the
  median. The weights were refreshed from runs 47692952832 and 47696934315; by them a Windows
  group is about 400 s (playback) or 470 s (extension). The GitHub build's smoke set spent
  about 25 s on tests and 1.5-2.5 minutes on setup as a job of its own per platform; it is now
  a step of the third playback group (also after a failed playback step). Still 12 e2e jobs,
  16 at once with the others, of the account's 20: two runs at once (a pull request's and
  main's) queue either way. The first runs on it (47699411755, and main's after #926) took
  10.6 minutes: Linux jobs 6.1-8.8, Windows playback 6.9-8.6, Windows extension 9.3-10.5, now
  the longest by far. So the extension suite on Windows runs in four groups (about 350 s each
  by the weights, from 470): 13 e2e jobs, 17 at once.
  **Groups by each system's own times** (2026-12-11): Linux was split by the Windows times, and
  its extension group 1 ended last in 15 of 39 full runs (Dec 6-10), about a minute after the
  others. `tests/e2e/specWeights.linux.json` holds the Linux jobs' times (`node
  tools/e2e-spec-weights.mjs <run id> --os linux`), and `shardSpecs.mjs` reads it on Linux. From
  runs 48670108292, 48651980092 and 48601924958, in each system's own seconds: Linux extension's
  longest group 481 -> 439 s (groups 439/434/435), playback 382 -> 363; Windows, its table
  refreshed from the same runs, extension 426 -> 377, playback 413 -> 392.
  **What sets a run's time** (the same 60 runs, Dec 6-10): unqueued, a full run took 9.2 minutes
  (the shards' tests 6-7 each, their setup 10 % on Linux and 18 % on Windows); queued, up to
  52. Queueing set the p90: 18 of 39 full runs waited for a free job of the account's 20 (16 a
  run, Android, CodeQL, and the Beta run's ten on a pull request that touched the wdio configs,
  which is why those no longer start it). So more groups mostly queue; fewer make every run
  longer. Not done: e2e after `verify` (1.6 more minutes on every green run), Windows playback
  off pull requests (the system users run). `Unit tests (Windows)` took 231 s, 199 of them
  `updateLocal.test.mjs`'s runs of the check script (14 to 19 s each there, 1.3 s on a desktop):
  its `Get-Command wsl.exe` found none and read every installed module (2026-12-26; `Test-OnPath`).
  `fail-fast: false`, so one failing group does not cancel the others and their lists of
  retried specs. Per-job artifacts: `e2e-retried-<os>-<suite>-<group>`,
  `e2e-logs-<os>-<suite>-<group>`; `e2e-moz-logs-windows-<suite>-<group>` only from the Windows
  jobs (the ones that set `E2E_MOZ_LOG`). firefox-beta.yml and firefox-stable.yml
  split their suites by the same weights (playback, extension; three groups on Windows, two on
  Linux: they run on a schedule, where fewer jobs matter more than minutes).
- **ffmpeg from the cached packages first** (2026-12-11): an e2e job on Linux failed when the
  runner's apt sources named only packages.microsoft.com ("Unable to locate package ffmpeg"),
  and a re-run of one job waits for the whole run: 19 minutes instead of 9. With this week's
  packages in the cache, they are installed as files (`apt-get install <files>`), which needs no
  package lists; apt refuses to downgrade, so an image newer than the cache falls back to the
  lists as before (`tests/workflows/e2e-setup.test.sh`).
  **The files alone were not used** (2026-12-13): apt downloads a version again that its lists
  name too, so all 12 Linux jobs looked at had restored the packages and still fetched 70 of 71
  MB, until a package the mirrors had replaced (404) failed one. With `Dir::Cache::Archives` on
  the same folder apt takes them from there (Ubuntu 26.04, two packages: "Need to get 31.0 kB"
  before, "0 B/31.0 kB" after). That job's three attempts with the lists then failed as well:
  packages.microsoft.com answered 403, which fails `apt-get update` as a whole although Ubuntu's
  lists had come in. A failed update no longer stops the install.
- **e2e setup, faster** (2026-10-06, `.github/actions/e2e-setup`): Linux installs ffmpeg and
  PulseAudio in one apt run without recommended packages (the separate runs took 29 s and
  ~5 s, 105 MB for ffmpeg); Windows takes ffmpeg.exe and ffprobe.exe from the Actions
  cache, keyed by the ISO week (`e2e-ffmpeg-windows-<year>-W<week>`), instead of
  Chocolatey's 23 s on each of the nine Windows jobs. Firefox, Node and pnpm stay uncached:
  a restore costs about what their download does (the 142 MB pnpm store takes ~14 s to
  restore on Windows). A spec's retry (about 4 minutes on Windows) costs a run more than
  all of this; the weekly flaky-specs issue lists them. Windows Firefox decodes through
  Media Foundation where Linux uses ffmpeg, so playback can differ. Both CI jobs install
  the current stable Firefox (`browser-actions/setup-firefox`, `latest`) instead of the
  image's (Windows had 155.0.1 when 156.0.1 was out). Windows gets ffmpeg from
  Chocolatey for the fixtures. Do not call `firefox.exe --version` there: it does not
  print to a console on Windows. The first Windows runs exposed timing races in
  specs that had always won on fast machines, fixed in the specs: capabilities picked the
  last window handle (sometimes the http:// opener, where WebCodecs/AudioWorklet do not
  exist) - now found by URL; options-mpv clicked before the saved options loaded and read
  storage once - now waits for `data-options-loaded` on the options page's `<html>` and
  for storage to hold the change; sources-browser checked auto-hide once after 150 ms -
  now re-queues until hidden (mutation-checked: a never-hiding bar still fails).
  keybinds (frame step) and storage (OPFS) log where they were on a failure; save-fmp4
  logs each phase's time (ready, downloaded, saved) and the download state if it stalls.
  The Windows runner also exposed a real player bug: hiding a focused control sometimes
  moves focus to `<body>` with no `focusout` there (logged `{"focusouts":0,"flag":true}`;
  on a desktop it does fire, so it never reproduced locally), which left
  `InterfaceController.focusingControls` stuck true and the control bar up for good.
  `isFocusInControls()` now checks the flag against `document.activeElement`; the
  sources-browser spec forces the stale flag, so it fails without the fix on any machine.
  A second one: SweetAlert2 removes a closing dialog only on the popup's `animationend`,
  which on the runner once never fired, leaving an invisible `swal2-hide` popup over the
  save button. `AlertPolyfill` dialogs close without a hide animation (a `Dialog` mixin
  with empty `hideClass`, sweetalert2#1841); `specs/dialogs.e2e.mjs` makes the animation
  last an hour and fails without the fix. (The dialogs are Firefox's own `<dialog>` since
  2026-10-09: it leaves the page as it closes, and the spec checks that.) Failing save/storage specs log the page and
  every unanswered OPFS worker call (`specs/diagnostics.mjs`, `OPFSManager.pendingCalls()`).
  The MPV-mode specs joined the Windows job on 2026-09-28, after three five-job trials;
  the third, with the fix below, passed every MPV spec on the first attempt.
  The first two showed `toolbar-cycle-mpv` racing: its Off -> On step allowed no new CDN
  request, but the in-page player it opens loads the detected stream, on the runner from
  1.3 s before the iframe was found to 0.5 s after. It now checks what a reload changes
  (the page is loaded again, and the page cache-busts its stream URL on every load) and
  fails when `chrome.tabs.reload()` is added to that branch.
- **The web and extension specs of #501** (2026-10-20, the week to 2026-10-19), from both
  attempts' logs: ram-budget's retries were a real bug, a fragment let go of while it was
  being written (storage.md, "RAM first"). dialogs read the colour theme before main.mjs had
  applied the stored options, which put the default back: a spec that changes what
  `setOptions` sets waits for `window.fastStream.optionsApplied` first, as client-setup and
  player-controls did. autoplay-next-episode read `windowedFullscreen` the moment
  `carriedFullscreen` was set, but the background's second answer sets it: wait for an
  async flow's last effect, not its first. Not explained by the logs, so their failures say
  more now: storage (the OPFS worker silent for 28 s, once the Cache API and the page too)
  probes OPFS from the page, the Cache API and IndexedDB when a step never settles;
  iframe-redirect (OPEN_PLAYER sent, no player) prints the frame's videos and what an
  IntersectionObserver reports of them, and the background logs content.js's answer to
  OPEN_PLAYER ("Player opening answered"); player-peers-bfcache (Back reloaded the page once,
  on Linux) records pagehide's `persisted`: cached and dropped, or never cached.
- **The classic specs of #501** (2026-10-20). Their logs said what failed, not why, so two
  CI runs on the branch traced them first (`it.only` loops of the cases with their events
  recorded, dispatched with `gh workflow run ci.yml --ref <branch>`; the probe commits never
  reach the pull request). content-overlays' fullscreen case (13 retries): content.js hides
  the player's iframe while it measures the page's element, 8 times in the player's first
  2 s and after every resize (leaving fullscreen is one), and the player lays itself out at
  an iframe's default 300x150 meanwhile (player.md). Marionette takes an element click's
  point in the frame's layout and dispatches it a moment later; every traced miss came at
  (274, 132), the button's centre at 300x150, and went to the video, which a single click
  pauses (run 39473761807, 4 of 100 clicks). Its sign in a driver log: "TimedPromise timed
  out after 500 ms" from `interaction.flushEventLoop`, the click that never reached its
  element. The case now clicks once the iframe's style attribute has been quiet for 500 ms
  and the player is at the iframe's size (`playerAtRest`); 25 rounds on each runner, every
  click on the button (run 39476690456). page-media-hold played as soon as
  `fastStream.source` was set, which setSource does before it builds the player: "No source
  is loaded!" in all three failed attempts' driver logs; wait for the player's video. The
  stray preview in mpv-shortcut was a product bug (mpv.md, "The shortcut's own
  activation"). content-cleanup's Back cases were not explained by the logs (Linux: the page
  loaded again; Windows: the source waited on OPFS for over 15 s, as storage.e2e's worker
  stood still): they say more now, Firefox's own bfcache log included, set through
  `logging.*` preferences in the chrome context, which reach every process and work on
  Linux, where CI sets no MOZ_LOG. That log caught the Linux case on this pull request's
  own CI (run 39483183549): "Save of .../cleanup blocked because document has request
  .../clip.mp4" - NETWORK_IDLE, which pageMediaIdle waited for, is also a download Firefox
  only suspended, its request still open; it waits for the whole clip buffered too now. Not flakes of main: a WIP branch's merged case
  (wip/fs-prune, failed twice), and the pre-15 host's PowerShell start of mpv taking 46 s
  (fix/open-items). One mpv-shortcut attempt hung for two minutes with nothing logged (run
  38628691870).
- **A script's click on the player's prompt in a page (#697, 2026-11-16).** page-fetch failed
  on most CI runs of 2026-11-15/16, both OSes: OK left the save's name prompt open. The player's
  out-of-process document was 0 wide, with no box for the button (a layout forced after the click
  still 0), while the page showed its frame at 640x360. Firefox does nothing for a click on a
  submit button with no box; `requestSubmit` still submitted. The frame takes its size from the
  page asynchronously (and content.js hides it while it measures, entry above), the video loads
  meanwhile, and the spec saved as soon as the video had data. #703 added a trace before the
  click; its round trips delayed the click past that moment, and no run failed after it, which
  hid the race rather than fixing it. autoplay-next-episode lost the frame's size between a
  check and its bar click one round trip later. Now the check and the click are one task:
  `tests/e2e/confirmPrompt.mjs` clicks OK only once the document has its size and the button a
  box, retried for 15 s (page-fetch, save-flow), and autoplay's `clickBarEnd` does the same for
  the bar. A wait over a second is logged; a document that never gets its size fails with the
  page's frames. `tests/unit/e2eConfirmPrompt.test.mjs` fails on an ext, classic or private-window
  spec that clicks OK from a script (`querySelector(...fs-dialog-confirm...)`) instead.
- **Where the player is, said by the look that found it (hidden-streams, 2026-11-19).** The spec's
  second test (the HLS stream called text/html) failed its first try in 11 of 30 CI jobs since it
  came with #766, and its retry too in 4 of those; only `state.linked` was false. The player was
  not at fault: it had entered windowed fullscreen each time. `playerShowing` looks for the player
  in the page, then for any iframe to look inside. A player whose iframe came between the two
  looks was entered as the page's frame, and `nested` stayed set: the spec then looked for the
  player inside the player for 5 s. A tab that is already on opens its player at once, right
  between the first round's two looks on a CI machine; the first test's player comes after the
  500 ms settle, between two rounds. Made to happen (an iframe waited for between the looks):
  `nested` true and `linked` false on both pages, 6.4 s each; with `nested` set by the look that
  finds the player, as `live-specs/liveSite.mjs` (`enterPlayer`) does, false and true in 1.3 s.
- **e2e config, 2026-09-25:** `autoXvfb: false` - Firefox runs `-headless`, and WebdriverIO
  otherwise spawns workers through `xvfb-run`, whose Ubuntu 26.04 version closes fd 3, the
  worker IPC channel: every worker died with `write EINVAL` (webdriverio#15685, unfixed in
  9.32.0; found by runner-images.yml before `ubuntu-latest` moves, from October 19).
  `specFileRetries: 1` - a failed spec file runs once more in a fresh browser: after the two
  bugs above were fixed, 3 x 12 parallel Windows runs showed only rare timing-budget
  overruns (a 6 s streamSaver write, a 30 s player start) with nothing pending. A real bug
  fails twice and still blocks the release. Since 2026-10-01 a retry leaves a trace
  (W5): each config's `onWorkerEnd` is `recordRetriedSpecs` (`tests/e2e/retriedSpecs.mjs`),
  which appends a spec file that was run again to `logs/retried.jsonl`; ci.yml lists them
  in the run's summary with a warning for each that passed only on its retry
  (`tests/e2e/reportRetried.mjs`), uploads the list as `e2e-retried-<os>-<suite>-<group>`
  (14 days; `e2e-retried`/`e2e-retried-windows` before 2026-10-05), and uploads
  `e2e-logs-<os>-<suite>-<group>` for such a green job too, so the failed attempt's driver
  log is there. `flaky-specs.yml` (Mondays 06:20 UTC) folds a week of lists into one issue.
- **e2e harness, 2026-10-01 (F1, F4-F6):** a config's `before` hook runs its setup
  through `guardSetup` (`tests/e2e/setupGuard.mjs`): WebdriverIO only logs a hook's
  error, so a failed add-on install let every spec run without the extension (a probe
  test passed that way); now the mocha root hook fails each test with the setup's reason.
  Each spec file's attempt starts with an empty `.e2e-downloads` (a retry's save went to
  `name(1).png` and the spec read the first attempt's file). download-names keeps its
  extension page open until Firefox reports the download `complete`: closed at once, the
  page took its blob with it before Firefox read it, the CI flake. Single-file fixtures are
  written under `.partial` and renamed (`writeFixture`); `sample.mp4` is pinned by size and
  SHA-256 (`mp4Fixture.mjs`), and the fixtures made from it (`buildFixtures.mjs`) keep the
  recipe they were built by and are built again when it changes (2026-10-03, #256/#263);
  the extension config makes them too, so `pnpm run test:ext` works on a fresh clone.
  Both test servers answer a bad `%` escape with 400, end a response whose read fails, and
  read `bytes=-N` as the last N bytes (`serveFile.mjs`). A retried test's screenshot is
  numbered, not written over the first attempt's.
- **e2e test cap, 2026-09-30:** mocha stops a test at 120 s (the live suite at 300 s), and a
  test's own `this.timeout()` did not lift that under WebdriverIO. For a long local run (a
  timing sweep, a loop waiting for a rare race) set `E2E_TEST_TIMEOUT_MS`
  (`tests/e2e/testTimeout.mjs`); CI keeps the caps, so a hang there still ends the test.
- **No HTML5 drag and drop through WebDriver, 2026-10-20:** Firefox's WebDriver starts a native
  drag and never ends it. Its pointer actions gave the page dragstart, dragenter, dragover and
  dragleave; letting go gave no drop, no dragend and no mouseup (Firefox 158.0.1 on CI's Linux
  and Windows, run 39477097683; Mozilla's bug 1515879). A spec that needs one dispatches the
  drag's events in the page, in Firefox's order, to what is under the pointer:
  `tests/e2e/toolbarDrag.mjs` (libraries.md, "sortablejs: what checks it").
- **The extension's console in the driver logs, 2026-10-01 (W6):** background.mjs's debug
  lines (`if (Logging)`) are on for a temporary install (`management.getSelf()` says
  `development`: the e2e suites' `installAddOn(xpi, true)`, `web-ext run`, about:debugging)
  and off for an installed release. The extension suites set
  `devtools.console.stdout.content`, so the background's and the player's console go to
  Firefox's stdout and into each spec's `geckodriver-<suite>-<spec>-<worker>-attempt<N>.log`
  (`e2e-logs-<os>-<suite>-<group>` artifact on CI): grep `console.log:` for what the background detected
  (`Found source`), opened, and sent to mpv. About 13 KB per spec.
  `ext-specs/background-log.e2e.mjs` fails without either half.
- **Firefox's network log on CI, 2026-09-30:** with `E2E_MOZ_LOG=1` (CI's Windows playback
  step), the specs listed in `tests/e2e/mozLog.mjs` run with `MOZ_LOG` (cache2 and nsHttp),
  and an attempt with a failed test keeps its log under `logs-moz/`, uploaded as
  `e2e-moz-logs-windows-<suite>-<group>` for 7 days; a passing attempt deletes its own. For loader-retry's
  "stalls before its body", which failed twice on the Windows runner with every retry stalled
  before reaching the server, and never locally. Since 2026-10-09 also the Windows extension
  and GitHub-build steps, for `player-peers-bfcache` (SHIPBFCache: what took a page out of the
  back-forward cache; it failed there 4 of 4 times and passed locally, PR #366).
- **e2e ports, 2026-09-27:** every fixed port a test server listens on is in
  41800-41999 (`tests/unit/e2ePorts.test.mjs` fails otherwise). Linux hands 32768-60999
  out to outgoing connections, and one that gets a test's port makes that server's
  `listen()` fail with `EADDRINUSE` - mpv-suspend's 41996 did on PR #40's CI. The Linux
  jobs (`ci.yml`, `firefox-beta.yml`, `firefox-stable.yml`) and `tools/linux/setup.sh`
  reserve the range (`net.ipv4.ip_local_reserved_ports`); measured here, 47 of 8,000
  OS-picked ports landed in it without the reservation and none with it. Windows hands
  out 49152-65535 and needs nothing.
- **One e2e run per machine at a time** (2026-09-28). The ports are fixed, and WSL's
  mirrored networking shares them with Windows, so a second run - another checkout, or
  `verify:linux` - finds its ports taken. wdio only logs an error thrown in `onPrepare`
  and runs the specs anyway, so they were answered by the other run's server and tested
  its build (a keybind spec saw a fix it was checking missing; with a port held by
  another process, a spec passed and wdio exited 0). The suites' servers now start
  through `tests/e2e/listen-or-stop.mjs`, which ends the run with "Port N is already in
  use" instead.
- **Every action is pinned to a commit SHA** with the exact version as a comment (and the
  actionlint and zizmor images by digest, in their Dockerfiles: see below); Dependabot bumps them, the workflows' and the composite
  actions' (`/.github/actions/*`), minor/patch grouped, looked for daily, and wait for the owner's
  merge like every update.
  `tests/unit/checkToolchain.test.mjs` fails for a pin in a form no updater reads. Checked
  against `git ls-remote` when pinned; `dependency-review-action`'s `v5` is a branch.
- **Dependabot's docker job fails at every run since 2026-10-20** (found 2026-11-17; the
  runs are "docker in /.github/actionlint, /.github/zizmor", event `dynamic`, and nothing
  reports them). Its log: actionlint's Docker Hub pull answered `UNAUTHORIZED`, and opening
  the zizmor PR answered 400 "The request contains invalid or unauthorized changes"
  (`dependency_file_not_supported`). So zizmor stayed at 1.30.1 while 1.32.0 was out
  (2026-11-02); it was moved by hand on 2026-11-17, the digest read from ghcr.io as
  `tools/linux/setup.sh` reads it (the method gave 1.30.1's pinned digest exactly), and CI's
  workflows job ran the new image over every workflow (#728).
- **The images are `toolchain-updates.yml`'s since then** (2026-11-17): the docker entry left
  `.github/dependabot.yml` (two updaters would race for one line, and it did not work), and
  `tools/check-toolchain.mjs` (`IMAGES`) reads each FROM line's tag, asks the image's registry
  for its tags and the digest of the newest x.y.z as `docker pull` does, with an anonymous
  pull token, and raises "Toolchain update: zizmor 1.33.0" on `toolchain/zizmor-1.33.0`, changing only that
  FROM line. Checked live: both registries gave exactly the pinned digests (actionlint 1.7.12,
  zizmor 1.32.0), and the recipe turned main's 1.30.1 file into #728's byte for byte. A
  registry that cannot be read fails the run, which opens "Toolchain updates workflow
  failed". Not followed: the same tag pushed again with a new digest (Dependabot would have):
  the pinned digest keeps working while the registry keeps it, and a lost one fails CI.
  Every host it asks is fixed in `IMAGES` (registry, token endpoint), never taken from the
  Dockerfile or an answer: CodeQL flagged the first version on #729 (js/request-forgery,
  js/file-access-to-http: the FROM line chose the host), and the registry's `WWW-Authenticate`
  realm and `Link` next-page URL were the same class of hole. A Dockerfile naming another image
  fails the track; the next page is asked for by its last tag (`?n=1000&last=<tag>`, encoded),
  which both registries page by exactly as their Link URLs do (checked: 62 and 41 tags, n=10).
- **A failing Dependabot job opens an issue** (2026-11-17): `security-alerts.yml`'s daily
  watch reads the runs of the "Dependabot Updates" workflow (`dynamic/dependabot/dependabot-updates`,
  found by path: its id is the repository's own) and lists each job whose last two runs
  failed in "Dependabot update jobs failing", edited daily, closed once none fails. A job
  whose newest run is over 26 hours old counts no more, so one taken out of
  `dependabot.yml` (or a single security update's) drops out by itself. On the real runs
  that day it named exactly the docker job.
- **No CVE watch for the vendored components outside the lockfile** (vtt.js; StreamSaver
  until its body became FastStream's own, knob until 2026-10-10): measured 2026-09-25, OSV has
  never recorded a vulnerability for any of them, so a workflow could never fire. They are
  covered by the provenance checks instead. The lockfile-backed libraries are covered by
  Dependabot alerts (OSV's only hls.js record, MAL-2026-3019, is two canary builds, not 1.7.3).
- **No `reminders.yml` any more** (removed 2026-10-04): it commented on open issues
  labelled `reminder: <month>` on the 1st of that month. The only issue that ever carried
  such a label (#10) was closed, so it had nothing to do.
- **No `mpv-host-changed.yml` any more** (removed 2026-10-04; it emailed "run install.ps1
  again" through issue #73 after a push that changed the host). The host now sends its
  version with every answer, and the extension says when the installed copy is older: see
  "The host's version" under "MPV mode and the native host". `update-local.cmd` installs
  it again.
- **No `wsl-releases.yml` any more** (removed 2026-10-04; it opened an issue "WSL update:
  <version>" for each microsoft/WSL release, which the owner closed by hand, GitHub not
  seeing the PC). `update-local.cmd` checks WSL itself now: see "Commands".
- **`flaky-specs.yml`** (Mondays, 06:20 UTC), 2026-10-01: the spec files CI ran again
  (every artifact named `e2e-retried*`, all of this repository's branches, the
  last 7 days; never a fork's pull request, whose CI run writes the list with its own code,
  and the texts are cut down to a path's characters, #166) in one
  issue "Flaky e2e specs: week to <date>" per spec, how often it was
  run again, how often its retry passed, suites, branches and runs. It finds the artifacts
  through the repository's artifact list (`actions/artifacts?name=`), not run by run. The
  next week's issue closes it, and so does a week with no retry. Permissions: `actions:
  read`, `issues: write`; no checkout. Tested by `tests/workflows/flaky-specs.test.sh`.
- **`security-alerts.yml`** (daily, 06:30 UTC; and on a push to `main` that changes a
  lockfile, closing only), 2026-09-30: Dependabot could not make the security fix for
  brace-expansion (three majors in the lockfile), its failed run emailed no one, and 12
  alerts sat on the Security tab unseen. For an open alert over 6 hours old with no open
  Dependabot PR naming the package (title, the links before the first `<details>`, a
  grouped update's "Updates" lines), it opens "Security alert: <package>"; a later alert edits it and comments. The body's `<!-- alerts: ... -->` line
  records what it listed: a listed alert is never raised again, so closing by hand skips.
  The advisory summary's `<` is escaped in the table, as a marker in it would hide that
  line from the next run (which would comment every day). Closes itself when no alert for the package is open. `vulnerability-alerts: read` is
  what lets `GITHUB_TOKEN` list the alerts (403 without it, checked on a probe branch);
  actionlint 1.7.12, the latest, does not know that permission, so
  `.github/actionlint.yaml` ignores that one message for that one file
  (rhysd/actionlint#666). `tests/workflows/security-alerts.test.sh`: 37 scenarios, and 25
  mutations of the workflow each fail it. Its stub `gh` applies `--jq` with jq, as CI has
  it; the real gh uses gojq, built in, and the filters avoid the one difference found
  (jq 1.7 splits `""` into `[]`, gojq into `[""]`). The test passed with gojq 0.12.19
  swapped in too. Since 2026-10-20 a second job, `watch` (daily and by hand, not on a push),
  looks after the update pull requests: see "Update guards" above. Each job asks for its own
  permissions (zizmor flags a workflow-wide `issues: write` once there are two jobs).
  Since 2026-10-24 it tries the fix itself where an override floor makes it, as #564 did by
  hand (`tools/security-overrides.mjs`, its plan replayed on the state before #564 writes the
  same four floors, and its lockfile came out the same, the order of two keys in its overrides
  copy aside). The rolling PR itself is `tools/rolling-pr.sh`, shared with
  `indirect-updates.yml` since 2026-12-30: the monthly run uses it, so that a fault in it shows
  before an alert needs it. Three jobs: `check` plans the floors (`plan`: a floor per package and major the
  lockfile holds vulnerable, `^` the newest first patched version; declined, with the reason in
  the issue, when there is no patched version, the fix is a new major, the package is pnpm-
  patched, a parent-scoped or unreadable override governs it,
  or `main` has the floor already while the lockfile is still vulnerable; every key that sends
  requests into the alert's major is raised in place, also another major's, such as
  `encoding-sniffer@0: ^1.0.2`, and `verify` reads it by its value's major) and keeps the alerts it takes out of the issues (out
  of both `$new` and `$list`: a listed alert is never raised again); `install` (only
  `contents: read`, no token in it) runs `pnpm install --lockfile-only --ignore-scripts
  --no-frozen-lockfile` with the floors and `verify`: every alert taken is fixed, every floor
  holds, and nothing moved but the floored packages and what they depend on; `publish`, the only writer, builds the
  commit through the API on the planned main (main moved meanwhile: the next day), keeps ONE
  rolling PR on `security/overrides` and starts CI and the dependency review on it (not when
  a run that ran covers its head: a `pull_request` run of a PR this token opened waits for an
  approval, `action_required`). A PR closed unmerged by hand declines its alerts (issues);
  this workflow's own closes carry `<!-- security-overrides: closed-by-run -->`. pnpm saying no
  version fits (`ERR_PNPM_NO_MATCHING_VERSION`, `ETARGET`) demotes the alerts of the package it names
  to issues, for good (all of the run's where it names no floor), and the next run plans the rest;
  any other install failure fails the run (the report job opens "Security override route
  failed"). `install` checks out before it downloads the plan: `actions/checkout` empties a
  workspace that holds no repository yet, the plan with it, and the route failed that way at
  its first real alert (vite, 2026-12-17 to 23). `security-overrides-install.test.sh` replays
  the job's checkout and download in their order before it runs the step. A floored package's
  new release may ask for newer dependencies of its own (vite's rolldown, minimatch's
  brace-expansion): `verify` follows the lockfile's `snapshots:` from the versions that came and
  went, takes what they reach, and the PR lists it. Any other move fails the run, with no issue for
  the alert itself: it is fixed by hand. Until 2026-12-30 these moves failed it too, and two keys
  reaching one major (`minimatch@10` and `@11`, both `^11.0.8`) declined the alert: the route had
  opened no PR by then.
  `update-prs.yml` reports on the PR as the kind `security`.
- **`indirect-updates.yml`** (2026-12-30) moves the packages only other packages ask for, once a
  month. Dependabot's `dependency-type: indirect` does not exist for npm, and pnpm keeps a locked
  version while it fits, so they moved only with their parents or an alert: run on `main` at dfa255ef that day, the tool below moved
  113 of the 604 packages in the lockfile that `package.json` does not name.
  - `tools/refresh-indirect.mjs` runs `pnpm update --depth Infinity` with a `!name` for each one with a pnpm patch (a
    patch nothing uses stops pnpm: `ERR_PNPM_UNUSED_PATCH`, css-select 5.1.0 -> 5.2.2). The packages of `package.json`
    (Dependabot's) stay because `package.json` asks for exactly the version there is while pnpm runs. On its first day each
    had a `!name` too, which also kept every other release of them back: js-yaml 4.3.2 (eslintrc's) with a high alert while 4.3.3
    was 24 days old, and @types/node 22 (wdio's). Found 2026-12-31 by asking the registry about each of the 713 copies in the
    lockfile; what is left behind since is asked for exactly (dash.js's @svta packages), patched, or an alias (react-is 18).
  - `fsaunpack/` had an npm lockfile of its own, which only Dependabot's updates of express and express-rate-limit
    reached: 8 of its 67 packages were behind that day. The two are in `package.json` now.
  - `minimumReleaseAge` of 3 days, as Dependabot waits. It also puts back a younger release that is
    in the lockfile already (minimatch 11.0.31, a security fix a day old, to 11.0.28), so the tool runs again
    with such a one exempt, and refuses a result in which anything went back or a direct package moved.
    "Went back" is asked per package: what it got before and gets now, not which releases there are.
    `minimumReleaseAgeStrict` is off: strict and `--no-save` exclude each other. So pnpm takes a younger release where
    no older one fits, and the tool has pnpm check the finished lockfile's ages, what was there before exempt.
  - A range without an upper end lets a new major in (sax 1.6.1 -> 2.0.1 for xml2js's `>=0.6.0`): a
    fresh install would take it too, and the PR marks it.
  - pnpm runs in a job without a write token; `publish` pushes through the API. When main moved meanwhile
    (`tools/rolling-pr.sh` ends with 75), the workflow starts itself again: the next month is far.
    The branch moves with GraphQL's `updateRefs` and its `beforeOid`, which GitHub refuses when someone pushed since the
    script looked; REST's forced update has no such condition. Tried with the workflow's
    own token (2026-12-30): allowed, except for a commit whose workflow files are not main's, which REST refuses it too.
    One package is held back by an exact override and the lockfile `pnpm install` writes for it, both on main (tried
    with agent-base 9.0.0). The override alone fails the run: the lockfile's own list of overrides changes.
    A pull request closed while its run goes on is not opened again: closing it is the owner's no. A run that starts
    itself again hands its number on (`had_pr`).
- **The Security tab's count also holds CodeQL code scanning** (2026-10-03). GitHub's
  default setup runs it on every push to `main` (Actions shows it as "CodeQL",
  `dynamic/github-code-scanning/codeql`; there is no workflow file), JavaScript and
  Actions, and security-alerts.yml does not see its alerts. It runs 105 JavaScript queries
  (read off a CodeQL job log's `Loaded .../javascript-queries/...` lines;
  `javascript-code-scanning.qls` has only 89) with **local sources on**: environment
  variables, files read, command-line arguments and stdin count as untrusted. The API is not
  reachable from a session without `gh`, so reproduce a scan: the CodeQL bundle from
  github/codeql-action's releases, `codeql database create --language=javascript-typescript`
  on `git archive origin/main`, then `database analyze` with those 105 queries,
  `--threat-model=local` and `--rerun` (a cached result from a run without it is reused
  silently). On `main` at c6372bc that gives 70 results, nearly all in tools and tests and
  dismissed on the Security tab, so compare a branch against `main`, never against zero, and
  ask the owner which alerts are open. On 2026-10-04 the open ones were 2 Dependabot
  (node-forge, braces: dev-only, no fixed release) and 5 CodeQL: `FASTSTREAM_MPV_PATH` into
  the mpv host's `statSync` (the variable is gone; `config.json`'s `mpvPath` does the same),
  `FS_EXT_BUILD` into e2e log names (`BUILD` is now one of the two constants),
  instagramInject.test.mjs running a file read (now a `?raw` import), and the MP4 fixture
  download in `mp4Fixture.mjs` (js/http-to-file-access; checked against its pinned SHA-256
  before it is written, so dismissed as a false positive). #320's five fixes (the direct
  player's `video.src`, the fsaunpack rate limiter, firefox.e2e.mjs) were real but were not
  open alerts: the count matched by chance, a mistake not to repeat.
- **"1 configuration not found" on a pull request's CodeQL check** (2026-11-14, #679) is the
  default setup's state between its two uploads: the Actions analysis comes first (about a
  minute), the CodeQL check is posted at once, and main's JavaScript configuration is not on the
  new commit yet. The check is neutral, gates nothing, and is posted again, with the real
  verdict, when the JavaScript analysis lands (#679: "No new alerts" 10 minutes later). Read the
  check again after the JavaScript analysis (`code-scanning/analyses?ref=refs/pull/<n>/head`),
  never this state. On a Dependabot PR it stays (default setup does not scan those). Whether an
  advanced setup (a codeql.yml of our own) would avoid it was not looked into; it would replace
  the default setup in the repository's settings.
- **"No new alerts" on a pull request is about the changed lines only** (diff-informed), and
  environment variables count as untrusted there too: the benchmark's `BENCH_TRACE=<file>`, a
  path from a variable written with request data, was two high and two medium alerts on #679
  (fixed: `BENCH_TRACE=1`, a file the server names, only what the server knows itself in it).
- **`vendored-updates.yml`** (daily, 06:45 UTC), 2026-10-01, U1: the two vendored files no
  other workflow watches. (The silero VAD model's job, which opened a PR on
  `vendored/silero-vad-<tag>` for a newer model, went with the speech detector on
  2026-10-10.) **vtt.js:** a dash.js release that changes `contrib/videojs-vtt.js/vtt.js` gets an issue,
  "vtt.js changed in dash.js <tag>", with the changed-line count and a compare link: a
  person moves `tools/verify-vtt.mjs`'s tag and re-runs `verify:vtt`. Each item
  is never raised twice (closing it skips that release), closes itself once its
  pin reaches its tag, and a newer release's item closes older ones. On 2026-10-01 both
  were current in effect: silero-vad v6.2.3 and dash.js v5.2.1 publish the same bytes as
  the pins (v6.2.1, v5.1.0). `tests/workflows/vendored-updates.test.sh`: 10 scenarios
  (real git pushing to a local bare origin), and 7 undone rules each fail it.
  **Adapted copies** (job `sources`, 2026-10-01 to 2026-10-22, removed): it watched the
  upstream file of each copy in `tools/vendored-sources.json` (knob.mjs, crosstalk/fft.mjs and
  vad/vad.mjs until 2026-10-10, when they went with the audio settings and the speech
  detector; StreamSaver.mjs last) and opened "Vendored source changed upstream: ..." when
  upstream changed it after the copy's ref. StreamSaver.mjs keeps only StreamSaver.js's API
  name (`streamSaver.createWriteStream`): its body is FastStream's own OPFS and memory sinks
  (every save uses them since 9ef061b1; the ServiceWorker transport it was taken for is gone,
  `StreamSaver.mjs`'s `createWriteStream` comment says why), so an upstream change had
  nothing to port, and the job, its list and `tests/workflows/vendored-sources.test.sh` went.
- **`privacy.yml`** (2026-10-24, the owner's ask): every pull request and push to `main` runs
  `tools/privacy-check.mjs ci` over every tracked file, the new commits (messages, identities,
  what each adds) and the branch name, with the `PRIVATE_WORDS` secret; it names the place and
  the rule, never the text, since the log is public. The same tool is the commit and push
  guard in `.githooks` (`pnpm install`'s `prepare` turns them on). Its first run followed a
  clean-up of the files: the sites and titles of the owner's reports became made-up names,
  his private paths and a private claude.ai link went. The history before it still holds them.
- **`dependency-review.yml`** fails a PR that adds a package with a high-severity advisory.
  Since 2026-09-30 it also runs on `workflow_dispatch`, which `patched-libraries.yml` sends
  next to CI's: its PRs are opened by the workflow token, so the `pull_request` run waits
  for an approval, and a lockfile change from outside Dependabot went unreviewed (the
  upstream sync's too, until 2026-10-09). A dispatched run compares `main` with
  the commit's hash (`base-ref`/`head-ref`; the compare API answers 404 for an unencoded
  branch name with a `/`). Checked on two probe branches off `main`: brace-expansion
  2.1.4 -> 2.1.3 failed on its three high advisories, the fixed lockfile passed.
  `update-prs.yml` names a review that did not pass in its comment on those PRs.
- **`build.yml` was removed**: CI already builds and uploads the same zips.
- **The fork no longer follows upstream (2026-10-09, the owner's decision).** FastStream here
  is Firefox-only and maintained on its own, ahead of upstream (Andrews54757/FastStream,
  Chrome first); an upstream change matters only as a fix this fork's code may need too,
  ported by hand. `sync-upstream.yml` (2026-09-10 to 2026-10-09: upstream merged into a
  `sync/upstream` PR daily, and `update-prs.yml` judged it) was removed, with its tests and
  every `sync/upstream` case in `update-prs.yml`, `ci.yml`'s hand-off and
  `dependency-review.yml`. The last sync PR (#368) was closed: of its 18 commits, 13 were the
  owner's own upstream PRs, the security fix came from his report and was here already, "Fix
  yt" has no code to apply to, V1.3.78 is a version bump; the aspect-ratio option (#552) is a
  feature for his decision. `docs/history/upstream-sync-log.md` keeps the record of the merge years.
- **`upstream-watch.yml`** (2026-10-09) runs daily (06:00 UTC) and lists upstream's commits
  not reviewed yet in one issue, "Upstream: N commit(s) to review"; when upstream moves again the issue is updated and a comment says how many
  came. Each commit names its files, those this fork still has in
  bold, and "fix?" when its message speaks of a fix, a bug, a crash, a leak or security; a
  commit touching only files this fork does not have is listed apart. **Closing the issue
  marks its commits reviewed**: the next run starts at the closed issues' upstream commit
  (`<!-- upstream-head: ... -->`) nearest upstream's head, whatever order they were closed
  in, leaving out one upstream no longer has (a force-push); without one, at what `main`
  last merged. Nothing is committed for it (a push to main releases). Opening an issue again
  means "not reviewed after all": its commits are listed again. Another project's text is made safe: `<`
  escaped (a fake marker in a subject was read first), `@` defused, `#123` written as
  upstream's. At most 60 commits and 8 files a commit are listed. Permissions: contents read,
  issues write. "Upstream watch failed" is opened on a failure and closed by the next clean
  run. `tests/workflows/upstream-watch.test.sh` (real git, stub `gh`; the escaping and
  where the list starts each fail a check when undone).
- **The secrets** that can do harm are no repository secrets any more: the AMO keys are the `release`
  environment's (main only; tags `v*` too until 2026-12-06, when `release.yml` stopped
  signing), `UPDATE_PRS_TOKEN` the `update-prs` one's (main only), so no other branch's
  workflow can read them; the jobs that use them name the
  environment with `deployment: false` (no deployment records), and
  `tests/unit/workflowSecrets.test.mjs` fails for a job that reads one without it
  (docs/maintenance.md, "Secrets in environments").
- **`patched-libraries.yml`** + `tools/check-patched-updates.mjs` + `tools/recut-patch.mjs`
  (2026-09-25): Dependabot ignores the six libraries in `patchedDependencies` (a bump
  leaves the patch unapplied), so for each new version this re-cuts the patch itself.
  Clean, checks passed: a PR from `patched/<name>-<version>`, with CI dispatched on it (a
  push by `GITHUB_TOKEN` starts no workflow; `gh workflow run` does). Conflict or failed
  check: an issue with the tool's report. Both
  never raised twice (issue or PR titles, any state), closed when
  the patch is cut against that version or newer; closing one by hand skips the
  version. Runbook: `docs/updating-patched-libraries.md`. The tool reproduces every
  current patch byte for byte and replays the hand-cut hls.js 1.7.2 -> 1.7.3 upgrade
  exactly; the workflow step was dry-run in WSL with a stub `gh` and stub tools (every
  path: PR, issue, too new, already raised, caught up, no longer patched, push).
  `tests/unit/checkPatchedUpdates.test.mjs` fails if Dependabot's ignore list and
  `patchedDependencies` drift apart; `tests/unit/recutPatch.test.mjs` covers the tool.
- **Patched libraries: two jobs** (2026-11-15, SEC-3 of the review of 2026-11-13). The re-cut
  installs the new release. pnpm runs install scripts only for the packages `allowBuilds` lists,
  but a release can depend on a new version of one of those: in one job with the write token,
  such a script could read the token from the step's environment, or plant something in the
  later steps through `$GITHUB_ENV`. Now `recut` (contents, issues and pull requests read - the
  issues endpoint lists pull requests only to a token that may read them; no pnpm cache, whose
  post step would save the store the release went into under main's key) installs, re-cuts and
  hands each result on as the artifact `recuts` (one folder per library: `library.json`,
  `report.txt`, `outcome` - `cut` with `change.patch` from `git format-patch`, or `stopped`);
  `publish` (the write permissions) installs nothing, closes and supersedes as before, and
  publishes what it was handed in order. As that came from a job that ran foreign code, it is
  checked first: the name and versions as npm has them (no shell or path characters), the link
  a release page on npm or GitHub, and the change, applied with `git am` onto main, may touch
  `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `patches/*.patch`,
  `tools/sync-vendor.mjs` and `.github/dependabot.yml` only, as plain files (no link, submodule
  or executable bit); anything else stops the run before a push. The list is taken with
  `--no-renames`: a rename shows only its new name, so a file off the list could be moved into
  `patches/` unseen. A push to main skips `recut` and only closes.
  `report` opens the failure issue for either job. `tests/workflows/patched-libraries-publish.test.sh`
  runs the publish step with a real git repository, a bare origin and a stub `gh`: a clean re-cut
  becomes a branch, a pull request and two dispatches, a stopped one an issue; a change to a
  workflow, a workflow moved into `patches/`, an executable patch, a name with a `;` and a link
  elsewhere fail with nothing pushed or opened (each check, broken by hand, turns it red).
  What stays: code that runs in `recut` runs on main's ref, and a runner's user may use sudo, so
  it could take the job's cache token from the runner and write a cache entry other workflows
  restore. Since 2026-11-16 both of its installs (the workflow's and the tool's, after the
  version bump) run with `--ignore-scripts`, as `npm pack` already did: no install script
  runs there, and no code of the new release runs at all (it is only diffed and patched). What
  runs is main's own locked tools (ESLint, the scripts in tools/), as in CI.
- All of it was dry-run with a stub `gh` against the real upstream history (sync: adopted
  -> closed, push -> no rebuild, new release named, comment only on upstream movement;
  patched libraries: open once, no duplicates, close when caught up or unpatched).
- **`mutation-tests.yml`** (2026-10-01 to 2026-10-22): Stryker over the unit-tested modules,
  weekly. Removed with Stryker: its reports (about 4,700 mutants not caught, 64.6% to 68%)
  were closed by hand each week and no fix came from them, while it carried a 131-line patch
  of its vitest runner, an override and 34 MB of packages. The fixes kept their own check: a
  hand-made mutation of each one, which its test must catch.

## Firefox API watch

`firefox-api-watch.yml` (once a quarter: 07:40 UTC on each of the first seven days of January,
April, July and October) tells the owner what each new Firefox Stable release changed that could
break or improve FastStream. It sits beside `firefox-stable.yml`/`firefox-beta.yml`,
which run the e2e suites on a new Firefox and open an issue when they fail: those catch what
broke, this one what changed. The logic is `tools/firefox-api-watch.mjs`; what counts as
relevant is `tools/firefox-api-watch.topics.mjs`.

- **Once a quarter, not once a release** (the owner, 2026-11-25): an issue every four weeks was
  too often for what is information, not breakage. A quarter's run reviews the current release
  and the four before it (`DefaultLookback` 5: a quarter holds up to four releases, and one whose
  notes were still in progress at the last run comes too); what was posted is never repeated.
  The first day does the review; the next six stop after the version check (the cache entry),
  unless a source was down or the newest release's notes were still in progress, so an outage
  costs a day, and a "Firefox API watch failed" issue it opened closes with the next clean run.
  Run it by hand (Actions, "Firefox API watch") for a review in between.

- **Sources, all machine-readable** (checked 2026-11-13): product-details
  (`firefox_versions.json` for the current Stable, `firefox_history_major_releases.json` for the
  dates; no hard-coded calendar, so a delayed release is simply seen later); MDN's notes for
  developers as markdown from mdn/content (`files/en-us/mozilla/firefox/releases/<N>/index.md`;
  bullets carry `bugzil.la` links; a page still in Beta says "work in progress"); the newest
  `@mdn/browser-compat-data` tarball from npm, its sha512 checked against the registry (features
  whose Firefox `version_added`/`version_removed` is N, without a preference); Bugzilla REST
  (`cf_status_firefox<N>` fixed/verified: all WebExtensions bugs, about 6 a release, and Core
  media/network bugs only with a doc/compat keyword or a media term in the summary; unfiltered,
  Core media alone is about 50 a release); the add-ons blog feed (posts naming the release).
- **Relevance is measured against the code**, not guessed: the namespaces `chrome.*`/`browser.*`
  calls, the manifest's keys and permissions, and each change's names searched in the tracked
  files under `chrome/` (git's list; the walk without what `.gitignore` names when git cannot
  tell, as in the WSL copy). A dotted name or a member with its interface in the same file is
  high confidence; a bare distinctive name medium; a topic keyword only, low. A WebExtensions
  note about an API the extension does not use (userScripts, themes, publicSuffix) is dropped.
  One that names only parts of a used namespace the code never calls (`tabs.discard`, while it
  calls `tabs.sendMessage`) says "never calls" them; a fix or change to such a part goes with
  the low ones, a new part keeps its priority, as one the code could start to use. A type
  (`tabs.Tab`) never counts as uncalled: the code reads it through the objects it is handed.
  "Never calls" errs towards called: the part's name alone in a file that names the namespace
  counts, as `background.mjs` reaches `(chrome.webRequest).filterResponseData` through a cast
  and `menus` through a stored namespace (deepseek's review found the gap).
  Firefox 161's review (2026-11-25) had two such bugs among its five medium findings.
  Items about the same bug, BCD feature or API merge into one finding. MDN's "Developer Tools"
  notes are skipped; its WebDriver notes count only when they can break the e2e harness. A dry
  run over 153-160 (2026-11-13) gave 96 findings for the eight releases: 6 high, 43 medium,
  47 low. The six high ones were real: decodingInfo() never resolving on Windows, range
  requests through a service worker, storage.local auto-reset, PiP events, two WebCodecs fixes.
- **Firefox for Android** (2026-11-20; a bonus platform, `build-and-release.md`): only its
  WebExtensions changes count. BCD's `firefox_android` column gives an item of its own where it
  differs from the desktop's (a key of its own, so the same change on the desktop later is still
  news); Bugzilla's "Firefox for Android: WebExtensions" is read too (1-2 bugs a release), and
  WebExtensions bugs naming Android, GeckoView or Fenix are kept; a Core bug naming them, a web
  API's Android column and a note "for Android" outside the add-on section are dropped, as
  before. Such a finding says "Firefox for Android only", sits one priority lower and points at
  `firefoxAndroid.test.mjs`. A WebExtensions note or bug naming a desktop platform too
  (`desktopText`: desktop, Windows, macOS, Linux; "Windows" with its capital, as the word
  "windows" and the API `windows.create` are no platform) is the desktop's. Merged with the desktop's change of the same API, Android's is listed in the
  finding but sets neither its kind nor its priority (a removal on Android does not make a
  desktop feature a compatibility risk). A dry run over 150-152 added five, all low: among them
  `tabs.query({windowType})` broken on Android, which `TabTracker.mjs` calls. The code index
  sees `chrome.windows?.create` too: what Android lacks is called behind optional chaining.
- **The issue is write-once.** The bot opens "Firefox API Watch: starting with Firefox N" with the
  first release in its body and adds every later release as a comment, in version order. It
  never edits or deletes what it posted: upstream-watch rewrites its issue body each time, which
  here would lose the owner's ticks, and a read-modify-write of a body races with his edits
  (GitHub has no conditional PATCH). Closing the issue means "reviewed": a closed issue is never
  touched, and its markers still count, so nothing is listed twice.
- **State lives in the posts.** Each section carries `<!-- firefox-api-watch:release N -->`,
  each finding `<!-- ffw-item bug:123 bcd:<hash> mdn:<hash> -->` (all its keys). A BCD key is
  the change (feature, release, added or removed), so a feature taken out after it was reported
  as added comes again. A finding is news when one of the items merged into it has a key of its
  own not reported before (its bugs and BCD change; a note without either, its text's hash): a
  note reworded under the same bug is not news, a new note merged with a reported one is.
  Markers are read from the bot's own issue bodies and comments only (another user's post or a
  non-watcher issue is never a record), in their exact form. Outside text is made safe (`md()`):
  no HTML, `@`, `#N`, `GH-N` and short commit hashes broken with a zero-width space, brackets
  and backticks escaped, no autolink; links only to Mozilla/MDN hosts, and on github.com only to
  the specs' and Mozilla's owners (a link to this repository's issue would put a reference on
  it). Comment openers are taken out of code spans until none is left (one pass let
  `<!<!---- x --->->` become a marker: an independent review found it). A marker cannot be
  forged (property-tested). Several notes merged into one finding are all shown ("Also in the
  notes"): the finding's kind may be another note's. Nothing is committed: a push to main
  releases.
- **When a release is reviewed:** the window is the current Stable and the two before it, from
  Firefox 161 on (older ones by hand: the dispatch's `from`). A release waits while MDN has no
  notes or still calls them a work in progress, up to 10 days after it shipped; after that it is
  reviewed anyway (without MDN's notes when there are none, said in the section). A source
  that is down (no answer, 5xx, 408, 429) leaves the release for the next run, and a release
  never posted holds back the ones after it, so the sections stay in version order. The run
  fails, and opens "Firefox API watch failed", when a source answers wrongly (a 4xx, bad JSON,
  a tarball whose hash does not match, 1000 bugs or more for one query) or the newest release
  is still unreviewed 10 days after it shipped (a source that stays down). An older release
  that times out while it is looked at again is no failure: it had its days as the newest. A
  change Mozilla adds to a release after it was posted comes as "Firefox N - added after its
  first review".
- **Light days:** once every release in the window was reviewed, the Actions cache entry
  `firefox-api-watch-<current>` (a file holding the version) lets later runs stop after the
  version check until the next release. It is only a shortcut: a lost entry costs one more
  review, which finds everything reported and posts nothing.
- **Concurrency:** one run at a time (`concurrency`, not cancelled); right before posting, the
  open watcher issues are listed again and the chosen one's state read again, so an issue closed
  meanwhile is left alone and a new one opened; of two open ones the oldest gets the comment. The
  issue a run posted to is tried too, as GitHub's list can lag behind an issue just opened. An
  issue closed between that read and the comment gets the comment (closed, not reopened): GitHub
  has no conditional write. The failure issue is found by its title, as every workflow here does.
- **Permissions:** `permissions: {}` for the workflow, `contents: read` + `issues: write` for the
  job; no secret, no environment. It never pushes or dispatches, so it cannot start a release.
- **By hand:** `node tools/firefox-api-watch.mjs --dry-run --no-github --from 158 --to 160` prints
  what it would post from the live sources without reading GitHub; the workflow's dispatch takes
  `dry_run` and `from` (a version; anything else is refused before the script runs).
- **Tests:** `tests/unit/firefoxApiWatch.test.mjs` (sources through a fake fetch, GitHub in
  memory: first run, append, ticks and notes kept, close then a new cycle, missed releases,
  repeated runs, stale state, nothing relevant, notes missing or in progress, sources down or
  wrong, partial failure and recovery, late additions, foreign and broken markers, version
  order, a list that lags, a later change to a reported feature, merged notes, folding),
  `firefoxApiWatch.property.test.mjs` (`md()` and `safeUrl()` against adversarial text), and
  `tests/workflows/firefox-api-watch.test.sh` (the real step with a stub `gh` and file sources:
  arguments, the memo outputs, the "from" input refused, the failure issue).
- **Tuning:** a false positive is fixed in the topics file (a keyword too broad, a Bugzilla
  summary pattern for `excludeSummary`, a platform area for `excludeText`), with a unit test
  case; the last dry run's numbers above say what "normal" looks like.

## OpenSubtitles live check

`opensubtitles-live-check.yml` (Mondays 06:25 UTC, and by hand) checks OpenSubtitles' API the
way FastStream uses it, against the real service, through the extension's own `apiRequest`
(`tools/opensubtitles-live-check.mjs`): a search without an account; with the account in the
`OPENSUBTITLES_USERNAME` and `OPENSUBTITLES_PASSWORD` repository secrets, a sign-in (and how
long its token lasts), the downloads left, and that a token OpenSubtitles does not take (a
broken copy of the one it gave) is answered 401, which "Stay signed in" waits for
(docs/notes/player.md, "OpenSubtitles sign-in").

- **It does not sign out.** The first version did, and ended the owner's sign-in in their
  browser: an account has one token at a time, the same in every sign-in until it ends
  (measured 2026-12-04: a sign-in two hours after the browser's got a token with 22 hours left,
  the next one after the check's sign-out a fresh 24-hour one).

- **Uses none of the account's downloads:** it downloads no subtitle. One sign-in a run, as
  OpenSubtitles takes one a second per IP.
- **Its output is a public Actions log:** it prints only statuses, and masks the username and
  password in OpenSubtitles' own words too (a refusal could quote them back).
  `tests/unit/opensubtitlesLiveCheck.test.mjs` holds it to that.
- **Not on pull requests:** a fork's gets no secrets, and OpenSubtitles being down must not
  hold up a merge. Without the secrets it checks the search only (the summary says so).
- **The script writes no file:** the workflow copies its output into the run's summary with
  `tee` (CodeQL's js/path-injection flagged a path taken from `GITHUB_STEP_SUMMARY`).
- **A failure** opens "OpenSubtitles live check failed" (commented on when it fails again); the
  next clean run closes it. The search failing alone means OpenSubtitles or its key; the
  sign-in failing with "invalid username/password" means the secret's account (an
  opensubtitles.com account, not .org).
- **In Node** apiRequest's User-Agent command is skipped (only the extension's background sets
  it), so the requests go with Node's own User-Agent; OpenSubtitles took that on 2026-12-04.

## Firefox VPN live check

`firefox-vpn-live.yml` (Mondays and Thursdays 05:40 UTC, and by hand) runs `pnpm run test:vpn`
(`tests/e2e/vpn-specs`, `wdio.vpn.conf.mjs`) on Firefox Stable and Beta, signed in to a Mozilla
account kept for it: the real Firefox VPN, which CI's stand-in (`ext-specs/firefox-vpn.e2e.mjs`)
cannot show (docs/notes/player.md, "Firefox VPN").

- **What it checks:** Mozilla's servers carry a page's requests (an echo service sees another
  address than without the VPN), on a proxy VpnProxyMirror can copy (`copyable`: a move to a
  type it cannot copy fails here first); FastStream's own requests go direct without the
  "proxy" permission and through Mozilla's servers with it (the echo service's answer, and each
  of its requests for the video read in Firefox with its proxy: `https` on 2026-12-10), and the
  player plays. The direct address is read from Node, which never goes through the VPN, at each
  check. With `proxyFor` disabled the second test fails (measured 2026-12-10). No address is
  printed.
- **The site is example.com, rewritten:** Firefox VPN leaves a page on a local address, and all
  it loads, alone, so no local server can be the site. FastStream opened no player for a video
  added to example.com's own page, but does for the page rewritten with `document.write`, as on
  a local page (measured 2026-12-10).
- **Its data:** MDN's flower.mp4 (1.1 MB, from Mozilla, CORS and byte ranges; the page asks for
  its first kilobyte only) and api.ipify.org: a few MB a run of the account's monthly data.
- **The sign-in:** the account's `signedInUser.json`, base64, is the `FIREFOX_VPN_ACCOUNT`
  secret of the `firefox-vpn` environment (main only, `deployment: false`), so never on pull
  requests. Only the test step reads it, into a folder it makes and removes, at a fixed place
  in the temp folder (`tests/e2e/vpnSignIn.mjs`; a path from a variable is CodeQL's
  js/path-injection, 2026-12-10); a folder already there fails the step. Every value in it is
  masked, and no logs are uploaded. The VPN needs no more of a profile than that file and
  `browser.ipProtection.enabled` (measured: a copy of that file alone signs in and connects);
  `wdio.vpn.conf.mjs` copies it into a temporary profile folder, which it removes, and gives
  Firefox the folder's path: a zip in the capabilities would be printed with a failed session
  request. `identity.fxaccounts.account.device.name` makes the account list it as "FastStream CI".
- **Mozilla's account server:** an automated Firefox has a dummy for `identity.fxaccounts.auth.uri`
  (`https://{server}/dummy/fxa`), so `wdio.vpn.conf.mjs` sets the real one. Without it the check
  passed for one day, on the OAuth tokens copied with the sign-in, and then waited for new ones
  until "Timed out after 30000 ms" (#1051, 2026-12-13); the sign-in itself was still good.
- **Enrolling:** a profile new to the account's VPN reports `unauthenticated` until
  `IPPFxaActivateAuthProvider.enroll()`, which the spec calls (the VPN panel's button does the
  same), then `IPPProxyManager.start(true)`. These are Firefox internals
  (`moz-src:///toolkit/components/ipprotection/`): a renamed one fails the setup.
- **No automatic sign-in:** Mozilla's sign-in page answers a WebDriver-driven Firefox with a
  captcha ("Client Challenge"), so the sign-in is renewed by hand (docs/maintenance.md,
  "Secrets in environments").
- **A failure** opens "Firefox VPN live check failed" (commented on when it fails again); the
  next clean run closes it, a cancelled one does neither (`tests/workflows/firefox-vpn-live.test.sh`).
  The setup asks Mozilla first whether the sign-in still holds, so one that ended (signed out,
  the password changed) says "the test account is signed out"; any other failure there names its
  step. Only the first calls for a new secret.

## Issues anyone can open

The repository is public: anyone can open an issue, and comment. `mpv-updates.yml` took any
open issue titled "mpv update failed: ..." for its own, and a report key in anyone's comment
for one it had made - a stranger's comment could silence a real failure. It now takes only
its own issue (`author.login == "app/github-actions"`) and only its own comments
(`github-actions[bot]`). Test: `tests/workflows/mpv-updates-report.test.sh`, which takes the
lookup and `report()` out of the real step.

The other failure reporters still find their issue by title alone. Left so, weighed: someone
else's issue of that title only gets the "failed again" comments, on an issue the owner sees
open; nothing is silenced. (34 lookups and their fixtures, for no lost report.)

`tools/privacy-check.mjs` read an added line starting `++ ` as the next file's header (the diff
row is `+++ ...`), and checked nothing of it; a header is now only a `+++` row between a
`diff` row and its first hunk. And a pushed annotated tag's message and tagger, in no commit,
went out unchecked; they are checked. Tests: `privacyCheck.test.mjs`.

`tools/security-overrides.mjs` declined an alert as "stale: no vulnerable version in the
lockfile" when the lockfile held only a prerelease of the package, which it never checks
against the range; the issue then read as if the alert were fixed. It now names the
prerelease as not checked. Test: `securityOverrides.test.mjs`.

## Tools: reasons behind the code

### tools/e2e-spec-weights.mjs

- **timesFromLog** - a spec file's time runs from the line before its "PASSED in firefox" (the previous spec's line, or WebdriverIO's "Execution of N workers started at"), never from the step's first line, which gh may label "UNKNOWN STEP".
- **mergeWeights** - a spec that needed its retry, or that the run did not reach, keeps its old weight; a spec no longer in the suites is dropped.
