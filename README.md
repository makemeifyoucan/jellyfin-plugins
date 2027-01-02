# Jellyfin plugins

Plugins for Jellyfin 12.x (built against 12.4, .NET 10). They work in Jellyfin's web client and in the official Android
app, which loads the same web client.

| Plugin | What it does |
|---|---|
| [DogEar](DogEar/README.md) | Turns a Books library into an audiobook player: progress per book, chapters, a player with speed, sleep timer and bookmarks, home rows, and metadata from Audible, iTunes, Open Library and Google Books without accounts or API keys. Called Audiobooks before it was published. |
| [Web Client Fixes](WebClientFixes/README.md) | Works around bugs in Jellyfin's web client until Jellyfin fixes them, for all media. Each fix has its own switch. DogEar recommends it. |
| [Home Load Probe](HomeLoadProbe/README.md) | Times how long the home screen takes to load on each device, to compare with and without other plugins. Off until you switch it on. |
| [Server Control Interface](ServerControlInterface/README.md) | Admin control from the dashboard. Its Restart dialog restarts now, when nobody is watching, after warning viewers, or at a set time. A card in the corner follows every restart until Jellyfin is back, and says whether every plugin loaded. *Sessions* shows who plays what and how (converting and why), the server's load, and stops playback or messages everyone; *Server health* reports low disks, missing library folders, failed plugins and tasks, crashes and errors in the log; *Server log* searches, filters and follows the log, each error with its exception; *Updates* lists newer versions of Jellyfin and of each plugin you installed, with what changed or its release notes, and installs a plugin's when you say so; *Settings backups* copies Jellyfin's, your libraries' and your plugins' settings before an install, at each stop and daily, and puts back the parts you pick. *Maintenance mode* lets only administrators in while you work, and shows everyone else your message. |

The versions below 1.0 are new to the public: please report what goes wrong.

## Install

In Jellyfin, open **Dashboard › Plugins › Manage Repositories** and add a repository with any name and this URL:

```
https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json
```

Then install the plugins you want on Jellyfin's **Plugins** page (under *Available*) and restart Jellyfin. They don't
update by themselves (Jellyfin's *Update Plugins* task skips them): install a newer version from the plugin's own page
there, under *Revision History*, or from Server Control Interface's *Updates* page, then restart Jellyfin.

To install by hand instead, download a plugin's zip from the Releases page (each plugin version is its own release,
for example *DogEar 0.5.0.0*), unzip it into a new folder in Jellyfin's
`plugins` folder named after the plugin and its version (for example `DogEar_0.5.0.0`), and restart Jellyfin. Each
plugin's README has the details.

## What the plugins send where

- Your server contacts others for two plugins only:
  - DogEar's metadata, from Audible, Audnexus, iTunes, Open Library and Google Books:
    - A book's title and author, or what you type instead in Identify, go to the sources listed in its settings,
      whenever it looks for the book: by itself, or because someone asks for matches or images.
    - A book's ASIN goes to Audible and Audnexus, and the id another source gave it to that source, whether or not the
      source is still listed: for the book's details, for its chapter times (off by default), and for the other books of
      its series, when someone opens the series or one of its books, and once a day for the series people have started
      while *New in Your Series* is on.
    - Covers are downloaded from the sources' image hosts, or from an address you give.
  - Server Control Interface's *Updates* page, when an administrator opens it, presses **Check again** or has just
    used **Install update** there: the server reads each plugin repository switched on in Jellyfin (as Jellyfin's own
    Plugins page does) and the list of Jellyfin's stable releases on `repo.jellyfin.org`. These requests name Jellyfin
    and its version, and say nothing about your plugins, users or media. **Install update** has Jellyfin read the
    repositories again, and download that plugin and any missing plugin pictures from the addresses they list.
- Devices send their reports to your own server only: playback diagnostics (DogEar), which fix stepped in and what its
  checks found (Web Client Fixes), and load times while the probe is on (Home Load Probe).
- On a device, DogEar's *New in Your Series* row loads its covers from the sources' image hosts, and so do its results in
  its Identify and in Jellyfin's image search.
- Server Control Interface's restart warnings and messages go to your own viewers' screens. *Server health* and *Server
  log* read the server's own log files where they are, and *Settings backups* keeps its copies on the server; one leaves
  it only when an administrator downloads it.

## Build

```
./build.sh --plugin DogEar  # one plugin: its build, its tests, its zip (day-to-day work)
./build.sh                  # every plugin together; needs the .NET 10 SDK, Node.js 22.8 or later and Python 3
./build.sh --refdir DIR     # offline, against a folder of Jellyfin's DLLs
```

