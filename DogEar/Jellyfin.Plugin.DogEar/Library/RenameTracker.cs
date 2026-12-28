using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Jellyfin derives item ids from file paths, so renaming or moving a book (or fixing a typo in a folder name)
/// creates brand-new items and orphans everything stored against the old ones. After each index rebuild this
/// finds data whose items no longer exist and moves it to the file with the same size (and name): listening
/// positions, finished state, bookmarks, favourites, edits, uploaded covers and matches picked in Identify. It also
/// writes the progress back into Jellyfin's own watched state for the new items.
/// </summary>
public sealed class RenameTracker : IHostedService
{
    private readonly BookIndex _index;
    private readonly BookService _books;
    private readonly ProgressStore _store;
    private readonly BookOverrides _overrides;
    private readonly ILibraryManager _library;
    private readonly IUserManager _users;
    private readonly IUserDataManager _userData;
    private readonly ILogger<RenameTracker> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    // Every book seen in the index, by its first file: what a favourite is found again by, as Jellyfin keeps only the
    // book's id with it. Only in memory, so a book renamed before the first pass after a start isn't in it. Under _gate.
    private readonly Dictionary<Guid, FileKey> _firstFiles = new();

    // Every file's key and length at the last whole pass, by its item: one whose tags changed since keeps its item, and
    // has another size. One that isn't in the index now stays, as not listed: its disc may be back later. Only in memory,
    // so tags changed while the server was off aren't told. Under _gate.
    private readonly Dictionary<Guid, FilesByKey.Seen> _lastKeys = new();

    // The same as the edited chapters were last given their files' keys: at every pass, whole or not. Only the
    // key and length count here. Under _gate.
    private readonly Dictionary<Guid, FilesByKey.Seen> _editKeys = new();

    // The books Jellyfin is still reading (FilesByKey.BeingRead), since when, and their files' sizes then, on disk and in
    // Jellyfin: once one changes, the wait is a new one. Under _gate.
    private readonly Dictionary<Guid, (DateTime Since, string Sizes)> _reading = new();

    // Whose state of which items Jellyfin has still to be given, as their places moved: one it couldn't save stays for the
    // next pass. Under _gate.
    private readonly HashSet<(Guid User, Guid Item)> _unsaved = new();

    // Whether Jellyfin couldn't say, in this pass, if an old item is gone, or couldn't save a state: the pass is made
    // again. Under _gate.
    private bool _unread;

    // Whether what is owed to a book's item (BookOverride.Owed) couldn't be put on it in this pass (PutBackOwedAsync): the pass is
    // made again, though it counts as made whole (_lastKeys): what it told of the files stands. Under _gate.
    private bool _owedLeft;

    // Whether something owed waits, in this pass, for Jellyfin to have read the item it made
    // (BookService.ReapplyAsync, which says for how long): the pass is made again for as long as one does. Under _gate.
    private bool _owedWaits;

    // The items Jellyfin has made (OnItemAdded) that no pass has yet found to be a book's own, kept for a day. One made
    // where a book was before (its library removed and added again: every item is made again, with the id it had) has
    // none of the book's edit and no cover, and they are owed to it (OweToItemsMadeAgain). Only in memory: a server
    // stopped before the pass that follows forgets them.
    private readonly Storage.ExpiringCache<Guid, bool> _made = new(TimeSpan.FromDays(1), int.MaxValue);

    // The latest rebuild's run (OnRebuilt), the only one that makes a pass again.
    private int _run;

    // Jellyfin stops: nothing more is looked at.
    private volatile bool _stopped;

    /// <summary>Gets or sets how long after a pass that left something undone (<see cref="_unread"/>, <see cref="_owedLeft"/>, <see cref="_owedWaits"/>) the next one comes.</summary>
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromMinutes(1);

    /// <summary>
    /// Gets or sets how long after the start the library is looked at, though DogEar isn't opened: what a pass can tell goes
    /// by what the one before it saw. By then Jellyfin is done starting.
    /// </summary>
    public static TimeSpan FirstPassAfter { get; set; } = TimeSpan.FromMinutes(1);

    /// <summary>
    /// Gets or sets how long a book whose files Jellyfin has yet to read is waited for. Jellyfin reads a file again only when
    /// its date has changed by over a second (BaseItemExtensions.HasChanged, v12.4 line 129), so for some that is never.
    /// </summary>
    public static TimeSpan ReadWithin { get; set; } = TimeSpan.FromHours(1);

