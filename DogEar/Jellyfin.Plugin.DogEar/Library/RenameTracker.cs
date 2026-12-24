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
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _index.Rebuilt -= OnRebuilt;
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
            var books = _index.GetBooks();
            var files = new Dictionary<Guid, (Book Book, int Index)>();
            var keyed = new Dictionary<long, List<(Guid Id, FileKey Key)>>();
            foreach (var b in books)
            {
                for (var i = 0; i < b.Files.Count; i++)
                {
                    files[b.Files[i].Id] = (b, i);
                    if (b.KeyAt(i) is { } k)
                    {
                        if (!keyed.TryGetValue(k.Size, out var bucket))
                        {
                            keyed[k.Size] = bucket = new List<(Guid, FileKey)>(1);
                        }

                        bucket.Add((b.Files[i].Id, k));
                    }
                }
            }

            if (keyed.Count == 0)
            {
                return 0;
            }

            // Only entries of a file or book that isn't in the index any more are copied out of the stores.
            var bookIds = books.Select(b => b.Id).ToHashSet();
            var byId = books.GroupBy(b => b.Id).ToDictionary(g => g.Key, g => g.First());
            RefreshKeys(byId, books, files);
            var moved = 0;
            moved += MovePositions(files, keyed);
            moved += MoveBookmarks(bookIds, files, keyed);
            moved += RepointBookmarks(byId, files, keyed);
            moved += MoveByFirstFile(bookIds, files, keyed);
            moved += await MoveOverridesAsync(books, keyed, files).ConfigureAwait(false);
            MoveFavorites(books, bookIds, files, keyed); // not counted: nothing in the index changes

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
    private void RefreshKeys(Dictionary<Guid, Book> byId, IReadOnlyList<Book> books, Dictionary<Guid, (Book Book, int Index)> files)
    {
        _store.RefreshKeys(id => files.TryGetValue(id, out var at) ? at.Book.KeyAt(at.Index) : null, id => byId.GetValueOrDefault(id)?.KeyAt(0));
        foreach (var (id, _) in _books.Listening.KnownBooks(byId.ContainsKey))
        {
            _books.Listening.MoveBook(id, id, byId[id].KeyAt(0));
        }

        var byPath = books.GroupBy(b => b.Key, StringComparer.Ordinal).ToDictionary(g => g.Key, g => g.First().KeyAt(0), StringComparer.Ordinal);
        _overrides.RefreshKeys(byPath.GetValueOrDefault);
    }

    private bool Gone(Guid itemId) => _library.GetItemById(itemId) is null;

    // A book id that is no book any more: its item is gone (renamed or moved), or it is now one file of another book
    // (a second audio file added to a one-file book's folder makes the folder the book).
    private bool Moved(Guid bookId, Dictionary<Guid, (Book Book, int Index)> files) => files.ContainsKey(bookId) || Gone(bookId);

    // Every match shares the wanted size, so only that size's files need comparing.
    private static Guid? Find(Dictionary<long, List<(Guid Id, FileKey Key)>> keyed, FileKey wanted) =>
        keyed.TryGetValue(wanted.Size, out var bucket) ? Match(bucket, wanted) : null;

    // Cheapest checks first: in-memory lookups, and the database only for an entry that has somewhere to go.
    private int MovePositions(Dictionary<Guid, (Book Book, int Index)> files, Dictionary<long, List<(Guid Id, FileKey Key)>> keyed)
    {
        var moved = 0;
        foreach (var (userId, itemId, pos) in _store.AllPositions(id => !files.ContainsKey(id)))
        {
            if (pos.Key is not { } key || Find(keyed, key) is not Guid target
                || !Gone(itemId) || !_store.MovePosition(userId, itemId, target))
            {
                continue;
            }

            moved++;
            PushToJellyfin(userId, files[target].Book.Files[files[target].Index], pos);
        }

        return moved;
    }

    /// <summary>
    /// Jellyfin's own watched state for the old item is gone too; give the new item the same state so native
    /// screens and other apps agree. Only fills in a blank state, never overwrites newer listening.
    /// </summary>
    private void PushToJellyfin(Guid userId, BaseItem file, TrackedPosition pos) => WatchSync.Push(_users, _userData, _books.LiveItem, _logger, userId, file, pos);

    private int MoveBookmarks(HashSet<Guid> bookIds, Dictionary<Guid, (Book Book, int Index)> files, Dictionary<long, List<(Guid Id, FileKey Key)>> keyed)
    {
        var moved = 0;
        foreach (var (userId, bookId, list) in _store.AllBookmarks(id => !bookIds.Contains(id)))
        {
            // Each bookmark goes to the book its file is in now (a book split across folders keeps all of them).
            var targets = new Dictionary<Guid, BookmarkTarget>();
            var unmatched = new List<Bookmark>();
            foreach (var bm in list)
            {
                if (bm.Key is not { } key || Find(keyed, key) is not Guid fileId)
                {
                    unmatched.Add(bm);
                    continue;
                }

                var (book, index) = files[fileId];
                if (!targets.TryGetValue(book.Id, out var target))
                {
                    targets[book.Id] = target = new BookmarkTarget(book);
                }

                target.NewIndex.TryAdd(bm.FileIndex, index);
                bm.FileIndex = index;
                target.Bookmarks.Add(bm);
            }

            if (targets.Count == 0 || !Moved(bookId, files))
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

    // A book still in the index whose folder's files changed (one added, removed or renamed so the order moved) keeps its
    // id, so MoveBookmarks leaves its bookmarks alone; but they are placed by their file's number (BookService.Details
    // ToDetail), so each after the change would open the wrong file. Each is put back on its own file, found by its key,
    // or by its name if only its size changed (its tags), when that file is still in the same book. One without a key (older
    // data), or whose file is gone or can't be told apart, stays by number.
    // Walked in place under the store's lock, with no copies: on every rebuild, and almost always nothing moves.
    private int RepointBookmarks(IReadOnlyDictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, Dictionary<long, List<(Guid Id, FileKey Key)>> keyed) =>
        _store.RepointBookmarks(books.ContainsKey, (bookId, key) =>
        {
            if (Find(keyed, key) is Guid fileId && files[fileId] is var (book, index) && book.Id == bookId)
            {
                return (index, book.KeyAt(index));
            }

            return books.TryGetValue(bookId, out var own) && own.Named(key.Name) is int at ? (at, own.KeyAt(at)) : null;
        });

    // A book's speed and voice boost, and its listening history (time listened, finishes), follow its first file, like
    // its bookmarks: once the book's old id is gone, each moves to the book that file is in now.
    private int MoveByFirstFile(HashSet<Guid> bookIds, Dictionary<Guid, (Book Book, int Index)> files, Dictionary<long, List<(Guid Id, FileKey Key)>> keyed)
    {
        Func<Guid, bool> gone = id => !bookIds.Contains(id);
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
            if (firstFile is not { } key || Find(keyed, key) is not Guid fileId || !Moved(bookId, files))
            {
                continue;
            }

            moved += move(files[fileId].Book);
        }

        return moved;
    }

    // Whose favourite a book is follows its first file too, once for each old id (one taken off the new book stays off). It
    // is asked of Jellyfin, whose failure (its database busy) leaves the rest of the pass as it is.
    private void MoveFavorites(IReadOnlyList<Book> books, HashSet<Guid> bookIds, Dictionary<Guid, (Book Book, int Index)> files, Dictionary<long, List<(Guid Id, FileKey Key)>> keyed)
    {
        foreach (var b in books)
        {
            if (b.KeyAt(0) is { } first)
            {
                _firstFiles[b.Id] = first;
            }
        }

        try
        {
            var users = _users.GetUsers().ToList();
            foreach (var (from, first) in _firstFiles.Where(f => !bookIds.Contains(f.Key)).ToList())
            {
                if (Find(keyed, first) is not Guid fileId || !Moved(from, files))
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

    private async Task<int> MoveOverridesAsync(IReadOnlyList<Book> books, Dictionary<long, List<(Guid Id, FileKey Key)>> keyed, Dictionary<Guid, (Book Book, int Index)> files)
    {
        var moved = 0;
        var bookKeys = books.Select(b => b.Key).ToHashSet(StringComparer.Ordinal);
        foreach (var (path, o) in _overrides.All(path => !bookKeys.Contains(path)))
        {
            if (o.FirstFile is not { } first || Find(keyed, first) is not Guid fileId)
            {
                continue;
            }

            // On Windows a name that changed only its case is still there under the old one.
            var target = files[fileId].Book;
            if (!string.Equals(path, target.Key, StringComparison.OrdinalIgnoreCase) && StillThere(path, first))
            {
                continue;
            }

            if (_overrides.Get(target.Key) is not null)
            {
                continue; // the new location already has its own edits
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

    // Whether the book an edit is of is still at its old path, though not in the index (its library left out in the
    // settings): its first file is, not just a folder left behind with something else in it.
    private static bool StillThere(string path, FileKey first)
    {
        try
        {
            return File.Exists(path)
                || (Directory.Exists(path) && Directory.EnumerateFiles(path, "*", SearchOption.AllDirectories)
                    .Any(f => string.Equals(Path.GetFileName(f), first.Name, StringComparison.OrdinalIgnoreCase)
                        && FileKey.From(new FileInfo(f).Length, f)?.SameFile(first) == true));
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

        _ = Task.Run(async () =>
        {
            try
            {
                await MigrateAsync().ConfigureAwait(false);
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
