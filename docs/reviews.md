# Reviews

How to review a batch, a whole plugin or a document. When each is due: `CLAUDE.md` *When to do what*.

## A batch's review, by rounds

For code, tests, tools and docs alike:
1. **Round 1:** `/code-review xhigh` on the whole batch.
2. **Fix** what the round found (*Findings*). The fix of an error or a gap starts with a test that fails on the reviewed
   code, or the probe that showed the finding, or, for a statement in a document, its source read again. A missing test
   is itself the fix; a nit's fix needs none.
3. **Fix round:** `/code-review high <commit>..HEAD`, `<commit>` the head the last round reviewed (or step 5's last
   commit), so that it sees that round's fixes alone, where most new errors are. Repeat steps 2 and 3 until a fix round
   finds only nits or none.
4. **Final round:** `/code-review high` on the whole batch. When it finds more than nits, go back to step 2.
5. **The same area twice:** when two rounds' errors or gaps land in the same area (a function, a section, a sentence),
   fix the second round's ones there as step 2 says, then make the area plainer (not with `/simplify`) instead of
   reviewing it again: for code, a *Simplify* commit (`CLAUDE.md`) with its pinning test first, or a probe that settles
   what reading doesn't (named in the message); for a document, a plainer statement. Commit both before that round's
   other fixes. The next fix round starts after them, and the final round sees them with the rest. A redesign is not
   this: it becomes an item, or a question for the user.

- **The end:** round 1 or a final round that finds only nits or none ends the review. Its nits are still fixed.
- **The stop:** when a fourth or later round finds more than nits, fix it (with `/simplify`, as below), run no further
  round, and the user decides what follows.
- **`/simplify` between rounds:** when a round's fixes change 50 lines or more (added plus removed), run it on those
  fixes alone before the next round, whose diff then includes what it changed. After the end, what it changes gets a fix
  round, then a final round. After the stop, what it changes gets no round: tell the user what it changed, and any bug
  it fixed. What `/simplify` finds is not a finding, but a bug it finds is still a fix.
- **Added work:** work added during the review starts it again from round 1; work added after it ended gets a review of
  its own. The review's fixes and their `/simplify` are not added work; a new behaviour the review leads to is.
- **Levels:** give the command its level each round: with none, it reuses the last one typed. `max` only when the user
  asks. A plugin's file sets no level.
- **A batch of documents alone** may take one fresh reviewer each round instead of `/code-review`, with the round's
  range, and the round's level as its effort.

## The whole plugin's review

`/code-review <level> <Folder>/`, in rounds of its own, by the same rules. In round 1 and the final round, each lane
over 2,000 lines gets its own run, and the round is every lane's run; a fix round is one run on the fixes.

## Findings

- Class each: an error (a bug, or a statement that is wrong), a gap (something the change should say, decide or test and
  doesn't) or a nit (neither). Name the classes in the round's commit message, or, with no commit, in the item or the
  report to the user.
- Confirm each error and gap as step 2 of a batch's review says, and fix it yourself, nits included. Name any that
  proved wrong.
- One that isn't yours to fix (`CLAUDE.md` *One plugin per conversation*) goes in an item in Plugin TODOs. It then
  counts as a nit, and while that item is open, later rounds don't file or count it again.
- One that needs the user's decision is put to the user, and the next round waits for the answer. The change made on the
  answer is one of the review's fixes; when the review has ended, it gets a review of its own.

## A document's review

For a plan, or another document outside a batch, only when the user asks:
- A fresh reviewer each round, always on the whole document, with the round's level as its effort: round 1 `xhigh`,
  later rounds `high`. Three rounds at most, no fix rounds, no `/simplify`, and none of a batch's steps 3 to 5.
- Class, confirm and fix the findings as above. A round that finds only nits or none passes the document.
- An error in the third round fails the document: report the round to the user in full, with nothing it found fixed. A
  fix or a rewrite, and the review from round 1 that follows it, wait for the user's word. With no error, fix what it
  found: the document has passed.
