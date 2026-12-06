using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Builds and caches the list of books in the configured Books libraries. Leaves Jellyfin's own items untouched:
/// the core resolver already makes AudioBook items; this only groups them by the folder layout.
/// </summary>
public sealed class BookIndex : IDisposable
{
    private static readonly TimeSpan LibrariesLifetime = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan SizeLifetime = TimeSpan.FromHours(6);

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
    private readonly Dictionary<string, (DateTime Seen, long Size)> _sizeCache = new(StringComparer.Ordinal);
    private volatile Libraries? _libraries;

    /// <summary>
    /// Raised (on a worker thread) after the index has been rebuilt from the library.
    /// </summary>
    public event EventHandler? Rebuilt;

    /// <summary>Gets or sets the shortest time between two rebuilds (a library scan raises thousands of changes).</summary>
    public static TimeSpan MinRebuildInterval { get; set; } = TimeSpan.FromSeconds(5);

    public BookIndex(ILibraryManager libraryManager, BookOverrides overrides, ILogger<BookIndex> logger)
    {
        _libraryManager = libraryManager;
        _overrides = overrides;
        _logger = logger;
        _libraryManager.ItemAdded += OnLibraryChanged;
        _libraryManager.ItemRemoved += OnLibraryChanged;
        _libraryManager.ItemUpdated += OnLibraryChanged;
    }

    /// <summary>
    /// The Books libraries this plugin manages. Cached for a minute (reading them touches every library's options file)
    /// and refreshed by <see cref="Invalidate"/>, which runs when the plugin settings change.
    /// </summary>
    public IReadOnlyList<(Guid Id, string Name, string[] Locations)> GetLibraries() => CurrentLibraries().List;

    /// <summary>
    /// Whether a path is one of the managed libraries' folders or inside one.
    /// </summary>
    public bool IsManagedPath(string? path)
    {
        if (string.IsNullOrEmpty(path))
        {
            return false;
        }

        foreach (var root in CurrentLibraries().Roots)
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
    public IReadOnlyList<Book> GetBooks(Guid? libraryId = null)
    {
        var snap = GetSnapshot();
        return libraryId is null ? snap.Books : snap.Books.Where(b => b.LibraryId.Equals(libraryId.Value)).ToList();
    }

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
    /// Maps any related id (book id, chapter file id, book folder id, disc sub-folder id) to its book.
    /// </summary>
    public Book? FindByAnyId(Guid id)
    {
        var snap = GetSnapshot();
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
        _libraries = null;
        _forceRebuild = true;
        Interlocked.Increment(ref _changes);
    }

    public void Dispose()
    {
        _libraryManager.ItemAdded -= OnLibraryChanged;
        _libraryManager.ItemRemoved -= OnLibraryChanged;
        _libraryManager.ItemUpdated -= OnLibraryChanged;
    }

    /// <summary>
    /// Pure grouping logic, exposed for unit tests.
    /// </summary>
    public static IEnumerable<IGrouping<string, (T Item, BookLocation Loc)>> GroupFiles<T>(IEnumerable<T> items, Func<T, string> pathOf, IReadOnlyList<string> roots)
    {
        var trimmed = roots.Select(r => r.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)).ToList();

        // A book's files share a folder, and the folder alone decides where they belong, so it's parsed once. A loose
        // file is its own book (its key and title come from its name): parsed each time.
        var byFolder = new Dictionary<string, BookLocation>(StringComparer.Ordinal);
        return items
            .Select(i =>
            {
                var path = pathOf(i);
                var folder = Path.GetDirectoryName(path) ?? string.Empty;
                if (!byFolder.TryGetValue(folder, out var loc) || loc.BookFolderPath is null)
                {
                    loc = BookPathParser.Parse(FindRoot(trimmed, path) ?? string.Empty, path);
                    byFolder[folder] = loc;
                }

                return (Item: i, Loc: loc);
            })
            .GroupBy(x => x.Loc.Key, StringComparer.Ordinal);
    }

