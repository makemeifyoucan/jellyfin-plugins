# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds DogEar's own parts. It differs from the root in
four places: `player.js`'s line budget (*The budgets*), the timers that run on a hidden page and the C# types that share
a file (*DogEar's code*), and two lanes in `audiobooks.js` (*Agents*). "README" is DogEar's here, unless it says the
root's.

## Checking a change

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

`tests/js/audiobooks.test.js` and `player.test.js` run on the shared virtual clock: read the header of
`tools/virtual-clock.js` before you write a timing test. `player.test.js`'s `setup()` keeps its own clock (`t.clock`)
for its window's `Date.now` and `performance.now`, and the timers of a second or more.
- Wait with the suite's own helpers (`wait`, `waitFor`, `turns`, `t.clock`), for the page time the code needs: a margin
  for a busy machine buys nothing. A check that something did *not* happen still waits past the timer that would do it.
- Run a new timing test under the switches too: `VCLOCK_FLIP=1`, `VCLOCK_LATE=1` and `5`, `VCLOCK_JITTER=3` and
  `VCLOCK_CPU=2` with `VCLOCK_SEED=1` to `3`. Give one that fails under any of them a margin.

## DogEar's code

**Scripts**
- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- These timers run on a hidden page too, exceptions to the root's rule, as a book plays on with the phone locked:
  - `audiobooks.js`'s one timer for the next moment that matters: a chapter, the sleep timer, the book's end
    (`scheduleWake`);
  - its settings' retry (`settingsFailed`): a page that never got them follows no book;
  - its one wait of a book's end at its skipped end credits (`queueBackOrStop`, 20 s at most);
  - its asking for a book whose stream broke off (`lostSoon`, 5 and 15 s after the break and every 15 s while
    its record stands, every 5 s for a file at its end): a locked phone's book comes back by itself;
  - `player.js`'s `watchSilence` (every 5 s from a `waiting`, a `stalled` or a Play until the sound moves on with data
    coming): a stream gone silent gives no error, so a locked phone's book would stay silent;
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
the reasons and the known limits, is in its comments, in the sections and at the functions named below. Read
them before changing it, and keep them in step with the code. The open limits are in dogear-limit-stop-while-loading and
dogear-limit-start-on-its-way.
- **Another player left behind** by a song or a video (`leftBehind`, `letGoOther`), current with nothing loaded as a
  book starts: DogEar has playbackManager drop it when the book's start never comes (`watchStop`, `leftEmpty`,
  `startTimedOut` in `audiobooks.js`). Never one with a queue of its own; a video's only when it was emptied for a book.
- ***a pause as a file comes***: while a book's file is on its way (`filesAsked`) and no player is current, or only one
  left behind, a Pause or a Play of Jellyfin's is passed on naming DogEar's player; a skip or a seek (`watchSeeks`) only
  once the file's `play()` has come; a speed never.
- ***a stop between two items***: a Stop ends every file on its way, not only the latest. No `play()` of theirs is
  answered: jellyfin-web would report a start, and the stopped book would show as playing. `watchStop`'s
  comment says when the Stop is passed on naming DogEar's player.
- ***the newest start wins***: every play asked of playbackManager has a number (`noteStart`), and a book's file isn't
  played while a newer play is under way (`loses`, `losesLate`). What a play started isn't taken back: a book's file
  still on its way gives way to whatever another local player starts first, older or newer (`giveWay`). Jellyfin's
  players aren't stopped: an older song that starts once the book plays, plays beside it, unless Web Client Fixes (0.31
  or later) refuses it (`wcf-bug-late-song-beside-book`).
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
- ***A stream that broke off*** (`audiobooks.js`, the section of that name; `player.js`'s `hub.lost`, `hub.askAgain`,
  `endedOrBroke`, `failBreak`): the page asks, not the player: whether the book moved elsewhere, and only "not moved"
  has the player report the break to jellyfin-web again. One record (`lost`) and one rule, `reconnecting()`, say
  whether the break still counts: add no flags beside it. The record says what is shown and asked; what the stream
  does is the player's to say (`hub.brokeOff`). When the sound stopped (`brokenOff.left`: the break, or the listener's
  Pause for a book that stood paused) is noted once, and a place picked since doesn't move it: DogEar's own seeks
  reach the player as the listener's do, and a question cut short misses a move elsewhere (tried and taken out,
  2026-12-27). The book shows as playing meanwhile, with a message at the second
  try and one at giving up (the user's decision, 2026-12-27). The player keeps from jellyfin-web what it would answer by
  stopping the book. A file's end is such a break too (`ended`, `broke`): jellyfin-web asks once for what comes next and
  drops the book when refused, so it hears of the end only once DogEar's server has answered. A direct play's break it
  doesn't hear of either: the player loads the same address again (`loadAgain`), at once only at the first break or after
  a minute played (a connection that drops again and again would have it load without end), and leaves the third ask in
  a row to jellyfin-web's conversion. Two probes pin both sides
  ("random runs" in `player.test.js` and `audiobooks.test.js`).
- **A device heard again after its reports stopped coming** (`PlaybackMonitor.Outdated`): where it stands is the book's
  place when no other play changed the book since it was last heard (it is ahead of the server). After another device
  played on, it isn't. What the device tells after that counts again (played on there, or a place picked): "last
  heard" is its last report, taken or not. A device heard all along is never held back so: holding back every report
  that follows another device's change broke two devices that play at once. The limits are in
  dogear-limit-back-from-no-network.
- **A seek or a speed from Jellyfin's controls that comes before the book's file** is let go: keeping it for later, or
  blocking the controls, was turned down (dogear-limit-start-on-its-way, case 13). A further Next or Previous is kept
  (`audiobooks.js`, *a Next or Previous while the last one's file comes*). What DogEar's own controls do then is another
  matter, in the comments at `startMove` and `setRate`.
- **Each file on its way has its own note** (`filesAsked`, whose comment says what ends it). Another file's start
  doesn't end it, as nothing cancels the first: tried in review, that lost a Pause.

## The budgets

README *Budgets for the device scripts* gives the numbers and what checks each.
- **Wraps:** `tests/js/audiobooks.test.js` (*budgets*). It also holds `player.js` at 3,000 lines at most (the
  user's decision; the root says 2,000): past them it needs a start-up budget of its own.
- **Start-up** of `audiobooks.js`: run this live with DogEar alone whenever it changes, and with `--together` in the
  final check before a release: `node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js
  --budget 100,20 --android`.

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
