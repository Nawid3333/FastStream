# Vendored libraries: what was actually changed

Mozilla's stated objection to FastStream on AMO is that it ships "heavily
customized" copies of third-party libraries (hls.js, dash.js, and formerly
youtube.js - see "youtube.js" below, removed entirely 2026-09-10) rather
than official releases. This file measures that claim rather than assuming
it.

Method: fetch every candidate npm release, diff each against the in-tree
copy, and take the smallest diff as the base version. Reproduce with
`docs/hls.js-1.6.9-faststream.patch` - that reproduces the original 1.6.9
measurement. Today's patch is `patches/hls.js@1.7.5.patch`, applied by pnpm
(`pnpm-workspace.yaml`, `patchedDependencies`).

## hls.js

**Base version: 1.7.5** (2026-12-09, from 1.7.4; 1.7.3 bumped 2026-09-11 from 1.7.2, which was
itself upgraded 2026-09-06 from 1.6.9). Now **2 hunks in `dist/hls.mjs`: the export list
and `EXT-X-SKIP`** (2026-12-12; 1 from 2026-10-29; 4 hunks and 40 lines before, 6 and 62 before 2026-10-22) — down
from the original 22 hunks / 466 lines against 1.6.9. The reduction plan below (originally
written against a 1.7.1 target) was carried out one version further at the
1.7.2 step, re-verifying every claim against the actual 1.7.2 npm release
rather than trusting the old table.

### What's still patched

**Extra exports (1 hunk).** The export list is widened to include
`AACDemuxer`, `MP3Demuxer`, `TSDemuxer` and `MP4Remuxer` — exactly the four names
`chrome/player/modules/hls2mp4/transmuxer.mjs:1` imports to convert HLS to
MP4 for the save-to-disk feature (the original patch's list also included
`AvcVideoParser` and `ExpGolomb`, which nothing in this tree imports, so
those two were dropped; `MP4Demuxer` and `PassThroughRemuxer` went on 2026-12-12: fMP4 is saved
by the merger, and hls.js's pass-through gives no separate media data, so that path only ever threw). Confirmed still absent from 1.7.5's export
statement, and the package's `exports` map still only exposes `.`,
`./light` and `./dist/*`, so there is still no deep-import escape hatch.
Since 2026-11-07 also `MP4`, hls.js's MP4 writer (below). Since 2026-12-12 the patch also bounds
`EXT-X-SKIP`: hls.js makes one placeholder per segment the playlist says it skips, and a negative or
huge count (or the tag repeated) filled the memory. A real window may skip days: the limit is a million.

### The save's MP4 writer and hls.js's (2026-11-07)

`chrome/player/modules/hls2mp4/MP4Generator.mjs` writes a save's MP4 file. It started as a
copy of hls.js's `src/remux/mp4-generator.ts`, and FastStream made it write a whole file, not
fragments: real sample tables (`stts`, `stsc`, `stsz`, `stco`/`co64`, `stss`, `ctts`), edit
lists, a `moov` without `mvex`, `tkhd` in the movie's timescale, its own audio sample entries
(an `esds` passed through, MP3, AC-3 from a transport stream). Compared with hls.js 1.7.4
function by function, 15 of its functions were still hls.js's, unchanged. So:

- **From hls.js itself**: the video sample entries (`avc1`, `hvc1`: byte for byte what the
  copies wrote), which hls2mp4 writes with hls.js's `MP4` and hands over as the track's
  `codecBuffer`, as a DASH track's already was; and the fragment boxes (`moof`, `traf`,
  `trun`, `mfhd`, `mvex`, `trex`, `mdat`), which only the tests' fMP4 helper used. Both went
  from MP4Generator (966 -> 696 lines); hls.js's changes to them now come with hls.js. Not
  imported by MP4Generator: a DASH save (mp4merger) would load hls.js's 1.2 MB for nothing.
  Taking over hls.js's *other* unchanged functions one by one would break the file: hls.js's
  functions call each other as `MP4.x`, so its `minf` or `moov` writes its own empty sample
  table and fragment header, not FastStream's.
- **Checked against hls.js's**: every function FastStream keeps its own version of
  (`box`, `hdlr`, `mdhd`, `mdia`, `minf`, `moov`, `mvhd`, `sdtp`, `stbl`, `stsd`, `esds`,
  `mp4a`, `mp3`, `ac3`, `tkhd`, `trak`, `initSegment`, hls.js's `audioStsd`, and
  `normalizePts`, which `ptsNormalize.mjs` rewrites). `tests/unit/mp4WriterUpstream.test.mjs`
  pins a fingerprint of each in hls.js's source (comments, whitespace and trailing commas
  left out); an hls.js update that changes one fails there, in its own pull request, and
  the message says what to compare. It also checks that the patch exports `MP4` and that no
  DASH save module imports hls.js.

Proof that nothing changed: every box the writer returned across the 49 save tests
(hls2mp4, dash2mp4, mp4merger, saveDownloadsAhead: H.264, HEVC, AAC, MP3, AC-3, fMP4) was
hashed before and after - 1,745 of FastStream's (54 whole headers among them) identical, and
all 178 of the now hls.js-written ones there again.

### Dropped 2026-10-29

**`outputSamples` on the remux result (was 2 hunks).** hls2mp4 writes a plain MP4, so it
needs every sample's size, duration, composition offset and flags, and the patch added the
remuxer's sample list (`outputSamples`) to its result. The same list is in the result
already: `MP4Remuxer` writes it into the fragment's moof (`data1`), whose `trun` holds
exactly those four values per sample (`MP4.trun`, from the list it then returned). hls2mp4
reads it back from there (`samplesFromMoof`). Before the hunks went, every sample of the 38
saves in `hls2mp4.test.mjs` and `saveDownloadsAhead.test.mjs` (H.264, HEVC, AAC, MP3, AC-3,
discontinuities, holes, a damaged packet: 3,383) came out identical both ways. The moof is
always there: hls.js leaves it empty only for bare MPEG audio, and the transmuxer asks for
MP3 in MP4 (`typeSupported.mpeg` false).

**VTT subtitle part-loading guard, upstream issue #7460 (was 1 hunk).** Not a FastStream
change: it was upstream's own stopgap, video-dev/hls.js#7463 (2025-08), which the copy
FastStream once vendored was built after. Upstream removed it again in #7626 (2026-01, in
1.7.0) when `SubtitleStreamController` learnt to load VTT parts, so the patch was putting a
withdrawn workaround back. It never ran here either: it sits inside `shouldLoadParts`'s
`config.lowLatencyMode` branch, and HLSPlayer sets `lowLatencyMode: false` (and turns
hls.js's subtitles off). "Confirmed still missing in 1.7.2" checked the line, not why
upstream had taken it out.

### What moved out of the patch entirely

**ABR abandon-rules disabled.** `AbrController._abandonRulesCheck` used to
be commented out wholesale in the patch. hls.js normally watches for a
fragment loading too slowly and drops quality; that heuristic fights
FastStream's whole premise of pre-buffering far ahead at up to 6x. This is
now a `FastStreamAbrController` subclass in `HLSPlayer.mjs`, passed via
hls.js's public `abrController` config option — no patch needed. Because
`_abandonRulesCheck` is assigned as an *instance* property inside
`AbrController`'s constructor rather than declared on the prototype, the
subclass has to reassign it after calling `super()`; a same-named subclass
method would be shadowed by the parent's instance property and never run.

### What was dropped as already landed or superseded upstream

Checked directly against the 1.7.2 npm release (not assumed from the 1.7.1
table, which turned out to be wrong on two rows below):

| Patch hunk | Status at 1.7.2 |
|---|---|
| `notEqualAfterStrippingQueries` (CDN token rotation tolerance) | **landed**, byte-identical |
| `mapDateRanges` PDT fallback | **landed**, byte-identical |
| `mergeDateRanges` early-return restructure | **landed**, byte-identical |
| `details.fragmentEnd` instead of `frag.end` for part selection | **landed**, byte-identical |
| `ExpGolomb`/NAL start-code scan-loop optimisation | **superseded** — `BaseVideoParser.parseNALu` was rewritten entirely to use `array.indexOf`, faster than the patched version and not the same code to diff against |
| `userAgent` config threaded through `getAudioConfig`/`initTrackConfig` | **dead in the original patch** — added to both signatures and to `hlsDefaultConfig`, but never actually read anywhere in the diff. Not present in 1.7.2's signatures either; dropped, no behavioural loss |
| `httpStatus !== 0` guard before treating a fragment as a gap | **superseded** — `onFragmentOrKeyLoadError` was rewritten around a `live && frag.sn < levelDetails.endSN` condition that only applies to live streams at all, which is strictly more precise than the old guard |

Andrew has evidently been upstreaming; the README's "I work with the
original developers" is accurate.

### Verification performed for the 1.7.2 upgrade

- `pnpm run lint`, `pnpm run typecheck`, `pnpm test` — all pass.
- `pnpm run build:keep` — all four targets build.
- `pnpm run lint:amo` / `lint:github` — 0 errors, the same pre-existing 3
  warnings (vtt.js, ort.wasm.mjs, dash.mjs), nothing new from hls.js.
- `pnpm run test:e2e` — real HLS playback via `hls.js` + `hls.worker.js`
  against a live stream (`readyState` reaches 4, `currentTime` advances, no
  `error`), alongside the DASH and MP4 paths in the same spec.
- `pnpm run test:ext` — extension-loaded checks (WASM under extension CSP,
  no YouTube surface, VAD/ONNX Runtime, both gone since) unaffected.

## Recommended approach: `pnpm patch`, not wrappers

Do **not** try to reimplement these through wrapper classes. The exports
change has no public-API equivalent, and reimplementing a demuxer to avoid a
one-line export change would add far more risk than it removes.

Ship the **official npm release plus a committed patch file**, via
`pnpm patch`. This is what pnpm's patching exists for and it satisfies what
AMO actually wants — a verifiable upstream base and an auditable,
human-sized diff:

- before this project existed: a 1.3 MB file with no stated version and no
  provenance
- now: `hls.js` from npm (the version `package.json` pins), hash-verifiable, plus a short patch a
  reviewer reads in a couple of minutes

Next step if this is revisited again: offer the export change upstream.
"Please export the demuxers" is a small ask, and if accepted the patch
shrinks to 3 hunks.

Re-run the playback checklist in `docs/notes/playback-testing.md` after each step. The HLS entry
covers this library.

## hls.worker.js

`HLSPlayer.mjs` sets hls.js's `workerPath` config option (official API,
default `null`) to `modules/hls.worker.js`. That file is **required**: hls.js
normally builds its worker at runtime from a `blob:` URL, and Manifest V3's
extension CSP blocks blob workers, so the worker has to be a real file inside
the package.