    /// <summary>
    /// Gets or sets how long after a file came to where it is something stored elsewhere can still follow it there: longer
    /// than any scan. Afterwards the file is another copy, not the one that moved.
    /// </summary>
    public static TimeSpan Recent { get; set; } = TimeSpan.FromDays(1);

    public RenameTracker(
        BookIndex index,
        BookService books,
        ProgressStore store,
        BookOverrides overrides,
        ILibraryManager library,
        IUserManager users,
        IUserDataManager userData,
        ILogger<RenameTracker> logger)
    {
        _index = index;
        _books = books;
        _store = store;
        _overrides = overrides;
        _library = library;
        _users = users;
        _userData = userData;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it moves the data
        }

        _index.Rebuilt += OnRebuilt;
        _library.ItemAdded += OnItemAdded;
        _ = Task.Run(FirstPassAsync);
        return Task.CompletedTask;
    }

    // Reading the index makes the pass (OnRebuilt), unless something read it already.
    private async Task FirstPassAsync()
    {
        try
        {
            await Task.Delay(FirstPassAfter).ConfigureAwait(false);
            if (!_stopped)
            {
                _index.GetBooks();
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't look at the library after the start: it does at the next change in it");
        }
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _index.Rebuilt -= OnRebuilt;
        _library.ItemAdded -= OnItemAdded;
        _stopped = true;
        Interlocked.Increment(ref _run); // no pass is made again from here on
        return Task.CompletedTask;
    }

    // Jellyfin tells of each item it makes (Emby.Server.Implementations/Library/LibraryManager.cs v12.4 line 2516), on
    // the thread that makes it: only noted here. A book's own item is its folder or a file of it (BookIndex.PickRepresentative).
    private void OnItemAdded(object? sender, ItemChangeEventArgs e)
    {
        if (e.Item is AudioBook || e.Item.GetType() == typeof(Folder))
        {
            _made.Set(e.Item.Id, true);
        }
    }

    /// <summary>
    /// Picks the one current file that is the same file as <paramref name="wanted"/>: an exact size+name match,
    /// otherwise a unique size match (covers renamed files). Returns null when ambiguous or absent.
    /// </summary>
    public static T? Match<T>(IReadOnlyList<(T Id, FileKey Key)> current, FileKey wanted)
        where T : struct
    {
        var exact = current.Where(c => c.Key.SameFile(wanted)).Take(2).ToList();
        if (exact.Count == 1)
        {
            return exact[0].Id;
        }

        if (exact.Count > 1)
        {
            return null;
        }

        var bySize = current.Where(c => c.Key.Size == wanted.Size).Take(2).ToList();
        return bySize.Count == 1 ? bySize[0].Id : null;
    }

    /// <summary>
    /// Runs one pass. Returns the number of things moved.
    /// </summary>
    public async Task<int> MigrateAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            _unread = false;
            _owedLeft = false;
            _owedWaits = false;
            var readAt = DateTime.UtcNow; // before the books are read: what is heard as the pass runs is of the files there by then
            var books = _index.GetBooks();
            var files = new Dictionary<Guid, (Book Book, int Index)>();
            var byId = new Dictionary<Guid, Book>();
            var byPath = new Dictionary<string, Book>(StringComparer.Ordinal);
            foreach (var b in books)
            {
                byId.TryAdd(b.Id, b);
                byPath.TryAdd(b.Key, b);
                for (var i = 0; i < b.Files.Count; i++)
                {
                    files[b.Files[i].Id] = (b, i);
                }
            }

            var keyed = new FilesByKey(files, _lastKeys, readAt, _reading);
            foreach (var b in books)
            {
                keyed.Add(b);
            }

            if (keyed.IsEmpty)
            {
                return 0;
            }

            // Where a file of a book is in it now, by a key stored earlier. Null: it isn't in the book (its files may be
            // moving, others left behind), or Jellyfin is still reading the book, and what it has says nothing yet.
            (int Index, FileKey? Key)? Now(Guid bookId, FileKey key) =>
                keyed.Find(key, bookId) is Guid id && files[id] is var (book, index) && !keyed.SeenBeingRead(book) ? (index, book.KeyAt(index)) : null;

            TakeOverJellyfins(books, keyed);
            var moved = MovePositions(files, keyed); // before RefreshKeys: by the keys the places were stored with
            RefreshKeys(byId, byPath, files, keyed, Now);
            keyed.Remember(_editKeys);
            moved += MoveBookmarks(byId, files, keyed);

            // A book still in the index keeps its id, so MoveBookmarks leaves its bookmarks alone; but they are placed by
            // their file's number (BookService.Details ToDetail), wrong once its files changed: each goes back on its own
            // file. One without a key (older data), or whose file is gone or can't be told apart, stays by number.
            // One whose file has gone to another book goes there first, or it would be taken for the file at its old path now.
            moved += MoveBookmarksOut(byId, files, keyed);
            moved += _store.RepointBookmarks(Now);

            moved += MoveByFirstFile(byId, files, keyed);
            moved += MoveOverrides(byPath, keyed, files);
            OweToItemsMadeAgain(books);
            await ForgetReplacedPicksAsync(byPath).ConfigureAwait(false); // after what is owed is noted: a new item has another match
            _owedLeft = await PutBackOwedAsync(byPath).ConfigureAwait(false);
            MoveFavorites(byId, files, keyed); // not counted: nothing in the index changes
            if (!_unread)
            {
                keyed.Remember(_lastKeys); // last: a pass that fails is made again, and tells the same changes
            }

            if (moved > 0)
            {
                _store.Flush();
                _books.Listening.Flush();
                _index.Invalidate();
                _logger.LogInformation("DogEar: carried {Count} progress/bookmark/edit entries over to renamed or moved files", moved);
            }

            return moved;
        }
        finally
        {
            _gate.Release();
        }
    }

    // What is stored for a file or book of the index gets its file's key as it is now. Kept as it was when stored, it no
    // longer matched a file whose tags were changed later (Jellyfin's item keeps its id, its size changes), and a rename
    // after that left the place, bookmarks, speed, edits and cover behind.
    // A book's settings are tied to its first file when they were saved, or its first file now when none was saved; one that
    // isn't in the book any more stays (now: MigrateAsync). So does everything of a book Jellyfin is still reading
    // (FilesByKey.BeingRead): the key stored is the only thing that tells where a place or a bookmark belongs.
    private void RefreshKeys(Dictionary<Guid, Book> byId, Dictionary<string, Book> byPath, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed, Func<Guid, FileKey, (int Index, FileKey? Key)?> now)
    {
        FileKey? TiedFile(Guid id, FileKey? stored)
        {
            var first = byId.GetValueOrDefault(id)?.KeyAt(0);
            return stored is null || stored == first ? first : now(id, stored)?.Key; // the first file's as a rule: no search
        }

        _store.RefreshKeys(id => files.TryGetValue(id, out var at) && !keyed.SeenBeingRead(at.Book) ? keyed.KeyOf(id) : null, TiedFile);
        _books.Listening.RefreshKeys(TiedFile);
        if (_overrides.RefreshKeys(
            (path, stored) => byPath.GetValueOrDefault(path) is { } book ? TiedFile(book.Id, stored) : null,
            (path, chapters) => byPath.GetValueOrDefault(path) is not { } book || keyed.SeenBeingRead(book) ? null
                : chapters.For(book.FileKeys()) // its files, in another order perhaps
                    ?? (PlacesNow(book, chapters.Files) is { } at ? chapters.Moved(book.FileKeys(), at) : null)))
        {
            BookService.ChaptersChanged(); // a list built since the files changed is without the edit
        }
    }

    // Where the files of the keys stored are in a book now, though the tags of some have changed since the last pass (new
    // track numbers can order them anew): by the size and name of then, or, where names repeat, by the size of then in the
    // same order. Null when they aren't its files: one replaced by another encode keeps its item, not its length.
    private List<int>? PlacesNow(Book book, IReadOnlyList<FileKey?> stored)
    {
        var then = book.Files.Select((f, i) => _editKeys.TryGetValue(f.Id, out var last) && last.SameLength(f) ? last.Key : book.KeyAt(i)).ToList();
        var at = stored.Select(k => k is null ? -1 : then.IndexOf(k)).ToList();
        if (at.Count == then.Count && !at.Contains(-1) && at.Distinct().Count() == at.Count)
        {
            return at;
        }

        return stored.Select(k => k?.Size).SequenceEqual(then.Select(k => k?.Size)) ? Enumerable.Range(0, then.Count).ToList() : null;
    }

    private bool Gone(Guid itemId) => TryGetItem(itemId, out var item) && item is null;

    // Jellyfin's item, or null for none; false when it can't be read (its database busy), which leaves this entry alone.
    private bool TryGetItem(Guid itemId, out BaseItem? item)
    {
        try
        {
            item = _library.GetItemById(itemId);
            return true;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't ask Jellyfin whether item {Id} is gone: it asks again in a minute", itemId);
            _unread = true;
            item = null;
            return false;
        }
    }

    // A book id that is no book any more: its item is gone (renamed or moved), it is now one file of another book (a
    // second audio file added to a one-file book's folder makes the folder the book), or it is a folder left behind with
    // something else in it, its file (tied, found in the book `to` now) gone. A folder that isn't there says nothing: its
    // drive may be away, and `to` another copy; one deleted leaves Jellyfin with its next scan.
    private bool Moved(Guid bookId, Dictionary<Guid, (Book Book, int Index)> files, FileKey tied, Book to) =>
        files.ContainsKey(bookId)
        || (TryGetItem(bookId, out var item)
            && (item is null || (item is Folder folder && Directory.Exists(folder.Path) && !StillThere(folder.Path, tied, to))));

    // What only Jellyfin knows of a file that has another number now (heard before DogEar was there) becomes DogEar's own, to
    // go with the file as its places do (MovePositions): Jellyfin keeps it with the item, which has another file's sound.
    // Not what Jellyfin dates since a pass last found the old file there: that was played since, so it is of the file there
    // now. (A pass that waits for this book finds nothing out: FilesByKey.Remember.) Nor the state of
    // an item it has still to be given (_unsaved): that is the old one, of a place that moved already.
    private void TakeOverJellyfins(IReadOnlyList<Book> books, FilesByKey keyed)
    {
        foreach (var book in books.Where(b => !keyed.SeenBeingRead(b)))
        {
            var left = keyed.Left(book).ToList();
            if (left.Count == 0)
            {
                continue;
            }

            try
            {
                foreach (var user in _users.GetUsers())
                {
                    foreach (var (index, was, seenAt) in left)
                    {
                        var file = book.Files[index];
                        if (!_unsaved.Contains((user.Id, file.Id)) && _store.Get(user.Id, file.Id) is null
                            && _userData.GetUserData(user, _books.LiveItem(file)) is { } had && (had.Played || had.PlaybackPositionTicks > 0)
                            && !(had.LastPlayedDate > seenAt))
                        {
                            var heard = had.LastPlayedDate ?? (had.Played ? ResumeCalculator.PlayedWithoutDate : ResumeCalculator.StartedWithoutDate);
                            _store.SetIfNone(user.Id, file.Id, had.Played ? 0 : had.PlaybackPositionTicks, had.Played, was, heard);
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "DogEar couldn't read from Jellyfin what was heard of '{Title}', whose files are renumbered: it tries again in a minute", book.Title);
                keyed.Hold(book);
                _unread = true;
            }
        }
    }

    // A place goes with its file: when its item is gone (renamed or moved), and when its item has another file's sound now
    // (a book's files renumbered in place, 01.mp3 the intro and 02.mp3 what 01.mp3 was: each path keeps its item). That
    // is told by the size: the item has another than was stored, and exactly one other file of the book has that one. Found
    // nowhere, the file's tags changed, and the place stays. Files of equal size can't be told apart: they stay too. A file
    // that went to another book, as some of a book's do, is found there (Elsewhere).
    // The database is asked only for an entry that has somewhere to go.
    private int MovePositions(Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        var moves = new List<(Guid User, Guid From, Guid To, FileKey Key)>();
        var blankOnly = new HashSet<(Guid User, Guid Item)>();
        var stored = _store.AllPositions((id, p) => (!files.ContainsKey(id) || (keyed.KeyOf(id) is { } now && now.Size != p.S)) && p.Key is not null);
        foreach (var (user, item, pos) in stored)
        {
            var key = pos.Key!; // ! : picked
            if (files.TryGetValue(item, out var at) && !keyed.BeingRead(at.Book)
                && (keyed.InBook(key, at.Book) ?? keyed.Elsewhere(key, at.Book)) is Guid other)
            {
                moves.Add((user, item, other, key));
            }
        }

        // A book's places move together or not at all: when one has to wait, the others would take its room. So a book waits
        // for one that is being read, and one with a file that went to it waits for it in turn.
        while (moves.RemoveAll(m => files[m.From].Book is var from && (keyed.SeenBeingRead(from) || keyed.WaitsFor(files[m.To].Book, from))) > 0)
        {
        }

        foreach (var (user, item, pos) in stored.Where(p => !files.ContainsKey(p.Item)))
        {
            var key = pos.Key!; // ! : picked
            if (keyed.FindGone(key) is not Guid target || !Gone(item))
            {
                continue;
            }

            moves.Add((user, item, target, key));
            if (_store.Get(user, target) is null)
            {
                blankOnly.Add((user, target));
            }
        }

        // Jellyfin's own state of the items follows, so that its screens and other apps agree. A new item's is only filled in
        // where it is blank: it can have been listened to there since. One it couldn't save goes with the next pass: DogEar
        // goes by Jellyfin's state where it has none of its own (BookService.FileInputs), and that is still the old file's.
        _unsaved.UnionWith(_store.MovePositions(moves, keyed.KeyOf));
        foreach (var (user, item) in _unsaved.ToList())
        {
            if (files.TryGetValue(item, out var at)) // not the old item, which is gone
            {
                var file = at.Book.Files[at.Index];
                var pos = _store.Get(user, item);
                if (pos is not null && blankOnly.Contains((user, item)))
                {
                    WatchSync.Push(_users, _userData, _books.LiveItem, _logger, user, file, pos);
                }
                else if (!WatchSync.Replace(_users, _userData, _books.LiveItem, _logger, user, file, pos))
                {
                    _unread = true; // the pass is made again in a minute
                    continue;
                }
            }

            _unsaved.Remove((user, item));
        }

        return moves.Count;
    }

    // A bookmark of a book still in the index whose file is in another book now (part of the book moved to a folder of its
    // own) goes to that one. What is the whole book's (speed, history, edits) stays with the old book.
    private int MoveBookmarksOut(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        var moved = 0;
        foreach (var (user, book, id, key) in _store.BookmarksOf((book, key) => books.TryGetValue(book, out var its) && keyed.Elsewhere(key, its) is not null))
        {
            if (!keyed.BeingRead(books[book]) && keyed.Elsewhere(key, books[book]) is Guid file && files[file] is var (to, index)
                && _store.MoveBookmark(user, book, id, to.Id, index, to.KeyAt(index)))
            {
                moved++;
            }
        }

        return moved;
    }

    private int MoveBookmarks(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        var moved = 0;
        foreach (var (userId, bookId, list) in _store.AllBookmarks(id => !books.ContainsKey(id)))
        {
            if (list.Exists(bm => bm.Key is { } its && keyed.Waits(its)))
            {
                continue; // together: one left alone would be taken for one whose file isn't known
            }

            // Each bookmark goes to the book its file is in now (a book split across folders keeps all of them).
            var targets = new Dictionary<Guid, BookmarkTarget>();
            var unmatched = new List<Bookmark>();
            (FileKey Key, Book Book)? tied = null;
            foreach (var bm in list)
            {
                if (bm.Key is not { } key || keyed.FindGone(key) is not Guid fileId)
                {
                    unmatched.Add(bm);
                    continue;
                }

                var (book, index) = files[fileId];
                if (!targets.TryGetValue(book.Id, out var target))
                {
                    targets[book.Id] = target = new BookmarkTarget(book);
                }

                tied = (key, book);
                target.NewIndex.TryAdd(bm.FileIndex, index);
                bm.FileIndex = index;
                target.Bookmarks.Add(bm);
            }

            if (tied is not { } last || !Moved(bookId, files, last.Key, last.Book))
            {
                continue;
            }

            // Bookmarks that can't be placed by their file go along with most of the others rather than being lost: into
            // the file their old file number now is (a one-file book's file 0 needn't be the folder's first file), else
            // that number.
            var main = targets.Values.MaxBy(t => t.Bookmarks.Count)!; // ! : there is one (above)
            foreach (var bm in unmatched)
            {
                bm.FileIndex = main.NewIndex.TryGetValue(bm.FileIndex, out var mapped) ? mapped : Math.Clamp(bm.FileIndex, 0, main.Book.Files.Count - 1);
                main.Bookmarks.Add(bm);
            }

            foreach (var t in targets.Values)
            {
                _store.MoveBookmarks(userId, bookId, t.Book.Id, t.Bookmarks);
                moved += t.Bookmarks.Count;
            }
        }

        return moved;
    }

    // A book's speed and voice boost, and its listening history (time listened, finishes), follow its first file, like
    // its bookmarks: once the book's old id is gone, each moves to the book that file is in now.
    private int MoveByFirstFile(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        Func<Guid, bool> gone = id => !books.ContainsKey(id);
        var entries = _store.AllSettings(gone)
            .Select(s => (s.Book, s.Settings.Key, Move: (Func<Book, int>)(to => _store.MoveSettings(s.User, s.Book, to.Id, to.KeyAt(0)))))
            .Concat(_books.Listening.KnownBooks(gone)
                .Select(b => (b.Book, Key: b.FirstFile, Move: (Func<Book, int>)(to =>
                {
                    _books.Listening.MoveBook(b.Book, to.Id, to.KeyAt(0));
                    return 1;
                }))));
        var moved = 0;
        foreach (var (bookId, firstFile, move) in entries)
        {
            if (firstFile is not { } key || keyed.FindGone(key) is not Guid fileId || !Moved(bookId, files, key, files[fileId].Book))
            {
                continue;
            }

            moved += move(files[fileId].Book);
        }

        return moved;
    }

    // Whose favourite a book is follows its first file too, once for each old id (one taken off the new book stays off). It
    // is asked of Jellyfin, whose failure (its database busy) leaves the rest of the pass as it is.
    private void MoveFavorites(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        foreach (var b in books.Values)
        {
            if (b.KeyAt(0) is { } first)
            {
                _firstFiles[b.Id] = first;
            }
        }

        try
        {
            var users = _users.GetUsers().ToList();
            foreach (var (from, first) in _firstFiles.Where(f => !books.ContainsKey(f.Key)).ToList())
            {
                if (keyed.FindGone(first) is not Guid fileId || !Moved(from, files, first, files[fileId].Book))
                {
                    continue;
                }

                _firstFiles.Remove(from);
                foreach (var user in users.Where(u => _books.IsFavorite(u, from)))
                {
                    WatchSync.PushFavorite(_users, _userData, _books.LiveItem, _logger, user.Id, files[fileId].Book.Representative);
                }
            }

            // Each time: for a later pass that finds a book gone, and for a book that came back.
            users.ForEach(_books.ReadFavorites);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't carry favourites over to renamed or moved books: it tries again at the next change in the library");
        }
    }

    private int MoveOverrides(Dictionary<string, Book> books, FilesByKey keyed, Dictionary<Guid, (Book Book, int Index)> files)
    {
        var moved = 0;
        var started = _overrides.Picks().Started; // first: a record started from here on may still have an earlier one
        foreach (var (path, o) in _overrides.All(path => !books.ContainsKey(path)))
        {
            if (o.FirstFile is not { } first || keyed.FindGone(first) is not Guid fileId)
            {
                continue;
            }

            var target = files[fileId].Book;
            if (_overrides.Get(target.Key) is { StartedByPick: false })
            {
                continue; // the new location already has its own edits, not only a match picked before this pass
            }

            // On Windows a name that changed only its case is still there under the old one.
            if (!string.Equals(path, target.Key, StringComparison.OrdinalIgnoreCase) && StillThere(path, first, target))
            {
                continue;
            }

            // Where its match, edit and cover are owed to Jellyfin's new item.
            if (_overrides.Rekey(path, target.Key) is { } unused)
            {
                _books.DeleteCoverCopy(unused);
            }

            moved++;
        }

        // The file told to be there alone, and no record of it left elsewhere: the book had none. Not while Jellyfin still
        // lists the old one too, or reads the new one.
        var alone = started.Where(s => books.TryGetValue(s.Key, out var book) && s.FirstFile is { } first
            && keyed.FindGone(first) is Guid id && files[id].Book.Id == book.Id).Select(s => s.Key).ToList();
        if (alone.Count > 0)
        {
            _overrides.NoneBefore(alone);
        }

        return moved;
    }

    // A match picked in DogEar whose item has another since: chosen in Jellyfin's own Identify, which writes on the item
    // alone. The later choice is the book's, so the pick is forgotten rather than put over it at the next rename. The index's
    // item can be older than the pick: it is asked of the item as Jellyfin has it (BookService.ForgetReplacedPickAsync).
    private async Task ForgetReplacedPicksAsync(Dictionary<string, Book> books)
    {
        foreach (var (path, match) in _overrides.Picks().OnItems)
        {
            if (books.TryGetValue(path, out var book) && BookService.HasAnotherMatch(book.Representative, match))
            {
                try
                {
                    await _books.ForgetReplacedPickAsync(book, match).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _unread = true; // the pass is made again in a minute
                    _logger.LogWarning(ex, "DogEar couldn't read the match of '{Title}' from Jellyfin: it tries again", book.Title);
                }
            }
        }
    }

    // A book's own item that Jellyfin has made since the last pass, the book where it was (a renamed book's record is
    // owed by its move, MoveOverrides): the match, the edit and the cover kept for the book are owed to it. An item that is
    // no book's own yet (a folder made before its files, a library not ticked yet) is looked for again while it is kept.
    private void OweToItemsMadeAgain(IReadOnlyList<Book> books)
    {
        if (_made.Count > 0 && _overrides.ItemsMadeAgain(books.Where(b => _made.TryTake(b.Id))))
        {
            _index.Invalidate();
        }
    }

    // What is owed to a book's item in Jellyfin is put on it: the match, the edit and the cover of a record moved just now, by a
    // convert (M4bCombiner.MoveEdits), or earlier, when it couldn't be (BookService.ReapplyAsync) or the server
    // stopped first. A book that isn't listed now waits: it moved again (the next pass moves its record), or its library
    // is away. True when one couldn't be (_owedLeft); one that waits for Jellyfin to read its item is noted (_owedWaits).
    private async Task<bool> PutBackOwedAsync(Dictionary<string, Book> books)
    {
        var left = false;
        foreach (var (path, o) in _overrides.Owed())
        {
            if (!books.TryGetValue(path, out var book))
            {
                continue;
            }

            try
            {
                _owedWaits |= !await _books.ReapplyAsync(book, o).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                // It takes no token, so nothing it throws is this pass being cancelled: a cover address that hits
                // HttpClient's timeout (a TaskCanceledException) is a failure like any other, and the pass goes on.
                // Whatever failed (Jellyfin's database busy, a cover's address that didn't answer), the pass is made
                // again in a minute: an address that has timed out twice by then isn't asked for a while (DownHosts).
                left = true;
                _logger.LogWarning(ex, "DogEar: could not put the edits and the cover of '{Title}' back on its item in Jellyfin: it tries again", book.Title);
            }
        }

        return left;
    }

    // Whether a book is still at its old path, though not in the index (its library left out in the settings): its file is,
    // not just a folder left behind with something else in it, the book it moved to (`to`) included.
    private static bool StillThere(string path, FileKey first, Book to)
    {
        try
        {
            return File.Exists(path)
                || (Directory.Exists(path) && Directory.EnumerateFiles(path, "*", SearchOption.AllDirectories)
                    .Any(f => Path.GetFileName(f).ToLowerInvariant() == first.Name && FileKey.SizeOnDisk(f) == first.Size
                        && !to.Files.Any(moved => string.Equals(moved.Path, f, StringComparison.Ordinal))));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return true; // can't tell: asked again after the next change in the library
        }
    }

    // Not while DogEar holds its work (Storage.DataHold): the hold's end reads the index, whose rebuild runs it.
    private void OnRebuilt(object? sender, EventArgs e)
    {
        if (Storage.DataHold.Held)
        {
            return;
        }

        var run = Interlocked.Increment(ref _run);
        _ = Task.Run(async () =>
        {
            try
            {
                if (_stopped)
                {
                    return; // the index told of its rebuild just before the stop
                }

                await MigrateAsync().ConfigureAwait(false);
                // Five more tries of what failed; a pass that something waits in isn't one of them.
                var tries = 5;
                while (_owedWaits || ((_unread || _owedLeft) && tries-- > 0))
                {
                    await Task.Delay(RetryAfter).ConfigureAwait(false);
                    if (run != Volatile.Read(ref _run))
                    {
                        return; // a later rebuild's run made the pass since
                    }

                    await MigrateAsync().ConfigureAwait(false);
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "DogEar: rename tracking failed");
            }
        });
    }

    // Where a moved book's bookmarks go: one book, the bookmarks for it, and its old file numbers -> new.
    private sealed class BookmarkTarget(Book book)
    {
        public Book Book { get; } = book;

        public List<Bookmark> Bookmarks { get; } = new();

        public Dictionary<int, int> NewIndex { get; } = new();
    }
}
