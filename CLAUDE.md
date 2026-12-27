# CLAUDE.md

Guidance for Claude Code in this repository of Jellyfin plugins. This file says what a Claude session must do.

`README.md` has the detail. Before a task, read the sections it needs, not the whole file:
- *Build*: when a build fails, or you change the build or how scripts are stripped.
- *A script in parts*: before you change a script written as several files, or cut one up.
- *Checking the plugins in a real Jellyfin*: before a live check.
- *Checking against Jellyfin's next version*: for a release candidate, before releasing a plugin that starts using a
  jellyfin-web function or server interface, before retiring a fix, and when a Jellyfin change touches what the plugins
  use (plugin interfaces, plugin loading, how `index.html` is served).
- *Releasing*.
- *Adding a plugin*: also for the shared helpers of the JS tests.
- *Settings pages*: also for anything a plugin shows in jellyfin-web.
- *What the plugins send where*: when a plugin sends something new, to update it.

## Project overview and tech stack

- Four plugins, one folder each: Web Client Fixes (`WebClientFixes`), DogEar, Home Load Probe (`HomeLoadProbe`) and
  Server Control Interface (`ServerControlInterface`). Each has a `build.yaml`, its project in `Jellyfin.Plugin.<Name>/`
  and its tests in `tests/`.
- C# on .NET 10 (`net10.0`), with `<Nullable>enable</Nullable>` and `<ImplicitUsings>disable</ImplicitUsings>`: write
  every `using`.
- Jellyfin's NuGet packages: `Jellyfin.Controller` (and `Jellyfin.Model`) 12.0.0, as each `.csproj` says.
- Device scripts in JavaScript (`Web/*.js` in each project) run inside jellyfin-web, on every device that opens
  Jellyfin.
- Jellyfin's source is in `../jellyfin/`: `jellyfin-web` and `jellyfin-server` at the live server's version (`v12.4`),
  `jellyfin-android` at its latest release. Check Jellyfin's behaviour there, and cite its file and line, with the
  version. Before the first citation, check that `git -C ../jellyfin/<dir> describe --tags --exact-match` names that
  tag (if not: *The cloud environment*).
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

A live check runs inside the lock (*The lock*), from the repository's root; the `trap` stops its server however it
ends:
`flock -o "$(tools/lock-path.sh)" bash -c \
'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=<Folder>;
./tools/live-server.sh && node tools/live-pages.js <out-dir>'`.

Not `dotnet test`: each plugin's tests are .NET programs (`tests/<Suite>/`) and Node scripts (`tests/js/*.test.js`),
and `build.sh` runs them. A test prints each failed check on a line starting with `FAIL`, prints `N passed, M failed`
as its last line, and exits non-zero on a failure.

A C# suite loads the plugin's DLL from `bin/Release`, and only a build of the plugin makes that anew: a bare
`dotnet run` tests the last build.

**A test on the old code** (where a fix's new test must fail) runs in a worktree at the old commit:
1. `git worktree add --detach <dir> <commit>`, then `ln -s <main checkout>/node_modules <dir>/node_modules`.
2. Copy in the test, and the helpers it needs that the commit lacks or has older. Leave the code under test as the
   commit has it.
3. In `<dir>`, a JS test: `node <the test>`. A C# suite: `./build.sh --no-tests --plugin <Folder>`, then in the suite's
   folder, inside the lock, `dotnet run -c Release -p:DogEarDll=none -p:ProbeDll=none`.
4. `git worktree remove --force <dir>`.

## Jellyfin plugin conventions

- `Plugin.cs` inherits `BasePlugin<PluginConfiguration>` and implements `IHasWebPages`. Its pages are
  `<EmbeddedResource>` files, returned by `GetPages()`.
- `Configuration/PluginConfiguration.cs` inherits `BasePluginConfiguration`. Every property is XML-serializable.
- Services are registered in an `IPluginServiceRegistrator`. Use constructor injection.
- HTTP goes through `IHttpClientFactory`. Never `new HttpClient()` or the old `IHttpClient`.
- API controllers: `ControllerBase`, `[ApiController]`, one `[Route]` of the plugin's own (DogEar's is `Audiobooks`),
  and `[Authorize(Policy = Policies.RequiresElevation)]` for admin endpoints.
