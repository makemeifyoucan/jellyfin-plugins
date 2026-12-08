# Jellyfin plugins

Plugins for Jellyfin 12.x (built against 12.4, .NET 10). They work in Jellyfin's web client and in the official Android
app, which loads the same web client.

| Plugin | What it does |
|---|---|
| [DogEar](DogEar/README.md) | Turns a Books library into an audiobook player: progress per book, chapters, a player with speed, sleep timer and bookmarks, home rows, and metadata from Audible, iTunes, Open Library and Google Books without accounts or API keys. Called Audiobooks before it was published. |
| [Web Client Fixes](WebClientFixes/README.md) | Works around bugs in Jellyfin's web client until Jellyfin fixes them, for all media. Each fix has its own switch. DogEar recommends it. |
| [Home Load Probe](HomeLoadProbe/README.md) | Times how long the home screen takes to load on each device, to compare with and without other plugins. Off until you switch it on. |

The versions below 1.0 are new to the public: please report what goes wrong.

## Install

In Jellyfin, open **Dashboard › Plugins › Repositories** and add a repository with any name and this URL:

```
https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json
```

Then install the plugins you want from the **Catalog** and restart Jellyfin. New versions appear there as updates.

To install by hand instead, download a plugin's zip from the Releases page (each plugin version is its own release,
for example *DogEar 0.5.0.0*), unzip it into a new folder in Jellyfin's
`plugins` folder named after the plugin and its version (for example `DogEar_0.5.0.0`), and restart Jellyfin. Each
plugin's README has the details.

## What the plugins send where

- Nothing leaves your server except DogEar's metadata lookups: a book's title, author or ASIN goes to the metadata
  sources you leave switched on in its settings (Audible and Audnexus, iTunes, Open Library, Google Books).
- Devices report to your own server only: playback diagnostics (DogEar), which fix stepped in (Web Client Fixes), and
  load times while the probe is on (Home Load Probe).

## Build

```
./build.sh --plugin DogEar  # one plugin: its build, its tests, its zip (day-to-day work)
./build.sh                  # every plugin together; needs the .NET 10 SDK, Node.js and Python 3
./build.sh --refdir DIR     # offline, against a folder of Jellyfin's DLLs
```

It builds every plugin (each top-level folder with a `build.yaml`), or only the one `--plugin` names, runs their tests
(DogEar's include a real `ffmpeg` combine), and writes one release zip per plugin to `artifacts/`. Rebuilding an
unchanged version gives the same zip and checksum. What needs no build comes first, so a failure there stops it at
once: it installs the npm packages again if `node_modules` isn't what `package-lock.json` names
(`tools/npm-install.sh`; offline, with `--refdir`, it keeps what is installed, which must then hold acorn and the rest
already), runs the tests of the repository's own tools (`tools/tests/`), and checks each plugin's shipped `.js` files
against the organization rules in `CLAUDE.md` (maps, long sections, long functions: `tools/check-organization.js`). A
plugin's `tests/organization.json` lists what it still carries; until it has one, the findings are only printed. A
compiler, analyzer or NuGet restore warning in a plugin's own project, an unused using included, fails its build,
`build.sh`'s or a plain `dotnet build` (`Directory.Build.targets`; NuGet's audit warnings excepted). While you fix one,
a plain `dotnet build` of the plugin's project with `-p:TreatWarningsAsErrors=false` builds past it (`build.sh` takes no
such switch).

Each plugin is built, tested and run on its own while it is worked on: `--plugin`, and the live server with only that
plugin installed (below). Some tests load a sibling plugin when it is built, to check that the two work side by side;
with `--plugin` they leave it out. All the plugins come together only in the final check before a release (*Releasing*,
step 2), so a release is seen working beside the others.

### Checking the plugins in a real Jellyfin

```
JELLYFIN_LIVE_PLUGINS=DogEar ./tools/live-server.sh   # Jellyfin 12.4 at http://127.0.0.1:8096, one plugin installed
JELLYFIN_LIVE_PLUGINS=DogEar node tools/live-pages.js out   # its settings page in the real dashboard, desktop and phone
node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js --budget <first>,<later> --android
./tools/live-server.sh                                # every plugin installed: the final check before a release
./tools/live-server.sh stop
```

