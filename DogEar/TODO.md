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

## Web player: events instead of a 1-second tick (M)

- `audiobooks.js` checks the page once a second (`setInterval`): which element plays what, the position, the sleep timer,
  credits, the end of the book. Most of that has an event to wait on instead: the element's `loadedmetadata`,
  `emptied`, `timeupdate`, `ratechange`, `pause`/`play` and `ended`, Jellyfin's `playbackstart`/`playbackstop` on the
  playback manager, and one `setTimeout` for the next moment that matters (the sleep timer's end, the start of credits).
- What it fixes: the timing windows that stand in for events today (5 s before a missing source counts as a stop,
  20 s for a file switch to land, the timer's 1 s granularity), and the work done each second on a phone or TV that
  is only playing.
- Keep one slow check (say every 10 s) as a safety net for elements that are swapped without events.
- With it, two things that need a device to check: count Jellyfin's own Stop (`playbackManager.stop`) as a stop, once
  it is sure Jellyfin doesn't call it between two files; and set only `playbackRate` for a book's speed, re-applied on
  each file's `loadedmetadata`, not `defaultPlaybackRate`, which carries into whatever plays next on the element (today
  `resetElement` puts it back).
- Script size isn't a reason: Jellyfin already serves the plugin's scripts Brotli-compressed (measured on 12.4:
  `audiobooks.js` is 193 KB, 59 KB on the wire).

## Small things

- **The web client's `index.html` goes out uncompressed, and never as a 304.** To edit it, `Web/WebClientInjection.cs`
  removes the request's `Accept-Encoding`, `If-None-Match` and `If-Modified-Since`, so Jellyfin sends the plain page and
  every load downloads it in full: about 6 KB where stock Jellyfin sends about 1.4 KB Brotli, or a 304 on a reload. Web
  Client Fixes has the change to copy (`Web/FixesInjection.cs`; on `main` with its next release), about 15 lines: in
  `Configure`, `app.UseWhen(IsIndex, b => b.UseResponseCompression())` ahead of the injection (only if
  `IResponseCompressionProvider` is registered), so Jellyfin's own compression wraps it; keep the request's
  `Accept-Encoding` and `If-None-Match` before removing them, and put `Accept-Encoding` back once the rest of the
  pipeline has run, before writing the edited page; set a strong ETag from a hash of the final bytes (with the plugin's
  own prefix) and answer a matching `If-None-Match` with 304 (`EntityTagHeaderValue.TryParseStrictList`). The plugins'
  middlewares wrap one another and only the outermost sees the device's headers: an inner one sees none and hands the
  page on plain, so nothing has to be shared between them. With all three installed DogEar is the outermost (Jellyfin
  loads plugins alphabetically), so its change is the one that counts there. `config.json`, which it edits too, could
  get the same (S).
- Metadata lookups don't remember "not found": a book whose ASIN Audnexus doesn't know asks Audnexus again on every
  refresh before falling back to Audible's catalog. Cache the miss for a while (S).
