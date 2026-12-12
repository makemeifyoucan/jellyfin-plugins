# DogEar: audiobooks for Jellyfin 12.x

DogEar was called Audiobooks until it was published.

Turns a Jellyfin **Books** library into a proper audiobook player:

- **Continue Listening per book**, not per file. Works across single-file m4b/mp3 books and folders of chapter files.
- **Exact positions.** Jellyfin normally forgets the first and last 5 minutes of an audiobook. This plugin records the real position, so short chapter files and the end of a book resume correctly.
- **Auto-resume from anywhere.** If a book is started from the beginning by any client (a native Play button, a Jellyfin playlist, the Android app, another app that accepts remote control), the server jumps it to where you left off. For multi-file books it jumps to the right file.
- **Chapters.** Uses m4b/m4a/mp3 chapter markers (Jellyfin 12 extracts these) and falls back to one chapter per file. It can also read `.cue` / `chapters.txt` side-cars, and optionally uses Audible's chapter times.
- **Chapter editor (admins):** from a chapter's ⋮ menu, rename it, move its start to where the book is playing, or delete it; from the player's ⋮ menu, **Add chapter here**. The edit goes into Jellyfin (every client sees it) and into the book's edits, so later side-car or Audible reads, rescans and renames keep it. In a book whose chapters are its files, only their titles can change.
- **A dedicated player** in the web client and the Android app, on Jellyfin's own Now Playing page (it opens wherever Now Playing does, such as a tap on the now-playing bar):
  - previous/next chapter
  - skip back/forward (30 s by default)
  - chapter scrubber with the whole book's progress under it, plus percent and time left (adjusted for speed)
  - speed 0.75×–3×, remembered per book and the same on every device (a book without its own plays at the last speed you picked)
  - sleep timer (minutes or end of chapter, with a fade-out). It waits while the book is paused and is over after
    a 15-minute pause. Your last choice comes first in its menu, on every device. In its last minute, a **+5** button
    (or a shake of the phone, where the browser passes the phone's motion on) adds five minutes. Optional **bedtime**:
    from an hour you pick until 6:00, starting a book (or going on after a pause) with no timer set starts your last one.
  - bookmarks with notes
  - **Voice boost**, per book and on every device: evens out quiet or uneven narration (not on iPhone or iPad, where it would break speed control)
  - **Stop**
- **Credits are skipped.** Opening and end credits chapters are found by name and skipped, unless you pick one from the chapter list. A book ends where its end credits start, and is marked finished there. Only chapters at the very start or end of a book count, and the name pattern can be changed in the settings. With skipping turned off, the credits play and a book ends after them.
- **Next book in the series plays automatically.** In the last seconds of a book (before its end credits, when they are skipped), an "Up next" banner counts down (10 s by default), with **Start now** and **Hide**. The next book starts when the book ends, at your place in it. It is the next book of the series you haven't finished: finished ones are skipped, and when none is left there is no banner. If you hide the banner, playback stops where the book ends and the book is marked finished. When something is added to Jellyfin's queue after the book (**Add to queue**, **Play next**), there is no banner: at the book's end (where its end credits start, when they are skipped) the book is marked finished and that plays instead (at the end of its last file, a video only with Jellyfin's **Play next episode automatically** on); the skipped credits aren't heard while it starts, and end credits in a file of their own leave the queue rather than play after it. It stays queued, where it was, when you move within the book from DogEar (a chapter, a bookmark, a seek into another file, **Play from beginning**), unless it is a single episode or only photos: queued again, Jellyfin would add the series' next episodes or the photo's whole folder, so those are left out.
- **Smart rewind.** When you resume, the player steps back further the longer you were away: nothing after a few seconds, 2 s after a short pause, up to 30 s after a day. It works however you resume, including from the lock screen or a headset.
- **Navigation:**
  - a "Continue Listening" shelf on Home, where Jellyfin's own Continue Listening is set in Settings › Home › Home screen sections
  - while an audiobook is playing, Jellyfin's Now Playing (a tap on the now-playing bar) shows the audiobook player; other media still gets Jellyfin's own
  - the library page opens from the audiobook library in the header or sidebar, or from the home rows' titles. It looks like Jellyfin's library page: pick authors, series, narrators, genres or books from the title menu, search (narrators too), filter by progress, and fold groups (remembered, with expand/collapse all)
  - with the plugin's pages off, Listen and Chapters buttons on Jellyfin's own book pages
  - a Stop button that always shows in Jellyfin's now-playing bar
  - Jellyfin's now-playing bar follows the chapter in a book with chapters inside its files: its slider, its time ("2:52 / 29:16") and the time shown while dragging are the chapter's, and a drag seeks within it (a switch in the Player settings, on by default). Whatever the switch, its Previous restarts the chapter, or goes to the one before near its start, instead of going back to the start of the file
