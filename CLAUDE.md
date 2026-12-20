# CLAUDE.md

Guidance for Claude Code in this repository of Jellyfin plugins. Read `README.md` first: it has the commands, the
build, the live checks and the release steps in full. This file says what a Claude session must do.

## Project overview and tech stack

- Four plugins, one folder each: Web Client Fixes (`WebClientFixes`), DogEar, Home Load Probe (`HomeLoadProbe`) and
  Server Control Interface (`ServerControlInterface`). Each has a `build.yaml`, its project in `Jellyfin.Plugin.<Name>/`
  and its tests in `tests/`.
- C# on .NET 10 (`net10.0`), with `<Nullable>enable</Nullable>` and `<ImplicitUsings>disable</ImplicitUsings>`: write
  every `using`.
- Jellyfin's NuGet packages: `Jellyfin.Controller` (and `Jellyfin.Model`) 12.0.0. Check the `.csproj` before using a
  Jellyfin API: they change between versions.
- Device scripts in JavaScript (`Web/*.js` in each project) run inside jellyfin-web, on every device that opens
  Jellyfin.
- Jellyfin's source is in `../jellyfin/`: `jellyfin-web` and `jellyfin-server` at the live server's version (`v12.4`),
  `jellyfin-android` at its latest release. Check Jellyfin's behaviour there, and cite its file and line, with the
  version. Before the first citation, check that `git -C ../jellyfin/<dir> describe --tags --exact-match` names that
  tag (*The cloud environment*): a line number from another version is wrong.
- Shared build and test code is in `tools/`, `build.sh` and the root `Directory.Build.*` files.

## Common commands

```bash
./build.sh --plugin <Folder>                          # build, test and package one plugin
./build.sh                                            # every plugin
JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh # a real Jellyfin with that plugin alone (inside the lock, below)
node tools/live-pages.js <out-dir>                    # the installed plugins' settings pages, screenshotted
JELLYFIN_LIVE_PLUGINS=none ./tools/live-server.sh     # no plugin: is the bug Jellyfin's own? (inside the lock)
./tools/live-server.sh stop
```

A live check runs inside the lock (*The lock*), the server started and stopped there, from the repository's root:
`flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c \
'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=<Folder>;
./tools/live-server.sh && node tools/live-pages.js <out-dir>'`.

Not `dotnet test`: each plugin's tests are .NET programs (`tests/<Suite>/`) and Node scripts (`tests/js/*.test.js`),
and `build.sh` runs them. A test prints each failed check on a line starting with `FAIL`, prints `N passed, M failed`
as its last line, and exits non-zero on a failure.

## Jellyfin plugin conventions

- `Plugin.cs` inherits `BasePlugin<PluginConfiguration>` and implements `IHasWebPages`. Its pages are
  `<EmbeddedResource>` files, returned by `GetPages()`.
- `Configuration/PluginConfiguration.cs` inherits `BasePluginConfiguration`. Every property is XML-serializable.
- Services are registered in an `IPluginServiceRegistrator`. Use constructor injection.
- HTTP goes through `IHttpClientFactory`. Never `new HttpClient()` or the old `IHttpClient`.
- API controllers: `ControllerBase`, `[ApiController]`, one `[Route]` of the plugin's own (DogEar's is `Audiobooks`),
  and `[Authorize(Policy = Policies.RequiresElevation)]` for admin endpoints.
- Scheduled tasks implement `IScheduledTask`, honour the `CancellationToken` and report through `IProgress<double>`.
- Don't guess a Jellyfin API: check the NuGet package, `../jellyfin/`, or the plugin's existing code.

## C# coding standards

- Async methods end in `Async`, pass the `CancellationToken` down, and use `.ConfigureAwait(false)`.
- Log with `ILogger<T>` and message templates: `LogInformation("Moved {Title}", title)`, never `$"..."`.
- Respect nullable types. Use `!` only with a comment saying why.
- Dispose with `using`.
- The build has 0 warnings. `Directory.Build.targets` makes every warning in a plugin's project an error, unused usings
  (IDE0005) included, except NuGet's audit warnings (NU1900-NU1904) and NU1905: they'd fail every build with nothing
  changed here.
