# Reviews and audits

What each review and audit of the code found, in the order they ran: the fixes (each names
the test that fails without it) and the findings that were checked and rejected, with the
reason. Read the rejections before raising a finding again. The design these fixes left is
described in `docs/notes/`, by area.

## Optimisation review of the whole player, 2026-11-07

glm-5.3-flash reviewed the network layer and client, the players, the interface's playback-time
code and the background script for speed on Windows 11 and Firefox (Codex was asked too, and
stopped at its usage limit). Each finding was checked against the code before anything was
changed.

Changed:

- **A queued download that was removed stayed in the queue** (`DownloadManager.removeFile`,
  as on a level switch freeing the old level's downloads ahead): `canGetFile` says no while
  the queue holds anything, so the new level's downloads ahead waited until a finished
  download let `queueNext` drop it. Now taken out, as the other ways a queued download ends do.
- **MP4Player's main loop** re-armed every 1 ms (4 ms in Firefox) for as long as an MP4
  played, about 250 rounds a second per player (the seek preview is a second one). Now 1 ms
  only while it starts, seeks or has run out of media, 50 ms while it plays with media ahead
  (`STEADY_LOOP_MS`): measured about 20 rounds a second per player while playing. First frame
  and seek times: the interleaved comparison in the pull request.
- **Header rules**: the expiry round called `declarativeNetRequest.updateSessionRules` every
  second with nothing to remove while any rule was held; now only when one ran out. The same
  rule asked for again (an MP4's every range, a direct video's renewals) is kept longer
  instead of added again - each add made Firefox compile the session rules anew - and a
  second request waits until the browser took the first.
- **A stream detected with no player tab to send it to** queried every tab
  (`sendSourcesToMainFramePlayers`, for each segment a page's own player fetched).
- **Heartbeats every 5 s, not 1 s** (opfs-worker, IndexedDB temporary databases): a file
  opened, written and closed, or a transaction, each second for every player page's life.
  Only `prune`'s 60 s staleness window reads them.
- Small: an IndexedDB request's timeout timer is cleared once answered; `chooseToRelease`'s
  second pass uses a Set (it was quadratic over the held fragments); the progress loop and
  the MP4 main loop reuse one bound function instead of making one per round.

Checked and not changed (the reason each time):

- **Update the toolbar icon only when a tab's URL changes** (`tabs.onUpdated`): Firefox resets
  a tab's own action title, badge and icon when the tab navigates; setting them on every
  update is what puts FastStream's state back whenever that reset lands. Changed on 2026-11-13
  after all, with the reset still covered: the listener hears `url` and `status` changes only
  (a reload's event need not carry the address), not every title, favicon and sound change
  (the review below).
- **Renew DirectVideoPlayer's header rule every 30 s instead of 10 s**: its comment's reason
  holds - a hidden tab's timer can be up to 50 s late, and the renewal has to land within the
  60 s rule.
- **Filter the detection listener by request type**: subtitle and file-extension detection run
  for every type before the type checks (a video in `<embed>`/`<object>` is type `object`), and
  `onBeforeRequest` has to see every request anyway (the frame tree, the VPN mirror), so the
  background is woken all the same. Not worth the risk of missing a source.
- **Run the start-up's storage estimate and buffer take-back while the player is built**
  (`setSourceInternal`): the order is what keeps adoption before the first download; not
  measured to be slow.
- **Re-index a fragmented MP4's samples only every 4th range**, **run the subtitle bounds
  check only when something changed**, **skip the silence skipper's checks while paused**,
  **cache each tracked source's URL shape** (`trimTracked`: a split and a replace, well under
  a millisecond per detected segment): small or unmeasured gains, each with a way to go wrong.
- HLSPlayer.currentFragment's fallback to `hls.loadLevel`: part of the start-up change measured
  and reverted on 2026-11-06 (above); the glm knowledge-base entry that described it is retired.

Second round (the save and storage modules, the repository's CI and tests, what runs on every
page; 2026-11-07):

- Changed: `MP4Merger.finalize` handed each chunk of the file to the OPFS worker through
  `toStandaloneBuffer`, which copied it once more - the whole file over, after the progress
  showed 100 %. `Blob.arrayBuffer()` gives a fresh buffer of its own, which goes as it is.
  Superseded on 2026-11-13: `MP4Merger` writes nothing at `finalize` any more. Each fragment's
  media goes into the save's file as it is read (`SaveFile`, as the HLS save below), and
  `finalize` only puts the moov in front (storage.md, "Storage in a private window").
- **An HLS save's chunks wait in RAM while the disk is slower than the conversion**
  (`hls2mp4.pushChunk` -> `FSBlob.saveBlob`, not awaited): measured and changed in the third
  round below (one file on disk as it goes). Reading the next fragment while the current one
  converts: done then too. Not changed: awaiting in-flight offloads in `FSBlob.clear()` (an
  orphan lives only until the session's directory is pruned).
- CI: the lint/test/build job takes 68 s. `verify:vtt` runs first since the third round;
  running lint and typecheck in parallel would save seconds, not worth interleaved logs; the e2e jobs (7-8 min) spend 17 s before the first
  spec, fixtures included, so caching fixtures or building one target per job is not worth
  the workflow. `isolate: false` for vitest would share module state and mocks between test
  files, for the Windows unit job that runs beside the e2e jobs and sets nothing's pace.
- Every page: `overlay-guard`'s second check spends its time in `getBoundingClientRect` per
  element (the comment's measurement), not in the allocations around it; `PLAYLIST_POLL`'s two
  walks of the page's links run ten times when a player starts; the gesture scan's 2 s cadence
  is load-bearing for the 5 s activation window.

Third round (2026-11-07): the trade-offs measured in Firefox (dev build, Windows 11, local
server) before deciding. Interleaved runs, a brief try before each long run.

- **HLS save of a long stream** (30 minutes of a 2 Mbit/s HLS stream, 1000 fragments, a
  458.5 MB file; RAM = what the save's blob stores held, sampled every 100 ms). Medians of 6:
  as Blobs until the end (before) 1118 ms, 454 MB held; one OPFS file written as it goes,
  flushed at its end, 1770 ms; the same without the flush, 1259 ms, nothing held but at most
  8 pieces on their way (`SAVE_APPENDS_AHEAD`, about 0.5 MB each here). Waiting for each
  Blob's write to the disk instead (backpressure): 1983 ms for a 90 s stream that took 74 ms -
  dropped after the brief try. Kept: one file, no flush (`saveEnd`: the file is only read
  back in this session; the flush served nothing and slowed the DASH and other saves too).
  Since 2026-11-13 a DASH or fMP4 save writes the same way, through the same code (`SaveFile`,
  taken out of `HLS2MP4`), and a save's copy on disk goes once Firefox reports its download
  over, not at the next player's start (storage.md).
- **The RAM budget stopped downloads ahead for good** (found by that measurement: the stream
  stopped downloading at 70 %, 153 of 200 MB held, nothing being written). Full from HIGH
  until back at LOW, it let go only over HIGH; the downloads that were running when it let
  go came in after and left it a little over LOW. While full it now lets go down to LOW
  (`keepWithinMemoryBudget`). With it, all 1000 fragments came in within 10 s.
- **A seek that loads afresh drops the MP4 appends still queued** (`dropQueuedMedia`). A seek
  far ahead with about 685 one-frame appends queued, n=8: playing again after 198 ms against
  232 ms (medians), first frame 117 against 129 ms. Queue peaks while playing: 2,000-3,000.
- **Build the seek preview's player lazily or alongside the start**, instead of before
  `play()`: no start-up gain, kept as it is. First frame / playing in ms, means of 4, network
  A (1.5 MB/s shared) and B (500 kB/s per connection):
  A mp4 487/581 eager, 512/606 alongside, 511/603 lazy; A ts 1005/1097, 1021/1114, 999/1092;
  A fmp4 1017/1103, 1013/1107, 998/1045; B mp4 1000/1109, 1001/1116, 1022/1116;
  B ts 2135/2229, 2153/2247, 2110/2204; B fmp4 2074/2167, 2072/2166, 2074/2167.
  The preview is ready 75-120 ms after `addSource`, long before the first frame.
- **Preview thumbnails only after their seek ended**: 32 frames in 12 s and none taken during
  a pending seek, old and new alike (Firefox's `readyState` gated it already); kept for the
  `toBlob` encoding.

## What an independent review of the player, background and content scripts found (2026-11-13)

Two Claude agents read the player's lifecycle and the background/content scripts for bugs of the
kind above; each finding was checked against the code and, where fixed, shown by a test that
failed before. Fixed:

- **The next episode's instructions reached a later, unrelated player.** After FastStream went on
  to the next episode by itself, its continuation (autoplay, the carried fullscreen, no
  remembered place) stayed on the tab until some player took it. A next page with no player (a
  failed hoster), then a page the user went to himself, and the next video opened there - minutes
  later - went fullscreen, played by itself and skipped its place. It now holds only for the first
  page after the click (`continuationArrived`; what counts as a page: the second round, below);
  MPV's own (`mpvNext`) is unchanged. The opposite
  case too: a next episode on another hostname lost it to the new site's reset; it goes along now.
  `backgroundFullscreen.test.mjs`.
- **Escape could not end a carried fullscreen whose player's frame went or reloaded.** The
  background passed Escape on to that frame, which was gone or held a new player that had never
  taken it over; the window stayed fullscreen. The player now answers whether it ended it
  (`exitCarriedFullscreen` returns true), and the background ends it otherwise.
- **The page around an embed kept its own menu hidden after the player left the embed** (the
  embed's page went elsewhere or took its player out, the iframe stayed): only the player's
  leaving page released the overlay guard. On a player frame's `FRAME_REMOVED` the background now
  tells each frame above to let go of the iframe on the way (`RELEASE_OVERLAY_GUARD`), unless
  another player still lives under it. `content-overlays.e2e.mjs` (failed on main),
  `backgroundOverlayGuard.test.mjs`, `contentScript.test.mjs`.
- **A player gone with its page was counted gone twice.** A frame that goes takes the frames
  inside it along; a player inside sends its own `FRAME_REMOVED` too, and it can come last. Its
  entry in `playerPageFrames` was still there, so it was taken for a player lost while Firefox
  had unloaded the background (`restorePlayerFrame`): made again with its page frame, and
  counted gone a second time. With two players in a tab, the next one to open was told it was
  the tab's main player. Every frame forgotten with the removed one now leaves
  `playerPageFrames` and `playingPlayers`. `backgroundFrameRemoved.test.mjs`.
- **Toolbar calls for a closed tab were rejected unhandled** (the "Off" badge's second, a start
  that waited for its page). They go through `setAction` (`BackgroundUtils.mjs`), which takes
  the rejection. `backgroundRobustness.test.mjs`.
- **A start by address was lost when only the part after `#` changed during its half-second
  wait** (a page setting `#t=...` at once): the wait checked the address string. The same page
  (`isSamePageUrlChange`) keeps it; a `#/` or `#!` route still cancels it. `backgroundMpv.test.mjs`.

A second round the same day went through the background, the content scripts, the options page,
the player and the saves area by area. What it fixed is recorded with its subject where the notes
have one (keybinds.md, storage.md, mpv.md, build-and-release.md, libraries.md, the sections above);
the rest is here:

- **The next episode's instructions count pages, not address changes.** The continuation (and,
  since 2026-10-11, the carried fullscreen's handover) ended at the second address change after
  the click, and a `pushState` or `replaceState` counts as one; only a `#` change was the same
  page. A next episode whose page set its own address before its player asked (`?server=`, a
  canonical slug) played with no autoplay and its remembered place, and the carried fullscreen
  went back to a window. The pages are now the documents frame 0 names (`FRAME_ADDED`,
  `noteContinuationPage`). The first after the click's address change is the next page, also
  when it named itself before its address came; a different one after it (the user went on, or
  back) ends the instructions and gives back a fullscreen no player took over. An address change
  still ends them while the next page has not named itself (an error page, a PDF: no content
  script), so the user's page after such a page gets none. The window follows the instructions:
  it stays fullscreen while they wait for the next page's player. `backgroundFullscreen.test.mjs`.
- **A player kept over a restart of the background counts as the tab's player.** After Firefox
  unloaded the idle event page while a player played, a second player in the same tab was told
  it was the main player and played without a click: `restorePlayerFrame` made the frame a
  player's again but did not count it in `tab.playerCount`, which `acceptPlayer`'s `isMainPlayer`
  goes by (its leaving still counted it gone). Both now count the frame when it becomes a
  player's, so a frame restored and then loading its player anew is counted once.
  `backgroundFrameRemoved.test.mjs`.
- **`tabs.onUpdated` hears the address and the load's status only** (`{properties: ['url',
  'status']}`; `url` since Firefox 88, the floor is 153). Unfiltered, every title, favicon and
  sound change of every tab (a site's title counting its player's time up) set the toolbar
  button's title, icon and badge again and kept the event page awake. Firefox resets a tab's
  own button state on a new document, which comes with its address; `status` stays in because a
  reload resets the button too, and its event need not carry the address it already had (with
  the address alone the button could stay reset). The test harness's stand-in honours a
  listener's filter. `backgroundRobustness.test.mjs`.
- **What the background fetched for a private window's or a container's tab** went with the
  normal window's cookies, cache and proxy: FreshLink gives no link there now, and the length
  reads keep nothing in the HTTP cache (`cache: 'no-store'`). storage.md, "Storage in a private
  window".
- **A crafted manifest could hold the event page.** `StreamLengths` reads up to 4 MB on the event
  page's thread, where `SourceLengthWaitMs` cannot stop a parse, and its patterns looked from
  every tag (every character of a name) to the end of the text: an MPD of `<AdaptationSet>` tags
  never closed, of `<MPD` or `<Period` never ended, a tag of a megabyte of name characters, or a
  master playlist of thousands of `EXT-X-STREAM-INF` lines and one URI. 1 MB took 1.6-8 s, a run
  of names of 80 KB 4-7 s. Tags are now found one after the other with `indexOf` from where the
  last ended (none after one that has no end), a name is read from its first character only (a
  lookbehind, the same matches), and the STREAM-INF tags before one URI share one search for it
  (each copied the lines after it). 1 MB of each takes under 12 ms. A differential fuzz against
  the old code agreed on 200,000 inputs for each function. `StreamLength.test.mjs`.
- **URL lists: a plain entry matches the page's host, not a user name.** A plain entry
  `example.com` on the Auto-enable URLs list or the MPV allowlist matched
  `https://example.com:x@evil.com/`, a page of evil.com: the entry was compared with the raw text
  after the scheme, and the ':' after the user name read as the start of a port. The page is now
  read through `URL`, its user name and password taken off, and compared from its host on as
  before; for every address without a user name the result is the same (checked against the old
  code on 580,000 address and entry pairs, addresses as Firefox writes them). **Behaviour
  change:** a page of the site itself with a user name before its host (`https://u:p@example.com/`)
  now matches the site's entry; it did not before. And a site typed in Unicode (`bücher.example`)
  matched no page, as Firefox gives a tab's address with its host in punycode
  (`https://xn--bcher-kva.example/`): a plain entry's site (the part before its first `/ ? # :`
  or `@`) now goes through `URL`'s hostname when it holds a non-ASCII character. An ASCII site,
  one that does not parse, and the rest of the entry (port, path, query) stay as written; a
  `-domain` entry went through `URL` already. `UrlMatchList.test.mjs`.
- **A stream's pieces are not read, nor scraped for captions, one by one.** A page whose own
  player fetches a stream's pieces named `.mp4` (`seg-14.mp4`, thousands in an evening) made each
  piece a source. In a tab that is on, each was read in the background (a 64 KB range request,
  and a session header rule added and taken away), though `lengthsOf` already counts an unread
  file of a piece's shape as a piece; in any tab each asked the page for its `<track>` captions,
  and content.js walked the page and fetched every `<track>` file again. A file `lengthsOf`
  counts as a piece is not read when it is detected; a pick that waits for the lengths
  (`settle`) still reads it then, as for any unread source. A file of the shape of one the frame
  holds already waits for the captions' answer asked at the first, in the same page; a stream of
  another shape, or the next page, asks again, and the player still opens only after that
  answer. `backgroundDetection.test.mjs`.
- **An options save gives Firefox the redirect rules only when they change.** Every save made
  the background load the options again, and each load set both "use the player for stream
  links" rules again (`declarativeNetRequest.updateDynamicRules`), unchanged: some 120 updates
  of the browser's rules for a slider dragged for two seconds. The background keeps each rule as
  it last gave it, for as long as it runs (`RedirectRulesMade`: the rule's JSON, or removed), and
  leaves out an update that would give the same. The first load of each background still gives
  both, and a failed update is forgotten, so the next load tries again.
  `backgroundRobustness.test.mjs`.
- **A link the page handles itself keeps the player** (content.js). A click on a link to another
  page of the site took the player down before the page's own listeners ran, so a same-site link
  the page cancels (a "Sign in" that opens a dialog, comments paged in place) removed the player
  though the page never left. The decision now waits one task, as the cancelled-shortcut
  listener does: the player stays only when the page cancelled the click and did not change its
  address meanwhile (a single-page site's router still takes it down). `contentScript.test.mjs`,
  `content-cleanup.e2e.mjs`.
- **The resource observer keeps the newest 1,000 requests, manifests last** (content.js; added
  2026-10-03 for #231, so that the recovery after a background restart finds a stream past the
  first 250 requests the page's Resource Timing keeps). It kept the first 1,000 stream-like
  requests and nothing after them: on a page that lives long (a single-page site going on to its
  next episode) the recovery found no stream, or the previous episode's. When full it now drops
  the oldest request that names no manifest (by its path, or by an address a proxy's query
  names), so a manifest asked for once stays past the thousands of segments its player asks for
  after it. `contentScript.test.mjs`.
- **Fullscreen of a linked iframe in a shadow root** (open or closed: the frame links find embeds
  there) is asked of its own root. `document.fullscreenElement` is the root's host there, not the
  iframe: the toggle entered fullscreen again instead of leaving it, and `fullscreenchange` told
  the player it had left as it entered, so it left at once. Each of the three checks asks
  `getRootNode().fullscreenElement`, which is the document for any other iframe.
  `contentScript.test.mjs`, `content-cleanup.e2e.mjs`.
- **The miniplayer's placeholder is a `<div>` for an iframe or a custom element.** It was made
  with the miniplayer element's own tag: for the player's iframe itself (the usual soft replace)
  a new iframe, a browsing context of its own, for each miniplayer; for a site's custom element
  wrapper the site's constructor and `connectedCallback` ran again, a second copy of its player.
  `transferStyles` sizes the div as before. Any other wrapper keeps its tag, so the page's rules
  for it still hold the layout. `contentScript.test.mjs`.
- **Typing in a shadow root or in a chat's iframe counts as typing.** After FastStream goes on to
  the next episode by itself, the new player takes the keyboard (`REQUEST_KEYBOARD`, main.mjs;
  reported 2026-10-11: F, Space and the arrows did nothing on the next episode until a click in
  the player) unless the user types in the page or looks at another tab (content.js
  `PAGE_TYPING`, asked of the top frame). It looked at `document.activeElement` only: typing in
  a web component's field (`activeElement` is its host) or in a chat's or comment box's iframe
  counted as not typing, and the player took the keyboard mid-word. It now asks the overlay
  guard's `focused()`, which goes into open and closed shadow roots, and counts an iframe with
  the focus as typing unless it is a FastStream player's or one a player plays in.
  `contentEpisodeNavigation.test.mjs`.

Found and not changed yet:

- MP4 and DASH seek previews restart the hovered range's download on every pointer move while it
  loads (HLS has a guard: `HLSPlayer`, "a pointer still inside the segment that is loading");
  the DASH preview buffers 10-18 s at each hovered place, HLS's 1 s. Not a copy of HLS's guard:
  skipping `resetHLS` for a place inside the range on its way leaves mp4box at the last place's
  sync sample, so a place before it in the same range would get no samples. Needs its own
  design (mp4box's seek point) and a slow-line A/B (`tools/bench-ab.mjs --rate`); on a local
  file the preview is ready in about 35 ms.
- An iframe the page takes out (no `beforeunload`) never sends `FRAME_REMOVED`: its frame and
  sources stay in the background until the page navigates. Memory only; nothing acts on them.
- Synced audio (a video delay set) follows play, pause and seek made on the element itself -
  Firefox's picture-in-picture window - only at the next `watcherLoop` round, about a second
  later; media keys go through the client and are followed at once. Forwarding the element's
  own events has to keep the resync guards (`SyncedAudioPlayer.test.mjs`: a pause during a
  resync, a resync after destroy) and wants a test of its own.

## What a third review found (2026-11-14)

Six agents read the branch against main (buffering, the background and content scripts, the
player core, the interface, the tools and workflows, and the reload report above). Each finding
was checked against the code; what was fixed has a test that failed before.

Regressions of this branch against main, fixed:

- **A player opened on a page that had played for a while read up to 19 stream pieces first.**
  The branch stopped reading each `.mp4` piece as it is detected (below, "A stream's pieces are
  not read ... one by one"), and `StreamLengths.settle`, which a player's request for the page's
  streams waits on, then read every one of them, four at a time. It reads only the newest unread
  file of a shape that was read as a piece (`unreadOf`): the one that would play, were it a film
  after all. `StreamLengths.test.mjs`.
- **A second video named like the first got the first one's captions.** The captions on the
  page are asked for once per stream, and "the same stream" was any file of the same shape
  (`lesson-1.mp4`, `lesson-2.mp4`). Now not when one of that shape was read as a film; where none
  was read (a tab that is off), a file counts as the next piece only within 15 s of the last
  (`isRepeatPiece`). `backgroundDetection.test.mjs`.
- **A carried fullscreen stayed on a page that never names itself.** The next episode's page
  named itself, no player took the fullscreen, and the user went on to a PDF or an error page
  (no content script): the window stayed fullscreen. The instructions now end when their page
  leaves the tab (`FRAME_REMOVED`) or at the first address without it, whichever comes first
  (`endContinuation`). `backgroundFullscreen.test.mjs`.
- **MP4: a start set before the element had data reset the player twice.** The mark that tells
  a seek made through the setter from one the element makes itself (`ownSeek`) was no longer set
  at `readyState` 0, so the element's seek to that start, once it had its metadata, was taken for
  a foreign one and aborted the range just asked for (a seek preview pointed at while it loads, a
  sound set to start late). Set again for a start past 0; a start at 0 still sets none (no seek
  follows, and the stale mark was the bug fixed on 2026-11-13); dropped at `loadeddata` if no
  seek came. `mp4OwnSeek.test.mjs`.

On main as well, fixed:

- **A fragmented MP4 in a download window stopped downloading ahead after 19 s.** A player that
  does not keep the whole video (a private window, "download all" off, a video too large) keeps a
  window around the playhead, by the fragments' times. A fragmented MP4's ranges have times only
  once parsed; those downloaded ahead have none (-1), and counted as long behind the playhead
  once that passed 19 s: no download ahead started any more, and each range downloaded ahead was
  let go of at the next tick. The file came on the player's own connection only. Such a range is
  now placed between its parsed neighbours, or after them at the pace they had
  (`network/UntimedSpans.mjs`); one nothing places yet is downloaded and kept. The RAM budget's
  branch for them asked for "not finite" and never ran (-1 is finite): `isTimed` now.
  `UntimedSpans.test.mjs`, `FastStreamClient.test.mjs`.
- **An HLS segment whose connection went dead held playback for two minutes.** hls.js gives its
  loader the longest a whole load may take as `timeout` (120 s for a segment), and `FetchLoader`
  takes `timeout` for how long nothing may come. `HLSLoader` caps it at the 30 s every other
  download has (`STALL_TIMEOUT_MS`). The retries are as they were, and not as this file said
  above until today: a segment hls.js asks for itself goes with hls.js's `maxRetry: 0`, so
  `FetchLoader` does not retry it; `HLSLoader` reports each failure to hls.js, which asks again
  (twice as an abort, then as an error, its own policy from there). The six retries are those
  of a download ahead and of DASH and MP4. `HLSLoader.test.mjs`.
- **A player whose disk folder another player deleted stored nothing on disk any more.** A live
  session with no heartbeat for a minute (the computer slept) is a dead one to the next player
  that starts, which deletes its OPFS directory (`prune`). Every write of the session failed
  from then on. Its directory is made again at the next write or heartbeat (`sessionFile`); what
  was in it is downloaded again as it is needed (lost data was handled already).
  `opfsStorage.test.mjs`.
- **Escape did nothing in a dropdown's name field** (the sound profiles'): it goes on to the
  player now, as from its other fields. `playerFieldKeys.test.mjs`.
- **A link opened by the web player had the player as its opener**: `noopener`, as the update
  notice's link had before it came through `EnvUtils.openExternalURL`. `EnvUtils.test.mjs`.
- Tools: `verify-linux.mjs` ended with 0 when its script could not be started or was ended by
  a signal; the dev launchers the same; `cut-release.mjs` refuses another branch than main
  before it commits (release.yml refused the tag only once it was on GitHub); the launchers say
  so on a newer Node than `.nvmrc`, where web-ext could not connect to Firefox (Node 27).
  `localeKeys.test.mjs` now reads `data-i18n-placeholder` too.

Two fuzz tests came with it (fast-check). `backgroundMessages.property.test.mjs`: any sequence
of the messages a content script may send, with any contents, from any frame or tab, throws
nothing in the background, and a page that plays a stream afterwards still gets its player; no
message that only FastStream's own pages may send does anything from a content script; and
`backgroundMessages.test.mjs` now says a type is open to content scripts only when one sends it.
`untrustedInput.property.test.mjs`: the small parsers of a file's first bytes, an answer's
headers, an address, the user's site entries and a page's title take any input, answer in the
shape their callers read, and take no time on 100,000 characters made to backtrack. Neither
found a bug; a throw planted in `FRAME_ADDED` was found at the first try.

Looked at and left:

- Starting the downloads ahead at once after a seek, not at the next tick or finished
  download (up to 1 s later): started before the player's own request for the segment at the
  new place, they would make that segment a download ahead (`'auto'`, not `'high'`).
- The key a kept buffer waits under (`BufferStash`) has no tab in it: of two tabs with the same
  video on the same page, loaded again within the same 20 s, one takes the other's buffer and
  the other downloads again. With the tab in the key, a tab closed and opened again (a new tab
  to Firefox) would never get its buffer back, which is the commoner case.
- The disk space a player plans with is read once, when its video starts, and each player
  plans with 60 % of what was free then: several large videos on a nearly full disk could plan
  for more than there is. Not reproduced; a write that fails is handled (the fragment is
  downloaded again when needed).
- After the event page was started again, the first player of a tab is counted only at the
  tab's next message, not at its `PING` (a reviewer's finding, on main as well; its effect was
  not looked into, and nothing was changed).
- The progress bar's width is written at every video frame of a video under 5 minutes (so a
  short clip's bar moves evenly), four times a second for a longer one: by design.
- Loading `sortable.mjs`, the subtitle search and `gif.mjs` only when first used (176 KB of
  1.4 MB the player loads at its start): not measured and not built. Each is a way for a menu
  to open late, and what it could save is the parsing of an eighth of the player's code.

## The polish round (2026-11-15)

What the review of 2026-11-14 left open, done or measured on main, before the review round of
2026-11-17.

- **An MP4 start that gets nowhere no longer runs its loop every millisecond.** While the
  player waits for its first frame (`needsInit`) the main loop ran at the urgent pace (1 ms,
  4 ms in Firefox) for as long as it took, and for good when the element could not decode the
  data. It runs so only for 2 s after the start last got somewhere - an append (`updateend`), a
  seek, a play - and then at the steady 50 ms; `loadeddata` and each append wake it at once.
  `LoopPace.mjs` holds the choice (`LoopPace.test.mjs`). A/B against main
  (`tools/bench-ab.mjs --scenarios mp4`, 7 rounds), with the files local and on a 12 Mbit/s
  line with 150 ms to the first byte: every measure "same" (first frame 562/561 ms local,
  887/879 ms slow; seek to 80 s and playing past it 349/350 and 1839/1851 ms; wake-ups while
  playing, paused and ended 25.0/9.5/9.4 a second on both). The change is for a start that
  never gets its first frame, which the benchmark does not play.
- **A fragmented MP4's keyframe index takes in only the new samples.** `refreshSampleIndex`
  filtered and sorted every sample of every track again after each range: 7.7 ms a range on a
  2-hour file (Node, synthetic samples: 216,000 video, 338,000 audio, every audio sample a
  keyframe), on the player's thread. `addKeyframes` (`SampleIndex.mjs`) sorts in only what
  mp4box added since: appended when it all comes later (a file played on: about nothing),
  merged in otherwise (an earlier part read after a seek back: 0.75 ms). mp4box builds a
  track's list once, at the moov, and only appends to it, so the result is the full sort's,
  ties included (`SampleIndex.test.mjs`, a property test). `setFragmentTimes`, run with it,
  stays linear in the samples (a binary search per range, then the range's samples).
- **One fragment status for the three requesters.** DASH's, HLS's and MP4's fragment requesters
  kept a fragment's status in three copies of the same 40 lines; `players/FragmentStatus.mjs`
  holds it (`FragmentStatus.test.mjs`). DASH's `preProcessFragment`/`postProcessFragment`
  hooks, which no player had, are gone from `DashFragmentRequester` and `DashLoader`. Their
  postProcessor stays as one that changes nothing: a download with none keeps its pieces for a
  watcher that might join on the way (`DownloadEntry.onChunk`), and nothing reads a DASH
  download's, so it held a second copy of each while it loaded (`DashLoader.test.mjs`).
- **A dropped `.fsa` archive is read from the File.** `parseFSAFile` fetched the file's own
  object URL in Range requests (`RequestUtils.httpGetLarge`, its only use, now gone) and read
  the length back from `Content-Range`; it reads `file.slice()` chunks now, the next one
  ahead as before.
- **PC-4, measured and not built.** A body read in 64 KiB pieces and joined at the end holds
  its bytes twice at the peak; one buffer the size of the `Content-Length`, written in place,
  was to hold them once. Measured in Node with a 64 MB body: the peak was 128 MB as it is and
  123.8 MB written in place, the time the same. The pieces are freed only at the next garbage
  collection, which comes after the copy either way, so the body is in memory twice all the
  same.
- **CS-7, measured and left.** The content script walks the page and its shadow roots on a
  click or key (at most every 2 s, in the frame that got it). In the page's own realm the walk
  takes under 1 ms for 10,000 elements, 2 ms for 50,000 and 15 ms for 200,000; from the
  content script (through Xray wrappers) 3, 17 and 72 ms. Asking only for open-or-closed shadow
  roots, or a live `getElementsByTagName` list, changes nothing (4/18/80 and 3/17/69 ms): the
  cost is the iteration. A walk spread over idle time could miss a play that comes right
  after the click, which is what the walk is for.
- **Zero motion, in the stylesheet itself.** `fluidplayer.css` declared 20 transitions and 2
  animations (and the "shaking" keyframes) that the global override cancelled; they are gone,
  with the rules and selectors nothing in the player uses (`.no_volume_bar`, the playback-rate
  menu's, the pseudo poster, `.freeze`'s buffered bar), and `options.css`'s `#submitter`.
  `playerA11y.test.mjs` now fails on any transition, animation or `@keyframes` that is not
  `none`. The locale key `options_general_vischangeaction_pip` (a choice removed long ago) is
  gone from the 16 locales.
- **SEC-3**: `patched-libraries.yml` in two jobs (`docs/notes/workflows.md`, "Patched libraries:
  two jobs").
- **R-1** was done already: `update-prs.yml`'s concurrency is per job.
- **A second review of the round's diff** (the Claude API, with the changed files): seven
  claims, each checked against the code and each real - the rename, cache and pull-request read
  of SEC-3 above, the DASH pieces above, two in `tools/same-code.mjs` (a template's raw text, a
  name not in ASCII) and a motion check that saw shorthands only. All fixed, with a test each
  that fails without its fix. Writing `same-code`'s own test found one more: a removed
  statement was reported at the enclosing node's line.

The second pass: the three largest files, each reviewed whole through the Claude API (with
line numbers), every claim checked against the code. Fixed, each with a test that fails
without its fix (but one):

- `FastStreamClient`: `wantsNetwork` read a fragment without times as -1, behind the
  playhead, where `predownloadFragments` places it (`windowSpan`): a background player told
  its peers it wanted nothing it would download. "Buffer ahead" is taken anew each tick in a
  private window, for a live stream and without a bitrate: the fit in the RAM share only
  lowered it. The seek preview's context is stored with the preview it belongs to: a build for
  a replaced video took it over, and its error destroyed the shown preview. A player that
  could not take its source lets go of its listeners and its once-a-second wait for a picture.
- `content.js`: an exit asked of a windowed fullscreen or miniplayer never entered entered it;
  the pop-up guard missed a player in a shadow root, the pending-player watch missed one taken
  out of a shadow root, and the link-click check missed a link inside one (composedPath);
  "Display", "Autoplay", "Replay", "Playlist", "Playback speed" and any "player-..." class were
  clicked as play buttons (`saysPlay` takes those words out, in any case, and looks for "play"
  in what is left: "playbtn", "bigPlay" stay); a redirect to the player that did not happen
  stopped every later leave report (the redirect now owns only the first `beforeunload` after
  it, not a time: an old page that unloads slowly must not report itself gone);
  `pauseAllWithin` and `loadedMedia` skipped closed shadow roots. The test page
  (`contentDom.mjs`) now runs an observer only for its own tree, as Firefox does.
- `background.mjs`: "Clear Sources" in a player tab was undone by the next stream another tab
  found (the tab keeps the entries other tabs held at the clear, not a time: a page's report
  keeps its request's time); "Open link in player" went to MPV on an allowlisted site, also
  through a first `about:blank`; an Off whose question to the tab outlasted an On clicked
  meanwhile reloaded that On's player away (no test: the question waits only after a restart);
  the next-episode request of a player in a top frame was asked of the player itself.

The fixes themselves went through a second API review. Kept from it: the play-button words, the
clear by entries, the redirect's `beforeunload`, the `about:blank` step, and the preview's
context let go of when the preview is switched off. Dropped: a next-season link put into the
page so it could navigate. A link out of the page navigates by the HTML spec (only other
elements must be in the document), and in the page it passed through the page's click handlers.

Checked and not real: page qualities and fresh links carrying a source's headers elsewhere
(the background keeps both to the source's host); a `resetPlayer` that rejects (`FSBlob.clear`
never does); the container download's 30 s timeout during a save (the player answers at once,
`forceDirect`); unguarded `localStorage` (only the unhosted web build could refuse it).

Looked at and left:

- Two parent walks in `content.js` differ (`getParentElement` the light tree, `flatTreeParents`
  the flat one): which element the miniplayer takes would change with them, a behaviour change.
- A tab closed in the milliseconds of a cold start's storage read can have its state saved
  back once: a stale entry, nothing more.

- `SaveFile.add` copies a view of a fragment (`slice()`) before handing it to the OPFS worker:
  the worker takes the buffer (transferred), and the fragment's buffer holds more than the
  mdat. Writing a view in the worker would spare one copy of each fragment, a memcpy of a few
  MB, for a change to the worker's protocol.
- The progress bar reads every fragment of the level per fragment event (about two a
  fragment) and writes the DOM only where something changed.
- Skipping a `saveTabState` write whose state is the one written last: most writes come with
  an address change, and the address is part of the state.
- The settings sliders save once a frame while dragged (OP-6) - not at every input event, as
  the review of 2026-11-14 had it.
- `content.js` keeps a copy of `SubtitleUtils.decodeSubtitleBytes` and `MpvTarget.mjs` builds
  what the mpv helper built until host 14, byte for byte: a classic script cannot import a
  module, and the helper is a program of its own. Each copy has a test that keeps it the same
  (`decodeSubtitleBytes.test.mjs`, `MpvTarget.test.mjs`).
- The site scripts in `chrome/custom/` (bilibili, Facebook, Instagram) are still in the
  manifest. Retiring them once the general detection is shown to play those sites (the owner's
  rule of 2026-10-28) needs those sites tested, signed in: for the owner.

## What glm's review of MPV mode found (2026-11-16)

- **MPV autoplay leaves a tab that went on to another site alone.** The user can take the tab
  of mpv's stream to another site while mpv plays. The episode's end (or mpv's next key) then
  asked that site's page for its "next" link and clicked it: the user's page went away under
  them, and its video replaced the series in mpv. The watch now keeps the site the stream went
  from (`MpvWatch.site`, its host). On another site, the episode the series' page linked to
  opens in a tab that is not shown, as for a closed tab (his wish of 2026-10-27,
  `goToEpisodeFromSiteLeft`), and the countdown does not ask the foreign page either. A host,
  not a page: the series' next page, a reload, and an address the site's script changes all
  stay on it. (Since 2026-12-24 the page counts, not the host: #1062, #1065; `docs/notes/mpv.md`, "The page the
  stream came from".) Tests: `backgroundMpv.test.mjs`, "goes on the same way when the tab went on to
  another site" and its control.
- **`mpvStandInPage` and `mpvPage` are kept over a wake** (`PersistedTabFields`). Without them, a
  woken background took the toolbar's click on an On that stands in for MPV (#671) for On -> MPV:
  the page reloaded, and Off came one click late. Test: "turns the tab off at the toolbar's next
  click after Firefox stopped the event page too".
- Left as they are: the episode links read at a hand-off are dropped when the tab closes during
  the read (a second at most, before mpv's window is even up); a hand-off that throws keeps
  `mpvAutoOpened` (no reachable throw: `tabTitle` catches, and the hand-off answers `{ok: false}`);
  `watchNextEpisodeArrives`' timer dies with the event page (only its "no stream" note is lost).

## The whole-repository review, second part (2026-11-16)

The rest of the repository read through by me and, file group by file group, by glm (UI,
menus, subtitles, utils, options, players, release tools, workflows, storage, the saves'
remuxers, vtt.js). Kept only what the code proved; each fix has a test that fails without it.

- **A source's headers stay on its own site.** The headers captured with a source (its Cookie
  among them: Firefox's webRequest gives it) went with every request the loaders made for it,
  also to a segment, key or playlist on another site (a CDN, a key server). Now
  `sourceHeadersFor(source, url)` (`VideoSource.mjs`) gives them only for a URL on the
  source's own site (`siteOfHost`: the last two labels, three under a public second level such
  as `co.uk`, a trailing dot dropped first), and the headers without credentials otherwise. Used by `HLSLoader`,
  `HLSFragmentRequester` (segments and keys), `DashLoader` and `DashFragmentRequester`.
  Test: `sourceHeaders.test.mjs`.
- **The settings file:** the export left out nothing, the mpv path too (it names the Windows
  account); an imported `keybindsVersion` above this build's was kept, and no later layout change
  ever applied; an imported number only had to be a number (-5 GB of RAM, an Infinity of
  buffer, a zoom of 1e9). `options/SettingsFile.mjs` does all three. Test: `SettingsFile.test.mjs`.
- **Long or hostile input:** `page-qualities.js` built a URL for every `<source>` of a page
  (now it stops past its maximum); `xml2vtt` sliced the rest of the cue list for each cue with no
  end (150,000 cues: 7.7 s, now 0.1 s). The error report put the whole stack into the issue's
  address (52,777 characters, which GitHub refuses) with the extension's install id; it is
  clipped, and the id replaced.
- **UI:** a click on a source that is still loading started it a second time
  (`SourcesBrowser`); a volume changed before the stored one was read was overwritten by it
  (`VolumeControls`); GIF recording in a background tab never ended (no rAF there) and a
  tainted canvas threw out of the loop (`LoopMenu`); the subtitle syncer drew bars before the
  video had a length (`SubtitleSyncer`).
- **The saves:** data no demuxer takes failed with "Cannot read properties of undefined
  (reading 'demux')" (the transmuxer dropped its own error).
- Not changed, and why: an fMP4 HLS level never reaches `samplesFromMoof` (HLSPlayer routes it
  to DASH2MP4), so a packager's trun flags cannot fail there; dash.js's `processCues` (vtt.js's
  `determineBidi` recursion) runs only with a rendering div, and none is attached. (vtt.js's
  parse per text and its region scan: fixed the next day, below.)
- **Dead code and repeats** (a scan of every first-party export and file, and of runs of 8+
  repeated code lines): gone are `npmLockVersions` (security-overrides; no caller, the repo's
  lockfile is pnpm's), `compareFiles` (ast-compare; every user imports `compare`) and the host's
  `allowedIpcCommand` (only a test called it; host 23). One function each now does what two
  copies did: the language filter of `LevelManager` (`bestLanguageMatches`) and the host's
  answer for an open mpv (`answerOfOpenMpv`, launchMpv and playMpv). Kept as copies on purpose:
  the BOM/charset sniff in `content.js` and `SubtitleUtils` (a classic script imports nothing),
  `withFragmentTag` in `MpvTarget` and the host (the host is a program of its own). No file is
  unreferenced. (The two analyzers' start: shared the next day, below.)

## What glm's review of the download layer found (2026-11-16)

- **A queued download whose last request gives it up leaves the queue at once**
  (`DownloadManager.letGo`). hls.js and dash.js give up their segment at a seek. When that
  segment was still waiting in the queue, `abortWatcher` marked it failed but left it there, and
  `canGetFile` refused every download ahead until a finished download moved it to the head.
  `removeFile` already took entries out this way. Test: `DownloadManager.test.mjs`, "leaves it
  when its last request gives it up".
- **An error answer's unread body is cancelled at once** (`FetchLoader.loadInternal`). A
  retry's teardown aborts its attempt, but a final error (a 4xx, the last try) held the body,
  and with it the connection, until garbage collection: once per fragment of a link that ran
  out. Test: `FetchLoader.test.mjs`, "lets a final error's unread body go at once".
- **What was pinned when the room ran out still goes to disk.** `updateHasDownloadSpace` pins
  every downloaded fragment (GRANDFATHERED) so that it is not deleted. `keepWithinMemoryBudget`
  then skipped those fragments entirely, so the ones held in RAM never left it, "full" stayed on,
  and nothing more was downloaded ahead for the rest of the video. Now they are spilled
  (written to disk), never freed. A fragment a save holds (SAVER) stays in RAM as before.
  Test: `FastStreamClient.test.mjs`, "writes what was kept for good ... to disk".
- Checked and left as they are: the MP4 player halving its read-ahead after a
  QuotaExceededError and never growing it back (the quota is fixed for the file's bitrate, so
  growing back would only hit it again); a Content-Range total over `MAX_FILE_LENGTH`
  (`lengthFromAnswer` already answers 0 for one).

## What the second review found in storage (2026-11-16)

- **The memory sink's save** (`StreamSaver.mjs`, a private window's streamed save) put a chunk
  the Cache API had let go of into the file as the word "undefined", behind a "Save complete":
  the guard `SaveFile` got for the same fault was missing there. Now the save fails ("A piece
  of the saved file is gone"). Test: `StreamSaver.test.mjs`.
- **`FSBlob.deleteBlob`** waits for the blob's write to end, then cleared the identifier again;
  a fragment downloaded anew under it in that time was lost and downloaded a third time. Now a
  blob saved again meanwhile is the new save's, and stays. Test: `opfsStorage.test.mjs`, "does
  not let a delete take away a fragment saved again while it waited".
- **IndexedDB at unload:** the beforeunload loop closed the databases over the list `close()`
  splices, and skipped every second one. It runs over a copy. Test: `IndexedDBUnload.test.mjs`.

## The background audit, MPV mode (2026-11-17)

- **A hand-off still being prepared sends nothing once its page, its tab or MPV went.**
  `openInMpv` waits up to 1.5 s for a master playlist's read (`hlsQualityChoice`), and the
  allowlist sends a page's first stream at once. mpv then started for a page the user had left,
  a tab they had closed, or after they turned MPV off. The caller notes the tab as the hand-off
  begins (`handOffStillWanted`, before its first await), and `openInMpv` asks right before
  `Mpv.openStream`; the player's own button has no such check. The page counts as left only
  with a new document in frame 0: an address the page sets itself (pushState, `?t=`) counts a
  new `mpvPage` too, and its stream was dropped (the Claude API review of #738). The answer
  `{ok: false, dropped: true}` is dropped by the callers: shown, Off put a "!" on the button.
  Tests: `backgroundMpv.test.mjs`, "a hand-off still being prepared ...".
- **A repeat play during an unanswered send no longer pauses the page.** The MPV key's repeat
  rule paused at once; when mpv then failed (no helper, copy-protected, Firefox VPN), the page
  stayed paused. A success pauses the page anyway (`pauseAfterHandOff`). The mark is kept in
  memory only: after a wake, a repeat pauses as before. Test: "the same video played again
  while its send is answered".
- **MPV autoplay's next episode on another allowlisted site goes through its pick.** The
  allowlist's start by address (500 ms after the address change) sent the newest stream, an
  ad's, before `pickNextEpisodeForMpv` had the lengths; the episode was then dropped. Test:
  "sends the longest stream of a next page on another allowlisted site too, not its ad".
- Rejected: the player button's 3 s repeat guard ignoring the tab and start time (a repeat
  click on the same stream within 3 s is what it guards against); a stale `time-remaining`
  reply ending the next file (the helper relays commands and events over one mpv connection,
  and mpv answers `get_property` synchronously, before any later event).

## The final review of the whole repository (2026-11-17)

Codex read the MP4 player and the tab turns, Claude's API reviewer the diff. Each fix has a test
that fails without it.

- **A range's whole answer gets the same start check as its pieces.** `feedPiece` refused a 206
  whose `Content-Range` starts elsewhere than the range asked for, but the finished range's
  handler then appended the whole answer at the asked place (its fed bytes were 0). It now plays
  the file directly (`RangeAnswers.startsElsewhere`; `mp4FileLength.test.mjs`).
- **A file that ends without a moov is an error**, not a wait for good: mp4box reached the end
  without metadata, the last range was counted as read, and `runLoad` found nothing more to do
  (an interrupted recording: `ftyp` and `mdat` only).
- **A fragmented file without `mehd` ends where its last sample ends** (`sampledDuration`): the
  summed sample lengths left out the first moof's `tfdt`, so a file cut from a longer recording
  (10 s to 12 s) said 2 s. The edit list's start is taken off, as Firefox's demuxer does
  (`Edts::mMediaStart` in `MoofParser.cpp`); its empty-edit delay is not added.
- **A regular MP4 that keeps its audio apart from its video plays directly** (`apartBy`, more than
  5 s apart at the start). The ranges take their times from the video and are read no further
  than `maxBufferLength` past the playhead, so the audio stored after all the video was never
  read, and nothing played. Reading each track's ranges by its own times would let FastStream
  load such a file in ranges too; no such file has been reported, so it plays directly. Only the
  audio track chosen at the start is checked: a file whose other language track alone is stored
  apart still stalls after a switch to it.
- **Only a finished speed test tells the other players a server limits each connection**
  (`DownloadManager.perConnectionFound`): a test cut short by failures or a removed downloader
  kept the guess of its last round (follow-up of the tab-turns fix above).
- **Two `DownloadManager.reset()` calls that overlap add the downloaders of the newest only**:
  both waited for the storage to clear, then both added theirs.
- **content-cleanup's bfcache tests try a round up to three times** (`untilCached`). Firefox keeps
  a replaced load's request in the docshell's load group ("Save of .../cleanup blocked because
  document has request .../clip.mp4", CI run 44121075279), so now and then the page is not cached
  through no fault of the extension's. A repeated round goes into `logs/retried.jsonl` as suite
  `classic-<build>-bfcache`, so the weekly flaky-specs issue counts it.

## The background audit, player (2026-11-17)

- **Length reads send login headers only to the master's own site** (`sourceHeadersFor`, as the
  player does): a variant on another host got the master's Cookie and Authorization.
- **A refused header rule no longer fails a length read.** Firefox refuses a `set` with no value
  (`header-rules.e2e.mjs`); the read then went unread, and the stream was never marked
  copy-protected or page-only. It reads without the headers now, as `MpvSubtitles` does.
- **A header rule's `#fragment` is harmless.** Firefox 160 matches `urlFilter` against the URL
  with its fragment (`header-rules.e2e.mjs`, "a URL with a #fragment"), though the request
  never sends it.
- **Firefox VPN: a host whose proxy changes kind is listened for again.** The listener only
  covers hosts behind a proxy FastStream can copy (http, https); a host that went from MASQUE to
  https stayed out of it. Test: `VpnProxyMirror.test.mjs`.
- **TabTracker: a frame already forgotten is not forgotten again.** Firefox keeps a frame's id
  across navigations, so a late FRAME_REMOVED removed the frame's next document
  (`isTracked`). The saved states read at a wake no longer drop a player page frame noted
  meanwhile. Tests: `TabTracker.test.mjs`.
- Rejected: `DETECTED_SOURCE` without an address check (pages cannot send it; site scripts
  send only `data:` URLs); length reads shared across containers (the same URL, and the data
  stays in FastStream); an unbounded read queue (each URL is read once, pieces are skipped,
  every fetch ends within 8 s); `tabs.onUpdated` re-creating a closed tab (only the first
  `ensureOptions` after a wake, and the next wake prunes it); the container download's 30 s
  timer (the player answers right after its anchor click).

## The content-script audit (2026-11-18)

Three reviews (Claude API, Codex, glm in six parts) of `content.js`, the site scripts and the
small content scripts; each claim checked against the code, each real one fixed with a test
that fails without it.

- **Next episode by an "Episode N" list** needs this page's own link in the list. When none
  matched, every "Episode N" link was taken for the current one, and the first one's neighbour
  (episode 2) was followed from any episode.
- **The page's own `beforeunload`, `pagehide` and `pageshow`** (`dispatchEvent`, `isTrusted`
  false) are ignored: a page could make the background forget its frame and its streams.
- **The replaced element itself is paused** when it is the page's `<video>` (`pauseAllWithin`):
  `querySelectorAll` lists only what is below it, and the hidden original played on.
- **Leaving windowed fullscreen** gives an element its old `display` only while it still has
  the fill's `none !important`: a menu the page closed meanwhile came back.
- **The player's iframe is `box-sizing: border-box`**: it gets the element's outer size and its
  border, which made it larger by the border.
- **Page qualities resolve against `document.baseURI`** (`<base href>`), as the page's own player
  does, not against the page's address. A `<video>` with more `<source>` elements than a menu
  holds is not read at all (each read goes through Xray on the page's thread).
- **Episode words that are not ASCII** (`épisode`, `episódio`, `bölüm`) are matched in the
  decoded path (`decodeURI`, reserved characters stay encoded): the address gives them
  percent-encoded, and the series guard and the season's rollover were off on such sites.
  One back from episode 10 is tried as 9 and as 09. The changed number is written into the
  address's own path (`rawIndex` finds the same run of digits there), never the decoded one:
  the URL setter encodes again its own way (`%c3%a9` came back as `%C3%A9`, `%27` as `'`), and
  the candidates are compared with the page's links as they are.
- **The overlay guard** protects a layer only for a dialog in it that is shown: a closed one kept
  in the page (`display: none`) protected an ad layer for good. Shown is a box of its own or of a
  child, as an open `display: contents` dialog has only the latter. A dialog closed with
  `visibility: hidden` still counts: the guard hides layers that way itself, so a dialog opened
  in a layer it hid reads as hidden too, and must still give that layer back.
- **Instagram's fetch hook** copies no stream (`text/event-stream`, NDJSON, `json-seq`,
  `stream+json`): the copy of one that never ends was read and held for the page's life.
- Left as it is: a page that closes a menu with `display: none !important` during windowed
  fullscreen gets it back on leaving (the value is the fill's own; telling them apart needs a
  watcher on every element for a rare case).
- **REMOVE_PLAYERS' "no receiver"** is not logged: it goes to frame 0 at every address change,
  often before the next page's content script runs. This was the `Object { message }` seen in
  the console next to `remove_players`.
- Rejected, with the reason: the player iframe's entry kept after the page removed it
  (deliberate, `removePlayers` reports it; small); a click on a same-site link taking the player
  down before the page leaves (it lets the page into the back-forward cache; a link that only
  downloads gives the page its own video back); the closed-shadow-root video not taken over
  (the player goes only where open roots are, by design); Facebook and Instagram reporting the
  first new manifest of a batch (which one the player opens on a feed needs live tests);
  a descendant with `visibility: visible` in a hidden layer, media re-created inside a known
  shadow root, the opener key visible in the iframe's `src`, no flow control on page fetches
  (requests are segments or ranges), the hold released per frame (reverted design of
  2026-10-04), a hard-replaced bare `<video>` measured in place (hard replace only on twitch and
  vimeo, whose videos are wrapped), the miniplayer's whole-style restore (`updateMiniPlayer`
  rewrites it), and the input-time root scan (throttled to 2 s, and it must come before the
  play it is for).

## The player-core audit (2026-11-18)

Three reviews (Claude API, Codex, glm in seven parts) of `FastStreamClient.mjs`, `main.mjs`,
`VideoSource.mjs` and `SubtitleTrack.mjs`. Each claim was checked against the code, and each
real one is fixed with a test that fails without it.

- **A source change that a later one replaced while it waited its turn is skipped**
  (`setSource`). Before, it built its player, took the stashed buffer and could autoplay, only
  to be torn down.
- **What a rebuild keeps is armed by its own request** (`SourceStart`: `keepStorage`,
  `keepChoice`, `relink`, `rebuild`), in `setSourceInternal` before its reset. Armed by
  the caller, a rebuild that a pick replaced left them for the picked video's reset: its
  storage kept, the old version choice kept.
- **Autoplay and the remembered time.**
  - Autoplay that started at `canplay` while the player was still being set up was started
    again at the end of the setup, after the user had paused it.
  - A source with a remembered time (`storeProgress`) autoplayed from 0 and then jumped. It now
    holds like a source with its own time (`startPending`) until the lookup answers. The hold is
    at most `RememberedWaitMs` (3 s), because a blocked IndexedDB open never answers. A lookup
    that answers later is still applied, unless the user has sought meanwhile; skipped, the next
    save wrote the time played since 0 over it.
  - `disableLoadProgress` is now taken by the one source set for an episode the player went on
    to, and by the streams tried after it (`fallbacks.skipRemembered`). Before, it stayed for
    the client's life, and a source picked by hand later ignored its remembered time.
- **The reload without a failed codec** (`reloadWithoutFailedCodec`) builds the player again the
  way `recoverPlayer` does: at the second it was at, keeping what was downloaded
  (`keepStorageOnce`), with the audio track, and playing if it played. A codec that failed at a
  quality switch an hour in started the video over, paused, with the download deleted.
- **A player built again that fails before its first frame** is built again once more
  (`hasPlayed`). This is the "same broken place again" case that `BrokenMedia` skips past, which
  it never reached because the new source had not shown a frame yet. A source picked anew is
  not a rebuild: `playedSource` is cleared for it.
- **Live HLS.** hls.js gives a live stream a finite duration, so only `isLive()` tells.
  - `updateHasDownloadSpace` took a live HLS stream for a video that fits, so with "Download
    all" on nothing behind playback was ever freed.
  - Waiting at the live edge in its "last second" asked for the next video.
- **`play()` and `pause()` across a source change.** `resetPlayer` advances `playPauseTurn`, so a
  play that waited on the last source's player does not show "playing" over the new source.
  `pause()` pauses the separate audio only for its own turn.
- **A refused play in the interface is handled.** This covers the play button, the speed-up
  key, the loop menu, a dropped file and a pick in the Sources browser. Test:
  `uiPlayRefused.test.mjs`.
- **Web storage refused** (`dom.storage.enabled` off makes `localStorage` null). It goes through
  `utils/WebStorage.mjs`. `LevelManager`'s constructor read it unguarded, and the whole player
  failed to start. `setOptions` stopped halfway.
- **A seek preview that reports an error while its build still runs** is let go by that build.
  Before, the reload joined the same build, which then stored the broken player, and the preview
  showed "loading" for the whole video.
- **Login headers.**
  - They no longer go from an https source to plain http, its own site included: Firefox sends a
    Secure cookie over https only.
  - A link's `faststream-headers` is taken only as names with text values.
- **`main.mjs`.**
  - The carried fullscreen's Escape is answered once.
  - A `detectLanguage` that answers with an error (no result) threw in its callback. The promise
    never settled, and the background never got its answer.
  - The carried fullscreen and the keyboard now come before the subtitles are fetched.
- **A player tab is torn down at `pagehide`, not `beforeunload`.** A navigation answered with a
  download or a 204 left it dead, and a player tab does not load again by itself (a slow
  navigation there is the user's). A player in a page's frame still goes at `beforeunload`, for
  the back-forward cache, and loads again if the page stayed.

Rejected, with the reason:

- **Already guarded:**
  - Every failure route of the old player: the `ERROR` and `PLAY_DIRECTLY` handlers ask
    `isCurrentAttempt` before `playDirectly` and `reloadWithoutFailedCodec`.
  - `disableProgressSave` and the artwork state: `resetPlayer` clears them.
  - `fallbacks.next`: each request has its own fallbacks object.
  - The main context: `resetPlayer` destroys it before the next `bindPlayer`.
  - `autoplayNextVideo` is synchronous.
  - `autoNextRequested` after a 'clicked' that never navigated: `play()` clears it.
- **Not reachable:**
  - `BUFFER_TAKE` is answered synchronously by the background.
  - `StreamPick.played` never returns `[]`, and `pick` gets a non-empty list.
  - `SubtitleTrack.loadText` runs twice on one track: every caller builds a new track.
- **From the review of the fixes:**
  - The decode failures carried over a reload keyed on `source.url`: `withTimestamp` is a
    string edit, and adding then removing the time gives the URL back exactly (`?a=b%20c`,
    `?flag`, `?`, `#t=5` checked).
  - The new tests' fake timers and stubbed globals: the file's `afterEach` restores both.
  - `preload.mjs` with an `import`: `index.html` loads it as a module.
- **Small, and as designed:**
  - Work left after `destroy`: it runs only as the document goes, or before a frame's reload.
  - The object URL of an opened file is not revoked: it is a reference to the file on disk,
    freed with the page.
  - A superseded source's subtitles: they are the page's, not the stream's.
  - Asks past `AutoNextTries`: each needs a new `waiting` or stall at the end, so there is no
    loop.
  - Credentials on a shared host's other tenants (`*.github.io`): Firefox's public suffix list is
    not open to extensions, and the site rule stays as it is.

## The player-engine audit (2026-11-18)

Two Claude API reviews (MP4Player; the other engines), Codex, and glm in eleven parts, of
`chrome/player/players/`. Each claim was checked against the code. Fixed, each with a test that
fails without it:

- **MP4: a start time set before the metadata** (a resume, a seek preview) began segmenting at
  the sample there, and Firefox dropped the frames up to the next keyframe. `startSegmentation`
  seeks to the keyframe before it, as `resetHLS` does. Test: `mp4TrackEnd.test.mjs`.
- **MP4 save of a file read range by range** said nothing of streaming, and SaveManager opened
  no stream for `saveVideo` to write to (`canSave` gives `canStream`). A file found shorter while
  it saves (`endsAt` drops the ranges past it) threw on the missing range; it ends there now and
  stops the downloads it had started ahead. Tests: `mp4FileLength.test.mjs`,
  `saveDownloadsAhead.test.mjs`.
- **MP4 audio track chosen before the SourceBuffers exist** (at `MANIFEST_PARSED`) was ignored,
  and the first track was set up. Test: `mp4AudioOnly.test.mjs`.
- **A stopped or destroyed MP4 player** went on loading (`runLoad`), and `mainLoop` read the
  video after a listener of its own event had destroyed the player. Tests:
  `mp4FileLength.test.mjs`, `StallWatchdog.test.mjs`.
- **DirectVideoPlayer** set `src` on a player destroyed, or given another source, while its
  header rule was being set. Test: `DirectVideoPlayer.test.mjs`.
- **A separate audio player handed to Firefox's own player** (PLAY_DIRECTLY) kept running; it
  is dropped as on an error, and a refused `play()` of it is no unhandled rejection. Test:
  `SyncedAudioPlayer.test.mjs`.
- **DASH manifest and xlink URLs** were decoded before they were fetched: a signed link's `%25`
  became `%`, another URL. They are fetched as dash.js has them. Test: `DashLoader.test.mjs`.
- **DASH failures** were counted per representation and index, which start again in each period:
  the next period's segment failing once was taken for its third failure. They are counted per
  segment's bytes. Test: `DashLoader.test.mjs`.
- **An open byte range** ("first-", which a DASH `mediaRange` may be) had a NaN end: no Range
  header was sent and the file from its first byte came back as the range. It goes as
  `bytes=first-`, and a server that ignores Range has the rest of the file cut out. Tests:
  `DashLoader.test.mjs`, `FetchLoader.test.mjs`.
- **HLS AES key failure** while nothing awaited it (a segment aborted, or answered from the
  store) was an unhandled rejection. Test: `HLSDecrypt.test.mjs`.
- **HLS live segment tokens:** a stored segment not downloaded yet kept the URL of the playlist
  that first listed it; a live playlist renews its tokens, and the old one may have expired. It
  takes the latest URL while it is waiting. Test: `HLSFragmentStore.test.mjs`.
- **MP4 sample times for ranges** of a file whose samples are not in offset order searched the
  unsorted list. A copy sorted by offset is searched. Test: `SampleIndex.test.mjs`.
- **The remembered audio codec** was the exact string of the last hand pick: picking HE-AAC
  (`mp4a.40.5`) held every later pick, on every site, to that profile. It is matched by family.
  Test: `decodingAwareQuality.test.mjs`.
- **A separate audio MP4 player destroyed inside its own append** (its PLAY_DIRECTLY, answered
  by SyncedAudioPlayer at once) went on with the range: held it for good, or threw on the gone
  mp4box. Test: `mp4FileLength.test.mjs`.
- **A whole save of a file whose length is not known yet** (a 206 without Content-Range) wrote
  the ranges made so far and said it was complete. Such a player says `onlyLoaded`, and
  SaveManager saves what is loaded, after the partial save's question. Test:
  `SaveManager.test.mjs`.
- **DirectVideoPlayer** given the same source twice while its header rule was set started two
  renewals, one never stopped. Test: `DirectVideoPlayer.test.mjs`.

Rejected:

- A DASH segment failing for good raising ERROR twice: dash.js's own error after the start is
  not the player's (`isCurrentAttempt`, DashErrors).
- Codecs of an unknown family resetting dash.js for ever: Firefox's MSE refuses those codecs
  before they reach the decoder, and dash.js filters them.
- HLS `forgetPassed` walking from 0 each refresh: negligible next to the playlist parse.
- The decrypter failing pending decrypts at destroy: the entry fails and is downloaded anew.
- Short 206 bodies taken as whole: Firefox fails a transfer cut short.
- A failed decrypt storing a detached buffer: a post-processor that throws fails the entry,
  and nothing is stored.
- Low-latency HLS parts answered with whole segments: `lowLatencyMode` is off.
- An HLS loader reused without an abort: hls.js makes a new loader for each load.
- An HLS save declaring audio it has no init segment for: the merger is given none, and the
  remuxer reads the audio side only with its init segment.
- DASH representation ids repeated across AdaptationSets: the standard makes them unique
  within a Period.
- Save cancels overwriting each other: SaveManager chains every registered cancel.
- Dropped-frame samples spanning a hidden tab: a hidden tab is not steady, and that clears them.
- A save's fetcher retrying aborts for ever after a source change: resetPlayer cancels the save
  first.
- Live DASH storing fragments at indexes near now / segment duration: extraction gets no
  segments of a `$Number$` template (dash.js lists from index 0, which a live stream no longer
  has, and the patched `getAllSegments` gives none past 100000), and a SegmentTimeline's indexes
  count within the listed window. Requests for the rest go through the loader's fallback.

## The utils and options audit (2026-11-18)

A Claude API review and glm in three parts, of `chrome/player/utils/` and
`chrome/player/options/`. Each claim was checked against the code. Fixed, each with a test that
fails without it:

- **`OptionsStore.replace` wrote the page's whole copy.** A settings page holds the options it
  read; a save made elsewhere since (a player's settings, the background's mpv switches) reaches
  it only through UPDATE_OPTIONS, which the background sends to the tabs it knows, and through
  the visibility observer, which a tab switch does not fire. Its next save put the other save
  back. A save now writes only the keys that differ from what the page last read or saved, over
  the options as stored now, one save after the other; when the stored ones differed, the page
  takes and shows them. A reload waits for the saves on their way: read before one was written,
  the page showed the value it had just replaced. The store keeps a copy (`#saved`): the page
  changes the object it was given in place.
- **The error report** scrubbed the extension's address (it names the install) from the stack
  only; Firefox's message for a module that failed to load holds it too.
- **An archive's source headers** were taken as the file had them. A crafted `.fsa` could have
  the player send a Cookie or Authorization of its choosing, which a crafted link cannot
  (`withoutCredentials`); the reader strips them as the writer does.
- **The options page's fields** got `role="button"` (`setupTabIndex`): a screen reader said
  "button" for every check box, without whether it is ticked, and for every text field. They
  get Enter only (`setupKeyPress`).
- **`StreamLength.fromMp4`** pointed past the end of a file that had ended with no movie
  header: one more request for nothing.

Rejected:

- Two saves in the same millisecond taken for one echo: harmless now that a save writes only
  its own keys; the page shows the other save at its next reload.
- `MediaTitle` dropping a title word like the site's name ("Max Payne | Max" on max.com
  became "Payne"): keeping it where the site names itself apart kept "FMovies" in "FMovies Dune
  | FMovies". The two cannot be told apart, and the search's title can be edited.
- Typed text lost to a reload during the 400 ms save wait: needs a save elsewhere inside those
  400 ms.
- `dashProtected` and a self-closing AdaptationSet: the entry it makes holds the next set's own
  tag and content, and the verdict is the same as without the empty set.
- `xml2vtt` and TTML: it reads timed-text XML (`<text start dur>`); TTML comes only as a
  dropped `.xml` or a subtitle URL, and parses to no cue, which the player reports as no
  subtitles. Reading TTML would be a feature (the doc comment no longer claims it).
- Its O(n²) look for the next start: it stops at the first later start, which in a file in
  order is the next cue.
- `downloadURL` and `lastError`: the background is gone only while the extension reloads, when
  the player page goes too.
- `RequestUtils.request` and an empty body: no caller sends one.
- Two `#EXT-X-STREAM-INF` tags before one URI sharing it: a playlist RFC 8216 does not allow,
  read as the comment says.
- The archive's sizes: `LargeBuffer.read` checks a length against the file before allocating.
- `closeWindows` clicking the close buttons of closed windows: each only hides its window.
- `formatDuration(Infinity)`: both callers pass only finite times.
- Decimal aspect ratios: the list holds none.
- `copyText`'s fallback result: it runs in the web build only.
- Imported subtitle and tool settings written after the broadcast: open players read them only
  when they start.
- A failed first options read, an unparsable `updateData`, prototype pollution and imported
  key bindings: the read fails only on a broken profile; `updateData` is only ever written by
  `JSON.stringify`; `mergeOptions` walks only the defaults' own keys and checks every binding
  with `isKeyString`.

## The UI audit (2026-11-18)

Two Claude API reviews and glm in five parts, of `chrome/player/ui/`. Each claim was checked
against the code; picture-in-picture was run in Firefox 160 (`picture-in-picture.e2e.mjs`).
Fixed, each with a test that fails without it (most in `interfaceControllerAudit.test.mjs`,
which imports the UI modules with their page as stand-ins and calls their real methods):

- **"Download paused" for good:** paused once everything was in, then resumed, the line stayed;
  the pause now clears what "all buffered" was shown for.
- **The visibility action** noted the visibility it acted on only after its play or pause was
  answered: a change during it was lost, and the video played on in a hidden tab.
- **Hiding the player and the visibility action** shared one "play again" flag: hidden, then the
  tab switched away and back, the player did not play again when shown.
- **Picture-in-picture and fullscreen refused** (a fullscreen the background could not give, a
  PiP request rejected) were unhandled rejections in every click and key: they are said on the
  console.
- **The progress loop on audio alone** waited for video frames, which never come; it uses
  screen frames when the video has no picture.
- **A live stream's progress bar** (a DASH live stream's duration is Infinity) previewed and
  dragged to Infinity, and a media element throws on such a seek. The bar does nothing there
  (no preview, no drag: `ProgressBar.hasEnd`), and the client's `currentTime` refuses a
  non-finite time.
- **Saving:** a question answered after the next video came started a save on it; a second
  click while a finished save's name was asked revoked that save's file; the mpv button
  clicked twice sent the stream twice. The button waits for the background's answer, but no
  longer than 15 s, and a send that throws (the extension reloaded) frees it at once: either
  left the button dead for the life of the page.
- **A subtitle URL** that answered after the next video came was added to it.
- **The silence skipper** turned on again within 100 ms of a new video ran two loops.
- **OpenSubtitles:** a refused request (a throttle) beside a title search that found nothing
  said "no results" instead of why.
- **The audio channel count:** an older counter failing to start after a newer one had
  counted set the output back to stereo.
- **"Choose an output…"** passed the chosen device to `selectAudioOutput`, which Firefox may
  answer with that device without showing its chooser; it asks with none now.
- **GIF:** the last frame drawn was never added (each was added when the next was drawn), and a
  loop shorter than one frame threw in gif.js; it is dropped and says so. The last frame lasts
  until the loop's end as it was during the recording: ending it turns a loop that was off
  before the GIF off again, and with it its end.
- **The resync tool's double click** edited the track the tool had when the prompt answered.

Rejected:

- Picture-in-picture throwing in Firefox: `requestPictureInPicture` is there since 153, and
  Document Picture-in-Picture since 151 (MDN's compatibility data, the floor is 153).
- Moving the player into the Document Picture-in-Picture window pausing it: run in Firefox
  160, it plays on into the window and back.
- `getAudioLevels()` undefined in the audio menu: the client answers an empty Map.
- `copySourceLink`, the subtitle save, `releaseWhenDownloaded` and the speed menu's storage
  calls rejecting: `copyText`, `downloadURL`, `whenDownloaded` and `setConfig` never reject.
- The fine time controls on a long video not starting the progress loop: their `start()` does.
- `dumpBuffer` leaving its stream open: `writeFSAToStream` aborts it on a failure.
- The subtitles menu's first click doing nothing: it starts with an inline `display: none`.
- An unbounded outline width: `SubtitleUtils.outlineWidth` caps it at 64.
- Subtitle settings saved at each key: a few small storage writes while typing.
- The subtitle bounds read on each time update: the reads are cheap while nothing changed.
- A sources row's Play going on after the row was deleted: the player is loading that source.
- Headers applied while typed: lines without a colon are left out, as intended.
- The media-session seek keys with no player: the client's `currentTime` does nothing then.

## The network-layer audit (2026-11-18)

A Claude API review of `chrome/player/network/`, each claim checked against the code.

Fixed, each with a test that fails without it:

- **RAM budget and a file under a new link:** a download taken over under a new link (`stored`,
  after a hand-off or FreshLink) keeps its data under the old key (`blobId`). `ramBytesOf`,
  `isInRam`, `isSpilling` and `spill` looked under the new key, found nothing, and the budget
  could neither spill nor free those bytes. They go through `blobKey` now.
  Test: `DownloadManagerHandOff.test.mjs`, "counts a file found under the new link in its RAM".
- **A downloader given back past the limit:** after a failure took one away, the speed test went
  on adding up to `downloaderLimit()`, and the one given back on a later success made one more
  than the option allows. Test: `DownloadManager.test.mjs`, "gives none back past the most
  downloaders allowed".
- **Hand-off moves after a new source:** `adoptOne` checked the storage generation only after
  the move, so every disk file of a long video was moved and then deleted while the next source
  started. It returns at once now, and `dropSession` takes the old session's files.
- **IndexedDB:** a `setup()` whose database did not open left its 5 s heartbeat running for the
  page (FSBlob drops the manager and goes on), and a failed request's own promise in `transact`
  was an unhandled rejection (the call itself rejects through `onerror`).

Rejected:

- A joining request replacing a running download's processors: every caller of one key goes
  through the same fragment requester, with the same processors.
- Archiving racing a removal: `saveBlobAsync` with `deferred` keeps the Blob synchronously.
- `record.blob instanceof Blob` across realms: BufferStash's hand-off is structured-cloned into
  the player's realm (`takeBackBuffer`).
- Stripping a signature parameter only for the link's own values (two files told apart by a
  parameter of the same name): after a FreshLink renewal the hand-off's link is the latest issue,
  and files under the earlier issue carry other values, so they were no longer found. No host
  is known whose files are told apart by a parameter of a name the link's signature changes.

## Firefox for Android, step 1 (2026-11-20)

Codex reviewed the change that lets the same build run on Firefox for Android ("Firefox for
Android" in `docs/notes/build-and-release.md`). It found no API Android lacks still used
unguarded in the background's start, the manifest's content scripts or the options page, and
nothing in `gecko_android` that signing or `updates.json` would trip over. Fixed:

- The options page hid MPV mode, and made no MPV suggestion, by the user agent alone: a desktop
  whose user agent says Android lost them for good, though Firefox answers `win`. Both pages
  now decide again once `runtime.getPlatformInfo` answers, either way, and the suggestion waits
  for it (`optionsMpvSuggestion.test.mjs`, "shows MPV mode and offers it once Firefox says
  Windows").
- The player never asked Firefox for the platform, so in Android's desktop-site mode, with MPV
  mode from a desktop's settings, it showed an MPV button that only fails. `ToolManager` asks
  and redraws (not covered by a test: the fake DOM cannot hold the player page).
- Two test assertions proved nothing: no helper message could be recorded once Android's API
  set had removed `sendNativeMessage`, and a message without an answer is `undefined` anyway.
  The tests now record each look for `sendNativeMessage` and each unhandled rejection; each
  fails without its guard.

## The cross-repository audit, FastStream and mpv-config (2026-11-19/20)

Both repositories as one system, from FastStream `bcff3dec` (1.3.82.218, helper 27) and
mpv-config `032984d`, mostly the path that hands a stream to mpv: the background's detection,
the play message, the helper's HLS package in `faststream-mpv-hls-XXXXXX` (`-p-` for a private
window), mpv-config's scripts reading `target.txt` and the `#fs-...` tags. Reviewed by
glm-5.3-flash (every change), Codex (gpt-6.1-sol) and the Claude API reviewer; each claim was
measured or read in the code before it was acted on. Merged as FastStream #772-#777 and
mpv-config #49 (2026-11-20), and the owner's decisions D1-D4 as FastStream #783 (helper 29)
and mpv-config #50, #51. Baseline: eslint 0, tsc 0, 4402 unit tests; mpv-config 216 static
and 1216 headless.

Fixed, each with a test that fails without it:
- **X1** A subtitle track over the helper's 1,048,576 UTF-16 units refused the whole stream
  (a 16 MB message since helper 27 has room for one): it is left out, with a warning (#772).
- **X3** A busy mpv (no answer within 6 s) had the helper remove the package while mpv's load
  of it waited: mpv lost the new stream and the one it played. The folder now stays, removed by
  its age, on the three paths that report busy (#773; private windows by D1, #783).
- **X4, X7** ffmpeg cuts a playlist's own address at `#` before resolving names relative to it:
  under a temp folder like `user#1` every master playlist failed after the helper had answered
  ok, and ffmpeg opened playlists planted beside the cut folder. Such a master is written with
  whole paths and read back as ffmpeg reads it, or refused (#773).
- **X5, X8, X10** The playlist check read lines unlike ffmpeg (measured with the ffmpeg
  program): whole lines where ffmpeg reads 4095 bytes, every kind of space trimmed where ffmpeg
  trims ASCII spaces only, any first line starting `#EXTM3U` accepted (#773).
- **X6, X12, X13** Faults in the audit's own fixes, found before any merge: a rewritten line
  past 4095 bytes, a relative temp folder resolved twice, and refusals of URI spellings and of a
  line cut inside a character that refused playlists ffmpeg plays (Codex; taken back, #773).
- **N1** The TTML reader rendered a paragraph once per time range its parts cut it into, with
  no limit: 16 000 spans (0.9 MB) took 31 s in Firefox, a 32 KB file of chained styles 29 s,
  0.9 MB became 32 MB of cue text. A work count (16 million units, about 2 s), a 5 s clock and
  16 MB of cue text bound it (#775; `subtitle-ttml` e2e). A file near the limit may be refused
  on a machine three times slower: the trade was accepted.
- **N2** An HLS package's size was checked after its whole text was built (one grew to 39.8 MB
  before the 12 MB refusal): it is counted while written, inside a line too (#776).
- **N4** The mpv notes described two refusals of master playlists the code does not make;
  corrected, with three assertions (#773).
- **T-1** `hidden-streams.e2e` took a player frame inserted between its two looks for the
  page's frame (11 of 30 CI jobs failed their first try); not a product fault (#774).
- **S-1, S-2** On a site whose player sits in `display: contents` wrappers (no box, 0 x 0), the
  player took the highest same-size parent and showed in a 100 px box or not at all. It takes
  the highest parent with a box (a test page 0 x 0 -> 640 x 360, a page of that site 0 x 0 ->
  894 x 503); the resize watch follows the nearest parent with a box, and the miniplayer lifts
  the player alone (unit tests only) (#777).
- **M1, M2** (mpv-config #49) A stream from the helper's package was buffered as a local file
  (at most 150 MB ahead, no predownload), and with `#` in the temp path its tags were not read
  (no resume, episodes or Auto upscale). After: `storage: ram`, `mode: predownload` in real mpv.
- **M3, M8, D1** A private window's package and subtitles could stay on disk with no time
  limit: mpv-config's `faststream-private.lua` removes them when mpv moves on or closes, the
  age rule as the fallback (helper 29, #783; mpv-config #51).
- **M4-M7, D2-D4** (mpv-config #50) Package streams draw the buffer and fetch no thumbnails
  (thumbfast fetched the stream three times without the page's Referer); the source menu shows
  "Stream URL", not "Local file"; the episode keys say FastStream is not connected to this
  window instead of the wrong reason.

Disproved, do not raise again: a quality switch losing the tags (no quality list goes with a
package); tags injected through a quality address (`MpvTarget` strips the fragment); a control
character in a title refused (cleaned first); non-ASCII temp paths breaking playback (measured:
spaces, umlauts, CJK, `%&+=;,`, quotes and brackets play); the rest of an overlong line read as
a new line (ffmpeg drops it; measured and read in its source); `RequiredHostVersion` 19 against
`HostVersion` 27 (intended); the response filter stalling a request 10 s (glm; measured: same
timing and contents without it); a late player frame address (`content.js` sets it first);
re-sent chunks corrupting consumers (glm C-F4: already-had bytes are skipped); an http segment
served as a playlist opening local files (ffmpeg's `nested_io_open` refuses it; read, not
measured).

Measured and left as is: the response listener for streams that hide their type adds about
0.3-0.45 ms per request at the median and under 1 ms at p95 (headless Firefox 160, three
rounds), +15 ms once on the request that wakes the background; while a stream plays, about
+0.4 ms median and +1-2 ms at p99. Recommendation: leave it.

Still open, by decision or for want of a case:
- **N5** Bytes of a playlist line after 4095 are not checked: ffmpeg drops them, and checking
  them refused lines ffmpeg plays (two tests pin those as accepted).
- **X9, X11** The check lists more addresses than ffmpeg reads and requires all of them
  allowed: a master that names a playlist only where ffmpeg does not read plays without it. No
  real stream of that shape is known.
- **X2** (suspected) Playlists the extension can send and the helper refuses: a backslash, an
  unquoted `URI=`, a `data:` key, blank lines before `#EXTM3U`. None seen in a real stream.
- **S-3** (suspected, older than #777) A zero-height wrapper around an absolutely positioned
  player is still taken: the player gets 100 px. Changing it left the page's controls above
  the player (the Claude reviewer, from the code): only with a page that shows it.
- **S-4** A boxless shadow host whose video sits in a named slot would hide the player frame;
  media beside the player in a boxless wrapper is neither paused nor hidden. No such page known.
- **N3** A resumed download (206) is joined without a strong ETag or Last-Modified: the
  recorded design in `docs/notes/storage.md`.
- **O-1** The wait for a stream's qualities before the hand-off (up to 1.5 s) might stop once
  the needed stream's qualities are known: analysed, not measured.
- Two mpv windows writing the resume file at once can lose a position (heals within 5 s).
- glm's C-F2 (a TTML `seq` child without `end`) was not settled against the standard.
- Test gaps: no test runs a real helper package through real mpv (G-1; every helper finding
  above sat there), the 4095-byte contract with ffmpeg is measured but not in CI, no e2e
  checks that a body passes the response filter unchanged (G-3), and the DASH case of
  `hidden-streams` does not check that the player was linked.

## MPV mode: several mpv windows and the offer (2026-11-20)

Helper 30 (#785) gives each mpv window an id; #786 follows several windows and asks in the
window ("Play here" / "Play in a new window", mpv-config #55's `faststream-offer.lua`) before a
stream replaces what it plays (`docs/notes/mpv.md`, "Several mpv windows in the extension", "The
offer"). Fixed from the reviews, each with a test that fails without it
(`backgroundMpvThin.test.mjs` unless named):
- The Claude API reviewer: a send the tab had sent already answered with no window, which moved
  the tab to the default window and took that one from its tab; a closed episode window left
  the tab's 60 s episode wait on, so its next video was dropped unsent; every end of a relay
  counted as the window's mpv gone, though only "mpv closed" and "no mpv" mean that.
- Codex: a page gone during the window's 2 s answer still sent its stream (`wanted()` is now
  checked on every path); two tabs asking one idle window at once both played, the second
  replacing the first unasked (one question per window at a time, a chain on its watch). Its
  second round: a stream queued behind another, whose window closed while MPV was turned off,
  started over, found no window and was sent, opening mpv; `wanted()` is now checked first after
  every wait in the queue.
- Kept: mpv closed during the ask makes the play answer `closed` and a fresh window plays it,
  as a hand-off with no mpv running does.
- mpv-config #55: Codex found a double click whose second press landed on the other script's
  banner (one guard for every script's banners, `user-data/banner-click/until`); the Claude API
  reviewer found a click meant for an offer that a newer one replaced taking the new one's
  choice (`hold()` on a replaced offer, in both scripts).

## Firefox for Android: the room to predownload (2026-11-20)

The owner's phone played but kept only a few minutes buffered, with the storage warning. The
emulator measured why (`docs/notes/storage.md`, "The room to predownload"): Firefox's quota is a
tenth of the device's storage, and the room counted the disk's part alone. #787 counts the RAM
share too, and a private window predownloads what fits in its RAM share. Codex then found that
a room that moves with the share can end mid-video and pin fragments a full disk cannot take:
RAM stayed "full" for the rest of the video. A fragment pinned only for good that the disk
refuses is now let go of (`FastStreamClient.test.mjs`, "lets go of what was kept for good when
the disk is full"). Its second round: the fit counted the video's bitrate alone, while RAM holds a
separate audio track too, so a DASH stream "fitted" and the budget let go of what predownload
fetched again, round and round (5.97 GB moved for a 1.85 GB stream); older for "Keep video on
disk" off, reached by private windows now. The audio level's bitrate counts too ("fits the
video and its separate audio track together"). Rejected from the Claude API reviewer: repeated pinning (`addReference` adds
an id once) and an unset `bufferBehind` in a private window (it is only ever the option).

## The translations of the November strings (2026-11-21)

The 33 strings added since 2026-11-01 (MPV offer and hand-off, cloud settings, subtitle messages,
permissions page) had only machine translations. Two models reviewed each of the 15 locales
(kimi-k3.1-pro and mistral-large-4), each claim checked against the rest of its locale.

Changed (37 strings, 13 locales):

- **The mpv helper's name as the rest of the locale has it**, in the newest string
  (`player_mpv_needs_hls_helper`): es "programa de conexión", it "programma di supporto", nl
  "mpv-hulpje", pl "host mpv", ru "mpv-хост", id "program penghubung", zh_CN 辅助程序, zh_TW
  主機 (each had a word of its own there); pt_BR "stream" (the locale's word, not
  "transmissão"); tr "daha yeni" (newer).
- **zh_CN/zh_TW 放大器** (an amplifier) for the upscaler: 放大算法 / 放大演算法.
- **One spelling per locale**: id "subtitle" (37 times, against "subtitel" in the new strings), ms
  "sarikata" (26 against 9).
- Wording: fr "juste le temps de", pt_BR "API webRequest bloqueante", zh_TW 阻斷式, tr and ja
  `player_mpv_declined`, ru `welcome_page_keybinds_content27` (the tool), ru/id/ms
  `options_general_cyclesubs` (says what goes off), id/ms `perms_page_breakdown_perm12d`
  ("menunjukkan"), id `options_cloud_quota`, ms `welcome_page_keybinds_content27`.

Rejected: Turkish title case on `options_cloud_export`/`import` (every Turkish button is title
case); a missing space in es `options_cloud_hint` (it is there); es "los desactiva" and it "li
disattiva" (the pronoun is the subtitles); the content type "Nativ"/"Natif"/"Nativo"/"Native"
left as it is (Movie is translated, Anime and Native are names); zh_TW 您 in the cloud strings
(the locale uses 您 in its dialog-style strings); ko "$1은(는)" (the usual form for a
placeholder); ms "Sync Sekarang" (Firefox's own Malay label could not be checked).

## The audit of the player's messages (2026-11-21)

Messages that stopped the user without telling them what to do:

- **"Please select a player mode!"** A new row in the Sources window starts on "Auto", which takes
  the mode from the address when the address field is left. Play with the field still being typed
  in (a tap on Android need not leave it) found "Auto" and said only that. Play now takes the mode
  from the address too, and the message is gone. glm-5.3-flash's review of that: Play skipped the rest of
  what leaving the field does, so a link copied with the Copy button and played at once went out with
  its headers and mode unread in its query. Play now reads the address the same way. Rejected: a throw
  from `getModeFromURL` (string work only, it cannot throw).
- **"Turn FastStream off with its toolbar button"** (a load error in a page, DRM). Firefox for
  Android has no toolbar: FastStream's button is in Firefox's menu, under Extensions, and Android
  now says so.

## The area reviews by kimi-k3.1-pro and deepseek-v4-pro (2026-11-21)

Read-only agents reviewed the mpv helper, the background script's message handlers and the header
rules. Each finding was checked against the code.

Changed:

- **A play's subtitle files no mpv reads are removed** (host 31, `docs/notes/mpv.md`): a private
  window's stayed a day when mpv was not found or the load failed, and a failed write left its
  folder. Tests: `mpvHlsHelper.test.mjs` ("removes the subtitle files of a play that did not go"),
  `MpvNativeHost.test.mjs` ("removes a private window's folders after two minutes", "leaves no
  folder when a file cannot be written").

Rejected:

- **install.ps1's wrapper escapes only `%`**: inside double quotes cmd takes `& | < > ( ) ^`
  literally; `%` is the one character it still expands there.
- **A bare `mpv` looked up on a UNC entry of PATH**: PATH is the user's own setting, not anything a
  page sends; `NetworkOrDevicePath` guards the path a message names.
- **Header rules match http as well as https, and as a prefix** (`NetRequestRuleManager`): the
  trade recorded in `docs/notes/player.md` - one tab, the extension's own requests, five seconds;
  the https-to-http case needs the stream's own server to redirect to plain http.
- **The manual MPV repeat-click guard is keyed by the URL only**: two tabs sending the same stream
  within three seconds is no real flow, and one mpv window for both is what the guard is for.

## Codex's area reviews (2026-11-21)

Codex reviewed areas of the code while Ollama's usage window was used up; each finding was checked
against the code.

Changed:

- **A rebuild played a video the user had paused** (`FastStreamClient.setSourceInternal`): after an
  automatic continuation turned autoplay on, another page quality or a recovery started the paused
  video again. Test: `FastStreamClient.test.mjs`, "a video built again after autoplay".
- **The remembered time undid a seek made while the player got ready** (MP4: the seek bar comes
  before the first frame). Test: "does not seek to it over a seek the user made while the player got
  ready".

## Area reviews of MPV mode, the background modules, and #800 (2026-11-21)

Codex read MPV mode and the background modules, deepseek-v4.1-flash tried to refute each finding from the code, and
the confirmed ones were fixed with a test each that fails without the fix:

- **A countdown went on after the user opened another file in that mpv.** `onMpvWatchEvent` had no branch for the
  `path` event: 5 s later the next episode replaced the file the user had just opened. A path that is not the tab's
  stream now cancels it.
- **A stream queued behind another went to mpv after its page or MPV went.** `openInMpv` checked `wanted` before
  the backend's queue, not at its turn. The backend now asks again when the send's turn comes.
- **youtu.be/<id>/ and /watch/?v= were no YouTube video.** A trailing slash, as some pages write links, made
  `youTubeVideo` return null, and the link opened as a tab instead of going to mpv.

DeepSeek's review of #800 (no autoplay where a stream broke off): an end-file "eof" is still an end, so an mpv that
does not keep the file open (a helper before 24 cannot keep it open) still told an end at the break. Not fixed
there: helpers before the current one are no longer supported (the owner, 2026-11-21: only the latest helper and
Firefox), which leaves only a file shorter than the keep-open answer's round trip.

## Codex's reviews of #802 and #803 (2026-11-21)

Fixed (#803): **a queued send's check was the first asker's only.** The page after a navigation
asking for the same stream got the pending send back, and when the old page's check said no,
both were dropped. A first fix let the send go while any asker wanted it; Codex's next pass found
that this sends the old page's payload, placed in an mpv window the user may have filled since
(no offer). Now a page given a send dropped as another page's, and still wanting it, hands the
stream off itself (`openInMpv` again): placed anew, with its own page. Codex's third pass: the
retry started from `url`, by then the quality the first try picked, and a disguised stream's keyed
playlist package is built only from the detected address, so mpv got the bare quality address and a
403. It starts from `detected` now (Codex reproduced it in the background harness; the unit test
covers the retry from a master playlist, whose qualities still go along).

Rejected (#802): **the Shift+A test mocks the on-screen display it checks.** The test checks what
the key asks the display to show; showing it is the display's own job, shared by every key.

## DeepSeek's review of #797 (2026-11-21)

deepseek-v4.1-flash read the diff against main. Two of its three points were real and are fixed in
the PR, with a test each that fails without the fix:

- **A blocked autoplay, then the user's play and pause.** Only autoplay set `autoPlayTriggered`, so
  a rebuild with `play: false` (a quality switch, a recovery) played the paused video again. The
  video's `play` event now marks it too.
- **A late autoplay of the video before.** Its `play()` settling after the next source was set marked
  the new one as autoplayed. Each write now checks it is still its own source. Unlikely (the old
  player's pending `play()` usually rejects when it is torn down), but a one-line guard.
- Rejected: **an undone seek lets the remembered time land.** `undoSeek` empties `pastSeeks`, so a
  remembered time arriving after a seek and its undo would apply. That needs the seek and the undo
  within the first seconds of loading (the lookup waits at most `RememberedWaitMs`), and the
  remembered time then replaces a position the user has just undone.

## Codex's area review of the network code (2026-11-21)

Confirmed by deepseek-v4.1-flash and fixed with a test that fails without the fix: **a part downloaded again lost its
file when the old one's move ended.** A handed-over file let go of before its move was deleted by key when the move
ended (`DownloadManager.adoptOne`); the same part downloaded again meanwhile is saved under that key, so its new file
went and it was downloaded a third time. The delete now leaves a key another entry keeps its data under.

Codex's review of the fix: the first check looked at the entry under the key only. A new download moved on to a new
link keeps its data under the old key (`blobId`), so its file was still deleted; and an entry under the key with its
data elsewhere kept the moved file from being deleted. The check now follows `blobId` (`keepsDataUnder`), and the
test's move ends after the new download, as a real move can.

## DeepSeek's review of #799 (2026-11-21)

deepseek-v4.1-flash read the diff against main. Fixed in the PR, with a test each that fails without
the fix:

- **Said again as the bitrate moved.** The message came on each change from "fits" to "does not fit",
  and a measured bitrate or another quality crosses that line back and forth. It is now said once
  per video (`roomWarnedFor`); the old test called it three times with nothing changed.
- **The disk figure was the whole quota.** Only 60 % of it is used, beside the RAM share, so a 7 GB
  video could be "larger than" 10 GB free. The message now gives what the video may fill.

Rejected:

- **No message for the second video once no disk backend works.** `player_outofstorage` is said once
  per page, and the cause does not change between videos.
- **The RAM messages give a share, not the setting.** They say "the share of 'RAM for buffered
  video' FastStream may use for it", which is that number (other players' shares and the 25 % margin
  taken off).
- **The locale strings and `perm13` are missing.** They are in the PR; the review was given part of
  the diff.

## Codex's pass over the cloud settings (#789, 2026-11-21)

Rejected:

- **Two exports at once can delete each other's chunks** (`CloudSettings.mjs`, the cleanup after
  `set()`): it needs two exports interleaved on one device (Sync merges devices minutes apart), and
  the copy's hash turns the damage into "incomplete" on import, never into wrong settings.
- **A half-failed import says it worked** (`applyImportedSettings`): the file import and every option
  on the page save the same way (`Utils.setConfig` logs a refused `storage.local` write); such a
  write fails only on a broken or full profile.
- **An imported regex can hang the URL lists** (`autoEnableURLs`, custom source patterns): the cloud
  copy is the user's own, from their own Mozilla account, as if typed into the options.

## Codex's review of #801 (2026-11-21)

Fixed:

- **The speed-limit notice blamed the limit on a line slower than it.** The gate holds downloads only
  while their measured speed is above the limit, so the notice now names the limit only while the
  downloads reach 80% of it (`WaitNotice.LimitReachedShare`).
- **The notice replaced the download-pause message**, which names the key that resumes. It now stays
  quiet while the downloads are paused.
- **A lone AltGr never fired where a window stops keys from bubbling** (sources, options, subtitle
  search), and a held AltGr fired after `@` was typed into such a window's field. The release, the
  keys typed meanwhile and clicks are now listened for in the capture phase.

Rejected: **the five new strings are missing.** They are in all 16 locales; the review saw a cut diff.

Codex's next pass, with #804 (the resume and subtitles notices) folded in, found three notices on one
status level: each set ended another's time, the wait notice still covered the pause message when
the pause came after it, and "Resumed at 0:30" stayed over the next video. Each has its own level
now; the wait notice goes when the downloads are paused, and `reset()` takes the resume and wait
notices down. The subtitles notice came again each time the frame's list came with a new stream:
only tracks the player did not have count now.

glm-5.3-flash's pass over that (2026-11-21): the subtitles notice was the one `reset()` left up, so
the last video's "subtitles available" stood over the next for up to 8 s; it goes with the others
now (the next video's own notice comes later, with its subtitles). Its test harness matched tracks
by label; it uses `SubtitleTrack.equals`, as the player does.

## The flash models' area reviews and their checks (2026-11-21/22)

glm-5.3-flash and deepseek-v4.1-flash read areas of the background, the players, the save, the
subtitles and the options. A second model, told to refute it, checked each finding.

Fixed:

- **Subtitles fetched for one video came over the next** (`main.mjs`): a SOURCES message's subtitle
  files are fetched and sorted by language before they are added. When the list was cleared
  meanwhile (the next video set, or the user's "clear"), they went to the new video. They are
  dropped now (`FastStreamClient.subtitlesGeneration`, the counter the URL and OpenSubtitles
  downloads already went by).
- The same round's other confirmed findings went into #803 (a queued hand-off sent after MPV was
  turned off, the countdown after another file was loaded, a YouTube link ending in a slash),
  #805 (a stale adoption deleting a newer download's data) and #809 (a cancelled Save As).

Rejected:

- **The options page stops in about:addons** (`parent.document` of a cross-origin parent): Firefox
  shows inline options in a `<browser type="content">`, a top-level browsing context of its own,
  where `parent` is the page itself.
- **A partial MP4 save pads its last fragment to 1 MB**: the save ends at the last complete
  fragment. **It keeps savers when it stops at a dropped fragment**: only `endsAt` drops one, and
  it frees them.
- **The settings export revokes its URL too early**: an `<a download>` click reads it at once; the
  delay is for `downloads.download()` (storage.md, "A download's `blob:` URL must outlive the
  download").
- **The Sources window's Play redraws the list and loses its loading mark** (#807): `updateSources`
  changes the rows in place and leaves a loading source alone.

Left as it is: **the toolbar cannot be reordered on Android.** A hold starts the reordering only
with a mouse (a touch's mouse events come after the finger lifts) and Sortable is off on phones;
touch controls are among what is not done yet for touchscreens (build-and-release.md).

## Codex's and glm-5.3-flash's reviews of #810 (2026-11-22)

Rejected: **a helper put back by hand while Firefox runs gets one hand-off** (Codex). The helper's
version is known from its last answer. The first stream after an older helper was installed over a
current one is therefore sent: that helper plays it, and the player says to update the helper while
the page goes on playing. `streamResult` answers it with the update text ("an older helper put
back"), and the next send pings first. Only an old helper installed by hand during a session gets
there: "Update mpv" installs the release's helper, and an add-on update restarts the background. A
ping before every hand-off would start the helper twice per send.

glm-5.3-flash found nothing: every message the extension still sends (`ping`, `play`, `ipc`,
`raise`, the relay port's) has its handler in helper 32 with the fields the extension reads, a helper
below 32 is sent nothing but a ping, and no removed name is used.

## DeepSeek's review of the API watch's "never calls" (2026-11-25)

deepseek-v4.1-flash read the diff that lowers a fix to a WebExtensions part the code never calls.
Fixed, with a test that fails without it:

- **A part reached without its dotted name counted as uncalled.** `const {discard} = browser.tabs`
  never contains `tabs.discard`; FastStream's own `background.mjs` reaches
  `(chrome.webRequest).filterResponseData` through a cast. The part's name in a file that names the
  namespace now counts as a call.

It found no crash and no unsafe text: a part's name is an identifier of a namespace the code uses.
The dry run over Firefox 150-161 found one more before the review: an MDN note about a new part fell
to low through its confidence (only "used" counted as medium). A new part keeps its priority now.

## DeepSeek's review of the Coloris 0.26.0 re-cut (#852, 2026-11-26)

deepseek-v4.1-flash read the new patch, upstream's 0.25.2 -> 0.26.0 diff and the merged
`configure()`/`init()`. Rejected:

- **"`Coloris.bindElement` is never exported, so the subtitle colour inputs throw."** The patch
  never carried the export: `tools/sync-vendor.mjs` appends `Coloris.bindElement = bindElement;`
  when it unwraps the UMD (`docs/vendored-libraries.md`, "The module shape"), and the generated
  `coloris.mjs` has it as before. The model was not given sync-vendor.mjs.

It checked and cleared the rest: upstream's nested `configure()` runs after `case 'parent'` has
set `container`, `formatChoice` is set before that call, and the DOMParser nodes and the unit
test's stand-in for them behave as a browser's `append` does.

## DeepSeek's review of the settings export fix (#868, 2026-11-28)

deepseek-v4.1-flash read the diff, `Utils.downloadBlob`/`downloadURL` and the background's download
paths. Taken: the about:addons test could click some other options page that was open; it now
clicks only when one options page is open and no tab shows it. Rejected, each measured on Firefox
161:

- **"Private windows: the background cannot read a blob URL made in a private page."** The new spec
  passes under `wdio.pbm.conf.mjs` (every window private): the background takes the hidden-tab path
  for `firefox-private`, and the file is saved from the framed player, the options tab and
  about:addons.
- **"Container tabs: the hidden player tab's link click hits the same partition key."** A framed
  player's settings in a container tab (GitHub build, `contextualIdentities.create`) saved the
  export through that path, as a player-frame `downloadBlob` did.
- **"A fixed port fails when it is taken."** Fixed ports are the suites' rule, kept apart by
  `e2ePorts.test.mjs`.

## DeepSeek's review of the buffer found again under another link (2026-11-27)

deepseek-v4.1-flash read the diff of the kept buffer found by the tab's page with the files it touches.
Fixed:

- **A buffer found by the tab's page whose query alone changed was used unchecked.** On another
  hoster page a query may name another video: every buffer found that way is checked now.
- **A failed check deleted the buffer of the video it belonged to.** The other language of a
  hoster on the same page took the first one's buffer and let it go: going back to the first
  downloaded all of it again. Such a buffer is lent now and back in the stash when it is another
  video's (`BufferStash.lendNear`/`endLend`, measured in `keep-buffer-ways-back.e2e.mjs`,
  "switch-frame"). Found with it: the first video's player got the newest buffer of the page, the
  other's; one from the same hoster page goes first now.
- **A check ended before its word left the unchecked parts in the player** (a new link would take
  them for its own): they go now.

Rejected:

- **"Disk parts miss the check: `adoptDiskFiles` has not put them in the storage yet, so `checked`
  never settles."** `adopt` puts every part in the storage at once, a disk one with a function that
  reads it (`keepAdopted`); only its file moves later. A check whose parts are never asked for stays
  open as a buffer under its own link does, unused until a part is asked for.

Its second pass, over the lend. Fixed: the stash's answer is tied to the check that asked
(`confirmLent(check, …)`; a yes for a check a new source ended deletes the files nobody has now); a
lent check that never compares a part (none asked for, its twin unreadable) gives up after
`LentCheckMs`, before the stash has it back; a lent buffer counts as on the disk when room is made,
and one put back sets the alarm again. Rejected:

- **"Take a buffer of the same place whose query alone changed at once, unlent."** That is the
  first pass's finding: on another hoster page the query may name another video.
- **"A record lent while the event page restarts is handed out again."** The lend lasts the
  seconds of one check, while its player's messages keep the event page up; and the player moves
  nothing before the stash's word, so a second taker finds every file in place, and the first one's
  check at worst gives up.

## DeepSeek's reviews of the kept-buffer notice and the menu quality before start (2026-11-27)

deepseek-v4.1-flash read each diff with the files it touches.

The notice apart from the status line (#867): its finding that the pointer leaving dropped the hold
while the focus stayed on the button was fixed (one flag each). Rejected:

- **"The new strings are missing from the other locales."** All 16 have them; the locale files were
  left out of the diff it was sent.

The menu quality chosen before the start (`PageMenuQuality.mjs`): fixed were a listener that throws
leaving the tab's switch wait unsettled (every later play of the tab dropped), and the switched file
dropped as "the switch's" when the file it was switched from was not in the same batch (the list
cleared, or FastStream off and on while the page played it). Rejected:

- **"A play of another video in the tab waits for the switch, up to 10 s; wait only when the play
  is the choice's file."** The file the page loads is unknown until the switch answers, so a play of
  it cannot be told from another video's: waiting only for the choice's own file would send the
  switched file to mpv a second time (the case the wait is for). The wait is bounded and now always
  settles; another video in the same tab within the seconds of a switch is rare.

Its pass over the fixes measured in Firefox (a small video not asked about, the quality row pressed
at once, the faster waits, the page's video moved with its file, a teaser no word on its hoster):
no findings.

## DeepSeek's review of the big play button's double click (#855, 2026-11-29)

deepseek-v4.1-flash read the diff, `ClickSequence.mjs` and the click handlers of
`InterfaceController.mjs`. One finding, rejected:

- **"A third click on the still-visible big play button is dropped."** True for a third click in
  the same row (`detail` 3, inside the system's double-click time and distance): a triple click.
  A third click in a row does nothing anywhere on the video since #860 (the owner: no triple
  click), and the button is now one more place on the video. The click that starts the video
  after a double click to fullscreen comes later, or elsewhere (fullscreen moves the button),
  and is a new row's single click: it plays after the wait.

## DeepSeek's review of the closed tab's files (#879, 2026-11-30)

deepseek-v4.1-flash read the diff and the whole new `opfs-worker.mjs`. One finding, accepted:

- **"Waiting for the beat before the delete can lose the delete."** The first version of #882
  awaited the beat in flight before `removeEntry(old, {recursive: true})`. A beat not yet holding
  `_meta.json` would have let the delete through, and a closing page's worker may not live
  through the wait: no delete sent at all, where before one was. Changed: the one-call delete is
  sent at once as before; only when it is refused while a beat is in flight does the clear wait
  for that beat and send the one-call delete again. The unit test checks both: the first try
  goes out before the beat ends, and the second removes the directory, never file by file.

## DeepSeek's review of the padding box and the sound Firefox cannot play (2026-12-03)

deepseek-v4.1-flash read the diff (without the locale files), mp4box's `parse`,
`processIncompleteBox`, `processIncompleteMdat` and the parse-position pair, and
`MP4Player.currentFragment`. It checked faststart and fragmented files, a padding box after the
moov or inside the first range, size-0 boxes, previews, files with a playable track beside an
unplayable one, and the notice's clearing on the next video. One finding, rejected:

- **"The three new message keys are in no locale file."** They were left out of the diff it was
  given; all 16 `messages.json` have them, and `localeKeys.test.mjs` passes.

## DeepSeek's review of the sound Firefox cannot play, in every player (2026-12-03)

deepseek-v4.1-flash read the diff (English strings only), the client's player event bindings,
HLSPlayer's setup, DashPlayer's init and error handling, and what hls.js 1.7.4 and dash.js 5.3 do
with such codecs. Six findings; three fixed:

- **An HEVC picture on a Firefox without its decoder was put on the sound.** A master with
  `CODECS="hev1...,ec-3"` kept its picture after the rewrite, hls.js then dropped it for HEVC, and
  `failureOf` named E-AC-3. Fixed: an HLS master failure is the sound's only when no variant has a
  picture, a SourceBuffer's only when the rest of its MIME type plays (`unplayableCodecsOfMimeType`),
  DASH's NOSTREAMS only for a manifest without a picture.
- **A TS stream of such sound alone got "the picture plays without it".** Fixed: `tsAudioCodecs`
  says whether the program has a picture; without one the player fails naming the sound, and audio-only
  helper players say nothing.
- **AC-4 was missing from the Matroska codec IDs.** Added.
- Rejected: **"an encrypted segment is read before it is decrypted".** FastStream decrypts AES-128
  segments in the requester's postProcessor, before the loader's `onSuccess`.
- Rejected: **"`A_ALAC` is playable"** in an MKV. Firefox decodes no ALAC; the notice naming only the
  Dolby track is right.
- Rejected: **"an EXT-X-MEDIA rendition with its own playable CODECS is dropped".** EXT-X-MEDIA has no
  CODECS; the variant's CODECS lists the sound group's codecs, and a master that says `ec-3` there
  failed before (`manifestIncompatibleCodecsError`) and plays its picture now.

The browser test then showed the MKV rule was wrong as first written (an MKV Firefox cannot open was
put on its Dolby sound): served from another origin, MKVs with AAC and with no sound failed the same
way, and served from the same origin the Dolby one plays its picture. Now the track list is read only
when Firefox plays a Matroska file without sound.

## Claude's review of the sound Firefox cannot play, in every player (2026-12-03)

One Claude Opus 5.5 helper read the same change in the worktree, with hls.js's and dash.js's sources, and
looked for regressions on streams with playable sound, parser bounds, ordering and tests that pass for the
wrong reason. Seven of its eight findings fixed:

- **The Matroska reader stopped at the SeekHead.** Its SeekID holds the track list's ID bytes, and the
  bytes after them read as a 5 KB size: CodecIDs past a padding element or a large CodecPrivate were
  missed. The unit fixture had no SeekHead. Fixed: the Segment's top-level elements and each TrackEntry's
  children are walked by their sizes; the tests now write a SeekHead, a 6000-byte Void and codec data
  holding CodecID bytes. Checked on ffmpeg's MKVs, whose SeekHead has the ID at byte 83.
- **A separate sound track hls.js gives up on** (fatal) showed the generic error and cleared the notice.
  Fixed: then it is the sound's failure.
- **A master with no line starting with the tag** (CR-only line endings, indented tags) returned empty
  codecs, which made an empty notice and turned every codec error into the sound's. Fixed: no version, no
  rewrite; any line ending is read.
- **A sound-only first TS segment failed the whole stream** though another version had a picture, a program
  map longer than one packet read as "no picture", and hls.js kept loading after the error. Fixed.
- **`this.context` read after hls.js destroyed the loader** (a seek while a stored segment is read).
  Fixed.
- **`ec+3`**, Apple's HLS name for E-AC-3 with Atmos, was not known. Added.
- **A request for every silent video Firefox plays itself.** Now only for files not named as another
  kind, and the read stops at the first chunk without the EBML signature.
- Not a code defect: the new e2e spec was untracked when it looked; it is in the commit.

## DeepSeek's check of the fixes after Claude's review (2026-12-03)

deepseek-v4.1-flash read the Matroska walker, the HLS module, HLSPlayer's error handler and sound methods,
and DirectVideoPlayer's silent-sound check. Two findings:

- **A program map longer than one TS packet was read only as far as its first packet**, so a Dolby entry
  in the next one gave no notice. Fixed: the map's packets are joined (`tsAudioCodecs`); a segment that
  ends inside the map gives what it lists so far, a picture taken as there.
- Rejected: **"a rewritten master playlist gives no notice".** `withPlayableAudio` only keeps the codecs;
  the MANIFEST_PARSED handler, which it was not shown, emits AUDIO_UNPLAYABLE, and the e2e test sees it.

## DeepSeek's review of the sounds added from files (2026-12-03)

DeepSeek V4.1 Flash read the diff with the new files, SyncedAudioPlayer, MP4Writer and FineTimeControls. All five
findings fixed:

- **A sound shifted later started early** when the video was played or sought to before its start: `play()` and
  `setCurrentTime()` played it from 0, and the watcher let it run. Now both keep it paused at its start, and the
  watcher pauses one that plays there.
- **The syncer opened one Mediabunny reader per piece** asked for at once (all but one leaked). Now one reader per
  sound, its pieces measured in turn.
- **A removed sound's copy stayed on disk until the next video.** Each copy has its store, deleted with the sound or
  with a copy that was cancelled.
- **From one added sound to another, the video's own sound played while the next one's players were built**, and a
  volume change then turned it up. Now it stays silent from the switch on.
- **A shift being dragged could be applied after the next video came**, and the syncer of the own sound stayed open
  for it. Now the next video closes the syncer and drops the drag.

Its two test gaps closed: the late-start test checks the sound plays at the right time once due, and the e2e checks
the second sound of the film is the one copied. A check added here: the e2e reads the syncer's canvas, which showed
the line was never drawn in the test because the controls were hidden (the timeline draws only then); decoding was
fine.

## DeepSeek's review of the sound track download (2026-12-03)

DeepSeek V4.1 Flash read the per-track download (written by a Claude helper). Its findings:

- **A cancel before a step of the save registered its own was lost** (an HLS rendition's playlist still fetched, a
  DASH index read, the remuxer not yet made), and so was the next video's reset in that time: the save went on, and
  the reset waited for it. Fixed in `SaveManager.saveAudioTrackAsked`: a cancel holds from the start, and a step that
  registers after it is cancelled as it registers.
- **A save the next video came during offered the old video's file.** Fixed: a cancelled save, or one whose player
  is not the client's any more, lets its file go without asking for a name.
- **Muxed HLS/DASH sound is saved from the whole stored stream** (fragments pinned until the end): as the video's
  own save does; the file written is sound only. Kept.
- Its other checks (level ids, the video save's untouched paths, headers only to the source's host) found nothing.

## DeepSeek's review of the Dolby sound conversion (2026-12-04)

DeepSeek V4.1 Flash read `players/DolbySound.mjs` and the MP4 player's and SourceBufferWrapper's changes (the first
try, with the code and the whole diff, ran out of room before it answered). Its findings, checked against the code:

- **Fixed:** a seek's `resetHLS` restarted the conversion of the track a switch was leaving (harmless only because
  the switch went on without a wait); it now restarts only the played track's. A sample whose encoding threw was not
  closed, and the encoder's start was outside the run's error handling: both moved inside.
- **Its question led to a fix:** a read that failed (the network) failed the run, and with it the conversion for
  the page. A failed read is now tried again after 2, 4 and 8 s, as the picture's ranges are; only then is it given
  up (`dolbySound.test.mjs`).
- **Not so:** "`endOfStream()` throws while the last fragment appends" - `checkEndOfStream` returns while a
  SourceBuffer is busy, and the main loop calls it every round; "a throwing `timestampOffset` wedges the queue" - the
  wrapper's catch rejects and drops such an operation; "the stored ranges of an old quality" - an MP4 has one; "a
  missing reference type" - it was in the diff's other file. The end and a seek back are now an e2e case.

## DeepSeek's review of Mediabunny loaded on demand (2026-12-04)

DeepSeek V4.1 Flash read the diff and both files after it (`ui/audio/AddedSounds.mjs`, `ui/audio/AudioSyncer.mjs`).
Its findings, checked against the code:

- **Fixed:** the syncer read `sound.blob` only once the import was done; a sound removed in between gave
  `BlobSource(null)`. The blob is now taken when the measure starts, and `forgetGone` disposes the input once made.
- **Fixed:** `readSoundTracks` imported Mediabunny inside the `try` that means "Mediabunny cannot read this file", so
  a module that did not load became a row Firefox would try as it is; the import is now outside, and the menu says
  the file could not be read (`AddedSoundsUI.addFile`).
- **Not new:** a measure whose `opened` rejects with no piece queued is an unhandled rejection; an unreadable file
  did the same before, and every queued piece still reports it.

## DeepSeek's review of the RAM picker for "RAM, then disk" (2026-12-04)

DeepSeek V4.1 Flash read the diff (code and tests) and `StorageMode.mjs` after it.

- **Fixed:** an amount saved since the migration that is no step (the e2e specs save 60 MB and 2 MB with the disk on)
  showed the picker blank, while the line under "RAM, then disk" named it; the greyed row before showed it. Such an
  amount is now listed in the picker as it is (`options-fields.e2e.mjs`).
- Its other checks (mode switches, imports and cloud copies through `migrateStorage`, the change handler, the tests'
  names) found nothing.

## DeepSeek's and GLM 5.4's reviews of the OpenSubtitles sign-in (2026-12-04)

The same prompt and diff (#901, code only) went to DeepSeek V4.1 Flash and, once, to GLM 5.4 (the owner's comparison).
Their findings, checked against the code:

- **Fixed (DeepSeek):** the downloads left, read while the user signed out, showed the account again; `pageSeen` now
  shows them only while that account is still shown, and sign-out shows what storage holds after it.
- **Fixed (DeepSeek):** a password typed in one settings page and not sent stayed in its hidden field when another page
  signed in; it is emptied whenever an account is shown.
- **Fixed (GLM):** a sign-in that threw (storage refused) left "Signing in..." on screen; it says the sign-in failed.
- **Fixed (GLM):** a `permissions.contains` that threw counted as a withdrawn consent and deleted the account; only a
  "no" deletes it now, and an unknown answer sends nothing.
- **Rejected:** "the other 15 locales lack the strings" (DeepSeek saw only the English file's diff); "Firefox for
  Android has no `permissions.request`" (GLM; `firefoxAndroid.test.mjs`, which reads Mozilla's data for every API
  the code calls, passes).
- **Found by neither, by the e2e:** a page framed in a web page has no permissions API and no
  `runtime.openOptionsPage`: the first version deleted the sign-in on a framed player's download and could not sign
  in from the player's settings. The background now forgets the account when the consent goes, a framed page trusts
  the account kept, and the player's settings open the settings page through the background (`OPEN_OPTIONS_PAGE`;
  Shift+click on the player's settings button did nothing in a framed player for the same reason).
- The comparison: both took 5-6 minutes; DeepSeek thought 335 KB, GLM 96 KB; each found two real problems and made
  one wrong claim; GLM also said what it checked and found sound.

## Claude API review of the buffer hand-off move (2026-12-06)

The player's hand-off and take-back moved out of `DownloadManager` and `FastStreamClient` into `BufferHandOff.mjs`
(no behaviour change). The review compared each moved method with its original: no difference in what runs or when
(host getters read where the fields were read, `stored()`'s early return, `clearStorage`'s new order unobservable as
nothing is adopted when the check ends, `this` in the closures, `confirmLent` looked up in the callback as before).
- **Rejected:** "`clientTaking` in `FastStreamClient.test.mjs` replaces the whole `bufferHandOff` and breaks a real
  manager's `stored`/`clearStorage`": that file mocks `DownloadManager` as an empty class, so there is no real manager.
- **Checked, nothing found:** callers of the removed members (`adopt`, `handOff`, `confirmLent`, `looseIdentifier`,
  `adopted`, `adoptCheck`, `storageGeneration`, the two statics, `takeBackBuffer`): none left in `chrome/`, `tests/`,
  `tools/`, `.claude/` or `docs/`.

## e2e suite review for time, redundancy and slop (2026-12-06)

A read of all 111 e2e spec files with the CI times of run 47696934315 (about 2500 s Windows, 2270 s Linux), each
claim checked against the code before anything changed.
- **Fixed:** `keep-buffer-ways-back` waited for `taken === of` to its 10 s timeout in four cases on each platform
  (from another address one part is always downloaded anew, from another video nothing is taken; the `.catch`
  hid it): it waits until the count is checked and settled for 2 s, and says when it did not.
- **Fixed:** `page-qualities` held 16 s to show a version picked by hand is not stepped down: it checks
  `droppedFrameWatch.chosen` and holds 8 s, one judgement with room.
- **Fixed:** `player-menus` "keeps a hidden tab's video within its loop" passed with the hidden-tab branch removed
  (the video was paused, and a paused video is kept within the loop anyway): the player counts as playing now; it and
  a new unit case in `loopMenuFrames.test.mjs` fail without `document.hidden` (both tried).
- **Fixed (slop):** five copies of `setOptions` and the live suite's own: one, in `extension-page.mjs`.
- **Rejected, they would test less:** dropping `setOptions`' 500 ms (the background answers once its own options are
  loaded, open tabs get them after); `player-controls`' 2.6 s holds cut to 300 ms (a hide on the 2 s default delay is
  what they catch); `content-cleanup`'s 1.5 s in `playingAfterPlay` as a wait (a late re-pause is what it catches);
  the save specs' 3-6 s of playback as a buffered condition (fragments behind the playhead are what they save);
  `cut-answer` and `mp4-loading` "flaky" seeking instead of playing through (a stall at the cut segment's start
  would pass); `shortcut-page-cancels` without its hold on opening; `autoplay-next-episode`'s countdown test (the
  only one that carries the saved option to the player; `player-controls` sets `client.options` directly).
- **Not done, owner's call:** `MP4Player`'s `RANGE_RETRY_DELAYS_MS` (2, 4, 8 s) as a static a test could shorten
  (about 24 s a run); `keep-buffer-long`'s 25 s as a check of the kept record's deadline (a state check instead of
  behaviour).

## Claude API review of the release failsafe's queue (2026-12-07)

The failsafe signs every release without `updates.json`, not only the latest (one job a release).
- **Fixed:** an upload ran the tag's own `pnpm run sign:amo` with the AMO keys in the step's environment: an old tag's
  script could do something else. It runs main's `node tools/sign-amo.mjs` now (the test's `pnpm` stub fails).
- **Fixed:** an older release still pending kept the daily run on, the run green, and no one told: it opens its
  "AMO signing incomplete" issue at once, which says how to stop asking for it.
- **Fixed:** the issue lookup inside `[ "$(gh ...)" = true ]` ignored a failing `gh` and opened a second issue; read
  into a variable, the step fails instead.
- **Accepted, documented:** ten missing versions in one catch-up can use up AMO's 10 submissions an hour; a release
  right after fails its upload once and the next run signs it.
- **Checked, fine:** the latest release's job output survives other legs that leave it unset (GitHub's matrix
  outputs example); `look` failing skips `sign` and turns `finish` red; the expression coercions; `failure()` and
  `job.status` in `finish` see only its own steps, which is why its first step turns the needed jobs' results into
  its exit code.

## Claude API review of the automatic cloud upload (2026-12-07)

- **Fixed:** the page's export and the background's upload could write at once: each `set()`s its copy and then
  removes the chunks past its own count, so the shorter one's tidying could remove chunks the longer copy's meta
  names, and the copy read as incomplete. `saveCloudCopy` writes under a Web Lock; a unit test that lands both
  `set()`s together fails without it ("incomplete").
- **Fixed:** `deviceId()` made by the page and the background at once could hand each its own id; under a lock now.
- **Fixed:** the "same settings" notice test checked a hidden line before the page's read had finished; it waits
  for the status first.
- **Accepted:** an import of a copy written by another add-on version (other keys, clamped numbers) exports to
  different bytes, so the background uploads it once as this computer's. Nothing imports by itself, so no loop.
- **Checked, fine:** `storage.onChanged` wakes a suspended event page (Firefox's `PERSISTENT_EVENTS`); the
  migrations `readChanges` runs write nothing; the player saves `subtitlesSettings` and `toolSettings` as JSON
  strings, which `readChanges` parses; no ping-pong between two computers (Sync writes `storage.sync`, the
  listener hears `storage.local` only).

## The weekly flaky report of 2026-12-07 (#935): `many-tabs`

`ext-specs/many-tabs.e2e.mjs` failed its first attempt 6 times in the week (all passed on the retry), in two ways.
Details and measurements: `docs/notes/storage.md`, "Players in many tabs".
- **A closed tab's whole session stayed** (4 runs, Linux and Windows, `main` too): 108-113 files 15 s after the close,
  the share already back. The player's own delete (its reset, as the page goes) had not run before the page and its
  OPFS worker went; which step was cut short the logs cannot tell, and 11 local runs did not show it. **Fixed** with a
  backstop: the player names the session its reset deletes (`SESSION_GONE`), and the background deletes it 2 s later,
  tried again while a file is held, never one the stash keeps (`GoneSessions.mjs`). A build whose player deleted nothing
  as it went failed the spec with all 346 files of the three tabs, and passed with the background's delete alone.
  `backgroundGoneSessions.test.mjs`.
- **Four players held 109.9 and 110.6 MB together** (2 runs, Windows; the bound 109 MB). Not the bound's fault: what
  went past a player's share was written to the disk on the client's tick alone while each finished download started
  the next, and a background tab's tick comes late, so it kept more in RAM until then. Made slower on purpose, the tick
  reproduced it (every 3 s: 116-118 MB). **Fixed**: each finished download lets go of what is past the share, and a
  finished write to the disk lets a full player download into the room it freed at once (every 3 s then: at most
  76 MB; every 1 s 64-75 MB, the spec faster). **Dropped**: holding the downloads ahead at each finished download too,
  which stopped a player whose share is smaller than the next 10 s (`reload-keeps-buffer`, 4 of 4 failed). The bound
  stays. `DownloadManager.test.mjs`, `FastStreamClient.test.mjs`.
- **Claude API review of this fix:** with no disk (RAM only, a private window), the check at each finished download
  let go of the furthest-ahead fragment without holding the downloads ahead, which then fetched it again until the
  tick: **fixed**, the early check does nothing without a disk (a unit test fails without it). Rejected: "the
  queued downloads wait for a later queueNext" (`getFile` starts the queue itself), and a diff of main's newer
  commits read as reverts (the review was given a diff against a main that had moved on).

## Reviews of picture-wrapped segments and the subtitles playlist taken for the video (2026-12-10)

DeepSeek V4.1 Flash and the Claude API read the first version of the change (`docs/notes/player.md`, "Streams
that hide what they are", and `StreamLengths.lengthsOf`). Both found the same three:
- **The scan for the stream was quadratic.** Every sync byte walked its run to where it broke: a few MB of 0x47
  bytes, or a chain of 8-byte boxes, held the player for minutes. **Fixed**: a run's break is kept per place in a
  packet, so the segment is read once, and the box walk reads at most 2^20 box heads. A test of both shapes runs in
  well under 2 s.
- **A sync byte in the picture one packet before the stream (1 time in 256) started the cut 188 bytes early.**
  **Fixed**: a transport stream starts at its PAT among its first 8 packets. Rejected as stated: "hls.js then fails"
  (a packet of an unknown PID is skipped); the cut was still wrong.
- **`TYPE=VIDEO` renditions were ranked as pieces** (another camera, a real video). **Fixed**: only `TYPE=AUDIO`
  and `TYPE=SUBTITLES` are (`audioAndSubtitles`).

The Claude API review also found a stream followed by fewer than 188 other bytes missed (**fixed**: whole packets
are checked, a short tail is let be), and asked whether hls.js demuxes the bytes of `onProgress` rather than the cut
ones (no: `progressive: false`, and `hidden-streams.e2e.mjs` plays the wrapped stream) and whether any other download
of a segment skips the cut (none: the store, the save, the audio save and the seek preview all go through
`HLSFragmentRequester` or read its stored copy). Each fix has a unit test that fails on the first version.

## Reviews of segments unpacked from pictures, and of a refused first segment (2026-12-10)

The Claude API and DeepSeek V4.1 Flash read `SegmentUnwrap.mjs` (`docs/notes/player.md`, "Streams that hide what
they are"). Both found:
- **The limits were per part, not per segment.** A PNG of many chunks, each with gzip streams that unpack to
  60 MB and filler after them, unpacked gigabytes (every stream at 11 lengths, in every part). **Fixed**: one budget
  per segment (64 MB unpacked in all, 24 gzip tries, 64 checks of media with its length before it); the test
  segment took over 5 s, now 0.5 s.

The Claude API review also found a transport stream with its length before it missed when its first packet is not
the PAT, as ffmpeg writes the SDT first (**fixed**: the PAT among its first 8 packets). DeepSeek also found a crafted
4000x4000 picture made 64 MB buffers (**fixed**: 32 MB per stream unpacked, still 10 s of 4K) and bit depths other
than 8 and 16 read wrongly (**fixed**: refused). Rejected: reading the gzip's own length field instead of trying
lengths after filler (the field is the unpacked length, not where the stream ends). Each fix has a unit test that
fails on the first version.

The Claude API also read the change to `HLSLoader` (a failed segment asked for again by the loader itself, not an
abort to hls.js; `docs/notes/player.md`, "Player core"). It found the failure count of a segment HLSLoader downloads
itself forgotten before its stored copy was read: a store that kept failing had it downloaded again forever, with no
pause (**fixed**: forgotten only after a read), and the failed download's `aborted` left in the stats a success after
a retry hands hls.js (**fixed**: cleared before a retry); each has a unit test that fails before. Rejected: "the
failed download's watchers fire on the retry" (`DownloadEntry.cleanup` drops them; `getFile` makes a new entry for a
failed one). Accepted as is: a live segment refused for an expired token is now tried twice more (2 s) before hls.js
picks it again; without a new playlist it picks the same address.

## Claude API review of Firefox VPN without the permission (2026-12-11)

The change: a refused request asked through the page went out with the page's cookies, which a host answering
`Access-Control-Allow-Origin: *` refuses (`page-fetch.js` now asks another site again without them), and the "Play
through Firefox VPN" button shows only on a failure and sits outside the control bar (`docs/notes/player.md`,
"Firefox VPN"). The review found no defect. Of its open questions, one was real: the player's `VPN_STATUS` question
on a new source also puts the source's host among those that follow the VPN with the permission
(`VpnProxyMirror.status`), and the first version asked it only on a failure (**fixed**: asked at once again, the
button still waits for a failure). The others were settled by the code: the `.vpn_button` rule is not scoped under
the control bar, and the test's stream address has no query of its own. Accepted as is: a host that fails for
another reason (DNS, a reset) is asked twice per request until an answer without cookies is ok; fetch tells a CORS
refusal from a network failure by nothing.

DeepSeek V4.1 Flash read the same change. Two of its points were real: a failure check still waiting when the
same source is set again (`onAllowed` reloads it) passed the "same source" test and could show the button the
permission had just hidden (**fixed**: a count of `setSource` calls; `tests/unit/VpnPrompt.test.mjs` fails
without it), and a site gone without cookies after one ok answer kept going without them where a part of it needs
them (**fixed**: a 401 or 403 without cookies sends its next request with them first; a unit test fails without
it). Rejected: "the new-source question and a failure check race" (the background answers `VPN_STATUS` in order and
each answer registers the host itself), and "an abort after a refusal is reported as an error" (as before the
change; the player drops a request it aborted and reads nothing more of it). Its test gap "the button is never
clicked" is `ext-specs/firefox-vpn.e2e.mjs`'s second test.

CodeQL then flagged the new test's site server (`js/reflected-xss`, alert #259): it wrote the request's `t` value
into the page it served. Only the test ever asks that local server, but nothing of a request goes into a page
now (**fixed**: the page adds its own query to the stream's address).

## DeepSeek review of the code untouched for weeks (2026-12-11)

DeepSeek V4.1 Flash read the 105 extension files (14,495 lines) no change had touched for three weeks, in six
batches, each claim then checked against the code. Two were real and are **fixed**, each with a unit test that fails
without it: a page asked for a fresh link that answered with a video or another non-text type was left downloading
until its answer was collected as garbage (`FreshLink.mjs` now cancels it), and a SubRip `<br>` beside a line end, or
first in a cue, made a blank line, which ends a WebVTT cue: the lines after it were lost (`srt2webvtt`).

Rejected, settled by the code: the Instagram script's same-origin message (its inject script runs in the page,
which can show any video anyway); a header rule given up after three failed removals (as written; session rules end
with the browser); `chrome.contextMenus` (Firefox's alias of `menus`); the IndexedDB upgrade (version 3 since the
first version); numeric audio level ids (strings); a temporary database opened after its timeout (pruned); a
container preference with parameters or capitals (track types carry neither); the live HLS store's forget loop (it
counts the segments since the player joined: about 18,000 after ten hours of 2 s segments); an audio output saved
over a newer one (the saves go out in call order); a GIF recording without a player, or with the player gone (the
loop menu's reset runs in the same task as the player's removal); the quality list closing before a click (it sits
inside the focused button); a query added to a URL with one (its only caller passes none); one-digit SubRip hours
(`vtt.mjs` reads any number of digits); stream addresses in a saved archive (kept on purpose; credential headers are
stripped).

Accepted as is, real but too rare to change: the fine timeline's picture after a switch to a video at the same frame
and time, an audio canvas kept just past the edge after a seek back and drawn without its silence marks on a resize
there, the "Dimensions:" tooltip line of a quality known only by its label, a UTF-16 subtitle without a BOM, a title
that is only a service's name, the site scripts' sets of reported manifests (a few KB per video), an edit list's
start lost in `sampledDuration` when a fragmented track starts at 0 (tens of ms), a second finger ending a touch
drag, a refused `play()` at a GIF's start, and a cleared subtitle track held by the syncer or `lastActiveTracks`
until the next use.

The fixes' diff then went to the Claude API and to DeepSeek; neither found a defect. Settled by the code: a carriage
return before a `<br>`'s line end (`srt2webvtt` removes every `\r` before it splits the cues), and a line of spaces
lost to the collapse (the test "keeps a line of spaces or tabs inside a cue" fails if it is). Accepted as is: a page
refused with 403 or 404 is not cancelled either (an error page is small, and the 15 s timeout ends it).

## @stylistic/list-style replaces the deprecated spacing rules (2026-12-11)

`array-bracket-spacing` and `object-curly-spacing` are deprecated since @stylistic 6; a later major version removes
them. `list-style`, limited to `[]` and `{}`, takes their place: a list sits on one line, or has each item on its own
line after a line break at its opening bracket. Its `--fix` alone joins every list whose first item shares the
bracket's line, which made 459 more lines over 160 characters, so a one-time script ran a local rule beside it: a list
whose joined line would pass 120 characters, or that holds a comment between two items, got a line break after its
bracket, and list-style put its items one per line. 305 files changed (117,240 lines to 123,421); lines over 120
characters went from 2,084 to 1,875, over 160 from 100 to 93. Six lines over 120 are new, each one item longer than
that. Word and number lists went one item per line too (no exceptions). The commit is in `.git-blame-ignore-revs`.

Formatting only, checked three ways on every file against the commit before: the same espree AST (comments
included), the same Babel AST (comment attachment and parentheses included; Babel shares no code with espree), and
`tools/same-code.mjs`. A planted one-word change was caught by both parsers, and a second run of the script changed
nothing. Lint, typecheck, the full unit suite and the build passed.

A second Claude agent swept everything that reads the code's text rather than its program: tests matching source
text, the build's SPLICER directives, workflows and hooks, function text, hashes, stack lines, next-line directives,
line numbers in the docs. Nothing was silently weakened. One check broke loudly: the mpv helper's text is its version
(`mpvHostVersion.test.mjs`), so restyling it would make every mpv user reinstall it. It keeps its text and
`eslint.config.js` leaves list-style off for it; a test fails at its next version until that block is gone. Two line
numbers in `docs/notes/playback-testing.md` became names (one was already wrong). The e2e fixtures' recipes are
their builders' text (`buildFixtures.mjs`): changed, they are built again once.

DeepSeek V4.1 Flash read the script. Real, and fixed though no file here had them: a parenthesised item read as a
comment between items, list-style's line-break test taken from the token after the bracket instead of the first
item, and a trailing comma comma-dangle was about to remove counted in a line's length; run again from the original
files, the output was the same byte for byte. Rejected: a comment right after the bracket (none here; it would have
been reported), and a sibling list on the same line misjudged (the long-line pass catches what that misses).

A second Claude agent then reviewed the finished branch with its own check (acorn, parentheses kept; token streams
equal but for trailing commas; every comment on the same line as its neighbours): formatting only. It found what
list-style does not do. It checked no spacing at the brackets of a list spanning lines (`[ {` ... `} ]`, 352 such
lists, none spaced) nor in an empty one (`[ ]`), which the old rules did; and its fix, which the editor runs on save,
joins any list whose first item shares its bracket's line, at any length (218 characters in its test), so the 120
character shape would wear away. **Fixed:** `empty: 'never'`, and `tools/eslint-list-rules.mjs` with two rules:
`list-wrap` breaks after the opening bracket of a list that would pass 120 characters on one line, holds a comment
between two items, or has an item before the last spanning lines; `list-bracket-spacing` takes the old rules' place
at the brackets of a list spanning lines. `tests/unit/eslintListRules.test.mjs` has their cases and the repository's
own config fixing as the editor does (both fail with the rules off). The third condition restyled twelve test files
whose lists list-style had joined around a method's body (`}, preventDefault() {`), a second formatting-only commit
(the same program by both parsers), also in `.git-blame-ignore-revs`. Accepted as its cost: argument lists of
command lines (ffmpeg's) have a flag and its value on separate lines, and word lists lost their grouping.

DeepSeek read the two rules. Real, **fixed** with a test each: a parenthesised item's `(` was left out of the joined
line's length, and an item spanning lines only inside its parentheses (`(` / `1` / `)`) did not count as spanning
(its node is one line). Settled by the config: a comma that starts a line (`'x'` / `, 2`) is moved back by
comma-style before list-wrap measures the list (a test runs the repository's config on it).

## The "proxy" permission becomes the switch for Firefox VPN (2026-12-11)

The owner's decision: on, FastStream follows the page through Firefox VPN; off, it does not use the VPN, and a refused
file is not asked through a page the VPN carries (`PageFetch.allows`, notes/player.md "Firefox VPN"). The Claude API
and DeepSeek V4.1 Flash each read the diff with the changed modules.

**Fixed** with a test each (both fail without the fix):

- **A Firefox VPN proxy the mirror cannot copy** (MASQUE) closed the page route but got no button, since the button
  wanted a copyable proxy: the video failed with nothing offered. The button now also shows for Firefox VPN's proxy
  (`status.vpn`), whose permission opens the page route. Found by both. `VpnPrompt.test.mjs`.
- **A host is one entry for all tabs.** Another tab's page (its site left out of the VPN) reaching the same host
  through a PAC file's proxy made `status` say `vpn: false` for a tab the VPN carries, which opened its page route.
  `vpn` now also counts the tab's own way (`guessFor`); a wrong "closed" only shows the button. DeepSeek.
  `VpnProxyMirror.test.mjs`.

Rejected: the button showing for a proxy of a PAC file or the network settings (DeepSeek). It was so before: the
permission copies any proxy the page took to a host, and the stand-in VPN of `ext-specs/firefox-vpn.e2e.mjs` is
such a proxy. Checked, no finding: `FetchLoader` is the only caller of the page route, and `route()` runs only after
the gate let a file through.

## A video the user started plays on, with the keyboard; the menu probe presses nothing else (2026-12-11)

His report on vinovo.to (notes/player.md "Content scripts", "Qualities only the page player's menu knows"). The
Claude API and DeepSeek V4.1 Flash each read the diff with the code around it.

**Fixed** (each covered by `user-started-takeover.e2e.mjs` or `backgroundUserStarted.test.mjs`):

- **A muted preview that a press anywhere let start** (a cookie banner's button) counted as the user's: the mpv
  record of user plays takes a press anywhere in the frame. Such a video now counts only with the press in its
  player. Claude API.
- **The page answers once, so it is asked only with sources to send**: asked before, a player that got none lost
  the answer. Claude API.
- **The fallback for a player not linked up yet** takes the latest player only while it is in the page and no other
  player's. Claude API.
- **A key typed in a field of the player** starts nothing. DeepSeek.
- **A `menuitem`/`option` outside a menu or listbox** is no opener either (outside a menubar). DeepSeek.
- **The Video.js test could pass without the probe**: it now also checks that the probe moved the mouse over the
  player. Claude API.

Checked, not a bug: the keyboard for an embed in a site's frame of another origin (Claude API). The top page's check
(`PAGE_TYPING`) takes a focused frame that holds a player as the player's: measured, the embed's player plays, has
the keyboard and F makes it fullscreen (a test of its own now).

Rejected: the player that takes the frame's place where it may not go fullscreen (`redirect`) still opens paused
(DeepSeek): it was so before, a flag in its address would be one a page could forge, and F cannot go fullscreen
there. The fallback answering for another player when two open in one frame (DeepSeek): the background opens one
player per frame at a time (`frame.playerOpening`), as `GET_PLAYED_VIDEO` already relies on. A press on another
control of a player that never played, moments before the takeover (DeepSeek): rare, and no player names its play
button the same way. Skipping only a menu item's own role instead of everything in a menu (DeepSeek): a control bar
marked `role=menu` would only cost the page's quality list, a pressed item opens a dialog.

CodeRabbit's review of the same PR (its first on this repository; 8 findings, 3 architecture notes). Real, **fixed**:

- **A muted video the user started in its player** stopped counting once the press was over 5 s old (the toolbar
  button pressed later); and **an unmuted one a key typed in a field let start** still counted. content.js now keeps
  where the press that started each video went (`userStartPresses`). `contentUserStartedTakeover.test.mjs`: both
  fail without it.
- The probe: **`caption_settings`** (an underscore is a word character for `\b`); **a label in a `menuitem`** passed
  the menu check while its click target was the item; **a `role=menu` outside a shadow root** was not seen from
  inside; **a state in data-*** (`data-state="pause"`, `data-audio="on"`) made a Settings button something else's,
  so the menu was never opened. Words now from class and id only, underscores as spaces; the menu check walks across
  shadow roots and checks the click target. `user-started-takeover.e2e.mjs` "a player of its own": the release
  before never opened its Settings.
- **The keyboard was asked for after a takeover whose source the player did not set** (it had one already, or the
  pick was a playlist of stills): now only with the source set.

Rejected: a quality row in a menu already open (CodeRabbit): the probe runs while the page's menus are closed, and
the rows of a menu it opened are `qualityRows`', not openers. A player that loads again after the page answered
(CodeRabbit): it starts paused, as any player that loads again did before; the takeover's start is once per player
on purpose, so a reload after a pause does not start the video again.

CodeRabbit's second review (after the fixes above; 1 finding, 1 architecture note). **Fixed: a play button the page
takes out on the press** (as it loads the file) lost its place in the player, so a takeover before the page's
`play()` opened paused. content.js keeps the press with the elements above it then (`composedPath()`).
`contentUserStartedTakeover.test.mjs` "took out", and `user-started-takeover.e2e.mjs` "in the page's place" (its
button now goes on the press, its `play()` 2 s after the file loaded, as on a slow hoster): both fail on the commit
before (paused, no keyboard). Not changed: a player frame the page loads again while the background still collects
the sources gets them with `userStarted`. That is the one send with the user's start; the first player never got its
sources, and the one that does is the player showing the video the user started.

CodeRabbit's third review (architecture note). **Fixed: typing in a hoster's embed was not seen.** The keyboard check
asked only the top page, which sees a focused embed as the frame that holds the player, not the field inside it: a
player that took over in the embed took the keyboard from a field the user typed in there after the press. The
background now asks each frame between the page and the player too (`REQUEST_KEYBOARD`); one between without
content.js does not count. `backgroundFullscreen.test.mjs` "types in the embed": fails on the commit before.

## CodeRabbit's security scan of the whole repository (2026-12-12)

75 findings, each with a pull request CodeRabbit wrote itself (#968-#1042, no tests run). Every one was read
against the code, most were made smaller, and all were merged as one branch, so one CI run and one release covered
the combination. Where one rule answered several, it replaced them.

Fixed:

- **What leaves for whom**: cookie rules and login headers by site (`siteOfHost`, the public suffix list in
  tldts), no HTTPS link renewed as HTTP, no credentials across sites (`sourceHeadersFor`, one function for all).
- **A stream of the internet reads nothing on the local network** (`isLocalDetour`): playlists, segments, length
  probes and mpv's playlist copies alike.
- **Firefox VPN**: every page request checks the permission in the background relay, also in one just woken.
- **Hostile media**: each parser now has a bound that a real file does not reach (`packetBudget`, `claimSamples`,
  `MAX_LISTED_SEGMENTS`, `FetchLoader.readBody`, the SRT, VTT and TTML readers), each measured against the longest
  real input known: a 5 hour film, a live window of days, a 100,000 line subtitle.
- **The mpv helper (34)**: no program path from the extension any more, a pipe is opened only while the mpv that
  made it runs, and off Windows its socket is in a folder of the user's own.
- **A kept buffer under any changed link is checked before it plays** (`docs/notes/storage.md`).
- **Tools and workflows**: paths, pins and tokens (the #968, #993-#1019 and #1023-#1032 commits).

Rejected:

- **RE2 for the URL lists (#1027), a worker for the custom source patterns (#1038).** Only the user writes a
  pattern (the owner's decision in `firefox-optimization-ui-review.md`). RE2JS is 268 KB, loaded with the background,
  and knows no lookahead, so working rules would stop. The worker dropped detections when 64 waited, and turned the
  patterns off for the session after 500 ms. Measured: `/(.*)/(.*)\.m3u8$` takes 1.6 s on a 2 KB address of
  slashes and 21 s on 4 KB, so a page could slow down someone with such a rule.
- **The kept buffer only under the very same link (#1039, #1040, #1042).** Most hosters sign a link anew at every
  load: a reload would download everything again. The byte comparison already there answers the finding.
- **The remembered time by page, frame, container and full link (#1041).** A signed link differs at every visit, so
  nothing would resume. The leak it names was real in one case, which CodeRabbit gave when asked about the closing: a
  page that lists another video's file before its own, on one shared host, was given that video's time. Fixed
  without the link: the time goes by all the list's files, not the first (`VideoSource.setQualities`).
- **The failsafe installing each update in Firefox to check its signature (#1033).** Firefox checks the signature of
  every update itself, and a driver that does not start would be reported as a broken update path.

The four closed ones (#1027, #1033, #1038, #1041) were put to CodeRabbit and DeepSeek once more: both agreed on
#1033 and, for #1027 and #1038, that nothing small stops a slow pattern without losing what patterns find. CodeRabbit
names a warning in the options as the one cheap step; it stops nothing and is wrong at times, so it was left out.

The release's scan opened seven CodeQL alerts, all in tools, three of them dismissed before: a dismissal ends when
the lines around it change. Fixed where they start: `unpack.mjs` takes an archive in its own folder only, the Firefox
API watch takes no path with a link in it, `recut-patch.mjs` hands a download to tar without writing it.

CodeRabbit's review of the combination (#1046, 10 comments). Fixed: a **Download button with a `data-quality`** was
pressed by the quality probe (`user-started-takeover.e2e.mjs`); a frame's kept VPN way lost to another frame's new
stream during the restore; the RAM save's limit left out the chunk being written; the download line did not name the
VPN when a page carried the downloads; a helper could remove the main window's record just written by another; the
installer wrote `config.json` after the script that marks it as installed. Rejected:

- **A kept part under the very same address, while the buffer is still checked.** The same address is the same file,
  as Firefox's own cache takes it; the check is for addresses that changed (below: such a part is now outside it).
- **An init segment of 8 KB or more as proof.** Real ones are 0.6 to 3 KB; the DRM boxes that make larger ones belong
  to streams FastStream does not play.
- **The play fails when the window's record cannot be written** (a full disk). The stream plays; only the next one
  gets an mpv of its own.
- **An end for a check that never gets its proof.** Nothing is played from what it covers, and those parts go with the
  source, as any download does. A time limit would drop the buffer of a video left paused.
- **A state in a Settings button's class ("play", "muted") ignored by the quality probe** (second review). A button
  passed over costs the page's quality list; one pressed wrongly changes the page's player.
- **A request refused as a detour to the local network counts as a failed download** (third review), so the queue
  waits a second and uses one connection fewer. Only a stream that names such addresses loads slower.

Two more readers (Claude) compared every pull request with the combination, half each. Fixed: **kept parts whose own
address has no signature waited for a check that never came**, so a second reload or a renewed link lost them
(`changesWithLink`; `DownloadManagerHandOff.test.mjs`); **a DASH file's index that failed once was asked for by
nobody again**, so a save stayed at 0 % and such a video loaded for ever (`isIndexSearch`; `DashLoader.test.mjs`);
**the helper's window record was lost when another program had it open** (`noteWindow` tries for 200 ms;
`MpvNativeHost.test.mjs`); documents that still named the mpv path option and hls.js 1.7.4.

CodeRabbit's notes on the VPN message (#1044). Fixed: newer sightings win per frame during the restore, and a save
that failed is written again. Rejected:

- **A way known from before the background was unloaded must be seen again before its proxy is used.** It is as old
  as one the background would have kept in memory, and the page's own next load corrects either.
- **The download line names the VPN by the source's address, not by each request.** Every host the player asks takes
  the way of the source's frame from its second request on (`noteOwnRequest`).
- **The error names the permission although the request may have failed for another reason.** It does so only for a
  failed request of a stream the VPN carried while FastStream may not use it. Which answer a site gives a foreign
  address (403, 404, a closed connection) differs, so the status cannot tell the two apart.

## Firefox VPN switched under a video (2026-12-12)

DeepSeek V4.1 Flash read the change (`docs/notes/player.md`, "The VPN switched under a video"). Fixed: a tab that goes
direct was said to use the VPN, and its page was asked for a new link through it, while another tab reached the same
host through the VPN (`VpnProxyMirror.proxyOf`, `followPages`); the background's own requests for a player in a tab of
its own stayed on the VPN (`follow`); a video the user left while its page was asked for a new link counted as one
without (`FastStreamClient.linkRefused`, `LinkRecovery.afterSwitch`). The tests of the four fail without the fixes.
Rejected:

- **The kept links win over those seen before the restore.** Meant: the way a link was first asked for is the one it
  was made for, and the page may ask for it again after the switch.
- **A player in a tab of its own keeps the VPN once its page closed.** Nothing tells its way any more. Its requests go
  direct as soon as the VPN refuses the old token.
- **A player's page stays its page when the next address is none a page named.** The last page is the best guess left.

CodeRabbit (#1050). Fixed: the way check's own request told the mirror the refused token again (`rememberProxy`); two
frames with videos from one host mixed up their ways (`notePlayer`); a seek before the new link loaded was lost, and so
was the time of a page loaded again whose first link is refused (`startTime`); a fallback stream started at 0:00; a
later refusal was not told once files had come after the first; the page loaded again though the user paused while it
was asked; an advert at the film's address could take the film's time (`resumesIn`); the whole links were kept in
`storage.session` (now a hash); the page loaded again by itself beside another player, which may be saving; an open
tunnel could hang the e2e's end. Second round: a background started again did not know the tab's other player, and the
page loaded again beside it (`RELOAD_PAGE` counts the kept frames too); a page loaded again before its video showed
anything lost the time it was to start at (`continuation`); a player in a tab of its own went over to another tab that
played the same video later (`notePlayer`). Third round: a frame's page was asked for a new link the player's way even
where the frame goes another, so its site could see the address the VPN hid (`followPages` leaves it out); a player's
page could be told any address to load as an image (`page-fetch.js` knows the one); a page the user had gone on to was
loaded again for the last one's player, and a player whose end woke the event page still counted (`FRAME_REMOVED`).
Fourth round: the page of a frame whose way is unknown was asked all the same (`followPages`); a new link was noted for
the tab's next page; between the question for the way and the reload the tab's state could still change (`VPN_STATUS`
waits for it now); a pause less than a second before the answer was missed (`LinkRecovery.look`); a seek to 0:00 gave way
to the time before it; a video reloaded before it showed anything did not play on by itself; a click on the message
waited for the tab's state, and the user could be on another page by then; once the VPN refused its token, nothing told
any more that there was one, and the page of a frame whose way is unknown was asked (`vpnSeen`). Rejected:

- **A new link's page may be fetched another way than noted**, when two players of one site whose tabs go different
  ways ask at the same moment. A site's pages go one way; only Firefox's "Continue without VPN" differs by tab. The
  link is then refused once more, and the page loads again. Nor does the site learn a new address: the tab that goes on
  without the VPN shows it already.
- **The page's own request to the check's address is taken for the check.** It tells the same: the way that frame's
  requests go, from Firefox and not from the page.
- **The first player that asks goes on with the video, whichever it is.** As after "next episode". With two players
  nothing loads by itself, and the time goes only to the same video (`resumesIn`).
- **A seek to 0:00 by key, or in the second before the page loads again, gives way to the time before it** (the place, or
  the remembered progress). It takes the switch, a refused link and a seek to the very start within one second, and the
  video then plays on where it was: one more seek. Keeping it would need a start time of 0 that overrides the remembered
  one, through the reload.
- **With the tab state unreadable, another player in the tab is not known.** `storage.session` must fail just as the
  event page starts again, with a second player saving: never seen, and the toolbar's states would be lost with it.
- **A reload that fails is answered as done.** `tabs.reload` fails only for a tab that is gone, and its player with it.

Found by looping an e2e case that had failed once in five runs: a reload refused for coming within ten seconds of the
last was not asked for again, as the downloaded parts played on without another refusal; and a part asked for in the
moment of the switch came the old way and counted as proof that the link works (both in `LinkRecovery.mjs`; 2 failures
in about 10 pairs of switches before, none in 10 after).

Found on the way: the red message stood in the control bar, which hides while a video plays, so nobody saw it
(a screenshot; the test had only read its text); a click on the whole text above the bar paused the video under it.

## CodeRabbit's and Codex's reviews of the December pull requests, 2026-12-25

CodeRabbit on #1085 (MPV autoplay from mpv's episode), each with a test in `backgroundMpv.test.mjs`, `backgroundMpvThin.test.mjs`
or `mpvThinHost.test.mjs` that fails without the fix:

- **A `?t=` in the address dropped the episode's stream**, and the page was loaded again (`mpvPageAt`).
- **Another stream of the same tab** could take the window while the continuation waited for Firefox: the old episode's next
  still opened. Only the tab was compared (`MpvWatch.taken`).
- **MPV switched off in the tab** during those waits was not honoured (`turnedOffHere`).
- **The tab opened for the next episode counted as mpv's page at once**: with no stream there, the next key skipped an episode
  (`MpvWatch.opened`). Codex on that fix: the key pressed again started the wait anew, and a short episode's stream that had
  come before no longer counted.
- **No answer about `window-minimized` was taken for "not minimized"** (the helper).

CodeRabbit on the whole batch (#1096), each with a test as well:

- **The tab went to another page while its links were read**: the answer was still taken for the page shown (`episodeLeft`).
- **MPV switched off in the tab** left a tab already opened for the next episode loading (`dropOpenedEpisode`), and the page
  that shows the episode was still loaded again (`playEpisodeShown`).
- **The page shown is the next season's first episode** and links neither itself nor its season: "the series ended"
  (`getNextOrPreviousButton`).
- **fast-check 5 returns a promise from every `fc.assert`**: 72 checks ended before their result was in. All are awaited, and
  a lint rule keeps it so.
- **The security route's two checks** hung on one another: each is started by its own runs now
  (`security-overrides-dispatch.test.sh`).

Its second review, and Codex on the fixes of the first:

- **A tab opened for the next episode that took a new mpv window** was switched off with the tab left (`letGoOfTab`).
- **A page whose site put a hoster into its address while mpv was starting** had its episode links not kept, so a closed tab
  ended the series; the same for a queued stream (`rememberEpisodeLinks`, `noteQueued`).
- **A tab opened for the next episode that the site sent on** was not known any more: the key opened another
  (`noteEpisodeRedirect`).
- **MPV mode switched off while that tab was made** left it in MPV mode (`goToEpisodeInNewTab`).
- **The page's qualities stayed in the menu where the player could not be set up**, and a pick did nothing
  (`getPageQualityLevels`).
- **The larger buttons covered the time**, measured with every button shown: 28 px at 720 px wide for a film of over an hour,
  where the old ones left 36 px free (`--bar-button`, `control-bar-width.e2e.mjs`).

Rejected: **a page in the hash (`#/episode-2`) keeps the last episode's streams**: a hash route counts as a new page
(`isSamePageUrlChange`), now with a test. **A video in the query beside an address that names the episode**: the same season and
episode in the path are the same episode, and `?video=2` there is a hoster; no supported site was named.

Rejected: **the first page after a click on a next button without an address may be the user's own pick**. It takes a pick between
the click and the page it brings, well under a second, and mpv then only stays behind the browser. Telling them apart needs a
signal from the content script through the whole hand-off.

Codex on the player's buttons (#1086, #1088): **a source that failed to load kept the last video's quality, sound and
language menus**, now with a number on them (`FastStreamClient.failedToLoad`; the menus alone did so before). Its hint that the
time runs into the next button at 701 to 714 px was put aside as one for videos of ten hours: wrong, see the second review above.

Found through the CI of #1086: the failed parts' button stood beside the message that the page must be loaded again for up to a
second (`LinkRecovery.tell`, `InterfaceController.hideFailedParts`).

CodeRabbit on #1100 (9 findings, 2026-12-25), all taken but the last:

- **A report could hold the last video's failures** where two addresses differ in their query alone: what goes on is told by how
  the source is set (`rebuild`, `keepChoice`, a fallback), no longer by the identifier (`FastStreamClient.setSourceInternal`).
- **A request through the page could be given up after the short wait meant for the host's own answers**: asked after a refusal, or
  with the host's route gone meanwhile (`FetchLoader.awaitFirstByte` goes by the attempt's own way).
- **A late "download refused" marked the next video's save button** (`SaveManager.showSaveFailed`).
- **A tool dragged out of "more" stayed in a bar without room for it** when the same tools were away as before
  (`ToolManager.placeTools` after every drag).
- **The spec of the long menus measured hidden ones**: opened, the loop menu stood 2 px over a low player's edge (`.loop_menu`).
- Smaller: untimed ranges placed once for a pick (`DownloadScheduler.tooFar`), the bench's failures at most 100 % together, a
  test that went by the warning in place of the case.
- Rejected: `pnpm permissions check` may fail in CI. It passes there.

Codex on #1099 (6 findings, 2026-12-26):

- **A quality picked in mpv still switched the page after mpv was closed**, when it waited for the pick before it (`fileInTurn`).
- **A late look at the subtitles of the video before replaced the next one's** (`sendLateCaptions`).
- **A Playerjs playlist written into a script gave the subtitles of all its episodes** (`PageSubtitles`, `namesPlaying`).
- **A list with file names the page wrote unescaped was not found** (`PageWrittenQualities`, `fileNames`).
- **A page that never loads anew kept every video's subtitle files** (`offeredSubtitles`).
- Rejected: with a window per stream, mpv's menu offers qualities nobody can answer for. Its script leaves those out while
  FastStream does not follow the window.

Codex on those fixes, three taken: **the subtitle files of the video before could not be read any more by a player still open** (their
texts go, their addresses stay), **episodes told apart by the query alone, or written as relative names, were still mixed**
(`namesPlaying` compares addresses), **a look out of time dropped what it had found**. Left as it is: whether the user picked what the
tab shows instead of the episode is told by whether they look at that tab (`isLookedAt`). Wrong only within the seconds an episode
takes to load, for a site that rewrites its address while the user watches it, or a pick in a tab left at once.

CodeRabbit on #1099 (17 findings, 2026-12-26), 15 taken:

- **A quality picked in mpv paused the page before it was known to play that video**: the pause goes with the switch now, right
  before the click, and the video is checked again once the menu is open (`PageQualityControl.select`, its `beforePick`).
- **Of a season, the files of the first episodes filled the list of 64** before the others' were dropped (`MAX_MET`).
- **Episodes with one file name and another query** counted as the same one, and **the cues the page had read for other episodes**
  stayed (`Files.settle`).
- **With several DPlayers, Artplayers, OvenPlayers or a JW Player on a page**, another one's subtitles or choice were taken
  (`fromMenu`, `opened`, `holds`).
- **A state of two values was read as a `useMemo`**, its second lost; a list's getters ran (`PageObjects`).
- **Playerjs's string with an apostrophe in a name, a file named by one or two characters, a name a script writes escaped** were
  not found (`PageWrittenQualities`).
- **A track listed by its name was never shown by itself** once its text came; synced or saved after a long read, it could be
  another video's by then (`SubtitlesManager`).
- In part: the cues a page gave its other `<video>`s stay listed, as the files of their `<track>` elements do.
- Rejected: **captions found late are listed though another source of the page plays by then**: the page's captions stay with a
  picked source on purpose. **A choice kept for a source that waits behind another video's** may add that one's failures to a
  report: a few lines more in a text the user reads before sending it.

`page-qualities.e2e.mjs` asked for "33%" of frames counted in whole numbers: 34 on a slow runner in one of three runs.

Codex on those fixes, two taken: **the page stayed paused for good** where its option was switched off between two picks (the second
one stopped the first one's timer), and two getters of a page's own objects ran (`Files.settle`). Rejected: a cue track that two
episodes of a list share is the first one's.

CodeRabbit on the answers: two of them were half done. **A player's subtitles were still taken where the video is in none of the page's
players**: one with another video inside is left out now, however many there are (`PageSubtitles`, `holds`). **Playerjs's string ended at an
escaped quote**; in JSON that is a string itself, the last quality got a wrong address besides (`FILE_STRING`).

A review of the whole background and page side before the merge of #1099 (2026-12-26) found two faults of its own subtitle work:

- **A page that becomes the player itself** (an embed that may not go fullscreen) **lost its subtitles** when a file was slow, and those
  of a long list could not be read by anyone. It reads all of them first now, for 2 s at most, and hands them over with its answer
  (`handlePlayerOpen`, `openPlayer`; `iframe-redirect.e2e.mjs`).
- **After a reload, a subtitle file the network saw was taken for the video before's**, as the list of the page before stayed
  (`FrameHolder.reset`).

CodeRabbit's second review of #1099 (2 findings): **a player of another video was still found through a variable of the page**
(`PageSubtitles`, `ofVideo`). Rejected: mpv closed in the second the page's menu opens for a pick still lets the page switch and
pauses it. It is paused for mpv already, and calling a pick back would need a way of its own through the background.

## The rest of the audit of 2026-12-26

The same day the network layer, the players, the background, the page scripts, the native helper and the tests were read for
faults, each proven by a script before it was fixed.

- **A live DASH stream, and every later period of one with several, kept all it had played** until the player closed: the store has
  no place for such a segment, and nothing else frees one (360 MB after 16 minutes of 3 Mbit/s). It goes once dash.js has it
  (`DashLoader`). So does a live HLS playlist asked for with delivery directives, whose address is another one each time.
- **With one connection an encrypted HLS stream could wait for good**: its key was asked for behind the segments
  (`HLSFragmentRequester.decryptionFor`).
- **A player put in the background while its playlist loaded stayed at "Loading"**: hls.js takes no abort of a playlist, so it gets
  an error, and asks again (`HLSLoader`).
- **The init segments were never in the hand-off's order**: they are kept at -1, which no loop reaches (`HandOffOrder`).
- **After Firefox unloaded the background, a player's first message met one that did not know its frames yet**, and later ones one that
  knew the page's only: fullscreen, "Fill the page" and the mini player of a player in an embed, a quality of the page's menu, a
  subtitle the page reads. Such questions wait for the kept state now, which names every frame above the player (`AboutPlayersPage`,
  `playerPageFrames`; `backgroundRestart.test.mjs`).
- **An HLS stream with several init segments was saved as a file that does not play on after the first change**, and reported as
  saved (`HLSSaveInit`).
- **The updater looked for `wsl.exe` in every PowerShell module** (`Test-OnPath`; workflows.md).
- **Firefox VPN switched twice within ten seconds, and one file came after all: the video stood still for good.** Found in a CI run
  that failed twice (`firefox-vpn-switched.e2e.mjs`): a file since the switch counted as "the link works", though everything after it
  was refused. A video that stands still with a refused link loads its page again (`LinkRecovery.standsStill`).
- **CodeRabbit's review of these fixes (#1102) found six more, all real**: an encrypted stream's later init segments kept hls.js's
  key, so such a save failed (`takeOverDecryption` took over the first alone); a later init segment that playback had loaded was
  dropped from the store after the check, and missed in an archive saved instead; the same tracks in another order counted as
  others; a playlist hls.js had given up in the second before its error was reported got the error all the same; `Test-OnPath`
  stopped at a PATH entry that is no path, and its test at a temp folder with an apostrophe.

Checked, nothing found: the native helper's message checks and start of mpv, `MpvRelayWatch`, what the player's interface runs all
the time.

## MPV went along to websites nobody chose it for (#1122, 2027-01-02)

The owner's report: a site on the MPV Allowlist links to one that is not, and MPV stayed active there, in a new tab and in the same
one. It looked like something the two sites share, but any other site did the same: the three causes and the rule that replaced
them are in `docs/notes/mpv.md`, "MPV stays on its own website".
