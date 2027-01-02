# Reviews

How to review a batch, a whole plugin or a document. When each is due: `CLAUDE.md` *When to do what*.

## A batch's review, by rounds

For code, tests, tools and docs alike:
1. **Round 1:** `/code-review xhigh` on the whole batch. `high` instead when every job in the batch is an S, as built
   and by its item's `effort`, that can't affect playback, saved places, media or stored files, edits, settings, or
   whether Jellyfin opens; when in doubt, `xhigh`. A release's review and a whole plugin's always start at `xhigh`.
2. **Fix** what the round found (*Findings*). The fix of an error or a gap starts with a test that fails on the reviewed
   code, or the probe that showed the finding, or, for a statement in a document, its source read again. A missing test
   is itself the fix; a nit's fix needs none.
3. **Fix round:** `/code-review high <commit>..HEAD`, `<commit>` the head the last round reviewed (or, when step 5
   replaced an area in that round, the last replacement), so that it sees that round's fixes alone, where most new
   errors are. Repeat steps 2 and 3 until a fix round finds only nits or none, at most three before the final round,
   which reads the third one's fixes.
4. **Final round:** `/code-review high` on the whole batch. When it finds more than nits, fix it (step 2), then run
   an extra round: a fix round on those fixes. When that finds more than nits, fix it and run a second extra round, the
   last. Run both without asking whether to.
5. **The same area twice:** when two rounds' errors or gaps land in the same area (a function, a section, a sentence),
   fix the second round's ones there as step 2 says, then replace the area with something simpler (not with
   `/simplify`) instead of patching it again: for code, a *Simplify* commit (`CLAUDE.md`) with its pinning test first,
   and a probe where reading doesn't settle it (named in the message); for a document, a plainer statement. When the
   errors hang on the order of presses, requests or events, a script that runs every order of them against the tests'
   fakes comes before the next round: keep it with the tests when it is quick. Code can also be replaced by the first
   two choices of `CLAUDE.md` *Which kind of fix*, in a fix with a failing test where the behaviour changes. Commit
   every area's fix and replacement, then that round's other fixes and those of what the script finds. Before the final
   round, the next fix round starts after the replacement. The final round, or after it the extra round, sees them with
   the rest. A redesign is not this: it becomes an item, or a question for the user (for a limit, always the question).

- **The end:** round 1, a final round or an extra round that finds only nits or none ends the review. Its nits are still
  fixed. The second extra round, or a later one the user asked for, also ends it when what it finds isn't serious: fix
  that, test it, and go on.
- **The stop:** when the second extra round, or one the user asked for, finds something serious, such as a lost place
  or lost edits, ask the user. A release stops here too. When rounds kept finding errors in one part, and it can go
  back to its old form (`main`'s, or in a release the last release's), fix only what the round found outside that part
  before asking, and offer, in this order:
  1. Ship the rest without it. The part goes back as it was in a commit of its own, not simplified, and its live checks
     run again. A fix round from the head the last round reviewed then ends or stops the review as a second extra round
     does. Its work goes in an item with every rule that was tried and why each failed. Recommend this, unless the old
     form does more harm.
  2. Keep it: fix it, then one more round on those fixes.
  3. Keep it: fix it, and go on without a round.

  Otherwise fix all it found as after any round, and ask only between one more round on those fixes and none. Ask the
  same again after each round the user asked for that finds something serious.
- **The live check:** the batch's live checks (`CLAUDE.md` *When to do what*) run before the final round, or, when
  round 1 ends the review, before the question at the end. What they find is fixed as a round's findings are, and read
  by the next round; when none is left, by a fix round, which ends or stops the review as a second extra round does.
  Run again after the last round only what later fixes changed.
- **`/simplify` between rounds:** when a round's fixes change 50 lines or more (added plus removed), run it on those
  fixes alone before the next round, whose diff then includes what it changed. After the end, what it changes gets a fix
  round, then a final round; once an extra round has run, only the second extra round. After that one, what it changes
  gets no round unless the user asks for one: tell the user what it changed, and any bug it fixed. What `/simplify`
  finds is not a finding, but a bug it finds is still a fix.
- **Added work:** work added during the review starts it again from round 1; work added after it ended gets a review of
  its own. The review's fixes and their `/simplify` are not added work, the fix of a limit included
  (*Findings*); any other new behaviour the review leads to is.
- **Levels:** give the command its level each round: with none, it reuses the last one typed. `max` only when the user
  asks. A plugin's file sets no level.
- **Flags:** `--include-pre-existing --include-nits` in every round. Without them the command leaves out bugs and limits
  older than the batch, and nits.
- **A batch of documents alone** may take one fresh reviewer each round instead of `/code-review`, with the round's
  range, and the round's level as its effort.

## A release's security review

