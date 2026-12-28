using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Configuration;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Builds and caches the list of books in the configured Books libraries. Leaves Jellyfin's own items untouched:
/// the core resolver already makes AudioBook items; this only groups them by the folder layout.
/// This file: the cached index, when it is rebuilt, and finding books in it. BookIndex.Build.cs: building it.
/// </summary>
public sealed partial class BookIndex : IDisposable
{
    private static readonly TimeSpan LibrariesLifetime = TimeSpan.FromMinutes(1);

    private readonly ILibraryManager _libraryManager;
    private readonly BookOverrides _overrides;
    private readonly ILogger<BookIndex> _logger;
    private readonly object _lock = new(); // one rebuild at a time
    private volatile Snapshot _snapshot = Snapshot.Empty;
    // Every relevant library change (and Invalidate) bumps _changes; a rebuild records the count it started from.
    // A change that lands while a rebuild runs keeps the index dirty for the next one instead of being lost.
    private long _changes = 1;
    private long _builtFrom;
    // Library changes rebuild at most once per MinRebuildInterval, counted from the last attempt (so a rebuild that
    // fails isn't retried on every request); Invalidate asks for the next read to rebuild regardless.
    private DateTime _attemptUtc = DateTime.MinValue;
    private volatile bool _forceRebuild;
    private volatile bool _forcedBuilding; // the rebuild running is one Invalidate asked for
    private bool _listUnreadAtBuild; // the last build failed because the library list couldn't be read (under _lock)
    private volatile Libraries? _libraries;
    // When the list was last read and failed, in UTC ticks (0: the last read worked, or Invalidate came since). Reads
    // inside ListReadAgainAfter of it answer as that read did: a library scan raises thousands of events, each asking
    // IsManagedPath (dogear-bug-library-list-failure-cached). Logged at the first failure only, until a read works.
    private long _listFailedTicks; // under _listLock
    // Invalidate, and a read keeping what it read (the list, or its failure), one at a time: a read keeps it only when no
    // Invalidate came since it began (new settings saved meanwhile: what it read may be from the settings before).
    private readonly object _listLock = new();
    private long _invalidations; // counts Invalidate (under _listLock)
    // The ids books had before a job changed their files, with each book's folder (KeepWhileAsync). In memory: for pages open meanwhile.
    private readonly ConcurrentDictionary<Guid, string> _changedIds = new();
    private volatile Book? _kept; // KeepWhileAsync under way: the index has this book with the files and the item it has here

    /// <summary>
    /// Raised (on a worker thread) after the index has been rebuilt from the library.
    /// </summary>
    public event EventHandler? Rebuilt;

    /// <summary>
    /// Raised (on Jellyfin's thread, inside its change) when a library is added, removed or changed. Jellyfin has no
    /// event for its libraries: their folders' items come and go instead.
    /// </summary>
    public event EventHandler? LibrariesChanged;

