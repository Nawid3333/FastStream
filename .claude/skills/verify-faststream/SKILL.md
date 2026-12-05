---
name: verify-faststream
description: Prove FastStream (the Firefox video-player extension in this repo) behaves as claimed by driving the real built extension in a headless Firefox with WebdriverIO, and capture evidence (logs, per-process memory, JSON). Use before saying a player, buffer, storage, RAM, options or OpenSubtitles change works, or to measure a user report (RAM, reload, keep buffer) instead of guessing.
---

# Verify FastStream in a real Firefox

The surface is the installed extension: its player (a tab of its own, or framed in a web page it takes over),
its options page and its background. The harness is the repo's own e2e stack: WebdriverIO + geckodriver,
Firefox **headless**, the signed-build layout `built/firefox-amo-*.zip` installed as a temporary add-on with a
fixed UUID (`tests/e2e/wdio.extension.conf.mjs`). Each run starts its own Firefox with a fresh profile and
ends it. There is no long-lived instance to share.

House rules that bind every step (the owner's):
- Headless only. Never touch the owner's own Firefox or its profile. Nothing may pop up on his screen.
- One e2e run per machine at a time (fixed ports in 41800-41999).
- Never run the specs that start a real mpv: `ext-specs/mpv.e2e.mjs`, `mpv-episodes.e2e.mjs`,
  `options-mpv.e2e.mjs`, `classic-specs/mpv-suspend.e2e.mjs`. Always pass an explicit `--spec` list.
- Real streaming sites only on clean pages (uBlock Origin); the specs here use local servers.

## Launch

From the repo root (a scratch worktree works the same way: junction its `node_modules` and
`tests/e2e/fixtures` to the main checkout's, and never `pnpm run` there; call the tools directly):

```bash
node tools/sync-vendor.mjs && node localescript.mjs && node build.mjs --keep   # = pnpm run build:keep
node tools/verify-doctor.mjs
E2E_TEST_TIMEOUT_MS=900000 node_modules/.bin/wdio run tests/e2e/wdio.extension.conf.mjs \
  --spec tests/e2e/verify-specs/ram-after-page.e2e.mjs
```

Ready means the spec's first line of its own output, not the wdio banner. A run ends by itself
(`N passing` / `N failing`, then `Spec Files: ...`). Specs that use the plain web build instead of the
extension use `tests/e2e/wdio.conf.mjs` (for example `specs/ram-budget.e2e.mjs`). Mocha caps a test at
120 s unless `E2E_TEST_TIMEOUT_MS` is set. A missing fixture is built by the run's `onPrepare`, which needs
ffmpeg; in a worktree, the junction to the main checkout's fixtures avoids that.

Try a long run small first: the same command with a small `VERIFY_TARGET_MB` and `VERIFY_WATCH_S`, in the
foreground, before the long one.

## Doctor

`node tools/verify-doctor.mjs`. It is read only and exits 1 on the first problem it finds. It checks that
`built/` holds exactly one amo zip of `chrome/manifest.json`'s version, newer than every file under `chrome/`
(a stale build proves nothing); that the hls-ts fixtures are there; and that ports 41991 (the extension
suite's opener page) and 41950 (the verify specs) are free. A taken port means another e2e run, or a
leftover of one; see Cleanup. Run it before the first drive and again after any run that failed oddly.

## Drive

A recipe is a spec file run with an explicit `--spec`. The features map, [features/README.md](features/README.md),
says which spec drives which feature and what output proves it. Write a new verification as a spec under
`tests/e2e/verify-specs/` with a port of its own in 41800-41999 (`tests/unit/e2ePorts.test.mjs` checks they
are unique). CI never runs that folder.

Patterns the specs already use, so a new one need not rediscover them:
- **Options as a user saves them:** `inExtensionPage((options, done) => chrome.storage.local.set({options:
  JSON.stringify(options)}, () => chrome.runtime.sendMessage({type: 'LOAD_OPTIONS'}, ...)), {...})`.
- **A page FastStream takes over:** serve an HTML page with a `<video>` that fetches an `.m3u8`, and put the
  origin in `autoEnableURLs`. The player is then `iframe[src*="player/index.html"]`; `browser.switchFrame` into
  it, and `window.fastStream` is the client (`downloadManager.ramBytes()`, `fragments`, `options`).
- **Firefox's own state** (process memory, prefs, the event page): `browser.setMozContext('chrome')`, then
  classic `browser.executeScript(body, args)` (it may return a Promise). Go back with `setMozContext('content')`
  and `switchToWindow(savedHandle)`, because the handle is lost otherwise. Per-process memory:
  `ChromeUtils.requestProcInfo()`. about:memory's minimize: notify `child-mmu-request`, then
  `nsIMemoryReporterManager.minimizeMemoryUsage`.
- **Tabs:** `browser.newWindow()` does not change `getWindowHandle`; find the new handle by diffing
  `getWindowHandles()`. A background tab does not render, so buffer in the tab in front.
- **A long video:** `loopedPlaylist(seconds, '/seg/', {unique: true})` repeats the hls-ts fixture
  (about 0.26 MB a second) under distinct URLs. A local server is unpaced: about 150 MB a second.

## Evidence

- The run's own log: redirect wdio's output to a file outside the repo (the session scratchpad), and quote
  the lines that prove the claim.
- The verify specs also write JSON to `output/verify/` (gitignored), which survives cleanup. The
  `ram-after-page` spec writes every reading with every process's memory.
- Proof standards: drive the real user path (options as the options page saves them, a page that is taken
  over, a real close or reload), not internal setters. Record the state before and after, not only the end.
  For a change, run the same recipe on the old build and the new one, and say which numbers moved.
  Timing and memory claims need repeated runs: one run is an observation, not a measurement.

## Cleanup

A run ends its Firefox and geckodriver itself. After a run that was killed or timed out, look before you
kill anything. List `firefox.exe`, `geckodriver.exe` and `node.exe` whose command line names this run's
spec or wdio config, or the profile under the temp folder that geckodriver made, and stop only those:
never the owner's Firefox or VS Code. Then run the doctor again, so the ports are free. A scratch worktree
goes with `git worktree remove` after its junctions (`node_modules`, `tests/e2e/fixtures`) are removed
first, because a removal through a junction deletes the main checkout's files. `output/verify/` is kept.

## Helpers

- `tools/verify-doctor.mjs`: the doctor above (`node tools/verify-doctor.mjs`).
- `tests/e2e/verify-specs/ram-after-page.e2e.mjs`: Firefox's per-process RAM while a page holds a video and
  after it closes or reloads. Environment: `VERIFY_MODE=close|reload` (default close), `VERIFY_TARGET_MB`
  (default 100), `VERIFY_KEEP_S` (the "Keep video after a reload or closed tab" seconds, default 20, 0 = Off),
  `VERIFY_WATCH_S` (default 60). It prints `[label] total=... parent=...` lines and the evidence file's path.
