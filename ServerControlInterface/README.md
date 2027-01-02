# Server Control Interface (Jellyfin 12.x plugin)

Admin control of a Jellyfin server from its dashboard, in seven parts. **Restarting**: you choose when Jellyfin
restarts, without cutting anyone off by surprise, a card in the corner tells you when it's back, and what plays goes
on through it. **Sessions**: who is playing what, how the server delivers it and why it converts, with the server's
load, and a way to stop playback or message everyone. **Server health**: what needs a look, from full disks to missing
library folders and errors in the log, and a card on the dashboard when something turns bad. **Server log**:
Jellyfin's log to search, filter and follow, each error with its exception. **Updates**: what is newer than what you
have, Jellyfin and plugins, and a button to install each plugin's. **Settings backups**: copies of Jellyfin's, your
libraries' and your plugins' settings, made before each plugin install, at each stop and every day. **Maintenance
mode**: only administrators can use Jellyfin while you work on it; everyone else sees your message. Only
administrators see any of it (but the maintenance screen).

## Install

1. In Jellyfin, Dashboard › Plugins › Manage Repositories, add the plugin repository (`https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`),
   then install **Server Control Interface** from Dashboard › Plugins (under *Available*). By hand instead: unzip
   `servercontrolinterface_<version>.zip` from the Releases page into a new folder `ServerControlInterface_<version>` in
   Jellyfin's `plugins` folder.
2. Restart Jellyfin, then reload the web client.

Everything is on from the start. Dashboard › Server Control Interface (in the side panel, under Plugins) has the
switches. The other pages, Sessions, Server health, Server log, Updates and Settings backups, are in the side panel
beneath Dashboard. With the dialog, the card and the health alerts all off, or in a Jellyfin whose side panel is laid
out another way, they stay where Jellyfin puts every plugin's pages, under Plugins.

## The Restart dialog

The dashboard's **Restart** button opens this dialog in place of Jellyfin's "Are you sure?". First it shows what a
restart would interrupt: who is watching what (and whether it is transcoding), which scheduled tasks and Live TV
recordings are running, and which plugins are waiting for the restart. Then you pick when:

| When | What happens |
|---|---|
| **Now** | Restarts straight away. With someone watching, the button says how many streams it interrupts. |
| **When nobody is watching** | Waits until nothing has played, no task has run and Live TV has recorded nothing for 30 seconds, then restarts. |
| **In a few minutes, warning viewers** | Shows "Jellyfin restarts in 5 minutes." and your message on every screen, again a minute before, then restarts. |
| **At a set time** | Restarts at that time today, or tomorrow if it has passed. Viewers are warned 5 minutes before, and again a minute before. |

The dialog opens with **Now** chosen, whether or not someone is watching: most streams go on by themselves after a
restart (*Playback during a restart*). When Jellyfin has restarted since the dialog opened, nothing is done until you have
seen that and ask again (with the restart card on, the dialog closes and the card tells of that restart, once the
server can be read). A restart another administrator scheduled meanwhile isn't replaced unseen either, but **Now** restarts
whatever is scheduled.

A scheduled restart is kept by the server, so you can close the page. While one is waiting, the dashboard shows it in the corner with **Cancel restart** and **Restart now…**, and the plugin's settings
page lists it too. It is kept in memory: a restart for any other reason, a crash included, clears it. One the server
couldn't do within 2 minutes of its time (the computer asleep, say) is not done late: the corner card and the settings
page say that it was missed, until an administrator presses **Dismiss**, schedules another restart, or Jellyfin
restarts.

The dashboard's **Shut down** button opens the dialog's shut-down form instead. It shows who is watching and which
tasks are running, then what happens next. In a container (Docker, Podman), it says that Docker or Podman, or the
image's own supervisor, often starts Jellyfin again at once: Jellyfin's Docker guide sets the restart policy
`unless-stopped`, which does, and Shut down is then a slower restart. To keep it stopped, stop the container itself
(`docker stop` or `podman stop`). Outside a container, it says Jellyfin stays stopped unless a service manager starts
it again. The plugin can't see a restart policy or a service manager, so it never says which will happen. Then
**Cancel**, **Restart instead** (the Restart dialog above), or **Shut down**, which Recent restarts lists with who
asked. As in the Restart dialog, nothing is done when Jellyfin has restarted since it opened, until you have seen that
and ask again.

The plugin also holds any other restart or shutdown request from the web client for the same dialog (axios and fetch
both). If Jellyfin's page ever changes so a button isn't recognised, Jellyfin's own restart and shutdown still work,
and the card still follows them.

## The restart card

Every restart is followed in a corner card, whoever started it: this dialog, Jellyfin's own button, another
administrator, a plugin install, or `docker restart`. The card shows four stages:

1. **Shutting down**: Jellyfin has said it is restarting; tasks stop, and what plays is interrupted
   (*Playback during a restart*).
2. **Offline**: the server doesn't answer, or a reverse proxy answers that it is gone. A timer runs.
3. **Starting**: Jellyfin answers with its "Server is loading" page.
4. **Back**: the server answers as a new start. Each start gets its own id from the plugin, so a server that never
   went down isn't mistaken for one that restarted.

