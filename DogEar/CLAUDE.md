# DogEar: notes for Claude sessions

The repository's `CLAUDE.md` applies in full; this file adds how DogEar's conversation changes DogEar's code.

## One kind of change per commit

- **Reorganize:** where code sits, comments, unused usings, layout. Nothing else, and proven (below) rather than read.
- **Simplify:** the same behaviour from different code. A test covers the path first; if none does, add it in the same
  commit. Never inside a reorganize commit: a diff of moved code hides a rewrite.
- **Fix:** look the bug up in the WCF Bug Ledger, write a test that fails, fix it in DogEar's own player and pages
  only, add a `release` item to Plugin TODOs, and hand Web Client Fixes a copy when the bug also hits Jellyfin's own
  players (the repository's `CLAUDE.md`).
- **Feature:** a plan first, then as a fix.

## Proving a reorganization

`DogEar/tools/check-moves.sh <base> [<head>]` (no `<head>`: the working tree) checks every changed file it can:

- `Web/*.js` (`check-moves.js`): in every scope the same statements, token for token, in the same order. Function
  declarations may move within their scope (they hoist); `var` initializers, top-level calls and listener
  registrations may not.
- The C# (`check-moves-cs.py`): the same code lines apart from comments, usings and partial-class headers; each type
  declared in one file keeps its serialized member order (JSON and XML follow it), so a stored shape stays in one file;
  static initializers keep their order, and none reads a static from another file of a partial type.
- `--dll`, when only usings, comments or layout changed: the DLL built without a PDB must come out byte-identical.
  Moving members changes it. The builds load the CPU, so run it through the lock.

It lists the changed files it can't check (CSS, HTML, the project file): read those. Then build, run the suites and
the live check alone once, on the finished stack. Put each pure reorganize commit's full hash in the root
`.git-blame-ignore-revs`, with a comment naming it, so `git blame` and GitHub skip it (for a file split off from
another, `git blame -C -C` follows the lines).

## Organization and readability

- One concern per file or section, and its summary or header says what it holds. `player.js` and `audiobooks.js` open
  with a map of their sections: keep it in step with the headers.
- Helpers used across a file sit in its utilities near the top; code one section uses sits in that section.
- C#: a type per file, except types stored together as one JSON shape, and small types only one other type uses.
- Comments say why (often a Jellyfin bug, with its issue in a code span); names say what.
- The build stays at 0 warnings. Unused usings are warnings (IDE0005): removing some can make others unneeded, so
  build again until none is left.
- After a rename or a move, search the open Plugin TODOs items and the WCF Bug Ledger for the old names, and update
  them.

## When to do what

- **Every change:** `./build.sh --plugin DogEar`; the live check alone when a page or a device script changed.
- **Every batch of fixes:** `/simplify`, then `/code-review`, on the batch's diff. Simplify first, so the review sees
  the final code; a higher review level for the player than for the pages.
- **After a large rewrite:** reorganize, simplify and review the whole plugin, while no other lane is open: a
  reorganization conflicts with every parallel edit to the same file.

## Agents

- Lanes only where the files don't overlap (one per file has worked: the C#, `player.js`, `audiobooks.js`). Two lanes
  in one file, steps that depend on each other, or a check a few commands can do: no agent.
- Each writing agent in its own worktree (`isolation: worktree`; it needs `ln -s <main checkout>/node_modules
  node_modules` for the JS tests). It commits and doesn't push; the conversation stacks the commits with cherry-pick.
- Review angles run in parallel, read only, without building.
- The brief: the goal, the diff saved to a file, what is ruled out, whether it may write, and what to return (file,
  line, cost, whether behaviour stays exactly the same). For an independent read, leave your own conclusion out.
- An agent's build and suites go through the lock (the repository's `CLAUDE.md`). Its "all pass" isn't the check: the
  conversation builds, tests and runs the live check on the stacked result itself, and runs the move checks above.
- Three or four agents at a time; under ten.
- Once their commits are in (`git cherry HEAD <branch>` shows each as `-`), remove the worktrees and their branches.
