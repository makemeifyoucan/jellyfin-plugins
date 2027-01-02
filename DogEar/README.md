# DogEar: audiobooks for Jellyfin 12.x

DogEar was called Audiobooks until it was published.

DogEar turns a Jellyfin **Books** library into a proper audiobook player.

- **Continue Listening per book**, not per file. It works for single-file m4b or mp3 books and for folders of chapter files.
- **Exact positions.** Jellyfin normally forgets the first and last 5 minutes of an audiobook. DogEar records the real position, so short chapter files and the end of a book resume correctly.
- **Auto-resume from anywhere.** When any client starts a book from the beginning, the server jumps it to where you left off. That covers a native Play button, a Jellyfin playlist, the Android app and any other app that accepts remote control. In a multi-file book it jumps to the right file.
- **Chapters.** DogEar uses the chapter markers in m4b, m4a and mp3 files (Jellyfin 12 extracts them). Without markers, each file is a chapter. It can also read `.cue` and `chapters.txt` side-car files, and can use Audible's chapter times. A side-car you add or correct later is read at the next library scan or daily run. UTF-8 is best. One in an older Windows encoding is read too, but a short list in a Central European, Turkish or Baltic language, or any in Hungarian or Vietnamese, can be taken for a Western European one.
- **Chapter editor (admins).** A chapter's ⋮ menu can rename it, move its start to where the book is playing, or delete it. The player's ⋮ menu has **Add chapter here**. Each edit goes into Jellyfin, so every client sees it. It is also kept with the book's edits, so later side-car or Audible reads, rescans and renames keep it. In a book whose chapters are its files, only the titles can change.
- **A dedicated player** in the web client and the Android app. It is on Jellyfin's own Now Playing page, so it opens wherever Now Playing does (for example, a tap on the now-playing bar). It has:
  - previous and next chapter
  - skip back and forward (30 s by default)
  - a chapter slider, with the whole book's progress under it, the percent done and the time left (at your speed)
  - **Back to 1:23:45**, a button that shows for 10 seconds after a move of more than a minute: a chapter picked, Next, Previous or the slider, touched by mistake. It goes back to where the move began, or the first of several quick ones. The skip buttons never show it. After a press on the lock screen or a headset it is there when you next open the page. It isn't on the lock screen itself, for a stopped book, or on a device that controls another.
  - speed from 0.75× to 3×. It is kept per book and is the same on every device: a book left paused here takes the speed it was last heard with elsewhere when you press Play, and the voice boost too once you have turned boost on here since you last opened Jellyfin. A book without its own speed plays at the last speed you picked.
  - a sleep timer, in minutes or to the end of the chapter, with a fade-out. It waits while the book is paused, and ends after a 15-minute pause. Your last choice comes first in its menu, on every device. In its last minute, a **+5** button adds five minutes; so does a shake of the phone, where the browser passes on the phone's motion.
  - an optional **bedtime**: from an hour you pick until 6:00, starting a book, or going on after a pause, with no timer set starts your last timer.
  - bookmarks with notes
  - **Voice boost**, per book and on every device. It evens out quiet or uneven narration. It isn't offered on iPhone or iPad, where it would break speed control.
  - **Stop**
- **Credits are skipped.** DogEar finds opening and end credits chapters by name and skips them, unless you pick one from the chapter list. Only chapters at the very start or end of a book count. You can change the name pattern in the settings. A book ends where its end credits start, and is marked finished there. With skipping off, the credits play and the book ends after them.
- **The next book in the series plays by itself.** In the last seconds of a book, an "Up next" banner counts down (10 s by default), with **Start now** and **Hide**. When credits are skipped, it counts down before the end credits.
  - The next book starts when this one ends, at your place in it. It is the next book of the series you haven't finished: finished ones are skipped. With none left, there is no banner.
  - If you hide the banner, playback stops where the book ends, and the book is marked finished.
  - When something is queued after the book (**Add to queue**, **Play next**), there is no banner. At the book's end (where its end credits start, when they are skipped) the book is marked finished, and the queued item plays. At the end of the last file, a queued video plays only with Jellyfin's **Play next episode automatically** on. Skipped credits aren't heard while it starts. End credits in a file of their own leave the queue instead of playing after it.
  - A move within the book from DogEar keeps the queue, with each queued item where it was: a chapter, a bookmark, a seek into another file, **Play from beginning**. Two exceptions are left out of the queue: a single episode, and photos alone. Queued again, they would make Jellyfin add the series' next episodes or the photo's whole folder.
- **Smart rewind.** When you resume, the player steps back further the longer you were away: nothing after a few seconds, 2 s after a short pause, up to 30 s after a day. It works however you resume, including from the lock screen or a headset.
- **A lost connection.** When a book's stream breaks off (the Wi-Fi gone, the server away for a moment), the book goes on by itself once the server answers again, from where it stopped. The player asks after 5 seconds, after 15, then every 15 seconds, and as soon as the device is back online, for 5 minutes; a message says so after 15 seconds. Meanwhile the controls show the book as playing: Pause or Stop ends the trying. After 5 minutes it stands paused, and a message says so: press Play. It also stands paused when the book went on elsewhere in the meantime: Play then goes on from there. A file that ends while the server is away waits the same way, asked about at once and then every 5 seconds, and the book goes on with its next file (or is marked finished) once the server answers. Next, Previous or a file picked in the queue asks the server first too: with no answer in 5 seconds, the file you hear plays on, and a message says to press again.
- **Pages with no signal.** A DogEar page that couldn't be loaded says so, with a **Try again** button, and asks again by itself: after a second, then less and less often, down to every 30 seconds, and as soon as the device is back online. Back to a book's page, and a tap from the player, show the page as it was last loaded meanwhile. The home rows and the Favorites row come back the same way, asked for at least every 5 minutes.
- **Navigation:**
  - a Continue Listening shelf on Home, where Jellyfin's own Continue Listening sits in Settings › Home › Home screen sections
  - Jellyfin's Now Playing shows the audiobook player while a book plays. Other media still gets Jellyfin's own.
  - the library page. It opens from the audiobook library in the header or sidebar, or from a home row's title. It looks like Jellyfin's library page: pick authors, series, narrators, genres or books from the title menu, search (narrators too), filter by progress, and fold groups. Folded groups are remembered, and there is expand all and collapse all.
  - with DogEar's pages turned off, Listen and Chapters buttons on Jellyfin's own book pages
  - a Stop button that always shows in Jellyfin's now-playing bar
  - Jellyfin's now-playing bar follows the chapter in a book with chapters inside its files. Its slider, its time ("2:52 / 29:16") and the time shown while dragging are the chapter's, and a drag seeks within it. This is a switch in the Player settings, on by default. Whatever the switch, the bar's Previous restarts the chapter, or goes to the one before near its start. It doesn't go back to the start of the file.
