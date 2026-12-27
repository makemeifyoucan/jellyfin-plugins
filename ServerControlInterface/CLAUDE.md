# Server Control Interface: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds Server Control Interface's own parts.

## Checking it

- Live checks, with the plugin alone: this plugin's README *Build* has the whole run as one command, under the lock, in
  the right order. Both `tools/live-start.js` runs in it are due when sci.js changed.
- `ServerControlInterface/tools/live-two-copies.sh` starts its own server with two copies of the plugin installed, and
  takes the lock itself.

## A test on the old code

As the root's *Common commands* says. The C# suite also loads `tests/js/same-code.js`, `tools/strip.js`,
`tools/check-served.js` and `tools/check-organization.js`.

## Tests on a virtual clock

The JS suites but `two-copies.test.js` (it waits on real processes) run on the shared virtual clock: read the header of
`tools/virtual-clock.js` before you write a timing test. `sci.test.js` requires it first, before jsdom, and `pages.js`
does for the page suites.
- Wait for the page time the code needs: a margin for a busy machine buys nothing. A check that something did *not*
  happen still waits past the timer that would do it.
- `new Date()` stays on real time, and page time runs minutes ahead of it: a time the page or a check compares with
  `Date.now()` comes from `Date.now()` (`pages.js`'s `nowUtc()`).
- Run new timing tests under each of its switches too (`VCLOCK_FLIP=1`, `VCLOCK_LATE=5`, `VCLOCK_JITTER=3`,
  `VCLOCK_CPU=2`).

## Its code

- C#: a type per file (the root's rule), but the types of one JSON shape (an answer the API sends, or a file the plugin
  stores) share a file named after the shape's root, so the whole shape reads in one place
  (`Health/HealthReport.cs`, say). A type that two shapes hold (`MaintenanceLine`) has a file of its own.
- `Web/sci.js` opens with a map of its sections and the dialog's sub-sections: keep it in step with the headers.
- The browser functions sci.js wraps are in its *wraps* section, each wrapped once, and the other sections add
  handlers to its tables (`REQUEST_HANDLERS`, `SOCKET_HANDLERS`). A section adds a handler there; it never wraps a
  function itself.

## Budgets (sci.js, loaded by every device)

- **Size:** 24 KB as devices get it, stripped by the build and then Brotli (`ScriptBudgetKb` in
  `tests/Tests/Program.cs`). Every build prints it on the C# suite's last line, and
  `ServerControlInterface/tools/live-pages.js` checks what a real Jellyfin sends against it. A change to the stripping
  rule (`tools/strip.js`) goes through an `all-` item.
- **Wraps:** XMLHttpRequest's `open` and `send`, `fetch`, `WebSocket` (`WRAPS` in `tests/js/sci.test.js`). Every test
  window, as it closes, fails on any other change to the page's shared objects (`surfacesOf` lists them), besides the
  script's own global.
- **Start-up:** 25 ms on first visits and 10 ms on reloads. Whenever sci.js changes, run it with this plugin alone, as
  the server is and with maintenance mode on, the slower path (this plugin's README *Build* has both commands); in the
  final check before a release, with `--together`.

## Agents

- Agent lanes split by file: the C#, `Web/sci.js`, and the pages (`Configuration/*.html`). Two lanes in one file: no.
