# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full; its *Changing a plugin's code* says how every plugin's code is changed
(one kind of change per commit, a fix's steps, proving a reorganization, organization, when to do what). This file adds
DogEar's own parts.

## A test on the old code

The JS tests take `DOGEAR_WEB=<folder>`, a folder with another version's scripts: `git archive <commit>
DogEar/Jellyfin.Plugin.DogEar/Web | tar -x --strip-components=3 -C <folder>`, then
`DOGEAR_WEB=<folder> node DogEar/tests/js/player.test.js` (or `audiobooks.test.js`). For the C#, run the new test in a
worktree at the parent commit, with only the test file brought over.

## DogEar's code

- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- C#: types stored together as one JSON shape share a file. JSON and XML follow declaration order, so a stored shape
  stays in one file, and the move checker (`tools/check-moves.sh --plugin DogEar`) holds each one-file type's
  serialized order.

## The budgets

`audiobooks.js` and `player.js` run on every page load of every device (the root `CLAUDE.md`'s *Scripts every device
loads*). `tests/Harness` holds their size as DogEar sends them (`ClientController` compresses them itself, with Brotli
at its smallest; every build prints both); `tests/js/audiobooks.test.js` (*budgets*) holds the shared functions they
wrap, and `player.js` under 2,000 lines (past them it needs a start-up budget of its own); the shared
`tools/live-start.js` holds `audiobooks.js`'s start-up. README *Build from source* gives the budgets. Run the start-up
check live with DogEar alone whenever `audiobooks.js` changes, and with `--together` in the final check before a
release: `node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js --budget 100,20 --android`.
When one fails, make the change cheaper first. Raise a budget, or add a wrap to the list, only on purpose, and say why
in the commit.

## Reviews and agents

- The player (`player.js` and the playback C#) gets a higher review level than the pages.
- Agent lanes split by file: one each for the C#, `player.js` and `audiobooks.js` has worked. Two lanes in one file: no.
