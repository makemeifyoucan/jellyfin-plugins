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
/// positions, finished state, bookmarks, favourites, edits and uploaded covers. It also writes the progress back into
/// Jellyfin's own watched state for the new items.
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
    private readonly Dictionary<Guid, Seen> _lastKeys = new();

    // The same as the edited chapters were last given their files' keys: at every pass, whole or not. Only the
    // key and length count here. Under _gate.
    private readonly Dictionary<Guid, Seen> _editKeys = new();

    // The books Jellyfin is still reading (FilesByKey.BeingRead), since when, and their files' sizes on disk then: with others
    // there, the wait is a new one. Under _gate.
    private readonly Dictionary<Guid, (DateTime Since, string OnDisk)> _reading = new();

    // Whose state of which items Jellyfin has still to be given, as their places moved: one it couldn't save stays for the
    // next pass. Under _gate.
    private readonly HashSet<(Guid User, Guid Item)> _unsaved = new();

    // Whether Jellyfin couldn't say, in this pass, if an old item is gone, or couldn't save a state: the pass is made
    // again. Under _gate.
    private bool _unread;

    // How long after such a pass the next one comes, and the latest rebuild's run (OnRebuilt), the only one that makes it.
    private static readonly TimeSpan RetryAfter = TimeSpan.FromMinutes(1);
    private int _run;

    // Jellyfin stops: nothing more is looked at.
    private volatile bool _stopped;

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
        _stopped = true;
        Interlocked.Increment(ref _run); // no pass is made again from here on
        return Task.CompletedTask;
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

            var keyed = new FilesByKey(files, _lastKeys, _reading);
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
            moved += await MoveOverridesAsync(byPath, keyed, files).ConfigureAwait(false);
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

    private async Task<int> MoveOverridesAsync(Dictionary<string, Book> books, FilesByKey keyed, Dictionary<Guid, (Book Book, int Index)> files)
    {
        var moved = 0;
        foreach (var (path, o) in _overrides.All(path => !books.ContainsKey(path)))
        {
            if (o.FirstFile is not { } first || keyed.FindGone(first) is not Guid fileId)
            {
                continue;
            }

            var target = files[fileId].Book;
            if (_overrides.Get(target.Key) is not null)
            {
                continue; // the new location already has its own edits
            }

            // On Windows a name that changed only its case is still there under the old one.
            if (!string.Equals(path, target.Key, StringComparison.OrdinalIgnoreCase) && StillThere(path, first, target))
            {
                continue;
            }

            _overrides.Rekey(path, target.Key);
            moved++;
            try
            {
                await _books.ReapplyAsync(target, o).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                // It takes no token, so nothing it throws is this pass being cancelled: a cover address that hits
                // HttpClient's timeout (a TaskCanceledException) is a failure like any other, and the pass goes on.
                _logger.LogWarning(ex, "DogEar: could not re-apply edits to '{Title}' after it moved", target.Title);
            }
        }

        return moved;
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
                await MigrateAsync().ConfigureAwait(false);
                for (var again = 0; _unread && again < 5; again++)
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

    // A file as a pass found it: its key, its length, since when a file of that size is at its item, and whether the last
    // pass had it.
    private sealed record Seen(FileKey Key, Guid Book, long? Length, DateTime Since, bool Listed = true)
    {
        // Whether the item's file is as long as it was: if its size changed, that was its tags, not another encode.
        public bool SameLength(BaseItem now) => Length is { } was && now.RunTimeTicks is { } length && Math.Abs(was - length) < TimeSpan.TicksPerSecond;
    }

    // The files of the index by their key as it is now, and by the one they had when their tags changed since the last pass
    // (lastKeys, by item). Every match shares the wanted size, so only that size's files need comparing.
    private sealed class FilesByKey(Dictionary<Guid, (Book Book, int Index)> files, IReadOnlyDictionary<Guid, Seen> lastKeys, Dictionary<Guid, (DateTime Since, string OnDisk)> reading)
    {
        private readonly Dictionary<long, List<(Guid Id, FileKey Key)>> _now = new();
        private readonly Dictionary<long, List<(Guid Id, FileKey Key)>> _before = new();
        private readonly Dictionary<Guid, bool> _beingRead = new();

        // Taken before the pass: Remember fills lastKeys as it asks Since.
        private readonly bool _firstPass = lastKeys.Count == 0;

        // The sizes each book's files had at the last pass that aren't at their items any more, once Add needs them.
        private HashSet<(Guid Book, long Size)>? _lastSizes;

        public bool IsEmpty => _now.Count == 0;

        // Once `files` has every book: what became of a book's other files says whether one is renumbered.
        public void Add(Book book)
        {
            for (var i = 0; i < book.Files.Count; i++)
            {
                if (book.KeyAt(i) is not { } key)
                {
                    continue;
                }

                var id = book.Files[i].Id;
                AddTo(_now, id, key);
                if (lastKeys.TryGetValue(id, out var last) && last.Key != key && !Renumbered(book, key))
                {
                    AddTo(_before, id, last.Key);
                }
            }

            LookIfChanged(book);
        }

        // Whether a file that is new at its item is another one of the book, not the one that was there with other tags: one of
        // the book's files had its size at the last pass, and hasn't at its item now.
        private bool Renumbered(Book book, FileKey key) =>
            (_lastSizes ??= lastKeys.Where(k => KeyOf(k.Key)?.Size != k.Value.Key.Size).Select(k => (k.Value.Book, k.Value.Key.Size)).ToHashSet())
                .Contains((book.Id, key.Size));

        // Looks up whether a book with a file that changed, or came to it, since the last pass is being read: the answer is
        // asked under the store's lock too (SeenBeingRead). Not a book of new files only (a new or renamed one,
        // a drive that is back, the first pass): the whole library isn't looked at on disk.
        private void LookIfChanged(Book book)
        {
            int listed = 0, same = 0;
            for (var i = 0; i < book.Files.Count; i++)
            {
                if (Last(book.Files[i].Id) is { } last)
                {
                    listed++;
                    same += last.Key == book.KeyAt(i) ? 1 : 0;
                }
            }

            if (listed > 0 && same < book.Files.Count)
            {
                BeingRead(book);
            }
        }

        // A file as the last pass had it; null when that pass didn't. (Add and Since take one gone for longer too: its
        // disc may be back.)
        private Seen? Last(Guid id) => lastKeys.GetValueOrDefault(id) is { Listed: true } last ? last : null;

        // A file's key as it is now; null for an item that is no file of the index.
        public FileKey? KeyOf(Guid id) => files.TryGetValue(id, out var at) ? at.Book.KeyAt(at.Index) : null;

        // The file a key stored earlier is of, in one book or in any. As it is now first: files renumbered in place
        // (01.mp3 is now the intro, 02.mp3 what 01.mp3 was) each have another file's item. But not one of the same size only,
        // which had that key at the last pass too, before a file whose tags changed since: parts of equal size are common.
        public Guid? Find(FileKey wanted, Guid? inBook = null) =>
            FindIn(_now, wanted, inBook) is not { } now ? Before(wanted, inBook)
                : Itself(now, wanted) && Before(wanted, inBook) is { } before ? before
                : now;

        // The file that had a key before it changed. In its own book it may be another encode of the same part; for what comes
        // from elsewhere it has to have the same sound still.
        private Guid? Before(FileKey wanted, Guid? inBook) => FindIn(_before, wanted, inBook) is Guid id && (inBook is not null || SameSound(id)) ? id : null;

        private bool SameSound(Guid id) => files[id] is var (book, index) && lastKeys[id].SameLength(book.Files[index]);

        // The file a key is of whose item is gone (renamed or moved). None in a book that is being read: a file Jellyfin has
        // there may be another by now, and what is stored there may still have to make room.
        public Guid? FindGone(FileKey wanted) => Waits(wanted) ? null : Find(wanted);

        // Whether that file is in such a book.
        public bool Waits(FileKey wanted) => Find(wanted) is Guid id && BeingRead(files[id].Book);

        // The one file of a book that has the size stored with something now, its name before others. Null: there is none, or
        // it can't be told.
        public Guid? InBook(FileKey wanted, Book book) => Find(wanted, book.Id) is Guid id && KeyOf(id)?.Size == wanted.Size ? id : null;

        // The file of that size in another book, when it went there from this one: this book has none of that size, nor that
        // file with other tags, and the other got it lately. One that was there all along is another copy's.
        public Guid? Elsewhere(FileKey wanted, Book book)
        {
            if (!_now.TryGetValue(wanted.Size, out var bucket) || bucket.Any(f => files[f.Id].Book.Id == book.Id)
                || Match(bucket, wanted) is not Guid id || !CameLately(id, wanted.Size))
            {
                return null;
            }

            return Before(wanted, book.Id) is Guid was && SameSound(was) ? null : id;
        }

        private bool CameLately(Guid id, long size) => Since(id, size) > DateTime.UtcNow - Recent;

        // Since when a file of this size is at this item, as far as the passes know. One whose drive was away counts from before
        // that. What the first pass after a start finds may have been there all along: it counts as old.
        private DateTime Since(Guid id, long size)
        {
            if (lastKeys.TryGetValue(id, out var last) && last.Key.Size == size)
            {
                return last.Since;
            }

            return _firstPass ? DateTime.MinValue : DateTime.UtcNow;
        }

        // Whether Jellyfin has yet to read some of a book's files as they are on disk now. It reads them one by one, and a
        // pass can come in between: files renumbered in place then look half as they were. Looked up once a pass, and only
        // for a book that changed. A file that isn't there (its drive away) says nothing. After ReadWithin it is taken as it is.
        public bool BeingRead(Book book)
        {
            if (!_beingRead.TryGetValue(book.Id, out var waits))
            {
                var unlike = false;
                var onDisk = string.Empty;
                try
                {
                    var sizes = book.Files.Select(f => FileKey.SizeOnDisk(f.Path)).ToList();
                    unlike = sizes.Where((size, i) => size is not null && book.KeyAt(i) is { } key && size != key.Size).Any();
                    onDisk = string.Join(' ', sizes);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    unlike = true; // can't tell: asked again after the next change in the library
                }

                if (unlike)
                {
                    waits = !reading.TryGetValue(book.Id, out var wait) || wait.OnDisk != onDisk
                        || DateTime.UtcNow - wait.Since < ReadWithin;
                    if (wait.OnDisk != onDisk)
                    {
                        reading[book.Id] = (DateTime.UtcNow, onDisk);
                    }
                }
                else
                {
                    reading.Remove(book.Id);
                }

                _beingRead[book.Id] = waits;
            }

            return waits;
        }

        // Whether what is stored for a book (from) can't go to another yet, as that one is being read: what is stored there may
        // still have to make room. Then from counts as being read too for the rest of the pass: it keeps its keys, and the next
        // pass has the same changes to tell.
        public bool WaitsFor(Book other, Book from)
        {
            if (!BeingRead(other))
            {
                return false;
            }

            _beingRead[from.Id] = true;
            return true;
        }

        // Whether a book looked up already is being read, or waits for one that is (WaitsFor); false for any other. No disk: it
        // is asked under the store's lock.
        public bool SeenBeingRead(Book book) => _beingRead.GetValueOrDefault(book.Id);

        // The new keys, for the next pass. Not of a book being read: that pass has then the same changes to tell.
        public void Remember(Dictionary<Guid, Seen> keys)
        {
            // One not in the index now is not listed: only the last pass's files tell what changed.
            foreach (var (id, last) in keys.Where(k => k.Value.Listed && !files.ContainsKey(k.Key)).ToList())
            {
                // One that moved is forgotten: back at its first place, it came there as any other (Since).
                if (_now.TryGetValue(last.Key.Size, out var bucket) && bucket.Any(f => CameLately(f.Id, last.Key.Size)))
                {
                    keys.Remove(id);
                }
                else
                {
                    keys[id] = last with { Listed = false };
                }
            }

            foreach (var (id, key) in _now.Values.SelectMany(f => f))
            {
                var (book, index) = files[id];
                var length = book.Files[index].RunTimeTicks;
                var same = keys.TryGetValue(id, out var last) && last.Listed && last.Key == key && last.Length == length && last.Book == book.Id;
                if (!same && !SeenBeingRead(book))
                {
                    keys[id] = new Seen(key, book.Id, length, Since(id, key.Size));
                }
            }
        }

        private bool Itself(Guid id, FileKey wanted) => KeyOf(id) is { } key && key != wanted && Last(id)?.Key == key;

        private static void AddTo(Dictionary<long, List<(Guid Id, FileKey Key)>> bySize, Guid id, FileKey key)
        {
            if (!bySize.TryGetValue(key.Size, out var bucket))
            {
                bySize[key.Size] = bucket = new List<(Guid, FileKey)>(1);
            }

            bucket.Add((id, key));
        }

        private Guid? FindIn(Dictionary<long, List<(Guid Id, FileKey Key)>> bySize, FileKey wanted, Guid? inBook) =>
            !bySize.TryGetValue(wanted.Size, out var bucket) ? null
                : Match(inBook is { } book ? bucket.Where(f => files[f.Id].Book.Id == book).ToList() : bucket, wanted);
    }

    // Where a moved book's bookmarks go: one book, the bookmarks for it, and its old file numbers -> new.
    private sealed class BookmarkTarget(Book book)
    {
        public Book Book { get; } = book;

        public List<Bookmark> Bookmarks { get; } = new();

        public Dictionary<int, int> NewIndex { get; } = new();
    }
}
