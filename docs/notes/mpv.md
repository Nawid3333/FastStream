# MPV mode and the native host

> Why the code in this area is as it is. A date on an entry is when it was learned; where
> the code and its tests say otherwise, they win. A section named in quotes may be in
> another file: [README.md](README.md) lists every section.

## MPV mode and the native host

Desktop only: Firefox for Android has no native messaging, so MPV mode is off and hidden
there ("Firefox for Android" in `build-and-release.md`).

Feature branch `Mpv-feature`. Allowlisted sites hand their detected stream to
mpv on the user's machine instead of the in-page player, over native
messaging to `com.faststream.mpv`.

**The host in `native-host/` is not part of the extension build.** It is a
separate Node script the user installs with `native-host/install.ps1`, which
copies it to `%LOCALAPPDATA%\FastStreamMpvHost`, writes a `.bat` wrapper (the
browser runs the manifest `path` directly and cannot execute a `.mjs`), and
registers the host under `HKCU\Software\Mozilla\NativeMessagingHosts`.
Editing `native-host/faststream-mpv-host.mjs` in the repo changes nothing
until it is copied to the install directory — a rebuild does **not** ship it.

**The host's version (2026-10-04).** `HostVersion` in the host goes out with every answer
(`withHostVersion`), and `RequiredHostVersion` in `MpvBackend.mjs` is the oldest host the
extension works with. An answer with a lower version, or with none (a host from before
versions answers "unknown message"), is an outdated host (`MpvBackend.isHostOutdated`).
Since host 32 it gets no stream: `MpvBackend.checkHost` pings before the first stream after
each background start, and again while the last answer was outdated, and an outdated host
makes the hand-off fail with `hostOutdated` and what to run (`options_mpv_test_outdated`,
`_unix` outside Windows). That shows as "!" on the toolbar button in MPV mode with what to
run in the tooltip (`tab.mpvHostOutdated`, persisted like `mpvError`), as the player's
"Could not open in mpv" reason, and after "Test mpv connection". This replaced `mpv-host-changed.yml`'s e-mail. **Every change to
the host file or to `install.ps1` raises `HostVersion` by one, and `RequiredHostVersion` to
the same** (the owner, 2026-11-21: only the latest helper; one "Update mpv" per helper change
is a small cost next to code and tests for older helpers, so helper changes go out bundled):
`tests/unit/mpvHostVersion.test.mjs` records both files' SHA-256 beside the version, fails
until `HostVersion` and the record agree (the failure prints the new hashes), and checks
`RequiredHostVersion === HostVersion`. The installer counts because `update-local.ps1` tells an installed host
from the repository's by the host file alone; a raised `HostVersion` changes that file. The
extension changes with it, so such a push releases, Firefox updates the extension, and
the next hand-off on the owner's PC shows the "!" until `update-local.cmd` (or
`install.ps1`) has run.

