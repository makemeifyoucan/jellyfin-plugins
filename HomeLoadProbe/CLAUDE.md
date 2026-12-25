# Home Load Probe: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds Home Load Probe's own parts.

## Checking it

- `tools/live-pages.js` checks the settings page only. After a change to `Web/probe.js` or `Web/ProbeInjection.cs`, also
  measure one load in the same live run. It needs home rows (`./tools/live-media.py --sets movies`), **Clear** pressed
  and the probe switched on. Reload the home screen and stay on it until its "Home loaded in" note shows: the settings
  page then lists that one load. Switch the probe off again, since the live server keeps its settings between runs.

## Its code

- `Web/ProbeInjection.cs` edits `index.html` as Jellyfin serves it, and `Web/probe.js` runs before jellyfin-web's own
  scripts: a mistake in either can keep every device from opening Jellyfin. With the probe off, the page passes through
  untouched.
- `Web/probe.js` measures only: it wraps nothing and changes nothing on the page but the optional note.
