# Web Client Fixes: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds Web Client Fixes' own parts.

## A fix's parts

- **Its parts:** README *Adding a fix for a new Jellyfin bug*, steps 2 to 4 (`Fixes.cs`, the switch, its file in
  `Web/fixes/`, the tests for the fix, check and watch modes), plus a row in README's table and a bullet under *After
  a Jellyfin upgrade* ("What counts, for each fix").
- **Its check** says "clean" only when the situation came up and Jellyfin handled it, and "bug" only when the bug
  happened; when it can't tell, it says nothing. A check that would mistake a Jellyfin fix for the bug is retired by
  hand (`FixedIn`).
- **Its wrappers** all go through `keepMarks`, which keeps another plugin's marks on the function it wraps and counts
  Web Client Fixes' own wraps for the wrapper guard (below). A function is wrapped once however many fixes step into it:
  - a method through `chainMethod` (or `beforeMethod`, `afterMethod` and `onPlay`, which use it). A few older wrappers
    of a method only one fix steps into use `keepMarks` alone: move one onto `chainMethod` when a second fix steps in;
  - `Events.trigger`, `fetch`, the query client's `invalidateQueries` and `XMLHttpRequest`'s `open()` through the table
    each has of the fixes that want its calls (`onTrigger`, `wrapFetch`, `onInvalidate`, `onXhrOpen`).
- **Tests on the old code:** save the old script, its parts in place, with `node tools/join.js
  WebClientFixes/Jellyfin.Plugin.WebClientFixes/Web/fixes.js HEAD > <scratch>/old.js`, then run
  `WCF_SCRIPT=<scratch>/old.js node WebClientFixes/tests/js/fixes.test.js`. Each new test should fail there; the same
  for a review's fixes. For the server tests, run the new test in a worktree at the parent commit, with only the test
  file brought over.
- **Live** (root fix step 5): each of the fix's modes, on, checking, watching and off (where the bug shows). Keep the
  script in the scratchpad.
- **Its ledger entry** (root *The bug ledger*): `chosen` while the fix is under way; a `web-<slug>` entry is folded
  into `fix-<id>`.

The changelog line gives the script's size as devices get it (stripped by the build, then
Brotli), to the nearest KB: the server tests print it on every build.

## Web Client Fixes' code

- `Web/fixes.js` reaches devices as one script on purpose: each makes one cached request. It is written in parts (root
  README *A script in parts*): a file per fix in `Web/fixes/`, what the fixes share in `Web/fixes/shared/`. They are all
  in one function, so a name declared in one is every other's too: a helper two fixes use goes in `shared/`.
  `tests/js/fixes.test.js` has a section per fix in the same order, which a set-up check holds it to, and the fixtures
  two sections use in its shared helpers.
- `Fixes.cs` lists every fix once; the switches, the server log, the settings page and retirement read it.
- C#: `Retirement/` holds the checks after upgrades, `Api/` the endpoints and the counts, `Web/` the page injection and
  the fixes' parts on the server.

## The guards

The root's *Scripts every device loads* budgets for `fixes.js`: its size, its start-up time and its wraps. README *Build
and test* has the numbers and what each checks. When one fails, make the change cheaper first. A new wrap, or a fix
joining a chain, in the recorded list raises that budget: only on purpose, and say why in the commit.

## When to do what

- **When a live check is due** (root *When to do what*), inside the lock with Web Client Fixes alone (root *The lock*):
  `tools/live-pages.js`, and when `fixes.js` changed the start-up check, `node tools/live-start.js --plugin
  WebClientFixes --script WebClientFixes/fixes.js --budget 80,25 --android --init-module
  WebClientFixes/tools/live-start-init.js`.
- **Before a release:** root README *Releasing*, every step. The final check runs the new fixes' live scripts,
  `tools/live-pages.js`, the start-up check (with `--together`) and DogEar's `live-player.js` with every plugin
  installed.
- **Upstream items** (Plugin TODOs of kind `upstream`): once checked against a new Jellyfin release, not again for
  72 hours.

## Things that have cost time

- `tests/Tests` references the plugin DLL in `bin/Release`, and only `build.sh` rebuilds it: a bare `dotnet run` there
  tests the last build. Use `./build.sh --plugin WebClientFixes`.
- jsdom fires `DOMContentLoaded` within a microtask after the tests' `setup` returns: a hook meant to run later in the
  page goes in `setup`'s `opts.after`.
- jsdom's `isTrusted` can't tell the fix's own copy of an event from the user's: keep a list of what the fix sent.
- A test's window closes when its block ends, and a timer or request the script left can still run after that: code
  that runs then must not reach for `document`.
- The query cache in the browser tests is TanStack Query's own (`jellyfinQueries`), a copy per page running on the
  page's clock and timers: a test that sets the page's `Date.now` sets the cache's too, and a failed fetch is retried
  twice, a second and then two apart, as jellyfin-web's client does. Where the retries aren't the point, give the
  query `retry: false`.
- DogEar's live check (`DogEar/tools/live-player.js`) needs Long Book, Live Book, Multi Book and Test Album in the live
  server's libraries: `./tools/live-media.py --sets books,music` makes them (root README *Checking the plugins in a real
  Jellyfin*).

## Agents

Parallel fix agents each take one fix: its file, `Web/fixes/<id>.js`, and its section of `tests/js/fixes.test.js`, an
exception to the root's *Lanes only where files don't overlap* as every fix's tests are in that one file. The
conversation writes the parts every fix touches (`Fixes.cs`, `PluginConfiguration`, `Web/fixes.js`, `Web/fixes/shared/`,
the tests' shared helpers, README's table and its *After a Jellyfin upgrade*) itself, before or after the agents, and
cherry-picks their commits.
