# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full. This file adds DogEar's own parts, and names where it differs
(`player.js`'s line budget; three timers on a hidden page, *DogEar's code*; two lanes in `audiobooks.js`, *Agents*).

## A test on the old code

The JS tests take `DOGEAR_WEB=<folder>`, a folder with another version's scripts: `git archive <commit>
DogEar/Jellyfin.Plugin.DogEar/Web | tar -x --strip-components=3 -C <folder>`, then
`DOGEAR_WEB=<folder> node DogEar/tests/js/player.test.js` (or `audiobooks.test.js`). For the C#, run the new test in a
worktree at the parent commit, with only the test file brought over.

## Tests on a virtual clock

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

- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- `player.js` never acts on Jellyfin's players (the root's *One plugin per conversation*). How it behaves around them,
  with Jellyfin's lines, the reasons and the known limits, is in its comments, at the names below. Read them before
  changing it, and keep them in step with the code.
  - **Jellyfin's audio player left behind** (`leftBehind`, `letGoOther`): after a song, `htmlaudioplayer` (the desktop
    app's `mpvaudioplayer`), never the video player or a reader, can stay current with nothing loaded as a book starts.
    When the book's start never comes, DogEar has playbackManager drop it: at the Stop that ends the start (while its
    move is under way: `moveUnderWay`), when the book's late `play()` isn't played (`unanswered`), or when
    `audiobooks.js` takes its start as lost (`startTimedOut`, `hub.letGo`), the last two unless a change of item is
    past its stop.
    Limits: dogear-limit-stop-while-loading, wcf-bug-reader-fail-left-player.
  - **Commands while the book's file is on its way** (*a pause as a file comes*, `watchSeeks`, `watchStop`) are passed
    on naming DogEar's player: a Stop, a Pause or a Play from the moment the start asks DogEar's player for its profile
    until the file plays, however long that takes (`filesAsked`; before it, 15 s at most, and not for the page's first
    start); a skip or a seek once the file's `play()` has come. A speed isn't (a limit).
  - ***a stop between two items***: a Stop ends every file on its way (`filesAsked`), not only the latest: its `play()`
    isn't played, and is left unanswered.
  - ***a start elsewhere as a file loads***: a book started with no player current gives way to an item another local
    player plays, whichever was picked first, and to another item's start in DogEar's player (`replaced`).
  - ***a pause between two files***: what `paused()` answers while the player holds nothing. `audiobooks.js`
    (`startMove`, `watchPauseBetween`) relies on it, and on the `unpause` a Play fires there.
- Three timers run on a hidden page too, exceptions to the root's rule: `player.js`'s `watchSleep` (Android's sleeping
  sound path on a locked phone: don't change it without a device), the settings' retry (`settingsFailed`: a page that
  never got them follows no book) and the one wait of a book's end at its skipped end credits (`queueBackOrStop`, 20 s
  at most).
- C#: types stored together as one JSON shape share a file. JSON and XML follow declaration order, so a stored shape
  stays in one file, and the move checker (`tools/check-moves.sh --plugin DogEar`) holds each one-file type's
  serialized order.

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
