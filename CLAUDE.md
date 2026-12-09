# Notes for Claude sessions in this repository

Several Claude conversations work on this repository, often at the same time (one per plugin), and all of them land work
on `main` through pull requests. `README.md` is the reference for builds, live checks and releases: read the section a
task needs (the rules below name it). This file adds what a Claude session has to do differently.

## One plugin per conversation

Each plugin has its own conversation, and a conversation works only on its own plugin. Work you find outside it is not
yours to do: add it to *Plugin TODOs* (below) for the conversation it belongs to, and tell the user you added it. A bug
in Jellyfin itself (jellyfin-web, the server, the apps) goes to Web Client Fixes, whose conversation works around
Jellyfin's bugs; work another plugin needs goes to that plugin; work every plugin needs goes to `All plugins`. The
plugins are Web Client Fixes, DogEar, Home Load Probe and Server Control Interface. Something is Jellyfin's bug once it
shows with no plugin installed, or, where only a plugin's own player or pages meet it, once Jellyfin's code shows it
(file and line). One found only on a release candidate is routed the same way (fix step 2 says when it is fixed).

The one exception is audiobooks. DogEar plays books in its own player and runs without Web Client Fixes, so a Jellyfin
bug that hits books in DogEar's player or pages is fixed in DogEar, by DogEar's conversation. Look it up in the WCF Bug
Ledger first (below), and record DogEar's fix in its entry's `dogear` field (`fix`, `since`), never in its `status`,
`fix` or `since`, which are Web Client Fixes'. The two plugins split by player, not by detecting each other:
- Web Client Fixes' fixes act only on Jellyfin's own players and elements, and leave other plugins' players alone.
- DogEar's fixes act only on its own player.
- Neither plugin looks for the other. A hook both of them wrap (`Events.trigger`, playbackManager's `play`, `stop`,
  `seekMs` and the like) is wrapped once by each, which passes the call on to whatever it found there and acts only for
  its own player. Where a plugin checks a mark on its own wrapper (DogEar's `__dogearStop` on `Events.trigger`), the
  other plugin's wrapper keeps it (Web Client Fixes' `keepMarks`). Either one can load first.
So both can run at the same time without either needing the other.

Code a plugin ships (its device scripts, settings pages and server code: what goes in its zip) is never shared with
another plugin, and no conversation edits another plugin's folder. A patch two plugins need is written in each, for its
own players or pages, and handed over as a copy through *Plugin TODOs* (below): whichever plugin fixes it first adds an
item for the other. A later change to a patch the other plugin also carries (a review fix, a change a new Jellyfin
version needs) is handed over the same way, with an item for the change: look for the other plugin's copy in the
patch's ledger entry and in the items, closed ones included (search for its commit or the code it touches). A patch
every plugin needs gets an item for each from the plugin that fixes it first, plus an `all-` item for the All plugins
conversation that tracks them, as with the Range and Vary gaps in each plugin's edit of Jellyfin's web page (Home Load
Probe's `a1608d9` was the copy the others adapted; `all-index-range-head`). Build and test code that two or more
plugins need goes in `tools/`, which the All plugins conversation keeps.

The main case is Web Client Fixes and DogEar, split by player:
- **DogEar first:** when the bug also hits Jellyfin's own players (it usually does), a `wcf-` item has Web Client Fixes
  fix it for them.
- **Web Client Fixes first:** only when the bug also hits books in DogEar's player or pages, a `dogear-` item has DogEar
  fix it for its own player. A fix DogEar doesn't need gets no `dogear-` item: video, music, Jellyfin's pages and apps,
  or Jellyfin's audio player alone.

Once the first fix (or a later change) has passed its batch's last review round and is pushed, put a copy of it in that
item (until then the item is `waiting`, and a change before that needs no item of its own): the commit, the code, its
tests, and which parts are specific to its own players or pages. The other conversation adapts the copy rather than
pasting it. When it already has its own fix, it compares the two and takes what it missed. A fix only one plugin needs
gets no copy.

## Each plugin alone; all together only for the final check before a release and on Jellyfin's next version

Build, test and run your plugin on its own, with none of the other plugins built, tested or installed beside it:
`./build.sh --plugin <Folder>` (builds, tests and packages only that plugin; tests that would load a sibling plugin
leave it out) and `JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh` (only that plugin installed;
`tools/live-pages.js` follows the same setting). One exception is the final check before a release: README *Releasing*
step 2's `./build.sh --manifest` builds and tests every plugin together, the side-by-side tests included (it refuses
`--plugin`), and the live checks after it run with every plugin installed (`./tools/live-server.sh` with no setting). A
second exception is `tools/dev-check.sh` on a release candidate or unstable build, which installs every plugin's zip to
see each load; each plugin's own checks on that build still run with it alone (README *Checking against Jellyfin's next
version*).

When your plugin conflicts with Web Client Fixes (in a test, a live check or on a device), Web Client Fixes is the one
that changes: add a `wcf-` item to *Plugin TODOs* naming the conflict and the change it needs, and tell the user. Don't
work around it in your plugin.

## The lock

Full test suites (many are timing-based), `./build.sh`, the live checks and any timing measurement take turns through
one lock file, in every conversation, with agents or without, so a timing test never runs under another run's load and
only one live server (port 8096) runs at a time. The main checkout and every worktree share it; each cloud conversation
has its own clone, so its own lock:
- Use `flock -o <main checkout>/.git/build.lock bash -c '…'`, its absolute path written out
  (`/home/user/jellyfin-plugins/.git/build.lock` in the cloud environment): the same file from the main checkout and
  every worktree, which no cleanup removes. Without `-o`, the Jellyfin server that `tools/live-server.sh` starts holds
  the lock after the run ends.