Once Jellyfin is back, the card says how long the restart took (the server's own measure, from the moment it began to
stop). It also names any plugin that failed to load, and any still waiting for another restart. It then reloads the
page, so the page runs the server's current scripts, and shows the report again after the reload. Without a failure, the
report goes after 20 seconds. While something plays in the page (a film, a song or an audiobook, playing or paused) or
an e-book, comic or PDF is open in it, the card doesn't reload it: what plays goes on through a restart (*Playback
during a restart*), and the reload would stop it. It has a *Reload now* button instead, goes after 20 seconds, failure
or not, and shows again when you open another page with nothing playing. Behind an open reader it waits, and its 20
seconds start once you close that. When this plugin itself didn't load, the page isn't reloaded (the card would go
with it) and the card says so until you press Done.

While Jellyfin is down:
- **The tab's title** follows the restart ("↻ Restarting 0:42 · Jellyfin", then "✓ Jellyfin is back"), so you can work
  in another tab.
- **A notification and a sound**, if you tick it in the dialog: they come when Jellyfin is back, if the tab is in the
  background.
- **Leaving the page asks first** during a restart. Jellyfin can't send any page until it is back, so a reload too
  early would show the browser's "can't connect" page. If you do reload while Jellyfin is starting, its own loading
  page shows, and the card picks up where it was once the dashboard is back. Leaving isn't held once a shut-down
  server has stopped, for a lost connection, or once Jellyfin has been down for 5 minutes: it may never come back.
- **Taking longer than usual?** After three times the usual restart (at least a minute), the card says so. It names
  any plugin installed, updated, removed, or turned on or off for this restart, the usual cause, and points to the server's log.
- **Shut down instead of restarting:** the card says Jellyfin has stopped. In a container it adds that Docker or
  Podman may start it again, and keeps watching. With Docker's `unless-stopped` or `always` policy that is what
  happens: Jellyfin's Shut down button stops it, and Docker starts it again.
- **A lost connection** with no word from the server (a network blip, a crash) shows "Lost the connection". If the
  same start of the server answers again, the card says "Connected again" and goes. So does a server that answers
  ready when the page never learned which start it was. When the server restarted before the page lost it (the
  computer was asleep), the card says when it restarted.
- **Down for a long time:** after 5 minutes down (offline, or starting again and again), the card asks the server
  every 10 seconds instead of every second, and leaving isn't held.

## Playback during a restart

Left to itself, Jellyfin waits up to 30 seconds, each time it stops, for a film or song it is still sending as it is
(Direct Play), and refuses the players while it starts, which can stop a film for good. With this plugin:

- **A restart takes seconds, not half a minute.** As Jellyfin stops, the files being sent are ended, and it stops at once.
  This holds for every way it stops: this plugin's dialog, Jellyfin's own button, an update, or `docker stop`, which gives
  Jellyfin 10 seconds and then kills it.
- **The players go on.** What is already loaded plays on meanwhile. As soon as Jellyfin starts, a player that asks for
  the rest, or how to play an item, waits a few seconds for its answer instead of being refused.
- **A page opened just then waits too.** Jellyfin sends its web client's page a few seconds before it is ready, and
  refuses the rest: on its own, a phone got the page without this plugin until it was loaded again, and a computer
  "Server Unavailable". The page now shows Jellyfin's logo until Jellyfin is ready, then opens as usual. A start of over
  30 seconds still says "Server Unavailable". This needs the dialog, the restart card, the health alerts or maintenance
  mode on, as the page has nothing of this plugin otherwise. Another plugin's script waits only if that plugin, or Web
  Client Fixes for it, has it wait; otherwise it is missing until the page is loaded again.

What it doesn't cover:
- A download is cut off as Jellyfin stops, even one that the 30 seconds would have been enough for. The browser may offer
  to resume it. An e-book, comic or PDF still being loaded is cut off too: open it again.
- A Live TV channel, or a conversion sent as one file, still holds the stop up for as long as 30 seconds: neither could
  be taken up again. So can an upload or a deletion. The files are sent on for as long, so their players don't run dry
  meanwhile.
- A converted film (HLS) can still stop for good in jellyfin-web: a piece being made as Jellyfin stops is refused with an
  error. Web Client Fixes has the player ask again.
- Behind a reverse proxy, the proxy answers for Jellyfin while it is offline, with an error (502) that stops a browser's
  player for good if it asks just then. That is about half a second of a restart from the dashboard (with nginx and
  Caddy, each film tried played on), but several seconds when the whole process starts again, as after `docker restart`:
  there a high-bitrate film stopped. In jellyfin-web, Web Client Fixes has the
  player wait it out: the same film stood still for 6 seconds, then played on.
- An app decides for itself whether it asks again after a lost connection. Checked: jellyfin-web in Chromium.
- A player that asks before Jellyfin answers through the plugin (for about 0.1 seconds of a restart, longer when the whole
  process starts) is refused as before. Web Client Fixes has jellyfin-web's players wait that out too.

## Settings

| Setting | Default |
|---|---|
| Ask when and how to restart, and before shutting down (the dialog) | On |
| Follow restarts in a corner card | On |
| Reload the page when Jellyfin is back | On |
| Say when a health check turns bad (the health alerts) | On (off when updating from 0.1.0.0 with the dialog and the card both off, so nothing is added to the page unasked) |
| Minutes of warning the dialog offers | 5 |
| Message on viewers' screens | "Jellyfin is restarting for maintenance and will be back in a minute or two." |

