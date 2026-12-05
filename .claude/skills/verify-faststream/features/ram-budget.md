# The RAM budget

FastStream keeps downloaded video in RAM up to the amount the user picked (Options > Download and storage,
"RAM for video (all tabs)"), shared by all open players, and the rest on the disk, or lets it go ("RAM only") to be
downloaded again when needed.

## Sub-features

- `budget-fits`: a video that fits stays in RAM and nothing is written to the disk.
- `budget-ram-only`: with "Keep video on disk" off, what does not fit is let go of, and it still plays again.
- `budget-to-disk`: what does not fit goes to the disk and plays from there.
- `budget-zero`: a budget of 0 keeps only the next seconds in RAM.
- `budget-many-tabs`: several players together hold no more than the one budget, and a closed tab's files go.

## How to get to it (user POV)

- Options > Download and storage: "Where to keep downloaded video" (RAM then disk, RAM only, disk only) and
  "RAM for video (all tabs)".
- Play several videos in tabs at once.

## Driving it with wdio

Preconditions:

- The doctor passes. Nothing else is running an e2e suite.

- **One player.** `node_modules/.bin/wdio run tests/e2e/wdio.conf.mjs --spec tests/e2e/specs/ram-budget.e2e.mjs`
  (the web build). Proof: the four tests named after `budget-fits` .. `budget-zero` pass; the log's `fits:`
  line shows `files: 0`.
- **Many tabs.** `node_modules/.bin/wdio run tests/e2e/wdio.extension.conf.mjs --spec
  tests/e2e/ext-specs/many-tabs.e2e.mjs`. Proof: it passes, and the log shows the most RAM all tabs held at
  once (it stays under the budget plus each player's slack).
- **Evidence.** The run's log.

## Gotchas

- `ram-budget` runs on the plain web build (`wdio.conf.mjs`, served over http), not the installed extension.
  To prove extension-only behaviour, use an ext-spec.
- The budget is kept once a second, on the client's tick. A short burst over it is normal; the specs allow for it.
- What a kept buffer costs in Firefox's main process is outside the budget: see [kept-buffer-ram.md](kept-buffer-ram.md).