Once per release, when its range (below) has C#: `/security-review`, before round 1 (and after
`/simplify`, when the release brings a batch of its own), so that every round and the live checks see its fixes, and
none comes after the final build.
- The command shows what the branch has and `origin/HEAD` doesn't, and most of what a release ships is on `main`
  already. So its sub-task reads this diff in place of the one shown, made in the repository's root and saved to a file:
  `git diff <from> HEAD -- ':(glob)<Folder>/Jellyfin.Plugin.<Folder>/**/*.cs'`. An empty one means no security review,
  once `git ls-files` with the same path lists the plugin's C#. One over 200 KB goes to several sub-tasks, a few files
  each, every file to one of them. (The command stops when `origin/HEAD` isn't set: `git remote set-head origin main`.)
- `<from>` is the commit the last release's security review read, so that what that release's rounds changed after it is
  read now: `git log -1 --format=%B --grep='^Security-Reviewed: <Folder> '` names it. Before a plugin's first security
  review, the last release's tag; before its first release, the empty tree (`git hash-object -t tree /dev/null`). In a
  clone cut short (`git rev-parse --is-shallow-repository`), `git fetch --unshallow` first.
- This release's goes in the manifest commit's message: `Security-Reviewed: <Folder> <the HEAD it read>`. Until then,
  write it in the release's own item (`<prefix>-task-release-<version>`, made when missing) as soon as the review has
  run.
- The command starts agents of its own, which is fine here. Class, confirm and fix its findings as a round's. It isn't
  run again on the fixes: round 1 reads them.
- It reads the server's C# only: the scripts and pages are the rounds' to check. It leaves out what it isn't sure of, a
  server made to hang, and faults older than the range: a clean report says no more than that.

## The question at the end

When a batch's or a whole plugin's review has ended (or the user said to go on after the stop) and the build passes, one
question for all its work: "Push and merge?". Never one each for the push and the merge.
- It says what the rounds found, which changes no round has read (or that there are none), whether an area was replaced
  with something simpler (step 5), and each limit the review found that stays, with why.
- A yes covers the push, the pull request and the merge of that work. Without a yes, push nothing.
- After a yes, ask again only when merging `main` in then needs more than a plain merge, or a new serious error turns
  up.
- For what a release will ship, the changes no round has read also go in the `release` item: the release's review still
  reads everything.
- A release, a first one included, keeps its own steps (`CLAUDE.md` *Releasing*), without this question: the message
  with the zip says what the question would.

## The whole plugin's review

`/code-review <level> <Folder>/`, in rounds of its own, by the same rules. In round 1 and the final round, each lane
over 2,000 lines gets its own run, and the round is every lane's run; a fix round is one run on the fixes.

## Findings

- Class each: an error (a bug, a limit, or a statement that is wrong), a gap (something the change should say, decide or
  test and doesn't) or a nit (neither). Name the classes in the round's commit message, or, with no commit, in the item
  or the report to the user.
- Confirm each error and gap as step 2 of a batch's review says, and fix it yourself, nits included. Name any that
  proved wrong.
- A limit is a case that the reviewed code should handle and doesn't, or handles badly. It counts as a bug, never as a
  nit for being rare, also when it is older than the batch or already written down (a comment, an item, a `rejected`
  ledger entry). Fix it in the same batch: never end a review by recording it instead. When its fix is a redesign or a
  feature of its own (a new setting, button or page), ask the user, and don't just file it.
- A limit stays only for one of these reasons, checked as a claim is (`CLAUDE.md` *Check claims*): nothing tells the
  cases apart; it lies in Jellyfin or the device where the plugin can't reach (needing a device to test it is no
  reason); a fix that was tried did more harm; or the user chose to keep it. Write the reason in its `known` item in
  Plugin TODOs. It then counts as a nit, and later rounds don't file or count it again while that item is open. An older
  item or ledger entry that gives none of these reasons doesn't excuse its limit: fix it.
- A finding, a limit included, that isn't yours to fix (`CLAUDE.md` *One plugin per conversation*) goes in an item in
  Plugin TODOs. It then counts as a nit, and while that item is open, later rounds don't file or count it again.
- A finding that needs the user's decision is put to the user, and the next round waits for the answer. The change made
  on the answer is one of the review's fixes; when the review has ended, it gets a review of its own.

## A document's review

For a plan, or another document outside a batch, only when the user asks:
- A fresh reviewer each round, always on the whole document, with the round's level as its effort: round 1 `xhigh`,
  later rounds `high`. Three rounds at most, no fix rounds, no `/simplify`, and none of a batch's steps 3 to 5.
- Class, confirm and fix the findings as above, except that a limit the document itself states is no error: it goes to
  the user with the document. A round that finds only nits or none passes the document.
- An error in the third round fails the document. With no error, fix what it found: the document has passed.
- A plan that failed isn't read again: test its doubtful rules in a throwaway build, in a worktree of its own whose
  commits are never merged or pushed. Then correct the plan by what the round and the build showed, and bring it to the
  user with both, saying which corrections no round has read.
- Any other document that failed: report the round to the user in full, with nothing it found fixed. A fix or a rewrite,
  and the review from round 1 that follows it, wait for the user's word.
