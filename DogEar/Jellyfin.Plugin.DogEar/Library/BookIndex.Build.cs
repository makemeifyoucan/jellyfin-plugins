using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using Jellyfin.Data.Enums;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Building the index: Jellyfin's AudioBook items of each library grouped into books by the folder layout, their files
/// ordered, and each book given its representative item, its files' keys and the edits made in the plugin.
/// </summary>
public sealed partial class BookIndex
{
    private static readonly TimeSpan SizeLifetime = TimeSpan.FromHours(6);

    private readonly Dictionary<string, (DateTime Seen, long Size)> _sizeCache = new(StringComparer.Ordinal);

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
    /// Orders the files of a book: natural filename order, or tag track numbers when the numbers in the names don't tell
    /// every file apart (none in them, or a title's: "Catch-22 - Chapter One", in numbered discs too). Of names with
    /// numbers, tags that give only some files a disc aren't trusted: a numbered book's epilogue without one would be first.
    /// </summary>
    public static List<T> OrderFiles<T>(IEnumerable<T> files, Func<T, string> pathOf, Func<T, int?> disc, Func<T, int?> track)
    {
        var list = files.ToList();
        var numbered = list.Any(f => Path.GetFileNameWithoutExtension(pathOf(f)).Any(char.IsDigit))
            && (list.Select(f => NumbersIn(pathOf(f))).Distinct(StringComparer.Ordinal).Count() == list.Count // disc folders' too
                || list.Select(f => disc(f).HasValue).Distinct().Count() > 1);
        var tracksUsable = list.All(f => track(f).HasValue)
            && list.Select(f => (disc(f) ?? 0, track(f))).Distinct().Count() == list.Count;

        if (!numbered && tracksUsable)
        {
            return list.OrderBy(f => disc(f) ?? 0).ThenBy(f => track(f)).ToList();
        }

        return list.OrderBy(f => SortKey(pathOf(f)), NaturalStringComparer.Instance).ThenBy(pathOf, NaturalStringComparer.Instance).ToList();
    }

    // The numbers in a path without its extension (an ".mp3" is no number), in order.
    private static string NumbersIn(string path) => NotDigits().Replace(WithoutExtension(path), " ").Trim();

    [GeneratedRegex(@"\D+")]
    private static partial Regex NotDigits();

    // A path to sort by: without its extension, and its folders apart by a character below any in a name, so that a name
    // comes before the longer one it starts ("Dune.m4b" before "Dune 2.m4b", "CD/" before "CD 2/"): a space sorts before a
    // dot and a slash.
    private static string SortKey(string path) => WithoutExtension(path).Replace('\\', '\0').Replace('/', '\0');

    private static string WithoutExtension(string path) => path[..^Path.GetExtension(path).Length];

    // An edited series number: none for an edit that emptied the folders' number (BookOverride.NoNumber).
    private static decimal? Edited(decimal? number) => number == BookOverride.NoNumber ? null : number;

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

