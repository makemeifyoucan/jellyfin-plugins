# DogEar: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Bugs found in a code review (2026-12-03)

Found by the Web Client Fixes conversation's full review, then checked by a second agent told to refute each one:
*confirmed* means traced or reproduced, *plausible* means the code path is real but the failing case wasn't shown to
happen. Fix these before new features, most severe first; remove an item once its fix ships. The full write-up, with
each verifier's reasoning, is in the review report the user has.

- **High: A "Series - Title" book name auto-matches book 1 of the series (named after the series) instead of the book itself** (`Metadata/TextMatch.cs:120`)
  A folder 'Pierce Brown/Red Rising - Golden Son/' or a loose file 'Pierce Brown/Red Rising - Golden Son.m4b' (the same happens in the Author/Series/Book layout, because ParseTitle strips the series prefix only when a number or 'Book' follows it). The search returns 'Red Rising' (book 1) and 'Golden Son'.
  *Fix:* Don't give the 0.92 subtitle score when the shorter side is the text before the separator in the wanted (folder) title: the separator rule should apply only when the longer string is the candidate's. Alternatively, also score the folder title with its pre-dash part removed (the 'Series - Title' reading) and keep the better of the two.
- **High: A stop in the last 5 minutes of any audiobook file counts as finished, so the rest of the chapter is skipped and a single-file book starts over** (`Playback/PlaybackMonitor.cs:99`)
  Jellyfin defaults (MinAudiobookResume = MaxAudiobookResume = 5). Case 1: a 30-minute chapter file is stopped at 27:00.
  *Fix:* Don't trust PlayedToCompletion on its own. Count it as finished only when the reported position is missing or within a small tolerance of the end (say 30 s, enough for VBR duration drift). Otherwise store `pos` with F=false.
- **High: Sleep timer is silently cancelled at file boundaries in multi-file books (src-reset gap is treated as Stop)** (`Web/audiobooks.js:629`)
  A book in chapter files (01 Prologue.mp3, 02 Chapter One.mp3, ...). The listener sets the sleep timer to 30 minutes (or 'End of chapter') and the screen goes off.
  *Fix:* Treat a missing src as a stop only after it stays missing for 2-3 ticks (or a few seconds), or only when jellyfin-web's playbackstop event has no nextItem. Never clear the sleep timer when the next file of the same book takes over.
- **High: Book speed and voice boost carry over to music and any other audio on Jellyfin's shared audio element** (`Web/audiobooks.js:1171`)
  The listener plays an audiobook at 2x with voice boost on, then plays a music album in the same session (browser tab or Android app). htmlAudioPlayer reuses the one audio.mediaPlayerAudio element.
  *Fix:* When the item that starts is not a book (resolveItem returns false), and on stop, set a.defaultPlaybackRate = a.playbackRate = 1 and call setBoost(false). Or don't set defaultPlaybackRate at all and rely on the per-file applySavedRate.
- **Medium: Fix match (Identify) puts the old ASIN back whenever the title is locked, which happens after any edit** (`Metadata/BookMetadataService.cs:236`)
  A book is auto-matched to the wrong Audible title B0WRONG. An admin opens Edit metadata and fixes anything.
  *Fix:* Restore keepAsin only when `!explicitMatch` (and ideally only when the override actually holds an edited ASIN), so the match chosen by the admin sets the ASIN.
- **Medium: Fix match keeps the previous (wrong) match's year, and an Open Library pick keeps its people, publisher, ISBN and overview** (`Metadata/BookMetadataService.cs:223`)
  (1) A book was auto-matched to the wrong book, so ProductionYear became 1990. An admin uses Identify to pick the right 2015 book.
  *Fix:* With overwrite/explicitMatch set ProductionYear = c.Year ?? item.ProductionYear. For an explicit match, clear the previous match's people, studios and overview rather than keep them, or have the client send the chosen search result's fields (or re-run the search) and merge them with GetDetailAsync-style fallbacks.
- **Medium: Titles that differ only in their volume number, or near-titles by the same author, pass the 0.72 auto-match threshold** (`Metadata/TextMatch.cs:101`)
  A book whose exact volume isn't among any source's results (not in the configured Audible region, or the 10-result Audible search misses it for a long series, and Open Library and Google Books lack a self-published title). A sibling volume or a same-author near-title is then applied automatically and stored as the match.
  *Fix:* Penalise or reject candidates whose numbers (digits or number words) differ from the wanted title's, and base the edit-distance part on token differences rather than characters for long shared prefixes, or require a higher title-only score for automatic matches.
