# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full; its *Changing a plugin's code* says how every plugin's code is changed
(one kind of change per commit, a fix's steps, proving a reorganization, organization, when to do what). This file adds
DogEar's own parts, and names where it differs (`player.js`'s line budget; two lanes in `audiobooks.js`, *Agents*).

## A test on the old code

The JS tests take `DOGEAR_WEB=<folder>`, a folder with another version's scripts: `git archive <commit>
DogEar/Jellyfin.Plugin.DogEar/Web | tar -x --strip-components=3 -C <folder>`, then
`DOGEAR_WEB=<folder> node DogEar/tests/js/player.test.js` (or `audiobooks.test.js`). For the C#, run the new test in a
worktree at the parent commit, with only the test file brought over.

## Tests on a virtual clock

`tests/js/audiobooks.test.js` and `player.test.js` require the virtual clock before jsdom: the repository's
`tools/virtual-clock.js`, shared by every plugin's suites. Every timer of the run (the scripts', the fakes', jsdom's and
the tests' own), `Date.now` and `performance.now`, in every window (an iframe's keeps a real `Date.now`), then run on a
clock that moves to the next timer whenever the process is idle: minutes of page time take seconds, the same way each
time. Its header says how; `tools/tests/virtual-clock.test.js` tests it, in every build that runs the tests.
`player.test.js`'s `setup()` keeps its own clock (`t.clock`) for its window's `Date.now` and the timers of a second or
more.
- Wait as before, with `wait(ms)`, `turns()` and `waitFor(cond, ms)`. Give a wait the page time the code needs: a margin
  for a busy machine no longer buys anything. A check that something did *not* happen still waits past the timer that
  would do it.
- `new Date()`, `setImmediate`, `queueMicrotask`, `process.nextTick` and `timers/promises` stay real. Real work (a
  socket, a file read, a real timer) while a clock timer is set stops the run with "real work pending": fake it. Each
  suite's `check()` calls the clock's `progress()` when it passes: a test that waits for something that never comes
  stops the run after 60 minutes of page time with no passing check, naming the timers still set and where each was
  set.
- Run a new timing test under the switches too: `VCLOCK_FLIP=1`, `VCLOCK_LATE=1` and `5`, `VCLOCK_JITTER=3` and
  `VCLOCK_CPU=2` with `VCLOCK_SEED=1` to `3`. One that passes only at the clock's exact times fails under one of them:
  give it a margin.
- `VCLOCK_OFF=1` runs a suite on real time (minutes), to compare.

## DogEar's code

- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- `player.js` never acts on Jellyfin's players. Jellyfin's own audio player can be left current with nothing loaded
  after a song as a book starts in DogEar's player (`leftBehind`). While the book's file is on its way, what is meant
  for the book is passed on naming DogEar's player (`pauseIsMine`): a Pause or a Play (`pause`, `unpause`,
  `playPause`) at once; a skip or a seek (`fastForward`, `rewind`, `seek`: one naming the left-behind player only
  past 0, as `seekPercent` works its place out from that empty player) and a Stop (`stop`, `watchStop`) once the
  file's `play()` has come (a Stop before then is passed on as it came). A speed isn't: `audiobooks.js` would put the
  book's saved one back (a limit). The Stop, and a Pause or a Play before the file's `play()` has come, go there only
  while the move is under 15 s old (`PLAY_SETTLES`; past that, a limit: dogear-stop-while-loading-limits). A Stop naming DogEar's player while no player
  is current and its file is on its way, within those 15 s, is taken as the Stop naming none (`watchStop`: the
  now-playing bar and the media session still name it after it was let go as a leftover). When the book's start never
  comes, within those 15 s, DogEar gets that player out of the way, which isn't acting on it (the root's *One plugin per
  conversation*): it makes playbackManager drop it as its current one, as jellyfin-web's `removeCurrentPlayer` would
  (`letGoOther`; *Jellyfin's bugs* in `player.js`). That is at the Stop that ends the book's start (before or after its
  `play()` has come), or when its `play()`, coming after that Stop, isn't played (`unanswered`); past 15 s nothing drops
  it. When the `play()` isn't played while a newer change of item is past its stop (`changeAt`: its `onPlaybackChanging`
  has emptied that player and named another item), DogEar leaves the player alone, as the root rule says: for a server
  item, that change's start replaces it (a start is reported even for a failed `play()`), or `cancelPlayback` removes
  it. A newer play not yet at its `onPlaybackChanging` doesn't hold the drop back, at a Stop or there: it would throw on
  the empty player (`playbackmanager.js` 12.4 line 3617), losing that play and every later one
  (dogear-letgo-during-newer-move). The change that named the refused book is told by the book's Id, as `play()` may
  get a copy of it. So is the item a Stop's ended change named, kept for 15 s for each such Stop (`stopEnded`,
  `endedFor`): its play isn't played, the item itself or, until a play is asked of playbackManager after that Stop,
  one with its Id (the book picked again comes fetched anew, by a play, and plays, as do that play's next files); a
  change of the stream playing is never such a play. Limits: a newer change to the same book
  isn't told apart from it; a Stop forgets a change past its
  stop that goes on all the same (the player is dropped, then made current again by its start); and a newer change to
  a reader's item or a URL that fails reports neither a start nor a cancel (lines 2659-2672), so Jellyfin's player
  stays current with nothing loaded, as it does with no plugin installed (Jellyfin's bug, wcf-reader-fail-left-player).
  `leftBehind` names only Jellyfin's audio player (jellyfin-web's `htmlaudioplayer`, the desktop app's
  `mpvaudioplayer`), not its video player or readers.
- A book started in `player.js` with no player current (from idle: a player becomes current only as its start is
  reported, `playbackmanager.js` 12.4 line 3366) gives way to an item another local player plays, whichever was picked
  first (*a start elsewhere as a file loads*): its file still loading ends its load when that player's start is reported
  (`giveWay`), and its `play()` arriving while that player is current, holds an item and plays it isn't played
  (`yields`). A player holding an item with nothing loaded doesn't play (jellyfin-web's `isPlaying`: a song stopped as
  it loaded, whose aborted `play()` still counts as started), and the book plays. The `play()` is left unanswered and
  nothing is fired, so the two don't play together. It doesn't act on that player. Limits: a theme song that starts
  there counts as any other item, and jellyfin-web reports a start for a play that failed too (lines 2775-2778), so a
  book may give way to an item that then fails, and nothing plays. Its file still loading also gives way to the play()
  of another item's start here (`replaced`: a second book picked as the first one's file loads; not another start of
  the same item, a double tap), left unanswered so jellyfin-web reports no start for it at the second book's place
  (dogear-second-start-reports-first). The play taken to be over is the newest of the item asked before that file's
  `play()` came (`gaveWayFor`): nothing jellyfin-web passes along names it.
- Between two files `player.js` holds nothing and still answers `paused()`, which Jellyfin's bar, lock screen and
  headset controls go by: true for a Pause kept for the file that comes (`pauseNext`: that file starts paused), and for
  a file that was paused when a move stopped it, while a move is under way with no Stop (`heldOver`: no file starts
  paused for it). A Play there takes either back and fires the player's `unpause`. DogEar keeps the Pause of its own
  start in another file of the book itself (`audiobooks.js` `startMove`) and hears that Play through that event
  (`watchPauseBetween`), so the player is never told of that Pause (dogear-play-between-files-after-paused-move).
- C#: types stored together as one JSON shape share a file. JSON and XML follow declaration order, so a stored shape
  stays in one file, and the move checker (`tools/check-moves.sh --plugin DogEar`) holds each one-file type's
  serialized order.

## The budgets

`audiobooks.js` and `player.js` run on every page load of every device (the root `CLAUDE.md`'s *Scripts every device
loads*). `tests/Harness` holds their size as DogEar sends them (the build strips their comments, `Strip="true"` in the
project and `tools/strip.js`, and `ClientController` compresses them itself, with Brotli at its smallest; every build
prints both); `tests/js/audiobooks.test.js` (*budgets*) holds the shared functions they wrap, and `player.js` under
2,500 lines (past them it needs a start-up budget of its own; the root `CLAUDE.md` says 2,000, and DogEar's owner moved
it to 2,500 for `player.js`); the shared `tools/live-start.js` holds `audiobooks.js`'s start-up. README *Build from
source* gives the budgets. Run the start-up check live with DogEar alone whenever `audiobooks.js` changes, and with
`--together` in the final check before a release:
`node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js --budget 100,20 --android`.
When one fails, make the change cheaper first. Raise a budget, or add a wrap to the list, only on purpose, and say why
in the commit.

## Agents

- Agent lanes split by file: one each for the C#, `player.js` and `audiobooks.js` has worked. Two lanes in one file: no,
  except `audiobooks.js`, split by part (the owner's decision, 2026-12-12, an exception to the root's "lanes only where
  files don't overlap"): one lane in its playback part and one in its UI part may run at once (the two share little, and
  a rewrite of one, like the start object, would otherwise hold up the other for weeks). Each lane changes only its own
  part: its sections, its lines of the file's map (each part has its own), its entries in `tests/organization.json`, its
  tests in its own section of `audiobooks.test.js`, and the fields of the shared `state` only its part uses (the start
  record `planned`, its kept Pause and watch included, is the playback lane's). Neither changes a field both parts use,
  the start-up part, or a budget. The conversation cherry-picks both, then runs the whole suite, the size budgets and
  the start-up check on the result: two lanes can each fit a budget and miss it together. `player.js` and each C# file
  stay one lane.
