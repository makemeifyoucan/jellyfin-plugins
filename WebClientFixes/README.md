# Web Client Fixes (Jellyfin 12.x plugin)

Works around bugs in Jellyfin's web client (jellyfin-web) until Jellyfin fixes them. The official Android app runs the
same web client, so the fixes apply there too. They cover all media, music, video and audiobooks, whether or not the
DogEar plugin is installed. Each fix has its own switch. The settings page shows when each last stepped in, so a
fix can be switched off once Jellyfin ships its own.

## Install

1. In Jellyfin, Dashboard › Plugins › Repositories, add the plugin repository (`https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`),
   then install **Web Client Fixes** from the Catalog and restart Jellyfin. By hand instead: unzip
   `webclientfixes_<version>.zip` from the Releases page into a new folder `WebClientFixes_<version>` in Jellyfin's
   `plugins` folder and restart. Coming from 1.0.x: delete the old `WebClientFixes_1.0.x` folder first (public releases
   are numbered from 0.9, so Jellyfin won't offer them as an update); the settings carry over.
2. The fixes are on by default. Reload the web client; in the Android app, close it from the recent apps screen and
   open it again.
3. Dashboard › Web Client Fixes shows the switches and *Last stepped in*. The server log gets a line such as
   `Web Client Fixes cleared the audio player Jellyfin left behind after a video (jellyfin-web #8900) on Pixel 8 (Jellyfin Android)`,
   at most once every 10 minutes per device and fix.

## The fixes

| Fix | Symptom | Cause in jellyfin-web 12.4 | What the fix does |
|---|---|---|---|
| `stale-player` | Android app: after a video is started while audio plays, no audio or video plays again until the app restarts | `playbackManager` stops the audio player with its "stopped" event unbound, so it stays `_currentPlayer` with nothing loaded; the next play throws in `onPlaybackChanging` (`currentItem(activePlayer).ServerId`), and `playInternal` swallows it. Filed as [jellyfin-web #8900](https://github.com/jellyfin/jellyfin-web/issues/8900) | Clears that leftover before every `playbackManager.play`, and after 3 s idle |
| `nowplaying-stop` | Phone layout: after stopping while Now Playing is open, the now-playing bar comes back showing the stopped item, and its play button does nothing | `remotecontrol.js` `updatePlayerState` tests `item !== null` (true for `undefined`), then reads `item.Type`. `Events.trigger` loops without a try, so the throw also aborts `playbackManager`'s own stop handling, and Now Playing's `appRouter.back()` | Runs each `playbackstop` listener on its own; when one failed and none went back, takes the back step Now Playing meant to |
| `wake-audio` | Audio silent and frozen after a video, a call or another app took the audio (mostly Android) | With audio normalization on (the default), audio plays through a Web Audio context that jellyfin-web creates once and never resumes | Wakes contexts that route a media element whenever media plays, while it plays, when the app comes back to the front, and on the next tap if one is required |
| `native-subtitles` | Chrome, Edge, Brave and other Chromium browsers on a computer: in fullscreen, subtitles vanish once the controls fade out, mostly on 1440p and 4K screens, and come back while the mouse moves | Subtitle styling "Auto" (the default) uses Jellyfin's own subtitle element for Firefox, Safari and others, but leaves Chromium on the browser's text track renderer, whose subtitles vanish there. Reported as [jellyfin-web #6728](https://github.com/jellyfin/jellyfin-web/issues/6728) and [#8621](https://github.com/jellyfin/jellyfin-web/issues/8621) (also #5665, #8622) | While a video plays, "Auto" means Jellyfin's subtitle element on desktop Chromium too. "Native" or "Custom" chosen in Settings › Subtitles is left alone, and no setting is changed |

Other plugins can use `window.__webClientFixes`: `wakeAudio(reason)` and `contextStates()`. DogEar calls
`wakeAudio` before it starts a book. The object also holds `applied` (counts) and `log` (the last 50 times a fix
stepped in), handy for checking a device in its developer tools.

## How it works

While any fix is on, the server adds one script tag to jellyfin-web's `index.html` as it is served, ahead of
jellyfin-web's own scripts: `../WebClientFixes/fixes.js?v=<version>&f=<fixes switched on>`. Nothing on disk changes, so
it survives Jellyfin updates. With every fix off, nothing is added. Each device reports a fix stepping in to
`POST /WebClientFixes/Applied`; the device and app names come from its sign-in.

## Adding a fix for a new Jellyfin bug

1. **Confirm it in Jellyfin's source.** Check the release being built against (`release-12.z` today) and `master`,
   and note the file, function and line. Search jellyfin-web's issues for an existing report.
2. **Write the fix in `Web/fixes.js`** as its own section:
   - a comment with the symptom, the cause (file and function), and the issue link if one exists
   - a short id such as `queue-shuffle`
   - code that runs only when `on['<id>']` is set
   - a call to `applied('<id>', detail)` each time it steps in
   - patch the narrowest thing possible: wrap one method, guard one event type, and check the bug's condition before
     acting, so the fix does nothing once Jellyfin has fixed the bug
   - never patch jellyfin-web's files themselves
3. **Add a switch:**
   - `PluginConfiguration`: a `bool` property, default `true`, added to `EnabledFixes()`
   - `FixLog.Fixes`: the id with the wording for the server log
   - `configPage.html`: a checkbox with a description, and the name in `names`
4. **Test it:**
   - in `tests/js/fixes.test.js`, a fake reproducing the bug: the fix repairs it, does nothing when the bug isn't
     there, and does nothing when switched off
   - in `tests/Tests/Program.cs`, the new id in the config and log checks
5. **Bump the version** in the csproj and `build.yaml`, with a changelog line. Then run `./build.sh` at the repository
   root: it builds every plugin, runs every test suite and writes the release zips to `artifacts/`; `./build.sh --manifest`
   then lists the new version for release (top README, "Releasing").
6. **Retire a fix** once Jellyfin's fix has shipped and *Last stepped in* stays empty: remove its section and switch,
   and say so in the changelog.

## Build and test

    dotnet build Jellyfin.Plugin.WebClientFixes -c Release                       # NuGet Jellyfin.Controller 12.*
    dotnet build Jellyfin.Plugin.WebClientFixes -c Release -p:JellyfinRefDir=/path/to/jellyfin/dlls   # offline
    cd tests/Tests && dotnet run -c Release [-p:JellyfinRefDir=/path/to/jellyfin/dlls] [-p:DogEarDll=… -p:ProbeDll=…]
    npm ci                                      # once, at the repository root (jsdom for the browser tests)
    node tests/js/fixes.test.js