`live-server.sh` downloads Jellyfin's portable Linux build (from `repo.jellyfin.org` and its mirrors), runs the
first-run setup with a throwaway `admin` account, and installs each plugin's zip for the version its `build.yaml`
names (only the plugins `JELLYFIN_LIVE_PLUGINS` names, when set, removing the others); it lists the plugins that loaded.
`live-pages.js` signs in, opens each settings page, saves screenshots and fails on a page that doesn't open or a script
error. `live-start.js` times a device script's start (its evaluation on the main thread, from a Chromium trace with the
CPU slowed 4 times) over first visits and reloads, as a browser and with `--android` as the app (the app's own scripts
included, `nativeshell.js` and the rest of its assets, from `../jellyfin/jellyfin-android` or `$JELLYFIN_ANDROID`), and
fails when a median passes its budget in ms or the script throws: the start-up check of every device script over 2,000
lines (`CLAUDE.md`, *Scripts every device loads*). It also prints the script's time with its later work during the load
(the browser's calls into its listeners and timers; not its promise callbacks, or jellyfin-web's calls into its
wrappers), held to a budget with `--total`; `--init <file>` runs a plugin's own set-up in the page first (every feature
on, say), and `--init-module <file>` does the same from a Node module that works the set-up out first: it exports
`page`, the function the page runs, and `arg`, what `page` is called with or a function that returns it (the fix ids
read from the plugin's script, say). It runs with the plugin alone, or with `--together` and every plugin installed in
the final check before a release.
Device behaviour (the Android app, TVs) still needs real devices.

## Releasing

Each plugin version is its own GitHub release, tagged `<plugin>-<version>` (for example `dogear-0.5.0.0`), with the
plugin's zip as its asset. A release goes through a pull request, and the GitHub release is created **before** the pull
request is merged, so `main`'s `manifest.json` never lists a version Jellyfin can't download yet:

1. On a branch, bump the version: `build.yaml` (with a changelog line) and the csproj.
2. The final check, the one time every plugin is built and tested together: `./build.sh --manifest --release <Folder>`
   (one `--release` for each plugin released) builds them all, runs every test (the side-by-side ones included), adds
   the new version to `manifest.json`, and writes the zip and its release notes to `artifacts/`. A release that changes
   a settings page or a device script is also checked live with every plugin installed (`./tools/live-server.sh`).
   Versions already listed are left alone. A plugin `--release` names whose build changed under its listed version, or
   didn't change at all, stops it and asks for a new version number; another plugin's changed build only gets a warning,
   as not released (a plugin changes after its release until its next version is set). Run it once per version
   (packaging a new version stamps the time, so a second run gives a new checksum), and commit `manifest.json` on the
   branch.
3. If `main` has moved, merge it into the branch and run `./build.sh` again: the new version must report `unchanged`,
   the same zip `manifest.json` lists.
4. Open a pull request.
5. Create the GitHub release at the pull request's head commit, not `main`, with exactly that zip (its MD5 is in
   `manifest.json`) and the notes, as a pre-release:
   `gh release create <tag> artifacts/<zip> --target <head commit> --title "<Name> <version>" --notes-file
   artifacts/<tag>.notes.md --prerelease`. On the website: *Target*, the *Branches* tab, the pull request's branch.
