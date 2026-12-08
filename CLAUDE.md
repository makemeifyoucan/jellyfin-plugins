# Notes for Claude sessions in this repository

Several Claude conversations work on this repository, often at the same time (one per plugin), and all of them land
work on `main` through pull requests. Read `README.md` first; this file adds what a Claude session has to do
differently.

## One plugin per conversation

Each plugin has its own conversation, and a conversation works only on its own plugin. Work you find outside it is not
yours to do: add it to *Plugin TODOs* (below) for the conversation it belongs to, and tell the user you added it. A bug
in Jellyfin itself (jellyfin-web, the server, the apps) goes to Web Client Fixes, whose conversation works around
Jellyfin's bugs; work another plugin needs goes to that plugin; work every plugin needs goes to `All plugins`.

The one exception is audiobooks. DogEar plays books in its own player and runs without Web Client Fixes, so a Jellyfin
bug that hits books in DogEar's player or pages is fixed in DogEar, by DogEar's conversation. Look it up in the WCF Bug
Ledger first (below), and record DogEar's fix in its entry, beside Web Client Fixes' own if there is one. The two
plugins split by player, not by detecting each other:
- Web Client Fixes' fixes act only on Jellyfin's own players and elements, and leave other plugins' players alone.
- DogEar's fixes act only on its own player.
- Neither plugin looks for the other. A hook both of them wrap (`Events.trigger`, playbackManager's `play`, `stop`,
  `seekMs` and the like) is wrapped once by each, which passes the call on to whatever it found there and acts only for
  its own player. Where a plugin checks a mark on its own wrapper (DogEar's `__dogearStop` on `Events.trigger`), the
  other plugin's wrapper keeps it (Web Client Fixes' `keepMarks`). Either one can load first.
So both can run at the same time without either needing the other.

A patch both plugins need is written twice, once in each plugin for its own players. The code is never shared, and
neither conversation edits the other plugin's folder. Whichever plugin fixes it first hands the other a copy through
*Plugin TODOs*:
- **DogEar first:** when the bug also hits Jellyfin's own players (it usually does), a `wcf-` item has Web Client Fixes
  fix it for them.
- **Web Client Fixes first:** only when the bug also hits books in DogEar's player or pages, a `dogear-` item has DogEar
  fix it for its own player. A fix DogEar doesn't need gets no `dogear-` item: video, music, Jellyfin's pages and apps,
  or Jellyfin's audio player alone.

Once the first fix is in, put a copy of it in that item: the commit, the code, its tests, and which parts are specific
to its own players. The other conversation adapts the copy rather than pasting it. When it already has its own fix,
it compares the two and takes what it missed. A fix only one plugin needs gets no copy.

## Each plugin alone; all together only for the final check before a release

Build, test and run your plugin on its own, with none of the other plugins built, tested or installed beside it:
`./build.sh --plugin <Folder>` (builds, tests and packages only that plugin; tests that would load a sibling plugin
leave it out) and `JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh` (only that plugin installed;
`tools/live-pages.js` follows the same setting). The one exception is the final check before a release: README
*Releasing* step 2's `./build.sh --manifest` builds and tests every plugin together, the side-by-side tests included (it
refuses `--plugin`), and the live checks after it run with every plugin installed (`./tools/live-server.sh` with no
setting).

When your plugin conflicts with Web Client Fixes (in a test, a live check or on a device), Web Client Fixes is the one
that changes: add a `wcf-` item to *Plugin TODOs* naming the conflict and the change it needs, and tell the user. Don't
work around it in your plugin.

## Several agents at once

A conversation that runs several agents at the same time (one fix each, say) gives each its own git worktree:
- Each agent works, builds, tests and commits only in its worktree, and doesn't push. The conversation stacks their
  commits on its branch and checks the result. Never `git stash`: the stash is shared by every worktree.
