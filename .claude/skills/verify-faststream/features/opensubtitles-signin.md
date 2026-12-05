# OpenSubtitles sign-in

In the settings, a user signs in to their OpenSubtitles account to get its download limit (20 a day for a
free account instead of the guest limit). Firefox asks for the "authentication information" data
permission in that click; it stands only while signed in, and switching it off in about:addons signs the
user out.

## Sub-features

- `os-signin`: the click asks for the permission, sends the password once, and keeps only the token.
- `os-signout`: signing out ends the sign-in and gives the permission back.
- `os-refused`: a refused sign-in gives the permission back.
- `os-stay`: "Stay signed in" keeps the password (to sign in again after 24 h) until sign-out.
- `os-withdrawn`: a permission withdrawn in about:addons makes the background forget the account.
- `os-framed`: the settings framed in a player in a page send the user to the settings page.

## How to get to it (user POV)

- Options > Subtitles > "OpenSubtitles.com account": username, password, "Stay signed in", Sign in / Sign out.
- about:addons > FastStream > Permissions and data: "Share authentication information with extension developer".

## Driving it with wdio

Preconditions:

- The doctor passes. Nothing else is running an e2e suite.
- OpenSubtitles' API is stubbed in the page by the spec. Nothing leaves the machine, and no account is needed.

- **All of it.** `node_modules/.bin/wdio run tests/e2e/wdio.extension.conf.mjs --spec
  tests/e2e/ext-specs/opensubtitles-signin.e2e.mjs`. Proof: the six tests named after the sub-features pass.
- **Evidence.** The run's log.

## Gotchas

- The real service is checked weekly by `tools/opensubtitles-live-check.mjs` (a workflow with secrets), not
  here. Never type a real password into a verification run.
- The profile turns off the permission doorhanger (`extensions.webextOptionalPermissionPrompts`), so the
  request is granted in the click; it still needs a real click (Firefox refuses one outside a user action).
