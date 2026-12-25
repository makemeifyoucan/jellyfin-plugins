# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds DogEar's own parts. It differs from the root in three
places: `player.js`'s line budget (*The budgets*), the timers that run on a hidden page (*DogEar's code*) and two lanes
in `audiobooks.js` (*Agents*).

## Checking a change

- **The .NET tests** (`tests/Harness`, `tests/Integration`) reference the plugin DLL in `bin/Release`, which a bare
  `dotnet run` there doesn't rebuild: it tests the last build. Use `./build.sh --plugin DogEar`, or build the plugin in
  Release first.
- **When a live check is due** (root *When to do what*), inside the lock with DogEar alone (root *The lock*):
  - `player.js`, how `audiobooks.js` starts, moves or stops a book, or the server's `Playback/`:
    `DogEar/tools/live-player.js`, on the books `./tools/live-media.py --sets books,music` makes (the whole command is
    at the top of the script);
  - `audiobooks.js`: the start-up check too (*The budgets*);
  - the settings page: `tools/live-pages.js`.
- **A live script of your own** clears the book's progress between its cases (`DELETE Audiobooks/Books/{id}/Progress`):
  a place one case leaves has the next one resume there. For 30 s after a start of DogEar's own, auto-resume leaves
  that book's files alone (`BookService.Playback.cs`, `_intents`): wait it out before a start from Jellyfin's side.
- **A test build someone installs** gets a version number of its own (`build.yaml` and the `.csproj`), below the next
  release's: devices keep the scripts cached by version (`?v=`), so one with the installed number runs the old ones.

### A test on the old code