The old in-tree file was 325 KB with no recorded version. It was **built from
hls.js source with minification off** — not beautified from npm's minified
`dist/hls.worker.js`, since it retains meaningful names
(`requireEventemitter3`, `getDefaultExportFromCjs`) that minification destroys
and beautifying cannot restore.

Since 2026-10-22 `tools/sync-vendor.mjs` copies hls.js's own worker bundle,
`node_modules/hls.js/dist/hls.worker.js`, unchanged (byte for byte, checked
with `cmp`): the file hls.js publishes for `workerPath`, which it loads with
`new Worker(path)` as a classic script. 118 KB, against the 1,689,001 bytes
that the UMD build turned into a worker made before (all of hls.js, the
`__HLS_WORKER_BUNDLE__` wrapper flipped to `true` behind a CommonJS/AMD shim).
The Firefox zip went from 2,711,406 to 2,379,280 bytes (-12.2%), unpacked from
11.7 to 10.1 MB, `hls.mjs` byte-identical in both.

The worker was the only reason to patch the UMD build, and its two hunks only
added `outputSamples` to the remux results the worker posts back, which
nothing reads: hls2mp4 remuxes on the main thread (above). They went with it.
(An older note here counted three UMD hunks, the third the NAL scan-loop
optimisation; it had been dropped as superseded at 1.7.2.)

When the worker cannot load or throws, hls.js turns `enableWorker` off and
transmuxes on the main thread, and the video still plays. So
`tests/e2e/specs/playback.e2e.mjs` checks, for each local HLS stream, that the
main stream controller's transmuxer has a worker and no inline transmuxer, and
that `enableWorker` is still on. With a worker that only throws, the three HLS
cases played (readyState 4, time advancing) and failed on that check.

### The `userAgent` plumbing is dead code

Four of the hunks thread a `userAgent` parameter through `getAudioConfig`,
`initTrackConfig`, `AACDemuxer` and `TSDemuxer`. **It is never read.**
`userAgent` appears exactly once in `getAudioConfig`'s 71-line body — the
signature — and `initTrackConfig` accepts the parameter but calls
`getAudioConfig(observer, data, offset, audioCodec)` without passing it on.

Andrew appears to have started backporting an upstream change and stopped
half way. These hunks were therefore **not** ported to the UMD, and they
should simply be dropped when the base moves to 1.7.1, where the real version
of this change already exists.

## dash.js

**Now 5.3.0 plus a 23 KB patch (2026-11-07; 5.3.0 since 2026-11-06, 5.2.1 since 2026-09-25)** - see "Status" and
"Re-cut onto 5.3.0" below; the next update goes
through `docs/updating-patched-libraries.md`. The
measurements that follow are from the first migration (2026-09-05); they are
kept because the status section explains the one thing they got wrong, which
is what made the patch ten times bigger than it needed to be.

**Base version: 5.1.0**, confirmed rather than assumed. The npm package is
`dashjs`, not `dash.js`, and the artifact is
`dist/modern/esm/dash.all.debug.js`. Diff sizes against candidates:

| Release | Diff lines |
|---|---|
| **5.1.0** | **3887** |
| 5.0.3 | 4286 |
| 5.1.1 | 14511 |
| 5.2.0 | 35824 |

The `dash.mediaplayer.debug.js` variant is much further away (11571), so
`dash.all.debug.js` is the right artifact.

### The divergence is real, and much larger than hls.js's

The bundle is webpack output, so every module carries its source path and can
be compared individually. That gives an exact answer instead of a line count:

| | Count |
|---|---|
| Modules in npm 5.1.0 | 432 |
| Modules in-tree | 415 |
| **Byte-identical** | **331** |
| Differing | 79 |
| Only in npm | 22 |
| Only in-tree | 5 |

Of dash.js's **own** 251 source modules, **188 are byte-identical** and 60
differ. That 75% identical figure is the important control: if the in-tree
bundle had been built with a different toolchain, *every* module would differ.
It did not, so the 60 differing modules are genuine FastStream modifications,
not build noise.

Most-modified modules, by removed lines: `MediaController` (203),
`DashManifestModel` (192), `AbrController` (183), `TimelineSegmentsGetter`
(167), `SegmentsUtils` (166), `StreamProcessor` (98), `HTTPLoader` (90),
`DashHandler` (88), `StreamController` (83), `ScheduleController` (76).
`HTTPLoader._internalLoad` is rewritten wholesale to hook FastStream's own
downloader, in the same spirit as the hls.js loader change.

The 22 modules present only in npm and 5 only in-tree are **not** FastStream
changes: they are a different version of the transitive dependency
`@svta/common-media-library`. npm's 5.1.0 bundles CMCD v2
(`CMCD_COMMON_KEYS`); the in-tree build has the older `CmcdFormatters`. That
is dependency drift baked into a bundle, and it is left alone - npm's newer
copy is kept.

### Status: 5.2.1 plus FastStream's actual changes (2026-09-25)

`chrome/player/modules/dash.mjs` is not in git. It is generated from
`dashjs@5.2.1` plus `patches/dashjs@5.2.1.patch` (41 KB, one file). Until
2026-09-25 it was `dashjs@5.1.0` plus a 354 KB patch that reproduced the
previously vendored file byte for byte.

**5.1.0 was the nearest release, not the base.** Andrew's bundle was built from
dash.js's `development` branch, at `2e7e9a91` (2025-10-22) - the head of that
branch when he committed "Update dash.js to fix seek" upstream on 2025-10-30,
three weeks before 5.1.0 was released. Its version string already said 5.1.0.
So most of what was measured above against the 5.1.0 release, and all but a
few of the 68 "customized" modules the 2026-09-06 assessment counted (which
concluded that "0 of 68 have landed" and shelved the upgrade), were the eight
upstream commits made between that snapshot and the release - partial
segments, L3D, the ES6-import refactor - seen in reverse. The "75% identical,
so the rest are genuine modifications" control above could not see that: the
toolchain was the same, the source was not.

