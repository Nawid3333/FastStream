# Privacy Policy

**FastStream Video Player (Firefox)**
Last updated: 2026-12-12

## Summary

This add-on collects nothing and has no server of its own. Apart from the
sites whose videos you play, it contacts only OpenSubtitles, when you search
for subtitles yourself or sign in to your OpenSubtitles account (see "Subtitle
search" below), and GitHub, for updates (see "Network requests").

Everything it stores stays in your browser profile on your own machine, unless
you click "Export to cloud" (see below). There is no FastStream account, no
analytics, no crash reporting, no usage counter, and nothing is sent about you
or what you watch.

The add-on's manifest declares this to Firefox as
`data_collection_permissions: {"required": ["none"], "optional": ["authenticationInfo"]}`.
The optional one is asked for only when you sign in to OpenSubtitles (see
"Subtitle search"); you can withdraw it in `about:addons`, under the add-on's
"Permissions and data".

## What is stored, and where

Everything the add-on stores is in your Firefox profile, on this machine:
your settings in `browser.storage.local` (with, if you signed in to
OpenSubtitles, your OpenSubtitles username and the sign-in token OpenSubtitles
gave back, and your password only if you ticked "Stay signed in"), and, in the
storage of the
add-on's own pages, the audio tools' settings, remembered playback positions
(in IndexedDB, under a PBKDF2 hash of the video's address, not the address
itself), and temporary video data for buffering and saving (the Cache API
and the origin-private file system).

Only when you click "Export to cloud" on the options page does the add-on
write a copy of your settings to `browser.storage.sync`: the same settings an
exported settings file holds, which include your
auto-enable and MPV allowlist sites, plus the time of the export and your
operating system's name (such as "win"), no device name. If Firefox is signed
in to a Mozilla account with "Add-ons" ticked in its Sync settings, Firefox
Sync uploads that copy to your account, encrypted as Firefox Sync encrypts
your other data, and takes it to your other computers; otherwise it stays on
this computer. "Import from cloud" reads it back. The add-on itself sends it
nowhere.

What lives there is your own configuration: playback preferences, subtitle
and audio settings, keybindings, and similar options you set yourself. You
can erase all of it by removing the add-on.

While Firefox runs, the add-on also keeps each tab's address and on/off
state in `browser.storage.session`, so that its background page, which Firefox
unloads when idle, finds them again; in MPV mode also the address of the last
stream the tab sent to mpv, so that a second click does not open it twice.
For a page with a video it keeps the video hosts and whether they were
reached through Firefox's VPN, with the VPN server's name, never the videos'
links (only a hash of each, to recognise it) nor the VPN's access token.
Firefox holds that in memory only and clears it when it closes; a tab's entry
goes when the tab closes.

If autoplay cannot go on to the next episode on a site, the add-on notes
that site in `browser.storage.local`, for the "Problems" list on its options
page: the page's host and path (not its query, which often carries a
session token), what went wrong, whether it was in the player or MPV mode,
how often, and the first and last date. At most 50 sites are kept, and the
list's "Clear" button empties it. It never leaves your computer by itself
(see "Reporting a problem or an error" below).

No browsing history, no page contents, no video URLs, and no personal
information are kept beyond that or transmitted anywhere.

## Network requests

The add-on contacts exactly the servers the media you are playing already
requires - the site hosting the video, and whatever CDN that site's manifest
or player points at. It does this because playing a video necessarily means
fetching it.

It never sends that information anywhere else. There is no intermediary
server, no proxy operated by this project, and no third-party service
receiving any part of it.

- **The headers a page's request carried.** Some sites serve a video only
  to the request their own page makes, so the player repeats that request's
  headers, the page's cookies among them, on its own requests for the video.
  The cookies and any `Authorization` header go only to the site that
  request went to (its domain and subdomains, such as `www.example.com` and
  `cdn.example.com`), never from https to plain http; a request to any other
  site gets the headers without them. On a shared hosting domain
  (`*.github.io`) each account is a site of its own.
