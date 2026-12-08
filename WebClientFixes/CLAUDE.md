# Web Client Fixes: notes for Claude sessions

The repository's `CLAUDE.md` applies in full (one plugin per conversation, the WCF Bug Ledger, Plugin TODOs, releasing);
this file adds how Web Client Fixes' conversation changes Web Client Fixes' code.

## One kind of change per commit

- **Reorganize:** where code sits, comments, unused usings, layout. Nothing else, and proven (below) rather than read.
- **Simplify:** the same behaviour from different code. The test that pins the path down comes first, in a commit of its
  own that passes on the old code; then the simplify, with the test still passing. Never inside a reorganize commit.
- **Fix** (a Jellyfin bug worked around, or a bug in Web Client Fixes itself): the steps below.
- **Review fixes:** one commit for a review's findings. A new behaviour the review leads to gets a commit of its own.
- **Release:** version and changelog, then the manifest, as README *Releasing* says.

The commit message says why, what was checked live (alone, with every plugin) and what still needs a device.

## A new fix

1. **Look it up** in the ledger first (repository `CLAUDE.md`): by issue, then the whole collection for the symptom.
   Skip a `rejected` bug unless something changed, and say what.
2. **See the bug** before writing the fix: in jellyfin-web's code (`../jellyfin/jellyfin-web`, the file and line go in
   the section's comment) and live in Jellyfin 12.4 with the fix's switch off, Web Client Fixes alone.
3. **Its parts:** an entry in `Fixes.cs` (id, name, log wording, switch, how it's checked, what one look settles), its
   switch in `PluginConfiguration`, a section in `Web/fixes.js` in the settings page's order ending with
   `FIXES['<id>']`, a row in README's table and a bullet under *Checking*, and tests in `tests/js/fixes.test.js` for the
   fix, check and watch modes.
4. **Jellyfin's own players and elements only.** Leave other plugins' players alone and never look for another plugin.
   A wrapper passes the call on to whatever it found and keeps the marks on it (`keepMarks`); either plugin can load
   first.
5. **Its check** says "clean" only when the situation came up and Jellyfin handled it, and "bug" only when the bug
   happened; when it can't tell, it says nothing. A check that would mistake a Jellyfin fix for the bug is retired by
   hand (`FixedIn`).
6. **Its tests fail without it.** Run the suite on the code before the fix: save the old script with `git show
   HEAD:WebClientFixes/Jellyfin.Plugin.WebClientFixes/Web/fixes.js > <scratch>/old.js`, then run
   `WCF_SCRIPT=<scratch>/old.js node WebClientFixes/tests/js/fixes.test.js`. Each new test should fail there. Do the
   same for a review's fixes.
7. **Live,** with Web Client Fixes alone: the fix on, checking, watching, and off (where the bug shows). Keep the script
   in the scratchpad and say in the commit what it covered.
8. **Record it:** the ledger entry (`chosen`, then `fixed` with `fix` and `since` at the release, a `web-<slug>` entry
   folded into `fix-<id>`), a `release` item in Plugin TODOs, a `device` item for what only a device can show, and a
   `dogear-` copy only when the bug also hits books in DogEar's player or pages.
9. **Sibling sweep:** search `fixes.js` and the C# for the same mistake before closing it.

The changelog line gives the script's size as devices get it (stripped by `StripComments` in `Api/FixesController.cs`,
then Brotli), to the nearest KB: the server tests print it on every build, and fail past the 60 KB budget.

## Proving a reorganization

