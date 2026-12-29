using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;
using AudioBook = MediaBrowser.Controller.Entities.AudioBook;
using BaseItem = MediaBrowser.Controller.Entities.BaseItem;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Carrying everyone's position, finished state, bookmarks and favourite mark from a book's old files to its new ones (one
/// combined file, or each file converted), and, for files converted each on their own, the played marks Jellyfin had on them.
/// They are recorded as places in the book before the files move (combine-pending.json, so a restart in between loses
/// nothing) and applied when the index first holds a book of exactly the new files, each with its length known: a place
/// goes to the new file it falls in, as a book is as long in any format.
/// </summary>
public sealed partial class M4bCombiner
{
    private readonly object _pendingLock = new();

    // A change to _pending not on disk: see SavePending.
    private bool _pendingUnsaved;

    // Said with a done job's message when the new files weren't listed at once (MoveNowAsync).
    private const string LaterMessage = " Jellyfin hasn't listed the change yet: the book can be played again once it has, usually in a few minutes.";

    // The earlier migrations of the same files that this one replaces go with it (Replaced), saved in the same write:
    // an undo, by the job or at the next start, puts them back (ForgetMigration). <paramref name="id"/> is on the job's
    // record before this: an undo forgets that migration only, never an earlier one with the same new files.
    // <paramref name="startOf"/> says where each old file starts in the new ones: by the book's lengths or the measured
    // ones (MeasuredFiles). <paramref name="firstFile"/>: BookService.FirstFileNarrators.
    private void RecordMigration(Book book, IReadOnlyList<string> newPaths, Guid id, Func<int, long> startOf, (string? Match, string[] Narrators) firstFile)
    {
        var m = new PendingMigration
        {
            Id = id,
            NewPath = newPaths[0],
            NewPaths = newPaths.ToList(),
            OldBookId = book.Id,
            OldFileIds = book.Files.Select(f => f.Id).ToList(),
            OldKeys = book.FileKeys(),
            OldStarts = Enumerable.Range(0, book.Files.Count).Select(startOf).ToList(),
            FileMatch = firstFile.Match,
            FileNarrators = newPaths.Count == 1 ? firstFile.Narrators : Array.Empty<string>()
        };
        NoteMatch(m, book, book.Representative);
        var indexOnly = false;
        foreach (var user in _users.GetUsers())
        {
            var inputs = _books.FileInputs(book, user);
            var rp = ResumeCalculator.Calculate(inputs);
            for (var i = 0; i < inputs.Count; i++)
            {
                ResumeCalculator.Effective(inputs[i], out var pos, out var finished, out var time);
                if (inputs[i].TrackedUpdatedUtc is null && time is { } heard)
                {
                    m.JellyfinOnly.Add(new PendingFile { UserId = user.Id, FileIndex = i, PositionTicks = pos, Finished = finished, HeardUtc = heard });
                }
            }

            RecordPlace(m, user.Id, rp, startOf);

            if (_books.IsFavoriteToRecord(user, book, ref indexOnly))
            {
                m.Favorites.Add(user.Id);
            }

            foreach (var b in _store.GetBookmarks(user.Id, book.Id))
            {
                m.Bookmarks.Add(new PendingBookmark { UserId = user.Id, BookPositionTicks = startOf(b.FileIndex) + b.PositionTicks, Note = b.Note, CreatedUtc = b.CreatedUtc, Id = b.Id });
            }

            // Jellyfin's played marks, for files converted each on their own: each is a new item with none, so
            // Jellyfin's clients and filters would show it unplayed. Only what was there is recorded: nothing is marked
            // that the listener hadn't marked. A combined file's finished state follows its place.
            if (newPaths.Count == book.Files.Count)
            {
                foreach (var (index, count, when) in _books.PlayedMarks(book, user, ref indexOnly))
                {
                    m.Played.Add(new PendingPlayed { UserId = user.Id, FileIndex = index, PlayCount = count, LastPlayedUtc = when });
                }
            }
        }

        lock (_pendingLock)
        {
            var replaced = _pending.Where(p => p.Paths.Any(newPaths.Contains)).ToList();
            m.Replaced = replaced;
            _pending.RemoveAll(replaced.Contains);
            _pending.Add(m);
            if (!SavePending())
            {
                // Before any file moves: a migration only in memory is lost at a restart, and everyone's places with it.
                // The list goes back as it was, the migrations this one replaced included.
                _pending.Remove(m);
                _pending.AddRange(replaced);
                throw new InvalidOperationException("DogEar couldn't save everyone's places for the new files (see the server log), so nothing was changed.");
            }
        }
    }

    // The match as it is once the files have moved: one saved since it was recorded isn't lost, and one saved after this finds
    // the files being changed (EditController.ApplyMetadataAsync).
    private void RecordMatchAgain(Book book, Guid id)
    {
        try
        {
            var item = _books.SavedItem(book.Representative.Id);
            lock (_pendingLock)
            {
                if (item is not null && _pending.Find(m => m.Id == id) is { } recorded)
                {
                    NoteMatch(recorded, book, item);
                    SavePending();
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't read the match of '{Title}' again: its new files get the one it had just before", book.Title);
        }
    }

    // What the book's item says of its match, description, genres and narrators now, and what its files give besides. Their
    // people too, of the first file: a match picked or an edit in Jellyfin changes a one-file book's, and Jellyfin's own editor
    // or a refresh any file's. Those read as the job started stay when Jellyfin can't be asked.
    private void NoteMatch(PendingMigration m, Book book, BaseItem item)
    {
        m.Match = BookMetadataService.IdsOf(item);
        if (m.Paths.Count == 1)
        {
            (m.Overview, m.Genres) = _books.OwnDetails(book, item);
            (m.FileOverview, m.FileGenres) = BookService.FilesDetails(book);
            m.MatchNarrators = BookMetadataService.NarratorsOn(item);
        }

        if (m.Paths.Count > 1 && !item.SupportsPeople)
        {
            return;
        }

        try
        {
            var narrators = _books.FirstFileNarrators(book).Narrators;
            if ((item.SupportsPeople ? item : _books.SavedItem(book.Files[0].Id)) is { } first) // null: taken out by a scan, its people too
            {
                (m.FileNarrators, m.FileMatch) = (narrators, first.GetProviderId(ProviderKeys.Match));
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't read the narrators of '{Title}' again: its new file gets the ones it had as the job started", book.Title);
        }
    }

    // A new file is a new item to Jellyfin, without the ids of the match its book had: looked up by its title, it could get
    // the edition an admin replaced in Identify, or none (dogear-bug-match-forgotten-by-convert). It gets them as it is
    // listed, saved (FolderListing.Added). Runs for every item Jellyfin adds, and almost always nothing is pending.
    private void KeepMatch(object? sender, ItemChangeEventArgs e)
    {
        if (_pending.Count == 0 || e.Item is not AudioBook { Path: { } path } item || item.HasProviderId(ProviderKeys.Match))
        {
            return;
        }

        Dictionary<string, string>? match;
        lock (_pendingLock)
        {
            match = _pending.FindLast(m => m.Match.Count > 0 && m.Paths.Contains(path))?.Match;
        }

        if (match is not null)
        {
            foreach (var (name, id) in match)
            {
                item.SetProviderId(name, id);
            }

            // Waited for: Jellyfin goes on to look the item up as this returns, and logs what is thrown.
            item.UpdateToRepositoryAsync(ItemUpdateType.MetadataEdit, CancellationToken.None).GetAwaiter().GetResult();
        }
    }

    // When it was heard isn't known for a book Jellyfin marks played without a date: recorded as not known, not as now,
    // which would make it the listener's latest activity once applied.
    private static void RecordPlace(PendingMigration m, Guid userId, ResumePoint place, Func<int, long> startOf)
    {
        if (place.IsStarted)
        {
            m.Positions.Add(new PendingPosition { UserId = userId, BookPositionTicks = startOf(place.FileIndex) + place.PositionTicks, Finished = place.IsFinished, LastActivityUtc = place.LastActivityUtc ?? ResumeCalculator.PlayedWithoutDate });
        }
    }

    // A change that failed after recording its migration: there will be no new files to move anything to. The earlier
    // migrations it replaced go back: their files are as they were.
    // A record written before migrations had an Id names none (empty): it forgets the migration to exactly its new
    // files, as before. That can't tell its own from an earlier one to the same files when the server was killed
    // before the new one was saved: a case left from releases without the Id, gone once their records are.
    private void ForgetMigration(Guid id, IReadOnlyList<string> newPaths)
    {
        lock (_pendingLock)
        {
            var forgotten = _pending.Where(p => id == Guid.Empty ? p.Paths.SequenceEqual(newPaths) : p.Id == id).ToList();
            if (forgotten.Count > 0)
            {
                _pending.RemoveAll(forgotten.Contains);
                _pending.AddRange(forgotten.SelectMany(p => p.Replaced));
                SavePending();
            }
        }
    }

    // A cleanup that waited for its drive first (StuckJob): the scan that finds the drive back rebuilds the index, and a
    // change the cleanup undoes takes its migration with it.
    private void OnRebuilt(object? sender, EventArgs e)
    {
        _ = Stuck();
        _ = ApplyPendingAsync(_index.GetBooks());
    }

    // The end of a job: Jellyfin lists the new files now, and everyone's places move to them, before the job says it is done.
    // Never throws, as the files have changed: when they aren't listed, or a move fails, Jellyfin is told of the folder, and
    // the places move after its scan. Returns whether they have moved.
    private async Task<bool> MoveNowAsync(Book book, RunningJob job, CancellationToken ct)
    {
        await _books.KeepChaptersAsync(book, () =>
            _index.KeepWhileAsync(book, () => _listing.ListAsync(job.Folder, job.NewPaths, ct))).ConfigureAwait(false);
        try
        {
            await ApplyPendingAsync(_index.GetBooks()).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't move everyone's places to the new files of {Folder} at once", job.Folder);
        }

        lock (_pendingLock)
        {
            if (_pending.All(m => m.Id != job.Migration))
            {
                return true;
            }
        }

        _listing.Report(job.Folder, job.NewPaths);
        return false;
    }

    // At a start, Jellyfin is told of the new files that weren't listed yet as the server stopped: what it was told before
    // was lost with that, and it would find them at its next library scan, hours away.
    private void ReportPending()
    {
        List<IGrouping<string, string>> folders;
        lock (_pendingLock)
        {
            folders = _pending.SelectMany(m => m.Paths).Distinct().GroupBy(p => Path.GetDirectoryName(p) ?? string.Empty).ToList();
        }

        folders.Where(f => Directory.Exists(f.Key)).ToList().ForEach(f => _listing.Report(f.Key, f.ToList()));
    }

    /// <summary>
    /// Moves progress and bookmarks to new files that are now in the library. Not while DogEar holds its work
    /// (Storage.DataHold): the hold's end reads the index, whose rebuild runs it.
    /// </summary>
    public async Task<int> ApplyPendingAsync(IEnumerable<Book> books)
    {
        if (Storage.DataHold.Held)
        {
            return 0;
        }

        List<PendingMigration> todo;
        lock (_pendingLock)
        {
            if (_pending.RemoveAll(p => DateTime.UtcNow - p.CreatedUtc > TimeSpan.FromDays(30)) > 0 || _pendingUnsaved)
            {
                SavePending();
            }

            todo = _pending.ToList();
        }

        if (todo.Count == 0)
        {
            return 0;
        }

        var wanted = todo.SelectMany(m => m.Paths).ToHashSet(StringComparer.Ordinal);
        var byPath = new Dictionary<string, Book>(StringComparer.Ordinal);
        foreach (var b in books)
        {
            foreach (var f in b.Files.Where(f => !string.IsNullOrEmpty(f.Path) && wanted.Contains(f.Path)))
            {
                byPath.TryAdd(f.Path, b);
            }
        }

        var applied = 0;
        foreach (var m in todo)
        {
            var paths = m.Paths;
            if (byPath.TryGetValue(paths[0], out var book) && book.Files.Count == paths.Count
                && paths.All(p => byPath.TryGetValue(p, out var other) && other == book) && book.Files.All(f => (f.RunTimeTicks ?? 0) > 0))
            {
                if (await ApplyAsync(m, book).ConfigureAwait(false))
                {
                    applied++;
                }
            }
        }

        if (applied > 0)
        {
            _index.GetBooks(); // built again when edits moved (MoveEdits), now that what moved is off the record on file
        }

        return applied;
    }

    // The migration stays on file until everything has moved, so a server stopped part way, or a failure, leaves it for
    // the next start or rebuild. Every step may run twice, what was moved from the record leaving it (MoveEach). Whether it
    // was applied: one that another rebuild applies now is waited for, as a job says it is done only then (MoveNowAsync).
    private Task<bool> ApplyAsync(PendingMigration m, Book book)
    {
        lock (_pendingLock)
        {
            return _pending.Contains(m) ? m.Applying ??= Task.Run(() => Move(m, book)) : Task.FromResult(false);
        }
    }

    private bool Move(PendingMigration m, Book book)
    {
        var moved = false;
        try
        {
            MoveToNewFiles(m, book);
            moved = true;
            _logger.LogInformation("DogEar: moved progress and bookmarks of '{Title}' to its new files", book.Title);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "DogEar couldn't move everyone's progress and bookmarks of '{Title}' to its new files: tried again after the next library scan", book.Title);
        }

        lock (_pendingLock)
        {
            m.Applying = null;
            if (moved)
            {
                _pending.Remove(m);
            }

            SavePending();
        }

        return moved;
    }

    // Each recorded entry leaves the list once moved: a later run doesn't undo what its listener did since. A record's
    // lists are changed under _pendingLock only: OnFavoriteSaved changes one too, and SavePending reads them.
    private void MoveEach<T>(ICollection<T> left, Action<T> move)
    {
        List<T> todo;
        lock (_pendingLock)
        {
            todo = left.ToList();
        }

        foreach (var entry in todo)
        {
            move(entry);
            lock (_pendingLock)
            {
                left.Remove(entry);
            }
        }
    }

    private void MoveToNewFiles(PendingMigration m, Book book)
    {
        var kept = book.Files.Select(f => f.Id).ToHashSet();
        var gone = m.OldFileIds.Where(id => !kept.Contains(id)).ToList();
        TakeChangesSince(m, book, gone);

        // Played marks first (files converted each on their own: the old file i is m.Paths[i] now), so a place that the
        // new lengths put a moment before the end of a played file doesn't keep the mark off it, and a finished book's
        // last file keeps its play count. A file kept as it was is the same item, with its marks.
        if (m.EachOnItsOwn)
        {
            var paths = book.Files.Select(f => f.Path).ToList();
            MoveEach(m.Played, p =>
            {
                var at = p.FileIndex >= 0 && p.FileIndex < m.Paths.Count ? paths.IndexOf(m.Paths[p.FileIndex]) : -1;
                if (at >= 0 && !m.OldFileIds.Contains(book.Files[at].Id))
                {
                    WatchSync.PushPlayed(_users, _userData, _books.LiveItem, _logger, p.UserId, book.Files[at], p.PlayCount, p.LastPlayedUtc);
                }
            });
        }

        // A file kept as it was (already in the format) is in both lists: its entries stay, and the place set here is
        // the latest, so the book resumes there: dated when it was last heard, or just past a later entry of another
        // file, here and in Jellyfin alike. Not now: the book would become the latest activity of everyone who ever
        // started it (Continue Listening and Listen again go by it). A time that isn't known (a book Jellyfin marks
        // played without a date, which older versions recorded as year 1) stays not known, so the book sorts last as it
        // did before, and Jellyfin's date isn't set from it (WatchSync).
        // Whatever was heard or set in the book's files between the change and here is undone. That is a second or so
        // (MoveNowAsync), or up to 30 days (ApplyPendingAsync) when Jellyfin doesn't list the new files at once, one stays
        // unmeasured or a move fails. DogEar doesn't play the book until they are listed and measured (FilesHeld), but other
        // players can, perhaps from the wrong place, as the file that has the right one isn't listed yet, and nothing tells
        // that from a listener who meant it. Known limit; a player still on the book sets its place again as it reports.
        MoveEach(m.Positions, p =>
        {
            var (index, pos) = p.Finished ? (book.Files.Count - 1, book.Files[^1].RunTimeTicks ?? 0) : book.Locate(p.BookPositionTicks);
            var file = book.Files[index];
            var heard = ResumeCalculator.Known(p.LastActivityUtc);
            var others = ResumeCalculator.Known(_store.Get(p.UserId, book.Files.Where(f => f.Id != file.Id).Select(f => f.Id).ToList()).Max(e => e?.T));
            var at = others is { } later && (heard is null || later >= heard) ? later.AddTicks(1) : heard ?? ResumeCalculator.PlayedWithoutDate;
            _store.Set(p.UserId, file.Id, pos, p.Finished, book.KeyAt(index), at);
            _store.Remove(p.UserId, gone);
            WatchSync.Push(_users, _userData, _books.LiveItem, _logger, p.UserId, file, new TrackedPosition { P = p.Finished ? 0 : pos, F = p.Finished, T = at });
        });

        // A book that kept its id (several files, each converted) kept its favourites, and one taken off meanwhile stays off.
        if (book.Id != m.OldBookId)
        {
            MoveEach(m.Favorites, userId => WatchSync.PushFavorite(_users, _userData, _books.LiveItem, _logger, userId, book.Representative));
        }

        MoveBookmarks(m, book);

        var key = book.KeyAt(0);
        _store.MoveSettings(null, m.OldBookId, book.Id, key); // everyone's speed and voice boost for the book
        _books.Listening.MoveBook(m.OldBookId, book.Id, key); // and everyone's listening history

        // On disk before the record goes. The record isn't kept for a history that couldn't be saved, as it is for the
        // places (SavePending): moved again, it would undo later places. It is then saved by its own timer, or lost with a
        // server that stops before a save works.
        _books.Listening.Flush();

        MoveEdits(m, book);
    }

    // The book page lists the old files until the index holds the new ones (a second or so, or minutes: MoveNowAsync):
    // Mark played or unplayed, or a place set there meanwhile, is on the old files, and replaces what was recorded of that
    // listener in those files. Once for a migration: moving the places takes them off the old files, by hand as the store
    // sees it. A record from before the old files' starts were kept can't place them. A place set in a file the change left
    // as it was alone doesn't count (the place recorded comes back: MoveToNewFiles). Known limit: after a
    // restart in between, the store no longer knows of a place cleared (Mark unplayed), and the one recorded stands.
    private void TakeChangesSince(PendingMigration m, Book book, IReadOnlyList<Guid> gone)
    {
        if (m.ChangesTaken || m.OldStarts.Count != m.OldFileIds.Count)
        {
            return;
        }

        foreach (var user in _users.GetUsers().Where(u => gone.Any(id => _store.ChangedByHandSince(u.Id, id, m.CreatedUtc))))
        {
            var places = _store.Get(user.Id, m.OldFileIds);
            var changed = m.OldFileIds.Select(id => _store.ChangedByHandSince(user.Id, id, m.CreatedUtc)).ToList();
            var jellyfins = m.JellyfinOnly.Where(f => f.UserId == user.Id).ToLookup(f => f.FileIndex);
            var now = ResumeCalculator.Calculate(places.Select((p, i) =>
            {
                var jf = changed[i] ? null : jellyfins[i].FirstOrDefault();
                return new FileProgressInput
                {
                    RuntimeTicks = Length(i),
                    TrackedPositionTicks = p?.P,
                    TrackedFinished = p?.F == true,
                    TrackedUpdatedUtc = p?.T,
                    JellyfinPositionTicks = jf?.PositionTicks ?? 0,
                    JellyfinPlayed = jf?.Finished == true,
                    JellyfinLastPlayedUtc = jf?.HeardUtc
                };
            }).ToList());
            lock (_pendingLock)
            {
                m.Positions.RemoveAll(p => p.UserId == user.Id);
                m.Played.RemoveAll(p => p.UserId == user.Id && changed.ElementAtOrDefault(p.FileIndex));
                RecordPlace(m, user.Id, now, i => m.OldStarts[i]);

                if (m.EachOnItsOwn)
                {
                    m.Played.AddRange(Enumerable.Range(0, changed.Count).Where(i => changed[i] && places[i]?.F == true)
                        .Select(i => new PendingPlayed { UserId = user.Id, FileIndex = i, PlayCount = 1, LastPlayedUtc = places[i]!.T })); // ! : F was read
                }
            }
        }

        lock (_pendingLock)
        {
            m.ChangesTaken = true;
        }

        long Length(int i) => (i + 1 < m.OldStarts.Count ? m.OldStarts[i + 1] : book.DurationTicks) - m.OldStarts[i];
    }

    // Why a book's chapters can't be edited now: its files are being changed, or are changed and not listed yet (the listed
    // ones are gone; put back by hand, they are the book again). The new ones have the chapters as they were when the job
    // started, and an edit made meanwhile would be of the old ones (FollowFiles).
    private string? ChaptersHeld(Book book) => Busy(Status(book)) || FilesHeld(book)
        ? "The book's files are being changed: edit its chapters once the new ones are here."
        : null;

    // Whether Jellyfin is still to list all of the new files of a change of this book: a file it has for the book is gone, or
    // a new one has no length yet. What is heard until everyone's places move (ApplyPendingAsync) is undone. A length is
    // waited for in the new files only: Jellyfin may never measure one the job left as it was.
    private bool FilesHeld(Book book)
    {
        var changes = ChangesOf(book);

        // Outside the lock, as the disk can be slow: a record's files never change once it is made.
        bool Unmeasured(BaseItem file) => file.RunTimeTicks is null or 0 && changes.Any(m => m.Paths.Contains(file.Path) && !m.OldFileIds.Contains(file.Id));
        return changes.Count > 0 && book.Files.Any(f => Unmeasured(f) || !File.Exists(f.Path));
    }

    // Whether what is kept of the book has still to move to files that a change of it made.
    private bool RecordAwaited(Book book) => ChangesOf(book).Count > 0;

    private List<PendingMigration> ChangesOf(Book book)
    {
        if (_pending.Count == 0)
        {
            return new(); // nearly always
        }

        lock (_pendingLock)
        {
            return _pending.Where(m => book.Files.Any(f => m.Paths.Contains(f.Path) || m.OldFileIds.Contains(f.Id))).ToList();
        }
    }

    // An admin's edits and picked match of the book, moved to its new files. They are owed to the new files' item then
    // (BookOverride.PutBackSince), noted in the same save, and RenameTracker's pass puts them on it, as after a rename:
    // the only one that does, as it knows when to wait for Jellyfin and when to try again. The index read again
    // (ApplyPendingAsync) makes that pass: the one over the new files' own coming may have been before the edits were owed.
    private void MoveEdits(PendingMigration m, Book book)
    {
        // Read, moved and saved in one hold of the store's lock: an edit saved meanwhile isn't lost (BookOverrides.Update).
        var moved = _overrides.Update(book.Key, o =>
        {
            if (o is not null)
            {
                FollowFiles(o, m, book);
                KeepShown(o, m);
                if (book.Id != m.OldBookId)
                {
                    o.ItemMadeAgain(); // a folder whose files were each converted kept its item, and what is on it
                }
            }

            return o;
        });
        if (moved is not null)
        {
            BookService.ChaptersChanged();
            _index.Invalidate();
        }
    }

    // What the book shows where its record names none, as the record is now: its own item's, else its files' (as
    // BookService.OverviewOf and NarratorsOf have it). Not the item's when another match has been picked since it was noted: a
    // pick takes them off it. The files' description and genres count whatever match the files have, unlike their narrators:
    // the page shows them so before (OverviewOf), and an edition's are nearly always the book's too.
    private static void KeepShown(BookOverride o, PendingMigration m)
    {
        var match = m.Match.GetValueOrDefault(ProviderKeys.Match);
        var own = (m.Overview, m.Genres, Narrators: m.MatchNarrators);
        if (o.Match is { } pick && !string.Equals(pick.MatchId, match, StringComparison.OrdinalIgnoreCase))
        {
            (match, own) = (pick.MatchId, (null, Array.Empty<string>(), Array.Empty<string>()));
        }

        o.KeepShown(
            own.Overview ?? m.FileOverview,
            own.Genres.Length > 0 ? own.Genres : m.FileGenres,
            BookService.NarratorsUnder(o.OwedMatch, match, own.Narrators, m.FileMatch, () => m.FileNarrators));
    }

    /// <summary>
    /// Moves a book's edit (<paramref name="o"/>, changed in place) to its new files: tied to the new first file, as a
    /// rename finds it by that, and the admin's chapters set on the new files when they were set on the old ones. A
    /// combined file was made with the book's chapters, so they are its own now. Files converted each on their own, or
    /// kept as they were, keep their markers and titles by their new number: a kept file's edit is only there.
    /// <paramref name="book"/> is the book of the new files (as <see cref="ApplyPendingAsync"/> finds it).
    /// </summary>
    public static void FollowFiles(BookOverride o, PendingMigration m, Book book)
    {
        o.TieTo(book.KeyAt(0), replace: true);
        if (o.Chapters?.For(m.OldKeys) is not { } c)
        {
            return; // no edit, or not one of the old files (set on the new ones already, or out of date)
        }

        if (m.Paths.Count != m.OldKeys.Count)
        {
            o.Chapters = null; // combined
            return;
        }

        // Converted each on their own: the old file i is m.Paths[i] now.
        var files = book.Files.Select(f => f.Path).ToList();
        o.Chapters = c.Moved(book.FileKeys(), m.Paths.Select(p => files.IndexOf(p)).ToList());
    }

    // Called under _pendingLock. A write that fails is tried again at the next index rebuild (ApplyPendingAsync) and at
    // shutdown: a migration applied but still on file would be applied again after a restart. Everyone's
    // places go on disk first: until they are, the record on file is the only copy of those moved off it.
    private bool SavePending()
    {
        var saved = _store.Flush()
            && (_pending.Count == 0 ? _pendingFile.Delete() : _pendingFile.Write(JsonSerializer.Serialize(_pending)));
        _pendingUnsaved = !saved;
        return saved;
    }

    // The book page lists the old files until the index holds the new ones (MoveBookmarks): a favourite added or taken off there meanwhile.
    // Runs at every save of a book's user data, playback's included, and almost always nothing is pending.
    private void OnFavoriteSaved(Guid userId, Guid itemId, bool on)
    {
        if (_pending.Count == 0)
        {
            return;
        }

        lock (_pendingLock)
        {
            var changed = false;
            foreach (var m in _pending.Where(m => m.OldBookId == itemId))
            {
                changed |= on ? m.Favorites.Add(userId) : m.Favorites.Remove(userId);
            }

            if (changed)
            {
                SavePending();
            }
        }
    }

    // Each user's bookmarks as they are now, not as recorded: the book page lists the old files until the index holds the
    // new ones (a second or so, or minutes: MoveNowAsync), and a bookmark can be added or deleted there meanwhile. The
    // live list wins, by bookmark id: a recorded one goes to its recorded place in the book, one added since to its place
    // in the old files (OldPlace), and one deleted since stays deleted. A file kept as it was keeps its id, so the list is
    // read and replaced in one hold of the store's lock. A listener with none left under the old id deleted them all. Once
    // for a migration: in a book that kept its id, a later run would take what is in the new files for places in the old.
    private void MoveBookmarks(PendingMigration m, Book book)
    {
        if (m.BookmarksMoved)
        {
            return;
        }

        var recorded = m.Bookmarks.GroupBy(b => b.UserId).ToDictionary(g => g.Key, g => g.ToList());
        foreach (var user in _store.UsersWithBookmarks(m.OldBookId))
        {
            var mine = recorded.GetValueOrDefault(user) ?? [];

            // A record written before bookmarks had ids can't tell its bookmarks from ones added since, so its list
            // replaces the listener's, as then, each given an id of its own.
            var withoutIds = mine.Count > 0 && mine.All(r => r.Id.Length == 0);
            _store.MoveBookmarks(user, m.OldBookId, book.Id, live => withoutIds
                ? mine.Select(r => Placed(book, null, r.BookPositionTicks, r.Note, r.CreatedUtc))
                : live.Select(Moved).OfType<Bookmark>());
            Bookmark? Moved(Bookmark b)
            {
                if (mine.Find(r => r.Id == b.Id) is { } r)
                {
                    return Placed(book, r.Id, r.BookPositionTicks, r.Note, r.CreatedUtc);
                }

                return OldPlace(m, book, b) is { } at ? Placed(book, b.Id, at, b.Note, b.CreatedUtc) : null;
            }
        }

        lock (_pendingLock)
        {
            m.BookmarksMoved = true; // not between SavePending's save of the store and its write of the record
        }
    }

    // A null id: a new one.
    private static Bookmark Placed(Book book, string? id, long bookPositionTicks, string note, DateTime createdUtc)
    {
        var (index, pos) = book.Locate(bookPositionTicks);
        var moved = new Bookmark { FileIndex = index, PositionTicks = pos, Note = note, CreatedUtc = createdUtc };
        moved.Id = id ?? moved.Id;
        moved.Follow(book.KeyAt(index));
        return moved;
    }

    // A bookmark's place in the book as it was, or null when it can't be known. A record written before the old files'
    // starts were kept (an older version's) knows them only when the files were converted each on their own: each new
    // file is as long as its old one, in any format. Into one combined file, only the first old file's start is known
    // (0): a bookmark added in another in the minutes before the rescan is dropped, as that version did, rather than put
    // at a guessed place.
    private static long? OldPlace(PendingMigration m, Book book, Bookmark b)
    {
        if (m.OldStarts.Count > 0)
        {
            return m.OldStarts[Math.Clamp(b.FileIndex, 0, m.OldStarts.Count - 1)] + b.PositionTicks;
        }

        return b.FileIndex == 0 ? b.PositionTicks
            : m.EachOnItsOwn && b.FileIndex > 0 && b.FileIndex < book.Files.Count ? book.StartOf(b.FileIndex) + b.PositionTicks
            : null;
    }

    public sealed class PendingMigration
    {
        /// <summary>Gets or sets the move under way, null while there is none (under _pendingLock).</summary>
        [JsonIgnore]
        public Task<bool>? Applying { get; set; }

        /// <summary>Gets or sets the first of the new files (the only one, in entries written before there could be several).</summary>
        public string NewPath { get; set; } = string.Empty;

        /// <summary>Gets or sets the book's files once changed, in its order.</summary>
        public List<string> NewPaths { get; set; } = new();

        [JsonIgnore]
        public IReadOnlyList<string> Paths => NewPaths.Count > 0 ? NewPaths : new[] { NewPath };

        /// <summary>Gets a value indicating whether the files were converted each on their own (not combined into one).</summary>
        [JsonIgnore]
        public bool EachOnItsOwn => Paths.Count == OldFileIds.Count;

        public Guid OldBookId { get; set; }

        public List<Guid> OldFileIds { get; set; } = new();

        /// <summary>Gets or sets the old files' keys, in the book's order (empty in entries written before they were kept).</summary>
        public List<FileKey?> OldKeys { get; set; } = new();

        /// <summary>
        /// Gets or sets where each old file started in the book, in its order, for a bookmark added after the record (empty
        /// in entries written before they were kept).
        /// </summary>
        public List<long> OldStarts { get; set; } = new();

        public DateTime CreatedUtc { get; set; } = DateTime.UtcNow;

        public List<PendingPosition> Positions { get; set; } = new();

        /// <summary>
        /// Gets or sets what only Jellyfin knew of the old files (heard before DogEar, which has no record of them): its
        /// copy goes with them, and a change made by hand before the scan has the book's place worked out again from every
        /// file. Empty in a record from before this was kept.
        /// </summary>
        public List<PendingFile> JellyfinOnly { get; set; } = new();

        /// <summary>Gets or sets the migration's id, also on its job's record (empty in entries written before there was one).</summary>
        public Guid Id { get; set; }

        /// <summary>Gets or sets the earlier migrations of the same files this one replaced: they come back if its change is undone.</summary>
        public List<PendingMigration> Replaced { get; set; } = new();

        public List<PendingBookmark> Bookmarks { get; set; } = new();

        /// <summary>Gets or sets a value indicating whether the changes made by hand since the record were taken into it (TakeChangesSince).</summary>
        public bool ChangesTaken { get; set; }

        /// <summary>Gets or sets a value indicating whether the bookmarks have moved, in a migration that isn't finished.</summary>
        public bool BookmarksMoved { get; set; }

        /// <summary>Gets or sets the old files Jellyfin marked played, per user (empty in entries written before they were kept).</summary>
        public List<PendingPlayed> Played { get; set; } = new();

        /// <summary>Gets or sets the users who had the book as a favourite (empty in entries written before they were kept).</summary>
        public HashSet<Guid> Favorites { get; set; } = new();

        /// <summary>Gets or sets the ids of the book's match online (empty when it had none, and in entries written before they were kept).</summary>
        public Dictionary<string, string> Match { get; set; } = new();

        /// <summary>
        /// Gets or sets the narrators <see cref="Match"/> names, when the book becomes one file. With the first file's, they
        /// are what the book shows under its record, as that is once the edits move (BookService.NarratorsUnder). Empty in
        /// entries written before they were kept, and so are the first file's.
        /// </summary>
        public string[] MatchNarrators { get; set; } = Array.Empty<string>();

        /// <summary>Gets or sets the id of the match the book's first file had.</summary>
        public string? FileMatch { get; set; }

        /// <summary>Gets or sets the narrators the book's first file had, when the book becomes one file.</summary>
        public string[] FileNarrators { get; set; } = Array.Empty<string>();

        /// <summary>
        /// Gets or sets the description the book's own item had, when the book becomes one file (BookService.OwnDetails). With the
        /// files', it is what the book shows under its record, as that is once the edits move (KeepShown). None in
        /// entries written before it was kept, and so for the three below.
        /// </summary>
        public string? Overview { get; set; }

        /// <summary>Gets or sets the genres the book's own item had, as <see cref="Overview"/>.</summary>
        public string[] Genres { get; set; } = Array.Empty<string>();

        /// <summary>Gets or sets the description the book's files gave it, when it becomes one file.</summary>
        public string? FileOverview { get; set; }

        /// <summary>Gets or sets the genres the book's files gave it, when it becomes one file.</summary>
        public string[] FileGenres { get; set; } = Array.Empty<string>();
    }

    public sealed class PendingPosition
    {
        public Guid UserId { get; set; }

        public long BookPositionTicks { get; set; }

        public bool Finished { get; set; }

        public DateTime LastActivityUtc { get; set; }
    }

    public sealed class PendingFile
    {
        public Guid UserId { get; set; }

        /// <summary>Gets or sets the old file's place in the book.</summary>
        public int FileIndex { get; set; }

        public long PositionTicks { get; set; }

        public bool Finished { get; set; }

        /// <summary>Gets or sets when it was heard, for ordering (it can be ResumeCalculator.PlayedWithoutDate).</summary>
        public DateTime HeardUtc { get; set; }
    }

    public sealed class PendingBookmark
    {
        public Guid UserId { get; set; }

        public string Id { get; set; } = string.Empty;

        public long BookPositionTicks { get; set; }

        public string Note { get; set; } = string.Empty;

        public DateTime CreatedUtc { get; set; }
    }

    public sealed class PendingPlayed
    {
        public Guid UserId { get; set; }

        /// <summary>Gets or sets the old file's place in the book.</summary>
        public int FileIndex { get; set; }

        public int PlayCount { get; set; }

        public DateTime? LastPlayedUtc { get; set; }
    }
}
