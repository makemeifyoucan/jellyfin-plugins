using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// A book's chapters: the markers inside its files (embedded, side-car or an admin's edit), else one per file, with its
/// credits marked. Kept per <see cref="Book"/> object, as one play asks for them several times. Also where the book ends
/// when its end credits are skipped.
/// </summary>
public sealed partial class BookService
{
    // Chapters cost a database query per file, and a book's chapters are needed several times per play (detail,
    // play plan, credits). Kept per Book object: an index rebuild (any change in the library) makes new Book
    // objects, so stale entries simply stop being found. The credits pattern and a ten-minute limit also count.
    private static readonly TimeSpan ChapterCacheLifetime = TimeSpan.FromMinutes(10);
    private const string ChaptersNotRead = "Jellyfin couldn't read the book's chapters just now, so nothing was changed. Try again.";
    private static int _chapterVersion;
    private readonly ConditionalWeakTable<Book, ChapterCacheEntry> _chapterCache = new();
    private volatile IReadOnlyDictionary<Guid, IReadOnlyList<ChapterInfo>>? _keptMarkers; // KeepChaptersAsync under way: by file

    /// <summary>Call after writing chapters to Jellyfin (that doesn't count as a library change).</summary>
    public static void ChaptersChanged() => Interlocked.Increment(ref _chapterVersion);

    /// <summary>
    /// Embedded chapter markers where present (m4b/m4a/mp3 CHAP), otherwise one chapter per file. The list is shared:
    /// don't change it.
    /// </summary>
    public List<ChapterDto> GetChapters(Book book, out bool embedded) => GetChapters(book, out embedded, out _);

    /// <summary>The same; <paramref name="unread"/> when Jellyfin couldn't read the markers of some of its files just now (its database busy), so they have none here.</summary>
    public List<ChapterDto> GetChapters(Book book, out bool embedded, out bool unread)
    {
        unread = false;
        var pattern = Plugin.Config.CreditsPattern ?? string.Empty;
        var version = Volatile.Read(ref _chapterVersion);
        if (_chapterCache.TryGetValue(book, out var hit) && hit.Pattern == pattern && hit.Version == version && DateTime.UtcNow - hit.Built < ChapterCacheLifetime)
        {
            embedded = hit.Embedded;
            return hit.Chapters;
        }

        var list = BuildChapters(book, out embedded, out var failure);
        unread = failure is not null;
        if (!unread)
        {
            _chapterCache.AddOrUpdate(book, new ChapterCacheEntry(pattern, version, DateTime.UtcNow, list, embedded));
        }

        return list;
    }

    /// <summary>
    /// The book's chapters as its files really play: their lengths in ticks, where Jellyfin has one wrong. For new files,
    /// which are made with them: a read that fails (Jellyfin's database busy) throws, or they would have lost them.
    /// </summary>
    public List<ChapterDto> ChaptersAtLengths(Book book, IReadOnlyList<long> lengths)
    {
        var list = BuildChapters(book, out _, out var unread, lengths);
        return unread is null ? list : throw new InvalidOperationException(ChaptersNotRead, unread);
    }

    /// <summary>
    /// Runs work that has Jellyfin list a book's new files, its old files' markers answered as they were until it ends:
    /// Jellyfin deletes them with the files (ItemPersistenceService.cs 12.4, line 141), and a page opened meanwhile would
    /// have a chapter a file, each with the number of another chapter afterwards.
    /// </summary>
    public async Task KeepChaptersAsync(Book book, Func<Task> work)
    {
        var markers = new Dictionary<Guid, IReadOnlyList<ChapterInfo>>();
        foreach (var file in book.Files)
        {
            try
            {
                markers[file.Id] = _chapters.GetChapters(file.Id);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "No chapters to keep for {Id}", file.Id); // asked for as any file's then
            }
        }