Beside the settings (below them on a narrower screen), **Scheduled restart** shows the waiting restart and the plugins
waiting for one, with **Restart…** (the dialog) and **Cancel restart**. **Recent restarts**, at the end, lists the last
10: when, how long, how they were asked for, by whom, and whether every plugin loaded. Starts without a clean stop (a
crash or a power cut) are marked. When Jellyfin started again over 15 minutes after it stopped, the row says when it
started instead of how long it took: the server may have been off or asleep in between, or run without the plugin
(turned off, or it failed to load), and the plugin can't tell which. Under 15 minutes it is told as the restart's own
time, whichever it was. The history is kept in `plugins/configurations/ServerControlInterface/history.json` (the last
30).

## Sessions

Dashboard › Sessions (in the side panel, beneath Dashboard). It updates every 5 seconds while it is open and the tab is
in front.

- **Server load:** how many play and how many have their video converted (streams that convert only their audio, light
  work, are counted in the line under it), the CPU Jellyfin uses and the CPU its conversions (ffmpeg) use, as a share of
  all cores, and the memory free. In Docker the memory is the container's limit when it has one.
- **Playing:** one row per device: who, which device and app, over the internet or at home, what and where in it, and
  how it gets there. *Direct play* (the device plays the file), *Direct stream* (sent as it is), *Repackaged* (the same
  video and audio, or whichever of them the stream has, in another file type: light work), *Converting the audio* (the
  video kept, or a song: light work too), or *Converting*: what to what ("Video HEVC 4K HDR10 → H.264 1080p", "Audio
  kept"), the bitrate, the server's hardware acceleration setting when it has one (Jellyfin doesn't say whether this
  conversion uses it), and why, in words ("the bitrate is over the limit"), with a hint where one helps (the limit is
  the app's quality setting or the user's streaming limit).
- **Stop…** opens a line under the row for an optional message on their screen, then *Stop playback*. Devices that
  take no commands (some apps, DLNA) say so instead. While the line is open the table stays as it is, also when the
  server stops answering.
- **Signed in, not playing:** the rest, with when they were last active.
- **Message everyone:** shown for 20 seconds on every device that can show messages; it says how many it was sent to (not an app
  with no connection open, which can't get one).

## Server health

Dashboard › Server health. It checks when opened, and again with **Check again**. At the top is what needs a look,
worst first, each with what to do about it; then the detail:

- **Storage:** each disk with the folders on it, the server's own (data, metadata, cache, images, transcodes, logs) and
  the libraries'. A disk with any of the server's folders is a problem under 2 GB free and worth a look under 10 GB or
  5% (for conversions on a Linux RAM disk, tmpfs: under a tenth and a quarter of its size where those are less): the
  database, images and conversions need room. A disk with only libraries is a problem under 1 GB, worth a look
  under 5 GB. A library folder that isn't there is a problem (in Docker, usually a volume that didn't mount), and a
  drive or share that doesn't answer within 10 seconds is said so (one that stays silent is asked again
  at least once an hour). A folder whose free space the system doesn't give is named.
- **Plugins** that failed to load or don't fit this Jellyfin, plugins waiting for a restart, and a restart Jellyfin is
  asking for.
- **Scheduled tasks that failed** the last time they ran, with the error. A task whose last result Jellyfin
  can't open is named too; the server's log says why.
- **Errors in the server's log:** the last 24 hours of errors, alike ones together (names, paths and numbers set
  aside), how many times and when last, with the exception's first line. Fatal ones are a problem. It reads the end
  of long logs only, and says how much, and when the newest entry it read was written. On a slow drive or share it can
  take over 30 seconds: the page then says that the log is still being read, and has it when you check again. When the
  drive or share says nothing for 15 seconds, the page says that it isn't answering.
- **Server:** the version, how long it has run, ffmpeg's version and path (a problem when missing), hardware
  acceleration, and starts without a clean stop in the last 30 days (crashes, power cuts, a killed container).

Opened while Jellyfin is changing its plugins, it says that they weren't checked, rather than that they are fine.

