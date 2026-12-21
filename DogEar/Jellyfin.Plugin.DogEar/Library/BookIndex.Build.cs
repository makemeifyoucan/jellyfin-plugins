using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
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
    // An edited series number: none for an edit that emptied the folders' number (BookOverride.NoNumber).
    private static decimal? Edited(decimal? number) => number == BookOverride.NoNumber ? null : number;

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
        if (!TryGetLibraries(out var libraries))
        {
            throw new LibrariesUnreadableException();
        }

        var books = new List<Book>();
        foreach (var (libId, _, locations) in libraries)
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
                    author = (audio.AlbumArtists.FirstOrDefault() ?? audio.Artists.FirstOrDefault())?.Trim(); // as an edit sends it
                }

                var series = loc.Series;
                if (string.IsNullOrEmpty(series) && rep is AudioBook ab && !string.IsNullOrEmpty(ab.SeriesName))
                {
                    series = ab.SeriesName.Trim(); // as an edit sends it
                }

                var title = loc.Title;
                if (Plugin.Config.UseOnlineTitles && rep.HasProviderId(Metadata.ProviderKeys.Match) && !string.IsNullOrWhiteSpace(rep.Name))
                {
                    title = rep.Name;
                }

                decimal? seriesIndex = series is null ? null : loc.SeriesIndex;
                int? year = loc.Year ?? rep.ProductionYear;
                var (folderAuthor, folderSeries, folderSeriesIndex) = (author, series, seriesIndex);

                // Edits made in the plugin win over the folder layout.
                if (_overrides.Get(loc.Key) is { } o)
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

                books.Add(new Book
                {
                    Key = loc.Key,
                    Id = rep.Id,
                    LibraryId = libId,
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
}