    private Snapshot Build()
    {
        // Sizes read from disk are only for files Jellyfin hasn't probed yet; drop the old ones.
        foreach (var stale in _sizeCache.Where(e => DateTime.UtcNow - e.Value.Seen > SizeLifetime).Select(e => e.Key).ToList())
        {
            _sizeCache.Remove(stale);
        }

        // A list that can't be read fails the build, which is tried again: an empty one would list no books.
        if (TryCurrentLibraries() is not { } libraries)
        {
            throw new LibrariesUnreadableException();
        }

        // Libraries can have a folder in common, and Jellyfin lists its files, the same items, in each: one book, in all of
        // them. As a book each, no file's key told which one it is, so a rename lost its place (FilesByKey).
        var books = new List<Book>();
        var librariesOf = new Dictionary<string, List<Guid>>(StringComparer.Ordinal); // by the book's key
        // One library's folder can be inside another's. Jellyfin lists each file in one of the two (its TopParentId's), and its
        // folders are read from that one's: from the deeper one's, a library on an author's folder would turn each file of a
        // book in the other into a book of its own, without the book's place (tried in 0.13.0.0's review, seen live).
        foreach (var (libId, _, locations) in libraries.List)
        {
            var items = _libraryManager.GetItemList(InLibrary(libId, locations, BaseItemKind.AudioBook));

            Dictionary<string, BaseItem>? folders = null; // loaded once, only if a multi-file book needs it
            var kept = _kept;
            var groups = GroupFiles(items.Where(i => !string.IsNullOrEmpty(i.Path)), i => i.Path, locations).Where(g => g.Key != kept?.Key);
            if (kept?.LibraryIds.Contains(libId) == true)
            {
                groups = groups.Concat(GroupFiles(kept.Files, i => i.Path, locations));
            }

            foreach (var group in groups)
            {
                if (librariesOf.TryGetValue(group.Key, out var found))
                {
                    found.Add(libId);
                    continue;
                }

                // The kept book keeps its item, and so its id, too: as it is saved (an edit), or as it was once Jellyfin has
                // taken it out with the files.
                var item = group.Key == kept?.Key ? _libraryManager.RetrieveItem(kept.Representative.Id) ?? kept.Representative : null;
                var libraryIds = new List<Guid> { libId };
                librariesOf[group.Key] = libraryIds;
                books.Add(BookOf(libraryIds, group, item, () => folders ??= LoadFolders(libId, locations)));
            }
        }

        books.Sort(ByAuthorSeriesAndTitle);
        _logger.LogDebug("Indexed {Count} audiobooks", books.Count);
        return new Snapshot(books);
    }

    // One book, from its files as Jellyfin has them: what its folders say, then what Jellyfin or an edit says instead.
    // libraryIds: the library it was found in, and those it is found in later in the same build.
    private Book BookOf(List<Guid> libraryIds, IEnumerable<(BaseItem Item, BookLocation Loc)> group, BaseItem? representative, Func<Dictionary<string, BaseItem>> folders)
    {
        var loc = group.First().Loc;
        var files = OrderFiles(group.Select(g => g.Item), i => i.Path, i => i.ParentIndexNumber, i => i.IndexNumber);
        var rep = representative ?? PickRepresentative(loc, files, folders);
        var first = files[0];

        var author = loc.Author;
        if (string.IsNullOrEmpty(author) && first is MediaBrowser.Controller.Entities.Audio.Audio audio)
        {
            author = (audio.AlbumArtists.FirstOrDefault() ?? audio.Artists.FirstOrDefault())?.Trim(); // as an edit sends it
        }

        var series = loc.Series;
        if (string.IsNullOrEmpty(series) && rep is AudioBook ab && !string.IsNullOrEmpty(ab.SeriesName))
        {
            series = ab.SeriesName.Trim(); // as an edit sends it
        }

        var o = _overrides.Get(loc.Key);
        var online = rep.HasProviderId(Metadata.ProviderKeys.Match) ? rep.Name : null;
        var itemYear = rep.ProductionYear;
        if (o?.OwedMatch is { } owed)
        {
            // As the item will have them: the edit dialog shows the book's title and year, and its Save keeps them. A title
            // locked on the item stays (BookMetadataService.ApplyFields).
            online = o.EditOwed ? null : rep.LockedFields?.Contains(MetadataField.Name) == true ? rep.Name : owed.Title;
            itemYear = owed.Year;
        }

        var title = Plugin.Config.UseOnlineTitles && !string.IsNullOrWhiteSpace(online) ? online : loc.Title;

        decimal? seriesIndex = series is null ? null : loc.SeriesIndex;
        int? year = loc.Year ?? itemYear;
        var (folderAuthor, folderSeries, folderSeriesIndex) = (author, series, seriesIndex);

        // Edits made in the plugin win over the folder layout.
        if (o is not null)
        {
            title = string.IsNullOrWhiteSpace(o.Title) ? title : o.Title;
            author = string.IsNullOrWhiteSpace(o.Author) ? author : o.Author;
            if (o.Series is not null)
            {
                series = o.Series.Length == 0 ? null : o.Series;
                seriesIndex = series is null ? null : o.SeriesIndex is null ? seriesIndex : Edited(o.SeriesIndex);
            }
            else if (o.SeriesIndex is not null && series is not null)
            {
                seriesIndex = Edited(o.SeriesIndex);
            }

            year = o.Year == 0 ? null : o.Year ?? year;
        }

        return new Book
        {
            Key = loc.Key,
            Id = rep.Id,
            LibraryIds = libraryIds,
            Representative = rep,
            Files = files,
            Title = title,
            FolderTitle = loc.Title,
            FolderAuthor = folderAuthor,
            FolderSeries = folderSeries,
            SeriesFromFolders = !string.IsNullOrEmpty(loc.Series), // as the fallback above reads it
            FolderSeriesIndex = folderSeriesIndex,
            Author = author,
            Series = series,
            SeriesIndex = seriesIndex,
            Year = year,
            FolderPath = loc.BookFolderPath,
            DateAdded = files.Max(f => f.DateCreated),
            Keys = files.Select(f => FileKey.From(SizeOf(f), f.Path)).ToList()
        };
    }