**Host 35 (2026-12-24, #1076; RequiredHostVersion 35).** A `play` may carry `raise: false`, which the next or previous
episode does, asked for by an end or in mpv: an open window takes the stream where it is, behind the browser, and the answer says `focus: 'kept'`. The
helper leaves out `fullscreen` then too: the window has what the user gave it since. A new window (none was open on the
helper's pipe) is raised and fullscreen as ever, and so is a minimized one (`window-minimized`, asked before the load), or
one that gave no answer to that (an error is an answer: mpv has no window then):
gpu-next can fail to start a file's video while minimized ("Could not initialize video chain", see Host 30), and mpv ends.
mpv itself takes the focus only when its window opens (`--focus-on`'s default, `open`), not for a file loaded into it. Which
streams stay behind: "mpv's window stays where it is" below; a click in the page and the queue raise as before.

**Host 34 (2026-12-12; RequiredHostVersion 34).** Two ways for something else to take mpv's place are closed:
- **The program is chosen on the PC alone.** The options page's mpv path went out with every `play` and `ping`, and
  the helper started any file named like mpv: an extension taken over could download an `mpv.exe` and have it run.
  The option is gone; `config.json`'s `mpvPath` (`install.ps1 -MpvPath`), the usual folders and the PATH count
  (`resolveMpvPath`).
- **A pipe is connected to only while the mpv that made it runs** (`openPipeFor`). Every account of a Windows PC sees
  the pipes' names, and could make one of a name whose mpv closed, to be sent the next stream's address and headers.
  Each start now takes a new name, and the helper keeps a record beside its `config.json`
  (`faststream-mpv-window-main.json`, or the window's id: the pipe's id and mpv's process id, `noteWindow`); a window
  whose process is gone, or is another account's, is closed. A pipe's owner was not asked through PowerShell, as a
  pull request did: each message would have waited for its start and a C# compile. Left open: a process id that
  Windows gave to another program of the same user.
- Off Windows the socket is in a folder of the user's alone, `faststream-mpv-<uid>` in `$XDG_RUNTIME_DIR`, else in the
  temp folder (`privateFolder`: made 0700, refused when it is a link, another user's, or open to others).
- An mpv open from before the update plays on, but takes no further stream: the next one gets a new mpv.

**Host 33 (2026-11-25, mpv-config's queue; RequiredHostVersion 33).** A `play` may carry `queue: true` for a window
that is open (with `window`, never `newWindow` or `fullscreen`): the helper hands the stream and its per-file options
to mpv-config's `queue` script (`script-message-to queue add-stream <target> <options JSON>`) instead of a `loadfile`,
so the stream waits behind what plays ("The queue" below). No mpv on the helper's pipe: a fresh one plays it, as any
play. A queued private window's playlists and subtitles stay while the mpv they wait in runs, a day at most
(`markQueuedFolders` writes `queued-<pid>` into both folders; mpv-config's `faststream-private.lua` removes them once
the stream left the playlist). The capability list names `queue`.

**Host 32 (2026-11-21, the latest helper only; RequiredHostVersion 32).** The owner supports only the
latest Firefox and the latest mpv helper, so no code for older helpers is kept. The helper drops the
`open`, `status` and `watch` messages of extensions before host 15 (`launchMpv`, `loadIntoExisting`,
`queryDecoder`, `watchMpv` and its copies of the target builders, which `MpvTarget.mjs` holds); the
extension drops `capabilities` (`learn()`, `mayUse`), the legacy watch and decoder question, the
fallbacks for "unknown message" and `player_mpv_needs_hls_helper`, and sends a helper below 32 nothing
but a ping (above). Every message to the helper may be 16 MB (1 MB without a stream's playlists
before). The helper still names its `capabilities`, which extensions before this one read.

**Host 31 (2026-11-21, subtitle files no mpv reads; RequiredHostVersion stays 19).** Found by the review
of 2026-11-21 (`docs/history/reviews.md`). A play's subtitle files now follow its playlists: `playMpv`
writes them, and removes their folder at once when the play failed (no mpv on the pipe and none could
start, the open mpv refused the stream, the window was closed), never when mpv was only busy (the load is
in its pipe). A private window's subtitle folder also goes by its age, two minutes as its playlists'
(`removeOldSubtitleDirs`, whenever a helper ends), and a folder whose files could not all be written is
removed with the error. Before, a private window's subtitles stayed a day whenever no mpv played them
(mpv not found, a refused or failed load), and a failed write left its folder.

**Host 29 (2026-11-20, a private window's temp files; RequiredHostVersion stays 19).** The owner's
decision D1 of the 2026-11-19 audit: mpv removes a private window's temp files itself.
- A private window's subtitles go into `faststream-mpv-subs-p-<6>` (`PrivateSubtitleDirPrefix`), its
  playlists into `faststream-mpv-hls-p-<6>` as before. mpv-config's `faststream-private.lua` removes the
  files the helper wrote there (the playlists, `target.txt`, the stream's subtitle files) once mpv has
  moved on from the stream or closes; a folder of any other name is never touched, and the empty folder
  goes by its age. Before, they stayed whenever no helper ran again to remove them: Firefox closed while
  mpv played, "Reuse one mpv window" off (no relay watches mpv then), a relay that stopped early; a
  private window's subtitles stayed a day in any case.
- A busy mpv keeps a private window's playlists too now (host 28 kept everyone else's): removing them lost
  the stream mpv still had in its pipe, and with it the one it played (X3 in host 28 below). If mpv never
  runs that load (killed), the next helper to end removes them by their age (two minutes).
- With an mpv-config older than the script, a private window's files stay as before host 29, and a busy
  private play's playlists go by their age instead of at once.

**Host 28 (2026-11-19, two faults of the playlist files; RequiredHostVersion stays 19).** Found by the
audit of 2026-11-19 and measured with the real helper code against a headless mpv 0.42 of its own
(`--no-config --vo=null`, a pipe and temp folder of its own):
- *A `#` in the temp folder's path* (a Windows account whose name has one). ffmpeg resolves a playlist's
  name against the master's own address up to a `#` or `?`: for `...\user#1\...\master.m3u8` it opened
  `...\0.m3u8` beside the folder `user` ("parse_playlist error No such file or directory", "Failed to
  recognize file format"), the video mpv was playing was gone, and the helper had answered ok. A media
  playlist alone (whole http(s) addresses) plays there. `hlsMasterIn` now writes a master's playlists as
  whole paths with forward slashes in such a folder, and only there; it reads the result back as ffmpeg
  would (`hlsAddresses`). Measured: the same package plays, a master with an audio rendition
  (`URI="..."`) too. Spaces, umlauts, `%`, `&`, `+`, `=`, `;`, `,`, `'` and brackets in the path needed
  nothing (measured; Windows allows no `"` in a name, and a path with one and a `#` is refused where a
  `URI="..."` would need it). Not measured on Linux or macOS.
- *A master that cannot be named whole there is refused* ("Could not write the playlists of the stream for
  mpv: ..."; nothing is written, mpv is not asked): an unquoted `URI=`, which the extension never writes, or a
  line the whole path makes longer than ffmpeg reads. Written as sent, such a master did not only fail: ffmpeg
  opened what lay beside the folder the `#` cuts the path at. Measured with the ffmpeg program (N-124093,
  2026-04; no mpv could be started, the owner's was playing): two playlists put there were read and their
  segments asked for. The helper's rule is that ffmpeg opens the package's own files and http(s) addresses and
  nothing else; before host 28 it did not hold for a master under such a path. Refused there as well: a temp
  folder that is no whole path itself (a relative `TEMP`). ffmpeg resolved the names written for it against
  the master's folder once more (measured: "Opening 'work\work/user#1/.../1.m3u8'", no such file). Without a
  `#` nothing is rewritten for a relative `TEMP`, and the entry goes to mpv as a relative path like every
  temp file of the helper (its subtitles too): that works only while mpv's working folder is the helper's.
  Not handled; no setup with a relative `TEMP` is known.
- *ffmpeg reads a playlist's line up to 4095 bytes and drops the rest* (`ff_get_line` into `char
  line[MAX_URL_SIZE]`, the same code in mpv's ffmpeg; measured: an address of 5000 bytes was asked for up to
  its 4095th byte, an address behind 4095 bytes of the same line never). `hlsAddresses` reads a line that far
  too, for every package: before, a `URI` cut short was checked whole, and a key address cut to `http` is a
  file beside the playlist to ffmpeg. The first form of host 28 wrote a line the whole path had made longer,
  and ffmpeg read the start of the path, the whole name of another file (Codex found it; measured with a
  playlist put at that name, whose segment was asked for). Both are now refused. From a line's end ffmpeg
  removes the spaces of ASCII and no others (`av_isspace`), and `hlsAddresses` does the same: a master naming
  `0.m3u8` with a no-break space behind it passed the check, and was another, missing file to ffmpeg (Codex).
- *The first line as ffmpeg reads it* (Codex's third pass; measured with the ffmpeg program). The check asked
  only that a file starts with `#EXTM3U`. ffmpeg compares the first line with it (`strcmp(line, "#EXTM3U")`,
  after the cut at 4095 bytes and without the ASCII spaces at its end): `#EXTM3Ux` and `#EXTM3U` with a
  no-break space behind it are "Invalid data", and the helper had answered ok for a file mpv could not open.
  Such a file is refused now ("no playlist text"). `#EXTM3U` with spaces behind it, also past 4095 bytes,
  and line ends of a carriage return alone are read by ffmpeg, and taken as before. The rule is for every file
  of a package. Beside a variant it can read ffmpeg skips one it cannot (measured: it played the other), and
  with no other it fails; the helper takes a package whole or not at all, as it does for a playlist without
  an end. So a package with one such file among good ones is refused although ffmpeg would play the rest
  (Codex's fifth pass); none is known.
- *The check lists more than ffmpeg reads, on purpose.* Measured with the ffmpeg program: it takes a key for
  a URI only as `URI=` exactly (`strncmp(key, "URI=", key_len)`, the `=` counted in). A rendition's playlist
  was not opened behind a no-break space, as `uri=`, with a space before the `=`, nor as `U=`, `UR=` or
  with an empty key (glm had read the comparison as taking those three). Of two `URI`s in one tag it reads
  the last (the key was asked from the second address). It reads no `URI` of a comment or of a tag it does
  not know, and opens a name only behind a variant's or a segment's tag (a bare `4.m3u8` in a master was not
  opened). A key tag without a `URI` makes it read the key from the playlist's own address, a file of the
  package. `hlsAddresses` lists every address a playlist names: a `URI` of any tag, also as `uri` or with
  spaces around the key, and every line that is no tag. The helper's rule is about what ffmpeg could open, so
  the longer list is the safe side: a local address behind `uri=` or in a comment is refused although this
  ffmpeg would not read it. Its price: such a line is refused also where ffmpeg plays the stream (Codex built
  one: a tag ffmpeg does not know, cut at byte 4095 inside its `https` address). It follows that "named by its
  master" means named in that list. A playlist named only where ffmpeg does not read (behind `uri=`, as the
  first of two `URI`s, on a bare line) is written and never opened, and the stream plays without it. Under a
  path with a `#` every line that is a name and every `URI="..."` gets the whole path, read by ffmpeg or not;
  a name behind `uri=` or `URI =` cannot be written whole, and such a master is refused there (Claude's
  review, 2026-11-19: an earlier form of this note called the bare line and the first of two `URI`s refused;
  run, they are written whole and accepted). The check reads a line as far as ffmpeg does, so what stands
  behind byte 4095 is not checked: that rests on ffmpeg's 4096-byte line buffer, measured with the program
  named below, and a build that read longer lines would open what the helper never saw. Listing the whole
  line as well was tried and taken back: it refused cut lines ffmpeg plays, which the tests pin as accepted.
  The extension's `masterText` writes a name only behind a variant's tag and in a
  rendition's `URI="..."`. One form of host 28 refused such keys and two `URI`s in one tag instead. Codex's
  fourth pass showed the cost: a playlist ffmpeg plays was refused for a comment like
  `# source:uri=https://...`. That form was taken back before any merge.
- *A line cut inside a character.* ffmpeg cuts by bytes: when the 4095th byte is the first of a two-byte
  character, it keeps that byte (it asked for `...%C3`). No text holds it, and `hlsAddresses` has a
  replacement character there. Every check comes out the same with it: a web address stays one, and no
  playlist's name or whole path ends in it. So nothing is refused for it. (The same form of host 28 refused
  every address on such a line, also one ffmpeg reads whole in front of the cut; taken back as well.)
- *A busy mpv.* When mpv did not answer within 6 s, `playMpv` removed the playlists like those of any play
  that failed. The load is in mpv's pipe by then: mpv held for 7 s ran it afterwards, stopped the video it
  was playing and failed on the missing file ("Cannot open file"). The folder now stays when the answer is
  "busy" (it goes by its age), and mpv plays the stream once it runs on, as it does a stream sent by its
  address. The answer to the extension is unchanged. All three busy answers keep it: the open mpv's, the
  one after the wait for another helper's start, and a new mpv's that took the load into its pipe and did
  not answer it (the last one was missed at first; glm and the Claude reviewer both found it). A private
  window's folder still went at once in host 28: after a play that failed no helper may run again
  to remove it, and its addresses are browsing history. There the fault stayed as it was (the load in the
  pipe failed once mpv ran on) until host 29, whose private folders mpv removes itself.

**Host 27 (2026-11-18): streams mpv cannot open alone; RequiredHostVersion stays 19.** The owner's
report: MPV opened on 123moviesfree.net (vidsrc chain) and showed "something HTML". Measured with
`mpv.com --no-config --vo=null` on the live playlist: ffmpeg refuses it ("Not detecting m3u8/hls with
non standard extension and non standard mime type": `/pl/<id>?token=<jwt>`, `text/plain`), mpv then reads
it as its own plain playlist and opens its lines `/pl/<id>/<hash>` as local paths `C:\pl\...`. With
`--demuxer-lavf-format=hls` the variants are refused 403: every file wants the master's `?token=`, which
ffmpeg never adds. FastStream's own player handles both (sniffing; `StreamQuery.mjs`). So the hand-off
now carries what the player knows (`MpvHlsPackage.mjs`, started by `openInMpv` beside its other waits):
- *When:* a detected HLS stream whose address is not named `.m3u8`/`.m3u`, nor found served as HLS (the
  source's `typed`, from its detection's Content-Type), and, unless the playlist read wants the key, not
  typed HLS either. A variant named `.m3u8` the quality setting picked from a disguised master goes when
  it or its first segment wants the master's key. Its files get the address's key where they need it (StreamQuery's rule:
  a 401/403 without it, a 2xx with it; probed on the first media playlist and the first segment). A
  `.m3u8` address costs no request, query or not: mpv opens it itself. Until 2026-11-19 a `.m3u8` with a
  query was probed too (its master, first variant and first segment) and every such hand-off waited for
  it: measured on a CDN answering in 800 ms, 6.6 s from the click to the helper instead of 2.6 s, up to the
  10 s cap on a slow hoster (the owner's "mpv opens 5-10 s late"); no site that needs it is known, so a
  `.m3u8` whose files want its key fails in mpv, as it did before helper 27. Not for a live stream (no `#EXT-X-ENDLIST`): a file of its playlist goes stale. All playlists are read
  (4 at a time, relative addresses against the address after redirects) before any is rewritten: a key
  first needed by a later variant reaches every file. At most 10 s (header rules included) and 12 MB in
  all, one budget the reads at once share, counted as bytes arrive. The 12 MB hold for what is written
  too, and are counted while it is written (2026-11-19, Codex's review): every short name becomes its whole
  address, so 20 000 lines of `a.ts` (0.3 MB) under a 2 000-character address were built as 40 MB of text
  before the size was looked at, and nothing bounded that growth. A hand-off that stops (copy
  protection, VPN, page-only) or whose page or MPV goes meanwhile (`wanted()`, checked every 250 ms)
  stops the reading. Past either, the address goes as before. The page's subtitles are read from the
  start of `openInMpv`, beside these waits, not after them; when they are done, a subtitle file the page
  asked for meanwhile is read too, and the frames that answered are asked again for what they list
  (at most 250 ms; a frame silent the first time is not asked again). A file slower than the first look is read on by
  the page and is in the second; one the background could not fetch itself (it has no cookies of the page's) goes with
  the page's text. What the page no longer lists at the end, the video before's, does not go.
- *What:* the playlist mpv would get (the variant the quality setting picked, or the master with its
  variants and renditions; every other tag with an address left out: I-frame playlists, session keys
  and data, which the helper would refuse), every address absolute and, on the key's server only, keyed. Fetched with the page's Origin/Referer, never truncated (12 MB).
- *Helper:* checks it (`checkHlsPackage`: a port of ffmpeg's attribute parser, `ff_parse_key_value`, so
  an unquoted `URI=file:...`, one after a space or right after a quote is seen as ffmpeg sees it; no
  backslash, no line with leading spaces; media playlists complete, addresses http(s) without
  credentials; a master names only the package's own playlists), writes it into a fresh
  `faststream-mpv-hls-*` temp folder with `target.txt` (the target with its fs-* tags, for mpv-config),
  and loads the entry with `demuxer=lavf` (never mpv's own playlist parser, which opens each line as a
  file) and `demuxer-lavf-o` `protocol_whitelist=[http,https,tcp,tls,crypto]` (`file` too for a master,
  whose playlists lie beside it) plus `format_whitelist=[hls,mpegts,mov,aac,mp3,ac3,eac3,webvtt,srt]`.
  First `demuxer-lavf-format=hls`: per file it applies to every lavf open of that file, and the page's
  subtitles (`sub-files`, SRT) failed "Can not open external file" (measured, mpv 0.42). The format
  whitelist bounds every open the same way and lets them in: measured, the package plays as `hls` at
  score 100 with its subtitle track, an ffconcat file named `.m3u8` is refused "Format not on
  whitelist", and a media package naming a local segment "Protocol 'file' not on whitelist". The HLS
  probe needs `#EXTM3U` first (the helper's check) and a variant or target-duration tag. Folders go
  after two days, whenever a helper ends (each message; a watch when mpv closes), and at once when
  the play failed (not when mpv was only busy: host 28, a private window's too since host 29); a folder that
  cannot be removed is skipped. A private window's (fs-private) goes
  once mpv moved on from it or closed (the relay sees mpv's `path`: `privatePackageWatch`; mpv itself,
  host 29 with mpv-config's `faststream-private.lua`; not
  when the extension lets go, as a new hand-off's may not be open yet), else two minutes on: a play
  waits up to 35 s before mpv opens its package (`LaunchLockMs`, `PipeWaitMs`), so a shorter age
  (15 s, briefly) let another helper remove a package before mpv opened it (Codex). ffmpeg reads the
  playlists at the open; going back to such an episode in mpv's playlist then fails. The playlists are kept out of
  the debug log (their key). Messages to the helper may be 16 MB (1 MB before).
- *Answer:* `local`, the entry's path: MPV autoplay knows mpv's `path` by it (`watchMpvFor`).
- *Older helper:* gets no stream (host 32, above). No helper at all: it goes, and the answer says so.
- *Quality list:* not sent for such a stream (its addresses lack the key).
Measured on the live stream: the variant's package 357 KB, the master's 1.07 MB in 234 ms; mpv played
1920x816 from both. Codex's design review (2026-11-18) shaped the parser port and the whitelist; the
reviews of the change (Codex, glm, Claude) found the rest above (redirects, 401, later keys, the budget,
the deadline, the subtitles, the cleanup).
Still open: a keyed *live* stream (its playlist must be re-keyed at every reload).

**Host 25 (2026-11-18, comments only; RequiredHostVersion stays 19).** The host's comments were
cut to its constraints (1268 comment lines to 837, the reasons kept here and in
`native-host/README.md`); `tools/same-code.mjs` shows no code token changed, so an installed
host 24 behaves the same, and nobody sees the "!". `update-local.cmd` offers the new copy.

**Host 24 (2026-11-17, MPV autoplay without keep-open; RequiredHostVersion stays 19).** MPV
autoplay never went on at an episode's natural end for an mpv at keep-open "no", mpv's default:
the helper starts mpv with `--idle=once`, so mpv let the file go at its end and quit. Its
`end-file` eof reached the watch 5 ms before the helper's "mpv closed", and that close cancelled
the countdown the end had started (`onMpvWatchEvent`). Found by `mpv-episodes.e2e.mjs` on CI,
whose mpv has no config; the owner's config has `keep-open=yes`, so it never showed there.
The helper now lets the extension read `keep-open` and set `file-local-options/keep-open`
(the playing file only). While MPV autoplay is on, the relay watch asks for each new file's
keep-open and sets the file's to "yes" when the user's is "no". Turning autoplay off puts "no"
back, and mpv gives the next file the user's own value. So a stock mpv now stays on the last
frame, paused, for the countdown, as an mpv with keep-open does. Should the helper refuse
both commands (`mpv-refused`), the watch goes on without them. Left as is (the Claude
API review): a watch that ends mid-file (an extension reload) leaves that one file's "yes", and a
new watch reads it as the user's value; the next file has the user's own again. And the user's
"no" now counts only with autoplay off: a film, or a series' last episode, waits on its last
frame instead of closing.

**Host 23 (2026-11-16, dead code; RequiredHostVersion stays 19).** `allowedIpcCommand`, a
wrapper of `ipcCommandRefusal` that only a test called, is gone; nothing else changed, so an
installed host 22 behaves the same.

**Host 22 (2026-11-16, glm's review of the whole host; RequiredHostVersion stays 19).**
- `stopMpv` ended an mpv that never answered on its pipe by its bare process id. One that quit
  by itself during the 15 s wait left its id to Windows, which hands ids out again, and the kill
  would have ended whatever program got it. On Windows it now ends the process only while
  tasklist names it an mpv (`processImageName`, `isMpvExecutableName`), and `playMpv` waits for
  that before it answers (the host exits after its answer). A real tasklist run is in
  `mpvThinHost.test.mjs` (Windows only): a lost backslash in the row's pattern read no name at all.
- `ipc` answers went back as one message of any size, and Firefox takes at most 1 MB from a
  host: one reply past it (a stream's metadata is the page's) is now "reply too large", within
  the relay's limit (`MaxRelayLineBytes`), and the others still arrive.
- Looked at and left: `play` takes the target's `fs-*` tags as given, since `MpvTarget.mpvTargetUrl`
  strips a page's own before adding the extension's; and `script-message` arguments may hold
  `${`, as mpv does not expand them (`mpvAllowlist.test.mjs` records it).

**The thin helper (host 15, 2026-10-13).** The host changed 14 times in 10 days, each one a
reinstall by hand, because policy lived in it. The owner chose to move the policy into the
extension and keep only mechanics in the host, offered as allowlisted primitives: `play`
(mpv's target, title, start and header fields built by `chrome/background/MpvTarget.mjs`,
byte for byte as the host built them from `open`; `tests/unit/MpvTarget.test.mjs` pins
the values), `ipc` (one-shot mpv commands: `decoderStatus` asks
mpv's decoder properties itself, once a second while it opens) and `relay` (a port that
passes mpv's lines on: `chrome/background/MpvRelayWatch.mjs` is the end detection the host's watchMpv had,
and `MpvBackend.watch()` gives background.mjs the same events). Every host-15 answer names
its `capabilities`; until host 32 `MpvBackend` used them to fall back to the legacy
`open`/`status`/`watch` for an older host, with no hard version gate (host 32 ended both). Notices go to notify.lua in whole seconds, 1 to
60 (the host refuses "6.5", and notify.lua reads "0" as "stay until hidden").

**Only http(s) goes to mpv, and a bare `mpv` is looked up (2026-09-28).** mpv opens
local files and UNC paths too, and a UNC path makes Windows sign in to that host with
the user's credentials. The player page is web-accessible, so a page could build a
player around such a "source" and have the user send it to mpv. `MpvBackend.isStreamUrl`
and the host's `isStreamUrl` accept an `http://`/`https://` string only (the prefix is
checked on the raw string: the URL parser reads `https:\host\share` as https). And the
host no longer passes a bare `mpv` on unchecked - "Test mpv connection" said mpv was
there on a machine without it, and WMI's provider searches its own PATH, not the user's -
`findMpvOnPath` returns `mpv.exe`'s absolute path from the user's PATH, or nothing.
Both need `install.ps1` run again on a machine, like any host change.

**A page could run code through "Send to mpv" (fixed 2026-09-30).** The chain: a page
reads the extension's address from a player iframe's `src`, frames
`player/index.html#<url>?faststream-headers={"Referer":"x’;…;’"}` itself, and the user
clicks the mpv button. The Referer reached the host unchecked, and `launchViaWmi` put
mpv's command line into the PowerShell script as a single-quoted string with only the
ASCII `'` escaped; PowerShell also ends such a string at U+2018-U+201B. Proven on the real
PowerShell (`tests/unit/mpvHostSecurity.test.mjs`) and the Firefox half in
`ext-specs/framed-player.e2e.mjs`. The fixes, in layers:
- **No data in PowerShell source.** The command line goes in through the environment
  (`FASTSTREAM_MPV_COMMAND_LINE`, read as `$env:`), so the script text never changes.
  This also removed the ~9 KB limit a long URL hit inside `-EncodedCommand`.
- **Header values are printable ASCII** (`MpvBackend.pickRelayHeaders` and the host's
  `relayHeaderFields`): Referer, Origin and User-Agent only, no CR/LF, no quotes beyond ASCII.
- **A framed player ignores its address.** The extension puts a source in the address
  only of a player in a tab of its own (the stream-URL redirect rule is `main_frame`
  only); `main.mjs` takes the hash only when `window.top === window`. The copy-URL
  buttons' `faststream-headers` links still work when opened in a tab.
- **A player tab a page opened takes no headers from its address** (2026-10-22). The
  player page is web-accessible, so a page can `window.open` it with an address of its own:
  top-level, and the page's made-up Referer went out with the request, the user's cookies
  for that site too (glm's review). The redirect rule's address carries a per-install key
  (`?address=<key>#<url>`, `AddressKey.mjs`, in `storage.local`, which no page reads);
  without it the player plays the URL but takes neither its `faststream-headers` nor its
  `faststream-mode`. A copied link opened in a tab still goes through the rule, so it keeps
  its headers (`framed-player.e2e.mjs`'s control, `AddressKey.test.mjs`).
- **Header rules cover only the extension's own requests** (`initiatorDomains`, the
  moz-extension host): the rule is per tab, and the tab is the page's, so for 5 s the
  page's own requests to that URL got the player's Origin or Cookie.
- **The options page is not web-accessible.** Only the player frames it, and an
  extension page needs no entry for that. The e2e helpers open it from the player page
  (`extension-page.mjs`'s `openExtensionPage`).
- **The host starts only an mpv**: a file named `mpv*` (or `mpv.exe` in a named folder),
  never a UNC or device path, which it does not even `stat`.
- Also in the host: a 1 MB cap on a message's length prefix (an over-size message is read
  past and answered with an error; `MpvBackend` leaves out subtitles that would not fit),
  a page's own `fs-*` fragment tags dropped before the host's are added, no direct-spawn
  fallback when WMI fails on Windows (Firefox kills that mpv as the host exits, so it
  reported success for nothing), "mpv quit right after it started" after ~2 s instead of
  a 30 s wait, and the headers and title as per-file options of the one `loadfile`
  command (no lock file since 2026-10-02), so two sends milliseconds apart cannot swap
  headers.

Four things here are counter-intuitive enough that each shipped broken once:

- **A child of the host does not survive the browser.** Firefox runs a native
  messaging host inside a job object of its own; every descendant joins that
  job, and when the host exits after replying, Firefox terminates the job
  (`TerminateJobObject`) and Windows kills them all. `detached: true`
  and `unref()` do not escape a job, and neither does `cmd /c start`. mpv is
  therefore created by the **WMI** service (`Win32_Process.Create`), which
  parents it to `WmiPrvSE`, outside the job. Do not "simplify" this back to a
  plain spawn. (Corrected 2026-10-04: this said `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
  Firefox's `toolkit/modules/subprocess/subprocess_win.worker.js`, read on
  mozilla-firefox/firefox `main`, starts the host with `CREATE_NO_WINDOW`, sets only
  `JOB_OBJECT_LIMIT_BREAKAWAY_OK` on the job, and calls `TerminateJobObject` in `wait()`
  (the host exited) and `kill()`. So a process created with `CREATE_BREAKAWAY_FROM_JOB`
  would leave the job as well; Node's `spawn` cannot ask for it, and it is not measured.)
- **A WMI-created process cannot take the foreground**, so mpv's own
  `--focus-on=open` is silently refused and the window opens behind the
  browser. The host grants the right and activates the window by attaching to
  the foreground thread's input queue, then re-reads `GetForegroundWindow` to
  confirm rather than trusting the call's return value.
- **Request headers must be read before the first `await`.** In
  `onSourceRecieved`, `requestAnswered` is a second `onHeadersReceived`
  listener and runs the moment the function yields, so a header read placed
  after an `await` always returns `undefined`. This silently breaks the
  ordinary in-page player too, not just mpv.
- **`VideoSource` blacklists `user-agent`**, so the player's "send to mpv"
  button physically cannot forward it and the background restores
  `navigator.userAgent` on arrival. Without it mpv identifies itself to CDNs
  as `libmpv` and gets refused.

**An open extension page keeps the event page running (measured 2026-09-28).** With
idle unloading on at Firefox's 30 s default, the background stayed `running` through
60 idle seconds while a FastStream player was on the page, or the player page was open
in a tab, and went `stopped` once neither was. So idling alone never takes the frame
registry away from under an open player; a stop that does (a hung background Firefox
restarts, about:debugging's Terminate) left Off unable to see the player, which stayed
on the page. `tabHasPlayer` asks the tab when the registry knows none: `HAS_PLAYER`
goes to every frame, and a content script that finds a player iframe in its document
(by URL, so a loading one counts) answers, as does a player page itself (a page frame
that navigated to the player). The e2e harness runs with
`extensions.background.idle.enabled = false`, so a spec never sees an idle unload:
stop the background with `extension.terminateBackground()` from the chrome context
(`toolbar-state`, `toolbar-off-race`, `mpv-suspend`).

**An open player does not always keep it running (measured 2026-10-23).** His report: on
a series site the player's autoplay countdown stopped at "1 s" and went on only when its
banner was clicked. With `extensions.background.idle.timeout` at 5000 (the live config's
harness, which does not set `idle.enabled`: the line above is about the classic one), the
background unloaded and started anew during an episode's quiet last seconds with the player
open on the page (the version banner of a new start in the driver log), on Firefox 158.0.1.
Whether the 30 s default does the same was not measured; in his own session the background
unloaded every ~33 s while no player was open. What the end then met: the player's page frame
(`frame.pageFrame`, found when it loaded) was gone with the old background, so the end's
request for the next episode was answered `'error'`, and the player never asked again. On
local pages framing VOE's real last segments in a hoster frame: stuck 2 of 2 before.
- `TabHolder.playerPageFrames` (player frame id -> its page's frame id, and those of all frames above
  the player) is kept in `PersistedTabFields`; `restorePlayerFrame` puts a player's frame back for its own
  messages (FastStream's player page only; a frame the page removed is dropped from the map).
- What a player asks about the page around it (`AboutPlayersPage`: the next episode, fullscreen, a quality
  of the page's menu, mpv...) waits for `ensureOptions()`: the end's request is what wakes the event page, and
  it came before `restoreTabStates` had read storage.session (answered `'error'` within 20 ms, measured).
  Others do not wait: a click's reload happens at once, a leaving player's buffer is not held up.
- The player (`FastStreamClient.nextVideo`) reads the answer: one request at a time, a
  failed or missing one (`'error'`, `'no_button'`, none in 5 s) asks again 2 s later while the
  video stays at its end, 5 tries in all; `'series_end'` stops. A poll answered `'error'` no
  longer turns autoplay off. Near the end every time update arms the stall watch, not only a
  `waiting`.
After: went on at the end's first request, 3 of 3. `backgroundAutoplayNext.test.mjs` and
`FastStreamClient.test.mjs` ("autoplay of the next video") hold each case; each failed before.

**An open port to the helper keeps the event page running (measured 2026-10-24).** MPV
autoplay's watch (`MpvBackend.watch`) holds one native-messaging port open for as long as mpv
plays, and during a film nothing goes over it: mpv's lines come only on an end, a pause or a
key, and the helper's heartbeat goes to mpv, not to the extension. Whether Firefox idles the
event page out meanwhile (and the port with it, which ends the watch) had been assumed, not
measured. `tools/native-port-idle/probe.ps1` measures it with a test-only host and a probe
add-on in a throwaway profile, reading Firefox's own `backgroundState`. Firefox 158.0.1:
- Control, the host gone after 2 s (no port left): the background stopped 5 s later at a 5 s
  idle timeout (7.1 s and 7.3 s in two runs).
- A silent open port, nothing sent either way: running through 10 minutes at a 5 s timeout and
  12 minutes at Firefox's 30 s default; the port closed only when the session ended.

So the watch keeps the background running however long the episode is, and nothing in the
extension has to send a keep-alive. It is Firefox's behaviour, and could change: run the probe
again on a new Firefox (`-Modes drop,silent -WaitMs 600000` for the long run).

**Tab state has to outlive the event page (2026-09-24).** Firefox unloads the
background after ~30 idle seconds, and every `TabHolder` goes with it. A reload
then woke a fresh background with no record of the user's toolbar choice, so an
allowlisted site auto-started MPV again even after the user had picked the
in-page player or Off. The same loss dropped the one-hand-off-per-page latch,
so the page's next stream request after a wake opened a second mpv window.
`TabTracker.saveTabState` now writes `url`, `isOn`, `isMpv`, `mpvOnPlay`, `regexMatched`,
`mpvMatched` and `mpvAutoOpened` per tab to `chrome.storage.session` whenever
one of them changes (toolbar click, URL change, mpv hand-off and its failure),
and since 2026-10-03 (#158) the failure shown as "!" (`mpvError`) and the shortcut's
waiting play (`mpvPlayPendingUntil`, `mpvPlayedVideo`, `mpvLastPlaySend`),
and `restoreTabStates` puts them back inside `ensureOptions()`, which every
state-changing listener already awaits. A new field that has to survive a wake
goes into `PersistedTabFields`, and every place that sets it saves. Within one
background lifetime the old in-memory logic was already right, so a test that
never suspends the background cannot see this.

What each persisted field keeps from going wrong after a wake (moved here from
`TabTracker.mjs`'s comment, 2026-11-17):

- `mpvAutoOpened`: the page's next stream request opened a second mpv window for a page
  already handed off. `mpvOnPlay`: a woken background forwarded the page's first stream
  after all.
- `mpvError`, `mpvHostOutdated`, `protectedVideo`, `mpvDecoder`: the toolbar lost its "!"
  for a failed hand-off, its outdated-host tooltip, its "DRM", and which decoder mpv uses.
- `mpvPlayPendingUntil`, `mpvPlayedVideo`: a play still waiting for its stream.
  `mpvLastPlaySend`: the last one sent, which keeps a player's second `play()` from opening a
  second window.
- `mpvTurnedOff`: the MPV Allowlist started MPV again on a site the user had turned it off on.
- `playerPageFrames`: a player's end found no page to go on to the next episode in (his
  report, 2026-10-23: the countdown stopped at "1 s"; measured, the event page unloads after
  30 s).
- `playerNotice`: a player that loaded after a wake said nothing of why it opened in place of
  mpv (glm's review; `sendSources` saves its clearing).
- `mpvStandInPage` and the `mpvPage` it names: a woken background took the toolbar's click on
  an On that stands in for MPV as On -> MPV, one click late (glm's review, 2026-11-16).

The rest of a TabHolder (frames, detected sources) describes the current page and is rebuilt
as that page makes requests.
`tests/e2e/classic-specs/` (`toolbar-state`, `mpv-suspend`, `toolbar-cycle-mpv`,
`mpv-shortcut`) click the toolbar, press keys, and suspend the background from Firefox's chrome context,
which needs WebDriver classic, hence its own `wdio.classic.conf.mjs` (run by
`test:ext`).

**Toolbar cycle on an allowlisted site: MPV → Off → On → MPV (2026-09-24,
reordered from MPV → On → Off).** A click on the glowing purple icon now
turns FastStream off outright, matching "a click stops it" everywhere else in
the toolbar, instead of falling back to the in-page player first. This added
a transition that never existed before: On -> MPV by a toolbar click (the old
cycle could only reach MPV via Off). There is no message that retracts an
in-page overlay iframe, so that transition reloads the tab - same as the
plain Off/On toggle already does to undo one - and leans on the ordinary
auto-forward path (`onSourceRecieved`) to hand the reload's freshly detected
stream to mpv; it does not call `openMpvWithSources` itself. The MPV
branches go through `startMpv`/`stopMpv`, which check
`frame.playerOpening || frame.isPlayer` (`hasOrOpeningPlayer`), not just
`isPlayer`: `playerOpening` flips true the moment `OPEN_PLAYER` is sent, well
before the player's own `PLAYER_LOADED` round trip sets `isPlayer`, and
checking `isPlayer` alone leaves a window where a click lands after the
overlay iframe already exists on the page but before the background has
heard about it - for On -> MPV specifically this means both an in-page
overlay and an mpv window are left running the same stream at once, not just
a stale overlay. `toolbar-cycle-mpv.e2e.mjs` drives real mpv through all
three transitions and checks the actual effect at each one (the overlay
iframe's presence in the page, not just the toolbar badge): MPV -> Off raises
no second mpv request, Off -> On swaps in the overlay from already-tracked
sources with no new network request, and On -> MPV tears the overlay down and
gets a fresh request to mpv purely from the reload. Its test page cache-busts
the reload's video URL - the same fix `mpv-suspend.e2e.mjs` needed - since a
repeat request for the identical URL can be satisfied out of Firefox's HTTP
cache with no network traffic, which would leave nothing for `onHeadersReceived`
to redetect.

**One latch for every automatic hand-off (2026-11-13, a review).** The toolbar's
MPV on a page with no player up (`startMpv`) and a start by address (the MPV
allowlist's, `startWithTrackedLater`) send through `openMpvWithSources`, which
had its own copy of the allowlist's hand-off and re-armed the once-per-page latch
(`tab.mpvAutoOpened`) after every failure, a DRM refusal too. Since #606
`autoOpenInMpv` keeps the latch after one (docs/notes/player.md, "A copy-protected
video stays in the page's player"), but on a copy-protected video the toolbar's
MPV was refused with "!", and then the page's next stream (an ad, or a piece of
the film) went to mpv, cleared the "!" and paused the page. `openMpvWithSources`
now sends through `autoOpenInMpv`: one latch, and a refusal does the same to it on
every path. The MPV key's play (`sendPlayedToMpv`) re-arms after a DRM refusal on
purpose: kept, a repeat play within `MpvPlayRepeatMs` only paused the page, whose
own player is the one that plays it. `backgroundMpv.test.mjs`.

**A player whose page reloaded while it started (2026-09-30).** The other end of
that window: the reload (`tab.reset()` + `chrome.tabs.reload`) can come while the
player iframe is still starting. Its `beforeunload` (which sends `FRAME_REMOVED`)
is only added after it sent `PLAYER_LOADED`, and on the slow Windows runner the
dying out-of-process iframe sent `PLAYER_LOADED` after the new page's
`FRAME_ADDED`. The background then took it for a player of the new page: frame 0
`hasPlayer()`, so `onHeadersReceived` dropped every stream the page requested and
`openPlayer` refused, until the next navigation (mpv-shortcut failed so in 4 of 5
CI attempts from #67 on, none in ~40 before). Now content.js names its page
(`DocumentKey`, sent in `FRAME_ADDED` and set as the player URL's `opener`), and
`PLAYER_LOADED` from a player whose opener is no longer the page in its frame or
the frame above (`TabHolder.isPlayerOfGoneDocument`) is answered null and
forgotten. A frame whose page never named itself to this background (it restarted
since) proves nothing and the player counts. mpv-shortcut's `/late` page pins the
state the race left.

**A player a page frames itself (2026-10-03, #225).** `player/index.html` is
web-accessible, so a page, or an ad's iframe in it, can frame it with any
`parent_frame_id`. The player's own load is a moz-extension request that webRequest never
sees, so the background took that id on trust: the named frame (the top one) counted as
holding a player, with the effect above. Now `PLAYER_LOADED` adopts the named parent only
when the opener is that frame's page or the player frame's own
(`TabHolder.playerParentProof`); when the background does not know the frame's name (it
restarted since), it asks the frame's content script (`IS_PLAYER_OPENER`). Otherwise the
player is answered null and forgotten. mpv-shortcut's `/framed` page pins it.

**A page Back brings back with its in-page player (measured 2026-10-04, #286).** Firefox
157 caches a page whose in-page player is up, an MP4 (MediaSource) player and a direct one
alike, and Back gives it back with the player in it (`pagehide` and `pageshow` persisted,
the iframe there both times). Its `FRAME_ADDED` makes the background reset the page's
frames, the player's with them. Right after the `pageshow` the player goes: the tab's URL
changed, and the background's `REMOVE_PLAYERS` reaches the page (the only other caller of
`removePlayers` is a click on a link, and there was none). So no player outlives the
background's memory of it, and nothing was changed for #286; content-cleanup.e2e.mjs
("takes down the player a page brings back ...") pins it.

**Gone pages, and a page Back brings back (2026-09-30).** `TabHolder.goneDocuments`
keeps the 16 latest pages that left a tab, by name, with what each had detected. A page
leaves when its `FRAME_REMOVED` is taken, when another page names itself in its frame
(`FRAME_ADDED`), and in the reset before a reload (`resetForReload`: startMpv, stopMpv,
the toolbar's Off); not in the reset on a new hostname (`tabs.onUpdated`), which can come
after the new page named itself, or while a player the tab was sent to (a moz-extension
URL) still names the page it replaced. A player naming a gone page is refused even when
the reload left no named frame to tell by (a player in an iframe of an iframe). Firefox's
back-forward cache gives a page back with its content script alive and fetches nothing:
content.js names the page again on a persisted `pageshow`, and its streams come back by
its name (random per page, so its URL may have moved on), for the toolbar, a shortcut or a
play in MPV mode; nothing opens by itself. The reset on a new hostname can come after that
page (or any new page) named itself: it keeps a frame 0 already named at a URL of the new
hostname, with the frames under it (`resetForNewSite`), where a plain reset wiped them. On
the MPV allowlist, a play sends the page's stream only on a page Back gave back
(`frame.restoredFromCache`), while none went on it (`onUserPlay`): such a page detects
nothing for the allowlist to send by itself. Its file goes at once; a blob: player's stream
after 3 s, if none was detected meanwhile. Anywhere else a play sends nothing: a site that
plays its next episode in the same page (a URL change without a load) still has the last
one's streams when the play is reported, and the next one's detection sends it (GLM's
review of #87 caught the play sending the last one again). mpv-shortcut covers both, and
the Back cases need a script's play before leaving: a WebDriver click leaves an unload
listener on the page, which keeps it out of the cache. An open timer fires only for a
frame the tab still tracks (`isTracked`): the
reset on a new site drops frames with their streams on them, and OPEN_PLAYER goes by frame
id. `FRAME_REMOVED` names its page, and a late one from the page before (a
known name that is not the frame's) is ignored. A page that takes the player's iframe out
itself runs no `beforeunload` in it, so the player also reports on `pagehide` (Firefox
fires it on removal; content-cleanup's case fails without it), and `removePlayers`
reports every player iframe that is out of the page when it is done, whoever took it out,
overlays too, once each.

**MPV shortcut: Alt+F since 2026-10-04 (Ctrl+Shift+U before), the `toggle_mpv`
command (2026-09-26).** The owner switched to Alt+F (tested: nothing in their Firefox
uses it) and made it the default, so new installs get it the way Ctrl+Shift+F was the
player's until 2026-10-15; a user who rebound the key in about:addons keeps theirs. The paragraphs below
were written for Ctrl+Shift+U; what they say about the key holds for any binding. MPV
on or off for the tab on the website it shows, allowlisted or not, while MPV mode is on
(off = FastStream off, as the toolbar's MPV -> Off). On a blank or new tab it
arms MPV for the next website opened there ("MPV stays on its own website", below);
the toolbar opens the player page on a blank tab instead. **Only a video the
user starts goes to mpv** (`tab.mpvOnPlay`, persisted): on an arbitrary site the
first stream a page loads is as likely a preview or background clip, and Nawid
found the automatic hand-off wrong there (2026-09-26). content.js reports a
`play` (capture listener) that carries transient user activation
(`navigator.userActivation.isActive`) as `MPV_USER_PLAY`; `onUserPlay` sends the
detected source matching the video's `currentSrc` (a preloaded file is never
detected again), else the newest source of that frame (MSE: `blob:` src), else
the next stream detected within 15 s. The same URL again within 10 s only
re-pauses the page (players call play() twice, or resume after the pause). On
activation `MPV_REPORT_PLAYING` lets a frame hand over a video the user started
and is still watching. The allowlist and the toolbar keep the automatic
first-stream hand-off (`startMpv(tab)` without `onPlay`). Not seen: a video in a
shadow root (media events do not leave it) and a cross-origin player started
by a button in its parent page (activation does not reach a cross-origin
child). The spec was checked against both mistakes it guards (the old
automatic hand-off; no activation check): each fails 4 of its 5 tests. It shares
`startMpv`/`stopMpv` with the toolbar, so the two cannot drift: a tab is
always exactly one of Off / On / MPV, and the last key pressed decides.
**MPV stays on its own website (2027-01-02, #1122).** `MpvSite.mjs` (`keepMpvOnItsSite`), asked at every
change of a tab's address, has one rule for each way into MPV:
- *The allowlist's* (`regexMatched`) counts on the pages the list names, and nowhere else.
- *The user's* (key, toolbar, menu, "Open link in MPV") counts in that tab on the website they turned it on
  for (`tab.mpvSite`, persisted): through reloads, other pages and other hosts of it (`siteOfHost`, the
  public suffix list). Armed in a blank tab, it is for the first website opened there. On another website
  it is over, also for the way back (the owner's rule).

Where it ends, the lists decide the page as in a fresh tab. Before, MPV went along in three ways, all
reproduced in Firefox 162 with a listed site that links to one off the list: a tab opened from the listed
one took its MPV over and, marked as the user's, kept it on every later site; in the same tab, a site the
Auto-enable list names was no reason to end it (only a page on neither list was); and MPV turned off and
on again on the listed site counted as the user's for the whole tab. Inside one website, a user's MPV that
comes from a part the list names to one it does not goes on the key's way (`mpvOnPlay`): no page off the
list has its first stream sent by itself. MPV autoplay's next episode on a website the tab is not in MPV on
(the site's own button or a redirect: a link to another site is not followed) ends its wait at once, and mpv
says why (`endEpisodeOutsideMpv`). `mpvSite.test.mjs` has each case and random walks through tabs,
lists, clicks and restarts; `mode-per-site.e2e.mjs` the real tabs.

**A tab opened from a tab in MPV (2026-10-04, #337; narrowed 2027-01-02, #1122).** An episode
middle-clicked used to get a tab with no MPV, and its video played in the browser. `tabs.onCreated` with
`openerTabId` (`inheritMpv`) gives the new tab the opener's MPV when it is the user's, for the same
website, as `mpvOnPlay`: an ad pop-up's autoplay must never go to mpv. From the allowlist's MPV nothing
goes along: the list decides the new tab by its address. So a player that a site opens in a tab on another
host needs that host on the list, or the key pressed there. Measured in Firefox 157: a `window.open()` tab names its opener,
but a pop-up *window* (`popup,width=...`) has `openerTabId` null. Reaching that would need
the `webNavigation` permission (`onCreatedNavigationTarget`), which Firefox would ask the
user to accept on update, so it is left out.
**YouTube in mpv (2026-11-18, Nawid asked for it again).** #338 (2026-10-04) sent a play on
a YouTube watch page to mpv and was removed the same day ("more problems than it solved"; no
record of which). Now, picked by him: (1) a tab in MPV (key, toolbar, menu, or a `youtube.com`
line in the list, which can carry `@native`) sends the video a play starts on a YouTube video
page; MPV switched on over a YouTube video page sends that page's video at once, autoplayed or
paused (`MPV_REPORT_PLAYING` with `any`, top frame only); (2) "Open link in MPV" on a YouTube
link sends it to mpv with no tab. `YouTubeVideo.mjs` turns watch, shorts, live, youtu.be and
music links into `https://www.youtube.com/watch?v=<id>` (plus t=/start=): mpv's ytdl_hook opens
it with yt-dlp, and the same address is the resume key and the list lookup. FastStream itself
still finds no YouTube stream and never plays YouTube in its own player.
A YouTube video goes without the page's subtitles, which every other hand-off waits for (2027-01-02): the
page gave none in any of 8 hand-offs, captions switched on or not, and yt-dlp brings mpv the video's own
(49 tracks of one that has them). The wait, in Firefox 162 on pages still loading, was 110 to 613 ms and once
2.8 s from `openInMpv` to the helper's message; without it 6 to 21 ms. The rest is mpv's: yt-dlp takes about
3.5 s for a video (its unpacked edition, `yt-dlp_win.zip`, about 0.4 s less). mpv 0.42 asks yt-dlp first
for YouTube by itself: `try_ytdl_first` gains nothing.
**Off means off, and the stability sweep (2026-10-04 night, after mpv's vulkan decoding
lost the GPU device - the mpv repo's AGENTS.md "NO VULKAN VIDEO DECODING").**
- *The user's Off stays.* `tab.mpvTurnedOff` (TabTracker, persisted) is set by every Off
  the user gives (stopMpv, the toolbar turning FastStream off, the player key from MPV to the
  in-page player) and cleared by startMpv or a hostname change. It blocks the allowlist's
  automatic start (the auto-enable list then gives the in-page player): before, a page of
  the site not on the allowlist wiped the Off, and the next episode went to mpv by itself.
  Every Off also drops a play waiting for its stream and the check queue (`userTurnedOff`).
- *Late answers.* `tab.mpvPage` is raised on every new page; a hand-off answered for an
  older page, or for a closed tab, applies nothing (no "!", decoder question, pause or
  latch reset), and an answer after the Off no longer pauses the page (`pauseAfterHandOff`).
- *No thumbnails or pieces as the video.* A stream known to be a seek-bar thumbnails
  playlist or a segment (`showsNoVideo`) is never the played video: not for a waiting play,
  not from `newestOfLongest`, not as the allowlist's first stream when already known.
- *A play after a background restart* in a tab with no known streams asks the page what it
  loaded (`recoverSources`); recovered streams carry the browser's User-Agent.
- *MPV mode off in the options* takes every tab out of MPV (`leaveMpvWhenOff`): the
  in-page player where the auto-enable list covers the address, Off elsewhere.
- *MPV_TEST / MPV_OPEN* wait for the options (a waking background answered with defaults).
- *Host v3:* the open reply carries `focus`/`foreground`/`reused`, logged under `Logging`;
  an mpv seen and gone before its window (`FOCUS=quit`) is a failure; a resolved `mpv*.com`
  starts the `.exe` beside it.
- *Page side:* FRAME_REMOVED stays at `beforeunload` (the next page's own load can be its
  stream), but a page still there 2 s later (a download link, a cancelled "Leave page?")
  names itself again and reports its leave on `pagehide`; pauses and the hold reach closed
  shadow roots and skip live MediaStream media (calls). Tried and reverted the same night:
  keeping the hold and the overlay guards through `removePlayers` (for a site's embed whose
  player stays up across a URL change) - the page is given back on a URL change, which
  content-overlays.e2e.mjs "hides the embedding page's bar..." pins.
**The player key has no default since 2026-10-15: Firefox 159 took Ctrl+Shift+F.**
Firefox 159 moves its Add-ons and Themes shortcut from Ctrl+Shift+A to Ctrl+Shift+F on
Windows and Linux (Cmd+Shift+E on macOS), and Ctrl+Shift+A becomes its new Search tabs:
`key_openAddons` in `browser/base/content/browser-sets.inc.xhtml`, `addons-shortcut-2`
in `browserSets.ftl`, read on Firefox's beta branch at 159.0b3. Firefox's `mainKeyset`
comes before the keyset `ExtensionShortcuts` appends for an extension, so Firefox's key
runs and the extension's never fires: the scheduled Firefox Beta e2e run failed
mpv-shortcut and shortcut-page-cancels on 159.0b2 (issue #489). The owner's decision:
`toggle_player` ships with no `suggested_key`, and a user who wants a key sets one on
about:addons (which refuses a key Firefox uses). Firefox applies that to installs that
kept the default; a key the user set stays. Ctrl+Shift letters still free on 159: L and U
(Y is Downloads on Linux). Firefox 163 takes Ctrl+Shift+L on Windows and macOS
(`key_lockWindows`, "window-lock-shortcut": disabled, so a bound extension key still fires,
but `isSystem` counts it and about:addons refuses it; 163.0b2, 2026-12-10, #947); Firefox's
main keyset has no Alt+Shift key at all. The e2e specs give the command Alt+Shift+L with
`commands.update`, as about:addons does, after mpv-shortcut's first test has checked
that key free with `ShortcutUtils.isSystem`; shortcut-page-cancels's last test resets it
and checks that a cancelled Ctrl+Shift+F runs nothing (with the old manifest, the reset
brings Ctrl+Shift+F back and the fallback switches the player on).
What the paragraphs here say of Ctrl+Shift+F holds for whatever key the user gives it.

**Ctrl+Shift+F is its own command, `toggle_player` (2026-09-28)**, not the
toolbar button (`_execute_action`) any more. `_execute_action` fires the
button's own `action.onClicked`, as a click does, so the background cannot
tell the key from the button, and a click on MPV goes to
Off: Ctrl+Shift+F after Ctrl+Shift+U turned FastStream off, and getting the
player took a second press (Nawid, 2026-09-28). Now `onClicked(tab,
{playerKey: true})` goes MPV -> On straight away (from the allowlist's MPV
too) and is the plain Off/On toggle otherwise, on the allowlist as well; the
button keeps its cycle. That MPV -> On clears `regexMatched` (glm's review, 2026-11-16): left
set, the next page of the tab that no list names counted as the allowlist's to leave, and
turned FastStream off - the user's On undone on the next click of a link
(`backgroundMpv.test.mjs`, "keeps the player key's On"). The player page drops an MPV arm (Ctrl+Shift+F on a
new tab opens it). The delayed `openPlayer` in `onSourceRecieved` checks
`!isMpv` as well, since MPV is "on" too: a switch to MPV inside
`replaceDelay` otherwise got a player opened under it. `manifestCommands.test.mjs`
checks each command is run on both paths (Firefox's and the cancelled-key
fallback); `mpv-shortcut.e2e.mjs` drives F and U through every switch. The key was picked by measurement on Firefox 156:
the Ctrl+Shift letters Firefox binds itself (browser.xhtml plus the DevTools
keys - M is Responsive Design Mode) leave only F, L, U and Y free (V is
paste-as-plain-text in text fields), L and Y are Bitwarden's defaults, and
`RegisterHotKey` showed no other Windows program holding U. `mpv-shortcut.e2e.mjs`
pins it with Firefox's own `ShortcutUtils.isSystem` check (the one
about:addons runs) and presses it through a `TextInputProcessor` in chrome:
`browser.keys()` synthesizes inside the content process and never reaches
window-level shortcuts. The helper waits for the key element's `command`
event, because Firefox gives the command the tab active when the key's round
trip through the page ends, and a test that switches tabs straight after
pressing sends it to the wrong tab.

**A play after a pop-up (2026-10-04).** "Only a video the user starts" was
`navigator.userActivation.isActive` at the `play`, and a site whose play button opens a
pop-up first broke it: `window.open()` consumes the activation (Firefox's web-platform
tests check that `isActive` turns false), so the video the same click started played as
if nobody had started it, nothing went to mpv, and it played on in the page. content.js
now also counts a trusted press in the same frame within Firefox's activation time
(`dom.user_activation.transient.timeout`, 5 s): `pointerdown`, or a `keydown` that could
be no extension's shortcut (`couldBeExtensionShortcut`, the rule the cancelled-shortcut
listener uses: Ctrl, Alt or Command, an F-key or a media key), not Escape and not a lone
modifier (`playFollowsUserPress`). The MPV shortcut itself must not count, whatever it is
bound to in about:addons: Ctrl+Shift+U by default, Alt+F on the owner's PC. An autoplay with no press behind it, a page-made event,
or a press over 5 s old still sends nothing. Not covered: a press in a child frame and the
play in its parent once the pop-up consumed the activation (Firefox propagates activation up
the tree; this records presses per frame). Tests: `tests/unit/contentUserPlay.test.mjs` (3 of
9 fail without the fix, the rest guard the autoplay cases) and mpv-shortcut's `/popup` page,
whose mpv half runs where the host is installed (CI's Windows e2e jobs).

**A play in a frame the click created (2026-11-19).** The owner's report: on 123moviesfree (vidsrc
chain) MPV by the shortcut never opened, though FastStream's player played the stream. The play
button is in stellarconductornexus.com's `/embed/movie/` frame; its click creates `/embed/player/movie/`
below it, where the video plays. That new frame saw no press and has no activation (Firefox does not
give a click's activation to a frame made after it), so the play was no user's and nothing went
(measured in his test window: `counted: false`, no press, `isActive` false; the same in every release
since 2026-10-29). Now a child frame's play without a press of its own goes as `MPV_USER_PLAY` with
`pressedHere: false`, when it played and when the frame's page began (`performance.timeOrigin`-based, the
clock every frame shares); the background (`pressedAbove`), only for a tab in the shortcut's MPV, asks the
frames above it, and the page itself when the chain of known parents stops short of it (parents are
learnt from requests, so a woken background lacks those of frames already there) (`LAST_PRESS`: when
their last trusted press was, shortcut keys not counted), and takes the play when one saw a press at
most 5 s before it and before the frame's page began (100 ms slack): an ad frame that was already there
when the user clicked does not count (Claude's review; Codex's for the shared clock and the woken background). Only content scripts send these, so a page
cannot make one up; a top page's play without a press still sends nothing. Measured on the live page:
the play button's click to the helper's message in 1.15 s. Tests: contentUserPlay.test.mjs ("a play
in a frame that saw no press", LAST_PRESS) and backgroundMpv.test.mjs ("a play in a frame that saw no press").

**The shortcut's own activation (2026-10-20).** Firefox activates the page for a key with a
modifier too: after Alt+F, `navigator.userActivation.isActive` is true for 5 s (traced on
Firefox 158, Linux and Windows, CI run 39473761807). `playFollowsUserPress` took any
activation for the user's, so a video the page started by itself within those 5 s - a muted
preview whose play came just after the MPV key - went to mpv as the user's (mpv-shortcut on
CI's Windows runner, runs 38454197759 and 39192185180; only the next test's check saw it).
An activation counts now only when this frame saw no shortcut-like key in the last 5 s
(`lastShortcutKeyAt`); a real press counts as before, and a media key marks nothing (it is a
play control: a site's play on MediaPlayPause stays the user's; "a media key that starts the
video" fails without that). Two cases stay open, both narrower than the bug: a same-origin
frame below the one the key went to (Firefox activates it too, and it saw no key, so its
preview still counts), and a click in ANOTHER frame within 5 s of the key, which activates
this one (its play no longer counts). Both come from the mark being per frame; the precise
form is per tab: the background, which gets the MPV command, tells the tab's frames when it
came, and only that command's activation stops counting (glm-5.3-flash's review of #505).
Tests: contentUserPlay.test.mjs ("the activation a shortcut's key gave the page" fails
without the fix), and mpv-shortcut's first case starts the preview again right after the
key, before anything else uses up the 5 s.

**A page that cancels a shortcut (2026-09-27).** Firefox lets page content
cancel an extension's shortcut: a keydown the page calls `preventDefault()` on
never reaches the command (the extension's `<key>` has no `reserved`
attribute). VOE's "no view-source" guard cancels every `ctrlKey && keyCode ==
85`, Shift or not, and swallowed Ctrl+Shift+U; Nawid wants Ctrl+Shift+F and
Ctrl+Shift+U to work on (nearly) every site. content.js's window capture
listener - registered at document_start, before any page script - checks each
trusted, non-repeat press with Ctrl/Alt/Command (or an F-key or media key)
after dispatch, and reports it as `SHORTCUT_CANCELLED` only if the page
cancelled it; the background matches it against `commands.getAll()` (fresh,
so a key rebound on about:addons counts) with `KeyShortcut.matches` and runs
the command's handler, as `commands.onCommand` does. A press the page leaves alone is Firefox's to
run, so the two paths never both fire. `isTrusted` matters: content-script
listeners do receive page-dispatched events (measured). A site that uses the
same combination for itself now gets both its own action and FastStream's.
Not covered: a page script in an `about:blank` frame (content.js does not run
there). `shortcut-page-cancels.e2e.mjs` fails 4 of 6 without the fix, and
catches both mistakes it guards: reporting uncancelled presses (runs twice)
and dropping `isTrusted` (a page fakes the key).

Single-instance reuse goes over mpv's JSON IPC on a named pipe. Only
instances this host starts are given `--input-ipc-server`, which is what
stops it ever loading into — or closing — an mpv the user opened themselves.
A stale pipe simply fails to connect and a fresh instance starts. The pipe's
name carries `config.json`'s `ipcToken` (random, written by `install.ps1`):
pipe names are machine-wide, so another account must not be able to guess it
(`ipcPipeFor`, and since host 34 `openPipeFor`; a Unix socket in `$XDG_RUNTIME_DIR` off Windows). A running mpv
that answers `loadfile` with an error is not replaced by a second one.

**`@native` (2026-11-18, Nawid's ask):** no upscaler for a site or video; mpv's gpu-toggles.lua (mpv-config) treats `fs-content=native` like a local file for Auto (no shaders; Anime/Movie still by hand). A helper older than 26 drops the tag, which mpv also plays without shaders.
**Anime/movie content-type hint (2026-09-12).** Streams sent to mpv always
carry `contentType: 'anime'|'movie'|'native'` — never omitted — resolved by
`background.mjs`'s `resolveMpvContentType(explicit, url)`: the player's
manual override if set (`SaveManager.mjs`'s `mpvContentType`, right-click
the mpv button to cycle Auto → Anime → Movie → Native; resets to Auto on every new
source via `FastStreamClient.resetPlayer`), else the MPV Allowlist's
trailing `@anime`/`@movie`/`@native` tag (`UrlMatchList.mjs`'s `getContentType`), else
**`'movie'`**. Movie is the deliberate default — this user's allowlist is
mostly movie sites, so only the anime ones need tagging; `@movie` is still
accepted but never required. Only the manual override is available on the
button-click path — the two webRequest/DNR auto-forward paths
(`onSourceRecieved`, `openMpvWithSources`) never load the player, so they
only ever see the allowlist tag (or the movie default).
`MpvTarget.mjs`'s `withContentTypeFragment` (the host's until host 15) appends it to the
stream URL as `#fs-content=anime`/`movie`/`native` in the `play` message's target —
a URL fragment, so it never reaches the CDN and cannot break a signed URL.
An mpv-side script reads that marker back off the `path` property as its
*sole* signal (`fs-content=anime` present → anime, else movie) — an earlier
version also fell back to an `anime`-named folder in the path, but that
never matched anything for a streamed URL and was deleted the same day the
`resolveMpvContentType` default-to-movie behavior above was added, per this
user's request, rather than kept as dead/misleading code. Covered by
`tests/unit/{UrlMatchList,MpvBackend,MpvNativeHost}.test.mjs`.

**Resume key (`pageUrl` → `fs-id=`).** All three `Mpv.openStream` call sites
pass the tab's page URL as a 5th argument; `MpvBackend` relays it (http(s)
only) and the host's `mpvTargetUrl` appends `fs-id=<first 16 hex of
sha256(pageUrl)>` after the `fs-content=` tag. The mpv config's
`stream-resume.lua` saves the playback position under that key. The stream
URL cannot be the key: CDN tokens change it on every visit. Hashed so the
key is short and the same on every visit; the page address itself is in mpv's
`path` too, percent-encoded as `fs-page=` (source-info.lua's "Site page"),
and so wherever mpv or a script records the path. A host without this
change simply sends no `fs-id`, and mpv then does not resume.

**The page's qualities (`qualities` → `fs-quality=`, host 12, 2026-10-12).** A page whose
player offers the video in several files (docs/notes/player.md, "The qualities a page's own
player offers") sends mpv the one the quality setting asks for, and the list: `openInMpv`
asks the page (`pageQualityChoice`), the player's mpv button sends its source's own list
and is never overridden (the user may have picked another quality there).
`MpvBackend.relayQualities` puts it in the message; the host checks it again
(`qualityFragmentFor`: http(s) files of at most 2048 characters, as the URL parser writes
them without a fragment of their own, labels of at most 40 whole characters, 2 to 12) and
appends it last, as `fs-quality=<percent-encoded JSON of [{label, height, url}]>`. mpv's
`faststream-quality.lua` (the mpv repository) reads it from `path`, finds the playing entry
by `path` up to its first `#`, and switches with `loadfile` of another entry plus the same
fragment. A host 11 ignores the field. Host 13 (2026-10-13) added the length cap, the
fragment removal and the whole-character cut; a host 12 sends the list without them.
Host 14 (2026-10-13, #470) starts a new mpv without the list when it would take the command
line past Windows' 32767 characters (twelve long URLs, percent-encoded once more, do): only
mpv's quality menu goes without it, where the start failed before. A window already open gets
the list over the pipe, which has no such cap. Host 14 also cuts the title between whole
characters (whole as read: a flag is one), as the extension now cuts the title and the
subtitle labels it sends.

**Qualities only the page player's menu knows, at the hand-off.** A hoster whose files exist only
once its own menu picks one (docs/notes/player.md, "Qualities only the page player's menu knows")
sent mpv the page's default, often the lowest, whatever the quality setting said. `openInMpv` now
asks the page's menu at once, beside its other waits (`menuChoiceFor`, PageMenuQuality.mjs: the
choice a FastStream start already made for the file, else made now), and uses it only when the
page lists no files (`pageQualityChoice` found none): the page switches to the setting's quality
and mpv gets the file it loads then. Not for the player's mpv button (it names `qualities`: what
the player plays stays). The caps: the menu's answer within 2 s of the hand-off's start (a page
without a menu adds at most that to it, less what the other waits take anyway), the switch within
4 s of that answer; past either, the page's own file goes. mpv gets the menu's entries ("A pick in
mpv the page has to make" below). The page plays the switched file after its switch, and in the
shortcut's MPV that play comes within the user's press and is reported: `sendPlayedToMpv` waits
for a switch still running in the tab (`pageMenuSwitching`), and the send's record
(`mpvLastPlaySend.also`) knows the switched file, so it counts as the same send. The allowlist's
MPV sends nothing twice by its latch (`mpvAutoOpened`), and the window's watch follows the URL
sent. Tested in `backgroundPageMenuQuality.test.mjs` with the background's real listeners and a
stand-in page (each part red without its change); not tried live.

**A pick in mpv the page has to make (2026-12-25, `MpvMenuQuality.mjs`).** The entries of such a menu
have no files until the page's player switches, so mpv had no Quality menu there at all. They go in
`fs-quality=` too: `{label, height, pick}`, a key in place of the url, for each the page has not played
yet. mpv-config's `faststream-quality.lua` sends the key of the one picked as `script-message
faststream-quality-pick <key>`, which the relay passes on (`quality`); the background has the page's
player switch (`switchPageMenu`, as before a start) and answers `faststream-quality-file <key> <url>`,
and the script loads the file as any other of the list: from where the video is by then, with the same
headers, tags and subtitles. mpv plays on meanwhile (a few seconds, the page's 5 s for its new file at most
and its menus' waits). No new helper: its allowlist lets `faststream-*` script messages through, and the
script takes only http(s), only for the entry it asked for.
- *The rules* are the player's: the file only from the played file's origin (it gets that one's headers),
  only while the same page is in the frame, an empty answer otherwise, with a banner in mpv's window. A url over
  2048 characters (the helper's limit for a message) counts as none. A page switches to one at a time: a second
  pick waits, or its file would be taken for the first one's. A player that went on to another video in the
  same page is left alone (`playing`: files of the one mpv has; the page knows which files its player loaded for one
  video, so a pick in FastStream's own menu in between is no other video). The new file is the stream sent
  (`isSentStream`), so its end goes on to the next episode, and the page's play of it is no new video.
- *Asked again* for the same entry (its address did not open: signed ones run out), the page switches again, and
  mpv gets the new address; the earlier ones still count as the stream sent (`before`). A page that stands on that
  quality already answers with the file it plays. One that cannot switch: an empty answer, never the old address, whose
  failed load would end the video mpv plays.
- *The page* stays paused meanwhile (`hold` of `PAGE_QUALITY_SELECT`, from right before the click, once the page's player is
  known to play that video; `HOLD_PAGE_MEDIA` lets go 3 s after its switch): its player starts the new file by itself.
  Only with "Pause the page's video".
- *Every way to mpv:* the allowlist's, the shortcut's, autoplay's next episode, a queued stream and the
  player's button (its source's entries, only from the page frame it sits in). Each needs the watch: with
  a window per stream, or an mpv setup without this script, the entries with files stay, the others are left out.
- *Not done:* having the page switch through its whole menu before the hand-off, to know every address:
  each switch loads a file and takes seconds, and the links may be made for one use.
- *Tests:* `backgroundMpvMenuQuality.test.mjs` (the list, the switch, the hold, foreign and missing answers, a page
  that went, the player's button; every command against the helper's allowlist), `MpvRelayWatch.test.mjs`. The script:
  mpv-config's tests. The two sides together were not run with a real mpv; on the real page the messages were
  recorded with the helper cut off, and a first pick brought its file, also with the tab hidden (7 s).
- *Known limit:* a second pick while Firefox is hidden mostly brings none (docs/notes/player.md, "In a hidden page").
- *Known limit:* an episode that loads while Firefox is hidden goes to mpv without such a list: reading the menu takes
  longer there than the hand-off waits (docs/notes/player.md, "In a hidden page").

**Open: an advert's video before the film (seen once, 2026-12-25).** The allowlist's MPV sends the first stream a page
detects, and that was one in an advert's frame of another site; it did not come again in two loads. Not built: such a
video waiting a moment for one in a bigger frame. Go by the frame's size: `checkVisibility` said "not shown" for the
film itself, under the page's advert layer.

Host 14 also tells an end that mpv does not mark (his report, 2026-10-13: MPV autoplay did not
start after skipping to the end; he had to go back and play the last seconds). A skip past
the end of an HLS stream with discontinuities stopped the pinned mpv at the end, paused by
keep-open, with `eof-reached` never set (measured: 54 s of 54, paused). The watch now also
observes `pause`, and asks for `time-remaining` when mpv pauses or a seek lands
(`playback-restart`): half a second or less left is the end. The pause value mpv sends when
the watch begins is its state then, not a pause, as with `eof-reached`. Measured with the
real watch on the pinned mpv: on that stream the host 13 watch told no end, host 14's told it
as the skip landed; skips through a file told one end, at the end.

**An end where the stream broke off is no end (2026-11-21).** His report: MPV autoplay sometimes
went on to the next episode before the episode had ended. Measured with the pinned mpv on a local
180 s HLS stream whose server reset every request after 6 segments: mpv skipped each segment it
could not load and set `eof-reached` at 60 s, `time-remaining` 120, and the relay watch told an
end, so autoplay counted down. The watch now asks `time-remaining` and `duration` when mpv sets
`eof-reached`: an end with more than 30 s and more than 5 % of the length left (`brokeOff`) is
no end; once the user goes back and plays on, the real end is one. An answer that is no number
(no length, a helper that refuses) counts as an end, as before; so does an end-file "eof", after
which there is nothing left to ask. Checked with the real `relayWatch` over a stand-in helper port
against the real mpv: main's told an end at 60 s of the broken stream, the new one none, and one
at 180 s of the stream that did not break off. The helper's `watchMpv` kept the old rule until host 32
removed it.

**The next page's stream: the longest, not the first (2026-10-14).** His report (2026-10-13):
MPV autoplay from an anime site's season 1 to season 2 showed episode 1's title in mpv on a black
picture. Checked then: every episode there has the same four hosters, VOE first; VOE's file is
one HLS master that plays in mpv with no Referer (so neither the page-quality swap nor the
headers), and the season's first episode is the URL the site itself uses. What remained: the
allowlist's MPV sent the first stream a page detected, and on the next page this extension
starts the page's player itself (`startPagePlayers`), whose hoster may load an ad's stream
first; every later one, the episode's, was dropped (`mpvAutoOpened`). While
`mpvNextEpisodeUntil` holds, `pickNextEpisodeForMpv` waits for the lengths of the streams
detected since the episode was asked for (`Lengths.settle`), then sends `newestOfLongest`, as
the toolbar's MPV does; one under StreamPick's `SHORT_S` waits for a longer one until 5 s
before the minute is up. A failed open was never silent: mpv-config's `source-info.lua` shows
one for a FastStream stream (`end-file` error). `backgroundMpv.test.mjs`: an ad, then the
episode; a stream of a few minutes alone.

**The next page's sound alone (2026-10-23).** His report: MPV autoplay on a series site
(VOE) played the next episode in mpv as sound only, every time; the first episode, sent as the
page's first stream, played with its picture. Measured on the site: VOE's master lists one
720p variant (`index-v1-a1.m3u8`) and the sound in German and French as renditions with
playlists of their own (`EXT-X-MEDIA:TYPE=AUDIO,...,URI="index-a1.m3u8"`), and the page's
player (started as `startPagePlayers` does, in a headless Firefox over WebDriver BiDi) asked
for the master, then for the variant and the German playlist within the same 10 ms. All three
run 2605.783 s (`StreamLength.fromHls` on the real playlists), so `newestOfLongest` took the
German playlist, and `hlsQualityChoice`, which knew only the variants as the master's, sent it
as it was: mpv found one audio track and no video. `StreamLengths.noteMaster` now keeps the
renditions' playlists as the master's too (`hlsVariants`' `media`), and each goes as the
master, as a variant of a master with audio of its own already did. `backgroundMpv.test.mjs`:
the master, its variant, then the sound's playlist on the next page (red before: mpv got
`index-a1.m3u8`); `StreamLengths.test.mjs`: audio and subtitles playlists, and that they go
with the oldest master.

**The next page in a background tab (2026-10-27).** His report: with the tab not the active
one, MPV autoplay went on to the next episode in the browser, and sometimes nothing came to
mpv. `startPagePlayers` asks only the frame whose video `getVideo` finds on screen, and that
went by IntersectionObserver. Measured in Firefox 158 (scratch specs over WebDriver classic,
where showing another tab hides the first): a hoster's frame from another site made while the
tab is hidden has a 0x0 viewport at load (its real one within 3 s) and IntersectionObserver
gives everything in it 0 until the tab is shown, so no frame was asked and the hoster's idle
player never started (with the tab in front: started after 2 s; the same player in the page
itself: after 3 s). The hidden tab's own measures also came ever later (1, 7, 15, 32 s), past
the background's 3 s. In a hidden document `isVisible` now measures the box (`boxVisibleRatio`:
the viewport and the boxes that clip it, as IntersectionObserver does). A frame with
`display: none` in a tab in front stays "visible", so keeps the old measure. A tab the
extension opens without showing it (`tabs.create` with `active: false`) loads the hoster too,
and its started player loads its stream (`loadedmetadata`), while Firefox holds its `play()`
until the tab is shown. `classic-specs/autoplay-background-tab.e2e.mjs` (red before: the
player was never started), `contentPagePlayer.test.mjs`.

**The episode's tab closed (2026-10-27).** His wish: autoplay goes on with the tab closed. At
each hand-off (`watchMpvFor`) the background reads the page's episode links (`EPISODE_LINKS`,
content.js `readEpisodeLinks`: the addresses `handlePlaylistNavigation` would follow, within
the page's own origin; a link kept as a click, or a script's button, gives none), from the top
frame only, once more after 10 s when it knew none. glm's review: a frame's (an ad's) or another
site's link would have opened as a tab nobody looks at, with the tab's cookies. `tabs.onRemoved` keeps them with
the watch (`noteMpvTabClosed`); an end or mpv's key then opens the link in a tab not shown
(`goToEpisodeInNewTab`: `active: false`, the closed tab's window and container), on and in
MPV, with the continuation `goToEpisode` gives (`awaitEpisodeStream`). Once its stream went to
mpv and its links were read, the tab closes (`closeReopenedTab`), unless the user switched to
it; so does one whose episode mpv no longer waits for (mpv closed, another tab's stream). Not
when the window went with the tab, nor with MPV mode switched off since. One whose page brings
no stream stays open, as mpv's notice says to look at it. `backgroundMpv.test.mjs` "with the episode's tab closed",
`contentEpisodeNavigation.test.mjs`.

**The page the stream came from (2026-12-24, #1062, #1065).** The user can take the tab to another page while mpv plays:
the next episode, one further on, another series. The end (and `n`, `N`) then asked the page shown for its next, which
skipped an episode or changed the series; only another site was told apart. The watch now keeps the address of the page the
stream was sent from (`MpvWatch.page`, taken as the hand-off starts; a queued stream keeps its own and its links,
`noteQueued`), and mpv's episode decides (the owner's choice), whatever the tab shows:
- `isSamePage` (`EpisodePage.mjs`): host, path and the query parameters that name an episode or a video. On that page all is
  as it was: a reload, `?t=`, a language or hoster in the query. The page itself is asked and clicks its link.
- Another page of the site is asked what it is to mpv's episode (`EPISODE_LINKS` with `from`; `EpisodeLinks.pageOfEpisode`):
  `same` (`05` and `5`, a hoster in the path) goes on as on the page itself. Otherwise the links kept at the hand-off count,
  and where none was kept, what this page links after mpv's episode (`getNextOrPreviousButton(isNext, from)`: by season and
  episode number only, never by what says "next" there). An address without numbers (`/watch/48213`) with no link kept
  tells nothing: the page is asked for its own next, as before.
- Where it loads (the owner's choice): in the tab when that shows the episode needed already (`playEpisodeShown`: the stream
  its page brought, else the page loaded again; streams of the page before, which a site that changes pages by script leaves in
  the tab, do not count: `mpvPageAt`, which a `?t=` put into the address does not move), else in a tab not shown, as for a
  closed one. MPV switched off in the tab: nothing, also while the page or its window is looked up (`turnedOffHere`). Another
  stream that takes the window meanwhile ends the continuation, one of the same tab too (`MpvWatch.taken`).
- **A tab opened for the next episode is not mpv's yet** (2026-12-25): `page` and `links` stay those of the episode mpv plays
  until the new one's stream went to mpv (`followPage`), and MPV switched off in the tab mpv's episode came from still ends it
  (`dropOpenedEpisode`). `MpvWatch.opened` names the tab meanwhile: the same key again waits on,
  and after the minute loads that tab again; the other key goes on from mpv's episode, and the tab it leaves is closed.
- **mpv's window stays where it is** for an episode mpv went on to (`raise: false`; the owner, 2026-12-25: autoplay has no
  say in what is in front). Until 2026-12-26 mpv's own `n` and `N` raised it, though it is in front as they are pressed, and
  so did an episode whose address the site's script had rewritten. `awaitEpisodeStream` notes the address asked for, followed
  through the site's redirects (`noteEpisodeRedirect`); where the page's own button was clicked it is not known, and the
  first page after that click counts (`isEpisodesPage`). A stream from another page the tab shows meanwhile raises mpv only
  where the user can have picked it: the tab is the one shown, in the window in front (`isLookedAt`).

**Debugging.** Add `"debug": true` to
`%LOCALAPPDATA%\FastStreamMpvHost\config.json` (no reinstall needed, the host
reads it per message) and it appends JSONL to `faststream-mpv-host.log` next
to the script: every message received, the exact mpv argv, the WMI pid, and
whether focus took. It never writes to stdout, which carries the framed
native messages. That log is what found the header loss and the job object;
reach for it before theorising.

**Testing.** `tests/e2e/ext-specs/mpv.e2e.mjs` drives the real chain —
allowlisted page, webRequest detection, native host, mpv, HTTP request —
against two local origins, because a same-origin media request carries no
`Origin` header. It skips rather than fails when the host is not installed,
and so do `classic-specs/mpv-shortcut`, `mpv-suspend` and `toolbar-cycle-mpv`.
CI's Windows e2e jobs install the host, so there they run: shinchiro's
x86_64-v3 Windows build, the one the maintainer runs (release, asset and
SHA-256 pinned in `.github/mpv-build.json`, logging through
`portable_config`), registered by `native-host/install.ps1`, the step failing
if the registry key or its manifest is missing rather than letting the specs
skip. `mpv-updates.yml` follows the pin of the owner's mpv config
(Nawid3333/mpv-config's `mpv-build.json`: the build he runs, which that repository
offers only when mpv's own CI passed on its commit and its suite passed, and he merged):
each day, when that pin differs from this one, it pushes main with the pin moved as
`mpv/<release>`, dispatches CI on it, reruns failed jobs once, and on a pass puts that
very commit onto main as a fast-forward (main moved on meanwhile: nothing is pushed, and
the next day tries again). No pull request: the owner chose the build in mpv-config
already, and the pin ships nothing (2026-12-08). Until then this workflow tracked
shinchiro's daily builds on its own, offered on one rolling pull request
(`mpv-update`, with `mpv-update-closed.yml` for a closed one), and offered 20261208,
whose mpv commit mpv's own CI had failed and mpv-config had skipped (#940). A failed build,
or a pinned release gone upstream (shinchiro keeps about 30), opens or updates
one issue, "mpv update failed: ...", which a later pass closes. A
failed build keeps its branch, so it is not tried again; delete the branch to
retry it.
The host's own functions are unit tested (`MpvNativeHost.test.mjs`, `mpvHostPath`,
`mpvHostSecurity`, `mpvHostInstall`); the last two run the real PowerShell and the
installed `.bat` on Windows only. What no suite covers is survival inside a real
kill-on-close job object: check that by hand after a change to the launch.

**Which decoder mpv uses (2026-10-04, host version 2).** FastStream never sets mpv's
hardware decoding: a `--hwdec` on the command line would beat the user's mpv.conf (here
gpu-next on Vulkan with shaders), so it only says what mpv does. After a hand-off that
worked (the three automatic paths: allowlist, toolbar/shortcut, a play), the background
sends the host `{type: 'status', waitMs: 20000}` (`followMpvDecoder`). The host
(`queryDecoder`) asks the mpv on its pipe for `hwdec-current`, `hwdec`, `video-format`,
`width` and `height` once a second until `hwdec-current` is there (it is unavailable while
no video decoder is loaded, "no" in software, "d3d11va", "vulkan", "d3d11va-copy"... in
hardware), at most `waitMs` (capped at 30 s), and answers `{running, decoder}`. Only an mpv
the host started for single-instance use has the pipe, so with "Reuse one mpv window" off
nothing is asked. The answer goes to `tab.mpvDecoder` (persisted like `mpvError`; cleared on a new
page and before each hand-off's own question, and an older question's late answer is
dropped by `tab.mpvDecoderQuery`). The tooltip then says "decoded by the graphics card:
d3d11va, AV1 1920x1080", or "decoded by the processor (H.264 1280x720): add
hwdec=auto-safe to mpv.conf...". The badge is unchanged: a failure's "!" and the outdated
host's come first. "Test mpv connection" asks too (`waitMs: 0`) and adds the same sentence
while such an mpv is open. A host from before answers "unknown message", which reads as no
answer. Tests: `tests/unit/mpvDecoderStatus.test.mjs`, including a socket that answers as
mpv does (Linux) and the background end to end; not yet run against a real mpv. mpv's own
choice of stream version is issue #330. Since host 15 `decoderStatus` asks mpv over `ipc` and the
relay watch reads the decoder as mpv opens a stream; host 32 removed `status`, `queryDecoder`,
`followMpvDecoder` and `tab.mpvDecoderQuery`.

**How raising mpv's window went, an mpv that quits at once, mpv.com (2026-10-04, host
version 3).** From the review of the owner's "mpv opens behind Firefox" (since 1.3.82.57):
- **The open answer says how raising the window went.** It said `{ok: true}` and nothing
  more, so an mpv left behind the browser looked like one in front, and only the opt-in
  debug log knew. Now a new mpv's answer carries `focus` and `foreground` (the script's
  FOCUS= and FGOK= values, `focusOutcome`), a reused one's `reused: true` with the same two
  from `focusPid`; off Windows none. `MpvBackend.openStream` passes the three on as sent
  (`focusOf`; nothing for a URL already sent), for the background to log or show. They
  describe the moment of the 250 ms check only: the script raises the window once, when it
  first appears (with `--force-window=immediate`, before the stream opens), and does not
  see a window that goes behind the browser later. Tests: `MpvNativeHost` ("says how
  raising ... went"), `MpvBackend` ("passes on how raising ..."); each fails without it.
- **The mpv already open gets 5 s for its window, not 30** (`ReusedWindowWaitSeconds`, host
  16, 2026-10-21). A stream sent into the open mpv waited for its window as a start does,
  `WindowWaitSeconds` (30 s); a window not found there (hidden, or not responding) is not
  coming, and the answer came 30 s late. On the allowlist the page is paused only on the
  answer, so it played on beside mpv, and the same stream played again meanwhile went
  nowhere (`MpvBackend.openStream` answers it with the send under way). Seen in the local
  e2e run: every play into the open mpv logged `focus: nowindow`, and mpv-shortcut's "sends
  the video the user starts again" failed. `tests/unit/mpvHostLaunch.test.mjs` checks both
  waits and runs the script with `Get-Process` stubbed to a process without a window (red
  with 30 s); the e2e case checks that the hand-off, not the clip's end, paused the page.
- **The focus script shows mpv's window with `ShowWindowAsync`, never `ShowWindow`**
  (`showWindowLines`, host 17, 2026-10-21). After host 16 the local e2e run still logged
  `focus: nowindow` for every play into the open mpv after its second, put down to a hung
  mpv's ghost window. An `EnumWindows` sampler (every 250 ms: `IsWindowVisible`,
  `IsHungAppWindow`, `IsIconic`, Ghost-class windows) found mpv's own window, same hwnd,
  invisible about 0.5 s after a hand-off and until mpv quit: not hung, not minimised, no
  ghost; `Process.MainWindowHandle` is then 0, hence `nowindow`. mpv's log showed nothing
  at that moment. `runPowerShell` starts PowerShell with `windowsHide`, which puts SW_HIDE
  in its STARTUPINFO, and Windows applies that to the first `ShowWindow` a process makes on
  an overlapped window, also another process's: the script's `ShowWindow(mpv, SW_SHOW)` hid
  mpv. A retry 250 ms later showed it again, so it stayed hidden only when
  `SetForegroundWindow` worked at once; at a cold start mpv's own first frame shows its
  window, which hid the fault there. Measured: from a hidden-started PowerShell one
  `ShowWindow(SW_SHOW)` hid mpv's window and a second showed it; under Node's `windowsHide`
  `ShowWindowAsync` (carried out by mpv's own thread) left it visible, and a first
  `ShowWindow` on a null handle did not help. `tests/unit/mpvHostLaunch.test.mjs` runs the
  show step from a hidden-started PowerShell on an off-screen overlapped window of another
  process, which must stay visible: red with `ShowWindow` (with a popup window it was green
  either way).
- **Host 18 (2026-10-22, glm's review): the legacy watch's notices are plain text too**
  (`watchMpv`'s `notify`, `isPlainText` with no `${`): without notify.lua a notice is mpv's
  `show-text`, which expands `${working-directory}` - a local path on the screen, which
  the ipc and relay paths already refused (`tests/unit/mpvWatch.test.mjs`). And `main()`
  hears a stdout error: a browser gone before an answer was written ended the host with a
  crash after its work.
- **An mpv seen and then gone before it had a window is a failed launch** (`FOCUS=quit`,
  `wmiLaunchResult`), like one never seen (`FOCUS=gone`). The first `Get-Process` runs right
  after `Win32_Process.Create` returns, while mpv is still starting, so it nearly always saw
  mpv; one that then quit (an option it refuses) printed `FOCUS=nowindow` and was reported
  as started. `tests/unit/mpvHostLaunch.test.mjs` runs the real launch script in the real
  PowerShell with `Invoke-CimMethod` and `Get-Process` stubbed (nothing starts, no window is
  raised) and fails without the fix. Should an mpv config hand the file to another mpv and
  quit before its window, that is now reported as a failure too.
- **mpv.com gives way to the mpv.exe beside it** (`preferGuiBuild`, Windows only). The
  wrapper starts the .exe as its child, so WMI's pid was the wrapper's, which has no window:
  the focus script found none and mpv stayed behind. `mpvHostPath.test.mjs` fails without it.

**Users without a checkout: mpv-config's one-click setup (2026-10-09).** The companion repo
(github.com/Nawid3333/mpv-config, public) installs on Windows, with no admin, Git or Node.js:
`irm https://raw.githubusercontent.com/Nawid3333/mpv-config/main/installer/setup.ps1 | iex`
(or `install.bat` from its ZIP). It puts mpv and its config in `%LOCALAPPDATA%\Programs\mpv`,
runs this fork's `native-host/install.ps1` and host file from the latest release tag with
`-MpvPath` (that mpv.exe) and `-NodePath` (a private node.exe in
`%LOCALAPPDATA%\FastStreamMpvHost\node\`), opens the signed .xpi in Firefox, and adds a Start
menu folder "mpv" with "mpv", "Update mpv" (updater.bat; it also brings a host the setup
installed to the newest release) and "Uninstall mpv" (removes that host too). Such a user has
no repository, so:
- The outdated-host texts (`extension_toggle_label_mpv_outdated`, `options_mpv_test_outdated`,
  and BackgroundUtils' English fallback) name "Update mpv" in the
  Start menu first, and `update-local.cmd`/`install.ps1` for a checkout second.
  `options_mpv_body` and two links under it point to mpv-config's README ("Install") first and
  README-MPV.md second; `options_mpv_test_fail` asks "is it installed?".
- The setup leaves MPV mode off. The options page offers it (`MpvSuggestion.mjs`, banner
  `#mpvsuggestbox`): MPV mode off and the host answering `MPV_TEST` with `ok` and `mpv`
  shows "The mpv helper is installed - open videos in mpv?", a button that turns `mpvMode`
  on as its checkbox does (then the text points to the MPV Allowlist, Alt+F and the player's
  mpv button), and a dismiss link. Dismissed or taken, `mpvSuggestionDismissed` in
  storage.local stops it for good. The host is asked once per page and only after the page
  was seen (the IntersectionObserver options.mjs already had): the options page is an iframe
  in every player, and asking for each would start the host for nothing. The banner is
  outside the update banner's `SPLICER:NO_UPDATE_CHECKER` block, so the AMO build has it.
  `tests/unit/optionsMpvSuggestion.test.mjs` runs the real options.mjs in a stand-in
  extension; each case was checked to fail on its break (no visibility gate, the `mpv` flag
  ignored, the dismissal not stored). Found writing it: the page's own save does not come
  back through `loadOptions`, so `mpvModeChanged` closes the offer itself.

**A private window's stream (`fs-private=1`, 2026-10-14).** The owner's pick: mpv keeps no
resume position for a stream sent from a private window. `openInMpv` reads the tab's
`incognito` and passes `extras.private`; `mpvTargetUrl` adds `fs-private=1` after `fs-id`, and
mpv-config's `stream-resume.lua` neither reads nor saves a position for such a file. The
`fs-id` stays: mpv's episode buttons (`faststream-episodes.lua`) know a FastStream stream by it,
so dropping it would have taken MPV autoplay away in private windows. Only `play` carries it.

## Host 15: the thin helper

**Why (2026-10-13).** The helper went from host 1 (2026-10-04) to host 14 (2026-10-13): 14
versions in 10 days, and each one a reinstall by hand on the owner's PC (`update-local.cmd`,
`install.ps1`, or mpv-config's "Update mpv"), because policy lived in it: the fragment tags
(`fs-id`, `fs-page`, `fs-content`, `fs-quality`), the title cut, the quality list, MPV
autoplay's end detection, the notices, the heartbeat. A helper that downloads its own updates
was considered and rejected: whoever controls its update source runs code on the PC, a
remote-code-execution surface by design. The owner chose a thin helper instead: it keeps the
stable mechanics and offers generic primitives behind allowlists, and the policy moves into
the extension, which updates itself. The protocol both sides build against is fixed for host
15 (`thin-helper-protocol.md` in the session that designed it; the message list at the top of
`native-host/faststream-mpv-host.mjs` is its summary), after a security review of the design
(the risks below are that review's numbers).

**What stays in the helper.** The framing (`readMessage`, `readMessages`, `MaxMessageBytes`),
config.json (`mpvPath`, `ipcToken`, `debug`), finding mpv (`resolveMpvPath`), the pipe's name
(`ipcPipeFor`), the single instance (a busy or refusing mpv on the pipe is an error, never a
second mpv on it), the start through WMI with the focus script on Windows (`launchViaWmi`: the
job object) and `launchDirect` elsewhere, the subtitle files in a fresh temp folder
(`writeSubtitleFiles`), the per-file options and their escaping (`perFileOptions`, `listItem`,
the path list), and the IPC transport with its own request numbering (`mpvIpcRequest`). The
legacy messages `open`, `status` and `watch` stayed for older extensions until host 32, and
`ping` stays; every answer since host 15 carries `capabilities`, and a host before 15 answers
the new types "unknown message" without it.

**The three primitives.**
- `play` (`checkPlayMessage`, `playMpv`): `{target, title?, start?, headers?, subtitles?,
  fullscreen?, newWindow?}`. The extension builds `target` (the URL with its fs-* tags) and the
  title as the helper's own functions did for `open` (removed with `open` in host 32).
  Without newWindow the stream goes into the mpv on the helper's pipe as one named `loadfile`
  (`loadInto`). With none there, or with newWindow,
  mpv starts with helper-fixed arguments only (`freshMpvArgs`: `--input-ipc-server=<pipe>
  --idle=once --force-window=immediate --no-terminal [--fullscreen]`), the helper waits up to
  15 s for its pipe (`waitForPipe`, `get_property pid` every 200 ms), then sends the same
  `loadfile`. newWindow's pipe is the helper's plus `-` and 16 random hex digits: the window on
  the helper's pipe stays the one later sends, `ipc` and `relay` reach without a window (host 30
  names the new one, below).
  The program is `config.json`'s `mpvPath`, the usual folders' or the PATH's (`resolveMpvPath`), never the
  message's (host 34); a missing mpv says where to give it (mpvNotFoundError).
- `ipc` (`runIpc`): at most 32 array-form commands, all allowlisted or none sent
  (`{ok: false, error: 'refused', index, reason}`); replies in the commands' order,
  `{error: 'no reply'}` for one mpv did not answer in time.
- `relay` (`checkRelayMessage`, `relayMpv`): a port like the legacy `watch`. Every line of mpv's goes to
  the extension as `{type: 'mpv', data}` except the replies to the relay's own requests (every
  line it writes, the heartbeat's and onStop's included, carries a request id of its own, so
  mpv's answers are told apart from events); a line over 1000 KB (`MaxRelayLineBytes`) is dropped, and when it was the
  answer to a numbered request of the extension's, that request gets `{type: 'mpv-reply', id,
  error: 'reply too large'}` (mpv writes `{"data":...,"request_id":N,"error":"success"}`, the id
  at the end, measured). The extension's `{type: 'mpv', command, id?}` goes to mpv with a
  helper-assigned request id, answered as `mpv-reply` when it gave an id, or refused as
  `mpv-refused` with the reason. The heartbeat sets its property to a strictly rising time at
  once and every `everyMs` (at least 5000, at most what `setInterval` can wait); `onStop` (at
  most 8 allowlisted commands) is written when the extension lets go, not when mpv goes.
  Relay options the checks refuse end the port with `{type: 'closed', reason: 'refused', error}`.

**The allowlists are the security boundary.** Only the FastStream extension can start the
helper (`allowed_extensions`), and a compromised extension must get no more from host 15 than
from host 14: mpv on an http(s) URL with Referer, Origin and User-Agent, a title, a start and
subtitle files. Nothing it sends may make mpv or the helper run a program, load a script, read
or write a file of its choosing, or open anything but http(s). Default deny, every argument
type-checked:
- Nothing of the extension's is on a command line (risks 1 and 2: a `"` in a title or URL
  meeting Windows' quoting, and the 32767-character cap); the stream goes over the pipe.
- `target`: `isStreamUrl` (the string itself starts with `http://` or `https://`: the URL
  parser reads `https:\\host\share` as https), at most 512 KB, no control character (risk 10).
- `headers`: an array of at most 8 `Referer|Origin|User-Agent: <printable ASCII>` strings; the
  helper joins them (`listItem` escapes `,` only) and refuses one ending in a backslash, which
  mpv would read with the separator as an escaped comma (risk 3).
- Reads (`get_property`, `observe_property`): an explicit list (`ReadableProperties`) and
  `user-data/faststream/<lower-case words>`; never `options/*`, `working-directory`,
  `input-bindings`, `property-list`, `mpv-configuration` (risk 4).
- `set_property`: `fullscreen`, `pause`, `volume`, `mute`, `speed`, `file-local-options/keep-open`
  (host 24; mpv drops it with the file) and FastStream's user-data;
  a yes or no, a finite number, or a text of at most 4096 characters without a control
  character or `${` (risk 7).
- `show-text`: no `${` (mpv expands properties there: `${working-directory}` on the screen),
  at most 60000 ms (risk 5). `script-message-to` only `notify show faststream <title> <detail>
  [seconds]` and `notify hide faststream`, the sub-command pinned so the boundary does not
  depend on notify.lua's handlers (risk 6); seconds are 1 to 60, as text: notify.lua reads 0 as
  "until hidden", which the protocol's "digits, at most 60" would have let through.
  `script-message` only `faststream-*` names, at most 8 texts.
- Everything else is refused: `run`, `subprocess`, `load-script`, `loadfile`, `loadlist`,
  `script-binding`, `keypress`, `keybind`, `expand-path`, `quit`, the object form, input.conf
  prefixes (`no-osd`, `osd-auto`). Ids are the helper's own, the extension's only echoed back,
  and the counts are capped (risk 8). newWindow is no way around a busy pipe: without it the
  pipe is always tried first, and a fresh start only follows "no mpv" (risk 9).

**Measured with the pinned mpv (2026-10-14, launchDirect, headless; a scratch script, not in
the repository).** A fresh start answered in 0.5 s on a pipe of the check's own; `path` was the
target byte for byte, `media-title` the title, start 1 took (`time-pos` 1.12, then 2.66 1.5 s
later); the Referer with commas and the User-Agent reached the server; the subtitle came as an
external track; the next play went into the same window (`reused`); newWindow started a second
mpv on its own pipe while the first kept the helper's; the relay passed events on, answered
numbered commands, refused `load-script`, kept the heartbeat's replies to itself, and onStop
set `user-data/faststream/connected` to false; `ipc` refused `run` and `options/input-conf`.
`time-pos` is unavailable for about 0.1 s after `play` answers (loadfile answers before mpv
has opened the stream): the extension must read that as "not yet", not as an error. Not
measured: `play` through WMI and the focus script with a real window (the unit tests cover the
decisions; the launch itself is the one `open` used).

**Tests.** `tests/unit/mpvAllowlist.test.mjs` (every allowed shape, and many refused ones:
the commands above, wrong types, extra arguments, `${`, control characters, other notify
sub-commands and ids, other script-message names, headers that are not the three, end in a
backslash or carry CR/LF, targets that are `file:`, UNC-like or carry a newline) and
`tests/unit/mpvThinHost.test.mjs` (`play` with stand-ins and over real pipes with a fake mpv,
`ipc`, `relay` with a fake mpv, and the host process refusing each). 19 deliberate breaks of
the boundary (a DEL let through, `${` let through, any user-data, `run` allowed, notify 0 s,
the target on the command line, no pipe wait, newWindow reusing, a busy pipe starting a second
mpv, a partial ipc send, the relay passing its own replies on or dropping onStop or the size
cap...) each failed these tests.

**Risks left.** An mpv that never answers on its pipe within 15 s
is reported, not killed (the helper never kills a process it cannot identify as idle and its
own).

## Host 30: several mpv windows

So a new stream need not replace what an mpv window plays, and a second window can buffer while the first
plays, the helper addresses more than one window (capability `windows`):
- `play` answers `window`, the window it played in: `''` for the one on the helper's pipe, or newWindow's id
  (16 hex digits, the suffix of its pipe, `WindowId`). `play` with `window: <id>` loads into that open window
  only and raises it; one that is gone answers `{ok: false, closed: true}` and starts nothing, not on the
  helper's own pipe either, and the subtitles written for it are removed (no mpv will). A pipe that takes no
  connection within the connect wait (on Windows a connect waits while mpv's one pipe instance is in use) is
  busy, not closed: the extension keeps its link to that window. `window` with newWindow is refused.
- `paused` (only with newWindow, not with fullscreen): the new mpv starts with `--pause --window-minimized=yes
  --script-opts-append=auto_start-start_paused=yes`, and the WMI script only waits for its window
  (`FOCUS=kept`): no `AllowSetForegroundWindow`, no raise. The extension never asks for it: such an mpv quits about
  half a second after its start with exit code 1 (its log: libplacebo's "maxImageExtent reported as 0x0, hidden
  window? skipping", then "Error opening/initializing the VO window"): a window minimized from its start has no
  size, so mpv's Vulkan output (`--force-window=immediate`) cannot start. Minimizing it once it is up does not
  help either: the stream's load then resizes the window while it is minimized, and mpv ends the file
  ("Could not initialize video chain").
- `ipc`, `relay` and the new `raise` (`raiseMpv`: the window's pid over its pipe, then the focus script) take
  `window`. `checkWindow` refuses anything but `''` or a WindowId before a pipe name is made, and `ipcPipeFor`
  throws on one, so a window can only ever be a hex suffix of the helper's own pipe name (token included).

**Tests.** `mpvAllowlist.test.mjs` (window and paused checks in play and relay), `mpvThinHost.test.mjs`
(play into an open window, a closed one, a busy one; the paused arguments and no raise; raiseMpv; a copy of the
host process with a config of its own and fake mpvs on its own pipe and on a window's: ipc, relay and raise reach
only the window's), `MpvNativeHost.test.mjs`
(the pipe names), `mpvHostLaunch.test.mjs` (the WMI script with and without the raise, run in PowerShell) and
`mpvHostVersion.test.mjs` (the host process refusing a bad window in ipc, relay, raise and play, and finding a
gone one closed).

### Several mpv windows in the extension

- `MpvMode.mjs` keeps one `MpvWatch` per window followed (`mpvWindows`, by the helper's id, `''` for the one on its
  pipe); `MpvBackend.watch` keeps one relay port per window, and `relay` names only a window other than `''`. The window comes from `play`'s answer;
  openStream's answer for a stream the tab sent already names none: the tab keeps the window it follows.
- A tab's stream follows one window (`tab.mpvWindow`). Its next stream going to another window lets the one before
  go (`letGoOfTab`): that window plays on, and its end and keys say "unavailable" at once, with no countdown.
- Another file opened in a followed window (dropped in, from mpv's own playlist) stops a countdown running there
  (`onMpvWatchEvent`, the `path` event): the next episode would have replaced it. A path that is the tab's stream or
  one of its qualities leaves it running.
- Streams go to the helper one at a time (`MpvBackend.sendStream`); one that waited behind another is asked again
  when its turn comes (`wanted`, passed by `openInMpv`) and dropped if its page or MPV went meanwhile. The checks
  before the queue could not see a turn-off during the first send's seconds of starting mpv.
- MPV autoplay's next episode goes to the window it came from (`tab.mpvEpisodeWindow`, set when the page was
  asked for it), which stays where it is on the screen (host 35). A window other than `''` whose mpv quit (the relay's `mpv closed` or `no mpv`) ends its
  autoplay: the episode is not sent (no new window, not `''`), a `closed` answer to the play shows no error, and
  the wait ends, so the tab's next video is an ordinary hand-off. A watch that ended otherwise (the helper went, a
  refusal) leaves mpv perhaps playing: the episode still goes to that window, and the helper answers `closed` if it
  is gone. The window on the helper's pipe keeps the old way: its episode still opens a new mpv there.
- The autoplay setting is one, switched only in mpv (the options page has no checkbox for it since 2026-11-27):
  a change by a window's key shows in every window's switch.

**Tests.** `backgroundMpvThin.test.mjs` ("several mpv windows"), `MpvBackend.test.mjs` (the window in play
only for a helper with `windows`), `MpvRelayWatch.test.mjs` (a watch per window).

### The offer

A stream for a window that plays no longer replaces what it plays unasked (`placeStream` in `MpvMode.mjs`,
`MpvOffer.mjs`, mpv-config's `faststream-offer.lua`):
- The window is the tab's own while it is followed, else the one that got the last stream (`targetFor`; the helper
  does not let the extension read mpv's `focused`). It is asked over its relay: `idle-active`, `eof-reached`, `path`,
  `media-title`, `user-data/faststream/offer`, which faststream-offer.lua sets, and `user-data/faststream/queue/count`
  (mpv-config's queue, "The queue" below). Idle, at its end, playing this
  stream or without the script (an older mpv setup), it takes the stream at once, as before. An mpv still starting or
  opening a file (no `path` yet, not idle, or no reply) is asked again for up to 10 s (`readBusyWindow`,
  `WindowBusyMs`); one that never says what it does keeps it, and the stream gets a window of its own.
- No window followed: the first stream starts mpv, and the next ones wait for that (`NoWindow`), then are asked about
  there. An mpv that plays on the helper's own pipe though nobody follows it (Firefox or the add-on started anew) is
  found first (`followPlayingMpv`, `MpvBackend.askOnce`) and followed without a tab, also one too busy to answer.
- Else `script-message faststream-offer <id> 15 <here title> <here detail> <window title> <window detail>` (texts one
  line, titles cut to 60), a `raise`, and the page is paused at once, as after a hand-off; FastStream's player, which
  PAUSE_MEDIA does not reach, pauses on `MPV_ASKING` when its MPV button sent the stream. Where mpv has the queue,
  two more texts make a third banner, "Add to queue" (8 arguments; an mpv setup without the queue shows two). The
  answer is the broadcast `faststream-choice <id> here|queue|window|none`; FastStream's own offer comes back as a client-message too,
  and is no answer. mpv-config answers by itself when its 15 s are up: `queue` while the queue banner shows (the
  owner, 2026-11-25: what comes while he watches waits in the queue, and its x there takes it out), else `none`.
  17 s without any answer is none (`faststream-offer-cancel <id>` takes the banners down). mpv-config answers here by
  itself when what played ends while the banners are up, and as if left alone when its ask-where button goes off: the
  same path as a click.
- One stream after another (the owner, 2026-12-26: "I always get the banners"; before, a newer stream's offer took the
  place of the one up, and that stream was lost): a window is asked about one stream at a time (`placementTurn`, a
  chain on its `MpvWatch`, gone with it), in the order they came. The next asks once the stream before went or did
  not, with 15 s of its own, so it names what plays then; its page pauses as it begins to wait. A window that closes
  meanwhile: those waiting are placed anew.
- The same video again while it waits or is asked about (its page loaded anew with the same title, the button pressed
  again) takes the earlier one's place: asked about once (`takePlaceOfEarlier`, `withdraw`; the earlier one answers `dropped`).
- A stream asked about, or waiting for its question, is not lost with its page: only MPV turned off drops it. One that
  goes without a question still needs its page there.
- here: `play` into that window; one closed meanwhile gets a fresh window, never the helper's own pipe's, where
  another window may play. window: `play` with `newWindow`, raised and fullscreen as the option asks (as any stream
  sent to MPV), which the tab follows from then on; the window before lets go of the tab. none, no answer, or the window closed while it
  asked: nothing goes, as `{ok: false, declined: true}`. The page stays paused with no error; the allowlist's
  once-per-page latch and the page player's `mpvLastPlaySend` stay, so its own repeated play does not ask again:
  that repeat guard holds while mpv asks and for `MpvPlayRepeatMs` from the answer, not from the send. The player's
  button says so (`player_mpv_declined`) and waits 30 s for an answer (the 17 s of a question); a press after that is the same video again, above.
- Not asked: MPV autoplay's next episode (its own window), "Reuse one mpv window" off, and a URL the
  tab sent or is sending.

**Tests.** `MpvOffer.test.mjs` (texts and questions against the helper's allowlist, which answer counts),
`MpvRelayWatch.test.mjs` (ask, command, the choice event), `MpvBackend.test.mjs` (newWindow with paused, raise),
`backgroundMpvThin.test.mjs` ("the offer"), `SaveManager.test.mjs` (declined, the 30 s wait, a late answer).

### The queue

The owner's wish (2026-11-25): a stream for a window that plays can wait behind what plays, as a playlist. mpv-config's
`Scripts/queue/` owns the queue: its order, a countdown before each queued item (Space stops it), the "Up next" panel
(click to play, x to remove, Clear, drag to reorder), and putting the items back after a `loadfile replace`.
- The offer's third answer, `queue` (above): `play` with `window` and `queue: true`, which the helper hands to the
  queue (host 33). The window stays the tab's that plays there; the queued stream is noted on its `MpvWatch`
  (`noteQueued`, at most 50) with its tab, and once mpv's `path` is that stream the window follows its tab, as after
  a send (`followQueued`). A tab closed meanwhile: the window plays it without a page, as a tab that left it, and the
  tab before lets go of the window.
- Queue before autoplay (the owner's rule: "when the playlist exists, it just has to default to the playlist"): the
  relay observes `user-data/faststream/queue/count`, and an end while it is above 0 starts no autoplay countdown and
  asks no page. The queue's last item's end counts down to its tab's next episode, as any stream. No banner says
  autoplay waited. Something queued during autoplay's countdown (a file from Explorer) stops it; a queue emptied while
  mpv still stands at an end autoplay left to it (cleared, or its stream could not load) counts down after all
  (`resumeHeldEnd` asks mpv's `path` and `eof-reached` first: the queue also empties as its last stream starts).
- The queue counts down as long as autoplay: `state()` sends `user-data/faststream/countdown` with the autoplay
  switch.
- "Play in a new window" in the queue's list (the owner, 2026-12-26): mpv-config takes the stream out of the queue and
  broadcasts `faststream-queue-window <token> <path>`; the relay hands it on, and `openQueuedInWindow` sends the stream
  once more, to a new window, with what it was sent with (`QueuedStream.send`: headers, title, qualities, subtitles;
  the helper writes its files anew). The answer is `script-message faststream-queue-window-done <token> ok|failed`;
  mpv-config puts the stream back on `failed` or after 30 s, so a send still behind another one after 20 s is given up
  (`QueuedWindowWaitMs`). The stream is found by what mpv's queue has for it (`QueuedStream.path`): the same video queued
  from two pages is two there, each with its own headers and title. The button shows only while
  `user-data/faststream/opens-queued` is true, which the relay sets once connected: an older add-on sets nothing.
- A window without the queue (an older mpv setup): no count, no third banner, and a `queue` answer is none.

**Tests.** `MpvOffer.test.mjs` (the count, the texts), `MpvRelayWatch.test.mjs` (the count event, the answer, the
countdown seconds), `mpvThinHost.test.mjs` (`loadInto` and `playMpv` with queue, `checkPlayMessage`),
`mpvHlsHelper.test.mjs` (queued private folders), `backgroundMpvThin.test.mjs` ('"Add to queue"', a queued stream's
new window).

## Background: reasons behind the code

- **`MpvSubtitles.mjs`** - A track's file is read only up to twice what the helper takes of one
  track (`MaxSubtitleChars`, 1,048,576 characters): a larger one could not be sent anyway, and parsing it would
  hold up the background and every tab's detection. The parser is imported when first needed,
  because vtt.js takes its window from the global scope when it loads.
  The helper takes 8 tracks, and a page can list 60 by the alphabet (measured, English the tenth): the one its player
  shows goes first, then the user's subtitle language (by its tag, else by the label: "German", "Deutsch"), then the
  page's order (2026-12-25; before, whichever eight had answered first). The same subtitles found two ways go once. Of
  a list longer than eight only the read ones go (`player.md`, "The subtitles a page's own player offers").
- **`MpvBackend.addSubtitles`** - A track over the helper's 1,048,576 UTF-16 units
  (`MaxSubtitleChars` there and here) is left out: the helper refuses the whole play message for
  one. A message may be 16 MB and has room for such a track, where the 1 MB of a message without
  a stream's playlists before host 32 never had; the stream then failed with "the subtitles are not at most
  8 SubRip texts with labels" instead of playing without that track.
- **`MpvRelayWatch.relayWatch`** - mpv's JSON IPC as measured with the pinned mpv (headless,
  keep-open): `observe_property` sends the current value at once, so the first eof-reached and
  pause values are mpv's state when the watch began, not events; at a file's end eof-reached
  goes false -> true; a loadfile replace sends end-file "stop", eof-reached and path
  unavailable, the new path, then eof-reached false; `script-message faststream-next` arrives
  as a client-message. One end per file: the same path again counts as a new file once mpv said
  it had none in between. An `eof-reached` well before the length is no end (`brokeOff`: a
  stream that broke off, above).
- **`MpvBackend.sendStream`** - Streams go to the helper one at a time: each send is a helper
  process of its own, and two at once with no mpv running each found no pipe and started an
  mpv, the second on the same pipe name and with no IPC for good. The next send starts once the
  last has its answer, by when its mpv has the pipe.
- **`MpvBackend.openStream`** - A URL still being sent gets that send's own answer, not an "ok"
  at once: when that send failed, the player said it was sent and paused the page for nothing.
  A send that failed, or whose mpv never started, forgets the URL, so a later try is not
  reported as done without playing.
- **`MpvBackend.sentPageUrl`** - A page URL holding half of a surrogate pair cannot be
  percent-encoded (`encodeURIComponent` throws): a helper before host 15 threw on it, answered
  nothing, and the hand-off said the helper was not installed.
- **`MpvMode.goToEpisode`** - Waits at most `MpvPageNavigateMs` for a frame to answer its
  next/previous request: a frame that never answered kept `state.going` set, and every later
  key, button and autoplay of the session returned at it. Space at an episode's end stops that
  countdown only and keeps autoplay on for the next end; mpv stays paused on the last frame.
  Presses of mpv's autoplay switch run one after the other, as two quick ones read the same
  setting before either was saved.
- **`MpvMode.MpvPlayKnownAfterMs`** - On a page Back gave back, a play waits 1 s for its stream
  to be detected before the page's known stream goes: a play-triggered fetch lands within a few
  hundred ms, and a longer wait delayed mpv on every Back + play.
- **`background.mjs` `forgetOffsForNewEntries`** - Putting a site on the MPV Allowlist is a
  fresh decision: the user's Off on a tab whose address the list newly covers is forgotten, so
  its next page goes to MPV as on any listed site. An entry for another site, any other option,
  or a background just woken (no list from before to compare) keeps the Off.
- **`background.mjs` `isSentStream`** - mpv's path is the URL as sent, as the URL parser writes
  it, then the host's fs-* tags after a `#`; a URL sent in another spelling (an upper-case
  host) did not count. Another of the page's qualities that went along counts too: mpv's
  quality menu loads it in place, and autoplay stopped at the end of an episode whose quality
  was switched in mpv.
- **`background.mjs` `findPlayedSource`, `sendPendingPlay`** - The stream a started video
  plays: its own URL first (a progressive file, often preloaded before the click), else by
  length (StreamPick), the longest deciding when a short video plays beside a far longer stream
  (a preroll or a preview). A pick plainly another length than the video is none, and the next
  stream the page asks for decides; streams found while one is checked wait their turn, as the
  first stream after a play can be an ad's or a preview's.

## The native host: reasons behind the code

- **`WindowWaitSeconds`** - 30 s, half of mpv's 60 s `--network-timeout`: deadlines of 3 s and
  10 s expired on cold starts of this mpv setup (gpu-next on Vulkan, uosc, thumbfast, shaders)
  and on slow streams, and mpv then opened behind the browser.
- **`notify`'s seconds (`MaxNoticeSeconds`), `hide`** - A notice names how long it stays: with notify.lua's 2 s
  default, a countdown ("next episode in 5 s") or a sentence to read was gone before it was read.
  `hide` takes a countdown down when it stops with nothing else to say.