- **Cast to device.** Jellyfin's cast button can control another browser, or the Android app, that runs DogEar. DogEar's player and the bar's chapter view then work there too: chapters, the chapter slider, skip, play and pause, stop, speed, voice boost, the sleep timer (+5 included) and bookmarks.
  - DogEar on that device carries out each action as if it were pressed there. So speed and voice boost are that device's, and credits skipping, up next and smart rewind keep running there.
  - The player names the device under the author, with a cast icon. A book started from a card or a book page plays through DogEar there.
  - Devices that don't run DogEar (Chromecast, Android TV and other apps) keep Jellyfin's own remote control page.
- **Lock screen and media keys.** On Android (the notification and lock screen) and with desktop media keys, next and previous skip **chapters** in a single-file book. Skip back and forward there, and on a headset or in a car, go by your own skip lengths, from one file of the book into the next too. With the bar's chapter switch on, the lock screen, a browser's media controls and the Android app's notification show the chapter too: its title (with the book as album), its length and position. A seek there moves within the chapter. On Android, the chapter's length and position are in listening time at the book's speed, so the notification's bar ends with the chapter.
- **Home rows.** Each is optional and built from Jellyfin's own row and card markup. Click a cover to open the book. Hover for play, played, favourite and more. On a phone, use Jellyfin's play button on the cover, and a long-press for the menu. Empty rows are hidden.
  - **Continue Listening:** books in progress (a re-listen counts). It adds an **Up next** card for the next book of a series you're part-way through. A series only ever has one card. Finished books and finished series drop off.
  - **Recently Added in Audiobooks:** only books you've never started. It sits directly above Jellyfin's own "Recently Added in …" rows.
  - **New in Your Series:** books Audible has released, in a series you've started, since DogEar first looked at that series, and that aren't in the library yet. DogEar looks once a day. Each stays 30 days, or until it's in the library. The series page marks them **New**. A series' back catalogue is never news.
  - **Listen Again** (off by default): books you've finished, the last finished first, after the other audiobook rows.
  - Each row takes the place of its Jellyfin counterpart in **Settings › Home › Home screen sections** (Continue Listening, Recently Added Media), and moves when you reorder them. With that section set to None, Continue Listening goes to the top and Recently Added under it.
  - On a desktop, each row has Jellyfin's own ‹ › arrows, in the same look and place. The arrow at the end of the row is dimmed, and there are none when the whole row fits.
- **Favourites.** Books you mark favourite get an **Audiobooks** row on Jellyfin's Favorites tab, right after its Books row (Jellyfin's tab has no row for audiobooks). The row's title opens the library page filtered to favourites.
- **Series pages** list the books you don't have yet, with "coming" for unreleased ones and **New** for recent ones. This uses Audible's catalog, and needs one book of the series matched to Audible. Each series listing is kept for 12 hours, so opening the series again doesn't ask Audible again.
- **Library health check (admins).** A button on the settings page lists what needs attention: folders that don't follow the layout, duplicates, missing part numbers, files Jellyfin hasn't measured yet, books with no metadata match or no cover, and long single files without chapters. Each entry opens the book.
- **Combine or convert a book's files (admins).** It is in the book's ⋮ menu and uses the ffmpeg that comes with Jellyfin.
  - A book in several files can become one file, have each file converted to another format (keeping its folders and names), or both. A one-file book can be converted.
  - You pick the format, each with a line on what it means: **AAC** in m4b (plays on almost every device), **Opus** in m4b (the smallest files; plays in browsers, the Android app and every Jellyfin Desktop app) or **MP3** (plays on old devices too, with the chapters as MP3 chapter tags).
  - Chapters, tags and the cover are kept. Converted each on its own, a file already in the format stays as it is; made into one file, files that are all in the format, with the same settings, are copied, not re-encoded.
  - Files in different formats (mp3 and AAC, say) can become one file too. All of them are re-encoded then, those already in the format included. If one of them plays over 3 seconds less than its stated length (over 1 second when ffmpeg finds errors in it too), it may be cut short or damaged: the screen names it and nothing changes. A file that states no length (a .aac file, some mp3s) is checked by its bytes: over a second of them that aren't sound stops the change the same way. Damage it can't tell: a piece cut out cleanly or off the end of such a file, and up to 64 KB at its start, at its end or beside a tag in it, which may be padding. (More than 64 KB beside a tag stops the change, whatever it is.)
  - The bitrates suit speech and never go above the source's: Opus 48 kbps mono or 64 kbps stereo at 48 kHz, MP3 64 or 96 kbps (constant), AAC up to 96 or 128 kbps.
  - The originals stay in a hidden folder until you delete them from the same screen. A book can be changed again once they're deleted.
  - Everyone's progress, bookmarks, favourites, speed and voice boost move to the new files, and so do edited chapters. A file left as it was, already in the format, keeps its edited chapters too.
  - If the server's ffmpeg has no encoder for the format, the screen says so and nothing changes.
