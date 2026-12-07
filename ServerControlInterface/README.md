# Server Control Interface (Jellyfin 12.x plugin)

Admin control of a Jellyfin server from its dashboard. Its first part is about restarting. You choose when Jellyfin
restarts, without cutting anyone off by surprise, and a card in the corner tells you when it's back. Only
administrators see any of it.

## Install

1. In Jellyfin, Dashboard › Plugins › Repositories, add the plugin repository (`https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`),
   then install **Server Control Interface** from the Catalog. By hand instead: unzip
   `servercontrolinterface_<version>.zip` from the Releases page into a new folder `ServerControlInterface_<version>` in
   Jellyfin's `plugins` folder.
2. Restart Jellyfin, then reload the web client.

Everything is on from the start. Dashboard › Server Control Interface (in the side panel) has the switches.

## The Restart dialog

The dashboard's **Restart** button opens this dialog in place of Jellyfin's "Are you sure?". First it shows what a
restart would interrupt: who is watching what (and whether it is transcoding), which scheduled tasks are running, and
which plugins are waiting for the restart. Then you pick when:

| When | What happens |
|---|---|
| **Now** | Restarts straight away. With someone watching, the button says how many streams it stops. |
| **When nobody is watching** | Waits until nothing has played and no task has run for 30 seconds, then restarts. |
| **In a few minutes, warning viewers** | Shows "Jellyfin restarts in 5 minutes." and your message on every screen, again a minute before, then restarts. |
| **At a set time** | Restarts at that time today, or tomorrow if it has passed. Viewers are warned 5 minutes before, and again a minute before. |

The dialog picks **Now** when nobody is watching and a warning first when someone is. A scheduled restart is kept by
the server, so you can close the page. While one is waiting, the dashboard shows it in the corner with **Cancel
restart** and **Restart now…**, and the plugin's settings page lists it too. It is kept in memory: a restart for any
other reason, a crash included, clears it.

The plugin also holds any other restart request from the web client for the same dialog (axios and fetch both). If
Jellyfin's page ever changes so the button isn't recognised, Jellyfin's own restart still works, and the card still
follows it.

## The restart card

Every restart is followed in a corner card, whoever started it: this dialog, Jellyfin's own button, another
administrator, a plugin install, or `docker restart`. The card shows four stages:

1. **Shutting down**: Jellyfin has said it is restarting; playback and tasks stop.
2. **Offline**: the server doesn't answer. A timer runs.
3. **Starting**: Jellyfin answers with its "Server is loading" page.
4. **Back**: the server answers as a new start. Each start gets its own id from the plugin, so a server that never
   went down isn't mistaken for one that restarted.

Once Jellyfin is back, the card says how long the restart took (the server's own measure, from the moment it began to
stop). It also names any plugin that failed to load, and any still waiting for another restart. It then reloads the
page, so the page runs the server's current scripts, and shows the report again after the reload. Without a failure,
the report goes after 20 seconds.

While Jellyfin is down:
- **The tab's title** follows the restart ("↻ Restarting 0:42 · Jellyfin", then "✓ Jellyfin is back"), so you can work
  in another tab.
- **A notification and a sound**, if you tick it in the dialog: they come when Jellyfin is back, if the tab is in the
  background.
- **Leaving the page asks first.** Jellyfin can't send any page until it is back, so a reload too early would show
  the browser's "can't connect" page. If you do reload while Jellyfin is starting, its own loading page shows, and the
  card picks up where it was once the dashboard is back.
- **Taking longer than usual?** After three times the usual restart (at least a minute), the card says so. It names
  any plugin installed or updated for this restart, the usual cause, and points to the server's log.
- **Shut down instead of restarting:** the card says Jellyfin has stopped. In a container it adds that Docker or
  Podman may start it again, and keeps watching. With Docker's `unless-stopped` or `always` policy that is what
  happens: Jellyfin's Shut down button stops it, and Docker starts it again.
- **A lost connection** with no word from the server (a network blip, a crash) shows "Lost the connection". If the
  same start of the server answers again, the card says "Connected again" and goes.

## Settings

| Setting | Default |
|---|---|
| Ask when and how to restart (the dialog) | On |
| Follow restarts in a corner card | On |
| Reload the page when Jellyfin is back | On |
| Minutes of warning the dialog offers | 5 |
| Message on viewers' screens | "Jellyfin is restarting for maintenance and will be back in a minute or two." |

Below the settings, **Scheduled restart** shows the waiting restart and the plugins waiting for one, with **Restart…**
(the dialog) and **Cancel restart**. **Recent restarts** lists the last 10: when, how long, how they were asked for, by
whom, and whether every plugin loaded. Starts without a clean stop (a crash or a power cut) are marked. The history is
kept in `plugins/configurations/ServerControlInterface/history.json` (the last 30).

## How it works

- The server half gives each start of the server its own id and records each stop and start (in-process restarts
  included: Jellyfin restarts inside its own process, so Docker isn't involved). It also keeps the scheduled restart,
  sends the warnings with Jellyfin's own message command, and restarts with Jellyfin's own restart. Endpoints, under
  `/ServerControlInterface`: `Ping` (the start's id, anonymous), `Status`, `Restart` (POST, DELETE), administrators
  only.
- The page half is one script added to jellyfin-web's `index.html` as it is served (nothing on disk changes). It
  listens to jellyfin-web's live connection for the server's restart and shutdown messages, takes the Restart button's
  click before Jellyfin's handler, and holds restart requests. During a restart it asks `Ping` once a second, and at
  once when the tab comes back to the front.
- With both the dialog and the card off, nothing is added to the page.

## Build

```
./build.sh --plugin ServerControlInterface
```

Its tests: `tests/Tests` (the scheduled-restart rules, the history, the script injection) and `tests/js` (the page
script in jsdom against a fake server that restarts, and the settings page).

In a real Jellyfin, with this plugin alone:

```
JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh
JELLYFIN_LIVE_PLUGINS=ServerControlInterface node tools/live-pages.js out
node ServerControlInterface/tools/live-restart.js out
./tools/live-server.sh stop
```

`live-restart.js` uses the real dashboard on a desktop and a phone. It schedules a restart and cancels it, then
restarts with the Restart button, Now. It watches the card through each stage, the page's own reload and the report
after it, and saves screenshots.
