using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using Jellyfin.Plugin.DogEar.Api;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// A book's chapters: the markers inside its files (embedded, side-car or an admin's edit), else one per file, with its
/// credits marked. Kept per <see cref="Book"/> object, as one play asks for them several times.
/// </summary>
public sealed partial class BookService
{
    // Chapters cost a database query per file, and a book's chapters are needed several times per play (detail,
    // play plan, credits). Kept per Book object: an index rebuild (any change in the library) makes new Book
    // objects, so stale entries simply stop being found. The credits pattern and a ten-minute limit also count.
    private static readonly TimeSpan ChapterCacheLifetime = TimeSpan.FromMinutes(10);
    private static int _chapterVersion;
    private readonly ConditionalWeakTable<Book, ChapterCacheEntry> _chapterCache = new();

    /// <summary>Call after writing chapters to Jellyfin (that doesn't count as a library change).</summary>
    public static void ChaptersChanged() => Interlocked.Increment(ref _chapterVersion);

    /// <summary>
    /// Embedded chapter markers where present (m4b/m4a/mp3 CHAP), otherwise one chapter per file. The list is shared:
    /// don't change it.
    /// </summary>
    public List<ChapterDto> GetChapters(Book book, out bool embedded)
    {
        var pattern = Plugin.Config.CreditsPattern ?? string.Empty;
        var version = Volatile.Read(ref _chapterVersion);
        if (_chapterCache.TryGetValue(book, out var hit) && hit.Pattern == pattern && hit.Version == version && DateTime.UtcNow - hit.Built < ChapterCacheLifetime)
        {
            embedded = hit.Embedded;
            return hit.Chapters;
        }

        var list = BuildChapters(book, out embedded);
        _chapterCache.AddOrUpdate(book, new ChapterCacheEntry(pattern, version, DateTime.UtcNow, list, embedded));
        return list;
    }

    private List<ChapterDto> BuildChapters(Book book, out bool embedded)
    {
        embedded = false;
        var list = new List<ChapterDto>();
        long bookOffset = 0;
        var fileNames = book.Files.Select(f => f.Name ?? string.Empty).ToList();
        var namesAreUseless = fileNames.Distinct(StringComparer.OrdinalIgnoreCase).Count() < fileNames.Count
            || fileNames.All(n => string.Equals(n, book.Title, StringComparison.OrdinalIgnoreCase));
        var edits = _overrides.Get(book.Key)?.ChaptersFor(book); // an admin's edit wins

        for (var fi = 0; fi < book.Files.Count; fi++)
        {
            var file = book.Files[fi];
            var runtime = file.RunTimeTicks ?? 0;
            IReadOnlyList<ChapterInfo> markers = Array.Empty<ChapterInfo>();
            IReadOnlyList<ChapterMark>? marks = null;
            var edited = edits?.Marks?.TryGetValue(fi, out marks) == true;
            if (edited)
            {
                markers = marks!.Select(m => m.ToInfo()).ToList();
            }
            else
            {
                try
                {
                    markers = _chapters.GetChapters(file.Id);
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "No chapters for {Id}", file.Id);
                }
            }

            var ordered = markers.Where(c => c.StartPositionTicks >= 0 && (runtime <= 0 || c.StartPositionTicks < runtime))
                .OrderBy(c => c.StartPositionTicks)
                .ToList();

            if (ordered.Count > 1 || (edited && ordered.Count == 1))
            {
                embedded = true;
                for (var ci = 0; ci < ordered.Count; ci++)
                {
                    var start = ci == 0 ? 0 : ordered[ci].StartPositionTicks;
                    var end = ci + 1 < ordered.Count ? ordered[ci + 1].StartPositionTicks : runtime;
                    list.Add(new ChapterDto
                    {
                        Index = list.Count,
                        Title = string.IsNullOrWhiteSpace(ordered[ci].Name) ? "Chapter " + (list.Count + 1).ToString(CultureInfo.InvariantCulture) : ordered[ci].Name!,
                        FileIndex = fi,
                        ItemId = file.Id,
                        StartTicks = start,
                        BookStartTicks = bookOffset + start,
                        DurationTicks = Math.Max(0, end - start)
                    });
                }
            }
            else
            {
                string title;
                string? named = null;
                if (edits?.Titles?.TryGetValue(fi, out named) == true)
                {
                    title = named!;
                }
                else if (book.Files.Count == 1)
                {
                    title = book.Title;
                }
                else if (namesAreUseless)
                {
                    var fileTitle = Path.GetFileNameWithoutExtension(file.Path);
                    title = string.IsNullOrWhiteSpace(fileTitle) ? "Part " + (fi + 1).ToString(CultureInfo.InvariantCulture) : fileTitle;
                }
                else
                {
                    title = file.Name!;
                }

                list.Add(new ChapterDto
                {
                    Index = list.Count,
                    Title = title,
                    FileIndex = fi,
                    ItemId = file.Id,
                    StartTicks = 0,
                    BookStartTicks = bookOffset,
                    DurationTicks = runtime
                });
            }

            bookOffset += runtime;
        }

        Credits.Mark(list);
        return list;
    }

    public static int? FindChapterIndex(IReadOnlyList<ChapterDto> chapters, int fileIndex, long positionTicks)
    {
        int? found = null;
        foreach (var c in chapters)
        {
            if (c.FileIndex == fileIndex && c.StartTicks <= positionTicks)
            {
                found = c.Index;
            }
            else if (c.FileIndex > fileIndex)
            {
                break;
            }
        }

        return found;
    }

    private sealed record ChapterCacheEntry(string Pattern, int Version, DateTime Built, List<ChapterDto> Chapters, bool Embedded);
}
