# DogEar: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Sleep timer (M)

- A **+5 min** button on the player while the timer fades out, so a sleepy listener can stretch it without opening the
  menu. On phones, shaking to extend, if the Android app's web view passes device motion through.
- **Remember the last choice** (per user, on the server like speed) and offer it first.
- Optional **bedtime start**: from a set hour, starting a book also starts the last timer choice.
- Today the timer runs on while paused and ends if it runs out meanwhile (0.5.1.0): keep that, or pause it with the
  book; decide once the above is in.

## Listening history and stats (M)

- A small listening log: the plugin already sees every progress report (`PlaybackMonitor`), so time listened per book
  and day can be counted from the gaps between reports of a playing session (ignore jumps from seeks). Its own file
  next to `progress.json`, pruned (say a year of daily totals, not raw reports).
- A stats page per user: time listened this week and month, books finished per year, current book streaks.
- **Times finished** per book (count the moments a book turns finished; `ListeningAgain` marks where a new listen
  begins). Show "Finished twice" on the book page, and a **Listen again** row (finished books, newest first) as a third,
  optional home row.

## New in your series (M)

- When Audible lists a newly released book in a series the user is reading, show it: a **New in your series** home
  row, and a badge on the series page.
- Check from the daily scheduled task, not on page loads, and only series someone has started: the series listing is
  shared by everyone (cached 12 h by `SeriesLookup`), so the Audible traffic stays at one listing per active series a
  day. Remember what was already announced so a book shows as new once.

## Chapter editor for admins (L)

- On the book page: rename, add, move (set the start time from the current position) and delete chapter markers, for
  files with poor or missing chapters.
- Save through `IChapterManager.SaveChapters`, as side-car chapters are, and record the edit (in `scan-state.json` or
  the book's override) so later side-car or Audible reads don't overwrite it; a rename keeps it like other edits.
- Multi-file books whose chapters are the files: only titles can change there (kept as an override, since they come
  from file names).

## Small things

- Metadata lookups don't remember "not found": a book whose ASIN Audnexus doesn't know asks Audnexus again on every
  refresh before falling back to Audible's catalog. Cache the miss for a while (S).