**Health alerts.** While Jellyfin runs, the server also checks the quick parts every 5 minutes, from a minute after it
starts (on a start that takes longer, from the next check): the disks, the library folders, the plugins that failed to
load, the scheduled tasks that failed, ffmpeg and the starts without a clean stop; not the log, which can be tens of MB.
When something is found, the dashboard's pages say so to administrators, in a card in the corner: *Server health: 1
problem*, the first three findings, **Dismiss** (those shown; the rest come up) and **Open Server health**. Dismissed, a
finding stays quiet on that device until it changes (a disk from low to full, a task that fails again after it
succeeded, another unclean start), or until that device hasn't had it from the server for a day: gone for a day and
back, or a day without a look at the dashboard, it shows again. A disk on its limit, back and forth, stays quiet, and so
does a task that goes on failing, through a restart of Jellyfin too (unless Jellyfin can't read its last result by then:
whether it succeeded meanwhile isn't known, so its next failure is told). While a drive or share doesn't answer, the card
keeps what the last check that reached it found, marked as from an earlier check. Not in it: a plugin waiting for a
restart (the Restart dialog and the settings page list those), maintenance mode (a card of its own, but a change to it
that couldn't be saved, or whose save takes long, is a finding here) and the log's errors (only on the page). Turned off in the settings: no check
in the background, and no card. Each check asks every library folder whether it is there and how much room is left, as
Jellyfin's dashboard does when it opens: if disks or a NAS set to sleep stop sleeping once the alerts are on, turn them
off.

## Updates

Dashboard › Updates (in the side panel, beneath Dashboard). The server looks when you open it, when you press **Check
again** and once an update asked for there is installed, never by itself.

- **Jellyfin:** the version that runs and the newest stable one, with its release notes. Jellyfin itself is updated the
  way it was installed (in Docker, a new image), not from here; a new major version comes with a word about the plugins.
- **Plugins:** each one installed, those with an update first: the version you have, the newest this Jellyfin can run,
  which repository has it and since when, and what each version since yours changed, under **What's new**. A newer
  version that needs a newer Jellyfin is named but not offered. A plugin in none of your repositories says so, and one
  turned off too. A newer version that is installed but turned off, or failed to load, is told beside the one that runs,
  and a version older than it is named but not offered. So is one an older version was installed over: Jellyfin goes back
  to it. When a repository lists a version of a plugin without saying properly which Jellyfin it needs, Jellyfin's
  installer fails on every version of that plugin, and its *Update Plugins* task on every plugin: a newer version is
  named with why, not offered. The plugins that come with Jellyfin aren't listed: they are updated with it.
- **Update…** asks first, naming the version and every repository that lists it, because Jellyfin chooses among them
  (with a warning when one isn't Jellyfin's own), then has Jellyfin install it: it reads the repositories again and
  downloads the plugin from the address its repository lists. While Jellyfin installs one, whoever
  asked, that plugin's button says *Installing…*. It takes effect at the next restart: **Restart…**, above the list,
  opens the Restart dialog. An update turns a plugin that was turned off on again, as Jellyfin's installer does.
- A repository that can't be read, or lists nothing, is named, and the page doesn't say everything is up to date.

Jellyfin's own *Update Plugins* task installs updates by itself for the plugins that allow it, and those say *Automatic*. The
plugins of this repository don't: they are updated only when you do it.

## Settings backups

Dashboard › Settings backups (in the side panel, beneath Dashboard). Jellyfin can lose settings without a word: a plugin
whose settings file it can't read (cut off by a full disk, say) starts with the defaults, which then replace the file.
Jellyfin's own backup (Dashboard › Backups) holds no plugin's settings. So this plugin keeps copies of them.

- **When:** before a plugin is installed or updated, whoever asked for it (Jellyfin's own page and its *Update Plugins*
  task too); as Jellyfin stops or restarts; once a day at 4 in the morning (the scheduled task *Copy the server's settings*, whose
  time you can change in Dashboard › Scheduled Tasks); and when you press **Back up now**. The first three make no copy when nothing
  changed since the last one.
- **What is in one:** Jellyfin's settings (the `.xml` and `.json` files of its `config` folder), its scheduled tasks'
  times, each library's folders and options, and each plugin's settings file. **Not in one:** the database (users, their
  passwords, API keys made in the dashboard, what was watched, each user's home screen), which Jellyfin's own backup has,
  and the files a plugin keeps in a folder of its own. A settings file over 5 MB, or one that isn't whole XML or JSON, is
  left out, and named.
- **The list** says when each copy was made and why, which Jellyfin ran, and what changed since the one before it, in
  words (*Transcoding*, *Library Films*, a plugin's name), with the plugins that were updated, new or gone.
- **Download** saves a copy as a zip, in a browser (Jellyfin's apps can't). It can hold passwords and API keys that Jellyfin or a plugin keeps in its settings:
  put it somewhere safe. **Delete…** asks first.
- **Upload a copy…** adds one you downloaded before, to a new server (*After a dead disk*, below) or to this one once it
  was deleted here. It joins the list on top, dated when it was made, and isn't compared with this server's own copies.
  The server takes only a whole copy, as Download saved it: one with a file changed, missing or added, or zipped again
  with a folder around it, is refused, and the page says why. That says nothing of who made it: upload only copies you
  downloaded yourself. The limits are 20 MB, 2,000 files and 100 MB unpacked (a small server's copy is a few KB). A
  proxy in front of Jellyfin can have a lower one: nginx's is 1 MB unless `client_max_body_size` says otherwise.
- **Put back…** lists the parts of a copy, each *Same as now* or *Changed since*, with none ticked. See below.
- **Kept:** the last 10 automatic copies, and the last one of each month for the 12 latest months that have any. Those
  you make or upload stay until you delete them. A month goes by the server's clock: a copy made while it was wrong can take the
  place of another month's. They are in Jellyfin's data folder (`data/ServerControlInterface/settings-backups`; the page names it), where only
  the account Jellyfin runs as can read them. That is the same disk as the settings: for a copy that survives the disk,
  download one, or include that folder in the server's own backups.
- A copy that can't be made holds nothing up: an install waits for it for 10 seconds at most, a stop for 5. The server's
  log says why, one made by hand says so on the page after a minute at most, and when the daily one fails, Server health reports the failed task.

### After a dead disk

With a copy you downloaded, on the new server:

1. Install the Jellyfin version the copy was made on (on another one, only plugins' settings can be put back), and
   finish its first setup.
2. A copy has no users, passwords or watch history, and its libraries' options go back only into libraries of the same
   names. If you have a backup of Jellyfin's own (Dashboard › Backups), restore it now: it brings all of them back.
3. If you don't, add your libraries under the names they had. Their media folders can be new ones: those stay.
4. Install this plugin and the ones whose settings you want back, and restart.
5. On this page, **Upload a copy…**, then tick what you want in its **Put back…** form, and restart.

From a copy the page doesn't take (too large, or with a file damaged), put back what you can by hand (the last point below).

### Putting settings back

Tick the parts you want in a copy's **Put back…** form. Nothing changes yet: a running Jellyfin holds its settings in
memory and would write over them. The page says what waits, with **Restart…** and **Cancel**. At Jellyfin's next stop or
restart the plugin first copies the settings as they are, so putting back can itself be undone; once Jellyfin's services
have stopped it writes the files you ticked, and no others. After the start, the page says what is back and what isn't,
with why. A task or a plugin that saves its settings even later writes over them: the page says that too.

- **Jellyfin's own settings, its tasks' times and libraries' options** go back only on the Jellyfin version they were
  copied from: an update converts them once, which an older file would undo. **A plugin's settings** go back as long as it is
  installed; when its version differs, the form names both.
- **A library** gets its options back, not its folders: it keeps those it has today. A library deleted since isn't made
  again.
- **Networking** can change the server's address or port: make sure you can still reach it.
- **Never:** the database engine's settings, which must match the database, General settings from before Jellyfin's
  first setup was finished, which would open the setup again to anyone, a file with a control character in it (pasted
  into a setting, say) or General settings Jellyfin can't read, which it would replace with its defaults, and a file of
  Jellyfin's or a plugin's under a name in other capitals (`Encoding.xml` for `encoding.xml`), which Jellyfin doesn't
  read. On Windows it does read one renamed so. Copies made after 0.5.0.0 have Jellyfin's own files under their usual
  names there, so those can go back. For a plugin's file, rename it back on the server: copies made after that can be put
  back.
- **Not the folders you chose** for Jellyfin's cache and metadata (in General) and for transcoding, nor the ffmpeg set in
  `encoding.xml` (both in Transcoding): those in use now stay, since Jellyfin may not start with one that has gone. When
  the copy has others the form names them. The dashboard sets a folder, and tries it first. With the file itself lost,
  the folders are Jellyfin's defaults, and the ffmpeg is the one it runs with.
- Nothing is deleted: a setting that had no file when the copy was made (one never changed from Jellyfin's default) stays
  as it is now.
- One copy at a time: restart or cancel before asking for something from another. The copy something waits for isn't
  cleaned up, and can't be deleted.
- When the settings as they are can't be copied first, or the stop is cut short (Docker kills Jellyfin 10 seconds after
  asking it to stop, unless told otherwise), or Jellyfin is restoring a backup of its own, it keeps waiting, says so, and the next stop goes on with it. No file is
  written a second time: one Jellyfin went down over is named, for you to look at.
- What is there now and isn't in the copy made first (a file over 5 MB, or one that isn't whole) is set aside before it is
  written over, in the copies' folder under `replaced`, and the page says so. The next one set aside from the same place
  replaces it. One that can't be read can't be kept, so it isn't written over: mend or delete it first.
- **By hand**, when Jellyfin doesn't start: stop it, and unzip what you need from a copy into Jellyfin's data folder. A
  copy's folders (`config`, `root/default`, `plugins/configurations`) are named as in a data folder laid out by default;
  Docker's `/config` is one; a server that keeps its configuration elsewhere (a Debian or Ubuntu package in
  `/etc/jellyfin`) takes the `config` folder's files there. Leave
  `config/database.xml` and `config/migrations.xml` out. On another server than the copy's, unzip only the plugins'
  files, and set the rest again in the dashboard, reading it from the copy's files: those name media folders, folders of
  Jellyfin's own and an ffmpeg that server may not have, and Jellyfin may not start without them.

## Server log

Dashboard › Server log: Jellyfin's log, newest first, an entry with its details (an error's exception, a stack trace)
kept together under **Details** rather than spread over many lines.

- **File:** today's log is open; the earlier days are listed by day ("Yesterday", then the date) with their sizes, and
  ffmpeg's logs of conversions apart, under *Conversions (ffmpeg)* (a Live TV recording's among them), and the
  folder's other files, such as a log an app uploaded, under *Other*. A day whose log reached Jellyfin's size limit for one
  file (100,000,000 bytes, listed as 95.4 MB) comes in parts, each listed ("Today, part 2"), newest first. Today is the
  server's day, from its newest log.
- **Show** everything, or information and above (no debug), or warnings and errors, or errors only. **Search** looks in
  the message, the source and the details, case aside; it starts when you pause typing, or at Enter. Both run on the
  server over the whole file, so a search finds an entry from the morning without paging back to it, and a word past
  the part of a very long entry that is shown. Lines that name no level (another program's, say) are always shown.
- The newest 200 entries come first; **Show older** adds the 200 before them. Levels are words: errors in error colour,
  warnings with a dot, debug faded. *Where* is the short name of what wrote it, the full name as its tip. Times are the
  log's own (the server's clock), with the date in a file that isn't one day's.
- **Follow** (today's log only; with logs named your own way, the one written last) asks every 2 seconds for what's new
  and adds it at the top, marked; an entry that grew since (its exception written after it) is updated in place. Within a
  few seconds of midnight it moves on to the new day's file (or to the next part of a day's file that reached its size
  limit); with logs named your own way, once another was written a minute later than the one followed. It asks only while
  the page is open and the tab is in front.
- A file over 64 MB is read from its end. *Dashboard › Logs* (the link in the intro) has the file as it is.
- When the drive or share the log is on says nothing for 15 seconds, the page says so instead of loading for good. While it
  is silent it is asked again only now and then, less often the longer it lasts, but at least once an hour: a
  share mounted anew can take that long to show here. One that only comes back is read again at once.
- A file that was cut back, or replaced by another, is read afresh as soon as following or **Show older** meets it.

## Maintenance mode

Dashboard › Server Control Interface, under *Maintenance mode*: a message for viewers, what happens to what is playing,
and whether it turns off by itself (in 1, 2, 4 or 8 hours, or a day). Then **Turn on maintenance mode**.

- **What's playing** either stops at once, with the message on the viewer's screen, or **can finish**: each device
  playing keeps going until that item ends (a pause is fine, but a Chromecast's only for 7 to 12 minutes: it says
  nothing while it is paused, and Jellyfin then takes the item as ended), told it can finish; the next item is refused.
  Only the sign-in that is playing gets through: the same viewer's other devices are refused (but not for what was only
  just starting then: which sign-in plays isn't known yet, so any of that viewer's can stream that item to its end). A
  Chromecast finishes too. It plays with the sign-ins of the phones and browsers that speak to it, and nothing tells
  which its stream goes by, so that viewer's other devices can stream the same item until it ends, and nothing else.
  (Changing its audio or subtitles, or seeking in a converted stream, from a phone or browser that wasn't on it before
  maintenance is refused.)
- **While it's on**, only administrators can use Jellyfin. Everyone else's apps get Jellyfin's own "access is
  restricted" answer (the one a parental access schedule gives), and signing in says "You are not authorized to access
  the server at this time" (Quick Connect is refused too). Nobody is signed out, except an app where a viewer signs in
  with a Quick Connect code that was allowed before maintenance, or through another plugin's sign-in page: Jellyfin has
  then replaced the sign-in it had before it can be refused. A wrong password gets Jellyfin's usual answer, and counts
  as a failed sign-in. An app that asks for a stream without a sign-in, as Android's external players do, still gets it,
  as Jellyfin gives it to anyone: nothing tells an administrator's from a viewer's.
- **In the web client and the Android app**, viewers see a maintenance screen with your message (and until when). It
  asks every 10 seconds whether it's over (not while it's in the background: it asks once it's shown again), then
  returns to the page they were on, still signed in. The sign-in page says maintenance is on before anyone tries, until
  it is over;
  *Sign in as an administrator* gets past the screen, to the sign-in page.
- **It stays on through restarts**: turn it on, restart and work, then turn it off. While it's on, a card in the corner
  of the dashboard's pages says so, with **Turn off**; the Restart dialog says it stays on; Server health lists it; and
  Dashboard › Activity records when it went on and off, and who did it. When a change to it couldn't be saved (a full
  disk, say), the settings page and the health alerts say what a restart would undo, and it is tried again every minute.
  They say so too while a save takes long (a slow drive): Jellyfin waits for it as it stops, but a crash doesn't,
  nor a container that is given too little time to stop.

