# The player

> Why the code in this area is as it is. A date on an entry is when it was learned; where
> the code and its tests say otherwise, they win. A section named in quotes may be in
> another file: [README.md](README.md) lists every section.

Sections, by area:

- Player core: "Player core: what the loaders tell the libraries", "Which version of a height gets picked", "A quality lowered when the computer drops frames", "The audio output", "The qualities a page's own player offers", "The subtitles a page's own player offers".
- Player engines: "Player engines: reasons behind the code", "MP4Player and its MediaSource", "MP4 from servers that do not answer ranges", "An MP4 paused, at its end, and played again", "An MP4's audio tracks", "A file is what its bytes are, and Firefox's own player keeps the page's headers", "AAC in a channel layout of its own, on Windows".
- Downloads and network: "Downloads between players, after seeks and errors", "Players in several tabs take turns", "Loading through the page", "Firefox VPN", "A copy-protected video stays in the page's player".
- Background: "Background: reasons behind the code", "The background's questions to a frame have a time limit", "The background analyses and hostile subtitle files", "A page loaded again keeps FastStream's player".
- Content scripts: "Content scripts: reasons behind the code".
- Interface: "Interface: reasons behind the code".
- Utils and options: "Utils, options, enums, dash2mp4: reasons behind the code".
- Measuring: "Measuring two builds: tools/bench-ab.mjs".

What each review and audit found, fixed and rejected is in
[../history/reviews.md](../history/reviews.md); read it before raising a finding again.

## Architecture facts that are easy to get wrong

- **Measured cheap, so left alone (2026-10-01, PF1-PF4).** In the e2e Firefox, on the
  Guardian, BBC, Spiegel and CNN front pages (20 s each):
  - **PF1:** the webRequest listeners ran 49-115 times per page, about 1-6 ms of handler
    time in all. A `types` filter would drop 65-85% of the calls (script, image,
    imageset, font, stylesheet, beacon) but saves no measurable time; not worth risking
    a stream of a type nobody thought of.
  - **PF2:** overlay-guard.js's check took 1.3 ms a second on a 1,500-element page,
    2.3 ms on 5,000, 9.5 ms on 20,000 and 23 ms on 50,000; dropping its per-element
    array spread saved only 5-25%. Since 2026-10-06 it rests while the tab is hidden and
    looks at once when the tab shows (visibilitychange).
  - **PF3:** content.js sends 3 messages per frame per page load, 9-12 on those pages.
  - **PF4:** `querySelectorAllIncludingShadows` took 0.2-3 ms per call, and one-walk
    rewrites were no faster. What it did have was a bug (searching an element's own
    shadow root), fixed and tested in content-cleanup.e2e.mjs.
  - PF1 was looked at again on 2026-10-06 and still left alone, for the same reasons.

- **content.js's measurements re-lay out the in-page player (2026-10-20).**
  `updateReplacedPlayer` sets the player's iframe to `display: none` while it measures the
  page's element: 8 times in the first 2 s of a soft replace, and after every resize. Each
  time, the player gets a resize event and, for a moment, the layout of an iframe's default
  300x150 (traced on CI, runs 39473761807 and 39476690456: a click whose point was taken
  then went to the video). Input in that moment lands in the wrong place, and the player's
  size-dependent parts (its media queries, subtitles) run twice. Left as it is for now
  (#501's fix was the spec's): measuring the page's element without taking the iframe out
  of the layout needs another way to measure, not tried yet. The e2e cases that click in
  the player wait for the measurements to end (content-overlays' `playerAtRest`), and the
  prompt's OK and the bar's click check the layout in the same task as the click (#697,
  `tests/e2e/confirmPrompt.mjs`).
  Only taking the element's styles showed the player again: a throw while measuring (the
  page's DOM refusing a node, a page script the measurement starts) left the player hidden for
  good, a soft replace's element shown and a hard one's stand-in in the page (glm's review,
  2026-11-16). `updateReplacedPlayer` now puts the player's style and id back, hides the element
  again and takes out what it put in, and returns null, which the soft-to-hard check does not
  read as a collapsed element (`contentScript.test.mjs`, "a player whose box keeps changing").

- **The element the player takes the place of has a box (2026-11-20).** `getVideo` climbs from
  the video through the parents "with the same bounds" and took the highest. A parent whose
  box is empty counts as one (a zero-height wrapper around an absolute player), and so did
  wrappers that have no box at all: `display: contents`, which component frameworks write
  around what they render (a custom element and a `div` of that kind, on a site the owner
  named). The highest was then such a wrapper: measured as 0 by 0, so the player got the 100 px
  minimum and the wrapper's class, and stood as a small box above the page's hidden player (a
  soft replace shows it as a block) or not at all (an iframe with `display: contents` is not
  rendered). `highestWithBox` now takes the highest parent that makes a box (whose `display` is
  not `contents`), else the video. A zero-height wrapper is still taken, as before: it hides
  the page's controls and pauses the videos inside it, which the video alone would not (the
  Claude reviewer's point against a first form that skipped every parent measuring as
  nothing); that the player is sized from such a wrapper's empty box is as it was and was
  not looked at. `boxless-wrapper.e2e.mjs` has the shape: before, the player came out 0 by 0 and
  not shown; now 640 by 360 where the page's player stood. Measured on that site too: 894 by
  503 at the player's place, before 0 by 0. With the player now inside such wrappers, two more places had to know them (Codex's review;
  its patch, with the two unit tests in `contentScript.test.mjs` that failed before it): the
  ResizeObserver watched the player's parent, and a parent without a box never reports a
  resize, so it now watches the nearest parent that makes one; and the miniplayer lifted the
  outermost wrapper (on that site it also holds other parts of the page) with a 100 px
  stand-in, and now takes `highestWithBox` too, the iframe itself there. "Does the player
  fill the body" is unchanged: it must count a body without a height. Left as they are, with
  no page known that has them: a `display: contents` shadow host whose video sits in a named
  slot (the player's iframe gets no `slot` and would not be shown), and media or controls
  that are siblings of the player's box inside such a wrapper (they are neither paused nor
  hidden; a wrapper without a box says nothing about what belongs to the player).