- **Edit everything (admins):** title, author, series and book number, year, narrators, genres, publisher, ASIN, description and cover (upload a JPEG, PNG, GIF or WebP image, or give a URL). Title, author and series override the folder names. Edited fields are locked, so metadata refreshes keep them.
- **Watch state.** Mark finished or unplayed, start over, or mark **listened up to here** on any chapter, without playing anything.
- **Listening history.** DogEar keeps the time listened per book and day, from the players' progress reports (seeks left out), and when books were finished.
  - **Listening stats** is a button in the library page's toolbar. It shows today, the last 7 days, this month and this year, the current and longest streak, a chart of the last 30 days, books finished per year, and this month's most listened books, in your own time zone.
  - A book you've finished more than once says so on its page ("Finished twice"). Finishing it again counts once at least half of it has been heard since the last finish, at any speed. Playing its end again, or marking it unplayed and then finished, doesn't count. Mark unplayed right after a mistaken Mark played takes that finish back. A book marked played by mistake while it is open in a player loses that finish by itself, once the player puts its place back half a minute later.
- **File changes.** With Jellyfin's *Real-time monitoring* on, new books get metadata and chapters about 90 s after Jellyfin adds them. Renaming or moving a book's folder or files keeps everyone's progress, finished state, bookmarks, favourites, speed and voice boost, edits, uploaded cover and the match picked in Identify. Jellyfin itself treats a rename as a new item and forgets all of that.
- **Audiobook libraries.** The server fixes Jellyfin's library content types, so a plugin can't add an "Audiobooks" type. Instead, the Books libraries you pick get audiobook behaviour. Each of these is a toggle:
  - Jellyfin's own Continue Listening row is hidden, while DogEar's own is on.
  - The libraries are kept out of Jellyfin's Recently Added rows, for every user and in every app: the server answers an app that asks for the latest items without them. (An app that asks for audiobooks or ebooks by name still gets them.) Books in progress stay in Jellyfin's own Continue Listening, which lists the files of a book, not the book. (Up to 0.12, DogEar put the libraries in each user's "exclude from latest" list, which took them out of both rows. It takes them out of the lists again at its first start, about 20 seconds in, and leaves alone what a user excluded themselves.)
  - Jellyfin's own audiobook views show DogEar's pages instead. Opening the library, an author or series folder, or a book or chapter page from anywhere (header, sidebar, search, links) shows DogEar's page at the same address. So Back and Forward work as everywhere else. The ⋮ menu's **Open in Jellyfin** still reaches Jellyfin's own page.
- **Metadata without logins or API keys:** Audible (its public catalog plus Audnexus), iTunes Search, Open Library and Google Books. Matching is automatic, and admins get an **Identify** screen.
- **Narrators of a book in several files.** Jellyfin keeps no people for a folder, so DogEar shows the match's narrators, or the ones its first file has when the match names none. The ones you type in the edit dialog come first.

Nothing in Jellyfin itself is changed. The server adds the player script to the web page in memory as it serves it, so it survives container rebuilds and server updates. The Android app loads the same page, so it gets the player too.

---

## Requirements

- **Jellyfin 12.0 or newer** (built against the 12.4 source). Jellyfin 12 needs plugins built for .NET 10, so DogEar won't load on 10.11.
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

- The series order comes from the book folder's name: `01 - Title`, `Book 2 - Title`, `#3 Title`, `Title, Book 4`, `1.5 - Novella`.
- A year in brackets (`Title (2021)`) is the book's year.
- `Disc 1` and `CD 2` sub-folders fold into their book.
- Chapter files are in natural filename order (`2` before `10`), or in track-tag order when the names have no numbers.

## Install

**From the plugin repository (recommended).** In Jellyfin, open Dashboard › Plugins › Manage Repositories. Add a
repository with any name and the URL
`https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`. Then install **DogEar** on the
Plugins page (under *Available*) and restart Jellyfin. It doesn't update by itself: install a newer version from
DogEar's own page there, under *Revision History*, then restart Jellyfin.

**By hand.** Download `dogear_<version>.zip` from the repository's Releases page. Unzip it into a new folder called
`DogEar_<version>` in Jellyfin's `plugins` folder, and restart Jellyfin. The `plugins` folder is in Jellyfin's
configuration folder:
- `/config/plugins` in the official Docker image
- `/config/data/plugins` in the linuxserver.io image
- `/var/lib/jellyfin/plugins` for the Debian and Ubuntu packages

If Jellyfin runs as its own user, give that user the new folder (`chown -R`).

**Dashboard › Plugins** then lists **DogEar** as Active.

## Set up

1. **Library:** open Dashboard › Libraries › (your audiobook library). Its content type must be **Books**. Under the **AudioBook** metadata and image fetchers, tick **DogEar** and move it to the top. Save, then scan.
2. **Plugin settings** (Dashboard side panel › **DogEar**): pick the Books libraries to use. Set the skip lengths, rewind on resume, the home rows and the metadata sources and region. A book keeps its match when you switch that match's source off: while the source can't be reached, the book gets no new details or covers, until you pick another match in Identify.
3. **Recommended:** turn on **Real-time monitoring** in the library's settings. DogEar's settings page shows whether it's on for each audiobook library. It works reliably on a local disk, including Docker bind mounts, and for files copied onto the server over NFS or Samba.
4. **Optional but recommended:** in Dashboard › Playback › Resume, lower **Minimum audiobook resume** to 1. Jellyfin's own resume (which other apps use) then keeps short listens too.
5. **Optional:** DogEar hides Jellyfin's own *Continue Listening* row by default, since DogEar's row replaces it (Jellyfin's lists chapter files). If you turn off **Hide Jellyfin's own "Continue Listening" row** in DogEar's settings, each user can hide that row in Settings › Home instead, to avoid a duplicate.
6. Run **Dashboard › Scheduled Tasks › DogEar: fetch metadata and chapters** once. After that it runs daily and after each library scan. It matches multi-file books (Jellyfin's own pipeline skips them), downloads covers and reads side-car chapters.
7. **DogEar: look for new books in series** runs once a day for the **New in Your Series** row. It reads one Audible listing per series someone is listening to.

## Using it

| Where | What |
|---|---|
| Home | **Continue Listening**, **Recently Added in Audiobooks**, **New in Your Series** and **Listen Again** rows, like Jellyfin's. Click or tap a cover or title for the book's page. Hover for play, mark played, favourite and the ⋮ menu. On a phone, the ▶ on the cover plays and a long-press opens the ⋮ menu. Each row's title opens the library page. ‹ › arrows on desktop. |
| Favorites tab | An **Audiobooks** row after Jellyfin's Books row, with the books you marked favourite. |
| Now-playing bar | Jellyfin's own. A tap opens Now Playing, which shows the audiobook player while a book plays. |
| Book page | Laid out like Jellyfin's item page. At the top: cover, title and author, year, length, chapters and time left, then Jellyfin's round buttons (resume, play from beginning, played, favourite, ⋮). Below: the overview with *Show more*; author, series, narrator and genres; the chapter list; bookmarks; "More from <series>"; books not in your library; and People. Each chapter shows its number, title and length, a **listened up to here** tick and a ⋮ menu. Credits chapters are marked. |
| ⋮ menu | Resume or play, play from beginning, chapters, go to series, more by the author, mark played, favourite. Admins also get Edit metadata, Identify, Combine or convert (Convert format for a one-file book) and Open in Jellyfin. |
| A chapter's ⋮ menu | Play, mark listened up to here, add a bookmark. Admins can also rename it, move its start here (while it plays) and delete it. |
| Player | Jellyfin's Now Playing layout: cover, title, chapter (tap for the list, which opens at the chapter playing), author, book progress, chapter slider, ⟲ back, ⏮ chapter, ⏯, ⏹, ⏭ chapter, ⟳ forward. Then speed, sleep timer (+5 in its last minute), bookmark, voice boost and favourite. ⋮ goes to the book, series or author; admins also get Add chapter here and Edit metadata. The chapter list is below, and Jellyfin's equalizer marks the one playing. On a phone the list opens from the bottom bar, as Jellyfin's does. |
| Up next | Jellyfin's "Up next" card, in the last seconds of a book whose series has a next book, when nothing else is queued after it: **Start now** or **Hide**. |
| Edit metadata (admins) | Jellyfin's metadata editor layout: cover (upload or URL), title, authors, series and number, year, publisher, narrators, genres, ASIN, description. |
| Settings › Library health | **Check library** lists books that need attention. Tap one to open it. |
| Back (browser, mouse, Android) | Closes the top DogEar page or menu, as Jellyfin's own pages and dialogs do. Forward reopens it. |
| Cast to device | Jellyfin's cast button in the header. On a browser or the Android app with DogEar, Now Playing is DogEar's player for the book playing there, with the device's name under the author. Pick your own device again to stop controlling it. |
| Android notification and lock screen | Play and pause as usual. Next and previous skip chapters in a single-file book. In a book with chapters inside its files, they show the chapter playing (with the book as album) and its position, and a seek moves within it. This needs the Player settings' chapter switch on, as it is by default. |
| Jellyfin playlists | Add books or chapter files to normal playlists. When a book starts from 0, the server resumes it at your saved position. |

Card and text size are in Dashboard › Plugins › DogEar › **Card size** and **Text size**. Both default to **Same as
Jellyfin**. Card size's Medium, Large and Extra large make DogEar's cards bigger; Text size's Large and Extra large make its text bigger. To fine-tune, first
pick a size other than Same as Jellyfin, since nothing scales otherwise. Then override it in Custom CSS with
`:root { --abp-card-scale: 1.4 !important; --abp-text-scale: 1.2 !important; }`. DogEar writes the size on the page
itself, so a rule without `!important` loses to it.

Colours, fonts and layout come from Jellyfin and your theme. DogEar's screens use Jellyfin's own components, so a theme
or Custom CSS that restyles Jellyfin restyles them too.

## Compatibility and limits

- **Clients.** The player appears in the web client, the official Android app and Jellyfin Desktop. Native apps such as Android TV, Finamp and Swiftfin don't load web pages. They still get exact progress tracking, and server-side auto-resume if the app accepts remote control.
- **Future updates.** DogEar uses only public plugin interfaces, and leaves resolving AudioBook items to Jellyfin's core.
  - Its web script reads jellyfin-web only through stable hooks: the player interface its plugins implement, `ApiClient`, the plugin list in `config.json`, the hash routes, and the classes of the components it builds its screens from.
  - Jellyfin loads some of those components' styles only on demand, so DogEar carries copies (`jellyfin-fallback.css`), generated from jellyfin-web's source. It loads them only where Jellyfin's own would be, and Jellyfin's own always win once loaded. After a jellyfin-web update, run `node DogEar/tools/jellyfin-css.js <jellyfin-web>` at the repository root to make the copies again, and rebuild.
  - A new **major** Jellyfin version (13.x) will need a rebuild, like every plugin.
- **Playback** goes through DogEar's own audio player inside jellyfin-web.
  - The server adds the player to jellyfin-web's `config.json` as it sends it, so jellyfin-web loads it like one of its own. Nothing on disk changes. A page opened while Jellyfin still starts waits for DogEar's scripts until Jellyfin is ready (30 s at most), instead of opening without them.
  - It plays audiobooks only; music and video stay with Jellyfin's players. jellyfin-web still keeps the queue, reports progress, and runs the now-playing bar, the lock screen and the Android notification.
  - Because DogEar's player owns the audio, the position it reports is exact, in direct play and in a transcode. It also keeps the book's speed across files, and does smart rewind however you resume.
  - In Jellyfin Desktop, DogEar asks the server only for formats the app's browser can play. The official Windows and macOS builds have no AAC, so AAC books are transcoded.
  - After a lost connection, a file that played directly is loaded again as it is, also for a user who may not play audio that needs converting (Jellyfin's user setting). jellyfin-web's own retry always asks for a conversion: DogEar leaves the file to it only at the third try in a row that reached the server, and it is then converted from there until that file ends. The trying ends before the 5 minutes when three tries in a row reached the server and the stream still failed. A stream that comes back and breaks off again within a minute, with nothing pressed in between, counts as the same break: its tries go on, and its 5 minutes count the time without sound. In a SyncPlay group DogEar tries nothing: Jellyfin's own handling stands, which stops the book with its error at the third failure. When the connection was away for under 35 seconds and this device's own report of where it stopped reaches the server before the player's question, the book goes on here, wherever it was played meanwhile: the server takes the new place of a device it heard that lately for the newest. A connection that goes silent without closing gives the player no error: after 15 seconds with no data and no sound, DogEar takes it for a lost one. A converted stream that is just starting gets a minute, as the server can be slow to begin.
  - If jellyfin-web leaves the player out (as seen in the Android app), the player adds itself. If even that fails, books play in Jellyfin's own player, which DogEar's pages can't follow. Either way, the device writes the reason to Jellyfin's log (**DogEar diagnostics**).
- **The page reacts to events, not a clock.** It acts on what the player and Jellyfin report (play, pause, a seek, the end of a file), plus one timer for the next moment that matters, such as the next chapter or the sleep timer. A seek takes effect at once, so credits skipping, up next and the sleep timer follow it. A page in the background runs no timer each second, and catches up when it shows again.
- **Jellyfin's own playback bugs** that reach books are fixed in DogEar's player, and one on the server, so DogEar works the same with or without the **Web Client Fixes** plugin.
  - In the Android app, pause, seek and stop answer at once, and sound comes back after a call or a video. A book started from another device starts at your next tap if Android blocks it.
  - Everywhere, Stop always stops the book, even while a file is loading or between two files.
  - LG's remote Pause key works, and KDE Plasma's media controls keep Next and Previous.
  - On the server, for every app: when a transcoded item ends and a book follows, or the other way round, the next item keeps showing as playing on the dashboard and on other devices. Jellyfin alone shows nothing there until the next progress report, up to about 10 seconds later.
- **Cast to device** uses Jellyfin's own session commands.
  - Each action goes to DogEar on the other device, which carries it out and reports back. Between reports, the position moves on at the book's speed.
  - Nothing is sent on a timer, so the playing device's screensaver can still start.
  - A phone that was locked, or lost its connection, asks the playing device how things stand once it is back.
  - With several Jellyfin tabs open on a device, an action reaches the tab the book plays in.
  - A device plays what it is asked to play itself, also while it controls another one: it lets that one go first. When you pick a device that controls this one, that one lets go.
  - Both devices must be signed in as the same user.
  - A browser may need one tap before it plays sound, as with Jellyfin's own remote control. Voice boost can be switched remotely only after it has been turned on once on that device.
- **An uploaded cover is sent once.** The edit dialog sends the file itself with the browser's `fetch`, as Jellyfin's `ApiClient` can't send a file. So it has none of `ApiClient`'s handling of a failed request: no second try on the server's other address, and no sign-in page when the session has ended. When the upload fails the dialog says the cover wasn't saved and stays open, with the file still picked: press Save again.
- **Troubleshooting.** If a book doesn't start within a few seconds, DogEar tries once more. If that fails too, or the audio element reports an error, the device sends its recent playback events to Jellyfin's log. They appear as a warning starting with **DogEar diagnostics** (Dashboard › Logs). A device sends at most one report every two minutes, and the server takes at most one a minute per device. A start, stop or seek that takes more than 3 seconds to reach the player is reported the same way. Send that entry, with the time it happened.

## Renames, moves and new files

Jellyfin builds item ids from file paths, so a renamed or moved book becomes a new item. DogEar finds the
book again and moves its data across:
- the listening position and finished state, also written back into Jellyfin's own watched state for the new items
- bookmarks
- who has the book as a favourite
- its speed, voice boost and listening history
- edits, edited chapters and uploaded covers
- the match picked in Identify: its details and its cover, under your edits and your own cover. One picked in 0.12.0.0 or
  earlier isn't in DogEar's record yet: pick it once more to have it follow. A book matched by itself is matched anew, so
  putting a wrong folder name right gives it the right match. So is one whose files you replaced by another recording's,
  under other names

It knows a book by all its files together: most of them have the size they had, or all of them the length they had. So
a book can get a new name and new tags at once, lose a file, or be one of two copies. It also works for changes made
while Jellyfin is off. A book is looked for among those that came within a day of its going.

When it is unclear which book is the old one, DogEar leaves the data alone rather than guess. That is so for a book whose
files are all equally long, when its folder's name and the tags of most files change before one scan: do one, scan the
library, then do the other. A renamed book whose files Jellyfin hasn't read yet gets its data once they are, a minute or
two after the scan as a rule. Until then an edit, a cover or a match for it is refused, with a message: its earlier ones
would be lost.

It also works inside a book. Put an intro first and renumber the files, and each place, finished mark and bookmark stays
with its own file. Files of the same size can't be told apart: their places stay with the file name. Move some of a book's files to a folder of their own, and the
bookmarks in them go along; the book's speed, history and edits stay where they were.

Covers set from a URL are downloaded again. Uploaded covers are restored from a copy kept in DogEar's data folder.

## Upgrading

Installed from the repository, Jellyfin offers new versions in its catalog. Installed by hand: stop Jellyfin, delete
the old `DogEar_<version>` folder, unzip the new version into a new one, and start Jellyfin. Progress and settings are
kept, in `plugins/configurations/`.

Installing an older version over a newer one makes Jellyfin 12.4 load both copies at its next start. The newer copy
stands aside (the server log says so), and the older one runs with your settings and progress as they were. At the
start after that, Jellyfin deletes the older copy and runs the newer one alone. To keep the older version instead,
stop Jellyfin and delete the newer copy's folder (the log names it) before you start it again. The dashboard lists
and uninstalls only the copy that runs.

## Files and data

- Progress and bookmarks: `<config>/plugins/configurations/Audiobooks/progress.json`. It also holds the speed and voice boost per book, and each user's default speed, last sleep timer and bedtime hour, so every device plays a book the same way. With each place it keeps what changed it last: the device (its id in Jellyfin, or a hash of a long one), which of that device's pages, and when. By that, a device left paused in a book doesn't put its old place back after a restart of the server. Places saved by 0.12.0.0 or earlier have none of it until the book is next played, and those versions still read the file.
- Edits (chapter edits included), matches picked in Identify and cover copies: `overrides.json` and `covers/` in the same folder. An edit names its cover's copy by file name, so both can move with Jellyfin's data folder (0.11.0.0 and earlier wrote the whole path, which is still read, by its file name). When a book is renamed, moved or converted, or its library is removed and added again, Jellyfin makes its item again, and DogEar puts the match, the edit over it and the cover (your own, else the match's, from its address) back on it once Jellyfin has read the new item; when Jellyfin or the cover's address can't be reached just then, it tries again after a minute, at each later change in the library and after a restart, for up to 7 days. A match, an edit or a cover saved while Jellyfin scans the library, or refreshes a folder the book is in, is put on the item again once that is done, as Jellyfin may save the item as it was over it; DogEar's pages show the match or the edit meanwhile.
- The match's narrators, for a book in several files: with the book's folder in Jellyfin's database, beside the match's ids (`AudiobooksNarrators`).
- Listening history: `listening.json` in the same folder, per user. It holds the seconds listened per hour and book (kept 400 days), and when books were finished (kept), with how much of a finished book was heard since. It follows renames like progress does.
- New in your series: `new-in-series.json` in the same folder. For each series someone has started, it holds the places Audible listed and the books found new.
- `scan-state.json` in the same folder: books no source could match, and files already checked for chapters, so scans don't repeat the work. An unmatched book is searched again after 7 days (at the scheduled task's next run, within a day, or after a restart, when a source couldn't be reached), at once when you change its title or author, at the next library scan or daily run once you change the metadata sources, the region or the match threshold, and whenever you run the scheduled task with "overwrite" on. Each run of the scheduled task drops books and files no longer in the library. Delete the file to forget all of it.
- `combine-pending.json` in the same folder: progress, bookmarks, favourites and chapter edits waiting to move to a newly combined or converted book, with the description, genres and narrators a combined one showed, until Jellyfin adds all its new files. That usually takes a few seconds; entries expire after 30 days.
- The original files of a combined or converted book: `<book folder>/.audiobooks-originals/`, keeping their subfolders. An empty `.ignore` file there makes Jellyfin skip the folder.
- The library page's folded groups: the browser's local storage.
- Settings: `<config>/plugins/configurations/Jellyfin.Plugin.DogEar.xml`. Beside what the settings page shows, the file holds two records DogEar keeps itself: the libraries versions up to 0.12 put in each user's "exclude from latest" list (`ExcludedForUsers`; empty once DogEar has taken them out), and every Books library it last saw with its folders (`KnownLibraries`). Jellyfin gives a renamed library a new id, and DogEar tells by its folders that it is the same one, so the libraries you picked stay picked. A library renamed before DogEar first recorded it, or given other folders in the same change, isn't recognised, nor is one whose name or folder holds a character the file can't store (a control character): the settings page shows it as "Library Not Found", and you tick the library again under its new name.
- To uninstall, delete the plugin folder and restart.

## Build from source

```
dotnet build Jellyfin.Plugin.DogEar/Jellyfin.Plugin.DogEar.csproj -c Release
```

This uses the `Jellyfin.Controller` and `Jellyfin.Model` 12.x NuGet packages, and Node.js (18.14 or later), which
strips the scripts' comments as they are embedded (the repository's `tools/strip.js`). Any compiler or analyzer warning
fails the build, an unused `using` included, as for every plugin in the repository (its `Directory.Build.targets`).
`-p:TreatWarningsAsErrors=false` builds past one, such as a new warning from a newer SDK, until it is fixed. To build
offline against a Jellyfin install:

```
dotnet build ... -c Release -p:JellyfinRefDir=/path/to/jellyfin
```

That path is the folder holding `MediaBrowser.Controller.dll`, given as an absolute path (each project would read a
relative one from its own folder). In the official container it is `/jellyfin`. Copy only `Jellyfin.Plugin.DogEar.dll`
into the plugin folder, or take the zip that `./build.sh --plugin DogEar` writes to `artifacts/` (the DLL and its
`meta.json`).

From the repository root, `./build.sh --plugin DogEar` builds and tests DogEar alone and writes its release zip to
`artifacts/`. `./build.sh` does the same for every plugin.

### Tests

Build the plugin in Release first. The .NET tests take the same `-p:JellyfinRefDir=...` switch, or use NuGet without
it.
- `tests/Harness`: parsing, resume maths, chapter files and matching. It also runs live HTTP tests of the page injection and of the scripts and styles as DogEar sends them, with the scripts' size budgets. Run it from its own folder: `cd tests/Harness && dotnet run -c Release`.
- `tests/Integration`: the book index, resume and auto-resume, credits, next book, smart rewind, the health report, the series listing and metadata fallbacks, against Jellyfin's entities. It also runs real ffmpeg combines and conversions to each format, putting everything back when one fails, and a missing encoder. Run `cd tests/Integration && dotnet run -c Release`.
- `tests/Combining`: what real ffmpeg makes of real sound files, several at once: books in mixed formats, files that are damaged or state no length, and channels of every kind. It shares `Fake.cs` and `Sound.cs` with `tests/Integration`. Run `cd tests/Combining && dotnet run -c Release`.
- `tests/js`: the scripts in a simulated jellyfin-web page. Run `npm ci` at the repository root, then `node tests/js/<suite>.test.js`. `player.test.js` tests the player (`player.js`), `audiobooks.test.js` the page script (`audiobooks.js`) on it, and `page.test.js` the settings page. The repository's `tools/checks.js` counts the three suites' checks and ends their runs, and its `tools/fake-jellyfin.js` fakes the browser's media elements and jellyfin-web's playbackManager for the first two; a test in which a song or a video plays puts Jellyfin's own players beside DogEar's (`own-players.js`), its audio player with its 0.6 s fade-out.
- `tools/live-player.js`: the player in a real Jellyfin, through the scripts the server injects. Run it at the repository root, inside the build lock that `tools/live-server.sh` needs: `flock -o "$(tools/lock-path.sh)" bash -c 'trap "./tools/live-server.sh stop" EXIT; JELLYFIN_LIVE_PLUGINS=DogEar ./tools/live-server.sh && ./tools/live-media.py --sets books,music && node DogEar/tools/live-player.js'`. `live-media.py` makes the books it plays, and the songs of its last step. It checks:
  - direct play across files, speed, smart rewind, the sleep fade, voice boost, stop, a transcode, and Jellyfin Desktop's device profile
  - the book's end, and a leftover player after a video (`jellyfin-web #8900`, on a page whose first play was the book): let go before the next play, and at the stop jellyfin-web makes for a video in a stand-in for the Android app's own player
  - a book queued after a book: at the end of its last file, at its skipped end credits, and through a start of DogEar's in the book's other file
  - a Stop between two files, and a Stop while a file loads (after Next, with its PlaybackInfo held)
  - a video picked while a book plays, for Jellyfin's own video player. Either the server refuses it (the bar goes, and comes back with the next book), or it is stopped as it loads (naming no player, or DogEar's).
  - a Stop or a Pause while a book's file comes (its PlaybackInfo or its file held), from idle or after a song in Jellyfin's own player: the Stop stops the book and the next play works, the Pause has it start paused; and a song's own move to its next song while a book loads keeps its Stop

### Budgets for the device scripts

Every device that opens Jellyfin runs both scripts on every page load, whether or not it plays a book. Three guards
keep them cheap.
- **Size.** DogEar sends its scripts without their comments (the opening `/* */` block when nothing but comments follows its `*/`, `//` comments, blank lines and the white space around each line go; every other line break stays), about half as much for a device to download: the build strips them (`tools/strip.js`). It compresses its scripts and styles itself, at the smallest size: Brotli for a device that takes it, else gzip. Each is compressed once, in the background as the server starts (or when it is first asked for, if that comes sooner), then kept in memory. This also holds over HTTPS, where Jellyfin's own response compression leaves a plugin's answers whole (it compresses only jellyfin-web's files there). Where Jellyfin does compress, at its fastest setting, the scripts came out half as large again. `tests/Harness` fails when a script, as DogEar sends it (stripped, then Brotli), passes its budget: `audiobooks.js` 64 KB and `player.js` 16 KB (48 KB and 11 KB when first sent stripped, for 0.9.8.0, with budgets of 56 KB and 14 KB; `audiobooks.js`'s was raised to 60 KB on 2026-12-19 for the fixes of Wave 2 of the bug-fixing plan and to 64 KB on 2026-12-26 for the rule that the newest start wins, `player.js`'s to 15 KB on 2026-12-24 for starts that come late and to 16 KB on 2026-12-26 for the same rule; with their comments they were 76 KB and 24 KB). Every build prints both, and `tools/check-served.js` checks in every build that runs the tests that a stripped script is the same code (the same tokens, with line breaks in the same places). A device's debugger shows the script as sent, so its line numbers aren't the source's. Browsers ask for Brotli only over HTTPS, so over plain HTTP they get gzip, about a fifth larger.
- **Wraps.** `audiobooks.test.js` fails when the shared functions the scripts wrap change from its list, or when a script wraps one twice. The list: jellyfin-web's playbackManager, `Events` and router, its ApiClient's `stopActiveEncodings`, its two settings for the audio quality, the page's history, the lock screen's media session, the Android app's notification and back button, and the now-playing bar's slider.
- **Start-up.** The repository's `tools/live-start.js` times each script's start in a real Jellyfin, as a computer's browser and as the Android app, with the CPU slowed four times to stand in for a phone. It fails when the median takes more than the script's budget: 100 ms on first visits and 20 ms on reloads for `audiobooks.js`, 15 ms and 5 ms for `player.js`. `player.js`'s own run leaves out most of its code: jellyfin-web makes the player later, as it loads its plugins, on every page load, so `tools/live-start-player.js` times that too, and a load where it takes over 50 ms fails. In the cloud container, `audiobooks.js`'s medians were 22-49 ms and 5-7 ms (0.9.5), `player.js`'s 0.4-3.3 ms and 0.7-1 ms, (0.13.0.0), and single makings of the player took 0.2-7.4 ms (seen with the limit set to 0, which prints each). Run it at the repository root, with the live server running, inside the build lock as above: `node tools/live-start.js --plugin DogEar --script Audiobooks/Client/audiobooks.js --budget 100,20 --android`, and for `player.js`: `node tools/live-start.js --plugin DogEar --script Audiobooks/Client/player.js --budget 15,5 --android --init-module DogEar/tools/live-start-player.js`.

## REST API (all under `/Audiobooks`, normal user auth)

A Jellyfin API key belongs to no user, so what needs one answers it with 401.

Books and progress:
- `GET Books?libraryId&author&series&search&filter=inprogress|unplayed|finished|favorites&people=true`. `people` adds narrators.
- `GET Home?limit`: the home rows (`ContinueListening`, `RecentlyAdded`, `NewInSeries`, `ListenAgain`).
- `GET Books/{id}`: chapters carry `IsCredits`; also `NextBook` and `TimesFinished`.
- `GET Resolve/{anyItemId}`, `GET Locate/{anyItemId}`.
- `GET Series/Missing?series&author`: `IsNew` marks books found new.
- `GET Stats?timeZone&offset`: the user's listening stats, counted in the IANA time zone given, or else the UTC offset in minutes (east positive).
- `POST Books/{id}/Position {BookPositionTicks}`: listened up to here, without playing. 503 when Jellyfin couldn't take back a later file's played mark.
- `POST Books/{id}/Finished?played`. `played=true` means the player reached the end, so it counts as a listen.
- `DELETE Books/{id}/Progress?ifFinished=` (`ifFinished=true`: not a book started again since).
- `POST Books/{id}/Bookmarks` (at most 1,000 per book: 409 when full), `DELETE Books/{id}/Bookmarks/{bookmarkId}`.
- `POST Books/{id}/Settings {Speed, DefaultSpeed, Boost, SleepTimer, BedtimeHour}`. Each is optional. Speeds are 0.25–4. `SleepTimer` is minutes up to 720, or `chapter`. `BedtimeHour` is 0–23, or -1 for off. The last two are the user's, for every book.

Playback:
- `POST Books/{id}/Play?chapterIndex&fileId&positionTicks|bookPositionTicks|fromStart&sessionId&deliver&pressed`: starts the book on the calling device, or on another of your sessions, and returns the play plan. With `deliver=false` it returns only the plan, for a page that starts DogEar's player itself. `pressed=true` says that Next or Previous came to that chapter, not a pick: another file's first 10 seconds aren't the book's place then. A chapter that starts further into its file is the place at once. `fileId` and `positionTicks` say where a chapter is (its `ItemId` and `StartTicks`), and count before `chapterIndex`: the chapters can have been edited since the caller read them. They also count before `bookPositionTicks`, where a file Jellyfin hasn't measured has no place of its own; that then counts only when the book no longer has the file or the place in it. Without it, `Error` is `chapters-changed` when the book has no such place or number any more. With `pressed`, a file the book doesn't have leaves `chapterIndex` to count.
- `POST Picked/{itemId}?sessionId&from&playing&page`: the listener picked this item in Jellyfin's own lists or queue, to play on this device, or on the one of your session `sessionId`, which it controls, starting `from` there (ticks): a file of a book, or a disc's folder in it, is the book's place as it starts. `playing=true`: a place was picked in the file that plays there already, which only moves to it (no `from`), in the tab `page` (as for `Elsewhere`, below). Nothing for an item of no book.
- `GET Books/{id}/Elsewhere?pausedMs&page`: whether another device's play, or a change by hand, moved the book's place while the calling device's player sat paused for that long (`Moved`), and left a place to go on from. With `page` (the page the player is in, as its plays name it: `dogear-<page>-<n>`), a play in another tab of the same device counts too. The page asks it at Play after a long pause, before each try to bring back a stream that broke off, and at the end of each file.
- `POST Control {Command, PositionTicks}`: any of Jellyfin's `PlaystateCommand` values (Seek, Stop, Pause, Unpause, PlayPause, NextTrack, PreviousTrack, Rewind, FastForward), sent to the calling device's session.
- `POST Diagnostics {Reason, UserAgent, Events}`: a device's playback report for the server log, at most one a minute per device (429).
- `GET Client/player.js`, `Client/audiobooks.js`, `Client/audiobooks.css`, `Client/jellyfin-fallback.css`: the device scripts and styles. They need no sign-in, because the page loads them before one. `GET Client/Config`: the settings the page needs.

Admin (a change to a book that may be a renamed one, whose files are still being read, is refused with a 503 and its `Message`):
- `GET|POST Books/{id}/Edit`: the edit form's fields, and saving them.
- `POST Books/{id}/Image`: a cover, sent as the bytes of a JPEG, PNG, GIF or WebP image (anything else is refused with a 400, one over 25 MB with a 413; the Content-Type isn't read). `POST Books/{id}/ImageUrl {Url}`: a cover from an address, of any kind browsers show (anything else, whatever its label, is refused with a 400).
- `POST Books/{id}/Chapters {Chapters: [{FileIndex, StartTicks, Title}], From}`: the whole list. `From` (optional) is the list it was edited from: refused when the book's chapters have changed since. 400, with the reason, when it can't be saved.
- `GET Books/{id}/Metadata/Search?title&author`, `POST Books/{id}/Metadata/Apply {Source, Id}`.
- `GET Health`.
- `GET Books/{id}/Combine`: the job's state and progress, the `CannotCombine` and `CannotConvert` reasons, the files' `Codecs`, the format they can be joined into at once, with no re-encoding or measuring (`JoinsInto`), and the originals kept.
- `POST Books/{id}/Combine {OneFile, Format: aac|opus|mp3}`. With no body: one file, in AAC. 400, with the reason, when it can't start.
- `DELETE Books/{id}/Originals`.
