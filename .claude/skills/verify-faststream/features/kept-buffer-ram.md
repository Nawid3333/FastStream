# Kept video and Firefox's RAM

When a page with FastStream's player closes or reloads, the video it downloaded is kept for a moment, so a
reload does not download it again ("Keep video after a reload or closed tab"). The user sees Firefox's
memory in the Task Manager: it must go back down once the page is gone, and after a reload it must not
hold the video twice.

## Sub-features

- `ram-close`: after the page closes, Firefox's memory is back to its level before the video within about a
  minute. With the keep setting Off, within seconds.
- `ram-reload`: after a reload, the main process does not keep a copy of the video beside the reloaded
  player. At most about 500 MB is handed over, and the main process is back to normal within a minute.
- `ram-keep-off`: with the keep setting Off, nothing is handed over.

## How to get to it (user POV)

- Watch a video on a page that FastStream takes over, until a lot is downloaded, then close the tab.
- The same, then reload the page.
- Options > Download and storage > "Keep video after a reload or closed tab": Off, 20 seconds, ... 1 hour.

## Driving it with wdio

Preconditions:

- The doctor passes. Nothing else is running an e2e suite.
- Try it small first: `VERIFY_TARGET_MB=100 VERIFY_WATCH_S=30`.

- **Close.** `VERIFY_MODE=close VERIFY_TARGET_MB=2500 VERIFY_WATCH_S=90 E2E_TEST_TIMEOUT_MS=900000
  node_modules/.bin/wdio run tests/e2e/wdio.extension.conf.mjs --spec tests/e2e/verify-specs/ram-after-page.e2e.mjs`.
  Proof: `[player open]` shows the page's process (`webIsolated(http://127.0.0.1)`) at about the video's
  size. The `[closed +Ns]` lines show `parent=` and `total=`. `ram-close` passes when `total` is near its
  `[before]` value by `+60s`.
- **Reload.** The same command with `VERIFY_MODE=reload`. Proof: "the reloaded player took back N MB" (about
  500 at most), then `[reloaded +60s] parent=` near its `[before]` value while the player still holds the
  whole video ("holds N MB at the end").
- **Keep Off.** The close command with `VERIFY_KEEP_S=0`. Proof: `[closed +1s] total=` already near `[before]`.
- **Evidence.** The JSON whose path the run prints (`output/verify/ram-<mode>-<time>.json`) and the run's log.

## Gotchas

- Measured on 1.3.82.265 before the fix (#900, `docs/notes/storage.md`, "A reload keeps the buffer"): close =
  main process 5.2 GB for about 45 s with 2.6 GB in RAM; reload = 5.3 GB for as long as the video was open.
  Numbers like those mean the hand-off regressed.
- A player in a tab of its own (not framed in a page) hands nothing over; drive a page.
- Memory goes back when the idle event page unloads (about 30 s after the last event): watch for at least
  60 s before you judge.
- "parent" is Firefox's main process. Compare trends between readings and runs; how close the absolute
  numbers are to the Task Manager's was not checked.
