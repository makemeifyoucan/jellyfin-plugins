# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full; its *Changing a plugin's code* says how every plugin's code is changed
(one kind of change per commit, a fix's steps, proving a reorganization, organization, when to do what). This file adds
DogEar's own parts.

## A test on the old code

The JS tests take `DOGEAR_WEB=<folder>`, a folder with another version's scripts: `git archive <commit>
DogEar/Jellyfin.Plugin.DogEar/Web | tar -x --strip-components=3 -C <folder>`, then
`DOGEAR_WEB=<folder> node DogEar/tests/js/player.test.js` (or `audiobooks.test.js`). For the C#, run the new test in a
worktree at the parent commit, with only the test file brought over.

## Proving a reorganization: the move checker

`DogEar/tools/check-moves.sh <base> [<head>]` (no `<head>`: the working tree) checks every changed file it can:

- Any script (`check-moves.js`), tests included: in every scope (the program, an immediately-called function or arrow
  function, a function's body) the same statements, token for token, in the same order; a renamed script is checked
  against its old name. Function declarations may move within their scope (they hoist); `var` initializers, top-level
  calls, `test(…)` registrations and listener registrations may not. It works on any plugin's scripts.
- DogEar's C# (`check-moves-cs.py`): the same members, each compared whole (attributes, signature, body), so a member
  can move but nothing inside it can; an enum's body and a record's parameters keep their order; each type declared in
  one file keeps its serialized member order (JSON and XML follow it); static initializers keep their order, and none
  names a static field, property or method from another file of a partial type.
- `--dll`, when only usings, comments or layout changed: the DLL built without a PDB must come out byte-identical.
  Moving members changes it. The builds load the CPU, so run it through the lock.

It lists every other changed file in the repository as not checked (CSS, HTML, the project file, the integration
tests, README). A commit goes in `.git-blame-ignore-revs` only when `check-moves.sh <commit>^ <commit>` says OK with
nothing not checked, or its comment there names the files that were read. Then build, run the suites and the live
check alone once, on the finished stack. For a file split off from another, `git blame -C -C` follows the lines.

## DogEar's code

- `player.js` and `audiobooks.js` open with a map of their sections: keep it in step with the headers.
- C#: types stored together as one JSON shape share a file. JSON and XML follow declaration order, so a stored shape
  stays in one file, and the move checker holds each one-file type's serialized order.

## Reviews and agents

- The player (`player.js` and the playback C#) gets a higher review level than the pages.
- Agent lanes split by file: one each for the C#, `player.js` and `audiobooks.js` has worked. Two lanes in one file: no.