How that was established rather than assumed: dash.js builds reproducibly from
its lockfile. `npm ci --ignore-scripts`, `tsc` and
`webpack --config build/webpack/modern/webpack.modern.prod.cjs` at the v5.1.0
tag give npm's `dist/modern/esm/dash.all.debug.js` with 430 of 432 modules
byte-identical; the other two differ only in comment indentation. Built the
same way at `2e7e9a91`, the vendored bundle differs from it in **16 of
dash.js's own modules, +264/-291 lines**. The rest of the old difference is the
bundled `@svta/common-media-library`, an older version than the lockfile names
(it came from Andrew's `node_modules`); 5.2.1 bundles the split `@svta/cml-*`
packages instead, and those are taken as they are.

FastStream's changes - the whole list, each used by `players/dash/`:

| Where | Change | Used by |
|---|---|---|
| `HTTPLoader` | None since 2026-11-07: downloads go through FastStream's `DashLoader` (`dash.extend('XHRLoader', ...)`), which ends each request as dash.js's own XHRLoader does - the answer in the `CommonMediaResponse`, then `customData.onloadend`, or `customData.onabort` - with dash.js's retries set to 0 (`DashPlayer`). Until then the patch added `customData.onSuccess/onFail/onAbort` and cut HTTPLoader's ending, retries and response interceptors out | `DashLoader.mjs` |
| `Representation`, `RepresentationController`, `Stream`, `StreamProcessor` | Representations are updated lazily (`setUpdateCallback`/`checkForUpdate`), quality switches wait for it (`prepareQualityChange` is async), and a `REPRESENTATION_UPDATED` event says when one is ready | `DashPlayer.mjs` |
| `SegmentsController` and the four segment getters, `DashHandler` | `getAllSegments()`, and `_getRequestForSegment` exported | `DashPlayer.extractFragments` |
| `MediaController` | When a custom initial track selection function is set, it picks from all of a type's tracks (a text track as stock dash.js picks it), ahead of dash.js's saved-settings filtering: one added hook (since 2026-11-07; until then the filtering was deleted) | `setCustomInitialTrackSelectionFunction` |
| `AbrController`, `CustomParametersModel`, `MediaPlayer` | `setCustomBitrateSelectionFunction` | `DashPlayer.mjs` |
| `MediaPlayer`, `StreamProcessor`, `Stream` | `getStreamController`, `getSegmentsController`, `getDashHandler`; an `initialInit` event | `DashPlayer.mjs` |
| `PlaybackController` | `internalSeek` is cleared when the internal seek it announced arrives - Andrew's "fix seek" | seeking |

**Porting them to 5.2.1** was a three-way merge per webpack module: base = the
`2e7e9a91` build, ours = the vendored bundle, theirs = stock 5.2.1. Eleven
modules conflicted and were resolved by hand; four merged cleanly and were
reviewed anyway, because a clean merge is not a correct one. Two came out
clean and broken: 5.2.1 removed `checkConfig()` from `TemplateSegmentsGetter`,
which FastStream's `getAllSegments` still called, and webpack renumbered
`HTTPLoader`'s `Events` import (`_MODULE_10__` to `_MODULE_9__`), which
FastStream's `onSuccess` still named - either would have thrown on every DASH
stream of that kind. `TimelineSegmentsGetter` was rewritten upstream
(`_iterateSegments(cb(data))`, `getTimeBasedSegment({...})`), so its
`getAllSegments` is re-implemented on the new API rather than merged.

Checked by:

- **Undefined names.** ESLint's `no-undef` and `no-unused-vars` over stock
  5.2.1 and over the patched bundle report the same names, apart from
  `_getL3DBootstrapTracks`, whose only caller is in the removed track
  selection. Putting either of the two bugs above back makes it report them.
- **Every segment getter, end to end.** `playback.e2e.mjs` plays a local
  stream per way a manifest lists its segments - SegmentTemplate,
  SegmentList, SegmentTimeline, SegmentBase - and compares FastStream's
  fragment list with the segments ffmpeg wrote. Playback alone would not
  catch a broken `getAllSegments`: `DashLoader` fetches a segment missing from
  the list through its fallback. The four pass on 5.1.0 and on 5.2.1, and
  making any one getter drop a segment fails that stream's test and no other.
- The full `pnpm run verify`: the public DASH stream, and the DASH saves in
  `save-video.e2e.mjs` and `save-fmp4.e2e.mjs`.

**For the next upgrade**, the base is now a published release: merge the
patch's changes from stock 5.2.1 onto the new stock bundle, module by module,
and run the same two checks.

### Re-cut onto 5.3.0 (2026-11-06, issue #623)

`tools/recut-patch.mjs` merged 9 modules cleanly and stopped on 6 conflicts (12 blocks).
How each was resolved - the next re-cut meets the same code:

- **`MediaPlayer`**: 5.3.0 split it into API modules (`mediaplayer/CoreApi.js`,
  `CustomParametersApi.js`, `TrackApi.js`, ...) merged into one player object over a shared
  `state`. FastStream's three additions (`getStreamController`, `getRepresentations`,
  `setCustomBitrateSelectionFunction`) now sit in the slim `MediaPlayer`'s `instance`,
  reading `state` as 5.3.0's own API modules do.
- **`RepresentationController`**: 5.3.0 made segment lists lazy itself, for SegmentBase only
  (`_updateRepresentation(rep, isSelected)`, `loadSegmentList`, a retry back-off that
  excludes a failing Representation from ABR). FastStream's lazier update (every
  Representation through `setUpdateCallback`/`checkForUpdate`) is kept, and 5.3.0's
  `loadSegmentList` loads through it (`_loadNow`), so no Representation is updated twice.
  The update callback is `_updateLater` = `_updateRepresentation(rep, true)`: a callback
  given one argument would have left `isSelected` undefined and a SegmentBase stream
  without its segment list after an error - a clean-merged line, not a conflict.
- **`MediaController`** (a hook since, see below): FastStream's removal of dash.js's initial track filtering was kept,
  but 5.3.0's `filterTracksBySettings` and new `getAvailablePreferredLanguages` stay:
  both are exported, and `TextController` calls the latter. `_matchRoleAbsent`, which
  FastStream had removed with the filtering, is back - `filterTracksBySettings` needs it.
- **`StreamProcessor`**: both sides' additions. **`CustomParametersModel`**: 5.3.0 renamed
  the other fields of the same `let`; FastStream's `customBitrateSelectionFunction` added.
- **webpack's runtime tail**: 5.3.0's new shape, with `return this || globalThis;`.

The resolution script and the full run are kept by that session, not in the repository.

### A smaller patch, for the next re-cuts (2026-11-07)

What conflicts at a re-cut is the code FastStream's patch deleted or rewrote that upstream then
edited; code the patch leaves alone and a few added lines at a stable place merge by
themselves. So, where it changes nothing FastStream does:

- **`MediaController`** is stock 5.3.0 plus one 12-line hook at the start of
  `setInitialMediaSettingsForType` (after its "no tracks" return): with a custom initial track
  selection function set, that function picks from every track of the type (its first pick,
  else the first track), a text track goes to stock `selectInitialTrack` - what the deleted
  filtering did, without the ~165 deleted lines that conflicted twice at this re-cut. The
  hook names no webpack import (`'text'`, not `Constants.TEXT`): webpack renumbers those.
