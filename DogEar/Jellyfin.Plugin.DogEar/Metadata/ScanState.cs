using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Remembers work that found nothing, so scans don't repeat it: books no source could match (retried after
/// <see cref="RetryAfter"/>, or at once when their title or author changes) and files already checked for chapter
/// side-cars (checked again when the file, its folder or its side-car changes). Also the one-file books whose search
/// failed, which are to be searched for again. Without this every library scan
/// would search the web again for every unmatched book. Kept in plugins/configurations/Audiobooks/scan-state.json.
/// </summary>
public sealed class ScanState : IDisposable
{
    public static TimeSpan RetryAfter { get; set; } = TimeSpan.FromDays(7);

    /// <summary>The part of a chapter stamp (its parts are separated by ':') that can't be told now.</summary>
    public const string Unknown = "?";

    private readonly object _lock = new();
    private readonly Storage.BatchedSave _save;
    private Data _data;

    public ScanState(IApplicationPaths paths, ILogger<ScanState> logger)
    {
        var file = new Storage.JsonFile(paths, "scan-state.json", logger);
        _data = Normalized(file.Read<Data>());
        _save = new Storage.BatchedSave(file, _lock, () => JsonSerializer.Serialize(_data), TimeSpan.FromSeconds(30), logger);
        _save.ReadAgainWith<Data>(read => _data = Normalized(read));
    }

    /// <summary>True when this exact book (key, title and author) was tried without result within the retry period.</summary>
    public bool TriedRecently(string bookKey)
    {
        lock (_lock)
        {
            return _data.Tried.TryGetValue(bookKey, out var when) && DateTime.UtcNow - when < RetryAfter;
        }
    }

