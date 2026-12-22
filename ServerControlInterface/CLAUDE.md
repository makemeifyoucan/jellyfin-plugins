# Server Control Interface: notes for Claude sessions

The repository's `CLAUDE.md` applies in full; its *Changing a plugin's code* says how every plugin's code is changed
(one kind of change per commit, a fix's steps, proving a reorganization, organization, when to do what). This file adds
Server Control Interface's own parts.

## Checking it

- Build and test alone: `./build.sh --plugin ServerControlInterface`.
- Live checks, alone, against the server `JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh`
  starts (through the lock, with `trap "./tools/live-server.sh stop" EXIT`):
  - `node ServerControlInterface/tools/live-pages.js <dir>`: the pages, the edited index.html (compressed, 304 on a
    reload), sessions, health, the log;
  - `node ServerControlInterface/tools/live-updates.js <dir>`: the sidebar, and an update installed from the Updates page;
  - `node ServerControlInterface/tools/live-restart.js <dir>`: a real restart from the dashboard;
  - `node ServerControlInterface/tools/live-maintenance.js <dir>`: maintenance mode with a real viewer;
  - `node ServerControlInterface/tools/live-shutdown.js <dir>`: the Shut down button's form, then a real shutdown, which
    ends the server: so last, then `JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh` starts it
    again and `node ServerControlInterface/tools/live-shutdown.js <dir> --after` checks the history;
  - sci.js's start-up, when sci.js changed (*Budgets*):
    ```bash
    node tools/live-start.js --plugin ServerControlInterface --script ServerControlInterface/sci.js \
      --budget 25,10 --android
    ```
    then the same command again as `node ServerControlInterface/tools/maintenance.js <the command>` (maintenance mode
    on while it runs);
  - and `node tools/live-pages.js <dir>`.
- `ServerControlInterface/tools/live-two-copies.sh` starts its own server with two copies of the plugin installed, so it
  takes the lock itself, as `build.sh` does (inside an outer `flock -o` it goes straight on):
  `ServerControlInterface/tools/live-two-copies.sh`.

## A test on the old code

The JS tests read the scripts from the plugin's folder, and the C# tests build against the plugin. To run a new test
on an older commit, use a worktree at that commit (`git worktree add <dir> <commit>`, then
`ln -s <main checkout>/node_modules <dir>/node_modules`), copy the test file into it, with every file it loads that the
old commit lacks or has older (the C# suite's `Program.cs` runs `tools/strip.js` and loads `tests/js/same-code.js`,
which loads `tools/check-served.js`, which loads `tools/check-organization.js` and `tools/strip.js`), and run the test
there.

## Its code

- C#: a type per file, except small types only one other type uses (the root's rule) and the types of one JSON shape
  (an answer the API sends, or a file the plugin stores), which share a file named after the shape's root, so the whole
  shape reads in one place: `Health/HealthReport.cs`, `Restart/ServerSnapshot.cs`, `Sessions/SessionsSnapshot.cs`,
  `Logs/LogPage.cs`, `Updates/UpdatesReport.cs`, `Maintenance/MaintenanceState.cs`. A type that two shapes hold (`MaintenanceLine`, in the
  server's snapshot and in maintenance mode's answer) has a file of its own.
- `Web/sci.js` opens with a map of its sections and the dialog's sub-sections: keep it in step with the headers.
- The browser functions sci.js wraps are in its *wraps* section, each wrapped once, and the other sections add
  handlers to its tables (`REQUEST_HANDLERS`, `SOCKET_HANDLERS`). A section adds a handler there; it never wraps a
  function itself.

## Budgets (sci.js, loaded by every device)

- **Size:** 18 KB as devices get it: the bytes `Web/PageScript.cs` sends, stripped of whole-line comments and
  indentation by the build (`Strip="true"` in the project: `tools/strip.js`), then Brotli at its smallest, compressed
  once (`ScriptBudgetKb` in `tests/Tests/Program.cs`). Every build prints the size on the C# suite's last line, and
  `ServerControlInterface/tools/live-pages.js` checks the bytes a real Jellyfin sends against the same number. Comments
  cost devices nothing, so write them where they help. The stripping is safe only while no string, template literal or
  block comment (but the opening one) spans lines: the C# suite checks that the bytes sent are what `node
  tools/strip.js` makes of `Web/sci.js`, and runs `tests/js/same-code.js` (acorn) to check that they are the source's
  code, token for token, with the same line breaks (build.sh checks every plugin's scripts with the same rule, in
  `tools/check-served.js`). A change to the rule is a change to `tools/strip.js`, through an `all-` item for the All
  plugins conversation (`tools/` is theirs). History: 22 KB, then 24 and 25 KB for the whole-plugin reviews' fixes, as
  Jellyfin compressed the whole file; lowered to 18 KB, with the user, once it was stripped and compressed once (25.0 KB
  to 12.9 KB).
- **Wraps:** XMLHttpRequest's `open` and `send`, `fetch`, `WebSocket`. The list is `WRAPS` in `tests/js/sci.test.js`.
  Every test window, as it closes, fails on any other change to window, document, history, navigator, console, JSON,
  the shared prototypes (`surfacesOf` lists them) or jellyfin-web's ApiClient (a value, a getter, a setter or a flag,
  added or removed), besides the script's own global.
- **Start-up:** sci.js is over 2,000 lines, so the shared `tools/live-start.js` holds its start-up in a real Jellyfin
  (the root's *Scripts every device loads*): 25 ms on first visits and 10 ms on reloads, the median with the CPU slowed
  four times, as a computer's browser and as the Android app. Run it with this plugin alone whenever sci.js changes (the
  command is in *Checking it*), and with `--together` in the final check before a release. It loads the sign-in page
  with the settings as saved (by default every feature on). Run it twice: as it is, and with maintenance mode on
  (`node ServerControlInterface/tools/maintenance.js <the command>`, which turns it on, runs the command, and turns it
  off however it ends), the slower path, where the page is served with `m=1` and sci.js sends the request for the
  maintenance message as it starts (`signInNotice`, from `start()`). Only that is timed: the notice drawn from the
  answer runs in a promise callback, which `live-start.js` doesn't count. README *Build* gives the measured medians.
  When it fails, make the change cheaper first.
- Raise any of them only on purpose, and say why in the commit.

## Agents

- Agent lanes split by file: the C#, `Web/sci.js`, and the pages (`Configuration/*.html`). Two lanes in one file: no.
