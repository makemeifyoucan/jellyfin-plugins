# Home Load Probe: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds Home Load Probe's own parts.

## Checking it

- `tests/Tests` references the plugin DLL in `bin/Release`, and only `build.sh` rebuilds it: a bare `dotnet run` there
  tests the last build.
- `tools/live-pages.js` checks the settings page only. After a change to `Web/probe.js` or `Web/ProbeInjection.cs`, also
  measure one load in the same live run. It needs home rows (`./tools/live-media.py --sets movies`), **Clear** pressed
  and the probe switched on. Reload the home screen and stay on it until its "Home loaded in" note shows: the settings
  page then lists that one load. Switch the probe off again, since the live server keeps its settings between runs.

## A test on the old code

Both suites test the plugin beside them, so a new test runs on an older commit in a worktree:

1. Make the worktree at that commit (`git worktree add <dir> <commit>`, then
   `ln -s <main checkout>/node_modules <dir>/node_modules`).
2. Copy the test file into it, and for `tests/js/page.test.js`, `tools/checks.js` too when the commit's is older.
3. Run it there: `node HomeLoadProbe/tests/js/page.test.js`, or for the C# suite `./build.sh --plugin HomeLoadProbe`.

## Its code

- `Web/ProbeInjection.cs` edits `index.html` as Jellyfin serves it, and `Web/probe.js` runs before jellyfin-web's own
  scripts: a mistake in either can keep every device from opening Jellyfin. With the probe off, the page passes through
  untouched.
- `Web/probe.js` measures only: it wraps nothing and changes nothing on the page but the optional note.