    public void MarkTried(string bookKey, bool complete)
    {
        lock (_lock)
        {
            if (complete)
            {
                if (_data.Tried.Remove(bookKey))
                {
                    MarkDirty();
                }
            }
            else
            {
                _data.Tried[bookKey] = DateTime.UtcNow;
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// Whether the last search for this one-file book (by its key) found no description because a source couldn't be asked.
    /// Jellyfin marks such a book refreshed (MetadataService.cs v12.4 line 223) and doesn't ask for it again by itself, so
    /// <see cref="BookProcessor"/> does.
    /// </summary>
    public bool SearchFailed(string bookKey)
    {
        lock (_lock)
        {
            return _data.SearchFailed.ContainsKey(bookKey);
        }
    }

    public void MarkSearchFailed(string bookKey)
    {
        lock (_lock)
        {
            _data.SearchFailed[bookKey] = DateTime.UtcNow;
            MarkDirty();
        }
    }

    public void ClearSearchFailed(string bookKey)
    {
        lock (_lock)
        {
            if (_data.SearchFailed.Remove(bookKey))
            {
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// True when the file was already checked for chapters in this state: every part of <paramref name="stamp"/> that is
    /// known is as it was then. An <see cref="Unknown"/> part says nothing, also where the stamp kept has no such part (one
    /// from 0.10.0.0 or earlier says nothing of side-cars).
    /// </summary>
    public bool ChaptersChecked(Guid fileId, string stamp)
    {
        lock (_lock)
        {
            return _data.Chapters.TryGetValue(fileId, out var s) && (s == stamp || SameWhereKnown(s, stamp));
        }
    }

    private static bool SameWhereKnown(string checkedStamp, string stamp)
    {
        var (then, now) = (checkedStamp.Split(':'), stamp.Split(':'));
        return then.Length <= now.Length && now.Select((part, i) => part == Unknown || (i < then.Length && part == then[i])).All(same => same);
    }

    public void MarkChaptersChecked(Guid fileId, string stamp)
    {
        lock (_lock)
        {
            if (!_data.Chapters.TryGetValue(fileId, out var s) || s != stamp)
            {
                _data.Chapters[fileId] = stamp;
                MarkDirty();
            }
        }
    }

    /// <summary>
    /// Whether the chapters Jellyfin has for the file are the ones DogEar imported into it last (from a side-car or
    /// Audible), not the file's own: a corrected side-car may replace them.
    /// </summary>
    public bool ChaptersImported(Guid fileId, IReadOnlyList<ChapterInfo> stored)
    {
        lock (_lock)
        {
            return _data.Imported.TryGetValue(fileId, out var s) && s == Signature(stored);
        }
    }

    public void MarkChaptersImported(Guid fileId, IReadOnlyList<ChapterInfo> saved)
    {
        lock (_lock)
        {
            _data.Imported[fileId] = Signature(saved);
            MarkDirty();
        }
    }

    /// <summary>
    /// Whether the chapters Jellyfin has for the file are those that equalled its side-car when a version before 0.10.0.0
    /// may have imported them: DogEar's import or the file's own, nobody can tell.
    /// </summary>
    public bool ChaptersLikeSidecar(Guid fileId, IReadOnlyList<ChapterInfo> stored)
    {
        lock (_lock)
        {
            return _data.LikeSidecar.TryGetValue(fileId, out var s) && s == Signature(stored);
        }
    }

    public void MarkChaptersLikeSidecar(Guid fileId, IReadOnlyList<ChapterInfo> stored)
    {
        lock (_lock)
        {
            _data.LikeSidecar[fileId] = Signature(stored);
            MarkDirty();
        }
    }

    public static bool SameChapters(IReadOnlyList<ChapterInfo> a, IReadOnlyList<ChapterInfo> b) => Signature(a) == Signature(b);

    private static string Signature(IReadOnlyList<ChapterInfo> chapters) =>
        string.Join('\n', chapters.Select(c => c.StartPositionTicks.ToString(CultureInfo.InvariantCulture) + " " + c.Name));

    /// <summary>
    /// Forgets books and files that are no longer in the library, so the file doesn't grow forever. Run after a full
    /// pass over the library. A search that failed since <paramref name="listedAt"/>, when these books were listed, may be a
    /// newer book's, and is kept.
    /// </summary>
    public int Prune(ICollection<string> bookKeys, ICollection<Guid> fileIds, DateTime listedAt)
    {
        lock (_lock)
        {
            var removed = 0;
            foreach (var key in _data.SearchFailed.Where(f => f.Value < listedAt && !bookKeys.Contains(f.Key)).Select(f => f.Key).ToList())
            {
                removed += _data.SearchFailed.Remove(key) ? 1 : 0;
            }

            foreach (var key in _data.Tried.Keys.Where(k => !OfBook(k, bookKeys)).ToList())
            {
                removed += _data.Tried.Remove(key) ? 1 : 0;
            }

            foreach (var byFile in new[] { _data.Chapters, _data.Imported, _data.LikeSidecar })
            {
                foreach (var id in byFile.Keys.Where(id => !fileIds.Contains(id)).ToList())
                {
                    removed += byFile.Remove(id) ? 1 : 0;
                }
            }

            if (removed > 0)
            {
                MarkDirty();
            }

            return removed;
        }
    }

    // An attempt is "<book key>|<title>|<author>" (BookProcessor), and a folder name can hold '|' itself: any '|' may end
    // the book key.
    private static bool OfBook(string attempt, ICollection<string> bookKeys)
    {
        for (var i = attempt.IndexOf('|', StringComparison.Ordinal); i >= 0; i = attempt.IndexOf('|', i + 1))
        {
            if (bookKeys.Contains(attempt[..i]))
            {
                return true;
            }
        }

        return false;
    }

    public void Flush() => _save.Flush();

    public void Dispose() => _save.Dispose();

    private void MarkDirty() => _save.MarkDirty();

    // The file's data, with its lists as the store uses them (older files may lack one).
    private static Data Normalized(Data? read)
    {
        var data = read ?? new Data();
        data.Tried = new Dictionary<string, DateTime>(data.Tried ?? new(), StringComparer.Ordinal);
        data.Chapters ??= new();
        data.Imported ??= new();
        data.LikeSidecar ??= new();
        data.SearchFailed ??= new();
        return data;
    }

    private sealed class Data
    {
        public Dictionary<string, DateTime> Tried { get; set; } = new(StringComparer.Ordinal);

        public Dictionary<Guid, string> Chapters { get; set; } = new();

        // The chapters DogEar last saved into Jellyfin for a file, as starts and names (ChaptersImported).
        public Dictionary<Guid, string> Imported { get; set; } = new();

        // The chapters likely imported before Imported was kept, in the same form (ChaptersLikeSidecar).
        public Dictionary<Guid, string> LikeSidecar { get; set; } = new();

        // The keys of the books a search failed for, and when (SearchFailed).
        public Dictionary<string, DateTime> SearchFailed { get; set; } = new();
    }
}
