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
    // has another size. One that isn't in the index now stays: its disc may be back later. Only in memory, so tags changed while the
    // server was off aren't told. Under _gate.
    private readonly Dictionary<Guid, (FileKey Key, long? Length)> _lastKeys = new();

    // The same as the edited chapters were last given their files' keys: at every pass, whole or not. Under _gate.
    private readonly Dictionary<Guid, (FileKey Key, long? Length)> _editKeys = new();

    // Whether Jellyfin couldn't say, in this pass, if an old item is gone: the pass is made again. Under _gate.
    private bool _unread;

    // How long after such a pass the next one comes, and the latest rebuild's run (OnRebuilt), the only one that makes it.
    private static readonly TimeSpan RetryAfter = TimeSpan.FromMinutes(1);
    private int _run;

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
            var keyed = new FilesByKey(files, _lastKeys);
            var byId = new Dictionary<Guid, Book>();
            var byPath = new Dictionary<string, Book>(StringComparer.Ordinal);
            foreach (var b in books)
            {
                byId.TryAdd(b.Id, b);
                byPath.TryAdd(b.Key, b);
                for (var i = 0; i < b.Files.Count; i++)
                {
                    files[b.Files[i].Id] = (b, i);
                    if (b.KeyAt(i) is { } k)
                    {
                        keyed.Add(b.Files[i].Id, k);
                    }
                }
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
            moved += _store.RepointBookmarks(Now);
            moved += MoveBookmarksOut(byId, files, keyed, Now);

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
        var then = book.Files.Select((f, i) => _editKeys.TryGetValue(f.Id, out var last) && last.Length is { } was && f.RunTimeTicks is { } now
            && Math.Abs(was - now) < TimeSpan.TicksPerSecond ? last.Key : book.KeyAt(i)).ToList();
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
    // nowhere, the file's tags changed, and the place stays. Files of equal size can't be told apart: they stay too.
    // The database is asked only for an entry that has somewhere to go.
    private int MovePositions(Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed)
    {
        var moves = new List<(Guid User, Guid From, Guid To)>();
        var blankOnly = new HashSet<(Guid User, Guid Item)>();
        foreach (var (user, item, pos) in _store.AllPositions((id, p) => (!files.ContainsKey(id) || (keyed.KeyOf(id) is { } now && now.Size != p.S)) && p.Key is not null))
        {
            var key = pos.Key!; // ! : picked
            if (files.TryGetValue(item, out var at))
            {
                if (!keyed.BeingRead(at.Book) && keyed.Find(key, at.Book.Id) is Guid other && keyed.KeyOf(other)?.Size == key.Size)
                {
                    moves.Add((user, item, other));
                }

                continue;
            }

            if (keyed.Find(key) is not Guid target || !Gone(item))
            {
                continue;
            }

            var there = _store.Get(user, target);
            if (there?.Key is { } its && its.Size != keyed.KeyOf(target)?.Size && keyed.BeingRead(files[target].Book))
            {
                continue; // the place there is of another file's sound, and has still to go where that is
            }

            moves.Add((user, item, target));
            if (there is null)
            {
                blankOnly.Add((user, target));
            }
        }

        if (moves.Count == 0)
        {
            return 0;
        }

        // Jellyfin's own state of the items follows, so that its screens and other apps agree. A new item's is only filled in
        // where it is blank: it can have been listened to there since.
        foreach (var (user, item, pos) in _store.MovePositions(moves, keyed.KeyOf))
        {
            if (!files.TryGetValue(item, out var at))
            {
                continue; // the old item, which is gone
            }

            var file = at.Book.Files[at.Index];
            if (pos is not null && blankOnly.Contains((user, item)))
            {
                WatchSync.Push(_users, _userData, _books.LiveItem, _logger, user, file, pos);
            }
            else
            {
                WatchSync.Replace(_users, _userData, _books.LiveItem, _logger, user, file, pos);
            }
        }

        return moves.Count;
    }

    // A bookmark of a book still in the index whose file is in another book now (part of the book moved to a folder of its
    // own) goes to that one. What is the whole book's (speed, history, edits) stays with the old book.
    private int MoveBookmarksOut(Dictionary<Guid, Book> books, Dictionary<Guid, (Book Book, int Index)> files, FilesByKey keyed, Func<Guid, FileKey, (int Index, FileKey? Key)?> now)
    {
        var moved = 0;
        foreach (var (user, book, id, key) in _store.BookmarksOf((book, key) => books.ContainsKey(book) && now(book, key) is null))
        {
            if (keyed.Find(key) is Guid file && files[file] is var (to, index) && to.KeyAt(index)?.Size == key.Size
                && !keyed.BeingRead(books[book]) && _store.MoveBookmark(user, book, id, to.Id, index, to.KeyAt(index)))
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
            // Each bookmark goes to the book its file is in now (a book split across folders keeps all of them).
            var targets = new Dictionary<Guid, BookmarkTarget>();
            var unmatched = new List<Bookmark>();
            (FileKey Key, Book Book)? tied = null;
            foreach (var bm in list)
            {
                if (bm.Key is not { } key || keyed.Find(key) is not Guid fileId)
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
            if (firstFile is not { } key || keyed.Find(key) is not Guid fileId || !Moved(bookId, files, key, files[fileId].Book))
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
                if (keyed.Find(first) is not Guid fileId || !Moved(from, files, first, files[fileId].Book))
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
            if (o.FirstFile is not { } first || keyed.Find(first) is not Guid fileId)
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
                    .Any(f => Path.GetFileName(f).ToLowerInvariant() == first.Name && new FileInfo(f).Length == first.Size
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

    // The files of the index by their key as it is now, and by the one they had when their tags changed since the last pass
    // (lastKeys, by item). Every match shares the wanted size, so only that size's files need comparing.
    private sealed class FilesByKey(Dictionary<Guid, (Book Book, int Index)> files, IReadOnlyDictionary<Guid, (FileKey Key, long? Length)> lastKeys)
    {
        private readonly Dictionary<long, List<(Guid Id, FileKey Key)>> _now = new();
        private readonly Dictionary<long, List<(Guid Id, FileKey Key)>> _before = new();
        private readonly Dictionary<Guid, bool> _beingRead = new();

        public bool IsEmpty => _now.Count == 0;

        public void Add(Guid id, FileKey key)
        {
            AddTo(_now, id, key);
            if (lastKeys.TryGetValue(id, out var last) && last.Key != key)
            {
                AddTo(_before, id, last.Key);
                BeingRead(files[id].Book); // looked up here, as it is asked under the store's lock too (SeenBeingRead)
            }
        }

        // A file's key as it is now; null for an item that is no file of the index.
        public FileKey? KeyOf(Guid id) => files.TryGetValue(id, out var at) ? at.Book.KeyAt(at.Index) : null;

        // The file a key stored earlier is of, in one book or in any. As it is now first: files renumbered in place
        // (01.mp3 is now the intro, 02.mp3 what 01.mp3 was) each have another file's item. But not one of the same size only,
        // which had that key at the last pass too, before a file whose tags changed since: parts of equal size are common.
        public Guid? Find(FileKey wanted, Guid? inBook = null) =>
            FindIn(_now, wanted, inBook) is not { } now ? FindIn(_before, wanted, inBook)
                : Itself(now, wanted) && FindIn(_before, wanted, inBook) is { } before ? before
                : now;

        // Whether Jellyfin has yet to read some of a book's files as they are on disk now. It reads them one by one, and a
        // pass can come in between: files renumbered in place then look half as they were. Looked up once a pass, and only
        // for a book with a file that changed. A file that isn't there (its drive away) says nothing.
        public bool BeingRead(Book book)
        {
            if (!_beingRead.TryGetValue(book.Id, out var reading))
            {
                try
                {
                    reading = book.Files.Where((f, i) => book.KeyAt(i) is { } key && new FileInfo(f.Path) is { Exists: true } on && on.Length != key.Size).Any();
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    reading = true; // can't tell: asked again after the next change in the library
                }

                _beingRead[book.Id] = reading;
            }

            return reading;
        }

        // The same, for a book looked up already; false for any other.
        public bool SeenBeingRead(Book book) => _beingRead.GetValueOrDefault(book.Id);

        // The new keys, for the next pass. Not of a book being read: that pass has then the same changes to tell.
        public void Remember(Dictionary<Guid, (FileKey Key, long? Length)> keys)
        {
            foreach (var (id, key) in _now.Values.SelectMany(f => f))
            {
                var (book, index) = files[id];
                if (!SeenBeingRead(book))
                {
                    keys[id] = (key, book.Files[index].RunTimeTicks);
                }
            }
        }

        private bool Itself(Guid id, FileKey wanted) => files[id] is var (book, index) && book.KeyAt(index) is { } key
            && !key.SameFile(wanted) && lastKeys.TryGetValue(id, out var last) && last.Key.SameFile(key);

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