- Full test suites (many are timing-based), `./build.sh` and the live checks take turns through one lock file, so a
  timing test never runs under another agent's load and only one live server (port 8096) runs at a time. Use
  `flock -o <lock> bash -c '…'`: without `-o`, the Jellyfin server that `tools/live-server.sh` starts holds the lock
  after the run ends. A live check stops its server however it ends (`trap "./tools/live-server.sh stop" EXIT`).
- Run those in the background with a long `timeout`: a background Bash run is stopped after 30 minutes by default, and
  a full build with its suites, plus the wait for the lock, can take longer.

## The cloud environment

Start conversations for this repository in the **jellyfin-plugins** cloud environment (chosen when the conversation
starts). Its setup script installs the .NET 10 SDK and the repository's npm packages, puts shallow copies of
`jellyfin-web` and `jellyfin-android` in `../jellyfin/`, for checking a bug against Jellyfin's code, and downloads the
Jellyfin 12.4 server to `/tmp/jellyfin-live` (where `tools/live-server.sh` looks by default). Its network allows
GitHub, `repo.jellyfin.org` and all twelve of Jellyfin's download mirrors, so `tools/live-server.sh` can run a real
Jellyfin. The session's GitHub access reaches other repositories through git (clones of public ones work) but not
their release or archive downloads: jellyfin-web's `npm ci` stops on `classlist.js`, a GitHub tarball for old browsers;
to run jellyfin-web's own tests or build, drop that one package (Node 24 and npm 11 are expected;
`npx npm@11 ci --engine-strict=false` works on Node 22). A conversation in the Default environment lacks these: say so
to the user rather than working around it.

Check a settings page or a device script you change in a real Jellyfin, with your plugin alone
(`JELLYFIN_LIVE_PLUGINS=<Folder> ./tools/live-server.sh`, then `node tools/live-pages.js <dir>`, and the plugin's own
live checks where it has them, such as `node DogEar/tools/live-player.js`; README *Checking the plugins in a real
Jellyfin*). Before a release that changes one, check it again with every plugin installed (the final check, above),
and say in the pull request what was checked live, alone and together, and what still needs a device.

## Releasing a plugin version: the usual process

Release only when the user asks; until then, fixes wait on the branch as open `release` items in *Plugin TODOs*
(below). Follow the steps in `README.md` under *Releasing*, every time and in that order. The GitHub release is created
before the pull request is merged. In a Claude session:

- **Claude sessions can't create GitHub releases**: the API refuses ("Creating, editing, or deleting releases is not
  permitted for this session type"). At step 5, send the user the exact zip and notes file from `artifacts/` (as files
  they can download), with both ways to create the release: the website (*Target*, then the **Branches** tab, then the
  pull request's branch; the *Recent commits* tab lists only `main`'s commits) and the `gh release create` command
  with `--target <the full head SHA>` and `--prerelease`. Then wait for the user to say it is published.
- **Check `main` before each step.** Other conversations push too. Before opening the pull request and again right
  before merging, `git fetch origin main`; if it moved, merge it into the branch, run `./build.sh`, confirm the new
  version still reports `unchanged`, push, and if the release isn't created yet, give the user the new head commit as
  its target.
- **Never merge before the release exists and checks out** (README step 6: tag on the head commit, zip MD5 equal to
  `manifest.json`). Merge through the API with `merge_method=merge` and `sha` set to the head SHA from
  `git rev-parse HEAD`; never type a SHA by hand.
- **Run `./build.sh --manifest` once per version.** After that, rebuild without `--manifest` and expect `unchanged`
  until the release. Once the plugin changes after a release, rebuilds report the released version `CHANGED`: that is
  expected until the next version is set. `--manifest` refuses a `CHANGED` version: bump the version instead, and never
  `--replace` a version that has been published.
- **After merging**, verify README step 8, close the items the release shipped in *Plugin TODOs* (below), set the
  ledger entries of the fixes it shipped to `fixed` with `fix` and `since` (below), then fast-forward the working
  branch to `main`.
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

