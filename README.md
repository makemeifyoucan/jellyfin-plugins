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
plugin's README has the details, including upgrading from the plugin's earlier name.

## What the plugins send where

- Nothing leaves your server except DogEar's metadata lookups: a book's title, author or ASIN goes to the metadata
  sources you leave switched on in its settings (Audible and Audnexus, iTunes, Open Library, Google Books).
- Devices report to your own server only: playback diagnostics (DogEar), which fix stepped in (Web Client Fixes), and
  load times while the probe is on (Home Load Probe).

## Build

```
./build.sh                  # NuGet's Jellyfin 12 packages; needs the .NET 10 SDK, Node.js and Python 3
./build.sh --refdir DIR     # offline, against a folder of Jellyfin's DLLs
```

It builds every plugin (each top-level folder with a `build.yaml`), runs their tests (DogEar's include a real `ffmpeg`
combine), and writes one release zip per plugin to `artifacts/`. Rebuilding an unchanged version gives the same zip and
checksum.

## Releasing

Each plugin version is its own GitHub release, tagged `<plugin>-<version>` (for example `dogear-0.5.0.0`), with the
plugin's zip as its asset. A release goes through a pull request, and the GitHub release is created **before** the pull
request is merged, so `main`'s `manifest.json` never lists a version Jellyfin can't download yet:

1. On a branch, bump the version: `build.yaml` (with a changelog line) and the csproj.
2. `./build.sh --manifest` builds, runs every test, adds the new version to `manifest.json`, and writes the zip and its
   release notes to `artifacts/`. Versions already listed are left alone; if a listed version's build has changed, it
   stops and asks for a new version number. Run it once per version (packaging a new version stamps the time, so a
   second run gives a new checksum), and commit `manifest.json` on the branch.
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
add <Folder>/Jellyfin.Plugin.<Name>` and a row to the table above.

## Licence

GPL-3.0, see [LICENSE](LICENSE). DogEar's `jellyfin-fallback.css` is compiled from the stylesheets of
[jellyfin-web](https://github.com/jellyfin/jellyfin-web) (GPL-2.0-or-later) and is used here under GPL-3.0.