- **Cast to device.** When Jellyfin's cast button controls another browser, or the Android app, that runs DogEar, DogEar's player and the now-playing bar's chapter view work there too: chapters, the chapter slider, skip, play/pause, stop, speed, voice boost, the sleep timer (+5 included) and bookmarks. DogEar on that device does each one, as if pressed there, so the speed and voice boost are its own and credits skipping, up next and smart rewind keep running there. The player names the device under the author, with a cast icon, and a book started from a card or a book page plays through DogEar there. Devices that don't run DogEar (Chromecast, Android TV and other apps) keep Jellyfin's own remote control page.
- **Lock screen and media keys.** On Android (notification/lock screen) and for desktop media keys, next/previous skip **chapters** inside a single-file book. With the now-playing bar's chapter switch on, the lock screen and media notification (a browser's media controls, the Android app's notification) show the chapter too: its title, with the book as album, its length and position, and a seek there moves within it. On Android the chapter's length and position are in listening time at the book's speed, so the notification's bar ends with the chapter.
- **Home rows**, each optional, made of Jellyfin's own row and card markup (a click on the cover opens the book; hover for play, played, favourite and more; on phones Jellyfin's play button on the cover and a long-press for the menu); empty rows are hidden:
  - **Continue Listening:** books in progress (a re-listen counts), plus an **Up next** card for the next book of a series you're part-way through. A series only ever has one card. Finished books and finished series drop off.
  - **Recently Added in Audiobooks:** only books you've never started. It sits directly above Jellyfin's own "Recently Added in …" rows.
  - **New in Your Series:** books Audible has released since a series you've started was first looked at, and that aren't in the library yet (looked for once a day; each stays 30 days, or until it's in the library). The series page marks them **New**. A series' back catalogue is never news.
  - **Listen Again** (off by default): books you've finished, the last finished first, after the other audiobook rows.
  - Each row takes the place of its Jellyfin counterpart in **Settings › Home › Home screen sections** (Continue Listening, Recently Added Media) and moves when you reorder them. With that section set to None, Continue Listening goes to the top and Recently Added under it.
  - On a desktop, each row has Jellyfin's own ‹ › row arrows: same look and place, the arrow at the end of the row dimmed, and none when the whole row fits.
- **Favourites:** books you mark favourite get an **Audiobooks** row on Jellyfin's Favorites tab, right after its Books row (Jellyfin's tab has no row for audiobooks). The row's title opens the library page filtered to favourites.
- **Series pages** list the books you don't have yet, with "coming" for unreleased ones and **New** for ones released lately. This uses Audible's catalog and needs one book of the series matched to Audible. Each series listing is kept for 12 hours, so opening a series again doesn't ask Audible again.
- **Library health check (admins):** a button on the settings page lists folders that don't follow the layout, duplicates, missing part numbers, files Jellyfin hasn't measured yet, books with no metadata match or cover, and long single files without chapters. Each entry opens the book.
- **Combine or convert a book's files (admins):** from the book's ⋮ menu, using the ffmpeg that comes with Jellyfin. A book in several files can become one file, have each file converted to another format (keeping its folders and names), or both; a one-file book can be converted. You pick the format, each with a line on what it means: **AAC** in m4b (plays on almost every device), **Opus** in m4b (the smallest files; plays in browsers, the Android app and every Jellyfin Desktop app) or **MP3** (plays on old devices too, with the chapters as MP3 chapter tags). Chapters, tags and cover are kept, and files already in the format are copied, not re-encoded. The bitrates suit speech and never go above the source's: Opus 48 kbps mono or 64 kbps stereo at 48 kHz, MP3 64 or 96 kbps (constant), AAC up to 96 or 128 kbps. The originals are kept in a hidden folder until you delete them from the same screen (a book can be changed again once they're deleted), and everyone's progress, bookmarks, speed and voice boost move to the new file or files, as do chapters you edited (a file left as it was, already in the format, keeps its edited chapters too). If the server's ffmpeg has no encoder for the format, the screen says so and nothing changes.
- **Edit everything (admins):** title, author, series and book number, year, narrators, genres, publisher, ASIN, description and cover (upload or URL). Title, author and series override the folder names. Edited fields are locked so metadata refreshes keep them.
- **Watch state:** mark finished or unplayed, start over, and **listened up to here** on any chapter, without playing anything.
- **Listening history:** time listened per book and day (from the players' progress reports, seeks left out) and the moments books were finished. **Listening stats** (a button in the library page's toolbar): today, the last 7 days, this month and this year, the current and longest streak, a chart of the last 30 days, books finished per year and this month's most listened books, in your own time zone. A book you've finished more than once says so on its page ("Finished twice"). Finishing it again counts once at least half of it has been heard since the last finish, at any speed: playing its end again, or marking it unplayed and then finished, doesn't count. Mark unplayed right after a Mark played by mistake takes that finish back.
- **File changes:** with Jellyfin's *Real-time monitoring* on, new books get metadata and chapters about 90 s after Jellyfin adds them. Renaming or moving a book's folder or files keeps everyone's progress, finished state, bookmarks, speed and voice boost, edits and uploaded cover. (Jellyfin itself treats a rename as a new item and forgets all of that.)
- **Audiobook libraries:** Jellyfin's library content types are fixed by the server, so plugins can't add an "Audiobooks" type. Instead, the Books libraries you pick get audiobook behaviour:
  - Jellyfin's own Continue Listening row is hidden.
  - The libraries are kept out of Jellyfin's Recently Added rows.
  - Jellyfin's own audiobook views show the plugin's pages instead. Opening the library, an author or series folder, or a book or chapter page from anywhere (header, sidebar, search, links) shows the plugin's page at that same address, so Back and Forward work as everywhere else. The ⋮ menu's **Open in Jellyfin** still reaches Jellyfin's own page.

  Each of these is a toggle.