## How it works

- The server half gives each start of the server its own id and records each stop and start (in-process restarts
  included: Jellyfin restarts inside its own process, so Docker isn't involved). It also keeps the scheduled restart,
  sends the warnings with Jellyfin's own message command, and restarts with Jellyfin's own restart. Endpoints, under
  `/ServerControlInterface`: `Ping` (the start's id, anonymous), `Status`, `Restart` (POST, DELETE), `Shutdown` (POST), `Sessions`,
  `Sessions/Message` (POST), `Sessions/{id}/Stop` (POST), `Health`, `Updates`, `Backups` (GET, POST),
  `Backups/{id}` (DELETE), `Backups/{id}/File`, `Backups/Upload` (POST, a copy's zip as base64 text), `Log/Files`, `Log` (`file`, `level`, `q`,
  `before`, `after`, `limit`; `last` and `mark`, an entry known from before, to be told when the file was replaced), `Maintenance` (POST, DELETE), administrators
  only; `GET Maintenance` (on, the message, until when) is anonymous, for the maintenance screen.
- Playback through a restart (*Playback during a restart*) is a check in front of Jellyfin's own request handling too:
  the start of each request's path. A stream (`/Videos/{id}/`, `/Audio/{id}/`) or a file (`/Items/{id}/Download` or
  `File`, which a download and an open e-book ask for) whose answer says `Accept-Ranges: bytes` is ended once the host
  says it stops and no other request is under way. These requests, and those for `PlaybackInfo` and for the page's
  script, wait for Jellyfin's start to be complete, for 30 seconds at most. A page sent before that asks for the script
  by an address without the version, which no device keeps, so that a device that has the script already waits as well.
- Maintenance mode is a check in front of Jellyfin's own request handling. With it off, that check is one flag. With it
  on, who asks is looked up in Jellyfin for each request, and one with a sign-in is refused (403,
  `X-Application-Error-Code: ParentalControl`, marked `X-Sci-Maintenance`, with when maintenance began) unless it is an
  administrator's, an API key's, or one a finishing device plays with: from that device, or for its item's stream
  (`/Videos/{id}/`, `/Audio/{id}/`; a Chromecast's with any sign-in of its user's). Jellyfin's sessions don't hold their
  sign-in, so the plugin notes it from each playback report, with maintenance mode off too (in memory only). Until an
  item's first report, that is any of its viewer's, and stays so for an item that was starting as maintenance came on.
  That device's progress reports pass with any sign-in of its user's: a Chromecast reports with that of the phone or
  browser that spoke to it last. When Jellyfin can't look a sign-in up, the answer is 503. Always let through: the web
  client's files, the plugin's own endpoints, the public server info and branding, asking for a Quick Connect code,
  signing out, and `System/Info` and `Users/Me` (jellyfin-web checks its stored sign-in with them as it loads, and would
  forget the sign-in if refused). Signing in is checked by a filter on every action declared to answer with a sign-in,
  once Jellyfin has read the request: Jellyfin's own before they give one, another plugin's by its answer. The state is
  kept in `plugins/configurations/ServerControlInterface/maintenance.json`.
- Sessions comes from Jellyfin's session manager, with the CPU of Jellyfin and its ffmpeg processes measured over the
  time since the last look (half a second the first time) and memory from `/proc` and the container's cgroup (less the
  file cache the kernel can take back, as Docker counts it). Health uses Jellyfin's own storage report, its scheduled
  tasks and plugin list, and reads the end (4 MB) of each of the last 24 hours' log files: the days' logs, then
  Jellyfin's under another name (a `logging.json` of your own), the newest first and 16 MB in all; the page says so, and
  when the newest entry it read was written, not whether every error is there: a log can end or change its format
  without a trace. The health alerts' findings, each with a key that changes only when the finding does, go to the
  dashboard's pages in `Status`, which they ask for every 5 minutes; a device keeps the keys it dismissed in its local
  storage, under this server's id. When each failing task began to fail, which Jellyfin doesn't keep, is in
  `plugins/configurations/ServerControlInterface/failing-tasks.json`, with until when the plugin followed the tasks' runs:
  a failure from while it was off is a new one.
