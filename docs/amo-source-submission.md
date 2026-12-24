# Build instructions for AMO reviewers

This add-on is assembled by a build script, so AMO's source-code submission
requirement applies. This document is the reviewer-facing half of that: it
describes how to reproduce the submitted package from the source archive.

Everything below was run on the exact commit the submission was built from.

## Build environment

| | |
|---|---|
| Operating system | Any of Linux, macOS or Windows. CI builds on `ubuntu-latest`. |
| Node.js | 22 or newer. `localescript.mjs` uses `Set.prototype.difference`, which Node 20 lacks; `engines` in `package.json` says `>=22`. CI uses the major in `.nvmrc`. |
| Package manager | pnpm 12, the exact version pinned by the `packageManager` field in `package.json` (installed with npm, or with corepack on Node 24 and older). |
| Network access | Needed for `pnpm install` only. The build itself is offline. |

No compilers, native toolchains or system libraries are required. The
WebAssembly binary the package ships (FFmpeg's Dolby decoder, from npm) is
prebuilt and is **not** compiled by this build - see "Prebuilt binaries" below.

## Reproducing the submitted package

From the root of the source archive:

```sh
npm i -g pnpm@<the version in packageManager>   # or, on Node 24 and older: corepack enable
pnpm install --frozen-lockfile
pnpm run build:keep
```

That produces the submitted add-on at:

```
built/firefox-amo-faststream_video_player-<version>.zip
```

`build.mjs` moves it there from web-ext's artifacts folder
(`build_firefox_amo/amo/`). `build:keep` also leaves the same content
unpacked in `build_firefox_amo/` for inspection.

To confirm it is clean:

```sh
pnpm run lint:amo               # web-ext lint against build_firefox_amo
```

Expected result: **0 errors, 0 notices, 0 warnings** (measured 2026-11-13).
`docs/amo-linter-warnings.md` lists the warnings in third-party library code
that earlier builds had, and how each was fixed.

To compare a rebuild with the submitted package, unzip the submitted package
and run `node tools/hash-build.mjs <dir>` on it and on `build_firefox_amo`,
then diff the two lists. It hashes file contents (text with line endings
collapsed), so it shows real differences; the zips themselves also store
file times.

## What the build actually does

`pnpm run build:keep` runs three steps in order:

1. **`node tools/sync-vendor.mjs`** - copies the media libraries out of
   `node_modules/` into `chrome/player/modules/`. These are ordinary npm
   packages; where this project needed changes, they are applied by pnpm as
   patch files rather than by hand-editing the vendored copy. The patches
   are declared in `pnpm-workspace.yaml` under `patchedDependencies` and
   live in `patches/`, each named with the version it applies to (`ls patches/`):

   ```
   Coloris     dashjs     gif.js     hls.js     mp4box
   ```

   Besides the patches, `sync-vendor.mjs` itself makes a few small
   mechanical changes on the way (a UMD wrapper turned into an ES module,
   an added export, an inline source map stripped). The changes are in that script, not in an
   edited copy.

   This is the key point for review: every bundled library is a **pinned
   npm release plus a readable diff**, not an opaque vendored blob. The
   one exception is Coloris, which is not on npm: it is pinned to its git
   tag in `package.json` (`github:mdbassit/Coloris#v<version>`), and the
   lockfile records the commit and the tarball's hash. The version in the
   lockfile is the version that ships.

2. **`node localescript.mjs`** - with no arguments, it checks that every
   locale in `chrome/_locales/` has the English locale's keys and lists
   any missing or extra ones. It writes nothing (combining the message
   files is `pnpm run combine-locales`, not part of the build).

3. **`node build.mjs --keep`** - copies `chrome/` into each target's build
   directory, runs the source splicer, adjusts the manifest per target, and
   packages the result with `web-ext`. Without `--keep` the unpacked
   directories are deleted and only the zips in `built/` remain.

### The splicer

`build.mjs` preprocesses sources using `SPLICER:<TARGET>:` comments embedded
in the code (`tools/splicer.mjs`). Apart from the lines those comments remove or
insert, every script ships as it is in the tree (a missing final newline is
added). For the AMO target the
active tags are:

```
EXTENSION  FIREFOX  NO_UPDATE_CHECKER
```

YouTube support was removed from the source tree entirely (not just this
target) - `yt.mjs`, `googlevideo.mjs`, `YTPlayer.mjs`, the sandboxed
evaluator and `yt_runner.js` are deleted, not spliced out. You can confirm
this in the built output:

```sh
find build_firefox_amo -iname 'yt*.mjs' -o -iname 'googlevideo.mjs'   # no matches
```

On Windows, in PowerShell:

```powershell
Get-ChildItem build_firefox_amo -Recurse -Include yt*.mjs,googlevideo.mjs   # no matches
```

`NO_UPDATE_CHECKER` likewise removes `player/utils/UpdateChecker.mjs`, so
the add-on itself makes no version-check request; Firefox checks for
updates through the manifest's `update_url`, as for any self-hosted add-on.

## Prebuilt binaries

One since 2026-12-04 (until 2026-10-10 there were the speech detector's ONNX Runtime WebAssembly
and Silero VAD model, which went): FFmpeg's AC-3/E-AC-3 decoder, built to WebAssembly, which plays
Dolby Digital sound Firefox cannot decode (`player/players/DolbySound.mjs`). The manifest's CSP
allows WebAssembly for it (`script-src 'self' 'wasm-unsafe-eval'`); it allows no `eval`.

| Shipped file | From | SHA-256 |
|---|---|---|
| `player/modules/remux/mediabunny-ac3.worker.js` | `@mediabunny/ac3` at the version `package.json` pins, `dist/bundles/mediabunny-ac3.worker.js`, byte for byte | `48df474d2ad7486d7a9b35e279d5b05b83f32e74730786be76c4e7c9396bf72f` (the npm file and the shipped one) |
| `player/modules/remux/mediabunny-ac3.mjs` | the same package, `dist/bundles/mediabunny-ac3.mjs`; its `from "mediabunny"` imports point at `./mediabunny.mjs` (`tools/sync-vendor.mjs`, `toMediabunnyExtension`) | `9c51a33a72fd2259cb046b528fe655775ecf0953011211699efba554d456f9e2` (the npm file) |
| `player/modules/remux/mediabunny-ac3.ffmpeg-LGPL-2.1.txt` | the same package, `licenses/ffmpeg/COPYING.LGPLv2.1` | - |

- **The package:** `pnpm-lock.yaml` pins it with npm's integrity (the `resolution` of its
  `@mediabunny/ac3@<version>` entry); `pnpm install --frozen-lockfile` fetches exactly that tarball, and
  `tools/sync-vendor.mjs` copies the files. The two SHA-256 above are checked against the installed
  package by `tests/unit/amoSourceDecoder.test.mjs`: an update that changes either file fails there
  until this section is checked again.