        _keptMarkers = markers;
        try
        {
            await work().ConfigureAwait(false);
        }
        finally
        {
            _keptMarkers = null;
            ChaptersChanged(); // a file with the same id can have others now
        }
    }

    // unread: why some of its files' markers couldn't be read; those files then have none.
    private List<ChapterDto> BuildChapters(Book book, out bool embedded, out Exception? unread, IReadOnlyList<long>? lengths = null)
    {
        embedded = false;
        unread = null;
        var list = new List<ChapterDto>();
        long bookOffset = 0;
        var fileNames = book.Files.Select(f => f.Name ?? string.Empty).ToList();
        var namesAreUseless = fileNames.Distinct(StringComparer.OrdinalIgnoreCase).Count() < fileNames.Count
            || fileNames.All(n => string.Equals(n, book.Title, StringComparison.OrdinalIgnoreCase));
        var edits = _overrides.Get(book.Key)?.ChaptersFor(book); // an admin's edit wins

        for (var fi = 0; fi < book.Files.Count; fi++)
        {
            var file = book.Files[fi];
            var runtime = lengths?[fi] ?? file.RunTimeTicks ?? 0;
            var marks = edits?.Marks?.GetValueOrDefault(fi);
            var ordered = MarkersOf(file, runtime, marks, ref unread);
            if (ordered.Count > 1 || (marks is not null && ordered.Count == 1))
            {
                embedded = true;
                for (var ci = 0; ci < ordered.Count; ci++)
                {
                    var start = ci == 0 ? 0 : ordered[ci].StartPositionTicks;
                    var name = ordered[ci].Name;
                    var end = ci + 1 < ordered.Count ? ordered[ci + 1].StartPositionTicks : runtime;
                    list.Add(new ChapterDto
                    {
                        Index = list.Count,
                        Title = string.IsNullOrWhiteSpace(name) ? "Chapter " + (list.Count + 1).ToString(CultureInfo.InvariantCulture) : name,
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
                var title = edits?.Titles?.GetValueOrDefault(fi) ?? TitleOf(book, fi, namesAreUseless);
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

    // A file's chapter markers inside its length, in order: those an edit gave it (marks), or Jellyfin's.
    private List<ChapterInfo> MarkersOf(BaseItem file, long runtime, IReadOnlyList<ChapterMark>? marks, ref Exception? unread)
    {
        IReadOnlyList<ChapterInfo> markers = Array.Empty<ChapterInfo>();
        if (marks is not null)
        {
            markers = marks.Select(m => m.ToInfo()).ToList();
        }
        else
        {
            try
            {
                markers = _keptMarkers?.GetValueOrDefault(file.Id) ?? _chapters.GetChapters(file.Id);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "No chapters for {Id}", file.Id);
                unread = ex;
            }
        }

        return markers.Where(c => c.StartPositionTicks >= 0 && (runtime <= 0 || c.StartPositionTicks < runtime))
            .OrderBy(c => c.StartPositionTicks)
            .ToList();
    }

    // The title of a file that is one chapter.
    private static string TitleOf(Book book, int fileIndex, bool namesAreUseless)
    {
        if (book.Files.Count == 1)
        {
            return book.Title;
        }

        var file = book.Files[fileIndex];
        var title = namesAreUseless ? Path.GetFileNameWithoutExtension(file.Path) : file.Name;
        return string.IsNullOrWhiteSpace(title) ? "Part " + (fileIndex + 1).ToString(CultureInfo.InvariantCulture) : title;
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

    /// <summary>
    /// Where the book ends while credits are skipped: the start of its end credits, in book ticks; null when credits play
    /// or the book has none. The player marks the book finished there, then stops or starts the next book.
    /// </summary>
    public long? SkippedCreditsStart(Book book) =>
        Plugin.Config.SkipCredits && Credits.FirstEndCredits(GetChapters(book, out _)) is { } credits ? credits.BookStartTicks : null;

    /// <summary>
    /// Whether a position in the book (book ticks) is its end because its end credits are skipped: at their start or
    /// later, or up to <see cref="ResumeCalculator.EndToleranceTicks"/> before it.
    /// </summary>
    public bool AtSkippedCredits(Book book, long bookTicks) =>
        SkippedCreditsStart(book) is long start && bookTicks >= start - ResumeCalculator.EndToleranceTicks;

    private sealed record ChapterCacheEntry(string Pattern, int Version, DateTime Built, List<ChapterDto> Chapters, bool Embedded);
}