- **Measured and changed (2026-10-06).**
  - A video under five minutes is redrawn every animation frame (`progressLoop`); the loop
    ran on while the video was paused, 144 times a second on a 144 Hz screen. It stops
    while paused (unless the fine time controls are open), and `play()` starts it again
    (player-controls.e2e.mjs counts the updates).
  - The same pattern twice more, fixed 2026-11-13 (a review). With the A-B loop on, its check
    asked for every animation frame, a paused video too: 60 to 144 wake-ups a second for
    nothing. It stops while the video is paused (a GIF being recorded keeps it) and starts
    again with every play (`InterfaceController.play`); a seek made while paused is still kept
    within the loop by the video's `timeupdate`, which already did that in a background tab
    (`loopMenuFrames.test.mjs`, `player-menus.e2e.mjs`). And `AudioAnalyzerNode.volumeLoop`
    re-armed every 64 ms / playbackRate although `recordVolume` returns at once while paused:
    the page woke 125 times a second for the whole video while the background analysis
    (silence skipper, fine-time tool) ran - it plays at 8x and waits paused whenever it is more
    than 60 s ahead of the player, most of the time - and 15 times a second for the main
    player's while paused, hidden tabs included. Paused, the loop now looks every 250 ms; a
    `play` runs its next round at once (the 8x analysis would lose up to 2 s otherwise), and a
    stop clears the next round, so `destroy()` leaves no timer behind
    (`backgroundAnalyzers.test.mjs`).
  - Downloads (#359): a video starts with three downloaders and the speed test decides per
    two samples (per sample since 2026-10-22: "How many at once while short"): playable 0.45 s after the player appears instead of 0.68 s, six
    connections at 1.8 s instead of 3.3 s, the full preload no faster (the line is the
    limit). An HTTP 429 or 503 halves the downloaders (one stays), stops the test and holds
    every download for its Retry-After (30 s at most); the player starts its next video with
    one. Changed the same evening (the user: "as fast as the server allows"): FetchLoader
    retries a 429 too and tells each 429/503 at once (onSlowDown); answers of one burst
    (2 s) halve once; a downloader taken away mid-fetch hands its download back to the
    queue, one delivering a finished download finishes first (StandardDownloader.retire -
    before, the player heard "aborted" and a finished piece was thrown away); after a calm
    period (15 s or the Retry-After, doubling per slow-down in a row, 2 min at most) the
    speed test probes again, and a probe that climbs without a slow-down ends the caution.
    The next video's speed test after a slow-down is such a probe.
  - A decoder Firefox cannot create (its error names InitIPDL) leaves its codec out after
    one decode error, not two (LevelManager.noteVideoDecodeFailure): HEVC on a GPU-less
    Windows Firefox left a live DASH stream at "Failed to load video!".

- **`play()` does not wait for the audio (2026-10-01).** With no sound device (CI's Linux
  runner) the player's AudioContext stays suspended and `resume()` never settles; `play()`
  waited for it, so it never finished, and autoplay's `autoPlayTriggered` was never set.
  `startAudio()` now starts the context once, without waiting, and starts the background
  analyzer when the audio runs (client-setup.e2e.mjs fakes the never-settling resume).
  Specs that need actual sound (firefox.e2e.mjs's 8x pin; audio-tools.e2e.mjs until the audio
  settings went, 2026-10-10) check for it; without it they skip, except on Linux CI, which has a PulseAudio null sink since
  2026-10-03 and fails them there (`tests/e2e/soundCheck.mjs`, #265).

- **Nothing else in the tab plays while FastStream's player does (2026-10-04).** Opening
  the player pauses what is inside the box it takes over (content.js `pauseAllWithin`,
  content-cleanup.e2e.mjs). A site's player outside that box, or in another frame, played
  on under FastStream's, and the user heard both, typically a video started before
  FastStream was turned on. Now the player reports its play and pause (`PLAYER_PLAYING`,
  `FastStreamClient.reportPlaying`; also "stopped" when its context goes with a source
  change). The background keeps `tab.playingPlayers` and sends every frame
  `HOLD_PAGE_MEDIA` (`sendPageMediaHold`). While held, a frame pauses its media and pauses
  again whatever the page starts (`pauseHeldMedia`, a `play` capture listener on the
  document and on the shadow roots content.js listens in). The hold ends when the player
  pauses, when its frame goes (`FRAME_REMOVED` from the player, or from the page naming
  its iframe), and with `REMOVE_PLAYERS`; a frame that loads meanwhile gets it too.
  - **Fails open:** a player frame the tab no longer knows counts as stopped, and a
    restarted background releases on the player's `FRAME_REMOVED`, so the page is never
    left unable to play.
  - **Not reached:** media never in the document (`new Audio()` kept detached), and Web
    Audio. Their `play` events reach no listener, and hooking the page's
    `HTMLMediaElement.prototype.play` was judged too intrusive.
  - **Tests:** page-media-hold.e2e.mjs (another video in the page and a sound in a
    cross-origin frame; it fails on the code before), backgroundPageMediaHold.test.mjs, and
    contentScript.test.mjs `HOLD_PAGE_MEDIA`.

- **Already Manifest V3.** `chrome/manifest.json` is `manifest_version: 3`
  with a `service_worker`. `build.mjs` rewrites that to `background.scripts`
  (a non-persistent event page) for Firefox. There is no MV2 migration to do.
- **Nothing is bundled.** The browser loads every `.mjs` file natively as
  ES modules. `build.mjs` is a file-copier plus a conditional-compilation
  preprocessor — not a bundler. Introducing whole-tree bundling is a
  behaviour change, not a refactor.
- **The hls.js/dash.js hooks are already the official public APIs.**
  `HLSPlayer.mjs` passes `loader: HLSLoaderFactory(this)` (hls.js's
  documented config option) and `DashPlayer.mjs` calls
  `dash.extend('XHRLoader', DASHLoaderFactory(this), false)` (dash.js's
  public extension point). The AMO problem is that the vendored *bytes*
  aren't an official release — not that the integration is hacked.
- **Vendored library versions are current**, not stale: dash.js reports
  `VERSION = '5.2.1'`, hls.js is 1.7.3 (`package.json`). The vendored dash.js
  was a pre-release `development` build, not 5.1.0 - measure a patched
  bundle against the commit it was built from, not the nearest release
  (`docs/vendored-libraries.md`, dash.js "Status").

## Player core: what the loaders tell the libraries

- **hls.js's playlist loader has no `onAbort`** (`hls.mjs`, `PlaylistLoader.load` passes
  `onSuccess`/`onError`/`onTimeout`). `HLSLoader` reports a failed playlist with `onError`
  and `FetchLoader`'s `stats.error` (`{code, text}`). A fragment or key that fails is asked
  for again by `HLSLoader` itself after 1 s, while hls.js waits for that load. It got
  `onAbort` until 2026-12-10 (upstream's design), but hls.js asks again after an abort it
  did not start only once its stream controller has a transmuxer, that is once a segment has
  loaded (`handleFragLoadAborted`): a stream whose first segment failed said "Loading..."
  with no error for good (a hoster refusing every segment with 403, measured 4 min). A failed
  download's stats say `aborted` too, so an abort by hls.js is kept apart (`abortedByHls`):
  only then is the segment not asked for again. Since 2026-12-25 `FetchLoader` retries a
  segment's first load twice, after 1 and 2 s, and goes on at the byte it was cut
  (`segmentConfig`); before, hls.js's `maxRetry` of 0 held for it, and one cut connection was a
  failed download: the segment from byte 0 after 2 s and a downloader less. Simulated, a seek
  whose segment is cut at 60 %: 10.8 -> 6.5 s (3 Mbit/s a connection), 5.4 -> 3.9 s (6 Mbit/s for
  all). Later loads of one that failed have none, as hls.js retries it itself, so a dead server's
  error comes 3 s later and a refused link's (4xx, never retried) when it did. A download ahead,
  DASH and MP4 have six. From the third
  failure in a row of the same one it gets
  `onError` (`SEGMENT_FAILURES_BEFORE_ERROR`), so hls.js retries it by its own policy and
  fails the player once it gives up: measured, the error shows 43 s after a refused first
  segment (hls.js's 6 retries, 1 s growing to 8 s; `hidden-streams.e2e.mjs`). Before the
  count, a dead segment (an expired token's 403) spun forever. `DashLoader` counts the same way and then gives dash.js `onFail` and the player an
  error (2026-09-30). `MP4Player` asks a failed range again after 2, 4 and 8 s, then shows
  the error once playback reaches it (`retryFailedRange`).
- **`<video>` fires no `error` for a manifest that never loaded.** `HLSPlayer` passes a
  fatal `Hls.Events.ERROR` on as `DefaultPlayerEvents.ERROR` (after a fatal error hls.js
  loads nothing more). `DashPlayer` does the same for dash.js's manifest codes
  (`MediaPlayer.errors` 10, 11, 25) until `initialInit`. Before that, a dead `.m3u8` or
  `.mpd` spun forever (`failed-load.e2e.mjs`).
- **`DownloadManager.getFile` answers a finished download from its store** (keyed by URL,
  range and type). So a playlist or manifest that gets loaded again must be removed once
  loaded, and `HLSLoader` and `DashLoader` do that. Before, a live HLS stream stopped
  where its first window ended: one request reached the server in 30 s
  (`hls-live.e2e.mjs`). dash.js reloads a live manifest only once playback has started
  (`ManifestUpdater`'s `isPaused`), and a local live MPD never got that far in the web
  player. So the DASH side is covered only by `tests/unit/manifestReload.test.mjs`, which
  runs the real loaders and download manager.
- **`HLSPlayer.trackUpdated` starts at `levelDetails.fragments[0].start`.** hls.js has
  aligned a live playlist to its timeline before `LEVEL_UPDATED`; a VOD playlist's first
  fragment is at 0.
- **mp4box 2.x's `info.fragment_duration` is a `{num, den}` fraction.** Without a `mehd`
  box it is also only what had been parsed when the metadata was read. So
  `MP4Player.calculateDuration` reads `mehd` itself, and otherwise the tracks as they grow.
  Dividing the fraction gave NaN, and every fragmented MP4 died at the start. A long
  fragmented MP4 still stops after about 3 s in `MP4Player` (not fixed).
- **A save pins its fragments (`ReferenceTypes.SAVER`) last**, just before the `try` whose
  `catch` unpins them. Anything that throws in between leaves them pinned for the session.
  It downloads them through `players/SaveFragmentFetcher.mjs`: the next few (the user's
  downloader limit) while the converter reads the current one, in order; the `catch` calls
  its `cancel()`, which aborts what is still downloading for the save. They go at priority -1,
  and nothing else cancels or holds them: not the network yield, not a paused player's hold
  (2026-10-09, "Downloads between players").
- **A partial save keeps the time of the fragments it lacks** (2026-10-04, #224). Both
  writers place samples one after the other, so a hole would close up. `MP4Merger` (DASH)
  and `HLS2MP4` (HLS) stretch the last sample before a hole until the next fragment's
  decode time. In HLS that is only within one timeline (same `cc`, a jump in `sn`): at an
  `EXT-X-DISCONTINUITY` the clock starts over, and the pieces are written back to back. An
  audio rendition has holes of its own, and without the padding it played out of step with
  the video after the first one (`hls2mp4.test.mjs`, "discontinuities"). **Since 2026-11-13 (a
  review) it also says how long it is.** An Alt-click save of 10 minutes of an hour-long stream
  said it lasted an hour (Firefox takes `video.duration` from the moov), with a seek bar to
  match: both converters wrote the whole stream's length into mdhd, tkhd and mvhd (`HLS2MP4`
  hls.js's level `totalduration`, `MP4Merger` the DASH period's). In both `finalize()`s the
  media's length (mdhd) is now the sum of its sample durations, the track's (tkhd) what its edits
  present, and the movie's (mvhd) the longest track's; `MP4Generator` rounds the three to its
  ticks and takes tkhd/mvhd from the new `presentedDuration`. `hls2mp4.test.mjs`,
  `mp4merger.test.mjs`.
- **Fast playback needs no bigger forward buffer** (measured 2026-10-04, #214). hls.js keeps
  10 s ahead (`maxBufferLength`), which at 8x is 1.25 s of wall time. In the e2e Firefox on
  the owner's PC: a 10 min 720p HLS at 3 Mbit/s with 4 s segments, a 15 s pre-buffer, then
  30 s of wall time at 1x, 4x and 8x (the player's limit; 16x is clamped to 8x). There were
  no `waiting` events and no time at `readyState` < 3, and the forward buffer never fell
  below 9.1 s. With the buffer at 10 s × rate (at most 60 s), the result was the same.
  hls.js reads the next fragment from the download manager's store, which is filled ahead
  by `DownloadManager`, not by this buffer; on a network slower than 8x the bitrate, a
  bigger MSE buffer would not help either. "Auto" quality stays "the highest level", as
  decided on #316 (D5).
- **`DownloadEntry.notifyWatchers`**: a watcher that throws neither silences the others
  nor skips the cleanup. `StandardDownloader.onSuccess` cleans up in `finally`, or the
  downloader stays busy for good - but only while it still holds the entry it delivered
  (upstream #568, ported 2026-10-15): an abort during the delivery (a watcher giving up on an
  AES-128 segment during its decryption, the downloads paused) has cleaned up already, the
  manager may have given the downloader its next entry, and a second cleanup ended that one,
  left "downloading" for good. `cleanup()` also resets `delivering`.
- **An HLS segment hls.js aborts leaves `HLSPlayer.activeRequests`** (2026-11-13). A loader
  leaves the list in its download's `onSuccess`, `onFail` or `onAbort`, and a download with other
  watchers tells only its last watcher that it was aborted (`DownloadEntry.abortWatcher`): an
  aborted loader that was not the last heard nothing and stayed in the list for the session, its
  loader and callbacks kept in memory, and the seek preview, the list's only reader, took it for
  a segment still loading. `HLSLoader.abort()` takes its loader out itself. `DownloadEntry` is
  unchanged: telling every watcher would reach the other players' and the saves' handlers.
  `HLSLoader.test.mjs`.
- **`SubtitleTrack.equals`** (`SubtitlesManager.addTrack` keeps one of two equal tracks): the
  same cues are one track unless the name *and* the language differ, as upstream has it. The
  2026-09-11 review took that `&&` for a typo, and the same file under another name was listed
  twice (restored 2026-10-15, `tests/unit/SubtitleTrack.test.mjs`).
- **`setSourceInternal`'s progress chain returns if another source came in**, both before
  it switches progress saving off and after it waits for the player. The wait ends when
  whichever player is current is ready, which may be the next source's.

## Which version of a height gets picked

`LevelManager.pickVideoLevel` used to take the highest bitrate among the versions of the
chosen height and never looked at the codec: 1080p AV1 at 2.5 Mbit/s lost to 1080p H.264 at
5 Mbit/s, and on a GPU without AV1 decoding a higher-bitrate AV1 version was decoded in
software. Now the players ask Firefox first (`players/DecodingCapabilities.mjs`, the Media
Capabilities API's `decodingInfo`) and `rankHeightGroup` orders the versions of that height
by, in turn: playable, no HDR the screen cannot show, decoded in hardware (`powerEfficient`,
which in Firefox means a hardware decoder), smooth, HDR when screen and decoder both can,
frame rate, codec efficiency (AV1 > VP9 = HEVC > H.264), bitrate.

- **It only reorders, and only within the height.** `matchQuality` still decides the height
  (the user's setting), so no answer ever lowers the resolution; nothing is removed. A
  version without an answer (no codec in the playlist, a probe that timed out) sits between
  hardware and software ones.
- **Frame rate and codec count only between hardware-decoded versions.** Between software
  ones, or ones without an answer, the bitrate decides as before: a deviation from the old
  pick needs a known hardware decoder behind it.
- **The answers are in before the first pick.** The pick is synchronous (dash.js calls it
  from its track selection). HLS: the `MANIFEST_PARSED` handler awaits the probes before it
  emits, picks and calls `load()` (`autoStartLoad` is off). DASH:
  `registerCustomCapabilitiesFilter` - dash.js 5.2 awaits custom capability filters
  (`CapabilitiesFilter._applyCustomFilters`, after its own codec filter) before selecting
  tracks. The filter always answers true. It gets the representation as parsed, with the
  AdaptationSet's `codecs`, `mimeType`, `frameRate` and `EssentialProperty` pushed down
  (dash.js's objectiron `commonProperties`). A probe gives up after 1.5 s, and a timed-out
  one is asked again next time, not remembered as unknown.
- **The container priority still runs after it**: with the default `mp4`, a WebM VP9 version
  of the same height loses to the MP4 ones unless the user picked WebM. Unchanged.
- **HLS audio levels store a whole MIME type** (`audio/mp4; codecs="..."`) in `audioCodec`,
  DASH a bare codec; `bareCodec` reads both.
- **A codec picked by hand is now a family per site** (`videoCodecFamilyBySite`, the 200 most
  recent sites; the site is the source's Referer or Origin, else the stream's host, without
  "www."). It was one global exact string (`prioritizedVideoCodec`, "avc1.640028"), which
  seldom matched anywhere else and, where it did, overrode every site. The old value is
  ignored.
- The option `decodingAwareQuality` (on) switches the ranking and "playable audio first" off.
  The quality menu shows HW/SW (`getDecodingLabel`) and the codec name of each version.
- **Measured:** unit tests only (`tests/unit/decodingAwareQuality.test.mjs`,
  `DecodingCapabilities.test.mjs`, the `setOptions` test in `FastStreamClient.test.mjs`); 20
  of the ranking tests failed against the old `LevelManager`. Not yet run in a real Firefox:
  check a stream with AV1 and H.264 at one height, the menu's labels against
  `about:support`'s codec table, and the start-up delay the probes add.
- mpv still picks its own version (`--hls-bitrate`, highest): issue #330.

## A quality lowered when the computer drops frames

His wish: a version this computer cannot decode in time is stepped down, and never without a
word. `DroppedFrameWatch.mjs` reads Firefox's `getVideoPlaybackQuality()` once a second at the
time updates (`watchDroppedFrames`).
- **When**: a fifth of the frames dropped over 10 s of steady playback, after a version's first
  4 s, and only with 100 frames or more in the stretch. Steady means playing at 0.5x-1.25x, not
  seeking or starving, in a visible tab or in picture-in-picture. A seek, a change of speed, a
  stall and its end start the stretch again (the counts run on through them).
- **Where to**: the best version of the next smaller height, else the same height at a lower
  frame rate (`lowerLevel`); nothing lighter, nothing done and nothing said.
- **Said**: the status line, 15 s: "Quality lowered to 720p: this computer dropped 30% of the
  frames at 1080p. Choose 1080p in the quality menu to keep it." A height that comes at two
  frame rates is named with its rate (720p60).
- **A version picked by hand** in the quality menu is never stepped down from, also through
  the new player another of the page's files plays in (`keepChoiceOnce`); a new video forgets
  it. Nothing steps back up by itself.
- Off with the option `lowerOnDroppedFrames` ("Lower the video quality when this computer
  cannot show all frames in time").
- **Measured:** unit tests (`DroppedFrameWatch.test.mjs`, `FastStreamClient.test.mjs`,
  `statusLevels.test.mjs`) and `page-qualities.e2e.mjs` in Firefox 158, where the video's
  count is stood in for (a third dropped): 720p stepped down to 360p with the message, and
  720p picked again stayed. Red without each part. Not measured: a real slow computer.

## The audio output

His wish: the sound on another device than the system's default (headphones, say).
`AudioOutputDevice.mjs`; the audio button's list has an "Audio output" part: Default output,
the device chosen, "Choose an output...".
- **How**: all of the player's sound runs through Web Audio, and Firefox has no
  `AudioContext.setSinkId`. For a chosen device the graph's end goes into a
  `MediaStreamAudioDestinationNode`, whose stream a hidden `<audio>` plays with
  `setSinkId(device)`; the graph moves over only once that plays. For the default output
  nothing changes: the graph ends at the context's destination, as before.
- **Measured on Firefox 158** (extension pages; the harness answers the chooser with
  `media.navigator.permission.disabled`):
  - `selectAudioOutput` and the element's `setSinkId` exist; in a page's iframe only with
    `allow="speaker-selection"` (else `NotAllowedError`, "Document's Permissions Policy does
    not allow..."). content.js gives the player's iframe that token.
  - `selectAudioOutput` needs a click, also with a known `deviceId` (`InvalidStateError`
    without one).
  - A device is usable only in the document it was chosen in: the next video's player
    (a new document) gets `NotFoundError` for the saved id.
- **So**: the choice is kept (`chrome.storage.local`, `audioOutputDevice`), and each new
  video starts on the default output and says so in the status line: "click here to play it
  on <device>". The click opens Firefox's chooser with that device picked (or nothing picked,
  when it is gone). A device unplugged while it plays (`devicechange`, gone from
  `enumerateDevices`) sends the sound back to the default output, with the same notice.
- **Not established**: whether a real prompt can be remembered so that the chooser no longer
  shows; the latency the detour adds (A/V sync); whether more than two channels get through it.
- **Tests**: `AudioOutputDevice.test.mjs` (20, drafted by glm-5.3-flash and checked; each
  review fix red without it), `statusLevels.test.mjs` (the clickable status message),
  `audio-output.e2e.mjs` in a page's iframe (chooses, the next video's notice and its click,
  back to the default; skips on a machine with no audio output).

## The qualities a page's own player offers

His report (a film on a film site, its hoster): the player showed one quality and played the
lowest, though the page's player offers three; MPV mode sent the lowest too. The hoster's
Playerjs is set up with `file: "[360p]<get_file link>,[720p]...,[1080p]..."` and
`default_quality: "360p"`; the page's video asks for the 360p link, which answers with a 302 to
the CDN (`remote_control.php?time=...`). That one request was all FastStream saw. Measured in the
test Firefox: `player.api("qualities")` gives only the labels (`["360p","720p","1080p"]`); the
links are only in the page's script. FastStream had the 360p file twice (the link, from the
video's `loadedmetadata`, and the CDN's address) and played the CDN's.

- **Reading them** (the background asks with `GET_PAGE_QUALITIES`): `<source>` elements that name their
  quality (Plyr's `size`, Video.js's `label`/`res`, Fluid Player's and OpenPlayerJS's `title`, MediaElement's
  `data-quality`); whatever the page wrote out, for any player ("Lists the page wrote out itself" below); and
  `fromPlayers`, the list a player holds now, only for one fetched or made at run time, which no text of the page has:
  `Artplayer.instances`, every `jwplayer(n)`, `videojs.getPlayers()`, `OvenPlayer.getPlayerList()`, a DPlayer in any
  global variable (data properties only, so no getter of the window runs), a `<media-player>`'s `qualities`. One shape
  for all: `{url|file|src, label|html|name|res|height}`. A page method is called
  with this script's `Reflect.apply`: the page's `Function.prototype.apply` cannot read the
  content script's argument list, and every call came back empty. Only what the page holds; no
  guessed sibling URLs. A list counts with 2 to 12 files, each with a label (sources without one are formats of the
  same file: JW Player's `[{file: "a.mp4"}, {file: "b.mp4"}]` was a menu of two empty rows).
- **Tying them to the stream** (`PageQualityPick.listForSource`): the stream's URL, or the address
  its request was first made to (`TabHolder.noteRedirect`, from `webRequest.onBeforeRedirect`; the
  source keeps it as `requestedUrl`), a start time (`#t=0.1`) left out. `sendSources` asks each frame the streams came
  from (`attachPageQualities`, 1 s at most) and sends the list as `qualities`. No list for a manifest the page calls
  "Auto": it holds the qualities itself, and Auto took the page's 1080p playlist in its place.
- **Playing them** (main.mjs): the stream played is the entry the quality setting asks for
  (`pickQuality`: the smallest at or above it, Auto the highest; none when no entry says its
  height). The quality menu lists them (`FastStreamClient.getMenuVideoLevels`, ids
  `page-quality:<i>`); the player's own levels stay as they were, for the analyzers, the
  downloads and the embed API. A pick plays the file from the same time, nothing of its start
  first (`playPageQuality`, the start-time path of #465). The remembered time goes by all the
  list's files (`VideoSource.setQualities`): it went by the URL played, and the CDN's
  `remote_control.php` was the same for every film on its node. Until 2026-12-12 it went by the first file, so a
  page with a file of its own on the same CDN could name another video first and see where its player jumped to.
- **MPV mode** (`openInMpv`): the same pick, asked of the page at the hand-off; the list goes in
  the host message as `qualities` (`MpvBackend.relayQualities`). Host 11 ignores the field; mpv
  offering the list is the next step (docs/notes/mpv.md). The player's own mpv button is not
  overridden.
- **Tests:** `pageQualities.test.mjs` (the hoster's real file string, each player's shape), `pageWrittenQualities.test.mjs`,
  `PageQualityPick.test.mjs`, the menu and the switch in `FastStreamClient.test.mjs`, MPV in
  `backgroundMpv.test.mjs` (the hoster's redirect; two fail without the pick), and
  `page-qualities.e2e.mjs`: the hoster rebuilt locally (a cross-origin frame, the file string,
  302s to a "CDN") - the 720p file plays, the menu offers both, a switch at 4 s goes on at 4 s.
  Live, on the real hoster (the same file): 1080p (1920x816) played, 360p/720p/1080p listed, the
  switch to 720p went on from where it was.
- **The player libraries, in CI** (`ext-specs/player-qualities.e2e.mjs`, 2026-11-27): one page per
  library, set up as its docs tell a site to offer several files, all playing 240p/360p/480p
  files of the run's own from 127.0.0.1 (made from `long-av.mp4` by `mp4Shapes.mjs`) and starting
  on 240p. First each page's own quality menu must offer the three, FastStream off; then
  FastStream must list the three in `source.qualities`, play 480p (Auto) and switch to 240p and
  360p through `setCurrentVideoLevelID('page-quality:<i>')`. Covered: Plyr (`<source size>`),
  Video.js 8 with @silvermine/videojs-quality-selector, Artplayer, xgplayer (`definition`),
  MediaElement with mediaelement-plugins' quality feature, OvenPlayer, OpenPlayerJS (`title` and
  its levels control), Vidstack (sized sources), DPlayer (its docs' `const dp` is on no window: read in the page's
  script), and two pages without a library (2026-12-25): buttons that name their files in an attribute, and a saved
  state (JSON) the page builds its menu from. Artplayer's, Video.js's, OvenPlayer's and Vidstack's pages fetch their
  list, so that only the player holds it. Each entry must come with its file, which is what mpv gets.
  The libraries are the releases
  `live-specs/player-libraries.json` pins, from the npm registry (`tests/e2e/npmPackages.mjs`,
  integrity-checked, in memory; no Actions cache: `pnpm install` needs the registry anyway), so
  `toolchain-updates.yml`'s rolling update PR runs this spec on every new release, and one that
  moves its qualities turns CI red there. Not covered: libraries without an npm release a page
  can load (JW Player, Playerjs, Bitmovin, THEOplayer, Flowplayer: proprietary), Fluid Player
  (its npm package holds only sources for a bundler), and those whose quality menus list only
  HLS/DASH renditions (Shaka, Clappr, Media Chrome, Video.js 10, hls-video-element).
  `QUALITY_PLAYERS=plyr,xgplayer` narrows a run.

### Lists the page wrote out itself (2026-12-25)

A player in a `const` or a module (DPlayer's docs, every bundled one) is on no window, and a page's own menu is no
library's; both were known by their menu only, so mpv got no list. `page-written-qualities.js` reads what such a page
wrote, starting from the file it plays (`GET_PAGE_QUALITIES` names the frame's files; without one nothing is read):
- **Scripts** (inline, JSON too) and **settings in an attribute** (`data-setup='{"sources": [...]}'`) that hold the
  file's name: arrays of plain objects (`{file: "...", label: "720p"}`, any key), objects that map a quality to its
  file, and Playerjs's file string in a variable. Read as text, never run.
- **A menu's entry** that names the file in any attribute (XPath: every attribute that holds its name): the entries
  beside it with the same attribute (`<button data-src>`, `<option value>`).
- **One video's qualities, not several videos.** The whole label must be a quality ("720p", "HD 1080", a bare "720"
  only in a field for it), each once. What differs between the entries may only be technical (type, size, bitrate, a
  backup file): a title, a poster, a length or a page that differs says they are different films with a quality each,
  and Auto would have played the other film. A list that cannot be read whole (`file: hdUrl`, an object inside) is
  none: the entry left out may be the best.
- **Bounds:** scripts up to 4 MB that hold the file's name, 50 attributes, 200 entries, 12 files; objects up to 4096
  characters; the patterns take one pass (`pageWrittenQualities.test.mjs`, "stays quick on a script made to be slow").
- **Left out:** addresses a page puts together or decrypts in its code, and Bitmovin's, THEOplayer's and Flowplayer's
  API (their qualities are HLS or DASH renditions; Bitmovin's `progressive` list is read where a script writes it out).

Which way each player's qualities come (FastStream and mpv alike; HLS and DASH: from the manifest itself):

| player | several files, read from |
|---|---|
| Plyr, OpenPlayerJS, Fluid Player, Video.js's `<source>` | the `<source>` elements |
| Playerjs, xgplayer, DPlayer, a page's own menu, any player set up in the page | what the page wrote out |
| Artplayer, JW Player, Video.js, OvenPlayer, Vidstack, a global DPlayer | the same, else the player's own list |
| a menu that makes a file only of the entry picked; MediaElement, whose page keeps only the `<source>` in use | the menu (below) |
| Shaka, Clappr, Media Chrome, Video.js 10, Bitmovin, THEOplayer, Flowplayer, bare hls.js and dash.js | HLS and DASH only |

Readers of their own for Playerjs, xgplayer's menu and videojs-resolution-switcher were dropped for this one (2026-12-25):
`player-qualities.e2e.mjs` and `page-qualities.e2e.mjs` pass without them.

### Qualities only the page player's menu knows (2026-11-27)

His report: cineby.xyz with the "Simplify" source (a zxcstream.xyz hoster) played 360p, though its
player offers 360p/480p/1080p. Read in its bundle: one encrypted link per quality, and only the one
picked in the menu is decrypted into a file, so no page list holds the others. Its menu: controls
that leave the DOM when the mouse rests, a gear, then a "Source quality 360p" row, then the list,
each built on its click (framer-motion); Escape closes nothing; a new `<video>` per file; its
"1080p" is the 854x480 file. Script clicks (`element.click()`, no user activation) and synthetic
mouse moves work on it, also after the takeover shrank the player to 0x0.

- **In a hidden page** (2026-12-25; a fullscreen mpv in front hides Firefox's window) the steps of a menu may take 25 s
  together for a switch: Firefox gives such a page timers once a second, and animation frames at gaps that double for as
  long as something asks for them (measured 1, 3, 7, 15, 31, 63 and 127 s after it was hidden). "Simplify" slides its
  settings away before it builds the list (framer-motion: two frames), so a pick in mpv failed at 1.5 s.
  *Known limit: only the first pick in a hidden page is reliable* (3 to 5 s on the live page). A second one 12, 25 and 80 s
  later found the gaps too long: an empty answer after 27 s, mpv says so and plays on; a third sometimes worked. Showing
  the page starts the gaps anew. Pausing the page's endless CSS spinner, finishing its short animations and leaving the
  menu open did not help. Finding a menu keeps 1.5 s: a next episode that loads hidden goes to mpv without the list
  of such a menu (a known limit too; it would have to follow later, in a message mpv-config's script does not know yet).
- **A menu that opens where it was left** ("Simplify" too, until its controls leave the page): closed on its list, it
  shows the list at once, not the settings with the "Source quality" row. A switch within about 2 s of the first read
  waited for that row; now each step also ends with the list.
- **Reading the menu** (`chrome/page-quality-control.js`, a content script before content.js;
  `PAGE_QUALITY_PROBE`): a list already in the page around the video, else one opened through its
  controls: buttons named after quality, then settings (FastStream's languages and the players'
  own), then quality/gear classes, then an unnamed menu button, at most 4; in an opened menu, a
  row that shows a quality as its value first. A list is 2 to 12 entries whose whole text is a
  quality label, with two heights at least, most of its parent's children (an entry in a wrapper of
  its own counts in the list above it); a bare number only in a list that says what it is, and only
  a height videos have (no years). Open shadow roots count. The steps are kept by name, taken before
  their click (a class that changes when open is left out, and so is the quality a row shows), and
  found again in the video's player first, outside it never in another video's player. The menu's
  own mark of the entry in use counts on the entry, what it holds, and its wrappers. The menus are closed again: Escape, then the opener when
  it says it is open or its menu still shows (a menu hidden by the page is closed; what a takeover
  hid with `display: none !important` does not count).
- **Switching** (`PAGE_QUALITY_SELECT`): the menu opened again from its deepest step still open,
  the entry clicked (the same label twice: the one at the same place), then the page's video waited
  for until it plays another file or loads again: the same element, a new one, or one of this player
  on another file than before the click (a teaser or a feed beside it is none of them); its address
  and size are the answer. One probe or switch at a time per frame; the latest 8 menus are kept, and
  a probe that found none is made again when asked again.
- **The relay**: only from FastStream's player, only to the frame it sits in. The page's new file is
  no new video for the background: a frame with FastStream's player is not watched at all.
- **The player** (`FastStreamClient.probePageQualities`, `PageQualityMenu.mjs`): asked once per
  source, at its metadata, for a single file from the page (no levels of its own, not live). The
  entries have no address but the playing one (the menu's mark, else the nearest size class: a
  1920x800 film is "1080p"). The quality setting picks as for a page list; the switch goes through
  the page, and its file plays only from the played file's origin (it gets that request's headers;
  no step down from https), and, picked automatically, only when its real size (else its label's,
  for a file slow to load) gets closer to the setting. A pick by hand says that the page switches,
  and when it did not; any pick made during a switch (of the same source) is made once that one
  is done, instead of what it brings. mpv gets the entries too, a key in place of a file for those without one
  (docs/notes/mpv.md, "A pick in mpv the page has to make").
- **Chosen once, before anything plays** (`chrome/background/PageMenuQuality.mjs`): the player's own
  probe started on the page's default file and rebuilt itself on the switched one about 2 s later
  (his report: a visible reload after pressing play). Now the background asks the page's frame as it
  detects a single file there (`onSourceRecieved`, tab on, not MPV; at most 4 files per page, a
  known piece never, the file a switch loaded never), picks by the setting and has the page switch,
  with the same rules as an automatic pick in the player (`playableSwitch` against the file or its
  address before a redirect, `closerTo` by the real size). The choice is kept per frame and file, so
  the player's start and an mpv hand-off share it (one probe, one switch). `sendSources` waits for
  it (`withMenuQualities`), within caps counted from its start: the menu's answer within
  `MenuProbeCapMs` (2 s), the switch within `MenuSwitchCapMs` (4 s) of that answer. A menu found
  after the first cap switches nothing: the player started on the page's file, and its own probe
  at metadata stays the fallback. The player gets the switched file with the menu's entries as its
  `qualities` (the played file and the switched one with their address, the others with
  `control`), so it lists them, does not probe again, and a pick by hand switches through the page
  (`source.pageFrameId` is the page frame, as before). The switched file, should the page's request
  for it come before the player's frame is there, is no source of its own beside the file it was
  switched from; alone (the list cleared, or FastStream off and on while the page played it), it is
  the page's file. The probe's answer carries the page video's `width`/`height` (content.js) for a
  menu that marks no entry, and says `{none: true}` when it found the video but no menu (null still
  means no video to ask about).
  What it costs the start, counted in the stand-in (`backgroundPageMenuQuality.test.mjs`): nothing
  once the menu answered (no menu, or already at the setting) before the player asks; otherwise the
  rest of the probe, at most 2 s from detection, which the player's own wait before it asks
  (`replaceDelay`, 500 ms, then the player's page loading) partly covers. page-quality-control.js
  answers "no menu" after its 1.5 s wait for controls when a page shows none, so a page without a
  menu can wait up to that 1.5 s less what has passed. A hoster (the frame's origin) whose page
  answered "no menu" is remembered (`NoMenu`, in memory, 100 at most): its next file starts at
  once, its menu still asked meanwhile. A menu found then switches nothing (the player's own probe
  at metadata does, as before) and the hoster is waited for again from its next file on. So an
  episode list on one hoster pays the wait once. Not for a page where another video had a menu.
- **Measured in Firefox** (`ext-specs/page-quality-menu.e2e.mjs`, a gear, then a "Quality" row,
  then the list, and a 160x90 teaser beside the player): the first version still reloaded. Probes
  run one at a time; the teaser's waited its 1.5 s for controls first, then the player's own took
  2 s (after the gear, the whole 1.5 s for a list before its "Quality" row was tried). Its answer
  came 3.5 s after detection, past the cap. Now: a video shown smaller than 200x112 is not asked
  about (content.js; one not laid out yet still is), a settings panel's quality row is pressed as
  soon as it shows, the waits poll every 50 ms, and an Escape that closed the menu ends its wait.
  And the page's video (`GET_PLAYED_VIDEO`) moves to the switched file with its source: by its old
  address the player had taken the teaser for it. Three runs each: the player set up once (no
  second start), its first picture the 480p file 1.23 to 1.53 s after the page was asked for.
  Before (1.3.82.245): the 240p file at 1.0 s, then the switch, 480p at 3.75 s.
- **Never another control of the player (2026-12-11).** On vinovo.to (Video.js with a captions track and no
  quality menu) switching FastStream on opened Video.js's caption settings dialog in the page: the probe found no
  list, then pressed the hidden "captions settings" item of the captions menu (its text over 40 characters, so it
  went by its class `vjs-texttrack-settings`, a settings key), and Escape does not close that dialog. An opener is
  now never an item of a menu (in a `[role=menu]` or `[role=listbox]`, across shadow roots, or a `menuitem`/`option`
  itself outside a menubar; the control a label is in counts too: pressed unopened, an item acts on its own), and a
  control whose name or class or id (underscores as spaces: `caption_settings`) name another thing (captions, subs,
  cc, text track, audio, speed...) is skipped even when it also says "settings", unless it names quality. Not by
  data-*: it holds states too (`data-state="pause"` on a Settings button; CodeRabbit). The players' own settings and quality
  buttons (Video.js quality selector, Plyr, JW, DPlayer, ArtPlayer, xgplayer, Shaka, Clappr, MediaElement) still
  pass. `user-started-takeover.e2e.mjs` (Video.js 8 with a captions track: the dialog stays shut; a player of its
  own: only its Settings is opened).
- **Plays during a switch** (DeepSeek review, 2026-11-27): a play the page reports in the tab while
  a switch is still out waits for it (`pageMenuSwitching`, 10 s at most), any video of the tab: the
  file the page loads is unknown until the switch answers, so it cannot be told apart from another
  video's. The wait always ends: a listener that throws is caught, and the wait settles whatever
  the switch does.
- **Tests:** `PageQualityMenu.test.mjs` (labels, entries, the host rule), `FastStreamClient.test.mjs`
  (probe, automatic pick, a label that lies, another host, a pick in the menu),
  `backgroundPageQualityControl.test.mjs` (the relay's frames), `backgroundPageMenuQuality.test.mjs`
  (the choice before the player and at the mpv hand-off: the switched file and the entries sent,
  one probe and one switch, the caps, a late menu, another origin, a lying label, the player's mpv
  button not asked, no second mpv send), `contentPageQualityProbe.test.mjs` (the size in the
  answer), and `page-quality-menu.e2e.mjs`:
  the hoster's player rebuilt locally (cross-origin frame, controls that unmount, gear -> row ->
  list of entries each in a wrapper, no Escape, a new `<video>` per file, a lying "1080p", a teaser
  video playing beside it): the 480p file plays through its "1080p", and a pick of 360p in
  FastStream's menu switches the page and plays its file. Live on cineby (2026-11-27): the "1080p"
  (854x480) played within the first seconds; 360p picked by hand played in about 1 s.
- **Reviewed** by DeepSeek V4.1 Flash (2026-11-27), twice: 15 of the first review's 22 points and 13
  of the second's led to the fixes above; the first's 3 others found nothing wrong (the relay's frame checks, labels written as text, no work at injection). Not
  taken: a video that is a direct child of `<body>` has no player around it to search (its controls
  would be the whole page's); `javascript:` links stay clickable (the page runs its own script
  anyway); a list found in the page keeps no opener (none was needed to find it); the page walks
  while waiting run only during a probe or a switch, a few seconds; a hidden list is clicked as it
  is (the second review wanted it opened first: Plyr, Video.js, DPlayer and others keep theirs hidden
  in the page, and a script's click reaches it; the library suite passes so).

## The subtitles a page's own player offers

Until 2026-12-25 FastStream had a page's `<track>` elements and the subtitle files seen on the network. Many players
keep their list elsewhere and ask only for the file they show, so the menu had one language or none. The owner's
wish: know where the players keep them, for FastStream's menu and for mpv.

- **By shape, not by library** (`chrome/page-subtitles.js`, a content script before content.js): a subtitle list looks the
  same everywhere, so one rule finds it (`Files.meet`). An entry has an address that names a subtitle file, or that is
  spoken of as one (by the key it is under, its `kind`, the address itself), and beside it a name or a language. Bare
  "sub" is no such word: films are "eng sub", channels have "subs". The first version had a reader for each of eight
  libraries: the shape took the place of six, three of which keep a line to open them, and it finds a page's own
  player too, which no reader can know.
- **Where it looks, the nearest to the video first** (`page-objects.js`: `around`, `walk`, `look`): what hangs on the
  `<video>` and the elements around it (Video.js, Vidstack), React's components around it with their properties and
  hooks, the page's variables (xgplayer). The first list found ends the search. Data properties only, so no getter of
  the page's runs on the way (of a match the name and language are read by getter too: Video.js has them so); one look
  ends after 30 ms or 20,000 objects. On the film page above it took 3 to 10 ms and met 944 objects. React keeps a twin of every component from
  the render before, with the film before's list: which one counts is told from the root's `current` down.
- **Another video's list is the danger** (`Files.settle`): next episodes, the other films of a page. An entry of a list
  (or of an object that keeps things by id) that names a video which does not play, or one of several entries with
  subtitles of their own, does not count. What plays comes from the background (`playing`, the page's streams): the
  `<video>` often has only a `blob:`. Unclear means none.
- **What the shape cannot reach:** JW Player, Artplayer and OvenPlayer keep their players in a closure: their own call
  opens it (`opened`), the shape does the rest. DPlayer is on no element: its menu's `data-subtitle`. Playerjs has one
  string, `subtitle:"[English]url,..."`, read from the page's scripts (those up to 512 KB, 64 KB of a string, within the
  look's 30 ms: "[x]" repeated without an address took 0.5 s). Not read: Vue's components (only React's
  were seen on a real page), subtitles inside a stream (Shaka, hls.js, dash.js: "TTML and DFXP subtitles" below),
  `.ass` files. Plyr, MediaElement, OpenPlayerJS and Clappr keep `<track>` elements.
- **Long lists:** up to 8 files are read whole, as `<track>` elements always were. Of a longer list (an API's, which may
  count downloads) only the one the page shows and those in the user's subtitle language are read, 8 at most. The menu
  lists the others by name (`unread`), and one is read when it is first switched on, saved or resynced: by the page's
  frame with the page's rights (`READ_SUBTITLE`), and only an address that frame named itself. mpv gets the read ones.
- **Cues the page has read itself** (a home-made player, a `blob:`): the `<video>`'s text tracks are
  written out as WebVTT. hls.js and dash.js put a stream's own subtitles there too, only as far as the page has
  loaded: for a video through MSE, cues count only when they span 75% of its length, and never for a live one.
- **Bounds:** 64 files and 64 MB as for `<track>` elements, http(s) only, asked with the page's own rights (the content
  script's fetch), 16 tracks of cues of 2 MB. Labels are text.
- **When:** as the page's stream is found, and only while FastStream is on (a page it was off on had
  every `<track>` file fetched for each new stream), else at the moment it is switched on. **No opening waits for
  them** (before, a detected stream's did, for every track, up to 12 s): a player that asks while the page's answer
  is due gets none, then all at once and by the page's names (`LATE_SUBTITLES`). The page is asked again 3 s and 10 s
  after the player opened, for slower files and for a page that lists its subtitles late. An answer comes after 0.9 s
  at most (`withinMs`) with what is read by then; a slower file is read on and is in the next. mpv's hand-off waits as
  long as it did (1 s, and 250 ms at its end).
- **Whose they are, in a page that goes on to its next video without loading anew:** each answer is the page's whole
  list (named only: a file the background has, `known`), and what an earlier answer had besides goes (`listedCaptions`).
  A late look counts only while the page has the address and the video it had at the opening (`subtitlesOf`), so the
  next video's never come into a player that still shows this one; that video is the one the player took, which may be
  out of the page by then. A file only the network saw goes by the time of the tab's last address change
  (`subtitlesOfVideo`).
- **Tests:** `pageSubtitles.test.mjs` (each player's shape, other videos' lists, hostile pages), `contentScript.test.mjs`,
  `backgroundDetection.test.mjs` ("the captions of a page"), `backgroundMpvSubtitles.test.mjs` (the play message), and
  `player-subtitles.e2e.mjs`: the libraries' pinned releases, each set up as its docs say, a page's own player in React,
  and a list of 40. JW Player and Playerjs have no npm release: the first by its typings only, the second by its setup
  string.

## Player engines: reasons behind the code

- **`hls2mp4/transmuxer.mjs`** - hls.js reads `chunkMeta.iframe` unconditionally at the top of
  `demux`, `resetInitSegment` and `remux`. Outside hls.js's own pipeline nothing builds a
  `ChunkMetadata`, so one inert instance (with the level's duration) is passed to all three. In
  `demux` the flag after it is `isSampleAes`, then `flush`: without the flush, the PES data at the
  end of the last segment is never parsed, and a save loses the video's last frames and the
  audio's last packet.
- **`Transmuxer` typeSupported** - The output is an MP4 file, not something MSE has to take: MP3
  goes in as MP3 in MP4 (bare MPEG audio has no mdat for HLS2MP4 to place and no sample entry in
  MP4Generator), and AC-3 is declared supported, else hls.js drops the track; MP4Generator writes
  it as `ac-3` with its `dac3`. TSDemuxer logs through the logger it is given, and without one its
  first report (HEVC found, AC-3 skipped, a damaged packet) throws and fails the save.
- **`HLS2MP4.pushChunk`** - Each transmuxer (the level's, the audio rendition's) counts from its
  own stream's first timestamp (the initPTS hls.js picks after each reset). The chunks keep the
  stream's clock instead, which both renditions share, so the tracks start as far apart as they
  played.
- **`HLS2MP4.setup` edit lists** - An edit's media time is measured on the samples as they are
  written, one after the other: across an EXT-X-DISCONTINUITY the stream's timestamps start over
  (or jump past a fragment a partial save lacks), and an edit worked out from them shows only the
  first piece of a stream with ad breaks in players that follow edit lists (mpv, VLC, ffmpeg).
  The edit lasts as long as the track's media, its last presented end included: a stream cut in
  decode order (a recording stopped inside a group of pictures) shows a frame past the decode
  timeline's end.
- **`HLS2MP4.setup` video sample entry** - The `avc1`/`hvc1` entry with its parameter sets comes
  from hls.js's own MP4 writer, so hls.js's changes to it come with hls.js. It is made here and
  handed to MP4Generator as `codecBuffer`, not made inside MP4Generator: a DASH save would then
  load hls.js.
- **`HLSFragmentStore`** - A level's array holds its stored segments only, in order: the client walks it every
  second (freeing, the next download, the buffer bar). Media sequence numbers may start anywhere (millions, a
  timestamp) and jump while a stream plays; with a slot per number, every hole was walked each time (52 ms a walk
  at 2 million in Node), and a jump of a billion froze the tab. `fragment.sn` stays `sn - snBase`, so a gap still
  shows to the save; `storeIndex` finds a segment's place by its sequence number.
- **`SegmentAppender`** - A SourceBuffer refuses an append by throwing (QuotaExceededError when
  full, InvalidStateError when its MediaSource is gone). MP4Player releases a segment's samples
  from mp4box as soon as it is queued, so a refused segment is gone: the player loads again from
  the playhead (reading less ahead when the SourceBuffer was full), and the third refusal in a row
  is its error. Refusals of segments appended before the last reload, or of SourceBuffers no
  longer in use, are that reload's business.
- **Another sound track of an HLS stream (2026-12-25).** `hls.audioTrack` empties the audio buffer first: the picture stood
  still without sound until the new track's segment was in. Once the video plays the player sets `hls.nextAudioTrack` (hls.js
  1.7.0), which lets the last track sound until then. Measured, every answer 800 ms late: a pause of 0.7 s, none now; the new
  track is heard after 2.8 s instead of 1.8. A seek right after the switch takes as long as before. Sound inside the video's
  own segments switches as before.
- **Box types mp4box calls invalid (2026-12-25).** Outside QuickTime files it takes a type with a byte that is not
  printable ASCII for damage and drops the whole `moov`: an MP4 from a phone, which names the place it was filmed in
  `udta/©xyz`, went to Firefox's own player (DirectVideoPlayer), without FastStream's downloads. `allowInvalidBoxTypes`
  (mp4box 2.5.0) reads on with a warning. `mp4-files.e2e.mjs`.
- **`HLSDecrypter`** - `decrypter-worker.js` answers a failure (a wrong key, an IV that is not 16
  bytes, a download cut short) with 0 bytes and an error. No data is a failure, never a result:
  stored, it would be the segment, complete and empty. A worker that fails to load or throws
  answers nothing: what waits fails, and the next decrypt starts a new worker.
- **`SourceBufferWrapper`** - An operation that throws starts no update, so no `updateend` follows
  it: the wrapper must not stay marked updating, nor keep the operation at the head of the queue.
  `remove()` resolves once the removal has started, not once the range is gone: `buffered` holds
  it until the removal's `updateend`. `removalPending` exists for that: a seek decides from
  `buffered` whether to load anew, and a seek to 0 just after a jump to the end found the start
  still buffered (the removal of everything waited behind the end's appends), did not reload, and
  the removal then took the start away with nothing loading it again.
- **`SampleIndex.RangeTimes`** - Each range's earliest time is kept and worked out again only for
  the ranges new samples fall in (working out every range from every sample at each moof took
  10 ms a call on a 2-hour file, once per megabyte read). It is kept only while the sample list
  stays sorted by offset, which `minTimeIn`'s binary search needs; a list that gets an earlier
  part after a later one (a seek back) is worked out whole each time.
- **`StallWatchdog`** - Firefox sometimes stops a video that says it is playing after a seek back
  into what is buffered: not paused, not seeking, readyState 2 with minutes buffered, its time and
  frame count still. `play()` restarts it at the time its clock has run on to, a minute later; a
  seek starts it where it was sought to, so a stuck video is sought a little forward, as hls.js
  does.
- **`LevelManager.rememberVideoChoice`** - A version picked by hand stores its codec family only
  when the click chose between codecs (`isCodecChoice`). A quality with one version, or versions
  that differ only in bitrate, says nothing about codecs: the family stored from such a click
  outranked hardware decoding at every height on that site.
- **`HLSPlayer`'s hls.js config** - `_abandonRulesCheck` (hls.js dropping quality mid-fragment)
  fights pre-buffering far ahead; it is an instance property set in the base constructor, so it
  is reassigned after `super()`. `onFragLoading` is hls.js's without the 100 ms timer that ran
  that check while each fragment loaded (`FastStreamAbrController`, 2026-12-06): it still woke the
  player for nothing. dash.js checks for DASH events (inband `emsg`, an MPD's `EventStream`) every
  second instead of every 100 ms (`eventControllerRefreshDelay`): FastStream listens to none of
  them, and dash.js's own (an MPD reload, a callback) can wait a second; its window to start an
  event grows with the interval, so none is missed. `tools/bench-ab.mjs`, 7 rounds, 6 Mbit/s,
  100 ms: wake-ups while playing HLS 56.5 -> 49.1/s, DASH 69.3 -> 51.5/s (7 of 7, p < 0.001);
  first frames, DOM changes and frame gaps the same. hls.js's text tracks and metadata cues are off: FastStream shows
  none of them, and hls.js otherwise decodes CEA-608 captions and makes ID3, emsg and DATERANGE
  cues for every fragment. Interstitials are off: hls.js plays each in a player of its own made
  from this config, which FastStream does not drive (measured: a replacing break skipped the
  stream's start and ended inside the break). `preserveManualLevelOnError`: hls.js's error
  controller otherwise resets a pinned level to auto on a load failure, and its bandwidth ABR
  settles lower while LevelManager believes the user's quality is in effect.
- **`HLSPlayer.saveVideo`** - A level is fMP4 exactly when its playlist names an init segment, and
  those go to the merger (through DASH2MP4, for its remux fallback); HLS2MP4 demuxes transport
  streams only. A level that carries its own audio goes there too: the audio side is handed over
  only when it is a rendition of its own.
- **`HLSPlayer.saveVideo`, `DashPlayer.saveVideo` (keepPinned)** - A fragment is let go of once
  read, except for the remuxer: it reads the store's own Blobs as it writes, after reading them
  all, and a fragment freed before that reads nothing. Those stay pinned until the save ends.
- **`HLSLoader`** - hls.js's `timeout` is the longest a whole load may take (120 s for a segment),
  FetchLoader's how long nothing may come; it is capped at `STALL_TIMEOUT_MS` (below), else a dead
  connection held playback for two minutes. A stored segment answers a request only for its own
  place (`isSamePlace`): a live stream that starts its numbering again gives a new segment a
  stored one's number, and only when both its address without the query (a rotating token) and
  its place (start, duration) differ is it another. hls.js's playlist loader passes no `onAbort`,
  so a failed playlist is reported as an error, which hls.js retries.
- **A body that stops is tried again after 10 s; an answer may take 30 s to start**
  (`STALL_TIMEOUT_MS`, `FIRST_BYTE_TIMEOUT_MS`, 2026-12-06). A connection that goes silent
  part-way (a server or proxy that stops sending without closing) held playback for the whole
  stall timeout, 30 s. Measured with `tools/bench-ab.mjs --hang 40` (40 % of the media answers
  silent part-way, the same for both builds), 5 rounds, 6 Mbit/s, 100 ms, `--stall-ms 20000`:
  MP4 stalled 10235 -> 2597 ms and played 9.8 -> 17.3 s of its 20 s; HLS 2972 -> 63 ms, 17.1 ->
  20 s; HLS's seeks far into the video 32210 -> 12211 ms (all p 0.008, 5 of 5 rounds); first
  frames and the clean seeks the same. 10 s for the first byte too (the first form) never played
  from a server that takes 10 s to begin (`--ttfb 10000`: every attempt timed out; main 11.0 s), so
  the wait for an answer's first body byte stays 30 s (`firstByteTimeout`; with it 11.2 s, 2
  rounds). A 6 s first byte (`--ttfb 6000`, 4 rounds, the 10 s form) timed nothing out: every row
  the same. DASH segments keep their 10 s for both (`DashLoader`, as before).
- **A first try waits less for its first byte where the host answers soon (`FirstByteWait`, 2026-12-25).** A connection that
  never answered cost playback the 30 s above. After three files of a host (a playlist may come at once where its files take
  long) a load's first try gets 8 times the slowest of the last 8, 5 to 30 s, also one that went out before those answers; every
  later try has the 30 s, so a server that turned slow still plays. Not a load without a second try, nor one through the page (its
  worker may load a large piece before it answers). Simulated, 1 answer in 15 silent, stalled in all: 39.7 -> 2.1 s (3 Mbit/s a
  connection), 32.0 -> 4.8 s (6 Mbit/s shared); a server with 3 s to its first byte the same.
- **A server that gives no answer is asked again every 4 s at least (`NO_ANSWER_WAIT_MS`, 2026-12-25).** A load waits 1, 2, 4,
  8, 16 and 32 s between its tries: a server back after 18 s was asked at 31 s. A wait of over 4 s now has tries within it. They
  count as the one retry, so a load gives up when it did (63 s), and one with few retries is as before. Any answer (5xx, 429) has
  its wait, and after a Retry-After every later one of that load is held whole. The same for a network error of the page's
  (`PageFetch.proved`): the old moments are all kept, others added.
  Simulated, 6 Mbit/s and a 5 Mbit/s video, stalled in all: away 9 s 14.6 -> 10.6 s, 18 s 30.6 -> 18.6 s, 40 s 62.7 -> 42.7 s.
  Playback joining a download that waits sends it no sooner: tried, and it gained nothing beside this.
- **`DashLoader`** - The loader dash.js extends has `resetInitialSettings`: HTTPLoader calls it
  when a decode error resets the MediaSource, and without it the reset threw and the stream never
  recovered. A segment it downloads itself gets the download manager's retries (dash.js retries
  nothing); a manifest fails at the first error, so a source that is down shows so at once.

## MP4Player and its MediaSource

`MP4Player` (accelerated MP4) feeds mp4box-extracted samples into a
MediaSource through one `SourceBufferWrapper` queue per SourceBuffer; `mainLoop()` runs
`runLoad()` every **1 ms**. Three things that were wrong, and what now holds:

- **`endOfStream()` is called** (`checkEndOfStream`) once every fragmented track's
  `nextSample` has reached its sample count and both queues are idle. Without it Firefox
  waited for data after the last frame: playback at the end sat buffering and never fired
  `ended` (`FastStreamClient`'s WAITING handler papers over it for autoplay-next only:
  waiting in the last second counts as the end), and a seek to exactly the duration never completed. An append or a
  removal after it reopens the MediaSource by itself (MSE spec), so seeking back just works.
- **A seek past one track's end completes** (2026-11-13). mp4box's seek skips a track the time
  is past the end of (`ISOFile.seek`: `if (time > this.getTrackDuration(trak)) continue`). In a
  file whose sound ends a little before its picture (or the other way round), a seek into that
  last stretch (the End key, the end of the seek bar) left the shorter track at its old place,
  whose bytes the reset had thrown away and nothing loaded again: it never finished,
  `checkEndOfStream` never ended the stream, and the video stood seeking for good, the main loop
  running every millisecond. `MP4Player.seekMp4box` (from `resetHLS` and `startSegmentation`)
  puts such a track at its own last keyframe (mp4box's `seekTrack`), whose range `runLoad` reads
  anyway; it is appended, the track finishes, the stream ends. Tracks the time is inside stay
  where mp4box put them. `mp4TrackEnd.test.mjs`, `mp4-seek.e2e.mjs`.
- **The back buffer is trimmed only when it is worth it** (`removeBackBuffer`): while the
  SourceBuffer is idle and holds more than 1 s beyond the 10 s kept. It used to call
  `remove(0, time - 11)` on both SourceBuffers on every loop - measured ~2,300 removals in
  5 s of playback, almost all of nothing - which kept the queues busy, starved appends on
  a slow CPU (tens of thousands queued) and reopened the MediaSource after `endOfStream()`.
  What stays behind the playhead is unchanged (MSE drops video up to the next keyframe).
- **`SourceBuffer.abort()` and `mediaSource.duration =` throw unless the MediaSource is
  `open`.** `destroy()` and `updateDuration()` check it; a throw in `destroy()` left the
  player half destroyed without `DESTROYED`, which the background audio analyzer then
  retried every animation frame.
- **A destroyed player's SourceBuffer queues stop at once** (2026-11-13). `destroy()` let go of
  a held duration first (`DurationSync.clear`), which started the next queued append on the
  dying player; the abort's `updateend` then ran every queued operation (peaks of 2,000-3,000
  one-frame appends are measured) against a SourceBuffer the MediaSource had let go of, and
  each threw and logged an `InvalidStateError`. `SourceBufferWrapper.dispose()` drops the queue,
  starts nothing more and takes its `updateend` listener off; `destroy()` calls it on both
  wrappers before anything else. The dropped operations' promises stay unsettled on purpose:
  nothing awaits them, and a rejection would have their handlers report errors about a player
  that is gone. Only `MP4Player` uses `SourceBufferWrapper` (hls.js and dash.js have their own
  buffer code). `SourceBufferWrapper.test.mjs`.

`video.buffered` shows only what the queue has applied, not what is queued: a test that
waits for a range to be buffered after a reset can see stale appends that a queued removal
is about to delete; wait for idle queues (`toDo` empty, not `updating`) as well.
`tests/e2e/specs/mp4-seek.e2e.mjs` covers the above.

- **Each video frame goes to the SourceBuffer as soon as its bytes are in (2026-11-06).**
  mp4box's segment option `rapAlignement` (on by default) lets a segment boundary fire only on
  a keyframe, and `createFragment(start, end)` includes `end`: with `nbSamples: 1` the first
  frame went alone, and every frame from there to the next keyframe went in one segment, once
  the last of them was downloaded. The video showed its first frame and stood there for the
  whole keyframe interval - and the same after every seek and every stall. It is off for the
  video track now. Where a run of segments starts is unchanged: a seek's `mp4box.seek(time,
  true)` starts at a keyframe, and segments started after a keyframe (not on one) before too,
  so Firefox already took segments that start on an ordinary frame (glm's review agreed); new
  is only that they are one frame each. Measured in the e2e Firefox, long-av.mp4
  (keyframes 8.3 s apart), a local server with 150 ms to the first byte, builds served by turns
  (4 rounds, medians): playback started 1.9 s sooner on a shared 12 Mbit/s line (3880 -> 2015
  ms) and 3.3 s sooner at 4 Mbit/s per connection (7359 -> 4047 ms), a resume at 6 s 1.7 s
  sooner (3827 -> 2176 ms, separate runs); a seek to 80 s / 85 s about 1 s sooner on the
  shared line (4469 -> 3405, 4580 -> 3530 ms), the same per connection; first frames and the
  requests at the start unchanged.
  `tests/e2e/specs/mp4-first-frames.e2e.mjs`: the server holds back every range after the
  first, and the video must play from the first one.
  - **Not done: joining queued appends into one `appendBuffer` call.** With one append per frame
    a range queues hundreds; joined (up to 2 MiB) they were measured slower, not faster -
    Firefox uses none of a joined append's frames before it has parsed all of it: playback
    70-100 ms later, a seek per connection 90 ms later, by turns with the same builds.
- **A range goes to mp4box as it downloads (2026-11-07).** It went only once all of its 1 MB was
  in: the first frame waited for the whole first range though it needs only the moov and its own
  bytes, and a seek for the whole range holding its keyframe. FetchLoader now tells each piece of
  a range's own answer as it comes (a 206 with its Content-Range; not a whole file cut to the
  range, not text), StandardDownloader and DownloadEntry pass it on (the entry keeps the pieces
  so far for a watcher that joins on the way, and gives them to it in order a microtask later;
  none for an answer processed before it is stored, an encrypted segment), and
  `MP4Player.feedPiece` gives mp4box each piece at its place in the file, for its own request
  only: from the range's start, without a hole, never a byte twice (a retried download starts
  over), only an answer whose Content-Range starts where the range does; before the moov only
  the file's first range, an MP4's, whose answer gives the file's length (set first: mp4box
  needs it before it parses the moov). When the range is in, its handler appends what was not
  fed and runs its checks as before; a seek's reset forgets what was fed. Same measurement as
  the entry above (4 rounds by turns): first frame 1889 -> 1065 ms on the shared line, 3921 ->
  1567 ms at 4 Mbit/s per connection; playing 2029 -> 1205 and 4053 -> 1708 ms; a seek to 80 s
  3431 -> 2642 and 3435 -> 2726 ms; a seek to 85 s the same (3538/3527 -> 3487/3542, within the
  runs' spread); buffered at 8 s 29.9 -> 36.3 and 31.9 -> 38.9 s. glm's reviews found no
  double-fed byte; its three points (a snapshot of the metadata state used only when bytes were
  fed, the Content-Range start check, a piece counted only once mp4box took it) are in.
  `tests/unit/mp4Progressive.test.mjs`, and the piece relay in the FetchLoader and DownloadEntry
  tests.
- **A seek's range starts at its keyframe** (`MP4Player.seekTail`, FetchLoader `tailFrom`,
  2026-12-06). After a seek the range holding the keyframe came from its start: on the bench's long
  MP4 the keyframe lay 110-906 kB into its 1 MB range (500 kB on average), all of it before the
  first frame. Now the seek's first range (the player's and the seek preview's, in a file read by
  its sample table) is asked for from the keyframe's byte to its end, then its head, in one load:
  FetchLoader answers both as one 206 for the whole range, so the store, a save, the RAM budget and
  a hand-off see one whole range as before. Once the tail is with mp4box the next range is asked
  for and the head finishes beside it (a place past the range's end needs the next range, not the
  head); the head goes to mp4box when the range is in. Ranges ahead stay 1 MB. A server that will
  not answer the tail (a 200, another range), or a head of another file (size, ETag, Last-Modified),
  gets the range asked for whole. A tail from another player's request is taken too, once the moov
  is known: the click joins the range the preview asked for as the pointer rested (first form, the
  preview asking whole ranges: the far click gained nothing). Keyframes under 64 KiB into the range:
  whole, as before. `tools/bench-ab.mjs`, 5 rounds: at 3 Mbit/s an answer, 150 ms
  (`--conn 3 --ttfb 150`), the seek to 80 s 2650 -> 1309 ms and the far click 4268 -> 1658 ms; on
  a shared 3 Mbit/s line dropping to a quarter every other 5 s (`--rate 3 --ttfb 150 --jitter
  5000`), the seek to 80 s 7810 -> 2354 ms, the seek preview at 120 s 14333 -> 1949 ms, the far
  click 7481 -> 5117 ms (all 5 of 5, p 0.008). First frames, stalls, seconds played and megabytes
  fetched the same on both lines; the stall scenario's three seeks the same (3544 -> 3569 ms,
  "same").
- **The seek preview of a fragmented MP4 without a `mehd` box shows the place pointed at
  (2026-11-13).** For such a file (ffmpeg's `frag_keyframe+empty_moov`, live recorders) it
  showed the frame at about 9 s for every place past 9 s. Its duration is known only as far as
  its moofs have been parsed ("mp4box 2.x's `info.fragment_duration`", below), and the preview
  reads only up to its first frame (`runLoad` stops at readyState 2): its MediaSource duration
  stayed at about 9 s while the main player knew 160 s, the element landed a seek to 120 s on
  9 s, which was buffered, and nothing loaded. A preview's place past the duration it knows is
  now held (`previewSeek`, which `currentTime` returns) while the preview reads on past its
  first frame, and `runLoad` seeks there once the duration reaches it or the last range is in.
  What it reads on the way is not appended (the seek's reset would remove it), only its
  duration kept, and the ranges behind the held place are let go of as it reads on, as those
  behind the playhead are while a video plays: held, a far hover into a long file kept most of
  it in RAM, which the memory budget cannot let go of, and stopped the main player's downloads
  ahead. The request loop starts at the range of the last keyframe known before the place, so
  none is asked for again. A held place is no seek of the element's for the preview
  (`PreviewSeeks`, under "Interface"): the old frame is hidden meanwhile unless the pointer is
  near it. `mp4PreviewPastDuration.test.mjs`, `FastStreamClient.test.mjs`,
  `mp4-seek-preview.e2e.mjs`.
- **A player for sound only plays no picture (2026-11-13).** With a video delay set on an MP4,
  the two extra audio players (and the audio analyzer's player) each buffered and appended the
  video too, frame by frame: the MediaSource memory (about 30 s ahead and 10 s behind of video
  in each) and the per-frame work three times over. `MP4Player` looked at `isAudioOnly` only to
  make an `<audio>`. `playedVideoTrack()` gives no video track to a player for sound only of a
  file with sound; `makeSourceBuffers`, `startSegmentation` and the keyframe index
  (`currentFragment`) use it, as the seek preview leaves out the sound. The ranges' times still
  come from the video track, as the main player's do (the fragment store is shared). A file
  without sound keeps its picture in such a player, as before. `mp4AudioOnly.test.mjs`,
  `video-delay.e2e.mjs`.

## MP4 from servers that do not answer ranges

`MP4Player` loads a file in 1 MB ranges and takes its length from `Content-Range`
(`RangeAnswers.mjs` reads the first answer). Two kinds of server broke that:

- **A server that ignores `Range`** answers 200 with the whole file. `FetchLoader` cuts the range
  out and stops reading, so every range downloaded the file from byte 0 again up to its end:
  18 whole-file requests for a 17 MB file, about 2 TB for a 2 GB one. Unless the whole file came
  in that first answer (its `Content-Length`, or fewer bytes than asked), the source goes to
  Firefox's own player (`PlayerModes.DIRECT`, `FastStreamClient.playDirectly`) at the time it was
  at, once per source; 3 requests in all. The page's headers go on the element's requests
  through the background's rule for the URL (`DirectVideoPlayer.setHeaderRule`), minus `Range`
  and the connection's own (`elementHeaderCommands`). Lost there: FastStream's buffering ahead,
  the RAM budget, saving the parts already downloaded. A 200 exactly as long as the range is
  read on, as below: it may be the whole file or only the range.
- **A 206 without `Content-Range`** (a broken server or proxy) tells no length. A regular MP4's
  comes from its sample table; a fragmented file's only from the fragments parsed so far, so it
  ended after the first range (~9 s of 160). It is now read on, range by range, until a range
  comes back short; a file whose length is a multiple of 1 MB ends at the range after it, which
  comes back empty or 416 (`MP4Player.endsAt` drops the ranges made past it and ends the
  stream). An answer longer than the range is cut to it: since 2026-11-13 (a review) by
  `FetchLoader`, which reads such a 206 from the range's start up to the range's length and
  cancels the rest. A server that answered each range with the rest of the file had the whole
  rest read for every 1 MB range, held in RAM as one buffer and stored in the RAM budget before
  `MP4Player` cut the range out; that cut stays, as a safety net (`FetchLoader.test.mjs`).
  Firefox's own player refuses a 206 without `Content-Range`, so it is no way out there. Saving
  before the end is known counts as incomplete.
- **A length past 256 GiB goes to Firefox's own player** (2026-11-13, a review). `MP4Player`
  makes all of a file's 1 MB ranges at once as soon as it knows the length, and took any length
  it was told: a first answer with `Content-Range: bytes 0-999999/9007199254740991` made nine
  billion fragments and hung the player's page - and every add-on with it, as Firefox runs all
  add-ons' pages in one process. `RangeAnswers.MAX_FILE_LENGTH` is 2^38 bytes (256 GiB, 274,878
  ranges, about 40 MB and 30 ms of fragments, measured in Node). A `Content-Range` past it hands
  the source to Firefox's own player (`lengthFromAnswer`'s `tooLong`, with a message of its own),
  and so does a box before the moov that ends past it (read on without a length, mp4box reads
  next where that box says it ends); a sample table past it gives no length, and the file is
  read on range by range, as without one. `mp4FileLength.test.mjs`, `RangeAnswers.test.mjs`.

`mp4-without-ranges.e2e.mjs`: each kind of server, a small and a big file, a fragmented file
played a minute in, and one padded to whole ranges that must fire `ended` with no request past
the one after its end (without `endsAt`: 11 ranges past the end and no end, or 6 retries of the
416 and the load error).

## An MP4 paused, at its end, and played again

Found with the A/B benchmark below (its `--where` lists which place in the player's code asked
for each timer callback), on main and the branch alike:

- **The main loop woke the page while there was nothing to do.** `MP4Player.mainLoop` ran every
  50 ms while paused - in each MP4 player, and the seek preview is a second one that is always
  paused - and every 1 ms (4 in Firefox) once the video had ended: an ended video's `readyState`
  stays below 3 with nothing ahead, which counted as urgent. 41 timer callbacks a second paused,
  250 a second ended, for as long as the tab stayed open. Paused or ended it now runs every
  250 ms (`PAUSED_LOOP_MS`); a seek (the setter, and the element's `seeking`) and a `play` run
  its next round at once (`wakeLoop`), so nothing that matters waits: downloads go on by
  themselves (`onSuccess` runs `runLoad`), the stall watchdog does nothing while paused, the end
  of the stream, a duration to set or a range to retry can wait a quarter second. A round that
  seeks by itself (the start's seek to the buffered start) does not wake the loop a second time:
  `loopTimeout` is null while a round runs. Measured: 9.3 callbacks a second paused and ended
  (the two players at 4 a second and the client's one-second loop); a seek while paused landed
  62-109 ms after it was asked for.
- **Played again after its end, an MP4 never started.** `play()` on an ended element seeks it to
  0 by itself, past `MP4Player`'s `currentTime` setter - the only place that called `resetHLS`,
  which takes mp4box to the new place. mp4box went on from the end, the start had left the
  buffer (10 s of back buffer), and the video stood seeking at 0 for good: the play button after
  the end of any MP4 longer than about 40 s. Firefox's picture-in-picture seek controls seek the
  element the same way. `onElementSeeking` now checks a seek the element made itself as the
  setter checks its own (`reloadUnlessBuffered`); one made through the setter is recognised by
  where it took the element (`ownSeek`) and not checked twice. The mark is cleared only by a
  `seeked` after which the element no longer seeks (a later fix the same day): cleared on any
  `seeked`, two quick seeks, the first into what was buffered, reset the player twice - the
  first seek's `seeked`, queued before the second began, cleared the second's mark, whose
  `seeking` was then taken for one the element made itself, and the range the second had just
  asked for was aborted and asked for again (`mp4OwnSeek.test.mjs`). The stall
  watchdog's nudge is such a seek too: it lands in what is buffered, so nothing is reloaded.
  `ownSeek` is set only when the element started a seek (`video.seeking` right after the
  assignment): the client sets the start right after `setSource`, at readyState 0, where no seek
  runs and no `seeked` ever came - a video played to its end without a seek was then still stuck
  at the replay (an independent review found it; the first version of the test sought first).
- **An audio-only MP4's seek preview woke the page every 4 ms.** The preview plays no audio, so
  for a file without a picture it made no SourceBuffer, its element never left HAVE_NOTHING, and
  its loop waited for a first frame (`needsInit`) at 1 ms for the tab's life: 236 callbacks a
  second. Such a preview now stops once the metadata is in (`nothingToPreview`), and loads
  nothing: 6.7 a second.

`tests/e2e/specs/mp4-loop-pace.e2e.mjs`: wake-ups paused and ended under 20 a second (failed on
the old build at 41), a seek while paused lands, play after the end starts the video over
(failed on main and the old build: seeking at 0, readyState 1), also after a play-through
without a seek, and an audio-only MP4 under 20 a second (236 before).

## An MP4's audio tracks

- **Before:** MP4Player played audio track 0, always, and offered it as the only audio level. A
  film whose first track is Dolby AC-3/E-AC-3 (Firefox decodes neither) failed with "Failed to
  create SourceBuffers: Codec not supported" though an AAC track sat next to it, and a second
  language could not be chosen. HLS and DASH had their languages already.
- **Now** (`players/mp4/AudioTracks.mjs`): every track `MediaSource.isTypeSupported` takes is a
  level (`1:<index>`, 'und' as no language, the hdlr name as its label unless a muxer's default).
  The start track: the one LevelManager remembers for this video, else the preferred language's,
  else the one the file enables (tkhd flag 1), else the first; only playable ones. The language
  and audio menus then work as for HLS. A track Firefox cannot play is left out, not greyed.
- **No track Firefox plays** (2026-12-03: a film with only E-AC-3; Firefox 161 on Windows decodes neither
  AC-3 nor E-AC-3, `MediaSource.isTypeSupported` says no, and DTS the same): `firstAudioTrack` is null, so
  the picture plays without sound, and `DefaultPlayerEvents.AUDIO_UNPLAYABLE` puts a 30 s warning on the
  status line (`ui/UnplayableAudio.mjs`) that names the codec and mpv, which plays it: in MPV mode a click
  opens the video in mpv, otherwise it points to the setting; Android has no mpv. Before, the audio
  SourceBuffer of that codec threw "Codec not supported" and the error handed the file to Firefox's own
  player. A file of such sound and no picture fails: nothing in it plays. Test: `mp4UnplayableAudio.test.mjs`.
  Since 2026-12-04 Dolby plays converted instead ("Dolby sound converted, in the MP4 player" below); this stays
  for DTS, a fragmented file, one of unknown length, and a page whose conversion failed. The other players:
  "Sound Firefox cannot decode, in every player" below.
- **The switch** (`switchAudioTrack`): the same audio SourceBuffer goes on - `resetHLS(true)`
  empties both SourceBuffers and mp4box, a queued `changeType()` follows when the codec differs
  (SourceBufferWrapper: it fires no updateend, so the next operation runs at once), then
  `startSegmentation({audioOnly: true})` appends only the new audio init segment and mp4box seeks
  to the keyframe before the playhead. Both tracks load again from there, from the RAM/disk
  cache, as after a seek. No second SourceBuffer: Firefox may refuse one once media is in.
- **Labels:** AudioLevel has a `label` (HLS: the rendition's NAME), shown first in the audio menu,
  so two tracks in one language (film and commentary) read differently.
- **Tests:** `AudioTracks.test.mjs`, `SourceBufferWrapper.test.mjs` (changeType in the queue);
  `mp4-files.e2e.mjs` plays an AC-3-first file from its AAC track and switches a two-language
  file mid-play, then seeks - both failed on main (the AC-3 file did not play through
  MP4Player; one audio level).
- **Not covered:** Firefox's own player (DIRECT: WebM, MKV, servers without ranges) plays the
  file's default track. `HTMLMediaElement.audioTracks` is behind the `media.track.enabled`
  preference in Firefox (MDN's compatibility data, 2026-11-11), which an extension cannot set.

## Sound Firefox cannot decode, in every player

Firefox 161 decodes no Dolby (AC-3, E-AC-3, AC-4, TrueHD) and no DTS; `MediaSource.isTypeSupported`
refuses them (`players/AudioCodecSupport.mjs` asks it, so a Firefox that one day decodes one is left
alone). The owner's decision (2026-12-03): the picture plays without the sound and the status line names
the codec and mpv (`DefaultPlayerEvents.AUDIO_UNPLAYABLE`, `ui/UnplayableAudio.mjs`); where nothing can
play without it, the load error does (`UnplayableAudioError`; the client skips the rebuild and Firefox's
own player for it, neither decodes it). In MPV mode a click opens the video in mpv. Measured in headless
Firefox 161 with ffmpeg-made streams (`tests/e2e/specs/unplayable-audio.e2e.mjs`):

| Stream | Before | Now |
|---|---|---|
| MP4 (MP4Player) | "Codec not supported" | Dolby: plays converted (next section); DTS: picture + notice (section above) |
| HLS master, every variant's CODECS with such sound only | `manifestIncompatibleCodecsError` | the loader rewrites the master before hls.js reads it (`masterWithoutUnplayableAudio`: the codec out of CODECS, AUDIO= and the `EXT-X-MEDIA` sound lines and sound-only variants dropped): picture + notice |
| HLS TS segments (ATSC 0x81/0x87, DVB 0x06 + descriptor) | picture, silent, no word: hls.js leaves such sound out and only logs it | the loader reads the first main segment's program map (`tsAudioCodecs`): picture + notice; sound alone fails |
| HLS fMP4, picture and sound muxed | `bufferAddCodecError` | load error naming the codec: one SourceBuffer holds both |
| DASH | picture, silent, no word: dash.js's capabilities filter drops the adaptation set | the codecs are read at `manifestLoaded`, before the filter (`manifestAudioCodecs`): picture + notice; sound alone fails |
| MKV in Firefox's own player | picture, silent, no word (`mozHasAudio` false) | at `loadedmetadata` with `mozHasAudio` false, a file not named as another kind is read from its start (up to 256 KiB, stopped at once without the EBML signature) and the Segment's elements are walked to the track list's CodecIDs (`matroskaAudioCodecs`; the SeekHead holds the track list's ID bytes too): notice |

- **Read before hls.js has it:** hls.js hands a segment to its transmuxer worker (transferred,
  detached) before `FRAG_LOADED`, so `HLSLoader` passes each one to `HLSPlayer.checkSegmentAudio` before
  `onSuccess`. Segments FastStream decrypts (AES-128) are plain by then.
- **Not the sound's fault:** a codec error is put on the sound only when the rest of the MIME type plays
  (`unplayableCodecsOfMimeType`), an HLS master only when no variant has a picture, a DASH NOSTREAMS only
  for a manifest without a picture, a sound-only TS segment only when no hls.js level has a picture (and
  hls.js is stopped first): HEVC on a Firefox without its decoder stays the library's error. A separate
  sound track hls.js gives up on (its error marked fatal) is the sound's.
- **An MKV Firefox cannot open** is not put on its sound either: in a test from another origin
  (2026-12-03) Firefox refused MKVs with AAC and with no sound alike ("media error 4").
- **Not covered:** HLS with several audio groups where one is playable (hls.js picks that one, nothing to
  say); a master playlist that breaks the rule that STREAM-INF CODECS lists the sound group's codecs.

## Dolby sound converted, in the MP4 player

- **Why:** Firefox 161 decodes no Dolby Digital (measured 2026-12-04 on Windows: `isTypeSupported` and
  `canPlayType` refuse `ac-3`/`ec-3`, its own player plays the picture with `mozHasAudio` false, the
  `media.wmf.media-engine.enabled` settings 1-3 change nothing). A film whose only sound is Dolby played silent.
  The owner asked for it (2026-12-04): worth it for MP4 films.
- **How** (`players/DolbySound.mjs`, `SoundConverter`): Mediabunny reads the file through MP4Player's stored
  ranges (`soundFile`: `StoredFileReader` over `SaveFragmentFetcher` at priority 999, just below playback's 1000;
  the ranges the picture needs anyway, so nothing is downloaded twice), `@mediabunny/ac3` decodes the track
  (FFmpeg's decoder in WebAssembly, in a worker), Mediabunny mixes it to stereo at 48 kHz and has Firefox's
  WebCodecs encode Opus at 160 kbit/s, and writes fragmented MP4 (0.5 s fragments) whose `moov` and `moof`+`mdat`
  go into the video's own audio SourceBuffer, made for `audio/mp4; codecs="opus"`. One media element: the sound
  keeps step with the picture by itself, unlike an added sound (SyncedAudioPlayer's two players and resyncs).
- **Times:** each run (the start, a seek outside what is buffered: `resetHLS`, a track switch) converts from the
  sample at the playhead; its output starts at 0 and the SourceBuffer's `timestampOffset`, queued between the
  appends (`SourceBufferWrapper.setTimestampOffset`), puts it at that sample's time. A run started stops the one
  before (its callbacks append nothing more). It stays `maxBufferLength` ahead of the playhead, as the picture
  does, and waits there (polled every 0.5 s, woken by a seek). The end of the stream waits for the run to reach
  the track's end (`checkEndOfStream`).
- **Which track:** a Dolby track is a level like any other (`getAudioLevels`), named by its codec in the sound
  menu ("Dolby Digital Plus (E-AC-3)"). `firstAudioTrack` keeps the usual choice, but takes a track Firefox plays
  itself over a converted one of the same language (an AAC beside AC-3 plays as AAC). Mediabunny finds it by its
  place among the file's sound tracks (`soundNumber`): its `id` is not the file's (since 1.66.0), so a file whose
  ids are not 1, 2, 3 in order played silent, or the wrong track. `dolby-sound.e2e.mjs` has such a file.
- **Failure:** a read of the file that fails (the network) is tried again after 2, 4 and 8 s, as the picture's
  ranges are. A run that fails otherwise, or whose reads keep failing, turns the conversion off for the page
  (`soundConversionFailed`) and emits the player's error; `takeCodecReload()` is true once, so the client builds
  the player again at its time (`reloadWithoutFailedCodec`), which plays the picture without the sound and says
  why, as before.
- **Not converted:** a fragmented MP4 (Mediabunny would read it from its start to find a time), a file of unknown
  length, a preview, HLS, DASH, MKV (Firefox's own player), a sound added from a file (still refused with the
  reason), DTS and TrueHD (`@mediabunny/dts` and `@mediabunny/truehd` exist and would fit the same way).
- **The extension's policy:** `'wasm-unsafe-eval'` in `content_security_policy.extension_pages` (WebAssembly is
  refused without it in MV3), and the worker from its file (`Symbol.for('@mediabunny/ac3:workerUrl')`): the
  policy loads no `blob:` worker. The build grew from 2.71 to 3.28 MB (zip).
- **Measured** (headless Firefox 161, the owner's PC): a tone at 10.000 s comes out of a run from 9 s at the same
  sample (0 ms apart); the conversion runs 55 times faster than it plays (about 2% of a core while it plays);
  the converted AC-3 is as loud as the file's AAC of the same sound (peak 0.127 both); E-AC-3 5.1 plays mixed to
  stereo (peak 0.090). A seek until playback goes on (8 seeks, 3 rounds): 235 ms median converted, 179 ms for the
  same film's AAC; 0.2 s fragments instead of 0.5 s changed nothing measurable (229 ms), so the extra time is the
  run's start, not the sound's length. Converting the whole track ahead and keeping it would save those ~50 ms
  per seek for a two-minute burst of one core and ~70 MB per hour kept: not done.
- **Not raw PCM, and not Web Audio:** Firefox 161's MSE takes no PCM (`ipcm`, `lpcm`, `sowt`, `fpcm` in MP4,
  `pcm` in WebM, WAV: all refused; FLAC in MP4 is taken, but WebCodecs encodes no FLAC, and Opus at 160 kbit/s is
  transparent for stereo). Playing the decoded sound through Web Audio beside the element would need the sync by
  hand (drift, seeks, stalls, speed without pitch change), as SyncedAudioPlayer does for added sounds. WebCodecs
  encodes 6-channel Opus too: 5.1 could stay 5.1 (not done: its channel order through Mediabunny and the decoder
  is not checked yet).
- **Upkeep:** Dolby Digital's formats are fixed standards. `@mediabunny/ac3` comes out with mediabunny at the
  same version and imports it (it warns when two copies load), so Dependabot's `shipped-minor-and-patch` group
  moves both in one pull request.
- **Tests:** `dolbySound.test.mjs` (a run's order of work, its pace, a new start, reads tried again, a failure;
  MP4Player's choice,
  the rebuild, the end of the stream), `SourceBufferWrapper.test.mjs` (the offset in the queue),
  `specs/dolby-sound.e2e.mjs` (AC-3 and E-AC-3 5.1 heard, after a seek and after the end too, AAC taken over AC-3,
  a failure rebuilt, the tone's time), `ext-specs/dolby-sound.e2e.mjs` (the installed extension's policy),
  `mp4-files.e2e.mjs` (the notice without the conversion).

## Sounds added from files, and a shift per video

The sound menu (the sound-wave button) adds sound to the video that plays, as the subtitles menu adds subtitles:
"Add a sound file..." takes a sound file or a video file. The button shows for every loaded video now (it hid with one
track), since that row is always there.

- **Reading the file** (`ui/audio/AddedSounds.mjs`, `readSoundTracks`): Mediabunny lists its sound tracks, one row
  each, with the track's name, language and codec. A file Mediabunny cannot read is one row, tried as it is by
  Firefox's own player (it knows every sound Firefox plays, so a codec it does not know is one Firefox does not play
  either). Dolby and DTS rows are listed greyed out; a click says Firefox cannot play them (the owner's choice: show
  them, refuse them).
- **One sound file with one track plays as it is.** A file with a picture, or with several sounds, has the picked
  track copied into a fragmented MP4 first (`copySoundTrack`: Mediabunny's `EncodedPacketSink` into `MP4Writer`, its
  pieces on disk through an `FSBlob` of its own, in RAM in a private window or with "Keep video on disk" off). Two
  reasons: Firefox's own player plays a file's first sound track only (its `audioTracks` are off), and a hidden player
  of the whole film would decode its picture too. The copy starts at 0; where its first sound came in the file
  (`start`) is added to its shift. Only AAC, MP3, Opus and FLAC are copied (what an MP4 holds for Firefox); a Vorbis or
  PCM track inside a film is refused with its own message.
- **Playing it** (`SyncedAudioPlayer.setSound(source, delay)`): the two hidden audio-only players that play the
  video's sound for a positive video delay play the added file instead (Firefox's own player, `PlayerModes.DIRECT`),
  swapped for gapless resyncs as before; the video element's volume goes to 0 at once. Their time is the video's plus
  `delay / 1000`, with `delay = options.videoDelay - shift - start * 1000` (`FastStreamClient.soundDelay`), so the
  options' video delay (a screen's or a headset's latency) still applies. No delay node for an added sound: its
  players hold its time. A sound shifted later than the video's time waits paused at its start until it is due. A
  failure of its players gives the video its own sound back and says so (`soundFailed`).
- **Stalls:** the sound player pauses on the video's `waiting` and goes on, resynced, at `playing`. Before, a separate
  sound (the positive video delay) ran on through a stall and the watcher resynced it afterwards.
- **The volume line:** the main analyzer node measures nothing while an added sound plays (`setMainPaused`): it hears
  the added sound and would write it into the video's own volume line. The background analysis (a hidden player of
  the video's source) still fills that line.
- **Syncing** (`ui/audio/AudioSyncer.mjs`): the sync icon of the row that plays opens the timeline with an orange line
  under the volume line: the added sound's volume, measured from its file as the timeline comes to it (Mediabunny's
  `AudioSampleSink`, in 10 s pieces, mean square of every channel per tenth of a second, as dB), drawn where it plays.
  Dragged, the line moves and the shift is applied at the release; the wheel moves it 10 ms a step (Shift: 100 ms),
  applied 300 ms after the last step (each application resyncs the sound). For the video's own sound the timeline
  shows the picture's frames and the own volume line moved by the shift.
- **Per video:** the added sounds and every shift (each added sound's, and the own sound's) belong to the video. They
  stay over a rebuild of it and over a switch to another version of it (`setSource` with `rebuild` or `keepChoice`)
  and go with any other video (`AddedSounds.clear`, which also deletes the copies). The options' video delay stays the
  default for every video.
- **Saving and mpv** with an added sound playing use the video's own sound (the owner's choice). The downloads are
  the video (picture and sound), its subtitles and a sound track: no video-only save and no combined save of several
  tracks (the owner, 2026-12-04: a saved video's sound can be replaced afterwards).

## One audio track saved as a file of its own

The audio menu's download (the owner's decision, 2026-12-03): `SaveManager.saveAudioTrack(levelId)` saves
one audio track, any of the video's, playing or not, as `<name>.audio.<language or label>.m4a`; `null` is
the sound that plays, the only one of a video without audio levels. Each player has `canSaveAudio` and
`saveAudioTrack`; what they share is in `players/AudioTrackSave.mjs`. The save is the video's save in all
else: one at a time (asked again for the track it saves, it cancels), progress and failure in the status
line, the file in the converter's blob store (OPFS) as it is made, the name asked once it is made (the
extension is known only then).

- **HLS** (`hls/HLSAudioSave.mjs`): a rendition (EXT-X-MEDIA with a URI) that never played has no segments
  in the store. Its playlist is read through the download manager (the source's headers to its own site),
  parsed by hls.js's `M3U8Parser` (with the master's EXT-X-DEFINE variables, kept at `MANIFEST_LOADED`) and
  stored by `storeLevel` under its own level, as hls.js's own load of it would be: a switch to it later finds
  them, and the memory sweep frees them like any other. TS and packed audio go through HLS2MP4 with
  `audioOnly`, fMP4 through DASH2MP4. Sound inside the level's segments (no renditions, or one without a URI):
  TS through HLS2MP4 with the picture dropped, fMP4 through the remuxer.
- **DASH** (`dash/DashAudioSave.mjs`): dash.js makes representations only for the adaptation sets that play.
  Another language's is made from the manifest (`DashAdapter.getVoRepresentations`) and listed by the audio
  StreamProcessor's segment controller and DashHandler (template, timeline, list), or, for a single file with
  an index (SegmentBase), by `updateSegmentData`, which reads its sidx through the loader (its init range
  through `updateInitData`); the requests are made from the sidx entries here, as dash.js's own
  `getTimeBasedSegment` is not exported, through DashHandler: an MP4 index names no URL. They are read on a copy
  of the representation, so a failure there is the save's, not playback's. A crafted file made both searches go on
  without end (a file without a moov, an index whose references have a size of 0); the dash.js patch ends them at
  the file's end or after half a megabyte, and after 5000 ranges or 200,000 references. dash.js asks once for each
  range of such a search and hears of no abort, so `DashLoader` ends it at the first failure (`isIndexSearch`): the
  save stayed at 0 %, and a video whose index was refused loaded for ever. A stream without audio of
  its own: its sound is copied out of the video's fragments by the remuxer.
- **MP4Player** (`mp4/MP4AudioSave.mjs`): Mediabunny reads the file through a `CustomSource` over the
  player's stored 1 MB ranges (`StoredFileReader`), each fetched when first needed, and copies the track's
  packets. Mediabunny reads across a gap under 128 KiB between two reads (its `ReadOrchestrator`'s
  `gapTolerance`), so in a film nearly every range is read; only picture runs longer than that are skipped
  (`audioTrackSave.test.mjs`, 200 kB of picture between the sound's chunks). Every track of the file is
  savable, Dolby and DTS too (`getSavableAudioLevels`; `getAudioLevels` lists only those Firefox plays).
- **DirectVideoPlayer**: Mediabunny's `UrlSource` with the headers the video's save sends, three tries a
  range (Mediabunny's own default retries for ever), and the track marked default, else the first: the one
  Firefox's player plays, the only choice it offers. The remuxer opens no playlist (`FILE_FORMATS`): `UrlSource`
  would send the file's headers, its Cookie included, to every address one names.
- **The file**: a packet copy, nothing decoded, so Dolby and DTS save too. The remuxer's (MP4 player, direct,
  muxed fMP4) is a fragmented MP4 from `MP4Writer`, or a MOV for PCM an MP4 has no sample entry for (8-bit,
  A-law, mu-law; `audioContainer`); the merger's and HLS2MP4's are MP4s with the moov in front.
- **Live**: a track that does not play is refused (`player_saveaudio_live`): its playlist's window moves on
  with the stream, which only the track that plays follows. The one that plays saves what its store lists,
  as the video's save does.
- **Not covered**: renditions and adaptation sets hls.js and dash.js drop because Firefox cannot play their
  codec are in no audio level, so not offered; Firefox's own player saves only the track it plays; DASH of
  several periods is refused, as its video save is; an MP4 whose length is not known yet. Tested by unit
  tests with real hls.js, mp4box and Mediabunny (`audioTrackSave`, `hlsAudioSave`, `dashAudioSave`,
  `SaveManager`), not yet end to end in Firefox.

## An MP4 with a padding box before its media

A 16.5 GB film from a file hoster (2026-12-03): `ftyp`, a 6.5 MB `free` box, a 16.5 GB `mdat`, then the
5.6 MB `moov` at the end (no +faststart).

- **It never started.** The player said "Loading..." with no duration and read the file from its start,
  1 MB a range: 262 ranges in 40 s, none near the end, so at 57 Mbit/s the moov was some 40 minutes away.
- **Why:** for an incomplete box before the moov, mp4box (`processIncompleteBox`) answers
  `nextParsePosition` = the box's end, and MP4Player reads that range next (`currentFragment`). For an
  `mdat` mp4box also moves its own parse position past the box; for any other box it kept the box's
  start, so the next range was parsed from the padding box again, which needed all its bytes. It stayed
  at the mdat's start, and MP4Player read on range after range.
- **Now** (`patches/mp4box@2.6.0.patch`): an incomplete `free`, `skip` or `wide` box of a valid size is
  skipped as an `mdat` is. `tests/unit/mp4PaddingBox.test.mjs` builds that layout and reads it as
  MP4Player does: ranges 0 and 6 (where the mdat starts), then the moov; before the patch it asked for
  range 6 again and never reached the moov.
- Other incomplete boxes before the moov (`uuid`, `meta`) still need all their bytes; none seen so far.

## A file is what its bytes are, and Firefox's own player keeps the page's headers

A hoster served a Matroska file (H.264, AAC, SRT; written by mkvmerge) as `video/mp4`, from a
URL ending in `.mp4`, beside an MP4 of the same video on another link. Measured on the installed
extension with a local copy of that shape:

- **The page's own `<video>` played it, FastStream's player failed.** The type and the URL
  picked `ACCELERATED_MP4`, mp4box stopped at the first bytes ("Invalid data found while
  parsing box of type '£B' at position 0"), and the player showed the load error. Firefox's
  element reads a file by its bytes: served as `video/mp4`, `application/octet-stream` or
  `video/x-matroska`, it played the Matroska file every time. `MP4Player` now looks at the
  first range's first 8 bytes (`ContainerSniff.startsLikeMp4`: a box's size, then four
  printable characters) and hands a file that cannot be an MP4 to Firefox's own player
  (`playDirectly`), one range in. Every real MP4 and QuickTime file starts with a box, so none
  leaves MP4Player; HTML that happens to start like one fails in mp4box, as before.
- **Firefox's own player lost the page's headers after 5 s.** That server answered a request
  without the page's Referer with a 302 to a decoy. `DirectVideoPlayer` set its header rule
  once, and every rule lived 5 s (`RuleEntry`): the element's first request after that (the
  Matroska index at the file's end, read 12 s in, or a seek) went out with no Referer, to the
  decoy, and the client's recovery reloaded the source (the buffer fell from 39 s to 9 s). The
  element's rule now lives 60 s, the cap (`SET_HEADERS`' `lifetimeMs`), and is renewed every
  10 s while the player has the source: Firefox may hold a hidden tab's timers back, and a
  renewal up to 50 s late still comes in time (glm's review). A request's rule stays 5 s. After
  the player is gone the rule lasts at most 60 s, limited to the extension's own requests to
  that URL in that tab.

The background's 64 KB read of the file (`StreamLengths`) sees the same bytes and could pick
the player before MP4Player tries; not done yet: the hand-over costs one range.

`mislabelled-file.e2e.mjs`: a Matroska film served as `video/mp4` from an `.mp4` URL by a server
that sends a request without the page's Referer to a decoy, at 400 KB/s; the player plays it in
Firefox's own player, plays on after a seek 12 s in, and no request lacks the Referer. On main it
failed with the mp4box error; with the hand-over alone, the request 12 s in had no Referer.

The e2e web build (`wdio.conf.mjs`) serves the player with COOP/COEP: Firefox's own player there
loads only files whose server sends `Cross-Origin-Resource-Policy`, which every spec's server
does. The extension's player page is not cross-origin isolated: measure DIRECT there.

**A failure, and what the user sees (2026-10-28).** An MP4 file whose player reports an error that
neither the next source nor a rebuild (`recoverPlayer`, for a video that showed a picture) gets
past - and not a refused request (`isNetworkFailure`: a range or the first fragment that failed to
load), which Firefox's own player would send just the same while the page's new link may be on its
way (`renewSourceLink`) - is tried once in Firefox's own player inside FastStream, at the time it
was at (`playDirectly`, from the client's `ERROR` handler): it reads files mp4box cannot parse and
codecs MSE refuses. (A first version tried it only before the first picture; glm's review found
that test, by identifier, took a later episode at the same URL path for the one that had played.)
Only then the load error shows, and in a page it ends with how to watch the
video in the site's own player: "Turn FastStream off with its toolbar button..." (`player_error_turn_off`,
the DRM error's second sentence in every locale). FastStream does not step aside by itself: a
version that gave the page its player back when nothing had shown was built and dropped unmerged on
the owner's word ("if Faststream does that automatically, that is unwanted behavior"): the Off is
the user's to click.

## AAC in a channel layout of its own, on Windows

Reported on a film site (its hoster: one MP4 per quality, `[360p]url,...`
in a Playerjs page; the site itself is behind Cloudflare's challenge, the hoster is not): the
player buffered and never played. Measured on a film (one file on that hoster), all three qualities:
33 s buffered, `readyState` 1, 0 frames for minutes - and the same in Firefox's own player
(`PlayerModes.DIRECT`), so not FastStream's MSE path.

- **The cause.** Its sound is AAC LC with `channelConfiguration` 0 and a PCE (6.0, written by
  Lavc62.4.100: front pair and centre, a lone side channel, the back pair). Firefox on Windows
  decodes AAC with WMF (the utility process' `WMFDecoderModule`); MOZ_LOG
  `PlatformDecoderModule:5` showed it take 12,501 packets with "0 decoded data ... decoder has
  latency" and no error, and Firefox waits for the first audio before the first frame. Through
  WebCodecs (the same decoder): a PCE with the front centre after the front pair gives no output,
  as does one with a lone side channel (Windows has no speaker for it); stereo with a PCE, 5.1 by
  `channelConfiguration` 6, and 6.0 relabelled front centre first with the single at the back
  decode. The ffmpeg here (Lavc62.30, a 2026-04 build) and Ubuntu 24.04's (Lavc60.31) write 6.0
  front pair first: it fails too. CI's Windows ffmpeg (Lavc63.1, 2026-10) writes it centre first,
  as the relabel does, so there only the film-labelled e2e fixture exercises the fix.
- **The fix** (`players/mp4/AacLayout.mjs`, from `MP4Player.setupHLS`): the PCE in the esds box
  mp4box writes into the audio init segment is relabelled in place - the front centre first, a
  lone side channel to the back centre where there is none. A decoder finds each element of a
  packet by type and tag, so the packets stay as they are: each of the six channels WebCodecs
  gave back matched one of ffmpeg's decode of the original sample for sample (correlation 1.0).
  It runs on every platform: ffmpeg, which Firefox decodes AAC with on Linux, gives the same six
  channels from the relabelled config (correlation 1.0 each) and names its layout hexagonal, where
  the original's was unknown.
  The esds bytes are mp4box's copy: a save writes the file as downloaded. Firefox's own player
  (DIRECT) cannot be helped: there is no init segment to change. Not relabelled either: HLS and
  DASH, whose init segments hls.js and dash.js make (no such stream seen yet).
- **Tests:** `AacLayout.test.mjs` (the film's and that ffmpeg's configs, layouts left alone);
  `mp4-files.e2e.mjs` plays 160 s of 6.0 AAC as the machine's ffmpeg writes it and relabelled as
  the film had it - on main both sat at 0 with `readyState` 1 on Windows. Short files hide it: a
  20 s clip played, because its audio reached the end of the stream and Firefox went on without.
- **The same hoster's stereo files** (an episode, 499 MB) played clean for 12 minutes in the
  test Firefox: the whole file downloaded in about 50 s, seeks to 40:00 and back, 4x - no stall,
  no nudge, no rebuild, 4 dropped frames of 11,970 at 1x.

## Downloads between players, after seeks and errors

Firefox opens six connections to a host for all tabs together (per kind of window), and each
player page downloads on its own, up to six at once. Measured on a throttled local server at
4x the stream's rate (12 Mbit/s, a 3 Mbit/s stream, 4 s segments): a seek to 5:00 in HLS
played after 4.9 s alone and after 17-21 s with three paused background players loading
ahead; the watched one got about a third of the bandwidth, and its next fragment downloaded
side by side with the two after it (MP4: a 3 s stall right after the seek).

- **HLS downloads from the seek time** (`HLSPlayer.currentFragment`). The client downloads
  ahead from the player's current fragment; for HLS that was hls.js's `currentFrag`, the
  fragment that plays, which stays the old one after a seek until the first fragment at the new
  time plays. `seek-downloads.e2e.mjs`: after a seek to place 166 the server was asked for
  166, 4, 5, 6, 7, 167; now 166, 167, 168. The fragment comes from the time (at the very end or
  in a gap, the last one that starts before it), the level from hls.js.
- **Fetch Priority.** A playback library's request (priority 1000: `HLSLoader`, `DashLoader`,
  `MP4Player`) goes out `'high'` (Firefox 132); a download ahead `'auto'`, a yielding player's
  `'low'`. It reorders only the waiting requests and cannot change one already sent; the
  priority is asked at each attempt, so a retry of a download playback started waiting for goes
  out `'high'`. Same measurement: the fragment a seek needed reached the server 0.6 s after the
  seek instead of 7.5 s.
- **`PlayerPeers` and `DownloadManager.setYield`.** Players tell each other over a
  `BroadcastChannel` whether they are seen, play, and are short of video (under 10 s ahead, under
  20 s just after a seek: `BufferAhead`). A player the user cannot see steps aside while one the
  user watches is short: no downloads ahead, the queued ones dropped, running ones under half
  done cancelled (their fragments back to waiting), the rest `'low'`; when it is also paused
  (`holdPlayback`) even its own playback's requests wait. It reacts when the message comes - a
  hidden page's timers run up to 15 s late - and goes on 3 s after the last needy word; nobody
  short, everyone downloads to the end at full speed. A bug that made every player alone at
  first: `start()` announced while the player was still being built, reading its state threw, and
  the channel was taken for missing (`readState` now never throws).
- **The back-forward cache.** Firefox takes a page out of that cache when a message reaches a
  `BroadcastChannel` the page has open (`BroadcastChannel::MessageReceived`:
  `CheckCurrentGlobalCorrectness` fails for a window in the cache - `IsCurrentInnerWindow` is
  false there - and it calls `RemoveDocFromBFCache`), and the other players announce every
  second: Back loaded a page with a player again.
  `player-peers-bfcache.e2e.mjs` failed on the Windows runner in 4 of 4 attempts and passed
  locally (first taken there for proof that messages do not evict). A player leaves the channel on
  `pagehide` (with a goodbye) and joins again on `pageshow` when the page came from the cache;
  `pagehide` comes before the page is marked as cached, in the same task
  (`BrowsingContext::DeactivateDocuments`), so the goodbye does not take it out. `close()`
  lets go of the channel a task later (`CloseRunnable`, then `BroadcastChannelChild` has no
  channel to give messages to): a message already queued then can still take the page out. A
  few milliseconds against the whole time in the cache; Firefox offers a page no way to leave
  sooner.
  The settings page in every player listens to the same channel for its "Stored now" line. It had it
  open for as long as the player lived (from 2026-11-27 to #1107): another player's announcement, or
  the goodbye of its own, took the page out. Now it listens only while the line is seen.
  `player-peers-bfcache` had not shown it, because the settings page loads after the first picture
  and that player has none; it loads the settings page itself now.
- **The seek preview loads what the pointer is on (2026-10-09).** Pointing at the timeline
  downloads the segment there into the store the player plays from, so a click there plays at
  once: 0.56 s instead of 3.45 s on a 12 Mbit/s line (one segment per place pointed at; moving
  on drops the one under way). The HLS preview dropped the old place's segment by aborting its
  loaders behind hls.js's back, and hls.js resets after an abort only once its first segment
  has loaded (`handleFragLoadAborted` needs its transmuxer): pointing before that - a video
  that opens at its saved position, on a slow line - left the preview on its first segment
  until that finished (4.8 s in `seek-preview.e2e.mjs`, more than 10 s on a shared 12 Mbit/s
  line), loading nothing meanwhile. `HLSPlayer`'s preview seek now goes through
  `hls.stopLoad()`/`startLoad(time)`: the segment is asked for within milliseconds (37 ms; the
  old code 9.2 s with 8 s segments). A pointer still inside the segment that is loading leaves
  it loading: each move started it over. And the segment was downloaded twice: the client's
  level check (`checkLevelChange`, on the main loop) told the preview the level it was on, and
  `HLSPlayer.setCurrentVideoLevelID` set `hls.currentLevel`, which makes hls.js switch at once
  even to the same level - drop the segment loading and the buffer (traced: aborted 0.4 s in,
  downloaded again 9 s later). A level already loading or playing is now only pinned
  (`hls.loadLevel`); a real change still switches at once.
- **`PlayheadFirst`.** Under 10 s ahead a player runs at most two downloads, only within 30 s of
  the playhead, and cancels the cheap ones outside (`cancelIfCheap`); from 20 s on it
  downloads ahead in parallel as before. A seek does the same at once, where the new place has
  under 10 s downloaded ahead (since 2026-12-04; before, at every seek: "A seek into what it has
  downloaded" below).
- **Where these rules are applied: `network/DownloadScheduler.mjs` (2026-12-05).** What downloads
  next, what is cancelled and what RAM is let go of moved out of `FastStreamClient` unchanged: the
  window around the playhead ("Buffer ahead"/"Buffer behind", one rule, `outsideWindow`, for
  downloading, wanting the network and letting go), `PlayheadFirst`'s short-of-video concentration
  and the playhead-only hold, the cancellations, the RAM budget (`memoryFull`) and whether the whole
  video fits (`hasDownloadSpace`). The client feeds it (its tracks, the element, the options, the
  other players) and calls it on its tick - the RAM budget, the downloads ahead, letting go, the
  room, in that order - and at a seek: `beforeSeek` once the playhead has the new time and before
  the player moves (the player's `letGo` cancels by its verdict, the order #907 depends on),
  `afterSeek` once the other players heard. `DownloadManager` asks it for the downloads ahead when
  one can start, and tells it when playback lets go of a download (`playbackLetGo`); the client no
  longer sets flags on the manager, nor does the manager read the client's. The rules themselves
  stay pure in `PlayheadFirst`, `BufferAhead`, `MemoryBudget` and `UntimedSpans`. Tests:
  `DownloadScheduler.test.mjs` (a real `DownloadManager`, a store in RAM), the client's in
  `FastStreamClient.test.mjs` ("the download scheduling as a whole" and those above).
- **The half-done check held nothing, and is gone (2026-11-13).** A seek and a yield were to
  spare a running download at least half in. The check read the downloader's stats, which were
  null until FetchLoader's progress, and FetchLoader gives that once, after the whole body: every
  seek (arrow keys, frame step, a click on the timeline) and every yield to a watched player
  cancelled the running downloads ahead, nearly finished ones too. A review made the check work
  (the downloader took FetchLoader's stats as its request went out). The A/B of the finished
  branch then showed a seek to 80 s in an MP4 on a 12 Mbit/s line a second slower, 1557 -> 2547
  ms in 7 of 7 rounds, and on local files no change (348 -> 345 ms): the spared downloads,
  outside the new place's window, shared the line with the ones the seek waited for. With the
  check off, the same build seeks as main did: 2370 -> 1543 ms, 5 of 5 rounds, p 0.008. So the check went: a running download
  ahead is cancelled however far in, as it always was in practice, and its first half comes again
  only if the user goes back there. A later idea, measured first: spare one that would end within
  a fraction of a second at its own speed. `DownloadManager.test.mjs`.
- **Result**, same measurement, three background players: HLS 4.4 s (alone 3.9 s), MP4 3.4 s
  (alone 3.1 s), no stalls; the background players resumed about 13-20 s after the seek and
  buffered to the end.
- **How many at once while short (2026-10-22).** The two of `PlayheadFirst` held whatever the
  server, and most video hosts limit each connection: there one more download beside the next
  one does not slow it. And the speed test's round needs every downloader heard: with the third
  idle it never closed, so the test stood still while the player was short. Measured in the
  headless e2e Firefox on the web build, a local server capping each connection, a 15-minute
  720p video at 3.1 Mbit/s (HLS in 4 s segments, and MP4), 60 s per run: at 500 kB/s per
  connection six downloaders came at 37 s (HLS; upstream 47 s), two downloads running until the
  player was 20 s ahead; at 200 kB/s per connection (half the video's rate) the player never got
  10 s ahead and ran two downloads for the whole video, stalling - 94 s of video delivered in
  100 s, upstream (one downloader at the start, no `PlayheadFirst`) 141 s.
  `DownloadManager.urgentParallel()` now: every downloader while the speed test runs, and
  afterwards when each downloader the test added brought at least half its share of speed
  (`perConnection`, a server that limits each connection); two on a line the downloads share
  (one more added nothing or little), after a 429/503 until a probe finds more, and when the
  test could not tell. Every step had to gain (all together since 2026-12-25, `SpeedSteps` below): a
  one-off jump (other players stepping aside in the middle of the test) does not count. Only a sample with exactly one downloader more than the
  last one's is judged (`lastSpeedCount`): one dropped for a failure in between made the next
  gain read as one more's share, and with a single one left that share was 0.5 / 0, so "they
  share the line" stuck for the rest of the video (glm's review, 2026-10-23; the unit test went
  from 6 downloaders run at once to 2 without the fix). The test decides after each sample, not two (with the
  rates of each connection jumping ±30% every second, three runs of each: six at 14 s instead of
  25 s, the same verdict). Same runs, after: six downloaders at 14 s (HLS) and 9 s (MP4) at
  500 kB/s per connection; seconds of video delivered after 10/30/60 s 30/171/388 instead of
  19/90/300 (HLS) and 40/189/410 instead of 20/111/334 (MP4); at 200 kB/s per connection 249 s
  in 100 s instead of 94. A line the downloads share (1.5 MB/s for all): the same throughput
  (it is the line), and `PlayheadFirst`'s seek measurement above again (three paused players
  loading, seek to 5:00): 2.69 and 2.68 s, before 2.70 and 2.70 s; two downloads at the seek,
  as before. A server answering 429 above three connections: two slow-downs in 60 s before and
  after, each halving, the Retry-After held, the probe after the calm period as before.
- **Not done: the first frame's fragments alone at the start (measured 2026-11-06).** While a
  video starts, an HLS player downloads nothing ahead (`HLSPlayer.currentFragment` follows
  hls.js's `currentFrag`, null until the first segment is appended): segment 0 alone, segment
  1 alone, then the downloads ahead. DASH downloads ahead from the start, beside its first
  segment. Tried: an HLS fallback to `hls.loadLevel` and the store's fragment at the playhead,
  and, until the playhead's fragments were in, no other download (then all at once, on their
  `FRAGMENT_UPDATE`). Same e2e Firefox and server as the MP4 entry above (150 ms to the first
  byte), 3 runs each: DASH's first frame 2087 -> 1546 ms on a shared 12 Mbit/s line, HLS's
  buffer at 8-12 s up to 8 s more - but on a server limiting each connection DASH had one
  segment less ahead at every point (4.5 -> 0.6 s at 4 s), fMP4 HLS on the shared line one
  less at 4 s and 16 s, and a resume (HLS) 1.1 s slower: the downloads started at the end of
  segment 0, before the remembered time was applied, and the resume's segment shared the line
  with three others. Holding back helps only where the downloads share a line, and the player
  cannot tell which kind of server it has before the speed test: left out (the owner: no
  regressions). The patch and runs: kept by the 2026-11-06 session, not in the repository.
- **While the video waits, on a line the downloads share: playback's request alone
  (2026-11-15).** Traced in the A/B benchmark (`stall-hls`, a 6 Mbit/s line, 100 ms to the first
  byte, 2 s segments of 525 kB): a seek's segment came in 1.6 s, sharing the line with the next
  one, where alone it takes 0.8 s. Two causes, both general:
  - `PlayheadFirst` runs two downloads while short, and nothing told the one playback waits for
    from the one after it. Now, while the element waits (seeking, or playing without data ahead,
    as `LoopPace` has it), once it has played (its `played` ranges), and the speed test is done
    and found a line the downloads share (`DownloadManager.sharesLine`), nothing downloads
    beside playback's own request (`playbackAsked`), and until it asks only the fragments the
    playhead is in. The element tells, not the store: at a segment's edge hls.js asked for the
    one before the playhead while the store held those after it, and counted them as video
    ahead. The start is left as it was (the entry above). A first version held back from the
    test's verdict on, also before the first frame: on the e2e's local server the test decides
    within the first burst, and `ram-budget.e2e`'s stream ("writes what does not fit to disk")
    then came in after its 2 MB budget held it and never finished, 3 of 3 runs (main 3 of 3
    passed). That spec leans on the burst: paused with the near window (KEEP_ON_DISK_WINDOW) over
    the budget, a player downloads nothing more until it plays on, by design.
  - A download that playback asked for and gave up kept playback's priority. hls.js and dash.js
    give up their segment at a seek; the download ahead that held the same segment then ran on
    at playback's priority, the seek's `cancelIfCheap` spared it, and it took the line from the
    new place's segment for 1.2 s. A watcher now keeps its own priority, and a download falls
    back to the highest of those left (`DownloadManager.letGo`); one that drops below playback's
    is cancelled with the other far ones while the player keeps to its window.
  - A/B, 5 rounds a build, main against the first version (held back from the test's verdict
    on): on the 6 Mbit/s line the HLS seek (median of 3) 2452 -> 1218 ms, on the same line with
    20 % of answers cut 2102 -> 1216 ms (p 0.008, 5 of 5 each); on a server capping each
    connection at 3 Mbit/s 1819 -> 1821 ms; on a 3 Mbit/s line falling to a quarter every other
    5 s, 150 ms to the first byte, 30 s played, 6795 -> 2004 ms (p 0.008, with the benchmark's
    jitter pattern starting at each run: see Buffering). Every other measure (MP4, HLS, DASH and
    idle start, playback, stalls) the same on all four. The final version, again: 2448 -> 1213 ms
    on the 6 Mbit/s line (every scenario run, all else the same) and 6168 -> 2020 ms on the
    falling 3 Mbit/s line (stalls, starts and the other seeks the same), p 0.008, 5 of 5 each.
  - DASH's seeks did not change: the benchmark's manifest has a Period every 9 s, and the store
    holds only the first Period's segments (DashLoader.loadFragmentInternal: a later Period's
    have no place there), so dash.js fetches those itself, at the default priority, not
    playback's. Since #702 (2026-11-16) they go at playback's priority (DashLoader's fallback,
    and the manifest with them): no longer cancelled by a seek's `cancelIfCheap` or by
    `setYield`, and counted by `playbackAsked`. The A/B was the same on three lines: the store
    holds nothing of a later Period, so nothing competed with them there. Still open: a later
    Period's segments in the store itself.
  - A seek in the first seconds, while the speed test still ran four downloads, took 3.1 s on the
    6 Mbit/s line. Since #704 (2026-11-16), while the test runs a seek (not a stall) is held as
    above, and the test is held meanwhile (`DownloadManager.holdTest`): idle downloaders read
    slower for 10 s (`SpeedTracker`), and a round taken then read as a line they share, which on
    a server limiting each connection would have meant two downloads for the rest of the video.
    Nothing measured while held counts; on release the round starts again. (Since 2026-12-25 idle
    time does not count, but one download alone has a shared line to itself: still held.) A/B, seek at 2 s: HLS 3140 -> 1217 ms, MP4 3556 -> 1606 ms (6 Mbit/s),
    3047 -> 1922 / 3512 -> 2696 ms with each connection capped at 3 Mbit/s, 2194 -> 1171 /
    2954 -> 1529 ms with 20 % of answers cut, MP4 6802 -> 3932 ms on a steady 3 Mbit/s line
    (p 0.008 / 0.029). Holding stalls too, as a first version did, gave 3 -> 5 HLS stalls on a
    3 Mbit/s line falling to a quarter every other 5 s: there the test lasts long and the video
    stalls often. Accepted trade-off (the owner, 2026-11-16): right after such a seek a hover
    preview ~40 s ahead can come later, as downloading ahead starts after the seek instead of
    during it (traced piece by piece): on a steady line it is still ready sooner counted from
    the seek, on the falling 3 Mbit/s line 6-10 s later.
  - Downloads ahead already running inside the new place's window were spared at a seek
    (`cancelFarDownloads` cancels only outside it): an MP4 seek from 45 s to 72 s on a steady
    3 Mbit/s line had the next fragment, started before the seek at priority 0, beside the seek's
    own for the whole wait (traced 0.3 s and 1.5 s after it), 4.5-4.7 s where a seek without it
    took 3.3-3.7 s. Since 2026-11-16 a seek held as above also cancels the running downloads ahead
    that do not hold the playhead (`PlayheadFirst.cancelBesidePlayhead`; playback's own and a
    save's are left, as by `cancelIfCheap`); the next fragment comes again from its first
    byte. A/B, 5 rounds twice, steady 3 Mbit/s: the MP4 seek 3643-3699 -> 2882-2913 ms in each of
    the 6 rounds where the next fragment ran beside it, the others (a start phase where it did
    not) the same; HLS and DASH the same there, and every measure the same on the 6 Mbit/s line,
    with 3 connections capped, with 20 % of answers cut, and on the 3 Mbit/s line falling to a
    quarter (preview, stalls and seeks). A first DASH +21 ms (p 0.032) did not repeat.
- **How the speed test tells a limit per connection (2026-12-25, `SpeedSteps`).** Until then each step from three connections to
  six had to bring half its share, measured on finished downloads over the last 10 s. The sixth brings a fifth more at best, so a
  step fell short by noise, and segments of over 10 s were not in the window: "a shared line" for the rest of the video, two
  downloads while short, one while waiting. Now:
  1. A round's speed is what arrived in it, running downloads too, per second a download ran, times the downloaders.
  2. All steps together must bring 60 % of what the added connections would. No step counts for more than its due, so a line
     that got three times faster during the test is still told as shared.
  3. A round that brought nothing after others did is measured once more.
  4. A connection more that is lost twice before its round is over ends the test (a server that answers one too many with a
     403): it was tried again and again. Simulated, a 403 to the fifth at 1.5 Mbit/s each: 29.8 -> 6.5 s stalled.

  Simulated with the real downloader classes, 180 s with a seek at 90 s, a 4 Mbit/s video, eight servers that limit each
  connection (steady, and rates varying by 30 and 60 %), 20 runs each: 94 of 160 verdicts wrong before, 11 now. At 1.2 Mbit/s a
  connection, steady, 43.4 -> 10.8 s stalled. Six shared lines, 20 runs each: none wrong before or after, stalls and seeks the
  same. Not told apart: a limit per connection on a line that five of them fill. Tried and left out: a second look while short of
  video, which put right most wrong verdicts and cost 7 s of stalls on a line that swings.
- **A server that takes so many connections and no more gets that many (2026-12-25, `ServerLimit`).** Each 429 or 503 halves the
  downloaders, and the probe after the calm period climbed past the same limit again. nginx answers one connection too many with
  503 by default (`limit_conn`). The player remembers one fewer than ran at the refusal, and the next probe stops there. 30 s
  after the refusal it tries one more: a file that comes beside as many ends the limit, and the speed test goes on from there. A
  second refusal costs only that one, no halving and no verdict, and the next try waits twice as long, up to 120 s. No limit is
  learned from a refusal where that many came before or at the limit or below it (it counts something else: requests a minute, or
  it was busy for a moment), nor while downloads from other hosts run (a key server, a sound track elsewhere): the number is for
  all downloads together. The next video and the add-downloader key forget it. Simulated, 180 s of a 4 Mbit/s video, stalled in
  all: two connections allowed at 3 Mbit/s each 31.0 -> 6.7 s (146 -> 246 s of video loaded), four at 1.5 Mbit/s 15.0 -> 8.5 s; a
  503 for one second at 2 Mbit/s a connection 9.0 -> 3.9 s, 286 -> 480 s loaded. Limits on requests per time: the same.
- **A file that keeps failing costs no connection (2026-12-25).** A failed download takes a downloader away (the server may
  refuse one connection too many) and sets every failed fragment waiting again. A segment gone from the server (404) was asked
  for again by that, once for each downloader: simulated with 3 Mbit/s a connection, 6 connections went to 1 in 22 s and stayed
  there for 20 s more, 68 s of video ahead became 33. Now its second failure is its own fault when another file of its host came
  since, asked for beside as many downloads (`noteFailedFile`): nothing taken away, the first one given back, no second's hold,
  and its fragment stays failed (the "failed to download" button names it). Playback still asks for it, in its player's own way.
  A server that lets no more than four through answers the fifth with 403 every time, and no file asked for as the fifth comes:
  downloaders go as before. 429 and 503 are `slowDown`'s.
- **A seek into what it has downloaded keeps the downloads going (2026-12-04, the owner's report).**
  A click on the progress bar inside the downloaded part took the green part (the downloads
  running) away until the video played at the new place. Two causes, both general:
  - A seek set the player short of video (`concentrating`) and cancelled the downloads more than
    30 s after the new place (`cancelFarDownloads`), whatever it had there. The running downloads
    sit at the end of the downloaded part, so a click more than 30 s before that end cancelled all
    of them (a click seeks twice, on press and on release), and they came again from their first
    byte with the next round (once a second). Now a seek decides from what the new place has
    ahead (`shouldConcentrate(getVideoAhead(), false)`): under 10 s it is short and does as
    before; with more, it cancels nothing. The window stays counted from the playhead: counted
    from the end of what it has, it would also keep far downloads when playback runs short, where
    they count against the two `PlayheadFirst` allows and the next fragment needs the line.
    It decides before the player takes the new place: the request playback lets go of there
    (`DownloadManager.letGo`) cancels the far downloads when the player concentrates, and was
    judged by the old place - a player short of video there that jumped back into what it had
    lost the downloads at its end all the same.
  - A click sought twice, on the press and again on the release, to the same time; a move up or
    down along the bar did too. The MP4 player starts its range again at a seek to a place not in
    the element yet (`reloadUnlessBuffered`), so what came during the press was lost. The bar now
    seeks only when the time changes (`ProgressBar`, `soughtTo`).
  - The hold above (while the video waits, on a line the downloads share) also held a seek the
    store answers, and cancelled the downloads beside it. It now lets go where the store has, in
    every track, the fragments from 1.5 s before the playhead to 0.5 s after it
    (`PlayheadFirst.storeHoldsPlayhead`), and playback has asked the network for nothing
    (`playbackAsked`). The margins: at a fragment's edge hls.js takes the one before or after the
    playhead (maxFragLookUpTolerance 0.25 s, maxBufferHole 0.5 s), the reason the hold asks the
    element and not the store; an MP4's times are whole seconds, floored, so a range can hold the
    video of up to a second before the time it starts at (a review found both). A seek to a place
    it has not downloaded is held as before.
  - `BufferAhead.downloadedAhead` skipped a range of no length: an MP4 over about 8 Mbit/s has
    1 MB ranges shorter than a second, which start and end on the same whole second, and one still
    downloading counted as downloaded, the ranges after it as video ahead. It is a hole now, and
    so is a range without times still downloading inside what it counts (`RangeTimes` gives none
    where no sample starts, inside a frame over 1 MB; the range before stretches over it).
    A second review pass found the latter.
  - A/B (2026-12-05, `tools/bench-ab.mjs`, main against the fix, 5 rounds each, with the bench's
    clicks and the fixes to it below). 6 Mbit/s, 100 ms to the first byte: a click into what it
    has downloaded cancelled 5 downloads on main and none with the fix (MP4; HLS 4 and none, both
    "better", p 0.008), and played past the place as soon (MP4 450 and 443 ms, HLS 481 and
    460 ms); a click far past it the same (MP4 2605 and 2641 ms, HLS 1504 and 1470 ms, the same
    downloads cancelled); seeks far into it the same (HLS 1161 and 1145 ms, DASH 1498 and
    1525 ms); first frames, playback, stalls, megabytes, MP4's seek and seek preview the same.
    DASH's start falls on about 2.7, 3.2 or 3.7 s in both builds, how often each from run to run
    (medians 990 ms apart once, p 0.15, the other way round the run before). 3 Mbit/s falling to
    a quarter every 5 s, 150 ms to the first byte: everything the same (stalls and time stalled,
    far seeks MP4 2408 and 2438 ms, HLS 2953 and 2954 ms, DASH 3066 and 2681 ms, a far click 2508
    and 2511 ms); no click into what it had there, as it keeps less than 30 s ahead.
  - Looked at and left (a review's points): the seek preview's segments go at playback's
    priority through the same download manager - on purpose (2026-10-09 above: a click where the
    pointer rests plays at once), and over what it has they come from the store; an aborted
    download's downloader counts in the speed test - its speed is a 10 s window over all its
    requests (`SpeedTracker`), so one cut short moves it little; a download of the old quality
    still running after a quality change is not cancelled by a seek (only the current level's
    fragments are looked at) - it takes a quality change and a seek within the same seconds.
  - Tests: `FastStreamClient.test.mjs` ("the downloads running at a seek", "a seek or a stall where
    the store has the playhead's fragments holds nothing back"), `PlayheadFirst.test.mjs`,
    `PlayerPeers.test.mjs` (`downloadedAhead`), `interfaceControllerAudit.test.mjs` ("a click and a
    drag").
- **The download line counts the connections again (2026-10-22, the owner's wish):**
  "3C ↓9.6 Mbit/s 50%", as upstream showed until 2026-10-09, now with the speed in Mbit/s
  (`DownloadStatusText.mjs`). The count is the downloads running at that moment
  (`DownloadManager.runningCount`), not the downloaders there (upstream's): those are what the
  speed comes from - two while `PlayheadFirst` holds them, none while the player yields or has
  everything.
- **The download line shows what the video downloaded (2026-12-10, #945):** "3C ↓9.6 Mbit/s 50% · 1.2 GB",
  and "100% Buffered · 1.4 GB" at the end (`withDownloaded`), from 1 MB on, in the settings' units
  (`StringUtils.formatSize`). `DownloadManager.downloaded()` counts every download a downloader lets go of,
  however it ended (`StandardDownloader.countReceived`, in `cleanup` and `retire`), plus the running ones and
  those a slow-down cut while they deliver (`retiring`). `received()` (PlayerPeers' speed, completed downloads
  only) is unchanged. A new video starts from 0; a reset that keeps the downloads (`recoverPlayer`'s
  `keepStorageOnce`, the save's `resetOverride`) keeps the amount. Measured with a headless e2e run (Firefox 162,
  an HLS stream of 30 segments): the line said 14 MB, the server sent 14.27 MB, no segment twice. Not counted: the
  first try of a download a retry starts over (FetchLoader sets `loaded` back to 0), requests outside the
  downloaders (subtitles; Firefox's own player in direct mode, where the line shows nothing), headers and TLS or
  VPN overhead. It is FastStream's share only, not the page's nor Firefox VPN's total.
- **`recoverPlayer`.** An error after the source had shown something (a fatal hls.js error, the
  `<video>` element's `MediaError`, `MP4Player`'s stall watchdog) ended it for good, and only a
  tab reload - which downloaded everything again - played it again. Seeks were the usual
  trigger: Firefox can fail to decode what a seek appends late (bug 2069633), and only a new
  `MediaSource` plays again. The player is built again for the same source at the time it was
  at (not for a live stream), with its quality and audio track, keeping every downloaded
  fragment (`DownloadManager.keepStorageOnce`, apart from the save manager's `resetOverride`),
  resuming only if the user was playing; at most 3 times per source in 2 minutes, then the
  load error with its reason (`player-recovery.e2e.mjs`). Not for a network failure
  (`isNetworkFailure`: a new player asks the same server for the same fragment): the full web
  e2e run caught that, `mp4-loading.e2e.mjs`'s error came a minute late.
  - **Nothing of the start plays first (2026-10-12, a film site).** The new player started at 0:00
    at once (autoplay, and `recoverPlayer`'s own `play()` once `setSource` resolved), and its
    time came after the remembered-time lookup (two 600,000-round PBKDF2 hashes) and the init
    hook's next 1 s poll: the user saw the film start from the beginning, then jump back. A
    source with a time of its own (`faststream-timestamp`: a rebuild, `playDirectly`, a page's
    timestamp) now has it applied at `loadedmetadata`, before any frame, without waiting for the
    lookup (made afterwards), and nothing plays before (`startPending`, which the `canplay`
    autoplay checks too; `setSource(..., {play})` resumes after it). `player-recovery.e2e.mjs`
    notes every time a rebuilt player plays at: on main the MP4 one played at 0 before 101 s;
    the HLS one did not show it (hls.js loads nothing at 0), so there it only guards.
  - **A rebuild keeps a pause (2026-11-21).** `options.autoPlay` (an automatic continuation's) also
    played a rebuild of a video the user had paused (another page quality, a recovery): its
    `play: false` lost to autoplay, at `setSource` and at `canplay`. Once a video has started, by
    autoplay or by the user's play after a blocked autoplay (the video's `play` event), a rebuild
    with `play: false` stays paused (`autoPlayTriggered` carried over); a video that never started
    (autoplay blocked, nobody pressed play) still autoplays. An autoplay's `play()` that settles after
    the next source was set marks nothing: it was the video before's.
  - **The remembered time never overrides a seek of the user's.** An MP4's duration, and with it
    the seek bar, comes before its first frame, while the start waits for the init hook: a seek
    then was undone by the remembered time once the player was ready. It goes only while
    `pastSeeks` is empty, whenever the lookup ends.
- **The load error names its reason** (`describePlayerError`): the client's handler read a
  second argument that nothing passes, so every failure said only "Failed to load video!".
  Now e.g. "Failed to load video! (manifestLoadError (HTTP 404))" (`failed-load.e2e.mjs`).
- **A segment that does not decode costs that segment (2026-10-09).** A DASH stream whose 4-6 s
  segment had garbage sample sizes failed at 3.64 s (Firefox decodes ahead): `recoverPlayer` built
  the player again three times in 1.5 s at the same place, then "Failed to load video!". Now the
  first decode error (`MEDIA_ERR_DECODE` on the element) builds it again at the same time - right
  for Firefox's late-append bug 2069633, where the segment is fine - and the same place failing
  again right after (within 1.5 s of video and 20 s of time, same source; the audio decoder's
  failure too: on Linux the broken HLS segment, both tracks in one, fails there first) builds it
  past that segment
  (`BrokenMedia.pastBrokenMedia`: the end of the segment that begins within 1 s, else of the one
  playing; whole seconds rounded up): it plays on from 6 s. Measured for DASH and HLS (fMP4):
  main ended both after three rebuilds (3.66 s, 3.9 s). For every player kind; not live.
  dash.js's own recovery skips a segment only when the SourceBuffer reports the error (it
  blacklists the segment appended last); a decode error on the element only resets its
  MediaSource, and the same segment failed again. Garbage inside a NAL unit Firefox decodes as
  garbage, without an error (measured). `dash-broken-segment.e2e.mjs`.
- **dash.js errors once the stream is up (2026-10-09).** Every one was dropped, and a stream
  stuck after one sat behind a spinner for ever. `DashErrors.stuckAfterStart` names those it stays
  stuck after (a download out of retries, an unusable manifest, no stream, a muxed track, a type
  MSE refuses, no usable key): DashPlayer reports them; the downloads count as network failures
  (`isNetworkFailure`, no rebuild); before the start too (a manifest that loads but has no usable
  stream waited for ever). Left to dash.js: a live refresh that did not parse or load (the next
  may), the clock sync, a subtitle. FastStream's own segment loader reports a dead segment itself
  (`DashLoader`, after three tries). The seek preview, with no client to rebuild it, gives dash.js's
  decode recovery 5 tries instead of a million.

**Invariants.** A save's downloads (priority -1) are never cancelled or held by a yield; a
player's own playback requests are never held unless it is paused and yielding. Yield is
re-evaluated on each peer message and on the client's tick, play, pause, seek and
visibilitychange. A scrub sends the same state at most every 250 ms.

## Players in several tabs take turns

The owner's question: with FastStream loading videos in several tabs, how does the tab he looks
at get its video first, and when do the others load - one after the other, or all at once?

**What it was.** A player in a background tab stepped aside only while a watched one was short
of video (under 10 s ahead: `PlayerPeers.shouldYield`, above). Past that every player downloaded
its whole video ahead at once, on up to six connections each. Measured with the benchmark below:
three players paused in background tabs and one playing in front, each video on a host of its
own, all on one 8 Mbit/s line, 90 s of video at 2.1 Mbit/s each. The one in front had its first
10 s as fast as alone, and then a quarter of the line: its whole video after 66 s, where 24 s is
what the line gives one player.

**On one host Firefox does it already.** The same run with all four videos on one host: the
player in front had its whole video after 29.5 s on main as well. Firefox gives the active tab's
requests its six connections to a host before the other tabs'; the background players' requests
waited in Firefox's queue. Tabs on different sites (different hosts) get nothing of that, and
those are what the turns are for; the benchmark and the e2e spec give each tab a host of its own
for that reason (`BENCH_TABS_HOSTS=same` puts them on one).

**The rule** (`network/PlayerTurns.mjs`, pure; `PlayerPeers.shouldWait`;
`DownloadManager.setWaiting`):

- A player the user can see never waits.
- One in a background tab waits while a player that goes before it still downloads and does not
  leave room. The order: visible ones, then one that plays unseen (music in a background tab),
  then the rest - the one seen last first (the tab just left is the likeliest to be come back
  to), and of those never seen the oldest. The order is total (rank, seen, born, id), so of the
  players that want the network the first never waits: no deadlock, and a fast-check property
  says so for any set of players.
- A player leaves room when its line is fast: it downloads at 4 times the rate its video plays
  at, or more (`JOIN_FACTOR`); the next one then downloads beside it, until the first is down to
  2 times (`LEAVE_FACTOR`: the gap keeps them from starting and stopping). A visible player asks
  twice as much before it shares (`SEEN_FACTOR`). So on a fast line all download at once, on a
  slow one in turns, with no setting and no site list: each player measures its own speed (the
  bytes it received over the last 5 s) and its video's rate (measured from what it downloaded,
  else the level's bitrate) and tells the others.
- A player whose server limits each connection (the speed test's verdict, `perConnection`)
  leaves room for players on other hosts: its speed is the server's, not the line's. On the same
  host they share Firefox's six connections and still take turns. Only the finished test's verdict counts
  (`DownloadManager.limitedPerConnection`): one gain early in the test set `perConnection`, a flat
  round after it took it back, and a background tab told in between started segments ahead on a
  slow line (tab-turns.e2e.mjs on CI, 2026-11-16: 6, 7 and 8 again and a new 9 in 3 ms; Codex
  found it, 2026-11-17).
- "Still downloads" (`wants`) ends when the player has its video, its RAM share is full, the
  user paused its downloads or set the speed limit to 0, it is offline or waits for a click, and
  when nothing arrived for 15 s though something should have (`STUCK_MS`: a dead server). A live
  stream never counts: it takes what its server makes. A save is never held back.
- Waiting is soft: the downloads already running finish, no new ones ahead start, new requests
  go out `'low'`, and what the player's own playback asks for goes as always. Nothing is
  cancelled, so a wait that ends a second later cost nothing. Stepping aside for a watched player
  that is short of video stays the hard rule (it cancels).
- A hidden page's timers run late, so a player decides when a peer's message arrives
  (`receive` calls `onChange` when its answer changed) and when one of its downloads finishes
  (`DownloadManager.onDownloaderFinished` tells the client), not only on its tick.

**Who counts as short of video** (`PlayerPeers.needy`) had four holes, each of which stopped
every background player for as long as the tab in front stayed as it was: a live stream (never
10 s ahead of its edge: now only while it buffers or has under 3 s), a looping clip shorter than
10 s and the last seconds of any video (all there is to have is ahead: `room`), and a video whose
server stopped answering (`isStuck`). `PlayerTurns.test.mjs` has each.

**Measured** (`node tools/bench-ab.mjs --scenarios tabs --rate 8`, 7 rounds, main against this):

| | main | turns |
|---|---:|---:|
| the player in front has its whole video | 66.1 s | 29.6 s |
| all four players have theirs | 109.1 s | 92.3 s |
| seconds ahead in front, 10 s in | 18.8 s | 19.1 s |
| first frame in front, from its first request for the video | 1.17 s | 1.08 s |

Each of the first, second and fourth in 7 rounds of 7 (p < 0.001). All four have their videos
sooner as well; why was not looked into.

That it is the turns, and nothing else on the branch: main against the branch as it was before
them, the same benchmark, 3 rounds: 64.0 s and 63.6 s in front, 109.9 s and 110.0 s for all four.
And on a fast line nothing changes, since everyone downloads at once there (`--rate 40`, 5
rounds): 6.5 s and 6.5 s in front, 18.3 s and 18.2 s for all four.

**The page's own start is not in these numbers, and cannot be compared in this benchmark.** A
new tab's "player modules ready" came in two speeds, about 0.25 s and 0.6 s, by the Firefox
session and the server a build was given, not by the build: main had 0.25 s in every round of the
7-round run and 0.6 s in every round of the 3-round run after it; the branch had 0.6 s in the
first and 0.28 s on the fast line, where main had 0.57 s; two copies of main gave 0.36 to 0.69 s.
Counted from the navigation, the first frame in front therefore read 0.27 s later for the branch
in the first run of this benchmark, 7 rounds of 7. It is counted from the page's first request
for its video now (`tabsFirstFrame`), the page's start is reported beside it
(`tabsModules`), and that measure's floor is 0.5 s, above the distance of the two speeds. What
makes the two speeds was not found (the page's modules come from the benchmark's own server, not
over the slow line).

Tests: `PlayerTurns.test.mjs` (the rule, its properties, the peers' side),
`DownloadManager.test.mjs` (a wait cancels nothing; `received`), and in a real Firefox
`tests/e2e/specs/tab-turns.e2e.mjs`: two tabs, two hosts, one 6 Mbit/s line; the background tab
asks for nothing while the one in front still has segments to ask for, and gets its video after.

**Sites that buffer at different speeds** (the owner's other question: one buffering system, or
one per site?). There is one already, and it adapts by measuring, not by site: every player
starts with three connections, tries six, and keeps what was faster (`DownloadManager`'s speed
test); a server that limits each connection is recognised and then gets all six; a server that
answers 429 or 503 is slowed down; under 10 s ahead the next seconds come first on two
connections (`PlayheadFirst`). What differs between sites is the server: its speed per
connection, how many it allows, how large its segments are, and whether the file can be asked
for in ranges at all. A list of sites with settings of their own would have to be kept up by
hand and is what the "no site-specific code" rule keeps out. What a measurement could still add
is remembering a host's verdict for the next video from it (it is measured again for each video
now, which costs the first seconds on three connections): a behaviour change, asked of the owner.

## The report button

"Report" stands beside a red message about the video (`StatusTypes.ERROR`, and the failed parts' button) and opens a new GitHub
issue, filled in (`ProblemReport.mjs`; the owner's wish with #1098, 2026-12-25). His conditions: nothing is collected or sent by
itself, the user decides each time, and it stays light.

- **One click, then GitHub's own form**: the user reads, changes and submits it there. A token to post it from the add-on could
  be read out of the add-on by anyone, and an address can bring no attached file, so the log is in the issue, folded in.
- **`ProblemLog`** holds the last 80 events of the video in memory (`client.problemLog`): its source, play and pause, each failed
  download with its reason (`describeLoadError`, the page's answer too), player errors, the red messages. The same event again
  only counts. Another video starts it anew, once the last one's player is gone (a save can hold that up); the next stream tried
  for the same video goes on in it. A download's failure is noted before its player hears of it (`StandardDownloader.fail`): one
  that gives up stops every downloader, and the last reason was lost.
- **What is known at the click** goes in (`problemReport`): another video may play by the time the background names the page.
- **Addresses**: of the page its host and path, of everything else the host only. A query, a login or the add-on's id is cut from
  every text (`clean`), up to the next space: brackets and quotes can be part of an address.
- **7,500 characters at most**, as GitHub refuses an address past about 8,000: the oldest lines go first.
- Not beside the notices of a save, a screenshot or mpv: they are gone after 2 to 6 s.
- **Up to 1100 px it stands above the bar, at the right edge**: with every button a page can bring, the bar has no room left for
  it and it lay on the link button (seen at 760 px). `failed-load.e2e.mjs` measures seven widths, 520 to 1920 px, with every
  button shown.
- The list of sites where autoplay got stuck (in the options, removed 2026-11-27) was another thing: it kept a list
  on the disk, and nobody but the owner used it.

## Loading through the page

abyss.to's player (abyssplayer.com, embedded as an iframe) played in the page and never in
FastStream. The video's address (`https://player.abyssplayer.com/#mp4/<video>/<quality>`) is
answered only by the page's service worker, which reads the part after `#`. Anywhere else it is
the player's HTML ("Video not found"). FastStream's player loads from its extension page: no
service worker of the page, none of the page's cookies as they are now, and only approximations of
the page's Referer and Origin (header rules). Upstream closed the same report as not planned
(Andrews54757/FastStream#386).

What changed, for every site (no site's name in the code). FastStream's own player still plays.
Only where its bytes come from changes, and only after FastStream's own request was refused:

- **`page-fetch.js`** (content script, every frame): in Manifest V3 a content script's `fetch()`
  is the page's own request. Measured, Firefox 160: it goes through the page's service worker,
  carries the page's cookies, Referer and Origin, works cross-origin under the host permission,
  and is answered 206 for a range. It serves a port named `faststream-page-fetch`, only to this
  extension (the sender's id and extension URL are checked), and streams each answer back: head,
  pieces, done or error. Requests can be aborted one by one, and closing the port stops all of
  them. A request may name only `Range`, `Accept` and `If-Range`. A Response's URL drops the
  fragment; the head keeps the request's own address unless it was redirected. `content.fetch`
  (MV2 only) is not used, and the page's own functions are not touched.
  It asks with the page's cookies (`credentials: 'include'`). Another site that answers
  `Access-Control-Allow-Origin: *`, as video hosts do, allows no request with credentials, and
  Firefox rejects its answer: fetch fails with "NetworkError when attempting to fetch resource"
  (measured 2026-12-11, Firefox 162; the server had answered 200). So a refused request asked
  through the page failed on most video hosts. The script now asks such a site again without
  cookies, as the page's own player asks it, and goes without them to that site for the frame's
  life once that answer was ok (`tests/unit/pageFetchScript.test.mjs`). Its own site is asked
  with cookies only.
- **`PageFetchRelay.mjs`** (background): the player in a page's iframe has **no `chrome.tabs`**
  (measured: undefined there). It opens `runtime.connect({name: 'faststream-page-fetch-relay:<frameId>'})`,
  and the background joins it to `tabs.connect` into that frame of the sender's own tab, never
  another tab. Either side closing closes both. A player whose port broke (an event page that
  went idle, a page that navigated) connects again at its next request. The same holds for
  opening a web page (2026-11-13): `EnvUtils.openExternalURL` called `chrome.tabs`, so in a
  framed player the subtitle search's "open it on OpenSubtitles", the error dialog's "send
  report" and the settings page's report and update buttons (the settings page is an iframe in
  the player, without `chrome.tabs` too) did nothing. Without `chrome.tabs` it asks the
  background (`OPEN_EXTERNAL_URL`), as the VPN button does. Only FastStream's own pages may send
  it (`MessageSenders`); the background opens only for the player page and the settings page
  (matched by their exact address, not by its start) and only an http or https address
  (`tabs.create` also opens the extension's own pages), and it creates the tab with no opener,
  as the player's own call does, so it takes no MPV mode from the page's tab. The settings page's two
  buttons go through `openExternalURL` since then (the report button used `window.open`, the
  update banner `chrome.tabs.create`). `backgroundRobustness.test.mjs`, `EnvUtils.test.mjs`.
- **`PageFetch.mjs`** (player): the channel and the routes. `FastStreamClient.setSourceInternal`
  points it at the frame the source came from (`VideoSource.pageFrameId`, else the player's page
  from `acceptPlayer`'s `tabId`/`pageFrameId`). A player that is its tab's page itself gets none:
  it also lists other tabs' streams. **A port message's `Uint8Array` is another realm's**
  (measured: `[object Uint8Array]`, `instanceof Uint8Array` false), and a first version dropped
  every piece: the body was empty, and mp4box never found the movie. Pieces are taken by
  `ArrayBuffer.isView` and copied into the player's own realm.
- **`FetchLoader`**, the one loader of HLS (playlists and fragments), DASH, MP4 and saving, tries
  a request once more through the page when FastStream's own is refused: 401, 403, 404, 410, or
  a web page where media was asked for (`isRefusal`). The page's answer is taken when it is 2xx
  and no web page, for a playlist too: a site's "not found" page or an app's fallback page in
  place of a refused playlist would hide the 403 that the link's renewal (FreshLink) waits for.
  A host whose **media** the page could load goes through the page from then on (by origin; a
  playlist alone proves less). Routes start empty for each source (another episode's links may
  load directly), and a routed host goes direct again as soon as the page fails it: page gone,
  network error, refusal, or a web page where media was asked for. A refusal then goes on to
  the link's renewal as before. With no page (a player on its own tab, the web build), nothing
  changes. Nor while Firefox VPN carries the page and the "proxy" permission is off
  (`PageFetchRelay`, "Firefox VPN" below): the page's request would go through the VPN. A server error, 429, 416 or a playlist answered as `text/html` is no refusal.
  **Where the page has loaded a host's media, its own failure is waited out** (2026-12-25, `PageFetch.proved`): a network error, a
  5xx or a 429 of the page's is tried again as any such answer. Before, the try after it went direct, got the refusal FastStream
  always gets there, and took it for final. The refusal is still told at once (`tellRefused`), for the link's renewal: a link that
  ran out can look the same, as a page sees a refusal without CORS as no answer. Measured (`page-fetch.e2e.mjs`), a worker's
  server away for 4 s: every part on its way failed for good ("parts of the video failed to download", as in #1098) and the
  connections went from 6 to 1, one for each failure; now none fails. abyss.to's worker holds a piece's failure against its video for 5 s (`chunk` addresses, read in its
  code; its `r2` addresses answer 502, which was waited out before too).
  (glm's review found the route-on-playlist, the routes kept across sources, and the head
  timeout that did not tell the page to stop.) A download that fails both ways keeps both
  causes (`stats.error.page`), and a range's error names them:
  `Range 2 failed to load (HTTP 403; through the page: The page did not answer)` (#732).
- **abyss.to's addresses** are `abysscdn.com/#mp4/r2/1/<size>/<size>/<quality>/h264?maxChunkSize=5242880`
  since about 2026-11-17. Measured then: 403 direct, 206 for each 1 MB range through the page.
- **How fast it loads (2026-12-25).** The worker loads 5 MB pieces, each once, one after the other for one request and side by side
  for requests of different pieces, and looks every 100 ms whether it can answer. Our 1 MB ranges side by side lie in one piece, so
  six connections are one or two at the CDN. Its own sample: 86-100 Mbit/s that way, the whole line, all from Cloudflare's cache.
  - Where the server limits each connection, that costs speed (simulated: such a worker, 1 MB/s a connection, 12 s): 10 MB, and
    26-27 MB with parallel ranges kept 8 MB apart.
  - Always keeping them apart made playback worse with a worker that passes each range on (a 26 Mbit/s film, 2 MB/s a
    connection: 13 s of 14 played, then 5-7 s, with 50 stalls), and with any worker on one shared line. So `RangeOrder` finds out:
    1. Neighbours asked for together that come one after the other, not at the same time: the page loads in pieces of its own.
    2. A trial: the next four ranges 6 MB apart. Not while short of video, unless one connection brings less than the video plays.
    3. Each about as fast as one was alone: apart for the rest of the video, on every connection, whatever the speed test found
       (its downloads shared one connection). Slower: side by side for good.
  - Two still run side by side at the playhead, and the gaps are filled once nothing farther is wanted
    (`DownloadScheduler.getNextForward`). Only for what comes through the page; segments of their own keep their order.
  - Simulated, 12 s, the 26 Mbit/s film, 16 Mbit/s a connection: 7.3 s played, 25 ranges and 94 stalls before; 8.7-9.5 s, 50 and
    41-50 after. One line of 40 Mbit/s: no trial. A light film, 8 Mbit/s a connection: 18 MB, then 27-29. One line of 16 Mbit/s:
    the trial says "together", as much loaded as before. A worker that passes ranges on: never tried.
- **After a seek the new place is playback's to ask for (2026-12-25, `PLAYBACK_ASKS_MS`).** It asks for an MP4's range from the
  keyframe on (`tailFrom`). Each download the seek cancelled started the next one ahead, which took that range from its start
  before playback asked, where a server limits each connection. Now nothing is downloaded ahead for 50 ms unless playback has asked.
  Not for HLS and DASH: a segment comes whole, so waiting only costs time.
- **#732 on the reporter's page (2026-11-17, 1.3.82.198).** Its "Voir 2" is abyss:
  - It plays, every range 206 through the page, also with the reporter's options (144p, 11 s
    ahead, download-all off).
  - Some videos have `#mp4/chunk/<n>/<size>/2097152/<quality>/h264` instead of `r2`: the file
    is in 2 MB pieces on the CDN. The page's service worker (`sw.import.v3.js`) answers both kinds
    from 5 MB ranges of the CDN.
  - A 416 asked directly for such an address is the site's own page refusing a range (the
    fragment never reaches a server), not the video.

  Its "Voir 1" is another hoster, HLS with segments named `seg_*.woff`:
  - Its CDN answers segment 0, asked for with no Range, with `206 bytes 0-4095/<size>`, to the
    page as well, and asked for the rest it sends those 4 KB again.
  - hls.js took the 4 KB as the segment, found no audio in it, made no audio SourceBuffer, and
    the next segment failed (`bufferAppendError` on the audio buffer).
  - The site's own player fails there too.
  - A FetchLoader change that asked for the rest of a short answer was built and dropped (the
    owner, 2026-11-17): from this CDN it only changed the error.
- **Detection** needed nothing new. Firefox tells add-ons nothing of an answer a service worker
  gives (webRequest fires `onBeforeRequest` only, Mozilla bugs 1626831 and 1817450), but
  content.js reports the file a page's `<video>` got (`loadedmetadata`, `LOADED_MEDIA` live) by
  its `currentSrc`, fragment and all, and the background takes it in as an MP4. A watch of
  unanswered media requests that asked the page about them (PageMedia) was built and dropped:
  the e2e found the video by the report first, every time.
- **`VideoSource.identifier`** (`URLUtils.mediaIdentifier`) keeps a fragment that is a path
  (`#mp4/<video>/<quality>`). On abyss every video has the same address, and without it each one
  resumed at the last one's time (measured in the e2e: the second video started at 122 s). Every
  other fragment is dropped as before (`#t=30`, `#hls`, `#.mp4`, `#autoplay`, `#/route`): the
  request for a file has no fragment and the page's element may have one, and the two must give
  the same identifier, or the remembered time and the buffer hand-over miss (glm's review; a
  first version kept every fragment but media fragments).

Saving uses the same loader (FetchLoader, through StandardDownloader), so it takes the same way
through the page (the owner's choice: saving allowed everywhere). Measured end to end since
2026-11-13 (`page-fetch.e2e.mjs`): a service-worker video and a current-cookie video, saved through
the Save button and the name prompt, are the film byte for byte (SHA-256), their far end asked
for through the page; a save cancelled at about a quarter says "Save cancelled!" with no
"failed, save what there is?" question, leaves no file, and the next save is whole. Two things
the first version of those tests ran into: a player takes over what the previous player of the
same video loaded (the save then asked for nothing, so each save test has a video of its own),
and Firefox's cache answered ranges an earlier test had loaded (the film is sent `no-store`).

Limits, known:

- **DIRECT** (Firefox's own `<video>` in FastStream's page: WebM and other files MSE can't take)
  loads by itself. A service-worker-only WebM does not play.
- **DRM** stays in the page's player (see "A copy-protected video stays in the page's player").
- **MPV mode** cannot hand mpv what only the page loads: mpv asks the server itself, got
  "Video not found", and its window opened and closed at once (his report, 2026-11-12). Since
  then the length's read (`StreamLengths`, which runs when a stream is detected) notes a file
  (MP4 or DIRECT) whose first answer is a 2xx `text/html` (`servesWebPage`; never a playlist or
  a manifest, which some servers send as `text/html`). `openInMpv` waits for that answer (up to
  `HlsQualitiesWaitMs`, alongside its other reads) and refuses such a file (`pageOnly`). The
  allowlist's MPV, the MPV key's play and the toolbar's MPV then put the tab over to
  FastStream's own player, as the toolbar's MPV -> On does (`MpvMode.playHereInstead`: On, not
  the user's Off), and that player says why (`tab.playerNotice`, a message key sent once with
  the sources; the player shows only keys it knows, as the page's iframe messager brings
  SOURCES too). On that page the On stands in for MPV (`tab.mpvStandInPage`): the toolbar
  cycle's next click is MPV -> Off (as On -> MPV it reloaded the page, was refused again and
  came back On, and Off was never reached: glm's review). The player's mpv button gets the
  reason as its answer. Passing the page's
  bytes on to mpv would need a local server in the helper (a new host version installed by
  hand, and a port on the PC): the owner chose this instead.
- **A stream built in the page's memory** (`blob:` from MediaSource) has no request to repeat.
  Its manifest or file, when FastStream finds that, plays instead.

Tests: `PageFetch.test.mjs` (channel and routes, another realm's pieces),
`PageFetchRelay.test.mjs`, `pageFetchScript.test.mjs` (the content script in a vm: senders,
headers, streaming, abort, the fragment), `backgroundPageFetch.test.mjs`, the "FetchLoader through
the page" block of `FetchLoader.test.mjs`, `URLUtils.mediaIdentifier`, and
`ext-specs/page-fetch.e2e.mjs` on the installed extension: a video only the page's service worker
serves (its id in the fragment, "Video not found" to anyone else), a video only the page's current
session cookie opens (renewed by its first answer), and a second worker video at the same address
in a cross-origin iframe, which starts from 0 and loads through that frame. Each plays, and the
first two seek to 120 s. Then the saves above: the worker's video and the cookie's video whole,
and a cancelled save followed by a whole one.

## Streams that hide what they are

Measured 2026-11-18 on 123moviesfree.net (vidsrc chain, five frames deep, hls.js 1.5.17 in the
last one). FastStream releases back to 1.3.82.175 never saw the stream; neither did mpv. The
hoster hides it three ways, all common among streaming hosters:

- **The playlist names no type.** `copperkettleandco.space/pl/<id>?token=<jwt>`, Content-Type
  `text/plain; charset=utf-8`, body `#EXTM3U ... #EXT-X-STREAM-INF`. Detection went by the
  address, the custom source patterns and the Content-Type only, so it was ignored.
  Fix: a blocking `onHeadersReceived` listener (types `xmlhttprequest` and `other` only) reads
  the first bytes of a 200 GET of any type but those no manifest comes as (`video/*`,
  `audio/*`, JSON, `application/mp4`, wasm, PDF, zip, event streams, multipart), at an address
  that names no segment or module (`.ts`, `.m4s`, `.mp4`, `.webm`, `.json` ...)
  (`worthSniffing`). First (#765) only `text/plain`, octet-stream and no type were read; widened
  the same day, as hosters also call a playlist `text/html` or an image, name it `.js` or
  `.png`, and serve an MPD as `application/xml` or `text/xml` from `/api/manifest?id=7`. A
  page's, script's or image's own load (type `main_frame`, `script`, `image`) is never read:
  only a player's fetch is. A non-manifest is let go at its first bytes (`<html`, `{`, `GIF8`).
  It uses Firefox's
  `webRequest.filterResponseData`: every byte is passed on unchanged, and the filter lets go as
  soon as the bytes tell (`ManifestSniffer.mjs`; at most 1 KB, 10 s for a trickle). HLS needs
  `#EXTM3U` and an `#EXT-X-` tag: an IPTV channel list or a Winamp `.m3u` starts with `#EXTM3U`
  too, and has none. DASH needs an `<MPD` root. The listener is registered before
  `requestAnswered`, so the request's headers are still there for the player. Firefox 160
  shows no permission prompt for `webRequestBlocking` or `webRequestFilterResponse` (checked
  with `ExtensionData.formatPermissionStrings`; `nativeMessaging` as the control shows its
  line), so the update installs without asking.
  Cost, measured 2026-11-18 (300 fetches in a row from a local page, three alternating runs of
  1.3.82.214 and this build): 2.31 -> 2.98 ms per fetch the listener skips, 2.85 -> 2.79 ms per
  fetch it reads; at most ~0.7 ms of the background's round trip per XHR/fetch, which Firefox
  needs a blocking listener for (a filter attached later misses the first bytes).
- **The files need the playlist address's key.** The playlists list `/pl/<id>/<hash>` and
  `/content/.../page-0.html` without `?token=`; the server answers 403 without it, 200 with it
  (curl, same Referer). The site's player adds it to every request. HLS has a way to say so
  (`EXT-X-DEFINE:QUERYPARAM`), which this hoster does not use. `StreamQuery.mjs`: once a file of
  the stream's own server is refused with 401/403 and lacks names of the stream address's query,
  it is asked again with them, and every later file of that server gets them before it is asked
  for. Only after a refusal, and only once a keyed retry was given the file: always adding them
  would break a server that signs each file's
  address itself (an S3 or Cloud Storage signed URL refuses parameters signed for another
  path). Never to another server: the key stays where the page sent it.
- **The segments are named `page-N.html` and called `text/html`**; their bytes start with
  `0x47`, MPEG-TS. FetchLoader took any `text/html` answer to a media request for a web page
  and asked the page for the file again, which also answered `text/html`: every segment was
  downloaded twice (230 extra 0.9 MB fetches in under two minutes). `refuses()` now reads the
  first bytes through a clone: a page starts with `<` after blanks and a byte order mark, and a
  refusal in words or JSON has only text bytes in its first 16; media has control bytes there.
- **The segments are pictures with the stream after them** (the same hoster chain, 2026-12-10).
  Each segment is named `.jpg`, sent as `image/jpeg`, and is a whole JPEG (139,162 bytes, `FFD8`
  to `FFD9`, Exif) followed by the transport stream, whose packets run from there to the file's
  end. The site's player cut the picture off; hls.js looks for the first packet only in the
  first 940 bytes (`TSDemuxer.syncOffset`), and FastStream's player failed with
  `fragParsingError`. A segment's postProcessor (`HLSFragmentRequester.segmentProcessor`, also
  for a segment HLSLoader downloads itself) now cuts it, after decrypting, to where its media
  starts (`SegmentUnwrap.unwrapSegment`, `ContainerSniff.mediaRun`): only when its first bytes are none of what hls.js
  reads (a TS packet within those 940 bytes, an MP4 box, ID3, ADTS or MPEG audio, AC-3,
  WebVTT), and only at a transport stream (whole packets; a tail under 188 bytes let be) or chain
  of fMP4 boxes that runs to the segment's end, so whatever came before it, a picture of any kind
  or other bytes. A transport stream starts at its PAT among its first 8 packets: a picture's
  last bytes hold a sync byte one packet early 1 time in 256. One pass over the segment, however
  many sync bytes it holds (a run's break is kept per place in a packet), and at most 2^20 box
  heads read: crafted segments of a few MB took minutes before (the reviews). The stored copy is the cut
  one: the player, a save and the seek preview get the same media. Measured on that hoster's
  real segment: the stream found at byte 139,162 in 2.6 ms; 8 MB holding no media is scanned
  in 44 ms. `wrappedSegments.test.mjs`; `hidden-streams.e2e.mjs` serves JPEG-wrapped segments.
  mpv reads such segments itself through ffmpeg; whether it plays them was not measured.
- **The segments are pictures with the stream inside them** (live-TV relays, 2026-12-10, read
  from the open-source proxies that unpack them for other players). Seen: a PNG whose pixels
  (unfiltered, all channels) hold an 8-byte marker, the gzip's length (32 bits, big-endian), then
  the gzipped transport stream, the rest of the picture black; the same with the raw stream after
  the marker; the stream gzipped behind a marker in a plain file; the stream in a WebP's `EXIF`
  chunk or a PNG chunk of its own. The markers differ between relays and change, so
  `SegmentUnwrap.unwrapSegment` names none: after the picture-then-stream case above it looks in
  each PNG chunk that is not the picture's (text chunks' text, `zTXt` inflated, `Exif\0\0` cut
  off), each RIFF chunk, the PNG's pixels (8 or 16 bits a sample, not interlaced), then the
  whole file. One budget per segment bounds a crafted one: 32 MB unpacked per stream, 64 MB in
  all, 24 gzip tries, 64 checks of media with its length before it (a PNG of ten chunks of gzip
  streams of 60 MB of zeros took over 5 s, now 0.5 s). In each it takes media that runs to the end or to filler (one byte repeated to
  the end: the picture after it); a gzip stream (`1f 8b 08`, at most 8 per part) with its length
  before it, or alone to the end or to filler; or media with its length before it and other
  bytes after (a transport stream's PAT among its first 8 packets: ffmpeg writes the SDT
  first). A PNG or RIFF file is never left as a segment, whatever its first bytes look
  like (a small one has a sync byte in its last 188 bytes by chance). Firefox's
  `DecompressionStream` gives nothing at all when bytes follow a gzip's end ("Unexpected input
  after the end of stream", measured on 162 with 5,000 zeros after it): a stream with no
  length before it is tried to the filler's start plus 0-8 bytes, as its own last 8 (CRC and
  length) may equal the filler. Zstandard, which a proxy also unpacks, is left out: Firefox's
  `DecompressionStream` has no `zstd` (TypeError on 162; gzip, deflate and brotli it has). Measured (Node): a 1 MB stream gzipped into a 1024-pixel
  wide PNG in 16-28 ms; the real JPEG-wrapped segment in 1.6 ms; 8 MB holding no media in 45 ms.
  `wrappedSegments.test.mjs` builds each shape (the PNGs' rows filtered with all five filters);
  `hidden-streams.e2e.mjs` plays gzip-in-pixels PNG segments in Firefox, and fails on 1.3.82.277.

**A subtitle file at a download address (2026-12-25).** On a film page the owner named, the player draws its
subtitles itself: no `<track>`, no text track on its `<video>`. Its menu is a JSON list from a subtitle
API (40 languages), and only the one picked is asked for, from an address that names no type
(`/download/subencoding-utf8/.../file/1957543328`), sent as `application/force-download`; only
`Content-Disposition: attachment; filename="....srt"` says what it is. `classifyResponse` went by the address and the
Content-Type and dropped it. Where both tell nothing it now takes the server's name for the file (`fileNameOf`,
RFC 6266's two forms), and the track is listed under that name: the address's last part was "1957543328". Only for a
player's fetch or a `<track>` (`xmlhttprequest`, `media`): an image, a script or a file the user saves can carry such a
name too, and the add-on fetches what it lists with more rights than the page has. `text/vtt`
at such an address is left out on purpose: seek-bar thumbnails and an HLS stream's subtitle pieces come as that too.
The list itself, before a subtitle is picked, is in the state of a React component around the `<video>` ("The subtitles
a page's own player offers"): 36 files of an API that counts downloads (its answer: `download-quota: 200`), so not all
of them are read.
`StreamDetection.test.mjs`, `page-subtitles.e2e.mjs` (a page with such a list and menu).

**Frames with no address of their own.** A player script often builds its frame itself: an
`<iframe>` without `src` that it writes into (`about:blank`), or one with `srcdoc`. Firefox
injects content scripts there only with `match_about_blank` (its schema: "about:blank and
about:srcdoc frames if your extension has access to its parent document"); without it the
background found the video's stream but had no content script in that frame to open the player
in ("Receiving end does not exist"). Set on the `<all_urls>` entry since 2026-11-18.
`match_origin_as_fallback` (also data: and blob: frames, sandboxed ones) is not set: Firefox
ignores `match_about_blank` when it is present, and no measured page needed it yet.
A frame a player script fills with `document.open()`/`document.write()` keeps its window, but
`document.open()` erases every listener on that window and its document, the content scripts'
too, and Firefox does not run them again (they ran in the first, empty document): the frame then
answered nothing and its player was never linked (the e2e's `/blank` case, measured). Content
scripts add window and document listeners through `PageListeners` (`page-listeners.js`, the first
of them), which adds them again when the document's element is replaced; a MutationObserver on
the document itself survives `document.open()`. Such a frame's page address (media it reports,
same-site checks) is that of the document it is in, which its requests name as their page; not
its base URL, which a `<base>` of the page's choosing sets (`http://127.0.0.1/` would pass the
local-page check). A sandboxed one keeps `about:srcdoc`, which gives no headers rather than
wrong ones. It is never left by redirect: `document.open()` gives an about:blank frame the
writer's address, so the check keeps how the frame started.
A frame given no address and then a page of the same site (Firefox may keep its window) runs
one content script and gets one player (e2e `/blank-then-page`). Ad scripts write such frames too
(IMA): a video there is now reachable like any other, and which video FastStream takes is decided
as before. Sniffing any type also reads the first chunk of a disguised hoster's segments
(`page-N.html` as text/html) while the page's own player plays them, one StreamFilter each until
its first bytes; FastStream's own player's requests are never sniffed (`frame.hasPlayer()`).
`tests/e2e/ext-specs/hidden-streams.e2e.mjs` drives all of the above on the installed extension;
against 1.3.82.215 the DASH, about:blank and srcdoc cases fail, the HLS one passes (#765).

mpv (0.42, ffmpeg's HLS demuxer) refuses the same playlist on its own: "Not detecting
m3u8/hls with non standard extension and non standard mime type". `--demuxer-lavf-format=hls`
gets past that, then the variant playlists are refused 403 for the missing key, which ffmpeg
never adds.

## Firefox VPN

Reported on a VOE page: "Failed to load video!" in the player and "could not open the stream"
in mpv, while the site's own player played. The cause was Firefox VPN (Firefox's built-in
"IP protection", 149+), not FastStream's downloads: with the VPN off, the same build played.

- **What Firefox does.** Its channel filter proxies a request only when the loading
  principal is http(s) (or a null principal): `IPPExceptionsManager.getPrincipalRule`
  returns EXCLUDED for every other scheme, moz-extension:// among them (Firefox 157,
  `toolkit/components/ipprotection`). So the page reaches the CDN through the VPN, and
  FastStream's player and background reach it from the user's own address.
- **Why the site refuses.** VOE ties the stream URL to the address that asked for the page:
  `…&i=63.245&asn=54113` with the VPN (Fastly's network), `i=95.91&asn=3209` without. The
  mpv host's debug log showed the VPN-bound URL handed to mpv, which asks from the user's
  address too.
- **The fix** (`chrome/background/VpnProxyMirror.mjs`): FastStream's own requests to a host go
  the way the page's latest request to it went. Measured in Firefox 157: webRequest's
  `details.proxyInfo` reports type, host, port, `proxyAuthorizationHeader` and
  `connectionIsolationKey` (not `masqueTemplate`), and `proxy.onRequest` applies to an
  extension's own requests. The VPN's servers are CONNECT proxies over TLS (Remote Settings'
  `vpn-serverlist` names no other protocol), so the copy is exact; a MASQUE proxy would not be
  copied. Firefox gives every proxied channel one `proxyInfo` (one token, one isolation key),
  so the newest seen on any page request is the one to use.
- **The tab's proxy is guessed only for Firefox VPN's** (a `proxyAuthorizationHeader` on
  every request; 2026-10-21). A host the page was not seen asking goes the way the tab's
  page went (`noteOwnRequest`); a proxy of the network settings or a PAC file applies to an
  extension's own requests by itself, chosen per host, and with a PAC file that sends the
  page through a proxy and an intranet CDN directly, FastStream's request to the CDN was
  forced through the page's proxy, which could not reach it. A host the page itself reached
  through a proxy is still copied, token or not: for that host a PAC file answers alike, and
  `firefox-vpn.e2e.mjs`'s VPN stand-in is a plain http proxy (Firefox sends the token only to
  an https one). The first version of this fix dropped every proxy without a token, and that
  spec failed. `tests/unit/VpnProxyMirror.test.mjs` fails without it.
- **The guess follows the video's frame, not the top page** (2026-11-23, for Firefox 160's
  per-tab rules and 161's site inclusions, read in Firefox 161's `IPPChannelFilter.shouldProxy`;
  the same in 162 and 163). Firefox decides by the *loading* document's site: a frame's own
  loads go by its site's rule, the frame's document by its embedder's, and moz-extension
  requests never go through the VPN, in every mode. 161 adds "always use the VPN" rules: with
  one, the VPN runs for those sites only (`MODE_INCLUSION`), even with its switch off. So with
  only the page's site included, a hoster's player in a frame loads its stream directly while
  the top page goes through the VPN. The old guess took the top page's way, reported such a
  stream as coming through the VPN (the "Play through Firefox VPN" button), and with the
  permission sent FastStream through the VPN while the frame went direct: a stream tied to
  the address that asked failed. Now the way of each frame a stream came from is kept
  (`sources`, at most 32 a page), and `guessFor` picks the frame: the player's own requests
  name it as their parent frame (the player sits in the video's frame), a status question by
  the stream's host, else the newest stream's frame. One slot per tab was not enough (glm's
  review): an advert's frame loading an mp4 directly took over the guess for the video
  playing. A host the player follows its frame to is that frame's from then on (glm's second
  pass): otherwise a direct fetch from another frame of the page, with the advert's frame
  newest, took the host off again. A frame's later loads keep its way current (a direct one only from its scripts,
  styles, images, fonts and media, since a direct fetch may be a content script's), the tab's
  next page starts over, and a subtitle file names no frame (a content script fetches those).
  Without a stream seen, the top page's way is the guess, as before. The "Continue without
  VPN" page's tab rule (160: every site in that tab; 163: only that site, until the tab
  leaves it) is one more case of the same rule. A tracker-only mode (`MODE_TRACKER`) exists
  in the code but nothing sets it outside Firefox's own tests (searched 2026-11-23).
- **Only where needed.** The proxy listener asks for the hosts FastStream fetches (a detected
  source, its own request; at most 200) and, while a player's page is on the VPN, for all
  `xmlhttprequest` and `media` requests of the player's tab (2026-12-12): the first request to a
  host nobody asked before (segments on a host of their own) went out directly until then, and a
  stream tied to the VPN's address refused it. A request of a tab goes by that tab's own page
  first: a host's entry may be another tab's, or left from the page before. A host goes off the
  list once its tab's page reaches it directly (the VPN off, or off for the site); a fetch, which
  may be a content script's, does not count, nor does another tab.
- **The VPN switched under a video** (2026-12-12, the owner's wish: no reload by hand). Reproduced
  with Firefox 162's own VPN code before the change: off to on, FastStream's requests changed over
  with the page's next request, the old link was refused, and the new link was asked for directly,
  so it was for the wrong address too: "Failed to load video!" at 0:00. On to off, FastStream
  stayed on the VPN for good, since an idle page asks for nothing. Now:
  1. *The way is asked for* (`VpnWay.mjs`). Firefox tells no extension of the switch. While a video
     plays or loads, the player asks every 5 s (`VPN_STATUS`), and the background has the stream's
     frame load an image from a name that cannot exist (`way-check.faststream.invalid`), reads that
     request's `proxyInfo` in the blocking `onBeforeRequest` and cancels it: nothing leaves
     Firefox, the VPN's server included (the e2e's server would log the tunnel). An image, not a
     fetch: a page whose policy names its servers (CSP `connect-src`) blocks a content script's
     fetch before webRequest sees it, while an image a content script makes passes the page's
     policy and still has the page as its loading principal (both measured). No page is asked
     without a sign of Firefox VPN (`mayMatter`). This also brings each new token: Firefox renews
     it in time, and an idle page's copy ran out before.
  2. *FastStream's requests follow at once*, the background's own too. A stream tied to no address
     plays on; nothing else happens.
  3. *Refused, the page is asked for a new link* (FreshLink), through the page's new way
     (`followPages`): no reload, the same second, the downloads kept. A page in a frame that goes
     another way than the player's, or an unknown one, is not asked: the background would show its
     site the address the VPN hides from it.
  4. *Else the page loads again by itself* (`RELOAD_PAGE`; `LinkRecovery.mjs`): many sites make the
     link with a script. The next player goes on at the same time, playing or paused, as after
     "next episode" (`continuationOptions.resume`; the same path, or the same length where the
     new link names another server).
  5. *Else a red message* whose click loads the page again: while a save runs, with another
     FastStream player in the tab (it may play, or save its video), within 10 s of the last reload
     by itself, or when the page does not say its way three times in a row. A player in
     a tab of its own says to open the video from its page again. Too soon, or with another
     player there, the page is asked for again every 5 s: what is downloaded plays on without
     another refusal, and nothing else would ask. Not after a save, whose file is still being
     written as it ends.
     The message brings the control bar up, which hides while a video plays, for 10 s, and for as
     long as the video stands still. Every error with a click is a red box, its whole text above
     the bar clickable too.

  A paused video's page is not loaded again until the user plays on: they may be writing a comment
  there. Switched back, the old link works again and the failed parts are asked for anew. The
  player knows that a link is stale because the background keeps the way each link was first asked
  for (`SourceFrames.links`, 32 a page; a hash of the link, since what is kept outlives the
  background and a link may open its video to whoever has it). Without the permission only a link made through the VPN
  can go stale. A request made within the first second after the switch may still go the old way,
  and come: it is no sign that the link works (`SwitchSettlesMs`). A refusal with no switch behind it (another VPN program, a link that ran out)
  gives no such sign: once nothing is left to play, the red message says that the site refuses the
  link, and nothing loads by itself. `classic-specs/firefox-vpn-switched.e2e.mjs` runs both
  directions for HLS and MP4 on a page with a strict policy.
- **The permission is the user's switch** (decided 2026-12-11). On, FastStream follows the page
  through the VPN (the mirror above). Off, FastStream does not use the VPN at all. Its player and
  background reach the video host directly, and a site that ties its stream to the VPN's address
  refuses that. The refused file is then not asked through the page (`page-fetch.js`, "Loading
  through the page" above) either. Firefox decides by the request's loading principal
  (`IPPChannelFilter.#principalForChannel`), and a content script's fetch has the page's, so the
  VPN would carry it as it carries the page. (An earlier version of this note said a content
  script's fetch always went direct, which was wrong.) From #962 until this change that route did
  carry such a stream without the permission, counted against the VPN's data, so switching the
  permission off changed almost nothing. The background relay checks every request before sending
  it to the page, including remembered media routes. It blocks the request when the current
  status says the frame or host uses Firefox VPN and the permission is off. A proxy of the
  network settings or a PAC file has no VPN token, so the page route stays open there, as it
  does where the page goes direct. Removing the proxy permission closes existing relays: the
  page aborts its requests and the player forgets remembered routes. Direct page relays can
  reopen and continue without the permission. `backgroundPageFetch.test.mjs` checks revocation,
  a stale permission reply, and a fresh request; `PageFetch.test.mjs` checks the player's cleanup.
  A stream not tied to the address plays directly and counts against nothing. Not
  gated: the subtitle files a page names in its `<track>` elements, which `content.js` reads
  with the page's own request (a few KB, as the site's own player loads them).
  `classic-specs/firefox-vpn-own-code.e2e.mjs` ran with Firefox 162's own VPN code: the stream
  tied to the VPN's address stops and the button shows. With the gate removed, the page plays it
  and the test fails.
- **The button.** "Play through Firefox VPN" shows only when the video failed
  (`VpnPrompt.checkFailure`, on a failed load or failed fragments) and its source came through
  the VPN. With the switch off, every stream tied to the VPN's address fails that way. A Firefox
  VPN proxy the mirror cannot copy (MASQUE; Firefox's server list names none today) gets the
  button too: the permission still opens the page route (the Claude API review; without it such
  a video failed with nothing offered). Until 2026-12-11 it showed for every source that came
  through the VPN, which led users to allow a permission that sent all of FastStream's downloads
  through the VPN's data. It sits at the player's top left, outside the control bar: inside
  `.fluid_controls_container` its `top` counted from the bar, and it covered the play button. A
  player in a page has no `chrome.permissions` (undefined there, measured), so the button opens
  `perms.html#proxy`; once granted, the page closes itself and the background sends
  `VPN_ALLOWED` to the tabs, and the player loads the source again.
- **The load error names the permission** (2026-12-12, #1043). It read "Failed to load video!
  (manifestLoadError (HTTP 404)) Turn FastStream off...", and the reporter took the missing
  permission for a bug, the button above it or not. Where the button is offered and the failure is a
  request's (`isNetworkFailure`), the error now says that FastStream needs the permission, and a
  click on it does what the button does (`VpnPrompt.explainFailure`). Not for a video Firefox
  cannot play (DRM, its sound, a decode error): the permission changes nothing there. The code
  (HTTP 404) stays in the console.
- **The download line ends in "Firefox VPN"** while the downloads go through it (2026-12-12, the
  owner's wish): "4C ↓17.7 Mbit/s 2.6% · 5 MB · Firefox VPN", so a user with limited VPN data sees
  when a video uses it (`VpnPrompt.downloadsThroughVpn`: the permission on, and the background
  would copy Firefox VPN's proxy for the source's host). Asked again every 5 s, since the
  permission or the VPN may go mid-video. Only Firefox's own VPN: another add-on's
  proxy has no such token, and a VPN of the system is invisible to an extension. Nothing shows once
  the video is buffered whole, or in direct mode, which has no download line.
- **When the VPN pauses** (#950, 2026-12-10; read and run in Firefox 162). At its monthly
  limit `IPPProxyManager` gets no new token (`QUOTA_EXCEEDED`), goes `paused` and asks in a
  dialog: "Continue without VPN" (pages go direct) or "Close all tabs". While paused, its
  channel filter holds the pages' new requests (`IPPChannelFilter.suspend`): none leaves with
  the old token. FastStream's requests keep the proxy and token they copied; whether Mozilla's
  servers refuse that token at once is not measured (no account at its limit), it ends at the
  latest when it expires. Refused, they were asked again about once a second while the video
  played on from its buffer only. Now `noteAnswer` (onHeadersReceived and onErrorOccurred, on
  FastStream's own request through a proxy with a token, the one it holds) drops that proxy,
  its hosts and ways when Firefox reports a proxy tunnel refusal (401, 403 or 407)
  (`NS_ERROR_PROXY_UNAUTHORIZED`, `_FORBIDDEN`, `_AUTHENTICATION_FAILED`: Firefox's
  `HttpProxyResponseToErrorCode`; Mozilla's proxies answer a refused token with 401,
  `IPPProxyManager`). Not 502 or 504: the VPN works, the site did not answer it (the
  subagent's review; the first version took every `NS_ERROR_PROXY_*`). A 407 response alone
  leaves the route in place: proxy metadata says which route Firefox used, but a forwarded
  response can come from the site. A plain HTTP stream may therefore stall until Firefox
  observes its page using a direct route. After a reported tunnel refusal, the next requests
  go direct: a stream not tied to the VPN's address plays on, and one that is goes on as after any
  switch (above); the refused token is not copied again while the page still shows it. Until
  2026-12-12 the tab was marked `stopped` by a 4xx to a direct request, and the player's button
  then read "Firefox VPN stopped: reload page". Without the permission nothing changes:
  FastStream's requests never went
  through the VPN. `classic-specs/firefox-vpn-own-code.e2e.mjs` runs Firefox's own VPN code with
  a test sign-in (`IPProtectionActivator.setAuthProvider`) and a server list naming a local
  server (`browser.ipProtection.override.serverlist`, read at startup); its site's names reach
  127.0.0.1 through `network.dns.localDomains` and are carried (the loopback rule reads the
  host name). `tests/e2e/ownVpn.mjs` holds that setup for both specs.
- **The ways outlive the background** (2026-12-12, #1043). Firefox unloads the idle event page after
  about 30 s, and a page asks for its stream once. FastStream switched on later recovers the
  page's streams (`recoverSources`), but the mirror had forgotten the VPN: without the permission a
  refused stream was asked through the page, so through the VPN, against the switch, and one the page
  could not load either failed without the button (both reproduced in Firefox 162 with
  `suspendBackground`; the reporter saw no button, whether for this reason is not known: the
  reporter's setup, FastStream starting by itself on a series page left out of the VPN whose video
  another site embeds, showed it in 1.3.82.282 too, on 2026-12-12, in every way tried: a redirected
  or nested stream, files from the cache after it, a service worker, a reload. The message now
  stands where the reporter looked, so the help no longer hangs on the button alone). The tabs'
  and frames' ways and their proxies are now kept in `storage.session` (key `vpnWays`, written at most
  every 200 ms and only when changed) and read at the start (`restore`); `VPN_STATUS` waits for that and
  for the permission. The token is not kept: a restored proxy counts as Firefox VPN's but is not copied
  until the page's next request brings the token. What is seen before the old ways are read wins.
- **Limits.** The proxy to copy lives in the background's memory: with the permission on, after an
  unload or a crash FastStream's requests go direct until the player next asks for the way (5 s
  while it plays). A plain http proxy gets no `Proxy-Authorization` from Firefox (only https proxies
  do, measured), which is why the e2e stand-in has no token.
- **mpv** cannot use Firefox VPN at all: it runs outside Firefox (confirmed by the user on
  1.3.82.67). So a stream whose page request went through the VPN - a proxy with a bearer
  token, as IPProtection's `pass.asBearerToken()` makes it - is not handed off
  (`openInMpv` in background.mjs, every hand-off path); the toolbar's "!" and the player's
  status line say to turn the VPN off for the site. Which hosts count follows the tab's
  private-window flag (the VPN can be on for private windows only). A proxy without a token
  (one set in Firefox's network settings) does not block mpv.
- **Tests.** `tests/unit/VpnProxyMirror.test.mjs`; `tests/e2e/ext-specs/firefox-vpn.e2e.mjs`
  (a helper add-on plays the VPN: page requests only, through a local proxy, to a host no DNS
  answers). With `proxyFor` disabled, its two playback tests fail.
- **What CI can and cannot see.** CI runs the stand-in above on every change: it catches a change
  to the WebExtension parts the mirror uses (`proxy.onRequest`, webRequest's `proxyInfo`), on the
  Beta and Stable runs too. `firefox-vpn-live.yml` runs the real VPN twice a week, signed in to a
  Mozilla account kept for it (`tests/e2e/vpn-specs`, docs/notes/workflows.md "Firefox VPN live
  check"): Mozilla's servers carry the page, its proxy is one the mirror can copy, and with the
  permission FastStream's own requests go through them and play. Only it sees a change on
  Mozilla's side, such as the servers moving to a proxy type FastStream cannot copy (Firefox 162
  already knows MASQUE). A change to which requests the VPN carries also reaches the owner
  through `firefox-api-watch.yml`, which reads the fixed bugs of Bugzilla's
  "Firefox: IP Protection" component about rules, modes, the proxy and add-ons (not its
  interface's) into the release's review issue.
- **A page on a local address is never carried** (Firefox 162, `IPPProxyableRuleProvider`: a
  loopback or local principal, and everything that page loads, goes direct; measured
  2026-12-10). A test of the real VPN needs a public site.

## A copy-protected video stays in the page's player

Found while testing upstream #456 (saving from vimeo.com/863362136 looped a part, 1.3.70): that
video is copy-protected now. FastStream took it over, its player loaded the manifest and sat at
readyState 0 behind "This video is copy-protected (DRM)…", where Vimeo's own player plays it.

- **What Vimeo sends** (Firefox 159, measured): a master playlist with no key at all, and
  variant and audio playlists with two keys each, both `METHOD=SAMPLE-AES-CTR`: Widevine
  (`KEYFORMAT="urn:uuid:edef8ba9-…"`, the PSSH as a `data:` URI) and PlayReady. The URL names
  `/drm/cenc,derivedv2,…/`, which the rule does not go by.
- **Where it is told.** The background already reads a stream's master and its first variant
  for the length (StreamLengths, `MAX_PLAYLIST_READS = 2`), so the variant's keys come with no
  request of their own. `StreamLength.hlsProtected` keeps the keys in force as hls.js does (one
  per KEYFORMAT until `METHOD=NONE`), and a segment plays when the identity key is one FastStream
  decrypts (`Decryptable.mjs`: AES-128, AES-256), which is the rule
  `HLSFragmentRequester.takeOverDecryption` goes by too: `HLSEncryptedPlaylists.test.mjs` runs
  both on the same playlists through hls.js's parser. One deliberate difference: a key format
  hls.js does not know, which it drops and plays as clear (still encrypted, it shows nothing).
  `EXT-X-SESSION-KEY` decides nothing: it may name a key no variant uses. DASH:
  `StreamLength.dashProtected`, every video adaptation set under ContentProtection (a clear one
  beside them plays).
- **What changes.** `hasVideoSource` (every in-page open: auto-enable, the toolbar's On, a
  stream found while on) opens no player when the stream the player would play is protected:
  that one, as main.mjs picks (the longest, `StreamPick.pick`), not any protected one, or a
  film's clear ad won the pick. It now waits for DASH manifests' reads too, as for HLS. The
  toolbar button shows "DRM" and why (`tab.protectedVideo`, cleared on a new page and at Off).
  `openInMpv` refuses a protected stream as it refuses a Firefox VPN one ("!" and the reason in
  the tooltip), after waiting for an unread manifest (`HlsQualitiesWaitMs`); the allowlist's MPV
  then sends the page's next stream neither (an ad's, or a piece of the film); since 2026-11-13
  the toolbar's MPV and a start by address neither (mpv.md, "One latch for every automatic
  hand-off"). A read sets the mark either way, and none for a URL forgotten while it was read
  (`noteProtection`).
- **Left as it was.** A stream the background could not tell (its variant's read failed, a key
  that comes later in a live playlist) still opens the player, which says DRM on hls.js's or
  dash.js's word (NEED_KEY), as before.
- **Live, 2026-10-28:** player.vimeo.com/video/863362136 kept Vimeo's player, badge "DRM";
  vimeo.com/22439234 (clear) was still taken over and played.

## Background: reasons behind the code

- **`LocalAddress.mjs`** - Local is told by the host alone, with no DNS lookup (that needs the
  `dns` permission), so a public name that resolves to a local address (`192.168.1.1.nip.io`)
  counts as public. 100.64/10 (carrier-grade NAT, Tailscale) counts as local.
  **A stream of the internet reads nothing in the local network** (`isLocalDetour`, 2026-12-12): a playlist, key,
  segment or XLink its manifest puts there fails without a request, in the player (`StandardDownloader.run`, and
  dash.js's own loader of low-latency segments), in the length reads (`StreamLengths`) and in mpv's playlists
  (`pageFetchIo`). The stream's own address decides, so a home server's stream plays as before, and so does a
  playlist the user opened from a file. Redirects are still followed, as CDNs send segments on with them: a page
  can send a request on to a local address the same way, and neither can read the answer.
- **`ManifestTypes.mjs`** - Many servers name a manifest only by its Content-Type, with no
  extension in the URL. Only manifest types are listed: a segment's type (`video/mp4`,
  `video/mp2t`) taken for the stream opens the player on a few seconds of it.
  `modeFromMediaType` returns null for audio (a notification sound, a podcast MP3) and for an
  HTML page (a hoster's "link expired" answer), which are no video.
- **`DownloadFilename.mjs`** - Firefox rejects a `downloads.download()` call whose filename
  holds a character it refuses (the colon in `clip@00:05.png`), and the user then sees nothing
  happen; every measured refusal is mapped to a close safe name.
- **`KeyShortcut.keyName`** - The typed character decides, as in Firefox's own key matching
  (the key labelled Z on a German layout is "Z"); when it is no Latin letter or digit
  (Shift+1's "!", a Cyrillic letter), the key's position stands in, as Firefox falls back to
  the Latin character.
- **`FreshLink.mjs`** - Firefox, on Back, gives a page's frame its old document from its cache
  without asking the server, however stale (measured, Firefox 158), and so the signed stream
  link it had; a page left for hours plays on until that link runs out. A hoster's every page
  load issues a new link for the same video (same host and path, new signature and issue time),
  so the page is fetched anew (`cache: 'no-store'`, with its site's cookies) and the link that
  kept most of the refused one's parameters is taken.
- **`StreamDetection.classifyResponse`** - A CORS preflight (OPTIONS, which Firefox shows
  add-ons) or a HEAD is never taken for the stream: its headers lack the page's own (a token),
  and the server refused the player. An HTML page is never a stream, whatever its address or
  query names (an embed page, a hoster's "expired" answer at `.../clip.mp4`). A stream named in
  a query counts only for a player's fetch or a page load: tracking pixels, scripts and beacons
  name the media they report on in their query.
- **`StreamDetection.isRedirect`** - A redirect is no stream, though its address may name one:
  taken for the stream, each request of the player went through the redirect without the page's
  Referer (refused by a CDN that checks it), and a link that ran out opened a player on the
  hoster's "expired" page.
- **`NetRequestRuleManager.addHeaderRule`** - `urlFilter` has no escape character: a `\` is a
  literal character to match (Firefox's CompiledUrlFilter), so escaping a `*` made the rule
  demand a backslash no URL has (an Akamai `acl=/*` token got no Referer). For headers such as
  the Referer the URL goes in unescaped: a `*`, `^` or `|` from it can only widen the match,
  and the rule is held to one tab, the extension's own requests and a few seconds. A `|` at the
  very end would anchor the end, so a `*` follows it. A Cookie or Authorization goes to that
  exact URL only (CodeRabbit's security scan, 2026-12-12): a `*` in a key's host name passes the
  URL parser and widened the rule to other sites. Its rule is an escaped, anchored,
  case-sensitive `regexFilter`, and a host that is no host name gets no rule (an underscore is
  allowed, as CDNs use it). Measured in Firefox 162: a 4 KB signed URL, a `#fragment` and a
  `^`/`|` in the query still get the cookie (`header-rules.e2e.mjs`). Rules whose removal
  failed three times are removed again in the same call that adds a new one, as the browser may
  still hold their ids.
- **`TabTracker.trimTracked`** - A page that is never left grew its frame's source and subtitle
  lists without end: an HLS or DASH player's pieces are detected one by one, thousands in an
  evening, and each went to every player tab. A list keeps at most `SameShapeLimit` files of
  one shape (the first stays, so the shape is still known as a stream's pieces) and
  `TrackedLimit` in all, files going before manifests.
- **`StreamLengths.lengthsOf`: a master's audio or subtitles playlist is a piece** (2026-12-10).
  A hoster's master listed an English subtitles rendition whose playlist is one WebVTT segment
  of `#EXTINF:99999.0` (28 h). The page's player asked for it after the master and the variant,
  it outranked the hour of video as the longest stream, and FastStream's player played it:
  `fragParsingError` on the WebVTT bytes. A playlist a master read before names in an
  `EXT-X-MEDIA` of `TYPE=AUDIO` or `SUBTITLES` now ranks as `PIECE_LENGTH` (in the player's pick
  and mpv's alike); its own read length is kept. `TYPE=VIDEO` (another camera) stays a video. Alone, before any master named it, it keeps the length it says.
  `StreamLengths.test.mjs`.
- **`TabHolder.requestHeaders`** - Kept per tab and not cleared by `reset()`: a request (a
  preload, 103 Early Hints) can be sent before its page named itself or before the reset on a
  new site, and answered after; a stream found without the Referer its CDN checks got a 403 in
  the player.
- **`TabHolder.noteHandedToPlayer`** - `sendSources` takes what it hands a player out of the
  frames, so a player loading again in its frame ("Reload Frame") asked again and got nothing;
  what it was handed is kept for that.
- **`TabHolder.forgetRemovedFrame`** - A page's FRAME_REMOVED can arrive after the next page in
  that frame named itself (the two race across a navigation). A known name that is not the
  frame's is that late message, and must not forget the new page's frame and streams.
- **Popup guard: removed 2026-11-27.** From 2026-09-12 the background closed a tab the page opened
  within 700 ms of a click into a player iframe (ad scripts open one from the top window's
  `blur`), behind the option "Block pop-ups right after a click on the player". Removed on
  Nawid's call: blocking ads is an ad blocker's job, and the README recommends uBlock Origin. The
  guard caught only that one moment, never a pop-up from a click elsewhere on the page, and a tab
  opened on purpose within it was closed without a word. Without it a page opens no more tabs
  than with its own player.
- **`background.mjs` `isTablessRequest`** - Requests of no tab (a service worker's, the
  background's own length reads) are not tracked: no tab event ever reset the holder of tab -1,
  which collected every such stream for the session and sent the growing list, with the
  requests' headers, to every player tab, private windows and containers included.
- **`background.mjs` `recoverFrameSources`** - A page's report of what it loaded is the page's
  to write: an internet page that named a local-network address in it had the length read and
  mpv ask that address, blind requests outside Firefox's own checks. A page on the local
  network still plays from it.
- **`background.mjs` `takeScrapedCaptions`** - content.js reads at most 64 MB of `<track>` text
  at a time but asks again for each new stream, so a page naming new track files each time had
  them all kept and copied to its players without end; past `ScrapedCaptionsKeptMax` the oldest
  readings go, the current answer's last.
- **`background.mjs` DOWNLOAD in a container** - The save tab opens in the playing tab's
  window: Firefox refuses a private tab's cookie store in a normal window (and a container's in
  a private one), and the save was answered null when the user had switched windows. Its player
  may never load or answer, so a timeout answers the caller; the download info is taken at
  once, as that timeout can end it while the player saves.
- **`background.mjs` DOWNLOAD, a cancelled Save As** - With Firefox set to ask where to save,
  the user cancelling its dialog rejected the download like a refusal: null, and the player said
  the screenshot or the save failed. It is answered false ("Download canceled by the user"); the
  screenshot takes back its "saving" note, the save says "Save cancelled" (its "Save complete"
  is shown before the file is handed to Firefox).
- **`background.mjs` `saveOption`** - An option the background changes itself (mpv's autoplay
  switch) is announced with UPDATE_OPTIONS, which an open options page hears; LOAD_OPTIONS
  reached only the background, and the page went on showing the old value and wrote it back at
  its next save.
- **Options page: the URL lists and the custom source patterns** - A line they cannot read (a
  regex that does not compile, a bare `~` or `-`, a tag alone, an unknown source type) was
  dropped without a word; the page names those lines under the field (`IgnoredLines.mjs`),
  numbered as the field shows them, when it loads and after each change.

## The background's questions to a frame have a time limit

A content script shares its page's event loop, so a page that never lets go of it never answers
`tabs.sendMessage`. Every question the background asks a frame goes through `askFrame`, which
answers `undefined` (as a frame without a content script does) after `FrameAnswerWaitMs`
(3 s). glm's review of 2026-11-16 found three that still waited with no limit, each holding a
player for good:

- `isPlayerParentProven`'s IS_PLAYER_OPENER: the player's PLAYER_LOADED was never answered, and
  the player never started. No answer is now no proof: no page's player, as when the page says no.
- `linkToParentFrame` (FRAME_LINK_RECEIVER, then FRAME_LINK_SENDER), awaited by `getPageFrame`
  in `acceptPlayer`: the same, for a page that is the player's parent. It now resolves after
  `FrameAnswerWaitMs`, and the introduction still goes on when the parent answers later.
- `cascadedFullscreen`: the player's fullscreen, windowed fullscreen and miniplayer requests.
  The first question waits `3 * FrameAnswerWaitMs`, because content.js answers a fullscreen
  request only once Firefox has entered it (`requestFullscreen`'s promise), after the
  transition. The windowed-fullscreen steps of the frames in between wait the usual time.

`backgroundJammedFrame.test.mjs` jams each one (an answer that never settles). All three
tests fail without the limits.

The same review's look at `content.js`:

- **Leaving windowed fullscreen keeps what the page wrote meanwhile.** Each element that holds
  the player gets its whole style attribute back (`undoFillScreenIframe`). A page whose
  framework drew such an element again while the player filled the screen lost that change.
  Now the old attribute goes back whole only when the attribute is still exactly what the fill
  set (`filled`). Otherwise it goes back property by property: what the fill set returns to
  what was there before, and what the page wrote stays. Test: `contentScript.test.mjs`, "keeps
  what the page wrote to it meanwhile".
- Not changed: the frame-link key posted with `'*'` reaches only the parent window, which owns
  the iframe anyway, so it can take nothing from it. A Shift-only shortcut cannot exist (Firefox
  asks for Ctrl or Alt), so `couldBeExtensionShortcut` has nothing to add.

## The background analyses and hostile subtitle files

What the review of 2026-11-16 left open. Each fix has a test that fails without it.

- **The analyses share one module**, `modules/analyzer/BackgroundAnalysis.mjs`: the status
  values, the start of the background player (`startBackgroundPlayer`: only the latest start
  keeps its player, an end before the load returned is no "running" player), the end rule and
  the error handling. Before, both analyzers had their own copy of the start, and the audio
  analyzer's lacked the end-while-loading guard the frame extractor got on 2026-10-13.
- **An analysis player's error ends its analysis as failed** (`failOnError`). The preview player
  had an ERROR handler; the analysis players had none, and an error (a link that expired, a
  manifest that failed) left the analysis "running" with a dead player. A start needs it idle,
  so that video's volume strip or seek previews never came. Tests: `backgroundAnalyzers.test.mjs`,
  "ends the analysis as failed on an error before its metadata ..." and "keeps no player that
  failed while it loaded", for both analyzers. An analysis player is destroyed once
  (`destroyPlayer`, which `failOnError`'s DESTROYED listener feeds): an error, a stop and a stale
  start can each reach the same player, and HLSPlayer's second `destroy()` hands `destroyVideo` a
  null video. An error after the player was destroyed ends nothing more (Claude's review of #715).
- **A short video is analysed to its end** (`coversVideo`): an analysis is done at all but the
  last 5 s, or the last tenth for a video under 50 s. With the 5 s alone, a video of 5 s or less
  was done at its first frame, and its strip stayed empty. A long video ends as before.
- **vtt.js decodes a cue's texts in one parse** (`unescapeAll`): a parse per text with an `&` let
  a cue of many short texts (`&a<i></i>` x 5000) parse a document for every one. Checked in
  Firefox against the old way, text by text, by `modules.e2e.mjs`. And a cue's region is found
  in a Map, not by a scan of every region: 40,000 regions and cues took 4.9 s, now 0.4 s
  (`vtt.test.mjs`, which compares the same file without region names on the same machine:
  a fixed 1.5 s limit failed on a slow CI runner, 2026-11-17). The unused `TEXTAREA_ELEMENT` is gone. All in `tools/verify-vtt.mjs`'s list
  and `docs/vendored-libraries.md`'s table, which had missed the DOMParser change.
- **Facebook: one manifest per scan stays.** glm read it as losing a second new video found in
  the same scan. On the page as recorded (live, 2026-11-15) the reels Facebook preloads sit under
  `viewer.lasso_blue_feed`, outside any `video` key, so they are never candidates; the one on
  screen is the one reported, which `customSiteScripts.test.mjs` pins. Reporting more would put
  preloaded videos into the sources. No page with two `video`-path manifests in one scan is
  known; if one turns up, the test gets that page's shape first.
- **The maintenance scan of the same day** found little else to remove. All 445 locale strings
  are used (the ones built at run time, `prefix + '_' + value`, checked against the enums they are
  built from; `options_general_vischangeaction_miniplayer` is live: only the web build drops that
  value). Every skipped unit test is a platform one that CI runs on the other OS. No test helper
  is unused. Every path the docs name exists or is written as history. One dead CSS rule went:
  fluidplayer's `.pseudo_fullscreen`, which nothing ever set (`vtt.test.mjs`'s #292 test tries
  every class the player has instead). Left as they are: 58 exports used only in their own file
  (removing `export` gains nothing).
- **The privacy policy against the code (same day).** Checking `docs/privacy-policy.md` line by
  line found one request it said never happens: dash.js's `initialize` adds its own time server,
  `https://time.akamai.com/?iso&ms`, after the `UTCTiming` sources of a live manifest, and asks it
  with its own `XMLHttpRequest` (not through DashLoader) when the manifest names none or none of
  them answers; the
  extension's CSP has no `connect-src`, so the request went out. `DashPlayer.setSource` now calls
  `clearDefaultUTCTimingSources()` after `initialize` (nothing in dash.js adds it again: only the
  first `initialize` does, and `reset` empties the list). Such a stream's clock then comes from the
  `Date` header dash.js recorded from the manifest's own response
  (`useManifestDateHeaderTimeSource`, no extra request), or the computer's. A manifest's own
  sources are still asked first. `dashTimeSource.test.mjs` runs the installed dash.js's
  MediaPlayer and fails without the call. The policy also lacked the optional `proxy` permission
  (VpnProxyMirror), the options page's problem list (host and path in `storage.local`), the two
  report buttons (a prefilled GitHub issue the user submits), and the same-site rule for a page
  request's cookies (`sourceHeadersFor`); all are in it now.

## A page loaded again keeps FastStream's player

The owner's report: FastStream is on, the page is loaded again, and sometimes the site's own
player stays - and playing it does not bring FastStream back.

**Cause.** The background opens the player about half a second after the page's first stream
request (`replaceDelay`). content.js then looks for the page's largest visible video and answers
`'no_video'` when there is none: a page whose own player is still starting has no video on the
screen yet, and neither has one whose video is below what the window shows. Which of the two a
reload makes more likely than a first load was not measured on a real site; both are covered.
Nothing tried again. Every later request was for a stream the background knew
already (`onSourceRecieved` returns for a known URL), and a play the user starts was heard only
in MPV mode.

**Now** (`background.mjs`: `noteOpenMissed`, `reopenMissed`, `reopenOnUserPlay`):

- An open that ended with no player (`'no_video'`, `'error'`) is tried again by itself 1, 2 and
  4 s later (`ReopenMissedTimes`).
- After that, a request of the page for a stream it already has tries again, at most every 2,
  4, 8 ... 60 s since the last try (a player that fetches a segment every few seconds would
  otherwise ask the page every time).
- A play the user starts in the page (content.js reports every trusted one: `MPV_USER_PLAY`)
  tries again at once, from the frame that played or the nearest frame above it that missed.
- A player the page itself took out again (`PLAYER_OPEN_GONE`, or its frame removed while the
  page stays) is not put back by the page's own requests - it would be taken out again - but a
  play the user starts does (`openGone`).
- Two more ways a page's player stayed after the event page had been unloaded and started
  again: a video file told by the page (`LOADED_MEDIA`) was dropped when the frame had not named
  itself to the new background yet; and a player accepted after its frame was forgotten (the
  page was asked whose it is meanwhile) left its page marked as opening for good.

Tests: `backgroundReloadTakeover.test.mjs` (fourteen cases), and in Firefox
`tests/e2e/ext-specs/reload-takes-over.e2e.mjs`: a page whose player has its video on the page
2.5 s late after a reload, and a video three screens down that the user scrolls to and plays.

## Content scripts: reasons behind the code

- **A video the user started plays on in FastStream's player, which takes the keyboard (2026-12-11).** His report
  (vinovo.to, a Video.js embed that fills its page): after his click on the page's play button FastStream took over,
  but its player stood paused at 0 and F did nothing until a click in it; the page kept the focus (`BODY`), so every
  key went to the page, whose player was hidden. Only an automatic continuation played on and took the keyboard
  (#449). `content.js` `userStartedTakeover` decides at the takeover, before anything is paused: the video was started
  by the user's press and plays, or the user pressed in its player (anywhere, for one that fills the page; not a key
  typed in a field) within Firefox's 5 s activation and it has not played and stopped since. Where the press that
  started a video went is kept (`userStartPresses`): a video a key typed in a field let start never counts, and a
  muted one (a preview a cookie banner's button let start) only when that press, or one now, was in its player
  (CodeRabbit). A press is kept with the elements above it at the press (`lastPress`, from `composedPath()`): a play
  button the page takes out on the press was still pressed in its player (CodeRabbit). Measured on vinovo: press at
  18 ms, FastStream's frame in at 643 ms, the page's `play()` only at 823 ms (Video.js plays once the file loaded), so
  "it plays" alone missed it. The background asks the player's page (`USER_STARTED_PLAYER`, once per player, while it
  collects the sources, only with sources to send) and sends `userStarted` with the first sources that frame gets: if
  the page loaded the frame again before they came, the player that gets them is the one showing that video, and it
  plays on. The player plays and, when it set that source, asks for the keyboard as a continuation does
  (`REQUEST_KEYBOARD`: not while the user types in the page, or in a frame the player is in, or the tab is hidden;
  the page sees a hoster's embed only as its frame, so each frame between the page and the player is asked too). A
  muted preview nobody pressed still opens paused. Not covered: a frame that may not go fullscreen, where the player takes the frame's place
  (`redirect`), still opens paused (DeepSeek review): no flag survives the navigation that a page could not forge, and
  F cannot go fullscreen there anyway. `user-started-takeover.e2e.mjs`, `backgroundUserStarted.test.mjs`,
  `contentUserStartedTakeover.test.mjs`.
- **`custom/bilibili_content.js` `loadDashTracks`** - Bilibili lists one quality in up to three
  codecs (H.264, HEVC, AV1) under one id (32 for 480p). Put in one AdaptationSet, the player saw
  one level per id, all of the set's first codec; where Firefox could not start that codec's
  decoder it reset the video about 125 times a second and never tried the others. So there is
  one set per codec, and each Representation id is unique in the manifest.
- **`custom/bilibili_content.js` `jsonObjectAt`** - The play info is cut at its own closing
  brace: a regex to the line's last `}` took the next statement along
  (`...};window.__INITIAL_STATE__={...}`) and stopped at a line break.
- **`custom/facebook_content.js` `manifestOf`** - A reel opened signed out has no playlist; its
  manifest is only in `videoDeliveryLegacyFields.dash_manifest_xml_string`. Without it only one
  of the separate files the page fetches played (the sound of the next preloaded reel).
- **Site scripts, address changes** - Bilibili and Facebook move to the next video without a
  page load, and a content script runs once per load. For ten seconds after the address changes,
  the script tags that were not there before are read each second; the ones read before are
  not read again, or the first video would come back under the new address. Each script keeps
  the manifests it reported: the background keeps every report as another source of the tab.
- **`episode-links.js`** - Before it, content.js knew only an English "next"/"next episode"
  link, the neighbour of this page's link in a list, and "Episode N" lists; a German "Nächste
  Folge", an icon link with only an `aria-label`, and the plain `.../episode-12` ->
  `.../episode-13` of most hosters went unseen.
- **`episode-links.js` `stripMarks`** - The marks are taken off both ends by a loop: a regex
  anchored at the end (`[…]+$`) took a second for 60,000 dashes inside a text, at every poll
  for the next episode.
- **`episode-links.js` `normalize`** - Lower-casing is the same in every locale, and Turkish
  i's become a plain i: in a Turkish Firefox "NEXT EPISODE" became "next epısode", and in any,
  "SONRAKİ BÖLÜM" got a combining dot. No phrase in the list has a dotless ı of its own.
- **`episode-links.js` `neighbourEpisodeUrls`** - The order tried: the number after an episode
  word (`episode-12`, `folge12`, `ep_12`), `S01E12`, `1x12`, an `ep=` in the query, then the
  path's last number (`/watch/12`). Only the number changes, so the series stays the same.
- **`episode-links.js` `seriesOf` / `inSeries`** - After a season's last episode, autoplay went
  to another series on an anime site. The series is the path up to its first season or episode
  segment (or up to the episode in a segment that names the show too); a sequel that only
  starts the same (`one-piece-2/...` beside `one-piece-episode-1000`) is another series.
- **`overlay-guard.js`** - The player is an iframe in the frame whose video it replaced, and
  each frame above sees it through the iframe of the frame below; whatever a site lays over its
  video (control bar, play button, "server" menu, ad layer) lay over the player, and on sites
  that embed their player in a full-page iframe the embedding page's bar stayed on top. While a
  player is up, each frame of its chain hides what it paints over the iframe it holds, and gives
  it back when the player goes (`releaseAll`) or the iframe does. An element counts as the
  player's when it is painted above the iframe and at least 80% of it lies inside the iframe's
  box, or it covers half of that box: a bar or a layer, not a page header overlapping the top
  edge. The box is the whole iframe's, on screen or not (by its visible part, a header over a
  player scrolled mostly away covered "half"). Hiding uses `visibility`, so the element keeps
  its box and is given back as soon as it no longer covers the player.
- **`overlay-guard.js` `isSiteDialog`** - A site's own dialog (sign-in, cookie consent,
  settings) covers the player as an ad layer does, but hidden, the user saw no dialog and
  clicks went through its backdrop. It is told by its role or by a focused field in it, never
  by a focused link or button: those keep the focus after a click, so an ad layer clicked once
  (or a click-to-play cover) stayed over the player for good.
- **`overlay-guard.js` `overlaysOf`** - Every element is looked at, not only the body's: ad
  layers are often put straight into `<html>`. A pick's ancestors go with it while they are
  painted above the iframe too; a layout wrapper under the player (that also holds the page's
  nav) stays. An element missing from `elementsFromPoint` (`pointer-events: none`, as a
  see-through veil holding a clickable ad) goes by its size.
- **`page-qualities.js` `toList`** - The list is dropped as soon as it passes `MAX_ENTRIES`: a
  page of 50,000 `<source>` elements had each compared with all before it, minutes on the
  page's main thread.
- **`content.js` `elementsChangedByFillscreen`** - A Map, as each element is looked up in it:
  an array took seconds on a page of 30,000 elements (a lookup per element, a splice per undo).
  What holds the player gets its whole style attribute back (property by property when the page
  wrote to it meanwhile); a hidden element only its `display`: its whole old attribute also put
  back the overlay guard's `visibility: hidden`, which the guard had given back meanwhile, and the
  element stayed hidden for good.
- **`content.js` `pendingPlayers` / `watchRemovalOf`** - A page that takes a player iframe out
  before its player links up (a re-render) runs nothing in it to say so, and the background kept
  that frame's player opening: no player opened there again until the page navigated. The
  shadow roots the iframe is in are observed too, as a web component that re-renders its own
  tree took the player out unseen. A player the page took out before or after it linked up gives
  its element back, its miniplayer and windowed fullscreen go, and its media are free again;
  otherwise the page's video paused itself on every play until FastStream was turned off.
- **`content.js` `episodeLinkAddress`** - The link's address is followed rather than clicked:
  hosters hang ad scripts on their links (a popup, the episode in a new tab), and the chain
  broke. A link meant for another frame (`_top`, `_parent`, a name, also by `<base target>`) and
  a button keep their click; one into a new tab (`<base target="_blank">`) opens here.
- **`content.js` `readEpisodeLinks`** - Only links within the page's own origin: the background
  opens one later in a tab nobody looks at, and a link to another site (an ad's) went there with
  the tab's cookies.
- **`content.js` `handlePlayerOpen`** - The video is found by its visibility, which can take a
  second (a background tab's IntersectionObserver); `PlayersEpoch` stops a player going in when
  `removePlayers` ran meanwhile (the page went to another address and was given back).
- **`content.js` `handlePlayerOpen` in a sandboxed frame** - Without `allow-same-origin` the player
  page inside has an origin of its own and no `chrome` (measured in Firefox 162): it stayed empty, in
  place of the site's video. Such a frame keeps its own player (2026-12-12).
- **`content.js` `RedirectingToPlayer`** - The frame sent to the player is not going away: the
  player loads in it and asks for the sources detected there, so the redirect's
  `beforeunload` sends no `FRAME_REMOVED`. It is a state, not a timer: an unload slower than
  the timer sent `FRAME_REMOVED` and the player got no sources. A second `beforeunload` is a
  leave of the page's own (the redirect was cancelled by a "Leave page?").
- **`content.js` beforeunload and `LeaveSettledMs`** - Firefox fires `beforeunload` for a
  navigation that then never happens (a download, a 204, a "Leave page?" answered no); the
  background forgot the page's frames and refused its later players as a gone page's, until a
  reload. A page still there `LeaveSettledMs` later names itself again and from then on reports
  its leave on `pagehide` too. The first report stays at `beforeunload`: the next page's own
  load can be its stream, detected before the old page's `pagehide`, and a frame still holding a
  player dropped it. Both messages carry the time they were sent: a background Firefox had unloaded
  gets the requests it missed first and the pages' messages after them (measured in Firefox 162 for
  #1043: a stream 9 ms before its page's name), and the reset at the name threw the new page's stream
  away, so a server picked after the background slept got no player. What was asked for after the
  page started stays (`FrameHolder.resetSelfAndChildren`).
  A page the back-forward cache gives back names itself again (`pageshow`),
  which gets back what the background had detected on it, and drops a page-media hold that may
  have ended while it was cached.
- **`content.js` `handleCaptionsScrape` / `httpRequest`** - The background opens the player only
  once the page's tracks are read, so a track request is given up after `HttpRequestStallMs`
  without a byte (before the headers or between pieces), not after a fixed total: a large
  track on a slow line still loads, up to `HttpRequestTimeoutMs` and the shared byte budget
  (a subtitle file is kilobytes, a typeset one a few megabytes). Past the budget a track is
  given up as a failed request, and a failed one gives its bytes back. All tracks are counted
  before any is asked for: a request that fails at once answered inside the loop, and the
  tracks after it were never asked for.
- **`content.js` `hideSoft` / `showSoft`** - The element's own inline values are kept in a
  WeakMap, not in its DOM (`data-old-width`): a page that changed the attribute could leave its
  element hidden for good. Every value is saved with its priority, including one equal to the
  hidden one (`overflow: hidden`, `margin: 0 !important`); a value the page set while its
  element was hidden is its newest wish and is kept. The hidden element also gets no flex share:
  on bilibili (`flex: 1 1 0%` in a column) it kept half the box. The page's own `transition`
  comes back with the element (it stayed `none !important` for good).
- **`content.js` `updateReplacedPlayer` stand-in** - Putting the page's element back into the
  page for every measurement (every resize) ran its observers and custom-element callbacks, and
  a `<video autoplay>` in it loaded again. An empty stand-in with the same tag and attributes is
  measured instead, once it measured as the element did; media, frames, images and custom
  elements never get one. The element is measured with its id, as `transferStyles` gave it to the
  iframe: without it, the page's `#id` rules no longer sized it, and from the second update on the
  player took the element's unstyled box. Updates run at most every 100 ms and once after the
  last call: changes skipped inside a burst (a sidebar sliding shut) were never made up.
- **`content.js` `PausedHolds`** - One WeakSet a player: a page that adds and drops media while
  the player is up (ads, previews on hover) had each kept alive with its buffers. A WeakSet, not
  WeakRefs: Firefox keeps an entry keyed by the content script's wrapper of a page element for
  as long as the element lives.
- **`content.js` `updateMiniPlayer`** - The miniplayer fits its share of the screen both ways: by
  the wider side alone, a portrait player came out 853 px high on a 1920x1080 screen.
- **`content.js` `startPagePlayer`** - Once per page: the background asks every 2 s, and a page
  whose player does not load at once was clicked again each time. One ask looks for the video at
  a time (a background tab answers visibility only every second or so; a second click paused
  the player). The video is not muted: when FastStream did not take its stream after all, the
  site's player stayed silent. A refused `play()` is tried again at the next ask.
- **`content.js` `boxVisibleRatio`** - A box placed absolutely or fixed escapes the clips between
  it and its containing block (for a fixed one a transform, a filter or containment, else the
  viewport), as CSS draws it. A frame made in a hidden tab has a 0x0 viewport at first: until its
  real one comes, what lies below and right of its top left corner counts. The clip is each
  box's border box.
- **`content.js` next episode** - `listsThisSeason` needs the previous episode, or two other
  episodes of the season, linked: a season's first episode has no previous, and one other link
  alone ("latest episode: 5") is no list. At a season's last episode, step 1b takes the next
  season's episode 1 where the page links it, its episode this one +1 where the site numbers on
  across seasons, else (where the page links the season or one of its episodes) this address with
  the season one on; a linked "continue watching" episode 5 is no first. A later episode of this
  season linked (a gap) is not a season's end. Step 3 leaves out links into a new tab: the next
  episode there broke the chain.
- **`content.js` `reportedVideoFiles`** - Firefox can play a file without a request the
  background sees (a file an earlier page of the site played, served from its cache), and on a
  site FastStream was already on for nothing asked the page, so the player never opened. Each
  video's file is reported once at `loadedmetadata`; a blob: URL is no file. A video in a shadow
  root not found yet is not heard (media events stay in their root); `loadedMedia` still finds it.
- **`content.js` `listenedRoots`** - Media events are not composed, so a play inside a shadow root
  never reached the document and the MPV shortcut ignored such players. The roots on the way to
  what was clicked get the listener at once, every root on the page at most every 2 s.

## Interface: reasons behind the code

- **Nothing fades or moves** (the owner: "I do not want delays or animations", 2026-10-13).
  `fluidplayer.css` sets every transition and animation in the player to 0 s, for everyone,
  not only for a system set to less motion: the controls had faded in over half a second,
  nearly invisible at first on a dark video. The rule stays for transitions added later and
  for the libraries' styles. The tools that closed a second after their last use (precise
  seek, the silence skipper, the subtitle syncer) close at once.
- **The seek preview shows no frame of another place** (`PreviewSeeks`, 2026-11-27; the owner:
  "show the wrong frame", after a quick move from one place to another). Every pointer move set
  the preview's time, and `updatePreview` showed the preview while the place was buffered, also
  while its element was still seeking there: the old place's frame showed at the new one until
  the new frame came, and each move's seek cancelled the last, so a sweep showed few frames.
  Now one seek runs at a time while the pointer moves on (the newest place next, at the
  element's `seeked`); after a jump (a step over 30 px on the bar) the new place is sought at
  once. A frame shows only at its own place, within 30 px of it, or during the same movement (a
  sweep's frames come a little behind the pointer); otherwise the preview is empty (its loading
  mark after 200 ms, as before). A seek counts only if the element itself went to the time (an
  MP4 preview can hold a place, `previewSeek`); one that has not ended after 1 s holds the
  pointer's place back no longer. Measured in headless Firefox on a 2-minute 1080p HLS stream
  with 4 s segments, served here: 12 moves a run (after 20 ms to 1 s on a place) and a 3-second
  sweep, 3 runs each. The old place's frame at the new one: 4 of 36 moves (87 ms in all) ->
  none; the old code hid the preview where the new place was not in the preview's buffer yet,
  most moves here, and showed the old frame where it was. The new place's frame after 88 -> 87
  ms; the sweep 6-8 -> 18-22 different frames. The cost: the last place's frame after the sweep
  233 -> 277 ms, as the seek running when the pointer stops ends first. Waiting only for a seek
  near the pointer (any farther seek at once) cancelled most seeks of a sweep again (13 frames,
  the preview shown 15 % of it). `previewSeeks.test.mjs`, `FastStreamClient.test.mjs`.
- **The seek preview shows a buffered place's keyframe at once** (`PreviewThumbnailer`, `PreviewThumbnails`,
  2026-11-27; the owner: a frame with near-zero delay over buffered video). The preview player needs about 90 ms
  for a new place even with its segment in the store: the segment goes through MSE, the element seeks and decodes
  from the keyframe to the place. With WebCodecs in headless Firefox 161 (1080p H.264, 4 s segments): a stored
  segment reads in 0.4 ms, Mediabunny demuxes its first keyframe in 1-4 ms, the keyframe decodes in 10-25 ms and
  scales to the box in 7 ms; decoding a whole 96-frame segment to reach an exact frame took ~370 ms, slower than
  the preview player, so the exact frame stays its job. In idle time, one at a time and 100 ms apart, the first
  keyframe of each downloaded segment (HLS TS and fMP4, DASH fMP4 and WebM: demuxed by Mediabunny with the level's
  init segment in front) or each downloaded keyframe of a progressive MP4 (its bytes from `MP4Player`'s sample
  table, `previewKeyframes`) is decoded by one `VideoDecoder` into an `ImageBitmap` the size of the box (178x100 at
  a pixel ratio of 1, 71 KB). The pointer's place goes first (when no picture is as near); then the keyframe
  farthest from every picture, until pictures are 8 px apart on the bar: a long video gets one picture per 8 px,
  not one per segment. At most 16 MB of pictures (4 MB with "Disk only"); over that the most crowded one goes. The
  decoder closes after 2 s with nothing to do; the pictures go with the source. A picture shows only within 30 px
  of the pointer (`PreviewSeeks`' rule) and while the preview's own frame is not nearer; the preview player still
  seeks, and its exact frame replaces the picture. No WebCodecs (Firefox for Android has no `VideoDecoder`), a
  codec the decoder refuses (`isConfigSupported`), a direct video, or three failures in a row: the preview as
  before.
  Measured on the 2-minute stream of the entry above (12 jumps a run and a 3-second sweep, 3 runs each, old ->
  new): a jump to a buffered place shows a frame after 89 -> 4 ms (median; p90 203 -> 6), its exact frame after 89
  -> 91.5 ms as before. The sweep shows 16-22 -> 28-37 different frames, something on screen 91 -> 100 % of it;
  after it the last place's picture in 6 ms, and its exact frame when the element's last seek ends, as before
  (273-448 -> 287-916 ms over 9 runs each; 423-448 -> 396-473 run back to back, and the traces show the same last
  seek in both; all pictures were built before the sweep). A place not downloaded yet (150 ms a segment): a frame
  after 267 -> 205 ms, the exact frame after 267 -> 274 ms (p90 380 -> 397): the keyframe decodes as the segment
  arrives, beside the preview's own append. No frame of another place in 72 jumps (one of 2 ms at a frame's edge in
  another series of 36, the old code had one of 1 ms). HLS fMP4, DASH fMP4 and WebM, and the progressive MP4: 30
  pictures each, a picture 1-8 ms after a jump, no wrong frame. 30 pictures: 2.1 MB, built in 3.5 s. Main playback
  of a 10-minute stream for 25 s with a sweep, 3 runs: no dropped frame in either (682-685 frames), Firefox CPU
  23.5-25.9 -> 25.3-28.0 s (about 1.8 s more, the 150 pictures built in the first 10 s).
  Not done: frames between keyframes. A short video with keyframes more than 60 px apart on the bar has places
  with no picture within 30 px; those wait for the preview player as before.
  `previewThumbnails.test.mjs`, `FastStreamClient.test.mjs`.
- **A status message the bar cuts short shows whole above it** (`StatusManager.updateFullText`, the owner,
  2026-11-22: "make sure that the message is always readable"). The status line is one line between the
  left and right buttons: in a player inside a page (640 px) the disk warning showed about a quarter of its
  text, and the rest only as a `title` tooltip, which shows late and never on touch. The whole text
  wraps above the bar for its reading time (60 ms a character, 4 to 15 s, never past the message's own
  time) when the message is new, and while the pointer is on it (a finger: its reading time after it
  lifts). New means a level that was empty, another type, or other words: the same message counting on
  (a save's percent, a countdown) does not show it again. Never by itself for the download line, which
  changes all the time. The bubble is in the control bar's box and fades with it; the `title` went, or the
  text showed twice. Checked in headless Firefox at 500, 640 and 1280 px; `statusFullText.test.mjs`.
- **The autoplay switch is always in the bar; the next button only with a next video**
  (the owner, 2026-10-11): with the switch tied to the next button, it was missing wherever no
  next link was found.
- **A press ends without its mouseup** (`PressTracker`): with the window switched during a hold,
  the mouseup went to the other window and the video played on at twice the speed until the
  next click (measured 2026-10-28); a tool's long press began reordering after the release.
- **The settings page loads after the first frame** (`OptionsWindow`, `loadFrameWhenIdle`):
  loaded with the player it held the first frame back by about 140 ms (`tools/bench-ab.mjs`,
  2026-11-13: 945 -> 808 ms, 7 of 7 rounds).
- **Mediabunny (1.6 MB) loads when a sound is added or measured** (`AddedSounds.mjs`, `AudioSyncer.mjs`,
  dynamic imports): imported with the player, it had to be read before the player's modules were ready, at every
  start (2026-12-04, `tools/bench-ab.mjs`, 7 of 7 rounds: MP4 first frame 756 -> 607 ms, HLS 1119 -> 996 ms,
  modules ready 420 -> 282 ms). The start's module graph went from 3.15 to 1.49 MB.
- **The player's module loads while the last player goes** (`PlayerLoader.load`, from
  `FastStreamClient.setSourceInternal`, 2026-12-06): the source's player module (hls.js's or
  dash.js's the most of it) was imported only after the reset of the player before it. It starts
  now, before the reset; a module that fails to load is left to `createPlayer`, which reports it
  as before. `tools/bench-ab.mjs`, 7 rounds, 6 Mbit/s, 100 ms: first frame MP4 1316 -> 925 ms,
  HLS 2164 -> 1607 ms (both 7 of 7, p < 0.001), modules ready 546 -> 251 and 673 -> 263 ms; DASH
  first frame 3611 -> 3692 ms (+81, within twice its spread: "same", p 0.026), its wake-ups and DOM
  changes slightly fewer; seeks the same. Main's modules were ready in about 260 ms in the runs
  just before, on the same machine, and 550-670 ms in this one: the gain is the larger the slower
  the module load (the audit's prototype, at about 260 ms: HLS first frame -118 ms).
- **The media keys and Windows' media overlay** (`MediaKeys`): without the player's Media
  Session, next and previous did nothing and the overlay showed only "FastStream".
- **A GIF from a video that taints the canvas** (another site's, played by the element) cannot
  be read back; recording stops and says so, or the loop played on at 4x.
- **A resumed video says so** (2026-11-21, `ui/PlaybackNotices.mjs`; the owner's choice). A video that starts where
  it was left ("Play videos from last watched position", on by default) says so for 5 s with the key that goes to the
  start (`player_resumed_key`): the silent jump read as a bug, and Undo seek cannot take it back.
  `PlaybackNotices.test.mjs`. Each notice has a status level of its own (`StatusTypes.WAIT`, `RESUMED`, over the
  download line and under the rest): on the shared `info` level one ended another's time. `InterfaceController.reset`
  takes both down with their video.
- **The subtitles button shows how many tracks its menu lists** (2026-12-12, `SubtitlesManager.updateButton`; the
  owner's choice). It replaced a text over the bar ("Subtitles available (2): press C to turn them on...", 8 s), which
  distracted. Every change of the list goes through `updateTrackList`, so the number counts the page's tracks and the
  user's own alike (a file, a drop, a link, OpenSubtitles, an archive), on or off, one found while the video plays
  too, and goes with the last one. The button's tooltip and name carry it as well ("Open subtitles menu (2)"), for a
  screen reader. A stream's own subtitle renditions are not read (below), so they are not counted.
  `subtitlesButtonCount.test.mjs`, `subtitle-load.e2e.mjs`.
- **The quality, sound and language buttons show how many choices their menus list** (2026-12-24, #1061, #1063;
  `WebUtils.setCount`), in the number, the tooltip and the button's name, from two on: one plays already, so a 1 says
  nothing (subtitles are off until chosen, so theirs shows from 1). Quality counts the menu's groups, one for each resolution and page's
  name for it, not the versions in one;
  sound counts the tracks of the language that plays, with the added sounds Firefox can play; language counts languages.
  `menuButtonCount.test.mjs`.
- **One colour theme, black** (2026-12-25, the owner's choice; `colors.css`): the eleven others and the setting are gone, and
  the settings page is black whatever the system prefers. A stored or imported `colorTheme` is dropped like any option the
  defaults do not have. Its copy in localStorage goes on the update (`BackgroundUtils.forgetRemovedSettings`), and that of a
  framed player, whose storage is the site's own, when it starts there.
- **The buttons used most have a colour each** (2026-12-25, the owner's wish): sources yellow, sound turquoise (it was a cyan
  too close to the subtitles' blue), subtitles blue, download green, MPV purple. The rest stays white: quality and speed show
  what they are by their text and icon, and with all of them coloured none stands out. Red is a failure only: the download
  button turns red with a "!" after a failed save, until it is clicked or the next video comes (`SaveManager.showSaveFailed`); the sign
  is for those who see red and green alike. The bar is darker behind the icons (85% from 20 px on), so that each has 3:1
  over a white picture too (`themeColors.test.mjs`).
- **The controls follow the player's size** (2026-12-25, the owner's choice from pictures; `--player-size`, `--bar-growth` and
  `--ui-scale` in `fluidplayer.css`): one line from small to 4K. The width counts, or what the height is the 9 of 16:9 to when
  that is less: a flat or very wide player gets no huge bar. Full screen adds 4 px to an icon: the size alone hardly tells it
  from a window as wide as the screen. CSS px hold Windows' scaling already. What a click on a button hits, in px
  (`controlSize.test.mjs`, `control-bar-width.e2e.mjs`):

  | Player's width | 480 | 640 | 960 | 1280 | 1920 | 2560 | 3840 | 1280 full (Full HD at 150%) | 1920 full | 2560 full |
  | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
  | up to 1.3.82.289 | 22 | 25 | 32 | 32 | 44 | 44 | 44 | 32 | 44 | 44 |
  | now | 32.6 | 34.4 | 38 | 41.6 | 48.8 | 56 | 70.4 | 46.4 | 53.6 | 60.8 |

  - Others, for comparison: WCAG 2.2 asks for 24 px (2.5.8), 44 at its highest level (2.5.5). YouTube's style sheet of
    November 2024: 36 in a small player, 48, 54 in a big one. Vidstack: 38, 42 in full screen. media-chrome: 44 at any size.
    Plyr: 32. mpv's uosc: 32, times 1.3 in full screen. mpv's own controls grow with the window.
  - `--bar-growth` is what an icon gains over 28 px. Whatever stands on the bar (menus, tools, pop-ups, subtitles at their
    default place, the fine timeline) adds it to its distance: a new one has to as well.
  - `--ui-scale` is the `zoom` of the menus, the windows (the settings with them), the messages and Report, and the dialogs'
    font size: 1.13 at 1280 px, 1.4 in full screen at 2560. A zoomed element's own px and vh are multiplied too, so its
    distance from the bar and its largest height are divided by it.
  - The menus' text grows less than the buttons, for a menu has to fit: 13 px at 640, 18 at 1280, 20 at 1920, 22 in full screen
    at 2560. One longer than the player is high scrolls.
  - A message cut short in the bar stands whole above it for its reading time, a failed video's reason as long as it stands,
    and its start in the bar goes meanwhile. The time is never cut by a message.
- **What has no room in the bar goes to the "more" menu** (`ToolManager.fitBar`, `GIVES_WAY`): the buttons keep their size, and
  those needed least leave first, the autoplay switch, the speed, the settings and so on. Some room stays for a message, whose
  start gives way next, then the volume and the subtitles, below about 310 px. Play, the time, "more" and fullscreen always
  stay. The saved order keeps their places. Up to 500 px three buttons were just hidden before. The open volume control takes
  the message's room, then the time's: the time goes whole, never over the next button.
  `control-bar-width.e2e.mjs`, `toolsGivingWay.test.mjs`.
- **TTML and DFXP subtitles** (`utils/TtmlSubtitles.mjs`, called by `SubtitleTrack.loadText`):
  one reader for both. A document whose root is `tt` (found by content, whatever the file is
  called: any namespace or prefix, so TTML1/2, IMSC text, EBU-TT, the 2006 DFXP namespaces and
  none) is parsed by the browser's own `DOMParser` and written out as WebVTT, so tracks, the
  sync tool, the T key, the appearance settings and the twin check (`SubtitleTrack.equals`) work
  as for every other format.
  - Timing: clock times (with fractions, or frames and sub-frames), offsets in h, m, s, ms, f and
    t, with `ttp:frameRate`, `frameRateMultiplier`, `subFrameRate` and `tickRate`; `begin`,
    `end` and `dur` (the earlier end counts), relative to the parent, `par` and `seq`
    containers, an element ending no later than its parent. Spans with times split their p into
    the cues each stretch shows. A p with no end lasts until the next later start (2 s for the
    last); one with no or unreadable times starts with its parent, and the console counts the
    unreadable expressions. One that ends before it begins is not shown (counted too).
  - Styling: italic, bold, underline and colour, set directly, through referenced styles (chains
    followed, loops cut), a region's styles, and inherited down body, div, p and span. Colours
    become WebVTT's colour classes, the only colours the player's cue renderer draws: yellow,
    cyan, lime, red, magenta and blue in any TTML notation; white stays the viewer's colour
    setting, black (unreadable on the subtitle background) and every other colour the inherited
    one. TTML2 ruby becomes WebVTT ruby. `xml:space="preserve"` keeps line feeds as breaks.
  - Not drawn: positions, regions' placement, `textAlign`, background colours, font families
    and sizes, `display`/`visibility`, animation (`set`), and IMSC image subtitles. The renderer
    places every format's cues the same way (it reads no cue settings, so ASS `\an` positions are
    not drawn either); doing that is a renderer change for all formats, not TTML's.
  - Refused, with the reason in the error: a document that is not well-formed XML (Firefox's
    parser message is shown), one declaring entities (TTML needs none; a billion-laughs document
    never reaches the parser), and one holding only images. The parser loads nothing a document
    names (an external DTD, a style sheet, XHTML elements); text is escaped into the cue, and
    elements other than span and br (metadata, foreign ones) are left out.
  - Also refused: a document that costs more than a subtitle file does (2026-11-19, found by glm
    and Codex reading the code). A paragraph is rendered once for every stretch its spans' times
    cut it into, each time over all its elements, and every stretch that shows text writes the
    paragraph's whole text again. Measured in Firefox 160, one paragraph of N one-second spans:
    1 000 in 0.17 s, 4 000 in 1.9 s, 16 000 (0.9 MB of file) in 31 s, in the player's page or,
    for subtitles handed to mpv, in the background page; with 2 000 characters before the spans,
    16 000 gave 32 MB of cues. The reader now counts its work where it is done and refuses past
    `MAX_WORK` (16 million, about two seconds on this PC), and counts the cue text it writes
    (`MAX_CUE_TEXT`, 16 MB). The costs are measured ones: a node looked at is 1 (0.12 µs for a
    span, 0.03 µs for a comment), a style applied 10 (1.1 µs: a span that names a style naming
    300 others applies 301), 64 characters of text 1 (0.8 ns each for white space); each name in
    a style attribute and each attribute of an element whose style is applied or that is shown
    is 1 as well (glm's second review: 200 000 names in a p's own style attribute beside 1 000
    spans went through in about 13 s before they were charged). A first form
    estimated the work as stretches times elements; glm and Codex showed what that misses, and
    measured, a 32 KB file of chained styles took 29 s through it (1.8 s to its refusal now),
    200 000 comments beside 500 spans 3.2 s (0.6 s). Every review found work the count did not
    know (a style's children looked through at each use, kept line breaks, long attribute
    values), so the count has a clock behind it: `MAX_READ_MS`, 5 s, looked at every 64th
    charge. Between two looks stands at most one pass over something of the file's size. A
    style with 400 000 children used by a p of 3 000 stretches ran past 30 s before and ends
    after 5 s. The clock makes that one refusal depend on the machine; the count does not, and
    it is the count that real files are measured against. For scale: a three-hour film of 1 800
    paragraphs with 18 timed words each is 1.5 million; 20 000 paragraphs of one span are
    0.3 million. Cue text is counted before a stretch joins the one before it, and one paragraph
    is written whole before it is counted (at most about 19 times the file: a styled line per
    two characters). Not done: rendering each span once and joining per stretch, which would
    make the work limit unnecessary but changes how every cue is built; a paragraph nested
    thousands of spans deep still ends in the browser's own "too much recursion".
  - A non-UTF-8 file is read in the encoding its XML declaration names (`decodeSubtitleBytes`,
    after a BOM and a server's charset).
  - On pages, `.ttml`, `.dfxp`, `application/ttml+xml` and DFXP's `application/ttaf+xml` count
    as subtitle files; a `.xml` address or an XML type does not (any XML API would), though a
    TTML `.xml` file added by hand is read. Subtitle tracks inside a stream (HLS, DASH `stpp`)
    are not read at all: hls.js's subtitles are off and dash.js's text is not used.
  - `subtitle-ttml.e2e.mjs` runs the reader in Firefox (the unit tests have no DOM):
    `TtmlSubtitles.test.mjs` covers times, rates, detection and colours.

- **A wait a setting causes is named** (2026-11-21, `ui/WaitNotice.mjs`). With "Target download
  speed" 0 or below the video's rate, or "Seconds to keep buffered ahead" 0 (and none kept ahead),
  the client downloads nothing ahead ("Disk only" where nothing goes to disk keeps 64 MB in RAM
  since 2026-11-22, and its message says to pick another mode to keep more ahead); only
  the players' own 10-30 s are buffered, and a short slowdown of the line stops the video. After
  2 s of waiting while playing, once per video, an info for 12 s names the setting
  (`player_wait_*`). Nothing for a live stream, with no such limit (a slow line), or while the
  downloads are paused (that message names the key). The speed limit is named only while the
  downloads reach 80% of it: the gate stops them only above it, so on a line slower than the limit
  the line is the cause. `WaitNotice.test.mjs`.
- **Autoplay of the next video is set in the player only** (the owner, 2026-11-23). The options
  page's checkbox is gone; the player's switch and Shift+A save `autoplayNext` through
  `OptionsStore.set`, which writes that one key over what is stored, so every open player and
  every new tab follow it. The countdown's stop (its cross) holds for its tab only: a
  sessionStorage `autoplayStopped` of "true", which `setOptions` reads before the saved setting,
  until the switch is used again in that tab. A key of its own: the `autoplayNext` the switch wrote
  before outlives an update in its tab, and would have held that tab against the saved setting. The countdown's length stays on the options page;
  MPV autoplay keeps its own checkbox, its only switch without mpv-config's button.
  `interfaceControllerAudit.test.mjs`, `player-controls.e2e.mjs`.
- **Short texts** (the owner, 2026-12-05: "faster to read and to understand"). A UI review rewrote the
  errors and confirms into sentences that also said how to recover; he chose, one by one, the
  short form: what failed, without the "!" ("Failed to save video", "Failed to load subtitles",
  "No OpenSubtitles downloads left. Resets in $1."). A confirm whose "Yes" was vague names its
  action on the button (`AlertPolyfill.confirm`'s third argument): "Save", "Save archive". No
  hint names a subtitle format: the player reads SubRip, WebVTT and TTML/DFXP (and YouTube's
  XML), not ASS files (only ASS tags inside SubRip cues).

## Utils, options, enums, dash2mp4: reasons behind the code

- **`EnvUtils.os`** - The system comes from `chrome.runtime.getPlatformInfo`: with
  `privacy.resistFingerprinting` on, `navigator.platform` says "Win32" on every system, and the
  mpv helper's Windows steps would show on Linux. `navigator.platform` serves only without a
  runtime (the web build, tests).
- **`WebUtils.getKeyString`** - A key that types nothing goes by `KeyboardEvent.key` ('ArrowLeft',
  'Home', 'Enter'), so the numpad's arrows, Home, PageUp, Delete and Enter fire their keys'
  bindings. Modifiers and 'Unidentified' keys go by position ('ShiftLeft'): 'Shift' alone would
  read as a modifier with no key. Control+Alt counts as AltGr only on Windows: on Linux and macOS
  it is a shortcut of its own, and their AltGr reports `AltGraph`.
- **`AlertPolyfill.mjs`** - `<dialog>` (`showModal`) and popover open in the top layer, so they
  show over a fullscreen player. They are children of `<body>`, not of the player, and stop their
  keys: the player's Escape handler cancels the key (which would keep a dialog open), and its
  keybinds would act on keys meant for the dialog. A dialog leaves the page the moment it closes,
  with no hide animation, so no invisible dialog stays over the page taking clicks. Texts go in as
  `textContent`: an error's message can quote markup.
- **`AlertPolyfill.errorReportURL`** - GitHub refuses a new-issue address past about 8 kB (414), so
  the stack and message are clipped by their encoded length (a character can take 9 bytes), after
  `toWellFormed`: `encodeURIComponent` throws on a lone surrogate. The `moz-extension://` id is
  taken out: it names the install, and the issue is public.
- **`Utils.migrateSizes`** - Options saved before the MB/GB picker hold the maximum size as a bare
  number meant as megabytes: a saved size below 1 MB is multiplied up, once (`sizesVersion`), and
  only from the value as saved, since a size below 1 MB chosen in the picker is meant. A size or
  speed limit of 0 saved then becomes -1 (no limit); 0 means "none" for a value chosen since.
- **`Utils.mergeOptions`** - A list option takes only a list of strings (an imported `null` broke
  the options page for good), and otherwise gets a copy of the default's list, so a caller that
  changes its list in place cannot change the defaults.
- **`Utils.measuredBitrate`** - Null until five fragments are downloaded: an MP4's ranges start on
  whole seconds, so on a high-bitrate file the first few share a second and last 0 s, which gives
  Infinity and a false "not enough storage" warning.
- **`Utils.downloadURL`** - Saves go through the background's `downloads.download`: Firefox does not
  download a blob: URL from a link click in a sandboxed iframe (blob URL partitioning, gecko's
  `BlobURLProtocolHandler.cpp`).
- **`options.mjs` limit fields** (`readLimit`, `showSize`, `saveWhileTyping`) - Speed and sizes are
  saved as bytes a second and bytes, -1 for no limit: an empty field is no limit and 0 is none,
  since users type 0 to turn a thing off. A comma is a decimal point, and a value is read to the
  three decimals the field shows, so what is saved is what it says. A field's change event comes
  only when it is left, so a field is also saved 400 ms after typing (else a value typed before
  the settings close is lost); it is written back only on a trusted change, never while typing,
  where it would fight the keys. An emptied or half-typed field ("1.", "-") is saved only when the
  field or the page is left. A size shows in GB only when three decimals hold it exactly, else in
  MB; after a change, in the unit the user picked.
- **`options.mjs` `saveOnLeavingPage`** - List fields are not saved while typing: half a line would
  be an entry of its own ("https://" in the auto-enable list would match every site).
- **`options.mjs` `ownSave`** - The store tells its listeners about the page's own saves too; a
  redraw then would rebuild the keybind rows (the box a key was just pressed in loses focus), move
  a number field's caret and undo a search, so the page skips the options it saved last.

## Settings in the cloud

"Import from cloud" and "Export to cloud" on the options page, below the file buttons
(`CloudSettings.mjs`, 2026-11-20), keep a copy of the settings in `storage.sync`, which Firefox
Sync takes to the user's other computers when Firefox is signed in to a Mozilla account with
"Add-ons" ticked in its Sync settings (about every 10 minutes; "Sync Now" at once). An add-on can
tell neither: a write succeeds without an account and stays on the computer, so the hint under
the buttons is always shown.

- **The same object as the file, the same way in.** The copy is what the file export writes
  (`settingsToExport` in options.mjs), and an import goes through the file import's code
  (`applyImportedSettings`: the migrations, numbers and menus held to the fields), and only after "Replace".
- **Lined up with the file buttons.** Both rows are a `.transfer-buttons` grid with the same two equal
  columns: import left, export right, four buttons of one size (measured in all 16 languages by
  `cloud-settings.e2e.mjs`). The icon, a sheet or a blue cloud, tells the rows apart, and the labels
  are worded alike ("Import from file", "Import from cloud"). The other order in the cloud row, as
  it was until 2026-12-13, put an export button under an import one.
- **Asked on the page, not with `window.confirm`.** The options page is embedded in about:addons
  (`open_in_tab: false`) and is a frame in the player, which sits in web pages; whether a
  dialog shows there is not known, and a `confirm()` that returned false at once would make the
  import never work. "Import from cloud" reads the copy, then shows "Replace your settings with
  the cloud copy saved <date> (<system>)?" under the buttons with "Replace" and "Cancel" (real
  buttons; the focus goes to "Replace"). The question holds the copy it names: "Cancel", or a
  click on either cloud button, takes it down unanswered, so a Replace after a newer export
  brings no stale copy in; another import asks about the copy there then.
- **Layout.** `fsCloudMeta` = `{v: 1, savedAt, os, chunks, length, sha256, device}` (the system from
  `runtime.getPlatformInfo`; `device` is the writer's random id, below, absent in older copies;
  no device name), and `fsCloud0`.. the compact JSON cut into
  strings, each item (key and the slice's JSON, in UTF-8) at most 8000 bytes: `"` and `\` count
  2, a control character 2 or 6, a lone surrogate 6 (`\uXXXX`), and a surrogate pair is never
  cut. Export is one `set()` of the meta and all chunks, then a `remove()` of the chunks past
  the new count. Import reads everything in one `get(null)` and checks the joined text's length
  and SHA-256 before it parses it: a copy that came in part, or chunks of two copies, is
  "incomplete" (a missing chunk needs no check of its own: it fails the length or the hash).
- **Firefox's quotas, measured on Firefox 160.0.1** (`cloud-settings.e2e.mjs` runs
  `QUOTA_STEPS` from `tests/unit/helpers/fakeStorageSync.mjs` in Firefox; the unit tests' stand-in
  keeps the same rules): an item's key and its value's JSON at most 8192 UTF-8 bytes; the JSON of
  all items together, braces, quotes, colons and commas included, at most 102400 (12 items of
  7875 bytes and a 13th of 7847 fill it exactly; the items alone are then 102347); at most 512
  items (the 513th is refused, one of the 512 can still be replaced). Over any of them `set()`
  rejects with a plain `Error`, "QuotaExceededError: storage.sync API call exceeded its quota
  limitations.", and writes nothing of the call: a failed export leaves the copy there as it was.
- **Room.** The default settings are 3.8 KB of JSON, one chunk; the rest of the 100 KB is for the
  URL lists and patterns. Too much, and the export says so and points to the file export. Firefox
  counts the total over what is stored, so the chunks of an older, longer copy past the new count
  are emptied in the same `set()` and removed after it: kept whole beside the new chunks, they
  could push a copy that fits over 102400 (glm). A failed removal is only logged: the copy is
  written, and import reads only the chunks its meta names.
- **Automatic upload** ("Upload changes automatically", under the cloud buttons, the `cloudAutoUpload` option,
  off by default). Upload only: nothing is ever imported by itself. It runs in the background
  (`background/CloudAutoUpload.mjs`), not on the page, because a player saves options too
  (`OptionsStore.set`, the subtitle and tool settings): `storage.onChanged` for `options`,
  `subtitlesSettings` and `toolSettings` in `storage.local` hears every save. A save counts only
  when the copy would change (old and new value compared as `settingsToExport` makes them, so a
  save of the same values or of the switch is none); changes in a row are
  uploaded once, 2 s after the last, one upload at a time; the write is skipped when the meta's
  length and SHA-256 already match these settings, so an import (whose settings then equal the
  copy) uploads nothing back, and unchanged settings cost no sync writes. A failed upload (quota,
  storage error) is only `console.warn`ed; the next change tries again. `storage.onChanged` is one
  of Firefox's persistent events (`PERSISTENT_EVENTS` in `parent/ext-storage.js`), so a save wakes
  the background when it was suspended.
  - **One writer at a time.** `saveCloudCopy` writes under a Web Lock (`fsCloudCopy`), which the
    options page and the background share: it `set()`s the copy, then removes the chunks past its
    own count, and a second writer between those two steps lost chunks its meta names (the
    "keeps a whole copy when two writers save at once" test fails without the lock). `deviceId()`
    takes its own lock, so the page and the background asking for the first time get one id.
  - **The switch and the id are this computer's own.** `cloudAutoUpload` is in `SettingsFile.mjs`'s
    `LOCAL_ONLY`: never exported, and an import keeps this computer's value
    (`keepLocalOnly`). The id (`cloudDeviceId` in `storage.local`, outside the options, a
    `crypto.randomUUID()` made on first use) goes into the meta on every write, the manual export's
    too.
  - **Turning it on never overwrites another computer's copy.** A new computer with the switch
    on would otherwise put its defaults over the settings the user wanted to bring over. Turned
    on, it uploads at once only over no copy, this computer's own (same id), or one that already
    holds these settings; another computer's copy, one from before the ids, or one it cannot read
    stays, until the next real change here. A change saved in the same 2 s as the switch waits
    for the next one too.
  - **The line "Other settings in the cloud"** under the cloud buttons, only while the switch is
    on: the copy is another computer's (another or no id) and not these settings. Read with the
    status (when seen, on the copy's `storage.sync` changes, and on this computer's settings
    saves), so it goes once an import or an upload makes them match. No pop-up, badge or
    notification. Hidden on Android with the rest of the box.
- **Firefox for Android** keeps `storage.sync` on the phone (browser-compat-data: "Data isn't
  synchronized with the user's Mozilla account"; nor are the quotas enforced there), so the
  buttons, the status and the hint are hidden there, decided as MPV mode is (`EnvUtils.isAndroid()`,
  again once `runtime.getPlatformInfo` answers; `build-and-release.md`, "Firefox for Android"),
  and in the web build, which has no `storage.sync`.
- **Read when seen.** The page is an iframe in every player: the status line reads `fsCloudMeta`
  only once the page is seen, then again on `storage.sync.onChanged` for the copy's own keys.
- **Removing the add-on.** From Firefox's code, not checked live: removing it may clear its
  `storage.sync`, and the removal may sync to the other computers too. UNINSTALL.md says to
  export to a file first.
- Tests: `CloudSettings.test.mjs` (the cut, by fast-check over awkward characters; round trips of
  the defaults and of 300-entry lists; leftover chunks; the quota leaving the copy as it was;
  no copy, a missing chunk, two copies mixed with the same length, a broken meta; another
  computer's cut), `optionsCloud.test.mjs` (the page: same object as the file, the file import's
  checks, the question and its focus, Cancel, a question taken down by an export or another
  import, the messages, one click at a time, Android and no `storage.sync`),
  `optionsPage.test.mjs` (hidden in the web build), `CloudAutoUpload.test.mjs` (what counts as a
  change, one upload for changes in a row, the skip when the copy holds the settings, the id,
  turning it on over no copy, its own, another computer's, an old or a broken one, quota and
  storage errors, Android), `optionsCloud.test.mjs` again for the switch (local only, never
  imported), the id and the line, and `cloud-settings.e2e.mjs` (no copy, export, the items in
  Firefox's `storage.sync`, a cancelled and a replaced import, the quota steps, and the automatic
  upload in Firefox: on over no copy, a change, another computer's copy kept when turned on
  again, and no upload back after its import).

## OpenSubtitles sign-in

The subtitle search downloads through OpenSubtitles' REST API with FastStream's own API key.
Without a user, OpenSubtitles counts every download as anonymous: 5 a day per IP (its help
centre, 2026-12-04). A signed-in free account gets more (the help pages say 10 in one place, 20
in another; a new free account's sign-in said 20, 2026-12-04), VIP 1000. "OpenSubtitles account"
in the settings' Subtitles section signs in (`OpenSubtitlesSignIn.mjs` for the row,
`utils/OpenSubtitlesAccount.mjs` for the rest).

- **What is kept.** `POST /login` takes username and password and answers a token, the host
  for the account's requests (`base_url`) and the account's allowance. `{username, token, host}`
  is stored, under `openSubtitlesAccount` in `storage.local`: outside the options object, so
  neither the settings file nor the cloud copy carries it (the allowance was stored too until
  the refactor of 2026-12-04, never read: the settings show `/infos/user`'s). The field is
  emptied when the sign-in is sent.
- **One request path.** `apiRequest` makes every API request (search, download link, sign-in,
  sign-out, downloads left): FastStream's key, the User-Agent OpenSubtitles asks for
  (`FastStream V<version>`), `Accept: application/json`, and with an account its token on its
  host.
- **The token lasts 24 hours**: it is a JWT whose payload holds only `iss` and `exp`, and a
  real free account's `exp` was 24 hours after its sign-in (2026-12-04). subliminal assumes
  24 hours as well, Bazarr signs in again every 12.
- **An account has one token at a time**: every sign-in gets the same one until it ends, so
  the 24 hours count from the first sign-in, and "Sign out" (`DELETE /logout`) ends the
  sign-in on every computer using that account; there FastStream finds a 401 and signs in
  again ("Stay signed in") or says the sign-in ended. Measured 2026-12-04: a sign-in two hours
  after the browser's got a token with 22 hours left; after a sign-out, a fresh 24-hour one.
- **"Stay signed in" keeps the password**, off by default (the owner's pick, 2026-12-04, once the
  24 hours were measured: without it the user signs in every day; OpenSubtitles' own VLC and
  Kodi add-ons always keep it). Ticked, `password` is stored in the same object, so every path
  that forgets the account (sign-out, a withdrawn consent, `watchConsent`) forgets it too.
  `renewSignIn` signs in again with it: one sign-in at a time (OpenSubtitles takes one a
  second); a refused password is forgotten with the account; busy or no answer keeps both, to
  try again next time; an account signed out or replaced during the sign-in request is not
  overwritten. Accepted (Claude API review, 2026-12-04): storage.local has no compare-and-set,
  so a sign-in in another page in the one storage round trip between that check and the write
  is overwritten; a sign-out there is healed by `watchConsent`, as sign-out removes the
  consent. The status says "Stays signed in."
- **Mozilla's consent.** Sending a username, a password or a token is the `authenticationInfo`
  data type ("passwords, usernames ... registration information for extensions that offer
  account-based services"), which is not eligible for implicit consent (Extension Workshop,
  "Firefox built-in consent for data collection and transmission", read 2026-12-04). Both
  Firefox builds declare it as an optional data permission (`build.mjs`). The row asks for it
  with `permissions.request` in the submit handler itself, before any await (Firefox refuses
  a request once the user's action is over), and `signIn` checks it again before it sends
  anything. "Sign out" removes it; withdrawn in about:addons, the background's `watchConsent`
  forgets the account (also at its start, for a consent withdrawn while it slept), and so does
  `readAccount` where the page can ask Firefox. Only Firefox's "no" deletes it: an answer that
  threw sends nothing and keeps the account.
- **The consent stands only while signed in (2026-12-05, the owner: off by default, and clear
  that it can be switched off).** Firefox shows it in about:addons ("Permissions and data") with
  Mozilla's fixed words, "share authentication information with the extension's developers",
  though it goes only to OpenSubtitles. It went back on "Sign out" only; now also when a
  sign-in fails with none kept (`signIn`), when one ends without "Stay signed in" or with a
  password OpenSubtitles refuses (`renew`, `forgetExpired`), and when the settings page opens
  with none kept (`releaseUnusedConsent`: an end in a player framed in a page, which cannot give
  it back). Not in the background: Firefox starts it again at any time, and it could take the
  consent in the middle of a sign-in. The row says so below its description
  (`options_opensubtitles_permission`). A sign-in tried again after a failure asks Firefox again.
  A review found three ways it went wrong, all fixed: a storage read that failed counted as
  nobody signed in, and the consent went back with a sign-in kept (`nothingKept`: only a read
  that found nothing); a request or a write that threw left it on (`signIn`'s `finally`); and a
  consent withdrawn while OpenSubtitles answered (in about:addons, or by a second settings page
  that opened then and found nobody signed in) kept an account the next read forgot, after the
  page had said "signed in" (`signIn` looks at the consent again before it keeps the account,
  and says it is missing).
- **A page framed in a web page has no permissions API** (the player in a page, and its
  settings frame; `chrome.permissions` and `runtime.openOptionsPage` are undefined there,
  measured on Firefox 161 by the e2e). There the account kept is the consent, as the background
  keeps it only while the consent stands, so a framed player's download uses it. The settings
  framed in the player show the account but no form: "Open the settings page" asks the
  background (`OPEN_OPTIONS_PAGE`, `EnvUtils.openOptionsPage`), which opens them in about:addons,
  where Firefox can ask. The first version checked the consent everywhere and deleted the
  sign-in at a framed player's first download.
- **Where the token goes.** Only to the API host the code names: `base_url` is taken only when
  it is `api.opensubtitles.com` or `vip-api.opensubtitles.com` (the secure-code rule: no host
  from an answer), else the default host. The download (`POST /download`) sends it as
  `Authorization: Bearer`; the file itself, from the link the answer gives, gets no token. The
  settings, once seen, read the downloads left (`GET /infos/user`) at most once a minute.
- **When the downloads come back.** OpenSubtitles counts per UTC day: the count is full again
  at 23:59:59 UTC, not 24 hours after a download (#900: a user in Central Europe saw it still
  down the next morning and took it for a bug). `/infos/user` does not say when; each
  `/download` answer does (`reset_time_utc`), and `noteDownloadsReset` keeps it in
  `storage.local`. While some are used and that time is ahead, the settings add "New ones at
  01:00." in the computer's own time (the time rounded up to the minute).
- **Expiry.** `sendSignedIn` makes the account's requests (the download, the downloads left): a
  401 renews the sign-in and sends once more. The token's own `exp` is not read: a first version
  renewed before sending once it had passed, and a computer clock a day ahead then forgot every
  sign-in at once (review, 2026-12-04); one 401 a day costs less. Without a kept password the
  sign-in is forgotten (only that token, not a newer sign-in), a toast says so, and the download
  goes without it; the settings show the form again with "expired". At the quota without an
  account, the message adds that signing in gives more.
- **The API's answers, probed 2026-12-04 with a made-up user:** a wrong password 401
  ("Error, invalid username/password"); an e-mail address in place of the username 400 ("...
  remember to use your username and not your email"); a second sign-in within a second 429
  ("Login rate limit exceeded: 1 req/sec per IP"); a bad token on `/infos/user` 401. A Firefox
  User-Agent was taken as well as `FastStream V...`: the settings page inside about:addons is
  in no tab, so the background sets no User-Agent rule for its requests (`SET_HEADERS` needs
  the sender's tab), and the sign-in works all the same.
- **A refusal shows OpenSubtitles' own words** (added 2026-12-04, after an account that signs in
  on opensubtitles.org was refused): after the message, "(OpenSubtitles: <its `message`, else
  its `errors`>; HTTP <status>)" (`refusalReason`), at most 200 characters, control and format
  characters made spaces, so a reason FastStream does not know is still seen.
- **It takes an opensubtitles.com account.** The API is opensubtitles.com's. The two sites link
  to each other and OpenSubtitles says one login works on both, but an account newly made on
  opensubtitles.org was refused, and a new one made on opensubtitles.com signed in at once
  (2026-12-04). OpenSubtitles' forum has the same: .org accounts missing on .com, or with a "_"
  added to the username there. The row says "OpenSubtitles.com account", its description says
  an opensubtitles.org account may not work, and the "wrong" message sends the user to sign in
  on www.opensubtitles.com, and to register there if that fails.
- **OAuth later.** OpenSubtitles' MCP server describes a sign-in on opensubtitles.com that
  leaves no password with the client, "available once sign-in launches on opensubtitles.com"
  (its README, 2026-12-02). If OpenSubtitles opens it to other apps, it replaces the password
  field.
- Not in the web build (no extension storage, and its player has no OpenSubtitles search).
- **Checked weekly against the real API** with an account in the repository secrets:
  `opensubtitles-live-check.yml` (docs/notes/workflows.md, "OpenSubtitles live check").
- Tests: `OpenSubtitlesAccount.test.mjs` (what is kept, each refusal and its reason, staying
  signed in, the hosts, consent, sign-out, expiry, the downloads left),
  `openSubtitlesSignedInDownload.test.mjs` (the token on the account's host, a sign-in renewed
  after a 401, an expired one forgotten and the download made without it, the quota
  messages), `optionsOpenSubtitles.test.mjs` (the row: consent asked in the click, the field
  emptied, "Stay signed in", a renewal when the page is seen, the messages, sign-out, the framed
  row), `optionsPage.test.mjs` (hidden in the web build), `backgroundRobustness.test.mjs` and
  `EnvUtils.test.mjs` (the settings page opened for a framed page), and
  `ext-specs/opensubtitles-signin.e2e.mjs` (real Firefox: the permission granted from the click,
  the password kept only with "Stay signed in", sign-out, a withdrawn consent forgotten by the
  background, the framed settings without a permissions API opening the settings page).

## Measuring two builds: tools/bench-ab.mjs

The by-turns comparisons above were each made with a harness thrown away afterwards. This one
stays: `node tools/bench-ab.mjs --a main` builds main in a worktree of its own (in
`.git/faststream-bench`, not a shared temp folder, as a later run uses its build unchecked;
node_modules linked; both need the same lockfile), builds this checkout, and runs
`tests/e2e/wdio.bench.conf.mjs`: one server per build on its own port, the same fixtures, both in
one e2e Firefox, ABBA order per round, one warm-up round thrown away. `--rate`/`--ttfb` put the
media (not the player's own files) on one shared slow line. A probe added before the page's
scripts (`browser.addInitScript`) records the moments (player modules ready, first frame,
playing, a seek to 80 s, a seek preview at 120 s) and counts timer, interval, animation-frame
and idle callbacks, DOM changes, frames more than 50 ms apart and dropped video frames while
playing, paused, after a seek preview, once ended, and in an idle player. The report
(`logs/bench/ab-<time>.md` and `.json`) gives medians, the spread (MAD) and a verdict only where
the medians differ by more than twice the larger spread and the measure's floor (a timeupdate's
250 ms, one frame). `--where` adds, per phase, the places in the player's code that asked for
the callbacks. `--clean` removes the worktrees (the node_modules link first). It measures; it
never fails on a number, only when a build cannot play.

**The settings page loads after the first frame** (2026-11-13, measured with it). The player's
settings page is an iframe in every player, and it loaded with the player: its scripts ran beside
the player's own as it started. 7 rounds, MP4: the first frame came 137 ms later with it (945 ms
against 808 ms without, p 0.004, 7 of 7 rounds); seeks, wake-ups and frame drops the same. It
loads now when the page is idle after the first frame (`OptionsWindow.loadFrameWhenIdle`, from
the client), at once when the settings window opens, and after 5 s in a player that shows
nothing, so the GitHub build's update check, which runs in it, still runs and shows its mark on
the settings button. `optionsWindowFrame.test.mjs`.

**Several tabs** (2026-11-14). `--scenarios tabs` (not in the default set: it takes two minutes
a run on a slow line) opens three players, paused, in background tabs and one playing in front,
each video on a loopback host of its own (`BENCH_TABS_HOSTS=same`: all on one), and tells when
the one in front has its whole video, when all four have, the seconds ahead in front 10 s in, the
first frame from the page's first request for the video, and the page's start.
`BENCH_TABS_VIDEO_S` is the videos' length (90). `BENCH_TRACE=1` writes a line of JSON for each
media request's start, end and cut to `logs/bench/trace-<time>.jsonl`: the address and port the
server was asked on (a tab's host, a build), playlist or segment, its count there, and the time:
who had the line when. Nothing the request sends goes into the file or its name (CodeQL found
both in the first version, which took the file's name from the variable and wrote the request's
address and headers).

**Buffering** (2026-11-15). `--scenarios stall-mp4,stall-hls,stall-dash` play a long video (the
long MP4, a looped HLS playlist, a looped DASH manifest - the dash-template fixture Period after
Period, `looped.mpd`) for `--stall-ms` (60 s), then seek three times far into it: how often and
how long it waited for media while playing (`waiting` not caused by a seek), the seconds it played,
the megabytes it fetched, and the median time from a seek to playing past the place. The line can
be made like real ones: `--jitter P` drops it to `--jitter-factor` (0.25) of its rate every other
P ms, from each run's start (full first), so every run of both builds meets the same line - on
one clock for all, main's HLS first frames came at 4.1 s three times in 5 rounds and the other
build's at 6.7-7.7 s each time, the same requests in the line's slow half or not; `--conn C` caps each answer at C Mbit/s, as servers that throttle a connection do; `--drop D`
cuts D % of the media answers part-way, at the byte chosen - the same requests for both builds
(by path, place and where the range ends, not the run), and only a run's first ask, so a retry
gets through, also one that goes on from where the cut stopped. The megabytes count requests
finished in the playing time. The long MP4 (17 MB) is often all loaded after a minute on a fast
line: its seeks then time a seek into what is there (after `--stall-ms 5000`, 4 MB in, mostly not).
**Clicks** (2026-12-04/05). `--scenarios click-mp4,click-hls` play the long MP4 for 15 s and the
looped HLS for 30 s, then click the progress bar as a user does (`clickAt`: the pointer over the
bar, the seek preview following it, a rest of 400 ms, a press of 120 ms): up to three clicks into
what it has downloaded ahead, past what the element holds, while downloads run and 30 s or more
is there. `click-far-mp4`, `click-far-hls` play 5 s and 30 s, then click once at 70 % of the video
(+1 s), where that is 30 s or more past what it has. Each: the time to playing past the place, and
the downloads cancelled from the press to 3 s after it (a counter on
`DownloadManager.cancelIfCheap`). None into what it has where the line keeps less ahead (the
falling 3 Mbit/s line). Not DASH: the store holds only a manifest's first Period. The far click
first came after the clicks into what it had, 30 s past what each build had: it cost the fix
+576 ms ("worse", p 0.008), all from where it landed (traced: main's on the looped HLS's 1 s
segment, the fix's, with more downloaded, on a 2 s one). At one place for both, still +112 ms
(p 0.008), from what was in flight when it cancelled (below), which the clicks before it had left
different. In a scenario of its own, both builds come to it alike.
**What a cancel costs on the bench's line**: each answer books the line for its next 64 KiB piece
before it sends it, and a cancelled answer's booking stays, as the bytes in flight of a real line
do: up to 64 KiB a cancelled download (four: about 350 ms at 6 Mbit/s). What ran before a far
seek so decides part of its time.
**Each run starts at 0** (since 2026-12-05): the probe switches the player's resuming
(`storeProgress`) off. The runs' addresses differ only in their query, so a run often went on
where the one before had left the video (in the stall scenarios at 452 s, their second seek), and
its far seeks found other downloads running: on the looped HLS, +300 ms on the median of three
seeks in 3 of 5 rounds of one build ("worse" once, p 0.032), and the click scenarios clicked in
only about half their runs. Traced seek by seek with both builds starting at 0, each seek took
the same. At a seek to exactly a segment's start, hls.js asked for the segment before it first,
also across a discontinuity (the stall scenarios' 452 s and 150 s: two segments, about 1.85 s on
the 6 Mbit/s line; 271 s, inside one, about 1.2 s).
**Seek times polled** (since 2026-12-05): "playing past the place" is read every 10 ms while a
seek is pending. It came from `timeupdate`, which Firefox sends every 250 ms while playing, so
each seek's time fell on a grid of its own: a click into what it had showed -136 ms for the fix
that was -19 ms polled. A trial, main against
itself, 1 round, 3 Mbit/s with jitter 5000, 150 ms to the first byte, 5 % cut: first frame 9-10 s
(MP4), 6-7 s (HLS, DASH); seeks 2.4-7.9 s.
**Dead connections and HTTP/2** (2026-12-06). `--hang H` leaves H % of the media answers silent
part-way, at the byte `--drop` would cut them (chosen the same way: the same answers for both
builds, only a run's first ask), their connection open for five minutes: a server or proxy that
stops sending without closing, which only the loaders' stall timeouts end. With `--drop` too, an
answer is cut or left silent, never both. `--http2` serves the media over HTTP/2 with TLS
(`http2.createSecureServer`, HTTP/1.1 still offered): a certificate for the loopback addresses is
made in memory at each start (`tests/e2e/bench/selfSignedCert.mjs`, valid two days, never
written to disk), and the e2e Firefox takes it (`acceptInsecureCerts`). The line is shaped per
answer as before: each stream of the one connection books the shared line as a connection did.
`--mute M` (2026-12-25): M % of the answers never begin, chosen and kept open as `--hang`'s; `--max-conn N`: a server gives N
media answers at a time, and one more a 503.
Over HTTP/2 `--hang` silences one stream, not its connection: the other streams, and a retry on the
same connection, go on. It measures a silent answer there, not a dead HTTP/2 connection.
HTTP/3 is left out: Node (26.14) has no QUIC or HTTP/3 server (`node:quic` is not there), and
one from a package would be a new dependency for a measurement only.
What HTTP/2 changes, main against itself, 4 rounds, 6 Mbit/s, 100 ms to the first byte (A/A
runs; within each every row "same" but one, a chance in an A/A run: DASH modules ready +23 ms,
p 0.029, over HTTP/1.1. Medians, HTTP/1.1 -> HTTP/2): first frame MP4 1041 -> 1019 ms,
HLS 1739 -> 1752 ms, DASH 3206 -> 3201 ms; the seek to 80 s playing past it 1575 -> 1596 ms; a
click far past what it has 2589 -> 2628 ms (MP4), 1759 -> 1738 ms (HLS); wake-ups and DOM changes
the same. Nothing to change in the player: its loaders ask the same way on both, and the one
connection's streams share the line as six connections did.
