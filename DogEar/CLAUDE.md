# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds DogEar's own parts. It differs from the root in
four places: `player.js`'s line budget (*The budgets*), the timers that run on a hidden page and the C# types that share
a file (*DogEar's code*), and two lanes in `audiobooks.js` (*Agents*). "README" is DogEar's here, unless it says the
root's.

## Checking a change

- **The .NET tests** (`tests/Harness`, `tests/Integration`) reference the plugin DLL in `bin/Release`, which a bare
  `dotnet run` there doesn't rebuild: it tests the last build. Use `./build.sh --plugin DogEar`, or build the plugin in
  Release first.
- **The live check** (root *When to do what*), inside the lock with DogEar alone (root *The lock*), by what changed:
  - `player.js`, how `audiobooks.js` starts, moves or stops a book, or the server's part in that (`Playback/`,
    `Api/PlaybackController.cs`, `Library/BookService.Playback.cs` and `.Progress.cs`): `DogEar/tools/live-player.js`,
    on the books `./tools/live-media.py --sets books,music` makes (the whole command is at the top of the script);
  - anything else a device shows or loads (the pages, the styles, how the server adds the scripts to the page): a script
    of your own that uses it;
  - `audiobooks.js`, whatever the part: the start-up check too (*The budgets*);
  - the settings page: `tools/live-pages.js`.
- **A live script of your own** clears the book's progress between its cases (`DELETE Audiobooks/Books/{id}/Progress`):
  a place one case leaves has the next one resume there. After a start of DogEar's own, wait 30 s before a start from
  Jellyfin's side: until then auto-resume may leave that book's files alone (dogear-bug-folder-play-soon-after-start).
- **A test build someone installs** is made in a scratch copy, never committed, with a new number for each build: above
  the installed version, below the next release's, in `build.yaml` and the `.csproj` (`AssemblyVersion`,
  `FileVersion`). Devices keep the scripts cached by version, so one with a number they had runs the old scripts; one
  below the installed version doesn't stay installed (README *Upgrading*).

### A test on the old code