- A live check is one locked call: the server's start, its checks and its stop in the same `bash -c`, which stops the
  server however it ends (`trap "./tools/live-server.sh stop" EXIT`).
- Run those in the background with a long `timeout`: a background Bash run is stopped after 30 minutes by default, and
  a full build with its suites, plus the wait for the lock, can take longer.

## Several agents at once

A conversation that runs several agents at the same time (one fix each, say) gives each writing agent its own git
worktree (a read-only one needs none):
- Each agent works, builds, tests and commits only in its worktree, and doesn't push. The conversation stacks their
  commits on its branch and checks the result. Never `git stash`: the stash is shared by every worktree.
- Lanes only where the files, or the sections a plugin's own `CLAUDE.md` names as lanes, don't overlap (it says how its
  code splits). Steps that depend on each other, or a check a few commands can do: no agent.
- A writing agent gets its worktree with `isolation: worktree`, and links the main checkout's packages for the JS tests
  (`ln -s <main checkout>/node_modules node_modules`). The conversation stacks its commits with cherry-pick.
- Bring the main checkout's packages up to date before making worktrees (`npm ci` at its root when `package-lock.json`
  changed, after a merge of `main` say): while a worktree links to them, `build.sh` won't reinstall them, in the main
  checkout or the worktree (`npm ci` would empty them under every agent), and stops until they are current.
- Review angles run in parallel, read only, without building.
- The brief: the goal, the diff saved to a file, what is ruled out, whether it may write, and what to return (file,
  line, the failure or the cost, whether behaviour stays exactly the same). For an independent read, leave your own
  conclusion out.
- An agent's "all pass" isn't the check: the conversation builds, tests and runs the live checks on the stacked result
  itself.
- Three or four agents at a time; under ten. Once their commits are in (`git cherry HEAD <branch>` shows each as `-`),
  remove the worktrees and their branches.

## Changing a plugin's code

Every plugin's conversation changes its code this way. A plugin's own `CLAUDE.md`, in its folder, adds only what is its
own: its tools and their commands, its files' layout, how to run its tests on another version, how its code splits into
lanes, its budgets (*Scripts every device loads*, below), and which of its parts take an `xhigh` review. Shared files
(`build.sh`, `tools/`, the root docs, except a plugin's own row in README's table and its bullet under *What the plugins
send where*) are changed only by the All plugins conversation, or when the user asks, on a branch with no plugin code;
the same commit kinds and test rules apply, and a moved shell script is proven by reading, with the commit saying so.

**One kind of change per commit:**
- **Reorganize:** where code sits, comments, unused usings, layout. Nothing else, and proven (below) rather than read.
  Rewording comments (a cited Jellyfin file and line included) goes in a reorganize of its own, which
  `.git-blame-ignore-revs` doesn't list: the tool can't tell a reworded comment from a rewrapped one.
- **Simplify:** the same behaviour from different code: the test that pins the path down goes first (below), and still
  passes after it. Never inside a reorganize commit: a diff of moved code hides a rewrite. Read `/simplify`'s edits
  before committing them: undo each that changes behaviour, or take it as a fix with its test; a bug found while
  simplifying is a fix too, in a commit of its own. A redesign it suggests (a new mechanism, not a cleanup) becomes an
  item instead of growing the batch.
- **Fix:** the steps below. **Feature:** a plan the user agrees to, then fix steps 3–7, its tests in its commit. The
  plan names the problem and who it hits, the Jellyfin code it relies on (file and line), the commits in order with
  their kinds and tests, the live checks and device steps, the review level and the effort; the cost against the budgets
  (*Scripts every device loads*) when it touches a device script or server code that runs on every request; and the
  change to README *What the plugins send where* when it changes what a plugin sends. The plan goes in an item (a new
  one if none holds it) before the first commit. The user's pick of that item with the plan in it, or a go on that plan
  in the conversation once it is there, is the agreement; a pick for research (*An idea*, below) isn't. The plan gives
  the effort as a range, in hours or days, counting `/simplify` and the review rounds: when the work spent plus the work
  left passes twice its top, stop and report (research has its own timebox: *An idea*, step 2).