- **Medium: While a player sits paused past minute 5 of a file Jellyfin marks played, the book reads as finished there; resuming on another device skips ahead or starts the book over** (`Playback/ResumeCalculator.cs:166`)
  First listen: the user pauses at 27:00 of a 30-minute chapter file, then 40 s later presses Resume in DogEar on the TV. GetResume says file 3 at 0:00, so the rest of chapter 2 is skipped (reproduced: EXP3 gave plan=2@00:00:00).
  *Fix:* Treat Jellyfin's played flag as an explicit mark only when it came from a TogglePlayed save: record `e.SaveReason` in WatchState.OnSaved and check it in Effective(). Alternatively, refresh the in-memory tracked T on every non-automated report even when the position is unchanged, without marking the store dirty.
- **Medium: HLS-transcoded books (hls.js MediaSource blob src) are not recognised: playback is restarted after 8 s, an error toast shows, and the plugin player never appears** (`Web/audiobooks.js:325`)
  A book the server has to transcode (unsupported codec, or a bitrate limit) in Chrome, Firefox or the Android app. jellyfin-web's first audio transcoding profile is HLS, and in these browsers it plays through hls.js, which sets elem.src to a blob: MediaSource URL.
  *Fix:* Identify the playing item from the bridged playbackManager (pm.currentItem() and pm.currentTime()) when the src is a blob:. Or remember the item id from the play plan, and treat a blob: src as the current item instead of 'nothing playing'.