    /// <summary>
    /// Orders the files of a book: natural filename order, or tag track numbers when names carry no numbers.
    /// </summary>
    public static List<T> OrderFiles<T>(IEnumerable<T> files, Func<T, string> pathOf, Func<T, int?> disc, Func<T, int?> track)
    {
        var list = files.ToList();
        var namesHaveDigits = list.Any(f => Path.GetFileNameWithoutExtension(pathOf(f)).Any(char.IsDigit));
        var tracksUsable = list.All(f => track(f).HasValue)
            && list.Select(f => (disc(f) ?? 0, track(f))).Distinct().Count() == list.Count;

        if (!namesHaveDigits && tracksUsable)
        {
            return list.OrderBy(f => disc(f) ?? 0).ThenBy(f => track(f)).ToList();
        }

        return list.OrderBy(pathOf, NaturalStringComparer.Instance).ToList();
    }

    // The deepest root the path is under; roots come without a trailing separator.
    private static string? FindRoot(IReadOnlyList<string> roots, string path)
    {
        string? best = null;
        foreach (var root in roots)
        {
            if (path.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.Ordinal)
                && (best is null || root.Length > best.Length))
            {
                best = root;
            }
        }

        return best;
    }

    // Scans of other libraries raise thousands of these; only changes inside the audiobook folders matter.
    private void OnLibraryChanged(object? sender, ItemChangeEventArgs e)
    {
        if ((e.Item is AudioBook || e.Item is Folder) && IsManagedPath(e.Item.Path))
        {
            Interlocked.Increment(ref _changes);
        }
    }

    private Libraries CurrentLibraries()
    {
        var libs = _libraries;
        if (libs is not null && DateTime.UtcNow - libs.Read < LibrariesLifetime)
        {
            return libs;
        }

        var wanted = Plugin.Config.LibraryIds ?? Array.Empty<Guid>();
        var list = new List<(Guid, string, string[])>();
        try
        {
            foreach (var vf in _libraryManager.GetVirtualFolders())
            {
                if (vf.CollectionType != CollectionTypeOptions.books || !Guid.TryParse(vf.ItemId, out var id)
                    || (wanted.Length > 0 && !wanted.Contains(id)))
                {
                    continue;
                }

                list.Add((id, vf.Name, vf.Locations ?? Array.Empty<string>()));
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Could not read the library list");
            return libs ?? new Libraries(list);
        }

        libs = new Libraries(list);
        _libraries = libs;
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
            if (changes != _builtFrom && (_forceRebuild || DateTime.UtcNow - _attemptUtc > MinRebuildInterval))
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

    /// <summary>
    /// The file's size from Jellyfin's probe, or from disk (cached) before the probe has run.
    /// </summary>
    private long? SizeOf(BaseItem item)
    {
        if (item.Size is > 0)
        {
            return item.Size;
        }

        if (_sizeCache.TryGetValue(item.Path, out var cached) && DateTime.UtcNow - cached.Seen < SizeLifetime)
        {
            return cached.Size;
        }

        try
        {
            var info = new FileInfo(item.Path);
            if (info.Exists)
            {
                _sizeCache[item.Path] = (DateTime.UtcNow, info.Length);
                return info.Length;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Could not read size of {Path}", item.Path);
        }

        return null;
    }

    private Snapshot Build()
    {
        // Sizes read from disk are only for files Jellyfin hasn't probed yet; drop the old ones.
        foreach (var stale in _sizeCache.Where(e => DateTime.UtcNow - e.Value.Seen > SizeLifetime).Select(e => e.Key).ToList())
        {
            _sizeCache.Remove(stale);
        }

        var books = new List<Book>();
        foreach (var (libId, _, locations) in GetLibraries())
        {
            var items = _libraryManager.GetItemList(new InternalItemsQuery
            {
                IncludeItemTypes = new[] { BaseItemKind.AudioBook },
                Recursive = true,
                ParentId = libId, // with Recursive, Jellyfin maps a library id to its physical folders
                IsVirtualItem = false
            });

            Dictionary<string, BaseItem>? folders = null; // loaded once, only if a multi-file book needs it
            foreach (var group in GroupFiles(items.Where(i => !string.IsNullOrEmpty(i.Path)), i => i.Path, locations))
            {
                var loc = group.First().Loc;
                var files = OrderFiles(group.Select(g => g.Item), i => i.Path, i => i.ParentIndexNumber, i => i.IndexNumber);
                var rep = PickRepresentative(loc, files, () => folders ??= LoadFolders(libId));
                var first = files[0];

                var author = loc.Author;
                if (string.IsNullOrEmpty(author) && first is MediaBrowser.Controller.Entities.Audio.Audio audio)
                {
                    author = audio.AlbumArtists.FirstOrDefault() ?? audio.Artists.FirstOrDefault();
                }

                var series = loc.Series;
                if (string.IsNullOrEmpty(series) && rep is AudioBook ab && !string.IsNullOrEmpty(ab.SeriesName))
                {
                    series = ab.SeriesName;
                }

                var title = loc.Title;
                if (Plugin.Config.UseOnlineTitles && rep.HasProviderId(Metadata.ProviderKeys.Match) && !string.IsNullOrWhiteSpace(rep.Name))
                {
                    title = rep.Name;
                }

                decimal? seriesIndex = series is null ? null : loc.SeriesIndex;
                int? year = loc.Year ?? rep.ProductionYear;

                // Edits made in the plugin win over the folder layout.
                if (_overrides.Get(loc.Key) is { } o)
                {
                    title = string.IsNullOrWhiteSpace(o.Title) ? title : o.Title;
                    author = string.IsNullOrWhiteSpace(o.Author) ? author : o.Author;
                    if (o.Series is not null)
                    {
                        series = o.Series.Length == 0 ? null : o.Series;
                        seriesIndex = series is null ? null : o.SeriesIndex ?? seriesIndex;
                    }
                    else if (o.SeriesIndex is not null && series is not null)
                    {
                        seriesIndex = o.SeriesIndex;
                    }

                    year = o.Year == 0 ? null : o.Year ?? year;
                }

                books.Add(new Book
                {
                    Key = loc.Key,
                    Id = rep.Id,
                    LibraryId = libId,
                    Representative = rep,
                    Files = files,
                    Title = title,
                    FolderTitle = loc.Title,
                    Author = author,
                    Series = series,
                    SeriesIndex = seriesIndex,
                    Year = year,
                    FolderPath = loc.BookFolderPath,
                    DateAdded = files.Max(f => f.DateCreated),
                    Keys = files.Select(f => FileKey.From(SizeOf(f), f.Path)).ToList()
                });
            }
        }

        books.Sort((a, b) =>
        {
            var c = string.Compare(a.Author, b.Author, StringComparison.OrdinalIgnoreCase);
            if (c != 0)
            {
                return c;
            }

            c = string.Compare(a.Series, b.Series, StringComparison.OrdinalIgnoreCase);
            if (c != 0)
            {
                return c;
            }

            c = Nullable.Compare(a.SeriesIndex, b.SeriesIndex);
            return c != 0 ? c : NaturalStringComparer.Instance.Compare(a.Title, b.Title);
        });

        _logger.LogDebug("Indexed {Count} audiobooks", books.Count);
        return new Snapshot(books);
    }

    private Dictionary<string, BaseItem> LoadFolders(Guid libId)
    {
        var map = new Dictionary<string, BaseItem>(StringComparer.Ordinal);
        foreach (var f in _libraryManager.GetItemList(new InternalItemsQuery
                 {
                     IncludeItemTypes = new[] { BaseItemKind.Folder },
                     Recursive = true,
                     ParentId = libId,
                     IsVirtualItem = false
                 }))
        {
            if (!string.IsNullOrEmpty(f.Path))
            {
                map.TryAdd(f.Path, f);
            }
        }

        return map;
    }

    private BaseItem PickRepresentative(BookLocation loc, List<BaseItem> files, Func<Dictionary<string, BaseItem>> folders)
    {
        var first = files[0];
        if (loc.BookFolderPath is null)
        {
            return first;
        }

        // The core resolver turns a folder holding exactly one book file into that AudioBook item.
        if (files.Count == 1 && !first.IsInMixedFolder
            && string.Equals(first.ContainingFolderPath, loc.BookFolderPath, StringComparison.Ordinal))
        {
            return first;
        }

        return folders().TryGetValue(loc.BookFolderPath, out var folder) ? folder : _libraryManager.FindByPath(loc.BookFolderPath, true) ?? first;
    }

    private sealed class Libraries
    {
        public Libraries(List<(Guid, string, string[])> list)
        {
            List = list;
            Roots = list.SelectMany(l => l.Item3)
                .Select(r => r.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
                .Where(r => r.Length > 0)
                .Distinct(StringComparer.Ordinal)
                .ToArray();
        }

        public DateTime Read { get; } = DateTime.UtcNow;

        public List<(Guid Id, string Name, string[] Locations)> List { get; }

        public string[] Roots { get; }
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
