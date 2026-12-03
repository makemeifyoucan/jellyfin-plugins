# Web Client Fixes: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Waiting for the next release

Two commits on `claude/gracious-bohr-d3ivra` are done but not on `main`. Merge that branch into the next release's
branch (or cherry-pick both commits), then remove this section.

- **Weak ETag for the edited page** (`e8de701`): the edited `index.html`'s ETag is weak (`W/"wcf-…"`), as DogEar's
  is, since Jellyfin's compression sends its Brotli, gzip and plain copies under the same tag.
- **A steadier settings-page check** (`7aa54b0`, `tools/live-pages.js`): after signing in, it waits for the home
  screen's `/UserViews` request to finish. Leaving the home screen while that request runs made about one run in four
  fail with jellyfin-web's own "Uncaught CancelledError" (its library menu doesn't catch the cancelled request).

## Waiting on a device

The six fixes added on 2026-12-03 were checked in a real Jellyfin 12.4 with Chromium emulating the devices. Three of
them still need the real thing before a release says they work:

- **app-autoplay** (Android app): the first item plays without a second tap.
- **app-bitrate** (Android app, quality *Auto*): ExoPlayer is asked for 120 Mbps instead of 1.5 Mbps.
- **mouse-cursor** (Android with a mouse, or a touchscreen laptop): the pointer shows the desktop controls.

## Checks that can't see an app-side fix

- The home-refresh and app-fullscreen checks look for the bug in jellyfin-web. If a later Android app fixes it on its
  side, they can't tell and keep the fix on. Harmless (the fix just repeats what the app already did), so it waits
  until an app version actually does this (S).

## Ideas

- Subtitles in picture-in-picture (`jellyfin-web #2480`, `#7444`): the browser's PiP window shows only the video, so
  the web player's subtitles disappear. A fix would draw them into a text track the browser renders itself. Check how
  much of jellyfin-web's subtitle code that would mean first (M).

## Upstream

- A jellyfin-web patch that sets the Media Session position state (lock screens and media widgets) is drafted, with
  tests, but not sent: in Chromium the position already shows without it. Send it only with a before/after from a real
  device (iPhone Safari's lock screen, or Firefox on GNOME/KDE).