- Scheduled tasks implement `IScheduledTask`, honour the `CancellationToken` and report through `IProgress<double>`.
- Don't guess a Jellyfin API, they change between versions: check the version in the `.csproj`, then its NuGet package,
  `../jellyfin/` or the plugin's existing code.

## C# coding standards

- Async methods end in `Async`, pass the `CancellationToken` down, and use `.ConfigureAwait(false)`.
- Log with `ILogger<T>` and message templates: `LogInformation("Moved {Title}", title)`, never `$"..."`.
- Respect nullable types. Use `!` only with a comment saying why.
- Dispose with `using`.
- The build has 0 warnings: any warning in a plugin's project, an unused using (IDE0005) included, is an error, except
  NuGet's audit warnings (`Directory.Build.targets`).
- A type per file, except small types only one other type uses (a plugin's `CLAUDE.md` names any other exception).

## One plugin per conversation

- A conversation works on one plugin, and changes only that plugin's folder. The shared files (`build.sh`, `tools/`, the
  root docs) change in a conversation of their own (an `all-` item), or in another when the user asks, on a branch with
  no plugin code.
- Work for another plugin goes in an item in Plugin TODOs (below), not in code. Tell the user.
- A bug in Jellyfin itself goes to Web Client Fixes, except one that hits audiobooks in DogEar's player: DogEar fixes
  that. A bug is Jellyfin's when it shows with no plugin installed, or, for a plugin's own player or pages, when
  Jellyfin's code shows it (file and line).
- Web Client Fixes acts only on Jellyfin's own players; DogEar only on its own. Acting on a player is calling it,
  changing its state or its media element, or changing how it plays.