- **Metadata without logins or API keys:** Audible (public catalog plus Audnexus), iTunes Search, Open Library and Google Books. Matching is automatic, and admins get an **Identify** screen.

Nothing in Jellyfin itself is modified. The player script is added to the web page in memory as it's served, so it survives container rebuilds and server updates. The Android app loads the same page, so it gets the player too.

---

## Requirements

- **Jellyfin 12.0 or newer** (built against the 12.4 source). Jellyfin 12 needs plugins built for .NET 10, so this won't load on 10.11.
- Audiobooks in a library whose content type is **Books**.

## Folder layout

```
/Audiobooks/
  Andy Weir/
    Project Hail Mary/              <- not in a series: Author/Book/
      Project Hail Mary.m4b         <- one file, chapters inside
  Brandon Sanderson/
    Mistborn/                       <- series: Author/Series/Book/
      01 - The Final Empire/
        01 Prologue.mp3             <- or one file per chapter
        02 Chapter One.mp3
      02 - The Well of Ascension/
        The Well of Ascension.m4b
```

- Series order is read from the book folder name: `01 - Title`, `Book 2 - Title`, `#3 Title`, `Title, Book 4`, `1.5 - Novella`.
- A year in brackets (`Title (2021)`) is used as the year.
- `Disc 1` / `CD 2` sub-folders fold into their book.
- Chapter files are ordered naturally by filename (`2` before `10`), or by track tags if the names have no numbers.

## Install

**From the plugin repository (recommended):** in Jellyfin, Dashboard › Plugins › Repositories, add a repository with any
name and the URL `https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`. Then open
the Catalog, install **DogEar** and restart Jellyfin. Later versions show up there as updates.

**By hand:** download `dogear_<version>.zip` from the repository's Releases page, unzip it into a new folder called
`DogEar_<version>` in Jellyfin's `plugins` folder, and restart Jellyfin. The `plugins` folder is in Jellyfin's
configuration folder: `/config/plugins` in the official Docker image, `/config/data/plugins` in the linuxserver.io
image, `/var/lib/jellyfin/plugins` for the Debian and Ubuntu packages. If Jellyfin runs as its own user, give that
user the new folder (`chown -R`).

**Dashboard › Plugins** then lists **DogEar** as Active.

## Set up