- **`MediaPlayer`**: `getRepresentations`, which nothing in FastStream calls, is gone.
- **`HTTPLoader`** is stock 5.3.0 (it was +79/-92 lines, the patch's biggest and most
  deleting part). `DashLoader` answers through what dash.js gives every loader: it writes the
  answer into the `CommonMediaResponse` (status 200, data, URL; status 0 for a failure, a
  network error's status in XHRLoader - not a 404, whose first failure would have dash.js check
  its clock against a time server) and calls `customData.onloadend`, or `customData.onabort`
  (`DashLoader.endsOf`). HTTPLoader then does what FastStream's three callbacks did: a 2xx with
  a body is the answer, anything else an error. Its retries are 0, every request type its
  settings know (`DashPlayer`): FastStream's download manager retries, and `DashLoader` counts
  a segment's failures. Two differences, both stock dash.js's behaviour: the answer reaches
  dash.js a microtask later (HTTPLoader's response interceptors, none of them FastStream's),
  and an answer to a request dash.js aborted itself goes nowhere (its `abort` takes
  `onloadend` away; FastStream's `onSuccess` used to deliver it). `DashLoader.test.mjs` reads
  HTTPLoader's code from the npm bundle and fails, in the update's own PR, if a release
  changes what `DashLoader` relies on.

The patch went from 42.8 KB (54 hunks) to 23.3 KB (40). Left to try, each only with the DASH
end-to-end specs as its proof: enumerating segments through `SegmentsController.getSegmentByIndex`
in FastStream instead of a `getAllSegments` in each segment getter, and `getActiveStream()`
instead of `getStreamController().getActiveStream()` (glm's audit, 2026-11-07). The more of
the patch is additions at stable places, the more releases the patched-libraries workflow takes
on its own.

One wrinkle worth recording: npm's bundle embeds 428 stray CR characters
inside a vendored BSD licence comment, because a bundled dependency ships CRLF
source. Diff formats cannot carry a trailing-CR-only change, so
`tools/sync-vendor.mjs` normalises line endings and guarantees a trailing
newline instead. Without that the generated file differs from the vendored one
by exactly those 428 bytes plus a final newline.

**addons-linter's one `DANGEROUS_EVAL` here was**
`/******/ return this || new Function('return this')();` - webpack's own
generated bootstrap, present verbatim in the module-wrapper preamble of
effectively every webpack bundle (the `/******/` comment prefix is webpack's
own marker for its runtime code, not this project's). It is the standard
cross-environment global-object lookup, reached only as a fallback when
`globalThis` is missing and `this` is falsy - never, in a browser or extension
context. Since 2026-10-27 the dash.js patch (`patches/dashjs@<version>.patch`) has one more hunk that
makes it `return this || globalThis;`: one boilerplate line a reviewer reads at a
glance, which takes the bundle's only eval-like construct out and the warning
with it. The patch re-cut (`tools/recut-patch.mjs`) carries it to each dash.js
release; the line has been the same in every webpack 5 bundle. Since 2026-12-12 it also ends
the search for an MP4's header or index with the file, or after half a megabyte, 5000 ranges or 200,000
references (`docs/notes/player.md`, the DASH audio save).

## The smaller libraries

Measuring these turned up a pattern that changes how they should be handled.
They are **stock npm builds that Andrew ran the project's own `eslint --fix`
over**, plus a small edit at the module boundary where a UMD build had to
become an ES module. The huge textual diffs are almost entirely lint autofix:
`let`->`const`, `var`->`const`, added semicolons, ternary line breaks, quote
style, and split combined `var` declarations.

Comparing **ASTs** rather than text separates the two, and is the right tool
here: it ignores whitespace, comments and quote style, so what remains is only
what can actually change behaviour.

| Library | Version when migrated (package.json pins the current one) | Real change beyond lint autofix | Status |
|---|---|---|---|
| pako | 3.0.2 | - | **removed 2026-10-09**: Firefox's own `CompressionStream` (`chrome/player/utils/Compression.mjs`), same zlib format; that went on 2026-10-10 with the intro/outro finder, its only user |
| fuse.js | 7.5.0 | none at all | **migrated** |
| sortablejs | 1.15.7 | named export only; plugins already mounted upstream | **migrated** |
| sweetalert2 | 11.26.25 | ESM boundary; included a payload that had to stay stripped | **removed 2026-10-09**: Firefox's own `<dialog>` and popover (`utils/AlertPolyfill.mjs`, `assets/dialogs/dialogs.css`) |
| sweetalert2 (CSS) | 11.26.25 | `body.swal2-*` rules scoped to the classes; three rules appended from `tools/sweetalert-overrides.css` | **removed 2026-10-09** with the script; was generated since 2026-09-30 (an 11.12.4 copy before) |
| mediabunny | 1.60.0 | none - the unmodified npm bundle; only `normaliseText` (line endings, final newline) | **migrated 2026-09-30, replaces mp4-muxer 4.3.3** |
| @mediabunny/ac3 (module, worker, FFmpeg's LGPL text) | 1.66.5 | none - the npm bundles; the module's `from "mediabunny"` imports point at `./mediabunny.mjs` (`toMediabunnyExtension`, which fails on any other import) | **added 2026-12-04**: Dolby sound converted |
| gif.js (worker) | 0.2.0 | none - AST identical; the vendored copy was only beautified | **migrated** |
| gif.js (main) | 0.2.0 | ESM wrapper + worker URL resolved from `import.meta.url` | **migrated** |
| coloris | 0.26.0, git tag (not on npm) | 8 KB patch (`patches/Coloris@<version>.patch`, renamed with each version; 14 KB until 0.26.0); one deliberate bug fix on top | **migrated** |
| coloris (CSS) | 0.25.0 | none - `dist/coloris.css` as published; only `normaliseText` | **generated since 2026-10-03** (was upstream's re-minified 0.21.x copy) |
| jswebm | 0.1.2 | - | **removed 2026-09-30** with the re-encoder: Mediabunny reads WebM |
| vtt.js | dash.js contrib | **proven** - AST-identical to dash.js's bundle plus its listed changes (`tools/verify-vtt.mjs`) | **verified** |
| mp4box | 2.6.0 | patch: `samples_stored` and `getSampleList`, both FastStream's additions, and an incomplete padding box skipped as an mdat is (`docs/notes/player.md`, "An MP4 with a padding box before its media"), and at most 5 million samples that a table counts without a size for each (an `stsz` of one size, a `trun` of defaults): 4 bytes could ask for 4 billion objects | **migrated; 2.4.1 since 2026-09-25** |
| libsamplerate-js | none published | - | **removed 2026-09-30** with the re-encoder |
| knob | `jherrm/knobs@b8a39650` | was verified by `pnpm run verify:knob` | **removed 2026-10-10** with the audio settings window |

`eventemitter.mjs` is **not** a vendored library - it is FastStream's own
code and should stay in git.

### Worked examples

**pako** was stock 2.1.0 with a single appended export line. The generated
file (npm build + that line) parses to an **AST identical** to the vendored
copy, so the replacement needed no patch and no playback test - the parsed
program is provably the same. Since upgraded to 3.0.x (3.0.2 since 2026-09-25), whose `dist/pako.mjs`
is real ESM with named `deflate`/`inflate` exports - that appended line has
nothing to attach to any more, so the wrapper is gone too and this was a
copy with only line endings normalised and a missing final newline added
(`tools/sync-vendor.mjs`, `normaliseText`), same as fuse.js. Removed on
2026-10-09: VideoAligner was its only user, and Firefox's `CompressionStream`
('deflate') writes and reads the same zlib format (other bytes than pako's,
measured in Firefox; each reads the other's). On 2026-10-10 the intro/outro finder was
removed (the owner's decision), VideoAligner and Compression.mjs with it.

**mp4box 2.4.1 was shelved on 2026-09-06 on a misreading, and taken on
2026-09-25.** The blocker was said to be that rolldown "renames every internal
binding to a short synthetic identifier", so none of FastStream's changes could
be found by name. It does not: the short names (`$`, `Bn`, `Kt`) are only the
aliases one chunk exports under and the entry point imports by. The code keeps
its real names, and the published source maps carry the original TypeScript.
See "mp4box - measured, migrated, then reverted" below, **Fifth**.

**mp4-muxer 5.2.2 was tried (2026-09-06) and reverted.** The API surface
the re-encoder (`reencoder.mjs`, since removed) used (`Muxer`, `StreamTarget`, `addVideoChunk`,
`addAudioChunk`, `finalize`) is unchanged between 4.3.3 and 5.2.2 - checked
directly against 5.2.2's `.d.ts` before touching anything. But
`tests/e2e/specs/modules.e2e.mjs`'s existing "writes a valid MP4 container"
test - which declares a video track and calls `finalize()` with **zero**
video chunks added, exercising exactly the "recording stopped before any
frame arrived" edge case a re-encode tool has to survive - throws in 5.2.2:

```
page-side failure: can't access property "colorSpace", track.info.decoderConfig is null
```

5.2.2's `videoSampleDescription()` unconditionally reads
`track.info.decoderConfig.colorSpace` when writing the `stsd` box.
`decoderConfig` is only ever populated from a real chunk's metadata, so a
video track that received no chunks has a null one, and finalization
crashes instead of producing a container with an empty track (or at least
not crashing). 5.2.2 was the current latest release at the time (checked
against the npm registry directly, not assumed), so there was no newer patch
to wait for, and the package is itself deprecated upstream in favor of a
successor library ("Mediabunny"). Given a real behavioural regression, on
the newest available version, in a package upstream has stopped investing
in - reverted to 4.3.3 rather than shipped it or patched around it.

Dependabot offered 5.2.2 again as #25 on 2026-09-25, and CI failed on this
same test with the same error. Since no release after 5.2.2 can come,
`.github/dependabot.yml` ignored mp4-muxer, so it stopped being offered. The
re-encoder's own path does not reach this through a cancel (`cancel()` throws
before `finalize()`), but it does whenever a video track ends up with no
encoded frame. Moving on from 4.3.3 means migrating to Mediabunny.

It did: on 2026-09-30 mp4-muxer was replaced by **mediabunny 1.60.0** (row
in the table above; `remux/mp4-writer.mjs`, with
`remux/TimestampRebaser.mjs` doing what `firstTimestampBehavior:
'cross-track-offset'` used to). mp4-muxer left `package.json`,
`tools/sync-vendor.mjs`, `.gitignore` and the eslint ignore. The empty-track
case that sank 5.2.2 is asserted in the other direction in
`tests/e2e/specs/modules.e2e.mjs`: Mediabunny finishes a file whose only
(video) track got no packets, and a file whose video never came still
flushes its audio from `TimestampRebaser.mjs` starting at 0.

The same day the re-encoder went. It decoded what MP4Merger cannot join (WebM, odd
fMP4 packaging) and encoded it again as H.264 and AAC with WebCodecs, whose encoders
Firefox has on no Windows, so every such save failed there. `remux/remuxer.mjs` has
Mediabunny read the streams and copies their packets into an MP4 as they are (an MP4
takes VP8, VP9, AV1, Opus and Vorbis too). Nothing decodes or encodes any more, so
libsamplerate and the resampler worker left the tree, and jswebm with the hand-made
demuxers (`demuxers.mjs`): Mediabunny reads WebM itself.

**fuse.js** needed nothing at all: 34 AST differences, every one of them lint
autofix, and identical exports.

This is a strictly better outcome than a patch. A patch of `eslint --fix`
noise would be a thousand lines of diff that tells a reviewer nothing; using
the npm file as published, with any real change expressed as a few lines in a
documented transform, is exactly what AMO is asking for.

### gif.js: proven, not argued

This one is worth separating from the "measured" cases because the evidence
is stronger. Its vendored copy is **AST-identical** to the published build
once the transformations the project's own `eslint --fix` performs are
normalised away:

| Normalised | What it changes |
|---|---|
| `one-var` | `var a, b` into `var a; var b` |
| `curly` | `if (x) stmt;` into `if (x) { stmt; }` |
| `quotes` | a literal's raw text, not its value |
| `no-var` / `prefer-const` | the declaration keyword |
| `indent` | whitespace *inside* a multi-line template literal |

Nothing else differed. That is a stronger claim than "the diff looks
additive", which is exactly the reasoning that shipped the mp4box regression:
the parsed program is the same program.

mp4-muxer 4.3.3 had the same kind of proof while its copy was in the tree -
AST-identical once lint autofix was normalised, the base found by AST size
rather than line count because the copy is reformatted (4.3.3 sits between
4.3.2 and 5.0.0 by that measure; a line-count search would have pointed at
5.0.0). That copy left with mp4-muxer on 2026-09-30. Mediabunny, which took
its place, has nothing to prove by AST: the file is the npm bundle with only
`normaliseText` applied (line endings, final newline).

gif.js needed one real change. The npm build spawns its worker from
`options.workerScript`, a bare `'gif.worker.js'` that the browser resolves
against the **document**, and the extension's player page is not in that
directory. `toGifModule` rewrites the single `new Worker(...)` call to resolve
from `import.meta.url` instead. Both anchors it edits are asserted, so a
future gif.js that changes either fails the build rather than silently
shipping a module that exports nothing or spawns a worker from a 404.

Neither GIF export nor remuxing is on the path a player video takes, so
`tests/e2e/specs/modules.e2e.mjs` drives both directly. gif.js encodes two
frames and the test checks for a `GIF89a` header; breaking the worker URL on
purpose fails that test and only that test. The MP4 side now drives Mediabunny
in mp4-muxer's place: Mediabunny finishes a file whose only (video) track got
no packets (`ftyp` checked - the 5.2.2 case), a file whose video never came
flushes its audio from `TimestampRebaser.mjs` starting at 0, stream-copied
B-frame H.264 plus AAC reads back through mp4box at its input times and
decodes cleanly in ffmpeg, and fake-codec failures end the save with their
errors instead of hanging it.

gif.js later picked up a second, cosmetic patch (`patches/gif.js@0.2.0.patch`):
a bundled UA-sniffing helper module declares `var UA, browser, mode, platform,
ua` and then reads `browser.platform.name` off its own function-scoped
`browser` object - nothing to do with the WebExtensions `browser` global, but
addons-linter's `webextension-unsupported-api` check does not appear to do
scope analysis, so it flagged the access as an unimplemented API anyway.
Confirmed empirically, not assumed: renaming that one local variable to
`browserInfo` (a plain word-boundary rename, scoped to just that bundled
module so it cannot touch anything else in the file) made the warning
disappear on a real `lint:amo` run, with nothing else in the 12-warning count
changing. `module.exports` still returns the same shaped object, so nothing
downstream can observe the rename.

### libsamplerate: removed

The resampler fed the re-encoder's AAC encoder and went with it on 2026-09-30 (see
Mediabunny above). Its story (a wasm filename that never matched, so it had never
worked in any build; `tools/reproduce-libsamplerate-wasm.sh`, which rebuilt it from
upstream source) is in git history before that date.

### The VAD blobs: removed

The speech detector went on 2026-10-10 (his decision), and `vad/` with it: the Silero
VAD model (`silero_vad_half.onnx`, byte-for-byte snakers4/silero-vad v6.2.1, checked by
`verify:vad`), the stock onnxruntime-web 1.30.0 files that ran it, and `vad.mjs`, the
glue adapted from ricky0123/vad-web. The manifest's CSP lost `'wasm-unsafe-eval'`, which
only ONNX Runtime needed. Their story (the hand-built reduced runtime and its `.ort`
model before 2026-09-30, the reference test `ext-specs/vad.e2e.mjs`) is in git history
before that date.

### vtt.js: provenance proven, and re-checkable on demand

This one was expected to be the awkward case and turned out to be the
cleanest. The starting assumption in this document was wrong twice over: the
file is not a bundle of videojs/vtt.js's published `lib/`, and it is not
0.13.0.

The bundle's internal module map gives it away. It requires
`./process/parse-content.js`, `./parser/parser.js`, `./box-position.js` and
eighteen others - a nested layout that videojs/vtt.js does not have; its `lib/`
is six flat files. The layout belongs to the build **dash.js** maintains at
`contrib/videojs-vtt.js/vtt.js`, which is byte-identical across dash.js v4.7.4
through v5.2.1 (`tools/verify-vtt.mjs` pins v5.2.1).

`chrome/player/modules/vtt.mjs` is that file with exactly the changes below (the list
`tools/verify-vtt.mjs` applies is the authority; this table follows it):

| Change | Why |
|---|---|
| `FONT_SIZE_PERCENT` 0.25 -> 0.05 | subtitles rendered at a fifth of dash.js's default size relative to the container |
| `processCues(window, cues, overlay, parentId)` loses `parentId` | dash.js added that parameter for its own container; FastStream did not take it |
| `if (parentId) { paddedOverlay.id = parentId; }` removed | the body of the same dash.js addition |
| closing-tag token: `replace(/>/g, "")`, not `replace(">", "")` | CodeQL alert #8 (2026-09-22) |
| `/u2029/g` gets its backslash | the five letters "u2029" became a line break, U+2029 did not (#295) |
| `TAG_NAME[type]` only for its own names | `<constructor>` found `Object`, and createElement threw out of the per-frame render (#291) |
| a lookahead before the tag regex | it accepts exactly the same tags in linear time; a long unclosed tag was quadratic and froze the page (#294) |
| `node.className = classes.join(' ')` removed | the player's own CSS matched cue classes: `<c.pseudo_fullscreen>` covered every control (#292) |
| `unescape` decodes with DOMParser, not a textarea's `innerHTML` | the last addons-linter warning in the file (2026-10-27); the same text, checked in Firefox by `modules.e2e.mjs` |
| ... as `unescapeAll`, all of a cue's texts in one parse (`toDecode`, three edits) | a parse per text let a cue of many short texts parse a document for every one (2026-11-17) |
| `TEXTAREA_ELEMENT` removed | unused since the DOMParser change |
| a CR alone ends the first line, and the lines after it (two edits) | `collectNextLine` reads it so, but the search for an LF read the rest of the file again for each line: 500,000 CRs took over 99 s (2026-12-12) |
| a timing line already read counts (`!alreadyCollectedLine &&`, in the second of those) | the last cue was lost when its text had no line end after it and no blank line came before it (2026-12-12) |
| `regionList` a `Map` by id (three edits) | a cue's region was found by a scan of every region: regions x cues steps for a hostile file (2026-11-17) |

plus `export const WebVTT = window.WebVTT;` appended so a bundle that assigns
to a global can be imported. The list is `CHANGES` in `tools/verify-vtt.mjs`. Note
that two of them are *removals* of dash.js's additions - FastStream's copy is closer to videojs/vtt.js than
dash.js's own is.

Apply those to the upstream file and the result parses to the **same program**
as the vendored one.

It cannot be generated at build time: videojs/vtt.js publishes only `lib/*` to
npm, and dash.js's npm package ships only the minified `vtt.min.js`, not this
bundle. So it is *verified* instead of generated. `pnpm run verify:vtt` fetches
the upstream file, applies the changes and asserts AST equality, and
fails with the exact point of divergence if anything moves. That is the
difference between a claim in a document and a claim a reviewer can re-run -
and it is mutation-tested, so a wrong expectation fails rather than passing
quietly.

`tools/ast-compare.mjs` is the shared normaliser this uses, now a real module
rather than a throwaway script: it undoes `one-var`, `curly`, `quotes`,
`no-var`/`prefer-const` and template-literal re-indentation, so what survives
is only what can change behaviour.

**Its one `UNSAFE_VAR_ASSIGNMENT` was** `TEXTAREA_ELEMENT.innerHTML = s;`
inside `unescape(s)`, decoding HTML entities in cue text by writing to a
detached `<textarea>` and reading `.textContent` back. It was safe for a
reason in the caller first: `unescape` is only ever given a text token, and
`nextToken`'s `/^([^<]*)(<[^>]*>?)?/` ends a text token at the first `<`, so the
string cannot hold a tag at all. addons-linter cannot be told so (an inline
`// eslint-disable-next-line no-unsanitized/property` made no difference: it
does not honour inline directives, a sensible choice for a review tool).

Since 2026-10-27 (the ninth change in `tools/verify-vtt.mjs`) it decodes with
`DOMParser`, which `no-unsanitized` does not flag, in a form that keeps the same
guarantee: the text goes inside `<textarea>…</textarea>` with every `<` written as
`&lt;` first, so the parser can only make the textarea's one text node (RCDATA,
character references decoded) - nothing of the cue can end the textarea or start an
element. (A bare `parseFromString(s, 'text/html')`, rejected earlier, would build
real elements; this does not.) The line break after `<textarea>` is the one the
parser drops, so a cue's own leading one stays; a NUL is dropped, as the innerHTML
write dropped it. Text with no `&`, CR or NUL is returned as it is, unparsed.
`modules.e2e.mjs` checks it against the old textarea method in Firefox for nine
texts (entities with and without `;`, a `</textarea><img onerror>` attempt, CR,
NUL, a leading line break): the same text, and no element.

### webm.mjs: removed

`webm.mjs` was generated from jswebm 0.1.2's published `src/` plus a 23 KB patch, for
the re-encoder's WebM demuxer. The remuxer reads WebM with Mediabunny, so jswebm,
`patches/jswebm@0.1.2.patch` and its sync-vendor entry went on 2026-09-30. It also
took `@babel/preset-env` and `lodash` out of the lockfile, which jswebm listed as
dependencies.

### coloris: generated from a pinned commit, with a 14 KB patch

Two earlier claims here were wrong, and both came from searching the wrong
thing rather than from ranking the results wrongly.

First, the base was searched against `src/coloris.js`. The vendored copy uses
`var` and ends `}();`, which is babel output - it comes from
**`dist/coloris.js`**, which mdbassit builds with babel and gulp.

Second, ranking by whole-file AST size put v0.25.0 first. That is the key
failing: the vendored file is larger than *every* release, so "newest" and
"nearest" become the same answer for the wrong reason. Matching
**declaration by declaration** separates them:

| Release | Declarations identical |
|---|---|
| v0.19.0 | 29 |
| v0.20.0 | 30 |
| **v0.21.1** | **31** |
| v0.22.0 | 31 |
| v0.23.0 | 30 |
| v0.24.0 | 30 |
| v0.25.0 | 29 |

v0.21.1 and v0.22.0 tie, and one line breaks it: v0.22.0 added
`ready: DOMReady` to the exported object, which the vendored file does not
have.

**mdbassit/Coloris is not on npm** - the package literally named `coloris` is
an unrelated project and `@melloware/coloris` is a different fork - so it is
pinned as a git dependency instead. pnpm records the commit and a tarball
integrity hash in the lockfile:

```
Coloris@https://codeload.github.com/mdbassit/Coloris/tar.gz/0898dae84c3b5c538edafc557c2a671b7f230825
  integrity: sha512-pWMXd/4JNXN2L4+oY3m9KPcxf+yVQCE0f1zyLltOjG2596I++b4HnnX9gxc6csbidjwDJ0oJZESOVoLtIKZGug==
```

That is the same guarantee a registry version gives a reviewer: a fixed
artifact they can fetch and hash themselves.

FastStream's changes are in `patches/Coloris@*.patch` (0.25.0 when this was written), 14 KB (was 11 KB
against the 0.21.1 base - see the 0.25.0 re-port note below for why the size
moved), and they are not the cosmetic rebinding the earlier note described.
They are three features:

| Change | What it is |
|---|---|
| `document` → `container` at 19 call sites, plus `container.ownerDocument` where a real Document is needed | scopes the picker to the player's own subtree instead of the page |
| `init()` moved into `configure`'s `case 'parent'`, `container = undefined` dropped from `init`, `DOMReady(init)` disabled | the picker is built into its container when configured, not at DOMReady |
| a new `bindElement(element)`, and `case 'el'` removed from `configure` | binds one element directly instead of a selector, which is what `SubtitlesSettingsManager` needs |
| keyboard control for the hue and alpha sliders, `stopPropagation` on trapped keys, and capture-phase delegated listeners | the picker lives inside a video player that binds arrow keys and Tab of its own |

The module shape - unwrapping the UMD and exporting `Coloris` and
`bindElement` - is in `sync-vendor.mjs`, not the patch, so the package in
`node_modules` stays a valid script.

**The stylesheet** (`chrome/player/assets/coloris/css/coloris.css`) is the same commit's
`dist/coloris.css`, copied unchanged by `sync-vendor.mjs` and gitignored (2026-10-03).
Before, it was a committed, re-minified copy from upstream FastStream (2023, "Minified to
reduce loading time") that nothing regenerated. Compared rule by rule (both through
lightningcss, merged rules expanded), it was 0.21.0-0.22.0's stylesheet; 0.25.0's
differs only in the slider inputs' selector (`.clr-hue input` became
`.clr-hue input[type=range]` in 0.23.0, the same declarations).

Applying all of it reproduces the vendored file exactly: **43 of 43
declarations identical, and the whole file parses to the same program.**

**One bug fixed on top.** The fork had rewritten `DOMReady` to attach its
`DOMContentLoaded` listener to `container` rather than `document`. An element
never receives `DOMContentLoaded`, and `container` is `undefined` until a
parent is configured, so any Coloris call made while the document was still
parsing would throw `TypeError: container is undefined`. It survived because
FastStream's scripts run after parsing, which makes the branch unreachable in
practice - a latent crash rather than a live one. That line is restored to
`document`, and it is now the single deliberate difference from the file this
replaces: **42 of 43 declarations identical, one fixed.**

**Tested.** `tests/e2e/specs/modules.e2e.mjs` drives the player's own picker
the way `InterfaceController` does, and asserts it renders into `.mainplayer`
rather than the document, opens on click, and writes the chosen colour back
to the bound input. Removing the patched `init()` call makes it fail,
verified by doing exactly that.

**A second pass did change the warning count.** coloris originally accounted
for 7 of the 12 addons-linter warnings, all `UNSAFE_VAR_ASSIGNMENT` on
`innerHTML` writes - upstream's code, present whether the file is vendored or
generated, since addons-linter grades the code, not where it came from. Five
of the seven turned out to be genuinely static: `clearButton.innerHTML =
settings.clearLabel`, `closeButton.innerHTML = settings.closeLabel`, and the
two `a11y.open`/`a11y.swatch` label writes all read from Coloris's own
built-in defaults (`'Clear'`, `'Close'`, plain-text a11y labels) - confirmed
by checking FastStream's actual call in `InterfaceController.mjs`, which
passes `parent`, `theme`, `themeMode`, `formatToggle`, `swatches`, `alpha`,
and `focusInput`, never `clearLabel`/`closeLabel`/`a11y`. `patches/
Coloris@0.21.1.patch` now also rewrites those four sites (one call site is
hit twice) from `innerHTML` to `textContent` - an exact behavioural match for
plain-text labels, and strictly safer if a future caller ever does pass a
dynamic value through them.

The remaining two - the swatch list built by joining per-colour HTML strings,
and the picker's own ~40-line template literal - build markup by
concatenation rather than static assignment, and **`textContent` is not a
valid swap for either.** Both assign actual HTML structure (`<div>` wrappers,
swatch buttons, the picker's inputs and sliders) - `textContent` doesn't
parse markup, so applying it here would render the literal tag text on
screen instead of the widget. Both are fed only FastStream's own hardcoded
values today (a fixed hex/rgb swatch array, and the library's own static
a11y defaults), but rewriting either into safe DOM construction is a
materially bigger change to code that renders the entire widget, so they are
left as they are rather than rewritten under time pressure.

Applying just the four-site rename was caught doing real damage once:
recreating the patch via a second `pnpm patch` / `pnpm patch-commit` cycle
starting from a *pristine* copy silently produced a patch containing only the
new change, dropping every earlier hunk (`bindElement` included) - `pnpm
patch` hands you the pristine package, not the already-patched one, so
anything added this way must be layered onto a copy the existing patch has
already been applied to, not assumed. The full `pnpm run test:e2e` suite
caught it immediately: the colour-picker test and, because
`InterfaceController` calls `Coloris(...)` during its own construction and an
uncaught `ReferenceError` there aborted the rest of player setup, all three
playback tests failed too. Re-applying the existing patch with `patch -p1`
before layering the new change on top, then confirming both `bindElement` and
`textContent` are present in the resulting diff, fixed it - verified by
rerunning the exact tests that had failed.

What the migration changes is the thing that actually got the add-on
refused: a reviewer can now fetch a pinned commit, hash it, and read a 14 KB
diff, instead of being asked to trust 40 KB of unattributed JavaScript.

**Note (2026-09-11):** the swatch-list paragraph above ("left as they are
rather than rewritten") describes an earlier state. The picker's ~40-element
skeleton was later rewritten with a `mk(tag, attrs, children)` helper, and
(as of the 0.25.0 re-port just below) the swatch list no longer needs
rewriting by us at all - upstream did it independently. The accurate current
state of every addons-linter-relevant Coloris change is in
`docs/amo-linter-warnings.md`, not this paragraph.

#### Re-ported to 0.25.0 (2026-09-11)

Base moved from 0.21.1 to 0.25.0 (4 releases). This was not a rebase: the old
patch failed `git apply --check` outright against a pristine 0.25.0 tarball,
because upstream restructured exactly the functions the patch customizes -
`bindFields` split into `bindFields` + `openPicker`, `wrapFields` into
`wrapFields` + `wrapColorField` + `updateColorPreview`. Diffing upstream
0.21.1 against 0.25.0 directly (not assumed from the failed patch) showed
123 additions / 66 deletions in `dist/coloris.js`, concentrated in those same
functions.

Every behavioural change from `patches/Coloris@0.21.1.patch` was re-applied
by hand against the restructured 0.25.0 source, function by function, not
by re-running old line-numbered hunks:

- **Container scoping** (`document` → `container` at every call site,
  `container.ownerDocument` where a real `Document` is needed) - re-applied
  to both halves of the split functions and to `init()`'s listener setup.
- **`init()` moved into `configure`'s `case 'parent'`**, `DOMReady(init)`
  disabled - unchanged, upstream never touched this.
- **The `mk()`-based picker skeleton** - unchanged, upstream never touched
  this part of `init()` either.
- **`bindElement(element)`** - simplified, not just re-applied. Upstream's
  split gave `openPicker`/`updateColorPreview` top-level names, so
  `bindElement` shrank from duplicating their bodies (~45 lines in the old
  patch) to two `addListener` calls reusing the same functions bindFields'
  new array branch now also uses.
- **The swatch-list `innerHTML` rewrite - dropped, not ported.** Upstream's
  own 0.25.0 `swatches` handler already builds each button with
  `createElement`/`setAttribute`/`.textContent` and never touches
  `innerHTML`, functionally equivalent to what the old patch hand-added.
  Confirmed by reading the actual upstream diff, not assumed from the
  smaller patch size. See `docs/amo-linter-warnings.md` for the full
  before/after.
- **Keyboard handling** (hue/alpha slider arrow keys, `stopPropagation` on
  trapped keys) - re-applied at their new positions. Upstream added its own
  new Escape/Enter early-returns in the same `keydown` handler in this
  window; they don't overlap with FastStream's Tab-trap `stopPropagation`
  additions (different branches of the same `if`/`else if` chain) and were
  left untouched.
- **Capture-phase delegated listeners** (`addListener`'s third `true` arg)
  and **`getEl` via `container.ownerDocument`** - unchanged, upstream didn't
  touch `addListener` or `getEl`.

**A surprise discovery, not assumed:** `updatePickerPosition` already reads
as container-aware in 0.25.0's *stock* source - upstream added native
support for a custom `parent` element (with a `container.clientWidth`/
`clientHeight`/`scrollTop`-relative branch) somewhere in this window,
independently of FastStream's patch. That's exactly the capability
FastStream's whole patch exists to retrofit. This function needed **no
changes at all** in the re-port - verified by leaving it untouched and
letting the e2e suite prove the picker still positions correctly inside
`.mainplayer`.

**Verified**: `git apply --check` proved the *old* patch doesn't apply (the
actual trigger for doing this work); the *new* one was built with
`pnpm patch Coloris@0.25.0` / `pnpm patch-commit` against a pristine copy
(not the already-patched one - see the "caught doing real damage" paragraph
above for why that distinction matters), then lint, typecheck, all 144 unit
tests, a full build, both addons-linter gates (unchanged: 0 errors, 3
warnings), and real e2e - `modules.e2e.mjs`'s colour-picker test on both
Firefox and Chromium/Edge (confirms `parent` resolves to `.mainplayer`,
swatches render, hue slider positions correctly), plus the full extension
e2e suite (8 spec files) on Firefox.

#### Re-cut to 0.26.0 (2026-11-26, #848)

`tools/recut-patch.mjs` stopped on two conflicts, both in `init()`: upstream replaced the
skeleton's `innerHTML` with fixed markup parsed by `DOMParser` and now applies the labels
through `configure()`. Kept: the run-once guard (with upstream's new `var _picker`). Taken
from upstream instead of ours: the skeleton (our `mk()` builder is gone) and the four
`textContent` label writes, which 0.26.0 makes itself. Every change in the table above is
still in the patch (8.4 KB, was 14.8 KB). Upstream's nested `configure()` call runs inside
our `case 'parent'`, after `container` is set, so `getEl()` and the delegated listeners find
the picker. `tests/unit/colorisPatch.test.mjs` gives its stand-in DOM a `DOMParser`.

### sweetalert.css follows the script since 2026-09-30

(History: sweetalert2 and its stylesheet left on 2026-10-09; the next three sections
describe the copy as it was.)

The dialogs' stylesheet was a copy of 11.12.4's, from 2024, while the script followed npm.
Compared rule by rule (whitespace aside), that copy was 11.12.4's `dist/sweetalert2.css`
exactly, plus four changes of upstream FastStream's: the `body.swal2-*` rules without the
`body` (the dialogs render in the player's container, which sweetalert2 marks instead of
`<body>`), no `swal2-height-auto` rule (on the container it collapses the player to
height 0), a `min-width: 32em` in place of the popup's fixed width, a toast exempt from
it, and `.error-popup-stack`. `tools/sync-vendor.mjs` now makes the file from the npm one
(`toSweetAlertCss`) with the last three in `tools/sweetalert-overrides.css`, and
`dialogs.e2e.mjs` checks what they do. Screenshots of every dialog kind before and after
matched: the same sizes and places, and pixels apart only in the warning icon's ring
(at most 16 of 255 in brightness).

### sweetalert2 ships a payload that must stay removed

Worth stating plainly, because taking the npm file naively would have
reintroduced it. Upstream sweetalert2 contains:

```js
if (typeof window !== 'undefined' && /^ru\b/.test(navigator.language) &&
    location.host.match(/\.(ru|su|by|xn--p1ai)$/)) {
  ...
  document.body.style.pointerEvents = 'none';
  var ukrainianAnthem = document.createElement('audio');
  ukrainianAnthem.src = 'https://flag-gimn.ru/wp-content/uploads/2021/09/Ukraina.mp3';
  ukrainianAnthem.loop = true;
```

For users whose browser language is Russian on a .ru/.su/.by/.xn--p1ai host,
it makes the page unusable and loops remote audio. Andrew had removed it from
the vendored copy. Three separate reasons it must stay removed: it loads
remote media from a third-party host at runtime, which fails AMO review on its
own; it disables interaction with whatever page the extension is injected
into; and it triggers on the user's locale rather than on anything they did.

`tools/sync-vendor.mjs` strips it by brace matching rather than a line range,
so it survives upstream reformatting, and the build is checked for its
absence. `toSweetAlertModule` does more than strip the payload: it makes the
copy an ES module and retargets it at the player. Every `document.body`
becomes the player container, `getContainer()` finds the container again from
the player if it was removed, and a `'body'` target means the player
container.

### sweetalert2's DANGEROUS_EVAL: dead code, and provably so

sweetalert2 supports configuring a popup declaratively through a `<template>`
element instead of the JS options object - `<swal-function-param name="..."
value="...">` children let a page-author-supplied string become a real
function value, which HTML attributes cannot hold any other way. Doing that
needs `new Function(value)()`, and that call is what addons-linter flags.

Two independent things make this dead code in FastStream, not just
low-risk. First, `getTemplateParams` bails to `{}` before ever reaching it
unless `params.template` is set, and grepping the whole codebase for
`swal-function-param` or any `<template>`-based Swal config turns up
nothing - FastStream always calls the plain JS options API. Second, even if
that were wrong, `build_firefox_amo/manifest.json`'s CSP was `script-src
'self' 'wasm-unsafe-eval'` (`script-src 'self'` since 2026-10-10) - no `'unsafe-eval'` - so `new Function(...)`
would throw a CSP violation the instant it executed, in this extension,
regardless of caller.

Patched (`patches/sweetalert2@11.26.25.patch`) to throw a message explaining
why instead of calling `new Function`, rather than leaving the call in
place. The throw is exactly as unreachable as the original call was - this
removes the AST pattern, not a working feature - and makes the reason
explicit for anyone who goes looking, instead of a silent behaviour change.

Caught two of my own mistakes verifying this one, both fixed before
committing: the first patch attempt put an apostrophe inside a
single-quoted JS string (`'this build's CSP'`), which is a syntax error,
not a lint warning - `pnpm run lint:amo` turned the fixed warning into a
worse `JS_SYNTAX_ERROR` and caught it immediately. Second, reopening the
patch to fix that via `pnpm patch sweetalert2@11.12.4` handed back the
*already-patched* (broken) file this time, not a pristine copy - the
opposite of what the same command did for Coloris earlier - so the state
handed back by `pnpm patch` was checked directly rather than assumed
either way, both times.

### mp4box - measured, migrated, then reverted

Two corrections happened here, and both are worth recording.

**First**, an early pass concluded mp4box "is not a published dist" and was
concatenated from source. That was wrong: the version search had only tested
the ten most recent releases, which are all 2.x, and mp4box was rewritten for
2.0, so every one differs by ~16,000 lines. The search reported a floor and it
was read as a match. Testing the 0.x line is unambiguous - **base is 0.5.3**,
at 238 differing lines against 617 for 0.5.2 and 711 for 0.5.4.

**Second**, migrating to 0.5.3 was committed on the strength of that
measurement and a claim that it was safe because it only *added* two box
parsers. The end-to-end suite then failed MP4 playback, and swapping the two
files back and forth confirmed it: **the vendored copy plays, 0.5.3 does
not.** The migration was reverted.

The intermediate "the old file fails too, so the migration is exonerated"
conclusion was itself wrong - it was confounded by a 416 bug in the test
server, which was answering FastStream's overshooting Range requests with
"Range Not Satisfiable" instead of clamping them. Both files failed for that
unrelated reason, which looked like exoneration.

**Third**, the bisect was run, and it did not need mp4box's git history at
all - only a tool that could see the file properly.

`compare-decls` reported "2 declarations differing" and that was misleading,
because mp4box declares twelve things and then hangs **339 assignments** off
them. `declarations()` never looked at those. Adding `prototypeAssignments()`
changes the picture completely:

```
declarations   identical 12   differing 2   MPEG4DescriptorParser, ISOFile
assignments    identical 332  differing 4   BoxParser.Box.prototype.writeHeader
                                            ISOFile.prototype.buildTrakSampleLists
                                            ISOFile.prototype.getSample
                                            ISOFile.prototype.flattenItemInfo
               only ours 3                  ISOFile.prototype.getSampleList
                                            ISOFile.prototype.items
                                            ISOFile.prototype.entity_groups
```

332 of 339 assignments identical settles the base: this really is 0.5.3-era
code. The seven that are not are the migration's actual work list, and one of
them explains everything:

**`ISOFile.prototype.getSampleList` exists only in the vendored copy, and
`modules/dash2mp4/mp4merger.mjs:66` calls it.** It is a FastStream addition.
Replacing the file with stock 0.5.3 deletes a method the product calls.

The experiment was re-run from scratch against the current test server - the
one whose 416 bug confounded the original attempt - and the earlier conclusion
holds: **stock 0.5.3 fails `plays MP4 (mp4box)`, the vendored copy passes.**
Reverting only the `MPEG4DescriptorParser` change and keeping everything else
at 0.5.3 still fails, which rules that difference out and puts the cause in
`ISOFile`. For the record, that descriptor change is upstream *fixing* a bug:
the vendored loop does `size = (byteRead & 0x7F) << 7`, overwriting on every
byte, where 0.5.3 accumulates with `size = (size << 7) + (byteRead & 0x7F)`.

**Fourth**, the migration was done, and the patch needs **five** of those
seven, not all of them.

Each candidate was built and run against `plays MP4 (mp4box)`:

| Applied | Result |
|---|---|
| `getSampleList` alone | fails |
| `getSample` + `getSampleList` | fails |
| `buildTrakSampleLists` + `getSampleList` | **passes** |
| all seven | passes |
| all but `items` and `entity_groups` | **passes** |

So `buildTrakSampleLists` is the one playback depends on. `items` and
`entity_groups` turn out to be **0.5.2-era leftovers, not fork changes**: 0.5.3
initialises both in the `ISOFile` constructor, which is also the better place -
a `prototype`-level array is shared by every instance. They are dropped.

The other three - `writeHeader`, `getSample`, `flattenItemInfo` - are kept even
though playback passes without them. They differ from **both** 0.5.2 and 0.5.3,
so they are deliberate fork changes, and the paths that would exercise them
(download, merge, image items) have no end-to-end coverage. Dropping them
because one test still passes is the exact reasoning that shipped the original
regression.

`MPEG4DescriptorParser` is **not** in the patch: that difference is upstream
fixing a real bug, and 0.5.3's version is taken.

The generated file is structurally identical to the candidate that was tested -
337 declarations and assignments, zero differences - and against the old
vendored copy every one of the 337 assignments matches, the only changes being
the two dropped leftovers and the two declarations that carry the descriptor
fix and the constructor initialisation.

So mp4box is now **generated** from `mp4box@0.5.3` plus
`patches/mp4box@0.5.3.patch`, like hls.js and dash.js. 318 KB of unattributed
JavaScript becomes a published tarball plus a 37 KB patch of five named
changes.

- `players/mp4/MP4Player.mjs` and `modules/dash2mp4/mp4merger.mjs` import
  `{MP4Box, DataStream}`; the vendored file exports them directly and drops
  the trailing CommonJS block

**Fifth, 2.4.1 (2026-09-25).** mp4box 2.x is a TypeScript rewrite that
rolldown bundles into an entry point, `dist/mp4box.all.mjs`, and a shared
chunk, `dist/styp-9TIZZDLN.mjs`. Inside the chunk every class and method keeps
its name (`class ISOFile`, `buildTrakSampleLists`, `getSample`,
`releaseSample`), so each of the five changes above could be looked up. Only
two still needed porting:

| In the 0.5.3 patch | In 2.4.1 |
|---|---|
| `writeHeader` writes a uuid box's hex-string `uuid` as 16 bytes | **landed upstream** - 2.x's `Box.writeHeader` does exactly that |
| `flattenItemInfo` without the idat offset for `construction_method` 1 | **upstream's own code, not a fork change** - it is, whitespace aside, mp4box's source as of `6ebcc41` (2023-10-26), the commit before `a6ff3ce` added that offset. It differs from both releases because Andrew's copy was built between them, like dash.js's. 2.4.1's is taken; FastStream reads no image items |
| `samples_stored`: `buildTrakSampleLists` starts it, `getSample` records each sample whose data it loads | **ported** - `MP4Player.freeSamples` releases exactly those (so did the re-encoder's `MP4Demuxer`, removed 2026-09-30) |
| `getSampleList(moof, trexList)` | **ported**, same logic; the chunk inlines most flag constants as numbers, so the port does too. `mp4merger.mjs` reads every fragment of a DASH or fMP4 HLS save with it |

So `patches/mp4box@2.4.1.patch` is 5 KB against 37 KB, all of it additions to
the chunk. The API changes are in FastStream's own code: `createFile` is an
export of its own now (`MP4Box.createFile` is gone); `initializeSegmentation()`
returns one initialization segment for all tracks unless asked for
`'per-track'`, which `MP4Player`'s SourceBuffer per track needs; `onError` is
called with `(module, message)`; and `DataStream.BIG_ENDIAN` became the
exported `Endianness.BIG_ENDIAN` - the old name would have read `undefined`
without a word, and only worked because big-endian is the default.

The three published files - the entry point, the chunk and rolldown's
400-byte runtime - are copied side by side into `chrome/player/modules/mp4box/`
and the browser resolves the imports between them; nothing is bundled here.
The chunk names are content hashes that change with every release, so
`tools/sync-vendor.mjs` lists them (`MP4BOX_CHUNKS`) and fails the sync if the
files import anything else.

Checked by: ESLint's `no-undef`/`no-unused-vars` over the stock and the patched
chunk (nothing either way); `plays MP4 (mp4box)` for `MP4Player`; the DASH and
fMP4 HLS saves in `save-video.e2e.mjs` and `save-fmp4.e2e.mjs` for
`mp4merger.mjs`; and a new test in `modules.e2e.mjs` for the re-encoder's
`MP4Demuxer` (removed with it on 2026-09-30), which no test ran before and which read
the most of mp4box's API. Each was mutation-checked: without the `samples_stored` push the demuxer
test fails, with the default combined `initializeSegmentation()` MP4 playback
fails, and with an empty `getSampleList()` every DASH and fMP4 save fails.

That demuxer test found a bug older than any of this. `getVideoChunks()` gave
each chunk the gap to the next sample's timestamp as its duration, but samples
come in decode order, so with B-frames the gap is often negative and
`EncodedVideoChunk` throws - any B-frame H.264 stream that fell back from
`mp4merger.mjs` to the re-encoder failed to save, on mp4box 0.5.3 as on 2.4.1.
Each chunk now carries its sample's own duration. The test first passed
locally and failed on CI: re-encoded with the machine's ffmpeg, its video had
B-frames only where the encoder was libx264 (CI) and not libopenh264 (a local
LGPL build). It now uses `sample.mp4`'s own H.264, copied, and checks that the
frames really are reordered; the DASH fixtures are encoded without B-frames or
scene-cut keyframes, so every machine builds the same ones.

Two lessons generalise. A library migration is not "provably inert" because
its diff looks additive - only the end-to-end suite settles it. And a
comparison tool that reports a small number is not the same as a small
difference: check that the tool can see the shape of the file it is reading.

## The one that stays vendored

vtt.js, 88 KB (knob, 28 KB, was the second until the audio settings went on
2026-10-10). It cannot be generated from a published artifact. Documenting their provenance
precisely is what a reviewer actually needs; adding a bundler to the build to
produce them from pinned commits would replace one unverifiable artifact with
another, since the reviewer would then have to trust our build pipeline
instead of Andrew's.

### vtt.js — 88 KB

Provenance is **proven and re-runnable**; see
"vtt.js: provenance proven, and re-checkable on demand" above, and run
`pnpm run verify:vtt`.

Two claims this document previously made here were wrong, and are recorded
because they show how the wrong answer was reached. It said the base was
**0.13.0** and that the file was a browserify bundle of videojs/vtt.js's
`lib/`. Both came from a line-count search across videojs/vtt.js releases,
which will always return a nearest release even when the true base is not in
the set at all. The bundle's own module map settles it: it requires
`./process/parse-content.js`, `./parser/parser.js` and eighteen more nested
paths that videojs/vtt.js's six flat `lib/` files do not have. The file is
**dash.js's `contrib/videojs-vtt.js/vtt.js`**, byte-identical across dash.js
v4.7.4 through v5.2.1, plus the changes `tools/verify-vtt.mjs` lists and an export line.

Imported by `SubtitleTrack.mjs` and `ui/subtitles/SubtitlesManager.mjs`.

### knob — removed 2026-10-10

The rotary control adapted from jherrm/knobs `Knob.js` at `b8a39650`, checked by
`pnpm run verify:knob`, went with the audio settings window, its only user.
`tools/ast-compare.mjs`, which `verify-knob.mjs` used, stays for `verify-vtt.mjs`.

### If this is ever revisited

The stronger version of this is to add it as a pinned git dependency, so
the lockfile records a commit hash, and bundle at build time. That gives a
reviewer a hash to check rather than a prose description. It costs a bundler
in the build and is worth doing only if a reviewer asks - for one small,
stable 88 KB library, the documentation above is the better trade.

## youtube.js — removed entirely, 2026-09-10

**Superseded.** `yt.mjs` (a fork of `youtubei.js`, github.com/LuanRT/YouTube.js),
`googlevideo.mjs`, `YTPlayer`, the sandboxed evaluator and `yt_runner.js`
are deleted from the source tree, not spliced out of one target. No build
ships YouTube support anymore. Previously this file documented that
`NO_YOUTUBE` (`build.mjs`, `buildFirefoxAmo()`) removed it from the AMO
target only, while the GitHub self-host builds still shipped an unmeasured
~33,000-line vendor of it with no established npm-release provenance —
that gap is now moot everywhere, not just resolved for AMO. See
the "YouTube removal" section of `docs/notes/history.md`.

Unrelated to the removal, the AMO manifest drops the `contextualIdentities`
permission (`build.mjs`, `buildFirefoxAmo()`). Mozilla's schema scopes that
permission to the `browser.contextualIdentities` namespace - querying and
editing container definitions - and nothing in the project calls it.
Requesting a permission nothing uses is what an AMO reviewer stops on.

`cookies` was very nearly dropped alongside it and must not be: the
`DOWNLOAD` handler in `background.mjs` reads `sender.tab.cookieStoreId` and
passes it to `tabs.create()`, so that a download started from a container
tab opens in that same container. Firefox gates `cookieStoreId` on the
`cookies` permission - the bundled schema says so outright on
`downloads.download` - so removing it silently breaks container downloads
while leaving every test green. The first pass at this did remove it, on
the strength of a grep for `.cookies.` that `cookieStoreId` does not match.
