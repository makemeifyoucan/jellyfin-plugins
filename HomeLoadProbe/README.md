# Home Load Probe (Jellyfin 12.x plugin)

Times how long Jellyfin's home screen takes to load on each of your devices: browsers and the Android app, which loads
the same web client. It shows the results on its own page in the Dashboard. It is separate from the plugins it
measures, so it keeps measuring when you switch them off. That makes it suitable for comparing with and without a
plugin such as DogEar.

## Install

1. In Jellyfin, open Dashboard › Plugins › Manage Repositories and add the plugin repository (`https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`),
   then install **Home Load Probe** on the Plugins page (under *Available*). By hand instead: unzip
   `homeloadprobe_<version>.zip` from the Releases page into a new folder `HomeLoadProbe_<version>` in Jellyfin's
   `plugins` folder.
2. Restart Jellyfin.
3. Open Dashboard › Home Load Probe (in the side panel), tick **Measure home screen loading on every device**, then Save.
4. Reload the web client. In the Android app, close it from the recent apps screen and open it again.

An update waits for a restart of Jellyfin, as every plugin's does. Installing an older version over a newer one makes
Jellyfin 12.4 load both copies at the next start: the newer copy stands aside (the server log says so) and the older one
runs, with the settings and measurements as they were. At the restart after that, Jellyfin deletes the older copy and
runs the newer one alone. To keep the older version, stop Jellyfin before that and delete the newer copy's folder
(`plugins/Home Load Probe_<newer version>`, which the server log names), then start it. Versions up to 1.0.4.0 can't
stand aside: with two of them loaded, every request to the server fails until Jellyfin restarts.

## Use

Open the home screen as you normally would. Each load that ends on the home screen is measured once the screen has
settled (nothing changed for 3 seconds) and saved. With **Show the result on the device** ticked, a small note at the
bottom shows the time for a few seconds. The probe skips sign-ins, loads that land on another page, and loads where
the tab or app went to the background, since those times would mean nothing.

To compare with and without DogEar:

1. Load the home screen 5–10 times on each device.
2. In DogEar's settings, untick *Add the audiobook player to the web client* and Save. Or disable DogEar under
   Dashboard › Plugins and restart.
3. Load the home screen the same number of times again, then switch DogEar back on.

The results page groups the loads by device, with/without DogEar, and warm/cold cache. It shows medians and a
"what DogEar adds" table. **Download** saves every measurement as JSON; **Clear** deletes them.

## What is measured (milliseconds from the start of the page load)

| Measure | Meaning |
|---|---|
| First paint | Something painted (Jellyfin's splash or shell) |
| First row | The first card of a Jellyfin home row on screen |
| Home complete | The last change to the home rows (rows, cards, images): the screen stops changing |
| Largest paint | The largest image or text block painted (browser's LCP) |
| DogEar rows | That plugin's first card, when it is active |
| Busy | Total time of long tasks (the device too busy to react) |
| Requests | Requests until the screen settled, with their size; DogEar's own requests with their timings |
| Cache | Warm: Jellyfin's files came from the cache (most opens). Cold: they were downloaded (after a server update) |

Each measurement also records the device and client from its sign-in (user, device name, app), the browser or
WebView version, system, phone model, screen size, layout, and whether DogEar was active. Nothing about your media
is recorded. Measurements stay on your server in `plugins/configurations/HomeLoadProbe/samples.json` (the newest
1000 by default, and never more than 64 MB).

A measurement is saved to that file 2 seconds after it comes. Only after more than about 60 saves or 60 MB within an
hour does a save wait, for up to about a minute, or up to 10 with a file over 1 MB, so that many measurements don't
rewrite a large file each time. The results page shows them at once all the same, and stopping Jellyfin saves what waits
(not from its Windows tray icon, which ends it on the spot). A save that fails is tried again until it works, at least
every 10 minutes, and the server log says why. While `samples.json` can't be opened, nothing is saved over it and the
results page says so. When it can't be read in full, or another was put in its place while Jellyfin runs, the next save
keeps it as `samples.json.<number>.broken`, until **Clear**, beside a new one with the measurements the plugin has. To
change the file yourself, stop Jellyfin first: a change that leaves its length as it was isn't noticed. To keep it
elsewhere, link or mount its folder, not the file alone: a linked file is neither read nor written, and a mounted one
can't be replaced.

## Cost

Switched off, nothing is added to the page; the server only checks the setting when it serves `index.html`. Switched on,
each device loads one small script (about 8 KB, cached; the build strips its comments), which watches the page and sends
one report per measured load. The page that carries the script still goes out compressed as the device asks (about
1.5 KB with Brotli), and a reload of an unchanged page gets a 304, as Jellyfin answers it without the probe. In tests in
Jellyfin 12.4's web client, its numbers matched an outside measurement of the same loads to within 1 ms.

## Build

    dotnet build Jellyfin.Plugin.HomeLoadProbe -c Release            # NuGet Jellyfin.Controller 12.0.0
    dotnet build Jellyfin.Plugin.HomeLoadProbe -c Release -p:JellyfinRefDir=/path/to/jellyfin   # offline
    cd tests/Tests && dotnet run -c Release [-p:JellyfinRefDir=/path/to/jellyfin] [-p:DogEarDll=…]
    npm ci                                      # once, at the repository root
    node tests/js/page.test.js

A build needs Node.js (18.14 or later): it strips `probe.js`'s comments as it embeds it (the repository's
`tools/strip.js`). A compiler or analyzer warning, an unused using included, fails the build (the repository's
`Directory.Build.targets`). While you fix one, `-p:TreatWarningsAsErrors=false` builds past it.