- Updates has Jellyfin read each repository that is turned on (`IInstallationManager.GetPackages`), and reads the list of
  stable releases on `repo.jellyfin.org`, only when the page asks and for 15 seconds at most. Jellyfin 12.4 has no check
  for a newer version of itself. An update is installed by Jellyfin's own installer (`Packages/Installed`), for that
  version; the page then looks again, because Jellyfin answers success for a package it couldn't unpack.
- Settings backups writes one zip a copy, with a list of its files, their checksums and the versions that ran
  (`settings-backup.json`). A file Jellyfin is writing as it is read is read again; an automatic copy is compared with the
  newest by those checksums and versions. The copies aren't kept beside the plugins' settings because Jellyfin 12.4 can
  delete that whole folder as it starts, when the path of its data folder has an underscore (`jellyfin #17699`).
- An uploaded copy is checked before anything of it is written: its list, each file's name (only those the plugin gives),
  size and checksum, and that nothing is added. What is kept is a new zip of what was checked, under a name of the
  server's own. No more than the limits is unpacked, whatever the zip says.
- What waits to be put back is in `data/ServerControlInterface/put-back.json`, saved before each file is written;
  when it can't be, no more is written. The files are
  written when the host says every service has stopped, before Jellyfin's own restart starts it again in the same
  process. That restart keeps each library's options in memory (12.4's `CollectionFolder.cs:35`), so the plugin clears them.
