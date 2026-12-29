using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Playback;
using Jellyfin.Plugin.DogEar.Web;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Jellyfin derives item ids from file paths, so renaming or moving a book (or fixing a typo in a folder name)
/// creates brand-new items and orphans everything stored against the old ones. After each index rebuild this
/// finds data whose items no longer exist and moves it to the book that book is now (<see cref="WentBooks"/>), or else to
/// the file with the same size and name (<see cref="FilesByKey"/>): listening positions, finished state, bookmarks,
/// favourites, edits, uploaded covers and matches picked in Identify. It also writes the progress back into Jellyfin's
/// own watched state for the new items.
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
    private readonly IServerApplicationHost _host;
    private readonly ILogger<RenameTracker> _logger;
    private readonly SemaphoreSlim _gate = new(1, 1);

    // The books of the last whole pass, and those gone since that weren't found again: what of a book follows it to its
    // new items. Only in memory, so one renamed before the first pass after a start isn't in it. Under _gate.
    private readonly WentBooks _went;

    // The books that are other ones now, by their old ids, whose favourite marks have still to be given to the new ones, and
    // to whom they are given: a pass whose reads or saves of Jellyfin's fail leaves the rest for the next. One the listener
    // set since counts as given (OnFavoriteSaved): taken off after that, it stays off.
    private readonly ConcurrentDictionary<Guid, OwedFavorite> _favorites = new();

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

    // Whether something waits, in this pass, for Jellyfin to have read what it made: what is owed to an item
    // (BookService.ReapplyAsync), or a book that may be one there was before (WentBooks.Waits), which say for how long. The
    // pass is made again for as long as one does. Under _gate.
    private bool _waits;

    // The items Jellyfin has made (OnItemAdded) that no pass has yet found to be a book's own, kept for a day. One made
    // where a book was before (its library removed and added again: every item is made again, with the id it had) has
    // none of the book's edit and no cover, and they are owed to it (OweToItemsMadeAgain). Only in memory: a server
    // stopped before the pass that follows forgets them.
    private readonly Storage.ExpiringCache<Guid, bool> _made = new(TimeSpan.FromDays(1), int.MaxValue);

    // The latest rebuild's run (OnRebuilt), the only one that makes a pass again.
    private int _run;

    // Jellyfin stops: nothing more is looked at.
    private volatile bool _stopped;

    /// <summary>Gets or sets how long after a pass that left something undone (<see cref="_unread"/>, <see cref="_owedLeft"/>, <see cref="_waits"/>) the next one comes.</summary>
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromMinutes(1);

    /// <summary>
    /// Gets or sets how long after the start the library is looked at at the latest, though DogEar isn't opened: what a
    /// pass can tell goes by what the one before it saw. It is as soon as Jellyfin is done starting, to be there before a
    /// scan: until then Jellyfin refuses every request (ServerStartupMessageMiddleware.cs v12.4 line 38), and a scan at each
    /// start waits 3 s after it (StartupTrigger.cs line 35). So Jellyfin's own database says what was there before a change
    /// made while the server was off.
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
        IServerApplicationHost host,
        ILogger<RenameTracker> logger)
    {
        _index = index;
        _books = books;
        _store = store;
        _overrides = overrides;
        _library = library;
        _users = users;
        _userData = userData;
        _host = host;
        _logger = logger;
        _went = new WentBooks(IsGone);
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it moves the data
        }

        _index.Rebuilt += OnRebuilt;
        _library.ItemAdded += OnItemAdded;
        _books.FavoriteSaved += OnFavoriteSaved;
        _ = Task.Run(FirstPassAsync);
        return Task.CompletedTask;
    }

    // Reading the index makes the pass (OnRebuilt), unless something read it already.
    private async Task FirstPassAsync()
    {
        try
        {
            using (var latest = new CancellationTokenSource(FirstPassAfter))
            {
                await ClientFilesAtStart.ReadyAsync(_host, latest.Token).ConfigureAwait(false);
            }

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
        _books.FavoriteSaved -= OnFavoriteSaved;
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
            _waits = false;
            var readAt = DateTime.UtcNow; // before the books are read: what is heard as the pass runs is of the files there by then
            var books = _index.GetBooks();
            var (files, byId, byPath) = LookUps(books);
            var keyed = new FilesByKey(files, _lastKeys, readAt, _reading);
            foreach (var b in books)
            {
                keyed.Add(b);
            }

            if (keyed.IsEmpty)
            {
                return 0;
            }

            _went.Look(byId, files, readAt, keyed.BeingRead, _books.RecordMoves);
            _waits = _went.Waits;
            foreach (var path in _went.WaitingPaths.ToList())
            {
                byPath.Remove(path); // what is stored for that path isn't the book's that is there now
            }

            // Where a file of a book is in it now, by a key stored earlier. Null: it isn't in the book (its files may be
            // moving, others left behind), or it can't be said yet: Jellyfin is still reading the book, or the one that was
            // there before waits (WentBooks.Waiting). Before a file that had the key until its tags changed, what became of a
            // book whose files have new names: the file at an old name can be another part now.
            (int Index, FileKey? Key)? Now(Guid bookId, FileKey key) =>
                !_went.Waiting(bookId) && (keyed.FindNow(key, bookId) ?? _went.InBook(bookId, key) ?? keyed.Find(key, bookId)) is Guid id && files[id] is var (book, index) && !keyed.SeenBeingRead(book)
                    ? (index, book.KeyAt(index)) : null;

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
            OweToItemsMadeAgain(byPath.Values); // first: it forgets a match in the way, of another recording that was there
            moved += MoveOverrides(byPath, keyed, files);
            _owedLeft = await PutBackOwedAsync(byPath).ConfigureAwait(false);
            MoveFavorites(byId, files, keyed); // not counted: nothing in the index changes
            if (!_unread)
            {
                keyed.Remember(_lastKeys); // last: a pass that fails is made again, and tells the same changes
            }

            _went.Remember(keyed.SeenBeingRead, again: _unread);
            _books.Seen = _went.Seen();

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

    // The index's files by id, each with its book and its number in it, and the books by id and by path.
    private static (Dictionary<Guid, (Book Book, int Index)> Files, Dictionary<Guid, Book> ById, Dictionary<string, Book> ByPath) LookUps(IReadOnlyList<Book> books)
    {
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

        return (files, byId, byPath);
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
            if (_went.Waiting(id))
            {
                return null; // the book there now is another
            }

            var first = byId.GetValueOrDefault(id)?.KeyAt(0);
            return stored is null || stored == first ? first : now(id, stored)?.Key; // the first file's as a rule: no search
        }

        _store.RefreshKeys(id => files.TryGetValue(id, out var at) && !_went.WaitingFile(id) && !keyed.SeenBeingRead(at.Book) ? keyed.KeyOf(id) : null, TiedFile);
        _books.Listening.RefreshKeys(TiedFile);
        if (_overrides.RefreshKeys(
            (path, stored) => byPath.GetValueOrDefault(path) is { } book ? TiedFile(book.Id, stored) : null,
            (path, chapters) => byPath.GetValueOrDefault(path) is not { } book || keyed.SeenBeingRead(book) ? null
                : chapters.For(book.FileKeys()) // its files, in another order perhaps
                    ?? (PlacesNow(book, chapters.Files) is { } at ? chapters.Moved(book.FileKeys(), at) : null)
                    ?? _went.Chapters(book, chapters)))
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

    private bool Gone(Guid itemId) => IsGone(itemId) == true;

    // Null: Jellyfin can't say.
    private bool? IsGone(Guid itemId) => TryGetItem(itemId, out var item) ? item is null : null;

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
            if (files.TryGetValue(item, out var at) && !_went.WaitingFile(item) && !keyed.BeingRead(at.Book)
                && (_went.File(item) is { } went && went != item ? went : keyed.InBook(key, at.Book) ?? keyed.Elsewhere(key, at.Book)) is Guid other)
            {
                moves.Add((user, item, other, key));
            }
        }

        // A book's places move together or not at all: when one has to wait, the others would take its room. So a book waits
        // for one that is being read, and one with a file that went to it waits for it in turn.
        while (moves.RemoveAll(m => files[m.From].Book is var from && HasToWait(m.From, m.To, keyed.SeenBeingRead(from) || keyed.WaitsFor(files[m.To].Book, from))) > 0)
        {
        }

        // Says whether a place has to wait. What is told of a file is told once, so the pass is made again then
        // (WentBooks.Remember).
        bool HasToWait(Guid from, Guid to, bool waits)
        {
            _unread |= waits && _went.File(from) == to;
            return waits;
        }

        foreach (var (user, item, pos) in stored.Where(p => !files.ContainsKey(p.Item)))
        {
            var key = pos.Key!; // ! : picked
            if (_went.WaitingFile(item) || (_went.File(item) ?? keyed.FindGone(key)) is not Guid target || !Gone(item)
                || HasToWait(item, target, keyed.SeenBeingRead(files[target].Book)))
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
            if (!_went.Waiting(book) && !keyed.BeingRead(books[book]) && keyed.Elsewhere(key, books[book]) is Guid file && files[file] is var (to, index)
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
        foreach (var (userId, bookId, list) in _store.AllBookmarks(id => HasGone(id, books)).OrderBy(b => _went.Turn(b.Book)))
        {
            var went = _went.To(bookId);
            if (_went.Waiting(bookId) || (went is null && list.Exists(bm => bm.Key is { } its && keyed.Waits(its))))
            {
                continue; // together: one left alone would be taken for one whose file isn't known
            }

            // Each bookmark goes to the book its file is in now (a book split across folders keeps all of them).
            var targets = new Dictionary<Guid, BookmarkTarget>();
            if (went is not null)
            {
                targets[went.Id] = new BookmarkTarget(went);
            }

            var unmatched = new List<Bookmark>();
            (FileKey Key, Book Book)? tied = null;
            foreach (var bm in list)
            {
                if (bm.Key is not { } key || (_went.File(bookId, key, bm.FileIndex) ?? keyed.FindGone(key)) is not Guid fileId)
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
                bm.Follow(book.KeyAt(index));
                target.Bookmarks.Add(bm);
            }

            if (went is null && (tied is not { } last || !Moved(bookId, files, last.Key, last.Book)))
            {
                continue;
            }

            // Bookmarks that can't be placed by their file go along with the book, or with most of the others, rather than
            // being lost: into the file their old file number now is (a one-file book's file 0 needn't be the folder's first
            // file), else that number.
            var main = went is not null ? targets[went.Id] : targets.Values.MaxBy(t => t.Bookmarks.Count)!; // ! : there is one (above)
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

    // Whether the book of an id is gone: it is none of the index, or another book is where it was.
    private bool HasGone(Guid id, Dictionary<Guid, Book> books) => !books.ContainsKey(id) || _went.To(id) is not null;

    // The book that what is stored for a gone one belongs to now: the one it is, or else the one its first file is in.
    private Book? NowOf(Guid bookId, FileKey? firstFile, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed) =>
        _went.To(bookId)
            ?? (!_went.Waiting(bookId) && firstFile is { } key && keyed.FindGone(key) is Guid file && files[file].Book is var to && Moved(bookId, files, key, to) ? to : null);

    // A book's speed and voice boost, and its listening history (time listened, finishes), go with it, like its bookmarks:
    // once the book's old id is gone, each moves to the book it is now (NowOf).
    private int MoveByFirstFile(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        Func<Guid, bool> gone = id => HasGone(id, books);
        var entries = _store.AllSettings(gone)
            .Select(s => (s.Book, s.Settings.Key, Move: (Func<Book, int>)(to => _store.MoveSettings(s.User, s.Book, to.Id, to.KeyAt(0)))))
            .Concat(_books.Listening.KnownBooks(gone)
                .Select(b => (b.Book, Key: b.FirstFile, Move: (Func<Book, int>)(to =>
                {
                    _books.Listening.MoveBook(b.Book, to.Id, to.KeyAt(0));
                    return 1;
                }))));
        var moved = 0;
        foreach (var (bookId, firstFile, move) in entries.OrderBy(e => _went.Turn(e.Book)))
        {
            if (NowOf(bookId, firstFile, files, keyed) is { } to)
            {
                moved += move(to);
            }
        }

        return moved;
    }

    // Whose favourite a book is goes with it too, once for each old id (one taken off the new book stays off). It is asked
    // of Jellyfin, whose failure (its database busy) leaves the rest of the pass as it is. One it couldn't save is tried again
    // with what else is owed.
    private void MoveFavorites(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        foreach (var (from, first) in _went.Gone.ToList())
        {
            if (NowOf(from, first, files, keyed) is { } to)
            {
                OweFavorites(from, to.Id);
                _went.Forget(from);
            }
        }

        foreach (var (from, _, to) in _went.Moves)
        {
            OweFavorites(from, to.Id);
        }

        try
        {
            var users = _users.GetUsers().ToList();
            // Whose they are is asked before any is given, and once: a book can be where another was, whose marks it would seem
            // to have.
            foreach (var (from, owed) in _favorites.Where(f => f.Value.Users is null))
            {
                _favorites[from] = owed with { Users = users.Where(u => _books.IsFavorite(u, from)).Select(u => u.Id).ToList() };
            }

            foreach (var (from, (to, given, whose)) in _favorites)
            {
                if (!books.TryGetValue(to, out var book))
                {
                    continue; // renamed again: the next pass tells. Or gone, and it can come back, its drive away
                }

                var left = false;
                foreach (var user in whose!.Where(u => !given.ContainsKey(u))) // ! : asked above
                {
                    if (WatchSync.PushFavorite(_users, _userData, _books.LiveItem, _logger, user, book.Representative))
                    {
                        given[user] = true;
                    }
                    else
                    {
                        _owedLeft = left = true;
                    }
                }

                if (!left)
                {
                    _favorites.TryRemove(from, out _);
                }
            }

            // Each time: for a later pass that finds a book gone, and for a book that came back.
            users.ForEach(_books.ReadFavorites);
        }
        catch (Exception ex)
        {
            _owedLeft = true;
            _logger.LogWarning(ex, "DogEar couldn't carry favourites over to renamed or moved books: it tries again in a minute");
        }
    }

    // Also what is still owed to the old one: it was renamed again before that was given.
    private void OweFavorites(Guid from, Guid to)
    {
        foreach (var (first, owed) in _favorites.Where(f => f.Value.To == from))
        {
            _favorites[first] = owed with { To = to };
        }

        _favorites[from] = new(to, new(), null);
    }

    // Told of every save of a book's user data, playback's included: almost always nothing is left to give.
    private void OnFavoriteSaved(Guid user, Guid item, bool on)
    {
        if (!on || _favorites.IsEmpty)
        {
            return;
        }

        foreach (var (to, given, _) in _favorites.Values)
        {
            if (to == item)
            {
                given[user] = true;
            }
        }
    }

    private int MoveOverrides(Dictionary<string, Book> books, FilesByKey keyed, Dictionary<Guid, (Book Book, int Index)> files)
    {
        var moved = 0;

        // First those of a book that is told: it can be another's record that fits the same file, a copy's deleted earlier.
        // Its chapters go to its files as they are now, which can have other keys than those they were set on.
        foreach (var (_, from, to) in _went.Moves.Where(m => m.Path != m.To.Key))
        {
            if (_overrides.Rekey(from, to.Key, o =>
            {
                o.TieTo(to.KeyAt(0), replace: true);
                if (o.Chapters is { } edit && o.ChaptersFor(to) is null)
                {
                    o.Chapters = _went.Chapters(to, edit) ?? edit;
                }
            }))
            {
                BookService.ChaptersChanged();
                moved++;
            }
        }

        foreach (var (path, o) in _overrides.All(path => !books.ContainsKey(path)))
        {
            if (_went.WaitingAt(path) || o.FirstFile is not { } first || keyed.FindGone(first) is not Guid fileId)
            {
                continue;
            }

            var target = files[fileId].Book;
            if (_overrides.Get(target.Key) is not null)
            {
                continue; // the new location already has its own edits
            }

            if (!HasLeft(path, first, target))
            {
                continue;
            }

            _overrides.Rekey(path, target.Key); // where its match, edit and cover are owed to Jellyfin's new item
            moved++;
        }

        return moved;
    }

    // A book's own item that Jellyfin has made since the last pass, the book where it was (a renamed book's record is
    // owed by its move, MoveOverrides): the match, the edit and the cover kept for the book are owed to it. An item that is
    // no book's own yet (a folder made before its files, a library not ticked yet) is looked for again while it is kept.
    private void OweToItemsMadeAgain(IEnumerable<Book> books)
    {
        if (_made.Count == 0)
        {
            return;
        }

        // Asked before the store's lock is taken: the answer takes the combiner's. Not yet of a book that may be the one that
        // was there (its file renamed, with other tags): its match would be forgotten.
        // Nor of one where another was whose record has yet to move from there (MoveOverrides): the next pass asks.
        var leaves = _went.Moves.Where(m => m.Path != m.To.Key).Select(m => m.Path).ToHashSet();
        var made = books.Where(b => !_went.MayBe(b.Id) && !leaves.Contains(b.Key) && _made.TryTake(b.Id)).Select(b => (b, _went.WasThere(b) || _books.RecordMoves(b))).ToList();
        if (_overrides.ItemsMadeAgain(made))
        {
            _index.Invalidate();
        }
    }

    // What is owed to a book's item in Jellyfin is put on it: the match, the edit and the cover of a record moved just now, by a
    // convert (M4bCombiner.MoveEdits), or earlier, when it couldn't be (BookService.ReapplyAsync) or the server
    // stopped first. A book that isn't listed now waits: it moved again (the next pass moves its record), or its library
    // is away. True when one couldn't be (_owedLeft); one that waits for Jellyfin to read its item is noted (_waits).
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
                _waits |= !await _books.ReapplyAsync(book, o).ConfigureAwait(false);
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

    // Whether the book of a record at `path` has left it for `to`. On Windows a name that changed only its case is still there
    // under the old one.
    internal static bool HasLeft(string path, FileKey first, Book to) =>
        string.Equals(path, to.Key, StringComparison.OrdinalIgnoreCase) || !StillThere(path, first, to);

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
                while (_waits || ((_unread || _owedLeft) && tries-- > 0))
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

    // The favourite marks of a gone book that go to another: the users who have it, and whose they are (null: not asked yet).
    private sealed record OwedFavorite(Guid To, ConcurrentDictionary<Guid, bool> Given, IReadOnlyList<Guid>? Users);

    // Where a moved book's bookmarks go: one book, the bookmarks for it, and its old file numbers -> new.
    private sealed class BookmarkTarget(Book book)
    {
        public Book Book { get; } = book;

        public List<Bookmark> Bookmarks { get; } = new();

        public Dictionary<int, int> NewIndex { get; } = new();
    }
}