- **Medium: TV layout: the plugin's book cards have no focusable element, so D-pad users can't open or play books from its rows, library or series pages** (`Web/audiobooks.js:1973`)
  jellyfin-web in TV layout (LG webOS loads the server's page; also the TV layout setting). In TV layout cardHtml draws a <div class="card"> holding a <div> cover and no buttons (no hover menu, no mobile play button).
  *Fix:* In TV layout, draw the card root as a <button type="button" class="card ... itemAction" data-card-act="info"> like cardBuilder does, or add the 'focusable' class and tabindex="0". Make the chapter list rows buttons as well.
- **Low: Client/Config gives every user the ids (and possibly the name) of audiobook libraries they can't access** (`Api/ClientController.cs:72`)
  A non-admin user without access to an audiobook library calls GET /Audiobooks/Client/Config. The reply lists that library's id in LibraryIds, and when it is the only audiobook library, its name in LibraryName.
  *Fix:* Filter `libraries` by Books.GetUserLibraryIds(CurrentUser()) before building the DTO.
- **Low: Leading-number stripping applies outside series folders and wrecks numeric titles: '11.22.63' shows as '63'** (`Library/BookPathParser.cs:157`)
  '/Audiobooks/Stephen King/11.22.63/x.m4b' and the loose file '/Audiobooks/Stephen King/11.22.63.m4b' both get the title '63' (I checked with the real parser). That title is shown everywhere and used for metadata matching.
  *Fix:* Reject a leading-index (or leading-year) match whose rest contains no letter. Outside a series folder, strip a leading index only when it is followed by ' - '.
- **Low: Fix match deletes the kept copy of an uploaded cover even when the chosen match has no cover** (`Library/BookService.Editing.cs:220`)
  An edited book (HasItemEdits) has an uploaded cover. An admin uses Identify and picks a result with no cover (an Open Library work without covers, or a Google Books volume without imageLinks).
  *Fix:* Only drop the cover copy and URL when the applied candidate had a CoverUrl, e.g. pass that into ForgetItemEdits.
- **Low: Turning off the Recently Added setting, or uninstalling, also removes a user's own 'Exclude from latest' choice for the audiobook library** (`Library/LibraryIntegration.cs:119`)
  Alice had already excluded the Audiobooks library from Latest herself. The plugin is installed with HideNativeRecentlyAdded on: her list doesn't change, because the id is already there.
  *Fix:* Record the additions per user: store a user's id under a library only when `excludes.Add(id)` returned true (for example a map of user id to library ids), and remove only those.
- **Low: Bookmarks and speed/boost settings disappear when a book's id changes but its old item still exists (for example, a second file added to a single-file book)** (`Library/RenameTracker.cs:205`)
  'Author/Book/Book.m4b' is resolved by Jellyfin's core as an AudioBook item whose id comes from the file path, and that item is the book (Book.Id = file id). The user adds bookmarks and sets a speed, both stored under that id.
  *Fix:* Also re-key bookmarks and settings when the old book id is now a file of a different current book (`files.ContainsKey(bookId)`, or FindByAnyId(bookId)?.Id != bookId). Keep unmatched bookmarks at their old FileIndex instead of dropping them.
- **Low: The Audible external id is offered on every Folder item (TV series, seasons, albums, collections)** (`Metadata/AudioBookProvider.cs:173`)
  An admin opens Jellyfin's metadata editor for a TV series, season, music album or box set and sees an 'Audible' id field. A value typed there is stored on that item, and AudibleExternalUrlProvider then adds an Audible link to the TV series.
  *Fix:* Limit the field to AudioBook and folders inside the plugin's audiobook libraries (e.g. check BookIndex.IsManagedPath(item.Path)), or to AudioBook only.
- **Low: With 'Overwrite existing ... covers' on, the daily task replaces covers admins uploaded (and re-downloads every cover)** (`Metadata/BookProcessor.cs:90`)
  An admin uploads a custom cover for a multi-file book, and OverwriteExistingMetadata is on. At the next scheduled run, FillMetadataAsync(overwrite: true) gets the stored match and ApplyAsync calls SaveImage(c.CoverUrl), replacing the uploaded cover.
  *Fix:* Skip the cover in ApplyAsync (non-explicit) when the book's override holds CoverFile or CoverUrl, as locked text fields are skipped.
- **Low: The shared response cache never drops expired answers unless it is full, so tens of MB stay in memory after a scan** (`Metadata/Sources/SourceBase.cs:98`)
  A full library scan or the daily task searches hundreds of books and fills the cache to 300 entries. Those strings stay referenced until more answers arrive at capacity, possibly for days, even though TryGet treats them as expired after 30 minutes.
  *Fix:* In TryGet, remove an expired entry when it is found, and sweep expired entries on every Set (or every Nth Set), not only at capacity.
- **Low: 'End of chapter' sleep pauses right away when the listener moves on to a later chapter** (`Web/audiobooks.js:1266`)
  The listener picks Sleep > End of chapter in chapter 3, then presses Next chapter, skips forward past the boundary, or picks chapter 4 from the list. sleep.end is still chapter 3's end, so on the next tick bookPos() >= sleep.end and playback pauses at the first second of chapter 4 with 'Sleep timer: paused'.
  *Fix:* Pause when the current chapter's index moves past sleep.chapter through normal playback. When the listener jumps to another chapter (goChapter or seekBook), re-target sleep.end to the new current chapter.
- **Low: The book page of the playing book loses its 'Chapters' heading and list container: markNowPlaying overwrites the whole section** (`Web/audiobooks.js:3278`)
  While a book plays, the listener opens that book's page. On the next 1 s tick, render() passes the outer section (.abp-chapters) to markNowPlaying, which replaces its innerHTML with bare rows.
  *Fix:* Use page.el.querySelector('.abp-chapters .itemsContainer') in render().
- **Low: A sleep timer left running when non-book audio starts goes dormant, then pauses the next book the moment it starts** (`Web/audiobooks.js:410`)
  The listener sets a 30-minute timer on a book, then plays music. If no tick lands in the src gap (see the first finding), onStopped is never called.
  *Fix:* Call clearSleep() when the playing item turns out not to be a book (or belongs to a different book), and drop a time-mode sleep whose endAt is already past when playback (re)starts instead of pausing.
- **Low: detailButtons() sends duplicate Resolve requests on every details page and ignores the cached 'not a book' answer** (`Web/audiobooks.js:3800`)
  With 'Open audiobooks in the plugin' off (detail buttons on), every visit to any item's details page (movies, episodes, music) runs onRoute twice: from the pushState wrapper and from viewshow. Each run sends GET Audiobooks/Resolve/<id> unconditionally, even when resolveCache already holds false for that item.
  *Fix:* Check resolveCache first (return when it holds false; reuse the book when known), and share one in-flight request per id, as loadDetail does.
- **Low, plausible: Auto-skipping opening credits into another file re-sends Play every ~2.5 s until the player has switched** (`Web/audiobooks.js:508`)
  A chapter-file book whose first file is 'Opening Credits' (IsCredits), with SkipCredits on. checkCreditsAndEnd calls goChapter(1, true), which calls playBook because the chapter is in another file.
  *Fix:* Set state.lastSeekAt (or a 'switching to book/file' marker) as soon as playBook is called, and suppress credits and end checks until the element's item is in the plan's ItemIds.
- **Low, plausible: The hidden Up Next card keeps focusable buttons (opacity 0), so keyboard or TV focus can trigger an invisible 'Start now' that marks the book finished** (`Web/audiobooks.js:3530`)
  After the Up Next card has been shown once, it stays in the DOM, hidden only by opacity: 0 and pointer-events: none. The Start now and Hide buttons stay in the tab and D-pad order (fixed at the bottom of the screen).
  *Fix:* When hiding, also add the 'hide' class (or set inert / visibility: hidden) on upNextEl, and remove it in showUpNext.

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