- The side panel: Jellyfin 12.4 lists every plugin's pages under Plugins, whatever section they ask for. The page script
  puts copies of these five links beneath Dashboard and hides the ones under Plugins, on the dashboard's pages only.
- The page half is one script added to jellyfin-web's `index.html` as it is served (nothing on disk changes). It
  listens to jellyfin-web's live connection for the server's restart and shutdown messages, takes the Restart
  and Shut down buttons' clicks before Jellyfin's handler, and holds restart and shutdown requests. During a restart
  it asks `Ping` once a second (giving up on an answer after 10 seconds), and at once when the tab comes back to the
  front. A page signed in to another server (jellyfin-web's `multiserver`, told by the server's id, which the script's
  address carries) shows nothing of this one. The build strips the script's comments; the plugin compresses it once at
  the smallest size (about 17 KB with Brotli), and each device keeps it for a year, until the plugin's next version.
- With the dialog, the card and the health alerts all off, nothing is added to the page.
- The edited page goes out as Jellyfin's own does: compressed (Brotli or gzip, as the device asks; about 1.5 KB), with
  an ETag of its own, and as a "not modified" answer when a device reloads a page it already has.
- **Two copies at once.** Installing an older version over a newer one makes Jellyfin 12.4 load both, for one start:
  the next start deletes the older copy's folder and runs the newer one alone. Meanwhile the copy Jellyfin's plugin
  manager gives (the older) does the work; the other stands aside: it passes every request on, starts no timers, writes
  no file and offers no page or API, and says once in the server's log which copies are loaded. To keep the older
  version, stop Jellyfin and delete the newer copy's folder (`plugins/Server Control Interface_<newer version>`, as the
  server log names it) before it starts again: Dashboard › Plugins shows only the copy that runs, so it can't. The
  plugin reads and writes its settings file itself, because Jellyfin's serializer, shared by both copies, fails for the
  second one and would empty the file (`ServerControlInterface/tools/live-two-copies.sh` checks it live).

## Build

```
./build.sh --plugin ServerControlInterface
```

Its tests: `tests/Tests` (the scheduled-restart rules, the history, the script injection, the load and session words,
the disk levels, the log grouping, the health findings, what counts as an update, playback through a restart, and the
settings backup) and `tests/js` (the page script in jsdom against a fake server that restarts, the settings page, the
Sessions, Server health, Server log, Updates and Settings backups pages, and the look they share: one block of styles,
written in each page, kept the same).

In a real Jellyfin, with this plugin alone:

```
flock -o "$(tools/lock-path.sh)" bash -c '
set -e
trap "./tools/live-server.sh stop" EXIT
JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh
node tools/live-pages.js out
node ServerControlInterface/tools/live-restart.js out
node ServerControlInterface/tools/live-playback.js
node ServerControlInterface/tools/live-pages.js out
node ServerControlInterface/tools/live-updates.js out
node ServerControlInterface/tools/live-backups.js out
node ServerControlInterface/tools/live-maintenance.js out
node tools/live-start.js --plugin ServerControlInterface --script ServerControlInterface/sci.js --budget 25,10 --android
node ServerControlInterface/tools/maintenance.js \
    node tools/live-start.js --plugin ServerControlInterface --script ServerControlInterface/sci.js --budget 25,10 --android
node ServerControlInterface/tools/live-shutdown.js out
JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh
node ServerControlInterface/tools/live-shutdown.js out --after
node ServerControlInterface/tools/live-putback.js out
JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh
node ServerControlInterface/tools/live-putback.js out --after'
```

From the repository root. `live-server.sh` starts a server only inside the build lock (the repository's `CLAUDE.md`
*The lock*), so builds and live checks take turns; the trap stops the server however the checks end, and the first
check that fails ends the run with its exit status.

`tools/live-start.js` (the repository's, README *Checking the plugins in a real Jellyfin*) times sci.js's start with
the CPU slowed four times, as a computer's browser and as the Android app, and fails when the median passes 25 ms on
first visits or 10 ms on reloads. Run it when sci.js changed, once as the server is and once with maintenance mode on,
where sci.js sends the request for the sign-in page's maintenance notice as it starts: `tools/maintenance.js` turns it
on as the administrator, runs the command it is given, and turns it off however the command ends (it refuses to start
when maintenance mode is already on). 0.3.1.0's medians in the cloud container, with the default settings: 5.5-7.9 ms
on first visits in four runs of five (12.1 ms in the fifth, the container's noise) and 1.6-2.1 ms on reloads; with
maintenance mode on, 6.4-13.5 ms and 3.0-4.2 ms (five runs).

The eight live checks share `tools/live-common.js`: the server's address and password, their FAIL lines, the API as
a device of their own, the shared films, and signing in through the web client.

`live-restart.js` uses the real dashboard on a desktop and a phone. It schedules a restart and cancels it, then
restarts with the Restart button, Now. It watches the card through each stage, the page's own reload and the report
after it, and saves screenshots.

`live-playback.js` plays a film of its own (300 MB, made once with ffmpeg) in a browser and restarts Jellyfin twice. It
checks that Jellyfin is back within 15 seconds, that the film plays on without standing still, and that `PlaybackInfo`,
asked as Jellyfin starts, waits for its answer. A page opened then asks for sci.js without a version, and gets it once
Jellyfin is ready.

`live-shutdown.js` uses the dashboard's Shut down button. On a phone, the form opens instead of Jellyfin's confirm,
Cancel leaves the server up, and Restart instead restarts it from the Restart dialog. On a desktop, Shut down stops
the server and the card says so. That ends the server; once `live-server.sh` has started it again,
`--after` checks that Recent restarts' newest row is that shutdown, asked by admin. The cloud container isn't a
container to the plugin, so only `tests/js` checks the form's container words.

`live-pages.js` and `live-maintenance.js` run `tools/live-media.py --sets movies` first (the repository's shared live
media, README *Checking the plugins in a real Jellyfin*: it makes only what is missing, so on a server that has it they
start at once) and read the films' ids from its `items.json`; their "devices" only say they play a film, so its length
doesn't matter.

`live-updates.js` checks the side panel (SCI's pages beneath Dashboard, on a desktop and a phone, and after the window
crosses a phone's width), then installs an older Home Load Probe from this repository's published manifest and updates it
from the Updates page. It needs GitHub and `repo.jellyfin.org`; it puts the repositories back and removes the plugin.
With Home Load Probe installed already (the final check before a release, with every plugin), it leaves the update out.

`live-backups.js` changes a setting and runs the daily task, installs an older Home Load Probe (from the same manifest)
and restarts, and checks the copy each makes, and that a body too large to upload is refused as such; then, on the page,
Back up now, Download (each file compared with the server's), Delete, and Upload a copy… with the one downloaded. It
puts the settings back; its copies stay.

`live-putback.js` copies the settings, changes one of Jellyfin's, one of TMDb's and one of a library's, and puts the
three back from the page, with its Restart… button. Then it changes them again and asks again: `live-server.sh` stops the
server with SIGTERM, as `docker stop` does, and `--after` checks them once it has started it. Both times it reads them
through Jellyfin's own API. The settings end as they were.

`live-pages.js` gives the server something to show: a second "device" (with a live connection, as a real app has) that
says it plays Delta, one of the shared films, and a library of its own whose folder is then removed. On a desktop and a
phone it checks the menu, the Sessions page (the load, the player, Stop with a message and Message everyone, both
received by the device) and Server health (the missing folder, the disks, the server's facts), saves screenshots, and
removes its library again (the shared Movies library stays). Its play marks Delta played for the administrator, so it
ends by putting it back to unplayed, which it checks.

`live-maintenance.js` makes a viewer (a user who isn't an administrator), whose devices say they play Alpha and Bravo,
two of the shared films (which marks them played for that viewer alone, a user only this check uses). The administrator turns maintenance mode on from the settings page; the check confirms the
viewer's playing device got the message and the stop command, that the server refuses the viewer's sign-in, requests and
streams but not the web client or the administrator, that the viewer's open page shows the maintenance screen and the
sign-in page the notice, that it stays on through a restart, and that turning it off from the corner card returns the
viewer's page, still signed in. Then it checks *Can finish* (the playing device, and one that reports as a
Chromecast does, get in until they play another item, and the viewer's other sign-ins don't) and the activity log.