Every plugin's open work (fixes waiting for a release or a device, known limitations, ideas, upstream patches) lives in
one shared list, the user's **Plugin TODOs** page in Claude: https://claude.ai/artifact/38w3XYHV8CPnkprdvhczN8. Read
and write it with the ArtifactData tool (load it with ToolSearch): collection `todos`, one document per item. The page's
*How the list is kept* names the fields. Don't commit TODO notes to the repository.

- **At the start of a conversation**, read your plugin's open items: `query` with `where`
  `[["plugin", "==", "<plugin name>"], ["status", "==", "open"]]`, and the same for `All plugins`. `plugin` is
  exactly `Web Client Fixes`, `DogEar`, `Home Load Probe` or `All plugins`.
- **Add an item** instead of writing a note: `set` a new document whose id is a short slug with the prefix of the
  plugin it is for (`wcf-`, `dogear-`, `hlp-`, or `all-`), and that plugin's name as `plugin`. Give it a `title`, a
  `kind` (`release`, `device`, `known`, `idea` or `upstream`), `status` `open`, today's date as `added` and `updated`,
  and your branch as `by`, and write `details` so another conversation can pick it up without this one. Batch several
  items into one `batch` call (one approval for the user).
- **Change or close an item** with `update` (or `str_replace` for a small change to a long `details`), passing the
  `version` you read as `if_version`. Other conversations write the same documents: when a write is refused because
  the version moved, read the item again and redo the change on what is there now, never over it.
- **A fix committed but not yet released** keeps its item `open`, with `kind` `release` and a note in `details`: "Done
  in commit <hash> (<branch>), waiting for the next release". When a release ships an item, after the merge set
  `status` to `done`, `closedIn` to the release tag, and `updated` to today. A device checklist closes once every
  step on it has been checked (below).
- **Leave other plugins' items alone** unless the user asks, or to put the copy of a shared fix in the item that hands
  it over (above); if your work changes one, say so to the user.
- **Read again** after finishing a task (it catches handoffs and items the user closed on the page) and before a
  release (to collect its `release` items and the steps for the device checklists). After reading at the start and
  after a task, list the two or three open items you would do next, with their `effort`, and wait for the user to pick.
- **Write when you find it, not at the end:** work outside your plugin goes in an item at once, since a context summary
  or a crash loses it otherwise. Writes made at the same moment go in one `batch`. No progress notes in the middle of a
  task: the commits and the conversation hold those.
- **Hand it over with a ping.** After adding an item for another plugin, tell that plugin's conversation. Each one is
  titled with its plugin's name: `send_message` with `session_name` set to it and no `session_id` returns its session
  id; then send it the item's id and one line, with `priority` `later`. A conversation pinged this way notes the item
  and tells its user, and starts the work only when the user picks it. When no conversation has that title (and for an
  `all-` item), tell your user the item is waiting. The item is the record: a ping never replaces it.
- **`details` say what is open now:** where in the code, how to check it, and one line of what is done, with the
  commits. Rewrite them when that changes rather than adding dated notes under them, and keep them under about 2,000
  characters.
- **Device checklists:** one open `device` item per plugin and device, with the id `<prefix>-device-<device>`
  (`wcf-device-android-app`, `-tv`, `-desktop`, `-browsers`, `-ios`, …). Each step says what to do and what the user
  should see, and names the version it shipped in; a checklist may run past 2,000 characters, a short paragraph a
  step. A release adds its steps to the right checklist instead of opening an item of its own. The user checks rarely,
  one sitting per device, and marks the item done on the page once every step passed. After a partial sitting the user
  tells your conversation which steps passed: trim the list, and turn a step that failed into a fix.
- **The user writes the list too:** marks items done on the page (device checklists, mostly) and may add or edit
  items. Don't reopen an item the user closed; ask only when something was still pending on it.
- **Waiting on other work** (another plugin's change, a merge): `kind` `waiting`, with what it waits for named in
  `details`. It becomes `release`, or closes, once that work is in.