1. **Library:** Dashboard › Libraries › (your audiobook library). Its content type must be **Books**. Under the **AudioBook** metadata and image fetchers, tick **DogEar** and move it to the top. Save, then scan.
2. **Plugin settings** (Dashboard side panel › **DogEar**): pick which Books libraries to use and set skip lengths, rewind-on-resume, home shelf and metadata sources/region.
3. **Recommended:** in the library's settings, turn on **Real-time monitoring**. The plugin settings page shows whether it's on for each audiobook library. It works reliably on a local disk, including through Docker bind mounts and files copied onto the server over NFS or Samba.
4. **Optional but recommended:** in Dashboard › Playback › Resume, lower **Minimum audiobook resume** to 1 so Jellyfin's own resume (used by other apps) also keeps short listens.
5. **Optional:** with **Hide Jellyfin's own "Continue Listening" row** turned off in DogEar's settings (it is on by default), each user can turn off Jellyfin's own *Continue Listening* row (Settings › Home) to avoid a duplicate. That row lists individual chapter files.
6. Run **Dashboard › Scheduled Tasks › DogEar: fetch metadata and chapters** once. After that it runs daily and after each library scan. It matches multi-file books (which Jellyfin's pipeline skips), downloads covers, and reads side-car chapters.
7. **DogEar: look for new books in series** runs once a day for the **New in Your Series** row: one Audible listing per series someone is listening to.

## Using it

| Where | What |
|---|---|
| Home | **Continue Listening**, **Recently Added in Audiobooks**, **New in Your Series** and **Listen Again** rows, like Jellyfin's. Click or tap a cover or title for the book's page; hover for play, mark played, favourite and the ⋮ menu. On a phone, the ▶ on the cover plays and a long-press opens the ⋮ menu. Each row's title opens the library page. ‹ › arrows on desktop. |
| Favorites tab | An **Audiobooks** row after Jellyfin's Books row, with the books you marked favourite. |
| Now-playing bar | Jellyfin's own. A tap opens Now Playing, which shows the audiobook player while a book plays. |
| Book page | Laid out like Jellyfin's item page: cover, title and author, year, length, chapters and time left, then Jellyfin's round buttons (resume, play from beginning, played, favourite, ⋮). Overview with *Show more*, author, series, narrator and genres, the chapter list (number, title, length, a **listened up to here** tick and a ⋮ menu per chapter; credits chapters are marked), bookmarks, "More from <series>", books not in your library, and People. |
| ⋮ menu | Resume or play, play from beginning, chapters, go to series, more by the author, mark played, favourite; for admins Edit metadata, Identify, Combine or convert (Convert format for a one-file book) and Open in Jellyfin. |
| A chapter's ⋮ menu | Play, mark listened up to here, add a bookmark; for admins rename, move its start here (while it plays) and delete. |
| Player | Jellyfin's Now Playing layout: cover, title, chapter (tap for the list), author, book progress, chapter slider, ⟲ back, ⏮ chapter, ⏯, ⏹, ⏭ chapter, ⟳ forward; speed, sleep timer (+5 in its last minute), bookmark, voice boost and favourite; ⋮ for go to book, series or author (and Add chapter here and Edit metadata for admins); the chapter list below (Jellyfin's equalizer marks the one playing). On a phone the list opens from the bottom bar, as Jellyfin's does. |
| Up next | Jellyfin's "Up next" card, in the last seconds of a book when the series has a next book (and nothing else is queued after the book): **Start now** or **Hide**. |
| Edit metadata (admins) | Jellyfin's metadata editor layout: cover (upload or URL), title, authors, series and number, year, publisher, narrators, genres, ASIN, description. |
| Settings › Library health | **Check library** lists books that need attention; tap one to open it. |
| Back (browser, mouse, Android) | Closes the top plugin page or menu, as Jellyfin's own pages and dialogs do; Forward reopens it. |
| Cast to device | Jellyfin's cast button in the header. On a browser or the Android app with DogEar, Now Playing is DogEar's player for the book playing there, with the device's name under the author. Pick your own device again to stop controlling it. |
| Android notification / lock screen | Play/pause as usual. In a book with chapters inside its files: the chapter playing (with the book as album), its position, and a seek within it, while the Player settings' chapter switch is on (as it is by default). Next/previous skip chapters in single-file books. |
| Jellyfin playlists | Add books or chapter files to normal playlists. When a book starts from 0, the server resumes it at your saved position. |