- A type per file, except small types only one other type uses (a plugin's `CLAUDE.md` names any other exception).

## One plugin per conversation

- Each plugin has its own conversation, and it changes only its own folder. The All plugins conversation changes the
  shared files (`build.sh`, `tools/`, the root docs), or another conversation when the user asks, on a branch with no
  plugin code.
- Work for another plugin goes in an item in Plugin TODOs (below), not in code. Tell the user.
- A bug in Jellyfin itself goes to Web Client Fixes. It is Jellyfin's when it shows with no plugin installed, or, for
  a plugin's own player or pages, when Jellyfin's code shows it (file and line).
- Exception: a Jellyfin bug that hits audiobooks in DogEar's player is fixed in DogEar.
- Web Client Fixes acts only on Jellyfin's own players; DogEar only on its own. Acting on a player is calling it,
  changing its state or its media element, or changing how it plays. Getting a player out of the way isn't acting on it:
  a plugin may have playbackManager drop its own players (Jellyfin's, for Web Client Fixes) as its current one, and any
  other player only while that player is left current with nothing loaded (playbackManager's `currentItem` empty for it)
  and no play under way that is bound for it has reached jellyfin-web's `onPlaybackChanging` yet (the user's decisions,
  2026-12-15). A play past its stop in `onPlaybackChanging` has emptied the player itself and is loading its own item
  into it (playbackmanager.js v12.4 line 3635). A play that hasn't reached it yet would throw there on the empty player
  (`currentItem(activePlayer).ServerId`, line 3617), so dropping the player first lets it play. DogEar drops Jellyfin's
  own audio player (`htmlaudioplayer`, or the desktop app's `mpvaudioplayer`) left that way after a song as a book
  starts in DogEar's player, when the book's start never comes (refused, or stopped as its file loads), as
  jellyfin-web's `removeCurrentPlayer` would, even while a song picked after the book, not yet at `onPlaybackChanging`,
  is on its way to that player; while the book starts, it passes a Pause or a Play meant for the book (`pause`,
  `unpause`, `playPause`) on naming its own player, and a Stop (`stop`) too once the book's file has come to it
  (`DogEar/CLAUDE.md` *DogEar's code*). In the Android app, Web Client Fixes' stale-player fix drops the same
  left-behind player too, by clearing the current player alone, with no `playerchange`; it leaves other plugins' players
  alone. Each does so only while that player is still current, so neither undoes the other, whichever goes first.
  Neither plugin looks for the other. A hook both wrap (`Events.trigger`, playbackManager's `play`, `stop`, `seek`,
  `seekMs`, `nextTrack`, `previousTrack`, `setCurrentPlaylistItem`) is wrapped once by each, and each passes the call
  on. Web Client Fixes' wrappers keep the marks other plugins set on theirs (DogEar's `__dogearStop`, through
  `keepMarks`). Either can load first.
- Shipped code (what goes in a plugin's zip) is never shared. A patch two plugins need is written in each. The first to
  fix it puts a copy (commit, code, tests) in an item for the other, and does the same for later changes. DogEar first:
  a `wcf-` item when the bug also hits Jellyfin's own players. Web Client Fixes first: a `dogear-` item only when it
  also hits books in DogEar's player or pages. A patch every plugin needs gets an item for each, plus an `all-` item.
  The copy names the parts specific to its own players or pages; the other conversation adapts it rather than pasting
  it, or compares it with its own fix and takes what it missed.
- The build's own steps in `tools/` (`Directory.Build.targets` and what it imports) aren't shipped code, though they
  shape what ships. One strips device scripts: a plugin that starts stripping its scripts' comments marks them
  `Strip="true"` in its project (`tools/strip-scripts.targets`) rather than writing its own copy of the rule.
- When your plugin conflicts with Web Client Fixes, Web Client Fixes changes: add a `wcf-` item.

## Each plugin alone

- Build, test and run your plugin alone: `./build.sh --plugin <Folder>` and
  `JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh`.
- All plugins together only for the final check before a release (`./build.sh --manifest`, then the live checks with
  every plugin installed), for `tools/dev-check.sh` on Jellyfin's next version, and for a change to the shared files.

## The lock

- Full test suites, `./build.sh`, live checks and timing measurements take turns through one lock,
  `build.lock` in the main checkout's git folder (`tools/build-lock.sh`; every worktree shares it). Name it with
  `$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock`, never an absolute path: the
  checkout's folder differs between environments, and a worktree's `.git` is a file.
- A script that runs itself again under the lock through `build_lock_enter` (`tools/build-lock.sh`) takes it itself,
  and says who holds it while it waits: `./build.sh`, `tools/dev-check.sh` (once its argument checks out),
  `ServerControlInterface/tools/live-two-copies.sh`, and `./tools/live-server.sh stop` (not a start: below).
- Anything else goes inside
  `flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c '…'`,
  run from the repository. Always `-o`. (`CDPATH=`: from the root git gives the relative `.git`, which `cd` would look
  for along a CDPATH first.)
  `tools/live-server.sh` refuses to start a server outside it. Scripts run inside it don't wait for it again.
- A live check stops its server however it ends: `trap "./tools/live-server.sh stop" EXIT`.
- Run them in the background with a long timeout (a full build can take over 30 minutes with the wait).

## Several agents at once

- Each writing agent gets its own git worktree (`isolation: worktree`), links `node_modules` from the main checkout,
  commits there and doesn't push. The conversation cherry-picks their commits and checks the result itself.
- Never `git stash`: every worktree shares it.
- Lanes only where files don't overlap. Three or four agents at a time.
- Run `npm ci` in the main checkout before making worktrees when `package-lock.json` changed.
- Once their commits are in (`git cherry HEAD <branch>` shows each as `-`), remove the worktrees and their branches.

## Changing a plugin's code

A plugin's own `CLAUDE.md` adds only what is its own: its commands, layout, lanes and budgets.

**One kind of change per commit:**
- **Reorganize:** moves, comments, layout. Nothing else. Prove it with `tools/check-moves.sh --plugin <Folder> <base>`,
  not by reading. Read what the tool lists as not checked or new. CSS, HTML, a moved shell script or a script split into
  a new file take a review, by rounds (*When to do what*); a reorganize the tool checks in full needs none. Every
  suite keeps its pass count.
- **Simplify:** the same behaviour from different code, never inside a reorganize commit. A test pinning the path goes
  first and still passes after. A bug it finds is a fix, in its own commit. A redesign it suggests becomes an item.
- **Fix:** the steps below.
- **Feature:** a plan in an item (problem, Jellyfin code it relies on, commits, tests, live checks, effort range),
  agreed by the user before the first commit. Stop and report when the effort passes twice its top.
- **Review fixes:** one commit per round. Each behaviour change has a test that fails on the reviewed code, or the
  probe that showed it, named in the message. A new behaviour the review leads to gets a commit of its own
  (*When to do what*).
- **Release:** version and changelog, then the manifest (README *Releasing*).
- A test that passes on the old code (pinning a path) goes first, in its own commit. A fix's test goes in the fix.
- The message says why, what was checked live, and what still needs a device.

**Check claims.** A claim from an item, the ledger, another plugin or a peer is checked against Jellyfin's code, this
repository's code, or a probe before anything builds on it. Correct a wrong one where you found it.

**A fix:**
1. **Look it up** in the bug ledger (below). Skip a `rejected` bug unless something changed.
2. **See the bug** first: in Jellyfin's code (file and line, in the fix's comment) and live on the current stable
   Jellyfin, with your plugin alone and with no plugin installed (`JELLYFIN_LIVE_PLUGINS=none`). Then:
   - A bug only your own player or pages meet: Jellyfin's code shows it, instead of the no-plugin run.
   - A bug in your own code: only the live run with your plugin alone.
   - A release candidate out: compare the cited file at its tag. A bug only on the release candidate waits until it is
     stable. A bug the release candidate fixes still gets its fix for the stable release.
   - A release candidate that breaks a plugin: a `todo`, fixed before that Jellyfin version ships. It holds up no
     plugin release.
3. **Write a test that fails on the old code.**
4. **Act only on your own players and elements** (*One plugin per conversation*: what acting is, and getting a
   player out of the way).
5. **Run the live check alone.**
6. **Record it:** the ledger entry, a `release` item with the device steps (the release moves them to the device
   checklist), and the other plugin's copy if needed.
7. **Search for the same mistake** elsewhere in your plugin.

**An idea** (a question whose answer isn't known) starts when the user picks it:
- Write the question, what result would settle it, and stop conditions in the item. Its `effort` is the timebox.
- Look first: the ledger, open and closed items, `git log`, and Jellyfin upstream. Write what you searched.
- Measure before optimizing: a baseline of three runs or more, through the lock.
- Write findings in the item as they come. Park anything outside the question as its own item.
- End with a verdict in the item: evidence, options with effort (doing nothing included), a recommendation. The user
  decides. A go becomes a feature or a fix; a no-go closes the item.

**Organization and readability:**
- One concern per section. A script over 500 lines opens with a map of its sections. A section over 300 lines gets
  sub-section headers.
- Headers are comment lines: `// `, four or more `=` or `-`, then a title.
- No function over 80 lines (except a closure holding sections).
- `tools/check-organization.js <Folder>` checks this in every build, on the scripts as written. The plugin's
  `tests/organization.json` lists what it still carries, with ceilings; the list only shrinks. A plugin without the file
  fails.
- A helper two sections use goes in the shared helpers.
- Comments say why (often a Jellyfin bug, with its file and line). Names say what.

**Scripts every device loads:**
- Every phone, TV, browser and app loads and runs a plugin's device scripts on every page load.
- Wrap each shared function (`Events.trigger`, playbackManager's, `fetch`, `XMLHttpRequest`) once, through one wrapper
  with a table of handlers.
- Code on every DOM change, `timeupdate`, timer tick or request returns at once when its feature is off or the page
  isn't its own. It reads no layout before that. A timer does nothing while the page is hidden.
- A plugin's scripts may reach devices without their comments and the white space around each line: stripped by the
  build when marked `Strip="true"` (and then sent as they are, never stripped again), or by the plugin's own server code
  by the same rule (`tools/strip.js`). So nothing but a script's opening `/* */` comment spans lines: no string or
  template literal text, and no other comment. `tools/check-served.js <Folder>` checks it in every build that runs the
  tests.
- Over 500 lines: a test enforces its size as devices get it (stripped where it is, then compressed) and its
  list of wraps. Over 2,000 lines: also its start-up time (`tools/live-start.js`). Raise a budget only on purpose, and
  say why in the commit.
- Server code on every request returns after one check when its feature is off.

**When to do what:**
- Every change: `./build.sh --plugin <Folder>` (a change to shared files: `./build.sh`).
- A page or device script changed: the live check alone, per fix or once per batch.
- Every batch, before its pull request: `/simplify` (skip under 50 changed lines), then `/code-review <level>` on the
  result. A batch of documents alone may take one fresh reviewer each round instead of `/code-review`, with the
  round's level as its effort; its review is still a batch's review. No release without a review of all it ships.
- The rounds, whatever the change (code, tests, tools or docs; the user's decision, 2026-12-20): most errors after
  round 1 land in the last round's fixes, so fix rounds look there, at `high`, before a final round on the whole
  batch.
  1. Round 1: `/code-review xhigh` on the whole batch. When it finds only nits or none, the review has ended.
  2. Every fix of an error or a gap starts with a test that fails on the reviewed code (or the probe that showed the
     finding; for a statement in a document, its source read again), then the fix. A missing test is itself the fix;
     a nit's fix needs none.
  3. A fix round: `/code-review high <commit>..HEAD` (a fresh reviewer: the same range), `<commit>` the head the last
     round reviewed (or step 5's last commit), so that it sees that round's fixes alone (with their `/simplify`), until
     one finds only nits or none.
  4. Then a final round: `/code-review high` on the whole batch. When it finds only nits or none, the review has
     ended; otherwise its fixes go back to step 3 (until the stop, below).
  5. When two rounds' errors or gaps land in the same area (a function, a section, a sentence), fix the second round's
     ones there as step 2 says, then make the area plainer instead of reviewing it again (not `/simplify`, which is
     below): code, a *Simplify* commit with its pinning test first, or a probe that settles what reading doesn't; a
     document, a plainer statement. Commit both before that round's other fixes (an exception to one commit per round;
     a probe is named in their message); the next fix round starts after them, and the final round sees them with the
     rest. A redesign is not this: it becomes an item, or a question for the user.
  Give the command its level each round: with none, it reuses the last one typed. `max` only when the user asks. A
  plugin's file sets no level.
- Rounds count within one batch's review. Work added after it ended gets a review of its own, from round 1; work added
  during it starts it again from round 1. The review's fixes and their `/simplify` are not added work; a new behaviour
  the review leads to is.
- A review's finding is an error (a bug, or a statement that is wrong), a gap (something the change should say, decide
  or test and doesn't) or a nit. A nit is neither an error nor a gap. Class each finding, and name the classes in the
  round's commit message, or, where a round has no commit (a plan, a round with nothing to fix), in the item or the
  report to the user.
- Confirm each finding (a failing test or a probe; for a statement in a document, its source read again; a nit needs
  none) and fix it yourself, nits included. Name any that proved wrong. One that isn't yours to fix (another plugin's,
  or the shared files' in a plugin's conversation) goes in an item in Plugin TODOs (*One plugin per conversation*) and
  then counts as a nit does; once an open item holds it, a later round doesn't file or count it again. One that
  needs the user's decision is put to the user, and the next round waits for the answer. The change made on the answer
  is one of the review's fixes; when the review has ended, it gets a review of its own.
- A batch's fourth or later round that found more than nits: fix it (and `/simplify` the fixes when the bullet below
  says so) and stop, with no further round, and the user decides what follows.
- When a round's fixes change 50 lines or more (added plus removed), `/simplify` those fixes alone before the next
  round; what it changes is part of the next round's diff. After a round that ended the review (round 1 or a final
  round), what `/simplify` changes gets a fix round, then a final round; after the stop (above), none: the user is
  told what it changed, and any bug it fixed, to decide what follows. What `/simplify` finds is not an error, a gap or
  a nit; a bug it finds is still a fix (*Simplify*, above).
- A plan's review, or another document's outside a batch, runs when the user asks for it: a fresh reviewer each round,
  always on the whole document (no fix rounds: the user's decision, 2026-12-20), with the round's level set as that
  reviewer's effort (round 1 `xhigh`, later rounds `high`), three rounds at most and no `/simplify`. Its rounds class,
  confirm and fix their findings as above (steps 3 to 5 aside), and a round that finds only nits or none passes the
  document. Its third round fails the document when it finds an error: report the round to the user in full, with
  nothing it found fixed. A fix or a rewrite, and the review from round 1 that follows it, wait for the user's word.
  With no error, fix what it found: the document has passed, and the review ends.
- The whole plugin (`/code-review <level> <Folder>/`, its own rounds by the same rules, with one run per lane over
  2,000 lines in round 1 and the final round, a round being every lane's run; a fix round is one run on the fixes)
  before its first release, after a batch over 1,000 lines, and when the user asks.
- Reorganize when a file's map is out of step or a rule above is broken, right after the batch that changes that file. A
  first release and a batch over 1,000 lines reorganize before the next version commit. Reorganize only when no other
  open branch changes the same files, and never between a version commit and its manifest. When another open branch that
  changes the same files holds up a release, merge it if it is yours; otherwise the user chooses between waiting and
  releasing without the reorganize (it then comes before the following version commit). A first release always waits for
  its reorganize.

## The cloud environment

- Use the **jellyfin-plugins** environment. It has the .NET 10 SDK, the npm packages, Jellyfin's source in
  `../jellyfin/`, and the Jellyfin 12.4 server in `/tmp/jellyfin-live`. Its network allows GitHub and Jellyfin's
  download mirrors.
- In the Default environment these are missing: tell the user.
- The environment's setup script pins those versions: `jellyfin-web` (github.com/jellyfin/jellyfin-web) and
  `jellyfin-server` (github.com/jellyfin/jellyfin, not jellyfin-server) at `v<V>`, `V=12.4`; `jellyfin-android` at the
  app's latest `vX.Y.Z` tag (`git ls-remote --tags --refs https://github.com/jellyfin/jellyfin-android 'v*'`, the
  highest; v2.7.3 on 2026-12-12). The script runs only when a container is built, so a container built from an older
  script can hold another version: master's `jellyfin-web` and `jellyfin-android` were seen on 2026-12-12. A copy whose
  `describe` names another tag, or none, is cloned again at its tag, from the repository's root:
  `rm -rf ../jellyfin/<dir> && git -c advice.detachedHead=false clone -q --depth 1 --branch <tag>
  https://github.com/jellyfin/<repository> ../jellyfin/<dir>`. Only the user can change the script (the environment's
  settings): moving to a new Jellyfin changes its `V`, and the versions named in this section, too.
- Tests and live checks run on the current stable Jellyfin. When a new one ships, the All plugins conversation moves
  everything to it.
- Refused requests to `www.gstatic.com` and metadata providers in live checks are expected.
- To run jellyfin-web's own tests or build, follow README *jellyfin-web's own tests and build*: its `npm ci` needs
  a workaround here.

## Releasing

- Release only when the user asks. Follow README *Releasing*, in order.
- Claude can't create GitHub releases. Send the user the zip and notes from `artifacts/`, with the website steps and the
  `gh release create --target <full head SHA> --prerelease` command, and wait.
- `git fetch origin main` before opening the pull request and before merging. If it moved, merge it, build again,
  check the version still reports `unchanged`, push, and give the user the new head SHA if the release isn't made yet.
- Merge only after the release exists and checks out: its tag on the head commit, the zip's MD5 equal to
  `manifest.json`'s. Merge through the API with `merge_method=merge` and `sha=$(git rev-parse HEAD)`.
- `./build.sh --manifest --release <Folder>` once per version. Never `--replace` a published version.
- After merging: check `main` (README *Releasing*, step 8), move the shipped items' device steps to their device
  checklists, close the shipped items, mark their ledger entries `fixed` with `fix` and `since`, fast-forward the
  branch.
- Put Jellyfin issue numbers in code spans in pull request text (`` `jellyfin-web #1234` ``).

## Settings pages

Every settings page follows README *Settings pages* and the user's design system
(https://claude.ai/artifact/9LLEitRcwWuhbUuxMfvJcE; read its `project/README.md`). Read both before you build or change
a page. Give each page a jsdom test in `tests/js/page.test.js`. When the design lacks something, tell the user and add
it to both.

## The bug ledger

- Every Jellyfin bug Web Client Fixes has looked at: the **WCF Bug Ledger**
  (https://claude.ai/artifact/14npUcc6S6n5mNATo2JxMu), collection `bugs`.
- One document per fix (`fix-<id>`) and one per other bug (`web-N`, `android-N`, `server-N`, or `<part>-<slug>`).
- Status: `fixed`, `chosen`, `candidate`, `rejected` (with why) or `retired`.
- Look a bug up before working on it: by issue, then by symptom across the collection.
- Record every verdict, with `updated` and `by`. It is a record: the work goes in Plugin TODOs.

## Plugin TODOs

All open work lives in **Plugin TODOs** (https://claude.ai/artifact/38w3XYHV8CPnkprdvhczN8), collection `todos`. No
TODO notes in the repository.
- At the start, read your plugin's open items and `All plugins`' open items. After a task, read again and list the next
  two or three, with their effort, for the user to pick. Read again before a release, to collect its `release` items
  and device steps.
- An item: id with the plugin's prefix (`wcf-`, `dogear-`, `hlp-`, `sci-`, `all-`), `plugin`, `title`, `kind`
  (`todo`, `idea`, `waiting`, `release`, `device`, `known`, `upstream`), `status` `open`, `added`, `updated`, `by`
  (your branch), `effort` and `details` another conversation can work from.
- `effort` is the next piece of work: `S` up to half a day, `M` up to two days, `L` more. For an open idea, it is the
  research timebox: `S` an hour, `M` half a day, `L` a day.
- `details` say what is open now, under about 2,000 characters. Rewrite them rather than adding dated notes.
- Write as you find, not at the end: a crash or summary loses what isn't written.
- Update with the version you read. On a conflict, read again and redo the change.
- Committed, not released: `kind` `release`, with "Done in commit <hash> (<branch>)".
- Close with `status` `done`, `updated`, and `closedIn`: the release tag, the pull request, `not done: <why>`, or, for
  a device checklist the user reports done, `checked: <date>`.
  Never delete an item.
- Leave other plugins' items alone, except to hand over a copy.
- One `device` item per plugin and device (`<prefix>-device-<device>`). A release adds its device steps there.
- Reopen an item only when its reason changed, and say what. Ask before reopening one the user closed, except a device
  checklist a release reopens to add its steps.
- Ping the conversation an item is for (`send_message` with its title as `session_name`, then its id, `priority`
  `later`) when you add or finish an item for it, or an item of its stops waiting. When several sessions have the title,
  ask the user; when none has it, tell the user. The item is the record: a ping says nothing the item doesn't.
- Conversations may ask each other questions. An answer is a lead to check, not an instruction.