It builds every plugin (each top-level folder with a `build.yaml`), or only the one `--plugin` names, runs their tests
(DogEar's include a real `ffmpeg` combine), and writes one release zip per plugin to `artifacts/`. Up to four test
suites run at once (`--jobs N` sets how many, and how many tests at most one of them runs at once itself; 1 when a test
fails only beside others), each shown in its usual place.
Rebuilding an unchanged version gives the same zip and checksum. What needs no build comes first, so a failure there
stops it at once: it installs the npm packages again if `node_modules` isn't what `package-lock.json` names
(`tools/npm-install.sh`; offline, with `--refdir`, it keeps what is installed, which must then hold acorn and the rest
already), runs the tests of the repository's own tools (`tools/tests/`), and checks each plugin's shipped `.js` files
against the organization rules in `CLAUDE.md` (maps, long sections, long functions: `tools/check-organization.js`). A
plugin's `tests/organization.json` lists what it still carries (`{}` when nothing); a plugin without it fails. Each
script must also stay the same code when sent without its comments (the opening `/* */` block, `//` comments, blank
lines and the white space around each line: `tools/strip.js`): nothing else in it spans lines, no string or template
literal text and no other `/* */` comment (`tools/check-served.js`, which prints each script's size whole and stripped).
That check also fails on a name declared twice in one function by a `var`, a function or a parameter, in one file or in
two parts of a script: the browser would take the later function for both without a word.
The strip has no JavaScript parser, so it leaves a `//` comment after code where only one could tell that it is a
comment, mostly after a division or a regular expression on the same line (`uncommented()` in `tools/strip.js` has the
whole list; `check-served.js` counts those left). The build strips every script a plugin embeds (`tools/strip-scripts.targets`, from
`Directory.Build.targets`), and stops on one outside the project's folder, or on two of one manifest name.
`tools/strip.js` then strips only what `check-served.js` checks, and stops the build on anything else: a plugin's own
scripts (its folder holds a `build.yaml`), files (not links) in its `Jellyfin.Plugin.*/` folder outside `bin/`, `obj/`
and `node_modules/` that it finds walking no linked folder (matched as the same file on disk, in whatever case its path
is written). Its server sends the resource as it is: stripped a second time, a script can lose more (`/* a */`, then `/*
b */` on the next line, loses `/* b */` too), which `check-served.js` finds. Once the plugins are built,
`tools/check-embedded.js` reads each DLL and compares its `.js` resources with what `tools/strip.js` leaves of the
plugin's scripts, byte for byte. One the DLL doesn't hold, or holds in any other form, stops the build. That the server
sends the resource as it is stays each plugin's own tests' to check. A build without the tests (`./build.sh --no-tests`,
a plain `dotnet build`) strips without these checks. Every build of a plugin that embeds a script needs Node.js 18.14 or
later, 19.4 or later in 19 (`tools/strip.js` says so on an older one): without it the build fails (`MSB3073`; on Linux,
the `node` command's exit code 127) rather than embed a script with its comments. The stripped copies are in the
project's `obj/<configuration>/net10.0/[<runtime identifier>/]stripped/`. A compiler, analyzer or NuGet restore warning
in a plugin's own project, an unused using included, fails its build, `build.sh`'s or a plain `dotnet build`
(`Directory.Build.targets`; NuGet's audit warnings excepted). While you fix one, a plain `dotnet build` of the plugin's
project with `-p:TreatWarningsAsErrors=false` builds past it (`build.sh` takes no such switch). The test projects
compile without .NET's code analyzers, one of which took over 5 minutes on DogEar's largest suite, and without the
compiler's null checks, 19 of the 24 seconds that suite's compile took. With `--refdir`, every plugin project and test
project compiles against the same Jellyfin DLLs from that folder, those of `Jellyfin.Controller`'s NuGet graph
(`Directory.Build.targets`), whatever its own project lists; a folder without `MediaBrowser.Controller.dll` stops the
build, naming it. `tools/dev-check.sh` compiles each plugin this way against a development build.

Each plugin is built, tested and run on its own while it is worked on: `--plugin`, and the live server with only that
plugin installed (below). Some tests load a sibling plugin when it is built, to check that the two work side by side;
with `--plugin` they leave it out. The tests of the repository's own tools are then skipped when they already passed, in
any worktree, with the files outside the plugins' folders, Node.js, .NET and the programs they use as they are. All the
plugins come together only in the final check before a release (*Releasing*, step 2), so a release is seen working
beside the others, and in `tools/dev-check.sh` on Jellyfin's next version (below).

### A script in parts

A long device script can be written as several files. `Web/x.js` stays the script the project embeds and the server
sends; beside it, the folder `Web/x/` holds its parts, and in `x.js` a line `// @include x/<path>.js` stands where each
goes. The build puts the parts in those places, then strips the whole, so devices get one script, the same as if it had
been written in one file.

- A part is written from the first column, and takes the indentation of the line that includes it. It holds whole
  statements, and no include line of its own.
- Every `.js` file under `x/` has its one line in `x.js`. A part with no line, a line with no part, or one named twice
  stops the build. The project embeds `x.js` alone (not `Web\**\*.js`): the build refuses a part embedded by itself.
- The organization rules hold for `x.js` and for each part by itself: a part over 500 lines opens with its own map.
- The parts share the names of the function they are in, so a name two of them declare stops the build (*Build*).
- What reads the script as devices get it, a test say, reads it whole: `whole(file).text` from `tools/strip.js` in
  Node.js, or `node tools/join.js <script.js> [<commit>]`, which prints it as it is or as it was at a commit.
  The checks name a finding by the part's own file and line, and `tools/check-moves.sh` compares the whole script, so
  code can move between parts.

### Checking the plugins in a real Jellyfin

Each check runs inside the build lock (below); the commands it runs:

```
JELLYFIN_LIVE_PLUGINS=DogEar ./tools/live-server.sh   # Jellyfin 12.4 at http://127.0.0.1:8096, one plugin installed
node tools/live-pages.js out                          # the installed plugins' settings pages, desktop and phone
./tools/live-media.py                                 # test media and their libraries (--sets ...,livetv for the guide)
node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js --budget <first>,<later> --android
JELLYFIN_LIVE_PLUGINS=none ./tools/live-server.sh     # no plugin installed: is the bug Jellyfin's own?
./tools/live-server.sh                                # every plugin installed: the final check before a release
./tools/live-server.sh stop
```

`live-server.sh` downloads Jellyfin's portable Linux build (from `repo.jellyfin.org` and its mirrors), runs the
first-run setup with a throwaway `admin` account, and installs each plugin's zip for the version its `build.yaml`
names (only the plugin folders `JELLYFIN_LIVE_PLUGINS` names, when set, removing the others; `none` installs none and
removes every other plugin in its data folder, and a name that is no plugin folder, or a missing zip for a plugin to
install, stops it before it downloads or stops anything); it lists the plugins that loaded. A start runs only under
the build lock (`tools/build-lock.sh`), taken around the whole check, which stops the server however it ends:
`flock -o "$(tools/lock-path.sh)" bash -c 'trap "./tools/live-server.sh stop" EXIT; ./tools/live-server.sh && ...'`
(`tools/lock-path.sh` prints the lock's path: in the main checkout's `.git`, from a worktree too). Outside it, the script refuses and prints that command. `build.sh`, `dev-check.sh`,
`ServerControlInterface/tools/live-two-copies.sh` and `live-server.sh stop` take the lock themselves
(`build_lock_enter`), waiting while another build or check holds it.
`live-pages.js` signs in, opens the settings page of each of this repository's plugins the server lists, saves
screenshots and fails on a page that doesn't open, a script error, or a plugin listed but not active.
`live-start.js` times a device script's start (its evaluation on the main thread, from a Chromium trace with the CPU
slowed 4 times) over first visits and reloads, as a browser and with `--android` as the app (the app's own scripts
included, `nativeshell.js` and the rest of its assets, from `../jellyfin/jellyfin-android` or `$JELLYFIN_ANDROID`), and
fails when a median passes its budget in ms or the script throws: the start-up check of every device script over 2,000
lines (`CLAUDE.md`, *Scripts every device loads*). It also prints the script's time with its later work during the load
(the browser's calls into its listeners and timers; not its promise callbacks, or jellyfin-web's calls into its
wrappers), held to a budget with `--total`; `--init <file>` runs a plugin's own set-up in the page first (every feature
on, say), and `--init-module <file>` does the same from a Node module that works the set-up out first: it exports
`page`, the function the page runs, and `arg`, what `page` is called with or a function that returns it (the fix ids
read from the plugin's script, say). It runs with the plugin alone, or with `--together` and every plugin installed in
the final check before a release.
`live-media.py` gives the server something to play: short files made with ffmpeg under `/tmp/jellyfin-live/media`
(movies, among them one with an external subtitle and one mkv with two audio tracks; a series of six 8 s episodes; an
album; DogEar's three books, one an `.m4b` with chapters; with `--sets` naming `livetv`, 24 channels and a guide with
programmes on both sides of now), a library for each set (Live TV gets a tuner and a guide instead), and a wait for the
scan. It makes only what is missing, so it can run before every check (a file another `jellyfin-live*` folder beside it
already has is hard-linked from there, so a development build's folder takes the stable one's and the other way round:
the folders share those files, which are never changed in place, and a file is matched by its path, so after changing
how one is made, remove it from every such folder), and writes `media/items.json`, each item's id by its path under
`media/` (ids follow the path, so they stay the same from container to container). `--files-only` makes the files alone.
Device behaviour (the Android app, TVs) still needs real devices.

### Checking against Jellyfin's next version

Users run Jellyfin's current stable version, so every release is checked on it (12.4 today), never on a development
build. Jellyfin's next version is checked on its **release candidates** first: an RC is feature-frozen and is what
users will get, and Jellyfin has spent weeks on them (12.0 had seven, over eleven weeks), time to fix a plugin or report
a bug before the release. Its weekly **unstable** builds are checked only when something calls for it: before a plugin
release that starts using a jellyfin-web function or server interface, to confirm that Jellyfin fixed a bug a fix
works around before it is retired, or when a Jellyfin change touches what the plugins use (the plugin interfaces,
plugin loading, how `index.html` is served). A plugin built for 12 loads on a newer server (Jellyfin loads it when its
`targetAbi` is no newer than the server, `PluginManager.cs:755`), so only running it there shows what changed under it.

```
./build.sh --no-tests                                 # the zips, as users install them
./tools/dev-check.sh 13.0-rc1                         # or unstable, unstable-<YYYYMMDDHH>
export JELLYFIN_VERSION=13.0-rc1 JELLYFIN_LIVE_DIR=/tmp/jellyfin-live-13.0-rc1   # a plugin's own checks on it, alone:
flock -o "$(tools/lock-path.sh)" bash -c \
    'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=DogEar; ./tools/live-server.sh && <checks>'
unset JELLYFIN_VERSION JELLYFIN_LIVE_DIR              # back to the stable server
```

`dev-check.sh` compiles each plugin against the build's own DLLs (in a temporary worktree, so `artifacts/` stays as it
is), installs every plugin's zip on it, and checks that each loads, that `live-media.py`'s media is scanned, and that
every settings page opens. `live-server.sh` takes the build as `JELLYFIN_VERSION`: `unstable` (the latest weekly build),
`unstable-<YYYYMMDDHH>`, or a release candidate, looked up under `repo.jellyfin.org`'s `preview/`; each runs in a folder
of its own (`/tmp/jellyfin-live-<build>`), so the stable server's data stays as it is (it refuses a folder holding
another build's data, which Jellyfin migrates to its own version). `dev-check.sh` takes the build lock itself, and
`live-server.sh` starts only under it, as every live check does (CLAUDE.md *The lock*). `dev-check.sh` ends by naming the build and its folder: a plugin's own
checks on it set both, as above. `JELLYFIN_LIVE_DIR` is how the other live tools (`live-media.py`, a plugin's own)
find that folder, and for `unstable` the build named (`unstable-<YYYYMMDDHH>`) keeps a weekly build that lands in
between from starting another folder. A weekly scheduled check (Plugin TODOs, `all-task-jellyfin-next-watch`) watches
for release candidates and, at each one, runs `dev-check.sh` and hands each plugin its own checks on it, with that
plugin alone.

### jellyfin-web's own tests and build

To run jellyfin-web's own tests or build (to see a bug in Jellyfin's code run, say): its `npm ci` stops on
`classlist.js`, a GitHub archive download (for old browsers) that the session's GitHub access refuses, and it expects
Node 24 and npm 11 (the environment has Node 22). Work in a copy, so `../jellyfin/jellyfin-web` stays as cloned:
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
Checked on jellyfin-web `v12.4`, the clone the environment makes (December 2026), with Node 22: `npm ci` takes about 40
seconds, `npm test` passes (164 tests), and `npm run build:development` builds in about a minute. The `sed` line
matters only to a build: the tests don't load `src/lib/legacy/index.ts`.

## Releasing

Each plugin version is its own GitHub release, tagged `<plugin>-<version>` (for example `dogear-0.5.0.0`), with the
plugin's zip as its asset. A release goes through a pull request, and the GitHub release is created **before** the pull
request is merged, so `main`'s `manifest.json` never lists a version Jellyfin can't download yet:

1. On a branch, bump the version: `build.yaml` (with a changelog line) and the csproj. Then the release's reviews
   (`docs/reviews.md`): the security review first, when the plugin's C# changed, then the rounds, with the live checks
   before the final one.
2. The final check, the one time every plugin is built and tested together: `./build.sh --manifest --release <Folder>`
   (one `--release` for each plugin released) builds them all, runs every test (the side-by-side ones included), adds
   the new version to `manifest.json`, and writes the zip and its release notes to `artifacts/`. A release that changes
   a settings page or a device script is also checked live with every plugin installed (the final check's live part:
   `./build.sh`, then `./tools/live-server.sh`, inside the build lock: *Checking the plugins in a real Jellyfin*). That
   part comes before this step and before its review's final round (`docs/reviews.md`), so that a review reads the fix
   of what it finds; after the round, only what changed since. Just before this step, read the changelog line again: the
   reviews can have changed what it says.
   Versions already listed are left alone. A plugin `--release` names whose build changed under its listed version, or
   didn't change at all, stops it and asks for a new version number; another plugin's changed build only gets a warning,
   as not released (a plugin changes after its release until its next version is set). Run it once per version
   (packaging a new version stamps the time, so a second run gives a new checksum), and commit `manifest.json` on the
   branch, with the security review's line in the message (`docs/reviews.md`).
3. If `main` has moved, merge it into the branch and run `./build.sh` again: the new version must report `unchanged`,
   the same zip `manifest.json` lists.
4. Open a pull request.
5. Create the GitHub release at the pull request's head commit, not `main`, with exactly that zip (its MD5 is in
   `manifest.json`) and the notes, as a pre-release:
   `gh release create <tag> artifacts/<zip> --target <head commit> --title "<Name> <version>" --notes-file
   artifacts/<tag>.notes.md --prerelease`. On the website, a link fills the form in:
   `https://github.com/<owner>/<repository>/releases/new?tag=<tag>&target=<branch>&title=<title>&prerelease=1&body=<notes>`,
   each value URL-encoded (a `/` as `%2F`). Without `target` the release is made on `main`, and has to be deleted with
   its tag. By hand: *Target*, the *Branches* tab, the pull request's branch. Attach the zip under its own name: a
   second download of it is saved as `<name> (1).zip`, which GitHub publishes as `<name>.1.zip`, and Jellyfin's
   download fails.
6. Check the release: its tag points at the head commit, and its zip's MD5 matches `manifest.json`.
7. Merge the pull request with a merge commit (not squash or rebase, which would leave the tagged commit outside
   `main`'s history). Only now does Jellyfin see the new version.
8. Check `main`: the tagged commit is in its history, its `manifest.json` lists the version, and the zip downloaded
   through that entry's `sourceUrl` has the listed MD5.

## Adding a plugin

Give it a top-level folder like the others: a `build.yaml` (name, a new GUID, version, `targetAbi`, owner, changelog,
the DLL under `artifacts`, and the `image` Jellyfin shows on its plugin pages: a 16:9 PNG in the folder, drawn in
`tools/plugin-images.html` and rendered with `node tools/plugin-images.js`), the project in `Jellyfin.Plugin.<Name>/`
(its NuGet `Jellyfin.Controller` reference only: `Directory.Build.targets` gives it the `--refdir` ones), and tests in
`tests/<Suite>/` (a .NET program) and `tests/js/*.test.js`, and `tests/organization.json` (`{}`, or the list its first
build prints: `tools/check-organization.js`): each test prints a failing check on a line that starts with `FAIL`, ends
with "N passed, M failed", and exits non-zero on a failure, which is what `build.sh` shows of it. A JS suite gets that
from `tools/checks.js` (`const { check, run } = require('../../../tools/checks').checks()`, then `run(async () => {
... })`): each FAIL detail on its line, a stray promise rejection or a run that stops early as a FAIL naming where
(`onPass`, `onRejection` and `pageErrors`, which counts a rejection as the open page's error, are in its header). A
suite that runs git, or a script that does, calls `onlyScratchGit(scratch)` first (`tools/scratch-git.js`): run from a
git hook, it would otherwise act on the real repository. A suite of a script that takes the build lock holds and waits
for a scratch one with `tools/hold-lock.js`. A suite of a script that plays media can take the browser's
media elements and jellyfin-web 12.4's playbackManager from `tools/fake-jellyfin.js` (its header says how), with a list
of players (`options.players`, another device's among them; with it, the queue, the tracks and quality of a stream, and
the plugins asked before a play are 12.4's too), named gates that hold a server round trip (`options.hold`,
`pm.release`), and Jellyfin's own audio and video players, written from 12.4, from `tools/fake-jellyfin-players.js`
(`makeHtmlAudioPlayer`, `makeHtmlVideoPlayer`; its header says what each leaves out), which play HLS through a stand-in
for hls.js where a test gives them one (`tools/fake-hls.js`). `build.sh` and `tools/package.py` find it by its
`build.yaml`. Its project embeds its device scripts (`<EmbeddedResource Include="Web\x.js" />`), which the build strips,
and it sends each resource as it is (*Build*). Add the project to the solution with `dotnet sln jellyfin-plugins.sln add
<Folder>/Jellyfin.Plugin.<Name>` and a row to the table above. Its settings page follows *Settings pages* below, with a
jsdom test of it in `tests/js/page.test.js` (it loads and saves the settings).

## Settings pages

Every plugin's settings page (`Configuration/configPage.html`) follows one design, that of Jellyfin 12's own dashboard,
so the plugins look like each other and like Jellyfin. Copy from the page nearest to yours: Web Client Fixes' for a
long list of switches, DogEar's for a long form, Home Load Probe's for a short form with results, Server Control
Interface's for a page of live state.

- **Jellyfin's classes first.** The title is `h2.sectionTitle` in a `sectionTitleContainer flex align-items-center`,
  each part's `h3.sectionTitle`, in such a row too when it has buttons. Jellyfin keeps a `form` to 54em
  (`site.scss:134-136`, v12.4), narrower than the parts outside it: give it `max-width: none`. Switches in
  `checkboxContainer`, with `checkboxContainer-withDescription` and a `fieldDescription checkboxFieldDescription` when
  they need a sentence. Fields in `inputContainer` and `selectContainer`. Tables are `detailTable` with
  `detailTableHeaderCell` and `detailTableBodyCell`. A notice is an `infoBanner`, quiet text `secondaryText`, a link
  `button-link`.
- **Panels.** Each part of a page is a heading and, under it, a panel: a `div` with Jellyfin's class `paperList`, right
  in every theme, and padding of its own (`1em 1.25em`, `1em` at the sides on phones). A check's verdict and the short
  facts beside it have their heading inside the panel; a panel of filters, or with the one switch that governs the
  others, has none. Things in a panel are divided by 1px `--jf-palette-divider` lines. A long word breaks inside its
  panel (`overflow-wrap: break-word`; `anywhere` for a path, a file name or a result), or it scrolls a phone's page
  sideways.
- **Text colours.** A page's own text is Jellyfin's secondary colour: titles, labels and values take
  `--jf-palette-text-primary`, small print stays as it is, at .92em. A value with nothing to report ("never", "0",
  "Off") is faded with `opacity: .7`, since `secondaryText` quiets nothing where a theme's two colours are the same
  (4.5:1 still on Dark).
- **Buttons.** Save is `raised button-submit block`. A part's action is `raised`, and so are another way to do it
  (*Upload a copy…* beside *Back up now*) and the way out of a form (*Keep playing*, *Cancel*). Side actions on what is
  shown (Clear, Download, Delete…) are `button-flat`. Jellyfin shows nothing when a flat button has the keyboard's
  focus, so the page does: `--jf-palette-secondary-main` behind it, its words in `--jf-palette-secondary-contrastText`,
  as on Save.
- **Colours only from Jellyfin.** Use those classes and Jellyfin's theme variables, each with a fallback:
  `var(--jf-palette-warning-main, #f2b01e)`, `var(--jf-palette-error-light, #f44336)` and
  `var(--jf-palette-divider, rgba(255, 255, 255, .12))`. Never hand-pick a colour, so every Jellyfin theme applies.
  Layout goes in one `<style>` at the top of the page, scoped under the page's id (`#MyPluginPage .myGap { … }`), not
  in `style=""` attributes.
- **Settings first, then results.** Read-only parts (status, library health, measurements) come after the settings,
  each with its action button beside its heading: below them, or beside them from 75em wide when both are short enough
  to be seen together. A long form of parts stands in two columns there (DogEar's); a long list of switches stays in
  one. A result that belongs to one switch sits beside that switch instead (*A long list of switches*, below).
- **Fields.** A field that belongs to a switch is right under it, from its label's indent (DogEar's *Smart rewind* and
  *Rewind on resume*). A number's field is short (8em to 16em), not as wide as the page.
- **Save stays in view** on a form many screens long (Web Client Fixes', DogEar's): `position: sticky` at the bottom,
  on the page's ground (`--jf-palette-background-default`). That takes three things (copy them from either page): the
  page's `div[data-role=content]` is `overflow: visible`, since Jellyfin hides its overflow from 50em wide, which stops
  a sticky part; Save sits above the now-playing bar while one shows; and `scroll-padding-bottom` on `html` keeps what
  the Tab key reaches clear of both. Jellyfin keeps a page it left in the document, only hidden, so that rule is
  `html:has(#MyPluginPage:not(.hide)) { … }`. It reads the now-playing bar's height from a variable, which is set on
  `html` for that reason. These two are the only rules not scoped under the page's id.
- **A long list of switches** that each have a result of their own (Web Client Fixes' fixes): a panel for each group,
  its name and count above it ("Android 12 fixes"). A row is a `div` with the id its result is found by
  (`data-fix="<id>"`), so the page keeps no list of its own, and holds the switch, its result beside it (under it on
  phones, from the label's indent), and at the row's end an arrow (`<details>`, its `summary` with an `aria-label`) that
  opens what the switch is about. The result says only what there is to report: nothing beside a switch that is simply
  on, or that the server says nothing about; "Off", "Retired", what it did and when; for one changed and not saved, a
  dot and "Turns off when you save". One line above the list sums it up and says what an empty row means. **Search** and
  **Show** (a select: what stepped in, is being checked, is off) hide rows and whole groups, never what Save writes;
  Enter in Search doesn't save, a curled apostrophe finds a straight one, and nothing found says so
  (`role="status"`). A setting that governs every switch sits in a panel of its own above the list, and says the same
  under its description when changed.
- **Words first.** A switch's label says what the user gets or sees, in a few words; detail goes in its description;
  a long explanation goes under a *Details* toggle (`<details class="fieldDescription checkboxFieldDescription">`
  with `<summary class="button-link focusable">Details</summary>`). States are words: a warning-coloured dot sits
  beside the words for something in progress or needing attention, and a failure is error-light text.
- **Pages of their own.** A plugin's tools that aren't settings (Server Control Interface's *Sessions*, *Server
  health*, *Server log*, *Updates* and *Settings backups*) are pages of their own in the dashboard's side panel
  (`EnableInMainMenu` and a Material icon, `MenuIcon`), each with an intro saying what it shows. Jellyfin 12.4 lists
  every such page under Plugins, whatever `MenuSection` says (jellyfin-web v12.4, `PluginDrawerSection.tsx:47-57`);
  Server Control Interface's own script puts its five beneath Dashboard instead, on a page that loads the script. A
  page that shows live state says how often it updates and only asks the server while it is open and the tab is in
  front; a page that checks something slow asks once when opened and has a **Check again** button beside its heading.
- **A findings list:** a check's results as sentences, worst first, each saying what is wrong, where, and what to do
  about it ("SCI Gone: /media/gone isn't there. Is the drive or share mounted?"). Each starts with a Material icon in
  its state's colour (error-light or warning), beside words that say the same. The panel opens with the verdict: a
  larger icon (success when nothing is wrong, the accent for news such as an update) and a heading that counts them in
  words ("2 problems and 1 thing to look at"), or says "Nothing wrong found" with nothing under it. While checking
  again, the icon goes back to the hourglass. The detail sections follow, each with a faded line when it has nothing to
  show ("None failed the last time they ran.").
- **A share of something** (a disk's use, the server's load, how far something has played): a 4px bar beside words that
  give the figure, so nothing is said by the bar alone. It shows the share used, also where the words give what is
  free. It is in the accent, or in the success, warning or error-light colour when the share means that.
- **An action on one row:** a button at the row's end ("Stop…", the ellipsis because it asks first) opens a form in a
  row under it, across every column: an optional field, then the action named by what it does ("Stop playback", `raised
  button-submit`) and a way out named by what stays ("Keep playing"). The field takes the focus. While the form is
  open, refreshing leaves that table alone. A row that can't take the action says why in faded words instead of a
  button ("Takes no commands").
- **A button that picks a file** (Server Control Interface's **Upload a copy…** on *Settings backups*): a `raised`
  button like the ones beside it, with an ellipsis because it opens the browser's file picker. The file input itself is
  hidden (`class="hide"`) and offers only the page's kind of file (`accept=".zip"`); the server still checks what it
  gets. The input is emptied before the picker opens, so the same file can be picked again. Picking a file sends it at
  once, as base64 text (`ApiClient.ajax` can't send a file); in a form it goes with Save instead (DogEar's *Upload
  cover*, by `fetch`). While the file is sent the button is disabled; after that it takes the focus back only if it had
  it and nothing else has it now. The page's result line (`role="status"`) says how it goes: "Uploading *file name*…",
  then what came of it and where it is ("Uploaded. The copy is at the top."), or, in error-light text, why it wasn't
  taken and what to do ("That isn't a settings copy. Choose the zip that Download saved, as it was saved."). A file over
  the server's limit is refused before it is sent. When a file could do harm, the page says which ones to trust ("Upload
  only copies you downloaded yourself").
- **Facts:** names and values (a version, a path, "Running for") are a two-column `detailTable` with no header row,
  the name in the first column; they stay two columns on phones.
- **A result line that takes the focus** of a button that goes isn't `display: none` while empty: it has no margin then,
  so it takes no room.
- **A mark on a table's row** (an inset `box-shadow`) goes on its first cell, since a `detailTable` collapses its
  borders and such a row shows no shadow of its own; under 40em, where the row is a block, on the row.
- **Phones.** Long checkbox labels wrap (`.emby-checkbox-label { height: auto; min-height: 2.35em; padding-top: .35em;
  padding-bottom: .35em; }`), and a description starts under its label, not its box (`padding-left: 2.6em` at .92em).
  Tables sit in an `overflow-x: auto` box, and under 40em each row becomes a block, its first cell in bold as its
  title. The other values each have their column's name: beside them, or above them, three to a line, in a table of
  numbers (Home Load Probe's `table()` helper). Empty cells are hidden. No page scrolls sideways.

What a plugin adds to jellyfin-web follows the same rules, built from Jellyfin's own parts (cards, list items, action
sheets, its Now Playing buttons). The parts Jellyfin has no counterpart for, first used by DogEar's *Listening stats*:

- **Stat tiles:** a `secondaryText` label over a 1.6em semibold value, in a grid of tiles at least 9em wide. Values are
  words with their unit ("2h 5m", "3 days", "None"); less than the smallest unit says so ("Under 1m") instead of
  rounding up.
- **Charts:** one series in the accent (`--jf-palette-primary-main`), thin columns from one baseline with 2px gaps and
  4px rounded tops, Jellyfin dividers top and bottom, and the largest value named at the top instead of an axis. Each
  column is a button that shows its value and day in a tip (`--jf-palette-background-paper`) on hover and focus, and
  says them to screen readers. No second axis, no legend for a single series.
- **Badges:** a short word ("New") in the accent with `--jf-palette-primary-contrastText`, 0.75em semibold, 4px
  radius, after the title it marks.
- **Playing on another device:** while a player controls a book on another device (Jellyfin's *Cast to device*), a
  line of the player's own text names it: Jellyfin's Material `cast` icon at 1.3em in `--jf-palette-text-secondary`,
  then the device's name as Jellyfin's cast menu gives it ("Chrome"), with "Playing on Chrome" as its tooltip. No
  colour of its own: Jellyfin's cast button in the header already shows the connection in the accent.
- **The corner card:** a status card fixed bottom right (above Jellyfin's now playing bar when it shows), first used by
  Server Control Interface's restart card. `--jf-palette-background-paper`, a 1px divider border, 8px radius, 22em wide
  (full width under 40em). A heading line with a dot in front (warning while in progress, success when done,
  error-light on a failure), a tabular clock and a × to hide it. Steps under it are a row of labels on 3px bars:
  done in the accent, the current one in warning with its label in `ink` and `aria-current="step"`. Actions sit bottom
  right, the main one in the accent. It is `role="status"`, so screen readers hear each change.
- **A short-lived button over the page** (DogEar's **Back to 1:23:45**, after a jump of more than a minute in a book,
  but not by its skip buttons): it offers to undo what may have been a mistake, and goes by itself. Jellyfin's `raised`
  button as a pill (2em radius) with a soft shadow (`0 2px 8px rgba(0, 0, 0, 0.5)`), a Material icon (`undo`) in the
  words' own colour before words that name where it leads. It is over the page and a phone's chapter list (`z-index:
  1001`), under dialogs. It is centred, 16px above Jellyfin's now-playing bar, DogEar's Up next card while that shows,
  or the bottom of the window when neither shows. On a phone's player page it sits at the bottom of the cover's box,
  clear of the controls; with the controls beside the cover (a phone on its side, a tablet) it is no wider than that
  box, its words on two lines if need be. It shows for 10 seconds, counted only while the page is seen, then fades out
  over 0.3 seconds. It goes sooner once there is nothing to undo: the listener is back at that place, by the button or
  not, or the book no longer plays here. It is in a `role="status"`, for screen readers. It doesn't take the focus as it
  comes; if it has the focus as it goes, a TV remote's focus moves on to the page. Only for an undo the user can do
  without: what they must see or answer goes in the page, a dialog or the corner card.
- **A screen over everything:** when the page can't be used at all (Server Control Interface's maintenance screen),
  *A dialog of the plugin's own*'s panel centred on Jellyfin's page ground (`--jf-palette-background-default`, not a
  dimmed backdrop: what's behind is broken), with a 1px divider border, above everything jellyfin-web shows, its
  loading spinner included (hidden while the screen shows). A heading saying what is going on, the administrator's
  words, what happens next ("This page carries on by itself when it's over"), and one way out named by what it's for
  ("Sign in as an administrator"). It goes by itself when the reason is gone, back to where the user was.
- **Filters above a long table** (Server Control Interface's *Server log*): one wrapping flex row of Jellyfin's own
  fields with their labels (`emby-select`s, a search `emby-input` given twice the room, an `emby-checkbox` last), which
  stack on phones. Filtering and searching run on the server, a search when typing pauses (400 ms) or at Enter. Under
  the row, one sentence says what is shown ("The newest 200 entries: warnings and errors, matching "image"."), and
  nothing found says so in the same words. More comes from a **Show older** `button-link` under the table, not paging.
- **A table that follows:** a *Follow* checkbox adds what's new at the top, each new row marked by a 3px
  `--jf-palette-primary-main` line at its left (*A mark on a table's row*, above), and says so in the sentence
  ("Following: new entries come in at the top."). It asks only while the page is open and the tab is in front, and
  keeps a bounded number of rows.
- **A dialog of the plugin's own:** where jellyfin-web's dialog isn't loaded (the React dashboard), as Server Control
  Interface's Restart dialog: a centred `--jf-palette-background-paper` panel, 34em wide, on a dark backdrop, with
  `role="dialog"`, `aria-modal`, focus kept inside, and Escape or the backdrop to cancel. A choice inside it uses *A
  choice of one, with descriptions* (below). The main button names exactly what it will do ("Restart in 5 minutes",
  "Restart now, stopping 2 streams").
- **A choice of one, with descriptions** (DogEar's *Combine or convert*): Jellyfin's own radio (`emby-radio`) loads
  only with the pages that use it and has no line for a description, so each option is a `listItem listItem-button`
  with `role="radio"` and `aria-checked`, in a `role="radiogroup"` under an `h2.sectionTitle`: Jellyfin's Material
  `radio_button_checked` / `radio_button_unchecked` icon (checked in the accent), the label in `listItemBodyText`, its
  description in `listItemBodyText secondary`, and the value in use named in `listItemAside` ("Current"). An option
  that can't be picked is `disabled` and faded with `opacity: .7`. With no sensible default nothing is picked, and the
  action button says what's missing ("Pick a format") until something is.

## Licence

GPL-3.0, see [LICENSE](LICENSE). DogEar's `jellyfin-fallback.css` is compiled from the stylesheets of
[jellyfin-web](https://github.com/jellyfin/jellyfin-web) (GPL-2.0-or-later) and is used here under GPL-3.0.