- **`Web/fixes.js`:** `NODE_PATH=/opt/node-tools/node_modules node DogEar/tools/check-moves.js <old.js> <new.js>`
  (run DogEar's tool, never edit it): the same statements in the same order in every scope; function declarations may
  move within their scope. Plugin TODO `all-move-check-tool` proposes a shared copy in `tools/`.
- **`tests/js/*.test.js`:** the checker can't look inside the tests' `(async () => { … })()` wrapper, so a move there
  reads as different. Compare the statements as a multiset, or read the diff.
- **The C#:** build `git archive` copies of both versions without a PDB (`-p:DebugType=none`); the DLL must come out
  byte-identical when only usings, comments or layout changed (moving members changes it). The shipped DLL can't show
  this: it carries its PDB's id, which changes with any edit to the source, so `build.sh` then reports the released
  version `CHANGED`, as after any other change.
- List each proven pure-move commit in the root `.git-blame-ignore-revs` under `# Web Client Fixes: <subject>` once
  that file is on `main` (Plugin TODOs `all-blame-ignore-revs` and `wcf-blame-ignore-d5e6730`). Only commits whose
  every file was checked or read.

## Organization and readability

- `Web/fixes.js` is one script on purpose: each device makes one cached request, and the server strips its comments.
  Its header gives the layout: set-up; shared helpers; one section per fix in the settings page's order, each ending
  with `FIXES['<id>']`; the start. Keep the header, and README's paragraph that starts "The code:", in step with the
  sections.
- A helper two sections use goes in the shared helpers; code one fix uses stays in its section.
- `Fixes.cs` lists every fix once; the switches, the server log, the settings page and retirement read it.
- C#: a type per file, except small types only one other type uses. `Retirement/` holds the checks after upgrades,
  `Api/` the endpoints and the counts, `Web/` the page injection and the fixes' parts on the server.
- Comments say why (a Jellyfin bug, with its file and line, or its issue in a code span); names say what.
- The build stays at 0 warnings. Unused usings are warnings (IDE0005, `.editorconfig` beside the project): removing
  some can make others unneeded, so build again until none is left.
- After a rename or a move, search the open Plugin TODOs items and the ledger for the old names, and update them.

## Things that have cost time

- `tests/Tests` references the plugin DLL in `bin/Release`, and only `build.sh` rebuilds it: a bare `dotnet run` there
  tests the last build. Use `./build.sh --plugin WebClientFixes`.
- jsdom fires `DOMContentLoaded` within a microtask after the tests' `setup` returns: a hook meant to run later in the
  page goes in `setup`'s `opts.after`.
- jsdom's `isTrusted` can't tell the fix's own copy of an event from the user's: keep a list of what the fix sent.
- Many device tests are timing-based: suites run through the lock (repository `CLAUDE.md`), never beside another build.
- DogEar's live check (`DogEar/tools/live-player.js`) needs Long Book (two 165 s files), Live Book (one file with
  chapters) and Multi Book (three files) in the live server's library; a new container may lack the last two. Make them
  with `ffmpeg` (Live Book's chapters from an ffmetadata file, a plain chapter title for the last one) and scan the
  library (`POST /Library/Refresh`).

## When to do what

- **Every change:** `./build.sh --plugin WebClientFixes`; the live check alone when `fixes.js`, the settings page or the
  page injection changed (`tools/live-pages.js`, and `WebClientFixes/tools/live-start.js` for `fixes.js`).
- **The guards** (README *Build and test*): the script's size, its start-up time and its wrappers of functions
  jellyfin-web calls often. When one fails, make the change cheaper first; raise a budget, or add a wrap to the
  recorded list, only on purpose, saying why in the commit.
- **Every batch of fixes:** `/simplify`, then `/code-review`, on the batch's diff (simplify first, so the review sees
  the final code). Another round only when the last one found more than nits.
- **Before a release:** README *Releasing*, every step; the final check runs the new fixes' live scripts,
  `tools/live-pages.js`, `WebClientFixes/tools/live-start.js` and DogEar's `live-player.js` with every plugin
  installed.
- **Upstream items** (Plugin TODOs of kind `upstream`): once checked against a new Jellyfin release, not again for
  72 hours.

## Agents

- Lanes only where the files don't overlap. Most of Web Client Fixes is one file, so parallel fix agents each take one
  fix's section, in worktrees of their own, and the conversation merges them. Two agents changing the shared helpers at
  once: no. Steps that depend on each other, or a check a few commands can do: no agent.
- Each writing agent in its own worktree (`isolation: worktree`; it needs `ln -s <main checkout>/node_modules
  node_modules` for the JS tests). It commits and doesn't push; the conversation stacks the commits with cherry-pick.
- Review angles run in parallel, read only, without building.
- The brief: the goal, the diff saved to a file, what is ruled out, whether it may write, and what to return (file,
  line, the failure or the cost, whether behaviour stays exactly the same). For an independent read, leave your own
  conclusion out.
- An agent's build and suites go through the lock. Its "all pass" isn't the check: the conversation builds, tests and
  runs the live checks on the stacked result itself.
- Three or four agents at a time; under ten. Once their commits are in (`git cherry HEAD <branch>` shows each as `-`),
  remove the worktrees and their branches.
