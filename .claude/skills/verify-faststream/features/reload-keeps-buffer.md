# A reload keeps what was downloaded

A user who reloads a page with FastStream's player, or reopens a closed tab within the keep time, gets the
video back without it downloading again: the reloaded player plays from what the gone one handed over.

## Sub-features

- `reload-ram`: what was in RAM is taken back; the new player asks for none of it again.
- `reload-slow-page`: a page that takes longer than 3 s to come back still gets it.
- `reload-disk`: what was on the disk is taken back too, and the old player's files are deleted.
- `reload-expire`: what nobody takes back within the keep time is let go of, files and all.
- `reload-long`: a keep longer than 20 s survives Firefox unloading the idle event page (it goes to the disk).
- `reload-ways-back`: links issued anew (a new signature, another host or a token in the path) still find it.

## How to get to it (user POV)

- Watch a video on a page FastStream takes over, then press F5; or close the tab and reopen it (Ctrl+Shift+T).
- Options > Download and storage > "Keep video after a reload or closed tab".

## Driving it with wdio

Preconditions:

- The doctor passes. Nothing else is running an e2e suite.

- **All of it.** `node_modules/.bin/wdio run tests/e2e/wdio.extension.conf.mjs --spec
  tests/e2e/ext-specs/reload-keeps-buffer.e2e.mjs --spec tests/e2e/ext-specs/reload-takes-over.e2e.mjs --spec
  tests/e2e/ext-specs/keep-buffer-long.e2e.mjs --spec tests/e2e/ext-specs/keep-buffer-ways-back.e2e.mjs`.
  Proof: each `it(...)` named after its sub-feature passes, and the run ends with `Spec Files: 4 passed`
  (about 5 minutes).
- **One sub-feature.** Add `--mochaOpts.grep "keeps what was on the disk"` (or another test's words).
- **Evidence.** The run's log with the `PASSED` lines.

## Gotchas

- These specs prove the video is taken back; they do not measure memory. For that, see
  [kept-buffer-ram.md](kept-buffer-ram.md).
- `keep-buffer-long` lowers `extensions.background.idle.timeout` to 2 s for its run and puts it back after.
- The players in these specs hold small videos, under the 500 MB hand-over cap. A video above the cap is
  only partly taken back by design.