The JS tests take `DOGEAR_WEB=<folder>`, a folder with another version's scripts: `git archive <commit>
DogEar/Jellyfin.Plugin.DogEar/Web | tar -x --strip-components=3 -C <folder>`, then
`DOGEAR_WEB=<folder> node DogEar/tests/js/player.test.js` (or `audiobooks.test.js`). For the C#, run the new test in a
worktree at the parent commit, with only the test file brought over.

### Tests on a virtual clock

`tests/js/audiobooks.test.js` and `player.test.js` require the shared virtual clock (`tools/virtual-clock.js`) before
jsdom: page time moves on only while the process is idle, so minutes of it take seconds, the same way each time. Its
header says what it replaces, what stays real, what stops a run and what each switch does. `player.test.js`'s `setup()`
keeps its own clock (`t.clock`) for its window's `Date.now` and the timers of a second or more.
- Wait with `wait(ms)`, `turns()` and `waitFor(cond, ms)`, for the page time the code needs: a margin for a busy machine
  buys nothing. A check that something did *not* happen still waits past the timer that would do it.
- Real work (a socket, a file read, a real timer) while a clock timer is set stops the run with "real work pending":
  fake it.
- Run a new timing test under the switches too: `VCLOCK_FLIP=1`, `VCLOCK_LATE=1` and `5`, `VCLOCK_JITTER=3` and
  `VCLOCK_CPU=2` with `VCLOCK_SEED=1` to `3`. Give one that fails under any of them a margin.
- `VCLOCK_OFF=1` runs a suite on real time (minutes), to compare.

## DogEar's code

**Scripts**
- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- These timers run on a hidden page too, exceptions to the root's rule, as a book plays on with the phone locked:
  - `audiobooks.js`'s one timer for the next moment that matters while a book plays: a chapter, the sleep timer, the
    book's end (`scheduleWake`);
  - its settings' retry (`settingsFailed`): a page that never got them follows no book;
  - its one wait of a book's end at its skipped end credits (`queueBackOrStop`, 20 s at most);
  - `player.js`'s `watchSleep` (Android's sleeping sound path): don't change it without a device.

  Short waits that follow a press or a player's event (a start's timeout, say) run there as well. Nothing else runs on
  and on there, or only to draw.
- `Web/jellyfin-fallback.css` is generated from jellyfin-web's own styles: never edit it. A move to a new Jellyfin runs
  `node DogEar/tools/jellyfin-css.js <jellyfin-web>` again.

**Around Jellyfin's players**

`player.js` never acts on them (the root's *One plugin per conversation*). How it behaves there, with Jellyfin's lines,
the reasons and the known limits, is in its comments, at the names below. Read them before changing it, and keep them in
step with the code. The open limits are in dogear-limit-stop-while-loading and dogear-limit-start-on-its-way.
- **Jellyfin's audio player left behind** (`leftBehind`, `letGoOther`): after a song, `htmlaudioplayer` (the desktop
  app's `mpvaudioplayer`), never the video player or a reader, can stay current with nothing loaded as a book starts.
  When the book's start never comes, DogEar has playbackManager drop it:
  - at the Stop that ends the start (`watchStop`), unless a change of item past its stop is bound for another player;
  - when the book's late `play()` isn't played (`unanswered`), or `audiobooks.js` takes its start as lost
    (`startTimedOut`, `hub.letGo`), unless any change of item is past its stop.
- **Commands while the book's file is on its way** (*a pause as a file comes*, `watchSeeks`, `watchStop`) are passed on
  naming DogEar's player:
  - a Stop, a Pause or a Play from the moment the start asks DogEar's player for its profile until the file plays,
    however long that takes (`filesAsked`; before it, 15 s at most, and not for the page's first start);
  - a skip or a seek once the file's `play()` has come. A speed isn't (a limit).
- ***a stop between two items***: a Stop ends every file on its way (`filesAsked`), not only the latest. Its `play()`
  isn't played, and is never answered: jellyfin-web would report a start, and the stopped book would show as playing.
- ***a start elsewhere as a file loads***: a book started with no player current gives way to an item another local
  player plays, whichever was picked first, and to another item's start in DogEar's player (`replaced`).
- ***a pause between two files***: what `paused()` answers while the player holds nothing. `audiobooks.js`
  (`startMove`, `watchPauseBetween`) relies on it, and on the `unpause` a Play fires there.

**Server**
- Types stored together as one JSON shape share a file. JSON and XML follow declaration order, so a stored shape stays
  in one file, and the move checker (`tools/check-moves.sh --plugin DogEar`) holds each one-file type's serialized
  order.
- What DogEar stores, it still reads as earlier releases wrote it.
- Jellyfin gives a renamed, moved, combined or converted book new item ids. So anything new stored for a book or a file
  moves to the new ones in both places that do that, each with a test: `Library/RenameTracker.cs` and
  `Combine/M4bCombiner.Migration.cs`.
- A new or changed endpoint goes in README *REST API*, and a new or changed file in README *Files and data*, in the same
  commit.

## Settled designs

Tried the other way, or decided by the user. Don't undo one without new facts: the reasons are at the names.
- **A picked file is told by the page** (`BookService.NotePick`, `POST Picked`, `pressed` on `Play`): the server never
  guesses a pick from Jellyfin's queue. Another file's first 10 s aren't the book's place unless it was picked.
- ***Play after a long pause*** (`audiobooks.js`; `player.js`'s `unpause`, `hub.playAsked`): Play on a book paused 30 s
  or more first asks the server whether another device moved its place, and goes there if so. One rule, `waiting()`,
  says whether a held Play still counts: add no flags beside it. The page compares no places itself: a device that
  played on with no network is ahead of the server.
- **Before a book's file comes**, only a Stop, a Pause and a Play are kept. Blocking the controls, or keeping seeks and
  speeds too, was turned down.
- **Each file on its way has its own note** (`filesAsked`), ended by the play that asked for it. Another file's start
  doesn't end it, as nothing cancels the first: tried in review, that lost a Pause.

## The budgets

The root's *Scripts every device loads* budgets; README *Budgets for the device scripts* gives the numbers.
- **Size**, of both scripts as DogEar sends them: `tests/Harness`. Every build prints both.
- **Wraps:** `tests/js/audiobooks.test.js` (*budgets*). It also holds `player.js` under 2,500 lines (the user's
  decision; the root says 2,000): past them it needs a start-up budget of its own.
- **Start-up** of `audiobooks.js`: run this live with DogEar alone whenever it changes, and with `--together` in the
  final check before a release: `node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js
  --budget 100,20 --android`.

When one fails, make the change cheaper first. Raise a budget, or add a wrap to the list, only on purpose, and say why
in the commit.

## Agents

- Agent lanes split by file: one each for the C#, `player.js` and `audiobooks.js` has worked. Two lanes in one file: no,
  except in `audiobooks.js` (the user's decision, an exception to the root's "lanes only where files don't overlap"):
  one lane in its playback part and one in its UI part may run at once.
- Each of those two changes only its own part: its sections, its lines of the file's map, its entries in
  `tests/organization.json`, its tests in its own section of `audiobooks.test.js`, and the fields of the shared `state`
  only its part uses (the start record `planned`, its kept Pause and watch included, is the playback lane's). Neither
  changes a field both parts use, the start-up part, or a budget.
- The conversation cherry-picks both, then runs the whole suite, the size budgets and the start-up check on the result:
  two lanes can each fit a budget and miss it together.