The JS tests take `DOGEAR_WEB=<folder>`, a folder with another version's scripts: `git archive <commit>
DogEar/Jellyfin.Plugin.DogEar/Web | tar -x --strip-components=3 -C <folder>`, then
`DOGEAR_WEB=<folder> node DogEar/tests/js/player.test.js` (or `audiobooks.test.js`). For the C#: the root's *Common
commands*.

### Tests on a virtual clock

`tests/js/audiobooks.test.js` and `player.test.js` require the shared virtual clock (`tools/virtual-clock.js`) before
jsdom: page time moves on only while the process is idle, so minutes of it take seconds, the same way each time. Its
header says what it replaces, what stays real, what stops a run and what each switch does. `player.test.js`'s `setup()`
keeps its own clock (`t.clock`) for its window's `Date.now` and the timers of a second or more.
- Wait with the suite's own helpers (`wait`, `waitFor`, `turns`, `t.clock`), for the page time the code needs: a margin
  for a busy machine buys nothing. A check that something did *not* happen still waits past the timer that would do it.
- Real work (a socket, a file read, a real timer) while a clock timer is set stops the run with "real work pending":
  fake it.
- Run a new timing test under the switches too: `VCLOCK_FLIP=1`, `VCLOCK_LATE=1` and `5`, `VCLOCK_JITTER=3` and
  `VCLOCK_CPU=2` with `VCLOCK_SEED=1` to `3`. Give one that fails under any of them a margin.
- `VCLOCK_OFF=1` runs a suite on real time (minutes), to compare.

## DogEar's code

**Scripts**
- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- These timers run on a hidden page too, exceptions to the root's rule, as a book plays on with the phone locked:
  - `audiobooks.js`'s one timer for the next moment that matters: a chapter, the sleep timer, the book's end
    (`scheduleWake`);
  - its settings' retry (`settingsFailed`): a page that never got them follows no book;
  - its one wait of a book's end at its skipped end credits (`queueBackOrStop`, 20 s at most);
  - its asking for a book whose stream broke off (`lostSoon`, every 15 s, for 5 minutes at most): a locked phone's
    book comes back by itself;
  - `player.js`'s `watchSleep` (Android's sleeping sound path): don't change it without a device.

  Short waits that follow a press or a player's event (a start's timeout, say) run there as well. Nothing else runs on
  and on there, or only to draw.
- `Web/jellyfin-fallback.css` is generated from jellyfin-web's own styles: never edit it. At a move to a new Jellyfin,
  make it again: `node DogEar/tools/jellyfin-css.js <jellyfin-web>`, on a copy with its packages installed (root README
  *jellyfin-web's own tests and build*).
- A new `hub` function of `player.js`'s that `audiobooks.js` calls gets an answer for "no player" at the top of
  both scripts (in `audiobooks.js` for when `player.js` didn't load), unless it is reached only once there is a player.

**Around Jellyfin's players**

`player.js` never acts on them (the root's *One plugin per conversation*). How it behaves there, with Jellyfin's lines,
the reasons and the known limits, is in its comments, at the names below. Read them before changing it, and keep them in
step with the code. The open limits are in dogear-limit-stop-while-loading and dogear-limit-start-on-its-way.
- **Another player left behind** (`leftBehind`, `letGoOther`): after a song or a video, its local player can stay current
  with nothing loaded as a book starts. Never one with a queue of its own: the Android app's video player doesn't tell
  jellyfin-web what it plays. A video's player only when it was emptied for a book: its own next video may still be on
  its way, and nothing tells that from a player left empty for good (dogear-limit-stop-while-loading 6).
  When the book's start never comes, DogEar has playbackManager drop it:
  - at the Stop that ends the start (`watchStop`), unless a change of item past its stop is bound for another player;
  - when the book's late `play()` isn't played (`unanswered`), or loses to a newer play still under way (`loses`,
    `losesLate`),
    unless a newer change of item is past its stop. Not when the book lost to an item that plays (`gaveWay`);
  - when `audiobooks.js` takes its start as lost (`startTimedOut`, `hub.letGo`), unless a change of item is past its
    stop.
- **Jellyfin's controls while the book's file is on its way.** These reach the book though no player, or the one left
  behind, is current. When each starts and stops to count is in the comments named; what gets lost is in the two limits:
  - a Pause or a Play, passed on naming DogEar's player (*a pause as a file comes*, `filesAsked`);
  - a skip or a seek, the same way, but only once the file's `play()` has come (`watchSeeks`). A speed never is;
  - a Stop: every file on its way is noted as stopped (`watchStop`), and it names DogEar's player once
    `play()` has come.
- ***a stop between two items***: a Stop ends every file on its way (`filesAsked`), not only the latest. Its `play()`
  isn't played, and is never answered: jellyfin-web would report a start, and the stopped book would show as playing.
- ***the newest start wins***: every play asked of playbackManager has a number (`noteStart`; DogEar's plays of one
  start share one), and a play asked with no player current, which jellyfin-web stops for nothing, wins or loses by
  it. A file's `play()` isn't played while a newer play is under way or one that reached a player plays there
  (`loses`), nor is a file started that loaded while a pick for another player got under way (`losesLate`); a file
  loading gives way to an item another local player starts (`giveWay`) and to another item's start
  in DogEar's player (`replaced`). What a play started isn't taken back, and Jellyfin's players aren't stopped: an
  older song that starts once a newer book plays, plays beside it (`wcf-bug-older-song-over-marked-play`). A theme
  song, an e-book and photos are no play a file loses to (`themeSong`, `shown`), but a theme song that starts as a
  book loads still ends the load. DogEar's player, left current with nothing loaded by an older play, is let go for
  the newer one, which would throw on it (`stoppedForPlay`, `letGoBefore`), but not for a pick as the queue's next file
  loads.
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
- DogEar can be holding its work (`Storage/DataHold.cs` says when, and what waits). Playback, settings and bookmarks are
  never held: a 503 would lose them. Anything new that acts outside DogEar's own files asks first:

  | | In an endpoint | Elsewhere |
  |---|---|---|
  | Goes by the settings (a metadata lookup, say) | `TryResolveToChange` or `WhileHeld`, with `lookup: true` | `DataHold.LookupsHeld` |
  | Anything else | the same, without it | `DataHold.Held` |
- What acts on its own (a hosted service, a task, a provider, a filter) does nothing while `Plugin.StandsAside`: two
  copies of DogEar can be loaded.
- A write to a book's Jellyfin item goes through `ItemWrites.RunAsync`, or it puts back what another write changed.
- A new or changed endpoint goes in README *REST API*, and a new or changed file in README *Files and data*, in the same
  commit.

## Settled designs

Tried the other way, or decided by the user. Don't undo one without new facts: the reasons are at the names.
- **The page tells which file was picked** (`BookService.NotePick`, `POST Picked`, `pressed` on `Play`): the server
  doesn't guess it from Jellyfin's queue to set the book's place. (Auto-resume does read the queue, for a move back to
  file 1: `DeviceTurns.Moved`.) Another file's first 10 s aren't the book's place, unless it was picked or the file
  before it played to its end.
- ***Play after a long pause*** (`audiobooks.js`; `player.js`'s `unpause`, `hub.playAsked`): Play on a book paused 30 s
  or more first asks the server whether its place moved elsewhere (another device, another tab of this one, a change by
  hand), and goes there if so. One rule, `waiting()`, says whether a held Play still counts: add no flags beside it.
  The page compares no places itself: a device that played on with no network is ahead of the server.
- ***A stream that broke off*** (`audiobooks.js`; `player.js`'s `hub.lost`, `hub.askAgain`, `endedOrBroke`): the page
  asks, not the player. Every 15 s and at the browser's `online`, for 5 minutes, it asks the server whether the book
  moved elsewhere, and only "not moved" has the player report the break to jellyfin-web, which then loads the stream
  again. One record (`lost`) and one rule, `reconnecting()`, say whether the break still counts: add no flags beside
  it. Meanwhile the book shows as playing, with a message at the first try and one at giving up (the user's
  decision, 2026-12-27), and a Pause then pauses for real. A change's stream that fails as it starts is never answered to
  jellyfin-web: it would try twice more at once and stop the book (playbackmanager.js v12.4 lines 1817 and 3529).
- **A seek or a speed from Jellyfin's controls that comes before the book's file** is let go: keeping it for later, or
  blocking the controls, was turned down (dogear-limit-start-on-its-way, case 13). A further Next or Previous is kept
  (`audiobooks.js`, *a Next or Previous while the last one's file comes*). What DogEar's own controls do then is another
  matter, in the comments at `startMove` and `setRate`.
- **Each file on its way has its own note** (`filesAsked`, whose comment says what ends it). Another file's start
  doesn't end it, as nothing cancels the first: tried in review, that lost a Pause.

## The budgets

The root's *Scripts every device loads* budgets; README *Budgets for the device scripts* gives the numbers.
- **Size**, of both scripts as DogEar sends them: `tests/Harness`. Every build prints both.
- **Wraps:** `tests/js/audiobooks.test.js` (*budgets*). It also holds `player.js` at 3,000 lines at most (the
  user's decision; the root says 2,000): past them it needs a start-up budget of its own.
- **Start-up** of `audiobooks.js`: run this live with DogEar alone whenever it changes, and with `--together` in the
  final check before a release: `node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js
  --budget 100,20 --android`.

When one fails, make the change cheaper first. A wrap added to the list raises a budget too.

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