6. Check the release: its tag points at the head commit, and its zip's MD5 matches `manifest.json`.
7. Merge the pull request with a merge commit (not squash or rebase, which would leave the tagged commit outside
   `main`'s history). Only now does Jellyfin see the new version.
8. Check `main`: the tagged commit is in its history, its `manifest.json` lists the version, and the zip downloaded
   through that entry's `sourceUrl` has the listed MD5.

## Adding a plugin

Give it a top-level folder like the others: a `build.yaml` (name, a new GUID, version, `targetAbi`, owner, changelog,
the DLL under `artifacts`, and the `image` Jellyfin shows on its plugin pages: a 16:9 PNG in the folder, drawn in
`tools/plugin-images.html` and rendered with `node tools/plugin-images.js`), the project in `Jellyfin.Plugin.<Name>/`,
and tests in `tests/<Suite>/` (a .NET program printing "N passed, M failed") and `tests/js/*.test.js`. `build.sh` and
`tools/package.py` find it by its `build.yaml`. Add the project to the solution with `dotnet sln jellyfin-plugins.sln
add <Folder>/Jellyfin.Plugin.<Name>` and a row to the table above. Its settings page follows *Settings pages* below,
with a jsdom test of it in `tests/js/page.test.js` (it loads and saves the settings).

## Settings pages

Every plugin's settings page (`Configuration/configPage.html`) follows one design, so the plugins look like each other
and like Jellyfin. Web Client Fixes' page is the reference; DogEar's and Home Load Probe's follow it.

- **Jellyfin's classes first.** The title in `sectionTitleContainer` with `h2.sectionTitle`. Each section a
  `verticalSection verticalSection-extrabottompadding` with an `h3.sectionTitle` (the last before Save a plain
  `verticalSection`). Switches in `checkboxContainer`, with
  `checkboxContainer-withDescription` and a `fieldDescription checkboxFieldDescription` when they need a sentence.
  Fields in `inputContainer` and `selectContainer`. Save is `raised button-submit block`; other buttons are `raised`.
  Tables are `detailTable` with `detailTableHeaderCell` and `detailTableBodyCell`. A notice is an `infoBanner`, quiet
  text `secondaryText`, a link `button-link`. In Jellyfin's Dark theme `secondaryText` is the page's own text colour, so
  it quiets nothing there: a value with nothing to report ("never", "0", "Off") is faded with `opacity: .7` instead
  (4.5:1 still on Dark).
- **Colours only from Jellyfin.** Use those classes and Jellyfin's theme variables, each with a fallback:
  `var(--jf-palette-warning-main, #f2b01e)`, `var(--jf-palette-error-light, #f44336)` and
  `var(--jf-palette-divider, rgba(255, 255, 255, .12))`. Never hand-pick a colour, so every Jellyfin theme applies.
  Layout goes in one `<style>` at the top of the page, scoped under the page's id (`#MyPluginPage .myGap { … }`), not
  in `style=""` attributes.
- **Settings at the top, results below.** Read-only parts (status, library health, measurements) come after Save, each
  with its action button beside its heading. A result that belongs to one switch sits beside that switch instead, in a
  switch table (below).
- **Switch tables.** Many switches that each have a result of their own (Web Client Fixes' fixes) are one `detailTable`:
  the first column is the switch, its `checkboxContainer` whole (label, description, *Details*), and the result's
  columns follow, every cell `vertical-align: baseline` so their first lines sit on the label's. Rows are grouped in
  `tbody`s, each opened by a row holding an `h4` title across all columns, and each row carries the id its result is
  found by (`data-fix="<id>"`), so the page keeps no list of its own. A row the server says nothing about leaves its
  result cells empty; a switch changed and not saved says so in its row (dot, "Turns off when you save"). A setting
  that governs every switch sits on its own under the intro, above the sections, and says the same under its
  description when changed. The table's heading has a one-line summary under it and its action button beside it.
- **Words first.** A switch's label says what the user gets or sees, in a few words; detail goes in its description;
  a long explanation goes under a *Details* toggle (`<details class="fieldDescription checkboxFieldDescription">`
  with `<summary class="button-link focusable">Details</summary>`). States are words: a warning-coloured dot sits
  beside the words for something in progress or needing attention, and a failure is error-light text.
- **Phones.** Long checkbox labels wrap (`.emby-checkbox-label { height: auto; min-height: 2.35em; padding-top: .35em;
  padding-bottom: .35em; }`). Tables sit in an `overflow-x: auto` box, and under 40em each row becomes a block with the
  column names beside the values (Home Load Probe's `table()` helper). In a switch table the result's cells go under
  the switch's description, each value's column name floated beside it from the label's indent (2.4em); empty cells are
  hidden.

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