- **The WebAssembly inside the worker:** built by the package's author with the commands in the
  package's `README.md` ("Building and development", "Provenance"): FFmpeg commit
  `60a2818f76dcd1fee3155b1791304af104a0fc1b` with the package's `patches/` applied, Emscripten
  4.0.21, and the package's `src/bridge.c`. The README gives the SHA-256 of the WebAssembly binary:
  `490fb5ba2d4e0dd8d49762f969e831191c1f2ad636b0658fea44e6950893a1d2`. Source:
  https://github.com/Vanilagy/mediabunny (`packages/ac3`).
- **Licences:** @mediabunny/ac3 is MPL-2.0; FFmpeg is LGPL-2.1-or-later (no GPL, version 3 or
  nonfree parts enabled, per the README). Both are named in `LICENSE.md`, and the LGPL's text
  ships beside the worker.

The provenance check for the one non-npm vendored file left with one (vtt.js):

```sh
pnpm run verify:vtt
```

Full narrative provenance for every third-party file - what it is, which
upstream release it came from, and exactly what was changed - is in
`docs/vendored-libraries.md`.

## Full verification (optional)

The complete suite the project gates commits on:

```sh
pnpm run verify
```

This runs eslint, TypeScript type-checking, unit tests, all three builds
(the GitHub zip, the AMO build and the web player), addons-linter against
both Firefox targets, browser end-to-end tests (WebDriver + Firefox),
extension-loaded end-to-end tests on the AMO build and on the GitHub build,
the extension in private windows (`test:pbm`), and the checks `verify:vtt`
and `verify:fsaunpack` (the archive-unpacking helper outside the extension).

The end-to-end tests require a Firefox binary and will download WebDriver
components on first run; they are not needed to reproduce the package.