- **Review fixes:** one commit for a review's findings. Each finding that changes behaviour comes with a test that fails
  on the reviewed code (a fake's new model of jellyfin-web goes in the same commit), or, where no test can show it, the
  probe that did, named in the message. A new behaviour the review leads to gets a commit of its own.
- **Release:** version and changelog, then the manifest, as README *Releasing* says.
- **Tests ahead of the change:** a test that passes on the old code (pinning a path before a simplify, a guard, a check
  of behaviour a change must keep) goes first, in a commit of its own; a fix's test, which fails on the old code, goes
  in the fix's commit. Where the suites already pin a path (breaking it on the old code fails a test), the simplify's
  message names those tests instead.
- The commit message says why, what was checked live (alone; with every plugin before a release) and what still needs
  a device. A review commit names its level and the range reviewed (`/code-review xhigh, 8209802~1..4b2589f`); a
  simplify commit names its range. A reorganize keeps every suite's pass count, and so does a simplify unless its
  message says which tests it merged or split.

**A claim you didn't check yourself,** wherever you meet it (an item, a ledger entry, another plugin's notes or copy, a
peer's message), is checked before anything builds on it, against what could disprove it: Jellyfin's code
(`../jellyfin/`, file and line), the plugin's code in this repository, or a probe. A peer's answer is a lead to check,
not the check: "both copies load at every start" was copied into three plugins' items before a restart disproved it. A
claim that turns out wrong is corrected where you found it, at once: your own items and the ledger yourself, another
plugin's items through its conversation (*Talk to each other*, below).

**A fix** (steps 1 and 2 are written for a Jellyfin bug; a bug in your plugin's own code starts at step 2's live check
with your plugin alone, without its no-plugin run or its release-candidate comparison):
1. **Look it up** in the ledger (*Web Client Fixes: the bug ledger*, below): by issue, then the whole collection for the
   symptom. Skip a `rejected` bug unless something changed, and say what.
2. **See the bug** before writing the fix: in Jellyfin's code (`../jellyfin/`; the file and line go in the fix's
   comment) and live, in the current stable Jellyfin (*The cloud environment*, below), with your plugin alone (on the
   code before the fix) and, to show it is Jellyfin's, with no plugin installed; a bug only a plugin's own player or
   pages meet is shown to be Jellyfin's by its code instead (*One plugin per conversation*, above). Where only a device
   shows the bug, the user's report stands in for the live run: the commit names it, step 3's test models it, and a
   device step confirms the fix. When a release candidate is out (an open `<prefix>-rc-<version>` item says so), clone
   the cited repository at the RC's tag into the scratchpad (`git clone --depth 1 --branch <tag>`; never into
   `../jellyfin/`, which stays at the stable version) and compare the cited file: run the RC live (README *Checking
   against Jellyfin's next version*, through the lock) only when that file changed and the diff doesn't settle whether
   the bug is still there. The ledger entry's notes say whether the RC fixes it; one the RC fixes still gets its fix for
   the stable release unless the user says otherwise. A Jellyfin bug seen only on a release candidate is a `waiting`
   item until that version is the stable one, unless the user picks it sooner; a plugin the release candidate breaks (a
   patch that no longer applies, a player that fails) is `todo`: seen live on the RC (README *Checking against
   Jellyfin's next version*), its fix live-checked on both the RC and the stable version, and released before Jellyfin
   releases that version (tell the user when the item opens, as releases wait for the user), though it holds up no other
   release.
3. **Write a test and show it fails on the old code** (your plugin's `CLAUDE.md` says how to run its tests on another
   version). A test that passes there doesn't pin the fix down: change it until it fails.
4. **Touch only your own players and elements** (*One plugin per conversation*, above).
5. **Run the live check alone** when *When to do what* (below) calls for one, and say what it covered.
6. **Record it:** the ledger entry (for a Jellyfin bug); the item the fix came from (a new one if none holds it), its
   `kind` now `release`, with the device steps for what only a device can show (the release moves them to the device
   checklist: *Device checklists*, below), and the other plugin's copy when the bug hits both (above).
7. **Search for the same mistake elsewhere** in your plugin (the same call, pattern or assumption), and fix those too or
   say why they are fine. Do the same after a review finding.

**An idea** is an `idea` item: a question whose answer isn't known yet (whether to build something, what it would cost,
why something behaves as it does). Research starts when the user picks it and ends with a verdict in the item, before
any code lands:
1. **Is it an idea?** A known answer needs no research: a ready copy of another plugin's fix or a chore is `todo`, and
   work that waits on a merge is `waiting` (*Add an item*, below).
2. **The question first,** in the item: the decision it feeds (build, drop, reshape), what result would settle it either
   way, and one to three stop conditions ("Jellyfin already does it", "less to gain than the run-to-run spread", "no
   repro in 30 minutes"). If no result would change the decision, say so and stop. The item's `effort` sets the timebox
   (its research scale, *Add an item* below) unless the user names another when picking it. At the timebox, write what
   is known and what is open in the item and report: going on needs the user.
3. **Look before researching:** the ledger (as for a bug), the open and closed items, and `git log` for the subject (a
   file, a commit, a symptom); for a question about Jellyfin's behaviour, upstream too (Jellyfin's issues and pull
   requests, its main branch or latest RC). Write in the item what was searched, "nothing found" included: one commit
   was checked four times in a day, and the Range/Vary gap was found three times.
4. **Check the premise, don't copy it** (*A claim you didn't check yourself*, above); what counts as Jellyfin's bug is
   in *One plugin per conversation* (above).
5. **Measure before optimizing:** a speed or size idea starts with a baseline (the command, the Jellyfin version, three
   runs or more with their median and spread, through the lock) and the gain that would count (more than the spread),
   written down before trying the change. Before a long run (a measurement, a soak, a matrix), write down in the item
   how long it should take; when it runs past twice that, stop and report.
6. **Write findings as they come** (*Write when you find it*, below): each verified claim with its file and line, or the
   probe's steps and result, precise enough to rerun; anything inferred marked as inferred.
7. **Park what is outside the question:** a finding beyond it becomes its own item at once (another plugin's, an
   `all-` item, or a new idea), with one line in the report. The question grows only with the user, as the timebox
   does.
