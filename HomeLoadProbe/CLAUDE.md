# Home Load Probe: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds Home Load Probe's own parts.

## Checking it

- `tests/Tests` references the plugin DLL in `bin/Release`, and only `build.sh` rebuilds it: a bare `dotnet run` there
  tests the last build.
- The probe is off by default, and `tools/live-pages.js` (the settings page) doesn't switch it on. After a change to
  `Web/probe.js` or `Web/ProbeInjection.cs`, also check a measured load, in the same live run: tick **Measure home
  screen loading on every device** and Save, reload the home screen, and see its measurement on the settings page.

## A test on the old code

Both suites test the plugin beside them. To run a new test on an older commit:

1. Make a worktree at that commit (`git worktree add <dir> <commit>`, then
   `ln -s <main checkout>/node_modules <dir>/node_modules`).
2. Copy the test file into it, and for `tests/js/page.test.js`, `tools/checks.js` too when the commit's is older.
3. Run it there: `node HomeLoadProbe/tests/js/page.test.js`, or for the C# suite `./build.sh --plugin HomeLoadProbe`,
   which builds the old plugin first.

## Its code

- `Web/ProbeInjection.cs` edits `index.html` as Jellyfin serves it, and `Web/probe.js` runs before jellyfin-web's own
  scripts: a mistake in either can keep every device from opening Jellyfin. With the probe off, the page passes through
  untouched.
- `Web/probe.js` measures only: it wraps nothing and changes nothing on the page but the optional note.