    private static int ByAuthorSeriesAndTitle(Book a, Book b)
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
    }

    private BaseItem PickRepresentative(BookLocation loc, List<BaseItem> files, Func<Dictionary<string, BaseItem>> folders)
    {
        var first = files[0];
        if (loc.BookFolderPath is null)
        {
            return first;
        }

        // The core resolver turns a folder holding exactly one book file into that AudioBook item.
        if (files.Count == 1 && IsAloneIn(loc.BookFolderPath, first))
        {
            return first;
        }

        return folders().TryGetValue(loc.BookFolderPath, out var folder) ? folder : _libraryManager.FindByPath(loc.BookFolderPath, true) ?? first;
    }

    // Jellyfin marks a book file alone in its folder as not mixed (AudioResolver.cs v12.4 line 153). A folder under the book's
    // ("Disc 1") isn't the book's.
    private static bool IsAloneIn(string bookFolder, BaseItem file) =>
        !file.IsInMixedFolder && string.Equals(file.ContainingFolderPath, bookFolder, StringComparison.Ordinal);

    /// <summary>
    /// Whether the file is part of a book whose item is its folder, as <see cref="PickRepresentative"/> has it, asked of
    /// Jellyfin's item: of a book just added, which is in no index yet.
    /// </summary>
    public bool IsPartOfBook(string? path)
    {
        if (string.IsNullOrEmpty(path) || RootOf(path) is not { } root || BookPathParser.Parse(root, path).BookFolderPath is not { } folder)
        {
            return false;
        }

        return _libraryManager.FindByPath(path, false) is { } file && !IsAloneIn(folder, file);
    }

    // The query for a library's items of one kind. Jellyfin finds them by the ids of the library's folders, which it
    // keeps on the library's item (LibraryManager.cs v12.4 lines 2045-2057 and 2179-2182). A library just made or renamed
    // has none there until its first refresh (SpecialFolderResolver.cs lines 55-59), which raises no event; one renamed
    // with no refresh has no item until the next scan. Such a library would list no books, so its items are asked for by
    // the folders themselves, whose ids a rename leaves as they are.
    private InternalItemsQuery InLibrary(Guid libId, string[] locations, BaseItemKind kind)
    {
        var query = new InternalItemsQuery { IncludeItemTypes = new[] { kind }, Recursive = true, IsVirtualItem = false };
        if (_libraryManager.GetItemById(libId) is not CollectionFolder { PhysicalFolderIds.Length: > 0 })
        {
            query.TopParentIds = locations.Where(l => l.Length > 0).Select(l => _libraryManager.FindByPath(l, true)?.Id).OfType<Guid>().ToArray();
        }

        // No folders found: by the library, as a query with neither would list every library's items.
        if (query.TopParentIds.Length == 0)
        {
            query.ParentId = libId;
        }

        return query;
    }

    private Dictionary<string, BaseItem> LoadFolders(Guid libId, string[] locations)
    {
        var map = new Dictionary<string, BaseItem>(StringComparer.Ordinal);
        foreach (var f in _libraryManager.GetItemList(InLibrary(libId, locations, BaseItemKind.Folder)))
        {
            if (!string.IsNullOrEmpty(f.Path))
            {
                map.TryAdd(f.Path, f);
            }
        }

        return map;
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
            if (FileKey.SizeOnDisk(item.Path) is { } size)
            {
                _sizeCache[item.Path] = (DateTime.UtcNow, size);
                return size;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Could not read size of {Path}", item.Path);
        }

        return null;
    }
}