- Getting a player out of the way, by having playbackManager drop it as its current one, isn't acting on it (the user's
  decision). A plugin may drop its own players (for Web Client Fixes, Jellyfin's). It may drop any other player only
  while all of these hold:
  - that player is still the current one;
  - it has nothing loaded (playbackManager's `currentItem` is empty for it);
  - no play under way that is bound for it has reached jellyfin-web's `onPlaybackChanging`: past its stop there, a play
    is loading its item into that player (playbackmanager.js v12.4 line 3635). A play that hasn't reached it is no
    reason to wait: it would throw there on the empty player (line 3617), so dropping the player first lets it play.
- Both plugins drop Jellyfin's audio player when it is left that way, and either can go first: DogEar when a book's
  start never comes, Web Client Fixes in its stale-player fix for the Android app, which leaves other plugins' players
  alone.
- While its book starts, DogEar may pass on a command meant for the book (a Pause, a seek, a Stop) naming its own player
  (which, and when: `DogEar/CLAUDE.md` *DogEar's code*).
- Neither plugin looks for the other, and either can load first. These functions stay wrapped by both: `Events.trigger`;
  playbackManager's `play`, `pause`, `unpause`, `playPause`, `stop`, `seek`, `seekMs`, `nextTrack`, `previousTrack` and
  `setCurrentPlaylistItem`; and, in the Android app, `NativeShell`'s `updateMediaSession` and `hideMediaSession`. A
  script wraps each at most once (DogEar has two scripts), and passes on every call it doesn't answer itself. Web Client
  Fixes' wrappers keep the marks other plugins set on theirs (such as DogEar's `__dogearStop`), through `keepMarks`.
- Shipped code (what goes in a plugin's zip) is never shared: a patch two plugins need is written in each. The first to
  fix it puts a copy (commit, code, tests, and which parts are specific to its own players or pages) in an item for the
  other, and does the same for later changes:
  - from DogEar, a `wcf-` item when the bug also hits Jellyfin's own players;
  - from Web Client Fixes, a `dogear-` item only when it also hits books in DogEar's player or pages;
  - for a patch every plugin needs, an item for each, plus an `all-` item.
  The other conversation adapts the copy rather than pasting it, or takes from it what its own fix missed.
- The build's own steps in `tools/` (the strip of the device scripts' comments, say) aren't shipped code: a plugin never
  writes its own copy of one.
- When your plugin conflicts with Web Client Fixes, Web Client Fixes changes: add a `wcf-` item.

## Each plugin alone

- Build, test and run your plugin alone (*Common commands*).
- All plugins together only for the final check before a release (README *Releasing*, step 2, then the live checks with
  every plugin installed), for `tools/dev-check.sh` on Jellyfin's next version, and for a change to the shared files.

## The lock

- Full test suites, `./build.sh`, live checks and timing measurements take turns through one lock, which every worktree
  shares. Name it only with `"$(tools/lock-path.sh)"`, never an absolute path or a copy of how to find it.
- These take it themselves, and say who holds it while they wait: `./build.sh`, `tools/dev-check.sh`,
  `ServerControlInterface/tools/live-two-copies.sh` and `./tools/live-server.sh stop`.
- Anything else, starting `tools/live-server.sh` included, goes inside `flock -o "$(tools/lock-path.sh)" bash -c '…'`,
  run from the repository's root. Always `-o`. Scripts run inside it don't wait for it again. Where there is no lock to
  take (no flock, outside git), `flock` fails.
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
  a new file take a review (*A batch's review, by rounds*); a reorganize the tool checks in full needs none. Every
  suite keeps its pass count.
- **Simplify:** the same behaviour from different code, never inside a reorganize commit. A test pinning the path goes
  first and still passes after. A bug it finds is a fix, in its own commit. A redesign it suggests becomes an item.
- **Fix:** the steps below.
- **Feature:** a plan in an item (problem, examples (below), Jellyfin code it relies on, commits, tests, live checks,
  effort range), agreed by the user before the first commit. Stop and report when the effort passes twice its top.
- **Review fixes:** one commit per round (but see step 5 of *A batch's review, by rounds*). The message names each
  behaviour change's failing test, or the probe that showed it. A new behaviour the review leads to gets a commit of its
  own.
- **Release:** version and changelog, then the manifest (README *Releasing*).
- A test that passes on the old code (pinning a path) goes first, in its own commit. A fix's test goes in the fix.
- The message says why, what was checked live, and what still needs a device.

**Check claims.** A claim from an item, the ledger, another plugin, a peer or an example is checked against Jellyfin's
code, this repository's code, or a probe before anything builds on it. Correct a wrong one where you found it.

**Examples, then patch or rewrite** (every fix, feature, simplify and idea; not what a batch's `/simplify` or review
changes):
- As each job starts (a fix: once the bug is seen), look on the internet for how other projects solve the same problem:
  evidence for a patch, a rewrite, or leaving the code as it is.
- Research one job at a time. While you wait on other work, you may go on to the next ones, by the same rules.
- Don't stop at one example when several together would fix more bugs, leave fewer limits or add something handy:
  combine them. Then refine with your own ideas where needed. What ends the bug or one of its limits is part of the fix,
  even when another item holds it. Any other new functionality is planned and agreed as a feature is.
- Link in the job's item (with no item, in the commit message) the examples that counted, with what each shows, or say
  that none helped.
- Lean towards a rewrite when it would fix more bugs or limits than a patch, and name the ones each would fix. A rewrite
  is of the plugin's own code: a fix still touches as little of Jellyfin as it can.
- A rewrite rests on what the code or the player really reports, or on what was seen live, never on a guess.
- A rewrite of more than the function or section with the problem is planned and agreed as a feature is. For a bug,
  the fix's steps still apply.
- When the research needs more than the environment allows (a blocked site, a missing tool), tell the user (in a
  project, the coordinator) what and why, and go on with what you can reach.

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
3. **Research examples and choose** a patch, a rewrite or no fix (above). For no fix, record why (the ledger, or the
   item) and stop. Otherwise **write a test that fails on the old code** (how to run it there: *Common commands*).
4. **Act only on your own players and elements** (*One plugin per conversation*: what acting is, and getting a
   player out of the way).
5. **Run the live check alone.**
6. **Record it:** the ledger entry, a `release` item with the device steps (the release moves them to the device
   checklist), and the other plugin's copy if needed.
7. **Search for the same mistake** elsewhere in your plugin.

**An idea** (a question whose answer isn't known) starts when the user picks it:
- Write the question, what result would settle it, and stop conditions in the item. Its `effort` is the timebox.
- Look first: the ledger, open and closed items, `git log`, Jellyfin upstream, and examples (above). Write what you
  searched.
- Measure before optimizing: a baseline of three runs or more, through the lock.
- Write findings in the item as they come. Park anything outside the question as its own item.
- End with a verdict in the item: evidence, options with effort (doing nothing included), a recommendation. The user
  decides. A go becomes a feature or a fix; a no-go closes the item.

**Organization and readability:**
- One concern per section. A script over 500 lines opens with a map of its sections. A section over 300 lines gets
  sub-section headers.
- A long script can be written in parts, one file each, that the build puts together (README *A script in parts*). Each
  part is held to these rules by itself.
- Headers are comment lines: `// `, four or more `=` or `-`, then a title.
- No function over 80 lines (except a closure holding sections).
- `tools/check-organization.js <Folder>` checks this in every build, on the scripts as written. The plugin's
  `tests/organization.json` lists what it still carries, with ceilings; the list only shrinks. A plugin without the file
  fails.
- A helper two sections use goes in the shared helpers.
- A name is declared once in a function, the parts of a script together: `tools/check-served.js` stops the build on a
  second one. Rename it.
- Comments say why (often a Jellyfin bug, with its file and line). Names say what.

**Scripts every device loads:**
- Every phone, TV, browser and app loads and runs a plugin's device scripts on every page load.
- Wrap each shared function (`Events.trigger`, playbackManager's, `fetch`, `XMLHttpRequest`) once, through one wrapper
  with a table of handlers.
- Code on every DOM change, `timeupdate`, timer tick or request returns at once when its feature is off or the page
  isn't its own. It reads no layout before that. A timer does nothing while the page is hidden.
- The build strips each script a plugin embeds: the opening `/* */` comment, `//` comments (on a line of their own or
  after code), and the white space around each line go. The plugin sends it as embedded, never stripped again (README
  *Build*). So only a script's opening `/* */` comment may span lines: no string or template literal text, and no other
  comment. Every build that runs the tests checks all of this, the sending in each plugin's own tests. A `//` comment
  costs devices nothing: write it where it helps. A `/* */` one below the opening block is sent to every device, and so
  is a `//` one after a division or a regular expression on its line (README *Build*).
- Over 500 lines: a test enforces its size as devices get it (compressed) and its list of wraps. Over 2,000 lines: also
  its start-up time (`tools/live-start.js`). When a budget fails, make the change cheaper first. Raise one only
  on purpose, and say why in the commit. Adding a wrap to the list raises one too.
- Server code on every request returns after one check when its feature is off.

**When to do what:**
- Every change: `./build.sh --plugin <Folder>` (a change to shared files: `./build.sh`).
- A page or device script changed: the live check alone, per fix or once per batch.
- Every batch, before its pull request: `/simplify` (skip under 50 changed lines), then a review of the result, by the
  rounds below. No release without a review of all it ships.
- A plan, or another document outside a batch: *A document's review*, below, when the user asks.
- The whole plugin (`/code-review <level> <Folder>/`): before its first release, after a batch over 1,000 lines, and
  when the user asks. It has rounds of its own, by the same rules. In round 1 and the final round, each lane over 2,000
  lines gets its own run, and the round is every lane's run; a fix round is one run on the fixes.
- Reorganize when a file's map is out of step or a rule above is broken, right after the batch that changes that file.
  Before a first release, and after a batch over 1,000 lines, do it before the next version commit.
- Reorganize only when no other open branch changes the same files, and never between a version commit and its manifest.
  When such a branch holds up a release, merge it if it is yours; otherwise the user chooses between waiting and
  releasing without the reorganize (it then comes before the following version commit). A first release always waits.

**A batch's review, by rounds** (code, tests, tools and docs alike):
1. Round 1: `/code-review xhigh` on the whole batch.
2. Fix what the round found (*Findings*, below). The fix of an error or a gap starts with a test that fails on the
   reviewed code, or the probe that showed the finding, or, for a statement in a document, its source read again. A
   missing test is itself the fix; a nit's fix needs none.
3. Fix round: `/code-review high <commit>..HEAD`, `<commit>` the head the last round reviewed (or step 5's last commit),
   so that it sees that round's fixes alone, where most new errors are. Repeat steps 2 and 3 until a fix round finds
   only nits or none.
4. Final round: `/code-review high` on the whole batch. When it finds more than nits, go back to step 2.
5. When two rounds' errors or gaps land in the same area (a function, a section, a sentence), fix the second round's
   ones there as step 2 says, then make the area plainer (not with `/simplify`) instead of reviewing it again: for code,
   a *Simplify* commit with its pinning test first, or a probe that settles what reading doesn't (named in the message);
   for a document, a plainer statement. Commit both before that round's other fixes. The next fix round starts after
   them, and the final round sees them with the rest. A redesign is not this: it becomes an item, or a question for the
   user.

- **The end:** round 1 or a final round that finds only nits or none ends the review. Its nits are still fixed.
- **The stop:** when a fourth or later round finds more than nits, fix it (with `/simplify`, as below), run no further
  round, and the user decides what follows.
- **`/simplify` between rounds:** when a round's fixes change 50 lines or more (added plus removed), run it on those
  fixes alone before the next round, whose diff then includes what it changed. After the end, what it changes gets a fix
  round, then a final round. After the stop, what it changes gets no round: tell the user what it changed, and any bug
  it fixed. What `/simplify` finds is not a finding, but a bug it finds is still a fix (*Simplify*, above).
- **Added work:** work added during the review starts it again from round 1; work added after it ended gets a review of
  its own. The review's fixes and their `/simplify` are not added work; a new behaviour the review leads to is.
- **Levels:** give the command its level each round: with none, it reuses the last one typed. `max` only when the user
  asks. A plugin's file sets no level.
- **A batch of documents alone** may take one fresh reviewer each round instead of `/code-review`, with the round's
  range, and the round's level as its effort.

**Findings:**
- Class each: an error (a bug, or a statement that is wrong), a gap (something the change should say, decide or test and
  doesn't) or a nit (neither). Name the classes in the round's commit message, or, with no commit, in the item or the
  report to the user.
- Confirm each error and gap as step 2 says, and fix it yourself, nits included. Name any that proved wrong.
- One that isn't yours to fix (*One plugin per conversation*) goes in an item in Plugin TODOs. It then counts as a nit,
  and while that item is open, later rounds don't file or count it again.
- One that needs the user's decision is put to the user, and the next round waits for the answer. The change made on the
  answer is one of the review's fixes; when the review has ended, it gets a review of its own.

**A document's review** (a plan, or another document outside a batch), only when the user asks:
- A fresh reviewer each round, always on the whole document, with the round's level as its effort: round 1 `xhigh`,
  later rounds `high`. Three rounds at most, no fix rounds, no `/simplify`, and none of steps 3 to 5.
- Class, confirm and fix the findings as above. A round that finds only nits or none passes the document.
- An error in the third round fails the document: report the round to the user in full, with nothing it found fixed. A
  fix or a rewrite, and the review from round 1 that follows it, wait for the user's word. With no error, fix what it
  found: the document has passed.

## The cloud environment

- Use the **jellyfin-plugins** environment. It has the .NET 10 SDK, the npm packages, Jellyfin's source in
  `../jellyfin/`, and the Jellyfin 12.4 server in `/tmp/jellyfin-live`. Its network allows GitHub and Jellyfin's
  download mirrors.
- In the Default environment these are missing: tell the user.
- An older container can hold other versions of Jellyfin's source: `jellyfin-web` (github.com/jellyfin/jellyfin-web) and
  `jellyfin-server` (github.com/jellyfin/jellyfin, not jellyfin-server) belong at `v12.4`, `jellyfin-android` at the
  highest `vX.Y.Z` tag (`git ls-remote --tags --refs https://github.com/jellyfin/jellyfin-android 'v*'`).
- A copy whose `describe` names another tag, or none: clone it again, from the repository's root:
  `rm -rf ../jellyfin/<dir> && git -c advice.detachedHead=false clone -q --depth 1 --branch <tag>
  https://github.com/jellyfin/<repository> ../jellyfin/<dir>`.
- Moving to a new Jellyfin changes the versions named in this section, and `V` (now `12.4`) in the environment's setup
  script, which only the user can change (the environment's settings).
- Tests and live checks run on the current stable Jellyfin. When a new one ships, moving everything to it is an
  `all-` item.
- Refused requests to `www.gstatic.com` and metadata providers in live checks are expected.
- To run jellyfin-web's own tests or build, follow README *jellyfin-web's own tests and build*: its `npm ci` needs
  a workaround here.

## Releasing

- Release only when the user asks. Follow README *Releasing*, in order.
- Claude can't create GitHub releases. Send the user the zip and notes from `artifacts/`, with the website steps and the
  `gh release create --target <full head SHA> --prerelease` command, and wait.
- `git fetch origin main` before opening the pull request and before merging. If it moved, merge it, build again,
  check the version still reports `unchanged`, push, and give the user the new head SHA if the release isn't made yet.
- Merge only after the release exists and checks out (README *Releasing*, step 6). Merge through the API with
  `merge_method=merge` and `sha=$(git rev-parse HEAD)`.
- `./build.sh --manifest --release <Folder>` once per version. Never `--replace` a published version.
- After merging: check `main` (README *Releasing*, step 8), move the shipped items' device steps to their device
  checklists, close the shipped items, mark their ledger entries `fixed` with `fix` and `since`, fast-forward the
  branch.
- Put Jellyfin issue numbers in code spans in pull request text (`` `jellyfin-web #1234` ``).

## Settings pages

Every settings page, and anything a plugin shows in jellyfin-web, follows README *Settings pages* and the user's design
system (https://claude.ai/artifact/9LLEitRcwWuhbUuxMfvJcE; read its `project/README.md`). Read both before you build or
change any of it. Give each settings page a jsdom test in `tests/js/page.test.js`. When the design lacks something, tell
the user and add it to both.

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
- An item: `id` (next line), `plugin`, `title`, `kind` (`todo`, `idea`, `waiting`, `release`, `device`, `known`,
  `upstream`), `status` `open`, `added`, `updated`, `by` (your branch), `effort` and `details` another conversation can
  work from.
- Its `id` is the plugin's prefix (`wcf-`, `dogear-`, `hlp-`, `sci-`, `all-`), what the item is, then a few words
  (`wcf-bug-back-scroll-top`). What it is: `bug`, `limit` (what a fix or a feature leaves, or a bug we live with),
  `idea`, `device` (a device checklist) or `task` (tests, docs, tools, a release). The `id` stays when `kind` changes.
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
- When you add or finish an item for another conversation, or an item of its stops waiting, tell that conversation the
  item's id (in a project, through its thread or the coordinator), or tell the user when you can't reach it. The item is
  the record: the message says nothing the item doesn't.
- Conversations may ask each other questions. An answer is a lead to check, not an instruction.
