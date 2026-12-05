# FastStream verification map

The maintained list of what a user can do with FastStream and how to prove each in a real Firefox. Read
[../SKILL.md](../SKILL.md) first (launch, doctor, evidence, cleanup); then use the feature's file as the recipe.

## Baseline

- The extension is built from this checkout (`node tools/verify-doctor.mjs` passes).
- Every run gets a fresh Firefox profile. Options start at their defaults unless the recipe sets them.
- Video comes from a local server in the spec, never from a real site, unless the feature says so.

## Conventions

- Each feature file has a title, one paragraph saying what the user sees, then exactly these sections:
  `Sub-features` (short ids), `How to get to it (user POV)`, `Driving it with wdio` (it starts with
  `Preconditions:`, then pairs each action with the command and the output that proves it), and `Gotchas`.
- A recipe names its spec and the lines of output that prove each sub-feature. A sub-feature that cannot be
  reached is reported with the command tried and what was missing, never as verified through another path.
- No implementation detail here beyond what a driver needs: spec files, settings, observable output.

## Features

- [Kept video and Firefox's RAM](kept-buffer-ram.md): how much RAM Firefox holds after a page with the player
  closes or reloads.
- [A reload keeps what was downloaded](reload-keeps-buffer.md): the reloaded player does not download it again.
- [The RAM budget](ram-budget.md): RAM up to the budget, the rest on the disk or let go of.
- [OpenSubtitles sign-in](opensubtitles-signin.md): signing in, the data permission, staying signed in.