- **The clock of a live DASH stream.** A live DASH stream's manifest may
  name time servers, and the DASH library asks them for the time. Its
  built-in fallback (`time.akamai.com`), which it asked when a manifest named
  none or none of them answered, is switched off (since 2026-11-17): then the
  clock comes from the `Date` of the manifest's own response, or from your
  computer.
- **Firefox VPN.** Firefox's built-in VPN routes a page's requests through
  Mozilla's proxy, but not an add-on's. When a page's requests went that way
  and you allow the optional `proxy` permission, the add-on sends its own
  requests for that page's video through the same proxy, so the site sees
  the same address it saw from the page. While that page uses the VPN, the
  player's other requests, such as a subtitle search, go through it too, and
  so can the settings page's to the same server, such as a subtitle sign-in. To
  notice the VPN going on or off under a video, it has the page start a
  request to a made-up address every few seconds and cancels it inside
  Firefox: it is never sent.
  Without that permission the add-on does not use the VPN: its requests go
  over your own connection, and it does not ask the page to load a refused
  file for it while the VPN carries that page.

The signed release (the `.xpi`) has the add-on's own update checker removed
at build time, so it does not contact anything on startup either. Firefox
itself checks for updates through the release's `update_url`, as for any
self-hosted add-on. (The unsigned development zip keeps the checker: when
its options page opens, at most every 12 hours, it reads this repository's
`package.json` from `raw.githubusercontent.com`.)

## Subtitle search (OpenSubtitles)

The player can search OpenSubtitles for subtitles. Only when you search, it
sends what you typed into the search (title, language, year, season,
episode) to `api.opensubtitles.com`, and when you pick a result, downloads
that file from it. Nothing is sent to OpenSubtitles unless you search.

Signing in is optional: it raises OpenSubtitles' daily download limit. When you
sign in on the options page ("OpenSubtitles account"), Firefox first asks
whether the add-on may send your sign-in to OpenSubtitles; only if you allow
it, your username and password go to `api.opensubtitles.com`. The add-on
keeps your username and the token OpenSubtitles returns in
`browser.storage.local` on this computer, never in a settings file or the cloud
copy, and sends the token only to OpenSubtitles' API: with each subtitle you
download, and to show how many downloads you have left when the options page is
open. OpenSubtitles ends a sign-in after 24 hours.

The password is not stored, unless you tick "Stay signed in". Then the add-on
keeps it with the token, in the same place (not encrypted, like any add-on's
data in your Firefox profile), and sends it only to OpenSubtitles' API, to sign
you in again when the sign-in has ended. If OpenSubtitles no longer accepts it
(you changed it on their site), the add-on deletes it with the sign-in.

"Sign out" deletes all of it, ends the sign-in at OpenSubtitles, and gives the
permission back. The permission also goes back when a sign-in fails or ends by
itself (when it ends in a player inside a web page, which cannot give it back:
the next time the options page opens): it stands only while you are signed in.
Firefox shows it in `about:addons` as sharing authentication information with
the add-on's developers; it goes only to OpenSubtitles, never to FastStream's
developers. If
you withdraw the permission there, the add-on deletes the sign-in too and sends
nothing more.

## Reporting a problem or an error

Two buttons open a new GitHub issue for this project in a tab, filled in
for you:

- "Report" beside a red message about the video: the message, the host and
  path of the page you are on, the host the video comes from, where in the
  video you were, a short log of what happened to it (played, paused, which
  requests failed and how), the playback settings you changed, the add-on's
  version and your browser's user-agent string. No other part of an address
  is in it. The log is kept in memory only, for the video in that tab, and is
  gone with it.
- The report button of an error dialog in the player: the add-on's version,
  the error message and its stack trace, with the add-on's per-profile
  address removed.