Card and text size: Dashboard › Plugins › DogEar › **Card size** and **Text size**. Both default to **Same as Jellyfin**; Card size's Medium, Large and Extra large make the plugin's cards bigger, and Text size's Large and Extra large its text. To fine-tune, pick a size other than Same as Jellyfin (the scaling applies only then), and override it in Custom CSS with `:root { --abp-card-scale: 1.4 !important; --abp-text-scale: 1.2 !important; }`: the setting is written on the page itself, so a rule without `!important` loses to it.

Colours, fonts and layout come from Jellyfin itself and your theme: the plugin's screens use Jellyfin's own components, so a theme or Custom CSS that restyles Jellyfin restyles them too.

## Compatibility and limits

- **Clients.** The player UI appears in the web client, the official Android app and Jellyfin Desktop. Native apps such as Android TV, Finamp and Swiftfin don't load web pages, but they still benefit from exact progress tracking and server-side auto-resume (if the app accepts remote control).
- **Future updates.** It uses only public plugin interfaces, and resolution of AudioBook items is left to Jellyfin's core. The web script reads jellyfin-web only through stable hooks: the player interface its plugins implement, `ApiClient`, the plugin hand-over in `config.json`, the hash routes and the classes of the components it builds its screens from. Jellyfin loads some of those components' styles only on demand, so the plugin carries copies (`jellyfin-fallback.css`, generated from the jellyfin-web source with `tools/jellyfin-css.js` and loaded just where Jellyfin's own would be); Jellyfin's own always win once loaded. After a jellyfin-web update, run `node DogEar/tools/jellyfin-css.js <jellyfin-web>` at the repository root and rebuild. A new **major** Jellyfin version (13.x) will need a rebuild, like every plugin.
- **Playback** goes through DogEar's own audio player inside jellyfin-web. The server adds it (`DogEarPlayer`) to jellyfin-web's `config.json` plugin list as it is served, and jellyfin-web makes it one of its players, as it does for its own plugins; nothing on disk changes. It plays audiobook files only (music and video stay with Jellyfin's own players), ahead of Jellyfin's audio player and the desktop app's mpv player. jellyfin-web still keeps the queue (one item per file), asks the server how to stream each file, reports progress, and runs the now-playing bar, the lock screen, the Android notification, background playback and remote control. The player owns the audio: the position it reports is right for direct play and for every kind of transcode, so nothing is guessed afterwards; it knows a file played to its end from a stream cut short (which Jellyfin then resumes from where it stopped), and from the old stream running out or failing while a seek's new stream is on its way; it keeps the book's speed from file to file; it does smart rewind on every way of resuming; the sleep timer's fade-out never touches your saved volume; and voice boost has its own sound path. In Jellyfin Desktop, which would play any file, it asks the server for what its built-in browser can play (the official Windows and macOS builds have no AAC: such books are transcoded). If jellyfin-web leaves the player out (a custom `config.json` without a plugin list, or a page that couldn't read `config.json` and fell back on the list built into jellyfin-web, as seen in the Android app), the player adds itself all the same, as soon as jellyfin-web loads its plugins, and the device reports why to Jellyfin's log once it plays a book (**DogEar diagnostics**, *DogEar added its player*). Only if that fails too do books start in Jellyfin's own player (through the server's remote-control commands), which DogEar's pages can't follow; the device then reports *player not loaded*, with the step that failed.
- **The page follows events,** not a clock: the player's (a file loaded or emptied, play, pause, a seek, a speed change, the end) and Jellyfin's own playback start and stop, plus one timer for the next moment that matters (the next chapter, the sleep timer, the up-next countdown, the end of the story). A seek counts where it goes from the moment it is asked, in direct play and in a transcode alike, so skipped credits, up next and the sleep timer act on the new place at once. Jellyfin's Stop ends a book at once; between two files Jellyfin names the next one, so a gap between files isn't taken for a stop. Nothing else looks at the player: there is no check on a clock. A page in the background (a locked phone, a tab behind others) runs no timer each second, and catches up as it shows.
- **Jellyfin's own playback bugs** that reach books are handled by DogEar's player itself, for its own playback only, so DogEar runs the same with or without the **Web Client Fixes** plugin (which repairs Jellyfin's own players, for music and video). In the Android app: the sound path Android puts to sleep is woken (at play, back in the app, at the next tap); the book plays through the low-latency audio output, so pause, seek and stop answer at once rather than half a second late; a book started without a tap (from another device, or a slow start) starts at the next tap; nothing stays stuck after a video interrupted a book; and the notification keeps up at speeds other than 1x and after a seek. Everywhere: a Stop pressed while Jellyfin changes the stream (a seek in a transcode), between two of a book's files, or while a file of a book loads (just after a start, Next, Previous or a pick from the queue, Jellyfin's Stop and a remote's included), stops the book, and the file doesn't play after it; stopping from Now Playing on a phone no longer leaves the now-playing bar stuck; LG's remote pauses with its Pause key; and with KDE Plasma's browser integration, Plasma's media controls keep Next and Previous (a book's chapters) after Jellyfin changes page. On Now Playing, where DogEar's player stands in, a space typed in one of DogEar's fields (Add chapter here, a rename, Edit metadata) is typed, where Jellyfin's page would take it for play/pause.
- **Cast to device** goes through Jellyfin's own session commands: the controlling page sends each action to DogEar on the other device, which reports back what changes (the book, pause, speed, voice boost, the sleep timer, a seek) and answers each action. Nothing is sent on a timer, because jellyfin-web counts every remote command as someone using the device, which would keep its screensaver from ever starting. Between reports the position moves on at the book's speed, and Jellyfin's own session updates (the device's progress reports, about every 10 seconds) keep it right and follow it from file to file. Both devices must be signed in as the same user. A browser may refuse to start or resume sound until it has been tapped once, as with Jellyfin's own remote control. Voice boost can be switched from elsewhere only once it has been turned on once on that device in that session (setting up the browser's audio processing needs a tap there); otherwise the button is hidden. Home rows refresh when another device changes what you've listened to (Jellyfin 12 sends those updates on its own channel, which earlier versions of DogEar didn't listen to).
- **Troubleshooting:** if a book doesn't start within a few seconds, the plugin tries once more. If that also fails, or the audio element reports an error, the device's recent playback events go to Jellyfin's log as a warning starting with **DogEar diagnostics** (Dashboard › Logs, at most once every two minutes per device). A start, stop or seek that takes more than 3 seconds to reach the player is reported the same way. Send that entry along with the time it happened.

## Renames, moves and new files

Jellyfin builds item ids from file paths, so a renamed or moved book becomes a new item. The plugin recognises each file by its size (and name) and moves its data across:
- listening position and finished state, written back into Jellyfin's own watched state for the new items too
- bookmarks
- edits and uploaded covers

This also works if you rename a single m4b, as long as no other audiobook file has exactly the same size. When that's ambiguous it leaves the data alone rather than guess. Covers set from a URL are re-downloaded, and uploaded covers are restored from a copy kept in the plugin's data folder.

## Upgrading

Installed from the repository, Jellyfin offers new versions in its catalog. Installed by hand: stop Jellyfin, delete the old `DogEar_<version>` folder, unzip the new version into a new one, and start Jellyfin. Progress and settings are kept: they live in `plugins/configurations/`.

Installing an older version over a newer one makes Jellyfin 12.4 load both copies at its next start. The newer copy stands aside (the server log says so) and the older one runs, with your settings and progress as they were. At the start after that, Jellyfin deletes the older copy and runs the newer one alone. To keep the older version instead, stop Jellyfin and delete the newer copy's folder (the log names it) before starting it again: the dashboard lists and uninstalls only the copy that runs.

## Files and data

- Progress and bookmarks: `<config>/plugins/configurations/Audiobooks/progress.json`
- Edits (chapter edits included) and cover copies: `overrides.json` and `covers/` in the same folder
- Listening history: `listening.json` in the same folder, per user: seconds listened per hour and book (kept 400 days) and when books were finished (kept), with how much of a finished book was heard since. It follows renames like progress does.
- New in your series: `new-in-series.json` in the same folder: per series someone has started, the places Audible had listed and the books found new
- `scan-state.json` in the same folder: books no source could match and files already checked for chapters, so scans don't repeat the work. An unmatched book is searched again after 7 days, straight away if you change its title or author, or whenever you run the scheduled task with "overwrite" on. Entries for books and files that are no longer in the library are dropped after each run of the scheduled task. Delete the file to forget all of it.
- `combine-pending.json` in the same folder: progress, bookmarks and chapter edits waiting to move to a newly combined or converted book until Jellyfin adds all its new files (usually a few seconds; entries expire after 30 days)
- Original files of a combined or converted book: `<book folder>/.audiobooks-originals/`, keeping their subfolders (with an empty `.ignore` file so Jellyfin skips it)
- Speed and voice boost per book, and each user's default speed, last sleep timer and bedtime hour: `progress.json` too, so every device plays a book the same way
- Collapsed groups of the library page: the browser's local storage
- Settings: `<config>/plugins/configurations/Jellyfin.Plugin.DogEar.xml`
- Uninstall: delete the plugin folder and restart.

## Build from source

```
dotnet build Jellyfin.Plugin.DogEar/Jellyfin.Plugin.DogEar.csproj -c Release
```

This uses the `Jellyfin.Controller` / `Jellyfin.Model` 12.x NuGet packages. Any compiler or analyzer warning (an unused `using` included) fails the build, as for every plugin in the repository (its `Directory.Build.targets`); `-p:TreatWarningsAsErrors=false` builds past one, such as a new warning a newer SDK brings, until it is fixed. To build offline against a Jellyfin install, use:

```
dotnet build ... -c Release -p:JellyfinRefDir=/path/to/jellyfin
```

That path is the folder holding `MediaBrowser.Controller.dll`, as an absolute path (each project reads a relative one from its own folder), e.g. `/jellyfin` inside the official container. Copy only `Jellyfin.Plugin.DogEar.dll` into the plugin folder, or take the zip `./build.sh --plugin DogEar` writes to `artifacts/` (the DLL and its `meta.json`).

Tests (build the plugin in Release first; the .NET tests take the same `-p:JellyfinRefDir=...` switch, or use NuGet without it):
- `tests/Harness`: parsing, resume maths, chapter files, matching, and live HTTP tests of the page injection and of the scripts and styles as DogEar sends them, with the scripts' size budgets (run it from its own folder: `cd tests/Harness && dotnet run -c Release`)
- `tests/Integration`: the book index, resume and auto-resume, credits, next book, smart rewind, health report, series listing, metadata fallbacks, and real ffmpeg runs of combining and converting to each format (including putting everything back when it fails, and a missing encoder), against Jellyfin entities (`cd tests/Integration && dotnet run -c Release`)
- `tests/js`: the scripts in a simulated jellyfin-web page (`npm ci` at the repository root, then `node tests/js/<suite>.test.js`): `player.test.js` for the player (`player.js`), `audiobooks.test.js` for the page script (`audiobooks.js`) on it, `page.test.js` for the settings page; the repository's `tools/checks.js` counts the three suites' checks and ends their runs
- `tools/live-player.js`: the player in a real Jellyfin, through the scripts the server injects (at the repository root, inside the build lock that `tools/live-server.sh` needs: `flock -o "$(cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c 'trap "./tools/live-server.sh stop" EXIT; JELLYFIN_LIVE_PLUGINS=DogEar ./tools/live-server.sh && ./tools/live-media.py --sets books && node DogEar/tools/live-player.js'`; `live-media.py` makes the books it plays): direct play across files, speed, smart rewind, the sleep fade, voice boost, stop, a transcode, Jellyfin Desktop's device profile, the book's end and a leftover player after a video (jellyfin-web #8900, on a page whose first play was the book: let go before the next play, and at the stop jellyfin-web makes for a video in a stand-in for the Android app's own player), a book queued after a book (at the end of its last file, at its end credits skipped, and through a start of DogEar's in the book's other file), a Stop between two files, a Stop while a file loads (after Next, its PlaybackInfo held), and a video picked while a book plays, for Jellyfin's own video player: refused by the server (the bar goes, and comes back with the next book), or stopped as it loads (naming no player, or DogEar's)

Every device that opens Jellyfin runs both scripts on every page load, whether or not it plays a book, so three guards keep them cheap. DogEar compresses its scripts and styles itself, each once (the first time it is asked for after the server starts, then kept in memory) and at the smallest size: with Brotli for a device that takes it, else with gzip. That holds over HTTPS too, where Jellyfin's own response compression leaves a plugin's answers whole (it compresses only jellyfin-web's files there); where it does compress, at its fastest setting, the scripts came out half as large again. `tests/Harness` fails when a script, as DogEar sends it with Brotli, passes its budget (`audiobooks.js` 76 KB, `player.js` 24 KB, from 71 KB and 21 KB at 0.9.5; every build prints both; browsers ask for Brotli only over HTTPS, so over plain HTTP they get gzip, about a fifth larger). `audiobooks.test.js` fails when the shared functions the scripts wrap change from its list (jellyfin-web's playbackManager, `Events` and router, the page's history, the lock screen's media session, the Android app's notification and back button, the now-playing bar's slider) or a script wraps one twice. The repository's `tools/live-start.js` times `audiobooks.js`'s start in a real Jellyfin, with the CPU slowed four times to stand in for a phone, as a computer's browser and as the Android app (`node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js --budget 100,20 --android` at the repository root, with the live server running, inside the build lock as above). It fails when the median takes more than 100 ms on first visits or 20 ms on reloads (0.9.5's medians in the cloud container: 22-49 ms and 5-7 ms).

From the repository root, `./build.sh --plugin DogEar` builds and tests DogEar alone and writes its release zip to `artifacts/`; `./build.sh` does the same for every plugin.

## REST API (all under `/Audiobooks`, normal user auth)

- `GET Books?libraryId&author&series&search&filter=inprogress|unplayed|finished|favorites&people=true` (people adds narrators), `GET Home?limit` (the home rows: `ContinueListening`, `RecentlyAdded`, `NewInSeries`, `ListenAgain`), `GET Books/{id}` (chapters carry `IsCredits`; `NextBook`; `TimesFinished`), `GET Resolve/{anyItemId}`, `GET Locate/{anyItemId}`, `GET Series/Missing?series&author` (`IsNew` for books found new)
- `GET Stats?timeZone&offset`: the user's listening stats, counted in the IANA time zone given (else the UTC offset in minutes, east positive)
- `POST Books/{id}/Play?chapterIndex|bookPositionTicks|fromStart&sessionId&deliver`: starts on the calling device, or on another of your sessions; returns the play plan (`deliver=false`: the plan only, for a page that starts DogEar's player itself)
- `POST Control {Command, PositionTicks}`: any of Jellyfin's `PlaystateCommand` values (Seek, Stop, Pause, Unpause, PlayPause, NextTrack, PreviousTrack, Rewind, FastForward), sent to the calling device's session
- `POST Books/{id}/Position {BookPositionTicks}` (listened up to here, without playing), `POST Books/{id}/Finished?played` (`played=true`: the player reached the end, so it counts as a listen), `DELETE Books/{id}/Progress`, `POST Books/{id}/Bookmarks` (at most 1,000 per book: 409 when full), `DELETE Books/{id}/Bookmarks/{bookmarkId}`, `POST Books/{id}/Settings {Speed, DefaultSpeed, Boost, SleepTimer, BedtimeHour}` (each optional; speeds 0.25–4; `SleepTimer` minutes up to 720 or `chapter`; `BedtimeHour` 0–23, or -1 for off; the last two are the user's for every book)
- `POST Diagnostics {Reason, UserAgent, Events}`: a device's playback report for the server log, at most one a minute per device (429)
- `GET Client/player.js`, `Client/audiobooks.js`, `Client/audiobooks.css`, `Client/jellyfin-fallback.css` (no sign-in needed: the page loads them before one), `GET Client/Config`: the device scripts, styles and settings the page loads
- Admin: `GET|POST Books/{id}/Edit` (the edit form's fields, and saving them), `POST Books/{id}/Image` (a cover: the image bytes as the body, with an image/* Content-Type), `POST Books/{id}/ImageUrl {Url}`, `POST Books/{id}/Chapters {Chapters: [{FileIndex, StartTicks, Title}]}` (the whole list; 400 with the reason when it can't be saved), `GET Books/{id}/Metadata/Search?title&author`, `POST Books/{id}/Metadata/Apply {Source, Id}`, `GET Health`, `GET Books/{id}/Combine` (the job's state and progress, `CannotCombine` and `CannotConvert` reasons, the files' `Codecs`, originals kept), `POST Books/{id}/Combine {OneFile, Format: aac|opus|mp3}` (no body: one file in AAC; 400 with the reason when it can't start), `DELETE Books/{id}/Originals`