    /// <summary>Gets or sets the shortest time between two rebuilds (a library scan raises thousands of changes).</summary>
    public static TimeSpan MinRebuildInterval { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>Gets or sets how long a failed read of the library list stands before the list is read again (tests shorten it).</summary>
    public static TimeSpan ListReadAgainAfter { get; set; } = TimeSpan.FromSeconds(1);

    public BookIndex(ILibraryManager libraryManager, BookOverrides overrides, ILogger<BookIndex> logger)
    {
        _libraryManager = libraryManager;
        _overrides = overrides;
        _logger = logger;
        _libraryManager.ItemAdded += OnLibraryChanged;
        _libraryManager.ItemRemoved += OnLibraryChanged;
        _libraryManager.ItemUpdated += OnLibraryChanged;
        Storage.DataHold.Ending += OnHoldEnding;
    }

    /// <summary>
    /// Forgets the match picked in DogEar for a book of one file when Jellyfin looks up another for it (the id
    /// <paramref name="asked"/>, null for a match of another provider's) while the item, as it was saved, has the picked one
    /// still: that is a match chosen in Jellyfin's own Identify, the later choice, which writes on the item alone. It sets
    /// the new ids on the item in memory, and saves them with what the lookup gave (ItemLookupController.cs v12.4 line 267,
    /// MetadataService.cs lines 160-163 and 233). Any other refresh asks for the match the item has.
    /// Limit: not told in a library whose AudioBook metadata fetchers don't have DogEar, which Jellyfin doesn't ask then.
    /// </summary>
    public void ForgetReplacedPick(string key, string path, string? asked)
    {
        if (_overrides.Get(key) is { Match: { } pick, OwedMatch: null } && !pick.IsId(asked)
            && _libraryManager.FindByPath(path, false) is { } saved && pick.IsId(saved.GetProviderId(Metadata.ProviderKeys.Match))
            && GetBook(saved.Id) is not null) // not one of a book's files, whose match is on its folder
        {
            _overrides.ForgetPick(key, pick);
        }
    }

    /// <summary>
    /// The Books libraries this plugin manages. Cached for a minute (reading them touches every library's options file)
    /// and refreshed by <see cref="Invalidate"/>, which runs when the plugin settings change.
    /// </summary>
    public IReadOnlyList<(Guid Id, string Name, string[] Locations)> GetLibraries() => CurrentLibraries().List;

    /// <summary>
    /// Jellyfin's libraries as they are now, read anew (it lists every library's folder): every Books library, picked in
    /// the settings or not, and the ids of the libraries of every other kind. Throws when Jellyfin can't list them.
    /// </summary>
    public (IReadOnlyList<KnownLibrary> Books, IReadOnlySet<Guid> Others) LibrariesNow()
    {
        var books = new List<KnownLibrary>();
        var others = new HashSet<Guid>();
        foreach (var v in _libraryManager.GetVirtualFolders())
        {
            // Jellyfin lists a library made or renamed just now without its id: the root folder's list of its libraries
            // (UserRootFolder.cs v12.4 lines 55-68) takes it in only after the last event for it (LibraryManager.cs lines
            // 2499-2515). A library renamed with no refresh has none before the next scan. Its id will be the one of its
            // folder's path, as Jellyfin's own rename works it out (LibraryStructureController.cs line 188).
            if (!Guid.TryParse(v.ItemId, out var id))
            {
                id = _libraryManager.GetNewItemId(Path.Combine(_libraryManager.GetUserRootFolder().Path, v.Name ?? string.Empty), typeof(CollectionFolder));
            }

            if (v.CollectionType == CollectionTypeOptions.books)
            {
                books.Add(new KnownLibrary { Id = id, Name = v.Name ?? string.Empty, Folders = v.Locations ?? Array.Empty<string>() });
            }
            else
            {
                others.Add(id);
            }
        }

        return (books, others);
    }

    /// <summary>
    /// As <see cref="GetLibraries"/>, saying when the list couldn't be read with none read before (R4): an empty list
    /// would then be taken as "no Books library", by a build (no books), Recently Added's pass (every exclusion taken
    /// out) or the metadata provider (a match on the file's name).
    /// </summary>
    /// <param name="libraries">The libraries; empty when the read failed.</param>
    /// <returns>Whether the list was read (now or before).</returns>
    public bool TryGetLibraries(out IReadOnlyList<(Guid Id, string Name, string[] Locations)> libraries)
    {
        var libs = TryCurrentLibraries();
        libraries = libs?.List ?? (IReadOnlyList<(Guid, string, string[])>)Array.Empty<(Guid, string, string[])>();
        return libs is not null;
    }

    // While no build has worked yet (the library list couldn't be read, or a build failed and the next try waits), an
    // empty index says nothing about which books there are (R4). Asked of the snapshot read, not the field: a first
    // build that lands meanwhile doesn't make an answer from the empty one pass.
    private static Snapshot Listed(Snapshot snap) =>
        ReferenceEquals(snap, Snapshot.Empty) ? throw new LibrariesUnreadableException() : snap;

    /// <summary>
    /// Whether a path is one of the managed libraries' folders or inside one. While the list can't be read (none read
    /// before), any path is: a library change is then counted (at worst one rebuild more) and a new file is queued, its
    /// flush skipping what isn't a book.
    /// </summary>
    public bool IsManagedPath(string? path)
    {
        if (string.IsNullOrEmpty(path))
        {
            return false;
        }

        if (TryCurrentLibraries() is not { } libs)
        {
            return true;
        }

        foreach (var root in libs.Roots)
        {
            if (path.StartsWith(root, StringComparison.Ordinal)
                && (path.Length == root.Length || path[root.Length] == Path.DirectorySeparatorChar || path[root.Length] == Path.AltDirectorySeparatorChar))
            {
                return true;
            }
        }

        return false;
    }

    /// <summary>
    /// The library folder a path belongs to (the deepest match), or null.
    /// </summary>
    public string? RootOf(string path) => FindRoot(CurrentLibraries().Roots, path);

    /// <summary>
    /// All books of every managed library, or of one.
    /// </summary>
    public IReadOnlyList<Book> GetBooks(Guid? libraryId = null) => BooksIn(GetSnapshot(), libraryId);

    /// <summary>
    /// Gets a value indicating whether the index holds every library change counted: its last build worked, and no book is
    /// kept with the files it had (<see cref="KeepWhileAsync"/>).
    /// </summary>
    public bool IsCurrent => _kept is null && Interlocked.Read(ref _changes) == Interlocked.Read(ref _builtFrom);

    /// <summary>
    /// <see cref="GetBooks"/> for an answer that says which books there are: throws <see cref="LibrariesUnreadableException"/>
    /// while no index build has worked yet.
    /// </summary>
    public IReadOnlyList<Book> GetListedBooks(Guid? libraryId = null) => BooksIn(Listed(GetSnapshot()), libraryId);

    private static IReadOnlyList<Book> BooksIn(Snapshot snap, Guid? libraryId) =>
        libraryId is null ? snap.Books : snap.Books.Where(b => b.LibraryId.Equals(libraryId.Value)).ToList();

    /// <summary>
    /// The path-independent key of a file in the index, if known.
    /// </summary>
    public FileKey? KeyOf(Guid fileId)
    {
        return GetSnapshot().ByFileId.TryGetValue(fileId, out var b) ? b.KeyAt(b.IndexOf(fileId)) : null;
    }

    public Book? GetBook(Guid id)
    {
        var snap = GetSnapshot();
        return snap.ById.TryGetValue(id, out var b) ? b : null;
    }

    /// <summary>
    /// <see cref="FindByAnyId"/> for an answer that says whether an id is a book: on a miss, throws
    /// <see cref="LibrariesUnreadableException"/> while no index build has worked yet.
    /// </summary>
    /// <param name="id">The id.</param>
    /// <param name="sameFiles">Only a book with the files it had under this id, for a request that names a file or a chapter
    /// by its number, without the list it goes by. Otherwise an id the book had before a job changed its files finds it too (<see cref="KeepWhileAsync"/>).</param>
    public Book? FindListed(Guid id, bool sameFiles = false)
    {
        var snap = GetSnapshot();
        var book = !sameFiles && _changedIds.TryGetValue(id, out var folder) && snap.ByFolder.TryGetValue(folder, out var now) ? now : FindIn(snap, id);
        if (book is null)
        {
            _ = Listed(snap); // a miss in an index never built says nothing
        }

        return book;
    }

    /// <summary>
    /// Runs work that has Jellyfin list a book's new files, the index having the book with the files and the id it had until
    /// it ends. Jellyfin takes the old files out before it puts the new ones in, and reads those one by one: a build in between
    /// would have no such book, or one whose files have no length yet. Edits show meanwhile, as for any book. It can have
    /// another id after it: requests for the one it had find it all the same (<see cref="FindListed"/>).
    /// </summary>
    public async Task KeepWhileAsync(Book book, Func<Task> work)
    {
        _changedIds[book.Id] = book.FolderPath!; // ! : a book without its own folder isn't changed (M4bCombiner.CannotConvert)
        lock (_lock) // no build under way, which would not have it
        {
            _kept = book;
        }

        try
        {
            await work().ConfigureAwait(false);
        }
        finally
        {
            _kept = null;
            Invalidate();
        }
    }

    /// <summary>
    /// Maps any related id (book id, chapter file id, book folder id, disc sub-folder id) to its book.
    /// </summary>
    public Book? FindByAnyId(Guid id) => FindIn(GetSnapshot(), id);

    private Book? FindIn(Snapshot snap, Guid id)
    {
        if (snap.ById.TryGetValue(id, out var b) || snap.ByFileId.TryGetValue(id, out b))
        {
            return b;
        }

        var item = _libraryManager.GetItemById(id);
        if (item is Folder folder && !string.IsNullOrEmpty(folder.Path))
        {
            if (snap.ByFolder.TryGetValue(folder.Path, out b))
            {
                return b;
            }

            // A "Disc 1" sub-folder: walk up to the book folder.
            var parent = Path.GetDirectoryName(folder.Path);
            if (parent is not null && snap.ByFolder.TryGetValue(parent, out b))
            {
                return b;
            }
        }

        return null;
    }

    /// <summary>
    /// Makes the next read rebuild the index, without waiting for <see cref="MinRebuildInterval"/>: called after the
    /// plugin itself changed something (an edit, a rename carried over, new settings) and before a pass over every
    /// book (the scheduled task, new books), which must see the library as it is now.
    /// </summary>
    public void Invalidate()
    {
        ForgetLibraries();
        _forceRebuild = true;
        Interlocked.Increment(ref _changes);
    }

    /// <summary>
    /// Whether the library a folder is in is out of reach (a drive not mounted yet): its root isn't there, or is empty, as a
    /// mount point is. False when no library holds the folder: any of Jellyfin's, one left out in the settings too. True
    /// while the libraries can't be read, as it can't be told.
    /// </summary>
    public bool OutOfReach(string folder)
    {
        string? root;
        try
        {
            root = FindRoot(Libraries.RootsOf(_libraryManager.GetVirtualFolders().SelectMany(v => v.Locations ?? Array.Empty<string>())), folder);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not read the library list to see whether {Folder} is there", folder);
            return true;
        }

        try
        {
            return root is not null && (!Directory.Exists(root) || !Directory.EnumerateFileSystemEntries(root).Any());
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return true;
        }
    }

    public void Dispose()
    {
        _libraryManager.ItemAdded -= OnLibraryChanged;
        _libraryManager.ItemRemoved -= OnLibraryChanged;
        _libraryManager.ItemUpdated -= OnLibraryChanged;
        Storage.DataHold.Ending -= OnHoldEnding;
    }

    // Once every data file reads, the index is read again: the edits read show, and Rebuilt runs what waited (the pending
    // migrations, RenameTracker), with no library change or request needed.
    private void OnHoldEnding()
    {
        try
        {
            Invalidate();
            GetBooks();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar: could not rebuild the book index after its data could be read again");
        }
    }

    // The library list is read again at its next use, and one being read now isn't kept.
    private void ForgetLibraries()
    {
        lock (_listLock)
        {
            _invalidations++;
            _listFailedTicks = 0;
            _libraries = null;
        }
    }

    // Scans of other libraries raise thousands of these; only changes inside the audiobook folders matter, and to the
    // libraries themselves: one renamed is a new library to Jellyfin, with a new id (LibraryStructureController.cs v12.4
    // lines 184-188), which its books, whose own items stay as they are, have to be listed under.
    private void OnLibraryChanged(object? sender, ItemChangeEventArgs e)
    {
        if (e.Item is CollectionFolder)
        {
            ForgetLibraries();
            Interlocked.Increment(ref _changes);
            LibrariesChanged?.Invoke(this, EventArgs.Empty);
            return;
        }

        if ((e.Item is AudioBook || e.Item is Folder) && IsManagedPath(e.Item.Path))
        {
            Interlocked.Increment(ref _changes);
        }
    }

    private Libraries CurrentLibraries() => TryCurrentLibraries() ?? Libraries.None;

    // The list, read at most once a minute; the one read before when a read fails; null when a read fails with none.
    // A failed read stands for ListReadAgainAfter.
    private Libraries? TryCurrentLibraries()
    {
        var libs = _libraries;
        if (libs is not null && DateTime.UtcNow - libs.Read < LibrariesLifetime)
        {
            return libs;
        }

        long failed, invalidations;
        lock (_listLock)
        {
            failed = _listFailedTicks;
            invalidations = _invalidations;
        }

        if (failed != 0 && DateTime.UtcNow.Ticks - failed < ListReadAgainAfter.Ticks)
        {
            return libs;
        }

        var wanted = Plugin.Config.LibraryIds ?? Array.Empty<Guid>();
        var list = new List<(Guid, string, string[])>();
        try
        {
            list.AddRange(LibrariesNow().Books.Where(l => wanted.Length == 0 || wanted.Contains(l.Id)).Select(l => (l.Id, l.Name, l.Folders)));
        }
        catch (Exception ex)
        {
            lock (_listLock)
            {
                if (_invalidations == invalidations)
                {
                    _listFailedTicks = DateTime.UtcNow.Ticks;
                }
            }

            if (failed == 0)
            {
                _logger.LogWarning(ex, "Could not read the library list (not logged again until it reads)");
            }

            return libs;
        }

        libs = new Libraries(list);
        // A list read across an Invalidate answers this read, and isn't kept (_listLock).
        lock (_listLock)
        {
            if (_invalidations == invalidations)
            {
                _libraries = libs;
                _listFailedTicks = 0;
            }
        }

        return libs;
    }

    private Snapshot GetSnapshot()
    {
        // _builtFrom is written after _snapshot: a reader that sees it current reads the snapshot built from it.
        if (Interlocked.Read(ref _changes) == Interlocked.Read(ref _builtFrom))
        {
            return _snapshot;
        }

        // A rebuild for library changes doesn't hold readers up (every API call, every playback report): while one runs
        // they read the index as it was, a delay MinRebuildInterval allows anyway. The first build, and one Invalidate
        // asked for (the plugin's own changes must read back), are waited for.
        if (_forceRebuild || _forcedBuilding || Interlocked.Read(ref _builtFrom) == 0)
        {
            Monitor.Enter(_lock);
        }
        else if (!Monitor.TryEnter(_lock))
        {
            return _snapshot;
        }

        var rebuilt = false;
        Snapshot snap;
        try
        {
            var changes = Interlocked.Read(ref _changes);
            // A first build that failed on the library list is tried again as soon as the list reads (itself read at most
            // once per ListReadAgainAfter): until then a book's playback reports are lost as "not a book"
            // (dogear-bug-playback-before-first-index). A build that failed otherwise waits MinRebuildInterval.
            if (changes != _builtFrom
                && (_forceRebuild || DateTime.UtcNow - _attemptUtc > MinRebuildInterval
                    || (_builtFrom == 0 && _listUnreadAtBuild && TryCurrentLibraries() is not null)))
            {
                // Cleared before building: an Invalidate that arrives meanwhile asks for one more. Marked as a forced
                // build first, so a reader never sees neither.
                _forcedBuilding = _forceRebuild;
                _forceRebuild = false;
                _attemptUtc = DateTime.UtcNow;
                try
                {
                    _snapshot = Build();
                    Interlocked.Exchange(ref _builtFrom, changes);
                    rebuilt = true;
                }
                catch (Exception ex)
                {
                    _listUnreadAtBuild = ex is LibrariesUnreadableException;
                    _logger.LogError(ex, "Failed to index audiobooks");
                }
                finally
                {
                    _forcedBuilding = false;
                }
            }

            snap = _snapshot;
        }
        finally
        {
            Monitor.Exit(_lock);
        }

        if (rebuilt && Rebuilt is { } handler)
        {
            System.Threading.Tasks.Task.Run(() =>
            {
                try
                {
                    handler(this, EventArgs.Empty);
                }
                catch (Exception ex)
                {
                    _logger.LogError(ex, "Audiobook index rebuild handler failed");
                }
            });
        }

        return snap;
    }

    private sealed class Libraries
    {
        public static readonly Libraries None = new(new List<(Guid, string, string[])>());

        public Libraries(List<(Guid, string, string[])> list)
        {
            List = list;
            Roots = RootsOf(list.SelectMany(l => l.Item3));
        }

        public DateTime Read { get; } = DateTime.UtcNow;

        public List<(Guid Id, string Name, string[] Locations)> List { get; }

        public string[] Roots { get; }

        // Library folders without a separator at their end, each once.
        public static string[] RootsOf(IEnumerable<string> locations) => locations
            .Select(r => r.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
            .Where(r => r.Length > 0)
            .Distinct(StringComparer.Ordinal)
            .ToArray();
    }

    private sealed class Snapshot
    {
        public static readonly Snapshot Empty = new(new List<Book>());

        public Snapshot(List<Book> books)
        {
            Books = books;
            ById = new Dictionary<Guid, Book>();
            ByFileId = new Dictionary<Guid, Book>();
            ByFolder = new Dictionary<string, Book>(StringComparer.Ordinal);
            foreach (var b in books)
            {
                ById.TryAdd(b.Id, b);
                foreach (var f in b.Files)
                {
                    ByFileId.TryAdd(f.Id, b);
                }

                if (b.FolderPath is not null)
                {
                    ByFolder.TryAdd(b.FolderPath, b);
                }
            }
        }

        public List<Book> Books { get; }

        public Dictionary<Guid, Book> ById { get; }

        public Dictionary<Guid, Book> ByFileId { get; }

        public Dictionary<string, Book> ByFolder { get; }
    }
}