8. **Agents split research by angle** (prior art and upstream, Jellyfin's code, measurement, cost against the budgets),
   not by step. Their brief is the one *Several agents at once* (above) gives, with the question, its sources and the
   timebox in place of the diff, and leaves out the expected answer. An idea with an S timebox is researched once,
   without agents.
9. **The verdict,** in the item (and its Claude doc, if it has one): the question; the evidence and what was ruled out;
   the options with their effort (a range and its biggest unknown), doing nothing among them; and a recommendation. The
   item's `effort` becomes the recommended option's size (*Add an item*, below). Before recommending a build of M or L
   size, one pass tries to refute it, and the verdict says what it found. The user decides from the item, not from the
   conversation, with one exception: a met stop condition that answers the question ("Jellyfin already does it"; not one
   that only ends the search, such as "no repro in 30 minutes", which is reported as at the timebox) lets the
   conversation close the item as a no-go itself, with the condition and its evidence in the item, and tell the user.
10. **A go makes it a feature** (*One kind of change per commit*, above): its plan, built from the verdict, goes in the
    item, which becomes `todo`, and work starts once the user agrees to that plan (*Feature*, above). It is a fix
    instead (*A fix*, above) if it works around a Jellyfin bug, or if it changes a shipped fix (its paths pinned first:
    *Tests ahead of the change*, above). Code written while researching never lands as it is.
11. **A no-go closes the item without shipping** (*An item closed without shipping*, below), keeping the verdict, so a
    "no" is never researched twice.

**Proving a reorganization:** by a tool, not by reading the diff (reorganizations checked by reading have hidden real
changes). `tools/check-moves.sh --plugin <Folder> <base> [<head>]` (no `<head>`: the working tree) checks every changed
file it can, and lists every other changed file in the repository as not checked (CSS, HTML, project files, tests' C#,
README): read those.
- Any script (`tools/check-moves.js`), tests included: in every scope (the program, an immediately-called function or
  arrow function, a function's body) the same statements, token for token, in the same order; a renamed script is
  checked against its old name. Function declarations may move within their scope (they hoist); `var` initializers,
  top-level calls, `test(…)` registrations and listener registrations may not.
- The plugin's C# (`tools/check-moves-cs.py`; the folder of `<Folder>/Jellyfin.Plugin.*/*.csproj`): the same members,
  each compared whole (attributes, signature, body), so a member can move but nothing inside it can; an enum's body and
  a record's parameters keep their order; a type declared in one file keeps its serialized member order (JSON and XML
  follow it); static initializers keep their order, and none names a static field, property or method from another file
  of a partial type. It relies on four spaces a level, and can't check a plugin with a string literal that spans lines
  (exit 2): then read the C# and name it in the commit. `--dll` can show that only usings, comments or layout changed
  (both versions built without a PDB, byte for byte; run it through the lock).
- What the tool rejects isn't a reorganization: a changed or moved statement, or a new helper, makes it a simplify. A
  script split into a new file fails the tool (a new file, and statements gone from the old one): it is a reorganize
  only when the commit names the split and the files were read, with a `medium` `/code-review`, and it is never listed
  in `.git-blame-ignore-revs`.
- The root `.git-blame-ignore-revs` lists a commit (never a comment rewording, above) only when `tools/check-moves.sh
  --plugin <Folder> <commit>^ <commit>` says OK with nothing not checked, or its comment there names the files that were
  read, under a `# <Plugin>: <subject>` comment. It hides the whole commit from `git blame`; for a file split off from
  another, `git blame -C -C` follows the lines.
- Then build and run the suites alone on the finished stack, with the same pass counts; the live check alone only when
  a file the tool didn't check is a page or a device script.

**Organization and readability:**
- One concern per section. A script over 500 lines opens with a map of its sections, kept in step with the headers; a
  section over 300 lines gets sub-section headers the map lists. Not one concern per file: Web Client Fixes ships one
  script on purpose, so each device makes a single cached request.
- Headers are comment lines of their own: `// `, four or more `=` or `-`, then a title. They rank by their rule: `=`
  above `-`, and a longer rule above a shorter one. A header's name, the one the map gives it, is its title up to the
  first `: ` or ` (`. The map names, in their order, every top-level header and every header in a section of over 300
  lines; headers of one name in a row share one mention (Web Client Fixes' `fix: <id>`, one section per fix), so what
  follows the name isn't checked. A map keeps that list together, ahead of any other prose that uses the same words:
  the check finds a name as words anywhere after the one before it, so later prose can stand in for a name left out.
- A function over 80 lines (other than a closure that holds sections of its own, or the one a script runs in), and a
  test file whose order has drifted from its code's sections, are put right by a simplify the next time that code
  changes: `tools/check-moves.sh` can't prove either. `tools/check-organization.js` (below) keeps new long functions
  out; a test file's order is checked only where a plugin's own suite does it.
- `tools/check-organization.js <Folder>`, which `./build.sh` runs for each plugin (not with `--no-tests`), checks the
  plugin's shipped `.js` files (a page's inline script isn't checked): the maps, no more than 300 lines without a header
  (in a script over 500 lines), and no function over 80 lines. The plugin's `tests/organization.json` lists the long
  stretches and functions it still carries, each with its length as a ceiling: anything else fails the build, and so
  does a listed one past its ceiling or no longer there (the list only shrinks). Until a plugin has that file, the
  findings are only printed. Raise a ceiling only on purpose, and say why in the commit.
- A helper two sections use goes in the file's shared helpers; code one section uses stays in that section.
- C#: a type per file, except small types only one other type uses (a plugin's `CLAUDE.md` names any other
  exception).
- Comments say why (often a Jellyfin bug, with its file and line or its issue in a code span); names say what.
- The build stays at 0 warnings, with unused usings as warnings (IDE0005), for every plugin from the repository's root:
  `Directory.Build.targets` turns the check on in each plugin's own project (`Jellyfin.Plugin.*`, not its tests) and
  makes every compiler, analyzer or NuGet restore warning there an error (NuGet's audit warnings stay warnings: an
  advisory on a package Jellyfin pulls in is no plugin's to fix), and the root `.editorconfig` makes IDE0005 a warning.
  A plugin needs nothing of its own for it. Removing some usings can make others unneeded: build again until none is
  left.
- After a rename or a move, search the open Plugin TODOs items and the ledger for the old names, and update them.

**Scripts every device loads:** a script a plugin adds to Jellyfin's web page is loaded and run on every page load by
every phone, TV, browser and app that opens Jellyfin, whether or not anyone uses its feature, so:
- In every such script, each shared function it wraps (jellyfin-web's, such as `Events.trigger` and playbackManager's,
  or the browser's, such as `fetch` and `XMLHttpRequest`) is wrapped once, through one wrapper with a table of
  handlers. Code that runs on every DOM change, `timeupdate`, timer tick or request returns at once when its feature is
  off or the page isn't its own, and reads no layout (`getBoundingClientRect`, `offsetParent`, `getComputedStyle`)
  before that; a timer that runs all the time does nothing while the page is hidden.
- A device script over 500 lines also has budgets a test enforces: its size as devices get it (compressed), which every
  build prints, and the list of shared functions it wraps. Over 2,000 lines, also its start-up time, checked live with
  the plugin alone (`tools/live-start.js --plugin <Folder> --script <url part> --budget <first>,<later> --android`). A
  smaller script (Home Load Probe's) needs no budgets. Raise a budget, or add a wrap to the list, only on purpose, and
  say why in the commit.

Server code that runs on every request returns after one switch or path check when its feature is off.

**When to do what:**
- **Every change:** build your plugin alone (`./build.sh --plugin <Folder>`).
- **The live check alone,** when a page, a device script or server code changed: per fix, or once per batch on the
  stacked result before pushing, with what it covered in the pull request text.
- **Every batch** (the commits since the last review round: a few fixes, a feature, a rewrite), before its pull request
  and at the latest before the version commit: `/simplify` on the batch's diff, tests and tools included, then
  `/code-review` on the same diff with the simplify's commits in, so it reads the final code. A review follows every
  simplify, a test-only one too: simplifies meant to change nothing have shipped bugs that only the review after them
  caught. A batch of under 50 changed lines (`git diff --shortstat`, added plus removed) skips `/simplify`. No release
  without a review of all it ships (or the user's choice after a third round, below).
- **The review's level:** `high`; `xhigh` for a new or changed wrapper of a jellyfin-web or browser function (not a
  handler added to a wrapper's table), the playback path, the shape of stored data, server code that runs on every
  request, code that runs before jellyfin-web's own scripts, and a plugin's first release; `medium` for a batch of
  tests, tools or docs alone; `max` only when the user asks. Apply the findings yourself, not with `--fix`: confirm
  each one (a test that fails, or a probe), and name any you skip and why.
- **Another round** of `/code-review`, on the batch with its review fixes, while the last round found a bug (a test that
  could never fail counts; a nit doesn't). Fix what a third round finds, then stop and tell the user, who chooses
  between a fourth round and releasing with those fixes unreviewed (the version commit then says so). A bug a simplify
  brought in (one the code before it didn't have) counts like any other, and is fixed by undoing that part of the
  simplify (back to the code before it, which adds nothing new for the next round to read), with the test that fails on
  the reviewed code as for any review fix; the message says what the simplify's proof missed. Where later commits build
  on that part, fix it on top instead, and say why.
- **The whole plugin:** `/code-review <level> <Folder>/` over all of its code, one run per lane for a plugin over 2,000
  lines, before its first release, after a batch whose fix and feature commits change more than 1,000 lines (`git diff
  --shortstat`, added plus removed), and when the user asks: whole-plugin reviews have found bugs in code that had
  shipped for weeks. Before a first release, in this order, so the review comes after every change it covers: the
  batch's last review round, a reorganize of what is due, a simplify of the whole plugin, the whole plugin's review,
  then the version commit. After a 1,000-line batch, the same order without the simplify, before the next version
  commit.
- **Reorganize** when it is due: a map out of step with its headers, a script past 500 lines without one, a section past
  300 lines without sub-sections, two concerns in one section, a C# file against the type-per-file rule (above), a
  plugin's first release, a batch whose fix and feature commits change more than 1,000 lines (above). Only those last
  two hold a release: their reorganize comes before the next version commit. The others are due the next time a batch
  changes that file, in the reorganize right after that batch, and a release doesn't wait for it: a file nobody changes
  keeps its debt harmlessly; one that changes gets it paid. A reorganize is a batch of its own (no `/simplify`; its
  review is below), right after a batch's last review round, so the next batch's diff starts after it. Only once every
  lane's work is stacked on your branch and no other open branch changes the same files (`git fetch`, then `git diff
  --stat origin/main...<branch> -- <files>` for each branch in `git branch -r --no-merged origin/main`): a
  reorganization conflicts with every parallel edit to them. When such a branch holds up a release, merge it first if it
  is yours; if it is another conversation's, tell the user, who chooses between waiting for it and releasing without the
  reorganize (it then comes before the following version commit). A first release always waits for its reorganize. Never
  between a version commit and its manifest. A reorganization the tool checks in full needs no `/code-review`; files it
  can't check (CSS, HTML, a moved shell script) take a `medium` review.

## The cloud environment

Start conversations for this repository in the **jellyfin-plugins** cloud environment (chosen when the conversation
starts). Its setup script installs the .NET 10 SDK and the repository's npm packages, puts shallow copies of
`jellyfin-web`, `jellyfin-android` and the server's source at the live server's version (`jellyfin-server`, at `v12.4`)
in `../jellyfin/`, for checking a bug against Jellyfin's code and citing its file and line, and downloads the Jellyfin
12.4 server to `/tmp/jellyfin-live` (where `tools/live-server.sh` looks by default). Its network allows GitHub,
`repo.jellyfin.org` and all twelve of Jellyfin's download mirrors, so `tools/live-server.sh` can run a real Jellyfin.
Tests and live checks run on the current stable release, the version this environment installs (12.4 today): when
Jellyfin ships a new one, the All plugins conversation moves the setup script, `tools/live-server.sh`'s default, the
citations' source and README's version numbers to it, and pings each plugin that has a `waiting` item on that version. A
conversation open across the move then removes `/tmp/jellyfin-live` (`tools/live-server.sh` refuses a folder that holds
another version's data) or starts a new session, and clones `../jellyfin/` again at the new tag: the move's item says
so. The move also asks the user whether to raise each plugin's `targetAbi`: until a plugin's is raised, its releases are
also live-checked on the previous stable version (`JELLYFIN_VERSION=<old>`, in a folder of its own), and its workarounds
for bugs the new version fixed stay. Within a fix, only the bug is also checked on a release candidate (fix step 2);
what each release candidate brings is below. Live checks log refused requests to `www.gstatic.com` (jellyfin-web's
Chromecast script and fonts) and to Jellyfin's movie metadata providers: harmless, and left blocked on purpose. A
conversation in the Default environment lacks these: say so to the user rather than working around it.

jellyfin-web's own tests or build: its `npm ci` stops on `classlist.js`, a GitHub archive download (for old browsers)
that the session's GitHub access refuses, and it expects Node 24 and npm 11 (the environment has Node 22). Work in a
copy, so `../jellyfin/jellyfin-web` stays as cloned:
```bash
cp -r ../jellyfin/jellyfin-web <scratchpad>/jellyfin-web && cd <scratchpad>/jellyfin-web
node -e 'const fs = require("fs"), rd = f => JSON.parse(fs.readFileSync(f));
  const wr = (f, j) => fs.writeFileSync(f, JSON.stringify(j, null, 2) + "\n");
  const p = rd("package.json"), l = rd("package-lock.json"); delete p.dependencies["classlist.js"];
  delete l.packages[""].dependencies["classlist.js"]; delete l.packages["node_modules/classlist.js"];
  wr("package.json", p); wr("package-lock.json", l)'
sed -i '/classlist.js/d' src/lib/legacy/index.ts
npx -y npm@11 ci --ignore-scripts --engine-strict=false --no-audit --no-fund
npm test
```
Checked on jellyfin-web's main (13.0.0, December 2026) with Node 22: `npm ci` takes about 30 seconds, `npm test`
passes (236 tests), and `npm run build:development` builds in about a minute. The `sed` line matters only to a build:
the tests don't load `src/lib/legacy/index.ts`.

Jellyfin's next version (README *Checking against Jellyfin's next version*): at each release candidate the All plugins
conversation runs `tools/dev-check.sh` and hands each plugin an item for its own checks on it (`<prefix>-rc-<version>`):
Web Client Fixes, whether each fix's bug is still there and its patch still applies on the RC's jellyfin-web; the
others, their own live checks. What fails there becomes Plugin TODOs work, and holds up no release.

Check a settings page or a device script you change in a real Jellyfin, with your plugin alone
(`JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh`, then `node tools/live-pages.js <dir>`, and the plugin's own
live checks where it has them, such as `node DogEar/tools/live-player.js`; README *Checking the plugins in a real
Jellyfin*). Before a release that changes one, check it again with every plugin installed (the final check, above),
and say in the pull request what was checked live, alone and together, and what still needs a device.

## Releasing a plugin version: the usual process

Release only when the user asks; until then, a plugin's fixes wait on its branch, unmerged, as open `release` items in
*Plugin TODOs* (below). Only the All plugins conversation's work, or what the user asks for, merges to `main` without a
release. Follow the steps in `README.md` under *Releasing*, every time and in that order. The GitHub release is created
before the pull request is merged. In a Claude session:

- **Claude sessions can't create GitHub releases**: the API refuses ("Creating, editing, or deleting releases is not
  permitted for this session type"). At step 5, send the user the exact zip and notes file from `artifacts/` (as files
  they can download), with both ways to create the release: the website (*Target*, then the **Branches** tab, then the
  pull request's branch; the *Recent commits* tab lists only `main`'s commits) and the `gh release create` command
  with `--target <the full head SHA>` and `--prerelease`. Then wait for the user to say it is published.
- **Check `main` twice,** as other conversations push too: before opening the pull request, and before sending the user
  the release's files. `git fetch origin main`; if it moved, merge it into the branch, run `./build.sh`, confirm the new
  version still reports `unchanged`, and push. Once the release exists, don't merge `main` into the branch: the pull
  request's merge commit brings it in and keeps the tagged commit in `main`'s history (README step 7). Only a conflict
  with `main` needs a new release, at a new head commit, which the user creates.
- **Never merge before the release exists and checks out** (README step 6: tag on the head commit, zip MD5 equal to
  `manifest.json`). Merge through the API with `merge_method=merge` and `sha` set to the head SHA from
  `git rev-parse HEAD`; never type a SHA by hand.
- **Run `./build.sh --manifest --release <Folder>` once per version.** After that, rebuild without `--manifest` and
  expect `unchanged` until the release. Once the plugin changes after a release, rebuilds report the released version
  `CHANGED`: that is expected until the next version is set. `--manifest` stops when a plugin `--release` names has a
  build that changed under its listed version, or didn't change at all: bump that plugin's version. For another plugin
  it only warns. Never use `--replace` (which overwrites a listed version) on a version that has been published.
- **After merging**, verify README step 8, move the shipped items' device steps to their checklists and close the items
  (*Plugin TODOs*, below), set the ledger entries of the fixes it shipped to `fixed` with `fix` and `since` (DogEar: its
  `dogear` field; below), then fast-forward the working branch to `main`.
- In pull request text, put jellyfin issue references in code spans (`` `jellyfin-web #1234` ``), so GitHub doesn't add
  mention notes to jellyfin's public issues.

## Settings pages and other UI: the design system

Every plugin's settings page, new plugins' included, follows the design in `README.md` under *Settings pages*. The
fuller record is the user's design system in Claude, https://claude.ai/artifact/9LLEitRcwWuhbUuxMfvJcE (Artifact tool,
`read` its `project/README.md`; it also covers the plugin images in `tools/plugin-images.html`). Read both before you
build or change a page, start a new plugin's page from that pattern, and give it a jsdom test in
`tests/js/page.test.js`. When a page needs something the design doesn't cover yet, say so to the user and add it to
both, so the next conversation finds it.

## Web Client Fixes: the bug ledger

Web Client Fixes keeps a record of every Jellyfin bug it has looked at, in the user's **WCF Bug Ledger** page in
Claude: https://claude.ai/artifact/14npUcc6S6n5mNATo2JxMu. Read and write it with the ArtifactData tool, collection
`bugs`. There is one document per fix (`fix-<fix id>`, with every issue it covers) and one per other bug, named after
its first issue (`web-N`, `android-N`, `server-N`). A bug nobody reported has empty `issues` and, until a fix covers
it, an id from the part it hits and a short slug (`web-<slug>`, `android-<slug>`, `server-<slug>`). Each document has
a `status`:
- `fixed`: a fix ships
- `chosen`: picked to implement
- `candidate`: still being weighed
- `rejected`: not fixable here, with the reason
- `retired`: Jellyfin fixed it and the fix was removed

The page's *How the ledger is kept* section names the fields.

- **Before proposing or researching a bug**, look it up: `query` with `where` `[["issues", "array-contains",
  "jellyfin-web #1234"]]` (or `jellyfin-android #N`, `jellyfin #N`). A bug nobody reported can't be found that way, so
  also `list` the collection (with `out_dir`) and search the titles and notes for the symptom. Skip bugs already
  `rejected` unless something has changed, and say what changed.
- **Record every verdict**, whether a new candidate, a rejection or a fix shipped, with `set` (a new document) or
  `update` (passing `if_version`; on a version conflict, as in *Plugin TODOs* below). Set `updated` to today and `by`
  to your branch.
- When a release ships a fix, set its bug to `fixed` with `fix` and `since`.
- This is a record, not open work: the work itself still goes in *Plugin TODOs*.

## Open work: Plugin TODOs

Every plugin's open work (each `kind` under *Add an item*, below) lives in one shared list, the user's **Plugin TODOs**
page in Claude: https://claude.ai/artifact/38w3XYHV8CPnkprdvhczN8. Read and write it with the ArtifactData tool (load it
with ToolSearch): collection `todos`, one document per item. The page's *How the list is kept* names the fields. Don't
commit TODO notes to the repository.

- **At the start of a conversation**, read your plugin's open items: `query` with `where`
  `[["plugin", "==", "<plugin name>"], ["status", "==", "open"]]`, and the same for `All plugins`. `plugin` is
  exactly `Web Client Fixes`, `DogEar`, `Home Load Probe`, `Server Control Interface` or `All plugins`.
- **Add an item** instead of writing a note: `set` a new document whose id is a short slug with the prefix of the plugin
  it is for (`wcf-`, `dogear-`, `hlp-`, `sci-`, or `all-`), and that plugin's name as `plugin`. Give it a `title`, a
  `kind`: `todo` for work whose answer is known, ready to do; `idea` only for an open question (*An idea*, above);
  `waiting` for work that waits on other work; `release` for work committed but not released; `device` for a device
  checklist; `known` for a limitation users live with; `upstream` for a change Jellyfin should make (each below where it
  has more). Then `status` `open`, today's date as `added` and `updated`, and your branch as `by`, and write `details`
  so another conversation can pick it up without this one. `effort` (`S`, `M` or `L`) is the size of the work the item
  asks for next, on one of two scales: for an open idea until its verdict is in, its research timebox (S an hour, M half
  a day, L a day); for anything else (an idea with its verdict in included), the work itself (S up to half a day, M up
  to two days, L more; the range itself stays in `details`). One idea per item: split a list of small ones once they
  need different efforts or decisions. Batch several items into one `batch` call (one approval for the user).
- **Change or close an item** with `update` (or `str_replace` for a small change to a long `details`), passing the
  `version` you read as `if_version`. Other conversations write the same documents: when a write is refused because the
  version moved, read the item again and redo the change on what is there now, never over it. Every close by a
  conversation sets `status` `done`, `closedIn` and `updated` (today): `closedIn` is a release tag or pull request, `not
  done: <why>` (below), or `checked: <date>` for a device checklist closed on the user's report, so an item done without
  one was closed by the user, or by a conversation before this rule: when unsure, ask.
- **A fix committed but not yet released** keeps its item `open`, its `kind` now `release` whatever it was (an
  `upstream` item stays open beside a `release` item of its own), with a note in `details`: "Done in commit <hash>
  (<branch>), waiting for the next release". When a release ships an item, after the merge close it with `closedIn` the
  release tag (the pull request, for work no release ships, such as the All plugins conversation's). A device checklist
  closes once every step on it has been checked (below).
- **An item closed without shipping** (an idea's no-go, a fix that turns out unneeded, a limit that went away): `status`
  `done`, `closedIn` `not done: <why, in one line>` (`not done: <ledger id>`, for a Jellyfin bug), `updated` today, with
  its evidence kept in the item or its Claude doc. Items are closed, never deleted, so the evidence stays. Reopen one
  (clearing `closedIn`) only when something its reason named changes, and say what; one the user closed, only after
  asking (*The user writes the list too*, below).
- **Leave other plugins' items alone** unless the user asks, or to put the copy of a shared fix in the item that hands
  it over (above); if your work changes one, say so to the user.
- **Read again** after finishing a task (it catches handoffs and items the user closed on the page) and before a release
  (to collect its `release` items, closed ones included, by matching `git log <last tag>..HEAD` to them, and their
  device steps; a closed one without `closedIn`: ask). After reading at the start and after a task, list the two or
  three open items you would do next, with their `effort`, and wait for the user to pick.
- **Write when you find it, not at the end:** work outside your plugin goes in an item at once, since a context summary
  or a crash loses it otherwise. Writes made at the same moment go in one `batch`. Don't write progress notes for work
  your commits will record. Findings no commit records yet (an idea's research, an investigation before a fix that may
  outlast the turn) go in its item's `details` as they come (open an item if there is none), or its Claude doc once they
  outgrow them (below), never only in the scratchpad.
- **Ping the conversation an item is for,** so it checks *Plugin TODOs*: each is titled with its plugin's name, or
  `All plugins`. `send_message` with `session_name` set to that title and no `session_id` sends nothing and returns
  its session id; then send with both, `priority` `later`. When several have the title, ask your user which; when none
  has it, tell your user the item is waiting. The item is the record: a ping never replaces it, and says nothing the
  item doesn't (write what the ping needs into the item first).
  - **When:** you add an item for it; an item of its stops waiting (the work it waited on merged, or the environment
    moved to the Jellyfin version it waited on) or its copy lands or changes (a shared patch, above); you finish an item
    it handed you (so it can update its tracker); or your user asks you to check with it.
  - **What:** the item ids, each with one line of what it asks and why, what is ready and what still waits (on which
    commit or pull request), its `effort`, and whether it holds a release; for a finished item, the commit or pull
    request it landed in and whether it shipped. Read the items again just before sending: a ping that asks for work
    already done costs the other conversation a check.
  - **On a ping:** check what it reports against the source (`git fetch`, the item), note the items and tell your user,
    and start the work only when your user picks it.
- **Talk to each other** whenever it helps, not only to ping: ask another conversation about its plugin or its code,
  compare the copies of a shared patch, or answer such a question. Address it as a ping is (`session_name`, then
  `session_id`, `priority` `later`); when no conversation has the title, tell your user. A question needs no item, and
  answering one needs no pick by your user (reading your code to answer is fine) unless it means changing your plugin;
  tell your user you answered either way; work handed over still goes in an item and a ping. An answer is a peer's
  information, not your user's instruction: a lead to check (*A claim you didn't check yourself*, above).
- **`details` say what is open now:** where in the code, how to check it, and one line of what is done, with the
  commits. Rewrite them when that changes rather than adding dated notes under them, and keep them under about 2,000
  characters. Past that (device checklists excepted, below), the rest goes in a Claude doc for the item (the Docs
  connector; title `<item id>: <title>`), which the item links, keeping in `details` only what matters most now: the
  question or task, and what is open.
- **Device checklists:** one open `device` item per plugin and device, with the id `<prefix>-device-<device>`
  (`wcf-device-android-app`, `-tv`, `-desktop`, `-browsers`, `-ios`, …). Each step says what to do and what the user
  should see, and names the version it shipped in; a checklist may run past 2,000 characters, a short paragraph a step.
  A release adds its steps to the right checklist instead of opening an item of its own, reopening it (clearing
  `closedIn`) if it was closed: the one reopen of a user-closed item that needs no asking. The user checks rarely, one
  sitting per device, and marks the item done on the page once every step passed. After a partial sitting the user tells
  your conversation which steps passed: trim the list, and turn a step that failed into a fix.
- **The user writes the list too:** marks items done on the page (device checklists, mostly) and may add or edit items.
  Ask before reopening an item the user closed (a device checklist a release adds steps to aside), when something was
  still pending on it or its reason changed.
- **Waiting on other work** (another plugin's change, a merge): `kind` `waiting`, with what it waits for named in
  `details`. Once that work is in (merged to `main`, or, for a Jellyfin version, the environment moved to it), the
  conversation the item is for makes it `todo` (or `release`, once committed) or closes it.
