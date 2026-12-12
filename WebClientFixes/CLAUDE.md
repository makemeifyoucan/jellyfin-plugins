# Web Client Fixes: notes for Claude sessions

The repository's `CLAUDE.md` applies in full; its *Changing a plugin's code* says how every plugin's code is changed
(one kind of change per commit, a fix's steps, proving a reorganization, organization, when to do what). This file adds
Web Client Fixes' own parts.

## A fix's parts

- **Its parts:** an entry in `Fixes.cs` (id, name, log wording, switch, how it's checked, what one look settles), its
  switch in `PluginConfiguration`, a section in `Web/fixes.js` in the settings page's order ending with
  `FIXES['<id>']`, a row in README's table and a bullet under *Checking*, and tests in `tests/js/fixes.test.js` for the
  fix, check and watch modes.
- **Its check** says "clean" only when the situation came up and Jellyfin handled it, and "bug" only when the bug
  happened; when it can't tell, it says nothing. A check that would mistake a Jellyfin fix for the bug is retired by
  hand (`FixedIn`).
- **Its wrappers** of a method go through `chainMethod` (or `beforeMethod`, `afterMethod` and `onPlay`, which use it),
  so a method is wrapped once however many fixes step into it; a few older wrappers of a method only one fix steps into
  go straight through `keepMarks`, and move onto `chainMethod` when a second fix steps in. A few shared functions
  (`Events.trigger`, `fetch`, the query client's `invalidateQueries`) have one wrapper with a table of the fixes that
  want each call instead (`onTrigger`, `wrapFetch`, `onInvalidate`), which stay as they are; `onXhrOpen` keeps such a
  table on one `beforeMethod` wrap of `XMLHttpRequest`'s `open()`. Every wrapper goes through `keepMarks`, which keeps
  another plugin's marks on the function it wraps and counts Web Client Fixes' own wraps for the wrapper guard (below).
- **Tests on the old code:** save the old script with `git show
  HEAD:WebClientFixes/Jellyfin.Plugin.WebClientFixes/Web/fixes.js > <scratch>/old.js`, then run
  `WCF_SCRIPT=<scratch>/old.js node WebClientFixes/tests/js/fixes.test.js`. Each new test should fail there; the same
  for a review's fixes. For the server tests, run the new test in a worktree at the parent commit, with only the test
  file brought over.
- **Live** (root fix step 5): each of the fix's modes, on, checking, watching and off (where the bug shows). Keep the
  script in the scratchpad.
- **Its ledger entry** (root *The bug ledger*): `chosen` while the fix is under way; a `web-<slug>` entry is folded
  into `fix-<id>`.

The changelog line gives the script's size as devices get it (stripped by `StripComments` in `Api/FixesController.cs`,
then Brotli), to the nearest KB: the server tests print it on every build.

## Web Client Fixes' code

- `Web/fixes.js` is one script on purpose: each device makes one cached request, and the server strips its comments.
  Its header gives the layout: set-up; shared helpers; one section per fix in the settings page's order, each ending
  with `FIXES['<id>']`; the start. Keep the header in step with the sections (README points to it rather than listing
  them). `tests/js/fixes.test.js` has a section per fix in the same order, which a set-up check holds it to, and the
  fixtures two sections use in its shared helpers.
- `Fixes.cs` lists every fix once; the switches, the server log, the settings page and retirement read it.
- C#: `Retirement/` holds the checks after upgrades, `Api/` the endpoints and the counts, `Web/` the page injection and
  the fixes' parts on the server.

## The guards

These are the root `CLAUDE.md`'s *Scripts every device loads* budgets for `fixes.js`: its size (the server tests: 60 KB
with Brotli), its start-up time (the shared `tools/live-start.js` with `WebClientFixes/tools/live-start-init.js`, in a
real Jellyfin) and its wraps, each function once and the fixes in each chain counted (the browser tests); its README's
*Build and test* has the details. When one fails, make the change cheaper first. A new wrap, or a fix joining a chain,
in the recorded list raises that budget: only on purpose, and say why in the commit.

## Review levels

On top of the root `CLAUDE.md`'s list, these take an `xhigh` review: `keepMarks` and the shared hooks (`chainMethod`,
`beforeMethod`, `afterMethod`, `onPlay`, `onTrigger`, `wrapFetch`, `onInvalidate`, `onXhrOpen`, `wrapGetter`), the fixes
on the playback path (`stale-player`, `stream-*`, `next-stop`, `early-tracks`, `wake-audio`, `audio-*`), the reports and
their counts (`report`, `FixLog`, `applied.json`), and the server's index injection and request filters (`Web/`).

## When to do what

- **When a live check is due** (root *When to do what*), inside the lock with Web Client Fixes alone (root *The lock*):
  `tools/live-pages.js`, and when `fixes.js` changed the start-up check, `node tools/live-start.js --plugin
  WebClientFixes --script WebClientFixes/fixes.js --budget 80,25 --android --init-module
  WebClientFixes/tools/live-start-init.js`.
- **Before a release:** README *Releasing*, every step. The final check runs the new fixes' live scripts,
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
- DogEar's live check (`DogEar/tools/live-player.js`) needs Long Book, Live Book and Multi Book in the live server's
  library: `./tools/live-media.py --sets books` makes them (README at the repository root).

## Agents

Most of Web Client Fixes is one file, so its lanes are an exception to the root's *Lanes only where files don't
overlap*: parallel fix agents each take one fix's section of `fixes.js` and of `tests/js/fixes.test.js`, nothing else.
The conversation writes the parts every fix touches (`Fixes.cs`, `PluginConfiguration`, README's table and *Checking*,
the shared helpers) itself, before or after the agents, and cherry-picks their commits.
