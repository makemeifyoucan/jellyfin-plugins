# Web Client Fixes: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Waiting for the next release

- **Weak ETag for the edited page** (done, not released): commit `e8de701` on `claude/gracious-bohr-d3ivra` makes the
  edited `index.html`'s ETag weak (`W/"wcf-…"`), as DogEar's is, since Jellyfin's compression sends its Brotli, gzip
  and plain copies under the same tag. It isn't on `main`: merge that branch, or cherry-pick the commit, into the next
  release's branch, then remove this item.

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