Without your click, nothing leaves the player. The click opens GitHub's form
with the text in its address, so GitHub receives it then; it is posted only
when you submit it there, after reading and editing it. GitHub issues are
public.

## The mpv helper (optional)

If you install the mpv helper and turn MPV mode on, the add-on hands a
stream to that helper on your own computer: the stream URL, its `Referer`,
`Origin` and `User-Agent` headers, the address and title of the page you were
on, and subtitles: when you send it from the player, the subtitles it shows
(and where you were in the video); otherwise the page's own subtitles, which
the add-on fetches from where the page gets them, as the player would.
The helper passes them to mpv. None of it leaves your computer on the way.
Apart from those subtitles, which it saves for mpv in your temporary folder
(removed after a day), the helper writes nothing to disk unless you turn its
log on (`README-MPV.md`).

## Permissions, and why each is needed

| Permission | Why |
|---|---|
| `storage` | Saves your settings locally, and in `storage.sync` only when you click "Export to cloud" (see above). |
| `unlimitedStorage` | Lets the add-on keep a long video on your disk while you watch it (predownload), up to the size you set in its settings; without it Firefox allows an add-on 10 GB. The video is deleted when the player closes. Firefox shows no prompt for this permission. |
| `tabs` | Lets the player know which tab a video belongs to, so it can attach to the right one. |
| `webRequest`, `declarativeNetRequest` | Reads and adjusts request headers for the video streams you play. Some hosts serve media only with particular `Referer`/`Origin` headers, or with the headers of the page's own request; without this the video will not load. Cookies go only to the site they were sent to (see "Network requests"). |
| `downloads` | Saves a video or subtitle file when *you* click download. Nothing is downloaded without your action. |
| `nativeMessaging` | Only for the optional mpv mode: talks to the mpv helper on your own computer (see "The mpv helper" above). Unused unless you install the helper and turn MPV mode on. |
| `cookies` | Only to read the container ID (`cookieStoreId`) of the tab you started from, so that a download opened from a Firefox Container tab stays in that same container. The add-on never reads or writes a cookie through this permission. |
| `menus` | FastStream's items in the right-click menu of web pages: play the page's video in FastStream or MPV, or open a link in a new tab with FastStream or MPV on. The menu reads nothing of the page but the link you clicked on. |
| `contextualIdentities` | Only in the unsigned development zip, not in the signed release. Nothing uses it today: upstream added it for container downloads, waiting for a Firefox API that does not exist yet (Mozilla bug 1917842). |
| `proxy` (optional) | Your switch for Firefox's VPN: without it the add-on never uses the VPN. The player asks for it only when a video from a page whose requests go through the VPN does not play without it, and it is only granted if you allow it. Used only for the add-on's own requests, never for a page's (see "Network requests"). |
| `authenticationInfo` (optional data permission) | Asked for only when you sign in to OpenSubtitles on the options page, and only granted if you allow it. Lets the add-on send your OpenSubtitles username and password when you sign in (and, with "Stay signed in", when it signs you in again after 24 hours), and the sign-in token after that, to OpenSubtitles' API (see "Subtitle search"). Withdrawn by "Sign out", or by you in `about:addons`. |
| `<all_urls>` | FastStream is a general-purpose video player - it cannot know in advance which site you will play a video on. It activates on a page only when you invoke it or when a supported video is detected. |

## What this build does not include

FastStream ships without YouTube support (removed entirely, not merely
disabled - see `docs/vendored-libraries.md`), so there is no sandboxed
script evaluation of any kind.

## Third-party code

The add-on bundles well-known open-source media libraries (hls.js, dash.js,
mp4box, Mediabunny and others). None of them are configured to report
telemetry. Their exact upstream versions, and every modification made to
them, are documented in `docs/vendored-libraries.md` and reproducible from
the `patches/` directory in the source repository.

## Contact

Issues and questions: https://github.com/Nawid3333/FastStream/issues
